// The connection to Claude Code, driven through hot-spare single-run `claude --print --input-format stream-json`
// processes per (boardFolder, model, effort, packageCacheFolder). Every run gets a fresh conversation context
// (ADR 0002), kills its entire process group when done, and pre-warms the next idle hot spare in the background.

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import {
  killGroup,
  killSnapshot,
  listDescendantSnapshot,
  oneLine,
  parseJson,
  runShortCommand,
  selectAgentProgramEnv,
  type LineParser,
  type OutputEvent,
} from "./agent-process.ts";
import {
  AgentProgramUnavailable,
  type AgentModel,
  type AgentProgram,
  type AgentProgramSetup,
  type AgentRun,
  type ModelChoice,
  type RunRequest,
  type UnavailableKind,
} from "./agent-program.ts";
import { CLAUDE_CODE_INSTALL_COMMAND, formatManualCommand, startClaudeSignIn, startVendorInstall, type SetupOptions } from "./agent-setup.ts";
import { DEFAULT_IDLE_TIMEOUT_MS, HotSparePool, HotSpareSession, startHotSpareRun } from "./warm-session.ts";
import type { LimitBucketReport, ProviderLimitsReport } from "../shared/api.ts";

export const CLAUDE_CODE_NAME = "Claude Code";
/** The model and effort level of a board that has not chosen any. */
export const CLAUDE_CODE_DEFAULT_CHOICE: ModelChoice = { model: "sonnet", effort: "medium" };
/** `claude auth status` and the answer to the initialize request come within about a second. */
const LIST_MODELS_TIMEOUT_MS = 10_000;
/** How long a stop waits after SIGTERM before it kills every process of the run. */
const STOP_GRACE_MS = 3000;

/** Claude Code's temp folder inside the board folder, which then holds the session scratchpad. */
const TEMP_FOLDER_NAME = ".claude-tmp";
/** The built-in tools a run gets; Task runs subagents such as the built-in web-fetch agent. */
const RUN_TOOLS = ["Bash", "Read", "Write", "Edit", "NotebookEdit", "Glob", "Grep", "WebFetch", "WebSearch", "Task"];
/** Leaves out the user's own CLAUDE.md, skills, agents, hooks, MCP servers and settings files; the sign-in is kept. */
const WITHOUT_USER_SETUP = ["--safe-mode", "--setting-sources", ""];
/** Claude Code's own variables, from code.claude.com/docs/en/env-vars. */
const CLAUDE_CODE_VARIABLE =
  /^(ANTHROPIC_.*|CLAUDE_.*|VERTEX_REGION_.*|CLOUD_ML_REGION|DISABLE_.*|ENABLE_.*|FORCE_.*|MCP_.*|OTEL_.*|BASH_.*|API_TIMEOUT_MS|API_FORCE_IDLE_TIMEOUT|MAX_THINKING_TOKENS|MAX_MCP_OUTPUT_TOKENS|MAX_STRUCTURED_OUTPUT_RETRIES|DO_NOT_TRACK|DEBUG|USE_BUILTIN_RIPGREP|SLASH_COMMAND_TOOL_CHAR_BUDGET|BETA_TRACING_ENDPOINT)$/;
/** The settings that make Claude Code use Amazon Web Services, which then signs in through the AWS SDK's own variables. */
const AWS_SWITCHES = ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_MANTLE", "CLAUDE_CODE_USE_ANTHROPIC_AWS"];
/** The settings that make Claude Code use Google Cloud, which then signs in through Google Cloud's own variables. */
const GOOGLE_CLOUD_SWITCHES = ["CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD"];

function isSameOrInsidePath(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
}

function expandPathVariants(rawPath: string): string[] {
  const trimmed = rawPath.trim();
  if (trimmed === "" || !path.isAbsolute(trimmed)) return [];
  const resolved = path.resolve(trimmed);
  const out = new Set<string>([resolved]);
  let cursor = resolved;
  const suffix: string[] = [];
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    suffix.unshift(path.basename(cursor));
    cursor = parent;
  }
  if (existsSync(cursor)) {
    try {
      const realBase = realpathSync(cursor);
      out.add(suffix.length > 0 ? path.join(realBase, ...suffix) : realBase);
    } catch {
      // Keep resolved path when realpath fails.
    }
  }
  return Array.from(out);
}

