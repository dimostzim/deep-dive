// Deterministic data-unit independence classification and exact maximum disjoint clique computation.
// Enforces v1.4 strict replication rules: "disjoint" requires eligible measured data checks,
// non-overlapping input/derived transitive lineage, non-truncated/non-missing zero-row overlap,
// scientist-confirmed SourceSamplingRecords matching exact input SHA-256 hashes for EVERY
// contributing measured input with distinct cohortIds, verified sampleIdColumn alignment,
// AND all-pairs comparable normalized sampleIdSystem with non-overlapping experimental unit IDs.

import { createHash } from "node:crypto";
import { isEligibleMeasuredDataCheck } from "./claim-buckets.ts";
import { classifyInputFileKindByExtension } from "./tabular-format.ts";
import type {
  Check,
  CheckKind,
  CheckOrigin,
  DataRelation,
  DataUnit,
  EvidenceSourceKind,
  InputFileKind,
  SourceSamplingRecord,
} from "./types.ts";

export interface CheckRelationMeta {
  kind: CheckKind;
  passageSourceHash?: string;
  passagePage?: number;
  origin?: CheckOrigin;
  declaredInputs?: readonly string[];
  evidenceSourceKind?: EvidenceSourceKind;
  /** Precomputed measured-data eligibility when constructed from a full Check object. */
  isEligibleMeasuredData?: boolean;
  /** Map of declared source filename -> verified run SHA-256 hash (from check.lastRun.inputHashes). */
  runInputHashes?: Readonly<Record<string, string>>;
  /** Map of declared source filename -> verified content-based file kind (from check.lastRun.inputFileKinds). */
  inputFileKinds?: Readonly<Record<string, InputFileKind>>;
}

export interface ClassifyDataRelationOptions {
  /** Scientist-confirmed sampling provenance records keyed by relative source path. */
  sourceSamplingRecords?: Readonly<Record<string, SourceSamplingRecord>>;
  /** All known checks (project.checks + ancestryChecks) used to compute transitive derivedFromHashes lineage closures. */
  allChecks?: Readonly<Record<string, Check>>;
}

/**
 * Well-known global sample identifier namespaces that are canonicalized to a single identifier
 * when confirmed by a scientist in SourceSamplingRecord.sampleIdSystem.
 * Generic local labels (e.g. "participant_id", "sample_id", "well_plate") are NOT cross-aliased.
 */
const GLOBAL_SAMPLE_ID_SYSTEM_ALIASES: Readonly<Record<string, string>> = {
  ukb_eid: "ukb_eid",
  uk_biobank_eid: "ukb_eid",
  ukbiobank_eid: "ukb_eid",
  biosample: "biosample",
  biosample_id: "biosample",
  ncbi_biosample: "biosample",
  sra_sample: "sra_sample",
  sra_sample_id: "sra_sample",
  geo_sample: "geo_sample",
  geo_gsm: "geo_sample",
  dbgap_subject_id: "dbgap_subject_id",
  dbgap_id: "dbgap_subject_id",
  orcid: "orcid",
  orcid_id: "orcid",
};

/**
 * Normalizes a scientist-confirmed sampleIdSystem string (trim, lowercase, whitespace/hyphen -> `_`,
 * plus documented well-known global ID namespace aliases).
 */
export function normalizeSampleIdSystem(raw: string): string {
  const canonical = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return Object.hasOwn(GLOBAL_SAMPLE_ID_SYSTEM_ALIASES, canonical)
    ? GLOBAL_SAMPLE_ID_SYSTEM_ALIASES[canonical]!
    : canonical;
}

/**
 * Normalizes a sample/unit identifier for overlap detection across datasets:
 * - trims surrounding whitespace
 * - if the trimmed string is a pure integer (`^[+-]?\d+$`), canonicalizes to its canonical
 *   arbitrary-precision integer string (e.g. `"007"` -> `"7"`, `"000"` -> `"0"`, `"+07"` -> `"7"`,
 *   `"-00"` -> `"0"`, `"-07"` -> `"-7"`)
 * - otherwise returns the trimmed lowercase string (e.g. `"P12"` -> `"p12"`).
 */
const PURE_INTEGER_ID_PATTERN = /^[+-]?\d+$/;

