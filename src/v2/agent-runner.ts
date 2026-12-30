// Live LLM Agent Runner (intake, ask, literature, cross-provider Break-It),
// safe staging protocol, deterministic proposal ingestion, deterministic Break-It,
// and quick source inspection for Deep Dive v2.

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { constants, createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { RunCutShort, type AgentProgram, type AgentRun, type RunRequest } from "../agent-programs/agent-program.ts";
import { registerVerifiedRunLog } from "../agent-programs/warm-session.ts";
import type { AgentProgramChoice } from "../shared/api.ts";
import { parseHttpUrl } from "../shared/url.ts";
import {
  createAskPrompt,
  createBreakItPlanPrompt,
  createBreakItPrompt,
  createDirectionPrompt,
  createHypothesisPrompt,
  createIntakePrompt,
  createOrchestratorPlanPrompt,
  createPapersComparisonPrompt,
  createReadNewSourcesPrompt,
  createRivalsPrompt,
  createSearchAnalysisPrompt,
  createSearchDiscoveryPrompt,
  createTaskOrchestratorPlanPrompt,
  createWaveSynthesisPrompt,
  createWorkerTaskPrompt,
  extractRejectedChangeNotes,
  scrubFocusNotesForWebSearch,
  scrubQuestionForWebSearch,
  scrubTextForWebSearch,
  selectAdversarialProvider,
  summarizeTargetClaimEvidence,
  type PdfPreviewSummary,
  type PromptExistingFindingSummary,
  type PromptQuestionSummary,
  type PromptReusableCheckSummary,
  type SearchDiscoveryBrief,
  type SearchDownloadedSourceInfo,
} from "./agent-prompts.ts";
import type {
  V2ActiveRunReport,
  V2BreakItRequest,
  V2DeterministicBreakItKind,
  V2RunKind,
  V2SourceInfo,
  V2WorkerProgressItem,
} from "./api-types.ts";
import {
  buildCutoffSweepParams,
  buildDuplicateRowsParams,
  buildLabelPermutationParams,
  buildLeaveOneGroupOutParams,
  buildNegativeControlParams,
  buildSubgroupReversalParams,
  createBreakItScript,
  type BreakItCheckType,
  type CutoffSweepParams,
  type DuplicateRowsParams,
  type LabelPermutationParams,
  type LeaveOneGroupOutParams,
  type NegativeControlParams,
  type SubgroupReversalParams,
} from "./break-it.ts";
import { planDeterministicBreakIts } from "./break-it-plan.ts";
import {
  CheckAbortedError,
  DEFAULT_AGENT_CHECK_TIMEOUT_MS,
  DEFAULT_DETERMINISTIC_CHECK_TIMEOUT_MS,
  deriveRequiredFactorColumnsFromDesign,
  findTargetDesignMismatches,
  PLOT_STYLE_FILE,
  publishStagedOutputDir,
  sharesVerifiedMeasuredFileWithTarget,
} from "./check-runner.ts";
import {
  countCsvDataRowsStreaming,
  isTabularSourceFile,
  MAX_CSV_PROFILE_FULL_BYTES,
  profileCsvBuffer,
  profileCsvFile,
  profileCsvFileStreaming,
  readCsvHeaderStreaming,
  validateCheckDesignAgainstCsv,
  type CsvProfile,
} from "./csv-profile.ts";
import {
  extractVerifiedMeasuredFileHashes,
  normalizeMeasuredInputPath,
  renderDraftMarkdown,
  sanitizeProgressMessage,
} from "./draft-renderer.ts";
import {
  computeSupersededCheckIdsForClaim,
  computeTargetCheckRunHash,
  effectiveVerdict,
  evaluateProject,
  predictionsOverlap,
} from "./evaluator.ts";
import { formatTextWithLiveValues, parseValueRefs, resolveClaimText } from "./live-values.ts";
import {
  isRateLimitError,
  MAX_CONCURRENT_WORKERS,
  parseOrchestratorPlan,
  runWithConcurrency,
  type V2WorkstreamSpec,
} from "./orchestrator.ts";
import {
  executeSandboxedStagedDataCheck,
  type RunSandboxedDataCheckOptions,
  type V2SandboxMode,
} from "./sandbox-runner.ts";
import {
  markRecommendedSourceUnfetchable,
  normalizeDoi,
  normalizeSourceUrl,
  readSearchState,
  recordSearchAttempt,
  removeRecommendedSource,
  upsertRecommendedSources,
} from "./search-log.ts";
import { describeV2PythonRuntime, ensureV2CheckRunsRoot, hasExtraEnvPackages } from "./python-env.ts";
import {
  downloadAndStageFetchedSource,
  FETCHED_SOURCES_SUBDIR,
  filterRecommendationsAgainstLocalSources,
  MAX_FETCH_PAPERS_PER_RUN,
  MAX_FETCH_SESSION_BYTES,
  MAX_FETCH_SOURCES_PER_PROJECT,
  MAX_FETCH_TABLES_PER_RUN,
  promoteFetchedSourceToProject,
  type DownloadAndStageOptions,
  type FetchCandidate,
  type FetchSessionBudget,
} from "./source-fetch.ts";
import {
  assertSafeRelativePath,
  assertValidId,
  computeQuestionAnswerBasis,
  DEFAULT_QUESTION_ID,
  extractCsvDataUnit,
  extractMultiFileTabularDataUnit,
  getClaimQuestionIds,
  getNormalizedProjectQuestions,
  hashSourceFile,
  isCorruptCheckPlaceholder,
  isValidId,
  normalizeQuestionSuggestionKey,
  ProjectNotFoundError,
  readCheckParams,
  readOnDiskCheckHashes,
  readProject,
  resolveSafeProjectPath,
  ROW_FINGERPRINT_CAP,
  sanitizePlannedTests,
  sha256File,
  sha256Text,
  syncPrimaryQuestionMirrors,
  updateProjectMeta,
  validateCheck,
  validateCheckEnvironmentSpec,
  validateMetricPrediction,
  withProjectLock,
  writeCheckFiles,
  writeProject,
  writeProjectFileNoSymlinkAtomic,
} from "./store.ts";
import {
  classifyInputFileFromPath,
  sniffTabularDelimiter,
  type TabularDelimiter,
} from "./tabular-format.ts";
import {
  appendAgentCheck,
  computeBriefingDiff,
  getMigratedLiveRefCheckIds,
  isRecoveryChangeForClaim,
  isReviewableEvidenceRemoval,
  proposeChange,
  type AppendCheckLink,
  type ProposeChangeInput,
} from "./tracked-changes.ts";
import type {
  ActorKind,
  AuthorStamp,
  BriefingDiff,
  EvaluatedClaim,
  Check,
  CheckDesign,
  CheckDesignClaimAssertion,
  CheckDesignComparison,
  CheckDesignEstimand,
  CheckDesignLowOperator,
  CheckEnvironmentSpec,
  CheckFreshness,
  CheckKind,
  CheckRole,
  CheckSupersedesMeta,
  CheckVerdict,
  Claim,
  ClaimEvidenceLink,
  ClaimRelevanceRole,
  DataUnit,
  DataUnitKind,
  DirectionOption,
  DirectionQuestion,
  DirectionQuestionEffect,
  DraftProject,
  EvaluatedProject,
  EvidenceDirection,
  EvidenceSourceKind,
  FetchedSourceRecord,
  InputFileKind,
  MetricPrediction,
  PlannedTest,
  PlannedTestRole,
  ProjectDirectionBrief,
  ProjectQuestion,
  QuestionAnswerStaleReason,
  QuestionSuggestion,
  QuestionSuggestionKind,
  RecommendedSourceRecord,
  SourceSamplingRecord,
  TrackedChangeKind,
} from "./types.ts";

const WORK_RUNS_REL_DIR = "work/v2-runs";
const SCRIPTS_SUBDIR = "scripts";
const PROPOSAL_FILE = "proposal.json";
const SEARCH_BRIEF_FILE = "search-brief.json";
const RUN_LOG_FILE = "run.log";
const SOURCES_DIR = "sources";
const CHECKS_DIR = "checks";
const CLAIMS_FILE = "claims.json";
const DRAFT_MD_FILE = "DRAFT.md";
const CLOSE_STOP_TIMEOUT_MS = 10_000;
const PDF_VERIFY_TIMEOUT_MS = 10_000;
const PDF_PREVIEW_MAX_PAGES = 3;
const PDF_PREVIEW_MAX_CHARS = 4_000;
const PDF_PREVIEW_TIMEOUT_MS = 5_000;
const MAX_PDF_PREVIEW_CACHE_ENTRIES = 200;
const MIN_NEEDS_DATA_LENGTH = 10;
const MAX_NEEDS_DATA_LENGTH = 300;
const MAX_SUGGESTED_QUESTIONS = 3;
const MAX_DIRECTION_QUESTIONS = 3;
const MIN_DIRECTION_OPTIONS = 2;
const MAX_DIRECTION_OPTIONS = 4;
const MAX_DIRECTION_PROMPT_LENGTH = 120;
const MAX_DIRECTION_OPTION_LABEL_LENGTH = 80;
const execFileAsync = promisify(execFile);

const VALID_DIRECTION_EFFECTS: ReadonlySet<string> = new Set<DirectionQuestionEffect>(["sets-question", "focus"]);

const VALID_CHECK_KINDS: ReadonlySet<string> = new Set<CheckKind>(["data", "passage"]);
const VALID_CHECK_ROLES: ReadonlySet<string> = new Set<CheckRole>(["primary", "replication", "control", "break-it", "context"]);
const VALID_DIRECTIONS: ReadonlySet<string> = new Set<EvidenceDirection>(["same", "opposite"]);
const VALID_UNIT_KINDS: ReadonlySet<string> = new Set<DataUnitKind>(["global", "local"]);
const VALID_EVIDENCE_SOURCE_KINDS: ReadonlySet<string> = new Set<EvidenceSourceKind>([
  "measured",
  "simulation",
  "published-values",
]);
const VALID_DESIGN_ESTIMANDS: ReadonlySet<string> = new Set<CheckDesignEstimand>([
  "mean-difference",
  "adjusted",
  "equivalence",
  "non-parametric",
]);
const VALID_DESIGN_CLAIM_ASSERTIONS: ReadonlySet<string> = new Set<CheckDesignClaimAssertion>([
  "effect",
  "no-difference",
  "equivalence",
]);
const VALID_DESIGN_LOW_OPERATORS: ReadonlySet<string> = new Set<CheckDesignLowOperator>(["lt", "le"]);
const VALID_RELEVANCE_ROLES: ReadonlySet<string> = new Set<ClaimRelevanceRole>([
  "direct",
  "limitation",
  "alternative",
  "background",
]);
const VALID_PROPOSED_VERDICTS: ReadonlySet<string> = new Set<Exclude<CheckVerdict, "stale" | "failed">>([
  "supports",
  "contradicts",
  "fragile",
  "inconclusive",
]);
const VALID_CHANGE_KINDS: ReadonlySet<string> = new Set<TrackedChangeKind>([
  "add-claim",
  "reword-claim",
  "retire-claim",
  "remove-evidence",
  "reclassify-evidence",
]);
const VALID_DETERMINISTIC_BREAK_IT_KINDS: ReadonlySet<string> = new Set<BreakItCheckType>([
  "leave-one-group-out",
  "cutoff-sweep",
  "duplicate-rows",
  "label-permutation",
  "negative-control",
  "subgroup-reversal",
]);

export interface V2ResolvedPythonEnv {
  pythonPath: string;
  envLockHash?: string;
  mplCacheDir?: string;
  resolvedPackages?: string[];
  resolvedLockPath?: string;
  condaEnvPath?: string;
}

export type V2PythonEnvResolver = (
  signal?: AbortSignal,
  envSpec?: CheckEnvironmentSpec,
  extraOptions?: { pinnedRequirementsPath?: string },
) => Promise<V2ResolvedPythonEnv>;

export interface ProposalItemError {
  itemRef: string;
  error: string;
}

export interface ProposedPassageCheckInput {
  sourceFile: string;
  page: number;
  figureOrTable?: string;
  quote: string;
}

export interface ProposedCheckTargetLink {
  claimId: string;
  direction?: EvidenceDirection;
  role?: CheckRole;
  predicts?: MetricPrediction;
}

export interface ProposedCheckInput {
  id: string;
  kind: CheckKind;
  title: string;
  role: CheckRole;
  targetClaimIds?: string[];
  targetLinks?: ProposedCheckTargetLink[];
  direction?: EvidenceDirection;
  declaredInputs?: string[];
  unitColumn?: string;
  unitKind?: DataUnitKind;
  studyId?: string;
  cohortIds?: string[];
  derivedFromHashes?: string[];
  scriptFile?: string;
  params?: Record<string, unknown>;
  design?: CheckDesign;
  environment?: CheckEnvironmentSpec;
  passage?: ProposedPassageCheckInput;
  verdict?: Exclude<CheckVerdict, "stale" | "failed">;
  summary?: string;
  refutesClaimOnFailure?: boolean;
  supersedesCheckId?: string;
}

export interface ProposedChangeEntry {
  id?: string;
  kind: TrackedChangeKind;
  claimId: string;
  proposedText?: string;
  proposedEvidence?: ClaimEvidenceLink[];
  proposedCompetingGroupId?: string;
  proposedRefinedFrom?: string;
  proposedExplainsClaimId?: string;
  proposedRelatedClaimIds?: string[];
  proposedMechanismColumn?: string;
  proposedNeedsData?: string;
  proposedRelevanceRole?: ClaimRelevanceRole;
  proposedRelevanceNote?: string;
  targetCheckId?: string;
  proposedRole?: CheckRole;
  reason: string;
}

export interface AgentProposalDocument {
  overviewSummary?: string;
  suggestedQuestions?: string[];
  answerSummary?: string;
  checks?: ProposedCheckInput[];
  changes?: ProposedChangeEntry[];
}

export interface StagedFetchedSourceEntry {
  stagedPath: string;
  record: FetchedSourceRecord;
}

/**
 * Synchronized shared execution budget across concurrent parallel workers so
 * `maxCheckExecutions` cannot be multiplied across parallel ingestions.
 */
export class SharedCheckBudget {
  private remaining: number | undefined;

  constructor(maxCheckExecutions?: number) {
    this.remaining = maxCheckExecutions;
  }

  tryReserve(): boolean {
    if (this.remaining === undefined) return true;
    if (this.remaining <= 0) return false;
    this.remaining -= 1;
    return true;
  }

  getRemaining(): number | undefined {
    return this.remaining;
  }
}

export interface IngestAgentProposalOptions {
  /** Override staging directory (used when agent runs inside an isolated disposable workspace outside projectDir). */
  stagingDir?: string;
  /** Override root directory containing `sources/` during validation and check execution (used by Search Turn B before promotion). */
  sourcesRootDir?: string;
  /** Staged fetched sources keyed by relPath (e.g. `fetched/paper.pdf`) eligible for keep-only-if-used promotion. */
  stagedFetchedSources?: ReadonlyMap<string, StagedFetchedSourceEntry>;
  pythonCommand?: string;
  resolvePythonEnv?: V2PythonEnvResolver;
  requireFigure?: boolean;
  timeoutMs?: number;
  sandboxMode?: V2SandboxMode;
  pythonsFolder?: string;
  uvPath?: string;
  platform?: NodeJS.Platform;
  bwrapPath?: string | null;
  homeDir?: string;
  pdfToolsFolder?: string;
  nowIso?: string;
  signal?: AbortSignal;
  deadlineMs?: number;
  /** When provided, rejects any proposed check link or tracked change targeting a claim outside this set. */
  authorizedClaimIds?: ReadonlySet<string>;
  /** When provided, restricts links/edits on EXISTING claims to this set while still permitting new `add-claim` proposals. */
  allowedExistingClaimIds?: ReadonlySet<string>;
  /** Hard cap on how many proposed data checks may execute during this ingestion. */
  maxCheckExecutions?: number;
  /** Shared atomic check-execution budget across concurrent parallel workers. */
  sharedCheckBudget?: SharedCheckBudget;
  /** Permits Python data checks on papers-only projects or over fetched PDFs when published-value comparison is explicitly requested. */
  allowPublishedValueDataChecks?: boolean;
  /** Project question captured when the run launched; skips persisting a stale answerSummary if project.question changed concurrently. */
  expectedQuestion?: string;
  /** Active question ID when running in a multi-question project (defaults to Q1). */
  questionId?: string;
  /** When true (used by parallel wave workers), suppresses persisting individual worker answerSummary before Stage 3 synthesis. */
  suppressAnswerSummary?: boolean;
}

export interface IngestAgentProposalResult {
  before: EvaluatedProject;
  after: EvaluatedProject;
  diff: BriefingDiff;
  addedCheckIds: string[];
  addedChangeIds: string[];
  executedCheckCount: number;
  rejectedItems: ProposalItemError[];
  /** Local passage check IDs that failed verbatim verification and were downgraded to inconclusive. */
  unverifiedPassageCheckIds?: string[];
  overviewSummary?: string;
  suggestedQuestions?: string[];
  answerSummary?: string;
  keptFetchedFiles?: string[];
}

export class DeterministicBreakItConflictError extends Error {
  readonly code: "target-design-mismatch" | "target-check-changed";

  constructor(code: "target-design-mismatch" | "target-check-changed", message: string) {
    super(message);
    this.name = "DeterministicBreakItConflictError";
    this.code = code;
  }
}

export interface DeterministicBreakItOptions extends RunSandboxedDataCheckOptions {
  resolvePythonEnv?: V2PythonEnvResolver;
  actor?: ActorKind;
  nowIso?: string;
  /** Target check run hash captured during planning; execution fails with 409 conflict if target changed. */
  expectedTargetRunHash?: string;
  /** True for scientist-initiated Quick Confound checks where the scientist explicitly picked a stratification column. */
  allowCustomGroupColumn?: boolean;
}

export interface DeterministicBreakItResult {
  before: EvaluatedProject;
  after: EvaluatedProject;
  diff: BriefingDiff;
  check: Check;
}

export interface V2AgentRunnerOptions {
  agentPrograms: readonly AgentProgram[];
  packageCacheFolder: string;
  pythonsFolder: string;
  uvPath: string;
  pdfToolsFolder?: string;
  pythonCommand?: string;
  resolvePythonEnv?: V2PythonEnvResolver;
  requireFigure?: boolean;
  sandboxMode?: V2SandboxMode;
  /** Parent folder for disposable agent workspaces (must sit outside os.tmpdir() for Antigravity). */
  scratchRootFolder?: string;
  /** Optional canonical boards/projects root denied to `webAccess: true` discovery runs. */
  boardsFolder?: string;
}

export interface RunAnswerRefreshSynthesisOptions {
  questionId?: string;
  choice?: AgentProgramChoice;
  signal?: AbortSignal;
  deadlineMs?: number;
}

export interface RunAnswerRefreshSynthesisResult {
  questionId: string;
  answerSummary?: string;
  answerBasis?: string;
  clearedStaleReason: boolean;
  synthesisError?: string;
  stopped: boolean;
}

export interface V2RunControlOptions {
  signal?: AbortSignal;
  deadlineMs?: number;
  authorizedClaimIds?: ReadonlySet<string>;
  allowedExistingClaimIds?: ReadonlySet<string>;
  maxCheckExecutions?: number;
}

export interface V2SearchRunSummary {
  query: string;
  targetClaimId?: string;
  kind: "papers" | "data" | "any";
  attemptedCount: number;
  downloadedCount: number;
  bytesDownloaded: number;
  keptFetchedFiles: string[];
  discardedFetchedFiles: string[];
  unsupportedLinks: Array<{ url: string; title: string; format?: string; reason: string }>;
  failedDownloads: Array<{ url: string; title: string; reason: string }>;
}

export interface V2RunOutcome {
  runId: string;
  kind: V2RunKind;
  agentProgram: string;
  model: string;
  claimId?: string;
  stopped: boolean;
  ingestion?: IngestAgentProposalResult;
  executedCheckCount?: number;
  keptFetchedFiles?: string[];
  searchSummary?: V2SearchRunSummary;
  directionBrief?: ProjectDirectionBrief;
  /** True when pre-synthesis deterministic robustness already ran during this wave (so post-run hook should not run a second allowance). */
  ranPreSynthesisRobustness?: boolean;
  /** Non-fatal partial worker failures when at least one parallel worker succeeded. */
  partialFailures?: { succeeded: number; failed: number; errors: string[] };
  /** Non-fatal wave synthesis failure message when findings landed but summary refresh failed. */
  synthesisError?: string;
  error?: string;
}

export interface V2LaunchedRun {
  runId: string;
  report: V2ActiveRunReport;
  done: Promise<V2RunOutcome>;
  stop(): Promise<void>;
}

export interface StartDirectionRunOptions extends V2RunControlOptions {
  choice?: AgentProgramChoice;
}

export interface StartOrchestratedIntakeRunOptions extends V2RunControlOptions {
  questionId?: string;
  onWorkerIngested?: (ingestion: IngestAgentProposalResult) => Promise<void> | void;
}

export interface StartAskRunOptions extends V2RunControlOptions {
  claimId?: string;
  kind?: "ask" | "literature";
  choice?: AgentProgramChoice;
  isHypothesis?: boolean;
  /** Active question ID when running in a multi-question project (defaults to Q1). */
  questionId?: string;
  /** When true with claimId, runs ONLY the planner turn to populate editable plannedTests without executing checks. */
  planOnly?: boolean;
  /** When true with claimId, executes the claim's saved plannedTests directly; when false, always runs the typed prompt instead of saved plannedTests. */
  runPlannedTests?: boolean;
  /** Permits Python data checks on papers-only projects when published-value comparison is explicitly requested. */
  allowPublishedValueDataChecks?: boolean;
  onWorkerIngested?: (ingestion: IngestAgentProposalResult) => Promise<void> | void;
}

export interface StartParallelNextTestsRunOptions extends V2RunControlOptions {
  choice?: AgentProgramChoice;
  questionId?: string;
  onWorkerIngested?: (ingestion: IngestAgentProposalResult) => Promise<void> | void;
}

export interface StartLiteratureRunOptions extends V2RunControlOptions {
  claimId?: string;
  prompt?: string;
  choice?: AgentProgramChoice;
  questionId?: string;
}

export interface StartReadNewSourcesRunOptions extends V2RunControlOptions {
  choice?: AgentProgramChoice;
  questionId?: string;
  onWorkerIngested?: (ingestion: IngestAgentProposalResult) => Promise<void> | void;
}

export interface StartPapersComparisonRunOptions extends V2RunControlOptions {
  choice?: AgentProgramChoice;
  questionId?: string;
}

export interface V2SearchSessionBudget extends FetchSessionBudget {}

export interface StartSearchRunOptions extends V2RunControlOptions {
  query?: string;
  claimId?: string;
  /** Active question ID when running in a multi-question project (defaults to Q1). */
  questionId?: string;
  kind?: "papers" | "data" | "any";
  choice?: AgentProgramChoice;
  maxPapers?: number;
  maxTables?: number;
  maxSessionBytes?: number;
  /** Live mutable outer-session download budget shared across multiple search runs. */
  sessionBudget?: V2SearchSessionBudget;
  /** When true, only runs Turn A discovery and persists recommendations without auto-downloading. */
  recommendOnly?: boolean;
  /** True for non-blocking background searches (such as automatic post-run paper/data recommendations). */
  background?: boolean;
  /** When true, re-verifies persisted `allowWebSearch === true` before discovery, repair, and each download. */
  requirePersistedWebSearch?: boolean;
  /** Permits loopback/private addresses; false by default, enabled only by local test fixtures. */
  allowPrivateAddresses?: boolean;
  /** Optional DNS lookup override for local SSRF tests without external DNS traffic. */
  lookupHost?: (hostname: string) => Promise<{ address: string }[]>;
  downloadPaperFn?: DownloadAndStageOptions["downloadPaperFn"];
  downloadTableFn?: DownloadAndStageOptions["downloadTableFn"];
}

export interface StartBreakItRunOptions extends V2RunControlOptions {
  /** Optional explicit provider choice (used if the positional `requestedChoice` argument is omitted). */
  choice?: AgentProgramChoice;
  /** Optional saved project fallback provider used when `requestedChoice` / `choice` is omitted or cross-provider fails. */
  fallbackChoice?: AgentProgramChoice;
  /** Active question ID when running in a multi-question project. */
  questionId?: string;
  /** When true, prefer a provider different from the claim author (defaults to false — uses the scientist's selected provider). */
  crossProvider?: boolean;
  /** When false, runs a single Break-It turn directly without stress-test orchestration. Defaults to true. */
  parallel?: boolean;
  onWorkerIngested?: (ingestion: IngestAgentProposalResult) => Promise<void> | void;
}

interface TrackedActiveRun {
  projectId: string;
  runId: string;
  report: V2ActiveRunReport;
  agentRun: AgentRun | undefined;
  stopped: boolean;
  done: Promise<V2RunOutcome>;
  stop(): Promise<void>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isErrnoWithCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}

function assertNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function assertOptionalStringArray(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${label} must be an array of strings`);
  }
  return value as string[];
}

function generateValidId(prefix: string): string {
  const cleanPrefix = prefix
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const base = cleanPrefix.length > 0 ? cleanPrefix : "run";
  const suffix = randomBytes(4).toString("hex");
  const candidate = `${base}-${suffix}`;
  return assertValidId(candidate, "generated id");
}

function makeUniqueChangeId(runId: string, index: number, existingIds: ReadonlySet<string>): string {
  const hashPart = createHash("sha256").update(runId).digest("hex").slice(0, 8);
  let attempt = index + 1;
  while (true) {
    const candidate = `chg-${hashPart}-${attempt}`;
    if (!existingIds.has(candidate)) {
      return assertValidId(candidate, "changeId");
    }
    attempt += 1;
  }
}

async function writeTextAtomic(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, filePath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function regenerateDraftMarkdown(projectDir: string, project: DraftProject, nowIso?: string): Promise<EvaluatedProject> {
  const onDiskHashes = await readOnDiskCheckHashes(projectDir, project);
  const evaluated = evaluateProject(project, onDiskHashes, nowIso);
  const draftPath = await resolveSafeProjectPath(projectDir, DRAFT_MD_FILE, DRAFT_MD_FILE);
  await writeTextAtomic(draftPath, renderDraftMarkdown(evaluated));
  return evaluated;
}

/**
 * Evaluates an already-committed project and refreshes derived `DRAFT.md` best-effort
 * without letting a failed draft write roll back or corrupt committed evidence.
 */
async function regenerateDraftMarkdownBestEffort(
  projectDir: string,
  project: DraftProject,
  nowIso?: string,
): Promise<EvaluatedProject> {
  const onDiskHashes = await readOnDiskCheckHashes(projectDir, project);
  const evaluated = evaluateProject(project, onDiskHashes, nowIso);
  try {
    const draftPath = await resolveSafeProjectPath(projectDir, DRAFT_MD_FILE, DRAFT_MD_FILE);
    await writeTextAtomic(draftPath, renderDraftMarkdown(evaluated));
  } catch (err) {
    console.warn("[v2/agent-runner] Failed to regenerate derived DRAFT.md after commit:", err);
  }
  return evaluated;
}

async function resolveValidatedSourcesDir(projectDir: string): Promise<string | undefined> {
  const projectReal = await realpath(projectDir);
  const sourcesDir = path.join(projectReal, SOURCES_DIR);
  let sourcesInfo;
  try {
    sourcesInfo = await lstat(sourcesDir);
  } catch (err) {
    if (isErrnoWithCode(err, "ENOENT")) {
      return undefined;
    }
    throw err;
  }
  if (sourcesInfo.isSymbolicLink() || !sourcesInfo.isDirectory()) {
    throw new Error(`Invalid ${SOURCES_DIR}/ directory: must be a real directory (not a symlink)`);
  }
  const sourcesReal = await realpath(sourcesDir);
  if (sourcesReal !== sourcesDir && !sourcesReal.startsWith(projectReal + path.sep)) {
    throw new Error(`Invalid ${SOURCES_DIR}/ directory: escapes project root`);
  }
  return sourcesReal;
}

async function walkSafeSourcesDir(sourcesReal: string): Promise<Array<{ relPath: string; fullPath: string }>> {
  const rootInfo = await lstat(sourcesReal);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new Error(`Invalid ${SOURCES_DIR}/ directory: must be a real directory (not a symlink)`);
  }
  const visitedDirs = new Set<string>([`${rootInfo.dev}:${rootInfo.ino}`]);
  const collected: Array<{ relPath: string; fullPath: string }> = [];

  const walk = async (dirFull: string, relPrefix: string): Promise<void> => {
    const entries = await readdir(dirFull);
    for (const entry of entries.sort()) {
      if (entry.startsWith(".")) continue;
      const entryFull = path.join(dirFull, entry);
      const entryRel = relPrefix.length > 0 ? `${relPrefix}/${entry}` : entry;
      const info = await lstat(entryFull);
      if (info.isSymbolicLink()) {
        // Never follow symlinks inside sources/.
        continue;
      }
      if (info.isDirectory()) {
        const dirKey = `${info.dev}:${info.ino}`;
        if (visitedDirs.has(dirKey)) continue;
        visitedDirs.add(dirKey);
        await walk(entryFull, entryRel);
      } else if (info.isFile()) {
        collected.push({ relPath: entryRel, fullPath: entryFull });
      }
    }
  };

  await walk(sourcesReal, "");
  return collected;
}

async function verifySourceRegularFile(projectDir: string, sourceRel: string, label: string): Promise<string> {
  const safeRel = assertSafeRelativePath(sourceRel, label);
  const sourcesReal = await resolveValidatedSourcesDir(projectDir);
  if (sourcesReal === undefined) {
    throw new Error(`Invalid ${label}: "${sourceRel}" does not exist (${SOURCES_DIR}/ missing)`);
  }
  return resolveNonSymlinkFileInside(sourcesReal, safeRel, label, { requireExactCase: true });
}

async function verifyStagedSourceDigest(stagedPath: string, expectedSha256: string, relPath: string): Promise<Buffer> {
  const info = await lstat(stagedPath);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`Staged fetched source "${relPath}" is not a regular non-symlink file`);
  }
  const bytes = await readFile(stagedPath);
  const actualSha256 = createHash("sha256").update(bytes).digest("hex");
  if (actualSha256 !== expectedSha256) {
    throw new Error(
      `Staged fetched source "${relPath}" failed SHA-256 verification (expected ${expectedSha256}, got ${actualSha256})`,
    );
  }
  return bytes;
}

/**
 * Constructs a fresh backend-owned immutable root directory containing `sources/` copied strictly
 * from canonical `<projectDir>/sources` plus SHA-256-verified original `stagedFetchedSources` bytes.
 */
async function buildImmutableSourcesRoot(
  projectDir: string,
  stagedFetchedSources: ReadonlyMap<string, StagedFetchedSourceEntry>,
  scratchParent?: string,
): Promise<string> {
  const parent = scratchParent ?? (await ensureV2CheckRunsRoot());
  if (scratchParent !== undefined) {
    await mkdir(parent, { recursive: true });
  }
  const immutableRoot = await realpath(await mkdtemp(path.join(parent, "deep-dive-v2-verified-sources-")));
  try {
    await copySourcesToDisposableWorkspace(projectDir, immutableRoot);
    const destSourcesDir = path.join(immutableRoot, SOURCES_DIR);
    for (const [relPath, entry] of stagedFetchedSources) {
      const safeRel = assertSafeRelativePath(relPath, `stagedFetchedSources("${relPath}")`);
      const verifiedBytes = await verifyStagedSourceDigest(entry.stagedPath, entry.record.sha256, safeRel);
      const destFile = path.join(destSourcesDir, ...safeRel.split("/"));
      await mkdir(path.dirname(destFile), { recursive: true });
      await writeFile(destFile, verifiedBytes, { flag: "wx" });
    }
    return immutableRoot;
  } catch (err) {
    await rm(immutableRoot, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Verifies a staged file under baseDir contains no symlink segments and resolves to a regular file inside baseDir.
 */
async function resolveNonSymlinkFileInside(
  baseDir: string,
  relPath: string,
  label: string,
  options?: { requireExactCase?: boolean },
): Promise<string> {
  const safeRel = assertSafeRelativePath(relPath, label);
  const baseReal = await realpath(baseDir);
  const segments = safeRel.split("/");
  let current = baseReal;

  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    if (options?.requireExactCase === true) {
      const entries = await readdir(current);
      if (!entries.includes(segment)) {
        const caseMatch = entries.find((entry) => entry.toLowerCase() === segment.toLowerCase());
        if (caseMatch !== undefined) {
          throw new Error(
            `Invalid ${label}: "${relPath}" must match exact canonical filename casing (expected "${caseMatch}", got "${segment}")`,
          );
        }
        const notFound = Object.assign(new Error(`Invalid ${label}: "${relPath}" does not exist`), {
          code: "ENOENT",
        });
        throw notFound;
      }
    }
    const next = path.resolve(current, segment);
    if (next !== baseReal && !next.startsWith(baseReal + path.sep)) {
      throw new Error(`Invalid ${label}: "${relPath}" escapes staging directory`);
    }
    const info = await lstat(next);
    if (info.isSymbolicLink()) {
      throw new Error(`Invalid ${label}: "${relPath}" must not contain symlinks`);
    }
    if (i < segments.length - 1) {
      if (!info.isDirectory()) {
        throw new Error(`Invalid ${label}: "${relPath}" parent is not a directory`);
      }
    } else if (!info.isFile()) {
      throw new Error(`Invalid ${label}: "${relPath}" is not a regular file`);
    }
    current = next;
  }

  return current;
}

async function resolveStagedScriptPath(stagingDir: string, scriptFile: unknown, checkId: string): Promise<string> {
  const safeRel = assertSafeRelativePath(scriptFile, `check("${checkId}").scriptFile`);
  const scriptsPrefix = `${SCRIPTS_SUBDIR}/`;
  if (!safeRel.startsWith(scriptsPrefix)) {
    throw new Error(
      `Invalid check("${checkId}").scriptFile: "${safeRel}" must reside inside "${scriptsPrefix}"`,
    );
  }
  const scriptsDirFull = path.join(stagingDir, SCRIPTS_SUBDIR);
  const scriptsInfo = await lstat(scriptsDirFull).catch((err) => {
    if (isErrnoWithCode(err, "ENOENT")) {
      throw new Error(`Staged scripts folder missing for check "${checkId}"`);
    }
    throw err;
  });
  if (scriptsInfo.isSymbolicLink() || !scriptsInfo.isDirectory()) {
    throw new Error(`Staged scripts path for check "${checkId}" is not a real directory`);
  }
  const leafRel = safeRel.slice(scriptsPrefix.length);
  return resolveNonSymlinkFileInside(scriptsDirFull, leafRel, `check("${checkId}").scriptFile`);
}

function isFetchedSourcePath(relPath: string): boolean {
  const normalized = relPath.toLowerCase();
  return normalized === FETCHED_SOURCES_SUBDIR || normalized.startsWith(`${FETCHED_SOURCES_SUBDIR}/`);
}

function findFetchedPdfInput(
  declaredInputs: readonly string[],
  project: DraftProject,
  stagedFetchedSources?: ReadonlyMap<string, StagedFetchedSourceEntry>,
): string | undefined {
  for (const inp of declaredInputs) {
    const normalized = inp.toLowerCase();
    if (isFetchedSourcePath(inp) && normalized.endsWith(".pdf")) {
      return inp;
    }
    if (stagedFetchedSources !== undefined) {
      if (stagedFetchedSources.get(inp)?.record.kind === "paper") {
        return inp;
      }
      for (const [relPath, entry] of stagedFetchedSources) {
        if (entry.record.kind === "paper" && relPath.toLowerCase() === normalized) {
          return inp;
        }
      }
    }
    if (project.fetchedSources?.some((rec) => rec.kind === "paper" && rec.relPath.toLowerCase() === normalized)) {
      return inp;
    }
  }
  return undefined;
}

function buildDirectionProtocolInstructions(stagingRelDir: string, taskPrompt: string): string {
  const schemaExample = {
    overviewSummary: "2 to 3 plain sentences summarizing what the dropped source files actually contain.",
    directionQuestions: [
      {
        id: "q1",
        prompt: "Concise question (<= 120 chars) whose answer changes which analyses run?",
        effect: "sets-question | focus",
        groundedIn: ["exact-source-filename.csv", "exact_column_name"],
        options: [
          { id: "opt-1", label: "Recommended concrete option (<= 80 chars)", recommended: true },
          { id: "opt-2", label: "Alternative concrete option (<= 80 chars)" },
        ],
      },
    ],
  };

  return [
    taskPrompt.trim(),
    "",
    "Workspace and staging rules (strictly enforced):",
    "- Read DRAFT.md and the landed project state above as read-only inputs. Never modify project.json, claims.json, DRAFT.md, checks/, or sources/.",
    "- Do NOT write Python scripts, do NOT run analyses, and do NOT propose `checks` or `changes` (omit `checks` and `changes` or set them to `[]`).",
    `- Write ONLY ${stagingRelDir}/${PROPOSAL_FILE} as a single UTF-8 JSON object matching the schema below.`,
    "- Follow the `directionQuestions` count and `effect` rules in the task above (exactly 1 `sets-question` when the research question is blank; 0 to 3 `focus` questions when a question is already set, or `[]` when no clarification is needed). For each question included: `prompt` <= 120 chars, 2 to 4 `options` (each `label` <= 80 chars, unique option IDs, and EXACTLY ONE option with `recommended: true`).",
    "- Every `groundedIn` array must be non-empty and contain ONLY exact filenames from `sources` or exact column names from `csvProfiles`.",
    "- Do NOT include `{{...}}` placeholders in `overviewSummary`, `prompt`, or option `label`.",
    "",
    "proposal.json schema:",
    JSON.stringify(schemaExample, null, 2),
  ].join("\n");
}

function buildOrchestratorPlanProtocolInstructions(
  stagingRelDir: string,
  taskPrompt: string,
  allowSingleWorker = false,
  planOnly = false,
): string {
  return [
    planOnly
      ? "You are planning editable test steps for a hypothesis as a Research Orchestrator."
      : allowSingleWorker
        ? "You are planning how to execute a scientific test or request as a Research Orchestrator."
        : "You are planning the initial scientific intake wave as a Research Orchestrator.",
    taskPrompt.trim(),
    "",
    "Workspace and staging rules (strictly enforced):",
    "- Read DRAFT.md and the landed project state above as read-only inputs. Never modify project.json, claims.json, DRAFT.md, checks/, or sources/.",
    "- Do NOT write Python scripts, do NOT execute analyses, and do NOT propose `checks` or `changes` (omit `checks` and `changes` or set them to `[]`).",
    planOnly
      ? `- Write ONLY ${stagingRelDir}/${PROPOSAL_FILE} as a single UTF-8 JSON object with \`{ "workstreams": [ ... ] }\` (1 or more distinct non-overlapping test steps).`
      : allowSingleWorker
        ? `- Write ONLY ${stagingRelDir}/${PROPOSAL_FILE} as a single UTF-8 JSON object with either \`{ "workstreams": [ ... ] }\` (as many distinct non-overlapping entries as warranted) OR \`{ "singleWorker": true }\`.`
        : `- Write ONLY ${stagingRelDir}/${PROPOSAL_FILE} as a single UTF-8 JSON object with \`workstreams\` (as many distinct non-overlapping entries as warranted).`,
  ].join("\n");
}

function parsePlanOnlyWorkstreams(raw: unknown, hasTabularSources: boolean): V2WorkstreamSpec[] {
  if (!isPlainObject(raw) || !Array.isArray(raw.workstreams)) return [];
  const validRoles: ReadonlySet<string> = new Set<PlannedTestRole>(["primary", "control", "break-it"]);
  const usedIds = new Set<string>();
  const seenTitles = new Set<string>();
  const valid: V2WorkstreamSpec[] = [];
  for (let i = 0; i < raw.workstreams.length && valid.length < 10; i += 1) {
    const entry = raw.workstreams[i];
    if (!isPlainObject(entry)) continue;
    const rawTitle = typeof entry.title === "string" ? entry.title.trim().replace(/\s+/g, " ") : "";
    const rawGoal = typeof entry.goal === "string" ? entry.goal.trim().replace(/\s+/g, " ") : "";
    if (rawTitle === "" || rawGoal === "") continue;
    if (rawTitle.includes("{{") || rawGoal.includes("{{")) continue;
    const title = rawTitle.slice(0, 80);
    const titleKey = title.toLowerCase();
    if (seenTitles.has(titleKey)) continue;
    seenTitles.add(titleKey);
    const goal = rawGoal.slice(0, 320);
    const base =
      typeof entry.id === "string"
        ? entry.id.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40)
        : "";
    let id = base !== "" && isValidId(base) ? base : `plan-${i + 1}`;
    if (usedIds.has(id)) {
      for (let suffix = 2; suffix < 100; suffix += 1) {
        const next = `${id.slice(0, 36)}-${suffix}`;
        if (!usedIds.has(next) && isValidId(next)) {
          id = next;
          break;
        }
      }
    }
    usedIds.add(id);
    const kind: V2WorkstreamSpec["kind"] = !hasTabularSources
      ? "papers"
      : entry.kind === "data" || entry.kind === "papers" || entry.kind === "mixed"
        ? entry.kind
        : "mixed";
    const estimatedSpeed: V2WorkstreamSpec["estimatedSpeed"] = entry.estimatedSpeed === "fast" ? "fast" : "medium";
    const role =
      typeof entry.role === "string" && validRoles.has(entry.role) ? (entry.role as PlannedTestRole) : undefined;
    valid.push({ id, title, goal, kind, estimatedSpeed, ...(role !== undefined ? { role } : {}) });
  }
  return valid;
}

function isProviderAuthOrQuotaError(message: string): boolean {
  return /\b(?:auth|oauth|sign\s*in|login|expired|quota|rate\s*limit|credit|credits|token|api\s*key|unauthorized|forbidden|enoent|not\s+found)\b/i.test(
    message,
  );
}

const UNFETCHABLE_ARCHIVE_OR_SPREADSHEET_EXT =
  /\.(?:zip|gz|tgz|tar|bz2|xz|rar|7z|xlsx|xls|ods|rds|h5ad|h5|bam|fastq|fq|parquet|feather)$/i;

/**
 * Heuristic check for whether a recommended URL can likely be downloaded directly by the backend
 * (PDF / open-access preprint / DOI for papers, or raw .csv/.tsv for tables) versus an opaque
 * repository landing page, paywalled journal page, or archive.
 */
export function isLikelyDirectFetchableUrl(url: string, kind: "paper" | "table"): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.toLowerCase();

  if (UNFETCHABLE_ARCHIVE_OR_SPREADSHEET_EXT.test(pathname)) {
    return false;
  }

  if (kind === "table") {
    if (host === "www.ncbi.nlm.nih.gov" || host === "ncbi.nlm.nih.gov") {
      if (pathname.startsWith("/geo/")) return false;
    }
    if (host === "github.com" && !pathname.includes("/raw/")) {
      return false;
    }
    if (
      (host === "zenodo.org" || host.endsWith(".zenodo.org")) &&
      !pathname.includes("/files/")
    ) {
      return false;
    }
    if (
      host === "figshare.com" ||
      host.endsWith(".figshare.com") ||
      host === "kaggle.com" ||
      host.endsWith(".kaggle.com") ||
      host === "datadryad.org" ||
      host.endsWith(".datadryad.org") ||
      host === "osf.io"
    ) {
      return pathname.endsWith(".csv") || pathname.endsWith(".tsv");
    }
    return pathname.endsWith(".csv") || pathname.endsWith(".tsv");
  }

  // kind === "paper"
  if (pathname.endsWith(".csv") || pathname.endsWith(".tsv")) {
    return false;
  }
  if (pathname.endsWith(".pdf")) {
    return true;
  }
  if ((host === "arxiv.org" || host.endsWith(".arxiv.org")) && /^\/(?:pdf|abs)\//.test(pathname)) {
    return true;
  }
  if (
    (host === "biorxiv.org" ||
      host.endsWith(".biorxiv.org") ||
      host === "medrxiv.org" ||
      host.endsWith(".medrxiv.org")) &&
    pathname.startsWith("/content/")
  ) {
    return true;
  }
  if ((host === "pmc.ncbi.nlm.nih.gov" || host === "www.ncbi.nlm.nih.gov") && pathname.includes("/articles/")) {
    return true;
  }
  if (host === "europepmc.org" || host.endsWith(".europepmc.org")) {
    return true;
  }
  if (host === "doi.org" || host === "dx.doi.org") {
    return true;
  }
  return false;
}

interface ResolvedRunQuestionContext {
  activeQuestionId: string;
  activeQuestionText: string;
  activeQuestion?: PromptQuestionSummary;
  otherQuestions: PromptQuestionSummary[];
  existingFindings: PromptExistingFindingSummary[];
  reusableChecks: PromptReusableCheckSummary[];
}

function resolveRunQuestionContext(
  project: DraftProject,
  evaluated: EvaluatedProject,
  requestedQuestionId?: string,
): ResolvedRunQuestionContext {
  const normalized = getNormalizedProjectQuestions(project);
  const primaryQuestionId = normalized[0]?.id ?? DEFAULT_QUESTION_ID;

  let activeQ: ProjectQuestion | undefined;
  if (requestedQuestionId !== undefined) {
    const safeId = assertValidId(requestedQuestionId, "questionId");
    activeQ = normalized.find((q) => q.id === safeId);
    if (!activeQ) {
      throw new Error(`Question "${safeId}" not found in project "${project.id}"`);
    }
  } else {
    activeQ = normalized[0];
  }

  const activeQuestionId = activeQ?.id ?? primaryQuestionId;
  const activeQuestionText = (activeQ?.text ?? project.question).trim();
  const otherQuestions: PromptQuestionSummary[] = normalized
    .filter((q) => q.id !== activeQuestionId)
    .map((q) => ({
      id: q.id,
      text: q.text,
      ...(q.answerSummary !== undefined && q.answerSummary.trim().length > 0
        ? { answerSummary: q.answerSummary.trim() }
        : {}),
    }));

  const existingFindings: PromptExistingFindingSummary[] = evaluated.claims
    .filter((c) => c.claim.retiredAt === undefined)
    .map((c) => ({
      id: c.claim.id,
      text: c.renderedText,
      status: c.primaryStatus,
      questionIds: getClaimQuestionIds(c.claim, primaryQuestionId),
      checkIds: c.claim.evidence.map((e) => e.checkId),
    }));

  const reusableChecks: PromptReusableCheckSummary[] = Object.values(project.checks)
    .filter((chk) => chk.verdict !== "failed" && chk.verdict !== "stale")
    .map((chk) => ({
      id: chk.id,
      title: chk.title,
      kind: chk.kind,
      verdict: chk.verdict,
    }));

  return {
    activeQuestionId,
    activeQuestionText,
    ...(activeQ !== undefined
      ? {
          activeQuestion: {
            id: activeQ.id,
            text: activeQ.text,
            ...(activeQ.answerSummary !== undefined ? { answerSummary: activeQ.answerSummary } : {}),
          },
        }
      : {}),
    otherQuestions,
    existingFindings,
    reusableChecks,
  };
}

const SEARCH_ATTEMPT_SANITIZED_VERSION = 2;

function resolveAllowedExistingClaimIds(
  project: DraftProject,
  activeQuestionId: string,
  requestedQuestionId: string | undefined,
  callerAllowedExistingClaimIds: ReadonlySet<string> | undefined,
): ReadonlySet<string> | undefined {
  const questionScoped =
    requestedQuestionId !== undefined
      ? computeQuestionScopedExistingClaimIds(project, activeQuestionId)
      : undefined;
  if (callerAllowedExistingClaimIds === undefined) return questionScoped;
  if (questionScoped === undefined) return callerAllowedExistingClaimIds;
  const merged = new Set<string>();
  for (const id of callerAllowedExistingClaimIds) {
    if (questionScoped.has(id)) merged.add(id);
  }
  return merged;
}

function resolveTargetClaimQuestionScope(
  project: DraftProject,
  evaluated: EvaluatedProject,
  targetClaim: EvaluatedClaim | undefined,
  requestedQuestionId: string | undefined,
  callerAllowedExistingClaimIds: ReadonlySet<string> | undefined,
): {
  qCtx: ReturnType<typeof resolveRunQuestionContext>;
  effectiveRequestedQuestionId: string | undefined;
  allowedExistingClaimIds: ReadonlySet<string> | undefined;
} {
  const primaryQuestionId = getNormalizedProjectQuestions(project)[0]?.id ?? DEFAULT_QUESTION_ID;
  const targetQuestionIds =
    targetClaim !== undefined ? getClaimQuestionIds(targetClaim.claim, primaryQuestionId) : undefined;
  const effectiveRequestedQuestionId = requestedQuestionId ?? targetQuestionIds?.[0];
  const qCtx = resolveRunQuestionContext(project, evaluated, effectiveRequestedQuestionId);

  let allowedExistingClaimIds: ReadonlySet<string> | undefined;
  if (requestedQuestionId !== undefined) {
    allowedExistingClaimIds = resolveAllowedExistingClaimIds(
      project,
      qCtx.activeQuestionId,
      requestedQuestionId,
      callerAllowedExistingClaimIds,
    );
  } else if (targetQuestionIds !== undefined && targetQuestionIds.length > 0) {
    const unionIds = new Set<string>();
    for (const qId of targetQuestionIds) {
      for (const id of computeQuestionScopedExistingClaimIds(project, qId)) {
        unionIds.add(id);
      }
    }
    if (callerAllowedExistingClaimIds !== undefined) {
      const intersected = new Set<string>();
      for (const id of callerAllowedExistingClaimIds) {
        if (unionIds.has(id)) intersected.add(id);
      }
      allowedExistingClaimIds = intersected;
    } else {
      allowedExistingClaimIds = unionIds;
    }
  } else {
    allowedExistingClaimIds = callerAllowedExistingClaimIds;
  }

  if (
    targetClaim !== undefined &&
    allowedExistingClaimIds !== undefined &&
    !allowedExistingClaimIds.has(targetClaim.claim.id)
  ) {
    throw new Error(`Claim "${targetClaim.claim.id}" does not belong to question "${qCtx.activeQuestionId}"`);
  }

  return { qCtx, effectiveRequestedQuestionId, allowedExistingClaimIds };
}

function computeClaimSourceFingerprint(
  evaluated: EvaluatedProject,
  evalClaim: EvaluatedClaim,
): string {
  const linkedChecks = [...evalClaim.claim.evidence]
    .map((ev) => {
      const check = evaluated.project.checks[ev.checkId];
      const freshness = Object.hasOwn(evaluated.checkFreshness, ev.checkId)
        ? evaluated.checkFreshness[ev.checkId]
        : undefined;
      const sortedInputHashes = check?.lastRun?.inputHashes
        ? Object.entries(check.lastRun.inputHashes).sort(([a], [b]) => a.localeCompare(b))
        : [];
      return {
        checkId: ev.checkId,
        role: ev.role,
        direction: ev.direction ?? "",
        predicts: ev.predicts ?? null,
        verdict: check ? effectiveVerdict(check, ev) : "",
        rawVerdict: check?.verdict ?? "",
        isStale: freshness?.isStale === true,
        staleReasons: freshness?.isStale === true ? [...freshness.reasons].sort() : [],
        resultHash: check?.lastRun?.resultHash ?? "",
        paramsHash: check?.lastRun?.paramsHash ?? "",
        inputHashes: sortedInputHashes,
        passageSourceHash: check?.passage?.sourceHash ?? "",
      };
    })
    .sort(
      (a, b) =>
        a.checkId.localeCompare(b.checkId) ||
        a.role.localeCompare(b.role) ||
        a.direction.localeCompare(b.direction),
    );
  const payload = JSON.stringify({
    text: evalClaim.claim.text,
    primaryStatus: evalClaim.primaryStatus,
    retiredAt: evalClaim.claim.retiredAt ?? null,
    linkedChecks,
  });
  return createHash("sha256").update(payload).digest("hex");
}

function computeQuestionScopedExistingClaimIds(
  project: DraftProject,
  activeQuestionId: string,
): ReadonlySet<string> {
  const primaryQuestionId = getNormalizedProjectQuestions(project)[0]?.id ?? DEFAULT_QUESTION_ID;
  const scopedIds = new Set<string>();
  for (const claim of project.claims) {
    if (claim.retiredAt !== undefined) continue;
    if (getClaimQuestionIds(claim, primaryQuestionId).includes(activeQuestionId)) {
      scopedIds.add(claim.id);
    }
  }
  return scopedIds;
}

function filterProjectAndEvaluatedToQuestion(
  project: DraftProject,
  evaluated: EvaluatedProject,
  activeQuestionId: string,
  activeQuestionText: string,
): { project: DraftProject; evaluated: EvaluatedProject } {
  const primaryQuestionId = getNormalizedProjectQuestions(project)[0]?.id ?? DEFAULT_QUESTION_ID;
  const scopedProject: DraftProject = {
    ...project,
    question: activeQuestionText,
    claims: project.claims.filter((c) => getClaimQuestionIds(c, primaryQuestionId).includes(activeQuestionId)),
  };
  const scopedEvaluated: EvaluatedProject = {
    ...evaluated,
    project: scopedProject,
    claims: evaluated.claims.filter((c) => getClaimQuestionIds(c.claim, primaryQuestionId).includes(activeQuestionId)),
  };
  return { project: scopedProject, evaluated: scopedEvaluated };
}

async function isCheckReferencedInClaimsOnDisk(
  projectDir: string,
  checkId: string,
  options?: { failClosed?: boolean },
): Promise<boolean> {
  try {
    const claimsPath = await resolveSafeProjectPath(projectDir, CLAIMS_FILE, CLAIMS_FILE);
    const raw = await readFile(claimsPath, "utf8");
    const parsed = JSON.parse(raw) as {
      claims?: Array<{ evidence?: Array<{ checkId?: unknown }> }>;
      trackedChanges?: Array<{ proposedEvidence?: Array<{ checkId?: unknown }> }>;
    };
    if (Array.isArray(parsed.claims)) {
      for (const claim of parsed.claims) {
        if (Array.isArray(claim.evidence) && claim.evidence.some((e) => e?.checkId === checkId)) {
          return true;
        }
      }
    }
    if (Array.isArray(parsed.trackedChanges)) {
      for (const chg of parsed.trackedChanges) {
        if (Array.isArray(chg.proposedEvidence) && chg.proposedEvidence.some((e) => e?.checkId === checkId)) {
          return true;
        }
      }
    }
    return false;
  } catch {
    // Default fail-closed preserves directories during uncertain reads; callers cleaning up a failed writeProject
    // pass failClosed: false so an unlinked check directory is never left behind.
    return options?.failClosed ?? true;
  }
}

interface PlannedTestSnapshot {
  id: string;
  text: string;
  role?: PlannedTestRole;
}

function didWorkerLandVerifiedCheckOnClaim(
  ingestion: IngestAgentProposalResult,
  targetClaimId: string,
  expectedRole?: PlannedTestRole,
): boolean {
  if (ingestion.addedCheckIds.length === 0) return false;
  const addedCheckSet = new Set(ingestion.addedCheckIds);
  const unverifiedPassageSet = new Set(ingestion.unverifiedPassageCheckIds ?? []);
  const targetClaim = ingestion.after.project.claims.find(
    (c) => c.id === targetClaimId && c.retiredAt === undefined,
  );
  if (!targetClaim) return false;
  return targetClaim.evidence.some((e) => {
    if (!addedCheckSet.has(e.checkId)) return false;
    if (expectedRole !== undefined && e.role !== expectedRole) return false;
    if (unverifiedPassageSet.has(e.checkId)) return false;
    const chk = ingestion.after.project.checks[e.checkId];
    if (chk === undefined || chk.verdict === "failed" || chk.verdict === "stale") return false;
    if (chk.kind === "passage") {
      const passageVerified = (chk.passage as { verified?: boolean } | undefined)?.verified;
      if (passageVerified === false) return false;
      if (chk.summary.trim().endsWith("(unverified passage)")) return false;
    }
    return true;
  });
}

/**
 * Removes a completed planned test ONLY if the current on-disk `plannedTest` still matches
 * the `{ id, text, role }` snapshot captured before the worker launched (protecting
 * concurrent scientist edits to the planned test).
 */
async function removeCompletedPlannedTestIfUnchanged(
  projectDir: string,
  claimIdToUpdate: string,
  snapshot: PlannedTestSnapshot,
): Promise<void> {
  await withProjectLock(projectDir, async () => {
    const latest = await readProject(projectDir);
    const idx = latest.claims.findIndex((c) => c.id === claimIdToUpdate && c.retiredAt === undefined);
    if (idx === -1) return;
    const target = latest.claims[idx]!;
    if (!target.plannedTests || target.plannedTests.length === 0) return;
    const current = target.plannedTests.find((pt) => pt.id === snapshot.id);
    if (!current) return;
    if (current.text.trim() !== snapshot.text.trim() || current.role !== snapshot.role) {
      return;
    }
    const remaining = target.plannedTests.filter((pt) => pt.id !== snapshot.id);
    const now = new Date().toISOString();
    const { plannedTests: _old, ...rest } = target;
    const nextClaim: Claim = {
      ...rest,
      ...(remaining.length > 0 ? { plannedTests: remaining } : {}),
      updatedAt: now,
    };
    const nextProject: DraftProject = {
      ...latest,
      claims: latest.claims.map((c, i) => (i === idx ? nextClaim : c)),
      updatedAt: now,
    };
    await writeProject(projectDir, nextProject);
    await regenerateDraftMarkdownBestEffort(projectDir, nextProject, now);
  });
}

function didWorkerLandDecisiveCheckOnClaim(
  ingestion: IngestAgentProposalResult,
  targetClaimId: string,
): boolean {
  if (ingestion.addedCheckIds.length === 0) return false;
  const addedCheckSet = new Set(ingestion.addedCheckIds);
  const targetClaim = ingestion.after.project.claims.find(
    (c) => c.id === targetClaimId && c.retiredAt === undefined,
  );
  if (!targetClaim) return false;
  return targetClaim.evidence.some((e) => {
    if (!addedCheckSet.has(e.checkId)) return false;
    const chk = ingestion.after.project.checks[e.checkId];
    return chk !== undefined && (chk.verdict === "supports" || chk.verdict === "contradicts");
  });
}

async function persistTargetNeedsDataIfUnverified(
  projectDir: string,
  targetClaimId: string,
  reportedNeedsData: string | undefined,
  ingestion: IngestAgentProposalResult,
): Promise<void> {
  if (reportedNeedsData === undefined) return;
  const trimmed = reportedNeedsData.trim();
  if (trimmed.length < 10 || trimmed.length > 300) return;
  if (didWorkerLandDecisiveCheckOnClaim(ingestion, targetClaimId)) return;

  await withProjectLock(projectDir, async () => {
    const latest = await readProject(projectDir);
    const idx = latest.claims.findIndex((c) => c.id === targetClaimId && c.retiredAt === undefined);
    if (idx === -1) return;
    const current = latest.claims[idx]!;
    if (current.mechanismColumn !== undefined) return;
    if (current.needsData?.trim() === trimmed) return;
    const now = new Date().toISOString();
    const nextClaim: Claim = {
      ...current,
      needsData: trimmed,
      updatedAt: now,
    };
    const nextProject: DraftProject = {
      ...latest,
      claims: latest.claims.map((c, i) => (i === idx ? nextClaim : c)),
      updatedAt: now,
    };
    await writeProject(projectDir, nextProject);
    await regenerateDraftMarkdown(projectDir, nextProject, now);
  });
}

function buildWaveSynthesisProtocolInstructions(
  stagingRelDir: string,
  taskPrompt: string,
  allowTargetReword = false,
  hasOtherQuestions = false,
): string {
  const crossFields = hasOtherQuestions
    ? ', "crossLinks"?: [{ "claimId": "...", "questionId": "..." }], "updatedOtherAnswers"?: { "<questionId>": "..." }'
    : "";
  const refinedField = allowTargetReword ? ', "refinedTargetClaimText"?: "..."' : "";
  const schemaLine = `\`{ "answerSummary": "...", "hypotheses": [{ "text": "...", "explainsClaimId"?: "...", "relatedClaimIds"?: ["..."], "competingGroupId"?: "...", "needsData"?: "...", "plannedTests"?: [...] }], "questionSuggestion"?: { "kind": "refine" | "new-question", "text": "...", "rationale": "..." }${crossFields}${refinedField} }\``;
  return [
    taskPrompt.trim(),
    "",
    "Workspace and staging rules (strictly enforced):",
    "- Read DRAFT.md and the landed project state above as read-only inputs. Never modify project.json, claims.json, DRAFT.md, checks/, or sources/.",
    "- Do NOT write Python scripts, do NOT execute analyses, and do NOT propose `checks` or `changes`.",
    `- Write ONLY ${stagingRelDir}/${PROPOSAL_FILE} as a single UTF-8 JSON object containing ${schemaLine}.`,
  ].join("\n");
}

function cloneActiveRunReport(report: V2ActiveRunReport): V2ActiveRunReport {
  return {
    ...report,
    ...(report.workers !== undefined ? { workers: report.workers.map((w) => ({ ...w })) } : {}),
  };
}

function cleanWorkerProgress(raw: string, runKind?: string): string {
  return sanitizeProgressMessage(raw, runKind);
}

function allocateUniqueRemappedId(originalId: string, workstreamSlug: string, reserved: Set<string>): string {
  if (!reserved.has(originalId) && isValidId(originalId)) {
    reserved.add(originalId);
    return originalId;
  }
  const cleanSlug = workstreamSlug
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 18);
  const cleanBase = originalId
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 38);
  const stem = cleanSlug.length > 0 ? `${cleanBase || "item"}-${cleanSlug}` : cleanBase || "item";
  const first = stem.slice(0, 64).replace(/-+$/g, "");
  if (!reserved.has(first) && isValidId(first)) {
    reserved.add(first);
    return first;
  }
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const candidate = `${stem.slice(0, 58).replace(/-+$/g, "")}-${suffix}`;
    if (!reserved.has(candidate) && isValidId(candidate)) {
      reserved.add(candidate);
      return candidate;
    }
  }
  const fallback = generateValidId(cleanBase || "item");
  reserved.add(fallback);
  return fallback;
}

function remapValueRefsInString(text: string, checkIdMap: ReadonlyMap<string, string>): string {
  if (checkIdMap.size === 0) return text;
  return text.replace(/\{\{\s*([a-z0-9][a-z0-9-]{0,63})\s*:/g, (full, oldId: string) => {
    const nextId = checkIdMap.get(oldId);
    return nextId !== undefined ? full.replace(oldId, nextId) : full;
  });
}

/**
 * Prevents parallel workers from colliding on check IDs or newly proposed add-claim IDs.
 * Mutates `reservedCheckIds` and `reservedClaimIds` synchronously after reading `proposal.json`
 * so concurrent sibling workers never claim the same IDs. When `ownedIds` is provided,
 * a second call after a repair turn skips IDs this worker already reserved to prevent double-renaming.
 */
async function deduplicateWorkerStagedProposal(
  stagingDir: string,
  workstreamId: string,
  reservedCheckIds: Set<string>,
  reservedClaimIds: Set<string>,
  ownedIds?: { checks: Set<string>; claims: Set<string> },
): Promise<void> {
  let proposalPath: string;
  try {
    proposalPath = await resolveNonSymlinkFileInside(stagingDir, PROPOSAL_FILE, PROPOSAL_FILE);
  } catch {
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(proposalPath, "utf8"));
  } catch {
    return;
  }
  if (!isPlainObject(parsed)) return;

  const checkIdMap = new Map<string, string>();
  const claimIdMap = new Map<string, string>();
  const seenChecksInPass = new Set<string>();
  const seenClaimsInPass = new Set<string>();

  if (Array.isArray(parsed.checks)) {
    for (const rawCheck of parsed.checks) {
      if (!isPlainObject(rawCheck) || typeof rawCheck.id !== "string" || rawCheck.id.trim() === "") continue;
      const origId = rawCheck.id.trim();
      if (ownedIds?.checks.has(origId) && !seenChecksInPass.has(origId)) {
        seenChecksInPass.add(origId);
        continue;
      }
      const nextId = allocateUniqueRemappedId(origId, workstreamId, reservedCheckIds);
      ownedIds?.checks.add(nextId);
      seenChecksInPass.add(nextId);
      if (nextId !== origId) {
        checkIdMap.set(origId, nextId);
      }
    }
  }

  if (Array.isArray(parsed.changes)) {
    for (const rawChange of parsed.changes) {
      if (
        !isPlainObject(rawChange) ||
        rawChange.kind !== "add-claim" ||
        typeof rawChange.claimId !== "string" ||
        rawChange.claimId.trim() === ""
      ) {
        continue;
      }
      const origClaimId = rawChange.claimId.trim();
      if (ownedIds?.claims.has(origClaimId) && !seenClaimsInPass.has(origClaimId)) {
        seenClaimsInPass.add(origClaimId);
        continue;
      }
      const nextClaimId = allocateUniqueRemappedId(origClaimId, workstreamId, reservedClaimIds);
      ownedIds?.claims.add(nextClaimId);
      seenClaimsInPass.add(nextClaimId);
      if (nextClaimId !== origClaimId) {
        claimIdMap.set(origClaimId, nextClaimId);
      }
    }
  }

  if (checkIdMap.size === 0 && claimIdMap.size === 0) return;

  if (Array.isArray(parsed.checks)) {
    for (const rawCheck of parsed.checks) {
      if (!isPlainObject(rawCheck)) continue;
      if (typeof rawCheck.id === "string") {
        const remapped = checkIdMap.get(rawCheck.id.trim());
        if (remapped !== undefined) rawCheck.id = remapped;
      }
      if (Array.isArray(rawCheck.targetClaimIds)) {
        rawCheck.targetClaimIds = rawCheck.targetClaimIds.map((cid) =>
          typeof cid === "string" ? (claimIdMap.get(cid.trim()) ?? cid) : cid,
        );
      }
      if (Array.isArray(rawCheck.targetLinks)) {
        for (const link of rawCheck.targetLinks) {
          if (isPlainObject(link) && typeof link.claimId === "string") {
            const remapped = claimIdMap.get(link.claimId.trim());
            if (remapped !== undefined) link.claimId = remapped;
          }
        }
      }
      if (typeof rawCheck.summary === "string") {
        rawCheck.summary = remapValueRefsInString(rawCheck.summary, checkIdMap);
      }
    }
  }

  if (Array.isArray(parsed.changes)) {
    for (const rawChange of parsed.changes) {
      if (!isPlainObject(rawChange)) continue;
      if (typeof rawChange.claimId === "string") {
        const remapped = claimIdMap.get(rawChange.claimId.trim());
        if (remapped !== undefined) rawChange.claimId = remapped;
      }
      if (typeof rawChange.proposedExplainsClaimId === "string") {
        const remapped = claimIdMap.get(rawChange.proposedExplainsClaimId.trim());
        if (remapped !== undefined) rawChange.proposedExplainsClaimId = remapped;
      }
      if (Array.isArray(rawChange.proposedRelatedClaimIds)) {
        rawChange.proposedRelatedClaimIds = rawChange.proposedRelatedClaimIds.map((cid) =>
          typeof cid === "string" ? (claimIdMap.get(cid.trim()) ?? cid) : cid,
        );
      }
      if (typeof rawChange.proposedRefinedFrom === "string") {
        const remapped = claimIdMap.get(rawChange.proposedRefinedFrom.trim());
        if (remapped !== undefined) rawChange.proposedRefinedFrom = remapped;
      }
      if (typeof rawChange.targetCheckId === "string") {
        const remapped = checkIdMap.get(rawChange.targetCheckId.trim());
        if (remapped !== undefined) rawChange.targetCheckId = remapped;
      }
      if (Array.isArray(rawChange.proposedEvidence)) {
        for (const ev of rawChange.proposedEvidence) {
          if (isPlainObject(ev) && typeof ev.checkId === "string") {
            const remapped = checkIdMap.get(ev.checkId.trim());
            if (remapped !== undefined) ev.checkId = remapped;
          }
        }
      }
      if (typeof rawChange.proposedText === "string") {
        rawChange.proposedText = remapValueRefsInString(rawChange.proposedText, checkIdMap);
      }
    }
  }

  if (typeof parsed.overviewSummary === "string") {
    parsed.overviewSummary = remapValueRefsInString(parsed.overviewSummary, checkIdMap);
  }
  if (typeof parsed.answerSummary === "string") {
    parsed.answerSummary = remapValueRefsInString(parsed.answerSummary, checkIdMap);
  }

  await writeFile(proposalPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
}

/**
 * Enforces target-mode invariants on a worker's staged `proposal.json` before ingestion:
 * - Workers cannot arbitrarily reword, retire, or alter existing evidence on `targetClaimId`.
 * - When `options.allowTargetRecovery` is true (Finding Detail Ask with `focusClaimId`), allows
 *   recovery `reword-claim` (migrating live value refs to a replacement check linked to `targetClaimId`)
 *   and recovery `remove-evidence` (stale/failed/source-removed checks, obsolete primary/replication
 *   when a healthy replacement is linked, or obsolete stress tests targeting a stale/removed/design-less/
 *   obsolete primary), while continuing to drop unrelated edits.
 * - Allows at most 1 genuine side `add-claim` per worker with `proposedExplainsClaimId === targetClaimId`;
 *   drops duplicate `add-claim` cards that restate the target claim.
 * - Any check that does not link `targetClaimId` (and does not intentionally target a kept side discovery)
 *   is attached directly to `targetClaimId` with `plannedRole`.
 */
async function prepareTargetModeWorkerProposal(
  stagingDir: string,
  targetClaimId: string,
  plannedRole?: PlannedTestRole,
  allowedExistingClaimIds?: ReadonlySet<string>,
  options?: { allowTargetRecovery?: boolean; projectDir?: string },
): Promise<{ reportedNeedsData?: string }> {
  let proposalPath: string;
  try {
    proposalPath = await resolveNonSymlinkFileInside(stagingDir, PROPOSAL_FILE, PROPOSAL_FILE);
  } catch {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(proposalPath, "utf8"));
  } catch {
    return {};
  }
  if (!isPlainObject(parsed)) return {};

  let modified = false;
  let reportedNeedsData: string | undefined;
  const keptSideClaimIds = new Set<string>();
  const keptSideCheckIds = new Set<string>();
  const droppedAddClaimIds = new Set<string>();
  const droppedRivalClaimIds = new Set<string>();
  const droppedRivalCheckIds = new Set<string>();

  const collectProposedEvidenceCheckIds = (rawChange: Record<string, unknown>, dest: Set<string>): void => {
    if (!Array.isArray(rawChange.proposedEvidence)) return;
    for (const ev of rawChange.proposedEvidence) {
      if (isPlainObject(ev) && typeof ev.checkId === "string" && ev.checkId.trim().length > 0) {
        dest.add(ev.checkId.trim());
      }
    }
  };

  const captureNeedsData = (rawChange: Record<string, unknown>): void => {
    if (reportedNeedsData !== undefined) return;
    if (typeof rawChange.proposedNeedsData !== "string") return;
    const trimmed = rawChange.proposedNeedsData.trim();
    if (trimmed.length < 10 || trimmed.length > 300) return;
    const refs = parseValueRefs(trimmed);
    if (refs.malformedRefs.length === 0 && refs.refs.length === 0) {
      reportedNeedsData = trimmed;
    }
  };

  const isValidCheckRole = (val: unknown): val is CheckRole =>
    typeof val === "string" && VALID_CHECK_ROLES.has(val);

  // Build projected pre-ingestion recovery context when Finding Detail Ask (`focusClaimId`) is active,
  // including any healthy staged checks in `parsed.checks` that will attach to `targetClaimId`.
  let recoveryCtx:
    | {
        projectedClaim: Claim;
        projectedProject: DraftProject;
        staleCheckIds: Set<string>;
        newlyStagedCheckIds: Set<string>;
        migratedCheckIds: Set<string>;
        batchRemoveTargets: Set<string>;
        effectivePendingRemoveTargets: Set<string>;
      }
    | undefined;
  if (options?.allowTargetRecovery === true && options.projectDir !== undefined) {
    try {
      const currentProject = await readProject(options.projectDir);
      const existingTargetClaim = currentProject.claims.find(
        (c) => c.id === targetClaimId && c.retiredAt === undefined,
      );
      if (existingTargetClaim !== undefined) {
        const onDiskHashes = await readOnDiskCheckHashes(options.projectDir, currentProject);
        const evaluatedNow = evaluateProject(currentProject, onDiskHashes);
        const staleCheckIds = new Set<string>();
        for (const [cid, freshness] of Object.entries(evaluatedNow.checkFreshness)) {
          if (freshness.isStale) staleCheckIds.add(cid);
        }

        // Identify checks explicitly reserved for dropped rival add-claims so they are never treated
        // as replacements for `targetClaimId`.
        const preDroppedRivalClaimIds = new Set<string>();
        const preDroppedRivalCheckIds = new Set<string>();
        const preKeptSideClaimIds = new Set<string>();
        const preKeptSideCheckIds = new Set<string>();
        if (Array.isArray(parsed.changes)) {
          for (const rc of parsed.changes) {
            if (!isPlainObject(rc) || rc.kind !== "add-claim") continue;
            const cid = typeof rc.claimId === "string" ? rc.claimId.trim() : "";
            const explains =
              typeof rc.proposedExplainsClaimId === "string" ? rc.proposedExplainsClaimId.trim() : undefined;
            const competingGroup =
              typeof rc.proposedCompetingGroupId === "string" ? rc.proposedCompetingGroupId.trim() : undefined;
            if (explains === targetClaimId && cid.length > 0) {
              preKeptSideClaimIds.add(cid);
              collectProposedEvidenceCheckIds(rc, preKeptSideCheckIds);
            } else if (cid.length > 0 && (explains === targetClaimId || competingGroup !== undefined)) {
              preDroppedRivalClaimIds.add(cid);
              collectProposedEvidenceCheckIds(rc, preDroppedRivalCheckIds);
            }
          }
        }

        const projectedChecks: Record<string, Check> = { ...currentProject.checks };
        const projectedEvidence: ClaimEvidenceLink[] = [...existingTargetClaim.evidence];
        const projectedEvidenceIds = new Set(projectedEvidence.map((e) => e.checkId));
        const preExistingEvidenceIds = new Set(projectedEvidenceIds);
        const newlyStagedCheckIds = new Set<string>();

        if (Array.isArray(parsed.checks)) {
          for (const rawCheck of parsed.checks) {
            if (!isPlainObject(rawCheck)) continue;
            const rawCheckId = typeof rawCheck.id === "string" ? rawCheck.id.trim() : "";
            if (rawCheckId.length === 0) continue;
            const rawKind = rawCheck.kind;
            if (rawKind !== "data" && rawKind !== "passage") continue;
            const rawVerdict = typeof rawCheck.verdict === "string" ? rawCheck.verdict : "supports";
            if (rawVerdict === "failed" || rawVerdict === "stale") continue;

            const targetIds = new Set<string>();
            let explicitTargetLinkRole: CheckRole | undefined;
            if (Array.isArray(rawCheck.targetClaimIds)) {
              for (const cid of rawCheck.targetClaimIds) {
                if (typeof cid === "string" && cid.trim().length > 0) targetIds.add(cid.trim());
              }
            }
            if (Array.isArray(rawCheck.targetLinks)) {
              for (const link of rawCheck.targetLinks) {
                if (isPlainObject(link) && typeof link.claimId === "string" && link.claimId.trim().length > 0) {
                  const trimmedCid = link.claimId.trim();
                  targetIds.add(trimmedCid);
                  if (trimmedCid === targetClaimId && isValidCheckRole(link.role)) {
                    explicitTargetLinkRole = link.role;
                  }
                }
              }
            }

            const exclusivelyDroppedRival =
              (targetIds.size > 0 &&
                !targetIds.has(targetClaimId) &&
                Array.from(targetIds).every((cid) => preDroppedRivalClaimIds.has(cid))) ||
              (targetIds.size === 0 &&
                preDroppedRivalCheckIds.has(rawCheckId) &&
                !preKeptSideCheckIds.has(rawCheckId));
            if (exclusivelyDroppedRival) continue;

            const linksKeptSide =
              Array.from(targetIds).some((cid) => preKeptSideClaimIds.has(cid)) ||
              preKeptSideCheckIds.has(rawCheckId);
            const linksTarget = targetIds.has(targetClaimId) || !linksKeptSide;
            if (!linksTarget) continue;

            const resolvedRole: CheckRole =
              explicitTargetLinkRole ??
              (isValidCheckRole(rawCheck.role) ? rawCheck.role : plannedRole ?? "primary");
            if (!Object.hasOwn(projectedChecks, rawCheckId)) {
              const placeholderCheck: Check = {
                id: rawCheckId,
                kind: rawKind,
                title: typeof rawCheck.title === "string" ? rawCheck.title : rawCheckId,
                role: resolvedRole,
                verdict: "supports",
                summary: typeof rawCheck.summary === "string" ? rawCheck.summary : rawCheckId,
                declaredInputs: Array.isArray(rawCheck.declaredInputs)
                  ? rawCheck.declaredInputs.filter((x): x is string => typeof x === "string")
                  : [],
                dataUnit: {
                  unitIds: [],
                  inputHashes: [],
                  derivedFromHashes: [],
                  cohortIds: [],
                  rowFingerprintCounts: {},
                },
                ...(rawKind === "data" &&
                isPlainObject(rawCheck.design) &&
                typeof rawCheck.design.input_csv === "string" &&
                typeof rawCheck.design.value_column === "string" &&
                isPlainObject(rawCheck.design.comparison)
                  ? { design: rawCheck.design as unknown as CheckDesign }
                  : {}),
                ...(typeof rawCheck.supersedesCheckId === "string" && rawCheck.supersedesCheckId.trim().length > 0
                  ? { supersedesCheckId: rawCheck.supersedesCheckId.trim() }
                  : {}),
                authoredBy: { actor: "agent" },
                createdAt: currentProject.updatedAt,
              };
              projectedChecks[rawCheckId] = placeholderCheck;
            }
            if (!projectedEvidenceIds.has(rawCheckId)) {
              projectedEvidence.push({ checkId: rawCheckId, role: resolvedRole });
              projectedEvidenceIds.add(rawCheckId);
            }
            if (!preExistingEvidenceIds.has(rawCheckId)) {
              newlyStagedCheckIds.add(rawCheckId);
            }
          }
        }

        const projectedClaim: Claim = { ...existingTargetClaim, evidence: projectedEvidence };
        const projectedProject: DraftProject = { ...currentProject, checks: projectedChecks };
        const projectedLinkedCheckIds = new Set(projectedClaim.evidence.map((e) => e.checkId));
        const projectedLinkedRolesByCheckId = new Map(
          projectedClaim.evidence.map((e) => [e.checkId, e.role] as const),
        );
        const migratedCheckIds = new Set<string>();
        if (Array.isArray(parsed.changes)) {
          for (const rc of parsed.changes) {
            if (
              isPlainObject(rc) &&
              rc.kind === "reword-claim" &&
              typeof rc.claimId === "string" &&
              rc.claimId.trim() === targetClaimId &&
              typeof rc.proposedText === "string"
            ) {
              for (const migratedId of getMigratedLiveRefCheckIds(
                projectedClaim.text,
                rc.proposedText,
                projectedLinkedCheckIds,
                projectedProject.checks,
                {
                  replacementCheckIds: newlyStagedCheckIds,
                  linkedRolesByCheckId: projectedLinkedRolesByCheckId,
                },
              )) {
                migratedCheckIds.add(migratedId);
              }
            }
          }
        }

        const existingPendingRemoveTargets = new Set<string>();
        for (const item of currentProject.trackedChanges) {
          if (
            item.status === "pending" &&
            item.kind === "remove-evidence" &&
            item.claimId === targetClaimId &&
            item.targetCheckId !== undefined
          ) {
            existingPendingRemoveTargets.add(item.targetCheckId);
          }
        }
        const batchRemoveTargets = new Set<string>(existingPendingRemoveTargets);
        if (Array.isArray(parsed.changes)) {
          for (const rc of parsed.changes) {
            if (
              isPlainObject(rc) &&
              rc.kind === "remove-evidence" &&
              typeof rc.claimId === "string" &&
              rc.claimId.trim() === targetClaimId &&
              typeof rc.targetCheckId === "string" &&
              rc.targetCheckId.trim().length > 0
            ) {
              batchRemoveTargets.add(rc.targetCheckId.trim());
            }
          }
        }

        // Pass 1: confirm valid primary/replication removals using `batchRemoveTargets` (so two simultaneous
        // removals cannot justify each other), then expose confirmed primary removals to dependent stress tests.
        const effectivePendingRemoveTargets = new Set<string>(existingPendingRemoveTargets);
        if (Array.isArray(parsed.changes)) {
          for (const rc of parsed.changes) {
            if (
              !isPlainObject(rc) ||
              rc.kind !== "remove-evidence" ||
              typeof rc.claimId !== "string" ||
              rc.claimId.trim() !== targetClaimId ||
              typeof rc.targetCheckId !== "string"
            ) {
              continue;
            }
            const tCheckId = rc.targetCheckId.trim();
            const link = projectedClaim.evidence.find((e) => e.checkId === tCheckId);
            if (
              link !== undefined &&
              (link.role === "primary" || link.role === "replication") &&
              isReviewableEvidenceRemoval(
                projectedClaim,
                tCheckId,
                projectedProject,
                staleCheckIds,
                batchRemoveTargets,
                {
                  allowHealthyContextRemoval: false,
                  replacementCheckIds: newlyStagedCheckIds,
                  migratedCheckIds,
                },
              )
            ) {
              effectivePendingRemoveTargets.add(tCheckId);
            }
          }
        }

        recoveryCtx = {
          projectedClaim,
          projectedProject,
          staleCheckIds,
          newlyStagedCheckIds,
          migratedCheckIds,
          batchRemoveTargets,
          effectivePendingRemoveTargets,
        };
      }
    } catch {
      recoveryCtx = undefined;
    }
  }

  if (Array.isArray(parsed.changes)) {
    const nextChanges: unknown[] = [];
    for (const rawChange of parsed.changes) {
      if (!isPlainObject(rawChange)) continue;
      const kind = typeof rawChange.kind === "string" ? rawChange.kind : "";
      const claimId = typeof rawChange.claimId === "string" ? rawChange.claimId.trim() : "";

      if (claimId === targetClaimId && kind !== "add-claim") {
        let allowedTargetRecovery = false;
        if (recoveryCtx !== undefined && (kind === "reword-claim" || kind === "remove-evidence")) {
          const tCheckId = typeof rawChange.targetCheckId === "string" ? rawChange.targetCheckId.trim() : undefined;
          const targetLink =
            tCheckId !== undefined
              ? recoveryCtx.projectedClaim.evidence.find((e) => e.checkId === tCheckId)
              : undefined;
          const removeSetForChange =
            kind === "remove-evidence" &&
            targetLink !== undefined &&
            (targetLink.role === "primary" || targetLink.role === "replication")
              ? recoveryCtx.batchRemoveTargets
              : recoveryCtx.effectivePendingRemoveTargets;
          allowedTargetRecovery = isRecoveryChangeForClaim(
            {
              kind,
              claimId,
              ...(typeof rawChange.proposedText === "string" ? { proposedText: rawChange.proposedText } : {}),
              ...(tCheckId !== undefined ? { targetCheckId: tCheckId } : {}),
            },
            recoveryCtx.projectedClaim,
            recoveryCtx.projectedProject,
            recoveryCtx.staleCheckIds,
            removeSetForChange,
            {
              replacementCheckIds: recoveryCtx.newlyStagedCheckIds,
              migratedCheckIds: recoveryCtx.migratedCheckIds,
            },
          );
        }
        if (allowedTargetRecovery) {
          nextChanges.push(rawChange);
          continue;
        }
        // Workers in target mode cannot arbitrarily reword, retire, or alter targetClaimId directly,
        // but preserve any reported proposedNeedsData so missing-data outcomes are never dropped.
        captureNeedsData(rawChange);
        modified = true;
        continue;
      }

      if (kind !== "add-claim" && allowedExistingClaimIds !== undefined && claimId.length > 0 && !allowedExistingClaimIds.has(claimId)) {
        // Strip edits targeting existing claims outside the active question scope.
        modified = true;
        continue;
      }

      if (kind === "add-claim") {
        const explains =
          typeof rawChange.proposedExplainsClaimId === "string"
            ? rawChange.proposedExplainsClaimId.trim()
            : undefined;
        const competingGroup =
          typeof rawChange.proposedCompetingGroupId === "string"
            ? rawChange.proposedCompetingGroupId.trim()
            : undefined;
        const isRivalOrExplanation = explains === targetClaimId || competingGroup !== undefined;
        if (explains === targetClaimId && claimId.length > 0) {
          // Keep rival/explanation add-claims explaining targetClaimId so competing rival sets stay intact.
          keptSideClaimIds.add(claimId);
          collectProposedEvidenceCheckIds(rawChange, keptSideCheckIds);
          nextChanges.push(rawChange);
        } else {
          captureNeedsData(rawChange);
          if (claimId.length > 0) {
            droppedAddClaimIds.add(claimId);
            if (isRivalOrExplanation) {
              droppedRivalClaimIds.add(claimId);
              collectProposedEvidenceCheckIds(rawChange, droppedRivalCheckIds);
            }
          }
          modified = true;
        }
        continue;
      }

      nextChanges.push(rawChange);
    }
    if (nextChanges.length !== parsed.changes.length) {
      parsed.changes = nextChanges;
      modified = true;
    }
  }

  const isDisallowedLinkTarget = (cid: string): boolean => {
    if (droppedAddClaimIds.has(cid)) return true;
    if (
      allowedExistingClaimIds !== undefined &&
      cid !== targetClaimId &&
      !keptSideClaimIds.has(cid) &&
      !allowedExistingClaimIds.has(cid)
    ) {
      return true;
    }
    return false;
  };

  if (Array.isArray(parsed.checks)) {
    interface SurvivingCheckEntry {
      rawCheck: Record<string, unknown>;
      linksTarget: boolean;
      linksKeptSide: boolean;
      targetsOrDefaultsToTarget: boolean;
    }

    const survivingEntries: SurvivingCheckEntry[] = [];
    for (let checkIdx = 0; checkIdx < parsed.checks.length; checkIdx += 1) {
      const rawCheck = parsed.checks[checkIdx];
      if (!isPlainObject(rawCheck)) continue;

      const originalIds = new Set<string>();
      if (Array.isArray(rawCheck.targetClaimIds)) {
        for (const cid of rawCheck.targetClaimIds) {
          if (typeof cid === "string" && cid.trim().length > 0) {
            originalIds.add(cid.trim());
          }
        }
      }
      if (Array.isArray(rawCheck.targetLinks)) {
        for (const link of rawCheck.targetLinks) {
          if (isPlainObject(link) && typeof link.claimId === "string" && link.claimId.trim().length > 0) {
            originalIds.add(link.claimId.trim());
          }
        }
      }

      // Never discard a rival claim while silently reassigning its check to targetClaimId.
      const rawCheckId = typeof rawCheck.id === "string" ? rawCheck.id.trim() : "";
      const exclusivelyTargetedDroppedRival =
        (originalIds.size > 0 &&
          !originalIds.has(targetClaimId) &&
          Array.from(originalIds).every((cid) => droppedRivalClaimIds.has(cid))) ||
        (originalIds.size === 0 &&
          rawCheckId.length > 0 &&
          droppedRivalCheckIds.has(rawCheckId) &&
          !keptSideCheckIds.has(rawCheckId));
      if (exclusivelyTargetedDroppedRival) {
        modified = true;
        continue;
      }

      if (Array.isArray(rawCheck.targetClaimIds)) {
        const filteredIds = rawCheck.targetClaimIds.filter(
          (cid) => !(typeof cid === "string" && isDisallowedLinkTarget(cid.trim())),
        );
        if (filteredIds.length !== rawCheck.targetClaimIds.length) {
          rawCheck.targetClaimIds = filteredIds;
          modified = true;
        }
      }
      if (Array.isArray(rawCheck.targetLinks)) {
        const filteredLinks = rawCheck.targetLinks.filter(
          (link) =>
            !(
              isPlainObject(link) &&
              typeof link.claimId === "string" &&
              isDisallowedLinkTarget(link.claimId.trim())
            ),
        );
        if (filteredLinks.length !== rawCheck.targetLinks.length) {
          rawCheck.targetLinks = filteredLinks;
          modified = true;
        }
      }

      const existingIds = new Set<string>();
      if (Array.isArray(rawCheck.targetClaimIds)) {
        for (const cid of rawCheck.targetClaimIds) {
          if (typeof cid === "string" && cid.trim().length > 0) {
            existingIds.add(cid.trim());
          }
        }
      }
      if (Array.isArray(rawCheck.targetLinks)) {
        for (const link of rawCheck.targetLinks) {
          if (isPlainObject(link) && typeof link.claimId === "string" && link.claimId.trim().length > 0) {
            existingIds.add(link.claimId.trim());
          }
        }
      }

      const linksTarget = existingIds.has(targetClaimId);
      const linksKeptSide =
        Array.from(existingIds).some((cid) => keptSideClaimIds.has(cid)) ||
        (rawCheckId.length > 0 && keptSideCheckIds.has(rawCheckId));
      survivingEntries.push({
        rawCheck,
        linksTarget,
        linksKeptSide,
        targetsOrDefaultsToTarget: linksTarget || !linksKeptSide,
      });
    }

    // Identify which single surviving check targeting (or defaulting to) `targetClaimId` implements
    // `plannedRole` (if any), so dropped rival checks and kept side-explanation checks never consume it,
    // and an explicit "control", "break-it", or "context" check is NEVER promoted to "primary" by position.
    const isProtectedNonPrimaryRole = (role: unknown): boolean =>
      role === "control" || role === "break-it" || role === "context";
    const hasProtectedTargetLinkRole = (rawCheck: Record<string, unknown>): boolean => {
      if (!Array.isArray(rawCheck.targetLinks)) return false;
      return rawCheck.targetLinks.some(
        (link) =>
          isPlainObject(link) &&
          typeof link.claimId === "string" &&
          link.claimId.trim() === targetClaimId &&
          isProtectedNonPrimaryRole(link.role),
      );
    };
    let plannedRoleCheckIndex = -1;
    if (plannedRole !== undefined) {
      for (let idx = 0; idx < survivingEntries.length; idx += 1) {
        const entry = survivingEntries[idx]!;
        if (!entry.targetsOrDefaultsToTarget) continue;
        if (entry.rawCheck.role === plannedRole) {
          if (plannedRole === "primary" && hasProtectedTargetLinkRole(entry.rawCheck)) continue;
          plannedRoleCheckIndex = idx;
          break;
        }
      }
      if (plannedRoleCheckIndex === -1) {
        for (let idx = 0; idx < survivingEntries.length; idx += 1) {
          const entry = survivingEntries[idx]!;
          if (!entry.targetsOrDefaultsToTarget) continue;
          const rawRole = entry.rawCheck.role;
          if (!isValidCheckRole(rawRole)) {
            if (plannedRole === "primary" && hasProtectedTargetLinkRole(entry.rawCheck)) continue;
            plannedRoleCheckIndex = idx;
            break;
          }
          // Allow planned "control" / "break-it" tests to demote a default/misdeclared "primary" check,
          // but never override an explicit "control", "break-it", or "context" role to "primary".
          if (plannedRole !== "primary" && rawRole === "primary") {
            plannedRoleCheckIndex = idx;
            break;
          }
        }
      }
    }

    const survivingChecks: unknown[] = [];
    for (let entryIdx = 0; entryIdx < survivingEntries.length; entryIdx += 1) {
      const { rawCheck, linksTarget, linksKeptSide } = survivingEntries[entryIdx]!;
      const enforcedRoleForCheck: CheckRole | undefined =
        plannedRole !== undefined && entryIdx === plannedRoleCheckIndex ? plannedRole : undefined;
      const declaredCheckRole: CheckRole = isValidCheckRole(rawCheck.role) ? rawCheck.role : "primary";

      if (linksTarget) {
        // Apply plannedRole ONLY to the check implementing that planned test; preserve every valid
        // declared role ("primary" | "replication" | "control" | "break-it" | "context") otherwise.
        const resolvedRole: CheckRole = enforcedRoleForCheck ?? declaredCheckRole;
        const checkRole: CheckRole = declaredCheckRole;
        const nextLinks: Array<Record<string, unknown>> = [];
        let linksChanged = false;
        let sawTargetLink = false;

        if (Array.isArray(rawCheck.targetLinks)) {
          for (const link of rawCheck.targetLinks) {
            if (!isPlainObject(link)) continue;
            if (typeof link.claimId === "string" && link.claimId.trim() === targetClaimId) {
              sawTargetLink = true;
              const canEnforceOnLink =
                enforcedRoleForCheck !== undefined &&
                !(enforcedRoleForCheck === "primary" && isProtectedNonPrimaryRole(link.role));
              const effectiveLinkRole: CheckRole = canEnforceOnLink
                ? enforcedRoleForCheck
                : isValidCheckRole(link.role)
                  ? link.role
                  : resolvedRole;
              if (link.role !== effectiveLinkRole) {
                nextLinks.push({ ...link, claimId: targetClaimId, role: effectiveLinkRole });
                linksChanged = true;
              } else {
                nextLinks.push(link);
              }
            } else {
              nextLinks.push(link);
            }
          }
        }
        if (Array.isArray(rawCheck.targetClaimIds)) {
          for (const cid of rawCheck.targetClaimIds) {
            if (typeof cid !== "string" || cid.trim().length === 0) continue;
            const trimmedCid = cid.trim();
            if (trimmedCid === targetClaimId) {
              if (!sawTargetLink) {
                sawTargetLink = true;
                nextLinks.push({ claimId: targetClaimId, role: resolvedRole });
                linksChanged = true;
              }
            } else if (!nextLinks.some((l) => typeof l.claimId === "string" && l.claimId.trim() === trimmedCid)) {
              nextLinks.push({ claimId: trimmedCid, role: checkRole });
              linksChanged = true;
            }
          }
        }

        if (linksChanged || rawCheck.targetClaimIds !== undefined) {
          delete rawCheck.targetClaimIds;
          rawCheck.targetLinks = nextLinks;
          modified = true;
        }
        if (enforcedRoleForCheck !== undefined && rawCheck.role !== enforcedRoleForCheck) {
          rawCheck.role = enforcedRoleForCheck;
          modified = true;
        }
      } else if (!linksKeptSide) {
        const resolvedRole: CheckRole = enforcedRoleForCheck ?? declaredCheckRole;
        const nextLinks: Array<Record<string, unknown>> = [];
        const checkRole: CheckRole = declaredCheckRole;
        if (Array.isArray(rawCheck.targetLinks)) {
          for (const link of rawCheck.targetLinks) {
            if (isPlainObject(link)) nextLinks.push(link);
          }
        } else if (Array.isArray(rawCheck.targetClaimIds)) {
          for (const cid of rawCheck.targetClaimIds) {
            if (typeof cid === "string" && cid.trim().length > 0) {
              nextLinks.push({ claimId: cid.trim(), role: checkRole });
            }
          }
        }
        nextLinks.push({ claimId: targetClaimId, role: resolvedRole });
        delete rawCheck.targetClaimIds;
        rawCheck.targetLinks = nextLinks;
        if (enforcedRoleForCheck !== undefined && rawCheck.role !== enforcedRoleForCheck) {
          rawCheck.role = enforcedRoleForCheck;
        }
        modified = true;
      }

      survivingChecks.push(rawCheck);
    }
    if (survivingChecks.length !== parsed.checks.length) {
      parsed.checks = survivingChecks;
      modified = true;
    }
  }

  if (modified) {
    await writeFile(proposalPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
  }
  return reportedNeedsData !== undefined ? { reportedNeedsData } : {};
}

function buildDirectionRepairPrompt(
  stagingRelDir: string,
  itemErrors: readonly ProposalItemError[],
  originalInstruction: string,
): string {
  return [
    "Your previous direction-check proposal had validation errors.",
    "This repair turn runs in a fresh conversation against the same workspace.",
    `Fix the issues below and rewrite ${stagingRelDir}/${PROPOSAL_FILE}.`,
    "Do NOT write Python scripts and do NOT propose `checks` or `changes`.",
    "",
    "Validation errors (JSON):",
    JSON.stringify(itemErrors, null, 2),
    "",
    "Original task and protocol instructions:",
    originalInstruction,
  ].join("\n");
}

export interface DirectionProposalValidationResult {
  overviewSummary?: string;
  validQuestions: DirectionQuestion[];
  itemErrors: ProposalItemError[];
}

function validateDirectionTextRefs(text: string, label: string): string | undefined {
  const parsedRefs = parseValueRefs(text);
  if (parsedRefs.malformedRefs.length > 0) {
    const firstBad = parsedRefs.malformedRefs[0]!;
    return `${label} contains malformed placeholder "${firstBad.raw}": ${firstBad.reason}`;
  }
  if (parsedRefs.refs.length > 0) {
    const firstRef = parsedRefs.refs[0]!;
    return `${label} must not contain live value placeholder "${firstRef.raw}"`;
  }
  return undefined;
}

/**
 * Validates a direction-grill proposal.json against strict anti-filler, length, option,
 * effect, and exact file/column grounding rules.
 */
export function validateDirectionProposalDocument(
  project: DraftProject,
  rawDoc: unknown,
  sources: readonly V2SourceInfo[],
  csvProfiles: readonly CsvProfile[],
): DirectionProposalValidationResult {
  if (!isPlainObject(rawDoc)) {
    return {
      validQuestions: [],
      itemErrors: [{ itemRef: PROPOSAL_FILE, error: "proposal.json must contain a JSON object" }],
    };
  }

  const itemErrors: ProposalItemError[] = [];
  let hasForbiddenPayload = false;

  if (rawDoc.checks !== undefined && (!Array.isArray(rawDoc.checks) || rawDoc.checks.length > 0)) {
    hasForbiddenPayload = true;
    itemErrors.push({
      itemRef: `${PROPOSAL_FILE}.checks`,
      error: "Direction check proposals must not include checks (omit checks or pass []).",
    });
  }
  if (rawDoc.changes !== undefined && (!Array.isArray(rawDoc.changes) || rawDoc.changes.length > 0)) {
    hasForbiddenPayload = true;
    itemErrors.push({
      itemRef: `${PROPOSAL_FILE}.changes`,
      error: "Direction check proposals must not include changes (omit changes or pass []).",
    });
  }

  let overviewSummary: string | undefined;
  if (rawDoc.overviewSummary !== undefined && rawDoc.overviewSummary !== null) {
    if (typeof rawDoc.overviewSummary !== "string") {
      itemErrors.push({
        itemRef: `${PROPOSAL_FILE}.overviewSummary`,
        error: "proposal.json overviewSummary must be a string",
      });
    } else {
      const trimmed = rawDoc.overviewSummary.trim();
      if (trimmed.length === 0) {
        itemErrors.push({
          itemRef: `${PROPOSAL_FILE}.overviewSummary`,
          error: "Direction check requires a non-empty overviewSummary (2 to 3 plain sentences).",
        });
      } else {
        const refError = validateDirectionTextRefs(trimmed, `${PROPOSAL_FILE}.overviewSummary`);
        if (refError !== undefined) {
          itemErrors.push({ itemRef: `${PROPOSAL_FILE}.overviewSummary`, error: refError });
        } else {
          overviewSummary = trimmed;
        }
      }
    }
  } else {
    itemErrors.push({
      itemRef: `${PROPOSAL_FILE}.overviewSummary`,
      error: "Direction check requires a non-empty overviewSummary (2 to 3 plain sentences).",
    });
  }

  // Exact case-insensitive grounding lookup built from actual source filenames, basenames, and CSV/TSV columns.
  const validGroundingSet = new Set<string>();
  const addGroundingName = (raw: string): void => {
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      validGroundingSet.add(trimmed.toLowerCase());
    }
  };
  for (const source of sources) {
    addGroundingName(source.name);
    addGroundingName(path.posix.basename(source.name.replaceAll("\\", "/")));
    for (const col of source.columns ?? []) {
      addGroundingName(col);
    }
  }
  for (const profile of csvProfiles) {
    addGroundingName(profile.fileName);
    addGroundingName(path.posix.basename(profile.fileName.replaceAll("\\", "/")));
    for (const col of profile.columns) {
      addGroundingName(col.name);
    }
  }

  const isBlankQuestion = project.question.trim().length === 0;
  let validQuestions: DirectionQuestion[] = [];

  if (!Array.isArray(rawDoc.directionQuestions)) {
    itemErrors.push({
      itemRef: `${PROPOSAL_FILE}.directionQuestions`,
      error: isBlankQuestion
        ? "proposal.json directionQuestions must be an array with exactly 1 sets-question"
        : "proposal.json directionQuestions must be an array of 0 to 3 focus questions",
    });
  } else {
    const rawQuestions = rawDoc.directionQuestions as unknown[];
    if (isBlankQuestion && rawQuestions.length === 0) {
      itemErrors.push({
        itemRef: `${PROPOSAL_FILE}.directionQuestions`,
        error: "When project.question is blank, directionQuestions must contain exactly 1 sets-question",
      });
    } else if (isBlankQuestion && rawQuestions.length > 1) {
      itemErrors.push({
        itemRef: `${PROPOSAL_FILE}.directionQuestions`,
        error: `When project.question is blank, directionQuestions must contain exactly 1 question (got ${rawQuestions.length}); follow-up focus questions are asked after the main question is chosen`,
      });
    } else if (!isBlankQuestion && rawQuestions.length > MAX_DIRECTION_QUESTIONS) {
      itemErrors.push({
        itemRef: `${PROPOSAL_FILE}.directionQuestions`,
        error: `directionQuestions must contain at most ${MAX_DIRECTION_QUESTIONS} questions (got ${rawQuestions.length})`,
      });
    }

    const seenQuestionIds = new Set<string>();
    const limit = isBlankQuestion
      ? Math.min(rawQuestions.length, 1)
      : Math.min(rawQuestions.length, MAX_DIRECTION_QUESTIONS);
    for (let i = 0; i < limit; i += 1) {
      const rawQ = rawQuestions[i];
      const qRef = `${PROPOSAL_FILE}.directionQuestions[${i}]`;
      if (!isPlainObject(rawQ)) {
        itemErrors.push({ itemRef: qRef, error: `${qRef} must be an object` });
        continue;
      }

      if (typeof rawQ.id !== "string" || rawQ.id.trim().length === 0) {
        itemErrors.push({ itemRef: qRef, error: `${qRef}.id must be a non-empty string` });
        continue;
      }
      const qId = rawQ.id.trim();
      const qIdKey = qId.toLowerCase();
      if (seenQuestionIds.has(qIdKey)) {
        itemErrors.push({ itemRef: qRef, error: `Duplicate direction question id "${qId}"` });
        continue;
      }

      if (typeof rawQ.prompt !== "string" || rawQ.prompt.trim().length === 0) {
        itemErrors.push({ itemRef: qRef, error: `${qRef}.prompt must be a non-empty string` });
        continue;
      }
      const prompt = rawQ.prompt.trim();
      if (prompt.length > MAX_DIRECTION_PROMPT_LENGTH) {
        itemErrors.push({
          itemRef: qRef,
          error: `${qRef}.prompt exceeds ${MAX_DIRECTION_PROMPT_LENGTH} characters (got ${prompt.length})`,
        });
        continue;
      }
      const promptRefError = validateDirectionTextRefs(prompt, `${qRef}.prompt`);
      if (promptRefError !== undefined) {
        itemErrors.push({ itemRef: qRef, error: promptRefError });
        continue;
      }

      if (typeof rawQ.effect !== "string" || !VALID_DIRECTION_EFFECTS.has(rawQ.effect)) {
        itemErrors.push({
          itemRef: qRef,
          error: `${qRef}.effect must be "sets-question" or "focus" (got "${String(rawQ.effect)}")`,
        });
        continue;
      }
      const effect = rawQ.effect as DirectionQuestionEffect;
      if (!isBlankQuestion && effect === "sets-question") {
        itemErrors.push({
          itemRef: qRef,
          error: `${qRef}.effect "sets-question" is not allowed when the scientist already typed a research question`,
        });
        continue;
      }
      if (isBlankQuestion && i === 0 && effect !== "sets-question") {
        itemErrors.push({
          itemRef: qRef,
          error: 'When project.question is blank, directionQuestions[0].effect must be "sets-question"',
        });
        continue;
      }
      if (isBlankQuestion && i > 0 && effect === "sets-question") {
        itemErrors.push({
          itemRef: qRef,
          error: `${qRef}.effect "sets-question" is only allowed on question 1 (directionQuestions[0])`,
        });
        continue;
      }

      if (!Array.isArray(rawQ.groundedIn) || rawQ.groundedIn.length === 0) {
        itemErrors.push({
          itemRef: qRef,
          error: `${qRef}.groundedIn must be a non-empty array of exact source filenames or CSV/TSV column names`,
        });
        continue;
      }
      const normalizedGrounded: string[] = [];
      const seenGrounded = new Set<string>();
      let groundingError: string | undefined;
      for (let gi = 0; gi < rawQ.groundedIn.length; gi += 1) {
        const entry = rawQ.groundedIn[gi];
        if (typeof entry !== "string" || entry.trim().length === 0) {
          groundingError = `${qRef}.groundedIn[${gi}] must be a non-empty string`;
          break;
        }
        const trimmed = entry.trim();
        const key = trimmed.toLowerCase();
        if (!validGroundingSet.has(key)) {
          groundingError = `${qRef}.groundedIn[${gi}] ("${trimmed}") does not match any source filename or CSV/TSV column in this project`;
          break;
        }
        if (!seenGrounded.has(key)) {
          seenGrounded.add(key);
          normalizedGrounded.push(trimmed);
        }
      }
      if (groundingError !== undefined || normalizedGrounded.length === 0) {
        itemErrors.push({
          itemRef: qRef,
          error: groundingError ?? `${qRef}.groundedIn must contain at least one valid source filename or column name`,
        });
        continue;
      }

      if (
        !Array.isArray(rawQ.options) ||
        rawQ.options.length < MIN_DIRECTION_OPTIONS ||
        rawQ.options.length > MAX_DIRECTION_OPTIONS
      ) {
        itemErrors.push({
          itemRef: qRef,
          error: `${qRef}.options must contain ${MIN_DIRECTION_OPTIONS} to ${MAX_DIRECTION_OPTIONS} choices`,
        });
        continue;
      }
      const normalizedOptions: DirectionOption[] = [];
      const seenOptIds = new Set<string>();
      let recommendedCount = 0;
      let optionError: string | undefined;
      for (let oi = 0; oi < rawQ.options.length; oi += 1) {
        const rawOpt = rawQ.options[oi];
        const optRef = `${qRef}.options[${oi}]`;
        if (!isPlainObject(rawOpt)) {
          optionError = `${optRef} must be an object`;
          break;
        }
        if (typeof rawOpt.id !== "string" || rawOpt.id.trim().length === 0) {
          optionError = `${optRef}.id must be a non-empty string`;
          break;
        }
        const optId = rawOpt.id.trim();
        const optIdKey = optId.toLowerCase();
        if (seenOptIds.has(optIdKey)) {
          optionError = `Duplicate option id "${optId}" in ${qRef}.options`;
          break;
        }
        seenOptIds.add(optIdKey);
        if (typeof rawOpt.label !== "string" || rawOpt.label.trim().length === 0) {
          optionError = `${optRef}.label must be a non-empty string`;
          break;
        }
        const label = rawOpt.label.trim();
        if (label.length > MAX_DIRECTION_OPTION_LABEL_LENGTH) {
          optionError = `${optRef}.label exceeds ${MAX_DIRECTION_OPTION_LABEL_LENGTH} characters (got ${label.length})`;
          break;
        }
        const labelRefError = validateDirectionTextRefs(label, `${optRef}.label`);
        if (labelRefError !== undefined) {
          optionError = labelRefError;
          break;
        }
        if (rawOpt.recommended !== undefined && typeof rawOpt.recommended !== "boolean") {
          optionError = `${optRef}.recommended must be a boolean`;
          break;
        }
        const recommended = rawOpt.recommended === true;
        if (recommended) recommendedCount += 1;
        normalizedOptions.push({
          id: optId,
          label,
          ...(recommended ? { recommended: true } : {}),
        });
      }
      if (optionError !== undefined) {
        itemErrors.push({ itemRef: qRef, error: optionError });
        continue;
      }
      if (recommendedCount !== 1) {
        itemErrors.push({
          itemRef: qRef,
          error: `${qRef}.options must have exactly 1 option with recommended: true (got ${recommendedCount})`,
        });
        continue;
      }

      seenQuestionIds.add(qIdKey);
      validQuestions.push({
        id: qId,
        prompt,
        effect,
        groundedIn: normalizedGrounded,
        options: normalizedOptions,
      });
    }
  }

  if (hasForbiddenPayload) {
    validQuestions = [];
  }

  if (isBlankQuestion && validQuestions.length > 0 && validQuestions[0]!.effect !== "sets-question") {
    itemErrors.push({
      itemRef: `${PROPOSAL_FILE}.directionQuestions[0]`,
      error: 'Blank-question direction check requires question 1 to have effect "sets-question"',
    });
    validQuestions = [];
  }

  if (isBlankQuestion && validQuestions.length === 0 && itemErrors.length === 0) {
    itemErrors.push({
      itemRef: `${PROPOSAL_FILE}.directionQuestions`,
      error: "directionQuestions must produce 1 valid file-grounded question when project.question is blank",
    });
  }

  return {
    ...(overviewSummary !== undefined ? { overviewSummary } : {}),
    validQuestions,
    itemErrors,
  };
}

async function readAndValidateDirectionProposal(
  projectDir: string,
  stagingDir: string,
  sources: readonly V2SourceInfo[],
  csvProfiles: readonly CsvProfile[],
): Promise<DirectionProposalValidationResult> {
  let proposalPath: string;
  try {
    proposalPath = await resolveNonSymlinkFileInside(stagingDir, PROPOSAL_FILE, PROPOSAL_FILE);
  } catch (err) {
    const message = isErrnoWithCode(err, "ENOENT")
      ? `Agent run did not produce ${PROPOSAL_FILE}`
      : err instanceof Error
        ? err.message
        : String(err);
    return {
      validQuestions: [],
      itemErrors: [{ itemRef: PROPOSAL_FILE, error: message }],
    };
  }

  let parsed: unknown;
  try {
    const rawText = await readFile(proposalPath, "utf8");
    parsed = JSON.parse(rawText);
  } catch (err) {
    return {
      validQuestions: [],
      itemErrors: [
        {
          itemRef: PROPOSAL_FILE,
          error: `Invalid JSON in ${PROPOSAL_FILE}: ${err instanceof Error ? err.message : String(err)}`,
        },
      ],
    };
  }

  const project = await readProject(projectDir);
  return validateDirectionProposalDocument(project, parsed, sources, csvProfiles);
}

function buildStagingProtocolInstructions(
  stagingRelDir: string,
  taskPrompt: string,
  extraContext?: string,
  options?: { pythonPath?: string; requireFigure?: boolean },
): string {
  const schemaExample = {
    overviewSummary: "Optional 2-3 plain sentences summarizing dropped sources (used when question is blank)",
    suggestedQuestions: [
      "Optional concrete research question 1",
      "Optional concrete research question 2",
      "Optional concrete research question 3",
    ],
    answerSummary: "Optional 2-3 plain sentences directly answering the project question plus the main limitation",
    checks: [
      {
        id: "example-check-1",
        kind: "data",
        title: "Short check title",
        role: "primary | replication | control | break-it | context",
        targetClaimIds: ["existing-claim-id"],
        direction: "same | opposite",
        declaredInputs: ["dataset.csv"],
        evidenceSourceKind: "measured | simulation | published-values",
        unitColumn: "sample_id",
        unitKind: "global | local",
        studyId: "optional-study-id",
        cohortIds: ["optional-cohort-id"],
        derivedFromHashes: [],
        scriptFile: "scripts/example-check-1.py",
        params: { threshold: 0.05 },
        targetCheckId: "optional-primary-check-id-audited-by-break-it-or-control",
        supersedesCheckId: "optional-failed-or-stale-check-id-being-retried",
        design: {
          input_csv: "dataset.csv",
          value_column: "outcome",
          comparison: {
            kind: "two-group",
            condition_column: "condition",
            group_a: "treated",
            group_b: "vehicle",
            control_label: "optional-sham-label",
          },
          unit_column: "sample_id",
          group_columns: ["site"],
          estimand: "mean-difference | adjusted | equivalence | non-parametric",
          claimAssertion: "effect | no-difference | equivalence",
          visit_column: "optional-repeated-measures-visit-column",
          block_column: "optional-randomization-block-column",
        },
      },
      {
        id: "example-threshold-check-1",
        kind: "data",
        title: "Threshold comparison example",
        role: "primary",
        targetClaimIds: ["existing-claim-id"],
        declaredInputs: ["dataset.csv"],
        scriptFile: "scripts/example-threshold-check-1.py",
        params: { dose_cutoff: 5.0 },
        design: {
          input_csv: "dataset.csv",
          value_column: "outcome",
          comparison: {
            kind: "threshold",
            threshold_column: "dose",
            cutoff: 5.0,
            cutoff_param: "dose_cutoff",
          },
          low_operator: "le",
        },
      },
      {
        id: "example-passage-1",
        kind: "passage",
        title: "Paper passage evidence",
        role: "context",
        targetClaimIds: ["existing-claim-id"],
        verdict: "supports | contradicts | fragile | inconclusive",
        summary: "One-sentence factual summary",
        passage: {
          sourceFile: "paper.pdf",
          page: 3,
          figureOrTable: "Fig. 2",
          quote: "Exact verbatim quote from the source.",
        },
      },
    ],
    changes: [
      {
        kind: "add-claim | reword-claim | retire-claim | remove-evidence | reclassify-evidence",
        claimId: "claim-id",
        proposedText: "Claim prose with live bindings like {{example-check-1:mean_diff:+.2f}} or {{example-check-1:n:,.0f}}",
        proposedEvidence: [
          {
            checkId: "example-check-1",
            role: "primary",
          },
        ],
        proposedCompetingGroupId: "optional-group-id",
        proposedRefinedFrom: "optional-parent-claim-id-when-narrowing-a-claim",
        proposedExplainsClaimId: "optional-observation-claim-id-when-proposing-a-causal-explanation",
        proposedMechanismColumn: "optional-csv-or-tsv-column-name-for-testable-causal-mechanism",
        proposedNeedsData: "optional-10-to-300-char-missing-measurement-note-mutually-exclusive-with-mechanismColumn",
        proposedRelevanceRole: "direct | limitation | alternative | background",
        proposedRelevanceNote: "Optional 1-line note explaining how this claim relates to the question",
        targetCheckId: "for remove-evidence or reclassify-evidence only",
        proposedRole: "for reclassify-evidence only",
        reason: "Factual justification",
      },
    ],
  };

  const parts: string[] = [
    taskPrompt.trim(),
    "",
  ];
  if (extraContext && extraContext.trim().length > 0) {
    parts.push(extraContext.trim(), "");
  }
  const pythonEnvLine = `- ${describeV2PythonRuntime({
    ...(options?.pythonPath !== undefined && options.pythonPath.trim().length > 0
      ? { pythonPath: options.pythonPath.trim() }
      : {}),
  })}`;
  const figureRuleLine = options?.requireFigure
    ? `- Every primary, replication, or break-it data check MUST render a figure to \`<out>/figure.svg\` (or \`<out>/figure.png\`) and set \`"figurePath": "figure.svg"\` in \`result.json\`. A publication Matplotlib stylesheet (\`${PLOT_STYLE_FILE}\`) is available in the check working directory when Matplotlib is installed; otherwise emit clean standalone SVG. Keep figures visually clean: NO suptitles, subtitles, footnotes, or caption paragraphs inside the plot; use short panel labels, clear axis labels, and \`bbox_inches="tight"\` so no text clips.`
    : `- Every primary, replication, or break-it data check with quantitative comparisons must render a clean figure to \`<out>/figure.svg\` (or \`<out>/figure.png\`) and set \`"figurePath": "figure.svg"\` in \`result.json\`. A publication Matplotlib stylesheet (\`${PLOT_STYLE_FILE}\`) is available in the check working directory when Matplotlib is installed; otherwise emit clean standalone SVG. Keep figures visually clean: NO suptitles, subtitles, footnotes, or caption paragraphs inside the plot; use short panel labels, clear axis labels, and \`bbox_inches="tight"\` so no text clips.`;

  parts.push(
    "Workspace and staging rules (strictly enforced):",
    "- Read DRAFT.md and the landed project state above as read-only inputs. Never modify project.json, claims.json, DRAFT.md, checks/, or sources/.",
    `- Write ALL outputs exclusively inside ${stagingRelDir}/:`,
    `  1. ${stagingRelDir}/${PROPOSAL_FILE} — a single UTF-8 JSON object matching the schema below.`,
    `  2. Any Python check scripts inside ${stagingRelDir}/${SCRIPTS_SUBDIR}/<check-id>.py (referenced by "scriptFile": "${SCRIPTS_SUBDIR}/<check-id>.py").`,
    pythonEnvLine,
    "- Each Python data check script must accept `--params <path> --out <dir>`, read declared inputs from `sources/<filename>`, and write `<out>/result.json` with `{ verdict, summary, metrics, intervals?, table?, figurePath?, needsData?, details? }`.",
    "- Optional `result.table` MUST use the canonical keyed-table schema: `{ keyColumn: string, columns: string[], rows: Record<string, string | number | boolean | null>[] }` where `keyColumn` is listed in `columns` and every cell is a string, finite number, boolean, or null.",
    "- Set `result.needsData` (non-empty string) when available data cannot decide the test and describe what measurement is missing.",
    "- `result.details` MUST be a JSON object (`{ ... }`) or omitted — never a list, string, or null. When a check uses GPU/hardware acceleration (e.g. PyTorch `mps` or `cuda`), report the actual selected device string in `result.details.device` (e.g. `\"mps\"`, `\"cuda\"`, or `\"cpu\"`).",
    figureRuleLine,
    "- Whenever a primary data check runs a `two-group` (`{ kind: \"two-group\", condition_column, group_a, group_b, control_label? }`) or `threshold` (`{ kind: \"threshold\", threshold_column, cutoff, cutoff_param? }`) comparison on a CSV or TSV, declare `design` (`input_csv`, `value_column`, `comparison`, optional `unit_column`, optional `group_columns` max 3) matching exact table column names and values so deterministic Break-It checks can run accurately. Populate optional design fields only when applicable: `estimand` (`\"mean-difference\" | \"adjusted\" | \"equivalence\" | \"non-parametric\"` matching the estimator), `claimAssertion` (`\"effect\" | \"no-difference\" | \"equivalence\"` matching the claim), `visit_column` (repeated-measures timepoint column when units recur), `block_column` (randomization block column for blocked permutations, not general subgroup columns), and on `threshold` designs only: `comparison.cutoff_param` (exact numeric key in `params` controlling the cutoff) and `low_operator` (`\"lt\"` for `< cutoff` or `\"le\"` for `<= cutoff`).",
    "- When retrying a failed or stale check on an existing claim with a replacement check of the same kind and role, set `supersedesCheckId` to the older failed/stale check's ID.",
    "- For `role: \"break-it\"` or `role: \"control\"` data checks auditing a specific primary/replication check, set `targetCheckId` to that audited primary's ID and declare at least one of its verified measured input files (untargeted stress tests remain valid when they share a verified measured input file with an active supporting primary).",
    "- Every `add-claim` proposing a direct measurement finding with `kind: \"data\"` checks (not an untested hypothesis with `proposedNeedsData`) MUST link at least one check with `role: \"primary\"` or `\"replication\"` (never auxiliary-only `\"context\"`/`\"control\"`/`\"break-it\"` links). Tag zero-input simulations or published-value scripts with `evidenceSourceKind: \"simulation\" | \"published-values\"` (only empirical scripts reading verified tabular/binary data files earn measured support). Never set `refutesClaimOnFailure: true` on agent checks.",
    "- VERDICT & PREDICTION ALIGNMENT (strictly enforced): `result.verdict` (`\"supports\" | \"contradicts\" | \"inconclusive\"`) and `predicts` are graded against the **linked claim's own text**, NOT against the overarching research question. For a brand-new `add-claim` in this proposal: (a) **preferred for observed or null findings** — state what the data actually showed (e.g. \"Summary target conservation adds no signal beyond sequence pairing (`-0.0012` AUROC)\") and set `result.verdict = \"supports\"` (omit `predicts` on descriptive audits, or set `predicts` bounds matching the claim's stated direction); (b) only use `verdict: \"contradicts\"` (or an unmet `predicts` range) when the claim's own prose states the positive hypothesis being refuted (e.g. \"Summary target conservation improves binding prediction over sequence alone\" → Rejected). NEVER pair `verdict: \"contradicts\"` or an unmet `predicts` with claim text that already states the null/negative result.",
    "- When a check tests a quantitative hypothesis (especially discriminating between rivals) and you declare `predicts: { metric, low, high }` on a link, your Python script MUST report a matching interval in `result.intervals[metric]` (`{ \"low\": <num>, \"high\": <num> }`; for exact zero-variance metrics use `{ \"low\": val, \"high\": val }`), or the evaluator will grade that link as `inconclusive` (inside → supports, outside → contradicts, straddling → inconclusive).",
    "- Python check scripts may implement standard robustness checks: leave-one-group-out, cutoff sweep, duplicate rows, permutation, negative control, and subgroup reversal.",
    '- For a discriminating check between competing claims, use `targetLinks` instead of `targetClaimIds` to specify per-claim `predicts` ranges (preferred) or `direction` (`same` | `opposite`) and optional per-link `role`. Predicted ranges across rival claims on the same metric must not overlap (including against existing claims in the same competing group). Do not set both `targetClaimIds` and `targetLinks` on the same check.',
    "- For causal rival explanations (`proposedExplainsClaimId`), set a shared `proposedCompetingGroupId` (rival set size >= 2) and specify EITHER a distinct `proposedMechanismColumn` (existing CSV/TSV column not in the explained claim's check `design`, paired with a `primary` signature `data` check with `predicts` whose `params` include that column name) OR `proposedNeedsData` (10–300 chars, with no `primary` or `replication` links).",
    "- Optional top-level `proposal.json` fields: `overviewSummary` (2–3 plain sentences for blank-question source inspection), `suggestedQuestions` (up to 3 concrete plain-text research questions), and `answerSummary` (2–3 plain sentences directly answering the question plus the main limitation). Omit any field that is not relevant to this run.",
    "- Optional change fields on `add-claim` and `reword-claim`: `proposedRelevanceRole` (`\"direct\" | \"limitation\" | \"alternative\" | \"background\"`) and `proposedRelevanceNote` (1 concise line).",
    "- Live value placeholders in `proposedText` use `{{checkId:metric}}`, `{{checkId:metric:format}}`, or `{{checkId:table[rowKey].column:format}}`. Supported format specifiers: fixed-point `:.0f` through `:.6f` (with optional `+` explicit sign and `,` thousands separator), percentage `:%` or `:.0%`–`:.6%` (e.g. `:.1%`, `:+.1%`), integer `:d` (with optional `+` and `,`), general `:g` or `:.1g`–`:.6g`, and string `:s` — e.g. `{{chk-1:mean_diff:+.2f}}`, `{{chk-1:n:,.0f}}`. Every referenced `checkId` must exist in `project.checks` or in this proposal's `checks[]`.",
    "- When proposing a narrowed follow-up claim after an earlier claim broke or proved fragile, set `proposedRefinedFrom` to the parent claim ID (evidence counts as support only when disjoint from the parent claim's data).",
    "- Check IDs and claim IDs must match ^[a-z0-9][a-z0-9-]{0,63}$. Never reuse an existing check ID.",
    "- Never directly edit accepted claim prose; propose claim edits in the `changes` array so the scientist can review them.",
    "",
    "proposal.json schema:",
    JSON.stringify(schemaExample, null, 2),
  );
  return parts.join("\n");
}

function buildRepairPrompt(
  stagingRelDir: string,
  itemErrors: readonly ProposalItemError[],
  validCheckIds: readonly string[],
  validChangeClaimIds: readonly string[],
  originalInstruction: string,
): string {
  return [
    "Your previous proposal had validation errors on one or more items.",
    "This repair turn runs in a fresh conversation against the same workspace.",
    "Fix ONLY the rejected items (or write a valid proposal.json if missing/invalid) while preserving already-valid items.",
    "",
    "Validation errors (JSON):",
    JSON.stringify(itemErrors, null, 2),
    "",
    "Already-valid items from your previous proposal (keep these unless an error requires adjusting them):",
    JSON.stringify({ validCheckIds, validChangeClaimIds }, null, 2),
    "",
    `Update ${stagingRelDir}/${PROPOSAL_FILE} (and any referenced Python scripts under ${stagingRelDir}/${SCRIPTS_SUBDIR}/) so every item passes validation.`,
    "Do not modify canonical project files outside the staging directory.",
    "",
    "Original task and staging protocol (for reference):",
    originalInstruction,
  ].join("\n");
}

function summarizeCsvBuffer(buffer: Buffer, delimiter: TabularDelimiter = ","): string {
  const formatLabel = delimiter === "\t" ? "TSV" : "CSV";
  const rawText = buffer.toString("utf8");
  const text = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
  let colCount = 0;
  let rowCount = 0;
  let inQuotes = false;
  let currentFields = 0;
  let fieldHasContent = false;
  let rowHasContent = false;
  let isFirstRow = true;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          i += 1;
        } else {
          inQuotes = false;
        }
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      fieldHasContent = true;
      rowHasContent = true;
      continue;
    }
    if (ch === delimiter) {
      currentFields += 1;
      fieldHasContent = false;
      rowHasContent = true;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") {
        i += 1;
      }
      if (rowHasContent || fieldHasContent) {
        const totalCols = currentFields + 1;
        if (isFirstRow) {
          colCount = totalCols;
          isFirstRow = false;
        } else {
          rowCount += 1;
        }
      }
      currentFields = 0;
      fieldHasContent = false;
      rowHasContent = false;
      continue;
    }
    if (ch !== " " && (delimiter === "\t" || ch !== "\t")) {
      fieldHasContent = true;
      rowHasContent = true;
    }
  }

  if (rowHasContent || fieldHasContent) {
    const totalCols = currentFields + 1;
    if (isFirstRow) {
      colCount = totalCols;
    } else {
      rowCount += 1;
    }
  }

  return `${formatLabel} · ${rowCount} ${rowCount === 1 ? "row" : "rows"} · ${colCount} ${colCount === 1 ? "col" : "cols"}`;
}

const QUICK_INSPECT_HEAD_BYTES = 64 * 1024;
const MAX_QUICK_HASH_BYTES = 64 * 1024 * 1024;
const MAX_SOURCE_INSPECT_CACHE_ENTRIES = 2048;
const MAX_CSV_PROFILE_CACHE_ENTRIES = 1024;
const MAX_PDF_INFO_CACHE_ENTRIES = 512;
const MAX_PDF_TEXT_CACHE_ENTRIES = 512;
const MAX_TEXT_PASSAGE_VERIFY_BYTES = 16 * 1024 * 1024;

interface CachedQuickSourceEntry {
  sizeBytes: number;
  kind: V2SourceInfo["kind"];
  fileKind: InputFileKind;
  sha256?: string;
  summary: string;
  columns?: string[];
}

const quickSourceInspectCache = new Map<string, CachedQuickSourceEntry>();
const csvProfileCache = new Map<string, CsvProfile>();
const pdfInfoPageCountCache = new Map<string, number>();
const pdfPageTextCache = new Map<string, string>();

function getBoundedCacheEntry<K, V>(cache: Map<K, V>, key: K): V | undefined {
  const value = cache.get(key);
  if (value !== undefined) {
    cache.delete(key);
    cache.set(key, value);
  }
  return value;
}

function putBoundedCacheEntry<K, V>(cache: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= maxEntries) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, value);
}

async function readBoundedFileHead(fullPath: string, maxBytes: number): Promise<Buffer> {
  if (maxBytes <= 0) return Buffer.alloc(0);
  const handle = await open(fullPath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    let totalRead = 0;
    while (totalRead < maxBytes) {
      const { bytesRead } = await handle.read(buf, totalRead, maxBytes - totalRead, totalRead);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }
    return totalRead === maxBytes ? buf : buf.subarray(0, totalRead);
  } finally {
    await handle.close();
  }
}

async function hashFileStreaming(fullPath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(fullPath);
    stream.on("data", (chunk: Buffer | string) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function formatByteSizeLabel(sizeBytes: number): string {
  if (sizeBytes >= 1024 * 1024 * 1024) {
    return `${(sizeBytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  }
  if (sizeBytes >= 1024 * 1024) {
    return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (sizeBytes >= 1024) {
    return `${(sizeBytes / 1024).toFixed(1)} KB`;
  }
  return `${sizeBytes} B`;
}

/**
 * Counts source files under `sources/` inside `projectDir` without reading `project.json`,
 * hashing files, or parsing CSVs.
 */
export async function countSourcesQuick(projectDir: string): Promise<number> {
  const sourcesReal = await resolveValidatedSourcesDir(projectDir);
  if (sourcesReal === undefined) {
    return 0;
  }
  const collected = await walkSafeSourcesDir(sourcesReal);
  return collected.length;
}

/**
 * Inspects `sources/` inside `projectDir` quickly, returning metadata, SHA-256 hashes (stream-hashed
 * and cached by `(resolvedPath, mtimeMs, size)` even for files > 64 MiB), origin (`local` | `fetched`),
 * `fetchedMeta`, and concise per-file summaries (e.g. "CSV · 144 rows · 7 cols", "TSV · 42 rows · 5 cols", or "PDF").
 * Reads only a bounded 64 KiB head slice for classification/sniffing so huge/multi-GiB files never throw `ERR_FS_FILE_TOO_LARGE`.
 */
export async function inspectSourcesQuick(
  projectDir: string,
  options?: { fetchedSources?: readonly FetchedSourceRecord[] },
): Promise<V2SourceInfo[]> {
  const sourcesReal = await resolveValidatedSourcesDir(projectDir);
  if (sourcesReal === undefined) {
    return [];
  }

  const fetchedByRelPath = new Map<string, FetchedSourceRecord>();
  if (options?.fetchedSources !== undefined) {
    for (const rec of options.fetchedSources) {
      fetchedByRelPath.set(rec.relPath, rec);
    }
  } else {
    try {
      const project = await readProject(projectDir);
      for (const rec of project.fetchedSources ?? []) {
        fetchedByRelPath.set(rec.relPath, rec);
      }
    } catch (err) {
      // Allow inspecting a disposable workspace or sources-only folder that has no project.json.
      if (!(err instanceof ProjectNotFoundError) && !isErrnoWithCode(err, "ENOENT")) {
        throw err;
      }
    }
  }

  const collected = await walkSafeSourcesDir(sourcesReal);

  const settled = await runWithConcurrency(collected, 8, async ({ relPath: relName, fullPath }): Promise<V2SourceInfo | undefined> => {
    const ext = path.extname(relName).toLowerCase();
    const kind: V2SourceInfo["kind"] =
      ext === ".pdf" ? "pdf" : ext === ".csv" ? "csv" : ext === ".tsv" ? "tsv" : "other";
    const fetchedMeta = fetchedByRelPath.get(relName);
    const origin: "local" | "fetched" = fetchedMeta !== undefined || isFetchedSourcePath(relName) ? "fetched" : "local";

    try {
      const fileStat = await stat(fullPath);
      const cacheKey = `${fullPath}\0${fileStat.mtimeMs}\0${fileStat.size}`;
      let cached = getBoundedCacheEntry(quickSourceInspectCache, cacheKey);
      if (cached === undefined) {
        const isSmallFile = fileStat.size <= QUICK_INSPECT_HEAD_BYTES;
        const readLimit = Math.min(fileStat.size, QUICK_INSPECT_HEAD_BYTES);
        const headBuffer = await readBoundedFileHead(fullPath, readLimit);

        const sha256: string = isSmallFile
          ? createHash("sha256").update(headBuffer).digest("hex")
          : await sha256File(fullPath);

        let summary: string;
        let columns: string[] | undefined;
        const fileKind = await classifyInputFileFromPath(fullPath, relName);
        if (fileKind === "tabular" || isTabularSourceFile(relName)) {
          let formatLabel = kind === "tsv" ? "TSV" : "CSV";
          if (isSmallFile) {
            try {
              const profile = await profileCsvFile(fullPath, relName);
              formatLabel = profile.delimiter === "\t" || kind === "tsv" ? "TSV" : "CSV";
              columns = profile.columns.map((c) => c.name);
              const colCount = profile.columns.length;
              const rowCount = profile.rowCount;
              summary = `${formatLabel} · ${rowCount} ${rowCount === 1 ? "row" : "rows"} · ${colCount} ${colCount === 1 ? "col" : "cols"}`;
            } catch {
              try {
                const parsedHeaders = await readCsvHeaderStreaming(fullPath, relName);
                columns = parsedHeaders.length > 0 ? parsedHeaders : undefined;
              } catch {
                columns = undefined;
              }
              const fallbackDelim: TabularDelimiter = sniffTabularDelimiter(headBuffer.toString("utf8"), relName);
              summary = summarizeCsvBuffer(headBuffer, fallbackDelim);
            }
          } else {
            // Parse the header row and stream exact row counts independently so a quoted multiline
            // field crossing the 64 KiB boundary in data rows never drops column names or row counts.
            try {
              const parsedHeaders = await readCsvHeaderStreaming(fullPath, relName);
              columns = parsedHeaders.length > 0 ? parsedHeaders : undefined;
            } catch {
              columns = undefined;
            }
            let rowCount: number | undefined;
            if (fileStat.size <= MAX_QUICK_HASH_BYTES) {
              try {
                rowCount = await countCsvDataRowsStreaming(fullPath);
              } catch {
                rowCount = undefined;
              }
            }
            if (columns !== undefined && rowCount !== undefined) {
              const colCount = columns.length;
              summary = `${formatLabel} · ${rowCount} ${rowCount === 1 ? "row" : "rows"} · ${colCount} ${colCount === 1 ? "col" : "cols"}`;
            } else if (columns !== undefined) {
              const colCount = columns.length;
              summary = `${formatLabel} · ${colCount} ${colCount === 1 ? "col" : "cols"} · ${formatByteSizeLabel(fileStat.size)}`;
            } else if (rowCount !== undefined) {
              summary = `${formatLabel} · ${rowCount} ${rowCount === 1 ? "row" : "rows"} · ${formatByteSizeLabel(fileStat.size)}`;
            } else {
              summary = `${formatLabel} · ${formatByteSizeLabel(fileStat.size)}`;
            }
          }
        } else if (kind === "pdf") {
          summary = "PDF";
        } else {
          summary = ext.length > 1 ? ext.slice(1).toUpperCase() : "File";
        }

        cached = {
          sizeBytes: fileStat.size,
          kind,
          fileKind,
          ...(sha256 !== undefined ? { sha256 } : {}),
          summary,
          ...(columns !== undefined ? { columns } : {}),
        };
        putBoundedCacheEntry(quickSourceInspectCache, cacheKey, cached, MAX_SOURCE_INSPECT_CACHE_ENTRIES);
      }

      return {
        name: relName,
        sizeBytes: cached.sizeBytes,
        kind: cached.kind,
        fileKind: cached.fileKind,
        ...(cached.sha256 !== undefined ? { sha256: cached.sha256 } : {}),
        summary: cached.summary,
        ...(cached.columns !== undefined ? { columns: [...cached.columns] } : {}),
        origin,
        ...(fetchedMeta !== undefined ? { fetchedMeta } : {}),
      };
    } catch (err) {
      if (isErrnoWithCode(err, "ENOENT")) {
        return undefined;
      }
      const fallbackLabel = kind === "pdf" ? "PDF" : ext.length > 1 ? ext.slice(1).toUpperCase() : "File";
      return {
        name: relName,
        sizeBytes: 0,
        kind,
        summary: `${fallbackLabel} (unreadable)`,
        origin,
        ...(fetchedMeta !== undefined ? { fetchedMeta } : {}),
      };
    }
  });

  const results: V2SourceInfo[] = [];
  for (const outcome of settled) {
    if (outcome.status === "fulfilled" && outcome.value !== undefined) {
      results.push(outcome.value);
    }
  }
  return results;
}

async function profileProjectCsvSources(
  sourcesRootDir: string,
  sources?: readonly V2SourceInfo[],
): Promise<{
  profiles: CsvProfile[];
  byName: Map<string, CsvProfile>;
  errorsByName: Map<string, string>;
}> {
  const resolvedSources = sources ?? (await inspectSourcesQuick(sourcesRootDir));
  const tabularSources = resolvedSources.filter(
    (src) => src.fileKind === "tabular" || isTabularSourceFile(src.name),
  );
  const settled = await runWithConcurrency(
    tabularSources,
    8,
    async (src): Promise<{ name: string; profile?: CsvProfile; error?: string }> => {
      try {
        const fullPath = await verifySourceRegularFile(sourcesRootDir, src.name, `source table "${src.name}"`);
        const fileStat = await stat(fullPath);
        const cacheKey = `${fullPath}\0${fileStat.mtimeMs}\0${fileStat.size}`;
        let profile = getBoundedCacheEntry(csvProfileCache, cacheKey);
        if (profile === undefined) {
          if (fileStat.size <= MAX_CSV_PROFILE_FULL_BYTES) {
            profile = await profileCsvFile(fullPath, src.name);
          } else {
            profile = await profileCsvFileStreaming(fullPath, src.name);
          }
          putBoundedCacheEntry(csvProfileCache, cacheKey, profile, MAX_CSV_PROFILE_CACHE_ENTRIES);
        }
        const resolvedProfile = profile.fileName === src.name ? profile : { ...profile, fileName: src.name };
        return { name: src.name, profile: resolvedProfile };
      } catch (err) {
        return { name: src.name, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );
  const profiles: CsvProfile[] = [];
  const byName = new Map<string, CsvProfile>();
  const errorsByName = new Map<string, string>();
  for (const outcome of settled) {
    if (outcome.status !== "fulfilled") continue;
    if (outcome.value.profile !== undefined) {
      profiles.push(outcome.value.profile);
      byName.set(outcome.value.name, outcome.value.profile);
    } else if (outcome.value.error !== undefined) {
      errorsByName.set(outcome.value.name, outcome.value.error);
    }
  }
  return { profiles, byName, errorsByName };
}

interface NewClaimForwardedLink {
  claimId: string;
  link: ClaimEvidenceLink;
}

interface ValidatedDataCheckSpec {
  kind: "data";
  id: string;
  title: string;
  role: CheckRole;
  links: AppendCheckLink[];
  newClaimLinks: NewClaimForwardedLink[];
  declaredInputs: string[];
  evidenceSourceKind?: EvidenceSourceKind;
  inputFileKinds: Record<string, InputFileKind>;
  unitColumn?: string;
  unitKind?: DataUnitKind;
  studyId?: string;
  cohortIds: string[];
  derivedFromHashes: string[];
  scriptFullPath: string;
  params: Record<string, unknown>;
  design?: CheckDesign;
  environment?: CheckEnvironmentSpec;
  summary?: string;
  refutesClaimOnFailure?: boolean;
  supersedesCheckId?: string;
  supersedesMeta?: CheckSupersedesMeta;
  expectedSupersededBreakItKind?: V2DeterministicBreakItKind;
  targetCheckId?: string;
}

interface ValidatedPassageCheckSpec {
  kind: "passage";
  id: string;
  title: string;
  role: CheckRole;
  links: AppendCheckLink[];
  newClaimLinks: NewClaimForwardedLink[];
  declaredInputs: string[];
  unitKind?: DataUnitKind;
  studyId?: string;
  cohortIds: string[];
  derivedFromHashes: string[];
  passage: ProposedPassageCheckInput;
  verdict: Exclude<CheckVerdict, "stale" | "failed">;
  summary: string;
  refutesClaimOnFailure?: boolean;
  supersedesCheckId?: string;
  supersedesMeta?: CheckSupersedesMeta;
}

type ValidatedCheckSpec = ValidatedDataCheckSpec | ValidatedPassageCheckSpec;

const SUPERSCRIPT_CHAR_MAP: Readonly<Record<string, string>> = {
  "\u2070": "0",
  "\u00b9": "1",
  "\u00b2": "2",
  "\u00b3": "3",
  "\u2074": "4",
  "\u2075": "5",
  "\u2076": "6",
  "\u2077": "7",
  "\u2078": "8",
  "\u2079": "9",
  "\u207a": "+",
  "\u207b": "-",
};

function normalizeUnicodeSuperscripts(text: string): string {
  // Convert Unicode superscript runs (e.g. "10⁵" -> "10^5", "10⁻⁵" -> "10^-5")
  // BEFORE NFKC normalization so NFKC never collapses "10⁵" into "105".
  return text.replace(/[\u2070\u00b9\u00b2\u00b3\u2074-\u2079\u207a\u207b]+/g, (run) => {
    const ascii = Array.from(run, (ch) => SUPERSCRIPT_CHAR_MAP[ch] ?? ch).join("");
    return `^${ascii}`;
  });
}

function normalizePassageCasePreserving(text: string, preserveHyphenWraps = false): string {
  const withSuperscripts = normalizeUnicodeSuperscripts(text)
    .normalize("NFKC")
    .replace(/\u00b5/g, "\u03bc") // Unify micro sign (µ) with Greek mu (μ) while keeping M vs m case-sensitive.
    .replace(/\u00ad\s*\r?\n\s*/g, "");
  const hyphenHandled = preserveHyphenWraps
    ? withSuperscripts.replace(/([\p{L}\p{N}])[\u2010\u2011-]\s*\r?\n\s*([\p{L}\p{N}])/gu, "$1-$2")
    : withSuperscripts
        .replace(/(\p{L})[\u2010\u2011-]\s*\r?\n\s*(\p{L})/gu, "$1$2")
        .replace(/([\p{L}\p{N}])[\u2010\u2011-]\s*\r?\n\s*([\p{L}\p{N}])/gu, "$1-$2");
  return hyphenHandled
    .replace(/\u00ad/g, "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2010\u2011\u2013\u2014\u2212]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizePassageText(text: string): string {
  return normalizePassageCasePreserving(text, false).toLowerCase();
}

export function normalizePassageWords(text: string): string {
  return normalizePassageText(text)
    .replace(/\u2264/g, "<=")
    .replace(/\u2265/g, ">=")
    .replace(/(?<=[\p{L}])\.|\.(?!\p{N})/gu, " ")
    .replace(/(?<!\p{N}),|,(?!\p{N})/gu, " ")
    .replace(/[^\p{L}\p{N}.,+\-\u00b1<>=%^]+/gu, " ")
    .replace(/(<=|>=|[<>=\u00b1])/g, " $1 ")
    .replace(/\s+/g, " ")
    .trim();
}

function collapseSplitNumericSignsAndPercent(text: string): string {
  // 1. Normalize numeric range dashes ("5 - 10", "0.01 - 0.05") into compact "5-10" BEFORE unary sign
  //    collapse so a range dash is NEVER misparsed as a unary negative sign ("5 -10").
  const normalizedRanges = text.replace(/(\d)\s*-\s*(\d)/g, "$1-$2");
  // 2. Collapse split unary +/- signs ONLY when not preceded by a digit or "%" (e.g. "was - 5" -> "was -5",
  //    "p = - 0.3" -> "p = -0.3", never "5% - 10%" -> "5% -10%").
  const collapsedSigns = normalizedRanges.replace(
    /(^|[\s([{:;=<>±])([+-])\s+(\d)/g,
    (full, lead: string, sign: string, digit: string, offset: number, src: string) => {
      let prevIdx = offset + lead.length - 1;
      while (prevIdx >= 0 && /\s/.test(src[prevIdx]!)) {
        prevIdx -= 1;
      }
      if (prevIdx >= 0 && /[\d%]/.test(src[prevIdx]!)) {
        return full;
      }
      return `${lead}${sign}${digit}`;
    },
  );
  return collapsedSigns.replace(/(\d)\s+%/g, "$1%");
}

const STARTS_WITH_SIGNED_DIGIT = /^(?:[+\-\u00b1]\s*)?\d/;
const STARTS_WITH_SIGN = /^[+\-\u00b1]/;
const ENDS_WITH_DIGIT = /\d$/;
const NUMERIC_PREFIX_PATTERN = /(?:[\d.^]|\d,|\d[eE][+-]?|[+\-\u00b1]\s*)$/;
const RANGE_DASH_PREFIX_PATTERN = /[\d%]\s*$/;
const NUMERIC_SUFFIX_PATTERN = /^(?:[\d.^]|,\d|[eE][+-]?\d|\s*%)/;
const STARTS_WITH_LETTER = /^\p{L}/u;
const ENDS_WITH_LETTER = /\p{L}$/u;
const WORD_CHAR_BEFORE_PATTERN = /[\p{L}\p{N}_]$/u;
const WORD_CHAR_AFTER_PATTERN = /^[\p{L}\p{N}_]/u;

function findAllBoundaryMatches(haystack: string, needle: string): Array<{ start: number; end: number }> {
  if (needle.length === 0) return [];
  const checkStart = STARTS_WITH_SIGNED_DIGIT.test(needle);
  const startsWithExplicitSign = STARTS_WITH_SIGN.test(needle);
  const checkEnd = ENDS_WITH_DIGIT.test(needle);
  const checkAlphaStart = STARTS_WITH_LETTER.test(needle);
  const checkAlphaEnd = ENDS_WITH_LETTER.test(needle);

  const matches: Array<{ start: number; end: number }> = [];
  let fromIndex = 0;
  while (fromIndex <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, fromIndex);
    if (idx === -1) break;

    const prefix = idx > 0 ? haystack.slice(0, idx) : "";
    const suffix = idx + needle.length < haystack.length ? haystack.slice(idx + needle.length) : "";

    const startOk =
      (!checkStart ||
        prefix.length === 0 ||
        (!NUMERIC_PREFIX_PATTERN.test(prefix) &&
          (!startsWithExplicitSign || !RANGE_DASH_PREFIX_PATTERN.test(prefix)))) &&
      (!checkAlphaStart || prefix.length === 0 || !WORD_CHAR_BEFORE_PATTERN.test(prefix));
    const endOk =
      (!checkEnd || suffix.length === 0 || !NUMERIC_SUFFIX_PATTERN.test(suffix)) &&
      (!checkAlphaEnd || suffix.length === 0 || !WORD_CHAR_AFTER_PATTERN.test(suffix));

    if (startOk && endOk) {
      matches.push({ start: idx, end: idx + needle.length });
    }
    fromIndex = idx + 1;
  }
  return matches;
}

export function includesWithNumericBoundaries(haystack: string, needle: string): boolean {
  return findAllBoundaryMatches(haystack, needle).length > 0;
}

const CASE_SENSITIVE_UNIT_LOWER_SET: ReadonlySet<string> = new Set([
  "mm",
  "um",
  "μm",
  "nm",
  "pm",
  "fm",
  "ml",
  "ul",
  "μl",
  "nl",
  "dl",
  "ph",
  "pka",
  "pkb",
  "pi",
  "kda",
  "mda",
  "da",
  "hz",
  "mhz",
  "khz",
  "ghz",
  "thz",
  "ev",
  "kev",
  "mev",
  "gev",
  "tev",
  "mv",
  "kv",
  "mw",
  "kw",
  "gw",
  "ma",
  "ua",
  "μa",
  "na",
  "pa",
  "ms",
  "us",
  "μs",
  "ns",
  "pf",
  "nf",
  "uf",
  "μf",
  "mpa",
  "kpa",
  "gpa",
  "kj",
  "mj",
  "kcal",
  "cal",
  "mbq",
  "kbq",
  "gbq",
  "mgy",
  "gy",
  "msv",
  "sv",
  "mci",
  "uci",
  "μci",
  "kb",
  "mb",
  "gb",
  "tb",
  "cfu",
  "pfu",
  "iu",
]);

function extractCaseSensitiveUnitSequence(casePreservingText: string): string[] {
  const units: string[] = [];
  // Match multi-letter scientific unit tokens (including slash-separated components like mg/mL)
  // and single-letter scientific units immediately following a numeric value (e.g. "10 M" vs "10 m").
  const tokenRe = /(\d(?:\.\d+)?(?:[eE][+-]?\d+)?(?:\^[+-]?\d+)?)\s*([MmLlCcKkWwVvAaJjNnSsTt])(?![A-Za-zμ])|(?<![A-Za-zμ])([A-Za-zμ]{2,5})(?![A-Za-zμ])/g;
  for (const match of casePreservingText.matchAll(tokenRe)) {
    if (match[2] !== undefined) {
      units.push(match[2]);
    } else if (match[3] !== undefined && CASE_SENSITIVE_UNIT_LOWER_SET.has(match[3].toLowerCase())) {
      units.push(match[3]);
    }
  }
  return units;
}

function findCaseSensitiveUnitMismatch(sourceSlice: string, quoteText: string): string | undefined {
  const quoteUnits = extractCaseSensitiveUnitSequence(quoteText);
  if (quoteUnits.length === 0) return undefined;
  const sourceUnits = extractCaseSensitiveUnitSequence(sourceSlice);
  if (sourceUnits.length !== quoteUnits.length) {
    // Compare by lowercased sequence when extra surrounding punctuation/words shifted count slightly.
    const sourceByLower = new Map<string, string[]>();
    for (const u of sourceUnits) {
      const k = u.toLowerCase();
      const arr = sourceByLower.get(k);
      if (arr) arr.push(u);
      else sourceByLower.set(k, [u]);
    }
    const cursorByLower = new Map<string, number>();
    for (const qu of quoteUnits) {
      const k = qu.toLowerCase();
      const arr = sourceByLower.get(k);
      const idx = cursorByLower.get(k) ?? 0;
      cursorByLower.set(k, idx + 1);
      if (arr && idx < arr.length && arr[idx] !== qu) {
        return `scientific unit case mismatch ("${qu}" in quote vs "${arr[idx]}" in source)`;
      }
    }
    return undefined;
  }
  for (let i = 0; i < quoteUnits.length; i += 1) {
    const qu = quoteUnits[i]!;
    const su = sourceUnits[i]!;
    if (qu.toLowerCase() === su.toLowerCase() && qu !== su) {
      return `scientific unit case mismatch ("${qu}" in quote vs "${su}" in source)`;
    }
  }
  return undefined;
}

const BARE_STAT_FRAGMENT_PATTERN =
  /^(?:[pqrn]|r\^?2|ci|or|hr|rr|auc|auroc|f1|sd|se|sem|iqr|fc|log2fc)\s*(?:<=|>=|<|>|=|\u00b1)\s*[+-]?\d[\d.,eE^+-]*%?$/i;

function validatePassageQuoteLength(
  quote: string,
  figureOrTable?: string,
): { ok: true } | { ok: false; reason: string } {
  const trimmed = quote.trim();
  const normalizedWords = normalizePassageWords(trimmed);
  if (normalizedWords.length === 0) {
    return { ok: false, reason: "passage quote is empty after normalization" };
  }
  if (BARE_STAT_FRAGMENT_PATTERN.test(normalizedWords)) {
    return {
      ok: false,
      reason: `passage quote "${trimmed}" is a bare statistical fragment without scientific context`,
    };
  }
  const substantiveTokens = normalizedWords
    .split(/\s+/)
    .filter((tok) => /[\p{L}\p{N}]/u.test(tok) && (tok.length >= 2 || /\d/.test(tok)));

  const hasAnchor = typeof figureOrTable === "string" && figureOrTable.trim().length > 0;
  if (hasAnchor) {
    if (substantiveTokens.length >= 2 && trimmed.length >= 6) {
      return { ok: true };
    }
    return {
      ok: false,
      reason: `anchored table/figure quote "${trimmed}" is too short (requires at least 2 substantive tokens and 6 characters)`,
    };
  }

  if (substantiveTokens.length >= 3 || trimmed.length >= 16) {
    return { ok: true };
  }
  return {
    ok: false,
    reason: `standalone passage quote "${trimmed}" is too short (requires at least 3 substantive tokens or 16 characters, or a figureOrTable anchor with context)`,
  };
}

const FIGURE_OR_TABLE_ANCHOR_RE =
  /^(?:(extended\s+data|supplementary|supp\.?)\s+)?(fig(?:ure|\.)?|tab(?:le|\.)?|panel|box|scheme|chart|plate)\s*([a-z]?\d+[a-z]?|s\d+[a-z]?|[ivxlcdm]+)\b/i;

function pageContainsFigureOrTableAnchor(pageText: string, figureOrTable: string): boolean {
  const trimmed = figureOrTable.trim();
  if (trimmed.length === 0) return false;
  const normalizedPage = normalizePassageText(pageText);
  const normalizedAnchor = normalizePassageText(trimmed);
  if (includesWithNumericBoundaries(normalizedPage, normalizedAnchor)) {
    return true;
  }
  const wordPage = normalizePassageWords(pageText);
  const wordAnchor = normalizePassageWords(trimmed);
  if (wordAnchor.length > 0 && includesWithNumericBoundaries(wordPage, wordAnchor)) {
    return true;
  }
  const parsed = FIGURE_OR_TABLE_ANCHOR_RE.exec(normalizedAnchor);
  if (parsed !== null) {
    const kindRaw = parsed[2]!.toLowerCase();
    const idToken = parsed[3]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const kindGroup = kindRaw.startsWith("fig")
      ? "(?:fig\\.?|figure)"
      : kindRaw.startsWith("tab")
        ? "(?:tab\\.?|table)"
        : kindRaw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const flexibleRe = new RegExp(`(?<![\\p{L}\\p{N}])${kindGroup}\\s*${idToken}(?![\\p{L}\\p{N}])`, "iu");
    if (flexibleRe.test(normalizedPage)) {
      return true;
    }
  }
  return false;
}

const BENIGN_PREPOSITIONAL_WITHOUT_PATTERN =
  /\bwithout\s+(?:(?:(?:further|additional|prior|previous|extra|covariate|statistical|baseline|formal|manual|explicit)\s+){0,2}(?:(?:adjustment|adjusting|stratification|stratifying|controlling|weighting|calibration|recalibration|normalization|normalizing|standardization)(?:\s+for\s+(?:age|sex|gender|baseline(?:\s+(?:values?|levels?|covariates?))?|covariates?|confounders?|batch|site|multiple\s+(?:testing|comparisons?))(?:\s*(?:,\s*(?:and\s+)?|\band\s+)(?:age|sex|gender|baseline(?:\s+(?:values?|levels?|covariates?))?|covariates?|confounders?|batch|site|multiple\s+(?:testing|comparisons?))){0,2})?|covariates?|filtering|batch\s+correction|imputation|outlier\s+removal|blinding|randomization|pruning|exclusion|transformation|restriction|pre-?training|augmentation|regularization|fine-?tuning|tuning|resampling|smoothing|trimming|scaling|training|pre-?treatment)|(?:prior|previous)\s+(?:treatment|therapy|chemotherapy|exposure|medication|surgery|intervention))\b/gi;

const BENIGN_NON_NEGATION_PHRASE_PATTERN =
  /\b(?:non-?invasive|non-?parametric|non-?inferior(?:ity)?|no\s+missing\s+(?:data|values)|no\s+(?:serious\s+|treatment-related\s+)?adverse\s+events?|not\s+applicable)\b/gi;

const BENIGN_NULL_HYPOTHESIS_REJECTION_PATTERN =
  /\b(?:the\s+)?(?:null\s+hypothes(?:is|es)|H\s*0|H0)\s+(?:was|were|is|are|has\s+been|have\s+been)\s+rejected\b/gi;

const DIRECT_VERBAL_EFFECT_NEGATION_PATTERN =
  /\b(?:did\s+not|does\s+not|do\s+not|was\s+not|were\s+not|is\s+not|are\s+not|has\s+not|have\s+not|had\s+not|will\s+not|would\s+not|should\s+not|could\s+not|cannot|can\s+not|can't|couldn't|wouldn't|shouldn't|didn't|doesn't|don't|wasn't|weren't|isn't|aren't|haven't|hasn't|hadn't|(?:was|were|is|are)\s+unable\s+to|none\s+of|\bnone\b|failed\s+to(?:\s+(?:show|demonstrate|find))?|fails\s+to|failing\s+to|did\s+not\s+support|does\s+not\s+support|not\s+significantly|not\s+(?:statistically\s+)?significant|no\s+significant(?:ly)?|non-?significant(?:ly)?|without\s+significant(?:ly)?|without\s+any|not\s+observed|did\s+not\s+reach\s+(?:statistical\s+)?significance|(?:little|no|insufficient|scant|limited|weak)\s+evidence|lack\s+of\s+evidence|lacked\s+evidence|(?:there\s+(?:was|were|is|are|has\s+been|have\s+been)|found|showed|observed|had|produced|detected|exhibited|demonstrated|revealed|saw|noted|reported|indicated|yielded)\s+no|no\s+(?:clear\s+|statistically\s+significant\s+)?(?:effect|difference|increase|decrease|change|association|correlation|benefit|improvement|reduction|enrichment|signal|gain)|never\s+(?:increased|decreased|showed|observed|reached|improved|reduced|achieved|produced))\b/i;

const SENTENCE_REFUTATION_PATTERN =
  /\b(?:(?:was|were|is|are|has\s+been|have\s+been|had\s+been)\s+(?:rejected|refuted|disprov(?:ed|en)|ruled\s+out|not\s+supported|not\s+confirmed|not\s+replicated)|ruled\s+out|disprov(?:ed|en)|refut(?:ed|es|ing)|could\s+not\s+be\s+confirmed|did\s+not\s+hold|(?:was|were|is|are|proved)\s+false)\b/i;

const UNCERTAINTY_HEDGING_CUE_PATTERN =
  /\b(?:(?:it\s+)?(?:remains?|is|are|was|were)\s+(?:unclear|uncertain|unknown|unresolved|unproven|unconfirmed|open\s+to\s+question|to\s+be\s+(?:determined|established|confirmed))|(?:unclear|uncertain|unknown|unresolved)\s+whether|whether|remains\s+to\s+be\s+(?:determined|established|confirmed)|may\s+not|might\s+not|not\s+yet\s+(?:established|confirmed|proven|known))\b/i;

const CONTRAST_SCOPE_CUE_PATTERN =
  /\b(?:whereas|however|although|though|yet|but|except|only\s+in|restricted\s+to|limited\s+to)\b/i;

const AMBIGUOUS_NEGATION_CUE_PATTERN =
  /\b(?:not|no|none|neither|nor|never|without|unable\s+to|can't|couldn't|wouldn't|shouldn't|doesn't|don't|didn't|isn't|aren't|wasn't|weren't|haven't|hasn't|hadn't|hardly|barely|scarcely|(?:little|insufficient|scant|limited|weak)\s+evidence|lack(?:ed|s|ing)?|absence|absent|contrary\s+to|unlikely|doubtful|refut(?:ed|es|ing)?|contradict(?:ed|es|ing)?|non-?significant(?:ly)?|insignificant|failed|fails)\b/i;

const PRECEDING_CONDITIONAL_FRAME_RE = /(?:^|[,;:]\s*)if\s*$/i;

const SCIENTIFIC_ABBREVIATION_DOT_PATTERN =
  /(?:^|[^\p{L}\p{N}])(?:approx|ca|cf|est|min|max|avg|std|vol|pp|p|tabs?|suppl?|figs?|eqs?|vs|et\s+al|al|e\.g|i\.e|dr|no|ref)\.$/iu;

// Tier 1: Unambiguous nitric-oxide syntax (safe to strip without extra biochemical context,
// once English negation-introducer and ALL-CAPS guards have passed).
const NITRIC_OXIDE_SYNTHASE_AFTER_RE = /^(?:[ \t]+|-)synthase(?:-derived)?\b/i;
const NITRIC_OXIDE_HYPHENATED_AFTER_RE = /^-(?:mediated|dependent|derived|releasing|induced|producing)\b/i;
const NITRIC_OXIDE_UNAMBIGUOUS_SPACE_AFTER_RE = /^[ \t]+(?:scavengers?|bioavailability)\b/i;

const NITRIC_OXIDE_SLASH_AFTER_RE = /^\/(?:cGMP|sGC|PKG|NOS|eNOS|iNOS|nNOS|ROS|O2|ONOO)\b/i;
const NITRIC_OXIDE_SLASH_BEFORE_RE = /\b(?:eNOS|iNOS|nNOS|NOS|cGMP|sGC|PKG|ROS)\/$/i;

// ALL-CAPS guard: uppercase "NO" followed by another ALL-CAPS word (e.g. "NO DONOR CELLS", "NO EFFECT")
// is treated as English negation rather than nitric oxide (except exact slash/hyphen/synthase tokens).
const NO_ALL_CAPS_FOLLOWING_RE = /^[ \t]+[A-Z]{2,}\b/;

// Tier 2: Biochemical NO nouns requiring explicit nitric-oxide chemical context (or a direct
// prenominal physiological/chemical modifier like "Endothelial NO levels"), NEVER at sentence
// start, NEVER followed by "of" (which quantifies another substance as English negation), and
// NEVER after a negation introducer or in ALL-CAPS text.
const NITRIC_OXIDE_BIOCHEMICAL_AFTER_RE =
  /^(?:[ \t]+|-)(?:levels?|concentrations?|production|synthesis|signaling|signalling|release|pathway|metabolites?|radicals?|generation|accumulation|output|flux|availability|content|oxidation|inhalation)\b(?![ \t]+of\b)/i;

// Unambiguous quantitative measured-change subject ("NO levels increased by 35%"):
// exclusively plural levels/concentrations immediately followed by a numeric magnitude change.
const NITRIC_OXIDE_QUANTITATIVE_LEVEL_CHANGE_AFTER_RE =
  /^[ \t]+(?:levels|concentrations)[ \t]+(?:increased|decreased|rose|fell|dropped|declined)[ \t]+by[ \t]+\d/i;

// Tier 2 donor: requires explicit nitric-oxide chemical evidence in localWindow, NOT at sentence
// start, NOT preceded by a negation introducer, NOT followed by a hyphen ("NO donor-derived"),
// EITHER preceded by a determiner/modifier ("the NO donor", "exogenous NO donor") OR immediately
// followed by a chemical donor compound/acronym, AND NOT followed within 3 words by biological/
// transplant/recipient nouns ("NO donor T cells", "NO donor stem cells", "NO donor bone marrow").
const NITRIC_OXIDE_DONOR_AFTER_RE = /^(?:[ \t]+|-)donors?\b(?![ \t]*[-–—])/i;
const NO_DONOR_DETERMINER_OR_MODIFIER_BEFORE_RE =
  /\b(?:the|an?|this|that|exogenous|endogenous|chemical|small-molecule|synthetic|direct|organic|pharmacological)\s+$/i;
const NO_DONOR_CHEMICAL_ACRONYM_AFTER_RE =
  /^(?:[ \t]+|-)donors?[ \t]+\(?(?:SNAP|DETA(?:-?NONOate)?|NONOate|GSNO|SIN-1|DEA(?:-?NONOate)?|PAPA(?:-?NONOate)?)\b/;
const NO_DONOR_CHEMICAL_NAME_AFTER_RE =
  /^(?:[ \t]+|-)donors?[ \t]+\(?(?:nitroglycerin|nitroprusside|sodium[ \t]+nitroprusside|molsidomine)\b/i;
const NO_DONOR_BIOLOGICAL_WITHIN_3_WORDS_AFTER_RE =
  /^(?:[ \t]+|-)donors?(?:[ \t]+[A-Za-z0-9+/_-]+){0,2}[ \t]+(?:cells?|tissues?|organs?|grafts?|marrow|blood|patients?|animals?|mice|rats?|recipients?|samples?|subjects?|groups?|cohorts?|lines?|derived|specific|matched|mismatched|chimerism|engraftment|dna|rna|antigens?|hla|lymphocytes?|leukocytes?|macrophages?|monocytes?|neutrophils?|platelets?|splenocytes?|pbmcs?)\b/i;

// Tier 2 qualified ambiguous nouns: strip ONLY with explicit local nitric-oxide chemical evidence,
// NOT at sentence start, directly preceded by a biochemical modifier (e.g. "exogenous NO treatment"),
// never followed by "of", and never before outcome nouns.
const NITRIC_OXIDE_QUALIFIED_AFTER_RE =
  /^(?:[ \t]+|-)(?:treatment|therapy|binding|expression|activity|exposure|inhibition|inhibitors?|depletion)\b(?![ \t]+of\b)/i;
const NO_CHEMICAL_MODIFIER_BEFORE_RE =
  /\b(?:exogenous|endogenous|basal|intracellular|extracellular|vascular|endothelial|neuronal|inducible|constitutive)\s+$/i;
const NO_TREATMENT_OUTCOME_AFTER_RE =
  /^(?:[ \t]+|-)(?:treatment|therapy)[ \t]+(?:effects?|benefits?|responses?|differences?|groups?|arms?|was|were)\b/i;

// Explicit nitric-oxide chemical evidence only (tissue/physiology names like "endothelial",
// "endothelium", "vascular", or "vasodilation" alone NEVER license stripping uppercase "NO").
const LOCAL_NITRIC_OXIDE_EVIDENCE_RE =
  /\b(?:nitric\s+oxide|eNOS|iNOS|nNOS|NOS[123]|L-NAME|L-arginine|nitrite|nitrate|cGMP|sGC|S-?nitrosylat\w*|sodium\s+nitroprusside|nitroprusside)\b/i;
// Only truly unambiguous nitric-oxide chemical agents may self-license local chemical context;
// ambiguous acronyms like SNP (single nucleotide polymorphism) or SNAP require independent evidence.
const LOCAL_NITRIC_OXIDE_CHEMICAL_AGENT_RE = /\b(?:NOx|NONOate|GSNO)\b/;

const NO_NEGATION_INTRODUCER_BEFORE_RE =
  /\b(?:there\s+(?:was|were|is|are|has\s+been|have\s+been)|found|showed|observed|had|with|produced|detected|exhibited|demonstrated|revealed|saw|noted|reported|indicated|yielded)\s+$/i;

const NO_NEGATION_TARGET_FOLLOWING_RE =
  /^[ \t]+(?:statistically|significant(?:ly)?|difference|effect|change|evidence|association|correlation|benefit|improvement|reduction|increase|decrease|enrichment|signal|gain|clear|detectable|measurable|meaningful|apparent|observed|longer|further|more|other|such|patients|subjects|samples|data|cases|deaths|events|response|survival|toxicity|impact|relation|relationship|link|trend)\b/i;

function isScientificAbbreviationPeriod(text: string, dotIndex: number): boolean {
  if (dotIndex <= 0) return false;
  const slice = text.slice(Math.max(0, dotIndex - 14), dotIndex + 1);
  if (SCIENTIFIC_ABBREVIATION_DOT_PATTERN.test(slice)) {
    return true;
  }
  // Single-letter genus or initial abbreviation followed by whitespace + lowercase species/word
  // (e.g. "S. aureus", "E. coli", "C. elegans", "D. melanogaster", "H. sapiens").
  const prevChar = text[dotIndex - 1]!;
  const beforePrev = dotIndex >= 2 ? text[dotIndex - 2]! : "";
  if (/^[A-Z]$/.test(prevChar) && (beforePrev === "" || !/[\p{L}\p{N}]/u.test(beforePrev))) {
    if (/^\s+[a-z]/.test(text.slice(dotIndex + 1))) {
      return true;
    }
  }
  return false;
}

function stripBenignNonNegationTokens(
  raw: string,
  options?: {
    precedingContext?: string;
    followingContext?: string;
    localBiochemicalContext?: string;
  },
): string {
  const precedingContext = options?.precedingContext ?? "";
  const followingContext = options?.followingContext ?? "";
  const localBiochemicalContext = options?.localBiochemicalContext ?? "";
  const hasLocalNitricOxideEvidence =
    localBiochemicalContext.length > 0 &&
    (LOCAL_NITRIC_OXIDE_EVIDENCE_RE.test(localBiochemicalContext) ||
      LOCAL_NITRIC_OXIDE_CHEMICAL_AGENT_RE.test(localBiochemicalContext));
  return raw
    .replace(BENIGN_PREPOSITIONAL_WITHOUT_PATTERN, " ")
    .replace(BENIGN_NON_NEGATION_PHRASE_PATTERN, " ")
    .replace(BENIGN_NULL_HYPOTHESIS_REJECTION_PATTERN, " ")
    // Number abbreviations ("Patient No. 4", "No. 5", "Sample no. 12", "NO. 3") are never negation.
    .replace(/\b(?:No|NO)\.\s*(?=[A-Za-z0-9#])/g, " ")
    .replace(/\bno\.\s*(?=\d)/g, " ")
    // Airtight two-tier uppercase "NO" nitric-oxide handling: apply English negation & ALL-CAPS guards
    // before any Tier 1 or Tier 2 stripping; require explicit nitric-oxide chemical context and enforce
    // sentence-start, "of", and biological-donor exclusions on every Tier 2 match.
    .replace(/\bNO\b/g, (match, offset: number, source: string) => {
      const beforeNo = precedingContext + source.slice(0, offset);
      const afterNo = source.slice(offset + match.length) + followingContext;
      if (NO_NEGATION_TARGET_FOLLOWING_RE.test(afterNo)) {
        return match;
      }
      if (NITRIC_OXIDE_SLASH_AFTER_RE.test(afterNo) || NITRIC_OXIDE_SLASH_BEFORE_RE.test(beforeNo)) {
        return " ";
      }
      if (NO_NEGATION_INTRODUCER_BEFORE_RE.test(beforeNo)) {
        return match;
      }
      if (NITRIC_OXIDE_SYNTHASE_AFTER_RE.test(afterNo) || NITRIC_OXIDE_HYPHENATED_AFTER_RE.test(afterNo)) {
        return " ";
      }
      if (NO_ALL_CAPS_FOLLOWING_RE.test(afterNo)) {
        return match;
      }
      if (NITRIC_OXIDE_UNAMBIGUOUS_SPACE_AFTER_RE.test(afterNo)) {
        return " ";
      }
      if (/\(\s*$/.test(beforeNo) && /^\s*\)/.test(afterNo)) {
        const afterParen = afterNo.replace(/^\s*\)/, "");
        const hasParenNoContext = /\bnitric\s+oxide\s*\(\s*$/i.test(beforeNo) || hasLocalNitricOxideEvidence;
        if (hasParenNoContext && !NO_NEGATION_TARGET_FOLLOWING_RE.test(afterParen)) {
          return " ";
        }
      }
      if (NITRIC_OXIDE_QUANTITATIVE_LEVEL_CHANGE_AFTER_RE.test(afterNo)) {
        return " ";
      }
      const isAtSentenceStart = /(?:^|[.!?]\s+)(?:[\s"'“‘(\[])*$/.test(beforeNo);
      if (
        !isAtSentenceStart &&
        hasLocalNitricOxideEvidence &&
        NITRIC_OXIDE_DONOR_AFTER_RE.test(afterNo) &&
        !NO_DONOR_BIOLOGICAL_WITHIN_3_WORDS_AFTER_RE.test(afterNo) &&
        (NO_DONOR_DETERMINER_OR_MODIFIER_BEFORE_RE.test(beforeNo) ||
          NO_DONOR_CHEMICAL_ACRONYM_AFTER_RE.test(afterNo) ||
          NO_DONOR_CHEMICAL_NAME_AFTER_RE.test(afterNo))
      ) {
        return " ";
      }
      if (
        !isAtSentenceStart &&
        NITRIC_OXIDE_BIOCHEMICAL_AFTER_RE.test(afterNo) &&
        (hasLocalNitricOxideEvidence || NO_CHEMICAL_MODIFIER_BEFORE_RE.test(beforeNo))
      ) {
        return " ";
      }
      if (
        !isAtSentenceStart &&
        hasLocalNitricOxideEvidence &&
        NO_CHEMICAL_MODIFIER_BEFORE_RE.test(beforeNo) &&
        NITRIC_OXIDE_QUALIFIED_AFTER_RE.test(afterNo) &&
        !NO_TREATMENT_OUTCOME_AFTER_RE.test(afterNo)
      ) {
        return " ";
      }
      return match;
    });
}

const POST_DOT_CITATION_SUFFIX_RE =
  /^(?:\[\d+(?:\s*[,–—-]\s*\d+)*\]|\(\d+(?:\s*[,–—-]\s*\d+)*\)|\d+(?:[,–—-]\d+)*)(?=\s|$)/;

function matchSentenceEndingPeriod(text: string, dotIndex: number): { afterBoundary: number } | null {
  if (isScientificAbbreviationPeriod(text, dotIndex)) {
    return null;
  }
  const prev = dotIndex > 0 ? text[dotIndex - 1]! : "";
  const next = dotIndex + 1 < text.length ? text[dotIndex + 1]! : "";
  if (/\d/.test(prev) && /\d/.test(next)) {
    return null;
  }
  if (dotIndex + 1 >= text.length || /\s/.test(next)) {
    return { afterBoundary: dotIndex + 1 };
  }
  // Treat superscript/bracketed citation numbers right after a sentence-ending period
  // (e.g. "survival.12 ", "survival.[12] ", "survival.12,13 ") as a sentence boundary.
  const citationMatch = POST_DOT_CITATION_SUFFIX_RE.exec(text.slice(dotIndex + 1));
  if (citationMatch !== null && (prev === "" || !/\d/.test(prev) || next === "[" || next === "(")) {
    return { afterBoundary: dotIndex + 1 + citationMatch[0].length };
  }
  return null;
}

function findPreviousSentenceStart(text: string, fromIndex: number): { sentStart: number; boundaryIdx: number } {
  for (let i = fromIndex - 1; i >= 0; i -= 1) {
    const ch = text[i]!;
    if (ch === "!" || ch === "?") {
      return { sentStart: i + 1, boundaryIdx: i };
    }
    if (ch === ".") {
      const boundary = matchSentenceEndingPeriod(text, i);
      if (boundary !== null) {
        return { sentStart: Math.min(fromIndex, boundary.afterBoundary), boundaryIdx: i };
      }
    }
  }
  return { sentStart: 0, boundaryIdx: -1 };
}

function findNextSentenceEnd(text: string, fromIndex: number): { sentEnd: number; afterBoundary: number } {
  for (let i = fromIndex; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "!" || ch === "?") {
      return { sentEnd: i, afterBoundary: i + 1 };
    }
    if (ch === ".") {
      const boundary = matchSentenceEndingPeriod(text, i);
      if (boundary !== null) {
        return { sentEnd: i, afterBoundary: boundary.afterBoundary };
      }
    }
  }
  return { sentEnd: text.length, afterBoundary: text.length };
}

function extractSurroundingSentenceSlices(
  text: string,
  start: number,
  end: number,
): { before: string; after: string; sentStart: number; sentEnd: number; localWindow: string } {
  // Walk backwards/forwards to nearest sentence boundaries, skipping decimal dots and scientific abbreviations.
  const curStart = findPreviousSentenceStart(text, start);
  const curEnd = findNextSentenceEnd(text, end);

  // Local 2-sentence window around the containing sentence: immediately preceding sentence +
  // containing sentence + immediately following sentence (never unrelated distant parts of the page).
  let prevSentStart = curStart.sentStart;
  if (curStart.boundaryIdx > 0) {
    let prevCursor = curStart.boundaryIdx - 1;
    while (prevCursor >= 0 && /[\s.!?]/.test(text[prevCursor]!)) {
      prevCursor -= 1;
    }
    prevSentStart = prevCursor < 0 ? 0 : findPreviousSentenceStart(text, prevCursor + 1).sentStart;
  }

  let nextSentEnd = curEnd.afterBoundary;
  if (curEnd.afterBoundary < text.length) {
    let nextCursor = curEnd.afterBoundary;
    while (nextCursor < text.length && /[\s.!?]/.test(text[nextCursor]!)) {
      nextCursor += 1;
    }
    if (nextCursor < text.length) {
      nextSentEnd = findNextSentenceEnd(text, nextCursor).afterBoundary;
    }
  }

  return {
    before: text.slice(curStart.sentStart, start),
    after: text.slice(end, curEnd.sentEnd),
    sentStart: curStart.sentStart,
    sentEnd: curEnd.sentEnd,
    localWindow: text.slice(prevSentStart, nextSentEnd),
  };
}

const MAX_PASSAGE_SURROUNDING_CONTEXT_CHARS = 600;
const MAX_PASSAGE_INCONCLUSIVE_REASON_CHARS = 300;

function truncateInconclusiveReason(reason: string): string {
  const normalized = reason.replace(/\s+/g, " ").trim();
  if (normalized.length <= MAX_PASSAGE_INCONCLUSIVE_REASON_CHARS) {
    return normalized;
  }
  return `${normalized.slice(0, MAX_PASSAGE_INCONCLUSIVE_REASON_CHARS - 1).trimEnd()}…`;
}

function formatSurroundingContextSnippet(
  text: string,
  sentStart: number,
  sentEnd: number,
  matchStart: number,
  matchEnd: number,
): string {
  const includeTerminator = sentEnd < text.length && (text[sentEnd] === "." || text[sentEnd] === "!" || text[sentEnd] === "?");
  const rawEnd = includeTerminator ? sentEnd + 1 : sentEnd;
  const fullSentence = text.slice(sentStart, rawEnd).replace(/\s+/g, " ").trim();
  if (fullSentence.length <= MAX_PASSAGE_SURROUNDING_CONTEXT_CHARS) {
    return fullSentence;
  }
  const matchLen = Math.max(0, matchEnd - matchStart);
  const budget = Math.max(80, Math.floor((MAX_PASSAGE_SURROUNDING_CONTEXT_CHARS - Math.min(matchLen, 360)) / 2));
  const winStart = Math.max(sentStart, matchStart - budget);
  const winEnd = Math.min(rawEnd, matchEnd + budget);
  const snippet = text.slice(winStart, winEnd).replace(/\s+/g, " ").trim();
  const prefix = winStart > sentStart ? "…" : "";
  const suffix = winEnd < rawEnd ? "…" : "";
  return `${prefix}${snippet}${suffix}`.slice(0, MAX_PASSAGE_SURROUNDING_CONTEXT_CHARS);
}

type OccurrenceContextStatus =
  | { status: "clean" }
  | { status: "negated"; reason: string }
  | { status: "ambiguous"; reason: string };

/**
 * Single airtight sentence-context rule (Decision 1):
 * Strip listed benign non-negating phrases from the text in the containing sentence OUTSIDE the
 * quotation (both preceding and following). If ANY listed negation, refutation, uncertainty/hedging,
 * or contrast/scope cue remains anywhere outside the quotation — without requiring punctuation before
 * it and even if the quotation itself contains a negation — mark the occurrence non-clean
 * (`negated` or `ambiguous`, both returned as `inconclusive` to callers). Quoting the complete
 * sentence leaves no cue outside the quotation and verifies cleanly.
 */
function evaluateSentenceNegationContext(
  beforeRaw: string,
  sourceQuoteRaw: string,
  afterRaw: string,
  localBiochemicalContext?: string,
): OccurrenceContextStatus {
  const localBio = localBiochemicalContext ?? `${beforeRaw}${sourceQuoteRaw}${afterRaw}`;
  const quoteCleaned = stripBenignNonNegationTokens(sourceQuoteRaw, {
    precedingContext: beforeRaw,
    followingContext: afterRaw,
    localBiochemicalContext: localBio,
  });
  const beforeCleaned = stripBenignNonNegationTokens(beforeRaw, {
    followingContext: `${sourceQuoteRaw}${afterRaw}`,
    localBiochemicalContext: localBio,
  }).trim();
  const afterCleaned = stripBenignNonNegationTokens(afterRaw, {
    precedingContext: `${beforeRaw}${sourceQuoteRaw}`,
    localBiochemicalContext: localBio,
  }).trim();

  // 1. Direct negation or refutation cues preceding the quote (including phrases spanning the before/quote boundary,
  //    such as "NO " + "SIGNIFICANT EFFECT...", "NO " + "DONOR CELLS...", or "We found no " + "donor cells...").
  let directBeforeMatch =
    DIRECT_VERBAL_EFFECT_NEGATION_PATTERN.exec(beforeCleaned) ??
    SENTENCE_REFUTATION_PATTERN.exec(beforeCleaned);
  if (directBeforeMatch === null && beforeCleaned.length > 0) {
    const boundaryProbe = `${beforeCleaned} ${quoteCleaned.trimStart()}`;
    const boundaryMatch =
      DIRECT_VERBAL_EFFECT_NEGATION_PATTERN.exec(boundaryProbe) ??
      SENTENCE_REFUTATION_PATTERN.exec(boundaryProbe);
    if (boundaryMatch !== null && boundaryMatch.index < beforeCleaned.length) {
      directBeforeMatch = boundaryMatch;
    } else if (quoteCleaned.trimStart().length > 0) {
      directBeforeMatch = /\bno$/i.exec(beforeCleaned) ?? /^no\s+\S+/i.exec(beforeCleaned);
    }
  }
  if (directBeforeMatch !== null) {
    return {
      status: "negated",
      reason: `quote omits preceding negation "${directBeforeMatch[0]}" in the same sentence`,
    };
  }

  // 2. Direct negation or refutation cues anywhere after the quote in the same sentence (no comma required).
  const directAfterMatch =
    DIRECT_VERBAL_EFFECT_NEGATION_PATTERN.exec(afterCleaned) ??
    SENTENCE_REFUTATION_PATTERN.exec(afterCleaned);
  if (directAfterMatch !== null) {
    return {
      status: "negated",
      reason: `quote omits following negation "${directAfterMatch[0].trim()}" in the same sentence`,
    };
  }

  // 3. Uncertainty / hedging cues or conditional framing anywhere outside the quote in the same sentence.
  const uncertaintyBefore = UNCERTAINTY_HEDGING_CUE_PATTERN.exec(beforeCleaned);
  if (uncertaintyBefore !== null) {
    return {
      status: "ambiguous",
      reason: `ambiguous uncertainty/hedging cue ("${uncertaintyBefore[0]}") in surrounding sentence`,
    };
  }
  const uncertaintyAfter = UNCERTAINTY_HEDGING_CUE_PATTERN.exec(afterCleaned);
  if (uncertaintyAfter !== null) {
    return {
      status: "ambiguous",
      reason: `ambiguous uncertainty/hedging cue ("${uncertaintyAfter[0]}") in surrounding sentence`,
    };
  }
  const conditionalFrameBefore = PRECEDING_CONDITIONAL_FRAME_RE.exec(beforeCleaned);
  if (conditionalFrameBefore !== null) {
    return {
      status: "ambiguous",
      reason: `ambiguous framing ("${conditionalFrameBefore[0].trim()}") in surrounding sentence`,
    };
  }

  // 4. Contrast / scope cues anywhere outside the quote in the same sentence (no comma required).
  const contrastBefore = CONTRAST_SCOPE_CUE_PATTERN.exec(beforeCleaned);
  if (contrastBefore !== null) {
    return {
      status: "ambiguous",
      reason: `ambiguous contrast/scope cue ("${contrastBefore[0]}") in surrounding sentence`,
    };
  }
  const contrastAfter = CONTRAST_SCOPE_CUE_PATTERN.exec(afterCleaned);
  if (contrastAfter !== null) {
    return {
      status: "ambiguous",
      reason: `ambiguous contrast/scope cue ("${contrastAfter[0]}") in surrounding sentence`,
    };
  }

  // 5. Any remaining negation cue (e.g., standalone "not" in ", not in humans", "lack", "neither", "nor")
  //    anywhere outside the quote in the same sentence — even if the quote itself contains a negation.
  const ambiguousBefore = AMBIGUOUS_NEGATION_CUE_PATTERN.exec(beforeCleaned);
  if (ambiguousBefore !== null) {
    return {
      status: "ambiguous",
      reason: `ambiguous preceding negation context ("${ambiguousBefore[0]}") in surrounding sentence`,
    };
  }
  const ambiguousAfter = AMBIGUOUS_NEGATION_CUE_PATTERN.exec(afterCleaned);
  if (ambiguousAfter !== null) {
    return {
      status: "ambiguous",
      reason: `ambiguous following negation context ("${ambiguousAfter[0]}") in surrounding sentence`,
    };
  }

  return { status: "clean" };
}

function normalizePassageWordsWithOrigOffsets(
  pageCase: string,
  collapseSplit: boolean,
): { text: string; origStarts: number[]; origEnds: number[] } {
  const chars: string[] = [];
  const origStarts: number[] = [];
  const origEnds: number[] = [];

  const pushSpace = (idx: number): void => {
    if (chars.length > 0 && chars[chars.length - 1] !== " ") {
      chars.push(" ");
      origStarts.push(idx);
      origEnds.push(idx + 1);
    }
  };
  const pushStr = (s: string, start: number, end: number): void => {
    for (let k = 0; k < s.length; k += 1) {
      chars.push(s[k]!);
      origStarts.push(start);
      origEnds.push(end);
    }
  };

  for (let i = 0; i < pageCase.length; ) {
    const cp = pageCase.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const step = ch.length;
    if (ch === "\u2264" || ch === "\u2265") {
      pushSpace(i);
      pushStr(ch === "\u2264" ? "<=" : ">=", i, i + step);
      pushSpace(i + step);
      i += step;
      continue;
    }
    if ((ch === "<" || ch === ">") && pageCase[i + 1] === "=") {
      pushSpace(i);
      pushStr(ch, i, i + 1);
      pushStr("=", i + 1, i + 2);
      pushSpace(i + 2);
      i += 2;
      continue;
    }
    if (ch === "<" || ch === ">" || ch === "=" || ch === "\u00b1") {
      pushSpace(i);
      pushStr(ch, i, i + step);
      pushSpace(i + step);
      i += step;
      continue;
    }
    if (ch === ".") {
      const prevChar = i > 0 ? String.fromCodePoint(pageCase.codePointAt(i - 1)!) : "";
      const nextChar = i + 1 < pageCase.length ? String.fromCodePoint(pageCase.codePointAt(i + 1)!) : "";
      if ((prevChar.length > 0 && /\p{L}/u.test(prevChar)) || !/\p{N}/u.test(nextChar)) {
        pushSpace(i);
      } else {
        pushStr(".", i, i + 1);
      }
      i += 1;
      continue;
    }
    if (ch === ",") {
      const prevChar = i > 0 ? String.fromCodePoint(pageCase.codePointAt(i - 1)!) : "";
      const nextChar = i + 1 < pageCase.length ? String.fromCodePoint(pageCase.codePointAt(i + 1)!) : "";
      if (!/\p{N}/u.test(prevChar) || !/\p{N}/u.test(nextChar)) {
        pushSpace(i);
      } else {
        pushStr(",", i, i + 1);
      }
      i += 1;
      continue;
    }
    if (/[\p{L}\p{N}+\-%^]/u.test(ch)) {
      pushStr(ch.toLowerCase(), i, i + step);
    } else {
      pushSpace(i);
    }
    i += step;
  }

  while (chars.length > 0 && chars[chars.length - 1] === " ") {
    chars.pop();
    origStarts.pop();
    origEnds.pop();
  }

  if (!collapseSplit) {
    return { text: chars.join(""), origStarts, origEnds };
  }

  const collapsedChars: string[] = [];
  const collapsedStarts: number[] = [];
  const collapsedEnds: number[] = [];
  for (let k = 0; k < chars.length; k += 1) {
    if (chars[k] === " ") {
      const prev = k >= 1 ? chars[k - 1]! : "";
      const prev2 = k >= 2 ? chars[k - 2]! : "";
      const next = k + 1 < chars.length ? chars[k + 1]! : "";
      const next2 = k + 2 < chars.length ? chars[k + 2]! : "";
      // Collapse numeric range spacing ("5 - 10" -> "5-10") symmetrically on both sides of "-".
      const collapseBeforeRangeDash =
        /\d/.test(prev) &&
        next === "-" &&
        (next2 === " " ? k + 3 < chars.length && /\d/.test(chars[k + 3]!) : /\d/.test(next2));
      const prevNonSpaceIdx = (() => {
        let j = k - 2;
        while (j >= 0 && chars[j] === " ") j -= 1;
        return j;
      })();
      const prevNonSpace = prevNonSpaceIdx >= 0 ? chars[prevNonSpaceIdx]! : "";
      const collapseAfterRangeDash = prev === "-" && /\d/.test(prevNonSpace) && /\d/.test(next);
      // Collapse split unary sign ("- 5" -> "-5") ONLY when not preceded by a digit or "%"
      // (so "5% - 10%" is never turned into "5% -10%").
      const collapseSign =
        (prev === "+" || prev === "-") &&
        (k < 2 || /[\s([{:;=<>±]/.test(prev2)) &&
        !/[\d%]/.test(prevNonSpace) &&
        /\d/.test(next);
      const collapsePct = /\d/.test(prev) && next === "%";
      if (collapseBeforeRangeDash || collapseAfterRangeDash || collapseSign || collapsePct) {
        continue;
      }
    }
    collapsedChars.push(chars[k]!);
    collapsedStarts.push(origStarts[k]!);
    collapsedEnds.push(origEnds[k]!);
  }
  return { text: collapsedChars.join(""), origStarts: collapsedStarts, origEnds: collapsedEnds };
}

export interface PassageVerificationResult {
  verified: boolean;
  inconclusive?: boolean;
  negationDetected?: boolean;
  reason?: string;
  surroundingContext?: string;
}

/**
 * Verifies a passage quote against page/document text across all match occurrences, enforcing:
 * - Short-excerpt length / bare-stat guard (requiring named figureOrTable anchor on page when relied on)
 * - Unicode superscript normalization (`10⁵` -> `10^5`, never `105`)
 * - De-hyphenated and hyphen-preserved line wraps (`meta-\nanalysis`, `COVID-\n19`, `3-\nfold`)
 * - Numeric range dash vs unary negative sign separation (`5-10` / `5–10` vs `-5`)
 * - Split minus/percent normalization (`- 0.5` <-> `-0.5`, `5 %` <-> `5%`)
 * - Case-sensitive scientific units (`mM` vs `mm`, `nM` vs `nm`, `pH`, `kDa`, `mL`, `MHz`, `eV`, etc.)
 * - Per-occurrence preceding & following sentence negation context checks
 */
export function verifyPassageInText(
  pageText: string,
  quote: string,
  options?: { figureOrTable?: string },
): PassageVerificationResult {
  const lengthCheck = validatePassageQuoteLength(quote, options?.figureOrTable);
  if (!lengthCheck.ok) {
    return { verified: false, reason: lengthCheck.reason };
  }
  const standaloneLengthCheck = validatePassageQuoteLength(quote, undefined);
  if (
    !standaloneLengthCheck.ok &&
    typeof options?.figureOrTable === "string" &&
    options.figureOrTable.trim().length > 0 &&
    !pageContainsFigureOrTableAnchor(pageText, options.figureOrTable)
  ) {
    return {
      verified: false,
      reason: `short quote relies on figureOrTable "${options.figureOrTable.trim()}", which was not found on the cited page`,
    };
  }

  let unitMismatchReason: string | undefined;
  let negationReason: string | undefined;
  let negationContext: string | undefined;
  let ambiguousReason: string | undefined;
  let ambiguousContext: string | undefined;

  const evaluateCandidatePair = (
    pageCasePreserving: string,
    quoteCasePreserving: string,
    collapseSplitTokens: boolean,
  ): string | undefined => {
    const pagePrepared = collapseSplitTokens
      ? collapseSplitNumericSignsAndPercent(pageCasePreserving)
      : pageCasePreserving;
    const quotePrepared = collapseSplitTokens
      ? collapseSplitNumericSignsAndPercent(quoteCasePreserving)
      : quoteCasePreserving;
    const pageLower = pagePrepared.toLowerCase();
    const quoteLower = quotePrepared.toLowerCase();
    if (quoteLower.length === 0) return undefined;

    const matches = findAllBoundaryMatches(pageLower, quoteLower);
    for (const m of matches) {
      // Slice the case-preserving source around the matched span (same length for standard text,
      // bounded safely if Unicode case-folding ever shifted indices).
      const clampedEnd = Math.min(pagePrepared.length, m.end);
      const sourceSlice = pagePrepared.slice(m.start, clampedEnd);
      const unitMismatch = findCaseSensitiveUnitMismatch(sourceSlice, quotePrepared);
      if (unitMismatch !== undefined) {
        unitMismatchReason ??= unitMismatch;
        continue;
      }

      const { before, after, sentStart, sentEnd, localWindow } = extractSurroundingSentenceSlices(
        pagePrepared,
        m.start,
        clampedEnd,
      );
      const contextSnippet = formatSurroundingContextSnippet(pagePrepared, sentStart, sentEnd, m.start, clampedEnd);
      const ctx = evaluateSentenceNegationContext(before, sourceSlice, after, localWindow);
      if (ctx.status === "clean") {
        return contextSnippet;
      }
      if (ctx.status === "negated") {
        if (negationReason === undefined) {
          negationReason = ctx.reason;
          negationContext = contextSnippet;
        }
      } else if (ambiguousReason === undefined) {
        ambiguousReason = ctx.reason;
        ambiguousContext = contextSnippet;
      }
    }
    return undefined;
  };

  // Try exact (de-hyphenated & hyphen-preserved) and split-sign/percent variants first.
  for (const preserveHyphens of [false, true]) {
    const pageCase = normalizePassageCasePreserving(pageText, preserveHyphens);
    const quoteCase = normalizePassageCasePreserving(quote, preserveHyphens);
    const exactCtx = evaluateCandidatePair(pageCase, quoteCase, false);
    if (exactCtx !== undefined) {
      return { verified: true, ...(exactCtx.length > 0 ? { surroundingContext: exactCtx } : {}) };
    }
    const splitCtx = evaluateCandidatePair(pageCase, quoteCase, true);
    if (splitCtx !== undefined) {
      return { verified: true, ...(splitCtx.length > 0 ? { surroundingContext: splitCtx } : {}) };
    }
  }

  // Word-normalized fallback (handles punctuation/comparator spacing differences while preserving
  // signs, comparators, decimals, superscripts, case-sensitive scientific units, and negation context
  // against the original sentence bounds in `pageCase`).
  for (const preserveHyphens of [false, true]) {
    const pageCase = normalizePassageCasePreserving(pageText, preserveHyphens);
    const quoteCase = normalizePassageCasePreserving(quote, preserveHyphens);
    const wordQuoteRaw = normalizePassageWords(quoteCase);
    for (const collapseSplit of [false, true]) {
      const wordQuote = collapseSplit ? collapseSplitNumericSignsAndPercent(wordQuoteRaw) : wordQuoteRaw;
      if (wordQuote.length < 8) continue;
      const mappedPage = normalizePassageWordsWithOrigOffsets(pageCase, collapseSplit);
      const matches = findAllBoundaryMatches(mappedPage.text, wordQuote);
      if (matches.length === 0) continue;

      for (const m of matches) {
        const origStart = mappedPage.origStarts[m.start] ?? 0;
        const origEnd = Math.min(pageCase.length, mappedPage.origEnds[Math.max(m.start, m.end - 1)] ?? pageCase.length);
        const sourceSlice = pageCase.slice(origStart, origEnd);
        const unitMismatch = findCaseSensitiveUnitMismatch(sourceSlice, quoteCase);
        if (unitMismatch !== undefined) {
          unitMismatchReason ??= unitMismatch;
          continue;
        }
        // Locate exact surrounding sentence bounds in `pageCase` so sentence boundaries and
        // clause punctuation (e.g. "Without adjustment,") remain intact for negation checks.
        const { before, after, sentStart, sentEnd, localWindow } = extractSurroundingSentenceSlices(
          pageCase,
          origStart,
          origEnd,
        );
        const contextSnippet = formatSurroundingContextSnippet(pageCase, sentStart, sentEnd, origStart, origEnd);
        const ctx = evaluateSentenceNegationContext(before, sourceSlice, after, localWindow);
        if (ctx.status === "clean") {
          return { verified: true, ...(contextSnippet.length > 0 ? { surroundingContext: contextSnippet } : {}) };
        }
        if (ctx.status === "negated") {
          if (negationReason === undefined) {
            negationReason = ctx.reason;
            negationContext = contextSnippet;
          }
        } else if (ambiguousReason === undefined) {
          ambiguousReason = ctx.reason;
          ambiguousContext = contextSnippet;
        }
      }
    }
  }

  if (unitMismatchReason !== undefined) {
    return { verified: false, reason: unitMismatchReason };
  }
  if (negationReason !== undefined) {
    return {
      verified: false,
      inconclusive: true,
      negationDetected: true,
      reason: negationReason,
      ...(negationContext !== undefined && negationContext.length > 0 ? { surroundingContext: negationContext } : {}),
    };
  }
  if (ambiguousReason !== undefined) {
    return {
      verified: false,
      inconclusive: true,
      reason: ambiguousReason,
      ...(ambiguousContext !== undefined && ambiguousContext.length > 0 ? { surroundingContext: ambiguousContext } : {}),
    };
  }
  return { verified: false };
}

/**
 * Evaluates a passage quote across ordered PDF text extractions (e.g. -tsv, -raw, -layout, default),
 * ensuring a later fallback extraction NEVER silently verifies a quote that an earlier extraction
 * rejected for negation (returns inconclusive on conflicting extraction readings).
 */
export function verifyPassageAcrossExtractions(
  extractions: readonly string[],
  quote: string,
  options?: { figureOrTable?: string; resultCache?: Map<string, PassageVerificationResult> },
): PassageVerificationResult {
  let negationDiagnostic: PassageVerificationResult | undefined;
  let ambiguousDiagnostic: PassageVerificationResult | undefined;
  let lastDiagnostic: PassageVerificationResult | undefined;

  for (const pageText of extractions) {
    let res = options?.resultCache?.get(pageText);
    if (res === undefined) {
      res = verifyPassageInText(pageText, quote, options);
      options?.resultCache?.set(pageText, res);
    }
    if (res.verified) {
      if (negationDiagnostic !== undefined) {
        const ctx = negationDiagnostic.surroundingContext ?? res.surroundingContext;
        return {
          verified: false,
          inconclusive: true,
          negationDetected: true,
          reason: `conflicting PDF extraction readings: ${negationDiagnostic.reason ?? "negated in earlier extraction"}`,
          ...(ctx !== undefined ? { surroundingContext: ctx } : {}),
        };
      }
      if (ambiguousDiagnostic !== undefined) {
        const ctx = ambiguousDiagnostic.surroundingContext ?? res.surroundingContext;
        return {
          verified: false,
          inconclusive: true,
          reason: `conflicting PDF extraction readings: ${ambiguousDiagnostic.reason ?? "ambiguous negation context in earlier extraction"}`,
          ...(ctx !== undefined ? { surroundingContext: ctx } : {}),
        };
      }
      return res;
    }
    if (res.negationDetected === true) {
      negationDiagnostic ??= res;
    } else if (res.inconclusive === true) {
      ambiguousDiagnostic ??= res;
    }
    if (res.reason !== undefined && (lastDiagnostic === undefined || (res.inconclusive && !lastDiagnostic.inconclusive))) {
      lastDiagnostic = res;
    }
  }

  return negationDiagnostic ?? ambiguousDiagnostic ?? lastDiagnostic ?? { verified: false };
}

function resolvePdfToolBinary(tool: "pdfinfo" | "pdftotext", pdfToolsFolder?: string): string {
  if (pdfToolsFolder !== undefined && pdfToolsFolder.trim().length > 0) {
    return path.join(pdfToolsFolder, "bin", tool);
  }
  return tool;
}

interface TsvWordToken {
  text: string;
  left: number;
  width: number;
  height: number;
}

export function parsePdftotextTsvVariants(tsvOutput: string): { spaceJoined: string; touchingGlued: string } {
  const spaceLines: string[] = [];
  const gluedLines: string[] = [];
  let currentLineTokens: TsvWordToken[] = [];

  const flushLine = () => {
    if (currentLineTokens.length === 0) return;
    spaceLines.push(currentLineTokens.map((t) => t.text).join(" "));
    let glued = currentLineTokens[0]!.text;
    for (let i = 1; i < currentLineTokens.length; i += 1) {
      const prev = currentLineTokens[i - 1]!;
      const cur = currentLineTokens[i]!;
      const hasValidBoxes =
        Number.isFinite(prev.left) &&
        Number.isFinite(prev.width) &&
        Number.isFinite(prev.height) &&
        Number.isFinite(cur.left) &&
        Number.isFinite(cur.width) &&
        Number.isFinite(cur.height) &&
        prev.width > 0 &&
        cur.width > 0 &&
        prev.height > 0 &&
        cur.height > 0;
      if (hasValidBoxes) {
        const gap = cur.left - (prev.left + prev.width);
        const minHeight = Math.min(prev.height, cur.height);
        const minWidth = Math.min(prev.width, cur.width);
        // Touching glyphs on the same line (e.g. superscript "R" + "2" -> "R2") have ~0 horizontal gap,
        // whereas real word spaces are typically ~0.25-0.45x font height.
        if (gap >= -minWidth * 0.5 && gap <= minHeight * 0.12) {
          glued += cur.text;
          continue;
        }
      }
      glued += ` ${cur.text}`;
    }
    gluedLines.push(glued);
    currentLineTokens = [];
  };

  for (const rawLine of tsvOutput.split(/\r?\n/)) {
    if (rawLine.length === 0) continue;
    const cols = rawLine.split("\t");
    if (cols[0] === "4") {
      flushLine();
    } else if (cols[0] === "5" && cols.length >= 12) {
      currentLineTokens.push({
        text: cols.slice(11).join("\t"),
        left: Number(cols[6]),
        width: Number(cols[8]),
        height: Number(cols[9]),
      });
    }
  }
  flushLine();
  return {
    spaceJoined: spaceLines.join("\n"),
    touchingGlued: gluedLines.join("\n"),
  };
}

async function verifyPdfPassage(
  pdfFullPath: string,
  page: number,
  quote: string,
  options?: { pdfToolsFolder?: string; signal?: AbortSignal; figureOrTable?: string },
): Promise<PassageVerificationResult> {
  const lengthCheck = validatePassageQuoteLength(quote, options?.figureOrTable);
  if (!lengthCheck.ok) {
    return { verified: false, reason: lengthCheck.reason };
  }
  if (options?.signal?.aborted) {
    throw new CheckAbortedError("PDF passage verification aborted");
  }

  let pdfStatKey: string | undefined;
  try {
    const resolvedPdfPath = await realpath(pdfFullPath);
    const pdfStat = await stat(resolvedPdfPath);
    pdfStatKey = `${resolvedPdfPath}\0${pdfStat.size}\0${pdfStat.mtimeMs}\0${options?.pdfToolsFolder ?? ""}`;
  } catch {
    pdfStatKey = undefined;
  }

  const execOpts = {
    encoding: "utf8" as const,
    timeout: PDF_VERIFY_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
    ...(options?.signal !== undefined ? { signal: options.signal } : {}),
  };

  let pageCount: number | undefined =
    pdfStatKey !== undefined ? getBoundedCacheEntry(pdfInfoPageCountCache, pdfStatKey) : undefined;
  if (pageCount === undefined) {
    try {
      const { stdout } = await execFileAsync(resolvePdfToolBinary("pdfinfo", options?.pdfToolsFolder), [pdfFullPath], execOpts);
      const match = /^Pages:\s+(\d+)$/m.exec(stdout);
      if (match !== null) {
        pageCount = Number(match[1]);
        if (
          pdfStatKey !== undefined &&
          !options?.signal?.aborted &&
          Number.isInteger(pageCount) &&
          pageCount >= 1
        ) {
          putBoundedCacheEntry(pdfInfoPageCountCache, pdfStatKey, pageCount, MAX_PDF_INFO_CACHE_ENTRIES);
        }
      }
    } catch (err) {
      if (options?.signal?.aborted) {
        throw new CheckAbortedError("PDF passage verification aborted");
      }
      return {
        verified: false,
        reason: `pdfinfo could not parse PDF: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  if (pageCount === undefined || !Number.isInteger(pageCount) || pageCount < 1) {
    return { verified: false, reason: "pdfinfo did not report a valid page count" };
  }
  if (page > pageCount) {
    return { verified: false, reason: `cited page ${page} exceeds PDF page count (${pageCount})` };
  }

  const pdftotextBin = resolvePdfToolBinary("pdftotext", options?.pdfToolsFolder);
  let anyExtractionSucceeded = false;
  let lastExecError: string | undefined;

  const extractPdfPageText = async (
    mode: "tsv" | "raw" | "layout" | "default",
    args: readonly string[],
  ): Promise<string> => {
    if (options?.signal?.aborted) {
      throw new CheckAbortedError("PDF passage verification aborted");
    }
    const modeCacheKey = pdfStatKey !== undefined ? `${pdfStatKey}\0${page}\0${mode}` : undefined;
    if (modeCacheKey !== undefined) {
      const cached = getBoundedCacheEntry(pdfPageTextCache, modeCacheKey);
      if (cached !== undefined) {
        return cached;
      }
    }
    const { stdout } = await execFileAsync(pdftotextBin, [...args], execOpts);
    if (modeCacheKey !== undefined && !options?.signal?.aborted) {
      putBoundedCacheEntry(pdfPageTextCache, modeCacheKey, stdout, MAX_PDF_TEXT_CACHE_ENTRIES);
    }
    return stdout;
  };

  const collectedTexts: string[] = [];
  const extractionResultCache = new Map<string, PassageVerificationResult>();
  const tryTexts = (texts: readonly string[]): PassageVerificationResult | undefined => {
    collectedTexts.push(...texts);
    const res = verifyPassageAcrossExtractions(collectedTexts, quote, {
      ...(options?.figureOrTable !== undefined ? { figureOrTable: options.figureOrTable } : {}),
      resultCache: extractionResultCache,
    });
    if (res.verified || (res.inconclusive === true && res.reason?.startsWith("conflicting PDF extraction readings:"))) {
      return res;
    }
    return undefined;
  };

  // 1. Primary extraction: -tsv preserves visual reading order without Poppler's end-of-line hyphen deletion.
  let tsvExtractedText = false;
  try {
    const stdout = await extractPdfPageText("tsv", ["-tsv", "-f", String(page), "-l", String(page), pdfFullPath, "-"]);
    anyExtractionSucceeded = true;
    const parsed = parsePdftotextTsvVariants(stdout);
    tsvExtractedText = parsed.spaceJoined.trim().length > 0 || parsed.touchingGlued.trim().length > 0;
    const candidateTexts =
      parsed.touchingGlued !== parsed.spaceJoined
        ? [parsed.spaceJoined, parsed.touchingGlued]
        : [parsed.spaceJoined];
    const hit = tryTexts(candidateTexts);
    if (hit !== undefined) return hit;
  } catch (err) {
    if (err instanceof CheckAbortedError || options?.signal?.aborted) {
      throw new CheckAbortedError("PDF passage verification aborted");
    }
    lastExecError = err instanceof Error ? err.message : String(err);
  }

  // 2. Fallback: -raw content-stream extraction (preserves end-of-line minus signs and hyphens).
  try {
    const stdout = await extractPdfPageText("raw", ["-raw", "-f", String(page), "-l", String(page), pdfFullPath, "-"]);
    anyExtractionSucceeded = true;
    const hit = tryTexts([stdout]);
    if (hit !== undefined) return hit;
  } catch (err) {
    if (err instanceof CheckAbortedError || options?.signal?.aborted) {
      throw new CheckAbortedError("PDF passage verification aborted");
    }
    lastExecError ??= err instanceof Error ? err.message : String(err);
  }

  // 3. Fallback: -layout extraction (preserves multi-column visual alignment and end-of-line minus signs/hyphens).
  try {
    const stdout = await extractPdfPageText("layout", ["-layout", "-f", String(page), "-l", String(page), pdfFullPath, "-"]);
    anyExtractionSucceeded = true;
    const hit = tryTexts([stdout]);
    if (hit !== undefined) return hit;
  } catch (err) {
    if (err instanceof CheckAbortedError || options?.signal?.aborted) {
      throw new CheckAbortedError("PDF passage verification aborted");
    }
    lastExecError ??= err instanceof Error ? err.message : String(err);
  }

  // 4. Last-resort fallback: default pdftotext ONLY when -tsv failed or produced empty output, because
  //    Poppler's default de-hyphenation strips line-ending minus signs before digits (e.g. "-\n5" -> "5").
  if (!tsvExtractedText) {
    try {
      const stdout = await extractPdfPageText("default", ["-f", String(page), "-l", String(page), pdfFullPath, "-"]);
      anyExtractionSucceeded = true;
      const hit = tryTexts([stdout]);
      if (hit !== undefined) return hit;
    } catch (err) {
      if (err instanceof CheckAbortedError || options?.signal?.aborted) {
        throw new CheckAbortedError("PDF passage verification aborted");
      }
      lastExecError ??= err instanceof Error ? err.message : String(err);
    }
  }

  if (!anyExtractionSucceeded) {
    return {
      verified: false,
      reason: `pdftotext failed on page ${page}: ${lastExecError ?? "unknown error"}`,
    };
  }
  const finalResult = verifyPassageAcrossExtractions(collectedTexts, quote, {
    ...(options?.figureOrTable !== undefined ? { figureOrTable: options.figureOrTable } : {}),
    resultCache: extractionResultCache,
  });
  if (finalResult.negationDetected === true || finalResult.inconclusive === true || finalResult.reason !== undefined) {
    return finalResult;
  }
  return { verified: false, reason: `quote not found on page ${page}` };
}

async function verifyTextPassage(
  sourceFullPath: string,
  quote: string,
  options?: { figureOrTable?: string },
): Promise<PassageVerificationResult> {
  let fileStat;
  try {
    fileStat = await stat(sourceFullPath);
  } catch (err) {
    return {
      verified: false,
      reason: `could not stat source file: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (fileStat.size > MAX_TEXT_PASSAGE_VERIFY_BYTES) {
    return {
      verified: false,
      reason: `source file exceeds ${MAX_TEXT_PASSAGE_VERIFY_BYTES} byte limit for text passage verification`,
    };
  }

  let rawBuffer: Buffer;
  try {
    rawBuffer = await readFile(sourceFullPath);
  } catch (err) {
    return {
      verified: false,
      reason: `could not read source file: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (rawBuffer.includes(0)) {
    return { verified: false, reason: "source file appears to be binary rather than text" };
  }

  const fileText = rawBuffer.toString("utf8");
  const result = verifyPassageInText(fileText, quote, options);
  if (result.verified) {
    return result;
  }
  return {
    verified: false,
    ...(result.inconclusive ? { inconclusive: true } : {}),
    ...(result.negationDetected ? { negationDetected: true } : {}),
    ...(result.surroundingContext !== undefined ? { surroundingContext: result.surroundingContext } : {}),
    reason: result.reason ?? `quote not found in "${path.basename(sourceFullPath)}"`,
  };
}

/**
 * Extracts compact first-3-page text previews (bounded to 4,000 chars, 5s timeout per PDF)
 * across all PDFs in `sources/` in parallel, caching by SHA-256 hash and falling back
 * gracefully when a PDF is scanned/image-only or unreadable.
 */
export async function extractProjectPdfPreviews(
  sourcesRootDir: string,
  sources: readonly V2SourceInfo[],
  options?: {
    pdfToolsFolder?: string;
    signal?: AbortSignal;
    cache?: Map<string, PdfPreviewSummary>;
  },
): Promise<PdfPreviewSummary[]> {
  const pdfSources = sources.filter((s) => s.kind === "pdf");
  if (pdfSources.length === 0) return [];

  const pdftotextBin = resolvePdfToolBinary("pdftotext", options?.pdfToolsFolder);
  const cache = options?.cache;

  const settled = await runWithConcurrency(
    pdfSources,
    MAX_CONCURRENT_WORKERS,
    async (src): Promise<PdfPreviewSummary> => {
      if (cache !== undefined && src.sha256 !== undefined) {
        const cached = cache.get(src.sha256);
        if (cached !== undefined) {
          return { ...cached, fileName: src.name };
        }
      }

      try {
        const pdfFullPath = await verifySourceRegularFile(sourcesRootDir, src.name, `source PDF "${src.name}"`);
        const { stdout } = await execFileAsync(
          pdftotextBin,
          ["-f", "1", "-l", String(PDF_PREVIEW_MAX_PAGES), pdfFullPath, "-"],
          {
            encoding: "utf8",
            timeout: PDF_PREVIEW_TIMEOUT_MS,
            maxBuffer: 2 * 1024 * 1024,
            ...(options?.signal !== undefined ? { signal: options.signal } : {}),
          },
        );
        const normalized = stdout
          .replace(/\r\n/g, "\n")
          .replace(/[ \t]+\n/g, "\n")
          .replace(/\n{3,}/g, "\n\n")
          .trim();

        const preview: PdfPreviewSummary =
          normalized.length === 0
            ? {
                fileName: src.name,
                pagesExtracted: PDF_PREVIEW_MAX_PAGES,
                textPreview: "",
                isScannedOrUnreadable: true,
              }
            : {
                fileName: src.name,
                pagesExtracted: PDF_PREVIEW_MAX_PAGES,
                textPreview: normalized.slice(0, PDF_PREVIEW_MAX_CHARS),
                ...(normalized.length > PDF_PREVIEW_MAX_CHARS ? { truncated: true } : {}),
              };

        if (cache !== undefined && src.sha256 !== undefined) {
          if (cache.size >= MAX_PDF_PREVIEW_CACHE_ENTRIES) {
            const oldestKey = cache.keys().next().value;
            if (oldestKey !== undefined) cache.delete(oldestKey);
          }
          cache.set(src.sha256, preview);
        }
        return preview;
      } catch (err) {
        if (options?.signal?.aborted) {
          throw new CheckAbortedError("PDF preview extraction aborted");
        }
        return {
          fileName: src.name,
          pagesExtracted: 0,
          textPreview: "",
          isScannedOrUnreadable: true,
        };
      }
    },
    { signal: options?.signal },
  );

  const previews: PdfPreviewSummary[] = [];
  for (let i = 0; i < settled.length; i += 1) {
    const res = settled[i]!;
    if (res.status === "fulfilled") {
      previews.push(res.value);
    } else if (options?.signal?.aborted) {
      throw new CheckAbortedError("PDF preview extraction aborted");
    } else {
      previews.push({
        fileName: pdfSources[i]!.name,
        pagesExtracted: 0,
        textPreview: "",
        isScannedOrUnreadable: true,
      });
    }
  }
  return previews;
}

async function copyFileClone(src: string, dest: string): Promise<void> {
  try {
    await copyFile(src, dest, constants.COPYFILE_FICLONE);
  } catch {
    await copyFile(src, dest);
  }
}

async function copySourcesToDisposableWorkspace(projectDir: string, disposableWorkDir: string): Promise<void> {
  const destSourcesDir = path.join(disposableWorkDir, SOURCES_DIR);
  await mkdir(destSourcesDir, { recursive: true });
  const sourcesReal = await resolveValidatedSourcesDir(projectDir);
  if (sourcesReal === undefined) return;

  const collected = await walkSafeSourcesDir(sourcesReal);
  const createdDirs = new Set<string>([destSourcesDir]);
  for (const { relPath: entryRel } of collected) {
    const parent = path.dirname(path.join(destSourcesDir, ...entryRel.split("/")));
    if (!createdDirs.has(parent)) {
      await mkdir(parent, { recursive: true });
      createdDirs.add(parent);
    }
  }
  await runWithConcurrency(collected, MAX_CONCURRENT_WORKERS, async ({ relPath: entryRel, fullPath }) => {
    const destFile = path.join(destSourcesDir, ...entryRel.split("/"));
    await copyFileClone(fullPath, destFile);
  });
}

async function populateDisposableWorkspace(
  projectDir: string,
  disposableWorkDir: string,
  options?: { includeSources?: boolean },
): Promise<void> {
  if (options?.includeSources !== false) {
    await copySourcesToDisposableWorkspace(projectDir, disposableWorkDir);
  }
  const draftDest = path.join(disposableWorkDir, DRAFT_MD_FILE);
  try {
    const draftSrc = await resolveSafeProjectPath(projectDir, DRAFT_MD_FILE, DRAFT_MD_FILE);
    const info = await lstat(draftSrc);
    if (!info.isSymbolicLink() && info.isFile()) {
      await copyFileClone(draftSrc, draftDest);
      return;
    }
  } catch (err) {
    if (!isErrnoWithCode(err, "ENOENT")) throw err;
  }
  const project = await readProject(projectDir);
  const onDiskHashes = await readOnDiskCheckHashes(projectDir, project);
  const evaluated = evaluateProject(project, onDiskHashes);
  await writeFile(draftDest, renderDraftMarkdown(evaluated), "utf8");
}

function objectContainsStringValue(value: unknown, target: string): boolean {
  if (typeof value === "string") {
    return value.trim() === target;
  }
  if (Array.isArray(value)) {
    return value.some((item) => objectContainsStringValue(item, target));
  }
  if (isPlainObject(value)) {
    return Object.values(value).some((entry) => objectContainsStringValue(entry, target));
  }
  return false;
}

function collectDesignColumnsFromDesign(design: CheckDesign | undefined, out: Set<string>): void {
  if (!design) return;
  out.add(design.value_column);
  if (design.comparison.kind === "two-group") {
    out.add(design.comparison.condition_column);
  } else {
    out.add(design.comparison.threshold_column);
  }
  if (design.unit_column !== undefined) {
    out.add(design.unit_column);
  }
  if (design.visit_column !== undefined) {
    out.add(design.visit_column);
  }
  if (design.block_column !== undefined) {
    out.add(design.block_column);
  }
  for (const col of design.group_columns ?? []) {
    out.add(col);
  }
}

function parseAndValidateCheckDesign(
  rawDesign: unknown,
  label: string,
  declaredInputs: readonly string[],
  csvProfilesByName: ReadonlyMap<string, CsvProfile>,
  csvProfileErrors: ReadonlyMap<string, string>,
  checkParams?: Readonly<Record<string, unknown>>,
): CheckDesign {
  if (!isPlainObject(rawDesign)) {
    throw new Error(`${label} must be an object`);
  }
  const inputCsv = assertSafeRelativePath(rawDesign.input_csv, `${label}.input_csv`);
  if (!declaredInputs.includes(inputCsv)) {
    throw new Error(`${label}.input_csv ("${inputCsv}") must appear in declaredInputs`);
  }
  const valueColumn = assertNonEmptyString(rawDesign.value_column, `${label}.value_column`);
  if (!isPlainObject(rawDesign.comparison)) {
    throw new Error(`${label}.comparison must be an object`);
  }
  const rawComp = rawDesign.comparison;
  let comparison: CheckDesignComparison;
  if (rawComp.kind === "two-group") {
    const conditionColumn = assertNonEmptyString(rawComp.condition_column, `${label}.comparison.condition_column`);
    const groupA = assertNonEmptyString(rawComp.group_a, `${label}.comparison.group_a`);
    const groupB = assertNonEmptyString(rawComp.group_b, `${label}.comparison.group_b`);
    if (groupA === groupB) {
      throw new Error(`${label}.comparison.group_a and group_b must differ (got "${groupA}")`);
    }
    let controlLabel: string | undefined;
    if (rawComp.control_label !== undefined) {
      controlLabel = assertNonEmptyString(rawComp.control_label, `${label}.comparison.control_label`);
    }
    comparison = {
      kind: "two-group",
      condition_column: conditionColumn,
      group_a: groupA,
      group_b: groupB,
      ...(controlLabel !== undefined ? { control_label: controlLabel } : {}),
    };
  } else if (rawComp.kind === "threshold") {
    const thresholdColumn = assertNonEmptyString(rawComp.threshold_column, `${label}.comparison.threshold_column`);
    if (typeof rawComp.cutoff !== "number" || !Number.isFinite(rawComp.cutoff)) {
      throw new Error(`${label}.comparison.cutoff must be a finite number`);
    }
    let cutoffParam: string | undefined;
    if (rawComp.cutoff_param !== undefined) {
      const candidateParam = assertNonEmptyString(rawComp.cutoff_param, `${label}.comparison.cutoff_param`);
      if (
        checkParams === undefined ||
        (Object.hasOwn(checkParams, candidateParam) &&
          typeof checkParams[candidateParam] === "number" &&
          Number.isFinite(checkParams[candidateParam]))
      ) {
        cutoffParam = candidateParam;
      }
    }
    comparison = {
      kind: "threshold",
      threshold_column: thresholdColumn,
      cutoff: rawComp.cutoff,
      ...(cutoffParam !== undefined ? { cutoff_param: cutoffParam } : {}),
    };
  } else {
    throw new Error(`Invalid ${label}.comparison.kind: "${String(rawComp.kind)}"`);
  }

  let unitColumn: string | undefined;
  if (rawDesign.unit_column !== undefined) {
    unitColumn = assertNonEmptyString(rawDesign.unit_column, `${label}.unit_column`);
  }
  let groupColumns: string[] | undefined;
  if (rawDesign.group_columns !== undefined) {
    const rawGroups = assertOptionalStringArray(rawDesign.group_columns, `${label}.group_columns`);
    if (rawGroups.length > 3) {
      throw new Error(`${label}.group_columns must contain at most 3 columns (got ${rawGroups.length})`);
    }
    groupColumns = rawGroups.map((col, idx) => assertNonEmptyString(col, `${label}.group_columns[${idx}]`));
  }
  let estimand: CheckDesignEstimand | undefined;
  if (rawDesign.estimand !== undefined) {
    if (typeof rawDesign.estimand !== "string" || !VALID_DESIGN_ESTIMANDS.has(rawDesign.estimand)) {
      throw new Error(`Invalid ${label}.estimand: "${String(rawDesign.estimand)}"`);
    }
    estimand = rawDesign.estimand as CheckDesignEstimand;
  }
  let claimAssertion: CheckDesignClaimAssertion | undefined;
  if (rawDesign.claimAssertion !== undefined) {
    if (typeof rawDesign.claimAssertion !== "string" || !VALID_DESIGN_CLAIM_ASSERTIONS.has(rawDesign.claimAssertion)) {
      throw new Error(`Invalid ${label}.claimAssertion: "${String(rawDesign.claimAssertion)}"`);
    }
    claimAssertion = rawDesign.claimAssertion as CheckDesignClaimAssertion;
  }
  let visitColumn: string | undefined;
  if (rawDesign.visit_column !== undefined) {
    visitColumn = assertNonEmptyString(rawDesign.visit_column, `${label}.visit_column`);
  }
  let blockColumn: string | undefined;
  if (rawDesign.block_column !== undefined) {
    blockColumn = assertNonEmptyString(rawDesign.block_column, `${label}.block_column`);
  }
  let lowOperator: CheckDesignLowOperator | undefined;
  if (rawDesign.low_operator !== undefined) {
    if (typeof rawDesign.low_operator !== "string" || !VALID_DESIGN_LOW_OPERATORS.has(rawDesign.low_operator)) {
      throw new Error(`Invalid ${label}.low_operator: "${String(rawDesign.low_operator)}"`);
    }
    lowOperator = rawDesign.low_operator as CheckDesignLowOperator;
  }

  const design: CheckDesign = {
    input_csv: inputCsv,
    value_column: valueColumn,
    comparison,
    ...(unitColumn !== undefined ? { unit_column: unitColumn } : {}),
    ...(groupColumns !== undefined ? { group_columns: groupColumns } : {}),
    ...(estimand !== undefined ? { estimand } : {}),
    ...(claimAssertion !== undefined ? { claimAssertion } : {}),
    ...(visitColumn !== undefined ? { visit_column: visitColumn } : {}),
    ...(blockColumn !== undefined ? { block_column: blockColumn } : {}),
    ...(lowOperator !== undefined ? { low_operator: lowOperator } : {}),
  };

  const profile = csvProfilesByName.get(inputCsv);
  if (!profile) {
    const parseErr = csvProfileErrors.get(inputCsv);
    throw new Error(
      parseErr !== undefined
        ? `${label}.input_csv ("${inputCsv}") could not be profiled as CSV: ${parseErr}`
        : `${label}.input_csv ("${inputCsv}") is not a readable CSV in sources/`,
    );
  }
  validateCheckDesignAgainstCsv(design, profile);
  if (visitColumn !== undefined && !profile.columns.some((c) => c.name === visitColumn)) {
    throw new Error(`${label}.visit_column ("${visitColumn}") not found in table "${inputCsv}"`);
  }
  if (blockColumn !== undefined && !profile.columns.some((c) => c.name === blockColumn)) {
    throw new Error(`${label}.block_column ("${blockColumn}") not found in table "${inputCsv}"`);
  }
  return design;
}

function buildProposeChangeInput(
  changeId: string,
  entry: ProposedChangeEntry,
  agentStamp: AuthorStamp,
  failedCheckIds?: ReadonlySet<string>,
): ProposeChangeInput {
  let proposedEvidence = entry.proposedEvidence;
  if (proposedEvidence !== undefined && failedCheckIds !== undefined && failedCheckIds.size > 0) {
    proposedEvidence = proposedEvidence.filter((link) => !failedCheckIds.has(link.checkId));
  }
  return {
    id: changeId,
    kind: entry.kind,
    claimId: entry.claimId,
    ...(entry.proposedText !== undefined ? { proposedText: entry.proposedText } : {}),
    ...(proposedEvidence !== undefined ? { proposedEvidence } : {}),
    ...(entry.proposedCompetingGroupId !== undefined
      ? { proposedCompetingGroupId: entry.proposedCompetingGroupId }
      : {}),
    ...(entry.proposedRefinedFrom !== undefined ? { proposedRefinedFrom: entry.proposedRefinedFrom } : {}),
    ...(entry.proposedExplainsClaimId !== undefined
      ? { proposedExplainsClaimId: entry.proposedExplainsClaimId }
      : {}),
    ...(entry.proposedRelatedClaimIds !== undefined && entry.proposedRelatedClaimIds.length > 0
      ? { proposedRelatedClaimIds: entry.proposedRelatedClaimIds }
      : {}),
    ...(entry.proposedMechanismColumn !== undefined
      ? { proposedMechanismColumn: entry.proposedMechanismColumn }
      : {}),
    ...(entry.proposedNeedsData !== undefined ? { proposedNeedsData: entry.proposedNeedsData } : {}),
    ...(entry.proposedRelevanceRole !== undefined ? { proposedRelevanceRole: entry.proposedRelevanceRole } : {}),
    ...(entry.proposedRelevanceNote !== undefined ? { proposedRelevanceNote: entry.proposedRelevanceNote } : {}),
    ...(entry.targetCheckId !== undefined ? { targetCheckId: entry.targetCheckId } : {}),
    ...(entry.proposedRole !== undefined ? { proposedRole: entry.proposedRole } : {}),
    reason: entry.reason,
    ...(agentStamp.agentProgram !== undefined ? { agentProgram: agentStamp.agentProgram } : {}),
    ...(agentStamp.model !== undefined ? { model: agentStamp.model } : {}),
  };
}

interface ProposalValidationResult {
  validChecks: ValidatedCheckSpec[];
  validChanges: ProposedChangeEntry[];
  itemErrors: ProposalItemError[];
  overviewSummary?: string;
  suggestedQuestions?: string[];
  answerSummary?: string;
}

interface ValidateProposalOptions {
  authorizedClaimIds?: ReadonlySet<string>;
  allowedExistingClaimIds?: ReadonlySet<string>;
  allowPublishedValueDataChecks?: boolean;
  stagedFetchedSources?: ReadonlyMap<string, StagedFetchedSourceEntry>;
  checkFreshness?: Readonly<Record<string, CheckFreshness>>;
}

async function validateProposalDocument(
  sourcesRootDir: string,
  stagingDir: string,
  project: DraftProject,
  rawDoc: unknown,
  options: ValidateProposalOptions = {},
): Promise<ProposalValidationResult> {
  const {
    authorizedClaimIds,
    allowedExistingClaimIds,
    allowPublishedValueDataChecks = false,
    stagedFetchedSources,
    checkFreshness,
  } = options;
  if (!isPlainObject(rawDoc)) {
    return {
      validChecks: [],
      validChanges: [],
      itemErrors: [{ itemRef: PROPOSAL_FILE, error: "proposal.json must contain a JSON object" }],
    };
  }

  const rawChecks = rawDoc.checks === undefined ? [] : rawDoc.checks;
  if (!Array.isArray(rawChecks)) {
    return {
      validChecks: [],
      validChanges: [],
      itemErrors: [{ itemRef: `${PROPOSAL_FILE}.checks`, error: "proposal.json checks must be an array" }],
    };
  }
  const rawChanges = rawDoc.changes === undefined ? [] : rawDoc.changes;
  if (!Array.isArray(rawChanges)) {
    return {
      validChecks: [],
      validChanges: [],
      itemErrors: [{ itemRef: `${PROPOSAL_FILE}.changes`, error: "proposal.json changes must be an array" }],
    };
  }

  const quickSources = await inspectSourcesQuick(sourcesRootDir, {
    fetchedSources: project.fetchedSources ?? [],
  });
  const { byName: csvProfilesByName, errorsByName: csvProfileErrors } = await profileProjectCsvSources(
    sourcesRootDir,
    quickSources,
  );
  const quickSourceFileKindByName = new Map<string, InputFileKind>();
  for (const s of quickSources) {
    if (s.fileKind !== undefined) {
      quickSourceFileKindByName.set(s.name, s.fileKind);
    }
  }
  const hasAnyLocalDataSource =
    quickSources.some((s) => s.fileKind === "tabular" || s.fileKind === "binary-data") ||
    Array.from(stagedFetchedSources?.values() ?? []).some((entry) => entry.record.kind === "table");
  const allCsvHeaders = new Set<string>();
  for (const profile of csvProfilesByName.values()) {
    for (const col of profile.columns) {
      allCsvHeaders.add(col.name);
    }
  }

  const existingClaimsById = new Map<string, Claim>(project.claims.map((c) => [c.id, c]));
  const candidateAddClaimIds = new Set<string>();
  for (const raw of rawChanges) {
    if (isPlainObject(raw) && raw.kind === "add-claim" && typeof raw.claimId === "string") {
      if (authorizedClaimIds === undefined || authorizedClaimIds.has(raw.claimId)) {
        candidateAddClaimIds.add(raw.claimId);
      }
    }
  }

  const itemErrors: ProposalItemError[] = [];

  let overviewSummary: string | undefined;
  if (rawDoc.overviewSummary !== undefined && rawDoc.overviewSummary !== null) {
    if (typeof rawDoc.overviewSummary !== "string") {
      itemErrors.push({
        itemRef: `${PROPOSAL_FILE}.overviewSummary`,
        error: "proposal.json overviewSummary must be a string",
      });
    } else {
      const trimmed = rawDoc.overviewSummary.trim();
      if (trimmed.length > 0) overviewSummary = trimmed;
    }
  }

  let suggestedQuestions: string[] | undefined;
  if (rawDoc.suggestedQuestions !== undefined && rawDoc.suggestedQuestions !== null) {
    if (!Array.isArray(rawDoc.suggestedQuestions) || rawDoc.suggestedQuestions.some((q) => typeof q !== "string")) {
      itemErrors.push({
        itemRef: `${PROPOSAL_FILE}.suggestedQuestions`,
        error: "proposal.json suggestedQuestions must be an array of strings",
      });
    } else {
      const seenQ = new Set<string>();
      const cleaned: string[] = [];
      for (const rawQ of rawDoc.suggestedQuestions as string[]) {
        const trimmed = rawQ.trim();
        if (trimmed.length === 0) continue;
        const key = trimmed.toLowerCase();
        if (seenQ.has(key)) continue;
        seenQ.add(key);
        cleaned.push(trimmed);
        if (cleaned.length >= MAX_SUGGESTED_QUESTIONS) break;
      }
      if (cleaned.length > 0) {
        suggestedQuestions = cleaned;
      }
    }
  }

  let answerSummary: string | undefined;
  if (rawDoc.answerSummary !== undefined && rawDoc.answerSummary !== null) {
    if (typeof rawDoc.answerSummary !== "string") {
      itemErrors.push({
        itemRef: `${PROPOSAL_FILE}.answerSummary`,
        error: "proposal.json answerSummary must be a string",
      });
    } else {
      const trimmed = rawDoc.answerSummary.trim();
      if (trimmed.length > 0) answerSummary = trimmed;
    }
  }

  const seenNewCheckIds = new Set<string>();
  let validChecks: ValidatedCheckSpec[] = [];

  for (let i = 0; i < rawChecks.length; i += 1) {
    const raw = rawChecks[i];
    const itemRef =
      isPlainObject(raw) && typeof raw.id === "string" && raw.id.trim().length > 0
        ? `check:${raw.id.trim()}`
        : `checks[${i}]`;
    try {
      if (!isPlainObject(raw)) {
        throw new Error(`proposal.checks[${i}] must be an object`);
      }
      const id = assertValidId(raw.id, `proposal.checks[${i}].id`);
      if (Object.hasOwn(project.checks, id) || seenNewCheckIds.has(id)) {
        throw new Error(`Duplicate check ID "${id}" in agent proposal`);
      }

      if (typeof raw.kind !== "string" || !VALID_CHECK_KINDS.has(raw.kind)) {
        throw new Error(`Invalid proposal.checks[${i}].kind: "${String(raw.kind)}"`);
      }
      const title = assertNonEmptyString(raw.title, `proposal.checks[${i}].title`);
      if (typeof raw.role !== "string" || !VALID_CHECK_ROLES.has(raw.role)) {
        throw new Error(`Invalid proposal.checks[${i}].role: "${String(raw.role)}"`);
      }
      const role = raw.role as CheckRole;

      const direction = raw.direction;
      if (direction !== undefined && (typeof direction !== "string" || !VALID_DIRECTIONS.has(direction))) {
        throw new Error(`Invalid proposal.checks[${i}].direction: "${String(direction)}"`);
      }

      const targetClaimIds = assertOptionalStringArray(raw.targetClaimIds, `proposal.checks[${i}].targetClaimIds`);
      const rawTargetLinks = raw.targetLinks;
      if (rawTargetLinks !== undefined && !Array.isArray(rawTargetLinks)) {
        throw new Error(`proposal.checks[${i}].targetLinks must be an array`);
      }
      const targetLinksInput = rawTargetLinks ?? [];
      if (targetClaimIds.length > 0 && targetLinksInput.length > 0) {
        throw new Error(`proposal.checks[${i}] cannot specify both non-empty targetClaimIds and targetLinks`);
      }

      const links: AppendCheckLink[] = [];
      const newClaimLinks: NewClaimForwardedLink[] = [];
      const seenTargets = new Set<string>();
      const localPredictions: Array<{ claimId: string; predicts: MetricPrediction }> = [];

      if (targetLinksInput.length > 0) {
        for (let k = 0; k < targetLinksInput.length; k += 1) {
          const entry = targetLinksInput[k];
          if (!isPlainObject(entry)) {
            throw new Error(`proposal.checks[${i}].targetLinks[${k}] must be an object`);
          }
          const claimId = assertValidId(entry.claimId, `proposal.checks[${i}].targetLinks[${k}].claimId`);
          const existingTarget = existingClaimsById.get(claimId);
          const isExisting = existingTarget !== undefined;
          const isNewProposal = !isExisting && candidateAddClaimIds.has(claimId);
          if (!isExisting && !isNewProposal) {
            throw new Error(`proposal.checks[${i}] references non-existent targetLinks[${k}].claimId "${claimId}"`);
          }
          if (existingTarget?.retiredAt !== undefined) {
            throw new Error(`proposal.checks[${i}] cannot link to retired claim "${claimId}"`);
          }
          if (authorizedClaimIds !== undefined && !authorizedClaimIds.has(claimId)) {
            throw new Error(`proposal.checks[${i}] targets claim "${claimId}" outside authorized scope`);
          }
          if (isExisting && allowedExistingClaimIds !== undefined && !allowedExistingClaimIds.has(claimId)) {
            throw new Error(`proposal.checks[${i}] targets existing claim "${claimId}" outside active question scope`);
          }
          if (seenTargets.has(claimId)) {
            throw new Error(`proposal.checks[${i}] contains duplicate targetLinks claimId "${claimId}"`);
          }
          seenTargets.add(claimId);

          let linkDirection = direction as EvidenceDirection | undefined;
          if (entry.direction !== undefined) {
            if (typeof entry.direction !== "string" || !VALID_DIRECTIONS.has(entry.direction)) {
              throw new Error(
                `Invalid proposal.checks[${i}].targetLinks[${k}].direction: "${String(entry.direction)}"`,
              );
            }
            linkDirection = entry.direction as EvidenceDirection;
          }

          let linkRole = role;
          if (entry.role !== undefined) {
            if (typeof entry.role !== "string" || !VALID_CHECK_ROLES.has(entry.role)) {
              throw new Error(`Invalid proposal.checks[${i}].targetLinks[${k}].role: "${String(entry.role)}"`);
            }
            linkRole = entry.role as CheckRole;
          }

          let linkPredicts: MetricPrediction | undefined;
          if (entry.predicts !== undefined) {
            linkPredicts = validateMetricPrediction(
              entry.predicts,
              `proposal.checks[${i}].targetLinks[${k}].predicts`,
            );
            if (linkDirection === "opposite") {
              throw new Error(
                `proposal.checks[${i}].targetLinks[${k}] cannot specify both predicts and direction="opposite"`,
              );
            }
            localPredictions.push({ claimId, predicts: linkPredicts });
          }

          if (isExisting) {
            links.push({
              claimId,
              role: linkRole,
              ...(linkDirection !== undefined ? { direction: linkDirection } : {}),
              ...(linkPredicts !== undefined ? { predicts: linkPredicts } : {}),
            });
          } else {
            newClaimLinks.push({
              claimId,
              link: {
                checkId: id,
                role: linkRole,
                ...(linkDirection !== undefined ? { direction: linkDirection } : {}),
                ...(linkPredicts !== undefined ? { predicts: linkPredicts } : {}),
              },
            });
          }
        }
      } else {
        for (const claimId of targetClaimIds) {
          assertValidId(claimId, `proposal.checks[${i}].targetClaimIds entry`);
          const existingTarget = existingClaimsById.get(claimId);
          const isExisting = existingTarget !== undefined;
          const isNewProposal = !isExisting && candidateAddClaimIds.has(claimId);
          if (!isExisting && !isNewProposal) {
            throw new Error(`proposal.checks[${i}] references non-existent targetClaimId "${claimId}"`);
          }
          if (existingTarget?.retiredAt !== undefined) {
            throw new Error(`proposal.checks[${i}] cannot link to retired claim "${claimId}"`);
          }
          if (authorizedClaimIds !== undefined && !authorizedClaimIds.has(claimId)) {
            throw new Error(`proposal.checks[${i}] targets claim "${claimId}" outside authorized scope`);
          }
          if (isExisting && allowedExistingClaimIds !== undefined && !allowedExistingClaimIds.has(claimId)) {
            throw new Error(`proposal.checks[${i}] targets existing claim "${claimId}" outside active question scope`);
          }
          if (seenTargets.has(claimId)) {
            throw new Error(`proposal.checks[${i}] contains duplicate targetClaimId "${claimId}"`);
          }
          seenTargets.add(claimId);
          if (isExisting) {
            links.push({
              claimId,
              role,
              ...(direction !== undefined ? { direction: direction as EvidenceDirection } : {}),
            });
          } else {
            newClaimLinks.push({
              claimId,
              link: {
                checkId: id,
                role,
                ...(direction !== undefined ? { direction: direction as EvidenceDirection } : {}),
              },
            });
          }
        }
      }

      for (let a = 0; a < localPredictions.length; a += 1) {
        for (let b = a + 1; b < localPredictions.length; b += 1) {
          const first = localPredictions[a]!;
          const second = localPredictions[b]!;
          if (predictionsOverlap(first.predicts, second.predicts)) {
            throw new Error(
              `Discriminating check "${id}" has overlapping predicted ranges on metric "${first.predicts.metric}" for claims "${first.claimId}" and "${second.claimId}"`,
            );
          }
        }
      }

      const declaredInputs = assertOptionalStringArray(raw.declaredInputs, `proposal.checks[${i}].declaredInputs`);
      const inputFileKinds: Record<string, InputFileKind> = {};
      for (const input of declaredInputs) {
        const inputFullPath = await verifySourceRegularFile(
          sourcesRootDir,
          input,
          `proposal.checks[${i}].declaredInputs`,
        );
        const cachedKind = quickSourceFileKindByName.get(input);
        if (cachedKind !== undefined) {
          inputFileKinds[input] = cachedKind;
        } else {
          inputFileKinds[input] = await classifyInputFileFromPath(inputFullPath, input);
        }
      }

      let unitKind: DataUnitKind | undefined;
      if (raw.unitKind !== undefined) {
        if (typeof raw.unitKind !== "string" || !VALID_UNIT_KINDS.has(raw.unitKind)) {
          throw new Error(`Invalid proposal.checks[${i}].unitKind: "${String(raw.unitKind)}"`);
        }
        unitKind = raw.unitKind as DataUnitKind;
      }

      let studyId: string | undefined;
      if (raw.studyId !== undefined) {
        if (typeof raw.studyId !== "string") {
          throw new Error(`proposal.checks[${i}].studyId must be a string`);
        }
        if (raw.studyId.trim().length > 0) {
          studyId = raw.studyId.trim();
        }
      }

      const cohortIds = assertOptionalStringArray(raw.cohortIds, `proposal.checks[${i}].cohortIds`);
      const derivedFromHashes = assertOptionalStringArray(
        raw.derivedFromHashes,
        `proposal.checks[${i}].derivedFromHashes`,
      );

      if (raw.refutesClaimOnFailure !== undefined && typeof raw.refutesClaimOnFailure !== "boolean") {
        throw new Error(`proposal.checks[${i}].refutesClaimOnFailure must be a boolean`);
      }
      // Agent-generated checks are never permitted to set refutesClaimOnFailure: true (scientist-only).
      const refutesClaimOnFailure = raw.refutesClaimOnFailure === false ? false : undefined;

      let supersedesCheckId: string | undefined;
      let supersedesMeta: CheckSupersedesMeta | undefined;
      let expectedSupersededBreakItKind: V2DeterministicBreakItKind | undefined;
      let inheritedTargetCheckId: string | undefined;
      if (raw.supersedesCheckId !== undefined) {
        const candidateOldId = assertValidId(raw.supersedesCheckId, `proposal.checks[${i}].supersedesCheckId`);
        if (candidateOldId === id) {
          throw new Error(`proposal.checks[${i}].supersedesCheckId cannot reference itself ("${id}")`);
        }
        const olderCheck = Object.hasOwn(project.checks, candidateOldId) ? project.checks[candidateOldId] : undefined;
        if (!olderCheck) {
          throw new Error(`proposal.checks[${i}].supersedesCheckId "${candidateOldId}" does not exist in project`);
        }
        if (olderCheck.kind !== raw.kind) {
          throw new Error(
            `proposal.checks[${i}].supersedesCheckId "${candidateOldId}" has kind "${olderCheck.kind}", expected "${raw.kind}"`,
          );
        }
        const olderFreshness =
          checkFreshness !== undefined && Object.hasOwn(checkFreshness, candidateOldId)
            ? checkFreshness[candidateOldId]
            : undefined;
        const olderIsStale = olderFreshness ? olderFreshness.isStale : olderCheck.verdict === "stale";
        const olderIsFailed = olderCheck.verdict === "failed";
        const olderIsSourceRemoved =
          olderCheck.sourceRemovedFiles !== undefined && olderCheck.sourceRemovedFiles.length > 0;
        const hasMatchingCoreLink = links.some((link) => {
          const existingClaim = existingClaimsById.get(link.claimId);
          if (!existingClaim || existingClaim.retiredAt !== undefined) return false;
          const olderLink = existingClaim.evidence.find((e) => e.checkId === candidateOldId);
          if (!olderLink) return false;
          const effectiveLinkRole: CheckRole = link.role ?? role;
          return (
            (effectiveLinkRole === "primary" || effectiveLinkRole === "replication") &&
            (olderLink.role === "primary" || olderLink.role === "replication")
          );
        });
        const olderIsDesignLessPrimaryRestored =
          raw.kind === "data" &&
          olderCheck.kind === "data" &&
          olderCheck.design === undefined &&
          isPlainObject(raw.design) &&
          (role === "primary" || role === "replication" || hasMatchingCoreLink);
        if (!olderIsFailed && !olderIsStale && !olderIsSourceRemoved && !olderIsDesignLessPrimaryRestored) {
          throw new Error(
            `proposal.checks[${i}].supersedesCheckId "${candidateOldId}" can only supersede a failed, stale, source-removed, or design-less primary check (current verdict: "${olderCheck.verdict}")`,
          );
        }
        const isCompatibleSupersedeRole = (baseRole: CheckRole, nextRole: CheckRole): boolean => {
          if (baseRole === nextRole) return true;
          const isCore = (r: CheckRole) => r === "primary" || r === "replication";
          return isCore(baseRole) && isCore(nextRole);
        };
        let matchedRole: CheckRole | undefined;
        const matchedClaimIds: string[] = [];
        const matchedClaimRoles: Record<string, CheckRole> = {};
        for (const link of links) {
          const existingClaim = existingClaimsById.get(link.claimId);
          if (!existingClaim || existingClaim.retiredAt !== undefined) continue;
          const olderLink = existingClaim.evidence.find((e) => e.checkId === candidateOldId);
          const effectiveLinkRole: CheckRole = link.role ?? role;
          if (!olderLink || !isCompatibleSupersedeRole(olderLink.role, effectiveLinkRole)) continue;
          if (matchedRole === undefined) {
            matchedRole = effectiveLinkRole;
          }
          if (!matchedClaimIds.includes(existingClaim.id)) {
            matchedClaimIds.push(existingClaim.id);
            matchedClaimRoles[existingClaim.id] = effectiveLinkRole;
          }
        }
        if (matchedRole === undefined || matchedClaimIds.length === 0) {
          throw new Error(
            `proposal.checks[${i}].supersedesCheckId "${candidateOldId}" must match a linked claim and role of this replacement check`,
          );
        }
        const allMatchedRolesAreCore = Object.values(matchedClaimRoles).every(
          (r) => r === "primary" || r === "replication",
        );
        if (!olderIsFailed && !olderIsStale && !olderIsSourceRemoved && !allMatchedRolesAreCore) {
          throw new Error(
            `proposal.checks[${i}].supersedesCheckId "${candidateOldId}" can only supersede a healthy design-less check on a primary or replication link`,
          );
        }
        const olderBreakItKind = detectKnownBreakItKind(olderCheck);
        if (olderBreakItKind !== undefined && raw.kind === "data") {
          expectedSupersededBreakItKind = olderBreakItKind;
        }
        const hasDistinctClaimRoles = matchedClaimIds.some((cid) => matchedClaimRoles[cid] !== matchedRole);
        supersedesCheckId = candidateOldId;
        supersedesMeta = {
          claimId: matchedClaimIds[0]!,
          ...(matchedClaimIds.length > 1 ? { claimIds: matchedClaimIds } : {}),
          ...(hasDistinctClaimRoles || matchedClaimIds.length > 1 ? { claimRoles: matchedClaimRoles } : {}),
          role: matchedRole,
          // Do NOT stamp a deterministic break-it kind onto supersedesMeta before execution verifies
          // result.details.break_it_kind matches the superseded check's exact kind.
          kind: olderBreakItKind !== undefined ? olderCheck.kind : (olderCheck.supersedesMeta?.kind ?? olderCheck.kind),
        };
        if (raw.kind === "data" && olderCheck.targetCheckId !== undefined) {
          inheritedTargetCheckId = olderCheck.targetCheckId;
        }
      }

      if (raw.kind === "data") {
        let evidenceSourceKind: EvidenceSourceKind | undefined;
        if (raw.evidenceSourceKind !== undefined) {
          if (typeof raw.evidenceSourceKind !== "string" || !VALID_EVIDENCE_SOURCE_KINDS.has(raw.evidenceSourceKind)) {
            throw new Error(
              `Invalid proposal.checks[${i}].evidenceSourceKind: "${String(raw.evidenceSourceKind)}"`,
            );
          }
          evidenceSourceKind = raw.evidenceSourceKind as EvidenceSourceKind;
        }

        if (!hasAnyLocalDataSource && !allowPublishedValueDataChecks && evidenceSourceKind !== "simulation") {
          throw new Error(
            "Papers-only projects cannot run quantitative Python checks without a local data file unless published-value comparison is explicitly requested.",
          );
        }
        const fetchedPdfInput = findFetchedPdfInput(declaredInputs, project, stagedFetchedSources);
        if (fetchedPdfInput !== undefined && !allowPublishedValueDataChecks) {
          throw new Error(
            `Data check "${id}" cannot declare fetched PDF "${fetchedPdfInput}" unless published-value comparison is explicitly requested; cite the paper with a separate verified passage check.`,
          );
        }
        const hasVerifiedMeasuredDataInput = declaredInputs.some(
          (inp) => inputFileKinds[inp] === "tabular" || inputFileKinds[inp] === "binary-data",
        );
        const hasPdfInput = declaredInputs.some((inp) => inputFileKinds[inp] === "pdf");
        if (evidenceSourceKind === "measured" && !hasVerifiedMeasuredDataInput) {
          throw new Error(
            `Data check "${id}" sets evidenceSourceKind="measured" without any verified tabular or binary data file in declaredInputs; declare a measured data file or set evidenceSourceKind to "simulation" or "published-values".`,
          );
        }
        if (evidenceSourceKind === undefined) {
          if (hasVerifiedMeasuredDataInput) {
            evidenceSourceKind = allowPublishedValueDataChecks && hasPdfInput ? "published-values" : "measured";
          } else if (allowPublishedValueDataChecks) {
            evidenceSourceKind = "published-values";
          } else {
            throw new Error(
              `Data check "${id}" has no verified tabular or binary data file in declaredInputs (${declaredInputs.length === 0 ? "empty" : declaredInputs.map((d) => `${d}:${inputFileKinds[d]}`).join(", ")}); declare a measured data file or explicitly set evidenceSourceKind to "simulation" or "published-values".`,
            );
          }
        }
        if (raw.scriptFile === undefined) {
          throw new Error(`proposal.checks[${i}] ("${id}") of kind "data" requires scriptFile`);
        }
        const scriptFullPath = await resolveStagedScriptPath(stagingDir, raw.scriptFile, id);
        let params: Record<string, unknown> = {};
        if (raw.params !== undefined) {
          if (!isPlainObject(raw.params)) {
            throw new Error(`proposal.checks[${i}].params must be a plain object`);
          }
          params = { ...raw.params };
          // Agent-proposed checks must NEVER smuggle scientist-only refutes_claim_on_failure in params.
          delete params.refutes_claim_on_failure;
        }
        let unitColumn: string | undefined;
        if (raw.unitColumn !== undefined) {
          unitColumn = assertNonEmptyString(raw.unitColumn, `proposal.checks[${i}].unitColumn`);
          if (
            declaredInputs.length === 1 &&
            (inputFileKinds[declaredInputs[0]!] === "tabular" || isTabularSourceFile(declaredInputs[0]!))
          ) {
            const csvProf = csvProfilesByName.get(declaredInputs[0]!);
            if (csvProf && !csvProf.columns.some((c) => c.name === unitColumn)) {
              throw new Error(
                `proposal.checks[${i}].unitColumn ("${unitColumn}") not found in table "${declaredInputs[0]}"`,
              );
            }
          }
        }
        let design: CheckDesign | undefined;
        if (raw.design !== undefined) {
          design = parseAndValidateCheckDesign(
            raw.design,
            `proposal.checks[${i}].design`,
            declaredInputs,
            csvProfilesByName,
            csvProfileErrors,
            params,
          );
        }
        let environment: CheckEnvironmentSpec | undefined;
        if (raw.environment !== undefined) {
          const validatedEnv = validateCheckEnvironmentSpec(
            raw.environment,
            `proposal.checks[${i}].environment`,
          );
          if (
            validatedEnv.pipPackages !== undefined ||
            validatedEnv.condaPackages !== undefined ||
            validatedEnv.verifyTolerance !== undefined
          ) {
            environment = validatedEnv;
          }
        }
        let explicitTargetCheckId: string | undefined;
        if (raw.targetCheckId !== undefined) {
          const candidateTargetId = assertValidId(raw.targetCheckId, `proposal.checks[${i}].targetCheckId`);
          if (inheritedTargetCheckId !== undefined && candidateTargetId !== inheritedTargetCheckId) {
            throw new Error(
              `proposal.checks[${i}] ("${id}"): targetCheckId "${candidateTargetId}" does not match superseded check target "${inheritedTargetCheckId}"`,
            );
          }
          const targetObj = Object.hasOwn(project.checks, candidateTargetId) ? project.checks[candidateTargetId] : undefined;
          if (targetObj === undefined) {
            throw new Error(`proposal.checks[${i}] ("${id}"): targetCheckId "${candidateTargetId}" not found in project`);
          }
          explicitTargetCheckId = candidateTargetId;
        }
        const resolvedTargetCheckId = inheritedTargetCheckId ?? explicitTargetCheckId;
        if (resolvedTargetCheckId !== undefined) {
          const targetObj = Object.hasOwn(project.checks, resolvedTargetCheckId)
            ? project.checks[resolvedTargetCheckId]
            : undefined;
          if (targetObj !== undefined) {
            const declaredMeasuredHashes = await computeDeclaredMeasuredFileHashes(
              sourcesRootDir,
              declaredInputs,
              inputFileKinds,
              evidenceSourceKind,
              `proposal.checks[${i}].declaredInputs`,
            );
            if (!sharesVerifiedMeasuredFileWithTarget(declaredMeasuredHashes, targetObj)) {
              throw new Error(
                `proposal.checks[${i}] ("${id}"): stress test did not run on any verified measured input file of targetCheckId "${resolvedTargetCheckId}"`,
              );
            }
          }
        }
        const summary = typeof raw.summary === "string" && raw.summary.trim().length > 0 ? raw.summary.trim() : undefined;

        seenNewCheckIds.add(id);
        validChecks.push({
          kind: "data",
          id,
          title,
          role,
          links,
          newClaimLinks,
          declaredInputs,
          evidenceSourceKind,
          inputFileKinds,
          ...(unitColumn !== undefined ? { unitColumn } : {}),
          ...(unitKind !== undefined ? { unitKind } : {}),
          ...(studyId !== undefined ? { studyId } : {}),
          cohortIds,
          derivedFromHashes,
          scriptFullPath,
          params,
          ...(design !== undefined ? { design } : {}),
          ...(environment !== undefined ? { environment } : {}),
          ...(summary !== undefined ? { summary } : {}),
          ...(refutesClaimOnFailure !== undefined ? { refutesClaimOnFailure } : {}),
          ...(supersedesCheckId !== undefined ? { supersedesCheckId } : {}),
          ...(supersedesMeta !== undefined ? { supersedesMeta } : {}),
          ...(expectedSupersededBreakItKind !== undefined ? { expectedSupersededBreakItKind } : {}),
          ...(resolvedTargetCheckId !== undefined ? { targetCheckId: resolvedTargetCheckId } : {}),
        });
      } else {
        if (raw.design !== undefined) {
          throw new Error(`proposal.checks[${i}] ("${id}"): design is only allowed on data checks`);
        }
        if (raw.environment !== undefined) {
          throw new Error(`proposal.checks[${i}] ("${id}"): environment is only allowed on data checks`);
        }
        if (!isPlainObject(raw.passage)) {
          throw new Error(`proposal.checks[${i}] ("${id}") of kind "passage" requires passage object`);
        }
        const sourceFile = assertSafeRelativePath(raw.passage.sourceFile, `proposal.checks[${i}].passage.sourceFile`);
        if (isTabularSourceFile(sourceFile)) {
          throw new Error(
            `proposal.checks[${i}] ("${id}") of kind "passage" cannot cite tabular file "${sourceFile}"; passage checks must cite a PDF or non-tabular text document`,
          );
        }
        await verifySourceRegularFile(sourcesRootDir, sourceFile, `proposal.checks[${i}].passage.sourceFile`);
        const extraPassageInputs = declaredInputs.filter((inp) => inp !== sourceFile);
        const passageInvolvesFetched =
          isFetchedSourcePath(sourceFile) ||
          (stagedFetchedSources !== undefined && stagedFetchedSources.size > 0) ||
          extraPassageInputs.some((inp) => isFetchedSourcePath(inp));
        if (extraPassageInputs.length > 0 && passageInvolvesFetched) {
          throw new Error(
            `proposal.checks[${i}] ("${id}") of kind "passage" cannot declare extra inputs (${extraPassageInputs.join(", ")}) beyond passage.sourceFile "${sourceFile}"`,
          );
        }
        if (typeof raw.passage.page !== "number" || !Number.isInteger(raw.passage.page) || raw.passage.page < 1) {
          throw new Error(`proposal.checks[${i}].passage.page must be a positive integer`);
        }
        const quote = assertNonEmptyString(raw.passage.quote, `proposal.checks[${i}].passage.quote`);
        let figureOrTable: string | undefined;
        if (raw.passage.figureOrTable !== undefined) {
          if (typeof raw.passage.figureOrTable !== "string") {
            throw new Error(`proposal.checks[${i}].passage.figureOrTable must be a string`);
          }
          if (raw.passage.figureOrTable.trim().length > 0) {
            figureOrTable = raw.passage.figureOrTable.trim();
          }
        }

        if (typeof raw.verdict !== "string" || !VALID_PROPOSED_VERDICTS.has(raw.verdict)) {
          throw new Error(
            `proposal.checks[${i}] ("${id}") of kind "passage" requires an explicit verdict (${Array.from(VALID_PROPOSED_VERDICTS).join(" | ")})`,
          );
        }
        const verdict = raw.verdict as Exclude<CheckVerdict, "stale" | "failed">;
        const summary =
          typeof raw.summary === "string" && raw.summary.trim().length > 0
            ? raw.summary.trim()
            : `${title} (${sourceFile}, p. ${raw.passage.page})`;

        const mergedInputs = Array.from(new Set([sourceFile, ...declaredInputs]));
        seenNewCheckIds.add(id);
        validChecks.push({
          kind: "passage",
          id,
          title,
          role,
          links,
          newClaimLinks,
          declaredInputs: mergedInputs,
          ...(unitKind !== undefined ? { unitKind } : {}),
          ...(studyId !== undefined ? { studyId } : {}),
          cohortIds,
          derivedFromHashes,
          passage: {
            sourceFile,
            page: raw.passage.page,
            ...(figureOrTable !== undefined ? { figureOrTable } : {}),
            quote,
          },
          verdict,
          summary,
          ...(refutesClaimOnFailure !== undefined ? { refutesClaimOnFailure } : {}),
          ...(supersedesCheckId !== undefined ? { supersedesCheckId } : {}),
          ...(supersedesMeta !== undefined ? { supersedesMeta } : {}),
        });
      }
    } catch (err) {
      itemErrors.push({
        itemRef,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  let validChanges: ProposedChangeEntry[] = [];
  const seenAddClaimIds = new Set<string>();
  const seenChangeIds = new Set<string>(project.trackedChanges.map((c) => c.id));

  for (let i = 0; i < rawChanges.length; i += 1) {
    const raw = rawChanges[i];
    const itemRef =
      isPlainObject(raw) && typeof raw.claimId === "string" && raw.claimId.trim().length > 0
        ? `change:${raw.claimId.trim()}`
        : `changes[${i}]`;
    try {
      if (!isPlainObject(raw)) {
        throw new Error(`proposal.changes[${i}] must be an object`);
      }
      if (typeof raw.kind !== "string" || !VALID_CHANGE_KINDS.has(raw.kind)) {
        throw new Error(`Invalid proposal.changes[${i}].kind: "${String(raw.kind)}"`);
      }
      const kind = raw.kind as TrackedChangeKind;
      const claimId = assertValidId(raw.claimId, `proposal.changes[${i}].claimId`);
      if (authorizedClaimIds !== undefined && !authorizedClaimIds.has(claimId)) {
        throw new Error(`proposal.changes[${i}] targets claim "${claimId}" outside authorized scope`);
      }
      if (kind !== "add-claim" && allowedExistingClaimIds !== undefined && !allowedExistingClaimIds.has(claimId)) {
        throw new Error(`proposal.changes[${i}] targets existing claim "${claimId}" outside active question scope`);
      }
      const reason =
        kind === "add-claim" && (typeof raw.reason !== "string" || raw.reason.trim().length === 0)
          ? "Proposed from verified check evidence."
          : assertNonEmptyString(raw.reason, `proposal.changes[${i}].reason`);
      const id = raw.id !== undefined ? assertValidId(raw.id, `proposal.changes[${i}].id`) : undefined;
      if (id !== undefined && seenChangeIds.has(id)) {
        throw new Error(`Tracked change ID "${id}" already exists`);
      }

      if (kind === "add-claim") {
        if (existingClaimsById.has(claimId)) {
          throw new Error(`Cannot propose add-claim for existing claim "${claimId}"`);
        }
        if (seenAddClaimIds.has(claimId)) {
          throw new Error(`Duplicate add-claim for claimId "${claimId}" in agent proposal`);
        }
      } else {
        const existingTarget = existingClaimsById.get(claimId);
        if (!existingTarget) {
          throw new Error(`Cannot propose ${kind} for non-existent claim "${claimId}"`);
        }
        if (existingTarget.retiredAt !== undefined) {
          throw new Error(`Cannot propose ${kind}: claim "${claimId}" is already retired`);
        }
      }

      let proposedEvidence: ClaimEvidenceLink[] | undefined;
      if (raw.proposedEvidence !== undefined) {
        if (!Array.isArray(raw.proposedEvidence)) {
          throw new Error(`proposal.changes[${i}].proposedEvidence must be an array`);
        }
        const seenEvidenceCheckIds = new Set<string>();
        proposedEvidence = raw.proposedEvidence.map((item, linkIdx) => {
          if (!isPlainObject(item)) {
            throw new Error(`proposal.changes[${i}].proposedEvidence[${linkIdx}] must be an object`);
          }
          const checkId = assertValidId(item.checkId, `proposal.changes[${i}].proposedEvidence[${linkIdx}].checkId`);
          if (seenEvidenceCheckIds.has(checkId)) {
            throw new Error(`Duplicate checkId "${checkId}" in proposal.changes[${i}].proposedEvidence`);
          }
          seenEvidenceCheckIds.add(checkId);
          if (typeof item.role !== "string" || !VALID_CHECK_ROLES.has(item.role)) {
            throw new Error(`Invalid role in proposal.changes[${i}].proposedEvidence[${linkIdx}]`);
          }
          if (item.direction !== undefined && (typeof item.direction !== "string" || !VALID_DIRECTIONS.has(item.direction))) {
            throw new Error(`Invalid direction in proposal.changes[${i}].proposedEvidence[${linkIdx}]`);
          }
          let linkPredicts: MetricPrediction | undefined;
          if (item.predicts !== undefined) {
            linkPredicts = validateMetricPrediction(
              item.predicts,
              `proposal.changes[${i}].proposedEvidence[${linkIdx}].predicts`,
            );
            if (item.direction === "opposite") {
              throw new Error(
                `proposal.changes[${i}].proposedEvidence[${linkIdx}] cannot specify both predicts and direction="opposite"`,
              );
            }
          }
          return {
            checkId,
            role: item.role as CheckRole,
            ...(item.direction !== undefined ? { direction: item.direction as EvidenceDirection } : {}),
            ...(linkPredicts !== undefined ? { predicts: linkPredicts } : {}),
          };
        });
      }

      const proposedCompetingGroupId =
        raw.proposedCompetingGroupId !== undefined
          ? assertValidId(raw.proposedCompetingGroupId, `proposal.changes[${i}].proposedCompetingGroupId`)
          : undefined;
      const proposedRefinedFrom =
        raw.proposedRefinedFrom !== undefined
          ? assertValidId(raw.proposedRefinedFrom, `proposal.changes[${i}].proposedRefinedFrom`)
          : undefined;
      const proposedExplainsClaimId =
        raw.proposedExplainsClaimId !== undefined
          ? assertValidId(raw.proposedExplainsClaimId, `proposal.changes[${i}].proposedExplainsClaimId`)
          : undefined;
      let proposedRelatedClaimIds: string[] | undefined;
      if (raw.proposedRelatedClaimIds !== undefined) {
        if (kind !== "add-claim" && kind !== "reword-claim") {
          throw new Error(
            `proposal.changes[${i}].proposedRelatedClaimIds is only allowed on add-claim or reword-claim`,
          );
        }
        if (!Array.isArray(raw.proposedRelatedClaimIds)) {
          throw new Error(`proposal.changes[${i}].proposedRelatedClaimIds must be an array`);
        }
        const seenRelated = new Set<string>();
        const parsedRelated: string[] = [];
        for (let relIdx = 0; relIdx < raw.proposedRelatedClaimIds.length; relIdx += 1) {
          const relId = assertValidId(
            raw.proposedRelatedClaimIds[relIdx],
            `proposal.changes[${i}].proposedRelatedClaimIds[${relIdx}]`,
          );
          if (relId === claimId) {
            throw new Error(`proposal.changes[${i}].proposedRelatedClaimIds cannot reference itself ("${claimId}")`);
          }
          if (
            allowedExistingClaimIds !== undefined &&
            existingClaimsById.has(relId) &&
            !allowedExistingClaimIds.has(relId)
          ) {
            throw new Error(
              `proposal.changes[${i}] references relatedClaimId "${relId}" outside active question scope`,
            );
          }
          if (!seenRelated.has(relId)) {
            seenRelated.add(relId);
            parsedRelated.push(relId);
          }
        }
        if (parsedRelated.length > 0) {
          proposedRelatedClaimIds = parsedRelated;
        }
      }
      const proposedMechanismColumn =
        raw.proposedMechanismColumn !== undefined
          ? assertNonEmptyString(raw.proposedMechanismColumn, `proposal.changes[${i}].proposedMechanismColumn`)
          : undefined;
      let proposedNeedsData: string | undefined;
      if (raw.proposedNeedsData !== undefined) {
        if (typeof raw.proposedNeedsData !== "string") {
          throw new Error(`proposal.changes[${i}].proposedNeedsData must be a string`);
        }
        if (kind === "reword-claim" && raw.proposedNeedsData === "") {
          proposedNeedsData = "";
        } else {
          proposedNeedsData = assertNonEmptyString(raw.proposedNeedsData, `proposal.changes[${i}].proposedNeedsData`);
        }
      }
      let proposedRelevanceRole: ClaimRelevanceRole | undefined;
      if (raw.proposedRelevanceRole !== undefined) {
        if (typeof raw.proposedRelevanceRole !== "string" || !VALID_RELEVANCE_ROLES.has(raw.proposedRelevanceRole)) {
          throw new Error(
            `Invalid proposal.changes[${i}].proposedRelevanceRole: "${String(raw.proposedRelevanceRole)}"`,
          );
        }
        proposedRelevanceRole = raw.proposedRelevanceRole as ClaimRelevanceRole;
      }
      let proposedRelevanceNote: string | undefined;
      if (raw.proposedRelevanceNote !== undefined) {
        if (typeof raw.proposedRelevanceNote !== "string") {
          throw new Error(`proposal.changes[${i}].proposedRelevanceNote must be a string`);
        }
        const trimmedNote = raw.proposedRelevanceNote.trim();
        if (trimmedNote.length > 0) {
          proposedRelevanceNote = trimmedNote;
        }
      }

      if (proposedMechanismColumn !== undefined && proposedNeedsData !== undefined && proposedNeedsData !== "") {
        throw new Error(
          `proposal.changes[${i}] ("${claimId}") cannot specify both proposedMechanismColumn and proposedNeedsData`,
        );
      }
      if (
        allowedExistingClaimIds !== undefined &&
        proposedExplainsClaimId !== undefined &&
        existingClaimsById.has(proposedExplainsClaimId) &&
        !allowedExistingClaimIds.has(proposedExplainsClaimId)
      ) {
        throw new Error(
          `proposal.changes[${i}] references explainsClaimId "${proposedExplainsClaimId}" outside active question scope`,
        );
      }
      if (
        allowedExistingClaimIds !== undefined &&
        proposedRefinedFrom !== undefined &&
        existingClaimsById.has(proposedRefinedFrom) &&
        !allowedExistingClaimIds.has(proposedRefinedFrom)
      ) {
        throw new Error(
          `proposal.changes[${i}] references refinedFrom "${proposedRefinedFrom}" outside active question scope`,
        );
      }

      const entry: ProposedChangeEntry = {
        ...(id !== undefined ? { id } : {}),
        kind,
        claimId,
        ...(raw.proposedText !== undefined ? { proposedText: raw.proposedText as string } : {}),
        ...(proposedEvidence !== undefined ? { proposedEvidence } : {}),
        ...(proposedCompetingGroupId !== undefined ? { proposedCompetingGroupId } : {}),
        ...(proposedRefinedFrom !== undefined ? { proposedRefinedFrom } : {}),
        ...(proposedExplainsClaimId !== undefined ? { proposedExplainsClaimId } : {}),
        ...(proposedRelatedClaimIds !== undefined ? { proposedRelatedClaimIds } : {}),
        ...(proposedMechanismColumn !== undefined ? { proposedMechanismColumn } : {}),
        ...(proposedNeedsData !== undefined ? { proposedNeedsData } : {}),
        ...(proposedRelevanceRole !== undefined ? { proposedRelevanceRole } : {}),
        ...(proposedRelevanceNote !== undefined ? { proposedRelevanceNote } : {}),
        ...(raw.targetCheckId !== undefined ? { targetCheckId: raw.targetCheckId as string } : {}),
        ...(raw.proposedRole !== undefined ? { proposedRole: raw.proposedRole as CheckRole } : {}),
        reason,
      };

      // Validate per-item against proposeChange invariants upfront.
      const dryId = id ?? `dry-chg-${i}`;
      proposeChange(
        project,
        buildProposeChangeInput(dryId, entry, { actor: "agent" }),
        "agent",
      );

      if ((kind === "add-claim" || kind === "reword-claim") && typeof entry.proposedText === "string") {
        const parsedRefs = parseValueRefs(entry.proposedText);
        if (parsedRefs.malformedRefs.length > 0) {
          const firstBad = parsedRefs.malformedRefs[0]!;
          throw new Error(
            `Claim "${claimId}" contains malformed live value placeholder "${firstBad.raw}": ${firstBad.reason}`,
          );
        }
      }

      if (kind === "add-claim") {
        seenAddClaimIds.add(claimId);
      }
      if (id !== undefined) {
        seenChangeIds.add(id);
      }
      validChanges.push(entry);
    } catch (err) {
      itemErrors.push({
        itemRef,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Convergence pass enforcing cross-item dependencies, causal rival rules 1-8, and Rule 9 predicts overlap.
  const maxPasses = validChecks.length + validChanges.length + 5;
  for (let pass = 0; pass < maxPasses; pass += 1) {
    let removedAny = false;
    const validCheckMap = new Map<string, ValidatedCheckSpec>(validChecks.map((c) => [c.id, c]));
    const validAddClaimMap = new Map<string, ProposedChangeEntry>();
    for (const ch of validChanges) {
      if (ch.kind === "add-claim") {
        validAddClaimMap.set(ch.claimId, ch);
      }
    }

    const dropCheck = (checkId: string, error: string): void => {
      const idx = validChecks.findIndex((c) => c.id === checkId);
      if (idx === -1) return;
      validChecks.splice(idx, 1);
      validCheckMap.delete(checkId);
      itemErrors.push({ itemRef: `check:${checkId}`, error });
      removedAny = true;
    };

    const dropChange = (change: ProposedChangeEntry, error: string): void => {
      const idx = validChanges.indexOf(change);
      if (idx === -1) return;
      validChanges.splice(idx, 1);
      if (change.kind === "add-claim") {
        validAddClaimMap.delete(change.claimId);
      }
      itemErrors.push({ itemRef: `change:${change.claimId}`, error });
      removedAny = true;
    };

    // 1. Reject checks whose forwarded new-claim targets did not survive validation.
    for (const chk of [...validChecks]) {
      const missingTarget = chk.newClaimLinks.find((nl) => !validAddClaimMap.has(nl.claimId));
      if (missingTarget) {
        dropCheck(
          chk.id,
          `Check "${chk.id}" targets new claim "${missingTarget.claimId}" which failed validation or is missing`,
        );
      }
    }
    if (removedAny) continue;

    // 2. Reject add-claims whose explicit proposedEvidence references a check that does not exist (existing or valid new),
    // and reject add-claim/reword-claim entries whose live value {{...}} refs point to a non-existent or invalid checkId.
    for (const ch of [...validChanges]) {
      if (ch.kind === "add-claim" && ch.proposedEvidence) {
        const missingCheck = ch.proposedEvidence.find(
          (ev) => !Object.hasOwn(project.checks, ev.checkId) && !validCheckMap.has(ev.checkId),
        );
        if (missingCheck) {
          dropChange(
            ch,
            `Claim "${ch.claimId}" references check "${missingCheck.checkId}" which does not exist or failed validation`,
          );
          continue;
        }
      }
      if ((ch.kind === "add-claim" || ch.kind === "reword-claim") && ch.proposedText !== undefined) {
        const missingRef = parseValueRefs(ch.proposedText).refs.find(
          (ref) => !Object.hasOwn(project.checks, ref.checkId) && !validCheckMap.has(ref.checkId),
        );
        if (missingRef) {
          dropChange(
            ch,
            `Claim "${ch.claimId}" binds live value placeholder "${missingRef.raw}" referencing check "${missingRef.checkId}" which does not exist or failed validation`,
          );
        }
      }
    }
    if (removedAny) continue;

    // Snapshot effective claim metadata across existing claims + surviving add-claim / reword-claim entries.
    interface EffectiveClaimMeta {
      claimId: string;
      isExisting: boolean;
      retired: boolean;
      competingGroupId?: string;
      explainsClaimId?: string;
      mechanismColumn?: string;
      needsData?: string;
    }

    const effectiveMetaByClaimId = new Map<string, EffectiveClaimMeta>();
    for (const existing of project.claims) {
      effectiveMetaByClaimId.set(existing.id, {
        claimId: existing.id,
        isExisting: true,
        retired: existing.retiredAt !== undefined,
        ...(existing.competingGroupId !== undefined ? { competingGroupId: existing.competingGroupId } : {}),
        ...(existing.explainsClaimId !== undefined ? { explainsClaimId: existing.explainsClaimId } : {}),
        ...(existing.mechanismColumn !== undefined ? { mechanismColumn: existing.mechanismColumn } : {}),
        ...(existing.needsData !== undefined ? { needsData: existing.needsData } : {}),
      });
    }
    for (const ch of validChanges) {
      if (ch.kind === "add-claim") {
        effectiveMetaByClaimId.set(ch.claimId, {
          claimId: ch.claimId,
          isExisting: false,
          retired: false,
          ...(ch.proposedCompetingGroupId !== undefined ? { competingGroupId: ch.proposedCompetingGroupId } : {}),
          ...(ch.proposedExplainsClaimId !== undefined ? { explainsClaimId: ch.proposedExplainsClaimId } : {}),
          ...(ch.proposedMechanismColumn !== undefined ? { mechanismColumn: ch.proposedMechanismColumn } : {}),
          ...(ch.proposedNeedsData !== undefined ? { needsData: ch.proposedNeedsData } : {}),
        });
      } else if (ch.kind === "reword-claim") {
        const prev = effectiveMetaByClaimId.get(ch.claimId);
        if (prev) {
          const isClearingNeedsData = ch.proposedNeedsData === "";
          const nextMechanism =
            ch.proposedMechanismColumn !== undefined
              ? ch.proposedMechanismColumn
              : ch.proposedNeedsData !== undefined && !isClearingNeedsData
                ? undefined
                : prev.mechanismColumn;
          const nextNeedsData =
            isClearingNeedsData
              ? undefined
              : ch.proposedNeedsData !== undefined
                ? ch.proposedNeedsData
                : ch.proposedMechanismColumn !== undefined
                  ? undefined
                  : prev.needsData;
          effectiveMetaByClaimId.set(ch.claimId, {
            ...prev,
            ...(ch.proposedCompetingGroupId !== undefined ? { competingGroupId: ch.proposedCompetingGroupId } : {}),
            ...(ch.proposedExplainsClaimId !== undefined ? { explainsClaimId: ch.proposedExplainsClaimId } : {}),
            ...(nextMechanism !== undefined ? { mechanismColumn: nextMechanism } : { mechanismColumn: undefined }),
            ...(nextNeedsData !== undefined ? { needsData: nextNeedsData } : { needsData: undefined }),
          });
        }
      }
    }

    const collectLinksForClaim = (claimId: string, change?: ProposedChangeEntry): ClaimEvidenceLink[] => {
      const merged: ClaimEvidenceLink[] = [];
      const seen = new Set<string>();
      const pushLink = (link: ClaimEvidenceLink): void => {
        if (seen.has(link.checkId)) return;
        seen.add(link.checkId);
        merged.push(link);
      };
      const existingClaim = existingClaimsById.get(claimId);
      if (existingClaim) {
        for (const ev of existingClaim.evidence) pushLink(ev);
      }
      if (change?.proposedEvidence) {
        for (const ev of change.proposedEvidence) pushLink(ev);
      }
      for (const chk of validChecks) {
        for (const nl of chk.newClaimLinks) {
          if (nl.claimId === claimId) pushLink(nl.link);
        }
        for (const el of chk.links) {
          if (el.claimId === claimId) {
            pushLink({
              checkId: chk.id,
              role: el.role ?? chk.role,
              ...(el.direction !== undefined ? { direction: el.direction } : {}),
              ...(el.predicts !== undefined ? { predicts: el.predicts } : {}),
            });
          }
        }
      }
      return merged;
    };

    // 2b. Direct measurement add-claim rule: when a new add-claim proposes a direct measurement finding
    // backed by kind: "data" checks (not an untested hypothesis with proposedNeedsData), require at least
    // one "primary" or "replication" link so auxiliary-only direct findings trigger an actionable repair.
    for (const ch of [...validChanges]) {
      if (ch.kind !== "add-claim") continue;
      if (ch.proposedNeedsData !== undefined && ch.proposedNeedsData.trim().length > 0) continue;
      const claimLinks = collectLinksForClaim(ch.claimId, ch);
      if (claimLinks.length === 0) continue;
      const dataLinks = claimLinks.filter((link) => {
        const proposedChk = validCheckMap.get(link.checkId);
        if (proposedChk !== undefined) return proposedChk.kind === "data";
        const existingChk = Object.hasOwn(project.checks, link.checkId) ? project.checks[link.checkId] : undefined;
        return existingChk?.kind === "data";
      });
      if (dataLinks.length === 0) continue;
      const hasCoreRole = claimLinks.some((link) => link.role === "primary" || link.role === "replication");
      if (!hasCoreRole) {
        const rolesList = Array.from(new Set(dataLinks.map((l) => `"${l.role}"`))).join(", ");
        dropChange(
          ch,
          `Claim "${ch.claimId}" proposes a direct measurement finding with data check(s) linked only as auxiliary role(s) (${rolesList}); at least one check directly measuring this finding must be linked with role "primary" or "replication"`,
        );
      }
    }
    if (removedAny) continue;

    // 3. Enforce causal rival validation rules 1-8 and relatedClaimIds existence on add-claim and reword-claim entries.
    for (const ch of [...validChanges]) {
      if (ch.kind !== "add-claim" && ch.kind !== "reword-claim") continue;
      const meta = effectiveMetaByClaimId.get(ch.claimId);
      if (!meta) continue;

      if (ch.proposedRelatedClaimIds !== undefined && ch.proposedRelatedClaimIds.length > 0) {
        const missingOrRetiredRel = ch.proposedRelatedClaimIds.find((relId) => {
          const relMeta = effectiveMetaByClaimId.get(relId);
          return relMeta === undefined || relMeta.retired;
        });
        if (missingOrRetiredRel !== undefined) {
          dropChange(
            ch,
            `Claim "${ch.claimId}" references non-existent or retired relatedClaimId "${missingOrRetiredRel}"`,
          );
          continue;
        }
      }

      if (meta.explainsClaimId === undefined) {
        if (ch.proposedMechanismColumn !== undefined) {
          dropChange(
            ch,
            `Claim "${ch.claimId}" sets proposedMechanismColumn without proposedExplainsClaimId`,
          );
          continue;
        }
        if (
          ch.proposedNeedsData !== undefined &&
          ch.proposedNeedsData !== "" &&
          (ch.proposedNeedsData.length < MIN_NEEDS_DATA_LENGTH || ch.proposedNeedsData.length > MAX_NEEDS_DATA_LENGTH)
        ) {
          dropChange(
            ch,
            `Claim "${ch.claimId}" proposedNeedsData must be ${MIN_NEEDS_DATA_LENGTH} to ${MAX_NEEDS_DATA_LENGTH} characters (got ${ch.proposedNeedsData.length})`,
          );
          continue;
        }
        // Non-explanation claim joining a competingGroupId that contains explanations violates Rule 2.
        if (meta.competingGroupId !== undefined) {
          const groupMembers = Array.from(effectiveMetaByClaimId.values()).filter(
            (m) => m.competingGroupId === meta.competingGroupId,
          );
          const hasExplanationMember = groupMembers.some((m) => m.explainsClaimId !== undefined);
          if (hasExplanationMember) {
            dropChange(
              ch,
              `Claim "${ch.claimId}" in competingGroupId "${meta.competingGroupId}" must set proposedExplainsClaimId to match the other causal explanations in that group`,
            );
            continue;
          }
        }
        continue;
      }

      const explainedId = meta.explainsClaimId;

      // Rule 1: Explained claim exists (existing or valid add-claim in same proposal), is not retired, and is not itself an explanation.
      const explainedMeta = effectiveMetaByClaimId.get(explainedId);
      if (!explainedMeta) {
        dropChange(
          ch,
          `Causal explanation "${ch.claimId}" references non-existent or rejected explained claim "${explainedId}"`,
        );
        continue;
      }
      if (explainedMeta.retired) {
        dropChange(
          ch,
          `Causal explanation "${ch.claimId}" cannot explain retired claim "${explainedId}"`,
        );
        continue;
      }
      if (explainedMeta.explainsClaimId !== undefined) {
        dropChange(
          ch,
          `Causal explanation "${ch.claimId}" cannot explain "${explainedId}" because "${explainedId}" is itself an explanation`,
        );
        continue;
      }

      // Rule 2: proposedCompetingGroupId required; every member explains the same claim; rival set has >= 2 members.
      const groupId = meta.competingGroupId;
      if (groupId === undefined) {
        dropChange(
          ch,
          `Causal explanation "${ch.claimId}" requires proposedCompetingGroupId`,
        );
        continue;
      }
      const groupMembers = Array.from(effectiveMetaByClaimId.values()).filter((m) => m.competingGroupId === groupId);
      const mismatchedMember = groupMembers.find((m) => m.explainsClaimId !== explainedId);
      if (mismatchedMember) {
        dropChange(
          ch,
          `Every member of competingGroupId "${groupId}" must explain the same claim "${explainedId}" (found mismatch on "${mismatchedMember.claimId}")`,
        );
        continue;
      }
      if (groupMembers.length < 2) {
        dropChange(
          ch,
          `Causal rival group "${groupId}" explaining "${explainedId}" requires at least 2 members (found ${groupMembers.length})`,
        );
        continue;
      }

      // Rule 3: Exactly one of proposedMechanismColumn or proposedNeedsData is set.
      const hasMechanism = meta.mechanismColumn !== undefined;
      const hasNeedsData = meta.needsData !== undefined;
      if (hasMechanism === hasNeedsData) {
        dropChange(
          ch,
          `Causal explanation "${ch.claimId}" must specify exactly one of proposedMechanismColumn or proposedNeedsData`,
        );
        continue;
      }

      if (hasMechanism) {
        const mechCol = meta.mechanismColumn!;

        // Rule 4: proposedMechanismColumn exists in headers of a CSV in sources/.
        if (!allCsvHeaders.has(mechCol)) {
          dropChange(
            ch,
            `Causal explanation "${ch.claimId}" proposedMechanismColumn "${mechCol}" does not exist in any CSV header in sources/`,
          );
          continue;
        }

        // Rule 5: proposedMechanismColumn is NOT one of the design columns of the explained claim's supporting checks.
        const explainedAddChange = validAddClaimMap.get(explainedId);
        const explainedLinks = collectLinksForClaim(explainedId, explainedAddChange);
        const explainedDesignCols = new Set<string>();
        for (const ev of explainedLinks) {
          if (ev.role !== "primary" && ev.role !== "replication") continue;
          const existingChk = project.checks[ev.checkId];
          if (existingChk?.design) {
            collectDesignColumnsFromDesign(existingChk.design, explainedDesignCols);
          }
          const newChk = validCheckMap.get(ev.checkId);
          if (newChk && newChk.kind === "data" && newChk.design) {
            collectDesignColumnsFromDesign(newChk.design, explainedDesignCols);
          }
        }
        if (explainedDesignCols.has(mechCol)) {
          dropChange(
            ch,
            `Causal explanation "${ch.claimId}" proposedMechanismColumn "${mechCol}" cannot reuse a design column of explained claim "${explainedId}"`,
          );
          continue;
        }

        // Rule 6: proposedMechanismColumn differs from mechanismColumn of every other member in the rival set (including retired members).
        const dupRival = groupMembers.find((m) => m.claimId !== ch.claimId && m.mechanismColumn === mechCol);
        if (dupRival) {
          dropChange(
            ch,
            `Causal explanation "${ch.claimId}" proposedMechanismColumn "${mechCol}" duplicates mechanismColumn of rival "${dupRival.claimId}" in group "${groupId}"`,
          );
          continue;
        }

        // Rule 7: proposedMechanismColumn requires a signature check created in the same proposal.
        const requiresNewSignature = ch.kind === "add-claim" || ch.proposedMechanismColumn !== undefined;
        if (requiresNewSignature) {
          const claimLinks = collectLinksForClaim(ch.claimId, ch);
          const hasSignatureCheck = claimLinks.some((link) => {
            if (link.role !== "primary" || link.predicts === undefined) return false;
            const proposedChk = validCheckMap.get(link.checkId);
            if (!proposedChk || proposedChk.kind !== "data") return false;
            if (!objectContainsStringValue(proposedChk.params, mechCol)) return false;
            return proposedChk.declaredInputs.some((input) => {
              const prof = csvProfilesByName.get(input);
              return prof !== undefined && prof.columns.some((c) => c.name === mechCol);
            });
          });
          if (!hasSignatureCheck) {
            dropChange(
              ch,
              `Causal explanation "${ch.claimId}" with proposedMechanismColumn "${mechCol}" requires a signature data check created in the same proposal, linked with role "primary" and a predicts range, whose params contain "${mechCol}" and whose declaredInputs include a CSV with that column`,
            );
            continue;
          }
        }
      } else {
        // Rule 8: proposedNeedsData is 10-300 chars and the claim has NO primary or replication links.
        const needsData = meta.needsData!;
        if (needsData.length < MIN_NEEDS_DATA_LENGTH || needsData.length > MAX_NEEDS_DATA_LENGTH) {
          dropChange(
            ch,
            `Causal explanation "${ch.claimId}" proposedNeedsData must be ${MIN_NEEDS_DATA_LENGTH} to ${MAX_NEEDS_DATA_LENGTH} characters (got ${needsData.length})`,
          );
          continue;
        }
        const claimLinks = collectLinksForClaim(ch.claimId, ch);
        const forbiddenLink = claimLinks.find((link) => link.role === "primary" || link.role === "replication");
        if (forbiddenLink) {
          dropChange(
            ch,
            `Causal explanation "${ch.claimId}" with proposedNeedsData must not have primary or replication evidence links (found "${forbiddenLink.checkId}" with role "${forbiddenLink.role}")`,
          );
          continue;
        }
      }
    }
    if (removedAny) continue;

    // 4. Rule 9: Overlapping predicts across ALL links to a check in the whole competing group (including EXISTING claims).
    interface PredictionEntry {
      claimId: string;
      groupId?: string;
      predicts: MetricPrediction;
      source: "existing" | "check" | "change";
      checkSpec?: ValidatedCheckSpec;
      changeEntry?: ProposedChangeEntry;
    }

    const predictionsByCheckId = new Map<string, PredictionEntry[]>();
    const addPred = (checkId: string, entry: PredictionEntry): void => {
      const list = predictionsByCheckId.get(checkId) ?? [];
      if (list.some((existing) => existing.claimId === entry.claimId && existing.source === entry.source)) {
        return;
      }
      list.push(entry);
      predictionsByCheckId.set(checkId, list);
    };

    for (const existing of project.claims) {
      const groupId = effectiveMetaByClaimId.get(existing.id)?.competingGroupId;
      for (const ev of existing.evidence) {
        if (ev.predicts !== undefined) {
          addPred(ev.checkId, {
            claimId: existing.id,
            ...(groupId !== undefined ? { groupId } : {}),
            predicts: ev.predicts,
            source: "existing",
          });
        }
      }
    }
    for (const chk of validChecks) {
      for (const link of chk.links) {
        if (link.predicts !== undefined) {
          const groupId = effectiveMetaByClaimId.get(link.claimId)?.competingGroupId;
          addPred(chk.id, {
            claimId: link.claimId,
            ...(groupId !== undefined ? { groupId } : {}),
            predicts: link.predicts,
            source: "check",
            checkSpec: chk,
          });
        }
      }
      for (const nl of chk.newClaimLinks) {
        if (nl.link.predicts !== undefined) {
          const groupId = effectiveMetaByClaimId.get(nl.claimId)?.competingGroupId;
          addPred(chk.id, {
            claimId: nl.claimId,
            ...(groupId !== undefined ? { groupId } : {}),
            predicts: nl.link.predicts,
            source: "check",
            checkSpec: chk,
          });
        }
      }
    }
    for (const ch of validChanges) {
      if (!ch.proposedEvidence) continue;
      const groupId = effectiveMetaByClaimId.get(ch.claimId)?.competingGroupId;
      for (const ev of ch.proposedEvidence) {
        if (ev.predicts !== undefined) {
          const existingList = predictionsByCheckId.get(ev.checkId);
          if (existingList?.some((e) => e.claimId === ch.claimId)) continue;
          addPred(ev.checkId, {
            claimId: ch.claimId,
            ...(groupId !== undefined ? { groupId } : {}),
            predicts: ev.predicts,
            source: "change",
            changeEntry: ch,
          });
        }
      }
    }

    for (const [checkId, entries] of predictionsByCheckId) {
      for (let a = 0; a < entries.length; a += 1) {
        for (let b = a + 1; b < entries.length; b += 1) {
          const first = entries[a]!;
          const second = entries[b]!;
          if (first.claimId === second.claimId) continue;
          if (first.source === "existing" && second.source === "existing") continue;
          if (!predictionsOverlap(first.predicts, second.predicts)) continue;

          const sameCompetingGroup = first.groupId !== undefined && first.groupId === second.groupId;
          const sameNewProposalCheck =
            first.source === "check" &&
            second.source === "check" &&
            first.checkSpec !== undefined &&
            first.checkSpec === second.checkSpec;
          if (!sameCompetingGroup && !sameNewProposalCheck) continue;

          const msg = `Discriminating check "${checkId}" has overlapping predicted ranges on metric "${first.predicts.metric}" for claims "${first.claimId}" and "${second.claimId}"`;
          if (first.source === "existing") {
            if (second.source === "change" && second.changeEntry) {
              dropChange(second.changeEntry, msg);
            } else if (second.source === "check" && second.checkSpec) {
              dropCheck(second.checkSpec.id, msg);
            }
          } else if (second.source === "existing") {
            if (first.source === "change" && first.changeEntry) {
              dropChange(first.changeEntry, msg);
            } else if (first.source === "check" && first.checkSpec) {
              dropCheck(first.checkSpec.id, msg);
            }
          } else if (first.source === "check" && first.checkSpec) {
            dropCheck(first.checkSpec.id, msg);
          } else if (second.source === "check" && second.checkSpec) {
            dropCheck(second.checkSpec.id, msg);
          } else {
            if (second.changeEntry) dropChange(second.changeEntry, msg);
            if (first.changeEntry) dropChange(first.changeEntry, msg);
          }
          break;
        }
        if (removedAny) break;
      }
      if (removedAny) break;
    }

    if (!removedAny) {
      break;
    }
  }

  // Forward surviving newClaimLinks onto surviving add-claims' proposedEvidence.
  const forwardedByClaimId = new Map<string, ClaimEvidenceLink[]>();
  for (const chk of validChecks) {
    for (const nl of chk.newClaimLinks) {
      const list = forwardedByClaimId.get(nl.claimId) ?? [];
      list.push(nl.link);
      forwardedByClaimId.set(nl.claimId, list);
    }
  }
  validChanges = validChanges.map((ch) => {
    if (ch.kind !== "add-claim") return ch;
    const forwarded = forwardedByClaimId.get(ch.claimId);
    if (!forwarded || forwarded.length === 0) return ch;
    const merged = [...(ch.proposedEvidence ?? [])];
    const seen = new Set(merged.map((l) => l.checkId));
    for (const extra of forwarded) {
      if (!seen.has(extra.checkId)) {
        merged.push(extra);
        seen.add(extra.checkId);
      }
    }
    return { ...ch, proposedEvidence: merged };
  });

  // Validate live value {{...}} refs on overviewSummary, answerSummary, and suggestedQuestions
  // against the surviving check set so preflight repair catches malformed or unknown placeholders.
  const survivingCheckIds = new Set(validChecks.map((c) => c.id));
  const validateSummaryValueRefs = (text: string, label: string): string | undefined => {
    const parsedRefs = parseValueRefs(text);
    if (parsedRefs.malformedRefs.length > 0) {
      const firstBad = parsedRefs.malformedRefs[0]!;
      return `${label} contains malformed live value placeholder "${firstBad.raw}": ${firstBad.reason}`;
    }
    const missingRef = parsedRefs.refs.find((ref) => {
      const existingCheck = Object.hasOwn(project.checks, ref.checkId) ? project.checks[ref.checkId] : undefined;
      const isKnownValidExisting = existingCheck !== undefined && existingCheck.verdict !== "failed";
      return !isKnownValidExisting && !survivingCheckIds.has(ref.checkId);
    });
    if (missingRef !== undefined) {
      return `${label} binds live value placeholder "${missingRef.raw}" referencing check "${missingRef.checkId}" which does not exist or failed validation`;
    }
    return undefined;
  };

  if (overviewSummary !== undefined) {
    const refError = validateSummaryValueRefs(overviewSummary, `${PROPOSAL_FILE}.overviewSummary`);
    if (refError !== undefined) {
      itemErrors.push({ itemRef: `${PROPOSAL_FILE}.overviewSummary`, error: refError });
      overviewSummary = undefined;
    }
  }
  if (answerSummary !== undefined) {
    const refError = validateSummaryValueRefs(answerSummary, `${PROPOSAL_FILE}.answerSummary`);
    if (refError !== undefined) {
      itemErrors.push({ itemRef: `${PROPOSAL_FILE}.answerSummary`, error: refError });
      answerSummary = undefined;
    }
  }
  if (suggestedQuestions !== undefined) {
    const validQuestions: string[] = [];
    for (let qi = 0; qi < suggestedQuestions.length; qi += 1) {
      const questionText = suggestedQuestions[qi]!;
      const refError = validateSummaryValueRefs(questionText, `${PROPOSAL_FILE}.suggestedQuestions[${qi}]`);
      if (refError !== undefined) {
        itemErrors.push({ itemRef: `${PROPOSAL_FILE}.suggestedQuestions[${qi}]`, error: refError });
      } else {
        validQuestions.push(questionText);
      }
    }
    suggestedQuestions = validQuestions.length > 0 ? validQuestions : undefined;
  }

  return {
    validChecks,
    validChanges,
    itemErrors,
    ...(overviewSummary !== undefined ? { overviewSummary } : {}),
    ...(suggestedQuestions !== undefined ? { suggestedQuestions } : {}),
    ...(answerSummary !== undefined ? { answerSummary } : {}),
  };
}

interface PreflightValidateOptions extends ValidateProposalOptions {
  sourcesRootDir?: string;
  isBlankQuestionIntake?: boolean;
}

async function preflightValidateProposal(
  projectDir: string,
  stagingDir: string,
  options: PreflightValidateOptions = {},
): Promise<{
  itemErrors: ProposalItemError[];
  validCheckIds: string[];
  validChangeClaimIds: string[];
  hasMetaUpdates: boolean;
}> {
  let proposalPath: string;
  try {
    proposalPath = await resolveNonSymlinkFileInside(stagingDir, PROPOSAL_FILE, PROPOSAL_FILE);
  } catch (err) {
    const message = isErrnoWithCode(err, "ENOENT")
      ? `Agent run did not produce ${PROPOSAL_FILE}`
      : err instanceof Error
        ? err.message
        : String(err);
    return {
      itemErrors: [{ itemRef: PROPOSAL_FILE, error: message }],
      validCheckIds: [],
      validChangeClaimIds: [],
      hasMetaUpdates: false,
    };
  }

  let parsed: unknown;
  try {
    const rawText = await readFile(proposalPath, "utf8");
    parsed = JSON.parse(rawText);
  } catch (err) {
    return {
      itemErrors: [
        {
          itemRef: PROPOSAL_FILE,
          error: `Invalid JSON in ${PROPOSAL_FILE}: ${err instanceof Error ? err.message : String(err)}`,
        },
      ],
      validCheckIds: [],
      validChangeClaimIds: [],
      hasMetaUpdates: false,
    };
  }

  const projectBefore = await readProject(projectDir);
  const preflightHashes = await readOnDiskCheckHashes(projectDir, projectBefore);
  const preflightEval = evaluateProject(projectBefore, preflightHashes);
  const { validChecks, validChanges, itemErrors, overviewSummary, suggestedQuestions, answerSummary } =
    await validateProposalDocument(
      options.sourcesRootDir ?? projectDir,
      stagingDir,
      projectBefore,
      parsed,
      {
        ...(options.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
        ...(options.allowedExistingClaimIds !== undefined
          ? { allowedExistingClaimIds: options.allowedExistingClaimIds }
          : {}),
        ...(options.allowPublishedValueDataChecks !== undefined
          ? { allowPublishedValueDataChecks: options.allowPublishedValueDataChecks }
          : {}),
        ...(options.stagedFetchedSources !== undefined ? { stagedFetchedSources: options.stagedFetchedSources } : {}),
        checkFreshness: preflightEval.checkFreshness,
      },
    );
  const combinedErrors: ProposalItemError[] = [...itemErrors];
  if (options.isBlankQuestionIntake === true) {
    if (overviewSummary === undefined || overviewSummary.trim().length === 0) {
      combinedErrors.push({
        itemRef: `${PROPOSAL_FILE}.overviewSummary`,
        error: "Blank-question intake requires a non-empty overviewSummary (2 to 3 plain sentences summarizing the sources).",
      });
    }
    if (suggestedQuestions === undefined || suggestedQuestions.length < MAX_SUGGESTED_QUESTIONS) {
      combinedErrors.push({
        itemRef: `${PROPOSAL_FILE}.suggestedQuestions`,
        error: `Blank-question intake requires ${MAX_SUGGESTED_QUESTIONS} distinct suggestedQuestions (got ${suggestedQuestions?.length ?? 0}).`,
      });
    }
  }
  const hasMetaUpdates =
    overviewSummary !== undefined ||
    (suggestedQuestions !== undefined && suggestedQuestions.length > 0) ||
    answerSummary !== undefined;
  return {
    itemErrors: combinedErrors,
    validCheckIds: validChecks.map((c) => c.id),
    validChangeClaimIds: validChanges.map((c) => c.claimId),
    hasMetaUpdates,
  };
}

async function computeDeclaredMeasuredFileHashes(
  sourcesRootDir: string,
  declaredInputs: readonly string[],
  inputFileKinds: Readonly<Record<string, InputFileKind>>,
  evidenceSourceKind: EvidenceSourceKind | undefined,
  label: string,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (evidenceSourceKind === "simulation" || evidenceSourceKind === "published-values") {
    return out;
  }
  for (const input of declaredInputs) {
    const kind = Object.hasOwn(inputFileKinds, input) ? inputFileKinds[input] : undefined;
    if (kind !== "tabular" && kind !== "binary-data") continue;
    const absPath = await verifySourceRegularFile(sourcesRootDir, input, label);
    const hash = (await sha256File(absPath)).trim().toLowerCase();
    const normPath = normalizeMeasuredInputPath(input);
    if (normPath.length > 0 && hash.length > 0) {
      out.set(normPath, hash);
    }
  }
  return out;
}

export interface CachedTabularExtraction {
  inputHashes: string[];
  unitColumn?: string;
  unitIds: string[];
  rowFingerprintCounts: Record<string, number>;
  rowFingerprintsTruncated?: boolean;
  hasMissingUnitIds?: boolean;
}

export async function buildDataUnitForInputs(
  sourcesRootDir: string,
  declaredInputs: readonly string[],
  options: {
    unitColumn?: string;
    unitKind?: DataUnitKind;
    studyId?: string;
    cohortIds: readonly string[];
    derivedFromHashes: readonly string[];
    inputFileKinds?: Readonly<Record<string, InputFileKind>>;
    sourceSamplingRecords?: Readonly<Record<string, SourceSamplingRecord>>;
    fileHashCache?: Map<string, string>;
    tabularExtractionCache?: Map<string, CachedTabularExtraction>;
    /** When true (e.g. sampling-record ID refresh), propagate tabular parse/IO errors instead of returning empty unitIds. */
    strictTabularErrors?: boolean;
  },
): Promise<DataUnit> {
  const hashFileCached = async (absPath: string): Promise<string> => {
    const cached = options.fileHashCache?.get(absPath);
    if (cached !== undefined) return cached;
    const h = await sha256File(absPath);
    options.fileHashCache?.set(absPath, h);
    return h;
  };

  const resolveInputFileKind = async (input: string, absPath: string): Promise<InputFileKind> => {
    if (options.inputFileKinds !== undefined && Object.hasOwn(options.inputFileKinds, input)) {
      return options.inputFileKinds[input]!;
    }
    return classifyInputFileFromPath(absPath, input);
  };

  const resolveConfirmedSampleIdColumn = async (input: string, absPath: string): Promise<string | undefined> => {
    const rec =
      options.sourceSamplingRecords !== undefined && Object.hasOwn(options.sourceSamplingRecords, input)
        ? options.sourceSamplingRecords[input]
        : undefined;
    if (
      rec !== undefined &&
      rec.confirmedBy === "scientist" &&
      typeof rec.sampleIdColumn === "string" &&
      rec.sampleIdColumn.trim().length > 0
    ) {
      const actualHash = await hashFileCached(absPath);
      if (rec.sourceHash === actualHash) {
        return rec.sampleIdColumn.trim();
      }
    }
    return undefined;
  };

  const resolvedFiles: Array<{
    relPath: string;
    absPath: string;
    isTabular: boolean;
    fileKind: InputFileKind;
    confirmedSampleIdColumn?: string;
  }> = [];
  const sampleIdColumnByInput: Record<string, string> = {};
  for (let i = 0; i < declaredInputs.length; i += 1) {
    const input = declaredInputs[i]!;
    const absPath = await verifySourceRegularFile(sourcesRootDir, input, `declaredInputs[${i}]`);
    const fileKind = await resolveInputFileKind(input, absPath);
    const isTabular = fileKind === "tabular";
    const confirmedSampleIdColumn = isTabular ? await resolveConfirmedSampleIdColumn(input, absPath) : undefined;
    if (confirmedSampleIdColumn !== undefined) {
      sampleIdColumnByInput[input] = confirmedSampleIdColumn;
    }
    resolvedFiles.push({
      relPath: input,
      absPath,
      isTabular,
      fileKind,
      ...(confirmedSampleIdColumn !== undefined ? { confirmedSampleIdColumn } : {}),
    });
  }

  // Delegate directly to store.ts extractMultiFileTabularDataUnit / extractCsvDataUnit when no
  // cross-check extraction cache is supplied and strict tabular error propagation is not requested.
  if (options.tabularExtractionCache === undefined && options.strictTabularErrors !== true) {
    return extractMultiFileTabularDataUnit(resolvedFiles, {
      ...(options.unitColumn !== undefined ? { unitColumn: options.unitColumn } : {}),
      ...(Object.keys(sampleIdColumnByInput).length > 0 ? { sampleIdColumnByInput } : {}),
      ...(options.unitKind !== undefined ? { unitKind: options.unitKind } : {}),
      ...(options.studyId !== undefined ? { studyId: options.studyId } : {}),
      cohortIds: options.cohortIds,
      derivedFromHashes: options.derivedFromHashes,
    });
  }

  const extractTabularFileCached = async (
    absPath: string,
    relPath: string,
    confirmedSampleIdColumn: string | undefined,
    fallbackUnitColumn: string | undefined,
  ): Promise<CachedTabularExtraction> => {
    const cacheKey = `${absPath}\0${confirmedSampleIdColumn ?? ""}\0${fallbackUnitColumn ?? ""}\0${relPath}`;
    const cached = options.tabularExtractionCache?.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
    let extracted: DataUnit;
    try {
      extracted = await extractCsvDataUnit(absPath, {
        ...(fallbackUnitColumn !== undefined ? { unitColumn: fallbackUnitColumn } : {}),
        ...(confirmedSampleIdColumn !== undefined ? { sampleIdColumn: confirmedSampleIdColumn } : {}),
        sourceFile: relPath,
        ...(options.unitKind !== undefined ? { unitKind: options.unitKind } : {}),
        ...(options.studyId !== undefined ? { studyId: options.studyId } : {}),
        cohortIds: [...options.cohortIds],
        derivedFromHashes: [...options.derivedFromHashes],
      });
    } catch (err) {
      if (
        (confirmedSampleIdColumn !== undefined || fallbackUnitColumn !== undefined) &&
        err instanceof Error &&
        (err.message.includes("blank identifier") || err.message.includes("not found"))
      ) {
        extracted = await extractCsvDataUnit(absPath, {
          ...(options.studyId !== undefined ? { studyId: options.studyId } : {}),
          cohortIds: [...options.cohortIds],
          derivedFromHashes: [...options.derivedFromHashes],
        });
      } else {
        throw err;
      }
    }
    const record: CachedTabularExtraction = {
      inputHashes: [...extracted.inputHashes],
      ...(extracted.unitColumn !== undefined ? { unitColumn: extracted.unitColumn } : {}),
      unitIds: [...extracted.unitIds],
      rowFingerprintCounts: extracted.rowFingerprintCounts,
      ...(extracted.rowFingerprintsTruncated === true ? { rowFingerprintsTruncated: true } : {}),
      ...(extracted.hasMissingUnitIds === true ? { hasMissingUnitIds: true } : {}),
    };
    options.tabularExtractionCache?.set(cacheKey, record);
    return record;
  };

  if (resolvedFiles.length === 1 && resolvedFiles[0]!.isTabular) {
    const single = resolvedFiles[0]!;
    const extracted = await extractTabularFileCached(
      single.absPath,
      single.relPath,
      single.confirmedSampleIdColumn,
      options.unitColumn,
    );
    return {
      ...(extracted.unitColumn !== undefined ? { unitColumn: extracted.unitColumn } : {}),
      ...(extracted.unitColumn !== undefined ? { unitColumnByInput: { [single.relPath]: extracted.unitColumn } } : {}),
      ...(extracted.unitColumn !== undefined && options.unitKind !== undefined ? { unitKind: options.unitKind } : {}),
      ...(options.studyId !== undefined && options.studyId.trim().length > 0 ? { studyId: options.studyId.trim() } : {}),
      unitIds: [...extracted.unitIds],
      inputHashes: [...extracted.inputHashes],
      derivedFromHashes: Array.from(new Set(options.derivedFromHashes.map((h) => h.trim()).filter(Boolean))),
      cohortIds: Array.from(new Set(options.cohortIds.map((c) => c.trim()).filter(Boolean))),
      rowFingerprintCounts: { ...extracted.rowFingerprintCounts },
      ...(extracted.rowFingerprintsTruncated === true ? { rowFingerprintsTruncated: true } : {}),
      ...(extracted.hasMissingUnitIds === true ? { hasMissingUnitIds: true } : {}),
    };
  }

  const tabularFiles = resolvedFiles.filter((f) => f.isTabular);
  const hasNonTabularBinaryData = resolvedFiles.some((f) => !f.isTabular && f.fileKind === "binary-data");
  const allTabularConfirmedByInput =
    tabularFiles.length > 0 && tabularFiles.every((f) => f.confirmedSampleIdColumn !== undefined);
  const inputHashes: string[] = [];
  const unitIdSet = new Set<string>();
  const unitIds: string[] = [];
  const unitColumnByInput: Record<string, string> = {};
  const rowFingerprintCounts: Record<string, number> = {};
  let distinctFingerprintCount = 0;
  let rowFingerprintsTruncated = false;
  let hasMissingUnitIds = false;
  // Match store.ts extractMultiFileTabularDataUnit exactly: ignore non-binary non-tabular files
  // (e.g. protocol PDFs/notes) when checking whether tabular unit IDs are complete.
  let allTablesHaveCompleteUnitIds =
    tabularFiles.length > 0 &&
    ((allTabularConfirmedByInput && !hasNonTabularBinaryData) ||
      (options.unitColumn !== undefined && !hasNonTabularBinaryData));
  let anyTableEmptyUnitIds = false;

  for (const file of resolvedFiles) {
    if (!file.isTabular) {
      inputHashes.push(await hashFileCached(file.absPath));
      continue;
    }
    let extracted: CachedTabularExtraction | undefined;
    try {
      extracted = await extractTabularFileCached(
        file.absPath,
        file.relPath,
        allTablesHaveCompleteUnitIds ? file.confirmedSampleIdColumn : undefined,
        allTablesHaveCompleteUnitIds ? options.unitColumn : undefined,
      );
    } catch (firstErr) {
      if (options.strictTabularErrors === true) {
        throw firstErr;
      }
      allTablesHaveCompleteUnitIds = false;
      try {
        extracted = await extractTabularFileCached(file.absPath, file.relPath, undefined, undefined);
      } catch {
        extracted = undefined;
      }
    }

    if (extracted === undefined) {
      inputHashes.push(await hashFileCached(file.absPath));
      rowFingerprintsTruncated = true;
      continue;
    }

    inputHashes.push(...extracted.inputHashes);
    if (allTablesHaveCompleteUnitIds) {
      if (extracted.unitColumn === undefined) {
        allTablesHaveCompleteUnitIds = false;
      } else {
        unitColumnByInput[file.relPath] = extracted.unitColumn;
        if (extracted.hasMissingUnitIds === true) {
          hasMissingUnitIds = true;
        }
        if (extracted.unitIds.length === 0) {
          anyTableEmptyUnitIds = true;
          hasMissingUnitIds = true;
        } else {
          for (const uid of extracted.unitIds) {
            if (!unitIdSet.has(uid)) {
              unitIdSet.add(uid);
              unitIds.push(uid);
            }
          }
        }
      }
    }
    if (extracted.rowFingerprintsTruncated === true) {
      rowFingerprintsTruncated = true;
    }
    for (const [hash, count] of Object.entries(extracted.rowFingerprintCounts)) {
      if (Object.hasOwn(rowFingerprintCounts, hash)) {
        rowFingerprintCounts[hash] = rowFingerprintCounts[hash]! + count;
      } else if (distinctFingerprintCount < ROW_FINGERPRINT_CAP) {
        rowFingerprintCounts[hash] = count;
        distinctFingerprintCount += 1;
      } else {
        rowFingerprintsTruncated = true;
      }
    }
  }

  const preserveUnitColumns = allTablesHaveCompleteUnitIds && Object.keys(unitColumnByInput).length > 0;
  // Retain all non-empty unitIds even when another row/table had blank IDs so known ID overlaps
  // still classify as "overlapping", while `hasMissingUnitIds: true` prevents claiming "disjoint".
  const preserveUnitIds = preserveUnitColumns && unitIds.length > 0;
  const effectiveMissingUnitIds = hasMissingUnitIds || anyTableEmptyUnitIds;
  const uniqueUnitCols = preserveUnitColumns ? Array.from(new Set(Object.values(unitColumnByInput))) : [];
  const sharedResolvedUnitColumn = uniqueUnitCols.length === 1 ? uniqueUnitCols[0] : options.unitColumn;

  return {
    ...(preserveUnitColumns && sharedResolvedUnitColumn !== undefined ? { unitColumn: sharedResolvedUnitColumn } : {}),
    ...(preserveUnitIds && options.unitKind !== undefined ? { unitKind: options.unitKind } : {}),
    ...(preserveUnitColumns ? { unitColumnByInput } : {}),
    ...(options.studyId !== undefined && options.studyId.trim().length > 0 ? { studyId: options.studyId.trim() } : {}),
    unitIds: preserveUnitIds ? unitIds : [],
    inputHashes: Array.from(new Set(inputHashes)).sort(),
    derivedFromHashes: Array.from(new Set(options.derivedFromHashes.map((h) => h.trim()).filter(Boolean))),
    cohortIds: Array.from(new Set(options.cohortIds.map((c) => c.trim()).filter(Boolean))),
    rowFingerprintCounts,
    ...(rowFingerprintsTruncated ? { rowFingerprintsTruncated: true } : {}),
    ...(preserveUnitColumns && effectiveMissingUnitIds ? { hasMissingUnitIds: true } : {}),
  };
}

function mergeFetchedRecords(
  existing: readonly FetchedSourceRecord[] | undefined,
  additions: readonly FetchedSourceRecord[],
): FetchedSourceRecord[] {
  const byPath = new Map<string, FetchedSourceRecord>();
  for (const item of existing ?? []) {
    byPath.set(item.relPath, item);
  }
  for (const item of additions) {
    byPath.set(item.relPath, item);
  }
  return Array.from(byPath.values());
}

function remapCheckRelPaths(check: Check, promotedByOriginalRelPath: ReadonlyMap<string, FetchedSourceRecord>): Check {
  let changed = false;
  const mapPath = (rel: string): string => {
    const promoted = promotedByOriginalRelPath.get(rel);
    if (promoted && promoted.relPath !== rel) {
      changed = true;
      return promoted.relPath;
    }
    return rel;
  };
  const declaredInputs = check.declaredInputs.map(mapPath);
  const passage =
    check.passage !== undefined
      ? { ...check.passage, sourceFile: mapPath(check.passage.sourceFile) }
      : undefined;
  const design =
    check.design !== undefined
      ? { ...check.design, input_csv: mapPath(check.design.input_csv) }
      : undefined;
  let lastRun = check.lastRun;
  if (lastRun !== undefined) {
    const remappedHashes: Record<string, string> = {};
    for (const [k, v] of Object.entries(lastRun.inputHashes)) {
      remappedHashes[mapPath(k)] = v;
    }
    let remappedFileKinds: Record<string, InputFileKind> | undefined;
    if (lastRun.inputFileKinds !== undefined) {
      remappedFileKinds = {};
      for (const [k, v] of Object.entries(lastRun.inputFileKinds)) {
        remappedFileKinds[mapPath(k)] = v;
      }
    }
    lastRun = {
      ...lastRun,
      inputHashes: remappedHashes,
      ...(remappedFileKinds !== undefined ? { inputFileKinds: remappedFileKinds } : {}),
    };
  }
  if (!changed) return check;
  return {
    ...check,
    declaredInputs,
    ...(passage !== undefined ? { passage } : {}),
    ...(design !== undefined ? { design } : {}),
    ...(lastRun !== undefined ? { lastRun } : {}),
  };
}

/**
 * Deterministically validates and ingests a staged agent `proposal.json` from either
 * `options.stagingDir` (disposable workspace outside projectDir) or `work/v2-runs/<runId>/`:
 * - Validates checks and changes item-by-item (including `design` against profiled CSV/TSVs and
 *   causal rival rules 1-9), committing all valid items and reporting rejected items rather than
 *   throwing away valid work unless zero valid items survive alongside errors.
 * - Executes each proposed data check in an isolated staging workspace BEFORE committing it to
 *   `checks/<id>/`, `claims.json`, or `project.json`. If a data check fails execution
 *   (`verdict === "failed"`), local-source checks are committed with ZERO evidence links attached,
 *   while staged-fetched checks are dropped without promoting their fetched source.
 * - Verifies cited PDF passages via `pdfinfo`/`pdftotext`: rejects unverified passages on fetched
 *   PDFs outright (never promoting the fetched PDF), and downgrades unverified local user PDF
 *   passages to `"inconclusive"` with `" (unverified passage)"`.
 * - Promotes staged fetched sources (`options.stagedFetchedSources`) into `sources/fetched/` and
 *   `project.fetchedSources[]` ONLY when used by a surviving non-failed data check or verified passage.
 * - Persists optional top-level `overviewSummary`, `suggestedQuestions`, and `answerSummary`.
 * - Records every proposed claim edit strictly as a pending TrackedChange via `proposeChange`
 *   without ever mutating accepted `project.claims`.
 */
export async function ingestAgentProposal(
  projectDir: string,
  runId: string,
  author: AuthorStamp,
  options: IngestAgentProposalOptions = {},
): Promise<IngestAgentProposalResult> {
  const safeRunId = assertValidId(runId, "runId");
  if (
    options.maxCheckExecutions !== undefined &&
    (!Number.isInteger(options.maxCheckExecutions) || options.maxCheckExecutions < 0)
  ) {
    throw new Error(`maxCheckExecutions must be a non-negative integer (got ${String(options.maxCheckExecutions)})`);
  }

  let stagingDir: string;
  if (options.stagingDir !== undefined) {
    const realStaging = await realpath(options.stagingDir);
    const st = await stat(realStaging);
    if (!st.isDirectory()) {
      throw new Error(`Invalid stagingDir "${options.stagingDir}": not a directory`);
    }
    stagingDir = realStaging;
  } else {
    stagingDir = await resolveSafeProjectPath(projectDir, `${WORK_RUNS_REL_DIR}/${safeRunId}`, "stagingDir");
  }

  const stagedFetchedSources = options.stagedFetchedSources;
  let ownedImmutableSourcesRoot: string | undefined;
  const sourcesRootDir =
    stagedFetchedSources !== undefined && stagedFetchedSources.size > 0
      ? (ownedImmutableSourcesRoot = await buildImmutableSourcesRoot(projectDir, stagedFetchedSources))
      : (options.sourcesRootDir ?? projectDir);

  try {
  let proposalPath: string;
  try {
    proposalPath = await resolveNonSymlinkFileInside(stagingDir, PROPOSAL_FILE, PROPOSAL_FILE);
  } catch (err) {
    if (isErrnoWithCode(err, "ENOENT")) {
      throw new Error(`Agent run "${safeRunId}" did not produce ${PROPOSAL_FILE}`);
    }
    throw err;
  }

  const rawText = await readFile(proposalPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `Agent run "${safeRunId}" wrote invalid JSON in ${PROPOSAL_FILE}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const rawChecksCount = isPlainObject(parsed) && Array.isArray(parsed.checks) ? parsed.checks.length : 0;

  const projectBefore = await readProject(projectDir);
  const beforeHashes = await readOnDiskCheckHashes(projectDir, projectBefore);
  const before = evaluateProject(projectBefore, beforeHashes);

  const {
    validChecks,
    validChanges,
    itemErrors,
    overviewSummary,
    suggestedQuestions,
    answerSummary,
  } = await validateProposalDocument(
    sourcesRootDir,
    stagingDir,
    projectBefore,
    parsed,
    {
      ...(options.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
      ...(options.allowedExistingClaimIds !== undefined
        ? { allowedExistingClaimIds: options.allowedExistingClaimIds }
        : {}),
      ...(options.allowPublishedValueDataChecks !== undefined
        ? { allowPublishedValueDataChecks: options.allowPublishedValueDataChecks }
        : {}),
      ...(stagedFetchedSources !== undefined ? { stagedFetchedSources } : {}),
      checkFreshness: before.checkFreshness,
    },
  );
  const rejectedItems: ProposalItemError[] = [...itemErrors];
  const resolveExpectedTargetQuestionText = (proj: DraftProject): string => {
    if (options.questionId !== undefined) {
      const q = getNormalizedProjectQuestions(proj).find((item) => item.id === options.questionId);
      if (q !== undefined) return q.text.trim();
    }
    return proj.question.trim();
  };
  const questionMatchesBefore =
    options.expectedQuestion === undefined ||
    resolveExpectedTargetQuestionText(projectBefore) === options.expectedQuestion.trim();
  const hasEarlyMetaUpdates =
    overviewSummary !== undefined ||
    (suggestedQuestions !== undefined && suggestedQuestions.length > 0) ||
    (answerSummary !== undefined && questionMatchesBefore && (rawChecksCount === 0 || validChecks.length > 0));

  if (validChecks.length === 0 && validChanges.length === 0 && !hasEarlyMetaUpdates && rejectedItems.length > 0) {
    throw new Error(rejectedItems.map((item) => `${item.itemRef}: ${item.error}`).join("; "));
  }

  const fetchedMetaByLowerRelPath = new Map<string, FetchedSourceRecord>();
  for (const existingRec of projectBefore.fetchedSources ?? []) {
    fetchedMetaByLowerRelPath.set(existingRec.relPath.toLowerCase(), existingRec);
  }
  if (stagedFetchedSources !== undefined) {
    for (const [relPath, entry] of stagedFetchedSources) {
      fetchedMetaByLowerRelPath.set(relPath.toLowerCase(), entry.record);
    }
  }

  const collectFetchedAccessions = (inputs: readonly string[]): { isFetched: boolean; accessions: string[] } => {
    let isFetched = false;
    const accessions: string[] = [];
    const seen = new Set<string>();
    for (const input of inputs) {
      const rec = fetchedMetaByLowerRelPath.get(input.toLowerCase());
      if (rec !== undefined || isFetchedSourcePath(input)) {
        isFetched = true;
      }
      if (rec?.extractedAccessions !== undefined) {
        for (const acc of rec.extractedAccessions) {
          const trimmed = acc.trim();
          // Publication DOIs must never pollute dataset/cohort provenance.
          if (trimmed.length > 0 && !/^10\.\d{4,9}\//.test(trimmed) && !seen.has(trimmed)) {
            seen.add(trimmed);
            accessions.push(trimmed);
          }
        }
      }
    }
    return { isFetched, accessions };
  };

  const now = options.nowIso ?? new Date().toISOString();
  const agentStamp: AuthorStamp = {
    actor: "agent",
    ...(author.agentProgram !== undefined ? { agentProgram: author.agentProgram } : {}),
    ...(author.model !== undefined ? { model: author.model } : {}),
  };

  // Prepare surviving checks and tracked changes per-item before executing anything.
  const preparedDataSpecs: Array<{
    spec: ValidatedDataCheckSpec;
    check: Check;
    script: string;
    params: Record<string, unknown>;
  }> = [];
  const preparedPassageSpecs: Array<{
    spec: ValidatedPassageCheckSpec;
    check: Check;
    verified: boolean;
  }> = [];

  type PreparedPassageOutcome =
    | { ok: true; check: Check; verified: boolean }
    | { ok: false; aborted: CheckAbortedError }
    | { ok: false; error: unknown };

  const passageSpecs = validChecks.filter((spec): spec is ValidatedPassageCheckSpec => spec.kind === "passage");
  const precomputedPassages = new Map<string, PreparedPassageOutcome>();
  if (passageSpecs.length > 0) {
    const passageSettled = await runWithConcurrency(
      passageSpecs,
      4,
      async (spec): Promise<[string, PreparedPassageOutcome]> => {
        try {
          if (options.signal?.aborted) {
            throw new CheckAbortedError("Passage verification aborted");
          }
          const inputHashPairs = await Promise.all(
            spec.declaredInputs.map(async (input) => [input, await hashSourceFile(sourcesRootDir, input)] as const),
          );
          const sourceHash =
            inputHashPairs.find(([input]) => input === spec.passage.sourceFile)?.[1] ??
            (await hashSourceFile(sourcesRootDir, spec.passage.sourceFile));
          const allInputHashes = Array.from(new Set([sourceHash, ...inputHashPairs.map(([, h]) => h)])).sort();

          const fetchedInfo = collectFetchedAccessions([spec.passage.sourceFile, ...spec.declaredInputs]);
          const isFetchedPassage =
            isFetchedSourcePath(spec.passage.sourceFile) ||
            fetchedMetaByLowerRelPath.has(spec.passage.sourceFile.toLowerCase());

          let verdict = spec.verdict;
          let summary = spec.summary;
          let verified = true;
          const sourceFullPath = await verifySourceRegularFile(
            sourcesRootDir,
            spec.passage.sourceFile,
            `passage("${spec.id}").sourceFile`,
          );
          const isPdfPassage = spec.passage.sourceFile.toLowerCase().endsWith(".pdf");
          const verification = isPdfPassage
            ? await verifyPdfPassage(sourceFullPath, spec.passage.page, spec.passage.quote, {
                ...(options.pdfToolsFolder !== undefined ? { pdfToolsFolder: options.pdfToolsFolder } : {}),
                ...(options.signal !== undefined ? { signal: options.signal } : {}),
                ...(spec.passage.figureOrTable !== undefined ? { figureOrTable: spec.passage.figureOrTable } : {}),
              })
            : await verifyTextPassage(sourceFullPath, spec.passage.quote, {
                ...(spec.passage.figureOrTable !== undefined ? { figureOrTable: spec.passage.figureOrTable } : {}),
              });
          let inconclusiveReason: string | undefined;
          if (!verification.verified) {
            if (verification.inconclusive === true && verification.negationDetected !== true) {
              verified = false;
              verdict = "inconclusive";
              const ambiguityNote = truncateInconclusiveReason(verification.reason ?? "ambiguous negation context");
              inconclusiveReason = ambiguityNote;
              if (!summary.includes(ambiguityNote)) {
                summary = `${summary} (inconclusive: ${ambiguityNote})`;
              }
            } else {
              if (isFetchedPassage) {
                throw new Error(
                  `Unverified passage in ${isPdfPassage ? "fetched PDF" : "fetched source"} "${spec.passage.sourceFile}" (page ${spec.passage.page}): ${verification.reason ?? "quote not found"}`,
                );
              }
              verified = false;
              verdict = "inconclusive";
              inconclusiveReason = truncateInconclusiveReason(verification.reason ?? "quote not found on cited page");
              if (!summary.endsWith(" (unverified passage)")) {
                summary = `${summary} (unverified passage)`;
              }
            }
          }

          // Never trust agent-supplied cohortIds on fetched checks; use backend-extracted dataset accessions only.
          const resolvedCohortIds = fetchedInfo.isFetched
            ? [...fetchedInfo.accessions]
            : Array.from(new Set(spec.cohortIds.map((c) => c.trim()).filter(Boolean)));

          const dataUnit: DataUnit = {
            ...(spec.unitKind !== undefined ? { unitKind: spec.unitKind } : {}),
            ...(spec.studyId !== undefined ? { studyId: spec.studyId } : {}),
            unitIds: [],
            inputHashes: allInputHashes,
            derivedFromHashes: Array.from(new Set(spec.derivedFromHashes.map((h) => h.trim()).filter(Boolean))),
            cohortIds: resolvedCohortIds,
            rowFingerprintCounts: {},
          };

          const surroundingContext =
            verification.surroundingContext !== undefined && verification.surroundingContext.trim().length > 0
              ? verification.surroundingContext.trim()
              : undefined;

          const check: Check = {
            id: spec.id,
            kind: "passage",
            title: spec.title,
            role: spec.role,
            verdict,
            summary,
            ...(spec.refutesClaimOnFailure !== undefined ? { refutesClaimOnFailure: spec.refutesClaimOnFailure } : {}),
            ...(spec.supersedesCheckId !== undefined ? { supersedesCheckId: spec.supersedesCheckId } : {}),
            ...(spec.supersedesMeta !== undefined ? { supersedesMeta: spec.supersedesMeta } : {}),
            dataUnit,
            declaredInputs: [...spec.declaredInputs],
            ...(fetchedInfo.isFetched ? { origin: "fetched" as const } : {}),
            passage: {
              sourceFile: spec.passage.sourceFile,
              sourceHash,
              page: spec.passage.page,
              ...(spec.passage.figureOrTable !== undefined ? { figureOrTable: spec.passage.figureOrTable } : {}),
              quote: spec.passage.quote,
              ...(surroundingContext !== undefined ? { surroundingContext } : {}),
              ...(verdict === "inconclusive" && inconclusiveReason !== undefined ? { inconclusiveReason } : {}),
            },
            authoredBy: agentStamp,
            createdAt: now,
          };
          return [spec.id, { ok: true, check, verified }];
        } catch (err) {
          if (err instanceof CheckAbortedError) {
            return [spec.id, { ok: false, aborted: err }];
          }
          return [spec.id, { ok: false, error: err }];
        }
      },
    );
    for (const settled of passageSettled) {
      if (settled.status === "fulfilled") {
        const [id, outcome] = settled.value;
        precomputedPassages.set(id, outcome);
      }
    }
  }

  let dryRunProject = projectBefore;
  const droppedDryCheckIds = new Set<string>();
  for (const spec of validChecks) {
    try {
      if (spec.kind === "data") {
        // Reject symlinked `checks/` ancestors or pre-existing `checks/<id>` entries (including symlinks
        // or leftover directories missing check.json) before executing or staging the check.
        const projectReal = await realpath(projectDir);
        const checksDirFull = path.resolve(projectReal, CHECKS_DIR);
        const checksDirStat = await lstat(checksDirFull).catch((err: unknown) => {
          if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
          throw err;
        });
        if (checksDirStat !== undefined && (checksDirStat.isSymbolicLink() || !checksDirStat.isDirectory())) {
          throw new Error(`Cannot publish check "${spec.id}": "${CHECKS_DIR}" must be a regular directory`);
        }
        const candidateCheckDir = path.resolve(checksDirFull, spec.id);
        if (path.dirname(candidateCheckDir) !== checksDirFull) {
          throw new Error(`Cannot publish check "${spec.id}": check directory escapes "${CHECKS_DIR}"`);
        }
        const existingCheckEntry = await lstat(candidateCheckDir).catch((err: unknown) => {
          if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
          throw err;
        });
        if (existingCheckEntry !== undefined) {
          throw new Error(
            `Cannot publish check "${spec.id}": destination "${CHECKS_DIR}/${spec.id}" already exists on disk`,
          );
        }
        const fetchedPdfInput = findFetchedPdfInput(spec.declaredInputs, projectBefore, stagedFetchedSources);
        if (fetchedPdfInput !== undefined && !options.allowPublishedValueDataChecks) {
          throw new Error(
            `Data check "${spec.id}" cannot declare fetched PDF "${fetchedPdfInput}" unless published-value comparison is explicitly requested; cite the paper with a separate verified passage check.`,
          );
        }
        const fetchedInfo = collectFetchedAccessions(spec.declaredInputs);
        // Never trust agent-supplied cohortIds on fetched checks; use backend-extracted dataset accessions only.
        const resolvedCohortIds = fetchedInfo.isFetched
          ? [...fetchedInfo.accessions]
          : Array.from(new Set(spec.cohortIds.map((c) => c.trim()).filter(Boolean)));
        const [scriptText, dataUnit] = await Promise.all([
          readFile(spec.scriptFullPath, "utf8"),
          buildDataUnitForInputs(sourcesRootDir, spec.declaredInputs, {
            ...(spec.unitColumn !== undefined ? { unitColumn: spec.unitColumn } : {}),
            ...(spec.unitKind !== undefined ? { unitKind: spec.unitKind } : {}),
            ...(spec.studyId !== undefined ? { studyId: spec.studyId } : {}),
            cohortIds: resolvedCohortIds,
            derivedFromHashes: spec.derivedFromHashes,
            inputFileKinds: spec.inputFileKinds,
            ...(projectBefore.sourceSamplingRecords !== undefined
              ? { sourceSamplingRecords: projectBefore.sourceSamplingRecords }
              : {}),
          }),
        ]);

        let resolvedTargetCheckRunHash: string | undefined;
        if (spec.targetCheckId !== undefined) {
          const auditTargetCheck = Object.hasOwn(projectBefore.checks, spec.targetCheckId)
            ? projectBefore.checks[spec.targetCheckId]
            : undefined;
          const auditTargetParams =
            auditTargetCheck !== undefined
              ? await readCheckParams(projectDir, spec.targetCheckId).catch(() => undefined)
              : undefined;
          const specMeasuredFileHashes = await computeDeclaredMeasuredFileHashes(
            sourcesRootDir,
            spec.declaredInputs,
            spec.inputFileKinds,
            spec.evidenceSourceKind,
            `check(${spec.id}).declaredInputs`,
          );
          const designMismatches = findTargetDesignMismatches(spec.params, auditTargetCheck, auditTargetParams, {
            isCutoffSweep:
              spec.expectedSupersededBreakItKind === "cutoff-sweep" || spec.supersedesMeta?.kind === "cutoff-sweep",
            ...(spec.expectedSupersededBreakItKind !== undefined
              ? { builtInBreakItKind: spec.expectedSupersededBreakItKind }
              : {}),
            checkMeasuredFileHashes: specMeasuredFileHashes,
          });
          if (designMismatches.length > 0) {
            throw new Error(
              `Check "${spec.id}" does not match target check "${spec.targetCheckId}" (${designMismatches.join("; ")})`,
            );
          }
          resolvedTargetCheckRunHash = computeTargetCheckRunHash(auditTargetCheck);
        }

        const check: Check = {
          id: spec.id,
          kind: "data",
          title: spec.title,
          role: spec.role,
          verdict: "inconclusive",
          summary: spec.summary ?? spec.title,
          ...(spec.refutesClaimOnFailure === false ? { refutesClaimOnFailure: false } : {}),
          ...(spec.targetCheckId !== undefined ? { targetCheckId: spec.targetCheckId } : {}),
          ...(resolvedTargetCheckRunHash !== undefined ? { targetCheckRunHash: resolvedTargetCheckRunHash } : {}),
          ...(spec.supersedesCheckId !== undefined ? { supersedesCheckId: spec.supersedesCheckId } : {}),
          ...(spec.supersedesMeta !== undefined ? { supersedesMeta: spec.supersedesMeta } : {}),
          dataUnit,
          declaredInputs: [...spec.declaredInputs],
          ...(spec.evidenceSourceKind !== undefined ? { evidenceSourceKind: spec.evidenceSourceKind } : {}),
          ...(fetchedInfo.isFetched ? { origin: "fetched" as const } : {}),
          scriptPath: `${CHECKS_DIR}/${spec.id}/script.py`,
          paramsPath: `${CHECKS_DIR}/${spec.id}/params.json`,
          outDir: `${CHECKS_DIR}/${spec.id}/out`,
          ...(spec.design !== undefined ? { design: spec.design } : {}),
          ...(spec.environment !== undefined ? { environment: spec.environment } : {}),
          authoredBy: agentStamp,
          createdAt: now,
        };

        dryRunProject = appendAgentCheck(dryRunProject, check, spec.links, now);
        preparedDataSpecs.push({ spec, check: dryRunProject.checks[spec.id]!, script: scriptText, params: spec.params });
      } else {
        const outcome = precomputedPassages.get(spec.id);
        if (outcome === undefined) {
          throw new Error(`Passage check "${spec.id}" did not produce a verification outcome`);
        }
        if (!outcome.ok) {
          if ("aborted" in outcome) {
            throw outcome.aborted;
          }
          throw outcome.error;
        }
        dryRunProject = appendAgentCheck(dryRunProject, outcome.check, spec.links, now);
        preparedPassageSpecs.push({ spec, check: dryRunProject.checks[spec.id]!, verified: outcome.verified });
      }
    } catch (err) {
      if (err instanceof CheckAbortedError) {
        throw err;
      }
      droppedDryCheckIds.add(spec.id);
      rejectedItems.push({
        itemRef: `check:${spec.id}`,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const preparedChanges: ProposedChangeEntry[] = [];
  const dryExistingChangeIds = new Set(dryRunProject.trackedChanges.map((c) => c.id));
  for (let i = 0; i < validChanges.length; i += 1) {
    const entry = validChanges[i]!;
    try {
      if (
        entry.proposedEvidence &&
        entry.proposedEvidence.some((ev) => droppedDryCheckIds.has(ev.checkId))
      ) {
        throw new Error(`Claim "${entry.claimId}" references a check that failed preparation`);
      }
      if (
        entry.proposedText !== undefined &&
        parseValueRefs(entry.proposedText).refs.some((ref) => droppedDryCheckIds.has(ref.checkId))
      ) {
        throw new Error(`Claim "${entry.claimId}" binds a live value from a check that failed preparation`);
      }
      const changeId = entry.id ?? makeUniqueChangeId(safeRunId, i, dryExistingChangeIds);
      dryRunProject = proposeChange(
        dryRunProject,
        buildProposeChangeInput(changeId, entry, agentStamp),
        "agent",
        now,
      );
      dryExistingChangeIds.add(changeId);
      preparedChanges.push(entry);
    } catch (err) {
      rejectedItems.push({
        itemRef: `change:${entry.claimId}`,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const verifiedPassageCount = preparedPassageSpecs.filter((item) => item.verified).length;
  const hasPrepMetaUpdates =
    overviewSummary !== undefined ||
    (suggestedQuestions !== undefined && suggestedQuestions.length > 0) ||
    (answerSummary !== undefined &&
      questionMatchesBefore &&
      (rawChecksCount === 0 || preparedDataSpecs.length > 0 || verifiedPassageCount > 0));

  if (
    preparedDataSpecs.length === 0 &&
    preparedPassageSpecs.length === 0 &&
    preparedChanges.length === 0 &&
    !hasPrepMetaUpdates &&
    rejectedItems.length > 0
  ) {
    throw new Error(rejectedItems.map((item) => `${item.itemRef}: ${item.error}`).join("; "));
  }

  const promotedByOriginalRelPath = new Map<string, FetchedSourceRecord>();
  const promoteUsedStagedSources = async (
    relPaths: readonly string[],
    expectedKind: "paper" | "table",
  ): Promise<FetchedSourceRecord[]> => {
    if (stagedFetchedSources === undefined || stagedFetchedSources.size === 0) return [];
    const newlyPromoted: FetchedSourceRecord[] = [];
    for (const relPath of relPaths) {
      const stagedEntry = stagedFetchedSources.get(relPath);
      if (!stagedEntry) continue;
      if (stagedEntry.record.kind !== expectedKind) continue;
      if (expectedKind === "table" && !isTabularSourceFile(relPath)) continue;
      if (promotedByOriginalRelPath.has(relPath)) continue;
      await verifyStagedSourceDigest(stagedEntry.stagedPath, stagedEntry.record.sha256, relPath);
      const promoted = await promoteFetchedSourceToProject(projectDir, stagedEntry.stagedPath, stagedEntry.record);
      promotedByOriginalRelPath.set(relPath, promoted);
      newlyPromoted.push(promoted);
    }
    return newlyPromoted;
  };

  const resolvedEnvByKey = new Map<string, V2ResolvedPythonEnv>();
  const failedEnvErrorsByKey = new Map<string, string>();
  const resolveEnvForCheck = async (envSpec?: CheckEnvironmentSpec): Promise<V2ResolvedPythonEnv | undefined> => {
    if (options.pythonCommand !== undefined || options.resolvePythonEnv === undefined) {
      return undefined;
    }
    const usesExtra = hasExtraEnvPackages(envSpec);
    const key = usesExtra
      ? JSON.stringify({
          pip: [...(envSpec?.pipPackages ?? [])].sort(),
          conda: [...(envSpec?.condaPackages ?? [])].sort(),
        })
      : "base";
    const cached = resolvedEnvByKey.get(key);
    if (cached !== undefined) return cached;
    if (usesExtra) {
      const cachedFailure = failedEnvErrorsByKey.get(key);
      if (cachedFailure !== undefined) {
        throw new Error(cachedFailure);
      }
    }
    try {
      const resolved = usesExtra
        ? await options.resolvePythonEnv(options.signal, envSpec)
        : await options.resolvePythonEnv(options.signal);
      resolvedEnvByKey.set(key, resolved);
      return resolved;
    } catch (envErr) {
      if (usesExtra && !(envErr instanceof CheckAbortedError) && !options.signal?.aborted) {
        failedEnvErrorsByKey.set(key, envErr instanceof Error ? envErr.message : String(envErr));
      }
      throw envErr;
    }
  };
  const effectiveTimeoutMs = options.timeoutMs ?? DEFAULT_AGENT_CHECK_TIMEOUT_MS;

  const addedCheckIds: string[] = [];
  const addedChangeIds: string[] = [];
  const failedCheckIds = new Set<string>();
  const unexecutedDataCheckIds = new Set<string>();
  let executedCheckCount = 0;
  let succeededDataCheckCount = 0;
  let after: EvaluatedProject | undefined;

  // Execute each proposed data check BEFORE committing it to disk/project.json so sandbox
  // failures or aborts never leave unstarted checks or partial evidence links behind.
  for (const item of preparedDataSpecs) {
    if (options.maxCheckExecutions !== undefined && executedCheckCount >= options.maxCheckExecutions) {
      unexecutedDataCheckIds.add(item.spec.id);
      rejectedItems.push({
        itemRef: `check:${item.spec.id}`,
        error: `Data check "${item.spec.id}" did not execute because maxCheckExecutions (${options.maxCheckExecutions}) was reached`,
      });
      continue;
    }
    if (options.sharedCheckBudget !== undefined && options.sharedCheckBudget.getRemaining() === 0) {
      unexecutedDataCheckIds.add(item.spec.id);
      rejectedItems.push({
        itemRef: `check:${item.spec.id}`,
        error: `Data check "${item.spec.id}" did not execute because the shared run check execution budget was reached`,
      });
      continue;
    }
    if (options.signal?.aborted || (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs)) {
      throw new CheckAbortedError("Agent proposal ingestion aborted before next data check", {
        executedCheckCount,
        addedCheckIds: [...addedCheckIds],
      });
    }

    let checkEnv: V2ResolvedPythonEnv | undefined;
    try {
      checkEnv = await resolveEnvForCheck(item.spec.environment);
    } catch (envErr) {
      if (envErr instanceof CheckAbortedError || options.signal?.aborted) {
        throw new CheckAbortedError(
          envErr instanceof Error ? envErr.message : "Environment setup aborted",
          { executedCheckCount, addedCheckIds: [...addedCheckIds] },
        );
      }
      if (!hasExtraEnvPackages(item.spec.environment)) {
        // Base scientific environment failure must fail loudly (never silently fall back).
        throw envErr;
      }
      // On-demand extra package installation failure isolates to this check so sibling checks survive.
      failedCheckIds.add(item.spec.id);
      unexecutedDataCheckIds.add(item.spec.id);
      rejectedItems.push({
        itemRef: `check:${item.spec.id}`,
        error: `Failed to install requested check environment: ${envErr instanceof Error ? envErr.message : String(envErr)}`,
      });
      continue;
    }
    if (options.signal?.aborted || (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs)) {
      throw new CheckAbortedError("Agent proposal ingestion aborted before next data check", {
        executedCheckCount,
        addedCheckIds: [...addedCheckIds],
      });
    }
    if (options.sharedCheckBudget !== undefined && !options.sharedCheckBudget.tryReserve()) {
      unexecutedDataCheckIds.add(item.spec.id);
      rejectedItems.push({
        itemRef: `check:${item.spec.id}`,
        error: `Data check "${item.spec.id}" did not execute because the shared run check execution budget was reached`,
      });
      continue;
    }
    const effectivePythonCommand = options.pythonCommand ?? checkEnv?.pythonPath;

    const execOptions: RunSandboxedDataCheckOptions = {
      ...(effectivePythonCommand !== undefined ? { pythonCommand: effectivePythonCommand } : {}),
      timeoutMs: effectiveTimeoutMs,
      ...(options.sandboxMode !== undefined ? { sandboxMode: options.sandboxMode } : {}),
      ...(options.pythonsFolder !== undefined ? { pythonsFolder: options.pythonsFolder } : {}),
      ...(options.uvPath !== undefined ? { uvPath: options.uvPath } : {}),
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      ...(options.bwrapPath !== undefined ? { bwrapPath: options.bwrapPath } : {}),
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
      ...(options.requireFigure !== undefined ? { requireFigure: options.requireFigure } : {}),
      ...(checkEnv?.envLockHash !== undefined ? { envLockHash: checkEnv.envLockHash } : {}),
      ...(checkEnv?.mplCacheDir !== undefined ? { mplCacheDir: checkEnv.mplCacheDir } : {}),
      ...(checkEnv?.resolvedPackages !== undefined ? { resolvedPackages: checkEnv.resolvedPackages } : {}),
      ...(checkEnv?.resolvedLockPath !== undefined ? { resolvedLockPath: checkEnv.resolvedLockPath } : {}),
      ...(checkEnv?.condaEnvPath !== undefined ? { condaEnvPath: checkEnv.condaEnvPath } : {}),
    };

    let execResult;
    try {
      execResult = await executeSandboxedStagedDataCheck(
        sourcesRootDir,
        item.check,
        { script: item.script, params: item.params },
        execOptions,
      );
    } catch (err) {
      if (err instanceof CheckAbortedError) {
        throw new CheckAbortedError(err.message, {
          executedCheckCount,
          addedCheckIds: [...addedCheckIds],
        });
      }
      throw err;
    }

    const isFailed = execResult.updatedCheck.verdict === "failed";
    // MF #7a: When an agent check supersedes a break-it check of a known deterministic kind,
    // verify the executed script's actual result.details.break_it_kind matches that exact kind
    // before committing or stamping supersedesMeta.kind.
    let verifiedSupersededBreakItKind: V2DeterministicBreakItKind | undefined;
    if (item.spec.expectedSupersededBreakItKind !== undefined) {
      const actualBreakItKind =
        typeof execResult.updatedCheck.result?.details?.break_it_kind === "string"
          ? execResult.updatedCheck.result.details.break_it_kind.trim()
          : undefined;
      if (isFailed || actualBreakItKind !== item.spec.expectedSupersededBreakItKind) {
        failedCheckIds.add(item.spec.id);
        rejectedItems.push({
          itemRef: `check:${item.spec.id}`,
          error: `Check "${item.spec.id}" supersedes "${item.spec.supersedesCheckId}" (break-it kind "${item.spec.expectedSupersededBreakItKind}"), but executed result.details.break_it_kind was ${actualBreakItKind !== undefined ? `"${actualBreakItKind}"` : "missing"}`,
        });
        executedCheckCount += 1;
        continue;
      }
      verifiedSupersededBreakItKind = item.spec.expectedSupersededBreakItKind;
    }

    const usesStagedFetched =
      stagedFetchedSources !== undefined && item.spec.declaredInputs.some((inp) => stagedFetchedSources.has(inp));
    if (isFailed) {
      failedCheckIds.add(item.spec.id);
      if (usesStagedFetched) {
        // Failed checks against staged fetched tables do not promote the fetched file.
        rejectedItems.push({
          itemRef: `check:${item.spec.id}`,
          error: execResult.updatedCheck.summary || "Data check on fetched source failed execution",
        });
        executedCheckCount += 1;
        continue;
      }
    } else {
      succeededDataCheckCount += 1;
    }
    // Failed local agent data checks targeting existing claims retain their links with verdict: "failed".
    const linksToAttach = item.spec.links;
    const baseUpdatedCheck: Check =
      verifiedSupersededBreakItKind !== undefined && execResult.updatedCheck.supersedesMeta !== undefined
        ? {
            ...execResult.updatedCheck,
            supersedesMeta: {
              ...execResult.updatedCheck.supersedesMeta,
              kind: verifiedSupersededBreakItKind,
            },
          }
        : execResult.updatedCheck;
    const updatedCheckWithKinds: Check =
      baseUpdatedCheck.lastRun !== undefined &&
      baseUpdatedCheck.lastRun.inputFileKinds === undefined &&
      Object.keys(item.spec.inputFileKinds).length > 0
        ? {
            ...baseUpdatedCheck,
            lastRun: {
              ...baseUpdatedCheck.lastRun,
              inputFileKinds: { ...item.spec.inputFileKinds },
            },
          }
        : baseUpdatedCheck;

    if (!isFailed && updatedCheckWithKinds.targetCheckId !== undefined) {
      const targetBeforeCommit = Object.hasOwn(projectBefore.checks, updatedCheckWithKinds.targetCheckId)
        ? projectBefore.checks[updatedCheckWithKinds.targetCheckId]
        : undefined;
      if (
        targetBeforeCommit === undefined ||
        !sharesVerifiedMeasuredFileWithTarget(
          extractVerifiedMeasuredFileHashes(updatedCheckWithKinds),
          targetBeforeCommit,
        )
      ) {
        failedCheckIds.add(item.spec.id);
        rejectedItems.push({
          itemRef: `check:${item.spec.id}`,
          error: `Check "${item.spec.id}" did not run on any verified measured input file of targetCheckId "${updatedCheckWithKinds.targetCheckId}"`,
        });
        executedCheckCount += 1;
        continue;
      }
    }

    after = await withProjectLock(projectDir, async () => {
      if (options.signal?.aborted) {
        throw new CheckAbortedError("Agent proposal ingestion aborted before committing data check", {
          executedCheckCount,
          addedCheckIds: [...addedCheckIds],
        });
      }
      const newlyPromoted = !isFailed ? await promoteUsedStagedSources(item.spec.declaredInputs, "table") : [];
      const finalCheckToCommit = remapCheckRelPaths(updatedCheckWithKinds, promotedByOriginalRelPath);
      let latestProject = await readProject(projectDir);
      if (newlyPromoted.length > 0) {
        latestProject = updateProjectMeta(
          latestProject,
          { fetchedSources: mergeFetchedRecords(latestProject.fetchedSources, newlyPromoted) },
          now,
        );
      }
      const nextProject = appendAgentCheck(latestProject, finalCheckToCommit, linksToAttach, now);
      const committedCheck = nextProject.checks[item.spec.id]!;
      // Reject symlinked `checks/` ancestors and pre-existing `checks/<id>` entries (including symlinks
      // or leftover directories missing check.json) BEFORE writing anything, and exclusively create
      // `checks/<id>` so failure cleanup can only ever remove a directory created by this operation.
      const projectReal = await realpath(projectDir);
      const checksDirFull = path.resolve(projectReal, CHECKS_DIR);
      const checksDirStat = await lstat(checksDirFull).catch((err: unknown) => {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
        throw err;
      });
      if (checksDirStat === undefined) {
        await mkdir(checksDirFull);
      } else if (checksDirStat.isSymbolicLink() || !checksDirStat.isDirectory()) {
        throw new Error(`Cannot publish check "${item.spec.id}": "${CHECKS_DIR}" must be a regular directory`);
      }
      const checkDirFull = path.resolve(checksDirFull, item.spec.id);
      if (path.dirname(checkDirFull) !== checksDirFull) {
        throw new Error(`Cannot publish check "${item.spec.id}": check directory escapes "${CHECKS_DIR}"`);
      }
      const existingCheckDir = await lstat(checkDirFull).catch((err: unknown) => {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
        throw err;
      });
      if (existingCheckDir !== undefined) {
        throw new Error(
          `Cannot publish check "${item.spec.id}": destination "${CHECKS_DIR}/${item.spec.id}" already exists on disk`,
        );
      }
      const safeOutRel = assertSafeRelativePath(
        committedCheck.outDir ?? `${CHECKS_DIR}/${item.spec.id}/out`,
        `outDir(${item.spec.id})`,
      );
      if (safeOutRel !== `${CHECKS_DIR}/${item.spec.id}/out`) {
        throw new Error(`Cannot publish check "${item.spec.id}": unexpected outDir "${safeOutRel}"`);
      }
      const outFull = path.resolve(checkDirFull, "out");
      let createdCheckDir = false;
      let writeProjectStarted = false;
      try {
        await mkdir(checkDirFull);
        createdCheckDir = true;
        await writeCheckFiles(projectDir, committedCheck, {
          script: execResult.scriptText,
          params: item.params,
        });
        await publishStagedOutputDir(outFull, execResult.outputFiles);
        if (execResult.envFiles !== undefined && execResult.envFiles.length > 0) {
          for (const envFile of execResult.envFiles) {
            const safeEnvRel = assertSafeRelativePath(envFile.relPath, `check(${item.spec.id}).envFile`);
            await writeProjectFileNoSymlinkAtomic(
              projectDir,
              `${CHECKS_DIR}/${item.spec.id}/${safeEnvRel}`,
              envFile.bytes,
              `check(${item.spec.id}).envFile`,
            );
          }
        }
        writeProjectStarted = true;
        await writeProject(projectDir, nextProject);
      } catch (err) {
        if (createdCheckDir) {
          const keepCommittedDir =
            writeProjectStarted && (await isCheckReferencedInClaimsOnDisk(projectDir, item.spec.id));
          if (!keepCommittedDir) {
            await rm(checkDirFull, { recursive: true, force: true }).catch(() => {});
          }
        }
        throw err;
      }
      // Refresh derived DRAFT.md AFTER commit succeeds so a failed draft write never deletes committed evidence.
      return await regenerateDraftMarkdownBestEffort(projectDir, nextProject, now);
    });

    executedCheckCount += 1;
    addedCheckIds.push(item.spec.id);
  }

  // Exclude any proposed claim whose proposedEvidence or live value bindings depend on a failed or unexecuted check.
  const unsucceededCheckIds = new Set<string>([...failedCheckIds, ...unexecutedDataCheckIds, ...droppedDryCheckIds]);
  const excludedAddClaimIds = new Set<string>();
  let survivingChanges: ProposedChangeEntry[] = [];
  for (const entry of preparedChanges) {
    let blockedReason: string | undefined;
    if (entry.kind === "add-claim") {
      const badEvidence = entry.proposedEvidence?.find((ev) => unsucceededCheckIds.has(ev.checkId));
      if (badEvidence) {
        blockedReason = `Claim "${entry.claimId}" references check "${badEvidence.checkId}" which failed or did not execute`;
      }
    }
    if (blockedReason === undefined && entry.proposedText !== undefined) {
      const badRef = parseValueRefs(entry.proposedText).refs.find((ref) => unsucceededCheckIds.has(ref.checkId));
      if (badRef) {
        blockedReason = `Claim "${entry.claimId}" binds live value from check "${badRef.checkId}" which failed or did not execute`;
      }
    }
    if (blockedReason !== undefined) {
      if (entry.kind === "add-claim") {
        excludedAddClaimIds.add(entry.claimId);
      }
      rejectedItems.push({
        itemRef: `change:${entry.claimId}`,
        error: blockedReason,
      });
      continue;
    }
    survivingChanges.push(entry);
  }
  if (excludedAddClaimIds.size > 0) {
    survivingChanges = survivingChanges.filter((entry) => {
      if (
        (entry.proposedExplainsClaimId !== undefined && excludedAddClaimIds.has(entry.proposedExplainsClaimId)) ||
        (entry.proposedRefinedFrom !== undefined && excludedAddClaimIds.has(entry.proposedRefinedFrom))
      ) {
        rejectedItems.push({
          itemRef: `change:${entry.claimId}`,
          error: `Claim "${entry.claimId}" depends on an excluded add-claim whose check failed or did not execute`,
        });
        return false;
      }
      if (entry.proposedRelatedClaimIds !== undefined) {
        const filteredRelated = entry.proposedRelatedClaimIds.filter((id) => !excludedAddClaimIds.has(id));
        if (filteredRelated.length > 0) {
          entry.proposedRelatedClaimIds = filteredRelated;
        } else {
          delete entry.proposedRelatedClaimIds;
        }
      }
      return true;
    });
  }

  const filterSummaryUnsucceededRef = (text: string | undefined, itemRef: string): string | undefined => {
    if (text === undefined) return undefined;
    const badRef = parseValueRefs(text).refs.find((ref) => unsucceededCheckIds.has(ref.checkId));
    if (badRef !== undefined) {
      rejectedItems.push({
        itemRef,
        error: `${itemRef} binds live value from check "${badRef.checkId}" which failed or did not execute`,
      });
      return undefined;
    }
    return text;
  };
  const effectiveOverviewSummary = filterSummaryUnsucceededRef(overviewSummary, `${PROPOSAL_FILE}.overviewSummary`);
  const effectiveSuggestedQuestions =
    suggestedQuestions !== undefined
      ? suggestedQuestions.filter(
          (q, qi) => filterSummaryUnsucceededRef(q, `${PROPOSAL_FILE}.suggestedQuestions[${qi}]`) !== undefined,
        )
      : undefined;
  const finalSuggestedQuestions =
    effectiveSuggestedQuestions !== undefined && effectiveSuggestedQuestions.length > 0
      ? effectiveSuggestedQuestions
      : undefined;

  const succeededCheckCount = succeededDataCheckCount + verifiedPassageCount;
  // Do not persist answerSummary when suppressed for parallel workers, when checks were proposed and
  // zero verified/succeeded checks completed, or when it binds a live value from a failed/unexecuted check.
  const effectiveAnswerSummary =
    options.suppressAnswerSummary === true || (rawChecksCount > 0 && succeededCheckCount === 0)
      ? undefined
      : filterSummaryUnsucceededRef(answerSummary, `${PROPOSAL_FILE}.answerSummary`);
  let persistedAnswerSummary = questionMatchesBefore ? effectiveAnswerSummary : undefined;
  const hasEffectiveMetaUpdates =
    effectiveOverviewSummary !== undefined ||
    (finalSuggestedQuestions !== undefined && finalSuggestedQuestions.length > 0) ||
    effectiveAnswerSummary !== undefined;

  // Commit passage checks, tracked changes, promoted fetched provenance, and project summary metadata atomically.
  if (preparedPassageSpecs.length > 0 || survivingChanges.length > 0 || hasEffectiveMetaUpdates) {
    if (options.signal?.aborted) {
      throw new CheckAbortedError("Agent proposal ingestion aborted before committing passages/changes", {
        executedCheckCount,
        addedCheckIds: [...addedCheckIds],
      });
    }
    after = await withProjectLock(projectDir, async () => {
      const passageSourceFiles = preparedPassageSpecs.map((item) => item.spec.passage.sourceFile);
      const newlyPromoted = await promoteUsedStagedSources(passageSourceFiles, "paper");

      let nextProject = await readProject(projectDir);
      const questionMatches =
        options.expectedQuestion === undefined ||
        resolveExpectedTargetQuestionText(nextProject) === options.expectedQuestion.trim();
      const answerSummaryToPersist = questionMatches ? effectiveAnswerSummary : undefined;
      persistedAnswerSummary = answerSummaryToPersist;
      const hasLockedMetaUpdates =
        effectiveOverviewSummary !== undefined ||
        (finalSuggestedQuestions !== undefined && finalSuggestedQuestions.length > 0) ||
        answerSummaryToPersist !== undefined;

      if (
        newlyPromoted.length === 0 &&
        !hasLockedMetaUpdates &&
        preparedPassageSpecs.length === 0 &&
        survivingChanges.length === 0
      ) {
        return await regenerateDraftMarkdown(projectDir, nextProject, now);
      }

      const normalizedQuestions = getNormalizedProjectQuestions(nextProject);
      const targetQuestionId =
        options.questionId !== undefined && normalizedQuestions.some((q) => q.id === options.questionId)
          ? options.questionId
          : normalizedQuestions[0]?.id;
      const isNonPrimaryQuestionAnswer =
        answerSummaryToPersist !== undefined &&
        targetQuestionId !== undefined &&
        normalizedQuestions.length > 0 &&
        targetQuestionId !== normalizedQuestions[0]!.id;

      if (newlyPromoted.length > 0 || hasLockedMetaUpdates) {
        nextProject = updateProjectMeta(
          nextProject,
          {
            ...(effectiveOverviewSummary !== undefined ? { overviewSummary: effectiveOverviewSummary } : {}),
            ...(finalSuggestedQuestions !== undefined && finalSuggestedQuestions.length > 0
              ? { suggestedQuestions: finalSuggestedQuestions }
              : {}),
            ...(answerSummaryToPersist !== undefined && !isNonPrimaryQuestionAnswer
              ? { answerSummary: answerSummaryToPersist }
              : {}),
            ...(newlyPromoted.length > 0
              ? { fetchedSources: mergeFetchedRecords(nextProject.fetchedSources, newlyPromoted) }
              : {}),
          },
          now,
        );
      }
      for (const item of preparedPassageSpecs) {
        const finalPassageCheck = remapCheckRelPaths(item.check, promotedByOriginalRelPath);
        nextProject = appendAgentCheck(nextProject, finalPassageCheck, item.spec.links, now);
        addedCheckIds.push(item.spec.id);
      }
      const existingChangeIds = new Set(nextProject.trackedChanges.map((c) => c.id));
      for (let i = 0; i < survivingChanges.length; i += 1) {
        const entry = survivingChanges[i]!;
        const changeId = entry.id ?? makeUniqueChangeId(safeRunId, i, existingChangeIds);
        existingChangeIds.add(changeId);
        const input = buildProposeChangeInput(changeId, entry, agentStamp, unsucceededCheckIds);
        nextProject = proposeChange(nextProject, input, "agent", now);
        addedChangeIds.push(changeId);
      }
      if (answerSummaryToPersist !== undefined && targetQuestionId !== undefined) {
        const postHashes = await readOnDiskCheckHashes(projectDir, nextProject);
        const postEval = evaluateProject(nextProject, postHashes);
        const basis = computeQuestionAnswerBasis(postEval, targetQuestionId);
        const currentQs = getNormalizedProjectQuestions(nextProject);
        if (currentQs.some((q) => q.id === targetQuestionId)) {
          const nextQuestions = currentQs.map((q) => {
            if (q.id !== targetQuestionId) return q;
            const { answerStaleReason: _clearedStale, ...restQ } = q;
            return { ...restQ, answerSummary: answerSummaryToPersist, answerBasis: basis, updatedAt: now };
          });
          nextProject = syncPrimaryQuestionMirrors({
            ...nextProject,
            questions: nextQuestions,
            updatedAt: now,
          });
        }
      }
      await writeProject(projectDir, nextProject);
      return await regenerateDraftMarkdownBestEffort(projectDir, nextProject, now);
    });
  }

  if (after === undefined) {
    const latestProject = await readProject(projectDir);
    after = await regenerateDraftMarkdownBestEffort(projectDir, latestProject, now);
  }

  const keptFetchedFiles = Array.from(promotedByOriginalRelPath.values()).map((r) => r.relPath);
  const unverifiedPassageCheckIds = preparedPassageSpecs
    .filter((item) => !item.verified)
    .map((item) => item.spec.id);
  const diff = computeBriefingDiff(before, after);
  return {
    before,
    after,
    diff,
    addedCheckIds,
    addedChangeIds,
    executedCheckCount,
    rejectedItems,
    ...(unverifiedPassageCheckIds.length > 0 ? { unverifiedPassageCheckIds } : {}),
    ...(effectiveOverviewSummary !== undefined ? { overviewSummary: effectiveOverviewSummary } : {}),
    ...(finalSuggestedQuestions !== undefined ? { suggestedQuestions: finalSuggestedQuestions } : {}),
    ...(persistedAnswerSummary !== undefined ? { answerSummary: persistedAnswerSummary } : {}),
    ...(stagedFetchedSources !== undefined ? { keptFetchedFiles } : {}),
  };
  } finally {
    if (ownedImmutableSourcesRoot !== undefined) {
      await rm(ownedImmutableSourcesRoot, { recursive: true, force: true }).catch(() => {});
    }
  }
}

function normalizeSourceCsvParam(rawPath: unknown, fallbackSourceFile: string | undefined, label: string): {
  sourceRel: string;
  paramValue: string;
} {
  let raw: string;
  if (typeof rawPath === "string" && rawPath.trim().length > 0) {
    raw = rawPath.trim();
  } else if (fallbackSourceFile !== undefined) {
    raw = fallbackSourceFile.trim();
  } else {
    throw new Error(`${label} requires a source CSV filename`);
  }
  const stripped = raw.startsWith(`${SOURCES_DIR}/`) ? raw.slice(SOURCES_DIR.length + 1) : raw;
  const safeRel = assertSafeRelativePath(stripped, label);
  return {
    sourceRel: safeRel,
    paramValue: `${SOURCES_DIR}/${safeRel}`,
  };
}

function buildValidatedDeterministicBreakItParams(
  kind: V2DeterministicBreakItKind,
  rawParams: Record<string, unknown>,
  sourceFile?: string,
): { params: Record<string, unknown>; declaredInputs: string[]; title: string } {
  const primaryCsv = normalizeSourceCsvParam(rawParams.input_csv, sourceFile, "input_csv");
  const declaredInputs: string[] = [primaryCsv.sourceRel];
  const merged: Record<string, unknown> = { ...rawParams, input_csv: primaryCsv.paramValue };

  switch (kind) {
    case "leave-one-group-out": {
      const built = buildLeaveOneGroupOutParams(merged as unknown as LeaveOneGroupOutParams);
      return {
        params: { ...built },
        declaredInputs,
        title: `Leave-one-group-out (${built.group_column})`,
      };
    }
    case "cutoff-sweep": {
      const built = buildCutoffSweepParams(merged as unknown as CutoffSweepParams);
      return {
        params: { ...built },
        declaredInputs,
        title: `Cutoff sweep (${built.threshold_column})`,
      };
    }
    case "duplicate-rows": {
      const built = buildDuplicateRowsParams(merged as unknown as DuplicateRowsParams);
      return {
        params: { ...built },
        declaredInputs,
        title: `Duplicate rows check (${built.id_column})`,
      };
    }
    case "label-permutation": {
      const built = buildLabelPermutationParams(merged as unknown as LabelPermutationParams);
      return {
        params: { ...built },
        declaredInputs,
        title: `Label permutation (${built.n_permutations ?? 1000} perms)`,
      };
    }
    case "negative-control": {
      if (merged.control_csv !== undefined) {
        const controlCsv = normalizeSourceCsvParam(merged.control_csv, undefined, "control_csv");
        merged.control_csv = controlCsv.paramValue;
        if (!declaredInputs.includes(controlCsv.sourceRel)) {
          declaredInputs.push(controlCsv.sourceRel);
        }
      }
      if (merged.max_control_abs !== undefined) {
        if (typeof merged.max_control_abs !== "number" || !Number.isFinite(merged.max_control_abs) || merged.max_control_abs < 0) {
          throw new Error('Break-It parameter "max_control_abs" must be a finite number >= 0.');
        }
        if (merged.max_control_abs_effect !== undefined && merged.max_control_abs_effect !== merged.max_control_abs) {
          throw new Error(
            'Break-It parameters "max_control_abs_effect" and "max_control_abs" cannot specify conflicting values.',
          );
        }
        merged.max_control_abs_effect = merged.max_control_abs;
        delete merged.max_control_abs;
      }
      const built = buildNegativeControlParams(merged as unknown as NegativeControlParams);
      return {
        params: { ...built },
        declaredInputs,
        title: `Negative control (${built.control_label})`,
      };
    }
    case "subgroup-reversal": {
      const built = buildSubgroupReversalParams(merged as unknown as SubgroupReversalParams);
      return {
        params: { ...built },
        declaredInputs,
        title: `Subgroup reversal (${built.stratum_column})`,
      };
    }
  }
}

const PRESERVED_DETERMINISTIC_BREAK_IT_KEYS_BY_KIND: Readonly<
  Record<V2DeterministicBreakItKind, readonly string[]>
> = {
  "leave-one-group-out": [
    "expected_sign",
    "ci_method",
    "n_bootstrap",
    "pair_column",
    "seed",
    "min_survival_fraction",
    "delimiter",
    "table_delimiter",
    "table_skip_lines",
    "table_has_r_row_names",
    "table_headers",
  ],
  "cutoff-sweep": [
    "expected_sign",
    "subgroup_column",
    "omit_group_column",
    "alpha",
    "min_survival_fraction",
    "low_operator",
    "delimiter",
    "table_delimiter",
    "table_skip_lines",
    "table_has_r_row_names",
    "table_headers",
  ],
  "duplicate-rows": [
    "max_duplicate_fraction",
    "visit_column",
    "condition_column",
    "delimiter",
    "table_delimiter",
    "table_skip_lines",
    "table_has_r_row_names",
    "table_headers",
  ],
  "label-permutation": [
    "alpha",
    "n_permutations",
    "seed",
    "block_column",
    "claim_assertion",
    "estimand",
    "delimiter",
    "table_delimiter",
    "table_skip_lines",
    "table_has_r_row_names",
    "table_headers",
  ],
  "negative-control": [
    "max_control_ratio",
    "max_control_abs_effect",
    "min_active_abs_effect",
    "min_practical_floor",
    "alpha",
    "control_csv",
    "control_delimiter",
    "control_baseline_label",
    "delimiter",
    "table_delimiter",
    "table_skip_lines",
    "table_has_r_row_names",
    "table_headers",
  ],
  "subgroup-reversal": [
    "reversal_verdict",
    "min_opposing_fraction",
    "delimiter",
    "table_delimiter",
    "table_skip_lines",
    "table_has_r_row_names",
    "table_headers",
  ],
};

const DESIGN_GOVERNED_WHEN_CHANGED_KEYS = new Set([
  "delimiter",
  "table_delimiter",
  "table_skip_lines",
  "table_has_r_row_names",
  "table_headers",
  "visit_column",
  "block_column",
  "claim_assertion",
  "estimand",
  "unit_column",
  "factor_columns",
]);

function readNonEmptyTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Returns the slot discriminator distinguishing sibling deterministic stress tests of the same
 * `(kind, targetCheckId)` (e.g. `group_column`, `stratum_column`, or `control_label`).
 */
export function getDeterministicBreakItSlotDiscriminator(
  kind: V2DeterministicBreakItKind,
  params?: Readonly<Record<string, unknown>>,
): string | undefined {
  if (params === undefined) return undefined;
  switch (kind) {
    case "leave-one-group-out":
      return readNonEmptyTrimmedString(params.group_column);
    case "subgroup-reversal":
      return readNonEmptyTrimmedString(params.stratum_column);
    case "negative-control":
      return readNonEmptyTrimmedString(params.control_label);
    default:
      return undefined;
  }
}

/**
 * Extracts the slot discriminator of an existing deterministic Break-It check from its saved
 * params, result details, or canonical title.
 */
export function extractCheckSlotDiscriminator(
  check: Check,
  kind: V2DeterministicBreakItKind,
  checkParams?: Readonly<Record<string, unknown>>,
): string | undefined {
  const fromParams = getDeterministicBreakItSlotDiscriminator(kind, checkParams);
  if (fromParams !== undefined) return fromParams;
  const fromDetails = getDeterministicBreakItSlotDiscriminator(kind, check.result?.details);
  if (fromDetails !== undefined) return fromDetails;
  switch (kind) {
    case "leave-one-group-out": {
      const m = /^Leave-one-group-out \((.+)\)$/.exec(check.title);
      return m ? readNonEmptyTrimmedString(m[1]) : undefined;
    }
    case "subgroup-reversal": {
      const m = /^Subgroup reversal \((.+)\)$/.exec(check.title);
      return m ? readNonEmptyTrimmedString(m[1]) : undefined;
    }
    case "negative-control": {
      const m = /^Negative control \((.+)\)$/.exec(check.title);
      return m ? readNonEmptyTrimmedString(m[1]) : undefined;
    }
    default:
      return undefined;
  }
}

function detectKnownBreakItKind(check: Check): V2DeterministicBreakItKind | undefined {
  if (check.builtInBreakItKind !== undefined && VALID_DETERMINISTIC_BREAK_IT_KINDS.has(check.builtInBreakItKind)) {
    return check.builtInBreakItKind as V2DeterministicBreakItKind;
  }
  if (check.supersedesMeta?.kind !== undefined && VALID_DETERMINISTIC_BREAK_IT_KINDS.has(check.supersedesMeta.kind)) {
    return check.supersedesMeta.kind as V2DeterministicBreakItKind;
  }
  if (
    typeof check.result?.details?.break_it_kind === "string" &&
    VALID_DETERMINISTIC_BREAK_IT_KINDS.has(check.result.details.break_it_kind)
  ) {
    return check.result.details.break_it_kind as V2DeterministicBreakItKind;
  }
  if (check.lastRun?.scriptHash !== undefined) {
    for (const k of VALID_DETERMINISTIC_BREAK_IT_KINDS) {
      if (check.lastRun.scriptHash === sha256Text(createBreakItScript(k as V2DeterministicBreakItKind))) {
        return k as V2DeterministicBreakItKind;
      }
    }
  }
  for (const k of VALID_DETERMINISTIC_BREAK_IT_KINDS) {
    if (check.id.startsWith(`breakit-${k}-`)) {
      return k as V2DeterministicBreakItKind;
    }
  }
  return undefined;
}

/**
 * Shared helper preserving scientist-configured deterministic Break-It settings across Rerun,
 * automatic post-run stress tests, and Full Auto replacements. Never copies `refutes_claim_on_failure`
 * (handled strictly via scientist-only `Check.refutesClaimOnFailure`).
 */
export function mergePreservedDeterministicBreakItParams(
  kind: V2DeterministicBreakItKind,
  oldParams: Readonly<Record<string, unknown>> | undefined,
  plannedParams: Readonly<Record<string, unknown>>,
  targetDesignChanged = false,
  profile?: CsvProfile,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...plannedParams };
  if (kind === "negative-control") {
    if (merged.max_control_abs_effect === undefined && merged.max_control_abs !== undefined) {
      merged.max_control_abs_effect = merged.max_control_abs;
    }
    delete merged.max_control_abs;
  }
  delete merged.refutes_claim_on_failure;

  if (oldParams === undefined) {
    return merged;
  }

  const normalizedOld: Record<string, unknown> = { ...oldParams };
  delete normalizedOld.refutes_claim_on_failure;
  if (kind === "negative-control") {
    if (normalizedOld.max_control_abs_effect === undefined && normalizedOld.max_control_abs !== undefined) {
      normalizedOld.max_control_abs_effect = normalizedOld.max_control_abs;
    }
    delete normalizedOld.max_control_abs;
  }

  const allowedKeys = PRESERVED_DETERMINISTIC_BREAK_IT_KEYS_BY_KIND[kind] ?? [];
  for (const key of allowedKeys) {
    if (normalizedOld[key] === undefined) continue;
    // low_operator is strictly validated against targetCheck.design.low_operator; keep planned when present.
    if (key === "low_operator" && merged.low_operator !== undefined) continue;
    // Design-governed fields derived from the current targetCheck.design or refreshed profile must never be overwritten by stale oldParams.
    if (
      (DESIGN_GOVERNED_WHEN_CHANGED_KEYS.has(key) && (targetDesignChanged || merged[key] !== undefined)) ||
      (key === "delimiter" && merged.table_delimiter !== undefined)
    ) {
      continue;
    }
    merged[key] = normalizedOld[key];
  }

  // MF #6: Preserve scientist-configured grouping/stratum column (e.g. Quick Confound on "batch"
  // when design.group_columns only declared "site") as long as it still exists in the source table.
  if (kind === "leave-one-group-out" || kind === "subgroup-reversal") {
    const groupColKey = kind === "leave-one-group-out" ? "group_column" : "stratum_column";
    const oldGroupCol = readNonEmptyTrimmedString(normalizedOld[groupColKey]);
    if (oldGroupCol !== undefined) {
      if (profile !== undefined && !profile.columns.some((c) => c.name === oldGroupCol)) {
        throw new DeterministicBreakItConflictError(
          "target-design-mismatch",
          `Cannot rerun "${kind}" check: previously configured ${groupColKey} "${oldGroupCol}" no longer exists in "${profile.fileName}" (available: ${profile.columns.map((c) => c.name).join(", ")}).`,
        );
      }
      merged[groupColKey] = oldGroupCol;
    }
  }

  if (
    kind === "cutoff-sweep" &&
    typeof normalizedOld.baseline_cutoff === "number" &&
    Number.isFinite(normalizedOld.baseline_cutoff) &&
    Array.isArray(normalizedOld.cutoffs) &&
    typeof merged.baseline_cutoff === "number" &&
    Number.isFinite(merged.baseline_cutoff)
  ) {
    const oldBase = normalizedOld.baseline_cutoff;
    const newBase = merged.baseline_cutoff;
    const oldCutoffs = normalizedOld.cutoffs.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    if (oldCutoffs.length > 0) {
      // If baseline_cutoff did NOT change, keep the scientist's exact cutoff grid untouched.
      if (Math.abs(newBase - oldBase) <= 1e-9) {
        merged.cutoffs = [...oldCutoffs];
      } else {
        // Only replan or shift cutoffs when baseline_cutoff actually changed.
        const thresholdColName = typeof merged.threshold_column === "string" ? merged.threshold_column : undefined;
        const thresholdCol =
          profile !== undefined && thresholdColName !== undefined
            ? profile.columns.find((c) => c.name === thresholdColName)
            : undefined;
        const defaultOldCutoffs = thresholdCol?.quantiles
          ? Array.from(
              new Set(
                [
                  thresholdCol.quantiles.q20,
                  thresholdCol.quantiles.q35,
                  thresholdCol.quantiles.q50,
                  thresholdCol.quantiles.q65,
                  thresholdCol.quantiles.q80,
                  oldBase,
                ].filter((v) => Number.isFinite(v)),
              ),
            ).sort((a, b) => a - b)
          : undefined;
        const sortedOld = Array.from(new Set(oldCutoffs)).sort((a, b) => a - b);
        const matchesDefaultQuantiles =
          defaultOldCutoffs !== undefined &&
          defaultOldCutoffs.length === sortedOld.length &&
          defaultOldCutoffs.every((v, idx) => Math.abs(v - sortedOld[idx]!) <= 1e-9);
        if (!matchesDefaultQuantiles) {
          const shifted = Array.from(
            new Set(sortedOld.map((v) => Number((newBase + (v - oldBase)).toPrecision(12)))),
          ).sort((a, b) => a - b);
          if (!shifted.some((v) => Math.abs(v - newBase) <= 1e-9)) {
            shifted.push(newBase);
            shifted.sort((a, b) => a - b);
          }
          merged.cutoffs = shifted;
        }
      }
    }
  }

  return merged;
}

function deterministicCheckMatchesKind(check: Check, kind: V2DeterministicBreakItKind): boolean {
  if (check.builtInBreakItKind === kind) return true;
  if (check.supersedesMeta?.kind === kind) return true;
  if (check.result?.details?.break_it_kind === kind) return true;
  if (check.lastRun?.scriptHash === sha256Text(createBreakItScript(kind))) return true;
  return check.id.startsWith(`breakit-${kind}-`);
}

function findMatchingSupersedableCheckId(
  project: DraftProject,
  claim: Claim,
  checkFreshness: Readonly<Record<string, CheckFreshness>>,
  params: {
    role: CheckRole;
    kind: V2DeterministicBreakItKind;
    targetCheckId?: string;
    explicitSupersedesCheckId?: string;
    slotDiscriminator?: string;
    paramsByCheckId?: ReadonlyMap<string, Readonly<Record<string, unknown>>>;
  },
): string | undefined {
  const alreadySuperseded = computeSupersededCheckIdsForClaim(claim, project.checks, checkFreshness);
  const matchesSupersedeTarget = (checkId: string, enforceSlot: boolean): boolean => {
    const link = claim.evidence.find((e) => e.checkId === checkId);
    if (!link || link.role !== params.role) return false;
    const older = Object.hasOwn(project.checks, checkId) ? project.checks[checkId] : undefined;
    if (!older || older.kind !== "data") return false;
    if ((older.targetCheckId ?? undefined) !== (params.targetCheckId ?? undefined)) return false;
    if (!deterministicCheckMatchesKind(older, params.kind)) return false;
    const freshness = Object.hasOwn(checkFreshness, older.id) ? checkFreshness[older.id] : undefined;
    const isStale = freshness ? freshness.isStale : older.verdict === "stale";
    const isFailed = older.verdict === "failed";
    const isSourceRemoved = older.sourceRemovedFiles !== undefined && older.sourceRemovedFiles.length > 0;
    if (!isFailed && !isStale && !isSourceRemoved) return false;
    if (enforceSlot && params.slotDiscriminator !== undefined) {
      const olderSlot = extractCheckSlotDiscriminator(older, params.kind, params.paramsByCheckId?.get(older.id));
      if (olderSlot !== params.slotDiscriminator) return false;
    }
    return true;
  };
  const isEligibleOlder = (checkId: string): boolean =>
    !alreadySuperseded.has(checkId) && matchesSupersedeTarget(checkId, true);

  if (params.explicitSupersedesCheckId !== undefined) {
    if (!matchesSupersedeTarget(params.explicitSupersedesCheckId, false)) {
      return undefined;
    }
    // Traverse forward across ALL failed/stale retry links (including intermediate failed nodes
    // superseded by a later failed attempt, e.g. stale A <- failed B <- failed C) so a passing
    // retry points to the latest un-superseded head (C) and clears the entire chain transitively.
    const reachable = new Set<string>([params.explicitSupersedesCheckId]);
    const queue: string[] = [params.explicitSupersedesCheckId];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const link of claim.evidence) {
        const candidateId = link.checkId;
        if (reachable.has(candidateId) || !matchesSupersedeTarget(candidateId, false)) continue;
        const candidate = Object.hasOwn(project.checks, candidateId) ? project.checks[candidateId] : undefined;
        if (candidate?.supersedesCheckId === current) {
          reachable.add(candidateId);
          queue.push(candidateId);
        }
      }
    }
    for (let i = claim.evidence.length - 1; i >= 0; i -= 1) {
      const candidateId = claim.evidence[i]!.checkId;
      if (reachable.has(candidateId) && !alreadySuperseded.has(candidateId)) {
        return candidateId;
      }
    }
    return undefined;
  }

  // Pick the most recently linked matching failed/stale/source-removed check for this (claimId, role, kind, targetCheckId, slotDiscriminator).
  for (let i = claim.evidence.length - 1; i >= 0; i -= 1) {
    const candidateId = claim.evidence[i]!.checkId;
    if (isEligibleOlder(candidateId)) {
      return candidateId;
    }
  }
  return undefined;
}

function normalizeRelInputCsvForCompare(raw: unknown, fallbackSourceFile?: string): string | undefined {
  const chosen = readNonEmptyTrimmedString(raw) ?? readNonEmptyTrimmedString(fallbackSourceFile);
  if (chosen === undefined) return undefined;
  const cleaned = chosen.replace(/\\/g, "/");
  return cleaned.startsWith(`${SOURCES_DIR}/`) ? cleaned.slice(SOURCES_DIR.length + 1) : cleaned;
}

/**
 * MF #5: Validates explicit clears/conflicts against `targetCheck.design` and derives omitted
 * design-governed fields (`estimand`, `unit_column`, `claim_assertion`, `block_column`,
 * `visit_column`, `id_column`, `low_operator`) when the stress test targets the same input table.
 */
function applyAndValidateTargetDesignParams(
  kind: V2DeterministicBreakItKind,
  rawParams: Readonly<Record<string, unknown>>,
  sourceFile: string | undefined,
  targetCheck: Check,
): Record<string, unknown> {
  const design = targetCheck.design;
  if (design === undefined) {
    return { ...rawParams };
  }
  const out: Record<string, unknown> = { ...rawParams };

  const assertFieldNotClearedOrConflicting = (key: string, expected: string, label = key): void => {
    if (!Object.hasOwn(rawParams, key)) return;
    const rawVal = rawParams[key];
    const trimmed = readNonEmptyTrimmedString(rawVal);
    if (trimmed === undefined) {
      throw new DeterministicBreakItConflictError(
        "target-design-mismatch",
        `Stress test explicitly cleared required ${label} "${expected}" from target check "${targetCheck.id}".`,
      );
    }
    if (trimmed !== expected) {
      throw new DeterministicBreakItConflictError(
        "target-design-mismatch",
        `Stress test ${label} "${trimmed}" conflicts with target check "${targetCheck.id}" design (${label} "${expected}").`,
      );
    }
  };

  if (design.unit_column !== undefined) {
    assertFieldNotClearedOrConflicting("unit_column", design.unit_column);
    assertFieldNotClearedOrConflicting("id_column", design.unit_column);
    assertFieldNotClearedOrConflicting("pair_column", design.unit_column);
  }
  if (design.estimand !== undefined) {
    assertFieldNotClearedOrConflicting("estimand", design.estimand);
  }
  if (design.claimAssertion !== undefined) {
    assertFieldNotClearedOrConflicting("claim_assertion", design.claimAssertion);
    assertFieldNotClearedOrConflicting("claimAssertion", design.claimAssertion, "claim_assertion");
  }
  if (design.block_column !== undefined) {
    assertFieldNotClearedOrConflicting("block_column", design.block_column);
  }
  if (design.visit_column !== undefined) {
    assertFieldNotClearedOrConflicting("visit_column", design.visit_column);
  }
  if (design.low_operator !== undefined) {
    assertFieldNotClearedOrConflicting("low_operator", design.low_operator);
  }

  if (
    design.comparison.kind === "threshold" &&
    (kind === "label-permutation" ||
      kind === "leave-one-group-out" ||
      kind === "subgroup-reversal" ||
      kind === "negative-control")
  ) {
    throw new DeterministicBreakItConflictError(
      "target-design-mismatch",
      `Target check "${targetCheck.id}" uses a threshold design (threshold_column "${design.comparison.threshold_column}") and does not support two-group "${kind}" stress tests.`,
    );
  }
  if (design.comparison.kind !== "threshold" && kind === "cutoff-sweep") {
    throw new DeterministicBreakItConflictError(
      "target-design-mismatch",
      `Target check "${targetCheck.id}" uses a ${design.comparison.kind} design (condition_column "${design.comparison.condition_column}") without a declared cutoff and does not support "cutoff-sweep" stress tests.`,
    );
  }
  if (kind === "duplicate-rows") {
    const requiredFactorCols = deriveRequiredFactorColumnsFromDesign(design);
    if (requiredFactorCols.length > 0 && Object.hasOwn(rawParams, "factor_columns")) {
      const rawFactors = rawParams.factor_columns;
      if (!Array.isArray(rawFactors)) {
        throw new DeterministicBreakItConflictError(
          "target-design-mismatch",
          `Stress test factor_columns must be an array including target check "${targetCheck.id}" factor columns (${requiredFactorCols.join(", ")}).`,
        );
      }
      const presentFactors = new Set(
        rawFactors
          .filter((col): col is string => typeof col === "string")
          .map((col) => col.trim())
          .filter((col) => col.length > 0),
      );
      const missingFactors = requiredFactorCols.filter((col) => !presentFactors.has(col));
      if (missingFactors.length > 0) {
        throw new DeterministicBreakItConflictError(
          "target-design-mismatch",
          `Stress test explicitly cleared or omitted required factor_columns (${missingFactors.join(", ")}) from target check "${targetCheck.id}".`,
        );
      }
    }
  }

  const effectiveInput = normalizeRelInputCsvForCompare(rawParams.input_csv, sourceFile);
  const designInput = normalizeRelInputCsvForCompare(design.input_csv);
  const sameInputFile = effectiveInput !== undefined && designInput !== undefined && effectiveInput === designInput;

  if (sameInputFile) {
    if (kind === "label-permutation") {
      if (!Object.hasOwn(out, "estimand") && design.estimand !== undefined) {
        out.estimand = design.estimand;
      }
      if (
        !Object.hasOwn(out, "claim_assertion") &&
        !Object.hasOwn(out, "claimAssertion") &&
        design.claimAssertion !== undefined
      ) {
        out.claim_assertion = design.claimAssertion;
      }
      if (!Object.hasOwn(out, "block_column") && design.block_column !== undefined) {
        out.block_column = design.block_column;
      }
      if (!Object.hasOwn(out, "unit_column") && design.unit_column !== undefined) {
        out.unit_column = design.unit_column;
      }
    } else if (kind === "negative-control") {
      const controlInput = normalizeRelInputCsvForCompare(rawParams.control_csv);
      const controlOnSameFile = controlInput === undefined || controlInput === designInput;
      if (!Object.hasOwn(out, "unit_column") && design.unit_column !== undefined && controlOnSameFile) {
        out.unit_column = design.unit_column;
      }
    } else if (kind === "duplicate-rows") {
      if (!Object.hasOwn(out, "id_column") && design.unit_column !== undefined) {
        out.id_column = design.unit_column;
      }
      if (!Object.hasOwn(out, "visit_column") && design.visit_column !== undefined) {
        out.visit_column = design.visit_column;
      }
      if (!Object.hasOwn(out, "factor_columns")) {
        const requiredFactorCols = deriveRequiredFactorColumnsFromDesign(design);
        if (requiredFactorCols.length > 0) {
          out.factor_columns = requiredFactorCols;
        }
      }
    } else if (kind === "cutoff-sweep") {
      if (!Object.hasOwn(out, "low_operator") && design.low_operator !== undefined) {
        out.low_operator = design.low_operator;
      }
    }
  }

  return out;
}

async function loadCandidateDeterministicCheckParams(
  projectDir: string,
  project: DraftProject,
  claim: Claim,
  checkFreshness: Readonly<Record<string, CheckFreshness>>,
  criteria: { role: CheckRole; kind: V2DeterministicBreakItKind; targetCheckId?: string },
): Promise<Map<string, Readonly<Record<string, unknown>>>> {
  const map = new Map<string, Readonly<Record<string, unknown>>>();
  for (const link of claim.evidence) {
    if (link.role !== criteria.role) continue;
    const check = Object.hasOwn(project.checks, link.checkId) ? project.checks[link.checkId] : undefined;
    if (!check || check.kind !== "data") continue;
    if (!deterministicCheckMatchesKind(check, criteria.kind)) continue;
    if (criteria.targetCheckId !== undefined && (check.targetCheckId ?? undefined) !== criteria.targetCheckId) continue;
    const freshness = Object.hasOwn(checkFreshness, check.id) ? checkFreshness[check.id] : undefined;
    const isStale = freshness ? freshness.isStale : check.verdict === "stale";
    const isFailed = check.verdict === "failed";
    const isSourceRemoved = check.sourceRemovedFiles !== undefined && check.sourceRemovedFiles.length > 0;
    if (!isFailed && !isStale && !isSourceRemoved) continue;
    const saved = await readCheckParams(projectDir, check.id).catch(() => undefined);
    if (saved !== undefined) {
      map.set(check.id, saved);
    }
  }
  return map;
}

/**
 * Generates one of the 6 deterministic Break-It Python scripts, attaches it append-only to
 * `claimId`, executes it inside the sandbox via `runSandboxedDataCheck`, and returns the
 * before/after evaluation and briefing diff.
 */
export async function runDeterministicBreakIt(
  projectDir: string,
  claimId: string,
  request: V2BreakItRequest,
  options: DeterministicBreakItOptions = {},
): Promise<DeterministicBreakItResult> {
  const safeClaimId = assertValidId(claimId, "claimId");
  const kind = request.deterministicKind;
  if (typeof kind !== "string" || !VALID_DETERMINISTIC_BREAK_IT_KINDS.has(kind)) {
    throw new Error(`Invalid deterministicKind "${String(kind)}"`);
  }
  const rawParams = request.params ?? {};
  if (!isPlainObject(rawParams)) {
    throw new Error("Break-It params must be a plain object");
  }
  const targetCheckId =
    request.targetCheckId !== undefined ? assertValidId(request.targetCheckId, "targetCheckId") : undefined;
  const explicitSupersedesCheckId =
    request.supersedesCheckId !== undefined ? assertValidId(request.supersedesCheckId, "supersedesCheckId") : undefined;

  const projectBefore = await readProject(projectDir);
  const targetClaim = projectBefore.claims.find((c) => c.id === safeClaimId);
  if (!targetClaim) {
    throw new Error(`Claim "${safeClaimId}" not found in project "${projectBefore.id}"`);
  }
  if (targetClaim.retiredAt !== undefined) {
    throw new Error(`Cannot run Break-It on retired claim "${safeClaimId}"`);
  }

  const beforeHashes = await readOnDiskCheckHashes(projectDir, projectBefore);
  const before = evaluateProject(projectBefore, beforeHashes);

  // Deterministic negative-control checks always attach with role "control" (never "break-it").
  const checkRole: CheckRole = kind === "negative-control" ? "control" : "break-it";
  const targetCheck =
    targetCheckId !== undefined && Object.hasOwn(projectBefore.checks, targetCheckId)
      ? projectBefore.checks[targetCheckId]
      : undefined;
  const targetCheckRunHash = computeTargetCheckRunHash(targetCheck);

  if (targetCheckId !== undefined) {
    if (targetCheck === undefined) {
      throw new DeterministicBreakItConflictError(
        "target-check-changed",
        `Target check "${targetCheckId}" does not exist. Reload and retry.`,
      );
    }
    // MF #2: targetCheckId MUST be linked as an active (non-superseded) primary or replication check on THIS SAME finding.
    const supersededOnClaim = computeSupersededCheckIdsForClaim(
      targetClaim,
      projectBefore.checks,
      before.checkFreshness,
    );
    const targetLink = targetClaim.evidence.find((e) => e.checkId === targetCheckId);
    if (
      targetLink === undefined ||
      (targetLink.role !== "primary" && targetLink.role !== "replication") ||
      supersededOnClaim.has(targetCheckId)
    ) {
      throw new DeterministicBreakItConflictError(
        "target-check-changed",
        `Target check "${targetCheckId}" is no longer an active primary/replication check on finding "${safeClaimId}". Accept the proposed wording update via Use this first (to update any live value references), then click Use this to accept removal of the obsolete stress test and run fresh stress tests on the current primary check.`,
      );
    }
    if (
      options.expectedTargetRunHash !== undefined &&
      targetCheckRunHash !== options.expectedTargetRunHash
    ) {
      throw new DeterministicBreakItConflictError(
        "target-check-changed",
        `Target check "${targetCheckId}" changed between Break-It planning and execution. Reload and retry.`,
      );
    }
    if (targetCheckRunHash === undefined) {
      throw new DeterministicBreakItConflictError(
        "target-check-changed",
        `Target check "${targetCheckId}" has not been executed yet; run the target check before running a stress test against it.`,
      );
    }
  }

  // MF #5: Reject explicit clearing/conflicts and derive omitted design-governed fields from targetCheck.design.
  const effectiveRawParams =
    targetCheck !== undefined
      ? applyAndValidateTargetDesignParams(kind, rawParams, request.sourceFile, targetCheck)
      : rawParams;

  const { params, declaredInputs, title } = buildValidatedDeterministicBreakItParams(
    kind,
    effectiveRawParams,
    request.sourceFile,
  );
  const inputFileKinds: Record<string, InputFileKind> = {};
  for (const input of declaredInputs) {
    const fullInputPath = await verifySourceRegularFile(projectDir, input, "Break-It input CSV");
    inputFileKinds[input] = await classifyInputFileFromPath(fullInputPath, input);
  }

  const now = options.nowIso ?? new Date().toISOString();
  const actor: ActorKind = options.actor ?? "scientist";
  const allowRefutesOnFailure =
    actor === "scientist" && kind === "negative-control" && request.refutesClaimOnFailure === true;
  const finalParams: Record<string, unknown> = { ...params };
  delete finalParams.max_control_abs;
  delete finalParams.refutes_claim_on_failure;
  if (allowRefutesOnFailure) {
    finalParams.refutes_claim_on_failure = true;
  } else if (actor === "scientist" && request.refutesClaimOnFailure === false) {
    finalParams.refutes_claim_on_failure = false;
  }

  const slotDiscriminator = getDeterministicBreakItSlotDiscriminator(kind, finalParams);
  const candidateParamsByCheckId =
    slotDiscriminator !== undefined && explicitSupersedesCheckId === undefined
      ? await loadCandidateDeterministicCheckParams(projectDir, projectBefore, targetClaim, before.checkFreshness, {
          role: checkRole,
          kind,
          ...(targetCheckId !== undefined ? { targetCheckId } : {}),
        })
      : undefined;
  const supersedesCheckId = findMatchingSupersedableCheckId(projectBefore, targetClaim, before.checkFreshness, {
    role: checkRole,
    kind,
    ...(targetCheckId !== undefined ? { targetCheckId } : {}),
    ...(explicitSupersedesCheckId !== undefined ? { explicitSupersedesCheckId } : {}),
    ...(slotDiscriminator !== undefined ? { slotDiscriminator } : {}),
    ...(candidateParamsByCheckId !== undefined ? { paramsByCheckId: candidateParamsByCheckId } : {}),
  });
  const supersedesMeta: CheckSupersedesMeta | undefined =
    supersedesCheckId !== undefined ? { claimId: safeClaimId, role: checkRole, kind } : undefined;
  const oldSupersededParams =
    supersedesCheckId !== undefined
      ? candidateParamsByCheckId?.get(supersedesCheckId) ??
        (await readCheckParams(projectDir, supersedesCheckId).catch(() => undefined))
      : undefined;

  if (targetCheckId !== undefined && targetCheck !== undefined) {
    const targetParamsOnDisk = await readCheckParams(projectDir, targetCheckId).catch(() => undefined);
    const detMeasuredFileHashes = await computeDeclaredMeasuredFileHashes(
      projectDir,
      declaredInputs,
      inputFileKinds,
      "measured",
      "Break-It input CSV",
    );
    const rawMismatches = findTargetDesignMismatches(finalParams, targetCheck, targetParamsOnDisk, {
      isCutoffSweep: kind === "cutoff-sweep",
      builtInBreakItKind: kind,
      ...(oldSupersededParams !== undefined ? { previousCheckParams: oldSupersededParams } : {}),
      checkMeasuredFileHashes: detMeasuredFileHashes,
    });
    const designMismatches = options.allowCustomGroupColumn
      ? rawMismatches.filter(
          (m) =>
            !m.includes("not in target group_columns"),
        )
      : rawMismatches;
    if (designMismatches.length > 0) {
      const onlyMeasuredFileMismatch = designMismatches.every((m) =>
        m.includes("did not run on any verified measured input file"),
      );
      const message =
        onlyMeasuredFileMismatch
          ? `Break-It check cannot target "${targetCheckId}" (${designMismatches.join("; ")}).`
          : targetCheck.design === undefined
            ? `Target check "${targetCheckId}" changed structure and no longer has a matching design (${designMismatches.join("; ")}). Run a new analysis on this finding, accept the proposed removal of the obsolete check and stress test via Use this (after clicking Use this on the proposed wording update first to update any live value references), and run fresh stress tests.`
            : `Break-It parameters do not match current target check "${targetCheckId}" (${designMismatches.join("; ")}). Replan against the updated target design.`;
      throw new DeterministicBreakItConflictError("target-design-mismatch", message);
    }
  }

  let checkId = generateValidId(`breakit-${kind}`);
  while (Object.hasOwn(projectBefore.checks, checkId)) {
    checkId = generateValidId(`breakit-${kind}`);
  }

  const scriptText = createBreakItScript(kind);
  const dataUnit = await buildDataUnitForInputs(projectDir, declaredInputs, {
    cohortIds: [],
    derivedFromHashes: [],
    inputFileKinds,
    ...(projectBefore.sourceSamplingRecords !== undefined
      ? { sourceSamplingRecords: projectBefore.sourceSamplingRecords }
      : {}),
  });

  const check: Check = {
    id: checkId,
    kind: "data",
    title,
    role: checkRole,
    verdict: "inconclusive",
    summary: `Deterministic Break-It check: ${title}`,
    ...(allowRefutesOnFailure ? { refutesClaimOnFailure: true } : {}),
    dataUnit,
    declaredInputs,
    evidenceSourceKind: "measured",
    builtInBreakItKind: kind,
    ...(targetCheckId !== undefined ? { targetCheckId } : {}),
    ...(targetCheckRunHash !== undefined ? { targetCheckRunHash } : {}),
    ...(supersedesCheckId !== undefined ? { supersedesCheckId } : {}),
    ...(supersedesMeta !== undefined ? { supersedesMeta } : {}),
    scriptPath: `${CHECKS_DIR}/${checkId}/script.py`,
    paramsPath: `${CHECKS_DIR}/${checkId}/params.json`,
    outDir: `${CHECKS_DIR}/${checkId}/out`,
    authoredBy: { actor },
    createdAt: now,
  };
  validateCheck(check);

  let resolvedEnv: V2ResolvedPythonEnv | undefined;
  if (options.pythonCommand === undefined && options.resolvePythonEnv !== undefined) {
    resolvedEnv = await options.resolvePythonEnv(options.signal);
  }
  const effectivePythonCommand = options.pythonCommand ?? resolvedEnv?.pythonPath;
  const execOptions: RunSandboxedDataCheckOptions = {
    ...(effectivePythonCommand !== undefined ? { pythonCommand: effectivePythonCommand } : {}),
    timeoutMs: options.timeoutMs ?? DEFAULT_DETERMINISTIC_CHECK_TIMEOUT_MS,
    ...(options.sandboxMode !== undefined ? { sandboxMode: options.sandboxMode } : {}),
    ...(options.pythonsFolder !== undefined ? { pythonsFolder: options.pythonsFolder } : {}),
    ...(options.uvPath !== undefined ? { uvPath: options.uvPath } : {}),
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.bwrapPath !== undefined ? { bwrapPath: options.bwrapPath } : {}),
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(options.commandWrapper !== undefined ? { commandWrapper: options.commandWrapper } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
    ...(resolvedEnv?.envLockHash !== undefined ? { envLockHash: resolvedEnv.envLockHash } : {}),
    ...(resolvedEnv?.mplCacheDir !== undefined ? { mplCacheDir: resolvedEnv.mplCacheDir } : {}),
  };

  // Execute staged check BEFORE writing checks/<id>/ or project.json so sandbox errors never leave unstarted checks.
  const execResult = await executeSandboxedStagedDataCheck(
    projectDir,
    check,
    { script: scriptText, params: finalParams },
    execOptions,
  );
  const executedCheckWithKinds: Check =
    execResult.updatedCheck.lastRun !== undefined &&
    execResult.updatedCheck.lastRun.inputFileKinds === undefined &&
    Object.keys(inputFileKinds).length > 0
      ? {
          ...execResult.updatedCheck,
          lastRun: {
            ...execResult.updatedCheck.lastRun,
            inputFileKinds: { ...inputFileKinds },
          },
        }
      : execResult.updatedCheck;

  const { evaluated: after, check: committedCheck } = await withProjectLock(projectDir, async () => {
    const latestProject = await readProject(projectDir);
    const latestClaim = latestProject.claims.find((c) => c.id === safeClaimId);
    if (!latestClaim) {
      throw new Error(`Claim "${safeClaimId}" not found in project "${latestProject.id}"`);
    }
    if (latestClaim.retiredAt !== undefined) {
      throw new Error(`Cannot run Break-It on retired claim "${safeClaimId}"`);
    }
    if (targetCheckId !== undefined && targetCheckRunHash !== undefined) {
      const latestTargetCheck = Object.hasOwn(latestProject.checks, targetCheckId)
        ? latestProject.checks[targetCheckId]
        : undefined;
      if (computeTargetCheckRunHash(latestTargetCheck) !== targetCheckRunHash) {
        throw new DeterministicBreakItConflictError(
          "target-check-changed",
          `Target check "${targetCheckId}" changed while Break-It check was running. Reload and retry.`,
        );
      }
      const latestHashesForLock = await readOnDiskCheckHashes(projectDir, latestProject);
      const latestEvalForLock = evaluateProject(latestProject, latestHashesForLock);
      const latestSupersededOnClaim = computeSupersededCheckIdsForClaim(
        latestClaim,
        latestProject.checks,
        latestEvalForLock.checkFreshness,
      );
      const latestTargetLink = latestClaim.evidence.find((e) => e.checkId === targetCheckId);
      if (
        latestTargetLink === undefined ||
        (latestTargetLink.role !== "primary" && latestTargetLink.role !== "replication") ||
        latestSupersededOnClaim.has(targetCheckId)
      ) {
        throw new DeterministicBreakItConflictError(
          "target-check-changed",
          `Target check "${targetCheckId}" is no longer an active primary/replication check on finding "${safeClaimId}".`,
        );
      }
    }
    let nextProject: DraftProject;
    if (actor === "agent") {
      nextProject = appendAgentCheck(
        latestProject,
        executedCheckWithKinds,
        [{ claimId: safeClaimId, role: checkRole }],
        now,
      );
    } else {
      nextProject = {
        ...latestProject,
        checks: {
          ...latestProject.checks,
          [checkId]: executedCheckWithKinds,
        },
        claims: latestProject.claims.map((c) =>
          c.id === safeClaimId
            ? {
                ...c,
                evidence: [...c.evidence, { checkId, role: checkRole }],
                updatedAt: now,
              }
            : c,
        ),
        updatedAt: now,
      };
    }

    const finalCheck = nextProject.checks[checkId]!;
    const checkDirFull = await resolveSafeProjectPath(projectDir, `${CHECKS_DIR}/${checkId}`, `checkDir(${checkId})`);
    const outFull = await resolveSafeProjectPath(
      projectDir,
      finalCheck.outDir ?? `${CHECKS_DIR}/${checkId}/out`,
      `outDir(${checkId})`,
    );
    let createdCheckDir = false;
    let writeProjectStarted = false;
    try {
      const preExisting = await lstat(checkDirFull).catch((err: unknown) => {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
        throw err;
      });
      if (preExisting !== undefined) {
        throw new Error(`Cannot write Break-It check "${checkId}": "${CHECKS_DIR}/${checkId}" already exists on disk`);
      }
      createdCheckDir = true;
      await writeCheckFiles(projectDir, finalCheck, { script: execResult.scriptText, params: finalParams });
      await publishStagedOutputDir(outFull, execResult.outputFiles);
      writeProjectStarted = true;
      await writeProject(projectDir, nextProject);
    } catch (err) {
      if (createdCheckDir) {
        const keepCommittedDir =
          writeProjectStarted &&
          (await isCheckReferencedInClaimsOnDisk(projectDir, checkId, { failClosed: false }));
        if (!keepCommittedDir) {
          await rm(checkDirFull, { recursive: true, force: true }).catch(() => {});
        }
      }
      throw err;
    }
    const evaluated = await regenerateDraftMarkdownBestEffort(projectDir, nextProject, now);
    return { evaluated, check: finalCheck };
  });

  const diff = computeBriefingDiff(before, after);
  return {
    before,
    after,
    diff,
    check: committedCheck,
  };
}

async function initVerifiedRunLogFile(stagingDir: string, logFilePath: string): Promise<void> {
  const logHandle = await open(logFilePath, "wx", 0o600);
  try {
    const logStats = await logHandle.stat();
    const realStagingDir = await realpath(stagingDir);
    const realLogPath = await realpath(logFilePath);
    registerVerifiedRunLog(logFilePath, {
      realPath: realLogPath,
      realDir: realStagingDir,
      dev: logStats.dev,
      ino: logStats.ino,
    });
  } finally {
    await logHandle.close();
  }
}

async function validateSearchDiscoveryProposal(stagingDir: string): Promise<{
  candidates: FetchCandidate[];
  itemErrors: ProposalItemError[];
}> {
  let proposalPath: string;
  try {
    proposalPath = await resolveNonSymlinkFileInside(stagingDir, PROPOSAL_FILE, PROPOSAL_FILE);
  } catch (err) {
    const message = isErrnoWithCode(err, "ENOENT")
      ? `Turn A discovery run did not produce ${PROPOSAL_FILE}`
      : err instanceof Error
        ? err.message
        : String(err);
    return {
      candidates: [],
      itemErrors: [{ itemRef: PROPOSAL_FILE, error: message }],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(proposalPath, "utf8"));
  } catch (err) {
    return {
      candidates: [],
      itemErrors: [
        {
          itemRef: PROPOSAL_FILE,
          error: `Invalid JSON in Turn A ${PROPOSAL_FILE}: ${err instanceof Error ? err.message : String(err)}`,
        },
      ],
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      candidates: [],
      itemErrors: [{ itemRef: PROPOSAL_FILE, error: "Turn A proposal.json must contain a JSON object" }],
    };
  }

  const itemErrors: ProposalItemError[] = [];
  if (Array.isArray(parsed.checks) && parsed.checks.length > 0) {
    itemErrors.push({
      itemRef: `${PROPOSAL_FILE}.checks`,
      error: "Turn A discovery must return only \"fetch\" candidates and zero checks",
    });
  }
  if (Array.isArray(parsed.changes) && parsed.changes.length > 0) {
    itemErrors.push({
      itemRef: `${PROPOSAL_FILE}.changes`,
      error: "Turn A discovery must return only \"fetch\" candidates and zero changes",
    });
  }

  if (!Array.isArray(parsed.fetch)) {
    itemErrors.push({
      itemRef: `${PROPOSAL_FILE}.fetch`,
      error: "Turn A proposal.json must contain a \"fetch\" array",
    });
    return { candidates: [], itemErrors };
  }

  const candidates: FetchCandidate[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < parsed.fetch.length; i += 1) {
    const raw = parsed.fetch[i];
    const itemRef =
      isPlainObject(raw) && typeof raw.id === "string" && raw.id.trim().length > 0
        ? `fetch:${raw.id.trim()}`
        : `fetch[${i}]`;
    try {
      if (!isPlainObject(raw)) {
        throw new Error(`fetch[${i}] must be an object`);
      }
      const id = assertNonEmptyString(raw.id, `fetch[${i}].id`);
      if (seenIds.has(id)) {
        throw new Error(`Duplicate fetch candidate id "${id}"`);
      }
      const urlRaw = assertNonEmptyString(raw.url, `fetch[${i}].url`);
      if (parseHttpUrl(urlRaw) === undefined) {
        throw new Error(`fetch[${i}].url ("${urlRaw}") must be a valid http or https URL`);
      }
      if (raw.kind !== "paper" && raw.kind !== "table") {
        throw new Error(`fetch[${i}].kind must be "paper" or "table" (got "${String(raw.kind)}")`);
      }
      const title = assertNonEmptyString(raw.title, `fetch[${i}].title`);
      const reason = assertNonEmptyString(raw.reason, `fetch[${i}].reason`);
      let doi: string | undefined;
      if (raw.doi !== undefined && raw.doi !== null) {
        if (typeof raw.doi !== "string") {
          throw new Error(`fetch[${i}].doi must be a string`);
        }
        if (raw.doi.trim().length > 0) {
          doi = raw.doi.trim();
        }
      }
      let forClaimId: string | undefined;
      if (raw.forClaimId !== undefined && raw.forClaimId !== null) {
        if (typeof raw.forClaimId !== "string") {
          throw new Error(`fetch[${i}].forClaimId must be a string`);
        }
        if (raw.forClaimId.trim().length > 0) {
          forClaimId = assertValidId(raw.forClaimId.trim(), `fetch[${i}].forClaimId`);
        }
      }
      seenIds.add(id);
      candidates.push({
        id,
        url: urlRaw,
        kind: raw.kind,
        title,
        reason,
        ...(doi !== undefined ? { doi } : {}),
        ...(forClaimId !== undefined ? { forClaimId } : {}),
      });
    } catch (err) {
      itemErrors.push({
        itemRef,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { candidates, itemErrors };
}

function buildSearchDiscoveryRepairPrompt(
  stagingRelDir: string,
  itemErrors: readonly ProposalItemError[],
  validCandidateIds: readonly string[],
  originalInstruction: string,
): string {
  return [
    "Your previous Turn A discovery proposal had validation errors.",
    "Fix ONLY the rejected items (or write a valid proposal.json containing ONLY `{ \"fetch\": [...] }` with zero checks/changes) while preserving already-valid candidates.",
    "",
    "Validation errors (JSON):",
    JSON.stringify(itemErrors, null, 2),
    "",
    "Already-valid candidate IDs:",
    JSON.stringify(validCandidateIds),
    "",
    `Update ${stagingRelDir}/${PROPOSAL_FILE} so every entry in "fetch" passes validation.`,
    "",
    "Original discovery instructions (for reference):",
    originalInstruction,
  ].join("\n");
}

function capAndDedupeFetchCandidates(
  candidates: readonly FetchCandidate[],
  limits: {
    kind: "papers" | "data" | "any";
    maxPapers: number;
    maxTables: number;
    maxTotal: number;
  },
): FetchCandidate[] {
  const out: FetchCandidate[] = [];
  const seenUrls = new Set<string>();
  const seenDois = new Set<string>();
  let paperCount = 0;
  let tableCount = 0;

  for (const cand of candidates) {
    if (out.length >= limits.maxTotal) break;
    if (limits.kind === "papers" && cand.kind !== "paper") continue;
    if (limits.kind === "data" && cand.kind !== "table") continue;
    if (cand.kind === "paper" && paperCount >= limits.maxPapers) continue;
    if (cand.kind === "table" && tableCount >= limits.maxTables) continue;

    const normUrl = normalizeSourceUrl(cand.url) ?? cand.url.trim();
    const normDoi = normalizeDoi(cand.doi);
    if (seenUrls.has(normUrl)) continue;
    if (normDoi !== undefined && seenDois.has(normDoi)) continue;

    seenUrls.add(normUrl);
    if (normDoi !== undefined) seenDois.add(normDoi);
    if (cand.kind === "paper") paperCount += 1;
    else tableCount += 1;
    out.push(cand);
  }
  return out;
}

function sanitizeNextTestDescription(raw: string): string {
  return raw.replace(/\{\{[^}]+\}\}/g, "").replace(/\s+/g, " ").trim();
}

function formatRecommendationForLabel(raw: string, maxLen = 110): string {
  const compact = sanitizeNextTestDescription(raw);
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, maxLen - 1).trimEnd()}…`;
}

function allocateUniqueFetchedRelPath(preferredRelPath: string, usedBaseNames: Set<string>): string {
  const rawBase = path.posix.basename(preferredRelPath);
  const ext = path.posix.extname(rawBase);
  const stem = ext.length > 0 ? rawBase.slice(0, -ext.length) : rawBase;
  for (let attempt = 1; attempt <= 1000; attempt += 1) {
    const candidateName = attempt === 1 ? rawBase : `${stem}-${attempt}${ext}`;
    if (!usedBaseNames.has(candidateName.toLowerCase())) {
      usedBaseNames.add(candidateName.toLowerCase());
      return `${FETCHED_SOURCES_SUBDIR}/${candidateName}`;
    }
  }
  throw new Error(`Could not allocate unique fetched source filename for "${rawBase}"`);
}

interface Turn1ArtifactSnapshot {
  proposalText: string | undefined;
  scripts: Map<string, Buffer>;
}

/**
 * Snapshots ONLY valid turn-1 `proposal.json` and scripts referenced by valid turn-1 checks
 * without following any symlinks.
 */
async function snapshotTurn1ValidArtifacts(
  stagingDir: string,
  validCheckIds: readonly string[],
): Promise<Turn1ArtifactSnapshot> {
  const proposalPath = path.join(stagingDir, PROPOSAL_FILE);
  const scriptsPath = path.join(stagingDir, SCRIPTS_SUBDIR);
  const proposalInfo = await lstat(proposalPath).catch(() => undefined);
  const proposalText =
    proposalInfo && !proposalInfo.isSymbolicLink() && proposalInfo.isFile()
      ? await readFile(proposalPath, "utf8").catch(() => undefined)
      : undefined;
  const scripts = new Map<string, Buffer>();
  if (proposalText !== undefined && validCheckIds.length > 0) {
    const validCheckIdSet = new Set(validCheckIds);
    let parsedTurn1: unknown;
    try {
      parsedTurn1 = JSON.parse(proposalText);
    } catch {
      parsedTurn1 = undefined;
    }
    const rawChecks =
      typeof parsedTurn1 === "object" &&
      parsedTurn1 !== null &&
      Array.isArray((parsedTurn1 as { checks?: unknown }).checks)
        ? (parsedTurn1 as { checks: unknown[] }).checks
        : [];
    const scriptsDirInfo = await lstat(scriptsPath).catch(() => undefined);
    if (scriptsDirInfo && !scriptsDirInfo.isSymbolicLink() && scriptsDirInfo.isDirectory()) {
      for (const rawCheck of rawChecks) {
        if (typeof rawCheck !== "object" || rawCheck === null) continue;
        const id = (rawCheck as { id?: unknown }).id;
        const scriptFile = (rawCheck as { scriptFile?: unknown }).scriptFile;
        if (typeof id !== "string" || !validCheckIdSet.has(id)) continue;
        if (typeof scriptFile !== "string") continue;
        let safeRel: string;
        try {
          safeRel = assertSafeRelativePath(scriptFile, "scriptFile");
        } catch {
          continue;
        }
        const prefix = `${SCRIPTS_SUBDIR}/`;
        if (!safeRel.startsWith(prefix)) continue;
        const subRel = safeRel.slice(prefix.length);
        if (subRel.length === 0 || scripts.has(subRel)) continue;
        const segments = subRel.split("/");
        let cur = scriptsPath;
        let safe = true;
        for (let i = 0; i < segments.length; i += 1) {
          cur = path.join(cur, segments[i]!);
          const segInfo = await lstat(cur).catch(() => undefined);
          if (!segInfo || segInfo.isSymbolicLink()) {
            safe = false;
            break;
          }
          if (i < segments.length - 1 ? !segInfo.isDirectory() : !segInfo.isFile()) {
            safe = false;
            break;
          }
        }
        if (safe) {
          scripts.set(subRel, await readFile(cur));
        }
      }
    }
  }
  return { proposalText, scripts };
}

/**
 * Restores a turn-1 snapshot via `rm` + exclusive create (`"wx"`) so a misbehaving repair turn
 * cannot plant symlinks to write outside `stagingDir`.
 */
async function restoreTurn1Snapshot(stagingDir: string, snapshot: Turn1ArtifactSnapshot): Promise<void> {
  const stagingInfo = await lstat(stagingDir).catch(() => undefined);
  if (!stagingInfo || stagingInfo.isSymbolicLink() || !stagingInfo.isDirectory()) {
    throw new Error("Staging directory was tampered with during repair");
  }
  const proposalPath = path.join(stagingDir, PROPOSAL_FILE);
  const scriptsPath = path.join(stagingDir, SCRIPTS_SUBDIR);
  await rm(proposalPath, { recursive: true, force: true });
  await rm(scriptsPath, { recursive: true, force: true });
  await mkdir(scriptsPath, { recursive: false });
  if (snapshot.proposalText === undefined) return;
  await writeFile(proposalPath, snapshot.proposalText, { encoding: "utf8", flag: "wx" });
  for (const [subRel, bytes] of snapshot.scripts) {
    const targetPath = path.join(scriptsPath, subRel);
    const parentDir = path.dirname(targetPath);
    if (parentDir !== scriptsPath) {
      await mkdir(parentDir, { recursive: true });
    }
    await writeFile(targetPath, bytes, { flag: "wx" });
  }
}

export class V2AgentRunner extends EventEmitter {
  private readonly agentPrograms: readonly AgentProgram[];
  private readonly packageCacheFolder: string;
  private readonly pythonsFolder: string;
  private readonly uvPath: string;
  private readonly pdfToolsFolder: string | undefined;
  private readonly pythonCommand: string | undefined;
  private readonly resolvePythonEnv: V2PythonEnvResolver | undefined;
  private readonly requireFigure: boolean;
  private readonly sandboxMode: V2SandboxMode;
  private readonly scratchRootFolder: string | undefined;
  private readonly boardsFolder: string | undefined;
  private readonly activeRuns = new Map<string, Map<string, TrackedActiveRun>>();
  private readonly pdfPreviewCache = new Map<string, PdfPreviewSummary>();
  private isClosed = false;

  constructor(options: V2AgentRunnerOptions) {
    super();
    this.agentPrograms = [...options.agentPrograms];
    this.packageCacheFolder = options.packageCacheFolder;
    this.pythonsFolder = options.pythonsFolder;
    this.uvPath = options.uvPath;
    this.pdfToolsFolder = options.pdfToolsFolder;
    this.pythonCommand = options.pythonCommand;
    this.resolvePythonEnv = options.resolvePythonEnv;
    this.requireFigure = options.requireFigure ?? false;
    this.sandboxMode = options.sandboxMode ?? "os";
    this.scratchRootFolder = options.scratchRootFolder;
    this.boardsFolder = options.boardsFolder;
  }

  private async resolveWebDiscoveryScratchRoot(projectDir: string): Promise<string> {
    const isInside = (parent: string, child: string): boolean => {
      const rel = path.relative(parent, child);
      return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    };
    const resolveRealOrAbs = async (rawPath: string): Promise<string> => {
      const resolved = path.resolve(rawPath);
      return await realpath(resolved).catch(() => resolved);
    };
    const resolvedProject = await resolveRealOrAbs(projectDir);
    const resolvedBoards = this.boardsFolder !== undefined ? await resolveRealOrAbs(this.boardsFolder) : undefined;
    const resolvedPrivateScratch =
      this.scratchRootFolder !== undefined ? await resolveRealOrAbs(this.scratchRootFolder) : undefined;

    const candidateFitsOutsidePrivate = async (candidate: string): Promise<boolean> => {
      const parentReal = await resolveRealOrAbs(path.dirname(candidate));
      const effectiveCandidate = await realpath(candidate).catch(() => path.join(parentReal, path.basename(candidate)));
      return (
        !isInside(resolvedProject, effectiveCandidate) &&
        (resolvedBoards === undefined || !isInside(resolvedBoards, effectiveCandidate)) &&
        (resolvedPrivateScratch === undefined ||
          (!isInside(resolvedPrivateScratch, effectiveCandidate) && !isInside(effectiveCandidate, resolvedPrivateScratch)))
      );
    };

    let candidateRoot = path.join(tmpdir(), "v2-web-discovery-workspaces");
    if (resolvedPrivateScratch !== undefined) {
      const siblingWebRoot = path.join(path.dirname(resolvedPrivateScratch), "v2-web-discovery-workspaces");
      if (await candidateFitsOutsidePrivate(siblingWebRoot)) {
        candidateRoot = siblingWebRoot;
      }
    }
    if (!(await candidateFitsOutsidePrivate(candidateRoot))) {
      throw new Error(
        `Refusing to start web discovery: scratch root "${candidateRoot}" resolves inside a private project or scratch folder.`,
      );
    }
    await mkdir(candidateRoot, { recursive: true });
    if (!(await candidateFitsOutsidePrivate(candidateRoot))) {
      throw new Error(
        `Refusing to start web discovery: created scratch root "${candidateRoot}" resolves inside a private project or scratch folder.`,
      );
    }
    return candidateRoot;
  }

  private async buildWebDiscoveryDenyReadFolders(projectDir: string, turnAWorkDir: string): Promise<string[]> {
    const workReal = await realpath(turnAWorkDir).catch(() => path.resolve(turnAWorkDir));
    const isAncestorOrSame = (candidate: string, target: string): boolean => {
      const rel = path.relative(candidate, target);
      return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    };

    const deny = new Set<string>();
    const addCandidate = async (rawPath: string | undefined): Promise<void> => {
      if (!rawPath || rawPath.trim().length === 0) return;
      const resolved = path.resolve(rawPath);
      const real = await realpath(resolved).catch(() => resolved);
      for (const p of [resolved, real]) {
        if (isAncestorOrSame(p, workReal)) {
          throw new Error(
            `Refusing to start web discovery: workspace "${turnAWorkDir}" resolves to "${workReal}", which lies inside private denied folder "${p}".`,
          );
        }
        deny.add(p);
      }
    };

    await addCandidate(projectDir);
    await addCandidate(this.boardsFolder);
    await addCandidate(this.scratchRootFolder);
    const checkRunsRoot = await ensureV2CheckRunsRoot().catch(() => undefined);
    await addCandidate(checkRunsRoot);

    const userHome = homedir();
    const sensitiveHomeEntries = [
      ".ssh",
      ".aws",
      ".gnupg",
      ".kube",
      ".docker",
      path.join(".config", "gcloud"),
      ".azure",
      ".npmrc",
      ".pypirc",
      ".netrc",
      ".git-credentials",
    ];
    for (const rel of sensitiveHomeEntries) {
      const candidate = path.join(userHome, rel);
      const realCandidate = await realpath(candidate).catch(() => candidate);
      for (const p of [candidate, realCandidate]) {
        if (isAncestorOrSame(p, workReal)) {
          throw new Error(
            `Refusing to start web discovery: workspace "${turnAWorkDir}" resolves to "${workReal}", which lies inside sensitive folder "${p}".`,
          );
        }
        deny.add(p);
      }
    }
    return Array.from(deny);
  }

  private async markQuestionAnswerStale(
    projectDir: string,
    questionId: string,
    reason: QuestionAnswerStaleReason,
  ): Promise<void> {
    await withProjectLock(projectDir, async () => {
      const current = await readProject(projectDir);
      const normalized = getNormalizedProjectQuestions(current);
      if (normalized.length === 0) return;
      const now = new Date().toISOString();
      let changed = false;
      const nextQuestions = normalized.map((q) => {
        if (q.id !== questionId) return q;
        if (q.answerSummary === undefined || q.answerSummary.trim().length === 0) return q;
        if (q.answerStaleReason === reason) return q;
        changed = true;
        return { ...q, answerStaleReason: reason, updatedAt: now };
      });
      if (!changed) return;
      const updated = syncPrimaryQuestionMirrors({
        ...current,
        questions: nextQuestions,
        updatedAt: now,
      });
      await writeProject(projectDir, updated);
      await regenerateDraftMarkdownBestEffort(projectDir, updated, now);
    });
  }

  listAgentPrograms(): readonly AgentProgram[] {
    return this.agentPrograms;
  }

  resolveProgramChoice(requested?: AgentProgramChoice): { program: AgentProgram; choice: AgentProgramChoice } {
    if (this.agentPrograms.length === 0) {
      throw new Error("No agent programs are configured for V2AgentRunner");
    }
    if (requested) {
      const match = this.agentPrograms.find(
        (program) => program.name.toLowerCase() === requested.agentProgram.trim().toLowerCase(),
      );
      if (!match) {
        throw new Error(`Configured agent program "${requested.agentProgram}" was not found`);
      }
      const model = requested.model.trim() || match.defaultChoice.model;
      const effort = requested.effort ?? match.defaultChoice.effort;
      return {
        program: match,
        choice: {
          agentProgram: match.name,
          model,
          ...(effort !== undefined ? { effort } : {}),
        },
      };
    }

    const fallback = this.agentPrograms[0]!;
    return {
      program: fallback,
      choice: {
        agentProgram: fallback.name,
        model: fallback.defaultChoice.model,
        ...(fallback.defaultChoice.effort !== undefined ? { effort: fallback.defaultChoice.effort } : {}),
      },
    };
  }

  resolveBreakItChoice(
    claimAuthor: AuthorStamp,
    requestedChoice?: AgentProgramChoice,
    options?: StartBreakItRunOptions,
  ): { program: AgentProgram; choice: AgentProgramChoice; note: string; isCrossProvider: boolean } {
    const effectiveRequestedChoice = requestedChoice ?? options?.choice ?? options?.fallbackChoice;
    const useCrossProvider = options?.crossProvider === true;
    if (!useCrossProvider) {
      const resolved = this.resolveProgramChoice(effectiveRequestedChoice);
      const sameProvider =
        claimAuthor.agentProgram !== undefined &&
        claimAuthor.agentProgram.trim().toLowerCase() === resolved.program.name.toLowerCase();
      return {
        ...resolved,
        isCrossProvider: !sameProvider,
        note: sameProvider
          ? `Selected ${resolved.program.name} (same provider as claim author).`
          : `Selected ${resolved.program.name} for adversarial review.`,
      };
    }

    const availableNames = this.agentPrograms.map((p) => p.name);
    const selection = selectAdversarialProvider(claimAuthor, availableNames);
    const matchedProgram = this.agentPrograms.find(
      (p) => p.name.toLowerCase() === selection.agentProgram.toLowerCase(),
    );
    if (!matchedProgram) {
      throw new Error(`Selected adversarial provider "${selection.agentProgram}" was not found`);
    }

    const preserveRequestedModel =
      effectiveRequestedChoice !== undefined &&
      effectiveRequestedChoice.agentProgram.trim().toLowerCase() === matchedProgram.name.toLowerCase();

    const model = preserveRequestedModel
      ? effectiveRequestedChoice.model.trim() || matchedProgram.defaultChoice.model
      : matchedProgram.defaultChoice.model;
    const effort = preserveRequestedModel
      ? (effectiveRequestedChoice.effort ?? matchedProgram.defaultChoice.effort)
      : matchedProgram.defaultChoice.effort;

    return {
      program: matchedProgram,
      choice: {
        agentProgram: matchedProgram.name,
        model,
        ...(effort !== undefined ? { effort } : {}),
      },
      note: selection.note,
      isCrossProvider: selection.isCrossProvider,
    };
  }

  async startDirectionRun(
    projectId: string,
    projectDir: string,
    options: StartDirectionRunOptions = {},
  ): Promise<V2LaunchedRun> {
    if (this.isClosed) {
      throw new Error("V2AgentRunner is closed and cannot launch new runs");
    }
    if (options.signal?.aborted) {
      throw new CheckAbortedError("Direction run aborted before launch");
    }
    if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
      throw new CheckAbortedError("Direction run deadline reached before launch");
    }

    const project = await readProject(projectDir);
    const sources = await inspectSourcesQuick(projectDir, { fetchedSources: project.fetchedSources ?? [] });
    const [{ profiles: csvProfiles }, pdfPreviews] = await Promise.all([
      profileProjectCsvSources(projectDir, sources),
      extractProjectPdfPreviews(projectDir, sources, {
        ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        cache: this.pdfPreviewCache,
      }),
    ]);
    const { program, choice } = this.resolveProgramChoice(options.choice);
    const taskPrompt = createDirectionPrompt(
      project,
      sources,
      csvProfiles,
      pdfPreviews,
      describeV2PythonRuntime(),
    );

    const runId = generateValidId("direction");
    const stagingRelDir = `${WORK_RUNS_REL_DIR}/${runId}`;
    const scratchParent = this.scratchRootFolder ?? (await ensureV2CheckRunsRoot());
    if (this.scratchRootFolder !== undefined) {
      await mkdir(scratchParent, { recursive: true });
    }
    const disposableWorkDir = await realpath(await mkdtemp(path.join(scratchParent, "deep-dive-v2-direction-")));
    const disposableStagingDir = path.join(disposableWorkDir, WORK_RUNS_REL_DIR, runId);
    const runLogFile = path.join(disposableStagingDir, RUN_LOG_FILE);

    let currentAgentRun: AgentRun;
    const runAbortController = new AbortController();

    const startedAt = new Date().toISOString();
    const report: V2ActiveRunReport = {
      id: runId,
      kind: "direction",
      label: "Aligning research direction",
      agentProgram: choice.agentProgram,
      model: choice.model,
      startedAt,
      progress: "Scanning your files to align direction",
    };

    const initVerifiedLogFile = (logFilePath: string): Promise<void> =>
      initVerifiedRunLogFile(disposableStagingDir, logFilePath);

    let originalInstruction = "";
    try {
      await populateDisposableWorkspace(projectDir, disposableWorkDir);
      await mkdir(disposableStagingDir, { recursive: true });
      await mkdir(this.packageCacheFolder, { recursive: true });
      await mkdir(this.pythonsFolder, { recursive: true });
      await initVerifiedLogFile(runLogFile);

      if (options.signal?.aborted || (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs)) {
        throw new CheckAbortedError("Direction run aborted during workspace setup");
      }

      originalInstruction = buildDirectionProtocolInstructions(stagingRelDir, taskPrompt);
      const request: RunRequest = {
        boardFolder: disposableWorkDir,
        instruction: originalInstruction,
        model: choice.model,
        ...(choice.effort !== undefined ? { effort: choice.effort } : {}),
        runLogFile,
        packageCacheFolder: this.packageCacheFolder,
        pythonsFolder: this.pythonsFolder,
        uvPath: this.uvPath,
        ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
        extraWritableFolders: [disposableStagingDir],
        webAccess: false,
        disableHotSpare: true,
      };

      currentAgentRun = program.startRun(request, (message: string) => {
        const cleaned = cleanWorkerProgress(message, report.kind);
        if (cleaned.length === 0) return;
        report.progress = cleaned;
        this.emit("changed", projectId);
      });
    } catch (err) {
      await rm(disposableWorkDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }

    let donePromise: Promise<V2RunOutcome> = Promise.resolve({
      runId,
      kind: "direction",
      agentProgram: choice.agentProgram,
      model: choice.model,
      stopped: true,
      executedCheckCount: 0,
    });
    const stop = async (): Promise<void> => {
      tracked.stopped = true;
      if (!runAbortController.signal.aborted) {
        runAbortController.abort("run-stopped");
      }
      await currentAgentRun.stop();
      await donePromise.catch(() => {});
    };
    const tracked: TrackedActiveRun = {
      projectId,
      runId,
      report,
      agentRun: currentAgentRun,
      stopped: false,
      done: donePromise,
      stop,
    };

    const onExternalAbort = () => {
      tracked.stopped = true;
      if (!runAbortController.signal.aborted) {
        runAbortController.abort(options.signal?.reason ?? "aborted");
      }
      void currentAgentRun.stop().catch(() => {});
    };
    if (options.signal) {
      if (options.signal.aborted) {
        onExternalAbort();
      } else {
        options.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const persistDirectionOutcome = async (
      brief: ProjectDirectionBrief,
      overviewSummary?: string,
    ): Promise<void> => {
      await withProjectLock(projectDir, async () => {
        const latestProject = await readProject(projectDir);
        const now = brief.resolvedAt ?? brief.createdAt;
        const updatedProject = updateProjectMeta(
          latestProject,
          {
            ...(overviewSummary !== undefined ? { overviewSummary } : {}),
            directionBrief: brief,
            suggestedQuestions: null,
          },
          now,
        );
        await writeProject(projectDir, updatedProject);
        await regenerateDraftMarkdown(projectDir, updatedProject, now);
      });
    };

    const done: Promise<V2RunOutcome> = (async (): Promise<V2RunOutcome> => {
      let runError: string | undefined;
      let cutShort = false;
      try {
        await currentAgentRun.done;
      } catch (err) {
        if (err instanceof RunCutShort) {
          cutShort = true;
          runError = err.message;
        } else {
          runError = err instanceof Error ? err.message : String(err);
        }
      }

      if (tracked.stopped || runAbortController.signal.aborted) {
        return {
          runId,
          kind: "direction",
          agentProgram: choice.agentProgram,
          model: choice.model,
          stopped: true,
          executedCheckCount: 0,
        };
      }

      let validation: DirectionProposalValidationResult = {
        validQuestions: [],
        itemErrors: [],
      };

      if (runError === undefined || cutShort) {
        try {
          validation = await readAndValidateDirectionProposal(projectDir, disposableStagingDir, sources, csvProfiles);

          const withinDeadline = options.deadlineMs === undefined || Date.now() < options.deadlineMs;
          if (
            !cutShort &&
            validation.itemErrors.length > 0 &&
            !tracked.stopped &&
            !runAbortController.signal.aborted &&
            withinDeadline
          ) {
            const turn1Validation = validation;
            let turn1ProposalRaw: string | undefined;
            if (turn1Validation.validQuestions.length > 0) {
              try {
                const pPath = await resolveNonSymlinkFileInside(disposableStagingDir, PROPOSAL_FILE, PROPOSAL_FILE);
                turn1ProposalRaw = await readFile(pPath, "utf8");
              } catch {
                turn1ProposalRaw = undefined;
              }
            }

            report.progress = `Refining ${validation.itemErrors.length} direction question issue(s)`;
            this.emit("changed", projectId);
            const repairLogFile = path.join(
              disposableStagingDir,
              `run-repair-${randomBytes(4).toString("hex")}.log`,
            );
            await initVerifiedLogFile(repairLogFile);

            if (tracked.stopped || runAbortController.signal.aborted) {
              return {
                runId,
                kind: "direction",
                agentProgram: choice.agentProgram,
                model: choice.model,
                stopped: true,
                executedCheckCount: 0,
              };
            }

            if (options.deadlineMs === undefined || Date.now() < options.deadlineMs) {
              const repairInstruction = buildDirectionRepairPrompt(
                stagingRelDir,
                validation.itemErrors,
                originalInstruction,
              );
              const repairRequest: RunRequest = {
                boardFolder: disposableWorkDir,
                instruction: repairInstruction,
                model: choice.model,
                ...(choice.effort !== undefined ? { effort: choice.effort } : {}),
                runLogFile: repairLogFile,
                packageCacheFolder: this.packageCacheFolder,
                pythonsFolder: this.pythonsFolder,
                uvPath: this.uvPath,
                ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
                extraWritableFolders: [disposableStagingDir],
                webAccess: false,
                disableHotSpare: true,
              };
              const repairRun = program.startRun(repairRequest, (message: string) => {
                const cleaned = cleanWorkerProgress(message, report.kind);
                if (cleaned.length === 0) return;
                report.progress = cleaned;
                this.emit("changed", projectId);
              });
              currentAgentRun = repairRun;
              tracked.agentRun = repairRun;
              let repairFailed = false;
              try {
                await repairRun.done;
              } catch (err) {
                repairFailed = true;
                if (err instanceof RunCutShort) {
                  cutShort = true;
                  runError = err.message;
                } else if (!tracked.stopped && !runAbortController.signal.aborted) {
                  runError = err instanceof Error ? err.message : String(err);
                }
              }

              if (tracked.stopped || runAbortController.signal.aborted) {
                return {
                  runId,
                  kind: "direction",
                  agentProgram: choice.agentProgram,
                  model: choice.model,
                  stopped: true,
                  executedCheckCount: 0,
                };
              }

              const postRepair = await readAndValidateDirectionProposal(
                projectDir,
                disposableStagingDir,
                sources,
                csvProfiles,
              ).catch((): DirectionProposalValidationResult => ({ validQuestions: [], itemErrors: [] }));

              if (
                turn1Validation.validQuestions.length > 0 &&
                (repairFailed ||
                  (postRepair.validQuestions.length < turn1Validation.validQuestions.length &&
                    postRepair.itemErrors.length > 0))
              ) {
                if (turn1ProposalRaw !== undefined) {
                  await writeFile(path.join(disposableStagingDir, PROPOSAL_FILE), turn1ProposalRaw, "utf8").catch(
                    () => {},
                  );
                }
                validation = turn1Validation;
                runError = undefined;
              } else {
                validation = postRepair;
                if (
                  !repairFailed &&
                  (postRepair.validQuestions.length > 0 || postRepair.itemErrors.length === 0)
                ) {
                  runError = undefined;
                }
              }
            }
          }
        } catch (err) {
          if (!tracked.stopped && !runAbortController.signal.aborted) {
            runError = err instanceof Error ? err.message : String(err);
          }
        }
      }

      if (tracked.stopped || runAbortController.signal.aborted) {
        return {
          runId,
          kind: "direction",
          agentProgram: choice.agentProgram,
          model: choice.model,
          stopped: true,
          executedCheckCount: 0,
        };
      }

      const now = new Date().toISOString();
      const latestQuestionIsBlank = (await readProject(projectDir).catch(() => project)).question.trim().length === 0;
      if (validation.validQuestions.length >= 1 && (runError === undefined || cutShort)) {
        const directionBrief: ProjectDirectionBrief = {
          status: "awaiting-user",
          questions: validation.validQuestions,
          createdAt: now,
        };
        try {
          await persistDirectionOutcome(directionBrief, validation.overviewSummary);
        } catch (err) {
          if (err instanceof ProjectNotFoundError) {
            return {
              runId,
              kind: "direction",
              agentProgram: choice.agentProgram,
              model: choice.model,
              stopped: true,
              executedCheckCount: 0,
            };
          }
          return {
            runId,
            kind: "direction",
            agentProgram: choice.agentProgram,
            model: choice.model,
            stopped: false,
            executedCheckCount: 0,
            error: err instanceof Error ? err.message : String(err),
          };
        }
        return {
          runId,
          kind: "direction",
          agentProgram: choice.agentProgram,
          model: choice.model,
          stopped: false,
          executedCheckCount: 0,
          directionBrief,
        };
      }

      // Clean 0-question result on a typed question: question is already specific enough -> hand off directly to intake with no error.
      if (
        !latestQuestionIsBlank &&
        validation.validQuestions.length === 0 &&
        validation.itemErrors.length === 0 &&
        runError === undefined
      ) {
        const skippedBrief: ProjectDirectionBrief = {
          status: "skipped",
          questions: [],
          resolvedBy: "full-auto",
          createdAt: now,
          resolvedAt: now,
        };
        try {
          await persistDirectionOutcome(skippedBrief, validation.overviewSummary);
        } catch (err) {
          if (err instanceof ProjectNotFoundError) {
            return {
              runId,
              kind: "direction",
              agentProgram: choice.agentProgram,
              model: choice.model,
              stopped: true,
              executedCheckCount: 0,
            };
          }
          return {
            runId,
            kind: "direction",
            agentProgram: choice.agentProgram,
            model: choice.model,
            stopped: false,
            executedCheckCount: 0,
            directionBrief: skippedBrief,
            error: err instanceof Error ? err.message : String(err),
          };
        }
        return {
          runId,
          kind: "direction",
          agentProgram: choice.agentProgram,
          model: choice.model,
          stopped: false,
          executedCheckCount: 0,
          directionBrief: skippedBrief,
        };
      }

      // 0 valid questions after repair OR error: record skipped brief so route cleanly falls back to intake.
      const skippedBrief: ProjectDirectionBrief = {
        status: "skipped",
        questions: [],
        resolvedBy: "full-auto",
        createdAt: now,
        resolvedAt: now,
      };
      const effectiveError =
        runError ??
        (validation.itemErrors.length > 0
          ? validation.itemErrors.map((e) => e.error).join("; ")
          : "Direction check did not produce any valid file-grounded questions.");
      try {
        await persistDirectionOutcome(skippedBrief, validation.overviewSummary);
      } catch (err) {
        if (!(err instanceof ProjectNotFoundError)) {
          return {
            runId,
            kind: "direction",
            agentProgram: choice.agentProgram,
            model: choice.model,
            stopped: false,
            executedCheckCount: 0,
            directionBrief: skippedBrief,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }
      return {
        runId,
        kind: "direction",
        agentProgram: choice.agentProgram,
        model: choice.model,
        stopped: false,
        executedCheckCount: 0,
        directionBrief: skippedBrief,
        error: effectiveError,
      };
    })().finally(async () => {
      if (options.signal) {
        options.signal.removeEventListener("abort", onExternalAbort);
      }
      await rm(disposableWorkDir, { recursive: true, force: true }).catch(() => {});
      const projectRuns = this.activeRuns.get(projectId);
      if (projectRuns?.has(runId)) {
        projectRuns.delete(runId);
        if (projectRuns.size === 0) {
          this.activeRuns.delete(projectId);
        }
        this.emit("changed", projectId);
      }
    });

    donePromise = done;
    tracked.done = done;

    let projectMap = this.activeRuns.get(projectId);
    if (!projectMap) {
      projectMap = new Map();
      this.activeRuns.set(projectId, projectMap);
    }
    projectMap.set(runId, tracked);
    this.emit("changed", projectId);

    return {
      runId,
      report: { ...report },
      done,
      stop,
    };
  }

  async startIntakeRun(
    projectId: string,
    projectDir: string,
    requestedChoice?: AgentProgramChoice,
    options?: V2RunControlOptions & { questionId?: string },
  ): Promise<V2LaunchedRun> {
    const project = await readProject(projectDir);
    const beforeHashes = await readOnDiskCheckHashes(projectDir, project);
    const beforeEval = evaluateProject(project, beforeHashes);
    const qCtx = resolveRunQuestionContext(project, beforeEval, options?.questionId);
    const sources = await inspectSourcesQuick(projectDir, { fetchedSources: project.fetchedSources ?? [] });
    const { profiles: csvProfiles } = await profileProjectCsvSources(projectDir, sources);
    const sourceNames = sources.map((s) => s.name);
    const guidance = project.guidance ?? [];
    const rejectedNotes = extractRejectedChangeNotes(project.trackedChanges);
    const { program, choice } = this.resolveProgramChoice(requestedChoice);
    const basePrompt = createIntakePrompt(qCtx.activeQuestionText, project.scopeNotes, sourceNames, {
      csvProfiles,
      guidance,
      rejectedNotes,
      ...(qCtx.activeQuestion !== undefined ? { activeQuestion: qCtx.activeQuestion } : {}),
      ...(qCtx.otherQuestions.length > 0 ? { otherQuestions: qCtx.otherQuestions } : {}),
      ...(qCtx.otherQuestions.length > 0 && qCtx.existingFindings.length > 0
        ? { existingFindings: qCtx.existingFindings }
        : {}),
      ...(qCtx.otherQuestions.length > 0 && qCtx.reusableChecks.length > 0
        ? { reusableChecks: qCtx.reusableChecks }
        : {}),
    });
    const hasLocalDataSources = csvProfiles.length > 0 || sources.some((s) => s.kind !== "pdf");
    const requireFigureForRun = hasLocalDataSources ? this.requireFigure : false;
    const isBlankQuestionIntake = sources.length > 0 && qCtx.activeQuestionText.length === 0;
    const allowedExistingClaimIds = resolveAllowedExistingClaimIds(
      project,
      qCtx.activeQuestionId,
      options?.questionId,
      options?.allowedExistingClaimIds,
    );

    return this.launchRun({
      projectId,
      projectDir,
      kind: "intake",
      label: qCtx.activeQuestionText.length === 0 ? "Inspect sources" : "Initial source intake",
      program,
      choice,
      webAccess: false,
      requireFigure: requireFigureForRun,
      isBlankQuestionIntake,
      expectedQuestion: qCtx.activeQuestionText,
      ...(options?.questionId !== undefined ? { questionId: qCtx.activeQuestionId } : {}),
      ...(allowedExistingClaimIds !== undefined ? { allowedExistingClaimIds } : {}),
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      ...(options?.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
      ...(options?.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
      ...(options?.maxCheckExecutions !== undefined ? { maxCheckExecutions: options.maxCheckExecutions } : {}),
      buildPrompt: (stagingRelDir) =>
        buildStagingProtocolInstructions(
          stagingRelDir,
          basePrompt,
          sources.length > 0 ? `Source summaries (JSON):\n${JSON.stringify(sources, null, 2)}` : undefined,
          {
            ...(this.pythonCommand !== undefined ? { pythonPath: this.pythonCommand } : {}),
            requireFigure: requireFigureForRun,
          },
        ),
    });
  }

  async startOrchestratedIntakeRun(
    projectId: string,
    projectDir: string,
    requestedChoice?: AgentProgramChoice,
    options?: StartOrchestratedIntakeRunOptions,
  ): Promise<V2LaunchedRun> {
    if (this.isClosed) {
      throw new Error("V2AgentRunner is closed and cannot launch new runs");
    }
    if (options?.signal?.aborted) {
      throw new CheckAbortedError("Orchestrated intake run aborted before launch");
    }
    if (options?.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
      throw new CheckAbortedError("Orchestrated intake run deadline reached before launch");
    }

    const project = await readProject(projectDir);
    const sources = await inspectSourcesQuick(projectDir, { fetchedSources: project.fetchedSources ?? [] });
    const { profiles: csvProfiles } = await profileProjectCsvSources(projectDir, sources);

    if (options?.signal?.aborted || (options?.deadlineMs !== undefined && Date.now() >= options.deadlineMs)) {
      throw new CheckAbortedError("Orchestrated intake run aborted before launch");
    }

    const beforeHashes = await readOnDiskCheckHashes(projectDir, project);
    const beforeEval = evaluateProject(project, beforeHashes);
    const qCtx = resolveRunQuestionContext(project, beforeEval, options?.questionId);

    if (sources.length === 0 || qCtx.activeQuestionText.length === 0) {
      return this.startIntakeRun(projectId, projectDir, requestedChoice, options);
    }

    const sourceNames = sources.map((s) => s.name);
    const guidance = project.guidance ?? [];
    const rejectedNotes = extractRejectedChangeNotes(project.trackedChanges);
    const rejectedNoteStrings = rejectedNotes.map((n) => `${n.kind} on ${n.claimId}: ${n.resolutionNote}`);
    const { program, choice } = this.resolveProgramChoice(requestedChoice);
    const questionAtLaunch = qCtx.activeQuestionText;
    const hasLocalDataSources = csvProfiles.length > 0 || sources.some((s) => s.kind !== "pdf");
    const requireFigureForRun = hasLocalDataSources ? this.requireFigure : false;
    const sourcesSummaryText = sources.length > 0 ? `Source summaries (JSON):\n${JSON.stringify(sources, null, 2)}` : undefined;

    const runId = generateValidId("orchestrate");
    const scratchParent = this.scratchRootFolder ?? (await ensureV2CheckRunsRoot());
    if (this.scratchRootFolder !== undefined) {
      await mkdir(scratchParent, { recursive: true });
    }
    await mkdir(this.packageCacheFolder, { recursive: true });
    await mkdir(this.pythonsFolder, { recursive: true });

    const disposableDirs = new Set<string>();
    const liveAgentRuns = new Set<AgentRun>();
    const waveAbortController = new AbortController();

    const createSubWorkspace = async (
      prefix: string,
      subRunId: string,
      wsOptions?: { includeSources?: boolean },
    ): Promise<{
      workDir: string;
      stagingDir: string;
      stagingRelDir: string;
      runLogFile: string;
    }> => {
      const workDir = await realpath(await mkdtemp(path.join(scratchParent, prefix)));
      disposableDirs.add(workDir);
      const stagingRelDir = `${WORK_RUNS_REL_DIR}/${subRunId}`;
      const stagingDir = path.join(workDir, WORK_RUNS_REL_DIR, subRunId);
      const runLogFile = path.join(stagingDir, RUN_LOG_FILE);
      await populateDisposableWorkspace(projectDir, workDir, wsOptions);
      await mkdir(path.join(stagingDir, SCRIPTS_SUBDIR), { recursive: true });
      await initVerifiedRunLogFile(stagingDir, runLogFile);
      return { workDir, stagingDir, stagingRelDir, runLogFile };
    };

    const report: V2ActiveRunReport = {
      id: runId,
      kind: "orchestrate",
      label: "Investigating in parallel",
      questionId: qCtx.activeQuestionId,
      agentProgram: choice.agentProgram,
      model: choice.model,
      startedAt: new Date().toISOString(),
      progress: "Planning parallel workstreams…",
      workers: [],
    };

    const author: AuthorStamp = {
      actor: "agent",
      agentProgram: choice.agentProgram,
      model: choice.model,
    };

    let plannerWs: { workDir: string; stagingDir: string; stagingRelDir: string; runLogFile: string };
    let plannerAgentRun: AgentRun;
    try {
      plannerWs = await createSubWorkspace("deep-dive-v2-orchestrate-", runId);
      if (options?.signal?.aborted || (options?.deadlineMs !== undefined && Date.now() >= options.deadlineMs)) {
        throw new CheckAbortedError("Orchestrated intake run aborted during workspace setup");
      }

      const planPrompt = createOrchestratorPlanPrompt(project, sources, csvProfiles, rejectedNoteStrings, {
        ...(qCtx.activeQuestion !== undefined ? { activeQuestion: qCtx.activeQuestion } : {}),
        ...(qCtx.otherQuestions.length > 0 ? { otherQuestions: qCtx.otherQuestions } : {}),
        ...(qCtx.otherQuestions.length > 0 && qCtx.existingFindings.length > 0
          ? { existingFindings: qCtx.existingFindings }
          : {}),
        ...(qCtx.otherQuestions.length > 0 && qCtx.reusableChecks.length > 0
          ? { reusableChecks: qCtx.reusableChecks }
          : {}),
        runtimeDescription: describeV2PythonRuntime(),
      });
      const plannerInstruction = buildOrchestratorPlanProtocolInstructions(plannerWs.stagingRelDir, planPrompt);
      const plannerRequest: RunRequest = {
        boardFolder: plannerWs.workDir,
        instruction: plannerInstruction,
        model: choice.model,
        ...(choice.effort !== undefined ? { effort: choice.effort } : {}),
        runLogFile: plannerWs.runLogFile,
        packageCacheFolder: this.packageCacheFolder,
        pythonsFolder: this.pythonsFolder,
        uvPath: this.uvPath,
        ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
        extraWritableFolders: [plannerWs.stagingDir],
        webAccess: false,
        disableHotSpare: true,
      };

      plannerAgentRun = program.startRun(plannerRequest, (message: string) => {
        const cleaned = cleanWorkerProgress(message);
        if (cleaned.length === 0) return;
        report.progress = cleaned;
        this.emit("changed", projectId);
      });
      liveAgentRuns.add(plannerAgentRun);
    } catch (err) {
      await Promise.allSettled([...disposableDirs].map((dir) => rm(dir, { recursive: true, force: true })));
      throw err;
    }

    let donePromise: Promise<V2RunOutcome> = Promise.resolve({
      runId,
      kind: "orchestrate",
      agentProgram: choice.agentProgram,
      model: choice.model,
      stopped: true,
      executedCheckCount: 0,
    });

    const stopAllLiveRuns = async (): Promise<void> => {
      const snapshot = Array.from(liveAgentRuns);
      await Promise.allSettled(snapshot.map((r) => r.stop()));
    };

    const stop = async (): Promise<void> => {
      tracked.stopped = true;
      if (!waveAbortController.signal.aborted) {
        waveAbortController.abort("run-stopped");
      }
      await stopAllLiveRuns();
      await donePromise.catch(() => {});
    };

    const tracked: TrackedActiveRun = {
      projectId,
      runId,
      report,
      agentRun: plannerAgentRun,
      stopped: false,
      done: donePromise,
      stop,
    };

    const onExternalAbort = () => {
      tracked.stopped = true;
      if (!waveAbortController.signal.aborted) {
        waveAbortController.abort(options?.signal?.reason ?? "aborted");
      }
      void stopAllLiveRuns();
    };
    if (options?.signal) {
      if (options.signal.aborted) {
        onExternalAbort();
      } else {
        options.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    if (options?.deadlineMs !== undefined) {
      const remainingMs = Math.max(1, options.deadlineMs - Date.now());
      deadlineTimer = setTimeout(() => {
        tracked.stopped = true;
        if (!waveAbortController.signal.aborted) {
          waveAbortController.abort("deadline-reached");
        }
        void stopAllLiveRuns();
      }, remainingMs);
      deadlineTimer.unref?.();
    }

    const allowedExistingClaimIds = resolveAllowedExistingClaimIds(
      project,
      qCtx.activeQuestionId,
      options?.questionId,
      options?.allowedExistingClaimIds,
    );

    const runIngestOptionsBase = {
      pythonsFolder: this.pythonsFolder,
      uvPath: this.uvPath,
      sandboxMode: this.sandboxMode,
      ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
      ...(this.pythonCommand !== undefined ? { pythonCommand: this.pythonCommand } : {}),
      ...(this.resolvePythonEnv !== undefined ? { resolvePythonEnv: this.resolvePythonEnv } : {}),
      signal: waveAbortController.signal,
      expectedQuestion: questionAtLaunch,
      questionId: qCtx.activeQuestionId,
      ...(options?.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
      ...(options?.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
      ...(allowedExistingClaimIds !== undefined ? { allowedExistingClaimIds } : {}),
    };

    const runSingleFallbackIntake = async (): Promise<V2RunOutcome> => {
      report.progress = "Running standard intake analysis…";
      this.emit("changed", projectId);

      const fallbackRunId = generateValidId("intake");
      const fallbackWs = await createSubWorkspace("deep-dive-v2-agent-", fallbackRunId);
      if (tracked.stopped || waveAbortController.signal.aborted) {
        return {
          runId,
          kind: "orchestrate",
          agentProgram: choice.agentProgram,
          model: choice.model,
          stopped: true,
          executedCheckCount: 0,
        };
      }

      const basePrompt = createIntakePrompt(qCtx.activeQuestionText, project.scopeNotes, sourceNames, {
        csvProfiles,
        guidance,
        rejectedNotes,
        ...(qCtx.activeQuestion !== undefined ? { activeQuestion: qCtx.activeQuestion } : {}),
        ...(qCtx.otherQuestions.length > 0 ? { otherQuestions: qCtx.otherQuestions } : {}),
        ...(qCtx.otherQuestions.length > 0 && qCtx.existingFindings.length > 0
          ? { existingFindings: qCtx.existingFindings }
          : {}),
        ...(qCtx.otherQuestions.length > 0 && qCtx.reusableChecks.length > 0
          ? { reusableChecks: qCtx.reusableChecks }
          : {}),
      });
      const fallbackInstruction = buildStagingProtocolInstructions(
        fallbackWs.stagingRelDir,
        basePrompt,
        sourcesSummaryText,
        {
          ...(this.pythonCommand !== undefined ? { pythonPath: this.pythonCommand } : {}),
          requireFigure: requireFigureForRun,
        },
      );
      const fallbackRequest: RunRequest = {
        boardFolder: fallbackWs.workDir,
        instruction: fallbackInstruction,
        model: choice.model,
        ...(choice.effort !== undefined ? { effort: choice.effort } : {}),
        runLogFile: fallbackWs.runLogFile,
        packageCacheFolder: this.packageCacheFolder,
        pythonsFolder: this.pythonsFolder,
        uvPath: this.uvPath,
        ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
        extraWritableFolders: [fallbackWs.stagingDir],
        webAccess: false,
        disableHotSpare: true,
      };

      const fallbackRun = program.startRun(fallbackRequest, (message: string) => {
        const cleaned = cleanWorkerProgress(message);
        if (cleaned.length === 0) return;
        report.progress = cleaned;
        this.emit("changed", projectId);
      });
      liveAgentRuns.add(fallbackRun);
      tracked.agentRun = fallbackRun;

      let fallbackRunError: string | undefined;
      let fallbackCutShort = false;
      try {
        await fallbackRun.done;
      } catch (err) {
        if (err instanceof RunCutShort) {
          fallbackCutShort = true;
          fallbackRunError = err.message;
        } else {
          fallbackRunError = err instanceof Error ? err.message : String(err);
        }
      } finally {
        liveAgentRuns.delete(fallbackRun);
      }

      if (tracked.stopped || waveAbortController.signal.aborted) {
        return {
          runId,
          kind: "orchestrate",
          agentProgram: choice.agentProgram,
          model: choice.model,
          stopped: true,
          executedCheckCount: 0,
        };
      }
      if (fallbackRunError !== undefined && !fallbackCutShort) {
        return {
          runId,
          kind: "orchestrate",
          agentProgram: choice.agentProgram,
          model: choice.model,
          stopped: false,
          executedCheckCount: 0,
          error: fallbackRunError,
        };
      }

      try {
        report.progress = "Validating and executing proposed checks";
        this.emit("changed", projectId);
        const ingestion = await ingestAgentProposal(projectDir, fallbackRunId, author, {
          ...runIngestOptionsBase,
          stagingDir: fallbackWs.stagingDir,
          requireFigure: requireFigureForRun,
          ...(options?.maxCheckExecutions !== undefined ? { maxCheckExecutions: options.maxCheckExecutions } : {}),
        });
        if (!tracked.stopped && !waveAbortController.signal.aborted) {
          await options?.onWorkerIngested?.(ingestion);
        }
        return {
          runId,
          kind: "orchestrate",
          agentProgram: choice.agentProgram,
          model: choice.model,
          stopped: false,
          ingestion,
          executedCheckCount: ingestion.executedCheckCount,
          ...(fallbackRunError !== undefined ? { error: fallbackRunError } : {}),
        };
      } catch (err) {
        if (err instanceof CheckAbortedError || tracked.stopped || waveAbortController.signal.aborted) {
          return {
            runId,
            kind: "orchestrate",
            agentProgram: choice.agentProgram,
            model: choice.model,
            stopped: true,
            executedCheckCount: err instanceof CheckAbortedError ? (err.executedCheckCount ?? 0) : 0,
          };
        }
        return {
          runId,
          kind: "orchestrate",
          agentProgram: choice.agentProgram,
          model: choice.model,
          stopped: false,
          executedCheckCount: 0,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    };

    const done: Promise<V2RunOutcome> = (async (): Promise<V2RunOutcome> => {
      // Stage 1: Wait for Orchestrator planning turn.
      let plannerError: string | undefined;
      let plannerCutShort = false;
      try {
        await plannerAgentRun.done;
      } catch (err) {
        if (err instanceof RunCutShort) {
          plannerCutShort = true;
          plannerError = err.message;
        } else {
          plannerError = err instanceof Error ? err.message : String(err);
        }
      } finally {
        liveAgentRuns.delete(plannerAgentRun);
      }

      if (tracked.stopped || waveAbortController.signal.aborted) {
        return {
          runId,
          kind: "orchestrate",
          agentProgram: choice.agentProgram,
          model: choice.model,
          stopped: true,
          executedCheckCount: 0,
        };
      }

      let parsedPlanRaw: unknown;
      let hasReadableProposal = false;
      if (plannerError === undefined || plannerCutShort) {
        try {
          const proposalPath = await resolveNonSymlinkFileInside(plannerWs.stagingDir, PROPOSAL_FILE, PROPOSAL_FILE);
          parsedPlanRaw = JSON.parse(await readFile(proposalPath, "utf8"));
          hasReadableProposal = true;
        } catch {
          hasReadableProposal = false;
        }
      }

      const planResult = hasReadableProposal
        ? parseOrchestratorPlan(parsedPlanRaw, { hasTabularSources: hasLocalDataSources })
        : ({ kind: "fallback", reason: plannerError ?? "Planner produced no readable proposal.json" } as const);

      // Case A: Agent returned direct checks/changes (e.g. FakeAgentProgram tests or direct single-turn reply).
      if (planResult.kind === "direct-proposal") {
        try {
          report.progress = "Validating and executing proposed checks";
          this.emit("changed", projectId);
          const ingestion = await ingestAgentProposal(projectDir, runId, author, {
            ...runIngestOptionsBase,
            stagingDir: plannerWs.stagingDir,
            requireFigure: requireFigureForRun,
            ...(options?.maxCheckExecutions !== undefined ? { maxCheckExecutions: options.maxCheckExecutions } : {}),
          });
          if (!tracked.stopped && !waveAbortController.signal.aborted) {
            await options?.onWorkerIngested?.(ingestion);
          }
          return {
            runId,
            kind: "orchestrate",
            agentProgram: choice.agentProgram,
            model: choice.model,
            stopped: false,
            ingestion,
            executedCheckCount: ingestion.executedCheckCount,
            ...(plannerError !== undefined ? { error: plannerError } : {}),
          };
        } catch (err) {
          if (err instanceof CheckAbortedError || tracked.stopped || waveAbortController.signal.aborted) {
            return {
              runId,
              kind: "orchestrate",
              agentProgram: choice.agentProgram,
              model: choice.model,
              stopped: true,
              executedCheckCount: err instanceof CheckAbortedError ? (err.executedCheckCount ?? 0) : 0,
            };
          }
          return {
            runId,
            kind: "orchestrate",
            agentProgram: choice.agentProgram,
            model: choice.model,
            stopped: false,
            executedCheckCount: 0,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }

      // Case B: Planner failed or did not return 2–4 valid workstreams -> seamless single-agent intake fallback.
      if (planResult.kind !== "plan") {
        return runSingleFallbackIntake();
      }

      // Case C: Parallel wave execution across 2–4 workstreams.
      const workstreams = planResult.workstreams;
      const workerItems: V2WorkerProgressItem[] = workstreams.map((ws) => ({
        id: ws.id,
        title: ws.title,
        status: "queued",
      }));
      report.workers = workerItems;
      report.progress = `Running ${workstreams.length} parallel workers…`;
      this.emit("changed", projectId);

      // Seed reserved check/claim IDs from current project state to prevent sibling collisions.
      const latestAtWaveStart = await readProject(projectDir);
      const reservedCheckIds = new Set<string>(Object.keys(latestAtWaveStart.checks));
      const reservedClaimIds = new Set<string>(latestAtWaveStart.claims.map((c) => c.id));
      for (const chg of latestAtWaveStart.trackedChanges) {
        if (chg.kind === "add-claim" && chg.status === "pending") {
          reservedClaimIds.add(chg.claimId);
        }
      }

      interface WorkerOutcome {
        ingestion?: IngestAgentProposalResult;
        error?: string;
        stopped?: boolean;
        executedCheckCount: number;
      }

      let completedWorkers = 0;
      let totalExecutedChecks = 0;
      const sharedCheckBudget = new SharedCheckBudget(options?.maxCheckExecutions);

      const settledWorkers = await runWithConcurrency(
        workstreams,
        MAX_CONCURRENT_WORKERS,
        async (ws, idx): Promise<WorkerOutcome> => {
          workerItems[idx] = {
            id: ws.id,
            title: ws.title,
            status: "running",
            progress: "Starting…",
          };
          this.emit("changed", projectId);

          try {
            const workerRunId = generateValidId(`worker-${ws.id}`);
            const workerWs = await createSubWorkspace("deep-dive-v2-worker-", workerRunId);

            if (tracked.stopped || waveAbortController.signal.aborted) {
              workerItems[idx] = { id: ws.id, title: ws.title, status: "stopped" };
              this.emit("changed", projectId);
              return { stopped: true, executedCheckCount: 0 };
            }

            const workerRequireFigure = ws.kind !== "papers" && hasLocalDataSources ? this.requireFigure : false;
            const workerPrompt = createWorkerTaskPrompt(project, ws, workstreams, sourceNames, {
              csvProfiles,
              guidance,
              rejectedNotes,
              ...(qCtx.activeQuestion !== undefined ? { activeQuestion: qCtx.activeQuestion } : {}),
              ...(qCtx.otherQuestions.length > 0 ? { otherQuestions: qCtx.otherQuestions } : {}),
              ...(qCtx.otherQuestions.length > 0 && qCtx.existingFindings.length > 0
                ? { existingFindings: qCtx.existingFindings }
                : {}),
              ...(qCtx.otherQuestions.length > 0 && qCtx.reusableChecks.length > 0
                ? { reusableChecks: qCtx.reusableChecks }
                : {}),
            });
            const workerInstruction = buildStagingProtocolInstructions(
              workerWs.stagingRelDir,
              workerPrompt,
              sourcesSummaryText,
              {
                ...(this.pythonCommand !== undefined ? { pythonPath: this.pythonCommand } : {}),
                requireFigure: workerRequireFigure,
              },
            );

            let lastProgressEmitAt = 0;
            const workerTurnResult = await this.runWorkerWithPreflightRepair({
              projectId,
              projectDir,
              workDir: workerWs.workDir,
              stagingDir: workerWs.stagingDir,
              stagingRelDir: workerWs.stagingRelDir,
              runLogFile: workerWs.runLogFile,
              instruction: workerInstruction,
              program,
              choice,
              runKind: report.kind,
              isStopped: () => tracked.stopped,
              signal: waveAbortController.signal,
              ...(options?.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
              liveAgentRuns,
              onProgress: (cleaned) => {
                const current = workerItems[idx];
                if (!current || current.status !== "running") return;
                current.progress = cleaned;
                const nowMs = Date.now();
                if (nowMs - lastProgressEmitAt >= 250) {
                  lastProgressEmitAt = nowMs;
                  this.emit("changed", projectId);
                }
              },
              onRepairStart: () => {
                const current = workerItems[idx];
                if (current && current.status === "running") {
                  current.progress = "Repairing proposal…";
                  this.emit("changed", projectId);
                }
              },
              preflightOptions: {
                ...(options?.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
                ...(allowedExistingClaimIds !== undefined ? { allowedExistingClaimIds } : {}),
              },
              dedup: {
                workstreamId: ws.id,
                reservedCheckIds,
                reservedClaimIds,
              },
            });

            if (workerTurnResult.stopped) {
              workerItems[idx] = { id: ws.id, title: ws.title, status: "stopped" };
              this.emit("changed", projectId);
              return { stopped: true, executedCheckCount: 0 };
            }

            if (workerTurnResult.fatalTurn1Error !== undefined) {
              workerItems[idx] = {
                id: ws.id,
                title: ws.title,
                status: "failed",
                error: workerTurnResult.fatalTurn1Error,
              };
              this.emit("changed", projectId);
              return { error: workerTurnResult.fatalTurn1Error, executedCheckCount: 0 };
            }

            const currentItem = workerItems[idx];
            if (currentItem && currentItem.status === "running") {
              currentItem.progress = "Validating and executing checks…";
              this.emit("changed", projectId);
            }

            const workerIngestion = await ingestAgentProposal(projectDir, workerRunId, author, {
              ...runIngestOptionsBase,
              stagingDir: workerWs.stagingDir,
              requireFigure: workerRequireFigure,
              sharedCheckBudget,
              suppressAnswerSummary: true,
            });
            totalExecutedChecks += workerIngestion.executedCheckCount;

            if (!tracked.stopped && !waveAbortController.signal.aborted) {
              await options?.onWorkerIngested?.(workerIngestion);
            }

            completedWorkers += 1;
            workerItems[idx] = {
              id: ws.id,
              title: ws.title,
              status: "done",
              findingsAdded: workerIngestion.addedChangeIds.length,
              checksAdded: workerIngestion.addedCheckIds.length,
            };
            report.progress = `${completedWorkers} of ${workstreams.length} complete`;
            this.emit("changed", projectId);

            return {
              ingestion: workerIngestion,
              executedCheckCount: workerIngestion.executedCheckCount,
            };
          } catch (err) {
            if (err instanceof CheckAbortedError || tracked.stopped || waveAbortController.signal.aborted) {
              const execCount = err instanceof CheckAbortedError ? (err.executedCheckCount ?? 0) : 0;
              totalExecutedChecks += execCount;
              workerItems[idx] = { id: ws.id, title: ws.title, status: "stopped" };
              this.emit("changed", projectId);
              return { stopped: true, executedCheckCount: execCount };
            }
            const errMsg = err instanceof Error ? err.message : String(err);
            workerItems[idx] = { id: ws.id, title: ws.title, status: "failed", error: errMsg };
            this.emit("changed", projectId);
            return { error: errMsg, executedCheckCount: 0 };
          }
        },
        {
          signal: waveAbortController.signal,
          isRateLimitResult: (out) => out.error !== undefined && isRateLimitError(out.error),
          onSkipped: (ws, idx): WorkerOutcome => {
            workerItems[idx] = { id: ws.id, title: ws.title, status: "stopped" };
            this.emit("changed", projectId);
            return { stopped: true, executedCheckCount: 0 };
          },
        },
      );

      if (tracked.stopped || waveAbortController.signal.aborted) {
        for (let i = 0; i < workerItems.length; i += 1) {
          const item = workerItems[i]!;
          if (item.status === "queued" || item.status === "running") {
            workerItems[i] = { id: item.id, title: item.title, status: "stopped" };
          }
        }
        this.emit("changed", projectId);
        return {
          runId,
          kind: "orchestrate",
          agentProgram: choice.agentProgram,
          model: choice.model,
          stopped: true,
          executedCheckCount: totalExecutedChecks,
        };
      }

      const allAddedCheckIds: string[] = [];
      const allAddedChangeIds: string[] = [];
      const allRejectedItems: ProposalItemError[] = [];
      let mergedOverviewSummary: string | undefined;
      let mergedAnswerSummary: string | undefined;
      let mergedSuggestedQuestions: string[] | undefined;
      let succeededWorkers = 0;
      const workerSummaries: Array<{ title: string; findingsAdded: number; checksAdded: number }> = [];
      const workerErrors: string[] = [];

      for (let i = 0; i < settledWorkers.length; i += 1) {
        const ws = workstreams[i]!;
        const settled = settledWorkers[i]!;
        if (settled.status === "rejected") {
          const msg = settled.reason instanceof Error ? settled.reason.message : String(settled.reason);
          workerErrors.push(`${ws.title}: ${msg}`);
          continue;
        }
        const outcome = settled.value;
        if (outcome.ingestion !== undefined) {
          succeededWorkers += 1;
          allAddedCheckIds.push(...outcome.ingestion.addedCheckIds);
          allAddedChangeIds.push(...outcome.ingestion.addedChangeIds);
          allRejectedItems.push(...outcome.ingestion.rejectedItems);
          if (mergedOverviewSummary === undefined && outcome.ingestion.overviewSummary !== undefined) {
            mergedOverviewSummary = outcome.ingestion.overviewSummary;
          }
          if (mergedSuggestedQuestions === undefined && outcome.ingestion.suggestedQuestions !== undefined) {
            mergedSuggestedQuestions = outcome.ingestion.suggestedQuestions;
          }
          workerSummaries.push({
            title: ws.title,
            findingsAdded: outcome.ingestion.addedChangeIds.length,
            checksAdded: outcome.ingestion.addedCheckIds.length,
          });
        } else if (outcome.error !== undefined) {
          workerErrors.push(`${ws.title}: ${outcome.error}`);
        }
      }

      if (succeededWorkers === 0) {
        return {
          runId,
          kind: "orchestrate",
          agentProgram: choice.agentProgram,
          model: choice.model,
          stopped: false,
          executedCheckCount: totalExecutedChecks,
          error: workerErrors.join("; ") || "All parallel workers failed.",
        };
      }

      const partialFailures =
        workerErrors.length > 0
          ? { succeeded: succeededWorkers, failed: workerErrors.length, errors: [...workerErrors] }
          : undefined;

      // Stage 3: Lightweight Synthesis Pass (no Python/checks) when >= 2 workers landed claims.
      const canRunSynthesis =
        !tracked.stopped &&
        !waveAbortController.signal.aborted &&
        succeededWorkers >= 2 &&
        allAddedChangeIds.length >= 2 &&
        (options?.deadlineMs === undefined || Date.now() < options.deadlineMs);

      let ranPreSynthesisRobustness = false;
      let synthesisError: string | undefined;
      if (canRunSynthesis) {
        await this.runAutoRobustnessBeforeSynthesis(projectDir, allAddedCheckIds, allAddedChangeIds, {
          signal: waveAbortController.signal,
          ...(options?.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
          onStart: () => {
            report.progress = "Running automatic robustness checks…";
            this.emit("changed", projectId);
          },
        });
        ranPreSynthesisRobustness = true;
        if (!tracked.stopped && !waveAbortController.signal.aborted) {
          report.progress = "Synthesizing findings across workers…";
          this.emit("changed", projectId);
          const synthResult = await this.runWaveSynthesisPass({
            projectDir,
            questionAtLaunch,
            activeQuestionId: qCtx.activeQuestionId,
            program,
            choice,
            workerSummaries,
            createSubWorkspace,
            liveAgentRuns,
            isAborted: () => tracked.stopped || waveAbortController.signal.aborted,
          });
          if (synthResult.answerSummary !== undefined) {
            mergedAnswerSummary = synthResult.answerSummary;
          }
          if (synthResult.synthesisError !== undefined) {
            synthesisError = synthResult.synthesisError;
          }
          if (synthResult.answerSummary === undefined && !tracked.stopped && !waveAbortController.signal.aborted) {
            await this.markQuestionAnswerStale(projectDir, qCtx.activeQuestionId, "synthesis-failed");
          }
          allAddedChangeIds.push(...synthResult.addedChangeIds);
        }
      } else if (!tracked.stopped && !waveAbortController.signal.aborted) {
        // Synthesis skipped after partial/single worker completion: never substitute a worker summary;
        // keep any prior Answer visibly marked out of date.
        await this.markQuestionAnswerStale(projectDir, qCtx.activeQuestionId, "synthesis-failed");
      }

      if (tracked.stopped || waveAbortController.signal.aborted) {
        return {
          runId,
          kind: "orchestrate",
          agentProgram: choice.agentProgram,
          model: choice.model,
          stopped: true,
          executedCheckCount: totalExecutedChecks,
          ...(ranPreSynthesisRobustness ? { ranPreSynthesisRobustness: true } : {}),
          ...(partialFailures !== undefined ? { partialFailures } : {}),
        };
      }

      const afterProject = await readProject(projectDir);
      const afterHashes = await readOnDiskCheckHashes(projectDir, afterProject);
      const afterEval = evaluateProject(afterProject, afterHashes);
      const mergedIngestion: IngestAgentProposalResult = {
        before: beforeEval,
        after: afterEval,
        diff: computeBriefingDiff(beforeEval, afterEval),
        addedCheckIds: allAddedCheckIds,
        addedChangeIds: allAddedChangeIds,
        executedCheckCount: totalExecutedChecks,
        rejectedItems: allRejectedItems,
        ...(mergedOverviewSummary !== undefined ? { overviewSummary: mergedOverviewSummary } : {}),
        ...(mergedSuggestedQuestions !== undefined ? { suggestedQuestions: mergedSuggestedQuestions } : {}),
        ...(mergedAnswerSummary !== undefined ? { answerSummary: mergedAnswerSummary } : {}),
      };

      return {
        runId,
        kind: "orchestrate",
        agentProgram: choice.agentProgram,
        model: choice.model,
        stopped: false,
        ingestion: mergedIngestion,
        executedCheckCount: totalExecutedChecks,
        ...(ranPreSynthesisRobustness ? { ranPreSynthesisRobustness: true } : {}),
        ...(partialFailures !== undefined ? { partialFailures } : {}),
        ...(synthesisError !== undefined ? { synthesisError } : {}),
      };
    })().finally(async () => {
      if (deadlineTimer !== undefined) {
        clearTimeout(deadlineTimer);
      }
      if (options?.signal) {
        options.signal.removeEventListener("abort", onExternalAbort);
      }
      await Promise.allSettled([...disposableDirs].map((dir) => rm(dir, { recursive: true, force: true })));
      const projectRuns = this.activeRuns.get(projectId);
      if (projectRuns?.has(runId)) {
        projectRuns.delete(runId);
        if (projectRuns.size === 0) {
          this.activeRuns.delete(projectId);
        }
        this.emit("changed", projectId);
      }
    });

    donePromise = done;
    tracked.done = done;

    let projectMap = this.activeRuns.get(projectId);
    if (!projectMap) {
      projectMap = new Map();
      this.activeRuns.set(projectId, projectMap);
    }
    projectMap.set(runId, tracked);
    this.emit("changed", projectId);

    return {
      runId,
      report: cloneActiveRunReport(report),
      done,
      stop,
    };
  }

  async startAskRun(
    projectId: string,
    projectDir: string,
    prompt: string,
    options: StartAskRunOptions = {},
  ): Promise<V2LaunchedRun> {
    const trimmedPrompt = assertNonEmptyString(prompt, "prompt");
    const kind: "ask" | "literature" = options.kind ?? "ask";
    const project = await readProject(projectDir);
    const onDiskHashes = await readOnDiskCheckHashes(projectDir, project);
    const evaluated = evaluateProject(project, onDiskHashes);
    const sources = await inspectSourcesQuick(projectDir, { fetchedSources: project.fetchedSources ?? [] });
    const { profiles: csvProfiles } = await profileProjectCsvSources(projectDir, sources);
    const guidance = project.guidance ?? [];
    const rejectedNotes = extractRejectedChangeNotes(project.trackedChanges);
    const { program, choice } = this.resolveProgramChoice(options.choice);

    let targetClaim = undefined;
    if (options.claimId !== undefined) {
      const safeClaimId = assertValidId(options.claimId, "claimId");
      const found = evaluated.claims.find((c) => c.claim.id === safeClaimId);
      if (!found) {
        throw new Error(`Claim "${safeClaimId}" not found in project "${project.id}"`);
      }
      if (found.claim.retiredAt !== undefined) {
        throw new Error(`Cannot target retired claim "${safeClaimId}"`);
      }
      targetClaim = found;
    }

    const { qCtx, effectiveRequestedQuestionId, allowedExistingClaimIds } = resolveTargetClaimQuestionScope(
      project,
      evaluated,
      targetClaim,
      options.questionId,
      options.allowedExistingClaimIds,
    );
    const restrictExistingClaimsToActiveQuestion = effectiveRequestedQuestionId !== undefined && kind === "literature";
    const scopedPromptTarget = restrictExistingClaimsToActiveQuestion
      ? filterProjectAndEvaluatedToQuestion(project, evaluated, qCtx.activeQuestionId, qCtx.activeQuestionText)
      : { project, evaluated };

    const promptContext = {
      csvProfiles,
      guidance,
      rejectedNotes,
      isFollowUp: true,
      ...(qCtx.activeQuestion !== undefined ? { activeQuestion: qCtx.activeQuestion } : {}),
      ...(qCtx.otherQuestions.length > 0 && !restrictExistingClaimsToActiveQuestion
        ? { otherQuestions: qCtx.otherQuestions }
        : {}),
      ...(qCtx.otherQuestions.length > 0 && qCtx.reusableChecks.length > 0 && !restrictExistingClaimsToActiveQuestion
        ? { reusableChecks: qCtx.reusableChecks }
        : {}),
      ...(targetClaim !== undefined ? { targetClaim } : {}),
    };
    const taskPrompt =
      options.isHypothesis === true
        ? createHypothesisPrompt(
            trimmedPrompt,
            scopedPromptTarget.project,
            scopedPromptTarget.evaluated,
            sources,
            promptContext,
          )
        : createAskPrompt(
            trimmedPrompt,
            kind,
            scopedPromptTarget.project,
            scopedPromptTarget.evaluated,
            sources,
            promptContext,
          );
    const hasLocalDataSources = csvProfiles.length > 0 || sources.some((s) => s.kind !== "pdf");
    const requireFigureForRun = hasLocalDataSources ? this.requireFigure : false;

    return this.launchRun({
      projectId,
      projectDir,
      kind,
      label: kind === "literature" ? "Literature check" : trimmedPrompt.slice(0, 80),
      ...(options.claimId !== undefined ? { claimId: options.claimId } : {}),
      program,
      choice,
      webAccess: false,
      requireFigure: requireFigureForRun,
      expectedQuestion: qCtx.activeQuestionText,
      questionId: qCtx.activeQuestionId,
      ...(allowedExistingClaimIds !== undefined ? { allowedExistingClaimIds } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
      ...(options.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
      ...(options.maxCheckExecutions !== undefined ? { maxCheckExecutions: options.maxCheckExecutions } : {}),
      ...(options.allowPublishedValueDataChecks !== undefined
        ? { allowPublishedValueDataChecks: options.allowPublishedValueDataChecks }
        : {}),
      buildPrompt: (stagingRelDir) =>
        buildStagingProtocolInstructions(stagingRelDir, taskPrompt, undefined, {
          ...(this.pythonCommand !== undefined ? { pythonPath: this.pythonCommand } : {}),
          requireFigure: requireFigureForRun,
        }),
    });
  }

  /**
   * Best-effort automatic deterministic robustness pass run BEFORE Answer synthesis so that
   * synthesized Answers reflect final robustness statuses (`fragile` / `observed` / `contradicted`)
   * rather than pre-robustness snapshots (`H7`).
   * - Deduplicates on exact `(scriptHash, paramsHash, inputHashes, targetCheckRunHash, !isStale, verdict !== "failed")`.
   * - Bounds automatic retries to max 2 attempts per `(claimId, kind)`.
   * - Distributes the robustness check budget fairly (round-robin) across touched claims.
   * - Re-evaluates claim status before each check inside the loop.
   */
  private async runAutoRobustnessBeforeSynthesis(
    projectDir: string,
    addedCheckIds: readonly string[],
    addedChangeIds: readonly string[],
    options: {
      signal?: AbortSignal;
      deadlineMs?: number;
      onStart?: () => void;
    } = {},
  ): Promise<void> {
    if (options.signal?.aborted || (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs)) {
      return;
    }
    const project = await readProject(projectDir);
    const addedCheckSet = new Set(addedCheckIds);
    const addedChangeSet = new Set(addedChangeIds);
    const touchedClaimIds = new Set<string>();
    for (const chg of project.trackedChanges) {
      if (addedChangeSet.has(chg.id) && (chg.kind === "add-claim" || chg.kind === "reword-claim")) {
        touchedClaimIds.add(chg.claimId);
      }
    }
    for (const claim of project.claims) {
      if (claim.retiredAt !== undefined) continue;
      if (claim.evidence.some((e) => addedCheckSet.has(e.checkId))) {
        touchedClaimIds.add(claim.id);
      }
    }
    if (touchedClaimIds.size === 0) return;

    const onDiskHashes = await readOnDiskCheckHashes(projectDir, project);
    const evaluated = evaluateProject(project, onDiskHashes);
    const profileCache = new Map<string, CsvProfile | null>();
    const inputHashCache = new Map<string, string>();
    const MAX_AUTO_ROBUSTNESS_CHECKS = 6;
    const MAX_RETRIES_PER_CLAIM_KIND = 2;

    const inputHashesEqual = (
      a: Readonly<Record<string, string>>,
      b: Readonly<Record<string, string>>,
    ): boolean => {
      const aKeys = Object.keys(a);
      const bKeys = Object.keys(b);
      if (aKeys.length !== bKeys.length) return false;
      for (const k of aKeys) {
        if (!Object.hasOwn(b, k) || a[k] !== b[k]) return false;
      }
      return true;
    };

    interface PlannedRobustnessTask {
      claimId: string;
      targetCheckId: string;
      expectedTargetRunHash: string;
      kind: V2DeterministicBreakItKind;
      sourceFile: string;
      params: Record<string, unknown>;
      profile: CsvProfile;
    }

    const perClaimQueues: Array<{ claimId: string; tasks: PlannedRobustnessTask[]; cursor: number }> = [];
    for (const evalClaim of evaluated.claims) {
      if (!touchedClaimIds.has(evalClaim.claim.id)) continue;
      if (evalClaim.claim.retiredAt !== undefined || evalClaim.claim.needsData !== undefined) continue;
      const eligibleStatus =
        evalClaim.primaryStatus === "observed" ||
        evalClaim.primaryStatus === "replicated" ||
        (evalClaim.primaryStatus === "stale" && evalClaim.predicates.S && !evalClaim.predicates.D);
      if (!eligibleStatus) continue;

      const claimTasks: PlannedRobustnessTask[] = [];
      const seenChecks = new Set<string>();
      for (const checkId of evalClaim.supportingCheckIds) {
        if (seenChecks.has(checkId)) continue;
        seenChecks.add(checkId);
        if (evaluated.checkFreshness[checkId]?.isStale === true) continue;
        const check = Object.hasOwn(project.checks, checkId) ? project.checks[checkId] : undefined;
        if (!check || check.kind !== "data" || check.design === undefined) continue;
        const plannedTargetRunHash = computeTargetCheckRunHash(check);
        if (plannedTargetRunHash === undefined) continue;

        const design = check.design;
        let profile = profileCache.get(design.input_csv);
        if (profile === undefined) {
          try {
            const safeRel = assertSafeRelativePath(design.input_csv, "design.input_csv");
            const fullPath = await resolveSafeProjectPath(projectDir, `${SOURCES_DIR}/${safeRel}`, "design.input_csv");
            const st = await stat(fullPath);
            profile =
              st.size <= MAX_CSV_PROFILE_FULL_BYTES
                ? await profileCsvFile(fullPath, safeRel)
                : await profileCsvFileStreaming(fullPath, safeRel);
          } catch {
            profile = null;
          }
          profileCache.set(design.input_csv, profile);
        }
        if (profile === null) continue;

        const plannedList = planDeterministicBreakIts(design, profile);
        for (const planned of plannedList) {
          claimTasks.push({
            claimId: evalClaim.claim.id,
            targetCheckId: check.id,
            expectedTargetRunHash: plannedTargetRunHash,
            kind: planned.kind,
            sourceFile: planned.sourceFile,
            params: planned.params,
            profile,
          });
        }
      }

      if (claimTasks.length > 0) {
        perClaimQueues.push({ claimId: evalClaim.claim.id, tasks: claimTasks, cursor: 0 });
      }
    }

    if (perClaimQueues.length === 0) return;

    const getSourceHashCached = async (relInput: string): Promise<string | undefined> => {
      const cached = inputHashCache.get(relInput);
      if (cached !== undefined) return cached;
      try {
        const h = await hashSourceFile(projectDir, relInput);
        inputHashCache.set(relInput, h);
        return h;
      } catch {
        return undefined;
      }
    };

    const runAttemptsByClaimKind = new Map<string, number>();
    let executedCount = 0;
    let notifiedStart = false;

    // Distribute robustness budget fairly round-robin across touched claims (1 check per claim per round).
    let madeProgress = true;
    while (executedCount < MAX_AUTO_ROBUSTNESS_CHECKS && madeProgress) {
      madeProgress = false;
      if (options.signal?.aborted || (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs)) {
        break;
      }

      for (const queue of perClaimQueues) {
        if (executedCount >= MAX_AUTO_ROBUSTNESS_CHECKS || options.signal?.aborted) break;
        if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) break;
        if (queue.cursor >= queue.tasks.length) continue;

        let executedForClaimThisRound = false;
        while (queue.cursor < queue.tasks.length && !executedForClaimThisRound) {
          if (options.signal?.aborted || (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs)) {
            break;
          }
          const task = queue.tasks[queue.cursor]!;
          queue.cursor += 1;

          // Re-check latest project and evaluated claim status inside the loop before executing.
          const latestProject = await readProject(projectDir);
          const latestHashes = await readOnDiskCheckHashes(projectDir, latestProject);
          const latestEval = evaluateProject(latestProject, latestHashes);
          const latestEvalClaim = latestEval.claims.find((c) => c.claim.id === queue.claimId);
          if (
            !latestEvalClaim ||
            latestEvalClaim.claim.retiredAt !== undefined ||
            latestEvalClaim.claim.needsData !== undefined ||
            (latestEvalClaim.primaryStatus !== "observed" &&
              latestEvalClaim.primaryStatus !== "replicated" &&
              !(latestEvalClaim.primaryStatus === "stale" && latestEvalClaim.predicates.S && !latestEvalClaim.predicates.D))
          ) {
            queue.cursor = queue.tasks.length;
            break;
          }
          const latestClaim = latestEvalClaim.claim;
          const targetCheck = Object.hasOwn(latestProject.checks, task.targetCheckId)
            ? latestProject.checks[task.targetCheckId]
            : undefined;
          const latestTargetRunHash = computeTargetCheckRunHash(targetCheck);
          if (latestTargetRunHash === undefined || latestTargetRunHash !== task.expectedTargetRunHash) {
            continue;
          }

          const checkRole: CheckRole = task.kind === "negative-control" ? "control" : "break-it";
          const taskSlotDiscriminator = getDeterministicBreakItSlotDiscriminator(task.kind, task.params);
          const candidateParamsByCheckId = await loadCandidateDeterministicCheckParams(
            projectDir,
            latestProject,
            latestClaim,
            latestEval.checkFreshness,
            {
              role: checkRole,
              kind: task.kind,
              targetCheckId: task.targetCheckId,
            },
          );
          const supersedesCheckId = findMatchingSupersedableCheckId(
            latestProject,
            latestClaim,
            latestEval.checkFreshness,
            {
              role: checkRole,
              kind: task.kind,
              targetCheckId: task.targetCheckId,
              ...(taskSlotDiscriminator !== undefined ? { slotDiscriminator: taskSlotDiscriminator } : {}),
              paramsByCheckId: candidateParamsByCheckId,
            },
          );
          const oldCheck =
            supersedesCheckId !== undefined && Object.hasOwn(latestProject.checks, supersedesCheckId)
              ? latestProject.checks[supersedesCheckId]
              : undefined;
          const oldParams =
            supersedesCheckId !== undefined
              ? candidateParamsByCheckId.get(supersedesCheckId) ??
                (await readCheckParams(projectDir, supersedesCheckId).catch(() => undefined))
              : undefined;
          const targetDesignChanged =
            oldCheck?.targetCheckRunHash !== undefined && oldCheck.targetCheckRunHash !== task.expectedTargetRunHash;
          let effectiveParams: Record<string, unknown>;
          try {
            effectiveParams = mergePreservedDeterministicBreakItParams(
              task.kind,
              oldParams,
              task.params,
              targetDesignChanged,
              task.profile,
            );
          } catch (mergeErr) {
            console.warn(
              `[auto-robustness] skipping ${task.kind} on ${queue.claimId} (target ${task.targetCheckId}): ${mergeErr instanceof Error ? mergeErr.message : String(mergeErr)}`,
            );
            continue;
          }
          let built: { params: Record<string, unknown>; declaredInputs: string[]; title: string };
          let scriptHash: string;
          let paramsHash: string;
          try {
            built = buildValidatedDeterministicBreakItParams(task.kind, effectiveParams, task.sourceFile);
            scriptHash = sha256Text(createBreakItScript(task.kind));
            paramsHash = sha256Text(`${JSON.stringify(built.params, null, 2)}\n`);
          } catch {
            continue;
          }

          const expectedInputHashes: Record<string, string> = {};
          let allInputsHashed = true;
          for (const inp of built.declaredInputs) {
            const h = await getSourceHashCached(inp);
            if (h === undefined) {
              allInputsHashed = false;
              break;
            }
            expectedInputHashes[inp] = h;
          }
          if (!allInputsHashed) continue;

          const supersededIds = computeSupersededCheckIdsForClaim(latestClaim, latestProject.checks, latestEval.checkFreshness);
          const alreadyRan = latestClaim.evidence.some((link) => {
            if (supersededIds.has(link.checkId)) return false;
            const linked = Object.hasOwn(latestProject.checks, link.checkId)
              ? latestProject.checks[link.checkId]
              : undefined;
            if (!linked?.lastRun) return false;
            if (linked.verdict === "failed") return false;
            if (latestEval.checkFreshness[linked.id]?.isStale === true) return false;
            if (linked.lastRun.scriptHash !== scriptHash) return false;
            if (!inputHashesEqual(linked.lastRun.inputHashes, expectedInputHashes)) return false;
            if (linked.targetCheckRunHash !== task.expectedTargetRunHash) return false;
            if (linked.lastRun.paramsHash === paramsHash) return true;
            if (linked.targetCheckId === task.targetCheckId) {
              if (
                task.kind === "label-permutation" ||
                task.kind === "duplicate-rows" ||
                task.kind === "cutoff-sweep"
              ) {
                return true;
              }
              return linked.title === built.title;
            }
            return false;
          });
          if (alreadyRan) continue;

          // Bound retries to max 2 per (claimId, kind, targetCheckId, slotDiscriminator) across prior failed checks + in-pass attempts.
          const effectiveSlotDiscriminator = getDeterministicBreakItSlotDiscriminator(task.kind, built.params);
          const slotKey = `${queue.claimId}::${task.kind}::${task.targetCheckId}::${effectiveSlotDiscriminator ?? ""}`;
          const priorFailedForSlot = latestClaim.evidence.filter((link) => {
            if (supersededIds.has(link.checkId)) return false;
            const linked = Object.hasOwn(latestProject.checks, link.checkId)
              ? latestProject.checks[link.checkId]
              : undefined;
            if (!linked || linked.verdict !== "failed") return false;
            if (!deterministicCheckMatchesKind(linked, task.kind)) return false;
            if ((linked.targetCheckId ?? undefined) !== task.targetCheckId) return false;
            if (effectiveSlotDiscriminator !== undefined) {
              const linkedSlot = extractCheckSlotDiscriminator(
                linked,
                task.kind,
                candidateParamsByCheckId.get(linked.id),
              );
              if (linkedSlot !== effectiveSlotDiscriminator) return false;
            }
            return true;
          }).length;
          const localAttempts = runAttemptsByClaimKind.get(slotKey) ?? 0;
          if (Math.max(priorFailedForSlot, localAttempts) >= MAX_RETRIES_PER_CLAIM_KIND) {
            continue;
          }

          if (!notifiedStart) {
            notifiedStart = true;
            options.onStart?.();
          }

          runAttemptsByClaimKind.set(slotKey, localAttempts + 1);
          try {
            await this.runDeterministicBreakIt(
              projectDir,
              queue.claimId,
              {
                mode: "deterministic",
                deterministicKind: task.kind,
                sourceFile: task.sourceFile,
                params: effectiveParams,
                targetCheckId: task.targetCheckId,
                ...(supersedesCheckId !== undefined ? { supersedesCheckId } : {}),
              },
              {
                actor: "agent",
                expectedTargetRunHash: task.expectedTargetRunHash,
                ...(options.signal !== undefined ? { signal: options.signal } : {}),
                ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
              },
            );
            executedCount += 1;
            executedForClaimThisRound = true;
            madeProgress = true;
          } catch (err) {
            if (err instanceof CheckAbortedError || options.signal?.aborted) return;
            console.warn(
              `[auto-robustness] ${task.kind} failed on ${queue.claimId} (target ${task.targetCheckId}): ${err instanceof Error ? err.message : String(err)}`,
            );
            // Best-effort automatic robustness: never abort synthesis if one deterministic test fails.
            executedForClaimThisRound = true;
            madeProgress = true;
          }
        }
      }
    }
  }

  /**
   * Public synthesis-only entry point used by `POST /api/v2/projects/:id/questions/:questionId/refresh-answer`
   * to refresh a single Question's `answerSummary` in a lightweight synthesis-only workspace (skipping raw
   * `sources/` copies). Clears `answerStaleReason` ONLY when the persisted Answer matches the exact
   * `questionId` and current `answerBasis`; on failure preserves the prior Answer with
   * `answerStaleReason: "synthesis-failed"`.
   */
  async runAnswerRefreshSynthesis(
    projectId: string,
    projectDir: string,
    options: RunAnswerRefreshSynthesisOptions = {},
  ): Promise<RunAnswerRefreshSynthesisResult> {
    if (this.isClosed) {
      throw new Error("V2AgentRunner is closed and cannot launch new runs");
    }
    if (options.signal?.aborted) {
      throw new CheckAbortedError("Answer refresh synthesis aborted before launch");
    }
    if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
      throw new CheckAbortedError("Answer refresh synthesis deadline reached before launch");
    }

    const project = await readProject(projectDir);
    const normalizedQuestions = getNormalizedProjectQuestions(project);
    const requestedQuestion =
      options.questionId !== undefined
        ? normalizedQuestions.find((q) => q.id === options.questionId)
        : normalizedQuestions[0];
    if (options.questionId !== undefined && requestedQuestion === undefined) {
      throw new Error(`Question "${options.questionId}" not found in project "${project.id}"`);
    }
    const targetQuestionId = requestedQuestion?.id ?? options.questionId ?? DEFAULT_QUESTION_ID;
    const questionAtLaunch = (requestedQuestion?.text ?? project.question).trim();
    const { program, choice } = this.resolveProgramChoice(options.choice);

    const runId = generateValidId("refresh-answer");
    const scratchParent = this.scratchRootFolder ?? (await ensureV2CheckRunsRoot());
    if (this.scratchRootFolder !== undefined) {
      await mkdir(scratchParent, { recursive: true });
    }
    await mkdir(this.packageCacheFolder, { recursive: true });
    await mkdir(this.pythonsFolder, { recursive: true });

    const disposableDirs = new Set<string>();
    const liveAgentRuns = new Set<AgentRun>();
    const abortController = new AbortController();

    const createSubWorkspace = async (
      prefix: string,
      subRunId: string,
      wsOptions?: { includeSources?: boolean },
    ) => {
      const workDir = await realpath(await mkdtemp(path.join(scratchParent, prefix)));
      disposableDirs.add(workDir);
      const stagingRelDir = `${WORK_RUNS_REL_DIR}/${subRunId}`;
      const stagingDir = path.join(workDir, WORK_RUNS_REL_DIR, subRunId);
      const runLogFile = path.join(stagingDir, RUN_LOG_FILE);
      await populateDisposableWorkspace(projectDir, workDir, {
        includeSources: wsOptions?.includeSources ?? false,
      });
      await mkdir(path.join(stagingDir, SCRIPTS_SUBDIR), { recursive: true });
      await initVerifiedRunLogFile(stagingDir, runLogFile);
      return { workDir, stagingDir, stagingRelDir, runLogFile };
    };

    const report: V2ActiveRunReport = {
      id: runId,
      kind: "orchestrate",
      label: "Refreshing answer",
      questionId: targetQuestionId,
      agentProgram: choice.agentProgram,
      model: choice.model,
      startedAt: new Date().toISOString(),
      progress: "Synthesizing updated answer…",
    };

    let stopped = false;
    const stopAllLiveRuns = async (): Promise<void> => {
      await Promise.allSettled(Array.from(liveAgentRuns).map((r) => r.stop()));
    };
    const onExternalAbort = () => {
      stopped = true;
      if (!abortController.signal.aborted) {
        abortController.abort(options.signal?.reason ?? "aborted");
      }
      void stopAllLiveRuns();
    };
    if (options.signal) {
      if (options.signal.aborted) onExternalAbort();
      else options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    if (options.deadlineMs !== undefined) {
      const remaining = Math.max(0, options.deadlineMs - Date.now());
      deadlineTimer = setTimeout(() => {
        stopped = true;
        if (!abortController.signal.aborted) abortController.abort("deadline-exceeded");
        void stopAllLiveRuns();
      }, remaining);
    }

    let resolveDone!: () => void;
    const trackedDone = new Promise<V2RunOutcome>((resolve) => {
      resolveDone = () =>
        resolve({
          runId,
          kind: "orchestrate",
          agentProgram: choice.agentProgram,
          model: choice.model,
          stopped,
        });
    });
    const tracked: TrackedActiveRun = {
      projectId,
      runId,
      report,
      agentRun: undefined,
      stopped: false,
      done: trackedDone,
      stop: async () => {
        stopped = true;
        tracked.stopped = true;
        if (!abortController.signal.aborted) abortController.abort("run-stopped");
        await stopAllLiveRuns();
        await trackedDone.catch(() => {});
      },
    };
    let projectMap = this.activeRuns.get(projectId);
    if (!projectMap) {
      projectMap = new Map();
      this.activeRuns.set(projectId, projectMap);
    }
    projectMap.set(runId, tracked);
    this.emit("changed", projectId);

    try {
      const synthResult = await this.runWaveSynthesisPass({
        projectDir,
        questionAtLaunch,
        activeQuestionId: targetQuestionId,
        program,
        choice,
        workerSummaries: [],
        createSubWorkspace,
        liveAgentRuns,
        isAborted: () => stopped || tracked.stopped || abortController.signal.aborted,
        allowTargetReword: false,
        answerOnly: true,
      });

      if (stopped || tracked.stopped || abortController.signal.aborted) {
        return {
          questionId: targetQuestionId,
          clearedStaleReason: false,
          stopped: true,
        };
      }

      if (synthResult.answerSummary === undefined) {
        await this.markQuestionAnswerStale(projectDir, targetQuestionId, "synthesis-failed");
        this.emit("changed", projectId);
        return {
          questionId: targetQuestionId,
          clearedStaleReason: false,
          ...(synthResult.synthesisError !== undefined
            ? { synthesisError: synthResult.synthesisError }
            : { synthesisError: "Synthesis did not produce a valid answer summary." }),
          stopped: false,
        };
      }

      const afterProject = await readProject(projectDir);
      const updatedQ = getNormalizedProjectQuestions(afterProject).find((q) => q.id === targetQuestionId);
      this.emit("changed", projectId);
      return {
        questionId: targetQuestionId,
        answerSummary: synthResult.answerSummary,
        ...(updatedQ?.answerBasis !== undefined ? { answerBasis: updatedQ.answerBasis } : {}),
        clearedStaleReason: synthResult.clearedStaleReason === true,
        ...(synthResult.synthesisError !== undefined ? { synthesisError: synthResult.synthesisError } : {}),
        stopped: false,
      };
    } finally {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      if (options.signal) options.signal.removeEventListener("abort", onExternalAbort);
      await Promise.allSettled([...disposableDirs].map((dir) => rm(dir, { recursive: true, force: true })));
      const runs = this.activeRuns.get(projectId);
      if (runs?.has(runId)) {
        runs.delete(runId);
        if (runs.size === 0) this.activeRuns.delete(projectId);
        this.emit("changed", projectId);
      }
      resolveDone();
    }
  }

  /**
   * Shared Stage 3 synthesis pass (no Python/checks, no raw sources/ copied into workspace) that
   * updates `answerSummary`, ingests overarching hypotheses with optional `plannedTests`, optionally
   * persists a quiet `questionSuggestion` (skipping dismissed/identical suggestions), and queues any
   * suggested target claim rewording strictly as a pending tracked change for scientist review.
   */
  private async runWaveSynthesisPass(params: {
    projectDir: string;
    questionAtLaunch: string;
    activeQuestionId?: string;
    program: AgentProgram;
    choice: AgentProgramChoice;
    workerSummaries: ReadonlyArray<{ title: string; findingsAdded: number; checksAdded: number }>;
    createSubWorkspace: (
      prefix: string,
      subRunId: string,
      wsOptions?: { includeSources?: boolean },
    ) => Promise<{ workDir: string; stagingDir: string; stagingRelDir: string; runLogFile: string }>;
    liveAgentRuns: Set<AgentRun>;
    isAborted: () => boolean;
    targetClaimId?: string;
    allowTargetReword?: boolean;
    answerOnly?: boolean;
  }): Promise<{
    answerSummary?: string;
    addedChangeIds: string[];
    clearedStaleReason?: boolean;
    synthesisError?: string;
  }> {
    const addedChangeIds: string[] = [];
    let persistedAnswerSummary: string | undefined;
    let clearedStaleReason = false;
    let synthesisError: string | undefined;
    const isAnswerOnly = params.answerOnly === true;
    try {
      const latestProject = await readProject(params.projectDir);
      const latestHashes = await readOnDiskCheckHashes(params.projectDir, latestProject);
      const latestEval = evaluateProject(latestProject, latestHashes);
      const sourceClaimFingerprints = new Map<string, string>();
      for (const evalClaim of latestEval.claims) {
        if (evalClaim.claim.retiredAt !== undefined) continue;
        sourceClaimFingerprints.set(
          evalClaim.claim.id,
          computeClaimSourceFingerprint(latestEval, evalClaim),
        );
      }
      const normalizedAtStart = getNormalizedProjectQuestions(latestProject);
      const inputBasisByQuestion = new Map<string, string>();
      for (const q of normalizedAtStart) {
        inputBasisByQuestion.set(q.id, computeQuestionAnswerBasis(latestEval, q.id));
      }
      const activeQuestionAtStart =
        (params.activeQuestionId !== undefined
          ? normalizedAtStart.find((q) => q.id === params.activeQuestionId)
          : undefined) ?? normalizedAtStart[0];
      const activeQuestionId = activeQuestionAtStart?.id ?? params.activeQuestionId ?? DEFAULT_QUESTION_ID;
      const activeQuestionText = (activeQuestionAtStart?.text ?? latestProject.question).trim();
      const otherQuestionsAtStart = isAnswerOnly
        ? []
        : normalizedAtStart
            .filter((q) => q.id !== activeQuestionId)
            .map((q) => ({
              id: q.id,
              text: q.text,
              ...(q.answerSummary !== undefined && q.answerSummary.trim().length > 0
                ? { answerSummary: q.answerSummary.trim() }
                : {}),
            }));
      const targetClaimEval =
        !isAnswerOnly && params.targetClaimId !== undefined
          ? latestEval.claims.find((c) => c.claim.id === params.targetClaimId && c.claim.retiredAt === undefined)
          : undefined;

      const synthRunId = generateValidId("synth");
      // Skip copying raw sources/ into synthesis-only workspaces (synthesis operates solely on landed Findings/DRAFT.md).
      const synthWs = await params.createSubWorkspace("deep-dive-v2-synth-", synthRunId, { includeSources: false });
      if (params.isAborted()) return { addedChangeIds };

      const allowTargetReword = targetClaimEval !== undefined && params.allowTargetReword !== false;
      const synthPrompt = createWaveSynthesisPrompt(latestProject, latestEval, params.workerSummaries, {
        ...(targetClaimEval !== undefined ? { targetClaim: targetClaimEval } : {}),
        allowTargetReword,
        activeQuestionId,
        activeQuestionText,
        ...(otherQuestionsAtStart.length > 0 ? { otherQuestions: otherQuestionsAtStart } : {}),
      });
      const synthInstruction = buildWaveSynthesisProtocolInstructions(
        synthWs.stagingRelDir,
        synthPrompt,
        allowTargetReword,
        otherQuestionsAtStart.length > 0,
      );
      const synthRequest: RunRequest = {
        boardFolder: synthWs.workDir,
        instruction: synthInstruction,
        model: params.choice.model,
        ...(params.choice.effort !== undefined ? { effort: params.choice.effort } : {}),
        runLogFile: synthWs.runLogFile,
        packageCacheFolder: this.packageCacheFolder,
        pythonsFolder: this.pythonsFolder,
        uvPath: this.uvPath,
        ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
        extraWritableFolders: [synthWs.stagingDir],
        webAccess: false,
        disableHotSpare: true,
      };
      const synthRun = params.program.startRun(synthRequest, () => {});
      params.liveAgentRuns.add(synthRun);
      try {
        await synthRun.done;
      } finally {
        params.liveAgentRuns.delete(synthRun);
      }

      if (params.isAborted()) return { addedChangeIds };

      const synthProposalPath = await resolveNonSymlinkFileInside(synthWs.stagingDir, PROPOSAL_FILE, PROPOSAL_FILE);
      const synthParsed: unknown = JSON.parse(await readFile(synthProposalPath, "utf8"));
      if (!isPlainObject(synthParsed)) {
        return { addedChangeIds, synthesisError: "Synthesis output was not a JSON object." };
      }

      const validateSummaryForQuestion = (
        raw: unknown,
        evalState: EvaluatedProject,
        targetQuestionId: string,
      ): string | undefined => {
        if (typeof raw !== "string") return undefined;
        const candidate = raw.trim();
        if (candidate.length === 0) return undefined;
        const parsedRefs = parseValueRefs(candidate);
        if (parsedRefs.malformedRefs.length > 0) return undefined;
        if (parsedRefs.refs.length === 0) return candidate;

        const normQuestions = getNormalizedProjectQuestions(evalState.project);
        const primaryQId = normQuestions[0]?.id ?? DEFAULT_QUESTION_ID;
        const staleCheckIds = new Set<string>(
          Object.values(evalState.checkFreshness)
            .filter((f) => f.isStale)
            .map((f) => f.checkId),
        );
        const eligibleCheckIds = new Set<string>();
        for (const evalClaim of evalState.claims) {
          if (evalClaim.claim.retiredAt !== undefined) continue;
          if (!getClaimQuestionIds(evalClaim.claim, primaryQId).includes(targetQuestionId)) continue;
          const superseded = new Set(evalClaim.supersededCheckIds ?? []);
          for (const link of evalClaim.claim.evidence) {
            if (superseded.has(link.checkId)) continue;
            const chk = Object.hasOwn(evalState.project.checks, link.checkId)
              ? evalState.project.checks[link.checkId]
              : undefined;
            if (!chk || isCorruptCheckPlaceholder(chk)) continue;
            if (chk.verdict === "failed" || chk.verdict === "stale" || staleCheckIds.has(chk.id)) continue;
            eligibleCheckIds.add(chk.id);
          }
        }
        if (!parsedRefs.refs.every((r) => eligibleCheckIds.has(r.checkId))) {
          return undefined;
        }
        const formatted = formatTextWithLiveValues(candidate, evalState.project.checks, { staleCheckIds });
        return formatted.hasBrokenRefs ? undefined : candidate;
      };

      const validSummary = validateSummaryForQuestion(synthParsed.answerSummary, latestEval, activeQuestionId);
      if (validSummary === undefined) {
        synthesisError = "Synthesis output did not contain a valid answer summary.";
      }

      interface SynthHypothesis {
        text: string;
        explainsClaimId?: string;
        relatedClaimIds?: string[];
        competingGroupId?: string;
        needsData?: string;
        plannedTests?: PlannedTest[];
      }
      const validHypotheses: SynthHypothesis[] = [];
      if (!isAnswerOnly && Array.isArray(synthParsed.hypotheses)) {
        const seenTexts = new Set<string>();
        for (const rawHyp of synthParsed.hypotheses.slice(0, 4)) {
          if (!isPlainObject(rawHyp) || typeof rawHyp.text !== "string") continue;
          const text = rawHyp.text.trim();
          if (text.length < 8) continue;
          const textRefs = parseValueRefs(text);
          if (textRefs.malformedRefs.length > 0 || textRefs.refs.length > 0) continue;
          const key = text.toLowerCase();
          if (seenTexts.has(key)) continue;
          seenTexts.add(key);

          const rawExplains =
            typeof rawHyp.explainsClaimId === "string" ? rawHyp.explainsClaimId.trim() : undefined;
          let relatedClaimIds: string[] | undefined;
          if (Array.isArray(rawHyp.relatedClaimIds)) {
            const seenRelated = new Set<string>();
            const parsedRelated: string[] = [];
            for (const rawRel of rawHyp.relatedClaimIds) {
              if (typeof rawRel !== "string") continue;
              const trimmedRel = rawRel.trim();
              if (!isValidId(trimmedRel) || seenRelated.has(trimmedRel)) continue;
              seenRelated.add(trimmedRel);
              parsedRelated.push(trimmedRel);
            }
            if (parsedRelated.length > 0) {
              relatedClaimIds = parsedRelated;
            }
          }
          const rawGroup =
            typeof rawHyp.competingGroupId === "string" ? rawHyp.competingGroupId.trim() : undefined;
          const rawNeeds =
            typeof rawHyp.needsData === "string" ? rawHyp.needsData.trim() : undefined;
          const validNeeds =
            rawNeeds !== undefined && rawNeeds.length >= 10 && rawNeeds.length <= 300 ? rawNeeds : undefined;

          let plannedTests: PlannedTest[] | undefined;
          if (validNeeds === undefined && Array.isArray(rawHyp.plannedTests) && rawHyp.plannedTests.length > 0) {
            try {
              const filteredRaw = rawHyp.plannedTests.filter((item) => {
                if (!isPlainObject(item) || typeof item.text !== "string") return false;
                const t = item.text.trim();
                if (t.length === 0) return false;
                const refs = parseValueRefs(t);
                return refs.malformedRefs.length === 0 && refs.refs.length === 0;
              });
              if (filteredRaw.length > 0) {
                plannedTests = sanitizePlannedTests(filteredRaw, "synthesized.plannedTests");
              }
            } catch {
              plannedTests = undefined;
            }
          }

          validHypotheses.push({
            text,
            ...(rawExplains !== undefined && isValidId(rawExplains) ? { explainsClaimId: rawExplains } : {}),
            ...(relatedClaimIds !== undefined && relatedClaimIds.length > 0 ? { relatedClaimIds } : {}),
            ...(rawGroup !== undefined && isValidId(rawGroup) ? { competingGroupId: rawGroup } : {}),
            ...(validNeeds !== undefined ? { needsData: validNeeds } : {}),
            ...(plannedTests !== undefined && plannedTests.length > 0 ? { plannedTests } : {}),
          });
        }
      }

      let candidateQuestionSuggestion:
        | { kind: QuestionSuggestionKind; text: string; rationale: string }
        | undefined;
      if (!isAnswerOnly && isPlainObject(synthParsed.questionSuggestion)) {
        const rawQText =
          typeof synthParsed.questionSuggestion.text === "string" ? synthParsed.questionSuggestion.text.trim() : "";
        const rawQRationale =
          typeof synthParsed.questionSuggestion.rationale === "string"
            ? synthParsed.questionSuggestion.rationale.trim()
            : "";
        const rawKind = synthParsed.questionSuggestion.kind;
        const kind: QuestionSuggestionKind = rawKind === "new-question" ? "new-question" : "refine";
        if (rawQText.length >= 8 && rawQText.length <= 240 && rawQRationale.length >= 6 && rawQRationale.length <= 360) {
          const textRefs = parseValueRefs(rawQText);
          const ratRefs = parseValueRefs(rawQRationale);
          if (
            textRefs.malformedRefs.length === 0 &&
            textRefs.refs.length === 0 &&
            ratRefs.malformedRefs.length === 0 &&
            ratRefs.refs.length === 0
          ) {
            candidateQuestionSuggestion = { kind, text: rawQText, rationale: rawQRationale };
          }
        }
      }

      const candidateCrossLinks: Array<{ claimId: string; questionId: string }> = [];
      if (!isAnswerOnly && Array.isArray(synthParsed.crossLinks)) {
        const seenLinkKeys = new Set<string>();
        for (const rawLink of synthParsed.crossLinks) {
          if (!isPlainObject(rawLink)) continue;
          const claimId = typeof rawLink.claimId === "string" ? rawLink.claimId.trim() : "";
          const questionId = typeof rawLink.questionId === "string" ? rawLink.questionId.trim() : "";
          if (!isValidId(claimId) || !isValidId(questionId)) continue;
          const key = `${claimId}::${questionId}`;
          if (seenLinkKeys.has(key)) continue;
          seenLinkKeys.add(key);
          candidateCrossLinks.push({ claimId, questionId });
        }
      }

      const candidateOtherAnswers = new Map<string, string>();
      if (!isAnswerOnly && isPlainObject(synthParsed.updatedOtherAnswers)) {
        for (const [qId, rawAns] of Object.entries(synthParsed.updatedOtherAnswers)) {
          const trimmedId = qId.trim();
          if (!isValidId(trimmedId) || trimmedId === activeQuestionId) continue;
          if (typeof rawAns === "string" && rawAns.trim().length > 0) {
            const parsedRefs = parseValueRefs(rawAns.trim());
            if (parsedRefs.malformedRefs.length === 0) {
              candidateOtherAnswers.set(trimmedId, rawAns.trim());
            }
          }
        }
      }

      let validRefinedTargetText: string | undefined;
      if (allowTargetReword && targetClaimEval !== undefined && typeof synthParsed.refinedTargetClaimText === "string") {
        const candidateText = synthParsed.refinedTargetClaimText.trim();
        const refs = parseValueRefs(candidateText);
        const linkedCheckIds = new Set(targetClaimEval.claim.evidence.map((e) => e.checkId));
        const refsValid =
          refs.malformedRefs.length === 0 &&
          refs.refs.every((r) => linkedCheckIds.has(r.checkId) && Object.hasOwn(latestProject.checks, r.checkId)) &&
          resolveClaimText({ ...targetClaimEval.claim, text: candidateText }, latestProject.checks, new Set())
            .brokenRefs.length === 0;
        if (candidateText.length >= 8 && refsValid) {
          validRefinedTargetText = candidateText;
        }
      }

      if (
        validSummary !== undefined ||
        validHypotheses.length > 0 ||
        candidateQuestionSuggestion !== undefined ||
        candidateCrossLinks.length > 0 ||
        validRefinedTargetText !== undefined
      ) {
        await withProjectLock(params.projectDir, async () => {
          const current = await readProject(params.projectDir);
          const currentQuestions = getNormalizedProjectQuestions(current);
          const primaryQuestionId = currentQuestions[0]?.id ?? DEFAULT_QUESTION_ID;
          const currentActiveQ = currentQuestions.find((q) => q.id === activeQuestionId);
          const currentActiveText = (currentActiveQ?.text ?? current.question).trim();
          if (currentActiveText !== params.questionAtLaunch.trim()) return;
          const preWriteHashes = await readOnDiskCheckHashes(params.projectDir, current);
          const preWriteEval = evaluateProject(current, preWriteHashes);
          const preWriteBasisByQuestion = new Map<string, string>();
          for (const q of currentQuestions) {
            preWriteBasisByQuestion.set(q.id, computeQuestionAnswerBasis(preWriteEval, q.id));
          }
          const now = new Date().toISOString();

          let validQuestionSuggestion: QuestionSuggestion | undefined;
          if (candidateQuestionSuggestion !== undefined) {
            const normKey = normalizeQuestionSuggestionKey(candidateQuestionSuggestion.text);
            const existingQuestionKeys = new Set(
              currentQuestions.map((q) => normalizeQuestionSuggestionKey(q.text)),
            );
            existingQuestionKeys.add(normalizeQuestionSuggestionKey(current.question));
            const dismissedKeys = new Set(
              (current.dismissedQuestionSuggestions ?? []).map(normalizeQuestionSuggestionKey),
            );
            if (normKey !== "" && !existingQuestionKeys.has(normKey) && !dismissedKeys.has(normKey)) {
              validQuestionSuggestion = {
                id: generateValidId("qs"),
                kind: candidateQuestionSuggestion.kind,
                text: candidateQuestionSuggestion.text,
                rationale: candidateQuestionSuggestion.rationale,
                forQuestionId: activeQuestionId,
                createdAt: now,
              };
            }
          }

          let updated: DraftProject =
            validQuestionSuggestion !== undefined
              ? updateProjectMeta(current, { questionSuggestion: validQuestionSuggestion }, now)
              : current;

          const synthAuthor = {
            actor: "agent" as const,
            agentProgram: params.choice.agentProgram,
            model: params.choice.model,
          };

          // Apply valid cross-question links onto live Findings (deduplicated), rejecting any source
          // Finding whose text, status, retirement, or linked checks changed concurrently during synthesis.
          const otherQuestionIdSet = new Set(
            currentQuestions.filter((q) => q.id !== activeQuestionId).map((q) => q.id),
          );
          const preWriteEvalClaimById = new Map(preWriteEval.claims.map((c) => [c.claim.id, c]));
          const crossLinkedQuestionIds = new Set<string>();
          const rejectedCrossLinkQuestionIds = new Set<string>();
          if (candidateCrossLinks.length > 0 && otherQuestionIdSet.size > 0) {
            const additionsByClaim = new Map<string, string[]>();
            for (const link of candidateCrossLinks) {
              if (!otherQuestionIdSet.has(link.questionId)) continue;
              const expectedFingerprint = sourceClaimFingerprints.get(link.claimId);
              const liveEvalClaim = preWriteEvalClaimById.get(link.claimId);
              if (
                expectedFingerprint === undefined ||
                liveEvalClaim === undefined ||
                liveEvalClaim.claim.retiredAt !== undefined ||
                computeClaimSourceFingerprint(preWriteEval, liveEvalClaim) !== expectedFingerprint
              ) {
                rejectedCrossLinkQuestionIds.add(link.questionId);
                continue;
              }
              const arr = additionsByClaim.get(link.claimId) ?? [];
              if (!arr.includes(link.questionId)) {
                arr.push(link.questionId);
                additionsByClaim.set(link.claimId, arr);
                crossLinkedQuestionIds.add(link.questionId);
              }
            }
            if (additionsByClaim.size > 0) {
              updated = {
                ...updated,
                claims: updated.claims.map((claim) => {
                  const extra = additionsByClaim.get(claim.id);
                  if (!extra || extra.length === 0) return claim;
                  const existingIds = getClaimQuestionIds(claim, primaryQuestionId);
                  const merged = Array.from(new Set([...existingIds, ...extra]));
                  if (
                    claim.questionIds !== undefined &&
                    merged.length === claim.questionIds.length &&
                    merged.every((id, i) => claim.questionIds![i] === id)
                  ) {
                    return claim;
                  }
                  return { ...claim, questionIds: merged, updatedAt: now };
                }),
                updatedAt: now,
              };
            }
          }

          if (validRefinedTargetText !== undefined && params.targetClaimId !== undefined) {
            const targetIdx = updated.claims.findIndex(
              (c) => c.id === params.targetClaimId && c.retiredAt === undefined,
            );
            if (targetIdx !== -1) {
              const target = updated.claims[targetIdx]!;
              const targetLinkedCheckIds = new Set(target.evidence.map((e) => e.checkId));
              const currentHashes = await readOnDiskCheckHashes(params.projectDir, updated);
              const currentEval = evaluateProject(updated, currentHashes);
              const staleCheckIds = new Set<string>(
                Object.values(currentEval.checkFreshness)
                  .filter((f) => f.isStale)
                  .map((f) => f.checkId),
              );
              const liveRefs = parseValueRefs(validRefinedTargetText);
              const liveRefsValid =
                liveRefs.malformedRefs.length === 0 &&
                liveRefs.refs.every(
                  (r) => targetLinkedCheckIds.has(r.checkId) && Object.hasOwn(updated.checks, r.checkId),
                ) &&
                resolveClaimText({ ...target, text: validRefinedTargetText }, updated.checks, staleCheckIds).brokenRefs
                  .length === 0;
              if (liveRefsValid && target.text.trim() !== validRefinedTargetText) {
                const normalizedProposed = validRefinedTargetText.trim().replace(/\s+/g, " ");
                const alreadyPending = updated.trackedChanges.some(
                  (chg) =>
                    chg.status === "pending" &&
                    chg.kind === "reword-claim" &&
                    chg.claimId === target.id &&
                    (chg.proposedText ?? "").trim().replace(/\s+/g, " ") === normalizedProposed,
                );
                if (!alreadyPending) {
                  const changeId = generateValidId("chg");
                  // Never silently overwrite target.text during synthesis; always queue suggested
                  // substantive rewordings as pending tracked changes for explicit scientist review.
                  updated = proposeChange(
                    updated,
                    {
                      id: changeId,
                      kind: "reword-claim",
                      claimId: target.id,
                      proposedText: validRefinedTargetText,
                      reason: "Suggested refined wording after parallel verification checks.",
                      agentProgram: params.choice.agentProgram,
                      model: params.choice.model,
                    },
                    "agent",
                    now,
                  );
                  // Deliberately do NOT add this queued reword change to addedChangeIds so the
                  // server's post-run applyDirectRunPolicy preserves it as pending for explicit review.
                }
              }
            }
          }

          if (validHypotheses.length > 0) {
            const liveClaimIds = new Set(updated.claims.filter((c) => c.retiredAt === undefined).map((c) => c.id));
            const existingLowerTexts = new Set(
              updated.claims
                .filter((c) => c.retiredAt === undefined)
                .map((c) => c.text.trim().toLowerCase()),
            );
            const nextClaims = [...updated.claims];
            const nextChanges = [...updated.trackedChanges];

            for (const hyp of validHypotheses) {
              if (existingLowerTexts.has(hyp.text.toLowerCase())) continue;
              existingLowerTexts.add(hyp.text.toLowerCase());
              const hypClaimId = generateValidId("hyp");
              const changeId = generateValidId("chg");
              const validExplainsId =
                hyp.explainsClaimId !== undefined && liveClaimIds.has(hyp.explainsClaimId)
                  ? hyp.explainsClaimId
                  : undefined;
              const validRelatedIds =
                hyp.relatedClaimIds !== undefined
                  ? hyp.relatedClaimIds.filter((id) => id !== hypClaimId && liveClaimIds.has(id))
                  : [];

              nextClaims.push({
                id: hypClaimId,
                text: hyp.text,
                evidence: [],
                questionIds: [activeQuestionId],
                ...(hyp.plannedTests !== undefined && hyp.plannedTests.length > 0
                  ? { plannedTests: hyp.plannedTests }
                  : {}),
                relevanceRole: "alternative",
                reviewState: "unreviewed",
                ...(validExplainsId !== undefined ? { explainsClaimId: validExplainsId } : {}),
                ...(validRelatedIds.length > 0 ? { relatedClaimIds: validRelatedIds } : {}),
                ...(hyp.competingGroupId !== undefined ? { competingGroupId: hyp.competingGroupId } : {}),
                ...(hyp.needsData !== undefined ? { needsData: hyp.needsData } : {}),
                authoredBy: synthAuthor,
                createdAt: now,
                updatedAt: now,
              });
              nextChanges.push({
                id: changeId,
                kind: "add-claim",
                claimId: hypClaimId,
                proposedText: hyp.text,
                proposedEvidence: [],
                proposedRelevanceRole: "alternative",
                ...(validExplainsId !== undefined ? { proposedExplainsClaimId: validExplainsId } : {}),
                ...(validRelatedIds.length > 0 ? { proposedRelatedClaimIds: validRelatedIds } : {}),
                ...(hyp.competingGroupId !== undefined ? { proposedCompetingGroupId: hyp.competingGroupId } : {}),
                ...(hyp.needsData !== undefined ? { proposedNeedsData: hyp.needsData } : {}),
                reason: "Synthesized overarching hypothesis from completed parallel wave.",
                status: "accepted",
                authoredBy: synthAuthor,
                createdAt: now,
                resolvedAt: now,
                resolvedBy: "full-auto",
              });
              addedChangeIds.push(changeId);
            }

            updated = {
              ...updated,
              claims: nextClaims,
              trackedChanges: nextChanges,
              updatedAt: now,
            };
          }

          // Update answerSummary + answerBasis for the active Question and any other Question that gained a
          // fresh cross-linked Finding without concurrent basis drift or rejected cross-links.
          const answersToUpdate = new Map<string, string>();
          if (validSummary !== undefined) {
            answersToUpdate.set(activeQuestionId, validSummary);
          }
          for (const [otherQId, otherSummary] of candidateOtherAnswers) {
            if (!crossLinkedQuestionIds.has(otherQId)) continue;
            if (rejectedCrossLinkQuestionIds.has(otherQId)) continue;
            const otherInputBasis = inputBasisByQuestion.get(otherQId);
            const otherPreWriteBasis = preWriteBasisByQuestion.get(otherQId);
            if (
              otherInputBasis !== undefined &&
              otherPreWriteBasis !== undefined &&
              otherInputBasis !== otherPreWriteBasis
            ) {
              continue;
            }
            answersToUpdate.set(otherQId, otherSummary);
          }

          if (answersToUpdate.size > 0) {
            const evalHashes = await readOnDiskCheckHashes(params.projectDir, updated);
            const postEval = evaluateProject(updated, evalHashes);
            const validatedAnswersToUpdate = new Map<string, string>();
            for (const [qId, rawAns] of answersToUpdate) {
              const verifiedAns = validateSummaryForQuestion(rawAns, postEval, qId);
              if (verifiedAns !== undefined) {
                validatedAnswersToUpdate.set(qId, verifiedAns);
              } else if (qId === activeQuestionId) {
                synthesisError = "Synthesis output referenced an invalid, failed, or unlinked check metric.";
              }
            }
            const baseQuestions = getNormalizedProjectQuestions(updated);
            if (baseQuestions.length > 0 && validatedAnswersToUpdate.size > 0) {
              const nextQuestions = baseQuestions.map((q) => {
                const nextAns = validatedAnswersToUpdate.get(q.id);
                if (nextAns === undefined) return q;
                const inputBasis = inputBasisByQuestion.get(q.id);
                const preWriteBasis = preWriteBasisByQuestion.get(q.id);
                const postBasis = computeQuestionAnswerBasis(postEval, q.id);
                const changedConcurrently =
                  inputBasis !== undefined && preWriteBasis !== undefined && inputBasis !== preWriteBasis;
                const nextBasis = changedConcurrently ? inputBasis : postBasis;
                const basisMatchesCurrent = !changedConcurrently && nextBasis === postBasis;
                if (basisMatchesCurrent) {
                  if (q.id === activeQuestionId) {
                    clearedStaleReason = true;
                  }
                  const { answerStaleReason: _clearedStale, ...restQ } = q;
                  return {
                    ...restQ,
                    answerSummary: nextAns,
                    answerBasis: nextBasis,
                    updatedAt: now,
                  };
                }
                return {
                  ...q,
                  answerSummary: nextAns,
                  answerBasis: nextBasis,
                  updatedAt: now,
                };
              });
              updated = syncPrimaryQuestionMirrors({
                ...updated,
                questions: nextQuestions,
                updatedAt: now,
              });
            } else if (validatedAnswersToUpdate.has(activeQuestionId)) {
              updated = updateProjectMeta(updated, { answerSummary: validatedAnswersToUpdate.get(activeQuestionId)! }, now);
            }
            if (validatedAnswersToUpdate.has(activeQuestionId)) {
              persistedAnswerSummary = validatedAnswersToUpdate.get(activeQuestionId);
            }
          }

          await writeProject(params.projectDir, updated);
          await regenerateDraftMarkdown(params.projectDir, updated, now);
        });
      }
    } catch (err) {
      // Preserve all landed worker findings while surfacing the synthesis error for the scientist.
      if (!params.isAborted()) {
        synthesisError = err instanceof Error ? err.message : String(err);
      }
    }
    return {
      ...(persistedAnswerSummary !== undefined ? { answerSummary: persistedAnswerSummary } : {}),
      addedChangeIds,
      ...(clearedStaleReason ? { clearedStaleReason: true } : {}),
      ...(synthesisError !== undefined ? { synthesisError } : {}),
    };
  }

  /**
   * Orchestrates any scientist `Test` or follow-up `Ask` request:
   * - If targeting a claim with existing `plannedTests`, launches 1 parallel worker per planned test
   *   directly (skipping the planner turn).
   * - Otherwise runs Stage 1 (Orchestrator) to plan parallel workstreams (saving them onto
   *   `targetClaim.plannedTests` in target mode) OR run a single worker / direct proposal.
   * - Stage 2 runs parallel workers (up to MAX_CONCURRENT_WORKERS = 8) with shared ID/budget locks,
   *   target-mode attachment enforcement, and progressive landing.
   * - Stage 3 runs 1 final synthesis turn after parallel workers complete.
   */
  async startOrchestratedAskRun(
    projectId: string,
    projectDir: string,
    prompt: string,
    options: StartAskRunOptions = {},
  ): Promise<V2LaunchedRun> {
    if (this.isClosed) {
      throw new Error("V2AgentRunner is closed and cannot launch new runs");
    }
    if (options.signal?.aborted) {
      throw new CheckAbortedError("Orchestrated ask run aborted before launch");
    }
    if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
      throw new CheckAbortedError("Orchestrated ask run deadline reached before launch");
    }

    const trimmedPrompt = assertNonEmptyString(prompt, "prompt");
    const project = await readProject(projectDir);
    const sources = await inspectSourcesQuick(projectDir, { fetchedSources: project.fetchedSources ?? [] });
    const { profiles: csvProfiles } = await profileProjectCsvSources(projectDir, sources);
    if (sources.length === 0 && options.planOnly !== true) {
      return this.startAskRun(projectId, projectDir, trimmedPrompt, options);
    }

    const beforeHashes = await readOnDiskCheckHashes(projectDir, project);
    const beforeEval = evaluateProject(project, beforeHashes);

    let targetClaim: EvaluatedClaim | undefined;
    if (options.claimId !== undefined) {
      const safeClaimId = assertValidId(options.claimId, "claimId");
      const found = beforeEval.claims.find((c) => c.claim.id === safeClaimId);
      if (!found) {
        throw new Error(`Claim "${safeClaimId}" not found in project "${project.id}"`);
      }
      if (found.claim.retiredAt !== undefined) {
        throw new Error(`Cannot target retired claim "${safeClaimId}"`);
      }
      targetClaim = found;
    }
    const isPlanOnly = options.planOnly === true;
    if (isPlanOnly && targetClaim === undefined) {
      throw new Error("planOnly requires a target claimId");
    }

    const { qCtx, effectiveRequestedQuestionId, allowedExistingClaimIds } = resolveTargetClaimQuestionScope(
      project,
      beforeEval,
      targetClaim,
      options.questionId,
      options.allowedExistingClaimIds,
    );
    const guidance = project.guidance ?? [];
    const rejectedNotes = extractRejectedChangeNotes(project.trackedChanges);
    const { program, choice } = this.resolveProgramChoice(options.choice);
    const hasLocalDataSources = csvProfiles.length > 0 || sources.some((s) => s.kind !== "pdf");
    const requireFigureForRun = hasLocalDataSources ? this.requireFigure : false;
    const sourcesSummaryText = `Source summaries (JSON):\n${JSON.stringify(sources, null, 2)}`;
    const questionAtLaunch = qCtx.activeQuestionText;

    const runId = generateValidId("orchestrate");
    const scratchParent = this.scratchRootFolder ?? (await ensureV2CheckRunsRoot());
    if (this.scratchRootFolder !== undefined) {
      await mkdir(scratchParent, { recursive: true });
    }
    await mkdir(this.packageCacheFolder, { recursive: true });
    await mkdir(this.pythonsFolder, { recursive: true });

    const disposableDirs = new Set<string>();
    const liveAgentRuns = new Set<AgentRun>();
    const waveAbortController = new AbortController();

    const createSubWorkspace = async (
      prefix: string,
      subRunId: string,
      wsOptions?: { includeSources?: boolean },
    ) => {
      const workDir = await realpath(await mkdtemp(path.join(scratchParent, prefix)));
      disposableDirs.add(workDir);
      const stagingRelDir = `${WORK_RUNS_REL_DIR}/${subRunId}`;
      const stagingDir = path.join(workDir, WORK_RUNS_REL_DIR, subRunId);
      const runLogFile = path.join(stagingDir, RUN_LOG_FILE);
      await populateDisposableWorkspace(projectDir, workDir, wsOptions);
      await mkdir(path.join(stagingDir, SCRIPTS_SUBDIR), { recursive: true });
      await initVerifiedRunLogFile(stagingDir, runLogFile);
      return { workDir, stagingDir, stagingRelDir, runLogFile };
    };

    interface TargetedWorkstream extends V2WorkstreamSpec {
      plannedTestSnapshot?: PlannedTestSnapshot;
    }

    const existingPlannedTests = targetClaim?.claim.plannedTests ?? [];
    const LEGACY_PLANNED_TEST_PROMPT_RE =
      /^(?:(?:run|execute|test)\s+(?:the\s+)?planned\s+tests?\b|(?:test|re-?check)\s+(?:this\s+hypothesis(?:\s+against\b.*)?|target\s+claim|[\w-]+)\s*\.?$)/i;
    const shouldRunSavedPlannedTests =
      options.runPlannedTests === true ||
      (options.runPlannedTests !== false && LEGACY_PLANNED_TEST_PROMPT_RE.test(trimmedPrompt));
    const directPlannedWorkstreams: TargetedWorkstream[] | undefined =
      !isPlanOnly && targetClaim !== undefined && existingPlannedTests.length > 0 && shouldRunSavedPlannedTests
        ? existingPlannedTests.map((pt, idx) => {
            const role: PlannedTestRole | undefined = pt.role;
            return {
              id: isValidId(pt.id) ? pt.id : `plan-${idx + 1}`,
              title: pt.text.slice(0, 80),
              goal: pt.text,
              kind: hasLocalDataSources ? ("mixed" as const) : ("papers" as const),
              estimatedSpeed: idx === 0 ? ("fast" as const) : ("medium" as const),
              ...(role !== undefined ? { role } : {}),
              plannedTestSnapshot: { id: pt.id, text: pt.text, ...(role !== undefined ? { role } : {}) },
            };
          })
        : undefined;

    const report: V2ActiveRunReport = {
      id: runId,
      kind: "orchestrate",
      label: isPlanOnly
        ? "Planning tests"
        : directPlannedWorkstreams !== undefined
          ? "Testing in parallel"
          : targetClaim !== undefined
            ? "Testing hypothesis"
            : trimmedPrompt.slice(0, 80),
      ...(options.claimId !== undefined ? { claimId: options.claimId } : {}),
      questionId: qCtx.activeQuestionId,
      agentProgram: choice.agentProgram,
      model: choice.model,
      startedAt: new Date().toISOString(),
      progress: isPlanOnly
        ? "Planning tests…"
        : directPlannedWorkstreams !== undefined
          ? `Running ${directPlannedWorkstreams.length} planned test(s)…`
          : "Planning analysis…",
      workers:
        directPlannedWorkstreams !== undefined
          ? directPlannedWorkstreams.map((ws) => ({
              id: ws.id,
              title: ws.title,
              status: "queued" as const,
            }))
          : [],
    };

    const author: AuthorStamp = {
      actor: "agent",
      agentProgram: choice.agentProgram,
      model: choice.model,
    };

    let plannerWs: Awaited<ReturnType<typeof createSubWorkspace>> | undefined;
    let plannerAgentRun: AgentRun | undefined;
    if (directPlannedWorkstreams === undefined) {
      try {
        plannerWs = await createSubWorkspace("deep-dive-v2-task-orch-", runId);
        const planPrompt = createTaskOrchestratorPlanPrompt(trimmedPrompt, project, beforeEval, sources, {
          csvProfiles,
          guidance,
          rejectedNotes,
          ...(qCtx.activeQuestion !== undefined ? { activeQuestion: qCtx.activeQuestion } : {}),
          ...(qCtx.otherQuestions.length > 0 ? { otherQuestions: qCtx.otherQuestions } : {}),
          ...(qCtx.otherQuestions.length > 0 && qCtx.reusableChecks.length > 0
            ? { reusableChecks: qCtx.reusableChecks }
            : {}),
          ...(targetClaim !== undefined ? { targetClaim } : {}),
          ...(options.isHypothesis === true ? { isHypothesis: true } : {}),
          ...(isPlanOnly ? { planOnly: true } : {}),
          runtimeDescription: describeV2PythonRuntime(),
        });
        const plannerInstruction = buildOrchestratorPlanProtocolInstructions(
          plannerWs.stagingRelDir,
          planPrompt,
          !isPlanOnly,
          isPlanOnly,
        );
        plannerAgentRun = program.startRun(
          {
            boardFolder: plannerWs.workDir,
            instruction: plannerInstruction,
            model: choice.model,
            ...(choice.effort !== undefined ? { effort: choice.effort } : {}),
            runLogFile: plannerWs.runLogFile,
            packageCacheFolder: this.packageCacheFolder,
            pythonsFolder: this.pythonsFolder,
            uvPath: this.uvPath,
            ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
            extraWritableFolders: [plannerWs.stagingDir],
            webAccess: false,
            disableHotSpare: true,
          },
          (message: string) => {
            const cleaned = cleanWorkerProgress(message);
            if (cleaned.length === 0) return;
            report.progress = cleaned;
            this.emit("changed", projectId);
          },
        );
        liveAgentRuns.add(plannerAgentRun);
      } catch (err) {
        await Promise.allSettled([...disposableDirs].map((dir) => rm(dir, { recursive: true, force: true })));
        throw err;
      }
    }

    let donePromise: Promise<V2RunOutcome> = Promise.resolve({
      runId,
      kind: "orchestrate",
      ...(options.claimId !== undefined ? { claimId: options.claimId } : {}),
      agentProgram: choice.agentProgram,
      model: choice.model,
      stopped: true,
      executedCheckCount: 0,
    });

    const stopAllLiveRuns = async () => {
      await Promise.allSettled(Array.from(liveAgentRuns).map((r) => r.stop()));
    };
    const stop = async () => {
      tracked.stopped = true;
      if (!waveAbortController.signal.aborted) {
        waveAbortController.abort("run-stopped");
      }
      await stopAllLiveRuns();
      await donePromise.catch(() => {});
    };

    const tracked: TrackedActiveRun = {
      projectId,
      runId,
      report,
      agentRun: plannerAgentRun,
      stopped: false,
      done: donePromise,
      stop,
    };

    const onExternalAbort = () => {
      tracked.stopped = true;
      if (!waveAbortController.signal.aborted) {
        waveAbortController.abort(options.signal?.reason ?? "aborted");
      }
      void stopAllLiveRuns();
    };
    if (options.signal) {
      if (options.signal.aborted) onExternalAbort();
      else options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    if (options.deadlineMs !== undefined) {
      const remaining = Math.max(0, options.deadlineMs - Date.now());
      deadlineTimer = setTimeout(() => {
        if (!waveAbortController.signal.aborted) waveAbortController.abort("deadline-exceeded");
        void stopAllLiveRuns();
      }, remaining);
    }

    const removeCompletedPlannedTest = (
      claimIdToUpdate: string,
      snapshot: PlannedTestSnapshot,
    ): Promise<void> => removeCompletedPlannedTestIfUnchanged(projectDir, claimIdToUpdate, snapshot);

    const runSingleWorker = async (): Promise<V2RunOutcome> => {
      const promptContext = {
        csvProfiles,
        guidance,
        rejectedNotes,
        isFollowUp: true,
        ...(qCtx.activeQuestion !== undefined ? { activeQuestion: qCtx.activeQuestion } : {}),
        ...(qCtx.otherQuestions.length > 0 ? { otherQuestions: qCtx.otherQuestions } : {}),
        ...(qCtx.otherQuestions.length > 0 && qCtx.reusableChecks.length > 0
          ? { reusableChecks: qCtx.reusableChecks }
          : {}),
        ...(targetClaim !== undefined ? { targetClaim } : {}),
      };
      const singlePrompt =
        options.isHypothesis === true
          ? createHypothesisPrompt(trimmedPrompt, project, beforeEval, sources, promptContext)
          : createAskPrompt(trimmedPrompt, options.kind ?? "ask", project, beforeEval, sources, promptContext);
      const ws = await createSubWorkspace("deep-dive-v2-task-single-", generateValidId("ask"));
      if (tracked.stopped || waveAbortController.signal.aborted) {
        return {
          runId,
          kind: "orchestrate",
          ...(options.claimId !== undefined ? { claimId: options.claimId } : {}),
          agentProgram: choice.agentProgram,
          model: choice.model,
          stopped: true,
          executedCheckCount: 0,
        };
      }
      report.progress = targetClaim !== undefined ? "Running test on your files…" : "Running analysis…";
      this.emit("changed", projectId);
      const singleInstruction = buildStagingProtocolInstructions(ws.stagingRelDir, singlePrompt, undefined, {
        ...(this.pythonCommand !== undefined ? { pythonPath: this.pythonCommand } : {}),
        requireFigure: requireFigureForRun,
      });
      const singleTurnResult = await this.runWorkerWithPreflightRepair({
        projectId,
        projectDir,
        workDir: ws.workDir,
        stagingDir: ws.stagingDir,
        stagingRelDir: ws.stagingRelDir,
        runLogFile: ws.runLogFile,
        instruction: singleInstruction,
        program,
        choice,
        runKind: report.kind,
        isStopped: () => tracked.stopped,
        signal: waveAbortController.signal,
        ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
        liveAgentRuns,
        onProgress: (cleaned) => {
          report.progress = cleaned;
          this.emit("changed", projectId);
        },
        onRepairStart: () => {
          report.progress = "Repairing proposal…";
          this.emit("changed", projectId);
        },
        preflightOptions: {
          ...(options.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
          ...(allowedExistingClaimIds !== undefined ? { allowedExistingClaimIds } : {}),
          ...(options.allowPublishedValueDataChecks !== undefined
            ? { allowPublishedValueDataChecks: options.allowPublishedValueDataChecks }
            : {}),
        },
        ...(targetClaim !== undefined
          ? {
              prepareProposal: () =>
                prepareTargetModeWorkerProposal(ws.stagingDir, targetClaim.claim.id, undefined, allowedExistingClaimIds, {
                  allowTargetRecovery: true,
                  projectDir,
                }),
            }
          : {}),
      });
      if (singleTurnResult.stopped) {
        return {
          runId,
          kind: "orchestrate",
          ...(options.claimId !== undefined ? { claimId: options.claimId } : {}),
          agentProgram: choice.agentProgram,
          model: choice.model,
          stopped: true,
          executedCheckCount: 0,
        };
      }
      if (singleTurnResult.fatalTurn1Error !== undefined) {
        return {
          runId,
          kind: "orchestrate",
          ...(options.claimId !== undefined ? { claimId: options.claimId } : {}),
          agentProgram: choice.agentProgram,
          model: choice.model,
          stopped: false,
          executedCheckCount: 0,
          error: singleTurnResult.fatalTurn1Error,
        };
      }
      const targetPrep =
        singleTurnResult.reportedNeedsData !== undefined
          ? { reportedNeedsData: singleTurnResult.reportedNeedsData }
          : {};
      const ingestion = await ingestAgentProposal(projectDir, runId, author, {
        stagingDir: ws.stagingDir,
        pythonsFolder: this.pythonsFolder,
        uvPath: this.uvPath,
        sandboxMode: this.sandboxMode,
        requireFigure: requireFigureForRun,
        ...(this.pythonCommand !== undefined ? { pythonCommand: this.pythonCommand } : {}),
        ...(this.resolvePythonEnv !== undefined ? { resolvePythonEnv: this.resolvePythonEnv } : {}),
        ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
        signal: waveAbortController.signal,
        ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
        ...(options.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
        ...(allowedExistingClaimIds !== undefined ? { allowedExistingClaimIds } : {}),
        ...(options.maxCheckExecutions !== undefined ? { maxCheckExecutions: options.maxCheckExecutions } : {}),
        ...(options.allowPublishedValueDataChecks !== undefined
          ? { allowPublishedValueDataChecks: options.allowPublishedValueDataChecks }
          : {}),
        expectedQuestion: questionAtLaunch,
        questionId: qCtx.activeQuestionId,
      });
      if (targetClaim !== undefined && targetPrep.reportedNeedsData !== undefined) {
        await persistTargetNeedsDataIfUnverified(
          projectDir,
          targetClaim.claim.id,
          targetPrep.reportedNeedsData,
          ingestion,
        );
      }
      await options.onWorkerIngested?.(ingestion);
      this.emit("changed", projectId);
      return {
        runId,
        kind: "orchestrate",
        ...(options.claimId !== undefined ? { claimId: options.claimId } : {}),
        agentProgram: choice.agentProgram,
        model: choice.model,
        stopped: false,
        ingestion,
        executedCheckCount: ingestion.executedCheckCount,
      };
    };

    const done: Promise<V2RunOutcome> = (async (): Promise<V2RunOutcome> => {
      let workstreams: TargetedWorkstream[];

      if (directPlannedWorkstreams !== undefined) {
        workstreams = directPlannedWorkstreams;
      } else {
        let plannerErr: string | undefined;
        try {
          await plannerAgentRun!.done;
        } catch (err) {
          if (!tracked.stopped && !waveAbortController.signal.aborted) {
            plannerErr = err instanceof Error ? err.message : String(err);
          }
        } finally {
          if (plannerAgentRun !== undefined) {
            liveAgentRuns.delete(plannerAgentRun);
          }
        }

        if (tracked.stopped || waveAbortController.signal.aborted) {
          return {
            runId,
            kind: "orchestrate",
            ...(options.claimId !== undefined ? { claimId: options.claimId } : {}),
            agentProgram: choice.agentProgram,
            model: choice.model,
            stopped: true,
            executedCheckCount: 0,
          };
        }

        let rawPlan: unknown;
        if (plannerErr === undefined && plannerWs !== undefined) {
          try {
            const planPath = await resolveNonSymlinkFileInside(plannerWs.stagingDir, PROPOSAL_FILE, PROPOSAL_FILE);
            rawPlan = JSON.parse(await readFile(planPath, "utf8"));
          } catch {
            rawPlan = undefined;
          }
        }

        const planResult = parseOrchestratorPlan(rawPlan, { hasTabularSources: hasLocalDataSources });
        const planOnlyWorkstreams =
          isPlanOnly
            ? planResult.kind === "plan"
              ? planResult.workstreams
              : parsePlanOnlyWorkstreams(rawPlan, hasLocalDataSources)
            : [];

        if (isPlanOnly) {
          if (planOnlyWorkstreams.length === 0 || targetClaim === undefined) {
            return {
              runId,
              kind: "orchestrate",
              ...(options.claimId !== undefined ? { claimId: options.claimId } : {}),
              agentProgram: choice.agentProgram,
              model: choice.model,
              stopped: false,
              executedCheckCount: 0,
              ...(plannerErr !== undefined ? { error: plannerErr } : {}),
            };
          }
          workstreams = planOnlyWorkstreams.map((ws) => ({ ...ws }));
        } else {
          const isDirectProposalObject =
            isPlainObject(rawPlan) &&
            !Array.isArray(rawPlan.workstreams) &&
            rawPlan.singleWorker !== true &&
            (Array.isArray(rawPlan.checks) || Array.isArray(rawPlan.changes));

          // Direct proposal (including single-turn agents or no-op `{ checks: [], changes: [] }` responses).
          if ((planResult.kind === "direct-proposal" || isDirectProposalObject) && plannerWs !== undefined) {
            const directTargetPrep =
              targetClaim !== undefined
                ? await prepareTargetModeWorkerProposal(
                    plannerWs.stagingDir,
                    targetClaim.claim.id,
                    undefined,
                    allowedExistingClaimIds,
                    { allowTargetRecovery: true, projectDir },
                  )
                : {};
            const ingestion = await ingestAgentProposal(projectDir, runId, author, {
              stagingDir: plannerWs.stagingDir,
              pythonsFolder: this.pythonsFolder,
              uvPath: this.uvPath,
              sandboxMode: this.sandboxMode,
              requireFigure: requireFigureForRun,
              ...(this.pythonCommand !== undefined ? { pythonCommand: this.pythonCommand } : {}),
              ...(this.resolvePythonEnv !== undefined ? { resolvePythonEnv: this.resolvePythonEnv } : {}),
              ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
              signal: waveAbortController.signal,
              ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
              ...(options.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
              ...(allowedExistingClaimIds !== undefined ? { allowedExistingClaimIds } : {}),
              ...(options.maxCheckExecutions !== undefined ? { maxCheckExecutions: options.maxCheckExecutions } : {}),
              expectedQuestion: questionAtLaunch,
              questionId: qCtx.activeQuestionId,
            });
            if (targetClaim !== undefined && directTargetPrep.reportedNeedsData !== undefined) {
              await persistTargetNeedsDataIfUnverified(
                projectDir,
                targetClaim.claim.id,
                directTargetPrep.reportedNeedsData,
                ingestion,
              );
            }
            await options.onWorkerIngested?.(ingestion);
            this.emit("changed", projectId);
            return {
              runId,
              kind: "orchestrate",
              ...(options.claimId !== undefined ? { claimId: options.claimId } : {}),
              agentProgram: choice.agentProgram,
              model: choice.model,
              stopped: false,
              ingestion,
              executedCheckCount: ingestion.executedCheckCount,
            };
          }

          if (planResult.kind !== "plan") {
            return runSingleWorker();
          }

          workstreams = planResult.workstreams.map((ws) => ({ ...ws }));
        }

        // In target mode with previously empty plannedTests, persist the planned workstreams onto
        // targetClaim.plannedTests before running so the user sees the test checklist and executed
        // items are checked off cleanly as checks land.
        if (targetClaim !== undefined) {
          const generatedPlannedTests = sanitizePlannedTests(
            workstreams.map((ws) => ({
              text: ws.goal,
              role: ws.role ?? "primary",
            })),
            "plannedTests",
          );
          for (let i = 0; i < workstreams.length; i += 1) {
            const gen = generatedPlannedTests[i]!;
            const genRole: PlannedTestRole = gen.role ?? "primary";
            workstreams[i]!.plannedTestSnapshot = { id: gen.id, text: gen.text, role: genRole };
            workstreams[i]!.role = genRole;
          }
          let persistedPlannedTests = false;
          await withProjectLock(projectDir, async () => {
            const latest = await readProject(projectDir);
            const idx = latest.claims.findIndex((c) => c.id === targetClaim.claim.id && c.retiredAt === undefined);
            if (idx === -1) return;
            const currentClaim = latest.claims[idx]!;
            const latestPrimaryQId = getNormalizedProjectQuestions(latest)[0]?.id ?? DEFAULT_QUESTION_ID;
            if (
              effectiveRequestedQuestionId !== undefined &&
              !getClaimQuestionIds(currentClaim, latestPrimaryQId).includes(qCtx.activeQuestionId)
            ) {
              return;
            }
            // Preserve planned tests concurrently added by the scientist while planning was in flight.
            if ((currentClaim.plannedTests?.length ?? 0) > 0) return;
            const now = new Date().toISOString();
            const nextClaims = latest.claims.map((c, i) =>
              i === idx ? { ...c, plannedTests: generatedPlannedTests, updatedAt: now } : c,
            );
            const nextProject: DraftProject = { ...latest, claims: nextClaims, updatedAt: now };
            await writeProject(projectDir, nextProject);
            await regenerateDraftMarkdown(projectDir, nextProject, now);
            persistedPlannedTests = true;
          });
          if (!persistedPlannedTests) {
            for (const ws of workstreams) {
              delete ws.plannedTestSnapshot;
            }
          }
        }

        if (isPlanOnly) {
          this.emit("changed", projectId);
          return {
            runId,
            kind: "orchestrate",
            ...(options.claimId !== undefined ? { claimId: options.claimId } : {}),
            agentProgram: choice.agentProgram,
            model: choice.model,
            stopped: false,
            executedCheckCount: 0,
          };
        }
      }

      // Stage 2: Execute planned parallel workstreams with progressive landing, shared ID reservation, and shared budget.
      report.label = targetClaim !== undefined ? "Testing in parallel" : "Investigating in parallel";
      report.workers = workstreams.map((ws) => ({
        id: ws.id,
        title: ws.title,
        status: "queued" as const,
      }));
      report.progress = `Running ${workstreams.length} parallel workers…`;
      this.emit("changed", projectId);

      const latestAtWaveStart = await readProject(projectDir);
      const reservedCheckIds = new Set<string>(Object.keys(latestAtWaveStart.checks));
      const reservedClaimIds = new Set<string>(latestAtWaveStart.claims.map((c) => c.id));
      for (const chg of latestAtWaveStart.trackedChanges) {
        if (chg.kind === "add-claim" && chg.status === "pending") {
          reservedClaimIds.add(chg.claimId);
        }
      }
      const sharedCheckBudget = new SharedCheckBudget(options.maxCheckExecutions);

      const updateWorkerState = (workerId: string, patch: Partial<V2WorkerProgressItem>) => {
        const entry = report.workers?.find((w) => w.id === workerId);
        if (!entry) return;
        Object.assign(entry, patch);
        const doneCount = report.workers?.filter((w) => w.status === "done").length ?? 0;
        report.progress = `${doneCount} of ${workstreams.length} complete`;
        this.emit("changed", projectId);
      };

      const sourceNames = sources.map((s) => s.name);
      const workerOutcomes = await runWithConcurrency(
        workstreams,
        MAX_CONCURRENT_WORKERS,
        async (ws) => {
          updateWorkerState(ws.id, { status: "running", progress: "Starting…" });
          const workerRunId = generateValidId(`worker-${ws.id}`);
          try {
            const workerWs = await createSubWorkspace(`deep-dive-v2-w-${ws.id}-`, workerRunId);
            if (tracked.stopped || waveAbortController.signal.aborted) {
              updateWorkerState(ws.id, { status: "stopped" });
              return { ws, stopped: true as const };
            }
            const plannedRole: PlannedTestRole | undefined = ws.role;
            const scopedGoal =
              directPlannedWorkstreams !== undefined
                ? ws.goal
                : `${ws.goal} (Scientist request: ${trimmedPrompt})`;
            const workerPrompt = createWorkerTaskPrompt(
              project,
              { ...ws, goal: scopedGoal },
              workstreams,
              sourceNames,
              {
                csvProfiles,
                guidance,
                rejectedNotes,
                isFollowUp: true,
                ...(qCtx.activeQuestion !== undefined ? { activeQuestion: qCtx.activeQuestion } : {}),
                ...(qCtx.otherQuestions.length > 0 ? { otherQuestions: qCtx.otherQuestions } : {}),
                ...(qCtx.otherQuestions.length > 0 && qCtx.existingFindings.length > 0
                  ? { existingFindings: qCtx.existingFindings }
                  : {}),
                ...(qCtx.otherQuestions.length > 0 && qCtx.reusableChecks.length > 0
                  ? { reusableChecks: qCtx.reusableChecks }
                  : {}),
                ...(targetClaim !== undefined
                  ? {
                      targetClaimId: targetClaim.claim.id,
                      targetClaimRawText: targetClaim.claim.text,
                      targetClaimText: targetClaim.renderedText,
                      targetClaimEvidence: summarizeTargetClaimEvidence(targetClaim, project, beforeEval),
                      ...(plannedRole !== undefined ? { targetTestRole: plannedRole } : {}),
                    }
                  : {}),
              },
            );
            const workerInstruction = buildStagingProtocolInstructions(
              workerWs.stagingRelDir,
              workerPrompt,
              sourcesSummaryText,
              {
                ...(this.pythonCommand !== undefined ? { pythonPath: this.pythonCommand } : {}),
                requireFigure: ws.kind === "papers" ? false : requireFigureForRun,
              },
            );
            const workerTurnResult = await this.runWorkerWithPreflightRepair({
              projectId,
              projectDir,
              workDir: workerWs.workDir,
              stagingDir: workerWs.stagingDir,
              stagingRelDir: workerWs.stagingRelDir,
              runLogFile: workerWs.runLogFile,
              instruction: workerInstruction,
              program,
              choice,
              runKind: report.kind,
              isStopped: () => tracked.stopped,
              signal: waveAbortController.signal,
              ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
              liveAgentRuns,
              onProgress: (cleaned) => {
                updateWorkerState(ws.id, { progress: cleaned });
              },
              onRepairStart: () => {
                updateWorkerState(ws.id, { progress: "Repairing proposal…" });
              },
              preflightOptions: {
                ...(options.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
                ...(allowedExistingClaimIds !== undefined ? { allowedExistingClaimIds } : {}),
                ...(options.allowPublishedValueDataChecks !== undefined
                  ? { allowPublishedValueDataChecks: options.allowPublishedValueDataChecks }
                  : {}),
              },
              dedup: {
                workstreamId: ws.id,
                reservedCheckIds,
                reservedClaimIds,
              },
              ...(targetClaim !== undefined
                ? {
                    prepareProposal: () =>
                      prepareTargetModeWorkerProposal(
                        workerWs.stagingDir,
                        targetClaim.claim.id,
                        plannedRole,
                        allowedExistingClaimIds,
                        { allowTargetRecovery: true, projectDir },
                      ),
                  }
                : {}),
            });
            if (workerTurnResult.stopped) {
              updateWorkerState(ws.id, { status: "stopped" });
              return { ws, stopped: true as const };
            }
            if (workerTurnResult.fatalTurn1Error !== undefined) {
              updateWorkerState(ws.id, { status: "failed", error: workerTurnResult.fatalTurn1Error });
              return { ws, error: workerTurnResult.fatalTurn1Error };
            }
            const targetPrep =
              workerTurnResult.reportedNeedsData !== undefined
                ? { reportedNeedsData: workerTurnResult.reportedNeedsData }
                : {};

            updateWorkerState(ws.id, { progress: "Validating and running checks…" });
            const ingestion = await ingestAgentProposal(projectDir, workerRunId, author, {
              stagingDir: workerWs.stagingDir,
              pythonsFolder: this.pythonsFolder,
              uvPath: this.uvPath,
              sandboxMode: this.sandboxMode,
              requireFigure: ws.kind === "papers" ? false : requireFigureForRun,
              ...(this.pythonCommand !== undefined ? { pythonCommand: this.pythonCommand } : {}),
              ...(this.resolvePythonEnv !== undefined ? { resolvePythonEnv: this.resolvePythonEnv } : {}),
              ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
              signal: waveAbortController.signal,
              ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
              ...(options.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
              ...(allowedExistingClaimIds !== undefined ? { allowedExistingClaimIds } : {}),
              sharedCheckBudget,
              expectedQuestion: questionAtLaunch,
              questionId: qCtx.activeQuestionId,
              suppressAnswerSummary: true,
            });

            if (targetClaim !== undefined && targetPrep.reportedNeedsData !== undefined) {
              await persistTargetNeedsDataIfUnverified(
                projectDir,
                targetClaim.claim.id,
                targetPrep.reportedNeedsData,
                ingestion,
              );
            }

            if (
              targetClaim !== undefined &&
              ws.plannedTestSnapshot !== undefined &&
              didWorkerLandVerifiedCheckOnClaim(ingestion, targetClaim.claim.id, ws.plannedTestSnapshot.role)
            ) {
              await removeCompletedPlannedTest(targetClaim.claim.id, ws.plannedTestSnapshot);
            }

            if (!tracked.stopped && !waveAbortController.signal.aborted) {
              await options.onWorkerIngested?.(ingestion);
            }

            updateWorkerState(ws.id, {
              status: "done",
              progress: "Done",
              findingsAdded: ingestion.addedChangeIds.length,
              checksAdded: ingestion.addedCheckIds.length,
            });
            this.emit("changed", projectId);
            return { ws, ingestion };
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const wasStopped = tracked.stopped || waveAbortController.signal.aborted;
            updateWorkerState(ws.id, {
              status: wasStopped ? "stopped" : "failed",
              ...(wasStopped ? {} : { error: msg }),
            });
            return wasStopped ? { ws, stopped: true as const } : { ws, error: msg };
          }
        },
        {
          signal: waveAbortController.signal,
          isRateLimitResult: (out) => "error" in out && typeof out.error === "string" && isRateLimitError(out.error),
          onSkipped: (ws) => {
            updateWorkerState(ws.id, { status: "stopped" });
            return { ws, stopped: true as const };
          },
        },
      );

      const allAddedCheckIds: string[] = [];
      const allAddedChangeIds: string[] = [];
      const allRejectedItems: IngestAgentProposalResult["rejectedItems"] = [];
      let totalExecutedChecks = 0;
      let succeededWorkers = 0;
      const workerSummaries: Array<{ title: string; findingsAdded: number; checksAdded: number }> = [];
      const workerErrors: string[] = [];
      for (const settled of workerOutcomes) {
        if (settled.status === "rejected") {
          workerErrors.push(settled.reason instanceof Error ? settled.reason.message : String(settled.reason));
          continue;
        }
        const outcome = settled.value;
        if ("ingestion" in outcome && outcome.ingestion !== undefined) {
          succeededWorkers += 1;
          totalExecutedChecks += outcome.ingestion.executedCheckCount;
          allAddedCheckIds.push(...outcome.ingestion.addedCheckIds);
          allAddedChangeIds.push(...outcome.ingestion.addedChangeIds);
          allRejectedItems.push(...outcome.ingestion.rejectedItems);
          workerSummaries.push({
            title: outcome.ws.title,
            findingsAdded: outcome.ingestion.addedChangeIds.length,
            checksAdded: outcome.ingestion.addedCheckIds.length,
          });
        } else if ("error" in outcome && typeof outcome.error === "string") {
          workerErrors.push(`${outcome.ws.title}: ${outcome.error}`);
        }
      }

      if (succeededWorkers === 0) {
        return {
          runId,
          kind: "orchestrate",
          ...(options.claimId !== undefined ? { claimId: options.claimId } : {}),
          agentProgram: choice.agentProgram,
          model: choice.model,
          stopped: tracked.stopped || waveAbortController.signal.aborted,
          executedCheckCount: totalExecutedChecks,
          ...(workerErrors.length > 0 ? { error: workerErrors.join("; ") } : {}),
        };
      }

      const partialFailures =
        workerErrors.length > 0
          ? { succeeded: succeededWorkers, failed: workerErrors.length, errors: [...workerErrors] }
          : undefined;

      // Stage 3: Final synthesis turn after parallel Ask/Test workers (and any automatic robustness checks) finish.
      let synthesizedAnswerSummary: string | undefined;
      let synthesisError: string | undefined;
      let ranPreSynthesisRobustness = false;
      if (
        !tracked.stopped &&
        !waveAbortController.signal.aborted &&
        (options.deadlineMs === undefined || Date.now() < options.deadlineMs)
      ) {
        await this.runAutoRobustnessBeforeSynthesis(projectDir, allAddedCheckIds, allAddedChangeIds, {
          signal: waveAbortController.signal,
          ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
          onStart: () => {
            report.progress = "Running automatic robustness checks…";
            this.emit("changed", projectId);
          },
        });
        ranPreSynthesisRobustness = true;
        if (!tracked.stopped && !waveAbortController.signal.aborted) {
          report.progress = "Synthesizing results…";
          this.emit("changed", projectId);
          const synthResult = await this.runWaveSynthesisPass({
            projectDir,
            questionAtLaunch,
            activeQuestionId: qCtx.activeQuestionId,
            program,
            choice,
            workerSummaries,
            createSubWorkspace,
            liveAgentRuns,
            isAborted: () => tracked.stopped || waveAbortController.signal.aborted,
            ...(targetClaim !== undefined ? { targetClaimId: targetClaim.claim.id } : {}),
          });
          synthesizedAnswerSummary = synthResult.answerSummary;
          if (synthResult.synthesisError !== undefined) {
            synthesisError = synthResult.synthesisError;
          }
          if (synthResult.answerSummary === undefined && !tracked.stopped && !waveAbortController.signal.aborted) {
            await this.markQuestionAnswerStale(projectDir, qCtx.activeQuestionId, "synthesis-failed");
          }
          allAddedChangeIds.push(...synthResult.addedChangeIds);
        }
      } else if (!tracked.stopped && !waveAbortController.signal.aborted) {
        await this.markQuestionAnswerStale(projectDir, qCtx.activeQuestionId, "synthesis-failed");
      }

      const finalProject = await readProject(projectDir);
      const finalHashes = await readOnDiskCheckHashes(projectDir, finalProject);
      const finalEval = evaluateProject(finalProject, finalHashes);
      const diff = computeBriefingDiff(beforeEval, finalEval);
      this.emit("changed", projectId);
      return {
        runId,
        kind: "orchestrate",
        ...(options.claimId !== undefined ? { claimId: options.claimId } : {}),
        agentProgram: choice.agentProgram,
        model: choice.model,
        stopped: tracked.stopped || waveAbortController.signal.aborted,
        executedCheckCount: totalExecutedChecks,
        ...(ranPreSynthesisRobustness ? { ranPreSynthesisRobustness: true } : {}),
        ...(partialFailures !== undefined ? { partialFailures } : {}),
        ...(synthesisError !== undefined ? { synthesisError } : {}),
        ingestion: {
          before: beforeEval,
          after: finalEval,
          diff,
          addedCheckIds: allAddedCheckIds,
          addedChangeIds: allAddedChangeIds,
          rejectedItems: allRejectedItems,
          executedCheckCount: totalExecutedChecks,
          ...(synthesizedAnswerSummary !== undefined ? { answerSummary: synthesizedAnswerSummary } : {}),
        },
      };
    })().finally(async () => {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      if (options.signal) options.signal.removeEventListener("abort", onExternalAbort);
      await Promise.allSettled([...disposableDirs].map((dir) => rm(dir, { recursive: true, force: true })));
      const projectRuns = this.activeRuns.get(projectId);
      if (projectRuns?.has(runId)) {
        projectRuns.delete(runId);
        if (projectRuns.size === 0) this.activeRuns.delete(projectId);
        this.emit("changed", projectId);
      }
    });

    donePromise = done;
    tracked.done = done;
    let projectMap = this.activeRuns.get(projectId);
    if (!projectMap) {
      projectMap = new Map();
      this.activeRuns.set(projectId, projectMap);
    }
    projectMap.set(runId, tracked);
    this.emit("changed", projectId);

    return {
      runId,
      report: cloneActiveRunReport(report),
      done,
      stop,
    };
  }

  /**
   * Launches one parallel worker agent per runnable Hypothesis (queueing ALL runnable
   * Hypotheses, up to MAX_CONCURRENT_WORKERS = 8 at once, 1 worker per Hypothesis),
   * passing structured targetClaimId so each promotes cleanly into 1 Finding.
   */
  async startParallelNextTestsRun(
    projectId: string,
    projectDir: string,
    claimIds: readonly string[],
    options: StartParallelNextTestsRunOptions = {},
  ): Promise<V2LaunchedRun> {
    if (this.isClosed) {
      throw new Error("V2AgentRunner is closed and cannot launch new runs");
    }
    const project = await readProject(projectDir);
    const beforeHashes = await readOnDiskCheckHashes(projectDir, project);
    const beforeEval = evaluateProject(project, beforeHashes);
    const qCtx = resolveRunQuestionContext(project, beforeEval, options.questionId);
    const sources = await inspectSourcesQuick(projectDir, { fetchedSources: project.fetchedSources ?? [] });
    const { profiles: csvProfiles } = await profileProjectCsvSources(projectDir, sources);
    const guidance = project.guidance ?? [];
    const rejectedNotes = extractRejectedChangeNotes(project.trackedChanges);
    const { program, choice } = this.resolveProgramChoice(options.choice);
    const hasLocalDataSources = csvProfiles.length > 0 || sources.some((s) => s.kind !== "pdf");
    const requireFigureForRun = hasLocalDataSources ? this.requireFigure : false;
    const sourceNames = sources.map((s) => s.name);
    const sourcesSummaryText = `Source summaries (JSON):\n${JSON.stringify(sources, null, 2)}`;
    const allowedExistingClaimIds = resolveAllowedExistingClaimIds(
      project,
      qCtx.activeQuestionId,
      options.questionId,
      options.allowedExistingClaimIds,
    );

    const targetClaims: EvaluatedClaim[] = [];
    const seen = new Set<string>();
    for (const rawId of claimIds) {
      const safeId = assertValidId(rawId, "claimId");
      if (seen.has(safeId)) continue;
      const found = beforeEval.claims.find((c) => c.claim.id === safeId && c.claim.retiredAt === undefined);
      if (found) {
        seen.add(safeId);
        targetClaims.push(found);
      }
    }
    if (targetClaims.length === 0) {
      throw new Error("No testable next tests found to run.");
    }

    interface ParallelNextTestWorkItem {
      workerId: string;
      claim: EvaluatedClaim;
      plannedTestSnapshot?: PlannedTestSnapshot;
      role?: PlannedTestRole;
      ws: V2WorkstreamSpec;
    }

    const workItems: ParallelNextTestWorkItem[] = [];
    for (const target of targetClaims) {
      const cid = target.claim.id;
      const planned = target.claim.plannedTests ?? [];
      if (planned.length > 0) {
        for (let ptIdx = 0; ptIdx < planned.length; ptIdx += 1) {
          const pt = planned[ptIdx]!;
          const role: PlannedTestRole | undefined = pt.role;
          const workerId = `${cid}-${isValidId(pt.id) ? pt.id : `pt-${ptIdx + 1}`}`.slice(0, 64);
          workItems.push({
            workerId,
            claim: target,
            plannedTestSnapshot: { id: pt.id, text: pt.text, ...(role !== undefined ? { role } : {}) },
            ...(role !== undefined ? { role } : {}),
            ws: {
              id: workerId,
              title: pt.text.slice(0, 78),
              goal:
                role !== undefined
                  ? `Execute this planned ${role} test for hypothesis "${cid}" (${target.renderedText}): ${pt.text} (or report proposedNeedsData if the current files lack the measurement).`
                  : `Execute this planned test for hypothesis "${cid}" (${target.renderedText}): ${pt.text} (choose the appropriate evidence role: primary, control, or break-it; or report proposedNeedsData if the current files lack the measurement).`,
              kind: hasLocalDataSources ? "mixed" : "papers",
              estimatedSpeed: ptIdx === 0 ? "fast" : "medium",
              ...(role !== undefined ? { role } : {}),
            },
          });
        }
      } else {
        workItems.push({
          workerId: cid,
          claim: target,
          role: "primary",
          ws: {
            id: cid,
            title: target.renderedText.slice(0, 78),
            goal: `Test this hypothesis directly against the project sources using reproducible check(s) attached to "${cid}" (or report proposedNeedsData if the current files lack the measurement): ${target.renderedText}`,
            kind: hasLocalDataSources ? "mixed" : "papers",
            estimatedSpeed: "medium",
            role: "primary",
          },
        });
      }
    }
    const workstreamSpecs = workItems.map((item) => item.ws);

    const runId = generateValidId("orchestrate");
    const scratchParent = this.scratchRootFolder ?? (await ensureV2CheckRunsRoot());
    if (this.scratchRootFolder !== undefined) {
      await mkdir(scratchParent, { recursive: true });
    }
    await mkdir(this.packageCacheFolder, { recursive: true });
    await mkdir(this.pythonsFolder, { recursive: true });

    const disposableDirs = new Set<string>();
    const liveAgentRuns = new Set<AgentRun>();
    const waveAbortController = new AbortController();

    const report: V2ActiveRunReport = {
      id: runId,
      kind: "orchestrate",
      label: `Running ${workItems.length} tests in parallel`,
      ...(options.questionId !== undefined ? { questionId: qCtx.activeQuestionId } : {}),
      agentProgram: choice.agentProgram,
      model: choice.model,
      startedAt: new Date().toISOString(),
      progress: `0 of ${workItems.length} complete`,
      workers: workItems.map((item) => ({
        id: item.workerId,
        title: item.ws.title,
        status: "queued" as const,
      })),
    };

    const author: AuthorStamp = {
      actor: "agent",
      agentProgram: choice.agentProgram,
      model: choice.model,
    };

    let donePromise: Promise<V2RunOutcome> = Promise.resolve({
      runId,
      kind: "orchestrate",
      agentProgram: choice.agentProgram,
      model: choice.model,
      stopped: true,
      executedCheckCount: 0,
    });
    const stopAllLiveRuns = async () => {
      await Promise.allSettled(Array.from(liveAgentRuns).map((r) => r.stop()));
    };
    const stop = async () => {
      tracked.stopped = true;
      if (!waveAbortController.signal.aborted) waveAbortController.abort("run-stopped");
      await stopAllLiveRuns();
      await donePromise.catch(() => {});
    };

    const tracked: TrackedActiveRun = {
      projectId,
      runId,
      report,
      agentRun: undefined,
      stopped: false,
      done: donePromise,
      stop,
    };

    const onExternalAbort = () => {
      tracked.stopped = true;
      if (!waveAbortController.signal.aborted) waveAbortController.abort(options.signal?.reason ?? "aborted");
      void stopAllLiveRuns();
    };
    if (options.signal) {
      if (options.signal.aborted) onExternalAbort();
      else options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const updateWorkerState = (workerId: string, patch: Partial<V2WorkerProgressItem>) => {
      const entry = report.workers?.find((w) => w.id === workerId);
      if (!entry) return;
      Object.assign(entry, patch);
      const doneCount = report.workers?.filter((w) => w.status === "done").length ?? 0;
      report.progress = `${doneCount} of ${workItems.length} complete`;
      this.emit("changed", projectId);
    };

    const reservedCheckIds = new Set<string>(Object.keys(project.checks));
    const reservedClaimIds = new Set<string>(project.claims.map((c) => c.id));
    for (const chg of project.trackedChanges) {
      if (chg.kind === "add-claim" && chg.status === "pending") {
        reservedClaimIds.add(chg.claimId);
      }
    }
    const sharedCheckBudget = new SharedCheckBudget(options.maxCheckExecutions);

    const done: Promise<V2RunOutcome> = (async (): Promise<V2RunOutcome> => {
      const workerOutcomes = await runWithConcurrency(
        workItems,
        MAX_CONCURRENT_WORKERS,
        async (item) => {
          const cid = item.claim.claim.id;
          const wid = item.workerId;
          updateWorkerState(wid, { status: "running", progress: "Starting test…" });
          try {
            const workDir = await realpath(await mkdtemp(path.join(scratchParent, `deep-dive-v2-test-${wid}-`)));
            disposableDirs.add(workDir);
            const subRunId = generateValidId(`test-${cid}`);
            const stagingRelDir = `${WORK_RUNS_REL_DIR}/${subRunId}`;
            const stagingDir = path.join(workDir, WORK_RUNS_REL_DIR, subRunId);
            const runLogFile = path.join(stagingDir, RUN_LOG_FILE);
            await populateDisposableWorkspace(projectDir, workDir);
            await mkdir(path.join(stagingDir, SCRIPTS_SUBDIR), { recursive: true });
            await initVerifiedRunLogFile(stagingDir, runLogFile);

            if (tracked.stopped || waveAbortController.signal.aborted) {
              updateWorkerState(wid, { status: "stopped" });
              return { cid, stopped: true as const };
            }

            const taskPrompt = createWorkerTaskPrompt(project, item.ws, workstreamSpecs, sourceNames, {
              csvProfiles,
              guidance,
              rejectedNotes,
              ...(qCtx.activeQuestion !== undefined ? { activeQuestion: qCtx.activeQuestion } : {}),
              ...(qCtx.otherQuestions.length > 0 ? { otherQuestions: qCtx.otherQuestions } : {}),
              ...(qCtx.otherQuestions.length > 0 && qCtx.reusableChecks.length > 0
                ? { reusableChecks: qCtx.reusableChecks }
                : {}),
              targetClaimId: cid,
              targetClaimRawText: item.claim.claim.text,
              targetClaimText: item.claim.renderedText,
              targetClaimEvidence: summarizeTargetClaimEvidence(item.claim, project, beforeEval),
              ...(item.role !== undefined ? { targetTestRole: item.role } : {}),
            });
            const workerInstruction = buildStagingProtocolInstructions(stagingRelDir, taskPrompt, sourcesSummaryText, {
              ...(this.pythonCommand !== undefined ? { pythonPath: this.pythonCommand } : {}),
              requireFigure: requireFigureForRun,
            });
            const workerTurnResult = await this.runWorkerWithPreflightRepair({
              projectId,
              projectDir,
              workDir,
              stagingDir,
              stagingRelDir,
              runLogFile,
              instruction: workerInstruction,
              program,
              choice,
              runKind: report.kind,
              isStopped: () => tracked.stopped,
              signal: waveAbortController.signal,
              ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
              liveAgentRuns,
              onProgress: (cleaned) => {
                updateWorkerState(wid, { progress: cleaned });
              },
              onRepairStart: () => {
                updateWorkerState(wid, { progress: "Repairing proposal…" });
              },
              preflightOptions: {
                ...(options.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
                ...(allowedExistingClaimIds !== undefined ? { allowedExistingClaimIds } : {}),
              },
              dedup: {
                workstreamId: wid,
                reservedCheckIds,
                reservedClaimIds,
              },
              prepareProposal: () =>
                prepareTargetModeWorkerProposal(stagingDir, cid, item.role, allowedExistingClaimIds),
            });
            if (workerTurnResult.stopped) {
              updateWorkerState(wid, { status: "stopped" });
              return { cid, stopped: true as const };
            }
            if (workerTurnResult.fatalTurn1Error !== undefined) {
              updateWorkerState(wid, { status: "failed", error: workerTurnResult.fatalTurn1Error });
              return { cid, error: workerTurnResult.fatalTurn1Error };
            }
            const targetPrep =
              workerTurnResult.reportedNeedsData !== undefined
                ? { reportedNeedsData: workerTurnResult.reportedNeedsData }
                : {};

            updateWorkerState(wid, { progress: "Validating check…" });
            const ingestion = await ingestAgentProposal(projectDir, subRunId, author, {
              stagingDir,
              pythonsFolder: this.pythonsFolder,
              uvPath: this.uvPath,
              sandboxMode: this.sandboxMode,
              requireFigure: item.ws.kind === "papers" ? false : requireFigureForRun,
              ...(this.pythonCommand !== undefined ? { pythonCommand: this.pythonCommand } : {}),
              ...(this.resolvePythonEnv !== undefined ? { resolvePythonEnv: this.resolvePythonEnv } : {}),
              ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
              signal: waveAbortController.signal,
              ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
              ...(options.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
              ...(allowedExistingClaimIds !== undefined ? { allowedExistingClaimIds } : {}),
              sharedCheckBudget,
              expectedQuestion: qCtx.activeQuestionText,
              questionId: qCtx.activeQuestionId,
              suppressAnswerSummary: true,
            });

            if (targetPrep.reportedNeedsData !== undefined) {
              await persistTargetNeedsDataIfUnverified(projectDir, cid, targetPrep.reportedNeedsData, ingestion);
            }

            // Only remove THIS specific planned test when THIS worker landed a verified check linked to `cid`
            // with the expected role AND the on-disk planned test text/role has not been edited concurrently.
            if (
              item.plannedTestSnapshot !== undefined &&
              didWorkerLandVerifiedCheckOnClaim(ingestion, cid, item.plannedTestSnapshot.role)
            ) {
              await removeCompletedPlannedTestIfUnchanged(projectDir, cid, item.plannedTestSnapshot);
            }

            if (!tracked.stopped && !waveAbortController.signal.aborted) {
              await options.onWorkerIngested?.(ingestion);
            }

            updateWorkerState(wid, {
              status: "done",
              progress: "Done",
              findingsAdded: ingestion.addedChangeIds.length,
              checksAdded: ingestion.addedCheckIds.length,
            });
            this.emit("changed", projectId);
            return { cid, ingestion };
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const wasStopped = tracked.stopped || waveAbortController.signal.aborted;
            updateWorkerState(wid, {
              status: wasStopped ? "stopped" : "failed",
              ...(wasStopped ? {} : { error: msg }),
            });
            return wasStopped ? { cid, stopped: true as const } : { cid, error: msg };
          }
        },
        {
          signal: waveAbortController.signal,
          isRateLimitResult: (out) => "error" in out && typeof out.error === "string" && isRateLimitError(out.error),
          onSkipped: (item) => {
            updateWorkerState(item.workerId, { status: "stopped" });
            return { cid: item.claim.claim.id, stopped: true as const };
          },
        },
      );

      const allAddedCheckIds: string[] = [];
      const allAddedChangeIds: string[] = [];
      const allRejectedItems: IngestAgentProposalResult["rejectedItems"] = [];
      let totalExecutedChecks = 0;
      let succeeded = 0;
      const errors: string[] = [];
      for (const settled of workerOutcomes) {
        if (settled.status === "rejected") {
          errors.push(settled.reason instanceof Error ? settled.reason.message : String(settled.reason));
          continue;
        }
        const out = settled.value;
        if ("ingestion" in out && out.ingestion !== undefined) {
          succeeded += 1;
          totalExecutedChecks += out.ingestion.executedCheckCount;
          allAddedCheckIds.push(...out.ingestion.addedCheckIds);
          allAddedChangeIds.push(...out.ingestion.addedChangeIds);
          allRejectedItems.push(...out.ingestion.rejectedItems);
        } else if ("error" in out && typeof out.error === "string") {
          errors.push(out.error);
        }
      }

      if (succeeded === 0) {
        return {
          runId,
          kind: "orchestrate",
          agentProgram: choice.agentProgram,
          model: choice.model,
          stopped: tracked.stopped || waveAbortController.signal.aborted,
          executedCheckCount: totalExecutedChecks,
          ...(errors.length > 0 ? { error: errors.join("; ") } : {}),
        };
      }

      const partialFailures =
        errors.length > 0 ? { succeeded, failed: errors.length, errors: [...errors] } : undefined;

      const finalProject = await readProject(projectDir);
      const finalHashes = await readOnDiskCheckHashes(projectDir, finalProject);
      const finalEval = evaluateProject(finalProject, finalHashes);
      const diff = computeBriefingDiff(beforeEval, finalEval);
      this.emit("changed", projectId);
      return {
        runId,
        kind: "orchestrate",
        agentProgram: choice.agentProgram,
        model: choice.model,
        stopped: tracked.stopped || waveAbortController.signal.aborted,
        executedCheckCount: totalExecutedChecks,
        ...(partialFailures !== undefined ? { partialFailures } : {}),
        ingestion: {
          before: beforeEval,
          after: finalEval,
          diff,
          addedCheckIds: allAddedCheckIds,
          addedChangeIds: allAddedChangeIds,
          rejectedItems: allRejectedItems,
          executedCheckCount: totalExecutedChecks,
        },
      };
    })().finally(async () => {
      if (options.signal) options.signal.removeEventListener("abort", onExternalAbort);
      await Promise.allSettled([...disposableDirs].map((dir) => rm(dir, { recursive: true, force: true })));
      const projectRuns = this.activeRuns.get(projectId);
      if (projectRuns?.has(runId)) {
        projectRuns.delete(runId);
        if (projectRuns.size === 0) this.activeRuns.delete(projectId);
        this.emit("changed", projectId);
      }
    });

    donePromise = done;
    tracked.done = done;
    let projectMap = this.activeRuns.get(projectId);
    if (!projectMap) {
      projectMap = new Map();
      this.activeRuns.set(projectId, projectMap);
    }
    projectMap.set(runId, tracked);
    this.emit("changed", projectId);

    return {
      runId,
      report: cloneActiveRunReport(report),
      done,
      stop,
    };
  }

  async startLiteratureRun(
    projectId: string,
    projectDir: string,
    options: StartLiteratureRunOptions = {},
  ): Promise<V2LaunchedRun> {
    const defaultPrompt =
      options.claimId !== undefined
        ? `Inspect all available literature and source documents for independent corroboration, contradicting passages, or cohort/provenance overlap affecting claim "${options.claimId}". Add cited passage checks or provenance checks targeting "${options.claimId}".`
        : "Inspect all available literature and source documents to identify independent corroboration, contradictions, and dataset provenance across project claims. Add cited passage checks or provenance checks.";

    return this.startAskRun(projectId, projectDir, options.prompt ?? defaultPrompt, {
      ...(options.claimId !== undefined ? { claimId: options.claimId } : {}),
      kind: "literature",
      ...(options.questionId !== undefined ? { questionId: options.questionId } : {}),
      ...(options.choice !== undefined ? { choice: options.choice } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
      ...(options.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
      ...(options.allowedExistingClaimIds !== undefined
        ? { allowedExistingClaimIds: options.allowedExistingClaimIds }
        : {}),
      ...(options.maxCheckExecutions !== undefined ? { maxCheckExecutions: options.maxCheckExecutions } : {}),
    });
  }

  async startReadNewSourcesRun(
    projectId: string,
    projectDir: string,
    sourceNames: readonly string[],
    options: StartReadNewSourcesRunOptions = {},
  ): Promise<V2LaunchedRun> {
    if (this.isClosed) {
      throw new Error("V2AgentRunner is closed and cannot launch new runs");
    }
    if (!Array.isArray(sourceNames) || sourceNames.length === 0) {
      throw new Error("sourceNames must be a non-empty array of source filenames");
    }
    const safeNames: string[] = [];
    const seen = new Set<string>();
    for (const raw of sourceNames) {
      const safe = assertSafeRelativePath(raw, "sourceNames entry");
      if (seen.has(safe)) continue;
      await verifySourceRegularFile(projectDir, safe, `new source "${safe}"`);
      seen.add(safe);
      safeNames.push(safe);
    }

    const project = await readProject(projectDir);
    const onDiskHashes = await readOnDiskCheckHashes(projectDir, project);
    const evaluated = evaluateProject(project, onDiskHashes);
    const qCtx = resolveRunQuestionContext(project, evaluated, options.questionId);
    const expectedQuestion = qCtx.activeQuestionText;
    const scopedQuestionId = options.questionId !== undefined ? qCtx.activeQuestionId : undefined;
    const effectiveAllowedExistingClaimIds = resolveAllowedExistingClaimIds(
      project,
      qCtx.activeQuestionId,
      options.questionId,
      options.allowedExistingClaimIds,
    );
    const sources = await inspectSourcesQuick(projectDir, { fetchedSources: project.fetchedSources ?? [] });
    const { profiles: csvProfiles } = await profileProjectCsvSources(projectDir, sources);
    const guidance = project.guidance ?? [];
    const rejectedNotes = extractRejectedChangeNotes(project.trackedChanges);
    const { program, choice } = this.resolveProgramChoice(options.choice);

    if (safeNames.length === 1) {
      const taskPrompt = createReadNewSourcesPrompt(project, evaluated, safeNames, sources, {
        csvProfiles,
        guidance,
        rejectedNotes,
        ...(qCtx.activeQuestion !== undefined ? { activeQuestion: qCtx.activeQuestion } : {}),
        ...(qCtx.otherQuestions.length > 0 ? { otherQuestions: qCtx.otherQuestions } : {}),
      });
      const hasNewTabular = safeNames.some((n) => isTabularSourceFile(n));
      const requireFigureForRun = hasNewTabular ? this.requireFigure : false;

      return this.launchRun({
        projectId,
        projectDir,
        kind: "ask",
        label: `Read new source: ${safeNames[0]}`,
        program,
        choice,
        webAccess: false,
        requireFigure: requireFigureForRun,
        expectedQuestion,
        ...(scopedQuestionId !== undefined ? { questionId: scopedQuestionId } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
        ...(options.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
        ...(effectiveAllowedExistingClaimIds !== undefined
          ? { allowedExistingClaimIds: effectiveAllowedExistingClaimIds }
          : {}),
        ...(options.maxCheckExecutions !== undefined ? { maxCheckExecutions: options.maxCheckExecutions } : {}),
        buildPrompt: (stagingRelDir) =>
          buildStagingProtocolInstructions(stagingRelDir, taskPrompt, undefined, {
            ...(this.pythonCommand !== undefined ? { pythonPath: this.pythonCommand } : {}),
            requireFigure: requireFigureForRun,
          }),
      });
    }

    // Parallel Read new sources: fan out 1 worker per new file (up to MAX_CONCURRENT_WORKERS = 8),
    // followed by 1 lightweight synthesis refresh.
    const runId = generateValidId("orchestrate");
    const scratchParent = this.scratchRootFolder ?? (await ensureV2CheckRunsRoot());
    if (this.scratchRootFolder !== undefined) {
      await mkdir(scratchParent, { recursive: true });
    }
    await mkdir(this.packageCacheFolder, { recursive: true });
    await mkdir(this.pythonsFolder, { recursive: true });

    const disposableDirs = new Set<string>();
    const liveAgentRuns = new Set<AgentRun>();
    const waveAbortController = new AbortController();
    const questionAtLaunch = expectedQuestion;

    const createSubWorkspace = async (
      prefix: string,
      subRunId: string,
      wsOptions?: { includeSources?: boolean },
    ) => {
      const workDir = await realpath(await mkdtemp(path.join(scratchParent, prefix)));
      disposableDirs.add(workDir);
      const stagingRelDir = `${WORK_RUNS_REL_DIR}/${subRunId}`;
      const stagingDir = path.join(workDir, WORK_RUNS_REL_DIR, subRunId);
      const runLogFile = path.join(stagingDir, RUN_LOG_FILE);
      await populateDisposableWorkspace(projectDir, workDir, wsOptions);
      await mkdir(path.join(stagingDir, SCRIPTS_SUBDIR), { recursive: true });
      await initVerifiedRunLogFile(stagingDir, runLogFile);
      return { workDir, stagingDir, stagingRelDir, runLogFile };
    };

    const workerSpecs = safeNames.map((fileName, idx) => ({
      id: `src-${idx + 1}`,
      fileName,
      title: path.posix.basename(fileName).slice(0, 78),
    }));

    const report: V2ActiveRunReport = {
      id: runId,
      kind: "ask",
      label: `Read new sources (${safeNames.length})`,
      ...(scopedQuestionId !== undefined ? { questionId: scopedQuestionId } : {}),
      agentProgram: choice.agentProgram,
      model: choice.model,
      startedAt: new Date().toISOString(),
      progress: `0 of ${safeNames.length} complete`,
      workers: workerSpecs.map((w) => ({
        id: w.id,
        title: w.title,
        status: "queued" as const,
      })),
    };

    const author: AuthorStamp = {
      actor: "agent",
      agentProgram: choice.agentProgram,
      model: choice.model,
    };

    let donePromise: Promise<V2RunOutcome> = Promise.resolve({
      runId,
      kind: "ask",
      agentProgram: choice.agentProgram,
      model: choice.model,
      stopped: true,
      executedCheckCount: 0,
    });
    const stopAllLiveRuns = async () => {
      await Promise.allSettled(Array.from(liveAgentRuns).map((r) => r.stop()));
    };
    const stop = async () => {
      tracked.stopped = true;
      if (!waveAbortController.signal.aborted) waveAbortController.abort("run-stopped");
      await stopAllLiveRuns();
      await donePromise.catch(() => {});
    };
    const tracked: TrackedActiveRun = {
      projectId,
      runId,
      report,
      agentRun: undefined,
      stopped: false,
      done: donePromise,
      stop,
    };
    const onExternalAbort = () => {
      tracked.stopped = true;
      if (!waveAbortController.signal.aborted) waveAbortController.abort(options.signal?.reason ?? "aborted");
      void stopAllLiveRuns();
    };
    if (options.signal) {
      if (options.signal.aborted) onExternalAbort();
      else options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const updateWorkerState = (workerId: string, patch: Partial<V2WorkerProgressItem>) => {
      const entry = report.workers?.find((w) => w.id === workerId);
      if (!entry) return;
      Object.assign(entry, patch);
      const doneCount = report.workers?.filter((w) => w.status === "done").length ?? 0;
      report.progress = `${doneCount} of ${safeNames.length} complete`;
      this.emit("changed", projectId);
    };

    const reservedCheckIds = new Set<string>(Object.keys(project.checks));
    const reservedClaimIds = new Set<string>(project.claims.map((c) => c.id));
    for (const chg of project.trackedChanges) {
      if (chg.kind === "add-claim" && chg.status === "pending") {
        reservedClaimIds.add(chg.claimId);
      }
    }
    const sharedCheckBudget = new SharedCheckBudget(options.maxCheckExecutions);

    const done: Promise<V2RunOutcome> = (async (): Promise<V2RunOutcome> => {
      const workerOutcomes = await runWithConcurrency(
        workerSpecs,
        MAX_CONCURRENT_WORKERS,
        async (spec) => {
          updateWorkerState(spec.id, { status: "running", progress: "Reading source…" });
          const workerRunId = generateValidId(`read-${spec.id}`);
          try {
            const workerWs = await createSubWorkspace(`deep-dive-v2-read-${spec.id}-`, workerRunId);
            if (tracked.stopped || waveAbortController.signal.aborted) {
              updateWorkerState(spec.id, { status: "stopped" });
              return { spec, stopped: true as const };
            }
            const filePrompt = createReadNewSourcesPrompt(project, evaluated, [spec.fileName], sources, {
              csvProfiles,
              guidance,
              rejectedNotes,
              ...(qCtx.activeQuestion !== undefined ? { activeQuestion: qCtx.activeQuestion } : {}),
              ...(qCtx.otherQuestions.length > 0 ? { otherQuestions: qCtx.otherQuestions } : {}),
              otherNewSourcesRunningInParallel: safeNames.filter((n) => n !== spec.fileName),
            });
            const fileRequireFigure = isTabularSourceFile(spec.fileName) ? this.requireFigure : false;
            const fileInstruction = buildStagingProtocolInstructions(workerWs.stagingRelDir, filePrompt, undefined, {
              ...(this.pythonCommand !== undefined ? { pythonPath: this.pythonCommand } : {}),
              requireFigure: fileRequireFigure,
            });
            const workerTurnResult = await this.runWorkerWithPreflightRepair({
              projectId,
              projectDir,
              workDir: workerWs.workDir,
              stagingDir: workerWs.stagingDir,
              stagingRelDir: workerWs.stagingRelDir,
              runLogFile: workerWs.runLogFile,
              instruction: fileInstruction,
              program,
              choice,
              runKind: report.kind,
              isStopped: () => tracked.stopped,
              signal: waveAbortController.signal,
              ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
              liveAgentRuns,
              onProgress: (cleaned) => {
                updateWorkerState(spec.id, { progress: cleaned });
              },
              onRepairStart: () => {
                updateWorkerState(spec.id, { progress: "Repairing proposal…" });
              },
              preflightOptions: {
                ...(options.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
                ...(effectiveAllowedExistingClaimIds !== undefined
                  ? { allowedExistingClaimIds: effectiveAllowedExistingClaimIds }
                  : {}),
              },
              dedup: {
                workstreamId: spec.id,
                reservedCheckIds,
                reservedClaimIds,
              },
            });
            if (workerTurnResult.stopped) {
              updateWorkerState(spec.id, { status: "stopped" });
              return { spec, stopped: true as const };
            }
            if (workerTurnResult.fatalTurn1Error !== undefined) {
              updateWorkerState(spec.id, { status: "failed", error: workerTurnResult.fatalTurn1Error });
              return { spec, error: workerTurnResult.fatalTurn1Error };
            }

            updateWorkerState(spec.id, { progress: "Validating checks…" });
            const ingestion = await ingestAgentProposal(projectDir, workerRunId, author, {
              stagingDir: workerWs.stagingDir,
              pythonsFolder: this.pythonsFolder,
              uvPath: this.uvPath,
              sandboxMode: this.sandboxMode,
              requireFigure: fileRequireFigure,
              ...(this.pythonCommand !== undefined ? { pythonCommand: this.pythonCommand } : {}),
              ...(this.resolvePythonEnv !== undefined ? { resolvePythonEnv: this.resolvePythonEnv } : {}),
              ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
              signal: waveAbortController.signal,
              ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
              ...(options.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
              ...(effectiveAllowedExistingClaimIds !== undefined
                ? { allowedExistingClaimIds: effectiveAllowedExistingClaimIds }
                : {}),
              sharedCheckBudget,
              expectedQuestion: questionAtLaunch,
              ...(scopedQuestionId !== undefined ? { questionId: scopedQuestionId } : {}),
              suppressAnswerSummary: true,
            });
            if (!tracked.stopped && !waveAbortController.signal.aborted) {
              await options.onWorkerIngested?.(ingestion);
            }
            updateWorkerState(spec.id, {
              status: "done",
              progress: "Done",
              findingsAdded: ingestion.addedChangeIds.length,
              checksAdded: ingestion.addedCheckIds.length,
            });
            this.emit("changed", projectId);
            return { spec, ingestion };
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const wasStopped = tracked.stopped || waveAbortController.signal.aborted;
            updateWorkerState(spec.id, {
              status: wasStopped ? "stopped" : "failed",
              ...(wasStopped ? {} : { error: msg }),
            });
            return wasStopped ? { spec, stopped: true as const } : { spec, error: msg };
          }
        },
        {
          signal: waveAbortController.signal,
          isRateLimitResult: (out) => "error" in out && typeof out.error === "string" && isRateLimitError(out.error),
          onSkipped: (spec) => {
            updateWorkerState(spec.id, { status: "stopped" });
            return { spec, stopped: true as const };
          },
        },
      );

      const allAddedCheckIds: string[] = [];
      const allAddedChangeIds: string[] = [];
      const allRejectedItems: IngestAgentProposalResult["rejectedItems"] = [];
      let totalExecutedChecks = 0;
      let succeeded = 0;
      const workerSummaries: Array<{ title: string; findingsAdded: number; checksAdded: number }> = [];
      const errors: string[] = [];
      for (const settled of workerOutcomes) {
        if (settled.status === "rejected") {
          errors.push(settled.reason instanceof Error ? settled.reason.message : String(settled.reason));
          continue;
        }
        const out = settled.value;
        if ("ingestion" in out && out.ingestion !== undefined) {
          succeeded += 1;
          totalExecutedChecks += out.ingestion.executedCheckCount;
          allAddedCheckIds.push(...out.ingestion.addedCheckIds);
          allAddedChangeIds.push(...out.ingestion.addedChangeIds);
          allRejectedItems.push(...out.ingestion.rejectedItems);
          workerSummaries.push({
            title: out.spec.title,
            findingsAdded: out.ingestion.addedChangeIds.length,
            checksAdded: out.ingestion.addedCheckIds.length,
          });
        } else if ("error" in out && typeof out.error === "string") {
          errors.push(`${out.spec.title}: ${out.error}`);
        }
      }

      if (succeeded === 0) {
        return {
          runId,
          kind: "ask",
          agentProgram: choice.agentProgram,
          model: choice.model,
          stopped: tracked.stopped || waveAbortController.signal.aborted,
          executedCheckCount: totalExecutedChecks,
          ...(errors.length > 0 ? { error: errors.join("; ") } : {}),
        };
      }

      const partialFailures =
        errors.length > 0 ? { succeeded, failed: errors.length, errors: [...errors] } : undefined;

      let synthesizedAnswerSummary: string | undefined;
      let synthesisError: string | undefined;
      let ranPreSynthesisRobustness = false;
      if (
        !tracked.stopped &&
        !waveAbortController.signal.aborted &&
        (options.deadlineMs === undefined || Date.now() < options.deadlineMs)
      ) {
        await this.runAutoRobustnessBeforeSynthesis(projectDir, allAddedCheckIds, allAddedChangeIds, {
          signal: waveAbortController.signal,
          ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
          onStart: () => {
            report.progress = "Running automatic robustness checks…";
            this.emit("changed", projectId);
          },
        });
        ranPreSynthesisRobustness = true;
        if (!tracked.stopped && !waveAbortController.signal.aborted) {
          report.progress = "Synthesizing updates across new sources…";
          this.emit("changed", projectId);
          const synthResult = await this.runWaveSynthesisPass({
            projectDir,
            questionAtLaunch,
            ...(scopedQuestionId !== undefined ? { activeQuestionId: scopedQuestionId } : {}),
            program,
            choice,
            workerSummaries,
            createSubWorkspace,
            liveAgentRuns,
            isAborted: () => tracked.stopped || waveAbortController.signal.aborted,
          });
          synthesizedAnswerSummary = synthResult.answerSummary;
          if (synthResult.synthesisError !== undefined) {
            synthesisError = synthResult.synthesisError;
          }
          if (synthResult.answerSummary === undefined && !tracked.stopped && !waveAbortController.signal.aborted) {
            await this.markQuestionAnswerStale(projectDir, scopedQuestionId ?? qCtx.activeQuestionId, "synthesis-failed");
          }
          allAddedChangeIds.push(...synthResult.addedChangeIds);
        }
      } else if (!tracked.stopped && !waveAbortController.signal.aborted) {
        await this.markQuestionAnswerStale(projectDir, scopedQuestionId ?? qCtx.activeQuestionId, "synthesis-failed");
      }

      const finalProject = await readProject(projectDir);
      const finalHashes = await readOnDiskCheckHashes(projectDir, finalProject);
      const finalEval = evaluateProject(finalProject, finalHashes);
      const diff = computeBriefingDiff(evaluated, finalEval);
      this.emit("changed", projectId);
      return {
        runId,
        kind: "ask",
        agentProgram: choice.agentProgram,
        model: choice.model,
        stopped: tracked.stopped || waveAbortController.signal.aborted,
        executedCheckCount: totalExecutedChecks,
        ...(ranPreSynthesisRobustness ? { ranPreSynthesisRobustness: true } : {}),
        ...(partialFailures !== undefined ? { partialFailures } : {}),
        ...(synthesisError !== undefined ? { synthesisError } : {}),
        ingestion: {
          before: evaluated,
          after: finalEval,
          diff,
          addedCheckIds: allAddedCheckIds,
          addedChangeIds: allAddedChangeIds,
          rejectedItems: allRejectedItems,
          executedCheckCount: totalExecutedChecks,
          ...(synthesizedAnswerSummary !== undefined ? { answerSummary: synthesizedAnswerSummary } : {}),
        },
      };
    })().finally(async () => {
      if (options.signal) options.signal.removeEventListener("abort", onExternalAbort);
      await Promise.allSettled([...disposableDirs].map((dir) => rm(dir, { recursive: true, force: true })));
      const projectRuns = this.activeRuns.get(projectId);
      if (projectRuns?.has(runId)) {
        projectRuns.delete(runId);
        if (projectRuns.size === 0) this.activeRuns.delete(projectId);
        this.emit("changed", projectId);
      }
    });

    donePromise = done;
    tracked.done = done;
    let projectMap = this.activeRuns.get(projectId);
    if (!projectMap) {
      projectMap = new Map();
      this.activeRuns.set(projectId, projectMap);
    }
    projectMap.set(runId, tracked);
    this.emit("changed", projectId);

    return {
      runId,
      report: cloneActiveRunReport(report),
      done,
      stop,
    };
  }

  async startPapersComparisonRun(
    projectId: string,
    projectDir: string,
    options: StartPapersComparisonRunOptions = {},
  ): Promise<V2LaunchedRun> {
    const project = await readProject(projectDir);
    const onDiskHashes = await readOnDiskCheckHashes(projectDir, project);
    const evaluated = evaluateProject(project, onDiskHashes);
    const qCtx = resolveRunQuestionContext(project, evaluated, options.questionId);
    const sources = await inspectSourcesQuick(projectDir, { fetchedSources: project.fetchedSources ?? [] });
    const guidance = project.guidance ?? [];
    const rejectedNotes = extractRejectedChangeNotes(project.trackedChanges);
    const { program, choice } = this.resolveProgramChoice(options.choice);
    const allowedExistingClaimIds = resolveAllowedExistingClaimIds(
      project,
      qCtx.activeQuestionId,
      options.questionId,
      options.allowedExistingClaimIds,
    );
    const scopedPrompt =
      options.questionId !== undefined
        ? filterProjectAndEvaluatedToQuestion(project, evaluated, qCtx.activeQuestionId, qCtx.activeQuestionText)
        : { project, evaluated };

    const taskPrompt = createPapersComparisonPrompt(scopedPrompt.project, scopedPrompt.evaluated, sources, {
      guidance,
      rejectedNotes,
      ...(qCtx.activeQuestion !== undefined ? { activeQuestion: qCtx.activeQuestion } : {}),
    });

    return this.launchRun({
      projectId,
      projectDir,
      kind: "literature",
      label: "Cross-paper comparison",
      program,
      choice,
      webAccess: false,
      requireFigure: false,
      expectedQuestion: qCtx.activeQuestionText,
      ...(options.questionId !== undefined ? { questionId: qCtx.activeQuestionId } : {}),
      ...(allowedExistingClaimIds !== undefined ? { allowedExistingClaimIds } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
      ...(options.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
      ...(options.maxCheckExecutions !== undefined ? { maxCheckExecutions: options.maxCheckExecutions } : {}),
      buildPrompt: (stagingRelDir) =>
        buildStagingProtocolInstructions(stagingRelDir, taskPrompt, undefined, {
          ...(this.pythonCommand !== undefined ? { pythonPath: this.pythonCommand } : {}),
          requireFigure: false,
        }),
    });
  }

  async startBreakItRun(
    projectId: string,
    projectDir: string,
    claimId: string,
    requestedChoice?: AgentProgramChoice,
    options?: StartBreakItRunOptions,
  ): Promise<V2LaunchedRun> {
    if (this.isClosed) {
      throw new Error("V2AgentRunner is closed and cannot launch new runs");
    }
    const safeClaimId = assertValidId(claimId, "claimId");
    const project = await readProject(projectDir);
    const onDiskHashes = await readOnDiskCheckHashes(projectDir, project);
    const evaluated = evaluateProject(project, onDiskHashes);
    const target = evaluated.claims.find((c) => c.claim.id === safeClaimId);
    if (!target) {
      throw new Error(`Claim "${safeClaimId}" not found in project "${project.id}"`);
    }
    if (target.claim.retiredAt !== undefined) {
      throw new Error(`Cannot run Break-It on retired claim "${safeClaimId}"`);
    }
    const primaryQuestionId = getNormalizedProjectQuestions(project)[0]?.id ?? DEFAULT_QUESTION_ID;
    const targetQuestionIds = getClaimQuestionIds(target.claim, primaryQuestionId);
    const effectiveQuestionId = options?.questionId ?? targetQuestionIds[0];
    const qCtx =
      effectiveQuestionId !== undefined ? resolveRunQuestionContext(project, evaluated, effectiveQuestionId) : undefined;
    let allowedExistingClaimIds: ReadonlySet<string> | undefined;
    if (options?.questionId !== undefined) {
      allowedExistingClaimIds = resolveAllowedExistingClaimIds(
        project,
        qCtx?.activeQuestionId ?? DEFAULT_QUESTION_ID,
        options.questionId,
        options.allowedExistingClaimIds,
      );
    } else if (targetQuestionIds.length > 0) {
      // Even when callers omit questionId, scope Break-It to claims sharing at least one question
      // with the target claim so a Q1 Stress-test cannot mutate unrelated Q2 claims.
      const unionIds = new Set<string>();
      for (const qId of targetQuestionIds) {
        for (const id of computeQuestionScopedExistingClaimIds(project, qId)) {
          unionIds.add(id);
        }
      }
      if (options?.allowedExistingClaimIds !== undefined) {
        const intersected = new Set<string>();
        for (const id of options.allowedExistingClaimIds) {
          if (unionIds.has(id)) intersected.add(id);
        }
        allowedExistingClaimIds = intersected;
      } else {
        allowedExistingClaimIds = unionIds;
      }
    } else {
      allowedExistingClaimIds = options?.allowedExistingClaimIds;
    }
    if (allowedExistingClaimIds !== undefined && !allowedExistingClaimIds.has(safeClaimId)) {
      throw new Error(`Claim "${safeClaimId}" does not belong to question "${qCtx?.activeQuestionId ?? DEFAULT_QUESTION_ID}"`);
    }
    const expectedQuestion = qCtx?.activeQuestionText ?? project.question;
    const scopedQuestionId = qCtx?.activeQuestionId;

    const sources = await inspectSourcesQuick(projectDir, { fetchedSources: project.fetchedSources ?? [] });
    const { profiles: csvProfiles } = await profileProjectCsvSources(projectDir, sources);
    const guidance = project.guidance ?? [];
    const rejectedNotes = extractRejectedChangeNotes(project.trackedChanges);
    const effectiveRequestedChoice = requestedChoice ?? options?.choice ?? options?.fallbackChoice;
    const resolved = this.resolveBreakItChoice(target.claim.authoredBy, effectiveRequestedChoice, options);
    const hasLocalDataSources = csvProfiles.length > 0 || sources.some((s) => s.kind !== "pdf");
    const requireFigureForRun = hasLocalDataSources ? this.requireFigure : false;
    const sourceNames = sources.map((s) => s.name);
    const sourcesSummaryText = `Source summaries (JSON):\n${JSON.stringify(sources, null, 2)}`;

    const fallback =
      effectiveRequestedChoice !== undefined &&
      resolved.isCrossProvider &&
      effectiveRequestedChoice.agentProgram.trim().toLowerCase() !== resolved.program.name.toLowerCase()
        ? this.resolveProgramChoice(effectiveRequestedChoice)
        : undefined;

    if (options?.parallel === false) {
      const basePrompt = createBreakItPrompt(target, Object.values(project.checks), resolved.note, {
        csvProfiles,
        guidance,
        rejectedNotes,
      });
      const primaryLaunch = await this.launchRun({
        projectId,
        projectDir,
        kind: "break-it",
        label: `Break-It: ${safeClaimId}`,
        claimId: safeClaimId,
        program: resolved.program,
        choice: resolved.choice,
        webAccess: false,
        requireFigure: requireFigureForRun,
        expectedQuestion,
        ...(scopedQuestionId !== undefined ? { questionId: scopedQuestionId } : {}),
        ...(allowedExistingClaimIds !== undefined ? { allowedExistingClaimIds } : {}),
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
        ...(options?.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
        ...(options?.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
        ...(options?.maxCheckExecutions !== undefined ? { maxCheckExecutions: options.maxCheckExecutions } : {}),
        buildPrompt: (stagingRelDir) =>
          buildStagingProtocolInstructions(stagingRelDir, basePrompt, undefined, {
            ...(this.pythonCommand !== undefined ? { pythonPath: this.pythonCommand } : {}),
            requireFigure: requireFigureForRun,
          }),
      });
      if (fallback === undefined) {
        return primaryLaunch;
      }
      let activeLaunch: V2LaunchedRun = primaryLaunch;
      let userStopped = false;
      const wrappedDone = primaryLaunch.done.then(async (primaryOutcome) => {
        if (
          userStopped ||
          primaryOutcome.stopped ||
          primaryOutcome.error === undefined ||
          !isProviderAuthOrQuotaError(primaryOutcome.error) ||
          options?.signal?.aborted ||
          (options?.deadlineMs !== undefined && Date.now() >= options.deadlineMs)
        ) {
          return primaryOutcome;
        }
        const fallbackNote = `Fallback to ${fallback.program.name} because cross-provider ${resolved.program.name} was unavailable.`;
        const fallbackPrompt = createBreakItPrompt(target, Object.values(project.checks), fallbackNote, {
          csvProfiles,
          guidance,
          rejectedNotes,
        });
        const retryLaunch = await this.launchRun({
          projectId,
          projectDir,
          kind: "break-it",
          label: `Break-It: ${safeClaimId}`,
          claimId: safeClaimId,
          program: fallback.program,
          choice: fallback.choice,
          webAccess: false,
          requireFigure: requireFigureForRun,
          expectedQuestion,
          ...(scopedQuestionId !== undefined ? { questionId: scopedQuestionId } : {}),
          ...(allowedExistingClaimIds !== undefined ? { allowedExistingClaimIds } : {}),
          ...(options?.signal !== undefined ? { signal: options.signal } : {}),
          ...(options?.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
          ...(options?.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
          ...(options?.maxCheckExecutions !== undefined ? { maxCheckExecutions: options.maxCheckExecutions } : {}),
          buildPrompt: (stagingRelDir) =>
            buildStagingProtocolInstructions(stagingRelDir, fallbackPrompt, undefined, {
              ...(this.pythonCommand !== undefined ? { pythonPath: this.pythonCommand } : {}),
              requireFigure: requireFigureForRun,
            }),
        });
        activeLaunch = retryLaunch;
        return retryLaunch.done;
      });
      return {
        runId: primaryLaunch.runId,
        report: primaryLaunch.report,
        done: wrappedDone,
        stop: async () => {
          userStopped = true;
          await activeLaunch.stop();
          await wrappedDone.catch(() => {});
        },
      };
    }

    // Parallel Stress-Test Orchestrator (cross-provider first, active-provider fallback on auth/quota).
    const runId = generateValidId("break-it");
    const scratchParent = this.scratchRootFolder ?? (await ensureV2CheckRunsRoot());
    if (this.scratchRootFolder !== undefined) {
      await mkdir(scratchParent, { recursive: true });
    }
    await mkdir(this.packageCacheFolder, { recursive: true });
    await mkdir(this.pythonsFolder, { recursive: true });

    const disposableDirs = new Set<string>();
    const liveAgentRuns = new Set<AgentRun>();
    const waveAbortController = new AbortController();

    const createSubWorkspace = async (
      prefix: string,
      subRunId: string,
      wsOptions?: { includeSources?: boolean },
    ) => {
      const workDir = await realpath(await mkdtemp(path.join(scratchParent, prefix)));
      disposableDirs.add(workDir);
      const stagingRelDir = `${WORK_RUNS_REL_DIR}/${subRunId}`;
      const stagingDir = path.join(workDir, WORK_RUNS_REL_DIR, subRunId);
      const runLogFile = path.join(stagingDir, RUN_LOG_FILE);
      await populateDisposableWorkspace(projectDir, workDir, wsOptions);
      await mkdir(path.join(stagingDir, SCRIPTS_SUBDIR), { recursive: true });
      await initVerifiedRunLogFile(stagingDir, runLogFile);
      return { workDir, stagingDir, stagingRelDir, runLogFile };
    };

    const report: V2ActiveRunReport = {
      id: runId,
      kind: "break-it",
      label: `Break-It: ${safeClaimId}`,
      claimId: safeClaimId,
      ...(scopedQuestionId !== undefined ? { questionId: scopedQuestionId } : {}),
      agentProgram: resolved.choice.agentProgram,
      model: resolved.choice.model,
      startedAt: new Date().toISOString(),
      progress: "Planning stress-test angles…",
    };

    let donePromise: Promise<V2RunOutcome> = Promise.resolve({
      runId,
      kind: "break-it",
      claimId: safeClaimId,
      agentProgram: resolved.choice.agentProgram,
      model: resolved.choice.model,
      stopped: true,
      executedCheckCount: 0,
    });
    const stopAllLiveRuns = async () => {
      await Promise.allSettled(Array.from(liveAgentRuns).map((r) => r.stop()));
    };
    const stop = async () => {
      tracked.stopped = true;
      if (!waveAbortController.signal.aborted) waveAbortController.abort("run-stopped");
      await stopAllLiveRuns();
      await donePromise.catch(() => {});
    };
    const tracked: TrackedActiveRun = {
      projectId,
      runId,
      report,
      agentRun: undefined,
      stopped: false,
      done: donePromise,
      stop,
    };
    const onExternalAbort = () => {
      tracked.stopped = true;
      if (!waveAbortController.signal.aborted) waveAbortController.abort(options?.signal?.reason ?? "aborted");
      void stopAllLiveRuns();
    };
    if (options?.signal) {
      if (options.signal.aborted) onExternalAbort();
      else options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const executeBreakItWithProvider = async (
      activeProgram: AgentProgram,
      activeChoice: AgentProgramChoice,
      providerNote: string,
    ): Promise<V2RunOutcome> => {
      report.agentProgram = activeChoice.agentProgram;
      report.model = activeChoice.model;
      const author: AuthorStamp = {
        actor: "agent",
        agentProgram: activeChoice.agentProgram,
        model: activeChoice.model,
      };

      const planRunId = generateValidId("bi-plan");
      const plannerWs = await createSubWorkspace("deep-dive-v2-bi-plan-", planRunId);
      if (tracked.stopped || waveAbortController.signal.aborted) {
        return {
          runId,
          kind: "break-it",
          claimId: safeClaimId,
          agentProgram: activeChoice.agentProgram,
          model: activeChoice.model,
          stopped: true,
          executedCheckCount: 0,
        };
      }

      const planPrompt = createBreakItPlanPrompt(target, Object.values(project.checks), providerNote, {
        csvProfiles,
        guidance,
        rejectedNotes,
      });
      const plannerInstruction = buildStagingProtocolInstructions(plannerWs.stagingRelDir, planPrompt, undefined, {
        ...(this.pythonCommand !== undefined ? { pythonPath: this.pythonCommand } : {}),
        requireFigure: requireFigureForRun,
      });

      const plannerRun = activeProgram.startRun(
        {
          boardFolder: plannerWs.workDir,
          instruction: plannerInstruction,
          model: activeChoice.model,
          ...(activeChoice.effort !== undefined ? { effort: activeChoice.effort } : {}),
          runLogFile: plannerWs.runLogFile,
          packageCacheFolder: this.packageCacheFolder,
          pythonsFolder: this.pythonsFolder,
          uvPath: this.uvPath,
          ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
          extraWritableFolders: [plannerWs.stagingDir],
          webAccess: false,
          disableHotSpare: true,
        },
        (message: string) => {
          const cleaned = cleanWorkerProgress(message, report.kind);
          if (cleaned.length > 0) {
            report.progress = cleaned;
            this.emit("changed", projectId);
          }
        },
      );
      liveAgentRuns.add(plannerRun);
      let plannerErr: string | undefined;
      let plannerCutShort = false;
      try {
        await plannerRun.done;
      } catch (err) {
        if (err instanceof RunCutShort) {
          plannerCutShort = true;
          plannerErr = err.message;
        } else {
          plannerErr = err instanceof Error ? err.message : String(err);
        }
      } finally {
        liveAgentRuns.delete(plannerRun);
      }

      if (tracked.stopped || waveAbortController.signal.aborted) {
        return {
          runId,
          kind: "break-it",
          claimId: safeClaimId,
          agentProgram: activeChoice.agentProgram,
          model: activeChoice.model,
          stopped: true,
          executedCheckCount: 0,
        };
      }
      if (plannerErr !== undefined && !plannerCutShort) {
        return {
          runId,
          kind: "break-it",
          claimId: safeClaimId,
          agentProgram: activeChoice.agentProgram,
          model: activeChoice.model,
          stopped: false,
          executedCheckCount: 0,
          error: plannerErr,
        };
      }

      let rawPlan: unknown;
      try {
        const planPath = await resolveNonSymlinkFileInside(plannerWs.stagingDir, PROPOSAL_FILE, PROPOSAL_FILE);
        rawPlan = JSON.parse(await readFile(planPath, "utf8"));
      } catch {
        rawPlan = undefined;
      }

      const planResult = parseOrchestratorPlan(rawPlan, { hasTabularSources: hasLocalDataSources });
      const isDirectProposalObject =
        isPlainObject(rawPlan) &&
        !Array.isArray(rawPlan.workstreams) &&
        rawPlan.singleWorker !== true &&
        (Array.isArray(rawPlan.checks) || Array.isArray(rawPlan.changes));

      if (planResult.kind === "direct-proposal" || isDirectProposalObject) {
        try {
          report.progress = "Validating and executing stress-test checks…";
          this.emit("changed", projectId);
          const ingestion = await ingestAgentProposal(projectDir, runId, author, {
            stagingDir: plannerWs.stagingDir,
            pythonsFolder: this.pythonsFolder,
            uvPath: this.uvPath,
            sandboxMode: this.sandboxMode,
            requireFigure: requireFigureForRun,
            ...(this.pythonCommand !== undefined ? { pythonCommand: this.pythonCommand } : {}),
            ...(this.resolvePythonEnv !== undefined ? { resolvePythonEnv: this.resolvePythonEnv } : {}),
            ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
            signal: waveAbortController.signal,
            ...(options?.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
            ...(options?.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
            ...(allowedExistingClaimIds !== undefined ? { allowedExistingClaimIds } : {}),
            ...(options?.maxCheckExecutions !== undefined ? { maxCheckExecutions: options.maxCheckExecutions } : {}),
            expectedQuestion,
            ...(scopedQuestionId !== undefined ? { questionId: scopedQuestionId } : {}),
          });
          await options?.onWorkerIngested?.(ingestion);
          return {
            runId,
            kind: "break-it",
            claimId: safeClaimId,
            agentProgram: activeChoice.agentProgram,
            model: activeChoice.model,
            stopped: false,
            ingestion,
            executedCheckCount: ingestion.executedCheckCount,
            ...(plannerErr !== undefined ? { error: plannerErr } : {}),
          };
        } catch (err) {
          if (err instanceof CheckAbortedError || tracked.stopped || waveAbortController.signal.aborted) {
            return {
              runId,
              kind: "break-it",
              claimId: safeClaimId,
              agentProgram: activeChoice.agentProgram,
              model: activeChoice.model,
              stopped: true,
              executedCheckCount: err instanceof CheckAbortedError ? (err.executedCheckCount ?? 0) : 0,
            };
          }
          return {
            runId,
            kind: "break-it",
            claimId: safeClaimId,
            agentProgram: activeChoice.agentProgram,
            model: activeChoice.model,
            stopped: false,
            executedCheckCount: 0,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }

      if (planResult.kind === "plan") {
        const workstreams = planResult.workstreams;
        report.workers = workstreams.map((ws) => ({
          id: ws.id,
          title: ws.title,
          status: "queued" as const,
        }));
        report.progress = `Running ${workstreams.length} parallel stress tests…`;
        this.emit("changed", projectId);

        const updateWorkerState = (workerId: string, patch: Partial<V2WorkerProgressItem>) => {
          const entry = report.workers?.find((w) => w.id === workerId);
          if (!entry) return;
          Object.assign(entry, patch);
          const doneCount = report.workers?.filter((w) => w.status === "done").length ?? 0;
          report.progress = `${doneCount} of ${workstreams.length} complete`;
          this.emit("changed", projectId);
        };

        const latestAtWaveStart = await readProject(projectDir);
        const reservedCheckIds = new Set<string>(Object.keys(latestAtWaveStart.checks));
        const reservedClaimIds = new Set<string>(latestAtWaveStart.claims.map((c) => c.id));
        for (const chg of latestAtWaveStart.trackedChanges) {
          if (chg.kind === "add-claim" && chg.status === "pending") {
            reservedClaimIds.add(chg.claimId);
          }
        }
        const sharedCheckBudget = new SharedCheckBudget(options?.maxCheckExecutions);

        const workerOutcomes = await runWithConcurrency(
          workstreams,
          MAX_CONCURRENT_WORKERS,
          async (ws) => {
            updateWorkerState(ws.id, { status: "running", progress: "Starting stress test…" });
            const workerRunId = generateValidId(`bi-${ws.id}`);
            const stressRole: PlannedTestRole = ws.role === "control" ? "control" : "break-it";
            try {
              const workerWs = await createSubWorkspace(`deep-dive-v2-bi-${ws.id}-`, workerRunId);
              if (tracked.stopped || waveAbortController.signal.aborted) {
                updateWorkerState(ws.id, { status: "stopped" });
                return { ws, stopped: true as const };
              }
              const workerPrompt = createWorkerTaskPrompt(project, ws, workstreams, sourceNames, {
                csvProfiles,
                guidance,
                rejectedNotes,
                targetClaimId: safeClaimId,
                targetClaimRawText: target.claim.text,
                targetClaimText: target.renderedText,
                targetClaimEvidence: summarizeTargetClaimEvidence(target, project, evaluated),
                targetTestRole: stressRole,
                isStressTest: true,
              });
              const workerInstruction = buildStagingProtocolInstructions(
                workerWs.stagingRelDir,
                workerPrompt,
                sourcesSummaryText,
                {
                  ...(this.pythonCommand !== undefined ? { pythonPath: this.pythonCommand } : {}),
                  requireFigure: ws.kind === "papers" ? false : requireFigureForRun,
                },
              );
              const workerTurnResult = await this.runWorkerWithPreflightRepair({
                projectId,
                projectDir,
                workDir: workerWs.workDir,
                stagingDir: workerWs.stagingDir,
                stagingRelDir: workerWs.stagingRelDir,
                runLogFile: workerWs.runLogFile,
                instruction: workerInstruction,
                program: activeProgram,
                choice: activeChoice,
                runKind: report.kind,
                isStopped: () => tracked.stopped,
                signal: waveAbortController.signal,
                ...(options?.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
                liveAgentRuns,
                onProgress: (cleaned) => {
                  updateWorkerState(ws.id, { progress: cleaned });
                },
                onRepairStart: () => {
                  updateWorkerState(ws.id, { progress: "Repairing proposal…" });
                },
                preflightOptions: {
                  ...(options?.authorizedClaimIds !== undefined
                    ? { authorizedClaimIds: options.authorizedClaimIds }
                    : {}),
                  ...(allowedExistingClaimIds !== undefined ? { allowedExistingClaimIds } : {}),
                },
                dedup: {
                  workstreamId: ws.id,
                  reservedCheckIds,
                  reservedClaimIds,
                },
                prepareProposal: () =>
                  prepareTargetModeWorkerProposal(workerWs.stagingDir, safeClaimId, stressRole, allowedExistingClaimIds),
              });
              if (workerTurnResult.stopped) {
                updateWorkerState(ws.id, { status: "stopped" });
                return { ws, stopped: true as const };
              }
              if (workerTurnResult.fatalTurn1Error !== undefined) {
                updateWorkerState(ws.id, { status: "failed", error: workerTurnResult.fatalTurn1Error });
                return { ws, error: workerTurnResult.fatalTurn1Error };
              }

              updateWorkerState(ws.id, { progress: "Validating stress test…" });
              const ingestion = await ingestAgentProposal(projectDir, workerRunId, author, {
                stagingDir: workerWs.stagingDir,
                pythonsFolder: this.pythonsFolder,
                uvPath: this.uvPath,
                sandboxMode: this.sandboxMode,
                requireFigure: ws.kind === "papers" ? false : requireFigureForRun,
                ...(this.pythonCommand !== undefined ? { pythonCommand: this.pythonCommand } : {}),
                ...(this.resolvePythonEnv !== undefined ? { resolvePythonEnv: this.resolvePythonEnv } : {}),
                ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
                signal: waveAbortController.signal,
                ...(options?.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
                ...(options?.authorizedClaimIds !== undefined
                  ? { authorizedClaimIds: options.authorizedClaimIds }
                  : {}),
                ...(allowedExistingClaimIds !== undefined ? { allowedExistingClaimIds } : {}),
                sharedCheckBudget,
                expectedQuestion,
                ...(scopedQuestionId !== undefined ? { questionId: scopedQuestionId } : {}),
              });
              if (!tracked.stopped && !waveAbortController.signal.aborted) {
                await options?.onWorkerIngested?.(ingestion);
              }
              updateWorkerState(ws.id, {
                status: "done",
                progress: "Done",
                findingsAdded: ingestion.addedChangeIds.length,
                checksAdded: ingestion.addedCheckIds.length,
              });
              this.emit("changed", projectId);
              return { ws, ingestion };
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              const wasStopped = tracked.stopped || waveAbortController.signal.aborted;
              updateWorkerState(ws.id, {
                status: wasStopped ? "stopped" : "failed",
                ...(wasStopped ? {} : { error: msg }),
              });
              return wasStopped ? { ws, stopped: true as const } : { ws, error: msg };
            }
          },
          {
            signal: waveAbortController.signal,
            isRateLimitResult: (out) => "error" in out && typeof out.error === "string" && isRateLimitError(out.error),
            onSkipped: (ws) => {
              updateWorkerState(ws.id, { status: "stopped" });
              return { ws, stopped: true as const };
            },
          },
        );

        const allAddedCheckIds: string[] = [];
        const allAddedChangeIds: string[] = [];
        const allRejectedItems: IngestAgentProposalResult["rejectedItems"] = [];
        let totalExecutedChecks = 0;
        let succeeded = 0;
        const errors: string[] = [];
        for (const settled of workerOutcomes) {
          if (settled.status === "rejected") {
            errors.push(settled.reason instanceof Error ? settled.reason.message : String(settled.reason));
            continue;
          }
          const out = settled.value;
          if ("ingestion" in out && out.ingestion !== undefined) {
            succeeded += 1;
            totalExecutedChecks += out.ingestion.executedCheckCount;
            allAddedCheckIds.push(...out.ingestion.addedCheckIds);
            allAddedChangeIds.push(...out.ingestion.addedChangeIds);
            allRejectedItems.push(...out.ingestion.rejectedItems);
          } else if ("error" in out && typeof out.error === "string") {
            errors.push(`${out.ws.title}: ${out.error}`);
          }
        }

        if (succeeded === 0) {
          return {
            runId,
            kind: "break-it",
            claimId: safeClaimId,
            agentProgram: activeChoice.agentProgram,
            model: activeChoice.model,
            stopped: tracked.stopped || waveAbortController.signal.aborted,
            executedCheckCount: totalExecutedChecks,
            ...(errors.length > 0 ? { error: errors.join("; ") } : {}),
          };
        }

        const partialFailures =
          errors.length > 0 ? { succeeded, failed: errors.length, errors: [...errors] } : undefined;

        const finalProject = await readProject(projectDir);
        const finalHashes = await readOnDiskCheckHashes(projectDir, finalProject);
        const finalEval = evaluateProject(finalProject, finalHashes);
        const diff = computeBriefingDiff(evaluated, finalEval);
        this.emit("changed", projectId);
        return {
          runId,
          kind: "break-it",
          claimId: safeClaimId,
          agentProgram: activeChoice.agentProgram,
          model: activeChoice.model,
          stopped: tracked.stopped || waveAbortController.signal.aborted,
          executedCheckCount: totalExecutedChecks,
          ...(partialFailures !== undefined ? { partialFailures } : {}),
          ingestion: {
            before: evaluated,
            after: finalEval,
            diff,
            addedCheckIds: allAddedCheckIds,
            addedChangeIds: allAddedChangeIds,
            rejectedItems: allRejectedItems,
            executedCheckCount: totalExecutedChecks,
          },
        };
      }

      // Single-worker fallback when planner returns `{ singleWorker: true }` or invalid plan.
      const singleRunId = generateValidId("bi-single");
      const singleWs = await createSubWorkspace("deep-dive-v2-bi-single-", singleRunId);
      if (tracked.stopped || waveAbortController.signal.aborted) {
        return {
          runId,
          kind: "break-it",
          claimId: safeClaimId,
          agentProgram: activeChoice.agentProgram,
          model: activeChoice.model,
          stopped: true,
          executedCheckCount: 0,
        };
      }
      report.progress = "Running adversarial stress test…";
      this.emit("changed", projectId);
      const basePrompt = createBreakItPrompt(target, Object.values(project.checks), providerNote, {
        csvProfiles,
        guidance,
        rejectedNotes,
      });
      const singleInstruction = buildStagingProtocolInstructions(singleWs.stagingRelDir, basePrompt, undefined, {
        ...(this.pythonCommand !== undefined ? { pythonPath: this.pythonCommand } : {}),
        requireFigure: requireFigureForRun,
      });
      const singleTurnResult = await this.runWorkerWithPreflightRepair({
        projectId,
        projectDir,
        workDir: singleWs.workDir,
        stagingDir: singleWs.stagingDir,
        stagingRelDir: singleWs.stagingRelDir,
        runLogFile: singleWs.runLogFile,
        instruction: singleInstruction,
        program: activeProgram,
        choice: activeChoice,
        runKind: report.kind,
        isStopped: () => tracked.stopped,
        signal: waveAbortController.signal,
        ...(options?.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
        liveAgentRuns,
        onProgress: (cleaned) => {
          report.progress = cleaned;
          this.emit("changed", projectId);
        },
        onRepairStart: () => {
          report.progress = "Repairing proposal…";
          this.emit("changed", projectId);
        },
        preflightOptions: {
          ...(options?.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
          ...(allowedExistingClaimIds !== undefined ? { allowedExistingClaimIds } : {}),
        },
      });
      if (singleTurnResult.stopped) {
        return {
          runId,
          kind: "break-it",
          claimId: safeClaimId,
          agentProgram: activeChoice.agentProgram,
          model: activeChoice.model,
          stopped: true,
          executedCheckCount: 0,
        };
      }
      if (singleTurnResult.fatalTurn1Error !== undefined) {
        return {
          runId,
          kind: "break-it",
          claimId: safeClaimId,
          agentProgram: activeChoice.agentProgram,
          model: activeChoice.model,
          stopped: false,
          executedCheckCount: 0,
          error: singleTurnResult.fatalTurn1Error,
        };
      }
      const ingestion = await ingestAgentProposal(projectDir, singleRunId, author, {
        stagingDir: singleWs.stagingDir,
        pythonsFolder: this.pythonsFolder,
        uvPath: this.uvPath,
        sandboxMode: this.sandboxMode,
        requireFigure: requireFigureForRun,
        ...(this.pythonCommand !== undefined ? { pythonCommand: this.pythonCommand } : {}),
        ...(this.resolvePythonEnv !== undefined ? { resolvePythonEnv: this.resolvePythonEnv } : {}),
        ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
        signal: waveAbortController.signal,
        ...(options?.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
        ...(options?.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
        ...(allowedExistingClaimIds !== undefined ? { allowedExistingClaimIds } : {}),
        ...(options?.maxCheckExecutions !== undefined ? { maxCheckExecutions: options.maxCheckExecutions } : {}),
        expectedQuestion,
        ...(scopedQuestionId !== undefined ? { questionId: scopedQuestionId } : {}),
      });
      await options?.onWorkerIngested?.(ingestion);
      return {
        runId,
        kind: "break-it",
        claimId: safeClaimId,
        agentProgram: activeChoice.agentProgram,
        model: activeChoice.model,
        stopped: false,
        ingestion,
        executedCheckCount: ingestion.executedCheckCount,
      };
    };

    const done: Promise<V2RunOutcome> = (async (): Promise<V2RunOutcome> => {
      const primaryOutcome = await executeBreakItWithProvider(resolved.program, resolved.choice, resolved.note);
      if (
        fallback !== undefined &&
        !tracked.stopped &&
        !waveAbortController.signal.aborted &&
        !primaryOutcome.stopped &&
        primaryOutcome.error !== undefined &&
        isProviderAuthOrQuotaError(primaryOutcome.error) &&
        (options?.deadlineMs === undefined || Date.now() < options.deadlineMs)
      ) {
        const fallbackNote = `Fallback to ${fallback.program.name} because cross-provider ${resolved.program.name} was unavailable.`;
        return executeBreakItWithProvider(fallback.program, fallback.choice, fallbackNote);
      }
      return primaryOutcome;
    })().finally(async () => {
      if (options?.signal) options.signal.removeEventListener("abort", onExternalAbort);
      await Promise.allSettled([...disposableDirs].map((dir) => rm(dir, { recursive: true, force: true })));
      const projectRuns = this.activeRuns.get(projectId);
      if (projectRuns?.has(runId)) {
        projectRuns.delete(runId);
        if (projectRuns.size === 0) this.activeRuns.delete(projectId);
        this.emit("changed", projectId);
      }
    });

    donePromise = done;
    tracked.done = done;
    let projectMap = this.activeRuns.get(projectId);
    if (!projectMap) {
      projectMap = new Map();
      this.activeRuns.set(projectId, projectMap);
    }
    projectMap.set(runId, tracked);
    this.emit("changed", projectId);

    return {
      runId,
      report: cloneActiveRunReport(report),
      done,
      stop,
    };
  }

  async startRivalsRun(
    projectId: string,
    projectDir: string,
    claimId: string,
    requestedChoice?: AgentProgramChoice,
    options?: V2RunControlOptions & { questionId?: string },
  ): Promise<V2LaunchedRun> {
    const safeClaimId = assertValidId(claimId, "claimId");
    const project = await readProject(projectDir);
    const onDiskHashes = await readOnDiskCheckHashes(projectDir, project);
    const evaluated = evaluateProject(project, onDiskHashes);
    const qCtx =
      options?.questionId !== undefined ? resolveRunQuestionContext(project, evaluated, options.questionId) : undefined;
    const target = evaluated.claims.find((c) => c.claim.id === safeClaimId);
    if (!target) {
      throw new Error(`Claim "${safeClaimId}" not found in project "${project.id}"`);
    }
    if (target.claim.retiredAt !== undefined) {
      throw new Error(`Cannot generate rival explanations for retired claim "${safeClaimId}"`);
    }
    if (target.claim.explainsClaimId !== undefined) {
      throw new Error(
        `Cannot generate rival explanations for claim "${safeClaimId}" because it already explains "${target.claim.explainsClaimId}"`,
      );
    }
    const allowedExistingClaimIds = resolveAllowedExistingClaimIds(
      project,
      qCtx?.activeQuestionId ?? DEFAULT_QUESTION_ID,
      options?.questionId,
      options?.allowedExistingClaimIds,
    );
    if (allowedExistingClaimIds !== undefined && !allowedExistingClaimIds.has(safeClaimId)) {
      throw new Error(`Claim "${safeClaimId}" does not belong to question "${qCtx?.activeQuestionId ?? DEFAULT_QUESTION_ID}"`);
    }

    const sources = await inspectSourcesQuick(projectDir, { fetchedSources: project.fetchedSources ?? [] });
    const { profiles: csvProfiles } = await profileProjectCsvSources(projectDir, sources);
    const guidance = project.guidance ?? [];
    const rejectedNotes = extractRejectedChangeNotes(project.trackedChanges);
    const { program, choice } = this.resolveProgramChoice(requestedChoice);
    const promptProject =
      qCtx !== undefined
        ? {
            ...project,
            question: qCtx.activeQuestionText,
            claims: project.claims.filter(
              (c) =>
                c.explainsClaimId === safeClaimId ||
                getClaimQuestionIds(
                  c,
                  getNormalizedProjectQuestions(project)[0]?.id ?? DEFAULT_QUESTION_ID,
                ).includes(qCtx.activeQuestionId),
            ),
          }
        : project;
    const basePrompt = createRivalsPrompt(target, promptProject, csvProfiles, guidance, rejectedNotes);
    const hasLocalDataSources = csvProfiles.length > 0 || sources.some((s) => s.kind !== "pdf");
    const requireFigureForRun = hasLocalDataSources ? this.requireFigure : false;

    return this.launchRun({
      projectId,
      projectDir,
      kind: "rivals",
      label: `Rivals: ${safeClaimId}`,
      claimId: safeClaimId,
      program,
      choice,
      webAccess: false,
      requireFigure: requireFigureForRun,
      expectedQuestion: qCtx?.activeQuestionText ?? project.question,
      ...(qCtx !== undefined ? { questionId: qCtx.activeQuestionId } : {}),
      ...(allowedExistingClaimIds !== undefined ? { allowedExistingClaimIds } : {}),
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      ...(options?.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
      ...(options?.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
      ...(options?.maxCheckExecutions !== undefined ? { maxCheckExecutions: options.maxCheckExecutions } : {}),
      buildPrompt: (stagingRelDir) =>
        buildStagingProtocolInstructions(stagingRelDir, basePrompt, undefined, {
          ...(this.pythonCommand !== undefined ? { pythonPath: this.pythonCommand } : {}),
          requireFigure: requireFigureForRun,
        }),
    });
  }

  /**
   * Executes a two-turn privacy-isolated web search & fetch run:
   * - Turn A (Discovery): runs with `webAccess: true` in a no-user-files workspace containing ONLY
   *   `search-brief.json` (never `sources/` or `DRAFT.md`), returning only `fetch: FetchCandidate[]`.
   * - Backend Download: validates & stages candidate PDFs/CSV/TSVs into a temp directory under strict
   *   per-run and per-project caps, SSRF/redirect/blocklist checks, and session byte limits.
   * - Turn B (Local Analysis): runs with `webAccess: false` in a workspace mounting existing sources
   *   plus staged fetched files under `sources/fetched/`, promoting a fetched file into
   *   `<projectDir>/sources/fetched/` and `project.fetchedSources[]` ONLY if used by a surviving
   *   non-failed data check or verified PDF passage check.
   */
  async startSearchRun(
    projectId: string,
    projectDir: string,
    options: StartSearchRunOptions = {},
  ): Promise<V2LaunchedRun> {
    if (this.isClosed) {
      throw new Error("V2AgentRunner is closed and cannot launch new runs");
    }
    if (options.signal?.aborted) {
      throw new CheckAbortedError("Search run aborted before launch");
    }
    if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
      throw new CheckAbortedError("Search run deadline reached before launch");
    }

    const project = await readProject(projectDir);
    const onDiskHashes = await readOnDiskCheckHashes(projectDir, project);
    const evaluated = evaluateProject(project, onDiskHashes);
    const primaryQuestionId = getNormalizedProjectQuestions(project)[0]?.id ?? DEFAULT_QUESTION_ID;

    let safeClaimId: string | undefined;
    let targetClaimEval: (typeof evaluated.claims)[number] | undefined;
    if (options.claimId !== undefined) {
      safeClaimId = assertValidId(options.claimId, "claimId");
      targetClaimEval = evaluated.claims.find((c) => c.claim.id === safeClaimId);
      if (!targetClaimEval) {
        throw new Error(`Claim "${safeClaimId}" not found in project "${project.id}"`);
      }
      if (targetClaimEval.claim.retiredAt !== undefined) {
        throw new Error(`Cannot search for retired claim "${safeClaimId}"`);
      }
    }

    const { qCtx, allowedExistingClaimIds } = resolveTargetClaimQuestionScope(
      project,
      evaluated,
      targetClaimEval,
      options.questionId,
      options.allowedExistingClaimIds,
    );
    const activeQuestionId = qCtx.activeQuestionId;
    const questionAtLaunch = qCtx.activeQuestionText;

    const kind: "papers" | "data" | "any" = options.kind ?? "any";
    const { program, choice } = this.resolveProgramChoice(options.choice);

    const existingFetchedCount = (project.fetchedSources ?? []).length;
    const remainingProjectSlots = Math.max(0, MAX_FETCH_SOURCES_PER_PROJECT - existingFetchedCount);
    const sessionBudget = options.sessionBudget;
    const budgetRemainingPapers =
      sessionBudget !== undefined ? Math.max(0, sessionBudget.maxPapers - sessionBudget.downloadedPapers) : undefined;
    const budgetRemainingTables =
      sessionBudget !== undefined ? Math.max(0, sessionBudget.maxTables - sessionBudget.downloadedTables) : undefined;
    const effectiveMaxPapers =
      kind === "data"
        ? 0
        : Math.max(
            0,
            Math.min(
              options.maxPapers ?? MAX_FETCH_PAPERS_PER_RUN,
              MAX_FETCH_PAPERS_PER_RUN,
              remainingProjectSlots,
              ...(budgetRemainingPapers !== undefined ? [budgetRemainingPapers] : []),
            ),
          );
    const effectiveMaxTables =
      kind === "papers"
        ? 0
        : Math.max(
            0,
            Math.min(
              options.maxTables ?? MAX_FETCH_TABLES_PER_RUN,
              MAX_FETCH_TABLES_PER_RUN,
              remainingProjectSlots,
              ...(budgetRemainingTables !== undefined ? [budgetRemainingTables] : []),
            ),
          );
    const maxSessionBytes =
      sessionBudget !== undefined
        ? Math.max(0, Math.min(sessionBudget.remainingBytes, options.maxSessionBytes ?? MAX_FETCH_SESSION_BYTES, MAX_FETCH_SESSION_BYTES))
        : Math.max(1, Math.min(options.maxSessionBytes ?? MAX_FETCH_SESSION_BYTES, MAX_FETCH_SESSION_BYTES));

    const runId = generateValidId("search");
    const startedAt = new Date().toISOString();
    const report: V2ActiveRunReport = {
      id: runId,
      kind: "search",
      label: options.query?.trim()
        ? `Search: ${options.query.trim().slice(0, 64)}`
        : safeClaimId !== undefined
          ? `Find sources for ${safeClaimId}`
          : "Search online sources",
      agentProgram: choice.agentProgram,
      model: choice.model,
      ...(safeClaimId !== undefined ? { claimId: safeClaimId } : {}),
      questionId: activeQuestionId,
      ...(options.background === true ? { background: true } : {}),
      startedAt,
      progress: "Preparing web search",
    };

    const runAbortController = new AbortController();
    let currentAgentRun: AgentRun | undefined;
    let donePromise: Promise<V2RunOutcome> = Promise.resolve({
      runId,
      kind: "search",
      agentProgram: choice.agentProgram,
      model: choice.model,
      ...(safeClaimId !== undefined ? { claimId: safeClaimId } : {}),
      stopped: true,
      executedCheckCount: 0,
      keptFetchedFiles: [],
    });

    const stop = async (): Promise<void> => {
      tracked.stopped = true;
      if (!runAbortController.signal.aborted) {
        runAbortController.abort("run-stopped");
      }
      if (currentAgentRun !== undefined) {
        await currentAgentRun.stop();
      }
      await donePromise.catch(() => {});
    };

    const tracked: TrackedActiveRun = {
      projectId,
      runId,
      report,
      agentRun: currentAgentRun,
      stopped: false,
      done: donePromise,
      stop,
    };

    const onExternalAbort = () => {
      tracked.stopped = true;
      if (!runAbortController.signal.aborted) {
        runAbortController.abort(options.signal?.reason ?? "aborted");
      }
      if (currentAgentRun !== undefined) {
        void currentAgentRun.stop().catch(() => {});
      }
    };
    if (options.signal) {
      if (options.signal.aborted) {
        onExternalAbort();
      } else {
        options.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const author: AuthorStamp = {
      actor: "agent",
      agentProgram: choice.agentProgram,
      model: choice.model,
    };

    const tempDirsToClean: string[] = [];
    const makeScratchDir = async (prefix: string): Promise<string> => {
      const scratchParent = this.scratchRootFolder ?? (await ensureV2CheckRunsRoot());
      if (this.scratchRootFolder !== undefined) {
        await mkdir(scratchParent, { recursive: true });
      }
      const dir = await realpath(await mkdtemp(path.join(scratchParent, prefix)));
      tempDirsToClean.push(dir);
      return dir;
    };

    const makeWebScratchDir = async (prefix: string): Promise<string> => {
      const scratchParent = await this.resolveWebDiscoveryScratchRoot(projectDir);
      const dir = await realpath(await mkdtemp(path.join(scratchParent, prefix)));
      tempDirsToClean.push(dir);
      return dir;
    };

    const done: Promise<V2RunOutcome> = (async (): Promise<V2RunOutcome> => {
      const makeStoppedOutcome = (): V2RunOutcome => ({
        runId,
        kind: "search",
        agentProgram: choice.agentProgram,
        model: choice.model,
        ...(safeClaimId !== undefined ? { claimId: safeClaimId } : {}),
        stopped: true,
        executedCheckCount: 0,
        keptFetchedFiles: [],
      });

      if (tracked.stopped || runAbortController.signal.aborted) {
        return makeStoppedOutcome();
      }

      const [searchState, existingSources] = await Promise.all([
        readSearchState(projectDir),
        inspectSourcesQuick(projectDir, { fetchedSources: project.fetchedSources ?? [] }),
      ]);
      const { profiles: existingCsvProfiles } = await profileProjectCsvSources(projectDir, existingSources);
      const initialAllowWebSearch = searchState.allowWebSearch === true;
      const isPersistedWebDisabled = async (): Promise<boolean> => {
        if (options.requirePersistedWebSearch !== true && !initialAllowWebSearch) return false;
        const latestState = await readSearchState(projectDir);
        return latestState.allowWebSearch !== true;
      };

      // Strict web privacy guard: treat ANY claim that has ever had completed non-failed evidence
      // (even if inputs later changed and made its check stale) as a Finding, so unpublished findings
      // can NEVER enter Turn A dataGaps.nextTest or bypass renderedFindingSentences filtering.
      const hasCompletedEvidenceEver = (evalClaim: EvaluatedClaim): boolean => {
        if (evalClaim.primaryStatus !== "untested") return true;
        if ((evalClaim.executedCheckIds?.length ?? 0) > 0) return true;
        if ((evalClaim.contradictingPassageCheckIds?.length ?? 0) > 0 || evalClaim.hasPassageDisagreement === true) {
          return true;
        }
        return evalClaim.claim.evidence.some((link) => {
          const chk = Object.hasOwn(project.checks, link.checkId) ? project.checks[link.checkId] : undefined;
          // Treat unreadable/corrupt check placeholders conservatively as prior evidence so a
          // previously tested finding can never leak into Turn A web discovery prompts.
          return chk !== undefined && (chk.verdict !== "failed" || isCorruptCheckPlaceholder(chk));
        });
      };

      const normalizeForFindingComparison = (value: string): string =>
        value.replace(/\s+/g, " ").trim().toLowerCase();
      const escapeRegExpChars = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

      const renderedFindingSentences = new Set<string>(
        evaluated.claims
          .filter((c) => c.claim.retiredAt === undefined && hasCompletedEvidenceEver(c))
          .map((c) => normalizeForFindingComparison(c.renderedText))
          .filter((text) => text.length > 0),
      );
      const sanitizeQueryForWebBrief = (raw: string | undefined): string | undefined => {
        if (typeof raw !== "string") return undefined;
        const trimmed = raw.trim();
        if (trimmed.length === 0) return undefined;
        const normalized = normalizeForFindingComparison(trimmed);
        // Never leak a rendered Finding sentence (short or long) containing unpublished results.
        if (renderedFindingSentences.has(normalized)) return undefined;
        for (const findingText of renderedFindingSentences) {
          if (findingText.length >= 20 && normalized.includes(findingText)) return undefined;
          const bareFinding = findingText.replace(/[.!?]+$/g, "").trim();
          if (bareFinding.length >= 4) {
            const boundedRe = new RegExp(
              `(?<![\\p{L}\\p{N}_])${escapeRegExpChars(bareFinding)}(?![\\p{L}\\p{N}_])`,
              "u",
            );
            if (boundedRe.test(normalized)) return undefined;
          }
        }
        return scrubTextForWebSearch(trimmed.replace(/\s+/g, " "), existingSources, existingCsvProfiles);
      };

      const scrubbedQuestion = scrubQuestionForWebSearch(questionAtLaunch, existingSources, existingCsvProfiles);
      const scrubbedQuery = sanitizeQueryForWebBrief(options.query);
      const scrubbedTargetNeedsData = scrubTextForWebSearch(
        targetClaimEval?.claim.needsData,
        existingSources,
        existingCsvProfiles,
      );
      const scrubbedTargetNextTest =
        targetClaimEval !== undefined && !hasCompletedEvidenceEver(targetClaimEval)
          ? scrubTextForWebSearch(
              sanitizeNextTestDescription(targetClaimEval.claim.text),
              existingSources,
              existingCsvProfiles,
            )
          : undefined;
      // Persist only an already-scrubbed query into search-log.json so deleted filenames/measurements never reappear later.
      const persistedAttemptQuery =
        scrubbedQuery ??
        scrubbedTargetNeedsData ??
        scrubbedTargetNextTest ??
        (scrubbedQuestion.length > 0 ? scrubbedQuestion : undefined) ??
        "web search";

      const budgetExhausted =
        sessionBudget !== undefined &&
        (sessionBudget.remainingBytes <= 0 || (effectiveMaxPapers === 0 && effectiveMaxTables === 0));
      if (!options.recommendOnly && (remainingProjectSlots <= 0 || budgetExhausted)) {
        const searchSummary: V2SearchRunSummary = {
          query: persistedAttemptQuery,
          ...(safeClaimId !== undefined ? { targetClaimId: safeClaimId } : {}),
          kind,
          attemptedCount: 0,
          downloadedCount: 0,
          bytesDownloaded: 0,
          keptFetchedFiles: [],
          discardedFetchedFiles: [],
          unsupportedLinks: [],
          failedDownloads: [],
        };
        await recordSearchAttempt(projectDir, {
          query: persistedAttemptQuery,
          ...(safeClaimId !== undefined ? { targetClaimId: safeClaimId } : {}),
          kind,
          foundCount: 0,
          keptCount: 0,
          note:
            remainingProjectSlots <= 0
              ? `Reached project cap of ${MAX_FETCH_SOURCES_PER_PROJECT} fetched sources`
              : "Session download budget exhausted",
          sanitizedVersion: SEARCH_ATTEMPT_SANITIZED_VERSION,
        });
        return {
          runId,
          kind: "search",
          agentProgram: choice.agentProgram,
          model: choice.model,
          ...(safeClaimId !== undefined ? { claimId: safeClaimId } : {}),
          stopped: false,
          executedCheckCount: 0,
          keptFetchedFiles: [],
          searchSummary,
        };
      }

      if (options.requirePersistedWebSearch === true && searchState.allowWebSearch !== true) {
        return makeStoppedOutcome();
      }

      // --- Turn A: Discovery (NO user files, webAccess: true, scratch kept outside project storage) ---
      const turnAWorkDir = await makeWebScratchDir("deep-dive-v2-search-a-");
      const turnADenyReadFolders = await this.buildWebDiscoveryDenyReadFolders(projectDir, turnAWorkDir);
      const turnAStagingRelDir = `${WORK_RUNS_REL_DIR}/${runId}-discovery`;
      const turnAStagingDir = path.join(turnAWorkDir, WORK_RUNS_REL_DIR, `${runId}-discovery`);
      await mkdir(turnAStagingDir, { recursive: true });
      await mkdir(this.packageCacheFolder, { recursive: true });
      await mkdir(this.pythonsFolder, { recursive: true });

      const claimsById = new Map(evaluated.claims.map((c) => [c.claim.id, c]));
      const briefMaxPapers =
        options.recommendOnly === true
          ? kind === "data"
            ? 0
            : Math.max(effectiveMaxPapers, 5)
          : effectiveMaxPapers;
      const briefMaxTables =
        options.recommendOnly === true
          ? kind === "papers"
            ? 0
            : Math.max(effectiveMaxTables, 5)
          : effectiveMaxTables;

      const dataGaps =
        targetClaimEval !== undefined
          ? []
          : evaluated.claims
              .filter(
                (c) =>
                  c.claim.retiredAt === undefined &&
                  (options.questionId === undefined ||
                    getClaimQuestionIds(c.claim, primaryQuestionId).includes(activeQuestionId)),
              )
              .map((c) => {
                const needsData = scrubTextForWebSearch(c.claim.needsData, existingSources, existingCsvProfiles);
                const rawNextTest =
                  !hasCompletedEvidenceEver(c)
                    ? sanitizeNextTestDescription(c.claim.text)
                    : "";
                const nextTest = scrubTextForWebSearch(rawNextTest, existingSources, existingCsvProfiles);
                if (!needsData && !nextTest) return undefined;
                return {
                  claimId: c.claim.id,
                  ...(needsData ? { needsData } : {}),
                  ...(nextTest ? { nextTest } : {}),
                };
              })
              .filter((item): item is NonNullable<typeof item> => item !== undefined)
              .slice(0, 8);

      const targetClaimBrief =
        targetClaimEval !== undefined
          ? {
              id: targetClaimEval.claim.id,
              ...(scrubbedTargetNeedsData ? { needsData: scrubbedTargetNeedsData } : {}),
              ...(scrubbedTargetNextTest ? { text: scrubbedTargetNextTest } : {}),
              primaryStatus: targetClaimEval.primaryStatus,
            }
          : undefined;

      const scrubbedPriorAttempts = searchState.attempts.slice(-15).map((attempt) => {
        const { note: _oldNote, ...rest } = attempt;
        if (attempt.sanitizedVersion !== SEARCH_ATTEMPT_SANITIZED_VERSION) {
          return {
            ...rest,
            query: "[redacted legacy search]",
          };
        }
        const safeAttemptQuery = sanitizeQueryForWebBrief(attempt.query) ?? "(redacted prior search)";
        const safeNote =
          attempt.note !== undefined
            ? scrubTextForWebSearch(attempt.note, existingSources, existingCsvProfiles)
            : undefined;
        return {
          ...rest,
          query: safeAttemptQuery,
          ...(safeNote !== undefined ? { note: safeNote } : {}),
        };
      });

      const scrubbedFocusNotes = scrubFocusNotesForWebSearch(project.guidance, existingSources, existingCsvProfiles);
      const searchBrief: SearchDiscoveryBrief = {
        question: scrubbedQuestion,
        ...(scrubbedQuery !== undefined ? { query: scrubbedQuery } : {}),
        kind,
        ...(options.recommendOnly === true ? { recommendOnly: true } : {}),
        ...(targetClaimBrief !== undefined ? { targetClaim: targetClaimBrief } : {}),
        ...(dataGaps.length > 0 ? { dataGaps } : {}),
        ...(scrubbedFocusNotes.length > 0 ? { focusNotes: scrubbedFocusNotes } : {}),
        blockedUrls: [...searchState.blockedUrls],
        blockedDois: [...searchState.blockedDois],
        priorAttempts: scrubbedPriorAttempts,
        maxPapers: briefMaxPapers,
        maxTables: briefMaxTables,
      };
      await writeFile(path.join(turnAWorkDir, SEARCH_BRIEF_FILE), `${JSON.stringify(searchBrief, null, 2)}\n`, "utf8");

      const turnALogFile = path.join(turnAStagingDir, RUN_LOG_FILE);
      await initVerifiedRunLogFile(turnAStagingDir, turnALogFile);

      if (
        tracked.stopped ||
        runAbortController.signal.aborted ||
        (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) ||
        (await isPersistedWebDisabled())
      ) {
        return makeStoppedOutcome();
      }

      const turnAInstruction = createSearchDiscoveryPrompt(searchBrief, turnAStagingRelDir);
      report.progress = "Searching the web for candidate sources";
      this.emit("changed", projectId);

      const turnARequest: RunRequest = {
        boardFolder: turnAWorkDir,
        instruction: turnAInstruction,
        model: choice.model,
        ...(choice.effort !== undefined ? { effort: choice.effort } : {}),
        runLogFile: turnALogFile,
        packageCacheFolder: this.packageCacheFolder,
        pythonsFolder: this.pythonsFolder,
        uvPath: this.uvPath,
        ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
        extraWritableFolders: [turnAStagingDir],
        denyReadFolders: turnADenyReadFolders,
        webAccess: true,
        disableHotSpare: true,
      };

      const turnAAgentRun = program.startRun(turnARequest, (message: string) => {
        const cleaned = cleanWorkerProgress(message, report.kind);
        if (cleaned.length === 0) return;
        report.progress = cleaned;
        this.emit("changed", projectId);
      });
      currentAgentRun = turnAAgentRun;
      tracked.agentRun = turnAAgentRun;

      let turnAError: string | undefined;
      let turnACutShort = false;
      try {
        await turnAAgentRun.done;
      } catch (err) {
        if (err instanceof RunCutShort) {
          turnACutShort = true;
          turnAError = err.message;
        } else {
          turnAError = err instanceof Error ? err.message : String(err);
        }
      }

      if (tracked.stopped || runAbortController.signal.aborted) {
        return {
          runId,
          kind: "search",
          agentProgram: choice.agentProgram,
          model: choice.model,
          ...(safeClaimId !== undefined ? { claimId: safeClaimId } : {}),
          stopped: true,
          executedCheckCount: 0,
          keptFetchedFiles: [],
        };
      }

      if (turnAError !== undefined && !turnACutShort) {
        return {
          runId,
          kind: "search",
          agentProgram: choice.agentProgram,
          model: choice.model,
          ...(safeClaimId !== undefined ? { claimId: safeClaimId } : {}),
          stopped: false,
          executedCheckCount: 0,
          keptFetchedFiles: [],
          error: turnAError,
        };
      }

      let turnAValidation = await validateSearchDiscoveryProposal(turnAStagingDir);
      const withinTurnADeadline = options.deadlineMs === undefined || Date.now() < options.deadlineMs;
      if (
        !turnACutShort &&
        turnAValidation.itemErrors.length > 0 &&
        !tracked.stopped &&
        !runAbortController.signal.aborted &&
        withinTurnADeadline
      ) {
        const turn1ValidCandidates = [...turnAValidation.candidates];
        if (await isPersistedWebDisabled()) {
          return makeStoppedOutcome();
        }
        report.progress = `Repairing ${turnAValidation.itemErrors.length} search discovery error(s)`;
        this.emit("changed", projectId);
        const repairLogFile = path.join(turnAStagingDir, `run-repair-${randomBytes(4).toString("hex")}.log`);
        await initVerifiedRunLogFile(turnAStagingDir, repairLogFile);
        if (tracked.stopped || runAbortController.signal.aborted || (await isPersistedWebDisabled())) {
          return makeStoppedOutcome();
        }
        const repairInstruction = buildSearchDiscoveryRepairPrompt(
          turnAStagingRelDir,
          turnAValidation.itemErrors,
          turn1ValidCandidates.map((c) => c.id),
          turnAInstruction,
        );
        const repairRequest: RunRequest = {
          boardFolder: turnAWorkDir,
          instruction: repairInstruction,
          model: choice.model,
          ...(choice.effort !== undefined ? { effort: choice.effort } : {}),
          runLogFile: repairLogFile,
          packageCacheFolder: this.packageCacheFolder,
          pythonsFolder: this.pythonsFolder,
          uvPath: this.uvPath,
          ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
          extraWritableFolders: [turnAStagingDir],
          denyReadFolders: turnADenyReadFolders,
          webAccess: true,
          disableHotSpare: true,
        };
        const repairRun = program.startRun(repairRequest, (message: string) => {
          const cleaned = cleanWorkerProgress(message, report.kind);
          if (cleaned.length === 0) return;
          report.progress = cleaned;
          this.emit("changed", projectId);
        });
        currentAgentRun = repairRun;
        tracked.agentRun = repairRun;
        let repairFailed = false;
        try {
          await repairRun.done;
        } catch (err) {
          repairFailed = true;
          if (!tracked.stopped && !runAbortController.signal.aborted) {
            turnAError = err instanceof Error ? err.message : String(err);
          }
        }
        if (tracked.stopped || runAbortController.signal.aborted) {
          return {
            runId,
            kind: "search",
            agentProgram: choice.agentProgram,
            model: choice.model,
            ...(safeClaimId !== undefined ? { claimId: safeClaimId } : {}),
            stopped: true,
            executedCheckCount: 0,
            keptFetchedFiles: [],
          };
        }
        const postRepairValidation = await validateSearchDiscoveryProposal(turnAStagingDir);
        if (!repairFailed && postRepairValidation.candidates.length >= turn1ValidCandidates.length) {
          turnAValidation = postRepairValidation;
        } else {
          turnAValidation = { candidates: turn1ValidCandidates, itemErrors: turnAValidation.itemErrors };
        }
      }

      const candidateRecordsForFilter: RecommendedSourceRecord[] = turnAValidation.candidates.map((cand, idx) => ({
        id: `cand-${idx}`,
        url: cand.url,
        kind: cand.kind,
        title: cand.title,
        reason: cand.reason,
        ...(cand.doi !== undefined ? { doi: cand.doi } : {}),
        discoveredAt: "",
      }));
      const nonLocalCandidateRecs = await filterRecommendationsAgainstLocalSources(
        projectDir,
        existingSources,
        candidateRecordsForFilter,
        this.pdfToolsFolder,
      );
      const nonLocalCandidateIds = new Set(nonLocalCandidateRecs.map((r) => r.id));
      const nonLocalCandidates = turnAValidation.candidates.filter((_, idx) => nonLocalCandidateIds.has(`cand-${idx}`));

      const cappedCandidates = capAndDedupeFetchCandidates(nonLocalCandidates, {
        kind,
        maxPapers: briefMaxPapers,
        maxTables: briefMaxTables,
        maxTotal: options.recommendOnly ? 8 : remainingProjectSlots,
      });

      const resolveRecommendationTarget = (
        cand: FetchCandidate | undefined,
      ): { targetClaimId?: string; forLabel: string } => {
        const candidateClaimId =
          safeClaimId ??
          (cand?.forClaimId !== undefined && claimsById.has(cand.forClaimId) ? cand.forClaimId : undefined);
        const claimEval = candidateClaimId !== undefined ? claimsById.get(candidateClaimId) : undefined;
        let rawLabel = "";
        if (claimEval !== undefined) {
          const needs = claimEval.claim.needsData?.trim();
          rawLabel =
            needs && needs.length > 0
              ? needs
              : claimEval.primaryStatus === "untested"
                ? claimEval.claim.text
                : claimEval.renderedText;
        } else if (options.query !== undefined && options.query.trim().length > 0) {
          rawLabel = options.query.trim();
        }
        const forLabel = formatRecommendationForLabel(rawLabel) || "Research question";
        return {
          ...(candidateClaimId !== undefined ? { targetClaimId: candidateClaimId } : {}),
          forLabel,
        };
      };

      const existingUrls = new Set<string>(
        (project.fetchedSources ?? []).flatMap((f) => [
          normalizeSourceUrl(f.requestedUrl) ?? f.requestedUrl,
          normalizeSourceUrl(f.finalUrl) ?? f.finalUrl,
        ]),
      );

      if (tracked.stopped || runAbortController.signal.aborted || (await isPersistedWebDisabled())) {
        return makeStoppedOutcome();
      }

      // Recommend-only mode: persist online discoveries as Online recommendations without downloading.
      if (options.recommendOnly === true) {
        const freshRecs = cappedCandidates
          .filter((cand) => {
            const norm = normalizeSourceUrl(cand.url) ?? cand.url;
            return !existingUrls.has(norm);
          })
          .map((cand) => {
            const target = resolveRecommendationTarget(cand);
            return {
              url: cand.url,
              kind: cand.kind,
              title: cand.title,
              reason: cand.reason,
              ...(cand.doi !== undefined ? { doi: cand.doi } : {}),
              ...(target.targetClaimId !== undefined ? { targetClaimId: target.targetClaimId } : {}),
              forLabel: target.forLabel,
              directFetchable: isLikelyDirectFetchableUrl(cand.url, cand.kind),
            };
          });
        if (freshRecs.length > 0) {
          await upsertRecommendedSources(projectDir, freshRecs);
        }
        await recordSearchAttempt(projectDir, {
          query: persistedAttemptQuery,
          ...(safeClaimId !== undefined ? { targetClaimId: safeClaimId } : {}),
          kind,
          foundCount: freshRecs.length,
          keptCount: 0,
          note:
            freshRecs.length > 0
              ? `Recommended ${freshRecs.length} online source(s) for scientist review`
              : "No new online papers or datasets found",
          sanitizedVersion: SEARCH_ATTEMPT_SANITIZED_VERSION,
        });
        this.emit("changed", projectId);
        const searchSummary: V2SearchRunSummary = {
          query: persistedAttemptQuery,
          ...(safeClaimId !== undefined ? { targetClaimId: safeClaimId } : {}),
          kind,
          attemptedCount: freshRecs.length,
          downloadedCount: 0,
          bytesDownloaded: 0,
          keptFetchedFiles: [],
          discardedFetchedFiles: [],
          unsupportedLinks: [],
          failedDownloads: [],
        };
        return {
          runId,
          kind: "search",
          agentProgram: choice.agentProgram,
          model: choice.model,
          ...(safeClaimId !== undefined ? { claimId: safeClaimId } : {}),
          stopped: false,
          executedCheckCount: 0,
          keptFetchedFiles: [],
          searchSummary,
        };
      }

      // --- Backend Download & Validation (staged outside projectDir/sources/) ---
      if (cappedCandidates.length > 0 && (await isPersistedWebDisabled())) {
        return makeStoppedOutcome();
      }
      const downloadStagingDir = await makeScratchDir("deep-dive-v2-downloads-");
      const existingSourceHashes = new Set<string>(
        existingSources.map((s) => s.sha256).filter((h): h is string => typeof h === "string" && h.length > 0),
      );
      const usedFetchedBaseNames = new Set<string>(
        existingSources
          .filter((s) => isFetchedSourcePath(s.name))
          .map((s) => path.posix.basename(s.name).toLowerCase()),
      );

      const effectiveBudget: FetchSessionBudget = sessionBudget ?? {
        remainingBytes: maxSessionBytes,
        downloadedPapers: 0,
        downloadedTables: 0,
        maxPapers: effectiveMaxPapers,
        maxTables: effectiveMaxTables,
      };
      let runRemainingBytes = maxSessionBytes;
      let totalBytesDownloaded = 0;
      const stagedDownloads: Array<{
        stagedPath: string;
        relPath: string;
        record: FetchedSourceRecord;
      }> = [];
      const unsupportedLinks: V2SearchRunSummary["unsupportedLinks"] = [];
      const failedDownloads: V2SearchRunSummary["failedDownloads"] = [];

      if (cappedCandidates.length > 0) {
        report.progress = `Downloading ${cappedCandidates.length} candidate source(s)`;
        this.emit("changed", projectId);
      }

      for (const candidate of cappedCandidates) {
        if (tracked.stopped || runAbortController.signal.aborted || (await isPersistedWebDisabled())) {
          return makeStoppedOutcome();
        }
        if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
          break;
        }
        if (effectiveBudget.remainingBytes <= 0 || runRemainingBytes <= 0) {
          failedDownloads.push({
            url: candidate.url,
            title: candidate.title,
            reason: "Session download byte budget exhausted",
          });
          break;
        }
        if (candidate.kind === "paper" && effectiveBudget.downloadedPapers >= effectiveBudget.maxPapers) {
          continue;
        }
        if (candidate.kind === "table" && effectiveBudget.downloadedTables >= effectiveBudget.maxTables) {
          continue;
        }
        const effectiveRemainingBytes = Math.min(runRemainingBytes, effectiveBudget.remainingBytes);

        const dlResult = await downloadAndStageFetchedSource(candidate, {
          stagingDir: downloadStagingDir,
          existingSourceHashes,
          existingUrls,
          searchState,
          remainingSessionBytes: effectiveRemainingBytes,
          sessionBudget: effectiveBudget,
          ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
          signal: runAbortController.signal,
          agentProgram: choice.agentProgram,
          model: choice.model,
          ...(options.allowPrivateAddresses !== undefined ? { allowPrivateAddresses: options.allowPrivateAddresses } : {}),
          ...(options.lookupHost !== undefined ? { lookupHost: options.lookupHost } : {}),
          ...(options.downloadPaperFn !== undefined ? { downloadPaperFn: options.downloadPaperFn } : {}),
          ...(options.downloadTableFn !== undefined ? { downloadTableFn: options.downloadTableFn } : {}),
        });

        const dlBytes = dlResult.bytesDownloaded ?? 0;
        totalBytesDownloaded += dlBytes;
        runRemainingBytes = Math.max(0, runRemainingBytes - dlBytes);

        if (dlResult.ok) {
          existingSourceHashes.add(dlResult.record.sha256);
          existingUrls.add(dlResult.record.requestedUrl);
          existingUrls.add(dlResult.record.finalUrl);
          const uniqueRelPath = allocateUniqueFetchedRelPath(dlResult.relPathCandidate, usedFetchedBaseNames);
          const adjustedRecord: FetchedSourceRecord = {
            ...dlResult.record,
            relPath: uniqueRelPath,
          };
          stagedDownloads.push({
            stagedPath: dlResult.stagedPath,
            relPath: uniqueRelPath,
            record: adjustedRecord,
          });
        } else if (dlResult.unsupportedFormat !== undefined) {
          unsupportedLinks.push({
            url: dlResult.finalUrl ?? candidate.url,
            title: candidate.title,
            format: dlResult.unsupportedFormat,
            reason: dlResult.reason,
          });
        } else {
          failedDownloads.push({
            url: dlResult.finalUrl ?? candidate.url,
            title: candidate.title,
            reason: dlResult.reason,
          });
        }
      }

      // Surface any paywalled papers or non-CSV repositories as Online recommendations so they aren't lost.
      if (unsupportedLinks.length > 0) {
        const unfetchableRecs = unsupportedLinks.map((u) => {
          const orig = cappedCandidates.find((c) => c.url === u.url || c.title === u.title);
          const target = resolveRecommendationTarget(orig);
          return {
            url: u.url,
            kind: orig?.kind ?? ("paper" as const),
            title: u.title || orig?.title || u.url,
            reason: orig?.reason || u.reason,
            ...(orig?.doi !== undefined ? { doi: orig.doi } : {}),
            ...(target.targetClaimId !== undefined ? { targetClaimId: target.targetClaimId } : {}),
            forLabel: target.forLabel,
            directFetchable: false,
            fetchNote: u.reason,
          };
        });
        await upsertRecommendedSources(projectDir, unfetchableRecs).catch(() => {});
      }

      // If zero files downloaded cleanly, finish gracefully (not an error) and log attempt.
      if (stagedDownloads.length === 0) {
        const noteParts: string[] = [];
        if (cappedCandidates.length === 0) {
          noteParts.push("No downloadable open-access sources found");
        } else {
          noteParts.push(`${cappedCandidates.length} candidate(s) attempted, 0 downloaded`);
        }
        if (unsupportedLinks.length > 0) {
          noteParts.push(
            `Unsupported format(s): ${unsupportedLinks.map((u) => `${u.format ?? "unknown"} (${u.url})`).join(", ")}`,
          );
        }
        await recordSearchAttempt(projectDir, {
          query: persistedAttemptQuery,
          ...(safeClaimId !== undefined ? { targetClaimId: safeClaimId } : {}),
          kind,
          foundCount: cappedCandidates.length,
          keptCount: 0,
          note: noteParts.join("; "),
          sanitizedVersion: SEARCH_ATTEMPT_SANITIZED_VERSION,
        });
        const searchSummary: V2SearchRunSummary = {
          query: persistedAttemptQuery,
          ...(safeClaimId !== undefined ? { targetClaimId: safeClaimId } : {}),
          kind,
          attemptedCount: cappedCandidates.length,
          downloadedCount: 0,
          bytesDownloaded: totalBytesDownloaded,
          keptFetchedFiles: [],
          discardedFetchedFiles: [],
          unsupportedLinks,
          failedDownloads,
        };
        return {
          runId,
          kind: "search",
          agentProgram: choice.agentProgram,
          model: choice.model,
          ...(safeClaimId !== undefined ? { claimId: safeClaimId } : {}),
          stopped: false,
          executedCheckCount: 0,
          keptFetchedFiles: [],
          searchSummary,
        };
      }

      // --- Turn B: Local Analysis (webAccess: false, staged files mounted at sources/fetched/) ---
      const turnBWorkDir = await makeScratchDir("deep-dive-v2-search-b-");
      const turnBStagingRelDir = `${WORK_RUNS_REL_DIR}/${runId}-analysis`;
      const turnBStagingDir = path.join(turnBWorkDir, WORK_RUNS_REL_DIR, `${runId}-analysis`);
      await populateDisposableWorkspace(projectDir, turnBWorkDir);
      await mkdir(path.join(turnBStagingDir, SCRIPTS_SUBDIR), { recursive: true });

      const stagedFetchedMap = new Map<string, StagedFetchedSourceEntry>();
      for (const item of stagedDownloads) {
        const destInWork = path.join(turnBWorkDir, SOURCES_DIR, ...item.relPath.split("/"));
        await mkdir(path.dirname(destInWork), { recursive: true });
        await copyFile(item.stagedPath, destInWork);
        stagedFetchedMap.set(item.relPath, {
          stagedPath: item.stagedPath,
          record: item.record,
        });
      }

      const turnBSources = await inspectSourcesQuick(turnBWorkDir, {
        fetchedSources: [...(project.fetchedSources ?? []), ...stagedDownloads.map((item) => item.record)],
      });
      const { profiles: turnBCsvProfiles } = await profileProjectCsvSources(turnBWorkDir, turnBSources);
      const downloadedSourceInfos: SearchDownloadedSourceInfo[] = stagedDownloads.map((item) => ({
        relPath: item.relPath,
        kind: item.record.kind,
        title: item.record.title,
        finalUrl: item.record.finalUrl,
        ...(item.record.doi !== undefined ? { doi: item.record.doi } : {}),
        ...(item.record.forClaimId !== undefined ? { forClaimId: item.record.forClaimId } : {}),
        reason: item.record.reason,
        ...(item.record.extractedAccessions !== undefined ? { extractedAccessions: item.record.extractedAccessions } : {}),
      }));

      const guidance = project.guidance ?? [];
      const rejectedNotes = extractRejectedChangeNotes(project.trackedChanges);
      const hasFetchedTables = stagedDownloads.some((item) => item.record.kind === "table");
      const turnBTaskPrompt = createSearchAnalysisPrompt(
        project,
        evaluated,
        downloadedSourceInfos,
        turnBSources,
        {
          csvProfiles: turnBCsvProfiles,
          guidance,
          rejectedNotes,
          ...(qCtx.activeQuestion !== undefined ? { activeQuestion: qCtx.activeQuestion } : {}),
          ...(qCtx.otherQuestions.length > 0 ? { otherQuestions: qCtx.otherQuestions } : {}),
          ...(qCtx.otherQuestions.length > 0 && qCtx.existingFindings.length > 0
            ? { existingFindings: qCtx.existingFindings }
            : {}),
          ...(qCtx.otherQuestions.length > 0 && qCtx.reusableChecks.length > 0
            ? { reusableChecks: qCtx.reusableChecks }
            : {}),
          ...(options.query !== undefined ? { query: options.query } : {}),
          ...(targetClaimEval !== undefined ? { targetClaim: targetClaimEval } : {}),
        },
      );
      const turnBInstruction = buildStagingProtocolInstructions(turnBStagingRelDir, turnBTaskPrompt, undefined, {
        ...(this.pythonCommand !== undefined ? { pythonPath: this.pythonCommand } : {}),
        requireFigure: hasFetchedTables ? this.requireFigure : false,
      });

      const turnBLogFile = path.join(turnBStagingDir, RUN_LOG_FILE);
      await initVerifiedRunLogFile(turnBStagingDir, turnBLogFile);

      if (tracked.stopped || runAbortController.signal.aborted) {
        return {
          runId,
          kind: "search",
          agentProgram: choice.agentProgram,
          model: choice.model,
          ...(safeClaimId !== undefined ? { claimId: safeClaimId } : {}),
          stopped: true,
          executedCheckCount: 0,
          keptFetchedFiles: [],
        };
      }

      report.progress = `Analyzing ${stagedDownloads.length} downloaded source(s) locally`;
      this.emit("changed", projectId);

      const turnBRequest: RunRequest = {
        boardFolder: turnBWorkDir,
        instruction: turnBInstruction,
        model: choice.model,
        ...(choice.effort !== undefined ? { effort: choice.effort } : {}),
        runLogFile: turnBLogFile,
        packageCacheFolder: this.packageCacheFolder,
        pythonsFolder: this.pythonsFolder,
        uvPath: this.uvPath,
        ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
        extraWritableFolders: [turnBStagingDir],
        webAccess: false,
        disableHotSpare: true,
      };
      const turnBAgentRun = program.startRun(turnBRequest, (message: string) => {
        const cleaned = cleanWorkerProgress(message, report.kind);
        if (cleaned.length === 0) return;
        report.progress = cleaned;
        this.emit("changed", projectId);
      });
      currentAgentRun = turnBAgentRun;
      tracked.agentRun = turnBAgentRun;

      let turnBError: string | undefined;
      let turnBCutShort = false;
      try {
        await turnBAgentRun.done;
      } catch (err) {
        if (err instanceof RunCutShort) {
          turnBCutShort = true;
          turnBError = err.message;
        } else {
          turnBError = err instanceof Error ? err.message : String(err);
        }
      }

      if (tracked.stopped || runAbortController.signal.aborted) {
        return {
          runId,
          kind: "search",
          agentProgram: choice.agentProgram,
          model: choice.model,
          ...(safeClaimId !== undefined ? { claimId: safeClaimId } : {}),
          stopped: true,
          executedCheckCount: 0,
          keptFetchedFiles: [],
        };
      }

      if (turnBError !== undefined && !turnBCutShort) {
        const safeTurnBNote = scrubQuestionForWebSearch(
          `Turn B analysis failed: ${turnBError}`,
          existingSources,
          existingCsvProfiles,
        );
        await recordSearchAttempt(projectDir, {
          query: persistedAttemptQuery,
          ...(safeClaimId !== undefined ? { targetClaimId: safeClaimId } : {}),
          kind,
          foundCount: cappedCandidates.length,
          keptCount: 0,
          note: safeTurnBNote || "Turn B analysis failed",
          sanitizedVersion: SEARCH_ATTEMPT_SANITIZED_VERSION,
        });
        const searchSummary: V2SearchRunSummary = {
          query: persistedAttemptQuery,
          ...(safeClaimId !== undefined ? { targetClaimId: safeClaimId } : {}),
          kind,
          attemptedCount: cappedCandidates.length,
          downloadedCount: stagedDownloads.length,
          bytesDownloaded: totalBytesDownloaded,
          keptFetchedFiles: [],
          discardedFetchedFiles: stagedDownloads.map((d) => d.relPath),
          unsupportedLinks,
          failedDownloads,
        };
        return {
          runId,
          kind: "search",
          agentProgram: choice.agentProgram,
          model: choice.model,
          ...(safeClaimId !== undefined ? { claimId: safeClaimId } : {}),
          stopped: false,
          executedCheckCount: 0,
          keptFetchedFiles: [],
          searchSummary,
          error: turnBError,
        };
      }

      // Construct a backend-owned immutable sources root from canonical project sources +
      // SHA-256-verified staged downloads; NEVER use Turn B's writable workspace for validation,
      // passage verification, or check execution.
      const immutableSourcesRoot = await buildImmutableSourcesRoot(
        projectDir,
        stagedFetchedMap,
        this.scratchRootFolder,
      );
      tempDirsToClean.push(immutableSourcesRoot);

      // Optional Turn B repair turn (webAccess: false) when proposal.json has validation errors.
      if (!turnBCutShort) {
        try {
          const preflight = await preflightValidateProposal(projectDir, turnBStagingDir, {
            ...(options.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
            ...(allowedExistingClaimIds !== undefined ? { allowedExistingClaimIds } : {}),
            sourcesRootDir: immutableSourcesRoot,
            stagedFetchedSources: stagedFetchedMap,
          });
          const turn1ValidCount =
            preflight.validCheckIds.length + preflight.validChangeClaimIds.length + (preflight.hasMetaUpdates ? 1 : 0);
          const withinTurnBDeadline = options.deadlineMs === undefined || Date.now() < options.deadlineMs;
          if (
            preflight.itemErrors.length > 0 &&
            !tracked.stopped &&
            !runAbortController.signal.aborted &&
            withinTurnBDeadline
          ) {
            const turn1Snapshot =
              turn1ValidCount > 0
                ? await snapshotTurn1ValidArtifacts(turnBStagingDir, preflight.validCheckIds)
                : undefined;

            report.progress = `Repairing ${preflight.itemErrors.length} rejected Turn B item(s)`;
            this.emit("changed", projectId);
            const turnBRepairLog = path.join(turnBStagingDir, `run-repair-${randomBytes(4).toString("hex")}.log`);
            await initVerifiedRunLogFile(turnBStagingDir, turnBRepairLog);

            if (
              tracked.stopped ||
              runAbortController.signal.aborted ||
              (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs)
            ) {
              if (tracked.stopped || runAbortController.signal.aborted) {
                return {
                  runId,
                  kind: "search",
                  agentProgram: choice.agentProgram,
                  model: choice.model,
                  ...(safeClaimId !== undefined ? { claimId: safeClaimId } : {}),
                  stopped: true,
                  executedCheckCount: 0,
                  keptFetchedFiles: [],
                };
              }
            } else {
              const repairInstruction = buildRepairPrompt(
                turnBStagingRelDir,
                preflight.itemErrors,
                preflight.validCheckIds,
                preflight.validChangeClaimIds,
                turnBInstruction,
              );
              const repairRun = program.startRun(
                {
                  boardFolder: turnBWorkDir,
                  instruction: repairInstruction,
                  model: choice.model,
                  ...(choice.effort !== undefined ? { effort: choice.effort } : {}),
                  runLogFile: turnBRepairLog,
                  packageCacheFolder: this.packageCacheFolder,
                  pythonsFolder: this.pythonsFolder,
                  uvPath: this.uvPath,
                  ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
                  extraWritableFolders: [turnBStagingDir],
                  webAccess: false,
                  disableHotSpare: true,
                },
                (message: string) => {
                  const cleaned = cleanWorkerProgress(message, report.kind);
                  if (cleaned.length === 0) return;
                  report.progress = cleaned;
                  this.emit("changed", projectId);
                },
              );
              currentAgentRun = repairRun;
              tracked.agentRun = repairRun;
              let repairFailed = false;
              try {
                await repairRun.done;
              } catch (err) {
                repairFailed = true;
                if (err instanceof RunCutShort) {
                  turnBCutShort = true;
                  turnBError = err.message;
                } else if (!tracked.stopped && !runAbortController.signal.aborted) {
                  turnBError = err instanceof Error ? err.message : String(err);
                }
              }
              if (tracked.stopped || runAbortController.signal.aborted) {
                return {
                  runId,
                  kind: "search",
                  agentProgram: choice.agentProgram,
                  model: choice.model,
                  ...(safeClaimId !== undefined ? { claimId: safeClaimId } : {}),
                  stopped: true,
                  executedCheckCount: 0,
                  keptFetchedFiles: [],
                };
              }
              if (turn1ValidCount > 0 && turn1Snapshot !== undefined) {
                const postRepair = await preflightValidateProposal(projectDir, turnBStagingDir, {
                  ...(options.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
                  ...(allowedExistingClaimIds !== undefined ? { allowedExistingClaimIds } : {}),
                  sourcesRootDir: immutableSourcesRoot,
                  stagedFetchedSources: stagedFetchedMap,
                }).catch(() => undefined);
                const postValidCount =
                  postRepair === undefined
                    ? 0
                    : postRepair.validCheckIds.length +
                      postRepair.validChangeClaimIds.length +
                      (postRepair.hasMetaUpdates ? 1 : 0);
                if (repairFailed || postValidCount < turn1ValidCount) {
                  await restoreTurn1Snapshot(turnBStagingDir, turn1Snapshot);
                }
              }
            }
          }
        } catch (err) {
          if (!tracked.stopped && !runAbortController.signal.aborted) {
            turnBError = err instanceof Error ? err.message : String(err);
          }
        }
      }

      // Ingest Turn B proposal against immutable backend staged sources (never turnBWorkDir)
      // with keep-only-if-used promotion into projectDir/sources/fetched/.
      try {
        report.progress = "Verifying checks and promoting used sources";
        this.emit("changed", projectId);
        const ingestion = await ingestAgentProposal(projectDir, runId, author, {
          stagingDir: turnBStagingDir,
          stagedFetchedSources: stagedFetchedMap,
          pythonsFolder: this.pythonsFolder,
          uvPath: this.uvPath,
          sandboxMode: this.sandboxMode,
          requireFigure: hasFetchedTables ? this.requireFigure : false,
          ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
          ...(this.pythonCommand !== undefined ? { pythonCommand: this.pythonCommand } : {}),
          ...(this.resolvePythonEnv !== undefined ? { resolvePythonEnv: this.resolvePythonEnv } : {}),
          signal: runAbortController.signal,
          expectedQuestion: questionAtLaunch,
          questionId: activeQuestionId,
          ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
          ...(options.authorizedClaimIds !== undefined ? { authorizedClaimIds: options.authorizedClaimIds } : {}),
          ...(allowedExistingClaimIds !== undefined ? { allowedExistingClaimIds } : {}),
          ...(options.maxCheckExecutions !== undefined ? { maxCheckExecutions: options.maxCheckExecutions } : {}),
        });

        const keptFetchedFiles = ingestion.keptFetchedFiles ?? [];
        const keptSet = new Set(keptFetchedFiles);
        const discardedFetchedFiles = stagedDownloads.map((d) => d.relPath).filter((p) => !keptSet.has(p));
        const searchSummary: V2SearchRunSummary = {
          query: persistedAttemptQuery,
          ...(safeClaimId !== undefined ? { targetClaimId: safeClaimId } : {}),
          kind,
          attemptedCount: cappedCandidates.length,
          downloadedCount: stagedDownloads.length,
          bytesDownloaded: totalBytesDownloaded,
          keptFetchedFiles,
          discardedFetchedFiles,
          unsupportedLinks,
          failedDownloads,
        };
        await recordSearchAttempt(projectDir, {
          query: persistedAttemptQuery,
          ...(safeClaimId !== undefined ? { targetClaimId: safeClaimId } : {}),
          kind,
          foundCount: cappedCandidates.length,
          keptCount: keptFetchedFiles.length,
          ...(unsupportedLinks.length > 0
            ? { note: `Unsupported format(s): ${unsupportedLinks.map((u) => u.format ?? "unknown").join(", ")}` }
            : {}),
          sanitizedVersion: SEARCH_ATTEMPT_SANITIZED_VERSION,
        });

        return {
          runId,
          kind: "search",
          agentProgram: choice.agentProgram,
          model: choice.model,
          ...(safeClaimId !== undefined ? { claimId: safeClaimId } : {}),
          stopped: false,
          ingestion,
          executedCheckCount: ingestion.executedCheckCount,
          keptFetchedFiles,
          searchSummary,
          ...(turnBError !== undefined ? { error: turnBError } : {}),
        };
      } catch (err) {
        if (err instanceof CheckAbortedError || tracked.stopped || runAbortController.signal.aborted) {
          return {
            runId,
            kind: "search",
            agentProgram: choice.agentProgram,
            model: choice.model,
            ...(safeClaimId !== undefined ? { claimId: safeClaimId } : {}),
            stopped: true,
            executedCheckCount: err instanceof CheckAbortedError ? (err.executedCheckCount ?? 0) : 0,
            keptFetchedFiles: [],
          };
        }
        const errMsg = err instanceof Error ? err.message : String(err);
        const safeErrNote = scrubQuestionForWebSearch(errMsg, existingSources, existingCsvProfiles);
        await recordSearchAttempt(projectDir, {
          query: persistedAttemptQuery,
          ...(safeClaimId !== undefined ? { targetClaimId: safeClaimId } : {}),
          kind,
          foundCount: cappedCandidates.length,
          keptCount: 0,
          note: safeErrNote || "Search proposal ingestion failed",
          sanitizedVersion: SEARCH_ATTEMPT_SANITIZED_VERSION,
        });
        const searchSummary: V2SearchRunSummary = {
          query: persistedAttemptQuery,
          ...(safeClaimId !== undefined ? { targetClaimId: safeClaimId } : {}),
          kind,
          attemptedCount: cappedCandidates.length,
          downloadedCount: stagedDownloads.length,
          bytesDownloaded: totalBytesDownloaded,
          keptFetchedFiles: [],
          discardedFetchedFiles: stagedDownloads.map((d) => d.relPath),
          unsupportedLinks,
          failedDownloads,
        };
        return {
          runId,
          kind: "search",
          agentProgram: choice.agentProgram,
          model: choice.model,
          ...(safeClaimId !== undefined ? { claimId: safeClaimId } : {}),
          stopped: false,
          executedCheckCount: 0,
          keptFetchedFiles: [],
          searchSummary,
          error: errMsg,
        };
      }
    })().finally(async () => {
      if (options.signal) {
        options.signal.removeEventListener("abort", onExternalAbort);
      }
      for (const dir of tempDirsToClean) {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
      const projectRuns = this.activeRuns.get(projectId);
      if (projectRuns?.has(runId)) {
        projectRuns.delete(runId);
        if (projectRuns.size === 0) {
          this.activeRuns.delete(projectId);
        }
        this.emit("changed", projectId);
      }
    });

    donePromise = done;
    tracked.done = done;

    let projectMap = this.activeRuns.get(projectId);
    if (!projectMap) {
      projectMap = new Map();
      this.activeRuns.set(projectId, projectMap);
    }
    projectMap.set(runId, tracked);
    this.emit("changed", projectId);

    return {
      runId,
      report: { ...report },
      done,
      stop,
    };
  }

  /**
   * Downloads and promotes a single Online recommendation into `sources/fetched/` + `project.fetchedSources[]`.
   * If the URL is paywalled or not directly downloadable (e.g. repository webpage / zip archive),
   * marks the recommendation `directFetchable: false` with a plain note so the UI shows `Open link`.
   */
  async addRecommendedSourceToProject(
    projectId: string,
    projectDir: string,
    recommendationId: string,
    options: {
      choice?: AgentProgramChoice;
      signal?: AbortSignal;
      allowPrivateAddresses?: boolean;
      lookupHost?: (hostname: string) => Promise<{ address: string }[]>;
      downloadPaperFn?: DownloadAndStageOptions["downloadPaperFn"];
      downloadTableFn?: DownloadAndStageOptions["downloadTableFn"];
    } = {},
  ): Promise<{ ok: true; relPath: string; record: FetchedSourceRecord } | { ok: false; reason: string }> {
    const webDisabledReason =
      "Web search is turned off for this project. Turn Web search on to download online recommendations.";
    const searchState = await readSearchState(projectDir);
    if (options.signal?.aborted || searchState.allowWebSearch !== true) {
      return { ok: false, reason: webDisabledReason };
    }
    const rec = searchState.recommendedSources.find((r) => r.id === recommendationId);
    if (!rec) {
      return { ok: false, reason: `Recommendation "${recommendationId}" not found.` };
    }
    const project = await readProject(projectDir);
    const existingSources = await inspectSourcesQuick(projectDir, { fetchedSources: project.fetchedSources ?? [] });
    const existingSourceHashes = new Set<string>(
      existingSources.map((s) => s.sha256).filter((h): h is string => typeof h === "string" && h.length > 0),
    );
    const existingUrls = new Set<string>(
      (project.fetchedSources ?? []).flatMap((f) => [
        normalizeSourceUrl(f.requestedUrl) ?? f.requestedUrl,
        normalizeSourceUrl(f.finalUrl) ?? f.finalUrl,
      ]),
    );
    const usedFetchedBaseNames = new Set<string>(
      existingSources
        .filter((s) => isFetchedSourcePath(s.name))
        .map((s) => path.posix.basename(s.name).toLowerCase()),
    );
    const { choice } = this.resolveProgramChoice(options.choice);

    const scratchParent = this.scratchRootFolder ?? (await ensureV2CheckRunsRoot());
    if (this.scratchRootFolder !== undefined) {
      await mkdir(scratchParent, { recursive: true });
    }
    const stagingDir = await realpath(await mkdtemp(path.join(scratchParent, "deep-dive-v2-rec-dl-")));
    try {
      const latestSearchStateBeforeDl = await readSearchState(projectDir);
      if (options.signal?.aborted || latestSearchStateBeforeDl.allowWebSearch !== true) {
        return { ok: false, reason: webDisabledReason };
      }
      const candidate: FetchCandidate = {
        id: rec.id,
        url: rec.url,
        kind: rec.kind,
        title: rec.title,
        reason: rec.reason,
        ...(rec.doi !== undefined ? { doi: rec.doi } : {}),
      };
      let dlResult: Awaited<ReturnType<typeof downloadAndStageFetchedSource>>;
      try {
        dlResult = await downloadAndStageFetchedSource(candidate, {
          stagingDir,
          existingSourceHashes,
          existingUrls,
          searchState: latestSearchStateBeforeDl,
          remainingSessionBytes: MAX_FETCH_SESSION_BYTES,
          ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
          agentProgram: choice.agentProgram,
          model: choice.model,
          ...(options.allowPrivateAddresses !== undefined ? { allowPrivateAddresses: options.allowPrivateAddresses } : {}),
          ...(options.lookupHost !== undefined ? { lookupHost: options.lookupHost } : {}),
          ...(options.downloadPaperFn !== undefined ? { downloadPaperFn: options.downloadPaperFn } : {}),
          ...(options.downloadTableFn !== undefined ? { downloadTableFn: options.downloadTableFn } : {}),
        });
      } catch (err) {
        if (options.signal?.aborted || (await readSearchState(projectDir)).allowWebSearch !== true) {
          return { ok: false, reason: webDisabledReason };
        }
        throw err;
      }

      if (options.signal?.aborted || (await readSearchState(projectDir)).allowWebSearch !== true) {
        return { ok: false, reason: webDisabledReason };
      }

      if (!dlResult.ok) {
        await markRecommendedSourceUnfetchable(projectDir, recommendationId, dlResult.reason);
        this.emit("changed", projectId);
        return { ok: false, reason: dlResult.reason };
      }

      const uniqueRelPath = allocateUniqueFetchedRelPath(dlResult.relPathCandidate, usedFetchedBaseNames);
      const record: FetchedSourceRecord = {
        ...dlResult.record,
        relPath: uniqueRelPath,
      };
      let finalRecord: FetchedSourceRecord = record;
      let abortedBeforePromote = false;
      await withProjectLock(projectDir, async () => {
        if (options.signal?.aborted || (await readSearchState(projectDir)).allowWebSearch !== true) {
          abortedBeforePromote = true;
          return;
        }
        const latest = await readProject(projectDir);
        finalRecord = await promoteFetchedSourceToProject(
          projectDir,
          dlResult.stagedPath,
          record,
        );
        const updatedProject: DraftProject = {
          ...latest,
          fetchedSources: [...(latest.fetchedSources ?? []), finalRecord],
          updatedAt: new Date().toISOString(),
        };
        await writeProject(projectDir, updatedProject);
      });
      if (abortedBeforePromote) {
        return { ok: false, reason: webDisabledReason };
      }
      await removeRecommendedSource(projectDir, recommendationId);
      this.emit("changed", projectId);
      return { ok: true, relPath: finalRecord.relPath, record: finalRecord };
    } finally {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async runDeterministicBreakIt(
    projectDir: string,
    claimId: string,
    request: V2BreakItRequest,
    options: DeterministicBreakItOptions = {},
  ): Promise<DeterministicBreakItResult> {
    return runDeterministicBreakIt(projectDir, claimId, request, {
      pythonsFolder: this.pythonsFolder,
      uvPath: this.uvPath,
      sandboxMode: this.sandboxMode,
      ...(this.pythonCommand !== undefined ? { pythonCommand: this.pythonCommand } : {}),
      ...(this.resolvePythonEnv !== undefined ? { resolvePythonEnv: this.resolvePythonEnv } : {}),
      ...options,
    });
  }

  async inspectSourcesQuick(
    projectDir: string,
    options?: { fetchedSources?: readonly FetchedSourceRecord[] },
  ): Promise<V2SourceInfo[]> {
    return inspectSourcesQuick(projectDir, options);
  }

  listActiveRuns(projectId?: string): V2ActiveRunReport[] {
    if (projectId !== undefined) {
      const runs = this.activeRuns.get(projectId);
      if (!runs) return [];
      return Array.from(runs.values()).map((r) => cloneActiveRunReport(r.report));
    }
    const all: V2ActiveRunReport[] = [];
    for (const runs of this.activeRuns.values()) {
      for (const run of runs.values()) {
        all.push(cloneActiveRunReport(run.report));
      }
    }
    return all;
  }

  async stopRun(projectId: string, runId: string): Promise<void> {
    const run = this.activeRuns.get(projectId)?.get(runId);
    if (!run) return;
    await run.stop();
  }

  async stopProjectRuns(projectId: string): Promise<void> {
    const runs = this.activeRuns.get(projectId);
    if (!runs || runs.size === 0) return;
    await Promise.allSettled(Array.from(runs.values()).map((r) => r.stop()));
  }

  clearProject(projectId: string): void {
    this.activeRuns.delete(projectId);
  }

  async close(): Promise<void> {
    this.isClosed = true;
    const allStops: Promise<void>[] = [];
    for (const runs of this.activeRuns.values()) {
      for (const run of runs.values()) {
        allStops.push(run.stop());
      }
    }
    if (allStops.length === 0) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(allStops),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, CLOSE_STOP_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.activeRuns.clear();
    }
  }

  /**
   * Executes a single worker turn (or awaits an already-started turn-1 run), deduplicates
   * colliding check/claim IDs with per-worker `ownedIds`, applies optional target-mode
   * normalization, preflights `proposal.json`, and runs at most 1 automatic repair turn
   * in the same workspace when validation errors occur — restoring the turn-1 snapshot
   * atomically if repair fails or loses valid items.
   */
  private async runWorkerWithPreflightRepair(params: {
    projectId: string;
    projectDir: string;
    workDir: string;
    stagingDir: string;
    stagingRelDir: string;
    runLogFile: string;
    instruction: string;
    program: AgentProgram;
    choice: AgentProgramChoice;
    runKind?: V2RunKind;
    webAccess?: boolean;
    initialAgentRun?: AgentRun;
    isStopped: () => boolean;
    signal: AbortSignal;
    deadlineMs?: number;
    liveAgentRuns?: Set<AgentRun>;
    onAgentRunChange?: (run: AgentRun) => void;
    onProgress: (cleanedMessage: string) => void;
    onRepairStart: (itemErrorCount: number) => void;
    preflightOptions: PreflightValidateOptions;
    dedup?: {
      workstreamId: string;
      reservedCheckIds: Set<string>;
      reservedClaimIds: Set<string>;
    };
    prepareProposal?: () => Promise<{ reportedNeedsData?: string }>;
  }): Promise<{
    stopped: boolean;
    fatalTurn1Error?: string;
    softError?: string;
    reportedNeedsData?: string;
  }> {
    let runError: string | undefined;
    let cutShort = false;
    const effectiveWebAccess = params.webAccess ?? false;

    const turn1Run =
      params.initialAgentRun ??
      params.program.startRun(
        {
          boardFolder: params.workDir,
          instruction: params.instruction,
          model: params.choice.model,
          ...(params.choice.effort !== undefined ? { effort: params.choice.effort } : {}),
          runLogFile: params.runLogFile,
          packageCacheFolder: this.packageCacheFolder,
          pythonsFolder: this.pythonsFolder,
          uvPath: this.uvPath,
          ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
          extraWritableFolders: [params.stagingDir],
          webAccess: effectiveWebAccess,
          disableHotSpare: true,
        },
        (message: string) => {
          const cleaned = cleanWorkerProgress(message, params.runKind);
          if (cleaned.length > 0) params.onProgress(cleaned);
        },
      );

    params.liveAgentRuns?.add(turn1Run);
    params.onAgentRunChange?.(turn1Run);
    try {
      await turn1Run.done;
    } catch (err) {
      if (err instanceof RunCutShort) {
        cutShort = true;
        runError = err.message;
      } else {
        runError = err instanceof Error ? err.message : String(err);
      }
    } finally {
      params.liveAgentRuns?.delete(turn1Run);
    }

    if (params.isStopped() || params.signal.aborted) {
      return { stopped: true };
    }
    if (runError !== undefined && !cutShort) {
      return { stopped: false, fatalTurn1Error: runError };
    }

    const ownedIds = { checks: new Set<string>(), claims: new Set<string>() };
    if (params.dedup !== undefined) {
      await deduplicateWorkerStagedProposal(
        params.stagingDir,
        params.dedup.workstreamId,
        params.dedup.reservedCheckIds,
        params.dedup.reservedClaimIds,
        ownedIds,
      );
    }

    const turn1Prep = params.prepareProposal !== undefined ? await params.prepareProposal() : {};
    let reportedNeedsData = turn1Prep.reportedNeedsData;

    if (!cutShort) {
      try {
        const preflight = await preflightValidateProposal(
          params.projectDir,
          params.stagingDir,
          params.preflightOptions,
        );
        const turn1ValidCount =
          preflight.validCheckIds.length + preflight.validChangeClaimIds.length + (preflight.hasMetaUpdates ? 1 : 0);
        const withinDeadline = params.deadlineMs === undefined || Date.now() < params.deadlineMs;
        if (
          preflight.itemErrors.length > 0 &&
          !params.isStopped() &&
          !params.signal.aborted &&
          withinDeadline
        ) {
          const turn1Snapshot = await snapshotTurn1ValidArtifacts(params.stagingDir, preflight.validCheckIds);

          params.onRepairStart(preflight.itemErrors.length);
          const repairLogFile = path.join(
            params.stagingDir,
            `run-repair-${randomBytes(4).toString("hex")}.log`,
          );
          await initVerifiedRunLogFile(params.stagingDir, repairLogFile);

          if (params.isStopped() || params.signal.aborted) {
            return { stopped: true };
          }
          if (params.deadlineMs === undefined || Date.now() < params.deadlineMs) {
            const repairInstruction = buildRepairPrompt(
              params.stagingRelDir,
              preflight.itemErrors,
              preflight.validCheckIds,
              preflight.validChangeClaimIds,
              params.instruction,
            );
            const repairRun = params.program.startRun(
              {
                boardFolder: params.workDir,
                instruction: repairInstruction,
                model: params.choice.model,
                ...(params.choice.effort !== undefined ? { effort: params.choice.effort } : {}),
                runLogFile: repairLogFile,
                packageCacheFolder: this.packageCacheFolder,
                pythonsFolder: this.pythonsFolder,
                uvPath: this.uvPath,
                ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
                extraWritableFolders: [params.stagingDir],
                webAccess: effectiveWebAccess,
                disableHotSpare: true,
              },
              (message: string) => {
                const cleaned = cleanWorkerProgress(message, params.runKind);
                if (cleaned.length > 0) params.onProgress(cleaned);
              },
            );
            params.liveAgentRuns?.add(repairRun);
            params.onAgentRunChange?.(repairRun);
            let repairFailed = false;
            try {
              await repairRun.done;
            } catch (err) {
              repairFailed = true;
              if (err instanceof RunCutShort) {
                cutShort = true;
                runError = err.message;
              } else if (!params.isStopped() && !params.signal.aborted) {
                runError = err instanceof Error ? err.message : String(err);
              }
            } finally {
              params.liveAgentRuns?.delete(repairRun);
            }

            if (params.isStopped() || params.signal.aborted) {
              return { stopped: true };
            }

            let postPrep: { reportedNeedsData?: string } = {};
            let postRepairProcessingFailed = false;
            if (!repairFailed) {
              try {
                if (params.dedup !== undefined) {
                  await deduplicateWorkerStagedProposal(
                    params.stagingDir,
                    params.dedup.workstreamId,
                    params.dedup.reservedCheckIds,
                    params.dedup.reservedClaimIds,
                    ownedIds,
                  );
                }
                if (params.prepareProposal !== undefined) {
                  postPrep = await params.prepareProposal();
                }
              } catch (postErr) {
                postRepairProcessingFailed = true;
                if (!params.isStopped() && !params.signal.aborted) {
                  runError = postErr instanceof Error ? postErr.message : String(postErr);
                }
              }
            }

            let needsRestore = repairFailed || postRepairProcessingFailed;
            if (!needsRestore && turn1ValidCount > 0) {
              const postRepair = await preflightValidateProposal(
                params.projectDir,
                params.stagingDir,
                params.preflightOptions,
              ).catch(() => undefined);
              const postValidCheckIds = new Set(postRepair?.validCheckIds ?? []);
              const postValidChangeClaimIds = new Set(postRepair?.validChangeClaimIds ?? []);
              const postValidCount =
                postRepair === undefined
                  ? 0
                  : postRepair.validCheckIds.length +
                    postRepair.validChangeClaimIds.length +
                    (postRepair.hasMetaUpdates ? 1 : 0);
              const lostValidCheck = preflight.validCheckIds.some((id) => !postValidCheckIds.has(id));
              const lostValidChange = preflight.validChangeClaimIds.some((id) => !postValidChangeClaimIds.has(id));
              const lostMeta = preflight.hasMetaUpdates && postRepair?.hasMetaUpdates !== true;
              if (postValidCount < turn1ValidCount || lostValidCheck || lostValidChange || lostMeta) {
                needsRestore = true;
              }
            }

            if (needsRestore) {
              try {
                await restoreTurn1Snapshot(params.stagingDir, turn1Snapshot);
              } catch (restoreErr) {
                const msg = restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
                return { stopped: false, fatalTurn1Error: `Failed to restore staging snapshot after repair: ${msg}` };
              }
            } else {
              reportedNeedsData = postPrep.reportedNeedsData ?? reportedNeedsData;
            }
          }
        }
      } catch (err) {
        // Never reject or discard turn-1 valid items if repair setup/startRun throws BEFORE repair ran.
        if (!params.isStopped() && !params.signal.aborted) {
          runError = err instanceof Error ? err.message : String(err);
        }
      }
    }

    return {
      stopped: false,
      ...(runError !== undefined ? { softError: runError } : {}),
      ...(reportedNeedsData !== undefined ? { reportedNeedsData } : {}),
    };
  }

  private async launchRun(params: {
    projectId: string;
    projectDir: string;
    kind: V2RunKind;
    label: string;
    claimId?: string;
    program: AgentProgram;
    choice: AgentProgramChoice;
    webAccess?: boolean;
    signal?: AbortSignal;
    deadlineMs?: number;
    authorizedClaimIds?: ReadonlySet<string>;
    allowedExistingClaimIds?: ReadonlySet<string>;
    maxCheckExecutions?: number;
    isBlankQuestionIntake?: boolean;
    allowPublishedValueDataChecks?: boolean;
    expectedQuestion?: string;
    questionId?: string;
    requireFigure?: boolean;
    buildPrompt: (stagingRelDir: string) => string;
  }): Promise<V2LaunchedRun> {
    if (this.isClosed) {
      throw new Error("V2AgentRunner is closed and cannot launch new runs");
    }
    if (params.signal?.aborted) {
      throw new CheckAbortedError("Agent run aborted before launch");
    }
    if (params.deadlineMs !== undefined && Date.now() >= params.deadlineMs) {
      throw new CheckAbortedError("Agent run deadline reached before launch");
    }

    const questionAtLaunch = params.expectedQuestion ?? (await readProject(params.projectDir)).question;
    const runId = generateValidId(params.kind);
    const stagingRelDir = `${WORK_RUNS_REL_DIR}/${runId}`;

    // Create a disposable workspace OUTSIDE projectDir so the agent has zero write access to canonical project files,
    // and inside scratchRootFolder (e.g. appDataFolder/v2-agent-workspaces, outside os.tmpdir()) when configured so
    // Antigravity's temp-folder write deny rule does not reject the staging folder.
    const scratchParent = this.scratchRootFolder ?? (await ensureV2CheckRunsRoot());
    if (this.scratchRootFolder !== undefined) {
      await mkdir(scratchParent, { recursive: true });
    }
    const disposableWorkDir = await realpath(await mkdtemp(path.join(scratchParent, "deep-dive-v2-agent-")));
    const disposableStagingDir = path.join(disposableWorkDir, WORK_RUNS_REL_DIR, runId);
    const runLogFile = path.join(disposableStagingDir, RUN_LOG_FILE);

    let currentAgentRun: AgentRun;
    const runAbortController = new AbortController();

    const startedAt = new Date().toISOString();
    const report: V2ActiveRunReport = {
      id: runId,
      kind: params.kind,
      label: params.label,
      agentProgram: params.choice.agentProgram,
      model: params.choice.model,
      ...(params.claimId !== undefined ? { claimId: params.claimId } : {}),
      ...(params.questionId !== undefined ? { questionId: params.questionId } : {}),
      startedAt,
      progress: "Starting agent run",
    };

    // Never allow webAccess in any workspace holding user sources.
    const effectiveWebAccess = false;
    const initVerifiedLogFile = (logFilePath: string): Promise<void> =>
      initVerifiedRunLogFile(disposableStagingDir, logFilePath);

    let originalInstruction = "";
    try {
      await populateDisposableWorkspace(params.projectDir, disposableWorkDir);
      await mkdir(path.join(disposableStagingDir, SCRIPTS_SUBDIR), { recursive: true });
      await mkdir(this.packageCacheFolder, { recursive: true });
      await mkdir(this.pythonsFolder, { recursive: true });
      await initVerifiedLogFile(runLogFile);

      if (params.signal?.aborted || (params.deadlineMs !== undefined && Date.now() >= params.deadlineMs)) {
        throw new CheckAbortedError("Agent run aborted during workspace setup");
      }

      originalInstruction = params.buildPrompt(stagingRelDir);
      const request: RunRequest = {
        boardFolder: disposableWorkDir,
        instruction: originalInstruction,
        model: params.choice.model,
        ...(params.choice.effort !== undefined ? { effort: params.choice.effort } : {}),
        runLogFile,
        packageCacheFolder: this.packageCacheFolder,
        pythonsFolder: this.pythonsFolder,
        uvPath: this.uvPath,
        ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
        extraWritableFolders: [disposableStagingDir],
        webAccess: effectiveWebAccess,
        disableHotSpare: true,
      };

      currentAgentRun = params.program.startRun(request, (message: string) => {
        const cleaned = cleanWorkerProgress(message, report.kind);
        if (cleaned.length === 0) return;
        report.progress = cleaned;
        this.emit("changed", params.projectId);
      });
    } catch (err) {
      await rm(disposableWorkDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }

    let donePromise: Promise<V2RunOutcome> = Promise.resolve({
      runId,
      kind: params.kind,
      agentProgram: params.choice.agentProgram,
      model: params.choice.model,
      ...(params.claimId !== undefined ? { claimId: params.claimId } : {}),
      stopped: true,
      executedCheckCount: 0,
    });
    const stop = async (): Promise<void> => {
      tracked.stopped = true;
      if (!runAbortController.signal.aborted) {
        runAbortController.abort("run-stopped");
      }
      await currentAgentRun.stop();
      await donePromise.catch(() => {});
    };
    const tracked: TrackedActiveRun = {
      projectId: params.projectId,
      runId,
      report,
      agentRun: currentAgentRun,
      stopped: false,
      done: donePromise,
      stop,
    };

    const onExternalAbort = () => {
      tracked.stopped = true;
      if (!runAbortController.signal.aborted) {
        runAbortController.abort(params.signal?.reason ?? "aborted");
      }
      void currentAgentRun.stop().catch(() => {});
    };
    if (params.signal) {
      if (params.signal.aborted) {
        onExternalAbort();
      } else {
        params.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const author: AuthorStamp = {
      actor: "agent",
      agentProgram: params.choice.agentProgram,
      model: params.choice.model,
    };

    const done: Promise<V2RunOutcome> = (async (): Promise<V2RunOutcome> => {
      const turnResult = await this.runWorkerWithPreflightRepair({
        projectId: params.projectId,
        projectDir: params.projectDir,
        workDir: disposableWorkDir,
        stagingDir: disposableStagingDir,
        stagingRelDir,
        runLogFile,
        instruction: originalInstruction,
        program: params.program,
        choice: params.choice,
        runKind: report.kind,
        webAccess: effectiveWebAccess,
        initialAgentRun: currentAgentRun,
        isStopped: () => tracked.stopped,
        signal: runAbortController.signal,
        ...(params.deadlineMs !== undefined ? { deadlineMs: params.deadlineMs } : {}),
        onAgentRunChange: (nextRun) => {
          currentAgentRun = nextRun;
          tracked.agentRun = nextRun;
        },
        onProgress: (cleaned) => {
          report.progress = cleaned;
          this.emit("changed", params.projectId);
        },
        onRepairStart: (errCount) => {
          report.progress = `Repairing ${errCount} rejected proposal item(s)`;
          this.emit("changed", params.projectId);
        },
        preflightOptions: {
          ...(params.authorizedClaimIds !== undefined ? { authorizedClaimIds: params.authorizedClaimIds } : {}),
          ...(params.allowedExistingClaimIds !== undefined
            ? { allowedExistingClaimIds: params.allowedExistingClaimIds }
            : {}),
          ...(params.isBlankQuestionIntake !== undefined
            ? { isBlankQuestionIntake: params.isBlankQuestionIntake }
            : {}),
          ...(params.allowPublishedValueDataChecks !== undefined
            ? { allowPublishedValueDataChecks: params.allowPublishedValueDataChecks }
            : {}),
        },
      });

      if (turnResult.stopped) {
        return {
          runId,
          kind: params.kind,
          agentProgram: params.choice.agentProgram,
          model: params.choice.model,
          ...(params.claimId !== undefined ? { claimId: params.claimId } : {}),
          stopped: true,
          executedCheckCount: 0,
        };
      }

      if (turnResult.fatalTurn1Error !== undefined) {
        return {
          runId,
          kind: params.kind,
          agentProgram: params.choice.agentProgram,
          model: params.choice.model,
          ...(params.claimId !== undefined ? { claimId: params.claimId } : {}),
          stopped: false,
          executedCheckCount: 0,
          error: turnResult.fatalTurn1Error,
        };
      }

      const runError = turnResult.softError;

      try {
        report.progress = "Validating and executing proposed checks";
        this.emit("changed", params.projectId);
        const ingestion = await ingestAgentProposal(params.projectDir, runId, author, {
          stagingDir: disposableStagingDir,
          pythonsFolder: this.pythonsFolder,
          uvPath: this.uvPath,
          sandboxMode: this.sandboxMode,
          requireFigure: params.requireFigure ?? this.requireFigure,
          ...(this.pdfToolsFolder !== undefined ? { pdfToolsFolder: this.pdfToolsFolder } : {}),
          ...(this.pythonCommand !== undefined ? { pythonCommand: this.pythonCommand } : {}),
          ...(this.resolvePythonEnv !== undefined ? { resolvePythonEnv: this.resolvePythonEnv } : {}),
          signal: runAbortController.signal,
          expectedQuestion: questionAtLaunch,
          ...(params.questionId !== undefined ? { questionId: params.questionId } : {}),
          ...(params.deadlineMs !== undefined ? { deadlineMs: params.deadlineMs } : {}),
          ...(params.authorizedClaimIds !== undefined ? { authorizedClaimIds: params.authorizedClaimIds } : {}),
          ...(params.allowedExistingClaimIds !== undefined
            ? { allowedExistingClaimIds: params.allowedExistingClaimIds }
            : {}),
          ...(params.maxCheckExecutions !== undefined ? { maxCheckExecutions: params.maxCheckExecutions } : {}),
          ...(params.allowPublishedValueDataChecks !== undefined
            ? { allowPublishedValueDataChecks: params.allowPublishedValueDataChecks }
            : {}),
        });
        return {
          runId,
          kind: params.kind,
          agentProgram: params.choice.agentProgram,
          model: params.choice.model,
          ...(params.claimId !== undefined ? { claimId: params.claimId } : {}),
          stopped: false,
          ingestion,
          executedCheckCount: ingestion.executedCheckCount,
          ...(runError !== undefined ? { error: runError } : {}),
        };
      } catch (err) {
        if (err instanceof CheckAbortedError || tracked.stopped || runAbortController.signal.aborted) {
          return {
            runId,
            kind: params.kind,
            agentProgram: params.choice.agentProgram,
            model: params.choice.model,
            ...(params.claimId !== undefined ? { claimId: params.claimId } : {}),
            stopped: true,
            executedCheckCount: err instanceof CheckAbortedError ? (err.executedCheckCount ?? 0) : 0,
          };
        }
        return {
          runId,
          kind: params.kind,
          agentProgram: params.choice.agentProgram,
          model: params.choice.model,
          ...(params.claimId !== undefined ? { claimId: params.claimId } : {}),
          stopped: false,
          executedCheckCount: 0,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    })().finally(async () => {
      if (params.signal) {
        params.signal.removeEventListener("abort", onExternalAbort);
      }
      await rm(disposableWorkDir, { recursive: true, force: true }).catch(() => {});
      const projectRuns = this.activeRuns.get(params.projectId);
      if (projectRuns?.has(runId)) {
        projectRuns.delete(runId);
        if (projectRuns.size === 0) {
          this.activeRuns.delete(params.projectId);
        }
        this.emit("changed", params.projectId);
      }
    });

    donePromise = done;
    tracked.done = done;

    let projectMap = this.activeRuns.get(params.projectId);
    if (!projectMap) {
      projectMap = new Map();
      this.activeRuns.set(params.projectId, projectMap);
    }
    projectMap.set(runId, tracked);
    this.emit("changed", params.projectId);

    return {
      runId,
      report: { ...report },
      done,
      stop,
    };
  }
}
