// Tests of installing and signing in to Claude Code, Codex and Antigravity from the picker,
// using stand-in programs and the built-in server: success, failure with manual command,
// cancellation on picker close and server.close(), and zero leakage of links or pasted codes.

import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { AntigravityConnection } from "../src/agent-programs/antigravity.ts";
import {
  ANTIGRAVITY_INSTALL_COMMAND,
  CLAUDE_CODE_INSTALL_COMMAND,
  CODEX_INSTALL_COMMAND,
  parseAntigravityAuthorizationUrl,
  recordSubmittedSecretParts,
  redactSetupText,
  startVendorInstall,
  validateAntigravityLoginResponse,
  validateClaudeCode,
  validateClaudeSignInUrl,
  validateCodexSignInUrl,
} from "../src/agent-programs/agent-setup.ts";
import { ClaudeCodeConnection } from "../src/agent-programs/claude-code.ts";
import { CodexConnection } from "../src/agent-programs/codex.ts";
import type { AgentProgram, RunningSetup } from "../src/agent-programs/agent-program.ts";
import { pinUvDownload } from "../src/server/python-environment.ts";
import { startServer, type RunningServer } from "../src/server/server.ts";
import { SetupConflict, SetupController } from "../src/server/setup-controller.ts";
import type { AgentProgramReport, AgentProgramSetupReport } from "../src/shared/api.ts";
import { countProcessesRunning, waitUntilGone } from "./stand-in-helpers.ts";

const STAND_IN_CLAUDE = fileURLToPath(new URL("stand-in-claude.ts", import.meta.url));
const STAND_IN_CODEX = fileURLToPath(new URL("stand-in-codex.ts", import.meta.url));
const STAND_IN_ANTIGRAVITY = fileURLToPath(new URL("stand-in-antigravity.ts", import.meta.url));
const STAND_IN_UV = fileURLToPath(new URL("stand-in-uv", import.meta.url));
const STOP_GRACE_MS = 200;

interface TestHarness {
  server: RunningServer;
  boardsFolder: string;
  openedLinks: string[];
  openedExternalLinks: string[];
  consoleOutput: string[];
  fetchJson<T>(urlPath: string, init?: RequestInit): Promise<{ status: number; body: T }>;
  collectSse(urlPath: string, onEvent?: (event: AgentProgramSetupReport, controller: AbortController) => void): Promise<AgentProgramSetupReport[]>;
  close(): Promise<void>;
}

let tempFolder: string;
let activeHarnesses: TestHarness[];

beforeEach(async () => {
  tempFolder = await mkdtemp(path.join(tmpdir(), "deep-dive-setup-test-"));
  activeHarnesses = [];
});

afterEach(async () => {
  for (const harness of activeHarnesses) await harness.close();
  await rm(tempFolder, { recursive: true, force: true });
});

async function startHarness(
  agentPrograms: AgentProgram[],
  { onOpenSignInLink, setupAttachGraceMs }: { onOpenSignInLink?: (url: string) => Promise<void>; setupAttachGraceMs?: number } = {},
): Promise<TestHarness> {
  const boardsFolder = path.join(tempFolder, `boards-${activeHarnesses.length}`);
  const dataFolder = path.join(tempFolder, `data-${activeHarnesses.length}`);
  const rendererFolder = path.join(tempFolder, `renderer-${activeHarnesses.length}`);
  await Promise.all([mkdir(boardsFolder, { recursive: true }), mkdir(dataFolder, { recursive: true }), mkdir(rendererFolder, { recursive: true })]);
  await writeFile(path.join(rendererFolder, "index.html"), '<html data-theme="{{theme}}"></html>');
  const openedLinks: string[] = [];
  const openedExternalLinks: string[] = [];
  const consoleOutput: string[] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  const capture = (...args: unknown[]) => consoleOutput.push(args.map(String).join(" "));
  console.log = capture;
  console.warn = capture;
  console.error = capture;

  const server = await startServer({
    boardsFolder,
    settingsFile: path.join(dataFolder, "settings.json"),
    rendererFolder,
    agentPrograms,
    openSourcePage: async () => {},
    openExternalLink: async (url) => {
      openedExternalLinks.push(url);
    },
    openSignInLink: async (url) => {
      openedLinks.push(url);
      if (onOpenSignInLink !== undefined) await onOpenSignInLink(url);
    },
    ...(setupAttachGraceMs === undefined ? {} : { setupAttachGraceMs }),
    uvSetup: { uvFolders: [STAND_IN_UV], dataFolder, uvDownload: pinUvDownload() },
  });

  let closed = false;
  const harness: TestHarness = {
    server,
    boardsFolder,
    openedLinks,
    openedExternalLinks,
    consoleOutput,
    async fetchJson<T>(urlPath: string, init?: RequestInit) {
      const headers = new Headers(init?.headers);
      for (const [key, value] of Object.entries(server.authHeaders)) {
        if (!headers.has(key)) headers.set(key, value);
      }
      const response = await fetch(new URL(urlPath, server.url), { ...init, headers });
      const body = (await response.json()) as T;
      return { status: response.status, body };
    },
    async collectSse(urlPath: string, onEvent?: (event: AgentProgramSetupReport, controller: AbortController) => void) {
      const controller = new AbortController();
      const events: AgentProgramSetupReport[] = [];
      try {
        const response = await fetch(new URL(urlPath, server.url), { signal: controller.signal, headers: server.authHeaders });
        assert.equal(response.status, 200);
        const reader = response.body!.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split("\n\n");
          buffer = frames.pop() ?? "";
          for (const frame of frames) {
            const dataLine = frame.split("\n").find((line) => line.startsWith("data: "));
            if (dataLine === undefined) continue;
            const parsed = JSON.parse(dataLine.slice("data: ".length)) as AgentProgramSetupReport;
            events.push(parsed);
            onEvent?.(parsed, controller);
          }
        }
      } catch (error) {
        if ((error as Error).name !== "AbortError") throw error;
      }
      return events;
    },
    async close() {
      if (closed) return;
      closed = true;
      try {
        await server.close();
      } finally {
        console.log = origLog;
        console.warn = origWarn;
        console.error = origError;
      }
    },
  };
  activeHarnesses.push(harness);
  return harness;
}

async function writeScript(filePath: string, source: string): Promise<string> {
  await writeFile(filePath, source);
  await chmod(filePath, 0o755);
  return filePath;
}

async function readAllFilesText(folder: string): Promise<string> {
  const entries = await readdir(folder, { withFileTypes: true });
  const texts: string[] = [];
  for (const entry of entries) {
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) texts.push(await readAllFilesText(full));
    else texts.push(await readFile(full, "utf8"));
  }
  return texts.join("\n");
}

async function waitUntilProcessRunning(commandLine: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (countProcessesRunning(commandLine) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`Timed out waiting for process "${commandLine}" to start`);
}

