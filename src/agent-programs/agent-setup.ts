// Official installer and sign-in flows for Claude Code, Codex and Antigravity, modelled on T3 Code.
// No sign-in link, token or pasted code is ever logged, stored, or returned to the picker.

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, watch as watchDir, type FSWatcher } from "node:fs";
import { chmod, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { mergeProgramPath } from "../server/platform.ts";
import { killGroup, killProcess, parseJson, settlesWithin, snapshotProcessTree, type ProcessTreeSnapshot } from "./agent-process.ts";
import type { RunningSetup, SetupCallbacks } from "./agent-program.ts";

/** Official maker install scripts, matching T3 Code's vendorCliInstall table. */
export const CLAUDE_CODE_INSTALL_COMMAND = "curl -fsSL https://claude.ai/install.sh | bash";
export const CODEX_INSTALL_COMMAND = "curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh";
export const ANTIGRAVITY_INSTALL_COMMAND = "curl -fsSL https://antigravity.google/cli/install.sh | bash";

const INSTALL_TIMEOUT_MS = 15 * 60_000;
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
const PIPE_CLOSE_GRACE_MS = 500;
const KILL_WAIT_MS = 3000;
const MAX_URL_LENGTH = 16_384;
const MAX_CODE_LENGTH = 4_096;
const CODEX_CANCEL_WAIT_MS = 150;

const CLAUDE_SIGN_IN_HOSTS = /(?:^|\.)(?:claude\.ai|claude\.com|anthropic\.com)$/u;
const CODEX_SIGN_IN_HOSTS = /(?:^|\.)(?:openai\.com|chatgpt\.com)$/u;
const ANTIGRAVITY_CODE_REDIRECT_URI = "https://antigravity.google/oauth-callback";
const LOCALHOST_REDIRECT_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])$/i;
const CODE_PROMPT_PATTERN = /paste\s+(?:the\s+)?code|enter\s+(?:the\s+)?(?:authorization\s+)?code/i;
const LINUX_CA_BUNDLE_CANDIDATES = [
  "/etc/ssl/certs/ca-bundle.crt",
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/ssl/cert.pem",
];

/** Adds Linux CA-bundle discovery (matching T3 Code) and disables background CLI self-updates for `agy`. */
export function buildAntigravityEnv(baseEnv: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const caBundle =
    platform === "linux"
      ? [baseEnv.NIX_SSL_CERT_FILE, ...LINUX_CA_BUNDLE_CANDIDATES].find(
          (candidate): candidate is string => candidate !== undefined && path.isAbsolute(candidate) && existsSync(candidate),
        )
      : undefined;
  return {
    ...baseEnv,
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    ...(caBundle !== undefined && baseEnv.SSL_CERT_FILE === undefined && baseEnv.SSL_CERT_DIR === undefined ? { SSL_CERT_FILE: caBundle } : {}),
  };
}