export function normalizeSampleIdForOverlap(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";
  if (PURE_INTEGER_ID_PATTERN.test(trimmed)) {
    const sign = trimmed.startsWith("-") ? "-" : "";
    const unsigned = trimmed.startsWith("+") || trimmed.startsWith("-") ? trimmed.slice(1) : trimmed;
    const digits = unsigned.replace(/^0+/, "");
    return digits.length === 0 ? "0" : `${sign}${digits}`;
  }
  return trimmed.toLowerCase();
}

/**
 * Returns the SHA-256 hex digest of `normalizeSampleIdForOverlap(raw)` for privacy-preserving
 * participant overlap checks against minimized ancestry records.
 */
export function hashNormalizedSampleId(raw: string): string {
  return createHash("sha256").update(normalizeSampleIdForOverlap(raw), "utf8").digest("hex");
}

function areAllIdSystemsComparable(
  systemsA: ReadonlySet<string>,
  systemsB: ReadonlySet<string>,
): boolean {
  if (systemsA.size !== 1 || systemsB.size !== 1) {
    return false;
  }
  const sysA = systemsA.values().next().value;
  const sysB = systemsB.values().next().value;
  return sysA !== undefined && sysA === sysB;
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

function toLowerTrimmedSet(values: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const raw of values) {
    const trimmed = raw.trim().toLowerCase();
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

function toNormalizedUnitIdSet(values: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const raw of values) {
    const norm = normalizeSampleIdForOverlap(raw);
    if (norm.length > 0) out.add(norm);
  }
  return out;
}

interface NormalizedUnitIdentities {
  rawNormalized: Set<string>;
  hashed: Set<string>;
  hasAny: boolean;
}

function extractUnitIdentities(unit: DataUnit): NormalizedUnitIdentities {
  const rawNormalized = toNormalizedUnitIdSet(unit.unitIds);
  const hashed = toLowerTrimmedSet(unit.unitIdHashes ?? []);
  return {
    rawNormalized,
    hashed,
    hasAny: rawNormalized.size > 0 || hashed.size > 0,
  };
}

function doUnitIdentitiesOverlap(a: NormalizedUnitIdentities, b: NormalizedUnitIdentities): boolean {
  if (!a.hasAny || !b.hasAny) return false;
  if (a.rawNormalized.size > 0 && b.rawNormalized.size > 0) {
    if (hasIntersection(a.rawNormalized, b.rawNormalized)) return true;
    if (a.hashed.size === 0 && b.hashed.size === 0) return false;
  }
  const hashesA = new Set<string>(a.hashed);
  for (const norm of a.rawNormalized) {
    hashesA.add(createHash("sha256").update(norm, "utf8").digest("hex"));
  }
  const hashesB = new Set<string>(b.hashed);
  for (const norm of b.rawNormalized) {
    hashesB.add(createHash("sha256").update(norm, "utf8").digest("hex"));
  }
  return hasIntersection(hashesA, hashesB);
}

function getScopedLocalUnitIdentities(
  unit: DataUnit,
  identities: NormalizedUnitIdentities,
): { studyId: string; identities: NormalizedUnitIdentities } | null {
  if (unit.unitKind !== "local") return null;
  const studyId = unit.studyId?.trim();
  if (!studyId) return null;
  if (!identities.hasAny) return null;
  return { studyId, identities };
}

function isValidConfirmedSamplingRecord(record: SourceSamplingRecord | undefined): record is SourceSamplingRecord {
  if (!record) return false;
  return (
    record.confirmedBy === "scientist" &&
    record.sourceFile.trim().length > 0 &&
    record.sourceHash.trim().length > 0 &&
    record.sampledPopulation.trim().length > 0 &&
    record.sampleIdSystem.trim().length > 0 &&
    record.cohortId.trim().length > 0 &&
    record.confirmedAt.trim().length > 0
  );
}

function isMetaEligibleMeasuredData(unit: DataUnit, meta?: CheckRelationMeta): boolean {
  if (meta !== undefined) {
    if (meta.kind !== "data") return false;
    if (meta.isEligibleMeasuredData !== undefined) return meta.isEligibleMeasuredData;
    if (meta.evidenceSourceKind !== undefined && meta.evidenceSourceKind !== "measured") return false;
    if (meta.declaredInputs !== undefined) {
      if (meta.declaredInputs.length === 0) return false;
      let hasDataFile = false;
      for (const input of meta.declaredInputs) {
        const kind: InputFileKind =
          meta.inputFileKinds !== undefined && Object.hasOwn(meta.inputFileKinds, input)
            ? meta.inputFileKinds[input]!
            : classifyInputFileKindByExtension(input);
        if (kind === "tabular" || kind === "binary-data") {
          hasDataFile = true;
        }
      }
      if (!hasDataFile) return false;
    }
  }
  return toTrimmedSet(unit.inputHashes).size > 0;
}

interface ResolvedSamplingProvenance {
  confirmed: boolean;
  records: SourceSamplingRecord[];
  cohortIds: Set<string>;
  populations: Set<string>;
  idSystems: Set<string>;
}

function resolveConfirmedSamplingProvenance(
  unit: DataUnit,
  meta: CheckRelationMeta | undefined,
  sourceSamplingRecords?: Readonly<Record<string, SourceSamplingRecord>>,
): ResolvedSamplingProvenance {
  const empty: ResolvedSamplingProvenance = {
    confirmed: false,
    records: [],
    cohortIds: new Set(),
    populations: new Set(),
    idSystems: new Set(),
  };
  if (!sourceSamplingRecords) return empty;
  const allRecords = Object.values(sourceSamplingRecords).filter(isValidConfirmedSamplingRecord);
  if (allRecords.length === 0) return empty;

  const matched: SourceSamplingRecord[] = [];
  const declaredInputs = meta?.declaredInputs;
  const runInputHashes = meta?.runInputHashes;

  if (declaredInputs !== undefined && declaredInputs.length > 0 && runInputHashes !== undefined) {
    const primaryDataInputs = declaredInputs.filter((input) => {
      const kind: InputFileKind =
        meta?.inputFileKinds !== undefined && Object.hasOwn(meta.inputFileKinds, input)
          ? meta.inputFileKinds[input]!
          : classifyInputFileKindByExtension(input);
      return kind === "tabular" || kind === "binary-data";
    });
    if (primaryDataInputs.length === 0) return empty;

    const matchedHashes = new Set<string>();
    for (const input of primaryDataInputs) {
      const expectedHash = Object.hasOwn(runInputHashes, input) ? runInputHashes[input]?.trim().toLowerCase() : undefined;
      if (!expectedHash) return empty;
      const direct = Object.hasOwn(sourceSamplingRecords, input) ? sourceSamplingRecords[input] : undefined;
      const candidate =
        isValidConfirmedSamplingRecord(direct) && direct.sourceHash.trim().toLowerCase() === expectedHash
          ? direct
          : allRecords.find(
              (rec) => rec.sourceFile === input && rec.sourceHash.trim().toLowerCase() === expectedHash,
            );
      if (!candidate) return empty;
      matched.push(candidate);
      matchedHashes.add(expectedHash);
    }

    // Ensure no extra unconfirmed measured inputHash exists in unit.inputHashes outside declaredInputs.
    const nonDataDeclaredHashes = new Set<string>();
    for (const input of declaredInputs) {
      if (primaryDataInputs.includes(input)) continue;
      const h = Object.hasOwn(runInputHashes, input) ? runInputHashes[input]?.trim().toLowerCase() : undefined;
      if (h) nonDataDeclaredHashes.add(h);
    }
    for (const hash of toLowerTrimmedSet(unit.inputHashes)) {
      if (matchedHashes.has(hash) || nonDataDeclaredHashes.has(hash)) continue;
      const extra = allRecords.find((rec) => rec.sourceHash.trim().toLowerCase() === hash);
      if (!extra) return empty;
      matched.push(extra);
      matchedHashes.add(hash);
    }
  } else {
    const unitHashes = Array.from(toLowerTrimmedSet(unit.inputHashes));
    if (unitHashes.length === 0) return empty;
    for (const hash of unitHashes) {
      const candidate = allRecords.find((rec) => rec.sourceHash.trim().toLowerCase() === hash);
      if (!candidate) return empty;
      matched.push(candidate);
    }
  }

  const cohortIds = new Set<string>();
  const populations = new Set<string>();
  const idSystems = new Set<string>();
  for (const rec of matched) {
    cohortIds.add(rec.cohortId.trim().toLowerCase());
    populations.add(rec.sampledPopulation.trim().toLowerCase());
    idSystems.add(normalizeSampleIdSystem(rec.sampleIdSystem));
  }

  return {
    confirmed: matched.length > 0,
    records: matched,
    cohortIds,
    populations,
    idSystems,
  };
}

function resolveInputKindForPath(filePath: string, meta?: CheckRelationMeta): InputFileKind {
  if (meta?.inputFileKinds !== undefined && Object.hasOwn(meta.inputFileKinds, filePath)) {
    return meta.inputFileKinds[filePath]!;
  }
  return classifyInputFileKindByExtension(filePath);
}

function hasAnyTabularInput(meta: CheckRelationMeta | undefined, sampling: ResolvedSamplingProvenance): boolean {
  if (meta?.declaredInputs !== undefined) {
    for (const input of meta.declaredInputs) {
      if (resolveInputKindForPath(input, meta) === "tabular") return true;
    }
  }
  for (const rec of sampling.records) {
    if (resolveInputKindForPath(rec.sourceFile, meta) === "tabular") return true;
  }
  return false;
}

interface SampleIdColumnIssue {
  kind: "missing" | "mismatch";
  reason: string;
}

function findConfirmedSampleIdColumnIssue(
  unit: DataUnit,
  meta: CheckRelationMeta | undefined,
  sampling: ResolvedSamplingProvenance,
): SampleIdColumnIssue | undefined {
  const tabularRecords = sampling.records.filter(
    (rec) => resolveInputKindForPath(rec.sourceFile, meta) === "tabular",
  );
  let firstMissing: SampleIdColumnIssue | undefined;
  for (const rec of sampling.records) {
    const isTabular = resolveInputKindForPath(rec.sourceFile, meta) === "tabular";
    const expectedCol = rec.sampleIdColumn?.trim();
    if (!expectedCol) {
      if (isTabular && firstMissing === undefined) {
        firstMissing = {
          kind: "missing",
          reason: `Scientist-confirmed sampleIdColumn is required on tabular source "${rec.sourceFile}" to verify independent replication`,
        };
      }
      continue;
    }
    let actualCol: string | undefined;
    if (unit.unitColumnByInput !== undefined) {
      actualCol = Object.hasOwn(unit.unitColumnByInput, rec.sourceFile)
        ? unit.unitColumnByInput[rec.sourceFile]?.trim()
        : undefined;
    } else if (sampling.records.length === 1 || (isTabular && tabularRecords.length === 1)) {
      actualCol = unit.unitColumn?.trim();
    }
    if (!actualCol || actualCol !== expectedCol) {
      return {
        kind: "mismatch",
        reason: `Check extracted sample IDs from "${actualCol ?? "(none)"}" for "${rec.sourceFile}", which does not match scientist-confirmed sampleIdColumn "${expectedCol}"`,
      };
    }
  }
  return firstMissing;
}

function buildLineageParentGraph(
  a: DataUnit,
  b: DataUnit,
  passageHashA: string | undefined,
  passageHashB: string | undefined,
  allChecks?: Readonly<Record<string, Check>>,
): Map<string, Set<string>> {
  const parentsByHash = new Map<string, Set<string>>();
  const addEdges = (unit: DataUnit, passageHash?: string): void => {
    const derived = toLowerTrimmedSet(unit.derivedFromHashes);
    if (derived.size === 0) return;
    const inputs = toLowerTrimmedSet(unit.inputHashes);
    if (passageHash && passageHash.length > 0) {
      inputs.add(passageHash);
    }
    for (const inp of inputs) {
      let parents = parentsByHash.get(inp);
      if (!parents) {
        parents = new Set<string>();
        parentsByHash.set(inp, parents);
      }
      for (const der of derived) {
        if (der !== inp) {
          parents.add(der);
        }
      }
    }
  };

  if (allChecks) {
    for (const check of Object.values(allChecks)) {
      const pHash = check.kind === "passage" ? check.passage?.sourceHash?.trim().toLowerCase() : undefined;
      addEdges(check.dataUnit, pHash);
    }
  }
  addEdges(a, passageHashA);
  addEdges(b, passageHashB);
  return parentsByHash;
}

function expandLineageClosure(
  seeds: ReadonlySet<string>,
  parentsByHash: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> {
  const closure = new Set<string>();
  const queue: string[] = [];
  for (const s of seeds) {
    if (!closure.has(s)) {
      closure.add(s);
      queue.push(s);
    }
  }
  while (queue.length > 0) {
    const current = queue.pop()!;
    const parents = parentsByHash.get(current);
    if (!parents) continue;
    for (const parent of parents) {
      if (!closure.has(parent)) {
        closure.add(parent);
        queue.push(parent);
      }
    }
  }
  return closure;
}

export function classifyDataRelation(
  a: DataUnit,
  b: DataUnit,
  metaA?: CheckRelationMeta,
  metaB?: CheckRelationMeta,
  options?: ClassifyDataRelationOptions,
): DataRelation {
  const inputSetA = toLowerTrimmedSet(a.inputHashes);
  const inputSetB = toLowerTrimmedSet(b.inputHashes);
  const cohortSetA = toLowerTrimmedSet(a.cohortIds);
  const cohortSetB = toLowerTrimmedSet(b.cohortIds);
  const rowMetrics = compareRowMultisets(a.rowFingerprintCounts, b.rowFingerprintCounts);
  const diag = rowDiagnostics(rowMetrics);
  const passageHashA = metaA?.kind === "passage" ? metaA.passageSourceHash?.trim().toLowerCase() : undefined;
  const passageHashB = metaB?.kind === "passage" ? metaB.passageSourceHash?.trim().toLowerCase() : undefined;

  // 1. identical
  if (inputSetA.size > 0 && setsEqual(inputSetA, inputSetB)) {
    return {
      relation: "identical",
      reason: "Identical input file hashes",
      ...diag,
    };
  }
  const eitherTruncated = a.rowFingerprintsTruncated === true || b.rowFingerprintsTruncated === true;
  const eitherMissingFingerprints = a.rowFingerprintsMissing === true || b.rowFingerprintsMissing === true;
  if (!eitherTruncated && !eitherMissingFingerprints && rowMetrics.isIdenticalMultiset) {
    return {
      relation: "identical",
      reason: "Identical canonical row fingerprint multiset",
      ...diag,
    };
  }
  if (
    passageHashA &&
    passageHashB &&
    passageHashA === passageHashB
  ) {
    if (metaA?.passagePage !== undefined && metaB?.passagePage !== undefined && metaA.passagePage === metaB.passagePage) {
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

  // 2. overlapping (any confirmed shared observation, identifier, cohort, or lineage)
  if (inputSetA.size > 0 && inputSetB.size > 0 && hasIntersection(inputSetA, inputSetB)) {
    return {
      relation: "overlapping",
      reason: "Shared input file hash",
      ...diag,
    };
  }

  const directLineageA = new Set<string>([...inputSetA, ...toLowerTrimmedSet(a.derivedFromHashes)]);
  const directLineageB = new Set<string>([...inputSetB, ...toLowerTrimmedSet(b.derivedFromHashes)]);
  if (passageHashA && passageHashA.length > 0) {
    directLineageA.add(passageHashA);
  }
  if (passageHashB && passageHashB.length > 0) {
    directLineageB.add(passageHashB);
  }
  const parentsByHash = buildLineageParentGraph(a, b, passageHashA, passageHashB, options?.allChecks);
  const lineageA = expandLineageClosure(directLineageA, parentsByHash);
  const lineageB = expandLineageClosure(directLineageB, parentsByHash);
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

  const samplingA = resolveConfirmedSamplingProvenance(a, metaA, options?.sourceSamplingRecords);
  const samplingB = resolveConfirmedSamplingProvenance(b, metaB, options?.sourceSamplingRecords);

  if (samplingA.confirmed && samplingB.confirmed) {
    if (hasIntersection(samplingA.cohortIds, samplingB.cohortIds)) {
      return {
        relation: "overlapping",
        reason: "Shared scientist-confirmed cohort identifier",
        ...diag,
      };
    }
  }

  const unitsA = extractUnitIdentities(a);
  const unitsB = extractUnitIdentities(b);
  const sampleIdColIssueA = samplingA.confirmed ? findConfirmedSampleIdColumnIssue(a, metaA, samplingA) : undefined;
  const sampleIdColIssueB = samplingB.confirmed ? findConfirmedSampleIdColumnIssue(b, metaB, samplingB) : undefined;
  const sampleIdColExplicitMismatchA = sampleIdColIssueA?.kind === "mismatch";
  const sampleIdColExplicitMismatchB = sampleIdColIssueB?.kind === "mismatch";
  if (
    a.unitKind === "global" &&
    b.unitKind === "global" &&
    unitsA.hasAny &&
    unitsB.hasAny &&
    !sampleIdColExplicitMismatchA &&
    !sampleIdColExplicitMismatchB
  ) {
    if (doUnitIdentitiesOverlap(unitsA, unitsB)) {
      return {
        relation: "overlapping",
        reason: "Shared global experimental unit IDs",
        ...diag,
      };
    }
  }

  const localA = getScopedLocalUnitIdentities(a, unitsA);
  const localB = getScopedLocalUnitIdentities(b, unitsB);
  if (
    localA &&
    localB &&
    localA.studyId === localB.studyId &&
    !sampleIdColExplicitMismatchA &&
    !sampleIdColExplicitMismatchB &&
    doUnitIdentitiesOverlap(localA.identities, localB.identities)
  ) {
    return {
      relation: "overlapping",
      reason: `Shared study-scoped local unit IDs within study "${localA.studyId}"`,
      ...diag,
    };
  }

  const distinctLocalStudies =
    localA !== null && localB !== null && localA.studyId !== localB.studyId;
  const anySharedIdSystem =
    samplingA.confirmed &&
    samplingB.confirmed &&
    hasIntersection(samplingA.idSystems, samplingB.idSystems);
  const allIdSystemsComparable =
    samplingA.confirmed &&
    samplingB.confirmed &&
    areAllIdSystemsComparable(samplingA.idSystems, samplingB.idSystems);
  if (
    anySharedIdSystem &&
    !distinctLocalStudies &&
    !sampleIdColExplicitMismatchA &&
    !sampleIdColExplicitMismatchB &&
    unitsA.hasAny &&
    unitsB.hasAny &&
    doUnitIdentitiesOverlap(unitsA, unitsB)
  ) {
    return {
      relation: "overlapping",
      reason: "Shared sample IDs within the same scientist-confirmed sampleIdSystem",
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

  if (eitherFetchedPassage) {
    return {
      relation: "unknown",
      reason: "Independence not established for fetched literature",
      ...diag,
    };
  }

  if (metaA?.kind === "passage" || metaB?.kind === "passage") {
    return {
      relation: "unknown",
      reason: "Paper passage checks cannot establish independent measured-data replication",
      ...diag,
    };
  }

  if (eitherMissingFingerprints) {
    return {
      relation: "unknown",
      reason: "Row fingerprints missing on disk — cannot verify non-overlap",
      ...diag,
    };
  }

  if (
    (hasAnyTabularInput(metaA, samplingA) && rowMetrics.totalA === 0) ||
    (hasAnyTabularInput(metaB, samplingB) && rowMetrics.totalB === 0)
  ) {
    return {
      relation: "unknown",
      reason: "Row fingerprints missing or empty for tabular input — cannot verify non-overlap",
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

  // 3. disjoint (strict v1.4 criteria — ALL 5 conditions required)
  // Condition 1: both checks must be eligible measured data checks with non-empty inputHashes.
  if (!isMetaEligibleMeasuredData(a, metaA) || !isMetaEligibleMeasuredData(b, metaB)) {
    return {
      relation: "unknown",
      reason: "Both checks must be eligible measured data checks to establish independent replication",
      ...diag,
    };
  }

  // Condition 2 (non-empty non-overlapping inputHashes & zero transitive derivedFromHashes overlap) and
  // Condition 3 (!eitherTruncated && !eitherMissingFingerprints && non-empty tabular fingerprints && sharedRowCount === 0) are already satisfied here.

  // Condition 4: trusted scientist-confirmed SourceSamplingRecords on EVERY contributing measured input of
  // both checks matching exact SHA-256 hashes with distinct cohortIds and confirmed sampleIdColumn.
  if (!samplingA.confirmed || !samplingB.confirmed) {
    return {
      relation: "unknown",
      reason:
        "Scientist-confirmed sampling provenance records matching exact source hashes are required for all contributing datasets to verify independent replication",
      ...diag,
    };
  }

  if (sampleIdColIssueA !== undefined) {
    return {
      relation: "unknown",
      reason: sampleIdColIssueA.reason,
      ...diag,
    };
  }
  if (sampleIdColIssueB !== undefined) {
    return {
      relation: "unknown",
      reason: sampleIdColIssueB.reason,
      ...diag,
    };
  }

  // Condition 5: comparable non-overlapping sample IDs (unitIds or unitIdHashes non-empty on both with
  // all-pairs comparable scientist-confirmed sampleIdSystem across every contributing input, and zero intersection).
  if (!unitsA.hasAny || !unitsB.hasAny) {
    const hasConfirmedEmptyColumn =
      (!unitsA.hasAny &&
        samplingA.records.some((rec) => Boolean(rec.sampleIdColumn?.trim())) &&
        sampleIdColIssueA === undefined) ||
      (!unitsB.hasAny &&
        samplingB.records.some((rec) => Boolean(rec.sampleIdColumn?.trim())) &&
        sampleIdColIssueB === undefined);
    return {
      relation: "unknown",
      reason: hasConfirmedEmptyColumn
        ? "Cannot verify independent replication: confirmed sample ID column contains no non-empty IDs"
        : "Comparable non-overlapping sample IDs (unitIds) are required on both datasets to verify independent replication",
      ...diag,
    };
  }
  if (!allIdSystemsComparable) {
    return {
      relation: "unknown",
      reason:
        "Datasets use incompatible sample ID systems across contributing files; independence cannot be verified",
      ...diag,
    };
  }
  if (doUnitIdentitiesOverlap(unitsA, unitsB)) {
    if (distinctLocalStudies) {
      return {
        relation: "unknown",
        reason:
          "Local sample IDs share labels across studies; use non-overlapping study-scoped or global sample IDs to verify independent replication",
        ...diag,
      };
    }
    return {
      relation: "overlapping",
      reason: "Shared sample identifiers across datasets",
      ...diag,
    };
  }

  if (a.hasMissingUnitIds === true || b.hasMissingUnitIds === true) {
    return {
      relation: "unknown",
      reason:
        "Cannot verify independent replication: one or more rows have a blank value in the confirmed sample ID column",
      ...diag,
    };
  }

  return {
    relation: "disjoint",
    reason: "Scientist-confirmed independent cohorts with comparable non-overlapping sample IDs and zero row overlap",
    ...diag,
  };
}

export function extractCheckRelationMeta(check: Check): CheckRelationMeta {
  return {
    kind: check.kind,
    ...(check.passage ? { passageSourceHash: check.passage.sourceHash, passagePage: check.passage.page } : {}),
    ...(check.origin !== undefined ? { origin: check.origin } : {}),
    declaredInputs: check.declaredInputs,
    ...(check.evidenceSourceKind !== undefined ? { evidenceSourceKind: check.evidenceSourceKind } : {}),
    ...(check.kind === "data" ? { isEligibleMeasuredData: isEligibleMeasuredDataCheck(check) } : {}),
    ...(check.lastRun?.inputHashes !== undefined ? { runInputHashes: check.lastRun.inputHashes } : {}),
    ...(check.lastRun?.inputFileKinds !== undefined ? { inputFileKinds: check.lastRun.inputFileKinds } : {}),
  };
}

/**
 * Computes the exact maximum clique of the pairwise-disjointness graph using
 * Bron-Kerbosch with Tomita pivoting and branch-and-bound pruning.
 */
export function computeMaxDisjointClique(
  checks: readonly Check[],
  options?: ClassifyDataRelationOptions,
): MaxDisjointCliqueResult {
  const n = checks.length;
  if (n === 0) {
    return { K: 0, cliqueIds: [], hasUnknownPair: false, pairwise: [] };
  }

  const adj: Set<number>[] = Array.from({ length: n }, () => new Set<number>());
  const pairwise: Array<{ a: string; b: string; relation: DataRelation }> = [];
  let hasUnknownPair = false;

  const mergedAllChecks: Record<string, Check> = { ...(options?.allChecks ?? {}) };
  for (const chk of checks) {
    mergedAllChecks[chk.id] = chk;
  }
  const effectiveOptions: ClassifyDataRelationOptions = {
    ...(options ?? {}),
    allChecks: mergedAllChecks,
  };

  for (let i = 0; i < n; i += 1) {
    const checkA = checks[i]!;
    const metaA = extractCheckRelationMeta(checkA);
    for (let j = i + 1; j < n; j += 1) {
      const checkB = checks[j]!;
      const metaB = extractCheckRelationMeta(checkB);
      const relation = classifyDataRelation(checkA.dataUnit, checkB.dataUnit, metaA, metaB, effectiveOptions);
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
