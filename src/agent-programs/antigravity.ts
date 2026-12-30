// The connection to Antigravity, driven through hot-spare single-run
// `agy --input-format stream-json --output-format stream-json` processes per
// (boardFolder, model, effort, settings, profileHome). Every run gets a fresh conversation context (ADR 0002),
// preserves 100% of Deep Dive's `--sandbox`, `--disable-slash-commands`, `--settings` write-deny rules, and
// `permission_mode === "request-review"` enforcement (which `agy acp` cannot configure via `--settings`),
// kills its entire process group when done, and pre-warms the next idle hot spare in the background.

import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { oneLine, parseJson, runShortCommand, selectAgentProgramEnv, type LineParser, type OutputEvent } from "./agent-process.ts";
import {
  AgentProgramUnavailable,
  type AgentModel,
  type AgentProgram,
  type AgentProgramSetup,
  type AgentRun,
  type ModelChoice,
  type RunRequest,
} from "./agent-program.ts";
import { ANTIGRAVITY_INSTALL_COMMAND, buildAntigravityEnv, formatManualCommand, startAntigravitySignIn, startVendorInstall, type SetupOptions } from "./agent-setup.ts";
import { DEFAULT_IDLE_TIMEOUT_MS, HotSparePool, HotSpareSession, startHotSpareRun } from "./warm-session.ts";
import type { LimitBucketReport, ProviderLimitsReport } from "../shared/api.ts";

export const ANTIGRAVITY_NAME = "Antigravity";
/** Antigravity's own default model, at the effort level that the other agent programs' defaults also use. */
export const ANTIGRAVITY_DEFAULT_CHOICE: ModelChoice = { model: "gemini-4-neon", effort: "medium" };
/** `agy models` answers within about 3 s, as it asks Antigravity's servers. */
const LIST_MODELS_TIMEOUT_MS = 20_000;
/** How long a stop waits after SIGTERM before it kills every process of the run. */
const STOP_GRACE_MS = 3000;
/**
 * Antigravity's own variables, from antigravity.google/docs/cli; and
 * where Google's Application Default Credentials are, with which it signs in when AGY_ADC_AUTH is set.
 */
const ANTIGRAVITY_VARIABLE =
  /^(AGY_.*|GEMINI_API_KEY|GOOGLE_GEMINI_BASE_URL|GOOGLE_CLOUD_QUOTA_PROJECT|GOOGLE_CLOUD_LOCATION|GOOGLE_APPLICATION_CREDENTIALS|CLOUDSDK_CONFIG)$/;
/** The effort levels Antigravity names (`agy --help`), from low to high. */
const EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"];
/** Antigravity lists one model per effort level, as `gemini-4-neon-high`, named "Gemini 4 Neon (High)". */
const EFFORT_SUFFIX = new RegExp(`^(?<model>.+)-(?<effort>${EFFORT_LEVELS.join("|")})$`);
/** What `agy models` prints on stderr when Antigravity is signed out (Antigravity 1.5.27, with an empty data folder). */
const SIGNED_OUT_TEXT = "Please sign in";
/**
 * How Antigravity names its check of the account, which it made after a burst of runs on one account (seen with
 * Antigravity 1.5.15, in the result and on stderr); its link to verify the account carries a sign-in token.
 */
const VERIFICATION_TEXT = /verification required/i;
const VERIFICATION_REASON = `${ANTIGRAVITY_NAME} asks you to verify the Google account it is signed in with. Verify the account with Google, then sign in again from Deep Dive.`;
const VERIFICATION_UNAVAILABLE_REASON = "the Google account needs to be verified: verify your Google account to use Antigravity here";
/** An escape of a JSON text, also of a JSON text inside another one, that can stand in a web address. */
const ADDRESS_ESCAPE = String.raw`\\+(?:u[0-9a-fA-F]{4}|\/)`;
/** The same, without the escapes for `?` and `#`, which start the query or fragment. */
const PATH_ESCAPE = String.raw`\\+(?:u(?!003[fF]|0023)[0-9a-fA-F]{4}|\/)`;
/** The start of a query or fragment, also written as a JSON escape (`\u003f` or `\u0023`). */
const QUERY_START = String.raw`(?:[?#]|\\+u003[fF]|\\+u0023)`;
/** A web address up to its query or fragment, and the query or fragment, which is left out. */
const ADDRESS_WITH_QUERY = new RegExp(String.raw`(https?:(?:\\*\/){2}(?:${PATH_ESCAPE}|[^\s"<>\\?#])*)${QUERY_START}(?:${ADDRESS_ESCAPE}|[^\s"<>\\])*`, "gi");
/**
 * The permission mode that print mode reports when it runs sandboxed shell commands without asking and ends the
 * run at any other action that would ask. A run that reports another mode, such as one that lets files outside
 * the working folder be written, is refused.
 */
