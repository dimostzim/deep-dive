// Deterministic six-predicate evaluator, freshness checker, and status lattice for Deep Dive v2.

import { collectSharedCompetingBoundaries, gradeIntervalPredictionBrowser } from "./draft-renderer.ts";
import { classifyDataRelation, computeMaxDisjointClique, extractCheckRelationMeta } from "./independence.ts";
import { parseValueRefs, resolveClaimText } from "./live-values.ts";
import { isCorruptCheckPlaceholder } from "./store.ts";
import type {
  Check,
  CheckFreshness,
  CheckVerdict,
  Claim,
  ClaimEvidenceLink,
  ClaimPredicates,
  ClaimPrimaryStatus,
  DraftProject,
  EvaluatedClaim,
  EvaluatedProject,
  MetricInterval,
  MetricPrediction,
  OnDiskCheckHashes,
} from "./types.ts";

function toTrimmedSet(values: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const raw of values) {
    const trimmed = raw.trim();
    if (trimmed.length > 0) out.add(trimmed);
  }
  return out;
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

export function evaluateCheckFreshness(check: Check, onDisk?: OnDiskCheckHashes): CheckFreshness {
  const reasons: string[] = [];

  if (check.verdict === "stale") {
    reasons.push("Check verdict is explicitly marked stale");
  }

  if (isCorruptCheckPlaceholder(check)) {
    return {
      checkId: check.id,
      isStale: true,
      isCorrupt: true,
      reasons: ["Check file is unreadable (corrupt check.json)"],
    };
  }

  if (check.kind === "data") {
    if (check.verdict !== "failed") {
      if (!check.lastRun) {
        reasons.push("Data check is missing a lastRun record");
      } else {
        if (check.lastRun.exitCode !== 0) {
          reasons.push("Non-zero lastRun.exitCode cannot produce a valid non-failed verdict");
        }
        const dataUnitHashes = toTrimmedSet(check.dataUnit.inputHashes);
        const lastRunHashes = toTrimmedSet(Object.values(check.lastRun.inputHashes));
        if (!setsEqual(dataUnitHashes, lastRunHashes)) {
          reasons.push("dataUnit.inputHashes does not match lastRun.inputHashes");
        }
      }
      if (!check.result) {
        reasons.push("Data check is missing a result payload");
      } else if (check.verdict !== "stale" && check.result.verdict !== check.verdict) {
        reasons.push(`Check verdict ("${check.verdict}") disagrees with result verdict ("${check.result.verdict}")`);
      }
    }

    if (onDisk?.resultMatchesCached === false) {
      reasons.push("Cached check.result does not match on-disk out/result.json");
    }

    if (check.lastRun && onDisk) {
      if (onDisk.scriptHash === undefined) {
        reasons.push("Check script file is missing on disk");
      } else if (onDisk.scriptHash !== check.lastRun.scriptHash) {
        reasons.push("Check script hash does not match lastRun.scriptHash");
      }

      if (onDisk.paramsHash === undefined) {
        reasons.push("Check params.json is missing on disk");
      } else if (onDisk.paramsHash !== check.lastRun.paramsHash) {
        reasons.push("Check params.json hash does not match lastRun.paramsHash");
      }

      if (check.verdict !== "failed" || check.lastRun.resultHash !== "") {
        if (onDisk.resultHash === undefined) {
          reasons.push("Check out/result.json is missing on disk");
        } else if (onDisk.resultHash !== check.lastRun.resultHash) {
          reasons.push("Check out/result.json hash does not match lastRun.resultHash");
        }
      }

      const checkedInputs = new Set<string>();
      for (const input of check.declaredInputs) {
        checkedInputs.add(input);
        const recorded = Object.hasOwn(check.lastRun.inputHashes, input) ? check.lastRun.inputHashes[input] : undefined;
        const current = Object.hasOwn(onDisk.sourceHashes, input) ? onDisk.sourceHashes[input] : undefined;
        if (recorded === undefined) {
          reasons.push(`Declared input "${input}" is missing from lastRun.inputHashes`);
        } else if (current === undefined) {
          reasons.push(`Declared input "${input}" is missing on disk`);
        } else if (current !== recorded) {
          reasons.push(`Declared input "${input}" hash changed on disk`);
        }
      }

      for (const [input, recorded] of Object.entries(check.lastRun.inputHashes)) {
        if (checkedInputs.has(input)) continue;
        const current = Object.hasOwn(onDisk.sourceHashes, input) ? onDisk.sourceHashes[input] : undefined;
        if (current === undefined) {
          reasons.push(`Recorded input "${input}" is missing on disk`);
        } else if (current !== recorded) {
          reasons.push(`Recorded input "${input}" hash changed on disk`);
        }
      }
    }
  } else if (check.kind === "passage") {
    if (!check.passage) {
      reasons.push("Passage check is missing passage evidence");
    } else if (onDisk) {
      const current = Object.hasOwn(onDisk.sourceHashes, check.passage.sourceFile)
        ? onDisk.sourceHashes[check.passage.sourceFile]
        : undefined;
      if (current === undefined) {
        reasons.push(`Passage source "${check.passage.sourceFile}" is missing on disk`);
      } else if (current !== check.passage.sourceHash) {
        reasons.push(`Passage source "${check.passage.sourceFile}" hash changed on disk`);
      }

      const declaredInputs = new Set<string>(check.declaredInputs);
      declaredInputs.add(check.passage.sourceFile);
      const currentDeclaredHashes = new Set<string>();
      for (const input of declaredInputs) {
        const currentHash = Object.hasOwn(onDisk.sourceHashes, input) ? onDisk.sourceHashes[input] : undefined;
        if (currentHash === undefined) {
          if (input !== check.passage.sourceFile) {
            reasons.push(`Declared input "${input}" is missing on disk`);
          }
        } else {
          currentDeclaredHashes.add(currentHash);
        }
      }

      const recordedInputHashes = toTrimmedSet(check.dataUnit.inputHashes);
      if (recordedInputHashes.size === 0 || !setsEqual(recordedInputHashes, currentDeclaredHashes)) {
        reasons.push("Passage declaredInputs hashes on disk do not match check.dataUnit.inputHashes");
      }
    }
  }

  return {
    checkId: check.id,
    isStale: reasons.length > 0,
    reasons,
  };
}

