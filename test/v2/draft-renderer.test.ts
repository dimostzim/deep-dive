import assert from "node:assert/strict";
import { createWriteStream } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { createGzip, gzipSync } from "node:zlib";
import { buildPersistedBriefing, formatCompactRunSummary } from "../../src/v2/briefing.ts";
import { publishStagedOutputDir, updateCheckParamsAndRerun } from "../../src/v2/check-runner.ts";
import {
  classifyLiveClaimBucket,
  countLiveClaimBuckets,
  DISPLAY_CLAIM_BUCKETS,
} from "../../src/v2/claim-buckets.ts";
import {
  buildExcludedBreakItWhySentence,
  buildExcludedUntargetedBreakItWhySentence,
  computeClaimWordingBasis,
  formatAnswerProsePlain,
  formatClaimWhySentence,
  formatPlainOutcomeLabel,
  formatRobustnessSummary,
  getLinkedFindingIds,
  hasOverridingPrimaryOrReplicationDataVerdict,
  isHypothesisClaim,
  isQuestionAnswerBasisStale,
  renderDraftHtml,
  renderDraftMarkdown,
  resolveEffectiveCheckVerdictForClaim,
  resolvePlainOutcomeTone,
} from "../../src/v2/draft-renderer.ts";
import {
  classifyInputFileFromPath,
  classifyInputFileKind,
  decodeTextBufferWithFallback,
  isMissingValueSentinel,
  isNumericMissingValueSentinel,
  isNumericCell,
  normalizeTabularHeaders,
  parseNumericCell,
  parseTabularRecords,
  prepareTabularText,
  readTabularTextDecoded,
  sniffTabularDelimiter,
  streamDecodedTextChunks,
} from "../../src/v2/tabular-format.ts";
import { profileCsvFile, profileCsvFileStreaming, profileCsvText, validateCheckDesignAgainstCsv } from "../../src/v2/csv-profile.ts";
import { effectiveVerdict, evaluateProject, gradeIntervalPrediction } from "../../src/v2/evaluator.ts";
import {
  computeQuestionAnswerBasis,
  createProjectFolder,
  extractCsvDataUnit,
  extractMultiFileTabularDataUnit,
  readCheckParams,
  readOnDiskCheckHashes,
  readProject,
  sha256File,
  stripRowFingerprintsForApi,
  validateClaim,
  validateProject,
  writeCheckFiles,
  writeProject,
} from "../../src/v2/store.ts";
import { computeBriefingDiff } from "../../src/v2/tracked-changes.ts";
import type { Check, Claim, DraftProject } from "../../src/v2/types.ts";
import { V2_SCHEMA_VERSION } from "../../src/v2/types.ts";

function makeBaseProject(overrides: Partial<DraftProject> = {}): DraftProject {
  return {
    schemaVersion: V2_SCHEMA_VERSION,
    id: "proj-track-a",
    title: "Track A Regression Project",
    question: "Does Compound X raise growth rate?",
    scopeNotes: "",
    requireBreakItForReplication: false,
    claims: [],
    checks: {},
    trackedChanges: [],
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
    ...overrides,
  };
}

function makeDataCheck(id: string, overrides: Partial<Check> = {}): Check {
  return {
    id,
    kind: "data",
    title: `Check ${id}`,
    role: "primary",
    verdict: "supports",
    summary: "Measured effect.",
    dataUnit: {
      unitIds: ["S1", "S2"],
      inputHashes: ["a".repeat(64)],
      derivedFromHashes: [],
      cohortIds: [],
      rowFingerprintCounts: { ["f".repeat(64)]: 1, ["e".repeat(64)]: 2 },
    },
    declaredInputs: ["assay.csv"],
    lastRun: {
      command: "python3",
      args: ["script.py"],
      pythonVersion: "3.12.0",
      scriptHash: "s".repeat(64),
      paramsHash: "p".repeat(64),
      resultHash: "r".repeat(64),
      inputHashes: { "assay.csv": "a".repeat(64) },
      exitCode: 0,
      durationMs: 12,
      ranAt: "2026-12-20T00:00:00Z",
    },
    result: {
      verdict: "supports",
      summary: "Measured effect.",
      metrics: { wt_rise_pct: 20.5, delta: 3.46 },
    },
    authoredBy: { actor: "agent" },
    createdAt: "2026-12-20T00:00:00Z",
    ...overrides,
  };
}

