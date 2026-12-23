import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { buildPersistedBriefing, formatCompactRunSummary } from "../../src/v2/briefing.ts";
import { publishStagedOutputDir, updateCheckParamsAndRerun } from "../../src/v2/check-runner.ts";
import {
  formatAnswerProsePlain,
  formatClaimWhySentence,
  formatPlainOutcomeLabel,
  getLinkedFindingIds,
  isHypothesisClaim,
  isQuestionAnswerBasisStale,
  renderDraftHtml,
  renderDraftMarkdown,
  resolveEffectiveCheckVerdictForClaim,
  resolvePlainOutcomeTone,
} from "../../src/v2/draft-renderer.ts";
import { effectiveVerdict, evaluateProject, gradeIntervalPrediction } from "../../src/v2/evaluator.ts";
import {
  computeQuestionAnswerBasis,
  createProjectFolder,
  extractCsvDataUnit,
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
    assert.equal(twoPaperEval.claims[0]?.primaryStatus, "replicated");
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

      // 3. Astra #6: If project.json write fails AFTER checks/<id>/check.json and out/result.json
      // are already durable on disk, params.json MUST NOT be rolled back to old params!
      const partialFailDir = path.join(dir, "partial-fail-proj");
      await createProjectFolder(partialFailDir, {
        id: "proj-partial-fail",
        title: "Partial Fail Rerun Test",
        question: "Q?",
        checks: { "chk-scale": chk },
      });
      await writeCheckFiles(partialFailDir, chk, { script: checkScript, params: { scale: 1 } });

      // Freeze top-level project directory so project.json atomic temp-file creation fails,
      // while checks/chk-scale/ remains writable so out/result.json and check.json commit durably.
      await chmod(partialFailDir, 0o555);
      try {
        await assert.rejects(updateCheckParamsAndRerun(partialFailDir, "chk-scale", { scale: 9 }));
      } finally {
        await chmod(partialFailDir, 0o755);
      }

      // params.json, check.json, and out/result.json MUST remain consistent with scale=9!
      assert.deepEqual(await readCheckParams(partialFailDir, "chk-scale"), { scale: 9 });
      const partialReloaded = await readProject(partialFailDir);
      assert.equal(partialReloaded.checks["chk-scale"]?.result?.metrics.val, 9);
      const partialHashes = await readOnDiskCheckHashes(partialFailDir, partialReloaded);
      const partialEval = evaluateProject(partialReloaded, partialHashes);
      assert.equal(partialEval.checkFreshness["chk-scale"]?.isStale, false);

      // 4. Contrasting control: if execution aborts BEFORE out/ or check.json is written, params.json IS rolled back!
      const abortCtrl = new AbortController();
      abortCtrl.abort();
      await assert.rejects(
        updateCheckParamsAndRerun(partialFailDir, "chk-scale", { scale: 99 }, { signal: abortCtrl.signal }),
      );
      assert.deepEqual(await readCheckParams(partialFailDir, "chk-scale"), { scale: 9 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("measuredDataK separates measured-data replication from paper support in evaluator, draft-renderer, and briefing", () => {
    const dataCheck1 = makeDataCheck("chk-data-1", {
      dataUnit: {
        unitKind: "global",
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

    // 1. Mixed 1 measured dataset + 1 supporting paper: K=2/replicated preserved for benchmark compatibility,
    //    but measuredDataK === 1 so UI & briefing render "Supported" (NEVER "Repeated across 2 independent datasets")!
    assert.equal(evMixed.predicates.K, 2);
    assert.equal(evMixed.primaryStatus, "replicated");
    assert.equal(evMixed.measuredDataK, 1);
    assert.equal(resolvePlainOutcomeTone(evMixed, proj.checks, evaluated.checkFreshness), "held");
    assert.equal(formatPlainOutcomeLabel(evMixed, proj.checks, evaluated.checkFreshness), "Supported");
    assert.equal(
      formatClaimWhySentence(evMixed, proj.checks, evaluated.checkFreshness),
      "Seen in one dataset and reported in linked papers; not yet repeated in a second independent dataset.",
    );

    // 2. Two papers alone: K=2/replicated preserved for benchmark compatibility, measuredDataK === 0,
    //    rendered as "Reported" in both draft-renderer.ts and briefing.ts!
    assert.equal(evTwoPapers.predicates.K, 2);
    assert.equal(evTwoPapers.primaryStatus, "replicated");
    assert.equal(evTwoPapers.measuredDataK, 0);
    assert.equal(resolvePlainOutcomeTone(evTwoPapers, proj.checks, evaluated.checkFreshness), "reported");
    assert.equal(formatPlainOutcomeLabel(evTwoPapers, proj.checks, evaluated.checkFreshness), "Reported");
    assert.equal(
      formatClaimWhySentence(evTwoPapers, proj.checks, evaluated.checkFreshness),
      "Reported in linked papers; not yet tested against raw data.",
    );

    // 3. Two disjoint measured datasets: measuredDataK === 2 -> "Replicated" / "Repeated across 2 independent datasets"!
    assert.equal(evTwoDatasets.predicates.K, 2);
    assert.equal(evTwoDatasets.primaryStatus, "replicated");
    assert.equal(evTwoDatasets.measuredDataK, 2);
    assert.equal(resolvePlainOutcomeTone(evTwoDatasets, proj.checks, evaluated.checkFreshness), "held");
    assert.equal(formatPlainOutcomeLabel(evTwoDatasets, proj.checks, evaluated.checkFreshness), "Replicated");
    assert.equal(
      formatClaimWhySentence(evTwoDatasets, proj.checks, evaluated.checkFreshness),
      "Repeated in independent data and survived attempts to break it.",
    );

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

    // (a) verdict: "inconclusive" primary data check -> Finding (isHypothesisClaim === false), tone "inconclusive", label "Inconclusive" even with needsData set.
    const evInc = evaluated.claims.find((c) => c.claim.id === "clm-inc")!;
    assert.deepEqual(evInc.executedCheckIds, ["chk-inc"]);
    assert.equal(evInc.hasInconclusiveData, true);
    assert.equal(isHypothesisClaim(evInc, proj.checks, evaluated.checkFreshness), false);
    assert.equal(resolvePlainOutcomeTone(evInc, proj.checks, evaluated.checkFreshness), "inconclusive");
    assert.equal(formatPlainOutcomeLabel(evInc, proj.checks, evaluated.checkFreshness), "Inconclusive");
    assert.match(
      formatClaimWhySentence(evInc, proj.checks, evaluated.checkFreshness),
      /Additional longitudinal samples/,
    );

    // Without needsData, inconclusive why-sentence explains checks did not establish a clear direction.
    const incNoNeedsProj = makeBaseProject({
      claims: [{ ...claimInconclusive, needsData: undefined }],
      checks: { "chk-inc": { ...chkInconclusive, result: { ...chkInconclusive.result!, needsData: undefined } } },
    });
    const incNoNeedsEval = evaluateProject(incNoNeedsProj);
    assert.equal(
      formatClaimWhySentence(incNoNeedsEval.claims[0]!, incNoNeedsProj.checks, incNoNeedsEval.checkFreshness),
      "Completed checks did not establish a clear direction.",
    );

    // (b) role: "control"-only supporting data check -> Finding, S=true, K=1, measuredDataK=1, tone "held", label "Supported".
    const evCtrl = evaluated.claims.find((c) => c.claim.id === "clm-ctrl-only")!;
    assert.deepEqual(evCtrl.executedCheckIds, ["chk-ctrl-sup"]);
    assert.equal(evCtrl.predicates.S, true);
    assert.equal(evCtrl.predicates.K, 1);
    assert.equal(evCtrl.measuredDataK, 1);
    assert.equal(evCtrl.controlPassed, true);
    assert.equal(isHypothesisClaim(evCtrl, proj.checks, evaluated.checkFreshness), false);
    assert.equal(resolvePlainOutcomeTone(evCtrl, proj.checks, evaluated.checkFreshness), "held");
    assert.equal(formatPlainOutcomeLabel(evCtrl, proj.checks, evaluated.checkFreshness), "Supported");

    // Control-only failing check (without refutesClaimOnFailure) keeps F=true, D=false, controlPassed=false, tone "fragile".
    const evCtrlFail = evaluated.claims.find((c) => c.claim.id === "clm-ctrl-fail-only")!;
    assert.equal(evCtrlFail.predicates.F, true);
    assert.equal(evCtrlFail.predicates.D, false);
    assert.equal(evCtrlFail.controlPassed, false);
    assert.equal(isHypothesisClaim(evCtrlFail, proj.checks, evaluated.checkFreshness), false);
    assert.equal(resolvePlainOutcomeTone(evCtrlFail, proj.checks, evaluated.checkFreshness), "fragile");
    assert.equal(formatPlainOutcomeLabel(evCtrlFail, proj.checks, evaluated.checkFreshness), "Fragile");

    // (c) role: "break-it"-only supporting data check -> Finding, S=true, K=1, measuredDataK=1, tone "held", label "Supported".
    const evBi = evaluated.claims.find((c) => c.claim.id === "clm-bi-only")!;
    assert.deepEqual(evBi.executedCheckIds, ["chk-bi-sup"]);
    assert.equal(evBi.predicates.S, true);
    assert.equal(evBi.predicates.K, 1);
    assert.equal(evBi.measuredDataK, 1);
    assert.equal(isHypothesisClaim(evBi, proj.checks, evaluated.checkFreshness), false);
    assert.equal(resolvePlainOutcomeTone(evBi, proj.checks, evaluated.checkFreshness), "held");
    assert.equal(formatPlainOutcomeLabel(evBi, proj.checks, evaluated.checkFreshness), "Supported");

    // (d) True untested hypothesis (evidence: []) & failed-only check -> isHypothesisClaim === true.
    const evHyp = evaluated.claims.find((c) => c.claim.id === "clm-hyp")!;
    assert.deepEqual(evHyp.executedCheckIds, []);
    assert.equal(isHypothesisClaim(evHyp, proj.checks, evaluated.checkFreshness), true);
    assert.equal(resolvePlainOutcomeTone(evHyp, proj.checks, evaluated.checkFreshness), "not-tested");

    const evFailedOnly = evaluated.claims.find((c) => c.claim.id === "clm-failed-only")!;
    assert.deepEqual(evFailedOnly.executedCheckIds, []);
    assert.equal(isHypothesisClaim(evFailedOnly, proj.checks, evaluated.checkFreshness), true);

    // Markdown and HTML render "Inconclusive" cleanly.
    const md = renderDraftMarkdown(evaluated);
    const html = renderDraftHtml(evaluated);
    assert.ok(md.includes("### clm-inc — [Inconclusive]"));
    assert.ok(html.includes('pill-status-inconclusive">Inconclusive<'));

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

    // Even when an inconclusive completed check carries needsData, Full Auto counts it as "1 inconclusive", not "needs data".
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
    assert.match(incWithNeedsSummary, /1 inconclusive/);
    assert.equal(incWithNeedsSummary.includes("needs data"), false);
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
      text: "Claim with a supporting passage.",
      evidence: [{ checkId: "chk-pass-sup", role: "context" }],
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
    };

    const proj = makeBaseProject({
      claims: [claimIncPassage, claimIncData, claimSupPassage],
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

    // Context-passage Reported claims in briefing.json must say "Reported in linked papers",
    // NOT "Completed checks did not establish a clear direction".
    const diff = computeBriefingDiff(evaluated, evaluated);
    const briefing = buildPersistedBriefing(evaluated, evaluated, diff, { mode: "single-run" });
    const supPassageBriefing = briefing.whatCannotBeDecided.find((item) => item.claimId === "clm-sup-passage");
    assert.ok(supPassageBriefing, "Expected context-only Reported claim in whatCannotBeDecided");
    assert.match(supPassageBriefing.summary, /Reported in linked papers; not yet tested against raw data/);
    assert.equal(supPassageBriefing.summary.includes("did not establish a clear direction"), false);
  });
});