export { collectSharedCompetingBoundaries };

export function gradeIntervalPrediction(
  interval: MetricInterval,
  prediction: MetricPrediction,
  sharedBoundaryValues?: ReadonlySet<number>,
): "supports" | "contradicts" | "inconclusive" {
  return gradeIntervalPredictionBrowser(interval, prediction, sharedBoundaryValues);
}

/**
 * Returns true if two predictions on the same metric overlap (either share an open interval,
 * or one is a point interval contained within the other). Ranges that meet only at a shared
 * boundary point (e.g. (-Inf, 0] and [0, +Inf)) cleanly partition the metric and do not overlap.
 */
export function predictionsOverlap(a: MetricPrediction, b: MetricPrediction): boolean {
  if (a.metric !== b.metric) {
    return false;
  }
  const aLow = a.low ?? -Infinity;
  const aHigh = a.high ?? Infinity;
  const bLow = b.low ?? -Infinity;
  const bHigh = b.high ?? Infinity;
  const overlapLow = Math.max(aLow, bLow);
  const overlapHigh = Math.min(aHigh, bHigh);
  if (overlapLow < overlapHigh) {
    return true;
  }
  if (overlapLow === overlapHigh) {
    return aLow === aHigh || bLow === bHigh;
  }
  return false;
}

export function effectiveVerdict(
  check: Check,
  link: ClaimEvidenceLink,
  sharedBoundaryValues?: ReadonlySet<number>,
): CheckVerdict {
  if (check.kind === "data" && link.predicts !== undefined) {
    if (check.verdict === "failed" || check.verdict === "stale") {
      return check.verdict;
    }
    const intervals = check.result?.intervals;
    const interval =
      intervals !== undefined && Object.hasOwn(intervals, link.predicts.metric)
        ? intervals[link.predicts.metric]
        : undefined;
    if (!interval) {
      return "inconclusive";
    }
    return gradeIntervalPrediction(interval, link.predicts, sharedBoundaryValues);
  }
  if (link.direction === "opposite") {
    if (check.verdict === "supports") return "contradicts";
    if (check.verdict === "contradicts") return "supports";
  }
  return check.verdict;
}

function collectRefinedAncestorEvidenceIds(claim: Claim, project: DraftProject): string[] {
  if (claim.refinedFrom === undefined && (claim.refinedFromCheckIds === undefined || claim.refinedFromCheckIds.length === 0)) {
    return [];
  }
  const claimsById = new Map(project.claims.map((c) => [c.id, c]));
  const ancestorCheckIds = new Set<string>(claim.refinedFromCheckIds ?? []);
  const visited = new Set<string>([claim.id]);
  let cursor = claim.refinedFrom;

  while (cursor !== undefined && !visited.has(cursor)) {
    visited.add(cursor);
    const parent = claimsById.get(cursor);
    if (!parent) {
      break;
    }
    for (const link of parent.evidence) {
      if (link.role !== "context") {
        ancestorCheckIds.add(link.checkId);
      }
    }
    for (const savedId of parent.refinedFromCheckIds ?? []) {
      ancestorCheckIds.add(savedId);
    }
    cursor = parent.refinedFrom;
  }

  return Array.from(ancestorCheckIds);
}