test("redaction strips URLs, JSON-escaped slashes, quoted JSON tokens, quotes/angles inside links, percent-encoded links, ANSI codes and submitted secret parts", () => {
  const secrets = new Set(["MY-SECRET-CODE-42", "https://claude.ai/oauth/authorize?token=TOPSECRET"]);
  recordSubmittedSecretParts(secrets, "PART_CODE_1#PART_STATE_2");
  recordSubmittedSecretParts(secrets, "https://antigravity.google/oauth-callback?state=CB_STATE&code=4%2F0DECODED_SECRET");

  assert.doesNotMatch(
    redactSetupText("\x1b[32mVisit https://claude.ai/oauth/authorize?token=TOPSECRET and paste MY-SECRET-CODE-42\x1b[0m", secrets),
    /TOPSECRET|MY-SECRET-CODE-42|claude\.ai|\x1b/,
  );
  // JSON-escaped slashes (`\/` and `\u002f` / `\u002F`)
  assert.doesNotMatch(
    redactSetupText(String.raw`error: https:\/\/accounts.google.com\/o\/oauth2\/auth\u003fstate=LEAK\u0026code=SECRET`),
    /LEAK|SECRET|accounts\.google\.com/,
  );
  assert.doesNotMatch(
    redactSetupText(String.raw`{"url":"https:\u002f\u002faccounts.google.com\u002fo\u002foauth2\u002fauth\u003fstate=U2F_LEAK"}`),
    /U2F_LEAK|accounts\.google\.com/,
  );
  // Single quotes, angle brackets, and percent-encoded links inside links (and standalone percent-encoded links)
  assert.doesNotMatch(
    redactSetupText("see https://a.example/it's/x?plt=QUOTE_LEAK and https://a.example/x?a=1>token=ANGLE_LEAK"),
    /QUOTE_LEAK|ANGLE_LEAK|a\.example/,
  );
  assert.doesNotMatch(
    redactSetupText("outer https://a.example/x?next=https%3A%2F%2Fb.example%2Fy%3Ftoken%3DPCT_OUTER and bare https%3A%2F%2Fc.example%2Fz%3Fcode%3DPCT_BARE"),
    /PCT_OUTER|PCT_BARE|a\.example|b\.example|c\.example/,
  );
  // Quoted JSON keys and Bearer/API tokens
  assert.doesNotMatch(
    redactSetupText('{"code":"JSON_CODE_SECRET","access_token":"JSON_TOK_SECRET","refresh_token":"JSON_REF_SECRET"}'),
    /JSON_CODE_SECRET|JSON_TOK_SECRET|JSON_REF_SECRET/,
  );
  assert.doesNotMatch(
    redactSetupText("Authorization: Bearer eyJhbGciOi.secret.sig api_key=sk-1234567890abcdef token=abc123"),
    /eyJhbGciOi|sk-1234567890abcdef|abc123/,
  );
  // Separately echoed parts of Claude `code#state` and decoded callback `code`
  assert.doesNotMatch(redactSetupText("rejected code PART_CODE_1 with PART_STATE_2", secrets), /PART_CODE_1|PART_STATE_2/);
  assert.doesNotMatch(redactSetupText("rejected code 4/0DECODED_SECRET and 4%2F0DECODED_SECRET", secrets), /4\/0DECODED_SECRET|4%2F0DECODED_SECRET/);
  // Useful vendor error lines without secrets stay readable.
  assert.equal(redactSetupText("curl: (6) Could not resolve host: example.invalid"), "curl: (6) Could not resolve host: example.invalid");
});

test("URL and code validators accept valid sign-in inputs and reject invalid or untrusted ones", () => {
  assert.ok(validateClaudeSignInUrl("https://claude.ai/oauth/authorize?code=true&state=abc"));
  assert.ok(validateClaudeSignInUrl("https://claude.com/cai/oauth/authorize?state=abc"));
  assert.equal(validateClaudeSignInUrl("http://claude.ai/oauth"), undefined);
  assert.equal(validateClaudeSignInUrl("https://evil.example/oauth"), undefined);
  assert.equal(validateClaudeSignInUrl("https://user:pass@claude.ai/oauth"), undefined);
  assert.equal(validateClaudeCode(" good-code-123 "), "good-code-123");
  assert.equal(validateClaudeCode("bad code with space"), undefined);
  assert.equal(validateClaudeCode("   "), undefined);

  assert.ok(validateCodexSignInUrl("https://auth.openai.com/oauth/authorize?state=s"));
  assert.ok(validateCodexSignInUrl("https://chatgpt.com/auth/login"));
  assert.equal(validateCodexSignInUrl("https://evil.example/login"), undefined);

  const agyCodeAuth = parseAntigravityAuthorizationUrl(
    "https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=state-123",
  );
  assert.equal(agyCodeAuth?.kind, "code");
  assert.equal(validateAntigravityLoginResponse(agyCodeAuth!, "4/0A-valid_code.123"), "4/0A-valid_code.123");
  assert.equal(
    validateAntigravityLoginResponse(agyCodeAuth!, "https://antigravity.google/oauth-callback?state=state-123&code=abc"),
    "https://antigravity.google/oauth-callback?state=state-123&code=abc",
  );
  assert.equal(validateAntigravityLoginResponse(agyCodeAuth!, "https://antigravity.google/oauth-callback?state=wrong&code=abc"), undefined);
  assert.equal(validateAntigravityLoginResponse(agyCodeAuth!, "bad\ncode"), undefined);
  assert.equal(
    parseAntigravityAuthorizationUrl("https://accounts.google.com/o/oauth2/v2/auth?response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A45678%2F&state=s")?.kind,
    "loopback",
  );
  assert.equal(
    parseAntigravityAuthorizationUrl("https://accounts.google.com/o/oauth2/v2/auth?response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A80%2F&state=s"),
    undefined,
  );
});

test("install success streams redacted progress without touching board status and refreshes agent program to available", async () => {
  const targetBin = path.join(tempFolder, "installed-claude");
  const installerScript = await writeScript(
    path.join(tempFolder, "install-claude.sh"),
    `#!/bin/sh
echo "Downloading Claude Code from https://claude.ai/releases?token=INSTALL-SECRET-TOKEN"
sleep 0.05
echo "Installing binary into place"
cat <<'EOF' > "${targetBin}"
#!/bin/sh
exec "${STAND_IN_CLAUDE}" "$@"
EOF
chmod 755 "${targetBin}"
echo "Done installing"
`,
  );
  const claude = new ClaudeCodeConnection(targetBin, {
    stopGraceMs: STOP_GRACE_MS,
    setup: { installCommand: { command: installerScript, args: [] } },
  });
  const harness = await startHarness([claude]);

  // Create a v2 project so we can verify the project's state and folder stay untouched during setup.
  const sourceFile = path.join(tempFolder, "notes.txt");
  await writeFile(sourceFile, "sample source\n");
  const created = await harness.fetchJson<{ evaluated: { project: { id: string } } }>("/api/v2/projects", {
    method: "POST",
    body: JSON.stringify({ title: "Setup Check", question: "Test question?", sourcePaths: [sourceFile], startIntake: false }),
  });
  assert.equal(created.status, 201);
  const projectId = created.body.evaluated.project.id;
  const projectBefore = (await harness.fetchJson<{ activeRuns: unknown[] }>(`/api/v2/projects/${encodeURIComponent(projectId)}`)).body;

  const initialReports = (await harness.fetchJson<AgentProgramReport[]>("/api/agent-programs")).body;
  assert.equal(initialReports[0]!.setupAction, "install");
  assert.match(initialReports[0]!.unavailableReason!, /^not installed:/);

  const started = await harness.fetchJson<AgentProgramSetupReport>("/api/agent-programs/Claude%20Code/setup", {
    method: "POST",
    body: JSON.stringify({ action: "install" }),
  });
  assert.equal(started.status, 201);

  const events = await harness.collectSse(`/api/agent-programs/Claude%20Code/setup/${started.body.operationId}/events`);
  assert.ok(events.some((event) => event.phase === "running" && event.message.includes("Installing binary into place")));
  assert.equal(events.at(-1)!.phase, "succeeded");
  assert.equal(events.at(-1)!.manualCommand, null);

  // Refreshed agent program list now shows Claude Code available with its models.
  const refreshed = (await harness.fetchJson<AgentProgramReport[]>("/api/agent-programs")).body;
  assert.equal(refreshed[0]!.unavailableReason, null);
  assert.equal(refreshed[0]!.setupAction, null);
  assert.equal(refreshed[0]!.models.length, 2);

  // Neither the project state, project folder, SSE events, nor console logs saw the installer URL/token or install progress.
  const projectAfter = (await harness.fetchJson<{ activeRuns: unknown[] }>(`/api/v2/projects/${encodeURIComponent(projectId)}`)).body;
  assert.deepEqual(projectAfter.activeRuns, []);
  assert.deepEqual(projectAfter.activeRuns, projectBefore.activeRuns);
  const allCombined = JSON.stringify(events) + harness.consoleOutput.join("\n") + (await readAllFilesText(harness.boardsFolder));
  assert.doesNotMatch(allCombined, /INSTALL-SECRET-TOKEN|claude\.ai\/releases/);
});

