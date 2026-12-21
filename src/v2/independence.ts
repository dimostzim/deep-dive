// Deterministic data-unit independence classification and exact maximum disjoint clique computation.

import type { Check, CheckKind, CheckOrigin, DataRelation, DataUnit } from "./types.ts";

export interface CheckRelationMeta {
  kind: CheckKind;
  passageSourceHash?: string;
  passagePage?: number;
  origin?: CheckOrigin;
  declaredInputs?: readonly string[];
}

const PUBLIC_ACCESSION_PATTERN =
  /^(?:GSE\d+|PRJ[A-Z]+\d+|SRP\d+|ERR\d+|DRP\d+|E-[A-Z]+-\d+|ZENODO[:.]\d+)$/i;

export function isFetchedCheck(check: Pick<Check, "origin" | "declaredInputs">): boolean {
  return check.origin === "fetched" || check.declaredInputs.some((p) => p.startsWith("fetched/"));
}

function isFetchedMeta(meta?: CheckRelationMeta): boolean {
  if (!meta) return false;
  return meta.origin === "fetched" || (meta.declaredInputs?.some((p) => p.startsWith("fetched/")) ?? false);
}

function isFetchedPassageMeta(meta?: CheckRelationMeta): boolean {
  return isFetchedMeta(meta) && meta?.kind === "passage";
}

function hasTabularSamplingProvenance(unit: DataUnit): boolean {
  return (
    toTrimmedSet(unit.unitIds).size > 0 ||
    Object.values(unit.rowFingerprintCounts).some((count) => count > 0)
  );
}

function getVerifiedAccessionSet(cohortSet: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  for (const id of cohortSet) {
    if (PUBLIC_ACCESSION_PATTERN.test(id)) {
      out.add(id.toUpperCase());
    }
  }
  return out;
}

export interface MaxDisjointCliqueResult {
  K: number;
  cliqueIds: string[];
  hasUnknownPair: boolean;
  pairwise: Array<{ a: string; b: string; relation: DataRelation }>;
}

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

function hasIntersection(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  for (const item of smaller) {
    if (larger.has(item)) return true;
  }
  return false;
}

function countIntersection(a: ReadonlySet<number>, b: ReadonlySet<number>): number {
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  let count = 0;
  for (const item of smaller) {
    if (larger.has(item)) count += 1;
  }
  return count;
}

interface RowMultisetMetrics {
  totalA: number;
  totalB: number;
  sharedRowCount: number;
  rowOverlapRatio?: number;
  isIdenticalMultiset: boolean;
}

function compareRowMultisets(
  countsA: Readonly<Record<string, number>>,
  countsB: Readonly<Record<string, number>>,
): RowMultisetMetrics {
  let totalA = 0;
  for (const count of Object.values(countsA)) {
    if (count > 0) totalA += count;
  }
  let totalB = 0;
  for (const count of Object.values(countsB)) {
    if (count > 0) totalB += count;
  }
  if (totalA === 0 || totalB === 0) {
    return { totalA, totalB, sharedRowCount: 0, isIdenticalMultiset: false };
  }

  let sharedRowCount = 0;
  const entriesA = Object.entries(countsA);
  for (const [hash, countA] of entriesA) {
    if (countA <= 0) continue;
    const countB = Object.hasOwn(countsB, hash) ? countsB[hash]! : 0;
    if (countB > 0) {
      sharedRowCount += Math.min(countA, countB);
    }
  }

  const rowOverlapRatio = sharedRowCount / Math.min(totalA, totalB);
  const isIdenticalMultiset = totalA === totalB && sharedRowCount === totalA;
  return { totalA, totalB, sharedRowCount, rowOverlapRatio, isIdenticalMultiset };
}

function rowDiagnostics(metrics: RowMultisetMetrics): Pick<DataRelation, "rowOverlapRatio" | "sharedRowCount"> {
  if (metrics.totalA === 0 || metrics.totalB === 0) {
    return {};
  }
  return {
    sharedRowCount: metrics.sharedRowCount,
    ...(metrics.rowOverlapRatio !== undefined ? { rowOverlapRatio: metrics.rowOverlapRatio } : {}),
  };
}

function getScopedLocalUnitIds(unit: DataUnit): { studyId: string; unitIds: Set<string> } | null {
  if (unit.unitKind !== "local") return null;
  const studyId = unit.studyId?.trim();
  if (!studyId) return null;
  const unitIds = toTrimmedSet(unit.unitIds);
  if (unitIds.size === 0) return null;
  return { studyId, unitIds };
}

