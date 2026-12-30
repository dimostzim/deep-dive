import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import {
  buildCutoffSweepParams,
  buildDuplicateRowsParams,
  buildLabelPermutationParams,
  buildLeaveOneGroupOutParams,
  buildNegativeControlParams,
  buildSubgroupReversalParams,
  createBreakItScript,
} from "../../src/v2/break-it.ts";
import { planDeterministicBreakIts } from "../../src/v2/break-it-plan.ts";
import { executeStagedDataCheck, runDataCheck } from "../../src/v2/check-runner.ts";
import {
  isTabularSourceFile,
  parseCsvRecords,
  profileCsvBuffer,
  profileCsvFile,
  profileCsvFileStreaming,
  profileCsvText,
  readCsvHeaderStreaming,
  validateCheckDesignAgainstCsv,
} from "../../src/v2/csv-profile.ts";
import { evaluateCheckFreshness } from "../../src/v2/evaluator.ts";
import { exportReproducibleBundle } from "../../src/v2/export-runner.ts";
import {
  createProjectFolder,
  extractCsvDataUnit,
  readOnDiskCheckHashes,
  sha256File,
  writeCheckFiles,
} from "../../src/v2/store.ts";
import type { Check, Claim, FetchedSourceRecord } from "../../src/v2/types.ts";

const execFileAsync = promisify(execFile);

