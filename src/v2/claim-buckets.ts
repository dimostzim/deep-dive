// Browser-safe unified live-claim bucketing and per-check measured-data eligibility helpers.
// Imported by V2Home, DraftDocument, draft-renderer, briefing, server-routes, evaluator, and export-runner
// so every live finding is counted and labeled identically across all surfaces.

import { classifyInputFileKindByExtension } from "./tabular-format.ts";
import type {
  Check,
  CheckFreshness,
  DraftProject,
  EvaluatedClaim,
  InputFileKind,
} from "./types.ts";

export type DisplayClaimBucket =
  | "replicated"
  | "supported"
  | "reported"
  | "fragile"
  | "rejected"
  | "needsRerun"
  | "needsConfirmation"
  | "papersDisagree"
  | "needsData"
  | "inconclusive"
  | "untested";

export const DISPLAY_CLAIM_BUCKETS: readonly DisplayClaimBucket[] = [
  "replicated",
  "supported",
  "reported",
  "fragile",
  "rejected",
  "needsRerun",
  "needsConfirmation",
  "papersDisagree",
  "needsData",
  "inconclusive",
  "untested",
];

export const DISPLAY_CLAIM_BUCKET_LABELS: Readonly<Record<DisplayClaimBucket, string>> = {
  replicated: "Replicated",
  supported: "Supported",
  reported: "Reported",
  fragile: "Fragile",
  rejected: "Rejected",
  needsRerun: "Needs rerun",
  needsConfirmation: "Needs confirmation",
  papersDisagree: "Papers disagree",
  needsData: "Needs data",
  inconclusive: "Inconclusive",
  untested: "Untested",
};

export const WORDING_EDIT_STALE_REASON =
  "Claim wording was edited after linked evidence ran; confirm wording matches current evidence";

export function createEmptyDisplayStatusCounts(): Record<DisplayClaimBucket, number> {
  return {
    replicated: 0,
    supported: 0,
    reported: 0,
    fragile: 0,
    rejected: 0,
    needsRerun: 0,
    needsConfirmation: 0,
    papersDisagree: 0,
    needsData: 0,
    inconclusive: 0,
    untested: 0,
  };
}

/**
 * Returns true if a single check is eligible to confer measured-data support or replication:
 * - kind === "data"
 * - evidenceSourceKind === "measured" (or omitted on legacy checks)
 * - non-empty declaredInputs with matching non-empty hashes in lastRun.inputHashes
 * - at least one declared input has verified kind "tabular" or "binary-data"
 *   (falling back conservatively to extension classification on legacy checks lacking inputFileKinds)
 */
export function isEligibleMeasuredDataCheck(check: Check): boolean {
  if (check.kind !== "data") return false;
  if (check.evidenceSourceKind !== undefined && check.evidenceSourceKind !== "measured") {
    return false;
  }
  if (!Array.isArray(check.declaredInputs) || check.declaredInputs.length === 0) {
    return false;
  }
  const inputHashes = check.lastRun?.inputHashes;
  if (!inputHashes) {
    return false;
  }
  const recordedKinds = check.lastRun?.inputFileKinds;
  let hasDataFile = false;

  for (const input of check.declaredInputs) {
    const hash = Object.hasOwn(inputHashes, input) ? inputHashes[input] : undefined;
    if (typeof hash !== "string" || hash.trim().length === 0) {
      return false;
    }
    const kind: InputFileKind =
      recordedKinds !== undefined && Object.hasOwn(recordedKinds, input)
        ? recordedKinds[input]!
        : classifyInputFileKindByExtension(input);
    if (kind === "tabular" || kind === "binary-data") {
      hasDataFile = true;
    }
  }

  return hasDataFile;
}

export function getEffectiveNeedsDataForClaim(
  evaluated: EvaluatedClaim,
  checks?: Readonly<Record<string, Check>>,
): string | undefined {
  const direct = evaluated.claim.needsData?.trim();
  if (direct !== undefined && direct !== "") return direct;
  if (checks === undefined) return undefined;
  const clearedSnapshots = evaluated.claim.needsDataClearedSnapshots;
  const clearedIds = evaluated.claim.needsDataClearedCheckIds;
  const clearedSet = clearedIds !== undefined && clearedIds.length > 0 ? new Set(clearedIds) : undefined;
  const superseded = new Set(evaluated.supersededCheckIds ?? []);
  for (const link of evaluated.claim.evidence) {
    if (superseded.has(link.checkId)) continue;
    if (!Object.hasOwn(checks, link.checkId)) continue;
    const check = checks[link.checkId];
    const candidate = check?.result?.needsData?.trim();
    if (candidate === undefined || candidate === "") continue;
    if (clearedSnapshots !== undefined && Object.hasOwn(clearedSnapshots, link.checkId)) {
      const currentSnapshot = `${check?.lastRun?.resultHash ?? ""}|${candidate}`;
      if (clearedSnapshots[link.checkId] === currentSnapshot) continue;
    } else if (clearedSnapshots === undefined && clearedSet?.has(link.checkId)) {
      continue;
    }
    return candidate;
  }
  return undefined;
}

function isDraftProjectLike(
  value: DraftProject | Readonly<Record<string, Check>>,
): value is DraftProject {
  return (
    typeof value === "object" &&
    value !== null &&
    "checks" in value &&
    "claims" in value &&
    Array.isArray((value as DraftProject).claims)
  );
}