const PERMISSION_MODE = "request-review";
/**
 * Antigravity loads hooks, rules, skills and MCP servers from these at the top of its working folder, and no
 * setting leaves them out; a hook in `.agents` ran outside its sandbox (Antigravity 1.5.15). Antigravity 1.5.27
 * lists hooks and skills from the four folders as loaded, also with no trusted folder; whether it runs such a
 * hook outside its sandbox was not checked again. So a run (and hot-spare pre-warming) is refused while the
 * board folder holds one. A run of any agent program, also of Antigravity, can make them.
 */
const WORKSPACE_CUSTOMIZATION_NAMES = [".agents", ".codex", ".agent", "_agents", "_agent", ".gemini", "AGENTS.md", "GEMINI.md"];
/**
 * The folders and files outside the working folder that Antigravity's sandbox leaves writable by default,
 * relative to the home folder and to Antigravity's own folder. macOS uses ~/Library/Caches and
 * ~/Library/Preferences/*; Linux uses ~/.cache (and $XDG_CACHE_HOME), ~/.config/* (and $XDG_CONFIG_HOME/*),
 * plus custom cache env vars if set.
 * Note: ~/.config itself is NOT denied because Electron keeps userData (and package-cache) under ~/.config/deep-dive on Linux.
 */
const WRITABLE_BY_DEFAULT_IN_HOME_COMMON = [".cache", "memory", ".npm/_logs", ".npm/_update-notifier-last-checked"];
const WRITABLE_BY_DEFAULT_IN_HOME_MACOS = ["Library/Caches", "Library/Preferences/create-next-app-nodejs", "Library/Preferences/nextjs-nodejs"];
const WRITABLE_BY_DEFAULT_IN_XDG_CONFIG = ["create-next-app-nodejs", "nextjs-nodejs", "configstore"];
const LINUX_CACHE_ENV_VARS = [
  "XDG_CACHE_HOME",
  "PIP_CACHE_DIR",
  "COREPACK_HOME",
  "PLAYWRIGHT_BROWSERS_PATH",
  "GOCACHE",
  "GRADLE_USER_HOME",
  "NPM_CONFIG_CACHE",
] as const;
const WRITABLE_BY_DEFAULT_IN_APP_DATA = ["brain", "browser_recordings", "html_artifacts", "knowledge", "memory", "plugin_data", "scratch", "worktrees"];
/** Error substring reported by `agy --sandbox` when its Linux sandbox could not start (e.g. AppArmor userns restriction) and fell back to unsandboxed. */
const UNSANDBOXED_COMMAND_DENIED = /permission check failed for unsandboxed\b/i;

/** How many times a run is told that a refused step was refused and goes on; at the next refused step it is cut short. */
export const MAX_REFUSED_STEP_REPLIES = 3;
/** What Antigravity's error for a tool step says when the step needed approval, which print mode denies. */
const DENIED_STEP = /user denied permission/i;

interface StepUpdate {
  conversation_id?: string;
  step_index: number;
  state: string;
  step_type: string;
  text_delta?: string;
  tool_name?: string;
  tool_info?: { parameters?: Record<string, unknown>; error?: { message?: unknown } };
}

interface Result {
  status: string;
  error?: unknown;
  denied_actions?: { action: string; display_name?: string }[];
}

// Strip ANSI escape sequences and spinner carriage-return frames before locating the JSON object.
const ANSI_ESCAPE_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

function formatAntigravityWindowLabel(window: unknown, name: unknown): string {
  if (window === "5h") return "5h";
  if (window === "weekly" || window === "7d") return "7d";
  if (typeof name === "string") {
    if (/five hour|5-?hour/i.test(name)) return "5h";
    if (/weekly|7-?day/i.test(name)) return "7d";
    const trimmed = name.trim();
    if (trimmed !== "") return trimmed;
  }
  return "Limit";
}