const ANSI_ESCAPE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
// Matches plain and JSON-escaped links (`\/`, `\u002f`) through `'` and `>` so embedded tokens cannot survive.
const ANY_HTTP_URL = /https?:(?:\\*\/|\\+u002[fF]){2}[^\s"]+/gi;
const PERCENT_ENCODED_URL = /https?%3[aA](?:%2[fF]){2}[^\s"]+/gi;
const SENSITIVE_FIELD =
  /(?:"|')?\b(?:token|secret|password|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|authorization|auth[_-]?code|code|state)\b(?:"|')?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,}\]]+)/gi;
const BEARER_OR_BASIC = /\b(?:Bearer|Basic)\s+\S+/gi;
const TOKEN_PREFIX = /\b(?:sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{10,}|ya29\.[A-Za-z0-9._-]{8,}|gh[pousr]_[A-Za-z0-9_]{10,})\b/g;

export interface InstallScriptOverride {
  command: string;
  args: string[];
  /** Shown as the manual command on failure; defaults to the official vendor install script. */
  displayCommand?: string;
}

export interface SetupOptions {
  /** Overrides the official vendor installer command; for tests with stand-in installers. */
  installCommand?: InstallScriptOverride;
  /** Overrides the environment passed to the installer; for tests. */
  installEnv?: NodeJS.ProcessEnv;
  /** How long cancel waits after SIGTERM before SIGKILL; defaults to the connection's stopGraceMs. */
  stopGraceMs?: number;
  /** Timeout for the install script; defaults to 15 minutes. */
  installTimeoutMs?: number;
  /** Timeout for the sign-in flow; defaults to 5 minutes. */
  signInTimeoutMs?: number;
}

/** Thrown by `submitCode` when the pasted code is invalid; keeps the sign-in flow open for another try. */
export class InvalidSetupCodeError extends Error {}

export interface AntigravityAuthorization {
  authorizationUrl: string;
  redirectUri: string;
  state: string;
  kind: "code" | "loopback";
}

/** Formats a command line the user can paste into a terminal; quotes paths that need quoting. */
export function formatManualCommand(command: string, args: string[]): string {
  return [command, ...args].map(quoteIfNeeded).join(" ");
}

/** Aggressively strips URLs, ANSI escapes, tokens, and any known secret values from setup process output. */
export function redactSetupText(text: string, secretValues?: ReadonlySet<string>, maxLength = 160): string {
  let cleaned = text.replace(ANSI_ESCAPE, "");
  if (secretValues !== undefined && secretValues.size > 0) {
    // Replace longest secrets first so a full URL or `code#state` is stripped before its shorter parts.
    const sorted = [...secretValues].filter((secret) => secret.length > 0).sort((a, b) => b.length - a.length);
    for (const secret of sorted) cleaned = cleaned.replaceAll(secret, "[redacted]");
  }
  cleaned = cleaned
    .replace(ANY_HTTP_URL, "[link removed]")
    .replace(PERCENT_ENCODED_URL, "[link removed]")
    .replace(BEARER_OR_BASIC, "[redacted]")
    .replace(SENSITIVE_FIELD, "[redacted]")
    .replace(TOKEN_PREFIX, "[redacted]")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) + "…" : cleaned;
}

/** Records a pasted code/URL and all of its separable parts (`code#state`, decoded query params) for redaction. */
export function recordSubmittedSecretParts(secrets: Set<string>, submitted: string): void {
  const add = (value: string | null | undefined) => {
    if (value === null || value === undefined || value.length === 0) return;
    secrets.add(value);
    const encoded = encodeURIComponent(value);
    if (encoded !== value) secrets.add(encoded);
    try {
      const decoded = decodeURIComponent(value);
      if (decoded.length > 0 && decoded !== value) secrets.add(decoded);
    } catch {
      // Non-percent-encoded values are already recorded as-is.
    }
  };
  add(submitted);
  if (submitted.includes("#")) {
    for (const part of submitted.split("#")) add(part);
  }
  const parsed = URL.parse(submitted);
  if (parsed !== null) {
    add(parsed.searchParams.get("code"));
    add(parsed.searchParams.get("state"));
  }
}

/** Validates a Claude Code sign-in URL (https, allowed Anthropic/Claude host, no embedded credentials). */
export function validateClaudeSignInUrl(value: string): string | undefined {
  const text = value.trim();
  if (text.length === 0 || text.length > MAX_URL_LENGTH || /\s/u.test(text)) return undefined;
  const parsed = URL.parse(text);
  if (parsed === null || parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") return undefined;
  return CLAUDE_SIGN_IN_HOSTS.test(parsed.hostname) ? text : undefined;
}

/** Validates a Codex sign-in URL (https, OpenAI/ChatGPT host, no embedded credentials). */
export function validateCodexSignInUrl(value: string): string | undefined {
  const text = value.trim();
  if (text.length === 0 || text.length > MAX_URL_LENGTH || /\s/u.test(text)) return undefined;
  const parsed = URL.parse(text);
  if (parsed === null || parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") return undefined;
  return CODEX_SIGN_IN_HOSTS.test(parsed.hostname) ? text : undefined;
}

/** Validates an Antigravity Google OAuth sign-in URL (code-callback or localhost-loopback flow). */
export function parseAntigravityAuthorizationUrl(value: string): AntigravityAuthorization | undefined {
  const text = value.trim();
  if (text.length === 0 || text.length > MAX_URL_LENGTH || /\s/u.test(text)) return undefined;
  const parsed = URL.parse(text);
  if (parsed === null || parsed.origin !== "https://accounts.google.com" || parsed.username !== "" || parsed.password !== "" || parsed.hash !== "") {
    return undefined;
  }
  const kind = parsed.pathname === "/o/oauth2/auth" ? "code" : parsed.pathname === "/o/oauth2/v2/auth" ? "loopback" : undefined;
  if (kind === undefined) return undefined;
  const state = parsed.searchParams.get("state");
  const redirectUri = parsed.searchParams.get("redirect_uri");
  if (
    parsed.searchParams.getAll("state").length !== 1 ||
    parsed.searchParams.getAll("redirect_uri").length !== 1 ||
    parsed.searchParams.getAll("response_type").length !== 1 ||
    parsed.searchParams.get("response_type") !== "code" ||
    state === null ||
    state.length === 0 ||
    state.length > 512 ||
    /\s/.test(state) ||
    redirectUri === null
  ) {
    return undefined;
  }
  if (kind === "code") {
    return redirectUri === ANTIGRAVITY_CODE_REDIRECT_URI ? { authorizationUrl: text, redirectUri, state, kind } : undefined;
  }
  if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/$/.test(redirectUri)) return undefined;
  const redirect = URL.parse(redirectUri);
  if (redirect === null || Number(redirect.port) < 1024) return undefined;
  return { authorizationUrl: text, redirectUri, state, kind };
}

/** Validates a pasted code for Claude Code sign-in. */
export function validateClaudeCode(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_CODE_LENGTH || /\s/u.test(trimmed)) return undefined;
  return trimmed;
}

/** Validates a pasted code or callback URL for Antigravity `agy acp --login`. */
export function validateAntigravityLoginResponse(pending: AntigravityAuthorization, value: string): string | undefined {
  const trimmed = value.trim();
  if (/^[\w./~-]{1,2048}$/.test(trimmed)) return trimmed;
  if (trimmed.length === 0 || trimmed.length > MAX_URL_LENGTH || /\s/.test(trimmed)) return undefined;
  const parsed = URL.parse(trimmed);
  if (
    parsed === null ||
    `${parsed.origin}${parsed.pathname}` !== pending.redirectUri ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.searchParams.getAll("state").length !== 1 ||
    parsed.searchParams.get("state") !== pending.state ||
    parsed.searchParams.getAll("code").length !== 1 ||
    !parsed.searchParams.get("code")
  ) {
    return undefined;
  }
  return trimmed;
}

/**
 * Runs an agent program's official installer script with pipefail, redacted progress updates and clean cancellation,
 * in `programEnv`, the environment the agent program's runs get, with the folders programs install to added to PATH.
 */
export function startVendorInstall(
  name: string,
  officialCommand: string,
  programEnv: NodeJS.ProcessEnv,
  callbacks: SetupCallbacks,
  options: SetupOptions = {},
): RunningSetup {
  const stopGraceMs = options.stopGraceMs ?? 3000;
  const timeoutMs = options.installTimeoutMs ?? INSTALL_TIMEOUT_MS;
  // pipefail ensures a failing `curl` in `curl ... | bash` fails the install with curl's error instead of exiting 0.
  const script = options.installCommand ?? { command: "/bin/bash", args: ["-o", "pipefail", "-c", officialCommand] };
  const env = options.installEnv ?? mergeProgramPath(programEnv);

  callbacks.onUpdate({ phase: "running", message: `Running the ${name} installer…` });
  const child = spawn(script.command, script.args, {
    cwd: homedir(),
    detached: true,
    env,
    // No TTY and no stdin: a script that tries to prompt reads EOF instead of hanging.
    stdio: ["ignore", "pipe", "pipe"],
  });
  const managed = manageProcess(child, stopGraceMs);
  let lastErrorLine = "";
  let timedOut = false;

  const handleLine = (rawLine: string, isStderr: boolean) => {
    if (managed.isCancelled()) return;
    const safe = redactSetupText(rawLine);
    if (safe === "" || safe === "[link removed]") return;
    if (isStderr) lastErrorLine = safe;
    // Only show informative progress lines (not bare redacted placeholders).
    if (!isStderr && !safe.includes("[redacted]")) callbacks.onUpdate({ phase: "running", message: safe });
  };
  readStreamLines(child.stdout!, (line) => handleLine(line, false));
  readStreamLines(child.stderr!, (line) => handleLine(line, true));

  const timer = setTimeout(() => {
    timedOut = true;
    void managed.cancel();
  }, timeoutMs);
  timer.unref();

  const done = managed.outcome
    .then(({ exitCode, startError }) => {
      if (managed.isCancelled() && !timedOut) return;
      if (timedOut) throw new Error(`The ${name} installer took too long and was stopped.`);
      if (startError !== undefined) throw new Error(`Could not start the ${name} installer: ${redactSetupText(startError.message)}`);
      if (exitCode !== 0) {
        const detail = lastErrorLine !== "" ? `: ${lastErrorLine}` : "";
        throw new Error(`The ${name} installer failed (exit code ${exitCode})${detail}`);
      }
    })
    .finally(() => clearTimeout(timer));

  return {
    done,
    cancel: () => managed.cancel(),
  };
}

/**
 * Signs in to Claude Code via `claude auth login --claudeai`, modelled on T3 Code's ClaudeAuth.ts.
 * Captures the browser link via a temporary BROWSER helper (or stdout) and opens it with openSignInLink;
 * supports both localhost-callback completion and pasting a one-time code to stdin. Runs in `programEnv`, the
 * environment Claude Code's runs get, with the BROWSER helper added.
 */
export function startClaudeSignIn(
  name: string,
  command: string,
  programEnv: NodeJS.ProcessEnv,
  callbacks: SetupCallbacks,
  options: SetupOptions = {},
): RunningSetup {
  const stopGraceMs = options.stopGraceMs ?? 3000;
  const timeoutMs = options.signInTimeoutMs ?? SIGN_IN_TIMEOUT_MS;
  const secrets = new Set<string>();
  let managed: ManagedProcess | undefined;
  let cancelled = false;
  let timedOut = false;
  let codeSubmitted = false;
  let childStdin: NodeJS.WritableStream | undefined;
  let waitingForCode = false;
  let browserOpenStarted = false;
  let browserOpened = false;
  let browserOpenError: Error | undefined;
  let lastErrorLine = "";
  let capture: BrowserCapture | undefined;
  let cancelPromise: Promise<void> | undefined;

  const startWork = async (): Promise<void> => {
    callbacks.onUpdate({ phase: "running", message: `Starting ${name} sign-in…` });
    capture = await createBrowserCapture("deep-dive-claude-login-");
    if (cancelled) return;

    const env: NodeJS.ProcessEnv = { ...programEnv, BROWSER: capture.helperPath };
    const child = spawn(command, ["auth", "login", "--claudeai"], {
      cwd: capture.dir,
      detached: true,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin!.on("error", () => {});
    childStdin = child.stdin!;
    managed = manageProcess(child, stopGraceMs);
    if (cancelled) {
      await managed.cancel();
      return;
    }

    const handleSignInUrl = async (url: string, fromBrowserHelper: boolean) => {
      if (browserOpenStarted || cancelled || managed!.isCancelled()) return;
      browserOpenStarted = true;
      secrets.add(url);
      const isLocalCallback = fromBrowserHelper && hasLocalhostRedirect(url);
      if (!isLocalCallback) waitingForCode = true;
      try {
        await callbacks.openSignInLink(url);
      } catch (error) {
        browserOpenError = new Error(`Could not open the sign-in page in your browser: ${redactSetupText((error as Error).message, secrets)}`);
        void managed!.cancel();
        return;
      }
      if (cancelled || managed!.isCancelled()) return;
      browserOpened = true;
      callbacks.onUpdate(
        waitingForCode
          ? { phase: "waiting-for-code", message: `Browser opened for ${name} sign-in. Paste the code shown after signing in.` }
          : { phase: "waiting-for-browser", message: `Browser opened for ${name} sign-in. Finish signing in there.` },
      );
    };

    void capture.waitForUrl(validateClaudeSignInUrl).then((url) => {
      if (url !== undefined) void handleSignInUrl(url, true);
    });

    readStreamLines(
      child.stdout!,
      (line) => {
        if (cancelled) return;
        const url = line.trim().startsWith("https://") ? validateClaudeSignInUrl(line) : undefined;
        if (url !== undefined) {
          secrets.add(url);
          // Give the BROWSER helper a brief beat if it was invoked right before printing the fallback link.
          setTimeout(() => void handleSignInUrl(url, false), 100).unref();
          return;
        }
        if (CODE_PROMPT_PATTERN.test(line) && !codeSubmitted) {
          waitingForCode = true;
          if (browserOpened) {
            callbacks.onUpdate({ phase: "waiting-for-code", message: `Browser opened for ${name} sign-in. Paste the code shown after signing in.` });
          }
        }
      },
      (partial) => {
        if (cancelled || codeSubmitted || waitingForCode) return;
        if (CODE_PROMPT_PATTERN.test(partial)) {
          waitingForCode = true;
          if (browserOpened) {
            callbacks.onUpdate({ phase: "waiting-for-code", message: `Browser opened for ${name} sign-in. Paste the code shown after signing in.` });
          }
        }
      },
    );
    readStreamLines(child.stderr!, (line) => {
      const safe = redactSetupText(line, secrets);
      if (safe !== "" && safe !== "[link removed]") lastErrorLine = safe;
    });

    const timer = setTimeout(() => {
      timedOut = true;
      void managed!.cancel();
    }, timeoutMs);
    timer.unref();

    try {
      const { exitCode, startError } = await managed.outcome;
      if (browserOpenError !== undefined) throw browserOpenError;
      if (cancelled && !timedOut) return;
      if (timedOut) throw new Error(`${name} sign-in timed out. Start sign-in again.`);
      if (startError !== undefined) throw new Error(`Could not start ${name} sign-in: ${redactSetupText(startError.message, secrets)}`);
      if (exitCode !== 0) {
        const detail = lastErrorLine !== "" ? `: ${lastErrorLine}` : "";
        throw new Error(`${name} could not finish sign-in (exit code ${exitCode})${detail}`);
      }
      if (!browserOpened) throw new Error(`${name} stopped before showing a sign-in link.`);
    } finally {
      clearTimeout(timer);
    }
  };

  const clearSensitive = () => {
    secrets.clear();
    childStdin = undefined;
  };

  const done = startWork().finally(async () => {
    clearSensitive();
    await capture?.dispose();
  });

  return {
    done,
    async submitCode(rawCode: string): Promise<void> {
      if (cancelled || managed === undefined || childStdin === undefined) throw new Error(`${name} sign-in is no longer active.`);
      if (codeSubmitted) throw new Error("A code was already sent. Start sign-in again to retry.");
      const code = validateClaudeCode(rawCode);
      if (code === undefined) throw new InvalidSetupCodeError("Paste the code that claude.ai shows, then try again.");
      recordSubmittedSecretParts(secrets, code);
      codeSubmitted = true;
      childStdin.write(`${code}\n`);
      callbacks.onUpdate({ phase: "verifying", message: `Checking ${name} sign-in…` });
    },
    cancel(): Promise<void> {
      cancelPromise ??= (async () => {
        cancelled = true;
        if (managed !== undefined) await managed.cancel();
        await done.catch(() => {});
        clearSensitive();
        await capture?.dispose();
      })();
      return cancelPromise;
    },
  };
}

/**
 * Signs in to Codex via a short-lived `codex app-server` JSON-RPC session (`account/login/start`),
 * modelled on T3 Code's CodexCliAuth.ts, in `programEnv`, the environment Codex's runs get. Codex keeps owning its auth.json.
 */
export function startCodexSignIn(
  name: string,
  command: string,
  programEnv: NodeJS.ProcessEnv,
  callbacks: SetupCallbacks,
  options: SetupOptions = {},
): RunningSetup {
  const stopGraceMs = options.stopGraceMs ?? 3000;
  const timeoutMs = options.signInTimeoutMs ?? SIGN_IN_TIMEOUT_MS;
  const secrets = new Set<string>();
  let cancelled = false;
  let timedOut = false;
  let exitedReason: Error | undefined;
  let loginId: string | undefined;
  let pendingLogin = false;
  let nextRequestId = 1;
  let cancelPromise: Promise<void> | undefined;

  callbacks.onUpdate({ phase: "running", message: `Starting ${name} sign-in…` });
  const child = spawn(command, ["app-server"], {
    cwd: homedir(),
    detached: true,
    env: programEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin!.on("error", () => {});
  const managed = manageProcess(child, stopGraceMs);
  let lastErrorLine = "";
  readStreamLines(child.stderr!, (line) => {
    const safe = redactSetupText(line, secrets);
    if (safe !== "" && safe !== "[link removed]") lastErrorLine = safe;
  });

  const pendingResponses = new Map<number, { resolve: (result: any) => void; reject: (error: Error) => void }>();
  const completionWaiters: Array<{
    expectedLoginId: string;
    resolve: (result: { success: boolean; error: string | null }) => void;
    reject: (error: Error) => void;
  }> = [];
  const earlyCompletions: Array<{ loginId?: string; success?: boolean; error?: string | null }> = [];

  const makeStopError = (startError?: Error): Error => {
    if (cancelled && !timedOut) return new Error("Sign-in cancelled.");
    if (timedOut) return new Error(`${name} sign-in timed out. Start sign-in again.`);
    if (startError !== undefined) return new Error(`Could not start ${name} sign-in: ${redactSetupText(startError.message, secrets)}`);
    const detail = lastErrorLine !== "" ? `: ${lastErrorLine}` : "";
    return new Error(`${name} stopped before sign-in finished${detail}`);
  };

  const settleAllWaiters = (error: Error) => {
    for (const waiter of pendingResponses.values()) waiter.reject(error);
    pendingResponses.clear();
    const waiters = completionWaiters.splice(0, completionWaiters.length);
    for (const waiter of waiters) {
      if (cancelled && !timedOut) waiter.resolve({ success: false, error: null });
      else waiter.reject(error);
    }
  };

  const isChildClosed = () =>
    exitedReason !== undefined || child.exitCode !== null || child.signalCode !== null || child.stdin!.destroyed || !child.stdin!.writable;

  const sendMessage = (payload: Record<string, unknown>): boolean => {
    if (child.stdin!.destroyed || !child.stdin!.writable) return false;
    child.stdin!.write(JSON.stringify(payload) + "\n");
    return true;
  };

  const sendRequest = (method: string, params: Record<string, unknown>): Promise<any> => {
    if (cancelled && !timedOut) return Promise.reject(new Error("Sign-in cancelled."));
    if (timedOut) return Promise.reject(new Error(`${name} sign-in timed out. Start sign-in again.`));
    if (isChildClosed()) return Promise.reject(exitedReason ?? makeStopError());
    const id = nextRequestId++;
    return new Promise((resolve, reject) => {
      pendingResponses.set(id, { resolve, reject });
      if (!sendMessage({ id, method, params })) {
        pendingResponses.delete(id);
        reject(exitedReason ?? makeStopError());
      }
    });
  };

  readStreamLines(child.stdout!, (line) => {
    const message = parseJson(line);
    if (message === undefined || typeof message !== "object" || message === null) return;
    if (typeof message.id === "number") {
      const waiter = pendingResponses.get(message.id);
      if (waiter === undefined) return;
      pendingResponses.delete(message.id);
      if (message.error !== undefined) {
        const errorText = redactSetupText(String(message.error?.message ?? "request failed"), secrets);
        waiter.reject(new Error(errorText || `${name} sign-in request failed.`));
      } else {
        waiter.resolve(message.result);
      }
      return;
    }
    if (message.method === "account/login/completed" && typeof message.params === "object" && message.params !== null) {
      const notification = message.params as { loginId?: string; success?: boolean; error?: string | null };
      const matched = completionWaiters.filter((waiter) => waiter.expectedLoginId === notification.loginId);
      if (matched.length > 0) {
        for (const waiter of matched) {
          const index = completionWaiters.indexOf(waiter);
          if (index !== -1) completionWaiters.splice(index, 1);
          waiter.resolve({ success: notification.success === true, error: notification.error ?? null });
        }
      } else {
        earlyCompletions.push(notification);
      }
    }
  });

  const waitForCompletion = (expectedLoginId: string): Promise<{ success: boolean; error: string | null }> => {
    const buffered = earlyCompletions.find((item) => item.loginId === expectedLoginId);
    if (buffered !== undefined) return Promise.resolve({ success: buffered.success === true, error: buffered.error ?? null });
    if (cancelled && !timedOut) return Promise.resolve({ success: false, error: null });
    if (timedOut) return Promise.reject(new Error(`${name} sign-in timed out. Start sign-in again.`));
    if (exitedReason !== undefined) return Promise.reject(exitedReason);
    return new Promise((resolve, reject) => {
      completionWaiters.push({ expectedLoginId, resolve, reject });
    });
  };

  void managed.outcome.then(({ startError }) => {
    exitedReason ??= makeStopError(startError);
    settleAllWaiters(exitedReason);
  });

  const timer = setTimeout(() => {
    timedOut = true;
    const timeoutError = new Error(`${name} sign-in timed out. Start sign-in again.`);
    exitedReason ??= timeoutError;
    settleAllWaiters(timeoutError);
    void managed.cancel();
  }, timeoutMs);
  timer.unref();

  const runFlow = async (): Promise<void> => {
    try {
      await sendRequest("initialize", {
        clientInfo: { name: "deep-dive", title: "Deep Dive", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      });
      if (cancelled) return;
      sendMessage({ method: "initialized", params: {} });

      const started = await sendRequest("account/login/start", { type: "chatgpt" });
      if (cancelled) return;
      if (started?.type !== "chatgpt" || typeof started.loginId !== "string" || typeof started.authUrl !== "string") {
        throw new Error(`${name} returned an unexpected sign-in response.`);
      }
      const authUrl = validateCodexSignInUrl(started.authUrl);
      if (authUrl === undefined) throw new Error(`${name} returned an invalid sign-in link.`);
      secrets.add(authUrl);
      loginId = started.loginId;
      pendingLogin = true;

      try {
        await callbacks.openSignInLink(authUrl);
      } catch (error) {
        throw new Error(`Could not open the sign-in page in your browser: ${redactSetupText((error as Error).message, secrets)}`);
      }
      if (cancelled) return;
      callbacks.onUpdate({ phase: "waiting-for-browser", message: `Browser opened for ${name} sign-in. Finish signing in there.` });

      const completed = await waitForCompletion(started.loginId);
      pendingLogin = false;
      if (cancelled && !timedOut) return;
      if (!completed.success) {
        const detail = completed.error ? `: ${redactSetupText(completed.error, secrets)}` : "";
        throw new Error(`${name} could not finish ChatGPT sign-in${detail}`);
      }

      callbacks.onUpdate({ phase: "verifying", message: `Checking ${name} sign-in…` });
      const accountResponse = await sendRequest("account/read", { refreshToken: false });
      if (cancelled) return;
      if (!accountResponse?.account) throw new Error(`${name} did not report a signed-in account.`);
    } finally {
      clearTimeout(timer);
      if (pendingLogin && loginId !== undefined) {
        pendingLogin = false;
        sendMessage({ id: nextRequestId++, method: "account/login/cancel", params: { loginId } });
      }
      child.stdin?.end();
      await settlesWithin(managed.outcome, CODEX_CANCEL_WAIT_MS);
      await managed.cancel();
      secrets.clear();
    }
  };

  const done = runFlow().catch((error) => {
    if (cancelled && !timedOut) return;
    throw error;
  });

  return {
    done,
    cancel(): Promise<void> {
      cancelPromise ??= (async () => {
        cancelled = true;
        settleAllWaiters(new Error("Sign-in cancelled."));
        if (pendingLogin && loginId !== undefined) {
          pendingLogin = false;
          sendMessage({ id: nextRequestId++, method: "account/login/cancel", params: { loginId } });
        }
        child.stdin?.end();
        await settlesWithin(managed.outcome, CODEX_CANCEL_WAIT_MS);
        await managed.cancel();
        await done.catch(() => {});
        secrets.clear();
      })();
      return cancelPromise;
    },
  };
}

/**
 * Signs in to Antigravity via `agy acp --login`, modelled on T3 Code's AntigravityDriver.ts and
 * antigravityAuthSupport.ts. Opens the validated Google sign-in page and submits the pasted code or
 * redirect URL back to stdin without ever reading or storing credentials. Runs in `programEnv`, the environment
 * Antigravity's runs get, with the BROWSER helper added.
 */
export function startAntigravitySignIn(
  name: string,
  command: string,
  programEnv: NodeJS.ProcessEnv,
  callbacks: SetupCallbacks,
  options: SetupOptions = {},
): RunningSetup {
  const stopGraceMs = options.stopGraceMs ?? 3000;
  const timeoutMs = options.signInTimeoutMs ?? SIGN_IN_TIMEOUT_MS;
  const secrets = new Set<string>();
  let managed: ManagedProcess | undefined;
  let cancelled = false;
  let timedOut = false;
  let codeSubmitted = false;
  let childStdin: NodeJS.WritableStream | undefined;
  let pendingAuth: AntigravityAuthorization | undefined;
  let browserOpenError: Error | undefined;
  let lastErrorLine = "";
  let capture: BrowserCapture | undefined;
  let cancelPromise: Promise<void> | undefined;

  const startWork = async (): Promise<void> => {
    callbacks.onUpdate({ phase: "running", message: `Starting ${name} sign-in…` });
    capture = await createBrowserCapture("deep-dive-antigravity-login-");
    if (cancelled) return;

    // Omit DISPLAY/WAYLAND_DISPLAY and capture $BROWSER so agy prints or hands off the link instead of opening a second tab.
    const { DISPLAY: _display, WAYLAND_DISPLAY: _wayland, ...restEnv } = programEnv;
    const env: NodeJS.ProcessEnv = {
      ...restEnv,
      BROWSER: capture.helperPath,
      PYTHONUNBUFFERED: "1",
    };
    const child = spawn(command, ["acp", "--login"], {
      cwd: capture.dir,
      detached: true,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin!.on("error", () => {});
    childStdin = child.stdin!;
    managed = manageProcess(child, stopGraceMs);
    if (cancelled) {
      await managed.cancel();
      return;
    }

    const handleAuthorization = async (authorization: AntigravityAuthorization) => {
      if (pendingAuth !== undefined || cancelled || managed!.isCancelled()) return;
      pendingAuth = authorization;
      secrets.add(authorization.authorizationUrl);
      secrets.add(authorization.state);
      try {
        await callbacks.openSignInLink(authorization.authorizationUrl);
      } catch (error) {
        browserOpenError = new Error(`Could not open the sign-in page in your browser: ${redactSetupText((error as Error).message, secrets)}`);
        void managed!.cancel();
        return;
      }
      if (cancelled || managed!.isCancelled()) return;
      callbacks.onUpdate(
        authorization.kind === "code"
          ? { phase: "waiting-for-code", message: `Browser opened for ${name} sign-in. Paste the code from the Antigravity page.` }
          : { phase: "waiting-for-browser", message: `Browser opened for ${name} sign-in. Finish signing in there.` },
      );
    };

    const ANTIGRAVITY_AUTH_PREFIX = "Open the following link to authenticate the ACP server: ";
    const inspectLineForUrl = (line: string, allowBareLine: boolean): boolean => {
      const trimmed = line.trim();
      const candidate = trimmed.startsWith(ANTIGRAVITY_AUTH_PREFIX)
        ? trimmed.slice(ANTIGRAVITY_AUTH_PREFIX.length).trim()
        : allowBareLine && trimmed.startsWith("https://accounts.google.com/")
          ? trimmed
          : undefined;
      if (candidate === undefined) return false;
      const authorization = parseAntigravityAuthorizationUrl(candidate);
      if (authorization === undefined) return false;
      void handleAuthorization(authorization);
      return true;
    };

    void capture.waitForUrl((raw) => parseAntigravityAuthorizationUrl(raw)?.authorizationUrl).then((url) => {
      if (url === undefined) return;
      const authorization = parseAntigravityAuthorizationUrl(url);
      if (authorization !== undefined) void handleAuthorization(authorization);
    });

    readStreamLines(child.stdout!, (line) => {
      if (cancelled) return;
      inspectLineForUrl(line, true);
    });
    readStreamLines(child.stderr!, (line) => {
      if (cancelled) return;
      if (inspectLineForUrl(line, false)) return;
      const safe = redactSetupText(line, secrets);
      if (safe !== "" && safe !== "[link removed]") lastErrorLine = safe;
    });

    const timer = setTimeout(() => {
      timedOut = true;
      void managed!.cancel();
    }, timeoutMs);
    timer.unref();

    try {
      const { exitCode, startError } = await managed.outcome;
      if (browserOpenError !== undefined) throw browserOpenError;
      if (cancelled && !timedOut) return;
      if (timedOut) throw new Error(`${name} sign-in timed out. Start sign-in again.`);
      if (startError !== undefined) throw new Error(`Could not start ${name} sign-in: ${redactSetupText(startError.message, secrets)}`);
      if (exitCode !== 0) {
        const detail = lastErrorLine !== "" ? `: ${lastErrorLine}` : "";
        throw new Error(`${name} could not finish Google sign-in (exit code ${exitCode})${detail}`);
      }
      if (pendingAuth === undefined) throw new Error(`${name} stopped before showing a Google sign-in link.`);
    } finally {
      clearTimeout(timer);
    }
  };

  const clearSensitive = () => {
    secrets.clear();
    pendingAuth = undefined;
    childStdin = undefined;
  };

  const done = startWork().finally(async () => {
    clearSensitive();
    await capture?.dispose();
  });

  return {
    done,
    async submitCode(rawResponse: string): Promise<void> {
      if (cancelled || managed === undefined || childStdin === undefined || pendingAuth === undefined) {
        throw new Error(`${name} sign-in is no longer active.`);
      }
      if (codeSubmitted) throw new Error("A code was already sent. Start sign-in again to retry.");
      const validated = validateAntigravityLoginResponse(pendingAuth, rawResponse);
      if (validated === undefined) {
        throw new InvalidSetupCodeError("Paste the code from the Antigravity page, then try again.");
      }
      recordSubmittedSecretParts(secrets, validated);
      codeSubmitted = true;
      childStdin.write(`${validated}\n`);
      callbacks.onUpdate({ phase: "verifying", message: `Checking ${name} sign-in…` });
    },
    cancel(): Promise<void> {
      cancelPromise ??= (async () => {
        cancelled = true;
        if (managed !== undefined) await managed.cancel();
        await done.catch(() => {});
        clearSensitive();
        await capture?.dispose();
      })();
      return cancelPromise;
    },
  };
}

interface ManagedProcess {
  outcome: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null; startError?: Error }>;
  isCancelled(): boolean;
  cancel(): Promise<void>;
}

/** Tracks a detached setup child process and stops its whole process group and descendants on exit or cancel. */
function manageProcess(child: ChildProcess, stopGraceMs: number): ManagedProcess {
  let startError: Error | undefined;
  let hasExited = false;
  let cancelled = false;
  let cancelling: Promise<void> | undefined;

  child.on("error", (error) => {
    startError = error;
  });

  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });

  void exited.then(() => {
    hasExited = true;
    if (child.pid !== undefined) killGroup(child.pid, "SIGKILL");
    setTimeout(() => {
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, PIPE_CLOSE_GRACE_MS).unref();
  });

  const outcome = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null; startError?: Error }>((resolve) => {
    child.once("close", (exitCode, signal) => {
      child.stdin?.destroy();
      resolve({ exitCode, signal, startError });
    });
    child.once("error", (error) => {
      startError = error;
      child.stdin?.destroy();
      resolve({ exitCode: null, signal: null, startError: error });
    });
  });

  return {
    outcome,
    isCancelled: () => cancelled,
    cancel: () => {
      cancelling ??= (async () => {
        cancelled = true;
        const pid = child.pid;
        if (pid !== undefined && !hasExited) {
          const before = safeProcessTreeSnapshot([pid]);
          killGroup(pid, "SIGTERM");
          await settlesWithin(exited, stopGraceMs);
          const after = safeProcessTreeSnapshot(before.pids);
          killGroup(pid, "SIGKILL");
          for (const pgid of new Set([...before.groupLeaders, ...after.groupLeaders])) {
            if (pgid !== process.pid) killGroup(pgid, "SIGKILL");
          }
          for (const descendant of new Set([...before.pids, ...after.pids])) {
            if (descendant !== process.pid) killProcess(descendant);
          }
        }
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        await settlesWithin(outcome, KILL_WAIT_MS);
      })();
      return cancelling;
    },
  };
}

interface BrowserCapture {
  dir: string;
  helperPath: string;
  waitForUrl(validate: (raw: string) => string | undefined): Promise<string | undefined>;
  dispose(): Promise<void>;
}

/** Creates a mode-0700 temp directory with a BROWSER helper that writes the sign-in URL and deletes it once read. */
async function createBrowserCapture(prefix: string): Promise<BrowserCapture> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  await chmod(dir, 0o700);
  const helperPath = path.join(dir, "browser");
  const partialPath = path.join(dir, "url.partial");
  const capturedPath = path.join(dir, "url");
  const script = `#!/bin/sh\numask 077\nprintf '%s\\n' "$1" > ${quotePosix(partialPath)} && mv ${quotePosix(partialPath)} ${quotePosix(capturedPath)}\n`;
  await writeFile(helperPath, script, { mode: 0o700 });

  let disposed = false;
  let watcher: FSWatcher | undefined;
  let pollTimer: NodeJS.Timeout | undefined;
  let finishWait: (() => void) | undefined;

  const stopWatching = () => {
    watcher?.close();
    watcher = undefined;
    if (pollTimer !== undefined) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
    finishWait?.();
    finishWait = undefined;
  };

  return {
    dir,
    helperPath,
    waitForUrl(validate) {
      return new Promise<string | undefined>((resolve) => {
        let settled = false;
        const done = (value: string | undefined) => {
          if (settled) return;
          settled = true;
          stopWatching();
          resolve(value);
        };
        finishWait = () => done(undefined);
        if (disposed) return done(undefined);

        const tryRead = async () => {
          if (settled || disposed) return;
          let raw: string;
          try {
            raw = await readFile(capturedPath, "utf8");
          } catch {
            return;
          }
          await unlink(capturedPath).catch(() => {});
          const valid = validate(raw);
          if (valid !== undefined) done(valid);
        };

        try {
          watcher = watchDir(dir, () => void tryRead());
          watcher.on("error", () => {});
        } catch {
          // Polling below still catches the captured URL if fs.watch fails.
        }
        pollTimer = setInterval(() => void tryRead(), 50);
        pollTimer.unref();
        void tryRead();
      });
    },
    async dispose() {
      disposed = true;
      stopWatching();
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

/** Splits a stream into lines on \n or \r and also reports un-newlined prompts so interactive code prompts are caught. */
function readStreamLines(
  stream: NodeJS.ReadableStream,
  onLine: (line: string) => void,
  onPartial?: (partial: string) => void,
): void {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    buffer += chunk;
    const parts = buffer.split(/\r\n|\n|\r/);
    buffer = parts.pop() ?? "";
    for (const part of parts) onLine(part);
    if (buffer !== "" && onPartial !== undefined) onPartial(buffer);
    if (buffer.length > MAX_URL_LENGTH * 2) buffer = "";
  });
  stream.on("end", () => {
    if (buffer !== "") {
      onLine(buffer);
      buffer = "";
    }
  });
}

function hasLocalhostRedirect(url: string): boolean {
  const parsed = URL.parse(url);
  const redirect = parsed?.searchParams.get("redirect_uri");
  if (redirect === null || redirect === undefined) return false;
  const redirectUrl = URL.parse(redirect);
  return redirectUrl !== null && redirectUrl.protocol === "http:" && LOCALHOST_REDIRECT_HOST.test(redirectUrl.hostname);
}

function safeProcessTreeSnapshot(rootPids: readonly number[]): ProcessTreeSnapshot {
  try {
    return snapshotProcessTree(rootPids);
  } catch {
    return { pids: [...rootPids], groupLeaders: [] };
  }
}

function quotePosix(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function quoteIfNeeded(value: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : quotePosix(value);
}
