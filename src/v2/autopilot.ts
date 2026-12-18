// Scoped Autopilot Controller (Guided & Full Auto modes) with hard wall-clock deadlines,
// run budgets, quota checks, deterministic Break-It first, cross-provider Break-It,
// rival generation, project snapshots, and persisted plain-language briefings.

import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { V2AgentRunner, V2LaunchedRun } from "./agent-runner.ts";
import type {
  V2AutopilotConfig,
  V2AutopilotScope,
  V2AutopilotStatus,
  V2AutopilotStopWhen,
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
import { renderDraftMarkdown } from "./draft-renderer.ts";
import { evaluateProject } from "./evaluator.ts";
import { createFullAutoSnapshot, finalizeFullAutoSnapshot, getLatestUndoableSnapshot } from "./snapshot.ts";
import {
  assertSafeRelativePath,
  assertValidId,
  readOnDiskCheckHashes,
  readProject,
  resolveSafeProjectPath,
  sha256Text,
  withProjectLock,
  writeProject,
} from "./store.ts";
import {
  acceptChangeForFullAuto,
  computeBriefingDiff,
  isFullAutoAcceptable,
} from "./tracked-changes.ts";
import type { Check, DraftProject, EvaluatedClaim, EvaluatedProject } from "./types.ts";

export const MIN_AUTOPILOT_DURATION_MS = 1_000;
export const MAX_AUTOPILOT_DURATION_MS = 12 * 3_600_000;
export const MIN_AUTOPILOT_RUNS = 1;
export const MAX_AUTOPILOT_RUNS = 50;
export const STOP_TEARDOWN_TIMEOUT_MS = 5_000;
export const MAX_FULL_AUTO_LIVE_CLAIMS = 6;
const MAX_CONSECUTIVE_ERRORS = 2;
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
}

type PlannedAction =
  | { kind: "intake"; key: "intake"; label: string }
  | {
      kind: "deterministic-break-it";
      claim: EvaluatedClaim;
      planned: PlannedBreakIt;
      key: string;
      label: string;
    }
  | { kind: "break-it"; claim: EvaluatedClaim; key: string; label: string }
  | { kind: "rivals"; claim: EvaluatedClaim; key: string; label: string }
  | { kind: "discriminate"; claim: EvaluatedClaim; key: string; label: string }
  | { kind: "literature"; claim: EvaluatedClaim; key: string; label: string };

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

