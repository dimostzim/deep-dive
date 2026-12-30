// Scoped Autopilot Controller (Guided & Full Auto modes) with hard wall-clock deadlines,
// run budgets, quota checks, deterministic Break-It first, cross-provider Break-It,
// rival generation, project snapshots, and persisted plain-language briefings.

import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  DeterministicBreakItConflictError,
  extractCheckSlotDiscriminator,
  getDeterministicBreakItSlotDiscriminator,
  mergePreservedDeterministicBreakItParams,
  type IngestAgentProposalResult,
  type StartSearchRunOptions,
  type V2AgentRunner,
  type V2LaunchedRun,
  type V2SearchSessionBudget,
} from "./agent-runner.ts";
import type {
  V2AutopilotConfig,
  V2AutopilotScope,
  V2AutopilotStatus,
  V2AutopilotStopWhen,
  V2SourceInfo,
} from "./api-types.ts";
import { buildPersistedBriefing, writePersistedBriefing } from "./briefing.ts";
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
import { planDeterministicBreakIts, type PlannedBreakIt } from "./break-it-plan.ts";
import { CheckAbortedError } from "./check-runner.ts";
import { profileCsvFile, type CsvProfile } from "./csv-profile.ts";
import {
  classifyRetiredKind,
  getEffectiveNeedsData,
  hasOpenDirectionBrief,
  renderDraftMarkdown,
} from "./draft-renderer.ts";
import { computeSupersededCheckIdsForClaim, computeTargetCheckRunHash, evaluateProject } from "./evaluator.ts";
import { hasAttemptedSearchGap, readSearchState, type ProjectSearchState } from "./search-log.ts";
import {
  createFullAutoSnapshot,
  discardUnfinalizedSnapshot,
  finalizeFullAutoSnapshot,
  getLatestUndoableSnapshot,
  inspectRunDiskDelta,
} from "./snapshot.ts";
import {
  MAX_FETCH_PAPERS_PER_RUN,
  MAX_FETCH_SESSION_BYTES,
  MAX_FETCH_TABLES_PER_RUN,
} from "./source-fetch.ts";
import {
  assertSafeRelativePath,
  assertValidId,
  DEFAULT_QUESTION_ID,
  getClaimQuestionIds,
  getNormalizedProjectQuestions,
  readCheckParams,
  readOnDiskCheckHashes,
  readProject,
  resolveSafeProjectPath,
  sha256File,
  sha256Text,
  updateProjectMeta,
  withProjectLock,
  writeProject,
} from "./store.ts";
import {
  applyDirectRunPolicy,
  computeBriefingDiff,
  orderPendingAddChangesByDependency,
} from "./tracked-changes.ts";
import type {
  Check,
  CheckFreshness,
  CheckRole,
  Claim,
  ClaimRelevanceRole,
  DirectionAnswer,
  DraftProject,
  EvaluatedClaim,
  EvaluatedProject,
  ProjectDirectionBrief,
  ProjectGuidanceItem,
  TrackedChange,
} from "./types.ts";

export const MIN_AUTOPILOT_DURATION_MS = 1_000;
export const MAX_AUTOPILOT_DURATION_MS = 12 * 3_600_000;
export const MIN_AUTOPILOT_RUNS = 1;
export const MAX_AUTOPILOT_RUNS = 50;
export const STOP_TEARDOWN_TIMEOUT_MS = 5_000;
export const MAX_FULL_AUTO_LIVE_CLAIMS = 6;
const MAX_CONSECUTIVE_ERRORS = 2;
const MAX_RETRIES_PER_CLAIM_KIND = 2;
const DRAFT_MD_FILE = "DRAFT.md";
const SOURCES_DIR = "sources";

const VALID_STOP_WHEN: ReadonlySet<string> = new Set<V2AutopilotStopWhen>([
  "separated",
  "data-insufficient",
  "budget",
]);

const ALL_BREAK_IT_KINDS: readonly BreakItCheckType[] = [
  "leave-one-group-out",
  "cutoff-sweep",
  "duplicate-rows",
  "label-permutation",
  "negative-control",
  "subgroup-reversal",
];

const DETERMINISTIC_SCRIPT_HASHES: ReadonlySet<string> = new Set(
  ALL_BREAK_IT_KINDS.map((kind) => sha256Text(createBreakItScript(kind))),
);

const NARROW_MODEL_MARKERS = [
  "opus",
  "sonnet",
  "haiku",
  "spark",
  "mini",
  "nano",
  "flash",
  "pro",
  "lite",
  "ultra",
  "o1",
  "o3",
  "o4",
] as const;

const BROAD_FAMILY_MARKERS = ["claude", "gpt", "codex", "gemini"] as const;

export interface AutopilotLimitsWindow {
  id?: string;
  label?: string;
  group?: string;
  model?: string;
  disabled?: boolean;
  remainingPercent?: number | null;
}

export interface AutopilotLimitsProvider {
  agentProgram?: string;
  name?: string;
  status: string;
  windows?: AutopilotLimitsWindow[];
  buckets?: AutopilotLimitsWindow[];
}

export interface AutopilotLimitsSnapshot {
  providers: AutopilotLimitsProvider[];
}

export interface AutopilotLimitsCache {
  readSnapshot?(): Promise<AutopilotLimitsSnapshot>;
  getSnapshot?(options?: { forceRefresh?: boolean }): Promise<AutopilotLimitsSnapshot>;
}

export interface V2AutopilotControllerOptions {
  agentRunner: V2AgentRunner;
  limitsCache?: AutopilotLimitsCache;
  now?: () => number;
  stopTeardownTimeoutMs?: number;
  /** Optional download/network overrides forwarded into web search runs (used by offline tests). */
  searchRunDefaults?: Pick<
    StartSearchRunOptions,
    "allowPrivateAddresses" | "lookupHost" | "downloadPaperFn" | "downloadTableFn" | "maxSessionBytes"
  >;
}

type PlannedAction =
  | { kind: "intake"; key: "intake"; label: string }
  | { kind: "planned-tests"; claim: EvaluatedClaim; key: string; label: string }
  | { kind: "papers-comparison"; key: "papers-comparison"; label: string }
  | {
      kind: "deterministic-break-it";
      claim: EvaluatedClaim;
      planned: PlannedBreakIt;
      targetCheckId: string;
      expectedTargetRunHash: string;
      supersedesCheckId?: string;
      key: string;
      label: string;
    }
  | { kind: "break-it"; claim: EvaluatedClaim; key: string; label: string }
  | { kind: "rivals"; claim: EvaluatedClaim; key: string; label: string }
  | { kind: "discriminate"; claim: EvaluatedClaim; key: string; label: string }
  | { kind: "literature"; claim: EvaluatedClaim; key: string; label: string }
  | {
      kind: "search";
      claim: EvaluatedClaim;
      searchKind: "papers" | "data" | "any";
      query?: string;
      key: string;
      label: string;
    };

export type CompetingOutcome =
  | "no-competing-groups"
  | "unresolved"
  | "none-survived"
  | "one-supported-survivor"
  | "data-insufficient"
  | "not-separable";

interface ActiveAutopilotSession {
  projectId: string;
  projectDir: string;
  config: V2AutopilotConfig;
  mode: "guided" | "full-auto";
  snapshotId: string | undefined;
  status: V2AutopilotStatus;
  abortController: AbortController;
  stopReason: string | undefined;
  activeRun: V2LaunchedRun | undefined;
  teardownRun: V2LaunchedRun | undefined;
  teardownPromise: Promise<void> | undefined;
  teardownFailed: boolean;
  cleared: boolean;
  deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  abortPromise: Promise<void>;
  completion: Promise<V2AutopilotStatus>;
  resolveCompletion: (status: V2AutopilotStatus) => void;
}