test("install and the three sign-ins give the agent program the environment its runs get, with their own setup variables added, and no unrelated variable of the app", async (t) => {
  process.env.DEEP_DIVE_UNRELATED_SERVICE_TOKEN = "unrelated-dummy-value";
  t.after(() => delete process.env.DEEP_DIVE_UNRELATED_SERVICE_TOKEN);
  const envFolder = path.join(tempFolder, "setup-env");
  await mkdir(envFolder);
  // Each stand-in writes the environment it was given and fails, so that no install or sign-in happens.
  const recordEnv = (name: string) => writeScript(path.join(tempFolder, name), `#!/bin/sh\nenv > "${envFolder}/${name}"\nexit 1\n`);
  const setup = { signInTimeoutMs: 5000, installCommand: { command: await recordEnv("install"), args: [] } };
  const claude = new ClaudeCodeConnection(await recordEnv("claude"), { stopGraceMs: STOP_GRACE_MS, setup });
  const codex = new CodexConnection(await recordEnv("codex"), { stopGraceMs: STOP_GRACE_MS, setup });
  const antigravity = new AntigravityConnection(await recordEnv("agy"), { stopGraceMs: STOP_GRACE_MS, setup });
  const callbacks = { openSignInLink: async () => {}, onUpdate: () => {} };
  const running = [claude.setup.startInstall!(callbacks), claude.setup.startSignIn(callbacks), codex.setup.startSignIn(callbacks), antigravity.setup.startSignIn(callbacks)];
  assert.deepEqual((await Promise.allSettled(running.map((setup) => setup.done))).map((ended) => ended.status), ["rejected", "rejected", "rejected", "rejected"]);

  const readNames = async (name: string) =>
    new Set((await readFile(path.join(envFolder, name), "utf8")).split("\n").filter((line) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(line)).map((line) => line.slice(0, line.indexOf("="))));
  const names = Object.fromEntries(await Promise.all(["install", "claude", "codex", "agy"].map(async (name) => [name, await readNames(name)] as const)));
  for (const [name, given] of Object.entries(names)) {
    assert.ok(!given.has("DEEP_DIVE_UNRELATED_SERVICE_TOKEN"), `${name} got the unrelated variable`);
    assert.ok(given.has("PATH") && given.has("HOME"), `${name} got PATH and HOME`);
  }
  assert.ok(names.claude!.has("BROWSER") && names.agy!.has("BROWSER"), "the sign-ins that open a link get the app's browser helper");
  assert.equal(names.agy!.has("AGY_CLI_DISABLE_AUTO_UPDATE"), true);
});

test("install success into a signed-out CLI transitions picker to Sign in", async () => {
  const targetBin = path.join(tempFolder, "installed-codex");
  const installerScript = await writeScript(
    path.join(tempFolder, "install-codex.sh"),
    `#!/bin/sh
echo "Installing Codex"
cat <<'EOF' > "${targetBin}"
#!/bin/sh
STAND_IN_VARIANT=signed-out exec "${STAND_IN_CODEX}" "$@"
EOF
chmod 755 "${targetBin}"
`,
  );
  const codex = new CodexConnection(targetBin, {
    stopGraceMs: STOP_GRACE_MS,
    setup: { installCommand: { command: installerScript, args: [] } },
  });
  const harness = await startHarness([codex]);
  const started = await harness.fetchJson<AgentProgramSetupReport>("/api/agent-programs/Codex/setup", {
    method: "POST",
    body: JSON.stringify({ action: "install" }),
  });
  const events = await harness.collectSse(`/api/agent-programs/Codex/setup/${started.body.operationId}/events`);
  assert.equal(events.at(-1)!.phase, "succeeded");
  assert.match(events.at(-1)!.message, /installed/i);

  const refreshed = (await harness.fetchJson<AgentProgramReport[]>("/api/agent-programs")).body;
  assert.equal(refreshed[0]!.setupAction, "sign-in");
  assert.match(refreshed[0]!.unavailableReason!, /^not signed in:/);
});

test("install failure reports plain redacted reason and exact official manual command", async () => {
  const failingScript = await writeScript(
    path.join(tempFolder, "fail-install.sh"),
    `#!/bin/sh
echo "network error reaching https://download.example/pkg?token=FAIL-SECRET-99" >&2
exit 22
`,
  );
  const noopScript = await writeScript(path.join(tempFolder, "noop-install.sh"), "#!/bin/sh\nexit 0\n");
  const claude = new ClaudeCodeConnection(path.join(tempFolder, "missing-claude"), {
    stopGraceMs: STOP_GRACE_MS,
    setup: { installCommand: { command: failingScript, args: [] } },
  });
  const codex = new CodexConnection(path.join(tempFolder, "missing-codex"), {
    stopGraceMs: STOP_GRACE_MS,
    setup: { installCommand: { command: noopScript, args: [] } },
  });
  const antigravity = new AntigravityConnection(path.join(tempFolder, "missing-agy"), {
    stopGraceMs: STOP_GRACE_MS,
    setup: { installCommand: { command: failingScript, args: [] } },
  });
  const harness = await startHarness([claude, codex, antigravity]);

  // Non-zero exit code for Claude Code.
  const startedClaude = await harness.fetchJson<AgentProgramSetupReport>("/api/agent-programs/Claude%20Code/setup", {
    method: "POST",
    body: JSON.stringify({ action: "install" }),
  });
  const claudeEvents = await harness.collectSse(`/api/agent-programs/Claude%20Code/setup/${startedClaude.body.operationId}/events`);
  const claudeFinal = claudeEvents.at(-1)!;
  assert.equal(claudeFinal.phase, "failed");
  assert.match(claudeFinal.message, /exit code 22/);
  assert.doesNotMatch(claudeFinal.message, /FAIL-SECRET-99|download\.example/);
  assert.equal(claudeFinal.manualCommand, CLAUDE_CODE_INSTALL_COMMAND);

  // Exit 0 without producing the binary for Codex.
  const startedCodex = await harness.fetchJson<AgentProgramSetupReport>("/api/agent-programs/Codex/setup", {
    method: "POST",
    body: JSON.stringify({ action: "install" }),
  });
  const codexEvents = await harness.collectSse(`/api/agent-programs/Codex/setup/${startedCodex.body.operationId}/events`);
  const codexFinal = codexEvents.at(-1)!;
  assert.equal(codexFinal.phase, "failed");
  assert.match(codexFinal.message, /still not found/);
  assert.equal(codexFinal.manualCommand, CODEX_INSTALL_COMMAND);

  // Non-zero exit code for Antigravity.
  const startedAgy = await harness.fetchJson<AgentProgramSetupReport>("/api/agent-programs/Antigravity/setup", {
    method: "POST",
    body: JSON.stringify({ action: "install" }),
  });
  const agyEvents = await harness.collectSse(`/api/agent-programs/Antigravity/setup/${startedAgy.body.operationId}/events`);
  assert.equal(agyEvents.at(-1)!.phase, "failed");
  assert.equal(agyEvents.at(-1)!.manualCommand, ANTIGRAVITY_INSTALL_COMMAND);
  assert.doesNotMatch(harness.consoleOutput.join("\n"), /FAIL-SECRET-99/);
});

