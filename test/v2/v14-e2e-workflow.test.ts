// Clean-build end-to-end workflow test using the deterministic local v2 fake agent (`createAppAgentPrograms(true, ...)`):
// (1) Import non-sensitive CSV -> run undoable v2 investigation pass ->
// (2) Run a FAILED parameter rerun -> verify previous result/params/figure AND Undo remain intact ->
// (3) Run a SUCCESSFUL parameter rerun -> verify updated result AND Undo is invalidated ->
// (4) Export bundle -> run `python3 run_all.py` replay -> verify clean pass with figures ->
// (5) Run a FRESH undoable investigation -> invoke Undo -> verify exact rollback.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { AgentProgram, RunRequest } from "../../src/agent-programs/agent-program.ts";
import { createAppAgentPrograms } from "../../src/agent-programs/app-agent-program.ts";
import { findSystemCommand } from "../../src/server/platform.ts";
import { pinUvDownload } from "../../src/server/python-environment.ts";
import { startServer, type RunningServer } from "../../src/server/server.ts";
import type {
  V2ExportResponse,
  V2ProjectStateResponse,
  V2UndoFullAutoResponse,
  V2UpdateParamsResponse,
} from "../../src/v2/api-types.ts";
import { createLabelPermutationScript, createNegativeControlScript } from "../../src/v2/break-it.ts";
import { computeTargetCheckRunHash, evaluateProject } from "../../src/v2/evaluator.ts";
import { resolveRequirementsLockPath } from "../../src/v2/python-env.ts";
import { readOnDiskCheckHashes, readProject, sha256File, writeCheckFiles, writeProject } from "../../src/v2/store.ts";
import type { Check } from "../../src/v2/types.ts";

const execFileAsync = promisify(execFile);
const STAND_IN_UV_FOLDER = fileURLToPath(new URL("../stand-in-uv", import.meta.url));

const NON_SENSITIVE_ASSAY_CSV = [
  "sample_id,site,condition,value",
  "S1,SiteA,vehicle,10.0",
  "S2,SiteA,treated,18.0",
  "S3,SiteB,vehicle,10.5",
  "S4,SiteB,treated,17.5",
  "S5,SiteC,vehicle,9.8",
  "S6,SiteC,treated,18.2",
  "",
].join("\n");

async function seedReadyV2PythonEnvForE2E(dataFolder: string): Promise<void> {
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

describe("Deep Dive v1.4 clean-build E2E workflow (deterministic local v2 fake agent)", () => {
  let root: string;
  let boardsFolder: string;
  let dataFolder: string;
  let rendererFolder: string;
  let exportDest: string;
  let server: RunningServer | undefined;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "deep-dive-v14-e2e-"));
    boardsFolder = path.join(root, "projects");
    dataFolder = path.join(root, "data");
    rendererFolder = path.join(root, "renderer");
    exportDest = path.join(root, "exports");
    await Promise.all([
      mkdir(boardsFolder, { recursive: true }),
      mkdir(dataFolder, { recursive: true }),
      mkdir(rendererFolder, { recursive: true }),
      mkdir(exportDest, { recursive: true }),
    ]);
    await seedReadyV2PythonEnvForE2E(dataFolder);
    await writeFile(
      path.join(rendererFolder, "index.html"),
      '<!doctype html><html data-theme="{{theme}}"><head></head><body>ok</body></html>\n',
      "utf8",
    );

    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder,
      agentPrograms: createAppAgentPrograms(true, {}, dataFolder),
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    await rm(root, { recursive: true, force: true });
  });

  async function apiJson<T>(
    urlPath: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<{ status: number; body: T }> {
    assert.ok(server);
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
  }

  async function waitForIdle(projectId: string): Promise<V2ProjectStateResponse> {
    for (let i = 0; i < 200; i += 1) {
      const state = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}`);
      assert.equal(state.status, 200);
      if (state.body.activeRuns.length === 0 && !state.body.autopilot.isRunning) {
        return state.body;
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    throw new Error(`Project ${projectId} did not become idle`);
  }

  test(
    "import CSV -> undoable investigation -> failed rerun keeps state+Undo -> successful rerun updates+invalidates Undo -> export & run_all.py replay -> fresh investigation -> Undo rollback",
    { timeout: 60_000 },
    async () => {
      // 1. Import non-sensitive CSV and run an undoable v2 investigation pass.
      const csvPath = path.join(root, "assay.csv");
      await writeFile(csvPath, NON_SENSITIVE_ASSAY_CSV, "utf8");

      const created = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
        method: "POST",
        body: {
          title: "Compound Response Assay",
          question: "Does treated increase value compared to vehicle?",
          sourcePaths: [csvPath],
          startIntake: false,
        },
      });
      assert.equal(created.status, 201);
      const projectId = created.body.evaluated.project.id;
      const projectDir = path.join(boardsFolder, projectId);
      assert.equal(created.body.sources.length, 1);
      assert.equal(created.body.sources[0]?.name, "assay.csv");

      const ask1 = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/ask`, {
        method: "POST",
        body: { prompt: "Measure the primary difference between treated and vehicle in assay.csv." },
      });
      assert.equal(ask1.status, 202);
      const afterPass1 = await waitForIdle(projectId);

      assert.equal(afterPass1.lastError, undefined, `Unexpected pass 1 error: ${afterPass1.lastError}`);
      const primaryCheckId = Object.keys(afterPass1.evaluated.project.checks).find((id) => id.startsWith("fake-check-"));
      assert.ok(primaryCheckId, "Expected deterministic fake primary check after investigation pass 1");
      const primaryCheckBefore = afterPass1.evaluated.project.checks[primaryCheckId]!;
      assert.equal(primaryCheckBefore.kind, "data");
      assert.equal(primaryCheckBefore.verdict, "supports");
      assert.equal(primaryCheckBefore.result?.figurePath, "figure.svg");
      const baselineEffect = Number(primaryCheckBefore.result?.metrics.effect);
      assert.ok(Number.isFinite(baselineEffect) && baselineEffect > 7, `Expected positive baseline effect, got ${baselineEffect}`);
      assert.equal(afterPass1.evaluated.claims.length, 1);
      assert.equal(afterPass1.evaluated.claims[0]?.primaryStatus, "observed");
      assert.equal(afterPass1.undoAvailable, true, "Expected undoable snapshot after investigation pass 1");

      const paramsFilePath = path.join(projectDir, "checks", primaryCheckId, "params.json");
      const figureFilePath = path.join(projectDir, "checks", primaryCheckId, "out", "figure.svg");
      const paramsBefore = await readFile(paramsFilePath, "utf8");
      const figureBefore = await readFile(figureFilePath, "utf8");
      assert.match(figureBefore, /scale=1\.00/);

      // 2. Run a FAILED parameter rerun -> previous result, params, figure, AND Undo must remain intact!
      const failedRerun = await apiJson<{
        error?: string;
        detail?: string;
        exitCode?: number;
        stderrTail?: string;
        stdoutTail?: string;
      }>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/checks/${encodeURIComponent(primaryCheckId)}/params`,
        {
          method: "PATCH",
          body: { paramsPatch: { scale: -1 } },
        },
      );
      assert.equal(failedRerun.status, 422, "Failed parameter rerun must return HTTP 422");
      assert.match(
        failedRerun.body.error ?? "",
        /Parameter rerun failed .*previous verified results and parameters were preserved/i,
      );
      assert.equal(failedRerun.body.detail, "Process exited with code 2");
      assert.equal(failedRerun.body.exitCode, 2);
      assert.match(failedRerun.body.stderrTail ?? "", /Parameter scale must be a positive finite number/);

      const afterFailedRerun = (await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}`)).body;
      const checkAfterFail = afterFailedRerun.evaluated.project.checks[primaryCheckId]!;
      assert.equal(checkAfterFail.verdict, "supports", "Failed parameter rerun must preserve previous verdict");
      assert.equal(checkAfterFail.result?.metrics.effect, baselineEffect, "Failed parameter rerun must preserve previous metric");
      assert.equal(await readFile(paramsFilePath, "utf8"), paramsBefore, "Failed parameter rerun must preserve params.json");
      assert.equal(await readFile(figureFilePath, "utf8"), figureBefore, "Failed parameter rerun must preserve figure.svg");
      assert.equal(afterFailedRerun.undoAvailable, true, "Failed parameter rerun must keep Undo intact");

      // 3. Run a SUCCESSFUL parameter rerun -> updated result/figure AND Undo must be invalidated!
      const okRerun = await apiJson<V2UpdateParamsResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/checks/${encodeURIComponent(primaryCheckId)}/params`,
        {
          method: "PATCH",
          body: { paramsPatch: { scale: 2.0 } },
        },
      );
      assert.equal(okRerun.status, 200);
      assert.equal(okRerun.body.check.verdict, "supports");
      const scaledEffect = Number(okRerun.body.check.result?.metrics.effect);
      assert.ok(Math.abs(scaledEffect - baselineEffect * 2) < 1e-3, `Expected doubled effect, got ${scaledEffect} vs ${baselineEffect * 2}`);
      const figureAfterScale = await readFile(figureFilePath, "utf8");
      assert.match(figureAfterScale, /scale=2\.00/);
      assert.equal(okRerun.body.state.undoAvailable ?? false, false, "Successful parameter rerun must invalidate prior Undo snapshot");

      // 4. Rerun any dependent stress-tests invalidated by the parameter change, then export & run `python3 run_all.py`!
      const staleDependentIds = Object.values(okRerun.body.state.evaluated.project.checks)
        .filter((chk) => chk.id !== primaryCheckId && chk.verdict === "stale")
        .map((chk) => chk.id);
      for (const staleId of staleDependentIds) {
        const refreshed = await apiJson<V2UpdateParamsResponse>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/checks/${encodeURIComponent(staleId)}/params`,
          { method: "PATCH", body: { paramsPatch: {} } },
        );
        assert.equal(refreshed.status, 200, `Expected stale dependent check ${staleId} to rerun cleanly`);
        assert.notEqual(
          refreshed.body.check.verdict,
          "stale",
          `Expected ${staleId} to refresh cleanly, got summary=${refreshed.body.check.summary}`,
        );
      }

      const exportTarget = path.join(exportDest, "bundle");
      const exported = await apiJson<V2ExportResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/export`, {
        method: "POST",
        body: { destinationFolder: exportTarget },
      });
      assert.equal(exported.status, 201, `Unexpected export response: ${JSON.stringify(exported.body)}`);
      assert.ok((await stat(exported.body.runAllPath)).isFile());
      assert.ok((await stat(path.join(exported.body.exportFolder, "DRAFT.html"))).isFile());
      const draftHtml = await readFile(path.join(exported.body.exportFolder, "DRAFT.html"), "utf8");
      assert.match(draftHtml, /original exported figure/i);

      const replay = await execFileAsync("python3", [exported.body.runAllPath], {
        cwd: exported.body.exportFolder,
        timeout: 30_000,
        encoding: "utf8",
      });
      const replayReport = JSON.parse(replay.stdout) as {
        ok: boolean;
        verifiedSources: string[];
        verifiedSourceCount: number;
        notBundledSourceCount: number;
        verifiedChecks: Array<{ checkId: string; kind: string; verdict: string; resultHash?: string; status?: string }>;
        verifiedCheckCount: number;
        notBundledCheckCount: number;
        resolvedLiveValues: unknown[];
        errors: string[];
      };
      assert.equal(replayReport.ok, true, `Expected run_all.py ok=true, errors=${JSON.stringify(replayReport.errors)}`);
      assert.deepEqual(replayReport.errors, []);
      assert.equal(replayReport.notBundledSourceCount, 0);
      assert.equal(replayReport.notBundledCheckCount, 0);
      assert.equal(replayReport.verifiedCheckCount, replayReport.verifiedChecks.length);
      assert.ok(replayReport.verifiedSources.includes("assay.csv"));
      const replayedPrimary = replayReport.verifiedChecks.find((c) => c.checkId === primaryCheckId);
      assert.ok(replayedPrimary, `Expected ${primaryCheckId} in replay report verifiedChecks`);
      assert.equal(replayedPrimary.kind, "data");
      assert.equal(replayedPrimary.verdict, "supports");
      assert.ok(typeof replayedPrimary.resultHash === "string" && replayedPrimary.resultHash.length === 64);
      assert.ok(replayReport.resolvedLiveValues.length >= 1, "Expected resolved live values in replay report");
      const replayedSvg = await readFile(
        path.join(exported.body.exportFolder, "checks", primaryCheckId, "out", "figure.svg"),
        "utf8",
      );
      assert.match(replayedSvg, /scale=2\.00/);

      // 5. Run a FRESH undoable investigation -> invoke Undo -> verify exact rollback!
      const ask2 = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/ask`, {
        method: "POST",
        body: { prompt: "Run a fresh follow-up quantitative pass on assay.csv." },
      });
      assert.equal(ask2.status, 202);
      const afterPass2 = await waitForIdle(projectId);
      assert.equal(afterPass2.lastError, undefined, `Unexpected pass 2 error: ${afterPass2.lastError}`);
      const allCheckIdsAfterPass2 = Object.keys(afterPass2.evaluated.project.checks);
      const secondCheckId = allCheckIdsAfterPass2.find((id) => id !== primaryCheckId && id.startsWith("fake-check-"));
      assert.ok(secondCheckId, "Expected second deterministic check from fresh investigation pass");
      assert.equal(afterPass2.evaluated.claims.length, 2, "Expected 2 claims after fresh investigation pass");
      assert.equal(afterPass2.undoAvailable, true, "Expected Undo snapshot to be available after fresh investigation");

      const undone = await apiJson<V2UndoFullAutoResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/undo-full-auto`,
        { method: "POST", body: {} },
      );
      assert.equal(undone.status, 200);
      assert.equal(undone.body.state.evaluated.claims.length, 1, "Undo must roll back newly added claim");
      assert.equal(
        undone.body.state.evaluated.project.checks[secondCheckId],
        undefined,
        "Undo must remove second pass check from project state",
      );
      await assert.rejects(
        () => stat(path.join(projectDir, "checks", secondCheckId)),
        /ENOENT/,
        "Undo must delete newly created check directory on disk",
      );
      // Earlier scale=2.0 check and claim remain 100% intact.
      const survivingCheck = undone.body.state.evaluated.project.checks[primaryCheckId]!;
      assert.equal(survivingCheck.verdict, "supports");
      assert.equal(survivingCheck.result?.metrics.effect, scaledEffect);
      assert.equal(undone.body.state.undoAvailable ?? false, false, "Undo snapshot must be consumed after rollback");
    },
  );

  test(
    "MF #9: empty-patch rerun of a stale cutoff-sweep keeps it stale after primary cutoff moves, while matching cutoff update or supersedesCheckId replan clears staleness",
    { timeout: 60_000 },
    async () => {
      const csvPath = path.join(root, "threshold.csv");
      await writeFile(
        csvPath,
        [
          "sample_id,dose,response",
          "S1,1,10.0",
          "S2,2,10.4",
          "S3,3,11.0",
          "S4,4,11.2",
          "S5,6,18.0",
          "S6,8,19.2",
          "S7,9,20.0",
          "S8,10,20.8",
          "",
        ].join("\n"),
        "utf8",
      );

      const created = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
        method: "POST",
        body: {
          title: "Threshold Cutoff Audit",
          question: "Does high dose increase response?",
          sourcePaths: [csvPath],
          startIntake: false,
        },
      });
      assert.equal(created.status, 201);
      const projectId = created.body.evaluated.project.id;
      const projectDir = path.join(boardsFolder, projectId);
      const now = "2026-12-28T12:00:00.000Z";
      const csvHash = await sha256File(path.join(projectDir, "sources", "threshold.csv"));

      const thresholdScript = `import argparse, csv, json
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument("--params", required=True)
p.add_argument("--out", required=True)
a = p.parse_args()
params = json.loads(Path(a.params).read_text(encoding="utf-8"))
cutoff = float(params["cutoff"])
low, high = [], []
with (Path("sources") / "threshold.csv").open("r", encoding="utf-8") as fh:
    for row in csv.DictReader(fh):
        (low if float(row["dose"]) < cutoff else high).append(float(row["response"]))