async function runPythonScript(
  scriptPath: string,
  args: string[] = [],
  cwd?: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("python3", [scriptPath, ...args], {
      ...(cwd !== undefined ? { cwd } : {}),
    });
    return { exitCode: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return {
      exitCode: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    };
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

describe("v1.3.1 T2: TSV support across csv-profile, check-runner, break-it, and break-it-plan", () => {
  test("isTabularSourceFile and parseCsvRecords handle .csv and .tsv with BOM, CRLF, quotes, and embedded commas/tabs", () => {
    assert.equal(isTabularSourceFile("metrics.csv"), true);
    assert.equal(isTabularSourceFile("METRICS.CSV"), true);
    assert.equal(isTabularSourceFile("fetched/results.tsv"), true);
    assert.equal(isTabularSourceFile("FETCHED/RESULTS.TSV"), true);
    assert.equal(isTabularSourceFile("paper.pdf"), false);
    assert.equal(isTabularSourceFile("notes.txt"), false);

    const tsv = [
      '\uFEFFid\tlabel\tscore',
      'S1\t"alpha, beta"\t1.5',
      'S2\t"quote ""here""\twith tab"\t2.5',
      'S3\t"multi\nline"\t3.5',
      'S4\t5"UTR\t4.5',
      'S5\tgene "A"\t5.5',
      'S6\t"A" isoform\t6.5',
      "",
    ].join("\r\n");

    const parsed = parseCsvRecords(tsv, "\t");
    assert.deepEqual(parsed, [
      ["id", "label", "score"],
      ["S1", "alpha, beta", "1.5"],
      ["S2", 'quote "here"\twith tab', "2.5"],
      ["S3", "multi\nline", "3.5"],
      ["S4", '5"UTR', "4.5"],
      ["S5", 'gene "A"', "5.5"],
      ["S6", '"A" isoform', "6.5"],
    ]);

    const profileFromText = profileCsvText("fetched/scores.tsv", tsv);
    assert.equal(profileFromText.rowCount, 6);
    assert.deepEqual(
      profileFromText.columns.map((c) => c.name),
      ["id", "label", "score"],
    );
    const scoreCol = profileFromText.columns.find((c) => c.name === "score")!;
    assert.equal(scoreCol.numericFraction, 1);
    assert.equal(scoreCol.min, 1.5);
    assert.equal(scoreCol.max, 6.5);

    const profileFromBuf = profileCsvBuffer("scores.TSV", Buffer.from(tsv, "utf8"));
    assert.equal(profileFromBuf.rowCount, 6);
    assert.equal(profileFromBuf.columns[2]?.max, 6.5);

    // CSV still strictly rejects bare quotes inside unquoted fields per RFC-4180.
    assert.throws(() => parseCsvRecords('id,label\nS4,5"UTR\n', ","), /Malformed CSV.*unquoted field/);
  });

  test("profileCsvFile, validateCheckDesignAgainstCsv, planDeterministicBreakIts, and all 6 Break-It scripts work on .tsv under sources/fetched/", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "deep-dive-t2-tsv-breakit-"));
    try {
      const tsvRel = "fetched/assay.tsv";
      const tsvFull = path.join(dir, "sources", tsvRel);
      await mkdir(path.dirname(tsvFull), { recursive: true });

      const rows = [
        ["sample_id", "site", "condition", "age_days", "value"].join("\t"),
        ...["S1", "S2", "S3"].flatMap((site, sIdx) => [
          [`${site}-T1`, site, "treated", String(10 + sIdx * 5), String(20.1 + sIdx)].join("\t"),
          [`${site}-T2`, site, "treated", String(12 + sIdx * 5), String(20.5 + sIdx)].join("\t"),
          [`${site}-V1`, site, "vehicle", String(25 + sIdx * 5), String(10.0 + sIdx)].join("\t"),
          [`${site}-V2`, site, "vehicle", String(28 + sIdx * 5), String(10.2 + sIdx)].join("\t"),
          [`${site}-C1`, site, "sham", String(30 + sIdx * 5), String(10.1 + sIdx)].join("\t"),
          [`${site}-C2`, site, "sham", String(32 + sIdx * 5), String(10.3 + sIdx)].join("\t"),
        ]),
        "",
      ].join("\n");
      await writeFile(tsvFull, rows, "utf8");

      const profile = await profileCsvFile(tsvFull, tsvRel);
      assert.equal(profile.fileName, tsvRel);
      assert.equal(profile.rowCount, 18);

      const twoGroupDesign = {
        input_csv: tsvRel,
        value_column: "value",
        comparison: {
          kind: "two-group" as const,
          condition_column: "condition",
          group_a: "treated",
          group_b: "vehicle",
          control_label: "sham",
        },
        unit_column: "sample_id",
        group_columns: ["site"],
      };
      validateCheckDesignAgainstCsv(twoGroupDesign, profile);

      const plannedTwoGroup = planDeterministicBreakIts(twoGroupDesign, profile);
      assert.deepEqual(
        plannedTwoGroup.map((p) => p.kind),
        ["duplicate-rows", "label-permutation", "leave-one-group-out", "subgroup-reversal", "negative-control"],
      );
      assert.ok(plannedTwoGroup.every((p) => p.sourceFile === tsvRel && p.params.input_csv === tsvRel));

      const thresholdDesign = {
        input_csv: tsvRel,
        value_column: "value",
        comparison: {
          kind: "threshold" as const,
          threshold_column: "age_days",
          cutoff: 22,
        },
      };
      validateCheckDesignAgainstCsv(thresholdDesign, profile);
      const plannedThreshold = planDeterministicBreakIts(thresholdDesign, profile);
      assert.equal(plannedThreshold.length, 1);
      assert.equal(plannedThreshold[0]?.kind, "cutoff-sweep");

      const paramBuilders = [
        {
          kind: "leave-one-group-out" as const,
          params: buildLeaveOneGroupOutParams({
            input_csv: `sources/${tsvRel}`,
            group_column: "site",
            condition_column: "condition",
            value_column: "value",
            group_a: "treated",
            group_b: "vehicle",
          }),
        },
        {
          kind: "cutoff-sweep" as const,
          params: buildCutoffSweepParams({
            input_csv: `sources/${tsvRel}`,
            threshold_column: "age_days",
            value_column: "value",
            cutoffs: [15, 22, 26],
            baseline_cutoff: 22,
          }),
        },
        {
          kind: "duplicate-rows" as const,
          params: buildDuplicateRowsParams({
            input_csv: `sources/${tsvRel}`,
            id_column: "sample_id",
            value_columns: ["value"],
          }),
        },
        {
          kind: "label-permutation" as const,
          params: buildLabelPermutationParams({
            input_csv: `sources/${tsvRel}`,
            condition_column: "condition",
            value_column: "value",
            group_a: "treated",
            group_b: "vehicle",
            claim_assertion: "effect",
            n_permutations: 100,
            seed: 7,
          }),
        },
        {
          kind: "negative-control" as const,
          params: buildNegativeControlParams({
            input_csv: `sources/${tsvRel}`,
            condition_column: "condition",
            value_column: "value",
            baseline_label: "vehicle",
            active_label: "treated",
            control_label: "sham",
          }),
        },
        {
          kind: "subgroup-reversal" as const,
          params: buildSubgroupReversalParams({
            input_csv: `sources/${tsvRel}`,
            condition_column: "condition",
            value_column: "value",
            stratum_column: "site",
            group_a: "treated",
            group_b: "vehicle",
            reversal_verdict: "fragile",
          }),
        },
      ];

      for (const item of paramBuilders) {
        const work = path.join(dir, `run-${item.kind}`);
        await mkdir(work, { recursive: true });
        const scriptPath = path.join(work, "script.py");
        const paramsPath = path.join(work, "params.json");
        const outDir = path.join(work, "out");
        await writeFile(scriptPath, createBreakItScript(item.kind), "utf8");
        await writeFile(paramsPath, JSON.stringify(item.params, null, 2), "utf8");

        const res = await runPythonScript(scriptPath, ["--params", paramsPath, "--out", outDir], dir);
        assert.equal(res.exitCode, 0, `${item.kind} failed on TSV: ${res.stderr}`);
        const payload = JSON.parse(await readFile(path.join(outDir, "result.json"), "utf8")) as { verdict: string };
        assert.equal(payload.verdict, "supports", `${item.kind} expected supports on clean TSV`);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("v1.4 T2: semicolon CSV with unnamed leading index, duplicate headers, and NA sentinels works end-to-end across profiler, planner, and all 6 Break-It scripts", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "deep-dive-t2-semi-na-"));
    try {
      const semiRel = "euro_assay.csv";
      const semiFull = path.join(dir, "sources", semiRel);
      await mkdir(path.dirname(semiFull), { recursive: true });

      // Semicolon-delimited .csv with leading unnamed index col, duplicate `value` header (`value` + `value__2`),
      // and missing-value sentinels (NA, N/A, NaN, null, None, .) in the numeric outcome column!
      const rows = [
        ["", "sample_id", "site", "condition", "age_days", "value", "value"].join(";"),
        ...["S1", "S2", "S3"].flatMap((site, sIdx) => [
          [`${sIdx * 6 + 0}`, `${site}-T1`, site, "treated", String(10 + sIdx * 5), String(20.1 + sIdx), String(100 + sIdx * 10 + 0)].join(";"),
          [`${sIdx * 6 + 1}`, `${site}-T2`, site, "treated", String(12 + sIdx * 5), String(20.5 + sIdx), String(100 + sIdx * 10 + 1)].join(";"),
          [`${sIdx * 6 + 2}`, `${site}-V1`, site, "vehicle", String(25 + sIdx * 5), String(10.0 + sIdx), String(100 + sIdx * 10 + 2)].join(";"),
          [`${sIdx * 6 + 3}`, `${site}-V2`, site, "vehicle", String(28 + sIdx * 5), String(10.2 + sIdx), String(100 + sIdx * 10 + 3)].join(";"),
          [`${sIdx * 6 + 4}`, `${site}-C1`, site, "sham", String(30 + sIdx * 5), String(10.1 + sIdx), String(100 + sIdx * 10 + 4)].join(";"),
          [`${sIdx * 6 + 5}`, `${site}-C2`, site, "sham", String(32 + sIdx * 5), String(10.3 + sIdx), String(100 + sIdx * 10 + 5)].join(";"),
        ]),
        ["18", "S1-NA1", "S1", "treated", "14", "NA", "200"].join(";"),
        ["19", "S2-NA2", "S2", "vehicle", "N/A", "NaN", "201"].join(";"),
        ["20", "S3-NA3", "S3", "sham", "null", "None", "."].join(";"),
        "",
      ].join("\n");
      await writeFile(semiFull, rows, "utf8");

      const expectedHeaders = ["__unnamed_0", "sample_id", "site", "condition", "age_days", "value", "value__2"];
      const streamedHeaders = await readCsvHeaderStreaming(semiFull, semiRel);
      assert.deepEqual(streamedHeaders, expectedHeaders);

      const profile = await profileCsvFile(semiFull, semiRel);
      assert.equal(profile.delimiter, ";");
      assert.equal(profile.rowCount, 21);
      assert.deepEqual(profile.columns.map((c) => c.name), expectedHeaders);
      const valCol = profile.columns.find((c) => c.name === "value")!;
      assert.equal(valCol.numericFraction, 1, "NA/NaN/None sentinels must not degrade numericFraction");
      assert.equal(valCol.nonEmptyCount, 18);
      const val2Col = profile.columns.find((c) => c.name === "value__2")!;
      assert.equal(val2Col.numericFraction, 1);
      assert.equal(val2Col.nonEmptyCount, 20);

      const streamedProfile = await profileCsvFileStreaming(semiFull, semiRel);
      assert.equal(streamedProfile.delimiter, ";");
      assert.deepEqual(streamedProfile.columns.map((c) => c.name), expectedHeaders);
      assert.equal(streamedProfile.columns.find((c) => c.name === "value")?.numericFraction, 1);

      const twoGroupDesign = {
        input_csv: semiRel,
        value_column: "value",
        comparison: {
          kind: "two-group" as const,
          condition_column: "condition",
          group_a: "treated",
          group_b: "vehicle",
          control_label: "sham",
        },
        unit_column: "sample_id",
        group_columns: ["site"],
      };
      validateCheckDesignAgainstCsv(twoGroupDesign, profile);

      const plannedTwoGroup = planDeterministicBreakIts(twoGroupDesign, profile);
      assert.ok(plannedTwoGroup.every((p) => p.params.delimiter === ";"));

      const thresholdDesign = {
        input_csv: semiRel,
        value_column: "value",
        comparison: {
          kind: "threshold" as const,
          threshold_column: "age_days",
          cutoff: 22,
        },
      };
      validateCheckDesignAgainstCsv(thresholdDesign, profile);

      // Run all 6 Break-It scripts on the semicolon + unnamed + duplicate-header + NA CSV!
      const runs = [
        {
          kind: "leave-one-group-out" as const,
          params: buildLeaveOneGroupOutParams({
            input_csv: `sources/${semiRel}`,
            delimiter: ";",
            group_column: "site",
            condition_column: "condition",
            value_column: "value",
            group_a: "treated",
            group_b: "vehicle",
          }),
        },
        {
          kind: "cutoff-sweep" as const,
          params: buildCutoffSweepParams({
            input_csv: `sources/${semiRel}`,
            delimiter: ";",
            threshold_column: "age_days",
            value_column: "value",
            cutoffs: [15, 22, 26],
            baseline_cutoff: 22,
          }),
        },
        {
          kind: "duplicate-rows" as const,
          params: buildDuplicateRowsParams({
            input_csv: `sources/${semiRel}`,
            delimiter: ";",
            id_column: "sample_id",
            value_columns: ["value__2"],
          }),
        },
        {
          kind: "label-permutation" as const,
          params: buildLabelPermutationParams({
            input_csv: `sources/${semiRel}`,
            delimiter: ";",
            condition_column: "condition",
            value_column: "value",
            group_a: "treated",
            group_b: "vehicle",
            claim_assertion: "effect",
            n_permutations: 100,
            seed: 7,
          }),
        },
        {
          kind: "negative-control" as const,
          params: buildNegativeControlParams({
            input_csv: `sources/${semiRel}`,
            delimiter: ";",
            condition_column: "condition",
            value_column: "value",
            baseline_label: "vehicle",
            active_label: "treated",
            control_label: "sham",
          }),
        },
        {
          kind: "subgroup-reversal" as const,
          params: buildSubgroupReversalParams({
            input_csv: `sources/${semiRel}`,
            delimiter: ";",
            condition_column: "condition",
            value_column: "value",
            stratum_column: "site",
            group_a: "treated",
            group_b: "vehicle",
            reversal_verdict: "fragile",
          }),
        },
      ];

      for (const item of runs) {
        const work = path.join(dir, `semi-${item.kind}`);
        await mkdir(work, { recursive: true });
        const scriptPath = path.join(work, "script.py");
        const paramsPath = path.join(work, "params.json");
        const outDir = path.join(work, "out");
        await writeFile(scriptPath, createBreakItScript(item.kind), "utf8");
        await writeFile(paramsPath, JSON.stringify(item.params, null, 2), "utf8");

        const res = await runPythonScript(scriptPath, ["--params", paramsPath, "--out", outDir], dir);
        assert.equal(res.exitCode, 0, `${item.kind} failed on semicolon/NA CSV: ${res.stderr}`);
        const payload = JSON.parse(await readFile(path.join(outDir, "result.json"), "utf8")) as { verdict: string };
        assert.equal(payload.verdict, "supports", `${item.kind} expected supports on semicolon/NA CSV`);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("runDataCheck refreshes TSV row fingerprints and unitIds when a .tsv source file changes", async () => {
    const projectDir = await mkdtemp(path.join(tmpdir(), "deep-dive-t2-tsv-refresh-"));
    const now = "2026-12-18T12:00:00Z";
    try {
      const tsvRel = "fetched/bench.tsv";
      const tsvFull = path.join(projectDir, "sources", tsvRel);
      await mkdir(path.dirname(tsvFull), { recursive: true });
      await writeFile(tsvFull, "tool\tscore\nAlpha\t0.81\nBeta\t0.72\n", "utf8");

      const initialUnit = await extractCsvDataUnit(tsvFull, { unitColumn: "tool", unitKind: "global" });
      assert.deepEqual(initialUnit.unitIds, ["Alpha", "Beta"]);

      const script = `import argparse, csv, json
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument("--params", required=True)
p.add_argument("--out", required=True)
args = p.parse_args()
rows = list(csv.DictReader((Path("sources") / "fetched/bench.tsv").open("r", encoding="utf-8", newline=""), delimiter="\\t"))
best = max(rows, key=lambda r: float(r["score"]))
out = Path(args.out)
out.mkdir(parents=True, exist_ok=True)
(out / "result.json").write_text(json.dumps({
    "verdict": "supports",
    "summary": f"Top tool {best['tool']}",
    "metrics": {"top_score": float(best["score"]), "row_count": len(rows)},
}, indent=2) + "\\n", encoding="utf-8")
`;

      const check: Check = {
        id: "chk-tsv",
        kind: "data",
        title: "TSV benchmark",
        role: "primary",
        verdict: "inconclusive",
        summary: "Pending",
        dataUnit: initialUnit,
        declaredInputs: [tsvRel],
        origin: "fetched",
        scriptPath: "checks/chk-tsv/script.py",
        paramsPath: "checks/chk-tsv/params.json",
        outDir: "checks/chk-tsv/out",
        authoredBy: { actor: "agent" },
        createdAt: now,
      };

      await createProjectFolder(projectDir, {
        id: "proj-tsv",
        title: "TSV Project",
        question: "Which tool scores highest?",
        claims: [],
        checks: { "chk-tsv": check },
        createdAt: now,
        updatedAt: now,
      });
      await writeCheckFiles(projectDir, check, { script, params: {} });

      const firstRun = await runDataCheck(projectDir, "chk-tsv");
      assert.equal(firstRun.check.verdict, "supports");
      assert.deepEqual(firstRun.check.dataUnit.unitIds, ["Alpha", "Beta"]);

      // Update the TSV file and rerun; check-runner must re-fingerprint TSV rows via isTabularSourceFile!
      await writeFile(tsvFull, "tool\tscore\nAlpha\t0.81\nBeta\t0.72\nGamma\t0.94\n", "utf8");
      const secondRun = await runDataCheck(projectDir, "chk-tsv");
      assert.equal(secondRun.check.verdict, "supports");
      assert.equal(secondRun.check.result?.metrics.row_count, 3);
      assert.deepEqual(secondRun.check.dataUnit.unitIds, ["Alpha", "Beta", "Gamma"]);
      assert.equal(Object.keys(secondRun.check.dataUnit.rowFingerprintCounts).length, 3);
    } finally {
      await rm(projectDir, { recursive: true, force: true });
    }
  });
});

describe("v1.3.1 T2: Auto-normalize plain row-array result.table in check-runner and export-runner", () => {
  async function setupTableProject(tableExprPython: string, claimText?: string) {
    const projectDir = await mkdtemp(path.join(tmpdir(), "deep-dive-t2-table-norm-"));
    const exportDir = path.join(tmpdir(), `deep-dive-t2-table-export-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const now = "2026-12-18T12:00:00Z";

    await mkdir(path.join(projectDir, "sources"), { recursive: true });
    const dataPath = path.join(projectDir, "sources", "input.csv");
    await writeFile(dataPath, "k,v\na,1\n", "utf8");
    const dataHash = await sha256File(dataPath);

    const script = `import argparse, json
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument("--params", required=True)
p.add_argument("--out", required=True)
args = p.parse_args()
out = Path(args.out)
out.mkdir(parents=True, exist_ok=True)
payload = {
    "verdict": "supports",
    "summary": "Row-array table test.",
    "metrics": {"n": 2},
    "table": ${tableExprPython},
}
(out / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")
`;

    const check: Check = {
      id: "chk-tab",
      kind: "data",
      title: "Table normalization check",
      role: "primary",
      verdict: "inconclusive",
      summary: "Pending",
      dataUnit: {
        unitIds: [],
        inputHashes: [dataHash],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: {},
      },
      declaredInputs: ["input.csv"],
      scriptPath: "checks/chk-tab/script.py",
      paramsPath: "checks/chk-tab/params.json",
      outDir: "checks/chk-tab/out",
      authoredBy: { actor: "agent" },
      createdAt: now,
    };

    const claims: Claim[] = claimText
      ? [
          {
            id: "clm-tab",
            text: claimText,
            evidence: [{ checkId: "chk-tab", role: "primary" }],
            authoredBy: { actor: "agent" },
            createdAt: now,
            updatedAt: now,
          },
        ]
      : [];

    await createProjectFolder(projectDir, {
      id: "proj-tab",
      title: "Table Norm",
      question: "Does table normalization hold?",
      claims,
      checks: { "chk-tab": check },
      createdAt: now,
      updatedAt: now,
    });
    await writeCheckFiles(projectDir, check, { script, params: {} });

    return {
      projectDir,
      exportDir,
      check,
      script,
      cleanup: async () => {
        await Promise.all([
          rm(projectDir, { recursive: true, force: true }),
          rm(exportDir, { recursive: true, force: true }),
        ]);
      },
    };
  }

  test("normalizes row array with unique column, persists canonical KeyedTable on disk, stays fresh, and replays cleanly", async () => {
    const { projectDir, exportDir, check, script, cleanup } = await setupTableProject(
      '[{"group": "dup", "tool": "A", "value": 0.8}, {"group": "dup", "tool": "B", "value": 0.9}]',
      "Tool A scored {{chk-tab:table[A].value:.1f}} and Tool B scored {{chk-tab:table[B].value:.1f}}.",
    );
    try {
      // Staged execution also persists canonical KeyedTable in outputFiles and hashes it.
      const staged = await executeStagedDataCheck(projectDir, check, { script, params: {} });
      assert.equal(staged.updatedCheck.verdict, "supports");
      assert.deepEqual(staged.updatedCheck.result?.table, {
        keyColumn: "tool",
        columns: ["group", "tool", "value"],
        rows: [
          { group: "dup", tool: "A", value: 0.8 },
          { group: "dup", tool: "B", value: 0.9 },
        ],
      });
      const stagedResultJson = JSON.parse(staged.outputFiles[0]!.bytes.toString("utf8")) as { table: unknown };
      assert.deepEqual(stagedResultJson.table, staged.updatedCheck.result?.table);

      // runDataCheck persists canonical KeyedTable on disk, stays fresh (isStale === false), and resolves live values!
      const ran = await runDataCheck(projectDir, "chk-tab");
      assert.equal(ran.check.verdict, "supports");
      assert.equal(ran.check.result?.table?.keyColumn, "tool");
      assert.equal(ran.evaluated.claims[0]?.renderedText, "Tool A scored 0.8 and Tool B scored 0.9.");
      assert.equal(ran.evaluated.checkFreshness["chk-tab"]?.isStale, false);

      const savedOnDisk = JSON.parse(
        await readFile(path.join(projectDir, "checks/chk-tab/out/result.json"), "utf8"),
      ) as { table: unknown };
      assert.deepEqual(savedOnDisk.table, ran.check.result?.table);

      const onDiskHashes = await readOnDiskCheckHashes(projectDir, ran.project);
      assert.equal(evaluateCheckFreshness(ran.check, onDiskHashes["chk-tab"]).isStale, false);

      // Exported run_all.py re-executes the original row-array script and passes cleanly!
      const exported = await exportReproducibleBundle(projectDir, exportDir);
      const replay = await runPythonScript(exported.runAllPath);
      assert.equal(replay.exitCode, 0, `run_all.py failed:\nstdout=${replay.stdout}\nstderr=${replay.stderr}`);
      const replayedDisk = JSON.parse(
        await readFile(path.join(exportDir, "checks/chk-tab/out/result.json"), "utf8"),
      ) as { table: { keyColumn: string } };
      assert.equal(replayedDisk.table.keyColumn, "tool");
    } finally {
      await cleanup();
    }
  });

  test("Astra m1 / Fable m10 parity: integer-like column names (['id', '2025']) and float-integer keys normalize identically in TS and Python run_all.py", async () => {
    const { projectDir, exportDir, cleanup } = await setupTableProject(
      '[{"id": "Alpha", "2025": 1.0}, {"id": "Beta", "2025": 2.0}]',
      "Row 1 is {{chk-tab:table[1].id}} and Row 2 is {{chk-tab:table[2].id}}.",
    );
    try {
      const ran = await runDataCheck(projectDir, "chk-tab");
      assert.equal(ran.check.verdict, "supports");
      assert.deepEqual(ran.check.result?.table, {
        keyColumn: "2025",
        columns: ["2025", "id"],
        rows: [
          { "2025": 1, id: "Alpha" },
          { "2025": 2, id: "Beta" },
        ],
      });
      assert.equal(ran.evaluated.claims[0]?.renderedText, "Row 1 is Alpha and Row 2 is Beta.");
      assert.equal(ran.evaluated.checkFreshness["chk-tab"]?.isStale, false);

      const exported = await exportReproducibleBundle(projectDir, exportDir);
      const replay = await runPythonScript(exported.runAllPath);
      assert.equal(replay.exitCode, 0, `run_all.py failed:\nstdout=${replay.stdout}\nstderr=${replay.stderr}`);
    } finally {
      await cleanup();
    }
  });

  test("synthesizes 1-based row_index (or _row_index if row_index exists) when no column is unique non-null", async () => {
    const case1 = await setupTableProject(
      '[{"grp": "x", "val": 1}, {"grp": "x", "val": 1}]',
      "First row val is {{chk-tab:table[1].val}}.",
    );
    try {
      const ran = await runDataCheck(case1.projectDir, "chk-tab");
      assert.equal(ran.check.verdict, "supports");
      assert.deepEqual(ran.check.result?.table, {
        keyColumn: "row_index",
        columns: ["row_index", "grp", "val"],
        rows: [
          { row_index: 1, grp: "x", val: 1 },
          { row_index: 2, grp: "x", val: 1 },
        ],
      });
      assert.equal(ran.evaluated.claims[0]?.renderedText, "First row val is 1.");
      assert.equal(ran.evaluated.checkFreshness["chk-tab"]?.isStale, false);

      const exported = await exportReproducibleBundle(case1.projectDir, case1.exportDir);
      const replay = await runPythonScript(exported.runAllPath);
      assert.equal(replay.exitCode, 0, `run_all.py failed:\nstdout=${replay.stdout}\nstderr=${replay.stderr}`);
    } finally {
      await case1.cleanup();
    }

    const case2 = await setupTableProject(
      '[{"row_index": "dup", "val": None}, {"row_index": "dup", "val": 2}]',
      "Second row val is {{chk-tab:table[2].val}}.",
    );
    try {
      const ran = await runDataCheck(case2.projectDir, "chk-tab");
      assert.equal(ran.check.verdict, "supports");
      assert.deepEqual(ran.check.result?.table, {
        keyColumn: "_row_index",
        columns: ["_row_index", "row_index", "val"],
        rows: [
          { _row_index: 1, row_index: "dup", val: null },
          { _row_index: 2, row_index: "dup", val: 2 },
        ],
      });
      assert.equal(ran.evaluated.claims[0]?.renderedText, "Second row val is 2.");

      const exported = await exportReproducibleBundle(case2.projectDir, case2.exportDir);
      const replay = await runPythonScript(exported.runAllPath);
      assert.equal(replay.exitCode, 0, `run_all.py failed:\nstdout=${replay.stdout}\nstderr=${replay.stderr}`);
    } finally {
      await case2.cleanup();
    }
  });

  test("omits empty row-array table [] and rejects non-object elements or non-scalar cells", async () => {
    const emptyCase = await setupTableProject("[]");
    try {
      const ran = await runDataCheck(emptyCase.projectDir, "chk-tab");
      assert.equal(ran.check.verdict, "supports");
      assert.equal(ran.check.result?.table, undefined);
      assert.equal(ran.evaluated.checkFreshness["chk-tab"]?.isStale, false);
      const saved = JSON.parse(
        await readFile(path.join(emptyCase.projectDir, "checks/chk-tab/out/result.json"), "utf8"),
      ) as Record<string, unknown>;
      assert.equal("table" in saved, false);

      const exported = await exportReproducibleBundle(emptyCase.projectDir, emptyCase.exportDir);
      const replay = await runPythonScript(exported.runAllPath);
      assert.equal(replay.exitCode, 0, `run_all.py failed:\nstdout=${replay.stdout}\nstderr=${replay.stderr}`);
    } finally {
      await emptyCase.cleanup();
    }

    const badCellCase = await setupTableProject('[{"tool": "A", "nested": {"x": 1}}]');
    try {
      const ran = await runDataCheck(badCellCase.projectDir, "chk-tab");
      assert.equal(ran.check.verdict, "failed");
      assert.match(ran.check.summary, /result\.table\[0\]\.nested/);
    } finally {
      await badCellCase.cleanup();
    }

    const badElemCase = await setupTableProject('["not-an-object"]');
    try {
      const ran = await runDataCheck(badElemCase.projectDir, "chk-tab");
      assert.equal(ran.check.verdict, "failed");
      assert.match(ran.check.summary, /result\.table\[0\] must be an object/);
    } finally {
      await badElemCase.cleanup();
    }
  });
});

describe("v1.3.1 T2: Export bundles externalize fetched publisher PDFs into referenceSources", () => {
  test("excludes fetched publisher PDFs & crops, bundles fetched TSVs & local PDFs, and verifies referenceSources gracefully in run_all.py", async () => {
    const projectDir = await mkdtemp(path.join(tmpdir(), "deep-dive-t2-export-ref-"));
    const exportDir = path.join(tmpdir(), `deep-dive-t2-export-ref-out-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const now = "2026-12-18T12:00:00Z";

    try {
      await mkdir(path.join(projectDir, "sources", "fetched"), { recursive: true });
      await mkdir(path.join(projectDir, "checks", "chk-local-pdf", "out"), { recursive: true });
      await mkdir(path.join(projectDir, "checks", "chk-fetched-pdf", "out"), { recursive: true });

      const localCsvPath = path.join(projectDir, "sources", "local.csv");
      const localPdfPath = path.join(projectDir, "sources", "local-paper.pdf");
      const fetchedTsvPath = path.join(projectDir, "sources", "fetched", "ext-table.tsv");
      const fetchedPdfPath = path.join(projectDir, "sources", "fetched", "publisher-2025.pdf");
      const localCropPath = path.join(projectDir, "checks", "chk-local-pdf", "out", "crop.png");
      const fetchedCropPath = path.join(projectDir, "checks", "chk-fetched-pdf", "out", "crop.png");

      await writeFile(localCsvPath, "k,v\nx,10\n", "utf8");
      await writeFile(localPdfPath, "%PDF-1.4 local user manuscript\n", "utf8");
      await writeFile(fetchedTsvPath, "model\tauroc\nModelA\t0.91\nModelB\t0.84\n", "utf8");
      const fetchedPdfBytes = Buffer.from("%PDF-1.4 copyrighted publisher article content\n", "utf8");
      await writeFile(fetchedPdfPath, fetchedPdfBytes);
      await writeFile(localCropPath, "PNG-LOCAL-CROP", "utf8");
      await writeFile(fetchedCropPath, "PNG-FETCHED-CROP", "utf8");

      const [localCsvHash, localPdfHash, fetchedTsvHash, fetchedPdfHash] = await Promise.all([
        sha256File(localCsvPath),
        sha256File(localPdfPath),
        sha256File(fetchedTsvPath),
        sha256File(fetchedPdfPath),
      ]);

      const fetchedSources: FetchedSourceRecord[] = [
        {
          relPath: "fetched/publisher-2025.pdf",
          title: "Publisher Study 2025",
          requestedUrl: "https://publisher.example/article/10.1000/xyz",
          finalUrl: "https://publisher.example/pdf/xyz.pdf",
          host: "publisher.example",
          retrievedAt: now,
          sha256: fetchedPdfHash,
          sizeBytes: fetchedPdfBytes.length,
          kind: "paper",
          doi: "10.1000/xyz",
          reason: "Independent literature confirmation",
        },
        {
          relPath: "fetched/ext-table.tsv",
          title: "Public Benchmark TSV",
          requestedUrl: "https://data.example/ext-table.tsv",
          finalUrl: "https://data.example/ext-table.tsv",
          host: "data.example",
          retrievedAt: now,
          sha256: fetchedTsvHash,
          sizeBytes: 38,
          kind: "table",
          reason: "Public evaluation scores",
        },
      ];

      const tsvScript = `import argparse, csv, json
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument("--params", required=True)
p.add_argument("--out", required=True)
args = p.parse_args()
rows = list(csv.DictReader((Path("sources") / "fetched/ext-table.tsv").open("r", encoding="utf-8", newline=""), delimiter="\\t"))
local_rows = list(csv.DictReader((Path("sources") / "local.csv").open("r", encoding="utf-8", newline="")))
out = Path(args.out)
out.mkdir(parents=True, exist_ok=True)
(out / "result.json").write_text(json.dumps({
    "verdict": "supports",
    "summary": "Fetched TSV verified.",
    "metrics": {"top_auroc": float(rows[0]["auroc"]), "local_v": float(local_rows[0]["v"])},
}, indent=2) + "\\n", encoding="utf-8")
`;

      const dataCheck: Check = {
        id: "chk-data",
        kind: "data",
        title: "Fetched TSV + local CSV check",
        role: "primary",
        verdict: "inconclusive",
        summary: "Pending",
        dataUnit: {
          unitIds: [],
          inputHashes: [localCsvHash, fetchedTsvHash],
          derivedFromHashes: [fetchedPdfHash],
          cohortIds: [],
          rowFingerprintCounts: {},
        },
        declaredInputs: ["local.csv", "fetched/ext-table.tsv"],
        scriptPath: "checks/chk-data/script.py",
        paramsPath: "checks/chk-data/params.json",
        outDir: "checks/chk-data/out",
        authoredBy: { actor: "agent" },
        createdAt: now,
      };

      const localPassageCheck: Check = {
        id: "chk-local-pdf",
        kind: "passage",
        title: "Local PDF excerpt",
        role: "context",
        verdict: "supports",
        summary: "Local PDF supports finding",
        dataUnit: {
          unitIds: [],
          inputHashes: [localPdfHash],
          derivedFromHashes: [],
          cohortIds: [],
          rowFingerprintCounts: {},
        },
        declaredInputs: ["local-paper.pdf"],
        passage: {
          sourceFile: "local-paper.pdf",
          sourceHash: localPdfHash,
          page: 1,
          quote: "Local user quote",
          cropPath: "checks/chk-local-pdf/out/crop.png",
        },
        authoredBy: { actor: "agent" },
        createdAt: now,
      };

      const fetchedPassageCheck: Check = {
        id: "chk-fetched-pdf",
        kind: "passage",
        title: "Fetched publisher PDF excerpt",
        role: "replication",
        verdict: "supports",
        summary: "Fetched publisher PDF supports finding",
        dataUnit: {
          unitIds: [],
          inputHashes: [fetchedPdfHash],
          derivedFromHashes: [],
          cohortIds: [],
          rowFingerprintCounts: {},
        },
        declaredInputs: ["fetched/publisher-2025.pdf"],
        origin: "fetched",
        passage: {
          sourceFile: "fetched/publisher-2025.pdf",
          sourceHash: fetchedPdfHash,
          page: 3,
          quote: "Published confirmation quote",
          cropPath: "checks/chk-fetched-pdf/out/crop.png",
        },
        authoredBy: { actor: "agent" },
        createdAt: now,
      };

      const claim: Claim = {
        id: "clm-1",
        text: "ModelA reaches AUROC {{chk-data:top_auroc:.2f}} with local value {{chk-data:local_v:.0f}}.",
        evidence: [
          { checkId: "chk-data", role: "primary" },
          { checkId: "chk-local-pdf", role: "context" },
          { checkId: "chk-fetched-pdf", role: "replication" },
        ],
        authoredBy: { actor: "agent" },
        createdAt: now,
        updatedAt: now,
      };

      await createProjectFolder(projectDir, {
        id: "proj-export-ref",
        title: "Export Reference Test",
        question: "Does export respect publisher PDF boundaries?",
        claims: [claim],
        checks: {
          "chk-data": dataCheck,
          "chk-local-pdf": localPassageCheck,
          "chk-fetched-pdf": fetchedPassageCheck,
        },
        fetchedSources,
        createdAt: now,
        updatedAt: now,
      });
      await writeCheckFiles(projectDir, dataCheck, { script: tsvScript, params: {} });

      const ran = await runDataCheck(projectDir, "chk-data");
      assert.equal(ran.check.verdict, "supports");

      const exported = await exportReproducibleBundle(projectDir, exportDir);

      // 1. Exported files: local PDF, local CSV, fetched TSV bundled; fetched publisher PDF & its crop NOT bundled!
      assert.deepEqual(exported.exportedSources, ["fetched/ext-table.tsv", "local-paper.pdf", "local.csv"]);
      assert.equal(await fileExists(path.join(exportDir, "sources", "local.csv")), true);
      assert.equal(await fileExists(path.join(exportDir, "sources", "local-paper.pdf")), true);
      assert.equal(await fileExists(path.join(exportDir, "sources", "fetched", "ext-table.tsv")), true);
      assert.equal(await fileExists(path.join(exportDir, "sources", "fetched", "publisher-2025.pdf")), false);
      assert.equal(await fileExists(path.join(exportDir, "checks", "chk-local-pdf", "out", "crop.png")), true);
      assert.equal(await fileExists(path.join(exportDir, "checks", "chk-fetched-pdf", "out", "crop.png")), false);

      // 2. referenceSources returned and written into expected/manifest.json
      assert.deepEqual(exported.referenceSources, [
        {
          relPath: "fetched/publisher-2025.pdf",
          title: "Publisher Study 2025",
          finalUrl: "https://publisher.example/pdf/xyz.pdf",
          sha256: fetchedPdfHash,
          doi: "10.1000/xyz",
          retrievedAt: now,
        },
      ]);
      const manifest = JSON.parse(
        await readFile(path.join(exportDir, "expected", "manifest.json"), "utf8"),
      ) as {
        exportedSources: Record<string, string>;
        referenceSources: Array<{ relPath: string; finalUrl: string; sha256: string; doi?: string }>;
      };
      assert.equal("fetched/publisher-2025.pdf" in manifest.exportedSources, false);
      assert.deepEqual(manifest.referenceSources, exported.referenceSources);

      // 3. run_all.py succeeds (exit 0) when reference PDF is absent, reporting status "not_bundled"
      const replayAbsent = await runPythonScript(exported.runAllPath);
      assert.equal(
        replayAbsent.exitCode,
        0,
        `run_all.py failed with absent reference PDF:\nstdout=${replayAbsent.stdout}\nstderr=${replayAbsent.stderr}`,
      );
      const reportAbsent = JSON.parse(replayAbsent.stdout) as {
        ok: boolean;
        referenceSources: Array<{ relPath: string; status: string; finalUrl: string; sha256: string }>;
        verifiedChecks: Array<{ checkId: string; status?: string }>;
      };
      assert.equal(reportAbsent.ok, true);
      assert.deepEqual(reportAbsent.referenceSources, [
        {
          relPath: "fetched/publisher-2025.pdf",
          status: "not_bundled",
          finalUrl: "https://publisher.example/pdf/xyz.pdf",
          sha256: fetchedPdfHash,
        },
      ]);
      const fetchedPassageReport = reportAbsent.verifiedChecks.find((c) => c.checkId === "chk-fetched-pdf");
      assert.equal(fetchedPassageReport?.status, "not_bundled");

      // 4. When user supplies the matching PDF locally at sources/fetched/publisher-2025.pdf, run_all.py verifies it!
      const suppliedPdfPath = path.join(exportDir, "sources", "fetched", "publisher-2025.pdf");
      await writeFile(suppliedPdfPath, fetchedPdfBytes);
      const replaySupplied = await runPythonScript(exported.runAllPath);
      assert.equal(
        replaySupplied.exitCode,
        0,
        `run_all.py failed with valid supplied PDF:\nstdout=${replaySupplied.stdout}\nstderr=${replaySupplied.stderr}`,
      );
      const reportSupplied = JSON.parse(replaySupplied.stdout) as {
        ok: boolean;
        verifiedSources: string[];
        referenceSources: Array<{ relPath: string; status: string }>;
      };
      assert.equal(reportSupplied.ok, true);
      assert.equal(reportSupplied.referenceSources[0]?.status, "verified");
      assert.ok(reportSupplied.verifiedSources.includes("fetched/publisher-2025.pdf"));

      // 5. When user supplies a tampered PDF at sources/fetched/publisher-2025.pdf, run_all.py FAILS on hash mismatch!
      await writeFile(suppliedPdfPath, "%PDF-1.4 TAMPERED CONTENT\n", "utf8");
      const replayTampered = await runPythonScript(exported.runAllPath);
      assert.notEqual(replayTampered.exitCode, 0);
      assert.match(replayTampered.stdout, /SHA-256 mismatch/);
      assert.match(replayTampered.stdout, /fetched\/publisher-2025\.pdf/);

      // 6. Removing the tampered reference PDF restores exit 0, whereas removing a bundled local PDF fails strictly!
      await rm(suppliedPdfPath);
      const replayRestored = await runPythonScript(exported.runAllPath);
      assert.equal(replayRestored.exitCode, 0);

      await rm(path.join(exportDir, "sources", "local-paper.pdf"));
      const replayMissingLocal = await runPythonScript(exported.runAllPath);
      assert.notEqual(replayMissingLocal.exitCode, 0);
      assert.match(replayMissingLocal.stdout, /local-paper\.pdf/);

      // 7. Fable m11: tampering passage.sourceHash against referenceSources[].sha256 fails run_all.py instead of reporting not_bundled!
      await writeFile(path.join(exportDir, "sources", "local-paper.pdf"), "%PDF-1.4 local user manuscript\n", "utf8");
      const fetchedCheckPath = path.join(exportDir, "checks", "chk-fetched-pdf", "check.json");
      const origFetchedCheckText = await readFile(fetchedCheckPath, "utf8");
      const tamperedCheck = JSON.parse(origFetchedCheckText) as { passage: { sourceHash: string } };
      tamperedCheck.passage.sourceHash = "0".repeat(64);
      await writeFile(fetchedCheckPath, JSON.stringify(tamperedCheck, null, 2), "utf8");
      const replayPassageHashMismatch = await runPythonScript(exported.runAllPath);
      assert.notEqual(replayPassageHashMismatch.exitCode, 0);
      assert.match(replayPassageHashMismatch.stdout, /passage sourceHash mismatch/);

      // 8. Astra #10c: concurrent fetched PDF replacement between evaluation and referenceSources
      //    verification MUST fail export loudly instead of writing a mismatched referenceSources[].sha256!
      const driftedExportDir = path.join(tmpdir(), `deep-dive-t2-export-pdf-drift-${Date.now()}-${Math.random().toString(16).slice(2)}`);
      const origFetchedPdfBytes = await readFile(fetchedPdfPath);
      try {
        await assert.rejects(
          () =>
            exportReproducibleBundle(projectDir, driftedExportDir, {
              readOnDiskHashesFn: async (dir, proj) => {
                const hashes = await readOnDiskCheckHashes(dir, proj);
                await writeFile(fetchedPdfPath, "%PDF-1.4 CONCURRENTLY REPLACED PDF\n", "utf8");
                return hashes;
              },
            }),
          /reference source "fetched\/publisher-2025\.pdf" changed during export/,
          "Export must reject concurrent fetched PDF mutation instead of emitting a self-contradictory manifest",
        );
      } finally {
        await writeFile(fetchedPdfPath, origFetchedPdfBytes);
        await rm(driftedExportDir, { recursive: true, force: true });
      }
    } finally {
      await Promise.all([
        rm(projectDir, { recursive: true, force: true }),
        rm(exportDir, { recursive: true, force: true }),
      ]);
    }
  });

  test("Astra M11 & m3: stale checks attached only to retired claims do not block export, active stale checks still fail, and data checks declaring fetched publisher PDFs fail clearly", async () => {
    const projectDir = await mkdtemp(path.join(tmpdir(), "deep-dive-t2-export-stale-"));
    const exportDir = path.join(tmpdir(), `deep-dive-t2-export-stale-out-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const exportDirFail = path.join(tmpdir(), `deep-dive-t2-export-fail-out-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const now = "2026-12-18T12:00:00Z";

    try {
      await mkdir(path.join(projectDir, "sources", "fetched"), { recursive: true });
      const localCsvPath = path.join(projectDir, "sources", "local.csv");
      const fetchedPdfPath = path.join(projectDir, "sources", "fetched", "pub.pdf");
      await writeFile(localCsvPath, "k,v\nx,10\n", "utf8");
      await writeFile(fetchedPdfPath, "%PDF-1.4 publisher paper\n", "utf8");
      const [localCsvHash, fetchedPdfHash] = await Promise.all([sha256File(localCsvPath), sha256File(fetchedPdfPath)]);

      const script = `import argparse, json
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument("--params", required=True)
p.add_argument("--out", required=True)
args = p.parse_args()
out = Path(args.out)
out.mkdir(parents=True, exist_ok=True)
(out / "result.json").write_text(json.dumps({"verdict": "supports", "summary": "Ok", "metrics": {"v": 10}}, indent=2) + "\\n", encoding="utf-8")
`;
      const activeCheck: Check = {
        id: "chk-active",
        kind: "data",
        title: "Active check",
        role: "primary",
        verdict: "inconclusive",
        summary: "Pending",
        dataUnit: { unitIds: [], inputHashes: [localCsvHash], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
        declaredInputs: ["local.csv"],
        scriptPath: "checks/chk-active/script.py",
        paramsPath: "checks/chk-active/params.json",
        outDir: "checks/chk-active/out",
        authoredBy: { actor: "agent" },
        createdAt: now,
      };
      // Stale passage check referencing a deleted source file, linked ONLY to a retired claim.
      const retiredStaleCheck: Check = {
        id: "chk-retired-stale",
        kind: "passage",
        title: "Deleted paper excerpt",
        role: "context",
        verdict: "supports",
        summary: "From deleted paper",
        dataUnit: { unitIds: [], inputHashes: ["d".repeat(64)], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
        declaredInputs: ["deleted-paper.pdf"],
        passage: { sourceFile: "deleted-paper.pdf", sourceHash: "d".repeat(64), page: 1, quote: "Deleted" },
        authoredBy: { actor: "agent" },
        createdAt: now,
      };
      const activeClaim: Claim = {
        id: "clm-active",
        text: "Value is {{chk-active:v}}.",
        evidence: [{ checkId: "chk-active", role: "primary" }],
        authoredBy: { actor: "scientist" },
        createdAt: now,
        updatedAt: now,
      };
      const retiredClaim: Claim = {
        id: "clm-retired",
        text: "Retired finding from deleted source.",
        evidence: [{ checkId: "chk-retired-stale", role: "context" }],
        retiredAt: now,
        retiredReason: "Source removed by user",
        authoredBy: { actor: "scientist" },
        createdAt: now,
        updatedAt: now,
      };

      await createProjectFolder(projectDir, {
        id: "proj-stale-retired",
        title: "Stale Retired Export Test",
        question: "Does retired stale check avoid blocking export?",
        claims: [activeClaim, retiredClaim],
        checks: { "chk-active": activeCheck, "chk-retired-stale": retiredStaleCheck },
        fetchedSources: [
          {
            relPath: "fetched/pub.pdf",
            title: "Publisher Paper",
            requestedUrl: "https://pub.example/pub.pdf",
            finalUrl: "https://pub.example/pub.pdf",
            host: "pub.example",
            retrievedAt: now,
            sha256: fetchedPdfHash,
            sizeBytes: 25,
            kind: "paper",
            reason: "Ref paper",
          },
        ],
        createdAt: now,
        updatedAt: now,
      });
      await writeCheckFiles(projectDir, activeCheck, { script, params: {} });
      await runDataCheck(projectDir, "chk-active");

      // 1. Stale check attached only to retired claim is skipped with warning; export & run_all.py both succeed!
      const exported = await exportReproducibleBundle(projectDir, exportDir);
      assert.deepEqual(exported.exportedChecks, ["chk-active"]);
      assert.equal(exported.skippedChecks.some((s) => s.checkId === "chk-retired-stale"), true);
      const replay = await runPythonScript(exported.runAllPath);
      assert.equal(replay.exitCode, 0, `run_all.py failed:\nstdout=${replay.stdout}\nstderr=${replay.stderr}`);

      // 2. If an active claim links a stale check, export MUST still fail loudly!
      const projRaw = await readFile(path.join(projectDir, "claims.json"), "utf8");
      const claimsDoc = JSON.parse(projRaw) as { claims: Claim[] };
      claimsDoc.claims[0]!.evidence.push({ checkId: "chk-retired-stale", role: "context" });
      await writeFile(path.join(projectDir, "claims.json"), JSON.stringify(claimsDoc, null, 2), "utf8");
      await assert.rejects(
        () => exportReproducibleBundle(projectDir, exportDirFail),
        /Cannot export bundle: check "chk-retired-stale" is stale/,
      );

      // 3. Astra m3: data check declaring a fetched publisher PDF fails export clearly!
      const claimsForPdfData = JSON.parse(projRaw) as { claims: Claim[] };
      claimsForPdfData.claims[0]!.evidence.push({ checkId: "chk-pdf-data", role: "context" });
      await writeFile(path.join(projectDir, "claims.json"), JSON.stringify(claimsForPdfData, null, 2), "utf8");
      const pdfDataCheck: Check = {
        ...activeCheck,
        id: "chk-pdf-data",
        declaredInputs: ["fetched/pub.pdf"],
        dataUnit: { unitIds: [], inputHashes: [fetchedPdfHash], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
        scriptPath: "checks/chk-pdf-data/script.py",
        paramsPath: "checks/chk-pdf-data/params.json",
        outDir: "checks/chk-pdf-data/out",
      };
      await writeCheckFiles(projectDir, pdfDataCheck, { script, params: {} });
      await runDataCheck(projectDir, "chk-pdf-data");
      await assert.rejects(
        () => exportReproducibleBundle(projectDir, exportDirFail),
        /data check "chk-pdf-data" depends on fetched publisher PDF "fetched\/pub\.pdf"/,
      );
    } finally {
      await Promise.all([
        rm(projectDir, { recursive: true, force: true }),
        rm(exportDir, { recursive: true, force: true }),
        rm(exportDirFail, { recursive: true, force: true }),
      ]);
    }
  });
});
