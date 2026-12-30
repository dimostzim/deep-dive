// Canonical types for the Deep Dive v2 Claim-Check engine and Living Results Draft.

export const V2_SCHEMA_VERSION = 1 as const;

export type ActorKind = "scientist" | "agent";

export interface AuthorStamp {
  actor: ActorKind;
  agentProgram?: string;
  model?: string;
}

export type CheckKind = "data" | "passage";

export type CheckOrigin = "local" | "fetched";

export type EvidenceSourceKind = "measured" | "simulation" | "published-values";

export type InputFileKind = "tabular" | "binary-data" | "pdf" | "notes" | "other";

export type CheckDesignEstimand = "mean-difference" | "adjusted" | "equivalence" | "non-parametric";

export type CheckDesignClaimAssertion = "effect" | "no-difference" | "equivalence";

export type CheckDesignLowOperator = "lt" | "le";

export type QuestionAnswerStaleReason = "dismissed" | "source-removed" | "synthesis-failed" | "edited";

/** Scientist-confirmed sampling provenance for one exact source file version (SHA-256). */
export interface SourceSamplingRecord {
  /** Source filename relative to sources/. */
  sourceFile: string;
  /** Exact SHA-256 hash of the confirmed source file version. */
  sourceHash: string;
  /** Plain-language description of the sampled population or cohort. */
  sampledPopulation: string;
  /** Identifier namespace shared across comparable files (e.g. "participant_id", "ukb_eid", "plate"). */
  sampleIdSystem: string;
  /** Confirmed column name containing participant/sample IDs in this file version (for tabular data). */
  sampleIdColumn?: string;
  /** Cohort identifier for this dataset. */
  cohortId: string;
  confirmedBy: "scientist";
  confirmedAt: string;
}

export interface CheckSupersedesMeta {
  claimId: string;
  /** Optional list of all claim IDs on which this check supersedes the older attempt (for shared failed checks). */
  claimIds?: string[];
  /** Optional per-claim role map when a shared failed check had different roles across claims (e.g. primary vs replication). */
  claimRoles?: Record<string, CheckRole>;
  role: CheckRole;
  kind?: string;
}

export type ClaimRelevanceRole = "direct" | "limitation" | "alternative" | "background";

export type ClaimRetiredKind = "contradicted" | "dismissed" | "source-removed";

export interface FetchedSourceRecord {
  relPath: string;
  title: string;
  requestedUrl: string;
  finalUrl: string;
  host: string;
  retrievedAt: string;
  sha256: string;
  sizeBytes: number;
  kind: "paper" | "table";
  doi?: string;
  forClaimId?: string;
  reason: string;
  extractedAccessions?: string[];
  agentProgram?: string;
  model?: string;
}

export interface SearchAttemptRecord {
  id: string;
  query: string;
  targetClaimId?: string;
  kind: "papers" | "data" | "any";
  attemptedAt: string;
  foundCount: number;
  keptCount: number;
  note?: string;
  /** Version tag (>= 2) confirming query/note were permanently scrubbed before persisting. */
  sanitizedVersion?: number;
}

export interface RecommendedSourceRecord {
  id: string;
  url: string;
  kind: "paper" | "table";
  title: string;
  reason: string;
  host?: string;
  doi?: string;
  accession?: string;
  targetClaimId?: string;
  /** Short label explaining which Next test or research question this recommendation addresses. */
  forLabel?: string;
  /** True when backend download can be attempted directly (vs paywalled/repo link). */
  directFetchable?: boolean;
  /** Non-empty note when direct fetch was attempted and rejected (e.g. paywalled / zip archive). */
  fetchNote?: string;
  discoveredAt: string;
}

export type CheckRole = "primary" | "replication" | "control" | "break-it" | "context";

export type CheckVerdict = "supports" | "contradicts" | "fragile" | "inconclusive" | "failed" | "stale";

export type EvidenceDirection = "same" | "opposite";

export type DataUnitKind = "global" | "local";

/**
 * Positive sampling provenance for a check, used to classify whether two checks are
 * identical, overlapping, truly disjoint, or of unknown independence.
 */
