import assert from "node:assert/strict";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createBreakItPrompt } from "../../src/v2/agent-prompts.ts";
import { renderDraftHtml, renderDraftMarkdown } from "../../src/v2/draft-renderer.ts";
import {
  computePrimaryStatus,
  effectiveVerdict,
  evaluateCheckFreshness,
  evaluateProject,
  gradeIntervalPrediction,
  predictionsOverlap,
} from "../../src/v2/evaluator.ts";
import { classifyDataRelation, computeMaxDisjointClique } from "../../src/v2/independence.ts";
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
import type { Check, Claim, DataUnit, DraftProject } from "../../src/v2/types.ts";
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

  // 3. Lab 1 vs Lab 2 -> disjoint (distinct cohorts, plates, and zero shared rows).
  const lab1VsLab2 = classifyDataRelation(v2, lab2);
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
  const study1A = makeDataUnit({ inputHashes: ["h1"], unitKind: "local", studyId: "lab-1", unitIds: ["A1", "A2"] });
  const study1Overlap = makeDataUnit({ inputHashes: ["h2"], unitKind: "local", studyId: "lab-1", unitIds: ["A2", "A3"] });
  const study1OtherWells = makeDataUnit({ inputHashes: ["h3"], unitKind: "local", studyId: "lab-1", unitIds: ["B1", "B2"] });
  const study2SameWellNames = makeDataUnit({ inputHashes: ["h4"], unitKind: "local", studyId: "lab-2", unitIds: ["A1", "A2"] });

  assert.equal(classifyDataRelation(study1A, study1Overlap).relation, "overlapping");
  assert.equal(classifyDataRelation(study1A, study1OtherWells).relation, "unknown"); // same study -> NEVER disjoint
  assert.equal(classifyDataRelation(study1A, study2SameWellNames).relation, "disjoint"); // distinct studies -> disjoint!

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
    dataUnit: makeDataUnit({ inputHashes: ["ha"], unitKind: "global", unitIds: ["1", "2"] }),
  });
  const chkB = makeDataCheck("chk-b", {
    dataUnit: makeDataUnit({ inputHashes: ["hb"], unitKind: "global", unitIds: ["3", "4"] }),
  });
  const chkPooled = makeDataCheck("chk-pooled", {
    dataUnit: makeDataUnit({ inputHashes: ["hc"], unitKind: "global", unitIds: ["1", "2", "3", "4"] }),
  });
  const chkUnknown = makePassageCheck("chk-unknown", "pdf-u", 3, {
    dataUnit: makeDataUnit({ inputHashes: ["pdf-u"] }),
  });

  // Single check -> K = 1.
  const single = computeMaxDisjointClique([chkA]);
  assert.equal(single.K, 1);
  assert.deepEqual(single.cliqueIds, ["chk-a"]);

  // Disjoint A + B + pooled C + unknown U:
  // Naive connected components on non-disjointness would collapse {A, B, C} into 1 component.
  // Maximum clique on disjointness graph MUST preserve K = 2 ({A, B}) and report hasUnknownPair = true!
  const res = computeMaxDisjointClique([chkA, chkB, chkPooled, chkUnknown]);
  assert.equal(res.K, 2);
  assert.deepEqual(res.cliqueIds.sort(), ["chk-a", "chk-b"]);
  assert.equal(res.hasUnknownPair, true);

  // Two unknown papers alone -> K = 1, hasUnknownPair = true.
  const chkUnknown2 = makePassageCheck("chk-unknown-2", "pdf-u2", 1, {
    dataUnit: makeDataUnit({ inputHashes: ["pdf-u2"] }),
  });
  const twoUnknown = computeMaxDisjointClique([chkUnknown, chkUnknown2]);
  assert.equal(twoUnknown.K, 1);
  assert.equal(twoUnknown.hasUnknownPair, true);

  // 3-way disjoint clique + overlapping hub -> K = 3.
  const chkD = makeDataCheck("chk-d", {
    dataUnit: makeDataUnit({ inputHashes: ["hd"], unitKind: "global", unitIds: ["5", "6"] }),
  });
  const chkHub = makeDataCheck("chk-hub", {
    dataUnit: makeDataUnit({ inputHashes: ["hh"], unitKind: "global", unitIds: ["1", "3", "5"] }),
  });
  const triple = computeMaxDisjointClique([chkA, chkB, chkD, chkHub]);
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
    dataUnit: makeDataUnit({ inputHashes: ["h-lab1"], cohortIds: ["lab-1"] }),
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
    dataUnit: makeDataUnit({ inputHashes: ["h-lab2"], cohortIds: ["lab-2"] }),
  });
  const chkBreakPass = makeDataCheck("chk-bi-pass", { role: "break-it", verdict: "supports" });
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
  const evalNoBreakIt = evaluateProject(makeProject([clmTwoLabs], [chkLab1, chkLab2], { requireBreakItForReplication: true }));
  assert.equal(evalNoBreakIt.claims[0]?.predicates.K, 2);
  assert.equal(evalNoBreakIt.claims[0]?.predicates.R, false);
  assert.equal(evalNoBreakIt.claims[0]?.primaryStatus, "observed");

  // requireBreakItForReplication = false, 0 break-it -> K=2, R=true, replicated!
  const evalOptBreakIt = evaluateProject(makeProject([clmTwoLabs], [chkLab1, chkLab2], { requireBreakItForReplication: false }));
  assert.equal(evalOptBreakIt.claims[0]?.predicates.R, true);
  assert.equal(evalOptBreakIt.claims[0]?.primaryStatus, "replicated");

  // Adding a passing break-it -> replicated!
  const clmWithPassBreakIt: Claim = {
    ...clmTwoLabs,
    evidence: [...clmTwoLabs.evidence, { checkId: "chk-bi-pass", role: "break-it" }],
  };
  const evalPassBreakIt = evaluateProject(makeProject([clmWithPassBreakIt], [chkLab1, chkLab2, chkBreakPass]));
  assert.equal(evalPassBreakIt.claims[0]?.predicates.R, true);
  assert.equal(evalPassBreakIt.claims[0]?.primaryStatus, "replicated");

  // Adding a technically FAILED break-it alongside passing break-it -> R=false, F=false, T=false -> observed (NOT fragile, NOT replicated, NOT stale)!
  const clmWithCrashedBreakIt: Claim = {
    ...clmWithPassBreakIt,
    evidence: [...clmWithPassBreakIt.evidence, { checkId: "chk-bi-crash", role: "break-it" }],
  };
  const evalCrashBreakIt = evaluateProject(makeProject([clmWithCrashedBreakIt], [chkLab1, chkLab2, chkBreakPass, chkBreakFail]));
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
    studyId: "a::b",
    unitIds: ["c"],
  });
  const unitB = makeDataUnit({
    inputHashes: ["hb"],
    unitKind: "local",
    studyId: "a",
    unitIds: ["b::c"],
  });
  assert.equal(classifyDataRelation(unitA, unitB).relation, "disjoint");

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

  // 5. Opposite-direction supporting break-it resolves to contradicts -> D=true, never R=true.
  const chkLab1 = makeDataCheck("chk-l1", { dataUnit: makeDataUnit({ inputHashes: ["hl1"], cohortIds: ["l1"] }) });
  const chkLab2 = makeDataCheck("chk-l2", { dataUnit: makeDataUnit({ inputHashes: ["hl2"], cohortIds: ["l2"] }) });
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
  const evalOppBi = evaluateProject(makeProject([clmOppBi], [chkLab1, chkLab2, chkBiSupport]));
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
    dataUnit: makeDataUnit({ inputHashes: ["ha"], unitKind: "global", unitIds: ["s1", "s2", "s3"] }),
  });
  const chkCohortASubset = makeDataCheck("chk-cohort-a-sub", {
    dataUnit: makeDataUnit({ inputHashes: ["ha-sub"], unitKind: "global", unitIds: ["s1", "s2"] }),
  });
  const chkCohortB = makeDataCheck("chk-cohort-b", {
    dataUnit: makeDataUnit({ inputHashes: ["hb"], unitKind: "global", unitIds: ["s10", "s11", "s12"] }),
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

  // Once genuinely disjoint cohort B supports H1b, H1b transitions to observed (S=true, K=1)
  // and can now be refined further if needed.
  const projWithDisjoint: DraftProject = {
    ...proj,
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