function hasOverridingMeasuredDataFallback(
  evaluated: EvaluatedClaim,
  checks?: Readonly<Record<string, Check>>,
): boolean {
  if (evaluated.measuredDataK !== undefined && evaluated.measuredDataK >= 1) {
    return true;
  }
  if (checks !== undefined) {
    for (const id of [...evaluated.supportingCheckIds, ...evaluated.contradictingCheckIds]) {
      const check = Object.hasOwn(checks, id) ? checks[id] : undefined;
      if (check !== undefined && isEligibleMeasuredDataCheck(check)) {
        return true;
      }
    }
    return false;
  }
  const passageIds = new Set<string>([
    ...(evaluated.supportingPassageCheckIds ?? []),
    ...(evaluated.contradictingPassageCheckIds ?? []),
  ]);
  for (const id of evaluated.supportingCheckIds) {
    if (!passageIds.has(id)) return true;
  }
  for (const id of evaluated.contradictingCheckIds) {
    if (!passageIds.has(id)) return true;
  }
  return false;
}

function isWordingConfirmationOnlyStale(evaluated: EvaluatedClaim): boolean {
  if (evaluated.needsWordingConfirmation !== true) {
    return false;
  }
  if (evaluated.brokenValueRefs.length > 0) {
    return false;
  }
  return evaluated.staleReasons.every((reason) => reason === WORDING_EDIT_STALE_REASON);
}

/**
 * Classifies one live (non-retired) evaluated claim into exactly one canonical DisplayClaimBucket
 * following the v1.4 status precedence table.
 */
export function classifyLiveClaimBucket(
  evaluated: EvaluatedClaim,
  projectOrChecks?: DraftProject | Readonly<Record<string, Check>>,
  _checkFreshness?: Readonly<Record<string, CheckFreshness>>,
): DisplayClaimBucket {
  const checks =
    projectOrChecks === undefined
      ? undefined
      : isDraftProjectLike(projectOrChecks)
        ? projectOrChecks.checks
        : projectOrChecks;

  // Priority 1: Rejected (D = true)
  if (evaluated.primaryStatus === "contradicted") {
    return "rejected";
  }

  // Priority 2: Papers disagree (takes precedence over staleness / paper-only D when no eligible measured data settles it)
  if (
    evaluated.hasPapersDisagree === true ||
    (evaluated.hasPapersDisagree === undefined &&
      evaluated.hasPassageDisagreement === true &&
      !hasOverridingMeasuredDataFallback(evaluated, checks))
  ) {
    return "papersDisagree";
  }

  // Priority 3: Stale (Needs rerun vs Needs confirmation)
  if (evaluated.primaryStatus === "stale") {
    return isWordingConfirmationOnlyStale(evaluated) ? "needsConfirmation" : "needsRerun";
  }

  // Priority 4: Fragile (S && F)
  if (evaluated.primaryStatus === "fragile") {
    return "fragile";
  }

  // Priority 5: Replicated (measuredDataK >= 2 && R)
  if (evaluated.primaryStatus === "replicated") {
    if (evaluated.measuredDataK !== undefined) {
      if (evaluated.measuredDataK >= 2) return "replicated";
      if (evaluated.measuredDataK >= 1) return "supported";
      return "reported";
    }
    return "replicated";
  }

  // Priority 6 & 7: Supported (measuredDataK >= 1) vs Reported (passage support only)
  if (evaluated.primaryStatus === "observed") {
    if (evaluated.supportMode === "reported") {
      return "reported";
    }
    if (evaluated.measuredDataK !== undefined) {
      return evaluated.measuredDataK >= 1 ? "supported" : "reported";
    }
    if (checks !== undefined && evaluated.supportingCheckIds.length > 0) {
      const anyData = evaluated.supportingCheckIds.some((id) => {
        const c = Object.hasOwn(checks, id) ? checks[id] : undefined;
        return c !== undefined && isEligibleMeasuredDataCheck(c);
      });
      return anyData ? "supported" : "reported";
    }
    return "supported";
  }

  // Remaining untested states (Spec §2.3):
  // Priority 8: Explicit needsData gap with no decisive evidence (takes precedence over Inconclusive)
  if (getEffectiveNeedsDataForClaim(evaluated, checks) !== undefined) {
    return "needsData";
  }

  // Priority 9: Completed inconclusive primary/replication measured data check displays as Inconclusive.
  if (evaluated.hasInconclusiveData === true) {
    return "inconclusive";
  }

  // Priority 10: Untested (no decisive primary check, failed primary check, or auxiliary-only checks)
  return "untested";
}

/**
 * Counts every live (non-retired) evaluated claim exactly once across all DisplayClaimBuckets.
 */
export function countLiveClaimBuckets(
  evaluatedClaims: readonly EvaluatedClaim[],
  projectOrChecks?: DraftProject | Readonly<Record<string, Check>>,
  checkFreshness?: Readonly<Record<string, CheckFreshness>>,
): Record<DisplayClaimBucket, number> {
  const counts = createEmptyDisplayStatusCounts();
  for (const claim of evaluatedClaims) {
    if (claim.claim.retiredAt !== undefined) continue;
    const bucket = classifyLiveClaimBucket(claim, projectOrChecks, checkFreshness);
    counts[bucket] += 1;
  }
  return counts;
}