class SessionAbortedError extends Error {
  constructor(message = "Autopilot session aborted") {
    super(message);
    this.name = "SessionAbortedError";
  }
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new SessionAbortedError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new SessionAbortedError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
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

function isLiveClaim(evaluatedClaim: EvaluatedClaim): boolean {
  return evaluatedClaim.claim.retiredAt === undefined;
}

function claimBelongsToQuestion(
  evaluatedClaim: EvaluatedClaim,
  project: DraftProject,
  activeQuestionId: string,
): boolean {
  const primaryQuestionId = getNormalizedProjectQuestions(project)[0]?.id ?? DEFAULT_QUESTION_ID;
  return getClaimQuestionIds(evaluatedClaim.claim, primaryQuestionId).includes(activeQuestionId);
}

function filterEvaluatedToQuestion(evaluated: EvaluatedProject, activeQuestionId: string): EvaluatedProject {
  return {
    ...evaluated,
    claims: evaluated.claims.filter((c) => claimBelongsToQuestion(c, evaluated.project, activeQuestionId)),
  };
}

function getActiveQuestionText(project: DraftProject, activeQuestionId: string): string {
  const normalized = getNormalizedProjectQuestions(project);
  const found = normalized.find((q) => q.id === activeQuestionId);
  if (found) return found.text.trim();
  return activeQuestionId === DEFAULT_QUESTION_ID ? project.question.trim() : "";
}

function pickPlannedTestsAction(
  scopedClaims: readonly EvaluatedClaim[],
  project: DraftProject,
  attemptedKeys: ReadonlySet<string>,
): PlannedAction | null {
  for (const claim of scopedClaims) {
    if (getEffectiveNeedsData(claim, project.checks) !== undefined) continue;
    const plannedTests = claim.claim.plannedTests ?? [];
    if (plannedTests.length === 0) continue;
    const key = `planned-tests:${claim.claim.id}`;
    if (attemptedKeys.has(key)) continue;
    return {
      kind: "planned-tests",
      claim,
      key,
      label: `Run planned tests for ${claim.claim.id}`,
    };
  }
  return null;
}

function relevanceRank(role: ClaimRelevanceRole | undefined): number {
  switch (role) {
    case "direct":
      return 0;
    case "limitation":
      return 1;
    case "alternative":
      return 2;
    case undefined:
      return 3;
    case "background":
      return 4;
  }
}

function sortClaimsByRelevance(claims: readonly EvaluatedClaim[]): EvaluatedClaim[] {
  return [...claims].sort((a, b) => relevanceRank(a.claim.relevanceRole) - relevanceRank(b.claim.relevanceRole));
}

function normalizeSourceCsvParamValue(rawPath: unknown, fallbackSourceFile: string): string {
  const raw = typeof rawPath === "string" && rawPath.trim().length > 0 ? rawPath.trim() : fallbackSourceFile.trim();
  const stripped = raw.startsWith(`${SOURCES_DIR}/`) ? raw.slice(SOURCES_DIR.length + 1) : raw;
  const safeRel = assertSafeRelativePath(stripped, "input_csv");
  return `${SOURCES_DIR}/${safeRel}`;
}

/**
 * Computes the exact `(scriptHash, paramsHash)` pair that `runDeterministicBreakIt` +
 * `executeStagedDataCheck` will record on `check.lastRun` for a planned deterministic Break-It check.
 */
export function computeDeterministicBreakItHashes(planned: PlannedBreakIt): {
  scriptHash: string;
  paramsHash: string;
} {
  const inputCsvParam = normalizeSourceCsvParamValue(planned.params.input_csv, planned.sourceFile);
  const merged: Record<string, unknown> = { ...planned.params, input_csv: inputCsvParam };
  let builtParams: Record<string, unknown>;

  switch (planned.kind) {
    case "leave-one-group-out":
      builtParams = { ...buildLeaveOneGroupOutParams(merged as unknown as LeaveOneGroupOutParams) };
      break;
    case "cutoff-sweep":
      builtParams = { ...buildCutoffSweepParams(merged as unknown as CutoffSweepParams) };
      break;
    case "duplicate-rows":
      builtParams = { ...buildDuplicateRowsParams(merged as unknown as DuplicateRowsParams) };
      break;
    case "label-permutation":
      builtParams = { ...buildLabelPermutationParams(merged as unknown as LabelPermutationParams) };
      break;
    case "negative-control": {
      if (merged.control_csv !== undefined) {
        merged.control_csv = normalizeSourceCsvParamValue(merged.control_csv, planned.sourceFile);
      }
      builtParams = { ...buildNegativeControlParams(merged as unknown as NegativeControlParams) };
      break;
    }
    case "subgroup-reversal":
      builtParams = { ...buildSubgroupReversalParams(merged as unknown as SubgroupReversalParams) };
      break;
  }

  const scriptHash = sha256Text(createBreakItScript(planned.kind));
  const paramsHash = sha256Text(`${JSON.stringify(builtParams, null, 2)}\n`);
  return { scriptHash, paramsHash };
}

export function collectPlannedBreakItDeclaredInputs(planned: PlannedBreakIt): string[] {
  const inputs: string[] = [];
  const addInput = (raw: unknown): void => {
    if (typeof raw !== "string" || raw.trim().length === 0) return;
    const trimmed = raw.trim();
    const stripped = trimmed.startsWith(`${SOURCES_DIR}/`) ? trimmed.slice(SOURCES_DIR.length + 1) : trimmed;
    const safeRel = assertSafeRelativePath(stripped, "declaredInput");
    if (!inputs.includes(safeRel)) {
      inputs.push(safeRel);
    }
  };
  addInput(planned.sourceFile);
  if (planned.kind === "negative-control" && planned.params.control_csv !== undefined) {
    addInput(planned.params.control_csv);
  }
  return inputs;
}

function inputHashesEqual(
  actual: Readonly<Record<string, string>>,
  expected: Readonly<Record<string, string>>,
): boolean {
  const actualKeys = Object.keys(actual);
  const expectedKeys = Object.keys(expected);
  if (actualKeys.length !== expectedKeys.length) return false;
  for (const key of expectedKeys) {
    if (!Object.hasOwn(actual, key) || actual[key] !== expected[key]) {
      return false;
    }
  }
  return true;
}

export function deterministicCheckMatchesKind(check: Check, kind: BreakItCheckType): boolean {
  if (check.builtInBreakItKind === kind) {
    return true;
  }
  if (check.supersedesMeta?.kind === kind) {
    return true;
  }
  if (check.result?.details?.break_it_kind === kind) {
    return true;
  }
  if (check.lastRun?.scriptHash === sha256Text(createBreakItScript(kind))) {
    return true;
  }
  return check.id.startsWith(`breakit-${kind}-`);
}

function getDeterministicBreakItSlotTitle(planned: PlannedBreakIt): string {
  switch (planned.kind) {
    case "leave-one-group-out":
      return `Leave-one-group-out (${String(planned.params.group_column ?? "")})`;
    case "cutoff-sweep":
      return `Cutoff sweep (${String(planned.params.threshold_column ?? "")})`;
    case "duplicate-rows":
      return `Duplicate rows check (${String(planned.params.id_column ?? "")})`;
    case "label-permutation":
      return `Label permutation (${String(planned.params.n_permutations ?? 1000)} perms)`;
    case "negative-control":
      return `Negative control (${String(planned.params.control_label ?? "")})`;
    case "subgroup-reversal":
      return `Subgroup reversal (${String(planned.params.stratum_column ?? "")})`;
  }
}

function isPapersOnlySources(sources: readonly V2SourceInfo[]): boolean {
  return sources.every(
    (s) => s.kind === "pdf" || (s.fileKind !== undefined && s.fileKind !== "tabular" && s.fileKind !== "binary-data"),
  );
}

export function hasFreshMatchingDeterministicBreakIt(
  claim: Claim,
  project: DraftProject,
  checkFreshness: Readonly<Record<string, CheckFreshness>>,
  expected: {
    scriptHash: string;
    paramsHash: string;
    expectedInputHashes: Readonly<Record<string, string>>;
    expectedTargetRunHash?: string;
    kind?: BreakItCheckType;
    targetCheckId?: string;
    slotTitle?: string;
  },
): boolean {
  const supersededIds = computeSupersededCheckIdsForClaim(claim, project.checks, checkFreshness);
  return claim.evidence.some((link) => {
    if (supersededIds.has(link.checkId)) return false;
    const linked = Object.hasOwn(project.checks, link.checkId) ? project.checks[link.checkId] : undefined;
    if (!linked?.lastRun) return false;
    if (linked.verdict === "failed") return false;
    if (checkFreshness[linked.id]?.isStale === true) return false;
    if (linked.lastRun.scriptHash !== expected.scriptHash) return false;
    if (!inputHashesEqual(linked.lastRun.inputHashes, expected.expectedInputHashes)) return false;
    if (expected.expectedTargetRunHash !== undefined && linked.targetCheckRunHash !== expected.expectedTargetRunHash) {
      return false;
    }
    if (linked.lastRun.paramsHash === expected.paramsHash) {
      return true;
    }
    if (expected.kind !== undefined && expected.targetCheckId !== undefined && linked.targetCheckId === expected.targetCheckId) {
      if (
        expected.kind === "label-permutation" ||
        expected.kind === "duplicate-rows" ||
        expected.kind === "cutoff-sweep"
      ) {
        return true;
      }
      if (expected.slotTitle !== undefined && linked.title === expected.slotTitle) {
        return true;
      }
    }
    return false;
  });
}

export function findSupersedableDeterministicCheckId(
  project: DraftProject,
  claim: Claim,
  checkFreshness: Readonly<Record<string, CheckFreshness>>,
  criteria: {
    role: CheckRole;
    kind: BreakItCheckType;
    targetCheckId: string;
    slotDiscriminator?: string;
    paramsByCheckId?: ReadonlyMap<string, Readonly<Record<string, unknown>>>;
  },
): string | undefined {
  const supersededIds = computeSupersededCheckIdsForClaim(claim, project.checks, checkFreshness);
  for (let i = claim.evidence.length - 1; i >= 0; i -= 1) {
    const link = claim.evidence[i]!;
    if (link.role !== criteria.role) continue;
    if (supersededIds.has(link.checkId)) continue;
    const linked = Object.hasOwn(project.checks, link.checkId) ? project.checks[link.checkId] : undefined;
    if (!linked || linked.kind !== "data") continue;
    const isStale = checkFreshness[linked.id]?.isStale === true || linked.verdict === "stale";
    const isFailed = linked.verdict === "failed";
    const isSourceRemoved = linked.sourceRemovedFiles !== undefined && linked.sourceRemovedFiles.length > 0;
    if (!isFailed && !isStale && !isSourceRemoved) continue;
    if (!deterministicCheckMatchesKind(linked, criteria.kind)) continue;
    if ((linked.targetCheckId ?? undefined) !== criteria.targetCheckId) continue;
    if (criteria.slotDiscriminator !== undefined) {
      const linkedSlot = extractCheckSlotDiscriminator(
        linked,
        criteria.kind,
        criteria.paramsByCheckId?.get(linked.id),
      );
      if (linkedSlot !== criteria.slotDiscriminator) continue;
    }
    return linked.id;
  }
  return undefined;
}

function extractMarkerTokens(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9.]+/)
    .filter((t) => t.length > 0);
  return new Set(tokens);
}

function bucketAppliesToModel(
  bucket: AutopilotLimitsWindow,
  providerName: string,
  modelName: string,
): boolean {
  if (bucket.disabled === true) return false;
  if (typeof bucket.remainingPercent !== "number") return false;

  const modelLower = modelName.trim().toLowerCase();
  const modelTokens = extractMarkerTokens(`${providerName} ${modelName}`);

  if (typeof bucket.model === "string" && bucket.model.trim().length > 0) {
    const bucketModel = bucket.model.trim().toLowerCase();
    return bucketModel === modelLower || modelLower.includes(bucketModel) || bucketModel.includes(modelLower);
  }

  const descriptor = [bucket.group, bucket.label, bucket.id]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .join(" ");
  if (descriptor.length === 0) {
    // Provider-wide bucket with no model/family metadata always applies.
    return true;
  }

  const descriptorTokens = extractMarkerTokens(descriptor);
  const narrowInBucket = NARROW_MODEL_MARKERS.filter((m) => descriptorTokens.has(m));
  if (narrowInBucket.length > 0) {
    return narrowInBucket.some((m) => modelTokens.has(m));
  }

  const broadInBucket = BROAD_FAMILY_MARKERS.filter((m) => descriptorTokens.has(m));
  if (broadInBucket.length > 0) {
    return broadInBucket.some((m) => modelTokens.has(m));
  }

  // Provider-wide window (e.g. "5h", "7d", "Weekly") with no model-specific qualifier applies to all models.
  return true;
}

function validateAutopilotConfig(config: V2AutopilotConfig): void {
  if (
    typeof config.maxDurationMs !== "number" ||
    !Number.isFinite(config.maxDurationMs) ||
    config.maxDurationMs < MIN_AUTOPILOT_DURATION_MS ||
    config.maxDurationMs > MAX_AUTOPILOT_DURATION_MS
  ) {
    throw new Error(
      `Invalid autopilot maxDurationMs (${String(config.maxDurationMs)}): must be between ${MIN_AUTOPILOT_DURATION_MS} and ${MAX_AUTOPILOT_DURATION_MS}`,
    );
  }
  if (
    typeof config.maxRuns !== "number" ||
    !Number.isInteger(config.maxRuns) ||
    config.maxRuns < MIN_AUTOPILOT_RUNS ||
    config.maxRuns > MAX_AUTOPILOT_RUNS
  ) {
    throw new Error(
      `Invalid autopilot maxRuns (${String(config.maxRuns)}): must be an integer between ${MIN_AUTOPILOT_RUNS} and ${MAX_AUTOPILOT_RUNS}`,
    );
  }
  if (typeof config.scope !== "string") {
    throw new Error(`Invalid autopilot scope: "${String(config.scope)}"`);
  }
  if (config.scope !== "all" && config.scope !== "break-it" && config.scope !== "literature") {
    if (!config.scope.startsWith("claim:")) {
      throw new Error(`Invalid autopilot scope: "${config.scope}"`);
    }
    const targetClaimId = config.scope.slice("claim:".length);
    assertValidId(targetClaimId, "autopilot scope claimId");
  }
  if (typeof config.stopWhen !== "string" || !VALID_STOP_WHEN.has(config.stopWhen)) {
    throw new Error(`Invalid autopilot stopWhen: "${String(config.stopWhen)}"`);
  }
  if (config.mode !== undefined && config.mode !== "guided" && config.mode !== "full-auto") {
    throw new Error(`Invalid autopilot mode: "${String(config.mode)}"`);
  }
  if (config.questionId !== undefined) {
    assertValidId(config.questionId, "autopilot questionId");
  }
}

function hasCompletedBreakItCheck(evaluatedClaim: EvaluatedClaim, evaluatedProject: EvaluatedProject): boolean {
  for (const link of evaluatedClaim.claim.evidence) {
    if (link.role !== "break-it") continue;
    const check = Object.hasOwn(evaluatedProject.project.checks, link.checkId)
      ? evaluatedProject.project.checks[link.checkId]
      : undefined;
    if (!check) continue;
    if (check.verdict === "failed" || check.verdict === "stale") continue;
    const freshness = Object.hasOwn(evaluatedProject.checkFreshness, check.id)
      ? evaluatedProject.checkFreshness[check.id]
      : undefined;
    if (freshness?.isStale) continue;
    return true;
  }
  return false;
}

function hasCompletedAgentBreakItCheck(evaluatedClaim: EvaluatedClaim, evaluatedProject: EvaluatedProject): boolean {
  for (const link of evaluatedClaim.claim.evidence) {
    if (link.role !== "break-it") continue;
    const check = Object.hasOwn(evaluatedProject.project.checks, link.checkId)
      ? evaluatedProject.project.checks[link.checkId]
      : undefined;
    if (!check) continue;
    if (check.verdict === "failed" || check.verdict === "stale") continue;
    const freshness = Object.hasOwn(evaluatedProject.checkFreshness, check.id)
      ? evaluatedProject.checkFreshness[check.id]
      : undefined;
    if (freshness?.isStale) continue;
    if (check.authoredBy.actor !== "agent" || check.authoredBy.agentProgram === undefined) continue;
    if (check.lastRun && DETERMINISTIC_SCRIPT_HASHES.has(check.lastRun.scriptHash)) continue;
    return true;
  }
  return false;
}

function areObservedClaimsChecked(evaluated: EvaluatedProject, scope: V2AutopilotScope): boolean {
  const liveClaims = evaluated.claims.filter(isLiveClaim);
  const scopedClaimId = scope.startsWith("claim:") ? scope.slice("claim:".length) : undefined;
  const scopedGroupId =
    scopedClaimId !== undefined
      ? liveClaims.find((c) => c.claim.id === scopedClaimId)?.claim.competingGroupId
      : undefined;
  return liveClaims
    .filter((c) => {
      if (c.primaryStatus !== "observed") return false;
      if (scopedClaimId === undefined) return true;
      return c.claim.id === scopedClaimId || (scopedGroupId !== undefined && c.claim.competingGroupId === scopedGroupId);
    })
    .every((c) => hasCompletedBreakItCheck(c, evaluated));
}

function hasCompetingGroups(evaluated: EvaluatedProject): boolean {
  const counts = new Map<string, number>();
  for (const item of evaluated.claims) {
    if (!isLiveClaim(item)) continue;
    const groupId = item.claim.competingGroupId;
    if (!groupId) continue;
    counts.set(groupId, (counts.get(groupId) ?? 0) + 1);
  }
  for (const count of counts.values()) {
    if (count >= 2) return true;
  }
  return false;
}

/**
 * Classifies the outcome across live non-retired competing groups, separating testable rivals
 * from live `needsData` explanations so a group with an untestable `needsData` rival reports
 * `"data-insufficient"` rather than `"one-supported-survivor"`.
 */
