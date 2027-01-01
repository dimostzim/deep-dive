import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createWriteStream, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { createGzip, gzipSync } from "node:zlib";
import {
  buildCutoffSweepParams,
  buildDuplicateRowsParams,
  buildLabelPermutationParams,
  buildLeaveOneGroupOutParams,
  buildNegativeControlParams,
  buildSubgroupReversalParams,
  createCutoffSweepScript,
  createDuplicateRowsScript,
  createLabelPermutationScript,
  createLeaveOneGroupOutScript,
  createNegativeControlScript,
  createSubgroupReversalScript,
} from "../../src/v2/break-it.ts";
import { planDeterministicBreakIts } from "../../src/v2/break-it-plan.ts";
import { countCsvDataRowsStreaming, profileCsvFile, profileCsvFileStreaming, profileCsvText } from "../../src/v2/csv-profile.ts";
import { extractCsvDataUnit } from "../../src/v2/store.ts";
import { classifyInputFileFromPath, classifyInputFileKind, detectTabularLayout } from "../../src/v2/tabular-format.ts";

function runPythonScript(
  scriptSource: string,
  params: Record<string, unknown>,
  files: Record<string, string>,
): { exitCode: number; result: Record<string, unknown>; stderr: string; figureSvg?: string } {
  const workDir = mkdtempSync(path.join(tmpdir(), "deep-dive-v2-breakit-unit-"));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const absPath = path.join(workDir, relPath);
      mkdirSync(path.dirname(absPath), { recursive: true });
      writeFileSync(absPath, content, "utf8");
    }
    const scriptPath = path.join(workDir, "script.py");
    const paramsPath = path.join(workDir, "params.json");
    const outDir = path.join(workDir, "out");
    writeFileSync(scriptPath, scriptSource, "utf8");
    writeFileSync(paramsPath, `${JSON.stringify(params, null, 2)}\n`, "utf8");

    const proc = spawnSync("python3", [scriptPath, "--params", paramsPath, "--out", outDir], {
      cwd: workDir,
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.equal(proc.error, undefined, `python3 spawn failed: ${String(proc.error)}`);
    const result =
      proc.status === 0
        ? (JSON.parse(readFileSync(path.join(outDir, "result.json"), "utf8")) as Record<string, unknown>)
        : {};
    const figPath = path.join(outDir, "figure.svg");
    const figureSvg = proc.status === 0 && existsSync(figPath) ? readFileSync(figPath, "utf8") : undefined;
    return {
      exitCode: proc.status ?? -1,
      result,
      stderr: proc.stderr ?? "",
      ...(figureSvg !== undefined ? { figureSvg } : {}),
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

describe("Track A Break-It regressions", () => {
  test("duplicate-rows does NOT trigger false Fragile on 100 distinct rows with binary 0/1 outcome", () => {
    const script = createDuplicateRowsScript();
    const rows = ["patient_id,arm,age,bmi,survived"];
    for (let i = 1; i <= 100; i += 1) {
      const arm = i % 2 === 0 ? "drug" : "placebo";
      const survived = i % 3 === 0 ? 1 : 0;
      rows.push(`P${i},${arm},${(30 + i * 0.37).toFixed(2)},${(20 + i * 0.13).toFixed(2)},${survived}`);
    }
    const binaryCsv = `${rows.join("\n")}\n`;

    // Passing only the single binary outcome column must return "inconclusive", NOT "fragile".
    const singleColRun = runPythonScript(
      script,
      buildDuplicateRowsParams({
        input_csv: "sources/cohort.csv",
        id_column: "patient_id",
        value_columns: ["survived"],
      }) as unknown as Record<string, unknown>,
      { "sources/cohort.csv": binaryCsv },
    );
    assert.equal(singleColRun.exitCode, 0, singleColRun.stderr);
    assert.equal(singleColRun.result.verdict, "inconclusive");
    const details = singleColRun.result.details as Record<string, unknown>;
    assert.equal(details.is_low_cardinality_outcome, true);
    assert.equal(details.full_row_duplicate_rows, 0);

    // Even when only discrete columns exist (no continuous features), unique IDs -> "inconclusive", NOT "fragile".
    const minimalBinaryRows = ["patient_id,arm,survived"];
    for (let i = 1; i <= 100; i += 1) {
      minimalBinaryRows.push(`P${i},${i % 2 === 0 ? "drug" : "placebo"},${i % 2}`);
    }
    const minimalRun = runPythonScript(
      script,
      buildDuplicateRowsParams({
        input_csv: "sources/min.csv",
        id_column: "patient_id",
        value_columns: ["survived"],
      }) as unknown as Record<string, unknown>,
      { "sources/min.csv": `${minimalBinaryRows.join("\n")}\n` },
    );
    assert.equal(minimalRun.exitCode, 0, minimalRun.stderr);
    assert.equal(minimalRun.result.verdict, "inconclusive");

    // Boolean True/False outcomes with unique IDs also return "inconclusive", NOT "fragile".
    const boolCsv = [
      "patient_id,responded",
      "P1,True",
      "P2,False",
      "P3,True",
      "P4,False",
      "P5,True",
      "P6,False",
    ].join("\n");
    const boolRun = runPythonScript(
      script,
      buildDuplicateRowsParams({
        input_csv: "sources/bool.csv",
        id_column: "patient_id",
        value_columns: ["responded"],
      }) as unknown as Record<string, unknown>,
      { "sources/bool.csv": boolCsv },
    );
    assert.equal(boolRun.exitCode, 0, boolRun.stderr);
    assert.equal(boolRun.result.verdict, "inconclusive");

    // Duplicate unit IDs on a binary outcome table STILL trigger "fragile".
    const dupIdRows = [...rows, rows[1]!];
    const dupIdRun = runPythonScript(
      script,
      buildDuplicateRowsParams({
        input_csv: "sources/dup-id.csv",
        id_column: "patient_id",
        value_columns: ["survived"],
      }) as unknown as Record<string, unknown>,
      { "sources/dup-id.csv": `${dupIdRows.join("\n")}\n` },
    );
    assert.equal(dupIdRun.exitCode, 0, dupIdRun.stderr);
    assert.equal(dupIdRun.result.verdict, "fragile");

    // Full-row measurement copies across non-ID feature columns STILL trigger "fragile" even with distinct IDs.
    const copiedFeatureRows = [
      ...rows,
      "P101,placebo,30.37,20.13,0",
      "P102,drug,30.74,20.26,0",
    ];
    const copiedRun = runPythonScript(
      script,
      buildDuplicateRowsParams({
        input_csv: "sources/copied.csv",
        id_column: "patient_id",
        value_columns: ["survived"],
      }) as unknown as Record<string, unknown>,
      { "sources/copied.csv": `${copiedFeatureRows.join("\n")}\n` },
    );
    assert.equal(copiedRun.exitCode, 0, copiedRun.stderr);
    assert.equal(copiedRun.result.verdict, "fragile");

    // Planner expands value_columns to include non-ID feature columns for low-cardinality outcomes.
    const profile = profileCsvText("cohort.csv", binaryCsv);
    const plan = planDeterministicBreakIts(
      {
        input_csv: "cohort.csv",
        value_column: "survived",
        comparison: { kind: "two-group", condition_column: "arm", group_a: "drug", group_b: "placebo" },
        unit_column: "patient_id",
      },
      profile,
    );
    // Planner selects bounded continuous numeric feature columns (never swallowing categorical condition column).
    const dupPlan = plan.find((p) => p.kind === "duplicate-rows")!;
    assert.deepEqual(dupPlan.params.value_columns, ["survived", "age", "bmi"]);

    // Running duplicate-rows with planner-expanded continuous columns supports clean data & still catches copies.
    const expandedCleanRun = runPythonScript(
      script,
      buildDuplicateRowsParams({
        input_csv: "sources/cohort.csv",
        id_column: "patient_id",
        value_columns: dupPlan.params.value_columns as string[],
      }) as unknown as Record<string, unknown>,
      { "sources/cohort.csv": binaryCsv },
    );
    assert.equal(expandedCleanRun.exitCode, 0, expandedCleanRun.stderr);
    assert.equal(expandedCleanRun.result.verdict, "supports");
    assert.equal((expandedCleanRun.result.details as Record<string, unknown>).is_low_cardinality_outcome, true);

    const expandedCopiedRun = runPythonScript(
      script,
      buildDuplicateRowsParams({
        input_csv: "sources/copied.csv",
        id_column: "patient_id",
        value_columns: dupPlan.params.value_columns as string[],
      }) as unknown as Record<string, unknown>,
      { "sources/copied.csv": `${copiedFeatureRows.join("\n")}\n` },
    );
    assert.equal(expandedCopiedRun.exitCode, 0, expandedCopiedRun.stderr);
    assert.equal(expandedCopiedRun.result.verdict, "fragile");
  });

  test("duplicate-rows recognizes small-n (n=6) binary numeric outcomes (0/1, -1/1) even with categorical columns", () => {
    const script = createDuplicateRowsScript();
    const smallBinaryCsv = [
      "patient_id,arm,survived",
      "P1,drug,1",
      "P2,placebo,0",
      "P3,drug,1",
      "P4,placebo,0",
      "P5,drug,1",
      "P6,placebo,0",
    ].join("\n");

    // Single binary numeric column at n = 6 -> "inconclusive", NOT false "fragile"!
    const singleRun = runPythonScript(
      script,
      buildDuplicateRowsParams({
        input_csv: "sources/small.csv",
        id_column: "patient_id",
        value_columns: ["survived"],
      }) as unknown as Record<string, unknown>,
      { "sources/small.csv": `${smallBinaryCsv}\n` },
    );
    assert.equal(singleRun.exitCode, 0, singleRun.stderr);
    assert.equal(singleRun.result.verdict, "inconclusive");
    assert.equal((singleRun.result.details as Record<string, unknown>).is_low_cardinality_outcome, true);

    // Planner recognizes binary outcome at n = 6 (< 10) and does not swallow categorical "arm".
    const smallProfile = profileCsvText("small.csv", `${smallBinaryCsv}\n`);
    const smallPlan = planDeterministicBreakIts(
      {
        input_csv: "small.csv",
        value_column: "survived",
        comparison: { kind: "two-group", condition_column: "arm", group_a: "drug", group_b: "placebo" },
        unit_column: "patient_id",
      },
      smallProfile,
    );
    const dupPlan = smallPlan.find((p) => p.kind === "duplicate-rows")!;
    assert.deepEqual(dupPlan.params.value_columns, ["survived"]);

    // Running with categorical "arm" explicitly included also preserves binary outcome classification -> NOT "fragile"!
    const expandedRun = runPythonScript(
      script,
      buildDuplicateRowsParams({
        input_csv: "sources/small.csv",
        id_column: "patient_id",
        value_columns: ["survived", "arm"],
      }) as unknown as Record<string, unknown>,
      { "sources/small.csv": `${smallBinaryCsv}\n` },
    );
    assert.equal(expandedRun.exitCode, 0, expandedRun.stderr);
    assert.equal(expandedRun.result.verdict, "inconclusive");
    assert.equal((expandedRun.result.details as Record<string, unknown>).is_low_cardinality_outcome, true);

    // {-1, 1} numeric binary outcome at n = 6 also avoids false "fragile".
    const signedBinaryCsv = [
      "sample_id,sign_out",
      "S1,-1",
      "S2,1",
      "S3,-1",
      "S4,1",
      "S5,-1",
      "S6,1",
    ].join("\n");
    const signedRun = runPythonScript(
      script,
      buildDuplicateRowsParams({
        input_csv: "sources/signed.csv",
        id_column: "sample_id",
        value_columns: ["sign_out"],
      }) as unknown as Record<string, unknown>,
      { "sources/signed.csv": `${signedBinaryCsv}\n` },
    );
    assert.equal(signedRun.exitCode, 0, signedRun.stderr);
    assert.equal(signedRun.result.verdict, "inconclusive");
    assert.equal((signedRun.result.details as Record<string, unknown>).is_low_cardinality_outcome, true);

    // Mixed numeric formatting (0, 1, 0.0, 1.0, -0.0, 1.0) at n = 6 canonicalizes to 2 binary values
    // in BOTH break-it-plan.ts AND duplicate-rows (must NOT trigger false "fragile").
    const mixedFormatBinaryCsv = [
      "patient_id,arm,survived",
      "P1,placebo,0",
      "P2,drug,1",
      "P3,placebo,0.0",
      "P4,drug,1.0",
      "P5,placebo,-0.0",
      "P6,drug,1",
    ].join("\n");
    const mixedProfile = profileCsvText("mixed-binary.csv", `${mixedFormatBinaryCsv}\n`);
    const mixedPlan = planDeterministicBreakIts(
      {
        input_csv: "mixed-binary.csv",
        value_column: "survived",
        comparison: { kind: "two-group", condition_column: "arm", group_a: "drug", group_b: "placebo" },
        unit_column: "patient_id",
      },
      mixedProfile,
    );
    const mixedDupPlan = mixedPlan.find((p) => p.kind === "duplicate-rows")!;
    assert.deepEqual(mixedDupPlan.params.value_columns, ["survived"]);

    const mixedSingleRun = runPythonScript(
      script,
      buildDuplicateRowsParams({
        input_csv: "sources/mixed-binary.csv",
        id_column: "patient_id",
        value_columns: ["survived"],
      }) as unknown as Record<string, unknown>,
      { "sources/mixed-binary.csv": `${mixedFormatBinaryCsv}\n` },
    );
    assert.equal(mixedSingleRun.exitCode, 0, mixedSingleRun.stderr);
    assert.equal(mixedSingleRun.result.verdict, "inconclusive");
    assert.equal((mixedSingleRun.result.details as Record<string, unknown>).is_low_cardinality_outcome, true);

    const mixedExpandedRun = runPythonScript(
      script,
      buildDuplicateRowsParams({
        input_csv: "sources/mixed-binary.csv",
        id_column: "patient_id",
        value_columns: mixedDupPlan.params.value_columns as string[],
      }) as unknown as Record<string, unknown>,
      { "sources/mixed-binary.csv": `${mixedFormatBinaryCsv}\n` },
    );
    assert.equal(mixedExpandedRun.exitCode, 0, mixedExpandedRun.stderr);
    assert.equal(mixedExpandedRun.result.verdict, "inconclusive");
    assert.equal((mixedExpandedRun.result.details as Record<string, unknown>).is_low_cardinality_outcome, true);
  });

  test("label-permutation enforces block_column with unit_column when nested and returns inconclusive when units span blocks", () => {
    const script = createLabelPermutationScript();

    // 1. Nested design: 2 blocks, each with 6 mice (3 drug, 3 placebo), 3 repeated rows per mouse.
    // Within each block, drug > placebo by +10, while Block B has a +100 baseline shift.
    const nestedRows = ["block,mouse_id,arm,score"];
    for (let b = 1; b <= 2; b += 1) {
      const blockOffset = b === 1 ? 0 : 100;
      for (let m = 1; m <= 6; m += 1) {
        const arm = m <= 3 ? "drug" : "placebo";
        const armOffset = arm === "drug" ? 10 : 0;
        const mouseId = `B${b}_M${m}`;
        for (let rep = 0; rep < 3; rep += 1) {
          nestedRows.push(`B${b},${mouseId},${arm},${(blockOffset + armOffset + m * 0.1 + rep * 0.01).toFixed(3)}`);
        }
      }
    }
    const nestedCsv = `${nestedRows.join("\n")}\n`;

    const nestedRun = runPythonScript(
      script,
      buildLabelPermutationParams({
        input_csv: "sources/nested.csv",
        condition_column: "arm",
        value_column: "score",
        group_a: "drug",
        group_b: "placebo",
        block_column: "block",
        unit_column: "mouse_id",
        claim_assertion: "effect",
        n_permutations: 300,
        seed: 19,
      }) as unknown as Record<string, unknown>,
      { "sources/nested.csv": nestedCsv },
    );
    assert.equal(nestedRun.exitCode, 0, nestedRun.stderr);
    assert.equal(nestedRun.result.verdict, "supports");
    const nestedDetails = nestedRun.result.details as Record<string, unknown>;
    assert.equal(nestedDetails.permuted_by_unit, true);
    assert.equal(nestedDetails.stratified_by_block, true);
    assert.equal(nestedDetails.unit_permutation_mode, "cluster");
    assert.equal(nestedDetails.n_units, 12);

    // 2. Incompatible design: mouse M1 spans BOTH B1 and B2 -> MUST return "inconclusive" (never silently shuffle across blocks!).
    const crossBlockRows = [
      "block,mouse_id,arm,score",
      "B1,M1,drug,20.0",
      "B2,M1,drug,21.0",
      "B1,M2,drug,20.5",
      "B1,M2,drug,20.7",
      "B1,M3,placebo,10.0",
      "B1,M3,placebo,10.2",
      "B2,M4,placebo,11.0",
      "B2,M4,placebo,11.2",
    ];
    const crossRun = runPythonScript(
      script,
      buildLabelPermutationParams({
        input_csv: "sources/cross.csv",
        condition_column: "arm",
        value_column: "score",
        group_a: "drug",
        group_b: "placebo",
        block_column: "block",
        unit_column: "mouse_id",
        n_permutations: 200,
        seed: 19,
      }) as unknown as Record<string, unknown>,
      { "sources/cross.csv": `${crossBlockRows.join("\n")}\n` },
    );
    assert.equal(crossRun.exitCode, 0, crossRun.stderr);
    assert.equal(crossRun.result.verdict, "inconclusive");
    assert.match(String(crossRun.result.summary), /span multiple blocks/i);
    const crossDetails = crossRun.result.details as Record<string, unknown>;
    assert.equal(crossDetails.stratified_by_block, false);
    assert.equal(crossDetails.incompatible_unit_block, true);
    assert.deepEqual(crossDetails.spanning_units, ["M1"]);
  });

  test("label-permutation permutes by experimental unit when repeated rows share a unit", () => {
    const script = createLabelPermutationScript();

    // 4 mice (2 drug, 2 placebo) x 20 repeated observations each = 80 rows.
    // Row-level permutation treats n=80 as independent and gives bogus p ~ 0.002.
    // Unit-level permutation only has C(4,2) = 6 unique assignments, so two-sided p MUST be >= 1/3 -> "fragile"!
    const rows = ["mouse_id,arm,score"];
    const mouseSpecs: Array<{ id: string; arm: string; base: number }> = [
      { id: "M1", arm: "drug", base: 20.0 },
      { id: "M2", arm: "drug", base: 21.0 },
      { id: "M3", arm: "placebo", base: 10.0 },
      { id: "M4", arm: "placebo", base: 11.0 },
    ];
    for (const m of mouseSpecs) {
      for (let rep = 0; rep < 20; rep += 1) {
        rows.push(`${m.id},${m.arm},${(m.base + rep * 0.02).toFixed(3)}`);
      }
    }
    const clusteredCsv = `${rows.join("\n")}\n`;

    // Planner automatically detects repeated units (4 distinct mice across 80 rows) and sets unit_column.
    const profile = profileCsvText("clustered.csv", clusteredCsv);
    const plan = planDeterministicBreakIts(
      {
        input_csv: "clustered.csv",
        value_column: "score",
        comparison: { kind: "two-group", condition_column: "arm", group_a: "drug", group_b: "placebo" },
        unit_column: "mouse_id",
      },
      profile,
    );
    const permPlan = plan.find((p) => p.kind === "label-permutation")!;
    assert.equal(permPlan.params.unit_column, "mouse_id");

    // Naive row-level permutation (without unit_column) gives spuriously small p <= 0.05.
    const naiveRun = runPythonScript(
      script,
      buildLabelPermutationParams({
        input_csv: "sources/clustered.csv",
        condition_column: "arm",
        value_column: "score",
        group_a: "drug",
        group_b: "placebo",
        claim_assertion: "effect",
        n_permutations: 300,
        seed: 7,
      }) as unknown as Record<string, unknown>,
      { "sources/clustered.csv": clusteredCsv },
    );
    assert.equal(naiveRun.exitCode, 0, naiveRun.stderr);
    assert.equal(naiveRun.result.verdict, "supports");
    assert.ok(Number((naiveRun.result.metrics as Record<string, unknown>).p_value) <= 0.01);

    // Unit-blocked permutation keeps all 20 rows per mouse together -> exact C(4,2)=6, min_achievable_p=1/3 > 0.05 -> "inconclusive"!
    const unitRun = runPythonScript(
      script,
      buildLabelPermutationParams({
        input_csv: "sources/clustered.csv",
        condition_column: "arm",
        value_column: "score",
        group_a: "drug",
        group_b: "placebo",
        unit_column: "mouse_id",
        claim_assertion: "effect",
        n_permutations: 300,
        seed: 7,
      }) as unknown as Record<string, unknown>,
      { "sources/clustered.csv": clusteredCsv },
    );
    assert.equal(unitRun.exitCode, 0, unitRun.stderr);
    assert.equal(unitRun.result.verdict, "inconclusive");
    const unitMetrics = unitRun.result.metrics as Record<string, unknown>;
    const unitDetails = unitRun.result.details as Record<string, unknown>;
    assert.ok(Math.abs(Number(unitMetrics.p_value) - 1 / 3) < 1e-12, `Expected exact p=1/3, got ${String(unitMetrics.p_value)}`);
    assert.equal(unitDetails.p_method, "exact");
    assert.ok(Math.abs(Number(unitDetails.min_achievable_p) - 1 / 3) < 1e-12);
    assert.equal(unitDetails.permuted_by_unit, true);
    assert.equal(unitDetails.unit_column, "mouse_id");
    assert.equal(unitDetails.n_units, 4);
    assert.equal(unitDetails.unit_permutation_mode, "cluster");

    // With 10 well-separated clusters (5 drug, 5 placebo, C(10,5)=252), unit-level permutation DOES support!
    const largeClusterRows = ["mouse_id,arm,score"];
    for (let m = 1; m <= 10; m += 1) {
      const arm = m <= 5 ? "drug" : "placebo";
      const base = m <= 5 ? 25.0 + m * 0.2 : 10.0 + m * 0.2;
      for (let rep = 0; rep < 5; rep += 1) {
        largeClusterRows.push(`M${m},${arm},${(base + rep * 0.05).toFixed(3)}`);
      }
    }
    const largeRun = runPythonScript(
      script,
      buildLabelPermutationParams({
        input_csv: "sources/large.csv",
        condition_column: "arm",
        value_column: "score",
        group_a: "drug",
        group_b: "placebo",
        unit_column: "mouse_id",
        claim_assertion: "effect",
        n_permutations: 400,
        seed: 7,
      }) as unknown as Record<string, unknown>,
      { "sources/large.csv": `${largeClusterRows.join("\n")}\n` },
    );
    assert.equal(largeRun.exitCode, 0, largeRun.stderr);
    assert.equal(largeRun.result.verdict, "supports");
    assert.equal((largeRun.result.details as Record<string, unknown>).permuted_by_unit, true);
    assert.equal((largeRun.result.details as Record<string, unknown>).n_units, 10);
  });
});

describe("v1.4 T2 Stress-Test Correctness Regressions", () => {
  test("label-permutation exact enumeration: 2-vs-5 exact 1/21, 3-vs-3 inconclusive, [0,1,2,3] vs [0,1,2,4] no-difference inconclusive, and constant-shift invariance", () => {
    const script = createLabelPermutationScript();

    // 1. 2-of-10 vs 5-of-0 -> exact p = 1/21 (~0.0476 <= 0.05) -> supports!
    const twoVsFiveCsv = [
      "arm,val",
      "A,10", "A,10",
      "B,0", "B,0", "B,0", "B,0", "B,0",
    ].join("\n");
    const twoVsFiveRun = runPythonScript(
      script,
      buildLabelPermutationParams({
        input_csv: "sources/2v5.csv",
        condition_column: "arm",
        value_column: "val",
        group_a: "A",
        group_b: "B",
        claim_assertion: "effect",
      }) as unknown as Record<string, unknown>,
      { "sources/2v5.csv": `${twoVsFiveCsv}\n` },
    );
    assert.equal(twoVsFiveRun.exitCode, 0, twoVsFiveRun.stderr);
    assert.equal(twoVsFiveRun.result.verdict, "supports");
    const m2v5 = twoVsFiveRun.result.metrics as Record<string, unknown>;
    const d2v5 = twoVsFiveRun.result.details as Record<string, unknown>;
    assert.equal(d2v5.p_method, "exact");
    assert.ok(Math.abs(Number(m2v5.p_value) - 1 / 21) < 1e-12, `Expected 1/21, got ${String(m2v5.p_value)}`);
    assert.ok(Math.abs(Number(d2v5.min_achievable_p) - 1 / 21) < 1e-12);

    // 2. Balanced 3 vs 3 -> min_achievable_p = 2/20 = 0.10 > 0.05 -> inconclusive (never fragile)!
    const threeVsThreeCsv = [
      "arm,val",
      "A,100", "A,101", "A,102",
      "B,0", "B,1", "B,2",
    ].join("\n");
    const threeVsThreeRun = runPythonScript(
      script,
      buildLabelPermutationParams({
        input_csv: "sources/3v3.csv",
        condition_column: "arm",
        value_column: "val",
        group_a: "A",
        group_b: "B",
        claim_assertion: "effect",
      }) as unknown as Record<string, unknown>,
      { "sources/3v3.csv": `${threeVsThreeCsv}\n` },
    );
    assert.equal(threeVsThreeRun.exitCode, 0, threeVsThreeRun.stderr);
    assert.equal(threeVsThreeRun.result.verdict, "inconclusive");
    const d3v3 = threeVsThreeRun.result.details as Record<string, unknown>;
    assert.equal(d3v3.p_method, "exact");
    assert.ok(Math.abs(Number(d3v3.min_achievable_p) - 0.1) < 1e-12);

    // 3. [0,1,2,3] vs [0,1,2,4]: mean diff = -0.25, exact p = 1.0.
    //    no-difference / equivalence / unset / non-mean-difference estimand -> inconclusive;
    //    explicit claim_assertion="effect" with compatible estimand -> fragile.
    const noDiffCsv = [
      "arm,val",
      "A,0", "A,1", "A,2", "A,3",
      "B,0", "B,1", "B,2", "B,4",
    ].join("\n");

    for (const cfg of [
      { claim_assertion: "no-difference" as const },
      { claim_assertion: "equivalence" as const },
      {},
      { claim_assertion: "effect" as const, estimand: "adjusted" as const },
      { claim_assertion: "effect" as const, estimand: "equivalence" as const },
      { claim_assertion: "effect" as const, estimand: "non-parametric" as const },
    ]) {
      const run = runPythonScript(
        script,
        buildLabelPermutationParams({
          input_csv: "sources/nodiff.csv",
          condition_column: "arm",
          value_column: "val",
          group_a: "A",
          group_b: "B",
          ...cfg,
        }) as unknown as Record<string, unknown>,
        { "sources/nodiff.csv": `${noDiffCsv}\n` },
      );
      assert.equal(run.exitCode, 0, run.stderr);
      assert.equal(run.result.verdict, "inconclusive", `Expected inconclusive for ${JSON.stringify(cfg)}`);
      const m = run.result.metrics as Record<string, unknown>;
      const d = run.result.details as Record<string, unknown>;
      assert.equal(d.p_method, "exact");
      assert.ok(Math.abs(Number(m.observed_diff) - -0.25) < 1e-12);
      assert.equal(Number(m.p_value), 1.0);
    }

    const effectClaimRun = runPythonScript(
      script,
      buildLabelPermutationParams({
        input_csv: "sources/nodiff.csv",
        condition_column: "arm",
        value_column: "val",
        group_a: "A",
        group_b: "B",
        claim_assertion: "effect",
        estimand: "mean-difference",
      }) as unknown as Record<string, unknown>,
      { "sources/nodiff.csv": `${noDiffCsv}\n` },
    );
    assert.equal(effectClaimRun.exitCode, 0, effectClaimRun.stderr);
    assert.equal(effectClaimRun.result.verdict, "fragile");
    assert.equal(Number((effectClaimRun.result.metrics as Record<string, unknown>).p_value), 1.0);

    // 4. Constant-shift invariance: adding C = 1_000_000_000.12345 preserves exact obs_diff, p_value, and verdict.
    const shiftedCsv = [
      "arm,val",
      "A,1000000000.12345", "A,1000000001.12345", "A,1000000002.12345", "A,1000000003.12345",
      "B,1000000000.12345", "B,1000000001.12345", "B,1000000002.12345", "B,1000000004.12345",
    ].join("\n");
    const shiftedRun = runPythonScript(
      script,
      buildLabelPermutationParams({
        input_csv: "sources/shifted.csv",
        condition_column: "arm",
        value_column: "val",
        group_a: "A",
        group_b: "B",
        claim_assertion: "effect",
      }) as unknown as Record<string, unknown>,
      { "sources/shifted.csv": `${shiftedCsv}\n` },
    );
    assert.equal(shiftedRun.exitCode, 0, shiftedRun.stderr);
    assert.equal(shiftedRun.result.verdict, effectClaimRun.result.verdict);
    assert.deepEqual(shiftedRun.result.metrics, effectClaimRun.result.metrics);

    // 5. Planner wires explicit design.block_column only and NEVER treats group_columns as block_column.
    const blockProfile = profileCsvText(
      "trial.csv",
      "site,block,arm,score\nS1,B1,drug,10\nS1,B1,placebo,5\nS2,B2,drug,11\nS2,B2,placebo,6\n",
    );
    const planNoBlock = planDeterministicBreakIts(
      {
        input_csv: "trial.csv",
        value_column: "score",
        comparison: { kind: "two-group", condition_column: "arm", group_a: "drug", group_b: "placebo" },
        group_columns: ["site"],
        claimAssertion: "no-difference",
        estimand: "adjusted",
      },
      blockProfile,
    );
    const permNoBlock = planNoBlock.find((p) => p.kind === "label-permutation")!;
    assert.equal(permNoBlock.params.block_column, undefined);
    assert.equal(permNoBlock.params.claim_assertion, "no-difference");
    assert.equal(permNoBlock.params.estimand, "adjusted");

    const planWithBlock = planDeterministicBreakIts(
      {
        input_csv: "trial.csv",
        value_column: "score",
        comparison: { kind: "two-group", condition_column: "arm", group_a: "drug", group_b: "placebo" },
        group_columns: ["site"],
        block_column: "block",
      },
      blockProfile,
    );
    const permWithBlock = planWithBlock.find((p) => p.kind === "label-permutation")!;
    assert.equal(permWithBlock.params.block_column, "block");
  });

  test("duplicate-rows distinguishes repeated visits, genuine duplicates, identical rounded values, and uncapped streaming hasRepeatedValues", async () => {
    const script = createDuplicateRowsScript();

    // Case 1a: Repeated visits with explicit visit_column -> passes cleanly ("supports").
    const visitsCsv = [
      "patient_id,visit,score",
      "P1,baseline,10.1", "P1,week4,12.4",
      "P2,baseline,9.8", "P2,week4,11.9",
      "P3,baseline,10.5", "P3,week4,13.1",
      "P4,baseline,9.4", "P4,week4,11.2",
    ].join("\n");
    const visitsRun = runPythonScript(
      script,
      buildDuplicateRowsParams({
        input_csv: "sources/visits.csv",
        id_column: "patient_id",
        value_columns: ["score"],
        visit_column: "visit",
      }) as unknown as Record<string, unknown>,
      { "sources/visits.csv": `${visitsCsv}\n` },
    );
    assert.equal(visitsRun.exitCode, 0, visitsRun.stderr);
    assert.equal(visitsRun.result.verdict, "supports");
    assert.equal((visitsRun.result.details as Record<string, unknown>).record_key_mode, "id+visit");

    // Case 1b: Repeated unit_column across distinct conditions (paired design) -> passes cleanly ("supports").
    const pairedCsv = [
      "patient_id,arm,score",
      "P1,placebo,10.1", "P1,drug,15.3",
      "P2,placebo,9.8", "P2,drug,14.9",
      "P3,placebo,10.5", "P3,drug,16.1",
    ].join("\n");
    const pairedProfile = profileCsvText("paired.csv", `${pairedCsv}\n`);
    const pairedPlan = planDeterministicBreakIts(
      {
        input_csv: "paired.csv",
        value_column: "score",
        comparison: { kind: "two-group", condition_column: "arm", group_a: "drug", group_b: "placebo" },
        unit_column: "patient_id",
      },
      pairedProfile,
    );
    const pairedDupPlan = pairedPlan.find((p) => p.kind === "duplicate-rows")!;
    assert.equal(pairedDupPlan.params.condition_column, "arm");
    const pairedRun = runPythonScript(
      script,
      buildDuplicateRowsParams({
        input_csv: "sources/paired.csv",
        id_column: "patient_id",
        value_columns: ["score"],
        condition_column: "arm",
      }) as unknown as Record<string, unknown>,
      { "sources/paired.csv": `${pairedCsv}\n` },
    );
    assert.equal(pairedRun.exitCode, 0, pairedRun.stderr);
    assert.equal(pairedRun.result.verdict, "supports");

    // Case 2: Genuine duplicate record (identical patient_id + identical visit) -> "fragile".
    const dupVisitCsv = `${visitsCsv}\nP1,week4,12.4\n`;
    const dupVisitRun = runPythonScript(
      script,
      buildDuplicateRowsParams({
        input_csv: "sources/dup-visits.csv",
        id_column: "patient_id",
        value_columns: ["score"],
        visit_column: "visit",
      }) as unknown as Record<string, unknown>,
      { "sources/dup-visits.csv": dupVisitCsv },
    );
    assert.equal(dupVisitRun.exitCode, 0, dupVisitRun.stderr);
    assert.equal(dupVisitRun.result.verdict, "fragile");

    // Case 3: Distinct subjects sharing identical rounded measurements without duplicate IDs/replicate markers -> "inconclusive".
    const roundedCsv = [
      "patient_id,arm,score",
      "P1,drug,5.2", "P2,drug,5.2", "P3,drug,5.4", "P4,drug,5.6", "P5,drug,5.8", "P6,drug,6.0",
      "P7,placebo,3.1", "P8,placebo,3.1", "P9,placebo,3.3", "P10,placebo,3.5", "P11,placebo,3.7", "P12,placebo,3.9",
    ].join("\n");
    const roundedRun = runPythonScript(
      script,
      buildDuplicateRowsParams({
        input_csv: "sources/rounded.csv",
        id_column: "patient_id",
        value_columns: ["score"],
      }) as unknown as Record<string, unknown>,
      { "sources/rounded.csv": `${roundedCsv}\n` },
    );
    assert.equal(roundedRun.exitCode, 0, roundedRun.stderr);
    assert.equal(roundedRun.result.verdict, "inconclusive");
    assert.equal((roundedRun.result.details as Record<string, unknown>).ambiguous_rounded_ties, true);

    // Case 4: Uncapped streaming hasRepeatedValues avoids false repeated-units on >distinctCap unique IDs
    //         and still detects a single late duplicate past distinctCap.
    const tmp = mkdtempSync(path.join(tmpdir(), "deep-dive-v2-stream-rep-"));
    try {
      const uniqueRows = ["patient_id,arm,score"];
      for (let i = 1; i <= 300; i += 1) {
        uniqueRows.push(`P${i},${i % 2 === 0 ? "drug" : "placebo"},${(10 + i * 0.1).toFixed(2)}`);
      }
      const uniquePath = path.join(tmp, "unique300.csv");
      writeFileSync(uniquePath, `${uniqueRows.join("\n")}\n`, "utf8");
      const uniqueProfile = await profileCsvFileStreaming(uniquePath, "unique300.csv", ",", { distinctCap: 256 });
      const uniqueIdCol = uniqueProfile.columns.find((c) => c.name === "patient_id")!;
      assert.equal(uniqueIdCol.distinctCapped, true);
      assert.equal(uniqueIdCol.hasRepeatedValues, false);

      const uniquePlan = planDeterministicBreakIts(
        {
          input_csv: "unique300.csv",
          value_column: "score",
          comparison: { kind: "two-group", condition_column: "arm", group_a: "drug", group_b: "placebo" },
          unit_column: "patient_id",
        },
        uniqueProfile,
      );
      assert.equal(uniquePlan.find((p) => p.kind === "label-permutation")?.params.unit_column, undefined);

      const lateDupPath = path.join(tmp, "latedup301.csv");
      writeFileSync(lateDupPath, `${[...uniqueRows, "P5,drug,15.50"].join("\n")}\n`, "utf8");
      const lateDupProfile = await profileCsvFileStreaming(lateDupPath, "latedup301.csv", ",", { distinctCap: 256 });
      const lateDupIdCol = lateDupProfile.columns.find((c) => c.name === "patient_id")!;
      assert.equal(lateDupIdCol.distinctCapped, true);
      assert.equal(lateDupIdCol.hasRepeatedValues, true);

      const lateDupPlan = planDeterministicBreakIts(
        {
          input_csv: "latedup301.csv",
          value_column: "score",
          comparison: { kind: "two-group", condition_column: "arm", group_a: "drug", group_b: "placebo" },
          unit_column: "patient_id",
        },
        lateDupProfile,
      );
      assert.equal(lateDupPlan.find((p) => p.kind === "label-permutation")?.params.unit_column, "patient_id");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    // Wide binary table: dupValueColumns never swallows all non-ID metadata/categorical columns.
    const wideHeaders = [
      "patient_id", "arm", "survived", "notes", "site", "batch", "date",
      "f1", "f2", "f3", "f4", "f5", "f6", "f7",
    ];
    const wideRows = [wideHeaders.join(",")];
    for (let i = 1; i <= 20; i += 1) {
      wideRows.push(
        `P${i},${i % 2 === 0 ? "drug" : "placebo"},${i % 2},note_${i},S${i % 3},B${i % 2},2026-01-${String(i).padStart(2, "0")},` +
          `${(1 + i * 0.1).toFixed(2)},${(2 + i * 0.2).toFixed(2)},${(3 + i * 0.3).toFixed(2)},${(4 + i * 0.4).toFixed(2)},` +
          `${(5 + i * 0.5).toFixed(2)},${(6 + i * 0.6).toFixed(2)},${(7 + i * 0.7).toFixed(2)}`,
      );
    }
    const wideProfile = profileCsvText("wide.csv", `${wideRows.join("\n")}\n`);
    const widePlan = planDeterministicBreakIts(
      {
        input_csv: "wide.csv",
        value_column: "survived",
        comparison: { kind: "two-group", condition_column: "arm", group_a: "drug", group_b: "placebo" },
        unit_column: "patient_id",
      },
      wideProfile,
    );
    const wideDupCols = widePlan.find((p) => p.kind === "duplicate-rows")!.params.value_columns as string[];
    assert.ok(wideDupCols.length <= 6, `Expected bounded value_columns, got ${wideDupCols.length}`);
    assert.equal(wideDupCols.includes("notes"), false);
    assert.equal(wideDupCols.includes("arm"), false);
  });

  test("negative-control enforces 3 outcomes, singleton guard, paired controls, and strict conjunction of max_control_abs & max_control_ratio", () => {
    const script = createNegativeControlScript();

    // 1. Strict conjunction: active ~ 1.0, max_control_ratio = 0.20 (ratio limit ~ 0.19),
    //    max_control_abs_effect = 0.05 -> effective_max = 0.05!
    //    Control CI ~ [0.09, 0.11] (effect = 0.10 > 0.05) MUST fail ("fragile" by default, "contradicts" with refutes_claim_on_failure).
    const conjCsv = [
      "arm,val",
      "base,0.000", "base,0.005", "base,-0.005", "base,0.002", "base,-0.002",
      "active,1.000", "active,1.005", "active,0.995", "active,1.002", "active,0.998",
      "ctrl,0.100", "ctrl,0.104", "ctrl,0.096", "ctrl,0.102", "ctrl,0.098",
    ].join("\n");
    const conjFragile = runPythonScript(
      script,
      buildNegativeControlParams({
        input_csv: "sources/conj.csv",
        condition_column: "arm",
        value_column: "val",
        baseline_label: "base",
        active_label: "active",
        control_label: "ctrl",
        max_control_ratio: 0.2,
        max_control_abs_effect: 0.05,
      }) as unknown as Record<string, unknown>,
      { "sources/conj.csv": `${conjCsv}\n` },
    );
    assert.equal(conjFragile.exitCode, 0, conjFragile.stderr);
    assert.equal(conjFragile.result.verdict, "fragile");
    assert.equal((conjFragile.result.details as Record<string, unknown>).effective_max, 0.05);

    const conjContradicts = runPythonScript(
      script,
      buildNegativeControlParams({
        input_csv: "sources/conj.csv",
        condition_column: "arm",
        value_column: "val",
        baseline_label: "base",
        active_label: "active",
        control_label: "ctrl",
        max_control_ratio: 0.2,
        max_control_abs_effect: 0.05,
        refutes_claim_on_failure: true,
      }) as unknown as Record<string, unknown>,
      { "sources/conj.csv": `${conjCsv}\n` },
    );
    assert.equal(conjContradicts.exitCode, 0, conjContradicts.stderr);
    assert.equal(conjContradicts.result.verdict, "contradicts");

    // 2. Wide inconclusive control CI (point estimate ~ 0.80 = 80% of active effect, CI spanning 0 and large values) -> "inconclusive"!
    const wideCiCsv = [
      "arm,val",
      "base,0.0", "base,0.1", "base,-0.1", "base,0.05", "base,-0.05",
      "active,1.0", "active,1.1", "active,0.9", "active,1.05", "active,0.95",
      "ctrl,-1.2", "ctrl,2.8", "ctrl,-0.4", "ctrl,2.0",
    ].join("\n");
    const wideCiRun = runPythonScript(
      script,
      buildNegativeControlParams({
        input_csv: "sources/wide.csv",
        condition_column: "arm",
        value_column: "val",
        baseline_label: "base",
        active_label: "active",
        control_label: "ctrl",
        max_control_ratio: 0.25,
      }) as unknown as Record<string, unknown>,
      { "sources/wide.csv": `${wideCiCsv}\n` },
    );
    assert.equal(wideCiRun.exitCode, 0, wideCiRun.stderr);
    assert.equal(wideCiRun.result.verdict, "inconclusive");
    assert.equal((wideCiRun.result.metrics as Record<string, unknown>).control_passed, false);

    // 3. Singleton arm (n = 1 in control) -> "inconclusive" (never zero-width CI passing!).
    const singletonCsv = [
      "arm,val",
      "base,1.00", "base,1.01", "base,0.99",
      "active,2.00", "active,2.01", "active,1.99",
      "ctrl,1.00",
    ].join("\n");
    const singletonRun = runPythonScript(
      script,
      buildNegativeControlParams({
        input_csv: "sources/singleton.csv",
        condition_column: "arm",
        value_column: "val",
        baseline_label: "base",
        active_label: "active",
        control_label: "ctrl",
        max_control_ratio: 0.25,
      }) as unknown as Record<string, unknown>,
      { "sources/singleton.csv": `${singletonCsv}\n` },
    );
    assert.equal(singletonRun.exitCode, 0, singletonRun.stderr);
    assert.equal(singletonRun.result.verdict, "inconclusive");
    assert.equal((singletonRun.result.details as Record<string, unknown>).control_evaluable, false);

    // 4. Paired within-unit control removes huge between-subject variance so flat control cleanly supports!
    const pairedCtrlCsv = [
      "subject,arm,val",
      "S1,base,10.0", "S1,active,20.0", "S1,ctrl,10.1",
      "S2,base,50.0", "S2,active,60.1", "S2,ctrl,50.0",
      "S3,base,90.0", "S3,active,99.9", "S3,ctrl,89.9",
      "S4,base,130.0", "S4,active,140.2", "S4,ctrl,130.1",
    ].join("\n");
    const pairedCtrlRun = runPythonScript(
      script,
      buildNegativeControlParams({
        input_csv: "sources/paired-ctrl.csv",
        condition_column: "arm",
        value_column: "val",
        baseline_label: "base",
        active_label: "active",
        control_label: "ctrl",
        unit_column: "subject",
        max_control_ratio: 0.25,
      }) as unknown as Record<string, unknown>,
      { "sources/paired-ctrl.csv": `${pairedCtrlCsv}\n` },
    );
    assert.equal(pairedCtrlRun.exitCode, 0, pairedCtrlRun.stderr);
    assert.equal(pairedCtrlRun.result.verdict, "supports");
    const pairedDetails = pairedCtrlRun.result.details as Record<string, unknown>;
    assert.equal(pairedDetails.active_paired, true);
    assert.equal(pairedDetails.control_paired, true);
  });

  test("cutoff-sweep excludes baseline split, skips <2-obs extreme splits, and returns inconclusive when <2 informative alternatives remain", () => {
    const script = createCutoffSweepScript();

    // Only 1 distinct informative alternative split (cutoff=11) + baseline (cutoff=10) + duplicate (cutoff=12) + extreme (cutoff=30) -> inconclusive!
    const oneAltCsv = [
      "x,y",
      "5.0,50", "6.0,51", "7.0,49",
      "10.5,25", "10.6,24",
      "15.0,10", "16.0,11", "17.0,9",
    ].join("\n");
    const oneAltRun = runPythonScript(
      script,
      buildCutoffSweepParams({
        input_csv: "sources/one-alt.csv",
        threshold_column: "x",
        value_column: "y",
        cutoffs: [10, 11, 12, 30],
        baseline_cutoff: 10,
      }) as unknown as Record<string, unknown>,
      { "sources/one-alt.csv": `${oneAltCsv}\n` },
    );
    assert.equal(oneAltRun.exitCode, 0, oneAltRun.stderr);
    assert.equal(oneAltRun.result.verdict, "inconclusive");
    assert.equal((oneAltRun.result.metrics as Record<string, unknown>).min_informative_alt_splits, 1);

    // 2 distinct informative alternative splits (11 and 13) + skipped extreme cutoffs (1 and 30) -> supports!
    const twoAltCsv = [
      "x,y",
      "5.0,50", "6.0,51", "7.0,49",
      "10.5,25", "10.6,24",
      "12.0,20", "12.5,19",
      "15.0,10", "16.0,11", "17.0,9",
    ].join("\n");
    const twoAltRun = runPythonScript(
      script,
      buildCutoffSweepParams({
        input_csv: "sources/two-alt.csv",
        threshold_column: "x",
        value_column: "y",
        cutoffs: [1, 10, 11, 13, 30],
        baseline_cutoff: 10,
      }) as unknown as Record<string, unknown>,
      { "sources/two-alt.csv": `${twoAltCsv}\n` },
    );
    assert.equal(twoAltRun.exitCode, 0, twoAltRun.stderr);
    assert.equal(twoAltRun.result.verdict, "supports");
    assert.equal((twoAltRun.result.metrics as Record<string, unknown>).min_informative_alt_splits, 2);
    assert.equal((twoAltRun.result.metrics as Record<string, unknown>).total_variants, 2);
  });

  test("Bug-hunt regressions: break_it_kind in all 6 templates, Python/TS numeric & TSV/CSV quote parity, and negative-control 1-unit overlap", () => {
    // 1. All 6 Break-It script templates emit their canonical break_it_kind in payload.details during real Python execution.
    const kindCsv = [
      "id,grp,arm,x,val",
      "U1,G1,A,1,10.11",
      "U2,G1,A,2,10.42",
      "U3,G1,B,11,1.13",
      "U4,G1,B,12,1.34",
      "U5,G1,C,13,1.21",
      "U6,G1,C,14,1.29",
      "U7,G2,A,3,11.15",
      "U8,G2,A,4,11.45",
      "U9,G2,B,15,2.16",
      "U10,G2,B,16,2.38",
      "U11,G2,C,17,2.22",
      "U12,G2,C,18,2.28",
      "U13,G3,A,5,12.17",
      "U14,G3,A,6,12.49",
      "U15,G3,B,19,3.18",
      "U16,G3,B,20,3.41",
      "U17,G3,C,21,3.25",
      "U18,G3,C,22,3.31",
    ].join("\n");
    const realKindRuns: Array<[string, string, Record<string, unknown>]> = [
      [
        "leave-one-group-out",
        createLeaveOneGroupOutScript(),
        buildLeaveOneGroupOutParams({
          input_csv: "sources/kind.csv",
          group_column: "grp",
          condition_column: "arm",
          value_column: "val",
          group_a: "A",
          group_b: "B",
        }) as unknown as Record<string, unknown>,
      ],
      [
        "cutoff-sweep",
        createCutoffSweepScript(),
        buildCutoffSweepParams({
          input_csv: "sources/kind.csv",
          threshold_column: "x",
          value_column: "val",
          cutoffs: [6, 10, 14],
          baseline_cutoff: 10,
        }) as unknown as Record<string, unknown>,
      ],
      [
        "duplicate-rows",
        createDuplicateRowsScript(),
        buildDuplicateRowsParams({
          input_csv: "sources/kind.csv",
          id_column: "id",
          value_columns: ["val"],
        }) as unknown as Record<string, unknown>,
      ],
      [
        "label-permutation",
        createLabelPermutationScript(),
        buildLabelPermutationParams({
          input_csv: "sources/kind.csv",
          condition_column: "arm",
          value_column: "val",
          group_a: "A",
          group_b: "B",
          n_permutations: 100,
          claim_assertion: "effect",
        }) as unknown as Record<string, unknown>,
      ],
      [
        "negative-control",
        createNegativeControlScript(),
        buildNegativeControlParams({
          input_csv: "sources/kind.csv",
          condition_column: "arm",
          value_column: "val",
          baseline_label: "B",
          active_label: "A",
          control_label: "C",
        }) as unknown as Record<string, unknown>,
      ],
      [
        "subgroup-reversal",
        createSubgroupReversalScript(),
        buildSubgroupReversalParams({
          input_csv: "sources/kind.csv",
          condition_column: "arm",
          value_column: "val",
          stratum_column: "grp",
          group_a: "A",
          group_b: "B",
        }) as unknown as Record<string, unknown>,
      ],
    ];
    for (const [kind, src, params] of realKindRuns) {
      const run = runPythonScript(src, params, { "sources/kind.csv": `${kindCsv}\n` });
      assert.equal(run.exitCode, 0, `${kind} failed: ${run.stderr}`);
      assert.equal(
        (run.result.details as Record<string, unknown>).break_it_kind,
        kind,
        `Expected ${kind} real execution to emit details.break_it_kind="${kind}"`,
      );
    }

    // 2. Python _to_float rejects underscore numeric literals ("1_000") identically to TS.
    const permScript = createLabelPermutationScript();
    const underscoreCsv = [
      "arm,val",
      "A,1_000", "A,10", "A,11", "A,12",
      "B,1", "B,2", "B,3", "B,4",
    ].join("\n");
    const underscoreRun = runPythonScript(
      permScript,
      buildLabelPermutationParams({
        input_csv: "sources/underscore.csv",
        condition_column: "arm",
        value_column: "val",
        group_a: "A",
        group_b: "B",
      }) as unknown as Record<string, unknown>,
      { "sources/underscore.csv": `${underscoreCsv}\n` },
    );
    assert.notEqual(underscoreRun.exitCode, 0);
    assert.match(underscoreRun.stderr, /non-numeric value '1_000'/);

    // 3. TSV bare-quote lookahead mirrors TS (parses 5"UTR and quoted tab fields cleanly),
    //    and strict=True rejects malformed CSV quotes ("A"B,1).
    const tsvWithBareQuotes = [
      "arm\tnote\tval",
      'A\t5"UTR\t20',
      'A\t"quoted\ttext"\t21',
      'A\tgene "X"\t22',
      'A\t"unclosed\t23',
      'B\t5"UTR\t1',
      'B\tplain\t2',
      'B\tgene "Y"\t3',
      'B\tplain2\t4',
    ].join("\n");
    const tsvRun = runPythonScript(
      permScript,
      buildLabelPermutationParams({
        input_csv: "sources/genes.tsv",
        condition_column: "arm",
        value_column: "val",
        group_a: "A",
        group_b: "B",
        claim_assertion: "effect",
      }) as unknown as Record<string, unknown>,
      { "sources/genes.tsv": `${tsvWithBareQuotes}\n` },
    );
    assert.equal(tsvRun.exitCode, 0, tsvRun.stderr);
    assert.equal(tsvRun.result.verdict, "supports");
    assert.equal((tsvRun.result.details as Record<string, unknown>).break_it_kind, "label-permutation");

    const badQuoteCsv = 'arm,val\n"A"extra,10\nA,11\nB,1\nB,2\n';
    const badQuoteRun = runPythonScript(
      permScript,
      buildLabelPermutationParams({
        input_csv: "sources/bad-quote.csv",
        condition_column: "arm",
        value_column: "val",
        group_a: "A",
        group_b: "B",
        delimiter: ",",
      }) as unknown as Record<string, unknown>,
      { "sources/bad-quote.csv": badQuoteCsv },
    );
    assert.notEqual(badQuoteRun.exitCode, 0);
    assert.match(badQuoteRun.stderr, /malformed CSV/i);

    // 4. MF #5: Negative control with only 1 shared participant MUST return "inconclusive"
    //    (NEVER fall back to raw unpaired rows) and report omitted_participants + participant counts.
    const negScript = createNegativeControlScript();
    const oneSharedUnitCsv = [
      "subject,arm,val",
      "U_SHARED,base,10.0",
      "U_B2,base,10.2",
      "U_B3,base,9.8",
      "U_B4,base,10.1",
      "U_SHARED,active,20.0",
      "U_A2,active,20.3",
      "U_A3,active,19.9",
      "U_A4,active,20.1",
      "U_SHARED,ctrl,10.05",
      "U_C2,ctrl,10.1",
      "U_C3,ctrl,9.95",
      "U_C4,ctrl,10.0",
    ].join("\n");
    const oneSharedRun = runPythonScript(
      negScript,
      buildNegativeControlParams({
        input_csv: "sources/one-shared.csv",
        condition_column: "arm",
        value_column: "val",
        baseline_label: "base",
        active_label: "active",
        control_label: "ctrl",
        unit_column: "subject",
        max_control_ratio: 0.25,
      }) as unknown as Record<string, unknown>,
      { "sources/one-shared.csv": `${oneSharedUnitCsv}\n` },
    );
    assert.equal(oneSharedRun.exitCode, 0, oneSharedRun.stderr);
    assert.equal(oneSharedRun.result.verdict, "inconclusive");
    const oneSharedDetails = oneSharedRun.result.details as Record<string, unknown>;
    assert.equal(oneSharedDetails.break_it_kind, "negative-control");
    assert.equal(oneSharedDetails.active_evaluable, false);
    assert.equal(oneSharedDetails.control_evaluable, false);
    assert.equal(oneSharedDetails.active_shared_unit_count, 1);
    assert.equal(oneSharedDetails.control_shared_unit_count, 1);
    assert.equal(oneSharedDetails.active_partial_unit_overlap, true);
    assert.equal(oneSharedDetails.control_partial_unit_overlap, true);
    assert.ok(Array.isArray(oneSharedDetails.omitted_participants));
    assert.ok((oneSharedDetails.omitted_participants as string[]).includes("U_A2"));
    assert.equal(oneSharedDetails.n_baseline_units, 4);
    assert.equal(oneSharedDetails.n_active_units, 4);
    assert.equal(oneSharedDetails.n_control_units, 4);
  });

  test("Duo R1 regressions (MF #5, MF #6, MF #7, MF #8, SF #15): 1-participant negative-control, max_control_abs alias, 8v8 permutation ties, missing claim_assertion, cutoff-sweep <2 alt splits, and 300-participant tied duplicate-rows", () => {
    const negScript = createNegativeControlScript();
    const permScript = createLabelPermutationScript();
    const cutScript = createCutoffSweepScript();
    const dupScript = createDuplicateRowsScript();

    // MF #5: 1 participant with 2 readings each at baseline 0, active 1, control 0 -> MUST return "inconclusive" (never "supports"!).
    const singleParticipantCsv = [
      "participant_id,arm,val",
      "P1,base,0.0", "P1,base,0.0",
      "P1,active,1.0", "P1,active,1.0",
      "P1,ctrl,0.0", "P1,ctrl,0.0",
    ].join("\n");
    const singlePartRun = runPythonScript(
      negScript,
      buildNegativeControlParams({
        input_csv: "sources/one-part.csv",
        condition_column: "arm",
        value_column: "val",
        baseline_label: "base",
        active_label: "active",
        control_label: "ctrl",
        unit_column: "participant_id",
        max_control_ratio: 0.25,
      }) as unknown as Record<string, unknown>,
      { "sources/one-part.csv": `${singleParticipantCsv}\n` },
    );
    assert.equal(singlePartRun.exitCode, 0, singlePartRun.stderr);
    assert.equal(singlePartRun.result.verdict, "inconclusive");
    const singlePartDetails = singlePartRun.result.details as Record<string, unknown>;
    assert.equal(singlePartDetails.n_baseline_units, 1);
    assert.equal(singlePartDetails.n_active_units, 1);
    assert.equal(singlePartDetails.n_control_units, 1);
    assert.deepEqual(singlePartDetails.omitted_participants, []);

    // MF #6: buildNegativeControlParams accepts max_control_abs alias and enforces BOTH max_control_ratio AND max_control_abs.
    // Active effect ~1.0, ratio limit 0.20 (effective ratio bound ~0.19), max_control_abs 0.05, control CI [0.09, 0.11] -> MUST NOT pass!
    const absLimitCsv = [
      "arm,val",
      "base,0.00", "base,0.01", "base,-0.01", "base,0.005", "base,-0.005", "base,0.00",
      "active,1.00", "active,1.01", "active,0.99", "active,1.005", "active,0.995", "active,1.00",
      "ctrl,0.095", "ctrl,0.105", "ctrl,0.098", "ctrl,0.102", "ctrl,0.100", "ctrl,0.100",
    ].join("\n");
    const builtAbsParams = buildNegativeControlParams({
      input_csv: "sources/abs-limit.csv",
      condition_column: "arm",
      value_column: "val",
      baseline_label: "base",
      active_label: "active",
      control_label: "ctrl",
      max_control_ratio: 0.20,
      max_control_abs: 0.05,
    });
    assert.equal(builtAbsParams.max_control_abs_effect, 0.05);
    const absLimitRun = runPythonScript(
      negScript,
      builtAbsParams as unknown as Record<string, unknown>,
      { "sources/abs-limit.csv": `${absLimitCsv}\n` },
    );
    assert.equal(absLimitRun.exitCode, 0, absLimitRun.stderr);
    assert.equal(absLimitRun.result.verdict, "fragile");
    assert.equal((absLimitRun.result.metrics as Record<string, unknown>).effective_max, 0.05);

    // MF #7a: label-permutation with missing claim_assertion MUST return "inconclusive" EVEN when p < alpha!
    const clearEffectCsv = [
      "arm,val",
      "A,10", "A,11", "A,12", "A,13", "A,14",
      "B,0", "B,1", "B,2", "B,3", "B,4",
    ].join("\n");
    const missingAssertionRun = runPythonScript(
      permScript,
      buildLabelPermutationParams({
        input_csv: "sources/clear.csv",
        condition_column: "arm",
        value_column: "val",
        group_a: "A",
        group_b: "B",
      }) as unknown as Record<string, unknown>,
      { "sources/clear.csv": `${clearEffectCsv}\n` },
    );
    assert.equal(missingAssertionRun.exitCode, 0, missingAssertionRun.stderr);
    assert.equal(missingAssertionRun.result.verdict, "inconclusive");
    assert.ok(Number((missingAssertionRun.result.metrics as Record<string, unknown>).p_value) < 0.05);

    // MF #7b: label-permutation 8-vs-8 with fifteen 0s and one 1 (Monte Carlo, C(16,8)=12870 > 5000) ->
    // min_achievable_p == 1.0 -> MUST return "inconclusive" (never "fragile"!).
    const sparse8v8Rows = ["arm,val", "A,1"];
    for (let i = 0; i < 7; i += 1) sparse8v8Rows.push("A,0");
    for (let i = 0; i < 8; i += 1) sparse8v8Rows.push("B,0");
    const sparse8v8Run = runPythonScript(
      permScript,
      buildLabelPermutationParams({
        input_csv: "sources/sparse8v8.csv",
        condition_column: "arm",
        value_column: "val",
        group_a: "A",
        group_b: "B",
        claim_assertion: "effect",
        n_permutations: 500,
        seed: 42,
      }) as unknown as Record<string, unknown>,
      { "sources/sparse8v8.csv": `${sparse8v8Rows.join("\n")}\n` },
    );
    assert.equal(sparse8v8Run.exitCode, 0, sparse8v8Run.stderr);
    assert.equal(sparse8v8Run.result.verdict, "inconclusive");
    assert.equal((sparse8v8Run.result.details as Record<string, unknown>).p_method, "monte-carlo");
    assert.equal(Number((sparse8v8Run.result.metrics as Record<string, unknown>).min_achievable_p), 1.0);

    // MF #7c: cutoff-sweep with only 1 informative alternative split that flips sign -> MUST return "inconclusive" FIRST!
    const oneAltFlipCsv = [
      "x,y",
      "4.0,30.0", "5.0,30.2", "6.0,29.8", "7.0,30.1",
      "10.2,5.0", "10.3,5.1", "10.4,4.9", "10.5,5.0",
      "14.0,30.0", "15.0,30.2", "16.0,29.9", "17.0,30.1",
    ].join("\n");
    const oneAltFlipRun = runPythonScript(
      cutScript,
      buildCutoffSweepParams({
        input_csv: "sources/one-alt-flip.csv",
        threshold_column: "x",
        value_column: "y",
        cutoffs: [10, 11, 12],
        baseline_cutoff: 10,
      }) as unknown as Record<string, unknown>,
      { "sources/one-alt-flip.csv": `${oneAltFlipCsv}\n` },
    );
    assert.equal(oneAltFlipRun.exitCode, 0, oneAltFlipRun.stderr);
    assert.equal(oneAltFlipRun.result.verdict, "inconclusive");
    assert.equal((oneAltFlipRun.result.metrics as Record<string, unknown>).min_informative_alt_splits, 1);

    // MF #8: 300 participants with distinct IDs where 2 share age + 1-decimal score (or a 4-decimal score) ->
    // MUST return "inconclusive" (reporting tied_id_pairs), NEVER "fragile"!
    const rowsAgeScore = ["patient_id,arm,age,score"];
    for (let i = 1; i <= 300; i += 1) {
      const age = 20 + (i % 50);
      const score = (10 + i * 0.1).toFixed(1);
      rowsAgeScore.push(`P${i},${i % 2 === 0 ? "drug" : "placebo"},${age},${score}`);
    }
    // Force P200 to tie P100 on arm + age + 1-decimal score while keeping distinct patient_id!
    rowsAgeScore[200] = "P200,drug,20,20.0";
    rowsAgeScore[100] = "P100,drug,20,20.0";
    const ageScoreRun = runPythonScript(
      dupScript,
      buildDuplicateRowsParams({
        input_csv: "sources/age-score-300.csv",
        id_column: "patient_id",
        value_columns: ["age", "score"],
      }) as unknown as Record<string, unknown>,
      { "sources/age-score-300.csv": `${rowsAgeScore.join("\n")}\n` },
    );
    assert.equal(ageScoreRun.exitCode, 0, ageScoreRun.stderr);
    assert.equal(ageScoreRun.result.verdict, "inconclusive");
    const ageScoreDetails = ageScoreRun.result.details as Record<string, unknown>;
    assert.equal(ageScoreDetails.ambiguous_rounded_ties, true);
    assert.ok(
      (ageScoreDetails.tied_id_pairs as string[][]).some((pair) => pair.includes("P100") && pair.includes("P200")),
    );

    const rows4Dec = ["patient_id,arm,score"];
    for (let i = 1; i <= 300; i += 1) {
      rows4Dec.push(`P${i},${i % 2 === 0 ? "drug" : "placebo"},${(10 + i * 0.0123).toFixed(4)}`);
    }
    rows4Dec[200] = "P200,drug,11.2300";
    rows4Dec[100] = "P100,drug,11.2300";
    const fourDecRun = runPythonScript(
      dupScript,
      buildDuplicateRowsParams({
        input_csv: "sources/four-dec-300.csv",
        id_column: "patient_id",
        value_columns: ["score"],
      }) as unknown as Record<string, unknown>,
      { "sources/four-dec-300.csv": `${rows4Dec.join("\n")}\n` },
    );
    assert.equal(fourDecRun.exitCode, 0, fourDecRun.stderr);
    assert.equal(fourDecRun.result.verdict, "inconclusive");
    assert.equal((fourDecRun.result.details as Record<string, unknown>).ambiguous_rounded_ties, true);
  });

  test("Duo R2 regressions (MF #5e, MF #6, MF #7, SF negative-control participant reporting)", () => {
    const negScript = createNegativeControlScript();
    const permScript = createLabelPermutationScript();
    const dupScript = createDuplicateRowsScript();

    // MF #5e + SF negative-control reporting: honors canonical max_control_abs_effect + max_control_ratio
    // AND reports actual analyzed participant counts & omitted_participants in BOTH summary and table
    // (never raw row counts disguised as participant sample sizes!).
    const pairedNegRows = [
      "participant_id,arm,val",
      // 4 paired participants, 3 repeated readings each (= 12 rows/arm) + 1 omitted participant in active/control!
      ...["P1", "P2", "P3", "P4"].flatMap((pid, idx) => [
        `${pid},base,${10.0 + idx * 0.1}`,
        `${pid},base,${10.05 + idx * 0.1}`,
        `${pid},base,${9.95 + idx * 0.1}`,
        `${pid},active,${20.0 + idx * 0.1}`,
        `${pid},active,${20.05 + idx * 0.1}`,
        `${pid},active,${19.95 + idx * 0.1}`,
        `${pid},ctrl,${10.01 + idx * 0.1}`,
        `${pid},ctrl,${10.02 + idx * 0.1}`,
        `${pid},ctrl,${9.99 + idx * 0.1}`,
      ]),
      "P_EXTRA_ACT,active,21.0",
      "P_EXTRA_CTRL,ctrl,10.0",
    ];
    const negRun = runPythonScript(
      negScript,
      {
        input_csv: "sources/paired-neg.csv",
        condition_column: "arm",
        value_column: "val",
        baseline_label: "base",
        active_label: "active",
        control_label: "ctrl",
        unit_column: "participant_id",
        max_control_abs_effect: 0.2,
        max_control_ratio: 0.25,
      },
      { "sources/paired-neg.csv": `${pairedNegRows.join("\n")}\n` },
    );
    assert.equal(negRun.exitCode, 0, negRun.stderr);
    assert.equal(negRun.result.verdict, "supports");
    const negSummary = String(negRun.result.summary);
    assert.match(negSummary, /n_paired_participants=4/);
    assert.match(negSummary, /omitted_participants=1/);
    const negTable = negRun.result.table as {
      columns: string[];
      rows: Array<Record<string, unknown>>;
    };
    assert.ok(negTable.columns.includes("n_paired_participants"));
    assert.ok(negTable.columns.includes("omitted_participants"));
    const activeRow = negTable.rows.find((r) => r.arm === "active")!;
    const ctrlRow = negTable.rows.find((r) => r.arm === "control")!;
    assert.equal(activeRow.n, 4, "Table n must report analyzed paired participant count (4), NOT raw rows (13)!");
    assert.equal(activeRow.n_paired_participants, 4);
    assert.equal(activeRow.omitted_participants, 1);
    assert.equal(ctrlRow.n, 4);
    assert.equal(ctrlRow.omitted_participants, 1);

    // MF #6: label-permutation unequal cluster sizes counterexample!
    // 16 participants (8 per arm): 15 with 1 reading (one 1, fourteen 0s), 1 with 2 readings ([0, 0]).
    // n_permutations = 1000, alpha = 0.05, claim_assertion = "effect" -> MUST return "inconclusive" (NOT "fragile")!
    const unequalClusterRows = [
      "participant_id,arm,val",
      "P1,A,1",
      "P2,A,0",
      "P3,A,0",
      "P4,A,0",
      "P5,A,0",
      "P6,A,0",
      "P7,A,0",
      "P8,A,0",
      "P9,B,0",
      "P10,B,0",
      "P11,B,0",
      "P12,B,0",
      "P13,B,0",
      "P14,B,0",
      "P15,B,0",
      "P16,B,0",
      "P16,B,0",
    ];
    const unequalRun = runPythonScript(
      permScript,
      buildLabelPermutationParams({
        input_csv: "sources/unequal-cluster.csv",
        condition_column: "arm",
        value_column: "val",
        group_a: "A",
        group_b: "B",
        unit_column: "participant_id",
        n_permutations: 1000,
        alpha: 0.05,
        claim_assertion: "effect",
        seed: 42,
      }) as unknown as Record<string, unknown>,
      { "sources/unequal-cluster.csv": `${unequalClusterRows.join("\n")}\n` },
    );
    assert.equal(unequalRun.exitCode, 0, unequalRun.stderr);
    assert.equal(unequalRun.result.verdict, "inconclusive");
    const unequalMetrics = unequalRun.result.metrics as Record<string, number>;
    assert.ok(
      Math.abs(unequalMetrics.min_achievable_p! - 8 / 15) < 1e-6,
      `Expected exact min_achievable_p = 8/15 (~0.5333), got ${unequalMetrics.min_achievable_p}`,
    );

    // MF #7: duplicate-rows with distinct participant IDs and matching values across 3 integer columns
    // (two patients both age 54, sbp 120, dbp 80 in the same arm) -> MUST return "inconclusive" (NOT "fragile")!
    const intColsRows = ["patient_id,arm,age,sbp,dbp"];
    for (let i = 1; i <= 30; i += 1) {
      intColsRows.push(`P${i},${i % 2 === 0 ? "drug" : "placebo"},${30 + i},${100 + i},${65 + i}`);
    }
    intColsRows[5] = "P5,drug,54,120,80";
    intColsRows[12] = "P12,drug,54,120,80";
    const intColsRun = runPythonScript(
      dupScript,
      buildDuplicateRowsParams({
        input_csv: "sources/int-cols.csv",
        id_column: "patient_id",
        value_columns: ["age", "sbp", "dbp"],
      }) as unknown as Record<string, unknown>,
      { "sources/int-cols.csv": `${intColsRows.join("\n")}\n` },
    );
    assert.equal(intColsRun.exitCode, 0, intColsRun.stderr);
    assert.equal(intColsRun.result.verdict, "inconclusive");
  });

  test("Duo R3 regressions (MF #5 baseline==control & abs_tol, MF #6 scaled unequal clusters, MF #7a/7b tied-row precision & design cols, SF negative-control report)", () => {
    const negScript = createNegativeControlScript();
    const permScript = createLabelPermutationScript();
    const dupScript = createDuplicateRowsScript();

    // MF #5a: Negative control MUST NOT compare baseline with itself (planner, param builder, and Python script).
    const selfCtrlCsv = [
      "arm,val",
      "base,10.0", "base,10.2", "base,9.8", "base,10.1",
      "active,20.0", "active,20.2", "active,19.8", "active,20.1",
    ].join("\n");
    const selfCtrlProfile = profileCsvText("self.csv", `${selfCtrlCsv}\n`);
    const selfCtrlPlan = planDeterministicBreakIts(
      {
        input_csv: "self.csv",
        value_column: "val",
        comparison: {
          kind: "two-group",
          condition_column: "arm",
          group_a: "active",
          group_b: "base",
          control_label: "base",
        },
      },
      selfCtrlProfile,
    );
    assert.equal(
      selfCtrlPlan.some((p) => p.kind === "negative-control"),
      false,
      "Planner must NOT plan a negative control when control_label === baseline_label",
    );
    assert.throws(
      () =>
        buildNegativeControlParams({
          input_csv: "sources/self.csv",
          condition_column: "arm",
          value_column: "val",
          baseline_label: "base",
          active_label: "active",
          control_label: "base",
        }),
      /must differ from baseline/i,
    );
    const selfCtrlRun = runPythonScript(
      negScript,
      {
        input_csv: "sources/self.csv",
        condition_column: "arm",
        value_column: "val",
        baseline_label: "base",
        active_label: "active",
        control_label: "base",
      },
      { "sources/self.csv": `${selfCtrlCsv}\n` },
    );
    assert.notEqual(selfCtrlRun.exitCode, 0, "Python negative-control script must reject control_label == baseline_label");

    // MF #5b: Huge active_effect (1e12) must NEVER inflate abs_tol so control=0.1 strictly fails max_control_abs_effect=0.05!
    const hugeActiveCsv = [
      "arm,val",
      "base,0.000", "base,0.001", "base,-0.001", "base,0.0005", "base,-0.0005",
      "active,1000000000000.0", "active,1000000000001.0", "active,999999999999.0", "active,1000000000000.5", "active,999999999999.5",
      "ctrl,0.100", "ctrl,0.101", "ctrl,0.099", "ctrl,0.1005", "ctrl,0.0995",
    ].join("\n");
    const hugeActiveRun = runPythonScript(
      negScript,
      buildNegativeControlParams({
        input_csv: "sources/huge.csv",
        condition_column: "arm",
        value_column: "val",
        baseline_label: "base",
        active_label: "active",
        control_label: "ctrl",
        max_control_abs_effect: 0.05,
        max_control_ratio: 0.25,
      }) as unknown as Record<string, unknown>,
      { "sources/huge.csv": `${hugeActiveCsv}\n` },
    );
    assert.equal(hugeActiveRun.exitCode, 0, hugeActiveRun.stderr);
    assert.equal(hugeActiveRun.result.verdict, "fragile");
    assert.equal((hugeActiveRun.result.details as Record<string, unknown>).abs_threshold_passed, false);

    // SF Negative control report: alpha=0.02 -> 98% CI everywhere, and table means + zero_tol use strictly analyzed paired participants!
    const omittedExtremeRows = [
      "participant_id,arm,val",
      ...["P1", "P2", "P3", "P4", "P5"].flatMap((pid, idx) => [
        `${pid},base,${10.0 + idx * 0.1}`,
        `${pid},active,${20.0 + idx * 0.1}`,
        `${pid},ctrl,${10.01 + idx * 0.1}`,
      ]),
      // Omitted unpaired participants with extreme values that must NEVER distort analyzed means or zero_tol!
      "P_OMIT_BASE,base,1000000000000000000.0",
      "P_OMIT_ACT,active,9999.0",
      "P_OMIT_CTRL,ctrl,-9999.0",
    ];
    const alpha02Run = runPythonScript(
      negScript,
      buildNegativeControlParams({
        input_csv: "sources/alpha02.csv",
        condition_column: "arm",
        value_column: "val",
        baseline_label: "base",
        active_label: "active",
        control_label: "ctrl",
        unit_column: "participant_id",
        alpha: 0.02,
        max_control_abs_effect: 0.2,
      }) as unknown as Record<string, unknown>,
      { "sources/alpha02.csv": `${omittedExtremeRows.join("\n")}\n` },
    );
    assert.equal(alpha02Run.exitCode, 0, alpha02Run.stderr);
    assert.equal(alpha02Run.result.verdict, "supports");
    assert.match(String(alpha02Run.result.summary), /98% CI/);
    assert.doesNotMatch(String(alpha02Run.result.summary), /95% CI/);
    const alpha02Table = (alpha02Run.result.table as { rows: Array<Record<string, number | string>> }).rows;
    const baseRow = alpha02Table.find((r) => r.arm === "baseline")!;
    const actRow = alpha02Table.find((r) => r.arm === "active")!;
    const ctrlRow = alpha02Table.find((r) => r.arm === "control")!;
    assert.ok(Math.abs(Number(baseRow.mean) - 10.2) < 1e-9, `Expected analyzed baseline mean 10.2, got ${baseRow.mean}`);
    assert.ok(Math.abs(Number(actRow.mean) - 20.2) < 1e-9, `Expected analyzed active mean 20.2, got ${actRow.mean}`);
    assert.ok(Math.abs(Number(ctrlRow.mean) - 10.21) < 1e-9, `Expected analyzed control mean 10.21, got ${ctrlRow.mean}`);

    // MF #6: Exact duo counterexample for unequal cluster sizes at d = 1 vs d = 1e-14!
    // 8 per arm, 4 at +d and 4 at -d, 2 readings each except 1 +d and 1 -d in arm 1 with 1 reading each.
    const makeScaledClusterCsv = (d: number): string => {
      const lines = ["participant_id,arm,val"];
      // Arm A: 4 at +d (first has 1 reading, next 3 have 2 readings), 4 at -d (first has 1 reading, next 3 have 2 readings)
      for (let i = 0; i < 4; i += 1) {
        const reps = i === 0 ? 1 : 2;
        for (let r = 0; r < reps; r += 1) lines.push(`A_pos_${i},A,${d}`);
      }
      for (let i = 0; i < 4; i += 1) {
        const reps = i === 0 ? 1 : 2;
        for (let r = 0; r < reps; r += 1) lines.push(`A_neg_${i},A,${-d}`);
      }
      // Arm B: 4 at +d (2 readings each), 4 at -d (2 readings each)
      for (let i = 0; i < 4; i += 1) {
        lines.push(`B_pos_${i},B,${d}`);
        lines.push(`B_pos_${i},B,${d}`);
      }
      for (let i = 0; i < 4; i += 1) {
        lines.push(`B_neg_${i},B,${-d}`);
        lines.push(`B_neg_${i},B,${-d}`);
      }
      return `${lines.join("\n")}\n`;
    };
    const permUnscaled = runPythonScript(
      permScript,
      buildLabelPermutationParams({
        input_csv: "sources/cluster-1.csv",
        condition_column: "arm",
        value_column: "val",
        group_a: "A",
        group_b: "B",
        unit_column: "participant_id",
        claim_assertion: "effect",
        alpha: 0.05,
        n_permutations: 1000,
        seed: 42,
      }) as unknown as Record<string, unknown>,
      { "sources/cluster-1.csv": makeScaledClusterCsv(1) },
    );
    const permTiny = runPythonScript(
      permScript,
      buildLabelPermutationParams({
        input_csv: "sources/cluster-tiny.csv",
        condition_column: "arm",
        value_column: "val",
        group_a: "A",
        group_b: "B",
        unit_column: "participant_id",
        claim_assertion: "effect",
        alpha: 0.05,
        n_permutations: 1000,
        seed: 42,
      }) as unknown as Record<string, unknown>,
      { "sources/cluster-tiny.csv": makeScaledClusterCsv(1e-14) },
    );
    assert.equal(permUnscaled.exitCode, 0, permUnscaled.stderr);
    assert.equal(permTiny.exitCode, 0, permTiny.stderr);
    assert.equal(permUnscaled.result.verdict, "fragile");
    assert.equal(permTiny.result.verdict, "fragile");

    // MF #7a: Judge high precision on the tied pair's OWN values, NOT an unrelated 4th row with decimals!
    const mf7aCsv = [
      "patient_id,age,sbp,dbp",
      "P1,54,120,80",
      "P2,54,120,80",
      "P3,60,130,90",
      "P4,61.11,131.21,91.31",
    ].join("\n");
    const mf7aRun = runPythonScript(
      dupScript,
      buildDuplicateRowsParams({
        input_csv: "sources/mf7a.csv",
        id_column: "patient_id",
        value_columns: ["age", "sbp", "dbp"],
      }) as unknown as Record<string, unknown>,
      { "sources/mf7a.csv": `${mf7aCsv}\n` },
    );
    assert.equal(mf7aRun.exitCode, 0, mf7aRun.stderr);
    assert.equal(mf7aRun.result.verdict, "inconclusive");

    // MF #7b: Exclude design/factor columns (compound, dose, time) when judging distinct-ID ties!
    const mf7bCsv = [
      "sample_id,compound,dose,time,optical_density",
      "S1,A,0.25,1,0.05",
      "S2,A,0.25,1,0.05",
      "S3,B,1.25,2,0.12",
      "S4,C,2.25,3,0.17",
    ].join("\n");
    const mf7bRun = runPythonScript(
      dupScript,
      buildDuplicateRowsParams({
        input_csv: "sources/mf7b.csv",
        id_column: "sample_id",
        value_columns: ["optical_density"],
      }) as unknown as Record<string, unknown>,
      { "sources/mf7b.csv": `${mf7bCsv}\n` },
    );
    assert.equal(mf7bRun.exitCode, 0, mf7bRun.stderr);
    assert.equal(mf7bRun.result.verdict, "inconclusive");
  });

  test("Duo R4 regressions (MF #1 Python tabular parity, MF #8 active==control, MF #9 factor_columns vs glucose_level/time_to_event/dose_response, SF ID normalization warnings)", () => {
    const negScript = createNegativeControlScript();
    const permScript = createLabelPermutationScript();
    const dupScript = createDuplicateRowsScript();

    // MF #8: Negative control MUST reject control_label === active_label on same source across planner, builder, and Python!
    const sameArmCsv = [
      "arm,val",
      "base,10.0", "base,10.2", "base,9.8", "base,10.1",
      "active,20.0", "active,20.2", "active,19.8", "active,20.1",
    ].join("\n") + "\n";
    const sameArmPlan = planDeterministicBreakIts(
      {
        input_csv: "same.csv",
        value_column: "val",
        comparison: {
          kind: "two-group",
          condition_column: "arm",
          group_a: "active",
          group_b: "base",
          control_label: "active",
        },
      },
      profileCsvText("same.csv", sameArmCsv),
    );
    assert.equal(sameArmPlan.some((p) => p.kind === "negative-control"), false);
    assert.throws(
      () =>
        buildNegativeControlParams({
          input_csv: "sources/same.csv",
          condition_column: "arm",
          value_column: "val",
          baseline_label: "base",
          active_label: "active",
          control_label: "active",
        }),
      /must differ from active_label/i,
    );
    assert.throws(
      () =>
        buildNegativeControlParams({
          input_csv: "sources/same.csv",
          control_csv: "sources/same.csv",
          condition_column: "arm",
          value_column: "val",
          baseline_label: "base",
          active_label: "active",
          control_label: "active",
        }),
      /must differ from active_label/i,
    );
    const sameArmRun = runPythonScript(
      negScript,
      {
        input_csv: "sources/same.csv",
        condition_column: "arm",
        value_column: "val",
        baseline_label: "base",
        active_label: "active",
        control_label: "active",
      },
      { "sources/same.csv": sameArmCsv },
    );
    assert.notEqual(sameArmRun.exitCode, 0);
    assert.match(sameArmRun.stderr, /must differ from active_label/i);
    // Distinct control_csv file CAN still reuse label name "active" for its separate negative-control assay.
    assert.doesNotThrow(() =>
      buildNegativeControlParams({
        input_csv: "sources/active.csv",
        control_csv: "sources/neg-assay.csv",
        condition_column: "arm",
        value_column: "val",
        baseline_label: "base",
        active_label: "active",
        control_label: "active",
      }),
    );

    // MF #9a: Declared factor_columns ("pH", "salinity") + rounded response 0.05 -> "inconclusive" (NOT "fragile")!
    const factorCsv = [
      "sample_id,arm,pH,salinity,response",
      "S1,drug,7.25,35.12,0.05",
      "S2,drug,7.25,35.12,0.05",
      "S3,drug,6.85,32.45,0.12",
      "S4,placebo,7.55,36.78,0.19",
      "S5,placebo,7.15,34.21,0.23",
    ].join("\n") + "\n";
    const factorPlan = planDeterministicBreakIts(
      {
        input_csv: "factors.csv",
        value_column: "response",
        unit_column: "sample_id",
        group_columns: ["pH", "salinity"],
        comparison: { kind: "two-group", condition_column: "arm", group_a: "drug", group_b: "placebo" },
      },
      profileCsvText("factors.csv", factorCsv),
    );
    const dupPlanned = factorPlan.find((p) => p.kind === "duplicate-rows")!;
    assert.deepEqual(dupPlanned.params.factor_columns, ["pH", "salinity", "arm"]);
    const factorRun = runPythonScript(
      dupScript,
      buildDuplicateRowsParams({
        input_csv: "sources/factors.csv",
        id_column: "sample_id",
        value_columns: ["response"],
        factor_columns: ["pH", "salinity", "arm"],
      }) as unknown as Record<string, unknown>,
      { "sources/factors.csv": factorCsv },
    );
    assert.equal(factorRun.exitCode, 0, factorRun.stderr);
    assert.equal(factorRun.result.verdict, "inconclusive");

    // MF #9b: Copied measurement row across glucose_level, time_to_event, dose_response MUST return "fragile"!
    const measCopyCsv = [
      "sample_id,arm,glucose_level,time_to_event,dose_response",
      "S1,drug,124.73,48.29,0.84",
      "S2,drug,124.73,48.29,0.84",
      "S3,drug,118.41,52.17,0.71",
      "S4,placebo,96.12,31.64,0.22",
      "S5,placebo,102.88,39.05,0.35",
    ].join("\n") + "\n";
    const measCopyRun = runPythonScript(
      dupScript,
      buildDuplicateRowsParams({
        input_csv: "sources/meas.csv",
        id_column: "sample_id",
        value_columns: ["dose_response"],
      }) as unknown as Record<string, unknown>,
      { "sources/meas.csv": measCopyCsv },
    );
    assert.equal(measCopyRun.exitCode, 0, measCopyRun.stderr);
    assert.equal(measCopyRun.result.verdict, "fragile");

    // SF Normalization warning: Colliding raw IDs ("007" vs "7", "P12" vs "p12") emit warnings in
    // details.id_normalization_warnings and summary across duplicate-rows, label-permutation, and negative-control!
    const normWarnCsv = [
      "unit_id,arm,val",
      "007,base,10.0", "7,base,10.2", "P12,base,9.8", "p12,base,10.1", "P3,base,10.3", "P4,base,9.9",
      "007,active,20.0", "7,active,20.2", "P12,active,19.8", "p12,active,20.1", "P3,active,20.3", "P4,active,19.9",
      "007,ctrl,10.01", "7,ctrl,10.02", "P12,ctrl,9.99", "p12,ctrl,10.00", "P3,ctrl,10.01", "P4,ctrl,9.98",
    ].join("\n") + "\n";
    const dupWarnRun = runPythonScript(
      dupScript,
      buildDuplicateRowsParams({
        input_csv: "sources/norm.csv",
        id_column: "unit_id",
        condition_column: "arm",
        value_columns: ["val"],
      }) as unknown as Record<string, unknown>,
      { "sources/norm.csv": normWarnCsv },
    );
    assert.equal(dupWarnRun.exitCode, 0, dupWarnRun.stderr);
    assert.ok(Array.isArray((dupWarnRun.result.details as Record<string, unknown>).id_normalization_warnings));
    assert.match(String(dupWarnRun.result.summary), /Warning:.*collapse under normalization/i);

    const permWarnRun = runPythonScript(
      permScript,
      buildLabelPermutationParams({
        input_csv: "sources/norm.csv",
        condition_column: "arm",
        value_column: "val",
        unit_column: "unit_id",
        group_a: "active",
        group_b: "base",
        claim_assertion: "effect",
        n_permutations: 100,
        seed: 42,
      }) as unknown as Record<string, unknown>,
      { "sources/norm.csv": normWarnCsv },
    );
    assert.equal(permWarnRun.exitCode, 0, permWarnRun.stderr);
    assert.ok(Array.isArray((permWarnRun.result.details as Record<string, unknown>).id_normalization_warnings));
    assert.match(String(permWarnRun.result.summary), /Warning:.*collapse under normalization/i);

    const negWarnRun = runPythonScript(
      negScript,
      buildNegativeControlParams({
        input_csv: "sources/norm.csv",
        condition_column: "arm",
        value_column: "val",
        unit_column: "unit_id",
        baseline_label: "base",
        active_label: "active",
        control_label: "ctrl",
        max_control_abs_effect: 0.5,
      }) as unknown as Record<string, unknown>,
      { "sources/norm.csv": normWarnCsv },
    );
    assert.equal(negWarnRun.exitCode, 0, negWarnRun.stderr);
    assert.ok(Array.isArray((negWarnRun.result.details as Record<string, unknown>).id_normalization_warnings));
    assert.match(String(negWarnRun.result.summary), /Warning:.*collapse under normalization/i);

    // MF #1a, 1b, 1e, 1f, 1h Python parity in Break-It _read_delimited_rows:
    // (a) featureCounts `# Program:...` + TSV
    const fcTsv = [
      '# Program:featureCounts v2.0.1; Command:"featureCounts -o counts.txt"',
      "Geneid\tarm\tval",
      "G1\tctrl\t1.1", "G2\tctrl\t1.2", "G3\tctrl\t1.3", "G4\tctrl\t1.4",
      "G5\tdrug\t5.1", "G6\tdrug\t5.2", "G7\tdrug\t5.3", "G8\tdrug\t5.4",
    ].join("\n") + "\n";
    const fcRun = runPythonScript(
      dupScript,
      buildDuplicateRowsParams({ input_csv: "sources/fc.txt", id_column: "Geneid", value_columns: ["val"] }) as unknown as Record<string, unknown>,
      { "sources/fc.txt": fcTsv },
    );
    assert.equal(fcRun.exitCode, 0, fcRun.stderr);
    assert.equal(fcRun.result.verdict, "supports");

    // (b) R write.table row names -> `__row_name`
    const rRowTsv = [
      '"arm"\t"val"',
      '"G1"\t"ctrl"\t1.1', '"G2"\t"ctrl"\t1.2', '"G3"\t"ctrl"\t1.3', '"G4"\t"ctrl"\t1.4',
      '"G5"\t"drug"\t5.1', '"G6"\t"drug"\t5.2', '"G7"\t"drug"\t5.3', '"G8"\t"drug"\t5.4',
    ].join("\n") + "\n";
    const rRun = runPythonScript(
      dupScript,
      buildDuplicateRowsParams({ input_csv: "sources/r.tsv", id_column: "__row_name", value_columns: ["val"] }) as unknown as Record<string, unknown>,
      { "sources/r.tsv": rRowTsv },
    );
    assert.equal(rRun.exitCode, 0, rRun.stderr);
    assert.equal(rRun.result.verdict, "supports");

    // (h) Plate reader single title line
    const plateTsv = [
      "Plate Reader Export 2026",
      "Well,arm,OD600",
      "A1,ctrl,0.11", "A2,ctrl,0.12", "A3,drug,0.84", "A4,drug,0.89",
    ].join("\n") + "\n";
    const plateRun = runPythonScript(
      dupScript,
      buildDuplicateRowsParams({ input_csv: "sources/plate.csv", id_column: "Well", value_columns: ["OD600"] }) as unknown as Record<string, unknown>,
      { "sources/plate.csv": plateTsv },
    );
    assert.equal(plateRun.exitCode, 0, plateRun.stderr);
    assert.equal(plateRun.result.verdict, "supports");

    // (e) Windows-1252 CSV & (f) gzipped .tsv.gz directly on disk via Python!
    const binWorkDir = mkdtempSync(path.join(tmpdir(), "deep-dive-r4-pybin-"));
    try {
      mkdirSync(path.join(binWorkDir, "sources"), { recursive: true });
      mkdirSync(path.join(binWorkDir, "out-win"), { recursive: true });
      mkdirSync(path.join(binWorkDir, "out-gz"), { recursive: true });
      const winBytes = Buffer.concat([
        Buffer.from("Sample,Conc (", "ascii"),
        Buffer.from([0xb5]),
        Buffer.from("M)\nS1,10.1\nS2,20.2\nS3,30.3\nS4,40.4\n", "ascii"),
      ]);
      writeFileSync(path.join(binWorkDir, "sources", "win.csv"), winBytes);
      writeFileSync(path.join(binWorkDir, "sources", "counts.tsv.gz"), gzipSync(Buffer.from(fcTsv, "utf8")));
      writeFileSync(path.join(binWorkDir, "script.py"), dupScript, "utf8");
      writeFileSync(
        path.join(binWorkDir, "params-win.json"),
        JSON.stringify(buildDuplicateRowsParams({ input_csv: "sources/win.csv", id_column: "Sample", value_columns: ["Conc (µM)"] })),
        "utf8",
      );
      writeFileSync(
        path.join(binWorkDir, "params-gz.json"),
        JSON.stringify(buildDuplicateRowsParams({ input_csv: "sources/counts.tsv.gz", id_column: "Geneid", value_columns: ["val"] })),
        "utf8",
      );
      const winProc = spawnSync("python3", ["script.py", "--params", "params-win.json", "--out", "out-win"], { cwd: binWorkDir, encoding: "utf8" });
      assert.equal(winProc.status, 0, winProc.stderr);
      assert.equal(JSON.parse(readFileSync(path.join(binWorkDir, "out-win", "result.json"), "utf8")).verdict, "supports");
      const gzProc = spawnSync("python3", ["script.py", "--params", "params-gz.json", "--out", "out-gz"], { cwd: binWorkDir, encoding: "utf8" });
      assert.equal(gzProc.status, 0, gzProc.stderr);
      assert.equal(JSON.parse(readFileSync(path.join(binWorkDir, "out-gz", "result.json"), "utf8")).verdict, "supports");

      // Duo R5 SF: Python `#Header\tCol2` with text-only row 1 kept as header!
      const hashTextTsv = "#SampleID\tCohort\tOutcome\nS1\tA\tAlpha\nS2\tA\tBeta\nS3\tB\tGamma\nS4\tB\tDelta\n";
      const hashTextRun = runPythonScript(
        dupScript,
        buildDuplicateRowsParams({ input_csv: "sources/hash-text.tsv", id_column: "#SampleID", value_columns: ["Outcome"] }) as unknown as Record<string, unknown>,
        { "sources/hash-text.tsv": hashTextTsv },
      );
      assert.equal(hashTextRun.exitCode, 0, hashTextRun.stderr);
      assert.equal((hashTextRun.result.metrics as Record<string, unknown>).raw_row_count, 4);
      assert.equal(hashTextRun.result.verdict, "supports");
    } finally {
      rmSync(binWorkDir, { recursive: true, force: true });
    }
  });

  test("Duo R6 Must-Fix #5a & Should-Fix in Python Break-It: >128 MiB streaming .tsv.gz, gzip parity, zip-bomb rejection, #sample BLQ header, and unified row-width rejection", async () => {
    const workDir = mkdtempSync(path.join(tmpdir(), "deep-dive-r6-py-"));
    try {
      mkdirSync(path.join(workDir, "sources"), { recursive: true });
      const permScript = createLabelPermutationScript();
      const dupScript = createDuplicateRowsScript();

      // 1. Should-Fix: `#sample,group,value\nS1,A,BLQ\nS2,B,4\n...` keeps `#sample,group,value` as header!
      const blqHashCsv = [
        "#sample,group,value",
        "S1,A,BLQ",
        "S2,A,10.2",
        "S3,A,10.5",
        "S4,A,10.8",
        "S5,B,1.1",
        "S6,B,1.2",
        "S7,B,1.3",
        "S8,B,1.4",
      ].join("\n") + "\n";
      const blqRun = runPythonScript(
        dupScript,
        buildDuplicateRowsParams({ input_csv: "sources/blq-hash.csv", id_column: "#sample", value_columns: ["value"] }) as unknown as Record<string, unknown>,
        { "sources/blq-hash.csv": blqHashCsv },
      );
      assert.equal(blqRun.exitCode, 0, blqRun.stderr);
      assert.equal((blqRun.result.metrics as Record<string, unknown>).raw_row_count, 8);
      assert.equal(blqRun.result.verdict, "supports");

      // 2. Should-Fix: Unified row-width mismatch rejection in Python break-it!
      const raggedCsv = "arm,val\nA,10\nA,11\nB\nB,2\n";
      const raggedRun = runPythonScript(
        permScript,
        buildLabelPermutationParams({
          input_csv: "sources/ragged.csv",
          condition_column: "arm",
          value_column: "val",
          group_a: "A",
          group_b: "B",
        }) as unknown as Record<string, unknown>,
        { "sources/ragged.csv": raggedCsv },
      );
      assert.notEqual(raggedRun.exitCode, 0, "Python break-it must reject ragged row instead of silently padding");
      assert.match(raggedRun.stderr, /row 4 has 1 columns; expected 2/);

      // 3. MF #5a: Realistic .tsv.gz produces IDENTICAL verdict & metrics as uncompressed .tsv!
      const plainTsv = [
        "sample_id\tarm\tval",
        "S1\tctrl\t1.0", "S2\tctrl\t1.1", "S3\tctrl\t1.2", "S4\tctrl\t1.3",
        "S5\tdrug\t5.0", "S6\tdrug\t5.1", "S7\tdrug\t5.2", "S8\tdrug\t5.3",
      ].join("\n") + "\n";
      writeFileSync(path.join(workDir, "sources", "plain.tsv"), plainTsv, "utf8");
      writeFileSync(path.join(workDir, "sources", "compressed.tsv.gz"), gzipSync(Buffer.from(plainTsv, "utf8")));
      writeFileSync(path.join(workDir, "perm.py"), permScript, "utf8");
      writeFileSync(
        path.join(workDir, "params-plain.json"),
        JSON.stringify(buildLabelPermutationParams({ input_csv: "sources/plain.tsv", condition_column: "arm", value_column: "val", group_a: "drug", group_b: "ctrl", claim_assertion: "effect", seed: 42 })),
        "utf8",
      );
      writeFileSync(
        path.join(workDir, "params-gz.json"),
        JSON.stringify(buildLabelPermutationParams({ input_csv: "sources/compressed.tsv.gz", condition_column: "arm", value_column: "val", group_a: "drug", group_b: "ctrl", claim_assertion: "effect", seed: 42 })),
        "utf8",
      );
      mkdirSync(path.join(workDir, "out-plain"), { recursive: true });
      mkdirSync(path.join(workDir, "out-gz"), { recursive: true });
      const plainProc = spawnSync("python3", ["perm.py", "--params", "params-plain.json", "--out", "out-plain"], { cwd: workDir, encoding: "utf8" });
      const gzProc = spawnSync("python3", ["perm.py", "--params", "params-gz.json", "--out", "out-gz"], { cwd: workDir, encoding: "utf8" });
      assert.equal(plainProc.status, 0, plainProc.stderr);
      assert.equal(gzProc.status, 0, gzProc.stderr);
      const plainRes = JSON.parse(readFileSync(path.join(workDir, "out-plain", "result.json"), "utf8")) as Record<string, unknown>;
      const gzRes = JSON.parse(readFileSync(path.join(workDir, "out-gz", "result.json"), "utf8")) as Record<string, unknown>;
      assert.deepEqual(gzRes, plainRes);

      // 4. MF #5a: High-ratio zip-bomb .tsv.gz (>16 MiB, ratio >100x) is rejected cleanly by Python break-it!
      const bombPath = path.join(workDir, "sources", "bomb.tsv.gz");
      await new Promise<void>((resolve, reject) => {
        const out = createWriteStream(bombPath);
        const gz = createGzip({ level: 9 });
        gz.pipe(out);
        out.on("finish", resolve);
        out.on("error", reject);
        gz.on("error", reject);
        gz.write("arm\tval\n");
        const block = "ctrl\t1.00000000000000000000000000000000000000000000000000\n".repeat(4096);
        for (let i = 0; i < 90; i += 1) {
          gz.write(block);
        }
        gz.end();
      });
      writeFileSync(
        path.join(workDir, "params-bomb.json"),
        JSON.stringify(buildLabelPermutationParams({ input_csv: "sources/bomb.tsv.gz", condition_column: "arm", value_column: "val", group_a: "drug", group_b: "ctrl", claim_assertion: "effect" })),
        "utf8",
      );
      mkdirSync(path.join(workDir, "out-bomb"), { recursive: true });
      const bombProc = spawnSync("python3", ["perm.py", "--params", "params-bomb.json", "--out", "out-bomb"], { cwd: workDir, encoding: "utf8" });
      assert.notEqual(bombProc.status, 0, "Python break-it must reject high-ratio gzip bomb");
      assert.match(bombProc.stderr, /suspected decompression bomb/i);
      assert.match(bombProc.stderr, /100x limit above 16 MiB/i);
      assert.match(bombProc.stderr, /supply the uncompressed table instead/i);

      // 5. MF #5a: Valid low-compressibility .tsv.gz exceeding 128 MiB uncompressed (~132 MiB) streams cleanly in Python break-it!
      const bigGzPath = path.join(workDir, "sources", "big-132mb.tsv.gz");
      const targetBytes = 132 * 1024 * 1024;
      let writtenBytes = 0;
      let rowNum = 0;
      const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
      let prng = 0x243f6a88;
      const makeChunk = (len: number): string => {
        const chars = new Array<string>(len);
        for (let i = 0; i < len; i += 1) {
          prng = (Math.imul(prng, 1664525) + 1013904223) >>> 0;
          chars[i] = alpha[prng % alpha.length]!;
        }
        return chars.join("");
      };
      const pool = Array.from({ length: 256 }, () => makeChunk(16 * 1024));
      await new Promise<void>((resolve, reject) => {
        const out = createWriteStream(bigGzPath);
        const gz = createGzip({ level: 1 });
        gz.pipe(out);
        out.on("finish", resolve);
        out.on("error", reject);
        gz.on("error", reject);
        const hdr = "sample_id\tarm\tval\tpayload\n";
        gz.write(hdr);
        writtenBytes += hdr.length;
        const pump = () => {
          while (writtenBytes < targetBytes) {
            const p1 = pool[rowNum % pool.length]!;
            const p2 = pool[(rowNum * 7 + 13) % pool.length]!;
            const mix = p1.slice(0, 8192) + p2.slice(8192);
            const arm = rowNum % 2 === 0 ? "ctrl" : "drug";
            const val = arm === "ctrl" ? 1.0 + (rowNum % 5) * 0.1 : 5.0 + (rowNum % 5) * 0.1;
            const line = `S${rowNum}\t${arm}\t${val.toFixed(1)}\t${mix}\n`;
            rowNum += 1;
            writtenBytes += line.length;
            if (!gz.write(line)) {
              gz.once("drain", pump);
              return;
            }
          }
          gz.end();
        };
        pump();
      });
      assert.ok(writtenBytes > 128 * 1024 * 1024);
      writeFileSync(
        path.join(workDir, "params-big.json"),
        JSON.stringify(buildLabelPermutationParams({ input_csv: "sources/big-132mb.tsv.gz", condition_column: "arm", value_column: "val", group_a: "drug", group_b: "ctrl", claim_assertion: "effect", n_permutations: 100, seed: 42 })),
        "utf8",
      );
      mkdirSync(path.join(workDir, "out-big"), { recursive: true });
      const bigProc = spawnSync("python3", ["perm.py", "--params", "params-big.json", "--out", "out-big"], { cwd: workDir, encoding: "utf8" });
      assert.equal(bigProc.status, 0, `Expected >128 MiB streaming .tsv.gz to pass Python break-it:\n${bigProc.stderr}`);
      const bigRes = JSON.parse(readFileSync(path.join(workDir, "out-big", "result.json"), "utf8")) as {
        verdict: string;
        metrics: { n_a: number; n_b: number };
      };
      assert.equal(bigRes.verdict, "supports");
      assert.equal(bigRes.metrics.n_a + bigRes.metrics.n_b, rowNum);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("Duo R7 Must-Fix #3: multiline quoted TSV cell crossing 256 KiB chunk boundary stays 6 rows (inconclusive, min p=0.10) in both .tsv and .tsv.gz, and unclosed quoted TSV fails explicitly", async () => {
    const workDir = mkdtempSync(path.join(tmpdir(), "deep-dive-v2-r7-mf3-"));
    try {
      mkdirSync(path.join(workDir, "sources"), { recursive: true });
      const permScript = createLabelPermutationScript();
      writeFileSync(path.join(workDir, "perm.py"), permScript, "utf8");

      // Exact Astra counterexample: 6 real samples (A1-A3 drug, A4-A6 ctrl) + a 300,000-char quoted cell
      // crossing the 256 KiB streaming chunk boundary with an embedded "\nA7\tctrl\t3\ttext" and escaped "".
      const hugeNote = `${"x".repeat(300_000)}""escaped""\nA7\tctrl\t3\ttext`;
      const tsvContent = [
        "sample_id\tarm\tvalue\tnote",
        `A1\tdrug\t9\t"${hugeNote}"`,
        "A2\tdrug\t10\tok",
        "A3\tdrug\t11\tok",
        "A4\tctrl\t0\tok",
        "A5\tctrl\t1\tok",
        "A6\tctrl\t2\tok",
        "",
      ].join("\n");

      const plainPath = path.join(workDir, "sources", "a.tsv");
      const gzPath = path.join(workDir, "sources", "a.tsv.gz");
      writeFileSync(plainPath, tsvContent, "utf8");
      writeFileSync(gzPath, gzipSync(Buffer.from(tsvContent, "utf8")));

      for (const [label, relPath, absPath] of [
        ["plain", "sources/a.tsv", plainPath],
        ["gzip", "sources/a.tsv.gz", gzPath],
      ] as const) {
        const [profile, streamingProfile, streamedCount, dataUnit] = await Promise.all([
          profileCsvFile(absPath, path.basename(absPath)),
          profileCsvFileStreaming(absPath, path.basename(absPath)),
          countCsvDataRowsStreaming(absPath),
          extractCsvDataUnit(absPath, { sampleIdColumn: "sample_id", sourceFile: path.basename(absPath) }),
        ]);

        assert.equal(profile.rowCount, 6, `${label}: profileCsvFile must report exactly 6 rows`);
        assert.equal(streamingProfile.rowCount, 6, `${label}: profileCsvFileStreaming must report exactly 6 rows`);
        assert.equal(streamedCount, 6, `${label}: countCsvDataRowsStreaming must report exactly 6 rows`);
        assert.deepEqual(
          dataUnit.unitIds,
          ["A1", "A2", "A3", "A4", "A5", "A6"],
          `${label}: extractCsvDataUnit must report only A1..A6 (no fake A7)`,
        );

        const paramsPath = path.join(workDir, `params-${label}.json`);
        const outDir = path.join(workDir, `out-${label}`);
        mkdirSync(outDir, { recursive: true });
        writeFileSync(
          paramsPath,
          JSON.stringify(
            buildLabelPermutationParams({
              input_csv: relPath,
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
        assert.equal(proc.status, 0, `${label}: label-permutation failed:\n${proc.stderr}`);
        const res = JSON.parse(readFileSync(path.join(outDir, "result.json"), "utf8")) as {
          verdict: string;
          metrics: { n_a: number; n_b: number; min_achievable_p?: number };
          details?: { min_achievable_p?: number };
        };
        assert.equal(res.metrics.n_a + res.metrics.n_b, 6, `${label}: n_samples must equal 6`);
        assert.equal(res.metrics.n_a, 3, `${label}: n_a must equal 3`);
        assert.equal(res.metrics.n_b, 3, `${label}: n_b must equal 3`);
        const minP = res.metrics.min_achievable_p ?? res.details?.min_achievable_p;
        assert.ok(minP !== undefined && Math.abs(minP - 0.1) < 1e-12, `${label}: min achievable p must be 0.10, got ${minP}`);
        assert.equal(res.verdict, "inconclusive", `${label}: 3-vs-3 permutation must be inconclusive, NOT supports`);
      }

      // Unclosed quoted field at EOF must raise an explicit parse error in BOTH TS and Python (never fabricate A7!).
      const unclosedTsv = [
        "sample_id\tarm\tvalue\tnote",
        `A1\tdrug\t9\t"${"x".repeat(300_000)}\nA7\tctrl\t3\ttext`,
        "A2\tdrug\t10\tok",
        "",
      ].join("\n");
      const unclosedPath = path.join(workDir, "sources", "unclosed.tsv");
      writeFileSync(unclosedPath, unclosedTsv, "utf8");
      await assert.rejects(() => profileCsvFile(unclosedPath), /unclosed quoted field \(row 2\)/i);
      await assert.rejects(() => profileCsvFileStreaming(unclosedPath), /unclosed quoted field \(row 2\)/i);
      await assert.rejects(() => countCsvDataRowsStreaming(unclosedPath), /unclosed quoted field \(row 2\)/i);
      await assert.rejects(() => extractCsvDataUnit(unclosedPath, { sampleIdColumn: "sample_id" }), /unclosed quoted field \(row 2\)/i);

      const unclosedParamsPath = path.join(workDir, "params-unclosed.json");
      const unclosedOutDir = path.join(workDir, "out-unclosed");
      mkdirSync(unclosedOutDir, { recursive: true });
      writeFileSync(
        unclosedParamsPath,
        JSON.stringify(
          buildLabelPermutationParams({
            input_csv: "sources/unclosed.tsv",
            condition_column: "arm",
            value_column: "value",
            group_a: "drug",
            group_b: "ctrl",
            claim_assertion: "effect",
          }),
        ),
        "utf8",
      );
      const unclosedProc = spawnSync("python3", ["perm.py", "--params", unclosedParamsPath, "--out", unclosedOutDir], {
        cwd: workDir,
        encoding: "utf8",
        timeout: 20_000,
      });
      assert.notEqual(unclosedProc.status, 0, "Python must reject unclosed quoted TSV field explicitly");
      assert.match(unclosedProc.stderr, /unclosed quoted field \(row 2\)/i);

      // Fable Must-Fix #1 Python parity: CSV with question-mark header ("Passed QC?") runs cleanly in Break-It!
      const qcCsv = [
        "sample_id,arm,value,Passed QC?",
        "S1,ctrl,1.0,yes",
        "S2,ctrl,1.2,yes",
        "S3,ctrl,1.1,yes",
        "S4,drug,8.0,yes",
        "S5,drug,8.2,yes",
        "S6,drug,8.4,no",
        "",
      ].join("\n");
      const qcPath = path.join(workDir, "sources", "qc-question.csv");
      writeFileSync(qcPath, qcCsv, "utf8");
      const qcParamsPath = path.join(workDir, "params-qc.json");
      const qcOutDir = path.join(workDir, "out-qc");
      mkdirSync(qcOutDir, { recursive: true });
      writeFileSync(
        qcParamsPath,
        JSON.stringify(
          buildLabelPermutationParams({
            input_csv: "sources/qc-question.csv",
            condition_column: "arm",
            value_column: "value",
            group_a: "drug",
            group_b: "ctrl",
            claim_assertion: "effect",
          }),
        ),
        "utf8",
      );
      const qcProc = spawnSync("python3", ["perm.py", "--params", qcParamsPath, "--out", qcOutDir], {
        cwd: workDir,
        encoding: "utf8",
        timeout: 20_000,
      });
      assert.equal(qcProc.status, 0, `Python Break-It must accept "Passed QC?" CSV header: ${qcProc.stderr}`);

      // Fable S1: _parse_delimited_records ending inside an open quote must raise ValueError("unclosed quoted field (row N)"), never NameError.
      const pyParseCheck = spawnSync(
        "python3",
        [
          "-c",
          [
            "import importlib.util, sys",
            "spec = importlib.util.spec_from_file_location('perm_mod', sys.argv[1])",
            "mod = importlib.util.module_from_spec(spec)",
            "spec.loader.exec_module(mod)",
            "for sample in ('a,b\\n1,\"unclosed', 'a,b\\n1,\"'):",
            "    try:",
            "        mod._parse_delimited_records(sample, ',')",
            "        print('UNEXPECTED_SUCCESS')",
            "    except ValueError as e:",
            "        print('VALUE_ERROR:', str(e))",
          ].join("\n"),
          path.join(workDir, "perm.py"),
        ],
        { cwd: workDir, encoding: "utf8", timeout: 10_000 },
      );
      assert.equal(pyParseCheck.status, 0, pyParseCheck.stderr);
      assert.deepEqual(
        pyParseCheck.stdout.trim().split(/\r?\n/),
        ["VALUE_ERROR: unclosed quoted field (row 2)", "VALUE_ERROR: unclosed quoted field (row 2)"],
      );
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("Sweep 1 table-reader parity regressions: TSV fast path (\\t\\t & \\u2028), TSV sniffers, streaming CSV quotes, post-quote spaces & quoted empty row, plate title, # SampleID None, and numeric hasRepeatedValues", async () => {
    const workDir = mkdtempSync(path.join(tmpdir(), "deep-dive-v2-sweep1-"));
    try {
      mkdirSync(path.join(workDir, "sources"), { recursive: true });
      const dupScript = createDuplicateRowsScript();

      // 1. Python fast path preserves multi-column all-empty `\t\t` rows and does NOT split on `\u2028` / `\x0c`.
      const fastPathTsv = [
        "sample_id\tdesc\tval",
        "S1\talpha\u2028beta\t1.0",
        "\t\t",
        "S2\tgamma\x0cdelta\t2.0",
        "S3\teps\t3.0",
        "",
      ].join("\n");
      const fastPathFile = path.join(workDir, "sources", "fast-path.tsv");
      writeFileSync(fastPathFile, fastPathTsv, "utf8");
      const [fpProf, fpStreamProf, fpCount, fpUnit] = await Promise.all([
        profileCsvFile(fastPathFile, "fast-path.tsv"),
        profileCsvFileStreaming(fastPathFile, "fast-path.tsv"),
        countCsvDataRowsStreaming(fastPathFile),
        extractCsvDataUnit(fastPathFile, { sampleIdColumn: "sample_id", sourceFile: "fast-path.tsv" }),
      ]);
      assert.equal(fpProf.rowCount, 4);
      assert.equal(fpStreamProf.rowCount, 4);
      assert.equal(fpCount, 4);
      assert.deepEqual(fpUnit.unitIds, ["S1", "S2", "S3"]);
      assert.equal(fpUnit.hasMissingUnitIds, true);
      assert.equal(
        Object.values(fpUnit.rowFingerprintCounts).reduce((a, b) => a + b, 0),
        4,
      );
      // Python preserves the all-empty `\t\t` row (so duplicate-rows detects the empty identifier instead of silently dropping the row)
      const fpPyEmptyId = runPythonScript(
        dupScript,
        buildDuplicateRowsParams({ input_csv: "sources/fast-path.tsv", id_column: "sample_id", value_columns: ["val"] }) as unknown as Record<string, unknown>,
        { "sources/fast-path.tsv": fastPathTsv },
      );
      assert.notEqual(fpPyEmptyId.exitCode, 0, "Python must preserve \\t\\t row rather than silently dropping it");
      assert.match(fpPyEmptyId.stderr, /empty identifier in id_column 'sample_id'/);

      // And Python preserves `\u2028` / `\x0c` inside unquoted TSV cells without splitting rows (matching TS)
      const unicodeBreakTsv = [
        "sample_id\tdesc\tval",
        "S1\talpha\u2028beta\t1.0",
        "S2\tgamma\x0cdelta\t2.0",
        "S3\teps\u2029zeta\t3.0",
        "",
      ].join("\n");
      const fpPyUnicode = runPythonScript(
        dupScript,
        buildDuplicateRowsParams({ input_csv: "sources/unicode-breaks.tsv", id_column: "sample_id", value_columns: ["val"] }) as unknown as Record<string, unknown>,
        { "sources/unicode-breaks.tsv": unicodeBreakTsv },
      );
      assert.equal(fpPyUnicode.exitCode, 0, fpPyUnicode.stderr);
      assert.equal((fpPyUnicode.result.metrics as Record<string, unknown>).raw_row_count, 3);

      // 2. Sniffers do NOT enter inQuotes after `,` or `;` inside unquoted TSV cells (including truncated >64 KiB prefix & R-row-name variant).
      const bigPadding = "x".repeat(3000);
      const unquotedCommaQuoteRows = [
        "sample_id\tdesc\tvalue",
        `S1\tref,"5-prime\t1.5`,
        `S2\tref2; "3-prime\t2.5`,
        ...Array.from({ length: 28 }, (_, idx) => `S${idx + 3}\t${bigPadding}\t${(idx + 3).toFixed(1)}`),
        "",
      ].join("\n");
      assert.ok(unquotedCommaQuoteRows.length > 70 * 1024, "Fixture must exceed 64 KiB to exercise truncated sniffing");
      const sniffTsvPath = path.join(workDir, "sources", "comma-quote.tsv");
      writeFileSync(sniffTsvPath, unquotedCommaQuoteRows, "utf8");
      const layoutTrunc = detectTabularLayout(unquotedCommaQuoteRows.slice(0, 64 * 1024), "comma-quote.txt", undefined, {
        wasTruncated: true,
      });
      assert.equal(layoutTrunc.delimiter, "\t");
      assert.equal(layoutTrunc.dataCols, 3);
      const [sniffProf, sniffStreamProf, sniffUnit] = await Promise.all([
        profileCsvFile(sniffTsvPath, "comma-quote.txt"),
        profileCsvFileStreaming(sniffTsvPath, "comma-quote.txt"),
        extractCsvDataUnit(sniffTsvPath, { sampleIdColumn: "sample_id", sourceFile: "comma-quote.txt" }),
      ]);
      assert.equal(sniffProf.delimiter, "\t");
      assert.equal(sniffProf.rowCount, 30);
      assert.equal(sniffStreamProf.rowCount, 30);
      assert.equal(sniffUnit.unitIds.length, 30);
      const sniffPy = runPythonScript(
        dupScript,
        buildDuplicateRowsParams({ input_csv: "sources/comma-quote.txt", id_column: "sample_id", value_columns: ["value"] }) as unknown as Record<string, unknown>,
        { "sources/comma-quote.txt": unquotedCommaQuoteRows },
      );
      assert.equal(sniffPy.exitCode, 0, sniffPy.stderr);
      assert.equal((sniffPy.result.metrics as Record<string, unknown>).raw_row_count, 30);

      const rRowCommaQuoteTsv = [
        `"desc"\t"value"`,
        `"S1"\tref,"5-prime\t1.5`,
        `"S2"\tok\t2.5`,
        `"S3"\tok\t3.5`,
        `"S4"\tok\t4.5`,
        "",
      ].join("\n");
      const rRowLayout = detectTabularLayout(rRowCommaQuoteTsv, "r-comma-quote.txt");
      assert.equal(rRowLayout.delimiter, "\t");
      assert.equal(rRowLayout.hasRRowNames, true);
      const rRowPy = runPythonScript(
        dupScript,
        buildDuplicateRowsParams({ input_csv: "sources/r-comma-quote.txt", id_column: "__row_name", value_columns: ["value"] }) as unknown as Record<string, unknown>,
        { "sources/r-comma-quote.txt": rRowCommaQuoteTsv },
      );
      assert.equal(rRowPy.exitCode, 0, rRowPy.stderr);
      assert.equal((rRowPy.result.metrics as Record<string, unknown>).raw_row_count, 4);

      // 3. Streaming CSV parsers reject mid-field bare `"` and trailing garbage after closing quote past the 30-row sniff window (plain vs .gz parity).
      const clean35Rows = [
        "sample_id,note,val",
        ...Array.from({ length: 35 }, (_, idx) => `S${idx + 1},ok,${idx + 1}`),
      ];
      for (const [label, badRow, errRe] of [
        ["midfield-quote", 'S36,5" tube,36', /unexpected quote inside unquoted field/i],
        ["trailing-garbage", 'S36,"foo"bar,36', /after closing quote/i],
      ] as const) {
        const badCsv = [...clean35Rows, badRow, ""].join("\n");
        const plainPath = path.join(workDir, "sources", `${label}.csv`);
        const gzPath = path.join(workDir, "sources", `${label}.csv.gz`);
        writeFileSync(plainPath, badCsv, "utf8");
        writeFileSync(gzPath, gzipSync(Buffer.from(badCsv, "utf8")));
        for (const target of [plainPath, gzPath]) {
          await assert.rejects(() => profileCsvFile(target), errRe, `${label} ${path.basename(target)} profileCsvFile`);
          await assert.rejects(() => profileCsvFileStreaming(target), errRe, `${label} ${path.basename(target)} profileCsvFileStreaming`);
          await assert.rejects(() => countCsvDataRowsStreaming(target), errRe, `${label} ${path.basename(target)} countCsvDataRowsStreaming`);
          await assert.rejects(() => extractCsvDataUnit(target), errRe, `${label} ${path.basename(target)} extractCsvDataUnit`);
        }
        const badPy = runPythonScript(
          dupScript,
          buildDuplicateRowsParams({ input_csv: `sources/${label}.csv`, id_column: "sample_id", value_columns: ["val"] }) as unknown as Record<string, unknown>,
          { [`sources/${label}.csv`]: badCsv },
        );
        assert.notEqual(badPy.exitCode, 0, `${label}: Python must reject malformed CSV row 36`);
        assert.match(badPy.stderr, errRe);
      }

      // 4. TS vs Python parity on (a) spaces after closing quote in CSV and (b) single-column quoted empty row `""` in multi-column TSV/CSV.
      const postQuoteSpaceCsv = [
        "sample_id,arm,val",
        '"S1" ,ctrl,1.1',
        '"S2" ,ctrl,1.2',
        '"S3" ,drug,5.1',
        '"S4" ,drug,5.2',
        "",
      ].join("\n");
      const postQuoteSpacePath = path.join(workDir, "sources", "post-quote-space.csv");
      writeFileSync(postQuoteSpacePath, postQuoteSpaceCsv, "utf8");
      const [pqsProf, pqsUnit] = await Promise.all([
        profileCsvFile(postQuoteSpacePath),
        extractCsvDataUnit(postQuoteSpacePath, { sampleIdColumn: "sample_id" }),
      ]);
      assert.equal(pqsProf.rowCount, 4);
      assert.deepEqual(pqsUnit.unitIds, ["S1", "S2", "S3", "S4"]);
      const pqsPy = runPythonScript(
        dupScript,
        buildDuplicateRowsParams({ input_csv: "sources/post-quote-space.csv", id_column: "sample_id", value_columns: ["val"] }) as unknown as Record<string, unknown>,
        { "sources/post-quote-space.csv": postQuoteSpaceCsv },
      );
      assert.equal(pqsPy.exitCode, 0, pqsPy.stderr);
      assert.equal((pqsPy.result.metrics as Record<string, unknown>).raw_row_count, 4);

      for (const [ext, content] of [
        ["tsv", 'sample_id\tval\nS1\t1.0\n""\nS2\t2.0\n'],
        ["csv", 'sample_id,val\nS1,1.0\n""\nS2,2.0\n'],
      ] as const) {
        const quotedBlankPath = path.join(workDir, "sources", `quoted-blank.${ext}`);
        writeFileSync(quotedBlankPath, content, "utf8");
        await assert.rejects(() => profileCsvFile(quotedBlankPath), /row 3 has 1 columns; expected 2/);
        await assert.rejects(() => profileCsvFileStreaming(quotedBlankPath), /row 3 has 1 columns; expected 2/);
        await assert.rejects(() => extractCsvDataUnit(quotedBlankPath), /row 3 has 1 columns; expected 2/);
        const qbPy = runPythonScript(
          dupScript,
          buildDuplicateRowsParams({ input_csv: `sources/quoted-blank.${ext}`, id_column: "sample_id", value_columns: ["val"] }) as unknown as Record<string, unknown>,
          { [`sources/quoted-blank.${ext}`]: content },
        );
        assert.notEqual(qbPy.exitCode, 0, `Python must reject single-column "" row in 2-col ${ext}`);
        assert.match(qbPy.stderr, /row 3 has 1 columns; expected 2/);
      }

      // 5. Plate-reader title line detection parity on non-numeric tables with abbreviated headers (`Sample No.,Group,Label`).
      const plateNonNumCsv = [
        "Plate Reader Export 2026",
        "Sample No.,Group,Label",
        "S1,Ctrl,Alpha",
        "S2,Drug,Beta",
        "S3,Drug,Gamma",
        "",
      ].join("\n");
      const plateLayout = detectTabularLayout(plateNonNumCsv, "plate-cat.csv");
      assert.equal(plateLayout.skippedPreambleLines, 1);
      assert.equal(plateLayout.delimiter, ",");
      const plateProf = profileCsvText("plate-cat.csv", plateNonNumCsv);
      assert.deepEqual(
        plateProf.columns.map((c) => c.name),
        ["Sample No.", "Group", "Label"],
      );
      assert.equal(plateProf.rowCount, 3);
      const platePy = runPythonScript(
        dupScript,
        buildDuplicateRowsParams({ input_csv: "sources/plate-cat.csv", id_column: "Sample No.", value_columns: ["Label"] }) as unknown as Record<string, unknown>,
        { "sources/plate-cat.csv": plateNonNumCsv },
      );
      assert.equal(platePy.exitCode, 0, platePy.stderr);
      assert.equal((platePy.result.metrics as Record<string, unknown>).raw_row_count, 3);

      // 7. `# SampleID` header followed by row 1 with `"None"` and numeric row 2 stays header in both TS and Python.
      const hashNoneTsv = [
        "# SampleID\tGroup\tValue",
        "S1\tControl\tNone",
        "S2\tTreatment\t1.5",
        "S3\tControl\t2.3",
        "",
      ].join("\n");
      const hashNoneLayout = detectTabularLayout(hashNoneTsv, "hash-none.tsv");
      assert.equal(hashNoneLayout.skippedPreambleLines, 0);
      assert.equal(hashNoneLayout.bodyStartOffset, 0);
      const hashNoneProf = profileCsvText("hash-none.tsv", hashNoneTsv);
      assert.deepEqual(
        hashNoneProf.columns.map((c) => c.name),
        ["# SampleID", "Group", "Value"],
      );
      assert.equal(hashNoneProf.rowCount, 3);
      const hashNonePy = runPythonScript(
        dupScript,
        buildDuplicateRowsParams({ input_csv: "sources/hash-none.tsv", id_column: "# SampleID", value_columns: ["Value"] }) as unknown as Record<string, unknown>,
        { "sources/hash-none.tsv": hashNoneTsv },
      );
      assert.equal(hashNonePy.exitCode, 0, hashNonePy.stderr);
      assert.equal((hashNonePy.result.metrics as Record<string, unknown>).raw_row_count, 3);

      // 8. `hasRepeatedValues` excludes `"None"` repeats on pure-numeric columns while keeping real repeats and categorical `"None"` repeats.
      const noneIdCsv = "id,arm,val\n101,A,1.0\n102,B,2.0\nNone,None,3.0\nNone,None,4.0\n";
      const nonePlainPath = path.join(workDir, "sources", "none-id.csv");
      const noneGzPath = path.join(workDir, "sources", "none-id.csv.gz");
      writeFileSync(nonePlainPath, noneIdCsv, "utf8");
      writeFileSync(noneGzPath, gzipSync(Buffer.from(noneIdCsv, "utf8")));
      const [noneTextProf, nonePlainProf, noneGzProf] = await Promise.all([
        Promise.resolve(profileCsvText("none-id.csv", noneIdCsv)),
        profileCsvFile(nonePlainPath, "none-id.csv"),
        profileCsvFile(noneGzPath, "none-id.csv.gz"),
      ]);
      for (const [label, prof] of [
        ["text", noneTextProf],
        ["plain", nonePlainProf],
        ["gz", noneGzProf],
      ] as const) {
        const idCol = prof.columns.find((c) => c.name === "id")!;
        const armCol = prof.columns.find((c) => c.name === "arm")!;
        assert.equal(idCol.hasRepeatedValues, false, `${label}: pure-numeric id with repeated None must have hasRepeatedValues=false`);
        assert.equal(armCol.hasRepeatedValues, true, `${label}: categorical arm with repeated None must keep hasRepeatedValues=true`);
      }

      // Streaming capped edge case: repeated `"None"` BEFORE cap must NOT mask a late numeric duplicate AFTER cap,
      // and repeated `"None"` with all unique numeric IDs past cap must still report `hasRepeatedValues === false`.
      const cappedUniqueCsv = [
        "id,val",
        "None,1.0",
        "None,2.0",
        ...Array.from({ length: 30 }, (_, i) => `${1000 + i},${i + 3}.0`),
        "",
      ].join("\n");
      const cappedDupCsv = `${cappedUniqueCsv}1000,99.0\n`;
      const cappedUniquePath = path.join(workDir, "sources", "capped-none-unique.csv");
      const cappedDupPath = path.join(workDir, "sources", "capped-none-dup.csv");
      writeFileSync(cappedUniquePath, cappedUniqueCsv, "utf8");
      writeFileSync(cappedDupPath, cappedDupCsv, "utf8");
      const cappedUniqueProf = await profileCsvFileStreaming(cappedUniquePath, "capped-none-unique.csv", ",", {
        distinctCap: 25,
      });
      const cappedDupProf = await profileCsvFileStreaming(cappedDupPath, "capped-none-dup.csv", ",", {
        distinctCap: 25,
      });
      assert.equal(cappedUniqueProf.columns[0]!.hasRepeatedValues, false);
      assert.equal(cappedDupProf.columns[0]!.hasRepeatedValues, true);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("R9 regressions: TSV comma-in-cell & 1-col R row names, 256 KiB .csv.gz + explicit layout params, categorical plate classification, and subgroup-reversal < 2 usable strata", async () => {
    const workDir = mkdtempSync(path.join(tmpdir(), "deep-dive-v2-r9-"));
    try {
      mkdirSync(path.join(workDir, "sources"), { recursive: true });
      const dupScript = createDuplicateRowsScript();

      // 1a-i: Comma-inside-TSV must keep row 0 (sample_id\tmarkers) instead of skipping it as a plate-reader title.
      const commaInTsv = [
        "sample_id\tmarkers",
        "S1\tTP53,EGFR,MYC",
        "S2\tTP53,FOS,AKT1",
        "S3\tMYC,CDK2,AKT2",
        "",
      ].join("\n");
      const commaInTsvPath = path.join(workDir, "sources", "markers.tsv");
      writeFileSync(commaInTsvPath, commaInTsv, "utf8");
      const [commaTsvProf, commaTsvUnit] = await Promise.all([
        profileCsvFile(commaInTsvPath, "markers.txt"),
        extractCsvDataUnit(commaInTsvPath, { sampleIdColumn: "sample_id", sourceFile: "markers.txt" }),
      ]);
      assert.equal(commaTsvProf.delimiter, "\t");
      assert.deepEqual(commaTsvProf.columns.map((c) => c.name), ["sample_id", "markers"]);
      assert.equal(commaTsvProf.rowCount, 3);
      assert.deepEqual(commaTsvUnit.unitIds, ["S1", "S2", "S3"]);
      const commaTsvPy = runPythonScript(
        dupScript,
        buildDuplicateRowsParams({
          input_csv: "sources/markers.txt",
          id_column: "sample_id",
          value_columns: ["markers"],
        }) as unknown as Record<string, unknown>,
        { "sources/markers.txt": commaInTsv },
      );
      assert.equal(commaTsvPy.exitCode, 0, commaTsvPy.stderr);
      assert.equal((commaTsvPy.result.metrics as Record<string, unknown>).raw_row_count, 3);
      assert.equal((commaTsvPy.result.metrics as Record<string, unknown>).unique_id_count, 3);

      // 1a-ii: One-column R write.table with NA in row 1 keeps "value" as header and GeneA..GeneC as __row_name.
      const oneColRTable = [
        '"value"',
        '"GeneA"\tNA',
        '"GeneB"\t8',
        '"GeneC"\t12',
        "",
      ].join("\n");
      const oneColRPath = path.join(workDir, "sources", "one-col-r.tsv");
      writeFileSync(oneColRPath, oneColRTable, "utf8");
      const [oneColRProf, oneColRUnit] = await Promise.all([
        profileCsvFile(oneColRPath, "one-col-r.tsv"),
        extractCsvDataUnit(oneColRPath, { sampleIdColumn: "__row_name", sourceFile: "one-col-r.tsv" }),
      ]);
      assert.equal(oneColRProf.delimiter, "\t");
      assert.deepEqual(oneColRProf.columns.map((c) => c.name), ["__row_name", "value"]);
      assert.equal(oneColRProf.rowCount, 3);
      assert.deepEqual(oneColRUnit.unitIds, ["GeneA", "GeneB", "GeneC"]);
      const oneColRPy = runPythonScript(
        dupScript,
        buildDuplicateRowsParams({
          input_csv: "sources/one-col-r.tsv",
          id_column: "__row_name",
          value_columns: ["value"],
        }) as unknown as Record<string, unknown>,
        { "sources/one-col-r.tsv": oneColRTable },
      );
      assert.equal(oneColRPy.exitCode, 0, oneColRPy.stderr);
      assert.equal((oneColRPy.result.metrics as Record<string, unknown>).raw_row_count, 3);
      assert.equal((oneColRPy.result.metrics as Record<string, unknown>).unique_id_count, 3);

      // 1b Part 1: Compressed .csv.gz with `# instrument,meta,note` + 70,000-char nonrepetitive note in row 2
      // works end-to-end through profileCsvFile -> planDeterministicBreakIts -> Python execution,
      // and explicit table_* layout params bypass re-sniffing cleanly.
      const nonRepNote = Array.from({ length: 70_000 }, (_, i) => String.fromCharCode(97 + ((i * 7 + (i >> 3)) % 26))).join("");
      const compressedMetaCsv = [
        "# instrument,meta,note",
        "group,value,note",
        "A,NA,short",
        `B,1,${nonRepNote}`,
        "",
      ].join("\n");
      const compressedMetaGz = gzipSync(Buffer.from(compressedMetaCsv, "utf8"));
      const compressedMetaPath = path.join(workDir, "sources", "meta-70k.csv.gz");
      writeFileSync(compressedMetaPath, compressedMetaGz);
      const compressedProf = await profileCsvFile(compressedMetaPath, "meta-70k.csv.gz");
      assert.equal(compressedProf.delimiter, ",");
      assert.deepEqual(compressedProf.columns.map((c) => c.name), ["group", "value", "note"]);
      assert.equal(compressedProf.rowCount, 2);
      const compressedPlan = planDeterministicBreakIts(
        {
          input_csv: "meta-70k.csv.gz",
          value_column: "value",
          comparison: { kind: "two-group", condition_column: "group", group_a: "A", group_b: "B" },
          unit_column: "group",
        },
        { ...compressedProf, skippedPreambleLines: 1, hasRRowNames: false } as Parameters<typeof planDeterministicBreakIts>[1],
      );
      const dupPlanned = compressedPlan.find((p) => p.kind === "duplicate-rows")!;
      assert.equal(dupPlanned.params.table_delimiter, ",");
      assert.equal(dupPlanned.params.table_skip_lines, 1);

      const pyScriptPath = path.join(workDir, "dup.py");
      const pyParamsPath = path.join(workDir, "params.json");
      const pyOutDir = path.join(workDir, "out-gz");
      writeFileSync(pyScriptPath, dupScript, "utf8");
      writeFileSync(
        pyParamsPath,
        `${JSON.stringify(
          buildDuplicateRowsParams({
            input_csv: "sources/meta-70k.csv.gz",
            id_column: "group",
            value_columns: ["value"],
          }),
          null,
          2,
        )}\n`,
        "utf8",
      );
      const gzAutoProc = spawnSync("python3", [pyScriptPath, "--params", pyParamsPath, "--out", pyOutDir], {
        cwd: workDir,
        encoding: "utf8",
        timeout: 20_000,
      });
      assert.equal(gzAutoProc.status, 0, `256 KiB sniff must parse 70k .csv.gz cleanly:\n${gzAutoProc.stderr}`);
      const gzAutoResult = JSON.parse(readFileSync(path.join(pyOutDir, "result.json"), "utf8")) as {
        metrics: { raw_row_count: number; unique_id_count: number };
      };
      assert.equal(gzAutoResult.metrics.raw_row_count, 2);
      assert.equal(gzAutoResult.metrics.unique_id_count, 2);

      // Explicit table_delimiter / table_skip_lines / table_has_r_row_names / table_headers also work cleanly.
      const pyExplicitOutDir = path.join(workDir, "out-gz-explicit");
      writeFileSync(
        pyParamsPath,
        `${JSON.stringify(
          buildDuplicateRowsParams({
            input_csv: "sources/meta-70k.csv.gz",
            id_column: "group",
            value_columns: ["value"],
            table_delimiter: ",",
            table_skip_lines: 1,
            table_has_r_row_names: false,
            table_headers: ["group", "value", "note"],
          }),
          null,
          2,
        )}\n`,
        "utf8",
      );
      const gzExplicitProc = spawnSync("python3", [pyScriptPath, "--params", pyParamsPath, "--out", pyExplicitOutDir], {
        cwd: workDir,
        encoding: "utf8",
        timeout: 20_000,
      });
      assert.equal(gzExplicitProc.status, 0, `Explicit table_* layout params must succeed:\n${gzExplicitProc.stderr}`);
      const gzExplicitResult = JSON.parse(readFileSync(path.join(pyExplicitOutDir, "result.json"), "utf8")) as {
        metrics: { raw_row_count: number; unique_id_count: number };
      };
      assert.equal(gzExplicitResult.metrics.raw_row_count, 2);
      assert.equal(gzExplicitResult.metrics.unique_id_count, 2);

      // 1b Part 2: Categorical plate fixture with abbreviated header classifies as "tabular" (not "notes").
      const catPlateFixture = [
        "Experiment Report 2026",
        "Sample No.,Group,Label",
        "S1,Ctrl,Low",
        "S2,Treat,High",
        "",
      ].join("\n");
      const catPlatePath = path.join(workDir, "sources", "plate-cat.csv");
      writeFileSync(catPlatePath, catPlateFixture, "utf8");
      assert.equal(classifyInputFileKind("plate-cat.csv", catPlateFixture), "tabular");
      assert.equal(await classifyInputFileFromPath(catPlatePath, "plate-cat.csv"), "tabular");

      // Should-Fix 4: subgroup-reversal returns "inconclusive" when fewer than 2 usable subgroups have both groups non-missing.
      const subRevScript = createSubgroupReversalScript();
      const oneUsableStratumCsv = [
        "site,arm,value",
        "X,A,5",
        "X,B,1",
        "Y,A,6",
        "Y,B,NA",
        "",
      ].join("\n");
      const subRevRun = runPythonScript(
        subRevScript,
        buildSubgroupReversalParams({
          input_csv: "sources/one-usable-site.csv",
          condition_column: "arm",
          value_column: "value",
          stratum_column: "site",
          group_a: "A",
          group_b: "B",
        }) as unknown as Record<string, unknown>,
        { "sources/one-usable-site.csv": oneUsableStratumCsv },
      );
      assert.equal(subRevRun.exitCode, 0, subRevRun.stderr);
      assert.equal(subRevRun.result.verdict, "inconclusive");
      assert.equal((subRevRun.result.metrics as Record<string, unknown>).evaluable_strata, 1);
      assert.match(String(subRevRun.result.summary), /fewer than 2 subgroups/i);
      assert.equal(typeof subRevRun.figureSvg, "string");
      assert.match(subRevRun.figureSvg!, /Subgroup reversal — inconclusive \(&lt;2 comparable subgroups\)/);
      assert.doesNotMatch(subRevRun.figureSvg!, /sign consistent/i);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("R10 MF 1a & 1b: ordinary TSV beats synthetic R row names, quoted title above 2-col header skips title, 1-col R NA preserved, and plain vs gzip 70k/300k prefix + planner layout parity", async () => {
    const workDir = mkdtempSync(path.join(tmpdir(), "deep-dive-v2-r10-1ab-"));
    try {
      mkdirSync(path.join(workDir, "sources"), { recursive: true });
      const dupScript = createDuplicateRowsScript();

      // 1a-i: Ordinary 2-col TSV whose header has 1 comma and data rows have 2 commas MUST beat synthetic R-row-name CSV.
      const ordinaryTsv = [
        "sample_id\tmarkers, sorted",
        "S1\tTP53,EGFR,MYC",
        "S2\tTP53,FOS,AKT1",
        "S3\tMYC,CDK2,AKT2",
        "",
      ].join("\n");
      const ordinaryTsvPath = path.join(workDir, "sources", "markers-sorted.csv");
      writeFileSync(ordinaryTsvPath, ordinaryTsv, "utf8");
      assert.equal(classifyInputFileKind("markers-sorted.csv", ordinaryTsv), "tabular");
      assert.equal(await classifyInputFileFromPath(ordinaryTsvPath, "markers-sorted.csv"), "tabular");
      const ordinaryLayout = detectTabularLayout(ordinaryTsv, "markers-sorted.csv");
      assert.equal(ordinaryLayout.delimiter, "\t");
      assert.equal(ordinaryLayout.hasRRowNames, false);
      assert.equal(ordinaryLayout.skippedPreambleLines, 0);
      const [ordinaryProf, ordinaryUnit] = await Promise.all([
        profileCsvFile(ordinaryTsvPath, "markers-sorted.csv"),
        extractCsvDataUnit(ordinaryTsvPath, { sampleIdColumn: "sample_id", sourceFile: "markers-sorted.csv" }),
      ]);
      assert.equal(ordinaryProf.delimiter, "\t");
      assert.equal(ordinaryProf.hasRRowNames ?? false, false);
      assert.deepEqual(ordinaryProf.columns.map((c) => c.name), ["sample_id", "markers, sorted"]);
      assert.equal(ordinaryProf.rowCount, 3);
      assert.deepEqual(ordinaryUnit.unitIds, ["S1", "S2", "S3"]);
      const ordinaryPy = runPythonScript(
        dupScript,
        buildDuplicateRowsParams({
          input_csv: "sources/markers-sorted.csv",
          id_column: "sample_id",
          value_columns: ["markers, sorted"],
        }) as unknown as Record<string, unknown>,
        { "sources/markers-sorted.csv": ordinaryTsv },
      );
      assert.equal(ordinaryPy.exitCode, 0, ordinaryPy.stderr);
      assert.equal((ordinaryPy.result.metrics as Record<string, unknown>).raw_row_count, 3);
      assert.equal((ordinaryPy.result.metrics as Record<string, unknown>).unique_id_count, 3);

      // 1a-ii: Quoted multi-word title above 2-column categorical header skips the title line (NOT R row names).
      const quotedTitleCsv = [
        '"Experiment Report 2026"',
        "Sample No.,Group",
        "S1,Ctrl",
        "S2,Treat",
        "",
      ].join("\n");
      const quotedTitlePath = path.join(workDir, "sources", "quoted-title.csv");
      writeFileSync(quotedTitlePath, quotedTitleCsv, "utf8");
      assert.equal(classifyInputFileKind("quoted-title.csv", quotedTitleCsv), "tabular");
      assert.equal(await classifyInputFileFromPath(quotedTitlePath, "quoted-title.csv"), "tabular");
      const quotedTitleLayout = detectTabularLayout(quotedTitleCsv, "quoted-title.csv");
      assert.equal(quotedTitleLayout.delimiter, ",");
      assert.equal(quotedTitleLayout.hasRRowNames, false);
      assert.equal(quotedTitleLayout.skippedPreambleLines, 1);
      const [quotedTitleProf, quotedTitleUnit] = await Promise.all([
        profileCsvFile(quotedTitlePath, "quoted-title.csv"),
        extractCsvDataUnit(quotedTitlePath, { sampleIdColumn: "Sample No.", sourceFile: "quoted-title.csv" }),
      ]);
      assert.equal(quotedTitleProf.delimiter, ",");
      assert.equal(quotedTitleProf.hasRRowNames ?? false, false);
      assert.equal(quotedTitleProf.skippedPreambleLines, 1);
      assert.deepEqual(quotedTitleProf.columns.map((c) => c.name), ["Sample No.", "Group"]);
      assert.equal(quotedTitleProf.rowCount, 2);
      assert.deepEqual(quotedTitleUnit.unitIds, ["S1", "S2"]);
      const quotedTitlePy = runPythonScript(
        dupScript,
        buildDuplicateRowsParams({
          input_csv: "sources/quoted-title.csv",
          id_column: "Sample No.",
          value_columns: ["Group"],
        }) as unknown as Record<string, unknown>,
        { "sources/quoted-title.csv": quotedTitleCsv },
      );
      assert.equal(quotedTitlePy.exitCode, 0, quotedTitlePy.stderr);
      assert.equal((quotedTitlePy.result.metrics as Record<string, unknown>).raw_row_count, 2);
      assert.equal((quotedTitlePy.result.metrics as Record<string, unknown>).unique_id_count, 2);

      // 1a-ii preservation: 1-col R write.table with NA in row 1 STILL uses R row names ["__row_name", "value"].
      const oneColRNa = [
        '"value"',
        '"GeneA"\tNA',
        '"GeneB"\t8',
        '"GeneC"\t12',
        "",
      ].join("\n");
      const oneColRNaPath = path.join(workDir, "sources", "one-col-r-na.tsv");
      writeFileSync(oneColRNaPath, oneColRNa, "utf8");
      assert.equal(classifyInputFileKind("one-col-r-na.tsv", oneColRNa), "tabular");
      assert.equal(await classifyInputFileFromPath(oneColRNaPath, "one-col-r-na.tsv"), "tabular");
      const oneColRNaLayout = detectTabularLayout(oneColRNa, "one-col-r-na.tsv");
      assert.equal(oneColRNaLayout.delimiter, "\t");
      assert.equal(oneColRNaLayout.hasRRowNames, true);
      const [oneColRNaProf, oneColRNaUnit] = await Promise.all([
        profileCsvFile(oneColRNaPath, "one-col-r-na.tsv"),
        extractCsvDataUnit(oneColRNaPath, { sampleIdColumn: "__row_name", sourceFile: "one-col-r-na.tsv" }),
      ]);
      assert.equal(oneColRNaProf.hasRRowNames, true);
      assert.deepEqual(oneColRNaProf.columns.map((c) => c.name), ["__row_name", "value"]);
      assert.equal(oneColRNaProf.rowCount, 3);
      assert.deepEqual(oneColRNaUnit.unitIds, ["GeneA", "GeneB", "GeneC"]);
      const oneColRNaPy = runPythonScript(
        dupScript,
        buildDuplicateRowsParams({
          input_csv: "sources/one-col-r-na.tsv",
          id_column: "__row_name",
          value_columns: ["value"],
        }) as unknown as Record<string, unknown>,
        { "sources/one-col-r-na.tsv": oneColRNa },
      );
      assert.equal(oneColRNaPy.exitCode, 0, oneColRNaPy.stderr);
      assert.equal((oneColRNaPy.result.metrics as Record<string, unknown>).raw_row_count, 3);
      assert.equal((oneColRNaPy.result.metrics as Record<string, unknown>).unique_id_count, 3);

      // 1b: Identical plain .csv AND .csv.gz with `# instrument,meta,note,extra` + NA row 1 + 70k (and 300k) note in row 2.
      for (const noteLen of [70_000, 300_000]) {
        const longNote = Array.from({ length: noteLen }, (_, i) => String.fromCharCode(97 + ((i * 7 + (i >> 3)) % 26))).join("");
        const metaCsv = [
          "# instrument,meta,note,extra",
          "site,condition,value,note",
          "SiteA,treated,NA,short",
          `SiteB,control,1,${longNote}`,
          "",
        ].join("\n");
        const plainRel = `meta-${noteLen}.csv`;
        const gzRel = `meta-${noteLen}.csv.gz`;
        const plainPath = path.join(workDir, "sources", plainRel);
        const gzPath = path.join(workDir, "sources", gzRel);
        writeFileSync(plainPath, metaCsv, "utf8");
        writeFileSync(gzPath, gzipSync(Buffer.from(metaCsv, "utf8")));

        assert.equal(await classifyInputFileFromPath(plainPath, plainRel), "tabular");
        assert.equal(await classifyInputFileFromPath(gzPath, gzRel), "tabular");

        const [plainProf, gzProf, plainUnit, gzUnit] = await Promise.all([
          profileCsvFile(plainPath, plainRel),
          profileCsvFile(gzPath, gzRel),
          extractCsvDataUnit(plainPath, { sampleIdColumn: "site", sourceFile: plainRel }),
          extractCsvDataUnit(gzPath, { sampleIdColumn: "site", sourceFile: gzRel }),
        ]);

        assert.deepEqual(plainProf.columns.map((c) => c.name), ["site", "condition", "value", "note"]);
        assert.deepEqual(gzProf.columns.map((c) => c.name), ["site", "condition", "value", "note"]);
        assert.equal(plainProf.rowCount, 2);
        assert.equal(gzProf.rowCount, 2);
        assert.equal(plainProf.skippedPreambleLines, 1);
        assert.equal(gzProf.skippedPreambleLines, 1);
        assert.deepEqual(plainUnit.unitIds, ["SiteA", "SiteB"]);
        assert.deepEqual(gzUnit.unitIds, ["SiteA", "SiteB"]);

        for (const [rel, prof] of [
          [plainRel, plainProf],
          [gzRel, gzProf],
        ] as const) {
          const plan = planDeterministicBreakIts(
            {
              input_csv: rel,
              value_column: "value",
              comparison: { kind: "two-group", condition_column: "condition", group_a: "treated", group_b: "control" },
              unit_column: "site",
            },
            prof,
          );
          const dupPlanned = plan.find((p) => p.kind === "duplicate-rows")!;
          assert.equal(dupPlanned.params.table_delimiter, ",");
          assert.equal(dupPlanned.params.table_skip_lines, 1);
          assert.equal(dupPlanned.params.table_has_r_row_names, false);
          assert.deepEqual(dupPlanned.params.table_headers, ["site", "condition", "value", "note"]);

          // Execute Python with planned layout params (no re-guessing) AND with auto-detection.
          for (const [label, pyParams] of [
            ["planned", { ...dupPlanned.params, input_csv: `sources/${rel}` }],
            [
              "auto",
              buildDuplicateRowsParams({
                input_csv: `sources/${rel}`,
                id_column: "site",
                value_columns: ["value"],
              }) as unknown as Record<string, unknown>,
            ],
          ] as const) {
            const pyScriptPath = path.join(workDir, `dup-${noteLen}-${rel}-${label}.py`);
            const pyParamsPath = path.join(workDir, `params-${noteLen}-${rel}-${label}.json`);
            const pyOutDir = path.join(workDir, `out-${noteLen}-${rel}-${label}`);
            writeFileSync(pyScriptPath, dupScript, "utf8");
            writeFileSync(pyParamsPath, `${JSON.stringify(pyParams, null, 2)}\n`, "utf8");
            const proc = spawnSync("python3", [pyScriptPath, "--params", pyParamsPath, "--out", pyOutDir], {
              cwd: workDir,
              encoding: "utf8",
              timeout: 20_000,
            });
            assert.equal(proc.status, 0, `${rel} (${label}) failed: ${proc.stderr}`);
            const parsed = JSON.parse(readFileSync(path.join(pyOutDir, "result.json"), "utf8")) as {
              metrics: Record<string, unknown>;
            };
            assert.equal(parsed.metrics.raw_row_count, 2);
            assert.equal(parsed.metrics.unique_id_count, 2);
          }
        }
      }

      // Planner ALWAYS emits table_delimiter, table_skip_lines: 0, table_has_r_row_names: false, and table_headers even for plain CSV.
      const standardCsv = "id,arm,val\nS1,A,1\nS2,B,2\n";
      const standardProf = profileCsvText("standard.csv", standardCsv);
      const standardPlan = planDeterministicBreakIts(
        {
          input_csv: "standard.csv",
          value_column: "val",
          comparison: { kind: "two-group", condition_column: "arm", group_a: "A", group_b: "B" },
          unit_column: "id",
        },
        standardProf,
      );
      for (const item of standardPlan) {
        assert.equal(item.params.table_delimiter, ",");
        assert.equal(item.params.table_skip_lines, 0);
        assert.equal(item.params.table_has_r_row_names, false);
        assert.deepEqual(item.params.table_headers, ["id", "arm", "val"]);
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("R11 MF 1b, SF 4 & Standards 1: 30-record ambiguous prefix parity (# + 3 NA + 300k & R-row-names blank extra), 1-col quoted R header vs title, and subgroup-reversal partial-agreement wording", async () => {
    const workDir = mkdtempSync(path.join(tmpdir(), "deep-dive-v2-r11-"));
    try {
      mkdirSync(path.join(workDir, "sources"), { recursive: true });
      const dupScript = createDuplicateRowsScript();
      const subRevScript = createSubgroupReversalScript();

      // 1. MF 1b (Astra exact counterexample): `# instrument,meta,note,extra` + header + 3 NA rows + 300k numeric row.
      const longNote300k = Array.from({ length: 300_000 }, (_, i) =>
        String.fromCharCode(97 + ((i * 11 + (i >> 4)) % 26)),
      ).join("");
      const astra300kCsv = [
        "# instrument,meta,note,extra",
        "site,condition,value,note",
        "X,A,NA,short",
        "Y,A,NA,short",
        "X,B,NA,short",
        `Y,B,1,${longNote300k}`,
        "",
      ].join("\n");
      const astraPlainRel = "astra-300k.csv";
      const astraGzRel = "astra-300k.csv.gz";
      const astraPlainPath = path.join(workDir, "sources", astraPlainRel);
      const astraGzPath = path.join(workDir, "sources", astraGzRel);
      writeFileSync(astraPlainPath, astra300kCsv, "utf8");
      writeFileSync(astraGzPath, gzipSync(Buffer.from(astra300kCsv, "utf8")));

      assert.equal(await classifyInputFileFromPath(astraPlainPath, astraPlainRel), "tabular");
      assert.equal(await classifyInputFileFromPath(astraGzPath, astraGzRel), "tabular");

      const [astraPlainProf, astraGzProf, astraPlainUnit, astraGzUnit] = await Promise.all([
        profileCsvFile(astraPlainPath, astraPlainRel),
        profileCsvFile(astraGzPath, astraGzRel),
        extractCsvDataUnit(astraPlainPath, { sampleIdColumn: "site", sourceFile: astraPlainRel }),
        extractCsvDataUnit(astraGzPath, { sampleIdColumn: "site", sourceFile: astraGzRel }),
      ]);

      for (const prof of [astraPlainProf, astraGzProf]) {
        assert.deepEqual(prof.columns.map((c) => c.name), ["site", "condition", "value", "note"]);
        assert.equal(prof.skippedPreambleLines, 1);
        assert.equal(prof.hasRRowNames ?? false, false);
        assert.equal(prof.rowCount, 4);
      }
      assert.deepEqual(astraPlainUnit.unitIds, ["X", "Y"]);
      assert.deepEqual(astraGzUnit.unitIds, ["X", "Y"]);

      for (const rel of [astraPlainRel, astraGzRel]) {
        const pyScriptPath = path.join(workDir, `dup-${rel}.py`);
        const pyParamsPath = path.join(workDir, `params-${rel}.json`);
        const pyOutDir = path.join(workDir, `out-${rel}`);
        writeFileSync(pyScriptPath, dupScript, "utf8");
        writeFileSync(
          pyParamsPath,
          `${JSON.stringify(
            buildDuplicateRowsParams({
              input_csv: `sources/${rel}`,
              id_column: "site",
              value_columns: ["value"],
            }),
            null,
            2,
          )}\n`,
          "utf8",
        );
        const proc = spawnSync("python3", [pyScriptPath, "--params", pyParamsPath, "--out", pyOutDir], {
          cwd: workDir,
          encoding: "utf8",
          timeout: 20_000,
        });
        assert.equal(proc.status, 0, `Python break-it failed on ${rel}: ${proc.stderr}`);
        const parsed = JSON.parse(readFileSync(path.join(pyOutDir, "result.json"), "utf8")) as {
          metrics: Record<string, unknown>;
        };
        assert.equal(parsed.metrics.raw_row_count, 4);
        assert.equal(parsed.metrics.unique_id_count, 2);
      }

      // 2. MF 1b (R row names): row 1 has blank extra field, row 2 (non-blank) crosses 256 KiB, plain .tsv & .tsv.gz.
      const rRowLongTsv = [
        "site\tcondition\tvalue\tnote",
        "S1\tX\tA\t1\t",
        `S2\tY\tB\t2\t${longNote300k}`,
        "",
      ].join("\n");
      const rPlainRel = "r-row-300k.tsv";
      const rGzRel = "r-row-300k.tsv.gz";
      const rPlainPath = path.join(workDir, "sources", rPlainRel);
      const rGzPath = path.join(workDir, "sources", rGzRel);
      writeFileSync(rPlainPath, rRowLongTsv, "utf8");
      writeFileSync(rGzPath, gzipSync(Buffer.from(rRowLongTsv, "utf8")));

      const [rPlainProf, rGzProf, rPlainUnit, rGzUnit] = await Promise.all([
        profileCsvFile(rPlainPath, rPlainRel),
        profileCsvFile(rGzPath, rGzRel),
        extractCsvDataUnit(rPlainPath, { sampleIdColumn: "__row_name", sourceFile: rPlainRel }),
        extractCsvDataUnit(rGzPath, { sampleIdColumn: "__row_name", sourceFile: rGzRel }),
      ]);
      for (const prof of [rPlainProf, rGzProf]) {
        assert.equal(prof.hasRRowNames, true);
        assert.deepEqual(prof.columns.map((c) => c.name), ["__row_name", "site", "condition", "value", "note"]);
        assert.equal(prof.rowCount, 2);
      }
      assert.deepEqual(rPlainUnit.unitIds, ["S1", "S2"]);
      assert.deepEqual(rGzUnit.unitIds, ["S1", "S2"]);

      for (const rel of [rPlainRel, rGzRel]) {
        const pyScriptPath = path.join(workDir, `dup-${rel}.py`);
        const pyParamsPath = path.join(workDir, `params-${rel}.json`);
        const pyOutDir = path.join(workDir, `out-${rel}`);
        writeFileSync(pyScriptPath, dupScript, "utf8");
        writeFileSync(
          pyParamsPath,
          `${JSON.stringify(
            buildDuplicateRowsParams({
              input_csv: `sources/${rel}`,
              id_column: "__row_name",
              value_columns: ["value"],
            }),
            null,
            2,
          )}\n`,
          "utf8",
        );
        const proc = spawnSync("python3", [pyScriptPath, "--params", pyParamsPath, "--out", pyOutDir], {
          cwd: workDir,
          encoding: "utf8",
          timeout: 20_000,
        });
        assert.equal(proc.status, 0, `Python break-it failed on ${rel}: ${proc.stderr}`);
        const parsed = JSON.parse(readFileSync(path.join(pyOutDir, "result.json"), "utf8")) as {
          metrics: Record<string, unknown>;
        };
        assert.equal(parsed.metrics.raw_row_count, 2);
        assert.equal(parsed.metrics.unique_id_count, 2);
      }

      // 3. SF 4: Quoted 1-col R header `"cell type"` + `"S1"\t"T cell"` .. `"S3"\t"Monocyte"` stays R row names (keeps S1!),
      //    while `"Experiment Report 2026"\nSample No.,Group\nS1,Ctrl\nS2,Treat` still skips the report title.
      const cellTypeTsv = ['"cell type"', '"S1"\t"T cell"', '"S2"\t"B cell"', '"S3"\t"Monocyte"', ""].join("\n");
      const cellTypePath = path.join(workDir, "sources", "cell-type.tsv");
      writeFileSync(cellTypePath, cellTypeTsv, "utf8");
      const cellTypeLayout = detectTabularLayout(cellTypeTsv, "cell-type.tsv");
      assert.equal(cellTypeLayout.delimiter, "\t");
      assert.equal(cellTypeLayout.hasRRowNames, true);
      assert.equal(cellTypeLayout.skippedPreambleLines, 0);
      const [cellTypeProf, cellTypeUnit] = await Promise.all([
        profileCsvFile(cellTypePath, "cell-type.tsv"),
        extractCsvDataUnit(cellTypePath, { sampleIdColumn: "__row_name", sourceFile: "cell-type.tsv" }),
      ]);
      assert.equal(cellTypeProf.hasRRowNames, true);
      assert.deepEqual(cellTypeProf.columns.map((c) => c.name), ["__row_name", "cell type"]);
      assert.equal(cellTypeProf.rowCount, 3);
      assert.deepEqual(cellTypeUnit.unitIds, ["S1", "S2", "S3"]);
      const cellTypePy = runPythonScript(
        dupScript,
        buildDuplicateRowsParams({
          input_csv: "sources/cell-type.tsv",
          id_column: "__row_name",
          value_columns: ["cell type"],
        }) as unknown as Record<string, unknown>,
        { "sources/cell-type.tsv": cellTypeTsv },
      );
      assert.equal(cellTypePy.exitCode, 0, cellTypePy.stderr);
      assert.equal((cellTypePy.result.metrics as Record<string, unknown>).raw_row_count, 3);
      assert.equal((cellTypePy.result.metrics as Record<string, unknown>).unique_id_count, 3);

      const reportTitleCsv = ['"Experiment Report 2026"', "Sample No.,Group", "S1,Ctrl", "S2,Treat", ""].join("\n");
      const reportTitlePath = path.join(workDir, "sources", "report-2026.csv");
      writeFileSync(reportTitlePath, reportTitleCsv, "utf8");
      const [reportProf, reportUnit] = await Promise.all([
        profileCsvFile(reportTitlePath, "report-2026.csv"),
        extractCsvDataUnit(reportTitlePath, { sampleIdColumn: "Sample No.", sourceFile: "report-2026.csv" }),
      ]);
      assert.equal(reportProf.hasRRowNames ?? false, false);
      assert.equal(reportProf.skippedPreambleLines, 1);
      assert.deepEqual(reportProf.columns.map((c) => c.name), ["Sample No.", "Group"]);
      assert.equal(reportProf.rowCount, 2);
      assert.deepEqual(reportUnit.unitIds, ["S1", "S2"]);
      const reportPy = runPythonScript(
        dupScript,
        buildDuplicateRowsParams({
          input_csv: "sources/report-2026.csv",
          id_column: "Sample No.",
          value_columns: ["Group"],
        }) as unknown as Record<string, unknown>,
        { "sources/report-2026.csv": reportTitleCsv },
      );
      assert.equal(reportPy.exitCode, 0, reportPy.stderr);
      assert.equal((reportPy.result.metrics as Record<string, unknown>).raw_row_count, 2);
      assert.equal((reportPy.result.metrics as Record<string, unknown>).unique_id_count, 2);

      // R12 Nonblocking #2: Quoted report title WITHOUT a year (`"Experiment Report"` above `Sample No.,Group`)
      // must ALSO skip the title line in both TS and Python while `"cell type"` above stays R row names.
      const reportNoYearCsv = ['"Experiment Report"', "Sample No.,Group", "S1,Ctrl", "S2,Treat", ""].join("\n");
      const reportNoYearPath = path.join(workDir, "sources", "report-no-year.csv");
      writeFileSync(reportNoYearPath, reportNoYearCsv, "utf8");
      const reportNoYearLayout = detectTabularLayout(reportNoYearCsv, "report-no-year.csv");
      assert.equal(reportNoYearLayout.hasRRowNames, false);
      assert.equal(reportNoYearLayout.skippedPreambleLines, 1);
      const [reportNoYearProf, reportNoYearUnit] = await Promise.all([
        profileCsvFile(reportNoYearPath, "report-no-year.csv"),
        extractCsvDataUnit(reportNoYearPath, { sampleIdColumn: "Sample No.", sourceFile: "report-no-year.csv" }),
      ]);
      assert.equal(reportNoYearProf.hasRRowNames ?? false, false);
      assert.equal(reportNoYearProf.skippedPreambleLines, 1);
      assert.deepEqual(reportNoYearProf.columns.map((c) => c.name), ["Sample No.", "Group"]);
      assert.equal(reportNoYearProf.rowCount, 2);
      assert.deepEqual(reportNoYearUnit.unitIds, ["S1", "S2"]);
      const reportNoYearPy = runPythonScript(
        dupScript,
        buildDuplicateRowsParams({
          input_csv: "sources/report-no-year.csv",
          id_column: "Sample No.",
          value_columns: ["Group"],
        }) as unknown as Record<string, unknown>,
        { "sources/report-no-year.csv": reportNoYearCsv },
      );
      assert.equal(reportNoYearPy.exitCode, 0, reportNoYearPy.stderr);
      assert.equal((reportNoYearPy.result.metrics as Record<string, unknown>).raw_row_count, 2);
      assert.equal((reportNoYearPy.result.metrics as Record<string, unknown>).unique_id_count, 2);

      // 4. R11 Standards 1 / R12 Standards #2: subgroup-reversal wording when opposing subgroups do not meet threshold.
      //    Default threshold is strict majority (>50%); custom min_opposing_fraction uses exact percentage threshold.
      const splitSiteCsv = [
        "site,condition,value",
        "X,A,5",
        "X,B,1",
        "Y,A,1",
        "Y,B,3",
        "",
      ].join("\n");
      const splitRun = runPythonScript(
        subRevScript,
        buildSubgroupReversalParams({
          input_csv: "sources/split-sites.csv",
          condition_column: "condition",
          value_column: "value",
          stratum_column: "site",
          group_a: "A",
          group_b: "B",
        }) as unknown as Record<string, unknown>,
        { "sources/split-sites.csv": splitSiteCsv },
      );
      assert.equal(splitRun.exitCode, 0, splitRun.stderr);
      assert.equal(splitRun.result.verdict, "supports");
      const splitSummary = String(splitRun.result.summary ?? "");
      assert.match(splitSummary, /1 of 2 subgroups oppose the pooled direction, below the >50% majority threshold/);
      assert.doesNotMatch(splitSummary, /No majority reversal/i);
      assert.doesNotMatch(splitSummary, /sign consistent/i);
      assert.ok(splitRun.figureSvg);
      assert.match(splitRun.figureSvg!, /1 of 2 subgroups oppose the pooled direction, below the &gt;50% majority threshold/);
      assert.doesNotMatch(splitRun.figureSvg!, /No majority reversal/i);
      assert.doesNotMatch(splitRun.figureSvg!, /sign consistent/i);

      // Also verify 1 of 3 opposing under default (>50%) and explicit min_opposing_fraction=0.5 ("below the 50% threshold").
      const threeSiteCsv = [
        "site,condition,value",
        "X,A,5",
        "X,B,1",
        "Y,A,1",
        "Y,B,3",
        "Z,A,6",
        "Z,B,2",
        "",
      ].join("\n");
      const threeSiteRun = runPythonScript(
        subRevScript,
        buildSubgroupReversalParams({
          input_csv: "sources/three-sites.csv",
          condition_column: "condition",
          value_column: "value",
          stratum_column: "site",
          group_a: "A",
          group_b: "B",
        }) as unknown as Record<string, unknown>,
        { "sources/three-sites.csv": threeSiteCsv },
      );
      assert.equal(threeSiteRun.exitCode, 0, threeSiteRun.stderr);
      assert.equal(threeSiteRun.result.verdict, "supports");
      assert.match(
        String(threeSiteRun.result.summary ?? ""),
        /1 of 3 subgroups oppose the pooled direction, below the >50% majority threshold/,
      );
      assert.doesNotMatch(String(threeSiteRun.result.summary ?? ""), /No majority reversal/i);
      assert.doesNotMatch(String(threeSiteRun.result.summary ?? ""), /sign consistent/i);
      assert.match(
        threeSiteRun.figureSvg!,
        /1 of 3 subgroups oppose the pooled direction, below the &gt;50% majority threshold/,
      );
      assert.doesNotMatch(threeSiteRun.figureSvg!, /No majority reversal/i);
      assert.doesNotMatch(threeSiteRun.figureSvg!, /sign consistent/i);

      const threeSiteCustom50 = runPythonScript(
        subRevScript,
        buildSubgroupReversalParams({
          input_csv: "sources/three-sites.csv",
          condition_column: "condition",
          value_column: "value",
          stratum_column: "site",
          group_a: "A",
          group_b: "B",
          min_opposing_fraction: 0.5,
        }) as unknown as Record<string, unknown>,
        { "sources/three-sites.csv": threeSiteCsv },
      );
      assert.equal(threeSiteCustom50.exitCode, 0, threeSiteCustom50.stderr);
      assert.equal(threeSiteCustom50.result.verdict, "supports");
      assert.match(
        String(threeSiteCustom50.result.summary ?? ""),
        /1 of 3 subgroups oppose the pooled direction, below the 50% threshold/,
      );
      assert.match(
        threeSiteCustom50.figureSvg!,
        /1 of 3 subgroups oppose the pooled direction, below the 50% threshold/,
      );

      // R12 Standards #2 counterexample: 3 equally sized subgroups with A-B diffs +5, -1, -1 (pooled +1, 2 of 3 oppose)
      // at min_opposing_fraction=0.8 -> verdict "supports", exact wording "2 of 3 subgroups oppose the pooled direction, below the 80% threshold".
      const majorityBelowCustomCsv = [
        "batch,condition,value",
        "B1,A,6",
        "B1,B,1",
        "B2,A,1",
        "B2,B,2",
        "B3,A,1",
        "B3,B,2",
        "",
      ].join("\n");
      const majorityBelow80 = runPythonScript(
        subRevScript,
        buildSubgroupReversalParams({
          input_csv: "sources/majority-below-80.csv",
          condition_column: "condition",
          value_column: "value",
          stratum_column: "batch",
          group_a: "A",
          group_b: "B",
          min_opposing_fraction: 0.8,
        }) as unknown as Record<string, unknown>,
        { "sources/majority-below-80.csv": majorityBelowCustomCsv },
      );
      assert.equal(majorityBelow80.exitCode, 0, majorityBelow80.stderr);
      assert.equal(majorityBelow80.result.verdict, "supports");
      const majSummary = String(majorityBelow80.result.summary ?? "");
      assert.match(majSummary, /2 of 3 subgroups oppose the pooled direction, below the 80% threshold/);
      assert.doesNotMatch(majSummary, /No majority reversal/i);
      assert.doesNotMatch(majSummary, /sign consistent/i);
      assert.ok(majorityBelow80.figureSvg);
      assert.match(majorityBelow80.figureSvg!, /2 of 3 subgroups oppose the pooled direction, below the 80% threshold/);
      assert.doesNotMatch(majorityBelow80.figureSvg!, /No majority reversal/i);
      assert.doesNotMatch(majorityBelow80.figureSvg!, /sign consistent/i);

      // Fractional percentage formatting without trailing .0 (0.667 -> "66.7%") and preserving fine precision (0.50001 -> "50.001%").
      const halfBelow50001 = runPythonScript(
        subRevScript,
        buildSubgroupReversalParams({
          input_csv: "sources/split-two-sites.csv",
          condition_column: "condition",
          value_column: "value",
          stratum_column: "site",
          group_a: "A",
          group_b: "B",
          min_opposing_fraction: 0.50001,
        }) as unknown as Record<string, unknown>,
        { "sources/split-two-sites.csv": splitSiteCsv },
      );
      assert.equal(halfBelow50001.exitCode, 0, halfBelow50001.stderr);
      assert.equal(halfBelow50001.result.verdict, "supports");
      assert.match(
        String(halfBelow50001.result.summary ?? ""),
        /1 of 2 subgroups oppose the pooled direction, below the 50\.001% threshold/,
      );
      assert.match(
        halfBelow50001.figureSvg!,
        /1 of 2 subgroups oppose the pooled direction, below the 50\.001% threshold/,
      );

      const majorityBelow667 = runPythonScript(
        subRevScript,
        buildSubgroupReversalParams({
          input_csv: "sources/majority-below-80.csv",
          condition_column: "condition",
          value_column: "value",
          stratum_column: "batch",
          group_a: "A",
          group_b: "B",
          min_opposing_fraction: 0.667,
        }) as unknown as Record<string, unknown>,
        { "sources/majority-below-80.csv": majorityBelowCustomCsv },
      );
      assert.equal(majorityBelow667.exitCode, 0, majorityBelow667.stderr);
      assert.equal(majorityBelow667.result.verdict, "supports");
      assert.match(
        String(majorityBelow667.result.summary ?? ""),
        /2 of 3 subgroups oppose the pooled direction, below the 66\.7% threshold/,
      );
      assert.match(
        majorityBelow667.figureSvg!,
        /2 of 3 subgroups oppose the pooled direction, below the 66\.7% threshold/,
      );
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
