// Deterministic six-predicate evaluator, freshness checker, dynamic superseding,
// and status lattice for Deep Dive v2.

import { isEligibleMeasuredDataCheck, WORDING_EDIT_STALE_REASON } from "./claim-buckets.ts";
import {
  checksShareVerifiedMeasuredFile,
  collectSharedCompetingBoundaries,
  collectSupportingMeasuredFileHashMap,
  computeClaimSupersededCheckIds,
  computeClaimWordingBasis,
  gradeIntervalPredictionBrowser,
  untargetedBreakItSharesVerifiedMeasuredFile,
} from "./draft-renderer.ts";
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
  SourceSamplingRecord,
} from "./types.ts";

export { isEligibleMeasuredDataCheck, WORDING_EDIT_STALE_REASON };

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

/**
 * Computes a stable fingerprint of a target check's last executed state so dependent stress-tests
 * detect when the target check's script, parameters, result, or input file hashes changed.
 */
export function computeTargetCheckRunHash(check: Check | undefined): string | undefined {
  if (!check?.lastRun) return undefined;
  const runInputEntries = Object.entries(check.lastRun.inputHashes)
    .map(([k, v]) => [k.trim(), v.trim()] as const)
    .filter(([k, v]) => k.length > 0 && v.length > 0)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`);
  const inputFingerprint =
    runInputEntries.length > 0
      ? runInputEntries.join(",")
      : [...check.dataUnit.inputHashes]
          .map((h) => h.trim())
          .filter((h) => h.length > 0)
          .sort()
          .join(",");
  return `${check.lastRun.scriptHash}:${check.lastRun.paramsHash}:${check.lastRun.resultHash}:${inputFingerprint}`;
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

  if (check.sourceRemovedFiles !== undefined && check.sourceRemovedFiles.length > 0) {
    reasons.push(`Source removed: ${check.sourceRemovedFiles.join(", ")}`);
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
  if (check.verdict === "failed" || check.verdict === "stale") {
    return check.verdict;
  }
  if (check.kind === "data" && link.predicts !== undefined) {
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

/**
 * Dynamically derives the set of superseded check IDs for a single claim from live checks'
 * `supersedesCheckId` pointers (including transitive retry chains). Never mutates older checks
 * (keeping Undo lossless) and ONLY honors superseding when the referenced older check was
 * `failed`, `stale`, or source-removed for the same `(claimId, role, kind, targetCheckId)`.
 */
export function computeSupersededCheckIdsForClaim(
  claim: Claim,
  checks: Readonly<Record<string, Check>>,
  checkFreshness: Readonly<Record<string, CheckFreshness>>,
): Set<string> {
  return computeClaimSupersededCheckIds(claim, checks, checkFreshness, isCorruptCheckPlaceholder);
}

/**
 * Dynamically computes the union of superseded check IDs across all active (non-retired) claims.
 */
export function computeSupersededCheckIds(
  project: DraftProject,
  checkFreshness: Readonly<Record<string, CheckFreshness>>,
): Set<string> {
  const out = new Set<string>();
  for (const claim of project.claims) {
    if (claim.retiredAt !== undefined) continue;
    for (const id of computeSupersededCheckIdsForClaim(claim, project.checks, checkFreshness)) {
      out.add(id);
    }
  }
  return out;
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
  ancestryChecks: Readonly<Record<string, Check>> | undefined,
  allChecksForLineage: Readonly<Record<string, Check>>,
  sourceSamplingRecords?: Readonly<Record<string, SourceSamplingRecord>>,
): boolean {
  const candidateIsEligibleData = isEligibleMeasuredDataCheck(candidate);
  for (const parentCheckId of ancestorCheckIds) {
    const parentCheck =
      (Object.hasOwn(checks, parentCheckId) ? checks[parentCheckId] : undefined) ??
      (ancestryChecks !== undefined && Object.hasOwn(ancestryChecks, parentCheckId)
        ? ancestryChecks[parentCheckId]
        : undefined);
    if (!parentCheck) {
      // Missing parent check cannot be proven disjoint; conservatively block HARKed support.
      return false;
    }
    const rel = classifyDataRelation(
      candidate.dataUnit,
      parentCheck.dataUnit,
      extractCheckRelationMeta(candidate),
      extractCheckRelationMeta(parentCheck),
      { sourceSamplingRecords, allChecks: allChecksForLineage },
    );
    // A hypothesis refined from a passage-only ancestor may be tested by an eligible measured
    // data check (as long as the passage is not derived from that same dataset).
    if (parentCheck.kind === "passage" && candidateIsEligibleData) {
      if (rel.relation === "identical" || rel.relation === "overlapping") {
        return false;
      }
      continue;
    }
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

export function computePrimaryStatus(
  predicates: ClaimPredicates,
  measuredDataK?: number,
): ClaimPrimaryStatus {
  if (predicates.D) return "contradicted";
  if (predicates.T) return "stale";
  if (predicates.S && predicates.F) return "fragile";
  const effectiveMeasuredK = measuredDataK ?? predicates.K;
  if (predicates.S && effectiveMeasuredK >= 2 && predicates.R) return "replicated";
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
  const supersededSet = computeSupersededCheckIdsForClaim(claim, project.checks, checkFreshness);

  const supportingChecks: Check[] = [];
  const supportingMeasuredDataChecks: Check[] = [];
  const executedCheckIds: string[] = [];
  const seenExecutedCheckIds = new Set<string>();
  const contradictingCheckIds: string[] = [];
  const passageContradictingCoreIds: string[] = [];
  const supportingPassageCheckIds: string[] = [];
  const contradictingPassageCheckIds: string[] = [];
  const supportingPassageSources: PassageSourceIdentity[] = [];
  const contradictingPassageSources: PassageSourceIdentity[] = [];
  const refinedSupportBlockedCheckIds: string[] = [];
  const breakItSummaries: string[] = [];
  const staleReasons: string[] = [];
  const allChecksForLineage: Record<string, Check> =
    project.ancestryChecks !== undefined && Object.keys(project.ancestryChecks).length > 0
      ? { ...project.ancestryChecks, ...project.checks }
      : project.checks;
  const refinedAncestorCheckIds = collectRefinedAncestorEvidenceIds(claim, project);

  for (const broken of brokenRefs) {
    staleReasons.push(`Broken live value reference: ${broken}`);
  }

  let hasDataOrRefutingContradiction = false;
  let hasPassageContradiction = false;
  let hasFragility = false;
  let hasInconclusiveData = false;
  let hasRelevantStaleOrFailedRef = brokenRefs.length > 0;

  let anyValidControlPassed = false;
  let anyValidControlFailed = false;

  let allBreakItsHealthy = true;
  let anyValidBreakItSupports = false;
  const supportingMeasuredBreakItChecks: Check[] = [];

  // Active (non-superseded) primary/replication checks on this claim, used to ensure
  // every targeted stress-test check audits an active core check on THIS finding.
  const activeCoreCheckIdsOnClaim = new Set<string>();
  for (const l of claim.evidence) {
    if (supersededSet.has(l.checkId)) continue;
    if (l.role !== "primary" && l.role !== "replication") continue;
    const coreChk = Object.hasOwn(project.checks, l.checkId) ? project.checks[l.checkId] : undefined;
    if (coreChk && !isCorruptCheckPlaceholder(coreChk)) {
      activeCoreCheckIdsOnClaim.add(l.checkId);
    }
  }

  for (const link of claim.evidence) {
    if (supersededSet.has(link.checkId)) {
      continue;
    }

    const check = Object.hasOwn(project.checks, link.checkId) ? project.checks[link.checkId] : undefined;
    const isCoreRole = link.role === "primary" || link.role === "replication" || link.role === "control";

    if (!check) {
      hasRelevantStaleOrFailedRef = true;
      staleReasons.push(`Linked ${link.role} check "${link.checkId}" does not exist`);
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

    const targetNotActiveOnClaim =
      (link.role === "control" || link.role === "break-it") &&
      check.targetCheckId !== undefined &&
      !activeCoreCheckIdsOnClaim.has(check.targetCheckId);

    // Raw check.verdict === "fragile" on any active non-superseded linked check sets F = true
    // separately from prediction grading (so fragility never erases a prediction contradiction),
    // except when a control/break-it targets a primary that is no longer active on this claim.
    if (isValid && !targetNotActiveOnClaim && check.verdict === "fragile") {
      hasFragility = true;
    }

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

    const isMeasuredData = isEligibleMeasuredDataCheck(check);
    const isScientistAuthorizedRefutation =
      check.refutesClaimOnFailure === true && check.authoredBy.actor === "scientist";

    if (link.role === "primary" || link.role === "replication") {
      if (check.kind === "data") {
        if (isValid && isMeasuredData) {
          if (verdict === "inconclusive") {
            hasInconclusiveData = true;
          } else if (verdict === "supports") {
            if (
              refinedAncestorCheckIds.length > 0 &&
              !isDisjointFromAllAncestors(
                check,
                refinedAncestorCheckIds,
                project.checks,
                project.ancestryChecks,
                allChecksForLineage,
                project.sourceSamplingRecords,
              )
            ) {
              refinedSupportBlockedCheckIds.push(check.id);
            } else {
              supportingChecks.push(check);
              supportingMeasuredDataChecks.push(check);
            }
          } else if (verdict === "contradicts") {
            hasDataOrRefutingContradiction = true;
            contradictingCheckIds.push(check.id);
          }
        }
      } else if (check.kind === "passage" && isValid) {
        const passageSource = normalizePassageSourceIdentity(check);
        if (verdict === "supports") {
          if (
            refinedAncestorCheckIds.length > 0 &&
            !isDisjointFromAllAncestors(
              check,
              refinedAncestorCheckIds,
              project.checks,
              project.ancestryChecks,
              allChecksForLineage,
              project.sourceSamplingRecords,
            )
          ) {
            refinedSupportBlockedCheckIds.push(check.id);
          } else {
            supportingChecks.push(check);
            supportingPassageCheckIds.push(check.id);
            if (passageSource) supportingPassageSources.push(passageSource);
          }
        } else if (verdict === "contradicts") {
          hasPassageContradiction = true;
          passageContradictingCoreIds.push(check.id);
          contradictingPassageCheckIds.push(check.id);
          if (passageSource) contradictingPassageSources.push(passageSource);
        }
      }
    } else if (link.role === "control") {
      if (targetNotActiveOnClaim) {
        hasRelevantStaleOrFailedRef = true;
        staleReasons.push(
          `${check.id}: Audited primary check is not active on this finding (replaced, removed, or belongs to another finding)`,
        );
      } else if (isValid && verdict === "supports") {
        anyValidControlPassed = true;
      } else if (isValid && (verdict === "fragile" || verdict === "contradicts")) {
        anyValidControlFailed = true;
        hasFragility = true;
        if (verdict === "contradicts" && isScientistAuthorizedRefutation) {
          hasDataOrRefutingContradiction = true;
          contradictingCheckIds.push(check.id);
        }
      }
    } else if (link.role === "break-it") {
      const summary = check.result?.summary ?? check.summary;
      if (summary.trim().length > 0) {
        breakItSummaries.push(summary);
      }
      if (targetNotActiveOnClaim) {
        allBreakItsHealthy = false;
        staleReasons.push(
          `${check.id}: Audited primary check is not active on this finding (replaced, removed, or belongs to another finding)`,
        );
      } else if (isStale || isFailed) {
        allBreakItsHealthy = false;
      } else {
        if (verdict === "supports") {
          if (isMeasuredData) {
            supportingMeasuredBreakItChecks.push(check);
          }
        } else if (verdict === "fragile") {
          hasFragility = true;
        } else if (verdict === "contradicts") {
          // By default, contradicting break-it checks mark the finding Fragile (F = true).
          // Direct refutation (D = true) requires explicit scientist-authorized refutesClaimOnFailure.
          hasFragility = true;
          if (isScientistAuthorizedRefutation) {
            hasDataOrRefutingContradiction = true;
            contradictingCheckIds.push(check.id);
          }
        }
      }
    }
    // Auxiliary role "context" (and non-primary "control"/"break-it") NEVER confer primary support.
  }

  // Targeted break-its must target an active supporting measured primary/replication check on this claim
  // AND share at least one verified measured data file (matching normalized path AND SHA-256 hash) with
  // that specific target check; untargeted break-its only confer R when they share at least one verified
  // measured data file with an active supporting measured primary/replication check.
  if (supportingMeasuredBreakItChecks.length > 0) {
    const supportingMeasuredById = new Map(supportingMeasuredDataChecks.map((c) => [c.id, c]));
    const supportingMeasuredByPath = collectSupportingMeasuredFileHashMap(supportingMeasuredDataChecks);
    for (const biCheck of supportingMeasuredBreakItChecks) {
      const trimmedTargetId = biCheck.targetCheckId?.trim();
      if (trimmedTargetId !== undefined && trimmedTargetId.length > 0) {
        const targetCheck = supportingMeasuredById.get(trimmedTargetId);
        if (targetCheck !== undefined && checksShareVerifiedMeasuredFile(biCheck, targetCheck)) {
          anyValidBreakItSupports = true;
          break;
        }
        continue;
      }
      if (untargetedBreakItSharesVerifiedMeasuredFile(biCheck, supportingMeasuredByPath)) {
        anyValidBreakItSupports = true;
        break;
      }
    }
  }

  const hasPassageDisagreement =
    supportingPassageCheckIds.length > 0 &&
    contradictingPassageCheckIds.length > 0 &&
    hasCrossSourcePassageDisagreement(supportingPassageSources, contradictingPassageSources);

  // Priority 1 vs Priority 2:
  // Cross-paper disagreement takes precedence over paper-only contradiction when no eligible measured data settles it.
  const hasOverridingMeasuredData = supportingMeasuredDataChecks.length > 0 || hasDataOrRefutingContradiction;
  const hasPapersDisagree = hasPassageDisagreement && !hasOverridingMeasuredData;

  let hasDirectContradiction = hasDataOrRefutingContradiction;
  if (!hasPassageDisagreement && hasPassageContradiction) {
    hasDirectContradiction = true;
    for (const id of passageContradictingCoreIds) {
      if (!contradictingCheckIds.includes(id)) {
        contradictingCheckIds.push(id);
      }
    }
  }

  const cliqueOpts = {
    sourceSamplingRecords: project.sourceSamplingRecords,
    allChecks: allChecksForLineage,
  };
  const clique = computeMaxDisjointClique(supportingChecks, cliqueOpts);
  const measuredClique =
    supportingMeasuredDataChecks.length === supportingChecks.length
      ? clique
      : computeMaxDisjointClique(supportingMeasuredDataChecks, cliqueOpts);
  const measuredDataK = measuredClique.K;

  let replicationBlockedReason: string | undefined;
  if (supportingMeasuredDataChecks.length >= 2 && measuredDataK < 2) {
    const firstNonDisjoint = measuredClique.pairwise.find((pair) => pair.relation.relation !== "disjoint");
    if (firstNonDisjoint) {
      replicationBlockedReason = firstNonDisjoint.relation.reason;
    }
  }

  const wordingConfirmBasis = computeClaimWordingBasis(claim, project.checks, supersededSet);
  const needsWordingConfirmation =
    claim.textEditedAfterEvidenceAt !== undefined &&
    claim.textEditedAfterEvidenceAt.trim().length > 0 &&
    claim.wordingConfirmedBasis !== wordingConfirmBasis;
  if (needsWordingConfirmation) {
    hasRelevantStaleOrFailedRef = true;
    staleReasons.push(WORDING_EDIT_STALE_REASON);
  }

  const controlPassed: boolean | null = anyValidControlFailed ? false : anyValidControlPassed ? true : null;

  const predicates: ClaimPredicates = {
    S: supportingChecks.length >= 1,
    K: clique.K,
    D: hasDirectContradiction,
    F: hasFragility,
    T: hasRelevantStaleOrFailedRef,
    R: allBreakItsHealthy && (!project.requireBreakItForReplication || anyValidBreakItSupports),
  };

  const primaryStatus: ClaimPrimaryStatus = hasPapersDisagree
    ? "untested"
    : computePrimaryStatus(predicates, measuredDataK);

  const supportMode: "measured" | "reported" | undefined =
    supportingChecks.length > 0 ? (measuredDataK >= 1 ? "measured" : "reported") : undefined;
  const rejectedOnEarlierWording = primaryStatus === "contradicted" && needsWordingConfirmation;
  const supersededCheckIds = Array.from(supersededSet);

  return {
    claim,
    renderedText,
    bindings,
    brokenValueRefs: brokenRefs,
    primaryStatus,
    predicates,
    controlPassed,
    hasUnknownIndependence: clique.hasUnknownPair,
    isCompeting: false,
    supportingCheckIds: supportingChecks.map((c) => c.id),
    measuredDataK,
    ...(supportMode !== undefined ? { supportMode } : {}),
    contradictingCheckIds,
    hasPassageDisagreement,
    ...(hasPapersDisagree ? { hasPapersDisagree: true } : {}),
    ...(needsWordingConfirmation ? { needsWordingConfirmation: true } : {}),
    wordingConfirmBasis,
    ...(rejectedOnEarlierWording ? { rejectedOnEarlierWording: true } : {}),
    ...(supersededCheckIds.length > 0 ? { supersededCheckIds } : {}),
    ...(replicationBlockedReason !== undefined ? { replicationBlockedReason } : {}),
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

  const allChecks = Object.values(project.checks);
  for (const check of allChecks) {
    const onDisk =
      onDiskHashes === undefined
        ? undefined
        : Object.hasOwn(onDiskHashes, check.id)
          ? onDiskHashes[check.id]
          : { sourceHashes: {} };
    checkFreshness[check.id] = evaluateCheckFreshness(check, onDisk);
  }

  // Second pass: mark dependent checks stale when their targetCheckId is missing, has a different
  // executed run hash, or is itself stale on disk (propagating in fixed-point order).
  for (const check of allChecks) {
    if (check.targetCheckId === undefined) continue;
    const freshness = checkFreshness[check.id]!;
    const target = Object.hasOwn(project.checks, check.targetCheckId)
      ? project.checks[check.targetCheckId]
      : undefined;
    if (target === undefined) {
      freshness.isStale = true;
      freshness.reasons.push(
        `Target check "${check.targetCheckId}" does not exist`,
      );
    } else if (check.targetCheckRunHash !== undefined) {
      const currentTargetHash = computeTargetCheckRunHash(target);
      if (currentTargetHash !== check.targetCheckRunHash) {
        freshness.isStale = true;
        freshness.reasons.push(
          `Target check "${check.targetCheckId}" changed since this dependent check ran`,
        );
      }
    }
  }

  let propagatedTargetStale = true;
  while (propagatedTargetStale) {
    propagatedTargetStale = false;
    for (const check of allChecks) {
      if (check.targetCheckId === undefined) continue;
      const targetFreshness = Object.hasOwn(checkFreshness, check.targetCheckId)
        ? checkFreshness[check.targetCheckId]
        : undefined;
      if (targetFreshness?.isStale === true) {
        const freshness = checkFreshness[check.id]!;
        const reason = "Audited primary check is stale on disk";
        if (!freshness.isStale || !freshness.reasons.includes(reason)) {
          if (!freshness.isStale) {
            propagatedTargetStale = true;
          }
          freshness.isStale = true;
          if (!freshness.reasons.includes(reason)) {
            freshness.reasons.push(reason);
          }
        }
      }
    }
  }

  for (const check of allChecks) {
    if (checkFreshness[check.id]?.isStale) {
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