function resolveDenyReadFolders(
  rawFolders: readonly string[] | undefined,
  protectedPaths: readonly string[],
): string[] {
  if (!rawFolders || rawFolders.length === 0) return [];
  const expanded = new Set<string>();
  for (const raw of rawFolders) {
    for (const variant of expandPathVariants(raw)) {
      expanded.add(variant);
    }
  }
  const filtered: string[] = [];
  for (const candidate of expanded) {
    if (candidate === "/") continue;
    if (protectedPaths.some((protectedPath) => isSameOrInsidePath(protectedPath, candidate))) {
      continue;
    }
    filtered.push(candidate);
  }
  return filtered.sort();
}

/**
 * Sandbox for shell commands: writes only to the working folder and the package cache folder, network to
 * every host only when `webAccess` is enabled (closed to `[]` when `webAccess` is false), no command may leave
 * the sandbox, and a sandbox that fails to start stops the command instead of letting it run outside (on Linux
 * this requires bubblewrap and socat). Of the places outside the folder that the sandbox leaves writable by
 * default, ~/.claude and ~/.npm/_logs are closed. Claude Code's default temp folder (/private/tmp/claude-<uid>
 * on macOS, /tmp/claude-<uid> on Linux) stays writable: the shell keeps its working-folder file there, and every
 * command ends with exit code 1 when it is closed. Edit deny rules close a folder to the shell as well, so the
 * temp folder gets none either. When `denyReadFolders` is non-empty (such as `webAccess: true` discovery runs),
 * those folders are added as an explicit exclusion list to `sandbox.filesystem.denyRead` and denied to `Read`,
 * `Grep`, and `Glob` tools (other unrelated home directories outside `denyReadFolders` remain outside the exclusion list).
 */
function createSettings(
  packageCacheFolder: string,
  extraWritableFolders: readonly string[] = [],
  webAccess = true,
  denyReadFolders: readonly string[] = [],
) {
  const closed = [path.join(homedir(), ".claude"), path.join(homedir(), ".npm", "_logs")];
  return {
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      // A bare "*" is accepted by Claude Code 2.1.331 although its settings text names only "*.<domain>" patterns.
      // When webAccess is false, lock shell network egress down to an empty allow-list.
      network: { allowedDomains: webAccess ? ["*"] : [] },
      filesystem: {
        allowWrite: [packageCacheFolder, ...extraWritableFolders],
        denyWrite: closed,
        ...(denyReadFolders.length > 0 ? { denyRead: [...denyReadFolders] } : {}),
      },
    },
    // --permission-mode acceptEdits accepts the file tools' edits only inside the working folder: an extra writable
    // folder, such as the staging folder of the board's memory, would be refused to them while the shell may write there.
    permissions: {
      allow: extraWritableFolders.map((folder) => `Edit(/${folder}/**)`),
      deny: [
        ...closed.map((folder) => `Edit(/${folder}/**)`),
        ...denyReadFolders.flatMap((entry) => [
          `Read(/${entry})`,
          `Read(/${entry}/**)`,
          `Grep(/${entry})`,
          `Grep(/${entry}/**)`,
          `Glob(/${entry})`,
          `Glob(/${entry}/**)`,
        ]),
      ],
    },
    // The built-in plugin that loads AGENTS.md loads no project instruction file. With --safe-mode no
    // AGENTS.md, CLAUDE.md or .claude/ file of the board folder was loaded even without this (tested with
    // Claude Code 2.1.331); this keeps it so should the built-in plugin's default change.
    pluginConfigs: { "agents-md@builtin": { options: { instructionFiles: "managed-only" } } },
  };
}

interface ClaudeModel {
  value: string;
  displayName: string;
  supportedEffortLevels?: string[];
}

interface ContentBlock {
  type: string;
  text?: string;
  name?: string;
  input?: Record<string, unknown>;
}

export class ClaudeCodeConnection implements AgentProgram {
  readonly name = CLAUDE_CODE_NAME;
  readonly command: string;
  readonly defaultChoice: ModelChoice;
  readonly setup: AgentProgramSetup;
  private readonly stopGraceMs: number;
  private readonly idleTimeoutMs: number;
  private readonly listModelsTimeoutMs: number;
  private readonly pool = new HotSparePool();
  private interruptCounter = 0;