function normalizeAntigravityReset(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** Parses `agy usage --json` output into grouped remaining-quota buckets. */
export function parseAntigravityUsageOutput(stdout: string, updatedAt: string): ProviderLimitsReport {
  const cleaned = stdout.replace(ANSI_ESCAPE_PATTERN, "");
  const jsonStart = cleaned.indexOf("{");
  const jsonEnd = cleaned.lastIndexOf("}");
  const parsed = jsonStart >= 0 && jsonEnd > jsonStart ? parseJson(cleaned.slice(jsonStart, jsonEnd + 1)) : undefined;
  if (parsed === undefined || typeof parsed !== "object" || parsed === null) {
    return { name: ANTIGRAVITY_NAME, status: "error", unavailableReason: "Could not read Antigravity usage", buckets: [], updatedAt };
  }

  const buckets: LimitBucketReport[] = [];
  const groups = (parsed.command as { data?: { groups?: unknown } } | undefined)?.data?.groups;
  if (Array.isArray(groups)) {
    let idx = 0;
    for (const rawGroup of groups) {
      if (rawGroup === null || typeof rawGroup !== "object") continue;
      const groupObj = rawGroup as Record<string, unknown>;
      const groupName = typeof groupObj.name === "string" && groupObj.name.trim() !== "" ? groupObj.name.trim() : undefined;
      if (!Array.isArray(groupObj.buckets)) continue;
      const groupBuckets: LimitBucketReport[] = [];
      for (const rawBucket of groupObj.buckets) {
        if (rawBucket === null || typeof rawBucket !== "object") continue;
        const b = rawBucket as Record<string, unknown>;
        const disabled = b.disabled === true;
        const fraction = typeof b.remaining_fraction === "number" && Number.isFinite(b.remaining_fraction) ? b.remaining_fraction : null;
        const remainingPercent = disabled || fraction === null ? null : Math.max(0, Math.min(100, Math.round(fraction * 100)));
        const id = typeof b.id === "string" && b.id.trim() !== "" ? b.id.trim() : `agy-bucket-${++idx}`;
        groupBuckets.push({
          id,
          label: formatAntigravityWindowLabel(b.window, b.name),
          ...(groupName === undefined ? {} : { group: groupName }),
          remainingPercent,
          resetsAt: normalizeAntigravityReset(b.reset_time),
          ...(disabled ? { disabled: true, detail: "Disabled while weekly limit is reached" } : {}),
        });
      }
      groupBuckets.sort((a, b) => (a.label === "5h" ? -1 : b.label === "5h" ? 1 : 0));
      buckets.push(...groupBuckets);
    }
  } else if (typeof parsed.response === "string") {
    let idx = 0;
    for (const row of (parsed.response as string).split("\n").filter((r: string) => r.trim() !== "")) {
      const [groupCol, nameCol, pctCol, resetCol] = row.split("\t");
      if (nameCol === undefined || pctCol === undefined) continue;
      const disabled = pctCol.trim().toLowerCase() === "disabled";
      const pctMatch = /^(\d+(?:\.\d+)?)%$/.exec(pctCol.trim());
      const remainingPercent = disabled || pctMatch === null ? null : Math.max(0, Math.min(100, Math.round(Number(pctMatch[1]))));
      const groupName = groupCol?.trim() || undefined;
      buckets.push({
        id: `agy-tsv-${++idx}`,
        label: formatAntigravityWindowLabel(undefined, nameCol),
        ...(groupName === undefined ? {} : { group: groupName }),
        remainingPercent,
        resetsAt: normalizeAntigravityReset(resetCol),
        ...(disabled ? { disabled: true, detail: "Disabled while weekly limit is reached" } : {}),
      });
    }
  }

  if (buckets.length === 0) {
    return { name: ANTIGRAVITY_NAME, status: "error", unavailableReason: "Antigravity returned no quota buckets", buckets: [], updatedAt };
  }
  return { name: ANTIGRAVITY_NAME, status: "ok", buckets, updatedAt };
}

function findWorkspaceCustomization(boardFolder: string): string | undefined {
  return WORKSPACE_CUSTOMIZATION_NAMES.find((name) => existsSync(path.join(boardFolder, name)));
}

export class AntigravityConnection implements AgentProgram {
  readonly name = ANTIGRAVITY_NAME;
  readonly command: string;
  readonly defaultChoice: ModelChoice;
  private readonly profileHome: string;
  readonly setup: AgentProgramSetup;
  private readonly stopGraceMs: number;
  private readonly idleTimeoutMs: number;
  private readonly pool = new HotSparePool();

  /** `command`: the `agy` command, found on the PATH when it is not a path. */
  constructor(
    command: string,
    {
      profileHome = path.join(homedir(), process.platform === "darwin" ? "Library/Application Support" : ".config", "deep-dive", "antigravity"),
      defaultChoice = ANTIGRAVITY_DEFAULT_CHOICE,
      stopGraceMs = STOP_GRACE_MS,
      idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
      setup,
    }: { profileHome?: string; defaultChoice?: ModelChoice; stopGraceMs?: number; idleTimeoutMs?: number; setup?: SetupOptions } = {},
  ) {
    this.profileHome = path.resolve(profileHome);
    this.command = command;
    this.defaultChoice = defaultChoice;
    this.stopGraceMs = stopGraceMs;
    this.idleTimeoutMs = idleTimeoutMs;
    const setupOptions: SetupOptions = { stopGraceMs, ...setup };
    const canInstall = this.command === "agy" || setupOptions.installCommand !== undefined;
    this.setup = {
      ...(canInstall
        ? {
            manualInstallCommand: setupOptions.installCommand?.displayCommand ?? ANTIGRAVITY_INSTALL_COMMAND,
            startInstall: (callbacks) => startVendorInstall(this.name, ANTIGRAVITY_INSTALL_COMMAND, buildAntigravityEnv(selectAgentProgramEnv([])), callbacks, setupOptions),
          }
        : {}),
      manualSignInCommand: formatManualCommand("env", [
        ...Object.entries(profileEnvironment(this.profileHome)).map(([key, value]) => `${key}=${value}`),
        this.command,
      ]),
      startSignIn: (callbacks) => startAntigravitySignIn(this.name, this.command, this.programEnv(), callbacks, setupOptions),
    };
  }

  private programEnv(): NodeJS.ProcessEnv {
    const home = this.profileHome;
    const personal = path.join(homedir(), ".gemini");
    if (isSameOrInside(home, personal) || home === homedir()) throw new Error("Antigravity needs a separate Deep Dive profile.");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const gemini = path.join(home, ".gemini");
    const directories = [home, gemini, path.join(gemini, "antigravity-cli")];
    if (directories.some((folder) => lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink())) {
      throw new Error("Antigravity needs a private profile directory without symbolic links.");
    }
    return buildAntigravityEnv({ ...selectAgentProgramEnv([ANTIGRAVITY_VARIABLE]), ...profileEnvironment(home) });
  }

  /** Reads `agy models`, which lists one line per model and effort level, and groups the lines by model. */
  async listModels(): Promise<AgentModel[]> {
    const commandLine = `${path.basename(this.command)} models`;
    let listing;
    try {
      listing = await runShortCommand(this.name, this.command, ["models"], LIST_MODELS_TIMEOUT_MS, this.programEnv());
    } catch (error) {
      if (error instanceof AgentProgramUnavailable) {
        if (VERIFICATION_TEXT.test(error.reason)) throw new AgentProgramUnavailable(this.name, VERIFICATION_UNAVAILABLE_REASON);
        throw new AgentProgramUnavailable(this.name, removeLinkQueries(error.reason), error.kind);
      }
      throw error;
    }
    // Signed out, it prints "Error: Please sign in to view available models. ..." and exits with 1.
    if (listing.stderr.includes(SIGNED_OUT_TEXT)) throw new AgentProgramUnavailable(this.name, "not signed in: sign in to Antigravity to use it here", "not-signed-in");
    if (VERIFICATION_TEXT.test(listing.stderr) || VERIFICATION_TEXT.test(listing.stdout)) {
      throw new AgentProgramUnavailable(this.name, VERIFICATION_UNAVAILABLE_REASON);
    }
    if (listing.exitCode !== 0) {
      throw new AgentProgramUnavailable(this.name, `${commandLine} failed (exit code ${listing.exitCode}): ${oneLine(removeLinkQueries(listing.stderr))}`);
    }
    const models = new Map<string, AgentModel>();
    for (const row of listing.stdout.split("\n").filter((row) => row.trim() !== "")) {
      const [listedName, displayName, ...rest] = row.split("\t");
      if (displayName === undefined || rest.length > 0) throw new AgentProgramUnavailable(this.name, `the model list of ${commandLine} could not be read`);
      const match = EFFORT_SUFFIX.exec(listedName!)?.groups;
      if (match === undefined) {
        models.set(listedName!, { name: listedName!, displayName, efforts: [] });
        continue;
      }
      // The listed name ends in the effort level, as "Gemini 4 Neon (XHigh)".
      const model = models.get(match.model!) ?? { name: match.model!, displayName: displayName.replace(new RegExp(` \\(${match.effort}\\)$`, "i"), ""), efforts: [] };
      model.efforts.push(match.effort!);
      models.set(match.model!, model);
    }
    if (models.size === 0) throw new AgentProgramUnavailable(this.name, `${commandLine} listed no models`);
    for (const model of models.values()) model.efforts.sort((a, b) => EFFORT_LEVELS.indexOf(a) - EFFORT_LEVELS.indexOf(b));
    return [...models.values()];
  }

  /** Reads live quota groups via `agy usage --json` (zero LLM turns). */
  async readLimits(signal?: AbortSignal): Promise<ProviderLimitsReport> {
    const updatedAt = new Date().toISOString();
    let result;
    try {
      result = await runShortCommand(this.name, this.command, ["usage", "--json"], LIST_MODELS_TIMEOUT_MS, this.programEnv(), signal);
    } catch (error) {
      if (error instanceof AgentProgramUnavailable) {
        if (VERIFICATION_TEXT.test(error.reason)) throw new AgentProgramUnavailable(this.name, VERIFICATION_UNAVAILABLE_REASON);
        throw new AgentProgramUnavailable(this.name, removeLinkQueries(error.reason), error.kind);
      }
      throw error;
    }
    if (result.stderr.includes(SIGNED_OUT_TEXT) || result.stdout.includes(SIGNED_OUT_TEXT)) {
      return { name: this.name, status: "unavailable", unavailableReason: "Not signed in", buckets: [], updatedAt };
    }
    if (VERIFICATION_TEXT.test(result.stderr) || VERIFICATION_TEXT.test(result.stdout)) {
      return { name: this.name, status: "unavailable", unavailableReason: "Google account verification required", buckets: [], updatedAt };
    }
    if (result.exitCode !== 0) {
      throw new Error(`agy usage failed (exit code ${result.exitCode}): ${oneLine(removeLinkQueries(result.stderr))}`);
    }
    return parseAntigravityUsageOutput(result.stdout, updatedAt);
  }

  startRun(request: RunRequest, reportProgress: (message: string) => void): AgentRun {
    const prepareLaunch = (isSpare: boolean) => {
      // Antigravity names files by their real path.
      if (!existsSync(request.boardFolder)) throw new Error(`${this.name} was not started: the board folder does not exist.`);
      const boardFolder = realpathSync(request.boardFolder);
      // Checked before EVERY run, before deferred replacement spawns, and before pre-warming a spare.
      const forbidden = findWorkspaceCustomization(boardFolder);
      if (forbidden !== undefined) {
        void this.pool.retireBoardSpare(boardFolder);
        const forbiddenPath = path.join(boardFolder, forbidden);
        throw new Error(
          `${this.name} was not started: the board folder holds "${forbidden}" (${forbiddenPath}), from which ${this.name} would load settings that can run commands without the limits of a run. Remove it to run ${this.name}.`,
        );
      }
      let settings;
      try {
        settings = createAntigravitySettings(
          isSpare
            ? { ...request, boardFolder, extraWritableFolders: [], denyReadFolders: [] }
            : { ...request, boardFolder },
          { profileHome: this.profileHome },
        );
      } catch (error) {
        void this.pool.retireBoardSpare(boardFolder);
        throw error;
      }
      const env = this.programEnv();
      const modelArg = request.effort === undefined ? request.model : `${request.model}-${request.effort}`;
      const webAccess = request.webAccess !== false;
      const sessionKey = JSON.stringify({
        boardFolder,
        modelArg,
        webAccess,
        settings,
        profileHome: this.profileHome,
      });
      const args = [
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        // The effort level is part of the model's name, as `agy models` lists it.
        "--model", modelArg,
        // Shell commands run in the terminal sandbox, which also lets them run without asking. Anything that
        // would ask, such as a file write outside the folder, is denied, and print mode then ends the turn.
        "--sandbox",
        // A slash or a skill's name in the instruction stays text.
        "--disable-slash-commands",
        "--settings", JSON.stringify(settings),
      ];
      return { boardFolder, env, sessionKey, args };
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
          env: launch.env,
          stopGraceMs: this.stopGraceMs,
          idleTimeoutMs: this.idleTimeoutMs,
          // Redact stderr at session level so stderr arriving while idle, mid-turn, or during teardown never leaks link queries.
          redactStderr: removeLinkQueries,
          onIdleRemoved: () => this.pool.deleteSpareIfSame(launch.boardFolder, session),
          trackClose: this.pool.trackClose,
          armIdleTimer: isSpare,
        });
        return session;
      },
      buildTurnOptions: (onFinishedCleanly, onDone) => ({
        logFile: request.runLogFile,
        sendTurnInput: (proc, onError) => {
          proc.writeLine(formatUserMessage(request.instruction), onError);
        },
        redactOutput: createOutputFilter(),
        parseStderrLine,
        parseLine: createLineParser(
          initial.boardFolder,
          (request.extraWritableFolders ?? []).map((folder) => (existsSync(folder) ? realpathSync(folder) : folder)),
        ),
        onProgress: (message) => reportProgress(removeLinkQueries(message)),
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

/**
 * The message with which a run is told, in a turn of its own, that a step was refused and that it may write only
 * inside the board folder `boardFolder` and the folders `otherWritableFolders` that its instruction names.
 */
export function refusedStepReply(boardFolder: string, otherWritableFolders: readonly string[] = []): string {
  const places =
    otherWritableFolders.length === 0
      ? `only inside the board folder, ${boardFolder}, which is your working folder, so name every file you write by a path inside it`
      : `only inside the board folder, ${boardFolder}, which is your working folder, and inside ${otherWritableFolders.join(" and ")}, which your instruction names, so name every file you write by a path inside one of them`;
  return `That step was refused: it needed approval, which a run cannot give. A run may write ${places}. Go on with your task from where you stopped.`;
}

// agy usage reads HOME even when GEMINI_HOME is set. CLI 1.5 uses the shared OS
// keyring unless it detects a remote session, even with file storage requested.
function profileEnvironment(home: string) {
  return {
    HOME: home,
    GEMINI_HOME: path.join(home, ".gemini"),
    SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
    AGY_ACP_FORCE_FILE_STORAGE: "1",
  };
}

/**
 * Lets every web address through, for the agent's page reading and, through the same rule, for sandboxed shell
 * commands; opens the app's package cache folder for writing and the app's Pythons folder, uv program and PDF tools
 * read-only (Antigravity's sandbox denies reads in most of the home folder, including ~/Library/Application Support);
 * and denies writes to every place outside the working folder that the sandbox leaves writable by default, plus
 * the read-only Python, uv and PDF tools paths. The sandbox matches resolved paths, such as /private/tmp for /tmp.
 * Deny rules win over allow rules in Antigravity, so if the package cache folder (or its resolved path) overlaps
 * any denied root, the run is refused rather than dropping a deny rule. The permission mode is not set here:
 * setting `toolPermission` to "request-review" made every command ask, and "proceed-in-sandbox" made the working
 * folder read-only (Antigravity 1.5.15); the line parser refuses a run that does not start in the expected mode.
 */
export function createAntigravitySettings(
  request: Pick<
    RunRequest,
    "packageCacheFolder" | "pythonsFolder" | "uvPath" | "pdfToolsFolder" | "extraWritableFolders" | "webAccess" | "denyReadFolders"
  > & { boardFolder?: string },
  options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; home?: string; profileHome?: string } = {},
) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const homes = [...new Set([home, options.profileHome ?? home])];
  const packageCachePlaces = resolvePlaces([request.packageCacheFolder]);
  const extraWritablePlaces = resolvePlaces(request.extraWritableFolders ?? []);
  const allWritablePlaces = [...new Set([...packageCachePlaces, ...extraWritablePlaces])];
  const readOnlyPlaces = resolvePlaces([
    request.pythonsFolder,
    ...(request.uvPath.trim() !== "" ? [request.uvPath] : []),
    ...(request.pdfToolsFolder === undefined ? [] : [request.pdfToolsFolder]),
  ]);
  const appDataFolders = homes.map((folder) => path.join(folder, ".gemini", "antigravity-cli"));
  if (env.ANTIGRAVITY_APP_DATA_DIR) appDataFolders.push(env.ANTIGRAVITY_APP_DATA_DIR);
  const platformWritableByDefault =
    platform === "darwin"
      ? homes.flatMap((folder) => WRITABLE_BY_DEFAULT_IN_HOME_MACOS.map((name) => path.join(folder, name)))
      : [
          ...LINUX_CACHE_ENV_VARS.map((name) => env[name]).filter((value): value is string => value !== undefined && path.isAbsolute(value)),
          ...homes.flatMap((folder) => WRITABLE_BY_DEFAULT_IN_XDG_CONFIG.map((name) => path.join(folder, ".config", name))),
          ...(env.XDG_CONFIG_HOME !== undefined && path.isAbsolute(env.XDG_CONFIG_HOME)
            ? WRITABLE_BY_DEFAULT_IN_XDG_CONFIG.map((name) => path.join(env.XDG_CONFIG_HOME!, name))
            : []),
        ];
  const writableByDefault = [
    "/tmp",
    tmpdir(),
    path.join(home, ".gemini"),
    ...homes.flatMap((folder) => WRITABLE_BY_DEFAULT_IN_HOME_COMMON.map((name) => path.join(folder, name))),
    ...platformWritableByDefault,
    ...appDataFolders.flatMap((folder) => WRITABLE_BY_DEFAULT_IN_APP_DATA.map((name) => path.join(folder, name))),
  ];
  const denied = [...new Set([...resolvePlaces(writableByDefault), ...readOnlyPlaces])];
  const overlap = denied.find((place) => allWritablePlaces.some((cache) => isSameOrInside(cache, place) || isSameOrInside(place, cache)));
  if (overlap !== undefined) {
    throw new Error(
      `${ANTIGRAVITY_NAME} was not started: the package cache folder "${request.packageCacheFolder}" overlaps "${overlap}", which ${ANTIGRAVITY_NAME} keeps closed to writes. Keep the app's data folder outside temporary folders and system caches.`,
    );
  }
  const webAccess = request.webAccess !== false;
  const protectedReadPaths = [
    ...allWritablePlaces,
    ...readOnlyPlaces,
    ...(request.boardFolder !== undefined ? resolvePlaces([request.boardFolder]) : []),
    ...(options.profileHome !== undefined ? resolvePlaces([options.profileHome]) : []),
  ];
  const deniedReadPlaces = resolvePlaces([...(request.denyReadFolders ?? [])])
    .filter(
      (place) =>
        place !== "/" &&
        path.isAbsolute(place) &&
        !protectedReadPaths.some((protectedPath) => isSameOrInside(protectedPath, place)),
    )
    .sort();
  return {
    permissions: {
      allow: [
        ...(webAccess ? ["read_url(*)"] : []),
        ...allWritablePlaces.map((place) => `write_file(${place})`),
        ...extraWritablePlaces.map((place) => `read_file(${place})`),
        ...readOnlyPlaces.map((place) => `read_file(${place})`),
      ],
      deny: [
        ...(webAccess ? [] : ["read_url(*)", "execute_url(*)", "search_web", "search_web(*)"]),
        ...denied.map((place) => `write_file(${place})`),
        ...deniedReadPlaces.map((place) => `read_file(${place})`),
      ],
    },
  };
}

/** Each non-empty path with its resolved real path (or nearest existing ancestor's real path), without duplicates. */
function resolvePlaces(places: string[]): string[] {
  const out = new Set<string>();
  for (const raw of places) {
    const place = raw.trim();
    if (place === "") continue;
    out.add(place);
    if (existsSync(place)) {
      try {
        out.add(realpathSync(place));
      } catch {
        // Keep raw path when realpath fails.
      }
      continue;
    }
    if (!path.isAbsolute(place)) continue;
    let cursor = path.resolve(place);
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
        // Keep raw path when realpath fails.
      }
    }
  }
  return [...out];
}

