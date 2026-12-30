// The connection to Codex, driven through hot-spare single-run `codex exec --json --ephemeral
// --ignore-user-config --ignore-rules --strict-config ... -` processes reading the run instruction from stdin.
// Using `codex exec` with `--ignore-user-config --ignore-rules` completely prevents `~/.codex/config.toml` and
// `~/.codex/rules/*.rules` (`bypass_sandbox: true`) from weakening the sandbox, keeps every run a fresh ephemeral
// session (ADR 0002), and pre-warms the next idle hot spare in the background after a clean finish.

import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { killGroup, killSnapshot, listDescendantSnapshot, oneLine, parseJson, runShortCommand, selectAgentProgramEnv, type LineParser } from "./agent-process.ts";
import {
  AgentProgramUnavailable,
  type AgentModel,
  type AgentProgram,
  type AgentProgramSetup,
  type AgentRun,
  type ModelChoice,
  type RunRequest,
} from "./agent-program.ts";
import { CODEX_INSTALL_COMMAND, formatManualCommand, startCodexSignIn, startVendorInstall, type SetupOptions } from "./agent-setup.ts";
import { DEFAULT_IDLE_TIMEOUT_MS, HotSparePool, HotSpareSession, startHotSpareRun } from "./warm-session.ts";
import type { LimitBucketReport, ProviderLimitsReport } from "../shared/api.ts";

export const CODEX_NAME = "Codex";
/** Codex's own first model, "Fast, go-to model for coding and everyday work", at the effort level that balances speed and depth. */
export const CODEX_DEFAULT_CHOICE: ModelChoice = { model: "gpt-6.2-sol", effort: "medium" };
/** `codex login status` and `codex debug models` answer within 0.1 s. */
const LIST_MODELS_TIMEOUT_MS = 10_000;
/** How long a stop waits after SIGTERM before it kills every process of the run. */
const STOP_GRACE_MS = 3000;
/**
 * Codex loads skills from these folders at the top of its working folder, and no setting leaves them out
 * (tested with Codex 0.172.0), so a run (and hot-spare pre-warming) is refused while the board folder holds one.
 * Its sandbox keeps a Codex run from creating them, but another agent program's run can.
 */
const SKILLS_FOLDER_NAMES = [".agents", ".codex"];
/** Codex's own variables, from learn.chatgpt.com/docs/config-file/environment-variables, and the OpenAI API key. */
const CODEX_VARIABLE = /^(CODEX_.*|OPENAI_.*|RUST_LOG)$/;

interface CodexModel {
  slug: string;
  display_name: string;
  visibility: string;
  supported_reasoning_levels: { effort: string }[];
}

interface CodexItem {
  type: string;
  text?: string;
  command?: string;
  changes?: { path: string }[];
  tool?: string;
  prompt?: string;
}

function findSkillsFolder(boardFolder: string): string | undefined {
  return SKILLS_FOLDER_NAMES.find((folderName) => existsSync(path.join(boardFolder, folderName)));
}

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

function formatCodexConfinedFilesystemToml(
  writableRoots: readonly string[],
  readOnlyRoots: readonly string[],
  denyReadFolders: readonly string[],
): string {
  // Codex's macOS Seatbelt sandbox aborts (SIGABRT) when ":root" is omitted, so keep ":root"="read"
  // for OS/system libraries while explicitly setting user home, /tmp/$TMPDIR, and every denyReadFolder
  // to "none", then granting "read" only to required runtime tools and "write" only to run roots.
  const entries = new Map<string, "read" | "write" | "none">([[":root", "read"]]);
  const writableSet = new Set(writableRoots.flatMap((root) => expandPathVariants(root)));
  const readOnlyCandidates = readOnlyRoots
    .flatMap((root) => expandPathVariants(root))
    .filter(
      (candidate) =>
        !Array.from(writableSet).some((writable) => isSameOrInsidePath(candidate, writable)) &&
        !denyReadFolders.some((denied) => isSameOrInsidePath(candidate, denied)),
    );
  const defaultDeniedRoots = [
    ...expandPathVariants(homedir()),
    ...expandPathVariants("/tmp"),
    ...expandPathVariants(tmpdir()),
  ].filter((candidate) => candidate !== "/");

  for (const denied of [...defaultDeniedRoots, ...denyReadFolders]) {
    if (!writableSet.has(denied)) {
      entries.set(denied, "none");
    }
  }
  for (const ro of readOnlyCandidates) {
    if (!writableSet.has(ro)) {
      entries.set(ro, "read");
    }
  }
  for (const root of writableRoots) {
    entries.set(root, "write");
  }
  return `{${Array.from(entries.entries())
    .map(([key, value]) => `${JSON.stringify(key)}=${JSON.stringify(value)}`)
    .join(",")}}`;
}