export interface DataUnit {
  /** Whether unitIds are globally unique across files (e.g. Sample_ID, Site_ID, accession) or local to one study (e.g. well A1..H12). */
  unitKind?: DataUnitKind;
  /** Column name from which unitIds were extracted (for tabular data checks). */
  unitColumn?: string;
  /** Per-input-file column name from which unitIds were extracted (source filename -> column name). */
  unitColumnByInput?: Record<string, string>;
  /** Study or laboratory namespace required to interpret local unitIds across files. */
  studyId?: string;
  /** Unique experimental unit identifiers observed by this check. */
  unitIds: string[];
  /**
   * Optional SHA-256 hashes of normalized unitIds used in minimized ancestry checks inside
   * export bundles so unbundled source files never leak raw participant/sample IDs.
   */
  unitIdHashes?: string[];
  /** SHA-256 hashes of declared input files directly read by this check. */
  inputHashes: string[];
  /** SHA-256 hashes of upstream datasets from which this check's input or paper was derived. */
  derivedFromHashes: string[];
  /** Normalized study cohort or public accession identifiers (e.g. "lab-1-tr9", "GSE12345"). */
  cohortIds: string[];
  /**
   * Canonical row-content hashes preserving multiplicity via counts (hash -> occurrences)
   * so exact row multisets and partial overlaps are detected deterministically.
   */
  rowFingerprintCounts: Record<string, number>;
  /** True when unique row fingerprints exceeded the cap so omitted rows could overlap another check. */
  rowFingerprintsTruncated?: boolean;
  /** True when the external row-fingerprints.json file was missing or unreadable on disk (cannot assume 0 shared rows). */
  rowFingerprintsMissing?: boolean;
  /** True when one or more rows had a blank/missing value in the confirmed sample ID column (prevents claiming disjointness). */
  hasMissingUnitIds?: boolean;
}

export type DataRelationKind = "identical" | "overlapping" | "disjoint" | "unknown";

export interface DataRelation {
  relation: DataRelationKind;
  reason: string;
  /** Diagnostic containment overlap ratio (intersection / min(|A|, |B|)) when row fingerprints exist. */
  rowOverlapRatio?: number;
  /** Count of shared observational rows when row fingerprints exist. */
  sharedRowCount?: number;
}

export interface KeyedTable {
  keyColumn: string;
  columns: string[];
  rows: Record<string, string | number | boolean | null>[];
}

export interface MetricInterval {
  low: number;
  high: number;
}

export interface MetricPrediction {
  /** Metric key reported in check.result.metrics and check.result.intervals. */
  metric: string;
  /** Inclusive lower bound of the predicted range, or null for -Infinity. */
  low: number | null;
  /** Inclusive upper bound of the predicted range, or null for +Infinity. */
  high: number | null;
}

export type CheckDesignComparison =
  | {
      kind: "two-group";
      condition_column: string;
      group_a: string;
      group_b: string;
      control_label?: string;
    }
  | {
      kind: "threshold";
      threshold_column: string;
      cutoff: number;
      /** Parameter key in params.json controlling the threshold cutoff (defaults to "cutoff"). */
      cutoff_param?: string;
    };

export interface CheckDesign {
  input_csv: string;
  value_column: string;
  comparison: CheckDesignComparison;
  unit_column?: string;
  /** Up to 3 grouping columns (e.g. site, batch, plate) used for leave-one-group-out and subgroup checks. */
  group_columns?: string[];
  estimand?: CheckDesignEstimand;
  claimAssertion?: CheckDesignClaimAssertion;
  visit_column?: string;
  block_column?: string;
  low_operator?: CheckDesignLowOperator;
}

export interface CheckResultPayload {
  verdict: Exclude<CheckVerdict, "stale">;
  summary: string;
  /** Finite numeric or scalar metrics addressable via {{checkId:key}} in claims. */
  metrics: Record<string, number | string | boolean>;
  /** Optional confidence intervals keyed by metric name for mechanical prediction grading. */
  intervals?: Record<string, MetricInterval>;
  /** Optional structured table addressable via {{checkId:table[rowKey].column}}. */
  table?: KeyedTable;
  /** Relative path inside the check's out/ folder to an optional generated figure (.svg or .png). */
  figurePath?: string;
  /** Optional plain-language description of missing measurement when data cannot decide. */
  needsData?: string;
  /** Optional structured details from break-it or statistical tests. */
  details?: Record<string, unknown>;
}