export function classifyDataRelation(
  a: DataUnit,
  b: DataUnit,
  metaA?: CheckRelationMeta,
  metaB?: CheckRelationMeta,
): DataRelation {
  const inputSetA = toTrimmedSet(a.inputHashes);
  const inputSetB = toTrimmedSet(b.inputHashes);
  const cohortSetA = toTrimmedSet(a.cohortIds);
  const cohortSetB = toTrimmedSet(b.cohortIds);
  const rowMetrics = compareRowMultisets(a.rowFingerprintCounts, b.rowFingerprintCounts);
  const diag = rowDiagnostics(rowMetrics);

  // 1. identical
  if (inputSetA.size > 0 && setsEqual(inputSetA, inputSetB)) {
    return {
      relation: "identical",
      reason: "Identical input file hashes",
      ...diag,
    };
  }
  const eitherTruncated = a.rowFingerprintsTruncated === true || b.rowFingerprintsTruncated === true;
  if (!eitherTruncated && rowMetrics.isIdenticalMultiset) {
    return {
      relation: "identical",
      reason: "Identical canonical row fingerprint multiset",
      ...diag,
    };
  }
  if (
    metaA?.kind === "passage" &&
    metaB?.kind === "passage" &&
    metaA.passageSourceHash &&
    metaB.passageSourceHash &&
    metaA.passageSourceHash === metaB.passageSourceHash
  ) {
    if (metaA.passagePage !== undefined && metaB.passagePage !== undefined && metaA.passagePage === metaB.passagePage) {
      return {
        relation: "identical",
        reason: `Identical passage source and page (${metaA.passagePage})`,
        ...diag,
      };
    }
    if (cohortSetA.size > 0 && setsEqual(cohortSetA, cohortSetB)) {
      return {
        relation: "identical",
        reason: "Identical passage source and cohort provenance",
        ...diag,
      };
    }
  }

  // 2. overlapping (any confirmed shared observation or lineage)
  if (inputSetA.size > 0 && inputSetB.size > 0 && hasIntersection(inputSetA, inputSetB)) {
    return {
      relation: "overlapping",
      reason: "Shared input file hash",
      ...diag,
    };
  }

  const lineageA = new Set<string>([...inputSetA, ...toTrimmedSet(a.derivedFromHashes)]);
  const lineageB = new Set<string>([...inputSetB, ...toTrimmedSet(b.derivedFromHashes)]);
  if (metaA?.kind === "passage" && metaA.passageSourceHash && metaA.passageSourceHash.trim().length > 0) {
    lineageA.add(metaA.passageSourceHash.trim());
  }
  if (metaB?.kind === "passage" && metaB.passageSourceHash && metaB.passageSourceHash.trim().length > 0) {
    lineageB.add(metaB.passageSourceHash.trim());
  }
  if (lineageA.size > 0 && lineageB.size > 0 && hasIntersection(lineageA, lineageB)) {
    return {
      relation: "overlapping",
      reason: "Shared transitive data lineage (inputHashes, derivedFromHashes, or passage source)",
      ...diag,
    };
  }

  if (cohortSetA.size > 0 && cohortSetB.size > 0 && hasIntersection(cohortSetA, cohortSetB)) {
    return {
      relation: "overlapping",
      reason: "Shared study cohort or accession identifier",
      ...diag,
    };
  }

  const globalUnitsA = a.unitKind === "global" ? toTrimmedSet(a.unitIds) : null;
  const globalUnitsB = b.unitKind === "global" ? toTrimmedSet(b.unitIds) : null;
  if (globalUnitsA && globalUnitsB && globalUnitsA.size > 0 && globalUnitsB.size > 0) {
    if (hasIntersection(globalUnitsA, globalUnitsB)) {
      return {
        relation: "overlapping",
        reason: "Shared global experimental unit IDs",
        ...diag,
      };
    }
  }

  const localA = getScopedLocalUnitIds(a);
  const localB = getScopedLocalUnitIds(b);
  if (localA && localB && localA.studyId === localB.studyId && hasIntersection(localA.unitIds, localB.unitIds)) {
    return {
      relation: "overlapping",
      reason: `Shared study-scoped local unit IDs within study "${localA.studyId}"`,
      ...diag,
    };
  }

  if (rowMetrics.sharedRowCount > 0) {
    return {
      relation: "overlapping",
      reason: `Shared canonical observational rows (${rowMetrics.sharedRowCount})`,
      ...diag,
    };
  }

  const eitherFetched = isFetchedMeta(metaA) || isFetchedMeta(metaB);
  const eitherFetchedPassage = isFetchedPassageMeta(metaA) || isFetchedPassageMeta(metaB);
  const accSetA = eitherFetched ? getVerifiedAccessionSet(cohortSetA) : null;
  const accSetB = eitherFetched ? getVerifiedAccessionSet(cohortSetB) : null;

  if (accSetA && accSetB && accSetA.size > 0 && accSetB.size > 0 && hasIntersection(accSetA, accSetB)) {
    return {
      relation: "overlapping",
      reason: "Shared study cohort or accession identifier",
      ...diag,
    };
  }

  // Fetched literature/passage checks can detect overlap via shared accessions,
  // but regex-scraped accessions never establish dataset independence.
  if (eitherFetchedPassage) {
    return {
      relation: "unknown",
      reason: "Independence not established for fetched literature",
      ...diag,
    };
  }

  if (eitherTruncated) {
    return {
      relation: "unknown",
      reason:
        "Row fingerprints were truncated on a large table; independence cannot be verified without full row overlap comparison.",
      ...diag,
    };
  }

  // 3. disjoint (requires positive comparable sampling provenance on BOTH checks)
  const bothDataChecks = metaA?.kind !== "passage" && metaB?.kind !== "passage";
  if (cohortSetA.size > 0 && cohortSetB.size > 0) {
    if (!eitherFetched) {
      return {
        relation: "disjoint",
        reason: "Disjoint study cohort provenance",
        ...diag,
      };
    }
    const bothHaveTabularProvenance = bothDataChecks && hasTabularSamplingProvenance(a) && hasTabularSamplingProvenance(b);
    if (bothHaveTabularProvenance) {
      return {
        relation: "disjoint",
        reason: "Disjoint study cohort provenance with verified tabular sampling",
        ...diag,
      };
    }
  }
  if ((!eitherFetched || bothDataChecks) && globalUnitsA && globalUnitsB && globalUnitsA.size > 0 && globalUnitsB.size > 0) {
    return {
      relation: "disjoint",
      reason: "Disjoint global experimental unit IDs",
      ...diag,
    };
  }
  if ((!eitherFetched || bothDataChecks) && localA && localB && localA.studyId !== localB.studyId) {
    return {
      relation: "disjoint",
      reason: `Disjoint study-scoped local units ("${localA.studyId}" vs "${localB.studyId}")`,
      ...diag,
    };
  }

  // 4. unknown
  return {
    relation: "unknown",
    reason: eitherFetched
      ? "Independence not established for fetched sources"
      : "Insufficient comparable sampling provenance to establish independence",
    ...diag,
  };
}

