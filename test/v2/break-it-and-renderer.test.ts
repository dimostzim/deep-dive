import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import {
  createBreakItPrompt,
  createIntakePrompt,
  selectAdversarialProvider,
} from "../../src/v2/agent-prompts.ts";
import {
  buildCutoffSweepParams,
  buildDuplicateRowsParams,
  buildLabelPermutationParams,
  buildLeaveOneGroupOutParams,
  buildNegativeControlParams,
  buildSubgroupReversalParams,
  createBreakItScript,
  createCutoffSweepScript,
  createDuplicateRowsScript,
  createLabelPermutationScript,
  createLeaveOneGroupOutScript,
  createNegativeControlScript,
  createSubgroupReversalScript,
} from "../../src/v2/break-it.ts";
import {
  classifyRetiredKind,
  escapeHtml,
  formatActiveRunLabelPlain,
  formatAutopilotStepPlain,
  formatClaimProsePlain,
  formatClaimStatusLabel,
  formatClaimWhySentence,
  formatPlainOutcomeLabel,
  formatStaleReasonsPlain,
  formatStopReasonPlain,
  getEffectiveNeedsData,
  renderDraftHtml,
  renderDraftMarkdown,
  resolveClaimStatusTone,
  resolvePlainOutcomeTone,
  resolveTextWithLiveValues,
} from "../../src/v2/draft-renderer.ts";
import { evaluateProject } from "../../src/v2/evaluator.ts";
import { createProjectFolder, readProject, writeProject } from "../../src/v2/store.ts";
import { acceptChange, proposeChange } from "../../src/v2/tracked-changes.ts";
import {
  V2_SCHEMA_VERSION,
  type Check,
  type CheckResultPayload,
  type DataUnit,
  type EvaluatedClaim,
  type EvaluatedProject,
} from "../../src/v2/types.ts";

interface ScriptRunOutput {
  result: CheckResultPayload;
  svg: string;
}