/** Says whether `child` is the same path as `parent` or lies inside it. */
function isSameOrInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
}

/**
 * Leaves out the query and the fragment of every web address that starts with http: or https:, where a sign-in
 * link, such as the one with which Antigravity asks the user to verify the account, carries its token.
 */
export function removeLinkQueries(text: string): string {
  return text.replace(ADDRESS_WITH_QUERY, "$1?…");
}

/**
 * Prepares each output line of a run before it is kept in the run log or read. An agent response comes in
 * pieces, one per line, and a link can be split between two pieces: each piece is taken out of its line, and the
 * whole response is put, as `text`, into the line that ends the response. Then every web address loses its query
 * and fragment. A response whose end never comes, as in a stopped run, is not kept.
 */
function createOutputFilter(): (line: string) => string {
  const responseTexts = new Map<string, string>();
  return (line) => {
    const message = parseJson(line);
    const step: (StepUpdate & { text?: string }) | undefined = message?.step_update;
    if (step?.step_type !== "agent_response") return removeLinkQueries(line);
    const stepKey = `${step.conversation_id ?? ""}:${step.step_index}`;
    const existing = responseTexts.get(stepKey);
    const text = existing !== undefined ? existing + (step.text_delta ?? "") : (step.text_delta ?? step.text ?? "");
    delete message.step_update.text_delta;
    if (step.state === "DONE" || step.state === "ERROR" || step.state === "CANCELED") {
      message.step_update.text = text;
      responseTexts.delete(stepKey);
    } else {
      responseTexts.set(stepKey, text);
    }
    return removeLinkQueries(JSON.stringify(message));
  };
}