export interface CheckEnvironmentSpec {
  /** Extra PyPI package specs installed on demand via host-side `uv` (no URLs, paths, or CLI flags). */
  pipPackages?: string[];
  /** Extra conda/bioconda package specs installed on demand via host-side `micromamba` (conda-forge + bioconda). */
  condaPackages?: string[];
  /** Optional numeric comparison tolerance for GPU/stochastic checks in export verification (0 < tol <= 0.1). */
  verifyTolerance?: number;
}

export interface CheckRunRecord {
  command: string;
  args: string[];
  pythonVersion: string;
  scriptHash: string;
  paramsHash: string;
  /** Map of source filename (relative to sources/) -> SHA-256 hash verified at execution time. */
  inputHashes: Record<string, string>;
  /** Verified content-based file kind for each declared input at execution time. */
  inputFileKinds?: Record<string, InputFileKind>;
  resultHash: string;
  /** Optional hash of the locked Python environment used to execute this check. */
  envLockHash?: string;
  /** Optional resolved extra package pins (e.g. from pip freeze / micromamba) used during execution. */
  resolvedPackages?: string[];
  /** Optional SHA-256 hash of checks/<id>/resolved-requirements.lock.txt snapshotted at execution time. */
  resolvedLockHash?: string;
  /** Optional SHA-256 hash of checks/<id>/conda-environment.yml snapshotted at execution time. */
  condaEnvHash?: string;
  /** Optional compute device recorded by the check or runtime (e.g. "cpu", "mps", "cuda"). */
  device?: string;
  exitCode: number;
  durationMs: number;
  ranAt: string;
  stdoutTail?: string;
  stderrTail?: string;
}

export interface PassageEvidence {
  /** Source filename relative to sources/. */
  sourceFile: string;
  sourceHash: string;
  page: number;
  figureOrTable?: string;
  quote: string;
  /** Matched surrounding sentence or excerpt context from the cited page (shown alongside partial excerpts). */
  surroundingContext?: string;
  /** Reason why a quotation was marked inconclusive (e.g. ambiguous qualification or conflicting PDF extraction). */
  inconclusiveReason?: string;
  cropPath?: string;
}

export interface Check {
  id: string;
  kind: CheckKind;
  title: string;
  role: CheckRole;
  verdict: CheckVerdict;
  summary: string;
  /** If true on a control check, a contradicting outcome directly triggers D (contradicted) as well as F. */
  refutesClaimOnFailure?: boolean;
  dataUnit: DataUnit;
  /** Source filenames relative to sources/ declared by this check. */
  declaredInputs: string[];
  /** Whether this check operates on user-supplied local files or web-fetched sources. */
  origin?: CheckOrigin;
  /** Distinguishes measured empirical data from simulations or published-value calculations. */
  evidenceSourceKind?: EvidenceSourceKind;
  /** Primary/target check ID that this stress-test or follow-up check audits. */
  targetCheckId?: string;
  /** Run fingerprint (scriptHash + paramsHash + resultHash) of targetCheckId when this check ran. */
  targetCheckRunHash?: string;
  /** Engine-set kind for Deep Dive's built-in deterministic stress-test templates (never set by custom scripts). */
  builtInBreakItKind?: string;
  /** Older failed/stale check ID replaced by this check (recorded on the new check so Undo stays lossless). */
  supersedesCheckId?: string;
  /** Scope metadata verifying which claim/role/kind slot `supersedesCheckId` replaces. */
  supersedesMeta?: CheckSupersedesMeta;
  /** Source files declared by this check that were explicitly removed by the scientist. */
  sourceRemovedFiles?: string[];
  /** Relative path to script.py (data checks only), e.g. "checks/<id>/script.py". */
  scriptPath?: string;
  /** Relative path to params.json (data checks only), e.g. "checks/<id>/params.json". */
  paramsPath?: string;
  /** Relative path to out/ (data checks only), e.g. "checks/<id>/out". */
  outDir?: string;
  /** Optional structured experimental design metadata enabling automated break-it checks. */
  design?: CheckDesign;
  /** Optional extra Python/conda environment requirements and verification tolerance for data checks. */
  environment?: CheckEnvironmentSpec;
  result?: CheckResultPayload;
  passage?: PassageEvidence;
  lastRun?: CheckRunRecord;
  authoredBy: AuthorStamp;
  createdAt: string;
}

export interface ClaimEvidenceLink {
  checkId: string;
  role: CheckRole;
  /** "opposite" flips supports <-> contradicts for a shared check evaluated against competing claims. */
  direction?: EvidenceDirection;
  /** Optional numeric range prediction graded mechanically against check.result.intervals[metric]. */
  predicts?: MetricPrediction;
}

