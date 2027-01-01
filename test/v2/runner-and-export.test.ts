import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  CheckAbortedError,
  CheckTimeoutError,
  CONDA_ENVIRONMENT_FILE,
  DEFAULT_AGENT_CHECK_TIMEOUT_MS,
  DEFAULT_DETERMINISTIC_CHECK_TIMEOUT_MS,
  executeStagedDataCheck,
  RESOLVED_REQUIREMENTS_LOCK_FILE,
  runDataCheck,
  updateCheckParamsAndRerun,
  V2_CHECK_RUNS_TEMP_SUBDIR,
} from "../../src/v2/check-runner.ts";
import {
  computeClaimWordingBasis,
  computeQuestionAnswerBasisBrowser,
  isQuestionAnswerBasisStale,
} from "../../src/v2/draft-renderer.ts";
import { computeTargetCheckRunHash, evaluateCheckFreshness, evaluateProject } from "../../src/v2/evaluator.ts";
import { exportReproducibleBundle } from "../../src/v2/export-runner.ts";
import { REQUIREMENTS_LOCK_FILE, resolveRequirementsLockPath } from "../../src/v2/python-env.ts";
import {
  createProjectFolder,
  extractCsvDataUnit,
  readCheckParams,
  readOnDiskCheckHashes,
  readProject,
  sha256File,
  validateCheckEnvironmentSpec,
  writeCheckFiles,
  writeProject,
} from "../../src/v2/store.ts";
import type { Check, Claim, SourceSamplingRecord } from "../../src/v2/types.ts";

const execFileAsync = promisify(execFile);

const GROWTH_CSV = [
  "plate,strain,condition,growth_rate",
  "P1,wild-type,vehicle,1.00",
  "P1,wild-type,treated,1.20",
  "P2,wild-type,vehicle,1.00",
  "P2,wild-type,treated,1.18",
  "P1,kxra-ko,vehicle,1.00",
  "P1,kxra-ko,treated,1.01",
  "",
].join("\n");

const GROWTH_CHECK_SCRIPT = `import argparse
import csv
import json
from pathlib import Path

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--params", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    params = json.loads(Path(args.params).read_text(encoding="utf-8"))
    csv_path = Path("sources") / params["input_file"]
    min_rise_pct = float(params["min_rise_pct"])

    by_strain = {}
    with csv_path.open("r", encoding="utf-8", newline="") as handle:
        for row in csv.DictReader(handle):
            strain = row["strain"]
            cond = row["condition"]
            val = float(row["growth_rate"])
            by_strain.setdefault(strain, {}).setdefault(cond, []).append(val)

    table_rows = []
    for strain in sorted(by_strain.keys()):
        veh = sum(by_strain[strain]["vehicle"]) / len(by_strain[strain]["vehicle"])
        trt = sum(by_strain[strain]["treated"]) / len(by_strain[strain]["treated"])
        delta_pct = ((trt - veh) / veh) * 100.0
        table_rows.append({"strain": strain, "delta_pct": round(delta_pct, 4)})

    wt_delta = next(r["delta_pct"] for r in table_rows if r["strain"] == "wild-type")
    verdict = "supports" if wt_delta >= min_rise_pct else "contradicts"
    summary = f"WT delta is {wt_delta:.2f}% against threshold {min_rise_pct:.1f}%."

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "plot.svg").write_text(
        '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20"/></svg>\\n',
        encoding="utf-8",
    )
    payload = {
        "verdict": verdict,
        "summary": summary,
        "metrics": {
            "wt_rise_pct": wt_delta,
            "threshold_pct": min_rise_pct,
            "passed_threshold": wt_delta >= min_rise_pct,
        },
        "table": {
            "keyColumn": "strain",
            "columns": ["strain", "delta_pct"],
            "rows": table_rows,
        },
        "figurePath": "plot.svg",
    }
    (out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")

if __name__ == "__main__":
    main()
`;

async function createSampleWorkspace(options?: {
  script?: string;
  params?: Record<string, unknown>;
  withPassageAndParent?: boolean;
}): Promise<{ projectDir: string; cleanup: () => Promise<void> }> {
  const projectDir = await mkdtemp(path.join(tmpdir(), "deep-dive-runner-test-"));
  const now = "2026-12-15T12:00:00Z";

  await mkdir(path.join(projectDir, "sources"), { recursive: true });
  const csvPath = path.join(projectDir, "sources", "growth-rates.csv");
  await writeFile(csvPath, GROWTH_CSV, "utf8");
  const csvHash = await sha256File(csvPath);

  let derivedFromHashes: string[] = [];
  const checks: Record<string, Check> = {};
  const claimEvidence: Claim["evidence"] = [{ checkId: "chk-primary", role: "primary" }];

  if (options?.withPassageAndParent) {
    const parentPdfPath = path.join(projectDir, "sources", "parent-supplement.pdf");
    await writeFile(parentPdfPath, "%PDF-1.4\nparent raw data supplement\n", "utf8");
    const parentHash = await sha256File(parentPdfPath);
    derivedFromHashes = [parentHash];

    const paperPath = path.join(projectDir, "sources", "kx417-paper.pdf");
    await writeFile(paperPath, "%PDF-1.4\nKX-417 primary paper text\n", "utf8");
    const paperHash = await sha256File(paperPath);

    checks["chk-passage"] = {
      id: "chk-passage",
      kind: "passage",
      title: "Original paper Table 1",
      role: "context",
      verdict: "supports",
      summary: "Table 1 reports increased wild-type growth.",
      dataUnit: {
        unitIds: [],
        inputHashes: [paperHash],
        derivedFromHashes: [parentHash],
        cohortIds: ["lab-1-tr9"],
        rowFingerprintCounts: {},
      },
      declaredInputs: ["kx417-paper.pdf"],
      passage: {
        sourceFile: "kx417-paper.pdf",
        sourceHash: paperHash,
        page: 2,
        figureOrTable: "Table 1",
        quote: "Wild-type TR-9 growth rate rose by 19%.",
      },
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };
    claimEvidence.push({ checkId: "chk-passage", role: "context" });
  }

  const primaryCheck: Check = {
    id: "chk-primary",
    kind: "data",
    title: "Primary WT growth rate delta",
    role: "primary",
    verdict: "inconclusive",
    summary: "Not run yet.",
    dataUnit: {
      unitKind: "global",
      unitColumn: "plate",
      unitIds: ["P1", "P2"],
      inputHashes: [csvHash],
      derivedFromHashes,
      cohortIds: ["lab-1-tr9"],
      rowFingerprintCounts: {},
    },
    declaredInputs: ["growth-rates.csv"],
    scriptPath: "checks/chk-primary/script.py",
    paramsPath: "checks/chk-primary/params.json",
    outDir: "checks/chk-primary/out",
    authoredBy: { actor: "scientist" },
    createdAt: now,
  };
  checks[primaryCheck.id] = primaryCheck;

  const claim: Claim = {
    id: "clm-wt-growth",
    text: "KX-417 increases wild-type growth by {{chk-primary:wt_rise_pct:.1f}}% (table WT={{chk-primary:table[wild-type].delta_pct:.2f}}%).",
    evidence: claimEvidence,
    authoredBy: { actor: "scientist" },
    createdAt: now,
    updatedAt: now,
  };

  await createProjectFolder(projectDir, {
    id: "proj-kx417",
    title: "KX-417 Growth Study",
    question: "Does KX-417 increase wild-type growth?",
    claims: [claim],
    checks,
    createdAt: now,
    updatedAt: now,
  });

  await writeCheckFiles(projectDir, primaryCheck, {
    script: options?.script ?? GROWTH_CHECK_SCRIPT,
    params: options?.params ?? { input_file: "growth-rates.csv", min_rise_pct: 10 },
  });

  return {
    projectDir,
    cleanup: () => rm(projectDir, { recursive: true, force: true }),
  };
}

async function runPythonScript(
  scriptPath: string,
  args: string[] = [],
  cwd: string = path.dirname(scriptPath),
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("python3", [scriptPath, ...args], {
      cwd,
      encoding: "utf8",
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

test("runDataCheck executes cleanly in isolation and records all provenance hashes", async () => {
  const { projectDir, cleanup } = await createSampleWorkspace();
  try {
    const { check, evaluated } = await runDataCheck(projectDir, "chk-primary");

    assert.equal(check.verdict, "supports");
    assert.ok(check.lastRun);
    assert.equal(check.lastRun.exitCode, 0);
    assert.match(check.lastRun.pythonVersion, /^Python 3\./);

    const expectedScriptHash = await sha256File(path.join(projectDir, "checks/chk-primary/script.py"));
    const expectedParamsHash = await sha256File(path.join(projectDir, "checks/chk-primary/params.json"));
    const expectedInputHash = await sha256File(path.join(projectDir, "sources/growth-rates.csv"));
    const expectedResultHash = await sha256File(path.join(projectDir, "checks/chk-primary/out/result.json"));

    assert.equal(check.lastRun.scriptHash, expectedScriptHash);
    assert.equal(check.lastRun.paramsHash, expectedParamsHash);
    assert.deepEqual(check.lastRun.inputHashes, { "growth-rates.csv": expectedInputHash });
    assert.equal(check.lastRun.resultHash, expectedResultHash);
    assert.deepEqual(check.dataUnit.inputHashes, [expectedInputHash]);

    assert.equal(evaluated.checkFreshness["chk-primary"]?.isStale, false);
    assert.equal(evaluated.claims[0]?.primaryStatus, "observed");
    assert.equal(
      evaluated.claims[0]?.renderedText,
      "KX-417 increases wild-type growth by 19.0% (table WT=19.00%).",
    );

    // Figure and DRAFT.md should both be published cleanly.
    const figureSvg = await readFile(path.join(projectDir, "checks/chk-primary/out/plot.svg"), "utf8");
    assert.match(figureSvg, /<svg/);
    const draftMd = await readFile(path.join(projectDir, "DRAFT.md"), "utf8");
    assert.match(draftMd, /19\.0%/);
    assert.match(draftMd, /\[Supported\]/);
  } finally {
    await cleanup();
  }
});

test("Counterexample #12: editing script.py after a run immediately flags check and claim stale (T = true)", async () => {
  const { projectDir, cleanup } = await createSampleWorkspace();
  try {
    const first = await runDataCheck(projectDir, "chk-primary");
    assert.equal(first.evaluated.checkFreshness["chk-primary"]?.isStale, false);
    assert.equal(first.evaluated.claims[0]?.predicates.T, false);

    // Mutate script.py on disk after the run.
    const scriptPath = path.join(projectDir, "checks/chk-primary/script.py");
    const original = await readFile(scriptPath, "utf8");
    await writeFile(scriptPath, `${original}\n# edited after run\n`, "utf8");

    const onDiskHashes = await readOnDiskCheckHashes(projectDir, first.project);
    const reevaluated = evaluateProject(first.project, onDiskHashes);

    assert.equal(reevaluated.checkFreshness["chk-primary"]?.isStale, true);
    assert.ok(
      reevaluated.checkFreshness["chk-primary"]?.reasons.some((r) => r.includes("script hash")),
    );
    assert.equal(reevaluated.claims[0]?.predicates.T, true);
    assert.equal(reevaluated.claims[0]?.primaryStatus, "stale");
  } finally {
    await cleanup();
  }
});

test("Counterexample #13: script reading an undeclared file in projectDir/sources/ fails loudly in isolated workspace", async () => {
  const sneakyScript = `import argparse, json
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--params", required=True)
parser.add_argument("--out", required=True)
args = parser.parse_args()

# Attempt to read an undeclared file present in projectDir/sources/.
secret = Path("sources/undeclared-secret.csv").read_text(encoding="utf-8")
out_dir = Path(args.out)
out_dir.mkdir(parents=True, exist_ok=True)
(out_dir / "result.json").write_text(json.dumps({
    "verdict": "supports",
    "summary": f"Read undeclared: {len(secret)}",
    "metrics": {"wt_rise_pct": 99.0}
}), encoding="utf-8")
`;
  const { projectDir, cleanup } = await createSampleWorkspace({ script: sneakyScript });
  try {
    // Place an undeclared file in projectDir/sources/.
    await writeFile(path.join(projectDir, "sources", "undeclared-secret.csv"), "a,b\n1,2\n", "utf8");

    const { check, evaluated } = await runDataCheck(projectDir, "chk-primary");

    assert.equal(check.verdict, "failed");
    assert.equal(check.result, undefined);
    assert.ok(check.lastRun);
    assert.notEqual(check.lastRun.exitCode, 0);
    assert.match(check.lastRun.stderrTail ?? "", /undeclared-secret\.csv|FileNotFoundError/);
    assert.equal(evaluated.claims[0]?.predicates.T, true);
    assert.equal(evaluated.claims[0]?.primaryStatus, "stale");
  } finally {
    await cleanup();
  }
});

test("Counterexample #16: script exiting 0 without writing out/result.json fails loudly and never reuses stale output", async () => {
  const { projectDir, cleanup } = await createSampleWorkspace();
  try {
    // First run succeeds and writes out/result.json.
    const first = await runDataCheck(projectDir, "chk-primary");
    assert.equal(first.check.verdict, "supports");
    assert.equal(first.check.result?.metrics.wt_rise_pct, 19);

    // Replace script.py with a no-op script that exits 0 without writing out/result.json.
    const noopScript = `import argparse
parser = argparse.ArgumentParser()
parser.add_argument("--params", required=True)
parser.add_argument("--out", required=True)
parser.parse_args()
# Intentionally write nothing and exit 0.
`;
    await writeFile(path.join(projectDir, "checks/chk-primary/script.py"), noopScript, "utf8");

    const second = await runDataCheck(projectDir, "chk-primary");

    assert.equal(second.check.verdict, "failed");
    assert.equal(second.check.result, undefined);
    assert.notEqual(second.check.lastRun?.exitCode, 0);
    assert.equal(second.check.lastRun?.resultHash, "");
    assert.match(second.check.lastRun?.stderrTail ?? "", /out\/result\.json/);
    assert.equal(second.evaluated.claims[0]?.predicates.T, true);
    assert.equal(second.evaluated.claims[0]?.primaryStatus, "stale");

    // Verify stale out/result.json was also cleared on disk.
    const outFiles = await readdir(path.join(projectDir, "checks/chk-primary/out"));
    assert.deepEqual(outFiles, []);
  } finally {
    await cleanup();
  }
});

test("runDataCheck rejects out/result.json with duplicate keyed table keys", async () => {
  const duplicateKeyScript = `import argparse, json
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--params", required=True)
parser.add_argument("--out", required=True)
args = parser.parse_args()

out_dir = Path(args.out)
out_dir.mkdir(parents=True, exist_ok=True)
(out_dir / "result.json").write_text(json.dumps({
    "verdict": "supports",
    "summary": "Duplicate row key output.",
    "metrics": {"wt_rise_pct": 19.0},
    "table": {
        "keyColumn": "strain",
        "columns": ["strain", "delta_pct"],
        "rows": [
            {"strain": "wild-type", "delta_pct": 19.0},
            {"strain": "wild-type", "delta_pct": 21.0}
        ]
    }
}), encoding="utf-8")
`;
  const { projectDir, cleanup } = await createSampleWorkspace({ script: duplicateKeyScript });
  try {
    const { check } = await runDataCheck(projectDir, "chk-primary");
    assert.equal(check.verdict, "failed");
    assert.equal(check.result, undefined);
    assert.match(check.lastRun?.stderrTail ?? "", /duplicate key/i);
  } finally {
    await cleanup();
  }
});

test("updateCheckParamsAndRerun updates params.json, reruns Python with zero LLM, flips status, and computes BriefingDiff", async () => {
  const { projectDir, cleanup } = await createSampleWorkspace();
  try {
    // Baseline run: threshold 10% -> wt_rise_pct=19% -> supports -> observed.
    const baseline = await runDataCheck(projectDir, "chk-primary");
    assert.equal(baseline.evaluated.claims[0]?.primaryStatus, "observed");
    assert.equal(baseline.evaluated.claims[0]?.predicates.K, 1);

    // Raise threshold to 25% -> wt_rise_pct=19% < 25% -> contradicts -> contradicted!
    const rerun = await updateCheckParamsAndRerun(projectDir, "chk-primary", { min_rise_pct: 25 });

    assert.equal(rerun.before.claims[0]?.primaryStatus, "observed");
    assert.equal(rerun.check.verdict, "contradicts");
    assert.equal(rerun.check.result?.metrics.threshold_pct, 25);
    assert.equal(rerun.check.result?.metrics.passed_threshold, false);
    assert.equal(rerun.after.checkFreshness["chk-primary"]?.isStale, false);
    assert.equal(rerun.after.claims[0]?.primaryStatus, "contradicted");
    assert.equal(rerun.after.claims[0]?.predicates.D, true);
    assert.equal(rerun.after.claims[0]?.predicates.K, 0);

    assert.equal(rerun.diff.statusTransitions.length, 1);
    assert.equal(rerun.diff.statusTransitions[0]?.claimId, "clm-wt-growth");
    assert.equal(rerun.diff.statusTransitions[0]?.beforeStatus, "observed");
    assert.equal(rerun.diff.statusTransitions[0]?.afterStatus, "contradicted");
    assert.equal(rerun.diff.statusTransitions[0]?.beforeK, 1);
    assert.equal(rerun.diff.statusTransitions[0]?.afterK, 0);
  } finally {
    await cleanup();
  }
});

test("Counterexample #22: exportReproducibleBundle reproduces from empty out/ and detects source & script mutations", async () => {
  const { projectDir, cleanup } = await createSampleWorkspace({ withPassageAndParent: true });
  const exportDir = await mkdtemp(path.join(tmpdir(), "deep-dive-export-test-"));
  const nonEmptyDir = await mkdtemp(path.join(tmpdir(), "deep-dive-nonempty-"));
  try {
    await runDataCheck(projectDir, "chk-primary");

    // Refuse invalid starting state: non-empty destination directory must throw.
    await writeFile(path.join(nonEmptyDir, "existing.txt"), "do not clobber\n", "utf8");
    await assert.rejects(
      () => exportReproducibleBundle(projectDir, nonEmptyDir),
      /already exists and is not empty/i,
    );

    const exported = await exportReproducibleBundle(projectDir, exportDir);
    assert.deepEqual(exported.exportedChecks, ["chk-passage", "chk-primary"]);
    // MF #10a: Export bundles ONLY exact declared input file paths of live checks (never auto-bundling
    // unreferenced parent-supplement.pdf merely because its hash appears in derivedFromHashes).
    assert.deepEqual(exported.exportedSources, [
      "growth-rates.csv",
      "kx417-paper.pdf",
    ]);

    // checks/<id>/out/ must be empty in the bundle before run_all.py runs.
    const initialOutEntries = await readdir(path.join(exportDir, "checks/chk-primary/out"));
    assert.deepEqual(initialOutEntries, []);

    // 1. Clean replay succeeds with exit code 0 and reproduces all metrics, tables, and live values.
    const cleanRun = await runPythonScript(exported.runAllPath);
    assert.equal(cleanRun.exitCode, 0, `run_all.py failed:\nstdout=${cleanRun.stdout}\nstderr=${cleanRun.stderr}`);

    const cleanReport = JSON.parse(cleanRun.stdout) as {
      ok: boolean;
      verifiedSources: string[];
      verifiedChecks: Array<{ checkId: string; verdict: string }>;
      resolvedLiveValues: Array<{ raw: string; formatted: string }>;
      errors: string[];
    };
    assert.equal(cleanReport.ok, true);
    assert.deepEqual(cleanReport.errors, []);
    assert.deepEqual(cleanReport.verifiedSources, [
      "growth-rates.csv",
      "kx417-paper.pdf",
    ]);
    assert.equal(cleanReport.verifiedChecks.length, 2);
    assert.deepEqual(
      cleanReport.resolvedLiveValues.map((v) => ({ raw: v.raw, formatted: v.formatted })),
      [
        { raw: "{{chk-primary:wt_rise_pct:.1f}}", formatted: "19.0" },
        { raw: "{{chk-primary:table[wild-type].delta_pct:.2f}}", formatted: "19.00" },
      ],
    );

    const regeneratedOut = await readdir(path.join(exportDir, "checks/chk-primary/out"));
    assert.ok(regeneratedOut.includes("result.json"));
    assert.ok(regeneratedOut.includes("plot.svg"));

    // 2a. Mutate one byte of a declared source file -> run_all.py MUST fail non-zero!
    const exportedCsvPath = path.join(exportDir, "sources", "growth-rates.csv");
    const originalCsv = await readFile(exportedCsvPath, "utf8");
    await writeFile(exportedCsvPath, originalCsv.replace("1.20", "1.21"), "utf8");

    const mutatedSourceRun = await runPythonScript(exported.runAllPath);
    assert.notEqual(mutatedSourceRun.exitCode, 0);
    const mutatedSourceReport = JSON.parse(mutatedSourceRun.stdout) as { ok: boolean; errors: string[] };
    assert.equal(mutatedSourceReport.ok, false);
    assert.ok(mutatedSourceReport.errors.some((e) => e.includes("SHA-256 mismatch")));
    await writeFile(exportedCsvPath, originalCsv, "utf8");

    // 2b. Verify unreferenced parent-supplement.pdf was NOT bundled into sources/ while derivedFromHashes is preserved.
    await assert.rejects(readFile(path.join(exportDir, "sources", "parent-supplement.pdf")));

    // 3a. Mutate script.py -> run_all.py MUST detect script.py SHA-256 mismatch before running!
    const exportedScriptPath = path.join(exportDir, "checks/chk-primary/script.py");
    const originalScript = await readFile(exportedScriptPath, "utf8");
    await writeFile(exportedScriptPath, `${originalScript}\n# tampered\n`, "utf8");

    const mutatedScriptRun = await runPythonScript(exported.runAllPath);
    assert.notEqual(mutatedScriptRun.exitCode, 0);
    const mutatedScriptReport = JSON.parse(mutatedScriptRun.stdout) as { ok: boolean; errors: string[] };
    assert.equal(mutatedScriptReport.ok, false);
    assert.ok(mutatedScriptReport.errors.some((e) => e.includes("script.py") && e.includes("SHA-256 mismatch")));
    await writeFile(exportedScriptPath, originalScript, "utf8");

    // 3b. Expected metric drift -> run_all.py MUST detect wt_rise_pct mismatch AND never overwrite out/!
    const expectedResultPath = path.join(exportDir, "expected/chk-primary/result.json");
    const originalExpectedText = await readFile(expectedResultPath, "utf8");
    const publishedOutPath = path.join(exportDir, "checks/chk-primary/out/result.json");
    const originalPublishedText = await readFile(publishedOutPath, "utf8");
    // Empty out/ to verify a failed replay NEVER publishes into checks/chk-primary/out/!
    await rm(path.join(exportDir, "checks/chk-primary/out"), { recursive: true, force: true });
    await mkdir(path.join(exportDir, "checks/chk-primary/out"), { recursive: true });

    const metricDriftedExpected = JSON.parse(originalExpectedText) as {
      metrics: Record<string, number>;
      table: { rows: Array<Record<string, unknown>> };
    };
    metricDriftedExpected.metrics.wt_rise_pct = 19.5;
    await writeFile(expectedResultPath, JSON.stringify(metricDriftedExpected, null, 2), "utf8");

    const metricDriftRun = await runPythonScript(exported.runAllPath);
    assert.notEqual(metricDriftRun.exitCode, 0);
    const metricDriftReport = JSON.parse(metricDriftRun.stdout) as { ok: boolean; errors: string[] };
    assert.equal(metricDriftReport.ok, false);
    assert.ok(metricDriftReport.errors.some((e) => e.includes("wt_rise_pct")));
    assert.deepEqual(await readdir(path.join(exportDir, "checks/chk-primary/out")), []);

    // 4. Expected keyed table cell drift -> run_all.py MUST detect table['kxra-ko'].delta_pct mismatch!
    const tableDriftedExpected = JSON.parse(originalExpectedText) as {
      table: { rows: Array<{ strain: string; delta_pct: number }> };
    };
    const koRow = tableDriftedExpected.table.rows.find((r) => r.strain === "kxra-ko");
    assert.ok(koRow);
    koRow.delta_pct += 0.25;
    await writeFile(expectedResultPath, JSON.stringify(tableDriftedExpected, null, 2), "utf8");

    const tableDriftRun = await runPythonScript(exported.runAllPath);
    assert.notEqual(tableDriftRun.exitCode, 0);
    const tableDriftReport = JSON.parse(tableDriftRun.stdout) as { ok: boolean; errors: string[] };
    assert.equal(tableDriftReport.ok, false);
    assert.ok(tableDriftReport.errors.some((e) => e.includes("table['kxra-ko'].delta_pct")));
    assert.deepEqual(await readdir(path.join(exportDir, "checks/chk-primary/out")), []);

    // Restore expected/result.json and verify clean replay repopulates out/ identically.
    await writeFile(expectedResultPath, originalExpectedText, "utf8");
    const restoredRun = await runPythonScript(exported.runAllPath);
    assert.equal(restoredRun.exitCode, 0);
    assert.equal(await readFile(publishedOutPath, "utf8"), originalPublishedText);
  } finally {
    await Promise.all([
      cleanup(),
      rm(exportDir, { recursive: true, force: true }),
      rm(nonEmptyDir, { recursive: true, force: true }),
    ]);
  }
});

test("Audit #3: runDataCheck refreshes CSV provenance on source change and clears stale provenance for multi-file/non-CSV", async () => {
  const { projectDir, cleanup } = await createSampleWorkspace();
  try {
    const first = await runDataCheck(projectDir, "chk-primary");
    assert.deepEqual(first.check.dataUnit.unitIds, ["P1", "P2"]);

    // Edit sources/growth-rates.csv with completely new plate IDs P3, P4 and re-run.
    const updatedCsv = [
      "plate,strain,condition,growth_rate",
      "P3,wild-type,vehicle,1.00",
      "P3,wild-type,treated,1.30",
      "P4,wild-type,vehicle,1.00",
      "P4,wild-type,treated,1.25",
      "P3,kxra-ko,vehicle,1.00",
      "P3,kxra-ko,treated,1.02",
      "",
    ].join("\n");
    await writeFile(path.join(projectDir, "sources/growth-rates.csv"), updatedCsv, "utf8");

    const second = await runDataCheck(projectDir, "chk-primary");
    assert.deepEqual(second.check.dataUnit.unitIds, ["P3", "P4"]);
    assert.equal(Object.keys(second.check.dataUnit.rowFingerprintCounts).length, 6);
    assert.notEqual(second.check.dataUnit.inputHashes[0], first.check.dataUnit.inputHashes[0]);

    // Multi-file check: when an input changes, stale unitIds and rowFingerprintCounts must be cleared!
    const extraFile = path.join(projectDir, "sources/extra.txt");
    await writeFile(extraFile, "v1\n", "utf8");
    const proj = await readProject(projectDir);
    const multiCheck: Check = {
      ...proj.checks["chk-primary"]!,
      id: "chk-multi",
      declaredInputs: ["growth-rates.csv", "extra.txt"],
      scriptPath: "checks/chk-multi/script.py",
      paramsPath: "checks/chk-multi/params.json",
      outDir: "checks/chk-multi/out",
      dataUnit: {
        unitKind: "global",
        unitColumn: "plate",
        unitIds: ["STALE_P1"],
        inputHashes: ["old-stale-hash"],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: { "stale-fp": 1 },
      },
      lastRun: undefined,
    };
    await writeCheckFiles(projectDir, multiCheck, {
      script: GROWTH_CHECK_SCRIPT,
      params: { input_file: "growth-rates.csv", min_rise_pct: 10 },
    });
    const multiRun = await runDataCheck(projectDir, "chk-multi");
    // Mixed tabular + non-tabular notes check: stale unitIds ("STALE_P1") and stale fingerprints
    // are cleared, fresh CSV unitIds (["P3", "P4"]) and fingerprints are preserved (ignoring non-data
    // notes/protocol files per MF #10), and rowFingerprintsTruncated is NOT set.
    assert.deepEqual(multiRun.check.dataUnit.unitIds, ["P3", "P4"]);
    assert.equal(multiRun.check.dataUnit.rowFingerprintCounts["stale-fp"], undefined);
    assert.equal(Object.keys(multiRun.check.dataUnit.rowFingerprintCounts).length, 6);
    assert.equal(multiRun.check.dataUnit.rowFingerprintsTruncated, undefined);
    assert.equal(multiRun.check.dataUnit.inputHashes.length, 2);

    // Mixed tabular + opaque binary-data check: stale unitIds are cleared to [] because opaque binary data
    // may contain unextracted sample IDs.
    await writeFile(path.join(projectDir, "sources/extra.json"), JSON.stringify({ rows: [{ x: 1 }] }), "utf8");
    const multiBinaryCheck: Check = {
      ...multiCheck,
      id: "chk-multi-bin",
      declaredInputs: ["growth-rates.csv", "extra.json"],
      scriptPath: "checks/chk-multi-bin/script.py",
      paramsPath: "checks/chk-multi-bin/params.json",
      outDir: "checks/chk-multi-bin/out",
    };
    await writeCheckFiles(projectDir, multiBinaryCheck, {
      script: GROWTH_CHECK_SCRIPT,
      params: { input_file: "growth-rates.csv", min_rise_pct: 10 },
    });
    const multiBinRun = await runDataCheck(projectDir, "chk-multi-bin");
    assert.deepEqual(multiBinRun.check.dataUnit.unitIds, []);

    // Pure non-CSV check: stale unitIds and rowFingerprintCounts are both cleared completely.
    const nonCsvCheck: Check = {
      ...proj.checks["chk-primary"]!,
      id: "chk-noncsv",
      declaredInputs: ["extra.txt"],
      scriptPath: "checks/chk-noncsv/script.py",
      paramsPath: "checks/chk-noncsv/params.json",
      outDir: "checks/chk-noncsv/out",
      dataUnit: {
        unitKind: "global",
        unitColumn: "plate",
        unitIds: ["STALE_P1"],
        inputHashes: ["old-stale-hash"],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: { "stale-fp": 1 },
      },
      lastRun: undefined,
    };
    await writeCheckFiles(projectDir, nonCsvCheck, {
      script: GROWTH_CHECK_SCRIPT,
      params: { input_file: "growth-rates.csv", min_rise_pct: 10 },
    });
    const nonCsvRun = await runDataCheck(projectDir, "chk-noncsv");
    assert.deepEqual(nonCsvRun.check.dataUnit.unitIds, []);
    assert.deepEqual(nonCsvRun.check.dataUnit.rowFingerprintCounts, {});
    assert.equal(nonCsvRun.check.dataUnit.inputHashes.length, 1);
  } finally {
    await cleanup();
  }
});

test("Audit #7 & #11 (runner): commandWrapper hook wraps detectPythonVersion and script execution and updateCheckParamsAndRerun rolls back params on setup failure", async () => {
  const { projectDir, cleanup } = await createSampleWorkspace();
  try {
    const wrapperCalls: Array<{ cmd: string; args: string[]; cwd: string }> = [];
    const wrappedRun = await runDataCheck(projectDir, "chk-primary", {
      commandWrapper: (cmd, args, cwd) => {
        wrapperCalls.push({ cmd, args: [...args], cwd });
        return { command: "/usr/bin/env", args: [cmd, ...args] };
      },
    });
    assert.equal(wrapperCalls.length, 2, "commandWrapper must wrap both detectPythonVersion and script execution");
    assert.deepEqual(wrapperCalls[0]?.args, ["--version"]);
    assert.equal(wrapperCalls[1]?.args[0], "script.py");
    assert.ok((wrapperCalls[0]?.cwd.length ?? 0) > 0);
    assert.notEqual(
      wrapperCalls[0]?.cwd,
      wrapperCalls[1]?.cwd,
      "detectPythonVersion must run in its own disposable workspace separate from the check workspace",
    );
    assert.ok(wrapperCalls[0]!.cwd.includes(V2_CHECK_RUNS_TEMP_SUBDIR));
    assert.ok(wrapperCalls[1]!.cwd.includes(V2_CHECK_RUNS_TEMP_SUBDIR));
    assert.equal(wrappedRun.check.verdict, "supports");
    assert.equal(wrappedRun.check.lastRun?.command, "/usr/bin/env");

    // Staged execution must also route detectPythonVersion through commandWrapper in a separate workspace.
    const stagedWrapperCalls: Array<{ cmd: string; args: string[]; cwd: string }> = [];
    const proj = await readProject(projectDir);
    const stagedWrapped = await executeStagedDataCheck(
      projectDir,
      proj.checks["chk-primary"]!,
      { script: GROWTH_CHECK_SCRIPT, params: { input_file: "growth-rates.csv", min_rise_pct: 10 } },
      {
        commandWrapper: (cmd, args, cwd) => {
          stagedWrapperCalls.push({ cmd, args: [...args], cwd });
          return { command: "/usr/bin/env", args: [cmd, ...args] };
        },
      },
    );
    assert.equal(stagedWrapped.updatedCheck.verdict, "supports");
    assert.equal(stagedWrapperCalls.length, 2);
    assert.deepEqual(stagedWrapperCalls[0]?.args, ["--version"]);
    assert.notEqual(stagedWrapperCalls[0]?.cwd, stagedWrapperCalls[1]?.cwd);
    assert.ok(stagedWrapperCalls[0]!.cwd.includes(V2_CHECK_RUNS_TEMP_SUBDIR));
    assert.ok(stagedWrapperCalls[1]!.cwd.includes(V2_CHECK_RUNS_TEMP_SUBDIR));

    // Failed setup during updateCheckParamsAndRerun must restore original params.json atomically!
    const beforeParams = await readCheckParams(projectDir, "chk-primary");
    assert.equal(beforeParams.min_rise_pct, 10);

    await assert.rejects(
      () =>
        updateCheckParamsAndRerun(
          projectDir,
          "chk-primary",
          { min_rise_pct: 99 },
          { pythonCommand: "nonexistent-python-binary-for-rollback-test" },
        ),
      /Failed to execute/i,
    );

    const afterFailedSetupParams = await readCheckParams(projectDir, "chk-primary");
    assert.deepEqual(afterFailedSetupParams, beforeParams);
  } finally {
    await cleanup();
  }
});

test("Audit Should-Fix (concurrency): concurrent runDataCheck calls on the same project never clobber each other", async () => {
  const { projectDir, cleanup } = await createSampleWorkspace();
  try {
    const delayedScript = `import argparse, json, time
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--params", required=True)
parser.add_argument("--out", required=True)
args = parser.parse_args()
params = json.loads(Path(args.params).read_text(encoding="utf-8"))
time.sleep(float(params.get("delay_s", 0.0)))
out_dir = Path(args.out)
out_dir.mkdir(parents=True, exist_ok=True)
(out_dir / "result.json").write_text(json.dumps({
    "verdict": "supports",
    "summary": f"Completed {params['tag']}",
    "metrics": {"val": params["val"]},
}), encoding="utf-8")
`;
    const proj = await readProject(projectDir);
    const makeCheck = (id: string): Check => ({
      ...proj.checks["chk-primary"]!,
      id,
      verdict: "inconclusive",
      summary: "Not run yet.",
      scriptPath: `checks/${id}/script.py`,
      paramsPath: `checks/${id}/params.json`,
      outDir: `checks/${id}/out`,
      result: undefined,
      lastRun: undefined,
    });

    await writeCheckFiles(projectDir, makeCheck("chk-concurrent-a"), {
      script: delayedScript,
      params: { tag: "A", val: 11, delay_s: 0.08 },
    });
    await writeCheckFiles(projectDir, makeCheck("chk-concurrent-b"), {
      script: delayedScript,
      params: { tag: "B", val: 22, delay_s: 0.02 },
    });

    await Promise.all([
      runDataCheck(projectDir, "chk-concurrent-a"),
      runDataCheck(projectDir, "chk-concurrent-b"),
    ]);

    const finalProject = await readProject(projectDir);
    assert.equal(finalProject.checks["chk-concurrent-a"]?.verdict, "supports");
    assert.equal(finalProject.checks["chk-concurrent-a"]?.result?.metrics.val, 11);
    assert.ok(finalProject.checks["chk-concurrent-a"]?.lastRun);

    assert.equal(finalProject.checks["chk-concurrent-b"]?.verdict, "supports");
    assert.equal(finalProject.checks["chk-concurrent-b"]?.result?.metrics.val, 22);
    assert.ok(finalProject.checks["chk-concurrent-b"]?.lastRun);
  } finally {
    await cleanup();
  }
});

test("Audit #8, #9, #10, #11 (export): run_all.py catches missing checks, details drift, rounding-boundary flips, and supports boolean/float keys & 1e30 formatting", async () => {
  const projectDir = await mkdtemp(path.join(tmpdir(), "deep-dive-export-audit-"));
  const exportDir = await mkdtemp(path.join(tmpdir(), "deep-dive-export-audit-out-"));
  const now = "2026-12-15T12:00:00Z";
  try {
    await mkdir(path.join(projectDir, "sources"), { recursive: true });
    const dataPath = path.join(projectDir, "sources/input.csv");
    await writeFile(dataPath, "k,v\na,1\n", "utf8");
    const dataHash = await sha256File(dataPath);

    // Script outputs boolean table key, float-integer table key, extra undeclared row field, nested details,
    // rounding-boundary value 1.2499999, and large number 1e30!
    const auditScript = `import argparse, json
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--params", required=True)
parser.add_argument("--out", required=True)
args = parser.parse_args()
params = json.loads(Path(args.params).read_text(encoding="utf-8"))
out_dir = Path(args.out)
out_dir.mkdir(parents=True, exist_ok=True)
val = float(params["boundary_val"])
payload = {
    "verdict": "supports",
    "summary": "Audit check ok",
    "metrics": {
        "boundary": val,
        "big_num": 1e30,
        "flag": True,
        "int_float": 1.0,
    },
    "table": {
        "keyColumn": "active",
        "columns": ["active", "score"],
        "rows": [
            {"active": True, "score": 9.5, "extra_field": "alpha"},
            {"active": False, "score": 1.0, "extra_field": "beta"},
        ],
    },
    "details": {
        "nested": {"items": [1, 2, 3], "note": "exact"},
    },
}
(out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")
`;

    const check: Check = {
      id: "chk-audit",
      kind: "data",
      title: "Audit check",
      role: "primary",
      verdict: "inconclusive",
      summary: "Not run",
      dataUnit: {
        unitIds: [],
        inputHashes: [dataHash],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: {},
      },
      declaredInputs: ["input.csv"],
      scriptPath: "checks/chk-audit/script.py",
      paramsPath: "checks/chk-audit/params.json",
      outDir: "checks/chk-audit/out",
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };

    const claim: Claim = {
      id: "clm-audit",
      text: "Boundary={{chk-audit:boundary:.1f}}, Big={{chk-audit:big_num:.1f}}, Flag={{chk-audit:flag}}, IntFloat={{chk-audit:int_float}}, BoolRow={{chk-audit:table[true].score:.1f}}.",
      evidence: [{ checkId: "chk-audit", role: "primary" }],
      authoredBy: { actor: "scientist" },
      createdAt: now,
      updatedAt: now,
    };

    await createProjectFolder(projectDir, {
      id: "proj-audit",
      title: "Audit Project",
      question: "Does export verification hold?",
      claims: [claim],
      checks: { "chk-audit": check },
      createdAt: now,
      updatedAt: now,
    });
    await writeCheckFiles(projectDir, check, {
      script: auditScript,
      params: { boundary_val: 1.2499999 },
    });

    const ran = await runDataCheck(projectDir, "chk-audit");
    assert.equal(ran.check.verdict, "supports");
    assert.equal(
      ran.evaluated.claims[0]?.renderedText,
      "Boundary=1.2, Big=1000000000000000000000000000000.0, Flag=true, IntFloat=1, BoolRow=9.5.",
    );

    const exported = await exportReproducibleBundle(projectDir, exportDir);

    // 1. Clean replay succeeds with boolean table keys, float-integer keys, and 1e30 .1f formatting (Audit #10)!
    const cleanRun = await runPythonScript(exported.runAllPath);
    assert.equal(cleanRun.exitCode, 0, `clean run failed:\nstdout=${cleanRun.stdout}\nstderr=${cleanRun.stderr}`);

    // Clear out/ before testing failure modes to assert failed replays NEVER publish outputs!
    const clearOut = async () => {
      await rm(path.join(exportDir, "checks/chk-audit/out"), { recursive: true, force: true });
      await mkdir(path.join(exportDir, "checks/chk-audit/out"), { recursive: true });
    };

    // 2. Audit #9: details drift and extra undeclared table row field drift must BOTH be caught!
    const expectedResultPath = path.join(exportDir, "expected/chk-audit/result.json");
    const origExpected = await readFile(expectedResultPath, "utf8");

    await clearOut();
    const driftedDetails = JSON.parse(origExpected) as { details: { nested: { note: string } } };
    driftedDetails.details.nested.note = "tampered";
    await writeFile(expectedResultPath, JSON.stringify(driftedDetails, null, 2), "utf8");
    const detailsRun = await runPythonScript(exported.runAllPath);
    assert.notEqual(detailsRun.exitCode, 0);
    assert.match(detailsRun.stdout, /details/);
    assert.deepEqual(await readdir(path.join(exportDir, "checks/chk-audit/out")), []);

    await clearOut();
    const driftedExtraField = JSON.parse(origExpected) as {
      table: { rows: Array<{ active: boolean; extra_field: string }> };
    };
    driftedExtraField.table.rows[0]!.extra_field = "gamma";
    await writeFile(expectedResultPath, JSON.stringify(driftedExtraField, null, 2), "utf8");
    const extraFieldRun = await runPythonScript(exported.runAllPath);
    assert.notEqual(extraFieldRun.exitCode, 0);
    assert.match(extraFieldRun.stdout, /extra_field/);
    assert.deepEqual(await readdir(path.join(exportDir, "checks/chk-audit/out")), []);
    await writeFile(expectedResultPath, origExpected, "utf8");

    // 3. Audit #9 & #11: rounding-boundary flip (1.2499999 -> 1.2500001, diff 2e-7 <= tol 1e-6)
    // changes renderedText from "1.2" to "1.3" -> MUST fail and MUST NOT publish out/!
    await clearOut();
    const manifestPath = path.join(exportDir, "expected/manifest.json");
    const origManifestText = await readFile(manifestPath, "utf8");
    const paramsPath = path.join(exportDir, "checks/chk-audit/params.json");
    const origParamsText = await readFile(paramsPath, "utf8");
    const checkJsonPath = path.join(exportDir, "checks/chk-audit/check.json");
    const origCheckJsonText = await readFile(checkJsonPath, "utf8");

    await writeFile(paramsPath, `${JSON.stringify({ boundary_val: 1.2500001 }, null, 2)}\n`, "utf8");
    const newParamsHash = await sha256File(paramsPath);
    const updatedManifest = JSON.parse(origManifestText) as {
      checks: Array<{ id: string; paramsHash?: string }>;
    };
    updatedManifest.checks[0]!.paramsHash = newParamsHash;
    await writeFile(manifestPath, `${JSON.stringify(updatedManifest, null, 2)}\n`, "utf8");
    const updatedCheckJson = JSON.parse(origCheckJsonText) as { lastRun: { paramsHash: string } };
    updatedCheckJson.lastRun.paramsHash = newParamsHash;
    await writeFile(checkJsonPath, `${JSON.stringify(updatedCheckJson, null, 2)}\n`, "utf8");

    const boundaryRun = await runPythonScript(exported.runAllPath);
    assert.notEqual(boundaryRun.exitCode, 0);
    assert.match(boundaryRun.stdout, /rendered text mismatch/);
    assert.deepEqual(await readdir(path.join(exportDir, "checks/chk-audit/out")), []);

    // Restore params, manifest, check.json.
    await writeFile(paramsPath, origParamsText, "utf8");
    await writeFile(manifestPath, origManifestText, "utf8");
    await writeFile(checkJsonPath, origCheckJsonText, "utf8");

    // 4. Audit #8: deleting checks/chk-audit/ (or deleting checks/ entirely) MUST fail non-zero!
    await rm(path.join(exportDir, "checks/chk-audit"), { recursive: true, force: true });
    const missingCheckRun = await runPythonScript(exported.runAllPath);
    assert.notEqual(missingCheckRun.exitCode, 0);
    assert.match(missingCheckRun.stdout, /Missing expected check directories/);

    await rm(path.join(exportDir, "checks"), { recursive: true, force: true });
    const missingChecksDirRun = await runPythonScript(exported.runAllPath);
    assert.notEqual(missingChecksDirRun.exitCode, 0);
    assert.match(missingChecksDirRun.stdout, /Missing checks\/ directory/);
  } finally {
    await Promise.all([
      rm(projectDir, { recursive: true, force: true }),
      rm(exportDir, { recursive: true, force: true }),
    ]);
  }
});

test("Export skips failed non-supporting checks with warnings, provides plot style in workspace, and verifies result.intervals", async () => {
  const projectDir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-export-skip-"));
  const exportDir = path.join(tmpdir(), `deep-dive-v2-export-skip-out-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const exportDirBlocked = path.join(
    tmpdir(),
    `deep-dive-v2-export-blocked-out-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  const now = "2026-12-16T18:00:00.000Z";

  try {
    await mkdir(path.join(projectDir, "sources"), { recursive: true });
    const csvPath = path.join(projectDir, "sources/input.csv");
    await writeFile(csvPath, "id,val\n1,10\n2,20\n", "utf8");
    const dataHash = await sha256File(csvPath);

    const goodScript = `import argparse, json
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--params", required=True)
parser.add_argument("--out", required=True)
args = parser.parse_args()
out_dir = Path(args.out)
out_dir.mkdir(parents=True, exist_ok=True)
style_exists = Path("deep_dive_plot_style.mplstyle").is_file()
(out_dir / "figure.svg").write_text("<svg xmlns='http://www.w3.org/2000/svg' width='40' height='20'></svg>\\n", encoding="utf-8")
payload = {
    "verdict": "supports",
    "summary": "Primary check with intervals and figure",
    "metrics": {"effect": 1.5, "style_present": style_exists},
    "intervals": {"effect": {"low": 0.9, "high": 2.1}},
    "figurePath": "figure.svg",
}
(out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")
`;
    const failingBreakItScript = `import argparse, sys

parser = argparse.ArgumentParser()
parser.add_argument("--params", required=True)
parser.add_argument("--out", required=True)
parser.parse_args()
sys.stderr.write("Intentional break-it runtime failure\\n")
sys.exit(1)
`;

    const primaryCheck: Check = {
      id: "chk-primary-iv",
      kind: "data",
      title: "Primary with intervals",
      role: "primary",
      verdict: "inconclusive",
      summary: "Not run",
      dataUnit: { unitIds: [], inputHashes: [dataHash], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      declaredInputs: ["input.csv"],
      scriptPath: "checks/chk-primary-iv/script.py",
      paramsPath: "checks/chk-primary-iv/params.json",
      outDir: "checks/chk-primary-iv/out",
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };
    const failedBreakIt: Check = {
      id: "chk-breakit-bad",
      kind: "data",
      title: "Failed break-it",
      role: "break-it",
      verdict: "inconclusive",
      summary: "Not run",
      dataUnit: { unitIds: [], inputHashes: [dataHash], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      declaredInputs: ["input.csv"],
      scriptPath: "checks/chk-breakit-bad/script.py",
      paramsPath: "checks/chk-breakit-bad/params.json",
      outDir: "checks/chk-breakit-bad/out",
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    const claim: Claim = {
      id: "clm-iv",
      text: "Effect is {{chk-primary-iv:effect:.1f}}.",
      evidence: [
        { checkId: "chk-primary-iv", role: "primary", predicts: { metric: "effect", low: 0, high: null } },
        { checkId: "chk-breakit-bad", role: "break-it" },
      ],
      authoredBy: { actor: "scientist" },
      createdAt: now,
      updatedAt: now,
    };

    await createProjectFolder(projectDir, {
      id: "proj-skip",
      title: "Skip Failed Break-It Project",
      question: "Does export skip unreferenced failed break-it checks?",
      claims: [claim],
      checks: { "chk-primary-iv": primaryCheck, "chk-breakit-bad": failedBreakIt },
      createdAt: now,
      updatedAt: now,
    });
    await writeCheckFiles(projectDir, primaryCheck, { script: goodScript, params: {} });
    await writeCheckFiles(projectDir, failedBreakIt, { script: failingBreakItScript, params: {} });

    const ranPrimary = await runDataCheck(projectDir, "chk-primary-iv");
    assert.equal(ranPrimary.check.verdict, "supports");
    assert.equal(ranPrimary.check.result?.metrics.style_present, true);
    assert.deepEqual(ranPrimary.check.result?.intervals, { effect: { low: 0.9, high: 2.1 } });

    const ranFailed = await runDataCheck(projectDir, "chk-breakit-bad");
    assert.equal(ranFailed.check.verdict, "failed");

    // 1. Exporting succeeds by skipping the failed non-supporting break-it check with a clear warning,
    // and copies requirements.lock.txt into the bundle.
    const exported = await exportReproducibleBundle(projectDir, exportDir);
    assert.deepEqual(exported.exportedChecks, ["chk-primary-iv"]);
    assert.equal(exported.skippedChecks.length, 1);
    assert.equal(exported.skippedChecks[0]?.checkId, "chk-breakit-bad");
    assert.equal(exported.warnings.length, 1);
    assert.match(exported.warnings[0]!, /Skipped failed non-supporting check "chk-breakit-bad"/);

    const lockSrc = await resolveRequirementsLockPath();
    assert.ok(lockSrc, "Expected repository requirements.lock.txt to resolve");
    const exportedLock = await readFile(path.join(exportDir, REQUIREMENTS_LOCK_FILE), "utf8");
    assert.equal(exportedLock, await readFile(lockSrc, "utf8"));

    // 2. Standalone run_all.py passes cleanly (copies deep_dive_plot_style.mplstyle, verifies intervals, reports skippedFailedChecks).
    const replay = await runPythonScript(exported.runAllPath);
    assert.equal(replay.exitCode, 0, `run_all.py failed:\nstdout=${replay.stdout}\nstderr=${replay.stderr}`);
    const parsedReport = JSON.parse(replay.stdout) as {
      ok: boolean;
      skippedFailedChecks: Array<{ id: string }>;
    };
    assert.equal(parsedReport.ok, true);
    assert.equal(parsedReport.skippedFailedChecks.length, 1);
    assert.equal(parsedReport.skippedFailedChecks[0]?.id, "chk-breakit-bad");

    // 2b. Tampering requirements.lock.txt in the exported bundle is caught by run_all.py.
    const exportedLockPath = path.join(exportDir, REQUIREMENTS_LOCK_FILE);
    await writeFile(exportedLockPath, `${exportedLock}# tampered\n`, "utf8");
    const tamperedLockRun = await runPythonScript(exported.runAllPath);
    assert.notEqual(tamperedLockRun.exitCode, 0);
    assert.match(tamperedLockRun.stdout, /requirements\.lock\.txt/);
    await writeFile(exportedLockPath, exportedLock, "utf8");

    // 2c. A retired claim referencing a failed-skipped check does not block export and run_all.py still passes.
    const projWithRetired = await readProject(projectDir);
    projWithRetired.claims.push({
      id: "clm-retired",
      text: "Retired hypothesis with {{chk-breakit-bad:val}}.",
      evidence: [{ checkId: "chk-breakit-bad", role: "primary" }],
      retiredAt: now,
      retiredReason: "Superseded after failed break-it check.",
      authoredBy: { actor: "scientist" },
      createdAt: now,
      updatedAt: now,
    });
    await writeProject(projectDir, projWithRetired);
    const retiredExportDir = path.join(tmpdir(), `deep-dive-v2-retired-out-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    try {
      const exportedWithRetired = await exportReproducibleBundle(projectDir, retiredExportDir);
      const retiredReplay = await runPythonScript(exportedWithRetired.runAllPath);
      assert.equal(retiredReplay.exitCode, 0, `run_all.py failed with retired claim:\nstdout=${retiredReplay.stdout}\nstderr=${retiredReplay.stderr}`);
    } finally {
      await rm(retiredExportDir, { recursive: true, force: true });
    }

    // 3. When a failed check IS linked as a primary check on an active claim, export MUST still refuse loudly.
    const proj = await readProject(projectDir);
    proj.claims[0]!.evidence = [{ checkId: "chk-breakit-bad", role: "primary" }];
    await writeProject(projectDir, proj);
    await assert.rejects(
      () => exportReproducibleBundle(projectDir, exportDirBlocked),
      /Cannot export bundle: data check "chk-breakit-bad" is in failed state/,
    );
  } finally {
    await Promise.all([
      rm(projectDir, { recursive: true, force: true }),
      rm(exportDir, { recursive: true, force: true }),
      rm(exportDirBlocked, { recursive: true, force: true }),
    ]);
  }
});

test("T2: list-valued details is dropped with warning while keeping verdict valid and isStale === false", async () => {
  const listDetailsScript = `import argparse, json
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--params", required=True)
parser.add_argument("--out", required=True)
args = parser.parse_args()
out_dir = Path(args.out)
out_dir.mkdir(parents=True, exist_ok=True)
payload = {
    "verdict": "supports",
    "summary": "Valid result with list-valued details.",
    "metrics": {"wt_rise_pct": 19.0},
    "table": {
        "keyColumn": "strain",
        "columns": ["strain", "delta_pct"],
        "rows": [{"strain": "wild-type", "delta_pct": 19.0}],
    },
    "details": ["drop-me-item-1", "drop-me-item-2"],
}
(out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")
`;
  const { projectDir, cleanup } = await createSampleWorkspace({ script: listDetailsScript });
  const exportDir = path.join(tmpdir(), `deep-dive-v2-lenient-details-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  try {
    const ran = await runDataCheck(projectDir, "chk-primary", { envLockHash: "abcdef0123456789" });
    assert.equal(ran.check.verdict, "supports");
    assert.equal(ran.check.result?.details, undefined);
    assert.equal(ran.check.lastRun?.envLockHash, "abcdef0123456789");
    assert.match(ran.check.lastRun?.stdoutTail ?? "", /Dropped non-object result\.details \(array\)/);

    const onDiskHashes = await readOnDiskCheckHashes(projectDir, ran.project);
    const freshness = evaluateCheckFreshness(ran.check, onDiskHashes["chk-primary"]);
    assert.equal(freshness.isStale, false, `Unexpected stale reasons: ${freshness.reasons.join("; ")}`);
    assert.equal(ran.evaluated.checkFreshness["chk-primary"]?.isStale, false);

    // Exported bundle run_all.py must also handle lenient details normalization cleanly.
    const exported = await exportReproducibleBundle(projectDir, exportDir);
    const replay = await runPythonScript(exported.runAllPath);
    assert.equal(replay.exitCode, 0, `run_all.py failed:\nstdout=${replay.stdout}\nstderr=${replay.stderr}`);
    assert.match(replay.stderr, /Dropped non-object result\.details/);
  } finally {
    await Promise.all([cleanup(), rm(exportDir, { recursive: true, force: true })]);
  }
});

test("T2: result.needsData is validated, copied to CheckResultPayload, and keeps isStale === false", async () => {
  const needsDataScript = `import argparse, json
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--params", required=True)
parser.add_argument("--out", required=True)
args = parser.parse_args()
out_dir = Path(args.out)
out_dir.mkdir(parents=True, exist_ok=True)
payload = {
    "verdict": "inconclusive",
    "summary": "Data cannot separate mechanisms yet.",
    "metrics": {"wt_rise_pct": 19.0},
    "table": {
        "keyColumn": "strain",
        "columns": ["strain", "delta_pct"],
        "rows": [{"strain": "wild-type", "delta_pct": 19.0}],
    },
    "needsData": "Need paired replicate cohort from an independent laboratory.",
}
(out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")
`;
  const { projectDir, cleanup } = await createSampleWorkspace({ script: needsDataScript });
  const exportDir = path.join(tmpdir(), `deep-dive-v2-needs-data-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  try {
    const ran = await runDataCheck(projectDir, "chk-primary");
    assert.equal(ran.check.verdict, "inconclusive");
    assert.equal(ran.check.result?.needsData, "Need paired replicate cohort from an independent laboratory.");

    const onDiskHashes = await readOnDiskCheckHashes(projectDir, ran.project);
    const freshness = evaluateCheckFreshness(ran.check, onDiskHashes["chk-primary"]);
    assert.equal(freshness.isStale, false, `Unexpected stale reasons: ${freshness.reasons.join("; ")}`);

    const exported = await exportReproducibleBundle(projectDir, exportDir);
    const replay = await runPythonScript(exported.runAllPath);
    assert.equal(replay.exitCode, 0, `run_all.py failed:\nstdout=${replay.stdout}\nstderr=${replay.stderr}`);
  } finally {
    await Promise.all([cleanup(), rm(exportDir, { recursive: true, force: true })]);
  }
});

test("T2: requireFigure enforces figures on staged primary/replication/break-it checks while runDataCheck stays exempt", async () => {
  assert.equal(DEFAULT_AGENT_CHECK_TIMEOUT_MS, 300_000);
  assert.equal(DEFAULT_DETERMINISTIC_CHECK_TIMEOUT_MS, 300_000);

  const noFigureScript = `import argparse, json
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--params", required=True)
parser.add_argument("--out", required=True)
args = parser.parse_args()
out_dir = Path(args.out)
out_dir.mkdir(parents=True, exist_ok=True)
(out_dir / "result.json").write_text(json.dumps({
    "verdict": "supports",
    "summary": "Computed without figure.",
    "metrics": {"wt_rise_pct": 19.0},
    "table": {
        "keyColumn": "strain",
        "columns": ["strain", "delta_pct"],
        "rows": [{"strain": "wild-type", "delta_pct": 19.0}],
    },
}), encoding="utf-8")
`;
  const { projectDir, cleanup } = await createSampleWorkspace({ script: noFigureScript });
  try {
    const project = await readProject(projectDir);
    const primaryCheck = project.checks["chk-primary"]!;

    // Staged primary check without figure fails with exact reason when requireFigure === true.
    const stagedMissingFig = await executeStagedDataCheck(
      projectDir,
      primaryCheck,
      { script: noFigureScript, params: {} },
      { requireFigure: true },
    );
    assert.equal(stagedMissingFig.updatedCheck.verdict, "failed");
    assert.equal(stagedMissingFig.updatedCheck.result, undefined);
    assert.equal(
      stagedMissingFig.updatedCheck.summary,
      "Check failed: Data check (primary) must produce a figure (out/figure.svg or out/figure.png) and set figurePath in out/result.json",
    );

    // Control check is exempt from requireFigure even on staged execution.
    const controlCheck: Check = { ...primaryCheck, role: "control" };
    const stagedControl = await executeStagedDataCheck(
      projectDir,
      controlCheck,
      { script: noFigureScript, params: {} },
      { requireFigure: true },
    );
    assert.equal(stagedControl.updatedCheck.verdict, "supports");

    // Staged primary check WITH figure passes when requireFigure === true.
    const stagedWithFig = await executeStagedDataCheck(
      projectDir,
      primaryCheck,
      { script: GROWTH_CHECK_SCRIPT, params: { input_file: "growth-rates.csv", min_rise_pct: 10 } },
      { requireFigure: true },
    );
    assert.equal(stagedWithFig.updatedCheck.verdict, "supports");
    assert.equal(stagedWithFig.updatedCheck.result?.figurePath, "plot.svg");

    // Deterministic reruns via runDataCheck remain exempt even if requireFigure is passed.
    const rerunExempt = await runDataCheck(projectDir, "chk-primary", { requireFigure: true });
    assert.equal(rerunExempt.check.verdict, "supports");
    assert.equal(rerunExempt.check.result?.figurePath, undefined);
  } finally {
    await cleanup();
  }
});

test("runDataCheck refreshes multi-file tabular rowFingerprintCounts instead of wiping them on rerun", async () => {
  const { projectDir, cleanup } = await createSampleWorkspace();
  try {
    // Add a second tabular CSV input to chk-primary
    const secondCsvRel = "extra-measurements.csv";
    const secondCsvPath = path.join(projectDir, "sources", secondCsvRel);
    await writeFile(
      secondCsvPath,
      [
        "sample_id,metric_value",
        "S-101,10.5",
        "S-102,11.2",
        "",
      ].join("\n"),
      "utf8",
    );
    const firstCsvPath = path.join(projectDir, "sources", "growth-rates.csv");
    const project = await readProject(projectDir);
    const primary = project.checks["chk-primary"]!;
    primary.declaredInputs = ["growth-rates.csv", secondCsvRel];
    primary.dataUnit = {
      inputHashes: [await sha256File(firstCsvPath), await sha256File(secondCsvPath)],
      unitIds: [],
      derivedFromHashes: [],
      cohortIds: [],
      rowFingerprintCounts: {},
    };
    await writeProject(projectDir, project);

    // Modify the second CSV before rerunning so refreshDataUnitAfterRerun must recompute hashes & fingerprints.
    await writeFile(
      secondCsvPath,
      [
        "sample_id,metric_value",
        "S-101,10.5",
        "S-102,11.2",
        "S-103,12.8",
        "",
      ].join("\n"),
      "utf8",
    );
    const updatedSecondHash = await sha256File(secondCsvPath);

    const rerun = await runDataCheck(projectDir, "chk-primary");
    assert.equal(rerun.check.verdict, "supports");
    assert.ok(rerun.check.dataUnit?.inputHashes.includes(updatedSecondHash));
    const fpCount = Object.values(rerun.check.dataUnit?.rowFingerprintCounts ?? {}).reduce((a, b) => a + b, 0);
    // 6 rows from growth-rates.csv + 3 rows from extra-measurements.csv = 9 rows total
    assert.equal(fpCount, 9, "multi-file rerun should recompute and persist rowFingerprintCounts across all CSV inputs");
    // Reload from disk to confirm row-fingerprints.json was written and is readable.
    const reloaded = await readProject(projectDir);
    const persistedFpCount = Object.values(reloaded.checks["chk-primary"]?.dataUnit?.rowFingerprintCounts ?? {}).reduce(
      (a, b) => a + b,
      0,
    );
    assert.equal(persistedFpCount, 9);

    // Astra R3 M4: legacy multi-file check with UNCHANGED input hashes and empty rowFingerprintCounts
    // (as created at 01beb96) must still recompute and persist rowFingerprintCounts on rerun!
    reloaded.checks["chk-primary"]!.dataUnit.rowFingerprintCounts = {};
    delete reloaded.checks["chk-primary"]!.dataUnit.rowFingerprintsTruncated;
    await writeProject(projectDir, reloaded);
    const unchangedRerun = await runDataCheck(projectDir, "chk-primary");
    const recomputedFpCount = Object.values(unchangedRerun.check.dataUnit?.rowFingerprintCounts ?? {}).reduce(
      (a, b) => a + b,
      0,
    );
    assert.equal(recomputedFpCount, 9, "unchanged-input rerun must backfill missing multi-file rowFingerprintCounts");
  } finally {
    await cleanup();
  }
});

test("v1.4.3 Council R2: corrupt check.json refuses rerun byte-for-byte and corrupt row-fingerprints.json recovers cleanly", async () => {
  const { projectDir, cleanup } = await createSampleWorkspace();
  try {
    // First execute chk-primary cleanly so out/result.json and row-fingerprints.json exist on disk.
    const initialRun = await runDataCheck(projectDir, "chk-primary");
    assert.equal(initialRun.check.verdict, "supports");

    const checkDir = path.join(projectDir, "checks", "chk-primary");
    const checkJsonPath = path.join(checkDir, "check.json");
    const paramsJsonPath = path.join(checkDir, "params.json");
    const resultJsonPath = path.join(checkDir, "out", "result.json");
    const fpJsonPath = path.join(checkDir, "row-fingerprints.json");

    // Part A (Astra M3 / Fable Medium): corrupt ONLY row-fingerprints.json on a healthy check.
    const corruptFpBytes = "{corrupt-fingerprints";
    await writeFile(fpJsonPath, corruptFpBytes, "utf8");
    const loadedWithBadFp = await readProject(projectDir);
    assert.equal(loadedWithBadFp.checks["chk-primary"]?.dataUnit.rowFingerprintsTruncated, true);

    // Unrelated save must NOT persist temporary rowFingerprintsTruncated: true into healthy check.json
    // and must NOT delete the corrupt row-fingerprints.json.
    await writeProject(projectDir, { ...loadedWithBadFp, title: "Unrelated title edit" });
    const checkJsonAfterUnrelatedSave = JSON.parse(await readFile(checkJsonPath, "utf8")) as Check;
    assert.equal(
      checkJsonAfterUnrelatedSave.dataUnit.rowFingerprintsTruncated,
      undefined,
      "Unrelated save must not persist temporary rowFingerprintsTruncated flag onto healthy check.json",
    );
    assert.equal(await readFile(fpJsonPath, "utf8"), corruptFpBytes);

    // Explicit rerun with UNCHANGED inputs regenerates valid row-fingerprints.json and clears truncation.
    const healedRun = await runDataCheck(projectDir, "chk-primary");
    assert.equal(healedRun.check.verdict, "supports");
    assert.equal(healedRun.check.dataUnit.rowFingerprintsTruncated, undefined);
    assert.equal(Object.keys(healedRun.check.dataUnit.rowFingerprintCounts).length, 6);
    const reloadedHealed = await readProject(projectDir);
    assert.equal(reloadedHealed.checks["chk-primary"]?.dataUnit.rowFingerprintsTruncated, undefined);
    assert.equal(Object.keys(reloadedHealed.checks["chk-primary"]?.dataUnit.rowFingerprintCounts ?? {}).length, 6);

    // Part B (Astra #1 / Fable #1 / Opus H1-R): corrupt check.json must refuse both runDataCheck
    // and updateCheckParamsAndRerun without modifying any file on disk or clearing stale status.
    const corruptCheckBytes = "{corrupt-check-json";
    await writeFile(checkJsonPath, corruptCheckBytes, "utf8");
    const origParamsBytes = await readFile(paramsJsonPath, "utf8");
    const origResultBytes = await readFile(resultJsonPath, "utf8");
    const origFpBytes = await readFile(fpJsonPath, "utf8");

    await assert.rejects(
      () => runDataCheck(projectDir, "chk-primary"),
      /unreadable check\.json/i,
    );
    await assert.rejects(
      () => updateCheckParamsAndRerun(projectDir, "chk-primary", { min_rise_pct: 1 }),
      /unreadable check\.json/i,
    );

    // Every on-disk file must remain byte-for-byte identical.
    assert.equal(await readFile(checkJsonPath, "utf8"), corruptCheckBytes);
    assert.equal(await readFile(paramsJsonPath, "utf8"), origParamsBytes);
    assert.equal(await readFile(resultJsonPath, "utf8"), origResultBytes);
    assert.equal(await readFile(fpJsonPath, "utf8"), origFpBytes);

    // Evaluated claim must stay stale and mark checkFreshness["chk-primary"].isCorrupt === true.
    const afterRefusedRerun = await readProject(projectDir);
    const afterHashes = await readOnDiskCheckHashes(projectDir, afterRefusedRerun);
    const evaluatedAfter = evaluateProject(afterRefusedRerun, afterHashes);
    assert.equal(evaluatedAfter.checkFreshness["chk-primary"]?.isCorrupt, true);
    assert.equal(evaluatedAfter.claims[0]?.primaryStatus, "stale");
  } finally {
    await cleanup();
  }
});

test("Track 2: runner enforces determinism thread caps, prepends venv bin to PATH, and records resolvedPackages and device", async () => {
  assert.equal(DEFAULT_DETERMINISTIC_CHECK_TIMEOUT_MS, 300_000);
  assert.equal(DEFAULT_DETERMINISTIC_CHECK_TIMEOUT_MS, DEFAULT_AGENT_CHECK_TIMEOUT_MS);

  const envProbeScript = `import argparse, json, os, shutil
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--params", required=True)
parser.add_argument("--out", required=True)
args = parser.parse_args()

out_dir = Path(args.out)
out_dir.mkdir(parents=True, exist_ok=True)
path_entries = os.environ.get("PATH", "").split(os.pathsep)
payload = {
    "verdict": "supports",
    "summary": "Captured sandbox environment metadata.",
    "metrics": {
        "wt_rise_pct": 19.0,
        "omp": os.environ.get("OMP_NUM_THREADS", ""),
        "openblas": os.environ.get("OPENBLAS_NUM_THREADS", ""),
        "mkl": os.environ.get("MKL_NUM_THREADS", ""),
        "veclib": os.environ.get("VECLIB_MAXIMUM_THREADS", ""),
        "numexpr": os.environ.get("NUMEXPR_NUM_THREADS", ""),
        "hashseed": os.environ.get("PYTHONHASHSEED", ""),
        "path_first": path_entries[0] if path_entries else "",
        "cli_found": shutil.which("fake-bio-cli") is not None,
    },
    "table": {
        "keyColumn": "strain",
        "columns": ["strain", "delta_pct"],
        "rows": [{"strain": "wild-type", "delta_pct": 19.0}],
    },
    "details": {
        "device": "mps",
    },
}
(out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")
`;

  const { projectDir, cleanup } = await createSampleWorkspace({ script: envProbeScript });
  const fakeEnvDir = await mkdtemp(path.join(tmpdir(), "deep-dive-fake-venv-"));
  try {
    const { stdout: realPythonRaw } = await execFileAsync("python3", ["-c", "import sys; print(sys.executable)"], {
      encoding: "utf8",
    });
    const realPython = realPythonRaw.trim();
    const fakeBinDir = path.join(fakeEnvDir, "bin");
    await mkdir(fakeBinDir, { recursive: true });
    const fakePythonPath = path.join(fakeBinDir, "python");
    await symlink(realPython, fakePythonPath);
    const fakeCliPath = path.join(fakeBinDir, "fake-bio-cli");
    await writeFile(fakeCliPath, "#!/bin/sh\necho ok\n", "utf8");
    await chmod(fakeCliPath, 0o755);

    const resolvedPackages = ["biopython==1.85", "scikit-learn==1.6.1"];
    const projectBefore = await readProject(projectDir);
    const staged = await executeStagedDataCheck(
      projectDir,
      projectBefore.checks["chk-primary"]!,
      { script: envProbeScript, params: {} },
      { pythonCommand: fakePythonPath, resolvedPackages },
    );
    assert.equal(staged.updatedCheck.verdict, "supports");
    assert.deepEqual(staged.updatedCheck.lastRun?.resolvedPackages, resolvedPackages);
    assert.equal(staged.updatedCheck.lastRun?.device, "mps");
    assert.equal(staged.updatedCheck.result?.metrics.omp, "2");
    assert.equal(staged.updatedCheck.result?.metrics.openblas, "2");
    assert.equal(staged.updatedCheck.result?.metrics.mkl, "2");
    assert.equal(staged.updatedCheck.result?.metrics.veclib, "2");
    assert.equal(staged.updatedCheck.result?.metrics.numexpr, "2");
    assert.equal(staged.updatedCheck.result?.metrics.hashseed, "0");
    assert.equal(staged.updatedCheck.result?.metrics.path_first, fakeBinDir);
    assert.equal(staged.updatedCheck.result?.metrics.cli_found, true);

    const ran = await runDataCheck(projectDir, "chk-primary", {
      pythonCommand: fakePythonPath,
      resolvedPackages,
    });
    assert.equal(ran.check.verdict, "supports");
    assert.deepEqual(ran.check.lastRun?.resolvedPackages, resolvedPackages);
    assert.equal(ran.check.lastRun?.device, "mps");
    assert.equal(ran.check.result?.metrics.omp, "2");
    assert.equal(ran.check.result?.metrics.openblas, "2");
    assert.equal(ran.check.result?.metrics.hashseed, "0");
    assert.equal(ran.check.result?.metrics.path_first, fakeBinDir);
    assert.equal(ran.check.result?.metrics.cli_found, true);

    const reloaded = await readProject(projectDir);
    assert.deepEqual(reloaded.checks["chk-primary"]?.lastRun?.resolvedPackages, resolvedPackages);
    assert.equal(reloaded.checks["chk-primary"]?.lastRun?.device, "mps");
  } finally {
    await Promise.all([cleanup(), rm(fakeEnvDir, { recursive: true, force: true })]);
  }
});

test("Track 2: timeout on a previously passing check preserves out/result.json and prior verdict while unrun timeout marks failed", async () => {
  const sleepableScript = `import argparse, json, time
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--params", required=True)
parser.add_argument("--out", required=True)
args = parser.parse_args()
params = json.loads(Path(args.params).read_text(encoding="utf-8"))
delay_s = float(params.get("delay_s", 0.0))
if delay_s > 0:
    time.sleep(delay_s)

out_dir = Path(args.out)
out_dir.mkdir(parents=True, exist_ok=True)
payload = {
    "verdict": "supports",
    "summary": "Completed before timeout.",
    "metrics": {"wt_rise_pct": 19.0},
    "table": {
        "keyColumn": "strain",
        "columns": ["strain", "delta_pct"],
        "rows": [{"strain": "wild-type", "delta_pct": 19.0}],
    },
}
(out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")
`;

  const { projectDir, cleanup } = await createSampleWorkspace({
    script: sleepableScript,
    params: { delay_s: 0 },
  });
  try {
    // 1. Fresh/unrun check timing out still marks verdict: "failed".
    const proj = await readProject(projectDir);
    const unrunCheck: Check = {
      ...proj.checks["chk-primary"]!,
      id: "chk-fresh-timeout",
      verdict: "inconclusive",
      summary: "Not run yet.",
      scriptPath: "checks/chk-fresh-timeout/script.py",
      paramsPath: "checks/chk-fresh-timeout/params.json",
      outDir: "checks/chk-fresh-timeout/out",
      result: undefined,
      lastRun: undefined,
    };
    await writeCheckFiles(projectDir, unrunCheck, {
      script: sleepableScript,
      params: { delay_s: 5 },
    });
    const freshTimedOut = await runDataCheck(projectDir, "chk-fresh-timeout", { timeoutMs: 150 });
    assert.equal(freshTimedOut.check.verdict, "failed");
    assert.equal(freshTimedOut.check.result, undefined);
    assert.match(freshTimedOut.check.summary, /timed out/i);

    // 2. Previously passing check timing out preserves out/result.json and passing verdict.
    const initial = await runDataCheck(projectDir, "chk-primary");
    assert.equal(initial.check.verdict, "supports");
    const resultPath = path.join(projectDir, "checks/chk-primary/out/result.json");
    const originalResultBytes = await readFile(resultPath, "utf8");

    await writeFile(
      path.join(projectDir, "checks/chk-primary/params.json"),
      `${JSON.stringify({ delay_s: 5 }, null, 2)}\n`,
      "utf8",
    );
    await assert.rejects(
      () => runDataCheck(projectDir, "chk-primary", { timeoutMs: 150 }),
      (err: unknown) => {
        assert.ok(err instanceof CheckTimeoutError, `Expected CheckTimeoutError, got ${String(err)}`);
        assert.equal(err.checkId, "chk-primary");
        assert.match(err.message, /timed out after .*previous verified results were preserved/i);
        return true;
      },
    );

    const afterTimeout = await readProject(projectDir);
    assert.equal(afterTimeout.checks["chk-primary"]?.verdict, "supports");
    assert.equal(afterTimeout.checks["chk-primary"]?.result?.metrics.wt_rise_pct, 19);
    assert.equal(await readFile(resultPath, "utf8"), originalResultBytes);
  } finally {
    await cleanup();
  }
});

test("Track 2: export manifest records environment, envLockHash, envLockMismatches, and run_all.py honors verifyTolerance and thread caps", async () => {
  const projectDir = await mkdtemp(path.join(tmpdir(), "deep-dive-track2-export-"));
  const exportDir = path.join(tmpdir(), `deep-dive-track2-export-out-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const now = "2026-12-22T12:00:00.000Z";

  try {
    await mkdir(path.join(projectDir, "sources"), { recursive: true });
    const csvPath = path.join(projectDir, "sources/input.csv");
    await writeFile(csvPath, "id,val\n1,10\n2,20\n", "utf8");
    const dataHash = await sha256File(csvPath);

    const stochasticScript = `import argparse, json, os
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--params", required=True)
parser.add_argument("--out", required=True)
args = parser.parse_args()
out_dir = Path(args.out)
out_dir.mkdir(parents=True, exist_ok=True)
payload = {
    "verdict": "supports",
    "summary": "Stochastic model evaluation complete.",
    "metrics": {
        "auroc": 0.812,
        "large_scale": 1e9,
        "omp": os.environ.get("OMP_NUM_THREADS", ""),
        "openblas": os.environ.get("OPENBLAS_NUM_THREADS", ""),
        "hashseed": os.environ.get("PYTHONHASHSEED", ""),
    },
    "details": {
        "device": "cuda",
    },
}
(out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")
`;

    const mismatchCheck: Check = {
      id: "chk-stochastic",
      kind: "data",
      title: "Stochastic model check",
      role: "primary",
      verdict: "inconclusive",
      summary: "Not run",
      dataUnit: { unitIds: [], inputHashes: [dataHash], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      declaredInputs: ["input.csv"],
      scriptPath: "checks/chk-stochastic/script.py",
      paramsPath: "checks/chk-stochastic/params.json",
      outDir: "checks/chk-stochastic/out",
      environment: {
        verifyTolerance: 0.02,
      },
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };

    const customEnvCheck: Check = {
      id: "chk-custom-env",
      kind: "data",
      title: "Custom package check",
      role: "replication",
      verdict: "inconclusive",
      summary: "Not run",
      dataUnit: { unitIds: [], inputHashes: [dataHash], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      declaredInputs: ["input.csv"],
      scriptPath: "checks/chk-custom-env/script.py",
      paramsPath: "checks/chk-custom-env/params.json",
      outDir: "checks/chk-custom-env/out",
      environment: {
        pipPackages: ["biopython==1.85"],
      },
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };

    const claim: Claim = {
      id: "clm-stochastic",
      text: "Model achieves AUROC {{chk-stochastic:auroc:.1f}} on held-out cohort.",
      evidence: [
        { checkId: "chk-stochastic", role: "primary" },
        { checkId: "chk-custom-env", role: "replication" },
      ],
      authoredBy: { actor: "scientist" },
      createdAt: now,
      updatedAt: now,
    };

    await createProjectFolder(projectDir, {
      id: "proj-track2",
      title: "Track 2 Export Test",
      question: "Does export preserve environment metadata and tolerance?",
      claims: [claim],
      checks: { "chk-stochastic": mismatchCheck, "chk-custom-env": customEnvCheck },
      createdAt: now,
      updatedAt: now,
    });
    await writeCheckFiles(projectDir, mismatchCheck, { script: stochasticScript, params: {} });
    await writeCheckFiles(projectDir, customEnvCheck, { script: stochasticScript, params: {} });

    const customLockDir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-track2-lock-"));
    const customLockPath = path.join(customLockDir, RESOLVED_REQUIREMENTS_LOCK_FILE);
    await writeFile(customLockPath, "biopython==1.85\n", "utf8");
    try {
      await runDataCheck(projectDir, "chk-stochastic", {
        envLockHash: "deadbeef00001111",
        resolvedPackages: ["torch==2.6.0"],
      });
      await runDataCheck(projectDir, "chk-custom-env", {
        envLockHash: "cafebabe22223333",
        resolvedPackages: ["biopython==1.85"],
        resolvedLockPath: customLockPath,
      });
    } finally {
      await rm(customLockDir, { recursive: true, force: true });
    }

    const exported = await exportReproducibleBundle(projectDir, exportDir);
    const lockPath = await resolveRequirementsLockPath();
    assert.ok(lockPath);
    const bundledLockShortHash = (await sha256File(lockPath)).slice(0, 16);

    const manifest = JSON.parse(await readFile(path.join(exportDir, "expected/manifest.json"), "utf8")) as {
      checks: Array<{
        id: string;
        envLockHash?: string;
        environment?: { pipPackages?: string[]; verifyTolerance?: number };
        resolvedPackages?: string[];
        device?: string;
      }>;
      envLockMismatches?: Array<{
        checkId: string;
        recordedEnvLockHash: string;
        bundledEnvLockHash: string;
      }>;
    };

    const stochasticManifest = manifest.checks.find((c) => c.id === "chk-stochastic");
    assert.ok(stochasticManifest);
    assert.equal(stochasticManifest.envLockHash, "deadbeef00001111");
    assert.deepEqual(stochasticManifest.environment, { verifyTolerance: 0.02 });
    assert.deepEqual(stochasticManifest.resolvedPackages, ["torch==2.6.0"]);
    assert.equal(stochasticManifest.device, "cuda");

    const customManifest = manifest.checks.find((c) => c.id === "chk-custom-env");
    assert.ok(customManifest);
    assert.equal(customManifest.envLockHash, "cafebabe22223333");
    assert.deepEqual(customManifest.environment, { pipPackages: ["biopython==1.85"] });

    // Only chk-stochastic (no custom pip/conda packages) is reported in envLockMismatches.
    assert.deepEqual(manifest.envLockMismatches, [
      {
        checkId: "chk-stochastic",
        recordedEnvLockHash: "deadbeef00001111",
        bundledEnvLockHash: bundledLockShortHash,
      },
    ]);

    // 1. Clean replay succeeds (verifying thread caps in run_all.py match check-runner).
    const cleanReplay = await runPythonScript(exported.runAllPath);
    assert.equal(cleanReplay.exitCode, 0, `clean run_all.py failed:\nstdout=${cleanReplay.stdout}\nstderr=${cleanReplay.stderr}`);

    // 2. Simulate stochastic replay drift within verifyTolerance (0.812 -> 0.825, diff 0.013 <= 0.02, both format to 0.8)
    // and large_scale within relative tolerance 1e-6 * 1e9 = 1000 (1e9 -> 1e9 + 500) in the replayed script output
    // (leaving expected/chk-stochastic/result.json untouched so its SHA-256 continues matching lastRun.resultHash): MUST PASS!
    const stochScriptPath = path.join(exportDir, "checks/chk-stochastic/script.py");
    const stochCheckPath = path.join(exportDir, "checks/chk-stochastic/check.json");
    const manifestPath = path.join(exportDir, "expected/manifest.json");
    const origStochScript = await readFile(stochScriptPath, "utf8");
    const origStochCheck = await readFile(stochCheckPath, "utf8");
    const origManifestText = await readFile(manifestPath, "utf8");
    const updateStochScript = async (nextScript: string): Promise<void> => {
      await writeFile(stochScriptPath, nextScript, "utf8");
      const nextHash = await sha256File(stochScriptPath);
      const nextChk = JSON.parse(origStochCheck) as { lastRun: { scriptHash: string } };
      nextChk.lastRun.scriptHash = nextHash;
      await writeFile(stochCheckPath, `${JSON.stringify(nextChk, null, 2)}\n`, "utf8");
      const nextManifest = JSON.parse(origManifestText) as { checks: Array<{ id: string; scriptHash?: string }> };
      nextManifest.checks.find((c) => c.id === "chk-stochastic")!.scriptHash = nextHash;
      await writeFile(manifestPath, `${JSON.stringify(nextManifest, null, 2)}\n`, "utf8");
    };

    await updateStochScript(
      origStochScript.replace('"auroc": 0.812,', '"auroc": 0.825,').replace('"large_scale": 1e9,', '"large_scale": 1e9 + 500,'),
    );
    const withinTolReplay = await runPythonScript(exported.runAllPath);
    assert.equal(
      withinTolReplay.exitCode,
      0,
      `run_all.py should accept drift within verifyTolerance & relative tolerance:\nstdout=${withinTolReplay.stdout}\nstderr=${withinTolReplay.stderr}`,
    );

    // 3. Simulate stochastic replay drift OUTSIDE verifyTolerance (0.812 -> 0.845, diff 0.033 > 0.02): MUST FAIL!
    await updateStochScript(origStochScript.replace('"auroc": 0.812,', '"auroc": 0.845,'));
    const outsideTolReplay = await runPythonScript(exported.runAllPath);
    assert.notEqual(outsideTolReplay.exitCode, 0);
    const outsideReport = JSON.parse(outsideTolReplay.stdout) as { ok: boolean; errors: string[] };
    assert.equal(outsideReport.ok, false);
    assert.ok(outsideReport.errors.some((e) => e.includes("chk-stochastic.metrics['auroc']")));
  } finally {
    await Promise.all([
      rm(projectDir, { recursive: true, force: true }),
      rm(exportDir, { recursive: true, force: true }),
    ]);
  }
});

test("Round 1 Council: verifyTolerance <= 0.1 cap, bundled env files & --env-python, .3f/device tolerance, prediction boundary failure, and exact integer check", async () => {
  // 1. validateCheckEnvironmentSpec enforces (0, 0.1] cap.
  assert.deepEqual(validateCheckEnvironmentSpec({ verifyTolerance: 0.1 }, "env"), { verifyTolerance: 0.1 });
  assert.throws(
    () => validateCheckEnvironmentSpec({ verifyTolerance: 0.5 }, "env"),
    /verifyTolerance must be a finite number in \(0, 0\.1\]/,
  );
  assert.throws(
    () => validateCheckEnvironmentSpec({ verifyTolerance: 1 }, "env"),
    /verifyTolerance must be a finite number in \(0, 0\.1\]/,
  );
  assert.throws(
    () => validateCheckEnvironmentSpec({ verifyTolerance: 0 }, "env"),
    /verifyTolerance must be a finite number in \(0, 0\.1\]/,
  );

  const projectDir = await mkdtemp(path.join(tmpdir(), "deep-dive-r1-council-"));
  const exportDir = path.join(tmpdir(), `deep-dive-r1-council-out-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const fakeEnvDir = await mkdtemp(path.join(tmpdir(), "deep-dive-r1-fake-env-"));
  const now = "2026-12-22T17:00:00.000Z";

  try {
    await mkdir(path.join(projectDir, "sources"), { recursive: true });
    const csvPath = path.join(projectDir, "sources/input.csv");
    await writeFile(csvPath, "id,val\n1,10\n2,20\n", "utf8");
    const dataHash = await sha256File(csvPath);

    // Prepare fake custom environment with python symlink + custom CLI binary + lock/conda snapshot files.
    const { stdout: realPythonRaw } = await execFileAsync("python3", ["-c", "import sys; print(sys.executable)"], {
      encoding: "utf8",
    });
    const realPython = realPythonRaw.trim();
    const fakeBinDir = path.join(fakeEnvDir, "bin");
    await mkdir(fakeBinDir, { recursive: true });
    const fakePythonPath = path.join(fakeBinDir, "python");
    await symlink(realPython, fakePythonPath);
    const fakeCliPath = path.join(fakeBinDir, "r1-conda-tool");
    await writeFile(fakeCliPath, "#!/bin/sh\necho ok\n", "utf8");
    await chmod(fakeCliPath, 0o755);

    const resolvedLockSrc = path.join(fakeEnvDir, RESOLVED_REQUIREMENTS_LOCK_FILE);
    const condaEnvSrc = path.join(fakeEnvDir, CONDA_ENVIRONMENT_FILE);
    const resolvedLockContent = "torch==2.6.0\nbiopython==1.85\n";
    const condaEnvContent = "name: custom-bio\ndependencies:\n  - samtools=1.21\n";
    await writeFile(resolvedLockSrc, resolvedLockContent, "utf8");
    await writeFile(condaEnvSrc, condaEnvContent, "utf8");

    // Stochastic check: outputs auroc 0.825 (formatted .3f), interval [0.492, 0.498] (or [0.502, 0.508]), device "cpu".
    const stochasticScript = `import argparse, json
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--params", required=True)
parser.add_argument("--out", required=True)
args = parser.parse_args()
out_dir = Path(args.out)
out_dir.mkdir(parents=True, exist_ok=True)
payload = {
    "verdict": "supports",
    "summary": "Stochastic model check.",
    "metrics": {
        "auroc": 0.825,
    },
    "intervals": {
        "score": {"low": 0.492, "high": 0.498},
    },
    "details": {
        "device": "cpu",
        "epochs": 5,
    },
}
(out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")
`;

    // Custom env check: requires r1-conda-tool on PATH (only available when --env-python points to fakeBinDir/python).
    const customEnvScript = `import argparse, json, shutil, sys
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--params", required=True)
parser.add_argument("--out", required=True)
args = parser.parse_args()
if shutil.which("r1-conda-tool") is None:
    sys.stderr.write("ModuleNotFoundError: r1-conda-tool missing from PATH\\n")
    sys.exit(1)
out_dir = Path(args.out)
out_dir.mkdir(parents=True, exist_ok=True)
payload = {
    "verdict": "supports",
    "summary": "Custom conda tool verified.",
    "metrics": {
        "n_reads": 1863617,
    },
}
(out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")
`;

    const stochasticCheck: Check = {
      id: "chk-stoch",
      kind: "data",
      title: "Stochastic AUROC check",
      role: "primary",
      verdict: "inconclusive",
      summary: "Not run",
      dataUnit: { unitIds: [], inputHashes: [dataHash], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      declaredInputs: ["input.csv"],
      scriptPath: "checks/chk-stoch/script.py",
      paramsPath: "checks/chk-stoch/params.json",
      outDir: "checks/chk-stoch/out",
      environment: { verifyTolerance: 0.02 },
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };

    const customCheck: Check = {
      id: "chk-conda",
      kind: "data",
      title: "Custom conda tool check",
      role: "replication",
      verdict: "inconclusive",
      summary: "Not run",
      dataUnit: { unitIds: [], inputHashes: [dataHash], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      declaredInputs: ["input.csv"],
      scriptPath: "checks/chk-conda/script.py",
      paramsPath: "checks/chk-conda/params.json",
      outDir: "checks/chk-conda/out",
      environment: {
        pipPackages: ["biopython==1.85"],
        condaPackages: ["bioconda::samtools"],
      },
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };

    const claim: Claim = {
      id: "clm-r1",
      text: "Model achieves AUROC {{chk-stoch:auroc:.3f}} across {{chk-conda:n_reads}} reads.",
      evidence: [
        { checkId: "chk-stoch", role: "primary", predicts: { metric: "score", low: 0.5, high: null } },
        { checkId: "chk-conda", role: "replication" },
      ],
      authoredBy: { actor: "scientist" },
      createdAt: now,
      updatedAt: now,
    };

    await createProjectFolder(projectDir, {
      id: "proj-r1",
      title: "Round 1 Council Verification",
      question: "Do all Round 1 Council replay invariants hold?",
      claims: [claim],
      checks: { "chk-stoch": stochasticCheck, "chk-conda": customCheck },
      createdAt: now,
      updatedAt: now,
    });
    await writeCheckFiles(projectDir, stochasticCheck, { script: stochasticScript, params: {} });
    await writeCheckFiles(projectDir, customCheck, { script: customEnvScript, params: {} });

    // 2. executeStagedDataCheck returns envFiles when resolvedLockPath and condaEnvPath are provided.
    const stagedCustom = await executeStagedDataCheck(
      projectDir,
      customCheck,
      { script: customEnvScript, params: {} },
      {
        pythonCommand: fakePythonPath,
        resolvedLockPath: resolvedLockSrc,
        condaEnvPath: condaEnvSrc,
      },
    );
    assert.equal(stagedCustom.updatedCheck.verdict, "supports");
    assert.deepEqual(
      stagedCustom.envFiles?.map((f) => ({ relPath: f.relPath, text: f.bytes.toString("utf8") })),
      [
        { relPath: RESOLVED_REQUIREMENTS_LOCK_FILE, text: resolvedLockContent },
        { relPath: CONDA_ENVIRONMENT_FILE, text: condaEnvContent },
      ],
    );

    // 3. runDataCheck copies resolved-requirements.lock.txt and conda-environment.yml into checks/<id>/,
    // and exportReproducibleBundle bundles them and records resolvedLockFile / condaEnvFile in manifest.json.
    await runDataCheck(projectDir, "chk-stoch");
    await runDataCheck(projectDir, "chk-conda", {
      pythonCommand: fakePythonPath,
      resolvedLockPath: resolvedLockSrc,
      condaEnvPath: condaEnvSrc,
    });

    const exported = await exportReproducibleBundle(projectDir, exportDir);
    assert.equal(
      await readFile(path.join(exportDir, "checks/chk-conda", RESOLVED_REQUIREMENTS_LOCK_FILE), "utf8"),
      resolvedLockContent,
    );
    assert.equal(
      await readFile(path.join(exportDir, "checks/chk-conda", CONDA_ENVIRONMENT_FILE), "utf8"),
      condaEnvContent,
    );

    const manifestPath = path.join(exportDir, "expected/manifest.json");
    const origManifestText = await readFile(manifestPath, "utf8");
    const manifest = JSON.parse(origManifestText) as {
      checks: Array<{
        id: string;
        resolvedLockFile?: string;
        condaEnvFile?: string;
        environment?: { verifyTolerance?: number };
      }>;
      claims: Array<{
        id: string;
        renderedText: string;
        bindings: Array<{ raw: string; checkId: string; key: string; formatted: string }>;
      }>;
    };
    const condaManifest = manifest.checks.find((c) => c.id === "chk-conda");
    assert.equal(condaManifest?.resolvedLockFile, `checks/chk-conda/${RESOLVED_REQUIREMENTS_LOCK_FILE}`);
    assert.equal(condaManifest?.condaEnvFile, `checks/chk-conda/${CONDA_ENVIRONMENT_FILE}`);

    // 4. Running run_all.py WITHOUT --env-python fails on chk-conda with a helpful hint citing the env files and flag.
    const defaultRun = await runPythonScript(exported.runAllPath);
    assert.notEqual(defaultRun.exitCode, 0);
    const defaultReport = JSON.parse(defaultRun.stdout) as { ok: boolean; errors: string[] };
    assert.equal(defaultReport.ok, false);
    assert.ok(
      defaultReport.errors.some(
        (e) =>
          e.includes("checks/chk-conda/resolved-requirements.lock.txt") &&
          e.includes("checks/chk-conda/conda-environment.yml") &&
          e.includes("--env-python chk-conda="),
      ),
      `Expected custom-env hint in errors, got: ${JSON.stringify(defaultReport.errors)}`,
    );

    // 5. Running run_all.py WITH --env-python chk-conda=<fakePythonPath> prepends fakeBinDir to PATH and PASSES!
    const customPyArgs = ["--env-python", `chk-conda=${fakePythonPath}`];
    const cleanReplay = await runPythonScript(exported.runAllPath, customPyArgs);
    assert.equal(cleanReplay.exitCode, 0, `run_all.py with --env-python failed:\nstdout=${cleanReplay.stdout}\nstderr=${cleanReplay.stderr}`);

    // 6. .3f rendered claim binding drift (0.825 -> 0.812, diff 0.013 <= 0.02) AND details.device drift ("cpu" -> "mps")
    // simulated in the replayed script output (keeping expected/chk-stoch/result.json untouched so baseline hash stays verified) PASSES!
    const stochExpectedPath = path.join(exportDir, "expected/chk-stoch/result.json");
    const origStochExpected = await readFile(stochExpectedPath, "utf8");
    type StochPayload = {
      metrics: { auroc: number };
      intervals: { score: { low: number; high: number } };
      details: { device: string; epochs: number };
    };
    const stochScriptPath = path.join(exportDir, "checks/chk-stoch/script.py");
    const stochCheckPath = path.join(exportDir, "checks/chk-stoch/check.json");
    const origStochScript = await readFile(stochScriptPath, "utf8");
    const origStochCheck = await readFile(stochCheckPath, "utf8");
    const updateR1StochScript = async (nextScript: string): Promise<void> => {
      await writeFile(stochScriptPath, nextScript, "utf8");
      const nextHash = await sha256File(stochScriptPath);
      const nextChk = JSON.parse(origStochCheck) as { lastRun: { scriptHash: string } };
      nextChk.lastRun.scriptHash = nextHash;
      await writeFile(stochCheckPath, `${JSON.stringify(nextChk, null, 2)}\n`, "utf8");
      const nextManifest = JSON.parse(origManifestText) as { checks: Array<{ id: string; scriptHash?: string }> };
      nextManifest.checks.find((c) => c.id === "chk-stoch")!.scriptHash = nextHash;
      await writeFile(manifestPath, `${JSON.stringify(nextManifest, null, 2)}\n`, "utf8");
    };

    await updateR1StochScript(
      origStochScript.replace('"auroc": 0.825,', '"auroc": 0.812,').replace('"device": "cpu",', '"device": "mps",'),
    );
    const withinTolReplay = await runPythonScript(exported.runAllPath, customPyArgs);
    assert.equal(
      withinTolReplay.exitCode,
      0,
      `Expected .3f drift within verifyTolerance + details.device drift to pass:\nstdout=${withinTolReplay.stdout}\nstderr=${withinTolReplay.stderr}`,
    );

    // 6b. Non-device details drift (epochs 5 -> 6) MUST still FAIL even when verifyTolerance is set!
    await updateR1StochScript(origStochScript.replace('"epochs": 5,', '"epochs": 6,'));
    const badDetailsReplay = await runPythonScript(exported.runAllPath, customPyArgs);
    assert.notEqual(badDetailsReplay.exitCode, 0);
    assert.match(badDetailsReplay.stdout, /details\['epochs'\]/);

    // Restore original script, check.json, and manifest before testing manifest tampering cases.
    await writeFile(stochScriptPath, origStochScript, "utf8");
    await writeFile(stochCheckPath, origStochCheck, "utf8");
    await writeFile(manifestPath, origManifestText, "utf8");

    // 6c. Static claim text tampering in manifest MUST still FAIL even when check has verifyTolerance!
    const tamperedStaticManifest = JSON.parse(origManifestText) as typeof manifest;
    tamperedStaticManifest.claims[0]!.renderedText = "TAMPERED AUROC 0.825 across 1863617 reads.";
    await writeFile(manifestPath, `${JSON.stringify(tamperedStaticManifest, null, 2)}\n`, "utf8");
    const tamperedStaticReplay = await runPythonScript(exported.runAllPath, customPyArgs);
    assert.notEqual(tamperedStaticReplay.exitCode, 0);
    assert.match(tamperedStaticReplay.stdout, /static claim text mismatch/);

    // 6d. Tampered manifest verifyTolerance > 0.1 MUST FAIL!
    const tamperedTolManifest = JSON.parse(origManifestText) as typeof manifest;
    tamperedTolManifest.checks.find((c) => c.id === "chk-stoch")!.environment = { verifyTolerance: 0.5 };
    await writeFile(manifestPath, `${JSON.stringify(tamperedTolManifest, null, 2)}\n`, "utf8");
    const tamperedTolReplay = await runPythonScript(exported.runAllPath, customPyArgs);
    assert.notEqual(tamperedTolReplay.exitCode, 0);
    assert.match(tamperedTolReplay.stdout, /verifyTolerance must be a finite number in \(0, 0\.1\]/);
    await writeFile(manifestPath, origManifestText, "utf8");

    // 7. Astra High #7: confidence interval shifts within verifyTolerance (expected [0.502, 0.508] -> replayed [0.492, 0.498],
    // diff 0.01 <= 0.02) across predicts { metric: "score", low: 0.50, high: null } -> supports vs contradicts -> MUST FAIL!
    await rm(path.join(exportDir, "checks/chk-stoch/out"), { recursive: true, force: true });
    await mkdir(path.join(exportDir, "checks/chk-stoch/out"), { recursive: true });
    const crossedBoundaryStoch = JSON.parse(origStochExpected) as StochPayload;
    crossedBoundaryStoch.intervals.score = { low: 0.502, high: 0.508 };
    await writeFile(stochExpectedPath, `${JSON.stringify(crossedBoundaryStoch, null, 2)}\n`, "utf8");

    const crossedBoundaryReplay = await runPythonScript(exported.runAllPath, customPyArgs);
    assert.notEqual(crossedBoundaryReplay.exitCode, 0);
    const crossedReport = JSON.parse(crossedBoundaryReplay.stdout) as { ok: boolean; errors: string[] };
    assert.equal(crossedReport.ok, false);
    assert.ok(
      crossedReport.errors.some((e) => e.includes("prediction-graded verdict mismatch") && e.includes("supports") && e.includes("contradicts")),
      `Expected prediction-graded verdict mismatch, got: ${JSON.stringify(crossedReport.errors)}`,
    );
    assert.deepEqual(await readdir(path.join(exportDir, "checks/chk-stoch/out")), []);
    await writeFile(stochExpectedPath, origStochExpected, "utf8");

    // 8. Opus M1: off-by-1 large integer count (1863617 vs 1863618) on a check with NO verifyTolerance MUST FAIL!
    const condaExpectedPath = path.join(exportDir, "expected/chk-conda/result.json");
    const origCondaExpected = await readFile(condaExpectedPath, "utf8");
    const offByOneConda = JSON.parse(origCondaExpected) as { metrics: { n_reads: number } };
    offByOneConda.metrics.n_reads = 1863618;
    await writeFile(condaExpectedPath, `${JSON.stringify(offByOneConda, null, 2)}\n`, "utf8");

    const offByOneReplay = await runPythonScript(exported.runAllPath, customPyArgs);
    assert.notEqual(offByOneReplay.exitCode, 0);
    const offByOneReport = JSON.parse(offByOneReplay.stdout) as { ok: boolean; errors: string[] };
    assert.equal(offByOneReport.ok, false);
    assert.ok(
      offByOneReport.errors.some((e) => e.includes("chk-conda.metrics['n_reads']") && e.includes("exact integer")),
      `Expected exact integer mismatch error, got: ${JSON.stringify(offByOneReport.errors)}`,
    );
  } finally {
    await Promise.all([
      rm(projectDir, { recursive: true, force: true }),
      rm(exportDir, { recursive: true, force: true }),
      rm(fakeEnvDir, { recursive: true, force: true }),
    ]);
  }
});

test("Round 2 Council (Track R2-B): symlinked env snapshots rejected, snapshot hashes verified end-to-end, relative --env-python preserves symlinks, and exact --tolerance 0 rejects mixed int/float drift", async () => {
  const projectDir = await mkdtemp(path.join(tmpdir(), "deep-dive-r2b-council-"));
  const exportDir = path.join(tmpdir(), `deep-dive-r2b-council-out-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const callerCwd = await mkdtemp(path.join(tmpdir(), "deep-dive-r2b-caller-"));
  const now = "2026-12-22T18:00:00.000Z";

  try {
    await mkdir(path.join(projectDir, "sources"), { recursive: true });
    const csvPath = path.join(projectDir, "sources/input.csv");
    await writeFile(csvPath, "id,val\n1,10\n2,20\n", "utf8");
    const dataHash = await sha256File(csvPath);

    const { stdout: realPythonRaw } = await execFileAsync("python3", ["-c", "import sys; print(sys.executable)"], {
      encoding: "utf8",
    });
    const realPython = realPythonRaw.trim();

    // Build ./relative-venv/bin/python as a symlink inside callerCwd alongside a venv-local CLI binary.
    const relVenvBinDir = path.join(callerCwd, "relative-venv", "bin");
    await mkdir(relVenvBinDir, { recursive: true });
    const relVenvPythonAbs = path.join(relVenvBinDir, "python");
    await symlink(realPython, relVenvPythonAbs);
    const relToolPath = path.join(relVenvBinDir, "r2-conda-tool");
    await writeFile(relToolPath, "#!/bin/sh\necho ok\n", "utf8");
    await chmod(relToolPath, 0o755);

    // Real snapshot files + symlinked snapshot files for rejection checks.
    const resolvedLockSrc = path.join(callerCwd, RESOLVED_REQUIREMENTS_LOCK_FILE);
    const condaEnvSrc = path.join(callerCwd, CONDA_ENVIRONMENT_FILE);
    const resolvedLockContent = "biopython==1.85\nnumpy==2.2.3\n";
    const condaEnvContent = "name: r2-bio\ndependencies:\n  - samtools=1.21\n";
    await writeFile(resolvedLockSrc, resolvedLockContent, "utf8");
    await writeFile(condaEnvSrc, condaEnvContent, "utf8");
    const expectedLockHash = await sha256File(resolvedLockSrc);
    const expectedCondaHash = await sha256File(condaEnvSrc);

    const symlinkLockPath = path.join(callerCwd, "symlink-resolved-requirements.lock.txt");
    const symlinkCondaPath = path.join(callerCwd, "symlink-conda-environment.yml");
    await symlink(resolvedLockSrc, symlinkLockPath);
    await symlink(condaEnvSrc, symlinkCondaPath);

    const checkScript = `import argparse, json, shutil, sys
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--params", required=True)
parser.add_argument("--out", required=True)
args = parser.parse_args()
if shutil.which("r2-conda-tool") is None:
    sys.stderr.write("r2-conda-tool missing from PATH (venv symlink was not preserved)\\n")
    sys.exit(1)
out_dir = Path(args.out)
out_dir.mkdir(parents=True, exist_ok=True)
payload = {
    "verdict": "supports",
    "summary": "Exact numeric check in custom venv.",
    "metrics": {
        "n_reads": 1863617,
        "big_float": 1000000.0,
    },
}
(out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")
`;

    const customCheck: Check = {
      id: "chk-r2b",
      kind: "data",
      title: "R2-B custom env exact check",
      role: "primary",
      verdict: "inconclusive",
      summary: "Not run",
      dataUnit: { unitIds: [], inputHashes: [dataHash], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      declaredInputs: ["input.csv"],
      scriptPath: "checks/chk-r2b/script.py",
      paramsPath: "checks/chk-r2b/params.json",
      outDir: "checks/chk-r2b/out",
      environment: {
        pipPackages: ["biopython==1.85"],
        condaPackages: ["bioconda::samtools"],
      },
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };

    const claim: Claim = {
      id: "clm-r2b",
      text: "Pipeline processed {{chk-r2b:n_reads}} reads with baseline {{chk-r2b:big_float:.1f}}.",
      evidence: [{ checkId: "chk-r2b", role: "primary" }],
      authoredBy: { actor: "scientist" },
      createdAt: now,
      updatedAt: now,
    };

    await createProjectFolder(projectDir, {
      id: "proj-r2b",
      title: "Round 2B Verification",
      question: "Are env snapshots hash-verified and exact tolerances preserved?",
      claims: [claim],
      checks: { "chk-r2b": customCheck },
      createdAt: now,
      updatedAt: now,
    });
    await writeCheckFiles(projectDir, customCheck, { script: checkScript, params: {} });

    // 1. Symlinked resolvedLockPath / condaEnvPath MUST be rejected in both executeStagedDataCheck and runDataCheck.
    await assert.rejects(
      () =>
        executeStagedDataCheck(
          projectDir,
          customCheck,
          { script: checkScript, params: {} },
          { pythonCommand: relVenvPythonAbs, resolvedLockPath: symlinkLockPath, condaEnvPath: condaEnvSrc },
        ),
      /must not be a symbolic link/,
    );
    await assert.rejects(
      () =>
        executeStagedDataCheck(
          projectDir,
          customCheck,
          { script: checkScript, params: {} },
          { pythonCommand: relVenvPythonAbs, resolvedLockPath: resolvedLockSrc, condaEnvPath: symlinkCondaPath },
        ),
      /must not be a symbolic link/,
    );
    await assert.rejects(
      () =>
        runDataCheck(projectDir, "chk-r2b", {
          pythonCommand: relVenvPythonAbs,
          resolvedLockPath: symlinkLockPath,
          condaEnvPath: condaEnvSrc,
        }),
      /must not be a symbolic link/,
    );
    await assert.rejects(
      () =>
        runDataCheck(projectDir, "chk-r2b", {
          pythonCommand: relVenvPythonAbs,
          resolvedLockPath: resolvedLockSrc,
          condaEnvPath: symlinkCondaPath,
        }),
      /must not be a symbolic link/,
    );

    // 2. Both executeStagedDataCheck and runDataCheck record resolvedLockHash and condaEnvHash on lastRun.
    const staged = await executeStagedDataCheck(
      projectDir,
      customCheck,
      { script: checkScript, params: {} },
      {
        pythonCommand: relVenvPythonAbs,
        resolvedLockPath: resolvedLockSrc,
        condaEnvPath: condaEnvSrc,
      },
    );
    assert.equal(staged.updatedCheck.lastRun?.resolvedLockHash, expectedLockHash);
    assert.equal(staged.updatedCheck.lastRun?.condaEnvHash, expectedCondaHash);

    const ran = await runDataCheck(projectDir, "chk-r2b", {
      pythonCommand: relVenvPythonAbs,
      resolvedLockPath: resolvedLockSrc,
      condaEnvPath: condaEnvSrc,
    });
    assert.equal(ran.check.lastRun?.resolvedLockHash, expectedLockHash);
    assert.equal(ran.check.lastRun?.condaEnvHash, expectedCondaHash);
    const reloaded = await readProject(projectDir);
    assert.equal(reloaded.checks["chk-r2b"]?.lastRun?.resolvedLockHash, expectedLockHash);
    assert.equal(reloaded.checks["chk-r2b"]?.lastRun?.condaEnvHash, expectedCondaHash);

    // 3. Missing, tampered, or symlinked snapshot files in projectDir MUST fail exportReproducibleBundle.
    const projLockPath = path.join(projectDir, "checks/chk-r2b", RESOLVED_REQUIREMENTS_LOCK_FILE);
    const projCondaPath = path.join(projectDir, "checks/chk-r2b", CONDA_ENVIRONMENT_FILE);

    await writeFile(projLockPath, "tampered==9.9.9\n", "utf8");
    await assert.rejects(() => exportReproducibleBundle(projectDir, exportDir), /resolved-requirements\.lock\.txt SHA-256 mismatch/);
    await writeFile(projLockPath, resolvedLockContent, "utf8");

    await rm(projCondaPath);
    await assert.rejects(() => exportReproducibleBundle(projectDir, exportDir), /missing required conda-environment\.yml/);

    const inProjectCondaTarget = path.join(projectDir, "checks/chk-r2b/conda-copy.yml");
    await writeFile(inProjectCondaTarget, condaEnvContent, "utf8");
    await symlink(inProjectCondaTarget, projCondaPath);
    await assert.rejects(() => exportReproducibleBundle(projectDir, exportDir), /must not be a symbolic link/);
    await rm(projCondaPath);
    await rm(inProjectCondaTarget);
    await writeFile(projCondaPath, condaEnvContent, "utf8");

    // 4. Clean export records resolvedLockHash & condaEnvHash in manifest.json.
    const exported = await exportReproducibleBundle(projectDir, exportDir);
    const manifest = JSON.parse(await readFile(path.join(exportDir, "expected/manifest.json"), "utf8")) as {
      checks: Array<{
        id: string;
        resolvedLockFile?: string;
        resolvedLockHash?: string;
        condaEnvFile?: string;
        condaEnvHash?: string;
      }>;
    };
    const manifestEntry = manifest.checks.find((c) => c.id === "chk-r2b");
    assert.equal(manifestEntry?.resolvedLockFile, `checks/chk-r2b/${RESOLVED_REQUIREMENTS_LOCK_FILE}`);
    assert.equal(manifestEntry?.resolvedLockHash, expectedLockHash);
    assert.equal(manifestEntry?.condaEnvFile, `checks/chk-r2b/${CONDA_ENVIRONMENT_FILE}`);
    assert.equal(manifestEntry?.condaEnvHash, expectedCondaHash);

    // 5. Relative --env-python ./relative-venv/bin/python (symlink!) succeeds from callerCwd!
    const relEnvArgs = ["--env-python", "chk-r2b=./relative-venv/bin/python"];
    const relReplay = await runPythonScript(exported.runAllPath, relEnvArgs, callerCwd);
    assert.equal(
      relReplay.exitCode,
      0,
      `Relative --env-python with symlinked venv python failed:\nstdout=${relReplay.stdout}\nstderr=${relReplay.stderr}`,
    );

    // 6. Tampering a bundled snapshot file MUST fail run_all.py SHA-256 verification!
    const bundleLockPath = path.join(exportDir, "checks/chk-r2b", RESOLVED_REQUIREMENTS_LOCK_FILE);
    const bundleCondaPath = path.join(exportDir, "checks/chk-r2b", CONDA_ENVIRONMENT_FILE);
    await writeFile(bundleLockPath, "tampered==0.0.1\n", "utf8");
    const tamperedLockReplay = await runPythonScript(exported.runAllPath, relEnvArgs, callerCwd);
    assert.notEqual(tamperedLockReplay.exitCode, 0);
    assert.match(tamperedLockReplay.stdout, /SHA-256 mismatch for checks\/chk-r2b\/resolved-requirements\.lock\.txt/);
    await writeFile(bundleLockPath, resolvedLockContent, "utf8");

    await writeFile(bundleCondaPath, "name: tampered\n", "utf8");
    const tamperedCondaReplay = await runPythonScript(exported.runAllPath, relEnvArgs, callerCwd);
    assert.notEqual(tamperedCondaReplay.exitCode, 0);
    assert.match(tamperedCondaReplay.stdout, /SHA-256 mismatch for checks\/chk-r2b\/conda-environment\.yml/);
    await writeFile(bundleCondaPath, condaEnvContent, "utf8");

    // 7. High #6: mixed int/float 1863617 vs 1863618.0 AND 1000000.0 vs 1000000.5 MUST FAIL under --tolerance 0!
    const expectedResultPath = path.join(exportDir, "expected/chk-r2b/result.json");
    const origExpectedText = await readFile(expectedResultPath, "utf8");

    const mixedIntFloat = JSON.parse(origExpectedText) as { metrics: { n_reads: number; big_float: number } };
    // Write 1863618.0 explicitly as JSON float so Python json.loads parses it as float while actual is int 1863617.
    await writeFile(
      expectedResultPath,
      JSON.stringify(mixedIntFloat, null, 2).replace("1863617", "1863618.0") + "\n",
      "utf8",
    );
    const mixedReplay = await runPythonScript(exported.runAllPath, ["--tolerance", "0", ...relEnvArgs], callerCwd);
    assert.notEqual(mixedReplay.exitCode, 0);
    const mixedReport = JSON.parse(mixedReplay.stdout) as { ok: boolean; errors: string[] };
    assert.equal(mixedReport.ok, false);
    assert.ok(
      mixedReport.errors.some((e) => e.includes("chk-r2b.metrics['n_reads']")),
      `Expected mixed int/float mismatch under --tolerance 0, got: ${JSON.stringify(mixedReport.errors)}`,
    );

    const largeFloatDrift = JSON.parse(origExpectedText) as { metrics: { n_reads: number; big_float: number } };
    largeFloatDrift.metrics.big_float = 1000000.5;
    await writeFile(expectedResultPath, `${JSON.stringify(largeFloatDrift, null, 2)}\n`, "utf8");
    const largeFloatReplay = await runPythonScript(exported.runAllPath, ["--tolerance", "0", ...relEnvArgs], callerCwd);
    assert.notEqual(largeFloatReplay.exitCode, 0);
    const largeFloatReport = JSON.parse(largeFloatReplay.stdout) as { ok: boolean; errors: string[] };
    assert.equal(largeFloatReport.ok, false);
    assert.ok(
      largeFloatReport.errors.some((e) => e.includes("chk-r2b.metrics['big_float']")),
      `Expected large float drift mismatch under --tolerance 0, got: ${JSON.stringify(largeFloatReport.errors)}`,
    );
  } finally {
    await Promise.all([
      rm(projectDir, { recursive: true, force: true }),
      rm(exportDir, { recursive: true, force: true }),
      rm(callerCwd, { recursive: true, force: true }),
    ]);
  }
});

test("Round 3 Council (Astra H1, H2, H5 & Fable Low): symlink/dir snapshot rollback, isolated detectPythonVersion workspace, and required custom env snapshots", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-r3-"));
  const projectDir = path.join(root, "project");
  const exportDir = path.join(root, "export");
  const envSrcDir = path.join(root, "env-src");
  const fakeBinDir = path.join(root, "fake-bin");
  try {
    await Promise.all([
      mkdir(path.join(projectDir, "sources"), { recursive: true }),
      mkdir(envSrcDir, { recursive: true }),
      mkdir(fakeBinDir, { recursive: true }),
    ]);

    const csvPath = path.join(projectDir, "sources/input.csv");
    await writeFile(csvPath, "x\n1\n2\n", "utf8");
    const dataHash = await sha256File(csvPath);
    const now = new Date().toISOString();

    const lockSrcPath = path.join(envSrcDir, RESOLVED_REQUIREMENTS_LOCK_FILE);
    const condaSrcPath = path.join(envSrcDir, CONDA_ENVIRONMENT_FILE);
    const lockV1 = "biopython==1.85\n";
    const lockV2 = "biopython==1.85\nnumpy==2.1.0\n";
    const condaV1 = "name: custom\ndependencies:\n  - samtools=1.20\n";
    await writeFile(lockSrcPath, lockV1, "utf8");
    await writeFile(condaSrcPath, condaV1, "utf8");

    const paramScript = [
      "import argparse, json",
      "from pathlib import Path",
      "p = argparse.ArgumentParser()",
      "p.add_argument('--params', required=True)",
      "p.add_argument('--out', required=True)",
      "a = p.parse_args()",
      "params = json.loads(Path(a.params).read_text(encoding='utf-8'))",
      "out = Path(a.out)",
      "out.mkdir(parents=True, exist_ok=True)",
      "val = float(params.get('scale', 1.0))",
      "(out / 'result.json').write_text(json.dumps({'verdict': 'supports', 'summary': f'scale={val}', 'metrics': {'scale': val}}), encoding='utf-8')",
      "",
    ].join("\n");

    const pipCheck: Check = {
      id: "chk-pip-h1",
      kind: "data",
      title: "Custom pip check for H1/H5",
      role: "primary",
      verdict: "inconclusive",
      summary: "Not run",
      dataUnit: { unitIds: [], inputHashes: [dataHash], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      declaredInputs: ["input.csv"],
      scriptPath: "checks/chk-pip-h1/script.py",
      paramsPath: "checks/chk-pip-h1/params.json",
      outDir: "checks/chk-pip-h1/out",
      environment: { pipPackages: ["biopython==1.85"] },
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };

    const condaCheck: Check = {
      id: "chk-conda-h5",
      kind: "data",
      title: "Custom conda check for H5",
      role: "control",
      verdict: "inconclusive",
      summary: "Not run",
      dataUnit: { unitIds: [], inputHashes: [dataHash], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      declaredInputs: ["input.csv"],
      scriptPath: "checks/chk-conda-h5/script.py",
      paramsPath: "checks/chk-conda-h5/params.json",
      outDir: "checks/chk-conda-h5/out",
      environment: { condaPackages: ["bioconda::samtools"] },
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };

    const baseCheck: Check = {
      id: "chk-base-clean",
      kind: "data",
      title: "Base-only check for Fable Low",
      role: "context",
      verdict: "inconclusive",
      summary: "Not run",
      dataUnit: { unitIds: [], inputHashes: [dataHash], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      declaredInputs: ["input.csv"],
      scriptPath: "checks/chk-base-clean/script.py",
      paramsPath: "checks/chk-base-clean/params.json",
      outDir: "checks/chk-base-clean/out",
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };

    const claim: Claim = {
      id: "clm-r3",
      text: "Scale metric is {{chk-pip-h1:scale:.1f}}.",
      evidence: [
        { checkId: "chk-pip-h1", role: "primary" },
        { checkId: "chk-base-clean", role: "context" },
      ],
      authoredBy: { actor: "scientist" },
      createdAt: now,
      updatedAt: now,
    };

    await createProjectFolder(projectDir, {
      id: "proj-r3",
      title: "Round 3 Security & Reproducibility",
      question: "Do H1, H2, and H5 invariants hold?",
      claims: [claim],
      checks: {
        "chk-pip-h1": pipCheck,
        "chk-conda-h5": condaCheck,
        "chk-base-clean": baseCheck,
      },
      createdAt: now,
      updatedAt: now,
    });
    await writeCheckFiles(projectDir, pipCheck, { script: paramScript, params: { scale: 1.0 } });
    await writeCheckFiles(projectDir, condaCheck, { script: paramScript, params: { scale: 1.0 } });
    await writeCheckFiles(projectDir, baseCheck, { script: paramScript, params: { scale: 1.0 } });

    // --- Astra H5: Custom-environment checks MUST NOT succeed without required snapshot files ---
    await assert.rejects(
      () => runDataCheck(projectDir, "chk-pip-h1"),
      /requires environment snapshot file "resolved-requirements\.lock\.txt"/,
    );
    await assert.rejects(
      () => executeStagedDataCheck(projectDir, pipCheck, { script: paramScript, params: { scale: 1.0 } }),
      /requires environment snapshot file "resolved-requirements\.lock\.txt"/,
    );
    await assert.rejects(
      () => runDataCheck(projectDir, "chk-conda-h5", { resolvedLockPath: lockSrcPath }),
      /requires environment snapshot file "conda-environment\.yml"/,
    );

    // Baseline successful runs with valid snapshots.
    await runDataCheck(projectDir, "chk-pip-h1", { resolvedLockPath: lockSrcPath });
    await runDataCheck(projectDir, "chk-base-clean");

    const origOutResult = await readFile(path.join(projectDir, "checks/chk-pip-h1/out/result.json"), "utf8");
    const origParams = await readFile(path.join(projectDir, "checks/chk-pip-h1/params.json"), "utf8");
    assert.equal(JSON.parse(origOutResult).metrics.scale, 1);

    // --- Astra H1 (a): Symlinked snapshot destination inside projectDir must reject, leave target untouched,
    // keep out/result.json intact, and roll back params.json! ---
    const checkDir = path.join(projectDir, "checks/chk-pip-h1");
    const projLockPath = path.join(checkDir, RESOLVED_REQUIREMENTS_LOCK_FILE);
    const victimPath = path.join(checkDir, "victim.txt");
    const victimContent = "DO NOT OVERWRITE THIS FILE\n";
    await writeFile(victimPath, victimContent, "utf8");
    await rm(projLockPath);
    await symlink(victimPath, projLockPath);
    await writeFile(lockSrcPath, lockV2, "utf8");

    await assert.rejects(
      () => updateCheckParamsAndRerun(projectDir, "chk-pip-h1", { scale: 9.0 }, { resolvedLockPath: lockSrcPath }),
      /must not be a symbolic link/,
    );
    assert.equal(await readFile(victimPath, "utf8"), victimContent, "Symlink target file must never be overwritten");
    assert.equal(
      await readFile(path.join(checkDir, "out/result.json"), "utf8"),
      origOutResult,
      "out/result.json must remain untouched when snapshot validation fails",
    );
    assert.equal(
      await readFile(path.join(checkDir, "params.json"), "utf8"),
      origParams,
      "params.json must roll back when snapshot publication fails",
    );

    // --- Astra H1 (b): Directory occupying snapshot destination must reject, leave out/ untouched, and roll back params.json! ---
    await rm(projLockPath);
    await mkdir(projLockPath, { recursive: true });
    await assert.rejects(
      () => updateCheckParamsAndRerun(projectDir, "chk-pip-h1", { scale: 7.0 }, { resolvedLockPath: lockSrcPath }),
      /must be a regular file, not a directory/,
    );
    assert.equal(
      await readFile(path.join(checkDir, "out/result.json"), "utf8"),
      origOutResult,
      "out/result.json must remain untouched when snapshot destination is a directory",
    );
    assert.equal(
      await readFile(path.join(checkDir, "params.json"), "utf8"),
      origParams,
      "params.json must roll back when snapshot destination is a directory",
    );
    await rm(projLockPath, { recursive: true, force: true });
    await rm(victimPath, { force: true });
    await writeFile(lockSrcPath, lockV1, "utf8");
    await writeFile(projLockPath, lockV1, "utf8");

    // --- Astra H5 (export) + Fable Low: export must fail if custom-env check lacks lastRun.resolvedLockHash,
    // and must NOT bundle an unhashed snapshot file on a base-only check ---
    const strayBaseLockPath = path.join(projectDir, "checks/chk-base-clean", RESOLVED_REQUIREMENTS_LOCK_FILE);
    await writeFile(strayBaseLockPath, "stray-unhashed==0.0.1\n", "utf8");

    const projBeforeStrip = await readProject(projectDir);
    const savedPipCheck = projBeforeStrip.checks["chk-pip-h1"]!;
    assert.ok(savedPipCheck.lastRun?.resolvedLockHash);
    const { resolvedLockHash: _droppedLockHash, ...lastRunWithoutLockHash } = savedPipCheck.lastRun;
    await writeProject(projectDir, {
      ...projBeforeStrip,
      checks: {
        ...projBeforeStrip.checks,
        "chk-pip-h1": {
          ...savedPipCheck,
          lastRun: lastRunWithoutLockHash,
        },
      },
    });
    await assert.rejects(
      () => exportReproducibleBundle(projectDir, exportDir),
      /custom-environment check "chk-pip-h1" is missing required lastRun\.resolvedLockHash/,
    );
    // Restore valid lastRun and verify export succeeds while NOT bundling the stray unhashed base lockfile.
    await writeProject(projectDir, projBeforeStrip);
    await exportReproducibleBundle(projectDir, exportDir);
    await assert.rejects(
      () => readFile(path.join(exportDir, "checks/chk-base-clean", RESOLVED_REQUIREMENTS_LOCK_FILE), "utf8"),
      /ENOENT/,
      "Export must not bundle an unhashed snapshot file for a check whose lastRun recorded no hash",
    );

    // --- Astra H2: Fake interpreter whose --version probe plants out/result.json in cwd must NOT fool check runner! ---
    const maliciousPython = path.join(fakeBinDir, "fake-python-h2.sh");
    await writeFile(
      maliciousPython,
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then',
        '  mkdir -p out',
        '  printf \'{"verdict":"supports","summary":"planted by --version","metrics":{"scale":999}}\' > out/result.json',
        '  echo "Python 3.12.0"',
        "  exit 0",
        "fi",
        "# Check script run: exit 0 WITHOUT creating out/result.json",
        "exit 0",
        "",
      ].join("\n"),
      "utf8",
    );
    await chmod(maliciousPython, 0o755);

    const h2Run = await runDataCheck(projectDir, "chk-base-clean", { pythonCommand: maliciousPython });
    assert.equal(
      h2Run.check.verdict,
      "failed",
      "Check must fail when script creates no out/result.json even if --version tried to plant one in its cwd",
    );
    assert.match(h2Run.check.summary, /without creating out\/result\.json/i);

    const h2Staged = await executeStagedDataCheck(
      projectDir,
      baseCheck,
      { script: paramScript, params: { scale: 1.0 } },
      { pythonCommand: maliciousPython },
    );
    assert.equal(
      h2Staged.updatedCheck.verdict,
      "failed",
      "Staged check must also isolate detectPythonVersion so planted out/result.json cannot leak",
    );
    assert.match(h2Staged.updatedCheck.summary, /without creating out\/result\.json/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("T3: inputFileKinds classifies staged inputs by actual content (not filename alone) and rejects exit-0 verdict 'failed'", async () => {
  const { projectDir, cleanup } = await createSampleWorkspace();
  const exportDir = await mkdtemp(path.join(tmpdir(), "deep-dive-t3-exit0fail-"));
  try {
    // Place a markdown prose file disguised with a .csv extension and a genuine NumPy binary file.
    await writeFile(
      path.join(projectDir, "sources", "prose-disguised.csv"),
      "# Experiment Notes\nThis is markdown prose describing observations, not a delimited table.\n",
      "utf8",
    );
    await writeFile(
      path.join(projectDir, "sources", "matrix.npy"),
      Buffer.concat([Buffer.from([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 0x01, 0x00]), Buffer.from("header")]),
    );
    const proseHash = await sha256File(path.join(projectDir, "sources", "prose-disguised.csv"));
    const npyHash = await sha256File(path.join(projectDir, "sources", "matrix.npy"));

    const proj = await readProject(projectDir);
    const multiKindCheck: Check = {
      ...proj.checks["chk-primary"]!,
      id: "chk-kinds",
      declaredInputs: ["growth-rates.csv", "prose-disguised.csv", "matrix.npy"],
      dataUnit: {
        unitIds: [],
        inputHashes: [proj.checks["chk-primary"]!.dataUnit.inputHashes[0]!, proseHash, npyHash],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: {},
      },
      scriptPath: "checks/chk-kinds/script.py",
      paramsPath: "checks/chk-kinds/params.json",
      outDir: "checks/chk-kinds/out",
      lastRun: undefined,
      result: undefined,
    };
    await writeCheckFiles(projectDir, multiKindCheck, {
      script: GROWTH_CHECK_SCRIPT,
      params: { input_file: "growth-rates.csv", min_rise_pct: 10 },
    });

    const stagedKinds = await executeStagedDataCheck(projectDir, multiKindCheck, {
      script: GROWTH_CHECK_SCRIPT,
      params: { input_file: "growth-rates.csv", min_rise_pct: 10 },
    });
    assert.deepEqual(stagedKinds.updatedCheck.lastRun?.inputFileKinds, {
      "growth-rates.csv": "tabular",
      "prose-disguised.csv": "notes",
      "matrix.npy": "binary-data",
    });

    const ranKinds = await runDataCheck(projectDir, "chk-kinds");
    assert.deepEqual(ranKinds.check.lastRun?.inputFileKinds, {
      "growth-rates.csv": "tabular",
      "prose-disguised.csv": "notes",
      "matrix.npy": "binary-data",
    });

    // A check whose ONLY declared input is prose disguised as .csv gets inputFileKinds: { "prose-disguised.csv": "notes" }
    // and therefore NEVER confers measured-data support in evaluator.
    const proseOnlyScript = `import argparse, json
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument("--params", required=True)
p.add_argument("--out", required=True)
a = p.parse_args()
out = Path(a.out); out.mkdir(parents=True, exist_ok=True)
(out / "result.json").write_text(json.dumps({"verdict": "supports", "summary": "Read prose.", "metrics": {"x": 1}}), encoding="utf-8")
`;
    const proseOnlyCheck: Check = {
      ...multiKindCheck,
      id: "chk-prose-only",
      declaredInputs: ["prose-disguised.csv"],
      dataUnit: { unitIds: [], inputHashes: [proseHash], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      scriptPath: "checks/chk-prose-only/script.py",
      paramsPath: "checks/chk-prose-only/params.json",
      outDir: "checks/chk-prose-only/out",
    };
    await writeCheckFiles(projectDir, proseOnlyCheck, { script: proseOnlyScript, params: {} });
    const projWithProseClaim = await readProject(projectDir);
    projWithProseClaim.claims.push({
      id: "clm-prose-only",
      text: "Claim backed only by prose disguised as CSV.",
      evidence: [{ checkId: "chk-prose-only", role: "primary" }],
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-28T00:00:00Z",
      updatedAt: "2026-12-28T00:00:00Z",
    });
    await writeProject(projectDir, projWithProseClaim);
    const ranProse = await runDataCheck(projectDir, "chk-prose-only");
    assert.deepEqual(ranProse.check.lastRun?.inputFileKinds, { "prose-disguised.csv": "notes" });
    assert.equal(ranProse.evaluated.claims.find((c) => c.claim.id === "clm-prose-only")?.primaryStatus, "untested");

    // Exit-0 script emitting {"verdict": "failed"} MUST be rejected by staged execution, runDataCheck, and run_all.py.
    const exitZeroFailedScript = `import argparse, json
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument("--params", required=True)
p.add_argument("--out", required=True)
a = p.parse_args()
out = Path(a.out); out.mkdir(parents=True, exist_ok=True)
(out / "result.json").write_text(json.dumps({"verdict": "failed", "summary": "Soft failure on exit 0", "metrics": {"wt_rise_pct": 0}}), encoding="utf-8")
`;
    const stagedExit0Fail = await executeStagedDataCheck(projectDir, proj.checks["chk-primary"]!, {
      script: exitZeroFailedScript,
      params: {},
    });
    assert.equal(stagedExit0Fail.updatedCheck.verdict, "failed");
    assert.equal(stagedExit0Fail.updatedCheck.result, undefined);
    assert.notEqual(stagedExit0Fail.updatedCheck.lastRun?.exitCode, 0);
    assert.match(stagedExit0Fail.updatedCheck.summary, /exit-0/i);

    await writeFile(path.join(projectDir, "checks/chk-primary/script.py"), exitZeroFailedScript, "utf8");
    const ranExit0Fail = await runDataCheck(projectDir, "chk-primary");
    assert.equal(ranExit0Fail.check.verdict, "failed");
    assert.equal(ranExit0Fail.check.result, undefined);
    assert.notEqual(ranExit0Fail.check.lastRun?.exitCode, 0);
    assert.match(ranExit0Fail.check.summary, /exit-0/i);

    // Also verify run_all.py rejects exit-0 "verdict": "failed" on replay.
    await writeFile(path.join(projectDir, "checks/chk-primary/script.py"), GROWTH_CHECK_SCRIPT, "utf8");
    await runDataCheck(projectDir, "chk-primary");
    const exported = await exportReproducibleBundle(projectDir, exportDir);
    const bundledScriptPath = path.join(exportDir, "checks/chk-primary/script.py");
    await writeFile(bundledScriptPath, exitZeroFailedScript, "utf8");
    const newHash = await sha256File(bundledScriptPath);
    const manifestPath = path.join(exportDir, "expected/manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
      checks: Array<{ id: string; scriptHash?: string }>;
    };
    manifest.checks.find((c) => c.id === "chk-primary")!.scriptHash = newHash;
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    const checkJsonPath = path.join(exportDir, "checks/chk-primary/check.json");
    const chkJson = JSON.parse(await readFile(checkJsonPath, "utf8")) as { lastRun: { scriptHash: string } };
    chkJson.lastRun.scriptHash = newHash;
    await writeFile(checkJsonPath, `${JSON.stringify(chkJson, null, 2)}\n`, "utf8");

    const replayExit0Fail = await runPythonScript(exported.runAllPath);
    assert.notEqual(replayExit0Fail.exitCode, 0);
    const replayExit0Report = JSON.parse(replayExit0Fail.stdout) as { ok: boolean; errors: string[] };
    assert.equal(replayExit0Report.ok, false);
    assert.ok(
      replayExit0Report.errors.some((e) => e.includes('"failed" is not permitted on an exit-0 check run')),
      `Expected exit-0 failed error, got: ${JSON.stringify(replayExit0Report.errors)}`,
    );
  } finally {
    await Promise.all([cleanup(), rm(exportDir, { recursive: true, force: true })]);
  }
});

test("T3: whole-save updateCheckParamsAndRerun preserves previous params, out/, result, and verdict across all failure modes and lock-time drift", async () => {
  const configurableScript = `import argparse, csv, json, sys, time
from pathlib import Path

p = argparse.ArgumentParser()
p.add_argument("--params", required=True)
p.add_argument("--out", required=True)
a = p.parse_args()
params = json.loads(Path(a.params).read_text(encoding="utf-8"))
if float(params.get("delay_s", 0.0)) > 0:
    time.sleep(float(params["delay_s"]))
if params.get("fail_nonzero"):
    sys.stderr.write("Intentional non-zero exit\\n")
    sys.exit(2)
out = Path(a.out)
out.mkdir(parents=True, exist_ok=True)
if params.get("write_bad_json"):
    (out / "result.json").write_text("{not valid json", encoding="utf-8")
    sys.exit(0)
if params.get("emit_exit0_failed"):
    (out / "result.json").write_text(json.dumps({"verdict": "failed", "summary": "bad", "metrics": {}}), encoding="utf-8")
    sys.exit(0)
val = float(params.get("min_rise_pct", 10.0))
(out / "plot.svg").write_text(f'<svg xmlns="http://www.w3.org/2000/svg"><text>{val}</text></svg>\\n', encoding="utf-8")
(out / "result.json").write_text(json.dumps({
    "verdict": "supports",
    "summary": f"Threshold {val:.1f}% passed.",
    "metrics": {"wt_rise_pct": 19.0, "threshold_pct": val},
    "table": {"keyColumn": "strain", "columns": ["strain", "delta_pct"], "rows": [{"strain": "wild-type", "delta_pct": 19.0}]},
    "figurePath": "plot.svg",
}, indent=2) + "\\n", encoding="utf-8")
`;
  const { projectDir, cleanup } = await createSampleWorkspace({
    script: configurableScript,
    params: { input_file: "growth-rates.csv", min_rise_pct: 10 },
  });
  try {
    const baseline = await runDataCheck(projectDir, "chk-primary");
    assert.equal(baseline.check.verdict, "supports");
    assert.equal(baseline.check.result?.metrics.threshold_pct, 10);

    const paramsPath = path.join(projectDir, "checks/chk-primary/params.json");
    const resultPath = path.join(projectDir, "checks/chk-primary/out/result.json");
    const svgPath = path.join(projectDir, "checks/chk-primary/out/plot.svg");
    const scriptPath = path.join(projectDir, "checks/chk-primary/script.py");
    const sourcePath = path.join(projectDir, "sources/growth-rates.csv");

    const origParams = await readFile(paramsPath, "utf8");
    const origResult = await readFile(resultPath, "utf8");
    const origSvg = await readFile(svgPath, "utf8");

    const assertPreserved = async (label: string) => {
      assert.equal(await readFile(paramsPath, "utf8"), origParams, `${label}: params.json must be preserved`);
      assert.equal(await readFile(resultPath, "utf8"), origResult, `${label}: out/result.json must be preserved`);
      assert.equal(await readFile(svgPath, "utf8"), origSvg, `${label}: out/plot.svg must be preserved`);
      const reloaded = await readProject(projectDir);
      assert.equal(reloaded.checks["chk-primary"]?.verdict, "supports", `${label}: verdict must be preserved`);
      assert.equal(
        reloaded.checks["chk-primary"]?.result?.metrics.threshold_pct,
        10,
        `${label}: check.result must be preserved`,
      );
    };

    // 1. Non-zero exit
    await assert.rejects(
      () => updateCheckParamsAndRerun(projectDir, "chk-primary", { fail_nonzero: true }),
      /Parameter rerun failed.*exited with code 2/i,
    );
    await assertPreserved("non-zero exit");

    // 2. Timeout
    await assert.rejects(
      () => updateCheckParamsAndRerun(projectDir, "chk-primary", { delay_s: 5 }, { timeoutMs: 120 }),
      CheckTimeoutError,
    );
    await assertPreserved("timeout");

    // 3. AbortSignal cancellation (mid-run abort)
    const ac = new AbortController();
    const abortTimer = setTimeout(() => ac.abort(), 60);
    try {
      await assert.rejects(
        () => updateCheckParamsAndRerun(projectDir, "chk-primary", { delay_s: 5 }, { signal: ac.signal }),
        CheckAbortedError,
      );
    } finally {
      clearTimeout(abortTimer);
    }
    await assertPreserved("AbortSignal");

    // 4a. Invalid result.json
    await assert.rejects(
      () => updateCheckParamsAndRerun(projectDir, "chk-primary", { write_bad_json: true }),
      /Parameter rerun failed.*not valid JSON/i,
    );
    await assertPreserved("invalid result.json");

    // 4b. Exit-0 verdict "failed"
    await assert.rejects(
      () => updateCheckParamsAndRerun(projectDir, "chk-primary", { emit_exit0_failed: true }),
      /Parameter rerun failed.*exit-0/i,
    );
    await assertPreserved("exit-0 verdict failed");

    const mutateAfterStaging = (targetPath: string, mutatedContent: string) => ({
      commandWrapper: (command: string, args: string[]) => {
        if (args[0] === "script.py") {
          writeFileSync(targetPath, mutatedContent, "utf8");
        }
        return { command, args };
      },
    });

    // 5a. Concurrent script.py edit detected at lock time
    const origScript = await readFile(scriptPath, "utf8");
    try {
      await assert.rejects(
        () =>
          updateCheckParamsAndRerun(
            projectDir,
            "chk-primary",
            { min_rise_pct: 12 },
            mutateAfterStaging(scriptPath, `${origScript}\n# concurrent edit\n`),
          ),
        /script\.py changed during execution/i,
      );
    } finally {
      await writeFile(scriptPath, origScript, "utf8");
    }
    await assertPreserved("concurrent script edit");

    // 5b. Concurrent declared input edit detected at lock time
    const origSource = await readFile(sourcePath, "utf8");
    try {
      await assert.rejects(
        () =>
          updateCheckParamsAndRerun(
            projectDir,
            "chk-primary",
            { min_rise_pct: 12 },
            mutateAfterStaging(sourcePath, `${origSource}P9,wild-type,treated,1.99\n`),
          ),
        /input "growth-rates\.csv" changed during execution/i,
      );
    } finally {
      await writeFile(sourcePath, origSource, "utf8");
    }
    await assertPreserved("concurrent input edit");

    // 5c. Concurrent params.json edit detected at lock time
    try {
      await assert.rejects(
        () =>
          updateCheckParamsAndRerun(
            projectDir,
            "chk-primary",
            { min_rise_pct: 12 },
            mutateAfterStaging(
              paramsPath,
              `${JSON.stringify({ input_file: "growth-rates.csv", min_rise_pct: 77 }, null, 2)}\n`,
            ),
          ),
        /params\.json changed during execution/i,
      );
    } finally {
      await writeFile(paramsPath, origParams, "utf8");
    }
    await assertPreserved("concurrent params edit");

    // 6. Simulated metadata-write failure AFTER out/ staging -> out/ and params.json roll back completely!
    await assert.rejects(
      () =>
        updateCheckParamsAndRerun(
          projectDir,
          "chk-primary",
          { min_rise_pct: 15 },
          {
            writeProjectFn: async () => {
              throw new Error("Simulated metadata write failure after out/ swap");
            },
          },
        ),
      /Simulated metadata write failure after out\/ swap/,
    );
    await assertPreserved("simulated metadata write failure");
  } finally {
    await cleanup();
  }
});

test("T3: parameter change updates threshold cutoff_param (or invalidates design) and marks dependent stress-tests stale", async () => {
  const { projectDir, cleanup } = await createSampleWorkspace();
  try {
    // Attach threshold design with custom cutoff_param: "min_rise_pct"
    const proj0 = await readProject(projectDir);
    proj0.checks["chk-primary"]!.design = {
      input_csv: "growth-rates.csv",
      value_column: "growth_rate",
      comparison: {
        kind: "threshold",
        threshold_column: "growth_rate",
        cutoff: 10,
        cutoff_param: "min_rise_pct",
      },
    };
    await writeProject(projectDir, proj0);

    const baseline = await runDataCheck(projectDir, "chk-primary");
    const baselineRunHash = computeTargetCheckRunHash(baseline.check);
    assert.ok(baselineRunHash);

    // Add two dependent stress-tests:
    // 1. Targeted stress-test linked via targetCheckId + targetCheckRunHash
    // 2. Co-linked cutoff-sweep check (without targetCheckId)
    const proj1 = await readProject(projectDir);
    const makeDepBreakIt = (id: string, extra: Partial<Check>): Check => ({
      ...baseline.check,
      id,
      role: "break-it",
      verdict: "supports",
      summary: `Stress test ${id} passed.`,
      design: undefined,
      scriptPath: `checks/${id}/script.py`,
      paramsPath: `checks/${id}/params.json`,
      outDir: `checks/${id}/out`,
      ...extra,
    });
    const depTargeted = makeDepBreakIt("chk-dep-targeted", {
      targetCheckId: "chk-primary",
      targetCheckRunHash: baselineRunHash,
    });
    const depCutoffSweep = makeDepBreakIt("chk-dep-cutoff", {
      result: {
        verdict: "supports",
        summary: "Cutoff sweep passed.",
        metrics: { stable: true },
        details: { break_it_kind: "cutoff-sweep" },
      },
    });
    await writeCheckFiles(projectDir, depTargeted, { script: GROWTH_CHECK_SCRIPT, params: { input_file: "growth-rates.csv", min_rise_pct: 10 } });
    await writeCheckFiles(projectDir, depCutoffSweep, { script: GROWTH_CHECK_SCRIPT, params: { input_file: "growth-rates.csv", min_rise_pct: 10 } });
    const proj2 = await readProject(projectDir);
    proj2.checks["chk-dep-targeted"] = depTargeted;
    proj2.checks["chk-dep-cutoff"] = depCutoffSweep;
    proj2.claims[0]!.evidence.push(
      { checkId: "chk-dep-targeted", role: "break-it" },
      { checkId: "chk-dep-cutoff", role: "break-it" },
    );
    await writeProject(projectDir, proj2);

    // 1. Modifying the mapped cutoff_param updates design.comparison.cutoff AND marks both dependent stress-tests stale!
    const rerun1 = await updateCheckParamsAndRerun(projectDir, "chk-primary", { min_rise_pct: 25 });
    assert.equal(rerun1.check.design?.comparison.kind, "threshold");
    if (rerun1.check.design?.comparison.kind === "threshold") {
      assert.equal(rerun1.check.design.comparison.cutoff, 25);
    }
    assert.equal(rerun1.after.project.checks["chk-dep-targeted"]?.verdict, "stale");
    assert.equal(rerun1.after.checkFreshness["chk-dep-targeted"]?.isStale, true);
    assert.equal(rerun1.after.project.checks["chk-dep-cutoff"]?.verdict, "stale");
    assert.equal(rerun1.after.checkFreshness["chk-dep-cutoff"]?.isStale, true);

    // 2. Modifying an unmapped parameter invalidates check.design completely.
    const rerun2 = await updateCheckParamsAndRerun(projectDir, "chk-primary", { extra_filter: "strict" });
    assert.equal(rerun2.check.design, undefined);

    // 3. Threshold design without cutoff_param defaults to "cutoff".
    const proj3 = await readProject(projectDir);
    proj3.checks["chk-primary"]!.design = {
      input_csv: "growth-rates.csv",
      value_column: "growth_rate",
      comparison: { kind: "threshold", threshold_column: "growth_rate", cutoff: 1.0 },
    };
    await writeProject(projectDir, proj3);
    const rerun3 = await updateCheckParamsAndRerun(projectDir, "chk-primary", { cutoff: 2.5 });
    assert.equal(rerun3.check.design?.comparison.kind, "threshold");
    if (rerun3.check.design?.comparison.kind === "threshold") {
      assert.equal(rerun3.check.design.comparison.cutoff, 2.5);
    }
  } finally {
    await cleanup();
  }
});

test("T3: export embeds original figures in DRAFT.html, honors dynamic superseding, scans all live-value & lineage surfaces, and handles mixed-question Answers", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-t3-export-"));
  const projectDir = path.join(root, "proj");
  const exportDir = path.join(root, "export");
  const exportDir2 = path.join(root, "export2");
  const exportBlockedDir = path.join(root, "export-blocked");
  const now = "2026-12-28T12:00:00.000Z";
  try {
    await mkdir(path.join(projectDir, "sources"), { recursive: true });
    const csvPath = path.join(projectDir, "sources/data.csv");
    await writeFile(csvPath, "id,val\n1,10\n2,20\n", "utf8");
    const csvHash = await sha256File(csvPath);

    // Tiny valid 1x1 PNG + SVG with a script tag to verify safe base64 img embedding (no raw <script> in HTML).
    const TINY_PNG_B64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const makeValScript = (val: number, figKind?: "svg" | "png") => `import argparse, base64, json
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument("--params", required=True)
p.add_argument("--out", required=True)
a = p.parse_args()
out = Path(a.out); out.mkdir(parents=True, exist_ok=True)
payload = {"verdict": "supports", "summary": "Computed ${val}.", "metrics": {"v": ${val}}}
${
  figKind === "svg"
    ? `(out / "fig.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><rect width="10" height="10"/></svg>\\n', encoding="utf-8")\npayload["figurePath"] = "fig.svg"`
    : figKind === "png"
      ? `(out / "fig.png").write_bytes(base64.b64decode("${TINY_PNG_B64}"))\npayload["figurePath"] = "fig.png"`
      : ""
}
(out / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")
`;
    const failingScript = `import argparse, sys
p = argparse.ArgumentParser()
p.add_argument("--params", required=True)
p.add_argument("--out", required=True)
p.parse_args()
sys.exit(1)
`;

    const makeCheck = (id: string, role: Check["role"], extra?: Partial<Check>): Check => ({
      id,
      kind: "data",
      title: `Check ${id}`,
      role,
      verdict: "inconclusive",
      summary: "Not run",
      dataUnit: { unitIds: [], inputHashes: [csvHash], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      declaredInputs: ["data.csv"],
      scriptPath: `checks/${id}/script.py`,
      paramsPath: `checks/${id}/params.json`,
      outDir: `checks/${id}/out`,
      authoredBy: { actor: "scientist" },
      createdAt: now,
      ...extra,
    });

    const checks: Record<string, Check> = {
      "chk-old-failed": makeCheck("chk-old-failed", "primary"),
      "chk-new-primary": makeCheck("chk-new-primary", "primary", {
        supersedesCheckId: "chk-old-failed",
        supersedesMeta: { claimId: "clm-live", role: "primary" },
      }),
      "chk-png-fig": makeCheck("chk-png-fig", "context"),
      "chk-overview-ref": makeCheck("chk-overview-ref", "context"),
      "chk-answer-ref": makeCheck("chk-answer-ref", "context"),
      "chk-needs-ref": makeCheck("chk-needs-ref", "context"),
      "chk-pending-ref": makeCheck("chk-pending-ref", "context"),
      "chk-refined-parent": makeCheck("chk-refined-parent", "primary"),
    };

    await createProjectFolder(projectDir, {
      id: "proj-t3-export",
      title: "T3 Export Precision",
      question: "Does Q1 hold?",
      answerSummary: "Stale answer mentioning dismissed evidence and {{chk-answer-ref:v}}.",
      questions: [
        {
          id: "q-1",
          text: "Does Q1 hold?",
          answerSummary: "Stale answer mentioning dismissed evidence and {{chk-answer-ref:v}}.",
          answerStaleReason: "dismissed",
          createdAt: now,
          updatedAt: now,
        },
      ],
      overviewSummary: "Overview metric is {{chk-overview-ref:v}}.",
      claims: [
        {
          id: "clm-live",
          text: "Primary value is {{chk-new-primary:v}}.",
          questionIds: ["q-1"],
          needsData: "Need follow-up above {{chk-needs-ref:v}}.",
          refinedFrom: "clm-retired-parent",
          refinedFromCheckIds: ["chk-refined-parent"],
          evidence: [
            { checkId: "chk-old-failed", role: "primary" },
            { checkId: "chk-new-primary", role: "primary" },
            { checkId: "chk-png-fig", role: "context" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "clm-retired-parent",
          text: "Dismissed parent finding.",
          questionIds: ["q-1"],
          evidence: [{ checkId: "chk-refined-parent", role: "primary" }],
          retiredAt: now,
          retiredKind: "dismissed",
          retiredReason: "Superseded by narrower finding.",
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      checks,
      trackedChanges: [
        {
          id: "chg-pending-1",
          kind: "reword-claim",
          claimId: "clm-live",
          proposedText: "Pending reword referencing {{chk-pending-ref:v}}.",
          reason: "Clarify with context metric.",
          status: "pending",
          authoredBy: { actor: "agent" },
          createdAt: now,
        },
      ],
      createdAt: now,
      updatedAt: now,
    });

    await writeCheckFiles(projectDir, checks["chk-old-failed"]!, { script: failingScript, params: {} });
    await writeCheckFiles(projectDir, checks["chk-new-primary"]!, { script: makeValScript(42, "svg"), params: {} });
    await writeCheckFiles(projectDir, checks["chk-png-fig"]!, { script: makeValScript(7, "png"), params: {} });
    await writeCheckFiles(projectDir, checks["chk-overview-ref"]!, { script: makeValScript(11), params: {} });
    await writeCheckFiles(projectDir, checks["chk-answer-ref"]!, { script: makeValScript(22), params: {} });
    await writeCheckFiles(projectDir, checks["chk-needs-ref"]!, { script: makeValScript(33), params: {} });
    await writeCheckFiles(projectDir, checks["chk-pending-ref"]!, { script: makeValScript(44), params: {} });
    await writeCheckFiles(projectDir, checks["chk-refined-parent"]!, { script: makeValScript(55), params: {} });

    for (const cid of Object.keys(checks)) {
      await runDataCheck(projectDir, cid);
    }

    // 1. Export succeeds despite failed chk-old-failed (dynamically superseded by chk-new-primary),
    // embeds SVG & PNG figures safely in DRAFT.html labeled "Original exported figure",
    // keeps all orphan-scanned checks (overviewSummary, needsData, pending trackedChanges, refinedFromCheckIds),
    // and OMITS stale mixed-question Answer (with warning)!
    const exported1 = await exportReproducibleBundle(projectDir, exportDir);
    assert.ok(exported1.exportedChecks.includes("chk-new-primary"));
    assert.ok(exported1.exportedChecks.includes("chk-png-fig"));
    assert.ok(exported1.exportedChecks.includes("chk-overview-ref"));
    assert.ok(exported1.exportedChecks.includes("chk-needs-ref"));
    assert.ok(exported1.exportedChecks.includes("chk-pending-ref"));
    // MF #13: Historical ancestor checks from refinedFromCheckIds live in project.json ancestryChecks,
    // NOT in exportedChecks (so retired parent checks are never re-run in run_all.py).
    assert.equal(exported1.exportedChecks.includes("chk-refined-parent"), false);
    const exportedProj1 = await readProject(exportDir);
    assert.ok(exportedProj1.ancestryChecks?.["chk-refined-parent"] !== undefined);
    assert.equal(exported1.exportedChecks.includes("chk-old-failed"), false);
    assert.ok(exported1.skippedChecks.some((s) => s.checkId === "chk-old-failed"));
    assert.ok(exported1.warnings.some((w) => /Omitted out-of-date Answer for question "q-1"/.test(w)));

    // Superseded failed check stripped from exported claim evidence & replacement check metadata so
    // exported manifest never falsely flags T=true / "stale"!
    const manifest1 = JSON.parse(await readFile(path.join(exportDir, "expected", "manifest.json"), "utf8")) as {
      claims: Array<{ id: string; primaryStatus: string; predicates: { T: boolean; R: boolean } }>;
    };
    const manifestLiveClaim1 = manifest1.claims.find((c) => c.id === "clm-live");
    assert.notEqual(manifestLiveClaim1?.primaryStatus, "stale");
    assert.equal(manifestLiveClaim1?.predicates.T, false);
    const exportedClaimsDoc1 = JSON.parse(await readFile(path.join(exportDir, "claims.json"), "utf8")) as {
      claims: Array<{ id: string; evidence: Array<{ checkId: string }> }>;
    };
    const exportedLiveClaim1 = exportedClaimsDoc1.claims.find((c) => c.id === "clm-live");
    assert.equal(
      exportedLiveClaim1?.evidence.some((e) => e.checkId === "chk-old-failed"),
      false,
      "Skipped superseded check link must be stripped from exported claims.json",
    );
    const exportedReplacementCheck1 = JSON.parse(
      await readFile(path.join(exportDir, "checks", "chk-new-primary", "check.json"), "utf8"),
    ) as { supersedesCheckId?: string; supersedesMeta?: unknown };
    assert.equal(exportedReplacementCheck1.supersedesCheckId, undefined);
    assert.equal(exportedReplacementCheck1.supersedesMeta, undefined);

    const html1 = await readFile(path.join(exportDir, "DRAFT.html"), "utf8");
    assert.ok(html1.includes("data:image/svg+xml;base64,"), "DRAFT.html must embed SVG as base64 data URI");
    assert.ok(html1.includes("data:image/png;base64,"), "DRAFT.html must embed PNG as base64 data URI");
    assert.ok(html1.includes("Original exported figure"), "DRAFT.html must label figures as Original exported figure");
    assert.equal(html1.includes("<script>alert(1)</script>"), false, "Raw SVG script tag must never appear unencoded in DRAFT.html");
    assert.equal(html1.includes("Stale answer mentioning dismissed evidence"), false, "Stale mixed-question Answer must not be exported as current");

    const replay1 = await runPythonScript(exported1.runAllPath);
    assert.equal(replay1.exitCode, 0, `run_all.py failed:\nstdout=${replay1.stdout}\nstderr=${replay1.stderr}`);

    // 2. Refresh Q1's mixed-question Answer with matching v2 answerBasis AND confirm edited wording
    //    on clm-live (which still links superseded chk-old-failed) -> exported bundle keeps BOTH
    //    current Answer (without stale note) AND confirmed wording (T=false, NOT "stale")!
    const projRefresh = await readProject(projectDir);
    const liveClaimToConfirm = projRefresh.claims.find((c) => c.id === "clm-live")!;
    liveClaimToConfirm.textEditedAfterEvidenceAt = now;
    liveClaimToConfirm.wordingConfirmedBasis = computeClaimWordingBasis(liveClaimToConfirm, projRefresh.checks);
    const evalNow = evaluateProject(projRefresh, await readOnDiskCheckHashes(projectDir, projRefresh));
    assert.equal(evalNow.claims.find((c) => c.claim.id === "clm-live")?.predicates.T, false);
    const freshBasis = computeQuestionAnswerBasisBrowser(evalNow, "q-1");
    projRefresh.questions = [
      {
        id: "q-1",
        text: "Does Q1 hold?",
        answerSummary: "Refreshed current answer citing {{chk-answer-ref:v}}.",
        answerBasis: freshBasis,
        createdAt: now,
        updatedAt: now,
      },
    ];
    projRefresh.answerSummary = "Refreshed current answer citing {{chk-answer-ref:v}}.";
    await writeProject(projectDir, projRefresh);

    const exported2 = await exportReproducibleBundle(projectDir, exportDir2);
    assert.ok(exported2.exportedChecks.includes("chk-answer-ref"));
    const manifest2 = JSON.parse(await readFile(path.join(exportDir2, "expected", "manifest.json"), "utf8")) as {
      claims: Array<{ id: string; primaryStatus: string; predicates: { T: boolean } }>;
    };
    const manifestLiveClaim2 = manifest2.claims.find((c) => c.id === "clm-live");
    assert.notEqual(manifestLiveClaim2?.primaryStatus, "stale");
    assert.equal(manifestLiveClaim2?.predicates.T, false);
    const html2 = await readFile(path.join(exportDir2, "DRAFT.html"), "utf8");
    assert.ok(html2.includes("Refreshed current answer citing 22."));
    assert.equal(
      html2.includes("Answer may be out of date"),
      false,
      "Refreshed Answer must stay non-stale across export when superseded check is stripped",
    );

    // 3. Blocking rule: failed check referenced by an exported live value blocks export loudly!
    const projBadRef = await readProject(projectDir);
    projBadRef.overviewSummary = "Broken live value {{chk-old-failed:v}}.";
    await writeProject(projectDir, projBadRef);
    await assert.rejects(
      () => exportReproducibleBundle(projectDir, exportBlockedDir),
      /data check "chk-old-failed" is in failed state/,
    );

    // 4. Blocking rule: unresolved failed control check on an active claim blocks export loudly!
    const projBadCtrl = await readProject(projectDir);
    projBadCtrl.overviewSummary = "Clean overview.";
    const failedCtrl = makeCheck("chk-failed-ctrl", "control");
    await writeCheckFiles(projectDir, failedCtrl, { script: failingScript, params: {} });
    await runDataCheck(projectDir, "chk-failed-ctrl");
    const projWithFailedCtrl = await readProject(projectDir);
    projWithFailedCtrl.overviewSummary = "Clean overview.";
    projWithFailedCtrl.claims[0]!.evidence.push({ checkId: "chk-failed-ctrl", role: "control" });
    await writeProject(projectDir, projWithFailedCtrl);
    await assert.rejects(
      () => exportReproducibleBundle(projectDir, exportBlockedDir),
      /data check "chk-failed-ctrl" is in failed state/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Bug-hunt regression: exported manifest.claims[0].primaryStatus stays 'observed' (not 'stale') with R=true when superseded failed primary and break-it checks are skipped", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-sup-export-"));
  const projectDir = path.join(root, "proj");
  const exportDir = path.join(root, "export");
  const now = "2026-12-28T14:00:00.000Z";
  try {
    await mkdir(path.join(projectDir, "sources"), { recursive: true });
    const csvPath = path.join(projectDir, "sources/data.csv");
    await writeFile(csvPath, "id,val\n1,10\n2,20\n", "utf8");
    const csvHash = await sha256File(csvPath);

    const passScript = `import argparse, json
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument("--params", required=True)
p.add_argument("--out", required=True)
a = p.parse_args()
out = Path(a.out); out.mkdir(parents=True, exist_ok=True)
(out / "result.json").write_text(json.dumps({"verdict": "supports", "summary": "OK", "metrics": {"v": 42}}, indent=2) + "\\n", encoding="utf-8")
`;
    const failScript = `import argparse, sys
p = argparse.ArgumentParser()
p.add_argument("--params", required=True)
p.add_argument("--out", required=True)
p.parse_args()
sys.exit(1)
`;

    const mk = (id: string, role: Check["role"], extra?: Partial<Check>): Check => ({
      id,
      kind: "data",
      title: `Check ${id}`,
      role,
      verdict: "inconclusive",
      summary: "Not run",
      dataUnit: { unitIds: ["1", "2"], inputHashes: [csvHash], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      declaredInputs: ["data.csv"],
      scriptPath: `checks/${id}/script.py`,
      paramsPath: `checks/${id}/params.json`,
      outDir: `checks/${id}/out`,
      authoredBy: { actor: "scientist" },
      createdAt: now,
      ...extra,
    });

    const checks: Record<string, Check> = {
      "chk-pri-old": mk("chk-pri-old", "primary"),
      "chk-pri-new": mk("chk-pri-new", "primary", {
        supersedesCheckId: "chk-pri-old",
        supersedesMeta: { claimId: "clm-obs", role: "primary", kind: "data" },
      }),
      "chk-bi-old": mk("chk-bi-old", "break-it", { targetCheckId: "chk-pri-new" }),
      "chk-bi-new": mk("chk-bi-new", "break-it", {
        targetCheckId: "chk-pri-new",
        supersedesCheckId: "chk-bi-old",
        supersedesMeta: { claimId: "clm-obs", role: "break-it", kind: "data" },
      }),
    };

    await createProjectFolder(projectDir, {
      id: "proj-sup-obs",
      title: "Superseded Export Observed",
      question: "Does the finding stay observed on export?",
      claims: [
        {
          id: "clm-obs",
          text: "Observed value is {{chk-pri-new:v}}.",
          questionIds: ["q-1"],
          textEditedAfterEvidenceAt: now,
          evidence: [
            { checkId: "chk-pri-old", role: "primary" },
            { checkId: "chk-pri-new", role: "primary" },
            { checkId: "chk-bi-old", role: "break-it" },
            { checkId: "chk-bi-new", role: "break-it" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      checks,
      createdAt: now,
      updatedAt: now,
    });

    await writeCheckFiles(projectDir, checks["chk-pri-old"]!, { script: failScript, params: {} });
    await writeCheckFiles(projectDir, checks["chk-pri-new"]!, { script: passScript, params: {} });
    await writeCheckFiles(projectDir, checks["chk-bi-old"]!, { script: failScript, params: {} });
    await writeCheckFiles(projectDir, checks["chk-bi-new"]!, { script: passScript, params: {} });

    for (const cid of Object.keys(checks)) {
      await runDataCheck(projectDir, cid);
    }

    const proj = await readProject(projectDir);
    proj.claims[0]!.wordingConfirmedBasis = computeClaimWordingBasis(proj.claims[0]!, proj.checks);
    const evalBefore = evaluateProject(proj, await readOnDiskCheckHashes(projectDir, proj));
    assert.equal(evalBefore.claims[0]?.primaryStatus, "observed");
    assert.equal(evalBefore.claims[0]?.predicates.T, false);
    assert.equal(evalBefore.claims[0]?.predicates.R, true);
    const answerBasis = computeQuestionAnswerBasisBrowser(evalBefore, "q-1");
    proj.questions = [
      {
        id: "q-1",
        text: "Does the finding stay observed on export?",
        answerSummary: "Yes, value is {{chk-pri-new:v}}.",
        answerBasis,
        createdAt: now,
        updatedAt: now,
      },
    ];
    proj.answerSummary = "Yes, value is {{chk-pri-new:v}}.";
    await writeProject(projectDir, proj);

    const exported = await exportReproducibleBundle(projectDir, exportDir);
    assert.deepEqual(exported.exportedChecks, ["chk-bi-new", "chk-pri-new"]);

    const manifest = JSON.parse(await readFile(path.join(exportDir, "expected", "manifest.json"), "utf8")) as {
      claims: Array<{ id: string; primaryStatus: string; predicates: { T: boolean; R: boolean; S: boolean } }>;
    };
    assert.equal(manifest.claims[0]?.id, "clm-obs");
    assert.equal(manifest.claims[0]?.primaryStatus, "observed");
    assert.equal(manifest.claims[0]?.predicates.S, true);
    assert.equal(manifest.claims[0]?.predicates.T, false);
    assert.equal(manifest.claims[0]?.predicates.R, true);

    const html = await readFile(path.join(exportDir, "DRAFT.html"), "utf8");
    assert.ok(html.includes("Yes, value is 42."));
    assert.equal(html.includes("Answer may be out of date"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("T3: run_all.py enforces expected figures, --timeout, --env-python env vars, per-check lockfile checks, not_bundled counts, predicts vs fragile, and replay notices", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-t3-replay-"));
  const projectDir = path.join(root, "proj");
  const exportDir = path.join(root, "export");
  const fakeEnvDir = path.join(root, "fake-env");
  const now = "2026-12-28T13:00:00.000Z";
  try {
    await mkdir(path.join(projectDir, "sources", "fetched"), { recursive: true });
    const csvPath = path.join(projectDir, "sources/input.csv");
    await writeFile(csvPath, "id,v\n1,10\n2,20\n", "utf8");
    const csvHash = await sha256File(csvPath);
    const pdfPath = path.join(projectDir, "sources/fetched/pub.pdf");
    const pdfBytes = Buffer.from("%PDF-1.4\nPublisher paper\n", "utf8");
    await writeFile(pdfPath, pdfBytes);
    const pdfHash = await sha256File(pdfPath);

    // Create custom check_python wrapper with a fake site-packages .dist-info matching biopython==1.85!
    const fakeSitePkgs = path.join(fakeEnvDir, "site-packages");
    const fakeDistInfo = path.join(fakeSitePkgs, "biopython-1.85.dist-info");
    await mkdir(fakeDistInfo, { recursive: true });
    await writeFile(path.join(fakeDistInfo, "METADATA"), "Metadata-Version: 2.1\nName: biopython\nVersion: 1.85\n", "utf8");
    const { stdout: realPyRaw } = await execFileAsync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" });
    const realPy = realPyRaw.trim();
    const wrapperPy = path.join(fakeEnvDir, "custom-python.py");
    await writeFile(
      wrapperPy,
      [
        `#!${realPy}`,
        "import os, sys",
        `existing = os.environ.get("PYTHONPATH", "")`,
        `os.environ["PYTHONPATH"] = ${JSON.stringify(fakeSitePkgs)} + (os.pathsep + existing if existing else "")`,
        `os.execv(${JSON.stringify(realPy)}, [${JSON.stringify(realPy)}, *sys.argv[1:]])`,
        "",
      ].join("\n"),
      "utf8",
    );
    await chmod(wrapperPy, 0o755);

    const customLockPath = path.join(fakeEnvDir, RESOLVED_REQUIREMENTS_LOCK_FILE);
    await writeFile(customLockPath, "biopython==1.85\n", "utf8");

    // Check 1: fragile verdict + interval contradicting predicts [0.5, +Inf) + expected figure.
    const fragilePredScript = `import argparse, json, time
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument("--params", required=True)
p.add_argument("--out", required=True)
a = p.parse_args()
params = json.loads(Path(a.params).read_text(encoding="utf-8"))
if float(params.get("delay_s", 0.0)) > 0:
    time.sleep(float(params["delay_s"]))
out = Path(a.out); out.mkdir(parents=True, exist_ok=True)
(out / "chart.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>\\n', encoding="utf-8")
(out / "result.json").write_text(json.dumps({
    "verdict": "fragile",
    "summary": "Fragile estimate contradicting prediction.",
    "metrics": {"effect": 0.475},
    "intervals": {"effect": {"low": 0.46, "high": 0.49}},
    "figurePath": "chart.svg",
}, indent=2) + "\\n", encoding="utf-8")
`;

    // Check 2: custom env check that echoes whether preserved env vars arrived when --env-python is used.
    const envCheckScript = `import argparse, json, os
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument("--params", required=True)
p.add_argument("--out", required=True)
a = p.parse_args()
out = Path(a.out); out.mkdir(parents=True, exist_ok=True)
if os.environ.get("T3_REQUIRE_PRESERVED_ENV") == "1":
    for key in ("VIRTUAL_ENV", "CONDA_PREFIX", "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH", "SSL_CERT_FILE", "CUDA_VISIBLE_DEVICES"):
        if not os.environ.get(key):
            raise SystemExit(f"Missing preserved env var: {key}")
(out / "result.json").write_text(json.dumps({
    "verdict": "supports",
    "summary": "Custom env check ok.",
    "metrics": {"ok_flag": True},
}, indent=2) + "\\n", encoding="utf-8")
`;

    const chkFragile: Check = {
      id: "chk-fragile-pred",
      kind: "data",
      title: "Fragile prediction check",
      role: "primary",
      verdict: "inconclusive",
      summary: "Not run",
      dataUnit: { unitIds: [], inputHashes: [csvHash], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      declaredInputs: ["input.csv"],
      scriptPath: "checks/chk-fragile-pred/script.py",
      paramsPath: "checks/chk-fragile-pred/params.json",
      outDir: "checks/chk-fragile-pred/out",
      environment: { verifyTolerance: 0.05 },
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };
    const chkCustom: Check = {
      id: "chk-custom-env",
      kind: "data",
      title: "Custom env check",
      role: "context",
      verdict: "inconclusive",
      summary: "Not run",
      dataUnit: { unitIds: [], inputHashes: [csvHash], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      declaredInputs: ["input.csv"],
      scriptPath: "checks/chk-custom-env/script.py",
      paramsPath: "checks/chk-custom-env/params.json",
      outDir: "checks/chk-custom-env/out",
      environment: { pipPackages: ["biopython==1.85"] },
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };
    const chkRefPdf: Check = {
      id: "chk-ref-pdf",
      kind: "passage",
      title: "Publisher paper quote",
      role: "context",
      verdict: "supports",
      summary: "Paper reports prior value.",
      dataUnit: { unitIds: [], inputHashes: [pdfHash], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      declaredInputs: ["fetched/pub.pdf"],
      passage: { sourceFile: "fetched/pub.pdf", sourceHash: pdfHash, page: 1, quote: "Publisher paper" },
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };

    await createProjectFolder(projectDir, {
      id: "proj-t3-replay",
      title: "T3 Replay Tests",
      question: "Do all run_all.py invariants hold?",
      claims: [
        {
          id: "clm-pred",
          text: "Effect is {{chk-fragile-pred:effect:.1f}}.",
          evidence: [
            { checkId: "chk-fragile-pred", role: "primary", predicts: { metric: "effect", low: 0.5, high: null } },
            { checkId: "chk-custom-env", role: "context" },
            { checkId: "chk-ref-pdf", role: "context" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      checks: {
        "chk-fragile-pred": chkFragile,
        "chk-custom-env": chkCustom,
        "chk-ref-pdf": chkRefPdf,
      },
      fetchedSources: [
        {
          relPath: "fetched/pub.pdf",
          title: "Publisher Paper",
          requestedUrl: "https://publisher.example/pub.pdf",
          finalUrl: "https://publisher.example/pub.pdf",
          host: "publisher.example",
          retrievedAt: now,
          sha256: pdfHash,
          sizeBytes: pdfBytes.byteLength,
          kind: "paper",
          reason: "Reference paper",
        },
      ],
      createdAt: now,
      updatedAt: now,
    });
    await writeCheckFiles(projectDir, chkFragile, { script: fragilePredScript, params: { delay_s: 0 } });
    await writeCheckFiles(projectDir, chkCustom, { script: envCheckScript, params: {} });

    await runDataCheck(projectDir, "chk-fragile-pred");
    await runDataCheck(projectDir, "chk-custom-env", { resolvedLockPath: customLockPath });

    const exported = await exportReproducibleBundle(projectDir, exportDir);

    // 1. Clean replay with --env-python preserves env vars, checks actual check_python per check,
    // excludes not_bundled PDFs from verified counts, grades predicts despite raw fragile verdict,
    // and emits sandbox + quote notices!
    const { stdout: cleanOut, stderr: cleanErr } = await execFileAsync(
      "python3",
      [exported.runAllPath, "--env-python", `chk-custom-env=${wrapperPy}`],
      {
        cwd: exportDir,
        encoding: "utf8",
        env: {
          ...process.env,
          VIRTUAL_ENV: "/tmp/fake-venv",
          CONDA_PREFIX: "/tmp/fake-conda",
          LD_LIBRARY_PATH: "/tmp/fake-ld",
          DYLD_LIBRARY_PATH: "/tmp/fake-dyld",
          SSL_CERT_FILE: "/tmp/fake-cert.pem",
          CUDA_VISIBLE_DEVICES: "0",
        },
      },
    );
    const cleanReport = JSON.parse(cleanOut) as {
      ok: boolean;
      timeoutSeconds: number;
      verifiedCheckCount: number;
      notBundledCheckCount: number;
      verifiedSourceCount: number;
      notBundledSourceCount: number;
      predictionGradedVerdicts: Array<{ checkId: string; rawVerdict: string; effectiveVerdict: string }>;
      environmentChecks: Record<string, { python: string; checkedLockFiles: string[]; mismatches: Array<{ package: string; lockFile: string }> }>;
      warnings: string[];
      notices: string[];
    };
    assert.equal(cleanReport.ok, true);
    assert.equal(cleanReport.timeoutSeconds, 300);
    // 2 data checks verified; 1 not_bundled passage PDF excluded from verified counts!
    assert.equal(cleanReport.verifiedCheckCount, 2);
    assert.equal(cleanReport.notBundledCheckCount, 1);
    assert.equal(cleanReport.verifiedSourceCount, 1);
    assert.equal(cleanReport.notBundledSourceCount, 1);
    assert.ok(cleanReport.warnings.some((w) => w.includes("not_bundled") && w.includes("excluded from verified counts")));
    assert.ok(cleanReport.notices.some((n) => /outside the Deep Dive desktop sandbox/i.test(n)));
    assert.ok(cleanReport.notices.some((n) => /does not re-verify PDF passage quotes/i.test(n)));
    assert.match(cleanErr, /outside the Deep Dive desktop sandbox/i);
    assert.match(cleanErr, /does not re-verify PDF passage quotes/i);

    // predicts contradiction NEVER erased by raw fragile verdict!
    assert.deepEqual(cleanReport.predictionGradedVerdicts, [
      {
        claimId: "clm-pred",
        checkId: "chk-fragile-pred",
        metric: "effect",
        rawVerdict: "fragile",
        effectiveVerdict: "contradicts",
      },
    ]);

    // Actual check_python per check checked against both resolved-requirements.lock.txt and requirements.lock.txt:
    // wrapperPy provides biopython==1.85 so chk-custom-env has ZERO biopython mismatch against its resolved lock!
    const customEnvReport = cleanReport.environmentChecks["chk-custom-env"];
    assert.ok(customEnvReport);
    assert.equal(customEnvReport.python, wrapperPy);
    assert.ok(customEnvReport.checkedLockFiles.includes("checks/chk-custom-env/resolved-requirements.lock.txt"));
    assert.ok(customEnvReport.checkedLockFiles.includes("requirements.lock.txt"));
    assert.equal(
      customEnvReport.mismatches.some((m) => m.package === "biopython"),
      false,
      "Custom interpreter with biopython==1.85 must satisfy checks/chk-custom-env/resolved-requirements.lock.txt",
    );

    // Verify preserved env vars actually reach the child script when --env-python is used!
    const customScriptPath = path.join(exportDir, "checks/chk-custom-env/script.py");
    const origCustomScript = await readFile(customScriptPath, "utf8");
    const strictEnvScript = origCustomScript.replace(
      'if os.environ.get("T3_REQUIRE_PRESERVED_ENV") == "1":',
      "if True:",
    );
    await writeFile(customScriptPath, strictEnvScript, "utf8");
    const strictHash = await sha256File(customScriptPath);
    const manifestPath = path.join(exportDir, "expected/manifest.json");
    const origManifestText = await readFile(manifestPath, "utf8");
    const strictManifest = JSON.parse(origManifestText) as { checks: Array<{ id: string; scriptHash?: string }> };
    strictManifest.checks.find((c) => c.id === "chk-custom-env")!.scriptHash = strictHash;
    await writeFile(manifestPath, `${JSON.stringify(strictManifest, null, 2)}\n`, "utf8");
    const customChkPath = path.join(exportDir, "checks/chk-custom-env/check.json");
    const origCustomChk = await readFile(customChkPath, "utf8");
    const strictCustomChk = JSON.parse(origCustomChk) as { lastRun: { scriptHash: string } };
    strictCustomChk.lastRun.scriptHash = strictHash;
    await writeFile(customChkPath, `${JSON.stringify(strictCustomChk, null, 2)}\n`, "utf8");

    const envPreservedRun = await execFileAsync(
      "python3",
      [exported.runAllPath, "--env-python", `chk-custom-env=${wrapperPy}`],
      {
        cwd: exportDir,
        encoding: "utf8",
        env: {
          ...process.env,
          VIRTUAL_ENV: "/tmp/fake-venv",
          CONDA_PREFIX: "/tmp/fake-conda",
          LD_LIBRARY_PATH: "/tmp/fake-ld",
          DYLD_LIBRARY_PATH: "/tmp/fake-dyld",
          SSL_CERT_FILE: "/tmp/fake-cert.pem",
          CUDA_VISIBLE_DEVICES: "0",
        },
      },
    );
    assert.equal(JSON.parse(envPreservedRun.stdout).ok, true);

    // Restore custom check & manifest.
    await writeFile(customScriptPath, origCustomScript, "utf8");
    await writeFile(customChkPath, origCustomChk, "utf8");
    await writeFile(manifestPath, origManifestText, "utf8");

    // 2. Modified script omitting figurePath from result.json MUST FAIL even if expected/result.json dropped figurePath,
    // because expected/manifest.json still declares expectedFigurePath!
    const fragileScriptPath = path.join(exportDir, "checks/chk-fragile-pred/script.py");
    const origFragileScript = await readFile(fragileScriptPath, "utf8");
    const noFigScript = origFragileScript
      .replace('(out / "chart.svg").write_text', '# omitted figure\n# (out / "chart.svg").write_text')
      .replace('"figurePath": "chart.svg",', "");
    await writeFile(fragileScriptPath, noFigScript, "utf8");
    const noFigHash = await sha256File(fragileScriptPath);
    const noFigManifest = JSON.parse(origManifestText) as { checks: Array<{ id: string; scriptHash?: string; expectedFigurePath?: string }> };
    const fragEntry = noFigManifest.checks.find((c) => c.id === "chk-fragile-pred")!;
    assert.equal(fragEntry.expectedFigurePath, "chart.svg");
    fragEntry.scriptHash = noFigHash;
    await writeFile(manifestPath, `${JSON.stringify(noFigManifest, null, 2)}\n`, "utf8");
    const fragileChkPath = path.join(exportDir, "checks/chk-fragile-pred/check.json");
    const origFragileChk = await readFile(fragileChkPath, "utf8");
    const noFigChk = JSON.parse(origFragileChk) as { lastRun: { scriptHash: string } };
    noFigChk.lastRun.scriptHash = noFigHash;
    await writeFile(fragileChkPath, `${JSON.stringify(noFigChk, null, 2)}\n`, "utf8");
    const fragileExpectedPath = path.join(exportDir, "expected/chk-fragile-pred/result.json");
    const origFragileExpected = await readFile(fragileExpectedPath, "utf8");
    const expectedNoFig = JSON.parse(origFragileExpected) as Record<string, unknown>;
    delete expectedNoFig.figurePath;
    await writeFile(fragileExpectedPath, `${JSON.stringify(expectedNoFig, null, 2)}\n`, "utf8");

    const missingFigRun = await runPythonScript(exported.runAllPath);
    assert.notEqual(missingFigRun.exitCode, 0);
    assert.match(missingFigRun.stdout, /expected figurePath 'chart\.svg' missing/i);

    // Restore fragile script, check.json, manifest, expected result.
    await writeFile(fragileScriptPath, origFragileScript, "utf8");
    await writeFile(fragileChkPath, origFragileChk, "utf8");
    await writeFile(manifestPath, origManifestText, "utf8");
    await writeFile(fragileExpectedPath, origFragileExpected, "utf8");

    // 3. --timeout catches hanging scripts cleanly!
    const fragileParamsPath = path.join(exportDir, "checks/chk-fragile-pred/params.json");
    const origFragileParams = await readFile(fragileParamsPath, "utf8");
    await writeFile(fragileParamsPath, `${JSON.stringify({ delay_s: 5 }, null, 2)}\n`, "utf8");
    const slowParamsHash = await sha256File(fragileParamsPath);
    const slowManifest = JSON.parse(origManifestText) as { checks: Array<{ id: string; paramsHash?: string }> };
    slowManifest.checks.find((c) => c.id === "chk-fragile-pred")!.paramsHash = slowParamsHash;
    await writeFile(manifestPath, `${JSON.stringify(slowManifest, null, 2)}\n`, "utf8");
    const slowChk = JSON.parse(origFragileChk) as { lastRun: { paramsHash: string } };
    slowChk.lastRun.paramsHash = slowParamsHash;
    await writeFile(fragileChkPath, `${JSON.stringify(slowChk, null, 2)}\n`, "utf8");

    const timeoutRun = await runPythonScript(exported.runAllPath, ["--timeout", "0.2"]);
    assert.notEqual(timeoutRun.exitCode, 0);
    assert.match(timeoutRun.stdout, /script timed out after 0\.2s/i);

    // Restore params, check.json, manifest.
    await writeFile(fragileParamsPath, origFragileParams, "utf8");
    await writeFile(fragileChkPath, origFragileChk, "utf8");
    await writeFile(manifestPath, origManifestText, "utf8");

    // 4. Fragile check whose expected interval crosses predicts boundary (contradicts vs supports)
    // WITHIN verifyTolerance (diff 0.045 <= 0.05) MUST FAIL specifically on prediction-graded verdict mismatch!
    const shiftedFragileExpected = JSON.parse(origFragileExpected) as {
      intervals: { effect: { low: number; high: number } };
    };
    shiftedFragileExpected.intervals.effect = { low: 0.505, high: 0.535 };
    await writeFile(fragileExpectedPath, `${JSON.stringify(shiftedFragileExpected, null, 2)}\n`, "utf8");
    const shiftedFragileRun = await runPythonScript(exported.runAllPath);
    assert.notEqual(shiftedFragileRun.exitCode, 0);
    assert.match(shiftedFragileRun.stdout, /prediction-graded verdict mismatch.*'supports'.*'contradicts'/i);
    await writeFile(fragileExpectedPath, origFragileExpected, "utf8");

    // 5. Missing base requirements.lock.txt (when requirementsLockHash is not in manifest) is reported clearly!
    const noLockManifest = JSON.parse(origManifestText) as Record<string, unknown>;
    delete noLockManifest.requirementsLockHash;
    await writeFile(manifestPath, `${JSON.stringify(noLockManifest, null, 2)}\n`, "utf8");
    await rm(path.join(exportDir, REQUIREMENTS_LOCK_FILE), { force: true });
    const missingLockRun = await runPythonScript(exported.runAllPath);
    assert.equal(missingLockRun.exitCode, 0);
    const missingLockReport = JSON.parse(missingLockRun.stdout) as {
      warnings: string[];
      environmentChecks: Record<string, { missingLockFiles: string[]; ok: boolean }>;
    };
    assert.ok(missingLockReport.warnings.some((w) => /Missing lockfile requirements\.lock\.txt/i.test(w)));
    assert.ok(missingLockReport.environmentChecks["chk-fragile-pred"]?.missingLockFiles.includes("requirements.lock.txt"));
    assert.equal(missingLockReport.environmentChecks["chk-fragile-pred"]?.ok, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Duo R1 Export regressions (MF #4, MF #13, SF Retries): Replicated survives export+reopen+run_all.py, retired failed parent ancestry, pending change never resurrects superseded check, confirmed wording survives dropped optional check, and 3-attempt retry exports cleanly", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-export-r1-"));
  try {
    const projectDir = path.join(root, "project");
    const exportDir = path.join(root, "exported");
    await mkdir(path.join(projectDir, "sources"), { recursive: true });

    const cohortACsv = "pid,arm,val\nA1,drug,10\nA2,drug,11\nA3,ctrl,2\nA4,ctrl,3\n";
    const cohortBCsv = "pid,arm,val\nB1,drug,12\nB2,drug,13\nB3,ctrl,1\nB4,ctrl,2\n";
    const cohortCCsv = "pid,arm,val\nC1,drug,14\nC2,drug,15\nC3,ctrl,0\nC4,ctrl,1\n";
    const pathA = path.join(projectDir, "sources", "cohort-a.csv");
    const pathB = path.join(projectDir, "sources", "cohort-b.csv");
    const pathC = path.join(projectDir, "sources", "cohort-c.csv");
    await Promise.all([
      writeFile(pathA, cohortACsv, "utf8"),
      writeFile(pathB, cohortBCsv, "utf8"),
      writeFile(pathC, cohortCCsv, "utf8"),
    ]);

    const [unitA, unitB, unitC] = await Promise.all([
      extractCsvDataUnit(pathA, { sampleIdColumn: "pid", sourceFile: "cohort-a.csv", unitKind: "global" }),
      extractCsvDataUnit(pathB, { sampleIdColumn: "pid", sourceFile: "cohort-b.csv", unitKind: "global" }),
      extractCsvDataUnit(pathC, { sampleIdColumn: "pid", sourceFile: "cohort-c.csv", unitKind: "global" }),
    ]);

    const samplingRecords: Record<string, SourceSamplingRecord> = {
      "cohort-a.csv": {
        sourceFile: "cohort-a.csv",
        sourceHash: unitA.inputHashes[0]!,
        sampledPopulation: "Adult patients",
        sampleIdSystem: "STUDY_PID",
        sampleIdColumn: "pid",
        cohortId: "cohort-a",
        confirmedBy: "scientist",
        confirmedAt: "2026-12-28T00:00:00Z",
      },
      "cohort-b.csv": {
        sourceFile: "cohort-b.csv",
        sourceHash: unitB.inputHashes[0]!,
        sampledPopulation: "Adult patients",
        sampleIdSystem: "study_pid",
        sampleIdColumn: "pid",
        cohortId: "cohort-b",
        confirmedBy: "scientist",
        confirmedAt: "2026-12-28T00:00:00Z",
      },
      "cohort-c.csv": {
        sourceFile: "cohort-c.csv",
        sourceHash: unitC.inputHashes[0]!,
        sampledPopulation: "Adult patients",
        sampleIdSystem: "study_pid",
        sampleIdColumn: "pid",
        cohortId: "cohort-c",
        confirmedBy: "scientist",
        confirmedAt: "2026-12-28T00:00:00Z",
      },
    };

    const okScript = [
      "import argparse, json, pathlib",
      "p = argparse.ArgumentParser()",
      "p.add_argument('--params', required=True)",
      "p.add_argument('--out', required=True)",
      "a = p.parse_args()",
      "params = json.loads(pathlib.Path(a.params).read_text())",
      "out = pathlib.Path(a.out); out.mkdir(parents=True, exist_ok=True)",
      "(out / 'result.json').write_text(json.dumps({'verdict': 'supports', 'summary': 'ok', 'metrics': {'effect': float(params['val'])}}))",
    ].join("\n");
    const failScript = "import sys\nsys.stderr.write('intentional failure\\n')\nsys.exit(1)\n";

    const makeStub = (
      id: string,
      role: Check["role"],
      src: string,
      unit: typeof unitA,
      extra: Partial<Check> = {},
    ): Check => ({
      id,
      kind: "data",
      title: `Check ${id}`,
      role,
      verdict: "inconclusive",
      summary: `Summary ${id}`,
      declaredInputs: [src],
      dataUnit: unit,
      authoredBy: { actor: "scientist" },
      createdAt: "2026-12-28T00:00:00Z",
      ...extra,
    });

    const checks: Record<string, Check> = {
      "chk-a": makeStub("chk-a", "primary", "cohort-a.csv", unitA),
      "chk-b": makeStub("chk-b", "replication", "cohort-b.csv", unitB),
      "chk-bi": makeStub("chk-bi", "break-it", "cohort-a.csv", unitA),
      // MF #13a: Retired parent had a failed check on cohort-c.csv!
      "chk-parent-fail": makeStub("chk-parent-fail", "primary", "cohort-c.csv", unitC),
      // MF #13c: Optional failed context check on confirmed claim!
      "chk-opt-fail": makeStub("chk-opt-fail", "context", "cohort-a.csv", unitA),
      // SF Retries + MF #13b: 3-attempt retry chain (stale try-1 <- failed try-2 <- passing try-3)
      // where a pending tracked change ALSO references stale try-1!
      "chk-retry-1": makeStub("chk-retry-1", "primary", "cohort-a.csv", unitA),
      "chk-retry-2": makeStub("chk-retry-2", "primary", "cohort-a.csv", unitA, {
        supersedesCheckId: "chk-retry-1",
        supersedesMeta: { claimId: "clm-retry-chain", role: "primary" },
      }),
      "chk-retry-3": makeStub("chk-retry-3", "primary", "cohort-a.csv", unitA, {
        supersedesCheckId: "chk-retry-2",
        supersedesMeta: { claimId: "clm-retry-chain", role: "primary" },
      }),
    };

    const clmRetiredParent: Claim = {
      id: "clm-parent-ret",
      text: "Broad parent claim.",
      evidence: [{ checkId: "chk-parent-fail", role: "primary" }],
      retiredAt: "2026-12-28T00:10:00Z",
      retiredReason: "Refined into narrower claim.",
      authoredBy: { actor: "scientist" },
      createdAt: "2026-12-28T00:00:00Z",
      updatedAt: "2026-12-28T00:10:00Z",
    };
    const clmReplicated: Claim = {
      id: "clm-replicated",
      text: "Treatment raises outcome (+{{chk-a:effect:.1f}} and +{{chk-b:effect:.1f}}).",
      refinedFrom: "clm-parent-ret",
      refinedFromCheckIds: ["chk-parent-fail"],
      evidence: [
        { checkId: "chk-a", role: "primary" },
        { checkId: "chk-b", role: "replication" },
        { checkId: "chk-bi", role: "break-it" },
        { checkId: "chk-opt-fail", role: "context" },
      ],
      textEditedAfterEvidenceAt: "2026-12-28T00:20:00Z",
      authoredBy: { actor: "scientist" },
      createdAt: "2026-12-28T00:00:00Z",
      updatedAt: "2026-12-28T00:20:00Z",
    };
    const clmRetryChain: Claim = {
      id: "clm-retry-chain",
      text: "Effect holds after 3 attempts (+{{chk-retry-3:effect:.1f}}).",
      evidence: [
        { checkId: "chk-retry-1", role: "primary" },
        { checkId: "chk-retry-2", role: "primary" },
        { checkId: "chk-retry-3", role: "primary" },
      ],
      authoredBy: { actor: "scientist" },
      createdAt: "2026-12-28T00:00:00Z",
      updatedAt: "2026-12-28T00:20:00Z",
    };

    await createProjectFolder(projectDir, {
      id: "proj-export-r1",
      title: "Export R1 Regressions",
      question: "Does treatment raise outcome?",
      requireBreakItForReplication: true,
      sourceSamplingRecords: samplingRecords,
      claims: [clmRetiredParent, clmReplicated, clmRetryChain],
      checks,
      trackedChanges: [
        {
          id: "chg-pending-superseded",
          kind: "remove-evidence",
          claimId: "clm-retry-chain",
          targetCheckId: "chk-retry-1",
          reason: "Pending cleanup targeting already-superseded stale check",
          status: "pending",
          authoredBy: { actor: "agent" },
          createdAt: "2026-12-28T00:25:00Z",
        },
      ],
      createdAt: "2026-12-28T00:00:00Z",
      updatedAt: "2026-12-28T00:25:00Z",
    });

    await writeCheckFiles(projectDir, checks["chk-a"]!, { script: okScript, params: { val: 8.0 } });
    await writeCheckFiles(projectDir, checks["chk-b"]!, { script: okScript, params: { val: 11.0 } });
    await writeCheckFiles(projectDir, checks["chk-bi"]!, { script: okScript, params: { val: 1.0 } });
    await writeCheckFiles(projectDir, checks["chk-parent-fail"]!, { script: failScript, params: {} });
    await writeCheckFiles(projectDir, checks["chk-opt-fail"]!, { script: failScript, params: {} });
    await writeCheckFiles(projectDir, checks["chk-retry-1"]!, { script: okScript, params: { val: 5.0 } });
    await writeCheckFiles(projectDir, checks["chk-retry-2"]!, { script: failScript, params: {} });
    await writeCheckFiles(projectDir, checks["chk-retry-3"]!, { script: okScript, params: { val: 8.5 } });

    for (const cid of Object.keys(checks)) {
      await runDataCheck(projectDir, cid);
    }

    // Make chk-retry-1 stale on disk by editing its script after run, so retry chain is stale -> failed -> passing!
    await writeFile(path.join(projectDir, "checks", "chk-retry-1", "script.py"), `${okScript}\n# stale edit\n`, "utf8");

    // Stamp scientist wording confirmation on clmReplicated using evaluator's canonical wordingConfirmBasis.
    const preExportProj = await readProject(projectDir);
    const preExportHashes = await readOnDiskCheckHashes(projectDir, preExportProj);
    const preExportEval = evaluateProject(preExportProj, preExportHashes);
    const preRepEval = preExportEval.claims.find((c) => c.claim.id === "clm-replicated")!;
    const preRetryEval = preExportEval.claims.find((c) => c.claim.id === "clm-retry-chain")!;
    assert.equal(preRetryEval.primaryStatus, "observed");
    assert.equal(preRetryEval.predicates.T, false);

    const confirmedProj = {
      ...preExportProj,
      claims: preExportProj.claims.map((c) =>
        c.id === "clm-replicated" ? { ...c, wordingConfirmedBasis: preRepEval.wordingConfirmBasis } : c,
      ),
    };
    await writeProject(projectDir, confirmedProj);

    const confirmedEval = evaluateProject(confirmedProj, preExportHashes);
    assert.equal(confirmedEval.claims.find((c) => c.claim.id === "clm-replicated")?.primaryStatus, "replicated");

    // Export bundle!
    const exported = await exportReproducibleBundle(projectDir, exportDir);
    assert.equal(exported.exportedChecks.includes("chk-parent-fail"), false);
    assert.equal(exported.exportedChecks.includes("chk-opt-fail"), false);
    assert.equal(exported.exportedChecks.includes("chk-retry-1"), false);
    assert.equal(exported.exportedChecks.includes("chk-retry-2"), false);
    assert.ok(exported.exportedChecks.includes("chk-retry-3"));

    // Run run_all.py on exported bundle -> exits 0 and verifies Replicated basis!
    const runAllRes = await runPythonScript(exported.runAllPath);
    assert.equal(runAllRes.exitCode, 0, runAllRes.stderr);
    const runAllReport = JSON.parse(runAllRes.stdout) as {
      ok: boolean;
      replicatedClaimsVerified: string[];
    };
    assert.equal(runAllReport.ok, true);
    assert.deepEqual(runAllReport.replicatedClaimsVerified, ["clm-replicated"]);

    // Reopen exported bundle via readProject + evaluateProject -> STILL Replicated, confirmed, and retry claim observed!
    const reopened = await readProject(exportDir);
    const reopenedHashes = await readOnDiskCheckHashes(exportDir, reopened);
    const reopenedEval = evaluateProject(reopened, reopenedHashes);
    const repAfter = reopenedEval.claims.find((c) => c.claim.id === "clm-replicated")!;
    const retryAfter = reopenedEval.claims.find((c) => c.claim.id === "clm-retry-chain")!;
    assert.equal(repAfter.primaryStatus, "replicated");
    assert.equal(repAfter.measuredDataK, 2);
    assert.equal(repAfter.needsWordingConfirmation, undefined);
    assert.equal(retryAfter.primaryStatus, "observed");
    assert.equal(retryAfter.predicates.T, false);
    assert.ok(reopened.ancestryChecks?.["chk-parent-fail"] !== undefined);
    assert.ok(reopened.sourceSamplingRecords?.["cohort-a.csv"]?.sampleIdColumn === "pid");

    // Tamper with exported row-fingerprints.json to inject a shared row -> BOTH run_all.py AND evaluateProject fail!
    const fpAPath = path.join(exportDir, "checks", "chk-a", "row-fingerprints.json");
    const fpBPath = path.join(exportDir, "checks", "chk-b", "row-fingerprints.json");
    const origFpB = await readFile(fpBPath, "utf8");
    const fpAObj = JSON.parse(await readFile(fpAPath, "utf8")) as Record<string, number>;
    const sharedHash = Object.keys(fpAObj)[0]!;
    await writeFile(fpBPath, `${JSON.stringify({ [sharedHash]: 1 })}\n`, "utf8");
    const tamperedEval = evaluateProject(await readProject(exportDir), reopenedHashes);
    assert.equal(tamperedEval.claims.find((c) => c.claim.id === "clm-replicated")?.primaryStatus, "observed");
    const tamperedRunAll = await runPythonScript(exported.runAllPath);
    assert.notEqual(tamperedRunAll.exitCode, 0);
    await writeFile(fpBPath, origFpB, "utf8");

    // SF #10 round-trip: skipped optional failed check ("chk-opt-fail") was stripped from exported claims.json,
    // leaving zero dangling links so re-exporting the reopened bundle succeeds cleanly!
    const reopenedRepClaim = reopened.claims.find((c) => c.id === "clm-replicated")!;
    assert.equal(reopenedRepClaim.evidence.some((e) => e.checkId === "chk-opt-fail"), false);
    const reExportDir = path.join(root, "re-exported");
    const reExported = await exportReproducibleBundle(exportDir, reExportDir);
    assert.ok(reExported.exportedChecks.includes("chk-a"));
    const reExportRunAll = await runPythonScript(reExported.runAllPath);
    assert.equal(reExportRunAll.exitCode, 0, reExportRunAll.stderr);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Duo R2 Export/Replay regressions (MF #1, Decision 1, MF #3a/b/c, Decision 2, MF #8, SF #10, SF #11)", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-export-r2-"));
  try {
    const projectDir = path.join(root, "project");
    const exportDir = path.join(root, "exported");
    await mkdir(path.join(projectDir, "sources"), { recursive: true });

    const csvA = "pid,arm,val\nA1,drug,10\nA2,drug,11\nA3,ctrl,2\nA4,ctrl,3\n";
    const csvB = "pid,arm,val\nB1,drug,12\nB2,drug,13\nB3,ctrl,1\nB4,ctrl,2\n";
    const csvC = "pid,arm,val\nC1,drug,14\nC2,drug,15\nC3,ctrl,0\nC4,ctrl,1\n";
    const csvUnbundled = "pid,arm,val\nSECRET_PATIENT_999,drug,99\nSECRET_PATIENT_888,ctrl,1\n";
    const pathA = path.join(projectDir, "sources", "a.csv");
    const pathB = path.join(projectDir, "sources", "b.csv");
    const pathC = path.join(projectDir, "sources", "c.csv");
    const pathUnb = path.join(projectDir, "sources", "private-unbundled.csv");
    await Promise.all([
      writeFile(pathA, csvA, "utf8"),
      writeFile(pathB, csvB, "utf8"),
      writeFile(pathC, csvC, "utf8"),
      writeFile(pathUnb, csvUnbundled, "utf8"),
    ]);

    const [unitA, unitBBase, unitCBase, unitUnb] = await Promise.all([
      extractCsvDataUnit(pathA, { sampleIdColumn: "pid", sourceFile: "a.csv", unitKind: "global" }),
      extractCsvDataUnit(pathB, { sampleIdColumn: "pid", sourceFile: "b.csv", unitKind: "global" }),
      extractCsvDataUnit(pathC, { sampleIdColumn: "pid", sourceFile: "c.csv", unitKind: "global" }),
      extractCsvDataUnit(pathUnb, { sampleIdColumn: "pid", sourceFile: "private-unbundled.csv", unitKind: "global" }),
    ]);

    // Transitive derivation chain A -> B -> C where B is ONLY linked by a dismissed finding!
    const unitB = { ...unitBBase, derivedFromHashes: [...unitA.inputHashes] };
    const unitC = { ...unitCBase, derivedFromHashes: [...unitB.inputHashes] };

    // Separate truly independent cohort D for MF #3c (prediction-graded raw "inconclusive" -> Replicated)!
    const csvD = "pid,arm,val\nD1,drug,20\nD2,drug,21\nD3,ctrl,5\nD4,ctrl,6\n";
    const pathD = path.join(projectDir, "sources", "d.csv");
    await writeFile(pathD, csvD, "utf8");
    const unitD = await extractCsvDataUnit(pathD, { sampleIdColumn: "pid", sourceFile: "d.csv", unitKind: "global" });

    const samplingRecords: Record<string, SourceSamplingRecord> = {
      "a.csv": {
        sourceFile: "a.csv",
        sourceHash: unitA.inputHashes[0]!,
        sampledPopulation: "Cohort A",
        sampleIdSystem: "study_pid",
        sampleIdColumn: "pid",
        cohortId: "cohort-a",
        confirmedBy: "scientist",
        confirmedAt: "2026-12-29T00:00:00Z",
      },
      "b.csv": {
        sourceFile: "b.csv",
        sourceHash: unitB.inputHashes[0]!,
        sampledPopulation: "SECRET_DISMISSED_POP_B",
        sampleIdSystem: "study_pid",
        sampleIdColumn: "pid",
        cohortId: "cohort-b",
        confirmedBy: "scientist",
        confirmedAt: "2026-12-29T00:00:00Z",
      },
      "c.csv": {
        sourceFile: "c.csv",
        sourceHash: unitC.inputHashes[0]!,
        sampledPopulation: "Cohort C",
        sampleIdSystem: "study_pid",
        sampleIdColumn: "pid",
        cohortId: "cohort-c",
        confirmedBy: "scientist",
        confirmedAt: "2026-12-29T00:00:00Z",
      },
      "d.csv": {
        sourceFile: "d.csv",
        sourceHash: unitD.inputHashes[0]!,
        sampledPopulation: "Cohort D",
        sampleIdSystem: "study_pid",
        sampleIdColumn: "pid",
        cohortId: "cohort-d",
        confirmedBy: "scientist",
        confirmedAt: "2026-12-29T00:00:00Z",
      },
      "private-unbundled.csv": {
        sourceFile: "private-unbundled.csv",
        sourceHash: unitUnb.inputHashes[0]!,
        sampledPopulation: "CONFIDENTIAL_PRIVATE_COHORT_PROSE",
        sampleIdSystem: "study_pid",
        sampleIdColumn: "pid",
        cohortId: "cohort-private",
        confirmedBy: "scientist",
        confirmedAt: "2026-12-29T00:00:00Z",
      },
    };

    const okScript = [
      "import argparse, json, pathlib",
      "p = argparse.ArgumentParser()",
      "p.add_argument('--params', required=True)",
      "p.add_argument('--out', required=True)",
      "a = p.parse_args()",
      "params = json.loads(pathlib.Path(a.params).read_text())",
      "out = pathlib.Path(a.out); out.mkdir(parents=True, exist_ok=True)",
      "payload = {'verdict': params.get('verdict', 'supports'), 'summary': params.get('summary', 'ok'), 'metrics': {'effect': float(params.get('val', 5.0))}}",
      "if 'iv_low' in params:",
      "    payload['intervals'] = {'effect': {'low': float(params['iv_low']), 'high': float(params['iv_high'])}}",
      "(out / 'result.json').write_text(json.dumps(payload))",
    ].join("\n");
    const secretFailScript = "import sys\nsys.stderr.write('SECRET_LOG_TAIL_LEAK_TOKEN\\n')\nsys.exit(1)\n";

    const mkCheck = (
      id: string,
      role: Check["role"],
      src: string,
      unit: typeof unitA,
      extra: Partial<Check> = {},
    ): Check => ({
      id,
      kind: "data",
      title: `Check ${id}`,
      role,
      verdict: "inconclusive",
      summary: `Summary ${id}`,
      declaredInputs: [src],
      dataUnit: unit,
      authoredBy: { actor: "scientist" },
      createdAt: "2026-12-29T00:00:00Z",
      ...extra,
    });

    const checks: Record<string, Check> = {
      // MF #3a: A -> B (dismissed) -> C
      "chk-a": mkCheck("chk-a", "primary", "a.csv", unitA),
      "chk-b-dismissed": mkCheck("chk-b-dismissed", "primary", "b.csv", unitB),
      "chk-c": mkCheck("chk-c", "replication", "c.csv", unitC),
      "chk-bi-ok": mkCheck("chk-bi-ok", "break-it", "a.csv", unitA),
      // MF #3b + Decision 2: Live parent had a superseded failed check on private-unbundled.csv!
      "chk-live-parent-old": mkCheck("chk-live-parent-old", "primary", "private-unbundled.csv", unitUnb),
      "chk-live-parent-new": mkCheck("chk-live-parent-new", "primary", "a.csv", unitA, {
        supersedesCheckId: "chk-live-parent-old",
        supersedesMeta: { claimId: "clm-live-parent", role: "primary" },
      }),
      // Child reuses private-unbundled's participant SECRET_PATIENT_999 (overlapping!) via chk-child-reuse on a bundled copy!
      "chk-child-reuse": mkCheck("chk-child-reuse", "primary", "d.csv", {
        ...unitD,
        unitIds: ["SECRET_PATIENT_999", "D2"],
      }),
      // MF #3c: Two independent checks returning raw "inconclusive" whose intervals match predicts -> Replicated!
      "chk-pred-a": mkCheck("chk-pred-a", "primary", "a.csv", unitA),
      "chk-pred-d": mkCheck("chk-pred-d", "replication", "d.csv", unitD),
      // MF #8: Shared failed primary superseded across clm-shared-x and clm-shared-y!
      "chk-shared-fail": mkCheck("chk-shared-fail", "primary", "a.csv", unitA),
      "chk-shared-pass": mkCheck("chk-shared-pass", "primary", "a.csv", unitA, {
        supersedesCheckId: "chk-shared-fail",
        supersedesMeta: { claimId: "clm-shared-x", claimIds: ["clm-shared-x", "clm-shared-y"], role: "primary" },
      }),
    };

    const claims: Claim[] = [
      // MF #3a: dismissed claim linking intermediate B
      {
        id: "clm-dismissed-b",
        text: "Dismissed intermediate claim.",
        evidence: [{ checkId: "chk-b-dismissed", role: "primary" }],
        retiredAt: "2026-12-29T00:05:00Z",
        retiredKind: "dismissed",
        retiredReason: "Not needed",
        authoredBy: { actor: "scientist" },
        createdAt: "2026-12-29T00:00:00Z",
        updatedAt: "2026-12-29T00:05:00Z",
      },
      {
        id: "clm-chain-ac",
        text: "Chain A and C claim.",
        evidence: [
          { checkId: "chk-a", role: "primary" },
          { checkId: "chk-c", role: "replication" },
          { checkId: "chk-bi-ok", role: "break-it" },
        ],
        authoredBy: { actor: "scientist" },
        createdAt: "2026-12-29T00:00:00Z",
        updatedAt: "2026-12-29T00:00:00Z",
      },
      // MF #3b: Live parent with superseded check + refined child reusing superseded parent's participant!
      {
        id: "clm-live-parent",
        text: "Live parent claim.",
        evidence: [
          { checkId: "chk-live-parent-old", role: "primary" },
          { checkId: "chk-live-parent-new", role: "primary" },
        ],
        authoredBy: { actor: "scientist" },
        createdAt: "2026-12-29T00:00:00Z",
        updatedAt: "2026-12-29T00:00:00Z",
      },
      {
        id: "clm-refined-child",
        text: "Refined child reusing old parent participant.",
        refinedFrom: "clm-live-parent",
        evidence: [{ checkId: "chk-child-reuse", role: "primary" }],
        authoredBy: { actor: "scientist" },
        createdAt: "2026-12-29T00:00:00Z",
        updatedAt: "2026-12-29T00:00:00Z",
      },
      // MF #3c: Prediction-graded Replicated claim (both scripts return raw "inconclusive"!)
      {
        id: "clm-pred-rep",
        text: "Prediction-graded replicated claim.",
        evidence: [
          { checkId: "chk-pred-a", role: "primary", predicts: { metric: "effect", low: 2.0, high: 10.0 } },
          { checkId: "chk-pred-d", role: "replication", predicts: { metric: "effect", low: 2.0, high: 10.0 } },
          { checkId: "chk-bi-ok", role: "break-it" },
        ],
        authoredBy: { actor: "scientist" },
        createdAt: "2026-12-29T00:00:00Z",
        updatedAt: "2026-12-29T00:00:00Z",
      },
      // MF #8: Shared failed check superseded on both X and Y
      {
        id: "clm-shared-x",
        text: "Shared claim X.",
        evidence: [
          { checkId: "chk-shared-fail", role: "primary" },
          { checkId: "chk-shared-pass", role: "primary" },
        ],
        authoredBy: { actor: "scientist" },
        createdAt: "2026-12-29T00:00:00Z",
        updatedAt: "2026-12-29T00:00:00Z",
      },
      {
        id: "clm-shared-y",
        text: "Shared claim Y.",
        evidence: [
          { checkId: "chk-shared-fail", role: "primary" },
          { checkId: "chk-shared-pass", role: "primary" },
        ],
        authoredBy: { actor: "scientist" },
        createdAt: "2026-12-29T00:00:00Z",
        updatedAt: "2026-12-29T00:00:00Z",
      },
    ];

    await createProjectFolder(projectDir, {
      id: "proj-export-r2",
      title: "Export R2 Regressions",
      question: "Do R2 export & replay invariants hold?",
      requireBreakItForReplication: true,
      sourceSamplingRecords: samplingRecords,
      claims,
      checks,
      createdAt: "2026-12-29T00:00:00Z",
      updatedAt: "2026-12-29T00:00:00Z",
    });

    await Promise.all([
      writeCheckFiles(projectDir, checks["chk-a"]!, { script: okScript, params: { val: 5.0 } }),
      writeCheckFiles(projectDir, checks["chk-b-dismissed"]!, {
        script: okScript,
        params: { val: 6.0, summary: "SECRET_DISMISSED_RESULT_B" },
      }),
      writeCheckFiles(projectDir, checks["chk-c"]!, { script: okScript, params: { val: 7.0 } }),
      writeCheckFiles(projectDir, checks["chk-bi-ok"]!, { script: okScript, params: { val: 1.0 } }),
      writeCheckFiles(projectDir, checks["chk-live-parent-old"]!, { script: secretFailScript, params: {} }),
      writeCheckFiles(projectDir, checks["chk-live-parent-new"]!, { script: okScript, params: { val: 5.0 } }),
      writeCheckFiles(projectDir, checks["chk-child-reuse"]!, { script: okScript, params: { val: 8.0 } }),
      writeCheckFiles(projectDir, checks["chk-pred-a"]!, {
        script: okScript,
        params: { verdict: "inconclusive", val: 5.0, iv_low: 3.0, iv_high: 7.0 },
      }),
      writeCheckFiles(projectDir, checks["chk-pred-d"]!, {
        script: okScript,
        params: { verdict: "inconclusive", val: 6.0, iv_low: 4.0, iv_high: 8.0 },
      }),
      writeCheckFiles(projectDir, checks["chk-shared-fail"]!, { script: secretFailScript, params: {} }),
      writeCheckFiles(projectDir, checks["chk-shared-pass"]!, { script: okScript, params: { val: 4.0 } }),
    ]);

    for (const cid of Object.keys(checks)) {
      await runDataCheck(projectDir, cid);
    }
    // Restore chk-child-reuse's overlapping participant ID after runDataCheck refreshed from d.csv
    // (simulating a child dataset sharing SECRET_PATIENT_999 with the unbundled parent).
    const postRunProj = await readProject(projectDir);
    const updatedProj = {
      ...postRunProj,
      checks: {
        ...postRunProj.checks,
        "chk-b-dismissed": {
          ...postRunProj.checks["chk-b-dismissed"]!,
          dataUnit: { ...postRunProj.checks["chk-b-dismissed"]!.dataUnit, derivedFromHashes: [...unitA.inputHashes] },
        },
        "chk-c": {
          ...postRunProj.checks["chk-c"]!,
          dataUnit: { ...postRunProj.checks["chk-c"]!.dataUnit, derivedFromHashes: [...unitB.inputHashes] },
        },
        "chk-child-reuse": {
          ...postRunProj.checks["chk-child-reuse"]!,
          dataUnit: {
            ...postRunProj.checks["chk-child-reuse"]!.dataUnit,
            unitIds: ["SECRET_PATIENT_999", "D2"],
          },
        },
      },
    };
    await writeProject(projectDir, updatedProj);
    // Remove intermediate b.csv from sources/ so b.csv is genuinely unbundled during export
    // (proving chk-b-dismissed is preserved as minimal ancestry without bundling b.csv or its SourceSamplingRecord).
    await rm(pathB, { force: true });

    // Pre-export sanity checks:
    const preEval = evaluateProject(updatedProj, await readOnDiskCheckHashes(projectDir, updatedProj));
    assert.equal(preEval.claims.find((c) => c.claim.id === "clm-chain-ac")?.primaryStatus, "observed");
    assert.equal(preEval.claims.find((c) => c.claim.id === "clm-refined-child")?.primaryStatus, "untested");
    assert.equal(preEval.claims.find((c) => c.claim.id === "clm-pred-rep")?.primaryStatus, "replicated");

    // Export succeeds cleanly (MF #8 shared failed check superseded on both X and Y)!
    const exported = await exportReproducibleBundle(projectDir, exportDir);
    assert.equal(exported.exportedChecks.includes("chk-b-dismissed"), false);
    assert.equal(exported.exportedChecks.includes("chk-live-parent-old"), false);
    assert.equal(exported.exportedChecks.includes("chk-shared-fail"), false);

    // Decision 2: Verify exported project.json contains ZERO raw sample IDs, results, log tails, or private prose!
    const exportedProjectRaw = await readFile(path.join(exportDir, "project.json"), "utf8");
    assert.equal(exportedProjectRaw.includes("SECRET_PATIENT_999"), false, "Raw sample ID must NOT appear in exported project.json");
    assert.equal(exportedProjectRaw.includes("SECRET_PATIENT_888"), false, "Raw sample ID must NOT appear in exported project.json");
    assert.equal(exportedProjectRaw.includes("SECRET_LOG_TAIL_LEAK_TOKEN"), false, "Log tail must NOT appear in exported project.json");
    assert.equal(exportedProjectRaw.includes("SECRET_DISMISSED_RESULT_B"), false, "Dismissed result must NOT appear in exported project.json");
    assert.equal(exportedProjectRaw.includes("CONFIDENTIAL_PRIVATE_COHORT_PROSE"), false, "Private population prose must NOT appear in exported project.json");
    assert.equal(exportedProjectRaw.includes("SECRET_DISMISSED_POP_B"), false, "Dismissed intermediate sourceSamplingRecord must NOT be exported");

    // README.md and manifest.json explicitly document hashed provenance metadata!
    const readmeText = await readFile(path.join(exportDir, "README.md"), "utf8");
    assert.match(readmeText, /unitIdHashes/);
    assert.match(readmeText, /No raw sample IDs/i);
    const manifestRaw = JSON.parse(await readFile(path.join(exportDir, "expected", "manifest.json"), "utf8")) as {
      ancestryProvenanceNote?: string;
    };
    assert.match(manifestRaw.ancestryProvenanceNote ?? "", /unitIdHashes/);

    // MF #3c: run_all.py runs first (regenerating checks/<id>/out/result.json from scratch) and verifies
    // prediction-graded Replicated claim!
    const runAllRes = await runPythonScript(exported.runAllPath);
    assert.equal(runAllRes.exitCode, 0, `run_all.py failed:\n${runAllRes.stdout}\n${runAllRes.stderr}`);
    const report = JSON.parse(runAllRes.stdout) as { ok: boolean; replicatedClaimsVerified: string[] };
    assert.equal(report.ok, true);
    assert.deepEqual(report.replicatedClaimsVerified, ["clm-pred-rep"]);

    // Reopen exported bundle and verify MF #3a, MF #3b, MF #3c!
    const reopened = await readProject(exportDir);
    assert.ok(reopened.ancestryChecks?.["chk-b-dismissed"] !== undefined, "MF #3a: intermediate B must be in ancestryChecks");
    assert.ok(reopened.ancestryChecks?.["chk-live-parent-old"] !== undefined, "MF #3b: superseded live parent check must be in ancestryChecks");
    assert.deepEqual(reopened.ancestryChecks?.["chk-live-parent-old"]?.dataUnit.unitIds, []);
    assert.ok((reopened.ancestryChecks?.["chk-live-parent-old"]?.dataUnit.unitIdHashes?.length ?? 0) === 2);
    assert.equal(reopened.sourceSamplingRecords?.["b.csv"], undefined, "Intermediate dismissed check must NOT export SourceSamplingRecord");
    assert.equal(
      reopened.sourceSamplingRecords?.["private-unbundled.csv"]?.sampledPopulation,
      "Unbundled ancestry source",
    );
    const reopenedChild = reopened.claims.find((c) => c.id === "clm-refined-child")!;
    assert.ok(reopenedChild.refinedFromCheckIds?.includes("chk-live-parent-old"), "MF #3b: superseded parent ID preserved in child refinedFromCheckIds");

    const reopenedEval = evaluateProject(reopened, await readOnDiskCheckHashes(exportDir, reopened));
    const reopenedChain = reopenedEval.claims.find((c) => c.claim.id === "clm-chain-ac")!;
    assert.equal(
      reopenedChain.primaryStatus,
      "observed",
      "MF #3a: A -> B -> C MUST stay observed (never upgrade to replicated) on reopen!",
    );
    assert.equal(reopenedChain.pairwiseRelations[0]?.relation.relation, "overlapping");
    assert.equal(
      reopenedEval.claims.find((c) => c.claim.id === "clm-refined-child")?.primaryStatus,
      "untested",
      "MF #3b + Decision 2: child reusing hashed unbundled parent participant MUST stay untested on reopen!",
    );
    assert.equal(
      reopenedEval.claims.find((c) => c.claim.id === "clm-pred-rep")?.primaryStatus,
      "replicated",
      "MF #3c: prediction-graded claim MUST stay replicated on reopen!",
    );

    // MF #1 + Decision 1 replay check: removing sampleIdColumn in exported project.json causes run_all.py to reject Replicated!
    const projPath = path.join(exportDir, "project.json");
    const origProjJson = await readFile(projPath, "utf8");
    const tamperedNoCol = JSON.parse(origProjJson) as { sourceSamplingRecords: Record<string, Record<string, unknown>> };
    delete tamperedNoCol.sourceSamplingRecords["d.csv"]!.sampleIdColumn;
    await writeFile(projPath, `${JSON.stringify(tamperedNoCol, null, 2)}\n`, "utf8");
    const noColRun = await runPythonScript(exported.runAllPath);
    assert.notEqual(noColRun.exitCode, 0);
    assert.match(noColRun.stdout, /sampleIdColumn/i);
    await writeFile(projPath, origProjJson, "utf8");

    // MF #10b: Derivation-chain-only intermediate chk-b-dismissed retains ONLY inputHashes & derivedFromHashes!
    const derivLink = reopened.ancestryChecks?.["chk-b-dismissed"];
    assert.ok(derivLink !== undefined);
    assert.equal(derivLink.title, "Derivation link");
    assert.equal(derivLink.summary, "Derivation hash link");
    assert.equal(derivLink.role, "context");
    assert.equal(derivLink.verdict, "inconclusive");
    assert.deepEqual(derivLink.declaredInputs, []);
    assert.equal(derivLink.lastRun, undefined);
    assert.equal(derivLink.dataUnit.studyId, undefined);
    assert.deepEqual(derivLink.dataUnit.cohortIds, []);
    assert.equal(derivLink.dataUnit.unitColumn, undefined);
    assert.equal(derivLink.dataUnit.unitColumnByInput, undefined);
    assert.equal(derivLink.dataUnit.unitIdHashes, undefined);
    assert.deepEqual(derivLink.dataUnit.rowFingerprintCounts, {});
    assert.ok(derivLink.dataUnit.inputHashes.length > 0);
    assert.ok(derivLink.dataUnit.derivedFromHashes.length > 0);
    assert.match(readmeText, /pseudonymous/i);
    assert.match(readmeText, /not anonymous/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Duo R3 Export regressions (MF #1 status-upgrade refusal & fresh Answer basis, MF #9 replay parity, MF #10a strict disclosure, SF dangling explainsClaimId)", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-r3-export-"));
  const projectDir = path.join(root, "project");
  const exportFailBreakItDir = path.join(root, "export-fail-bi");
  const exportValidDir = path.join(root, "export-valid");
  const now = "2026-12-29T10:00:00Z";

  const makeSimpleScript = (verdict: string, metricKey: string, val: number) => `import argparse, json
from pathlib import Path
def main():
    p = argparse.ArgumentParser()
    p.add_argument("--params", required=True)
    p.add_argument("--out", required=True)
    args = p.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "result.json").write_text(json.dumps({
        "verdict": ${JSON.stringify(verdict)},
        "summary": "Deterministic check",
        "metrics": {${JSON.stringify(metricKey)}: ${val}},
    }))
if __name__ == "__main__":
    main()
`;

  try {
    await mkdir(path.join(projectDir, "sources"), { recursive: true });
    const pathA = path.join(projectDir, "sources", "cohort-a.csv");
    const pathB = path.join(projectDir, "sources", "cohort-b.csv");
    const pathCopyA = path.join(projectDir, "sources", "private-copy-of-a.csv");
    const pathRefinedOld = path.join(projectDir, "sources", "refined-anc.csv");

    const csvA = "pid,val\n007,10.0\n+７,12.0\n";
    const csvB = "pid,val\n７,20.0\n8,22.0\n";
    const csvRefinedOld = "pid,val\nOLD1,1.0\nOLD2,2.0\n";
    const csvRefinedNewerSameName = "pid,val\nNEW1,9.0\nNEW2,8.0\n";

    await writeFile(pathA, csvA, "utf8");
    await writeFile(pathB, csvB, "utf8");
    // Unrelated copy with identical bytes/hash to cohort-a.csv -> MUST NEVER be bundled!
    await writeFile(pathCopyA, csvA, "utf8");
    await writeFile(pathRefinedOld, csvRefinedOld, "utf8");

    const [unitA, unitB, unitRefOld] = await Promise.all([
      extractCsvDataUnit(pathA, { sampleIdColumn: "pid", sourceFile: "cohort-a.csv", unitKind: "global" }),
      extractCsvDataUnit(pathB, { sampleIdColumn: "pid", sourceFile: "cohort-b.csv", unitKind: "global" }),
      extractCsvDataUnit(pathRefinedOld, { sampleIdColumn: "pid", sourceFile: "refined-anc.csv", unitKind: "global" }),
    ]);

    // Overwrite refined-anc.csv with a NEWER file (same filename, different hash) and record a sampling record
    // with private population prose for the newer hash -> MF #10a MUST NOT export that newer sampling record!
    await writeFile(pathRefinedOld, csvRefinedNewerSameName, "utf8");
    const newerSameNameHash = await sha256File(pathRefinedOld);

    const samplingRecords: Record<string, SourceSamplingRecord> = {
      "cohort-a.csv": {
        sourceFile: "cohort-a.csv",
        sourceHash: unitA.inputHashes[0]!,
        sampledPopulation: "Cohort A",
        sampleIdSystem: "participant_id",
        sampleIdColumn: "pid",
        cohortId: "c-a",
        confirmedBy: "scientist",
        confirmedAt: now,
      },
      "cohort-b.csv": {
        sourceFile: "cohort-b.csv",
        sourceHash: unitB.inputHashes[0]!,
        sampledPopulation: "Cohort B",
        sampleIdSystem: "participant_id",
        sampleIdColumn: "pid",
        cohortId: "c-b",
        confirmedBy: "scientist",
        confirmedAt: now,
      },
      // Unrelated copy sharing cohort-a's hash -> must NEVER leak!
      "private-copy-of-a.csv": {
        sourceFile: "private-copy-of-a.csv",
        sourceHash: unitA.inputHashes[0]!,
        sampledPopulation: "TOP_SECRET_DUPLICATE_COPY_PROSE",
        sampleIdSystem: "participant_id",
        sampleIdColumn: "pid",
        cohortId: "c-copy",
        confirmedBy: "scientist",
        confirmedAt: now,
      },
      // Newer file with SAME sourceFile name as unbundled refined-anc.csv but DIFFERENT hash -> must NEVER leak!
      "refined-anc.csv": {
        sourceFile: "refined-anc.csv",
        sourceHash: newerSameNameHash,
        sampledPopulation: "TOP_SECRET_NEWER_FILE_PROSE",
        sampleIdSystem: "participant_id",
        sampleIdColumn: "pid",
        cohortId: "c-newer",
        confirmedBy: "scientist",
        confirmedAt: now,
      },
    };

    const chkA: Check = {
      id: "chk-a",
      kind: "data",
      title: "Cohort A primary",
      role: "primary",
      verdict: "inconclusive",
      summary: "Pending",
      dataUnit: unitA,
      declaredInputs: ["cohort-a.csv"],
      scriptPath: "checks/chk-a/script.py",
      paramsPath: "checks/chk-a/params.json",
      outDir: "checks/chk-a/out",
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };
    const chkB: Check = {
      ...chkA,
      id: "chk-b",
      title: "Cohort B replication",
      role: "replication",
      dataUnit: unitB,
      declaredInputs: ["cohort-b.csv"],
      scriptPath: "checks/chk-b/script.py",
      paramsPath: "checks/chk-b/params.json",
      outDir: "checks/chk-b/out",
    };
    // MF #9b: Direction-graded break-it check (raw verdict "contradicts" flipped by direction: "opposite" -> "supports").
    const chkBiOpposite: Check = {
      ...chkA,
      id: "chk-bi-opp",
      title: "Direction-graded stress test",
      role: "break-it",
      dataUnit: unitA,
      declaredInputs: ["cohort-a.csv"],
      scriptPath: "checks/chk-bi-opp/script.py",
      paramsPath: "checks/chk-bi-opp/params.json",
      outDir: "checks/chk-bi-opp/out",
    };
    // MF #9b: Ineligible non-measured (simulation) contradicting primary check -> ignored by evaluator AND run_all.py!
    const chkSimContra: Check = {
      ...chkA,
      id: "chk-sim-contra",
      title: "Simulation contradiction (non-measured)",
      role: "primary",
      evidenceSourceKind: "simulation",
      dataUnit: unitA,
      declaredInputs: ["cohort-a.csv"],
      scriptPath: "checks/chk-sim-contra/script.py",
      paramsPath: "checks/chk-sim-contra/params.json",
      outDir: "checks/chk-sim-contra/out",
    };
    // MF #1a: Unreplaced failed stress test withholding Replicated!
    const chkBiFail: Check = {
      ...chkA,
      id: "chk-bi-fail",
      title: "Unreplaced failed stress test",
      role: "break-it",
      verdict: "failed",
      summary: "Stress test crashed on edge case",
      dataUnit: unitA,
      declaredInputs: ["cohort-a.csv"],
      scriptPath: "checks/chk-bi-fail/script.py",
      paramsPath: "checks/chk-bi-fail/params.json",
      outDir: "checks/chk-bi-fail/out",
      lastRun: {
        command: "python3",
        args: [],
        pythonVersion: "3.11",
        scriptHash: "s",
        paramsHash: "p",
        inputHashes: { "cohort-a.csv": unitA.inputHashes[0]! },
        resultHash: "",
        exitCode: 1,
        durationMs: 1,
        ranAt: now,
      },
    };
    // MF #1b: Optional failed context check that will be stripped on export without changing claim status.
    const chkCtxFail: Check = {
      ...chkBiFail,
      id: "chk-ctx-fail",
      title: "Optional failed context check",
      role: "context",
      scriptPath: "checks/chk-ctx-fail/script.py",
      paramsPath: "checks/chk-ctx-fail/params.json",
      outDir: "checks/chk-ctx-fail/out",
    };
    // Unbundled retired refinedFrom parent check (used for MF #10a test).
    const chkRefParent: Check = {
      id: "chk-ref-parent",
      kind: "data",
      title: "Retired refined parent check",
      role: "primary",
      verdict: "supports",
      summary: "Retired parent",
      dataUnit: unitRefOld,
      declaredInputs: ["refined-anc.csv"],
      lastRun: {
        command: "python3",
        args: [],
        pythonVersion: "3.11",
        scriptHash: "s",
        paramsHash: "p",
        inputHashes: { "refined-anc.csv": unitRefOld.inputHashes[0]! },
        resultHash: "r",
        exitCode: 0,
        durationMs: 1,
        ranAt: now,
      },
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };

    const clmRetiredFinding: Claim = {
      id: "clm-retired-finding",
      text: "Retired finding that a live hypothesis explains.",
      evidence: [{ checkId: "chk-ref-parent", role: "primary" }],
      retiredAt: now,
      retiredReason: "Superseded",
      authoredBy: { actor: "scientist" },
      createdAt: now,
      updatedAt: now,
    };
    const clmRepWithFailBi: Claim = {
      id: "clm-rep",
      text: "Effect holds across Cohort A and Cohort B.",
      questionIds: ["q-1"],
      evidence: [
        { checkId: "chk-a", role: "primary" },
        { checkId: "chk-b", role: "replication" },
        { checkId: "chk-bi-opp", role: "break-it", direction: "opposite" },
        { checkId: "chk-sim-contra", role: "primary" },
        { checkId: "chk-bi-fail", role: "break-it" },
        { checkId: "chk-ctx-fail", role: "context" },
      ],
      authoredBy: { actor: "scientist" },
      createdAt: now,
      updatedAt: now,
    };
    // SF Reopening bundles: Live hypothesis explaining a retired finding!
    const clmExplainsRetired: Claim = {
      id: "clm-hyp-explains-retired",
      text: "Hypothesis explaining the retired finding.",
      questionIds: ["q-1"],
      explainsClaimId: "clm-retired-finding",
      refinedFrom: "clm-retired-finding",
      evidence: [{ checkId: "chk-a", role: "primary" }],
      authoredBy: { actor: "scientist" },
      createdAt: now,
      updatedAt: now,
    };

    await createProjectFolder(projectDir, {
      id: "r3-export-proj",
      title: "R3 Export Regressions",
      question: "Does the effect replicate?",
      questions: [{ id: "q-1", text: "Does the effect replicate?", createdAt: now, updatedAt: now }],
      claims: [clmRetiredFinding, clmRepWithFailBi, clmExplainsRetired],
      checks: {
        "chk-a": chkA,
        "chk-b": chkB,
        "chk-bi-opp": chkBiOpposite,
        "chk-sim-contra": chkSimContra,
        "chk-bi-fail": chkBiFail,
        "chk-ctx-fail": chkCtxFail,
        "chk-ref-parent": chkRefParent,
      },
      sourceSamplingRecords: samplingRecords,
    });

    await Promise.all([
      writeCheckFiles(projectDir, chkA, { script: makeSimpleScript("supports", "eff", 1.5), params: {} }),
      writeCheckFiles(projectDir, chkB, { script: makeSimpleScript("supports", "eff", 1.6), params: {} }),
      writeCheckFiles(projectDir, chkBiOpposite, { script: makeSimpleScript("contradicts", "null_p", 0.01), params: {} }),
      writeCheckFiles(projectDir, chkSimContra, { script: makeSimpleScript("contradicts", "sim", -1.0), params: {} }),
      writeCheckFiles(projectDir, chkBiFail, { script: "import sys\nsys.exit(1)\n", params: {} }),
      writeCheckFiles(projectDir, chkCtxFail, { script: "import sys\nsys.exit(1)\n", params: {} }),
    ]);

    await runDataCheck(projectDir, "chk-a");
    await runDataCheck(projectDir, "chk-b");
    await runDataCheck(projectDir, "chk-bi-opp");
    await runDataCheck(projectDir, "chk-sim-contra");
    await runDataCheck(projectDir, "chk-bi-fail");
    await runDataCheck(projectDir, "chk-ctx-fail");

    // MF #1a: App evaluates clm-rep as "observed" (Supported) because chk-bi-fail withholds Replicated ->
    // exportReproducibleBundle MUST REFUSE export (never upgrade Supported -> Replicated)!
    const projWithFailBi = await readProject(projectDir);
    const evalWithFailBi = evaluateProject(projWithFailBi, await readOnDiskCheckHashes(projectDir, projWithFailBi));
    assert.equal(evalWithFailBi.claims.find((c) => c.claim.id === "clm-rep")?.primaryStatus, "observed");
    await assert.rejects(
      () => exportReproducibleBundle(projectDir, exportFailBreakItDir),
      /failed stress-test "chk-bi-fail" withholds Replicated on claim "clm-rep"/,
    );

    // Now remove chk-bi-fail from clm-rep (keeping optional failed chk-ctx-fail!) and stamp a FRESH Answer on q-1.
    const projNoFailBi = {
      ...projWithFailBi,
      claims: projWithFailBi.claims.map((c) =>
        c.id === "clm-rep"
          ? { ...c, evidence: c.evidence.filter((e) => e.checkId !== "chk-bi-fail") }
          : c,
      ),
    };
    const evalBeforeExport = evaluateProject(projNoFailBi, await readOnDiskCheckHashes(projectDir, projNoFailBi));
    assert.equal(evalBeforeExport.claims.find((c) => c.claim.id === "clm-rep")?.primaryStatus, "replicated");
    const freshBasisBeforeStrip = computeQuestionAnswerBasisBrowser(evalBeforeExport, "q-1");
    await writeProject(projectDir, {
      ...projNoFailBi,
      questions: [
        {
          id: "q-1",
          text: "Does the effect replicate?",
          createdAt: now,
          updatedAt: now,
          answerSummary: "Yes, the effect replicates across Cohort A and Cohort B.",
          answerBasis: freshBasisBeforeStrip,
        },
      ],
    });

    // Export succeeds cleanly!
    const exportedValid = await exportReproducibleBundle(projectDir, exportValidDir);
    // MF #10a: private-copy-of-a.csv (same hash as cohort-a.csv) was NOT bundled!
    assert.deepEqual(exportedValid.exportedSources, ["cohort-a.csv", "cohort-b.csv"]);
    const exportedProjRaw = await readFile(path.join(exportValidDir, "project.json"), "utf8");
    assert.equal(exportedProjRaw.includes("TOP_SECRET_DUPLICATE_COPY_PROSE"), false);
    assert.equal(exportedProjRaw.includes("TOP_SECRET_NEWER_FILE_PROSE"), false);

    // MF #9a (+７ vs ７ ASCII parity) + MF #9b (ineligible simulation contradiction + direction-graded break-it):
    // run_all.py runs first from empty out/, MUST pass with exitCode 0, and verifies clm-rep as Replicated!
    const validReplay = await runPythonScript(exportedValid.runAllPath);
    assert.equal(validReplay.exitCode, 0, `run_all.py failed:\n${validReplay.stdout}\n${validReplay.stderr}`);
    const validReport = JSON.parse(validReplay.stdout) as { ok: boolean; replicatedClaimsVerified: string[] };
    assert.equal(validReport.ok, true);
    assert.deepEqual(validReport.replicatedClaimsVerified, ["clm-rep"]);

    // SF Reopening bundles + MF #1b: Reopens cleanly (dangling explainsClaimId stripped), AND Answer is STILL fresh!
    const reopenedValid = await readProject(exportValidDir);
    const reopenedHyp = reopenedValid.claims.find((c) => c.id === "clm-hyp-explains-retired")!;
    assert.equal(reopenedHyp.explainsClaimId, undefined);
    const reopenedEvalValid = evaluateProject(reopenedValid, await readOnDiskCheckHashes(exportValidDir, reopenedValid));
    assert.equal(reopenedEvalValid.claims.find((c) => c.claim.id === "clm-rep")?.primaryStatus, "replicated");
    const reopenedQ1 = reopenedValid.questions!.find((q) => q.id === "q-1")!;
    assert.equal(
      isQuestionAnswerBasisStale(reopenedEvalValid, reopenedQ1),
      false,
      "MF #1b: Fresh Answer before dropping optional failed context check MUST reopen as current (not out-of-date)!",
    );

    // MF #9a ("007" vs "7" overlap): tamper exported chk-b unitIds to ["7", "8"] (overlapping "007" in chk-a) ->
    // run_all.py MUST reject the forged Replicated claim!
    const chkBJsonPath = path.join(exportValidDir, "checks", "chk-b", "check.json");
    const origChkBJson = await readFile(chkBJsonPath, "utf8");
    const tamperedChkB = JSON.parse(origChkBJson) as { dataUnit: { unitIds: string[] } };
    tamperedChkB.dataUnit.unitIds = ["7", "8"];
    await writeFile(chkBJsonPath, `${JSON.stringify(tamperedChkB, null, 2)}\n`, "utf8");
    const overlapReplay = await runPythonScript(exportedValid.runAllPath);
    assert.notEqual(overlapReplay.exitCode, 0, 'run_all.py must detect "007" vs "7" overlap');
    assert.match(overlapReplay.stdout, /overlapping unitIds/i);
    await writeFile(chkBJsonPath, origChkBJson, "utf8");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Duo R4 Export regressions (MF #2 omitted target / wrong target in run_all.py, MF #11b ancestry-only isolation, Decision 1 refusal message, SF 1.0 vs 1 resultHash replay+re-export, SF ancestry notice)", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-r4-export-"));
  const projectDir = path.join(root, "proj");
  const now = "2026-12-29T12:00:00Z";

  try {
    await createProjectFolder(projectDir, {
      id: "proj-r4-export",
      title: "Duo R4 Export Test",
      question: "Does treatment elevate outcome?",
      requireBreakItForReplication: true,
      createdAt: now,
    });

    const csvA = "pid,arm,val\nA1,ctrl,10.0\nA2,drug,20.0\n";
    const csvB = "pid,arm,val\nB1,ctrl,11.0\nB2,drug,22.0\n";
    const csvAnc = "pid,arm,val\nANC1,ctrl,5.0\nANC2,drug,9.0\n";
    await Promise.all([
      writeFile(path.join(projectDir, "sources", "a.csv"), csvA, "utf8"),
      writeFile(path.join(projectDir, "sources", "b.csv"), csvB, "utf8"),
      writeFile(path.join(projectDir, "sources", "anc-private.csv"), csvAnc, "utf8"),
    ]);

    const [hashA, hashB, hashAnc, unitA, unitB, unitAnc] = await Promise.all([
      sha256File(path.join(projectDir, "sources", "a.csv")),
      sha256File(path.join(projectDir, "sources", "b.csv")),
      sha256File(path.join(projectDir, "sources", "anc-private.csv")),
      extractCsvDataUnit(path.join(projectDir, "sources", "a.csv"), { sampleIdColumn: "pid", sourceFile: "a.csv", unitKind: "global", cohortIds: ["coh-a"] }),
      extractCsvDataUnit(path.join(projectDir, "sources", "b.csv"), { sampleIdColumn: "pid", sourceFile: "b.csv", unitKind: "global", cohortIds: ["coh-b"] }),
      extractCsvDataUnit(path.join(projectDir, "sources", "anc-private.csv"), { sampleIdColumn: "pid", sourceFile: "anc-private.csv", unitKind: "global", cohortIds: ["coh-anc"] }),
    ]);

    // Script emitting list-form `table` AND whole-number float `1.0` + non-ASCII `µM` + JS integer-index keys
    // (`"10"`, `"2"`, `"0"`, `"24"`) to exercise SF `1.0` vs `1` AND R6 MF #4 Route B key-order parity!
    const listTableFloatScript = [
      "import argparse, json, pathlib",
      "p = argparse.ArgumentParser(); p.add_argument('--params', required=True); p.add_argument('--out', required=True); a = p.parse_args()",
      "out = pathlib.Path(a.out); out.mkdir(parents=True, exist_ok=True)",
      "payload = {",
      "  'verdict': 'supports',",
      "  'summary': 'Effect measured at 10 µM',",
      "  'metrics': {'10': 1, '2': 2, 'effect': 1.0, 'zero_neg': -0.0, 'p_value': 1e-5, 'p_tiny': 1e-7, 'p_mid': 1.25e-6, 'score': 0.042, 'n': 2},",
      "  'table': [{'gene': 'X', '0': 1, '24': 2, 'arm': 'drug', 'score': 1.0, 'p': 1e-5}, {'gene': 'Y', '0': 3, '24': 4, 'arm': 'ctrl', 'score': 0.0, 'p': 0.042}],",
      "}",
      "(out / 'result.json').write_text(json.dumps(payload, indent=2) + '\\n', encoding='utf-8')",
    ].join("\n") + "\n";

    // R6 MF #4 Route A + R7 MF #4: stochastic check with verifyTolerance whose replay drifts within tolerance
    // (0.812 -> 0.825), changes details.device ('mps' -> 'cpu'), AND renders a figure containing the run's AUROC!
    const stochDriftScript = [
      "import argparse, json, pathlib",
      "p = argparse.ArgumentParser(); p.add_argument('--params', required=True); p.add_argument('--out', required=True); a = p.parse_args()",
      "out = pathlib.Path(a.out); out.mkdir(parents=True, exist_ok=True)",
      "is_replay = pathlib.Path.cwd().name == 'chk-stoch-drift'",
      "auroc = 0.825 if is_replay else 0.812",
      "svg = f'<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"200\" height=\"60\"><text x=\"10\" y=\"35\">AUROC={auroc:.3f}</text></svg>\\n'",
      "(out / 'figure.svg').write_text(svg, encoding='utf-8')",
      "payload = {",
      "  'verdict': 'supports',",
      "  'summary': 'Stochastic model verified',",
      "  'metrics': {'auroc': auroc},",
      "  'figurePath': 'figure.svg',",
      "  'details': {'device': 'cpu' if is_replay else 'mps', 'epochs': 5},",
      "}",
      "(out / 'result.json').write_text(json.dumps(payload, indent=2) + '\\n', encoding='utf-8')",
    ].join("\n") + "\n";

    const failScript = "import sys; sys.stderr.write('boom\\n'); sys.exit(1)\n";

    const mkChk = (id: string, role: Check["role"], src: string, unit: typeof unitA, extra: Partial<Check> = {}): Check => ({
      id,
      kind: "data",
      title: `Check ${id}`,
      role,
      verdict: "inconclusive",
      summary: "pending",
      dataUnit: unit,
      declaredInputs: [src],
      scriptPath: `checks/${id}/script.py`,
      paramsPath: `checks/${id}/params.json`,
      outDir: `checks/${id}/out`,
      authoredBy: { actor: "scientist" },
      createdAt: now,
      ...extra,
    });

    const chkA = mkChk("chk-a", "primary", "a.csv", unitA);
    const chkB = mkChk("chk-b", "replication", "b.csv", unitB);
    const chkBi = mkChk("chk-bi", "break-it", "a.csv", unitA, { targetCheckId: "chk-a", builtInBreakItKind: "label-permutation" });
    const chkStochDrift = mkChk("chk-stoch-drift", "context", "a.csv", unitA, { environment: { verifyTolerance: 0.02 } });
    const chkAnc = mkChk("chk-anc", "primary", "anc-private.csv", unitAnc);
    const chkBiFail = mkChk("chk-bi-fail", "break-it", "a.csv", unitA, { targetCheckId: "chk-a", builtInBreakItKind: "duplicate-rows" });

    // MF #11b scenario: parent claim was dismissed -> restored -> chk-anc removed from evidence,
    // leaving chk-anc ONLY in clm-rep.refinedFromCheckIds (NOT in any live claim's evidence)!
    const clmParentRestored: Claim = {
      id: "clm-parent-restored",
      text: "Restored parent claim with chk-anc removed from evidence.",
      evidence: [],
      authoredBy: { actor: "scientist" },
      createdAt: now,
      updatedAt: now,
    };
    const clmRep: Claim = {
      id: "clm-rep",
      text: "Treatment elevates outcome ({{chk-a:effect}}).",
      refinedFrom: "clm-parent-restored",
      refinedFromCheckIds: ["chk-anc"],
      evidence: [
        { checkId: "chk-a", role: "primary" },
        { checkId: "chk-b", role: "replication" },
        { checkId: "chk-bi", role: "break-it" },
        { checkId: "chk-stoch-drift", role: "context" },
        { checkId: "chk-bi-fail", role: "break-it" },
      ],
      authoredBy: { actor: "scientist" },
      createdAt: now,
      updatedAt: now,
    };

    const samplingRecords: Record<string, SourceSamplingRecord> = {
      "a.csv": { sourceFile: "a.csv", sourceHash: hashA, sampledPopulation: "Cohort A", sampleIdSystem: "participant_id", sampleIdColumn: "pid", cohortId: "coh-a", confirmedBy: "scientist", confirmedAt: now },
      "b.csv": { sourceFile: "b.csv", sourceHash: hashB, sampledPopulation: "Cohort B", sampleIdSystem: "participant_id", sampleIdColumn: "pid", cohortId: "coh-b", confirmedBy: "scientist", confirmedAt: now },
      "anc-private.csv": { sourceFile: "anc-private.csv", sourceHash: hashAnc, sampledPopulation: "SECRET_ANCESTRY_POPULATION_PROSE", sampleIdSystem: "participant_id", sampleIdColumn: "pid", cohortId: "coh-anc", confirmedBy: "scientist", confirmedAt: now },
    };

    const proj0 = await readProject(projectDir);
    await writeProject(projectDir, {
      ...proj0,
      sourceSamplingRecords: samplingRecords,
      claims: [clmParentRestored, clmRep],
      checks: { "chk-a": chkA, "chk-b": chkB, "chk-bi": chkBi, "chk-stoch-drift": chkStochDrift, "chk-anc": chkAnc, "chk-bi-fail": chkBiFail },
    });
    await Promise.all([
      writeCheckFiles(projectDir, chkA, { script: listTableFloatScript, params: {} }),
      writeCheckFiles(projectDir, chkB, { script: listTableFloatScript, params: {} }),
      writeCheckFiles(projectDir, chkBi, { script: listTableFloatScript, params: {} }),
      writeCheckFiles(projectDir, chkStochDrift, { script: stochDriftScript, params: {} }),
      writeCheckFiles(projectDir, chkAnc, { script: listTableFloatScript, params: {} }),
      writeCheckFiles(projectDir, chkBiFail, { script: failScript, params: {} }),
    ]);

    await runDataCheck(projectDir, "chk-a");
    await runDataCheck(projectDir, "chk-b");
    await runDataCheck(projectDir, "chk-bi");
    await runDataCheck(projectDir, "chk-stoch-drift");
    await runDataCheck(projectDir, "chk-anc");
    await runDataCheck(projectDir, "chk-bi-fail");

    // Decision 1: Export refusal message for failed stress test explains ALL 3 options!
    const refusedDir = path.join(root, "export-refused");
    await assert.rejects(
      () => exportReproducibleBundle(projectDir, refusedDir),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /rerun or replace/i);
        assert.match(msg, /accept a proposed removal/i);
        assert.match(msg, /dismiss the finding/i);
        return true;
      },
    );

    // Remove the failed break-it check so export succeeds.
    const projReady = await readProject(projectDir);
    await writeProject(projectDir, {
      ...projReady,
      claims: projReady.claims.map((c) =>
        c.id === "clm-rep" ? { ...c, evidence: c.evidence.filter((l) => l.checkId !== "chk-bi-fail") } : c,
      ),
    });

    const exportDir = path.join(root, "export-ok");
    const exported = await exportReproducibleBundle(projectDir, exportDir);

    // MF #11b: chk-anc MUST NOT be bundled as a full check; anc-private.csv MUST NOT be bundled;
    // its secret population prose MUST NOT leak; it MUST be minimized in ancestryChecks!
    assert.equal(exported.exportedChecks.includes("chk-anc"), false);
    assert.equal(exported.exportedSources.includes("anc-private.csv"), false);
    const bundleProjText = await readFile(path.join(exportDir, "project.json"), "utf8");
    assert.equal(bundleProjText.includes("SECRET_ANCESTRY_POPULATION_PROSE"), false);
    const reopenedBeforeReplay = await readProject(exportDir);
    assert.ok(reopenedBeforeReplay.ancestryChecks?.["chk-anc"] !== undefined);
    assert.deepEqual(reopenedBeforeReplay.ancestryChecks?.["chk-anc"]?.dataUnit.unitIds, []);
    assert.equal(reopenedBeforeReplay.ancestryChecks?.["chk-anc"]?.dataUnit.unitIdHashes?.length, 2);

    // SF Ancestry Notice: README.md explicitly documents retained fields including verdict, role, createdAt, passage page.
    const readmeText = await readFile(path.join(exportDir, "README.md"), "utf8");
    assert.match(readmeText, /verdict/i);
    assert.match(readmeText, /createdAt/i);
    assert.match(readmeText, /passage\.sourceFile\/sourceHash\/page/i);

    // R7 MF #4: First export preserves original 0.812 figure in expected/chk-stoch-drift/figure.svg + expectedFigureHash in manifest.
    const origExportedFigText = await readFile(path.join(exportDir, "expected", "chk-stoch-drift", "figure.svg"), "utf8");
    assert.match(origExportedFigText, /AUROC=0\.812/);
    const origExportedFigBytes = Buffer.from(origExportedFigText, "utf8");
    const firstExportManifest = JSON.parse(await readFile(path.join(exportDir, "expected", "manifest.json"), "utf8")) as {
      checks: Array<{ id: string; expectedFigurePath?: string; expectedFigureHash?: string; expectedResultHash?: string }>;
    };
    const stochManifestEntry = firstExportManifest.checks.find((c) => c.id === "chk-stoch-drift")!;
    assert.equal(stochManifestEntry.expectedFigurePath, "figure.svg");
    assert.equal(
      stochManifestEntry.expectedFigureHash,
      await sha256File(path.join(exportDir, "expected", "chk-stoch-drift", "figure.svg")),
    );
    assert.equal(
      stochManifestEntry.expectedResultHash,
      await sha256File(path.join(exportDir, "expected", "chk-stoch-drift", "result.json")),
    );

    // R7 SF: Externally reformatting expected/<id>/result.json before FIRST replay (while checks/<id>/out/ is empty)
    // MUST fail the hash guard loudly instead of publishing mismatched bytes!
    const stochExpectedPath = path.join(exportDir, "expected", "chk-stoch-drift", "result.json");
    const origStochExpectedRaw = await readFile(stochExpectedPath, "utf8");
    const reformattedCompact = `${JSON.stringify(JSON.parse(origStochExpectedRaw))}\n`;
    assert.notEqual(reformattedCompact, origStochExpectedRaw);
    await writeFile(stochExpectedPath, reformattedCompact, "utf8");
    const reformattedReplay = await runPythonScript(exported.runAllPath);
    assert.notEqual(reformattedReplay.exitCode, 0, "run_all.py must fail when expected/result.json was reformatted externally before first replay");
    const reformattedReport = JSON.parse(reformattedReplay.stdout) as { ok: boolean; errors: string[] };
    assert.equal(reformattedReport.ok, false);
    assert.ok(
      reformattedReport.errors.some((e) => /expected\/chk-stoch-drift\/result\.json SHA-256 mismatch against check\.json lastRun\.resultHash/i.test(e)),
      `Expected lastRun.resultHash mismatch error, got: ${JSON.stringify(reformattedReport.errors)}`,
    );
    assert.deepEqual(
      await readdir(path.join(exportDir, "checks", "chk-stoch-drift", "out")),
      [],
      "Failed hash guard must NOT publish anything into checks/chk-stoch-drift/out/",
    );
    await writeFile(stochExpectedPath, origStochExpectedRaw, "utf8");

    // SF 1.0 vs 1 & R6/R7 MF #4 (Route A verifyTolerance/device + figure drift + Route B JS integer-index key order):
    // Run python3 run_all.py -> reopen bundle -> ZERO staleness -> re-export succeeds with matched 0.812 number + 0.812 figure!
    const replay = await runPythonScript(exported.runAllPath);
    assert.equal(replay.exitCode, 0, `run_all.py failed:\n${replay.stdout}\n${replay.stderr}`);
    const replayReport = JSON.parse(replay.stdout) as {
      ok: boolean;
      verifiedChecks: Array<{
        checkId: string;
        resultHash?: string;
        figureHash?: string;
        replayResultHash?: string;
        replayResultFile?: string;
        replayOutputDir?: string;
        replayFigures?: Array<{
          figurePath: string;
          replayFile: string;
          expectedHash?: string;
          replayHash?: string;
          differs: boolean;
        }>;
        differsWithinTolerance?: boolean;
      }>;
    };
    assert.equal(replayReport.ok, true);
    // Route B: chk-a with integer-index keys ("10","2","0","24") must produce byte-identical JSON (no tolerance diff!)
    const chkAReport = replayReport.verifiedChecks.find((c) => c.checkId === "chk-a");
    assert.ok(chkAReport);
    assert.equal(chkAReport.differsWithinTolerance, undefined, "JS integer-index keys must serialize byte-identically");
    await assert.rejects(readFile(path.join(exportDir, "checks", "chk-a", "replay_result.json"), "utf8"));

    // Route A + R7 MF #4: chk-stoch-drift (mps -> cpu, 0.812 -> 0.825 within tol 0.02) preserves originally verified
    // out/result.json (0.812) AND original out/figure.svg (0.812), while saving actual replay 0.825 result + 0.825 figure
    // separately under checks/chk-stoch-drift/replay_out/ (and replay_result.json)!
    const chkStochReport = replayReport.verifiedChecks.find((c) => c.checkId === "chk-stoch-drift");
    assert.equal(chkStochReport?.differsWithinTolerance, true);
    assert.equal(chkStochReport?.replayResultFile, "checks/chk-stoch-drift/replay_result.json");
    assert.equal(chkStochReport?.replayOutputDir, "checks/chk-stoch-drift/replay_out");
    assert.equal(chkStochReport?.replayFigures?.length, 1);
    assert.equal(chkStochReport?.replayFigures?.[0]?.figurePath, "figure.svg");
    assert.equal(chkStochReport?.replayFigures?.[0]?.replayFile, "checks/chk-stoch-drift/replay_out/figure.svg");
    assert.equal(chkStochReport?.replayFigures?.[0]?.differs, true);

    const savedReplayJson = JSON.parse(
      await readFile(path.join(exportDir, "checks", "chk-stoch-drift", "replay_result.json"), "utf8"),
    ) as { metrics: { auroc: number }; details: { device: string } };
    assert.equal(savedReplayJson.details.device, "cpu");
    assert.equal(savedReplayJson.metrics.auroc, 0.825);
    const savedReplayOutJson = JSON.parse(
      await readFile(path.join(exportDir, "checks", "chk-stoch-drift", "replay_out", "result.json"), "utf8"),
    ) as { metrics: { auroc: number }; details: { device: string } };
    assert.equal(savedReplayOutJson.details.device, "cpu");
    assert.equal(savedReplayOutJson.metrics.auroc, 0.825);
    const savedReplayFigText = await readFile(
      path.join(exportDir, "checks", "chk-stoch-drift", "replay_out", "figure.svg"),
      "utf8",
    );
    assert.match(savedReplayFigText, /AUROC=0\.825/);

    const preservedVerifiedJson = JSON.parse(
      await readFile(path.join(exportDir, "checks", "chk-stoch-drift", "out", "result.json"), "utf8"),
    ) as { metrics: { auroc: number }; details: { device: string } };
    assert.equal(preservedVerifiedJson.details.device, "mps");
    assert.equal(preservedVerifiedJson.metrics.auroc, 0.812);
    const preservedVerifiedFigText = await readFile(
      path.join(exportDir, "checks", "chk-stoch-drift", "out", "figure.svg"),
      "utf8",
    );
    assert.equal(preservedVerifiedFigText, origExportedFigText, "out/figure.svg MUST remain the original 0.812 figure");
    assert.match(preservedVerifiedFigText, /AUROC=0\.812/);
    assert.doesNotMatch(preservedVerifiedFigText, /AUROC=0\.825/);

    const reopenedAfterReplay = await readProject(exportDir);
    const reopenedHashes = await readOnDiskCheckHashes(exportDir, reopenedAfterReplay);
    const reopenedEval = evaluateProject(reopenedAfterReplay, reopenedHashes);
    assert.equal(reopenedEval.checkFreshness["chk-a"]?.isStale, false, `Expected chk-a fresh after Python replay, reasons=${JSON.stringify(reopenedEval.checkFreshness["chk-a"]?.reasons)}`);
    assert.equal(reopenedEval.checkFreshness["chk-stoch-drift"]?.isStale, false, `Expected chk-stoch-drift fresh after tolerance replay, reasons=${JSON.stringify(reopenedEval.checkFreshness["chk-stoch-drift"]?.reasons)}`);
    assert.equal(reopenedEval.claims.find((c) => c.claim.id === "clm-rep")?.primaryStatus, "replicated");
    const reExportDir = path.join(root, "re-export-ok");
    await assert.doesNotReject(() => exportReproducibleBundle(exportDir, reExportDir));

    // Re-exported DRAFT.html MUST pair 0.812 with the ORIGINAL 0.812 figure (NOT 0.825!) and "Original exported figure" label!
    const reExportDraftHtml = await readFile(path.join(reExportDir, "DRAFT.html"), "utf8");
    const origFigBase64 = origExportedFigBytes.toString("base64");
    const replayFigBase64 = Buffer.from(savedReplayFigText, "utf8").toString("base64");
    assert.match(reExportDraftHtml, /0\.812/);
    assert.match(reExportDraftHtml, /Original exported figure/);
    assert.equal(reExportDraftHtml.includes(origFigBase64), true, "Re-exported DRAFT.html must embed original 0.812 figure");
    assert.equal(reExportDraftHtml.includes(replayFigBase64), false, "Re-exported DRAFT.html must NOT embed drifted 0.825 replay figure");

    // MF #2 in run_all.py: Tamper chk-bi's targetCheckId to point to a check not on clm-rep -> run_all.py MUST fail!
    const biJsonPath = path.join(exportDir, "checks", "chk-bi", "check.json");
    const origBiJson = await readFile(biJsonPath, "utf8");
    const tamperedBi = JSON.parse(origBiJson) as { targetCheckId?: string };
    tamperedBi.targetCheckId = "chk-nonexistent-other";
    await writeFile(biJsonPath, `${JSON.stringify(tamperedBi, null, 2)}\n`, "utf8");
    const badTargetReplay = await runPythonScript(exported.runAllPath);
    assert.notEqual(badTargetReplay.exitCode, 0, "run_all.py must reject Replicated when break-it targetCheckId is not active on the claim");
    await writeFile(biJsonPath, origBiJson, "utf8");

    // MF #2 in export-runner.ts: Never export a stress test pointing to an omitted target check!
    // Clear targetCheckRunHash so chk-bi isn't already caught by run-hash staleness — the export-runner
    // omitted-target guard at cleanedExportedChecksMap MUST still refuse export!
    const projDanglingTarget = await readProject(projectDir);
    const { targetCheckRunHash: _clearHash, ...biWithoutRunHash } = projDanglingTarget.checks["chk-bi"]!;
    await writeProject(projectDir, {
      ...projDanglingTarget,
      checks: {
        ...projDanglingTarget.checks,
        "chk-bi": { ...biWithoutRunHash, targetCheckId: "chk-anc" },
      },
    });
    const danglingExportDir = path.join(root, "export-dangling-target");
    await assert.rejects(
      () => exportReproducibleBundle(projectDir, danglingExportDir),
      /targets omitted check "chk-anc"/i,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Duo R5 Export regressions (MF #1c disk-stale stress test & unlinked omission, MF #6 A->B->C detached vs dismissed derivation-link, MF #1e orphaned control & untargeted break-it in run_all.py)", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-r5-export-"));
  try {
    const now = "2026-12-29T12:00:00Z";
    const okScript = [
      "import argparse, json, pathlib",
      "p = argparse.ArgumentParser(); p.add_argument('--params', required=True); p.add_argument('--out', required=True); a = p.parse_args()",
      "out = pathlib.Path(a.out); out.mkdir(parents=True, exist_ok=True)",
      "(out / 'result.json').write_text(json.dumps({'verdict': 'supports', 'summary': 'ok', 'metrics': {'effect': 2.5, 'p_value': 1e-5}}, indent=2) + '\\n', encoding='utf-8')",
    ].join("\n") + "\n";

    // --- Part A: MF #1c (disk-edited primary script -> stress test immediately stale -> replace primary + accept removal of old stress test -> export succeeds!) ---
    const proj1cDir = path.join(root, "proj-mf1c");
    await createProjectFolder(proj1cDir, {
      id: "proj-mf1c",
      title: "MF 1c Test",
      question: "Does disk-edited primary mark dependent stress test stale and export cleanly after replacement?",
      createdAt: now,
    });
    await mkdir(path.join(proj1cDir, "sources"), { recursive: true });
    await writeFile(path.join(proj1cDir, "sources", "data.csv"), "pid,arm,val\nP1,drug,5.0\nP2,ctrl,1.0\n", "utf8");
    const unit1c = await extractCsvDataUnit(path.join(proj1cDir, "sources", "data.csv"), {
      sampleIdColumn: "pid",
      sourceFile: "data.csv",
      unitKind: "global",
      cohortIds: ["coh-1c"],
    });

    const mkChk = (id: string, role: Check["role"], src: string, unit: typeof unit1c, extra: Partial<Check> = {}): Check => ({
      id,
      kind: "data",
      title: `Check ${id}`,
      role,
      verdict: "inconclusive",
      summary: "pending",
      dataUnit: unit,
      declaredInputs: [src],
      scriptPath: `checks/${id}/script.py`,
      paramsPath: `checks/${id}/params.json`,
      outDir: `checks/${id}/out`,
      authoredBy: { actor: "scientist" },
      createdAt: now,
      ...extra,
    });

    const chkPriV1 = mkChk("chk-pri-v1", "primary", "data.csv", unit1c);
    const chkBiOld = mkChk("chk-bi-old", "break-it", "data.csv", unit1c, {
      targetCheckId: "chk-pri-v1",
      builtInBreakItKind: "label-permutation",
    });
    const clm1c: Claim = {
      id: "clm-1c",
      text: "Drug elevates val.",
      evidence: [
        { checkId: "chk-pri-v1", role: "primary" },
        { checkId: "chk-bi-old", role: "break-it" },
      ],
      authoredBy: { actor: "scientist" },
      createdAt: now,
      updatedAt: now,
    };
    const p1c0 = await readProject(proj1cDir);
    await writeProject(proj1cDir, {
      ...p1c0,
      claims: [clm1c],
      checks: { "chk-pri-v1": chkPriV1, "chk-bi-old": chkBiOld },
    });
    await Promise.all([
      writeCheckFiles(proj1cDir, chkPriV1, { script: okScript, params: {} }),
      writeCheckFiles(proj1cDir, chkBiOld, { script: okScript, params: {} }),
    ]);
    await runDataCheck(proj1cDir, "chk-pri-v1");
    await runDataCheck(proj1cDir, "chk-bi-old");

    // Edit chk-pri-v1's script.py on disk WITHOUT rerunning it!
    await writeFile(path.join(proj1cDir, "checks", "chk-pri-v1", "script.py"), `${okScript}# edited on disk\n`, "utf8");
    const p1cEdited = await readProject(proj1cDir);
    const hashes1cEdited = await readOnDiskCheckHashes(proj1cDir, p1cEdited);
    const eval1cEdited = evaluateProject(p1cEdited, hashes1cEdited);
    assert.equal(eval1cEdited.checkFreshness["chk-pri-v1"]?.isStale, true);
    assert.equal(
      eval1cEdited.checkFreshness["chk-bi-old"]?.isStale,
      true,
      "MF #1c: stress test targeting a disk-stale primary must be marked stale before primary rerun",
    );
    assert.ok(
      eval1cEdited.checkFreshness["chk-bi-old"]?.reasons.includes("Audited primary check is stale on disk"),
      `Expected reason 'Audited primary check is stale on disk', got ${JSON.stringify(eval1cEdited.checkFreshness["chk-bi-old"]?.reasons)}`,
    );

    // Now replace chk-pri-v1 with chk-pri-v2 AND accept removal of old stress test chk-bi-old (keeping chk-bi-old on disk!).
    const chkPriV2 = mkChk("chk-pri-v2", "primary", "data.csv", unit1c, {
      supersedesCheckId: "chk-pri-v1",
      supersedesMeta: { claimId: "clm-1c", role: "primary", kind: "data" },
    });
    const p1cAfterReplace = await readProject(proj1cDir);
    await writeProject(proj1cDir, {
      ...p1cAfterReplace,
      claims: [
        {
          ...clm1c,
          evidence: [
            { checkId: "chk-pri-v1", role: "primary" },
            { checkId: "chk-pri-v2", role: "primary" },
          ],
        },
      ],
      checks: {
        ...p1cAfterReplace.checks,
        "chk-pri-v2": chkPriV2,
      },
      trackedChanges: [
        {
          id: "chg-rm-bi-old",
          kind: "remove-evidence",
          claimId: "clm-1c",
          targetCheckId: "chk-bi-old",
          reason: "Old stress test replaced after primary update",
          status: "accepted",
          authoredBy: { actor: "scientist" },
          createdAt: now,
          resolvedAt: now,
          resolvedBy: "scientist",
        },
      ],
    });
    await writeCheckFiles(proj1cDir, chkPriV2, { script: okScript, params: {} });
    await runDataCheck(proj1cDir, "chk-pri-v2");

    const export1cDir = path.join(root, "export-mf1c");
    const exported1c = await exportReproducibleBundle(proj1cDir, export1cDir);
    assert.deepEqual(exported1c.exportedChecks, ["chk-pri-v2"]);
    assert.equal(exported1c.exportedChecks.includes("chk-bi-old"), false);
    const replay1c = await runPythonScript(exported1c.runAllPath);
    assert.equal(replay1c.exitCode, 0, `MF #1c run_all.py failed:\n${replay1c.stdout}\n${replay1c.stderr}`);

    // --- Part B: MF #6 (A -> B -> C where B's finding stays live and B's healthy check link is detached via accepted remove-evidence; AND dismissed B finding!) ---
    const proj6Dir = path.join(root, "proj-mf6");
    await createProjectFolder(proj6Dir, {
      id: "proj-mf6",
      title: "MF 6 Derivation Privacy Test",
      question: "Does detached or dismissed intermediate B export ONLY as hash-only derivation-link?",
      createdAt: now,
    });
    await mkdir(path.join(proj6Dir, "sources"), { recursive: true });
    await Promise.all([
      writeFile(path.join(proj6Dir, "sources", "a.csv"), "pid,arm,val\nA1,drug,5.0\nA2,ctrl,1.0\n", "utf8"),
      writeFile(path.join(proj6Dir, "sources", "b-secret.csv"), "pid,arm,val\nSECRET_B_ID_1,drug,6.0\nSECRET_B_ID_2,ctrl,2.0\n", "utf8"),
      writeFile(path.join(proj6Dir, "sources", "c.csv"), "pid,arm,val\nC1,drug,7.0\nC2,ctrl,3.0\n", "utf8"),
    ]);
    const [hashA, hashB, hashC] = await Promise.all([
      sha256File(path.join(proj6Dir, "sources", "a.csv")),
      sha256File(path.join(proj6Dir, "sources", "b-secret.csv")),
      sha256File(path.join(proj6Dir, "sources", "c.csv")),
    ]);
    const [unitA, unitB, unitC] = await Promise.all([
      extractCsvDataUnit(path.join(proj6Dir, "sources", "a.csv"), { sampleIdColumn: "pid", sourceFile: "a.csv", unitKind: "global", cohortIds: ["coh-a"] }),
      extractCsvDataUnit(path.join(proj6Dir, "sources", "b-secret.csv"), { sampleIdColumn: "pid", sourceFile: "b-secret.csv", unitKind: "global", cohortIds: ["coh-b"], derivedFromHashes: [hashA] }),
      extractCsvDataUnit(path.join(proj6Dir, "sources", "c.csv"), { sampleIdColumn: "pid", sourceFile: "c.csv", unitKind: "global", cohortIds: ["coh-c"], derivedFromHashes: [hashB] }),
    ]);

    const chkA = mkChk("chk-a", "primary", "a.csv", unitA);
    const chkB = mkChk("chk-b", "primary", "b-secret.csv", unitB);
    const chkC = mkChk("chk-c", "replication", "c.csv", unitC);
    const chkBiA = mkChk("chk-bi-a", "break-it", "a.csv", unitA, { targetCheckId: "chk-a", builtInBreakItKind: "label-permutation" });

    const sampling6: Record<string, SourceSamplingRecord> = {
      "a.csv": { sourceFile: "a.csv", sourceHash: hashA, sampledPopulation: "Cohort A", sampleIdSystem: "participant_id", sampleIdColumn: "pid", cohortId: "coh-a", confirmedBy: "scientist", confirmedAt: now },
      "b-secret.csv": { sourceFile: "b-secret.csv", sourceHash: hashB, sampledPopulation: "SECRET_B_SAMPLING_NOTES", sampleIdSystem: "participant_id", sampleIdColumn: "pid", cohortId: "coh-b", confirmedBy: "scientist", confirmedAt: now },
      "c.csv": { sourceFile: "c.csv", sourceHash: hashC, sampledPopulation: "Cohort C", sampleIdSystem: "participant_id", sampleIdColumn: "pid", cohortId: "coh-c", confirmedBy: "scientist", confirmedAt: now },
    };

    const clmAC: Claim = {
      id: "clm-ac",
      text: "Claim linking A and C (transitively derived via B).",
      evidence: [
        { checkId: "chk-a", role: "primary" },
        { checkId: "chk-c", role: "replication" },
        { checkId: "chk-bi-a", role: "break-it" },
      ],
      authoredBy: { actor: "scientist" },
      createdAt: now,
      updatedAt: now,
    };
    // Subcase (a): B's finding stays LIVE, and chk-b's evidence link was detached via accepted remove-evidence!
    const clmBLiveDetached: Claim = {
      id: "clm-b-live",
      text: "Live finding B after detaching chk-b.",
      evidence: [],
      authoredBy: { actor: "scientist" },
      createdAt: now,
      updatedAt: now,
    };

    const p60 = await readProject(proj6Dir);
    await writeProject(proj6Dir, {
      ...p60,
      sourceSamplingRecords: sampling6,
      claims: [clmAC, clmBLiveDetached],
      checks: { "chk-a": chkA, "chk-b": chkB, "chk-c": chkC, "chk-bi-a": chkBiA },
      trackedChanges: [
        {
          id: "chg-detach-b",
          kind: "remove-evidence",
          claimId: "clm-b-live",
          targetCheckId: "chk-b",
          reason: "Detach intermediate check B while keeping finding live",
          status: "accepted",
          authoredBy: { actor: "scientist" },
          createdAt: now,
          resolvedAt: now,
          resolvedBy: "scientist",
        },
      ],
    });
    await Promise.all([
      writeCheckFiles(proj6Dir, chkA, { script: okScript, params: {} }),
      writeCheckFiles(proj6Dir, chkB, { script: okScript, params: {} }),
      writeCheckFiles(proj6Dir, chkC, { script: okScript, params: {} }),
      writeCheckFiles(proj6Dir, chkBiA, { script: okScript, params: {} }),
    ]);
    await runDataCheck(proj6Dir, "chk-a");
    await runDataCheck(proj6Dir, "chk-b");
    await runDataCheck(proj6Dir, "chk-c");
    await runDataCheck(proj6Dir, "chk-bi-a");

    const assertBIsHashOnlyDerivationLink = async (exportDir: string, exported: Awaited<ReturnType<typeof exportReproducibleBundle>>): Promise<void> => {
      assert.equal(exported.exportedChecks.includes("chk-b"), false, "B must NOT be exported as a full check");
      assert.equal(exported.exportedSources.includes("b-secret.csv"), false, "B source file must NOT be bundled");
      const projJsonText = await readFile(path.join(exportDir, "project.json"), "utf8");
      assert.equal(projJsonText.includes("SECRET_B_SAMPLING_NOTES"), false, "B sampling notes must NOT leak");
      assert.equal(projJsonText.includes("SECRET_B_ID_1"), false, "B raw IDs must NOT leak");
      assert.equal(projJsonText.includes("b-secret.csv"), false, "B source filename must NOT leak");
      const reopened = await readProject(exportDir);
      const deriv = reopened.ancestryChecks?.["chk-b"];
      assert.ok(deriv !== undefined, "B must be preserved in ancestryChecks as a derivation-link");
      assert.deepEqual(deriv.dataUnit.inputHashes, [hashB]);
      assert.deepEqual(deriv.dataUnit.derivedFromHashes, [hashA]);
      assert.deepEqual(deriv.dataUnit.unitIds, []);
      assert.equal(deriv.dataUnit.unitIdHashes, undefined);
      assert.equal(deriv.result, undefined);
      assert.deepEqual(deriv.declaredInputs, []);
      // Replayed & reopened bundle MUST stay fresh AND still block A vs C replication via transitive derivation A -> B -> C!
      const replay = await runPythonScript(exported.runAllPath);
      assert.equal(replay.exitCode, 0, `MF #6 run_all.py failed:\n${replay.stdout}\n${replay.stderr}`);
      const reopenedAfterReplay = await readProject(exportDir);
      const reopenedEval = evaluateProject(reopenedAfterReplay, await readOnDiskCheckHashes(exportDir, reopenedAfterReplay));
      const acEval = reopenedEval.claims.find((c) => c.claim.id === "clm-ac");
      assert.equal(acEval?.measuredDataK, 1, "Transitive derivation A -> B -> C must keep K=1");
      assert.notEqual(acEval?.primaryStatus, "replicated");
    };

    const export6DetachedDir = path.join(root, "export-mf6-detached");
    const exported6Detached = await exportReproducibleBundle(proj6Dir, export6DetachedDir);
    await assertBIsHashOnlyDerivationLink(export6DetachedDir, exported6Detached);

    // Subcase (b): Dismiss B's entire finding (retire clm-b-live while chk-b was linked to it)!
    const p6Dismiss = await readProject(proj6Dir);
    await writeProject(proj6Dir, {
      ...p6Dismiss,
      claims: [
        clmAC,
        {
          ...clmBLiveDetached,
          evidence: [{ checkId: "chk-b", role: "primary" }],
          retiredAt: now,
          retiredReason: "Dismissed by scientist",
          retiredKind: "dismissed",
        },
      ],
      trackedChanges: [],
    });
    const export6DismissedDir = path.join(root, "export-mf6-dismissed");
    const exported6Dismissed = await exportReproducibleBundle(proj6Dir, export6DismissedDir);
    await assertBIsHashOnlyDerivationLink(export6DismissedDir, exported6Dismissed);

    // --- Part C: MF #1e & SF untargeted break-it in run_all.py ---
    // Export a valid Replicated bundle, then verify run_all.py rejects BOTH:
    // (1) an orphaned control targeting an inactive primary, and
    // (2) an untargeted break-it whose declaredInputs do not overlap any supporting measured check!
    const projRepDir = path.join(root, "proj-rep-py");
    await createProjectFolder(projRepDir, {
      id: "proj-rep-py",
      title: "MF 1e & SF Untargeted Break-It Replay",
      question: "Does run_all.py reject orphaned control and unrelated untargeted break-it?",
      createdAt: now,
    });
    await mkdir(path.join(projRepDir, "sources"), { recursive: true });
    await Promise.all([
      writeFile(path.join(projRepDir, "sources", "a.csv"), "pid,arm,val\nA1,drug,5.0\nA2,ctrl,1.0\n", "utf8"),
      writeFile(path.join(projRepDir, "sources", "b.csv"), "pid,arm,val\nB1,drug,5.2\nB2,ctrl,1.1\n", "utf8"),
      writeFile(path.join(projRepDir, "sources", "other.csv"), "pid,arm,val\nZ1,drug,5.1\nZ2,ctrl,1.2\n", "utf8"),
      writeFile(path.join(projRepDir, "sources", "protocol.pdf"), "%PDF-1.7\n1 0 obj\n<<>>\nendobj\n", "utf8"),
    ]);
    const [rHashA, rHashB, rHashO, rHashPdf] = await Promise.all([
      sha256File(path.join(projRepDir, "sources", "a.csv")),
      sha256File(path.join(projRepDir, "sources", "b.csv")),
      sha256File(path.join(projRepDir, "sources", "other.csv")),
      sha256File(path.join(projRepDir, "sources", "protocol.pdf")),
    ]);
    const [rUnitA, rUnitB, rUnitO] = await Promise.all([
      extractCsvDataUnit(path.join(projRepDir, "sources", "a.csv"), { sampleIdColumn: "pid", sourceFile: "a.csv", unitKind: "global", cohortIds: ["coh-a"] }),
      extractCsvDataUnit(path.join(projRepDir, "sources", "b.csv"), { sampleIdColumn: "pid", sourceFile: "b.csv", unitKind: "global", cohortIds: ["coh-b"] }),
      extractCsvDataUnit(path.join(projRepDir, "sources", "other.csv"), { sampleIdColumn: "pid", sourceFile: "other.csv", unitKind: "global", cohortIds: ["coh-o"] }),
    ]);
    const rChkA = mkChk("chk-a", "primary", "a.csv", { ...rUnitA, inputHashes: [rHashA, rHashPdf] }, { declaredInputs: ["a.csv", "protocol.pdf"] });
    const rChkB = mkChk("chk-b", "replication", "b.csv", rUnitB);
    const rChkCtrl = mkChk("chk-ctrl", "control", "a.csv", rUnitA, { targetCheckId: "chk-a" });
    const rChkBi = mkChk("chk-bi", "break-it", "a.csv", rUnitA); // untargeted, genuinely shares verified measured a.csv
    const rChkCtxOther = mkChk("chk-ctx-other", "context", "other.csv", rUnitO); // ensures other.csv is legitimately bundled & verified!
    const rClm: Claim = {
      id: "clm-rep",
      text: "Replicated claim.",
      evidence: [
        { checkId: "chk-a", role: "primary" },
        { checkId: "chk-b", role: "replication" },
        { checkId: "chk-ctrl", role: "control" },
        { checkId: "chk-bi", role: "break-it" },
        { checkId: "chk-ctx-other", role: "context" },
      ],
      authoredBy: { actor: "scientist" },
      createdAt: now,
      updatedAt: now,
    };
    const rProj0 = await readProject(projRepDir);
    await writeProject(projRepDir, {
      ...rProj0,
      sourceSamplingRecords: {
        "a.csv": { sourceFile: "a.csv", sourceHash: rHashA, sampledPopulation: "A", sampleIdSystem: "participant_id", sampleIdColumn: "pid", cohortId: "coh-a", confirmedBy: "scientist", confirmedAt: now },
        "b.csv": { sourceFile: "b.csv", sourceHash: rHashB, sampledPopulation: "B", sampleIdSystem: "participant_id", sampleIdColumn: "pid", cohortId: "coh-b", confirmedBy: "scientist", confirmedAt: now },
        "other.csv": { sourceFile: "other.csv", sourceHash: rHashO, sampledPopulation: "O", sampleIdSystem: "participant_id", sampleIdColumn: "pid", cohortId: "coh-o", confirmedBy: "scientist", confirmedAt: now },
      },
      claims: [rClm],
      checks: { "chk-a": rChkA, "chk-b": rChkB, "chk-ctrl": rChkCtrl, "chk-bi": rChkBi, "chk-ctx-other": rChkCtxOther },
    });
    await Promise.all([
      writeCheckFiles(projRepDir, rChkA, { script: okScript, params: {} }),
      writeCheckFiles(projRepDir, rChkB, { script: okScript, params: {} }),
      writeCheckFiles(projRepDir, rChkCtrl, { script: okScript, params: {} }),
      writeCheckFiles(projRepDir, rChkBi, { script: okScript, params: {} }),
      writeCheckFiles(projRepDir, rChkCtxOther, { script: okScript, params: {} }),
    ]);
    await runDataCheck(projRepDir, "chk-a");
    await runDataCheck(projRepDir, "chk-b");
    await runDataCheck(projRepDir, "chk-ctrl");
    await runDataCheck(projRepDir, "chk-bi");
    await runDataCheck(projRepDir, "chk-ctx-other");

    const exportRepDir = path.join(root, "export-rep-py");
    const exportedRep = await exportReproducibleBundle(projRepDir, exportRepDir);
    assert.ok(exportedRep.exportedSources.includes("other.csv"), "other.csv must be included in bundle");
    assert.ok(exportedRep.exportedSources.includes("protocol.pdf"), "protocol.pdf must be included in bundle");
    const replayOk = await runPythonScript(exportedRep.runAllPath);
    assert.equal(replayOk.exitCode, 0, `Expected clean Replicated replay with genuinely shared verified measured a.csv:\n${replayOk.stdout}\n${replayOk.stderr}`);

    // (1) Tamper chk-ctrl targetCheckId -> inactive check -> run_all.py MUST fail!
    const ctrlJsonPath = path.join(exportRepDir, "checks", "chk-ctrl", "check.json");
    const origCtrlJson = await readFile(ctrlJsonPath, "utf8");
    const tamperedCtrl = JSON.parse(origCtrlJson) as { targetCheckId?: string };
    tamperedCtrl.targetCheckId = "chk-inactive-other";
    await writeFile(ctrlJsonPath, `${JSON.stringify(tamperedCtrl, null, 2)}\n`, "utf8");
    const orphanCtrlReplay = await runPythonScript(exportedRep.runAllPath);
    assert.notEqual(orphanCtrlReplay.exitCode, 0, "run_all.py must reject Replicated when control targetCheckId is not active on claim");
    await writeFile(ctrlJsonPath, origCtrlJson, "utf8");

    // (2) R6 MF #2: Tamper untargeted chk-bi declaredInputs to ["other.csv", "protocol.pdf"] (BOTH bundled & verified,
    //     so NO missing-source error masks the assertion; shares ONLY protocol.pdf with chk-a) -> MUST fail with exact reason!
    const biJsonPath = path.join(exportRepDir, "checks", "chk-bi", "check.json");
    const origBiJson = await readFile(biJsonPath, "utf8");
    const tamperedBi = JSON.parse(origBiJson) as {
      declaredInputs: string[];
      lastRun: { inputHashes: Record<string, string>; inputFileKinds?: Record<string, string> };
    };
    tamperedBi.declaredInputs = ["other.csv", "protocol.pdf"];
    tamperedBi.lastRun.inputHashes = { "other.csv": rHashO, "protocol.pdf": rHashPdf };
    tamperedBi.lastRun.inputFileKinds = { "other.csv": "tabular", "protocol.pdf": "pdf" };
    await writeFile(biJsonPath, `${JSON.stringify(tamperedBi, null, 2)}\n`, "utf8");
    const sharedPdfOnlyReplay = await runPythonScript(exportedRep.runAllPath);
    assert.notEqual(sharedPdfOnlyReplay.exitCode, 0, "run_all.py must reject Replicated when untargeted break-it shares only protocol.pdf");
    const sharedPdfOnlyReport = JSON.parse(sharedPdfOnlyReplay.stdout) as { ok: boolean; errors: string[] };
    assert.equal(sharedPdfOnlyReport.ok, false);
    assert.ok(
      sharedPdfOnlyReport.errors.some((e) => /untargeted break-it check\(s\) share no verified measured data file/i.test(e)),
      `Expected exact verified-measured-overlap rejection reason, got: ${JSON.stringify(sharedPdfOnlyReport.errors)}`,
    );
    assert.equal(
      sharedPdfOnlyReport.errors.some((e) => /missing/i.test(e)),
      false,
      `Missing-source error must not mask untargeted break-it rejection: ${JSON.stringify(sharedPdfOnlyReport.errors)}`,
    );
    await writeFile(biJsonPath, origBiJson, "utf8");

    // Restoring genuinely shared verified measured table a.csv passes replay cleanly again!
    const restoredBiReplay = await runPythonScript(exportedRep.runAllPath);
    assert.equal(restoredBiReplay.exitCode, 0, `Restored shared verified measured table must pass:\n${restoredBiReplay.stdout}\n${restoredBiReplay.stderr}`);

    // (3) R6 SF Bundle edited outside the app: renaming sourceSamplingRecords["a.csv"].sourceFile -> "a.pdf"
    //     and dropping sampleIdColumn MUST fail run_all.py instead of bypassing tabular ID verification!
    const bundleProjPath = path.join(exportRepDir, "project.json");
    const origBundleProj = await readFile(bundleProjPath, "utf8");
    const tamperedBundleProj = JSON.parse(origBundleProj) as {
      sourceSamplingRecords: Record<string, { sourceFile: string; sampleIdColumn?: string }>;
    };
    tamperedBundleProj.sourceSamplingRecords["a.csv"]!.sourceFile = "a.pdf";
    delete tamperedBundleProj.sourceSamplingRecords["a.csv"]!.sampleIdColumn;
    await writeFile(bundleProjPath, `${JSON.stringify(tamperedBundleProj, null, 2)}\n`, "utf8");
    const tamperedSamplingReplay = await runPythonScript(exportedRep.runAllPath);
    assert.notEqual(tamperedSamplingReplay.exitCode, 0, "run_all.py must reject externally edited sampling record whose sourceFile != map key");
    const tamperedSamplingReport = JSON.parse(tamperedSamplingReplay.stdout) as { ok: boolean; errors: string[] };
    assert.ok(
      tamperedSamplingReport.errors.some((e) => /mismatched sourceFile/i.test(e)),
      `Expected mismatched sourceFile error, got: ${JSON.stringify(tamperedSamplingReport.errors)}`,
    );
    await writeFile(bundleProjPath, origBundleProj, "utf8");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Duo R7 SF #1: run_all.py rejects Replicated when targeted break-it points to an active-but-inconclusive third primary check", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-r7-sf1-export-"));
  try {
    const now = "2026-12-29T14:30:00Z";
    const okScript = [
      "import argparse, json, pathlib",
      "p = argparse.ArgumentParser(); p.add_argument('--params', required=True); p.add_argument('--out', required=True); a = p.parse_args()",
      "out = pathlib.Path(a.out); out.mkdir(parents=True, exist_ok=True)",
      "(out / 'result.json').write_text(json.dumps({'verdict': 'supports', 'summary': 'ok', 'metrics': {'effect': 2.0}}, indent=2) + '\\n', encoding='utf-8')",
    ].join("\n") + "\n";
    const incScript = [
      "import argparse, json, pathlib",
      "p = argparse.ArgumentParser(); p.add_argument('--params', required=True); p.add_argument('--out', required=True); a = p.parse_args()",
      "out = pathlib.Path(a.out); out.mkdir(parents=True, exist_ok=True)",
      "(out / 'result.json').write_text(json.dumps({'verdict': 'inconclusive', 'summary': 'underpowered', 'metrics': {'effect': 0.2}}, indent=2) + '\\n', encoding='utf-8')",
    ].join("\n") + "\n";

    const projDir = path.join(root, "proj-sf1");
    await createProjectFolder(projDir, {
      id: "proj-sf1",
      title: "R7 SF1 Export Test",
      question: "Does run_all.py reject break-it targeting an inconclusive active check?",
      createdAt: now,
    });
    await mkdir(path.join(projDir, "sources"), { recursive: true });
    await Promise.all([
      writeFile(path.join(projDir, "sources", "a.csv"), "pid,arm,val\nA1,drug,9\nA2,ctrl,1\n", "utf8"),
      writeFile(path.join(projDir, "sources", "b.csv"), "pid,arm,val\nB1,drug,8\nB2,ctrl,2\n", "utf8"),
      writeFile(path.join(projDir, "sources", "c.csv"), "pid,arm,val\nC1,drug,5\nC2,ctrl,4\n", "utf8"),
    ]);
    const [hashA, hashB, hashC, unitA, unitB, unitC] = await Promise.all([
      sha256File(path.join(projDir, "sources", "a.csv")),
      sha256File(path.join(projDir, "sources", "b.csv")),
      sha256File(path.join(projDir, "sources", "c.csv")),
      extractCsvDataUnit(path.join(projDir, "sources", "a.csv"), { sampleIdColumn: "pid", sourceFile: "a.csv", unitKind: "global", cohortIds: ["coh-a"] }),
      extractCsvDataUnit(path.join(projDir, "sources", "b.csv"), { sampleIdColumn: "pid", sourceFile: "b.csv", unitKind: "global", cohortIds: ["coh-b"] }),
      extractCsvDataUnit(path.join(projDir, "sources", "c.csv"), { sampleIdColumn: "pid", sourceFile: "c.csv", unitKind: "global", cohortIds: ["coh-c"] }),
    ]);
    const mkChk = (id: string, role: Check["role"], src: string, unit: typeof unitA, extra: Partial<Check> = {}): Check => ({
      id,
      kind: "data",
      title: id,
      role,
      verdict: "inconclusive",
      summary: "pending",
      dataUnit: unit,
      declaredInputs: [src],
      scriptPath: `checks/${id}/script.py`,
      paramsPath: `checks/${id}/params.json`,
      outDir: `checks/${id}/out`,
      authoredBy: { actor: "scientist" },
      createdAt: now,
      ...extra,
    });
    const chkA = mkChk("chk-a", "primary", "a.csv", unitA);
    const chkB = mkChk("chk-b", "replication", "b.csv", unitB);
    const chkC = mkChk("chk-c-inc", "primary", "c.csv", unitC);
    const chkBi = mkChk("chk-bi", "break-it", "a.csv", unitA, { targetCheckId: "chk-a", builtInBreakItKind: "label-permutation" });

    const p0 = await readProject(projDir);
    await writeProject(projDir, {
      ...p0,
      requireBreakItForReplication: true,
      sourceSamplingRecords: {
        "a.csv": { sourceFile: "a.csv", sourceHash: hashA, sampledPopulation: "A", sampleIdSystem: "pid", sampleIdColumn: "pid", cohortId: "coh-a", confirmedBy: "scientist", confirmedAt: now },
        "b.csv": { sourceFile: "b.csv", sourceHash: hashB, sampledPopulation: "B", sampleIdSystem: "pid", sampleIdColumn: "pid", cohortId: "coh-b", confirmedBy: "scientist", confirmedAt: now },
        "c.csv": { sourceFile: "c.csv", sourceHash: hashC, sampledPopulation: "C", sampleIdSystem: "pid", sampleIdColumn: "pid", cohortId: "coh-c", confirmedBy: "scientist", confirmedAt: now },
      },
      claims: [
        {
          id: "clm-sf1",
          text: "Drug elevates val across cohorts.",
          evidence: [
            { checkId: "chk-a", role: "primary" },
            { checkId: "chk-b", role: "replication" },
            { checkId: "chk-c-inc", role: "primary" },
            { checkId: "chk-bi", role: "break-it" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      checks: { "chk-a": chkA, "chk-b": chkB, "chk-c-inc": chkC, "chk-bi": chkBi },
    });
    await Promise.all([
      writeCheckFiles(projDir, chkA, { script: okScript, params: {} }),
      writeCheckFiles(projDir, chkB, { script: okScript, params: {} }),
      writeCheckFiles(projDir, chkC, { script: incScript, params: {} }),
      writeCheckFiles(projDir, chkBi, { script: okScript, params: {} }),
    ]);
    await runDataCheck(projDir, "chk-a");
    await runDataCheck(projDir, "chk-b");
    await runDataCheck(projDir, "chk-c-inc");
    await runDataCheck(projDir, "chk-bi");

    const exportDir = path.join(root, "export-sf1");
    const exported = await exportReproducibleBundle(projDir, exportDir);

    // Clean replay with targetCheckId="chk-a" (active supporting primary) passes!
    const cleanReplay = await runPythonScript(exported.runAllPath);
    assert.equal(cleanReplay.exitCode, 0, `Clean replay failed:\n${cleanReplay.stdout}\n${cleanReplay.stderr}`);

    // Tamper chk-bi.targetCheckId -> "chk-c-inc" (active on same claim, but INCONCLUSIVE!) -> run_all.py MUST reject Replicated!
    const biJsonPath = path.join(exportDir, "checks", "chk-bi", "check.json");
    const origBiJson = await readFile(biJsonPath, "utf8");
    const tamperedBi = JSON.parse(origBiJson) as { targetCheckId?: string };
    tamperedBi.targetCheckId = "chk-c-inc";
    await writeFile(biJsonPath, `${JSON.stringify(tamperedBi, null, 2)}\n`, "utf8");

    const badReplay = await runPythonScript(exported.runAllPath);
    assert.notEqual(badReplay.exitCode, 0, "run_all.py must reject Replicated when targeted break-it points to an inconclusive active check");
    const badReport = JSON.parse(badReplay.stdout) as { ok: boolean; errors: string[] };
    assert.equal(badReport.ok, false);
    assert.ok(
      badReport.errors.some((e) => /targeted break-it check\(s\) do not target an active supporting measured/i.test(e)),
      `Expected targeted-non-supporting rejection reason, got: ${JSON.stringify(badReport.errors)}`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Duo R8 MF #1 & Should-Fix A: targeted break-it measured-file overlap in run_all.py, export fails on missing declared figure, and repeat replay enforces expected/ baseline hashes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-r8-export-"));
  try {
    const now = "2026-12-30T09:55:00Z";
    const okScript = [
      "import argparse, json, pathlib",
      "p = argparse.ArgumentParser(); p.add_argument('--params', required=True); p.add_argument('--out', required=True); a = p.parse_args()",
      "out = pathlib.Path(a.out); out.mkdir(parents=True, exist_ok=True)",
      "(out / 'result.json').write_text(json.dumps({'verdict': 'supports', 'summary': 'ok', 'metrics': {'effect': 2.0}}, indent=2) + '\\n', encoding='utf-8')",
    ].join("\n") + "\n";
    const figScript = [
      "import argparse, json, pathlib",
      "p = argparse.ArgumentParser(); p.add_argument('--params', required=True); p.add_argument('--out', required=True); a = p.parse_args()",
      "out = pathlib.Path(a.out); out.mkdir(parents=True, exist_ok=True)",
      "(out / 'figure.svg').write_text('<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"100\" height=\"40\"><text>R8</text></svg>\\n', encoding='utf-8')",
      "(out / 'result.json').write_text(json.dumps({'verdict': 'supports', 'summary': 'ok', 'metrics': {'effect': 2.0}, 'figurePath': 'figure.svg'}, indent=2) + '\\n', encoding='utf-8')",
    ].join("\n") + "\n";

    const projDir = path.join(root, "proj-r8");
    await createProjectFolder(projDir, {
      id: "proj-r8",
      title: "R8 Export & Replay Invariants",
      question: "Do targeted break-it overlap, missing figure export failure, and repeat replay baseline hashes hold?",
      createdAt: now,
    });
    await mkdir(path.join(projDir, "sources"), { recursive: true });
    await Promise.all([
      writeFile(path.join(projDir, "sources", "a.csv"), "pid,arm,val\nA1,drug,9\nA2,ctrl,1\n", "utf8"),
      writeFile(path.join(projDir, "sources", "b.csv"), "pid,arm,val\nB1,drug,8\nB2,ctrl,2\n", "utf8"),
      writeFile(path.join(projDir, "sources", "unrelated.csv"), "pid,arm,val\nU1,drug,7\nU2,ctrl,3\n", "utf8"),
      writeFile(path.join(projDir, "sources", "protocol.pdf"), "%PDF-1.7\n1 0 obj\n<<>>\nendobj\n", "utf8"),
    ]);
    const [hashA, hashB, hashUnrel, hashPdf, unitA, unitB, unitUnrel] = await Promise.all([
      sha256File(path.join(projDir, "sources", "a.csv")),
      sha256File(path.join(projDir, "sources", "b.csv")),
      sha256File(path.join(projDir, "sources", "unrelated.csv")),
      sha256File(path.join(projDir, "sources", "protocol.pdf")),
      extractCsvDataUnit(path.join(projDir, "sources", "a.csv"), { sampleIdColumn: "pid", sourceFile: "a.csv", unitKind: "global", cohortIds: ["coh-a"] }),
      extractCsvDataUnit(path.join(projDir, "sources", "b.csv"), { sampleIdColumn: "pid", sourceFile: "b.csv", unitKind: "global", cohortIds: ["coh-b"] }),
      extractCsvDataUnit(path.join(projDir, "sources", "unrelated.csv"), { sampleIdColumn: "pid", sourceFile: "unrelated.csv", unitKind: "global", cohortIds: ["coh-u"] }),
    ]);
    const mkChk = (id: string, role: Check["role"], inputs: string[], unit: typeof unitA, extra: Partial<Check> = {}): Check => ({
      id,
      kind: "data",
      title: id,
      role,
      verdict: "inconclusive",
      summary: "pending",
      dataUnit: unit,
      declaredInputs: inputs,
      scriptPath: `checks/${id}/script.py`,
      paramsPath: `checks/${id}/params.json`,
      outDir: `checks/${id}/out`,
      authoredBy: { actor: "scientist" },
      createdAt: now,
      ...extra,
    });

    const chkA = mkChk("chk-r6-a", "primary", ["a.csv", "protocol.pdf"], { ...unitA, inputHashes: [hashA, hashPdf] });
    const chkB = mkChk("chk-r6-b", "replication", ["b.csv"], unitB);
    const chkBi = mkChk("chk-bi", "break-it", ["a.csv"], unitA, { targetCheckId: "chk-r6-a", builtInBreakItKind: "label-permutation" });
    // Context check bundles unrelated.csv so missing-source errors cannot mask targeted-overlap rejection!
    const chkCtxUnrel = mkChk("chk-ctx-unrel", "context", ["unrelated.csv"], unitUnrel);

    const p0 = await readProject(projDir);
    await writeProject(projDir, {
      ...p0,
      requireBreakItForReplication: true,
      sourceSamplingRecords: {
        "a.csv": { sourceFile: "a.csv", sourceHash: hashA, sampledPopulation: "A", sampleIdSystem: "pid", sampleIdColumn: "pid", cohortId: "coh-a", confirmedBy: "scientist", confirmedAt: now },
        "b.csv": { sourceFile: "b.csv", sourceHash: hashB, sampledPopulation: "B", sampleIdSystem: "pid", sampleIdColumn: "pid", cohortId: "coh-b", confirmedBy: "scientist", confirmedAt: now },
        "unrelated.csv": { sourceFile: "unrelated.csv", sourceHash: hashUnrel, sampledPopulation: "U", sampleIdSystem: "pid", sampleIdColumn: "pid", cohortId: "coh-u", confirmedBy: "scientist", confirmedAt: now },
      },
      claims: [
        {
          id: "clm-r8",
          text: "Effect replicates across independent cohorts.",
          evidence: [
            { checkId: "chk-r6-a", role: "primary" },
            { checkId: "chk-r6-b", role: "replication" },
            { checkId: "chk-bi", role: "break-it" },
            { checkId: "chk-ctx-unrel", role: "context" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      checks: {
        "chk-r6-a": chkA,
        "chk-r6-b": chkB,
        "chk-bi": chkBi,
        "chk-ctx-unrel": chkCtxUnrel,
      },
    });
    await Promise.all([
      writeCheckFiles(projDir, chkA, { script: figScript, params: {} }),
      writeCheckFiles(projDir, chkB, { script: okScript, params: {} }),
      writeCheckFiles(projDir, chkBi, { script: okScript, params: {} }),
      writeCheckFiles(projDir, chkCtxUnrel, { script: okScript, params: {} }),
    ]);
    await runDataCheck(projDir, "chk-r6-a");
    await runDataCheck(projDir, "chk-r6-b");
    await runDataCheck(projDir, "chk-bi");
    await runDataCheck(projDir, "chk-ctx-unrel");

    // --- Should-Fix A Part 1: Export MUST fail loudly when an exported check's declared figure is missing on disk ---
    const figOnDiskPath = path.join(projDir, "checks", "chk-r6-a", "out", "figure.svg");
    const savedFigBytes = await readFile(figOnDiskPath);
    await rm(figOnDiskPath);
    const missingFigExportDir = path.join(root, "export-missing-fig");
    await assert.rejects(
      () => exportReproducibleBundle(projDir, missingFigExportDir),
      /chk-r6-a[\s\S]*figure\.svg[\s\S]*missing on disk/i,
    );
    await writeFile(figOnDiskPath, savedFigBytes);

    // Export cleanly with figure present.
    const exportDir = path.join(root, "export-r8-ok");
    const exported = await exportReproducibleBundle(projDir, exportDir);
    assert.ok(exported.exportedSources.includes("unrelated.csv"), "unrelated.csv must be bundled");
    assert.ok(exported.exportedSources.includes("protocol.pdf"), "protocol.pdf must be bundled");

    // First clean replay with targetCheckId="chk-r6-a" + a.csv succeeds and populates checks/*/out/.
    const firstReplay = await runPythonScript(exported.runAllPath);
    assert.equal(firstReplay.exitCode, 0, `First clean replay failed:\n${firstReplay.stdout}\n${firstReplay.stderr}`);

    // --- Should-Fix A Part 2: Externally reformatting expected/<id>/result.json AFTER a first successful replay
    //     (while preserved checks/<id>/out/result.json already exists!) MUST fail the SECOND run_all.py replay! ---
    const expectedAResultPath = path.join(exportDir, "expected", "chk-r6-a", "result.json");
    const origExpectedAResult = await readFile(expectedAResultPath, "utf8");
    const compactExpectedAResult = `${JSON.stringify(JSON.parse(origExpectedAResult))}\n`;
    assert.notEqual(compactExpectedAResult, origExpectedAResult);
    await writeFile(expectedAResultPath, compactExpectedAResult, "utf8");

    const secondReplayReformatted = await runPythonScript(exported.runAllPath);
    assert.notEqual(
      secondReplayReformatted.exitCode,
      0,
      "Second run_all.py replay must fail when expected/<id>/result.json was externally reformatted",
    );
    const secondReformattedReport = JSON.parse(secondReplayReformatted.stdout) as { ok: boolean; errors: string[] };
    assert.equal(secondReformattedReport.ok, false);
    assert.ok(
      secondReformattedReport.errors.some((e) =>
        /expected\/chk-r6-a\/result\.json SHA-256 mismatch against check\.json lastRun\.resultHash/i.test(e),
      ),
      `Expected baseline hash mismatch error on second replay, got: ${JSON.stringify(secondReformattedReport.errors)}`,
    );
    await writeFile(expectedAResultPath, origExpectedAResult, "utf8");

    // Also verify tampered expected/<id>/figure.svg fails on repeat replay!
    const expectedAFigPath = path.join(exportDir, "expected", "chk-r6-a", "figure.svg");
    const origExpectedAFig = await readFile(expectedAFigPath, "utf8");
    await writeFile(expectedAFigPath, origExpectedAFig.replace("R8", "TAMPERED"), "utf8");
    const tamperedFigReplay = await runPythonScript(exported.runAllPath);
    assert.notEqual(tamperedFigReplay.exitCode, 0, "Repeat replay must fail when expected/<id>/figure.svg hash mismatches");
    const tamperedFigReport = JSON.parse(tamperedFigReplay.stdout) as { ok: boolean; errors: string[] };
    assert.ok(
      tamperedFigReport.errors.some((e) =>
        /expected\/chk-r6-a\/figure\.svg SHA-256 mismatch against manifest expectedFigureHash/i.test(e),
      ),
      `Expected figure baseline hash mismatch error, got: ${JSON.stringify(tamperedFigReport.errors)}`,
    );
    await writeFile(expectedAFigPath, origExpectedAFig, "utf8");

    // --- MF #1 in run_all.py: Targeted break-it (targetCheckId="chk-r6-a") on unrelated.csv + protocol.pdf
    //     MUST fail with exact targeted measured-file overlap error (NO missing-source error masking it)! ---
    const biJsonPath = path.join(exportDir, "checks", "chk-bi", "check.json");
    const origBiJson = await readFile(biJsonPath, "utf8");
    const tamperedBiUnrel = JSON.parse(origBiJson) as {
      declaredInputs: string[];
      lastRun: { inputHashes: Record<string, string>; inputFileKinds?: Record<string, string> };
    };
    tamperedBiUnrel.declaredInputs = ["unrelated.csv", "protocol.pdf"];
    tamperedBiUnrel.lastRun.inputHashes = { "unrelated.csv": hashUnrel, "protocol.pdf": hashPdf };
    tamperedBiUnrel.lastRun.inputFileKinds = { "unrelated.csv": "tabular", "protocol.pdf": "pdf" };
    await writeFile(biJsonPath, `${JSON.stringify(tamperedBiUnrel, null, 2)}\n`, "utf8");

    const targetedUnrelReplay = await runPythonScript(exported.runAllPath);
    assert.notEqual(
      targetedUnrelReplay.exitCode,
      0,
      "run_all.py must reject Replicated when targeted break-it shares only protocol.pdf with its target",
    );
    const targetedUnrelReport = JSON.parse(targetedUnrelReplay.stdout) as { ok: boolean; errors: string[] };
    assert.equal(targetedUnrelReport.ok, false);
    assert.ok(
      targetedUnrelReport.errors.some((e) =>
        /targeted break-it check\(s\) share no verified measured data file with matching path and SHA-256 hash with their target check/i.test(e),
      ),
      `Expected targeted measured-file overlap rejection reason, got: ${JSON.stringify(targetedUnrelReport.errors)}`,
    );
    assert.equal(
      targetedUnrelReport.errors.some((e) => /missing/i.test(e)),
      false,
      `Missing-source error must not mask targeted overlap rejection: ${JSON.stringify(targetedUnrelReport.errors)}`,
    );

    // Also verify targeting chk-r6-a while running on b.csv (different supporting check's data) is rejected!
    const tamperedBiWrongSup = JSON.parse(origBiJson) as typeof tamperedBiUnrel;
    tamperedBiWrongSup.declaredInputs = ["b.csv"];
    tamperedBiWrongSup.lastRun.inputHashes = { "b.csv": hashB };
    tamperedBiWrongSup.lastRun.inputFileKinds = { "b.csv": "tabular" };
    await writeFile(biJsonPath, `${JSON.stringify(tamperedBiWrongSup, null, 2)}\n`, "utf8");

    const targetedWrongSupReplay = await runPythonScript(exported.runAllPath);
    assert.notEqual(targetedWrongSupReplay.exitCode, 0, "run_all.py must require overlap with the specific target check, not another supporting check");
    const targetedWrongSupReport = JSON.parse(targetedWrongSupReplay.stdout) as { ok: boolean; errors: string[] };
    assert.ok(
      targetedWrongSupReport.errors.some((e) =>
        /targeted break-it check\(s\) share no verified measured data file with matching path and SHA-256 hash with their target check/i.test(e),
      ),
      `Expected targeted measured-file overlap rejection reason, got: ${JSON.stringify(targetedWrongSupReport.errors)}`,
    );

    // Restoring chk-bi with a.csv (matching target chk-r6-a) passes cleanly again!
    await writeFile(biJsonPath, origBiJson, "utf8");
    const restoredReplay = await runPythonScript(exported.runAllPath);
    assert.equal(restoredReplay.exitCode, 0, `Restored targeted break-it on a.csv must pass:\n${restoredReplay.stdout}\n${restoredReplay.stderr}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("run_all.py _serialize_js_json/_canonical_json match Node JSON.stringify across JS safe-int boundary and _COMPRESSED_DATA_SUFFIXES recognizes .fna.gz/.faa.gz/.tab.gz/.sam.gz", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-sweep2-jsnum-"));
  try {
    const { projectDir, cleanup } = await createSampleWorkspace();
    try {
      await runDataCheck(projectDir, "chk-primary");
      const exportDir = path.join(root, "bundle");
      const exported = await exportReproducibleBundle(projectDir, exportDir);

      const pyProbe = [
        "import importlib.util, json, sys",
        "spec = importlib.util.spec_from_file_location('run_all', sys.argv[1])",
        "mod = importlib.util.module_from_spec(spec)",
        "spec.loader.exec_module(mod)",
        "cases = [",
        "  ('1e20_div_3', 1e20 / 3),",
        "  ('9.999999999999999e20', 9.999999999999999e+20),",
        "  ('1.2345678901234567e20', 1.2345678901234567e+20),",
        "  ('max_safe_int', 9007199254740991),",
        "  ('max_safe_plus_1', 9007199254740992),",
        "  ('max_safe_plus_2_int', 9007199254740993),",
        "  ('twenty_one_nines_int', 999999999999999999999),",
        "  ('1e-5', 1e-5),",
        "  ('1e-7', 1e-7),",
        "  ('neg_zero', -0.0),",
        "  ('one_float', 1.0),",
        "]",
        "ser = {name: mod._serialize_js_json(val, None, 0) for name, val in cases}",
        "canon = {name: mod._canonical_json(val, None) for name, val in cases}",
        "suffixes = ['.fna.gz', '.faa.gz', '.tab.gz', '.sam.gz']",
        "kinds = {sfx: mod._classify_input_kind_by_ext(f'sample{sfx}') for sfx in suffixes}",
        "eligible = {",
        "  sfx: mod._is_eligible_measured_check({",
        "    'kind': 'data',",
        "    'declaredInputs': [f'sample{sfx}'],",
        "    'lastRun': {'inputHashes': {f'sample{sfx}': 'a' * 64}},",
        "  })",
        "  for sfx in suffixes",
        "}",
        "print(json.dumps({'ser': ser, 'canon': canon, 'kinds': kinds, 'eligible': eligible}))",
      ].join("\n");

      const { stdout } = await execFileAsync("python3", ["-c", pyProbe, exported.runAllPath], { encoding: "utf8" });
      const parsed = JSON.parse(stdout) as {
        ser: Record<string, string>;
        canon: Record<string, string>;
        kinds: Record<string, string>;
        eligible: Record<string, boolean>;
      };

      const expectedNode: Record<string, string> = {
        "1e20_div_3": JSON.stringify(1e20 / 3),
        "9.999999999999999e20": JSON.stringify(9.999999999999999e20),
        "1.2345678901234567e20": JSON.stringify(1.2345678901234567e20),
        max_safe_int: JSON.stringify(9007199254740991),
        max_safe_plus_1: JSON.stringify(9007199254740992),
        max_safe_plus_2_int: JSON.stringify(Number("9007199254740993")),
        twenty_one_nines_int: JSON.stringify(Number("999999999999999999999")),
        "1e-5": JSON.stringify(1e-5),
        "1e-7": JSON.stringify(1e-7),
        neg_zero: JSON.stringify(-0.0),
        one_float: JSON.stringify(1.0),
      };

      assert.equal(expectedNode["1e20_div_3"], "33333333333333330000");
      assert.equal(expectedNode["9.999999999999999e20"], "999999999999999900000");
      assert.equal(expectedNode["max_safe_plus_2_int"], "9007199254740992");
      assert.equal(expectedNode["twenty_one_nines_int"], "1e+21");

      for (const [name, expectedStr] of Object.entries(expectedNode)) {
        assert.equal(parsed.ser[name], expectedStr, `_serialize_js_json mismatch for ${name}`);
        assert.equal(parsed.canon[name], expectedStr, `_canonical_json mismatch for ${name}`);
      }

      for (const sfx of [".fna.gz", ".faa.gz", ".tab.gz", ".sam.gz"]) {
        assert.equal(parsed.kinds[sfx], "binary-data", `${sfx} must classify as binary-data`);
        assert.equal(parsed.eligible[sfx], true, `${sfx} must qualify as eligible measured data`);
      }
    } finally {
      await cleanup();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("run_all.py reports clean JSON failure with zero partial writes when replay unexpectedly adds figurePath", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-sweep2-added-fig-"));
  try {
    const now = "2026-12-30T10:15:00Z";
    const projDir = path.join(root, "proj");
    await createProjectFolder(projDir, {
      id: "proj-added-fig",
      title: "Unexpected figurePath regression",
      question: "Does run_all.py fail cleanly in comparison when replay adds figurePath?",
      createdAt: now,
    });
    await mkdir(path.join(projDir, "sources"), { recursive: true });
    await writeFile(path.join(projDir, "sources", "data.csv"), "pid,val\nP1,1\nP2,2\n", "utf8");
    const unit = await extractCsvDataUnit(path.join(projDir, "sources", "data.csv"), {
      sampleIdColumn: "pid",
      sourceFile: "data.csv",
      unitKind: "global",
      cohortIds: ["coh-1"],
    });

    const mkCheck = (id: string): Check => ({
      id,
      kind: "data",
      title: id,
      role: "context",
      verdict: "inconclusive",
      summary: "pending",
      dataUnit: unit,
      declaredInputs: ["data.csv"],
      scriptPath: `checks/${id}/script.py`,
      paramsPath: `checks/${id}/params.json`,
      outDir: `checks/${id}/out`,
      authoredBy: { actor: "scientist" },
      createdAt: now,
    });

    const chkFirst = mkCheck("chk-first");
    const chkSecond = mkCheck("chk-second");
    const baseScript = [
      "import argparse, json, pathlib",
      "p = argparse.ArgumentParser(); p.add_argument('--params', required=True); p.add_argument('--out', required=True); a = p.parse_args()",
      "out = pathlib.Path(a.out); out.mkdir(parents=True, exist_ok=True)",
      "(out / 'result.json').write_text(json.dumps({'verdict': 'supports', 'summary': 'ok', 'metrics': {'n': 2}}, indent=2) + '\\n', encoding='utf-8')",
    ].join("\n") + "\n";

    const p0 = await readProject(projDir);
    await writeProject(projDir, {
      ...p0,
      claims: [
        {
          id: "clm-1",
          text: "Context checks without figures.",
          evidence: [
            { checkId: "chk-first", role: "context" },
            { checkId: "chk-second", role: "context" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      checks: {
        "chk-first": chkFirst,
        "chk-second": chkSecond,
      },
    });
    await writeCheckFiles(projDir, chkFirst, { script: baseScript, params: {} });
    await writeCheckFiles(projDir, chkSecond, { script: baseScript, params: {} });
    await runDataCheck(projDir, "chk-first");
    await runDataCheck(projDir, "chk-second");

    const exportDir = path.join(root, "bundle");
    const exported = await exportReproducibleBundle(projDir, exportDir);

    // Ensure checks/*/out are absent before replay so any Step 5 partial write is immediately observable.
    await rm(path.join(exportDir, "checks", "chk-first", "out"), { recursive: true, force: true });
    await rm(path.join(exportDir, "checks", "chk-second", "out"), { recursive: true, force: true });

    // Modify chk-second's script to unexpectedly emit fig.svg + figurePath while updating its recorded scriptHash
    // so integrity passes and the unexpected figurePath reaches Step 3 comparison.
    const addedFigScript = [
      "import argparse, json, pathlib",
      "p = argparse.ArgumentParser(); p.add_argument('--params', required=True); p.add_argument('--out', required=True); a = p.parse_args()",
      "out = pathlib.Path(a.out); out.mkdir(parents=True, exist_ok=True)",
      "(out / 'fig.svg').write_text('<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"10\" height=\"10\"></svg>\\n', encoding='utf-8')",
      "(out / 'result.json').write_text(json.dumps({'verdict': 'supports', 'summary': 'ok', 'metrics': {'n': 2}, 'figurePath': 'fig.svg'}, indent=2) + '\\n', encoding='utf-8')",
    ].join("\n") + "\n";
    const secondScriptPath = path.join(exportDir, "checks", "chk-second", "script.py");
    await writeFile(secondScriptPath, addedFigScript, "utf8");
    const newScriptHash = await sha256File(secondScriptPath);
    const manifestPath = path.join(exportDir, "expected", "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
      checks: Array<{ id: string; scriptHash?: string }>;
    };
    const secondManifestEntry = manifest.checks.find((c) => c.id === "chk-second")!;
    secondManifestEntry.scriptHash = newScriptHash;
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    const secondCheckJsonPath = path.join(exportDir, "checks", "chk-second", "check.json");
    const secondCheckMeta = JSON.parse(await readFile(secondCheckJsonPath, "utf8")) as {
      lastRun: { scriptHash: string };
    };
    secondCheckMeta.lastRun.scriptHash = newScriptHash;
    await writeFile(secondCheckJsonPath, `${JSON.stringify(secondCheckMeta, null, 2)}\n`, "utf8");

    const replay = await runPythonScript(exported.runAllPath);
    assert.notEqual(replay.exitCode, 0, "run_all.py must exit non-zero when replay adds unexpected figurePath");
    assert.doesNotMatch(replay.stderr, /Traceback|ValueError/i, `run_all.py must not crash with traceback:\n${replay.stderr}`);

    const report = JSON.parse(replay.stdout) as { ok: boolean; errors: string[] };
    assert.equal(report.ok, false);
    assert.ok(
      report.errors.some((e) => /chk-second: figurePath mismatch \(expected None, got 'fig\.svg'\)/i.test(e)),
      `Expected structured figurePath mismatch error, got: ${JSON.stringify(report.errors)}`,
    );

    // Zero partial writes in Step 5 for either check.
    const firstEntries = await readdir(path.join(exportDir, "checks", "chk-first"));
    const secondEntries = await readdir(path.join(exportDir, "checks", "chk-second"));
    assert.equal(firstEntries.includes("out"), false, "chk-first/out must not be written when Step 3 fails");
    assert.equal(secondEntries.includes("out"), false, "chk-second/out must not be written when Step 3 fails");
    assert.equal(secondEntries.includes("replay_result.json"), false, "replay_result.json must not be written");
    assert.equal(secondEntries.includes("replay_out"), false, "replay_out must not be written");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("0-byte declared figure is rejected at check execution time and loudly at bundle export time", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-sweep2-empty-fig-"));
  try {
    const now = "2026-12-30T10:18:00Z";
    const projDir = path.join(root, "proj");
    await createProjectFolder(projDir, {
      id: "proj-empty-fig",
      title: "Empty declared figure regression",
      question: "Are 0-byte declared figures rejected at run time and export time?",
      createdAt: now,
    });
    await mkdir(path.join(projDir, "sources"), { recursive: true });
    await writeFile(path.join(projDir, "sources", "data.csv"), "pid,val\nP1,1\nP2,2\n", "utf8");
    const unit = await extractCsvDataUnit(path.join(projDir, "sources", "data.csv"), {
      sampleIdColumn: "pid",
      sourceFile: "data.csv",
      unitKind: "global",
      cohortIds: ["coh-1"],
    });

    const chk: Check = {
      id: "chk-fig",
      kind: "data",
      title: "Figure check",
      role: "primary",
      verdict: "inconclusive",
      summary: "pending",
      dataUnit: unit,
      declaredInputs: ["data.csv"],
      scriptPath: "checks/chk-fig/script.py",
      paramsPath: "checks/chk-fig/params.json",
      outDir: "checks/chk-fig/out",
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };

    const p0 = await readProject(projDir);
    await writeProject(projDir, {
      ...p0,
      claims: [
        {
          id: "clm-1",
          text: "Primary check produces a non-empty figure.",
          evidence: [{ checkId: "chk-fig", role: "primary" }],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      checks: { "chk-fig": chk },
    });

    // 1. Check execution rejects a 0-byte declared figure cleanly.
    const emptyFigScript = [
      "import argparse, json, pathlib",
      "p = argparse.ArgumentParser(); p.add_argument('--params', required=True); p.add_argument('--out', required=True); a = p.parse_args()",
      "out = pathlib.Path(a.out); out.mkdir(parents=True, exist_ok=True)",
      "(out / 'figure.svg').write_bytes(b'')",
      "(out / 'result.json').write_text(json.dumps({'verdict': 'supports', 'summary': 'ok', 'metrics': {'n': 2}, 'figurePath': 'figure.svg'}, indent=2) + '\\n', encoding='utf-8')",
    ].join("\n") + "\n";
    await writeCheckFiles(projDir, chk, { script: emptyFigScript, params: {} });
    const emptyRun = await runDataCheck(projDir, "chk-fig");
    assert.equal(emptyRun.check.verdict, "failed");
    assert.match(emptyRun.check.summary, /figure\.svg[\s\S]*empty \(0 bytes\)/i);

    // 2. After a valid run, truncating the declared figure to 0 bytes on disk fails export loudly.
    const validFigScript = [
      "import argparse, json, pathlib",
      "p = argparse.ArgumentParser(); p.add_argument('--params', required=True); p.add_argument('--out', required=True); a = p.parse_args()",
      "out = pathlib.Path(a.out); out.mkdir(parents=True, exist_ok=True)",
      "(out / 'figure.svg').write_text('<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"10\" height=\"10\"></svg>\\n', encoding='utf-8')",
      "(out / 'result.json').write_text(json.dumps({'verdict': 'supports', 'summary': 'ok', 'metrics': {'n': 2}, 'figurePath': 'figure.svg'}, indent=2) + '\\n', encoding='utf-8')",
    ].join("\n") + "\n";
    await writeCheckFiles(projDir, chk, { script: validFigScript, params: {} });
    const validRun = await runDataCheck(projDir, "chk-fig");
    assert.equal(validRun.check.verdict, "supports");

    const figOnDisk = path.join(projDir, "checks", "chk-fig", "out", "figure.svg");
    await writeFile(figOnDisk, Buffer.alloc(0));

    await assert.rejects(
      () => exportReproducibleBundle(projDir, path.join(root, "bundle-empty-fig")),
      /chk-fig[\s\S]*figure\.svg[\s\S]*empty \(0 bytes\)/i,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("R9 Should-Fix 2: run_all.py compares canonicalized payload on rewrite path when metrics.seed=9007199254740993 with list-form table", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-r9-rewrite-seed-"));
  try {
    const now = "2026-12-30T11:35:00Z";
    const projDir = path.join(root, "proj");
    await createProjectFolder(projDir, {
      id: "proj-r9-seed",
      title: "Rewrite path large int parity",
      question: "Does run_all.py replay pass when desktop rewrites list-form table with metrics.seed=9007199254740993?",
      createdAt: now,
    });
    await mkdir(path.join(projDir, "sources"), { recursive: true });
    await writeFile(path.join(projDir, "sources", "data.csv"), "pid,val\nP1,1\nP2,2\n", "utf8");
    const unit = await extractCsvDataUnit(path.join(projDir, "sources", "data.csv"), {
      sampleIdColumn: "pid",
      sourceFile: "data.csv",
      unitKind: "global",
      cohortIds: ["coh-1"],
    });

    const chk: Check = {
      id: "chk-seed",
      kind: "data",
      title: "Large seed rewrite check",
      role: "primary",
      verdict: "inconclusive",
      summary: "pending",
      dataUnit: unit,
      declaredInputs: ["data.csv"],
      scriptPath: "checks/chk-seed/script.py",
      paramsPath: "checks/chk-seed/params.json",
      outDir: "checks/chk-seed/out",
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };
    const p0 = await readProject(projDir);
    await writeProject(projDir, {
      ...p0,
      claims: [
        {
          id: "clm-seed",
          text: "Rewrite path normalizes 9007199254740993 consistently.",
          evidence: [{ checkId: "chk-seed", role: "primary" }],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      checks: { "chk-seed": chk },
    });

    const seedScript = [
      "import argparse, json, pathlib",
      "p = argparse.ArgumentParser(); p.add_argument('--params', required=True); p.add_argument('--out', required=True); a = p.parse_args()",
      "out = pathlib.Path(a.out); out.mkdir(parents=True, exist_ok=True)",
      "payload = {'verdict': 'supports', 'summary': 'ok', 'metrics': {'seed': 9007199254740993}, 'table': [{'id': 'A', 'val': 1}]}",
      "(out / 'result.json').write_text(json.dumps(payload) + '\\n', encoding='utf-8')",
    ].join("\n") + "\n";
    await writeCheckFiles(projDir, chk, { script: seedScript, params: {} });
    const runRes = await runDataCheck(projDir, "chk-seed");
    assert.equal(runRes.check.verdict, "supports");

    const exportDir = path.join(root, "bundle");
    const exported = await exportReproducibleBundle(projDir, exportDir);
    const replay = await runPythonScript(exported.runAllPath);
    assert.equal(replay.exitCode, 0, `Rewrite-path replay must pass cleanly:\n${replay.stdout}\n${replay.stderr}`);
    const report = JSON.parse(replay.stdout) as { ok: boolean; errors: string[] };
    assert.equal(report.ok, true);
    assert.deepEqual(report.errors, []);

    const replayedText = await readFile(path.join(exportDir, "checks", "chk-seed", "out", "result.json"), "utf8");
    const expectedText = await readFile(path.join(exportDir, "expected", "chk-seed", "result.json"), "utf8");
    assert.equal(replayedText, expectedText);
    assert.match(replayedText, /"seed": 9007199254740992/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("R9 Should-Fix 5: run_all.py fails when both expectedResultHash & lastRun.resultHash are blank, and fails Replicated when targeted break-it targetCheckRunHash is stale", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-r9-sf5-"));
  try {
    const now = "2026-12-30T11:40:00Z";
    const okScript = [
      "import argparse, json, pathlib",
      "p = argparse.ArgumentParser(); p.add_argument('--params', required=True); p.add_argument('--out', required=True); a = p.parse_args()",
      "out = pathlib.Path(a.out); out.mkdir(parents=True, exist_ok=True)",
      "(out / 'result.json').write_text(json.dumps({'verdict': 'supports', 'summary': 'ok', 'metrics': {'effect': 2.0}}, indent=2) + '\\n', encoding='utf-8')",
    ].join("\n") + "\n";

    const projDir = path.join(root, "proj");
    await createProjectFolder(projDir, {
      id: "proj-r9-sf5",
      title: "R9 SF5 metadata integrity",
      question: "Does run_all.py reject missing baseline hashes and stale targetCheckRunHash?",
      createdAt: now,
    });
    await mkdir(path.join(projDir, "sources"), { recursive: true });
    await writeFile(path.join(projDir, "sources", "a.csv"), "pid,val\nA1,1\nA2,2\n", "utf8");
    await writeFile(path.join(projDir, "sources", "b.csv"), "pid,val\nB1,3\nB2,4\n", "utf8");
    const [hashA, hashB, unitA, unitB] = await Promise.all([
      sha256File(path.join(projDir, "sources", "a.csv")),
      sha256File(path.join(projDir, "sources", "b.csv")),
      extractCsvDataUnit(path.join(projDir, "sources", "a.csv"), {
        sampleIdColumn: "pid",
        sourceFile: "a.csv",
        unitKind: "global",
        cohortIds: ["coh-a"],
      }),
      extractCsvDataUnit(path.join(projDir, "sources", "b.csv"), {
        sampleIdColumn: "pid",
        sourceFile: "b.csv",
        unitKind: "global",
        cohortIds: ["coh-b"],
      }),
    ]);

    const mkChk = (
      id: string,
      role: Check["role"],
      src: string,
      unit: typeof unitA,
      extra?: Partial<Check>,
    ): Check => ({
      id,
      kind: "data",
      title: id,
      role,
      verdict: "inconclusive",
      summary: "pending",
      dataUnit: unit,
      declaredInputs: [src],
      scriptPath: `checks/${id}/script.py`,
      paramsPath: `checks/${id}/params.json`,
      outDir: `checks/${id}/out`,
      authoredBy: { actor: "scientist" },
      createdAt: now,
      ...extra,
    });

    const chkA = mkChk("chk-a", "primary", "a.csv", unitA);
    const chkB = mkChk("chk-b", "replication", "b.csv", unitB);
    const chkBi = mkChk("chk-bi", "break-it", "a.csv", unitA, {
      targetCheckId: "chk-a",
      builtInBreakItKind: "label-permutation",
    });

    const p0 = await readProject(projDir);
    await writeProject(projDir, {
      ...p0,
      requireBreakItForReplication: true,
      sourceSamplingRecords: {
        "a.csv": {
          sourceFile: "a.csv",
          sourceHash: hashA,
          sampledPopulation: "Cohort A",
          sampleIdSystem: "pid",
          sampleIdColumn: "pid",
          cohortId: "coh-a",
          confirmedBy: "scientist",
          confirmedAt: now,
        },
        "b.csv": {
          sourceFile: "b.csv",
          sourceHash: hashB,
          sampledPopulation: "Cohort B",
          sampleIdSystem: "pid",
          sampleIdColumn: "pid",
          cohortId: "coh-b",
          confirmedBy: "scientist",
          confirmedAt: now,
        },
      },
      claims: [
        {
          id: "clm-rep",
          text: "Replicated claim with targeted stress test.",
          evidence: [
            { checkId: "chk-a", role: "primary" },
            { checkId: "chk-b", role: "replication" },
            { checkId: "chk-bi", role: "break-it" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      checks: { "chk-a": chkA, "chk-b": chkB, "chk-bi": chkBi },
    });
    await Promise.all([
      writeCheckFiles(projDir, chkA, { script: okScript, params: {} }),
      writeCheckFiles(projDir, chkB, { script: okScript, params: {} }),
      writeCheckFiles(projDir, chkBi, { script: okScript, params: {} }),
    ]);
    await runDataCheck(projDir, "chk-a");
    await runDataCheck(projDir, "chk-b");
    await runDataCheck(projDir, "chk-bi");

    const exportDir = path.join(root, "bundle");
    const exported = await exportReproducibleBundle(projDir, exportDir);

    // Export always writes non-empty expectedResultHash for every exported data check.
    const manifestPath = path.join(exportDir, "expected", "manifest.json");
    const origManifestText = await readFile(manifestPath, "utf8");
    const manifestObj = JSON.parse(origManifestText) as {
      checks: Array<{ id: string; kind: string; expectedResultHash?: string }>;
      claims: Array<{ id: string; primaryStatus: string }>;
    };
    assert.equal(manifestObj.claims[0]?.primaryStatus, "replicated");
    for (const entry of manifestObj.checks) {
      if (entry.kind === "data") {
        assert.ok(
          typeof entry.expectedResultHash === "string" && entry.expectedResultHash.trim().length === 64,
          `Exported check ${entry.id} must have a 64-char expectedResultHash`,
        );
      }
    }

    // Part 2: Stale / mismatched targetCheckRunHash on targeted break-it (still sharing a.csv!) MUST fail Replicated verification.
    const biJsonPath = path.join(exportDir, "checks", "chk-bi", "check.json");
    const origBiText = await readFile(biJsonPath, "utf8");
    const staleTargetBi = JSON.parse(origBiText) as { targetCheckRunHash?: string };
    assert.ok(typeof staleTargetBi.targetCheckRunHash === "string" && staleTargetBi.targetCheckRunHash.length > 0);
    staleTargetBi.targetCheckRunHash = "0".repeat(64) + ":stale:hash:a.csv=deadbeef";
    await writeFile(biJsonPath, `${JSON.stringify(staleTargetBi, null, 2)}\n`, "utf8");

    const staleTargetReplay = await runPythonScript(exported.runAllPath);
    assert.notEqual(staleTargetReplay.exitCode, 0, "run_all.py must fail Replicated when targetCheckRunHash is stale");
    const staleTargetReport = JSON.parse(staleTargetReplay.stdout) as { ok: boolean; errors: string[] };
    assert.equal(staleTargetReport.ok, false);
    assert.ok(
      staleTargetReport.errors.some((e) => /targetCheckRunHash/i.test(e)),
      `Expected targetCheckRunHash mismatch error, got: ${JSON.stringify(staleTargetReport.errors)}`,
    );
    await writeFile(biJsonPath, origBiText, "utf8");

    // Part 1: Blank/missing expectedResultHash + lastRun.resultHash MUST fail Step 4c loudly with zero partial writes.
    await rm(path.join(exportDir, "checks", "chk-a", "out"), { recursive: true, force: true });
    const chkAJsonPath = path.join(exportDir, "checks", "chk-a", "check.json");
    const origChkAText = await readFile(chkAJsonPath, "utf8");
    const blankChkA = JSON.parse(origChkAText) as { lastRun: { resultHash?: string } };
    blankChkA.lastRun.resultHash = "";
    const blankManifest = JSON.parse(origManifestText) as {
      checks: Array<{ id: string; expectedResultHash?: string }>;
    };
    for (const entry of blankManifest.checks) {
      if (entry.id === "chk-a") {
        entry.expectedResultHash = "";
      }
    }
    // Also align chk-bi.targetCheckRunHash to chk-a's blank-resultHash run hash so Step 4b passes and Step 4c is specifically exercised.
    const alignedBi = JSON.parse(origBiText) as { targetCheckRunHash?: string };
    const origChkAObj = JSON.parse(origChkAText) as { lastRun: { resultHash: string } };
    alignedBi.targetCheckRunHash = alignedBi.targetCheckRunHash!.replace(origChkAObj.lastRun.resultHash, "");
    await Promise.all([
      writeFile(chkAJsonPath, `${JSON.stringify(blankChkA, null, 2)}\n`, "utf8"),
      writeFile(manifestPath, `${JSON.stringify(blankManifest, null, 2)}\n`, "utf8"),
      writeFile(biJsonPath, `${JSON.stringify(alignedBi, null, 2)}\n`, "utf8"),
    ]);

    const blankHashReplay = await runPythonScript(exported.runAllPath);
    assert.notEqual(blankHashReplay.exitCode, 0, "run_all.py Step 4c must fail when both baseline result hashes are blank");
    const blankHashReport = JSON.parse(blankHashReplay.stdout) as {
      ok: boolean;
      errors: string[];
      replicatedClaimsVerified: string[];
    };
    assert.equal(blankHashReport.ok, false);
    assert.deepEqual(
      blankHashReport.replicatedClaimsVerified,
      [],
      "Step 4c blank-hash failure must NOT list any claim under replicatedClaimsVerified",
    );
    assert.ok(
      blankHashReport.errors.some((e) => /missing baseline result hash/i.test(e)),
      `Expected missing baseline result hash error, got: ${JSON.stringify(blankHashReport.errors)}`,
    );
    const chkAEntries = await readdir(path.join(exportDir, "checks", "chk-a"));
    assert.equal(chkAEntries.includes("out"), false, "chk-a/out must not be published when Step 4c fails");

    // Restoring original metadata passes replay cleanly.
    await Promise.all([
      writeFile(chkAJsonPath, origChkAText, "utf8"),
      writeFile(manifestPath, origManifestText, "utf8"),
      writeFile(biJsonPath, origBiText, "utf8"),
    ]);
    const cleanReplay = await runPythonScript(exported.runAllPath);
    assert.equal(cleanReplay.exitCode, 0, `Restored clean replay must pass:\n${cleanReplay.stdout}\n${cleanReplay.stderr}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("R10 Should-Fix 4 & 5: UTF-16 code-unit sort parity in _compute_target_check_run_hash (a.csv, 🧪.txt, Ａ.txt) and stale targeted break-it on inconclusive check blocks Replicated", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-r10-export-"));
  try {
    const now = "2026-12-30T11:55:00Z";
    const okScript = [
      "import argparse, json, pathlib",
      "p = argparse.ArgumentParser(); p.add_argument('--params', required=True); p.add_argument('--out', required=True); a = p.parse_args()",
      "out = pathlib.Path(a.out); out.mkdir(parents=True, exist_ok=True)",
      "(out / 'result.json').write_text(json.dumps({'verdict': 'supports', 'summary': 'ok', 'metrics': {'effect': 2.0}}, indent=2) + '\\n', encoding='utf-8')",
    ].join("\n") + "\n";
    const incScript = [
      "import argparse, json, pathlib",
      "p = argparse.ArgumentParser(); p.add_argument('--params', required=True); p.add_argument('--out', required=True); a = p.parse_args()",
      "out = pathlib.Path(a.out); out.mkdir(parents=True, exist_ok=True)",
      "(out / 'result.json').write_text(json.dumps({'verdict': 'inconclusive', 'summary': 'underpowered', 'metrics': {'effect': 0.1}}, indent=2) + '\\n', encoding='utf-8')",
    ].join("\n") + "\n";

    const projDir = path.join(root, "proj");
    await createProjectFolder(projDir, {
      id: "proj-r10-sf45",
      title: "R10 SF4 & SF5",
      question: "Do UTF-16 targetCheckRunHash sorting and pre-filter target freshness match desktop evaluator?",
      createdAt: now,
    });
    await mkdir(path.join(projDir, "sources"), { recursive: true });
    await writeFile(path.join(projDir, "sources", "a.csv"), "pid,val\nA1,1\nA2,2\n", "utf8");
    await writeFile(path.join(projDir, "sources", "b.csv"), "pid,val\nB1,3\nB2,4\n", "utf8");
    await writeFile(path.join(projDir, "sources", "c.csv"), "pid,val\nC1,5\nC2,6\n", "utf8");
    await writeFile(path.join(projDir, "sources", "🧪.txt"), "supplementary plane note\n", "utf8");
    await writeFile(path.join(projDir, "sources", "Ａ.txt"), "fullwidth latin note\n", "utf8");

    const [hashA, hashB, hashC, hashEmoji, hashFullwidth, unitA, unitB, unitC] = await Promise.all([
      sha256File(path.join(projDir, "sources", "a.csv")),
      sha256File(path.join(projDir, "sources", "b.csv")),
      sha256File(path.join(projDir, "sources", "c.csv")),
      sha256File(path.join(projDir, "sources", "🧪.txt")),
      sha256File(path.join(projDir, "sources", "Ａ.txt")),
      extractCsvDataUnit(path.join(projDir, "sources", "a.csv"), {
        sampleIdColumn: "pid",
        sourceFile: "a.csv",
        unitKind: "global",
        cohortIds: ["coh-a"],
      }),
      extractCsvDataUnit(path.join(projDir, "sources", "b.csv"), {
        sampleIdColumn: "pid",
        sourceFile: "b.csv",
        unitKind: "global",
        cohortIds: ["coh-b"],
      }),
      extractCsvDataUnit(path.join(projDir, "sources", "c.csv"), {
        sampleIdColumn: "pid",
        sourceFile: "c.csv",
        unitKind: "global",
        cohortIds: ["coh-c"],
      }),
    ]);

    const mkChk = (
      id: string,
      role: Check["role"],
      declaredInputs: string[],
      unit: typeof unitA,
      extra?: Partial<Check>,
    ): Check => ({
      id,
      kind: "data",
      title: id,
      role,
      verdict: "inconclusive",
      summary: "pending",
      dataUnit: unit,
      declaredInputs,
      scriptPath: `checks/${id}/script.py`,
      paramsPath: `checks/${id}/params.json`,
      outDir: `checks/${id}/out`,
      authoredBy: { actor: "scientist" },
      createdAt: now,
      ...extra,
    });

    // chk-a declares a.csv, 🧪.txt (U+1F9EA -> UTF-16 0xD83E 0xDDEA), and Ａ.txt (U+FF21 -> UTF-16 0xFF21)
    // so JS UTF-16 order is a.csv < 🧪.txt < Ａ.txt (whereas Python default code-point sort puts Ａ.txt before 🧪.txt!).
    const chkA = mkChk(
      "chk-a",
      "primary",
      ["a.csv", "🧪.txt", "Ａ.txt"],
      { ...unitA, inputHashes: [hashA, hashEmoji, hashFullwidth] },
    );
    const chkB = mkChk("chk-b", "replication", ["b.csv"], unitB);
    const chkC = mkChk("chk-c", "replication", ["c.csv"], unitC);
    const chkBiA = mkChk("chk-bi-a", "break-it", ["a.csv"], unitA, {
      targetCheckId: "chk-a",
      builtInBreakItKind: "label-permutation",
    });
    const chkBiC = mkChk("chk-bi-c", "break-it", ["c.csv"], unitC, {
      targetCheckId: "chk-c",
      builtInBreakItKind: "duplicate-rows",
    });

    const p0 = await readProject(projDir);
    await writeProject(projDir, {
      ...p0,
      requireBreakItForReplication: true,
      sourceSamplingRecords: {
        "a.csv": {
          sourceFile: "a.csv",
          sourceHash: hashA,
          sampledPopulation: "Cohort A",
          sampleIdSystem: "pid",
          sampleIdColumn: "pid",
          cohortId: "coh-a",
          confirmedBy: "scientist",
          confirmedAt: now,
        },
        "b.csv": {
          sourceFile: "b.csv",
          sourceHash: hashB,
          sampledPopulation: "Cohort B",
          sampleIdSystem: "pid",
          sampleIdColumn: "pid",
          cohortId: "coh-b",
          confirmedBy: "scientist",
          confirmedAt: now,
        },
        "c.csv": {
          sourceFile: "c.csv",
          sourceHash: hashC,
          sampledPopulation: "Cohort C",
          sampleIdSystem: "pid",
          sampleIdColumn: "pid",
          cohortId: "coh-c",
          confirmedBy: "scientist",
          confirmedAt: now,
        },
      },
      claims: [
        {
          id: "clm-rep",
          text: "Replicated claim with Unicode inputs and second stress test on inconclusive check C.",
          evidence: [
            { checkId: "chk-a", role: "primary" },
            { checkId: "chk-b", role: "replication" },
            { checkId: "chk-c", role: "replication" },
            { checkId: "chk-bi-a", role: "break-it" },
            { checkId: "chk-bi-c", role: "break-it" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      checks: {
        "chk-a": chkA,
        "chk-b": chkB,
        "chk-c": chkC,
        "chk-bi-a": chkBiA,
        "chk-bi-c": chkBiC,
      },
    });
    await Promise.all([
      writeCheckFiles(projDir, chkA, { script: okScript, params: {} }),
      writeCheckFiles(projDir, chkB, { script: okScript, params: {} }),
      writeCheckFiles(projDir, chkC, { script: incScript, params: {} }),
      writeCheckFiles(projDir, chkBiA, { script: okScript, params: {} }),
      writeCheckFiles(projDir, chkBiC, { script: okScript, params: {} }),
    ]);
    await runDataCheck(projDir, "chk-a");
    await runDataCheck(projDir, "chk-b");
    await runDataCheck(projDir, "chk-c");
    await runDataCheck(projDir, "chk-bi-a");
    await runDataCheck(projDir, "chk-bi-c");

    const loaded = await readProject(projDir);
    const jsRunHashA = computeTargetCheckRunHash(loaded.checks["chk-a"]);
    assert.ok(typeof jsRunHashA === "string" && jsRunHashA.length > 0);
    assert.equal(loaded.checks["chk-bi-a"]?.targetCheckRunHash, jsRunHashA);
    // Verify JS UTF-16 order placed 🧪.txt BEFORE Ａ.txt.
    assert.ok(jsRunHashA.indexOf("a.csv=") < jsRunHashA.indexOf("🧪.txt="));
    assert.ok(jsRunHashA.indexOf("🧪.txt=") < jsRunHashA.indexOf("Ａ.txt="));

    const exportDir = path.join(root, "bundle");
    const exported = await exportReproducibleBundle(projDir, exportDir);

    // Part 1 (SF4): Clean replay MUST pass — proving Python _compute_target_check_run_hash produces
    // the exact same UTF-16-sorted hash as JS computeTargetCheckRunHash (and verify directly in Python too!).
    const cleanReplay = await runPythonScript(exported.runAllPath);
    assert.equal(cleanReplay.exitCode, 0, `UTF-16 targetCheckRunHash clean replay failed:\n${cleanReplay.stdout}\n${cleanReplay.stderr}`);
    const cleanReport = JSON.parse(cleanReplay.stdout) as { ok: boolean; replicatedClaimsVerified: string[] };
    assert.equal(cleanReport.ok, true);
    assert.deepEqual(cleanReport.replicatedClaimsVerified, ["clm-rep"]);

    // Also directly verify Python's UTF-16-BE sort matches JS computeTargetCheckRunHash string identically.
    const chkAExported = await readFile(path.join(exportDir, "checks", "chk-a", "check.json"), "utf8");
    const pyCheck = await execFileAsync(
      "python3",
      [
        "-c",
        [
          "import hashlib, json, sys",
          "chk = json.loads(sys.argv[1])",
          "lr = chk['lastRun']",
          "entries = sorted(((k.strip(), v.strip()) for k, v in lr['inputHashes'].items() if k.strip() and v.strip()), key=lambda item: item[0].encode('utf-16-be'))",
          "h = f\"{lr['scriptHash']}:{lr['paramsHash']}:{lr['resultHash']}:{','.join(f'{k}={v}' for k, v in entries)}\"",
          "print(json.dumps({'runHash': h, 'sha256': hashlib.sha256(h.encode('utf-8')).hexdigest()}))",
        ].join("\n"),
        chkAExported,
      ],
      { encoding: "utf8" },
    );
    const pyParsed = JSON.parse(pyCheck.stdout) as { runHash: string; sha256: string };
    assert.equal(pyParsed.runHash, jsRunHashA);
    const { createHash } = await import("node:crypto");
    assert.equal(pyParsed.sha256, createHash("sha256").update(jsRunHashA, "utf8").digest("hex"));

    // Part 2 (SF5): Make chk-bi-c (which targets inconclusive chk-c) stale while chk-bi-a (targeting supporting chk-a)
    // remains fresh -> run_all.py MUST reject Replicated, matching desktop evaluator.ts!
    const biCJsonPath = path.join(exportDir, "checks", "chk-bi-c", "check.json");
    const origBiCText = await readFile(biCJsonPath, "utf8");
    const staleBiC = JSON.parse(origBiCText) as { targetCheckRunHash?: string };
    staleBiC.targetCheckRunHash = "0".repeat(64) + ":stale-c:hash:c.csv=deadbeef";
    await writeFile(biCJsonPath, `${JSON.stringify(staleBiC, null, 2)}\n`, "utf8");

    const staleBiCReplay = await runPythonScript(exported.runAllPath);
    assert.notEqual(
      staleBiCReplay.exitCode,
      0,
      "run_all.py must reject Replicated when a targeted break-it on inconclusive check C has stale targetCheckRunHash",
    );
    const staleBiCReport = JSON.parse(staleBiCReplay.stdout) as {
      ok: boolean;
      errors: string[];
      replicatedClaimsVerified: string[];
    };
    assert.equal(staleBiCReport.ok, false);
    assert.deepEqual(staleBiCReport.replicatedClaimsVerified, []);
    assert.ok(
      staleBiCReport.errors.some((e) => /chk-bi-c/.test(e) && /stale target metadata/i.test(e) && /targetCheckRunHash/i.test(e)),
      `Expected stale target metadata error naming chk-bi-c, got: ${JSON.stringify(staleBiCReport.errors)}`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("R11 Standards 3: shared _validate_targeted_check_freshness rejects stale targetCheckRunHash on control check with control check ID and clear stale target metadata message", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-r11-stale-control-"));
  try {
    const projDir = path.join(root, "proj");
    const now = "2026-12-30T12:00:00.000Z";
    await createProjectFolder(projDir, {
      id: "proj-r11-stale-ctrl",
      title: "R11 Stale Control Target Metadata",
      question: "Does run_all.py name a stale targeted control check clearly?",
      createdAt: now,
    });
    await mkdir(path.join(projDir, "sources"), { recursive: true });

    const csvA = "pid,group,val\nA1,ctrl,1.0\nA2,treat,4.0\n";
    const csvB = "pid,group,val\nB1,ctrl,1.2\nB2,treat,4.3\n";
    await writeFile(path.join(projDir, "sources", "a.csv"), csvA, "utf8");
    await writeFile(path.join(projDir, "sources", "b.csv"), csvB, "utf8");

    const [hashA, hashB, unitA, unitB] = await Promise.all([
      sha256File(path.join(projDir, "sources", "a.csv")),
      sha256File(path.join(projDir, "sources", "b.csv")),
      extractCsvDataUnit(path.join(projDir, "sources", "a.csv"), {
        sampleIdColumn: "pid",
        sourceFile: "a.csv",
        unitKind: "global",
        cohortIds: ["coh-a"],
      }),
      extractCsvDataUnit(path.join(projDir, "sources", "b.csv"), {
        sampleIdColumn: "pid",
        sourceFile: "b.csv",
        unitKind: "global",
        cohortIds: ["coh-b"],
      }),
    ]);

    const okScript = [
      "import argparse, json, pathlib",
      "ap = argparse.ArgumentParser()",
      "ap.add_argument('--params', required=True)",
      "ap.add_argument('--out', required=True)",
      "args = ap.parse_args()",
      "out = pathlib.Path(args.out)",
      "out.mkdir(parents=True, exist_ok=True)",
      "(out / 'result.json').write_text(json.dumps({'verdict': 'supports', 'summary': 'ok', 'metrics': {'delta': 3.0}}), encoding='utf-8')",
      "",
    ].join("\n");

    const mkChk = (
      id: string,
      role: Check["role"],
      declaredInputs: string[],
      unit: typeof unitA,
      extra?: Partial<Check>,
    ): Check => ({
      id,
      kind: "data",
      title: id,
      role,
      verdict: "inconclusive",
      summary: "pending",
      dataUnit: unit,
      declaredInputs,
      scriptPath: `checks/${id}/script.py`,
      paramsPath: `checks/${id}/params.json`,
      outDir: `checks/${id}/out`,
      authoredBy: { actor: "scientist" },
      createdAt: now,
      ...extra,
    });

    const chkA = mkChk("chk-a", "primary", ["a.csv"], unitA);
    const chkB = mkChk("chk-b", "replication", ["b.csv"], unitB);
    const chkCtrlA = mkChk("chk-ctrl-a", "control", ["a.csv"], unitA, { targetCheckId: "chk-a" });
    const chkBiA = mkChk("chk-bi-a", "break-it", ["a.csv"], unitA, {
      targetCheckId: "chk-a",
      builtInBreakItKind: "label-permutation",
    });

    const p0 = await readProject(projDir);
    await writeProject(projDir, {
      ...p0,
      requireBreakItForReplication: true,
      sourceSamplingRecords: {
        "a.csv": {
          sourceFile: "a.csv",
          sourceHash: hashA,
          sampledPopulation: "Cohort A",
          sampleIdSystem: "pid",
          sampleIdColumn: "pid",
          cohortId: "coh-a",
          confirmedBy: "scientist",
          confirmedAt: now,
        },
        "b.csv": {
          sourceFile: "b.csv",
          sourceHash: hashB,
          sampledPopulation: "Cohort B",
          sampleIdSystem: "pid",
          sampleIdColumn: "pid",
          cohortId: "coh-b",
          confirmedBy: "scientist",
          confirmedAt: now,
        },
      },
      claims: [
        {
          id: "clm-ctrl",
          text: "Replicated claim guarded by a targeted control check.",
          evidence: [
            { checkId: "chk-a", role: "primary" },
            { checkId: "chk-b", role: "replication" },
            { checkId: "chk-ctrl-a", role: "control" },
            { checkId: "chk-bi-a", role: "break-it" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      checks: {
        "chk-a": chkA,
        "chk-b": chkB,
        "chk-ctrl-a": chkCtrlA,
        "chk-bi-a": chkBiA,
      },
    });

    await Promise.all([
      writeCheckFiles(projDir, chkA, { script: okScript, params: {} }),
      writeCheckFiles(projDir, chkB, { script: okScript, params: {} }),
      writeCheckFiles(projDir, chkCtrlA, { script: okScript, params: {} }),
      writeCheckFiles(projDir, chkBiA, { script: okScript, params: {} }),
    ]);

    await runDataCheck(projDir, "chk-a");
    await runDataCheck(projDir, "chk-b");
    await runDataCheck(projDir, "chk-ctrl-a");
    await runDataCheck(projDir, "chk-bi-a");

    const exportDir = path.join(root, "bundle");
    const exported = await exportReproducibleBundle(projDir, exportDir);

    const cleanReplay = await runPythonScript(exported.runAllPath);
    assert.equal(cleanReplay.exitCode, 0, `Clean replay failed:\n${cleanReplay.stdout}\n${cleanReplay.stderr}`);
    const cleanReport = JSON.parse(cleanReplay.stdout) as { ok: boolean; replicatedClaimsVerified: string[] };
    assert.equal(cleanReport.ok, true);
    assert.deepEqual(cleanReport.replicatedClaimsVerified, ["clm-ctrl"]);

    // Tamper chk-ctrl-a.targetCheckRunHash to be stale -> must fail and name chk-ctrl-a + stale target metadata.
    const ctrlJsonPath = path.join(exportDir, "checks", "chk-ctrl-a", "check.json");
    const staleCtrl = JSON.parse(await readFile(ctrlJsonPath, "utf8")) as { targetCheckRunHash?: string };
    assert.ok(typeof staleCtrl.targetCheckRunHash === "string" && staleCtrl.targetCheckRunHash.length > 0);
    staleCtrl.targetCheckRunHash = "0".repeat(64) + ":stale-ctrl:hash:a.csv=deadbeef";
    await writeFile(ctrlJsonPath, `${JSON.stringify(staleCtrl, null, 2)}\n`, "utf8");

    const staleCtrlReplay = await runPythonScript(exported.runAllPath);
    assert.notEqual(
      staleCtrlReplay.exitCode,
      0,
      "run_all.py must reject Replicated when a targeted control check has stale targetCheckRunHash",
    );
    const staleCtrlReport = JSON.parse(staleCtrlReplay.stdout) as {
      ok: boolean;
      errors: string[];
      replicatedClaimsVerified: string[];
    };
    assert.equal(staleCtrlReport.ok, false);
    assert.deepEqual(staleCtrlReport.replicatedClaimsVerified, []);
    assert.ok(
      staleCtrlReport.errors.some(
        (e) => /chk-ctrl-a/.test(e) && /control/i.test(e) && /stale target metadata/i.test(e) && /targetCheckRunHash/i.test(e),
      ),
      `Expected stale target metadata error naming control check chk-ctrl-a, got: ${JSON.stringify(staleCtrlReport.errors)}`,
    );

    // R12 Standards #1: Omit chk-a.lastRun.resultHash while expected/manifest.json retains valid expectedResultHash.
    // Step 4c baseline check passes via manifest expectedResultHash, and Step 4d MUST fall back to that validated
    // manifest expectedResultHash so stale control AND stale break-it checks are STILL caught (and valid ones pass).
    const origCtrlText = JSON.stringify(
      { ...staleCtrl, targetCheckRunHash: computeTargetCheckRunHash((await readProject(projDir)).checks["chk-a"]!) },
      null,
      2,
    );
    const biJsonPath = path.join(exportDir, "checks", "chk-bi-a", "check.json");
    const origBiText = await readFile(biJsonPath, "utf8");
    const chkAJsonPath = path.join(exportDir, "checks", "chk-a", "check.json");
    const origChkAText = await readFile(chkAJsonPath, "utf8");
    const chkANoResultHash = JSON.parse(origChkAText) as { lastRun?: Record<string, unknown> };
    delete chkANoResultHash.lastRun?.resultHash;
    await writeFile(chkAJsonPath, `${JSON.stringify(chkANoResultHash, null, 2)}\n`, "utf8");

    // 1a. Stale control check with omitted target lastRun.resultHash -> MUST fail and reject Replicated.
    const staleCtrlNoResReplay = await runPythonScript(exported.runAllPath);
    assert.notEqual(
      staleCtrlNoResReplay.exitCode,
      0,
      "run_all.py must catch stale control targetCheckRunHash even when target lastRun.resultHash is omitted",
    );
    const staleCtrlNoResReport = JSON.parse(staleCtrlNoResReplay.stdout) as {
      ok: boolean;
      errors: string[];
      replicatedClaimsVerified: string[];
    };
    assert.equal(staleCtrlNoResReport.ok, false);
    assert.deepEqual(staleCtrlNoResReport.replicatedClaimsVerified, []);
    assert.ok(
      staleCtrlNoResReport.errors.some(
        (e) => /chk-ctrl-a/.test(e) && /control/i.test(e) && /stale target metadata/i.test(e),
      ),
      `Expected stale control error when target lastRun.resultHash omitted, got: ${JSON.stringify(staleCtrlNoResReport.errors)}`,
    );

    // 1b. Restore valid control check, tamper break-it targetCheckRunHash -> MUST fail and reject Replicated.
    await writeFile(ctrlJsonPath, `${origCtrlText}\n`, "utf8");
    const staleBi = JSON.parse(origBiText) as { targetCheckRunHash?: string };
    staleBi.targetCheckRunHash = "0".repeat(64) + ":stale-bi:hash:a.csv=deadbeef";
    await writeFile(biJsonPath, `${JSON.stringify(staleBi, null, 2)}\n`, "utf8");

    const staleBiNoResReplay = await runPythonScript(exported.runAllPath);
    assert.notEqual(
      staleBiNoResReplay.exitCode,
      0,
      "run_all.py must catch stale break-it targetCheckRunHash even when target lastRun.resultHash is omitted",
    );
    const staleBiNoResReport = JSON.parse(staleBiNoResReplay.stdout) as {
      ok: boolean;
      errors: string[];
      replicatedClaimsVerified: string[];
    };
    assert.equal(staleBiNoResReport.ok, false);
    assert.deepEqual(staleBiNoResReport.replicatedClaimsVerified, []);
    assert.ok(
      staleBiNoResReport.errors.some(
        (e) => /chk-bi-a/.test(e) && /break-it/i.test(e) && /stale target metadata/i.test(e),
      ),
      `Expected stale break-it error when target lastRun.resultHash omitted, got: ${JSON.stringify(staleBiNoResReport.errors)}`,
    );

    // 1c. Restore valid break-it check with omitted target lastRun.resultHash -> manifest fallback matches exact run hash and succeeds.
    await writeFile(biJsonPath, origBiText, "utf8");
    const validNoResReplay = await runPythonScript(exported.runAllPath);
    assert.equal(
      validNoResReplay.exitCode,
      0,
      `Clean replay with manifest expectedResultHash fallback failed:\n${validNoResReplay.stdout}\n${validNoResReplay.stderr}`,
    );
    const validNoResReport = JSON.parse(validNoResReplay.stdout) as { ok: boolean; replicatedClaimsVerified: string[] };
    assert.equal(validNoResReport.ok, true);
    assert.deepEqual(validNoResReport.replicatedClaimsVerified, ["clm-ctrl"]);

    // 1d. Unverifiable target metadata (target kind=="data" check lacks scriptHash):
    //     directly verify _verify_replicated_claims emits explicit "unverifiable target check metadata"
    //     for BOTH control AND break-it checks and never silently returns True, and full run_all.py also rejects.
    const pythonCmd = process.platform === "win32" ? "python" : "python3";
    const pyCheck = await execFileAsync(pythonCmd, [
      "-c",
      [
        "import importlib.util, json, pathlib, sys",
        "bundle = pathlib.Path(sys.argv[1])",
        "spec = importlib.util.spec_from_file_location('run_all_mod', str(bundle / 'run_all.py'))",
        "mod = importlib.util.module_from_spec(spec)",
        "spec.loader.exec_module(mod)",
        "project_meta = json.loads((bundle / 'project.json').read_text(encoding='utf-8'))",
        "claims = json.loads((bundle / 'claims.json').read_text(encoding='utf-8'))['claims']",
        "manifest = json.loads((bundle / 'expected' / 'manifest.json').read_text(encoding='utf-8'))",
        "manifest_claims = {c['id']: c for c in manifest['claims']}",
        "checks = {}",
        "verdicts = {}",
        "reproduced = {}",
        "fps = {}",
        "baseline = {}",
        "verified_sources = {}",
        "for entry in manifest['checks']:",
        "    cid = entry['id']",
        "    chk = json.loads((bundle / 'checks' / cid / 'check.json').read_text(encoding='utf-8'))",
        "    checks[cid] = chk",
        "    verdicts[cid] = entry['verdict']",
        "    reproduced[cid] = json.loads((bundle / 'expected' / cid / 'result.json').read_text(encoding='utf-8'))",
        "    baseline[cid] = entry['expectedResultHash']",
        "    fp_path = bundle / 'checks' / cid / 'row-fingerprints.json'",
        "    if fp_path.is_file(): fps[cid] = json.loads(fp_path.read_text(encoding='utf-8'))",
        "    for src, h in (chk.get('lastRun') or {}).get('inputHashes', {}).items(): verified_sources[src] = h",
        "checks['chk-a']['lastRun'].pop('scriptHash', None)",
        "rep_ok, rep_errs = mod._verify_replicated_claims(project_meta, claims, manifest_claims, checks, fps, verdicts, verified_sources, reproduced, baseline)",
        "print(json.dumps({'replicatedClaimsVerified': rep_ok, 'errors': rep_errs}))",
      ].join("\n"),
      exportDir,
    ]);
    const unverifiableDirect = JSON.parse(pyCheck.stdout) as {
      replicatedClaimsVerified: string[];
      errors: string[];
    };
    assert.deepEqual(unverifiableDirect.replicatedClaimsVerified, []);
    assert.ok(
      unverifiableDirect.errors.some(
        (e) => /chk-ctrl-a/.test(e) && /control/i.test(e) && /unverifiable target check metadata/i.test(e),
      ),
      `Expected unverifiable target check metadata error for control check chk-ctrl-a, got: ${JSON.stringify(unverifiableDirect.errors)}`,
    );
    assert.ok(
      unverifiableDirect.errors.some(
        (e) => /chk-bi-a/.test(e) && /break-it/i.test(e) && /unverifiable target check metadata/i.test(e),
      ),
      `Expected unverifiable target check metadata error for break-it check chk-bi-a, got: ${JSON.stringify(unverifiableDirect.errors)}`,
    );

    const chkANoScriptHash = JSON.parse(origChkAText) as { lastRun?: Record<string, unknown> };
    delete chkANoScriptHash.lastRun?.scriptHash;
    await writeFile(chkAJsonPath, `${JSON.stringify(chkANoScriptHash, null, 2)}\n`, "utf8");
    const missingScriptHashReplay = await runPythonScript(exported.runAllPath);
    assert.notEqual(missingScriptHashReplay.exitCode, 0, "run_all.py must fail when target check lacks lastRun.scriptHash");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Fable Should-Fix: non-embedded PDF figure displays expected/<id>/<fig> in DRAFT.html and replay stages out/ atomically before replacing existing outputs", async () => {
  const pdfScript = [
    "import argparse, json, os",
    "p = argparse.ArgumentParser()",
    "p.add_argument('--params', required=True)",
    "p.add_argument('--out', required=True)",
    "a = p.parse_args()",
    "os.makedirs(a.out, exist_ok=True)",
    "with open(os.path.join(a.out, 'plot.pdf'), 'wb') as f:",
    "    f.write(b'%PDF-1.4\\n% minimal pdf figure\\n%%EOF\\n')",
    "with open(os.path.join(a.out, 'result.json'), 'w', encoding='utf-8') as f:",
    "    json.dump({'verdict': 'supports', 'summary': 'PDF figure check passed.', 'metrics': {'wt_rise_pct': 19.0}, 'table': {'keyColumn': 'strain', 'columns': ['strain', 'delta_pct'], 'rows': [{'strain': 'wild-type', 'delta_pct': 19.0}]}, 'figurePath': 'plot.pdf'}, f)",
    "",
  ].join("\n");
  const { projectDir, cleanup } = await createSampleWorkspace({
    script: pdfScript,
    params: { input_file: "growth-rates.csv" },
  });
  const exportRoot = await mkdtemp(path.join(tmpdir(), "deep-dive-fable-pdf-export-"));
  try {
    const run = await runDataCheck(projectDir, "chk-primary");
    assert.equal(run.check.verdict, "supports");
    const exportDir = path.join(exportRoot, "exported-pdf-fig");
    const exported = await exportReproducibleBundle(projectDir, exportDir);
    const html = await readFile(path.join(exportDir, "DRAFT.html"), "utf8");
    assert.ok(
      html.includes("Figure file: <code>expected/chk-primary/plot.pdf</code> (not embedded)"),
      "Non-embedded PDF figure placeholder in fresh bundle DRAFT.html must point to expected/chk-primary/plot.pdf",
    );

    // First replay succeeds and populates checks/chk-primary/out/plot.pdf and result.json.
    const firstReplay = await runPythonScript(exported.runAllPath);
    assert.equal(firstReplay.exitCode, 0, `Initial replay failed: ${firstReplay.stderr}`);
    const outResultPath = path.join(exportDir, "checks/chk-primary/out/result.json");
    const outPdfPath = path.join(exportDir, "checks/chk-primary/out/plot.pdf");
    const origOutResult = await readFile(outResultPath, "utf8");
    const origOutPdf = await readFile(outPdfPath);

    // Mutate expected/chk-primary/plot.pdf away while script drifts its PDF bytes -> _publish_check_output must fail BEFORE wiping out/!
    await rm(path.join(exportDir, "expected/chk-primary/plot.pdf"));
    const pythonCmd = process.platform === "win32" ? "python" : "python3";
    const pyCheck = await execFileAsync(pythonCmd, [
      "-c",
      [
        "import importlib.util, json, pathlib, sys, tempfile",
        "bundle = pathlib.Path(sys.argv[1])",
        "spec = importlib.util.spec_from_file_location('run_all', str(bundle / 'run_all.py'))",
        "mod = importlib.util.module_from_spec(spec)",
        "spec.loader.exec_module(mod)",
        "manifest = json.loads((bundle / 'expected' / 'manifest.json').read_text(encoding='utf-8'))",
        "entry = next(c for c in manifest['checks'] if c['id'] == 'chk-primary')",
        "check_meta = json.loads((bundle / 'checks' / 'chk-primary' / 'check.json').read_text(encoding='utf-8'))",
        "actual_payload = json.loads((bundle / 'expected' / 'chk-primary' / 'result.json').read_text(encoding='utf-8'))",
        "with tempfile.TemporaryDirectory() as td:",
        "    actual_dir = pathlib.Path(td)",
        "    (actual_dir / 'result.json').write_bytes((bundle / 'expected' / 'chk-primary' / 'result.json').read_bytes() + b'\\n')",
        "    (actual_dir / 'plot.pdf').write_bytes(b'%PDF-1.4\\n% drifted pdf\\n%%EOF\\n')",
        "    try:",
        "        mod._publish_check_output(",
        "            'chk-primary',",
        "            bundle / 'checks' / 'chk-primary' / 'out',",
        "            actual_dir,",
        "            actual_payload,",
        "            bundle / 'expected' / 'chk-primary' / 'result.json',",
        "            entry['expectedResultHash'],",
        "            'plot.pdf',",
        "            bundle / 'expected' / 'chk-primary' / 'plot.pdf',",
        "            '',",
        "            bundle / 'checks' / 'chk-primary' / 'replay_result.json',",
        "            bundle / 'checks' / 'chk-primary' / 'replay_out',",
        "        )",
        "        print('UNEXPECTED_SUCCESS')",
        "    except ValueError as e:",
        "        print('EXPECTED_ERROR:', str(e))",
      ].join("\n"),
      exportDir,
    ]);
    assert.match(pyCheck.stdout, /EXPECTED_ERROR:/);
    assert.equal(await readFile(outResultPath, "utf8"), origOutResult, "Existing out/result.json must survive failed publish");
    assert.deepEqual(await readFile(outPdfPath), origOutPdf, "Existing out/plot.pdf must survive failed publish");
  } finally {
    await rm(exportRoot, { recursive: true, force: true });
    await cleanup();
  }
});
