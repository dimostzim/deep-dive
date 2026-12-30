// Shared API types between the local server and the desktop window.

import type { AgentModel, ModelChoice } from "../agent-programs/agent-program.ts";

export type Theme = "dark" | "light";

export interface Settings {
  theme: Theme;
  /** The choice made last in the picker; a new project starts with it when its agent program is available. */
  lastAgentProgramChoice?: AgentProgramChoice;
  /**
   * The command of an agent program, by its name, as an absolute path, for one that is not found on the PATH or
   * in the usual install folders, as {"Antigravity": "/Users/me/bin/agy"}; written only by the user, and read when the app starts.
   */
  agentProgramCommands?: Record<string, string>;
}

/** Whether an added external resource was downloaded as a PDF or saved as a Markdown web snapshot. */
export type DownloadedSourceKind = "pdf" | "web-snapshot";

/** The agent program, model and effort level that a project uses. */
export interface AgentProgramChoice {
  agentProgram: string;
  model: string;
  /** Absent exactly when the model offers no effort level. */
  effort?: string;
}

/** Copies only the fields of a choice, without an effort field when it has no effort level. */
export function copyAgentProgramChoice({ agentProgram, model, effort }: AgentProgramChoice): AgentProgramChoice {
  return effort === undefined ? { agentProgram, model } : { agentProgram, model, effort };
}

export function isAgentProgramChoice(value: unknown): value is AgentProgramChoice {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.agentProgram === "string" &&
    candidate.agentProgram !== "" &&
    typeof candidate.model === "string" &&
    candidate.model !== "" &&
    (candidate.effort === undefined || (typeof candidate.effort === "string" && candidate.effort !== ""))
  );
}

/** Setup action the picker can run for an unavailable agent program. */
export const AGENT_PROGRAM_SETUP_ACTIONS = ["install", "sign-in"] as const;
export type AgentProgramSetupAction = (typeof AGENT_PROGRAM_SETUP_ACTIONS)[number];

export type AgentProgramSetupPhase = "running" | "waiting-for-browser" | "waiting-for-code" | "verifying" | "succeeded" | "failed" | "cancelled";

export interface StartAgentProgramSetupRequest {
  action: AgentProgramSetupAction;
}

export interface SubmitAgentProgramSetupCodeRequest {
  code: string;
}

/** Progress or result of installing or signing in to one agent program from the picker; never holds a sign-in link or code. */
export interface AgentProgramSetupReport {
  operationId: string;
  agentProgram: string;
  action: AgentProgramSetupAction;
  phase: AgentProgramSetupPhase;
  message: string;
  /** Exact command the user can run by hand when install or sign-in fails; null otherwise. */
  manualCommand: string | null;
}

/** An agent program as the picker shows it. */
export interface AgentProgramReport {
  name: string;
  /** Why the agent program cannot be run now, such as "not installed: codex was not found"; null when it can. */
  unavailableReason: string | null;
  /** Setup action offered in the picker when the agent program is not installed or not signed in; null otherwise. */
  setupAction: AgentProgramSetupAction | null;
  /** Its models with their effort levels, from low to high; empty when it is unavailable. */
  models: AgentModel[];
  /**
   * Its model and effort level for a new project that starts with this agent program; the picker gives its
   * effort level to a chosen model that does not offer the current effort level.
   */
  defaultChoice: ModelChoice;
}

/** What the server reports about whether a newer GitHub Release is available for Deep Dive. */
export interface AppUpdateReport {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseUrl: string | null;
  checkedAt: string;
}

/** One remaining-quota window (for example 5h or 7d) reported by a provider CLI. */
export interface LimitBucketReport {
  id: string;
  label: string;
  /** Optional model-family subheading (for example "Gemini Models" or "Claude and GPT models"). */
  group?: string;
  /** Percentage of quota remaining (0–100), or null when the window is currently disabled. */
  remainingPercent: number | null;
  /** ISO-8601 timestamp when the window resets, or null when unavailable. */
  resetsAt: string | null;
  disabled?: boolean;
  detail?: string;
}

/** Remaining usage limits for one configured agent program; never carries emails, account IDs, or tokens. */
export interface ProviderLimitsReport {
  name: string;
  status: "ok" | "unavailable" | "error";
  plan?: string;
  statusNote?: string;
  unavailableReason?: string;
  buckets: LimitBucketReport[];
  updatedAt: string;
}

/** Combined live limits snapshot across all configured agent programs. */
export interface LimitsSnapshotReport {
  providers: ProviderLimitsReport[];
  updatedAt: string;
}