function isDisjointFromAllAncestors(
  candidate: Check,
  ancestorCheckIds: readonly string[],
  checks: Readonly<Record<string, Check>>,
): boolean {
  for (const parentCheckId of ancestorCheckIds) {
    const parentCheck = Object.hasOwn(checks, parentCheckId) ? checks[parentCheckId] : undefined;
    if (!parentCheck) {
      // Missing parent check cannot be proven disjoint; conservatively block HARKed support.
      return false;
    }
    const rel = classifyDataRelation(
      candidate.dataUnit,
      parentCheck.dataUnit,
      extractCheckRelationMeta(candidate),
      extractCheckRelationMeta(parentCheck),
    );
    if (rel.relation !== "disjoint") {
      return false;
    }
  }
  return true;
}

interface PassageSourceIdentity {
  sourceFile: string;
  sourceHash: string;
}

function normalizePassageSourceIdentity(check: Check): PassageSourceIdentity | undefined {
  if (!check.passage) return undefined;
  return {
    sourceFile: check.passage.sourceFile.trim().replace(/\\/g, "/"),
    sourceHash: check.passage.sourceHash.trim().toLowerCase(),
  };
}

function hasCrossSourcePassageDisagreement(
  supporting: readonly PassageSourceIdentity[],
  contradicting: readonly PassageSourceIdentity[],
): boolean {
  for (const sup of supporting) {
    for (const con of contradicting) {
      if (sup.sourceFile === con.sourceFile) continue;
      if (sup.sourceHash.length > 0 && con.sourceHash.length > 0 && sup.sourceHash === con.sourceHash) continue;
      return true;
    }
  }
  return false;
}

export function computePrimaryStatus(predicates: ClaimPredicates): ClaimPrimaryStatus {
  if (predicates.D) return "contradicted";
  if (predicates.T) return "stale";
  if (predicates.S && predicates.F) return "fragile";
  if (predicates.S && predicates.K >= 2 && predicates.R) return "replicated";
  if (predicates.S) return "observed";
  return "untested";
}