export type PlannedTestRole = "primary" | "control" | "break-it";

export interface PlannedTest {
  id: string;
  text: string;
  role?: PlannedTestRole;
}

export interface Claim {
  id: string;
  /** Claim prose containing optional live value references like {{chk-1:wt_rise_pct:.1f}}. */
  text: string;
  evidence: ClaimEvidenceLink[];
  /** Optional editable list of planned tests under this hypothesis or finding. */
  plannedTests?: PlannedTest[];
  /** Question IDs this claim addresses (absent/empty defaults to Q1 for backward compatibility). */
  questionIds?: string[];
  /** Optional shared identifier grouping rival explanations during early exploration. */
  competingGroupId?: string;
  /** Optional parent claim ID when this claim narrows/refines an earlier claim; support requires disjoint data. */
  refinedFrom?: string;
  /** Preserved parent evidence check IDs when the refinedFrom parent claim is retired, keeping the anti-HARKing guard active. */
  refinedFromCheckIds?: string[];
  /** Optional parent claim ID when this claim proposes a causal explanation for an existing claim. */
  explainsClaimId?: string;
  /** Optional IDs of 0, 1, or multiple related Findings connected to this hypothesis (separate from strict rival explainsClaimId). */
  relatedClaimIds?: string[];
  /** Optional CSV column through which this explanation states the effect arises. */
  mechanismColumn?: string;
  /** Optional plain-language description of missing measurement needed to test this claim. */
  needsData?: string;
  /** Linked check IDs whose check.result.needsData gap was cleared when this claim's needsData was cleared. */
  needsDataClearedCheckIds?: string[];
  /** Per-check snapshot token (`${resultHash}|${trimmedNeedsData}`) recorded when clearing needsData so a rerun raising a new gap surfaces immediately. */
  needsDataClearedSnapshots?: Record<string, string>;
  /** How this claim relates to the project question. */
  relevanceRole?: ClaimRelevanceRole;
  /** Optional plain-language note explaining how this claim relates to the question. */
  relevanceNote?: string;
  /** ISO timestamp when this claim was non-destructively retired. */
  retiredAt?: string;
  /** Plain-language reason recorded when this claim was retired. */
  retiredReason?: string;
  /** Categorizes why this claim was retired (contradicted, dismissed, or source-removed). */
  retiredKind?: ClaimRetiredKind;
  /** When "unreviewed", claim was auto-accepted in Full-Auto mode and awaits scientist confirmation. */
  reviewState?: "unreviewed";
  /** ISO timestamp recorded whenever substantive claim wording changed after linked evidence ran. */
  textEditedAfterEvidenceAt?: string;
  /** Hash of exact claim text + linked check run hashes confirmed by the scientist to match current evidence. */
  wordingConfirmedBasis?: string;
  authoredBy: AuthorStamp;
  createdAt: string;
  updatedAt: string;
}

export type TrackedChangeKind = "add-claim" | "reword-claim" | "retire-claim" | "remove-evidence" | "reclassify-evidence";
export type TrackedChangeStatus = "pending" | "accepted" | "rejected";

export interface TrackedChange {
  id: string;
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
  status: TrackedChangeStatus;
  authoredBy: AuthorStamp;
  createdAt: string;
  resolvedAt?: string;
  /** Optional scientist note explaining why a tracked change was rejected. */
  resolutionNote?: string;
  /** Whether the change was resolved by the scientist directly or by Full-Auto policy. */
  resolvedBy?: "scientist" | "full-auto";
}

export interface ProjectGuidanceItem {
  id: string;
  text: string;
  claimId?: string;
  createdAt: string;
}

export type DirectionQuestionEffect = "sets-question" | "focus";

export interface DirectionOption {
  id: string;
  label: string;
  recommended?: boolean;
}

export interface DirectionQuestion {
  id: string;
  prompt: string;
  effect: DirectionQuestionEffect;
  /** Source filenames or CSV/TSV column names verifying this question is grounded in the actual project files. */
  groundedIn: string[];
  options: DirectionOption[];
}

export interface DirectionAnswer {
  optionId?: string;
  otherText?: string;
}

export type DirectionBriefStatus = "awaiting-user" | "applied" | "skipped";