  /** `command`: the `claude` command, found on the PATH when it is not a path. */
  constructor(
    command: string,
    {
      defaultChoice = CLAUDE_CODE_DEFAULT_CHOICE,
      stopGraceMs = STOP_GRACE_MS,
      idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
      listModelsTimeoutMs = LIST_MODELS_TIMEOUT_MS,
      setup,
    }: {
      defaultChoice?: ModelChoice;
      stopGraceMs?: number;
      idleTimeoutMs?: number;
      listModelsTimeoutMs?: number;
      setup?: SetupOptions;
    } = {},
  ) {
    this.command = command;
    this.defaultChoice = defaultChoice;
    this.stopGraceMs = stopGraceMs;
    this.idleTimeoutMs = idleTimeoutMs;
    this.listModelsTimeoutMs = listModelsTimeoutMs;
    const setupOptions: SetupOptions = { stopGraceMs, ...setup };
    const canInstall = this.command === "claude" || setupOptions.installCommand !== undefined;
    this.setup = {
      ...(canInstall
        ? {
            manualInstallCommand: setupOptions.installCommand?.displayCommand ?? CLAUDE_CODE_INSTALL_COMMAND,
            startInstall: (callbacks) => startVendorInstall(this.name, CLAUDE_CODE_INSTALL_COMMAND, buildClaudeCodeEnv(), callbacks, setupOptions),
          }
        : {}),
      manualSignInCommand: formatManualCommand(this.command, ["auth", "login"]),
      startSignIn: (callbacks) => startClaudeSignIn(this.name, this.command, buildClaudeCodeEnv(), callbacks, setupOptions),
    };
  }

  /**
   * Asks `claude auth status` whether Claude Code is signed in, then asks a session that never gets a prompt
   * for its models through the stream-json `initialize` control request.
   */
  async listModels(): Promise<AgentModel[]> {
    // Its output names the account, so only its loggedIn field is read. Signed out, it reports
    // "loggedIn": false and exits with 1 (seen with an empty CLAUDE_CONFIG_DIR); the initialize answer then
    // still lists models, and its account still names an API provider.
    const status = await runShortCommand(this.name, this.command, ["auth", "status", "--json"], this.listModelsTimeoutMs, buildClaudeCodeEnv());
    const loggedIn = parseJson(status.stdout)?.loggedIn;
    if (loggedIn === false) throw this.unavailable("not signed in: sign in to Claude Code to use it here", "not-signed-in");
    if (status.exitCode !== 0 || loggedIn !== true) {
      throw this.unavailable(`claude auth status failed (exit code ${status.exitCode}): ${oneLine(status.stderr)}`);
    }
    const args = ["-p", ...WITHOUT_USER_SETUP, "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--no-session-persistence"];
    const child = spawn(this.command, args, { detached: true, env: buildClaudeCodeEnv(), stdio: ["pipe", "pipe", "pipe"] });
    child.stdin!.on("error", () => {}); // An EPIPE when claude is missing is reported through the child's own error event.
    child.stdin!.write(JSON.stringify({ type: "control_request", request_id: "models", request: { subtype: "initialize" } }) + "\n");
    const answer = await this.readAnswer(child);
    if (answer.subtype !== "success") throw this.unavailable(`initialize failed: ${oneLine(answer)}`);
    const models = answer.response?.models;
    if (!Array.isArray(models) || !models.every(isClaudeModel)) throw this.unavailable("the models in the answer to the initialize request could not be read");
    return models.map((model) => ({
      name: model.value,
      displayName: model.displayName,
      efforts: model.supportedEffortLevels ?? [],
    }));
  }

  /** Reads live 5h / 7d usage limits via Claude Code's stream-json `get_usage` control request (zero LLM turns). */
  async readLimits(signal?: AbortSignal): Promise<ProviderLimitsReport> {
    const updatedAt = new Date().toISOString();
    const status = await runShortCommand(this.name, this.command, ["auth", "status", "--json"], this.listModelsTimeoutMs, buildClaudeCodeEnv(), signal);
    const loggedIn = parseJson(status.stdout)?.loggedIn;
    if (loggedIn === false) {
      return { name: this.name, status: "unavailable", unavailableReason: "Not signed in", buckets: [], updatedAt };
    }
    if (status.exitCode !== 0 || loggedIn !== true) {
      throw this.unavailable(`claude auth status failed (exit code ${status.exitCode}): ${oneLine(status.stderr)}`);
    }
    const args = ["-p", ...WITHOUT_USER_SETUP, "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--no-session-persistence"];
    const child = spawn(this.command, args, { detached: true, env: buildClaudeCodeEnv(), stdio: ["pipe", "pipe", "pipe"] });
    child.stdin!.on("error", () => {});
    const response = await this.readUsageAnswer(child, signal);
    return parseClaudeUsagePayload(response, updatedAt);
  }

