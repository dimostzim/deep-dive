import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { createBreakItPrompt } from "../../src/v2/agent-prompts.ts";
import { buildLabelPermutationParams, createLabelPermutationScript } from "../../src/v2/break-it.ts";
import { profileCsvFile } from "../../src/v2/csv-profile.ts";
import { computeClaimWordingBasis, formatClaimWhySentence, renderDraftHtml, renderDraftMarkdown } from "../../src/v2/draft-renderer.ts";
import {
  computePrimaryStatus,
  computeSupersededCheckIds,
  computeSupersededCheckIdsForClaim,
  computeTargetCheckRunHash,
  effectiveVerdict,
  evaluateCheckFreshness,
  evaluateProject,
  gradeIntervalPrediction,
  isEligibleMeasuredDataCheck,
  predictionsOverlap,
} from "../../src/v2/evaluator.ts";
import { classifyLiveClaimBucket } from "../../src/v2/claim-buckets.ts";
import {
  classifyDataRelation,
  computeMaxDisjointClique,
  hashNormalizedSampleId,
  normalizeSampleIdForOverlap,
} from "../../src/v2/independence.ts";
import { classifyInputFileKind } from "../../src/v2/tabular-format.ts";
import { formatHalfAwayFromZero, parseValueRefs, resolveClaimText, stringifyTableKey } from "../../src/v2/live-values.ts";
import {
  createProjectFolder,
  extractCsvDataUnit,
  readOnDiskCheckHashes,
  sha256File,
  sha256Text,
  writeCheckFiles,
  writeCheckParams,
} from "../../src/v2/store.ts";
import {
  acceptChange,
  appendAgentCheck,
  computeBriefingDiff,
  detachEvidence,
  proposeChange,
  reclassifyEvidence,
  rejectChange,
} from "../../src/v2/tracked-changes.ts";
import type { Check, Claim, DataUnit, DraftProject, SourceSamplingRecord } from "../../src/v2/types.ts";
import { V2_SCHEMA_VERSION } from "../../src/v2/types.ts";

const REF_SOURCES_DIR = path.resolve(process.cwd(), "test/reference-board/sources");

function makeDataUnit(overrides: Partial<DataUnit> = {}): DataUnit {
  return {
    unitIds: [],
    inputHashes: [],
    derivedFromHashes: [],
    cohortIds: [],
    rowFingerprintCounts: {},
    ...overrides,
  };
}

function makeDataCheck(id: string, overrides: Partial<Check> = {}): Check {
  const verdict = overrides.verdict ?? "supports";
  const resultVerdict = verdict === "stale" ? "supports" : verdict;
  const inputHash = sha256Text(`input-${id}`);
  const effectiveDataUnit = overrides.dataUnit ?? makeDataUnit({ inputHashes: [inputHash] });
  const defaultInputHashes: Record<string, string> = {};
  effectiveDataUnit.inputHashes.forEach((h, idx) => {
    defaultInputHashes[idx === 0 ? `${id}.csv` : `${id}-${idx}.csv`] = h;
  });
  return {
    id,
    kind: "data",
    title: `Check ${id}`,
    role: "primary",
    verdict,
    summary: `Summary for ${id}`,
    dataUnit: effectiveDataUnit,
    declaredInputs: Object.keys(defaultInputHashes),
    result:
      verdict === "failed"
        ? undefined
        : {
            verdict: resultVerdict,
            summary: `Result summary for ${id}`,
            metrics: { effect: 12.345 },
          },
    lastRun: {
      command: "python3",
      args: ["script.py", "--params", "params.json", "--out", "out"],
      pythonVersion: "3.12.0",
      scriptHash: sha256Text(`script-${id}`),
      paramsHash: sha256Text(`params-${id}`),
      inputHashes: defaultInputHashes,
      resultHash: verdict === "failed" ? "" : sha256Text(`result-${id}`),
      exitCode: verdict === "failed" ? 1 : 0,
      durationMs: 10,
      ranAt: "2026-12-15T00:00:00Z",
    },
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-15T00:00:00Z",
    ...overrides,
  };
}

function makePassageCheck(id: string, sourceHash: string, page: number, overrides: Partial<Check> = {}): Check {
  return {
    id,
    kind: "passage",
    title: `Passage ${id}`,
    role: "primary",
    verdict: "supports",
    summary: `Passage summary for ${id}`,
    dataUnit: makeDataUnit({ inputHashes: [sourceHash] }),
    declaredInputs: [`${id}.pdf`],
    passage: {
      sourceFile: `${id}.pdf`,
      sourceHash,
      page,
      quote: "Quoted finding.",
    },
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-15T00:00:00Z",
    ...overrides,
  };
}

