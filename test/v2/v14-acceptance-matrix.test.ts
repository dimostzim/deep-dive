// Fixed Round 4 Decision 3 acceptance matrix covering:
// (1) File classification & full tabular workflow (Item 1a-h + Round 3 prose & unsupported binary formats)
// (2) Stress-test design/param enforcement & recovery (Items 3-6)
// (3) Quotation verification & negation/qualification context (Round 3 & Round 4 examples)

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import type { AgentProgram, RunRequest } from "../../src/agent-programs/agent-program.ts";
import { findSystemCommand } from "../../src/server/platform.ts";
import { pinUvDownload } from "../../src/server/python-environment.ts";
import { startServer } from "../../src/server/server.ts";
import { ingestAgentProposal, inspectSourcesQuick, verifyPassageInText } from "../../src/v2/agent-runner.ts";
import type {
  V2ExportResponse,
  V2ProjectStateResponse,
  V2UpdateParamsResponse,
  V2UpsertSourceSamplingRecordResponse,
} from "../../src/v2/api-types.ts";
import {
  createLabelPermutationScript,
  createNegativeControlScript,
  createSubgroupReversalScript,
} from "../../src/v2/break-it.ts";
import { planDeterministicBreakIts } from "../../src/v2/break-it-plan.ts";
import {
  findTargetDesignMismatches,
  runDataCheck,
  updateCheckParamsAndRerun,
} from "../../src/v2/check-runner.ts";
import { profileCsvFile } from "../../src/v2/csv-profile.ts";
import { computeTargetCheckRunHash, evaluateProject } from "../../src/v2/evaluator.ts";
import { resolveRequirementsLockPath } from "../../src/v2/python-env.ts";
import {
  createProjectFolder,
  readOnDiskCheckHashes,
  readProject,
  sha256File,
  writeCheckFiles,
  writeProject,
} from "../../src/v2/store.ts";
import { classifyInputFileFromPath } from "../../src/v2/tabular-format.ts";
import type { Check } from "../../src/v2/types.ts";

const execFileAsync = promisify(execFile);
const STAND_IN_UV_FOLDER = fileURLToPath(new URL("../stand-in-uv", import.meta.url));

async function seedReadyV2PythonEnvForMatrix(dataFolder: string): Promise<void> {
  const lockPath = await resolveRequirementsLockPath();
  assert.ok(lockPath, "Expected requirements.lock.txt to resolve");
  const lockContent = await readFile(lockPath, "utf8");
  const envLockHash = createHash("sha256").update(lockContent, "utf8").digest("hex").slice(0, 16);
  const realPython = findSystemCommand("python3", []);
  assert.ok(realPython, "Expected python3 on PATH");

  const pythonsDir = path.join(dataFolder, "python");
  const baseBinDir = path.join(pythonsDir, "cpython-3.12.99", "bin");
  const envDir = path.join(pythonsDir, `v2-env-${envLockHash}`);
  const envBinDir = path.join(envDir, "bin");
  const mplCacheDir = path.join(envDir, "mpl-cache");

  await Promise.all([
    mkdir(baseBinDir, { recursive: true }),
    mkdir(envBinDir, { recursive: true }),
    mkdir(mplCacheDir, { recursive: true }),
  ]);

  const basePythonStub = path.join(baseBinDir, "python3.12");
  await writeFile(basePythonStub, `#!/bin/sh\nexec "${realPython}" "$@"\n`, "utf8");
  await chmod(basePythonStub, 0o755);

  const envPythonLink = path.join(envBinDir, "python");
  await rm(envPythonLink, { force: true });
  await symlink(realPython, envPythonLink);
  await writeFile(
    path.join(envDir, ".ready"),
    `${JSON.stringify({ envLockHash, seededForTest: true }, null, 2)}\n`,
    "utf8",
  );
}

function encodeWindows1252AsciiWithLatin1(text: string): Buffer {
  const bytes: number[] = [];
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    assert.ok(code <= 0xff, `Expected Latin-1/Windows-1252 byte, got U+${code.toString(16)}`);
    bytes.push(code);
  }
  return Buffer.from(bytes);
}