function evaluateSingleClaim(
  claim: Claim,
  project: DraftProject,
  checkFreshness: Readonly<Record<string, CheckFreshness>>,
  staleCheckIds: ReadonlySet<string>,
): EvaluatedClaim {
  const { renderedText, bindings, brokenRefs } = resolveClaimText(claim, project.checks, staleCheckIds);
  const parsedRefs = parseValueRefs(claim.text);
  const referencedCheckIds = new Set(parsedRefs.refs.map((ref) => ref.checkId));

  const supportingChecks: Check[] = [];
  const fallbackSupportingDataChecks: Check[] = [];
  const executedCheckIds: string[] = [];
  const seenExecutedCheckIds = new Set<string>();
  const contradictingCheckIds: string[] = [];
  const supportingPassageCheckIds: string[] = [];
  const contradictingPassageCheckIds: string[] = [];
  const supportingPassageSources: PassageSourceIdentity[] = [];
  const contradictingPassageSources: PassageSourceIdentity[] = [];
  const refinedSupportBlockedCheckIds: string[] = [];
  const breakItSummaries: string[] = [];
  const staleReasons: string[] = [];
  const refinedAncestorCheckIds = collectRefinedAncestorEvidenceIds(claim, project);

  for (const broken of brokenRefs) {
    staleReasons.push(`Broken live value reference: ${broken}`);
  }

  let hasDirectContradiction = false;
  let hasFragility = false;
  let hasInconclusiveData = false;
  let hasRelevantStaleOrFailedRef = brokenRefs.length > 0;
  const hasPrimaryOrReplicationLink = claim.evidence.some(
    (e) => e.role === "primary" || e.role === "replication",
  );

  let anyValidControlPassed = false;
  let anyValidControlFailed = false;

  let allBreakItsHealthy = true;
  let anyValidBreakItSupports = false;

  for (const link of claim.evidence) {
    const check = Object.hasOwn(project.checks, link.checkId) ? project.checks[link.checkId] : undefined;
    const isCoreRole = link.role === "primary" || link.role === "replication" || link.role === "control";

    if (!check) {
      if (isCoreRole) {
        hasRelevantStaleOrFailedRef = true;
        staleReasons.push(`Linked ${link.role} check "${link.checkId}" does not exist`);
      }
      if (link.role === "break-it") {
        allBreakItsHealthy = false;
      }
      continue;
    }

    if (isCorruptCheckPlaceholder(check)) {
      hasRelevantStaleOrFailedRef = true;
      staleReasons.push(`Linked ${link.role} check "${link.checkId}" is unreadable (corrupt check.json)`);
      if (link.role === "break-it") {
        allBreakItsHealthy = false;
      }
      continue;
    }

    const freshness = Object.hasOwn(checkFreshness, check.id) ? checkFreshness[check.id] : undefined;
    const isStale = freshness ? freshness.isStale : check.verdict === "stale";
    const isFailed = check.verdict === "failed";
    const isValid = !isStale && !isFailed;
    if (
      !isFailed &&
      !(check.kind === "passage" && check.verdict === "inconclusive") &&
      !seenExecutedCheckIds.has(check.id)
    ) {
      seenExecutedCheckIds.add(check.id);
      executedCheckIds.push(check.id);
    }
    const sharedBoundaries =
      link.predicts !== undefined
        ? collectSharedCompetingBoundaries(claim, link.predicts.metric, project.claims)
        : undefined;
    const verdict = effectiveVerdict(check, link, sharedBoundaries);

    if (isCoreRole && isStale) {
      hasRelevantStaleOrFailedRef = true;
      for (const reason of freshness?.reasons ?? ["Check is stale"]) {
        staleReasons.push(`${check.id}: ${reason}`);
      }
    }

    if ((link.role === "primary" || link.role === "replication") && isFailed && referencedCheckIds.has(check.id)) {
      hasRelevantStaleOrFailedRef = true;
      staleReasons.push(`${check.id}: Referenced ${link.role} check failed`);
    }

    if (check.kind === "passage" && isValid) {
      const passageSource = normalizePassageSourceIdentity(check);
      if (verdict === "supports") {
        supportingPassageCheckIds.push(check.id);
        if (passageSource) supportingPassageSources.push(passageSource);
      } else if (verdict === "contradicts") {
        contradictingPassageCheckIds.push(check.id);
        if (passageSource) contradictingPassageSources.push(passageSource);
      }
    }

    if (isValid && check.kind === "data" && verdict === "inconclusive") {
      hasInconclusiveData = true;
    }

    if (link.role === "primary" || link.role === "replication") {
      if (isValid && verdict === "supports") {
        if (
          refinedAncestorCheckIds.length > 0 &&
          !isDisjointFromAllAncestors(check, refinedAncestorCheckIds, project.checks)
        ) {
          refinedSupportBlockedCheckIds.push(check.id);
        } else {
          supportingChecks.push(check);
        }
      } else if (isValid && verdict === "contradicts") {
        hasDirectContradiction = true;
        contradictingCheckIds.push(check.id);
      }
    } else if (link.role === "context" && check.kind === "data" && isValid) {
      if (!hasPrimaryOrReplicationLink && verdict === "contradicts") {
        hasDirectContradiction = true;
        contradictingCheckIds.push(check.id);
      }
    } else if (link.role === "control") {
      if (isValid && verdict === "supports") {
        anyValidControlPassed = true;
      } else if (isValid && verdict === "contradicts") {
        anyValidControlFailed = true;
        hasFragility = true;
        if (check.refutesClaimOnFailure === true) {
          hasDirectContradiction = true;
          contradictingCheckIds.push(check.id);
        }
      }
    } else if (link.role === "break-it") {
      const summary = check.result?.summary ?? check.summary;
      if (summary.trim().length > 0) {
        breakItSummaries.push(summary);
      }
      if (isStale || isFailed) {
        allBreakItsHealthy = false;
      } else {
        if (verdict === "supports") {
          anyValidBreakItSupports = true;
        } else if (verdict === "fragile") {
          hasFragility = true;
        } else if (verdict === "contradicts") {
          hasDirectContradiction = true;
          contradictingCheckIds.push(check.id);
        }
      }
    }

    // When a claim has no primary/replication link, any valid non-stale supporting data check
    // (context, control, or break-it) counts as single-dataset measured support without inflating K.
    if (
      !hasPrimaryOrReplicationLink &&
      link.role !== "primary" &&
      link.role !== "replication" &&
      check.kind === "data" &&
      isValid &&
      verdict === "supports"
    ) {
      if (
        refinedAncestorCheckIds.length > 0 &&
        !isDisjointFromAllAncestors(check, refinedAncestorCheckIds, project.checks)
      ) {
        refinedSupportBlockedCheckIds.push(check.id);
      } else {
        fallbackSupportingDataChecks.push(check);
      }
    }
  }

  if (supportingChecks.length === 0 && fallbackSupportingDataChecks.length > 0) {
    supportingChecks.push(fallbackSupportingDataChecks[0]!);
  }

  const clique = computeMaxDisjointClique(supportingChecks);
  const supportingDataChecks = supportingChecks.filter((c) => c.kind === "data");
  const measuredDataK =
    supportingDataChecks.length === supportingChecks.length
      ? clique.K
      : computeMaxDisjointClique(supportingDataChecks).K;
  const controlPassed: boolean | null = anyValidControlFailed ? false : anyValidControlPassed ? true : null;

  const predicates: ClaimPredicates = {
    S: supportingChecks.length >= 1,
    K: clique.K,
    D: hasDirectContradiction,
    F: hasFragility,
    T: hasRelevantStaleOrFailedRef,
    R: allBreakItsHealthy && (!project.requireBreakItForReplication || anyValidBreakItSupports),
  };

  const hasPassageDisagreement =
    supportingPassageCheckIds.length > 0 &&
    contradictingPassageCheckIds.length > 0 &&
    hasCrossSourcePassageDisagreement(supportingPassageSources, contradictingPassageSources);

  return {
    claim,
    renderedText,
    bindings,
    brokenValueRefs: brokenRefs,
    primaryStatus: computePrimaryStatus(predicates),
    predicates,
    controlPassed,
    hasUnknownIndependence: clique.hasUnknownPair,
    isCompeting: false,
    supportingCheckIds: supportingChecks.map((c) => c.id),
    measuredDataK,
    contradictingCheckIds,
    hasPassageDisagreement,
    ...(supportingPassageCheckIds.length > 0 ? { supportingPassageCheckIds } : {}),
    ...(contradictingPassageCheckIds.length > 0 ? { contradictingPassageCheckIds } : {}),
    ...(hasInconclusiveData ? { hasInconclusiveData: true } : {}),
    executedCheckIds,
    ...(refinedSupportBlockedCheckIds.length > 0 ? { refinedSupportBlockedCheckIds } : {}),
    breakItSummaries,
    staleReasons,
    pairwiseRelations: clique.pairwise,
  };
}