/** Antigravity's check of the account can end a run with a message on stderr alone. */
function parseStderrLine(line: string): OutputEvent[] {
  return VERIFICATION_TEXT.test(line) ? [{ kind: "end", outcome: "failed", reason: VERIFICATION_REASON }] : [];
}

/** One line of Antigravity's stream-json input: a user message, which starts a turn. */
function formatUserMessage(text: string): string {
  return JSON.stringify({ event: "user", message: { role: "user", content: text } });
}

/**
 * Turns Antigravity's stream-json lines into progress for the status line and the end of the run. Print mode ends a
 * turn at the first step that would need approval and denies it; the run is then told so in a turn of its own and goes
 * on in the same conversation, up to MAX_REFUSED_STEP_REPLIES times, and is cut short at the next refused step.
 */
function createLineParser(boardFolder: string, otherWritableFolders: readonly string[]): LineParser {
  let isModeConfirmed = false;
  const reportedToolSteps = new Set<string>();
  // What the last tool step that ended in an error did, with its tool name: it names the step at which a run is cut short when it matches a denied action.
  let lastFailedStep: { toolName: string; description: string } | undefined;
  // The step of this turn that Antigravity denied, as it needed approval.
  let deniedStep: { toolName: string; description: string } | undefined;
  // A result lists every action denied in the conversation so far: those of the earlier turns are not new.
  let earlierDeniedActionCount = 0;
  let replyCount = 0;
  return (line) => {
    const message = JSON.parse(line);
    switch (message.event) {
      case "init": {
        const mode = message.init.permission_mode;
        if (mode !== PERMISSION_MODE) {
          const reason = `${ANTIGRAVITY_NAME} reported the permission mode "${mode}", not "${PERMISSION_MODE}", in which it writes only inside the board folder without asking, so the run was refused. The mode may come from Antigravity's own settings or from an update of Antigravity.`;
          return [{ kind: "end", outcome: "refused", reason }];
        }
        isModeConfirmed = true;
        return [{ kind: "progress", message: `${ANTIGRAVITY_NAME} started with ${message.init.model}` }];
      }
      case "step_update":
        // Work reported before the init event that confirms the permission mode is work without a known write limit.
        if (!isModeConfirmed) {
          return [{ kind: "end", outcome: "refused", reason: `${ANTIGRAVITY_NAME} worked before it reported its permission mode, so the run was refused.` }];
        }
        if (message.step_update.step_type === "tool" && message.step_update.state === "ERROR") {
          const step: StepUpdate = message.step_update;
          const errorMessage = typeof step.tool_info?.error?.message === "string" ? step.tool_info.error.message : "";
          if (step.tool_name === "run_command" && UNSANDBOXED_COMMAND_DENIED.test(errorMessage)) {
            return [
              {
                kind: "end",
                outcome: "refused",
                reason: `${ANTIGRAVITY_NAME}'s terminal sandbox could not start, so its shell command was denied. On Ubuntu 24.04 with AppArmor user-namespace restrictions, add /etc/apparmor.d/agy granting userns to agy and load it with \`sudo apparmor_parser -r /etc/apparmor.d/agy\` (see README.md).`,
              },
            ];
          }
          const description = describeToolCall(step.tool_name!, step.tool_info?.parameters ?? {}, boardFolder)
            .replace(/^\w+/, (verb) => verb.toLowerCase())
            .replace(/^running: /, "running ");
          lastFailedStep = { toolName: step.tool_name!, description };
          if (DENIED_STEP.test(errorMessage)) deniedStep = lastFailedStep;
        }
        return describeStep(message.step_update, boardFolder, reportedToolSteps);
      case "result": {
        // An error at the start, such as the account check, keeps its own reason; work that ends without a known permission mode does not count.
        if (!isModeConfirmed && message.result.status === "SUCCESS") {
          return [{ kind: "end", outcome: "failed", reason: `${ANTIGRAVITY_NAME} did not report its permission mode, so the run does not count as finished.` }];
        }
        const result: Result = message.result;
        if (result.status !== "SUCCESS") return [describeFailure(result)];
        const newDeniedActions = (result.denied_actions ?? []).slice(earlierDeniedActionCount);
        earlierDeniedActionCount += newDeniedActions.length;
        const turnDeniedStep = deniedStep;
        deniedStep = undefined;
        if (turnDeniedStep === undefined && newDeniedActions.length === 0) return [{ kind: "end", outcome: "finished", reason: "" }];
        const isMatched =
          lastFailedStep !== undefined &&
          newDeniedActions.some((denied) => denied.action === lastFailedStep!.toolName || (lastFailedStep!.toolName === "run_command" && denied.action === "command"));
        const stepDescription = turnDeniedStep?.description ?? (isMatched ? lastFailedStep!.description : newDeniedActions.map((denied) => denied.display_name ?? denied.action).join("; "));
        if (replyCount < MAX_REFUSED_STEP_REPLIES) {
          replyCount++;
          return [
            { kind: "progress", message: `Refused: ${stepDescription}; the run goes on` },
            { kind: "reply", line: formatUserMessage(refusedStepReply(boardFolder, otherWritableFolders)) },
          ];
        }
        const reason = `${ANTIGRAVITY_NAME} ended the run at a step that needed your approval, which a run cannot give (${stepDescription}), after it was told ${MAX_REFUSED_STEP_REPLIES} times where a run may write.`;
        return [{ kind: "end", outcome: "cut short", reason }];
      }
      default:
        return [];
    }
  };
}

