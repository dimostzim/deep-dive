// Deterministic six-predicate evaluator, freshness checker, and status lattice for Deep Dive v2.

import { computeMaxDisjointClique } from "./independence.ts";
import { parseValueRefs, resolveClaimText } from "./live-values.ts";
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

export function effectiveVerdict(check: Check, link: ClaimEvidenceLink): CheckVerdict {
  if (link.direction === "opposite") {
    if (check.verdict === "supports") return "contradicts";
    if (check.verdict === "contradicts") return "supports";
  }
  return check.verdict;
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
  const contradictingCheckIds: string[] = [];
  const breakItSummaries: string[] = [];
  const staleReasons: string[] = [];

  for (const broken of brokenRefs) {
    staleReasons.push(`Broken live value reference: ${broken}`);
  }

  let hasDirectContradiction = false;
  let hasFragility = false;
  let hasRelevantStaleOrFailedRef = brokenRefs.length > 0;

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

    const freshness = Object.hasOwn(checkFreshness, check.id) ? checkFreshness[check.id] : undefined;
    const isStale = freshness ? freshness.isStale : check.verdict === "stale";
    const isFailed = check.verdict === "failed";
    const isValid = !isStale && !isFailed;
    const verdict = effectiveVerdict(check, link);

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

    if (link.role === "primary" || link.role === "replication") {
      if (isValid && verdict === "supports") {
        supportingChecks.push(check);
      } else if (isValid && verdict === "contradicts") {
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
  }

  const clique = computeMaxDisjointClique(supportingChecks);
  const controlPassed: boolean | null = anyValidControlFailed ? false : anyValidControlPassed ? true : null;

  const predicates: ClaimPredicates = {
    S: supportingChecks.length >= 1,
    K: clique.K,
    D: hasDirectContradiction,
    F: hasFragility,
    T: hasRelevantStaleOrFailedRef,
    R: allBreakItsHealthy && (!project.requireBreakItForReplication || anyValidBreakItSupports),
  };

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
    contradictingCheckIds,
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

  // Competing status is evaluated directly from !predicates.D, never primaryStatus.
  const aliveCountsByGroup = new Map<string, number>();
  for (const evaluated of evaluatedClaims) {
    const groupId = evaluated.claim.competingGroupId;
    if (groupId !== undefined && !evaluated.predicates.D) {
      aliveCountsByGroup.set(groupId, (aliveCountsByGroup.get(groupId) ?? 0) + 1);
    }
  }

  const claimsWithCompeting = evaluatedClaims.map((evaluated) => {
    const groupId = evaluated.claim.competingGroupId;
    const isCompeting =
      groupId !== undefined && !evaluated.predicates.D && (aliveCountsByGroup.get(groupId) ?? 0) >= 2;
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