export function evaluateProject(
  project: DraftProject,
  onDiskHashes?: Readonly<Record<string, OnDiskCheckHashes>>,
  nowIso?: string,
): EvaluatedProject {
  const checkFreshness: Record<string, CheckFreshness> = {};
  const staleCheckIds = new Set<string>();

  for (const check of Object.values(project.checks)) {
    const onDisk =
      onDiskHashes === undefined
        ? undefined
        : Object.hasOwn(onDiskHashes, check.id)
          ? onDiskHashes[check.id]
          : { sourceHashes: {} };
    const freshness = evaluateCheckFreshness(check, onDisk);
    checkFreshness[check.id] = freshness;
    if (freshness.isStale) {
      staleCheckIds.add(check.id);
    }
  }

  const evaluatedClaims = project.claims.map((claim) =>
    evaluateSingleClaim(claim, project, checkFreshness, staleCheckIds),
  );

  // Competing status is evaluated directly from !predicates.D on active (non-retired) claims, never primaryStatus.
  const aliveCountsByGroup = new Map<string, number>();
  for (const evaluated of evaluatedClaims) {
    const groupId = evaluated.claim.competingGroupId;
    if (groupId !== undefined && evaluated.claim.retiredAt === undefined && !evaluated.predicates.D) {
      aliveCountsByGroup.set(groupId, (aliveCountsByGroup.get(groupId) ?? 0) + 1);
    }
  }

  const claimsWithCompeting = evaluatedClaims.map((evaluated) => {
    const groupId = evaluated.claim.competingGroupId;
    const isCompeting =
      groupId !== undefined &&
      evaluated.claim.retiredAt === undefined &&
      !evaluated.predicates.D &&
      (aliveCountsByGroup.get(groupId) ?? 0) >= 2;
    return { ...evaluated, isCompeting };
  });

  const pendingChanges = project.trackedChanges.filter((change) => change.status === "pending");

  return {
    project,
    claims: claimsWithCompeting,
    checkFreshness,
    pendingChanges,
    evaluatedAt: nowIso ?? new Date().toISOString(),
  };
}
