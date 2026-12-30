// Shared HTTP & SSE API contract for Deep Dive v2 projects (used by both src/v2/server-routes.ts and src/renderer/v2/).

import type { AgentProgramChoice } from "../shared/api.ts";
import type { DisplayClaimBucket } from "./claim-buckets.ts";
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
  EvidenceSourceKind,
  FetchedSourceRecord,
  InputFileKind,
  PersistedBriefing,
  PlannedTest,
  PlannedTestRole,
  ProjectDirectionBrief,
  ProjectGuidanceItem,
  ProjectQuestion,
  QuestionAnswerStaleReason,
  QuestionSuggestion,
  QuestionSuggestionKind,
  RecommendedSourceRecord,
  SearchAttemptRecord,
  SourceSamplingRecord,
} from "./types.ts";

export type {
  DirectionAnswer,
  DirectionBriefStatus,
  DirectionOption,
  DirectionQuestion,
  DirectionQuestionEffect,
  DisplayClaimBucket,
  EvidenceSourceKind,
  FetchedSourceRecord,
  InputFileKind,
  PersistedBriefing,
  PlannedTest,
  PlannedTestRole,
  ProjectDirectionBrief,
  ProjectQuestion,
  QuestionAnswerStaleReason,
  QuestionSuggestion,
  QuestionSuggestionKind,
  RecommendedSourceRecord,
  SearchAttemptRecord,
  SourceSamplingRecord,
};

export interface V2ProjectIdMismatch {
  folderId: string;
  storedId: string;
}

export interface V2ProjectSummary {
  id: string;
  title: string;
  question: string;
  claimCount: number;
  /** Live evidence-backed findings count (excluding untested hypotheses). */
  findingCount?: number;
  statusCounts: Record<ClaimPrimaryStatus, number>;
  /** Unified live-claim counts across all user-facing display buckets (each live claim counted once). */
  displayStatusCounts?: Record<DisplayClaimBucket, number>;
  /** Present when the project folder slug differs from project.json.id (e.g. a copied project folder). */
  idMismatch?: V2ProjectIdMismatch;
  pendingChangeCount: number;
  sourceCount: number;
  hasActiveRun: boolean;
  updatedAt: string;
  /** Present when the project folder could not be loaded cleanly on disk. */
  loadError?: string;
}

export interface V2SourceInfo {
  name: string;
  sizeBytes: number;
  kind: "pdf" | "csv" | "tsv" | "other";
  fileKind?: InputFileKind;
  sha256?: string;
  summary?: string;
  columns?: string[];
  origin?: "local" | "fetched";
  fetchedMeta?: FetchedSourceRecord;
  samplingRecord?: SourceSamplingRecord;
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
  /** Optional active question ID scoped to this run (used to suppress stale-answer flicker during active synthesis). */
  questionId?: string;
  /** True for non-blocking background runs (such as automatic post-run paper/data recommendations). */
  background?: boolean;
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
  questionId?: string;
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
  /** Unified live-claim counts across all user-facing display buckets (each live claim counted once). */
  displayStatusCounts?: Record<DisplayClaimBucket, number>;
  /** Present when the project folder slug differs from project.json.id (e.g. a copied project folder). */
  idMismatch?: V2ProjectIdMismatch;
  /** Scientist-confirmed sampling provenance records keyed by source path. */
  sourceSamplingRecords?: Record<string, SourceSamplingRecord>;
  lastBriefing?: BriefingDiff;
  persistedBriefing?: PersistedBriefing;
  undoAvailable?: boolean;
  guidance?: ProjectGuidanceItem[];
  lastError?: string;
  /** Non-fatal notice from the most recent completed run (e.g., partial worker failures or synthesis error). */
  lastRunNotice?: {
    id?: string;
    tone: "info" | "warning" | "error";
    text: string;
    detail?: string;
  };
  agentProgramChoice?: AgentProgramChoice;
  allowWebSearch?: boolean;
  overviewSummary?: string;
  suggestedQuestions?: string[];
  directionBrief?: ProjectDirectionBrief;
  answerSummary?: string;
  questions?: ProjectQuestion[];
  /** Question IDs whose stored answerSummary has drifted from their current linked Findings. */
  staleQuestionAnswerIds?: string[];
  questionSuggestion?: QuestionSuggestion;
  previousQuestion?: string;
  lastRunSummary?: string;
  recentSearchAttempts?: SearchAttemptRecord[];
  recommendedSources?: RecommendedSourceRecord[];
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
  /** Persists initial web search permission for this project (Home UI defaults this to true). */
  allowWebSearch?: boolean;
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
  plannedTests?: Array<{ id?: string; text: string; role?: PlannedTestRole }>;
  relatedClaimIds?: string[];
  questionId?: string;
}