function runBreakItScript(
  scriptSource: string,
  params: object,
  csvFiles: Record<string, string>,
): ScriptRunOutput {
  const dir = mkdtempSync(path.join(os.tmpdir(), "deep-dive-v2-breakit-"));
  try {
    for (const [relPath, content] of Object.entries(csvFiles)) {
      const fullPath = path.join(dir, relPath);
      mkdirSync(path.dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, content, "utf8");
    }
    const scriptPath = path.join(dir, "script.py");
    const paramsPath = path.join(dir, "params.json");
    const outDir = path.join(dir, "out");
    writeFileSync(scriptPath, scriptSource, "utf8");
    writeFileSync(paramsPath, JSON.stringify(params, null, 2), "utf8");

    execFileSync("python3", [scriptPath, "--params", paramsPath, "--out", outDir], {
      cwd: dir,
      stdio: "pipe",
    });

    const result = JSON.parse(readFileSync(path.join(outDir, "result.json"), "utf8")) as CheckResultPayload;
    const svg = readFileSync(path.join(outDir, "figure.svg"), "utf8");

    // Verify invariants required for every Break-It result payload
    assert.equal(result.figurePath, "figure.svg");
    assert.ok(result.summary.length > 0);
    for (const [key, value] of Object.entries(result.metrics)) {
      if (typeof value === "number") {
        assert.ok(Number.isFinite(value), `metric ${key} must be finite`);
      }
    }
    const table = result.table;
    if (!table) {
      assert.fail("Break-It result must include a keyed table");
    }
    const seenKeys = new Set<string>();
    for (const row of table.rows) {
      const keyVal: string = String(row[table.keyColumn]);
      assert.equal(seenKeys.has(keyVal), false, `duplicate key ${keyVal} in table.${table.keyColumn}`);
      seenKeys.add(keyVal);
    }
    assert.ok(svg.startsWith("<svg ") && svg.includes("</svg>"), "figure.svg must be valid SVG");
    assert.ok(svg.includes('fill="#FFFFFF"'), "figure.svg must have white background");

    return { result, svg };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("Break-It Python scripts (real python3 execution)", () => {
  test("1. leave-one-group-out: passes when robust across groups and fails when driven by one outlier group", () => {
    const script = createLeaveOneGroupOutScript();
    assert.equal(script, createBreakItScript("leave-one-group-out"));

    // Positive: 4 groups, consistent strong positive effect (~ +10) in every group (including XML chars in group name)
    const robustCsv = [
      "group,condition,value",
      "Lab & A,treated,20.1", "Lab & A,treated,20.4", "Lab & A,control,10.0", "Lab & A,control,10.2",
      "Lab <B>,treated,21.0", "Lab <B>,treated,20.6", "Lab <B>,control,10.5", "Lab <B>,control,10.1",
      "Lab C,treated,19.8", "Lab C,treated,20.2", "Lab C,control,9.9", "Lab C,control,10.3",
      "Lab D,treated,20.5", "Lab D,treated,20.9", "Lab D,control,10.4", "Lab D,control,10.0",
    ].join("\n");

    const passRun = runBreakItScript(
      script,
      buildLeaveOneGroupOutParams({
        input_csv: "sources/data.csv",
        group_column: "group",
        condition_column: "condition",
        value_column: "value",
        group_a: "treated",
        group_b: "control",
        expected_sign: "positive",
      }),
      { "sources/data.csv": robustCsv },
    );
    assert.equal(passRun.result.verdict, "supports");
    assert.equal(passRun.result.metrics.surviving_groups, 4);
    assert.equal(passRun.result.metrics.total_groups, 4);
    assert.equal(passRun.result.metrics.survival_fraction, 1);
    assert.ok(passRun.svg.includes("Lab &amp; A"));
    assert.ok(passRun.svg.includes("Lab &lt;B&gt;"));

    // Negative: only G1 has a big effect; G2-G4 have ~0 effect -> dropping G1 breaks CI
    const fragileCsv = [
      "group,condition,value",
      "G1,treated,35.0", "G1,treated,36.0", "G1,control,10.0", "G1,control,10.5",
      "G2,treated,10.1", "G2,treated,9.9", "G2,control,10.0", "G2,control,10.2",
      "G3,treated,10.0", "G3,treated,10.3", "G3,control,10.1", "G3,control,9.8",
      "G4,treated,9.9", "G4,treated,10.1", "G4,control,10.0", "G4,control,10.1",
    ].join("\n");

    const failRun = runBreakItScript(
      script,
      buildLeaveOneGroupOutParams({
        input_csv: "sources/data.csv",
        group_column: "group",
        condition_column: "condition",
        value_column: "value",
        group_a: "treated",
        group_b: "control",
        ci_method: "bootstrap",
        n_bootstrap: 400,
        seed: 7,
      }),
      { "sources/data.csv": fragileCsv },
    );
    assert.equal(failRun.result.verdict, "fragile");
    assert.ok(Number(failRun.result.metrics.dropped_failing_groups) >= 1);
    const g1Row = failRun.result.table?.rows.find((r) => r.omitted_group === "G1");
    assert.equal(g1Row?.survives, false);
  });

  test("2. cutoff-sweep: supports robust subgroups and downgrades Coral-Reefs-style fragile regions under cutoff + leave-one-site-out", () => {
    const script = createCutoffSweepScript();
    assert.equal(script, createBreakItScript("cutoff-sweep"));

    // Positive: 2 ecoregions, strong separation across distinct informative splits at cutoffs 10, 11, 12 and across every omitted site
    const robustRows = ["Ecoregion,Site_ID,Depth_m,Percent_Bleaching"];
    for (const region of ["Region_Stable_1", "Region_Stable_2"]) {
      for (let s = 1; s <= 4; s++) {
        robustRows.push(`${region},S${s},5.0,${60 + s * 0.4}`);
        robustRows.push(`${region},S${s},8.0,${58 + s * 0.3}`);
        robustRows.push(`${region},S${s},10.5,${32 + s * 0.3}`);
        robustRows.push(`${region},S${s},11.5,${28 + s * 0.2}`);
        robustRows.push(`${region},S${s},15.0,${10 + s * 0.4}`);
        robustRows.push(`${region},S${s},18.0,${11 + s * 0.2}`);
      }
    }
    const passRun = runBreakItScript(
      script,
      buildCutoffSweepParams({
        input_csv: "sources/reefs.csv",
        threshold_column: "Depth_m",
        value_column: "Percent_Bleaching",
        cutoffs: [10, 11, 12],
        baseline_cutoff: 10,
        subgroup_column: "Ecoregion",
        omit_group_column: "Site_ID",
      }),
      { "sources/reefs.csv": robustRows.join("\n") },
    );
    assert.equal(passRun.result.verdict, "supports");
    assert.equal(passRun.result.metrics.total_groups, 2);
    assert.equal(passRun.result.metrics.baseline_significant_count, 2);
    assert.equal(passRun.result.metrics.surviving_all_count, 2);
    assert.equal(passRun.result.metrics.surviving_variants, passRun.result.metrics.total_variants);

    // Negative (Coral Reefs style): 1 robust region + 2 fragile regions (one breaks at cutoff 11-12, one breaks when site S1 is omitted)
    const reefRows = ["Ecoregion,Site_ID,Depth_m,Percent_Bleaching"];
    // Region A: genuinely robust across all cutoffs (distinct informative splits at 11 and 12) & sites
    for (let s = 1; s <= 4; s++) {
      reefRows.push(`Region_A,A${s},6.0,${55 + s * 0.5}`);
      reefRows.push(`Region_A,A${s},8.5,${53 + s * 0.4}`);
      reefRows.push(`Region_A,A${s},10.5,${30 + s * 0.3}`);
      reefRows.push(`Region_A,A${s},11.5,${26 + s * 0.2}`);
      reefRows.push(`Region_A,A${s},15.0,${12 + s * 0.3}`);
      reefRows.push(`Region_A,A${s},19.0,${11 + s * 0.2}`);
    }
    // Region B: significant at cutoff=10, but rows at depth 10.5 and 11.5 have LOW bleaching so moving cutoff to 11/12 destroys the effect
    reefRows.push("Region_B,B1,6.0,42.0", "Region_B,B2,7.0,41.0", "Region_B,B3,8.0,43.0");
    reefRows.push("Region_B,B1,10.5,5.0", "Region_B,B2,10.5,6.0", "Region_B,B3,11.5,4.0", "Region_B,B1,11.6,5.5");
    reefRows.push("Region_B,B1,14.0,30.0", "Region_B,B2,15.0,32.0", "Region_B,B3,16.0,31.0");
    // Region C: significant at baseline only because site C1 has elevated shallow bleaching; omitting C1 collapses significance
    reefRows.push(
      "Region_C,C1,6.0,42.0",
      "Region_C,C1,6.5,43.0",
      "Region_C,C1,7.0,41.0",
      "Region_C,C1,7.5,42.0",
      "Region_C,C1,8.0,42.5",
    );
    reefRows.push("Region_C,C2,6.5,20.0", "Region_C,C3,7.5,21.0");
    reefRows.push("Region_C,C2,10.5,20.2", "Region_C,C3,11.5,19.8");
    reefRows.push(
      "Region_C,C1,14.5,20.0",
      "Region_C,C2,15.0,20.5",
      "Region_C,C3,16.0,19.5",
      "Region_C,C2,17.0,20.0",
      "Region_C,C3,18.0,20.2",
    );

    const failRun = runBreakItScript(
      script,
      buildCutoffSweepParams({
        input_csv: "sources/reefs.csv",
        threshold_column: "Depth_m",
        value_column: "Percent_Bleaching",
        cutoffs: [10, 11, 12],
        baseline_cutoff: 10,
        subgroup_column: "Ecoregion",
        omit_group_column: "Site_ID",
      }),
      { "sources/reefs.csv": reefRows.join("\n") },
    );
    assert.equal(failRun.result.verdict, "fragile");
    assert.equal(failRun.result.metrics.total_groups, 3);
    assert.equal(failRun.result.metrics.baseline_significant_count, 3);
    assert.equal(failRun.result.metrics.surviving_all_count, 1);
    const regionARow = failRun.result.table?.rows.find((r) => r.group === "Region_A");
    const regionBRow = failRun.result.table?.rows.find((r) => r.group === "Region_B");
    const regionCRow = failRun.result.table?.rows.find((r) => r.group === "Region_C");
    assert.equal(regionARow?.survives_all, true);
    assert.equal(regionBRow?.survives_all, false);
    assert.equal(regionCRow?.survives_all, false);
  });

  test("3. duplicate-rows: passes on unique rows and flags duplicate IDs / exact measurement copies", () => {
    const script = createDuplicateRowsScript();
    assert.equal(script, createBreakItScript("duplicate-rows"));

    const cleanCsv = [
      "sample_id,growth_rate,od600",
      "S1,1.21,0.45",
      "S2,1.35,0.52",
      "S3,1.18,0.41",
      "S4,1.42,0.58",
    ].join("\n");

    const passRun = runBreakItScript(
      script,
      buildDuplicateRowsParams({
        input_csv: "sources/samples.csv",
        id_column: "sample_id",
        value_columns: ["growth_rate", "od600"],
      }),
      { "sources/samples.csv": cleanCsv },
    );
    assert.equal(passRun.result.verdict, "supports");
    assert.equal(passRun.result.metrics.raw_row_count, 4);
    assert.equal(passRun.result.metrics.unique_id_count, 4);
    assert.equal(passRun.result.metrics.duplicate_id_rows, 0);
    assert.equal(passRun.result.metrics.exact_duplicate_rows, 0);
    assert.equal(passRun.result.metrics.inflation_ratio, 1);

    const dupCsv = [
      "sample_id,growth_rate,od600",
      "S1,1.21,0.45",
      "S1,1.21,0.45",
      "S2,1.35,0.52",
      "S3,1.35,0.52",
    ].join("\n");

    const failRun = runBreakItScript(
      script,
      buildDuplicateRowsParams({
        input_csv: "sources/samples.csv",
        id_column: "sample_id",
        value_columns: ["growth_rate", "od600"],
      }),
      { "sources/samples.csv": dupCsv },
    );
    assert.equal(failRun.result.verdict, "fragile");
    assert.equal(failRun.result.metrics.raw_row_count, 4);
    assert.equal(failRun.result.metrics.unique_id_count, 3);
    assert.equal(failRun.result.metrics.duplicate_id_rows, 1);
    assert.equal(failRun.result.metrics.exact_duplicate_rows, 2);
    assert.ok(Number(failRun.result.metrics.inflation_ratio) > 1.3);
  });

  test("4. label-permutation: supports strong separated labels and flags noise under fixed seed", () => {
    const script = createLabelPermutationScript();
    assert.equal(script, createBreakItScript("label-permutation"));

    const strongCsv = [
      "block,arm,score",
      "B1,drug,18.1", "B1,drug,19.0", "B1,drug,18.5", "B1,placebo,9.2", "B1,placebo,8.8", "B1,placebo,9.5",
      "B2,drug,20.2", "B2,drug,19.7", "B2,drug,20.5", "B2,placebo,10.1", "B2,placebo,9.9", "B2,placebo,10.4",
    ].join("\n");

    const paramsStrong = buildLabelPermutationParams({
      input_csv: "sources/trial.csv",
      condition_column: "arm",
      value_column: "score",
      group_a: "drug",
      group_b: "placebo",
      block_column: "block",
      claim_assertion: "effect",
      n_permutations: 500,
      alpha: 0.05,
      seed: 123,
    });
    const passRun1 = runBreakItScript(script, paramsStrong, { "sources/trial.csv": strongCsv });
    const passRun2 = runBreakItScript(script, paramsStrong, { "sources/trial.csv": strongCsv });
    assert.equal(passRun1.result.verdict, "supports");
    assert.ok(Number(passRun1.result.metrics.p_value) <= 0.05);
    assert.deepEqual(passRun1.result.metrics, passRun2.result.metrics, "permutation must be deterministic for fixed seed");

    const nullCsv = [
      "arm,score",
      "drug,10.0", "drug,12.0", "drug,9.5", "drug,11.0", "drug,10.5",
      "placebo,10.2", "placebo,11.8", "placebo,9.8", "placebo,10.7", "placebo,10.3",
    ].join("\n");

    const failRun = runBreakItScript(
      script,
      buildLabelPermutationParams({
        input_csv: "sources/trial.csv",
        condition_column: "arm",
        value_column: "score",
        group_a: "drug",
        group_b: "placebo",
        claim_assertion: "effect",
        n_permutations: 400,
        alpha: 0.05,
        seed: 123,
      }),
      { "sources/trial.csv": nullCsv },
    );
    assert.equal(failRun.result.verdict, "fragile");
    assert.ok(Number(failRun.result.metrics.p_value) > 0.05);

    // Without explicit claim_assertion="effect", non-significant null data returns "inconclusive" (never false "fragile").
    const unsetAssertionRun = runBreakItScript(
      script,
      buildLabelPermutationParams({
        input_csv: "sources/trial.csv",
        condition_column: "arm",
        value_column: "score",
        group_a: "drug",
        group_b: "placebo",
        n_permutations: 400,
        alpha: 0.05,
        seed: 123,
      }),
      { "sources/trial.csv": nullCsv },
    );
    assert.equal(unsetAssertionRun.result.verdict, "inconclusive");
    assert.ok(Number(unsetAssertionRun.result.metrics.p_value) > 0.05);
  });

  test("5. negative-control: supports flat control and returns contradicts when control shows spurious effect", () => {
    const script = createNegativeControlScript();
    assert.equal(script, createBreakItScript("negative-control"));

    // Positive (separate control CSV): active +0.40, heat-inactivated +0.01
    const activeCsv = [
      "treatment,rate",
      "vehicle,1.00", "vehicle,1.02", "vehicle,0.98",
      "KX-417,1.41", "KX-417,1.39", "KX-417,1.40",
    ].join("\n");
    const cleanControlCsv = [
      "treatment,rate",
      "vehicle,1.00", "vehicle,1.01", "vehicle,0.99",
      "heat-inactivated KX-417,1.01", "heat-inactivated KX-417,1.02", "heat-inactivated KX-417,1.00",
    ].join("\n");

    const passRun = runBreakItScript(
      script,
      buildNegativeControlParams({
        input_csv: "sources/active.csv",
        control_csv: "sources/control.csv",
        condition_column: "treatment",
        value_column: "rate",
        baseline_label: "vehicle",
        active_label: "KX-417",
        control_label: "heat-inactivated KX-417",
        max_control_abs_effect: 0.05,
        max_control_ratio: 0.2,
      }),
      {
        "sources/active.csv": activeCsv,
        "sources/control.csv": cleanControlCsv,
      },
    );
    assert.equal(passRun.result.verdict, "supports");
    assert.equal(passRun.result.metrics.control_passed, true);

    // Negative (single CSV): heat-inactivated control shows +0.35 spurious jump nearly matching active +0.40
    const badControlCsv = [
      "treatment,rate",
      "vehicle,1.00", "vehicle,1.02", "vehicle,0.98",
      "KX-417,1.40", "KX-417,1.42", "KX-417,1.38",
      "heat-inactivated KX-417,1.35", "heat-inactivated KX-417,1.37", "heat-inactivated KX-417,1.33",
    ].join("\n");

    const failRun = runBreakItScript(
      script,
      buildNegativeControlParams({
        input_csv: "sources/assay.csv",
        condition_column: "treatment",
        value_column: "rate",
        baseline_label: "vehicle",
        active_label: "KX-417",
        control_label: "heat-inactivated KX-417",
        max_control_abs_effect: 0.05,
        max_control_ratio: 0.2,
      }),
      { "sources/assay.csv": badControlCsv },
    );
    assert.equal(failRun.result.verdict, "fragile");
    assert.equal(failRun.result.metrics.control_passed, false);
    assert.ok(Number(failRun.result.metrics.control_to_active_ratio) > 0.8);

    const refutesRun = runBreakItScript(
      script,
      buildNegativeControlParams({
        input_csv: "sources/assay.csv",
        condition_column: "treatment",
        value_column: "rate",
        baseline_label: "vehicle",
        active_label: "KX-417",
        control_label: "heat-inactivated KX-417",
        max_control_abs_effect: 0.05,
        max_control_ratio: 0.2,
        refutes_claim_on_failure: true,
      }),
      { "sources/assay.csv": badControlCsv },
    );
    assert.equal(refutesRun.result.verdict, "contradicts");
    assert.equal(refutesRun.result.metrics.control_passed, false);
  });

  test("6. subgroup-reversal: supports consistent strata and catches Simpson's paradox reversal", () => {
    const script = createSubgroupReversalScript();
    assert.equal(script, createBreakItScript("subgroup-reversal"));

    // Positive: treated > control in both Batch_1 and Batch_2, and overall
    const consistentCsv = [
      "batch,arm,outcome",
      "Batch_1,treated,15.0", "Batch_1,treated,15.4", "Batch_1,control,10.0", "Batch_1,control,10.2",
      "Batch_2,treated,25.0", "Batch_2,treated,24.8", "Batch_2,control,20.0", "Batch_2,control,20.3",
    ].join("\n");

    const passRun = runBreakItScript(
      script,
      buildSubgroupReversalParams({
        input_csv: "sources/batches.csv",
        condition_column: "arm",
        value_column: "outcome",
        stratum_column: "batch",
        group_a: "treated",
        group_b: "control",
      }),
      { "sources/batches.csv": consistentCsv },
    );
    assert.equal(passRun.result.verdict, "supports");
    assert.equal(passRun.result.metrics.reversal_detected, false);
    assert.equal(passRun.result.metrics.opposing_strata, 0);

    // Negative (Simpson's paradox): treated is WORSE than control inside EVERY batch (-2),
    // but treated is heavily over-represented in high-baseline Batch_2 so pooled diff is positive!
    const simpsonCsv = [
      "batch,arm,outcome",
      "Batch_1,treated,8.0",
      "Batch_1,control,10.0", "Batch_1,control,10.0", "Batch_1,control,10.0", "Batch_1,control,10.0", "Batch_1,control,10.0",
      "Batch_2,treated,28.0", "Batch_2,treated,28.0", "Batch_2,treated,28.0", "Batch_2,treated,28.0", "Batch_2,treated,28.0",
      "Batch_2,control,30.0",
    ].join("\n");

    const contradictRun = runBreakItScript(
      script,
      buildSubgroupReversalParams({
        input_csv: "sources/simpson.csv",
        condition_column: "arm",
        value_column: "outcome",
        stratum_column: "batch",
        group_a: "treated",
        group_b: "control",
      }),
      { "sources/simpson.csv": simpsonCsv },
    );
    assert.equal(contradictRun.result.verdict, "contradicts");
    assert.equal(contradictRun.result.metrics.reversal_detected, true);
    assert.ok(Number(contradictRun.result.metrics.pooled_diff) > 0);
    assert.ok(Number(contradictRun.result.metrics.weighted_stratum_diff) < 0);
    assert.equal(contradictRun.result.metrics.opposing_strata, 2);

    // Also verify configurable reversal_verdict: "fragile"
    const fragileRun = runBreakItScript(
      script,
      buildSubgroupReversalParams({
        input_csv: "sources/simpson.csv",
        condition_column: "arm",
        value_column: "outcome",
        stratum_column: "batch",
        group_a: "treated",
        group_b: "control",
        reversal_verdict: "fragile",
      }),
      { "sources/simpson.csv": simpsonCsv },
    );
    assert.equal(fragileRun.result.verdict, "fragile");
  });

  test("Break-It scripts fail loudly (non-zero exit) on missing required columns", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "deep-dive-v2-fail-"));
    try {
      mkdirSync(path.join(dir, "sources"), { recursive: true });
      writeFileSync(path.join(dir, "sources/bad.csv"), "only_col\n1\n2\n", "utf8");
      const scriptPath = path.join(dir, "script.py");
      const paramsPath = path.join(dir, "params.json");
      writeFileSync(scriptPath, createDuplicateRowsScript(), "utf8");
      writeFileSync(
        paramsPath,
        JSON.stringify(
          buildDuplicateRowsParams({
            input_csv: "sources/bad.csv",
            id_column: "missing_id",
            value_columns: ["missing_val"],
          }),
        ),
        "utf8",
      );
      assert.throws(() => {
        execFileSync("python3", [scriptPath, "--params", paramsPath, "--out", path.join(dir, "out")], {
          cwd: dir,
          stdio: "pipe",
        });
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Audit #13: exact Student-t critical value matches reference quantiles across df & alpha and rejects invalid alpha", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "deep-dive-v2-tcrit-"));
    try {
      const scriptPath = path.join(dir, "breakit_mod.py");
      writeFileSync(scriptPath, createCutoffSweepScript(), "utf8");
      const probe = [
        "import importlib.util, json, sys",
        "spec = importlib.util.spec_from_file_location('breakit_mod', sys.argv[1])",
        "mod = importlib.util.module_from_spec(spec)",
        "spec.loader.exec_module(mod)",
        "cases = [(1, 0.01), (1, 0.05), (10, 0.05), (1000, 0.05)]",
        "print(json.dumps([mod._t_critical(df, a) for df, a in cases]))",
      ].join("\n");
      const out = execFileSync("python3", ["-c", probe, scriptPath], { encoding: "utf8" });
      const values = JSON.parse(out) as number[];
      const expected = [63.6567411629, 12.7062047364, 2.228138852, 1.9623390808];
      assert.equal(values.length, expected.length);
      for (let i = 0; i < expected.length; i += 1) {
        assert.ok(
          Math.abs(values[i]! - expected[i]!) < 1e-5,
          `case ${i}: expected ${expected[i]}, got ${values[i]}`,
        );
      }

      // Invalid alpha must fail loudly.
      for (const badAlpha of [0, 1, -0.05, 1.2]) {
        assert.throws(() => {
          execFileSync(
            "python3",
            [
              "-c",
              "import importlib.util, sys; spec = importlib.util.spec_from_file_location('m', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); m._t_critical(10, float(sys.argv[2]))",
              scriptPath,
              String(badAlpha),
            ],
            { stdio: "pipe" },
          );
        });
      }

      // End-to-end cutoff-sweep at df≈1, alpha=0.01 where old rough approximation (~10.3) would falsely pass:
      // low=[20, 22] (mean 21, var 2), high=[0, 0] (mean 0, var 0) -> se=1, df=1, t=21 < 63.6567 -> must NOT pass!
      const csv = [
        "depth,val",
        "5,20.0",
        "6,22.0",
        "15,0.0",
        "16,0.0",
      ].join("\n");
      const sweepRun = runBreakItScript(
        createCutoffSweepScript(),
        buildCutoffSweepParams({
          input_csv: "sources/df1.csv",
          threshold_column: "depth",
          value_column: "val",
          cutoffs: [10],
          baseline_cutoff: 10,
          alpha: 0.01,
        }),
        { "sources/df1.csv": csv },
      );
      assert.equal(sweepRun.result.verdict, "inconclusive");
      assert.equal(sweepRun.result.metrics.baseline_significant_count, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Audit #12: leave-one-group-out never counts unevaluable subsets (n < 2) as surviving across Welch, paired, and bootstrap", () => {
    const script = createLeaveOneGroupOutScript();

    // 2 groups with 1 treated + 1 control each: baseline has n_a=2, n_b=2 (significant),
    // but omitting either group leaves n_a=1, n_b=1 (unevaluable -> excl=False -> survives=False).
    const twoGroupSparseCsv = [
      "group,pair,condition,value",
      "G1,P1,treated,20.0",
      "G1,P1,control,10.0",
      "G2,P2,treated,20.1",
      "G2,P2,control,10.0",
    ].join("\n");

    for (const cfg of [
      { ci_method: "normal" as const },
      { ci_method: "normal" as const, pair_column: "pair" },
      { ci_method: "bootstrap" as const, n_bootstrap: 100, seed: 11 },
      { ci_method: "bootstrap" as const, pair_column: "pair", n_bootstrap: 100, seed: 11 },
    ]) {
      const run = runBreakItScript(
        script,
        buildLeaveOneGroupOutParams({
          input_csv: "sources/sparse.csv",
          group_column: "group",
          condition_column: "condition",
          value_column: "value",
          group_a: "treated",
          group_b: "control",
          expected_sign: "positive",
          ...cfg,
        }),
        { "sources/sparse.csv": twoGroupSparseCsv },
      );
      assert.equal(run.result.verdict, "fragile");
      assert.equal(run.result.metrics.surviving_groups, 0);
      assert.equal(run.result.metrics.dropped_failing_groups, 2);
      for (const row of run.result.table?.rows ?? []) {
        assert.equal(row.survives, false);
      }
    }

    // Unevaluable baseline (n_a=1, n_b=2 across 2 groups) must return "inconclusive", never "supports".
    const unevaluableBaseCsv = [
      "group,condition,value",
      "G1,treated,25.0",
      "G1,control,10.0",
      "G2,control,10.5",
    ].join("\n");
    const baseRun = runBreakItScript(
      script,
      buildLeaveOneGroupOutParams({
        input_csv: "sources/base.csv",
        group_column: "group",
        condition_column: "condition",
        value_column: "value",
        group_a: "treated",
        group_b: "control",
        min_survival_fraction: 0.0,
      }),
      { "sources/base.csv": unevaluableBaseCsv },
    );
    assert.equal(baseRun.result.verdict, "inconclusive");
    assert.equal(baseRun.result.metrics.baseline_significant, false);
  });

  test("Audit #14 & Should-Fix: cutoff-sweep rejects blank omit groups, marks 1-site leave-one-out inconclusive, and honors min_survival_fraction < 1", () => {
    const script = createCutoffSweepScript();

    // 1-site subgroup with omit_group_column configured -> must NOT report "supports" with 0 attempted omissions!
    const oneSiteCsv = [
      "Ecoregion,Site_ID,Depth_m,Percent_Bleaching",
      "Region_Single,S1,5.0,60.0",
      "Region_Single,S1,6.0,61.0",
      "Region_Single,S1,7.0,59.0",
      "Region_Single,S1,15.0,10.0",
      "Region_Single,S1,16.0,11.0",
      "Region_Single,S1,17.0,9.0",
    ].join("\n");
    const oneSiteRun = runBreakItScript(
      script,
      buildCutoffSweepParams({
        input_csv: "sources/one-site.csv",
        threshold_column: "Depth_m",
        value_column: "Percent_Bleaching",
        cutoffs: [10, 12],
        baseline_cutoff: 10,
        subgroup_column: "Ecoregion",
        omit_group_column: "Site_ID",
      }),
      { "sources/one-site.csv": oneSiteCsv },
    );
    assert.equal(oneSiteRun.result.verdict, "inconclusive");
    assert.equal(oneSiteRun.result.metrics.unevaluable_group_count, 1);
    assert.equal(oneSiteRun.result.table?.rows[0]?.survives_all, false);

    // Blank omit_group_column value must fail loudly (non-zero exit).
    const dir = mkdtempSync(path.join(os.tmpdir(), "deep-dive-v2-blank-omit-"));
    try {
      mkdirSync(path.join(dir, "sources"), { recursive: true });
      writeFileSync(
        path.join(dir, "sources/blank-site.csv"),
        [
          "Site_ID,Depth_m,Val",
          "S1,5.0,60.0",
          ",6.0,61.0",
          "S2,15.0,10.0",
          "S2,16.0,11.0",
        ].join("\n"),
        "utf8",
      );
      const scriptPath = path.join(dir, "script.py");
      const paramsPath = path.join(dir, "params.json");
      writeFileSync(scriptPath, script, "utf8");
      writeFileSync(
        paramsPath,
        JSON.stringify(
          buildCutoffSweepParams({
            input_csv: "sources/blank-site.csv",
            threshold_column: "Depth_m",
            value_column: "Val",
            cutoffs: [10],
            omit_group_column: "Site_ID",
          }),
        ),
        "utf8",
      );
      assert.throws(() => {
        execFileSync("python3", [scriptPath, "--params", paramsPath, "--out", path.join(dir, "out")], {
          cwd: dir,
          stdio: "pipe",
        });
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // min_survival_fraction < 1.0: 3 of 4 distinct informative alternative splits pass (0.75) -> supports at 0.75, fragile at 0.80.
    const partialCutoffCsv = [
      "Depth_m,Val",
      "4.0,50.0", "5.0,51.0",
      "7.0,50.0", "8.0,51.0",
      "9.0,50.0", "9.5,51.0",
      "10.5,24.0", "11.0,25.0",
      "12.5,10.0", "13.0,11.0", "13.5,10.0", "14.0,11.0",
      "16.0,40.0", "17.0,41.0",
    ].join("\n");
    const allowPartial = runBreakItScript(
      script,
      buildCutoffSweepParams({
        input_csv: "sources/partial.csv",
        threshold_column: "Depth_m",
        value_column: "Val",
        // baseline=10; skipped extreme=20; informative alternatives at 6, 8.5, 12 pass while 15 fails -> 3/4 = 0.75.
        cutoffs: [6, 8.5, 10, 12, 15, 20],
        baseline_cutoff: 10,
        min_survival_fraction: 0.75,
      }),
      { "sources/partial.csv": partialCutoffCsv },
    );
    assert.equal(allowPartial.result.verdict, "supports");
    assert.equal(allowPartial.result.metrics.surviving_variants, 3);
    assert.equal(allowPartial.result.metrics.total_variants, 4);
    assert.equal(allowPartial.result.metrics.survival_fraction, 0.75);
    assert.match(allowPartial.result.summary, /3\/4/);

    const stricter = runBreakItScript(
      script,
      buildCutoffSweepParams({
        input_csv: "sources/partial.csv",
        threshold_column: "Depth_m",
        value_column: "Val",
        cutoffs: [6, 8.5, 10, 12, 15, 20],
        baseline_cutoff: 10,
        min_survival_fraction: 0.8,
      }),
      { "sources/partial.csv": partialCutoffCsv },
    );
    assert.equal(stricter.result.verdict, "fragile");
  });

  test("Audit #15: duplicate-rows uses exact Decimal comparison and never collapses 1.000000000001 vs 1.000000000002", () => {
    const script = createDuplicateRowsScript();

    const highPrecisionCsv = [
      "sample_id,measurement",
      "S1,1.000000000001",
      "S2,1.000000000002",
      "S3,1.000000000003",
    ].join("\n");
    const distinctRun = runBreakItScript(
      script,
      buildDuplicateRowsParams({
        input_csv: "sources/hp.csv",
        id_column: "sample_id",
        value_columns: ["measurement"],
      }),
      { "sources/hp.csv": highPrecisionCsv },
    );
    assert.equal(distinctRun.result.verdict, "supports");
    assert.equal(distinctRun.result.metrics.exact_duplicate_rows, 0);

    // Numerically identical representations (1.0 vs 1, -0.0 vs 0) are canonicalized identically
    // (exact_duplicate_rows = 2; rounded integer values across distinct IDs -> inconclusive),
    // while high-precision Decimal duplicates (1.234567 vs 1.2345670) trigger fragile.
    const normalizedDupCsv = [
      "sample_id,measurement",
      "S1,1.0",
      "S2,1",
      "S3,-0.0",
      "S4,0",
    ].join("\n");
    const dupRun = runBreakItScript(
      script,
      buildDuplicateRowsParams({
        input_csv: "sources/norm.csv",
        id_column: "sample_id",
        value_columns: ["measurement"],
      }),
      { "sources/norm.csv": normalizedDupCsv },
    );
    assert.equal(dupRun.result.verdict, "inconclusive");
    assert.equal(dupRun.result.metrics.exact_duplicate_rows, 2);

    const hpNormalizedDupCsv = [
      "sample_id,measurement",
      "S1,1.234567",
      "S2,1.2345670",
      "S3,2.345678",
      "S4,3.456789",
    ].join("\n");
    const hpDupRun = runBreakItScript(
      script,
      buildDuplicateRowsParams({
        input_csv: "sources/hp-norm.csv",
        id_column: "sample_id",
        value_columns: ["measurement"],
      }),
      { "sources/hp-norm.csv": hpNormalizedDupCsv },
    );
    // Distinct IDs sharing a single measurement column are reported as ambiguous ties (inconclusive),
    // while exact Decimal canonicalization still counts 1.234567 == 1.2345670 as an exact value match.
    assert.equal(hpDupRun.result.verdict, "inconclusive");
    assert.equal(hpDupRun.result.metrics.exact_duplicate_rows, 1);

    // Duplicate participant IDs with the same Decimal value trigger fragile.
    const hpSameIdDupCsv = [
      "sample_id,measurement",
      "S1,1.234567",
      "S1,1.2345670",
      "S3,2.345678",
      "S4,3.456789",
    ].join("\n");
    const hpSameIdDupRun = runBreakItScript(
      script,
      buildDuplicateRowsParams({
        input_csv: "sources/hp-same-id.csv",
        id_column: "sample_id",
        value_columns: ["measurement"],
      }),
      { "sources/hp-same-id.csv": hpSameIdDupCsv },
    );
    assert.equal(hpSameIdDupRun.result.verdict, "fragile");
    assert.equal(hpSameIdDupRun.result.metrics.duplicate_id_rows, 1);
  });

  test("Audit #16: label-permutation p-value is 100% invariant to 1e-13 rescaling and preserves metric precision", () => {
    const script = createLabelPermutationScript();
    const unscaledCsv = [
      "arm,score",
      "drug,10.0", "drug,11.0", "drug,12.0", "drug,10.5", "drug,11.5",
      "placebo,1.0", "placebo,1.5", "placebo,2.0", "placebo,1.2", "placebo,1.8",
    ].join("\n");
    const scaledCsv = [
      "arm,score",
      "drug,10.0e-13", "drug,11.0e-13", "drug,12.0e-13", "drug,10.5e-13", "drug,11.5e-13",
      "placebo,1.0e-13", "placebo,1.5e-13", "placebo,2.0e-13", "placebo,1.2e-13", "placebo,1.8e-13",
    ].join("\n");

    const params = buildLabelPermutationParams({
      input_csv: "sources/data.csv",
      condition_column: "arm",
      value_column: "score",
      group_a: "drug",
      group_b: "placebo",
      claim_assertion: "effect",
      n_permutations: 300,
      alpha: 0.05,
      seed: 99,
    });
    const unscaledRun = runBreakItScript(script, params, { "sources/data.csv": unscaledCsv });
    const scaledRun = runBreakItScript(script, params, { "sources/data.csv": scaledCsv });

    assert.equal(unscaledRun.result.verdict, "supports");
    assert.equal(scaledRun.result.verdict, "supports");
    assert.equal(scaledRun.result.metrics.extreme_count, unscaledRun.result.metrics.extreme_count);
    assert.equal(scaledRun.result.metrics.p_value, unscaledRun.result.metrics.p_value);
    assert.ok(Number(scaledRun.result.metrics.observed_diff) > 0, "tiny observed_diff must not be rounded to 0");
    assert.ok(
      Math.abs(Number(scaledRun.result.metrics.observed_diff) - Number(unscaledRun.result.metrics.observed_diff) * 1e-13) < 1e-24,
    );
  });

  test("Audit #17: negative-control returns inconclusive on zero active effect and computes exact ratio for tiny 1e-13 effects", () => {
    const script = createNegativeControlScript();

    // Zero active effect ([0, 0] vs [0, 0]): must NOT fabricate ratio=0 and verdict="supports"!
    const zeroActiveCsv = [
      "treatment,rate",
      "vehicle,0", "vehicle,0",
      "active,0", "active,0",
      "control,0", "control,0",
    ].join("\n");
    const zeroRun = runBreakItScript(
      script,
      buildNegativeControlParams({
        input_csv: "sources/zero.csv",
        condition_column: "treatment",
        value_column: "rate",
        baseline_label: "vehicle",
        active_label: "active",
        control_label: "control",
      }),
      { "sources/zero.csv": zeroActiveCsv },
    );
    assert.equal(zeroRun.result.verdict, "inconclusive");
    assert.equal(zeroRun.result.metrics.control_passed, false);
    assert.equal(zeroRun.result.metrics.active_effect_evaluable, false);
    assert.equal(zeroRun.result.metrics.control_to_active_ratio, undefined);

    // Equal tiny effects (1e-13 vs 1e-13): computes exact ratio=1.0 and returns "fragile" (or "contradicts" with refutes_claim_on_failure).
    const tinyCsv = [
      "treatment,rate",
      "vehicle,0", "vehicle,0",
      "active,1e-13", "active,1e-13",
      "control,1e-13", "control,1e-13",
    ].join("\n");
    const tinyRun = runBreakItScript(
      script,
      buildNegativeControlParams({
        input_csv: "sources/tiny.csv",
        condition_column: "treatment",
        value_column: "rate",
        baseline_label: "vehicle",
        active_label: "active",
        control_label: "control",
        max_control_ratio: 0.25,
      }),
      { "sources/tiny.csv": tinyCsv },
    );
    assert.equal(tinyRun.result.verdict, "fragile");
    assert.equal(tinyRun.result.metrics.control_passed, false);
    assert.equal(tinyRun.result.metrics.active_effect_evaluable, true);
    assert.ok(Math.abs(Number(tinyRun.result.metrics.control_to_active_ratio) - 1.0) < 1e-9);

    const tinyRefutesRun = runBreakItScript(
      script,
      buildNegativeControlParams({
        input_csv: "sources/tiny.csv",
        condition_column: "treatment",
        value_column: "rate",
        baseline_label: "vehicle",
        active_label: "active",
        control_label: "control",
        max_control_ratio: 0.25,
        refutes_claim_on_failure: true,
      }),
      { "sources/tiny.csv": tinyCsv },
    );
    assert.equal(tinyRefutesRun.result.verdict, "contradicts");
  });

  test("Audit #18: subgroup-reversal rejects min_opposing_fraction <= 0 and returns inconclusive with zero informative strata", () => {
    const script = createSubgroupReversalScript();

    // TS builder rejects <= 0 and > 1.
    assert.throws(() =>
      buildSubgroupReversalParams({
        input_csv: "sources/x.csv",
        condition_column: "arm",
        value_column: "outcome",
        stratum_column: "batch",
        group_a: "treated",
        group_b: "control",
        min_opposing_fraction: 0,
      }),
    );
    assert.throws(() =>
      buildSubgroupReversalParams({
        input_csv: "sources/x.csv",
        condition_column: "arm",
        value_column: "outcome",
        stratum_column: "batch",
        group_a: "treated",
        group_b: "control",
        min_opposing_fraction: -0.2,
      }),
    );

    // Pooled effect is positive (+3.3333) due to batch imbalance, while within-stratum effect is 0 in every stratum!
    const zeroInfoCsv = [
      "batch,arm,outcome",
      "B1,treated,10.0",
      "B1,control,10.0", "B1,control,10.0",
      "B2,treated,20.0", "B2,treated,20.0",
      "B2,control,20.0",
    ].join("\n");
    const zeroInfoRun = runBreakItScript(
      script,
      buildSubgroupReversalParams({
        input_csv: "sources/zero-info.csv",
        condition_column: "arm",
        value_column: "outcome",
        stratum_column: "batch",
        group_a: "treated",
        group_b: "control",
      }),
      { "sources/zero-info.csv": zeroInfoCsv },
    );
    assert.equal(zeroInfoRun.result.verdict, "inconclusive");
    assert.equal(zeroInfoRun.result.metrics.informative_strata, 0);
    assert.ok(Number(zeroInfoRun.result.metrics.pooled_diff) > 3.0);
    assert.equal(zeroInfoRun.result.metrics.reversal_detected, false);

    // Direct Python script execution with min_opposing_fraction=0 must fail loudly.
    const dir = mkdtempSync(path.join(os.tmpdir(), "deep-dive-v2-subrev-"));
    try {
      mkdirSync(path.join(dir, "sources"), { recursive: true });
      writeFileSync(path.join(dir, "sources/z.csv"), zeroInfoCsv, "utf8");
      const scriptPath = path.join(dir, "script.py");
      const paramsPath = path.join(dir, "params.json");
      writeFileSync(scriptPath, script, "utf8");
      writeFileSync(
        paramsPath,
        JSON.stringify({
          input_csv: "sources/z.csv",
          condition_column: "arm",
          value_column: "outcome",
          stratum_column: "batch",
          group_a: "treated",
          group_b: "control",
          min_opposing_fraction: 0,
        }),
        "utf8",
      );
      assert.throws(() => {
        execFileSync("python3", [scriptPath, "--params", paramsPath, "--out", path.join(dir, "out")], {
          cwd: dir,
          stdio: "pipe",
        });
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Cross-provider adversarial selection and prompts", () => {
  test("selectAdversarialProvider picks a different installed provider when available and falls back when only one exists", () => {
    const cross = selectAdversarialProvider(
      { actor: "agent", agentProgram: "claude-code", model: "claude-opus" },
      ["claude-code", "codex", "antigravity"],
    );
    assert.equal(cross.agentProgram, "codex");
    assert.equal(cross.isCrossProvider, true);
    assert.match(cross.note, /Cross-provider/i);

    const fallback = selectAdversarialProvider(
      { actor: "agent", agentProgram: "Claude-Code" },
      ["claude-code"],
    );
    assert.equal(fallback.agentProgram, "claude-code");
    assert.equal(fallback.isCrossProvider, false);
    assert.match(fallback.note, /fallback/i);

    const scientist = selectAdversarialProvider({ actor: "scientist" }, ["codex", "claude-code"]);
    assert.equal(scientist.agentProgram, "codex");
    assert.equal(scientist.isCrossProvider, true);

    assert.throws(() => selectAdversarialProvider({ actor: "scientist" }, []));
  });

  test("createIntakePrompt and createBreakItPrompt are minimal, structured, and free of layout rules", () => {
    const intake = createIntakePrompt(
      "Does compound KX-417 increase TR-9 growth rate?",
      "Focus on wild-type and heat-inactivated control.",
      ["growth-rates.csv", "heat-inactivated-control.csv"],
    );
    assert.match(intake, /KX-417/);
    assert.match(intake, /growth-rates\.csv/);
    assert.match(intake, /2 short plain-English takeaway sentences/);
    assert.doesNotMatch(intake, /<svg|<div|CSS|four-column/i);

    const sampleProject = createFixtureEvaluatedProject();
    const firstClaim = sampleProject.claims[0];
    assert.ok(firstClaim !== undefined);
    const breakPrompt = createBreakItPrompt(
      firstClaim,
      Object.values(sampleProject.project.checks),
      "Cross-provider adversarial review: assigned to codex.",
    );
    assert.match(breakPrompt, /falsify/i);
    assert.match(breakPrompt, /Cross-provider adversarial review/);
    assert.match(breakPrompt, /chk-primary/);
    assert.doesNotMatch(breakPrompt, /<svg|<div|CSS/i);
  });
});

function createFixtureEvaluatedProject(): EvaluatedProject {
  const emptyUnit: DataUnit = {
    unitKind: "global",
    unitColumn: "Sample_ID",
    unitIds: ["S1", "S2", "S3"],
    inputHashes: ["hash-a"],
    derivedFromHashes: [],
    cohortIds: ["cohort-1"],
    rowFingerprintCounts: {},
  };

  const chkPrimary: Check = {
    id: "chk-primary",
    kind: "data",
    title: "Primary growth curve <script>alert(1)</script>",
    role: "primary",
    verdict: "supports",
    summary: "Wild-type rose by +34.2% under KX-417 | n=12",
    dataUnit: emptyUnit,
    declaredInputs: ["growth-rates.csv"],
    scriptPath: "checks/chk-primary/script.py",
    paramsPath: "checks/chk-primary/params.json",
    outDir: "checks/chk-primary/out",
    result: {
      verdict: "supports",
      summary: "Wild-type rose by +34.2% under KX-417",
      metrics: { wt_rise_pct: 34.2, p_value: 0.002 },
      figurePath: "figure.svg",
    },
    lastRun: {
      command: "python3",
      args: ["script.py", "--params", "params.json", "--out", "out"],
      pythonVersion: "3.13.12",
      scriptHash: "sh1",
      paramsHash: "ph1",
      inputHashes: { "growth-rates.csv": "hash-a" },
      resultHash: "rh1",
      exitCode: 0,
      durationMs: 42,
      ranAt: "2026-12-15T20:00:00Z",
    },
    authoredBy: { actor: "agent", agentProgram: "claude-code", model: "claude-opus" },
    createdAt: "2026-12-15T19:00:00Z",
  };

  const chkBreak: Check = {
    id: "chk-break-1",
    kind: "data",
    title: "Cutoff sweep sensitivity",
    role: "break-it",
    verdict: "fragile",
    summary: "Only 1 of 5 ecoregions survives all depth cutoffs.",
    dataUnit: emptyUnit,
    declaredInputs: ["growth-rates.csv"],
    result: {
      verdict: "fragile",
      summary: "Only 1 of 5 ecoregions survives all depth cutoffs.",
      metrics: { surviving_all_count: 1, baseline_significant_count: 5 },
      figurePath: "figure.svg",
    },
    authoredBy: { actor: "agent", agentProgram: "codex" },
    createdAt: "2026-12-15T19:30:00Z",
  };

  const chkPassage: Check = {
    id: "chk-paper",
    kind: "passage",
    title: "Prior study quote",
    role: "context",
    verdict: "supports",
    summary: "Reports consistent rise in cohort-1.",
    dataUnit: { ...emptyUnit, unitIds: [], inputHashes: ["hash-pdf"] },
    declaredInputs: ["paper.pdf"],
    passage: {
      sourceFile: "paper.pdf",
      sourceHash: "hash-pdf",
      page: 4,
      figureOrTable: "Fig. 2B",
      quote: "Exposure led to <strong-effect> & sustained growth.",
    },
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-15T19:45:00Z",
  };

  const claimA: EvaluatedClaim = {
    claim: {
      id: "clm-1",
      text: "KX-417 increases growth by {{chk-primary:wt_rise_pct:.1f}}% <script>evil()</script>.",
      evidence: [
        { checkId: "chk-primary", role: "primary" },
        { checkId: "chk-break-1", role: "break-it" },
        { checkId: "chk-paper", role: "context" },
      ],
      competingGroupId: "mech-group",
      authoredBy: { actor: "agent", agentProgram: "claude-code" },
      createdAt: "2026-12-15T19:00:00Z",
      updatedAt: "2026-12-15T20:00:00Z",
    },
    renderedText: "KX-417 increases growth by 34.2% <script>evil()</script>.",
    bindings: [
      {
        raw: "{{chk-primary:wt_rise_pct:.1f}}",
        checkId: "chk-primary",
        key: "wt_rise_pct",
        formatted: "34.2",
        numericValue: 34.2,
      },
    ],
    brokenValueRefs: ["{{chk-missing:rate}}"],
    primaryStatus: "stale",
    predicates: { S: true, K: 1, D: false, F: true, T: true, R: false },
    controlPassed: true,
    hasUnknownIndependence: true,
    isCompeting: true,
    supportingCheckIds: ["chk-primary"],
    contradictingCheckIds: [],
    breakItSummaries: ["Only 1 of 5 ecoregions survives all depth cutoffs."],
    staleReasons: ["params.json hash changed on disk"],
    pairwiseRelations: [],
  };

  const claimB: EvaluatedClaim = {
    claim: {
      id: "clm-2",
      text: "Observed rise is an artifact of shallow-depth sampling.",
      evidence: [{ checkId: "chk-primary", role: "primary", direction: "opposite" }],
      competingGroupId: "mech-group",
      authoredBy: { actor: "scientist" },
      createdAt: "2026-12-15T19:10:00Z",
      updatedAt: "2026-12-15T20:00:00Z",
    },
    renderedText: "Observed rise is an artifact of shallow-depth sampling.",
    bindings: [],
    brokenValueRefs: [],
    primaryStatus: "contradicted",
    predicates: { S: false, K: 0, D: true, F: false, T: false, R: true },
    controlPassed: false,
    hasUnknownIndependence: false,
    isCompeting: true,
    supportingCheckIds: [],
    contradictingCheckIds: ["chk-primary"],
    breakItSummaries: [],
    staleReasons: [],
    pairwiseRelations: [],
  };

  return {
    project: {
      schemaVersion: V2_SCHEMA_VERSION,
      id: "proj-1",
      title: 'KX-417 Study <img src=x onerror="alert(1)">',
      question: "Does KX-417 robustly accelerate growth?",
      scopeNotes: "Includes TR-9 assays & <tag> safety check.",
      requireBreakItForReplication: true,
      claims: [claimA.claim, claimB.claim],
      checks: {
        "chk-primary": chkPrimary,
        "chk-break-1": chkBreak,
        "chk-paper": chkPassage,
      },
      trackedChanges: [
        {
          id: "chg-1",
          kind: "reword-claim",
          claimId: "clm-1",
          proposedText: "KX-417 increases growth in 1 of 5 tested subgroups (fragile elsewhere).",
          reason: "Cutoff sweep downgraded broad claim.",
          status: "pending",
          authoredBy: { actor: "agent", agentProgram: "codex" },
          createdAt: "2026-12-15T20:05:00Z",
        },
      ],
      createdAt: "2026-12-15T19:00:00Z",
      updatedAt: "2026-12-15T20:05:00Z",
    },
    claims: [claimA, claimB],
    checkFreshness: {
      "chk-primary": { checkId: "chk-primary", isStale: true, reasons: ["params.json hash changed"] },
      "chk-break-1": { checkId: "chk-break-1", isStale: false, reasons: [] },
      "chk-paper": { checkId: "chk-paper", isStale: false, reasons: [] },
    },
    pendingChanges: [
      {
        id: "chg-1",
        kind: "reword-claim",
        claimId: "clm-1",
        proposedText: "KX-417 increases growth in 1 of 5 tested subgroups (fragile elsewhere).",
        reason: "Cutoff sweep downgraded broad claim.",
        status: "pending",
        authoredBy: { actor: "agent", agentProgram: "codex" },
        createdAt: "2026-12-15T20:05:00Z",
      },
    ],
    evaluatedAt: "2026-12-15T20:10:00Z",
  };
}

describe("Living Results Draft renderer (Markdown & HTML)", () => {
  test("renderDraftMarkdown renders competing groups, status & orthogonal warnings, break-it lines, pending changes, and evidence table", () => {
    const evaluated = createFixtureEvaluatedProject();
    const md = renderDraftMarkdown(evaluated);

    assert.match(md, /## Question/);
    assert.match(md, /## Scope Notes/);
    assert.match(md, /### Competing Claims \(`mech-group`\)/);
    assert.match(md, /\[Needs rerun\] K=1 \[fragile\] \[independence unknown\] \[control passed\] \[competing\]/);
    assert.match(md, /\[Rejected\] K=0 \[control failed\] \[competing\]/);
    assert.match(md, /\*\*Broken live values:\*\* `chk-missing:rate`/);
    assert.equal(md.includes("{{"), false, "Markdown must never leak raw {{ placeholders");
    assert.equal(md.includes("Review state: Unreviewed"), false);
    assert.match(md, /params\.json hash changed on disk/);
    assert.match(md, /\*\*Break-It:\*\* Only 1 of 5 ecoregions survives all depth cutoffs\./);
    assert.match(md, /## Pending Tracked Changes/);
    assert.match(md, /chg-1/);
    assert.match(md, /## Evidence Checks/);
    assert.match(md, /Wild-type rose by \+34\.2% under KX-417 \\\| n=12/);
  });

  test("renderDraftHtml escapes all XSS payloads, wraps SVG figures safely, and renders competing groups, pending diff, drawers, and Figures Gallery tab", () => {
    const evaluated = createFixtureEvaluatedProject();
    const maliciousSvg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert("svg-xss")</script><rect width="10" height="10"/></svg>';

    const html = renderDraftHtml(evaluated, {
      embeddedFigures: {
        "chk-primary": maliciousSvg,
        "chk-break-1": "javascript:alert(1)",
      },
    });

    // Strict XSS check: no unescaped <script> tag or unescaped onerror attribute anywhere in HTML output!
    assert.equal(html.includes("<script>"), false, "HTML must never contain raw <script> tags");
    assert.equal(html.includes('onerror="alert(1)"'), false, "HTML must escape event handlers");
    assert.equal(html.includes("javascript:alert(1)"), false, "Unsafe figure URI must be rejected");
    assert.equal(html.includes("{{"), false, "HTML must never leak raw {{ placeholders");
    assert.equal(html.includes("Living Results Draft"), false, "HTML must not use obsolete Living Results Draft title");
    assert.match(html, /<title>Deep Dive — /);
    assert.ok(html.includes(escapeHtml("<script>evil()</script>")));
    assert.ok(html.includes(escapeHtml('KX-417 Study <img src=x onerror="alert(1)">')));

    // Safe base64 data URI inside <img> prevents SVG script execution
    assert.match(html, /<img src="data:image\/svg\+xml;base64,/);

    // Competing claims group, margin warnings, broken/stale alerts, drawers, pending diff, Figures Gallery tab
    assert.match(html, /data-competing-group="mech-group"/);
    assert.match(html, /class="competing-grid"/);
    assert.match(html, /pill-status-stale">Needs rerun/);
    assert.match(html, /pill-status-ruled-out">Rejected/);
    assert.match(html, /independence unknown/);
    assert.match(html, /control passed/);
    assert.match(html, /control failed/);
    assert.match(html, /Broken live values:/);
    assert.match(html, /Stale evidence:/);
    assert.match(html, /<details class="evidence-drawer">/);
    assert.match(html, /Pending Tracked Changes \(1\)/);
    assert.match(html, /class="diff-line diff-del"/);
    assert.match(html, /class="diff-line diff-add"/);
    assert.match(html, /id="tab-draft"/);
    assert.match(html, /id="tab-figures"/);
    assert.match(html, /Figures Gallery \(2\)/);
    assert.match(html, /id="panel-figures"/);
  });

  test("T5 Fable review regressions: real stop reasons, observed K>=2 sentence, contradicted beats needsData, and plain stale/run/step labels", () => {
    // 1. Real autopilot stop reason slugs + error redaction (never leak raw IDs)
    assert.equal(formatStopReasonPlain("run-budget-reached"), "Reached the maximum number of runs for this session.");
    assert.equal(formatStopReasonPlain("time-budget-reached"), "Reached the time limit for this session.");
    assert.equal(formatStopReasonPlain("provider-quota-exhausted"), "Stopped because the model usage limit was reached.");
    assert.equal(formatStopReasonPlain("stopped-by-user"), "Stopped at your request.");
    assert.equal(formatStopReasonPlain("teardown-failed"), "Stopped because a previous run could not be closed cleanly.");
    assert.equal(formatStopReasonPlain("completed"), "Completed all planned checks.");
    const redactedErr = formatStopReasonPlain("error: Claim claim-1 failed check chk-42");
    assert.ok(redactedErr !== undefined && !redactedErr.includes("claim-1") && !redactedErr.includes("chk-42"));

    // 2. Observed with K>=2 vs K=1
    const baseEval = createFixtureEvaluatedProject();
    const obsK1: EvaluatedClaim = {
      ...baseEval.claims[0]!,
      primaryStatus: "observed",
      predicates: { ...baseEval.claims[0]!.predicates, S: true, K: 1, D: false, F: false, T: false, R: false },
    };
    const obsK2: EvaluatedClaim = {
      ...obsK1,
      predicates: { ...obsK1.predicates, K: 2 },
    };
    assert.match(formatClaimWhySentence(obsK1), /Seen in one dataset/);
    assert.match(formatClaimWhySentence(obsK2), /independent datasets, but not yet stress-tested/);

    // 3. Contradicted beats needsData (and retired beats primaryStatus)
    const contradictedWithNeeds: EvaluatedClaim = {
      ...obsK1,
      primaryStatus: "contradicted",
      claim: { ...obsK1.claim, needsData: "24h time-course" },
    };
    assert.equal(formatClaimStatusLabel(contradictedWithNeeds), "Rejected");
    assert.equal(resolveClaimStatusTone(contradictedWithNeeds), "contradicted");
    assert.match(formatClaimWhySentence(contradictedWithNeeds), /Rejected by evidence/);

    const untestedWithNeeds: EvaluatedClaim = {
      ...obsK1,
      primaryStatus: "untested",
      claim: { ...obsK1.claim, needsData: "24h time-course" },
    };
    assert.equal(formatClaimStatusLabel(untestedWithNeeds), "Needs data");
    assert.equal(resolveClaimStatusTone(untestedWithNeeds), "needs-data");
    assert.match(formatClaimWhySentence(untestedWithNeeds), /needs: 24h time-course/);

    // 4. Stale reasons never leak raw check IDs, hash keys, or {{...}} syntax
    const plainStale = formatStaleReasonsPlain(
      [
        "chk-primary: Check script hash does not match lastRun.scriptHash",
        'Linked primary check "chk-99" does not exist',
        "Broken live value reference: {{chk-primary:wt_rise_pct}}",
      ],
      baseEval.project.checks,
    );
    assert.equal(plainStale.length, 3);
    for (const line of plainStale) {
      assert.equal(line.includes("chk-primary"), false);
      assert.equal(line.includes("chk-99"), false);
      assert.equal(line.includes("scriptHash"), false);
      assert.equal(line.includes("{{"), false);
    }

    // 5. Active run and autopilot step labels never leak raw claim/group IDs
    const runLabel = formatActiveRunLabelPlain(
      { kind: "rivals", claimId: baseEval.claims[0]!.claim.id },
      baseEval.claims,
    );
    assert.equal(runLabel.includes(baseEval.claims[0]!.claim.id), false);
    assert.match(runLabel, /^Exploring rivals for:/);

    const step1 = formatAutopilotStepPlain("Break-It on claim-1", baseEval.claims);
    assert.ok(step1 !== undefined && !step1.includes("claim-1"));
    const step2 = formatAutopilotStepPlain("Discriminating check for competing group mech-group", baseEval.claims);
    assert.ok(step2 !== undefined && !step2.includes("mech-group"));
  });

  test("F4 live-value scrubbing: formatClaimProsePlain, Markdown, HTML, and run labels emit zero raw {{ or obsolete titles", () => {
    const baseEval = createFixtureEvaluatedProject();
    const staleClaim: EvaluatedClaim = {
      ...baseEval.claims[0]!,
      claim: {
        ...baseEval.claims[0]!.claim,
        text: "Candidate hypothesis. Effect is {{chk-primary:wt_rise_pct:.1f}}% and missing is {{chk-missing:rate}}.",
        reviewState: "unreviewed",
      },
      renderedText:
        "Candidate hypothesis. Effect is [STALE: {{chk-primary:wt_rise_pct:.1f}}]% and missing is [MISSING: {{chk-missing:rate}}].",
      brokenValueRefs: ["{{chk-primary:wt_rise_pct:.1f}}", "{{chk-missing:rate}}"],
    };

    const plainWithFreshness = formatClaimProsePlain(
      staleClaim,
      baseEval.project.checks,
      baseEval.checkFreshness,
    );
    assert.equal(plainWithFreshness, "Effect is [needs rerun]% and missing is [value unavailable].");
    assert.equal(plainWithFreshness.includes("{{"), false);
    assert.equal(plainWithFreshness.includes("[MISSING:"), false);
    assert.equal(plainWithFreshness.includes("[STALE:"), false);

    // Without checks argument (fallback scrubbing path used by legacy 2-arg callers)
    const plainFallback = formatClaimProsePlain(staleClaim);
    assert.equal(plainFallback, "Effect is [needs rerun]% and missing is [value unavailable].");

    // Active run & autopilot step labels also scrub raw placeholders
    const runLbl = formatActiveRunLabelPlain(
      { kind: "break-it", claimId: staleClaim.claim.id },
      [staleClaim],
      baseEval.project.checks,
      baseEval.checkFreshness,
    );
    assert.equal(runLbl.includes("{{"), false);
    assert.equal(runLbl.includes("[MISSING:"), false);

    const stepLbl = formatAutopilotStepPlain(
      `Break-It on ${staleClaim.claim.id}`,
      [staleClaim],
      baseEval.project.checks,
      baseEval.checkFreshness,
    );
    assert.ok(stepLbl !== undefined && !stepLbl.includes("{{") && !stepLbl.includes("[STALE:"));

    // Legacy proposals with {{...}} placeholders in Markdown and HTML must have 0 raw {{
    const projectWithRawProposals: EvaluatedProject = {
      ...baseEval,
      project: {
        ...baseEval.project,
        claims: [staleClaim.claim, baseEval.claims[1]!.claim],
        checks: {
          ...baseEval.project.checks,
          "chk-primary": {
            ...baseEval.project.checks["chk-primary"]!,
            summary: "Summary with {{chk-primary:wt_rise_pct:.1f}}% and {{chk-missing:x}}",
          },
        },
      },
      claims: [staleClaim, baseEval.claims[1]!],
      pendingChanges: [
        {
          id: "chg-raw-add",
          kind: "add-claim",
          claimId: "clm-legacy-add",
          proposedText: "Candidate hypothesis: Legacy rise {{chk-primary:wt_rise_pct:.1f}}% vs {{chk-missing:y}}.",
          reason: "Legacy proposal referencing {{chk-missing:z}}.",
          status: "pending",
          authoredBy: { actor: "agent", agentProgram: "codex" },
          createdAt: "2026-12-15T20:06:00Z",
        },
      ],
    };

    const md = renderDraftMarkdown(projectWithRawProposals);
    const html = renderDraftHtml(projectWithRawProposals);

    assert.equal(md.includes("{{"), false, "DRAFT.md must never contain raw {{");
    assert.equal(md.includes("Review state: Unreviewed"), false, "DRAFT.md must omit Review state: Unreviewed");
    assert.equal(md.includes("[MISSING:"), false, "DRAFT.md must never contain [MISSING:");

    assert.equal(html.includes("{{"), false, "HTML export must never contain raw {{");
    assert.equal(html.includes("Living Results Draft"), false, "HTML export must not contain Living Results Draft");
    assert.equal(html.includes("[MISSING:"), false, "HTML export must never contain [MISSING:");
    assert.ok(html.includes("<title>Deep Dive — "));
  });

  test("R2-B3 regressions: needsDataClearedCheckIds, retiredKind, Python-style format specs, stale answer/overview, rejection attribution, and zero raw {{ in title/question/suggestedQuestions", () => {
    const baseEval = createFixtureEvaluatedProject();
    const freshCheck: Check = {
      ...baseEval.project.checks["chk-primary"]!,
      id: "chk-fresh",
      title: "Fresh assay {{chk-fresh:count:,.0f}}",
      summary: "Gain {{chk-fresh:delta:+.2f}} across {{chk-fresh:count:,.0f}} samples.",
      result: {
        verdict: "supports",
        summary: "Fresh check",
        metrics: {
          count: 12345.6,
          delta: 3.456,
          neg_delta: -2.5,
          ratio: 0.4255,
          label: "WT",
        },
        needsData: "Old cleared gap",
      },
    };
    const newGapCheck: Check = {
      ...baseEval.project.checks["chk-break-1"]!,
      id: "chk-new-gap",
      result: {
        verdict: "inconclusive",
        summary: "Still missing dose curve",
        metrics: { n: 4 },
        needsData: "Dose-response curve at 10 uM",
      },
    };
    const checks: Record<string, Check> = {
      ...baseEval.project.checks,
      "chk-fresh": freshCheck,
      "chk-new-gap": newGapCheck,
    };
    const freshness = {
      ...baseEval.checkFreshness,
      "chk-fresh": { checkId: "chk-fresh", isStale: false, reasons: [] },
      "chk-new-gap": { checkId: "chk-new-gap", isStale: false, reasons: [] },
    };

    // 1. Astra M17: getEffectiveNeedsData skips needsDataClearedCheckIds while surfacing new checks & direct needsData.
    const clearedClaim: EvaluatedClaim = {
      ...baseEval.claims[0]!,
      primaryStatus: "untested",
      claim: {
        ...baseEval.claims[0]!.claim,
        needsData: undefined,
        needsDataClearedCheckIds: ["chk-fresh"],
        evidence: [{ checkId: "chk-fresh", role: "primary" }],
      },
    };
    assert.equal(getEffectiveNeedsData(clearedClaim, checks), undefined);

    const clearedWithNewCheckClaim: EvaluatedClaim = {
      ...clearedClaim,
      claim: {
        ...clearedClaim.claim,
        evidence: [
          { checkId: "chk-fresh", role: "primary" },
          { checkId: "chk-new-gap", role: "replication" },
        ],
      },
    };
    assert.equal(getEffectiveNeedsData(clearedWithNewCheckClaim, checks), "Dose-response curve at 10 uM");

    const directNeedsClaim: EvaluatedClaim = {
      ...clearedClaim,
      claim: { ...clearedClaim.claim, needsData: "Direct scientist gap" },
    };
    assert.equal(getEffectiveNeedsData(directNeedsClaim, checks), "Direct scientist gap");

    // 2. Synced Python-style format specifiers in resolveTextWithLiveValues + stale checkFreshness handling.
    assert.equal(
      resolveTextWithLiveValues(
        "n={{chk-fresh:count:,.0f}}, d={{chk-fresh:delta:+.2f}}, neg={{chk-fresh:neg_delta:+,.1f}}, pct={{chk-fresh:ratio:.1%}}, int={{chk-fresh:count:,d}}, g={{chk-fresh:count:.3g}}, s={{chk-fresh:label:s}}",
        checks,
        freshness,
      ),
      "n=12,346, d=+3.46, neg=-2.5, pct=42.6%, int=12,346, g=1.23e+4, s=WT",
    );
    // Stale check passed via checkFreshness renders [needs rerun], NOT stale 34.2.
    const staleAnswerResolved = resolveTextWithLiveValues(
      "Rise was {{chk-primary:wt_rise_pct:.1f}}% across {{chk-fresh:count:,.0f}} samples.",
      checks,
      freshness,
    );
    assert.equal(staleAnswerResolved, "Rise was [needs rerun]% across 12,346 samples.");
    assert.equal(staleAnswerResolved.includes("34.2"), false);

    // 3. Astra M15: Explicit retiredKind classifies dismissed custom reason cleanly (NEVER "Ruled out").
    const dismissedCustom: EvaluatedClaim = {
      ...baseEval.claims[0]!,
      primaryStatus: "observed",
      predicates: { S: true, K: 1, D: false, F: false, T: false, R: false },
      claim: {
        ...baseEval.claims[0]!.claim,
        id: "clm-dismissed",
        text: "Exploratory mouse-only correlation.",
        evidence: [],
        retiredAt: "2026-12-19T00:00:00Z",
        retiredKind: "dismissed",
        retiredReason: "Outside the scope",
      },
    };
    assert.equal(classifyRetiredKind(dismissedCustom.claim, dismissedCustom.predicates), "dismissed");
    assert.equal(formatPlainOutcomeLabel(dismissedCustom, checks, freshness), "Dismissed");
    assert.equal(resolvePlainOutcomeTone(dismissedCustom, checks, freshness), "retired");
    assert.equal(formatClaimWhySentence(dismissedCustom, checks, freshness), "Dismissed: Outside the scope.");

    const sourceRemovedExplicit: EvaluatedClaim = {
      ...dismissedCustom,
      claim: {
        ...dismissedCustom.claim,
        id: "clm-src-removed",
        retiredKind: "source-removed",
        retiredReason: "assay.csv deleted",
      },
    };
    assert.equal(classifyRetiredKind(sourceRemovedExplicit.claim, sourceRemovedExplicit.predicates), "source-removed");
    assert.equal(formatPlainOutcomeLabel(sourceRemovedExplicit, checks, freshness), "Source removed");
    assert.equal(formatClaimWhySentence(sourceRemovedExplicit, checks, freshness), "Source removed: assay.csv deleted.");

    const ruledOutRetired: EvaluatedClaim = {
      ...baseEval.claims[1]!,
      claim: {
        ...baseEval.claims[1]!.claim,
        id: "clm-ruled-out",
        retiredAt: "2026-12-19T00:00:00Z",
        retiredKind: "contradicted",
        retiredReason: "Negative control failed",
      },
    };

    // 4. Astra M20 + Fable Minor 2: Title, question, overview, suggestedQuestions, answer (stale), sections & rejection attribution.
    const fullProject: EvaluatedProject = {
      ...baseEval,
      checkFreshness: freshness,
      project: {
        ...baseEval.project,
        title: "Study {{chk-fresh:count:,.0f}} and {{chk-missing:x}}",
        question: "Does shift {{chk-fresh:delta:+.2f}} replicate across {{chk-primary:wt_rise_pct:.1f}}%?",
        overviewSummary: "Overview covers {{chk-fresh:count:,.0f}} samples and stale {{chk-primary:wt_rise_pct:.1f}}%.",
        suggestedQuestions: [
          "Does {{chk-fresh:delta:+.2f}} hold after filtering?",
          "Why is {{chk-missing:y}} unavailable?",
        ],
        answerSummary: "Stale check reads {{chk-primary:wt_rise_pct:.1f}}% while fresh delta is {{chk-fresh:delta:+.2f}}.",
        checks,
        claims: [dismissedCustom.claim, ruledOutRetired.claim],
        trackedChanges: [
          {
            id: "chg-auto-rej",
            kind: "reword-claim",
            claimId: "clm-1",
            proposedText: "Auto-rejected proposal.",
            reason: "Auto policy test",
            status: "rejected",
            resolvedBy: "full-auto",
            resolutionNote: "Duplicate of existing finding.",
            authoredBy: { actor: "agent", agentProgram: "codex" },
            createdAt: "2026-12-19T00:00:00Z",
            resolvedAt: "2026-12-19T00:01:00Z",
          },
          {
            id: "chg-auto-rej-nonote",
            kind: "retire-claim",
            claimId: "clm-1",
            reason: "Auto retire test",
            status: "rejected",
            resolvedBy: "full-auto",
            authoredBy: { actor: "agent", agentProgram: "codex" },
            createdAt: "2026-12-19T00:00:00Z",
            resolvedAt: "2026-12-19T00:01:00Z",
          },
          {
            id: "chg-sci-rej",
            kind: "reword-claim",
            claimId: "clm-1",
            proposedText: "Scientist-rejected proposal.",
            reason: "Scientist test",
            status: "rejected",
            resolvedBy: "scientist",
            resolutionNote: "Keep original wording.",
            authoredBy: { actor: "agent", agentProgram: "codex" },
            createdAt: "2026-12-19T00:00:00Z",
            resolvedAt: "2026-12-19T00:02:00Z",
          },
        ],
      },
      claims: [dismissedCustom, ruledOutRetired],
      pendingChanges: [],
    };

    const md = renderDraftMarkdown(fullProject);
    const html = renderDraftHtml(fullProject);

    // Zero raw {{ in both Markdown and HTML
    assert.equal(md.includes("{{"), false, "Markdown must emit 0 raw {{");
    assert.equal(html.includes("{{"), false, "HTML must emit 0 raw {{");

    // Resolved title, question, overview, suggestedQuestions, and stale answer
    assert.match(md, /^# Study 12,346 and \[value unavailable\]/m);
    assert.match(md, /Does shift \+3\.46 replicate across \[needs rerun\]%\?/);
    assert.match(md, /Overview covers 12,346 samples and stale \[needs rerun\]%\./);
    assert.match(md, /Does \+3\.46 hold after filtering\?/);
    assert.match(md, /Stale check reads \[needs rerun\] while fresh delta is \+3\.46\./);
    assert.equal(md.includes("Stale check reads 34.2%"), false);

    assert.match(html, /<title>Deep Dive — Study 12,346 and \[value unavailable\]<\/title>/);
    assert.match(html, /<h1>Study 12,346 and \[value unavailable\]<\/h1>/);
    assert.match(html, /Stale check reads \[needs rerun\] while fresh delta is \+3\.46\./);
    assert.match(html, /Does \+3\.46 hold after filtering\?/);
    assert.equal(html.includes("Stale check reads 34.2%"), false);

    // Separate sections & labels for Dismissed vs Rejected
    assert.match(md, /## Rejected/);
    assert.match(md, /## Dismissed & Removed/);
    assert.match(md, /### clm-dismissed — \[Dismissed\]/);
    assert.match(md, /Dismissed: Outside the scope\./);
    assert.equal(md.includes("Rejected: Outside the scope"), false);
    assert.equal(md.includes("Ruled out: Outside the scope"), false);

    assert.match(html, /<summary>Rejected \(1\)<\/summary>/);
    assert.match(html, /<summary>Dismissed &amp; removed \(1\)<\/summary>/);
    assert.match(html, /pill-status-retired">Dismissed<\/span>/);
    assert.match(html, /Dismissed: Outside the scope\./);
    assert.equal(html.includes("Rejected: Outside the scope"), false);
    assert.equal(html.includes("Ruled out: Outside the scope"), false);

    // Fable Minor 2: Accurate rejection attribution in Markdown & HTML
    assert.match(md, /Automatic policy note: Duplicate of existing finding\./);
    assert.match(md, /Rejected automatically \(do not re-propose without new evidence\)\./);
    assert.match(md, /Scientist rejection note: Keep original wording\./);
    assert.equal(md.includes("Scientist rejection note: Duplicate of existing finding."), false);

    assert.match(html, /<strong>Automatic policy note:<\/strong> Duplicate of existing finding\./);
    assert.match(html, /pill-tone-danger">Rejected automatically<\/span>/);
    assert.match(html, /<strong>Scientist rejection note:<\/strong> Keep original wording\./);
    assert.match(html, /pill-tone-danger">Rejected by scientist<\/span>/);
    assert.equal(html.includes("<strong>Scientist rejection note:</strong> Duplicate of existing finding."), false);
  });

  test("R3-A Astra M17: clearing needsData hides old check gap, and rerunning the same check ID with a new gap or resultHash immediately surfaces it", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "deep-dive-r3a-m17-"));
    try {
      let project = await createProjectFolder(dir, {
        id: "proj-r3a-m17",
        title: "R3-A M17 NeedsData Snapshot Test",
        question: "Does rerunning a check surface new needsData?",
      });
      const baseUnit: DataUnit = {
        unitIds: ["S1", "S2"],
        inputHashes: ["h1"],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: {},
      };
      const chkGap: Check = {
        id: "chk-gap-1",
        kind: "data",
        title: "Gap check",
        role: "primary",
        verdict: "inconclusive",
        summary: "Missing fasting insulin cohort.",
        dataUnit: baseUnit,
        declaredInputs: ["assay.csv"],
        result: {
          verdict: "inconclusive",
          summary: "Missing fasting insulin cohort.",
          metrics: { n: 2 },
          needsData: "Need fasting insulin measurements.",
        },
        lastRun: {
          command: "python3",
          args: ["script.py"],
          pythonVersion: "3.13.12",
          scriptHash: "sh-1",
          paramsHash: "ph-1",
          inputHashes: { "assay.csv": "h1" },
          resultHash: "rh-run-1",
          exitCode: 0,
          durationMs: 10,
          ranAt: "2026-12-19T00:00:00Z",
        },
        authoredBy: { actor: "agent", agentProgram: "codex" },
        createdAt: "2026-12-19T00:00:00Z",
      };
      project = {
        ...project,
        checks: { [chkGap.id]: chkGap },
        claims: [
          {
            id: "clm-gap",
            text: "Insulin mediates the shift.",
            evidence: [{ checkId: "chk-gap-1", role: "primary" }],
            needsData: "Need fasting insulin measurements.",
            authoredBy: { actor: "scientist" },
            createdAt: "2026-12-19T00:00:00Z",
            updatedAt: "2026-12-19T00:00:00Z",
          },
        ],
      };

      // 1. Before clearing, getEffectiveNeedsData reports the gap.
      const beforeEval = evaluateProject(project);
      assert.equal(getEffectiveNeedsData(beforeEval.claims[0]!, project.checks), "Need fasting insulin measurements.");

      // 2. Propose and accept reword-claim clearing needsData ("").
      project = proposeChange(
        project,
        {
          id: "chg-clear-gap",
          kind: "reword-claim",
          claimId: "clm-gap",
          proposedText: "Insulin shift observed without insulin cohort.",
          proposedNeedsData: "",
          reason: "Clear resolved gap",
        },
        "scientist",
        "2026-12-19T00:01:00Z",
      );
      project = acceptChange(project, "chg-clear-gap", "scientist", "2026-12-19T00:01:01Z");

      // Persist & reload to verify store.ts validation + schema v1 round-trip.
      await writeProject(dir, project);
      const reloaded = await readProject(dir);
      assert.deepEqual(reloaded.claims[0]?.needsDataClearedSnapshots, {
        "chk-gap-1": "rh-run-1|Need fasting insulin measurements.",
      });
      assert.deepEqual(reloaded.claims[0]?.needsDataClearedCheckIds, ["chk-gap-1"]);

      // Old check gap is hidden!
      const clearedEval = evaluateProject(reloaded);
      assert.equal(getEffectiveNeedsData(clearedEval.claims[0]!, reloaded.checks), undefined);

      // 3. Rerun SAME check ID with a NEW needsData message -> surfaces immediately!
      const rerunNewMsgProject = {
        ...reloaded,
        checks: {
          ...reloaded.checks,
          "chk-gap-1": {
            ...chkGap,
            result: {
              ...chkGap.result!,
              needsData: "Need longitudinal RNA-seq timepoints.",
            },
            lastRun: {
              ...chkGap.lastRun!,
              resultHash: "rh-run-2",
            },
          },
        },
      };
      const rerunNewMsgEval = evaluateProject(rerunNewMsgProject);
      assert.equal(
        getEffectiveNeedsData(rerunNewMsgEval.claims[0]!, rerunNewMsgProject.checks),
        "Need longitudinal RNA-seq timepoints.",
      );

      // 4. Rerun SAME check ID with a new resultHash even if needsData text is identical -> surfaces immediately!
      const rerunNewHashProject = {
        ...reloaded,
        checks: {
          ...reloaded.checks,
          "chk-gap-1": {
            ...chkGap,
            lastRun: {
              ...chkGap.lastRun!,
              resultHash: "rh-run-3",
            },
          },
        },
      };
      const rerunNewHashEval = evaluateProject(rerunNewHashProject);
      assert.equal(
        getEffectiveNeedsData(rerunNewHashEval.claims[0]!, rerunNewHashProject.checks),
        "Need fasting insulin measurements.",
      );

      // 5. Backward compat: legacy claim with only needsDataClearedCheckIds (no needsDataClearedSnapshots) still hides old gap.
      const { needsDataClearedSnapshots: _legacyStrip, ...legacyClaim } = reloaded.claims[0]!;
      const legacyProject = { ...reloaded, claims: [legacyClaim] };
      const legacyEval = evaluateProject(legacyProject);
      assert.equal(getEffectiveNeedsData(legacyEval.claims[0]!, legacyProject.checks), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