diff = round((sum(high) / len(high)) - (sum(low) / len(low)), 4)
out = Path(a.out); out.mkdir(parents=True, exist_ok=True)
(out / "result.json").write_text(json.dumps({
    "verdict": "supports" if diff > 0 else "contradicts",
    "summary": f"Cutoff {cutoff}: diff={diff}",
    "metrics": {"diff": diff, "cutoff": cutoff},
}) + "\\n", encoding="utf-8")
`;
      const sweepScript = `import argparse, json
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument("--params", required=True)
p.add_argument("--out", required=True)
a = p.parse_args()
params = json.loads(Path(a.params).read_text(encoding="utf-8"))
out = Path(a.out); out.mkdir(parents=True, exist_ok=True)
(out / "result.json").write_text(json.dumps({
    "verdict": "supports",
    "summary": f"Cutoff sweep baseline={params['baseline_cutoff']} across {params['cutoffs']}",
    "metrics": {"baseline_cutoff": params["baseline_cutoff"]},
    "details": {"break_it_kind": "cutoff-sweep"},
}) + "\\n", encoding="utf-8")
`;

      const primaryCheck: Check = {
        id: "chk-thresh-primary",
        kind: "data",
        title: "Primary threshold split",
        role: "primary",
        verdict: "inconclusive",
        summary: "Pending.",
        declaredInputs: ["threshold.csv"],
        evidenceSourceKind: "measured",
        scriptPath: "checks/chk-thresh-primary/script.py",
        paramsPath: "checks/chk-thresh-primary/params.json",
        outDir: "checks/chk-thresh-primary/out",
        design: {
          input_csv: "threshold.csv",
          value_column: "response",
          comparison: { kind: "threshold", threshold_column: "dose", cutoff: 5, cutoff_param: "cutoff" },
        },
        dataUnit: {
          unitIds: ["S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8"],
          inputHashes: [csvHash],
          derivedFromHashes: [],
          cohortIds: [],
          rowFingerprintCounts: {},
        },
        authoredBy: { actor: "agent" },
        createdAt: now,
      };
      const oldSweepCheck: Check = {
        id: "breakit-cutoff-sweep-old",
        kind: "data",
        title: "Cutoff sweep (baseline 5)",
        role: "break-it",
        verdict: "inconclusive",
        summary: "Pending.",
        targetCheckId: "chk-thresh-primary",
        declaredInputs: ["threshold.csv"],
        scriptPath: "checks/breakit-cutoff-sweep-old/script.py",
        paramsPath: "checks/breakit-cutoff-sweep-old/params.json",
        outDir: "checks/breakit-cutoff-sweep-old/out",
        dataUnit: {
          unitIds: ["S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8"],
          inputHashes: [csvHash],
          derivedFromHashes: [],
          cohortIds: [],
          rowFingerprintCounts: {},
        },
        authoredBy: { actor: "agent" },
        createdAt: now,
      };

      const proj0 = await readProject(projectDir);
      await writeCheckFiles(projectDir, primaryCheck, { script: thresholdScript, params: { cutoff: 5 } });
      await writeCheckFiles(projectDir, oldSweepCheck, {
        script: sweepScript,
        params: {
          input_csv: "threshold.csv",
          threshold_column: "dose",
          value_column: "response",
          baseline_cutoff: 5,
          cutoffs: [3, 4, 5, 6],
        },
      });
      await writeProject(projectDir, {
        ...proj0,
        checks: {
          ...proj0.checks,
          [primaryCheck.id]: primaryCheck,
          [oldSweepCheck.id]: oldSweepCheck,
        },
        claims: [
          {
            id: "clm-thresh",
            text: "High dose raises response by {{chk-thresh-primary:diff:.2f}}.",
            evidence: [
              { checkId: primaryCheck.id, role: "primary" },
              { checkId: oldSweepCheck.id, role: "break-it" },
            ],
            authoredBy: { actor: "scientist" },
            createdAt: now,
            updatedAt: now,
          },
        ],
        updatedAt: now,
      });

      // Baseline runs at cutoff=5.
      const runPrimary5 = await apiJson<V2UpdateParamsResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/checks/${primaryCheck.id}/params`,
        { method: "PATCH", body: { paramsPatch: {} } },
      );
      assert.equal(runPrimary5.status, 200);
      const primaryHashAt5 = computeTargetCheckRunHash(runPrimary5.body.check);
      assert.ok(primaryHashAt5);

      const runSweep5 = await apiJson<V2UpdateParamsResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/checks/${oldSweepCheck.id}/params`,
        { method: "PATCH", body: { paramsPatch: {} } },
      );
      assert.equal(runSweep5.status, 200);
      assert.equal(runSweep5.body.check.verdict, "supports");
      assert.equal(runSweep5.body.check.targetCheckRunHash, primaryHashAt5);

      // Move primary cutoff from 5 -> 7: old cutoff-sweep becomes stale.
      const runPrimary7 = await apiJson<V2UpdateParamsResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/checks/${primaryCheck.id}/params`,
        { method: "PATCH", body: { paramsPatch: { cutoff: 7 } } },
      );
      assert.equal(runPrimary7.status, 200);
      const primaryHashAt7 = computeTargetCheckRunHash(runPrimary7.body.check);
      assert.ok(primaryHashAt7 && primaryHashAt7 !== primaryHashAt5);
      assert.equal(runPrimary7.body.state.evaluated.project.checks[oldSweepCheck.id]?.verdict, "stale");

      // (a) Empty-patch rerun of stale cutoff-sweep (still baseline_cutoff=5) MUST keep it stale and NOT advance targetCheckRunHash!
      const staleEmptyRerun = await apiJson<V2UpdateParamsResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/checks/${oldSweepCheck.id}/params`,
        { method: "PATCH", body: { paramsPatch: {} } },
      );
      assert.equal(staleEmptyRerun.status, 200);
      assert.equal(staleEmptyRerun.body.check.verdict, "stale", "Old cutoff sweep must remain stale on empty-patch rerun");
      assert.equal(
        staleEmptyRerun.body.check.targetCheckRunHash,
        primaryHashAt5,
        "Empty-patch rerun must NOT certify old cutoff 5 against new primary cutoff 7",
      );
      assert.equal(staleEmptyRerun.body.state.evaluated.checkFreshness[oldSweepCheck.id]?.isStale, true);

      // (b) Replanning a fresh cutoff-sweep at baseline_cutoff=7 with supersedesCheckId clears claim staleness!
      const projBeforeReplan = await readProject(projectDir);
      const replannedSweep: Check = {
        ...oldSweepCheck,
        id: "breakit-cutoff-sweep-v2",
        title: "Cutoff sweep (baseline 7)",
        verdict: "inconclusive",
        summary: "Pending.",
        targetCheckRunHash: undefined,
        supersedesCheckId: oldSweepCheck.id,
        supersedesMeta: { claimId: "clm-thresh", role: "break-it", kind: "cutoff-sweep" },
        scriptPath: "checks/breakit-cutoff-sweep-v2/script.py",
        paramsPath: "checks/breakit-cutoff-sweep-v2/params.json",
        outDir: "checks/breakit-cutoff-sweep-v2/out",
      };
      await writeCheckFiles(projectDir, replannedSweep, {
        script: sweepScript,
        params: {
          input_csv: "threshold.csv",
          threshold_column: "dose",
          value_column: "response",
          baseline_cutoff: 7,
          cutoffs: [3, 5, 7, 9],
        },
      });
      await writeProject(projectDir, {
        ...projBeforeReplan,
        checks: {
          ...projBeforeReplan.checks,
          [replannedSweep.id]: replannedSweep,
        },
        claims: projBeforeReplan.claims.map((c) =>
          c.id === "clm-thresh"
            ? { ...c, evidence: [...c.evidence, { checkId: replannedSweep.id, role: "break-it" }] }
            : c,
        ),
        updatedAt: now,
      });

      const runReplanned = await apiJson<V2UpdateParamsResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/checks/${replannedSweep.id}/params`,
        { method: "PATCH", body: { paramsPatch: {} } },
      );
      assert.equal(runReplanned.status, 200);
      assert.equal(runReplanned.body.check.verdict, "supports");
      assert.equal(runReplanned.body.check.targetCheckRunHash, primaryHashAt7);
      assert.equal(runReplanned.body.state.evaluated.checkFreshness[replannedSweep.id]?.isStale, false);
      const evaluatedAfterReplan = evaluateProject(
        await readProject(projectDir),
        await readOnDiskCheckHashes(projectDir, await readProject(projectDir)),
      );
      const claimAfterReplan = evaluatedAfterReplan.claims.find((c) => c.claim.id === "clm-thresh")!;
      assert.ok(claimAfterReplan.supersededCheckIds?.includes(oldSweepCheck.id));
      assert.equal(claimAfterReplan.predicates.R, true, "Replanned cutoff-sweep should restore healthy break-it predicate R");

      // (c) Explicitly updating the old cutoff-sweep's baseline_cutoff + cutoffs (with cutoffs omitting separately specified baseline_cutoff) certifies cleanly!
      const patchedOldSweep = await apiJson<V2UpdateParamsResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/checks/${oldSweepCheck.id}/params`,
        { method: "PATCH", body: { paramsPatch: { baseline_cutoff: 7, cutoffs: [3, 5, 9] } } },
      );
      assert.equal(patchedOldSweep.status, 200);
      assert.equal(patchedOldSweep.body.check.verdict, "supports");
      assert.equal(patchedOldSweep.body.check.targetCheckRunHash, primaryHashAt7);
      assert.equal(patchedOldSweep.body.state.evaluated.checkFreshness[oldSweepCheck.id]?.isStale, false);
    },
  );

  test(
    "Duo R2: alpha patch keeps design for stress-test rerun, design-absent drugA->drugB keeps drugA control stale, max_control_abs normalizes to max_control_abs_effect, and sampleIdColumn rerun refreshes dataUnit over HTTP",
    { timeout: 60_000 },
    async () => {
      const csvPath = path.join(root, "arms.csv");
      await writeFile(
        csvPath,
        [
          "plate_id,participant_id,condition,value",
          "P1,U1,vehicle,10.00",
          "P1,U2,vehicle,10.01",
          "P1,U3,vehicle,9.99",
          "P1,U4,vehicle,10.00",
          "P1,U5,vehicle,10.02",
          "P1,U6,vehicle,9.98",
          "P1,U7,sham,10.12",
          "P1,U8,sham,10.11",
          "P1,U9,sham,10.13",
          "P1,U10,sham,10.12",
          "P1,U11,sham,10.10",
          "P1,U12,sham,10.14",
          "P1,U13,drugA,15.00",
          "P1,U14,drugA,15.04",
          "P1,U15,drugA,14.96",
          "P1,U16,drugA,15.02",
          "P1,U17,drugA,14.98",
          "P1,U18,drugA,15.00",
          "P1,U19,drugB,13.00",
          "P1,U20,drugB,13.04",
          "P1,U21,drugB,12.96",
          "P1,U22,drugB,13.02",
          "P1,U23,drugB,12.98",
          "P1,U24,drugB,13.00",
          "",
        ].join("\n"),
        "utf8",
      );

      const created = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
        method: "POST",
        body: {
          title: "Arms R2 E2E",
          question: "Does drugA increase value over vehicle?",
          sourcePaths: [csvPath],
          startIntake: false,
        },
      });
      assert.equal(created.status, 201);
      const projectId = created.body.evaluated.project.id;
      const projectDir = path.join(boardsFolder, projectId);
      const now = "2026-12-29T10:30:00.000Z";
      const csvHash = await sha256File(path.join(projectDir, "sources", "arms.csv"));

      const armScript = `import argparse, csv, json
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument("--params", required=True)
p.add_argument("--out", required=True)
a = p.parse_args()
params = json.loads(Path(a.params).read_text(encoding="utf-8"))
ga, gb = params["group_a"], params["group_b"]
alpha = float(params.get("alpha", 0.05))
va, vb = [], []
with (Path("sources") / "arms.csv").open("r", encoding="utf-8") as fh:
    for row in csv.DictReader(fh):
        if row["condition"] == ga:
            va.append(float(row["value"]))
        elif row["condition"] == gb:
            vb.append(float(row["value"]))