test("Claude Code sign-in opens validated browser link, accepts pasted code, refreshes models, and leaks nothing", async () => {
  const stateFile = path.join(tempFolder, "claude-signed-in");
  const receivedFile = path.join(tempFolder, "claude-received-code");
  const signInUrl = "https://claude.ai/oauth/authorize?code=true&state=CLAUDE-LINK-SECRET-1";
  const secretCode = "CLAUDE-PASTED-CODE-777";
  const loginScript = await writeScript(
    path.join(tempFolder, "claude-signin-login.mjs"),
    `import { writeFileSync } from "node:fs";
console.log("Opening browser to sign in...");
console.log("${signInUrl}");
process.stdout.write("Paste code here if prompted > ");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  if (!input.includes("\\n")) return;
  const code = input.split("\\n")[0].trim();
  writeFileSync("${receivedFile}", code);
  if (code !== "${secretCode}") {
    console.error("Rejected code " + code + " for ${signInUrl}");
    process.exit(1);
  }
  writeFileSync("${stateFile}", "ok");
  console.log("Login successful.");
  process.exit(0);
});
`,
  );
  const standIn = await writeScript(
    path.join(tempFolder, "claude-signin-standin"),
    `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "login" ]; then
  exec "${process.execPath}" "${loginScript}" "$@"
fi
if [ -f "${stateFile}" ]; then
  exec "${STAND_IN_CLAUDE}" "$@"
fi
STAND_IN_VARIANT=signed-out exec "${STAND_IN_CLAUDE}" "$@"
`,
  );

  const claude = new ClaudeCodeConnection(standIn, { stopGraceMs: STOP_GRACE_MS });
  const harness = await startHarness([claude]);
  const before = (await harness.fetchJson<AgentProgramReport[]>("/api/agent-programs")).body;
  assert.equal(before[0]!.setupAction, "sign-in");

  const started = await harness.fetchJson<AgentProgramSetupReport>("/api/agent-programs/Claude%20Code/setup", {
    method: "POST",
    body: JSON.stringify({ action: "sign-in" }),
  });
  const opId = started.body.operationId;
  let submittedInvalid = false;
  let submittedValid = false;
  const events = await harness.collectSse(`/api/agent-programs/Claude%20Code/setup/${opId}/events`, (event) => {
    if (event.phase === "waiting-for-code" && !submittedInvalid) {
      submittedInvalid = true;
      void (async () => {
        // Invalid code with whitespace must return 400 and keep sign-in open without echoing input.
        const bad = await harness.fetchJson<{ error: string }>(`/api/agent-programs/Claude%20Code/setup/${opId}/code`, {
          method: "POST",
          body: JSON.stringify({ code: "bad secret with spaces" }),
        });
        assert.equal(bad.status, 400);
        assert.doesNotMatch(bad.body.error, /bad secret/);

        submittedValid = true;
        const ok = await harness.fetchJson<AgentProgramSetupReport>(`/api/agent-programs/Claude%20Code/setup/${opId}/code`, {
          method: "POST",
          body: JSON.stringify({ code: ` ${secretCode} ` }),
        });
        assert.equal(ok.status, 200);
      })();
    }
  });

  assert.equal(submittedValid, true);
  assert.deepEqual(harness.openedLinks, [signInUrl]);
  assert.equal(events.at(-1)!.phase, "succeeded");
  assert.equal(await readFile(receivedFile, "utf8"), secretCode);

  const after = (await harness.fetchJson<AgentProgramReport[]>("/api/agent-programs")).body;
  assert.equal(after[0]!.unavailableReason, null);
  assert.equal(after[0]!.models.length, 2);

  // Verify zero leakage into SSE events, agent program reports, console output, or board folders.
  const everything = JSON.stringify(events) + JSON.stringify(after) + harness.consoleOutput.join("\n") + (await readAllFilesText(harness.boardsFolder));
  assert.doesNotMatch(everything, /CLAUDE-LINK-SECRET-1|CLAUDE-PASTED-CODE-777|claude\.ai\/oauth/);
});

test("Claude Code localhost browser callback sign-in completes without pasting a code", async () => {
  const stateFile = path.join(tempFolder, "claude-local-signed-in");
  const callbackReady = path.join(tempFolder, "claude-callback-ready");
  const openedUrl = "https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A41234%2Fcallback&state=LOCAL-SECRET-2";
  const loginScript = await writeScript(
    path.join(tempFolder, "claude-local-login.mjs"),
    `import { existsSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
spawnSync(process.env.BROWSER, ["${openedUrl}"], { stdio: "ignore" });
const wait = setInterval(() => {
  if (!existsSync("${callbackReady}")) return;
  clearInterval(wait);
  writeFileSync("${stateFile}", "ok");
  process.exit(0);
}, 20);
`,
  );
  const standIn = await writeScript(
    path.join(tempFolder, "claude-local-standin"),
    `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "login" ]; then
  exec "${process.execPath}" "${loginScript}" "$@"
fi
if [ -f "${stateFile}" ]; then
  exec "${STAND_IN_CLAUDE}" "$@"
fi
STAND_IN_VARIANT=signed-out exec "${STAND_IN_CLAUDE}" "$@"
`,
  );

  const claude = new ClaudeCodeConnection(standIn, { stopGraceMs: STOP_GRACE_MS });
  const harness = await startHarness([claude], {
    onOpenSignInLink: async () => {
      // Simulate the browser hitting Claude's localhost callback shortly after opening.
      setTimeout(() => void writeFile(callbackReady, "done"), 50);
    },
  });

  const started = await harness.fetchJson<AgentProgramSetupReport>("/api/agent-programs/Claude%20Code/setup", {
    method: "POST",
    body: JSON.stringify({ action: "sign-in" }),
  });
  const events = await harness.collectSse(`/api/agent-programs/Claude%20Code/setup/${started.body.operationId}/events`);
  assert.deepEqual(harness.openedLinks, [openedUrl]);
  assert.deepEqual(harness.openedExternalLinks, []);
  assert.ok(events.some((event) => event.phase === "waiting-for-browser"));
  assert.equal(events.at(-1)!.phase, "succeeded");
  assert.doesNotMatch(JSON.stringify(events) + harness.consoleOutput.join("\n"), /LOCAL-SECRET-2|claude\.com/);
});