export function extractCheckRelationMeta(check: Check): CheckRelationMeta {
  return {
    kind: check.kind,
    ...(check.passage ? { passageSourceHash: check.passage.sourceHash, passagePage: check.passage.page } : {}),
    ...(check.origin !== undefined ? { origin: check.origin } : {}),
    declaredInputs: check.declaredInputs,
  };
}

/**
 * Computes the exact maximum clique of the pairwise-disjointness graph using
 * Bron-Kerbosch with Tomita pivoting and branch-and-bound pruning.
 */
export function computeMaxDisjointClique(checks: readonly Check[]): MaxDisjointCliqueResult {
  const n = checks.length;
  if (n === 0) {
    return { K: 0, cliqueIds: [], hasUnknownPair: false, pairwise: [] };
  }

  const adj: Set<number>[] = Array.from({ length: n }, () => new Set<number>());
  const pairwise: Array<{ a: string; b: string; relation: DataRelation }> = [];
  let hasUnknownPair = false;

  for (let i = 0; i < n; i += 1) {
    const checkA = checks[i]!;
    const metaA = extractCheckRelationMeta(checkA);
    for (let j = i + 1; j < n; j += 1) {
      const checkB = checks[j]!;
      const metaB = extractCheckRelationMeta(checkB);
      const relation = classifyDataRelation(checkA.dataUnit, checkB.dataUnit, metaA, metaB);
      pairwise.push({ a: checkA.id, b: checkB.id, relation });
      if (relation.relation === "unknown") {
        hasUnknownPair = true;
      } else if (relation.relation === "disjoint") {
        adj[i]!.add(j);
        adj[j]!.add(i);
      }
    }
  }

  let bestClique: number[] = [];

  function bronKerbosch(R: number[], P: Set<number>, X: Set<number>): void {
    if (R.length + P.size <= bestClique.length) {
      return;
    }
    if (P.size === 0 && X.size === 0) {
      if (R.length > bestClique.length) {
        bestClique = [...R];
      }
      return;
    }

    // Choose pivot u in P U X maximizing |P ∩ N(u)| to minimize recursive branches.
    let pivot = -1;
    let maxDeg = -1;
    for (const candidate of P) {
      const deg = countIntersection(P, adj[candidate]!);
      if (deg > maxDeg) {
        maxDeg = deg;
        pivot = candidate;
      }
    }
    for (const candidate of X) {
      const deg = countIntersection(P, adj[candidate]!);
      if (deg > maxDeg) {
        maxDeg = deg;
        pivot = candidate;
      }
    }

    const pivotNeighbors = pivot === -1 ? new Set<number>() : adj[pivot]!;
    const candidates: number[] = [];
    for (const v of P) {
      if (!pivotNeighbors.has(v)) {
        candidates.push(v);
      }
    }

    for (const v of candidates) {
      const neighbors = adj[v]!;
      const nextP = new Set<number>();
      for (const node of P) {
        if (neighbors.has(node)) nextP.add(node);
      }
      const nextX = new Set<number>();
      for (const node of X) {
        if (neighbors.has(node)) nextX.add(node);
      }
      R.push(v);
      bronKerbosch(R, nextP, nextX);
      R.pop();
      P.delete(v);
      X.add(v);
    }
  }

  const initialP = new Set<number>();
  for (let i = 0; i < n; i += 1) {
    initialP.add(i);
  }
  bronKerbosch([], initialP, new Set<number>());

  return {
    K: bestClique.length,
    cliqueIds: bestClique.map((idx) => checks[idx]!.id),
    hasUnknownPair,
    pairwise,
  };
}