  startRun(request: RunRequest, reportProgress: (message: string) => void): AgentRun {
    const prepareLaunch = (isSpare: boolean) => {
      // Claude Code names files by their real path, as the shell's working folder is.
      if (!existsSync(request.boardFolder)) throw new Error(`${this.name} was not started: the board folder does not exist.`);
      if (!existsSync(request.packageCacheFolder)) throw new Error(`${this.name} was not started: the package cache folder does not exist.`);
      const boardFolder = realpathSync(request.boardFolder);
      const packageCacheFolder = realpathSync(request.packageCacheFolder);
      const extraWritableFolders = (isSpare ? [] : (request.extraWritableFolders ?? [])).map((folder) => (existsSync(folder) ? realpathSync(folder) : folder));
      const webAccess = request.webAccess !== false;
      const denyReadFolders = isSpare
        ? []
        : resolveDenyReadFolders(request.denyReadFolders, [boardFolder, packageCacheFolder, ...extraWritableFolders]);
      const runTools = webAccess ? RUN_TOOLS : RUN_TOOLS.filter((tool) => tool !== "WebFetch" && tool !== "WebSearch");
      const sessionKey = JSON.stringify({
        boardFolder,
        model: request.model,
        effort: request.effort ?? null,
        packageCacheFolder,
        extraWritableFolders,
        webAccess,
        ...(denyReadFolders.length > 0 ? { denyReadFolders } : {}),
      });
      const args = [
        "--print",
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--verbose",
        // A fresh session that is not saved: every run starts with a clean conversation context.
        "--no-session-persistence",
        ...WITHOUT_USER_SETUP,
        "--model", request.model,
        ...(request.effort === undefined ? [] : ["--effort", request.effort]),
        "--tools", runTools.join(","),
        // File edits inside the working folder are accepted; anything that would ask is denied. Every shell
        // command is allowed, because the sandbox confines it; without this, commands it cannot check ahead,
        // such as ones with `$(...)`, would ask and so be denied.
        "--permission-mode", "acceptEdits",
        "--permission-prompts", "none",
        "--allowedTools", webAccess ? "Bash,WebFetch,WebSearch" : "Bash",
        ...(webAccess ? [] : ["--disallowedTools", "WebFetch,WebSearch"]),
        "--settings", JSON.stringify(createSettings(packageCacheFolder, extraWritableFolders, webAccess, denyReadFolders)),
      ];
      // Without this the scratchpad is under /private/tmp/claude-<uid>, outside the board folder.
      const env = { ...buildClaudeCodeEnv(), CLAUDE_CODE_TMPDIR: path.join(boardFolder, TEMP_FOLDER_NAME) };
      return { boardFolder, sessionKey, args, env };
    };
    const initial = prepareLaunch(false);
    return startHotSpareRun({
      pool: this.pool,
      name: this.name,
      boardFolder: initial.boardFolder,
      sessionKey: initial.sessionKey,
      ...(request.disableHotSpare === true ? { disableHotSpare: true } : {}),
      createSession: ({ isSpare }) => {
        const launch = prepareLaunch(isSpare);
        const session: HotSpareSession = new HotSpareSession({
          key: launch.sessionKey,
          name: this.name,
          command: this.command,
          args: launch.args,
          cwd: launch.boardFolder,
          env: launch.env,
          stopGraceMs: this.stopGraceMs,
          idleTimeoutMs: this.idleTimeoutMs,
          onIdleRemoved: () => this.pool.deleteSpareIfSame(launch.boardFolder, session),
          trackClose: this.pool.trackClose,
          armIdleTimer: isSpare,
        });
        return session;
      },
      buildTurnOptions: (onFinishedCleanly, onDone) => ({
        logFile: request.runLogFile,
        sendTurnInput: (proc, onError) => {
          proc.writeLine(JSON.stringify({ type: "user", message: { role: "user", content: request.instruction } }), onError);
        },
        parseLine: createLineParser(initial.boardFolder),
        onProgress: reportProgress,
        onStopInterrupt: (proc) => {
          proc.writeLine(
            JSON.stringify({
              type: "control_request",
              request_id: `interrupt-${++this.interruptCounter}`,
              request: { subtype: "interrupt" },
            }),
          );
        },
        onFinishedCleanly,
        onDone,
      }),
    });
  }