test("Codex sign-in drives codex app-server, opens ChatGPT link, verifies account, and fails cleanly with manual command", async () => {
  const stateFile = path.join(tempFolder, "codex-signed-in");
  const modeFile = path.join(tempFolder, "codex-mode");
  const authUrl = "https://auth.openai.com/oauth/authorize?state=CODEX-SECRET-TOKEN-88";
  const appServerScript = await writeScript(
    path.join(tempFolder, "codex-app-server.mjs"),
    `import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const mode = existsSync("${modeFile}") ? readFileSync("${modeFile}", "utf8").trim() : "succeed";
let signedIn = false;
const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") return write({ id, result: { userAgent: "stand-in/0.172.0" } });
  if (method === "account/login/start") {
    write({ id, result: { type: "chatgpt", loginId: "login-1", authUrl: "${authUrl}" } });
    setTimeout(() => {
      // Unrelated completion must be ignored.
      write({ method: "account/login/completed", params: { loginId: "other-login", success: false, error: "ignore me" } });
      if (mode === "fail") {
        write({ method: "account/login/completed", params: { loginId: "login-1", success: false, error: "denied at ${authUrl}" } });
      } else {
        signedIn = true;
        writeFileSync("${stateFile}", "ok");
        write({ method: "account/login/completed", params: { loginId: "login-1", success: true, error: null } });
      }
    }, 40);
    return;
  }
  if (method === "account/read") return write({ id, result: { account: signedIn ? { type: "chatgpt" } : null } });
  if (method === "account/login/cancel") return write({ id, result: { status: "canceled" } });
});
`,
  );
  const standIn = await writeScript(
    path.join(tempFolder, "codex-signin-standin"),
    `#!/bin/sh
if [ "$1" = "app-server" ]; then
  exec "${process.execPath}" "${appServerScript}" "$@"
fi
if [ -f "${stateFile}" ]; then
  exec "${STAND_IN_CODEX}" "$@"
fi
STAND_IN_VARIANT=signed-out exec "${STAND_IN_CODEX}" "$@"
`,
  );

  const codex = new CodexConnection(standIn, { stopGraceMs: STOP_GRACE_MS });
  const harness = await startHarness([codex]);

  // First test failure: redacted reason + manual command, no leaked token/URL.
  await writeFile(modeFile, "fail");
  const failedStart = await harness.fetchJson<AgentProgramSetupReport>("/api/agent-programs/Codex/setup", {
    method: "POST",
    body: JSON.stringify({ action: "sign-in" }),
  });
  const failedEvents = await harness.collectSse(`/api/agent-programs/Codex/setup/${failedStart.body.operationId}/events`);
  assert.equal(failedEvents.at(-1)!.phase, "failed");
  assert.equal(failedEvents.at(-1)!.manualCommand, `${standIn} login`);
  assert.doesNotMatch(JSON.stringify(failedEvents), /CODEX-SECRET-TOKEN-88|auth\.openai\.com/);

  // Then test success: opens browser link, completes, verifies account, refreshes models.
  await writeFile(modeFile, "succeed");
  const okStart = await harness.fetchJson<AgentProgramSetupReport>("/api/agent-programs/Codex/setup", {
    method: "POST",
    body: JSON.stringify({ action: "sign-in" }),
  });
  const okEvents = await harness.collectSse(`/api/agent-programs/Codex/setup/${okStart.body.operationId}/events`);
  assert.equal(okEvents.at(-1)!.phase, "succeeded");
  assert.equal(harness.openedLinks.at(-1), authUrl);

  const reports = (await harness.fetchJson<AgentProgramReport[]>("/api/agent-programs")).body;
  assert.equal(reports[0]!.unavailableReason, null);
  assert.equal(reports[0]!.models.length, 2);
  assert.doesNotMatch(JSON.stringify(okEvents) + harness.consoleOutput.join("\n"), /CODEX-SECRET-TOKEN-88|auth\.openai\.com/);
});

test("Antigravity sign-in runs agy acp --login, validates code paste, refreshes models, and fails cleanly with manual command", async () => {
  const profileHome = path.join(tempFolder, "Deep Dive", "antigravity");
  const stateFile = path.join(profileHome, "agy-signed-in");
  const receivedFile = path.join(tempFolder, "agy-received-code");
  const modeFile = path.join(tempFolder, "agy-mode");
  const agyState = "AGY-STATE-SECRET-55";
  const authUrl = `https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=${agyState}`;
  const secretCode = "4/0A-AGY-SECRET-CODE-999";
  const loginScript = await writeScript(
    path.join(tempFolder, "agy-signin-login.mjs"),
    `import { existsSync, readFileSync, writeFileSync } from "node:fs";
const mode = existsSync("${modeFile}") ? readFileSync("${modeFile}", "utf8").trim() : "succeed";
if (mode === "fail") {
  console.error("Failed to sign in at ${authUrl}");
  process.exit(1);
}
console.log("Open this link in your browser:");
console.log("${authUrl}");
process.stdout.write("Enter authorization code: ");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  if (!input.includes("\\n")) return;
  const code = input.split("\\n")[0].trim();
  writeFileSync("${receivedFile}", code);
  writeFileSync("${stateFile}", "ok");
  process.exit(0);
});
`,
  );
  const standIn = await writeScript(
    path.join(tempFolder, "agy-signin-standin"),
    `#!/bin/sh
[ "$HOME" = "${profileHome}" ] && [ "$GEMINI_HOME" = "$HOME/.gemini" ] && [ "$AGY_ACP_FORCE_FILE_STORAGE" = 1 ] && [ -n "$SSH_CONNECTION" ] || exit 9
if [ "$1" = "acp" ]; then
  exec "${process.execPath}" "${loginScript}" "$@"
fi
if [ -f "${stateFile}" ]; then
  exec "${STAND_IN_ANTIGRAVITY}" "$@"
fi
STAND_IN_VARIANT=signed-out exec "${STAND_IN_ANTIGRAVITY}" "$@"
`,
  );

  const agy = new AntigravityConnection(standIn, { profileHome, stopGraceMs: STOP_GRACE_MS });
  const harness = await startHarness([agy]);

  // Failure path: redacted error + exact manual command.
  await writeFile(modeFile, "fail");
  const failedStart = await harness.fetchJson<AgentProgramSetupReport>("/api/agent-programs/Antigravity/setup", {
    method: "POST",
    body: JSON.stringify({ action: "sign-in" }),
  });
  const failedEvents = await harness.collectSse(`/api/agent-programs/Antigravity/setup/${failedStart.body.operationId}/events`);
  assert.equal(failedEvents.at(-1)!.phase, "failed");
  assert.equal(failedEvents.at(-1)!.manualCommand, agy.setup.manualSignInCommand);
  assert.ok(agy.setup.manualSignInCommand.includes(profileHome));
  assert.doesNotMatch(JSON.stringify(failedEvents), /AGY-STATE-SECRET-55|accounts\.google\.com/);

  // Success path: opens Google link, rejects mismatched state callback URL, accepts valid code, refreshes models.
  await writeFile(modeFile, "succeed");
  const okStart = await harness.fetchJson<AgentProgramSetupReport>("/api/agent-programs/Antigravity/setup", {
    method: "POST",
    body: JSON.stringify({ action: "sign-in" }),
  });
  const opId = okStart.body.operationId;
  let sentCode = false;
  const okEvents = await harness.collectSse(`/api/agent-programs/Antigravity/setup/${opId}/events`, (event) => {
    if (event.phase === "waiting-for-code" && !sentCode) {
      sentCode = true;
      void (async () => {
        const wrongState = await harness.fetchJson<{ error: string }>(`/api/agent-programs/Antigravity/setup/${opId}/code`, {
          method: "POST",
          body: JSON.stringify({ code: "https://antigravity.google/oauth-callback?state=WRONG&code=123" }),
        });
        assert.equal(wrongState.status, 400);

        const ok = await harness.fetchJson<AgentProgramSetupReport>(`/api/agent-programs/Antigravity/setup/${opId}/code`, {
          method: "POST",
          body: JSON.stringify({ code: secretCode }),
        });
        assert.equal(ok.status, 200);
      })();
    }
  });

  assert.equal(sentCode, true);
  assert.deepEqual(harness.openedLinks, [authUrl]);
  assert.equal(okEvents.at(-1)!.phase, "succeeded");
  assert.equal(await readFile(receivedFile, "utf8"), secretCode);
  const reopened = new AntigravityConnection(standIn, { profileHome });
  assert.equal((await reopened.listModels()).length, 3);

  const reports = (await harness.fetchJson<AgentProgramReport[]>("/api/agent-programs")).body;
  assert.equal(reports[0]!.unavailableReason, null);
  assert.equal(reports[0]!.models.length, 3);
  assert.doesNotMatch(
    JSON.stringify(okEvents) + JSON.stringify(reports) + harness.consoleOutput.join("\n"),
    /AGY-STATE-SECRET-55|AGY-SECRET-CODE-999|accounts\.google\.com/,
  );
});