export class CodexConnection implements AgentProgram {
  readonly name = CODEX_NAME;
  readonly command: string;
  readonly defaultChoice: ModelChoice;
  readonly setup: AgentProgramSetup;
  private readonly stopGraceMs: number;
  private readonly idleTimeoutMs: number;
  private readonly pool = new HotSparePool();

  /** `command`: the `codex` command, found on the PATH when it is not a path. */
  constructor(
    command: string,
    {
      defaultChoice = CODEX_DEFAULT_CHOICE,
      stopGraceMs = STOP_GRACE_MS,
      idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
      setup,
    }: { defaultChoice?: ModelChoice; stopGraceMs?: number; idleTimeoutMs?: number; setup?: SetupOptions } = {},
  ) {
    this.command = command;
    this.defaultChoice = defaultChoice;
    this.stopGraceMs = stopGraceMs;
    this.idleTimeoutMs = idleTimeoutMs;
    const setupOptions: SetupOptions = { stopGraceMs, ...setup };
    const canInstall = this.command === "codex" || setupOptions.installCommand !== undefined;
    this.setup = {
      ...(canInstall
        ? {
            manualInstallCommand: setupOptions.installCommand?.displayCommand ?? CODEX_INSTALL_COMMAND,
            startInstall: (callbacks) => startVendorInstall(this.name, CODEX_INSTALL_COMMAND, selectAgentProgramEnv([CODEX_VARIABLE]), callbacks, setupOptions),
          }
        : {}),
      manualSignInCommand: formatManualCommand(this.command, ["login"]),
      startSignIn: (callbacks) => startCodexSignIn(this.name, this.command, selectAgentProgramEnv([CODEX_VARIABLE]), callbacks, setupOptions),
    };
  }

  /**
   * Asks `codex login status` whether Codex is signed in, then reads its model catalog; models hidden
   * from Codex's own picker are left out. The catalog is listed also when Codex is signed out.
   */
  async listModels(): Promise<AgentModel[]> {
    const status = await runShortCommand(this.name, this.command, ["login", "status"], LIST_MODELS_TIMEOUT_MS, selectAgentProgramEnv([CODEX_VARIABLE]));
    // Signed out, it prints "Not logged in" on stderr and exits with 1 (seen with an empty CODEX_HOME).
    const statusText = oneLine(status.stdout + status.stderr);
    if (statusText === "Not logged in") throw new AgentProgramUnavailable(this.name, "not signed in: sign in to Codex to use it here", "not-signed-in");
    if (status.exitCode !== 0) throw new AgentProgramUnavailable(this.name, `codex login status failed (exit code ${status.exitCode}): ${statusText}`);
    const catalog = await runShortCommand(this.name, this.command, ["debug", "models"], LIST_MODELS_TIMEOUT_MS, selectAgentProgramEnv([CODEX_VARIABLE]));
    if (catalog.exitCode !== 0) {
      throw new AgentProgramUnavailable(this.name, `codex debug models failed (exit code ${catalog.exitCode}): ${oneLine(catalog.stderr)}`);
    }
    // A debugging command, whose output may change between versions.
    const models = parseJson(catalog.stdout)?.models;
    if (!Array.isArray(models) || !models.every(isCodexModel)) {
      throw new AgentProgramUnavailable(this.name, "the model catalog of codex debug models could not be read");
    }
    return models
      .filter((model) => model.visibility === "list")
      .map((model) => ({ name: model.slug, displayName: model.display_name, efforts: model.supported_reasoning_levels.map((level) => level.effort) }));
  }