/** The end of a run whose result is not SUCCESS. */
function describeFailure(result: Result): OutputEvent {
  const fullError = typeof result.error === "string" ? result.error : JSON.stringify(result.error ?? "");
  if (VERIFICATION_TEXT.test(fullError)) return { kind: "end", outcome: "failed", reason: VERIFICATION_REASON };
  const error = oneLine(removeLinkQueries(typeof result.error === "string" ? result.error : JSON.stringify(result.error ?? ""))) || result.status;
  return { kind: "end", outcome: "failed", reason: `${ANTIGRAVITY_NAME} reported an error: ${error}` };
}

/** `step`: as the output filter left it, with the whole text of an agent response in the line that ends it. */
function describeStep(step: StepUpdate & { text?: string }, boardFolder: string, reportedToolSteps: Set<string>): OutputEvent[] {
  if (step.step_type === "agent_response") return step.state === "DONE" && step.text?.trim() ? [{ kind: "progress", message: oneLine(step.text) }] : [];
  const stepKey = `${step.conversation_id ?? ""}:${step.step_index}`;
  // A tool step is updated when it starts and again when it ends; it is reported once, as it starts.
  if (step.step_type !== "tool" || reportedToolSteps.has(stepKey)) return [];
  reportedToolSteps.add(stepKey);
  return [{ kind: "progress", message: describeToolCall(step.tool_name!, step.tool_info?.parameters ?? {}, boardFolder) }];
}

/** A file in the board folder is named from the board folder, and any other file by its full path. */
function describeToolCall(toolName: string, parameters: Record<string, unknown>, boardFolder: string): string {
  const relativePath = typeof parameters.Path === "string" ? path.relative(boardFolder, parameters.Path) : undefined;
  const filePath = relativePath === ".." || relativePath?.startsWith(".." + path.sep) ? (parameters.Path as string) : relativePath;
  if (toolName === "read_file" && filePath !== undefined) return `Reading ${filePath}`;
  if (toolName === "write_file" && filePath !== undefined) return `Writing ${filePath}`;
  if (toolName === "run_command") return `Running: ${oneLine(parameters.CommandLine)}`;
  if (toolName === "search_web") return "Searching the web";
  if (toolName === "invoke_subagent") {
    const detail = oneLine(parameters.Role ?? parameters.Prompt, 120);
    return detail !== "" ? `Running subagent: ${detail}` : "Running subagent";
  }
  return `${toolName}: ${oneLine(parameters)}`;
}