test("closing the picker mid-install (DELETE, SSE disconnect) and server.close() kill stubborn processes cleanly", async () => {
  const marker1 = String(8100 + (process.pid % 500));
  const marker2 = String(8600 + (process.pid % 500));
  const marker3 = String(9100 + (process.pid % 500));

  const makeStubbornInstaller = (marker: string) =>
    writeScript(
      path.join(tempFolder, `stubborn-install-${marker}.sh`),
      `#!/bin/sh
trap '' TERM
perl -e 'setpgrp(0,0); exec "sleep", "${marker}"' &
echo "Installing step 1"
sleep 60
`,
    );

  // 1. Explicit DELETE (closing the picker / pressing Cancel).
  const claude1 = new ClaudeCodeConnection(path.join(tempFolder, "no-claude-1"), {
    stopGraceMs: STOP_GRACE_MS,
    setup: { installCommand: { command: await makeStubbornInstaller(marker1), args: [] } },
  });
  const harness1 = await startHarness([claude1]);
  const start1 = await harness1.fetchJson<AgentProgramSetupReport>("/api/agent-programs/Claude%20Code/setup", {
    method: "POST",
    body: JSON.stringify({ action: "install" }),
  });
  await waitUntilProcessRunning(`sleep ${marker1}`);
  const cancelled = await harness1.fetchJson<AgentProgramSetupReport>(`/api/agent-programs/Claude%20Code/setup/${start1.body.operationId}`, {
    method: "DELETE",
  });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.phase, "cancelled");
  assert.equal(await waitUntilGone(`sleep ${marker1}`), 0);

  // 2. SSE disconnect (picker tab closed mid-install).
  const claude2 = new ClaudeCodeConnection(path.join(tempFolder, "no-claude-2"), {
    stopGraceMs: STOP_GRACE_MS,
    setup: { installCommand: { command: await makeStubbornInstaller(marker2), args: [] } },
  });
  const harness2 = await startHarness([claude2]);
  const start2 = await harness2.fetchJson<AgentProgramSetupReport>("/api/agent-programs/Claude%20Code/setup", {
    method: "POST",
    body: JSON.stringify({ action: "install" }),
  });
  await harness2.collectSse(`/api/agent-programs/Claude%20Code/setup/${start2.body.operationId}/events`, (event, controller) => {
    if (event.phase === "running") {
      void waitUntilProcessRunning(`sleep ${marker2}`).then(() => controller.abort());
    }
  });
  assert.equal(await waitUntilGone(`sleep ${marker2}`), 0);

  // 3. server.close() mid-install.
  const claude3 = new ClaudeCodeConnection(path.join(tempFolder, "no-claude-3"), {
    stopGraceMs: STOP_GRACE_MS,
    setup: { installCommand: { command: await makeStubbornInstaller(marker3), args: [] } },
  });
  const harness3 = await startHarness([claude3]);
  await harness3.fetchJson<AgentProgramSetupReport>("/api/agent-programs/Claude%20Code/setup", {
    method: "POST",
    body: JSON.stringify({ action: "install" }),
  });
  await waitUntilProcessRunning(`sleep ${marker3}`);
  await harness3.close();
  assert.equal(await waitUntilGone(`sleep ${marker3}`), 0);
});

test("closing the picker mid-sign-in and server.close() cancel sign-in cleanly and leave no orphaned processes", async () => {
  const marker1 = String(9600 + (process.pid % 200));
  const marker2 = String(9800 + (process.pid % 200));
  const cancelLog = path.join(tempFolder, "codex-cancel-log.txt");

  const makeStubbornClaudeSignIn = (marker: string) =>
    writeScript(
      path.join(tempFolder, `stubborn-claude-signin-${marker}`),
      `#!/usr/bin/env node
import { spawn } from "node:child_process";
process.on("SIGTERM", () => {});
spawn("perl", ["-e", 'setpgrp(0,0); exec "sleep", "${marker}"'], { stdio: "ignore" });
console.log("https://claude.ai/oauth/authorize?code=true&state=STUBBORN-SECRET");
process.stdout.write("Paste code here if prompted > ");
setInterval(() => {}, 1000);
`,
    );

  const stubbornCodexSignIn = await writeScript(
    path.join(tempFolder, "stubborn-codex-signin"),
    `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
process.on("SIGTERM", () => {});
spawn("perl", ["-e", 'setpgrp(0,0); exec "sleep", "${marker2}"'], { stdio: "ignore" });
const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  appendFileSync("${cancelLog}", method + "\\n");
  if (id === undefined) return;
  if (method === "initialize") return write({ id, result: { userAgent: "stand-in/0.172.0" } });
  if (method === "account/login/start") return write({ id, result: { type: "chatgpt", loginId: "login-hang", authUrl: "https://auth.openai.com/oauth/authorize?state=HANG" } });
  if (method === "account/login/cancel") return write({ id, result: { status: "canceled" } });
});
setInterval(() => {}, 1000);
`,
  );

  // 1. Explicit DELETE mid-sign-in for Claude Code.
  const harness1 = await startHarness([new ClaudeCodeConnection(await makeStubbornClaudeSignIn(marker1), { stopGraceMs: STOP_GRACE_MS })]);
  const start1 = await harness1.fetchJson<AgentProgramSetupReport>("/api/agent-programs/Claude%20Code/setup", {
    method: "POST",
    body: JSON.stringify({ action: "sign-in" }),
  });
  await waitUntilProcessRunning(`sleep ${marker1}`);
  const cancelled = await harness1.fetchJson<AgentProgramSetupReport>(`/api/agent-programs/Claude%20Code/setup/${start1.body.operationId}`, {
    method: "DELETE",
  });
  assert.equal(cancelled.body.phase, "cancelled");
  assert.equal(await waitUntilGone(`sleep ${marker1}`), 0);

  // 2. server.close() mid-sign-in for Codex sends account/login/cancel and kills descendants.
  const harness2 = await startHarness([new CodexConnection(stubbornCodexSignIn, { stopGraceMs: STOP_GRACE_MS })]);
  const start2 = await harness2.fetchJson<AgentProgramSetupReport>("/api/agent-programs/Codex/setup", {
    method: "POST",
    body: JSON.stringify({ action: "sign-in" }),
  });
  await harness2.collectSse(`/api/agent-programs/Codex/setup/${start2.body.operationId}/events`, (event, controller) => {
    if (event.phase === "waiting-for-browser") controller.abort();
  });
  await harness2.close();
  assert.equal(await waitUntilGone(`sleep ${marker2}`), 0);
  const methods = await readFile(cancelLog, "utf8");
  assert.match(methods, /account\/login\/cancel/);
});