describe("Deep Dive v1.4 Round 4 Acceptance Matrix (Decision 3)", () => {
  test("Matrix 1: File classification & tabular profiling (Items 1a-h + Round 3 prose + unsupported binary)", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v14-matrix-files-"));
    try {
      // 1a. featureCounts `# Program` comment preamble
      const fcPath = path.join(root, "gene_counts.txt");
      await writeFile(
        fcPath,
        [
          '# Program:featureCounts v2.0.6; Command:"featureCounts -a genes.gtf -o gene_counts.txt s1.bam s2.bam"',
          "Geneid\tChr\tStart\tEnd\tStrand\tLength\ts1.bam\ts2.bam",
          "ENSG000001\tchr1\t100\t500\t+\t401\t120\t340",
          "ENSG000002\tchr2\t200\t800\t-\t601\t88\t95",
          "",
        ].join("\n"),
        "utf8",
      );
      assert.equal(await classifyInputFileFromPath(fcPath, "gene_counts.txt"), "tabular");
      const fcProfile = await profileCsvFile(fcPath, "gene_counts.txt");
      assert.equal(fcProfile.rowCount, 2);
      assert.ok(fcProfile.columns.some((c) => c.name === "Geneid"));
      assert.ok(fcProfile.columns.some((c) => c.name === "s1.bam"));

      // 1b. R `write.table` row-names (header has N columns, data rows have N+1 columns)
      const rTablePath = path.join(root, "r_results.tsv");
      await writeFile(
        rTablePath,
        [
          '"condition"\t"value"',
          '"S1"\t"treated"\t18.2',
          '"S2"\t"vehicle"\t10.1',
          '"S3"\t"treated"\t17.9',
          '"S4"\t"vehicle"\t9.8',
          "",
        ].join("\n"),
        "utf8",
      );
      assert.equal(await classifyInputFileFromPath(rTablePath, "r_results.tsv"), "tabular");
      const rProfile = await profileCsvFile(rTablePath, "r_results.tsv");
      assert.equal(rProfile.rowCount, 4);
      assert.equal(rProfile.columns[0]?.name, "__row_name");
      assert.ok(rProfile.columns.some((c) => c.name === "condition"));
      assert.ok(rProfile.columns.some((c) => c.name === "value"));

      // 1c. `Sample No.,Mean,Std. Dev.` CSV
      const sampleNoPath = path.join(root, "summary.csv");
      await writeFile(
        sampleNoPath,
        [
          "Sample No.,Mean,Std. Dev.",
          "1,12.4,0.8",
          "2,15.1,1.1",
          "3,14.7,0.9",
          "",
        ].join("\n"),
        "utf8",
      );
      assert.equal(await classifyInputFileFromPath(sampleNoPath, "summary.csv"), "tabular");
      const sampleNoProfile = await profileCsvFile(sampleNoPath, "summary.csv");
      assert.equal(sampleNoProfile.rowCount, 3);
      assert.deepEqual(
        sampleNoProfile.columns.map((c) => c.name),
        ["Sample No.", "Mean", "Std. Dev."],
      );

      // 1d. >72 KiB wide expression matrix (adaptive read past 64 KiB prefix)
      const wideCols = ["sample_id"];
      const wideRow1 = ["S1"];
      const wideRow2 = ["S2"];
      for (let i = 1; i <= 7000; i += 1) {
        wideCols.push(`GENE_${String(i).padStart(5, "0")}`);
        wideRow1.push((10 + (i % 7) * 0.5).toFixed(1));
        wideRow2.push((12 + (i % 5) * 0.5).toFixed(1));
      }
      const wideText = `${wideCols.join("\t")}\n${wideRow1.join("\t")}\n${wideRow2.join("\t")}\n`;
      assert.ok(Buffer.byteLength(wideCols.join("\t"), "utf8") > 72 * 1024, "Expected wide header > 72 KiB");
      const widePath = path.join(root, "wide_expression.tsv");
      await writeFile(widePath, wideText, "utf8");
      assert.equal(await classifyInputFileFromPath(widePath, "wide_expression.tsv"), "tabular");
      const wideProfile = await profileCsvFile(widePath, "wide_expression.tsv");
      assert.equal(wideProfile.rowCount, 2);
      assert.equal(wideProfile.columns.length, 7001);

      // 1e. Windows-1252 `µ` (0xB5) / `°` (0xB0) CSV
      const win1252Path = path.join(root, "assay_cp1252.csv");
      const win1252Buf = encodeWindows1252AsciiWithLatin1(
        "sample_id,conc_\u00b5M,temp_\u00b0C,value\nS1,10,37,12.5\nS2,20,37,18.4\n",
      );
      await writeFile(win1252Path, win1252Buf);
      assert.equal(await classifyInputFileFromPath(win1252Path, "assay_cp1252.csv"), "tabular");
      const winProfile = await profileCsvFile(win1252Path, "assay_cp1252.csv");
      assert.equal(winProfile.rowCount, 2);
      assert.ok(winProfile.columns.some((c) => c.name === "conc_\u00b5M"));
      assert.ok(winProfile.columns.some((c) => c.name === "temp_\u00b0C"));

      // 1f. GEO `_counts.txt.gz`
      const geoGzPath = path.join(root, "GSE12345_counts.txt.gz");
      const geoGzBuf = gzipSync(
        Buffer.from("gene_id\tctrl_1\tctrl_2\tdrug_1\tdrug_2\nTP53\t120\t118\t340\t355\nBRCA1\t88\t92\t95\t91\n", "utf8"),
      );
      await writeFile(geoGzPath, geoGzBuf);
      assert.equal(await classifyInputFileFromPath(geoGzPath, "GSE12345_counts.txt.gz"), "tabular");
      const geoProfile = await profileCsvFile(geoGzPath, "GSE12345_counts.txt.gz");
      assert.equal(geoProfile.rowCount, 2);
      assert.ok(geoProfile.columns.some((c) => c.name === "gene_id"));

      // 1g. 1-column numeric `value` CSV
      const oneColPath = path.join(root, "values_only.csv");
      await writeFile(oneColPath, "value\n10.2\n11.4\n9.8\n12.1\n10.9\n", "utf8");
      assert.equal(await classifyInputFileFromPath(oneColPath, "values_only.csv"), "tabular");
      const oneColProfile = await profileCsvFile(oneColPath, "values_only.csv");
      assert.equal(oneColProfile.rowCount, 5);
      assert.deepEqual(
        oneColProfile.columns.map((c) => c.name),
        ["value"],
      );

      // 1h. Plate-reader title line
      const platePath = path.join(root, "plate_reader.csv");
      await writeFile(
        platePath,
        [
          "SpectraMax Plate Reader Export - Run 2026-12-01",
          "well,condition,value",
          "A1,drug,12.4",
          "A2,ctrl,8.1",
          "A3,drug,12.9",
          "A4,ctrl,7.9",
          "",
        ].join("\n"),
        "utf8",
      );
      assert.equal(await classifyInputFileFromPath(platePath, "plate_reader.csv"), "tabular");
      const plateProfile = await profileCsvFile(platePath, "plate_reader.csv");
      assert.equal(plateProfile.rowCount, 4);
      assert.deepEqual(
        plateProfile.columns.map((c) => c.name),
        ["well", "condition", "value"],
      );

      // Round 3 prose rejections (must NOT classify as tabular or binary-data)
      const proseCases: ReadonlyArray<{ name: string; content: string; expected: "notes" | "other" }> = [
        {
          name: "notes.csv",
          content:
            "Lab notebook observations for week 4.\nAll plates were incubated at 37 C overnight before reading.\nNo obvious contamination was noted across wells.\n",
          expected: "notes",
        },
        {
          name: "two_comma_notes.txt",
          content:
            "First, we thawed the aliquots, and mixed them gently.\nSecond, we incubated the tubes, and recorded the optical density.\nThird, we washed the plates, and stored them at four degrees.\n",
          expected: "notes",
        },
        {
          name: "semicolon_notes.txt",
          content:
            "Cells grew rapidly overnight; viability stayed above ninety percent.\nMedia was replaced at noon; plates were returned to the incubator.\nHarvest proceeded smoothly; no precipitates formed during lysis.\n",
          expected: "notes",
        },
      ];
      for (const prose of proseCases) {
        const p = path.join(root, prose.name);
        await writeFile(p, prose.content, "utf8");
        assert.equal(
          await classifyInputFileFromPath(p, prose.name),
          prose.expected,
          `Prose file ${prose.name} must classify as "${prose.expected}", never "tabular"`,
        );
      }

      // Fake bioinformatics / binary extensions containing plain prose must NOT pass as tabular or binary-data!
      const fakeProseBody =
        "This file is actually plain-text lab notes describing the protocol.\nIt does not follow any genomic or binary schema.\n";
      for (const fakeName of ["fake.bed", "fake.vcf", "fake.fasta", "fake.mzml", "fake.parquet"]) {
        const p = path.join(root, fakeName);
        await writeFile(p, fakeProseBody, "utf8");
        const kind = await classifyInputFileFromPath(p, fakeName);
        assert.notEqual(kind, "tabular", `Fake prose ${fakeName} must NOT classify as tabular`);
        assert.notEqual(kind, "binary-data", `Fake prose ${fakeName} must NOT classify as binary-data`);
      }

      // Explicit unsupported proprietary binary format -> "other"
      const proprietaryPath = path.join(root, "instrument_dump.raw");
      await writeFile(
        proprietaryPath,
        Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x01, 0x02, 0x03, 0x99, 0xfe, 0xed, 0xfa, 0x00, 0x42]),
      );
      assert.equal(await classifyInputFileFromPath(proprietaryPath, "instrument_dump.raw"), "other");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("Matrix 2: Stress-test requests (Items 3-6: n_boot recovery, arm/site collision, paired unit_column clearing, adjusted estimand, Quick Confound batch)", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v14-matrix-stress-"));
    try {
      const projectDir = path.join(root, "proj");
      await createProjectFolder(projectDir, {
        id: "proj-matrix-stress",
        title: "Acceptance Matrix Stress Tests",
        question: "Does treatment A increase score compared to B?",
      });

      const pairedCsv = [
        "patient_id,site,batch,arm,score",
        "P1,SiteA,B1,B,0.0",
        "P1,SiteA,B1,A,10.0",
        "P2,SiteA,B2,B,0.0",
        "P2,SiteA,B2,A,10.0",
        "P3,SiteB,B1,B,0.0",
        "P3,SiteB,B1,A,10.0",
        "P4,SiteB,B2,B,0.0",
        "P4,SiteB,B2,A,10.0",
        "",
      ].join("\n");
      const pairedPath = path.join(projectDir, "sources", "paired.csv");
      await writeFile(pairedPath, pairedCsv, "utf8");
      const pairedHash = await sha256File(pairedPath);

      const primaryScript = `import argparse, csv, json
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument("--params", required=True)
p.add_argument("--out", required=True)
a = p.parse_args()
params = json.loads(Path(a.params).read_text(encoding="utf-8"))
gcol = params["group_column"]
n_boot = int(params.get("n_boot", 100))
va, vb = [], []
with (Path("sources") / "paired.csv").open("r", encoding="utf-8") as fh:
    for row in csv.DictReader(fh):
        if row[gcol] == "A":
            va.append(float(row["score"]))
        elif row[gcol] == "B":
            vb.append(float(row["score"]))
diff = round((sum(va) / len(va)) - (sum(vb) / len(vb)), 4)
out = Path(a.out); out.mkdir(parents=True, exist_ok=True)
(out / "result.json").write_text(json.dumps({
    "verdict": "supports" if diff > 0 else "contradicts",
    "summary": f"diff={diff} (n_boot={n_boot})",
    "metrics": {"diff": diff, "n_boot": n_boot},
}) + "\\n", encoding="utf-8")
`;
      const now = "2026-12-29T13:30:00.000Z";
      const pairedDesign = {
        input_csv: "paired.csv",
        value_column: "score",
        comparison: { kind: "two-group" as const, condition_column: "arm", group_a: "A", group_b: "B" },
        unit_column: "patient_id",
        group_columns: ["site"],
        claimAssertion: "effect" as const,
      };
      const primaryV1: Check = {
        id: "chk-matrix-primary",
        kind: "data",
        title: "Paired primary check",
        role: "primary",
        verdict: "inconclusive",
        summary: "Pending.",
        declaredInputs: ["paired.csv"],
        evidenceSourceKind: "measured",
        scriptPath: "checks/chk-matrix-primary/script.py",
        paramsPath: "checks/chk-matrix-primary/params.json",
        outDir: "checks/chk-matrix-primary/out",
        design: pairedDesign,
        dataUnit: {
          unitColumn: "patient_id",
          unitIds: ["P1", "P2", "P3", "P4"],
          inputHashes: [pairedHash],
          derivedFromHashes: [],
          cohortIds: [],
          rowFingerprintCounts: {},
        },
        authoredBy: { actor: "agent" },
        createdAt: now,
      };
      const permCheck: Check = {
        id: "breakit-label-permutation-matrix",
        kind: "data",
        title: "Paired label permutation",
        role: "break-it",
        verdict: "inconclusive",
        summary: "Pending.",
        targetCheckId: primaryV1.id,
        builtInBreakItKind: "label-permutation",
        declaredInputs: ["paired.csv"],
        evidenceSourceKind: "measured",
        scriptPath: "checks/breakit-label-permutation-matrix/script.py",
        paramsPath: "checks/breakit-label-permutation-matrix/params.json",
        outDir: "checks/breakit-label-permutation-matrix/out",
        dataUnit: {
          unitColumn: "patient_id",
          unitIds: ["P1", "P2", "P3", "P4"],
          inputHashes: [pairedHash],
          derivedFromHashes: [],
          cohortIds: [],
          rowFingerprintCounts: {},
        },
        authoredBy: { actor: "scientist" },
        createdAt: now,
      };
      const quickConfoundCheck: Check = {
        id: "breakit-subgroup-reversal-batch",
        kind: "data",
        title: "Quick Confound (batch)",
        role: "break-it",
        verdict: "inconclusive",
        summary: "Pending.",
        targetCheckId: primaryV1.id,
        builtInBreakItKind: "subgroup-reversal",
        declaredInputs: ["paired.csv"],
        evidenceSourceKind: "measured",
        scriptPath: "checks/breakit-subgroup-reversal-batch/script.py",
        paramsPath: "checks/breakit-subgroup-reversal-batch/params.json",
        outDir: "checks/breakit-subgroup-reversal-batch/out",
        dataUnit: {
          unitColumn: "patient_id",
          unitIds: ["P1", "P2", "P3", "P4"],
          inputHashes: [pairedHash],
          derivedFromHashes: [],
          cohortIds: [],
          rowFingerprintCounts: {},
        },
        authoredBy: { actor: "scientist" },
        createdAt: now,
      };

      await writeCheckFiles(projectDir, primaryV1, {
        script: primaryScript,
        params: { group_column: "arm", n_boot: 100, alpha: 0.05 },
      });
      await writeCheckFiles(projectDir, permCheck, {
        script: createLabelPermutationScript(),
        params: {
          input_csv: "sources/paired.csv",
          condition_column: "arm",
          value_column: "score",
          group_a: "A",
          group_b: "B",
          unit_column: "patient_id",
          claim_assertion: "effect",
          n_permutations: 200,
          alpha: 0.05,
          seed: 42,
        },
      });
      await writeCheckFiles(projectDir, quickConfoundCheck, {
        script: createSubgroupReversalScript(),
        params: {
          input_csv: "sources/paired.csv",
          condition_column: "arm",
          value_column: "score",
          stratum_column: "batch",
          group_a: "A",
          group_b: "B",
          reversal_verdict: "fragile",
        },
      });

      const base = await readProject(projectDir);
      await writeProject(projectDir, {
        ...base,
        checks: {
          [primaryV1.id]: primaryV1,
          [permCheck.id]: permCheck,
          [quickConfoundCheck.id]: quickConfoundCheck,
        },
        claims: [
          {
            id: "clm-matrix",
            text: "A raises score over B.",
            evidence: [
              { checkId: primaryV1.id, role: "primary" },
              { checkId: permCheck.id, role: "break-it" },
              { checkId: quickConfoundCheck.id, role: "break-it" },
            ],
            authoredBy: { actor: "scientist" },
            createdAt: now,
            updatedAt: now,
          },
        ],
        updatedAt: now,
      });

      const priRun = await runDataCheck(projectDir, primaryV1.id);
      assert.equal(priRun.check.verdict, "supports");
      const priHash = computeTargetCheckRunHash(priRun.check);
      assert.ok(priHash);

      // Item 4: Agent params.json has `group_column: "arm"` while design declares `condition_column: "arm"` & `group_columns: ["site"]`.
      // Planned LOGO and subgroup-reversal on "site" MUST both pass mismatch checks!
      const pairedProfile = await profileCsvFile(pairedPath, "paired.csv");
      const planned = planDeterministicBreakIts(priRun.check.design, pairedProfile);
      const logoPlan = planned.find((p) => p.kind === "leave-one-group-out");
      const subRevPlan = planned.find((p) => p.kind === "subgroup-reversal");
      assert.ok(logoPlan && subRevPlan);
      assert.deepEqual(
        findTargetDesignMismatches(logoPlan.params, priRun.check, { group_column: "arm", n_boot: 100 }),
        [],
      );
      assert.deepEqual(
        findTargetDesignMismatches(subRevPlan.params, priRun.check, { group_column: "arm", n_boot: 100 }),
        [],
      );

      // Item 6: Quick Confound on custom grouping column `batch` (not in design.group_columns: ["site"]) is accepted & stays current!
      const qcRun = await runDataCheck(projectDir, quickConfoundCheck.id);
      assert.equal(qcRun.check.verdict, "supports");
      assert.equal(qcRun.check.targetCheckRunHash, priHash);

      // Item 5a: Paired 4-participant permutation (A=10, B=0) has exact min paired p = 0.125 > 0.05 -> inconclusive.
      const permRun = await runDataCheck(projectDir, permCheck.id);
      assert.equal(permRun.check.verdict, "inconclusive");
      assert.equal(Number(permRun.check.result?.metrics.min_achievable_p), 0.125);
      // Clearing unit_column: "" MUST keep check stale (never marking an unpaired permutation current)!
      const clearedUnit = await updateCheckParamsAndRerun(projectDir, permCheck.id, { unit_column: "" });
      assert.equal(clearedUnit.check.verdict, "stale");
      assert.equal(clearedUnit.after.checkFreshness[permCheck.id]?.isStale, true);

      // Item 5b: Adjusted analysis requires `estimand: "adjusted"` (omitted estimand rejected; planner derives it!).
      const adjustedDesign = { ...pairedDesign, estimand: "adjusted" as const };
      const adjustedTarget: Check = { ...priRun.check, design: adjustedDesign };
      const adjustedPlan = planDeterministicBreakIts(adjustedDesign, pairedProfile);
      const adjustedPermPlan = adjustedPlan.find((p) => p.kind === "label-permutation")!;
      assert.equal(adjustedPermPlan.params.estimand, "adjusted");
      assert.deepEqual(findTargetDesignMismatches(adjustedPermPlan.params, adjustedTarget), []);
      const omittedEstParams = { ...adjustedPermPlan.params };
      delete omittedEstParams.estimand;
      const estMismatches = findTargetDesignMismatches(omittedEstParams, adjustedTarget);
      assert.ok(estMismatches.some((m) => m.includes("estimand") && m.includes("adjusted")));

      // Item 3 (MF #1d): Real app-route scientist recovery workflow (NO direct project.json/evidence overwrite!):
      // primary check (with live value ref) + negative control -> PATCH n_boot -> design removed -> negative control stale ->
      // POST /ask proposing new primary + reword-claim + remove-evidence -> accept tracked changes -> POST /break-it ->
      // reload + Export + run_all.py replay!
      const editedNboot = await updateCheckParamsAndRerun(projectDir, primaryV1.id, { n_boot: 500 });
      assert.equal(editedNboot.check.design, undefined);
      const staleQcRerun = await updateCheckParamsAndRerun(projectDir, quickConfoundCheck.id, {});
      assert.equal(staleQcRerun.check.verdict, "stale");
    } finally {
      await rm(root, { recursive: true, force: true });
    }

    // Real HTTP route recovery workflow with negative control + tracked-change acceptance + export + run_all.py replay:
    const recRoot = await mkdtemp(path.join(tmpdir(), "deep-dive-v14-matrix-recovery-"));
    const recBoards = path.join(recRoot, "projects");
    const recData = path.join(recRoot, "data");
    const recRenderer = path.join(recRoot, "renderer");
    const recExports = path.join(recRoot, "exports");
    await Promise.all([
      mkdir(recBoards, { recursive: true }),
      mkdir(recData, { recursive: true }),
      mkdir(recRenderer, { recursive: true }),
      mkdir(recExports, { recursive: true }),
    ]);
    await seedReadyV2PythonEnvForMatrix(recData);
    await writeFile(path.join(recRenderer, "index.html"), "<!doctype html><html><body>ok</body></html>\n", "utf8");

    const matrixRecoveryScript = `import argparse, csv, json
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument("--params", required=True)
p.add_argument("--out", required=True)
a = p.parse_args()
params = json.loads(Path(a.params).read_text(encoding="utf-8"))
n_boot = int(params["n_boot"])
va, vb = [], []
with (Path("sources") / "matrix_rec.csv").open("r", encoding="utf-8") as fh:
    for row in csv.DictReader(fh):
        if row["arm"] == "A":
            va.append(float(row["score"]))
        elif row["arm"] == "B":
            vb.append(float(row["score"]))
diff = round((sum(va) / len(va)) - (sum(vb) / len(vb)), 4)
out = Path(a.out); out.mkdir(parents=True, exist_ok=True)
(out / "figure.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="40"><text x="5" y="20">diff</text></svg>\\n', encoding="utf-8")
(out / "result.json").write_text(json.dumps({
    "verdict": "supports" if diff > 1.0 else "contradicts",
    "summary": f"A vs B diff={diff} (n_boot={n_boot})",
    "metrics": {"diff": diff, "n_boot": n_boot},
    "figurePath": "figure.svg",
}) + "\\n", encoding="utf-8")
`;
    const matrixRecDesign = {
      input_csv: "matrix_rec.csv",
      value_column: "score",
      comparison: {
        kind: "two-group" as const,
        condition_column: "arm",
        group_a: "A",
        group_b: "B",
        control_label: "sham",
      },
      unit_column: "sample_id",
      group_columns: ["site"],
      claimAssertion: "effect" as const,
    };

    let staleIdsToRemove: string[] = [];
    const fakeAgent: AgentProgram = {
      name: "Codex",
      defaultChoice: { model: "gpt-5.4" },
      async listModels() {
        return [{ name: "gpt-5.4", displayName: "gpt-5.4", efforts: [] }];
      },
      startRun(request: RunRequest) {
        const done = (async () => {
          if (request.instruction.includes("plan.json") && !request.instruction.includes("proposal.json")) {
            return;
          }
          const staging = request.extraWritableFolders?.[0];
          assert.ok(staging);
          await mkdir(path.join(staging, "scripts"), { recursive: true });
          if (!request.instruction.includes("Re-run with n_boot=500")) {
            await writeFile(path.join(staging, "scripts", "pri1.py"), matrixRecoveryScript, "utf8");
            await writeFile(
              path.join(staging, "proposal.json"),
              JSON.stringify({
                checks: [
                  {
                    id: "chk-mrec-v1",
                    kind: "data",
                    title: "Primary matrix comparison v1",
                    role: "primary",
                    targetClaimIds: ["clm-mrec"],
                    declaredInputs: ["matrix_rec.csv"],
                    evidenceSourceKind: "measured",
                    design: matrixRecDesign,
                    scriptFile: "scripts/pri1.py",
                    params: { n_boot: 100, alpha: 0.05 },
                  },
                ],
                changes: [
                  {
                    kind: "add-claim",
                    claimId: "clm-mrec",
                    proposedText: "Arm A raises score over B by {{chk-mrec-v1:diff}}.",
                    proposedRelevanceRole: "direct",
                    proposedRelevanceNote: "Direct arm A vs B comparison.",
                    reason: "Initial primary analysis.",
                  },
                ],
              }),
              "utf8",
            );
          } else {
            await writeFile(path.join(staging, "scripts", "pri2.py"), matrixRecoveryScript, "utf8");
            await writeFile(
              path.join(staging, "proposal.json"),
              JSON.stringify({
                checks: [
                  {
                    id: "chk-mrec-v2",
                    kind: "data",
                    title: "Primary matrix comparison v2",
                    role: "primary",
                    targetClaimIds: ["clm-mrec"],
                    declaredInputs: ["matrix_rec.csv"],
                    evidenceSourceKind: "measured",
                    design: matrixRecDesign,
                    scriptFile: "scripts/pri2.py",
                    params: { n_boot: 500, alpha: 0.05 },
                  },
                ],
                changes: [
                  {
                    kind: "reword-claim",
                    claimId: "clm-mrec",
                    proposedText: "Arm A raises score over B by {{chk-mrec-v2:diff}}.",
                    reason: "Update live value ref to chk-mrec-v2.",
                  },
                  {
                    kind: "remove-evidence",
                    claimId: "clm-mrec",
                    targetCheckId: "chk-mrec-v1",
                    reason: "Remove obsolete primary check.",
                  },
                  ...staleIdsToRemove.map((id) => ({
                    kind: "remove-evidence",
                    claimId: "clm-mrec",
                    targetCheckId: id,
                    reason: "Remove stale stress test tied to obsolete primary.",
                  })),
                ],
              }),
              "utf8",
            );
          }
        })();
        return { done, async stop() {} };
      },
    };

    const recServer = await startServer({
      boardsFolder: recBoards,
      settingsFile: path.join(recData, "settings.json"),
      rendererFolder: recRenderer,
      agentPrograms: [fakeAgent],
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder: recData, uvDownload: pinUvDownload() },
    });

    const recApi = async <T>(
      urlPath: string,
      init: { method?: string; body?: unknown } = {},
    ): Promise<{ status: number; body: T }> => {
      const headers: Record<string, string> = { ...recServer.authHeaders };
      let bodyStr: string | undefined;
      if (init.body !== undefined) {
        headers["Content-Type"] = "application/json";
        bodyStr = JSON.stringify(init.body);
      }
      const res = await fetch(new URL(urlPath, recServer.url), {
        method: init.method ?? "GET",
        headers,
        ...(bodyStr !== undefined ? { body: bodyStr } : {}),
      });
      const text = await res.text();
      return { status: res.status, body: (text === "" ? undefined : JSON.parse(text)) as T };
    };

    const waitIdle = async (projectId: string): Promise<V2ProjectStateResponse> => {
      for (let i = 0; i < 200; i += 1) {
        const st = await recApi<V2ProjectStateResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}`);
        assert.equal(st.status, 200);
        if (st.body.activeRuns.length === 0 && !st.body.autopilot.isRunning) {
          return st.body;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error("Timed out waiting for idle");
    };

    try {
      const csvPath = path.join(recRoot, "matrix_rec.csv");
      await writeFile(
        csvPath,
        [
          "sample_id,site,arm,score",
          "S1,S1,B,10.0",
          "S2,S1,B,10.2",
          "S3,S1,A,20.0",
          "S4,S1,A,20.3",
          "S5,S1,sham,10.1",
          "S6,S1,sham,9.9",
          "S7,S2,B,10.1",
          "S8,S2,B,9.8",
          "S9,S2,A,19.9",
          "S10,S2,A,20.4",
          "S11,S2,sham,10.0",
          "S12,S2,sham,10.2",
          "",
        ].join("\n"),
        "utf8",
      );
      const created = await recApi<V2ProjectStateResponse>("/api/v2/projects", {
        method: "POST",
        body: {
          title: "Matrix Recovery Workflow",
          question: "Does Arm A raise score over B?",
          sourcePaths: [csvPath],
          startIntake: false,
        },
      });
      assert.equal(created.status, 201);
      const projectId = created.body.evaluated.project.id;
      const projectDir = path.join(recBoards, projectId);

      const ask1 = await recApi<V2ProjectStateResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/ask`, {
        method: "POST",
        body: { prompt: "Analyze arm A vs B." },
      });
      assert.equal(ask1.status, 202);
      let state = await waitIdle(projectId);
      for (const ch of state.evaluated.project.trackedChanges.filter((c) => c.status === "pending")) {
        const acc = await recApi<V2ProjectStateResponse>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/changes/${encodeURIComponent(ch.id)}/accept`,
          { method: "POST" },
        );
        assert.equal(acc.status, 200);
        state = acc.body;
      }

      let neg1 = Object.values(state.evaluated.project.checks).find(
        (c) => c.builtInBreakItKind === "negative-control" && c.targetCheckId === "chk-mrec-v1",
      );
      if (!neg1) {
        const runNeg = await recApi<V2ProjectStateResponse>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/claims/clm-mrec/break-it`,
          { method: "POST", body: { mode: "deterministic", deterministicKind: "negative-control", targetCheckId: "chk-mrec-v1" } },
        );
        assert.equal(runNeg.status, 200);
        state = runNeg.body;
        neg1 = Object.values(state.evaluated.project.checks).find(
          (c) => c.builtInBreakItKind === "negative-control" && c.targetCheckId === "chk-mrec-v1",
        );
      }
      assert.ok(neg1);
      staleIdsToRemove = state.evaluated.project.claims
        .find((c) => c.id === "clm-mrec")!
        .evidence.filter((e) => state.evaluated.project.checks[e.checkId]?.targetCheckId === "chk-mrec-v1")
        .map((e) => e.checkId);
      assert.ok(staleIdsToRemove.includes(neg1.id));

      const pinMrec = await recApi<V2ProjectStateResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/pin`,
        { method: "POST", body: { claimId: "clm-mrec", pinned: true } },
      );
      assert.equal(pinMrec.status, 200);

      // Edit unknown param n_boot -> design removed -> negative control becomes stale!
      const patched = await recApi<V2UpdateParamsResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/checks/chk-mrec-v1/params`,
        { method: "PATCH", body: { paramsPatch: { n_boot: 500 } } },
      );
      assert.equal(patched.status, 200);
      assert.equal(patched.body.check.design, undefined);
      assert.equal(patched.body.state.evaluated.project.checks[neg1.id]?.verdict, "stale");

      // Run new analysis via POST /ask and accept reword-claim + remove-evidence tracked changes via HTTP!
      const ask2 = await recApi<V2ProjectStateResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/ask`, {
        method: "POST",
        body: { prompt: "Re-run with n_boot=500 and remove obsolete evidence." },
      });
      assert.equal(ask2.status, 202);
      const afterAsk2 = await waitIdle(projectId);
      const pending = afterAsk2.evaluated.project.trackedChanges.filter((c) => c.status === "pending");
      const ordered = [
        ...pending.filter((c) => c.kind === "reword-claim"),
        ...pending.filter((c) => c.kind === "remove-evidence"),
      ];
      assert.equal(ordered.length, 2 + staleIdsToRemove.length);
      for (const ch of ordered) {
        const acc = await recApi<V2ProjectStateResponse>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/changes/${encodeURIComponent(ch.id)}/accept`,
          { method: "POST" },
        );
        assert.equal(acc.status, 200, `Accept failed for ${ch.kind}: ${JSON.stringify(acc.body)}`);
      }

      // Fresh negative control on chk-mrec-v2 via POST /break-it!
      const freshNeg = await recApi<V2ProjectStateResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/claims/clm-mrec/break-it`,
        { method: "POST", body: { mode: "deterministic", deterministicKind: "negative-control", targetCheckId: "chk-mrec-v2" } },
      );
      assert.equal(freshNeg.status, 200);

      // Confirm updated wording after reword-claim (zero check staleness remains).
      const claimBeforeConfirm = freshNeg.body.evaluated.claims.find((c) => c.claim.id === "clm-mrec")!;
      if (claimBeforeConfirm.wordingConfirmBasis !== undefined && claimBeforeConfirm.predicates.T) {
        const confirmWording = await recApi<V2ProjectStateResponse>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/claims/clm-mrec/confirm-wording`,
          { method: "POST", body: { expectedBasis: claimBeforeConfirm.wordingConfirmBasis } },
        );
        assert.equal(confirmWording.status, 200, `confirm-wording failed: ${JSON.stringify(confirmWording.body)}`);
      }

      // Reload (HTTP + disk) AND Export + run_all.py replay!
      const reloaded = await recApi<V2ProjectStateResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}`);
      assert.equal(reloaded.status, 200);
      const claimHttp = reloaded.body.evaluated.claims.find((c) => c.claim.id === "clm-mrec")!;
      assert.equal(claimHttp.primaryStatus, "observed");
      assert.equal(claimHttp.predicates.R, true);
      assert.equal(claimHttp.predicates.T, false);

      const diskProj = await readProject(projectDir);
      const diskEval = evaluateProject(diskProj, await readOnDiskCheckHashes(projectDir, diskProj));
      const claimDisk = diskEval.claims.find((c) => c.claim.id === "clm-mrec")!;
      assert.equal(claimDisk.primaryStatus, "observed");
      assert.equal(claimDisk.predicates.R, true);
      assert.equal(claimDisk.predicates.T, false);

      const exported = await recApi<V2ExportResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/export`, {
        method: "POST",
        body: { destinationFolder: path.join(recExports, "matrix-bundle") },
      });
      assert.equal(exported.status, 201);
      const replay = await execFileAsync("python3", [exported.body.runAllPath], {
        cwd: exported.body.exportFolder,
        timeout: 30_000,
        encoding: "utf8",
      });
      const replayJson = JSON.parse(replay.stdout) as { ok: boolean; errors: string[] };
      assert.equal(replayJson.ok, true, `run_all.py errors: ${JSON.stringify(replayJson.errors)}`);
      assert.deepEqual(replayJson.errors, []);
    } finally {
      await recServer.close();
      await rm(recRoot, { recursive: true, force: true });
    }
  });

  test("Matrix 1b (MF #2): 7,001-column TSV (> 64 KiB header) ONLY through real server intake -> sampling-record -> check execution -> Supported", { timeout: 60_000 }, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v14-wide7001-e2e-"));
    const boardsDir = path.join(root, "projects");
    const dataDir = path.join(root, "data");
    const rendererDir = path.join(root, "renderer");
    await Promise.all([
      mkdir(boardsDir, { recursive: true }),
      mkdir(dataDir, { recursive: true }),
      mkdir(rendererDir, { recursive: true }),
    ]);
    await seedReadyV2PythonEnvForMatrix(dataDir);
    await writeFile(path.join(rendererDir, "index.html"), "<!doctype html><html><body>ok</body></html>\n", "utf8");

    const wideScript = `import argparse, json
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument("--params", required=True)
p.add_argument("--out", required=True)
a = p.parse_args()
lines = (Path("sources") / "wide_7001.tsv").read_text(encoding="utf-8").splitlines()
headers = lines[0].split("\\t")
treated, control = [], []
for line in lines[1:]:
    if not line.strip():
        continue
    cols = line.split("\\t")
    if cols[1] == "treated":
        treated.append(float(cols[2]))
    elif cols[1] == "control":
        control.append(float(cols[2]))
diff = round((sum(treated) / len(treated)) - (sum(control) / len(control)), 4)
out = Path(a.out); out.mkdir(parents=True, exist_ok=True)
(out / "figure.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="40"><text x="5" y="20">wide</text></svg>\\n', encoding="utf-8")
(out / "result.json").write_text(json.dumps({
    "verdict": "supports" if diff > 1.0 else "contradicts",
    "summary": f"Wide TSV ({len(headers)} cols) diff={diff}",
    "metrics": {"diff": diff, "col_count": len(headers)},
    "figurePath": "figure.svg",
}) + "\\n", encoding="utf-8")
`;

    const wideAgent: AgentProgram = {
      name: "Codex",
      defaultChoice: { model: "gpt-5.4" },
      async listModels() {
        return [{ name: "gpt-5.4", displayName: "gpt-5.4", efforts: [] }];
      },
      startRun(request: RunRequest) {
        const done = (async () => {
          const staging = request.extraWritableFolders?.[0];
          assert.ok(staging);
          await mkdir(path.join(staging, "scripts"), { recursive: true });
          await writeFile(path.join(staging, "scripts", "wide.py"), wideScript, "utf8");
          await writeFile(
            path.join(staging, "proposal.json"),
            JSON.stringify({
              checks: [
                {
                  id: "chk-wide-7001",
                  kind: "data",
                  title: "Wide 7001-column expression analysis",
                  role: "primary",
                  targetClaimIds: ["clm-wide"],
                  declaredInputs: ["wide_7001.tsv"],
                  evidenceSourceKind: "measured",
                  scriptFile: "scripts/wide.py",
                  params: {},
                },
              ],
              changes: [
                {
                  kind: "add-claim",
                  claimId: "clm-wide",
                  proposedText: "Treated samples have higher gene_00001 expression by {{chk-wide-7001:diff}}.",
                  proposedRelevanceRole: "direct",
                  proposedRelevanceNote: "Directly tests wide_7001.tsv.",
                  reason: "Wide matrix primary analysis.",
                },
              ],
            }),
            "utf8",
          );
        })();
        return { done, async stop() {} };
      },
    };

    const server = await startServer({
      boardsFolder: boardsDir,
      settingsFile: path.join(dataDir, "settings.json"),
      rendererFolder: rendererDir,
      agentPrograms: [wideAgent],
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder: dataDir, uvDownload: pinUvDownload() },
    });

    const api = async <T>(
      urlPath: string,
      init: { method?: string; body?: unknown } = {},
    ): Promise<{ status: number; body: T }> => {
      const headers: Record<string, string> = { ...server.authHeaders };
      let bodyStr: string | undefined;
      if (init.body !== undefined) {
        headers["Content-Type"] = "application/json";
        bodyStr = JSON.stringify(init.body);
      }
      const res = await fetch(new URL(urlPath, server.url), {
        method: init.method ?? "GET",
        headers,
        ...(bodyStr !== undefined ? { body: bodyStr } : {}),
      });
      const text = await res.text();
      return { status: res.status, body: (text === "" ? undefined : JSON.parse(text)) as T };
    };

    try {
      const geneCols = Array.from({ length: 6999 }, (_, i) => `gene_${String(i + 1).padStart(5, "0")}`);
      const header = ["sample_id", "condition", ...geneCols].join("\t");
      assert.ok(Buffer.byteLength(header, "utf8") > 64 * 1024, "Expected > 64 KiB header");
      const zeros = Array.from({ length: 6998 }, () => "1.0").join("\t");
      const wideTsvPath = path.join(root, "wide_7001.tsv");
      await writeFile(
        wideTsvPath,
        [
          header,
          `S1\tcontrol\t10.0\t${zeros}`,
          `S2\tcontrol\t10.2\t${zeros}`,
          `S3\ttreated\t18.5\t${zeros}`,
          `S4\ttreated\t18.9\t${zeros}`,
          "",
        ].join("\n"),
        "utf8",
      );

      // 1. Import ONLY the 7,001-column TSV via POST /api/v2/projects
      const created = await api<V2ProjectStateResponse>("/api/v2/projects", {
        method: "POST",
        body: {
          title: "Wide 7001 TSV Intake",
          question: "Does treated raise gene_00001?",
          sourcePaths: [wideTsvPath],
          startIntake: false,
        },
      });
      assert.equal(created.status, 201);
      const projectId = created.body.evaluated.project.id;
      const projectDir = path.join(boardsDir, projectId);

      // 2. Verify inspectSourcesQuick classifies it as "tabular" (NOT "notes"!)
      const inspected = await inspectSourcesQuick(projectDir);
      assert.equal(inspected.length, 1);
      assert.equal(inspected[0]?.fileKind, "tabular", "inspectSourcesQuick must classify 7,001-col TSV as tabular");
      assert.equal(inspected[0]?.columns?.length, 7001);
      assert.equal(created.body.sources[0]?.fileKind, "tabular");

      // 3. Confirm sampling record via real PUT /sources/:name/sampling-record (requires sampleIdColumn for tabular!)
      const sourceHash = await sha256File(path.join(projectDir, "sources", "wide_7001.tsv"));
      const missingIdCol = await api<{ error: string }>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/sources/wide_7001.tsv/sampling-record`,
        {
          method: "PUT",
          body: {
            sourceHash,
            sampledPopulation: "Cohort A",
            sampleIdSystem: "internal",
            cohortId: "cohort-a",
          },
        },
      );
      assert.equal(missingIdCol.status, 400, "Tabular 7,001-col TSV must require sampleIdColumn on sampling-record PUT");

      const savedSampling = await api<V2UpsertSourceSamplingRecordResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/sources/wide_7001.tsv/sampling-record`,
        {
          method: "PUT",
          body: {
            sourceHash,
            sampledPopulation: "Cohort A",
            sampleIdSystem: "internal",
            sampleIdColumn: "sample_id",
            cohortId: "cohort-a",
          },
        },
      );
      assert.equal(savedSampling.status, 200, `Unexpected sampling-record error: ${JSON.stringify(savedSampling.body)}`);
      assert.equal(savedSampling.body.record.sampleIdColumn, "sample_id");

      // 4. Execute real POST /ask -> check runs -> finding earns Supported ("observed"), NOT rejected as papers-only notes!
      const askResp = await api<V2ProjectStateResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/ask`, {
        method: "POST",
        body: { prompt: "Test gene_00001 in wide_7001.tsv." },
      });
      assert.equal(askResp.status, 202);
      let afterAsk!: V2ProjectStateResponse;
      for (let i = 0; i < 200; i += 1) {
        const st = await api<V2ProjectStateResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}`);
        assert.equal(st.status, 200);
        if (st.body.activeRuns.length === 0 && !st.body.autopilot.isRunning) {
          afterAsk = st.body;
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.ok(afterAsk, "Expected ask run to finish");
      assert.equal(afterAsk.lastError, undefined, `Unexpected ask error: ${afterAsk.lastError}`);
      for (const ch of afterAsk.evaluated.project.trackedChanges.filter((c) => c.status === "pending")) {
        const acc = await api<V2ProjectStateResponse>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/changes/${encodeURIComponent(ch.id)}/accept`,
          { method: "POST" },
        );
        assert.equal(acc.status, 200);
        afterAsk = acc.body;
      }

      const wideCheck = afterAsk.evaluated.project.checks["chk-wide-7001"];
      assert.ok(wideCheck, "Expected chk-wide-7001 to be created");
      assert.equal(
        wideCheck.verdict,
        "supports",
        `Expected wideCheck supports, got ${wideCheck.verdict}: summary=${wideCheck.summary}, stderr=${wideCheck.lastRun?.stderrTail}`,
      );
      assert.equal(wideCheck.lastRun?.inputFileKinds?.["wide_7001.tsv"], "tabular");
      const wideClaim = afterAsk.evaluated.claims.find((c) => c.claim.id === "clm-wide");
      assert.ok(wideClaim);
      assert.equal(wideClaim.primaryStatus, "observed", "Wide 7,001-col TSV check must confer measured-data Supported");
      assert.equal(wideClaim.predicates.S, true);
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("Matrix 3: Quotations (Round 3, 4 & 5 negation, semicolon/cohort qualification, and benign contrast examples)", async () => {
    // Clear Round 3 negations -> MUST reject with negationDetected: true
    const r1 = verifyPassageInText(
      "Treatment increased survival, but not significantly.",
      "Treatment increased survival",
    );
    assert.equal(r1.verified, false);
    assert.equal(r1.negationDetected, true);

    const r2 = verifyPassageInText(
      "We hypothesized that treatment increased survival, but our data did not support it.",
      "treatment increased survival",
    );
    assert.equal(r2.verified, false);
    assert.equal(r2.negationDetected, true);

    const r3 = verifyPassageInText(
      "We found NO significant improvement in overall survival.",
      "significant improvement in overall survival",
    );
    assert.equal(r3.verified, false);
    assert.equal(r3.negationDetected, true);

    // Round 4 leading non-significance qualification -> MUST NOT silently verify
    const r4 = verifyPassageInText(
      "While the difference did not reach significance, treatment increased survival.",
      "treatment increased survival",
    );
    assert.equal(r4.verified, false, "Leading non-significance While clause must not silently verify partial quote");

    // Round 4 species/population qualification -> partial quote omitting human non-effect must NOT silently verify,
    // while quoting the full sentence verifies cleanly!
    const r5Partial = verifyPassageInText(
      "Treatment improved survival in mice, but did not improve survival in humans.",
      "Treatment improved survival in mice",
    );
    assert.equal(
      r5Partial.verified,
      false,
      "Partial quote omitting contrasting human non-effect must not silently verify",
    );
    const r5Full = verifyPassageInText(
      "Treatment improved survival in mice, but did not improve survival in humans.",
      "Treatment improved survival in mice, but did not improve survival in humans.",
    );
    assert.equal(r5Full.verified, true, "Full-sentence quote preserving both clauses must verify");

    // Round 4 benign positive statistical phrasing -> MUST verify cleanly
    const r6 = verifyPassageInText(
      "Treatment increased survival, and the null hypothesis was rejected.",
      "Treatment increased survival",
    );
    assert.equal(r6.verified, true, '"and the null hypothesis was rejected" must NOT falsely reject positive finding');

    // R7 Decision 1: partial quote omitting contrasting clause (", whereas Drug B did not") -> inconclusive,
    // while complete-sentence quote -> verified!
    const r7Partial = verifyPassageInText(
      "Drug A increased survival, whereas Drug B did not.",
      "Drug A increased survival",
    );
    assert.equal(r7Partial.verified, false, 'Partial quote omitting "whereas Drug B did not" must NOT verify');
    assert.equal(r7Partial.inconclusive, true, 'Partial quote omitting "whereas Drug B did not" must be inconclusive');
    const r7Full = verifyPassageInText(
      "Drug A increased survival, whereas Drug B did not.",
      "Drug A increased survival, whereas Drug B did not.",
    );
    assert.equal(r7Full.verified, true, 'Complete-sentence quote of "Drug A increased survival, whereas Drug B did not." must verify');

    // R7 Decision 1 case 6: Semicolon non-significance qualification -> MUST be inconclusive (with negationDetected: true)!
    const r8 = verifyPassageInText(
      "The difference in overall survival did not reach significance; numerically, treatment increased survival.",
      "treatment increased survival",
    );
    assert.equal(r8.verified, false, "Semicolon pre-clause non-significance must NOT verify partial quote");
    assert.equal(r8.inconclusive, true, "Semicolon pre-clause non-significance must be marked inconclusive");
    assert.equal(r8.negationDetected, true);

    // Cohort contrast -> inconclusive; vehicle contrast partial quote -> inconclusive, complete sentence -> verified!
    const r9 = verifyPassageInText(
      "Treatment increased survival in cohort 1, whereas cohort 2 did not.",
      "Treatment increased survival",
    );
    assert.equal(r9.verified, false, "Cohort contrast must NOT verify partial quote");
    assert.equal(r9.inconclusive, true, "Cohort contrast must be marked inconclusive");

    const r10Partial = verifyPassageInText(
      "Treatment increased survival, whereas the vehicle had no effect.",
      "Treatment increased survival",
    );
    assert.equal(r10Partial.verified, false, 'Partial quote omitting "whereas the vehicle had no effect" must NOT verify');
    assert.equal(r10Partial.inconclusive, true, 'Partial quote omitting "whereas the vehicle had no effect" must be inconclusive');
    const r10Full = verifyPassageInText(
      "Treatment increased survival, whereas the vehicle had no effect.",
      "Treatment increased survival, whereas the vehicle had no effect.",
    );
    assert.equal(r10Full.verified, true, 'Complete-sentence quote of "Treatment increased survival, whereas the vehicle had no effect." must verify');

    // R7 Decision 1: partial quote omitting "but it did not affect tumor volume" -> inconclusive; full sentence -> verified!
    const r11Partial = verifyPassageInText(
      "Treatment increased survival, but it did not affect tumor volume.",
      "Treatment increased survival",
    );
    assert.equal(r11Partial.verified, false, 'Partial quote omitting "but it did not affect tumor volume" must NOT verify');
    assert.equal(r11Partial.inconclusive, true);
    assert.equal(
      verifyPassageInText(
        "Treatment increased survival, but it did not affect tumor volume.",
        "Treatment increased survival, but it did not affect tumor volume.",
      ).verified,
      true,
    );

    // R7 Decision 1 case 3: Short uppercase outcome abbreviation (CRP) + age/population restriction -> MUST be inconclusive!
    const r12 = verifyPassageInText(
      "Treatment reduced CRP in adults, but it did not reduce CRP in adolescents.",
      "Treatment reduced CRP",
    );
    assert.equal(r12.verified, false, "R7 case 3: age/population restriction repeating CRP must NOT verify partial quote");
    assert.equal(r12.inconclusive, true, "R7 case 3: age/population restriction repeating CRP must be inconclusive");

    // R7 Decision 1 case 1 (NO comma!) + comma variant: negation inside quote MUST NOT clear omitted cohort 2 contrast -> inconclusive!
    const r13NoComma = verifyPassageInText(
      "Treatment did not affect weight and improved survival in cohort 1 whereas cohort 2 did not.",
      "Treatment did not affect weight and improved survival",
    );
    assert.equal(r13NoComma.verified, false, "R7 case 1 (no comma): omitted cohort 2 contrast must NOT verify");
    assert.equal(r13NoComma.inconclusive, true, "R7 case 1 (no comma): omitted cohort 2 contrast must be inconclusive");
    assert.ok(r13NoComma.reason && r13NoComma.surroundingContext?.includes("whereas cohort 2 did not"));

    const r13 = verifyPassageInText(
      "Treatment did not affect weight and improved survival in cohort 1, whereas cohort 2 did not.",
      "Treatment did not affect weight and improved survival",
    );
    assert.equal(r13.verified, false, "Quote negation about weight must NOT clear cohort 2 restriction");
    assert.equal(r13.inconclusive, true, "Omitted cohort 2 restriction must be inconclusive");

    // R7 Decision 1 case 2: standalone "not" in ", not in humans." even when quote contains negation -> MUST be inconclusive!
    const r13b = verifyPassageInText(
      "Treatment did not affect weight and improved survival in mice, not in humans.",
      "Treatment did not affect weight and improved survival",
    );
    assert.equal(r13b.verified, false, 'R7 case 2: ", not in humans." must NOT verify partial quote');
    assert.equal(r13b.inconclusive, true, 'R7 case 2: ", not in humans." must be inconclusive');
    assert.ok(r13b.reason && r13b.surroundingContext?.includes("not in humans"));

    // R7 Decision 1 case 4: chained clauses -> MUST be inconclusive!
    const r14 = verifyPassageInText(
      "Drug A increased survival in mice, whereas Drug B did not, but Drug A did not increase survival in humans.",
      "Drug A increased survival",
    );
    assert.equal(r14.verified, false, "R7 case 4: chained contrasting clauses must NOT verify partial quote");
    assert.equal(r14.inconclusive, true, "R7 case 4: chained contrasting clauses must be inconclusive");

    // R7 Decision 1: partial quote omitting leading "Although weight did not change," -> inconclusive; full sentence -> verified!
    const r15Partial = verifyPassageInText(
      "Although weight did not change, treatment increased survival.",
      "treatment increased survival",
    );
    assert.equal(r15Partial.verified, false, 'Partial quote omitting "Although weight did not change," must NOT verify');
    assert.equal(r15Partial.inconclusive, true);
    assert.equal(
      verifyPassageInText(
        "Although weight did not change, treatment increased survival.",
        "Although weight did not change, treatment increased survival.",
      ).verified,
      true,
    );

    const r15Reject = verifyPassageInText(
      "Although survival did not significantly increase, treatment increased survival.",
      "treatment increased survival",
    );
    assert.equal(r15Reject.verified, false, "Same-outcome non-significance in leading Although clause must still fail");
    assert.equal(r15Reject.inconclusive, true);

    // R7 Decision 1 case 5: uncertainty/hedging framing around a negated quote -> MUST be inconclusive!
    const r16 = verifyPassageInText(
      "It remains unclear whether treatment did not increase survival.",
      "treatment did not increase survival",
    );
    assert.equal(r16.verified, false, 'R7 case 5: "It remains unclear whether" must NOT verify negated quote');
    assert.equal(r16.inconclusive, true, 'R7 case 5: "It remains unclear whether" around negated quote must be inconclusive');

    // R7 Decision 1 case 7 & 8: benign phrase allowances ("Without adjustment," / "The null hypothesis was rejected;") -> verified!
    const r17WithoutAdj = verifyPassageInText(
      "Without adjustment, treatment increased survival.",
      "treatment increased survival",
    );
    assert.equal(r17WithoutAdj.verified, true, 'R7 case 7: "Without adjustment," must verify cleanly');

    const r17WithoutAdjCov = verifyPassageInText(
      "Without adjustment for covariates, treatment increased survival.",
      "treatment increased survival",
    );
    assert.equal(r17WithoutAdjCov.verified, true, '"Without adjustment for covariates," must verify cleanly');

    const r17 = verifyPassageInText(
      "The null hypothesis was rejected; treatment increased survival.",
      "treatment increased survival",
    );
    assert.equal(r17.verified, true, 'R7 case 8: "The null hypothesis was rejected;" must verify cleanly');

    // R8 MF #2a: greedy strip after "without adjustment for" must NEVER swallow "but not in women" -> inconclusive!
    const r18WithoutAdjContrast = verifyPassageInText(
      "Treatment improved survival without adjustment for age but not in women.",
      "Treatment improved survival",
    );
    assert.equal(
      r18WithoutAdjContrast.verified,
      false,
      'R8 MF #2a: "without adjustment for age but not in women" must NOT verify partial quote',
    );
    assert.equal(
      r18WithoutAdjContrast.inconclusive,
      true,
      'R8 MF #2a: "without adjustment for age but not in women" must be marked inconclusive',
    );

    // R8 MF #2b: preceding refutation cue ("It was ruled out that ...") must be rejected in preceding text too!
    const r18PrecedingRuledOut = verifyPassageInText(
      "It was ruled out that treatment improved survival.",
      "treatment improved survival",
    );
    assert.equal(
      r18PrecedingRuledOut.verified,
      false,
      'R8 MF #2b: "It was ruled out that treatment improved survival." must NOT verify partial quote',
    );
    assert.equal(
      r18PrecedingRuledOut.inconclusive,
      true,
      'R8 MF #2b: "It was ruled out that ..." must be marked inconclusive',
    );
    assert.equal(
      r18PrecedingRuledOut.negationDetected,
      true,
      'R8 MF #2b: "It was ruled out that ..." must set negationDetected: true',
    );

    // Additional benign non-negating phrases from spec.md:197 -> verified!
    assert.equal(
      verifyPassageInText("With no missing data and no serious adverse events, treatment increased survival.", "treatment increased survival").verified,
      true,
    );
    assert.equal(
      verifyPassageInText("Using a non-parametric non-invasive assay without stratification, treatment increased survival.", "treatment increased survival").verified,
      true,
    );

    // R9 MF #2a + R10 MF #2: uppercase "NO" nitric-oxide exception uses strict two-tier matching:
    // ambiguous nouns ("treatment", "binding", "expression", etc.) NEVER strip without positive
    // local biochemical NO evidence AND NEVER strip after an English negation introducer!
    for (const [page, quote, label] of [
      [
        "There was NO treatment effect on survival.",
        "treatment effect on survival",
        "R10 MF #2: 'There was NO treatment effect on survival.' must return inconclusive + negationDetected",
      ],
      [
        "We observed NO binding to the receptor.",
        "binding to the receptor",
        "R10 MF #2: 'We observed NO binding to the receptor.' must return inconclusive + negationDetected",
      ],
      [
        "There was NO expression change in treated cells.",
        "expression change in treated cells",
        "R10 MF #2: 'There was NO expression change in treated cells.' must return inconclusive + negationDetected",
      ],
      [
        "Nitric oxide was measured. We found NO statistically significant difference in survival.",
        "statistically significant difference in survival",
        "R9 MF #2a / R10 MF #2: nitric oxide on page must NOT strip negation NO before statistically significant",
      ],
      [
        "Nitric oxide was measured. There was NO treatment effect on survival.",
        "treatment effect on survival",
        "R10 MF #2: local nitric oxide must NOT override 'There was NO treatment effect'",
      ],
    ] as const) {
      const res = verifyPassageInText(page, quote);
      assert.equal(res.verified, false, label);
      assert.equal(res.inconclusive, true, `${label} (inconclusive)`);
      assert.equal(res.negationDetected, true, `${label} (negationDetected)`);
    }
    // Distant nitric-oxide mention (>1 sentence away) must NOT license stripping ambiguous "NO levels":
    const distantNo = verifyPassageInText(
      "Nitric oxide was measured at baseline. Body weight remained constant across groups. Mice showed NO levels of toxicity above baseline.",
      "levels of toxicity above baseline",
    );
    assert.equal(distantNo.verified, false, "R10 MF #2: distant nitric oxide mention must NOT strip ambiguous NO");
    assert.equal(distantNo.inconclusive, true);
    assert.equal(distantNo.negationDetected, true);

    assert.equal(
      verifyPassageInText(
        "Nitric oxide was measured. We found NO statistically significant difference in survival.",
        "We found NO statistically significant difference in survival.",
      ).verified,
      true,
      "R9 MF #2a: full-sentence positive control must verify",
    );
    // Genuine direct nitric-oxide collocations still verify cleanly:
    assert.equal(
      verifyPassageInText(
        "Nitric oxide was measured. Elevated NO levels increased survival.",
        "increased survival",
      ).verified,
      true,
      "R9 MF #2a: genuine 'Elevated NO levels increased survival.' must verify",
    );
    assert.equal(
      verifyPassageInText(
        "NO-mediated signaling via the eNOS/NO and NO/cGMP pathway increased survival.",
        "increased survival",
      ).verified,
      true,
      "R9 MF #2a: direct NO-mediated / eNOS/NO / NO/cGMP collocations must verify",
    );

    // R11 MF #2 (Blocker 1): Airtight uppercase NO handling (ALL-CAPS guard, negation-introducer guard,
    // sentence-start guard, and biological donor/treatment exclusions).
    for (const [page, quote, label] of [
      [
        "NO DONOR CELLS WERE DETECTED IN RECIPIENT BLOOD.",
        "DONOR CELLS WERE DETECTED IN RECIPIENT BLOOD",
        "R11 MF #2: ALL-CAPS 'NO DONOR CELLS WERE DETECTED IN RECIPIENT BLOOD.' must return inconclusive + negationDetected",
      ],
      [
        "We found NO donor cells in recipient blood.",
        "donor cells in recipient blood",
        "R11 MF #2: 'We found NO donor cells in recipient blood.' must return inconclusive + negationDetected",
      ],
      [
        "Nitric oxide was measured. NO treatment effect was detected.",
        "treatment effect was detected",
        "R11 MF #2: neighboring 'Nitric oxide' must NOT strip sentence-start 'NO treatment effect'",
      ],
    ] as const) {
      const res = verifyPassageInText(page, quote);
      assert.equal(res.verified, false, label);
      assert.equal(res.inconclusive, true, `${label} (inconclusive)`);
      assert.equal(res.negationDetected, true, `${label} (negationDetected)`);
    }

    // R11 MF #2 positive controls: complete sentences of all 3 counterexamples + genuine NO donor & NO levels.
    for (const [page, quote, label] of [
      [
        "NO DONOR CELLS WERE DETECTED IN RECIPIENT BLOOD.",
        "NO DONOR CELLS WERE DETECTED IN RECIPIENT BLOOD.",
        "R11 MF #2 positive control: complete ALL-CAPS sentence verifies",
      ],
      [
        "We found NO donor cells in recipient blood.",
        "We found NO donor cells in recipient blood.",
        "R11 MF #2 positive control: complete 'We found NO donor cells...' sentence verifies",
      ],
      [
        "Nitric oxide was measured. NO treatment effect was detected.",
        "NO treatment effect was detected.",
        "R11 MF #2 positive control: complete 'NO treatment effect was detected.' sentence verifies",
      ],
      [
        "Nitric oxide was measured. Administration of the NO donor SNAP increased vasodilation.",
        "increased vasodilation",
        "R11 MF #2 positive control: genuine nitric oxide donor SNAP verifies",
      ],
      [
        "Nitric oxide was measured. Elevated NO levels increased survival.",
        "increased survival",
        "R11 MF #2 positive control: genuine elevated NO levels verifies",
      ],
    ] as const) {
      const res = verifyPassageInText(page, quote);
      assert.equal(res.verified, true, `${label}: ${JSON.stringify(res)}`);
    }

    // R12 Spec #1 (Astra): bare tissue names ("endothelial"/"endothelium") NEVER license stripping NO,
    // sentence-start guard applies to every Tier 2 biochemical noun, "NO <noun> of ..." is never stripped,
    // and hyphenated / multi-word biological "NO donor ..." phrases are never stripped.
    for (const [page, quote, label] of [
      [
        "NO release of cytokines was detected in endothelial cells.",
        "release of cytokines was detected in endothelial cells",
        "R12 Spec #1: 'NO release of cytokines was detected in endothelial cells.' must return inconclusive + negationDetected",
      ],
      [
        "In the endothelium, NO donor-derived cells were detected.",
        "donor-derived cells were detected",
        "R12 Spec #1: 'In the endothelium, NO donor-derived cells were detected.' must return inconclusive + negationDetected",
      ],
      [
        "In the endothelium, NO donor T cells were detected.",
        "donor T cells were detected",
        "R12 Spec #1: 'In the endothelium, NO donor T cells were detected.' must return inconclusive + negationDetected",
      ],
      [
        "Nitric oxide was measured. NO release was detected in endothelial cells.",
        "release was detected in endothelial cells",
        "R12 Spec #1: sentence-start 'NO release' must not be stripped even with nearby nitric oxide",
      ],
      [
        "Nitric oxide was measured. Elevated NO production of IL-6 was observed.",
        "production of IL-6 was observed",
        "R12 Spec #1: 'NO production of IL-6' must not be stripped even with nearby nitric oxide",
      ],
      [
        "Nitric oxide was measured. In the endothelium, NO donor-derived cells were detected.",
        "donor-derived cells were detected",
        "R12 Spec #1: hyphenated 'NO donor-derived' must not be stripped even with nearby nitric oxide",
      ],
      [
        "Nitric oxide was measured. In the endothelium, NO donor T cells were detected.",
        "donor T cells were detected",
        "R12 Spec #1: multi-word biological 'NO donor T cells' must not be stripped even with nearby nitric oxide",
      ],
      [
        "After genotyping, NO donor SNP was associated with graft rejection.",
        "donor SNP was associated with graft rejection",
        "R13 Must-Fix: ambiguous genetic 'SNP' must not self-license stripping 'NO donor SNP'",
      ],
      [
        "Nitric oxide was measured. After genotyping, NO donor SNP was associated with graft rejection.",
        "donor SNP was associated with graft rejection",
        "R13 Must-Fix: bare 'NO donor SNP' without determiner/definition must not be stripped even with nearby nitric oxide",
      ],
    ] as const) {
      const res = verifyPassageInText(page, quote);
      assert.equal(res.verified, false, label);
      assert.equal(res.inconclusive, true, `${label} (inconclusive)`);
      assert.equal(res.negationDetected, true, `${label} (negationDetected)`);
    }

    // R12 Spec #1 positive controls: full sentences of all 3 counterexamples + genuine nitric oxide cases.
    for (const [page, quote, label] of [
      [
        "NO release of cytokines was detected in endothelial cells.",
        "NO release of cytokines was detected in endothelial cells.",
        "R12 Spec #1 positive control: complete 'NO release of cytokines...' sentence verifies",
      ],
      [
        "After genotyping, NO donor SNP was associated with graft rejection.",
        "After genotyping, NO donor SNP was associated with graft rejection.",
        "R13 Must-Fix positive control: complete 'NO donor SNP' sentence verifies",
      ],
      [
        "Treatment with the NO donor sodium nitroprusside (SNP) increased vasodilation.",
        "increased vasodilation",
        "R13 Must-Fix positive control: explicitly defined 'NO donor sodium nitroprusside (SNP)' verifies",
      ],
      [
        "In the endothelium, NO donor-derived cells were detected.",
        "In the endothelium, NO donor-derived cells were detected.",
        "R12 Spec #1 positive control: complete 'NO donor-derived cells...' sentence verifies",
      ],
      [
        "In the endothelium, NO donor T cells were detected.",
        "In the endothelium, NO donor T cells were detected.",
        "R12 Spec #1 positive control: complete 'NO donor T cells...' sentence verifies",
      ],
      [
        "Nitric oxide was measured. Administration of the NO donor SNAP increased vasodilation.",
        "increased vasodilation",
        "R12 Spec #1 positive control: genuine NO donor SNAP verifies",
      ],
      [
        "Nitric oxide was measured. Elevated NO levels increased survival.",
        "increased survival",
        "R12 Spec #1 positive control: genuine elevated NO levels verifies",
      ],
    ] as const) {
      const res = verifyPassageInText(page, quote);
      assert.equal(res.verified, true, `${label}: ${JSON.stringify(res)}`);
    }

    // R9 MF #2b: "without any treatment" and bare "without treatment" must NEVER be stripped as benign!
    const r9WithoutAny = verifyPassageInText(
      "Tumor volumes decreased without any treatment.",
      "Tumor volumes decreased",
    );
    assert.equal(r9WithoutAny.verified, false, 'R9 MF #2b: "without any treatment" must NOT verify partial quote');
    assert.equal(r9WithoutAny.inconclusive, true);
    assert.equal(r9WithoutAny.negationDetected, true);
    assert.equal(
      verifyPassageInText(
        "Tumor volumes decreased without any treatment.",
        "Tumor volumes decreased without any treatment.",
      ).verified,
      true,
      'R9 MF #2b: full-sentence positive control for "without any treatment" must verify',
    );
    const r9WithoutBare = verifyPassageInText(
      "Tumor volumes decreased without treatment.",
      "Tumor volumes decreased",
    );
    assert.equal(r9WithoutBare.verified, false, 'R9 MF #2b: bare "without treatment" must NOT verify partial quote');
    assert.equal(r9WithoutBare.inconclusive, true);
    assert.equal(
      verifyPassageInText(
        "Without prior treatment, tumor volumes decreased.",
        "tumor volumes decreased",
      ).verified,
      true,
      'R9 MF #2b: "without prior treatment" remains benign',
    );

    // Round 5 SF Quotations: stored passage.inconclusiveReason must be cleanly bounded (<= 300 chars)!
    const longTail = `in mice, but did not improve survival in humans across ${"very long clinical subgroup description ".repeat(12)}centers.`;
    const tmpRoot = await mkdtemp(path.join(tmpdir(), "deep-dive-r5-quote-bound-"));
    try {
      const pDir = path.join(tmpRoot, "proj");
      await createProjectFolder(pDir, {
        id: "proj-quote-bound",
        title: "Quote Bound",
        question: "Q?",
        scopeNotes: "",
      });
      await writeFile(path.join(pDir, "sources", "note.txt"), `Treatment improved survival ${longTail}`, "utf8");
      const nowIso = new Date().toISOString();
      const baseP = await readProject(pDir);
      await writeProject(pDir, {
        ...baseP,
        claims: [
          {
            id: "clm-q",
            text: "Treatment improved survival.",
            evidence: [],
            authoredBy: { actor: "scientist" },
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ],
      });
      const runId = "run-r5-quote-bound";
      const stg = path.join(pDir, "work", "v2-runs", runId);
      await mkdir(stg, { recursive: true });
      await writeFile(
        path.join(stg, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: "chk-q-long",
              kind: "passage",
              title: "Long scope qualification",
              role: "primary",
              verdict: "supports",
              summary: "Treatment improved survival.",
              targetClaimIds: ["clm-q"],
              declaredInputs: ["note.txt"],
              passage: { sourceFile: "note.txt", page: 1, quote: "Treatment improved survival" },
            },
          ],
          changes: [],
        }),
        "utf8",
      );
      await ingestAgentProposal(pDir, runId, { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" }, { sandboxMode: "workspace-only" });
      const afterP = await readProject(pDir);
      const qChk = afterP.checks["chk-q-long"];
      assert.equal(qChk?.verdict, "inconclusive");
      assert.ok(qChk?.passage?.inconclusiveReason);
      assert.ok(
        qChk.passage.inconclusiveReason.length <= 300,
        `Expected inconclusiveReason <= 300 chars, got ${qChk.passage.inconclusiveReason.length}`,
      );
      assert.ok(
        qChk.passage.surroundingContext && qChk.passage.surroundingContext.length <= 600,
        `Expected surroundingContext <= 600 chars, got ${qChk.passage.surroundingContext?.length}`,
      );
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  test("Matrix 4a (R6 MF #1 unpinned recovery + SF cutoff-sweep rejected on two-group primary)", { timeout: 60_000 }, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v14-r6-matrix-"));
    const boardsDir = path.join(root, "projects");
    const dataDir = path.join(root, "data");
    const rendererDir = path.join(root, "renderer");
    const exportsDir = path.join(root, "exports");
    await Promise.all([
      mkdir(boardsDir, { recursive: true }),
      mkdir(dataDir, { recursive: true }),
      mkdir(rendererDir, { recursive: true }),
      mkdir(exportsDir, { recursive: true }),
    ]);
    await seedReadyV2PythonEnvForMatrix(dataDir);
    await writeFile(path.join(rendererDir, "index.html"), "<!doctype html><html><body>ok</body></html>\n", "utf8");

    const script = `import argparse, csv, json
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument("--params", required=True)
p.add_argument("--out", required=True)
a = p.parse_args()
params = json.loads(Path(a.params).read_text(encoding="utf-8"))
n_boot = int(params["n_boot"])
va, vb = [], []
with (Path("sources") / "trial.csv").open("r", encoding="utf-8") as fh:
    for row in csv.DictReader(fh):
        if row["condition"] == "drug":
            va.append(float(row["score"]))
        elif row["condition"] == "placebo":
            vb.append(float(row["score"]))
diff = round((sum(va) / len(va)) - (sum(vb) / len(vb)), 4)
out = Path(a.out); out.mkdir(parents=True, exist_ok=True)
(out / "figure.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="40"><text x="5" y="20">diff</text></svg>\\n', encoding="utf-8")
(out / "result.json").write_text(json.dumps({
    "verdict": "supports" if diff > 1.0 else "contradicts",
    "summary": f"drug vs placebo diff={diff} (n_boot={n_boot})",
    "metrics": {"diff": diff, "n_boot": n_boot},
    "figurePath": "figure.svg",
}) + "\\n", encoding="utf-8")
`;
    const twoGroupDesign = {
      input_csv: "trial.csv",
      value_column: "score",
      comparison: {
        kind: "two-group" as const,
        condition_column: "condition",
        group_a: "drug",
        group_b: "placebo",
        control_label: "sham",
      },
      unit_column: "sample_id",
      group_columns: ["site"],
      claimAssertion: "effect" as const,
    };

    let staleIdsToRemove: string[] = [];
    const fakeAgent: AgentProgram = {
      name: "Codex",
      defaultChoice: { model: "gpt-5.4" },
      async listModels() {
        return [{ name: "gpt-5.4", displayName: "gpt-5.4", efforts: [] }];
      },
      startRun(request: RunRequest) {
        const done = (async () => {
          if (request.instruction.includes("plan.json") && !request.instruction.includes("proposal.json")) {
            return;
          }
          const staging = request.extraWritableFolders?.[0];
          assert.ok(staging);
          await mkdir(path.join(staging, "scripts"), { recursive: true });
          if (request.instruction.includes("Adversarial Stress-Test Orchestrator")) {
            await writeFile(path.join(staging, "scripts", "neg_r6_v2.py"), createNegativeControlScript(), "utf8");
            await writeFile(
              path.join(staging, "proposal.json"),
              JSON.stringify({
                checks: [
                  {
                    id: "chk-r6-neg-v2",
                    kind: "data",
                    title: "Negative control on v2 primary",
                    role: "control",
                    targetCheckId: "chk-r6-v2",
                    targetLinks: [{ claimId: "clm-r6", role: "control" }],
                    declaredInputs: ["trial.csv"],
                    evidenceSourceKind: "measured",
                    scriptFile: "scripts/neg_r6_v2.py",
                    params: {
                      input_csv: "sources/trial.csv",
                      condition_column: "condition",
                      value_column: "score",
                      baseline_label: "placebo",
                      active_label: "drug",
                      control_label: "sham",
                      max_control_ratio: 0.5,
                      max_control_abs_effect: 0.5,
                      alpha: 0.05,
                    },
                  },
                ],
                changes: [],
              }),
              "utf8",
            );
          } else if (!request.instruction.includes("Re-run at n_boot=500")) {
            await writeFile(path.join(staging, "scripts", "pri1.py"), script, "utf8");
            await writeFile(
              path.join(staging, "proposal.json"),
              JSON.stringify({
                checks: [
                  {
                    id: "chk-r6-v1",
                    kind: "data",
                    title: "Primary drug vs placebo v1",
                    role: "primary",
                    targetClaimIds: ["clm-r6"],
                    declaredInputs: ["trial.csv"],
                    evidenceSourceKind: "measured",
                    design: twoGroupDesign,
                    scriptFile: "scripts/pri1.py",
                    params: { n_boot: 100, alpha: 0.05 },
                  },
                ],
                changes: [
                  {
                    kind: "add-claim",
                    claimId: "clm-r6",
                    proposedText: "Drug raises score over placebo by {{chk-r6-v1:diff}}.",
                    proposedRelevanceRole: "direct",
                    proposedRelevanceNote: "Direct drug vs placebo comparison.",
                    reason: "Initial analysis.",
                  },
                ],
              }),
              "utf8",
            );
          } else {
            await writeFile(path.join(staging, "scripts", "pri2.py"), script, "utf8");
            await writeFile(
              path.join(staging, "proposal.json"),
              JSON.stringify({
                checks: [
                  {
                    id: "chk-r6-v2",
                    kind: "data",
                    title: "Primary drug vs placebo v2",
                    role: "primary",
                    targetClaimIds: ["clm-r6"],
                    declaredInputs: ["trial.csv"],
                    evidenceSourceKind: "measured",
                    design: twoGroupDesign,
                    scriptFile: "scripts/pri2.py",
                    params: { n_boot: 500, alpha: 0.05 },
                  },
                ],
                changes: [
                  {
                    kind: "reword-claim",
                    claimId: "clm-r6",
                    proposedText: "Drug raises score over placebo by {{chk-r6-v2:diff}}.",
                    reason: "Update live value ref to chk-r6-v2.",
                  },
                  {
                    kind: "remove-evidence",
                    claimId: "clm-r6",
                    targetCheckId: "chk-r6-v1",
                    reason: "Remove obsolete primary check.",
                  },
                  ...staleIdsToRemove.map((id) => ({
                    kind: "remove-evidence",
                    claimId: "clm-r6",
                    targetCheckId: id,
                    reason: "Remove stale stress test targeting obsolete primary.",
                  })),
                ],
              }),
              "utf8",
            );
          }
        })();
        return { done, async stop() {} };
      },
    };

    const startR6Server = () =>
      startServer({
        boardsFolder: boardsDir,
        settingsFile: path.join(dataDir, "settings.json"),
        rendererFolder: rendererDir,
        agentPrograms: [fakeAgent],
        openSourcePage: async () => {},
        openExternalLink: async () => {},
        openSignInLink: async () => {},
        uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder: dataDir, uvDownload: pinUvDownload() },
      });

    let server = await startR6Server();
    const api = async <T>(
      urlPath: string,
      init: { method?: string; body?: unknown } = {},
    ): Promise<{ status: number; body: T }> => {
      const headers: Record<string, string> = { ...server.authHeaders };
      let bodyStr: string | undefined;
      if (init.body !== undefined) {
        headers["Content-Type"] = "application/json";
        bodyStr = JSON.stringify(init.body);
      }
      const res = await fetch(new URL(urlPath, server.url), {
        method: init.method ?? "GET",
        headers,
        ...(bodyStr !== undefined ? { body: bodyStr } : {}),
      });
      const text = await res.text();
      return { status: res.status, body: (text === "" ? undefined : JSON.parse(text)) as T };
    };

    const waitIdle = async (projectId: string): Promise<V2ProjectStateResponse> => {
      for (let i = 0; i < 200; i += 1) {
        const st = await api<V2ProjectStateResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}`);
        assert.equal(st.status, 200);
        if (st.body.activeRuns.length === 0 && !st.body.autopilot.isRunning) {
          return st.body;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error("Timed out waiting for idle");
    };

    try {
      const csvPath = path.join(root, "trial.csv");
      await writeFile(
        csvPath,
        [
          "sample_id,site,condition,age,score",
          "S1,SiteA,placebo,30,10.0",
          "S2,SiteA,placebo,35,10.2",
          "S3,SiteA,drug,55,20.0",
          "S4,SiteA,drug,60,20.3",
          "S5,SiteA,sham,45,10.1",
          "S6,SiteA,sham,46,9.9",
          "S7,SiteB,placebo,32,10.1",
          "S8,SiteB,placebo,38,9.8",
          "S9,SiteB,drug,58,19.9",
          "S10,SiteB,drug,62,20.4",
          "S11,SiteB,sham,44,10.0",
          "S12,SiteB,sham,47,10.2",
          "",
        ].join("\n"),
        "utf8",
      );

      const created = await api<V2ProjectStateResponse>("/api/v2/projects", {
        method: "POST",
        body: {
          title: "R6 Unpinned Recovery & Cutoff Guard",
          question: "Does drug raise score over placebo?",
          sourcePaths: [csvPath],
          startIntake: false,
        },
      });
      assert.equal(created.status, 201);
      const projectId = created.body.evaluated.project.id;

      const ask1 = await api<V2ProjectStateResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/ask`, {
        method: "POST",
        body: { prompt: "Analyze drug vs placebo." },
      });
      assert.equal(ask1.status, 202);
      let state = await waitIdle(projectId);
      assert.equal(state.evaluated.project.claims.find((c) => c.id === "clm-r6")?.reviewState, "unreviewed");

      // SF: Direct POST /claims/:claimId/break-it requesting cutoff-sweep on `age` targeting a two-group drug-vs-placebo primary
      // MUST be rejected (HTTP 409) for both explicit params AND auto-plan, and must NOT attach a cutoff-sweep check!
      const badCutoffExplicit = await api<{ error: string }>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/claims/clm-r6/break-it`,
        {
          method: "POST",
          body: {
            mode: "deterministic",
            deterministicKind: "cutoff-sweep",
            targetCheckId: "chk-r6-v1",
            sourceFile: "trial.csv",
            params: {
              input_csv: "trial.csv",
              threshold_column: "age",
              value_column: "score",
              baseline_cutoff: 45,
              cutoffs: [40, 45, 50],
            },
          },
        },
      );
      assert.equal(badCutoffExplicit.status, 409, `Expected 409 for explicit cutoff-sweep on two-group primary, got ${JSON.stringify(badCutoffExplicit)}`);
      assert.match(badCutoffExplicit.body.error, /two-group|cutoff-sweep/i);

      const badCutoffAuto = await api<{ error: string }>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/claims/clm-r6/break-it`,
        {
          method: "POST",
          body: {
            mode: "deterministic",
            deterministicKind: "cutoff-sweep",
            targetCheckId: "chk-r6-v1",
          },
        },
      );
      assert.equal(badCutoffAuto.status, 409);

      // Verify direct findTargetDesignMismatches also rejects cutoff-sweep targeting a two-group check!
      const priCheckObj = state.evaluated.project.checks["chk-r6-v1"]!;
      const directCutoffMismatches = findTargetDesignMismatches(
        { input_csv: "trial.csv", threshold_column: "age", value_column: "score", baseline_cutoff: 45, cutoffs: [40, 45, 50] },
        priCheckObj,
        undefined,
        { isCutoffSweep: true, builtInBreakItKind: "cutoff-sweep" },
      );
      assert.ok(directCutoffMismatches.length > 0, "findTargetDesignMismatches must reject cutoff-sweep on two-group target");
      assert.equal(
        Object.values(state.evaluated.project.checks).some((c) => c.builtInBreakItKind === "cutoff-sweep"),
        false,
        "No cutoff-sweep check may be created on two-group primary",
      );

      // Continue R6 MF #1 unpinned recovery WITHOUT pinning clm-r6!
      let neg1 = Object.values(state.evaluated.project.checks).find(
        (c) => c.builtInBreakItKind === "negative-control" && c.targetCheckId === "chk-r6-v1",
      );
      if (!neg1) {
        const runNeg = await api<V2ProjectStateResponse>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/claims/clm-r6/break-it`,
          { method: "POST", body: { mode: "deterministic", deterministicKind: "negative-control", targetCheckId: "chk-r6-v1" } },
        );
        assert.equal(runNeg.status, 200);
        state = runNeg.body;
        neg1 = Object.values(state.evaluated.project.checks).find(
          (c) => c.builtInBreakItKind === "negative-control" && c.targetCheckId === "chk-r6-v1",
        );
      }
      assert.ok(neg1);
      staleIdsToRemove = state.evaluated.project.claims
        .find((c) => c.id === "clm-r6")!
        .evidence.filter((e) => state.evaluated.project.checks[e.checkId]?.targetCheckId === "chk-r6-v1")
        .map((e) => e.checkId);

      const patched = await api<V2UpdateParamsResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/checks/chk-r6-v1/params`,
        { method: "PATCH", body: { paramsPatch: { n_boot: 500 } } },
      );
      assert.equal(patched.status, 200);
      assert.equal(patched.body.check.design, undefined);
      assert.equal(patched.body.state.evaluated.project.checks[neg1.id]?.verdict, "stale");

      const ask2 = await api<V2ProjectStateResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/ask`, {
        method: "POST",
        body: {
          prompt: "Re-run at n_boot=500 and remove obsolete evidence.",
          claimId: "clm-r6",
          allowWebSearch: false,
        },
      });
      assert.equal(ask2.status, 202);
      const afterAsk2 = await waitIdle(projectId);
      const pending = afterAsk2.evaluated.project.trackedChanges.filter((c) => c.status === "pending");
      const rewordChg = pending.find((c) => c.kind === "reword-claim");
      const remPrimaryChg = pending.find((c) => c.kind === "remove-evidence" && c.targetCheckId === "chk-r6-v1");
      const remStressChgs = pending.filter(
        (c) => c.kind === "remove-evidence" && c.targetCheckId !== undefined && staleIdsToRemove.includes(c.targetCheckId),
      );
      assert.ok(rewordChg, "reword-claim must remain pending on unpinned finding when asked from Finding Detail (claimId set)");
      assert.ok(remPrimaryChg, "remove-evidence for obsolete primary must remain pending on unpinned finding");
      assert.equal(remStressChgs.length, staleIdsToRemove.length);

      // Must block remove-evidence on chk-r6-v1 before accepting reword-claim (HTTP 409).
      const blockedRem = await api<{ error: string }>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/changes/${encodeURIComponent(remPrimaryChg.id)}/accept`,
        { method: "POST" },
      );
      assert.equal(blockedRem.status, 409);

      for (const ch of [rewordChg, remPrimaryChg, ...remStressChgs]) {
        const acc = await api<V2ProjectStateResponse>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/changes/${encodeURIComponent(ch.id)}/accept`,
          { method: "POST" },
        );
        assert.equal(acc.status, 200);
      }

      const primaryQId = state.evaluated.project.questions?.[0]?.id;
      const freshStress = await api<V2ProjectStateResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/claims/clm-r6/break-it`,
        {
          method: "POST",
          body: {
            mode: "agent",
            ...(primaryQId !== undefined ? { questionId: primaryQId } : {}),
          },
        },
      );
      assert.equal(freshStress.status, 202);
      const afterFreshStress = await waitIdle(projectId);
      assert.equal(afterFreshStress.lastError, undefined);
      assert.equal(afterFreshStress.evaluated.project.checks["chk-r6-neg-v2"]?.verdict, "supports");

      const clmBeforeConfirm = afterFreshStress.evaluated.claims.find((c) => c.claim.id === "clm-r6")!;
      if (clmBeforeConfirm.wordingConfirmBasis !== undefined && clmBeforeConfirm.predicates.T) {
        const conf = await api<V2ProjectStateResponse>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/claims/clm-r6/confirm-wording`,
          { method: "POST", body: { expectedBasis: clmBeforeConfirm.wordingConfirmBasis } },
        );
        assert.equal(conf.status, 200);
      }

      const exp1 = await api<V2ExportResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/export`, {
        method: "POST",
        body: { destinationFolder: path.join(exportsDir, "unpinned-m1") },
      });
      assert.equal(exp1.status, 201);
      const rep1 = await execFileAsync("python3", [exp1.body.runAllPath], {
        cwd: exp1.body.exportFolder,
        timeout: 30_000,
        encoding: "utf8",
      });
      assert.equal((JSON.parse(rep1.stdout) as { ok: boolean }).ok, true);

      // Reopen on fresh server + re-export!
      await server.close();
      server = await startR6Server();
      const reopened = await api<V2ProjectStateResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}`);
      assert.equal(reopened.status, 200);
      const reopenedClm = reopened.body.evaluated.claims.find((c) => c.claim.id === "clm-r6")!;
      assert.equal(reopenedClm.primaryStatus, "observed");
      assert.equal(reopenedClm.predicates.R, true);
      assert.equal(reopenedClm.predicates.T, false);

      const exp2 = await api<V2ExportResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/export`, {
        method: "POST",
        body: { destinationFolder: path.join(exportsDir, "unpinned-m2") },
      });
      assert.equal(exp2.status, 201);
      const rep2 = await execFileAsync("python3", [exp2.body.runAllPath], {
        cwd: exp2.body.exportFolder,
        timeout: 30_000,
        encoding: "utf8",
      });
      assert.equal((JSON.parse(rep2.stdout) as { ok: boolean }).ok, true);
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("Matrix 4b (R6 MF #5b): wide-table intake + sampling-record E2E for 7,001-col 1-row TSV without trailing newline and quoted embedded-newline 70k-char row 1 CSV", { timeout: 60_000 }, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v14-r6-mf5b-"));
    const boardsDir = path.join(root, "projects");
    const dataDir = path.join(root, "data");
    const rendererDir = path.join(root, "renderer");
    await Promise.all([
      mkdir(boardsDir, { recursive: true }),
      mkdir(dataDir, { recursive: true }),
      mkdir(rendererDir, { recursive: true }),
    ]);
    await seedReadyV2PythonEnvForMatrix(dataDir);
    await writeFile(path.join(rendererDir, "index.html"), "<!doctype html><html><body>ok</body></html>\n", "utf8");

    const noopAgent: AgentProgram = {
      name: "Codex",
      defaultChoice: { model: "gpt-5.4" },
      async listModels() {
        return [{ name: "gpt-5.4", displayName: "gpt-5.4", efforts: [] }];
      },
      startRun() {
        return { done: Promise.resolve(), async stop() {} };
      },
    };

    const server = await startServer({
      boardsFolder: boardsDir,
      settingsFile: path.join(dataDir, "settings.json"),
      rendererFolder: rendererDir,
      agentPrograms: [noopAgent],
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder: dataDir, uvDownload: pinUvDownload() },
    });

    const api = async <T>(
      urlPath: string,
      init: { method?: string; body?: unknown } = {},
    ): Promise<{ status: number; body: T }> => {
      const headers: Record<string, string> = { ...server.authHeaders };
      let bodyStr: string | undefined;
      if (init.body !== undefined) {
        headers["Content-Type"] = "application/json";
        bodyStr = JSON.stringify(init.body);
      }
      const res = await fetch(new URL(urlPath, server.url), {
        method: init.method ?? "GET",
        headers,
        ...(bodyStr !== undefined ? { body: bodyStr } : {}),
      });
      const text = await res.text();
      return { status: res.status, body: (text === "" ? undefined : JSON.parse(text)) as T };
    };

    try {
      // 1) 7,001-column TSV with 1 data row and NO final newline (matching sample boundary length)
      // 2) CSV with a quoted field containing an embedded newline followed by 70,000 chars in row 1
      const geneCols = Array.from({ length: 6999 }, (_, i) => `gene_${String(i + 1).padStart(5, "0")}`);
      const wideHeader = ["sample_id", "condition", ...geneCols].join("\t");
      const wideZeros = Array.from({ length: 6998 }, () => "1.0").join("\t");
      const wideNoNlPath = path.join(root, "wide_7001_one_row_no_nl.tsv");
      await writeFile(wideNoNlPath, `${wideHeader}\nS1\ttreated\t18.5\t${wideZeros}`, "utf8");

      const quotedNlPath = path.join(root, "quoted_nl_70k.csv");
      await writeFile(
        quotedNlPath,
        [
          "sample_id,condition,notes,value",
          `S1,treated,"line1\n${"x".repeat(70_000)}",18.5`,
          `S2,control,"normal note",10.1`,
          "",
        ].join("\n"),
        "utf8",
      );

      const wideCreated = await api<V2ProjectStateResponse>("/api/v2/projects", {
        method: "POST",
        body: {
          title: "MF #5b Wide Edge Cases Intake",
          question: "Do both wide edge-case tables classify as tabular?",
          sourcePaths: [wideNoNlPath, quotedNlPath],
          startIntake: false,
        },
      });
      assert.equal(wideCreated.status, 201);
      const wideProjectId = wideCreated.body.evaluated.project.id;
      const wideProjectDir = path.join(boardsDir, wideProjectId);

      const inspectedWide = await inspectSourcesQuick(wideProjectDir);
      const byName = new Map(inspectedWide.map((s) => [s.name, s]));
      const wideOneRow = byName.get("wide_7001_one_row_no_nl.tsv");
      const quotedNl = byName.get("quoted_nl_70k.csv");
      assert.equal(wideOneRow?.fileKind, "tabular", "7,001-col 1-row TSV without trailing newline must classify as tabular");
      assert.equal(wideOneRow?.columns?.length, 7001);
      assert.equal(quotedNl?.fileKind, "tabular", "CSV with quoted embedded newline + 70,000 chars in row 1 must classify as tabular");
      assert.deepEqual(quotedNl?.columns, ["sample_id", "condition", "notes", "value"]);

      for (const fileName of ["wide_7001_one_row_no_nl.tsv", "quoted_nl_70k.csv"]) {
        const hash = await sha256File(path.join(wideProjectDir, "sources", fileName));
        const missingId = await api<{ error: string }>(
          `/api/v2/projects/${encodeURIComponent(wideProjectId)}/sources/${encodeURIComponent(fileName)}/sampling-record`,
          {
            method: "PUT",
            body: {
              sourceHash: hash,
              sampledPopulation: "Cohort Edge",
              sampleIdSystem: "internal",
              cohortId: "cohort-edge",
            },
          },
        );
        assert.equal(missingId.status, 400, `${fileName} must require sampleIdColumn on sampling-record PUT`);

        const confirmed = await api<V2UpsertSourceSamplingRecordResponse>(
          `/api/v2/projects/${encodeURIComponent(wideProjectId)}/sources/${encodeURIComponent(fileName)}/sampling-record`,
          {
            method: "PUT",
            body: {
              sourceHash: hash,
              sampledPopulation: "Cohort Edge",
              sampleIdSystem: "internal",
              sampleIdColumn: "sample_id",
              cohortId: "cohort-edge",
            },
          },
        );
        assert.equal(confirmed.status, 200, `${fileName} sampling-record PUT failed: ${JSON.stringify(confirmed.body)}`);
        assert.equal(confirmed.body.record.sampleIdColumn, "sample_id");
      }

      // R7 SF 2 & SF 3:
      // (a) Quick Confound streams `.tsv.gz` without hitting the 128 MiB in-memory reader.
      // (b) PUT /sampling-record surfaces `warnings` and `idRefreshWarning` when ID re-extraction fails on an existing check.
      const gzTsvPath = path.join(root, "confound_stream.tsv.gz");
      const gzTsvContent = [
        "# Plate metadata comment",
        "sample_id\tsite\tcondition\tvalue",
        "S1\tSiteA\tvehicle\t10.0",
        "S2\tSiteA\ttreated\t18.0",
        "S3\tSiteA\tvehicle\t10.2",
        "S4\tSiteA\ttreated\t18.1",
        "S5\tSiteB\tvehicle\t10.1",
        "S6\tSiteB\ttreated\t17.9",
        "S7\tSiteB\tvehicle\t9.9",
        "S8\tSiteB\ttreated\t18.2",
        "",
      ].join("\n");
      await writeFile(gzTsvPath, gzipSync(Buffer.from(gzTsvContent, "utf8")));

      const brokenOtherPath = path.join(root, "broken_other.csv");
      // First 64 KiB is valid CSV so classification & header check succeed, while a malformed row later
      // in the file causes full-stream sample ID re-extraction to fail during PUT /sampling-record.
      const validFillerRows = Array.from({ length: 4500 }, (_, i) => `S${i + 1},${(10 + (i % 5)).toFixed(1)}`);
      await writeFile(
        brokenOtherPath,
        ["sample_id,value", ...validFillerRows, '"unterminated_quote,1.0', ""].join("\n"),
        "utf8",
      );

      const sfBrokenProtocolPath = path.join(root, "protocol.pdf");
      await writeFile(sfBrokenProtocolPath, "%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "utf8");

      // R8 SF C: R-row-names TSV.gz with omitted first header, recognizable site/condition columns,
      // and a 300k-char quoted note crossing the 64 KiB gzip prefix -> Quick Confound must detect
      // hasRRowNames (NOT shift columns) and stream across the 300k note to pick subgroup-reversal!
      const rRowNamesGzPath = path.join(root, "r_rownames_300k.tsv.gz");
      const longNote300k = "N".repeat(300_000);
      const rRowNamesTsvContent = [
        "site\tcondition\tnotes\tvalue",
        "R1\tSiteA\tvehicle\tshort\t10.0",
        "R2\tSiteA\ttreated\tshort\t18.0",
        "R3\tSiteA\tvehicle\tshort\t10.2",
        "R4\tSiteA\ttreated\tshort\t18.1",
        `R5\tSiteB\tvehicle\t"${longNote300k}"\t10.1`,
        "R6\tSiteB\ttreated\tshort\t17.9",
        "R7\tSiteB\tvehicle\tshort\t9.9",
        "R8\tSiteB\ttreated\tshort\t18.2",
        "",
      ].join("\n");
      await writeFile(rRowNamesGzPath, gzipSync(Buffer.from(rRowNamesTsvContent, "utf8")));

      const sfProjResp = await api<V2ProjectStateResponse>("/api/v2/projects", {
        method: "POST",
        body: {
          title: "R7 SF2 Quick Confound & SF3 Warning",
          question: "Does treated increase value across sites?",
          sourcePaths: [gzTsvPath, brokenOtherPath, sfBrokenProtocolPath, rRowNamesGzPath],
          startIntake: false,
        },
      });
      assert.equal(sfProjResp.status, 201);
      const sfProjId = sfProjResp.body.evaluated.project.id;
      const sfProjDir = path.join(boardsDir, sfProjId);
      const gzHash = await sha256File(path.join(sfProjDir, "sources", "confound_stream.tsv.gz"));
      const brokenHash = await sha256File(path.join(sfProjDir, "sources", "broken_other.csv"));
      const protocolHash = await sha256File(path.join(sfProjDir, "sources", "protocol.pdf"));
      const rRowNamesGzHash = await sha256File(path.join(sfProjDir, "sources", "r_rownames_300k.tsv.gz"));
      const sfNow = "2026-12-29T14:00:00.000Z";
      const sfBaseProj = await readProject(sfProjDir);
      const sfPrimaryCheck: Check = {
        id: "chk-sf-gz-pri",
        kind: "data",
        title: "Primary gzip TSV comparison",
        role: "primary",
        verdict: "supports",
        summary: "Treated > vehicle.",
        declaredInputs: ["confound_stream.tsv.gz"],
        evidenceSourceKind: "measured",
        scriptPath: "checks/chk-sf-gz-pri/script.py",
        paramsPath: "checks/chk-sf-gz-pri/params.json",
        outDir: "checks/chk-sf-gz-pri/out",
        design: {
          input_csv: "confound_stream.tsv.gz",
          value_column: "value",
          comparison: {
            kind: "two-group",
            condition_column: "condition",
            group_a: "treated",
            group_b: "vehicle",
          },
          unit_column: "sample_id",
          group_columns: ["site"],
        },
        dataUnit: {
          unitColumn: "sample_id",
          unitIds: ["S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8"],
          inputHashes: [gzHash],
          derivedFromHashes: [],
          cohortIds: [],
          rowFingerprintCounts: {},
        },
        lastRun: {
          command: "python3",
          args: ["script.py"],
          pythonVersion: "3.12.0",
          exitCode: 0,
          scriptHash: "1".repeat(64),
          paramsHash: "2".repeat(64),
          inputHashes: {
            "confound_stream.tsv.gz": gzHash,
          },
          inputFileKinds: {
            "confound_stream.tsv.gz": "tabular",
          },
          resultHash: "3".repeat(64),
          ranAt: sfNow,
          durationMs: 10,
        },
        result: {
          verdict: "supports",
          summary: "Treated > vehicle.",
          metrics: { diff: 8.0 },
        },
        authoredBy: { actor: "agent" },
        createdAt: sfNow,
      };
      const sfBrokenCheck: Check = {
        id: "chk-sf-broken-id",
        kind: "data",
        title: "Check with malformed body row",
        role: "context",
        verdict: "supports",
        summary: "Legacy check.",
        declaredInputs: ["broken_other.csv"],
        evidenceSourceKind: "measured",
        scriptPath: "checks/chk-sf-broken-id/script.py",
        paramsPath: "checks/chk-sf-broken-id/params.json",
        outDir: "checks/chk-sf-broken-id/out",
        dataUnit: {
          unitColumn: "sample_id",
          unitIds: ["S1"],
          inputHashes: [brokenHash],
          derivedFromHashes: [],
          cohortIds: [],
          rowFingerprintCounts: {},
        },
        lastRun: {
          command: "python3",
          args: ["script.py"],
          pythonVersion: "3.12.0",
          exitCode: 0,
          scriptHash: "4".repeat(64),
          paramsHash: "5".repeat(64),
          inputHashes: {
            "broken_other.csv": brokenHash,
          },
          inputFileKinds: {
            "broken_other.csv": "tabular",
          },
          resultHash: "6".repeat(64),
          ranAt: sfNow,
          durationMs: 10,
        },
        result: {
          verdict: "supports",
          summary: "Legacy check.",
          metrics: { n: 1 },
        },
        authoredBy: { actor: "agent" },
        createdAt: sfNow,
      };
      const sfBrokenMultiCheck: Check = {
        id: "chk-sf-broken-multi",
        kind: "data",
        title: "Multi-input check (protocol.pdf + malformed CSV)",
        role: "context",
        verdict: "supports",
        summary: "Legacy multi-input check.",
        declaredInputs: ["broken_other.csv", "protocol.pdf"],
        evidenceSourceKind: "measured",
        scriptPath: "checks/chk-sf-broken-multi/script.py",
        paramsPath: "checks/chk-sf-broken-multi/params.json",
        outDir: "checks/chk-sf-broken-multi/out",
        dataUnit: {
          unitColumn: "sample_id",
          unitIds: ["S1", "S2"],
          inputHashes: [brokenHash, protocolHash],
          derivedFromHashes: [],
          cohortIds: [],
          rowFingerprintCounts: {},
        },
        lastRun: {
          command: "python3",
          args: ["script.py"],
          pythonVersion: "3.12.0",
          exitCode: 0,
          scriptHash: "7".repeat(64),
          paramsHash: "8".repeat(64),
          inputHashes: {
            "broken_other.csv": brokenHash,
            "protocol.pdf": protocolHash,
          },
          inputFileKinds: {
            "broken_other.csv": "tabular",
            "protocol.pdf": "pdf",
          },
          resultHash: "9".repeat(64),
          ranAt: sfNow,
          durationMs: 10,
        },
        result: {
          verdict: "supports",
          summary: "Legacy multi-input check.",
          metrics: { n: 2 },
        },
        authoredBy: { actor: "agent" },
        createdAt: sfNow,
      };
      const sfRRowNamesPrimaryCheck: Check = {
        id: "chk-sf-rrow-pri",
        kind: "data",
        title: "Primary R-row-names 300k gzip TSV comparison",
        role: "primary",
        verdict: "supports",
        summary: "Treated > vehicle.",
        declaredInputs: ["r_rownames_300k.tsv.gz"],
        evidenceSourceKind: "measured",
        scriptPath: "checks/chk-sf-rrow-pri/script.py",
        paramsPath: "checks/chk-sf-rrow-pri/params.json",
        outDir: "checks/chk-sf-rrow-pri/out",
        design: {
          input_csv: "r_rownames_300k.tsv.gz",
          value_column: "value",
          comparison: {
            kind: "two-group",
            condition_column: "condition",
            group_a: "treated",
            group_b: "vehicle",
          },
          unit_column: "__row_name",
          group_columns: ["site"],
        },
        dataUnit: {
          unitColumn: "__row_name",
          unitIds: ["R1", "R2", "R3", "R4", "R5", "R6", "R7", "R8"],
          inputHashes: [rRowNamesGzHash],
          derivedFromHashes: [],
          cohortIds: [],
          rowFingerprintCounts: {},
        },
        lastRun: {
          command: "python3",
          args: ["script.py"],
          pythonVersion: "3.12.0",
          exitCode: 0,
          scriptHash: "a".repeat(64),
          paramsHash: "b".repeat(64),
          inputHashes: {
            "r_rownames_300k.tsv.gz": rRowNamesGzHash,
          },
          inputFileKinds: {
            "r_rownames_300k.tsv.gz": "tabular",
          },
          resultHash: "c".repeat(64),
          ranAt: sfNow,
          durationMs: 10,
        },
        result: {
          verdict: "supports",
          summary: "Treated > vehicle.",
          metrics: { diff: 8.0 },
        },
        authoredBy: { actor: "agent" },
        createdAt: sfNow,
      };
      await writeProject(sfProjDir, {
        ...sfBaseProj,
        checks: {
          ...sfBaseProj.checks,
          [sfPrimaryCheck.id]: sfPrimaryCheck,
          [sfBrokenCheck.id]: sfBrokenCheck,
          [sfBrokenMultiCheck.id]: sfBrokenMultiCheck,
          [sfRRowNamesPrimaryCheck.id]: sfRRowNamesPrimaryCheck,
        },
        claims: [
          {
            id: "clm-sf-gz",
            text: "Treated raises value over vehicle.",
            evidence: [
              { checkId: sfPrimaryCheck.id, role: "primary" },
              { checkId: sfBrokenCheck.id, role: "context" },
              { checkId: sfBrokenMultiCheck.id, role: "context" },
            ],
            authoredBy: { actor: "scientist" },
            createdAt: sfNow,
            updatedAt: sfNow,
          },
          {
            id: "clm-sf-rrow",
            text: "Treated raises value over vehicle in R-row-names TSV.",
            evidence: [{ checkId: sfRRowNamesPrimaryCheck.id, role: "primary" }],
            authoredBy: { actor: "scientist" },
            createdAt: sfNow,
            updatedAt: sfNow,
          },
        ],
        updatedAt: sfNow,
      });

      // SF 2: Quick Confound on `.tsv.gz` streams cleanly and launches subgroup-reversal!
      const qcResp = await api<{ state: V2ProjectStateResponse; check: Check }>(
        `/api/v2/projects/${encodeURIComponent(sfProjId)}/claims/clm-sf-gz/quick-confound`,
        { method: "POST", body: { column: "site" } },
      );
      assert.equal(qcResp.status, 200, `Quick Confound on .tsv.gz failed: ${JSON.stringify(qcResp.body)}`);
      assert.equal(
        qcResp.body.check.builtInBreakItKind,
        "subgroup-reversal",
        "Streaming Quick Confound on .tsv.gz with 2 multi-arm strata must run subgroup-reversal",
      );
      assert.ok(qcResp.body.state.evaluated.project.checks[qcResp.body.check.id]);

      // R8 SF C: Quick Confound on R-row-names `.tsv.gz` with omitted first header & 300k quoted note
      // crossing the 64 KiB gzip prefix must NOT shift columns and must launch subgroup-reversal!
      const qcRRowResp = await api<{ state: V2ProjectStateResponse; check: Check }>(
        `/api/v2/projects/${encodeURIComponent(sfProjId)}/claims/clm-sf-rrow/quick-confound`,
        { method: "POST", body: { column: "site" } },
      );
      assert.equal(
        qcRRowResp.status,
        200,
        `Quick Confound on R-row-names 300k .tsv.gz failed: ${JSON.stringify(qcRRowResp.body)}`,
      );
      assert.equal(
        qcRRowResp.body.check.builtInBreakItKind,
        "subgroup-reversal",
        "Quick Confound on R-row-names 300k .tsv.gz must detect R row names without shifting columns and launch subgroup-reversal",
      );

      // SF 3 + R8 SF B: PUT /sampling-record when ID re-extraction fails on BOTH single-input chk-sf-broken-id
      // AND multi-input chk-sf-broken-multi (protocol.pdf + broken_other.csv) must surface warnings/idRefreshWarning
      // AND preserve prior unitIds without overwriting them with []!
      const warnResp = await api<V2UpsertSourceSamplingRecordResponse>(
        `/api/v2/projects/${encodeURIComponent(sfProjId)}/sources/${encodeURIComponent("broken_other.csv")}/sampling-record`,
        {
          method: "PUT",
          body: {
            sourceHash: brokenHash,
            sampledPopulation: "Broken Body Cohort",
            sampleIdSystem: "internal",
            sampleIdColumn: "sample_id",
            cohortId: "cohort-broken",
          },
        },
      );
      assert.equal(warnResp.status, 200, `sampling-record PUT failed: ${JSON.stringify(warnResp.body)}`);
      assert.ok(
        Array.isArray(warnResp.body.warnings) && warnResp.body.warnings.length >= 2,
        `Expected warnings for both single- and multi-input checks, got ${JSON.stringify(warnResp.body.warnings)}`,
      );
      assert.ok(
        warnResp.body.warnings.some((w) => w.includes("chk-sf-broken-id")),
        `Expected warning naming chk-sf-broken-id, got ${JSON.stringify(warnResp.body.warnings)}`,
      );
      assert.ok(
        warnResp.body.warnings.some((w) => w.includes("chk-sf-broken-multi")),
        `Expected warning naming multi-input chk-sf-broken-multi, got ${JSON.stringify(warnResp.body.warnings)}`,
      );
      assert.ok(
        typeof warnResp.body.idRefreshWarning === "string" &&
          warnResp.body.idRefreshWarning.includes("chk-sf-broken-id") &&
          warnResp.body.idRefreshWarning.includes("chk-sf-broken-multi"),
        `Expected idRefreshWarning naming both broken checks, got ${JSON.stringify(warnResp.body.idRefreshWarning)}`,
      );
      assert.deepEqual(
        warnResp.body.state.evaluated.project.checks["chk-sf-broken-multi"]?.dataUnit.unitIds,
        ["S1", "S2"],
        "Multi-input sampling refresh failure must preserve prior unitIds instead of overwriting with []",
      );
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("Matrix 5 (R8 MF #1): UI Stress-test agent route rejects targeted break-it with params={} and no shared verified measured file (protocol.pdf alone does not suffice)", { timeout: 60_000 }, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v14-r8-mf1-"));
    const boardsDir = path.join(root, "projects");
    const dataDir = path.join(root, "data");
    const rendererDir = path.join(root, "renderer");
    await Promise.all([
      mkdir(boardsDir, { recursive: true }),
      mkdir(dataDir, { recursive: true }),
      mkdir(rendererDir, { recursive: true }),
    ]);
    await seedReadyV2PythonEnvForMatrix(dataDir);
    await writeFile(path.join(rendererDir, "index.html"), "<!doctype html><html><body>ok</body></html>\n", "utf8");

    const csvA = path.join(root, "a.csv");
    const csvB = path.join(root, "b.csv");
    const csvUnrelated = path.join(root, "unrelated.csv");
    const protocolPdf = path.join(root, "protocol.pdf");
    await writeFile(
      csvA,
      ["sample_id,condition,value", "A1,vehicle,10.0", "A2,treated,20.0", "A3,vehicle,10.4", "A4,treated,20.2", ""].join("\n"),
      "utf8",
    );
    await writeFile(
      csvB,
      ["sample_id,condition,value", "B1,vehicle,11.0", "B2,treated,21.0", "B3,vehicle,11.3", "B4,treated,21.5", ""].join("\n"),
      "utf8",
    );
    await writeFile(
      csvUnrelated,
      ["sample_id,condition,value", "U1,vehicle,5.0", "U2,treated,5.1", ""].join("\n"),
      "utf8",
    );
    await writeFile(protocolPdf, "%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "utf8");

    let stressAttempt = 0;
    const trivialPassScript = [
      "import argparse, json, os",
      "parser = argparse.ArgumentParser()",
      "parser.add_argument('--params', required=True)",
      "parser.add_argument('--out', required=True)",
      "args = parser.parse_args()",
      "os.makedirs(args.out, exist_ok=True)",
      "with open(os.path.join(args.out, 'figure.svg'), 'w', encoding='utf-8') as f:",
      "    f.write('<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"80\" height=\"40\"><rect width=\"80\" height=\"40\" fill=\"#fff\"/></svg>')",
      "with open(os.path.join(args.out, 'result.json'), 'w', encoding='utf-8') as f:",
      "    json.dump({'verdict': 'supports', 'summary': 'Stress test passed.', 'metrics': {'ok': 1}, 'figurePath': 'figure.svg'}, f)",
      "",
    ].join("\n");

    const stressAgent: AgentProgram = {
      name: "Codex",
      defaultChoice: { model: "gpt-5.4" },
      async listModels() {
        return [{ name: "gpt-5.4", displayName: "gpt-5.4", efforts: [] }];
      },
      startRun(request: RunRequest) {
        const done = (async () => {
          if (request.instruction.includes("plan.json") && !request.instruction.includes("proposal.json")) {
            return;
          }
          const staging = request.extraWritableFolders?.[0];
          assert.ok(staging, "Expected staging dir");
          await mkdir(path.join(staging, "scripts"), { recursive: true });
          if (stressAttempt === 1) {
            await writeFile(path.join(staging, "scripts", "bad_bi.py"), trivialPassScript, "utf8");
            await writeFile(
              path.join(staging, "proposal.json"),
              JSON.stringify({
                checks: [
                  {
                    id: "chk-bad-bi",
                    kind: "data",
                    title: "Unrelated targeted stress test",
                    role: "break-it",
                    targetCheckId: "chk-a",
                    targetLinks: [{ claimId: "clm-r8-target", role: "break-it" }],
                    declaredInputs: ["unrelated.csv", "protocol.pdf"],
                    evidenceSourceKind: "measured",
                    scriptFile: "scripts/bad_bi.py",
                    params: {},
                  },
                ],
                changes: [],
              }),
              "utf8",
            );
          } else {
            await writeFile(path.join(staging, "scripts", "good_bi.py"), trivialPassScript, "utf8");
            await writeFile(
              path.join(staging, "proposal.json"),
              JSON.stringify({
                checks: [
                  {
                    id: "chk-good-bi",
                    kind: "data",
                    title: "Valid targeted stress test on a.csv",
                    role: "break-it",
                    targetCheckId: "chk-a",
                    targetLinks: [{ claimId: "clm-r8-target", role: "break-it" }],
                    declaredInputs: ["a.csv"],
                    evidenceSourceKind: "measured",
                    scriptFile: "scripts/good_bi.py",
                    params: {},
                  },
                ],
                changes: [],
              }),
              "utf8",
            );
          }
        })();
        return { done, async stop() {} };
      },
    };

    const server = await startServer({
      boardsFolder: boardsDir,
      settingsFile: path.join(dataDir, "settings.json"),
      rendererFolder: rendererDir,
      agentPrograms: [stressAgent],
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder: dataDir, uvDownload: pinUvDownload() },
    });

    const api = async <T>(
      urlPath: string,
      init: { method?: string; body?: unknown } = {},
    ): Promise<{ status: number; body: T }> => {
      const headers: Record<string, string> = { ...server.authHeaders };
      let bodyStr: string | undefined;
      if (init.body !== undefined) {
        headers["Content-Type"] = "application/json";
        bodyStr = JSON.stringify(init.body);
      }
      const res = await fetch(new URL(urlPath, server.url), {
        method: init.method ?? "GET",
        headers,
        ...(bodyStr !== undefined ? { body: bodyStr } : {}),
      });
      const text = await res.text();
      return { status: res.status, body: (text === "" ? undefined : JSON.parse(text)) as T };
    };

    const waitIdle = async (projectId: string): Promise<V2ProjectStateResponse> => {
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        const st = await api<V2ProjectStateResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}`);
        if (st.body.activeRuns.length === 0) return st.body;
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error("Timed out waiting for stress-test run to become idle");
    };

    try {
      const created = await api<V2ProjectStateResponse>("/api/v2/projects", {
        method: "POST",
        body: {
          title: "R8 MF #1 Targeted Break-It Measured-File Overlap",
          question: "Does treatment increase value across cohorts A and B?",
          sourcePaths: [csvA, csvB, csvUnrelated, protocolPdf],
          startIntake: false,
        },
      });
      assert.equal(created.status, 201);
      const projectId = created.body.evaluated.project.id;
      const projectDir = path.join(boardsDir, projectId);
      const hashA = await sha256File(path.join(projectDir, "sources", "a.csv"));
      const hashB = await sha256File(path.join(projectDir, "sources", "b.csv"));
      const hashPdf = await sha256File(path.join(projectDir, "sources", "protocol.pdf"));
      const now = "2026-12-30T09:00:00.000Z";

      // Seed two independent confirmed primaries (chk-a on a.csv + protocol.pdf, chk-b on b.csv), BOTH without design,
      // and execute them cleanly on disk so their script/params/result/input hashes are genuinely fresh!
      const baseProj = await readProject(projectDir);
      const chkA: Check = {
        id: "chk-a",
        kind: "data",
        title: "Primary A (a.csv + protocol.pdf, no design)",
        role: "primary",
        verdict: "inconclusive",
        summary: "Cohort A supports treatment.",
        declaredInputs: ["a.csv", "protocol.pdf"],
        evidenceSourceKind: "measured",
        scriptPath: "checks/chk-a/script.py",
        paramsPath: "checks/chk-a/params.json",
        outDir: "checks/chk-a/out",
        dataUnit: {
          unitColumn: "sample_id",
          unitKind: "global",
          unitIds: ["A1", "A2", "A3", "A4"],
          inputHashes: [hashA, hashPdf],
          derivedFromHashes: [],
          cohortIds: ["cohort-a"],
          rowFingerprintCounts: { rA1: 1, rA2: 1, rA3: 1, rA4: 1 },
        },
        authoredBy: { actor: "agent" },
        createdAt: now,
      };
      const chkB: Check = {
        id: "chk-b",
        kind: "data",
        title: "Primary B (b.csv, no design)",
        role: "primary",
        verdict: "inconclusive",
        summary: "Cohort B supports treatment.",
        declaredInputs: ["b.csv"],
        evidenceSourceKind: "measured",
        scriptPath: "checks/chk-b/script.py",
        paramsPath: "checks/chk-b/params.json",
        outDir: "checks/chk-b/out",
        dataUnit: {
          unitColumn: "sample_id",
          unitKind: "global",
          unitIds: ["B1", "B2", "B3", "B4"],
          inputHashes: [hashB],
          derivedFromHashes: [],
          cohortIds: ["cohort-b"],
          rowFingerprintCounts: { rB1: 1, rB2: 1, rB3: 1, rB4: 1 },
        },
        authoredBy: { actor: "agent" },
        createdAt: now,
      };
      await writeCheckFiles(projectDir, chkA, { script: trivialPassScript, params: {} });
      await writeCheckFiles(projectDir, chkB, { script: trivialPassScript, params: {} });
      await writeProject(projectDir, {
        ...baseProj,
        requireBreakItForReplication: true,
        checks: { ...baseProj.checks, "chk-a": chkA, "chk-b": chkB },
        claims: [
          {
            id: "clm-r8-target",
            text: "Treatment increases value in cohorts A and B.",
            evidence: [
              { checkId: "chk-a", role: "primary" },
              { checkId: "chk-b", role: "primary" },
            ],
            authoredBy: { actor: "scientist" },
            createdAt: now,
            updatedAt: now,
          },
        ],
        sourceSamplingRecords: {
          "a.csv": {
            sourceFile: "a.csv",
            sourceHash: hashA,
            sampledPopulation: "Cohort A",
            sampleIdSystem: "global",
            sampleIdColumn: "sample_id",
            cohortId: "cohort-a",
            confirmedBy: "scientist",
            confirmedAt: now,
          },
          "b.csv": {
            sourceFile: "b.csv",
            sourceHash: hashB,
            sampledPopulation: "Cohort B",
            sampleIdSystem: "global",
            sampleIdColumn: "sample_id",
            cohortId: "cohort-b",
            confirmedBy: "scientist",
            confirmedAt: now,
          },
        },
        updatedAt: now,
      });
      const runA = await runDataCheck(projectDir, "chk-a");
      const runB = await runDataCheck(projectDir, "chk-b");
      assert.equal(runA.check.verdict, "supports");
      assert.equal(runB.check.verdict, "supports");
      const executedChkA = runA.check;

      const beforeStress = await api<V2ProjectStateResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}`);
      const claimBefore = beforeStress.body.evaluated.claims.find((c) => c.claim.id === "clm-r8-target")!;
      assert.equal(claimBefore.predicates.S, true, "Claim must start Supported");
      assert.equal(claimBefore.predicates.R, false, "Claim must NOT be Replicated before a valid break-it check");

      // 1. UI Stress-test agent route proposing targetCheckId="chk-a", params={}, declaredInputs=["unrelated.csv","protocol.pdf"]
      //    MUST NOT bind targetCheckId / targetCheckRunHash and claim MUST stay Supported (NOT Replicated)!
      stressAttempt = 1;
      const badStress = await api<V2ProjectStateResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/claims/clm-r8-target/break-it`,
        { method: "POST", body: { mode: "agent" } },
      );
      assert.equal(badStress.status, 202);
      const afterBad = await waitIdle(projectId);
      assert.equal(
        afterBad.evaluated.project.checks["chk-bad-bi"],
        undefined,
        "Targeted break-it sharing only protocol.pdf (no verified measured file) with chk-a must be rejected",
      );
      const claimAfterBad = afterBad.evaluated.claims.find((c) => c.claim.id === "clm-r8-target")!;
      assert.equal(claimAfterBad.predicates.S, true, "Claim must remain Supported");
      assert.equal(
        claimAfterBad.predicates.R,
        false,
        "Claim must NOT become Replicated from a stress test on unrelated.csv + protocol.pdf",
      );

      // 2. UI Stress-test agent route proposing targetCheckId="chk-a", params={}, declaredInputs=["a.csv"]
      //    MUST bind targetCheckId + targetCheckRunHash and promote the claim to Replicated!
      stressAttempt = 2;
      const goodStress = await api<V2ProjectStateResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/claims/clm-r8-target/break-it`,
        { method: "POST", body: { mode: "agent" } },
      );
      assert.equal(goodStress.status, 202);
      const afterGood = await waitIdle(projectId);
      assert.equal(afterGood.lastError, undefined, `Unexpected error on valid stress test: ${afterGood.lastError}`);
      const goodCheck = afterGood.evaluated.project.checks["chk-good-bi"];
      assert.ok(goodCheck, "Expected valid targeted break-it check chk-good-bi");
      assert.equal(goodCheck.targetCheckId, "chk-a");
      assert.equal(goodCheck.targetCheckRunHash, computeTargetCheckRunHash(executedChkA));
      const claimAfterGood = afterGood.evaluated.claims.find((c) => c.claim.id === "clm-r8-target")!;
      assert.equal(claimAfterGood.predicates.S, true);
      assert.equal(
        claimAfterGood.predicates.R,
        true,
        "Valid targeted break-it on a.csv must promote the two-independent-primary claim to Replicated",
      );
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("Matrix 6 (R9 MF #1b + R10 MF #1b + SF #4): Quick Confound rejects <2 comparable usable strata (site Y B=NA) and achieves plain vs gzip parity with full resolved layout + table_headers on # preamble + 70k note fixture", { timeout: 60_000 }, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v14-r9-qc-"));
    const boardsDir = path.join(root, "projects");
    const dataDir = path.join(root, "data");
    const rendererDir = path.join(root, "renderer");
    await Promise.all([
      mkdir(boardsDir, { recursive: true }),
      mkdir(dataDir, { recursive: true }),
      mkdir(rendererDir, { recursive: true }),
    ]);
    await seedReadyV2PythonEnvForMatrix(dataDir);
    await writeFile(path.join(rendererDir, "index.html"), "<!doctype html><html><body>ok</body></html>\n", "utf8");

    // SF #4 fixture: Site X has usable A=5, B=1; Site Y has A=6, B=NA -> only 1 site has usable outcomes in both groups!
    const naConfoundPath = path.join(root, "site_na_confound.csv");
    await writeFile(
      naConfoundPath,
      [
        "sample_id,site,group,value",
        "S1,X,A,5",
        "S2,X,B,1",
        "S3,Y,A,6",
        "S4,Y,B,NA",
        "",
      ].join("\n"),
      "utf8",
    );

    // Zero-preamble standard fixture to verify table_skip_lines: 0, table_has_r_row_names: false, and table_headers.
    const standardConfoundPath = path.join(root, "standard_zero_preamble.csv");
    await writeFile(
      standardConfoundPath,
      [
        "sample_id,site,group,value",
        "S1,X,A,5",
        "S2,X,B,1",
        "S3,Y,A,6",
        "S4,Y,B,2",
        "",
      ].join("\n"),
      "utf8",
    );

    // R10 MF #1b plain + compressed fixtures: identical `# instrument,meta,note,extra` preamble + `NA` in row 1 + 70k note in row 2!
    const longNote70k = "N".repeat(70_000);
    const preamble70kText = [
      "# instrument,meta,note,extra",
      "site,group,value,note",
      "X,A,NA,short",
      `X,B,1,${longNote70k}`,
      "X,A,5,short",
      "Y,A,6,short",
      "Y,B,2,short",
      "",
    ].join("\n");
    const plainPreamblePath = path.join(root, "preamble_70k.csv");
    const compressedPreamblePath = path.join(root, "preamble_70k.csv.gz");
    await writeFile(plainPreamblePath, preamble70kText, "utf8");
    await writeFile(compressedPreamblePath, gzipSync(Buffer.from(preamble70kText, "utf8")));

    // R11 Astra 300,000-char Matrix 6 fixture: `# instrument,meta,note,extra`, `site,condition,value,note`,
    // 3 `NA` rows, then a 300,000-char numeric row — both plain `.csv` AND `.csv.gz`!
    const longNote300k = "M".repeat(300_000);
    const preamble300kText = [
      "# instrument,meta,note,extra",
      "site,condition,value,note",
      "X,A,NA,na_row_1",
      "X,B,NA,na_row_2",
      "Y,A,NA,na_row_3",
      `X,A,5,${longNote300k}`,
      "X,B,1,short",
      "Y,A,6,short",
      "Y,B,2,short",
      "",
    ].join("\n");
    const plainPreamble300kPath = path.join(root, "preamble_300k.csv");
    const compressedPreamble300kPath = path.join(root, "preamble_300k.csv.gz");
    await writeFile(plainPreamble300kPath, preamble300kText, "utf8");
    await writeFile(compressedPreamble300kPath, gzipSync(Buffer.from(preamble300kText, "utf8")));

    // R11 SF #3 fixture: two-group primary WITHOUT design.group_columns, Quick Confound on `site`,
    // then columns reordered + `notes` column added -> POST /break-it rerun refreshes layout & table_headers!
    const qcRerunSourcePath = path.join(root, "qc_rerun_nogroups.csv");
    await writeFile(
      qcRerunSourcePath,
      [
        "sample_id,site,group,value",
        "S1,X,A,5",
        "S2,X,B,1",
        "S3,Y,A,6",
        "S4,Y,B,2",
        "",
      ].join("\n"),
      "utf8",
    );

    const dummyAgent: AgentProgram = {
      name: "Codex",
      defaultChoice: { model: "gpt-5.4" },
      async listModels() {
        return [{ name: "gpt-5.4", displayName: "gpt-5.4", efforts: [] }];
      },
      startRun() {
        return { done: Promise.resolve(), async stop() {} };
      },
    };

    const server = await startServer({
      boardsFolder: boardsDir,
      settingsFile: path.join(dataDir, "settings.json"),
      rendererFolder: rendererDir,
      agentPrograms: [dummyAgent],
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder: dataDir, uvDownload: pinUvDownload() },
    });

    const api = async <T>(
      urlPath: string,
      init: { method?: string; body?: unknown } = {},
    ): Promise<{ status: number; body: T }> => {
      const headers: Record<string, string> = { ...server.authHeaders };
      let bodyStr: string | undefined;
      if (init.body !== undefined) {
        headers["Content-Type"] = "application/json";
        bodyStr = JSON.stringify(init.body);
      }
      const res = await fetch(new URL(urlPath, server.url), {
        method: init.method ?? "GET",
        headers,
        ...(bodyStr !== undefined ? { body: bodyStr } : {}),
      });
      const text = await res.text();
      return { status: res.status, body: (text === "" ? undefined : JSON.parse(text)) as T };
    };

    try {
      const created = await api<V2ProjectStateResponse>("/api/v2/projects", {
        method: "POST",
        body: {
          title: "R10 MF1b + SF4 Quick Confound Parity",
          question: "Does group A exceed group B across sites?",
          sourcePaths: [
            naConfoundPath,
            standardConfoundPath,
            plainPreamblePath,
            compressedPreamblePath,
            plainPreamble300kPath,
            compressedPreamble300kPath,
            qcRerunSourcePath,
          ],
          startIntake: false,
        },
      });
      assert.equal(created.status, 201);
      const projectId = created.body.evaluated.project.id;
      const projectDir = path.join(boardsDir, projectId);
      const now = "2026-12-30T11:30:00.000Z";
      const naHash = await sha256File(path.join(projectDir, "sources", "site_na_confound.csv"));
      const stdHash = await sha256File(path.join(projectDir, "sources", "standard_zero_preamble.csv"));
      const plainHash = await sha256File(path.join(projectDir, "sources", "preamble_70k.csv"));
      const gzHash = await sha256File(path.join(projectDir, "sources", "preamble_70k.csv.gz"));
      const plain300kHash = await sha256File(path.join(projectDir, "sources", "preamble_300k.csv"));
      const gz300kHash = await sha256File(path.join(projectDir, "sources", "preamble_300k.csv.gz"));
      const rerunSrcHash = await sha256File(path.join(projectDir, "sources", "qc_rerun_nogroups.csv"));

      // Verify identical detected headers on intake for plain .csv and .csv.gz (both 70k and 300k)!
      const plainSrcInfo = created.body.sources.find((s) => s.name === "preamble_70k.csv");
      const gzSrcInfo = created.body.sources.find((s) => s.name === "preamble_70k.csv.gz");
      assert.deepEqual(
        plainSrcInfo?.columns,
        ["site", "group", "value", "note"],
        `Plain preamble_70k.csv must detect exact headers, got ${JSON.stringify(plainSrcInfo?.columns)}`,
      );
      assert.deepEqual(
        gzSrcInfo?.columns,
        plainSrcInfo?.columns,
        "Compressed preamble_70k.csv.gz and plain preamble_70k.csv must expose identical headers",
      );
      const plain300kInfo = created.body.sources.find((s) => s.name === "preamble_300k.csv");
      const gz300kInfo = created.body.sources.find((s) => s.name === "preamble_300k.csv.gz");
      assert.deepEqual(
        plain300kInfo?.columns,
        ["site", "condition", "value", "note"],
        `Plain preamble_300k.csv must detect exact headers, got ${JSON.stringify(plain300kInfo?.columns)}`,
      );
      assert.deepEqual(
        gz300kInfo?.columns,
        plain300kInfo?.columns,
        "Compressed preamble_300k.csv.gz and plain preamble_300k.csv must expose identical headers",
      );

      const baseProj = await readProject(projectDir);
      const makeSeededPrimary = (
        id: string,
        inputCsv: string,
        hash: string,
        opts?: { conditionColumn?: string; omitGroupColumns?: boolean },
      ): Check => ({
        id,
        kind: "data",
        title: `Primary ${id}`,
        role: "primary",
        verdict: "supports",
        summary: "A > B.",
        declaredInputs: [inputCsv],
        evidenceSourceKind: "measured",
        scriptPath: `checks/${id}/script.py`,
        paramsPath: `checks/${id}/params.json`,
        outDir: `checks/${id}/out`,
        design: {
          input_csv: inputCsv,
          value_column: "value",
          comparison: {
            kind: "two-group",
            condition_column: opts?.conditionColumn ?? "group",
            group_a: "A",
            group_b: "B",
          },
          ...(opts?.omitGroupColumns ? {} : { group_columns: ["site"] }),
        },
        dataUnit: {
          unitIds: ["S1", "S2", "S3", "S4"],
          inputHashes: [hash],
          derivedFromHashes: [],
          cohortIds: [],
          rowFingerprintCounts: {},
        },
        lastRun: {
          command: "python3",
          args: ["script.py"],
          pythonVersion: "3.12.0",
          exitCode: 0,
          scriptHash: "1".repeat(64),
          paramsHash: "2".repeat(64),
          inputHashes: { [inputCsv]: hash },
          inputFileKinds: { [inputCsv]: "tabular" },
          resultHash: "3".repeat(64),
          ranAt: now,
          durationMs: 10,
        },
        result: { verdict: "supports", summary: "A > B.", metrics: { diff: 4.0 } },
        authoredBy: { actor: "agent" },
        createdAt: now,
      });

      const chkNa = makeSeededPrimary("chk-qc-na", "site_na_confound.csv", naHash);
      const chkStd = makeSeededPrimary("chk-qc-std", "standard_zero_preamble.csv", stdHash);
      const chkPlain = makeSeededPrimary("chk-qc-plain", "preamble_70k.csv", plainHash);
      const chkGz = makeSeededPrimary("chk-qc-gz", "preamble_70k.csv.gz", gzHash);
      const chkPlain300k = makeSeededPrimary("chk-qc-plain-300k", "preamble_300k.csv", plain300kHash, {
        conditionColumn: "condition",
      });
      const chkGz300k = makeSeededPrimary("chk-qc-gz-300k", "preamble_300k.csv.gz", gz300kHash, {
        conditionColumn: "condition",
      });
      const chkRerunNoGroups = makeSeededPrimary("chk-qc-rerun-nogroups", "qc_rerun_nogroups.csv", rerunSrcHash, {
        omitGroupColumns: true,
      });
      await writeProject(projectDir, {
        ...baseProj,
        checks: {
          ...baseProj.checks,
          [chkNa.id]: chkNa,
          [chkStd.id]: chkStd,
          [chkPlain.id]: chkPlain,
          [chkGz.id]: chkGz,
          [chkPlain300k.id]: chkPlain300k,
          [chkGz300k.id]: chkGz300k,
          [chkRerunNoGroups.id]: chkRerunNoGroups,
        },
        claims: [
          {
            id: "clm-qc-na",
            text: "Group A exceeds group B (with site Y B=NA).",
            evidence: [{ checkId: chkNa.id, role: "primary" }],
            authoredBy: { actor: "scientist" },
            createdAt: now,
            updatedAt: now,
          },
          {
            id: "clm-qc-std",
            text: "Group A exceeds group B in standard zero-preamble CSV.",
            evidence: [{ checkId: chkStd.id, role: "primary" }],
            authoredBy: { actor: "scientist" },
            createdAt: now,
            updatedAt: now,
          },
          {
            id: "clm-qc-plain",
            text: "Group A exceeds group B in plain preamble + 70k note CSV.",
            evidence: [{ checkId: chkPlain.id, role: "primary" }],
            authoredBy: { actor: "scientist" },
            createdAt: now,
            updatedAt: now,
          },
          {
            id: "clm-qc-gz",
            text: "Group A exceeds group B in compressed preamble + 70k note CSV.",
            evidence: [{ checkId: chkGz.id, role: "primary" }],
            authoredBy: { actor: "scientist" },
            createdAt: now,
            updatedAt: now,
          },
          {
            id: "clm-qc-plain-300k",
            text: "Condition A exceeds condition B in plain preamble + 3 NA + 300k note CSV.",
            evidence: [{ checkId: chkPlain300k.id, role: "primary" }],
            authoredBy: { actor: "scientist" },
            createdAt: now,
            updatedAt: now,
          },
          {
            id: "clm-qc-gz-300k",
            text: "Condition A exceeds condition B in compressed preamble + 3 NA + 300k note CSV.",
            evidence: [{ checkId: chkGz300k.id, role: "primary" }],
            authoredBy: { actor: "scientist" },
            createdAt: now,
            updatedAt: now,
          },
          {
            id: "clm-qc-rerun-nogroups",
            text: "Group A exceeds group B (two-group design without group_columns).",
            evidence: [{ checkId: chkRerunNoGroups.id, role: "primary" }],
            authoredBy: { actor: "scientist" },
            createdAt: now,
            updatedAt: now,
          },
        ],
        updatedAt: now,
      });

      // 1. SF #4: Site X (A=5, B=1) + Site Y (A=6, B=NA) -> rejected with HTTP 400 reporting <2 comparable strata!
      const qcNaResp = await api<{ error?: string }>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/claims/clm-qc-na/quick-confound`,
        { method: "POST", body: { column: "site" } },
      );
      assert.equal(
        qcNaResp.status,
        400,
        `Quick Confound with only 1 usable comparable site (site Y B=NA) must return 400, got ${qcNaResp.status}: ${JSON.stringify(qcNaResp.body)}`,
      );
      assert.match(qcNaResp.body.error ?? "", /fewer than 2 comparable|only 1 stratum has usable/i);

      // 2. R10 MF #1b: Zero-preamble CSV explicitly passes table_skip_lines: 0, table_has_r_row_names: false, and table_headers!
      const qcStdResp = await api<{ state: V2ProjectStateResponse; check: Check }>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/claims/clm-qc-std/quick-confound`,
        { method: "POST", body: { column: "site" } },
      );
      assert.equal(
        qcStdResp.status,
        200,
        `Quick Confound on zero-preamble CSV failed: ${JSON.stringify(qcStdResp.body)}`,
      );
      const qcStdParams = JSON.parse(
        await readFile(path.join(projectDir, qcStdResp.body.check.paramsPath!), "utf8"),
      ) as Record<string, unknown>;
      assert.equal(qcStdParams.table_delimiter, ",");
      assert.equal(qcStdParams.table_skip_lines, 0);
      assert.equal(qcStdParams.table_has_r_row_names, false);
      assert.deepEqual(qcStdParams.table_headers, ["sample_id", "site", "group", "value"]);

      // 3. R10 MF #1b: PUT /sampling-record on BOTH plain .csv AND .csv.gz produces identical headers & refreshed sample IDs!
      const srPlain = await api<{ state: V2ProjectStateResponse; warnings?: string[] }>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/sources/${encodeURIComponent("preamble_70k.csv")}/sampling-record`,
        {
          method: "PUT",
          body: {
            sourceHash: plainHash,
            sampledPopulation: "Multi-site cohort",
            sampleIdSystem: "site-id",
            sampleIdColumn: "site",
            cohortId: "cohort-plain",
          },
        },
      );
      assert.equal(srPlain.status, 200, `Plain preamble_70k.csv sampling-record PUT failed: ${JSON.stringify(srPlain.body)}`);
      assert.equal(srPlain.body.warnings, undefined);

      const srGz = await api<{ state: V2ProjectStateResponse; warnings?: string[] }>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/sources/${encodeURIComponent("preamble_70k.csv.gz")}/sampling-record`,
        {
          method: "PUT",
          body: {
            sourceHash: gzHash,
            sampledPopulation: "Multi-site cohort",
            sampleIdSystem: "site-id",
            sampleIdColumn: "site",
            cohortId: "cohort-gz",
          },
        },
      );
      assert.equal(srGz.status, 200, `Compressed preamble_70k.csv.gz sampling-record PUT failed: ${JSON.stringify(srGz.body)}`);
      assert.equal(srGz.body.warnings, undefined);

      const afterSamplingProj = await readProject(projectDir);
      assert.deepEqual(
        [...afterSamplingProj.checks["chk-qc-plain"]!.dataUnit.unitIds].sort(),
        ["X", "Y"],
        "Plain preamble_70k.csv sampling-record must extract exact sample IDs ['X', 'Y']",
      );
      assert.deepEqual(
        [...afterSamplingProj.checks["chk-qc-gz"]!.dataUnit.unitIds].sort(),
        [...afterSamplingProj.checks["chk-qc-plain"]!.dataUnit.unitIds].sort(),
        "Compressed preamble_70k.csv.gz and plain preamble_70k.csv must extract identical sample IDs",
      );

      // 4. R10 MF #1b: Quick Confound on BOTH plain .csv AND .csv.gz passes identical resolved layout + table_headers!
      const qcPlainResp = await api<{ state: V2ProjectStateResponse; check: Check }>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/claims/clm-qc-plain/quick-confound`,
        { method: "POST", body: { column: "site" } },
      );
      assert.equal(
        qcPlainResp.status,
        200,
        `Quick Confound on plain # preamble + 70k note CSV failed: ${JSON.stringify(qcPlainResp.body)}`,
      );
      assert.equal(qcPlainResp.body.check.builtInBreakItKind, "subgroup-reversal");
      assert.equal(qcPlainResp.body.check.verdict, "supports");

      const qcGzResp = await api<{ state: V2ProjectStateResponse; check: Check }>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/claims/clm-qc-gz/quick-confound`,
        { method: "POST", body: { column: "site" } },
      );
      assert.equal(
        qcGzResp.status,
        200,
        `Quick Confound on compressed # preamble + 70k note CSV failed: ${JSON.stringify(qcGzResp.body)}`,
      );
      assert.equal(qcGzResp.body.check.builtInBreakItKind, "subgroup-reversal");
      assert.equal(qcGzResp.body.check.verdict, "supports");

      const qcPlainParams = JSON.parse(
        await readFile(path.join(projectDir, qcPlainResp.body.check.paramsPath!), "utf8"),
      ) as Record<string, unknown>;
      const qcGzParams = JSON.parse(
        await readFile(path.join(projectDir, qcGzResp.body.check.paramsPath!), "utf8"),
      ) as Record<string, unknown>;
      for (const [label, params] of [
        ["plain preamble_70k.csv", qcPlainParams],
        ["compressed preamble_70k.csv.gz", qcGzParams],
      ] as const) {
        assert.equal(params.table_delimiter, ",", `${label}: table_delimiter`);
        assert.equal(params.table_skip_lines, 1, `${label}: table_skip_lines`);
        assert.equal(params.table_has_r_row_names, false, `${label}: table_has_r_row_names`);
        assert.deepEqual(params.table_headers, ["site", "group", "value", "note"], `${label}: table_headers`);
      }
      assert.deepEqual(
        {
          table_delimiter: qcPlainParams.table_delimiter,
          table_skip_lines: qcPlainParams.table_skip_lines,
          table_has_r_row_names: qcPlainParams.table_has_r_row_names,
          table_headers: qcPlainParams.table_headers,
        },
        {
          table_delimiter: qcGzParams.table_delimiter,
          table_skip_lines: qcGzParams.table_skip_lines,
          table_has_r_row_names: qcGzParams.table_has_r_row_names,
          table_headers: qcGzParams.table_headers,
        },
        "Plain .csv and .csv.gz Quick Confound subgroup-reversal layout params must match identically",
      );

      // 5. R11 Matrix 6: 300,000-char fixture (`# instrument,meta,note,extra`, `site,condition,value,note`,
      //    3 `NA` rows, then 300k numeric row) as BOTH plain `.csv` AND `.csv.gz` through PUT /sampling-record AND Quick Confound!
      const srPlain300k = await api<{ state: V2ProjectStateResponse; warnings?: string[] }>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/sources/${encodeURIComponent("preamble_300k.csv")}/sampling-record`,
        {
          method: "PUT",
          body: {
            sourceHash: plain300kHash,
            sampledPopulation: "Multi-site 300k cohort",
            sampleIdSystem: "site-id",
            sampleIdColumn: "site",
            cohortId: "cohort-plain-300k",
          },
        },
      );
      assert.equal(srPlain300k.status, 200, `Plain preamble_300k.csv sampling-record PUT failed: ${JSON.stringify(srPlain300k.body)}`);
      assert.equal(srPlain300k.body.warnings, undefined);

      const srGz300k = await api<{ state: V2ProjectStateResponse; warnings?: string[] }>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/sources/${encodeURIComponent("preamble_300k.csv.gz")}/sampling-record`,
        {
          method: "PUT",
          body: {
            sourceHash: gz300kHash,
            sampledPopulation: "Multi-site 300k cohort",
            sampleIdSystem: "site-id",
            sampleIdColumn: "site",
            cohortId: "cohort-gz-300k",
          },
        },
      );
      assert.equal(srGz300k.status, 200, `Compressed preamble_300k.csv.gz sampling-record PUT failed: ${JSON.stringify(srGz300k.body)}`);
      assert.equal(srGz300k.body.warnings, undefined);

      const afterSampling300k = await readProject(projectDir);
      assert.deepEqual(
        [...afterSampling300k.checks["chk-qc-plain-300k"]!.dataUnit.unitIds].sort(),
        ["X", "Y"],
      );
      assert.deepEqual(
        [...afterSampling300k.checks["chk-qc-gz-300k"]!.dataUnit.unitIds].sort(),
        ["X", "Y"],
      );

      const qcPlain300kResp = await api<{ state: V2ProjectStateResponse; check: Check }>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/claims/clm-qc-plain-300k/quick-confound`,
        { method: "POST", body: { column: "site" } },
      );
      assert.equal(
        qcPlain300kResp.status,
        200,
        `Quick Confound on plain 300k fixture failed: ${JSON.stringify(qcPlain300kResp.body)}`,
      );
      assert.equal(qcPlain300kResp.body.check.builtInBreakItKind, "subgroup-reversal");
      assert.equal(qcPlain300kResp.body.check.verdict, "supports");

      const qcGz300kResp = await api<{ state: V2ProjectStateResponse; check: Check }>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/claims/clm-qc-gz-300k/quick-confound`,
        { method: "POST", body: { column: "site" } },
      );
      assert.equal(
        qcGz300kResp.status,
        200,
        `Quick Confound on compressed 300k fixture failed: ${JSON.stringify(qcGz300kResp.body)}`,
      );
      assert.equal(qcGz300kResp.body.check.builtInBreakItKind, "subgroup-reversal");
      assert.equal(qcGz300kResp.body.check.verdict, "supports");

      const qcPlain300kParams = JSON.parse(
        await readFile(path.join(projectDir, qcPlain300kResp.body.check.paramsPath!), "utf8"),
      ) as Record<string, unknown>;
      const qcGz300kParams = JSON.parse(
        await readFile(path.join(projectDir, qcGz300kResp.body.check.paramsPath!), "utf8"),
      ) as Record<string, unknown>;
      for (const [label, params] of [
        ["plain preamble_300k.csv", qcPlain300kParams],
        ["compressed preamble_300k.csv.gz", qcGz300kParams],
      ] as const) {
        assert.equal(params.table_delimiter, ",", `${label}: table_delimiter`);
        assert.equal(params.table_skip_lines, 1, `${label}: table_skip_lines`);
        assert.equal(params.table_has_r_row_names, false, `${label}: table_has_r_row_names`);
        assert.deepEqual(params.table_headers, ["site", "condition", "value", "note"], `${label}: table_headers`);
      }

      // 6. R11 SF #3: Quick Confound on `site` (design WITHOUT `group_columns`), then reorder columns and add `notes`
      //    column to the CSV, then rerun the stale Quick Confound check via POST /claims/:claimId/break-it ->
      //    succeeds cleanly, preserves `stratum_column: "site"`, and refreshes `table_headers` to the reordered file!
      const qcInitial = await api<{ state: V2ProjectStateResponse; check: Check }>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/claims/clm-qc-rerun-nogroups/quick-confound`,
        { method: "POST", body: { column: "site" } },
      );
      assert.equal(qcInitial.status, 200, `Initial Quick Confound (no group_columns) failed: ${JSON.stringify(qcInitial.body)}`);
      assert.equal(qcInitial.body.check.builtInBreakItKind, "subgroup-reversal");
      assert.equal(qcInitial.body.check.verdict, "supports");
      const oldQcId = qcInitial.body.check.id;
      const initialQcParams = JSON.parse(
        await readFile(path.join(projectDir, qcInitial.body.check.paramsPath!), "utf8"),
      ) as Record<string, unknown>;
      assert.equal(initialQcParams.stratum_column, "site");
      assert.deepEqual(initialQcParams.table_headers, ["sample_id", "site", "group", "value"]);

      // Reorder columns and add a `notes` column on disk!
      const updatedRerunCsvPath = path.join(projectDir, "sources", "qc_rerun_nogroups.csv");
      await writeFile(
        updatedRerunCsvPath,
        [
          "notes,value,group,site,sample_id",
          "ok,5,A,X,S1",
          "ok,1,B,X,S2",
          "ok,6,A,Y,S3",
          "ok,2,B,Y,S4",
          "",
        ].join("\n"),
        "utf8",
      );
      const updatedRerunHash = await sha256File(updatedRerunCsvPath);
      // Mark primary check current against the updated file hash so the old Quick Confound check is stale against it.
      const projBeforeRerun = await readProject(projectDir);
      const priBeforeRerun = projBeforeRerun.checks["chk-qc-rerun-nogroups"]!;
      await writeProject(projectDir, {
        ...projBeforeRerun,
        checks: {
          ...projBeforeRerun.checks,
          "chk-qc-rerun-nogroups": {
            ...priBeforeRerun,
            dataUnit: { ...priBeforeRerun.dataUnit, inputHashes: [updatedRerunHash] },
            lastRun: {
              ...priBeforeRerun.lastRun!,
              inputHashes: { "qc_rerun_nogroups.csv": updatedRerunHash },
            },
          },
        },
      });

      const rerunResp = await api<V2ProjectStateResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/claims/clm-qc-rerun-nogroups/break-it`,
        {
          method: "POST",
          body: {
            mode: "deterministic",
            deterministicKind: "subgroup-reversal",
            targetCheckId: "chk-qc-rerun-nogroups",
            supersedesCheckId: oldQcId,
          },
        },
      );
      assert.equal(
        rerunResp.status,
        200,
        `Quick Confound rerun after CSV column reorder + added notes failed: ${JSON.stringify(rerunResp.body)}`,
      );
      const rerunCheck = Object.values(rerunResp.body.evaluated.project.checks).find(
        (c) => c.supersedesCheckId === oldQcId,
      );
      assert.ok(rerunCheck, "Expected new subgroup-reversal check superseding the stale Quick Confound check");
      assert.equal(rerunCheck.verdict, "supports");
      const rerunParams = JSON.parse(
        await readFile(path.join(projectDir, rerunCheck.paramsPath!), "utf8"),
      ) as Record<string, unknown>;
      assert.equal(rerunParams.stratum_column, "site", "Rerun must preserve scientist-selected site column");
      assert.equal(rerunParams.table_delimiter, ",");
      assert.equal(rerunParams.table_skip_lines, 0);
      assert.equal(rerunParams.table_has_r_row_names, false);
      assert.deepEqual(
        rerunParams.table_headers,
        ["notes", "value", "group", "site", "sample_id"],
        "Rerun fallback must refresh table_headers from the current reordered CSV profile",
      );
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("R12 Nonblocking #4: replacement check with check-level role 'context' and explicit 'primary' targetLinks supersedes a healthy design-less primary", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "deep-dive-r12-supersede-link-role-"));
    try {
      const projectDir = path.join(root, "proj");
      await createProjectFolder(projectDir, {
        id: "proj-r12-link-role",
        title: "R12 Supersedes Link Role Validation",
        question: "Does drug raise score over placebo?",
      });
      const csvPath = path.join(projectDir, "sources", "cohort.csv");
      await writeFile(
        csvPath,
        [
          "sample_id,condition,score",
          "S1,placebo,10.0",
          "S2,placebo,10.2",
          "S3,drug,19.8",
          "S4,drug,20.2",
          "",
        ].join("\n"),
        "utf8",
      );
      const csvHash = await sha256File(csvPath);
      const now = "2026-12-30T13:00:00.000Z";
      const passScript = [
        "import argparse, json, os",
        "p = argparse.ArgumentParser()",
        "p.add_argument('--params', required=True)",
        "p.add_argument('--out', required=True)",
        "a = p.parse_args()",
        "os.makedirs(a.out, exist_ok=True)",
        "with open(os.path.join(a.out, 'figure.svg'), 'w', encoding='utf-8') as f:",
        "    f.write('<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"80\" height=\"40\"><rect width=\"80\" height=\"40\" fill=\"#fff\"/></svg>')",
        "with open(os.path.join(a.out, 'result.json'), 'w', encoding='utf-8') as f:",
        "    json.dump({'verdict': 'supports', 'summary': 'Drug > placebo.', 'metrics': {'diff': 9.9}, 'figurePath': 'figure.svg'}, f)",
        "",
      ].join("\n");

      const baseProj = await readProject(projectDir);
      const oldDesignLessPrimary: Check = {
        id: "chk-old-nodesign",
        kind: "data",
        title: "Old design-less primary",
        role: "primary",
        verdict: "inconclusive",
        summary: "Pending.",
        declaredInputs: ["cohort.csv"],
        evidenceSourceKind: "measured",
        scriptPath: "checks/chk-old-nodesign/script.py",
        paramsPath: "checks/chk-old-nodesign/params.json",
        outDir: "checks/chk-old-nodesign/out",
        dataUnit: {
          unitColumn: "sample_id",
          unitIds: ["S1", "S2", "S3", "S4"],
          inputHashes: [csvHash],
          derivedFromHashes: [],
          cohortIds: [],
          rowFingerprintCounts: {},
        },
        authoredBy: { actor: "agent" },
        createdAt: now,
      };
      const oldDesignLessContext: Check = {
        ...oldDesignLessPrimary,
        id: "chk-old-ctx-nodesign",
        title: "Old design-less context",
        role: "context",
        scriptPath: "checks/chk-old-ctx-nodesign/script.py",
        paramsPath: "checks/chk-old-ctx-nodesign/params.json",
        outDir: "checks/chk-old-ctx-nodesign/out",
      };
      await writeCheckFiles(projectDir, oldDesignLessPrimary, { script: passScript, params: {} });
      await writeCheckFiles(projectDir, oldDesignLessContext, { script: passScript, params: {} });
      await writeProject(projectDir, {
        ...baseProj,
        checks: {
          [oldDesignLessPrimary.id]: oldDesignLessPrimary,
          [oldDesignLessContext.id]: oldDesignLessContext,
        },
        claims: [
          {
            id: "clm-link-role",
            text: "Drug raises score over placebo.",
            evidence: [
              { checkId: oldDesignLessPrimary.id, role: "primary" },
              { checkId: oldDesignLessContext.id, role: "context" },
            ],
            authoredBy: { actor: "scientist" },
            createdAt: now,
            updatedAt: now,
          },
        ],
        updatedAt: now,
      });
      // Execute both design-less checks on disk so they are genuinely healthy and non-stale!
      const ranPri = await runDataCheck(projectDir, oldDesignLessPrimary.id);
      const ranCtx = await runDataCheck(projectDir, oldDesignLessContext.id);
      assert.equal(ranPri.check.verdict, "supports");
      assert.equal(ranCtx.check.verdict, "supports");
      assert.equal(ranPri.check.design, undefined);
      assert.equal(ranCtx.check.design, undefined);
      const preProj = await readProject(projectDir);
      const preEval = evaluateProject(preProj, await readOnDiskCheckHashes(projectDir, preProj));
      assert.equal(preEval.checkFreshness["chk-old-nodesign"]?.isStale, false);
      assert.equal(preEval.checkFreshness["chk-old-ctx-nodesign"]?.isStale, false);

      const validDesign = {
        input_csv: "cohort.csv",
        value_column: "score",
        comparison: { kind: "two-group", condition_column: "condition", group_a: "drug", group_b: "placebo" },
        unit_column: "sample_id",
      };

      // 1. Replacement check has check-level role "context" but explicit targetLinks role "primary" -> MUST pass!
      const runOkId = "run-r12-link-role-ok";
      const stgOk = path.join(projectDir, "work", "v2-runs", runOkId);
      await mkdir(path.join(stgOk, "scripts"), { recursive: true });
      await writeFile(path.join(stgOk, "scripts", "repl.py"), passScript, "utf8");
      await writeFile(
        path.join(stgOk, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: "chk-repl-link-primary",
              kind: "data",
              title: "Replacement check with context default role and primary targetLink",
              role: "context",
              supersedesCheckId: "chk-old-nodesign",
              targetLinks: [{ claimId: "clm-link-role", role: "primary" }],
              declaredInputs: ["cohort.csv"],
              evidenceSourceKind: "measured",
              design: validDesign,
              scriptFile: "scripts/repl.py",
              params: {},
            },
          ],
          changes: [],
        }),
        "utf8",
      );
      const resOk = await ingestAgentProposal(
        projectDir,
        runOkId,
        { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
        { sandboxMode: "workspace-only" },
      );
      assert.deepEqual(resOk.addedCheckIds, ["chk-repl-link-primary"]);
      assert.deepEqual(resOk.rejectedItems, []);
      const afterOk = await readProject(projectDir);
      const addedCheck = afterOk.checks["chk-repl-link-primary"];
      assert.ok(addedCheck, "Expected chk-repl-link-primary to be added");
      assert.equal(addedCheck.supersedesCheckId, "chk-old-nodesign");
      assert.equal(addedCheck.supersedesMeta?.role, "primary");
      const addedLink = afterOk.claims
        .find((c) => c.id === "clm-link-role")
        ?.evidence.find((e) => e.checkId === "chk-repl-link-primary");
      assert.equal(addedLink?.role, "primary");

      // 2. Negative control: superseding a healthy design-less context link must still be rejected!
      const runBadId = "run-r12-link-role-bad";
      const stgBad = path.join(projectDir, "work", "v2-runs", runBadId);
      await mkdir(path.join(stgBad, "scripts"), { recursive: true });
      await writeFile(path.join(stgBad, "scripts", "repl_ctx.py"), passScript, "utf8");
      await writeFile(
        path.join(stgBad, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: "chk-repl-ctx-bad",
              kind: "data",
              title: "Invalid supersede of healthy design-less context check",
              role: "context",
              supersedesCheckId: "chk-old-ctx-nodesign",
              targetLinks: [{ claimId: "clm-link-role", role: "context" }],
              declaredInputs: ["cohort.csv"],
              evidenceSourceKind: "measured",
              design: validDesign,
              scriptFile: "scripts/repl_ctx.py",
              params: {},
            },
          ],
          changes: [],
        }),
        "utf8",
      );
      await assert.rejects(
        () =>
          ingestAgentProposal(
            projectDir,
            runBadId,
            { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
            { sandboxMode: "workspace-only" },
          ),
        /can only supersede a failed, stale, source-removed, or design-less primary check/i,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