export function classifyCompetingOutcome(evaluated: EvaluatedProject): CompetingOutcome {
  // Group ALL claims (including retired) so a group whose contradicted rival was auto-retired
  // still registers as a separated competing group rather than vanishing into "no-competing-groups".
  const allGroups = new Map<string, EvaluatedClaim[]>();
  for (const item of evaluated.claims) {
    const groupId = item.claim.competingGroupId;
    if (!groupId) continue;
    const list = allGroups.get(groupId);
    if (list) {
      list.push(item);
    } else {
      allGroups.set(groupId, [item]);
    }
  }

  let competingGroupCount = 0;
  let anyUnresolved = false;
  let anyDataInsufficient = false;
  let anyNoneSurvived = false;
  let allOneSupported = true;

  for (const allMembers of allGroups.values()) {
    // Count only live members and scientifically refuted retirements; administrative
    // dismissals and source removals must not manufacture competing-group outcomes.
    const scientificMembers = allMembers.filter(
      (item) => isLiveClaim(item) || classifyRetiredKind(item.claim, item.predicates) === "contradicted",
    );
    if (scientificMembers.length < 2) continue;
    const liveMembers = scientificMembers.filter(isLiveClaim);
    competingGroupCount += 1;

    const needsDataLive = liveMembers.filter((c) => getEffectiveNeedsData(c, evaluated.project.checks) !== undefined);
    const testableLive = liveMembers.filter((c) => getEffectiveNeedsData(c, evaluated.project.checks) === undefined);
    const aliveTestable = testableLive.filter((c) => !c.predicates.D);
    const supportedAliveTestable = aliveTestable.filter((c) => c.predicates.S);

    if (aliveTestable.length >= 2) {
      anyUnresolved = true;
      allOneSupported = false;
    } else if (needsDataLive.length > 0) {
      anyDataInsufficient = true;
      allOneSupported = false;
    } else if (aliveTestable.length === 0) {
      anyNoneSurvived = true;
      allOneSupported = false;
    } else if (!(aliveTestable.length === 1 && supportedAliveTestable.length === 1)) {
      allOneSupported = false;
    }
  }

  if (competingGroupCount === 0) return "no-competing-groups";
  if (anyUnresolved) return "unresolved";
  if (anyDataInsufficient) return "data-insufficient";
  if (anyNoneSurvived) return "none-survived";
  if (allOneSupported) return "one-supported-survivor";
  return "not-separable";
}

function groupHasTwoLiveTestableRivals(
  evaluated: EvaluatedProject,
  groupId: string | undefined,
): boolean {
  if (groupId === undefined) return false;
  let liveTestableAlive = 0;
  for (const item of evaluated.claims) {
    if (!isLiveClaim(item)) continue;
    if (item.claim.competingGroupId !== groupId) continue;
    if (getEffectiveNeedsData(item, evaluated.project.checks) !== undefined) continue;
    if (item.predicates.D) continue;
    liveTestableAlive += 1;
    if (liveTestableAlive >= 2) return true;
  }
  return false;
}

function pickNextAction(
  evaluated: EvaluatedProject,
  scope: V2AutopilotScope,
  attemptedKeys: ReadonlySet<string>,
): PlannedAction | null {
  const liveClaims = sortClaimsByRelevance(evaluated.claims.filter(isLiveClaim));

  const pickBreakIt = (candidates: readonly EvaluatedClaim[]): PlannedAction | null => {
    for (const claim of candidates) {
      if (getEffectiveNeedsData(claim, evaluated.project.checks) !== undefined) continue;
      if (hasCompletedBreakItCheck(claim, evaluated)) continue;
      const key = `break-it:${claim.claim.id}`;
      if (attemptedKeys.has(key)) continue;
      return { kind: "break-it", claim, key, label: `Break-It on ${claim.claim.id}` };
    }
    return null;
  };

  const pickDiscriminating = (candidates: readonly EvaluatedClaim[]): PlannedAction | null => {
    for (const claim of candidates) {
      if (!claim.isCompeting) continue;
      if (getEffectiveNeedsData(claim, evaluated.project.checks) !== undefined) continue;
      const groupKey = claim.claim.competingGroupId;
      if (!groupHasTwoLiveTestableRivals(evaluated, groupKey)) continue;
      const key = `discriminate:${groupKey}`;
      if (attemptedKeys.has(key)) continue;
      return {
        kind: "discriminate",
        claim,
        key,
        label: `Discriminating check for competing group ${groupKey}`,
      };
    }
    return null;
  };

  const pickLiterature = (candidates: readonly EvaluatedClaim[]): PlannedAction | null => {
    for (const claim of candidates) {
      if (claim.primaryStatus === "contradicted") continue;
      if (getEffectiveNeedsData(claim, evaluated.project.checks) !== undefined) continue;
      if (!claim.hasUnknownIndependence && claim.predicates.K >= 2) continue;
      const key = `literature:${claim.claim.id}`;
      if (attemptedKeys.has(key)) continue;
      return { kind: "literature", claim, key, label: `Literature check on ${claim.claim.id}` };
    }
    return null;
  };

  if (scope.startsWith("claim:")) {
    const targetClaimId = scope.slice("claim:".length);
    const target = liveClaims.find((c) => c.claim.id === targetClaimId);
    if (!target) return null;
    if (target.primaryStatus === "observed" || target.primaryStatus === "untested") {
      const breakIt = pickBreakIt([target]);
      if (breakIt) return breakIt;
    }
    const disc = pickDiscriminating([target]);
    if (disc) return disc;
    const lit = pickLiterature([target]);
    if (lit) return lit;
    return null;
  }

  if (scope === "break-it") {
    const observed = liveClaims.filter((c) => c.primaryStatus === "observed");
    const untested = liveClaims.filter((c) => c.primaryStatus === "untested");
    return pickBreakIt(observed) ?? pickBreakIt(untested);
  }

  if (scope === "literature") {
    return pickLiterature(liveClaims);
  }

  // scope === "all": Break-It on unchallenged observed claims -> discriminating check on competing claims -> literature on single-source claims -> Break-It on untested claims.
  const observed = liveClaims.filter((c) => c.primaryStatus === "observed");
  const untested = liveClaims.filter((c) => c.primaryStatus === "untested");
  return (
    pickBreakIt(observed) ??
    pickDiscriminating(liveClaims) ??
    pickLiterature(liveClaims) ??
    pickBreakIt(untested)
  );
}

function countActiveDeterministicBreakItsForClaim(
  claim: Claim,
  project: DraftProject,
  checkFreshness: Readonly<Record<string, CheckFreshness>>,
): number {
  const supersededIds = computeSupersededCheckIdsForClaim(claim, project.checks, checkFreshness);
  let count = 0;
  for (const link of claim.evidence) {
    if (supersededIds.has(link.checkId)) continue;
    if (link.role !== "break-it" && link.role !== "control") continue;
    const check = Object.hasOwn(project.checks, link.checkId) ? project.checks[link.checkId] : undefined;
    if (!check || check.kind !== "data") continue;
    if (check.verdict === "failed") continue;
    if (checkFreshness[check.id]?.isStale === true) continue;
    const isDet =
      check.builtInBreakItKind !== undefined ||
      (check.lastRun !== undefined && DETERMINISTIC_SCRIPT_HASHES.has(check.lastRun.scriptHash));
    if (isDet) count += 1;
  }
  return count;
}

async function pickDeterministicBreakItForClaims(
  projectDir: string,
  evaluated: EvaluatedProject,
  candidates: readonly EvaluatedClaim[],
  attemptedKeys: ReadonlySet<string>,
  profileCache: Map<string, CsvProfile | null>,
  sessionDetRunsByClaimId?: ReadonlyMap<string, number>,
): Promise<PlannedAction | null> {
  const project = evaluated.project;
  const sourceHashCache = new Map<string, string | null>();
  const getSourceHash = async (relSource: string): Promise<string | undefined> => {
    const cached = sourceHashCache.get(relSource);
    if (cached !== undefined) return cached ?? undefined;
    try {
      const safeRel = assertSafeRelativePath(relSource, "declaredInput");
      const fullPath = await resolveSafeProjectPath(projectDir, `${SOURCES_DIR}/${safeRel}`, "declaredInput");
      const hash = await sha256File(fullPath);
      sourceHashCache.set(relSource, hash);
      return hash;
    } catch {
      sourceHashCache.set(relSource, null);
      return undefined;
    }
  };

  // SF Full Auto: distribute deterministic stress-test runs round-robin across eligible findings
  // by prioritizing findings with the fewest completed/attempted deterministic runs first.
  const orderedCandidates = candidates
    .map((claim, idx) => ({
      claim,
      idx,
      score: Math.max(
        countActiveDeterministicBreakItsForClaim(claim.claim, project, evaluated.checkFreshness),
        sessionDetRunsByClaimId?.get(claim.claim.id) ?? 0,
      ),
    }))
    .sort((a, b) => a.score - b.score || a.idx - b.idx)
    .map((entry) => entry.claim);

  const checkParamsCache = new Map<string, Readonly<Record<string, unknown>> | null>();
  const getCheckParamsCached = async (checkId: string): Promise<Readonly<Record<string, unknown>> | undefined> => {
    const cached = checkParamsCache.get(checkId);
    if (cached !== undefined) return cached ?? undefined;
    const loaded = await readCheckParams(projectDir, checkId).catch(() => undefined);
    checkParamsCache.set(checkId, loaded ?? null);
    return loaded;
  };

  for (const claim of orderedCandidates) {
    if (!isLiveClaim(claim) || getEffectiveNeedsData(claim, project.checks) !== undefined) continue;
    const eligibleStatus =
      claim.primaryStatus === "observed" ||
      claim.primaryStatus === "replicated" ||
      (claim.primaryStatus === "stale" && claim.predicates.S && !claim.predicates.D);
    if (!eligibleStatus) continue;

    const supportingChecks: Check[] = [];
    const seenCheckIds = new Set<string>();
    for (const checkId of claim.supportingCheckIds) {
      if (seenCheckIds.has(checkId)) continue;
      seenCheckIds.add(checkId);
      if (evaluated.checkFreshness[checkId]?.isStale === true) continue;
      const check = Object.hasOwn(project.checks, checkId) ? project.checks[checkId] : undefined;
      if (check && check.kind === "data" && check.design !== undefined) {
        supportingChecks.push(check);
      }
    }

    for (const check of supportingChecks) {
      const design = check.design;
      if (!design) continue;

      let profile = profileCache.get(design.input_csv);
      if (profile === undefined) {
        try {
          const safeCsvRel = assertSafeRelativePath(design.input_csv, "design.input_csv");
          const csvFullPath = await resolveSafeProjectPath(projectDir, `${SOURCES_DIR}/${safeCsvRel}`, "design.input_csv");
          profile = await profileCsvFile(csvFullPath, safeCsvRel);
        } catch {
          profile = null;
        }
        profileCache.set(design.input_csv, profile);
      }
      if (profile === null) continue;

      const expectedTargetRunHash = computeTargetCheckRunHash(check);
      if (expectedTargetRunHash === undefined) continue;
      const plannedList = planDeterministicBreakIts(design, profile);
      for (const planned of plannedList) {
        const checkRole: CheckRole = planned.kind === "negative-control" ? "control" : "break-it";
        const plannedSlotDiscriminator = getDeterministicBreakItSlotDiscriminator(planned.kind, planned.params);
        const candidateParamsByCheckId = new Map<string, Readonly<Record<string, unknown>>>();
        for (const link of claim.claim.evidence) {
          const linked = Object.hasOwn(project.checks, link.checkId) ? project.checks[link.checkId] : undefined;
          if (!linked || linked.kind !== "data") continue;
          if (!deterministicCheckMatchesKind(linked, planned.kind)) continue;
          if ((linked.targetCheckId ?? undefined) !== check.id) continue;
          const isStale = evaluated.checkFreshness[linked.id]?.isStale === true || linked.verdict === "stale";
          const isFailed = linked.verdict === "failed";
          const isSourceRemoved = linked.sourceRemovedFiles !== undefined && linked.sourceRemovedFiles.length > 0;
          if (!isFailed && !isStale && !isSourceRemoved) continue;
          const loaded = await getCheckParamsCached(linked.id);
          if (loaded !== undefined) {
            candidateParamsByCheckId.set(linked.id, loaded);
          }
        }
        const supersedesCheckId = findSupersedableDeterministicCheckId(
          project,
          claim.claim,
          evaluated.checkFreshness,
          {
            role: checkRole,
            kind: planned.kind,
            targetCheckId: check.id,
            ...(plannedSlotDiscriminator !== undefined ? { slotDiscriminator: plannedSlotDiscriminator } : {}),
            paramsByCheckId: candidateParamsByCheckId,
          },
        );
        const oldCheck =
          supersedesCheckId !== undefined && Object.hasOwn(project.checks, supersedesCheckId)
            ? project.checks[supersedesCheckId]
            : undefined;
        const oldParams =
          supersedesCheckId !== undefined
            ? candidateParamsByCheckId.get(supersedesCheckId) ?? (await getCheckParamsCached(supersedesCheckId))
            : undefined;
        const targetDesignChanged =
          oldCheck?.targetCheckRunHash !== undefined && oldCheck.targetCheckRunHash !== expectedTargetRunHash;
        let mergedParams: Record<string, unknown>;
        try {
          mergedParams = mergePreservedDeterministicBreakItParams(
            planned.kind,
            oldParams,
            planned.params,
            targetDesignChanged,
            profile,
          );
        } catch (mergeErr) {
          console.warn(
            `[autopilot] skipping ${planned.kind} on ${claim.claim.id} (target ${check.id}): ${mergeErr instanceof Error ? mergeErr.message : String(mergeErr)}`,
          );
          continue;
        }
        const effectivePlanned: PlannedBreakIt = { ...planned, params: mergedParams };

        let hashes: { scriptHash: string; paramsHash: string };
        let declaredInputs: string[];
        try {
          hashes = computeDeterministicBreakItHashes(effectivePlanned);
          declaredInputs = collectPlannedBreakItDeclaredInputs(effectivePlanned);
        } catch {
          continue;
        }
        const expectedInputHashes: Record<string, string> = {};
        let allInputsHashed = true;
        for (const inp of declaredInputs) {
          const h = await getSourceHash(inp);
          if (h === undefined) {
            allInputsHashed = false;
            break;
          }
          expectedInputHashes[inp] = h;
        }
        if (!allInputsHashed) continue;

        const key = `det-break-it:${claim.claim.id}:${check.id}:${expectedTargetRunHash}:${hashes.scriptHash}:${hashes.paramsHash}`;
        if (attemptedKeys.has(key)) continue;
        if (
          hasFreshMatchingDeterministicBreakIt(claim.claim, project, evaluated.checkFreshness, {
            scriptHash: hashes.scriptHash,
            paramsHash: hashes.paramsHash,
            expectedInputHashes,
            expectedTargetRunHash,
            kind: effectivePlanned.kind,
            targetCheckId: check.id,
            slotTitle: getDeterministicBreakItSlotTitle(effectivePlanned),
          })
        ) {
          continue;
        }
        const effectiveSlotDiscriminator = getDeterministicBreakItSlotDiscriminator(
          effectivePlanned.kind,
          effectivePlanned.params,
        );
        const supersededIds = computeSupersededCheckIdsForClaim(
          claim.claim,
          project.checks,
          evaluated.checkFreshness,
        );
        const priorFailedForSlot = claim.claim.evidence.filter((link) => {
          if (supersededIds.has(link.checkId)) return false;
          const linked = Object.hasOwn(project.checks, link.checkId) ? project.checks[link.checkId] : undefined;
          if (!linked || linked.verdict !== "failed") return false;
          if (!deterministicCheckMatchesKind(linked, effectivePlanned.kind)) return false;
          if ((linked.targetCheckId ?? undefined) !== check.id) return false;
          if (effectiveSlotDiscriminator !== undefined) {
            const linkedSlot = extractCheckSlotDiscriminator(
              linked,
              effectivePlanned.kind,
              candidateParamsByCheckId.get(linked.id),
            );
            if (linkedSlot !== effectiveSlotDiscriminator) return false;
          }
          return true;
        }).length;
        if (priorFailedForSlot >= MAX_RETRIES_PER_CLAIM_KIND) {
          continue;
        }
        return {
          kind: "deterministic-break-it",
          claim,
          planned: effectivePlanned,
          targetCheckId: check.id,
          expectedTargetRunHash,
          ...(supersedesCheckId !== undefined ? { supersedesCheckId } : {}),
          key,
          label: `Deterministic check: ${effectivePlanned.label}`,
        };
      }
    }
  }
  return null;
}