test("openSignInLink failure during sign-in redacts URL, cancels process, and reports manual command", async () => {
  const marker = String(9400 + (process.pid % 150));
  const secretUrl = "https://claude.ai/oauth/authorize?code=true&state=BROWSER-FAIL-SECRET";
  const standIn = await writeScript(
    path.join(tempFolder, "claude-open-fail"),
    `#!/usr/bin/env node
import { spawn } from "node:child_process";
spawn("perl", ["-e", 'setpgrp(0,0); exec "sleep", "${marker}"'], { stdio: "ignore" });
console.log("${secretUrl}");
setInterval(() => {}, 1000);
`,
  );
  const harness = await startHarness([new ClaudeCodeConnection(standIn, { stopGraceMs: STOP_GRACE_MS })], {
    onOpenSignInLink: async (url) => {
      throw new Error(`Could not launch browser for ${url}`);
    },
  });
  const started = await harness.fetchJson<AgentProgramSetupReport>("/api/agent-programs/Claude%20Code/setup", {
    method: "POST",
    body: JSON.stringify({ action: "sign-in" }),
  });
  const events = await harness.collectSse(`/api/agent-programs/Claude%20Code/setup/${started.body.operationId}/events`);
  const final = events.at(-1)!;
  assert.equal(final.phase, "failed");
  assert.equal(final.manualCommand, `${standIn} auth login`);
  assert.doesNotMatch(final.message, /BROWSER-FAIL-SECRET|claude\.ai/);
  assert.equal(await waitUntilGone(`sleep ${marker}`), 0);
});

test("Codex app-server exiting after account/login/completed before account/read fails promptly without hanging cancel or server.close", async () => {
  const authUrl = "https://auth.openai.com/oauth/authorize?state=CODEX-EARLY-EXIT";
  const appServerScript = await writeScript(
    path.join(tempFolder, "codex-early-exit.mjs"),
    `import { createInterface } from "node:readline";
const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") return write({ id, result: { userAgent: "stand-in/0.172.0" } });
  if (method === "account/login/start") {
    write({ id, result: { type: "chatgpt", loginId: "login-race", authUrl: "${authUrl}" } });
    write({ method: "account/login/completed", params: { loginId: "login-race", success: true, error: null } });
    // Exit immediately while openSignInLink is still running, before account/read is sent.
    process.exit(0);
  }
});
`,
  );
  const standIn = await writeScript(
    path.join(tempFolder, "codex-early-exit-standin"),
    `#!/bin/sh
if [ "$1" = "app-server" ]; then
  exec "${process.execPath}" "${appServerScript}" "$@"
fi
STAND_IN_VARIANT=signed-out exec "${STAND_IN_CODEX}" "$@"
`,
  );

  let loginCallbackAt: number | undefined;
  const codex = new CodexConnection(standIn, { stopGraceMs: STOP_GRACE_MS, setup: { signInTimeoutMs: 8000 } });
  const harness = await startHarness([codex], {
    onOpenSignInLink: async () => {
      loginCallbackAt = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 80));
    },
  });

  const started = await harness.fetchJson<AgentProgramSetupReport>("/api/agent-programs/Codex/setup", {
    method: "POST",
    body: JSON.stringify({ action: "sign-in" }),
  });
  const events = await harness.collectSse(`/api/agent-programs/Codex/setup/${started.body.operationId}/events`);
  const completedAt = Date.now();
  assert.ok(loginCallbackAt !== undefined, "Expected onOpenSignInLink callback to run");
  const elapsedFromCallbackMs = completedAt - loginCallbackAt;
  const final = events.at(-1)!;
  assert.equal(final.phase, "failed");
  assert.match(final.message, /stopped before sign-in finished/i, `Expected early-exit message, got: ${final.message}`);
  assert.doesNotMatch(final.message, /timed out/i, `Expected early exit rather than timeout, got: ${final.message}`);
  assert.ok(
    elapsedFromCallbackMs < 2000,
    `Expected prompt early-exit failure from login callback (< 2000 ms vs 8000 ms timeout), took ${elapsedFromCallbackMs} ms`,
  );

  const closeStart = Date.now();
  await harness.close();
  assert.ok(Date.now() - closeStart < 1500, "server.close() hung after Codex early exit");
});

test("abandoned setup operation without an attached SSE stream is automatically cancelled after grace period", async () => {
  const marker = String(9550 + (process.pid % 100));
  const installer = await writeScript(
    path.join(tempFolder, `abandoned-install-${marker}.sh`),
    `#!/bin/sh
trap '' TERM
perl -e 'setpgrp(0,0); exec "sleep", "${marker}"' &
sleep 60
`,
  );
  const claude = new ClaudeCodeConnection(path.join(tempFolder, "no-claude-abandoned"), {
    stopGraceMs: STOP_GRACE_MS,
    setup: { installCommand: { command: installer, args: [] } },
  });
  const harness = await startHarness([claude], { setupAttachGraceMs: 1800 });

  const started = await harness.fetchJson<AgentProgramSetupReport>("/api/agent-programs/Claude%20Code/setup", {
    method: "POST",
    body: JSON.stringify({ action: "install" }),
  });
  assert.equal(started.status, 201);
  await waitUntilProcessRunning(`sleep ${marker}`);

  // Never attach SSE and never call DELETE: grace timer must cancel and kill the child process.
  let report = started.body;
  for (let i = 0; i < 80 && report.phase !== "cancelled"; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    report = (await harness.fetchJson<AgentProgramSetupReport>(`/api/agent-programs/Claude%20Code/setup/${started.body.operationId}`)).body;
  }
  assert.equal(report.phase, "cancelled");
  assert.equal(await waitUntilGone(`sleep ${marker}`), 0);
});

test("Install is offered only for default maker commands on PATH; missing custom commands name settings.json and refuse Install", async () => {
  const origPath = process.env.PATH;
  const emptyBin = path.join(tempFolder, "empty-path");
  await mkdir(emptyBin, { recursive: true });
  process.env.PATH = emptyBin;
  try {
    const defaultClaude = new ClaudeCodeConnection("claude", { stopGraceMs: STOP_GRACE_MS });
    const customPathCodex = new CodexConnection(path.join(tempFolder, "custom-codex"), { stopGraceMs: STOP_GRACE_MS });
    const customNameAgy = new AntigravityConnection("my-custom-agy", { stopGraceMs: STOP_GRACE_MS });
    const harness = await startHarness([defaultClaude, customPathCodex, customNameAgy]);

    const reports = (await harness.fetchJson<AgentProgramReport[]>("/api/agent-programs")).body;
    assert.equal(reports[0]!.setupAction, "install");
    assert.doesNotMatch(reports[0]!.unavailableReason!, /settings\.json/);

    assert.equal(reports[1]!.setupAction, null);
    assert.match(reports[1]!.unavailableReason!, /agentProgramCommands\["Codex"\] in settings\.json/);

    assert.equal(reports[2]!.setupAction, null);
    assert.match(reports[2]!.unavailableReason!, /agentProgramCommands\["Antigravity"\] in settings\.json/);

    // Direct POST install for a custom command must be rejected with 400.
    const refused = await harness.fetchJson<{ error: string }>("/api/agent-programs/Codex/setup", {
      method: "POST",
      body: JSON.stringify({ action: "install" }),
    });
    assert.equal(refused.status, 400);
    assert.match(refused.body.error, /agentProgramCommands\["Codex"\] in settings\.json/);
  } finally {
    process.env.PATH = origPath;
  }
});

test("failed installer download in a pipeline fails via pipefail and surfaces the download error line", async () => {
  const failingPipeline = '(echo "curl: (6) Could not resolve host: nonexistent.invalid" >&2; exit 6) | sh';
  const running = startVendorInstall(
    "Claude Code",
    failingPipeline,
    process.env,
    {
      openSignInLink: async () => {},
      onUpdate: () => {},
    },
    { stopGraceMs: STOP_GRACE_MS },
  );
  await assert.rejects(running.done, (error: Error) => {
    assert.match(error.message, /exit code 6/);
    assert.match(error.message, /Could not resolve host: nonexistent\.invalid/);
    return true;
  });
});