  retireBoardSpare(boardFolder: string): Promise<void> {
    return this.pool.retireBoardSpare(boardFolder);
  }

  closeBoardSession(boardFolder: string): Promise<void> {
    return this.pool.closeBoardSession(boardFolder);
  }

  close(): Promise<void> {
    return this.pool.closeAll();
  }

  /** Reads stream-json lines until the answer to the `initialize` request; "not installed" and silence make Claude Code unavailable. */
  private async readAnswer(child: ChildProcess): Promise<any> {
    let stderrTail = "";
    child.stderr!.on("data", (chunk: Buffer) => (stderrTail = (stderrTail + chunk.toString()).slice(-4000)));
    let timer: NodeJS.Timeout | undefined;
    const failed = new Promise<never>((_, reject) => {
      child.once("error", (error: NodeJS.ErrnoException) =>
        reject(
          this.unavailable(
            error.code === "ENOENT" ? `not installed: ${this.command} was not found` : error.message,
            error.code === "ENOENT" ? "not-installed" : undefined,
          ),
        ));
      timer = setTimeout(() => reject(this.unavailable(`${this.command} did not answer within ${this.listModelsTimeoutMs} ms`)), this.listModelsTimeoutMs);
    });
    const answered = (async () => {
      for await (const line of createInterface({ input: child.stdout! })) {
        const message = parseJson(line);
        if (message?.type === "control_response" && message.response?.request_id === "models") return message.response;
      }
      throw this.unavailable(`${this.command} exited without answering: ${oneLine(stderrTail)}`);
    })();
    try {
      return await Promise.race([answered, failed]);
    } finally {
      clearTimeout(timer);
      const pid = child.pid;
      if (pid !== undefined) {
        try {
          const descendants = listDescendantSnapshot(this.name, pid);
          killSnapshot(pid, descendants, true);
        } catch {
          try {
            killGroup(pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
        }
      } else {
        child.kill("SIGKILL");
      }
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
    }
  }

  /** Sends `initialize` then `get_usage` over the stream-json control channel and always reaps the subprocess. */
  private async readUsageAnswer(child: ChildProcess, signal?: AbortSignal): Promise<unknown> {
    let stderrTail = "";
    child.stderr!.on("data", (chunk: Buffer) => (stderrTail = (stderrTail + chunk.toString()).slice(-4000)));
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const failed = new Promise<never>((_, reject) => {
      if (signal?.aborted) {
        reject(new Error("Aborted"));
        return;
      }
      onAbort = () => reject(new Error("Aborted"));
      signal?.addEventListener("abort", onAbort, { once: true });
      child.once("error", (error: NodeJS.ErrnoException) =>
        reject(
          this.unavailable(
            error.code === "ENOENT" ? `not installed: ${this.command} was not found` : error.message,
            error.code === "ENOENT" ? "not-installed" : undefined,
          ),
        ));
      timer = setTimeout(() => reject(new Error(`${this.command} did not return usage within ${this.listModelsTimeoutMs} ms`)), this.listModelsTimeoutMs);
    });
    const answered = (async () => {
      child.stdin!.write(JSON.stringify({ type: "control_request", request_id: "init", request: { subtype: "initialize" } }) + "\n");
      let sentUsage = false;
      for await (const line of createInterface({ input: child.stdout! })) {
        const message = parseJson(line);
        if (message?.type !== "control_response") continue;
        if (!sentUsage && message.response?.request_id === "init") {
          if (message.response?.subtype !== "success") {
            throw new Error(`initialize failed: ${oneLine(message.response)}`);
          }
          sentUsage = true;
          child.stdin!.write(JSON.stringify({ type: "control_request", request_id: "usage", request: { subtype: "get_usage" } }) + "\n");
        } else if (message.response?.request_id === "usage") {
          if (message.response?.subtype !== "success") {
            throw new Error(`get_usage failed: ${oneLine(message.response)}`);
          }
          return message.response?.response;
        }
      }
      throw new Error(`${this.command} exited before returning usage: ${oneLine(stderrTail)}`);
    })();
    try {
      return await Promise.race([answered, failed]);
    } finally {
      clearTimeout(timer);
      if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
      const pid = child.pid;
      if (pid !== undefined) {
        try {
          const descendants = listDescendantSnapshot(this.name, pid);
          killSnapshot(pid, descendants, true);
        } catch {
          try {
            killGroup(pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
        }
      } else {
        child.kill("SIGKILL");
      }
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
    }
  }

  private unavailable(reason: string, kind?: UnavailableKind): AgentProgramUnavailable {
    return new AgentProgramUnavailable(this.name, reason, kind);
  }
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function normalizeIsoTimestamp(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function formatPlanLabel(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  return trimmed[0]!.toUpperCase() + trimmed.slice(1).toLowerCase();
}

/**
 * The app's environment cut to what Claude Code uses; the credentials of Amazon Web Services or Google Cloud only
 * when Claude Code is set to use that cloud (code.claude.com/docs/en/amazon-bedrock and google-vertex-ai).
 */
function buildClaudeCodeEnv(): NodeJS.ProcessEnv {
  const isSet = (name: string) => (process.env[name] ?? "") !== "";
  return selectAgentProgramEnv([
    CLAUDE_CODE_VARIABLE,
    ...(AWS_SWITCHES.some(isSet) ? [/^AWS_/] : []),
    ...(GOOGLE_CLOUD_SWITCHES.some(isSet) ? [/^(GOOGLE_|GCLOUD_|CLOUDSDK_)/] : []),
  ]);
}

/** Parses only quota windows and plan tier from Claude Code's `get_usage` response; drops all logs, emails, and recommendations. */
export function parseClaudeUsagePayload(payload: unknown, updatedAt: string): ProviderLimitsReport {
  if (payload === null || typeof payload !== "object") {
    return { name: CLAUDE_CODE_NAME, status: "error", unavailableReason: "Could not read Claude Code usage", buckets: [], updatedAt };
  }
  const data = payload as Record<string, unknown>;
  const plan = formatPlanLabel(data.subscription_type);
  const rateLimits = data.rate_limits;
  if (data.rate_limits_available === false || rateLimits === null || typeof rateLimits !== "object") {
    return {
      name: CLAUDE_CODE_NAME,
      status: "unavailable",
      ...(plan === undefined ? {} : { plan }),
      unavailableReason: "Usage limits not available for this account",
      buckets: [],
      updatedAt,
    };
  }
  const rl = rateLimits as Record<string, unknown>;
  const buckets: LimitBucketReport[] = [];

  const fiveHour = rl.five_hour as Record<string, unknown> | null | undefined;
  if (fiveHour !== null && typeof fiveHour === "object" && typeof fiveHour.utilization === "number" && Number.isFinite(fiveHour.utilization)) {
    buckets.push({
      id: "claude-5h",
      label: "5h",
      remainingPercent: clampPercent(100 - fiveHour.utilization),
      resetsAt: normalizeIsoTimestamp(fiveHour.resets_at),
    });
  }
  const sevenDay = rl.seven_day as Record<string, unknown> | null | undefined;
  if (sevenDay !== null && typeof sevenDay === "object" && typeof sevenDay.utilization === "number" && Number.isFinite(sevenDay.utilization)) {
    buckets.push({
      id: "claude-7d",
      label: "7d",
      remainingPercent: clampPercent(100 - sevenDay.utilization),
      resetsAt: normalizeIsoTimestamp(sevenDay.resets_at),
    });
  }
  if (Array.isArray(rl.limits)) {
    let scopedIdx = 0;
    for (const item of rl.limits) {
      if (item === null || typeof item !== "object") continue;
      const entry = item as Record<string, unknown>;
      if (entry.kind !== "weekly_scoped") continue;
      const scope = entry.scope as { model?: { display_name?: unknown } } | null | undefined;
      const modelName = typeof scope?.model?.display_name === "string" ? scope.model.display_name.trim() : "";
      if (modelName === "" || typeof entry.percent !== "number" || !Number.isFinite(entry.percent)) continue;
      buckets.push({
        id: `claude-scoped-${++scopedIdx}`,
        label: `${modelName} (7d)`,
        remainingPercent: clampPercent(100 - entry.percent),
        resetsAt: normalizeIsoTimestamp(entry.resets_at),
      });
    }
  }

  return {
    name: CLAUDE_CODE_NAME,
    status: "ok",
    ...(plan === undefined ? {} : { plan }),
    buckets,
    updatedAt,
  };
}

function isClaudeModel(value: unknown): value is ClaudeModel {
  const model = value as Partial<ClaudeModel> | null;
  return (
    typeof model?.value === "string" &&
    typeof model.displayName === "string" &&
    (model.supportedEffortLevels === undefined || (Array.isArray(model.supportedEffortLevels) && model.supportedEffortLevels.every((level) => typeof level === "string")))
  );
}

/** Turns Claude Code's stream-json lines into progress for the status line and the end of the run. */
function createLineParser(boardFolder: string): LineParser {
  let isSandboxOn = false;
  const refuseWithoutInit: OutputEvent = {
    kind: "end",
    outcome: "refused",
    reason: `${CLAUDE_CODE_NAME} worked before it reported its sandbox as on, so the run was refused.`,
  };
  return (line) => {
    const message = JSON.parse(line);
    // Work reported before the init event that confirms the sandbox is work without a known write limit.
    if (!isSandboxOn && (message.type === "assistant" || message.type === "user" || (message.type === "result" && !message.is_error))) {
      return [refuseWithoutInit];
    }
    switch (message.type) {
      case "system":
        if (message.subtype !== "init") return [];
        // A --settings value that fails validation is dropped without an error, which also turns the sandbox off.
        if (message.sandbox_enabled !== true) {
          const reason =
            message.sandbox_enabled === undefined
              ? `${CLAUDE_CODE_NAME} did not report its sandbox status (sandbox_enabled is undefined), so the run was refused. Older Claude Code versions omit sandbox_enabled — update Claude Code, and on Linux ensure bubblewrap and socat are installed.`
              : `${CLAUDE_CODE_NAME} did not report its sandbox as on (sandbox_enabled is ${message.sandbox_enabled}), so the run was refused.`;
          return [{ kind: "end", outcome: "refused", reason }];
        }
        isSandboxOn = true;
        return [{ kind: "progress", message: `${CLAUDE_CODE_NAME} started with ${message.model}` }];
      case "assistant":
        return (message.message.content as ContentBlock[]).flatMap((block): OutputEvent[] => {
          if (block.type === "text" && block.text!.trim() !== "") return [{ kind: "progress", message: oneLine(block.text) }];
          if (block.type === "tool_use") return [{ kind: "progress", message: describeToolCall(block, boardFolder) }];
          return [];
        });
      case "result": {
        if (!message.is_error) return [{ kind: "end", outcome: "finished", reason: "" }];
        const rawDetail = message.result ?? (Array.isArray(message.errors) ? message.errors.join("; ") : message.errors);
        if (message.startup_failure_reason === "sandbox_required_unavailable") {
          const cleaned = String(rawDetail ?? "sandbox unavailable")
            .replace(/\s*Set\s+sandbox\.failIfUnavailable=false\b[^.]*\.?/gi, "")
            .trim();
          const hint =
            process.platform === "linux"
              ? " If bubblewrap or socat is missing, install them (for example: sudo apt install bubblewrap socat); if bwrap is blocked by AppArmor, see README.md."
              : "";
          return [{ kind: "end", outcome: "refused", reason: `${CLAUDE_CODE_NAME} could not start its sandbox: ${oneLine(cleaned, 240)}${hint}` }];
        }
        const reason = `${CLAUDE_CODE_NAME} reported an error (${message.subtype}): ${oneLine(rawDetail)}`;
        return [{ kind: "end", outcome: "failed", reason }];
      }
      default:
        return [];
    }
  };
}

function describeToolCall(block: ContentBlock, boardFolder: string): string {
  const input = block.input!;
  const filePath = typeof input.file_path === "string" ? path.relative(boardFolder, input.file_path) : undefined;
  if (block.name === "Read" && filePath !== undefined) return `Reading ${filePath}`;
  if ((block.name === "Write" || block.name === "Edit") && filePath !== undefined) return `Writing ${filePath}`;
  if (block.name === "Bash") return `Running: ${oneLine(input.description ?? input.command)}`;
  if (block.name === "Task" || block.name === "Agent") {
    const detail = oneLine(input.description ?? input.prompt, 120);
    return detail !== "" ? `Running subagent: ${detail}` : "Running subagent";
  }
  return `${block.name}: ${oneLine(input)}`;
}
