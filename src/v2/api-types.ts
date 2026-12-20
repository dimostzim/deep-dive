// Shared HTTP & SSE API contract for Deep Dive v2 projects (used by both src/v2/server-routes.ts and src/renderer/v2/).

import type { AgentProgramChoice } from "../shared/api.ts";
import type {
  BriefingDiff,
  Check,
  CheckResultPayload,
  CheckRole,
  ClaimPrimaryStatus,
  DirectionAnswer,
  DirectionBriefStatus,
  DirectionOption,
  DirectionQuestion,
  DirectionQuestionEffect,
  EvaluatedProject,
  FetchedSourceRecord,
  PersistedBriefing,
  ProjectDirectionBrief,
  ProjectGuidanceItem,
  SearchAttemptRecord,
} from "./types.ts";

export type {
  DirectionAnswer,
  DirectionBriefStatus,
  DirectionOption,
  DirectionQuestion,
  DirectionQuestionEffect,
  FetchedSourceRecord,
  PersistedBriefing,
  ProjectDirectionBrief,
  SearchAttemptRecord,
};

export interface V2ProjectSummary {
  id: string;
  title: string;
  question: string;
  claimCount: number;
  statusCounts: Record<ClaimPrimaryStatus, number>;
  pendingChangeCount: number;
  sourceCount: number;
  hasActiveRun: boolean;
  updatedAt: string;
}

export interface V2SourceInfo {
  name: string;
  sizeBytes: number;
  kind: "pdf" | "csv" | "tsv" | "other";
  sha256?: string;
  summary?: string;
  columns?: string[];
  origin?: "local" | "fetched";
  fetchedMeta?: FetchedSourceRecord;
}

export interface V2FigureItem {
  checkId: string;
  checkTitle: string;
  kind: "data" | "passage";
  claimIds: string[];
  sourceFiles: string[];
  figureUrl?: string;
  caption?: string;
  page?: number;
}

export type V2RunKind = "direction" | "orchestrate" | "intake" | "ask" | "break-it" | "literature" | "rivals" | "search";

export type V2WorkerStatus = "queued" | "running" | "done" | "failed" | "stopped";

export interface V2WorkerProgressItem {
  id: string;
  title: string;
  status: V2WorkerStatus;
  progress?: string;
  findingsAdded?: number;
  checksAdded?: number;
  error?: string;
}

export interface V2ActiveRunReport {
  id: string;
  kind: V2RunKind;
  label: string;
  agentProgram: string;
  model: string;
  claimId?: string;
  startedAt: string;
  progress: string;
  workers?: V2WorkerProgressItem[];
}

export type V2AutopilotScope = "all" | "break-it" | "literature" | `claim:${string}`;
export type V2AutopilotStopWhen = "separated" | "data-insufficient" | "budget";

export interface V2AutopilotConfig {
  scope: V2AutopilotScope;
  maxDurationMs: number;
  maxRuns: number;
  stopWhen: V2AutopilotStopWhen;
  mode?: "guided" | "full-auto";
  choice?: AgentProgramChoice;
  crossProviderBreakIt?: boolean;
  allowWebSearch?: boolean;
}

export interface V2AutopilotStatus {
  isRunning: boolean;
  runId?: string;
  scope?: V2AutopilotScope;
  mode?: "guided" | "full-auto";
  startedAt?: string;
  deadlineAt?: string;
  runsCompleted: number;
  maxRuns: number;
  currentStep?: string;
  stopReason?: string;
  lastBriefing?: BriefingDiff;
}

export interface V2ProjectStateResponse {
  revision: number;
  evaluated: EvaluatedProject;
  draftMarkdown: string;
  sources: V2SourceInfo[];
  figures: V2FigureItem[];
  activeRuns: V2ActiveRunReport[];
  autopilot: V2AutopilotStatus;
  lastBriefing?: BriefingDiff;
  persistedBriefing?: PersistedBriefing;
  undoAvailable?: boolean;
  guidance?: ProjectGuidanceItem[];
  lastError?: string;
  agentProgramChoice?: AgentProgramChoice;
  allowWebSearch?: boolean;
  overviewSummary?: string;
  suggestedQuestions?: string[];
  directionBrief?: ProjectDirectionBrief;
  answerSummary?: string;
  lastRunSummary?: string;
  recentSearchAttempts?: SearchAttemptRecord[];
}