  /** Reads live rate limits via Codex's `app-server` JSON-RPC `account/rateLimits/read` method (zero LLM turns). */
  async readLimits(signal?: AbortSignal): Promise<ProviderLimitsReport> {
    const updatedAt = new Date().toISOString();
    const status = await runShortCommand(this.name, this.command, ["login", "status"], LIST_MODELS_TIMEOUT_MS, selectAgentProgramEnv([CODEX_VARIABLE]), signal);
    const statusText = oneLine(status.stdout + status.stderr);
    if (statusText === "Not logged in") {
      return { name: this.name, status: "unavailable", unavailableReason: "Not signed in", buckets: [], updatedAt };
    }
    if (status.exitCode !== 0) {
      throw new AgentProgramUnavailable(this.name, `codex login status failed (exit code ${status.exitCode}): ${statusText}`);
    }
    const child = spawn(this.command, ["app-server", "--stdio"], { detached: true, env: selectAgentProgramEnv([CODEX_VARIABLE]), stdio: ["pipe", "pipe", "pipe"] });
    child.stdin!.on("error", () => {});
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
          new AgentProgramUnavailable(
            this.name,
            error.code === "ENOENT" ? `not installed: ${this.command} was not found` : error.message,
            error.code === "ENOENT" ? "not-installed" : undefined,
          ),
        ));
      timer = setTimeout(() => reject(new Error(`${this.command} app-server did not return rate limits within ${LIST_MODELS_TIMEOUT_MS} ms`)), LIST_MODELS_TIMEOUT_MS);
    });
    const answered = (async () => {
      child.stdin!.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { clientInfo: { name: "deep-dive", version: "0.1.28" }, capabilities: { experimentalApi: true } },
        }) + "\n",
      );
      let requestedLimits = false;
      for await (const line of createInterface({ input: child.stdout! })) {
        const message = parseJson(line);
        if (message === undefined) continue;
        if (!requestedLimits && message.id === 1) {
          if (message.error !== undefined) throw new Error(`initialize failed: ${oneLine(message.error.message ?? message.error)}`);
          requestedLimits = true;
          child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} }) + "\n");
          child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "account/rateLimits/read", params: {} }) + "\n");
        } else if (message.id === 2) {
          if (message.error !== undefined) {
            const errText = oneLine(message.error.message ?? message.error);
            if (/not logged in|unauthorized|sign in|authentication/i.test(errText)) {
              return { name: this.name, status: "unavailable" as const, unavailableReason: "Not signed in", buckets: [], updatedAt };
            }
            throw new Error(`account/rateLimits/read failed: ${errText}`);
          }
          return parseCodexRateLimitsPayload(message.result, updatedAt);
        }
      }
      throw new Error(`${this.command} app-server exited before returning rate limits: ${oneLine(stderrTail)}`);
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

  startRun(request: RunRequest, reportProgress: (message: string) => void): AgentRun {
    const prepareLaunch = (isSpare: boolean) => {
      // Codex names files by their real path.
      if (!existsSync(request.boardFolder)) throw new Error(`${this.name} was not started: the board folder does not exist.`);
      const boardFolder = realpathSync(request.boardFolder);
      // Checked before EVERY run, before deferred replacement spawns, and before pre-warming a spare.
      const forbiddenFolder = findSkillsFolder(boardFolder);
      if (forbiddenFolder !== undefined) {
        void this.pool.retireBoardSpare(boardFolder);
        const forbiddenPath = path.join(boardFolder, forbiddenFolder);
        throw new Error(
          `${this.name} was not started: the board folder holds "${forbiddenFolder}" (${forbiddenPath}), from which ${this.name} would load skills as instructions. Remove it to run ${this.name}.`,
        );
      }
      if (!existsSync(request.packageCacheFolder)) throw new Error(`${this.name} was not started: the package cache folder does not exist.`);
      const packageCacheFolder = realpathSync(request.packageCacheFolder);
      const extraWritableFolders = (isSpare ? [] : (request.extraWritableFolders ?? [])).map((folder) => (existsSync(folder) ? realpathSync(folder) : folder));
      const webAccess = request.webAccess !== false;
      const denyReadFolders = isSpare
        ? []
        : resolveDenyReadFolders(request.denyReadFolders, [boardFolder, packageCacheFolder, ...extraWritableFolders]);
      const sessionKey = JSON.stringify({
        boardFolder,
        model: request.model,
        effort: request.effort ?? null,
        packageCacheFolder,
        extraWritableFolders,
        webAccess,
        ...(denyReadFolders.length > 0 ? { denyReadFolders } : {}),
      });
      const readOnlyRoots = [
        request.pythonsFolder,
        ...(request.uvPath.trim() !== "" ? [request.uvPath] : []),
        ...(request.pdfToolsFolder !== undefined ? [request.pdfToolsFolder] : []),
      ];
      const sandboxArgs =
        denyReadFolders.length > 0
          ? [
              // When denyReadFolders is requested (e.g. webAccess: true discovery outside project storage),
              // enforce OS-level read denial ("none") via Codex's permissions profile on user home, /tmp/$TMPDIR,
              // and every denied folder while keeping writes confined strictly to boardFolder, packageCacheFolder,
              // and extraWritableFolders.
              "--config", 'default_permissions="deep_dive_confined"',
              "--config", `permissions.deep_dive_confined.filesystem=${formatCodexConfinedFilesystemToml([boardFolder, packageCacheFolder, ...extraWritableFolders], readOnlyRoots, denyReadFolders)}`,
              "--config", `permissions.deep_dive_confined.network={enabled=${webAccess ? "true" : "false"}}`,
              "--config", 'approval_policy="never"',
              "--config", webAccess ? 'web_search="live"' : 'web_search="disabled"',
            ]
          : [
              // Writes only to the working folder and the package cache folder (not /tmp or $TMPDIR), network on only
              // when webAccess is enabled, no approval asked. A JSON list of texts is also a TOML list of texts.
              "--sandbox", "workspace-write",
              "--config", `sandbox_workspace_write.writable_roots=${JSON.stringify([packageCacheFolder, ...extraWritableFolders])}`,
              "--config", 'approval_policy="never"',
              "--config", webAccess ? "sandbox_workspace_write.network_access=true" : "sandbox_workspace_write.network_access=false",
              "--config", "sandbox_workspace_write.exclude_slash_tmp=true",
              "--config", "sandbox_workspace_write.exclude_tmpdir_env_var=true",
              "--config", webAccess ? 'web_search="live"' : 'web_search="disabled"',
            ];
      const args = [
        "exec",
        "--json",
        "--skip-git-repo-check",
        // A fresh session that is not saved: the board's memory is in the board folder.
        "--ephemeral",
        // The user's ~/.codex/config.toml and ~/.codex/rules/*.rules are ignored completely, and so is an AGENTS.md
        // in the board folder; a misspelled setting below stops the run. Auth still uses CODEX_HOME directly.
        "--ignore-user-config",
        "--ignore-rules",
        "--strict-config",
        "--enable", "multi_agent_v2",
        "--config", "project_doc_max_bytes=0",
        // The list of the user's own skills, in ~/.codex/skills, is not given to the model: a run reads them as
        // instructions otherwise. Codex still gives it the user's ~/.codex/AGENTS.md, which no setting leaves out.
        "--config", "skills.include_instructions=false",
        "--cd", boardFolder,
        "--model", request.model,
        ...(request.effort === undefined ? [] : ["--config", `model_reasoning_effort="${request.effort}"`]),
        ...sandboxArgs,
        // Read the run instruction from stdin until EOF so an idle hot spare waits cleanly until claimed.
        "-",
      ];
      return { boardFolder, sessionKey, args };
    };
    const initial = prepareLaunch(false);
    return startHotSpareRun({
      pool: this.pool,
      name: this.name,
      boardFolder: initial.boardFolder,
      sessionKey: initial.sessionKey,
      ...(request.disableHotSpare ? { disableHotSpare: true } : {}),
      createSession: ({ isSpare }) => {
        const launch = prepareLaunch(isSpare);
        const session: HotSpareSession = new HotSpareSession({
          key: launch.sessionKey,
          name: this.name,
          command: this.command,
          args: launch.args,
          cwd: launch.boardFolder,
          env: selectAgentProgramEnv([CODEX_VARIABLE]),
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
          proc.writeRaw(request.instruction, true, onError);
        },
        parseLine: createLineParser(initial.boardFolder, request.model),
        onProgress: reportProgress,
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
}

/** Turns Codex's JSON lines into progress for the status line and the end of the run. */
function createLineParser(boardFolder: string, model: string): LineParser {
  return (line) => {
    const event = JSON.parse(line);
    const item: CodexItem | undefined = event.item;
    switch (event.type) {
      case "thread.started":
        return [{ kind: "progress", message: `${CODEX_NAME} started with ${model}` }];
      case "item.started":
        return describeStartedItem(item!, boardFolder);
      case "item.completed":
        return item!.type === "agent_message" && item!.text!.trim() !== "" ? [{ kind: "progress", message: oneLine(item!.text) }] : [];
      // Such as "Reconnecting... waiting for network", which Codex repeats without ending the run.
      case "error":
        return [{ kind: "progress", message: `${CODEX_NAME}: ${oneLine(event.message)}` }];
      case "turn.completed":
        return [{ kind: "end", outcome: "finished", reason: "" }];
      // A usage limit ends the turn this way, with exit code 1.
      case "turn.failed":
        return [{ kind: "end", outcome: "failed", reason: `${CODEX_NAME} reported an error: ${oneLine(event.error?.message ?? event)}` }];
      default:
        return [];
    }
  };
}

function formatCodexWindowLabel(windowDurationMins: unknown, fallback: string): string {
  if (typeof windowDurationMins !== "number" || !Number.isFinite(windowDurationMins) || windowDurationMins <= 0) return fallback;
  if (windowDurationMins === 300) return "5h";
  if (windowDurationMins === 10080) return "7d";
  if (windowDurationMins % 1440 === 0) return `${windowDurationMins / 1440}d`;
  if (windowDurationMins % 60 === 0) return `${windowDurationMins / 60}h`;
  return `${Math.round(windowDurationMins)}m`;
}

function formatCodexStatusNote(rateLimitReachedType: unknown, ordinaryUsageAllowed: unknown): string | undefined {
  if (typeof rateLimitReachedType === "string" && rateLimitReachedType.trim() !== "") {
    switch (rateLimitReachedType.trim()) {
      case "workspace_member_credits_depleted":
      case "workspace_credits_depleted":
        return "Workspace credits depleted";
      case "credits_depleted":
        return "Credits depleted";
      default:
        return "Usage limit reached";
    }
  }
  if (ordinaryUsageAllowed === false) return "Usage limit reached";
  return undefined;
}

/** Parses only quota windows, plan label, and reach status from Codex `account/rateLimits/read`; omits accountId and upsell URLs. */
export function parseCodexRateLimitsPayload(payload: unknown, updatedAt: string): ProviderLimitsReport {
  if (payload === null || typeof payload !== "object") {
    return { name: CODEX_NAME, status: "error", unavailableReason: "Could not read Codex rate limits", buckets: [], updatedAt };
  }
  const result = payload as Record<string, unknown>;
  const rateLimits = result.rateLimits as Record<string, unknown> | null | undefined;
  if (rateLimits === null || typeof rateLimits !== "object") {
    return { name: CODEX_NAME, status: "unavailable", unavailableReason: "Usage limits not available", buckets: [], updatedAt };
  }
  const buckets: LimitBucketReport[] = [];
  const parseWindow = (id: string, raw: unknown, fallbackLabel: string) => {
    if (raw === null || typeof raw !== "object") return;
    const win = raw as Record<string, unknown>;
    if (typeof win.usedPercent !== "number" || !Number.isFinite(win.usedPercent)) return;
    const remainingPercent = Math.max(0, Math.min(100, Math.round(100 - win.usedPercent)));
    const resetsAt =
      typeof win.resetsAt === "number" && Number.isFinite(win.resetsAt) && win.resetsAt > 0
        ? new Date(win.resetsAt * 1000).toISOString()
        : null;
    buckets.push({
      id,
      label: formatCodexWindowLabel(win.windowDurationMins, fallbackLabel),
      remainingPercent,
      resetsAt,
    });
  };
  parseWindow("codex-primary", rateLimits.primary, "5h");
  parseWindow("codex-secondary", rateLimits.secondary, "7d");

  const planRaw = typeof rateLimits.planType === "string" ? rateLimits.planType.trim() : "";
  const plan = planRaw === "" ? undefined : planRaw[0]!.toUpperCase() + planRaw.slice(1).toLowerCase();
  const statusNote = formatCodexStatusNote(rateLimits.rateLimitReachedType, result.ordinaryUsageAllowed);

  return {
    name: CODEX_NAME,
    status: "ok",
    ...(plan === undefined ? {} : { plan }),
    ...(statusNote === undefined ? {} : { statusNote }),
    buckets,
    updatedAt,
  };
}

function isCodexModel(value: unknown): value is CodexModel {
  const model = value as Partial<CodexModel> | null;
  return (
    typeof model?.slug === "string" &&
    typeof model.display_name === "string" &&
    typeof model.visibility === "string" &&
    Array.isArray(model.supported_reasoning_levels) &&
    model.supported_reasoning_levels.every((level) => typeof level?.effort === "string")
  );
}

function describeStartedItem(item: CodexItem, boardFolder: string): { kind: "progress"; message: string }[] {
  switch (item.type) {
    case "command_execution":
      return [{ kind: "progress", message: `Running: ${oneLine(item.command)}` }];
    case "file_change":
      return [{ kind: "progress", message: `Writing ${item.changes!.map((change) => path.relative(boardFolder, change.path)).join(", ")}` }];
    // The query is filled in only when the search has completed.
    case "web_search":
      return [{ kind: "progress", message: "Searching the web" }];
    case "collab_tool_call":
      return describeCollabItem(item);
    default:
      return [];
  }
}

function describeCollabItem(item: CodexItem): { kind: "progress"; message: string }[] {
  const prompt = typeof item.prompt === "string" ? oneLine(item.prompt, 120) : "";
  switch (item.tool) {
    case "wait":
    case "wait_agent":
      return [{ kind: "progress", message: "Waiting for subagent" }];
    case "close_agent":
      return [];
    case "send_input":
    case "send_message":
      return [{ kind: "progress", message: prompt !== "" ? `Messaging subagent: ${prompt}` : "Messaging subagent" }];
    case "resume_agent":
      return [{ kind: "progress", message: "Resuming subagent" }];
    case "spawn_agent":
    default:
      return [{ kind: "progress", message: prompt !== "" ? `Running subagent: ${prompt}` : "Running subagent" }];
  }
}
