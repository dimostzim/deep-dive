// Canonical types for the Deep Dive v2 Claim-Check engine and Living Results Draft.

export const V2_SCHEMA_VERSION = 1 as const;

export type ActorKind = "scientist" | "agent";

export interface AuthorStamp {
  actor: ActorKind;
  agentProgram?: string;
  model?: string;
}

export type CheckKind = "data" | "passage";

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
  /** Study or laboratory namespace required to interpret local unitIds across files. */
  studyId?: string;
  /** Unique experimental unit identifiers observed by this check. */
  unitIds: string[];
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

export interface CheckResultPayload {
  verdict: Exclude<CheckVerdict, "stale">;
  summary: string;
  /** Finite numeric or scalar metrics addressable via {{checkId:key}} in claims. */
  metrics: Record<string, number | string | boolean>;
  /** Optional structured table addressable via {{checkId:table[rowKey].column}}. */
  table?: KeyedTable;
  /** Relative path inside the check's out/ folder to an optional generated figure (.svg or .png). */
  figurePath?: string;
  /** Optional structured details from break-it or statistical tests. */
  details?: Record<string, unknown>;
}

export interface CheckRunRecord {
  command: string;
  args: string[];
  pythonVersion: string;
  scriptHash: string;
  paramsHash: string;
  /** Map of source filename (relative to sources/) -> SHA-256 hash verified at execution time. */
  inputHashes: Record<string, string>;
  resultHash: string;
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
  /** Relative path to script.py (data checks only), e.g. "checks/<id>/script.py". */
  scriptPath?: string;
  /** Relative path to params.json (data checks only), e.g. "checks/<id>/params.json". */
  paramsPath?: string;
  /** Relative path to out/ (data checks only), e.g. "checks/<id>/out". */
  outDir?: string;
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
}

export interface Claim {
  id: string;
  /** Claim prose containing optional live value references like {{chk-1:wt_rise_pct:.1f}}. */
  text: string;
  evidence: ClaimEvidenceLink[];
  /** Optional shared identifier grouping rival explanations during early exploration. */
  competingGroupId?: string;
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
  targetCheckId?: string;
  proposedRole?: CheckRole;
  reason: string;
  status: TrackedChangeStatus;
  authoredBy: AuthorStamp;
  createdAt: string;
  resolvedAt?: string;
}

export interface DraftProject {
  schemaVersion: typeof V2_SCHEMA_VERSION;
  id: string;
  title: string;
  question: string;
  scopeNotes: string;
  /** When true (default), replicated status requires at least one passing break-it check and zero failed/stale break-it checks. */
  requireBreakItForReplication: boolean;
  claims: Claim[];
  checks: Record<string, Check>;
  trackedChanges: TrackedChange[];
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
  contradictingCheckIds: string[];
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

export interface OnDiskCheckHashes {
  scriptHash?: string;
  paramsHash?: string;
  resultHash?: string;
  /** False when parsed on-disk out/result.json structurally differs from check.result cached in check.json. */
  resultMatchesCached?: boolean;
  /** Source filename -> current SHA-256 on disk (undefined if file missing). */
  sourceHashes: Record<string, string | undefined>;
}
