import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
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
import { evaluateCheckFreshness, evaluateProject } from "../../src/v2/evaluator.ts";
import { exportReproducibleBundle } from "../../src/v2/export-runner.ts";
import { REQUIREMENTS_LOCK_FILE, resolveRequirementsLockPath } from "../../src/v2/python-env.ts";
import {
  createProjectFolder,
  readCheckParams,
  readOnDiskCheckHashes,
  readProject,
  sha256File,
  validateCheckEnvironmentSpec,
  writeCheckFiles,
  writeProject,
} from "../../src/v2/store.ts";
import type { Check, Claim } from "../../src/v2/types.ts";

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
    assert.equal(second.check.lastRun?.exitCode, 0);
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
    assert.deepEqual(exported.exportedSources, [
      "growth-rates.csv",
      "kx417-paper.pdf",
      "parent-supplement.pdf",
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
      "parent-supplement.pdf",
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

    // 2b. Mutate upstream lineage source (parent-supplement.pdf) -> run_all.py MUST fail non-zero!
    const parentPdfPath = path.join(exportDir, "sources", "parent-supplement.pdf");
    const originalParentPdf = await readFile(parentPdfPath, "utf8");
    await writeFile(parentPdfPath, `${originalParentPdf}tampered\n`, "utf8");
    const mutatedParentRun = await runPythonScript(exported.runAllPath);
    assert.notEqual(mutatedParentRun.exitCode, 0);
    const mutatedParentReport = JSON.parse(mutatedParentRun.stdout) as { ok: boolean; errors: string[] };
    assert.equal(mutatedParentReport.ok, false);
    assert.ok(mutatedParentReport.errors.some((e) => e.includes("parent-supplement.pdf")));
    await writeFile(parentPdfPath, originalParentPdf, "utf8");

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
    // Mixed tabular + non-tabular check: stale unitIds and stale fingerprints are cleared,
    // fresh CSV fingerprints are extracted for overlap detection, and rowFingerprintsTruncated
    // is marked true so the uninspected non-tabular input can never be treated as disjoint.
    assert.deepEqual(multiRun.check.dataUnit.unitIds, []);
    assert.equal(multiRun.check.dataUnit.rowFingerprintCounts["stale-fp"], undefined);
    assert.equal(Object.keys(multiRun.check.dataUnit.rowFingerprintCounts).length, 6);
    assert.equal(multiRun.check.dataUnit.rowFingerprintsTruncated, true);
    assert.equal(multiRun.check.dataUnit.inputHashes.length, 2);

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

    // 2. Perturb expected auroc within verifyTolerance (0.812 -> 0.825, diff 0.013 <= 0.02, both format to 0.8)
    // and perturb large_scale within relative tolerance 1e-6 * 1e9 = 1000 (1e9 -> 1e9 + 500): MUST PASS!
    const expectedPath = path.join(exportDir, "expected/chk-stochastic/result.json");
    const origExpectedText = await readFile(expectedPath, "utf8");
    const withinTol = JSON.parse(origExpectedText) as { metrics: Record<string, number | string> };
    withinTol.metrics.auroc = 0.825;
    withinTol.metrics.large_scale = 1e9 + 500;
    await writeFile(expectedPath, `${JSON.stringify(withinTol, null, 2)}\n`, "utf8");

    const withinTolReplay = await runPythonScript(exported.runAllPath);
    assert.equal(
      withinTolReplay.exitCode,
      0,
      `run_all.py should accept drift within verifyTolerance & relative tolerance:\nstdout=${withinTolReplay.stdout}\nstderr=${withinTolReplay.stderr}`,
    );

    // 3. Perturb expected auroc OUTSIDE verifyTolerance (0.812 -> 0.845, diff 0.033 > 0.02): MUST FAIL!
    const outsideTol = JSON.parse(origExpectedText) as { metrics: Record<string, number | string> };
    outsideTol.metrics.auroc = 0.845;
    await writeFile(expectedPath, `${JSON.stringify(outsideTol, null, 2)}\n`, "utf8");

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

    // 6. .3f rendered claim binding drift (0.812 -> 0.825, diff 0.013 <= 0.02) AND details.device drift ("mps" -> "cpu") PASSES!
    const stochExpectedPath = path.join(exportDir, "expected/chk-stoch/result.json");
    const origStochExpected = await readFile(stochExpectedPath, "utf8");
    const driftedStoch = JSON.parse(origStochExpected) as {
      metrics: { auroc: number };
      intervals: { score: { low: number; high: number } };
      details: { device: string; epochs: number };
    };
    driftedStoch.metrics.auroc = 0.812;
    driftedStoch.details.device = "mps";
    await writeFile(stochExpectedPath, `${JSON.stringify(driftedStoch, null, 2)}\n`, "utf8");

    const driftedManifest = JSON.parse(origManifestText) as typeof manifest;
    driftedManifest.claims[0]!.renderedText = "Model achieves AUROC 0.812 across 1863617 reads.";
    driftedManifest.claims[0]!.bindings[0]!.formatted = "0.812";
    await writeFile(manifestPath, `${JSON.stringify(driftedManifest, null, 2)}\n`, "utf8");

    const withinTolReplay = await runPythonScript(exported.runAllPath, customPyArgs);
    assert.equal(
      withinTolReplay.exitCode,
      0,
      `Expected .3f drift within verifyTolerance + details.device drift to pass:\nstdout=${withinTolReplay.stdout}\nstderr=${withinTolReplay.stderr}`,
    );

    // 6b. Non-device details drift (epochs 5 -> 6) MUST still FAIL even when verifyTolerance is set!
    const badDetailsStoch = JSON.parse(origStochExpected) as typeof driftedStoch;
    badDetailsStoch.details.epochs = 6;
    await writeFile(stochExpectedPath, `${JSON.stringify(badDetailsStoch, null, 2)}\n`, "utf8");
    await writeFile(manifestPath, origManifestText, "utf8");
    const badDetailsReplay = await runPythonScript(exported.runAllPath, customPyArgs);
    assert.notEqual(badDetailsReplay.exitCode, 0);
    assert.match(badDetailsReplay.stdout, /details\['epochs'\]/);

    // 6c. Static claim text tampering in manifest MUST still FAIL even when check has verifyTolerance!
    await writeFile(stochExpectedPath, origStochExpected, "utf8");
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
    const crossedBoundaryStoch = JSON.parse(origStochExpected) as typeof driftedStoch;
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