export interface ProjectDirectionBrief {
  status: DirectionBriefStatus;
  questions: DirectionQuestion[];
  answers?: Record<string, DirectionAnswer>;
  resolvedBy?: "scientist" | "full-auto";
  createdAt: string;
  resolvedAt?: string;
}

export type QuestionSuggestionKind = "refine" | "new-question";

export interface QuestionSuggestion {
  /** Stable identifier used to reject stale Apply/Dismiss clicks with 409. */
  id?: string;
  /** "refine" updates the current question in place; "new-question" opens an additional overarching Question. */
  kind?: QuestionSuggestionKind;
  text: string;
  rationale: string;
  /** Target question ID when kind === "refine" (defaults to Q1). */
  forQuestionId?: string;
  createdAt: string;
}

export interface ProjectQuestion {
  id: string;
  text: string;
  answerSummary?: string;
  /** Hash of linked live Claim IDs + statuses when answerSummary was last written. */
  answerBasis?: string;
  /** Explicit reason why answerSummary is out of date (takes precedence even on missing/legacy answerBasis). */
  answerStaleReason?: QuestionAnswerStaleReason;
  /** Previous wording saved on wording replacement, enabling 1-click revert (cleared on manual edit). */
  previousQuestion?: string;
  createdAt: string;
  updatedAt: string;
}

export interface DraftProject {
  schemaVersion: typeof V2_SCHEMA_VERSION;
  id: string;
  title: string;
  question: string;
  /** Optional list of interconnected research questions sharing this project's evidence base. Q1 mirrors `question` & `answerSummary`. */
  questions?: ProjectQuestion[];
  /** Previous question saved when applying a question refinement suggestion, enabling 1-click revert. */
  previousQuestion?: string;
  /** Optional quiet question refinement or new-question suggestion emitted by synthesis (never auto-applied). */
  questionSuggestion?: QuestionSuggestion;
  /** Normalized question suggestion texts previously dismissed by the scientist. */
  dismissedQuestionSuggestions?: string[];
  scopeNotes: string;
  /** When true (default), replicated status requires at least one passing break-it check and zero failed/stale break-it checks. */
  requireBreakItForReplication: boolean;
  claims: Claim[];
  checks: Record<string, Check>;
  trackedChanges: TrackedChange[];
  /** Optional scientist guidance notes steering agent runs. */
  guidance?: ProjectGuidanceItem[];
  /** Short plain-language overview of dropped sources (especially when question is blank). */
  overviewSummary?: string;
  /** Up to 3 clickable suggested research questions derived from the dropped sources. */
  suggestedQuestions?: string[];
  /** Optional file-grounded direction grill questions and resolution state. */
  directionBrief?: ProjectDirectionBrief;
  /** Short plain-language summary answering the project question. */
  answerSummary?: string;
  /** Provenance records for web-fetched papers and tables stored under sources/fetched/. */
  fetchedSources?: FetchedSourceRecord[];
  /** Scientist-confirmed sampling provenance records keyed by relative source path. */
  sourceSamplingRecords?: Record<string, SourceSamplingRecord>;
  /**
   * Provenance-only snapshots of retired/historical ancestor checks referenced by refinedFromCheckIds,
   * kept separate from active runnable checks during export so anti-HARKing disjointness survives
   * without re-running or resurrecting retired checks.
   */
  ancestryChecks?: Record<string, Check>;
  createdAt: string;
  updatedAt: string;
}

export type ClaimPrimaryStatus = "contradicted" | "stale" | "fragile" | "replicated" | "observed" | "untested";

export interface ClaimPredicates {
  /** At least one valid supporting primary or replication check. */
  S: boolean;
  /** Maximum cardinality of a pairwise-disjoint supporting primary/replication subset. */
  K: number;
  /** At least one valid direct contradiction. */
  D: boolean;
  /** At least one valid break-it fragility finding or failed required control. */
  F: boolean;
  /** Broken live value binding or invalidated (stale/missing/tampered) relevant evidence. */
  T: boolean;
  /** All attached break-it checks succeeded without error (and >= 1 passed if requireBreakItForReplication). */
  R: boolean;
}

export interface ResolvedValueBinding {
  raw: string;
  checkId: string;
  key: string;
  formatted: string;
  numericValue?: number;
}

export interface CheckFreshness {
  checkId: string;
  isStale: boolean;
  isCorrupt?: boolean;
  reasons: string[];
}

