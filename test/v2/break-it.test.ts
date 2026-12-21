import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import {
  buildDuplicateRowsParams,
  buildLabelPermutationParams,
  createDuplicateRowsScript,
  createLabelPermutationScript,
} from "../../src/v2/break-it.ts";
import { planDeterministicBreakIts } from "../../src/v2/break-it-plan.ts";
import { profileCsvText } from "../../src/v2/csv-profile.ts";

function runPythonScript(
  scriptSource: string,
  params: Record<string, unknown>,
  files: Record<string, string>,
): { exitCode: number; result: Record<string, unknown>; stderr: string } {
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
    return {
      exitCode: proc.status ?? -1,
      result,
      stderr: proc.stderr ?? "",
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
    const dupPlan = plan.find((p) => p.kind === "duplicate-rows")!;
    assert.deepEqual(dupPlan.params.value_columns, ["survived", "arm", "age", "bmi"]);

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

    // Planner recognizes binary outcome at n = 6 (< 10) and expands value_columns.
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
    assert.deepEqual(dupPlan.params.value_columns, ["survived", "arm"]);

    // Expanding value_columns with categorical "arm" preserves binary outcome classification -> NOT "fragile"!
    const expandedRun = runPythonScript(
      script,
      buildDuplicateRowsParams({
        input_csv: "sources/small.csv",
        id_column: "patient_id",
        value_columns: dupPlan.params.value_columns as string[],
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
    assert.deepEqual(mixedDupPlan.params.value_columns, ["survived", "arm"]);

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
        n_permutations: 300,
        seed: 7,
      }) as unknown as Record<string, unknown>,
      { "sources/clustered.csv": clusteredCsv },
    );
    assert.equal(naiveRun.exitCode, 0, naiveRun.stderr);
    assert.equal(naiveRun.result.verdict, "supports");
    assert.ok(Number((naiveRun.result.metrics as Record<string, unknown>).p_value) <= 0.01);

    // Unit-blocked permutation keeps all 20 rows per mouse together -> p >> 0.05 -> "fragile"!
    const unitRun = runPythonScript(
      script,
      buildLabelPermutationParams({
        input_csv: "sources/clustered.csv",
        condition_column: "arm",
        value_column: "score",
        group_a: "drug",
        group_b: "placebo",
        unit_column: "mouse_id",
        n_permutations: 300,
        seed: 7,
      }) as unknown as Record<string, unknown>,
      { "sources/clustered.csv": clusteredCsv },
    );
    assert.equal(unitRun.exitCode, 0, unitRun.stderr);
    assert.equal(unitRun.result.verdict, "fragile");
    const unitMetrics = unitRun.result.metrics as Record<string, unknown>;
    const unitDetails = unitRun.result.details as Record<string, unknown>;
    assert.ok(Number(unitMetrics.p_value) >= 0.2, `Expected unit-level p >= 0.2, got ${String(unitMetrics.p_value)}`);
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
