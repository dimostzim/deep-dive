import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  DEFAULT_AGENT_CHECK_TIMEOUT_MS,
  DEFAULT_DETERMINISTIC_CHECK_TIMEOUT_MS,
  executeStagedDataCheck,
  runDataCheck,
  updateCheckParamsAndRerun,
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
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("python3", [scriptPath, ...args], {
      cwd: path.dirname(scriptPath),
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

test("Audit #7 & #11 (runner): commandWrapper hook wraps process execution and updateCheckParamsAndRerun rolls back params on setup failure", async () => {
  const { projectDir, cleanup } = await createSampleWorkspace();
  try {
    let wrapperCalled = false;
    let capturedCwd = "";
    const wrappedRun = await runDataCheck(projectDir, "chk-primary", {
      commandWrapper: (cmd, args, cwd) => {
        wrapperCalled = true;
        capturedCwd = cwd;
        return { command: "/usr/bin/env", args: [cmd, ...args] };
      },
    });
    assert.equal(wrapperCalled, true);
    assert.ok(capturedCwd.length > 0);
    assert.equal(wrappedRun.check.verdict, "supports");
    assert.equal(wrappedRun.check.lastRun?.command, "/usr/bin/env");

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
  assert.equal(DEFAULT_DETERMINISTIC_CHECK_TIMEOUT_MS, 120_000);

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