describe("Track A Store, Evaluator & Draft Renderer regressions", () => {
  test("streaming sha256File + streaming extractCsvDataUnit handle multi-chunk CSVs across 256 KiB boundaries", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-stream-csv-"));
    try {
      // > 300 KiB CSV with quoted embedded newlines and CRLF spanning multiple 256 KiB read chunks.
      const lines = ["sample_id,note,value"];
      for (let i = 0; i < 6500; i += 1) {
        const note = i % 500 === 0 ? `"line1\r\n""quoted""_${i}"` : `row_${i}`;
        lines.push(`S${i},${note},${(i * 0.25).toFixed(2)}`);
      }
      const csvPath = path.join(dir, "big.csv");
      await writeFile(csvPath, `${lines.join("\r\n")}\r\n`, "utf8");

      const h1 = await sha256File(csvPath);
      const h2 = await sha256File(csvPath);
      assert.equal(h1, h2);
      assert.equal(h1.length, 64);

      const unit = await extractCsvDataUnit(csvPath, { unitColumn: "sample_id", unitKind: "global" });
      assert.equal(unit.unitIds.length, 6500);
      assert.equal(unit.inputHashes[0], h1);
      assert.equal(unit.rowFingerprintsTruncated, undefined);
      const totalRows = Object.values(unit.rowFingerprintCounts).reduce((a, b) => a + b, 0);
      assert.equal(totalRows, 6500);

      // Mutating the file invalidates the (mtime, size) hash cache immediately.
      await writeFile(csvPath, `${lines.join("\r\n")}\r\nS6500,extra,1.00\r\n`, "utf8");
      const h3 = await sha256File(csvPath);
      assert.notEqual(h3, h1);

      // Cardinality cap limits tracked unique rowFingerprintCounts while preserving unitIds & inputHashes
      // and marking rowFingerprintsTruncated: true.
      const cappedUnit = await extractCsvDataUnit(csvPath, {
        unitColumn: "sample_id",
        unitKind: "global",
        maxRowFingerprints: 25,
      });
      assert.equal(Object.keys(cappedUnit.rowFingerprintCounts).length, 25);
      assert.equal(cappedUnit.rowFingerprintsTruncated, true);
      assert.equal(cappedUnit.unitIds.length, 6501);
      assert.equal(cappedUnit.inputHashes[0], h3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("rowFingerprintCounts sidecar persistence, backward compatibility, dirty-check skip, and stripRowFingerprintsForApi", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-sidecar-"));
    try {
      const fp1 = { ["1".repeat(64)]: 3, ["2".repeat(64)]: 5 };
      const chk1 = makeDataCheck("chk-1", {
        dataUnit: {
          unitIds: ["S1"],
          inputHashes: ["a".repeat(64)],
          derivedFromHashes: [],
          cohortIds: [],
          rowFingerprintCounts: fp1,
        },
      });
      const chk2 = makeDataCheck("chk-2", {
        dataUnit: {
          unitIds: ["S2"],
          inputHashes: ["a".repeat(64)],
          derivedFromHashes: [],
          cohortIds: [],
          rowFingerprintCounts: {},
        },
      });

      await createProjectFolder(dir, {
        id: "proj-sidecar",
        title: "Sidecar Test",
        question: "Q?",
        checks: { "chk-1": chk1, "chk-2": chk2 },
      });

      // check.json MUST keep rowFingerprintCounts empty while row-fingerprints.json stores the map!
      const rawCheck1Json = JSON.parse(
        await readFile(path.join(dir, "checks", "chk-1", "check.json"), "utf8"),
      ) as Check;
      assert.deepEqual(rawCheck1Json.dataUnit.rowFingerprintCounts, {});
      const rawSidecar = JSON.parse(
        await readFile(path.join(dir, "checks", "chk-1", "row-fingerprints.json"), "utf8"),
      ) as Record<string, number>;
      assert.deepEqual(rawSidecar, fp1);

      // readProject restores full rowFingerprintCounts from the sidecar and caches unchanged reads.
      const loaded = await readProject(dir);
      const loadedAgain = await readProject(dir);
      assert.deepEqual(loaded.checks["chk-1"]?.dataUnit.rowFingerprintCounts, fp1);
      assert.equal(
        loaded.checks["chk-1"]?.dataUnit.rowFingerprintCounts,
        loadedAgain.checks["chk-1"]?.dataUnit.rowFingerprintCounts,
        "Unchanged row-fingerprints.json should reuse cached parsed map",
      );

      // stripRowFingerprintsForApi strips fingerprints cleanly without mutating the input EvaluatedProject.
      const evaluated = evaluateProject(loaded);
      const stripped = stripRowFingerprintsForApi(evaluated);
      assert.deepEqual(stripped.project.checks["chk-1"]?.dataUnit.rowFingerprintCounts, {});
      assert.deepEqual(evaluated.project.checks["chk-1"]?.dataUnit.rowFingerprintCounts, fp1);

      // Dirty-check write: saving project with unchanged chk-1 skips rewriting chk-1/check.json.
      const beforeStat = await stat(path.join(dir, "checks", "chk-1", "check.json"));
      await new Promise((resolve) => setTimeout(resolve, 25));
      await writeProject(dir, { ...loaded, title: "Updated Title", updatedAt: "2026-12-20T01:00:00Z" });
      const afterStat = await stat(path.join(dir, "checks", "chk-1", "check.json"));
      assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);

      // Clearing rowFingerprintCounts removes stale row-fingerprints.json so readProject sees {}.
      await writeCheckFiles(dir, {
        ...chk1,
        dataUnit: { ...chk1.dataUnit, rowFingerprintCounts: {} },
      });
      await assert.rejects(stat(path.join(dir, "checks", "chk-1", "row-fingerprints.json")));
      const reloadedCleared = await readProject(dir);
      assert.deepEqual(reloadedCleared.checks["chk-1"]?.dataUnit.rowFingerprintCounts, {});

      // Legacy backward compatibility: inline rowFingerprintCounts in check.json without sidecar still loads!
      const legacyFp = { ["9".repeat(64)]: 4 };
      await writeFile(
        path.join(dir, "checks", "chk-2", "check.json"),
        `${JSON.stringify({ ...chk2, dataUnit: { ...chk2.dataUnit, rowFingerprintCounts: legacyFp } }, null, 2)}\n`,
        "utf8",
      );
      const reloadedLegacy = await readProject(dir);
      assert.deepEqual(reloadedLegacy.checks["chk-2"]?.dataUnit.rowFingerprintCounts, legacyFp);

      // Deduplicated source hashing in readOnDiskCheckHashes works cleanly across checks sharing assay.csv.
      await writeFile(path.join(dir, "sources", "assay.csv"), "id,val\n1,10\n", "utf8");
      const hashes = await readOnDiskCheckHashes(dir, reloadedLegacy);
      assert.equal(hashes["chk-1"]?.sourceHashes["assay.csv"], hashes["chk-2"]?.sourceHashes["assay.csv"]);
      assert.ok(hashes["chk-1"]?.sourceHashes["assay.csv"]?.length === 64);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("computeQuestionAnswerBasis invalidates on claim edits, parameter reruns, result/input changes, and link changes", () => {
    const chk = makeDataCheck("chk-1");
    const claim: Claim = {
      id: "clm-1",
      text: "Growth rises by 20.5%.",
      evidence: [{ checkId: "chk-1", role: "primary" }],
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
    };
    const baseProj = makeBaseProject({ claims: [claim], checks: { "chk-1": chk } });
    const baseBasis = computeQuestionAnswerBasis(evaluateProject(baseProj), "q-1");

    // 1. Claim text edit invalidates basis.
    const editedTextProj = makeBaseProject({
      claims: [{ ...claim, text: "Growth rises by 21.0%." }],
      checks: { "chk-1": chk },
    });
    assert.notEqual(computeQuestionAnswerBasis(evaluateProject(editedTextProj), "q-1"), baseBasis);

    // 2. Parameter rerun (paramsHash change) invalidates basis even with identical verdict/status!
    const rerunParamsProj = makeBaseProject({
      claims: [claim],
      checks: {
        "chk-1": { ...chk, lastRun: { ...chk.lastRun!, paramsHash: "x".repeat(64) } },
      },
    });
    assert.notEqual(computeQuestionAnswerBasis(evaluateProject(rerunParamsProj), "q-1"), baseBasis);

    // 3. Result hash change invalidates basis.
    const rerunResultProj = makeBaseProject({
      claims: [claim],
      checks: {
        "chk-1": { ...chk, lastRun: { ...chk.lastRun!, resultHash: "y".repeat(64) } },
      },
    });
    assert.notEqual(computeQuestionAnswerBasis(evaluateProject(rerunResultProj), "q-1"), baseBasis);

    // 4. Input hash change invalidates basis.
    const rerunInputProj = makeBaseProject({
      claims: [claim],
      checks: {
        "chk-1": {
          ...chk,
          lastRun: { ...chk.lastRun!, inputHashes: { "assay.csv": "z".repeat(64) } },
        },
      },
    });
    assert.notEqual(computeQuestionAnswerBasis(evaluateProject(rerunInputProj), "q-1"), baseBasis);

    // 5. Link direction or predicts edit invalidates basis.
    const predictsProj = makeBaseProject({
      claims: [
        {
          ...claim,
          evidence: [{ checkId: "chk-1", role: "primary", predicts: { metric: "delta", low: 0, high: null } }],
        },
      ],
      checks: { "chk-1": chk },
    });
    assert.notEqual(computeQuestionAnswerBasis(evaluateProject(predictsProj), "q-1"), baseBasis);
  });

  test("closed-bound predicts point intervals support non-competing claims and grade inconclusive only on shared competing boundaries", () => {
    const predPos = { metric: "slope", low: 0, high: null };
    const predNeg = { metric: "slope", low: null, high: 0 };

    // Non-competing closed bounds: point intervals [1, 1] on [0.9, 1] and [10, 10] on [10, +Inf) MUST grade "supports".
    assert.equal(gradeIntervalPrediction({ low: 1, high: 1 }, { metric: "r", low: 0.9, high: 1 }), "supports");
    assert.equal(gradeIntervalPrediction({ low: 10, high: 10 }, { metric: "x", low: 10, high: null }), "supports");
    assert.equal(gradeIntervalPrediction({ low: 0, high: 0 }, predPos), "supports");

    // Shared competing boundary 0: degenerate [0, 0] grades "inconclusive" for BOTH rivals!
    const sharedZero = new Set([0]);
    assert.equal(gradeIntervalPrediction({ low: 0, high: 0 }, predPos, sharedZero), "inconclusive");
    assert.equal(gradeIntervalPrediction({ low: 0, high: 0 }, predNeg, sharedZero), "inconclusive");

    // Non-degenerate interval [0, 0.5] still supports [0, +Inf) and is inconclusive on (-Inf, 0].
    assert.equal(gradeIntervalPrediction({ low: 0, high: 0.5 }, predPos, sharedZero), "supports");
    assert.equal(gradeIntervalPrediction({ low: 0, high: 0.5 }, predNeg, sharedZero), "inconclusive");

    // End-to-end evaluateProject & browser-safe resolveEffectiveCheckVerdictForClaim:
    const boundaryCheck = makeDataCheck("chk-zero", {
      result: {
        verdict: "supports",
        summary: "Zero slope",
        metrics: { slope: 0 },
        intervals: { slope: { low: 0, high: 0 } },
      },
    });
    const pointOneCheck = makeDataCheck("chk-one", {
      result: {
        verdict: "supports",
        summary: "Exact r=1.0",
        metrics: { r: 1 },
        intervals: { r: { low: 1, high: 1 } },
      },
    });
    const claimPos: Claim = {
      id: "clm-pos",
      text: "Positive slope",
      competingGroupId: "grp-slope",
      evidence: [{ checkId: "chk-zero", role: "primary", predicts: predPos }],
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
    };
    const claimNeg: Claim = {
      id: "clm-neg",
      text: "Negative slope",
      competingGroupId: "grp-slope",
      evidence: [{ checkId: "chk-zero", role: "primary", predicts: predNeg }],
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
    };
    const standaloneClaim: Claim = {
      id: "clm-r1",
      text: "High correlation r in [0.9, 1]",
      evidence: [{ checkId: "chk-one", role: "primary", predicts: { metric: "r", low: 0.9, high: 1 } }],
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
    };

    const allClaims = [claimPos, claimNeg, standaloneClaim];
    const evalCompeting = evaluateProject(
      makeBaseProject({
        claims: allClaims,
        checks: { "chk-zero": boundaryCheck, "chk-one": pointOneCheck },
      }),
    );

    // Competing rivals sharing boundary 0 both evaluate as inconclusive (untested with hasInconclusiveData).
    assert.equal(evalCompeting.claims[0]?.primaryStatus, "untested");
    assert.equal(evalCompeting.claims[0]?.hasInconclusiveData, true);
    assert.equal(evalCompeting.claims[1]?.primaryStatus, "untested");
    assert.equal(evalCompeting.claims[1]?.hasInconclusiveData, true);
    // Standalone closed-bound [1, 1] on [0.9, 1] evaluates as observed (supported)!
    assert.equal(evalCompeting.claims[2]?.primaryStatus, "observed");

    // Browser-safe helper matches evaluator identically with zero drift!
    assert.equal(resolveEffectiveCheckVerdictForClaim(claimPos, boundaryCheck, allClaims), "inconclusive");
    assert.equal(resolveEffectiveCheckVerdictForClaim(claimNeg, boundaryCheck, allClaims), "inconclusive");
    assert.equal(resolveEffectiveCheckVerdictForClaim(standaloneClaim, pointOneCheck, allClaims), "supports");
    assert.equal(effectiveVerdict(boundaryCheck, claimPos.evidence[0]!, sharedZero), "inconclusive");
    assert.equal(effectiveVerdict(pointOneCheck, standaloneClaim.evidence[0]!), "supports");
  });

  test("paper-only evidence renders Reported (never 'Seen in one dataset'), stale context paper is not Reported, stale Answer note & clean prose work", () => {
    const paperCheck: Check = {
      id: "chk-paper",
      kind: "passage",
      title: "Paper A quote",
      role: "primary",
      verdict: "supports",
      summary: "Paper A reports effect.",
      dataUnit: {
        unitIds: [],
        inputHashes: ["a".repeat(64)],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: {},
      },
      declaredInputs: ["paper.pdf"],
      passage: { sourceFile: "paper.pdf", sourceHash: "a".repeat(64), page: 2, quote: "Effect observed." },
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-20T00:00:00Z",
    };

    const claim: Claim = {
      id: "clm-paper-only",
      text: "Paper A reports an increase.",
      evidence: [{ checkId: "chk-paper", role: "primary" }],
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
    };

    const proj = makeBaseProject({
      claims: [claim],
      checks: { "chk-paper": paperCheck },
    });
    const evaluated = evaluateProject(proj);
    const evClaim = evaluated.claims[0]!;

    // Paper-only claim renders tone "reported", label "Reported" (NEVER "Supported"), and never says "Seen in one dataset"!
    assert.equal(resolvePlainOutcomeTone(evClaim, proj.checks, evaluated.checkFreshness), "reported");
    assert.equal(formatPlainOutcomeLabel(evClaim, proj.checks, evaluated.checkFreshness), "Reported");
    const why = formatClaimWhySentence(evClaim, proj.checks, evaluated.checkFreshness);
    assert.equal(why, "Reported in linked papers; not yet tested against raw data.");
    assert.equal(why.includes("Seen in one dataset"), false);
    assert.ok(renderDraftMarkdown(evaluated).includes("[Reported]"));
    assert.equal(renderDraftMarkdown(evaluated).includes("[Supported]"), false);
    assert.ok(renderDraftHtml(evaluated).includes(">Reported<"));

    // Two disjoint passage checks (primaryStatus === "replicated" with zero data checks) ALSO display "Reported", never "Supported"/"Replicated"!
    const paperCheck1Rep: Check = {
      ...paperCheck,
      dataUnit: { ...paperCheck.dataUnit, cohortIds: ["study-a"] },
    };
    const paperCheck2: Check = {
      ...paperCheck,
      id: "chk-paper-2",
      title: "Paper B quote",
      dataUnit: { ...paperCheck.dataUnit, inputHashes: ["c".repeat(64)], cohortIds: ["study-b"] },
      declaredInputs: ["paper-b.pdf"],
      passage: { sourceFile: "paper-b.pdf", sourceHash: "c".repeat(64), page: 4, quote: "Effect replicated." },
    };
    const twoPaperProj = makeBaseProject({
      claims: [{ ...claim, evidence: [{ checkId: "chk-paper", role: "primary" }, { checkId: "chk-paper-2", role: "replication" }] }],
      checks: { "chk-paper": paperCheck1Rep, "chk-paper-2": paperCheck2 },
    });
    const twoPaperEval = evaluateProject(twoPaperProj);
    assert.equal(twoPaperEval.claims[0]?.primaryStatus, "observed");
    assert.equal(twoPaperEval.claims[0]?.measuredDataK, 0);
    assert.equal(twoPaperEval.claims[0]?.supportMode, "reported");
    assert.equal(resolvePlainOutcomeTone(twoPaperEval.claims[0]!, twoPaperProj.checks, twoPaperEval.checkFreshness), "reported");
    assert.equal(formatPlainOutcomeLabel(twoPaperEval.claims[0]!, twoPaperProj.checks, twoPaperEval.checkFreshness), "Reported");
    assert.equal(
      formatClaimWhySentence(twoPaperEval.claims[0]!, twoPaperProj.checks, twoPaperEval.checkFreshness),
      "Reported in linked papers; not yet tested against raw data.",
    );

    // Context paper that became stale on disk (different hash) must NOT fall back to raw check.verdict="supports"!
    const contextClaim: Claim = {
      ...claim,
      id: "clm-ctx-stale",
      evidence: [{ checkId: "chk-paper", role: "context" }],
    };
    const ctxProj = makeBaseProject({
      claims: [contextClaim],
      checks: { "chk-paper": { ...paperCheck, role: "context" } },
    });
    const freshCtxEval = evaluateProject(ctxProj, {
      "chk-paper": { sourceHashes: { "paper.pdf": "a".repeat(64) } },
    });
    const freshCtxBasis = computeQuestionAnswerBasis(freshCtxEval, "q-1");
    assert.ok(freshCtxBasis.startsWith("v2:"));

    const staleEval = evaluateProject(ctxProj, {
      "chk-paper": { sourceHashes: { "paper.pdf": "b".repeat(64) } },
    });
    assert.equal(staleEval.checkFreshness["chk-paper"]?.isStale, true);
    assert.equal(staleEval.claims[0]?.supportingPassageCheckIds, undefined);
    assert.equal(
      resolvePlainOutcomeTone(staleEval.claims[0]!, ctxProj.checks, staleEval.checkFreshness),
      "not-tested",
    );
    // Context-passage dynamic staleness MUST immediately drift the v2: answerBasis!
    assert.notEqual(computeQuestionAnswerBasis(staleEval, "q-1"), freshCtxBasis);
    assert.equal(
      isQuestionAnswerBasisStale(staleEval, {
        id: "q-1",
        text: ctxProj.question,
        answerSummary: "Paper A reports effect.",
        answerBasis: freshCtxBasis,
        createdAt: ctxProj.createdAt,
        updatedAt: ctxProj.updatedAt,
      }),
      true,
    );

    // formatAnswerProsePlain cleans awkward placeholder fragments like "[needs rerun]%" or "+[value unavailable]".
    const staleDataCheck = makeDataCheck("chk-stale", { verdict: "stale" });
    const freshDataCheck = makeDataCheck("chk-fresh");
    const cleaned = formatAnswerProsePlain(
      "Rise was +{{chk-stale:wt_rise_pct:.1f}}% (range {{chk-stale:wt_rise_pct:.1f}}%–{{chk-stale:wt_rise_pct:.1f}}%), missing {{chk-missing:x}}%, fresh delta {{chk-fresh:delta:+.2f}}.",
      { "chk-stale": staleDataCheck, "chk-fresh": freshDataCheck },
    );
    assert.equal(cleaned.includes("[needs rerun]%"), false);
    assert.equal(cleaned.includes("+[needs rerun]"), false);
    assert.equal(cleaned.includes("[value unavailable]%"), false);
    assert.ok(cleaned.includes("[needs rerun]"));
    assert.ok(cleaned.includes("[value unavailable]"));
    assert.ok(cleaned.includes("+3.46"));

    // Markdown & HTML export include muted stale-answer note ONLY when v2: answerBasis has drifted (never for legacy unprefixed bases!).
    const freshBasis = computeQuestionAnswerBasis(evaluated, "q-1");
    assert.ok(freshBasis.startsWith("v2:"));
    const freshAnswerProj: DraftProject = {
      ...proj,
      answerSummary: "Paper A reports an increase.",
      questions: [
        {
          id: "q-1",
          text: proj.question,
          answerSummary: "Paper A reports an increase.",
          answerBasis: freshBasis,
          createdAt: proj.createdAt,
          updatedAt: proj.updatedAt,
        },
      ],
    };
    const freshEval = evaluateProject(freshAnswerProj);
    assert.equal(renderDraftMarkdown(freshEval).includes("Answer may be out of date"), false);
    assert.equal(renderDraftHtml(freshEval).includes("Answer may be out of date"), false);

    // Legacy unprefixed answerBasis (without "v2:") must NOT flash false stale warnings!
    const legacyAnswerProj: DraftProject = {
      ...freshAnswerProj,
      questions: [
        {
          ...freshAnswerProj.questions![0]!,
          answerBasis: "0000000000000000",
        },
      ],
    };
    const legacyEval = evaluateProject(legacyAnswerProj);
    assert.equal(isQuestionAnswerBasisStale(legacyEval, legacyAnswerProj.questions![0]!), false);
    assert.equal(renderDraftMarkdown(legacyEval).includes("Answer may be out of date"), false);
    assert.equal(renderDraftHtml(legacyEval).includes("Answer may be out of date"), false);

    // Drifted "v2:" answerBasis DOES show the muted stale-answer note.
    const driftedAnswerProj: DraftProject = {
      ...freshAnswerProj,
      questions: [
        {
          ...freshAnswerProj.questions![0]!,
          answerBasis: "v2:0000000000000000",
        },
      ],
    };
    const driftedEval = evaluateProject(driftedAnswerProj);
    const driftedMd = renderDraftMarkdown(driftedEval);
    const driftedHtml = renderDraftHtml(driftedEval);
    assert.ok(driftedMd.includes("*(Answer may be out of date — rerun synthesis to refresh)*"));
    assert.ok(driftedHtml.includes("(Answer may be out of date — rerun synthesis to refresh)"));
  });

  test("crash-safe writeProjectFiles restores claims.json if project.json write fails, and updateCheckParamsAndRerun never rolls back params.json on DRAFT.md failure", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-crashsafe-"));
    try {
      // 1. If project.json write fails (EISDIR) after claims.json was updated, claims.json is cleanly restored.
      const failDir = path.join(dir, "fail-proj");
      await mkdir(path.join(failDir, "project.json"), { recursive: true });
      const priorClaims = `${JSON.stringify({ schemaVersion: V2_SCHEMA_VERSION, claims: [], trackedChanges: [] }, null, 2)}\n`;
      await writeFile(path.join(failDir, "claims.json"), priorClaims, "utf8");
      await assert.rejects(
        createProjectFolder(failDir, {
          id: "proj-fail",
          title: "Should Fail",
          question: "Q?",
          claims: [
            {
              id: "clm-uncommitted",
              text: "Must be rolled back from claims.json",
              evidence: [{ checkId: "chk-new", role: "primary" }],
              authoredBy: { actor: "agent" },
              createdAt: "2026-12-20T00:00:00Z",
              updatedAt: "2026-12-20T00:00:00Z",
            },
          ],
          checks: { "chk-new": makeDataCheck("chk-new") },
        }),
      );
      assert.equal(await readFile(path.join(failDir, "claims.json"), "utf8"), priorClaims);

      // 2. Parameter rerun keeps new params.json even when derived DRAFT.md write fails after commit!
      const rerunDir = path.join(dir, "rerun-proj");
      const checkScript = [
        "import argparse, json, pathlib",
        "p = argparse.ArgumentParser()",
        "p.add_argument('--params', required=True)",
        "p.add_argument('--out', required=True)",
        "a = p.parse_args()",
        "params = json.loads(pathlib.Path(a.params).read_text())",
        "val = float(params.get('scale', 1.0))",
        "out = pathlib.Path(a.out); out.mkdir(parents=True, exist_ok=True)",
        "(out / 'result.json').write_text(json.dumps({'verdict': 'supports', 'summary': f'scale={val}', 'metrics': {'val': val}}))",
      ].join("\n");
      const chk = makeDataCheck("chk-scale", {
        declaredInputs: [],
        dataUnit: { unitIds: [], inputHashes: [], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
        lastRun: undefined,
        result: undefined,
      });
      await createProjectFolder(rerunDir, {
        id: "proj-rerun",
        title: "Rerun Test",
        question: "Q?",
        checks: { "chk-scale": chk },
      });
      await writeCheckFiles(rerunDir, chk, { script: checkScript, params: { scale: 1 } });

      // Block DRAFT.md writes by creating a directory at DRAFT.md.
      await mkdir(path.join(rerunDir, "DRAFT.md"), { recursive: true });

      const rerunRes = await updateCheckParamsAndRerun(rerunDir, "chk-scale", { scale: 5 });
      assert.equal(rerunRes.check.verdict, "supports");
      assert.equal(rerunRes.check.result?.metrics.val, 5);
      // params.json MUST keep the new value { scale: 5 } (never rolled back to 1)!
      assert.deepEqual(await readCheckParams(rerunDir, "chk-scale"), { scale: 5 });
      const reloaded = await readProject(rerunDir);
      assert.equal(reloaded.checks["chk-scale"]?.result?.metrics.val, 5);

      // 3. MF #14: If project.json write fails mid-save, whole-set rollback restores params.json,
      // check.json, and out/result.json cleanly to the prior committed state (never mixed disk state).
      const partialFailDir = path.join(dir, "partial-fail-proj");
      await createProjectFolder(partialFailDir, {
        id: "proj-partial-fail",
        title: "Partial Fail Rerun Test",
        question: "Q?",
        checks: { "chk-scale": chk },
      });
      await writeCheckFiles(partialFailDir, chk, { script: checkScript, params: { scale: 1 } });
      await updateCheckParamsAndRerun(partialFailDir, "chk-scale", { scale: 1 });

      // Freeze top-level project directory so project.json atomic temp-file creation fails.
      await chmod(partialFailDir, 0o555);
      try {
        await assert.rejects(updateCheckParamsAndRerun(partialFailDir, "chk-scale", { scale: 9 }));
      } finally {
        await chmod(partialFailDir, 0o755);
      }

      // Whole-set rollback keeps params.json, check.json, and out/result.json consistent with scale=1!
      assert.deepEqual(await readCheckParams(partialFailDir, "chk-scale"), { scale: 1 });
      const partialReloaded = await readProject(partialFailDir);
      assert.equal(partialReloaded.checks["chk-scale"]?.result?.metrics.val, 1);
      const partialHashes = await readOnDiskCheckHashes(partialFailDir, partialReloaded);
      const partialEval = evaluateProject(partialReloaded, partialHashes);
      assert.equal(partialEval.checkFreshness["chk-scale"]?.isStale, false);

      // 4. Contrasting control: if execution aborts BEFORE out/ or check.json is written, params.json IS rolled back!
      const abortCtrl = new AbortController();
      abortCtrl.abort();
      await assert.rejects(
        updateCheckParamsAndRerun(partialFailDir, "chk-scale", { scale: 99 }, { signal: abortCtrl.signal }),
      );
      assert.deepEqual(await readCheckParams(partialFailDir, "chk-scale"), { scale: 1 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("measuredDataK separates measured-data replication from paper support in evaluator, draft-renderer, and briefing", () => {
    const dataCheck1 = makeDataCheck("chk-data-1", {
      dataUnit: {
        unitKind: "global",
        unitColumn: "pid",
        unitIds: ["A1", "A2"],
        inputHashes: ["1".repeat(64)],
        derivedFromHashes: [],
        cohortIds: ["cohort-data-1"],
        rowFingerprintCounts: { ["a".repeat(64)]: 1 },
      },
      lastRun: {
        command: "python3",
        args: ["script.py"],
        pythonVersion: "3.12.0",
        scriptHash: "s".repeat(64),
        paramsHash: "p".repeat(64),
        resultHash: "r".repeat(64),
        inputHashes: { "assay.csv": "1".repeat(64) },
        exitCode: 0,
        durationMs: 12,
        ranAt: "2026-12-20T00:00:00Z",
      },
    });
    const dataCheck2 = makeDataCheck("chk-data-2", {
      role: "replication",
      declaredInputs: ["assay-2.csv"],
      dataUnit: {
        unitKind: "global",
        unitColumn: "pid",
        unitIds: ["B1", "B2"],
        inputHashes: ["2".repeat(64)],
        derivedFromHashes: [],
        cohortIds: ["cohort-data-2"],
        rowFingerprintCounts: { ["b".repeat(64)]: 1 },
      },
      lastRun: {
        ...dataCheck1.lastRun!,
        inputHashes: { "assay-2.csv": "2".repeat(64) },
      },
    });
    const paper1: Check = {
      id: "chk-paper-1",
      kind: "passage",
      title: "Paper 1",
      role: "primary",
      verdict: "supports",
      summary: "Paper 1 reports effect.",
      dataUnit: {
        unitIds: [],
        inputHashes: ["3".repeat(64)],
        derivedFromHashes: [],
        cohortIds: ["cohort-paper-1"],
        rowFingerprintCounts: {},
      },
      declaredInputs: ["paper1.pdf"],
      passage: { sourceFile: "paper1.pdf", sourceHash: "3".repeat(64), page: 3, quote: "Effect seen in paper 1." },
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-20T00:00:00Z",
    };
    const paper2: Check = {
      id: "chk-paper-2",
      kind: "passage",
      title: "Paper 2",
      role: "replication",
      verdict: "supports",
      summary: "Paper 2 reports effect.",
      dataUnit: {
        unitIds: [],
        inputHashes: ["4".repeat(64)],
        derivedFromHashes: [],
        cohortIds: ["cohort-paper-2"],
        rowFingerprintCounts: {},
      },
      declaredInputs: ["paper2.pdf"],
      passage: { sourceFile: "paper2.pdf", sourceHash: "4".repeat(64), page: 5, quote: "Effect seen in paper 2." },
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-20T00:00:00Z",
    };

    const claimMixed: Claim = {
      id: "clm-mixed",
      text: "Effect holds in cohort 1 and paper 1.",
      evidence: [
        { checkId: "chk-data-1", role: "primary" },
        { checkId: "chk-paper-1", role: "replication" },
      ],
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
    };
    const claimTwoPapers: Claim = {
      id: "clm-two-papers",
      text: "Effect is reported across two independent papers.",
      evidence: [
        { checkId: "chk-paper-1", role: "primary" },
        { checkId: "chk-paper-2", role: "replication" },
      ],
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
    };
    const claimTwoDatasets: Claim = {
      id: "clm-two-datasets",
      text: "Effect replicates across two independent datasets.",
      evidence: [
        { checkId: "chk-data-1", role: "primary" },
        { checkId: "chk-data-2", role: "replication" },
      ],
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
    };

    const proj = makeBaseProject({
      sourceSamplingRecords: {
        "assay.csv": {
          sourceFile: "assay.csv",
          sourceHash: "1".repeat(64),
          sampledPopulation: "Cohort 1 adult participants",
          sampleIdSystem: "participant_id",
          sampleIdColumn: "pid",
          cohortId: "cohort-data-1",
          confirmedBy: "scientist",
          confirmedAt: "2026-12-20T00:00:00Z",
        },
        "assay-2.csv": {
          sourceFile: "assay-2.csv",
          sourceHash: "2".repeat(64),
          sampledPopulation: "Cohort 2 adult participants",
          sampleIdSystem: "participant_id",
          sampleIdColumn: "pid",
          cohortId: "cohort-data-2",
          confirmedBy: "scientist",
          confirmedAt: "2026-12-20T00:00:00Z",
        },
      },
      claims: [claimMixed, claimTwoPapers, claimTwoDatasets],
      checks: {
        "chk-data-1": dataCheck1,
        "chk-data-2": dataCheck2,
        "chk-paper-1": paper1,
        "chk-paper-2": paper2,
      },
    });
    const evaluated = evaluateProject(proj);

    const evMixed = evaluated.claims.find((c) => c.claim.id === "clm-mixed")!;
    const evTwoPapers = evaluated.claims.find((c) => c.claim.id === "clm-two-papers")!;
    const evTwoDatasets = evaluated.claims.find((c) => c.claim.id === "clm-two-datasets")!;

    // 1. Mixed 1 measured dataset + 1 supporting paper: measuredDataK === 1, primaryStatus === "observed",
    //    UI & briefing render "Supported" (NEVER "Replicated" or "Repeated across 2 independent datasets")!
    assert.equal(evMixed.predicates.K, 1);
    assert.equal(evMixed.primaryStatus, "observed");
    assert.equal(evMixed.measuredDataK, 1);
    assert.equal(resolvePlainOutcomeTone(evMixed, proj.checks, evaluated.checkFreshness), "held");
    assert.equal(formatPlainOutcomeLabel(evMixed, proj.checks, evaluated.checkFreshness), "Supported");
    assert.equal(
      formatClaimWhySentence(evMixed, proj.checks, evaluated.checkFreshness),
      "Seen in one dataset and reported in linked papers; not yet repeated in a second independent dataset.",
    );

    // 2. Two papers alone: measuredDataK === 0, primaryStatus === "observed", supportMode === "reported",
    //    rendered as "Reported" in both draft-renderer.ts and briefing.ts!
    assert.equal(evTwoPapers.predicates.K, 1);
    assert.equal(evTwoPapers.primaryStatus, "observed");
    assert.equal(evTwoPapers.supportMode, "reported");
    assert.equal(evTwoPapers.measuredDataK, 0);
    assert.equal(resolvePlainOutcomeTone(evTwoPapers, proj.checks, evaluated.checkFreshness), "reported");
    assert.equal(formatPlainOutcomeLabel(evTwoPapers, proj.checks, evaluated.checkFreshness), "Reported");
    assert.equal(
      formatClaimWhySentence(evTwoPapers, proj.checks, evaluated.checkFreshness),
      "Reported in linked papers; not yet tested against raw data.",
    );

    // 3. Two disjoint scientist-confirmed measured datasets: measuredDataK === 2 -> "Replicated"!
    assert.equal(evTwoDatasets.predicates.K, 2);
    assert.equal(evTwoDatasets.primaryStatus, "replicated");
    assert.equal(evTwoDatasets.measuredDataK, 2);
    assert.equal(resolvePlainOutcomeTone(evTwoDatasets, proj.checks, evaluated.checkFreshness), "held");
    assert.equal(formatPlainOutcomeLabel(evTwoDatasets, proj.checks, evaluated.checkFreshness), "Replicated");
    assert.equal(
      formatClaimWhySentence(evTwoDatasets, proj.checks, evaluated.checkFreshness),
      "Repeated in independent data and survived attempts to break it.",
    );

    // 3b. Without scientist-confirmed sampling records, two measured datasets stay "Supported" with explanation!
    const unconfirmedEval = evaluateProject({ ...proj, sourceSamplingRecords: undefined });
    const evUnconfirmed = unconfirmedEval.claims.find((c) => c.claim.id === "clm-two-datasets")!;
    assert.equal(evUnconfirmed.measuredDataK, 1);
    assert.equal(evUnconfirmed.primaryStatus, "observed");
    assert.equal(formatPlainOutcomeLabel(evUnconfirmed, proj.checks, unconfirmedEval.checkFreshness), "Supported");
    assert.ok(evUnconfirmed.replicationBlockedReason && evUnconfirmed.replicationBlockedReason.length > 0);

    // Verify Markdown & HTML rendering labels
    const md = renderDraftMarkdown(evaluated);
    assert.ok(md.includes("### clm-mixed — [Supported]"));
    assert.ok(md.includes("### clm-two-papers — [Reported]"));
    assert.ok(md.includes("### clm-two-datasets — [Replicated]"));

    // Verify briefing.ts backing notes
    const diff = computeBriefingDiff(evaluated, evaluated);
    const briefing = buildPersistedBriefing(evaluated, evaluated, diff, { mode: "single-run" });
    const mixedHeld = briefing.whatHeld.find((h) => h.claimId === "clm-mixed")!;
    const papersHeld = briefing.whatHeld.find((h) => h.claimId === "clm-two-papers")!;
    const datasetsHeld = briefing.whatHeld.find((h) => h.claimId === "clm-two-datasets")!;

    assert.ok(
      mixedHeld.summary.includes(
        "Supported in the current data (with supporting paper); not yet repeated in an independent dataset",
      ),
      `Unexpected mixed briefing summary: ${mixedHeld.summary}`,
    );
    assert.equal(mixedHeld.summary.includes("Repeated across"), false);

    assert.ok(
      papersHeld.summary.includes("Reported in linked papers; not yet tested against raw data"),
      `Unexpected paper-only briefing summary: ${papersHeld.summary}`,
    );
    assert.equal(papersHeld.summary.includes("Repeated across"), false);

    assert.ok(
      datasetsHeld.summary.includes("Repeated across 2 independent datasets and passed robustness checks"),
      `Unexpected replicated briefing summary: ${datasetsHeld.summary}`,
    );

    // Astra #7b: formatCompactRunSummary must count paper-only claims as "reported", never "supported"!
    const paperOnlyProj = makeBaseProject({
      claims: [
        {
          id: "clm-paper-only",
          text: "Paper-reported signal only.",
          evidence: [
            { checkId: "chk-paper-1", role: "primary" },
            { checkId: "chk-paper-2", role: "replication" },
          ],
          authoredBy: { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
          createdAt: "2026-12-20T00:00:00.000Z",
          updatedAt: "2026-12-20T00:00:00.000Z",
        },
      ],
      checks: {
        "chk-paper-1": paper1,
        "chk-paper-2": paper2,
      },
    });
    const paperOnlyEval = evaluateProject(paperOnlyProj);
    const paperOnlyDiff = computeBriefingDiff(paperOnlyEval, paperOnlyEval);
    const fullAutoCompact = formatCompactRunSummary(paperOnlyProj, paperOnlyEval, paperOnlyDiff, {
      mode: "full-auto",
      elapsedMs: 12_000,
    });
    assert.match(fullAutoCompact, /1 reported/);
    assert.equal(fullAutoCompact.includes("supported"), false, `Paper-only summary must not say supported: ${fullAutoCompact}`);
    const singleRunCompact = formatCompactRunSummary(paperOnlyProj, paperOnlyEval, paperOnlyDiff, {
      mode: "single-run",
    });
    assert.match(singleRunCompact, /1 reported/);
    assert.equal(singleRunCompact.includes("supported"), false, `Single-run paper-only summary must not say supported: ${singleRunCompact}`);
  });

  test("Astra #6: publishStagedOutputDir invokes onPublished immediately upon rename before best-effort backup cleanup", async () => {
    const tmpDir = await mkdtemp(path.join(tmpdir(), "deep-dive-r4-publish-"));
    try {
      const outDir = path.join(tmpDir, "out");
      await mkdir(outDir, { recursive: true });
      await writeFile(path.join(outDir, "result.json"), JSON.stringify({ old: true }), "utf8");

      let publishedCount = 0;
      await publishStagedOutputDir(
        outDir,
        [{ relPath: "result.json", bytes: Buffer.from(JSON.stringify({ fresh: true }), "utf8") }],
        () => {
          publishedCount += 1;
        },
      );
      assert.equal(publishedCount, 1, "onPublished must fire once staging rename succeeds");
      const content = JSON.parse(await readFile(path.join(outDir, "result.json"), "utf8")) as { fresh?: boolean };
      assert.equal(content.fresh, true);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("completed Findings (inconclusive primary, control-only, break-it-only) are never misclassified as Hypotheses", () => {
    const chkInconclusive = makeDataCheck("chk-inc", {
      role: "primary",
      verdict: "inconclusive",
      summary: "Signal did not separate treatment from control.",
      result: {
        verdict: "inconclusive",
        summary: "Signal did not separate treatment from control.",
        metrics: { delta: 0.1 },
        needsData: "Additional longitudinal samples",
      },
    });
    const chkControlSupport = makeDataCheck("chk-ctrl-sup", {
      role: "control",
      verdict: "supports",
      summary: "Negative control passed cleanly.",
    });
    const chkControlFail = makeDataCheck("chk-ctrl-fail", {
      role: "control",
      verdict: "contradicts",
      summary: "Negative control drifted.",
      result: {
        verdict: "contradicts",
        summary: "Negative control drifted.",
        metrics: { drift: 2.1 },
      },
    });
    const chkBreakItSupport = makeDataCheck("chk-bi-sup", {
      role: "break-it",
      verdict: "supports",
      summary: "Effect survived leave-one-batch-out stress test.",
    });
    const chkFailed = makeDataCheck("chk-failed", {
      role: "primary",
      verdict: "failed",
      summary: "Script crashed.",
      result: undefined,
      lastRun: undefined,
    });

    const claimInconclusive: Claim = {
      id: "clm-inc",
      text: "Treatment shifts metabolic rate under low glucose.",
      evidence: [{ checkId: "chk-inc", role: "primary" }],
      needsData: "Additional longitudinal samples",
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
    };
    const claimControlOnly: Claim = {
      id: "clm-ctrl-only",
      text: "Batch controls remain stable across plates.",
      evidence: [{ checkId: "chk-ctrl-sup", role: "control" }],
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
    };
    const claimControlFailOnly: Claim = {
      id: "clm-ctrl-fail-only",
      text: "Vehicle baseline stays flat over time.",
      evidence: [{ checkId: "chk-ctrl-fail", role: "control" }],
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
    };
    const claimBreakItOnly: Claim = {
      id: "clm-bi-only",
      text: "Growth gain persists when dropping each batch.",
      evidence: [{ checkId: "chk-bi-sup", role: "break-it" }],
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
    };
    const claimUntested: Claim = {
      id: "clm-hyp",
      text: "Untested mechanistic hypothesis.",
      evidence: [],
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
    };
    const claimFailedOnly: Claim = {
      id: "clm-failed-only",
      text: "Claim whose only check crashed.",
      evidence: [{ checkId: "chk-failed", role: "primary" }],
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
    };

    const beforeProj = makeBaseProject();
    const proj = makeBaseProject({
      claims: [
        claimInconclusive,
        claimControlOnly,
        claimControlFailOnly,
        claimBreakItOnly,
        claimUntested,
        claimFailedOnly,
      ],
      checks: {
        "chk-inc": chkInconclusive,
        "chk-ctrl-sup": chkControlSupport,
        "chk-ctrl-fail": chkControlFail,
        "chk-bi-sup": chkBreakItSupport,
        "chk-failed": chkFailed,
      },
    });
    const beforeEval = evaluateProject(beforeProj);
    const evaluated = evaluateProject(proj);

    // (a) Spec §2.3: Needs data (Row 8) takes precedence over Inconclusive (Row 9) when both apply;
    //     without needsData, completed inconclusive primary data check displays as Inconclusive.
    const evInc = evaluated.claims.find((c) => c.claim.id === "clm-inc")!;
    assert.deepEqual(evInc.executedCheckIds, ["chk-inc"]);
    assert.equal(evInc.hasInconclusiveData, true);
    assert.equal(isHypothesisClaim(evInc, proj.checks, evaluated.checkFreshness), false);
    assert.equal(classifyLiveClaimBucket(evInc, proj, evaluated.checkFreshness), "needsData");
    assert.equal(resolvePlainOutcomeTone(evInc, proj.checks, evaluated.checkFreshness), "needs-data");
    assert.equal(formatPlainOutcomeLabel(evInc, proj.checks, evaluated.checkFreshness), "Needs data");
    assert.match(
      formatClaimWhySentence(evInc, proj.checks, evaluated.checkFreshness),
      /Additional longitudinal samples/,
    );

    // Without needsData, inconclusive displays as Inconclusive and explains checks did not establish a clear direction.
    const incNoNeedsProj = makeBaseProject({
      claims: [{ ...claimInconclusive, needsData: undefined }],
      checks: { "chk-inc": { ...chkInconclusive, result: { ...chkInconclusive.result!, needsData: undefined } } },
    });
    const incNoNeedsEval = evaluateProject(incNoNeedsProj);
    assert.equal(classifyLiveClaimBucket(incNoNeedsEval.claims[0]!, incNoNeedsProj, incNoNeedsEval.checkFreshness), "inconclusive");
    assert.equal(resolvePlainOutcomeTone(incNoNeedsEval.claims[0]!, incNoNeedsProj.checks, incNoNeedsEval.checkFreshness), "inconclusive");
    assert.equal(formatPlainOutcomeLabel(incNoNeedsEval.claims[0]!, incNoNeedsProj.checks, incNoNeedsEval.checkFreshness), "Inconclusive");
    assert.equal(
      formatClaimWhySentence(incNoNeedsEval.claims[0]!, incNoNeedsProj.checks, incNoNeedsEval.checkFreshness),
      "Completed checks did not establish a clear direction.",
    );

    // (b) role: "control"-only supporting data check NEVER confers Supported (v1.4 no-primary fallback removed).
    const evCtrl = evaluated.claims.find((c) => c.claim.id === "clm-ctrl-only")!;
    assert.deepEqual(evCtrl.executedCheckIds, ["chk-ctrl-sup"]);
    assert.equal(evCtrl.predicates.S, false);
    assert.equal(evCtrl.predicates.K, 0);
    assert.equal(evCtrl.measuredDataK, 0);
    assert.equal(evCtrl.controlPassed, true);
    assert.equal(evCtrl.primaryStatus, "untested");
    assert.equal(classifyLiveClaimBucket(evCtrl, proj, evaluated.checkFreshness), "untested");
    assert.equal(resolvePlainOutcomeTone(evCtrl, proj.checks, evaluated.checkFreshness), "not-tested");
    assert.equal(formatPlainOutcomeLabel(evCtrl, proj.checks, evaluated.checkFreshness), "Untested");

    // Control-only failing check (without primary or refutesClaimOnFailure) keeps F=true, D=false, controlPassed=false, primaryStatus="untested".
    const evCtrlFail = evaluated.claims.find((c) => c.claim.id === "clm-ctrl-fail-only")!;
    assert.equal(evCtrlFail.predicates.S, false);
    assert.equal(evCtrlFail.predicates.F, true);
    assert.equal(evCtrlFail.predicates.D, false);
    assert.equal(evCtrlFail.controlPassed, false);
    assert.equal(evCtrlFail.primaryStatus, "untested");
    assert.equal(classifyLiveClaimBucket(evCtrlFail, proj, evaluated.checkFreshness), "untested");
    assert.equal(resolvePlainOutcomeTone(evCtrlFail, proj.checks, evaluated.checkFreshness), "not-tested");
    assert.equal(formatPlainOutcomeLabel(evCtrlFail, proj.checks, evaluated.checkFreshness), "Untested");

    // (c) role: "break-it"-only supporting data check NEVER confers Supported.
    const evBi = evaluated.claims.find((c) => c.claim.id === "clm-bi-only")!;
    assert.deepEqual(evBi.executedCheckIds, ["chk-bi-sup"]);
    assert.equal(evBi.predicates.S, false);
    assert.equal(evBi.predicates.K, 0);
    assert.equal(evBi.measuredDataK, 0);
    assert.equal(evBi.primaryStatus, "untested");
    assert.equal(classifyLiveClaimBucket(evBi, proj, evaluated.checkFreshness), "untested");
    assert.equal(resolvePlainOutcomeTone(evBi, proj.checks, evaluated.checkFreshness), "not-tested");
    assert.equal(formatPlainOutcomeLabel(evBi, proj.checks, evaluated.checkFreshness), "Untested");

    // (d) True untested hypothesis (evidence: []) & failed-only check -> isHypothesisClaim === true.
    const evHyp = evaluated.claims.find((c) => c.claim.id === "clm-hyp")!;
    assert.deepEqual(evHyp.executedCheckIds, []);
    assert.equal(isHypothesisClaim(evHyp, proj.checks, evaluated.checkFreshness), true);
    assert.equal(resolvePlainOutcomeTone(evHyp, proj.checks, evaluated.checkFreshness), "not-tested");

    const evFailedOnly = evaluated.claims.find((c) => c.claim.id === "clm-failed-only")!;
    assert.deepEqual(evFailedOnly.executedCheckIds, []);
    assert.equal(isHypothesisClaim(evFailedOnly, proj.checks, evaluated.checkFreshness), true);

    // Markdown and HTML render "Needs data" when needsData is present (Row 8 > Row 9), and "Inconclusive" when absent.
    const md = renderDraftMarkdown(evaluated);
    const html = renderDraftHtml(evaluated);
    assert.ok(md.includes("### clm-inc — [Needs data]"));
    assert.ok(html.includes('pill-status-needs-data">Needs data<'));
    const mdNoNeeds = renderDraftMarkdown(incNoNeedsEval);
    const htmlNoNeeds = renderDraftHtml(incNoNeedsEval);
    assert.ok(mdNoNeeds.includes("### clm-inc — [Inconclusive]"));
    assert.ok(htmlNoNeeds.includes('pill-status-inconclusive">Inconclusive<'));

    // briefing.ts: newly added untested hypotheses do NOT inflate "Added N findings", and inconclusive counts as "1 inconclusive".
    const hypOnlyProj = makeBaseProject({ claims: [claimUntested] });
    const hypOnlyEval = evaluateProject(hypOnlyProj);
    const hypOnlyDiff = computeBriefingDiff(beforeEval, hypOnlyEval);
    const hypOnlySummary = formatCompactRunSummary(hypOnlyProj, hypOnlyEval, hypOnlyDiff, { mode: "single-run" });
    assert.equal(hypOnlySummary.includes("finding"), false, `Untested hypothesis must not count as finding: ${hypOnlySummary}`);
    assert.match(hypOnlySummary, /1 hypothesis/i);

    const incFullAutoSummary = formatCompactRunSummary(
      incNoNeedsProj,
      incNoNeedsEval,
      computeBriefingDiff(beforeEval, incNoNeedsEval),
      { mode: "full-auto", elapsedMs: 12_000 },
    );
    assert.match(incFullAutoSummary, /1 inconclusive/);
    assert.equal(incFullAutoSummary.includes("untested"), false);
    assert.equal(incFullAutoSummary.includes("needs data"), false);

    // Spec §2.3: when an inconclusive completed check carries needsData, Needs data (Row 8) takes precedence over Inconclusive (Row 9).
    const incWithNeedsProj = makeBaseProject({
      claims: [claimInconclusive],
      checks: { "chk-inc": chkInconclusive },
    });
    const incWithNeedsEval = evaluateProject(incWithNeedsProj);
    const incWithNeedsSummary = formatCompactRunSummary(
      incWithNeedsProj,
      incWithNeedsEval,
      computeBriefingDiff(beforeEval, incWithNeedsEval),
      { mode: "full-auto", elapsedMs: 12_000 },
    );
    assert.match(incWithNeedsSummary, /1 needs data/);
    assert.equal(incWithNeedsSummary.includes("inconclusive"), false);
  });

  test("getLinkedFindingIds unions explainsClaimId and relatedClaimIds, and store.ts validates & persists relatedClaimIds", async () => {
    // Union preserves order and deduplicates.
    assert.deepEqual(
      getLinkedFindingIds({ explainsClaimId: "clm-1", relatedClaimIds: ["clm-2", "clm-1", "clm-3"] }),
      ["clm-1", "clm-2", "clm-3"],
    );
    assert.deepEqual(getLinkedFindingIds({ relatedClaimIds: ["clm-2", "clm-2"] }), ["clm-2"]);
    assert.deepEqual(getLinkedFindingIds({}), []);

    const baseClaim: Claim = {
      id: "clm-hyp",
      text: "Hypothesis linked to multiple findings.",
      evidence: [],
      relatedClaimIds: ["clm-1", "clm-2"],
      authoredBy: { actor: "scientist" },
      createdAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
    };
    validateClaim(baseClaim);

    // Rejects invalid ID, self-reference, and duplicates on Claim.relatedClaimIds.
    assert.throws(() => validateClaim({ ...baseClaim, relatedClaimIds: ["BAD ID!"] }), /Invalid/);
    assert.throws(() => validateClaim({ ...baseClaim, relatedClaimIds: ["clm-hyp"] }), /cannot reference itself/);
    assert.throws(() => validateClaim({ ...baseClaim, relatedClaimIds: ["clm-1", "clm-1"] }), /duplicate/);

    // TrackedChange validation allows proposedRelatedClaimIds on add-claim / reword-claim and forbids on retire-claim.
    const validTrackedProj = makeBaseProject({
      claims: [baseClaim],
      trackedChanges: [
        {
          id: "chg-1",
          kind: "add-claim",
          claimId: "clm-new",
          proposedText: "New hypothesis.",
          proposedRelatedClaimIds: ["clm-1", "clm-2"],
          reason: "Connects two findings.",
          status: "pending",
          authoredBy: { actor: "agent" },
          createdAt: "2026-12-20T00:00:00Z",
        },
      ],
    });
    validateProject(validTrackedProj);

    assert.throws(
      () =>
        validateProject(
          makeBaseProject({
            trackedChanges: [
              {
                id: "chg-bad",
                kind: "retire-claim",
                claimId: "clm-1",
                proposedRelatedClaimIds: ["clm-2"],
                reason: "Invalid field on retire-claim.",
                status: "pending",
                authoredBy: { actor: "agent" },
                createdAt: "2026-12-20T00:00:00Z",
              },
            ],
          }),
        ),
      /must not specify proposedRelatedClaimIds/,
    );

    // Round-trip persistence tolerates retired (or absent) target IDs on read!
    const dir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-related-claims-"));
    try {
      const retiredFinding: Claim = {
        id: "clm-1",
        text: "Retired finding.",
        evidence: [],
        retiredAt: "2026-12-20T01:00:00Z",
        retiredReason: "Dismissed by scientist.",
        retiredKind: "dismissed",
        authoredBy: { actor: "scientist" },
        createdAt: "2026-12-20T00:00:00Z",
        updatedAt: "2026-12-20T01:00:00Z",
      };
      await createProjectFolder(dir, {
        id: "proj-related",
        title: "Related Claims Test",
        question: "Q?",
        claims: [retiredFinding, baseClaim],
      });
      const reloaded = await readProject(dir);
      const loadedHyp = reloaded.claims.find((c) => c.id === "clm-hyp");
      assert.deepEqual(loadedHyp?.relatedClaimIds, ["clm-1", "clm-2"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("inconclusive passage check leaves untested claim in Hypotheses while inconclusive data check promotes to Findings", () => {
    const chkInconclusivePassage: Check = {
      id: "chk-pass-inc",
      kind: "passage",
      title: "Neutral background quote",
      role: "context",
      verdict: "inconclusive",
      summary: "Paper mentions the pathway without measuring this effect.",
      dataUnit: {
        unitIds: [],
        inputHashes: ["p".repeat(64)],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: {},
      },
      declaredInputs: ["paper.pdf"],
      passage: {
        sourceFile: "paper.pdf",
        sourceHash: "p".repeat(64),
        page: 1,
        quote: "Pathway activity varies across conditions.",
      },
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-20T00:00:00Z",
    };

    const chkSupportingPassage: Check = {
      ...chkInconclusivePassage,
      id: "chk-pass-sup",
      title: "Supporting quote",
      verdict: "supports",
      summary: "Paper directly reports increased growth.",
    };

    const chkInconclusiveData = makeDataCheck("chk-data-inc", {
      verdict: "inconclusive",
      summary: "Underpowered assay.",
      result: {
        verdict: "inconclusive",
        summary: "Underpowered assay.",
        metrics: { delta: 0.1 },
      },
    });

    const claimIncPassage: Claim = {
      id: "clm-inc-passage-only",
      text: "Hypothesis with only an inconclusive background passage.",
      evidence: [{ checkId: "chk-pass-inc", role: "context" }],
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
    };

    const claimIncData: Claim = {
      id: "clm-inc-data",
      text: "Claim with an executed inconclusive data check.",
      evidence: [{ checkId: "chk-data-inc", role: "primary" }],
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
    };

    const claimSupPassage: Claim = {
      id: "clm-sup-passage",
      text: "Claim with a primary supporting passage.",
      evidence: [{ checkId: "chk-pass-sup", role: "primary" }],
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
    };

    const claimCtxPassage: Claim = {
      id: "clm-ctx-passage",
      text: "Claim with only a context passage.",
      evidence: [{ checkId: "chk-pass-sup", role: "context" }],
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
    };

    const proj = makeBaseProject({
      claims: [claimIncPassage, claimIncData, claimSupPassage, claimCtxPassage],
      checks: {
        "chk-pass-inc": chkInconclusivePassage,
        "chk-pass-sup": chkSupportingPassage,
        "chk-data-inc": chkInconclusiveData,
      },
    });

    const evaluated = evaluateProject(proj);
    const evIncPassage = evaluated.claims.find((c) => c.claim.id === "clm-inc-passage-only")!;
    assert.deepEqual(evIncPassage.executedCheckIds, []);
    assert.equal(isHypothesisClaim(evIncPassage, proj.checks, evaluated.checkFreshness), true);
    assert.equal(resolvePlainOutcomeTone(evIncPassage, proj.checks, evaluated.checkFreshness), "not-tested");

    const evIncData = evaluated.claims.find((c) => c.claim.id === "clm-inc-data")!;
    assert.deepEqual(evIncData.executedCheckIds, ["chk-data-inc"]);
    assert.equal(isHypothesisClaim(evIncData, proj.checks, evaluated.checkFreshness), false);
    assert.equal(resolvePlainOutcomeTone(evIncData, proj.checks, evaluated.checkFreshness), "inconclusive");

    const evSupPassage = evaluated.claims.find((c) => c.claim.id === "clm-sup-passage")!;
    assert.deepEqual(evSupPassage.executedCheckIds, ["chk-pass-sup"]);
    assert.equal(isHypothesisClaim(evSupPassage, proj.checks, evaluated.checkFreshness), false);
    assert.equal(resolvePlainOutcomeTone(evSupPassage, proj.checks, evaluated.checkFreshness), "reported");

    // Auxiliary context-only passage does NOT confer Reported (stays not-tested/untested).
    const evCtxPassage = evaluated.claims.find((c) => c.claim.id === "clm-ctx-passage")!;
    assert.equal(evCtxPassage.supportingPassageCheckIds, undefined);
    assert.equal(resolvePlainOutcomeTone(evCtxPassage, proj.checks, evaluated.checkFreshness), "not-tested");

    // Primary-passage Reported claims in briefing.json must say "Reported in linked papers",
    // NOT "Completed checks did not establish a clear direction".
    const diff = computeBriefingDiff(evaluated, evaluated);
    const briefing = buildPersistedBriefing(evaluated, evaluated, diff, { mode: "single-run" });
    const supPassageBriefing = briefing.whatHeld.find((item) => item.claimId === "clm-sup-passage");
    assert.ok(supPassageBriefing, "Expected primary Reported claim in whatHeld");
    assert.match(supPassageBriefing.summary, /Reported in linked papers; not yet tested against raw data/);
    assert.equal(supPassageBriefing.summary.includes("did not establish a clear direction"), false);
  });

  test("T1 v1.4: tabular-format sniffing, header normalization, sentinels, and content-based file-kind classification", () => {
    // Delimiter sniffing respects RFC-4180 quotes across comma, tab, and semicolon.
    assert.equal(sniffTabularDelimiter('a;b;c\n"1,2";3;4\n"5,6";7;8\n', "european.csv"), ";");
    assert.equal(sniffTabularDelimiter("a\tb\tc\n1,0\t2,0\t3,0\n4,0\t5,0\t6,0\n", "data.csv"), "\t");
    assert.equal(sniffTabularDelimiter('a,b,c\n"x;y",1,2\n"z;w",3,4\n', "standard.csv"), ",");
    assert.deepEqual(parseTabularRecords('a;b\n"1;2";3\n', ";"), [["a", "b"], ["1;2", "3"]]);

    // Canonical header normalization: leading/empty unnamed index -> __unnamed_0; duplicates -> col, col__2, col__3.
    assert.deepEqual(
      normalizeTabularHeaders(["", "value", "value", "  ", "value"]),
      ["__unnamed_0", "value", "value__2", "__unnamed_3", "value__3"],
    );

    // Missing-value sentinels: "None" is a valid categorical group label (NOT a general missing sentinel),
    // while numeric parsing still treats "None" as non-numeric/missing.
    for (const s of ["", "NA", "N/A", "NaN", "null", "."]) {
      assert.equal(isMissingValueSentinel(s), true, `Expected sentinel "${s}"`);
      assert.equal(isNumericMissingValueSentinel(s), true, `Expected numeric sentinel "${s}"`);
      assert.equal(isNumericCell(s), false);
    }
    assert.equal(isMissingValueSentinel("None"), false, '"None" must remain a valid categorical group label');
    assert.equal(isMissingValueSentinel("none"), false, '"none" must remain a valid categorical group label');
    assert.equal(isNumericMissingValueSentinel("None"), true);
    assert.equal(isNumericCell("None"), false);
    assert.equal(isMissingValueSentinel("42.5"), false);
    assert.equal(isNumericCell("42.5"), true);

    // SF Tables & labels: "None" treatment arm survives profiling & CheckDesign validation.
    const noneArmCsv = "id,treatment,response\nS1,None,1.2\nS2,None,1.4\nS3,Drug,5.1\nS4,Drug,5.3\nS5,Drug,None\n";
    const noneProfile = profileCsvText("none-arm.csv", noneArmCsv);
    const treatmentCol = noneProfile.columns.find((c) => c.name === "treatment")!;
    const responseCol = noneProfile.columns.find((c) => c.name === "response")!;
    assert.ok(treatmentCol.distinctValues?.includes("None"), 'treatment column must retain "None" group label');
    assert.equal(treatmentCol.distinctCount, 2);
    assert.equal(responseCol.numericFraction, 1, 'numeric column should ignore "None" in numericFraction denominator');
    assert.doesNotThrow(() =>
      validateCheckDesignAgainstCsv(
        {
          input_csv: "none-arm.csv",
          value_column: "response",
          comparison: { kind: "two-group", condition_column: "treatment", group_a: "Drug", group_b: "None" },
        },
        noneProfile,
      ),
    );
    // Reject non-decimal radix literals (0x/0b/0o) for parity with Python float().
    for (const nonDec of ["0x10", "0XFF", "-0x10", "0b101", "0B101", "0o77", "0O77"]) {
      assert.equal(isNumericCell(nonDec), false, `Expected non-decimal "${nonDec}" to be rejected`);
      assert.equal(parseNumericCell(nonDec), null, `Expected parseNumericCell("${nonDec}") === null`);
    }

    // Content-based file-kind classification (never trusts filename alone!).
    assert.equal(classifyInputFileKind("disguised.csv", "%PDF-1.7\n1 0 obj\n"), "pdf");
    assert.equal(classifyInputFileKind("disguised.csv", "# Lab notes\nThese are markdown notes, not data.\n"), "notes");
    assert.equal(classifyInputFileKind("counts.txt", "sample_id\tgroup\tvalue\nS1\tA\t1.2\nS2\tB\t3.4\n"), "tabular");
    assert.equal(classifyInputFileKind("notes.md", "# Summary\nNo table here.\n"), "notes");
    assert.equal(classifyInputFileKind("matrix.parquet", new Uint8Array([0x50, 0x41, 0x52, 0x31, 0x00, 0x01])), "binary-data");
    assert.equal(classifyInputFileKind("data.json", '{"rows":[{"a":1}]}'), "binary-data");
    // MF #4: Real content validation for bio/structured data formats (prose & empty JSON are NOT binary-data).
    assert.equal(classifyInputFileKind("empty.json", "[]"), "other");
    assert.equal(classifyInputFileKind("empty-obj.json", "{}"), "other");
    assert.equal(classifyInputFileKind("prose.json", '{"note":"just prose text"}'), "other");
    assert.equal(classifyInputFileKind("valid.jsonl", '{"id":"S1","val":1.2}\n{"id":"S2","val":3.4}\n'), "binary-data");
    assert.equal(classifyInputFileKind("prose.jsonl", "not json at all\n"), "other");
    assert.equal(classifyInputFileKind("variants.vcf", "##fileformat=VCFv4.2\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\nchr1\t100\t.\tA\tG\t99\tPASS\t.\n"), "binary-data");
    assert.equal(classifyInputFileKind("prose.vcf", "Just some prose about variants.\n"), "other");
    assert.equal(classifyInputFileKind("regions.bed", "track name=peaks\nchr1\t100\t250\tpeak1\n"), "binary-data");
    assert.equal(classifyInputFileKind("bad-coords.bed", "chr1\t250\t100\n"), "other");
    assert.equal(classifyInputFileKind("prose.bed", "Plain English notes saved as a bed file.\n"), "other");
    assert.equal(classifyInputFileKind("seqs.fasta", ">seq1 description\nACGTACGTNN\nTGCA\n"), "binary-data");
    assert.equal(classifyInputFileKind("prose.fasta", ">header\nThis is a normal English sentence.\n"), "other");
    assert.equal(classifyInputFileKind("reads.fastq", "@read1\nACGT\n+\nIIII\n"), "binary-data");
    assert.equal(classifyInputFileKind("prose.fastq", "@read1\nACGT\n+\nII\n"), "other");
    assert.equal(classifyInputFileKind("fake.parquet", new TextEncoder().encode("Just English prose saved as parquet.\n")), "other");

    // MF #11a & MF #1d (Real data accepted):
    // 1. Wide > 72 KiB TSV genuinely truncated at 64 KiB (8+ full rows + partial trailing row) -> "tabular".
    const wideCols = Array.from({ length: 1200 }, (_, i) => `c${String(i).padStart(4, "0")}`);
    const wideHeader = wideCols.join("\t");
    const wideDataRow = wideCols.map((_, i) => String(i % 97).padStart(5, "0")).join("\t");
    const fullWideTsv = [wideHeader, ...Array.from({ length: 12 }, () => wideDataRow)].join("\n") + "\n";
    const fullWideBytes = new TextEncoder().encode(fullWideTsv);
    assert.ok(fullWideBytes.byteLength > 72 * 1024, `Wide fixture must exceed 72 KiB (got ${fullWideBytes.byteLength})`);
    const truncated64kBytes = fullWideBytes.subarray(0, 64 * 1024);
    assert.equal(classifyInputFileKind("wide.tsv", truncated64kBytes, { wasTruncated: true }), "tabular");
    assert.equal(classifyInputFileKind("wide.tsv", fullWideTsv.slice(0, 64 * 1024), { wasTruncated: true }), "tabular");
    assert.equal(classifyInputFileKind("wide.tsv", fullWideTsv.slice(0, 20_000), { wasTruncated: true }), "tabular");

    // 2. featureCounts output starting with `# ` comment line followed by TSV table -> "tabular".
    const featureCountsTsv = [
      '# Program:featureCounts v2.0.1; Command:"featureCounts -a genes.gtf -o counts.txt s1.bam s2.bam"',
      "Geneid\tChr\tStart\tEnd\tStrand\tLength\ts1.bam\ts2.bam",
      "ENSG0001\tchr1\t100\t200\t+\t100\t42\t55",
      "ENSG0002\tchr1\t300\t500\t-\t200\t18\t27",
    ].join("\n");
    assert.equal(classifyInputFileKind("counts.txt", featureCountsTsv), "tabular");
    assert.equal(classifyInputFileKind("counts.tsv", featureCountsTsv), "tabular");

    // 3. 200-line / 64 KiB truncated FASTA ending on a `>` header line -> "binary-data".
    const fastaLines: string[] = [];
    for (let i = 1; i <= 100; i += 1) {
      fastaLines.push(`>seq${i}`);
      if (i < 100) {
        fastaLines.push("ACGTACGTACGTACGT");
      }
    }
    // 99 complete records (198 lines) + 199th line is trailing `>seq100`; add one more seq line to hit 200th line `>seq100`
    const fasta200 = [
      ">seq0",
      "ACGTACGT",
      ...fastaLines,
    ].join("\n");
    assert.equal(fasta200.split("\n").length, 201);
    assert.equal(classifyInputFileKind("seqs.fasta", fasta200), "binary-data");
    assert.equal(classifyInputFileKind("seqs.fa", ">seq1\nACGTACGT\n>seq2", { wasTruncated: true }), "binary-data");

    // MF #11b (Prose & garbage binary rejected):
    // 1. 1-column prose saved as .csv -> "notes" (NOT "tabular").
    assert.equal(classifyInputFileKind("notes.csv", "Conclusion\nThere was no evidence of improvement.\n"), "notes");
    // 2. Two prose sentences with one comma each saved as .txt -> "notes" (NOT "tabular").
    assert.equal(
      classifyInputFileKind("notes.txt", "In this study, we tested drug A.\nHowever, no effect was seen.\n"),
      "notes",
    );
    // 3. Fake .mzml/.mzxml with generic <?xml> -> "other"; real <mzML>/<indexedmzML> -> "binary-data".
    assert.equal(classifyInputFileKind("fake.mzml", '<?xml version="1.0"?><notes>Not mass spec</notes>\n'), "other");
    assert.equal(classifyInputFileKind("fake.mzxml", '<?xml version="1.0"?><doc>hello</doc>\n'), "other");
    assert.equal(
      classifyInputFileKind("real.mzml", '<?xml version="1.0"?><indexedmzML xmlns="http://psi.hupo.org/ms/mzml"></indexedmzML>'),
      "binary-data",
    );
    assert.equal(
      classifyInputFileKind("real.mzxml", '<?xml version="1.0"?><mzXML xmlns="http://sashimi.sourceforge.net/schema_revision/mzXML_3.2"></mzXML>'),
      "binary-data",
    );
    // 4. Random/garbage binary bytes saved with binary extensions -> "other"; valid magic bytes -> "binary-data".
    const garbageBin = new Uint8Array([0x00, 0xff, 0xde, 0xad, 0xbe, 0xef, 0x12, 0x34, 0x56, 0x78]);
    for (const ext of [".parquet", ".xlsx", ".xls", ".ods", ".h5", ".hdf5", ".bam", ".cram", ".npy", ".npz", ".feather", ".arrow", ".rds", ".rdata"]) {
      assert.equal(classifyInputFileKind(`garbage${ext}`, garbageBin), "other", `Expected garbage${ext} -> other`);
    }
    assert.equal(classifyInputFileKind("sheet.xlsx", new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])), "binary-data");
    assert.equal(classifyInputFileKind("legacy.xls", new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1])), "binary-data");
    assert.equal(classifyInputFileKind("matrix.h5", new Uint8Array([0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a])), "binary-data");
    assert.equal(classifyInputFileKind("reads.bam", new Uint8Array([0x1f, 0x8b, 0x08, 0x04, 0x00, 0x00])), "binary-data");
    assert.equal(classifyInputFileKind("wrong-magic.parquet", new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])), "other");
  });

  test("T1 v1.4: unified claim-buckets, answerStaleReason, shared-boundary override, original exported figures, and exploratory predictions", () => {
    const chk1 = makeDataCheck("chk-d1", {
      declaredInputs: ["c1.csv"],
      dataUnit: { unitIds: ["A1", "A2"], unitKind: "global", unitColumn: "pid", inputHashes: ["1".repeat(64)], derivedFromHashes: [], cohortIds: ["c1"], rowFingerprintCounts: { r1: 1 } },
      lastRun: { ...makeDataCheck("chk-d1").lastRun!, inputHashes: { "c1.csv": "1".repeat(64) } },
    });
    const chk2 = makeDataCheck("chk-d2", {
      role: "replication",
      declaredInputs: ["c2.csv"],
      dataUnit: { unitIds: ["B1", "B2"], unitKind: "global", unitColumn: "pid", inputHashes: ["2".repeat(64)], derivedFromHashes: [], cohortIds: ["c2"], rowFingerprintCounts: { r2: 1 } },
      lastRun: { ...makeDataCheck("chk-d2").lastRun!, inputHashes: { "c2.csv": "2".repeat(64) } },
    });
    const chkBiPass = makeDataCheck("chk-bi-ok", {
      role: "break-it",
      verdict: "supports",
      targetCheckId: "chk-d1",
      declaredInputs: ["c1.csv"],
      dataUnit: chk1.dataUnit,
      lastRun: { ...makeDataCheck("chk-bi-ok").lastRun!, inputHashes: { "c1.csv": "1".repeat(64) } },
    });
    const chkBiFragile = makeDataCheck("chk-bi-frag", { role: "break-it", verdict: "fragile", result: { verdict: "fragile", summary: "Cutoff sensitive", metrics: {} } });
    const chkContra = makeDataCheck("chk-con", { verdict: "contradicts", result: { verdict: "contradicts", summary: "Opposite sign", metrics: {} } });
    const chkStale = makeDataCheck("chk-st", { verdict: "stale" });
    const chkInc = makeDataCheck("chk-inc", { verdict: "inconclusive", result: { verdict: "inconclusive", summary: "Flat", metrics: {} } });
    const chkPaperA: Check = {
      id: "chk-pa",
      kind: "passage",
      title: "Paper A",
      role: "primary",
      verdict: "supports",
      summary: "Paper A supports.",
      dataUnit: { unitIds: [], inputHashes: ["a".repeat(64)], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      declaredInputs: ["paper-a.pdf"],
      passage: { sourceFile: "paper-a.pdf", sourceHash: "a".repeat(64), page: 1, quote: "Supports." },
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-20T00:00:00Z",
    };
    const chkPaperB: Check = {
      id: "chk-pb",
      kind: "passage",
      title: "Paper B",
      role: "replication",
      verdict: "contradicts",
      summary: "Paper B contradicts.",
      dataUnit: { unitIds: [], inputHashes: ["b".repeat(64)], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      declaredInputs: ["paper-b.pdf"],
      passage: { sourceFile: "paper-b.pdf", sourceHash: "b".repeat(64), page: 2, quote: "Contradicts." },
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-20T00:00:00Z",
    };

    const baseClaim = (id: string, overrides: Partial<Claim>): Claim => ({
      id,
      text: `Claim ${id}`,
      evidence: [],
      authoredBy: { actor: "scientist" },
      createdAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
      ...overrides,
    });

    const allBucketsProj = makeBaseProject({
      requireBreakItForReplication: true,
      sourceSamplingRecords: {
        "c1.csv": { sourceFile: "c1.csv", sourceHash: "1".repeat(64), sampledPopulation: "Pop 1", sampleIdSystem: "pid", sampleIdColumn: "pid", cohortId: "c1", confirmedBy: "scientist", confirmedAt: "2026-12-20T00:00:00Z" },
        "c2.csv": { sourceFile: "c2.csv", sourceHash: "2".repeat(64), sampledPopulation: "Pop 2", sampleIdSystem: "pid", sampleIdColumn: "pid", cohortId: "c2", confirmedBy: "scientist", confirmedAt: "2026-12-20T00:00:00Z" },
      },
      checks: {
        "chk-d1": chk1,
        "chk-d2": chk2,
        "chk-bi-ok": chkBiPass,
        "chk-bi-frag": chkBiFragile,
        "chk-con": chkContra,
        "chk-st": chkStale,
        "chk-inc": chkInc,
        "chk-pa": chkPaperA,
        "chk-pb": chkPaperB,
      },
      claims: [
        baseClaim("c-rep", { evidence: [{ checkId: "chk-d1", role: "primary" }, { checkId: "chk-d2", role: "replication" }, { checkId: "chk-bi-ok", role: "break-it" }] }),
        baseClaim("c-sup", { evidence: [{ checkId: "chk-d1", role: "primary" }] }),
        baseClaim("c-rpt", { evidence: [{ checkId: "chk-pa", role: "primary" }] }),
        baseClaim("c-frg", { evidence: [{ checkId: "chk-d1", role: "primary" }, { checkId: "chk-bi-frag", role: "break-it" }] }),
        baseClaim("c-rej", { evidence: [{ checkId: "chk-con", role: "primary" }] }),
        baseClaim("c-rer", { evidence: [{ checkId: "chk-st", role: "primary" }] }),
        baseClaim("c-cnf", { evidence: [{ checkId: "chk-d1", role: "primary" }], textEditedAfterEvidenceAt: "2026-12-21T00:00:00Z" }),
        baseClaim("c-dis", { evidence: [{ checkId: "chk-pa", role: "primary" }, { checkId: "chk-pb", role: "replication" }] }),
        baseClaim("c-nda", { needsData: "Missing baseline assay" }),
        baseClaim("c-inc", { evidence: [{ checkId: "chk-inc", role: "primary" }] }),
        baseClaim("c-unt", {}),
      ],
    });

    const evalAll = evaluateProject(allBucketsProj);
    const counts = countLiveClaimBuckets(evalAll.claims, allBucketsProj, evalAll.checkFreshness);
    for (const bucket of DISPLAY_CLAIM_BUCKETS) {
      assert.equal(counts[bucket], 1, `Expected count 1 for bucket "${bucket}", got ${counts[bucket]}`);
    }
    const totalCounted = Object.values(counts).reduce((a, b) => a + b, 0);
    assert.equal(totalCounted, allBucketsProj.claims.length);

    // Confirming exact wording clears needsConfirmation -> supported.
    const cnfClaim = allBucketsProj.claims.find((c) => c.id === "c-cnf")!;
    const basis = computeClaimWordingBasis(cnfClaim, allBucketsProj.checks);
    const confirmedEval = evaluateProject({
      ...allBucketsProj,
      claims: allBucketsProj.claims.map((c) => (c.id === "c-cnf" ? { ...c, wordingConfirmedBasis: basis } : c)),
    });
    assert.equal(
      classifyLiveClaimBucket(confirmedEval.claims.find((c) => c.claim.id === "c-cnf")!, allBucketsProj, confirmedEval.checkFreshness),
      "supported",
    );

    // answerStaleReason marks Answer stale even on missing or legacy unprefixed answerBasis!
    assert.equal(
      isQuestionAnswerBasisStale(evalAll, {
        id: "q-1",
        text: "Q",
        answerSummary: "Old answer",
        answerStaleReason: "dismissed",
        createdAt: "2026-12-20T00:00:00Z",
        updatedAt: "2026-12-20T00:00:00Z",
      }),
      true,
    );
    assert.equal(
      isQuestionAnswerBasisStale(evalAll, {
        id: "q-1",
        text: "Q",
        answerSummary: "Old answer",
        answerBasis: "legacy-unprefixed-hash",
        answerStaleReason: "source-removed",
        createdAt: "2026-12-20T00:00:00Z",
        updatedAt: "2026-12-20T00:00:00Z",
      }),
      true,
    );

    // sharedBoundaryValues passed into hasOverridingPrimaryOrReplicationDataVerdict prevents boundary tie from overriding Papers disagree!
    const chkBoundary = makeDataCheck("chk-bnd", {
      result: { verdict: "supports", summary: "Boundary 0", metrics: { d: 0 }, intervals: { d: { low: 0, high: 0 } } },
    });
    const rivalPos = baseClaim("c-rpos", {
      competingGroupId: "grp-b",
      evidence: [
        { checkId: "chk-pa", role: "primary" },
        { checkId: "chk-pb", role: "replication" },
        { checkId: "chk-bnd", role: "primary", predicts: { metric: "d", low: 0, high: null } },
      ],
    });
    const rivalNeg = baseClaim("c-rneg", {
      competingGroupId: "grp-b",
      evidence: [{ checkId: "chk-bnd", role: "primary", predicts: { metric: "d", low: null, high: 0 } }],
    });
    const bndProj = makeBaseProject({
      claims: [rivalPos, rivalNeg],
      checks: { "chk-pa": chkPaperA, "chk-pb": chkPaperB, "chk-bnd": chkBoundary },
    });
    const bndEval = evaluateProject(bndProj);
    const evRivalPos = bndEval.claims.find((c) => c.claim.id === "c-rpos")!;
    assert.equal(
      hasOverridingPrimaryOrReplicationDataVerdict(evRivalPos, bndProj.checks, bndEval.checkFreshness, bndProj.claims),
      false,
    );
    assert.equal(evRivalPos.hasPapersDisagree, true);
    assert.equal(classifyLiveClaimBucket(evRivalPos, bndProj, bndEval.checkFreshness), "papersDisagree");

    // Embedded exported figures are labeled "Original exported figure" and predictions are labeled exploratory.
    const mdWithPred = renderDraftMarkdown(bndEval);
    assert.ok(mdWithPred.includes("exploratory prediction"));
    const htmlWithFig = renderDraftHtml(bndEval, {
      embeddedFigures: { "chk-bnd": '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>' },
    });
    assert.ok(htmlWithFig.includes("Original exported figure"));
    assert.ok(htmlWithFig.includes("Exploratory prediction"));

    // Orthogonal warning label uses "needs rerun" (not "stale") when T=true on a contradicted claim.
    const chkContraFresh = makeDataCheck("chk-cf", {
      verdict: "contradicts",
      result: { verdict: "contradicts", summary: "Contradicts claim", metrics: { d: -1 } },
    });
    const chkStaleCore = makeDataCheck("chk-sc", { verdict: "stale" });
    const orthoProj = makeBaseProject({
      claims: [
        baseClaim("c-ortho-stale", {
          evidence: [
            { checkId: "chk-cf", role: "primary" },
            { checkId: "chk-sc", role: "replication" },
          ],
        }),
      ],
      checks: { "chk-cf": chkContraFresh, "chk-sc": chkStaleCore },
    });
    const orthoEval = evaluateProject(orthoProj);
    assert.equal(orthoEval.claims[0]?.primaryStatus, "contradicted");
    assert.equal(orthoEval.claims[0]?.predicates.T, true);
    const orthoMd = renderDraftMarkdown(orthoEval);
    const orthoHtml = renderDraftHtml(orthoEval);
    assert.ok(orthoMd.includes("[needs rerun]"), `Expected [needs rerun] in markdown:\n${orthoMd}`);
    assert.equal(orthoMd.includes("[stale]"), false);
    assert.ok(orthoHtml.includes('<span class="pill pill-tone-warn">needs rerun</span>'));
    assert.equal(orthoHtml.includes('<span class="pill pill-tone-warn">stale</span>'), false);
  });

  test("Duo R4 Tabular Format (MF #1a-h & SF Tabular): featureCounts, R row names, abbreviated headers, >64 KiB wide matrix, Windows-1252, .gz, 1-col numeric, plate reader title, semicolon prose, BED/DTA/long-read FASTQ", async () => {
    const tmpDir = await mkdtemp(path.join(tmpdir(), "deep-dive-r4-tabular-"));
    try {
      // MF #1a: Leading `#` comment lines (up to 200 lines) skipped so Geneid is the true header across
      // classification, prepareTabularText, profileCsvFile, and extractCsvDataUnit.
      const featureCountsManyComments = [
        '# Program:featureCounts v2.0.1; Command:"featureCounts -a genes.gtf -o counts.txt s1.bam s2.bam"',
        ...Array.from({ length: 120 }, (_, i) => `# meta_comment_${i}: key=val; extra=1`),
        "Geneid\tChr\tStart\tEnd\tStrand\tLength\ts1.bam\ts2.bam",
        "ENSG0001\tchr1\t100\t200\t+\t100\t42\t55",
        "ENSG0002\tchr1\t300\t500\t-\t200\t18\t27",
      ].join("\n") + "\n";
      const fcPath = path.join(tmpDir, "counts.txt");
      await writeFile(fcPath, featureCountsManyComments, "utf8");
      assert.equal(await classifyInputFileFromPath(fcPath), "tabular");
      const fcPrepared = prepareTabularText(featureCountsManyComments, "counts.txt");
      assert.equal(fcPrepared.delimiter, "\t");
      assert.equal(fcPrepared.headers[0], "Geneid");
      assert.equal(fcPrepared.skippedPreambleLines, 121);
      const fcProfile = await profileCsvFile(fcPath);
      assert.equal(fcProfile.columns[0]?.name, "Geneid");
      assert.equal(fcProfile.rowCount, 2);
      const fcUnit = await extractCsvDataUnit(fcPath, { sampleIdColumn: "Geneid", sourceFile: "counts.txt" });
      assert.deepEqual(fcUnit.unitIds, ["ENSG0001", "ENSG0002"]);

      // MF #1b: R write.table row names (header 1 field shorter than data rows) -> tabular with "__row_name".
      const rTableTsv = [
        '"ctrl_1"\t"ctrl_2"\t"treat_1"',
        '"GeneA"\t12\t15\t42',
        '"GeneB"\t8\t9\t31',
      ].join("\n") + "\n";
      assert.equal(classifyInputFileKind("r_counts.tsv", rTableTsv), "tabular");
      const rPrepared = prepareTabularText(rTableTsv, "r_counts.tsv");
      assert.equal(rPrepared.hasRRowNames, true);
      assert.deepEqual(rPrepared.headers, ["__row_name", "ctrl_1", "ctrl_2", "treat_1"]);
      const rPath = path.join(tmpDir, "r_counts.tsv");
      await writeFile(rPath, rTableTsv, "utf8");
      const rProfile = await profileCsvFile(rPath);
      assert.deepEqual(rProfile.columns.map((c) => c.name), ["__row_name", "ctrl_1", "ctrl_2", "treat_1"]);
      const rUnit = await extractCsvDataUnit(rPath, { sampleIdColumn: "__row_name", sourceFile: "r_counts.tsv" });
      assert.deepEqual(rUnit.unitIds, ["GeneA", "GeneB"]);
      // 1-column R write.table ("value"\n"GeneA"\t12\n"GeneB"\t8\n) also works!
      const rOneColTsv = '"value"\n"GeneA"\t12\n"GeneB"\t8\n';
      assert.equal(classifyInputFileKind("r_one.tsv", rOneColTsv), "tabular");
      assert.deepEqual(prepareTabularText(rOneColTsv, "r_one.tsv").headers, ["__row_name", "value"]);

      // MF #1c: Abbreviated headers ("Sample No.,Mean,Std. Dev.") accepted with numeric data,
      // while prose sentences (single-col, comma, and semicolon) are rejected!
      const abbrevCsv = "Sample No.,Mean,Std. Dev.,Wt. (g)\nS1,12.4,1.1,5.2\nS2,15.8,0.9,6.1\n";
      assert.equal(classifyInputFileKind("summary.csv", abbrevCsv), "tabular");
      assert.equal(classifyInputFileKind("prose1.csv", "Conclusion\nThere was no evidence of improvement.\n"), "notes");
      assert.equal(
        classifyInputFileKind("prose2.txt", "In this study, we tested drug A.\nHowever, no effect was seen.\n"),
        "notes",
      );
      // SF Tabular: Reject short notes/prose containing semicolons.
      assert.equal(
        classifyInputFileKind(
          "semi-prose.txt",
          "We tested drug A; no toxicity was observed.\nWe repeated the assay; results were identical.\n",
        ),
        "notes",
      );
      assert.equal(
        classifyInputFileKind(
          "semi-notes.txt",
          "Note on run 1; sample degraded during thaw\nNote on run 2; repeated with fresh aliquot\n",
        ),
        "notes",
      );

      // MF #1d: Wide matrix where header + row 1 exceeds 64 KiB -> classifyInputFileFromPath expands up to 2 MiB!
      const ultraWideCols = Array.from({ length: 4500 }, (_, i) => `GENE_${String(i).padStart(5, "0")}_EXPR`);
      const ultraWideHeader = ultraWideCols.join("\t");
      assert.ok(Buffer.byteLength(ultraWideHeader, "utf8") > 68 * 1024);
      const ultraWideRow = ultraWideCols.map((_, i) => String((i % 50) + 1)).join("\t");
      const ultraWidePath = path.join(tmpDir, "ultra-wide.tsv");
      await writeFile(ultraWidePath, `${ultraWideHeader}\n${ultraWideRow}\n${ultraWideRow}\n`, "utf8");
      assert.equal(await classifyInputFileFromPath(ultraWidePath), "tabular");

      // MF #1e: Windows-1252 CSV with µ (0xb5) and ° (0xb0) in headers -> "tabular" (NOT "other")!
      const win1252Bytes = Buffer.concat([
        Buffer.from("Sample,Conc (", "ascii"),
        Buffer.from([0xb5]),
        Buffer.from("M),Temp (", "ascii"),
        Buffer.from([0xb0]),
        Buffer.from("C)\nS1,10.5,37.0\nS2,20.2,37.5\n", "ascii"),
      ]);
      const decodedWin = decodeTextBufferWithFallback(win1252Bytes);
      assert.equal(decodedWin?.encoding, "windows-1252");
      assert.ok(decodedWin?.text.includes("µM") && decodedWin?.text.includes("°C"));
      assert.equal(classifyInputFileKind("excel_export.csv", win1252Bytes), "tabular");
      const winPath = path.join(tmpDir, "excel_export.csv");
      await writeFile(winPath, win1252Bytes);
      assert.equal(await classifyInputFileFromPath(winPath), "tabular");
      const winProfile = await profileCsvFile(winPath);
      assert.deepEqual(winProfile.columns.map((c) => c.name), ["Sample", "Conc (µM)", "Temp (°C)"]);
      const winUnit = await extractCsvDataUnit(winPath, { sampleIdColumn: "Sample", sourceFile: "excel_export.csv" });
      assert.deepEqual(winUnit.unitIds, ["S1", "S2"]);

      // MF #1f: Compressed GEO `..._counts.txt.gz` and bio `.gz` files!
      const geoCountsText = "Geneid\tS1\tS2\nENSG1\t10\t20\nENSG2\t30\t40\n";
      const geoGzBytes = gzipSync(Buffer.from(geoCountsText, "utf8"));
      const geoGzPath = path.join(tmpDir, "GSE12345_counts.txt.gz");
      await writeFile(geoGzPath, geoGzBytes);
      assert.equal(classifyInputFileKind("GSE12345_counts.txt.gz", geoGzBytes), "tabular");
      assert.equal(await classifyInputFileFromPath(geoGzPath), "tabular");
      const geoProfile = await profileCsvFile(geoGzPath);
      assert.deepEqual(geoProfile.columns.map((c) => c.name), ["Geneid", "S1", "S2"]);
      const geoUnit = await extractCsvDataUnit(geoGzPath, { sampleIdColumn: "Geneid", sourceFile: "GSE12345_counts.txt.gz" });
      assert.deepEqual(geoUnit.unitIds, ["ENSG1", "ENSG2"]);
      // Truncated gzip prefix still classifies cleanly without crashing!
      const bigGeoText = "Geneid\tS1\tS2\n" + Array.from({ length: 4000 }, (_, i) => `G${i}\t${i}\t${i * 2}`).join("\n") + "\n";
      const bigGeoGz = gzipSync(Buffer.from(bigGeoText, "utf8"));
      assert.equal(classifyInputFileKind("big_counts.tsv.gz", bigGeoGz.subarray(0, 512), { wasTruncated: true }), "tabular");
      // Compressed prose .txt.gz -> "notes" (not "tabular"), fake non-gzip .txt.gz -> "other".
      assert.equal(classifyInputFileKind("notes.txt.gz", gzipSync(Buffer.from("Just plain notes.\nNo table here.\n"))), "notes");
      assert.equal(classifyInputFileKind("fake.txt.gz", Buffer.from("Not actually gzipped\n")), "other");
      assert.equal(classifyInputFileKind("peaks.bed.gz", gzipSync(Buffer.from("browser position chr1:1-1000\ntrack name=p\nchr1\t10\t200\tp1\n"))), "binary-data");

      // MF #1g: Single-column numeric file headed `value` -> "tabular"; prose -> "notes".
      assert.equal(classifyInputFileKind("values.csv", "value\n1.2\n3.4\n5.6\n"), "tabular");
      assert.equal(classifyInputFileKind("values.txt", "measurement\n10\n20\n30\nNA\n40\n"), "tabular");
      assert.equal(classifyInputFileKind("onecol-prose.csv", "Conclusion\nThere was no evidence of improvement.\nSecond line of prose.\n"), "notes");

      // MF #1h: Plate reader single title line before a table -> "tabular", skips title line!
      const plateCsv = [
        "Plate Reader Export - Run 2026-04-01",
        "Well,Condition,OD600",
        "A1,control,0.12",
        "A2,treated,0.85",
      ].join("\n") + "\n";
      assert.equal(classifyInputFileKind("plate.csv", plateCsv), "tabular");
      const platePrepared = prepareTabularText(plateCsv, "plate.csv");
      assert.equal(platePrepared.skippedPreambleLines, 1);
      assert.deepEqual(platePrepared.headers, ["Well", "Condition", "OD600"]);
      const platePath = path.join(tmpDir, "plate.csv");
      await writeFile(platePath, plateCsv, "utf8");
      const plateProfile = await profileCsvFile(platePath);
      assert.deepEqual(plateProfile.columns.map((c) => c.name), ["Well", "Condition", "OD600"]);
      const plateUnit = await extractCsvDataUnit(platePath, { sampleIdColumn: "Well", sourceFile: "plate.csv" });
      assert.deepEqual(plateUnit.unitIds, ["A1", "A2"]);

      // SF Tabular: BED with browser/track + >12 fields + truncated last line; Stata .dta legacy 113-115; long-read FASTQ > 64 KiB!
      const bed15 = [
        "browser position chr1:1-5000",
        'track name="narrowPeaks" description="ChIP peaks"',
        "chr1\t100\t250\tp1\t500\t+\t100\t250\t0\t1\t150\t0\t4.2\t12.5\t8.1",
        "chr2\t300", // partial truncated tail
      ].join("\n");
      assert.equal(classifyInputFileKind("peaks.bed", bed15, { wasTruncated: true }), "binary-data");
      assert.equal(classifyInputFileKind("modern.dta", Buffer.from("<stata_dta><header></header></stata_dta>")), "binary-data");
      for (const rel of [113, 114, 115]) {
        assert.equal(classifyInputFileKind(`legacy_${rel}.dta`, new Uint8Array([rel, 2, 1, 0, 0x05, 0x00])), "binary-data");
      }
      assert.equal(classifyInputFileKind("bad.dta", new Uint8Array([0x00, 0xff, 0xde, 0xad])), "other");

      const longReadSeq = "ACGT".repeat(20_000); // 80 kb single read (> 64 KiB for 4 lines!)
      const longReadQual = "I".repeat(longReadSeq.length);
      const longFastqPath = path.join(tmpDir, "nanopore.fastq");
      await writeFile(longFastqPath, `@read_long_1\n${longReadSeq}\n+\n${longReadQual}\n`, "utf8");
      assert.equal(await classifyInputFileFromPath(longFastqPath), "binary-data");

      // Duo R5 SF: HTML export renders passage.surroundingContext & passage.inconclusiveReason cleanly!
      const chkPassageRich: Check = {
        id: "chk-p-rich",
        kind: "passage",
        title: "Rich passage check",
        role: "primary",
        verdict: "inconclusive",
        summary: "Partial excerpt.",
        dataUnit: { unitIds: [], inputHashes: ["c".repeat(64)], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
        declaredInputs: ["paper.pdf"],
        passage: {
          sourceFile: "paper.pdf",
          sourceHash: "c".repeat(64),
          page: 4,
          quote: "Effect reached p=0.04",
          surroundingContext: "In the exploratory subgroup <n=12>, Effect reached p=0.04 before multiple-testing correction.",
          inconclusiveReason: "Unadjusted exploratory subgroup only.",
        },
        authoredBy: { actor: "agent" },
        createdAt: "2026-12-29T00:00:00Z",
      };
      const richProj = makeBaseProject({
        checks: { "chk-p-rich": chkPassageRich },
        claims: [
          {
            id: "clm-rich",
            text: "Subgroup shows effect.",
            evidence: [{ checkId: "chk-p-rich", role: "primary" }],
            authoredBy: { actor: "scientist" },
            createdAt: "2026-12-29T00:00:00Z",
            updatedAt: "2026-12-29T00:00:00Z",
          },
        ],
      });
      const richHtml = renderDraftHtml(evaluateProject(richProj));
      assert.ok(richHtml.includes("Surrounding context:"));
      assert.ok(richHtml.includes("In the exploratory subgroup &lt;n=12&gt;, Effect reached p=0.04 before multiple-testing correction."));
      assert.ok(richHtml.includes("Inconclusive passage:"));
      assert.ok(richHtml.includes("Unadjusted exploratory subgroup only."));

      // Duo R5 SF Tabular: trailing delimiter on data rows must NOT trigger R row-name rule!
      const trailingDelimCsv = "id,arm,val\nP1,drug,1.2,\nP2,ctrl,0.8,\nP3,drug,1.5,\n";
      const trailingPrepared = prepareTabularText(trailingDelimCsv, "trailing.csv");
      assert.equal(trailingPrepared.hasRRowNames, false);
      assert.deepEqual(trailingPrepared.headers, ["id", "arm", "val"]);

      // Duo R5 SF Tabular: `#Header\tCol2` with text-only row 1 is kept as header, while `# Program:...` is still skipped!
      const textOnlyHashHeader = "#SampleID\tCohort\tOutcome\nP1\tUKB\tPositive\nP2\tUKB\tNegative\n";
      const textHashPrepared = prepareTabularText(textOnlyHashHeader, "outcomes.tsv");
      assert.equal(textHashPrepared.skippedPreambleLines, 0);
      assert.deepEqual(textHashPrepared.headers, ["#SampleID", "Cohort", "Outcome"]);
      assert.equal(textHashPrepared.records.length, 3);
      const commentBeforeHeader = "# Program:featureCounts v2.0.1\nGeneid\tCohort\tOutcome\nG1\tUKB\tPositive\n";
      const commentPrepared = prepareTabularText(commentBeforeHeader, "fc-text.tsv");
      assert.equal(commentPrepared.skippedPreambleLines, 1);
      assert.deepEqual(commentPrepared.headers, ["Geneid", "Cohort", "Outcome"]);

      // Duo R5 SF Gzip cap & streaming: enforce maxDecompressedBytes on both readTabularTextDecoded and streamDecodedTextChunks!
      const cappedGzPath = path.join(tmpDir, "capped.csv.gz");
      const cappedPayload = "id,val\n" + "A,1\n".repeat(1000);
      await writeFile(cappedGzPath, gzipSync(Buffer.from(cappedPayload, "utf8")));
      await assert.rejects(
        () => readTabularTextDecoded(cappedGzPath, { maxDecompressedBytes: 512 }),
        /exceeds maximum decompressed size of 512 bytes/,
      );
      await assert.rejects(async () => {
        for await (const _chunk of streamDecodedTextChunks(cappedGzPath, "utf-8", true, 0, { maxDecompressedBytes: 512 })) {
          // consume
        }
      }, /exceeds maximum decompressed size of 512 bytes/);

      // Duo R5 MF #5 & R6 SF: Late Windows-1252 past 256 KiB chunk boundary in profileCsvFileStreaming
      // retries cleanly from byte 0 without U+FFFD or double-counting chunk 1 rows!
      const lateWinPath = path.join(tmpDir, "late-win-profile.csv");
      const padLines: Buffer[] = [Buffer.from("pid,val\n", "ascii")];
      let byteLen = padLines[0]!.length;
      let rIdx = 0;
      while (byteLen <= 270 * 1024) {
        const line = Buffer.from(`ROW_${String(rIdx).padStart(5, "0")},${rIdx}\n`, "ascii");
        padLines.push(line);
        byteLen += line.length;
        rIdx += 1;
      }
      padLines.push(Buffer.concat([Buffer.from("P", "ascii"), Buffer.from([0xb5]), Buffer.from("12,999\n", "ascii")]));
      await writeFile(lateWinPath, Buffer.concat(padLines));
      const lateProfile = await profileCsvFileStreaming(lateWinPath, "late-win-profile.csv", ",", { distinctCap: 30_000 });
      assert.equal(lateProfile.rowCount, rIdx + 1, "Retry after 256 KiB chunk must not double-count chunk 1 rows");
      const pidCol = lateProfile.columns.find((c) => c.name === "pid")!;
      assert.ok(pidCol.distinctValues?.includes("P\u00B512"), "Streaming profiler must decode late Windows-1252 Pµ12 cleanly");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("Duo R6 Must-Fix #5a/#5b & Should-Fix: compressed >128 MiB streaming, zip-bomb & multi-input rejection, wide tables without trailing newline, quoted embedded newline, #sample BLQ header, and unified row-width validation", { timeout: 120_000 }, async () => {
    const tmpDir = await mkdtemp(path.join(tmpdir(), "deep-dive-r6-tabular-"));
    try {
      // 1. MF #5b (a): 7,001-column table with 1 data row and NO final newline whose length equals 65,536 bytes (exact sample limit)
      //    AND wider > 65,536-byte variant -> MUST classify as "tabular" and parse in extractCsvDataUnit + profileCsvFile!
      const buildExactWideCsv = (colCount: number, targetByteLength?: number): string => {
        const headers: string[] = ["sample_id"];
        const row: string[] = ["S1"];
        for (let c = 1; c < colCount; c += 1) {
          headers.push(`g${c}`);
          row.push(String(c % 9));
        }
        if (targetByteLength !== undefined) {
          const base = `${headers.join(",")}\n${row.join(",")}`;
          const diff = targetByteLength - Buffer.byteLength(base, "utf8");
          assert.ok(diff >= 0, `Base width ${Buffer.byteLength(base, "utf8")} exceeded target ${targetByteLength}`);
          if (diff > 0) {
            headers[headers.length - 1] = `${headers[headers.length - 1]!}_${"x".repeat(diff - 1)}`;
          }
        }
        return `${headers.join(",")}\n${row.join(",")}`; // intentionally NO trailing newline!
      };

      const exact64kCsv = buildExactWideCsv(7001, 64 * 1024);
      assert.equal(Buffer.byteLength(exact64kCsv, "utf8"), 64 * 1024);
      const exact64kPath = path.join(tmpDir, "wide-exact-64k.csv");
      await writeFile(exact64kPath, exact64kCsv, "utf8");
      assert.equal(await classifyInputFileFromPath(exact64kPath), "tabular");
      assert.equal(classifyInputFileKind("wide-exact-64k.csv", exact64kCsv), "tabular");
      const exact64kUnit = await extractCsvDataUnit(exact64kPath, { sampleIdColumn: "sample_id", sourceFile: "wide-exact-64k.csv" });
      assert.deepEqual(exact64kUnit.unitIds, ["S1"]);
      const exact64kProfile = await profileCsvFile(exact64kPath);
      assert.equal(exact64kProfile.columns.length, 7001);
      assert.equal(exact64kProfile.rowCount, 1);

      // 2. MF #5b (b): First data row has a quoted field with embedded newline followed by 70,000 chars!
      const embeddedNlCsv = `sample_id,notes,val\nS1,"first line\n${"A".repeat(70_000)}",1.5\nS2,"second",2.5\n`;
      const embeddedNlPath = path.join(tmpDir, "embedded-newline-wide.csv");
      await writeFile(embeddedNlPath, embeddedNlCsv, "utf8");
      assert.equal(await classifyInputFileFromPath(embeddedNlPath), "tabular");
      const embeddedUnit = await extractCsvDataUnit(embeddedNlPath, { sampleIdColumn: "sample_id", sourceFile: "embedded-newline-wide.csv" });
      assert.deepEqual(embeddedUnit.unitIds, ["S1", "S2"]);
      const embeddedProfile = await profileCsvFile(embeddedNlPath);
      assert.equal(embeddedProfile.rowCount, 2);
      assert.deepEqual(embeddedProfile.columns.map((c) => c.name), ["sample_id", "notes", "val"]);

      // 3. Should-Fix: `#sample,group,value\nS1,A,BLQ\nS2,B,4\n` keeps `#sample,group,value` as header!
      const blqHashCsv = "#sample,group,value\nS1,A,BLQ\nS2,B,4\n";
      const blqPath = path.join(tmpDir, "blq-hash.csv");
      await writeFile(blqPath, blqHashCsv, "utf8");
      const blqPrep = prepareTabularText(blqHashCsv, "blq-hash.csv");
      assert.equal(blqPrep.skippedPreambleLines, 0);
      assert.deepEqual(blqPrep.headers, ["#sample", "group", "value"]);
      const blqProfile = await profileCsvFile(blqPath);
      assert.deepEqual(blqProfile.columns.map((c) => c.name), ["#sample", "group", "value"]);
      assert.equal(blqProfile.rowCount, 2);
      const blqUnit = await extractCsvDataUnit(blqPath, { sampleIdColumn: "#sample", sourceFile: "blq-hash.csv" });
      assert.deepEqual(blqUnit.unitIds, ["S1", "S2"]);

      // 4. Should-Fix: Unified row-width mismatch rejection across store.ts and csv-profile.ts!
      const raggedCsv = "sample_id,group,value\nS1,A,1.2\nS2,B\n";
      const raggedPath = path.join(tmpDir, "ragged.csv");
      await writeFile(raggedPath, raggedCsv, "utf8");
      assert.throws(() => profileCsvText("ragged.csv", raggedCsv), /row 3 has 2 columns; expected 3/);
      await assert.rejects(() => profileCsvFileStreaming(raggedPath, "ragged.csv"), /row 3 has 2 columns; expected 3/);
      await assert.rejects(() => extractCsvDataUnit(raggedPath, { sampleIdColumn: "sample_id" }), /row 3 has 2 columns; expected 3/);

      // 5. MF #5a: Realistic compressed .tsv.gz matches uncompressed .tsv identically!
      const plainTsv = "sample_id\tarm\tval\nS1\tctrl\t1.2\nS2\tctrl\t1.4\nS3\tdrug\t5.1\nS4\tdrug\t5.5\n";
      const plainPath = path.join(tmpDir, "cohort.tsv");
      const gzPath = path.join(tmpDir, "cohort.tsv.gz");
      await writeFile(plainPath, plainTsv, "utf8");
      await writeFile(gzPath, gzipSync(Buffer.from(plainTsv, "utf8")));
      assert.equal(await classifyInputFileFromPath(gzPath), await classifyInputFileFromPath(plainPath));
      const [plainProf, gzProf, plainUnit, gzUnit] = await Promise.all([
        profileCsvFile(plainPath),
        profileCsvFile(gzPath),
        extractCsvDataUnit(plainPath, { sampleIdColumn: "sample_id", sourceFile: "cohort.tsv" }),
        extractCsvDataUnit(gzPath, { sampleIdColumn: "sample_id", sourceFile: "cohort.tsv.gz" }),
      ]);
      assert.deepEqual({ ...gzProf, fileName: plainProf.fileName }, plainProf);
      assert.deepEqual(gzUnit.unitIds, plainUnit.unitIds);
      assert.deepEqual(gzUnit.rowFingerprintCounts, plainUnit.rowFingerprintCounts);

      // 6. MF #5a: High-ratio zip-bomb .tsv.gz (>16 MiB, ratio >100x) is rejected cleanly in streaming, profiling,
      //    single extraction, AND multi-input extraction (store.ts:2949 never swallows into a half-populated record)!
      const bombPath = path.join(tmpDir, "bomb.tsv.gz");
      await new Promise<void>((resolve, reject) => {
        const out = createWriteStream(bombPath);
        const gz = createGzip({ level: 9 });
        gz.pipe(out);
        out.on("finish", resolve);
        out.on("error", reject);
        gz.on("error", reject);
        gz.write("sample_id\tval\n");
        const repeatedBlock = "S0\t0.00000000000000000000000000000000000000000000000000\n".repeat(4096);
        for (let i = 0; i < 90; i += 1) {
          gz.write(repeatedBlock);
        }
        gz.end();
      });
      await assert.rejects(() => profileCsvFile(bombPath), /suspected decompression bomb[\s\S]*100x limit above 16 MiB[\s\S]*supply the uncompressed table instead/i);
      await assert.rejects(() => extractCsvDataUnit(bombPath, { sampleIdColumn: "sample_id" }), /suspected decompression bomb[\s\S]*supply the uncompressed table instead/i);
      await assert.rejects(
        () =>
          extractMultiFileTabularDataUnit(
            [
              { relPath: "cohort.tsv", absPath: plainPath, isTabular: true, fileKind: "tabular" },
              { relPath: "bomb.tsv.gz", absPath: bombPath, isTabular: true, fileKind: "tabular" },
            ],
            {
              sampleIdColumnByInput: { "cohort.tsv": "sample_id", "bomb.tsv.gz": "sample_id" },
              unitKind: "global",
              cohortIds: ["c1"],
              derivedFromHashes: [],
            },
          ),
        /suspected decompression bomb/i,
      );

      // 7. MF #5a: Valid low-compressibility .tsv.gz exceeding 128 MiB uncompressed (~132 MiB) streams cleanly
      //    through classifyInputFileFromPath, streamDecodedTextChunks, profileCsvFile, and extractCsvDataUnit!
      const bigValidGzPath = path.join(tmpDir, "expression-132mb.tsv.gz");
      const targetUncompressedBytes = 132 * 1024 * 1024;
      let totalGeneratedUncompressed = 0;
      let bigRowCount = 0;
      const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
      // Deterministic pseudo-random low-compressibility payload chunk per row (~16 KiB/row -> ~8,500 rows = ~132 MiB)
      let prng = 0x9e3779b9;
      const randBlock = (len: number): string => {
        const chars = new Array<string>(len);
        for (let i = 0; i < len; i += 1) {
          prng = (Math.imul(prng, 1664525) + 1013904223) >>> 0;
          chars[i] = alphabet[prng % alphabet.length]!;
        }
        return chars.join("");
      };
      // Build a pool of 256 distinct 16 KiB pseudo-random payloads (~4 MiB pool) rotated with unique row IDs
      // so gzip cannot collapse it > 100x while generation takes < 250ms!
      const payloadPool = Array.from({ length: 256 }, () => randBlock(16 * 1024));
      await new Promise<void>((resolve, reject) => {
        const out = createWriteStream(bigValidGzPath);
        const gz = createGzip({ level: 1 });
        gz.pipe(out);
        out.on("finish", resolve);
        out.on("error", reject);
        gz.on("error", reject);
        const hdr = "sample_id\tarm\tval\tpayload\n";
        gz.write(hdr);
        totalGeneratedUncompressed += hdr.length;
        const writeRows = () => {
          while (totalGeneratedUncompressed < targetUncompressedBytes) {
            const p1 = payloadPool[bigRowCount % payloadPool.length]!;
            const p2 = payloadPool[(bigRowCount * 7 + 13) % payloadPool.length]!;
            // Splice slices so each row is genuinely unique and low-compressibility across the 32 KiB gzip window
            const mix = p1.slice(0, 8192) + p2.slice(8192);
            const arm = bigRowCount % 2 === 0 ? "ctrl" : "drug";
            const val = arm === "ctrl" ? 1.0 + (bigRowCount % 5) * 0.1 : 5.0 + (bigRowCount % 5) * 0.1;
            const line = `S${bigRowCount}\t${arm}\t${val.toFixed(1)}\t${mix}\n`;
            bigRowCount += 1;
            totalGeneratedUncompressed += line.length;
            if (!gz.write(line)) {
              gz.once("drain", writeRows);
              return;
            }
          }
          gz.end();
        };
        writeRows();
      });
      assert.ok(totalGeneratedUncompressed > 128 * 1024 * 1024, "Fixture must exceed 128 MiB uncompressed");
      assert.equal(await classifyInputFileFromPath(bigValidGzPath), "tabular");
      let streamedChars = 0;
      for await (const piece of streamDecodedTextChunks(bigValidGzPath, "utf-8", true)) {
        streamedChars += piece.length;
      }
      assert.equal(streamedChars, totalGeneratedUncompressed);
      const bigProfile = await profileCsvFile(bigValidGzPath);
      assert.equal(bigProfile.rowCount, bigRowCount);
      assert.deepEqual(bigProfile.columns.map((c) => c.name), ["sample_id", "arm", "val", "payload"]);
      const bigUnit = await extractCsvDataUnit(bigValidGzPath, { sampleIdColumn: "sample_id", sourceFile: "expression-132mb.tsv.gz" });
      assert.equal(bigUnit.unitIds.length, bigRowCount);
      assert.equal(bigUnit.unitIds[0], "S0");
      assert.equal(bigUnit.unitIds[bigUnit.unitIds.length - 1], `S${bigRowCount - 1}`);

      // 8. Duo R7 SF #3: streaming maxDecompressedBytes ceiling error includes exact limit and suggests uncompressed table.
      await assert.rejects(
        async () => {
          for await (const _piece of streamDecodedTextChunks(gzPath, "utf-8", true, 0, { maxDecompressedBytes: 16 })) {
            // drain
          }
        },
        /exceeds maximum decompressed size of 16 bytes[\s\S]*streaming ceiling[\s\S]*supply the uncompressed table instead/i,
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("Duo R7 SF #2: exported buildExcludedUntargetedBreakItWhySentence explains excluded untargeted stress tests when measuredDataK >= 2", () => {
    const now = "2026-12-29T14:30:00Z";
    const hashA = "a".repeat(64);
    const hashB = "b".repeat(64);
    const hashOther = "c".repeat(64);
    const mkCheck = (id: string, role: Check["role"], file: string, hash: string, unitIds: string[]): Check => ({
      id,
      kind: "data",
      title: id,
      role,
      verdict: "supports",
      summary: "ok",
      dataUnit: {
        unitIds,
        inputHashes: [hash],
        derivedFromHashes: [],
        cohortIds: [`coh-${id}`],
        unitKind: "global",
        unitColumn: "pid",
        unitColumnByInput: { [file]: "pid" },
        rowFingerprintCounts: { [`fp-${id}`]: 1 },
      },
      declaredInputs: [file],
      result: { verdict: "supports", summary: "ok", metrics: { effect: 2.0 } },
      lastRun: {
        command: "python3",
        args: [],
        pythonVersion: "3.11.0",
        exitCode: 0,
        durationMs: 10,
        ranAt: now,
        scriptHash: "s".repeat(64),
        paramsHash: "p".repeat(64),
        resultHash: "r".repeat(64),
        inputHashes: { [file]: hash },
        inputFileKinds: { [file]: "tabular" },
        stdoutTail: "",
        stderrTail: "",
      },
      authoredBy: { actor: "scientist" },
      createdAt: now,
    });

    const chkA = mkCheck("chk-a", "primary", "a.csv", hashA, ["A1", "A2"]);
    const chkB = mkCheck("chk-b", "replication", "b.csv", hashB, ["B1", "B2"]);
    const chkBiOther = mkCheck("chk-bi-other", "break-it", "other.csv", hashOther, ["O1", "O2"]);
    const chkBiMatch = mkCheck("chk-bi-match", "break-it", "a.csv", hashA, ["A1", "A2"]);

    const project: DraftProject = {
      schemaVersion: V2_SCHEMA_VERSION,
      id: "r7-sf2-proj",
      title: "R7 SF2",
      question: "Q",
      scopeNotes: "",
      requireBreakItForReplication: true,
      sourceSamplingRecords: {
        "a.csv": { sourceFile: "a.csv", sourceHash: hashA, sampledPopulation: "A", sampleIdSystem: "pid", sampleIdColumn: "pid", cohortId: "coh-chk-a", confirmedBy: "scientist", confirmedAt: now },
        "b.csv": { sourceFile: "b.csv", sourceHash: hashB, sampledPopulation: "B", sampleIdSystem: "pid", sampleIdColumn: "pid", cohortId: "coh-chk-b", confirmedBy: "scientist", confirmedAt: now },
      },
      claims: [
        {
          id: "clm-k2-excluded",
          text: "K=2 with untargeted break-it on other.csv.",
          evidence: [
            { checkId: "chk-a", role: "primary" },
            { checkId: "chk-b", role: "replication" },
            { checkId: "chk-bi-other", role: "break-it" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "clm-k1-excluded",
          text: "K=1 with untargeted break-it on other.csv.",
          evidence: [
            { checkId: "chk-a", role: "primary" },
            { checkId: "chk-bi-other", role: "break-it" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "clm-k2-matched",
          text: "K=2 with matching untargeted break-it on a.csv.",
          evidence: [
            { checkId: "chk-a", role: "primary" },
            { checkId: "chk-b", role: "replication" },
            { checkId: "chk-bi-match", role: "break-it" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      checks: {
        "chk-a": chkA,
        "chk-b": chkB,
        "chk-bi-other": chkBiOther,
        "chk-bi-match": chkBiMatch,
      },
      trackedChanges: [],
      createdAt: now,
      updatedAt: now,
    };

    const evaluated = evaluateProject(project);
    const evK2Excl = evaluated.claims.find((c) => c.claim.id === "clm-k2-excluded")!;
    const evK1Excl = evaluated.claims.find((c) => c.claim.id === "clm-k1-excluded")!;
    const evK2Match = evaluated.claims.find((c) => c.claim.id === "clm-k2-matched")!;

    const msgK2 = buildExcludedUntargetedBreakItWhySentence(evK2Excl, project.checks, evaluated.checkFreshness);
    assert.ok(msgK2 !== undefined && msgK2.includes("other.csv") && msgK2.includes("a.csv"));
    assert.equal(msgK2, formatClaimWhySentence(evK2Excl, project.checks, evaluated.checkFreshness));
    assert.equal(buildExcludedUntargetedBreakItWhySentence(evK1Excl, project.checks, evaluated.checkFreshness), undefined);
    assert.equal(buildExcludedUntargetedBreakItWhySentence(evK2Match, project.checks, evaluated.checkFreshness), undefined);
  });

  test("Duo R8 Should-Fix D: formatClaimWhySentence & DRAFT.html explain excluded targeted stress tests (inconclusive target & unrelated data) while keeping untargeted shared-PDF explanation intact", () => {
    const now = "2026-12-30T09:50:00Z";
    const hashA = "a".repeat(64);
    const hashAStale = "e".repeat(64);
    const hashB = "b".repeat(64);
    const hashC = "c".repeat(64);
    const hashUnrel = "d".repeat(64);
    const hashPdf = "f".repeat(64);

    const mkMeasuredCheck = (
      id: string,
      title: string,
      role: Check["role"],
      inputs: Array<{ file: string; hash: string; kind: "tabular" | "pdf" }>,
      unitIds: string[],
      extra: Partial<Check> = {},
    ): Check => {
      const verdict = extra.verdict ?? "supports";
      const resultVerdict = verdict === "stale" ? "supports" : verdict;
      const inputHashes: Record<string, string> = {};
      const inputFileKinds: Record<string, "tabular" | "pdf"> = {};
      const unitColumnByInput: Record<string, string> = {};
      for (const inp of inputs) {
        inputHashes[inp.file] = inp.hash;
        inputFileKinds[inp.file] = inp.kind;
        if (inp.kind === "tabular") {
          unitColumnByInput[inp.file] = "pid";
        }
      }
      return {
        id,
        kind: "data",
        title,
        role,
        verdict,
        summary: verdict === "supports" ? "ok" : "underpowered",
        dataUnit: {
          unitIds,
          inputHashes: inputs.map((i) => i.hash),
          derivedFromHashes: [],
          cohortIds: [`coh-${id}`],
          unitKind: "global",
          unitColumn: "pid",
          unitColumnByInput,
          rowFingerprintCounts: { [`fp-${id}`]: 1 },
        },
        declaredInputs: inputs.map((i) => i.file),
        result: { verdict: resultVerdict, summary: resultVerdict === "supports" ? "ok" : "underpowered", metrics: { effect: 2.0 } },
        lastRun: {
          command: "python3",
          args: [],
          pythonVersion: "3.11.0",
          exitCode: 0,
          durationMs: 10,
          ranAt: now,
          scriptHash: "s".repeat(64),
          paramsHash: "p".repeat(64),
          resultHash: "r".repeat(64),
          inputHashes,
          inputFileKinds,
          stdoutTail: "",
          stderrTail: "",
        },
        authoredBy: { actor: "scientist" },
        createdAt: now,
        ...extra,
      };
    };

    const chkA = mkMeasuredCheck(
      "chk-a",
      "Cohort A primary",
      "primary",
      [
        { file: "a.csv", hash: hashA, kind: "tabular" },
        { file: "protocol.pdf", hash: hashPdf, kind: "pdf" },
      ],
      ["A1", "A2"],
    );
    const chkB = mkMeasuredCheck(
      "chk-b",
      "Cohort B replication",
      "replication",
      [{ file: "b.csv", hash: hashB, kind: "tabular" }],
      ["B1", "B2"],
    );
    const chkCInc = mkMeasuredCheck(
      "chk-c-inc",
      "Cohort C pilot",
      "primary",
      [{ file: "c.csv", hash: hashC, kind: "tabular" }],
      ["C1", "C2"],
      { verdict: "inconclusive" },
    );
    const chkBiTargetInc = mkMeasuredCheck(
      "chk-bi-target-inc",
      "Stress test on pilot C",
      "break-it",
      [{ file: "c.csv", hash: hashC, kind: "tabular" }],
      ["C1", "C2"],
      { targetCheckId: "chk-c-inc" },
    );
    const chkBiTargetUnrel = mkMeasuredCheck(
      "chk-bi-target-unrel",
      "Stress test on unrelated table",
      "break-it",
      [
        { file: "unrelated.csv", hash: hashUnrel, kind: "tabular" },
        { file: "protocol.pdf", hash: hashPdf, kind: "pdf" },
      ],
      ["U1", "U2"],
      { targetCheckId: "chk-a" },
    );
    const chkBiTargetHashMismatch = mkMeasuredCheck(
      "chk-bi-target-hash",
      "Stress test on stale a.csv",
      "break-it",
      [{ file: "a.csv", hash: hashAStale, kind: "tabular" }],
      ["A1", "A2"],
      { targetCheckId: "chk-a" },
    );
    const chkBiUntargetedPdfOnly = mkMeasuredCheck(
      "chk-bi-untargeted-pdf",
      "Untargeted stress test on unrelated.csv + protocol.pdf",
      "break-it",
      [
        { file: "unrelated.csv", hash: hashUnrel, kind: "tabular" },
        { file: "protocol.pdf", hash: hashPdf, kind: "pdf" },
      ],
      ["U1", "U2"],
    );

    const project: DraftProject = {
      schemaVersion: V2_SCHEMA_VERSION,
      id: "r8-sfd-proj",
      title: "R8 Should-Fix D",
      question: "Does draft-renderer explain excluded targeted and untargeted stress tests?",
      scopeNotes: "",
      requireBreakItForReplication: true,
      sourceSamplingRecords: {
        "a.csv": { sourceFile: "a.csv", sourceHash: hashA, sampledPopulation: "A", sampleIdSystem: "pid", sampleIdColumn: "pid", cohortId: "coh-chk-a", confirmedBy: "scientist", confirmedAt: now },
        "b.csv": { sourceFile: "b.csv", sourceHash: hashB, sampledPopulation: "B", sampleIdSystem: "pid", sampleIdColumn: "pid", cohortId: "coh-chk-b", confirmedBy: "scientist", confirmedAt: now },
        "c.csv": { sourceFile: "c.csv", sourceHash: hashC, sampledPopulation: "C", sampleIdSystem: "pid", sampleIdColumn: "pid", cohortId: "coh-chk-c-inc", confirmedBy: "scientist", confirmedAt: now },
      },
      claims: [
        {
          id: "clm-target-inc",
          text: "Finding with stress test targeting inconclusive check C.",
          evidence: [
            { checkId: "chk-a", role: "primary" },
            { checkId: "chk-b", role: "replication" },
            { checkId: "chk-c-inc", role: "primary" },
            { checkId: "chk-bi-target-inc", role: "break-it" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "clm-target-unrel",
          text: "Finding with targeted stress test on unrelated.csv + protocol.pdf.",
          evidence: [
            { checkId: "chk-a", role: "primary" },
            { checkId: "chk-b", role: "replication" },
            { checkId: "chk-bi-target-unrel", role: "break-it" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "clm-target-hash",
          text: "Finding with targeted stress test on mismatched a.csv hash.",
          evidence: [
            { checkId: "chk-a", role: "primary" },
            { checkId: "chk-b", role: "replication" },
            { checkId: "chk-bi-target-hash", role: "break-it" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "clm-untargeted-pdf",
          text: "Finding with untargeted stress test sharing only protocol.pdf.",
          evidence: [
            { checkId: "chk-a", role: "primary" },
            { checkId: "chk-b", role: "replication" },
            { checkId: "chk-bi-untargeted-pdf", role: "break-it" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      checks: {
        "chk-a": chkA,
        "chk-b": chkB,
        "chk-c-inc": chkCInc,
        "chk-bi-target-inc": chkBiTargetInc,
        "chk-bi-target-unrel": chkBiTargetUnrel,
        "chk-bi-target-hash": chkBiTargetHashMismatch,
        "chk-bi-untargeted-pdf": chkBiUntargetedPdfOnly,
      },
      trackedChanges: [],
      createdAt: now,
      updatedAt: now,
    };

    const evaluated = evaluateProject(project);
    const evTargetInc = evaluated.claims.find((c) => c.claim.id === "clm-target-inc")!;
    const evTargetUnrel = evaluated.claims.find((c) => c.claim.id === "clm-target-unrel")!;
    const evTargetHash = evaluated.claims.find((c) => c.claim.id === "clm-target-hash")!;
    const evUntargetedPdf = evaluated.claims.find((c) => c.claim.id === "clm-untargeted-pdf")!;

    // 1. Targeted stress test on inconclusive check C:
    const whyTargetInc = formatClaimWhySentence(evTargetInc, project.checks, evaluated.checkFreshness);
    assert.equal(whyTargetInc, buildExcludedBreakItWhySentence(evTargetInc, project.checks, evaluated.checkFreshness));
    assert.match(whyTargetInc, /chk-c-inc/);
    assert.match(whyTargetInc, /not an active supporting measured analysis/i);
    assert.match(whyTargetInc, /a\.csv/);
    assert.equal(whyTargetInc.includes("not yet stress-tested"), false);

    // 2. Targeted stress test on unrelated.csv + protocol.pdf targeting chk-a:
    const whyTargetUnrel = formatClaimWhySentence(evTargetUnrel, project.checks, evaluated.checkFreshness);
    assert.equal(whyTargetUnrel, buildExcludedBreakItWhySentence(evTargetUnrel, project.checks, evaluated.checkFreshness));
    assert.match(whyTargetUnrel, /chk-a/);
    assert.match(whyTargetUnrel, /unrelated\.csv/);
    assert.match(whyTargetUnrel, /a\.csv/);
    assert.match(whyTargetUnrel, /did not share a verified measurement file/i);
    assert.equal(whyTargetUnrel.includes("not yet stress-tested"), false);

    // 3. Targeted stress test on same path a.csv with mismatched hash:
    const whyTargetHash = formatClaimWhySentence(evTargetHash, project.checks, evaluated.checkFreshness);
    assert.match(whyTargetHash, /chk-a/);
    assert.match(whyTargetHash, /verified file hash/i);
    assert.equal(whyTargetHash.includes("not yet stress-tested"), false);

    // 4. Existing untargeted shared-PDF-only explanation still works identically via both helpers:
    const whyUntargeted = buildExcludedUntargetedBreakItWhySentence(evUntargetedPdf, project.checks, evaluated.checkFreshness);
    assert.ok(whyUntargeted !== undefined);
    assert.equal(whyUntargeted, formatClaimWhySentence(evUntargetedPdf, project.checks, evaluated.checkFreshness));
    assert.match(whyUntargeted, /unrelated\.csv/);
    assert.match(whyUntargeted, /a\.csv/);
    assert.equal(whyUntargeted.includes("not yet stress-tested"), false);

    // 5. Rendered DRAFT.html automatically includes the exact targeted exclusion reasons (never "not yet stress-tested")!
    const html = renderDraftHtml(evaluated);
    assert.ok(html.includes("chk-c-inc"), "DRAFT.html must surface excluded targeted check ID");
    assert.ok(html.includes("unrelated.csv"), "DRAFT.html must surface unrelated measurement file");
    assert.equal(html.includes("not yet stress-tested"), false, "DRAFT.html must not fall back to 'not yet stress-tested'");
  });

  test("buildExcludedBreakItWhySentence uses resolveEffectiveLinkVerdict for direction=opposite and predicts=inconclusive break-it links", () => {
    const now = "2026-12-30T10:20:00Z";
    const hashA = "a".repeat(64);
    const hashB = "b".repeat(64);
    const hashUnrel = "d".repeat(64);

    const mkMeasured = (
      id: string,
      role: Check["role"],
      file: string,
      hash: string,
      unitIds: string[],
      verdict: Check["verdict"],
      intervals?: Record<string, { low: number; high: number }>,
    ): Check => ({
      id,
      kind: "data",
      title: id,
      role,
      verdict,
      summary: verdict === "supports" ? "ok" : "flipped",
      dataUnit: {
        unitIds,
        inputHashes: [hash],
        derivedFromHashes: [],
        cohortIds: [`coh-${id}`],
        unitKind: "global",
        unitColumn: "pid",
        unitColumnByInput: { [file]: "pid" },
        rowFingerprintCounts: { [`fp-${id}`]: 1 },
      },
      declaredInputs: [file],
      result: {
        verdict: verdict === "stale" ? "supports" : verdict,
        summary: verdict === "supports" ? "ok" : "flipped",
        metrics: { effect: 0.5 },
        ...(intervals !== undefined ? { intervals } : {}),
      },
      lastRun: {
        command: "python3",
        args: [],
        pythonVersion: "3.11.0",
        exitCode: 0,
        durationMs: 10,
        ranAt: now,
        scriptHash: "s".repeat(64),
        paramsHash: "p".repeat(64),
        resultHash: "r".repeat(64),
        inputHashes: { [file]: hash },
        inputFileKinds: { [file]: "tabular" },
        stdoutTail: "",
        stderrTail: "",
      },
      authoredBy: { actor: "scientist" },
      createdAt: now,
    });

    const chkA = mkMeasured("chk-a", "primary", "a.csv", hashA, ["A1", "A2"], "supports");
    const chkB = mkMeasured("chk-b", "replication", "b.csv", hashB, ["B1", "B2"], "supports");
    // (a) Raw verdict "contradicts" with link.direction === "opposite" -> effective verdict "supports", excluded on unrelated.csv.
    const chkBiOpposite = mkMeasured("chk-bi-opp", "break-it", "unrelated.csv", hashUnrel, ["U1", "U2"], "contradicts");
    // (b) Raw verdict "supports" with link.predicts whose interval straddles the threshold -> effective verdict "inconclusive".
    const chkBiPredictsInc = mkMeasured(
      "chk-bi-pred-inc",
      "break-it",
      "unrelated.csv",
      hashUnrel,
      ["U1", "U2"],
      "supports",
      { effect: { low: -0.2, high: 1.2 } },
    );

    const project: DraftProject = {
      schemaVersion: V2_SCHEMA_VERSION,
      id: "effective-verdict-break-it-proj",
      title: "Effective link verdict for excluded break-it why sentence",
      question: "Does buildExcludedBreakItWhySentence honor direction=opposite and predicts grading?",
      scopeNotes: "",
      requireBreakItForReplication: true,
      sourceSamplingRecords: {
        "a.csv": { sourceFile: "a.csv", sourceHash: hashA, sampledPopulation: "A", sampleIdSystem: "pid", sampleIdColumn: "pid", cohortId: "coh-chk-a", confirmedBy: "scientist", confirmedAt: now },
        "b.csv": { sourceFile: "b.csv", sourceHash: hashB, sampledPopulation: "B", sampleIdSystem: "pid", sampleIdColumn: "pid", cohortId: "coh-chk-b", confirmedBy: "scientist", confirmedAt: now },
      },
      claims: [
        {
          id: "clm-opp",
          text: "Opposite-direction break-it passes effectively but runs on unrelated file.",
          evidence: [
            { checkId: "chk-a", role: "primary" },
            { checkId: "chk-b", role: "replication" },
            { checkId: "chk-bi-opp", role: "break-it", direction: "opposite" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "clm-pred-inc",
          text: "Prediction-graded break-it is inconclusive despite raw supports verdict.",
          evidence: [
            { checkId: "chk-a", role: "primary" },
            { checkId: "chk-b", role: "replication" },
            { checkId: "chk-bi-pred-inc", role: "break-it", predicts: { metric: "effect", low: 0.5, high: null } },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      checks: {
        "chk-a": chkA,
        "chk-b": chkB,
        "chk-bi-opp": chkBiOpposite,
        "chk-bi-pred-inc": chkBiPredictsInc,
      },
      trackedChanges: [],
      createdAt: now,
      updatedAt: now,
    };

    const evaluated = evaluateProject(project);
    const evOpp = evaluated.claims.find((c) => c.claim.id === "clm-opp")!;
    const evPredInc = evaluated.claims.find((c) => c.claim.id === "clm-pred-inc")!;

    assert.equal(evOpp.predicates.K, 2);
    assert.equal(evOpp.predicates.R, false);
    assert.equal(evOpp.predicates.F, false);
    const whyOpp = formatClaimWhySentence(evOpp, project.checks, evaluated.checkFreshness);
    assert.equal(whyOpp, buildExcludedBreakItWhySentence(evOpp, project.checks, evaluated.checkFreshness));
    assert.match(whyOpp, /unrelated\.csv/);
    assert.match(whyOpp, /did not use any supporting measurement file/i);
    assert.equal(whyOpp.includes("not yet stress-tested"), false);

    assert.equal(evPredInc.predicates.K, 2);
    assert.equal(evPredInc.predicates.R, false);
    assert.equal(evPredInc.predicates.F, false);
    assert.equal(buildExcludedBreakItWhySentence(evPredInc, project.checks, evaluated.checkFreshness), undefined);
    const whyPredInc = formatClaimWhySentence(evPredInc, project.checks, evaluated.checkFreshness);
    assert.match(whyPredInc, /stress test ran and was inconclusive/i);
    assert.equal(whyPredInc.includes("not yet stress-tested"), false);
    assert.equal(whyPredInc.includes("unrelated.csv"), false);
  });

  test("R9 regressions: categorical plate fixture classifies as tabular, shared rival boundary point interval [0, 0] is inconclusive in robustness summary, and inconclusive stress test explains itself", async () => {
    // 1. Categorical plate fixture classifies as "tabular" via both classifyInputFileKind and classifyInputFileFromPath.
    const catPlateText = [
      "Experiment Report 2026",
      "Sample No.,Group,Label",
      "S1,Ctrl,Low",
      "S2,Treat,High",
      "",
    ].join("\n");
    assert.equal(classifyInputFileKind("plate-report.csv", catPlateText), "tabular");
    const tmpDir = await mkdtemp(path.join(tmpdir(), "deep-dive-r9-plate-"));
    try {
      const catPlatePath = path.join(tmpDir, "plate-report.csv");
      await writeFile(catPlatePath, catPlateText, "utf8");
      assert.equal(await classifyInputFileFromPath(catPlatePath, "plate-report.csv"), "tabular");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }

    // 2. Two rival predictions meeting at 0 with a point interval [0, 0] on a stress test:
    //    formatRobustnessSummary with allClaims shows 0 passed (matching evaluator.ts), NOT 1 of 2 passed.
    const now = "2026-12-30T11:30:00Z";
    const mkMeasuredCheck = (
      id: string,
      role: Check["role"],
      file: string,
      hash: string,
      verdict: Check["verdict"],
      intervals?: Record<string, { low: number; high: number }>,
    ): Check => ({
      id,
      kind: "data",
      title: id,
      role,
      verdict,
      summary: `${id} summary`,
      dataUnit: {
        unitKind: "global",
        unitIds: [`${id}-u1`, `${id}-u2`],
        inputHashes: [hash],
        derivedFromHashes: [],
        cohortIds: [`coh-${id}`],
        unitColumn: "pid",
        unitColumnByInput: { [file]: "pid" },
        rowFingerprintCounts: { [`${id}-fp1`]: 1, [`${id}-fp2`]: 1 },
      },
      declaredInputs: [file],
      scriptPath: `checks/${id}/script.py`,
      paramsPath: `checks/${id}/params.json`,
      outDir: `checks/${id}/out`,
      result: {
        verdict: verdict === "stale" ? "inconclusive" : verdict,
        summary: `${id} summary`,
        metrics: { effect: 0 },
        ...(intervals !== undefined ? { intervals } : {}),
      },
      lastRun: {
        command: "python3",
        args: [],
        pythonVersion: "3.11.0",
        exitCode: 0,
        durationMs: 10,
        ranAt: now,
        scriptHash: "s".repeat(64),
        paramsHash: "p".repeat(64),
        resultHash: "r".repeat(64),
        inputHashes: { [file]: hash },
        inputFileKinds: { [file]: "tabular" },
        stdoutTail: "",
        stderrTail: "",
      },
      authoredBy: { actor: "scientist" },
      createdAt: now,
    });

    const hashA = "a".repeat(64);
    const hashB = "b".repeat(64);
    const checks: Record<string, Check> = {
      "chk-a": mkMeasuredCheck("chk-a", "primary", "a.csv", hashA, "supports", { effect: { low: 1, high: 2 } }),
      "chk-b": mkMeasuredCheck("chk-b", "replication", "b.csv", hashB, "supports", { effect: { low: 1, high: 2 } }),
      "chk-bi-boundary": mkMeasuredCheck("chk-bi-boundary", "break-it", "a.csv", hashA, "supports", {
        effect: { low: 0, high: 0 },
      }),
      "chk-bi-inc": mkMeasuredCheck("chk-bi-inc", "break-it", "a.csv", hashA, "inconclusive"),
    };

    const project: DraftProject = {
      schemaVersion: 1,
      id: "proj-r9-boundary",
      title: "R9 rival boundary & inconclusive stress test",
      question: "Do stress-test summaries match evaluator shared rival boundaries?",
      scopeNotes: "",
      requireBreakItForReplication: true,
      sourceSamplingRecords: {
        "a.csv": {
          sourceFile: "a.csv",
          sourceHash: hashA,
          sampledPopulation: "Cohort A",
          sampleIdSystem: "pid",
          sampleIdColumn: "pid",
          cohortId: "coh-chk-a",
          confirmedBy: "scientist",
          confirmedAt: now,
        },
        "b.csv": {
          sourceFile: "b.csv",
          sourceHash: hashB,
          sampledPopulation: "Cohort B",
          sampleIdSystem: "pid",
          sampleIdColumn: "pid",
          cohortId: "coh-chk-b",
          confirmedBy: "scientist",
          confirmedAt: now,
        },
      },
      claims: [
        {
          id: "clm-pos",
          text: "Effect is non-negative.",
          competingGroupId: "grp-sign",
          evidence: [
            { checkId: "chk-a", role: "primary", predicts: { metric: "effect", low: 0, high: null } },
            { checkId: "chk-b", role: "replication", predicts: { metric: "effect", low: 0, high: null } },
            { checkId: "chk-bi-boundary", role: "break-it", predicts: { metric: "effect", low: 0, high: null } },
            { checkId: "chk-bi-inc", role: "break-it" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "clm-neg",
          text: "Effect is non-positive.",
          competingGroupId: "grp-sign",
          evidence: [
            { checkId: "chk-bi-boundary", role: "break-it", predicts: { metric: "effect", low: null, high: 0 } },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "clm-ord-inc",
          text: "Supported finding with an ordinary inconclusive stress test.",
          evidence: [
            { checkId: "chk-a", role: "primary" },
            { checkId: "chk-b", role: "replication" },
            { checkId: "chk-bi-inc", role: "break-it" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      checks,
      trackedChanges: [],
      createdAt: now,
      updatedAt: now,
    };

    const evaluated = evaluateProject(project);
    const evPos = evaluated.claims.find((c) => c.claim.id === "clm-pos")!;
    const evOrdInc = evaluated.claims.find((c) => c.claim.id === "clm-ord-inc")!;

    assert.equal(evPos.predicates.K, 2);
    assert.equal(evPos.predicates.R, false, "evaluator grades point interval [0, 0] at shared boundary 0 as inconclusive");

    const robSummary = formatRobustnessSummary(evPos, project.checks, evaluated.checkFreshness, project.claims);
    assert.ok(robSummary !== undefined);
    assert.equal(robSummary.passed, 0, "Shared-boundary [0, 0] stress test must NOT count as passed");
    assert.equal(robSummary.total, 2);
    assert.equal(robSummary.tone, "warn");
    assert.match(robSummary.label, /^Robustness: 0\/2 passed/);

    const whyPos = formatClaimWhySentence(evPos, project.checks, evaluated.checkFreshness, project.claims);
    assert.match(whyPos, /stress tests ran and were inconclusive/i);
    assert.equal(whyPos.includes("not yet stress-tested"), false);

    // 3. Ordinary inconclusive stress test on a Supported (measuredDataK >= 2) finding says stress test ran and was inconclusive.
    assert.equal(evOrdInc.predicates.K, 2);
    assert.equal(evOrdInc.primaryStatus, "observed");
    assert.equal(formatPlainOutcomeLabel(evOrdInc, project.checks, evaluated.checkFreshness), "Supported");
    const whyOrdInc = formatClaimWhySentence(evOrdInc, project.checks, evaluated.checkFreshness, project.claims);
    assert.match(whyOrdInc, /stress test ran and was inconclusive/i);
    assert.equal(whyOrdInc.includes("not yet stress-tested"), false);

    const md = renderDraftMarkdown(evaluated);
    assert.match(md, /stress test ran and was inconclusive/i);
    assert.equal(md.includes("not yet stress-tested"), false);
  });

  test("Fable v1.4.1 post-release review fixes: question-mark CSV headers, 1-column decimal-comma R-row-name guard, and semicolon decimal-comma hint", async () => {
    const tmpDir = await mkdtemp(path.join(tmpdir(), "deep-dive-fable-v142-"));
    try {
      // 1. Must-Fix #1: CSV with question-mark header ("Passed QC?", "On treatment?") classifies as tabular and parses cleanly.
      const questionCsv = [
        "sample_id,group,value,Passed QC?,On treatment?",
        "S1,ctrl,1.2,yes,no",
        "S2,ctrl,1.4,yes,no",
        "S3,drug,5.1,yes,yes",
        "S4,drug,5.5,no,yes",
        "",
      ].join("\n");
      const questionPath = path.join(tmpDir, "samples.csv");
      await writeFile(questionPath, questionCsv, "utf8");
      assert.equal(classifyInputFileKind("samples.csv", Buffer.from(questionCsv)), "tabular");
      assert.equal(await classifyInputFileFromPath(questionPath), "tabular");
      const qProf = await profileCsvFile(questionPath);
      assert.equal(qProf.rowCount, 4);
      assert.deepEqual(
        qProf.columns.map((c) => c.name),
        ["sample_id", "group", "value", "Passed QC?", "On treatment?"],
      );
      const qUnit = await extractCsvDataUnit(questionPath, { sampleIdColumn: "sample_id", sourceFile: "samples.csv" });
      assert.deepEqual(qUnit.unitIds, ["S1", "S2", "S3", "S4"]);

      // Explicit .csv with numeric data and exclamation/descriptive header also stays tabular, while prose notes stay notes.
      const exclCsv = "sample_id,group,value,QC Alert!\nS1,ctrl,1.2,ok\nS2,drug,5.4,ok\n";
      assert.equal(classifyInputFileKind("qc.csv", Buffer.from(exclCsv)), "tabular");
      assert.equal(
        classifyInputFileKind("notes.csv", "Did treatment work?\nWe saw no improvement in this pilot.\n"),
        "notes",
      );

      // 2. Should-Fix: 1-column European decimal-comma file (`value\n1,5\n2,7\n`) must NOT trigger R row names.
      const decCommaOneCol = "value\n1,5\n2,7\n3,9\n";
      const decPrep = prepareTabularText(decCommaOneCol, "dec.csv");
      assert.equal(decPrep.hasRRowNames, false);

      // 3. Must-Fix #1 (Fable v1.4.2): Comma-formatted values (both European decimal commas like "1,5" AND
      //    Excel thousands separators like "1,234" / "12,500") report a neutral hint naming both possibilities
      //    and NEVER advise blindly converting commas to periods.
      const semiDecCsv = "sample_id;group;value\nS1;ctrl;1,5\nS2;ctrl;1,8\nS3;drug;4,2\nS4;drug;4,6\n";
      const semiProf = profileCsvText("euro.csv", semiDecCsv);
      assert.throws(
        () =>
          validateCheckDesignAgainstCsv(
            {
              input_csv: "euro.csv",
              value_column: "value",
              comparison: { kind: "two-group", condition_column: "group", group_a: "drug", group_b: "ctrl" },
            },
            semiProf,
          ),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /comma-formatted values such as "1,5" \(decimal comma or thousands separator/i);
          assert.doesNotMatch(err.message, /convert decimal commas to periods/i);
          return true;
        },
      );

      const thousandsCsv = 'sample_id,group,value\nS1,ctrl,850\nS2,ctrl,"1,234"\nS3,drug,"12,500"\nS4,drug,"1,234,567"\n';
      const thousandsProf = profileCsvText("excel-thousands.csv", thousandsCsv);
      assert.throws(
        () =>
          validateCheckDesignAgainstCsv(
            {
              input_csv: "excel-thousands.csv",
              value_column: "value",
              comparison: { kind: "two-group", condition_column: "group", group_a: "drug", group_b: "ctrl" },
            },
            thousandsProf,
          ),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /comma-formatted values such as "1,234" \(decimal comma or thousands separator/i);
          assert.doesNotMatch(err.message, /convert decimal commas to periods/i);
          return true;
        },
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