diff = round((sum(va) / len(va)) - (sum(vb) / len(vb)), 4)
out = Path(a.out); out.mkdir(parents=True, exist_ok=True)
(out / "result.json").write_text(json.dumps({
    "verdict": "supports" if diff > 0.5 else "contradicts",
    "summary": f"{ga} vs {gb}: diff={diff} (alpha={alpha})",
    "metrics": {"diff": diff, "alpha": alpha},
}) + "\\n", encoding="utf-8")
`;

      const primaryCheck: Check = {
        id: "chk-arm-primary",
        kind: "data",
        title: "Primary arm comparison",
        role: "primary",
        verdict: "inconclusive",
        summary: "Pending.",
        declaredInputs: ["arms.csv"],
        evidenceSourceKind: "measured",
        scriptPath: "checks/chk-arm-primary/script.py",
        paramsPath: "checks/chk-arm-primary/params.json",
        outDir: "checks/chk-arm-primary/out",
        design: {
          input_csv: "arms.csv",
          value_column: "value",
          comparison: {
            kind: "two-group",
            condition_column: "condition",
            group_a: "drugA",
            group_b: "vehicle",
            control_label: "sham",
          },
        },
        dataUnit: {
          unitColumn: "plate_id",
          unitColumnByInput: { "arms.csv": "plate_id" },
          unitIds: ["P1"],
          inputHashes: [csvHash],
          derivedFromHashes: [],
          cohortIds: [],
          rowFingerprintCounts: {},
        },
        authoredBy: { actor: "agent" },
        createdAt: now,
      };
      const negCtrlCheck: Check = {
        id: "chk-arm-negctrl",
        kind: "data",
        title: "Negative control (sham)",
        role: "control",
        verdict: "inconclusive",
        summary: "Pending.",
        targetCheckId: primaryCheck.id,
        builtInBreakItKind: "negative-control",
        declaredInputs: ["arms.csv"],
        evidenceSourceKind: "measured",
        scriptPath: "checks/chk-arm-negctrl/script.py",
        paramsPath: "checks/chk-arm-negctrl/params.json",
        outDir: "checks/chk-arm-negctrl/out",
        dataUnit: {
          unitColumn: "plate_id",
          unitColumnByInput: { "arms.csv": "plate_id" },
          unitIds: ["P1"],
          inputHashes: [csvHash],
          derivedFromHashes: [],
          cohortIds: [],
          rowFingerprintCounts: {},
        },
        authoredBy: { actor: "agent" },
        createdAt: now,
      };

      const proj0 = await readProject(projectDir);
      await writeCheckFiles(projectDir, primaryCheck, {
        script: armScript,
        params: {
          input_csv: "arms.csv",
          condition_column: "condition",
          value_column: "value",
          group_a: "drugA",
          group_b: "vehicle",
          alpha: 0.05,
        },
      });
      await writeCheckFiles(projectDir, negCtrlCheck, {
        script: createNegativeControlScript(),
        params: {
          input_csv: "sources/arms.csv",
          condition_column: "condition",
          value_column: "value",
          baseline_label: "vehicle",
          active_label: "drugA",
          control_label: "sham",
          max_control_ratio: 0.5,
          max_control_abs_effect: 0.2,
          max_control_abs: 0.2,
          alpha: 0.05,
        },
      });
      await writeProject(projectDir, {
        ...proj0,
        checks: {
          ...proj0.checks,
          [primaryCheck.id]: primaryCheck,
          [negCtrlCheck.id]: negCtrlCheck,
        },
        claims: [
          {
            id: "clm-arms",
            text: "drugA increases value by {{chk-arm-primary:diff:.2f}}.",
            evidence: [
              { checkId: primaryCheck.id, role: "primary" },
              { checkId: negCtrlCheck.id, role: "control" },
            ],
            authoredBy: { actor: "scientist" },
            createdAt: now,
            updatedAt: now,
          },
        ],
        updatedAt: now,
      });

      const runPrimary = await apiJson<V2UpdateParamsResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/checks/${primaryCheck.id}/params`,
        { method: "PATCH", body: { paramsPatch: {} } },
      );
      assert.equal(runPrimary.status, 200);
      const runCtrl = await apiJson<V2UpdateParamsResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/checks/${negCtrlCheck.id}/params`,
        { method: "PATCH", body: { paramsPatch: {} } },
      );
      assert.equal(runCtrl.status, 200);
      assert.equal(runCtrl.body.check.verdict, "supports");

      // 1. Editing alpha keeps check.design intact and allows dependent stress-test Rerun.
      const alphaPatch = await apiJson<V2UpdateParamsResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/checks/${primaryCheck.id}/params`,
        { method: "PATCH", body: { paramsPatch: { alpha: 0.01 } } },
      );
      assert.equal(alphaPatch.status, 200);
      assert.deepEqual(alphaPatch.body.check.design, primaryCheck.design);
      const rerunCtrl = await apiJson<V2UpdateParamsResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/checks/${negCtrlCheck.id}/params`,
        { method: "PATCH", body: { paramsPatch: {} } },
      );
      assert.equal(rerunCtrl.status, 200);
      assert.equal(rerunCtrl.body.check.verdict, "supports");

      // 2. Patching max_control_abs from 0.20 -> 0.05 updates canonical max_control_abs_effect and fails sham (~0.12).
      const tightenCtrl = await apiJson<V2UpdateParamsResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/checks/${negCtrlCheck.id}/params`,
        { method: "PATCH", body: { paramsPatch: { max_control_abs: 0.05 } } },
      );
      assert.equal(tightenCtrl.status, 200);
      assert.notEqual(tightenCtrl.body.check.verdict, "supports");
      const ctrlParamsOnDisk = JSON.parse(
        await readFile(path.join(projectDir, "checks", negCtrlCheck.id, "params.json"), "utf8"),
      ) as Record<string, unknown>;
      assert.equal(ctrlParamsOnDisk.max_control_abs_effect, 0.05);
      assert.equal(Object.hasOwn(ctrlParamsOnDisk, "max_control_abs"), false);

      // 3. Switching primary group_a drugA -> drugB clears design and keeps drugA control stale on Rerun.
      const switchArm = await apiJson<V2UpdateParamsResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/checks/${primaryCheck.id}/params`,
        { method: "PATCH", body: { paramsPatch: { group_a: "drugB" } } },
      );
      assert.equal(switchArm.status, 200);
      assert.equal(switchArm.body.check.design, undefined);
      const staleCtrl = await apiJson<V2UpdateParamsResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/checks/${negCtrlCheck.id}/params`,
        { method: "PATCH", body: { paramsPatch: { max_control_abs_effect: 0.2 } } },
      );
      assert.equal(staleCtrl.status, 200);
      assert.equal(staleCtrl.body.check.verdict, "stale");

      // 4. Confirming sampleIdColumn via source-sampling endpoint and rerunning refreshes dataUnit.unitIds & unitColumnByInput.
      const confirmSampling = await apiJson<V2ProjectStateResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/sources/${encodeURIComponent("arms.csv")}/sampling-record`,
        {
          method: "PUT",
          body: {
            sourceHash: csvHash,
            sampledPopulation: "Arms assay participants",
            sampleIdSystem: "participant_id",
            sampleIdColumn: "participant_id",
            cohortId: "arms-cohort-1",
          },
        },
      );
      assert.equal(confirmSampling.status, 200);
      const rerunAfterSampling = await apiJson<V2UpdateParamsResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/checks/${primaryCheck.id}/params`,
        { method: "PATCH", body: { paramsPatch: {} } },
      );
      assert.equal(rerunAfterSampling.status, 200);
      assert.equal(rerunAfterSampling.body.check.dataUnit.unitColumn, "participant_id");
      assert.deepEqual(rerunAfterSampling.body.check.dataUnit.unitColumnByInput, { "arms.csv": "participant_id" });
      assert.equal(rerunAfterSampling.body.check.dataUnit.unitIds.length, 24);
    },
  );

  test(
    "Duo R3 E2E: unknown param treatment drugA->drugB clears design & keeps stress test stale, claim_assertion/block_column mismatch stays stale, and custom primary max_control_abs stays intact over HTTP",
    { timeout: 60_000 },
    async () => {
      const csvPath = path.join(root, "r3-trial.csv");
      await writeFile(
        csvPath,
        [
          "sample_id,block,condition,value",
          "S1,B1,placebo,10.0",
          "S2,B1,placebo,10.2",
          "S3,B1,placebo,10.1",
          "S4,B1,drugA,15.0",
          "S5,B1,drugA,15.2",
          "S6,B1,drugA,15.1",
          "S7,B2,placebo,10.1",
          "S8,B2,placebo,9.9",
          "S9,B2,placebo,10.0",
          "S10,B2,drugA,14.9",
          "S11,B2,drugA,15.1",
          "S12,B2,drugA,15.0",
          "S13,B1,drugB,12.5",
          "S14,B1,drugB,12.7",
          "S15,B1,drugB,12.6",
          "S16,B2,drugB,12.4",
          "S17,B2,drugB,12.6",
          "S18,B2,drugB,12.5",
          "",
        ].join("\n"),
        "utf8",
      );

      const created = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
        method: "POST",
        body: {
          title: "Duo R3 E2E",
          question: "Does drugA increase value over placebo?",
          sourcePaths: [csvPath],
          startIntake: false,
        },
      });
      assert.equal(created.status, 201);
      const projectId = created.body.evaluated.project.id;
      const projectDir = path.join(boardsFolder, projectId);
      const now = "2026-12-29T12:30:00.000Z";
      const csvHash = await sha256File(path.join(projectDir, "sources", "r3-trial.csv"));

      const customPrimaryScript = `import argparse, csv, json
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument("--params", required=True)
p.add_argument("--out", required=True)
a = p.parse_args()
params = json.loads(Path(a.params).read_text(encoding="utf-8"))
tx, ctrl = params["treatment"], params["control"]
max_abs = float(params["max_control_abs"])
alpha = float(params.get("alpha", 0.05))
vt, vc = [], []
with (Path("sources") / "r3-trial.csv").open("r", encoding="utf-8") as fh:
    for row in csv.DictReader(fh):
        if row["condition"] == tx:
            vt.append(float(row["value"]))
        elif row["condition"] == ctrl:
            vc.append(float(row["value"]))
diff = round((sum(vt) / len(vt)) - (sum(vc) / len(vc)), 4)
out = Path(a.out); out.mkdir(parents=True, exist_ok=True)
(out / "result.json").write_text(json.dumps({
    "verdict": "supports" if diff > max_abs else "contradicts",
    "summary": f"{tx} vs {ctrl}: diff={diff} (alpha={alpha}, max_control_abs={max_abs})",
    "metrics": {"diff": diff, "alpha": alpha, "max_control_abs": max_abs},
}) + "\\n", encoding="utf-8")
`;

      const primaryCheck: Check = {
        id: "chk-r3-e2e-primary",
        kind: "data",
        title: "Custom primary check",
        role: "primary",
        verdict: "inconclusive",
        summary: "Pending.",
        declaredInputs: ["r3-trial.csv"],
        evidenceSourceKind: "measured",
        scriptPath: "checks/chk-r3-e2e-primary/script.py",
        paramsPath: "checks/chk-r3-e2e-primary/params.json",
        outDir: "checks/chk-r3-e2e-primary/out",
        design: {
          input_csv: "r3-trial.csv",
          value_column: "value",
          comparison: {
            kind: "two-group",
            condition_column: "condition",
            group_a: "drugA",
            group_b: "placebo",
          },
          unit_column: "sample_id",
          block_column: "block",
          claimAssertion: "effect",
        },
        dataUnit: {
          unitColumn: "sample_id",
          unitIds: ["S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8"],
          inputHashes: [csvHash],
          derivedFromHashes: [],
          cohortIds: [],
          rowFingerprintCounts: {},
        },
        authoredBy: { actor: "agent" },
        createdAt: now,
      };
      const permCheck: Check = {
        id: "chk-r3-e2e-perm",
        kind: "data",
        title: "Blocked permutation",
        role: "break-it",
        verdict: "inconclusive",
        summary: "Pending.",
        targetCheckId: primaryCheck.id,
        declaredInputs: ["r3-trial.csv"],
        evidenceSourceKind: "measured",
        scriptPath: "checks/chk-r3-e2e-perm/script.py",
        paramsPath: "checks/chk-r3-e2e-perm/params.json",
        outDir: "checks/chk-r3-e2e-perm/out",
        dataUnit: {
          unitColumn: "sample_id",
          unitIds: ["S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8"],
          inputHashes: [csvHash],
          derivedFromHashes: [],
          cohortIds: [],
          rowFingerprintCounts: {},
        },
        authoredBy: { actor: "agent" },
        createdAt: now,
      };

      const proj0 = await readProject(projectDir);
      await writeCheckFiles(projectDir, primaryCheck, {
        script: customPrimaryScript,
        params: {
          treatment: "drugA",
          control: "placebo",
          block_column: "block",
          claim_assertion: "effect",
          alpha: 0.05,
          max_control_abs: 0.3,
        },
      });
      await writeCheckFiles(projectDir, permCheck, {
        script: createLabelPermutationScript(),
        params: {
          input_csv: "sources/r3-trial.csv",
          condition_column: "condition",
          value_column: "value",
          group_a: "drugA",
          group_b: "placebo",
          block_column: "block",
          claim_assertion: "effect",
          n_permutations: 100,
          alpha: 0.05,
          seed: 42,
        },
      });
      await writeProject(projectDir, {
        ...proj0,
        checks: {
          ...proj0.checks,
          [primaryCheck.id]: primaryCheck,
          [permCheck.id]: permCheck,
        },
        claims: [
          {
            id: "clm-r3-e2e",
            text: "drugA increases value by {{chk-r3-e2e-primary:diff:.2f}}.",
            evidence: [
              { checkId: primaryCheck.id, role: "primary" },
              { checkId: permCheck.id, role: "break-it" },
            ],
            authoredBy: { actor: "scientist" },
            createdAt: now,
            updatedAt: now,
          },
        ],
        updatedAt: now,
      });

      const runPri0 = await apiJson<V2UpdateParamsResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/checks/${primaryCheck.id}/params`,
        { method: "PATCH", body: { paramsPatch: {} } },
      );
      assert.equal(runPri0.status, 200);
      const runPerm0 = await apiJson<V2UpdateParamsResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/checks/${permCheck.id}/params`,
        { method: "PATCH", body: { paramsPatch: {} } },
      );
      assert.equal(runPerm0.status, 200);
      assert.equal(runPerm0.body.check.verdict, "supports");

      // 1. Editing unrelated alpha on custom primary script keeps max_control_abs intact in params.json.
      const patchAlpha = await apiJson<V2UpdateParamsResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/checks/${primaryCheck.id}/params`,
        { method: "PATCH", body: { paramsPatch: { alpha: 0.01 } } },
      );
      assert.equal(patchAlpha.status, 200);
      assert.deepEqual(patchAlpha.body.check.design, primaryCheck.design);
      const priParamsAfterAlpha = JSON.parse(
        await readFile(path.join(projectDir, "checks", primaryCheck.id, "params.json"), "utf8"),
      ) as Record<string, unknown>;
      assert.equal(priParamsAfterAlpha.max_control_abs, 0.3);
      assert.equal(Object.hasOwn(priParamsAfterAlpha, "max_control_abs_effect"), false);

      // 2. Switching unknown key `treatment: drugA -> drugB` removes `design` and keeps drugA permutation stale on Rerun.
      const patchTreatment = await apiJson<V2UpdateParamsResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/checks/${primaryCheck.id}/params`,
        { method: "PATCH", body: { paramsPatch: { treatment: "drugB" } } },
      );
      assert.equal(patchTreatment.status, 200);
      assert.equal(patchTreatment.body.check.design, undefined);
      assert.equal(patchTreatment.body.state.evaluated.project.checks[permCheck.id]?.verdict, "stale");

      const rerunStalePerm = await apiJson<V2UpdateParamsResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/checks/${permCheck.id}/params`,
        { method: "PATCH", body: { paramsPatch: {} } },
      );
      assert.equal(rerunStalePerm.status, 200);
      assert.equal(rerunStalePerm.body.check.verdict, "stale");

      // 3. Updating target claim_assertion to "equivalence" keeps a permutation with claim_assertion: "effect" stale even after updating group_a -> drugB!
      const patchEquiv = await apiJson<V2UpdateParamsResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/checks/${primaryCheck.id}/params`,
        { method: "PATCH", body: { paramsPatch: { claim_assertion: "equivalence" } } },
      );
      assert.equal(patchEquiv.status, 200);
      const rerunMismatchClaimAssert = await apiJson<V2UpdateParamsResponse>(
        `/api/v2/projects/${encodeURIComponent(projectId)}/checks/${permCheck.id}/params`,
        { method: "PATCH", body: { paramsPatch: { group_a: "drugB" } } },
      );
      assert.equal(rerunMismatchClaimAssert.status, 200);
      assert.equal(rerunMismatchClaimAssert.body.check.verdict, "stale");
      assert.match(rerunMismatchClaimAssert.body.check.summary, /claim_assertion/i);
    },
  );

  test(
    "Duo R5 MF #1a/1b/1d recovery E2E: unknown param n_boot removes design -> negative control stale -> real POST /ask + accept tracked changes -> fresh negative control -> reload + export + run_all.py replay",
    { timeout: 90_000 },
    async () => {
      const nbootScript = `import argparse, csv, json
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument("--params", required=True)
p.add_argument("--out", required=True)
a = p.parse_args()
params = json.loads(Path(a.params).read_text(encoding="utf-8"))
n_boot = int(params["n_boot"])
va, vb = [], []
with (Path("sources") / "nboot-recovery.csv").open("r", encoding="utf-8") as fh:
    for row in csv.DictReader(fh):
        if row["condition"] == "drugA":
            va.append(float(row["value"]))
        elif row["condition"] == "placebo":
            vb.append(float(row["value"]))
diff = round((sum(va) / len(va)) - (sum(vb) / len(vb)), 4)
out = Path(a.out); out.mkdir(parents=True, exist_ok=True)
(out / "figure.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="40"><text x="5" y="20">diff</text></svg>\\n', encoding="utf-8")
(out / "result.json").write_text(json.dumps({
    "verdict": "supports" if diff > 1.0 else "contradicts",
    "summary": f"drugA vs placebo diff={diff} (n_boot={n_boot})",
    "metrics": {"diff": diff, "n_boot": n_boot},
    "figurePath": "figure.svg",
}) + "\\n", encoding="utf-8")
`;

      const primaryDesign = {
        input_csv: "nboot-recovery.csv",
        value_column: "value",
        comparison: {
          kind: "two-group" as const,
          condition_column: "condition",
          group_a: "drugA",
          group_b: "placebo",
          control_label: "sham",
        },
        unit_column: "sample_id",
        group_columns: ["site"],
        claimAssertion: "effect" as const,
      };

      let staleChecksToRemoveForRecovery: string[] = [];
      const customAgent: AgentProgram = {
        name: "Codex",
        defaultChoice: { model: "gpt-5.4" },
        async listModels() {
          return [{ name: "gpt-5.4", displayName: "gpt-5.4", efforts: [] }];
        },
        startRun(request: RunRequest) {
          const done = (async () => {
            // Let planner turns fall back cleanly to single-worker execution.
            if (request.instruction.includes("plan.json") && !request.instruction.includes("proposal.json")) {
              return;
            }
            const staging = request.extraWritableFolders?.[0];
            assert.ok(staging, "Expected staging dir in extraWritableFolders[0]");
            await mkdir(path.join(staging, "scripts"), { recursive: true });
            if (request.instruction.includes("Adversarial Stress-Test Orchestrator")) {
              // Exact UI Stress-test button flow (`POST /claims/:claimId/break-it` with `{ mode: "agent", questionId }`)
              await writeFile(
                path.join(staging, "scripts", "neg_ctrl_v2.py"),
                createNegativeControlScript(),
                "utf8",
              );
              await writeFile(
                path.join(staging, "proposal.json"),
                JSON.stringify({
                  checks: [
                    {
                      id: "chk-unp-neg-v2",
                      kind: "data",
                      title: "Negative control (sham vs placebo) on v2 primary",
                      role: "control",
                      targetCheckId: "chk-unp-v2",
                      targetLinks: [{ claimId: "clm-unp", role: "control" }],
                      declaredInputs: ["nboot-unpinned.csv"],
                      evidenceSourceKind: "measured",
                      scriptFile: "scripts/neg_ctrl_v2.py",
                      params: {
                        input_csv: "sources/nboot-unpinned.csv",
                        condition_column: "condition",
                        value_column: "value",
                        baseline_label: "placebo",
                        active_label: "drugA",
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
            } else if (request.instruction.includes("Attempt unrelated edit on focusClaimId")) {
              await writeFile(
                path.join(staging, "proposal.json"),
                JSON.stringify({
                  checks: [],
                  changes: [
                    {
                      kind: "reword-claim",
                      claimId: "clm-unp",
                      proposedText: "Unrequested arbitrary rewrite {{chk-unp-v1:diff}}.",
                      reason: "Unrelated reword without live-ref migration.",
                    },
                    {
                      kind: "remove-evidence",
                      claimId: "clm-unp",
                      targetCheckId: "chk-unp-v1",
                      reason: "Unrelated removal of sole primary without replacement.",
                    },
                  ],
                }),
                "utf8",
              );
            } else if (!request.instruction.includes("Re-run primary analysis at n_boot=500")) {
              await writeFile(path.join(staging, "scripts", "primary_v1.py"), nbootScript, "utf8");
              await writeFile(
                path.join(staging, "proposal.json"),
                JSON.stringify({
                  answerSummary: "drugA increases value over placebo.",
                  checks: [
                    {
                      id: "chk-nboot-v1",
                      kind: "data",
                      title: "Primary bootstrap comparison (v1)",
                      role: "primary",
                      targetClaimIds: ["clm-nboot"],
                      declaredInputs: ["nboot-recovery.csv"],
                      evidenceSourceKind: "measured",
                      design: primaryDesign,
                      scriptFile: "scripts/primary_v1.py",
                      params: { n_boot: 200, alpha: 0.05 },
                    },
                  ],
                  changes: [
                    {
                      kind: "add-claim",
                      claimId: "clm-nboot",
                      proposedText: "drugA raises value over placebo by {{chk-nboot-v1:diff}}.",
                      proposedRelevanceRole: "direct",
                      proposedRelevanceNote: "Directly compares drugA against placebo.",
                      reason: "Primary analysis with bootstrap CI.",
                    },
                  ],
                }),
                "utf8",
              );
            } else {
              assert.ok(staleChecksToRemoveForRecovery.length > 0, "Expected stale check IDs for recovery");
              await writeFile(path.join(staging, "scripts", "primary_v2.py"), nbootScript, "utf8");
              await writeFile(
                path.join(staging, "proposal.json"),
                JSON.stringify({
                  checks: [
                    {
                      id: "chk-nboot-v2",
                      kind: "data",
                      title: "Primary bootstrap comparison (v2, n_boot=500)",
                      role: "primary",
                      targetClaimIds: ["clm-nboot"],
                      declaredInputs: ["nboot-recovery.csv"],
                      evidenceSourceKind: "measured",
                      design: primaryDesign,
                      scriptFile: "scripts/primary_v2.py",
                      params: { n_boot: 500, alpha: 0.05 },
                    },
                  ],
                  changes: [
                    {
                      kind: "reword-claim",
                      claimId: "clm-nboot",
                      proposedText: "drugA raises value over placebo by {{chk-nboot-v2:diff}}.",
                      reason: "Bind headline number to updated primary check chk-nboot-v2.",
                    },
                    {
                      kind: "remove-evidence",
                      claimId: "clm-nboot",
                      targetCheckId: "chk-nboot-v1",
                      reason: "Remove obsolete primary check after structural parameter edit.",
                    },
                    ...staleChecksToRemoveForRecovery.map((staleId) => ({
                      kind: "remove-evidence",
                      claimId: "clm-nboot",
                      targetCheckId: staleId,
                      reason: "Remove stale stress test tied to obsolete primary check.",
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

      const recoveryRoot = await mkdtemp(path.join(tmpdir(), "deep-dive-v14-r5-recovery-"));
      const recBoards = path.join(recoveryRoot, "projects");
      const recData = path.join(recoveryRoot, "data");
      const recRenderer = path.join(recoveryRoot, "renderer");
      const recExportDest = path.join(recoveryRoot, "exports");
      await Promise.all([
        mkdir(recBoards, { recursive: true }),
        mkdir(recData, { recursive: true }),
        mkdir(recRenderer, { recursive: true }),
        mkdir(recExportDest, { recursive: true }),
      ]);
      await seedReadyV2PythonEnvForE2E(recData);
      await writeFile(path.join(recRenderer, "index.html"), "<!doctype html><html><body>ok</body></html>\n", "utf8");

      const recServer = await startServer({
        boardsFolder: recBoards,
        settingsFile: path.join(recData, "settings.json"),
        rendererFolder: recRenderer,
        agentPrograms: [customAgent],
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

      const waitRecIdle = async (projectId: string): Promise<V2ProjectStateResponse> => {
        for (let i = 0; i < 200; i += 1) {
          const state = await recApi<V2ProjectStateResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}`);
          assert.equal(state.status, 200);
          if (state.body.activeRuns.length === 0 && !state.body.autopilot.isRunning) {
            return state.body;
          }
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
        throw new Error(`Project ${projectId} did not become idle`);
      };

      try {
        const csvPath = path.join(recoveryRoot, "nboot-recovery.csv");
        await writeFile(
          csvPath,
          [
            "sample_id,site,condition,value",
            "S1,SiteA,placebo,10.0",
            "S2,SiteA,placebo,10.2",
            "S3,SiteA,placebo,9.9",
            "S4,SiteA,drugA,18.0",
            "S5,SiteA,drugA,18.3",
            "S6,SiteA,drugA,17.8",
            "S7,SiteA,sham,10.1",
            "S8,SiteA,sham,10.0",
            "S9,SiteB,placebo,10.1",
            "S10,SiteB,placebo,9.8",
            "S11,SiteB,placebo,10.3",
            "S12,SiteB,drugA,18.1",
            "S13,SiteB,drugA,17.9",
            "S14,SiteB,drugA,18.4",
            "S15,SiteB,sham,10.2",
            "S16,SiteB,sham,9.9",
            "",
          ].join("\n"),
          "utf8",
        );

        // 1. Create project + run real POST /ask -> primary check with live value ref + negative control!
        const created = await recApi<V2ProjectStateResponse>("/api/v2/projects", {
          method: "POST",
          body: {
            title: "Unknown Param Recovery E2E",
            question: "Does drugA increase value over placebo?",
            sourcePaths: [csvPath],
            startIntake: false,
          },
        });
        assert.equal(created.status, 201);
        const projectId = created.body.evaluated.project.id;
        const projectDir = path.join(recBoards, projectId);

        const ask1 = await recApi<V2ProjectStateResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/ask`, {
          method: "POST",
          body: { prompt: "Compare drugA vs placebo using nboot-recovery.csv." },
        });
        assert.equal(ask1.status, 202);
        let state = await waitRecIdle(projectId);
        assert.equal(state.lastError, undefined, `Unexpected ask1 error: ${state.lastError}`);

        // Accept any pending add-claim if not auto-accepted.
        for (const ch of state.evaluated.project.trackedChanges.filter((c) => c.status === "pending")) {
          const acc = await recApi<V2ProjectStateResponse>(
            `/api/v2/projects/${encodeURIComponent(projectId)}/changes/${encodeURIComponent(ch.id)}/accept`,
            { method: "POST" },
          );
          assert.equal(acc.status, 200);
          state = acc.body;
        }

        // Ensure a passing negative control targeting chk-nboot-v1 exists (run via real POST /break-it if not auto-run).
        let oldNegCtrl = Object.values(state.evaluated.project.checks).find(
          (c) => c.builtInBreakItKind === "negative-control" && c.targetCheckId === "chk-nboot-v1",
        );
        if (!oldNegCtrl) {
          const runNeg1 = await recApi<V2ProjectStateResponse>(
            `/api/v2/projects/${encodeURIComponent(projectId)}/claims/clm-nboot/break-it`,
            {
              method: "POST",
              body: {
                mode: "deterministic",
                deterministicKind: "negative-control",
                targetCheckId: "chk-nboot-v1",
              },
            },
          );
          assert.equal(runNeg1.status, 200, `Baseline negative control failed: ${JSON.stringify(runNeg1.body)}`);
          state = runNeg1.body;
          oldNegCtrl = Object.values(state.evaluated.project.checks).find(
            (c) => c.builtInBreakItKind === "negative-control" && c.targetCheckId === "chk-nboot-v1",
          );
        }
        assert.ok(oldNegCtrl, "Expected baseline negative control check");
        assert.equal(oldNegCtrl.verdict, "supports");
        staleChecksToRemoveForRecovery = state.evaluated.project.claims
          .find((c) => c.id === "clm-nboot")!
          .evidence.filter((e) => state.evaluated.project.checks[e.checkId]?.targetCheckId === "chk-nboot-v1")
          .map((e) => e.checkId);
        assert.ok(staleChecksToRemoveForRecovery.includes(oldNegCtrl.id));

        // Pin clm-nboot so reword-claim stays pending for explicit scientist review during recovery.
        const pinResp = await recApi<V2ProjectStateResponse>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/pin`,
          { method: "POST", body: { claimId: "clm-nboot", pinned: true } },
        );
        assert.equal(pinResp.status, 200);

        const baselineClaim = state.evaluated.claims.find((c) => c.claim.id === "clm-nboot")!;
        assert.equal(baselineClaim.primaryStatus, "observed");
        assert.equal(baselineClaim.predicates.R, true);
        assert.equal(baselineClaim.predicates.T, false);

        // 2. Edit unknown param `n_boot: 500` on primary via PATCH /checks/:id/params -> design removed -> negative control becomes stale!
        const patchNboot = await recApi<V2UpdateParamsResponse>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/checks/chk-nboot-v1/params`,
          { method: "PATCH", body: { paramsPatch: { n_boot: 500 } } },
        );
        assert.equal(patchNboot.status, 200);
        assert.equal(patchNboot.body.check.design, undefined, "Editing unknown param n_boot must remove design");
        assert.equal(patchNboot.body.state.evaluated.project.checks[oldNegCtrl.id]?.verdict, "stale");

        const staleRerun = await recApi<V2UpdateParamsResponse>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/checks/${encodeURIComponent(oldNegCtrl.id)}/params`,
          { method: "PATCH", body: { paramsPatch: {} } },
        );
        assert.equal(staleRerun.status, 200);
        assert.equal(staleRerun.body.check.verdict, "stale", "Negative control must remain stale while target lacks design");
        assert.equal(staleRerun.body.state.evaluated.checkFreshness[oldNegCtrl.id]?.isStale, true);

        // MF #1b: Attempting to auto-plan a fresh negative control against design-less target returns 409 with actionable recovery guidance!
        const noDesignAttempt = await recApi<{ error: string }>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/claims/clm-nboot/break-it`,
          {
            method: "POST",
            body: {
              mode: "deterministic",
              deterministicKind: "negative-control",
              targetCheckId: "chk-nboot-v1",
            },
          },
        );
        assert.equal(noDesignAttempt.status, 409);
        assert.match(noDesignAttempt.body.error, /Run a new analysis on this finding, accept the proposed removal/i);
        assert.equal(/edit this stress test's parameters directly/i.test(noDesignAttempt.body.error), false);

        // 3. Run new analysis via REAL POST /ask proposing chk-nboot-v2 with design, reword-claim updating live value ref,
        //    and remove-evidence tracked changes for obsolete chk-nboot-v1 + stale negative control!
        const ask2 = await recApi<V2ProjectStateResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/ask`, {
          method: "POST",
          body: { prompt: "Re-run primary analysis at n_boot=500 with design and propose removing obsolete checks." },
        });
        assert.equal(ask2.status, 202);
        const afterAsk2 = await waitRecIdle(projectId);
        assert.equal(afterAsk2.lastError, undefined, `Unexpected ask2 error: ${afterAsk2.lastError}`);

        const pendingChanges = afterAsk2.evaluated.project.trackedChanges.filter((c) => c.status === "pending");
        const rewordChange = pendingChanges.find((c) => c.kind === "reword-claim" && c.claimId === "clm-nboot");
        const removePrimaryChange = pendingChanges.find(
          (c) => c.kind === "remove-evidence" && c.claimId === "clm-nboot" && c.targetCheckId === "chk-nboot-v1",
        );
        const removeStressChanges = pendingChanges.filter(
          (c) =>
            c.kind === "remove-evidence" &&
            c.claimId === "clm-nboot" &&
            c.targetCheckId !== undefined &&
            staleChecksToRemoveForRecovery.includes(c.targetCheckId),
        );
        assert.ok(rewordChange, "Expected pending reword-claim tracked change");
        assert.ok(removePrimaryChange, "Expected pending remove-evidence tracked change for obsolete primary");
        assert.equal(
          removeStressChanges.length,
          staleChecksToRemoveForRecovery.length,
          "Expected pending remove-evidence tracked changes for every stale stress test targeting obsolete primary",
        );

        // 4. Scientist accepts tracked changes via REAL POST /changes/:changeId/accept!
        //    Removing obsolete primary BEFORE updating the live value reference must be blocked (409).
        const blockedRemovePrimary = await recApi<{ error: string }>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/changes/${encodeURIComponent(removePrimaryChange.id)}/accept`,
          { method: "POST" },
        );
        assert.equal(blockedRemovePrimary.status, 409, "Must block removing check while claim text still references it");

        const accReword = await recApi<V2ProjectStateResponse>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/changes/${encodeURIComponent(rewordChange.id)}/accept`,
          { method: "POST" },
        );
        assert.equal(accReword.status, 200);
        const accRemPrimary = await recApi<V2ProjectStateResponse>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/changes/${encodeURIComponent(removePrimaryChange.id)}/accept`,
          { method: "POST" },
        );
        assert.equal(accRemPrimary.status, 200);
        let stateAfterRemovals = accRemPrimary.body;
        for (const remCh of removeStressChanges) {
          const accRem = await recApi<V2ProjectStateResponse>(
            `/api/v2/projects/${encodeURIComponent(projectId)}/changes/${encodeURIComponent(remCh.id)}/accept`,
            { method: "POST" },
          );
          assert.equal(accRem.status, 200);
          stateAfterRemovals = accRem.body;
        }

        const staleOnOldPrimary = stateAfterRemovals.evaluated.project.claims
          .find((c) => c.id === "clm-nboot")!
          .evidence.filter((e) => stateAfterRemovals.evaluated.project.checks[e.checkId]?.targetCheckId === "chk-nboot-v1");
        assert.equal(
          staleOnOldPrimary.length,
          0,
          `Expected zero remaining stress tests targeting obsolete chk-nboot-v1, found: ${JSON.stringify(staleOnOldPrimary)}`,
        );

        // MF #1a: Trying to run break-it against the obsolete primary now returns HTTP 409 with actionable recovery message!
        const obsoleteTargetResp = await recApi<{ error: string }>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/claims/clm-nboot/break-it`,
          {
            method: "POST",
            body: {
              mode: "deterministic",
              deterministicKind: "negative-control",
              targetCheckId: "chk-nboot-v1",
            },
          },
        );
        assert.equal(obsoleteTargetResp.status, 409);
        assert.match(obsoleteTargetResp.body.error, /is no longer an active primary\/replication check on finding/i);

        // 5. Run fresh negative control via REAL POST /claims/:claimId/break-it targeting chk-nboot-v2!
        const freshNeg = await recApi<V2ProjectStateResponse>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/claims/clm-nboot/break-it`,
          {
            method: "POST",
            body: {
              mode: "deterministic",
              deterministicKind: "negative-control",
              targetCheckId: "chk-nboot-v2",
            },
          },
        );
        assert.equal(freshNeg.status, 200, `Expected fresh negative control to succeed, got ${JSON.stringify(freshNeg.body)}`);

        // Confirm updated wording if reword-claim required wording confirmation (zero check staleness remains).
        const claimBeforeConfirm = freshNeg.body.evaluated.claims.find((c) => c.claim.id === "clm-nboot")!;
        if (claimBeforeConfirm.wordingConfirmBasis !== undefined && claimBeforeConfirm.predicates.T) {
          const confirmWording = await recApi<V2ProjectStateResponse>(
            `/api/v2/projects/${encodeURIComponent(projectId)}/claims/clm-nboot/confirm-wording`,
            { method: "POST", body: { expectedBasis: claimBeforeConfirm.wordingConfirmBasis } },
          );
          assert.equal(confirmWording.status, 200, `confirm-wording failed: ${JSON.stringify(confirmWording.body)}`);
        }

        // 6. Reload (GET /projects/:id + readProject + evaluateProject) AND Export + run_all.py replay!
        const reloadedHttp = await recApi<V2ProjectStateResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}`);
        assert.equal(reloadedHttp.status, 200);
        const reloadedClaimHttp = reloadedHttp.body.evaluated.claims.find((c) => c.claim.id === "clm-nboot")!;
        assert.equal(reloadedClaimHttp.primaryStatus, "observed");
        assert.equal(reloadedClaimHttp.predicates.S, true);
        assert.equal(reloadedClaimHttp.predicates.R, true);
        assert.equal(reloadedClaimHttp.predicates.T, false, "Reloaded finding must have zero stuck Needs rerun (T=false)");

        const diskProject = await readProject(projectDir);
        const diskEvaluated = evaluateProject(diskProject, await readOnDiskCheckHashes(projectDir, diskProject));
        const diskClaim = diskEvaluated.claims.find((c) => c.claim.id === "clm-nboot")!;
        assert.equal(diskClaim.primaryStatus, "observed");
        assert.equal(diskClaim.predicates.S, true);
        assert.equal(diskClaim.predicates.R, true);
        assert.equal(diskClaim.predicates.T, false);
        const newNegCheck = Object.values(diskProject.checks).find(
          (c) => c.builtInBreakItKind === "negative-control" && c.targetCheckId === "chk-nboot-v2",
        );
        assert.ok(newNegCheck, "Expected fresh negative control targeting chk-nboot-v2");
        assert.equal(newNegCheck.verdict, "supports");
        assert.equal(diskEvaluated.checkFreshness[newNegCheck.id]?.isStale, false);

        const exportTarget = path.join(recExportDest, "recovery-bundle");
        const exported = await recApi<V2ExportResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/export`, {
          method: "POST",
          body: { destinationFolder: exportTarget },
        });
        assert.equal(exported.status, 201, `Expected export 201, got ${JSON.stringify(exported.body)}`);
        const replay = await execFileAsync("python3", [exported.body.runAllPath], {
          cwd: exported.body.exportFolder,
          timeout: 30_000,
          encoding: "utf8",
        });
        const replayReport = JSON.parse(replay.stdout) as { ok: boolean; errors: string[]; verifiedCheckCount: number };
        assert.equal(replayReport.ok, true, `run_all.py replay failed: ${JSON.stringify(replayReport.errors)}`);
        assert.deepEqual(replayReport.errors, []);
        assert.ok(replayReport.verifiedCheckCount >= 2);
      } finally {
        await recServer.close();
        await rm(recoveryRoot, { recursive: true, force: true });
      }
    },
  );

  test(
    "R6/R7 MF #1: default UNPINNED finding recovery from Finding Detail (claimId set) keeps recovery reword-claim + remove-evidence pending, drops unrelated edits on focusClaimId -> 409 before reword -> accept -> UI Stress-test (mode: agent) -> confirm wording -> reload -> export -> run_all.py -> reopen -> re-export",
    { timeout: 60_000 },
    async () => {
      const nbootScript = `import argparse, csv, json
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument("--params", required=True)
p.add_argument("--out", required=True)
a = p.parse_args()
params = json.loads(Path(a.params).read_text(encoding="utf-8"))
n_boot = int(params["n_boot"])
drug, placebo = [], []
with (Path("sources") / "nboot-unpinned.csv").open("r", encoding="utf-8") as fh:
    for row in csv.DictReader(fh):
        if row["condition"] == "drugA":
            drug.append(float(row["value"]))
        elif row["condition"] == "placebo":
            placebo.append(float(row["value"]))
diff = round((sum(drug) / len(drug)) - (sum(placebo) / len(placebo)), 4)
out = Path(a.out)
out.mkdir(parents=True, exist_ok=True)
(out / "figure.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="40"><text x="5" y="20">ok</text></svg>\\n', encoding="utf-8")
(out / "result.json").write_text(json.dumps({
    "verdict": "supports" if diff > 1.0 else "contradicts",
    "summary": f"drugA - placebo = {diff} (n_boot={n_boot})",
    "metrics": {"diff": diff, "n_boot": n_boot},
    "figurePath": "figure.svg",
}) + "\\n", encoding="utf-8")
`;
      const primaryDesign = {
        input_csv: "nboot-unpinned.csv",
        value_column: "value",
        comparison: {
          kind: "two-group" as const,
          condition_column: "condition",
          group_a: "drugA",
          group_b: "placebo",
          control_label: "sham",
        },
        unit_column: "sample_id",
        group_columns: ["site"],
        claimAssertion: "effect" as const,
      };

      let staleChecksToRemoveForRecovery: string[] = [];
      const customAgent: AgentProgram = {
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
            assert.ok(staging, "Expected staging dir in extraWritableFolders[0]");
            await mkdir(path.join(staging, "scripts"), { recursive: true });
            if (request.instruction.includes("Adversarial Stress-Test Orchestrator")) {
              // Exact UI Stress-test button flow (`POST /claims/:claimId/break-it` with `{ mode: "agent", questionId }`)
              await writeFile(
                path.join(staging, "scripts", "neg_ctrl_v2.py"),
                createNegativeControlScript(),
                "utf8",
              );
              await writeFile(
                path.join(staging, "proposal.json"),
                JSON.stringify({
                  checks: [
                    {
                      id: "chk-unp-neg-v2",
                      kind: "data",
                      title: "Negative control (sham vs placebo) on v2 primary",
                      role: "control",
                      targetCheckId: "chk-unp-v2",
                      targetLinks: [{ claimId: "clm-unp", role: "control" }],
                      declaredInputs: ["nboot-unpinned.csv"],
                      evidenceSourceKind: "measured",
                      scriptFile: "scripts/neg_ctrl_v2.py",
                      params: {
                        input_csv: "sources/nboot-unpinned.csv",
                        condition_column: "condition",
                        value_column: "value",
                        baseline_label: "placebo",
                        active_label: "drugA",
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
            } else if (request.instruction.includes("Attempt unrelated edit on focusClaimId")) {
              await writeFile(
                path.join(staging, "proposal.json"),
                JSON.stringify({
                  checks: [],
                  changes: [
                    {
                      kind: "reword-claim",
                      claimId: "clm-unp",
                      proposedText: "Unrequested arbitrary rewrite {{chk-unp-v1:diff}}.",
                      reason: "Unrelated reword without live-ref migration.",
                    },
                    {
                      kind: "remove-evidence",
                      claimId: "clm-unp",
                      targetCheckId: "chk-unp-v1",
                      reason: "Unrelated removal of sole primary without replacement.",
                    },
                  ],
                }),
                "utf8",
              );
            } else if (!request.instruction.includes("Re-run primary analysis at n_boot=500")) {
              await writeFile(path.join(staging, "scripts", "primary_v1.py"), nbootScript, "utf8");
              await writeFile(
                path.join(staging, "proposal.json"),
                JSON.stringify({
                  answerSummary: "drugA increases value over placebo.",
                  checks: [
                    {
                      id: "chk-unp-v1",
                      kind: "data",
                      title: "Primary bootstrap comparison (v1)",
                      role: "primary",
                      targetClaimIds: ["clm-unp"],
                      declaredInputs: ["nboot-unpinned.csv"],
                      evidenceSourceKind: "measured",
                      design: primaryDesign,
                      scriptFile: "scripts/primary_v1.py",
                      params: { n_boot: 200, alpha: 0.05 },
                    },
                  ],
                  changes: [
                    {
                      kind: "add-claim",
                      claimId: "clm-unp",
                      proposedText: "drugA raises value over placebo by {{chk-unp-v1:diff}}.",
                      proposedRelevanceRole: "direct",
                      proposedRelevanceNote: "Directly compares drugA against placebo.",
                      reason: "Primary analysis with bootstrap CI.",
                    },
                  ],
                }),
                "utf8",
              );
            } else {
              assert.ok(staleChecksToRemoveForRecovery.length > 0, "Expected stale check IDs for recovery");
              await writeFile(path.join(staging, "scripts", "primary_v2.py"), nbootScript, "utf8");
              await writeFile(
                path.join(staging, "proposal.json"),
                JSON.stringify({
                  checks: [
                    {
                      id: "chk-unp-v2",
                      kind: "data",
                      title: "Primary bootstrap comparison (v2, n_boot=500)",
                      role: "primary",
                      targetClaimIds: ["clm-unp"],
                      declaredInputs: ["nboot-unpinned.csv"],
                      evidenceSourceKind: "measured",
                      design: primaryDesign,
                      scriptFile: "scripts/primary_v2.py",
                      params: { n_boot: 500, alpha: 0.05 },
                    },
                  ],
                  changes: [
                    {
                      kind: "reword-claim",
                      claimId: "clm-unp",
                      proposedText: "drugA raises value over placebo by {{chk-unp-v2:diff}}.",
                      reason: "Update live value ref to chk-unp-v2.",
                    },
                    {
                      kind: "remove-evidence",
                      claimId: "clm-unp",
                      targetCheckId: "chk-unp-v1",
                      reason: "Remove obsolete design-less primary check.",
                    },
                    ...staleChecksToRemoveForRecovery.map((staleId) => ({
                      kind: "remove-evidence",
                      claimId: "clm-unp",
                      targetCheckId: staleId,
                      reason: "Remove stale stress test tied to obsolete primary check.",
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

      const recoveryRoot = await mkdtemp(path.join(tmpdir(), "deep-dive-v14-r6-unpinned-recovery-"));
      const recBoards = path.join(recoveryRoot, "projects");
      const recData = path.join(recoveryRoot, "data");
      const recRenderer = path.join(recoveryRoot, "renderer");
      const recExportDest = path.join(recoveryRoot, "exports");
      await Promise.all([
        mkdir(recBoards, { recursive: true }),
        mkdir(recData, { recursive: true }),
        mkdir(recRenderer, { recursive: true }),
        mkdir(recExportDest, { recursive: true }),
      ]);
      await seedReadyV2PythonEnvForE2E(recData);
      await writeFile(path.join(recRenderer, "index.html"), "<!doctype html><html><body>ok</body></html>\n", "utf8");

      const startRecServer = () =>
        startServer({
          boardsFolder: recBoards,
          settingsFile: path.join(recData, "settings.json"),
          rendererFolder: recRenderer,
          agentPrograms: [customAgent],
          openSourcePage: async () => {},
          openExternalLink: async () => {},
          openSignInLink: async () => {},
          uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder: recData, uvDownload: pinUvDownload() },
        });

      let recServer = await startRecServer();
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

      const waitRecIdle = async (projectId: string): Promise<V2ProjectStateResponse> => {
        for (let i = 0; i < 200; i += 1) {
          const state = await recApi<V2ProjectStateResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}`);
          assert.equal(state.status, 200);
          if (state.body.activeRuns.length === 0 && !state.body.autopilot.isRunning) {
            return state.body;
          }
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
        throw new Error(`Project ${projectId} did not become idle`);
      };

      try {
        const csvPath = path.join(recoveryRoot, "nboot-unpinned.csv");
        await writeFile(
          csvPath,
          [
            "sample_id,site,condition,value",
            "S1,SiteA,placebo,10.0",
            "S2,SiteA,placebo,10.2",
            "S3,SiteA,placebo,9.9",
            "S4,SiteA,drugA,18.0",
            "S5,SiteA,drugA,18.3",
            "S6,SiteA,drugA,17.8",
            "S7,SiteA,sham,10.1",
            "S8,SiteA,sham,10.0",
            "S9,SiteB,placebo,10.1",
            "S10,SiteB,placebo,9.8",
            "S11,SiteB,placebo,10.3",
            "S12,SiteB,drugA,18.1",
            "S13,SiteB,drugA,17.9",
            "S14,SiteB,drugA,18.4",
            "S15,SiteB,sham,10.2",
            "S16,SiteB,sham,9.9",
            "",
          ].join("\n"),
          "utf8",
        );

        const created = await recApi<V2ProjectStateResponse>("/api/v2/projects", {
          method: "POST",
          body: {
            title: "Unpinned Recovery E2E",
            question: "Does drugA increase value over placebo?",
            sourcePaths: [csvPath],
            startIntake: false,
          },
        });
        assert.equal(created.status, 201);
        const projectId = created.body.evaluated.project.id;
        const projectDir = path.join(recBoards, projectId);

        const ask1 = await recApi<V2ProjectStateResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/ask`, {
          method: "POST",
          body: { prompt: "Compare drugA vs placebo using nboot-unpinned.csv." },
        });
        assert.equal(ask1.status, 202);
        let state = await waitRecIdle(projectId);
        assert.equal(state.lastError, undefined, `Unexpected ask1 error: ${state.lastError}`);

        // Confirm finding starts UNPINNED (reviewState === "unreviewed") — DO NOT PIN IT!
        const initialClaim = state.evaluated.project.claims.find((c) => c.id === "clm-unp");
        assert.ok(initialClaim, "Expected agent-added clm-unp to be published automatically");
        assert.equal(initialClaim.reviewState, "unreviewed", "Default agent-added finding must be unpinned (unreviewed)");

        // Ensure baseline negative control targeting chk-unp-v1 exists.
        let oldNegCtrl = Object.values(state.evaluated.project.checks).find(
          (c) => c.builtInBreakItKind === "negative-control" && c.targetCheckId === "chk-unp-v1",
        );
        if (!oldNegCtrl) {
          const runNeg1 = await recApi<V2ProjectStateResponse>(
            `/api/v2/projects/${encodeURIComponent(projectId)}/claims/clm-unp/break-it`,
            {
              method: "POST",
              body: {
                mode: "deterministic",
                deterministicKind: "negative-control",
                targetCheckId: "chk-unp-v1",
              },
            },
          );
          assert.equal(runNeg1.status, 200);
          state = runNeg1.body;
          oldNegCtrl = Object.values(state.evaluated.project.checks).find(
            (c) => c.builtInBreakItKind === "negative-control" && c.targetCheckId === "chk-unp-v1",
          );
        }
        assert.ok(oldNegCtrl);
        assert.equal(oldNegCtrl.verdict, "supports");
        staleChecksToRemoveForRecovery = state.evaluated.project.claims
          .find((c) => c.id === "clm-unp")!
          .evidence.filter((e) => state.evaluated.project.checks[e.checkId]?.targetCheckId === "chk-unp-v1")
          .map((e) => e.checkId);
        assert.ok(staleChecksToRemoveForRecovery.includes(oldNegCtrl.id));

        // 2. PATCH n_boot: 500 -> design removed -> negative control stale & POST /break-it returns 409 mentioning Use this!
        const patchNboot = await recApi<V2UpdateParamsResponse>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/checks/chk-unp-v1/params`,
          { method: "PATCH", body: { paramsPatch: { n_boot: 500 } } },
        );
        assert.equal(patchNboot.status, 200);
        assert.equal(patchNboot.body.check.design, undefined);
        assert.equal(patchNboot.body.state.evaluated.project.checks[oldNegCtrl.id]?.verdict, "stale");

        const noDesignAttempt = await recApi<{ error: string }>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/claims/clm-unp/break-it`,
          {
            method: "POST",
            body: {
              mode: "deterministic",
              deterministicKind: "negative-control",
              targetCheckId: "chk-unp-v1",
            },
          },
        );
        assert.equal(noDesignAttempt.status, 409);
        assert.match(noDesignAttempt.body.error, /Use this/i);

        // 3a. Verify unrelated reword / sole-primary removal on focusClaimId (`claimId` set) ARE STILL DROPPED!
        const askUnrelated = await recApi<V2ProjectStateResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/ask`, {
          method: "POST",
          body: {
            prompt: "Attempt unrelated edit on focusClaimId without replacement.",
            claimId: "clm-unp",
            allowWebSearch: false,
          },
        });
        assert.equal(askUnrelated.status, 202);
        const afterUnrelated = await waitRecIdle(projectId);
        assert.equal(
          afterUnrelated.evaluated.project.trackedChanges.filter((c) => c.status === "pending").length,
          0,
          "Unrelated reword-claim and sole-primary remove-evidence on focusClaimId must still be dropped",
        );

        // 3b. Exact UI Finding Detail Ask (`DraftWorkspace.tsx:2777-2783` with `claimId: "clm-unp"`) proposing
        //     chk-unp-v2 + recovery reword-claim + remove-evidence on the STILL-UNPINNED finding!
        const primaryQuestionId = state.evaluated.project.questions?.[0]?.id;
        const ask2 = await recApi<V2ProjectStateResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/ask`, {
          method: "POST",
          body: {
            prompt: "Re-run primary analysis at n_boot=500 with design and propose removing obsolete checks.",
            claimId: "clm-unp",
            allowWebSearch: false,
            ...(primaryQuestionId !== undefined ? { questionId: primaryQuestionId } : {}),
          },
        });
        assert.equal(ask2.status, 202);
        const afterAsk2 = await waitRecIdle(projectId);
        assert.equal(afterAsk2.lastError, undefined);
        assert.equal(
          afterAsk2.evaluated.project.claims.find((c) => c.id === "clm-unp")?.reviewState,
          "unreviewed",
          "Finding must still be unpinned before scientist accepts recovery changes",
        );

        const pendingChanges = afterAsk2.evaluated.project.trackedChanges.filter((c) => c.status === "pending");
        const rewordChange = pendingChanges.find((c) => c.kind === "reword-claim" && c.claimId === "clm-unp");
        const removePrimaryChange = pendingChanges.find(
          (c) => c.kind === "remove-evidence" && c.claimId === "clm-unp" && c.targetCheckId === "chk-unp-v1",
        );
        const removeStressChanges = pendingChanges.filter(
          (c) =>
            c.kind === "remove-evidence" &&
            c.claimId === "clm-unp" &&
            c.targetCheckId !== undefined &&
            staleChecksToRemoveForRecovery.includes(c.targetCheckId),
        );
        assert.ok(rewordChange, "reword-claim from Finding Detail Ask (focusClaimId) must remain PENDING");
        assert.ok(removePrimaryChange, "remove-evidence for obsolete primary from Finding Detail Ask must remain PENDING");
        assert.equal(
          removeStressChanges.length,
          staleChecksToRemoveForRecovery.length,
          "Every remove-evidence for stale stress tests from Finding Detail Ask must remain PENDING",
        );

        // 4. Accepting remove-evidence on chk-unp-v1 BEFORE accepting reword-claim MUST return 409!
        const blockedRemovePrimary = await recApi<{ error: string }>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/changes/${encodeURIComponent(removePrimaryChange.id)}/accept`,
          { method: "POST" },
        );
        assert.equal(blockedRemovePrimary.status, 409);

        // Accept reword-claim first, then remove-evidence for obsolete primary and obsolete stress tests.
        const accReword = await recApi<V2ProjectStateResponse>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/changes/${encodeURIComponent(rewordChange.id)}/accept`,
          { method: "POST" },
        );
        assert.equal(accReword.status, 200);
        const accRemPrimary = await recApi<V2ProjectStateResponse>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/changes/${encodeURIComponent(removePrimaryChange.id)}/accept`,
          { method: "POST" },
        );
        assert.equal(accRemPrimary.status, 200);
        for (const remCh of removeStressChanges) {
          const accRem = await recApi<V2ProjectStateResponse>(
            `/api/v2/projects/${encodeURIComponent(projectId)}/changes/${encodeURIComponent(remCh.id)}/accept`,
            { method: "POST" },
          );
          assert.equal(accRem.status, 200);
        }

        // 5. Trigger Stress-test using the EXACT UI request (`DraftWorkspace.tsx:2535`: `{ mode: "agent", questionId }`)!
        const stressBtnResp = await recApi<V2ProjectStateResponse>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/claims/clm-unp/break-it`,
          {
            method: "POST",
            body: {
              mode: "agent",
              ...(primaryQuestionId !== undefined ? { questionId: primaryQuestionId } : {}),
            },
          },
        );
        assert.equal(stressBtnResp.status, 202, `Expected UI Stress-test 202, got ${JSON.stringify(stressBtnResp.body)}`);
        const afterStress = await waitRecIdle(projectId);
        assert.equal(afterStress.lastError, undefined, `Unexpected UI Stress-test error: ${afterStress.lastError}`);
        const newNegFromUi = afterStress.evaluated.project.checks["chk-unp-neg-v2"];
        assert.ok(newNegFromUi, "Expected fresh negative control chk-unp-neg-v2 from UI Stress-test");
        assert.equal(newNegFromUi.verdict, "supports");
        assert.equal(newNegFromUi.targetCheckId, "chk-unp-v2");
        assert.equal(afterStress.evaluated.checkFreshness["chk-unp-neg-v2"]?.isStale, false);

        const claimBeforeConfirm = afterStress.evaluated.claims.find((c) => c.claim.id === "clm-unp")!;
        if (claimBeforeConfirm.wordingConfirmBasis !== undefined && claimBeforeConfirm.predicates.T) {
          const confirmWording = await recApi<V2ProjectStateResponse>(
            `/api/v2/projects/${encodeURIComponent(projectId)}/claims/clm-unp/confirm-wording`,
            { method: "POST", body: { expectedBasis: claimBeforeConfirm.wordingConfirmBasis } },
          );
          assert.equal(confirmWording.status, 200);
        }

        // 6. Reload -> Export -> run_all.py replay -> Reopen (fresh server instance) -> Re-export -> run_all.py replay!
        const reloadedHttp = await recApi<V2ProjectStateResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}`);
        assert.equal(reloadedHttp.status, 200);
        const reloadedClaim = reloadedHttp.body.evaluated.claims.find((c) => c.claim.id === "clm-unp")!;
        assert.equal(reloadedClaim.primaryStatus, "observed");
        assert.equal(reloadedClaim.predicates.S, true);
        assert.equal(reloadedClaim.predicates.R, true);
        assert.equal(reloadedClaim.predicates.T, false);

        const exported1 = await recApi<V2ExportResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/export`, {
          method: "POST",
          body: { destinationFolder: path.join(recExportDest, "unpinned-bundle-1") },
        });
        assert.equal(exported1.status, 201);
        const replay1 = await execFileAsync("python3", [exported1.body.runAllPath], {
          cwd: exported1.body.exportFolder,
          timeout: 30_000,
          encoding: "utf8",
        });
        const report1 = JSON.parse(replay1.stdout) as { ok: boolean; errors: string[] };
        assert.equal(report1.ok, true, `run_all.py replay 1 failed: ${JSON.stringify(report1.errors)}`);
        assert.deepEqual(report1.errors, []);

        // Restart server (real reopen from disk) and re-export!
        await recServer.close();
        recServer = await startRecServer();
        const reopened = await recApi<V2ProjectStateResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}`);
        assert.equal(reopened.status, 200);
        const reopenedClaim = reopened.body.evaluated.claims.find((c) => c.claim.id === "clm-unp")!;
        assert.equal(reopenedClaim.primaryStatus, "observed");
        assert.equal(reopenedClaim.predicates.R, true);
        assert.equal(reopenedClaim.predicates.T, false);

        const diskProject = await readProject(projectDir);
        const diskEvaluated = evaluateProject(diskProject, await readOnDiskCheckHashes(projectDir, diskProject));
        assert.equal(diskEvaluated.claims.find((c) => c.claim.id === "clm-unp")?.predicates.T, false);

        const exported2 = await recApi<V2ExportResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/export`, {
          method: "POST",
          body: { destinationFolder: path.join(recExportDest, "unpinned-bundle-2") },
        });
        assert.equal(exported2.status, 201);
        const replay2 = await execFileAsync("python3", [exported2.body.runAllPath], {
          cwd: exported2.body.exportFolder,
          timeout: 30_000,
          encoding: "utf8",
        });
        const report2 = JSON.parse(replay2.stdout) as { ok: boolean; errors: string[] };
        assert.equal(report2.ok, true, `run_all.py replay 2 failed: ${JSON.stringify(report2.errors)}`);
        assert.deepEqual(report2.errors, []);
      } finally {
        await recServer.close();
        await rm(recoveryRoot, { recursive: true, force: true });
      }
    },
  );

  test(
    "R8 MF #3 E2E: Finding Detail Ask drops unrelated reword/remove on two-primary finding without new replacement, while real replacement recovery succeeds",
    { timeout: 60_000 },
    async () => {
      const rootDir = await mkdtemp(path.join(tmpdir(), "deep-dive-v14-r8-mf3-e2e-"));
      const boardsDir = path.join(rootDir, "projects");
      const dataDir = path.join(rootDir, "data");
      const rendererDir = path.join(rootDir, "renderer");
      await Promise.all([
        mkdir(boardsDir, { recursive: true }),
        mkdir(dataDir, { recursive: true }),
        mkdir(rendererDir, { recursive: true }),
      ]);
      await seedReadyV2PythonEnvForE2E(dataDir);
      await writeFile(path.join(rendererDir, "index.html"), "<!doctype html><html><body>ok</body></html>\n", "utf8");

      const csvA = path.join(rootDir, "cohort_a.csv");
      const csvB = path.join(rootDir, "cohort_b.csv");
      await writeFile(
        csvA,
        [
          "sample_id,condition,value",
          "A1,placebo,10.0",
          "A2,placebo,10.2",
          "A3,drug,22.0",
          "A4,drug,22.2",
          "",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        csvB,
        [
          "sample_id,condition,value",
          "B1,placebo,10.0",
          "B2,placebo,10.5",
          "B3,drug,25.0",
          "B4,drug,25.5",
          "",
        ].join("\n"),
        "utf8",
      );

      const makeMetricScript = (csvName: string, metricKey: string): string =>
        [
          "import argparse, csv, json, os",
          "parser = argparse.ArgumentParser()",
          "parser.add_argument('--params', required=True)",
          "parser.add_argument('--out', required=True)",
          "args = parser.parse_args()",
          "os.makedirs(args.out, exist_ok=True)",
          `with open('sources/${csvName}', newline='', encoding='utf-8') as f:`,
          "    rows = list(csv.DictReader(f))",
          "a = [float(r['value']) for r in rows if r['condition'] == 'drug']",
          "b = [float(r['value']) for r in rows if r['condition'] == 'placebo']",
          "diff = round((sum(a)/len(a)) - (sum(b)/len(b)), 2)",
          "with open(os.path.join(args.out, 'figure.svg'), 'w', encoding='utf-8') as f:",
          "    f.write('<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"80\" height=\"40\"><rect width=\"80\" height=\"40\" fill=\"#fff\"/></svg>')",
          "with open(os.path.join(args.out, 'result.json'), 'w', encoding='utf-8') as f:",
          `    json.dump({'verdict': 'supports', 'summary': '${metricKey} positive', 'metrics': {'${metricKey}': diff}, 'figurePath': 'figure.svg'}, f)`,
          "",
        ].join("\n");

      const scriptedAgent: AgentProgram = {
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
            if (request.instruction.includes("R8_MF3_BAD_EDIT")) {
              // Propose dropping chk-a to hardcoded "12" + remove-evidence on chk-a with NO new check!
              await writeFile(
                path.join(staging, "proposal.json"),
                JSON.stringify({
                  checks: [],
                  changes: [
                    {
                      kind: "reword-claim",
                      claimId: "clm-r8-two",
                      proposedText: "12 vs {{chk-b:y}}",
                      reason: "Unrelated edit dropping chk-a without replacement.",
                    },
                    {
                      kind: "remove-evidence",
                      claimId: "clm-r8-two",
                      targetCheckId: "chk-a",
                      reason: "Remove healthy chk-a without replacement.",
                    },
                  ],
                }),
                "utf8",
              );
            } else if (request.instruction.includes("R8_MF3_REAL_RECOVERY")) {
              // Propose real replacement chk-a-new + reword migrating chk-a -> chk-a-new + remove chk-a!
              await writeFile(path.join(staging, "scripts", "chk_a_new.py"), makeMetricScript("cohort_a.csv", "x"), "utf8");
              await writeFile(
                path.join(staging, "proposal.json"),
                JSON.stringify({
                  checks: [
                    {
                      id: "chk-a-new",
                      kind: "data",
                      title: "Replacement primary A",
                      role: "primary",
                      targetLinks: [{ claimId: "clm-r8-two", role: "primary" }],
                      declaredInputs: ["cohort_a.csv"],
                      evidenceSourceKind: "measured",
                      design: {
                        input_csv: "cohort_a.csv",
                        value_column: "value",
                        comparison: {
                          kind: "two-group",
                          condition_column: "condition",
                          group_a: "drug",
                          group_b: "placebo",
                        },
                        unit_column: "sample_id",
                      },
                      scriptFile: "scripts/chk_a_new.py",
                      params: { version: 2 },
                    },
                  ],
                  changes: [
                    {
                      kind: "reword-claim",
                      claimId: "clm-r8-two",
                      proposedText: "{{chk-a-new:x}} vs {{chk-b:y}}",
                      reason: "Migrate chk-a live ref to replacement chk-a-new.",
                    },
                    {
                      kind: "remove-evidence",
                      claimId: "clm-r8-two",
                      targetCheckId: "chk-a",
                      reason: "Remove replaced primary chk-a.",
                    },
                  ],
                }),
                "utf8",
              );
            } else {
              // Initial intake creating two healthy linked primaries chk-a and chk-b on clm-r8-two.
              await writeFile(path.join(staging, "scripts", "chk_a.py"), makeMetricScript("cohort_a.csv", "x"), "utf8");
              await writeFile(path.join(staging, "scripts", "chk_b.py"), makeMetricScript("cohort_b.csv", "y"), "utf8");
              await writeFile(
                path.join(staging, "proposal.json"),
                JSON.stringify({
                  answerSummary: "Drug increases value in both cohorts.",
                  checks: [
                    {
                      id: "chk-a",
                      kind: "data",
                      title: "Primary A",
                      role: "primary",
                      targetClaimIds: ["clm-r8-two"],
                      declaredInputs: ["cohort_a.csv"],
                      evidenceSourceKind: "measured",
                      design: {
                        input_csv: "cohort_a.csv",
                        value_column: "value",
                        comparison: {
                          kind: "two-group",
                          condition_column: "condition",
                          group_a: "drug",
                          group_b: "placebo",
                        },
                        unit_column: "sample_id",
                      },
                      scriptFile: "scripts/chk_a.py",
                      params: {},
                    },
                    {
                      id: "chk-b",
                      kind: "data",
                      title: "Primary B",
                      role: "primary",
                      targetClaimIds: ["clm-r8-two"],
                      declaredInputs: ["cohort_b.csv"],
                      evidenceSourceKind: "measured",
                      design: {
                        input_csv: "cohort_b.csv",
                        value_column: "value",
                        comparison: {
                          kind: "two-group",
                          condition_column: "condition",
                          group_a: "drug",
                          group_b: "placebo",
                        },
                        unit_column: "sample_id",
                      },
                      scriptFile: "scripts/chk_b.py",
                      params: {},
                    },
                  ],
                  changes: [
                    {
                      kind: "add-claim",
                      claimId: "clm-r8-two",
                      proposedText: "{{chk-a:x}} vs {{chk-b:y}}",
                      proposedRelevanceRole: "direct",
                      proposedRelevanceNote: "Directly compares drug vs placebo across cohorts A and B.",
                      reason: "Two-cohort primary evidence.",
                    },
                  ],
                }),
                "utf8",
              );
            }
          })();
          return { done, async stop() {} };
        },
      };

      const srv = await startServer({
        boardsFolder: boardsDir,
        settingsFile: path.join(dataDir, "settings.json"),
        rendererFolder: rendererDir,
        agentPrograms: [scriptedAgent],
        openSourcePage: async () => {},
        openExternalLink: async () => {},
        openSignInLink: async () => {},
        uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder: dataDir, uvDownload: pinUvDownload() },
      });

      const api = async <T>(
        urlPath: string,
        init: { method?: string; body?: unknown } = {},
      ): Promise<{ status: number; body: T }> => {
        const headers: Record<string, string> = { ...srv.authHeaders };
        let bodyStr: string | undefined;
        if (init.body !== undefined) {
          headers["Content-Type"] = "application/json";
          bodyStr = JSON.stringify(init.body);
        }
        const res = await fetch(new URL(urlPath, srv.url), {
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
        throw new Error("Timed out waiting for run to become idle");
      };

      try {
        const created = await api<V2ProjectStateResponse>("/api/v2/projects", {
          method: "POST",
          body: {
            title: "R8 MF #3 Two-Primary Recovery Guard",
            question: "Does drug increase value in cohorts A and B?",
            sourcePaths: [csvA, csvB],
            startIntake: true,
          },
        });
        assert.equal(created.status, 201);
        const projectId = created.body.evaluated.project.id;
        const afterIntake = await waitIdle(projectId);
        const seededClaim = afterIntake.evaluated.project.claims.find((c) => c.id === "clm-r8-two");
        assert.ok(seededClaim, "Expected clm-r8-two after intake");
        assert.equal(seededClaim.text, "{{chk-a:x}} vs {{chk-b:y}}");
        assert.deepEqual(
          seededClaim.evidence
            .filter((e) => e.role === "primary")
            .map((e) => e.checkId)
            .sort(),
          ["chk-a", "chk-b"],
        );

        // 1. Negative control on Finding Detail Ask (`claimId: "clm-r8-two"`):
        //    proposing "12 vs {{chk-b:y}}" + remove-evidence on chk-a with NO replacement check MUST BE DROPPED!
        const askBad = await api<V2ProjectStateResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/ask`, {
          method: "POST",
          body: {
            prompt: "R8_MF3_BAD_EDIT: check cohort A.",
            claimId: "clm-r8-two",
            allowWebSearch: false,
          },
        });
        assert.equal(askBad.status, 202);
        const afterBad = await waitIdle(projectId);
        assert.equal(
          afterBad.evaluated.project.trackedChanges.filter((c) => c.status === "pending").length,
          0,
          "Unrelated reword to '12 vs {{chk-b:y}}' and remove-evidence on chk-a without a new replacement check must be dropped",
        );

        // 2. Positive control on Finding Detail Ask (`claimId: "clm-r8-two"`):
        //    real recovery proposing chk-a-new + reword "{{chk-a-new:x}} vs {{chk-b:y}}" + remove chk-a MUST succeed!
        const askGood = await api<V2ProjectStateResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/ask`, {
          method: "POST",
          body: {
            prompt: "R8_MF3_REAL_RECOVERY: rerun cohort A with design and replace chk-a.",
            claimId: "clm-r8-two",
            allowWebSearch: false,
          },
        });
        assert.equal(askGood.status, 202);
        const afterGood = await waitIdle(projectId);
        assert.equal(afterGood.lastError, undefined);
        const pendingGood = afterGood.evaluated.project.trackedChanges.filter((c) => c.status === "pending");
        const rewordChg = pendingGood.find((c) => c.kind === "reword-claim" && c.claimId === "clm-r8-two");
        const removeChg = pendingGood.find(
          (c) => c.kind === "remove-evidence" && c.claimId === "clm-r8-two" && c.targetCheckId === "chk-a",
        );
        assert.ok(rewordChg, "Expected pending recovery reword-claim migrating chk-a -> chk-a-new");
        assert.ok(removeChg, "Expected pending recovery remove-evidence for replaced chk-a");

        const accReword = await api<V2ProjectStateResponse>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/changes/${encodeURIComponent(rewordChg.id)}/accept`,
          { method: "POST" },
        );
        assert.equal(accReword.status, 200);
        const accRemove = await api<V2ProjectStateResponse>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/changes/${encodeURIComponent(removeChg.id)}/accept`,
          { method: "POST" },
        );
        assert.equal(accRemove.status, 200);
        const finalClaim = accRemove.body.evaluated.project.claims.find((c) => c.id === "clm-r8-two")!;
        assert.equal(finalClaim.text, "{{chk-a-new:x}} vs {{chk-b:y}}");
        assert.deepEqual(
          finalClaim.evidence
            .filter((e) => e.role === "primary")
            .map((e) => e.checkId)
            .sort(),
          ["chk-a-new", "chk-b"],
        );
      } finally {
        await srv.close();
        await rm(rootDir, { recursive: true, force: true });
      }
    },
  );

  test(
    "R9 MF #3 E2E: Finding Detail typed replacement honors prompt WITH and WITHOUT saved plannedTests, passes raw {{chk-...}} template + evidence IDs/roles to workers, and runPlannedTests:true runs saved plannedTests",
    { timeout: 60_000 },
    async () => {
      const rootDir = await mkdtemp(path.join(tmpdir(), "deep-dive-v14-r9-mf3-e2e-"));
      const boardsDir = path.join(rootDir, "projects");
      const dataDir = path.join(rootDir, "data");
      const rendererDir = path.join(rootDir, "renderer");
      await Promise.all([
        mkdir(boardsDir, { recursive: true }),
        mkdir(dataDir, { recursive: true }),
        mkdir(rendererDir, { recursive: true }),
      ]);
      await seedReadyV2PythonEnvForE2E(dataDir);
      await writeFile(path.join(rendererDir, "index.html"), "<!doctype html><html><body>ok</body></html>\n", "utf8");

      const csvA = path.join(rootDir, "cohort_a.csv");
      const csvB = path.join(rootDir, "cohort_b.csv");
      await writeFile(
        csvA,
        ["sample_id,condition,value", "A1,placebo,10.0", "A2,placebo,10.2", "A3,drug,22.0", "A4,drug,22.2", ""].join("\n"),
        "utf8",
      );
      await writeFile(
        csvB,
        ["sample_id,condition,value", "B1,placebo,10.0", "B2,placebo,10.5", "B3,drug,25.0", "B4,drug,25.5", ""].join("\n"),
        "utf8",
      );

      const makeMetricScript = (csvName: string, metricKey: string): string =>
        [
          "import argparse, csv, json, os",
          "parser = argparse.ArgumentParser()",
          "parser.add_argument('--params', required=True)",
          "parser.add_argument('--out', required=True)",
          "args = parser.parse_args()",
          "os.makedirs(args.out, exist_ok=True)",
          `with open('sources/${csvName}', newline='', encoding='utf-8') as f:`,
          "    rows = list(csv.DictReader(f))",
          "a = [float(r['value']) for r in rows if r['condition'] == 'drug']",
          "b = [float(r['value']) for r in rows if r['condition'] == 'placebo']",
          "diff = round((sum(a)/len(a)) - (sum(b)/len(b)), 2)",
          "with open(os.path.join(args.out, 'figure.svg'), 'w', encoding='utf-8') as f:",
          "    f.write('<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"80\" height=\"40\"><rect width=\"80\" height=\"40\" fill=\"#fff\"/></svg>')",
          "with open(os.path.join(args.out, 'result.json'), 'w', encoding='utf-8') as f:",
          `    json.dump({'verdict': 'supports', 'summary': '${metricKey} positive', 'metrics': {'${metricKey}': diff}, 'figurePath': 'figure.svg'}, f)`,
          "",
        ].join("\n");

      const observedPlannerInstructions: string[] = [];
      const observedWorkerInstructions: string[] = [];
      let replacementCounter = 0;

      const scriptedAgent: AgentProgram = {
        name: "Codex",
        defaultChoice: { model: "gpt-5.4" },
        async listModels() {
          return [{ name: "gpt-5.4", displayName: "gpt-5.4", efforts: [] }];
        },
        startRun(request: RunRequest) {
          const done = (async () => {
            const staging = request.extraWritableFolders?.[0];
            assert.ok(staging, "Expected staging dir");
            await mkdir(path.join(staging, "scripts"), { recursive: true });

            if (request.instruction.includes("You are the Research Orchestrator")) {
              observedPlannerInstructions.push(request.instruction);
              if (request.instruction.includes("R9_TYPED_REPLACE_WITH_PLANNED") || request.instruction.includes("R9_TYPED_REPLACE_NO_PLANNED")) {
                // Split into 2 parallel workstreams (so createWorkerTaskPrompt runs!) to verify worker prompts directly.
                await writeFile(
                  path.join(staging, "proposal.json"),
                  JSON.stringify({
                    workstreams: [
                      {
                        id: "ws-replace-a",
                        title: "Replace cohort A primary check",
                        goal: "Run replacement primary check for cohort A and migrate claim reference while preserving chk-b.",
                        kind: "data",
                        estimatedSpeed: "fast",
                        role: "primary",
                      },
                      {
                        id: "ws-verify-b",
                        title: "Audit cohort B control",
                        goal: "Run control check on cohort B.",
                        kind: "data",
                        estimatedSpeed: "fast",
                        role: "control",
                      },
                    ],
                  }),
                  "utf8",
                );
                return;
              }
              return;
            }

            if (request.instruction.includes("You are synthesizing the results of a completed parallel investigation wave")) {
              await writeFile(
                path.join(staging, "proposal.json"),
                JSON.stringify({ answerSummary: "Replacement wave completed cleanly.", hypotheses: [] }),
                "utf8",
              );
              return;
            }

            observedWorkerInstructions.push(request.instruction);

            if (request.instruction.includes("SAVED_PLANNED_CONTROL_GOAL")) {
              await writeFile(path.join(staging, "scripts", "chk_planned_ctrl.py"), makeMetricScript("cohort_b.csv", "y"), "utf8");
              await writeFile(
                path.join(staging, "proposal.json"),
                JSON.stringify({
                  checks: [
                    {
                      id: "chk-planned-ctrl",
                      kind: "data",
                      title: "Saved planned control check",
                      role: "control",
                      targetLinks: [{ claimId: "clm-r9-two", role: "control" }],
                      declaredInputs: ["cohort_b.csv"],
                      evidenceSourceKind: "measured",
                      scriptFile: "scripts/chk_planned_ctrl.py",
                      params: { planned: true },
                    },
                  ],
                  changes: [],
                }),
                "utf8",
              );
              return;
            }

            if (request.instruction.includes('assigned strictly to: "Replace cohort A primary check"')) {
              replacementCounter += 1;
              const newId = `chk-a-v${replacementCounter + 1}`;
              const oldId = replacementCounter === 1 ? "chk-a" : `chk-a-v${replacementCounter}`;
              await writeFile(path.join(staging, "scripts", `${newId}.py`), makeMetricScript("cohort_a.csv", "x"), "utf8");
              await writeFile(
                path.join(staging, "proposal.json"),
                JSON.stringify({
                  checks: [
                    {
                      id: newId,
                      kind: "data",
                      title: `Replacement primary A v${replacementCounter + 1}`,
                      role: "primary",
                      targetLinks: [{ claimId: "clm-r9-two", role: "primary" }],
                      declaredInputs: ["cohort_a.csv"],
                      evidenceSourceKind: "measured",
                      design: {
                        input_csv: "cohort_a.csv",
                        value_column: "value",
                        comparison: { kind: "two-group", condition_column: "condition", group_a: "drug", group_b: "placebo" },
                        unit_column: "sample_id",
                      },
                      scriptFile: `scripts/${newId}.py`,
                      params: { version: replacementCounter + 1 },
                    },
                  ],
                  changes: [
                    {
                      kind: "reword-claim",
                      claimId: "clm-r9-two",
                      proposedText: `{{${newId}:x}} vs {{chk-b:y}}`,
                      reason: `Migrate ${oldId} live ref to ${newId} while keeping chk-b.`,
                    },
                    {
                      kind: "remove-evidence",
                      claimId: "clm-r9-two",
                      targetCheckId: oldId,
                      reason: `Remove replaced ${oldId}.`,
                    },
                  ],
                }),
                "utf8",
              );
              return;
            }

            if (request.instruction.includes('assigned strictly to: "Audit cohort B control"')) {
              const ctrlId = `chk-b-ctrl-${replacementCounter + 1}`;
              await writeFile(path.join(staging, "scripts", `${ctrlId}.py`), makeMetricScript("cohort_b.csv", "y"), "utf8");
              await writeFile(
                path.join(staging, "proposal.json"),
                JSON.stringify({
                  checks: [
                    {
                      id: ctrlId,
                      kind: "data",
                      title: "Cohort B control audit",
                      role: "control",
                      targetLinks: [{ claimId: "clm-r9-two", role: "control" }],
                      declaredInputs: ["cohort_b.csv"],
                      evidenceSourceKind: "measured",
                      scriptFile: `scripts/${ctrlId}.py`,
                      params: {},
                    },
                  ],
                  changes: [],
                }),
                "utf8",
              );
              return;
            }

            // Initial intake seeding chk-a and chk-b with raw template "{{chk-a:x}} vs {{chk-b:y}}".
            await writeFile(path.join(staging, "scripts", "chk_a.py"), makeMetricScript("cohort_a.csv", "x"), "utf8");
            await writeFile(path.join(staging, "scripts", "chk_b.py"), makeMetricScript("cohort_b.csv", "y"), "utf8");
            await writeFile(
              path.join(staging, "proposal.json"),
              JSON.stringify({
                answerSummary: "Drug increases value in both cohorts.",
                checks: [
                  {
                    id: "chk-a",
                    kind: "data",
                    title: "Primary A",
                    role: "primary",
                    targetClaimIds: ["clm-r9-two"],
                    declaredInputs: ["cohort_a.csv"],
                    evidenceSourceKind: "measured",
                    design: {
                      input_csv: "cohort_a.csv",
                      value_column: "value",
                      comparison: { kind: "two-group", condition_column: "condition", group_a: "drug", group_b: "placebo" },
                      unit_column: "sample_id",
                    },
                    scriptFile: "scripts/chk_a.py",
                    params: {},
                  },
                  {
                    id: "chk-b",
                    kind: "data",
                    title: "Primary B",
                    role: "primary",
                    targetClaimIds: ["clm-r9-two"],
                    declaredInputs: ["cohort_b.csv"],
                    evidenceSourceKind: "measured",
                    design: {
                      input_csv: "cohort_b.csv",
                      value_column: "value",
                      comparison: { kind: "two-group", condition_column: "condition", group_a: "drug", group_b: "placebo" },
                      unit_column: "sample_id",
                    },
                    scriptFile: "scripts/chk_b.py",
                    params: {},
                  },
                ],
                changes: [
                  {
                    kind: "add-claim",
                    claimId: "clm-r9-two",
                    proposedText: "{{chk-a:x}} vs {{chk-b:y}}",
                    proposedRelevanceRole: "direct",
                    proposedRelevanceNote: "Directly compares cohorts A and B.",
                    reason: "Two-cohort primary evidence.",
                  },
                ],
              }),
              "utf8",
            );
          })();
          return { done, async stop() {} };
        },
      };

      const srv = await startServer({
        boardsFolder: boardsDir,
        settingsFile: path.join(dataDir, "settings.json"),
        rendererFolder: rendererDir,
        agentPrograms: [scriptedAgent],
        openSourcePage: async () => {},
        openExternalLink: async () => {},
        openSignInLink: async () => {},
        uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder: dataDir, uvDownload: pinUvDownload() },
      });

      const api = async <T>(
        urlPath: string,
        init: { method?: string; body?: unknown } = {},
      ): Promise<{ status: number; body: T }> => {
        const headers: Record<string, string> = { ...srv.authHeaders };
        let bodyStr: string | undefined;
        if (init.body !== undefined) {
          headers["Content-Type"] = "application/json";
          bodyStr = JSON.stringify(init.body);
        }
        const res = await fetch(new URL(urlPath, srv.url), {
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
        throw new Error("Timed out waiting for run to become idle");
      };

      try {
        const created = await api<V2ProjectStateResponse>("/api/v2/projects", {
          method: "POST",
          body: {
            title: "R9 MF #3 Typed Finding Detail & Worker Raw Template",
            question: "Does drug increase value in cohorts A and B?",
            sourcePaths: [csvA, csvB],
            startIntake: true,
          },
        });
        assert.equal(created.status, 201);
        const projectId = created.body.evaluated.project.id;
        await waitIdle(projectId);

        // Save a plannedTest onto clm-r9-two BEFORE sending a typed replacement request!
        const patchedPlan = await api<V2ProjectStateResponse>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/claims/clm-r9-two`,
          {
            method: "PATCH",
            body: {
              plannedTests: [
                { id: "pt-saved-ctrl", text: "SAVED_PLANNED_CONTROL_GOAL: unrelated saved test", role: "control" },
              ],
            },
          },
        );
        assert.equal(patchedPlan.status, 200);
        assert.equal(
          patchedPlan.body.evaluated.project.claims.find((c) => c.id === "clm-r9-two")?.plannedTests?.length,
          1,
        );

        // 1. Typed Finding Detail replacement request WITH saved plannedTests present:
        //    MUST run the typed replacement request (NOT hijack with SAVED_PLANNED_CONTROL_GOAL!),
        //    MUST pass raw "{{chk-a:x}} vs {{chk-b:y}}" and active evidence IDs/roles to workers!
        observedPlannerInstructions.length = 0;
        observedWorkerInstructions.length = 0;
        const askWithSaved = await api<V2ProjectStateResponse>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/ask`,
          {
            method: "POST",
            body: {
              prompt: "R9_TYPED_REPLACE_WITH_PLANNED: Replace analysis A with a new primary check on cohort_a.csv.",
              claimId: "clm-r9-two",
              allowWebSearch: false,
            },
          },
        );
        assert.equal(askWithSaved.status, 202);
        const afterWithSaved = await waitIdle(projectId);
        assert.equal(afterWithSaved.lastError, undefined);
        assert.equal(observedPlannerInstructions.length, 1, "Typed request with saved plannedTests must run planner, not hijack with saved plannedTests");
        assert.ok(
          observedWorkerInstructions.every((inst) => !inst.includes("SAVED_PLANNED_CONTROL_GOAL")),
          "Typed Finding Detail request must NOT be hijacked by saved plannedTests goals",
        );
        const replaceWorkerPrompt1 = observedWorkerInstructions.find((inst) =>
          inst.includes('assigned strictly to: "Replace cohort A primary check"'),
        );
        assert.ok(replaceWorkerPrompt1, "Expected worker prompt for typed replacement workstream");
        assert.ok(
          replaceWorkerPrompt1.includes("{{chk-b:y}}") && replaceWorkerPrompt1.includes("{{chk-a:x}}"),
          "Worker prompt must include raw targetClaim template text preserving {{chk-a:x}} and {{chk-b:y}}",
        );
        assert.ok(
          replaceWorkerPrompt1.includes('"checkId": "chk-a"') &&
            replaceWorkerPrompt1.includes('"checkId": "chk-b"') &&
            replaceWorkerPrompt1.includes('"role": "primary"'),
          "Worker prompt must include active targetClaim evidence check IDs and roles",
        );
        assert.equal(
          afterWithSaved.evaluated.project.checks["chk-planned-ctrl"],
          undefined,
          "Saved planned test must NOT have executed during typed replacement request",
        );
        assert.equal(
          afterWithSaved.evaluated.project.claims.find((c) => c.id === "clm-r9-two")?.plannedTests?.length,
          1,
          "Saved plannedTests must remain intact after custom typed Finding Detail request",
        );

        // Accept the replacement reword + remove-evidence on chk-a, preserving chk-b / {{chk-b:y}}!
        const pending1 = afterWithSaved.evaluated.project.trackedChanges.filter((c) => c.status === "pending");
        const reword1 = pending1.find((c) => c.kind === "reword-claim" && c.claimId === "clm-r9-two");
        const rem1 = pending1.find((c) => c.kind === "remove-evidence" && c.targetCheckId === "chk-a");
        assert.ok(reword1, "Expected pending reword-claim migrating chk-a -> chk-a-v2");
        assert.ok(rem1, "Expected pending remove-evidence for chk-a");
        assert.equal(
          (await api(`/api/v2/projects/${encodeURIComponent(projectId)}/changes/${encodeURIComponent(reword1.id)}/accept`, { method: "POST" })).status,
          200,
        );
        const afterAccept1 = await api<V2ProjectStateResponse>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/changes/${encodeURIComponent(rem1.id)}/accept`,
          { method: "POST" },
        );
        assert.equal(afterAccept1.status, 200);
        const claimAfter1 = afterAccept1.body.evaluated.project.claims.find((c) => c.id === "clm-r9-two")!;
        assert.equal(claimAfter1.text, "{{chk-a-v2:x}} vs {{chk-b:y}}");
        assert.deepEqual(
          claimAfter1.evidence.filter((e) => e.role === "primary").map((e) => e.checkId).sort(),
          ["chk-a-v2", "chk-b"],
        );

        // 2. Passing `runPlannedTests: true` DOES execute the saved plannedTests directly (skipping planner)!
        observedPlannerInstructions.length = 0;
        observedWorkerInstructions.length = 0;
        const runSaved = await api<V2ProjectStateResponse>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/ask`,
          {
            method: "POST",
            body: {
              prompt: "Execute my queued checklist now.",
              claimId: "clm-r9-two",
              runPlannedTests: true,
              allowWebSearch: false,
            },
          },
        );
        assert.equal(runSaved.status, 202);
        const afterSaved = await waitIdle(projectId);
        assert.equal(afterSaved.lastError, undefined);
        assert.equal(observedPlannerInstructions.length, 0, "runPlannedTests:true must skip planner and execute saved plannedTests directly");
        assert.ok(
          observedWorkerInstructions.some((inst) => inst.includes("SAVED_PLANNED_CONTROL_GOAL")),
          "runPlannedTests:true must dispatch worker with saved plannedTest goal",
        );
        assert.ok(afterSaved.evaluated.project.checks["chk-planned-ctrl"], "Saved planned test check must have landed");
        assert.equal(
          afterSaved.evaluated.project.claims.find((c) => c.id === "clm-r9-two")?.plannedTests,
          undefined,
          "Completed saved plannedTests must clear after runPlannedTests:true succeeds",
        );

        // 3. Typed Finding Detail replacement request WITHOUT saved plannedTests:
        //    also passes raw "{{chk-a-v2:x}} vs {{chk-b:y}}" + evidence IDs/roles and cleanly replaces chk-a-v2!
        observedPlannerInstructions.length = 0;
        observedWorkerInstructions.length = 0;
        const askWithoutSaved = await api<V2ProjectStateResponse>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/ask`,
          {
            method: "POST",
            body: {
              prompt: "R9_TYPED_REPLACE_NO_PLANNED: Replace chk-a-v2 with chk-a-v3.",
              claimId: "clm-r9-two",
              allowWebSearch: false,
            },
          },
        );
        assert.equal(askWithoutSaved.status, 202);
        const afterWithoutSaved = await waitIdle(projectId);
        assert.equal(afterWithoutSaved.lastError, undefined);
        const replaceWorkerPrompt2 = observedWorkerInstructions.find((inst) =>
          inst.includes('assigned strictly to: "Replace cohort A primary check"'),
        );
        assert.ok(replaceWorkerPrompt2);
        assert.ok(
          replaceWorkerPrompt2.includes("{{chk-a-v2:x}}") && replaceWorkerPrompt2.includes("{{chk-b:y}}"),
          "Worker prompt without saved plannedTests must also include raw template text",
        );
        assert.ok(
          replaceWorkerPrompt2.includes('"checkId": "chk-a-v2"') && replaceWorkerPrompt2.includes('"checkId": "chk-b"'),
          "Worker prompt without saved plannedTests must also include active evidence check IDs",
        );
        const pending2 = afterWithoutSaved.evaluated.project.trackedChanges.filter((c) => c.status === "pending");
        const reword2 = pending2.find((c) => c.kind === "reword-claim" && c.claimId === "clm-r9-two");
        const rem2 = pending2.find((c) => c.kind === "remove-evidence" && c.targetCheckId === "chk-a-v2");
        assert.ok(reword2 && rem2, "Expected pending replacement recovery changes without saved plannedTests");

        // 4. R10 SF (worker evidence): verify worker prompt excludes superseded checks from targetClaim.evidence,
        //    and reports claim-effective verdicts ("contradicts") plus `direction` and `predicts`!
        const projectDir = path.join(boardsDir, projectId);
        const curProj = await readProject(projectDir);
        const csvAHash = await sha256File(path.join(projectDir, "sources", "cohort_a.csv"));
        const ts = "2026-12-30T11:50:00.000Z";
        const makeAuxDataCheck = (id: string, overrides: Partial<Check>): Check => ({
          id,
          kind: "data",
          title: `Aux ${id}`,
          role: "context",
          verdict: "supports",
          summary: `Summary ${id}`,
          declaredInputs: ["cohort_a.csv"],
          evidenceSourceKind: "measured",
          scriptPath: `checks/${id}/script.py`,
          paramsPath: `checks/${id}/params.json`,
          outDir: `checks/${id}/out`,
          dataUnit: {
            unitIds: ["A1", "A2"],
            inputHashes: [csvAHash],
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
            inputHashes: { "cohort_a.csv": csvAHash },
            inputFileKinds: { "cohort_a.csv": "tabular" },
            resultHash: "c".repeat(64),
            ranAt: ts,
            durationMs: 10,
          },
          result: { verdict: "supports", summary: `Result ${id}`, metrics: { effect: -2.5 } },
          authoredBy: { actor: "agent" },
          createdAt: ts,
          ...overrides,
        });
        const chkSupOld = makeAuxDataCheck("chk-sup-old", {
          role: "context",
          verdict: "failed",
          lastRun: undefined,
          result: undefined,
        });
        const chkSupNew = makeAuxDataCheck("chk-sup-new", {
          role: "context",
          verdict: "supports",
          supersedesCheckId: "chk-sup-old",
          supersedesMeta: { claimId: "clm-r9-two", role: "context", kind: "data" },
        });
        const chkOpp = makeAuxDataCheck("chk-opp-dir", {
          role: "context",
          verdict: "supports",
        });
        const chkPredContra = makeAuxDataCheck("chk-pred-contra", {
          role: "context",
          verdict: "supports",
          result: {
            verdict: "supports",
            summary: "Observed negative effect interval.",
            metrics: { effect: -2.5 },
            intervals: { effect: { low: -4.0, high: -1.0 } },
          },
        });
        await writeProject(projectDir, {
          ...curProj,
          checks: {
            ...curProj.checks,
            [chkSupOld.id]: chkSupOld,
            [chkSupNew.id]: chkSupNew,
            [chkOpp.id]: chkOpp,
            [chkPredContra.id]: chkPredContra,
          },
          claims: curProj.claims.map((c) =>
            c.id === "clm-r9-two"
              ? {
                  ...c,
                  evidence: [
                    ...c.evidence,
                    { checkId: chkSupOld.id, role: "context" },
                    { checkId: chkSupNew.id, role: "context" },
                    { checkId: chkOpp.id, role: "context", direction: "opposite" },
                    {
                      checkId: chkPredContra.id,
                      role: "context",
                      predicts: { metric: "effect", low: 5.0, high: 10.0 },
                    },
                  ],
                }
              : c,
          ),
          updatedAt: ts,
        });

        observedPlannerInstructions.length = 0;
        observedWorkerInstructions.length = 0;
        const askActiveEv = await api<V2ProjectStateResponse>(
          `/api/v2/projects/${encodeURIComponent(projectId)}/ask`,
          {
            method: "POST",
            body: {
              prompt: "R9_TYPED_REPLACE_NO_PLANNED: Inspect active target evidence.",
              claimId: "clm-r9-two",
              allowWebSearch: false,
            },
          },
        );
        assert.equal(askActiveEv.status, 202);
        await waitIdle(projectId);
        const workerPromptEv = observedWorkerInstructions.find((inst) =>
          inst.includes('assigned strictly to: "Replace cohort A primary check"'),
        );
        assert.ok(workerPromptEv, "Expected worker prompt for active evidence inspection");
        const workerJsonMarker = "Worker input (JSON):\n";
        const markerIdx = workerPromptEv.indexOf(workerJsonMarker);
        assert.ok(markerIdx >= 0, "Expected JSON project context payload in worker prompt");
        const jsonStart = markerIdx + workerJsonMarker.length;
        const jsonEnd = workerPromptEv.indexOf("\n\n", jsonStart);
        assert.ok(jsonEnd > jsonStart, "Expected end of JSON context payload in worker prompt");
        const parsedWorkerCtx = JSON.parse(workerPromptEv.slice(jsonStart, jsonEnd)) as {
          targetClaim?: {
            evidence?: Array<{
              checkId: string;
              role: string;
              verdict?: string;
              direction?: string;
              predicts?: { metric: string; low?: number; high?: number };
            }>;
          };
        };
        const targetEv = parsedWorkerCtx.targetClaim?.evidence ?? [];
        assert.equal(
          targetEv.some((e) => e.checkId === "chk-sup-old"),
          false,
          "Superseded check chk-sup-old must be excluded from worker targetClaim.evidence",
        );
        assert.equal(
          targetEv.some((e) => e.checkId === "chk-sup-new"),
          true,
          "Active superseding check chk-sup-new must appear in worker targetClaim.evidence",
        );
        const oppEntry = targetEv.find((e) => e.checkId === "chk-opp-dir");
        assert.ok(oppEntry, "Expected opposite-direction check in worker targetClaim.evidence");
        assert.equal(oppEntry.verdict, "contradicts", "Opposite-direction link with raw supports must report effective verdict 'contradicts'");
        assert.equal(oppEntry.direction, "opposite", "Opposite-direction link must include direction: 'opposite'");
        const predEntry = targetEv.find((e) => e.checkId === "chk-pred-contra");
        assert.ok(predEntry, "Expected prediction-contradicting check in worker targetClaim.evidence");
        assert.equal(
          predEntry.verdict,
          "contradicts",
          "Prediction-contradicting link with raw supports must report effective verdict 'contradicts'",
        );
        assert.deepEqual(
          predEntry.predicts,
          { metric: "effect", low: 5.0, high: 10.0 },
          "Prediction link must include its predicts range in worker targetClaim.evidence",
        );
      } finally {
        await srv.close();
        await rm(rootDir, { recursive: true, force: true });
      }
    },
  );
});