function claimHasMatchingCheckHashes(
  evaluatedClaim: EvaluatedClaim,
  project: DraftProject,
  scriptHash: string,
  paramsHash: string,
): boolean {
  for (const link of evaluatedClaim.claim.evidence) {
    const check = Object.hasOwn(project.checks, link.checkId) ? project.checks[link.checkId] : undefined;
    if (!check?.lastRun) continue;
    if (check.lastRun.scriptHash === scriptHash && check.lastRun.paramsHash === paramsHash) {
      return true;
    }
  }
  return false;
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
    if (allMembers.length < 2) continue;
    const liveMembers = allMembers.filter(isLiveClaim);
    competingGroupCount += 1;

    const needsDataLive = liveMembers.filter((c) => c.claim.needsData !== undefined);
    const testableLive = liveMembers.filter((c) => c.claim.needsData === undefined);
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
    if (item.claim.needsData !== undefined) continue;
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
  const liveClaims = evaluated.claims.filter(isLiveClaim);

  const pickBreakIt = (candidates: readonly EvaluatedClaim[]): PlannedAction | null => {
    for (const claim of candidates) {
      if (claim.claim.needsData !== undefined) continue;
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
      if (claim.claim.needsData !== undefined) continue;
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
      if (claim.claim.needsData !== undefined) continue;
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

async function pickDeterministicBreakItForClaims(
  projectDir: string,
  evaluated: EvaluatedProject,
  candidates: readonly EvaluatedClaim[],
  attemptedKeys: ReadonlySet<string>,
  profileCache: Map<string, CsvProfile | null>,
): Promise<PlannedAction | null> {
  const project = evaluated.project;
  for (const claim of candidates) {
    if (!isLiveClaim(claim) || claim.claim.needsData !== undefined) continue;
    if (claim.primaryStatus !== "observed" && claim.primaryStatus !== "replicated") continue;

    const supportingChecks: Check[] = [];
    const seenCheckIds = new Set<string>();
    for (const checkId of claim.supportingCheckIds) {
      if (seenCheckIds.has(checkId)) continue;
      seenCheckIds.add(checkId);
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

      const plannedList = planDeterministicBreakIts(design, profile);
      for (const planned of plannedList) {
        let hashes: { scriptHash: string; paramsHash: string };
        try {
          hashes = computeDeterministicBreakItHashes(planned);
        } catch {
          continue;
        }
        const key = `det-break-it:${claim.claim.id}:${hashes.scriptHash}:${hashes.paramsHash}`;
        if (attemptedKeys.has(key)) continue;
        if (claimHasMatchingCheckHashes(claim, project, hashes.scriptHash, hashes.paramsHash)) {
          continue;
        }
        return {
          kind: "deterministic-break-it",
          claim,
          planned,
          key,
          label: `Deterministic check: ${planned.label}`,
        };
      }
    }
  }
  return null;
}

async function pickNextFullAutoAction(
  projectDir: string,
  evaluated: EvaluatedProject,
  scope: V2AutopilotScope,
  attemptedKeys: ReadonlySet<string>,
): Promise<PlannedAction | null> {
  const liveClaims = evaluated.claims.filter(isLiveClaim);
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
    (c) => (c.primaryStatus === "observed" || c.primaryStatus === "replicated") && c.claim.needsData === undefined,
  );

  const pickAgentBreakIt = (candidates: readonly EvaluatedClaim[]): PlannedAction | null => {
    for (const claim of candidates) {
      if (claim.claim.needsData !== undefined) continue;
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
      if (claim.claim.needsData !== undefined) continue;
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
      if (claim.claim.needsData !== undefined) continue;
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

  // a. Deterministic Break-It first on live observed/replicated claims with valid design.
  const detBreakIt = await pickDeterministicBreakItForClaims(
    projectDir,
    evaluated,
    supportedLive,
    attemptedKeys,
    profileCache,
  );
  if (detBreakIt) return detBreakIt;

  // b. Cross-provider Agent Break-It on live observed/replicated claims not yet agent-stress-tested.
  const agentBreakIt = pickAgentBreakIt(supportedLive);
  if (agentBreakIt) return agentBreakIt;

  if (scope === "break-it") {
    const untestedLive = scopedClaims.filter(
      (c) => c.primaryStatus === "untested" && c.claim.needsData === undefined,
    );
    return pickAgentBreakIt(untestedLive);
  }

  // c. Rivals on live observed/replicated non-explanation claims that no claim (including retired) explains yet.
  const rivals = pickRivals(supportedLive);
  if (rivals) return rivals;

  // d. Discriminate on competing groups with >= 2 live testable rivals (skipping needsData explanations).
  const discriminate = pickDiscriminating(scope.startsWith("claim:") ? scopedClaims : liveClaims);
  if (discriminate) return discriminate;

  // e. One literature pass on surviving live non-retired claims.
  return pickLiterature(scopedClaims);
}

/**
 * Applies Full-Auto policy to eligible pending TrackedChanges under the project lock:
 * - accepts `add-claim` (marked `reviewState: "unreviewed"`, capped at 6 live claims and max 1 refinement level),
 * - accepts `reword-claim` on active unreviewed claims only,
 * - accepts `retire-claim` on active unreviewed contradicted claims only,
 * - never mutates scientist-confirmed claims and never removes or reclassifies evidence.
 */
export async function applyFullAutoPolicies(projectDir: string): Promise<{
  acceptedChangeIds: string[];
  evaluated: EvaluatedProject;
}> {
  return withProjectLock(projectDir, async () => {
    let currentProject = await readProject(projectDir);
    const hashes = await readOnDiskCheckHashes(projectDir, currentProject);
    let currentEval = evaluateProject(currentProject, hashes);
    const pendingIds = currentProject.trackedChanges
      .filter((c) => c.status === "pending")
      .map((c) => c.id);

    const acceptedChangeIds: string[] = [];

    for (const changeId of pendingIds) {
      const change = currentProject.trackedChanges.find((c) => c.id === changeId);
      if (!change || change.status !== "pending") continue;

      if (change.kind === "add-claim") {
        const liveCount = currentProject.claims.filter((c) => c.retiredAt === undefined).length;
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

      if (!isFullAutoAcceptable(change, currentEval)) {
        continue;
      }

      try {
        // Always pass a fresh EvaluatedProject computed from the exact currentProject reference.
        const nextProject = acceptChangeForFullAuto(currentProject, change.id, currentEval);
        currentProject = nextProject;
        currentEval = evaluateProject(currentProject, hashes);
        acceptedChangeIds.push(change.id);
      } catch {
        // Ineligible or conflicting change remains pending for scientist review.
      }
    }

    if (acceptedChangeIds.length > 0) {
      await writeProject(projectDir, currentProject);
      const draftPath = await resolveSafeProjectPath(projectDir, DRAFT_MD_FILE, DRAFT_MD_FILE);
      await writeTextAtomic(draftPath, renderDraftMarkdown(currentEval));
    }

    return { acceptedChangeIds, evaluated: currentEval };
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
  private readonly activeSessions = new Map<string, ActiveAutopilotSession>();
  private readonly lastStatusByProject = new Map<string, V2AutopilotStatus>();

  constructor(options: V2AutopilotControllerOptions) {
    super();
    this.agentRunner = options.agentRunner;
    this.limitsCache = options.limitsCache;
    this.now = options.now ?? (() => Date.now());
    this.stopTeardownTimeoutMs = options.stopTeardownTimeoutMs ?? STOP_TEARDOWN_TIMEOUT_MS;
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

    const mode: "guided" | "full-auto" = config.mode ?? "guided";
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
        const snap = await createFullAutoSnapshot(projectDir, runId);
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
        crossProvider: config.crossProviderBreakIt ?? true,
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
    const hadInitialCompeting = hasCompetingGroups(before);
    const authorizedClaimIds = config.scope.startsWith("claim:")
      ? new Set<string>([config.scope.slice("claim:".length)])
      : undefined;

    let consecutiveErrors = 0;
    let lastRunError: string | undefined;

    try {
      while (!signal.aborted && session.status.runsCompleted < config.maxRuns) {
        if (this.now() >= deadlineMs) {
          this.signalSessionAbort(session, "time-budget-reached", "Time budget reached");
          break;
        }

        let currentProject = await raceWithAbort(readProject(projectDir), signal);
        let currentHashes = await raceWithAbort(readOnDiskCheckHashes(projectDir, currentProject), signal);
        let currentEval = evaluateProject(currentProject, currentHashes);
        if (signal.aborted) break;

        let liveClaims = currentEval.claims.filter(isLiveClaim);

        // In Full Auto, auto-accept any eligible pre-existing pending changes before deciding next action.
        if (mode === "full-auto" && liveClaims.length === 0 && currentEval.pendingChanges.length > 0) {
          const applied = await raceWithAbort(applyFullAutoPolicies(projectDir), signal);
          if (signal.aborted) break;
          if (applied.acceptedChangeIds.length > 0) {
            currentEval = applied.evaluated;
            currentProject = currentEval.project;
            liveClaims = currentEval.claims.filter(isLiveClaim);
            this.emit("changed", projectId);
          }
        }

        let action: PlannedAction | null = null;
        if (liveClaims.length === 0) {
          if (mode === "guided" && currentEval.pendingChanges.length > 0) {
            session.stopReason = "awaiting-user-review";
            break;
          }
          if (config.scope === "all" && !attemptedKeys.has("intake")) {
            const sources = await raceWithAbort(this.agentRunner.inspectSourcesQuick(projectDir), signal);
            if (signal.aborted) break;
            if (sources.length > 0) {
              action = { kind: "intake", key: "intake", label: "Initial source intake" };
            }
          }
          if (!action && currentEval.pendingChanges.length > 0) {
            session.stopReason = "awaiting-user-review";
            break;
          }
        } else if (mode === "full-auto") {
          action = await raceWithAbort(
            pickNextFullAutoAction(projectDir, currentEval, config.scope, attemptedKeys),
            signal,
          );
          if (signal.aborted) break;
        } else {
          action = pickNextAction(currentEval, config.scope, attemptedKeys);
        }

        if (!action) {
          const hadAnyCompeting = hadInitialCompeting || hasCompetingGroups(currentEval);
          const competingOutcome = hadAnyCompeting ? classifyCompetingOutcome(currentEval) : "no-competing-groups";
          const allObservedHaveBreakIt = areObservedClaimsChecked(currentEval, config.scope);

          if (session.status.runsCompleted === 0 && lastRunError !== undefined) {
            session.stopReason = `error: ${lastRunError}`;
          } else if (hadAnyCompeting && competingOutcome === "data-insufficient") {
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
            allObservedHaveBreakIt
          ) {
            session.stopReason = "one-supported-survivor";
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
          session.status.currentStep = action.label;
          this.emit("changed", projectId);

          try {
            // Await runDeterministicBreakIt directly (passing signal + deadlineMs) so abort kills the
            // subprocess cleanly and settles BEFORE session teardown/finalization/undo (no late commits).
            await this.agentRunner.runDeterministicBreakIt(
              projectDir,
              action.claim.claim.id,
              {
                mode: "deterministic",
                deterministicKind: action.planned.kind,
                sourceFile: action.planned.sourceFile,
                params: action.planned.params,
              },
              {
                actor: "agent",
                signal,
                deadlineMs,
              },
            );
          } catch (err) {
            if (err instanceof SessionAbortedError || err instanceof CheckAbortedError || signal.aborted) {
              break;
            }
            const errMsg = err instanceof Error ? err.message : String(err);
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

        const selected = this.resolveSelectedChoice(action, config);
        if (await this.isProviderQuotaExhausted(selected.agentProgram, selected.model, signal)) {
          session.stopReason = "provider-quota-exhausted";
          break;
        }

        // Re-check deadline/abort after quota check right before launching an agent run.
        if (signal.aborted || this.now() >= deadlineMs) {
          if (!signal.aborted) {
            this.signalSessionAbort(session, "time-budget-reached", "Time budget reached");
          }
          break;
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

        const controlOpts = {
          signal,
          deadlineMs,
          maxCheckExecutions: remainingCheckBudget,
          ...(actionAuthorizedClaimIds !== undefined ? { authorizedClaimIds: actionAuthorizedClaimIds } : {}),
        };

        let launchPromise: Promise<V2LaunchedRun>;
        if (action.kind === "intake") {
          launchPromise = this.agentRunner.startIntakeRun(projectId, projectDir, config.choice, controlOpts);
        } else if (action.kind === "break-it") {
          launchPromise = this.agentRunner.startBreakItRun(
            projectId,
            projectDir,
            action.claim.claim.id,
            config.choice,
            {
              crossProvider: config.crossProviderBreakIt ?? true,
              ...controlOpts,
            },
          );
        } else if (action.kind === "rivals") {
          launchPromise = this.agentRunner.startRivalsRun(
            projectId,
            projectDir,
            action.claim.claim.id,
            config.choice,
            controlOpts,
          );
        } else if (action.kind === "discriminate") {
          const groupId = action.claim.claim.competingGroupId ?? action.claim.claim.id;
          const rivalIds =
            action.claim.claim.competingGroupId !== undefined
              ? liveClaims
                  .filter(
                    (c) =>
                      c.claim.competingGroupId === action.claim.claim.competingGroupId &&
                      c.claim.needsData === undefined &&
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
              ...(config.choice !== undefined ? { choice: config.choice } : {}),
              ...controlOpts,
            },
          );
        } else {
          launchPromise = this.agentRunner.startLiteratureRun(projectId, projectDir, {
            claimId: action.claim.claim.id,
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

        if (outcome.stopped) {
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
        const budgetConsumed = Math.max(1, executedChecks);
        session.status.runsCompleted = Math.min(config.maxRuns, session.status.runsCompleted + budgetConsumed);
        this.emit("changed", projectId);

        // Apply Full Auto policies after every agent step in Full Auto mode.
        if (mode === "full-auto") {
          const applied = await raceWithAbort(applyFullAutoPolicies(projectDir), signal);
          if (signal.aborted) break;
          if (applied.acceptedChangeIds.length > 0) {
            this.emit("changed", projectId);
          }
        }

        const postProject = await raceWithAbort(readProject(projectDir), signal);
        const postHashes = await raceWithAbort(readOnDiskCheckHashes(projectDir, postProject), signal);
        const postEval = evaluateProject(postProject, postHashes);
        const postLiveClaims = postEval.claims.filter(isLiveClaim);

        if (postLiveClaims.length === 0 && postEval.pendingChanges.length > 0) {
          session.stopReason = "awaiting-user-review";
          break;
        }

        if (config.stopWhen === "separated" || config.stopWhen === "data-insufficient") {
          const hadAnyCompeting = hadInitialCompeting || hasCompetingGroups(postEval);
          if (hadAnyCompeting) {
            const competingOutcome = classifyCompetingOutcome(postEval);
            const allObservedHaveBreakIt = areObservedClaimsChecked(postEval, config.scope);
            if (config.stopWhen === "separated" && competingOutcome === "none-survived") {
              session.stopReason = "none-survived";
              break;
            }
            if (competingOutcome === "data-insufficient" && allObservedHaveBreakIt) {
              const nextWork =
                mode === "full-auto"
                  ? await raceWithAbort(
                      pickNextFullAutoAction(projectDir, postEval, config.scope, attemptedKeys),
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
              allObservedHaveBreakIt
            ) {
              const nextWork =
                mode === "full-auto"
                  ? await raceWithAbort(
                      pickNextFullAutoAction(projectDir, postEval, config.scope, attemptedKeys),
                      signal,
                    )
                  : null;
              if (signal.aborted) break;
              if (!nextWork || nextWork.kind === "literature") {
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
            await finalizeFullAutoSnapshot(projectDir, session.snapshotId);
          }
          const latestUndo = await getLatestUndoableSnapshot(projectDir).catch(() => undefined);
          const persistedBriefing = buildPersistedBriefing(before, after, lastBriefing, {
            ...(session.status.runId !== undefined ? { runId: session.status.runId } : {}),
            mode,
            stopReason: finalReason,
            runsCompleted: session.status.runsCompleted,
            elapsedMs,
            undoAvailable: Boolean(latestUndo),
            ...(session.snapshotId !== undefined ? { snapshotId: session.snapshotId } : {}),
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