interface WebSearchLoopContext {
  allowWebSearch: boolean;
  searchState: ProjectSearchState;
  remainingPapers: number;
  remainingTables: number;
  remainingBytes: number;
}

class FullAutoSearchBudget implements V2SearchSessionBudget {
  remainingBytes: number;
  downloadedPapers = 0;
  downloadedTables = 0;
  maxPapers: number;
  maxTables: number;

  constructor(maxPapers: number, maxTables: number, maxBytes: number) {
    this.maxPapers = Math.max(0, maxPapers);
    this.maxTables = Math.max(0, maxTables);
    this.remainingBytes = Math.max(0, maxBytes);
  }

  get remainingPapers(): number {
    return Math.max(0, this.maxPapers - this.downloadedPapers);
  }

  get remainingTables(): number {
    return Math.max(0, this.maxTables - this.downloadedTables);
  }

  reconcileStep(
    before: { remainingBytes: number; downloadedPapers: number; downloadedTables: number },
    observed: { bytes: number; papers: number; tables: number },
  ): void {
    const mutatedBytes = Math.max(0, before.remainingBytes - this.remainingBytes);
    const mutatedPapers = Math.max(0, this.downloadedPapers - before.downloadedPapers);
    const mutatedTables = Math.max(0, this.downloadedTables - before.downloadedTables);
    this.remainingBytes = Math.max(0, before.remainingBytes - Math.max(mutatedBytes, Math.max(0, observed.bytes)));
    this.downloadedPapers = before.downloadedPapers + Math.max(mutatedPapers, Math.max(0, observed.papers));
    this.downloadedTables = before.downloadedTables + Math.max(mutatedTables, Math.max(0, observed.tables));
  }
}

function pickWebSearchGapAction(
  evaluated: EvaluatedProject,
  scope: V2AutopilotScope,
  attemptedKeys: ReadonlySet<string>,
  webSearch: WebSearchLoopContext | undefined,
): PlannedAction | null {
  if (!webSearch || !webSearch.allowWebSearch) return null;
  if (webSearch.remainingBytes <= 0) return null;
  if (webSearch.remainingPapers <= 0 && webSearch.remainingTables <= 0) return null;

  const liveClaims = sortClaimsByRelevance(evaluated.claims.filter(isLiveClaim));
  let scopedClaims: EvaluatedClaim[];
  if (scope.startsWith("claim:")) {
    const targetClaimId = scope.slice("claim:".length);
    const target = liveClaims.find((c) => c.claim.id === targetClaimId);
    if (!target) return null;
    scopedClaims = [target];
  } else {
    scopedClaims = liveClaims;
  }

  // First target open needsData hypotheses (either public tables or papers with public datasets).
  const needsDataKind: "papers" | "data" | "any" =
    webSearch.remainingTables > 0 && webSearch.remainingPapers > 0
      ? "any"
      : webSearch.remainingTables > 0
        ? "data"
        : "papers";

  for (const claim of scopedClaims) {
    const effectiveNeedsData = getEffectiveNeedsData(claim, evaluated.project.checks);
    if (effectiveNeedsData === undefined) continue;
    const key = `search:${claim.claim.id}`;
    if (attemptedKeys.has(key)) continue;
    if (hasAttemptedSearchGap(webSearch.searchState, { targetClaimId: claim.claim.id, kind: needsDataKind })) {
      continue;
    }
    const trimmedNeeds = effectiveNeedsData.trim();
    return {
      kind: "search",
      claim,
      searchKind: needsDataKind,
      ...(trimmedNeeds.length > 0 ? { query: trimmedNeeds } : {}),
      key,
      label: `Search online sources for ${claim.claim.id}`,
    };
  }

  // Next target unresolved cross-paper passage disagreements (never embed rendered Finding numbers in query).
  const disagreementKind: "papers" | "data" | "any" = webSearch.remainingPapers > 0 ? "papers" : "data";
  for (const claim of scopedClaims) {
    if (claim.hasPassageDisagreement !== true) continue;
    const key = `search:${claim.claim.id}`;
    if (attemptedKeys.has(key)) continue;
    if (hasAttemptedSearchGap(webSearch.searchState, { targetClaimId: claim.claim.id, kind: disagreementKind })) {
      continue;
    }
    return {
      kind: "search",
      claim,
      searchKind: disagreementKind,
      key,
      label: `Search online sources for ${claim.claim.id}`,
    };
  }

  return null;
}

function pickNextPapersOnlyAction(
  evaluated: EvaluatedProject,
  scope: V2AutopilotScope,
  sources: readonly V2SourceInfo[],
  attemptedKeys: ReadonlySet<string>,
  webSearch: WebSearchLoopContext | undefined,
): PlannedAction | null {
  const liveClaims = sortClaimsByRelevance(evaluated.claims.filter(isLiveClaim));
  const project = evaluated.project;

  let scopedClaims: EvaluatedClaim[];
  if (scope.startsWith("claim:")) {
    const targetClaimId = scope.slice("claim:".length);
    const target = liveClaims.find((c) => c.claim.id === targetClaimId);
    if (!target) return null;
    scopedClaims = [target];
  } else {
    scopedClaims = liveClaims;
  }

  const pdfSources = sources.filter((s) => s.kind === "pdf");
  const hasActivePassageClaims = liveClaims.some((claim) =>
    claim.claim.evidence.some((e) => {
      const chk = Object.hasOwn(project.checks, e.checkId) ? project.checks[e.checkId] : undefined;
      return chk?.kind === "passage";
    }),
  );

  if (scope === "break-it") {
    for (const claim of scopedClaims) {
      if (getEffectiveNeedsData(claim, project.checks) !== undefined) continue;
      if (hasCompletedAgentBreakItCheck(claim, evaluated)) continue;
      const key = `break-it:${claim.claim.id}`;
      if (attemptedKeys.has(key)) continue;
      return { kind: "break-it", claim, key, label: `Adversarial stress test on ${claim.claim.id}` };
    }
    return null;
  }

  // 0. Prioritize runnable hypotheses with pending plannedTests.
  if (scope !== "literature") {
    const plannedTestsAction = pickPlannedTestsAction(scopedClaims, project, attemptedKeys);
    if (plannedTestsAction) return plannedTestsAction;
  }

  // 1. Cross-paper comparison / disagreement check (once per session) when >= 2 PDFs or active passage claims exist.
  if (!attemptedKeys.has("papers-comparison") && (pdfSources.length >= 2 || hasActivePassageClaims)) {
    return {
      kind: "papers-comparison",
      key: "papers-comparison",
      label: "Compare findings across papers",
    };
  }

  // 2. Rivals on top relevant finding without competing hypotheses.
  if (scope !== "literature" && liveClaims.length < MAX_FULL_AUTO_LIVE_CLAIMS) {
    for (const claim of scopedClaims) {
      if (claim.primaryStatus === "contradicted") continue;
      if (getEffectiveNeedsData(claim, project.checks) !== undefined) continue;
      if (claim.claim.explainsClaimId !== undefined) continue;
      const alreadyHasExplanations =
        project.claims.some((other) => other.explainsClaimId === claim.claim.id) ||
        evaluated.pendingChanges.some(
          (chg) => chg.kind === "add-claim" && chg.proposedExplainsClaimId === claim.claim.id,
        );
      if (alreadyHasExplanations) continue;
      const key = `rivals:${claim.claim.id}`;
      if (attemptedKeys.has(key)) continue;
      return {
        kind: "rivals",
        claim,
        key,
        label: `Generate competing hypotheses for ${claim.claim.id}`,
      };
    }
  }

  // 3. Optional web search targeting open needsData hypotheses or unresolved disagreements.
  const searchAction = pickWebSearchGapAction(evaluated, scope, attemptedKeys, webSearch);
  if (searchAction) return searchAction;

  return null;
}

