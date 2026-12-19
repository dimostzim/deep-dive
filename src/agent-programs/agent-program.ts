// The one interface behind which every agent program is driven.

import type { ProviderLimitsReport } from "../shared/api.ts";
import type { MemoryFileKind } from "../shared/board-memory.ts";

export interface AgentModel {
  name: string;
  /** The name the agent program itself shows for the model. */
  displayName: string;
  efforts: string[];
}

/** A model and effort level that the agent program offers. */
export interface ModelChoice {
  model: string;
  /** Absent exactly when the model offers no effort level. */
  effort?: string;
}

export interface RunRequest {
  /** The agent program writes only inside this folder and the package cache folder. */
  boardFolder: string;
  instruction: string;
  model: string;
  /** Absent exactly when the model offers no effort level. */
  effort?: string;
  /** The file in the board folder that keeps what the agent program printed during the run. */
  runLogFile: string;
  /** The app's package cache folder, shared by all boards: the one folder outside the board folder that the agent program may write to. */
  packageCacheFolder: string;
  /** The app's Pythons folder, which the board's commands read and run from, and no run may write to. */
  pythonsFolder: string;
  /** The uv program that the board's uv command runs, read-only. */
  uvPath: string;
  /** The app's installed copy of the PDF tools it carries, which shell commands run and no run may write to; absent when the PATH provides them. */
  pdfToolsFolder?: string;
  /** Number of lines in interaction-log.jsonl when this run started, matching the run instruction's upper bound. */
  interactionLogLines?: number;
  /** Card ids currently being handled by parallel targeted runs when this general run started; the general run must leave them untouched. */
  activeTargetedCardIds?: string[];
  /**
   * Extra app-private folders (outside the board folder) that ONLY this run's OS sandbox may write to (e.g. memory
   * staging). A spare session pre-started after the run does not get them, so a run that gets them never takes a spare.
   */
  extraWritableFolders?: string[];
  /** Run-specific candidate file paths (inside `extraWritableFolders`) where an authorized memory writer submits rewrites. */
  memoryCandidatePaths?: Partial<Record<MemoryFileKind, string>>;
  /**
   * Whether built-in web search and web fetch tools are enabled for this run (default `true` when omitted).
   * Setting `false` disables built-in web tools while leaving local sandboxed tooling intact.
   */
  webAccess?: boolean;
}

export interface AgentRun {
  /** Resolves when the agent program has finished or was stopped, and rejects when it failed or cut the run short (RunCutShort). */
  done: Promise<void>;
  /**
   * Ends the run and resolves once the agent program has ended. It may be called more than once, also
   * after the run has ended, and rejects only when the agent program cannot be stopped, not because the run failed.
   */
  stop(): Promise<void>;
}

/** Why an agent program is unavailable when the picker can fix it directly. */
export type UnavailableKind = "not-installed" | "not-signed-in";

/** The agent program cannot be run now, such as when it is not installed or not signed in. */
export class AgentProgramUnavailable extends Error {
  /** Why, in a few words, as "not signed in: Not logged in". */
  readonly reason: string;
  /** Set when the picker can offer Install or Sign in for this failure. */
  readonly kind: UnavailableKind | undefined;

  constructor(agentProgram: string, reason: string, kind?: UnavailableKind) {
    super(`${agentProgram} is unavailable: ${reason}`);
    this.reason = reason;
    this.kind = kind;
  }
}

/** What an install or sign-in flow reports while it runs; never carries a sign-in link or pasted code. */
export interface SetupProgressUpdate {
  phase: "running" | "waiting-for-browser" | "waiting-for-code" | "verifying";
  message: string;
}

export interface SetupCallbacks {
  /** Opens a validated sign-in link in the user's default browser without logging or returning it to the picker. */
  openSignInLink(url: string): Promise<void>;
  onUpdate(update: SetupProgressUpdate): void;
}

export interface RunningSetup {
  /** Resolves when the install or sign-in process ends cleanly, or rejects with a plain redacted Error. */
  done: Promise<void>;
  /** Passes a pasted sign-in code or response to the running sign-in process. Rejects on invalid input without ending the flow. */
  submitCode?(code: string): Promise<void>;
  /** Stops the setup process, its process group and descendants, and removes any temporary files. */
  cancel(): Promise<void>;
}

/** Installs or signs in to an agent program using its own official installer and sign-in flow. */
export interface AgentProgramSetup {
  /** Present only when the agent program uses the maker's default command on PATH (not a custom settings.json command). */
  readonly manualInstallCommand?: string;
  readonly manualSignInCommand: string;
  /** Present only when the agent program uses the maker's default command on PATH (not a custom settings.json command). */
  startInstall?(callbacks: SetupCallbacks): RunningSetup;
  startSignIn(callbacks: SetupCallbacks): RunningSetup;
}

/** The agent program ended the run early without failing, such as at a step it could not do without the user's approval; what it wrote is kept. */
export class RunCutShort extends Error {}

export interface AgentProgram {
  name: string;
  /** Command configured for this agent program (bare name on PATH or absolute path), used for status cache fingerprinting. */
  readonly command?: string;
  /** The model and effort level of a board that has not chosen any. */
  defaultChoice: ModelChoice;
  /** Present when the picker can install or sign in to this agent program. */
  setup?: AgentProgramSetup;
  /** Lists the models and effort levels without starting a run; rejects with AgentProgramUnavailable when the agent program cannot be run. */
  listModels(): Promise<AgentModel[]>;
  /** Reads live remaining usage limits without running an LLM turn; returns status "unavailable" or "error" instead of throwing when possible. */
  readLimits?(signal?: AbortSignal): Promise<ProviderLimitsReport>;
  /**
   * Starts a run in the board folder (reusing a matching warm session when healthy); `reportProgress` receives
   * what the agent program says it is doing. Throws synchronously, and starts nothing, when pre-turn board
   * safety checks fail.
   */
  startRun(request: RunRequest, reportProgress: (message: string) => void): AgentRun;
  /** Retires any idle hot spare for this board and suppresses pending post-run pre-warms without interrupting an active run. */
  retireBoardSpare?(boardFolder: string): Promise<void>;
  /** Closes any hot-spare or active session held for this board folder within bounded time. */
  closeBoardSession?(boardFolder: string): Promise<void>;
  /** Closes all hot-spare and active sessions across all boards within bounded time. */
  close?(): Promise<void>;
}