export interface V2EditClaimRequest {
  text?: string;
  competingGroupId?: string | null;
  plannedTests?: Array<{ id?: string; text: string; role?: PlannedTestRole }> | null;
  relatedClaimIds?: string[] | null;
}

export interface V2AddQuestionRequest {
  text: string;
  startRun?: boolean;
  choice?: AgentProgramChoice;
}

export interface V2EditQuestionRequest {
  text: string;
}

export interface V2QuestionSuggestionRequest {
  action: "apply" | "add-and-run" | "dismiss" | "revert";
  /** Required on apply/add-and-run/dismiss when suggestion carries an id; rejects stale clicks with 409. */
  suggestionId?: string;
  /** Target question ID for apply/revert (defaults to Q1). */
  questionId?: string;
  choice?: AgentProgramChoice;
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
  /** Active question ID when running in a multi-question project (defaults to Q1). */
  questionId?: string;
  /** When true with claimId, runs ONLY the planner turn to populate editable plannedTests without executing checks. */
  planOnly?: boolean;
  /** When true with claimId, executes the claim's saved plannedTests directly; when false, always runs the typed prompt instead of saved plannedTests. */
  runPlannedTests?: boolean;
  /** Explicit per-prompt web search setting from the bottom composer's Web toggle. */
  allowWebSearch?: boolean;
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
  /** Optional primary/target check ID audited by this stress-test. */
  targetCheckId?: string;
  /** Optional older failed/stale check ID superseded by this retry. */
  supersedesCheckId?: string;
  /** Explicit scientist authorization allowing a failing negative-control check to refute the claim. */
  refutesClaimOnFailure?: boolean;
  /** Optional active question ID scoping mode === "agent" runs. */
  questionId?: string;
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
  questionId?: string;
  kind?: "papers" | "data" | "any";
  choice?: AgentProgramChoice;
  /** When true, only discovers & persists Online recommendations without auto-downloading files. */
  recommendOnly?: boolean;
}

export interface V2TestAllRequest {
  claimIds?: string[];
  questionId?: string;
  choice?: AgentProgramChoice;
}

export interface V2AddRecommendationRequest {
  analyze?: boolean;
  questionId?: string;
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

export interface V2UpsertSourceSamplingRecordRequest {
  /** Expected SHA-256 hash of the source file being confirmed; server verifies against disk. */
  sourceHash?: string;
  sampledPopulation: string;
  sampleIdSystem: string;
  /** Confirmed column name containing participant/sample IDs in this file version (for tabular data). */
  sampleIdColumn?: string;
  cohortId: string;
}

export interface V2UpsertSourceSamplingRecordResponse {
  record: SourceSamplingRecord;
  state: V2ProjectStateResponse;
  warnings?: string[];
  idRefreshWarning?: string;
}

export interface V2RestoreClaimRequest {
  note?: string;
}

export interface V2ConfirmClaimWordingRequest {
  /** Optional expected wording basis hash to reject stale confirmations with 409. */
  expectedBasis?: string;
}

export interface V2RefreshQuestionAnswerRequest {
  choice?: AgentProgramChoice;
}

export interface V2ProgressSseEvent {
  runId?: string;
  revision: number;
  activeRuns: V2ActiveRunReport[];
}