async function pickNextFullAutoAction(
  projectDir: string,
  evaluated: EvaluatedProject,
  scope: V2AutopilotScope,
  attemptedKeys: ReadonlySet<string>,
  webSearch?: WebSearchLoopContext,
  sessionDetRunsByClaimId?: ReadonlyMap<string, number>,
): Promise<PlannedAction | null> {
  const liveClaims = sortClaimsByRelevance(evaluated.claims.filter(isLiveClaim));
  const project = evaluated.project;
  const profileCache = new Map<string, CsvProfile | null>();

  let scopedClaims: EvaluatedClaim[];
  if (scope.startsWith("claim:")) {
    const targetClaimId = scope.slice("claim:".length);
    const target = liveClaims.find((c) => c.claim.id === targetClaimId);
    if (!target) return null;
    scopedClaims = [target];
  } else {
    scopedClaims = liveClaims;
  }

  const supportedLive = scopedClaims.filter(
    (c) =>
      (c.primaryStatus === "observed" || c.primaryStatus === "replicated") &&
      getEffectiveNeedsData(c, project.checks) === undefined,
  );

  const pickAgentBreakIt = (candidates: readonly EvaluatedClaim[]): PlannedAction | null => {
    for (const claim of candidates) {
      if (getEffectiveNeedsData(claim, project.checks) !== undefined) continue;
      if (hasCompletedAgentBreakItCheck(claim, evaluated)) continue;
      const key = `break-it:${claim.claim.id}`;
      if (attemptedKeys.has(key)) continue;
      return { kind: "break-it", claim, key, label: `Adversarial stress test on ${claim.claim.id}` };
    }
    return null;
  };

  const pickRivals = (candidates: readonly EvaluatedClaim[]): PlannedAction | null => {
    // Skip rival generation when Full Auto's 6-live-claim cap is already full.
    if (liveClaims.length >= MAX_FULL_AUTO_LIVE_CLAIMS) return null;
    for (const claim of candidates) {
      if (claim.claim.explainsClaimId !== undefined) continue;
      // Check ALL project claims (retired included) AND pending proposals so rivals do not re-trigger.
      const alreadyHasExplanations =
        project.claims.some((other) => other.explainsClaimId === claim.claim.id) ||
        evaluated.pendingChanges.some(
          (chg) => chg.kind === "add-claim" && chg.proposedExplainsClaimId === claim.claim.id,
        );
      if (alreadyHasExplanations) continue;
      const key = `rivals:${claim.claim.id}`;
      if (attemptedKeys.has(key)) continue;
      return { kind: "rivals", claim, key, label: `Generate rival explanations for ${claim.claim.id}` };
    }
    return null;
  };

  const pickDiscriminating = (candidates: readonly EvaluatedClaim[]): PlannedAction | null => {
    for (const claim of candidates) {
      if (getEffectiveNeedsData(claim, project.checks) !== undefined) continue;
      const groupId = claim.claim.competingGroupId;
      if (!groupId) continue;
      if (!groupHasTwoLiveTestableRivals(evaluated, groupId)) continue;
      const key = `discriminate:${groupId}`;
      if (attemptedKeys.has(key)) continue;
      return {
        kind: "discriminate",
        claim,
        key,
        label: `Discriminating check for competing explanations`,
      };
    }
    return null;
  };

  const pickLiterature = (candidates: readonly EvaluatedClaim[]): PlannedAction | null => {
    for (const claim of candidates) {
      if (claim.primaryStatus === "contradicted") continue;
      if (getEffectiveNeedsData(claim, project.checks) !== undefined) continue;
      if (!claim.hasUnknownIndependence && claim.predicates.K >= 2) continue;
      const key = `literature:${claim.claim.id}`;
      if (attemptedKeys.has(key)) continue;
      return { kind: "literature", claim, key, label: `Literature check on ${claim.claim.id}` };
    }
    return null;
  };

  if (scope === "literature") {
    return pickLiterature(scopedClaims);
  }

  // 0. Prioritize runnable hypotheses with pending plannedTests under the active question.
  if (scope !== "break-it") {
    const plannedTestsAction = pickPlannedTestsAction(scopedClaims, project, attemptedKeys);
    if (plannedTestsAction) return plannedTestsAction;
  }

  const detBreakItCandidates = scopedClaims.filter(
    (c) =>
      (c.primaryStatus === "observed" ||
        c.primaryStatus === "replicated" ||
        (c.primaryStatus === "stale" && c.predicates.S && !c.predicates.D)) &&
      getEffectiveNeedsData(c, project.checks) === undefined,
  );
  // a. Deterministic Break-It first on live observed/replicated (or fresh-primary stale-audit) claims with valid design.
  const detBreakIt = await pickDeterministicBreakItForClaims(
    projectDir,
    evaluated,
    detBreakItCandidates,
    attemptedKeys,
    profileCache,
    sessionDetRunsByClaimId,
  );
  if (detBreakIt) return detBreakIt;

  // b. Cross-provider Agent Break-It on live observed/replicated claims not yet agent-stress-tested.
  const agentBreakIt = pickAgentBreakIt(supportedLive);
  if (agentBreakIt) return agentBreakIt;

  if (scope === "break-it") {
    const untestedLive = scopedClaims.filter(
      (c) => c.primaryStatus === "untested" && getEffectiveNeedsData(c, project.checks) === undefined,
    );
    return pickAgentBreakIt(untestedLive);
  }

  // c. Discriminate on competing groups with >= 2 live testable rivals (skipping needsData explanations).
  const discriminate = pickDiscriminating(scope.startsWith("claim:") ? scopedClaims : liveClaims);
  if (discriminate) return discriminate;

  // d. Rivals on live observed/replicated non-explanation claims that no claim (including retired) explains yet.
  const rivals = pickRivals(supportedLive);
  if (rivals) return rivals;

  // e. Attempt optional web search for open needsData gaps BEFORE literature/data-insufficient stops.
  const searchAction = pickWebSearchGapAction(evaluated, scope, attemptedKeys, webSearch);
  if (searchAction) return searchAction;

  // f. One literature pass on surviving live non-retired claims.
  return pickLiterature(scopedClaims);
}

export interface ApplyFullAutoPoliciesOptions {
  onlyChangeIds?: ReadonlySet<string>;
  questionId?: string;
}

/**
 * Applies Full-Auto policy to eligible pending TrackedChanges under the project lock:
 * - accepts validated `add-claim` (marked `reviewState: "unreviewed"`, capped at 6 live claims and max 1 refinement level),
 * - auto-rejects `add-claim` / `reword-claim` with unresolved {{checkId:key}} references,
 * - accepts `reword-claim` on active unreviewed claims only,
 * - accepts `retire-claim` on active unreviewed contradicted claims only,
 * - never mutates scientist-confirmed (pinned) claims and never removes or reclassifies evidence.
 */
export async function applyFullAutoPolicies(
  projectDir: string,
  options?: ApplyFullAutoPoliciesOptions,
): Promise<{
  acceptedChangeIds: string[];
  rejectedUnresolvedIds: string[];
  rejectedPolicyIds: string[];
  evaluated: EvaluatedProject;
}> {
  return withProjectLock(projectDir, async () => {
    let currentProject = await readProject(projectDir);
    const hashes = await readOnDiskCheckHashes(projectDir, currentProject);
    let currentEval = evaluateProject(currentProject, hashes);
    const rawPending = currentProject.trackedChanges.filter(
      (c) => c.status === "pending" && (!options?.onlyChangeIds || options.onlyChangeIds.has(c.id)),
    );
    // Process retire-claim and non-dependent existing-claim changes first so retired contradicted
    // claims free live-claim slots under MAX_FULL_AUTO_LIVE_CLAIMS, then topologically ordered
    // add-claim changes (parents/related findings before dependent hypotheses), and finally
    // reword-claim changes linking to newly added findings via explainsClaimId or relatedClaimIds.
    const pendingAddChanges: TrackedChange[] = [];
    const dependentRewordIds: string[] = [];
    const otherChangeIds: string[] = [];
    for (const change of rawPending) {
      if (change.kind === "add-claim") {
        pendingAddChanges.push(change);
      } else if (
        change.kind === "reword-claim" &&
        (change.proposedExplainsClaimId !== undefined ||
          (change.proposedRelatedClaimIds !== undefined && change.proposedRelatedClaimIds.length > 0))
      ) {
        dependentRewordIds.push(change.id);
      } else {
        otherChangeIds.push(change.id);
      }
    }
    const orderedAddIds = orderPendingAddChangesByDependency(pendingAddChanges).map((c) => c.id);
    const pendingIds = [...otherChangeIds, ...orderedAddIds, ...dependentRewordIds];

    const acceptedChangeIds: string[] = [];
    const rejectedUnresolvedIds: string[] = [];
    const rejectedPolicyIds: string[] = [];
    let projectMutated = false;

    for (const changeId of pendingIds) {
      const change = currentProject.trackedChanges.find((c) => c.id === changeId);
      if (!change || change.status !== "pending") continue;

      if (change.kind === "add-claim") {
        const primaryQuestionId = getNormalizedProjectQuestions(currentProject)[0]?.id ?? DEFAULT_QUESTION_ID;
        const liveCount = currentProject.claims.filter((c) => {
          if (c.retiredAt !== undefined) return false;
          if (options?.questionId === undefined) return true;
          return getClaimQuestionIds(c, primaryQuestionId).includes(options.questionId);
        }).length;
        if (liveCount >= MAX_FULL_AUTO_LIVE_CLAIMS) {
          continue;
        }
        if (change.proposedRefinedFrom !== undefined) {
          const parent = currentProject.claims.find((c) => c.id === change.proposedRefinedFrom);
          // Enforce max 1 refinement level under Full Auto.
          if (!parent || parent.refinedFrom !== undefined) {
            continue;
          }
        }
      }

      try {
        // Delegate consistently to applyDirectRunPolicy so disallowed changes on unpinned findings
        // are rejected while changes targeting pinned findings remain pending for Keep mine / Use this.
        const applied = applyDirectRunPolicy(currentProject, currentEval, {
          onlyChangeIds: new Set([change.id]),
        });
        if (
          applied.acceptedChangeIds.length > 0 ||
          applied.rejectedUnresolvedIds.length > 0 ||
          applied.rejectedPolicyIds.length > 0 ||
          applied.project !== currentProject
        ) {
          if (applied.project !== currentProject) {
            projectMutated = true;
          }
          currentProject = applied.project;
          if (options?.questionId !== undefined && applied.acceptedChangeIds.length > 0) {
            const acceptedAddClaimIds = new Set<string>();
            for (const acceptedId of applied.acceptedChangeIds) {
              const acceptedChg = currentProject.trackedChanges.find((c) => c.id === acceptedId);
              if (acceptedChg && acceptedChg.kind === "add-claim") {
                acceptedAddClaimIds.add(acceptedChg.claimId);
              }
            }
            if (acceptedAddClaimIds.size > 0) {
              let stamped = false;
              const nextClaims = currentProject.claims.map((claim) => {
                if (!acceptedAddClaimIds.has(claim.id)) return claim;
                if (claim.questionIds !== undefined && claim.questionIds.length > 0) return claim;
                stamped = true;
                return { ...claim, questionIds: [options.questionId!] };
              });
              if (stamped) {
                currentProject = { ...currentProject, claims: nextClaims };
              }
            }
          }
          currentEval = evaluateProject(currentProject, hashes);
          acceptedChangeIds.push(...applied.acceptedChangeIds);
          rejectedUnresolvedIds.push(...applied.rejectedUnresolvedIds);
          rejectedPolicyIds.push(...applied.rejectedPolicyIds);
        }
      } catch {
        // Ineligible or conflicting change remains pending for scientist review.
      }
    }

    if (
      projectMutated ||
      acceptedChangeIds.length > 0 ||
      rejectedUnresolvedIds.length > 0 ||
      rejectedPolicyIds.length > 0
    ) {
      await writeProject(projectDir, currentProject);
      const draftPath = await resolveSafeProjectPath(projectDir, DRAFT_MD_FILE, DRAFT_MD_FILE);
      await writeTextAtomic(draftPath, renderDraftMarkdown(currentEval));
    }

    return { acceptedChangeIds, rejectedUnresolvedIds, rejectedPolicyIds, evaluated: currentEval };
  });
}

function idleStatus(): V2AutopilotStatus {
  return {
    isRunning: false,
    runsCompleted: 0,
    maxRuns: 0,
  };
}

export class V2AutopilotController extends EventEmitter {
  private readonly agentRunner: V2AgentRunner;
  private readonly limitsCache: AutopilotLimitsCache | undefined;
  private readonly now: () => number;
  private readonly stopTeardownTimeoutMs: number;
  private readonly searchRunDefaults:
    | Pick<
        StartSearchRunOptions,
        "allowPrivateAddresses" | "lookupHost" | "downloadPaperFn" | "downloadTableFn" | "maxSessionBytes"
      >
    | undefined;
  private readonly activeSessions = new Map<string, ActiveAutopilotSession>();
  private readonly lastStatusByProject = new Map<string, V2AutopilotStatus>();

  constructor(options: V2AutopilotControllerOptions) {
    super();
    this.agentRunner = options.agentRunner;
    this.limitsCache = options.limitsCache;
    this.now = options.now ?? (() => Date.now());
    this.stopTeardownTimeoutMs = options.stopTeardownTimeoutMs ?? STOP_TEARDOWN_TIMEOUT_MS;
    this.searchRunDefaults = options.searchRunDefaults;
  }

  readStatus(projectId: string): V2AutopilotStatus {
    const active = this.activeSessions.get(projectId);
    if (active) {
      return { ...active.status };
    }
    const stored = this.lastStatusByProject.get(projectId);
    return stored ? { ...stored } : idleStatus();
  }

  async waitForCompletion(projectId: string): Promise<V2AutopilotStatus> {
    const active = this.activeSessions.get(projectId);
    if (active) {
      return active.completion;
    }
    return this.readStatus(projectId);
  }

  clearProject(projectId: string): void {
    const active = this.activeSessions.get(projectId);
    if (active) {
      active.cleared = true;
    }
    this.lastStatusByProject.delete(projectId);
  }