export interface EvaluatedClaim {
  claim: Claim;
  renderedText: string;
  bindings: ResolvedValueBinding[];
  brokenValueRefs: string[];
  primaryStatus: ClaimPrimaryStatus;
  predicates: ClaimPredicates;
  controlPassed: boolean | null;
  hasUnknownIndependence: boolean;
  isCompeting: boolean;
  supportingCheckIds: string[];
  /** Maximum cardinality of pairwise-disjoint supporting measured data checks (excluding paper passages). */
  measuredDataK?: number;
  /** Whether support comes from eligible measured data or only reported paper passages. */
  supportMode?: "measured" | "reported";
  contradictingCheckIds: string[];
  /** True when valid linked passage checks include both supporting and contradicting excerpts. */
  hasPassageDisagreement?: boolean;
  /** True when distinct papers disagree and no overriding eligible measured data check settles the claim. */
  hasPapersDisagree?: boolean;
  /** True when substantive claim wording changed after evidence ran without matching scientist confirmation. */
  needsWordingConfirmation?: boolean;
  /** Canonical wording-confirmation basis hash computed from this claim's active non-superseded evidence set. */
  wordingConfirmBasis?: string;
  /** True when claim is Rejected by checks that ran against earlier claim wording. */
  rejectedOnEarlierWording?: boolean;
  /** IDs of linked failed/stale checks superseded by newer valid checks for this claim. */
  supersededCheckIds?: string[];
  /** Explanation when multiple supporting data checks did not earn Replicated (e.g. unconfirmed sampling). */
  replicationBlockedReason?: string;
  /** IDs of valid linked passage checks whose effective verdict supports this claim (including context passages). */
  supportingPassageCheckIds?: string[];
  /** IDs of valid linked passage checks whose effective verdict contradicts this claim (including context passages). */
  contradictingPassageCheckIds?: string[];
  /** True when a valid completed data check linked to this claim returned verdict "inconclusive". */
  hasInconclusiveData?: boolean;
  /** IDs of linked checks that actually executed and did not fail (used to separate Findings from untested Hypotheses). */
  executedCheckIds?: string[];
  /** Supporting check IDs blocked from counting toward S/K because they are not disjoint from refinedFrom parent evidence. */
  refinedSupportBlockedCheckIds?: string[];
  breakItSummaries: string[];
  staleReasons: string[];
  pairwiseRelations: Array<{ a: string; b: string; relation: DataRelation }>;
}

export interface EvaluatedProject {
  project: DraftProject;
  claims: EvaluatedClaim[];
  checkFreshness: Record<string, CheckFreshness>;
  pendingChanges: TrackedChange[];
  evaluatedAt: string;
}

export interface ClaimStatusTransition {
  claimId: string;
  beforeStatus?: ClaimPrimaryStatus;
  afterStatus?: ClaimPrimaryStatus;
  beforeK?: number;
  afterK?: number;
  summary: string;
}

export interface BriefingDiff {
  statusTransitions: ClaimStatusTransition[];
  addedCheckIds: string[];
  newBreakItSummaries: Array<{ checkId: string; summary: string; verdict: CheckVerdict }>;
  newPendingChangeIds: string[];
  elapsedMs?: number;
  stopReason?: string;
}

export interface PersistedBriefing {
  runId?: string;
  mode: "guided" | "full-auto" | "single-run";
  generatedAt: string;
  stopReason?: string;
  oneSentenceAnswer: string;
  whatHeld: Array<{ claimId: string; summary: string; figureCheckId?: string }>;
  whatRuledOut: Array<{ claimId: string; summary: string; reason: string }>;
  whatCannotBeDecided: Array<{ claimId: string; summary: string; needsData?: string }>;
  decisionsForUser: Array<{ changeId: string; kind: TrackedChangeKind; summary: string; reason: string }>;
  runLogSummary: string;
  diff: BriefingDiff;
  undoAvailable?: boolean;
  snapshotId?: string;
}

export interface OnDiskCheckHashes {
  scriptHash?: string;
  paramsHash?: string;
  resultHash?: string;
  /** False when parsed on-disk out/result.json structurally differs from check.result cached in check.json. */
  resultMatchesCached?: boolean;
  /** Source filename -> current SHA-256 on disk (undefined if file missing). */
  sourceHashes: Record<string, string | undefined>;
}