test("Antigravity sign-in redacts separately echoed decoded code from a pasted callback URL", async () => {
  const agyState = "AGY-CB-STATE-77";
  const authUrl = `https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=${agyState}`;
  const callbackUrl = `https://antigravity.google/oauth-callback?state=${agyState}&code=4%2F0AGY_ECHO_SECRET`;
  const loginScript = await writeScript(
    path.join(tempFolder, "agy-echo-secret.mjs"),
    `console.log("${authUrl}");
process.stdout.write("Enter authorization code: ");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  if (!input.includes("\\n")) return;
  const parsed = new URL(input.split("\\n")[0].trim());
  console.error("rejected code " + parsed.searchParams.get("code"));
  process.exit(1);
});
`,
  );
  const standIn = await writeScript(
    path.join(tempFolder, "agy-echo-standin"),
    `#!/bin/sh
if [ "$1" = "acp" ]; then
  exec "${process.execPath}" "${loginScript}" "$@"
fi
STAND_IN_VARIANT=signed-out exec "${STAND_IN_ANTIGRAVITY}" "$@"
`,
  );

  const agy = new AntigravityConnection(standIn, { stopGraceMs: STOP_GRACE_MS });
  const harness = await startHarness([agy]);
  const started = await harness.fetchJson<AgentProgramSetupReport>("/api/agent-programs/Antigravity/setup", {
    method: "POST",
    body: JSON.stringify({ action: "sign-in" }),
  });
  const opId = started.body.operationId;
  let sent = false;
  const events = await harness.collectSse(`/api/agent-programs/Antigravity/setup/${opId}/events`, (event) => {
    if (event.phase === "waiting-for-code" && !sent) {
      sent = true;
      void harness.fetchJson(`/api/agent-programs/Antigravity/setup/${opId}/code`, {
        method: "POST",
        body: JSON.stringify({ code: callbackUrl }),
      });
    }
  });
  const final = events.at(-1)!;
  assert.equal(final.phase, "failed");
  assert.equal(final.manualCommand, agy.setup.manualSignInCommand);
  assert.doesNotMatch(JSON.stringify(events), /AGY_ECHO_SECRET|AGY-CB-STATE-77/);
});

test("SetupController drops running handles and retains only plain final reports after success, failure and cancel", async () => {
  let submitCalls = 0;
  let cancelCalls = 0;
  const makeStubProgram = (outcome: "succeed" | "fail" | "cancel"): { program: AgentProgram; release: () => void } => {
    let release = () => {};
    let submitted: string | undefined;
    const program: AgentProgram = {
      name: `Stub-${outcome}`,
      defaultChoice: { model: "m" },
      listModels: async () => [{ name: "m", displayName: "M", efforts: [] }],
      startRun: () => {
        throw new Error("unused");
      },
      setup: {
        manualSignInCommand: "stub login",
        startSignIn: (callbacks): RunningSetup => {
          callbacks.onUpdate({ phase: "waiting-for-code", message: "Paste code." });
          let resolveDone!: () => void;
          let rejectDone!: (error: Error) => void;
          const done = new Promise<void>((resolve, reject) => {
            resolveDone = resolve;
            rejectDone = reject;
          });
          release = () => {
            if (outcome === "succeed") resolveDone();
            else if (outcome === "fail") rejectDone(new Error("failed"));
          };
          return {
            done,
            submitCode: async (code) => {
              submitCalls += 1;
              submitted = code;
            },
            cancel: async () => {
              cancelCalls += 1;
              submitted = undefined;
              resolveDone();
            },
          };
        },
      },
    };
    void submitted;
    return { program, release: () => release() };
  };

  const s1 = makeStubProgram("succeed");
  const s2 = makeStubProgram("fail");
  const s3 = makeStubProgram("cancel");
  const controller = new SetupController([s1.program, s2.program, s3.program], async () => {});

  const op1 = controller.start("Stub-succeed", "sign-in");
  controller.attachStream("Stub-succeed", op1.operationId);
  await controller.submitCode("Stub-succeed", op1.operationId, "SECRET-RETENTION-1");
  s1.release();
  await new Promise((resolve) => setTimeout(resolve, 30));

  const op2 = controller.start("Stub-fail", "sign-in");
  controller.attachStream("Stub-fail", op2.operationId);
  await controller.submitCode("Stub-fail", op2.operationId, "SECRET-RETENTION-2");
  s2.release();
  await new Promise((resolve) => setTimeout(resolve, 30));

  const op3 = controller.start("Stub-cancel", "sign-in");
  controller.attachStream("Stub-cancel", op3.operationId);
  await controller.submitCode("Stub-cancel", op3.operationId, "SECRET-RETENTION-3");
  await controller.cancel("Stub-cancel", op3.operationId);

  assert.equal(submitCalls, 3);
  assert.equal(cancelCalls, 1);

  // After settlement, no active operations remain, finished reports hold no secrets, and late submit/cancel never touch the dropped RunningSetup.
  assert.equal((controller as unknown as { activeOperations: Map<string, unknown> }).activeOperations.size, 0);
  assert.equal((controller as unknown as { activeByProgram: Map<string, unknown> }).activeByProgram.size, 0);
  const finishedValues = [...(controller as unknown as { finishedReports: Map<string, AgentProgramSetupReport> }).finishedReports.values()];
  assert.equal(finishedValues.length, 3);
  assert.doesNotMatch(JSON.stringify(finishedValues), /SECRET-RETENTION/);
  for (const report of finishedValues) {
    assert.deepEqual(Object.keys(report).sort(), ["action", "agentProgram", "manualCommand", "message", "operationId", "phase"]);
  }
  await assert.rejects(controller.submitCode("Stub-succeed", op1.operationId, "LATE"), SetupConflict);
  await controller.cancel("Stub-succeed", op1.operationId);
  assert.equal(submitCalls, 3);
  assert.equal(cancelCalls, 1);
});

test("keeping setup SSE stream connected (popover closed without Cancel) keeps setup running until explicit Cancel or completion", async () => {
  const marker = String(9250 + (process.pid % 150));
  const installer = await writeScript(
    path.join(tempFolder, `background-install-${marker}.sh`),
    `#!/bin/sh
trap '' TERM
perl -e 'setpgrp(0,0); exec "sleep", "${marker}"' &
echo "Installing in background"
sleep 60
`,
  );
  const claude = new ClaudeCodeConnection(path.join(tempFolder, "no-claude-bg"), {
    stopGraceMs: STOP_GRACE_MS,
    setup: { installCommand: { command: installer, args: [] } },
  });
  const harness = await startHarness([claude]);

  const started = await harness.fetchJson<AgentProgramSetupReport>("/api/agent-programs/Claude%20Code/setup", {
    method: "POST",
    body: JSON.stringify({ action: "install" }),
  });
  assert.equal(started.status, 201);

  // Keep SSE connected (simulating closing the picker popover while useAgentProgramSetup preserves the stream).
  const ssePromise = harness.collectSse(`/api/agent-programs/Claude%20Code/setup/${started.body.operationId}/events`);
  await waitUntilProcessRunning(`sleep ${marker}`);

  // Setup remains active on the server until explicit Cancel (DELETE).
  const midReport = await harness.fetchJson<AgentProgramSetupReport>(
    `/api/agent-programs/Claude%20Code/setup/${started.body.operationId}`,
  );
  assert.equal(midReport.status, 200);
  assert.equal(midReport.body.phase, "running");

  const cancelled = await harness.fetchJson<AgentProgramSetupReport>(
    `/api/agent-programs/Claude%20Code/setup/${started.body.operationId}`,
    { method: "DELETE" },
  );
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.phase, "cancelled");

  const events = await ssePromise;
  assert.equal(events.at(-1)?.phase, "cancelled");
  assert.equal(await waitUntilGone(`sleep ${marker}`), 0);
});