  private teardownActiveRun(session: ActiveAutopilotSession): Promise<void> {
    const running = session.activeRun;
    if (!running) {
      return session.teardownPromise ?? Promise.resolve();
    }
    if (session.teardownPromise !== undefined && session.teardownRun === running) {
      return session.teardownPromise;
    }

    session.teardownRun = running;
    const teardown = (async (): Promise<void> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          running.stop().then(
            () => ({ kind: "ok" as const }),
            () => ({ kind: "rejected" as const }),
          ),
          new Promise<{ kind: "timeout" }>((resolve) => {
            timer = setTimeout(() => resolve({ kind: "timeout" }), this.stopTeardownTimeoutMs);
            timer.unref?.();
          }),
        ]);
        if (result.kind === "rejected" || result.kind === "timeout") {
          session.teardownFailed = true;
          session.stopReason = "teardown-failed";
        }
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    })();

    session.teardownPromise = teardown;
    return teardown;
  }

  private signalSessionAbort(session: ActiveAutopilotSession, reason: string, stepLabel: string): void {
    if (!session.abortController.signal.aborted) {
      session.stopReason = session.stopReason ?? reason;
      session.status.currentStep = stepLabel;
      // Signal abort synchronously BEFORE starting teardown so every in-flight check/lookup aborts immediately.
      session.abortController.abort(reason);
      this.emit("changed", session.projectId);
    }
  }

  async start(projectId: string, projectDir: string, config: V2AutopilotConfig): Promise<V2AutopilotStatus> {
    if (this.activeSessions.has(projectId)) {
      throw new Error(`Autopilot is already running for project "${projectId}"`);
    }
    validateAutopilotConfig(config);

    const mode: "guided" | "full-auto" = config.mode ?? "full-auto";
    const runId = `ap-${randomBytes(4).toString("hex")}`;
    const startedAtMs = this.now();
    const deadlineMs = startedAtMs + config.maxDurationMs;

    const abortController = new AbortController();
    const abortPromise = new Promise<void>((resolve) => {
      if (abortController.signal.aborted) {
        resolve();
      } else {
        abortController.signal.addEventListener("abort", () => resolve(), { once: true });
      }
    });

    let resolveCompletion!: (status: V2AutopilotStatus) => void;
    const completion = new Promise<V2AutopilotStatus>((resolve) => {
      resolveCompletion = resolve;
    });

    const status: V2AutopilotStatus = {
      isRunning: true,
      runId,
      scope: config.scope,
      mode,
      startedAt: new Date(startedAtMs).toISOString(),
      deadlineAt: new Date(deadlineMs).toISOString(),
      runsCompleted: 0,
      maxRuns: config.maxRuns,
      currentStep: mode === "full-auto" ? "Initializing Full Auto" : "Initializing autopilot",
    };

    const session: ActiveAutopilotSession = {
      projectId,
      projectDir,
      config: { ...config, mode },
      mode,
      snapshotId: undefined,
      status,
      abortController,
      stopReason: undefined,
      activeRun: undefined,
      teardownRun: undefined,
      teardownPromise: undefined,
      teardownFailed: false,
      cleared: false,
      deadlineTimer: undefined,
      abortPromise,
      completion,
      resolveCompletion,
    };

    // Reserve session slot synchronously BEFORE the first await to prevent duplicate concurrent starts.
    this.activeSessions.set(projectId, session);

    let before: EvaluatedProject;
    try {
      const projectBefore = await readProject(projectDir);
      const beforeHashes = await readOnDiskCheckHashes(projectDir, projectBefore);
      before = evaluateProject(projectBefore, beforeHashes);
    } catch (err) {
      if (this.activeSessions.get(projectId) === session) {
        this.activeSessions.delete(projectId);
      }
      session.resolveCompletion(this.readStatus(projectId));
      throw err;
    }

    // If stop() was called while initialization awaited disk reads, finalize cleanly without starting.
    if (session.abortController.signal.aborted) {
      const finalReason = session.stopReason ?? "stopped-by-user";
      const elapsedMs = Math.max(0, this.now() - startedAtMs);
      const lastBriefing = computeBriefingDiff(before, before, {
        elapsedMs,
        stopReason: finalReason,
      });
      const finalStatus: V2AutopilotStatus = {
        isRunning: false,
        runId,
        scope: config.scope,
        mode,
        startedAt: status.startedAt,
        deadlineAt: status.deadlineAt,
        runsCompleted: 0,
        maxRuns: config.maxRuns,
        stopReason: finalReason,
        lastBriefing,
      };
      session.status = finalStatus;
      if (this.activeSessions.get(projectId) === session) {
        this.activeSessions.delete(projectId);
      }
      if (!session.cleared) {
        const latestUndo = await getLatestUndoableSnapshot(projectDir).catch(() => undefined);
        const persisted = buildPersistedBriefing(before, before, lastBriefing, {
          runId,
          mode,
          stopReason: finalReason,
          runsCompleted: 0,
          elapsedMs,
          undoAvailable: Boolean(latestUndo),
        });
        await writePersistedBriefing(projectDir, persisted).catch(() => {});
        this.lastStatusByProject.set(projectId, { ...finalStatus });
        this.emit("changed", projectId);
      }
      session.resolveCompletion(finalStatus);
      return { ...finalStatus };
    }

    // Take pre-run snapshot BEFORE Full Auto mutates anything.
    if (mode === "full-auto") {
      try {
        const snap = await createFullAutoSnapshot(projectDir, runId, { runKind: "full-auto" });
        session.snapshotId = snap.snapshotId;
      } catch (err) {
        if (this.activeSessions.get(projectId) === session) {
          this.activeSessions.delete(projectId);
        }
        session.resolveCompletion(this.readStatus(projectId));
        throw err;
      }
    }

    const remainingMs = Math.max(1, deadlineMs - this.now());
    session.deadlineTimer = setTimeout(() => {
      this.signalSessionAbort(session, "time-budget-reached", "Time budget reached; stopping active run");
      void this.teardownActiveRun(session);
    }, remainingMs);
    session.deadlineTimer.unref?.();

    this.lastStatusByProject.set(projectId, { ...status });
    this.emit("changed", projectId);

    void this.runLoop(session, before, startedAtMs, deadlineMs).then((finalStatus) => {
      session.resolveCompletion(finalStatus);
    });
    return { ...status };
  }

  async stop(projectId: string): Promise<V2AutopilotStatus> {
    const session = this.activeSessions.get(projectId);
    if (!session) {
      return this.readStatus(projectId);
    }
    this.signalSessionAbort(session, "stopped-by-user", "Stopping autopilot");
    await this.teardownActiveRun(session);
    return session.completion;
  }

  async close(): Promise<void> {
    const projectIds = Array.from(this.activeSessions.keys());
    await Promise.allSettled(projectIds.map((id) => this.stop(id)));
  }

  private resolveSelectedChoice(
    action: Exclude<PlannedAction, { kind: "deterministic-break-it" }>,
    config: V2AutopilotConfig,
  ): { agentProgram: string; model: string } {
    if (action.kind === "break-it") {
      const resolved = this.agentRunner.resolveBreakItChoice(action.claim.claim.authoredBy, config.choice, {
        crossProvider: config.crossProviderBreakIt === true,
      });
      return { agentProgram: resolved.choice.agentProgram, model: resolved.choice.model };
    }
    const resolved = this.agentRunner.resolveProgramChoice(config.choice);
    return { agentProgram: resolved.choice.agentProgram, model: resolved.choice.model };
  }

  private async isProviderQuotaExhausted(
    providerName: string,
    modelName: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (!this.limitsCache) return false;
    const snapshotPromise =
      typeof this.limitsCache.readSnapshot === "function"
        ? this.limitsCache.readSnapshot()
        : typeof this.limitsCache.getSnapshot === "function"
          ? this.limitsCache.getSnapshot()
          : undefined;
    if (!snapshotPromise) return false;
    const snapshot = await raceWithAbort(snapshotPromise, signal);
    if (!snapshot) return false;

    const targetLower = providerName.trim().toLowerCase();
    const provider = snapshot.providers.find((p) => {
      const name = (p.agentProgram ?? p.name ?? "").trim().toLowerCase();
      return name === targetLower;
    });
    if (!provider || provider.status !== "ok") return false;

    const windows = provider.windows ?? provider.buckets ?? [];
    const relevantWindows = windows.filter((w) => bucketAppliesToModel(w, providerName, modelName));
    return relevantWindows.some((w) => typeof w.remainingPercent === "number" && w.remainingPercent <= 0);
  }

  private async runLoop(
    session: ActiveAutopilotSession,
    before: EvaluatedProject,
    startedAtMs: number,
    deadlineMs: number,
  ): Promise<V2AutopilotStatus> {
    const { projectId, projectDir, config, mode } = session;
    const signal = session.abortController.signal;
    const attemptedKeys = new Set<string>();
    const sessionDetRunsByClaimId = new Map<string, number>();
    const activeQuestionId = config.questionId ?? DEFAULT_QUESTION_ID;
    const beforeScoped = filterEvaluatedToQuestion(before, activeQuestionId);
    const hadInitialCompeting = hasCompetingGroups(beforeScoped);
    const authorizedClaimIds = config.scope.startsWith("claim:")
      ? new Set<string>([config.scope.slice("claim:".length)])
      : undefined;

    let consecutiveErrors = 0;
    let lastRunError: string | undefined;
    const initialMaxSessionBytes = Math.max(
      1,
      Math.min(this.searchRunDefaults?.maxSessionBytes ?? MAX_FETCH_SESSION_BYTES, MAX_FETCH_SESSION_BYTES),
    );
    const searchBudget = new FullAutoSearchBudget(
      MAX_FETCH_PAPERS_PER_RUN,
      MAX_FETCH_TABLES_PER_RUN,
      initialMaxSessionBytes,
    );

    try {
      while (!signal.aborted && session.status.runsCompleted < config.maxRuns) {
        if (this.now() >= deadlineMs) {
          this.signalSessionAbort(session, "time-budget-reached", "Time budget reached");
          break;
        }

        const currentProject = await raceWithAbort(readProject(projectDir), signal);
        const currentHashes = await raceWithAbort(readOnDiskCheckHashes(projectDir, currentProject), signal);
        const currentEval = evaluateProject(currentProject, currentHashes);
        const [sources, searchState] = await raceWithAbort(
          Promise.all([
            this.agentRunner.inspectSourcesQuick(projectDir, { fetchedSources: currentProject.fetchedSources ?? [] }),
            readSearchState(projectDir),
          ]),
          signal,
        );
        if (signal.aborted) break;

        const isPapersOnly = isPapersOnlySources(sources);
        const allowWebSearch = config.allowWebSearch !== false && searchState.allowWebSearch === true;
        const webSearchCtx: WebSearchLoopContext = {
          allowWebSearch,
          searchState,
          remainingPapers: searchBudget.remainingPapers,
          remainingTables: searchBudget.remainingTables,
          remainingBytes: searchBudget.remainingBytes,
        };

        const scopedEval = filterEvaluatedToQuestion(currentEval, activeQuestionId);
        const activeQuestionText = getActiveQuestionText(currentProject, activeQuestionId);
        const hasProjectQuestions =
          currentProject.question.trim() !== "" || (currentProject.questions?.length ?? 0) > 0;
        const effectiveQuestionId = hasProjectQuestions ? activeQuestionId : undefined;
        const liveClaims = scopedEval.claims.filter(isLiveClaim);

        if (hasOpenDirectionBrief(currentProject)) {
          if (mode === "guided" || activeQuestionText === "") {
            session.stopReason = "awaiting-user-review";
            break;
          }
          // Full Auto with a typed question auto-applies recommended Focus options and proceeds into intake.
          await raceWithAbort(
            withProjectLock(projectDir, async () => {
              const latestProject = await readProject(projectDir);
              if (!hasOpenDirectionBrief(latestProject) || latestProject.question.trim() === "") {
                return;
              }
              const brief = latestProject.directionBrief!;
              const nowIso = new Date(this.now()).toISOString();
              const nextGuidance: ProjectGuidanceItem[] = [...(latestProject.guidance ?? [])];
              const existingTexts = new Set(nextGuidance.map((g) => g.text.trim().toLowerCase()));
              const existingIds = new Set(nextGuidance.map((g) => g.id));
              const autoAnswers: Record<string, DirectionAnswer> = {};
              for (const q of brief.questions) {
                const chosen = q.options.find((opt) => opt.recommended === true) ?? q.options[0];
                if (!chosen) continue;
                autoAnswers[q.id] = { optionId: chosen.id };
                if (q.effect === "focus") {
                  const text = chosen.label.trim();
                  if (text.length > 0 && !existingTexts.has(text.toLowerCase()) && nextGuidance.length < 50) {
                    let guidanceId = assertValidId(`guid-${randomBytes(4).toString("hex")}`, "guidanceId");
                    while (existingIds.has(guidanceId)) {
                      guidanceId = assertValidId(`guid-${randomBytes(4).toString("hex")}`, "guidanceId");
                    }
                    existingIds.add(guidanceId);
                    existingTexts.add(text.toLowerCase());
                    nextGuidance.push({ id: guidanceId, text, createdAt: nowIso });
                  }
                }
              }
              const resolvedBrief: ProjectDirectionBrief = {
                ...brief,
                status: "applied",
                answers: autoAnswers,
                resolvedBy: "full-auto",
                resolvedAt: nowIso,
              };
              let updated = updateProjectMeta(
                latestProject,
                {
                  directionBrief: resolvedBrief,
                  suggestedQuestions: null,
                },
                nowIso,
              );
              if (nextGuidance.length !== (latestProject.guidance ?? []).length) {
                updated = { ...updated, guidance: nextGuidance };
              }
              await writeProject(projectDir, updated);
              const updatedHashes = await readOnDiskCheckHashes(projectDir, updated);
              const updatedEval = evaluateProject(updated, updatedHashes);
              const draftPath = await resolveSafeProjectPath(projectDir, DRAFT_MD_FILE, DRAFT_MD_FILE);
              await writeTextAtomic(draftPath, renderDraftMarkdown(updatedEval));
            }),
            signal,
          );
          if (signal.aborted) break;
          this.emit("changed", projectId);
          continue;
        }

        let action: PlannedAction | null = null;
        if (liveClaims.length === 0) {
          if (mode === "guided" && currentEval.pendingChanges.length > 0) {
            session.stopReason = "awaiting-user-review";
            break;
          }
          const canRunIntake =
            config.scope === "all" &&
            !attemptedKeys.has("intake") &&
            sources.length > 0 &&
            (activeQuestionText !== "" || (currentProject.suggestedQuestions?.length ?? 0) === 0);
          if (canRunIntake) {
            action = { kind: "intake", key: "intake", label: "Initial source intake" };
          }
          if (!action && currentEval.pendingChanges.length > 0) {
            session.stopReason = "awaiting-user-review";
            break;
          }
        } else if (mode === "full-auto") {
          if (isPapersOnly) {
            action = pickNextPapersOnlyAction(scopedEval, config.scope, sources, attemptedKeys, webSearchCtx);
          } else {
            action = await raceWithAbort(
              pickNextFullAutoAction(
                projectDir,
                scopedEval,
                config.scope,
                attemptedKeys,
                webSearchCtx,
                sessionDetRunsByClaimId,
              ),
              signal,
            );
            if (signal.aborted) break;
          }
        } else {
          action = pickNextAction(scopedEval, config.scope, attemptedKeys);
        }

        if (!action) {
          const hadAnyCompeting = hadInitialCompeting || hasCompetingGroups(scopedEval);
          const competingOutcome = hadAnyCompeting ? classifyCompetingOutcome(scopedEval) : "no-competing-groups";
          const allObservedHaveBreakIt = areObservedClaimsChecked(scopedEval, config.scope);
          const hasOpenNeedsData = liveClaims.some((c) => getEffectiveNeedsData(c, currentProject.checks) !== undefined);

          if (session.status.runsCompleted === 0 && lastRunError !== undefined) {
            session.stopReason = `error: ${lastRunError}`;
          } else if (
            (hadAnyCompeting && competingOutcome === "data-insufficient") ||
            (isPapersOnly && hasOpenNeedsData)
          ) {
            session.stopReason = "data-insufficient";
          } else if (config.stopWhen === "data-insufficient" && attemptedKeys.size > 0) {
            session.stopReason = "data-insufficient";
          } else if (
            hadAnyCompeting &&
            (competingOutcome === "unresolved" || competingOutcome === "not-separable")
          ) {
            session.stopReason = "not-separable";
          } else if (hadAnyCompeting && competingOutcome === "none-survived" && config.stopWhen === "separated") {
            session.stopReason = "none-survived";
          } else if (
            hadAnyCompeting &&
            competingOutcome === "one-supported-survivor" &&
            config.stopWhen === "separated" &&
            (isPapersOnly || allObservedHaveBreakIt)
          ) {
            session.stopReason = "one-supported-survivor";
          } else if (isPapersOnly && (attemptedKeys.has("papers-comparison") || session.status.runsCompleted > 0)) {
            session.stopReason = "papers-synthesized";
          } else {
            session.stopReason = "no-further-actions";
          }
          break;
        }

        // Strict pre-launch deadline and abort check.
        if (signal.aborted || this.now() >= deadlineMs) {
          if (!signal.aborted) {
            this.signalSessionAbort(session, "time-budget-reached", "Time budget reached");
          }
          break;
        }

        const remainingCheckBudget = Math.max(0, config.maxRuns - session.status.runsCompleted);
        if (remainingCheckBudget <= 0) {
          session.stopReason = "run-budget-reached";
          break;
        }

        // Execute zero-LLM deterministic Break-It directly without consuming LLM provider quota.
        if (action.kind === "deterministic-break-it") {
          attemptedKeys.add(action.key);
          const detClaimId = action.claim.claim.id;
          sessionDetRunsByClaimId.set(detClaimId, (sessionDetRunsByClaimId.get(detClaimId) ?? 0) + 1);
          session.status.currentStep = action.label;
          this.emit("changed", projectId);

          try {
            // Await runDeterministicBreakIt directly (passing signal + deadlineMs) so abort kills the
            // subprocess cleanly and settles BEFORE session teardown/finalization/undo (no late commits).
            await this.agentRunner.runDeterministicBreakIt(
              projectDir,
              detClaimId,
              {
                mode: "deterministic",
                deterministicKind: action.planned.kind,
                sourceFile: action.planned.sourceFile,
                params: action.planned.params,
                targetCheckId: action.targetCheckId,
                ...(action.supersedesCheckId !== undefined ? { supersedesCheckId: action.supersedesCheckId } : {}),
              },
              {
                actor: "agent",
                expectedTargetRunHash: action.expectedTargetRunHash,
                signal,
                deadlineMs,
              },
            );
          } catch (err) {
            if (err instanceof SessionAbortedError || err instanceof CheckAbortedError || signal.aborted) {
              break;
            }
            const errMsg = err instanceof Error ? err.message : String(err);
            if (err instanceof DeterministicBreakItConflictError) {
              console.warn(
                `[autopilot] deterministic Break-It conflict (${err.code}) on ${detClaimId} (${action.planned.kind}): ${errMsg}`,
              );
              if (err.code === "target-check-changed") {
                // Allow clean replanning against the updated target check on the next iteration.
                attemptedKeys.delete(action.key);
              }
            } else {
              console.warn(
                `[autopilot] deterministic Break-It error on ${detClaimId} (${action.planned.kind}): ${errMsg}`,
              );
            }
            consecutiveErrors += 1;
            lastRunError = errMsg;
            session.status.currentStep = `Check error: ${errMsg}`;
            this.emit("changed", projectId);
            if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
              session.stopReason = `error: ${errMsg}`;
              break;
            }
            continue;
          }

          if (signal.aborted) break;
          consecutiveErrors = 0;
          session.status.runsCompleted = Math.min(config.maxRuns, session.status.runsCompleted + 1);
          this.emit("changed", projectId);

          if (session.status.runsCompleted >= config.maxRuns) {
            session.stopReason = "run-budget-reached";
            break;
          }
          continue;
        }

        // Fresh disk re-check immediately before any web search so a mid-run Web toggle OFF is honored immediately.
        if (action.kind === "search") {
          const freshSearchState = await raceWithAbort(readSearchState(projectDir), signal);
          if (signal.aborted) break;
          if (config.allowWebSearch === false || freshSearchState.allowWebSearch !== true) {
            continue;
          }
        }

        const selected = this.resolveSelectedChoice(action, config);
        if (await this.isProviderQuotaExhausted(selected.agentProgram, selected.model, signal)) {
          session.stopReason = "provider-quota-exhausted";
          break;
        }

        // Re-check deadline/abort (and persisted Web toggle for searches) after quota check right before launching an agent run.
        if (signal.aborted || this.now() >= deadlineMs) {
          if (!signal.aborted) {
            this.signalSessionAbort(session, "time-budget-reached", "Time budget reached");
          }
          break;
        }
        if (action.kind === "search") {
          const freshSearchStateBeforeLaunch = await raceWithAbort(readSearchState(projectDir), signal);
          if (signal.aborted) break;
          if (config.allowWebSearch === false || freshSearchStateBeforeLaunch.allowWebSearch !== true) {
            continue;
          }
        }

        attemptedKeys.add(action.key);
        session.status.currentStep = action.label;
        this.emit("changed", projectId);

        let actionAuthorizedClaimIds = authorizedClaimIds;
        if (
          action.kind === "discriminate" &&
          authorizedClaimIds !== undefined &&
          action.claim.claim.competingGroupId !== undefined
        ) {
          const groupId = action.claim.claim.competingGroupId;
          actionAuthorizedClaimIds = new Set<string>(authorizedClaimIds);
          for (const candidate of liveClaims) {
            if (candidate.claim.competingGroupId === groupId) {
              actionAuthorizedClaimIds.add(candidate.claim.id);
            }
          }
        }

        const actionAllowedExistingClaimIds: ReadonlySet<string> | undefined =
          effectiveQuestionId !== undefined
            ? new Set<string>(liveClaims.map((c) => c.claim.id))
            : undefined;

        const controlOpts = {
          signal,
          deadlineMs,
          maxCheckExecutions: remainingCheckBudget,
          ...(actionAuthorizedClaimIds !== undefined ? { authorizedClaimIds: actionAuthorizedClaimIds } : {}),
          ...(actionAllowedExistingClaimIds !== undefined
            ? { allowedExistingClaimIds: actionAllowedExistingClaimIds }
            : {}),
        };

        const budgetBeforeStep = {
          remainingBytes: searchBudget.remainingBytes,
          downloadedPapers: searchBudget.downloadedPapers,
          downloadedTables: searchBudget.downloadedTables,
        };

        const progressivelyAppliedChangeIds = new Set<string>();
        const onWorkerIngested = async (workerIngestion: IngestAgentProposalResult): Promise<void> => {
          if (signal.aborted) return;
          if (mode === "full-auto" && workerIngestion.addedChangeIds.length > 0) {
            const unapplied = workerIngestion.addedChangeIds.filter((id) => !progressivelyAppliedChangeIds.has(id));
            if (unapplied.length > 0) {
              for (const id of unapplied) {
                progressivelyAppliedChangeIds.add(id);
              }
              await applyFullAutoPolicies(projectDir, {
                onlyChangeIds: new Set(unapplied),
                ...(effectiveQuestionId !== undefined ? { questionId: effectiveQuestionId } : {}),
              });
            }
          }
          if (!signal.aborted) {
            this.emit("changed", projectId);
          }
        };

        let launchPromise: Promise<V2LaunchedRun>;
        if (action.kind === "intake") {
          if (activeQuestionText !== "" && sources.length > 0) {
            launchPromise = this.agentRunner.startOrchestratedIntakeRun(projectId, projectDir, config.choice, {
              signal,
              deadlineMs,
              ...(effectiveQuestionId !== undefined ? { questionId: effectiveQuestionId } : {}),
              ...(actionAuthorizedClaimIds !== undefined ? { authorizedClaimIds: actionAuthorizedClaimIds } : {}),
              ...(actionAllowedExistingClaimIds !== undefined
                ? { allowedExistingClaimIds: actionAllowedExistingClaimIds }
                : {}),
              onWorkerIngested,
            });
          } else {
            launchPromise = this.agentRunner.startIntakeRun(projectId, projectDir, config.choice, {
              ...controlOpts,
              ...(effectiveQuestionId !== undefined ? { questionId: effectiveQuestionId } : {}),
            });
          }
        } else if (action.kind === "planned-tests") {
          launchPromise = this.agentRunner.startOrchestratedAskRun(
            projectId,
            projectDir,
            `Execute the planned tests for "${action.claim.claim.id}": ${action.claim.renderedText}`,
            {
              claimId: action.claim.claim.id,
              kind: "ask",
              ...(effectiveQuestionId !== undefined ? { questionId: effectiveQuestionId } : {}),
              ...(config.choice !== undefined ? { choice: config.choice } : {}),
              onWorkerIngested,
              ...controlOpts,
            },
          );
        } else if (action.kind === "papers-comparison") {
          launchPromise = this.agentRunner.startPapersComparisonRun(projectId, projectDir, {
            ...(effectiveQuestionId !== undefined ? { questionId: effectiveQuestionId } : {}),
            ...(config.choice !== undefined ? { choice: config.choice } : {}),
            ...controlOpts,
          });
        } else if (action.kind === "search") {
          launchPromise = this.agentRunner.startSearchRun(projectId, projectDir, {
            claimId: action.claim.claim.id,
            ...(effectiveQuestionId !== undefined ? { questionId: effectiveQuestionId } : {}),
            ...(action.query !== undefined && action.query.trim().length > 0 ? { query: action.query } : {}),
            kind: action.searchKind,
            requirePersistedWebSearch: true,
            ...(this.searchRunDefaults ?? {}),
            maxPapers: searchBudget.remainingPapers,
            maxTables: searchBudget.remainingTables,
            maxSessionBytes: searchBudget.remainingBytes,
            sessionBudget: searchBudget,
            ...(config.choice !== undefined ? { choice: config.choice } : {}),
            ...controlOpts,
          });
        } else if (action.kind === "break-it") {
          launchPromise = this.agentRunner.startBreakItRun(
            projectId,
            projectDir,
            action.claim.claim.id,
            config.choice,
            {
              crossProvider: config.crossProviderBreakIt === true,
              ...(effectiveQuestionId !== undefined ? { questionId: effectiveQuestionId } : {}),
              ...controlOpts,
            },
          );
        } else if (action.kind === "rivals") {
          launchPromise = this.agentRunner.startRivalsRun(
            projectId,
            projectDir,
            action.claim.claim.id,
            config.choice,
            {
              ...(effectiveQuestionId !== undefined ? { questionId: effectiveQuestionId } : {}),
              ...controlOpts,
            },
          );
        } else if (action.kind === "discriminate") {
          const groupId = action.claim.claim.competingGroupId ?? action.claim.claim.id;
          const rivalIds =
            action.claim.claim.competingGroupId !== undefined
              ? liveClaims
                  .filter(
                    (c) =>
                      c.claim.competingGroupId === action.claim.claim.competingGroupId &&
                      getEffectiveNeedsData(c, currentProject.checks) === undefined &&
                      !c.predicates.D,
                  )
                  .map((c) => c.claim.id)
              : [action.claim.claim.id];
          launchPromise = this.agentRunner.startAskRun(
            projectId,
            projectDir,
            `Design and run a discriminating check that separates competing hypotheses in group "${groupId}" (claims: ${rivalIds.join(", ")}; targeting "${action.claim.claim.id}").`,
            {
              claimId: action.claim.claim.id,
              kind: "ask",
              ...(effectiveQuestionId !== undefined ? { questionId: effectiveQuestionId } : {}),
              ...(config.choice !== undefined ? { choice: config.choice } : {}),
              ...controlOpts,
            },
          );
        } else {
          launchPromise = this.agentRunner.startLiteratureRun(projectId, projectDir, {
            claimId: action.claim.claim.id,
            ...(effectiveQuestionId !== undefined ? { questionId: effectiveQuestionId } : {}),
            ...(config.choice !== undefined ? { choice: config.choice } : {}),
            ...controlOpts,
          });
        }

        // Attach a late-stop safeguard in case abort wins the race before launchPromise resolves.
        launchPromise.then(
          (lateLaunched) => {
            if (signal.aborted && session.activeRun !== lateLaunched) {
              void lateLaunched.stop().catch(() => {});
            }
          },
          () => {},
        );

        const launched = await raceWithAbort(launchPromise, signal);
        session.activeRun = launched;
        session.teardownRun = undefined;
        session.teardownPromise = undefined;

        if (signal.aborted) {
          await this.teardownActiveRun(session);
          session.activeRun = undefined;
          break;
        }

        const raceOutcome = await Promise.race([
          launched.done.then((outcome) => ({ kind: "finished" as const, outcome })),
          session.abortPromise.then(() => ({ kind: "aborted" as const })),
        ]);

        if (raceOutcome.kind === "aborted" || signal.aborted) {
          await this.teardownActiveRun(session);
          session.activeRun = undefined;
          break;
        }

        session.activeRun = undefined;
        const outcome = raceOutcome.outcome;

        // Rely directly on the shared sessionBudget debited during download; only fall back to
        // searchSummary accounting if a mocked startSearchRun did not mutate sessionBudget at all.
        if (action.kind === "search") {
          const budgetMutatedByRunner =
            searchBudget.remainingBytes !== budgetBeforeStep.remainingBytes ||
            searchBudget.downloadedPapers !== budgetBeforeStep.downloadedPapers ||
            searchBudget.downloadedTables !== budgetBeforeStep.downloadedTables;
          if (!budgetMutatedByRunner) {
            const summary = outcome.searchSummary;
            const allDownloadedPaths = new Set<string>([
              ...(summary?.keptFetchedFiles ?? []),
              ...(summary?.discardedFetchedFiles ?? []),
              ...(outcome.keptFetchedFiles ?? []),
              ...(outcome.ingestion?.keptFetchedFiles ?? []),
            ]);
            let summaryPapers = 0;
            let summaryTables = 0;
            for (const relPath of allDownloadedPaths) {
              if (relPath.toLowerCase().endsWith(".pdf")) {
                summaryPapers += 1;
              } else {
                summaryTables += 1;
              }
            }
            const summaryBytesRaw =
              (summary as { bytesDownloaded?: unknown; downloadedBytes?: unknown } | undefined)?.bytesDownloaded ??
              (summary as { downloadedBytes?: unknown } | undefined)?.downloadedBytes;
            const summaryBytes =
              typeof summaryBytesRaw === "number" && Number.isFinite(summaryBytesRaw) && summaryBytesRaw > 0
                ? summaryBytesRaw
                : 0;
            searchBudget.reconcileStep(budgetBeforeStep, {
              bytes: summaryBytes,
              papers: summaryPapers,
              tables: summaryTables,
            });
          }
        }

        if (outcome.stopped) {
          if (action.kind === "search" && !signal.aborted) {
            const afterSearchState = await raceWithAbort(readSearchState(projectDir), signal);
            if (afterSearchState.allowWebSearch !== true) {
              continue;
            }
          }
          break;
        }

        if (outcome.error !== undefined && outcome.ingestion === undefined) {
          consecutiveErrors += 1;
          lastRunError = outcome.error;
          session.status.currentStep = `Run error: ${outcome.error}`;
          this.emit("changed", projectId);
          if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
            session.stopReason = `error: ${outcome.error}`;
            break;
          }
          continue;
        }

        consecutiveErrors = 0;
        const executedChecks = outcome.executedCheckCount ?? outcome.ingestion?.executedCheckCount ?? 0;
        const budgetConsumed = outcome.kind === "orchestrate" ? 1 : Math.max(1, executedChecks);
        session.status.runsCompleted = Math.min(config.maxRuns, session.status.runsCompleted + budgetConsumed);
        this.emit("changed", projectId);

        // Apply Full Auto direct policy ONLY to changes created during THIS step (never pre-existing or already-applied changes).
        const stepAddedChangeIds = (outcome.ingestion?.addedChangeIds ?? []).filter(
          (id) => !progressivelyAppliedChangeIds.has(id),
        );
        if (mode === "full-auto" && stepAddedChangeIds.length > 0) {
          const applied = await raceWithAbort(
            applyFullAutoPolicies(projectDir, {
              onlyChangeIds: new Set(stepAddedChangeIds),
              ...(effectiveQuestionId !== undefined ? { questionId: effectiveQuestionId } : {}),
            }),
            signal,
          );
          if (signal.aborted) break;
          if (
            applied.acceptedChangeIds.length > 0 ||
            applied.rejectedUnresolvedIds.length > 0 ||
            applied.rejectedPolicyIds.length > 0
          ) {
            this.emit("changed", projectId);
          }
        }

        const [postProject, postSearchState] = await raceWithAbort(
          Promise.all([readProject(projectDir), readSearchState(projectDir)]),
          signal,
        );
        const [postSources, postHashes] = await raceWithAbort(
          Promise.all([
            this.agentRunner.inspectSourcesQuick(projectDir, { fetchedSources: postProject.fetchedSources ?? [] }),
            readOnDiskCheckHashes(projectDir, postProject),
          ]),
          signal,
        );
        const postEval = evaluateProject(postProject, postHashes);
        const postScopedEval = filterEvaluatedToQuestion(postEval, activeQuestionId);
        const postLiveClaims = postScopedEval.claims.filter(isLiveClaim);
        const postIsPapersOnly = isPapersOnlySources(postSources);
        const postAllowWebSearch = config.allowWebSearch !== false && postSearchState.allowWebSearch === true;
        const postWebSearchCtx: WebSearchLoopContext = {
          allowWebSearch: postAllowWebSearch,
          searchState: postSearchState,
          remainingPapers: searchBudget.remainingPapers,
          remainingTables: searchBudget.remainingTables,
          remainingBytes: searchBudget.remainingBytes,
        };

        if (postLiveClaims.length === 0 && postEval.pendingChanges.length > 0) {
          session.stopReason = "awaiting-user-review";
          break;
        }

        if (config.stopWhen === "separated" || config.stopWhen === "data-insufficient") {
          const hadAnyCompeting = hadInitialCompeting || hasCompetingGroups(postScopedEval);
          if (hadAnyCompeting) {
            const competingOutcome = classifyCompetingOutcome(postScopedEval);
            const allObservedHaveBreakIt = areObservedClaimsChecked(postScopedEval, config.scope);
            if (config.stopWhen === "separated" && competingOutcome === "none-survived") {
              session.stopReason = "none-survived";
              break;
            }
            if (competingOutcome === "data-insufficient" && (postIsPapersOnly || allObservedHaveBreakIt)) {
              const nextWork =
                mode === "full-auto"
                  ? postIsPapersOnly
                    ? pickNextPapersOnlyAction(postScopedEval, config.scope, postSources, attemptedKeys, postWebSearchCtx)
                    : await raceWithAbort(
                        pickNextFullAutoAction(projectDir, postScopedEval, config.scope, attemptedKeys, postWebSearchCtx),
                        signal,
                      )
                  : null;
              if (signal.aborted) break;
              if (!nextWork || nextWork.kind === "literature") {
                session.stopReason = "data-insufficient";
                break;
              }
            }
            if (
              config.stopWhen === "separated" &&
              competingOutcome === "one-supported-survivor" &&
              (postIsPapersOnly || allObservedHaveBreakIt)
            ) {
              const nextWork =
                mode === "full-auto"
                  ? postIsPapersOnly
                    ? pickNextPapersOnlyAction(postScopedEval, config.scope, postSources, attemptedKeys, postWebSearchCtx)
                    : await raceWithAbort(
                        pickNextFullAutoAction(projectDir, postScopedEval, config.scope, attemptedKeys, postWebSearchCtx),
                        signal,
                      )
                  : null;
              if (signal.aborted) break;
              const isRedundantRivalOnSeparatedClaim =
                nextWork?.kind === "rivals" && nextWork.claim.claim.competingGroupId !== undefined;
              if (!nextWork || nextWork.kind === "literature" || isRedundantRivalOnSeparatedClaim) {
                session.stopReason = "one-supported-survivor";
                break;
              }
            }
          }
        }

        if (session.status.runsCompleted >= config.maxRuns) {
          session.stopReason = "run-budget-reached";
          break;
        }
      }
    } catch (err) {
      if (!(err instanceof SessionAbortedError) && !signal.aborted) {
        session.stopReason = session.stopReason ?? `error: ${err instanceof Error ? err.message : String(err)}`;
      }
    } finally {
      if (session.deadlineTimer !== undefined) {
        clearTimeout(session.deadlineTimer);
        session.deadlineTimer = undefined;
      }
      if (session.activeRun) {
        await this.teardownActiveRun(session);
        session.activeRun = undefined;
      } else if (session.teardownPromise !== undefined) {
        await session.teardownPromise;
      }

      const finalReason = session.teardownFailed
        ? "teardown-failed"
        : (session.stopReason ?? (signal.aborted ? "stopped-by-user" : "completed"));
      const elapsedMs = Math.max(0, this.now() - startedAtMs);

      let after: EvaluatedProject;
      try {
        const finalProject = await readProject(projectDir);
        const finalHashes = await readOnDiskCheckHashes(projectDir, finalProject);
        after = evaluateProject(finalProject, finalHashes);
      } catch {
        after = before;
      }

      const lastBriefing = computeBriefingDiff(before, after, {
        elapsedMs,
        stopReason: finalReason,
      });

      if (!session.cleared) {
        try {
          if (mode === "full-auto" && session.snapshotId !== undefined) {
            const delta = await inspectRunDiskDelta(projectDir, session.snapshotId);
            if (!delta.consumed) {
              if (delta.hasDiskDelta) {
                // Omit sessionFetchedFiles so finalizeFullAutoSnapshot derives all newly added
                // sources/fetched/ files from disk.
                await finalizeFullAutoSnapshot(projectDir, session.snapshotId);
              } else {
                // No-op Full Auto session: discard unfinalized snapshot so the previous run's Undo stays intact.
                await discardUnfinalizedSnapshot(projectDir, session.snapshotId);
              }
            }
          }
          const latestUndo = await getLatestUndoableSnapshot(projectDir).catch(() => undefined);
          const persistedBriefing = buildPersistedBriefing(before, after, lastBriefing, {
            ...(session.status.runId !== undefined ? { runId: session.status.runId } : {}),
            mode,
            stopReason: finalReason,
            runsCompleted: session.status.runsCompleted,
            elapsedMs,
            undoAvailable: Boolean(latestUndo),
            ...(latestUndo !== undefined ? { snapshotId: latestUndo.snapshotId } : {}),
          });
          await writePersistedBriefing(projectDir, persistedBriefing);
        } catch (briefingErr) {
          console.warn("[v2/autopilot] Failed to finalize snapshot or persist briefing:", briefingErr);
        }
      }

      const finalStatus: V2AutopilotStatus = {
        isRunning: false,
        runId: session.status.runId,
        scope: session.status.scope,
        mode,
        startedAt: session.status.startedAt,
        deadlineAt: session.status.deadlineAt,
        runsCompleted: session.status.runsCompleted,
        maxRuns: session.status.maxRuns,
        stopReason: finalReason,
        lastBriefing,
      };

      session.status = finalStatus;
      if (this.activeSessions.get(projectId) === session) {
        this.activeSessions.delete(projectId);
      }
      if (!session.cleared) {
        this.lastStatusByProject.set(projectId, { ...finalStatus });
        this.emit("changed", projectId);
      }
    }

    return { ...session.status };
  }
}