function makeProject(
  claims: Claim[],
  checks: Check[],
  overrides: Partial<DraftProject> = {},
): DraftProject {
  const checkMap: Record<string, Check> = {};
  for (const c of checks) checkMap[c.id] = c;
  return {
    schemaVersion: V2_SCHEMA_VERSION,
    id: "test-proj",
    title: "Test Project",
    question: "Does X cause Y?",
    scopeNotes: "",
    requireBreakItForReplication: true,
    claims,
    checks: checkMap,
    trackedChanges: [],
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Invariant 1: Data-Unit Independence & Exact Maximum Disjoint Clique (K)
// ---------------------------------------------------------------------------

test("Counterexamples 1-6: real Reference Board CSVs and row-multiset / lineage / cohort overlap rules", async () => {
  const v1 = await extractCsvDataUnit(path.join(REF_SOURCES_DIR, "growth-rates.csv"), {
    unitColumn: "plate",
    unitKind: "global",
    cohortIds: ["lab-1-tr9"],
  });
  const v2 = await extractCsvDataUnit(path.join(REF_SOURCES_DIR, "new-version/growth-rates.csv"), {
    unitColumn: "plate",
    unitKind: "global",
    cohortIds: ["lab-1-tr9"],
  });
  const copy = await extractCsvDataUnit(path.join(REF_SOURCES_DIR, "growth-rates-copy.csv"), {
    unitColumn: "plate",
    unitKind: "global",
    cohortIds: ["lab-1-tr9"],
  });
  const lab2 = await extractCsvDataUnit(path.join(REF_SOURCES_DIR, "second-lab-growth-rates.csv"), {
    unitColumn: "plate",
    unitKind: "global",
    cohortIds: ["lab-2-tr9"],
  });

  // 1. Copy vs v2 -> identical.
  const copyVsV2 = classifyDataRelation(copy, v2);
  assert.equal(copyVsV2.relation, "identical");
  assert.equal(copyVsV2.sharedRowCount, 192);
  assert.equal(copyVsV2.rowOverlapRatio, 1);

  // 2. v1 (3 plates) vs v2 (4 plates) -> overlapping (144 shared rows).
  const v1VsV2 = classifyDataRelation(v1, v2);
  assert.equal(v1VsV2.relation, "overlapping");
  assert.equal(v1VsV2.sharedRowCount, 144);
  assert.equal(v1VsV2.rowOverlapRatio, 1);

  // 3. Lab 1 vs Lab 2 -> unknown WITHOUT scientist-confirmed SourceSamplingRecords,
  //    and disjoint WITH scientist-confirmed SourceSamplingRecords matching exact file hashes!
  const lab1VsLab2Unconfirmed = classifyDataRelation(v2, lab2);
  assert.equal(lab1VsLab2Unconfirmed.relation, "unknown");
  assert.equal(lab1VsLab2Unconfirmed.sharedRowCount, 0);
  assert.equal(lab1VsLab2Unconfirmed.rowOverlapRatio, 0);

  const samplingRecordsMissingCol: Record<string, SourceSamplingRecord> = {
    "new-version/growth-rates.csv": {
      sourceFile: "new-version/growth-rates.csv",
      sourceHash: v2.inputHashes[0]!,
      sampledPopulation: "Lab 1 TR-9 plates v2",
      sampleIdSystem: "plate",
      cohortId: "lab-1-tr9",
      confirmedBy: "scientist",
      confirmedAt: "2026-12-15T00:00:00Z",
    },
    "second-lab-growth-rates.csv": {
      sourceFile: "second-lab-growth-rates.csv",
      sourceHash: lab2.inputHashes[0]!,
      sampledPopulation: "Lab 2 TR-9 plates",
      sampleIdSystem: "plate",
      cohortId: "lab-2-tr9",
      confirmedBy: "scientist",
      confirmedAt: "2026-12-15T00:00:00Z",
    },
  };
  // MF #1: Missing scientist-confirmed sampleIdColumn on tabular sources MUST yield "unknown" (NOT "disjoint")!
  const lab1VsLab2MissingCol = classifyDataRelation(v2, lab2, undefined, undefined, {
    sourceSamplingRecords: samplingRecordsMissingCol,
  });
  assert.equal(lab1VsLab2MissingCol.relation, "unknown");
  assert.match(lab1VsLab2MissingCol.reason, /sampleIdColumn/i);

  const samplingRecords: Record<string, SourceSamplingRecord> = {
    "new-version/growth-rates.csv": {
      ...samplingRecordsMissingCol["new-version/growth-rates.csv"]!,
      sampleIdColumn: "plate",
    },
    "second-lab-growth-rates.csv": {
      ...samplingRecordsMissingCol["second-lab-growth-rates.csv"]!,
      sampleIdColumn: "plate",
    },
  };
  const lab1VsLab2 = classifyDataRelation(v2, lab2, undefined, undefined, {
    sourceSamplingRecords: samplingRecords,
  });
  assert.equal(lab1VsLab2.relation, "disjoint");
  assert.equal(lab1VsLab2.sharedRowCount, 0);
  assert.equal(lab1VsLab2.rowOverlapRatio, 0);

  // 4. Multiplicity difference: {h1: 2} vs {h1: 1} is NOT identical, it is overlapping!
  const multA = makeDataUnit({ inputHashes: ["ha"], rowFingerprintCounts: { r1: 2 } });
  const multB = makeDataUnit({ inputHashes: ["hb"], rowFingerprintCounts: { r1: 1 } });
  const multRel = classifyDataRelation(multA, multB);
  assert.equal(multRel.relation, "overlapping");
  assert.equal(multRel.sharedRowCount, 1);
  assert.equal(multRel.rowOverlapRatio, 1);

  // 5. Even 1 single shared row out of 1,000 rows MUST be overlapping (never thresholded away!).
  const bigA: Record<string, number> = { shared: 1 };
  const bigB: Record<string, number> = { shared: 1 };
  for (let i = 0; i < 999; i += 1) {
    bigA[`a-${i}`] = 1;
    bigB[`b-${i}`] = 1;
  }
  const tinyOverlap = classifyDataRelation(
    makeDataUnit({ inputHashes: ["ha"], cohortIds: ["c1"], rowFingerprintCounts: bigA }),
    makeDataUnit({ inputHashes: ["hb"], cohortIds: ["c2"], rowFingerprintCounts: bigB }),
  );
  assert.equal(tinyOverlap.relation, "overlapping");
  assert.equal(tinyOverlap.sharedRowCount, 1);
  assert.equal(tinyOverlap.rowOverlapRatio, 0.001);

  // 6. Transitive lineage (derivedFromHashes): paper derived from CSV or two derived checks -> overlapping.
  const paperDerived = makeDataUnit({ inputHashes: ["pdf-hash"], derivedFromHashes: v1.inputHashes });
  assert.equal(classifyDataRelation(v1, paperDerived).relation, "overlapping");

  const derived1 = makeDataUnit({ inputHashes: ["d1"], derivedFromHashes: ["upstream-raw"], cohortIds: ["c1"] });
  const derived2 = makeDataUnit({ inputHashes: ["d2"], derivedFromHashes: ["upstream-raw"], cohortIds: ["c2"] });
  assert.equal(classifyDataRelation(derived1, derived2).relation, "overlapping");

  // Same passage source + same page -> identical; same passage source + equal non-empty cohorts -> identical.
  assert.equal(
    classifyDataRelation(
      makeDataUnit(),
      makeDataUnit(),
      { kind: "passage", passageSourceHash: "pdf1", passagePage: 4 },
      { kind: "passage", passageSourceHash: "pdf1", passagePage: 4 },
    ).relation,
    "identical",
  );
  assert.equal(
    classifyDataRelation(
      makeDataUnit({ cohortIds: ["gse-1"] }),
      makeDataUnit({ cohortIds: ["gse-1"] }),
      { kind: "passage", passageSourceHash: "pdf1", passagePage: 2 },
      { kind: "passage", passageSourceHash: "pdf1", passagePage: 5 },
    ).relation,
    "identical",
  );
});

test("Counterexamples 7-9: unscoped local IDs, study-scoped local IDs, and row-fingerprint inequality alone", () => {
  // 7. Unscoped local IDs (well A1..A4 without studyId) NEVER establish overlap OR disjointness -> unknown!
  const unscopedSameA = makeDataUnit({
    inputHashes: ["h1"],
    unitKind: "local",
    unitIds: ["A1", "A2"],
  });
  const unscopedSameB = makeDataUnit({
    inputHashes: ["h2"],
    unitKind: "local",
    unitIds: ["A1", "A2"],
  });
  const unscopedDiffB = makeDataUnit({
    inputHashes: ["h3"],
    unitKind: "local",
    unitIds: ["B1", "B2"],
  });
  assert.equal(classifyDataRelation(unscopedSameA, unscopedSameB).relation, "unknown");
  assert.equal(classifyDataRelation(unscopedSameA, unscopedDiffB).relation, "unknown");

  // 8. Scoped local IDs (unitKind: "local" WITH studyId):
  const study1A = makeDataUnit({
    inputHashes: ["h1"],
    unitKind: "local",
    unitColumn: "well",
    studyId: "lab-1",
    unitIds: ["A1", "A2"],
    rowFingerprintCounts: { r1: 1, r2: 1 },
  });
  const study1Overlap = makeDataUnit({ inputHashes: ["h2"], unitKind: "local", unitColumn: "well", studyId: "lab-1", unitIds: ["A2", "A3"] });
  const study1OtherWells = makeDataUnit({ inputHashes: ["h3"], unitKind: "local", unitColumn: "well", studyId: "lab-1", unitIds: ["B1", "B2"] });
  const study2SameWellNames = makeDataUnit({ inputHashes: ["h4"], unitKind: "local", unitColumn: "well", studyId: "lab-2", unitIds: ["A1", "A2"] });

  assert.equal(classifyDataRelation(study1A, study1Overlap).relation, "overlapping");
  assert.equal(classifyDataRelation(study1A, study1OtherWells).relation, "unknown"); // same study -> NEVER disjoint
  // Bare studyId + overlapping local well names NEVER establish disjointness (requires confirmed records + non-overlapping IDs).
  assert.equal(classifyDataRelation(study1A, study2SameWellNames).relation, "unknown");

  const study2DistinctIds = makeDataUnit({
    inputHashes: ["h5"],
    unitKind: "local",
    unitColumn: "well",
    studyId: "lab-2",
    unitIds: ["L2-A1", "L2-A2"],
    rowFingerprintCounts: { r3: 1, r4: 1 },
  });
  const localRecords: Record<string, SourceSamplingRecord> = {
    "s1.csv": { sourceFile: "s1.csv", sourceHash: "h1", sampledPopulation: "Study 1", sampleIdSystem: "well_plate", sampleIdColumn: "well", cohortId: "s1", confirmedBy: "scientist", confirmedAt: "2026-12-15T00:00:00Z" },
    "s2.csv": { sourceFile: "s2.csv", sourceHash: "h5", sampledPopulation: "Study 2", sampleIdSystem: "well_plate", sampleIdColumn: "well", cohortId: "s2", confirmedBy: "scientist", confirmedAt: "2026-12-15T00:00:00Z" },
  };
  assert.equal(classifyDataRelation(study1A, study2DistinctIds, undefined, undefined, { sourceSamplingRecords: localRecords }).relation, "disjoint");

  // 9. Row-fingerprint inequality alone (raw CSV vs aggregated summary CSV with zero shared rows and no cohort/global/scoped provenance) -> unknown!
  const rawOnly = makeDataUnit({ inputHashes: ["raw"], rowFingerprintCounts: { r1: 1, r2: 1 } });
  const summaryOnly = makeDataUnit({ inputHashes: ["sum"], rowFingerprintCounts: { s1: 1 } });
  const rawVsSummary = classifyDataRelation(rawOnly, summaryOnly);
  assert.equal(rawVsSummary.relation, "unknown");
  assert.equal(rawVsSummary.sharedRowCount, 0);
  assert.equal(rawVsSummary.rowOverlapRatio, 0);

  // Two papers with no cohort/unit provenance -> unknown.
  const paperA = makeDataUnit({ inputHashes: ["pdf-a"] });
  const paperB = makeDataUnit({ inputHashes: ["pdf-b"] });
  assert.equal(
    classifyDataRelation(
      paperA,
      paperB,
      { kind: "passage", passageSourceHash: "pdf-a", passagePage: 1 },
      { kind: "passage", passageSourceHash: "pdf-b", passagePage: 1 },
    ).relation,
    "unknown",
  );
});

test("Counterexample 10: exact maximum clique K is immune to pooled-analysis collapse and unknown-paper inflation", () => {
  assert.deepEqual(computeMaxDisjointClique([]), { K: 0, cliqueIds: [], hasUnknownPair: false, pairwise: [] });

  const chkA = makeDataCheck("chk-a", {
    dataUnit: makeDataUnit({ inputHashes: ["ha"], unitKind: "global", unitColumn: "pid", unitIds: ["1", "2"], rowFingerprintCounts: { ra1: 1, ra2: 1 } }),
  });
  const chkB = makeDataCheck("chk-b", {
    dataUnit: makeDataUnit({ inputHashes: ["hb"], unitKind: "global", unitColumn: "pid", unitIds: ["3", "4"], rowFingerprintCounts: { rb1: 1, rb2: 1 } }),
  });
  const chkPooled = makeDataCheck("chk-pooled", {
    dataUnit: makeDataUnit({ inputHashes: ["hc"], unitKind: "global", unitColumn: "pid", unitIds: ["1", "2", "3", "4"], rowFingerprintCounts: { ra1: 1, rb1: 1 } }),
  });
  const chkUnknown = makePassageCheck("chk-unknown", "pdf-u", 3, {
    dataUnit: makeDataUnit({ inputHashes: ["pdf-u"] }),
  });

  // Single check -> K = 1.
  const single = computeMaxDisjointClique([chkA]);
  assert.equal(single.K, 1);
  assert.deepEqual(single.cliqueIds, ["chk-a"]);

  const cliqueSamplingRecords: Record<string, SourceSamplingRecord> = {
    "chk-a.csv": { sourceFile: "chk-a.csv", sourceHash: "ha", sampledPopulation: "Cohort A", sampleIdSystem: "pid", sampleIdColumn: "pid", cohortId: "ca", confirmedBy: "scientist", confirmedAt: "2026-12-15T00:00:00Z" },
    "chk-b.csv": { sourceFile: "chk-b.csv", sourceHash: "hb", sampledPopulation: "Cohort B", sampleIdSystem: "pid", sampleIdColumn: "pid", cohortId: "cb", confirmedBy: "scientist", confirmedAt: "2026-12-15T00:00:00Z" },
    "chk-d.csv": { sourceFile: "chk-d.csv", sourceHash: "hd", sampledPopulation: "Cohort D", sampleIdSystem: "pid", sampleIdColumn: "pid", cohortId: "cd", confirmedBy: "scientist", confirmedAt: "2026-12-15T00:00:00Z" },
  };

  // Without confirmed sampling records, K stays 1.
  assert.equal(computeMaxDisjointClique([chkA, chkB]).K, 1);

  // Disjoint A + B + pooled C + unknown U (with confirmed sampling records):
  // Naive connected components on non-disjointness would collapse {A, B, C} into 1 component.
  // Maximum clique on disjointness graph MUST preserve K = 2 ({A, B}) and report hasUnknownPair = true!
  const res = computeMaxDisjointClique([chkA, chkB, chkPooled, chkUnknown], {
    sourceSamplingRecords: cliqueSamplingRecords,
  });
  assert.equal(res.K, 2);
  assert.deepEqual(res.cliqueIds.sort(), ["chk-a", "chk-b"]);
  assert.equal(res.hasUnknownPair, true);

  // Two unknown papers alone -> K = 1, hasUnknownPair = true.
  const chkUnknown2 = makePassageCheck("chk-unknown-2", "pdf-u2", 1, {
    dataUnit: makeDataUnit({ inputHashes: ["pdf-u2"] }),
  });
  const twoUnknown = computeMaxDisjointClique([chkUnknown, chkUnknown2], {
    sourceSamplingRecords: cliqueSamplingRecords,
  });
  assert.equal(twoUnknown.K, 1);
  assert.equal(twoUnknown.hasUnknownPair, true);

  // 3-way disjoint clique + overlapping hub -> K = 3.
  const chkD = makeDataCheck("chk-d", {
    dataUnit: makeDataUnit({ inputHashes: ["hd"], unitKind: "global", unitColumn: "pid", unitIds: ["5", "6"], rowFingerprintCounts: { rd1: 1, rd2: 1 } }),
  });
  const chkHub = makeDataCheck("chk-hub", {
    dataUnit: makeDataUnit({ inputHashes: ["hh"], unitKind: "global", unitColumn: "pid", unitIds: ["1", "3", "5"], rowFingerprintCounts: { rh1: 1 } }),
  });
  const triple = computeMaxDisjointClique([chkA, chkB, chkD, chkHub], {
    sourceSamplingRecords: cliqueSamplingRecords,
  });
  assert.equal(triple.K, 3);
  assert.deepEqual(triple.cliqueIds.sort(), ["chk-a", "chk-b", "chk-d"]);
  assert.equal(triple.hasUnknownPair, false);
});

// ---------------------------------------------------------------------------
// Invariant 3 (Live Values): Parsing, Rounding, Keyed Tables, Broken Refs
// ---------------------------------------------------------------------------

test("Counterexamples 13-16: live values parser, malformed detection, keyed tables, non-finite rejection, half-away-from-zero rounding", () => {
  // Deterministic half-away-from-zero rounding (including IEEE-754 toFixed traps!).
  assert.equal(formatHalfAwayFromZero(1.005, 2), "1.01");
  assert.equal(formatHalfAwayFromZero(35.855, 2), "35.86");
  assert.equal(formatHalfAwayFromZero(-1.005, 2), "-1.01");
  assert.equal(formatHalfAwayFromZero(2.5, 0), "3");
  assert.equal(formatHalfAwayFromZero(-2.5, 0), "-3");
  assert.equal(formatHalfAwayFromZero(-0.001, 1), "0.0");
  assert.equal(formatHalfAwayFromZero(0, 3), "0.000");
  assert.equal(formatHalfAwayFromZero(0.0000015, 6), "0.000002");
  assert.throws(() => formatHalfAwayFromZero(Number.NaN, 2), /non-finite/);
  assert.throws(() => formatHalfAwayFromZero(1.2, 7), /between 0 and 6/);

  // Malformed placeholders detection.
  const parsed = parseValueRefs(
    "A={{chk-1:val:.2f}} B={{chk-1:val:.9f}} C={{chk-1:table[north].slope:.1f}} D={{BadID:x}} E={{chk-1:table[0]}} F={{unclosed",
  );
  assert.equal(parsed.refs.length, 2);
  assert.equal(parsed.refs[0]?.checkId, "chk-1");
  assert.equal(parsed.refs[1]?.kind, "table");
  assert.equal(parsed.malformedRefs.length, 4);
  assert.match(parsed.malformedRefs[0]!.reason, /outside allowed range/);
  assert.match(parsed.malformedRefs[3]!.reason, /Unclosed/);

  // Nested unclosed {{ followed by valid ref still parses the valid ref and flags the unclosed one.
  const nested = parseValueRefs("bad {{oops {{chk-1:x}}");
  assert.equal(nested.malformedRefs.length, 1);
  assert.equal(nested.refs.length, 1);
  assert.equal(nested.refs[0]?.raw, "{{chk-1:x}}");

  // Resolve claim text: linked vs unlinked, stale, failed, keyed table, duplicate table keys, non-finite metrics.
  const chkGood = makeDataCheck("chk-good", {
    result: {
      verdict: "supports",
      summary: "ok",
      metrics: { rate: 1.005, label: "WT", nanVal: Number.NaN, infVal: Number.POSITIVE_INFINITY },
      table: {
        keyColumn: "region",
        columns: ["region", "slope"],
        rows: [
          { region: "north", slope: 35.855 },
          { region: "south", slope: -2.5 },
        ],
      },
    },
  });
  const chkUnlinked = makeDataCheck("chk-unlinked", {
    result: { verdict: "supports", summary: "ok", metrics: { x: 42 } },
  });
  const chkDupTable = makeDataCheck("chk-duptable", {
    result: {
      verdict: "supports",
      summary: "dup",
      metrics: {},
      table: {
        keyColumn: "region",
        columns: ["region", "slope"],
        rows: [
          { region: "north", slope: 1.0 },
          { region: "north", slope: 2.0 },
        ],
      },
    },
  });
  const chkStale = makeDataCheck("chk-stale", {
    result: { verdict: "supports", summary: "stale", metrics: { x: 9 } },
  });
  const chkFailed = makeDataCheck("chk-failed", { verdict: "failed", result: undefined });

  const checksById: Record<string, Check> = {
    [chkGood.id]: chkGood,
    [chkUnlinked.id]: chkUnlinked,
    [chkDupTable.id]: chkDupTable,
    [chkStale.id]: chkStale,
    [chkFailed.id]: chkFailed,
  };

  const claim: Claim = {
    id: "clm-vals",
    text: [
      "ok={{chk-good:rate:.2f}}",
      "tbl={{chk-good:table[north].slope:.2f}}",
      "idx={{chk-good:table[0].slope}}",
      "unlinked={{chk-unlinked:x}}",
      "stale={{chk-stale:x}}",
      "failed={{chk-failed:x}}",
      "dup={{chk-duptable:table[north].slope}}",
      "nan={{chk-good:nanVal:.1f}}",
      "inf={{chk-good:infVal:.1f}}",
      "strprec={{chk-good:label:.1f}}",
    ].join(" "),
    evidence: [
      { checkId: "chk-good", role: "primary" },
      { checkId: "chk-duptable", role: "context" },
      { checkId: "chk-stale", role: "replication" },
      { checkId: "chk-failed", role: "context" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
  };

  const resolved = resolveClaimText(claim, checksById, new Set(["chk-stale"]));
  assert.equal(resolved.bindings.length, 2);
  assert.equal(resolved.bindings[0]?.formatted, "1.01");
  assert.equal(resolved.bindings[1]?.formatted, "35.86");
  assert.equal(resolved.brokenRefs.length, 8);
  assert.match(resolved.renderedText, /ok=1\.01/);
  assert.match(resolved.renderedText, /tbl=35\.86/);
  assert.match(resolved.renderedText, /idx=\[MISSING: \{\{chk-good:table\[0\]\.slope\}\}\]/);
  assert.match(resolved.renderedText, /unlinked=\[MISSING: \{\{chk-unlinked:x\}\}\]/);
  assert.match(resolved.renderedText, /stale=\[STALE: \{\{chk-stale:x\}\}\]/);
  assert.match(resolved.renderedText, /failed=\[MISSING: \{\{chk-failed:x\}\}\]/);
  assert.match(resolved.renderedText, /dup=\[MISSING: \{\{chk-duptable:table\[north\]\.slope\}\}\]/);
  assert.match(resolved.renderedText, /nan=\[MISSING: \{\{chk-good:nanVal:\.1f\}\}\]/);
  assert.match(resolved.renderedText, /inf=\[MISSING: \{\{chk-good:infVal:\.1f\}\}\]/);
  assert.match(resolved.renderedText, /strprec=\[MISSING: \{\{chk-good:label:\.1f\}\}\]/);
});

// ---------------------------------------------------------------------------
// Invariant 2: Six-Predicate Lattice, Freshness on Disk, Controls, Competing
// ---------------------------------------------------------------------------

test("Counterexample 17: on-disk tampering of script, params, result, CSV input, or PDF marks check stale and sets T=true", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-fresh-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await createProjectFolder(dir, {
    id: "freshness-proj",
    title: "Freshness Check",
    question: "Are edits detected?",
  });
  await cp(path.join(REF_SOURCES_DIR, "growth-rates.csv"), path.join(dir, "sources/growth-rates.csv"));
  await cp(path.join(REF_SOURCES_DIR, "kx417-growth-paper.pdf"), path.join(dir, "sources/kx417-growth-paper.pdf"));

  const csvHash = await sha256File(path.join(dir, "sources/growth-rates.csv"));
  const pdfHash = await sha256File(path.join(dir, "sources/kx417-growth-paper.pdf"));
  const scriptContent = "print('v1')\n";
  const paramsObj = { cutoff: 10 };
  const paramsContent = `${JSON.stringify(paramsObj, null, 2)}\n`;
  const resultContent = `${JSON.stringify({ verdict: "supports", summary: "ok", metrics: { pct: 18.4 } })}\n`;

  const dataCheck = makeDataCheck("chk-data", {
    declaredInputs: ["growth-rates.csv"],
    dataUnit: makeDataUnit({ inputHashes: [csvHash], cohortIds: ["lab-1"] }),
    result: { verdict: "supports", summary: "ok", metrics: { pct: 18.4 } },
    lastRun: {
      command: "python3",
      args: ["script.py", "--params", "params.json", "--out", "out"],
      pythonVersion: "3.12.0",
      scriptHash: sha256Text(scriptContent),
      paramsHash: sha256Text(paramsContent),
      inputHashes: { "growth-rates.csv": csvHash },
      resultHash: sha256Text(resultContent),
      exitCode: 0,
      durationMs: 12,
      ranAt: "2026-12-15T00:00:00Z",
    },
  });
  const passageCheck = makePassageCheck("chk-pdf", pdfHash, 1, {
    declaredInputs: ["kx417-growth-paper.pdf"],
    passage: { sourceFile: "kx417-growth-paper.pdf", sourceHash: pdfHash, page: 1, quote: "text" },
  });

  await writeCheckFiles(dir, dataCheck, { script: scriptContent, params: paramsObj });
  await writeFile(path.join(dir, "checks/chk-data/out/result.json"), resultContent);
  await writeCheckFiles(dir, passageCheck);

  const claim: Claim = {
    id: "clm-1",
    text: "Effect is {{chk-data:pct:.1f}}%.",
    evidence: [
      { checkId: "chk-data", role: "primary" },
      { checkId: "chk-pdf", role: "replication" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
  };
  const project = makeProject([claim], [dataCheck, passageCheck]);

  // Initially completely fresh.
  const hashesFresh = await readOnDiskCheckHashes(dir, project);
  const evalFresh = evaluateProject(project, hashesFresh);
  assert.equal(evalFresh.checkFreshness["chk-data"]?.isStale, false);
  assert.equal(evalFresh.checkFreshness["chk-pdf"]?.isStale, false);
  assert.equal(evalFresh.claims[0]?.predicates.T, false);
  assert.equal(evalFresh.claims[0]?.primaryStatus, "observed");
  assert.equal(evalFresh.claims[0]?.renderedText, "Effect is 18.4%.");

  // 1. Edit params.json -> stale!
  await writeCheckParams(dir, "chk-data", { cutoff: 12 });
  let hashes = await readOnDiskCheckHashes(dir, project);
  assert.equal(evaluateCheckFreshness(dataCheck, hashes["chk-data"]).isStale, true);
  let evalStale = evaluateProject(project, hashes);
  assert.equal(evalStale.claims[0]?.predicates.T, true);
  assert.equal(evalStale.claims[0]?.primaryStatus, "stale");
  assert.match(evalStale.claims[0]!.renderedText, /\[STALE: \{\{chk-data:pct:\.1f\}\}\]/);
  await writeCheckParams(dir, "chk-data", paramsObj);

  // 2. Edit script.py -> stale!
  await writeFile(path.join(dir, "checks/chk-data/script.py"), "print('tampered')\n");
  hashes = await readOnDiskCheckHashes(dir, project);
  assert.equal(evaluateCheckFreshness(dataCheck, hashes["chk-data"]).isStale, true);
  await writeFile(path.join(dir, "checks/chk-data/script.py"), scriptContent);

  // 3. Edit out/result.json -> stale!
  await writeFile(path.join(dir, "checks/chk-data/out/result.json"), '{"verdict":"supports","summary":"hacked","metrics":{}}\n');
  hashes = await readOnDiskCheckHashes(dir, project);
  assert.equal(evaluateCheckFreshness(dataCheck, hashes["chk-data"]).isStale, true);
  await writeFile(path.join(dir, "checks/chk-data/out/result.json"), resultContent);

  // 4. Edit declared input CSV -> stale!
  await writeFile(path.join(dir, "sources/growth-rates.csv"), "a,b\n1,2\n");
  hashes = await readOnDiskCheckHashes(dir, project);
  assert.equal(evaluateCheckFreshness(dataCheck, hashes["chk-data"]).isStale, true);
  await cp(path.join(REF_SOURCES_DIR, "growth-rates.csv"), path.join(dir, "sources/growth-rates.csv"));

  // 5. Edit passage PDF -> passage check stale!
  await writeFile(path.join(dir, "sources/kx417-growth-paper.pdf"), "modified pdf bytes");
  hashes = await readOnDiskCheckHashes(dir, project);
  assert.equal(evaluateCheckFreshness(passageCheck, hashes["chk-pdf"]).isStale, true);
  assert.equal(evaluateProject(project, hashes).claims[0]?.primaryStatus, "stale");
});

test("Counterexamples 11-15 & 18: six-predicate lattice, controls, break-it failure vs fragility, opposite direction, competing claims", () => {
  // Priority verification: D > T > (S && F) > (S && K >= 2 && R) > S > untested.
  assert.equal(computePrimaryStatus({ S: true, K: 2, D: true, F: true, T: true, R: true }), "contradicted");
  assert.equal(computePrimaryStatus({ S: true, K: 2, D: false, F: true, T: true, R: true }), "stale");
  assert.equal(computePrimaryStatus({ S: true, K: 2, D: false, F: true, T: false, R: true }), "fragile");
  assert.equal(computePrimaryStatus({ S: true, K: 2, D: false, F: false, T: false, R: true }), "replicated");
  assert.equal(computePrimaryStatus({ S: true, K: 2, D: false, F: false, T: false, R: false }), "observed");
  assert.equal(computePrimaryStatus({ S: false, K: 0, D: false, F: false, T: false, R: true }), "untested");

  // Counterexample 11: passing negative control sets controlPassed=true, NEVER raises K from 1 to 2.
  const chkLab1 = makeDataCheck("chk-lab1", {
    dataUnit: makeDataUnit({ inputHashes: ["h-lab1"], cohortIds: ["lab-1"], unitKind: "global", unitColumn: "pid", unitIds: ["L1-1", "L1-2"], rowFingerprintCounts: { rl1: 1, rl2: 1 } }),
  });
  const chkControlPass = makeDataCheck("chk-ctrl-pass", {
    role: "control",
    verdict: "supports",
    dataUnit: makeDataUnit({ inputHashes: ["h-ctrl"], cohortIds: ["ctrl-1"] }),
  });
  const clmWithCtrl: Claim = {
    id: "clm-ctrl",
    text: "KX-417 increases growth.",
    evidence: [
      { checkId: "chk-lab1", role: "primary" },
      { checkId: "chk-ctrl-pass", role: "control" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
  };
  const evalCtrlPass = evaluateProject(makeProject([clmWithCtrl], [chkLab1, chkControlPass]));
  assert.equal(evalCtrlPass.claims[0]?.controlPassed, true);
  assert.equal(evalCtrlPass.claims[0]?.predicates.K, 1);
  assert.equal(evalCtrlPass.claims[0]?.primaryStatus, "observed");

  // Failing control WITHOUT refutesClaimOnFailure sets F=true, D=false -> fragile.
  const chkControlFail = makeDataCheck("chk-ctrl-fail", {
    role: "control",
    verdict: "contradicts",
    dataUnit: makeDataUnit({ inputHashes: ["h-ctrl-f"], cohortIds: ["ctrl-2"] }),
  });
  const evalCtrlFail = evaluateProject(
    makeProject(
      [{ ...clmWithCtrl, evidence: [{ checkId: "chk-lab1", role: "primary" }, { checkId: "chk-ctrl-fail", role: "control" }] }],
      [chkLab1, chkControlFail],
    ),
  );
  assert.equal(evalCtrlFail.claims[0]?.controlPassed, false);
  assert.equal(evalCtrlFail.claims[0]?.predicates.F, true);
  assert.equal(evalCtrlFail.claims[0]?.predicates.D, false);
  assert.equal(evalCtrlFail.claims[0]?.primaryStatus, "fragile");

  // Failing control WITH refutesClaimOnFailure=true sets BOTH D=true and F=true -> contradicted.
  const chkControlRefute = makeDataCheck("chk-ctrl-refute", {
    role: "control",
    verdict: "contradicts",
    refutesClaimOnFailure: true,
    dataUnit: makeDataUnit({ inputHashes: ["h-ctrl-r"], cohortIds: ["ctrl-3"] }),
  });
  const evalCtrlRefute = evaluateProject(
    makeProject(
      [{ ...clmWithCtrl, evidence: [{ checkId: "chk-lab1", role: "primary" }, { checkId: "chk-ctrl-refute", role: "control" }] }],
      [chkLab1, chkControlRefute],
    ),
  );
  assert.equal(evalCtrlRefute.claims[0]?.controlPassed, false);
  assert.equal(evalCtrlRefute.claims[0]?.predicates.D, true);
  assert.equal(evalCtrlRefute.claims[0]?.predicates.F, true);
  assert.equal(evalCtrlRefute.claims[0]?.primaryStatus, "contradicted");

  // Counterexample 14 & 15: requireBreakItForReplication + failed break-it sets R=false WITHOUT setting F=true or T=true!
  const chkLab2 = makeDataCheck("chk-lab2", {
    role: "replication",
    dataUnit: makeDataUnit({ inputHashes: ["h-lab2"], cohortIds: ["lab-2"], unitKind: "global", unitColumn: "pid", unitIds: ["L2-1", "L2-2"], rowFingerprintCounts: { rl3: 1, rl4: 1 } }),
  });
  const twoLabSampling: Record<string, SourceSamplingRecord> = {
    "chk-lab1.csv": { sourceFile: "chk-lab1.csv", sourceHash: "h-lab1", sampledPopulation: "Lab 1", sampleIdSystem: "pid", sampleIdColumn: "pid", cohortId: "lab-1", confirmedBy: "scientist", confirmedAt: "2026-12-15T00:00:00Z" },
    "chk-lab2.csv": { sourceFile: "chk-lab2.csv", sourceHash: "h-lab2", sampledPopulation: "Lab 2", sampleIdSystem: "pid", sampleIdColumn: "pid", cohortId: "lab-2", confirmedBy: "scientist", confirmedAt: "2026-12-15T00:00:00Z" },
  };
  const chkBreakPass = makeDataCheck("chk-bi-pass", {
    role: "break-it",
    verdict: "supports",
    targetCheckId: "chk-lab1",
    declaredInputs: chkLab1.declaredInputs,
    dataUnit: chkLab1.dataUnit,
    lastRun: { ...makeDataCheck("chk-bi-pass").lastRun!, inputHashes: chkLab1.lastRun!.inputHashes },
  });
  const chkBreakFail = makeDataCheck("chk-bi-crash", { role: "break-it", verdict: "failed", result: undefined });

  const clmTwoLabs: Claim = {
    id: "clm-rep",
    text: "Effect holds across labs.",
    evidence: [
      { checkId: "chk-lab1", role: "primary" },
      { checkId: "chk-lab2", role: "replication" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
  };

  // requireBreakItForReplication = true, 0 break-it -> K=2, R=false, observed!
  const evalNoBreakIt = evaluateProject(
    makeProject([clmTwoLabs], [chkLab1, chkLab2], { requireBreakItForReplication: true, sourceSamplingRecords: twoLabSampling }),
  );
  assert.equal(evalNoBreakIt.claims[0]?.predicates.K, 2);
  assert.equal(evalNoBreakIt.claims[0]?.predicates.R, false);
  assert.equal(evalNoBreakIt.claims[0]?.primaryStatus, "observed");

  // requireBreakItForReplication = false, 0 break-it -> K=2, R=true, replicated!
  const evalOptBreakIt = evaluateProject(
    makeProject([clmTwoLabs], [chkLab1, chkLab2], { requireBreakItForReplication: false, sourceSamplingRecords: twoLabSampling }),
  );
  assert.equal(evalOptBreakIt.claims[0]?.predicates.R, true);
  assert.equal(evalOptBreakIt.claims[0]?.primaryStatus, "replicated");

  // Adding a passing break-it -> replicated!
  const clmWithPassBreakIt: Claim = {
    ...clmTwoLabs,
    evidence: [...clmTwoLabs.evidence, { checkId: "chk-bi-pass", role: "break-it" }],
  };
  const evalPassBreakIt = evaluateProject(
    makeProject([clmWithPassBreakIt], [chkLab1, chkLab2, chkBreakPass], { sourceSamplingRecords: twoLabSampling }),
  );
  assert.equal(evalPassBreakIt.claims[0]?.predicates.R, true);
  assert.equal(evalPassBreakIt.claims[0]?.primaryStatus, "replicated");

  // Adding a technically FAILED break-it alongside passing break-it -> R=false, F=false, T=false -> observed (NOT fragile, NOT replicated, NOT stale)!
  const clmWithCrashedBreakIt: Claim = {
    ...clmWithPassBreakIt,
    evidence: [...clmWithPassBreakIt.evidence, { checkId: "chk-bi-crash", role: "break-it" }],
  };
  const evalCrashBreakIt = evaluateProject(
    makeProject([clmWithCrashedBreakIt], [chkLab1, chkLab2, chkBreakPass, chkBreakFail], { sourceSamplingRecords: twoLabSampling }),
  );
  assert.equal(evalCrashBreakIt.claims[0]?.predicates.R, false);
  assert.equal(evalCrashBreakIt.claims[0]?.predicates.F, false);
  assert.equal(evalCrashBreakIt.claims[0]?.predicates.T, false);
  assert.equal(evalCrashBreakIt.claims[0]?.primaryStatus, "observed");

  // Counterexample 12: direction: "opposite" flips supports <-> contradicts and leaves fragile/inconclusive/failed/stale unchanged.
  assert.equal(effectiveVerdict(makeDataCheck("c1", { verdict: "supports" }), { checkId: "c1", role: "primary", direction: "opposite" }), "contradicts");
  assert.equal(effectiveVerdict(makeDataCheck("c1", { verdict: "contradicts" }), { checkId: "c1", role: "primary", direction: "opposite" }), "supports");
  for (const unchanged of ["fragile", "inconclusive", "failed", "stale"] as const) {
    assert.equal(effectiveVerdict(makeDataCheck("c1", { verdict: unchanged }), { checkId: "c1", role: "primary", direction: "opposite" }), unchanged);
  }

  // Counterexample 13: isCompeting uses !predicates.D directly, NEVER primaryStatus!
  const chkShared = makeDataCheck("chk-shared", { verdict: "supports" });
  const chkStaleEv = makeDataCheck("chk-stale-ev", { verdict: "stale" });
  const clmP: Claim = {
    id: "clm-p",
    text: "Hypothesis P increases growth.",
    competingGroupId: "grp-growth",
    evidence: [{ checkId: "chk-stale-ev", role: "primary" }], // stale, !D
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
  };
  const clmQ: Claim = {
    id: "clm-q",
    text: "Hypothesis Q decreases growth.",
    competingGroupId: "grp-growth",
    evidence: [{ checkId: "chk-shared", role: "primary", direction: "same" }], // observed, !D
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
  };
  const evalBothAlive = evaluateProject(makeProject([clmP, clmQ], [chkShared, chkStaleEv]));
  assert.equal(evalBothAlive.claims[0]?.primaryStatus, "stale");
  assert.equal(evalBothAlive.claims[0]?.isCompeting, true);
  assert.equal(evalBothAlive.claims[1]?.isCompeting, true);

  // Now link chkShared with direction: "opposite" to clmQ -> clmQ gets D=true -> isCompeting becomes false for both!
  const clmQContradicted: Claim = {
    ...clmQ,
    evidence: [{ checkId: "chk-shared", role: "primary", direction: "opposite" }],
  };
  const evalOneDead = evaluateProject(makeProject([clmP, clmQContradicted], [chkShared, chkStaleEv]));
  assert.equal(evalOneDead.claims[1]?.predicates.D, true);
  assert.equal(evalOneDead.claims[1]?.primaryStatus, "contradicted");
  assert.equal(evalOneDead.claims[0]?.isCompeting, false);
  assert.equal(evalOneDead.claims[1]?.isCompeting, false);

  // D overrides T while exposing predicates.T = true.
  const chkContra = makeDataCheck("chk-contra", { verdict: "contradicts" });
  const clmContraAndStale: Claim = {
    id: "clm-dt",
    text: "Broken {{chk-stale-ev:effect}}",
    evidence: [
      { checkId: "chk-stale-ev", role: "primary" },
      { checkId: "chk-contra", role: "replication" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
  };
  const evalDT = evaluateProject(makeProject([clmContraAndStale], [chkStaleEv, chkContra]));
  assert.equal(evalDT.claims[0]?.primaryStatus, "contradicted");
  assert.equal(evalDT.claims[0]?.predicates.D, true);
  assert.equal(evalDT.claims[0]?.predicates.T, true);

  // Failed primary check triggers T=true ONLY when referenced by a live value.
  const chkPrimFail = makeDataCheck("chk-pf", { verdict: "failed", result: undefined });
  const clmUnrefFail: Claim = {
    id: "clm-unref-fail",
    text: "No live value ref here.",
    evidence: [
      { checkId: "chk-lab1", role: "primary" },
      { checkId: "chk-pf", role: "replication" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
  };
  const clmRefFail: Claim = {
    ...clmUnrefFail,
    id: "clm-ref-fail",
    text: "Value {{chk-pf:effect}} is broken.",
  };
  const evalFailRef = evaluateProject(makeProject([clmUnrefFail, clmRefFail], [chkLab1, chkPrimFail]));
  assert.equal(evalFailRef.claims[0]?.predicates.T, false);
  assert.equal(evalFailRef.claims[0]?.primaryStatus, "observed");
  assert.equal(evalFailRef.claims[1]?.predicates.T, true);
  assert.equal(evalFailRef.claims[1]?.primaryStatus, "stale");
});

// ---------------------------------------------------------------------------
// Invariant 4: Tracked-Change Trust Asymmetry, Append-Only Agent, Briefing Diff
// ---------------------------------------------------------------------------

test("Counterexample 19: append-only agent checks, actor enforcement, all 5 change kinds, and briefing diff", () => {
  const chkPrimary = makeDataCheck("chk-1", {
    dataUnit: makeDataUnit({ inputHashes: ["h1"], cohortIds: ["lab-1"] }),
  });
  const baseClaim: Claim = {
    id: "clm-1",
    text: "KX-417 increases growth rate.",
    evidence: [{ checkId: "chk-1", role: "primary" }],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
  };
  const project0 = makeProject([baseClaim], [chkPrimary]);
  const evalBefore = evaluateProject(project0);
  assert.equal(evalBefore.claims[0]?.primaryStatus, "observed");

  // 1. appendAgentCheck is create-only: attempting to overwrite chk-1 throws!
  assert.throws(
    () => appendAgentCheck(project0, makeDataCheck("chk-1", { verdict: "contradicts" }), [{ claimId: "clm-1" }]),
    /create-only/,
  );

  // Missing target claim throws!
  assert.throws(
    () => appendAgentCheck(project0, makeDataCheck("chk-new"), [{ claimId: "clm-does-not-exist" }]),
    /non-existent claim/,
  );

  // Attaching a break-it fragile check with spoofed actor: "scientist" stamps actor: "agent",
  // preserves existing links, and immediately downgrades evaluated status observed -> fragile!
  const breakItCheck = makeDataCheck("chk-bi-1", {
    role: "break-it",
    verdict: "fragile",
    summary: "4 of 5 regions fail cutoff + leave-one-site-out.",
    result: { verdict: "fragile", summary: "4 of 5 regions fail cutoff + leave-one-site-out.", metrics: { passing: 1 } },
    authoredBy: { actor: "scientist" }, // spoof attempt
  });
  const project1 = appendAgentCheck(project0, breakItCheck, [{ claimId: "clm-1", role: "break-it" }], "2026-12-15T01:00:00Z");
  assert.equal(project1.checks["chk-bi-1"]?.authoredBy.actor, "agent");
  assert.equal(project1.claims[0]?.evidence.length, 2);
  assert.deepEqual(project1.claims[0]?.evidence[0], { checkId: "chk-1", role: "primary" });
  // Original project0 was not mutated.
  assert.equal(project0.claims[0]?.evidence.length, 1);

  // 2. proposeChange creates pending changes without mutating claims.
  const project2 = proposeChange(
    project1,
    {
      id: "chg-reword",
      kind: "reword-claim",
      claimId: "clm-1",
      proposedText: "KX-417 shows a fragile growth increase.",
      reason: "Reflect break-it finding",
      agentProgram: "claude-code",
    },
    "agent",
    "2026-12-15T01:05:00Z",
  );
  assert.equal(project2.claims[0]?.text, "KX-417 increases growth rate.");
  assert.equal(project2.trackedChanges[0]?.status, "pending");
  assert.equal(project2.trackedChanges[0]?.authoredBy.actor, "agent");

  const evalAfterAgent = evaluateProject(project2);
  assert.equal(evalAfterAgent.claims[0]?.primaryStatus, "fragile");
  assert.equal(evalAfterAgent.pendingChanges.length, 1);

  // 3. computeBriefingDiff captures status downgrade, added check, break-it summary, pending change, and budget metadata.
  const diff = computeBriefingDiff(evalBefore, evalAfterAgent, { elapsedMs: 1234, stopReason: "budget-complete" });
  assert.equal(diff.statusTransitions.length, 1);
  assert.equal(diff.statusTransitions[0]?.beforeStatus, "observed");
  assert.equal(diff.statusTransitions[0]?.afterStatus, "fragile");
  assert.deepEqual(diff.addedCheckIds, ["chk-bi-1"]);
  assert.equal(diff.newBreakItSummaries.length, 1);
  assert.equal(diff.newBreakItSummaries[0]?.verdict, "fragile");
  assert.deepEqual(diff.newPendingChangeIds, ["chg-reword"]);
  assert.equal(diff.elapsedMs, 1234);
  assert.equal(diff.stopReason, "budget-complete");

  // 4. Agent CANNOT accept, reject, detachEvidence, or reclassifyEvidence!
  assert.throws(() => acceptChange(project2, "chg-reword", "agent"), /Permission denied/);
  assert.throws(() => rejectChange(project2, "chg-reword", "agent"), /Permission denied/);
  assert.throws(() => detachEvidence(project2, "clm-1", "chk-bi-1", "agent"), /Permission denied/);
  assert.throws(() => reclassifyEvidence(project2, "clm-1", "chk-bi-1", "context", "agent"), /Permission denied/);

  // 5. Scientist CAN accept/reject all 5 change kinds cleanly.
  const projectAcceptedReword = acceptChange(project2, "chg-reword", "scientist", "2026-12-15T02:00:00Z");
  assert.equal(projectAcceptedReword.claims[0]?.text, "KX-417 shows a fragile growth increase.");
  assert.equal(projectAcceptedReword.trackedChanges[0]?.status, "accepted");

  // add-claim
  const pAddProp = proposeChange(
    projectAcceptedReword,
    { id: "chg-add", kind: "add-claim", claimId: "clm-2", proposedText: "Second hypothesis.", reason: "New rival" },
    "agent",
  );
  const pAddAcc = acceptChange(pAddProp, "chg-add", "scientist");
  assert.equal(pAddAcc.claims.length, 2);

  // reclassify-evidence
  const pReclassProp = proposeChange(
    pAddAcc,
    {
      id: "chg-reclass",
      kind: "reclassify-evidence",
      claimId: "clm-1",
      targetCheckId: "chk-bi-1",
      proposedRole: "context",
      reason: "Demote to context",
    },
    "agent",
  );
  const pReclassAcc = acceptChange(pReclassProp, "chg-reclass", "scientist");
  assert.equal(pReclassAcc.claims[0]?.evidence.find((e) => e.checkId === "chk-bi-1")?.role, "context");

  // remove-evidence
  const pRemProp = proposeChange(
    pReclassAcc,
    {
      id: "chg-rem",
      kind: "remove-evidence",
      claimId: "clm-1",
      targetCheckId: "chk-bi-1",
      reason: "Remove check",
    },
    "agent",
  );
  const pRemAcc = acceptChange(pRemProp, "chg-rem", "scientist");
  assert.equal(pRemAcc.claims[0]?.evidence.length, 1);

  // retire-claim (test reject first, then propose + accept)
  const pRetProp = proposeChange(
    pRemAcc,
    { id: "chg-ret-1", kind: "retire-claim", claimId: "clm-2", reason: "Retire rival" },
    "agent",
  );
  const pRetRej = rejectChange(pRetProp, "chg-ret-1", "scientist");
  assert.equal(pRetRej.claims.length, 2);
  assert.equal(pRetRej.trackedChanges.find((c) => c.id === "chg-ret-1")?.status, "rejected");

  const pRetProp2 = proposeChange(
    pRetRej,
    { id: "chg-ret-2", kind: "retire-claim", claimId: "clm-2", reason: "Retire rival confirmed" },
    "agent",
  );
  const pRetAcc = acceptChange(pRetProp2, "chg-ret-2", "scientist", "2026-12-15T02:30:00Z");
  assert.equal(pRetAcc.claims.length, 2);
  assert.equal(pRetAcc.claims[0]?.id, "clm-1");
  assert.equal(pRetAcc.claims[0]?.retiredAt, undefined);
  assert.equal(pRetAcc.claims[1]?.id, "clm-2");
  assert.equal(pRetAcc.claims[1]?.retiredAt, "2026-12-15T02:30:00Z");
  assert.equal(pRetAcc.claims[1]?.retiredReason, "Retire rival confirmed");

  // Direct scientist detachEvidence & reclassifyEvidence work.
  const pReclassDirect = reclassifyEvidence(pRetAcc, "clm-1", "chk-1", "replication", "scientist");
  assert.equal(pReclassDirect.claims[0]?.evidence[0]?.role, "replication");
  const pDetachDirect = detachEvidence(pReclassDirect, "clm-1", "chk-1", "scientist");
  assert.equal(pDetachDirect.claims[0]?.evidence.length, 0);
});

// ---------------------------------------------------------------------------
// Adversarial Audit Regressions (Independence, Evaluator, Live Values,
// Tracked Changes, Renderer, Prompts)
// ---------------------------------------------------------------------------

test("audit regressions: studyId :: collision and passageSourceHash lineage", () => {
  // Study-scoped local IDs must compare studyId separately from unitIds so ("a::b","c") != ("a","b::c").
  const unitA = makeDataUnit({
    inputHashes: ["ha"],
    unitKind: "local",
    unitColumn: "local_id",
    studyId: "a::b",
    unitIds: ["c"],
    rowFingerprintCounts: { ra: 1 },
  });
  const unitB = makeDataUnit({
    inputHashes: ["hb"],
    unitKind: "local",
    unitColumn: "local_id",
    studyId: "a",
    unitIds: ["b::c"],
    rowFingerprintCounts: { rb: 1 },
  });
  assert.equal(classifyDataRelation(unitA, unitB).relation, "unknown");
  const colonRecords: Record<string, SourceSamplingRecord> = {
    "a.csv": { sourceFile: "a.csv", sourceHash: "ha", sampledPopulation: "Pop A", sampleIdSystem: "local_id", sampleIdColumn: "local_id", cohortId: "ca", confirmedBy: "scientist", confirmedAt: "2026-12-15T00:00:00Z" },
    "b.csv": { sourceFile: "b.csv", sourceHash: "hb", sampledPopulation: "Pop B", sampleIdSystem: "local_id", sampleIdColumn: "local_id", cohortId: "cb", confirmedBy: "scientist", confirmedAt: "2026-12-15T00:00:00Z" },
  };
  assert.equal(
    classifyDataRelation(unitA, unitB, undefined, undefined, { sourceSamplingRecords: colonRecords }).relation,
    "disjoint",
  );

  // Two passages from the same PDF file (different pages, empty dataUnit.inputHashes, different cohorts)
  // must STILL be classified as overlapping via passageSourceHash lineage.
  const passRel = classifyDataRelation(
    makeDataUnit({ cohortIds: ["c1"] }),
    makeDataUnit({ cohortIds: ["c2"] }),
    { kind: "passage", passageSourceHash: "same-pdf-sha256", passagePage: 1 },
    { kind: "passage", passageSourceHash: "same-pdf-sha256", passagePage: 7 },
  );
  assert.equal(passRel.relation, "overlapping");
});

test("audit regressions: evaluator freshness (inputHashes mismatch, resultMatchesCached, non-zero exitCode), prototype keys, opposite break-it, 3-claim competing group", () => {
  // 1. dataUnit.inputHashes mismatch against lastRun.inputHashes -> stale.
  const chkHashMismatch = makeDataCheck("chk-hm", {
    dataUnit: makeDataUnit({ inputHashes: [] }),
    lastRun: {
      command: "python3",
      args: ["script.py"],
      pythonVersion: "3.12.0",
      scriptHash: "s1",
      paramsHash: "p1",
      inputHashes: { "a.csv": "real-hash" },
      resultHash: "r1",
      exitCode: 0,
      durationMs: 5,
      ranAt: "2026-12-15T00:00:00Z",
    },
  });
  const hmFresh = evaluateCheckFreshness(chkHashMismatch);
  assert.equal(hmFresh.isStale, true);
  assert.ok(hmFresh.reasons.includes("dataUnit.inputHashes does not match lastRun.inputHashes"));

  // 2. Cached result mismatch on disk -> stale even if hashes match.
  const chkGood = makeDataCheck("chk-cache");
  const cacheFresh = evaluateCheckFreshness(chkGood, {
    scriptHash: chkGood.lastRun!.scriptHash,
    paramsHash: chkGood.lastRun!.paramsHash,
    resultHash: chkGood.lastRun!.resultHash,
    resultMatchesCached: false,
    sourceHashes: { "chk-cache.csv": chkGood.dataUnit.inputHashes[0]! },
  });
  assert.equal(cacheFresh.isStale, true);
  assert.ok(cacheFresh.reasons.includes("Cached check.result does not match on-disk out/result.json"));

  // 3. Non-zero exitCode on non-failed data check -> stale.
  const chkBadExit = makeDataCheck("chk-bad-exit", {
    verdict: "supports",
    lastRun: {
      command: "python3",
      args: ["script.py"],
      pythonVersion: "3.12.0",
      scriptHash: "s1",
      paramsHash: "p1",
      inputHashes: { "chk-bad-exit.csv": "h-exit" },
      resultHash: "r1",
      exitCode: 2,
      durationMs: 5,
      ranAt: "2026-12-15T00:00:00Z",
    },
    dataUnit: makeDataUnit({ inputHashes: ["h-exit"] }),
  });
  const exitFresh = evaluateCheckFreshness(chkBadExit);
  assert.equal(exitFresh.isStale, true);
  assert.ok(exitFresh.reasons.includes("Non-zero lastRun.exitCode cannot produce a valid non-failed verdict"));

  // 4. Prototype key "constructor" as linked checkId must NOT resolve to Object.prototype.constructor.
  const clmProto: Claim = {
    id: "clm-proto",
    text: "Value is {{constructor:effect}}.",
    evidence: [{ checkId: "constructor", role: "primary" }],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
  };
  const evalProto = evaluateProject(makeProject([clmProto], []));
  assert.equal(evalProto.claims[0]?.primaryStatus, "stale");
  assert.equal(evalProto.claims[0]?.predicates.T, true);
  assert.deepEqual(evalProto.claims[0]?.brokenValueRefs, ["{{constructor:effect}}"]);
  assert.ok(evalProto.claims[0]?.staleReasons.some((r) => r.includes('check "constructor" does not exist')));
  // Rendering a claim referencing "constructor" must also be safe.
  assert.ok(renderDraftHtml(evalProto).includes("missing check record"));
  assert.ok(renderDraftMarkdown(evalProto).includes("constructor"));

  // 5. Opposite-direction supporting break-it resolves to contradicts:
  //    Without scientist-authorized refutesClaimOnFailure, sets F=true, D=false, R=false -> fragile.
  //    With scientist-authorized refutesClaimOnFailure=true, sets D=true, F=true, R=false -> contradicted.
  const chkLab1 = makeDataCheck("chk-l1", { dataUnit: makeDataUnit({ inputHashes: ["hl1"], cohortIds: ["l1"], unitKind: "global", unitIds: ["A1"] }) });
  const chkLab2 = makeDataCheck("chk-l2", { dataUnit: makeDataUnit({ inputHashes: ["hl2"], cohortIds: ["l2"], unitKind: "global", unitIds: ["B1"] }) });
  const chkBiSupport = makeDataCheck("chk-bi-sup", { role: "break-it", verdict: "supports" });
  const clmOppBi: Claim = {
    id: "clm-opp-bi",
    text: "Claim with opposite-direction break-it.",
    evidence: [
      { checkId: "chk-l1", role: "primary" },
      { checkId: "chk-l2", role: "replication" },
      { checkId: "chk-bi-sup", role: "break-it", direction: "opposite" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
  };
  const evalOppBiDefault = evaluateProject(makeProject([clmOppBi], [chkLab1, chkLab2, chkBiSupport]));
  assert.equal(evalOppBiDefault.claims[0]?.predicates.F, true);
  assert.equal(evalOppBiDefault.claims[0]?.predicates.D, false);
  assert.equal(evalOppBiDefault.claims[0]?.predicates.R, false);
  assert.equal(evalOppBiDefault.claims[0]?.primaryStatus, "fragile");

  const chkBiRefute = makeDataCheck("chk-bi-sup", { role: "break-it", verdict: "supports", refutesClaimOnFailure: true, authoredBy: { actor: "scientist" } });
  const evalOppBi = evaluateProject(makeProject([clmOppBi], [chkLab1, chkLab2, chkBiRefute]));
  assert.equal(evalOppBi.claims[0]?.predicates.D, true);
  assert.equal(evalOppBi.claims[0]?.predicates.R, false);
  assert.equal(evalOppBi.claims[0]?.primaryStatus, "contradicted");
  assert.deepEqual(evalOppBi.claims[0]?.contradictingCheckIds, ["chk-bi-sup"]);

  // 6. 3-claim competing group with 2 alive and 1 contradicted -> contradicted claim has isCompeting === false.
  const chkSup = makeDataCheck("chk-sup", { verdict: "supports" });
  const chkCon = makeDataCheck("chk-con", { verdict: "contradicts" });
  const cAlive1: Claim = {
    id: "clm-a1",
    text: "Alive 1",
    competingGroupId: "grp-3",
    evidence: [{ checkId: "chk-sup", role: "primary" }],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
  };
  const cAlive2: Claim = {
    id: "clm-a2",
    text: "Alive 2",
    competingGroupId: "grp-3",
    evidence: [{ checkId: "chk-sup", role: "primary" }],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
  };
  const cDead3: Claim = {
    id: "clm-d3",
    text: "Contradicted 3",
    competingGroupId: "grp-3",
    evidence: [{ checkId: "chk-con", role: "primary" }],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
  };
  const eval3 = evaluateProject(makeProject([cAlive1, cAlive2, cDead3], [chkSup, chkCon]));
  assert.equal(eval3.claims[0]?.isCompeting, true);
  assert.equal(eval3.claims[1]?.isCompeting, true);
  assert.equal(eval3.claims[2]?.predicates.D, true);
  assert.equal(eval3.claims[2]?.isCompeting, false);
});

test("audit regressions: live-values stringifyTableKey canonical scalar formatting and Object.hasOwn", () => {
  assert.equal(stringifyTableKey(true), "true");
  assert.equal(stringifyTableKey(false), "false");
  assert.equal(stringifyTableKey(42), "42");
  assert.equal(stringifyTableKey(42.0), "42");
  assert.equal(stringifyTableKey(-0), "0");
  assert.equal(stringifyTableKey(3.25), "3.25");
  assert.equal(stringifyTableKey("north"), "north");
  assert.equal(stringifyTableKey(null), null);
  assert.equal(stringifyTableKey(undefined), null);
  assert.equal(stringifyTableKey(Number.NaN), null);
  assert.equal(stringifyTableKey({}), null);

  const chkScalarTable = makeDataCheck("chk-st", {
    result: {
      verdict: "supports",
      summary: "scalar keys",
      metrics: {},
      table: {
        keyColumn: "flag",
        columns: ["flag", "score"],
        rows: [
          { flag: true, score: 10 },
          { flag: false, score: 20 },
        ],
      },
    },
  });
  const clm: Claim = {
    id: "clm-st",
    text: "T={{chk-st:table[true].score}} F={{chk-st:table[false].score}}",
    evidence: [{ checkId: "chk-st", role: "primary" }],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
  };
  const resolved = resolveClaimText(clm, { "chk-st": chkScalarTable }, new Set());
  assert.equal(resolved.renderedText, "T=10 F=20");
  assert.deepEqual(resolved.brokenRefs, []);
});

test("audit regressions: proposeChange forbidden fields, appendAgentCheck deep-clone & dangling duplicate rejection, retire-claim invalidating pending changes", () => {
  const chk1 = makeDataCheck("chk-1");
  const claim1: Claim = {
    id: "clm-1",
    text: "Claim 1",
    evidence: [
      { checkId: "chk-1", role: "primary" },
      { checkId: "chk-dangling", role: "context" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
  };
  const claim2: Claim = {
    id: "clm-2",
    text: "Claim 2",
    evidence: [{ checkId: "chk-1", role: "primary" }],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
  };
  const baseProj = makeProject([claim1, claim2], [chk1]);

  // 1. proposeChange rejects forbidden fields for every TrackedChangeKind.
  assert.throws(
    () =>
      proposeChange(
        baseProj,
        { id: "c-f1", kind: "add-claim", claimId: "clm-new", proposedText: "Hi", targetCheckId: "chk-1", reason: "bad" },
        "agent",
      ),
    /must not specify targetCheckId/,
  );
  assert.throws(
    () =>
      proposeChange(
        baseProj,
        { id: "c-f2", kind: "add-claim", claimId: "clm-new", proposedText: "Hi", proposedRole: "primary", reason: "bad" },
        "agent",
      ),
    /must not specify proposedRole/,
  );
  assert.throws(
    () =>
      proposeChange(
        baseProj,
        {
          id: "c-f3",
          kind: "reword-claim",
          claimId: "clm-1",
          proposedText: "New",
          proposedEvidence: [{ checkId: "chk-1", role: "primary" }],
          reason: "bad",
        },
        "agent",
      ),
    /must not specify proposedEvidence/,
  );
  assert.throws(
    () =>
      proposeChange(
        baseProj,
        { id: "c-f4", kind: "retire-claim", claimId: "clm-1", proposedText: "Nope", reason: "bad" },
        "agent",
      ),
    /must not specify proposedText/,
  );
  assert.throws(
    () =>
      proposeChange(
        baseProj,
        { id: "c-f5", kind: "remove-evidence", claimId: "clm-1", targetCheckId: "chk-1", proposedRole: "context", reason: "bad" },
        "agent",
      ),
    /must not specify proposedRole/,
  );
  assert.throws(
    () =>
      proposeChange(
        baseProj,
        {
          id: "c-f6",
          kind: "reclassify-evidence",
          claimId: "clm-1",
          targetCheckId: "chk-1",
          proposedRole: "context",
          proposedText: "Sneaky reword",
          reason: "bad",
        },
        "agent",
      ),
    /must not specify proposedText/,
  );

  // 2. appendAgentCheck deep-clones incoming check so caller mutations cannot corrupt returned project.
  const mutableCheck = makeDataCheck("chk-fresh", {
    dataUnit: makeDataUnit({ inputHashes: ["hf"], unitIds: ["U1"] }),
    result: { verdict: "supports", summary: "orig", metrics: { score: 10 } },
  });
  const afterAppend = appendAgentCheck(baseProj, mutableCheck, [{ claimId: "clm-2", role: "replication" }]);
  mutableCheck.dataUnit.unitIds.push("MUTATED");
  mutableCheck.result!.metrics.score = -999;
  assert.deepEqual(afterAppend.checks["chk-fresh"]?.dataUnit.unitIds, ["U1"]);
  assert.equal(afterAppend.checks["chk-fresh"]?.result?.metrics.score, 10);

  // 3. appendAgentCheck rejects linking a check ID that is already linked (previously dangling) on target claim.
  assert.throws(
    () => appendAgentCheck(baseProj, makeDataCheck("chk-dangling"), [{ claimId: "clm-1", role: "replication" }]),
    /already links check "chk-dangling"/,
  );

  // 4. Accepting retire-claim auto-rejects other pending tracked changes targeting the same claimId.
  let p = proposeChange(
    baseProj,
    { id: "chg-reword-c2", kind: "reword-claim", claimId: "clm-2", proposedText: "Old pending reword", reason: "old" },
    "agent",
  );
  p = proposeChange(
    p,
    { id: "chg-reword-c1", kind: "reword-claim", claimId: "clm-1", proposedText: "Unrelated reword", reason: "other" },
    "agent",
  );
  p = proposeChange(
    p,
    { id: "chg-retire-c2", kind: "retire-claim", claimId: "clm-2", reason: "retire c2" },
    "agent",
  );
  const retired = acceptChange(p, "chg-retire-c2", "scientist", "2026-12-15T05:00:00Z");
  assert.equal(retired.trackedChanges.find((c) => c.id === "chg-retire-c2")?.status, "accepted");
  const invalidated = retired.trackedChanges.find((c) => c.id === "chg-reword-c2");
  assert.equal(invalidated?.status, "rejected");
  assert.equal(invalidated?.resolvedAt, "2026-12-15T05:00:00Z");
  assert.equal(retired.trackedChanges.find((c) => c.id === "chg-reword-c1")?.status, "pending");
  assert.throws(() => acceptChange(retired, "chg-reword-c2", "scientist"), /already rejected/);
});

test("audit regressions: Markdown prose/heading/HTML escaping, all TrackedChange kind previews, and createBreakItPrompt claim-specific role/direction/effectiveVerdict", () => {
  const chk1 = makeDataCheck("chk-1", {
    role: "primary",
    verdict: "supports",
    summary: "Summary | pipe\nwith <script>alert(1)</script> & text",
  });
  const claim1: Claim = {
    id: "clm-1",
    text: "# Forged Heading\n## Second Heading\n<script>xss()</script> & ```js\nalert(1)\n```",
    evidence: [{ checkId: "chk-1", role: "replication", direction: "opposite" }],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
  };
  let proj = makeProject([claim1], [chk1], {
    title: "Title\n## Forged Title Heading <img src=x>",
    question: "- Forged list question <tag>",
  });
  proj = proposeChange(
    proj,
    { id: "chg-ret", kind: "retire-claim", claimId: "clm-1", reason: "Retire reason" },
    "agent",
  );
  proj = proposeChange(
    proj,
    { id: "chg-rem", kind: "remove-evidence", claimId: "clm-1", targetCheckId: "chk-1", reason: "Remove reason" },
    "agent",
  );
  proj = proposeChange(
    proj,
    {
      id: "chg-rec",
      kind: "reclassify-evidence",
      claimId: "clm-1",
      targetCheckId: "chk-1",
      proposedRole: "context",
      reason: "Reclassify reason",
    },
    "agent",
  );

  const evaluated = evaluateProject(proj);
  const md = renderDraftMarkdown(evaluated);
  const html = renderDraftHtml(evaluated);

  // Markdown injection & HTML escaping checks.
  assert.equal(md.includes("<script>"), false, "Markdown must escape raw <script> tags");
  assert.equal(md.includes("<img"), false, "Markdown must escape raw <img> tags");
  assert.equal(md.includes("\n## Forged Title Heading"), false, "Title newlines must not inject headings");
  assert.equal(md.includes("\n## Second Heading"), false, "Claim newlines must not inject headings");
  assert.match(md, /\\# Forged Heading/);
  assert.match(md, /\\- Forged list question &lt;tag&gt;/);
  assert.match(md, /Summary \\\| pipe with &lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; text/);

  // All tracked change kinds rendered explicitly in BOTH Markdown and HTML.
  assert.match(md, /Retire claim `clm-1`/);
  assert.match(md, /Remove evidence check `chk-1` from claim `clm-1`/);
  assert.match(md, /Reclassify check `chk-1` on claim `clm-1` to role `context`/);

  assert.match(html, /Retire claim <code>clm-1<\/code>/);
  assert.match(html, /Remove evidence check <code>chk-1<\/code> from claim <code>clm-1<\/code>/);
  assert.match(html, /Reclassify check <code>chk-1<\/code> on claim <code>clm-1<\/code> to role <code>context<\/code>/);

  // createBreakItPrompt includes claim-specific role, direction, and effectiveVerdict.
  const prompt = createBreakItPrompt(evaluated.claims[0]!, Object.values(proj.checks), "Cross-provider note.");
  assert.match(prompt, /"role": "replication"/);
  assert.match(prompt, /"direction": "opposite"/);
  assert.match(prompt, /"verdict": "supports"/);
  assert.match(prompt, /"effectiveVerdict": "contradicts"/);
});

test("Fable upgrades: predicts interval grading prevents self-grading and refinedFrom blocks HARKing until disjoint data arrives", () => {
  // 1. Direct interval prediction grading (inside -> supports, outside -> contradicts, straddling -> inconclusive).
  const predPos = { metric: "within_site_diff", low: 0, high: null };
  const predNeg = { metric: "within_site_diff", low: null, high: 0 };
  assert.equal(gradeIntervalPrediction({ low: 0.2, high: 1.5 }, predPos), "supports");
  assert.equal(gradeIntervalPrediction({ low: -1.5, high: -0.2 }, predPos), "contradicts");
  assert.equal(gradeIntervalPrediction({ low: -0.2, high: 0.5 }, predPos), "inconclusive");
  assert.equal(gradeIntervalPrediction({ low: -0.5, high: 0.0 }, predPos), "inconclusive");
  assert.equal(gradeIntervalPrediction({ low: 0.0, high: 0.5 }, predPos), "supports");

  // Clean boundary partition (-Inf, 0] vs [0, +Inf) does not overlap, while interior overlap and point overlap do.
  assert.equal(predictionsOverlap(predNeg, predPos), false);
  assert.equal(
    predictionsOverlap(
      { metric: "within_site_diff", low: -1, high: 2 },
      { metric: "within_site_diff", low: 1, high: 5 },
    ),
    true,
  );
  assert.equal(
    predictionsOverlap(
      { metric: "within_site_diff", low: 0, high: 0 },
      { metric: "within_site_diff", low: 0, high: null },
    ),
    true,
  );
  assert.equal(
    predictionsOverlap(
      { metric: "metric_a", low: 0, high: 10 },
      { metric: "metric_b", low: 0, high: 10 },
    ),
    false,
  );

  // Script self-reporting verdict="supports" is overridden to "contradicts" when CI is outside predicted range,
  // and missing intervals[metric] forces "inconclusive" (cannot bypass grading).
  const chkWithCi = makeDataCheck("chk-ci", {
    verdict: "supports",
    result: {
      verdict: "supports",
      summary: "CI is negative",
      metrics: { within_site_diff: -0.8 },
      intervals: { within_site_diff: { low: -1.2, high: -0.4 } },
    },
  });
  assert.equal(effectiveVerdict(chkWithCi, { checkId: "chk-ci", role: "primary", predicts: predPos }), "contradicts");
  assert.equal(effectiveVerdict(chkWithCi, { checkId: "chk-ci", role: "primary", predicts: predNeg }), "supports");
  assert.equal(
    effectiveVerdict(chkWithCi, {
      checkId: "chk-ci",
      role: "primary",
      predicts: { metric: "missing_metric", low: 0, high: null },
    }),
    "inconclusive",
  );

  // Passage check keeps its own verdict.
  const chkPassage: Check = {
    id: "chk-pass",
    kind: "passage",
    title: "Paper quote",
    role: "primary",
    verdict: "supports",
    summary: "Quote supports",
    dataUnit: makeDataUnit({ inputHashes: ["hp"], cohortIds: ["cohort-p"] }),
    declaredInputs: ["paper.pdf"],
    passage: { sourceFile: "paper.pdf", sourceHash: "hp", page: 1, quote: "Exact quote." },
    authoredBy: { actor: "agent" },
    createdAt: "2026-12-16T00:00:00Z",
  };
  assert.equal(effectiveVerdict(chkPassage, { checkId: "chk-pass", role: "primary", predicts: predPos }), "supports");

  // 2. Anti-HARKing refinedFrom guard:
  const chkCohortA = makeDataCheck("chk-cohort-a", {
    dataUnit: makeDataUnit({ inputHashes: ["ha"], unitKind: "global", unitColumn: "pid", unitIds: ["s1", "s2", "s3"], rowFingerprintCounts: { rca1: 1 } }),
  });
  const chkCohortASubset = makeDataCheck("chk-cohort-a-sub", {
    dataUnit: makeDataUnit({ inputHashes: ["ha-sub"], unitKind: "global", unitColumn: "pid", unitIds: ["s1", "s2"], rowFingerprintCounts: { rca2: 1 } }),
  });
  const chkCohortB = makeDataCheck("chk-cohort-b", {
    dataUnit: makeDataUnit({ inputHashes: ["hb"], unitKind: "global", unitColumn: "pid", unitIds: ["s10", "s11", "s12"], rowFingerprintCounts: { rcb1: 1 } }),
  });

  const parentClaim: Claim = {
    id: "h1",
    text: "Effect holds everywhere.",
    evidence: [{ checkId: "chk-cohort-a", role: "primary" }],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-16T00:00:00Z",
    updatedAt: "2026-12-16T00:00:00Z",
  };

  let proj = makeProject([parentClaim], [chkCohortA, chkCohortASubset, chkCohortB]);
  proj = proposeChange(
    proj,
    {
      id: "chg-refine-h1b",
      kind: "add-claim",
      claimId: "h1b",
      proposedText: "Effect holds on surviving sites s1 and s2.",
      proposedEvidence: [{ checkId: "chk-cohort-a-sub", role: "primary" }],
      proposedRefinedFrom: "h1",
      reason: "Narrowed after s3 failed leave-one-site-out",
    },
    "agent",
  );
  proj = acceptChange(proj, "chg-refine-h1b", "scientist");

  // Re-testing H1b on overlapping subset of H1's data MUST stay untested (S=false, K=0)!
  const evalBeforeNewData = evaluateProject(proj);
  const evalH1b = evalBeforeNewData.claims.find((c) => c.claim.id === "h1b")!;
  assert.equal(evalH1b.primaryStatus, "untested");
  assert.equal(evalH1b.predicates.S, false);
  assert.equal(evalH1b.predicates.K, 0);
  assert.deepEqual(evalH1b.refinedSupportBlockedCheckIds, ["chk-cohort-a-sub"]);
  assert.match(renderDraftMarkdown(evalBeforeNewData), /needs disjoint data/);

  // Cannot refine H1b again before disjoint data arrives!
  assert.throws(
    () =>
      proposeChange(
        proj,
        {
          id: "chg-refine-h1c",
          kind: "add-claim",
          claimId: "h1c",
          proposedText: "Even narrower claim.",
          proposedRefinedFrom: "h1b",
          reason: "Try chaining refinements without new data",
        },
        "agent",
      ),
    /Cannot refine claim "h1b" again until it has disjoint supporting data/i,
  );

  // Retiring H1 preserves H1's evidence check IDs on H1b so H1b STILL stays untested on old data!
  let projRetired = proposeChange(
    proj,
    { id: "chg-ret-h1", kind: "retire-claim", claimId: "h1", reason: "Broken parent retired" },
    "agent",
  );
  projRetired = acceptChange(projRetired, "chg-ret-h1", "scientist");
  const evalAfterRetire = evaluateProject(projRetired);
  const evalH1bRetired = evalAfterRetire.claims.find((c) => c.claim.id === "h1b")!;
  assert.equal(evalH1bRetired.primaryStatus, "untested");
  assert.deepEqual(evalH1bRetired.refinedSupportBlockedCheckIds, ["chk-cohort-a-sub"]);

  // Once genuinely disjoint scientist-confirmed cohort B supports H1b, H1b transitions to observed (S=true, K=1)
  // and can now be refined further if needed.
  const projWithDisjoint: DraftProject = {
    ...proj,
    sourceSamplingRecords: {
      "chk-cohort-a.csv": {
        sourceFile: "chk-cohort-a.csv",
        sourceHash: proj.checks["chk-cohort-a"]!.dataUnit.inputHashes[0]!,
        sampledPopulation: "Cohort A",
        sampleIdSystem: "pid",
        sampleIdColumn: "pid",
        cohortId: "cohort-a",
        confirmedBy: "scientist",
        confirmedAt: "2026-12-15T00:00:00Z",
      },
      "chk-cohort-b.csv": {
        sourceFile: "chk-cohort-b.csv",
        sourceHash: proj.checks["chk-cohort-b"]!.dataUnit.inputHashes[0]!,
        sampledPopulation: "Cohort B",
        sampleIdSystem: "pid",
        sampleIdColumn: "pid",
        cohortId: "cohort-b",
        confirmedBy: "scientist",
        confirmedAt: "2026-12-15T00:00:00Z",
      },
    },
    claims: proj.claims.map((c) =>
      c.id === "h1b" ? { ...c, evidence: [...c.evidence, { checkId: "chk-cohort-b", role: "replication" }] } : c,
    ),
  };
  const evalAfterDisjoint = evaluateProject(projWithDisjoint);
  const evalH1bDisjoint = evalAfterDisjoint.claims.find((c) => c.claim.id === "h1b")!;
  assert.equal(evalH1bDisjoint.primaryStatus, "observed");
  assert.equal(evalH1bDisjoint.predicates.S, true);
  assert.equal(evalH1bDisjoint.predicates.K, 1);
  assert.deepEqual(evalH1bDisjoint.supportingCheckIds, ["chk-cohort-b"]);

  const projH1c = proposeChange(
    projWithDisjoint,
    {
      id: "chg-refine-h1c-ok",
      kind: "add-claim",
      claimId: "h1c",
      proposedText: "Sub-refinement after disjoint validation.",
      proposedRefinedFrom: "h1b",
      reason: "Allowed once h1b has disjoint support",
    },
    "agent",
  );
  assert.equal(projH1c.trackedChanges.at(-1)?.proposedRefinedFrom, "h1b");
});

test("T1 v1.4 regressions: eligibility, prediction/fragility separation, dynamic superseding, wording hold, paper-refined hypothesis, agent refutesClaimOnFailure block", () => {
  // 1. Per-check measured-data eligibility: simulation, published-values, zero-input, notes-only NEVER confer Supported.
  const chkMeasured = makeDataCheck("chk-meas", { evidenceSourceKind: "measured" });
  const chkSim = makeDataCheck("chk-sim", { evidenceSourceKind: "simulation" });
  const chkPubVal = makeDataCheck("chk-pub", { evidenceSourceKind: "published-values" });
  const chkZeroIn = makeDataCheck("chk-zero", {
    declaredInputs: [],
    dataUnit: makeDataUnit({ inputHashes: [] }),
    lastRun: { ...makeDataCheck("chk-zero").lastRun!, inputHashes: {} },
  });
  const chkNotesOnly = makeDataCheck("chk-notes", {
    declaredInputs: ["notes.md"],
    dataUnit: makeDataUnit({ inputHashes: ["hn"] }),
    lastRun: { ...makeDataCheck("chk-notes").lastRun!, inputHashes: { "notes.md": "hn" }, inputFileKinds: { "notes.md": "notes" } },
  });
  const chkDisguisedCsv = makeDataCheck("chk-disguised", {
    declaredInputs: ["fake.csv"],
    dataUnit: makeDataUnit({ inputHashes: ["hf"] }),
    lastRun: { ...makeDataCheck("chk-disguised").lastRun!, inputHashes: { "fake.csv": "hf" }, inputFileKinds: { "fake.csv": "notes" } },
  });

  assert.equal(isEligibleMeasuredDataCheck(chkMeasured), true);
  assert.equal(isEligibleMeasuredDataCheck(chkSim), false);
  assert.equal(isEligibleMeasuredDataCheck(chkPubVal), false);
  assert.equal(isEligibleMeasuredDataCheck(chkZeroIn), false);
  assert.equal(isEligibleMeasuredDataCheck(chkNotesOnly), false);
  assert.equal(isEligibleMeasuredDataCheck(chkDisguisedCsv), false);

  const ineligibleClaim: Claim = {
    id: "clm-inelig",
    text: "Simulated or notes-only finding.",
    evidence: [
      { checkId: "chk-sim", role: "primary" },
      { checkId: "chk-pub", role: "replication" },
      { checkId: "chk-zero", role: "replication" },
      { checkId: "chk-notes", role: "replication" },
      { checkId: "chk-disguised", role: "replication" },
    ],
    authoredBy: { actor: "agent" },
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
  };
  const evalInelig = evaluateProject(
    makeProject([ineligibleClaim], [chkSim, chkPubVal, chkZeroIn, chkNotesOnly, chkDisguisedCsv]),
  );
  assert.equal(evalInelig.claims[0]?.predicates.S, false);
  assert.equal(evalInelig.claims[0]?.measuredDataK, 0);
  assert.equal(evalInelig.claims[0]?.primaryStatus, "untested");

  // 2. Prediction grading separated from raw fragility: raw check.verdict="fragile" MUST NOT erase a prediction contradiction!
  const chkFragileContraPred = makeDataCheck("chk-frag-pred", {
    verdict: "fragile",
    result: {
      verdict: "fragile",
      summary: "Fragile estimate",
      metrics: { delta: -5 },
      intervals: { delta: { low: -7, high: -3 } },
    },
  });
  const clmPredFragile: Claim = {
    id: "clm-pred-frag",
    text: "Effect is positive.",
    evidence: [{ checkId: "chk-frag-pred", role: "primary", predicts: { metric: "delta", low: 1, high: null } }],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
  };
  assert.equal(effectiveVerdict(chkFragileContraPred, clmPredFragile.evidence[0]!), "contradicts");
  const evalPredFrag = evaluateProject(makeProject([clmPredFragile], [chkFragileContraPred]));
  assert.equal(evalPredFrag.claims[0]?.predicates.D, true);
  assert.equal(evalPredFrag.claims[0]?.predicates.F, true);
  assert.equal(evalPredFrag.claims[0]?.primaryStatus, "contradicted");

  // When prediction passes on a raw fragile check, S=true AND F=true -> fragile!
  const clmPredFragPass: Claim = {
    ...clmPredFragile,
    id: "clm-pred-frag-pass",
    evidence: [{ checkId: "chk-frag-pred", role: "primary", predicts: { metric: "delta", low: null, high: -1 } }],
  };
  const evalPredFragPass = evaluateProject(makeProject([clmPredFragPass], [chkFragileContraPred]));
  assert.equal(evalPredFragPass.claims[0]?.predicates.S, true);
  assert.equal(evalPredFragPass.claims[0]?.predicates.F, true);
  assert.equal(evalPredFragPass.claims[0]?.primaryStatus, "fragile");

  // 3. Undo-safe dynamic superseding: newer check supersedes failed/stale older check for same (claimId, role, kind, targetCheckId),
  //    but NEVER supersedes an active fragile/contradicting/passing check!
  const chkBiOldFail = makeDataCheck("chk-bi-old", {
    role: "break-it",
    verdict: "failed",
    result: undefined,
    targetCheckId: "chk-meas",
  });
  const chkBiRetryPass = makeDataCheck("chk-bi-new", {
    role: "break-it",
    verdict: "supports",
    targetCheckId: "chk-meas",
    declaredInputs: chkMeasured.declaredInputs,
    dataUnit: chkMeasured.dataUnit,
    lastRun: { ...makeDataCheck("chk-bi-new").lastRun!, inputHashes: chkMeasured.lastRun!.inputHashes },
    supersedesCheckId: "chk-bi-old",
    supersedesMeta: { claimId: "clm-sup-test", role: "break-it", kind: "data" },
  });
  const chkBiActiveFragile = makeDataCheck("chk-bi-active-frag", {
    role: "break-it",
    verdict: "fragile",
    targetCheckId: "chk-meas",
  });
  const chkBiIllegalSupersede = makeDataCheck("chk-bi-illegal", {
    role: "break-it",
    verdict: "supports",
    targetCheckId: "chk-meas",
    supersedesCheckId: "chk-bi-active-frag",
    supersedesMeta: { claimId: "clm-sup-test", role: "break-it", kind: "data" },
  });
  const clmSupTest: Claim = {
    id: "clm-sup-test",
    text: "Effect holds.",
    evidence: [
      { checkId: "chk-meas", role: "primary" },
      { checkId: "chk-bi-old", role: "break-it" },
      { checkId: "chk-bi-new", role: "break-it" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
  };
  const projSup = makeProject([clmSupTest], [chkMeasured, chkBiOldFail, chkBiRetryPass]);
  const evalSup = evaluateProject(projSup);
  assert.deepEqual(evalSup.claims[0]?.supersededCheckIds, ["chk-bi-old"]);
  assert.equal(evalSup.claims[0]?.predicates.R, true);
  assert.equal(computeSupersededCheckIds(projSup, evalSup.checkFreshness).has("chk-bi-old"), true);

  // Illegal supersede of active fragile check is ignored!
  const clmIllegal: Claim = {
    ...clmSupTest,
    evidence: [
      { checkId: "chk-meas", role: "primary" },
      { checkId: "chk-bi-active-frag", role: "break-it" },
      { checkId: "chk-bi-illegal", role: "break-it" },
    ],
  };
  const projIllegal = makeProject([clmIllegal], [chkMeasured, chkBiActiveFragile, chkBiIllegalSupersede]);
  const evalIllegal = evaluateProject(projIllegal);
  assert.equal(computeSupersededCheckIdsForClaim(clmIllegal, projIllegal.checks, evalIllegal.checkFreshness).size, 0);
  assert.equal(evalIllegal.claims[0]?.primaryStatus, "fragile");

  // 4. Agent-authored refutesClaimOnFailure: true is ignored by evaluator (stays fragile, never D=true).
  const chkAgentSpoof = makeDataCheck("chk-agent-refute", {
    role: "break-it",
    verdict: "contradicts",
    refutesClaimOnFailure: true,
    authoredBy: { actor: "agent", agentProgram: "codex" },
  });
  const evalAgentSpoof = evaluateProject(
    makeProject(
      [{ ...clmSupTest, evidence: [{ checkId: "chk-meas", role: "primary" }, { checkId: "chk-agent-refute", role: "break-it" }] }],
      [chkMeasured, chkAgentSpoof],
    ),
  );
  assert.equal(evalAgentSpoof.claims[0]?.predicates.D, false);
  assert.equal(evalAgentSpoof.claims[0]?.predicates.F, true);
  assert.equal(evalAgentSpoof.claims[0]?.primaryStatus, "fragile");

  // 5. Substantive wording edit hold: withholds Supported -> Needs confirmation, preserves Rejected with rejectedOnEarlierWording note.
  const editedClaim: Claim = {
    id: "clm-edited",
    text: "Effect decreases growth by -20%.",
    evidence: [{ checkId: "chk-meas", role: "primary" }],
    textEditedAfterEvidenceAt: "2026-12-21T00:00:00Z",
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-21T00:00:00Z",
  };
  const evalEdited = evaluateProject(makeProject([editedClaim], [chkMeasured]));
  assert.equal(evalEdited.claims[0]?.primaryStatus, "stale");
  assert.equal(evalEdited.claims[0]?.needsWordingConfirmation, true);
  assert.equal(classifyLiveClaimBucket(evalEdited.claims[0]!, evalEdited.project, evalEdited.checkFreshness), "needsConfirmation");

  // Confirming exact wording clears hold; changing even one sign re-engages hold!
  const confirmedBasis = computeClaimWordingBasis(editedClaim, { "chk-meas": chkMeasured });
  const evalConfirmed = evaluateProject(
    makeProject([{ ...editedClaim, wordingConfirmedBasis: confirmedBasis }], [chkMeasured]),
  );
  assert.equal(evalConfirmed.claims[0]?.primaryStatus, "observed");
  assert.equal(evalConfirmed.claims[0]?.needsWordingConfirmation, undefined);

  const evalSignFlipped = evaluateProject(
    makeProject(
      [{ ...editedClaim, text: "Effect increases growth by +20%.", wordingConfirmedBasis: confirmedBasis }],
      [chkMeasured],
    ),
  );
  assert.equal(evalSignFlipped.claims[0]?.primaryStatus, "stale");
  assert.equal(evalSignFlipped.claims[0]?.needsWordingConfirmation, true);

  // Rejected + edited wording -> stays contradicted with rejectedOnEarlierWording: true.
  const chkCon = makeDataCheck("chk-con-w", { verdict: "contradicts" });
  const evalRejEdited = evaluateProject(
    makeProject([{ ...editedClaim, evidence: [{ checkId: "chk-con-w", role: "primary" }] }], [chkCon]),
  );
  assert.equal(evalRejEdited.claims[0]?.primaryStatus, "contradicted");
  assert.equal(evalRejEdited.claims[0]?.rejectedOnEarlierWording, true);

  // 6. Paper-refined hypothesis CAN be supported by an eligible measured data check (unless derived from it).
  const chkPaperParent = makePassageCheck("chk-parent-paper", "pdf-hash-1", 2);
  const clmPaperParent: Claim = {
    id: "clm-parent-paper",
    text: "Paper proposes compound X raises growth.",
    evidence: [{ checkId: "chk-parent-paper", role: "primary" }],
    authoredBy: { actor: "agent" },
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
  };
  const clmRefinedFromPaper: Claim = {
    id: "clm-refined-paper",
    text: "Compound X raises growth in our raw dataset.",
    refinedFrom: "clm-parent-paper",
    evidence: [{ checkId: "chk-meas", role: "primary" }],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
  };
  const evalPaperRefined = evaluateProject(
    makeProject([clmPaperParent, clmRefinedFromPaper], [chkPaperParent, chkMeasured]),
  );
  assert.equal(evalPaperRefined.claims[1]?.primaryStatus, "observed");
  assert.equal(evalPaperRefined.claims[1]?.measuredDataK, 1);

  // If the parent paper was derived from chkMeasured's CSV, it MUST still block HARKed support!
  const chkDerivedParentPaper = makePassageCheck("chk-parent-paper", "pdf-hash-1", 2, {
    dataUnit: makeDataUnit({ inputHashes: ["pdf-hash-1"], derivedFromHashes: chkMeasured.dataUnit.inputHashes }),
  });
  const evalDerivedBlocked = evaluateProject(
    makeProject([clmPaperParent, clmRefinedFromPaper], [chkDerivedParentPaper, chkMeasured]),
  );
  assert.equal(evalDerivedBlocked.claims[1]?.primaryStatus, "untested");
  assert.deepEqual(evalDerivedBlocked.claims[1]?.refinedSupportBlockedCheckIds, ["chk-meas"]);
});

test("Bug-hunt regressions: superseding guards, passage anti-HARKing/context precedence, global sampleIdSystem, fragile control, Break-It subkind, and simulation inconclusive", () => {
  // 1. Failed check MUST NOT supersede a non-failed stale check (preserves T = true),
  //    while failed <- failed <- supports retry chains continue to work.
  const chkPrimaryStale = makeDataCheck("chk-pri-stale", {
    verdict: "stale",
    dataUnit: makeDataUnit({ inputHashes: ["h-pri-1"], unitIds: ["U1"] }),
  });
  const chkFailedRetry = makeDataCheck("chk-pri-fail-retry", {
    verdict: "failed",
    result: undefined,
    supersedesCheckId: "chk-pri-stale",
    supersedesMeta: { claimId: "clm-fail-sup", role: "primary", kind: "data" },
  });
  const clmFailSup: Claim = {
    id: "clm-fail-sup",
    text: "Stale primary cannot be hidden by a failed retry.",
    evidence: [
      { checkId: "chk-pri-stale", role: "primary" },
      { checkId: "chk-pri-fail-retry", role: "primary" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
  };
  const evalFailSup = evaluateProject(makeProject([clmFailSup], [chkPrimaryStale, chkFailedRetry]));
  assert.equal(evalFailSup.claims[0]?.supersededCheckIds, undefined);
  assert.equal(evalFailSup.claims[0]?.predicates.T, true);
  assert.equal(evalFailSup.claims[0]?.primaryStatus, "stale");

  // failed <- failed <- supports retry chain still supersedes both earlier failures.
  const chkFail1 = makeDataCheck("chk-fail-1", { verdict: "failed", result: undefined });
  const chkFail2 = makeDataCheck("chk-fail-2", {
    verdict: "failed",
    result: undefined,
    supersedesCheckId: "chk-fail-1",
    supersedesMeta: { claimId: "clm-chain", role: "primary", kind: "data" },
  });
  const chkPass3 = makeDataCheck("chk-pass-3", {
    verdict: "supports",
    supersedesCheckId: "chk-fail-2",
    supersedesMeta: { claimId: "clm-chain", role: "primary", kind: "data" },
  });
  const clmChain: Claim = {
    id: "clm-chain",
    text: "Retry chain resolves cleanly.",
    evidence: [
      { checkId: "chk-fail-1", role: "primary" },
      { checkId: "chk-fail-2", role: "primary" },
      { checkId: "chk-pass-3", role: "primary" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
  };
  const evalChain = evaluateProject(makeProject([clmChain], [chkFail1, chkFail2, chkPass3]));
  assert.deepEqual(new Set(evalChain.claims[0]?.supersededCheckIds), new Set(["chk-fail-1", "chk-fail-2"]));
  assert.equal(evalChain.claims[0]?.primaryStatus, "observed");

  // 2. Passage anti-HARKing bypass & auxiliary context passage precedence.
  const chkPaperA = makePassageCheck("chk-paper-a", "pdf-a", 1);
  const clmParentA: Claim = {
    id: "clm-parent-a",
    text: "Parent claim from Paper A.",
    evidence: [{ checkId: "chk-paper-a", role: "primary" }],
    authoredBy: { actor: "agent" },
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
  };
  const clmHarkedPassage: Claim = {
    id: "clm-harked-passage",
    text: "Refined claim re-citing Paper A.",
    refinedFrom: "clm-parent-a",
    evidence: [{ checkId: "chk-paper-a", role: "primary" }],
    authoredBy: { actor: "agent" },
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
  };
  const evalHarkedPassage = evaluateProject(makeProject([clmParentA, clmHarkedPassage], [chkPaperA]));
  const evHarked = evalHarkedPassage.claims[1]!;
  assert.equal(evHarked.primaryStatus, "untested");
  assert.deepEqual(evHarked.refinedSupportBlockedCheckIds, ["chk-paper-a"]);
  assert.equal(evHarked.supportingPassageCheckIds, undefined);
  assert.equal(classifyLiveClaimBucket(evHarked, evalHarkedPassage.project, evalHarkedPassage.checkFreshness), "untested");

  // Auxiliary context passage cannot confer Reported alone or override Inconclusive / Needs data.
  const chkIncMeas = makeDataCheck("chk-inc-meas", {
    verdict: "inconclusive",
    result: { verdict: "inconclusive", summary: "Underpowered", metrics: { d: 0.1 } },
  });
  const clmCtxOnly: Claim = {
    id: "clm-ctx-only",
    text: "Context passage only.",
    evidence: [{ checkId: "chk-paper-a", role: "context" }],
    authoredBy: { actor: "agent" },
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
  };
  const clmCtxWithInc: Claim = {
    id: "clm-ctx-inc",
    text: "Inconclusive primary plus context passage.",
    evidence: [
      { checkId: "chk-inc-meas", role: "primary" },
      { checkId: "chk-paper-a", role: "context" },
    ],
    authoredBy: { actor: "agent" },
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
  };
  const clmCtxWithNeedsData: Claim = {
    id: "clm-ctx-needs",
    text: "Needs data plus context passage.",
    needsData: "External validation cohort",
    evidence: [{ checkId: "chk-paper-a", role: "context" }],
    authoredBy: { actor: "agent" },
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
  };
  const evalCtx = evaluateProject(makeProject([clmCtxOnly, clmCtxWithInc, clmCtxWithNeedsData], [chkPaperA, chkIncMeas]));
  assert.equal(evalCtx.claims[0]?.supportingPassageCheckIds, undefined);
  assert.equal(classifyLiveClaimBucket(evalCtx.claims[0]!, evalCtx.project, evalCtx.checkFreshness), "untested");
  assert.equal(classifyLiveClaimBucket(evalCtx.claims[1]!, evalCtx.project, evalCtx.checkFreshness), "inconclusive");
  assert.equal(classifyLiveClaimBucket(evalCtx.claims[2]!, evalCtx.project, evalCtx.checkFreshness), "needsData");

  // 3. Strict sampleIdSystem even when unitKind === "global" + case-normalized hashes/cohorts.
  const unitGlobA = makeDataUnit({
    unitKind: "global",
    unitIds: ["MRN-1", "MRN-2"],
    inputHashes: ["AABBCC"],
    cohortIds: ["Cohort-Alpha"],
  });
  const unitGlobB = makeDataUnit({
    unitKind: "global",
    unitIds: ["EID-10", "EID-20"],
    inputHashes: ["DDEEFF"],
    cohortIds: ["Cohort-Beta"],
  });
  const incompatibleGlobal = classifyDataRelation(
    unitGlobA,
    unitGlobB,
    { kind: "data", declaredInputs: ["a.csv"], runInputHashes: { "a.csv": "aabbcc" } },
    { kind: "data", declaredInputs: ["b.csv"], runInputHashes: { "b.csv": "ddeeff" } },
    {
      sourceSamplingRecords: {
        "a.csv": {
          sourceFile: "a.csv",
          sourceHash: "aabbcc",
          sampledPopulation: "Hospital A",
          sampleIdSystem: "hospital_mrn",
          cohortId: "cohort-alpha",
          confirmedBy: "scientist",
          confirmedAt: "2026-12-20T00:00:00Z",
        },
        "b.csv": {
          sourceFile: "b.csv",
          sourceHash: "ddeeff",
          sampledPopulation: "UK Biobank",
          sampleIdSystem: "ukb_eid",
          cohortId: "cohort-beta",
          confirmedBy: "scientist",
          confirmedAt: "2026-12-20T00:00:00Z",
        },
      },
    },
  );
  assert.equal(incompatibleGlobal.relation, "unknown");

  // Case-normalized inputHashes, derivedFromHashes, and cohortIds.
  assert.equal(
    classifyDataRelation(
      makeDataUnit({ inputHashes: ["ABC123"] }),
      makeDataUnit({ inputHashes: ["abc123"] }),
    ).relation,
    "identical",
  );
  assert.equal(
    classifyDataRelation(
      makeDataUnit({ inputHashes: ["h1"], derivedFromHashes: ["PARENT_HASH"] }),
      makeDataUnit({ inputHashes: ["parent_hash"] }),
    ).relation,
    "overlapping",
  );
  assert.equal(
    classifyDataRelation(
      makeDataUnit({ inputHashes: ["h1"], cohortIds: ["Study-One"] }),
      makeDataUnit({ inputHashes: ["h2"], cohortIds: ["study-one"] }),
    ).relation,
    "overlapping",
  );

  // 4. Failing deterministic negative-control (role: "control", verdict: "fragile") sets controlPassed = false.
  const chkPriOk = makeDataCheck("chk-pri-ok");
  const chkNegCtrlFragile = makeDataCheck("chk-neg-ctrl-frag", {
    role: "control",
    verdict: "fragile",
    refutesClaimOnFailure: true,
    authoredBy: { actor: "scientist" },
    result: { verdict: "fragile", summary: "Negative control shifted", metrics: { control_effect: 3.1 } },
  });
  const clmCtrlFrag: Claim = {
    id: "clm-ctrl-frag",
    text: "Effect holds over negative control.",
    evidence: [
      { checkId: "chk-pri-ok", role: "primary" },
      { checkId: "chk-neg-ctrl-frag", role: "control" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
  };
  const evalCtrlFrag = evaluateProject(makeProject([clmCtrlFrag], [chkPriOk, chkNegCtrlFragile]));
  assert.equal(evalCtrlFrag.claims[0]?.controlPassed, false);
  assert.equal(evalCtrlFrag.claims[0]?.predicates.F, true);
  assert.equal(evalCtrlFrag.claims[0]?.predicates.D, false);
  assert.equal(evalCtrlFrag.claims[0]?.primaryStatus, "fragile");

  // 5. Break-It subkind guard: label-permutation CANNOT supersede leave-one-group-out (even without supersedesMeta),
  //    while matching Break-It subkind CAN supersede.
  const chkLogoFailed = makeDataCheck("breakit-leave-one-group-out-old", {
    role: "break-it",
    verdict: "failed",
    result: undefined,
    targetCheckId: "chk-pri-ok",
  });
  const chkPermCrossKind = makeDataCheck("breakit-label-permutation-new", {
    role: "break-it",
    verdict: "supports",
    targetCheckId: "chk-pri-ok",
    supersedesCheckId: "breakit-leave-one-group-out-old",
    result: {
      verdict: "supports",
      summary: "Permutation supports",
      metrics: { p_value: 0.01 },
      details: { break_it_kind: "label-permutation" },
    },
  });
  const clmCrossBi: Claim = {
    id: "clm-cross-bi",
    text: "Effect survives robustness checks.",
    evidence: [
      { checkId: "chk-pri-ok", role: "primary" },
      { checkId: "breakit-leave-one-group-out-old", role: "break-it" },
      { checkId: "breakit-label-permutation-new", role: "break-it" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
  };
  const evalCrossBi = evaluateProject(makeProject([clmCrossBi], [chkPriOk, chkLogoFailed, chkPermCrossKind]));
  assert.equal(evalCrossBi.claims[0]?.supersededCheckIds, undefined);
  assert.equal(evalCrossBi.claims[0]?.predicates.R, false);

  const chkLogoRetry = makeDataCheck("breakit-leave-one-group-out-new", {
    role: "break-it",
    verdict: "supports",
    targetCheckId: "chk-pri-ok",
    declaredInputs: chkPriOk.declaredInputs,
    dataUnit: chkPriOk.dataUnit,
    lastRun: { ...makeDataCheck("breakit-leave-one-group-out-new").lastRun!, inputHashes: chkPriOk.lastRun!.inputHashes },
    supersedesCheckId: "breakit-leave-one-group-out-old",
    result: {
      verdict: "supports",
      summary: "LOGO supports",
      metrics: { surviving: 4 },
      details: { break_it_kind: "leave-one-group-out" },
    },
  });
  const evalSameBi = evaluateProject(
    makeProject(
      [
        {
          ...clmCrossBi,
          evidence: [
            { checkId: "chk-pri-ok", role: "primary" },
            { checkId: "breakit-leave-one-group-out-old", role: "break-it" },
            { checkId: "breakit-leave-one-group-out-new", role: "break-it" },
          ],
        },
      ],
      [chkPriOk, chkLogoFailed, chkLogoRetry],
    ),
  );
  assert.deepEqual(evalSameBi.claims[0]?.supersededCheckIds, ["breakit-leave-one-group-out-old"]);
  assert.equal(evalSameBi.claims[0]?.predicates.R, true);

  // 6. Simulation "inconclusive" MUST NOT set hasInconclusiveData = true.
  const chkSimInc = makeDataCheck("chk-sim-inc", {
    evidenceSourceKind: "simulation",
    verdict: "inconclusive",
    result: { verdict: "inconclusive", summary: "Synthetic inconclusive", metrics: { d: 0.0 } },
  });
  const clmSimInc: Claim = {
    id: "clm-sim-inc",
    text: "Simulation-only inconclusive check.",
    evidence: [{ checkId: "chk-sim-inc", role: "primary" }],
    authoredBy: { actor: "agent" },
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
  };
  const evalSimInc = evaluateProject(makeProject([clmSimInc], [chkSimInc]));
  assert.equal(evalSimInc.claims[0]?.hasInconclusiveData, undefined);
  assert.equal(classifyLiveClaimBucket(evalSimInc.claims[0]!, evalSimInc.project, evalSimInc.checkFreshness), "untested");
});

test("Duo R1 Core Engine regressions (MF #1, MF #2, MF #3, MF #6, MF #9, MF #10, Decision 1, SF IDs, SF Retries)", () => {
  // 1. MF #1 + Decision 1 + SF IDs:
  //    - Identical sampledPopulation text does NOT block Replicated when cohortIds are distinct,
  //      sampleIdColumn matches, normalized sampleIdSystem matches ("UKB_EID" == "uk_biobank_eid"),
  //      and participant IDs + rows do not overlap.
  const chkPopA = makeDataCheck("chk-pop-a", {
    declaredInputs: ["cohort-a.csv"],
    dataUnit: makeDataUnit({
      unitKind: "global",
      unitColumn: "eid",
      unitColumnByInput: { "cohort-a.csv": "eid" },
      unitIds: ["UKB-1", "UKB-2"],
      inputHashes: ["a".repeat(64)],
      rowFingerprintCounts: { r1: 1, r2: 1 },
    }),
    lastRun: { ...makeDataCheck("chk-pop-a").lastRun!, inputHashes: { "cohort-a.csv": "a".repeat(64) } },
  });
  const chkPopB = makeDataCheck("chk-pop-b", {
    role: "replication",
    declaredInputs: ["cohort-b.csv"],
    dataUnit: makeDataUnit({
      unitKind: "global",
      unitColumn: "eid",
      unitColumnByInput: { "cohort-b.csv": "eid" },
      unitIds: ["UKB-3", "UKB-4"],
      inputHashes: ["b".repeat(64)],
      rowFingerprintCounts: { r3: 1, r4: 1 },
    }),
    lastRun: { ...makeDataCheck("chk-pop-b").lastRun!, inputHashes: { "cohort-b.csv": "b".repeat(64) } },
  });
  const chkBiMeasured = makeDataCheck("chk-bi-meas", {
    role: "break-it",
    verdict: "supports",
    targetCheckId: "chk-pop-a",
    declaredInputs: chkPopA.declaredInputs,
    dataUnit: chkPopA.dataUnit,
    lastRun: { ...makeDataCheck("chk-bi-meas").lastRun!, inputHashes: chkPopA.lastRun!.inputHashes },
  });

  const samePopRecords: Record<string, SourceSamplingRecord> = {
    "cohort-a.csv": {
      sourceFile: "cohort-a.csv",
      sourceHash: "a".repeat(64),
      sampledPopulation: "UK adults aged 40-69",
      sampleIdSystem: "UKB_EID",
      sampleIdColumn: "eid",
      cohortId: "ukb-wave-1",
      confirmedBy: "scientist",
      confirmedAt: "2026-12-28T00:00:00Z",
    },
    "cohort-b.csv": {
      sourceFile: "cohort-b.csv",
      sourceHash: "b".repeat(64),
      sampledPopulation: "UK adults aged 40-69",
      sampleIdSystem: "uk_biobank_eid",
      sampleIdColumn: "eid",
      cohortId: "ukb-wave-2",
      confirmedBy: "scientist",
      confirmedAt: "2026-12-28T00:00:00Z",
    },
  };
  const clmSamePop: Claim = {
    id: "clm-same-pop",
    text: "Effect replicates in two independent cohorts from the same population.",
    evidence: [
      { checkId: "chk-pop-a", role: "primary" },
      { checkId: "chk-pop-b", role: "replication" },
      { checkId: "chk-bi-meas", role: "break-it" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-28T00:00:00Z",
    updatedAt: "2026-12-28T00:00:00Z",
  };
  const evalSamePop = evaluateProject(
    makeProject([clmSamePop], [chkPopA, chkPopB, chkBiMeasured], { sourceSamplingRecords: samePopRecords }),
  );
  assert.equal(evalSamePop.claims[0]?.primaryStatus, "replicated");
  assert.equal(evalSamePop.claims[0]?.measuredDataK, 2);

  // Confirmed sampleIdColumn mismatch -> "unknown" (blocks Replicated!).
  const chkWrongCol = {
    ...chkPopB,
    dataUnit: { ...chkPopB.dataUnit, unitColumn: "site", unitColumnByInput: { "cohort-b.csv": "site" } },
  };
  const evalWrongCol = evaluateProject(
    makeProject([clmSamePop], [chkPopA, chkWrongCol, chkBiMeasured], { sourceSamplingRecords: samePopRecords }),
  );
  assert.equal(evalWrongCol.claims[0]?.primaryStatus, "observed");
  assert.match(evalWrongCol.claims[0]?.replicationBlockedReason ?? "", /sampleIdColumn "eid"/);

  // Pooled multi-input check with mixed sampleIdSystems ("ukb_eid" + "local_plate") vs ("ukb_eid") -> "unknown"!
  const chkPooledMixed = makeDataCheck("chk-pooled-mix", {
    declaredInputs: ["cohort-a.csv", "local-extra.csv"],
    dataUnit: makeDataUnit({
      unitKind: "global",
      unitColumnByInput: { "cohort-a.csv": "eid", "local-extra.csv": "well" },
      unitIds: ["UKB-1", "W1"],
      inputHashes: ["a".repeat(64), "c".repeat(64)],
      rowFingerprintCounts: { r1: 1, r5: 1 },
    }),
    lastRun: {
      ...makeDataCheck("chk-pooled-mix").lastRun!,
      inputHashes: { "cohort-a.csv": "a".repeat(64), "local-extra.csv": "c".repeat(64) },
    },
  });
  const mixedRecords: Record<string, SourceSamplingRecord> = {
    ...samePopRecords,
    "local-extra.csv": {
      sourceFile: "local-extra.csv",
      sourceHash: "c".repeat(64),
      sampledPopulation: "Local plate assay",
      sampleIdSystem: "local_plate",
      sampleIdColumn: "well",
      cohortId: "local-1",
      confirmedBy: "scientist",
      confirmedAt: "2026-12-28T00:00:00Z",
    },
  };
  const relMixed = classifyDataRelation(
    chkPooledMixed.dataUnit,
    chkPopB.dataUnit,
    {
      kind: "data",
      declaredInputs: chkPooledMixed.declaredInputs,
      runInputHashes: chkPooledMixed.lastRun!.inputHashes,
    },
    {
      kind: "data",
      declaredInputs: chkPopB.declaredInputs,
      runInputHashes: chkPopB.lastRun!.inputHashes,
    },
    { sourceSamplingRecords: mixedRecords },
  );
  assert.equal(relMixed.relation, "unknown");
  assert.match(relMixed.reason, /incompatible sample ID systems/i);

  // 2. MF #2: rowFingerprintsMissing = true -> "unknown"; transitive ancestry A -> B -> C -> "overlapping"!
  const chkMissingFp = {
    ...chkPopB,
    dataUnit: { ...chkPopB.dataUnit, rowFingerprintCounts: {}, rowFingerprintsMissing: true },
  };
  const evalMissingFp = evaluateProject(
    makeProject([clmSamePop], [chkPopA, chkMissingFp, chkBiMeasured], { sourceSamplingRecords: samePopRecords }),
  );
  assert.equal(evalMissingFp.claims[0]?.primaryStatus, "observed");
  assert.match(evalMissingFp.claims[0]?.replicationBlockedReason ?? "", /row fingerprints missing/i);

  const chkMidB = makeDataCheck("chk-mid-b", {
    declaredInputs: ["mid.csv"],
    dataUnit: makeDataUnit({
      inputHashes: ["m".repeat(64)],
      derivedFromHashes: ["a".repeat(64)],
      rowFingerprintCounts: { rm1: 1 },
    }),
    lastRun: { ...makeDataCheck("chk-mid-b").lastRun!, inputHashes: { "mid.csv": "m".repeat(64) } },
  });
  const chkChildC = makeDataCheck("chk-child-c", {
    role: "replication",
    declaredInputs: ["cohort-b.csv"],
    dataUnit: makeDataUnit({
      unitKind: "global",
      unitColumn: "eid",
      unitColumnByInput: { "cohort-b.csv": "eid" },
      unitIds: ["UKB-3", "UKB-4"],
      inputHashes: ["b".repeat(64)],
      derivedFromHashes: ["m".repeat(64)],
      rowFingerprintCounts: { r3: 1, r4: 1 },
    }),
    lastRun: { ...makeDataCheck("chk-child-c").lastRun!, inputHashes: { "cohort-b.csv": "b".repeat(64) } },
  });
  const evalTransitive = evaluateProject(
    makeProject(
      [
        {
          ...clmSamePop,
          evidence: [
            { checkId: "chk-pop-a", role: "primary" },
            { checkId: "chk-child-c", role: "replication" },
            { checkId: "chk-bi-meas", role: "break-it" },
          ],
        },
      ],
      [chkPopA, chkMidB, chkChildC, chkBiMeasured],
      { sourceSamplingRecords: samePopRecords },
    ),
  );
  assert.equal(evalTransitive.claims[0]?.primaryStatus, "observed");
  assert.equal(evalTransitive.claims[0]?.measuredDataK, 1);
  assert.equal(evalTransitive.claims[0]?.pairwiseRelations[0]?.relation.relation, "overlapping");

  // 3. MF #3: Ineligible break-it (simulation, published-values, zero-input, passage) CANNOT satisfy R!
  const ineligibleBreakIts: Check[] = [
    makeDataCheck("chk-bi-sim", { role: "break-it", verdict: "supports", evidenceSourceKind: "simulation" }),
    makeDataCheck("chk-bi-pub", { role: "break-it", verdict: "supports", evidenceSourceKind: "published-values" }),
    makeDataCheck("chk-bi-zero", {
      role: "break-it",
      verdict: "supports",
      declaredInputs: [],
      dataUnit: makeDataUnit({ inputHashes: [] }),
      lastRun: { ...makeDataCheck("chk-bi-zero").lastRun!, inputHashes: {} },
    }),
    makePassageCheck("chk-bi-pass-pdf", "pdf-bi", 2, { role: "break-it", verdict: "supports" }),
  ];
  for (const badBi of ineligibleBreakIts) {
    const evalBadBi = evaluateProject(
      makeProject(
        [
          {
            ...clmSamePop,
            evidence: [
              { checkId: "chk-pop-a", role: "primary" },
              { checkId: "chk-pop-b", role: "replication" },
              { checkId: badBi.id, role: "break-it" },
            ],
          },
        ],
        [chkPopA, chkPopB, badBi],
        { requireBreakItForReplication: true, sourceSamplingRecords: samePopRecords },
      ),
    );
    assert.equal(evalBadBi.claims[0]?.predicates.R, false, `Expected R=false for ineligible break-it ${badBi.id}`);
    assert.equal(evalBadBi.claims[0]?.primaryStatus, "observed");
  }

  // 4. MF #6: Negative-control refutesClaimOnFailure requires explicit scientist authorization.
  const chkNegAgent = makeDataCheck("breakit-negative-control-agent", {
    role: "break-it",
    verdict: "contradicts",
    refutesClaimOnFailure: true,
    authoredBy: { actor: "agent" },
    result: { verdict: "contradicts", summary: "Control shifted", metrics: {}, details: { break_it_kind: "negative-control" } },
  });
  const chkNegSci = makeDataCheck("breakit-negative-control-sci", {
    role: "break-it",
    verdict: "contradicts",
    refutesClaimOnFailure: true,
    authoredBy: { actor: "scientist" },
    result: { verdict: "contradicts", summary: "Control shifted", metrics: {}, details: { break_it_kind: "negative-control" } },
  });
  const evalNegAgent = evaluateProject(
    makeProject(
      [{ ...clmSamePop, evidence: [{ checkId: "chk-pop-a", role: "primary" }, { checkId: chkNegAgent.id, role: "break-it" }] }],
      [chkPopA, chkNegAgent],
    ),
  );
  assert.equal(evalNegAgent.claims[0]?.primaryStatus, "fragile");
  assert.equal(evalNegAgent.claims[0]?.predicates.D, false);
  const evalNegSci = evaluateProject(
    makeProject(
      [{ ...clmSamePop, evidence: [{ checkId: "chk-pop-a", role: "primary" }, { checkId: chkNegSci.id, role: "break-it" }] }],
      [chkPopA, chkNegSci],
    ),
  );
  assert.equal(evalNegSci.claims[0]?.primaryStatus, "contradicted");
  assert.equal(evalNegSci.claims[0]?.predicates.D, true);

  // 5. MF #9: computeTargetCheckRunHash includes inputHashes so changing an input file invalidates dependent break-its!
  const targetV1 = makeDataCheck("chk-target", {
    lastRun: { ...makeDataCheck("chk-target").lastRun!, inputHashes: { "data.csv": "1".repeat(64) } },
  });
  const targetV2 = {
    ...targetV1,
    lastRun: { ...targetV1.lastRun!, inputHashes: { "data.csv": "2".repeat(64) } },
  };
  const hashV1 = computeTargetCheckRunHash(targetV1);
  const hashV2 = computeTargetCheckRunHash(targetV2);
  assert.notEqual(hashV1, hashV2);
  const depBi = makeDataCheck("chk-dep-bi", {
    role: "break-it",
    targetCheckId: "chk-target",
    targetCheckRunHash: hashV1,
  });
  const evalDepStale = evaluateProject(
    makeProject(
      [{ ...clmSamePop, evidence: [{ checkId: "chk-target", role: "primary" }, { checkId: "chk-dep-bi", role: "break-it" }] }],
      [targetV2, depBi],
    ),
  );
  assert.equal(evalDepStale.checkFreshness["chk-dep-bi"]?.isStale, true);

  // 6. MF #10 + SF Retries: 3-attempt transitive superseding chain (stale chk1 <- failed chk2 <- passing chk3)
  //    and shared wordingConfirmBasis incorporating on-disk checkFreshness!
  const chkTry1 = makeDataCheck("chk-try-1", {
    verdict: "supports", // cached supports on disk, but will be stale via onDiskHashes!
  });
  const chkTry2 = makeDataCheck("chk-try-2", {
    verdict: "failed",
    result: undefined,
    supersedesCheckId: "chk-try-1",
    supersedesMeta: { claimId: "clm-retry", role: "primary" },
  });
  const chkTry3 = makeDataCheck("chk-try-3", {
    verdict: "supports",
    supersedesCheckId: "chk-try-2",
    supersedesMeta: { claimId: "clm-retry", role: "primary" },
  });
  const onDiskStaleTry1 = {
    "chk-try-1": { scriptHash: "modified-script-hash", paramsHash: chkTry1.lastRun!.paramsHash, resultHash: chkTry1.lastRun!.resultHash, sourceHashes: chkTry1.lastRun!.inputHashes },
    "chk-try-2": { scriptHash: chkTry2.lastRun!.scriptHash, paramsHash: chkTry2.lastRun!.paramsHash, resultHash: chkTry2.lastRun!.resultHash, sourceHashes: chkTry2.lastRun!.inputHashes },
    "chk-try-3": { scriptHash: chkTry3.lastRun!.scriptHash, paramsHash: chkTry3.lastRun!.paramsHash, resultHash: chkTry3.lastRun!.resultHash, sourceHashes: chkTry3.lastRun!.inputHashes },
  };

  // With only stale chk1 + failed chk2 -> chk1 is NOT superseded, T=true!
  const clmTwoTries: Claim = {
    id: "clm-retry",
    text: "Effect holds after retry.",
    evidence: [
      { checkId: "chk-try-1", role: "primary" },
      { checkId: "chk-try-2", role: "primary" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-28T00:00:00Z",
    updatedAt: "2026-12-28T00:00:00Z",
  };
  const evalTwoTries = evaluateProject(makeProject([clmTwoTries], [chkTry1, chkTry2]), onDiskStaleTry1);
  assert.equal(evalTwoTries.claims[0]?.supersededCheckIds, undefined);
  assert.equal(evalTwoTries.claims[0]?.predicates.T, true);

  // Adding passing chk3 (supersedes chk2) transitively supersedes BOTH chk2 and on-disk-stale chk1!
  const clmThreeTries: Claim = {
    ...clmTwoTries,
    textEditedAfterEvidenceAt: "2026-12-28T01:00:00Z",
    evidence: [
      { checkId: "chk-try-1", role: "primary" },
      { checkId: "chk-try-2", role: "primary" },
      { checkId: "chk-try-3", role: "primary" },
    ],
  };
  const evalThreeTries = evaluateProject(makeProject([clmThreeTries], [chkTry1, chkTry2, chkTry3]), onDiskStaleTry1);
  assert.deepEqual([...(evalThreeTries.claims[0]?.supersededCheckIds ?? [])].sort(), ["chk-try-1", "chk-try-2"]);
  const sharedBasis = evalThreeTries.claims[0]?.wordingConfirmBasis;
  assert.ok(typeof sharedBasis === "string" && sharedBasis.startsWith("w1:"));
  // Confirming using evaluated.wordingConfirmBasis (which respects on-disk checkFreshness superseding) clears T!
  assert.equal(
    sharedBasis,
    computeClaimWordingBasis(clmThreeTries, { "chk-try-1": chkTry1, "chk-try-2": chkTry2, "chk-try-3": chkTry3 }, undefined, evalThreeTries.checkFreshness),
  );
  const evalConfirmed = evaluateProject(
    makeProject([{ ...clmThreeTries, wordingConfirmedBasis: sharedBasis }], [chkTry1, chkTry2, chkTry3]),
    onDiskStaleTry1,
  );
  assert.equal(evalConfirmed.claims[0]?.needsWordingConfirmation, undefined);
  assert.equal(evalConfirmed.claims[0]?.predicates.T, false);
  assert.equal(evalConfirmed.claims[0]?.primaryStatus, "observed");
});

test("Duo R2 core regressions (MF #1, Decision 1, MF #2, Decision 2 hashes, MF #4, MF #8, SF #10)", () => {
  // Decision 1: normalizeSampleIdForOverlap canonicalizes pure integers (arbitrary precision) & lowercases text IDs.
  assert.equal(normalizeSampleIdForOverlap("007"), "7");
  assert.equal(normalizeSampleIdForOverlap("000"), "0");
  assert.equal(normalizeSampleIdForOverlap("+07"), "7");
  assert.equal(normalizeSampleIdForOverlap("-00"), "0");
  assert.equal(normalizeSampleIdForOverlap("-07"), "-7");
  assert.equal(
    normalizeSampleIdForOverlap("000000000000000000000012345678901234567890"),
    "12345678901234567890",
  );
  assert.equal(normalizeSampleIdForOverlap("  P12  "), "p12");
  assert.equal(normalizeSampleIdForOverlap("P007"), "p007");
  assert.equal(hashNormalizedSampleId("007"), hashNormalizedSampleId("7"));
  assert.equal(hashNormalizedSampleId("P12"), hashNormalizedSampleId("p12"));

  // Cross-cohort "007" vs "7" and "P12" vs "p12" -> "overlapping" (withholding Replicated!).
  const mkPairCheck = (id: string, src: string, hash: string, unitIds: string[], rowKey: string, extraUnit?: Partial<DataUnit>): Check =>
    makeDataCheck(id, {
      declaredInputs: [src],
      dataUnit: makeDataUnit({
        unitKind: "global",
        unitColumn: "pid",
        unitColumnByInput: { [src]: "pid" },
        unitIds,
        inputHashes: [hash],
        rowFingerprintCounts: { [rowKey]: 1 },
        ...extraUnit,
      }),
      lastRun: { ...makeDataCheck(id).lastRun!, inputHashes: { [src]: hash } },
    });

  const recsAB: Record<string, SourceSamplingRecord> = {
    "a.csv": { sourceFile: "a.csv", sourceHash: "a".repeat(64), sampledPopulation: "Pop A", sampleIdSystem: "study_id", sampleIdColumn: "pid", cohortId: "c-a", confirmedBy: "scientist", confirmedAt: "2026-12-29T00:00:00Z" },
    "b.csv": { sourceFile: "b.csv", sourceHash: "b".repeat(64), sampledPopulation: "Pop B", sampleIdSystem: "study_id", sampleIdColumn: "pid", cohortId: "c-b", confirmedBy: "scientist", confirmedAt: "2026-12-29T00:00:00Z" },
  };

  const chkZeroPad = mkPairCheck("chk-007", "a.csv", "a".repeat(64), ["007", "008"], "ra1");
  const chkInt = mkPairCheck("chk-7", "b.csv", "b".repeat(64), ["7", "9"], "rb1");
  assert.equal(
    classifyDataRelation(chkZeroPad.dataUnit, chkInt.dataUnit, { kind: "data", declaredInputs: ["a.csv"], runInputHashes: { "a.csv": "a".repeat(64) } }, { kind: "data", declaredInputs: ["b.csv"], runInputHashes: { "b.csv": "b".repeat(64) } }, { sourceSamplingRecords: recsAB }).relation,
    "overlapping",
  );

  const chkUpper = mkPairCheck("chk-up", "a.csv", "a".repeat(64), ["P12", "P13"], "ra2");
  const chkLower = mkPairCheck("chk-lo", "b.csv", "b".repeat(64), ["p12", "p14"], "rb2");
  const chkBi = makeDataCheck("chk-bi-r2", { role: "break-it", verdict: "supports" });
  const clmOverlapNorm: Claim = {
    id: "clm-norm-ov",
    text: "Overlap across normalized IDs.",
    evidence: [
      { checkId: "chk-up", role: "primary" },
      { checkId: "chk-lo", role: "replication" },
      { checkId: "chk-bi-r2", role: "break-it" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-29T00:00:00Z",
    updatedAt: "2026-12-29T00:00:00Z",
  };
  const evalNormOv = evaluateProject(makeProject([clmOverlapNorm], [chkUpper, chkLower, chkBi], { sourceSamplingRecords: recsAB }));
  assert.equal(evalNormOv.claims[0]?.primaryStatus, "observed");
  assert.equal(evalNormOv.claims[0]?.measuredDataK, 1);
  assert.equal(evalNormOv.claims[0]?.pairwiseRelations[0]?.relation.relation, "overlapping");

  // MF #2: Empty rowFingerprintCounts ({}) on a tabular check (even without rowFingerprintsMissing) -> "unknown" (never "disjoint")!
  const chkDisjointA = mkPairCheck("chk-da", "a.csv", "a".repeat(64), ["10", "11"], "ra3");
  const chkEmptyFpB = mkPairCheck("chk-eb", "b.csv", "b".repeat(64), ["20", "21"], "rb3", { rowFingerprintCounts: {} });
  const relEmptyFp = classifyDataRelation(
    chkDisjointA.dataUnit,
    chkEmptyFpB.dataUnit,
    { kind: "data", declaredInputs: ["a.csv"], runInputHashes: { "a.csv": "a".repeat(64) } },
    { kind: "data", declaredInputs: ["b.csv"], runInputHashes: { "b.csv": "b".repeat(64) } },
    { sourceSamplingRecords: recsAB },
  );
  assert.equal(relEmptyFp.relation, "unknown");
  assert.match(relEmptyFp.reason, /row fingerprints/i);

  // Decision 2: Hashed unitIdHashes (with empty unitIds) detect overlap against raw unitIds ("007" vs hash("7"))!
  const chkHashedAnc = mkPairCheck("chk-hanc", "b.csv", "b".repeat(64), [], "rb4", {
    unitIds: [],
    unitIdHashes: [hashNormalizedSampleId("7"), hashNormalizedSampleId("99")],
  });
  const relHashedOv = classifyDataRelation(
    chkZeroPad.dataUnit,
    chkHashedAnc.dataUnit,
    { kind: "data", declaredInputs: ["a.csv"], runInputHashes: { "a.csv": "a".repeat(64) } },
    { kind: "data", declaredInputs: ["b.csv"], runInputHashes: { "b.csv": "b".repeat(64) } },
    { sourceSamplingRecords: recsAB },
  );
  assert.equal(relHashedOv.relation, "overlapping");

  // MF #4: Prose saved as .bed/.vcf/.fasta and empty [] JSON classify as "other" and CANNOT confer Supported!
  const bogusFiles: Array<[string, string]> = [
    ["notes.bed", "These are plain English clinical notes saved with a bed extension.\n"],
    ["notes.vcf", "Just prose describing variants without any VCF header.\n"],
    ["notes.fasta", ">sequence_1\nThis is a sentence with spaces and punctuation!\n"],
    ["empty.json", "[]"],
  ];
  for (const [fname, content] of bogusFiles) {
    const detectedKind = classifyInputFileKind(fname, content);
    assert.notEqual(detectedKind, "binary-data", `Expected ${fname} NOT to classify as binary-data`);
    assert.notEqual(detectedKind, "tabular", `Expected ${fname} NOT to classify as tabular`);
    const chkBogus = makeDataCheck(`chk-${fname.replace(/[^a-z0-9]/g, "-")}`, {
      declaredInputs: [fname],
      dataUnit: makeDataUnit({ inputHashes: [sha256Text(content)] }),
      lastRun: {
        ...makeDataCheck("chk-b").lastRun!,
        inputHashes: { [fname]: sha256Text(content) },
        inputFileKinds: { [fname]: detectedKind },
      },
    });
    assert.equal(isEligibleMeasuredDataCheck(chkBogus), false);
    const clmBogus: Claim = {
      id: "clm-bogus",
      text: "Claim backed only by prose file.",
      evidence: [{ checkId: chkBogus.id, role: "primary" }],
      authoredBy: { actor: "scientist" },
      createdAt: "2026-12-29T00:00:00Z",
      updatedAt: "2026-12-29T00:00:00Z",
    };
    const evBogus = evaluateProject(makeProject([clmBogus], [chkBogus]));
    assert.equal(evBogus.claims[0]?.primaryStatus, "untested");
    assert.equal(evBogus.claims[0]?.predicates.S, false);
  }

  // MF #8: Shared failed primary on Claim X and Claim Y superseded by passing check with claimIds: ["clm-x", "clm-y"].
  const chkSharedFail = makeDataCheck("chk-shared-fail", {
    verdict: "failed",
    result: undefined,
    lastRun: { ...makeDataCheck("chk-shared-fail").lastRun!, exitCode: 1, resultHash: "" },
  });
  const chkSharedFix = makeDataCheck("chk-shared-fix", {
    verdict: "supports",
    supersedesCheckId: "chk-shared-fail",
    supersedesMeta: { claimId: "clm-x", claimIds: ["clm-x", "clm-y"], role: "primary" },
  });
  const mkSharedClaim = (id: string): Claim => ({
    id,
    text: `Shared claim ${id} ({{chk-shared-fix:effect:.1f}}).`,
    evidence: [
      { checkId: "chk-shared-fail", role: "primary" },
      { checkId: "chk-shared-fix", role: "primary" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-29T00:00:00Z",
    updatedAt: "2026-12-29T00:00:00Z",
  });
  const evalSharedSup = evaluateProject(
    makeProject([mkSharedClaim("clm-x"), mkSharedClaim("clm-y"), mkSharedClaim("clm-z")], [chkSharedFail, chkSharedFix]),
  );
  assert.deepEqual(evalSharedSup.claims.find((c) => c.claim.id === "clm-x")?.supersededCheckIds, ["chk-shared-fail"]);
  assert.deepEqual(evalSharedSup.claims.find((c) => c.claim.id === "clm-y")?.supersededCheckIds, ["chk-shared-fail"]);
  assert.equal(evalSharedSup.claims.find((c) => c.claim.id === "clm-z")?.supersededCheckIds, undefined);

  // SF #10: Missing active linked break-it or context check MUST set T = true (primaryStatus = "stale") with stale reason!
  const chkHealthy = makeDataCheck("chk-ok-sf10");
  const clmMissingBreakIt: Claim = {
    id: "clm-miss-bi",
    text: "Claim with missing break-it link.",
    evidence: [
      { checkId: "chk-ok-sf10", role: "primary" },
      { checkId: "chk-ghost-bi", role: "break-it" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-29T00:00:00Z",
    updatedAt: "2026-12-29T00:00:00Z",
  };
  const clmMissingContext: Claim = {
    id: "clm-miss-ctx",
    text: "Claim with missing context link.",
    evidence: [
      { checkId: "chk-ok-sf10", role: "primary" },
      { checkId: "chk-ghost-ctx", role: "context" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-29T00:00:00Z",
    updatedAt: "2026-12-29T00:00:00Z",
  };
  const evalMissingOpt = evaluateProject(makeProject([clmMissingBreakIt, clmMissingContext], [chkHealthy]));
  for (const cid of ["clm-miss-bi", "clm-miss-ctx"]) {
    const ev = evalMissingOpt.claims.find((c) => c.claim.id === cid)!;
    assert.equal(ev.predicates.T, true, `Expected T=true for ${cid}`);
    assert.equal(ev.primaryStatus, "stale", `Expected stale for ${cid}`);
    assert.ok(ev.staleReasons.some((r) => /does not exist/i.test(r)), `Expected clear stale reason for ${cid}`);
  }
});

test("Duo R3 invariants regressions (MF #12 multi-role retries & stale<-failed<-failed chain, SF all-blank confirmed sampleIdColumn)", () => {
  // MF #12a: Shared failed check has role "primary" on Claim X and "replication" on Claim Y;
  // healthy retry with claimRoles supersedes it on BOTH claims, and core roles (primary <-> replication) interoperate.
  const chkMultiRoleFail = makeDataCheck("chk-mr-fail", {
    verdict: "failed",
    result: undefined,
    lastRun: { ...makeDataCheck("chk-mr-fail").lastRun!, exitCode: 1, resultHash: "" },
  });
  const chkMultiRoleFix = makeDataCheck("chk-mr-fix", {
    verdict: "supports",
    supersedesCheckId: "chk-mr-fail",
    supersedesMeta: {
      claimId: "clm-mr-x",
      claimIds: ["clm-mr-x", "clm-mr-y"],
      claimRoles: { "clm-mr-x": "primary", "clm-mr-y": "replication" },
      role: "primary",
    },
  });
  const clmMrX: Claim = {
    id: "clm-mr-x",
    text: "Claim X with primary role.",
    evidence: [
      { checkId: "chk-mr-fail", role: "primary" },
      { checkId: "chk-mr-fix", role: "primary" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-29T00:00:00Z",
    updatedAt: "2026-12-29T00:00:00Z",
  };
  const clmMrY: Claim = {
    id: "clm-mr-y",
    text: "Claim Y with replication role.",
    evidence: [
      { checkId: "chk-mr-fail", role: "replication" },
      { checkId: "chk-mr-fix", role: "replication" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-29T00:00:00Z",
    updatedAt: "2026-12-29T00:00:00Z",
  };
  const evalMr = evaluateProject(makeProject([clmMrX, clmMrY], [chkMultiRoleFail, chkMultiRoleFix]));
  assert.deepEqual(evalMr.claims.find((c) => c.claim.id === "clm-mr-x")?.supersededCheckIds, ["chk-mr-fail"]);
  assert.deepEqual(evalMr.claims.find((c) => c.claim.id === "clm-mr-y")?.supersededCheckIds, ["chk-mr-fail"]);

  // Core check (replication) can supersede core check (primary) on the same claim.
  const chkCoreOld = makeDataCheck("chk-core-old", {
    verdict: "failed",
    result: undefined,
    lastRun: { ...makeDataCheck("chk-core-old").lastRun!, exitCode: 1, resultHash: "" },
  });
  const chkCoreNew = makeDataCheck("chk-core-new", {
    role: "replication",
    verdict: "supports",
    supersedesCheckId: "chk-core-old",
    supersedesMeta: { claimId: "clm-core-swap", role: "replication" },
  });
  const clmCoreSwap: Claim = {
    id: "clm-core-swap",
    text: "Core role swap superseding.",
    evidence: [
      { checkId: "chk-core-old", role: "primary" },
      { checkId: "chk-core-new", role: "replication" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-29T00:00:00Z",
    updatedAt: "2026-12-29T00:00:00Z",
  };
  const evalCoreSwap = evaluateProject(makeProject([clmCoreSwap], [chkCoreOld, chkCoreNew]));
  assert.deepEqual(evalCoreSwap.claims[0]?.supersededCheckIds, ["chk-core-old"]);

  // MF #12b: stale A <- failed B <- failed C chain:
  // (1) Without healthy D, failed C MUST NOT supersede failed B, and failed B MUST NOT supersede stale A.
  const chkStaleA = makeDataCheck("chk-stale-a", { verdict: "stale" });
  const chkFailB = makeDataCheck("chk-fail-b", {
    verdict: "failed",
    result: undefined,
    lastRun: { ...makeDataCheck("chk-fail-b").lastRun!, exitCode: 1, resultHash: "" },
    supersedesCheckId: "chk-stale-a",
    supersedesMeta: { claimId: "clm-chain-r3", role: "primary" },
  });
  const chkFailC = makeDataCheck("chk-fail-c", {
    verdict: "failed",
    result: undefined,
    lastRun: { ...makeDataCheck("chk-fail-c").lastRun!, exitCode: 1, resultHash: "" },
    supersedesCheckId: "chk-fail-b",
    supersedesMeta: { claimId: "clm-chain-r3", role: "primary" },
  });
  const clmChainBeforeD: Claim = {
    id: "clm-chain-r3",
    text: "Chain before healthy D.",
    evidence: [
      { checkId: "chk-stale-a", role: "primary" },
      { checkId: "chk-fail-b", role: "primary" },
      { checkId: "chk-fail-c", role: "primary" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-29T00:00:00Z",
    updatedAt: "2026-12-29T00:00:00Z",
  };
  const evalBeforeD = evaluateProject(makeProject([clmChainBeforeD], [chkStaleA, chkFailB, chkFailC]));
  assert.equal(evalBeforeD.claims[0]?.supersededCheckIds, undefined);
  assert.equal(evalBeforeD.claims[0]?.predicates.T, true);

  // (2) When healthy D explicitly supersedes A, A AND failed descendants B & C are ALL superseded!
  const chkHealthyD = makeDataCheck("chk-healthy-d", {
    verdict: "supports",
    supersedesCheckId: "chk-stale-a",
    supersedesMeta: { claimId: "clm-chain-r3", role: "primary" },
  });
  const clmChainWithD: Claim = {
    ...clmChainBeforeD,
    evidence: [...clmChainBeforeD.evidence, { checkId: "chk-healthy-d", role: "primary" }],
  };
  const evalWithD = evaluateProject(makeProject([clmChainWithD], [chkStaleA, chkFailB, chkFailC, chkHealthyD]));
  assert.deepEqual(
    [...(evalWithD.claims[0]?.supersededCheckIds ?? [])].sort(),
    ["chk-fail-b", "chk-fail-c", "chk-stale-a"],
  );
  assert.equal(evalWithD.claims[0]?.predicates.T, false);
  assert.equal(evalWithD.claims[0]?.primaryStatus, "observed");

  // SF Sample IDs: All-blank confirmed sampleIdColumn explains "confirmed sample ID column contains no non-empty IDs"
  // instead of falsely blaming "column mismatch".
  const hashA = "1".repeat(64);
  const hashB = "2".repeat(64);
  const samplingRecs: Record<string, SourceSamplingRecord> = {
    "a.csv": {
      sourceFile: "a.csv",
      sourceHash: hashA,
      sampledPopulation: "Cohort A",
      sampleIdSystem: "participant_id",
      sampleIdColumn: "pid",
      cohortId: "cohort-a",
      confirmedBy: "scientist",
      confirmedAt: "2026-12-29T00:00:00Z",
    },
    "b.csv": {
      sourceFile: "b.csv",
      sourceHash: hashB,
      sampledPopulation: "Cohort B",
      sampleIdSystem: "participant_id",
      sampleIdColumn: "pid",
      cohortId: "cohort-b",
      confirmedBy: "scientist",
      confirmedAt: "2026-12-29T00:00:00Z",
    },
  };
  const relAllBlank = classifyDataRelation(
    makeDataUnit({
      inputHashes: [hashA],
      unitColumn: "pid",
      unitColumnByInput: { "a.csv": "pid" },
      unitIds: [],
      rowFingerprintCounts: { r1: 1 },
    }),
    makeDataUnit({
      inputHashes: [hashB],
      unitColumn: "pid",
      unitColumnByInput: { "b.csv": "pid" },
      unitIds: ["P1", "P2"],
      rowFingerprintCounts: { r2: 1 },
    }),
    { kind: "data", declaredInputs: ["a.csv"], runInputHashes: { "a.csv": hashA } },
    { kind: "data", declaredInputs: ["b.csv"], runInputHashes: { "b.csv": hashB } },
    { sourceSamplingRecords: samplingRecs },
  );
  assert.equal(relAllBlank.relation, "unknown");
  assert.match(relAllBlank.reason, /confirmed sample ID column contains no non-empty IDs/i);
  assert.doesNotMatch(relAllBlank.reason, /does not match/i);
});

test("Duo R4 Invariants (MF #2 target active on same claim, MF #7a break-it subkind spoofing, SF stale replacement, MF #10 hasMissingUnitIds)", () => {
  const hashA = "a".repeat(64);
  const hashB = "b".repeat(64);
  const samplingRecs: Record<string, SourceSamplingRecord> = {
    "a.csv": {
      sourceFile: "a.csv",
      sourceHash: hashA,
      sampledPopulation: "Cohort A",
      sampleIdSystem: "participant_id",
      sampleIdColumn: "pid",
      cohortId: "cohort-a",
      confirmedBy: "scientist",
      confirmedAt: "2026-12-29T00:00:00Z",
    },
    "b.csv": {
      sourceFile: "b.csv",
      sourceHash: hashB,
      sampledPopulation: "Cohort B",
      sampleIdSystem: "participant_id",
      sampleIdColumn: "pid",
      cohortId: "cohort-b",
      confirmedBy: "scientist",
      confirmedAt: "2026-12-29T00:00:00Z",
    },
  };

  // MF #2: Passing break-it targeting another finding's check (or a superseded check on the same claim)
  // MUST NOT confer Replicated (R = false, clear stale reason)!
  const chkPriA = makeDataCheck("chk-pri-a", {
    declaredInputs: ["a.csv"],
    dataUnit: makeDataUnit({ inputHashes: [hashA], unitColumn: "pid", unitColumnByInput: { "a.csv": "pid" }, unitIds: ["P1", "P2"], rowFingerprintCounts: { rA: 1 } }),
    lastRun: { ...makeDataCheck("chk-pri-a").lastRun!, inputHashes: { "a.csv": hashA }, inputFileKinds: { "a.csv": "tabular" } },
  });
  const chkRepB = makeDataCheck("chk-rep-b", {
    role: "replication",
    declaredInputs: ["b.csv"],
    dataUnit: makeDataUnit({ inputHashes: [hashB], unitColumn: "pid", unitColumnByInput: { "b.csv": "pid" }, unitIds: ["P3", "P4"], rowFingerprintCounts: { rB: 1 } }),
    lastRun: { ...makeDataCheck("chk-rep-b").lastRun!, inputHashes: { "b.csv": hashB }, inputFileKinds: { "b.csv": "tabular" } },
  });
  const chkOtherPrimary = makeDataCheck("chk-other-pri", {
    declaredInputs: ["a.csv"],
    dataUnit: makeDataUnit({ inputHashes: [hashA], unitIds: ["P1", "P2"], rowFingerprintCounts: { rA: 1 } }),
  });
  const chkBiWrongTarget = makeDataCheck("chk-bi-wrong-target", {
    role: "break-it",
    targetCheckId: "chk-other-pri",
    declaredInputs: ["a.csv"],
    dataUnit: makeDataUnit({ inputHashes: [hashA], unitIds: ["P1", "P2"], rowFingerprintCounts: { rA: 1 } }),
    lastRun: { ...makeDataCheck("chk-bi-wrong-target").lastRun!, inputHashes: { "a.csv": hashA }, inputFileKinds: { "a.csv": "tabular" } },
  });
  const chkBiRightTarget = makeDataCheck("chk-bi-right-target", {
    role: "break-it",
    targetCheckId: "chk-pri-a",
    declaredInputs: ["a.csv"],
    dataUnit: makeDataUnit({ inputHashes: [hashA], unitIds: ["P1", "P2"], rowFingerprintCounts: { rA: 1 } }),
    lastRun: { ...makeDataCheck("chk-bi-right-target").lastRun!, inputHashes: { "a.csv": hashA }, inputFileKinds: { "a.csv": "tabular" } },
  });

  const clmWrongBi: Claim = {
    id: "clm-wrong-bi",
    text: "Claim with break-it targeting another finding's check.",
    evidence: [
      { checkId: "chk-pri-a", role: "primary" },
      { checkId: "chk-rep-b", role: "replication" },
      { checkId: "chk-bi-wrong-target", role: "break-it" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-29T00:00:00Z",
    updatedAt: "2026-12-29T00:00:00Z",
  };
  const clmRightBi: Claim = {
    ...clmWrongBi,
    id: "clm-right-bi",
    evidence: [
      { checkId: "chk-pri-a", role: "primary" },
      { checkId: "chk-rep-b", role: "replication" },
      { checkId: "chk-bi-right-target", role: "break-it" },
    ],
  };
  const projMf2: DraftProject = {
    ...makeProject([clmWrongBi, clmRightBi], [chkPriA, chkRepB, chkOtherPrimary, chkBiWrongTarget, chkBiRightTarget]),
    requireBreakItForReplication: true,
    sourceSamplingRecords: samplingRecs,
  };
  const evalMf2 = evaluateProject(projMf2);
  const evWrong = evalMf2.claims.find((c) => c.claim.id === "clm-wrong-bi")!;
  const evRight = evalMf2.claims.find((c) => c.claim.id === "clm-right-bi")!;
  assert.equal(evWrong.predicates.R, false);
  assert.equal(evWrong.primaryStatus, "observed");
  assert.ok(evWrong.staleReasons.some((r) => r.includes("Audited primary check is not active on this finding")));
  assert.equal(evRight.predicates.R, true);
  assert.equal(evRight.primaryStatus, "replicated");

  // MF #7a: A duplicate-rows check MUST NEVER supersede a failed label-permutation check even if
  // supersedesMeta.kind claims "label-permutation"!
  const chkFailedLp = makeDataCheck("chk-bi-lp-fail", {
    role: "break-it",
    verdict: "failed",
    builtInBreakItKind: "label-permutation",
    result: undefined,
    lastRun: { ...makeDataCheck("chk-bi-lp-fail").lastRun!, exitCode: 1, resultHash: "" },
  });
  const chkSpoofDup = makeDataCheck("chk-bi-dup-spoof", {
    role: "break-it",
    verdict: "supports",
    builtInBreakItKind: "duplicate-rows",
    result: { verdict: "supports", summary: "ok", metrics: {}, details: { break_it_kind: "duplicate-rows" } },
    supersedesCheckId: "chk-bi-lp-fail",
    supersedesMeta: { claimId: "clm-spoof", role: "break-it", kind: "label-permutation" },
  });
  const clmSpoof: Claim = {
    id: "clm-spoof",
    text: "Duplicate-rows cannot mask failed label-permutation.",
    evidence: [
      { checkId: "chk-pri-a", role: "primary" },
      { checkId: "chk-bi-lp-fail", role: "break-it" },
      { checkId: "chk-bi-dup-spoof", role: "break-it" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-29T00:00:00Z",
    updatedAt: "2026-12-29T00:00:00Z",
  };
  const evalSpoof = evaluateProject(makeProject([clmSpoof], [chkPriA, chkFailedLp, chkSpoofDup]));
  assert.equal(evalSpoof.claims[0]?.supersededCheckIds, undefined);
  assert.equal(evalSpoof.claims[0]?.predicates.R, false);

  // SF Stale replacement: Replacement B previously succeeded (exitCode 0, valid result) and superseded failed A.
  // When B later becomes stale (e.g. source edited on disk), A stays superseded so B (stale) is the active check
  // needing rerun rather than resurrecting old failed A! Still NEVER let failed C hide failed B.
  const chkOldFailA = makeDataCheck("chk-old-fail-a", {
    verdict: "failed",
    result: undefined,
    lastRun: { ...makeDataCheck("chk-old-fail-a").lastRun!, exitCode: 1, resultHash: "" },
  });
  const chkStaleReplacementB = makeDataCheck("chk-rep-b-now-stale", {
    verdict: "supports", // previously succeeded (exitCode 0 + result); becomes stale via onDiskHashes!
    supersedesCheckId: "chk-old-fail-a",
    supersedesMeta: { claimId: "clm-stale-rep", role: "primary", kind: "data" },
  });
  const clmStaleRep: Claim = {
    id: "clm-stale-rep",
    text: "Previously-succeeded replacement B keeps failed A superseded when B becomes stale.",
    evidence: [
      { checkId: "chk-old-fail-a", role: "primary" },
      { checkId: "chk-rep-b-now-stale", role: "primary" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-29T00:00:00Z",
    updatedAt: "2026-12-29T00:00:00Z",
  };
  const evalStaleRep = evaluateProject(makeProject([clmStaleRep], [chkOldFailA, chkStaleReplacementB]), {
    "chk-old-fail-a": { scriptHash: chkOldFailA.lastRun!.scriptHash, paramsHash: chkOldFailA.lastRun!.paramsHash, sourceHashes: chkOldFailA.lastRun!.inputHashes },
    "chk-rep-b-now-stale": { scriptHash: "edited-script-hash", paramsHash: chkStaleReplacementB.lastRun!.paramsHash, resultHash: chkStaleReplacementB.lastRun!.resultHash, sourceHashes: chkStaleReplacementB.lastRun!.inputHashes },
  });
  assert.deepEqual(evalStaleRep.claims[0]?.supersededCheckIds, ["chk-old-fail-a"]);
  assert.equal(evalStaleRep.claims[0]?.primaryStatus, "stale");

  // MF #10: hasMissingUnitIds checks known ID overlap FIRST (-> "overlapping"), and if no overlap, returns "unknown"!
  const relMissingOverlap = classifyDataRelation(
    makeDataUnit({ inputHashes: [hashA], unitColumn: "pid", unitColumnByInput: { "a.csv": "pid" }, unitIds: ["P1", "P2"], hasMissingUnitIds: true, rowFingerprintCounts: { r1: 1 } }),
    makeDataUnit({ inputHashes: [hashB], unitColumn: "pid", unitColumnByInput: { "b.csv": "pid" }, unitIds: ["P2", "P3"], rowFingerprintCounts: { r2: 1 } }),
    { kind: "data", declaredInputs: ["a.csv"], runInputHashes: { "a.csv": hashA } },
    { kind: "data", declaredInputs: ["b.csv"], runInputHashes: { "b.csv": hashB } },
    { sourceSamplingRecords: samplingRecs },
  );
  assert.equal(relMissingOverlap.relation, "overlapping");

  const relMissingDisjoint = classifyDataRelation(
    makeDataUnit({ inputHashes: [hashA], unitColumn: "pid", unitColumnByInput: { "a.csv": "pid" }, unitIds: ["P1", "P2"], hasMissingUnitIds: true, rowFingerprintCounts: { r1: 1 } }),
    makeDataUnit({ inputHashes: [hashB], unitColumn: "pid", unitColumnByInput: { "b.csv": "pid" }, unitIds: ["P3", "P4"], rowFingerprintCounts: { r2: 1 } }),
    { kind: "data", declaredInputs: ["a.csv"], runInputHashes: { "a.csv": hashA } },
    { kind: "data", declaredInputs: ["b.csv"], runInputHashes: { "b.csv": hashB } },
    { sourceSamplingRecords: samplingRecs },
  );
  assert.equal(relMissingDisjoint.relation, "unknown");
  assert.match(relMissingDisjoint.reason, /blank value in the confirmed sample ID column/i);
});

test("Duo R5 Core Engine & Encoding regressions (MF #1e orphaned control/break-it, MF #5 late Windows-1252 past 64 KiB, SF untargeted break-it relevance)", async () => {
  const now = "2026-12-29T12:00:00Z";

  // 1. MF #1e: Two findings shared chk-pri; Finding 1 removed chk-pri while leaving an orphaned
  //    scientist-authorized refuting/fragile control and fragile/contradicting break-it targeting chk-pri.
  //    Finding 1 MUST NOT become Rejected (D=false) or Fragile (F=false), and MUST be stale (T=true, R=false)!
  const chkSharedPri = makeDataCheck("chk-shared-pri", { verdict: "supports" });
  const chkOrphanCtrlRefute = makeDataCheck("chk-orphan-ctrl-refute", {
    role: "control",
    verdict: "contradicts",
    refutesClaimOnFailure: true,
    authoredBy: { actor: "scientist" },
    targetCheckId: "chk-shared-pri",
  });
  const chkOrphanCtrlFrag = makeDataCheck("chk-orphan-ctrl-frag", {
    role: "control",
    verdict: "fragile",
    targetCheckId: "chk-shared-pri",
  });
  const chkOrphanBiFrag = makeDataCheck("chk-orphan-bi-frag", {
    role: "break-it",
    verdict: "fragile",
    targetCheckId: "chk-shared-pri",
  });
  const chkOrphanBiRefute = makeDataCheck("chk-orphan-bi-refute", {
    role: "break-it",
    verdict: "contradicts",
    refutesClaimOnFailure: true,
    authoredBy: { actor: "scientist" },
    targetCheckId: "chk-shared-pri",
  });
  const chkOtherPri = makeDataCheck("chk-other-pri", { verdict: "supports" });

  const clmFinding1: Claim = {
    id: "clm-finding-1",
    text: "Finding 1 after removing shared primary.",
    evidence: [
      { checkId: "chk-other-pri", role: "primary" },
      { checkId: "chk-orphan-ctrl-refute", role: "control" },
      { checkId: "chk-orphan-ctrl-frag", role: "control" },
      { checkId: "chk-orphan-bi-frag", role: "break-it" },
      { checkId: "chk-orphan-bi-refute", role: "break-it" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: now,
    updatedAt: now,
  };
  const clmFinding2: Claim = {
    id: "clm-finding-2",
    text: "Finding 2 still linking shared primary.",
    evidence: [
      { checkId: "chk-shared-pri", role: "primary" },
      { checkId: "chk-orphan-ctrl-refute", role: "control" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: now,
    updatedAt: now,
  };
  const eval1e = evaluateProject(
    makeProject(
      [clmFinding1, clmFinding2],
      [chkSharedPri, chkOtherPri, chkOrphanCtrlRefute, chkOrphanCtrlFrag, chkOrphanBiFrag, chkOrphanBiRefute],
    ),
  );
  const ev1 = eval1e.claims.find((c) => c.claim.id === "clm-finding-1")!;
  assert.equal(ev1.predicates.D, false, "Orphaned control/break-it must NEVER confer D=true (Rejected)");
  assert.equal(ev1.predicates.F, false, "Orphaned control/break-it must NEVER confer F=true (Fragile)");
  assert.equal(ev1.predicates.T, true, "Orphaned control must mark finding stale (T=true)");
  assert.equal(ev1.predicates.R, false, "Orphaned break-it must set R=false");
  assert.equal(ev1.primaryStatus, "stale");
  const ev2 = eval1e.claims.find((c) => c.claim.id === "clm-finding-2")!;
  assert.equal(ev2.predicates.D, true, "Active control on Finding 2 still refutes Finding 2");
  assert.equal(ev2.primaryStatus, "contradicted");

  // 2. SF Un-targeted break-it relevance: untargeted break-it only confers R when declaredInputs overlap
  //    at least one active supporting measured primary/replication check on that claim.
  const hashA = sha256Text("sf-bi-a");
  const hashB = sha256Text("sf-bi-b");
  const hashUnrel = sha256Text("sf-bi-unrel");
  const chkSupA = makeDataCheck("chk-sup-a", {
    declaredInputs: ["a.csv"],
    dataUnit: makeDataUnit({ inputHashes: [hashA], unitKind: "global", unitColumn: "pid", unitColumnByInput: { "a.csv": "pid" }, unitIds: ["A1", "A2"], rowFingerprintCounts: { r1: 1 } }),
    lastRun: { ...makeDataCheck("chk-sup-a").lastRun!, inputHashes: { "a.csv": hashA } },
  });
  const chkSupB = makeDataCheck("chk-sup-b", {
    role: "replication",
    declaredInputs: ["b.csv"],
    dataUnit: makeDataUnit({ inputHashes: [hashB], unitKind: "global", unitColumn: "pid", unitColumnByInput: { "b.csv": "pid" }, unitIds: ["B1", "B2"], rowFingerprintCounts: { r2: 1 } }),
    lastRun: { ...makeDataCheck("chk-sup-b").lastRun!, inputHashes: { "b.csv": hashB } },
  });
  const chkBiUnrelated = makeDataCheck("chk-bi-unrel", {
    role: "break-it",
    declaredInputs: ["unrelated.csv"],
    dataUnit: makeDataUnit({ inputHashes: [hashUnrel], unitKind: "global", unitColumn: "pid", unitIds: ["Z1"], rowFingerprintCounts: { rz: 1 } }),
    lastRun: { ...makeDataCheck("chk-bi-unrel").lastRun!, inputHashes: { "unrelated.csv": hashUnrel } },
  });
  const chkBiMatchingInput = makeDataCheck("chk-bi-match", {
    role: "break-it",
    declaredInputs: ["a.csv"],
    dataUnit: makeDataUnit({ inputHashes: [hashA], unitKind: "global", unitColumn: "pid", unitIds: ["A1", "A2"], rowFingerprintCounts: { r1: 1 } }),
    lastRun: { ...makeDataCheck("chk-bi-match").lastRun!, inputHashes: { "a.csv": hashA } },
  });
  const sfSampling: Record<string, SourceSamplingRecord> = {
    "a.csv": { sourceFile: "a.csv", sourceHash: hashA, sampledPopulation: "A", sampleIdSystem: "pid", sampleIdColumn: "pid", cohortId: "ca", confirmedBy: "scientist", confirmedAt: now },
    "b.csv": { sourceFile: "b.csv", sourceHash: hashB, sampledPopulation: "B", sampleIdSystem: "pid", sampleIdColumn: "pid", cohortId: "cb", confirmedBy: "scientist", confirmedAt: now },
  };
  // Put break-it BEFORE primary in claim.evidence to also verify order-independence!
  const clmUnrelBi: Claim = {
    id: "clm-unrel-bi",
    text: "Untargeted break-it on unrelated file cannot confer R.",
    evidence: [
      { checkId: "chk-bi-unrel", role: "break-it" },
      { checkId: "chk-sup-a", role: "primary" },
      { checkId: "chk-sup-b", role: "replication" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: now,
    updatedAt: now,
  };
  const clmMatchBi: Claim = {
    ...clmUnrelBi,
    id: "clm-match-bi",
    evidence: [
      { checkId: "chk-bi-match", role: "break-it" },
      { checkId: "chk-sup-a", role: "primary" },
      { checkId: "chk-sup-b", role: "replication" },
    ],
  };
  const evalSfBi = evaluateProject(
    makeProject([clmUnrelBi, clmMatchBi], [chkSupA, chkSupB, chkBiUnrelated, chkBiMatchingInput], {
      sourceSamplingRecords: sfSampling,
    }),
  );
  assert.equal(evalSfBi.claims.find((c) => c.claim.id === "clm-unrel-bi")?.predicates.R, false);
  assert.equal(evalSfBi.claims.find((c) => c.claim.id === "clm-unrel-bi")?.primaryStatus, "observed");
  assert.equal(evalSfBi.claims.find((c) => c.claim.id === "clm-match-bi")?.predicates.R, true);
  assert.equal(evalSfBi.claims.find((c) => c.claim.id === "clm-match-bi")?.primaryStatus, "replicated");

  // 3. MF #5 & R6 SF: Late Windows-1252 byte past 256 KiB chunk boundary MUST NOT silently substitute U+FFFD,
  //    drop/double-count chunk 1 rows, or hide overlap!
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-r5-mf5-"));
  try {
    const csv1Path = path.join(root, "late-win1252.csv");
    const csv2Path = path.join(root, "utf8.csv");
    const headerBuf = Buffer.from("pid,arm,val\n", "ascii");
    const paddingRows: Buffer[] = [headerBuf];
    let totalBytes = headerBuf.length;
    let idx = 0;
    while (totalBytes <= 270 * 1024) {
      const line = Buffer.from(`ASCII_ROW_${String(idx).padStart(5, "0")},ctrl,${(idx % 10) + 1.5}\n`, "ascii");
      paddingRows.push(line);
      totalBytes += line.length;
      idx += 1;
    }
    // Append Windows-1252 `Pµ12` (0xB5) AFTER 270 KiB (past first 256 KiB stream chunk)!
    paddingRows.push(Buffer.concat([Buffer.from("P", "ascii"), Buffer.from([0xb5]), Buffer.from("12,drug,9.5\n", "ascii")]));
    await writeFile(csv1Path, Buffer.concat(paddingRows));
    // CSV 2 has UTF-8 `Pµ12` (0xC2 0xB5) with different measurements so row fingerprints do NOT match.
    await writeFile(csv2Path, "pid,arm,val\nP\u00B512,drug,42.75\nOTHER_1,ctrl,11.25\n", "utf8");

    const [unit1, unit2, h1, h2] = await Promise.all([
      extractCsvDataUnit(csv1Path, { sampleIdColumn: "pid", sourceFile: "late-win1252.csv", unitKind: "global", cohortIds: ["c1"] }),
      extractCsvDataUnit(csv2Path, { sampleIdColumn: "pid", sourceFile: "utf8.csv", unitKind: "global", cohortIds: ["c2"] }),
      sha256File(csv1Path),
      sha256File(csv2Path),
    ]);
    assert.equal(unit1.unitIds.length, idx + 1, "Retry after 256 KiB chunk boundary must not double-count or drop chunk 1 rows");
    assert.ok(unit1.unitIds.includes("P\u00B512"), `Expected Pµ12 decoded cleanly past 256 KiB, got tail=${JSON.stringify(unit1.unitIds.slice(-3))}`);
    assert.ok(unit2.unitIds.includes("P\u00B512"));
    const rel = classifyDataRelation(
      unit1,
      unit2,
      { kind: "data", declaredInputs: ["late-win1252.csv"], runInputHashes: { "late-win1252.csv": h1 } },
      { kind: "data", declaredInputs: ["utf8.csv"], runInputHashes: { "utf8.csv": h2 } },
      {
        sourceSamplingRecords: {
          "late-win1252.csv": { sourceFile: "late-win1252.csv", sourceHash: h1, sampledPopulation: "Cohort 1", sampleIdSystem: "participant_id", sampleIdColumn: "pid", cohortId: "c1", confirmedBy: "scientist", confirmedAt: now },
          "utf8.csv": { sourceFile: "utf8.csv", sourceHash: h2, sampledPopulation: "Cohort 2", sampleIdSystem: "participant_id", sampleIdColumn: "pid", cohortId: "c2", confirmedBy: "scientist", confirmedAt: now },
        },
      },
    );
    assert.equal(rel.relation, "overlapping", "Late Windows-1252 Pµ12 must overlap UTF-8 Pµ12 and withhold Replicated");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Duo R6 Must-Fix #2 & Decision 1: untargeted break-it requires shared verified measured data file (path + SHA-256) and explains excluded stress test", () => {
  const now = "2026-12-29T14:00:00Z";
  const hashA = sha256Text("r6-mf2-a");
  const hashAStale = sha256Text("r6-mf2-a-different-version");
  const hashB = sha256Text("r6-mf2-b");
  const hashPdf = sha256Text("r6-mf2-protocol-pdf");
  const hashUnrel = sha256Text("r6-mf2-unrelated");

  const chkA = makeDataCheck("chk-r6-a", {
    declaredInputs: ["a.csv", "protocol.pdf"],
    dataUnit: makeDataUnit({
      inputHashes: [hashA, hashPdf],
      unitKind: "global",
      unitColumn: "pid",
      unitColumnByInput: { "a.csv": "pid" },
      unitIds: ["A1", "A2"],
      rowFingerprintCounts: { rA1: 1, rA2: 1 },
    }),
    lastRun: {
      ...makeDataCheck("chk-r6-a").lastRun!,
      inputHashes: { "a.csv": hashA, "protocol.pdf": hashPdf },
      inputFileKinds: { "a.csv": "tabular", "protocol.pdf": "pdf" },
    },
  });
  const chkB = makeDataCheck("chk-r6-b", {
    role: "replication",
    declaredInputs: ["b.csv"],
    dataUnit: makeDataUnit({
      inputHashes: [hashB],
      unitKind: "global",
      unitColumn: "pid",
      unitColumnByInput: { "b.csv": "pid" },
      unitIds: ["B1", "B2"],
      rowFingerprintCounts: { rB1: 1, rB2: 1 },
    }),
    lastRun: {
      ...makeDataCheck("chk-r6-b").lastRun!,
      inputHashes: { "b.csv": hashB },
      inputFileKinds: { "b.csv": "tabular" },
    },
  });
  // (a) Untargeted break-it shares ONLY protocol.pdf with chkA (its measured data is unrelated.csv).
  const chkBiSharedPdfOnly = makeDataCheck("chk-r6-bi-pdf-only", {
    role: "break-it",
    declaredInputs: ["unrelated.csv", "protocol.pdf"],
    dataUnit: makeDataUnit({
      inputHashes: [hashUnrel, hashPdf],
      unitKind: "global",
      unitColumn: "pid",
      unitIds: ["Z1", "Z2"],
      rowFingerprintCounts: { rZ1: 1 },
    }),
    lastRun: {
      ...makeDataCheck("chk-r6-bi-pdf-only").lastRun!,
      inputHashes: { "unrelated.csv": hashUnrel, "protocol.pdf": hashPdf },
      inputFileKinds: { "unrelated.csv": "tabular", "protocol.pdf": "pdf" },
    },
  });
  // (b) Untargeted break-it shares verified measured file a.csv with matching SHA-256 hash.
  const chkBiSharedMeasured = makeDataCheck("chk-r6-bi-a-match", {
    role: "break-it",
    declaredInputs: ["a.csv"],
    dataUnit: makeDataUnit({
      inputHashes: [hashA],
      unitKind: "global",
      unitColumn: "pid",
      unitIds: ["A1", "A2"],
      rowFingerprintCounts: { rA1: 1, rA2: 1 },
    }),
    lastRun: {
      ...makeDataCheck("chk-r6-bi-a-match").lastRun!,
      inputHashes: { "a.csv": hashA },
      inputFileKinds: { "a.csv": "tabular" },
    },
  });
  // (c) Untargeted break-it has same path a.csv but a DIFFERENT SHA-256 fingerprint -> MUST NOT confer R!
  const chkBiHashMismatch = makeDataCheck("chk-r6-bi-hash-mismatch", {
    role: "break-it",
    declaredInputs: ["a.csv"],
    dataUnit: makeDataUnit({
      inputHashes: [hashAStale],
      unitKind: "global",
      unitColumn: "pid",
      unitIds: ["A1", "A2"],
      rowFingerprintCounts: { rA1: 1 },
    }),
    lastRun: {
      ...makeDataCheck("chk-r6-bi-hash-mismatch").lastRun!,
      inputHashes: { "a.csv": hashAStale },
      inputFileKinds: { "a.csv": "tabular" },
    },
  });

  const sampling: Record<string, SourceSamplingRecord> = {
    "a.csv": { sourceFile: "a.csv", sourceHash: hashA, sampledPopulation: "Cohort A", sampleIdSystem: "pid", sampleIdColumn: "pid", cohortId: "coh-a", confirmedBy: "scientist", confirmedAt: now },
    "b.csv": { sourceFile: "b.csv", sourceHash: hashB, sampledPopulation: "Cohort B", sampleIdSystem: "pid", sampleIdColumn: "pid", cohortId: "coh-b", confirmedBy: "scientist", confirmedAt: now },
  };

  const clmSharedPdf: Claim = {
    id: "clm-r6-shared-pdf",
    text: "Sharing only protocol.pdf must not award Replicated.",
    evidence: [
      { checkId: "chk-r6-a", role: "primary" },
      { checkId: "chk-r6-b", role: "replication" },
      { checkId: "chk-r6-bi-pdf-only", role: "break-it" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: now,
    updatedAt: now,
  };
  const clmSharedMeasured: Claim = {
    ...clmSharedPdf,
    id: "clm-r6-shared-measured",
    text: "Sharing verified measured a.csv earns Replicated.",
    evidence: [
      { checkId: "chk-r6-a", role: "primary" },
      { checkId: "chk-r6-b", role: "replication" },
      { checkId: "chk-r6-bi-a-match", role: "break-it" },
    ],
  };
  const clmHashMismatch: Claim = {
    ...clmSharedPdf,
    id: "clm-r6-hash-mismatch",
    text: "Same filename with mismatched SHA-256 must not award Replicated.",
    evidence: [
      { checkId: "chk-r6-a", role: "primary" },
      { checkId: "chk-r6-b", role: "replication" },
      { checkId: "chk-r6-bi-hash-mismatch", role: "break-it" },
    ],
  };

  const proj = makeProject(
    [clmSharedPdf, clmSharedMeasured, clmHashMismatch],
    [chkA, chkB, chkBiSharedPdfOnly, chkBiSharedMeasured, chkBiHashMismatch],
    { sourceSamplingRecords: sampling },
  );
  const evaluated = evaluateProject(proj);

  const evPdfOnly = evaluated.claims.find((c) => c.claim.id === "clm-r6-shared-pdf")!;
  assert.equal(evPdfOnly.measuredDataK, 2);
  assert.equal(evPdfOnly.predicates.R, false, "Sharing only protocol.pdf must NOT satisfy R");
  assert.equal(evPdfOnly.primaryStatus, "observed", "Shared-PDF-only untargeted break-it must stay Supported");
  assert.equal(classifyLiveClaimBucket(evPdfOnly, proj, evaluated.checkFreshness), "supported");

  // Decision 1: draft-renderer explains WHY the stress test did not count, naming unrelated.csv and how to run a qualifying test!
  const whyPdfOnly = formatClaimWhySentence(evPdfOnly, proj.checks, evaluated.checkFreshness);
  assert.match(whyPdfOnly, /unrelated\.csv/, `Expected why sentence to name unrelated.csv, got: ${whyPdfOnly}`);
  assert.match(whyPdfOnly, /a\.csv/, `Expected why sentence to list supporting measurement files, got: ${whyPdfOnly}`);
  assert.match(whyPdfOnly, /Run a stress test/i, `Expected why sentence to explain how to run a qualifying test, got: ${whyPdfOnly}`);
  assert.equal(whyPdfOnly.includes("not yet stress-tested"), false);

  const evMeasured = evaluated.claims.find((c) => c.claim.id === "clm-r6-shared-measured")!;
  assert.equal(evMeasured.measuredDataK, 2);
  assert.equal(evMeasured.predicates.R, true, "Matching verified measured a.csv path+hash must satisfy R");
  assert.equal(evMeasured.primaryStatus, "replicated");

  const evHashMismatch = evaluated.claims.find((c) => c.claim.id === "clm-r6-hash-mismatch")!;
  assert.equal(evHashMismatch.predicates.R, false, "Mismatched SHA-256 on same filename must NOT satisfy R");
  assert.equal(evHashMismatch.primaryStatus, "observed");
  const whyHashMismatch = formatClaimWhySentence(evHashMismatch, proj.checks, evaluated.checkFreshness);
  assert.match(whyHashMismatch, /verified file hash/i);
});

test("Duo R7 Invariants: MF #3 300k-char multiline TSV (.tsv and .tsv.gz) keeps Supported (not Replicated), and SF #1 targeted break-it on inconclusive third check never confers Replicated", async () => {
  const now = "2026-12-29T14:30:00Z";
  const workDir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-r7-inv-"));
  try {
    // 1. MF #3 end-to-end evaluator invariant for BOTH plain .tsv and gzipped .tsv.gz:
    await mkdir(path.join(workDir, "sources"), { recursive: true });
    const hugeNote = `${"x".repeat(300_000)}\nA7\tctrl\t3\ttext`;
    const tsvA = [
      "sample_id\tarm\tvalue\tnote",
      `A1\tdrug\t9\t"${hugeNote}"`,
      "A2\tdrug\t10\tok",
      "A3\tdrug\t11\tok",
      "A4\tctrl\t0\tok",
      "A5\tctrl\t1\tok",
      "A6\tctrl\t2\tok",
      "",
    ].join("\n");
    const csvB = [
      "sample_id,arm,value",
      "B1,drug,9",
      "B2,drug,10",
      "B3,drug,11",
      "B4,ctrl,0",
      "B5,ctrl,1",
      "B6,ctrl,2",
      "",
    ].join("\n");
    const tsvAPath = path.join(workDir, "sources", "a.tsv");
    const tsvAGzPath = path.join(workDir, "sources", "a.tsv.gz");
    const csvBPath = path.join(workDir, "sources", "b.csv");
    await Promise.all([
      writeFile(tsvAPath, tsvA, "utf8"),
      writeFile(tsvAGzPath, gzipSync(Buffer.from(tsvA, "utf8"))),
      writeFile(csvBPath, csvB, "utf8"),
      writeFile(path.join(workDir, "perm.py"), createLabelPermutationScript(), "utf8"),
    ]);

    const hashB = await sha256File(csvBPath);
    const unitB = await extractCsvDataUnit(csvBPath, {
      sampleIdColumn: "sample_id",
      sourceFile: "b.csv",
      unitKind: "global",
      cohortIds: ["coh-b"],
    });

    for (const [label, fileName, absPath] of [
      ["plain", "a.tsv", tsvAPath],
      ["gzip", "a.tsv.gz", tsvAGzPath],
    ] as const) {
      const [profileA, unitA, hashA] = await Promise.all([
        profileCsvFile(absPath, fileName),
        extractCsvDataUnit(absPath, {
          sampleIdColumn: "sample_id",
          sourceFile: fileName,
          unitKind: "global",
          cohortIds: ["coh-a"],
        }),
        sha256File(absPath),
      ]);
      assert.equal(profileA.rowCount, 6, `${label}: profileCsvFile must see 6 rows`);
      assert.deepEqual(unitA.unitIds, ["A1", "A2", "A3", "A4", "A5", "A6"], `${label}: unitIds must be A1..A6`);

      const paramsPath = path.join(workDir, `params-${label}.json`);
      const outDir = path.join(workDir, `out-${label}`);
      await mkdir(outDir, { recursive: true });
      await writeFile(
        paramsPath,
        JSON.stringify(
          buildLabelPermutationParams({
            input_csv: `sources/${fileName}`,
            condition_column: "arm",
            value_column: "value",
            group_a: "drug",
            group_b: "ctrl",
            claim_assertion: "effect",
            seed: 42,
          }),
        ),
        "utf8",
      );
      const proc = spawnSync("python3", ["perm.py", "--params", paramsPath, "--out", outDir], {
        cwd: workDir,
        encoding: "utf8",
        timeout: 20_000,
      });
      assert.equal(proc.status, 0, `${label}: python label-permutation failed:\n${proc.stderr}`);
      const biResult = JSON.parse(await readFile(path.join(outDir, "result.json"), "utf8")) as {
        verdict: "supports" | "contradicts" | "fragile" | "inconclusive" | "failed";
        summary: string;
        metrics: Record<string, number | string>;
        details?: Record<string, unknown>;
      };
      assert.equal(biResult.verdict, "inconclusive", `${label}: 6-sample permutation must be inconclusive`);
      assert.equal(Number(biResult.metrics.n_a) + Number(biResult.metrics.n_b), 6);

      const chkA = makeDataCheck(`chk-mf3-a-${label}`, {
        role: "primary",
        verdict: "supports",
        declaredInputs: [fileName],
        dataUnit: unitA,
        lastRun: {
          ...makeDataCheck(`chk-mf3-a-${label}`).lastRun!,
          inputHashes: { [fileName]: hashA },
          inputFileKinds: { [fileName]: "tabular" },
        },
      });
      const chkB = makeDataCheck(`chk-mf3-b-${label}`, {
        role: "replication",
        verdict: "supports",
        declaredInputs: ["b.csv"],
        dataUnit: unitB,
        lastRun: {
          ...makeDataCheck(`chk-mf3-b-${label}`).lastRun!,
          inputHashes: { "b.csv": hashB },
          inputFileKinds: { "b.csv": "tabular" },
        },
      });
      const chkBi = makeDataCheck(`chk-mf3-bi-${label}`, {
        role: "break-it",
        verdict: biResult.verdict,
        summary: biResult.summary,
        targetCheckId: chkA.id,
        builtInBreakItKind: "label-permutation",
        declaredInputs: [fileName],
        dataUnit: unitA,
        result: biResult,
        lastRun: {
          ...makeDataCheck(`chk-mf3-bi-${label}`).lastRun!,
          inputHashes: { [fileName]: hashA },
          inputFileKinds: { [fileName]: "tabular" },
        },
      });
      const claim: Claim = {
        id: `clm-mf3-${label}`,
        text: "Drug elevates value across independent cohorts.",
        evidence: [
          { checkId: chkA.id, role: "primary" },
          { checkId: chkB.id, role: "replication" },
          { checkId: chkBi.id, role: "break-it" },
        ],
        authoredBy: { actor: "scientist" },
        createdAt: now,
        updatedAt: now,
      };
      const proj = makeProject([claim], [chkA, chkB, chkBi], {
        requireBreakItForReplication: true,
        sourceSamplingRecords: {
          [fileName]: {
            sourceFile: fileName,
            sourceHash: hashA,
            sampledPopulation: "Cohort A",
            sampleIdSystem: "sample_id",
            sampleIdColumn: "sample_id",
            cohortId: "coh-a",
            confirmedBy: "scientist",
            confirmedAt: now,
          },
          "b.csv": {
            sourceFile: "b.csv",
            sourceHash: hashB,
            sampledPopulation: "Cohort B",
            sampleIdSystem: "sample_id",
            sampleIdColumn: "sample_id",
            cohortId: "coh-b",
            confirmedBy: "scientist",
            confirmedAt: now,
          },
        },
      });
      const ev = evaluateProject(proj).claims[0]!;
      assert.equal(ev.measuredDataK, 2, `${label}: two independent cohorts -> K=2`);
      assert.equal(ev.predicates.R, false, `${label}: inconclusive stress test must NOT satisfy R`);
      assert.equal(ev.primaryStatus, "observed", `${label}: finding MUST stay Supported (observed), NOT Replicated`);
    }

    // 2. SF #1: Targeted break-it pointing to an active-but-inconclusive third primary check MUST NOT confer Replicated
    //    (even when it shares a measured data file with an active supporting check!).
    const hash1 = "1".repeat(64);
    const hash2 = "2".repeat(64);
    const hash3 = "3".repeat(64);
    const chkSupA = makeDataCheck("chk-sf1-a", {
      role: "primary",
      verdict: "supports",
      declaredInputs: ["a.csv"],
      dataUnit: makeDataUnit({ inputHashes: [hash1], unitKind: "global", unitColumn: "pid", unitColumnByInput: { "a.csv": "pid" }, unitIds: ["P1", "P2"], rowFingerprintCounts: { ra: 1 } }),
      lastRun: { ...makeDataCheck("chk-sf1-a").lastRun!, inputHashes: { "a.csv": hash1 }, inputFileKinds: { "a.csv": "tabular" } },
    });
    const chkSupB = makeDataCheck("chk-sf1-b", {
      role: "replication",
      verdict: "supports",
      declaredInputs: ["b.csv"],
      dataUnit: makeDataUnit({ inputHashes: [hash2], unitKind: "global", unitColumn: "pid", unitColumnByInput: { "b.csv": "pid" }, unitIds: ["P3", "P4"], rowFingerprintCounts: { rb: 1 } }),
      lastRun: { ...makeDataCheck("chk-sf1-b").lastRun!, inputHashes: { "b.csv": hash2 }, inputFileKinds: { "b.csv": "tabular" } },
    });
    const chkInconclusiveC = makeDataCheck("chk-sf1-c-inc", {
      role: "primary",
      verdict: "inconclusive",
      result: { verdict: "inconclusive", summary: "Underpowered", metrics: { p_value: 0.42 } },
      declaredInputs: ["c.csv"],
      dataUnit: makeDataUnit({ inputHashes: [hash3], unitKind: "global", unitColumn: "pid", unitColumnByInput: { "c.csv": "pid" }, unitIds: ["P5", "P6"], rowFingerprintCounts: { rc: 1 } }),
      lastRun: { ...makeDataCheck("chk-sf1-c-inc").lastRun!, inputHashes: { "c.csv": hash3 }, inputFileKinds: { "c.csv": "tabular" } },
    });
    const chkBiTargetInc = makeDataCheck("chk-sf1-bi-inc", {
      role: "break-it",
      verdict: "supports",
      targetCheckId: "chk-sf1-c-inc",
      declaredInputs: ["a.csv"],
      dataUnit: makeDataUnit({ inputHashes: [hash1], unitKind: "global", unitColumn: "pid", unitIds: ["P1", "P2"], rowFingerprintCounts: { ra: 1 } }),
      lastRun: { ...makeDataCheck("chk-sf1-bi-inc").lastRun!, inputHashes: { "a.csv": hash1 }, inputFileKinds: { "a.csv": "tabular" } },
    });
    const chkBiTargetSup = makeDataCheck("chk-sf1-bi-sup", {
      role: "break-it",
      verdict: "supports",
      targetCheckId: "chk-sf1-a",
      declaredInputs: ["a.csv"],
      dataUnit: makeDataUnit({ inputHashes: [hash1], unitKind: "global", unitColumn: "pid", unitIds: ["P1", "P2"], rowFingerprintCounts: { ra: 1 } }),
      lastRun: { ...makeDataCheck("chk-sf1-bi-sup").lastRun!, inputHashes: { "a.csv": hash1 }, inputFileKinds: { "a.csv": "tabular" } },
    });
    const samplingSf1: Record<string, SourceSamplingRecord> = {
      "a.csv": { sourceFile: "a.csv", sourceHash: hash1, sampledPopulation: "Cohort A", sampleIdSystem: "pid", sampleIdColumn: "pid", cohortId: "coh-1", confirmedBy: "scientist", confirmedAt: now },
      "b.csv": { sourceFile: "b.csv", sourceHash: hash2, sampledPopulation: "Cohort B", sampleIdSystem: "pid", sampleIdColumn: "pid", cohortId: "coh-2", confirmedBy: "scientist", confirmedAt: now },
      "c.csv": { sourceFile: "c.csv", sourceHash: hash3, sampledPopulation: "Cohort C", sampleIdSystem: "pid", sampleIdColumn: "pid", cohortId: "coh-3", confirmedBy: "scientist", confirmedAt: now },
    };
    const clmTargetInc: Claim = {
      id: "clm-sf1-inc",
      text: "Targeted stress test on inconclusive third check must not award Replicated.",
      evidence: [
        { checkId: "chk-sf1-a", role: "primary" },
        { checkId: "chk-sf1-b", role: "replication" },
        { checkId: "chk-sf1-c-inc", role: "primary" },
        { checkId: "chk-sf1-bi-inc", role: "break-it" },
      ],
      authoredBy: { actor: "scientist" },
      createdAt: now,
      updatedAt: now,
    };
    const clmTargetSup: Claim = {
      ...clmTargetInc,
      id: "clm-sf1-sup",
      evidence: [
        { checkId: "chk-sf1-a", role: "primary" },
        { checkId: "chk-sf1-b", role: "replication" },
        { checkId: "chk-sf1-c-inc", role: "primary" },
        { checkId: "chk-sf1-bi-sup", role: "break-it" },
      ],
    };
    const evalSf1 = evaluateProject(
      makeProject(
        [clmTargetInc, clmTargetSup],
        [chkSupA, chkSupB, chkInconclusiveC, chkBiTargetInc, chkBiTargetSup],
        { requireBreakItForReplication: true, sourceSamplingRecords: samplingSf1 },
      ),
    );
    const evInc = evalSf1.claims.find((c) => c.claim.id === "clm-sf1-inc")!;
    const evSup = evalSf1.claims.find((c) => c.claim.id === "clm-sf1-sup")!;
    assert.equal(evInc.measuredDataK, 2);
    assert.equal(evInc.predicates.R, false, "Break-it targeting an inconclusive active check must NOT satisfy R");
    assert.equal(evInc.primaryStatus, "observed", "Finding must stay Supported (observed), NOT Replicated");
    assert.equal(evSup.predicates.R, true, "Break-it targeting an active supporting measured check satisfies R");
    assert.equal(evSup.primaryStatus, "replicated");
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("Duo R8 Must-Fix #1: targeted break-it requires verified measured-file overlap (normalized path + SHA-256) with its specific supporting target check", () => {
  const now = "2026-12-30T09:50:00Z";
  const hashA = sha256Text("r8-mf1-a");
  const hashAStale = sha256Text("r8-mf1-a-stale");
  const hashB = sha256Text("r8-mf1-b");
  const hashPdf = sha256Text("r8-mf1-protocol-pdf");
  const hashUnrel = sha256Text("r8-mf1-unrelated");

  const chkA = makeDataCheck("chk-r6-a", {
    role: "primary",
    declaredInputs: ["a.csv", "protocol.pdf"],
    dataUnit: makeDataUnit({
      inputHashes: [hashA, hashPdf],
      unitKind: "global",
      unitColumn: "pid",
      unitColumnByInput: { "a.csv": "pid" },
      unitIds: ["A1", "A2"],
      rowFingerprintCounts: { rA1: 1, rA2: 1 },
    }),
    lastRun: {
      ...makeDataCheck("chk-r6-a").lastRun!,
      inputHashes: { "a.csv": hashA, "protocol.pdf": hashPdf },
      inputFileKinds: { "a.csv": "tabular", "protocol.pdf": "pdf" },
    },
  });
  const chkB = makeDataCheck("chk-r6-b", {
    role: "replication",
    declaredInputs: ["b.csv"],
    dataUnit: makeDataUnit({
      inputHashes: [hashB],
      unitKind: "global",
      unitColumn: "pid",
      unitColumnByInput: { "b.csv": "pid" },
      unitIds: ["B1", "B2"],
      rowFingerprintCounts: { rB1: 1, rB2: 1 },
    }),
    lastRun: {
      ...makeDataCheck("chk-r6-b").lastRun!,
      inputHashes: { "b.csv": hashB },
      inputFileKinds: { "b.csv": "tabular" },
    },
  });

  // (1) Targeted break-it on unrelated.csv + protocol.pdf targeting chk-r6-a -> shares ONLY PDF, NOT a.csv -> MUST stay Supported!
  const chkBiTargetedUnrelated = makeDataCheck("chk-r8-bi-unrel", {
    role: "break-it",
    verdict: "supports",
    targetCheckId: "chk-r6-a",
    declaredInputs: ["unrelated.csv", "protocol.pdf"],
    dataUnit: makeDataUnit({
      inputHashes: [hashUnrel, hashPdf],
      unitKind: "global",
      unitColumn: "pid",
      unitIds: ["Z1", "Z2"],
      rowFingerprintCounts: { rZ1: 1 },
    }),
    lastRun: {
      ...makeDataCheck("chk-r8-bi-unrel").lastRun!,
      inputHashes: { "unrelated.csv": hashUnrel, "protocol.pdf": hashPdf },
      inputFileKinds: { "unrelated.csv": "tabular", "protocol.pdf": "pdf" },
    },
  });

  // (2) Targeted break-it targeting chk-r6-a but run on b.csv (different supporting check's data) -> MUST stay Supported!
  const chkBiTargetedWrongSupportFile = makeDataCheck("chk-r8-bi-other-sup", {
    role: "break-it",
    verdict: "supports",
    targetCheckId: "chk-r6-a",
    declaredInputs: ["b.csv"],
    dataUnit: makeDataUnit({
      inputHashes: [hashB],
      unitKind: "global",
      unitColumn: "pid",
      unitIds: ["B1", "B2"],
      rowFingerprintCounts: { rB1: 1, rB2: 1 },
    }),
    lastRun: {
      ...makeDataCheck("chk-r8-bi-other-sup").lastRun!,
      inputHashes: { "b.csv": hashB },
      inputFileKinds: { "b.csv": "tabular" },
    },
  });

  // (3) Targeted break-it targeting chk-r6-a on same path a.csv with DIFFERENT SHA-256 -> MUST stay Supported!
  const chkBiTargetedHashMismatch = makeDataCheck("chk-r8-bi-hash-diff", {
    role: "break-it",
    verdict: "supports",
    targetCheckId: "chk-r6-a",
    declaredInputs: ["a.csv"],
    dataUnit: makeDataUnit({
      inputHashes: [hashAStale],
      unitKind: "global",
      unitColumn: "pid",
      unitIds: ["A1", "A2"],
      rowFingerprintCounts: { rA1: 1 },
    }),
    lastRun: {
      ...makeDataCheck("chk-r8-bi-hash-diff").lastRun!,
      inputHashes: { "a.csv": hashAStale },
      inputFileKinds: { "a.csv": "tabular" },
    },
  });

  // (4) Targeted break-it targeting chk-r6-a on a.csv with matching normalized path + SHA-256 -> Replicated!
  const chkBiTargetedMatch = makeDataCheck("chk-r8-bi-match", {
    role: "break-it",
    verdict: "supports",
    targetCheckId: "chk-r6-a",
    declaredInputs: ["./a.csv"],
    dataUnit: makeDataUnit({
      inputHashes: [hashA],
      unitKind: "global",
      unitColumn: "pid",
      unitIds: ["A1", "A2"],
      rowFingerprintCounts: { rA1: 1, rA2: 1 },
    }),
    lastRun: {
      ...makeDataCheck("chk-r8-bi-match").lastRun!,
      inputHashes: { "./a.csv": hashA },
      inputFileKinds: { "./a.csv": "tabular" },
    },
  });

  const sampling: Record<string, SourceSamplingRecord> = {
    "a.csv": { sourceFile: "a.csv", sourceHash: hashA, sampledPopulation: "Cohort A", sampleIdSystem: "pid", sampleIdColumn: "pid", cohortId: "coh-a", confirmedBy: "scientist", confirmedAt: now },
    "b.csv": { sourceFile: "b.csv", sourceHash: hashB, sampledPopulation: "Cohort B", sampleIdSystem: "pid", sampleIdColumn: "pid", cohortId: "coh-b", confirmedBy: "scientist", confirmedAt: now },
  };
  const mkClaim = (id: string, biId: string): Claim => ({
    id,
    text: `Targeted break-it test ${id}.`,
    evidence: [
      { checkId: "chk-r6-a", role: "primary" },
      { checkId: "chk-r6-b", role: "replication" },
      { checkId: biId, role: "break-it" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: now,
    updatedAt: now,
  });

  const proj = makeProject(
    [
      mkClaim("clm-r8-unrel", "chk-r8-bi-unrel"),
      mkClaim("clm-r8-other-sup", "chk-r8-bi-other-sup"),
      mkClaim("clm-r8-hash-diff", "chk-r8-bi-hash-diff"),
      mkClaim("clm-r8-match", "chk-r8-bi-match"),
    ],
    [chkA, chkB, chkBiTargetedUnrelated, chkBiTargetedWrongSupportFile, chkBiTargetedHashMismatch, chkBiTargetedMatch],
    { requireBreakItForReplication: true, sourceSamplingRecords: sampling },
  );
  const evaluated = evaluateProject(proj);

  const evUnrel = evaluated.claims.find((c) => c.claim.id === "clm-r8-unrel")!;
  assert.equal(evUnrel.measuredDataK, 2);
  assert.equal(evUnrel.predicates.R, false, "Targeted break-it sharing only protocol.pdf must NOT satisfy R");
  assert.equal(evUnrel.primaryStatus, "observed", "Targeted break-it on unrelated.csv + protocol.pdf must stay Supported");
  assert.equal(classifyLiveClaimBucket(evUnrel, proj, evaluated.checkFreshness), "supported");

  const evOtherSup = evaluated.claims.find((c) => c.claim.id === "clm-r8-other-sup")!;
  assert.equal(evOtherSup.predicates.R, false, "Targeted break-it on b.csv while targeting chk-r6-a (a.csv) must NOT satisfy R");
  assert.equal(evOtherSup.primaryStatus, "observed");

  const evHashDiff = evaluated.claims.find((c) => c.claim.id === "clm-r8-hash-diff")!;
  assert.equal(evHashDiff.predicates.R, false, "Targeted break-it with mismatched SHA-256 on target file must NOT satisfy R");
  assert.equal(evHashDiff.primaryStatus, "observed");

  const evMatch = evaluated.claims.find((c) => c.claim.id === "clm-r8-match")!;
  assert.equal(evMatch.measuredDataK, 2);
  assert.equal(evMatch.predicates.R, true, "Targeted break-it sharing target's verified measured file (normalized path + SHA-256) satisfies R");
  assert.equal(evMatch.primaryStatus, "replicated");
});