export interface V2CreateProjectRequest {
  title: string;
  question?: string;
  scopeNotes?: string;
  sourcePaths?: string[];
  choice?: AgentProgramChoice;
  /** If true (default when sources are provided), automatically starts the initial direction grill / intake flow. */
  startIntake?: boolean;
  /** If true, bypasses the file-grounded direction grill and launches direct intake immediately. */
  skipDirectionGrill?: boolean;
}

export interface V2UpdateMetaRequest {
  title?: string;
  question?: string;
  scopeNotes?: string;
  requireBreakItForReplication?: boolean;
  choice?: AgentProgramChoice;
}

export interface V2AddClaimRequest {
  text: string;
  competingGroupId?: string;
}

export interface V2EditClaimRequest {
  text: string;
  competingGroupId?: string | null;
}

export interface V2UpdateParamsRequest {
  paramsPatch: Record<string, unknown>;
}

export interface V2UpdateParamsResponse {
  state: V2ProjectStateResponse;
  diff: BriefingDiff;
  check: Check;
}

export interface V2CheckDetailResponse {
  check: Check;
  script?: string;
  params?: Record<string, unknown>;
  result?: CheckResultPayload;
  figureUrl?: string;
}

export interface V2AskRequest {
  prompt: string;
  claimId?: string;
  kind?: "ask" | "literature";
  choice?: AgentProgramChoice;
  saveAsFocus?: boolean;
  isHypothesis?: boolean;
}

export type V2DeterministicBreakItKind =
  | "leave-one-group-out"
  | "cutoff-sweep"
  | "duplicate-rows"
  | "label-permutation"
  | "negative-control"
  | "subgroup-reversal";

export interface V2BreakItRequest {
  mode: "agent" | "deterministic";
  /** Required when mode === "deterministic". */
  deterministicKind?: V2DeterministicBreakItKind;
  /** Source CSV filename (relative to sources/) when mode === "deterministic". */
  sourceFile?: string;
  /** Parameters for deterministic Break-It check. */
  params?: Record<string, unknown>;
  /** Optional model override for mode === "agent"; defaults to cross-provider selection. */
  choice?: AgentProgramChoice;
}

export interface V2OpenSourceRequest {
  sourceFile: string;
  page: number;
}

export interface V2ExportRequest {
  destinationFolder: string;
  tolerance?: number;
}

export interface V2ExportReferenceSource {
  relPath: string;
  title: string;
  finalUrl: string;
  sha256: string;
  doi?: string;
  retrievedAt: string;
}

export interface V2ExportResponse {
  exportFolder: string;
  runAllPath: string;
  exportedSources: string[];
  exportedChecks: string[];
  skippedChecks?: Array<{ checkId: string; reason: string }>;
  warnings?: string[];
  referenceSources?: V2ExportReferenceSource[];
}

export interface V2EvidenceActionRequest {
  checkId: string;
  role?: CheckRole;
}

export interface V2RejectChangeRequest {
  reason?: string;
}

export interface V2GuidanceRequest {
  text: string;
  claimId?: string;
}

export interface V2QuickConfoundRequest {
  column: string;
}

export interface V2UndoFullAutoResponse {
  state: V2ProjectStateResponse;
  restoredChecksRemoved: string[];
  restoredFetchedFilesRemoved?: string[];
}

export interface V2PinClaimRequest {
  claimId: string;
  pinned: boolean;
}

export interface V2DismissClaimRequest {
  reason?: string;
}

export interface V2SelectQuestionRequest {
  question: string;
  startRun?: boolean;
  choice?: AgentProgramChoice;
}

export interface V2SearchRequest {
  query?: string;
  claimId?: string;
  kind?: "papers" | "data" | "any";
  choice?: AgentProgramChoice;
}

export interface V2RemoveSourceRequest {
  sourceName: string;
}

export interface V2SearchSettingsRequest {
  allowWebSearch: boolean;
}

export interface V2ReadNewSourcesRequest {
  sourceNames: string[];
  choice?: AgentProgramChoice;
}

export interface V2StartDirectionRequest {
  choice?: AgentProgramChoice;
}

export interface V2ResolveDirectionRequest {
  action: "apply" | "skip";
  answers?: Record<string, DirectionAnswer>;
  allowWebSearch?: boolean;
  choice?: AgentProgramChoice;
}
