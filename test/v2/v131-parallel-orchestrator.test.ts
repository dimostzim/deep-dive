// Tests for Deep Dive Parallel Orchestrator & Multi-Worker Progressive Landing Engine.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AgentProgram, AgentRun, RunRequest } from "../../src/agent-programs/agent-program.ts";
import { findSystemCommand } from "../../src/server/platform.ts";
import { pinUvDownload } from "../../src/server/python-environment.ts";
import { startServer, type RunningServer } from "../../src/server/server.ts";
import type { V2ProjectStateResponse, V2UndoFullAutoResponse } from "../../src/v2/api-types.ts";
import { evaluateProject } from "../../src/v2/evaluator.ts";
import { classifyDataRelation } from "../../src/v2/independence.ts";
import {
  createDirectionPrompt,
  createIntakePrompt,
  createWorkerTaskPrompt,
  scrubFocusNotesForWebSearch,
  scrubQuestionForWebSearch,
  scrubTextForWebSearch,
  type PdfPreviewSummary,
} from "../../src/v2/agent-prompts.ts";
import {
  buildSandboxedInstallerCommand,
  V2_CHECK_RUNS_TEMP_SUBDIR,
} from "../../src/v2/python-env.ts";
import {
  extractProjectPdfPreviews,
  includesWithNumericBoundaries,
  ingestAgentProposal,
  inspectSourcesQuick,
  isLikelyDirectFetchableUrl,
  SharedCheckBudget,
  V2AgentRunner,
} from "../../src/v2/agent-runner.ts";
import { applyFullAutoPolicies } from "../../src/v2/autopilot.ts";
import { applyDirectRunPolicy, proposeChange } from "../../src/v2/tracked-changes.ts";
import {
  countCsvDataRowsStreaming,
  profileCsvFileStreaming,
  validateCheckDesignAgainstCsv,
} from "../../src/v2/csv-profile.ts";
import { renderDraftHtml, renderDraftMarkdown } from "../../src/v2/draft-renderer.ts";
import { readSearchState, recordSearchAttempt, setAllowWebSearch } from "../../src/v2/search-log.ts";
import {
  computeQuestionAnswerBasis,
  createProjectFolder,
  extractMultiFileTabularDataUnit,
  readOnDiskCheckHashes,
  readProject,
  withProjectLock,
  writeProject,
} from "../../src/v2/store.ts";
import type { Check, DraftProject } from "../../src/v2/types.ts";
import {
  isRateLimitError,
  MAX_CONCURRENT_WORKERS,
  MAX_PARALLEL_WORKSTREAMS,
  parseOrchestratorPlan,
  runWithConcurrency,
} from "../../src/v2/orchestrator.ts";
import { resolveRequirementsLockPath } from "../../src/v2/python-env.ts";

const STAND_IN_UV_FOLDER = fileURLToPath(new URL("../stand-in-uv", import.meta.url));

const ASSAY_CSV = [
  "sample_id,site,condition,value,batch",
  "S1,SiteA,vehicle,10.0,B1",
  "S2,SiteA,vehicle,10.2,B1",
  "S3,SiteA,treated,18.0,B1",
  "S4,SiteA,treated,18.4,B1",
  "S5,SiteB,vehicle,9.8,B2",
  "S6,SiteB,vehicle,10.1,B2",
  "S7,SiteB,treated,17.9,B2",
  "S8,SiteB,treated,18.2,B2",
  "",
].join("\n");

const FAST_CHECK_SCRIPT = `import argparse, csv, json
from pathlib import Path

def main():
    p = argparse.ArgumentParser()
    p.add_argument("--params", required=True)
    p.add_argument("--out", required=True)
    args = p.parse_args()
    params = json.loads(Path(args.params).read_text(encoding="utf-8"))
    csv_path = Path("sources") / params.get("input_csv", "assay.csv")
    vals = {"vehicle": [], "treated": []}
    with csv_path.open("r", encoding="utf-8", newline="") as handle:
        for row in csv.DictReader(handle):
            vals[row["condition"]].append(float(row["value"]))
    diff = (sum(vals["treated"]) / len(vals["treated"])) - (sum(vals["vehicle"]) / len(vals["vehicle"]))
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "figure.svg").write_text(
        '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="60"><rect width="160" height="60" fill="#fff"/></svg>\\n',
        encoding="utf-8",
    )
    payload = {
        "verdict": "supports",
        "summary": f"Treated exceeds vehicle by {diff:.2f} units.",
        "metrics": {"mean_diff": round(diff, 4), "n_total": len(vals["vehicle"]) + len(vals["treated"])},
        "intervals": {"mean_diff": {"low": round(diff - 0.4, 4), "high": round(diff + 0.4, 4)}},
        "figurePath": "figure.svg",
    }
    (out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")

if __name__ == "__main__":
    main()
`;

function extractStagingRelDir(instruction: string): string {
  const match = /work\/v2-runs\/[a-zA-Z0-9_-]+/.exec(instruction);
  assert.ok(match, `Missing staging dir in instruction:\n${instruction.slice(0, 600)}`);
  return match[0];
}

function makeScriptedAgentProgram(
  name: string,
  handler: (
    request: RunRequest,
    stagingDir: string,
    callIndex: number,
    signal: AbortSignal,
    onProgress: (message: string) => void,
  ) => Promise<void>,
): { program: AgentProgram; calls: RunRequest[] } {
  const calls: RunRequest[] = [];
  const program: AgentProgram = {
    name,
    defaultChoice: { model: "fake-fast" },
    async listModels() {
      return [{ name: "fake-fast", displayName: "Fake Fast", efforts: [] }];
    },
    startRun(request: RunRequest, onProgress: (message: string) => void): AgentRun {
      const idx = calls.length;
      calls.push(request);
      const controller = new AbortController();
      const stagingRelDir = extractStagingRelDir(request.instruction);
      const stagingDir = path.join(request.boardFolder, stagingRelDir);
      const done = (async () => {
        onProgress("Running fake agent");
        await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
        await handler(request, stagingDir, idx, controller.signal, onProgress);
      })();
      return {
        done,
        async stop() {
          controller.abort();
          await done.catch(() => {});
        },
      };
    },
  };
  return { program, calls };
}

async function seedReadyV2PythonEnvForTest(dataFolder: string): Promise<void> {
  const lockPath = await resolveRequirementsLockPath();
  assert.ok(lockPath, "Expected requirements.lock.txt to resolve");
  const lockContent = await readFile(lockPath, "utf8");
  const envLockHash = createHash("sha256").update(lockContent, "utf8").digest("hex").slice(0, 16);
  const realPython = findSystemCommand("python3", []);
  assert.ok(realPython, "Expected python3 on PATH for v2 tests");
  const pythonsDir = path.join(dataFolder, "python");
  const baseBinDir = path.join(pythonsDir, "cpython-3.12.99", "bin");
  const envDir = path.join(pythonsDir, `v2-env-${envLockHash}`);
  const envBinDir = path.join(envDir, "bin");
  const mplCacheDir = path.join(envDir, "mpl-cache");
  await mkdir(baseBinDir, { recursive: true });
  await mkdir(envBinDir, { recursive: true });
  await mkdir(mplCacheDir, { recursive: true });
  const basePythonStub = path.join(baseBinDir, "python3.12");
  await writeFile(basePythonStub, `#!/bin/sh\nexec "${realPython}" "$@"\n`, "utf8");
  await chmod(basePythonStub, 0o755);
  await symlink(realPython, path.join(envBinDir, "python"));
  await writeFile(
    path.join(envDir, ".ready"),
    `${JSON.stringify({ envLockHash, seededForTest: true }, null, 2)}\n`,
    "utf8",
  );
}

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val !== undefined) return val;
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw lastError instanceof Error ? lastError : new Error(`Timed out after ${timeoutMs}ms`);
}

async function startTestServer(program: AgentProgram): Promise<{
  server: RunningServer;
  token: string;
  baseUrl: string;
  tmpDir: string;
  cleanup: () => Promise<void>;
}> {
  const tmpDir = await mkdtemp(path.join(tmpdir(), "dd-par-orch-"));
  const boardsFolder = path.join(tmpDir, "boards");
  const dataFolder = path.join(tmpDir, "data");
  await mkdir(boardsFolder, { recursive: true });
  await mkdir(dataFolder, { recursive: true });
  await seedReadyV2PythonEnvForTest(dataFolder);
  const server = await startServer({
    boardsFolder,
    settingsFile: path.join(dataFolder, "settings.json"),
    rendererFolder: path.resolve("dist/renderer"),
    agentPrograms: [program],
    openSourcePage: async () => {},
    openExternalLink: async () => {},
    openSignInLink: async () => {},
    embedTokenInHtml: false,
    uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
  });
  const token = new URL(server.launchUrl).searchParams.get("token") ?? "";
  const baseUrl = server.url.replace(/\/$/, "");
  return {
    server,
    token,
    baseUrl,
    tmpDir,
    cleanup: async () => {
      await server.close();
      await rm(tmpDir, { recursive: true, force: true });
    },
  };
}

test("parseOrchestratorPlan validates workstreams, sorts fast first, coerces papers-only, and handles direct-proposal/fallback", () => {
  assert.equal(MAX_CONCURRENT_WORKERS, 8);
  assert.equal(MAX_PARALLEL_WORKSTREAMS, 10);

  const parsed = parseOrchestratorPlan(
    {
      workstreams: [
        { id: "deep-model", title: "Model comparison", goal: "Compare baseline models.", kind: "data", estimatedSpeed: "medium", role: "primary" },
        { id: "fast-audit", title: "Split audit", goal: "Check sample counts and balance.", kind: "data", estimatedSpeed: "fast", role: "control" },
        { id: "dup-title", title: "Split audit", goal: "Duplicate should be dropped.", kind: "data", estimatedSpeed: "fast" },
        { id: "bad-placeholder", title: "Bad {{ref}}", goal: "Should drop.", kind: "data", estimatedSpeed: "fast" },
        { id: "papers", title: "Paper baselines", goal: "Extract published benchmarks.", kind: "papers", estimatedSpeed: "fast" },
        { id: "extra-1", title: "Site sensitivity", goal: "Leave-one-site-out check.", kind: "data", estimatedSpeed: "medium", role: "break-it" },
        { id: "extra-2", title: "Fifth stream", goal: "Allowed beyond old 4 cap.", kind: "data", estimatedSpeed: "medium" },
        { id: "extra-3", title: "Sixth stream", goal: "Batch interaction check.", kind: "data", estimatedSpeed: "medium" },
        { id: "extra-4", title: "Seventh stream", goal: "Subgroup calibration check.", kind: "data", estimatedSpeed: "medium" },
        { id: "extra-5", title: "Eighth stream", goal: "Rank correlation check.", kind: "data", estimatedSpeed: "medium" },
        { id: "extra-6", title: "Ninth stream", goal: "Outlier trimming check.", kind: "data", estimatedSpeed: "medium" },
        { id: "extra-7", title: "Tenth stream", goal: "Permutation control.", kind: "data", estimatedSpeed: "medium" },
        { id: "extra-8", title: "Eleventh stream", goal: "Exceeds sanity ceiling 10.", kind: "data", estimatedSpeed: "medium" },
      ],
    },
    { hasTabularSources: true },
  );
  assert.equal(parsed.kind, "plan");
  assert.equal(parsed.workstreams.length, MAX_PARALLEL_WORKSTREAMS);
  assert.equal(parsed.workstreams[0]!.estimatedSpeed, "fast");
  assert.equal(parsed.workstreams[1]!.estimatedSpeed, "fast");
  assert.deepEqual(
    parsed.workstreams.map((w) => w.id),
    [
      "fast-audit",
      "papers",
      "deep-model",
      "extra-1",
      "extra-2",
      "extra-3",
      "extra-4",
      "extra-5",
      "extra-6",
      "extra-7",
    ],
  );
  assert.equal(parsed.workstreams[0]!.role, "control");
  assert.equal(parsed.workstreams[2]!.role, "primary");
  assert.equal(parsed.workstreams[3]!.role, "break-it");

  // Papers-only projects coerce every workstream kind to "papers".
  const papersOnly = parseOrchestratorPlan(
    {
      workstreams: [
        { id: "a", title: "Method comparison", goal: "Compare reported methods.", kind: "data", estimatedSpeed: "fast" },
        { id: "b", title: "Caveats", goal: "Check study limitations.", kind: "mixed", estimatedSpeed: "medium" },
      ],
    },
    { hasTabularSources: false },
  );
  assert.equal(papersOnly.kind, "plan");
  assert.ok(papersOnly.workstreams.every((w) => w.kind === "papers"));

  // Direct proposal without workstreams stays backward compatible.
  const direct = parseOrchestratorPlan(
    { checks: [{ id: "chk-1" }], changes: [{ kind: "add-claim" }] },
    { hasTabularSources: true },
  );
  assert.equal(direct.kind, "direct-proposal");

  // Single workstream without checks/changes falls back cleanly.
  const fallback = parseOrchestratorPlan(
    { workstreams: [{ id: "only-one", title: "Solo", goal: "Single task.", kind: "data", estimatedSpeed: "fast" }] },
    { hasTabularSources: true },
  );
  assert.equal(fallback.kind, "fallback");
});

test("runWithConcurrency adaptively halves concurrency on rate-limit errors down to floor 2", async () => {
  assert.equal(isRateLimitError(new Error("HTTP 429 Too Many Requests")), true);
  assert.equal(isRateLimitError(new Error("Quota burst exceeded")), true);
  assert.equal(isRateLimitError(new Error("Ordinary syntax failure")), false);

  let active = 0;
  let peakAfterThrottle = 0;
  let throttleTriggered = false;

  const items = Array.from({ length: 12 }, (_, idx) => idx);
  const results = await runWithConcurrency(
    items,
    6,
    async (item) => {
      active += 1;
      if (throttleTriggered && item >= 6) {
        peakAfterThrottle = Math.max(peakAfterThrottle, active);
      }
      if (item === 0) {
        await new Promise((r) => setTimeout(r, 15));
        throttleTriggered = true;
        active -= 1;
        return { item, rateLimited: true };
      }
      await new Promise((r) => setTimeout(r, 35));
      active -= 1;
      return { item, rateLimited: false };
    },
    {
      minConcurrency: 2,
      isRateLimitResult: (res) => res.rateLimited,
    },
  );

  assert.equal(results.length, 12);
  assert.ok(
    peakAfterThrottle <= 3,
    `Expected concurrency after 429 throttle from 6 to drop to <= 3, observed ${peakAfterThrottle}`,
  );
});

test("runWithConcurrency enforces concurrency ceiling and skips queued items on abort", async () => {
  let active = 0;
  let peakActive = 0;
  const controller = new AbortController();
  const started: number[] = [];
  const skipped: number[] = [];

  const results = await runWithConcurrency(
    [1, 2, 3, 4, 5],
    2,
    async (item) => {
      started.push(item);
      active += 1;
      peakActive = Math.max(peakActive, active);
      await new Promise((r) => setTimeout(r, 40));
      if (item === 2) {
        controller.abort();
      }
      active -= 1;
      return item * 10;
    },
    {
      signal: controller.signal,
      onSkipped: (item) => {
        skipped.push(item);
        return -item;
      },
    },
  );

  assert.equal(peakActive, 2);
  assert.equal(results.length, 5);
  assert.ok(skipped.length >= 1, `Expected queued items skipped on abort, started=${started}`);
});

test("HTTP end-to-end: parallel workers land findings progressively, synthesize answer, and revert cleanly in one Undo", async () => {
  let releaseWorker2!: () => void;
  const worker2Gate = new Promise<void>((resolve) => {
    releaseWorker2 = resolve;
  });
  let markWorker2Entered!: () => void;
  const worker2Entered = new Promise<void>((resolve) => {
    markWorker2Entered = resolve;
  });
  let activeWorkers = 0;
  let peakParallelWorkers = 0;

  const { program } = makeScriptedAgentProgram("FakeParallel", async (request, stagingDir, _idx, signal, onProgress) => {
    await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
    const inst = request.instruction;

    // Stage 1: Orchestrator plan
    if (inst.includes("You are the Research Orchestrator")) {
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify(
          {
            workstreams: [
              {
                id: "fast-audit",
                title: "Fast treatment check",
                goal: "Check overall treatment effect quickly.",
                kind: "data",
                estimatedSpeed: "fast",
              },
              {
                id: "site-check",
                title: "Site consistency check",
                goal: "Verify effect holds across sites.",
                kind: "data",
                estimatedSpeed: "medium",
              },
            ],
          },
          null,
          2,
        ),
        "utf-8",
      );
      return;
    }

    // Stage 3: Wave synthesis (produces answerSummary + automatic testable hypotheses)
    if (inst.includes("You are synthesizing the results of a completed parallel investigation wave")) {
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify(
          {
            answerSummary:
              "Treated samples consistently show higher values than vehicle across both overall and site-level checks.",
            hypotheses: [
              {
                text: "Batch-specific preparation differences amplify the observed treatment effect in SiteA relative to SiteB.",
                explainsClaimId: "claim-fast-1",
              },
              {
                text: "The treatment effect plateaus over longer exposure times not captured in the baseline assay.",
                needsData: "Time-course measurements at 24h and 48h",
              },
            ],
          },
          null,
          2,
        ),
        "utf-8",
      );
      return;
    }

    // Stage 2: Parallel workers
    activeWorkers += 1;
    peakParallelWorkers = Math.max(peakParallelWorkers, activeWorkers);
    try {
      if (stagingDir.includes("worker-fast-audit-")) {
        onProgress("Auditing treatment effect…");
        await Promise.race([
          worker2Entered,
          new Promise((r) => setTimeout(r, 3000)),
        ]);
        await writeFile(path.join(stagingDir, "scripts", "audit.py"), FAST_CHECK_SCRIPT, "utf-8");
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify(
            {
              checks: [
                {
                  id: "chk-fast-audit-main",
                  title: "Overall treatment effect",
                  kind: "data",
                  role: "primary",
                  direction: "same",
                  declaredInputs: ["assay.csv"],
                  scriptFile: "scripts/audit.py",
                  params: { input_csv: "assay.csv" },
                  targetClaimIds: ["claim-fast-1"],
                },
              ],
              changes: [
                {
                  kind: "add-claim",
                  claimId: "claim-fast-1",
                  proposedText: "Treated samples increase mean value by {{chk-fast-audit-main:mean_diff}} units overall.",
                  proposedRelevanceRole: "direct",
                  proposedRelevanceNote: "Directly measures the treatment effect.",
                  reason: "Primary overall check.",
                },
              ],
            },
            null,
            2,
          ),
          "utf-8",
        );
        return;
      }

      if (stagingDir.includes("worker-site-check-")) {
        markWorker2Entered();
        onProgress("Waiting on site check…");
        await Promise.race([
          worker2Gate,
          new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })),
        ]);
        if (signal.aborted) return;
        await writeFile(path.join(stagingDir, "scripts", "site.py"), FAST_CHECK_SCRIPT, "utf-8");
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify(
            {
              checks: [
                {
                  id: "chk-site-check-main",
                  title: "Site consistency check",
                  kind: "data",
                  role: "primary",
                  direction: "same",
                  declaredInputs: ["assay.csv"],
                  scriptFile: "scripts/site.py",
                  params: { input_csv: "assay.csv" },
                  targetClaimIds: ["claim-site-1"],
                },
              ],
              changes: [
                {
                  kind: "add-claim",
                  claimId: "claim-site-1",
                  proposedText: "Across SiteA and SiteB, treated samples exceed vehicle by {{chk-site-check-main:mean_diff}} units.",
                  proposedRelevanceRole: "direct",
                  proposedRelevanceNote: "Confirms consistency across sites.",
                  reason: "Site-level check.",
                },
              ],
            },
            null,
            2,
          ),
          "utf-8",
        );
      }
    } finally {
      activeWorkers -= 1;
    }
  });

  const env = await startTestServer(program);
  try {
    const csvFile = path.join(env.tmpDir, "assay.csv");
    await writeFile(csvFile, ASSAY_CSV, "utf-8");
    const headers = { "Content-Type": "application/json", "X-Deep-Dive-Token": env.token };

    const createRes = await fetch(`${env.baseUrl}/api/v2/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "Parallel Assay Study",
        question: "Does treatment raise assay values consistently across sites?",
        sourcePaths: [csvFile],
        startIntake: true,
        skipDirectionGrill: true,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as V2ProjectStateResponse;
    const projectId = created.evaluated.project.id;

    // 1. Progressive landing: Worker 1's finding MUST land on disk & HTTP BEFORE Worker 2 is released!
    const midState = await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      const hasClaim1 = st.evaluated.claims.some((c) => c.claim.id === "claim-fast-1");
      const wave = st.activeRuns.find((r) => r.workers && r.workers.length === 2);
      const w1 = wave?.workers?.find((w) => w.id === "fast-audit");
      const w2 = wave?.workers?.find((w) => w.id === "site-check");
      if (hasClaim1 && w1?.status === "done" && w2?.status === "running") {
        return st;
      }
      return undefined;
    });

    assert.ok(peakParallelWorkers >= 2, `Expected >=2 concurrent workers, got ${peakParallelWorkers}`);
    assert.equal(midState.evaluated.claims.filter((c) => c.claim.retiredAt === undefined).length, 1);

    // 2. Release Worker 2 and wait for entire wave + Stage 3 synthesis to complete.
    releaseWorker2();
    const finalState = await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      if (st.activeRuns.length === 0 && st.evaluated.claims.length >= 2) {
        return st;
      }
      return undefined;
    });

    const liveIds = finalState.evaluated.claims.map((c) => c.claim.id);
    assert.ok(liveIds.includes("claim-fast-1"));
    assert.ok(liveIds.includes("claim-site-1"));
    const synthesizedHyps = finalState.evaluated.claims.filter(
      (c) => c.claim.relevanceRole === "alternative" || c.claim.explainsClaimId !== undefined,
    );
    assert.equal(synthesizedHyps.length, 2, `Expected 2 Stage 3 synthesized hypotheses, got ${synthesizedHyps.length}`);
    assert.ok(synthesizedHyps.some((c) => c.claim.explainsClaimId === "claim-fast-1"));
    assert.ok(synthesizedHyps.some((c) => c.claim.needsData?.includes("24h and 48h")));
    assert.ok(
      finalState.answerSummary?.includes("Treated samples consistently show higher values"),
      `Expected Stage 3 synthesized answerSummary, got: ${finalState.answerSummary}`,
    );
    assert.equal(finalState.undoAvailable, true, "Single outer Undo snapshot must be available after parallel wave");

    // 3. One-click Undo reverts EVERY finding & check from ALL parallel workers cleanly.
    const undoRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/undo-full-auto`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(undoRes.status, 200);
    const undoBody = (await undoRes.json()) as V2UndoFullAutoResponse;
    assert.equal(undoBody.state.evaluated.claims.length, 0);
    assert.equal(Object.keys(undoBody.state.evaluated.project.checks).length, 0);
  } finally {
    releaseWorker2();
    await env.cleanup();
  }
});

test("HTTP end-to-end: Stop aborts running parallel workers cleanly while preserving already-landed findings", async () => {
  let worker2Aborted = false;

  const { program } = makeScriptedAgentProgram("FakeParallelStop", async (request, stagingDir, _idx, signal) => {
    await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
    const inst = request.instruction;

    if (inst.includes("You are the Research Orchestrator")) {
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify(
          {
            workstreams: [
              { id: "quick", title: "Quick audit", goal: "Run fast check.", kind: "data", estimatedSpeed: "fast" },
              { id: "slow", title: "Slow branch", goal: "Long running check.", kind: "data", estimatedSpeed: "medium" },
            ],
          },
          null,
          2,
        ),
        "utf-8",
      );
      return;
    }

    if (stagingDir.includes("worker-quick-")) {
      await writeFile(path.join(stagingDir, "scripts", "quick.py"), FAST_CHECK_SCRIPT, "utf-8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify(
          {
            checks: [
              {
                id: "chk-quick-1",
                title: "Quick audit check",
                kind: "data",
                role: "primary",
                direction: "same",
                declaredInputs: ["assay.csv"],
                scriptFile: "scripts/quick.py",
                params: { input_csv: "assay.csv" },
                targetClaimIds: ["claim-quick-1"],
              },
            ],
            changes: [
              {
                kind: "add-claim",
                claimId: "claim-quick-1",
                proposedText: "Quick check shows +{{chk-quick-1:mean_diff}} increase.",
                proposedRelevanceRole: "direct",
                proposedRelevanceNote: "Fast check.",
                reason: "Quick verification.",
              },
            ],
          },
          null,
          2,
        ),
        "utf-8",
      );
      return;
    }

    if (stagingDir.includes("worker-slow-")) {
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          worker2Aborted = true;
          resolve();
          return;
        }
        signal.addEventListener(
          "abort",
          () => {
            worker2Aborted = true;
            resolve();
          },
          { once: true },
        );
      });
    }
  });

  const env = await startTestServer(program);
  try {
    const csvFile = path.join(env.tmpDir, "assay.csv");
    await writeFile(csvFile, ASSAY_CSV, "utf-8");
    const headers = { "Content-Type": "application/json", "X-Deep-Dive-Token": env.token };

    const createRes = await fetch(`${env.baseUrl}/api/v2/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "Parallel Stop Study",
        question: "Does treatment raise values?",
        sourcePaths: [csvFile],
        startIntake: true,
        skipDirectionGrill: true,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as V2ProjectStateResponse;
    const projectId = created.evaluated.project.id;

    // Wait until Worker 1 has landed and Worker 2 is still running.
    await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      const hasClaim = st.evaluated.claims.some((c) => c.claim.id === "claim-quick-1");
      const slowRunning = st.activeRuns.some((r) => r.workers?.some((w) => w.id === "slow" && w.status === "running"));
      return hasClaim && slowRunning ? st : undefined;
    });

    // Click Stop while Worker 2 is running.
    const stopRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/runs/stop`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(stopRes.status, 200);

    const settled = await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      return st.activeRuns.length === 0 ? st : undefined;
    });

    assert.equal(worker2Aborted, true, "Stop must abort running worker immediately");
    assert.equal(settled.evaluated.claims.length, 1, "Already-landed finding must remain intact after Stop");
    assert.equal(settled.evaluated.claims[0]!.claim.id, "claim-quick-1");
    assert.equal(settled.undoAvailable, true, "Undo must still be available to revert partial landed findings");
  } finally {
    await env.cleanup();
  }
});

test("v1.4.0 regressions: measured context data checks evaluate as observed (not untested), recommendOnly persists Online recommendations without downloading, and POST /test-all runs Next tests in parallel", async () => {
  // 1. Evaluator unit check: measured context-only data check -> observed (K=1), never inflating K when primary exists.
  const now = "2026-12-20T00:00:00Z";
  const mkCheck = (
    id: string,
    role: Check["role"],
    verdict: Exclude<Check["verdict"], "stale">,
    unitIds: string[],
  ): Check => ({
    id,
    kind: "data",
    title: id,
    role,
    verdict,
    summary: "Measured.",
    declaredInputs: ["assay.csv"],
    dataUnit: { unitIds, inputHashes: [id], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
    lastRun: {
      ranAt: now,
      command: "python3",
      args: [],
      exitCode: 0,
      durationMs: 12,
      pythonVersion: "3.12",
      scriptHash: "s",
      paramsHash: "p",
      inputHashes: { "assay.csv": id },
      resultHash: "r",
    },
    result: { verdict, summary: "Measured.", metrics: {} },
    authoredBy: { actor: "agent" },
    createdAt: now,
  });
  const proj: DraftProject = {
    schemaVersion: 1,
    id: "p-ctx",
    title: "Context audit",
    question: "Q",
    scopeNotes: "",
    requireBreakItForReplication: false,
    checks: {
      "chk-ctx-only": mkCheck("chk-ctx-only", "context", "supports", ["S1"]),
      "chk-primary": mkCheck("chk-primary", "primary", "supports", ["S2"]),
      "chk-ctx-extra": mkCheck("chk-ctx-extra", "context", "supports", ["S3"]),
      "chk-inc": mkCheck("chk-inc", "primary", "inconclusive", ["S4"]),
    },
    claims: [
      {
        id: "clm-audit",
        text: "Normalization increased matching from 53.8% to 90.9%.",
        evidence: [{ checkId: "chk-primary", role: "primary" }],
        authoredBy: { actor: "agent" },
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "clm-ctx-only",
        text: "Auxiliary context-only data check does not establish primary support.",
        evidence: [{ checkId: "chk-ctx-only", role: "context" }],
        authoredBy: { actor: "agent" },
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "clm-no-inflate",
        text: "Primary effect with extra context.",
        evidence: [
          { checkId: "chk-primary", role: "primary" },
          { checkId: "chk-ctx-extra", role: "context" },
        ],
        authoredBy: { actor: "agent" },
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "clm-inc",
        text: "Inconclusive check.",
        evidence: [{ checkId: "chk-inc", role: "primary" }],
        authoredBy: { actor: "agent" },
        createdAt: now,
        updatedAt: now,
      },
    ],
    trackedChanges: [],
    createdAt: now,
    updatedAt: now,
  };
  const ev = evaluateProject(proj);
  assert.equal(ev.claims.find((c) => c.claim.id === "clm-audit")?.primaryStatus, "observed");
  assert.equal(ev.claims.find((c) => c.claim.id === "clm-ctx-only")?.primaryStatus, "untested");
  assert.equal(ev.claims.find((c) => c.claim.id === "clm-no-inflate")?.predicates.K, 1);
  assert.equal(ev.claims.find((c) => c.claim.id === "clm-inc")?.hasInconclusiveData, true);

  // 2. End-to-end HTTP: recommendOnly discovery -> Online recommendations -> Dismiss, and POST /test-all parallel execution.
  let testedCount = 0;
  const { program } = makeScriptedAgentProgram("FakeV140", async (request, stagingDir) => {
    await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
    if (request.webAccess === true) {
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify(
          {
            fetch: [
              {
                id: "cand-1",
                kind: "paper",
                url: "https://example.org/mirbind-companion.pdf",
                title: "Companion miRNA conservation study",
                reason: "Tests mature miRNA conservation across AGO2 datasets.",
                doi: "10.1000/mirbind.2026",
              },
            ],
          },
          null,
          2,
        ),
        "utf-8",
      );
      return;
    }
    testedCount += 1;
    const chkId = `chk-test-${testedCount}`;
    await writeFile(path.join(stagingDir, "scripts", `${chkId}.py`), FAST_CHECK_SCRIPT, "utf-8");
    const targetMatch = /"targetClaim":\s*\{\s*"id":\s*"([^"]+)"/.exec(request.instruction);
    const targetId = targetMatch?.[1];
    await writeFile(
      path.join(stagingDir, "proposal.json"),
      JSON.stringify(
        {
          checks: [
            {
              id: chkId,
              title: `Parallel test ${testedCount}`,
              kind: "data",
              role: "primary",
              direction: "same",
              declaredInputs: ["assay.csv"],
              scriptFile: `scripts/${chkId}.py`,
              params: { input_csv: "assay.csv" },
              ...(targetId !== undefined ? { targetClaimIds: [targetId] } : {}),
            },
          ],
          changes: [],
        },
        null,
        2,
      ),
      "utf-8",
    );
  });

  const env = await startTestServer(program);
  try {
    const csvFile = path.join(env.tmpDir, "assay.csv");
    await writeFile(csvFile, ASSAY_CSV, "utf-8");
    const headers = { "Content-Type": "application/json", "X-Deep-Dive-Token": env.token };

    const createRes = await fetch(`${env.baseUrl}/api/v2/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "v140 Recommendations & Test All",
        question: "Does treatment raise assay values?",
        sourcePaths: [csvFile],
        startIntake: false,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as V2ProjectStateResponse;
    const projectId = created.evaluated.project.id;

    // Enable project web search before running recommend-only search (Web off returns 403).
    const enableWebRecRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/search-settings`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ allowWebSearch: true }),
    });
    assert.equal(enableWebRecRes.status, 200);

    // Recommend-only search persists recommendation without downloading any file into sources/fetched/.
    const recSearchRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/search`, {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "any", recommendOnly: true }),
    });
    assert.equal(recSearchRes.status, 202);
    const afterRec = await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      return st.activeRuns.length === 0 && (st.recommendedSources?.length ?? 0) === 1 ? st : undefined;
    });
    assert.equal(afterRec.recommendedSources?.[0]?.title, "Companion miRNA conservation study");
    assert.equal(afterRec.sources.filter((s) => s.origin === "fetched").length, 0);

    // Dismiss recommendation removes it cleanly.
    const recId = afterRec.recommendedSources![0]!.id;
    const dismissRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/recommendations/${recId}`, {
      method: "DELETE",
      headers,
    });
    assert.equal(dismissRes.status, 200);
    const afterDismiss = (await dismissRes.json()) as V2ProjectStateResponse;
    assert.equal(afterDismiss.recommendedSources?.length ?? 0, 0);

    // Add 2 runnable Next tests and execute POST /test-all in parallel!
    await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/claims`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "Effect holds in SiteA replicates." }),
    });
    await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/claims`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "Effect holds in SiteB replicates." }),
    });
    const testAllRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/test-all`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(testAllRes.status, 202);
    const afterTestAll = await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      return st.activeRuns.length === 0 && Object.keys(st.evaluated.project.checks).length >= 2 ? st : undefined;
    });
    assert.equal(testedCount, 2);
    assert.equal(afterTestAll.evaluated.claims.filter((c) => c.primaryStatus === "observed").length, 2);
  } finally {
    await env.cleanup();
  }
});

test("v1.4.0 zero-file project with allowWebSearch: true auto-starts recommendOnly search and persists forLabel without downloading", async () => {
  const seenBriefs: string[] = [];
  const { program, calls } = makeScriptedAgentProgram("FakeZeroFileRecs", async (request, stagingDir) => {
    await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
    if (request.webAccess === true) {
      const briefText = await readFile(path.join(request.boardFolder, "search-brief.json"), "utf8");
      seenBriefs.push(briefText);
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify(
          {
            fetch: [
              {
                id: "cand-zero-1",
                kind: "paper",
                url: "https://example.org/zero-file-review.pdf",
                title: "Benchmarking miRNA target prediction across CLIP assays",
                reason: "Directly reviews cross-assay miRNA binding benchmarks.",
                doi: "10.1000/zero.2026",
              },
            ],
          },
          null,
          2,
        ),
        "utf-8",
      );
    }
  });

  const env = await startTestServer(program);
  try {
    const headers = { "Content-Type": "application/json", "X-Deep-Dive-Token": env.token };
    const createRes = await fetch(`${env.baseUrl}/api/v2/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "Zero File Discovery",
        question: "Which features best predict AGO2 miRNA binding across CLIP assays?",
        scopeNotes: "Private unpublished lab note: never leak this note.",
        sourcePaths: [],
        allowWebSearch: true,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as V2ProjectStateResponse;
    assert.equal(created.allowWebSearch, true);
    const projectId = created.evaluated.project.id;

    const settled = await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      return st.activeRuns.length === 0 && (st.recommendedSources?.length ?? 0) === 1 ? st : undefined;
    });

    assert.equal(calls.length, 1, "Expected exactly 1 recommendOnly discovery call");
    assert.equal(calls[0]?.webAccess, true);
    assert.equal(settled.sources.length, 0, "recommendOnly must not download files into sources/");
    assert.equal(settled.recommendedSources?.[0]?.title, "Benchmarking miRNA target prediction across CLIP assays");
    assert.equal(settled.recommendedSources?.[0]?.forLabel, "Research question");
    assert.equal(seenBriefs.length, 1);
    assert.match(seenBriefs[0]!, /Which features best predict AGO2 miRNA binding/);
    assert.doesNotMatch(seenBriefs[0]!, /never leak this note/, "Private scopeNotes must never be sent to web search");
  } finally {
    await env.cleanup();
  }
});

test("v1.4.0 automatic post-run recommendOnly search is privacy-safe, runs once per fingerprint, preserves Undo, and supports claim-targeted search", async () => {
  const discoveryBriefs: string[] = [];
  let askCount = 0;

  const { program } = makeScriptedAgentProgram("FakePostRunAutoRecs", async (request, stagingDir) => {
    await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
    const inst = request.instruction;

    if (request.webAccess === true && inst.includes("Turn A (web source discovery)")) {
      const briefText = await readFile(path.join(request.boardFolder, "search-brief.json"), "utf8");
      discoveryBriefs.push(briefText);
      const parsedBrief = JSON.parse(briefText) as { targetClaim?: { id: string } };
      const targetId = parsedBrief.targetClaim?.id;
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify(
          {
            fetch: [
              {
                id: `cand-auto-${discoveryBriefs.length}`,
                kind: targetId ? "table" : "paper",
                url: targetId
                  ? "https://example.org/timecourse-24h.csv"
                  : "https://example.org/independent-assay-paper.pdf",
                title: targetId ? "Independent 24h-48h time-course table" : "Independent site-controlled assay paper",
                reason: targetId
                  ? "Provides 24h and 48h time-course measurements."
                  : "Tests treatment elevation in an independent cohort.",
                ...(targetId ? { forClaimId: targetId } : {}),
              },
            ],
          },
          null,
          2,
        ),
        "utf-8",
      );
      return;
    }

    if (inst.includes("You are the Research Orchestrator")) {
      await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify({ singleWorker: true }), "utf-8");
      return;
    }

    askCount += 1;
    const chkId = `chk-post-${askCount}`;
    await writeFile(path.join(stagingDir, "scripts", `${chkId}.py`), FAST_CHECK_SCRIPT, "utf-8");
    const changes =
      askCount === 1
        ? [
            {
              kind: "add-claim",
              claimId: "claim-finding-1",
              proposedText: "Secret internal finding: treated rises by {{chk-post-1:mean_diff}} units.",
              proposedRelevanceRole: "direct",
              proposedRelevanceNote: "Directly measures treatment effect.",
              reason: "Primary local check.",
            },
            {
              kind: "add-claim",
              claimId: "claim-gap-1",
              proposedText: "Effect plateaus after 24h exposure.",
              proposedNeedsData: "Time-course measurements at 24h and 48h",
              proposedRelevanceRole: "alternative",
              proposedRelevanceNote: "Tests temporal kinetics.",
              reason: "Missing time-course data.",
            },
          ]
        : [
            {
              kind: "add-claim",
              claimId: "claim-finding-2",
              proposedText: "Secondary local check also rises by {{chk-post-2:mean_diff}} units.",
              proposedRelevanceRole: "direct",
              proposedRelevanceNote: "Confirms local effect without changing gaps.",
              reason: "Second local check.",
            },
          ];
    await writeFile(
      path.join(stagingDir, "proposal.json"),
      JSON.stringify(
        {
          checks: [
            {
              id: chkId,
              title: `Local assay check ${askCount}`,
              kind: "data",
              role: "primary",
              direction: "same",
              declaredInputs: ["unpublished-secret-assay.csv"],
              scriptFile: `scripts/${chkId}.py`,
              params: { input_csv: "unpublished-secret-assay.csv" },
              targetClaimIds: [askCount === 1 ? "claim-finding-1" : "claim-finding-2"],
            },
          ],
          changes,
        },
        null,
        2,
      ),
      "utf-8",
    );
  });

  const env = await startTestServer(program);
  try {
    const csvFile = path.join(env.tmpDir, "unpublished-secret-assay.csv");
    await writeFile(csvFile, ASSAY_CSV, "utf-8");
    const headers = { "Content-Type": "application/json", "X-Deep-Dive-Token": env.token };

    const createRes = await fetch(`${env.baseUrl}/api/v2/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "Post-Run Auto Recommendations",
        question: "Does treatment raise assay values?",
        scopeNotes: "Confidential lab scope note XYZ",
        sourcePaths: [csvFile],
        startIntake: true,
        skipDirectionGrill: true,
        allowWebSearch: true,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as V2ProjectStateResponse;
    const projectId = created.evaluated.project.id;

    // 1. Intake completes -> post-run auto-recommend runs once automatically and preserves Undo.
    const afterIntake = await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      return st.activeRuns.length === 0 && (st.recommendedSources?.length ?? 0) === 1 ? st : undefined;
    });

    assert.equal(discoveryBriefs.length, 1, "Auto-recommend should run once after intake");
    assert.equal(afterIntake.undoAvailable, true, "Auto-recommend must NOT invalidate Undo");
    assert.equal(afterIntake.recommendedSources?.[0]?.forLabel, "Research question");
    // Privacy checks on Turn A brief: NO filenames, NO scopeNotes, NO finding sentences/values; YES question & needsData.
    assert.doesNotMatch(discoveryBriefs[0]!, /unpublished-secret-assay\.csv/);
    assert.doesNotMatch(discoveryBriefs[0]!, /Confidential lab scope note XYZ/);
    assert.doesNotMatch(discoveryBriefs[0]!, /Secret internal finding/);
    assert.match(discoveryBriefs[0]!, /Does treatment raise assay values\?/);
    assert.match(discoveryBriefs[0]!, /Time-course measurements at 24h and 48h/);

    // 2. Follow-up Ask run that adds an observed finding without changing question or needsData/Next tests -> fingerprint unchanged -> NO redundant re-run!
    const askRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "Run a secondary local check" }),
    });
    assert.equal(askRes.status, 202);
    const afterAsk = await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      return st.activeRuns.length === 0 && st.evaluated.claims.some((c) => c.claim.id === "claim-finding-2")
        ? st
        : undefined;
    });
    // Wait briefly to confirm no stray background search fires.
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(discoveryBriefs.length, 1, "Unchanged fingerprint must skip redundant auto-recommend re-run");
    assert.equal(afterAsk.undoAvailable, true);

    // 3. Explicit Find data online on a Needs data claim targets its needsData and persists targetClaimId + forLabel.
    const targetedRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/search`, {
      method: "POST",
      headers,
      body: JSON.stringify({ claimId: "claim-gap-1", recommendOnly: true }),
    });
    assert.equal(targetedRes.status, 202);
    const afterTargeted = await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      return st.activeRuns.length === 0 && (st.recommendedSources?.length ?? 0) === 2 ? st : undefined;
    });
    const gapRec = afterTargeted.recommendedSources?.find((r) => r.targetClaimId === "claim-gap-1");
    assert.ok(gapRec, "Expected targeted recommendation linked to claim-gap-1");
    assert.equal(gapRec.forLabel, "Time-course measurements at 24h and 48h");
  } finally {
    await env.cleanup();
  }
});

test("v1.4.0 POST /ask Composer Web toggle: web-search prompts route to isolated Turn A and local analysis NEVER gets webAccess: true with sources/", async () => {
  const recordedRuns: Array<{ webAccess: boolean; isTurnA: boolean; hasSourcesDir: boolean; instruction: string }> = [];

  const { program } = makeScriptedAgentProgram("FakeAskWebToggle", async (request, stagingDir) => {
    await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
    const inst = request.instruction;
    if (inst.includes("You are the Research Orchestrator")) {
      await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify({ singleWorker: true }), "utf-8");
      return;
    }
    const entries = await readdir(request.boardFolder);
    recordedRuns.push({
      webAccess: request.webAccess === true,
      isTurnA: inst.includes("Turn A (web source discovery)"),
      hasSourcesDir: entries.includes("sources"),
      instruction: inst,
    });
    if (inst.includes("Turn A (web source discovery)")) {
      await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify({ fetch: [] }), "utf-8");
      return;
    }
    await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify({ checks: [], changes: [] }), "utf-8");
  });

  const env = await startTestServer(program);
  try {
    const csvFile = path.join(env.tmpDir, "assay.csv");
    await writeFile(csvFile, ASSAY_CSV, "utf-8");
    const headers = { "Content-Type": "application/json", "X-Deep-Dive-Token": env.token };

    const createRes = await fetch(`${env.baseUrl}/api/v2/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "Composer Web Toggle Study",
        question: "Does treatment raise values?",
        sourcePaths: [csvFile],
        startIntake: false,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as V2ProjectStateResponse;
    const projectId = created.evaluated.project.id;

    // 1. allowWebSearch: true with a free-form local analysis prompt NEVER mounts sources/ with webAccess: true!
    recordedRuns.length = 0;
    const webOnLocalRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        prompt: "Compare this effect size against recent clinical consensus",
        allowWebSearch: true,
      }),
    });
    assert.equal(webOnLocalRes.status, 202);
    await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      return st.activeRuns.length === 0 && recordedRuns.length >= 1 ? st : undefined;
    });
    assert.equal(recordedRuns.length, 1);
    assert.equal(recordedRuns[0]?.isTurnA, false, "Free-form analysis prompt runs local analysis worker");
    assert.equal(recordedRuns[0]?.hasSourcesDir, true);
    assert.equal(
      recordedRuns[0]?.webAccess,
      false,
      "Analysis workers holding user sources/ must NEVER receive webAccess: true",
    );

    // 2. Persisted project consent is required before allowWebSearch: true can route to Turn A.
    recordedRuns.length = 0;
    const webOffBlockedRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        prompt: "Search PubMed for AGO2 CLASH papers",
        allowWebSearch: true,
      }),
    });
    assert.equal(webOffBlockedRes.status, 403, "POST /ask with allowWebSearch: true must reject with 403 when persisted project web search is off");

    const enableWebRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/search-settings`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ allowWebSearch: true }),
    });
    assert.equal(enableWebRes.status, 200);

    // allowWebSearch: true with explicit web-search prompt routes to isolated Turn A (webAccess: true, NO sources/).
    recordedRuns.length = 0;
    const webOnSearchRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        prompt: "Search PubMed for AGO2 CLASH papers",
        allowWebSearch: true,
      }),
    });
    assert.equal(webOnSearchRes.status, 202);
    await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      return st.activeRuns.length === 0 && recordedRuns.length >= 1 ? st : undefined;
    });
    assert.equal(recordedRuns.length, 1);
    assert.equal(recordedRuns[0]?.isTurnA, true, "Web-search prompt with allowWebSearch: true must route to Turn A");
    assert.equal(recordedRuns[0]?.webAccess, true, "Isolated Turn A must run with webAccess: true");
    assert.equal(recordedRuns[0]?.hasSourcesDir, false, "Turn A workspace must NEVER mount user sources/");

    // 3. allowWebSearch: false strictly enforces local-only even when the prompt asks to search PubMed!
    recordedRuns.length = 0;
    const webOffRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        prompt: "Search PubMed for AGO2 CLASH papers",
        allowWebSearch: false,
      }),
    });
    assert.equal(webOffRes.status, 202);
    await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      return st.activeRuns.length === 0 && recordedRuns.length >= 1 ? st : undefined;
    });
    assert.equal(recordedRuns.length, 1);
    assert.equal(recordedRuns[0]?.isTurnA, false, "allowWebSearch: false must NOT route to startSearchRun");
    assert.equal(recordedRuns[0]?.webAccess, false, "allowWebSearch: false must enforce webAccess: false");
  } finally {
    await env.cleanup();
  }
});

function buildMinimalValidPdf(pagesText: readonly string[]): Buffer {
  const objects: string[] = [];
  const pageObjNumbers: number[] = [];
  const baseObj = 4;
  for (let i = 0; i < pagesText.length; i += 1) {
    pageObjNumbers.push(baseObj + i * 2);
  }
  objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjNumbers.map((n) => `${n} 0 R`).join(" ")}] /Count ${pagesText.length} >>\nendobj\n`,
  );
  objects.push("3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n");

  for (let i = 0; i < pagesText.length; i += 1) {
    const pageNum = baseObj + i * 2;
    const contentNum = pageNum + 1;
    const escaped = pagesText[i]!.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
    const stream = `BT\n/F1 12 Tf\n72 720 Td\n(${escaped}) Tj\nET\n`;
    objects.push(
      `${pageNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentNum} 0 R >>\nendobj\n`,
    );
    objects.push(
      `${contentNum} 0 obj\n<< /Length ${Buffer.byteLength(stream, "utf8")} >>\nstream\n${stream}endstream\nendobj\n`,
    );
  }

  const header = "%PDF-1.4\n";
  const parts: string[] = [header];
  const offsets: number[] = [0];
  let bytePos = Buffer.byteLength(header, "utf8");
  for (const obj of objects) {
    offsets.push(bytePos);
    parts.push(obj);
    bytePos += Buffer.byteLength(obj, "utf8");
  }
  const xrefStart = bytePos;
  parts.push(`xref\n0 ${objects.length + 1}\n`);
  parts.push("0000000000 65535 f \n");
  for (let i = 1; i < offsets.length; i += 1) {
    parts.push(`${String(offsets[i]!).padStart(10, "0")} 00000 n \n`);
  }
  parts.push(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`);
  return Buffer.from(parts.join(""), "utf8");
}

test("next-pass (a): editable plannedTests on Claim execute directly without planner turn and attach checks to targetClaimId as 1 Finding", async () => {
  let plannerCalls = 0;
  let workerCalls = 0;
  let synthesisCalls = 0;
  const seenWorkerRoles: string[] = [];

  const { program } = makeScriptedAgentProgram("FakePlannedTests", async (request, stagingDir) => {
    await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
    const inst = request.instruction;

    if (inst.includes("You are the Research Orchestrator")) {
      plannerCalls += 1;
      await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify({ singleWorker: true }), "utf-8");
      return;
    }

    if (inst.includes("You are synthesizing the results of a completed parallel investigation wave")) {
      synthesisCalls += 1;
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          answerSummary: "All planned tests confirmed the treatment elevation across sites.",
          hypotheses: [],
        }),
        "utf-8",
      );
      return;
    }

    workerCalls += 1;
    const roleMatch = /"role":\s*"(primary|control|break-it)"/.exec(inst);
    const targetMatch = /"targetClaim":\s*\{\s*"id":\s*"([^"]+)"/.exec(inst);
    const role = roleMatch?.[1] ?? "primary";
    const targetId = targetMatch?.[1];
    seenWorkerRoles.push(role);

    const chkId = `chk-pt-${workerCalls}`;
    await writeFile(path.join(stagingDir, "scripts", `${chkId}.py`), FAST_CHECK_SCRIPT, "utf-8");

    // Deliberately make worker 2 omit targetClaimIds and try to spawn a duplicate add-claim card:
    // target-mode ingestion must drop the duplicate card and attach the check directly to targetId!
    const omitLinkAndTryDuplicate = workerCalls === 2;
    await writeFile(
      path.join(stagingDir, "proposal.json"),
      JSON.stringify(
        {
          checks: [
            {
              id: chkId,
              title: `Planned test worker ${workerCalls} (${role})`,
              kind: "data",
              role,
              direction: "same",
              declaredInputs: ["assay.csv"],
              scriptFile: `scripts/${chkId}.py`,
              params: { input_csv: "assay.csv" },
              ...(omitLinkAndTryDuplicate || targetId === undefined ? {} : { targetClaimIds: [targetId] }),
            },
          ],
          changes: omitLinkAndTryDuplicate
            ? [
                {
                  kind: "add-claim",
                  claimId: "claim-duplicate-should-drop",
                  proposedText: "Duplicate finding that should never fragment the target hypothesis.",
                  reason: "Accidental duplicate.",
                },
              ]
            : [],
        },
        null,
        2,
      ),
      "utf-8",
    );
  });

  const env = await startTestServer(program);
  try {
    const csvFile = path.join(env.tmpDir, "assay.csv");
    await writeFile(csvFile, ASSAY_CSV, "utf-8");
    const headers = { "Content-Type": "application/json", "X-Deep-Dive-Token": env.token };

    const createRes = await fetch(`${env.baseUrl}/api/v2/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "Planned Tests Direct Execution",
        question: "Does treatment raise assay values?",
        sourcePaths: [csvFile],
        startIntake: false,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as V2ProjectStateResponse;
    const projectId = created.evaluated.project.id;

    // 1. Create Hypothesis with 2 plannedTests via POST /claims.
    const addClaimRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/claims`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        text: "Treatment elevates assay response independently of site and batch.",
        plannedTests: [
          { text: "Measure overall treated vs vehicle effect size", role: "primary" },
          { text: "Stratify effect size by site", role: "control" },
        ],
      }),
    });
    assert.equal(addClaimRes.status, 201);
    const afterAdd = (await addClaimRes.json()) as V2ProjectStateResponse;
    const targetClaim = afterAdd.evaluated.claims[0]!.claim;
    assert.equal(targetClaim.plannedTests?.length, 2);
    assert.ok(targetClaim.plannedTests![0]!.id.startsWith("pt-"));
    assert.equal(targetClaim.plannedTests![1]!.role, "control");

    // 2. Edit plannedTests via PATCH /claims/:claimId without needing to resend text (add a 3rd break-it test).
    const patchRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/claims/${targetClaim.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        plannedTests: [
          { id: targetClaim.plannedTests![0]!.id, text: "Measure primary treated vs vehicle diff", role: "primary" },
          { id: targetClaim.plannedTests![1]!.id, text: "Control for site stratification", role: "control" },
          { text: "Leave-one-batch-out falsification test", role: "break-it" },
        ],
      }),
    });
    assert.equal(patchRes.status, 200);
    const afterPatch = (await patchRes.json()) as V2ProjectStateResponse;
    const patchedClaim = afterPatch.evaluated.claims.find((c) => c.claim.id === targetClaim.id)!.claim;
    assert.equal(patchedClaim.text, "Treatment elevates assay response independently of site and batch.");
    assert.equal(patchedClaim.plannedTests?.length, 3);
    assert.equal(patchedClaim.plannedTests![2]!.role, "break-it");

    // 3. Run POST /ask targeting targetClaim.id -> executes 3 plannedTests directly, skipping planner turn!
    const askRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        prompt: "Run the planned tests for this hypothesis.",
        claimId: targetClaim.id,
      }),
    });
    assert.equal(askRes.status, 202);
    const settled = await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      return st.activeRuns.length === 0 && Object.keys(st.evaluated.project.checks).length >= 3 ? st : undefined;
    });

    assert.equal(plannerCalls, 0, "Target claim with plannedTests must skip the orchestrator planner turn");
    assert.equal(workerCalls, 3, "Expected 1 parallel worker per planned test");
    assert.equal(synthesisCalls, 1, "Expected 1 final synthesis turn after parallel targeted ask");
    assert.deepEqual([...seenWorkerRoles].sort(), ["break-it", "control", "primary"]);

    const liveClaims = settled.evaluated.claims.filter((c) => c.claim.retiredAt === undefined);
    assert.equal(liveClaims.length, 1, "Checks must attach to the single target Finding without fragmenting cards");
    assert.equal(liveClaims[0]!.claim.id, targetClaim.id);
    assert.equal(liveClaims[0]!.claim.evidence.length, 3, "All 3 checks (including unlinked worker 2) must attach to targetClaimId");
    assert.equal(liveClaims[0]!.claim.plannedTests, undefined, "Executed plannedTests must be cleared once checks land");
    assert.equal(settled.answerSummary, "All planned tests confirmed the treatment elevation across sites.");

    // 4. PATCH with plannedTests: null clears plannedTests cleanly.
    const reAddRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/claims/${targetClaim.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ plannedTests: [{ text: "Temporary test" }] }),
    });
    assert.equal(reAddRes.status, 200);
    const clearedRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/claims/${targetClaim.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ plannedTests: null }),
    });
    assert.equal(clearedRes.status, 200);
    const afterClear = (await clearedRes.json()) as V2ProjectStateResponse;
    assert.equal(afterClear.evaluated.claims.find((c) => c.claim.id === targetClaim.id)?.claim.plannedTests, undefined);
  } finally {
    await env.cleanup();
  }
});

test("next-pass (b): Run all (POST /test-all) queues all 6 Hypotheses without dropping any beyond 4", async () => {
  let active = 0;
  let peakActive = 0;
  let counter = 0;
  const testedClaimIds: string[] = [];

  const { program } = makeScriptedAgentProgram("FakeRunAllSix", async (request, stagingDir) => {
    await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
    active += 1;
    peakActive = Math.max(peakActive, active);
    try {
      await new Promise((r) => setTimeout(r, 80));
      counter += 1;
      const chkId = `chk-all6-${counter}`;
      const targetMatch = /"targetClaim":\s*\{\s*"id":\s*"([^"]+)"/.exec(request.instruction);
      const targetId = targetMatch?.[1];
      if (targetId) testedClaimIds.push(targetId);
      await writeFile(path.join(stagingDir, "scripts", `${chkId}.py`), FAST_CHECK_SCRIPT, "utf-8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify(
          {
            checks: [
              {
                id: chkId,
                title: `Run-all check ${counter}`,
                kind: "data",
                role: "primary",
                direction: "same",
                declaredInputs: ["assay.csv"],
                scriptFile: `scripts/${chkId}.py`,
                params: { input_csv: "assay.csv" },
                ...(targetId !== undefined ? { targetClaimIds: [targetId] } : {}),
              },
            ],
            changes: [],
          },
          null,
          2,
        ),
        "utf-8",
      );
    } finally {
      active -= 1;
    }
  });

  const env = await startTestServer(program);
  try {
    const csvFile = path.join(env.tmpDir, "assay.csv");
    await writeFile(csvFile, ASSAY_CSV, "utf-8");
    const headers = { "Content-Type": "application/json", "X-Deep-Dive-Token": env.token };

    const createRes = await fetch(`${env.baseUrl}/api/v2/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "Run All 6 Hypotheses",
        question: "Does treatment raise assay values?",
        sourcePaths: [csvFile],
        startIntake: false,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as V2ProjectStateResponse;
    const projectId = created.evaluated.project.id;

    for (let i = 1; i <= 6; i += 1) {
      const addRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/claims`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: `Hypothesis ${i}: effect holds in slice ${i}.` }),
      });
      assert.equal(addRes.status, 201);
    }

    const testAllRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/test-all`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(testAllRes.status, 202);

    const settled = await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      return st.activeRuns.length === 0 && Object.keys(st.evaluated.project.checks).length === 6 ? st : undefined;
    });

    assert.equal(testedClaimIds.length, 6, "All 6 hypotheses must be executed, not capped at 4");
    assert.ok(peakActive >= 5, `Expected concurrency > 4 with MAX_CONCURRENT_WORKERS=8, observed ${peakActive}`);
    assert.equal(settled.evaluated.claims.filter((c) => c.primaryStatus === "observed").length, 6);
  } finally {
    await env.cleanup();
  }
});

test("next-pass (c): question-suggestion apply (with 409 active-run guard), revert, and dismiss preventing re-suggestion", async () => {
  let releaseGate: (() => void) | undefined;
  let markGatedEntered: (() => void) | undefined;
  let gateNextAsk = false;
  let synthesisTurn = 0;
  let checkSeq = 0;

  const { program } = makeScriptedAgentProgram("FakeQuestionSuggestion", async (request, stagingDir) => {
    await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
    const inst = request.instruction;

    if (inst.includes("You are the Research Orchestrator")) {
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          workstreams: [
            { id: "ws-main", title: "Primary check", goal: "Measure treatment effect.", kind: "data", estimatedSpeed: "fast" },
            { id: "ws-site", title: "Site check", goal: "Check site consistency.", kind: "data", estimatedSpeed: "fast" },
          ],
        }),
        "utf-8",
      );
      return;
    }

    if (inst.includes("You are synthesizing the results of a completed parallel investigation wave")) {
      synthesisTurn += 1;
      const suggestedText =
        synthesisTurn === 1
          ? "Does treatment elevate assay values independently of site and batch?"
          : "Does treatment elevate assay values across batches after site adjustment?";
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          answerSummary: `Synthesis turn ${synthesisTurn} complete.`,
          hypotheses:
            synthesisTurn === 1
              ? [
                  {
                    text: "Treatment response is mediated by batch-independent kinetics.",
                    plannedTests: [
                      { text: "Compare treated vs vehicle within each batch", role: "primary" },
                      { text: "Leave-one-site-out sensitivity check", role: "break-it" },
                    ],
                  },
                ]
              : [],
          questionSuggestion: {
            text: synthesisTurn === 3 ? "  does treatment elevate assay values across batches after site adjustment?  " : suggestedText,
            rationale: "Site and batch stratifications sharpen the core question.",
          },
        }),
        "utf-8",
      );
      return;
    }

    if (gateNextAsk) {
      gateNextAsk = false;
      markGatedEntered?.();
      await new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
    }

    checkSeq += 1;
    const chkId = `chk-qs-${checkSeq}`;
    await writeFile(path.join(stagingDir, "scripts", `${chkId}.py`), FAST_CHECK_SCRIPT, "utf-8");
    await writeFile(
      path.join(stagingDir, "proposal.json"),
      JSON.stringify(
        {
          checks: [
            {
              id: chkId,
              title: `Check ${checkSeq}`,
              kind: "data",
              role: "primary",
              direction: "same",
              declaredInputs: ["assay.csv"],
              scriptFile: `scripts/${chkId}.py`,
              params: { input_csv: "assay.csv" },
              targetClaimIds: [`claim-qs-${checkSeq}`],
            },
          ],
          changes: [
            {
              kind: "add-claim",
              claimId: `claim-qs-${checkSeq}`,
              proposedText: `Finding ${checkSeq}: treated exceeds vehicle by {{${chkId}:mean_diff}} units.`,
              reason: "Direct assay comparison.",
            },
          ],
        },
        null,
        2,
      ),
      "utf-8",
    );
  });

  const env = await startTestServer(program);
  try {
    const csvFile = path.join(env.tmpDir, "assay.csv");
    await writeFile(csvFile, ASSAY_CSV, "utf-8");
    const headers = { "Content-Type": "application/json", "X-Deep-Dive-Token": env.token };

    const createRes = await fetch(`${env.baseUrl}/api/v2/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "Question Suggestion Lifecycle",
        question: "Does treatment raise assay values?",
        sourcePaths: [csvFile],
        startIntake: true,
        skipDirectionGrill: true,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as V2ProjectStateResponse;
    const projectId = created.evaluated.project.id;

    // 1. Intake synthesis emits questionSuggestion + overarching hypothesis with plannedTests.
    const afterIntake = await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      return st.activeRuns.length === 0 && st.questionSuggestion !== undefined ? st : undefined;
    });
    assert.equal(
      afterIntake.questionSuggestion?.text,
      "Does treatment elevate assay values independently of site and batch?",
    );
    const hypWithPlan = afterIntake.evaluated.claims.find(
      (c) => (c.claim.plannedTests?.length ?? 0) === 2,
    );
    assert.ok(hypWithPlan, "Expected synthesis hypothesis to persist plannedTests");

    // 2. While a non-background run is active, POST /question-suggestion { action: "apply" } returns 409!
    gateNextAsk = true;
    const gatedEntered = new Promise<void>((resolve) => {
      markGatedEntered = resolve;
    });
    const gatedAskRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "Check batch stratification" }),
    });
    assert.equal(gatedAskRes.status, 202);
    await gatedEntered;

    const blockedApplyRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/question-suggestion`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "apply" }),
    });
    assert.equal(blockedApplyRes.status, 409, "Applying question suggestion during an active run must return 409");

    releaseGate?.();
    await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      return st.activeRuns.length === 0 && synthesisTurn >= 2 ? st : undefined;
    });

    // 3. Apply succeeds when idle: updates question, saves previousQuestion, keeps existing answerSummary (marked stale), clears suggestion, keeps findings!
    const applyRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/question-suggestion`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "apply" }),
    });
    assert.equal(applyRes.status, 200);
    const afterApply = (await applyRes.json()) as V2ProjectStateResponse;
    assert.equal(
      afterApply.evaluated.project.question,
      "Does treatment elevate assay values across batches after site adjustment?",
    );
    assert.equal(afterApply.previousQuestion, "Does treatment raise assay values?");
    assert.equal(afterApply.questionSuggestion, undefined);
    assert.equal(afterApply.answerSummary, "Synthesis turn 2 complete.");
    assert.ok(
      afterApply.staleQuestionAnswerIds?.includes("q-1"),
      "Wording refinement should keep answerSummary visible while marking Q1 basis stale",
    );
    assert.ok(afterApply.evaluated.claims.length >= 2, "Findings must remain intact after applying question suggestion");

    // 4. Revert restores previousQuestion and clears previousQuestion.
    const revertRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/question-suggestion`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "revert" }),
    });
    assert.equal(revertRes.status, 200);
    const afterRevert = (await revertRes.json()) as V2ProjectStateResponse;
    assert.equal(afterRevert.evaluated.project.question, "Does treatment raise assay values?");
    assert.equal(afterRevert.previousQuestion, undefined);

    // 5. Trigger synthesisTurn 3 to propose the same question, dismiss it, then trigger synthesisTurn 4 proposing the same question (different whitespace/case) -> must be suppressed!
    const ask3Res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "Check replicate variance" }),
    });
    assert.equal(ask3Res.status, 202);
    const afterAsk3 = await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      return st.activeRuns.length === 0 && synthesisTurn >= 3 ? st : undefined;
    });
    assert.ok(afterAsk3.questionSuggestion !== undefined, "Expected synthesis 3 to emit questionSuggestion");

    const dismissRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/question-suggestion`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "dismiss" }),
    });
    assert.equal(dismissRes.status, 200);
    const afterDismiss = (await dismissRes.json()) as V2ProjectStateResponse;
    assert.equal(afterDismiss.questionSuggestion, undefined);

    const ask4Res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "Check variance again" }),
    });
    assert.equal(ask4Res.status, 202);
    const afterAsk4 = await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      return st.activeRuns.length === 0 && synthesisTurn >= 4 ? st : undefined;
    });
    assert.equal(
      afterAsk4.questionSuggestion,
      undefined,
      "Dismissed question suggestion must NOT be re-suggested on subsequent synthesis turns",
    );
  } finally {
    releaseGate?.();
    await env.cleanup();
  }
});

test("next-pass (d): scrubbed Focus passed to recommendOnly search and fingerprint saved only after clean success", async () => {
  const seenBriefs: Array<{ focusNotes?: string[]; recommendOnly?: boolean }> = [];
  let searchAttempts = 0;

  const { program } = makeScriptedAgentProgram("FakeScrubbedFocus", async (request, stagingDir) => {
    await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
    if (request.webAccess === true) {
      searchAttempts += 1;
      const briefText = await readFile(path.join(request.boardFolder, "search-brief.json"), "utf8");
      seenBriefs.push(JSON.parse(briefText) as { focusNotes?: string[]; recommendOnly?: boolean });
      if (searchAttempts === 1) {
        throw new Error("Simulated transient 503 search outage");
      }
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          fetch: [
            {
              id: "cand-focus-1",
              kind: "paper",
              url: "https://example.org/clinical-cohort-2025.pdf",
              title: "Independent clinical cohort replication 2025",
              reason: "Matches project Focus on recent clinical cohorts.",
            },
          ],
        }),
        "utf-8",
      );
    }
  });

  const env = await startTestServer(program);
  try {
    const csvFile = path.join(env.tmpDir, "assay.csv");
    await writeFile(csvFile, ASSAY_CSV, "utf-8");
    const headers = { "Content-Type": "application/json", "X-Deep-Dive-Token": env.token };

    const createRes = await fetch(`${env.baseUrl}/api/v2/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "Scrubbed Focus Auto Recommend",
        question: "Does treatment raise assay values?",
        sourcePaths: [csvFile],
        startIntake: false,
        allowWebSearch: false,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as V2ProjectStateResponse;
    const projectId = created.evaluated.project.id;
    const projectDir = path.join(env.tmpDir, "boards", projectId);

    // Add a claim so we can attach a claim-scoped Focus note too.
    const claimRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/claims`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "Treatment response holds across replicates." }),
    });
    assert.equal(claimRes.status, 201);
    const claimId = ((await claimRes.json()) as V2ProjectStateResponse).evaluated.claims[0]!.claim.id;

    // Seed Focus notes while allowWebSearch is false:
    // 1. Clean project-level Focus -> MUST pass through to search-brief.json.
    await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/guidance`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "Prioritize independent clinical cohorts from 2023-2026" }),
    });
    // 2. Mentions filename assay.csv -> MUST be scrubbed.
    await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/guidance`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "Ignore outliers in assay.csv" }),
    });
    // 3. Ordinary 8+ char English CSV column word (`condition`) -> MUST NOT be dropped (only technical columns like `sample_id` are scrubbed).
    await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/guidance`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "Always stratify models by condition" }),
    });
    // 4. Short common English column name (`site`) -> MUST NOT be dropped!
    await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/guidance`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "Compare across multicenter site cohorts" }),
    });
    // 5. Claim-scoped Focus -> MUST be excluded from project-level web search.
    await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/guidance`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "Check primary mouse xenografts", claimId }),
    });

    // Enable web search, then add a project-level Focus (which triggers auto-recommend attempt #1 -> simulated failure).
    await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/search-settings`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ allowWebSearch: true }),
    });

    // Adding a scrubbed Focus note (references snake_case column `sample_id`) triggers maybeStartAutoRecommendations without changing the scrubbed focus list.
    const trigger1Res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/guidance`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "Exclude missing sample_id entries" }),
    });
    assert.equal(trigger1Res.status, 201);

    await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      return searchAttempts === 1 && st.activeRuns.length === 0 ? st : undefined;
    });

    // After transient failure, lastAutoRecommendFingerprint MUST NOT be persisted!
    const stateAfterFailure = await readSearchState(projectDir);
    assert.equal(
      stateAfterFailure.lastAutoRecommendFingerprint,
      undefined,
      "Failed auto-recommend must NOT persist lastAutoRecommendFingerprint so retries work cleanly",
    );

    // Trigger again with the SAME fingerprint (adding another column-referencing scrubbed Focus) -> retries and succeeds!
    const trigger2Res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/guidance`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "Check sample_id duplicates" }),
    });
    assert.equal(trigger2Res.status, 201);

    const afterSuccess = await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      return searchAttempts === 2 && st.activeRuns.length === 0 && (st.recommendedSources?.length ?? 0) === 1
        ? st
        : undefined;
    });

    assert.equal(afterSuccess.recommendedSources?.[0]?.title, "Independent clinical cohort replication 2025");
    assert.equal(seenBriefs.length, 2);
    assert.equal(seenBriefs[1]!.recommendOnly, true);
    assert.deepEqual(seenBriefs[1]!.focusNotes, [
      "Prioritize independent clinical cohorts from 2023-2026",
      "Always stratify models by condition",
      "Compare across multicenter site cohorts",
    ]);

    const stateAfterSuccess = await readSearchState(projectDir);
    assert.ok(
      typeof stateAfterSuccess.lastAutoRecommendFingerprint === "string" &&
        stateAfterSuccess.lastAutoRecommendFingerprint.length > 0,
      "Successful auto-recommend must persist lastAutoRecommendFingerprint",
    );
  } finally {
    await env.cleanup();
  }
});

test("next-pass (e): parallel pdftotext pre-extraction populates PDF previews in direction scan with scanned fallback", async () => {
  const seenDirectionInstructions: string[] = [];

  const { program } = makeScriptedAgentProgram("FakeDirectionPdfPreviews", async (request, stagingDir) => {
    await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
    seenDirectionInstructions.push(request.instruction);
    await writeFile(
      path.join(stagingDir, "proposal.json"),
      JSON.stringify({
        overviewSummary: "Contains hepatocyte and zebrafish study PDFs plus a scanned PDF.",
        directionQuestions: [
          {
            id: "q-focus",
            prompt: "Which cohort should we prioritize first?",
            effect: "focus",
            groundedIn: ["hepatocyte_study.pdf", "zebrafish_study.pdf"],
            options: [
              { id: "opt-a", label: "Prioritize the human hepatocyte assay cohort", recommended: true },
              { id: "opt-b", label: "Prioritize the zebrafish toxicology cohort" },
            ],
          },
        ],
      }),
      "utf-8",
    );
  });

  const env = await startTestServer(program);
  try {
    const pdf1 = path.join(env.tmpDir, "hepatocyte_study.pdf");
    const pdf2 = path.join(env.tmpDir, "zebrafish_study.pdf");
    const scannedPdf = path.join(env.tmpDir, "scanned_empty.pdf");
    await writeFile(
      pdf1,
      buildMinimalValidPdf([
        "Hepatocyte RNA-seq cohort shows 2.4-fold induction after drug exposure.",
        "Page 2 details batch replication across three donors.",
      ]),
    );
    await writeFile(
      pdf2,
      buildMinimalValidPdf([
        "Zebrafish toxicology assay reports dose-dependent survival curves.",
      ]),
    );
    await writeFile(scannedPdf, buildMinimalValidPdf([""]));

    // Direct unit check on extractProjectPdfPreviews with caching:
    const previewDir = path.join(env.tmpDir, "preview-check");
    await mkdir(path.join(previewDir, "sources"), { recursive: true });
    await writeFile(path.join(previewDir, "sources", "hepatocyte_study.pdf"), await readFile(pdf1));
    await writeFile(path.join(previewDir, "sources", "scanned_empty.pdf"), await readFile(scannedPdf));
    const cache = new Map<string, PdfPreviewSummary>();
    const previews = await extractProjectPdfPreviews(
      previewDir,
      [
        { name: "hepatocyte_study.pdf", kind: "pdf", sizeBytes: 100, sha256: "hash-hep-1", summary: "PDF" },
        { name: "scanned_empty.pdf", kind: "pdf", sizeBytes: 100, sha256: "hash-scan-1", summary: "PDF" },
      ],
      { cache },
    );
    assert.equal(previews.length, 2);
    const hepPreview = previews.find((p) => p.fileName === "hepatocyte_study.pdf");
    const scanPreview = previews.find((p) => p.fileName === "scanned_empty.pdf");
    assert.ok(hepPreview !== undefined);
    assert.match(hepPreview.textPreview, /Hepatocyte RNA-seq cohort/);
    assert.notEqual(hepPreview.isScannedOrUnreadable, true);
    assert.ok(scanPreview !== undefined);
    assert.equal(scanPreview.isScannedOrUnreadable, true);
    assert.equal(cache.size, 2, "Expected PDF previews to be cached by SHA-256 hash");

    // End-to-end direction grill passes extracted pdfPreviews into createDirectionPrompt!
    const headers = { "Content-Type": "application/json", "X-Deep-Dive-Token": env.token };
    const createRes = await fetch(`${env.baseUrl}/api/v2/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "Direction PDF Previews",
        question: "Does drug exposure induce hepatocyte response consistently across models?",
        sourcePaths: [pdf1, pdf2, scannedPdf],
        startIntake: true,
        skipDirectionGrill: false,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as V2ProjectStateResponse;
    const projectId = created.evaluated.project.id;

    await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      return st.activeRuns.length === 0 && st.directionBrief?.status === "awaiting-user" ? st : undefined;
    });

    assert.ok(seenDirectionInstructions.length >= 1);
    assert.match(seenDirectionInstructions[0]!, /pdfPreviews/);
    assert.match(seenDirectionInstructions[0]!, /Hepatocyte RNA-seq cohort/);
    assert.match(seenDirectionInstructions[0]!, /Zebrafish toxicology assay/);
    assert.match(seenDirectionInstructions[0]!, /isScannedOrUnreadable/);
  } finally {
    await env.cleanup();
  }
});

test("Audit Bug #2 & #5: Pinned Findings protected from synthesis rewording, plannedTests-only edit preserves unreviewed state, stale suggestionId returns 409, and manual edit clears previousQuestion", async () => {
  let checkSeq = 0;
  let synthCount = 0;

  const { program } = makeScriptedAgentProgram("FakeBug2And5", async (request, stagingDir) => {
    await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
    const inst = request.instruction;

    if (inst.includes("You are the Research Orchestrator")) {
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          workstreams: [
            { id: "ws-a", title: "Primary check", goal: "Measure primary effect.", kind: "data", estimatedSpeed: "fast" },
            { id: "ws-b", title: "Secondary check", goal: "Check secondary split.", kind: "data", estimatedSpeed: "fast" },
          ],
        }),
        "utf-8",
      );
      return;
    }

    if (inst.includes("You are synthesizing the results of a completed parallel investigation wave")) {
      synthCount += 1;
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          answerSummary: `Synthesis wave ${synthCount} answer.`,
          hypotheses:
            synthCount === 1
              ? [
                  {
                    text: "Agent-generated unreviewed hypothesis for plannedTests edit test.",
                    plannedTests: [{ text: "Initial planned test", role: "primary" }],
                  },
                ]
              : [],
          questionSuggestion: {
            kind: "refine",
            text: `Refined overarching question v${synthCount}?`,
            rationale: `Wave ${synthCount} suggests a sharper framing.`,
          },
          refinedTargetClaimText: "OVERWRITTEN BY SYNTHESIS — MUST NOT HAPPEN ON PINNED FINDING",
        }),
        "utf-8",
      );
      return;
    }

    checkSeq += 1;
    const chkId = `chk-b25-${checkSeq}`;
    await writeFile(path.join(stagingDir, "scripts", `${chkId}.py`), FAST_CHECK_SCRIPT, "utf-8");
    await writeFile(
      path.join(stagingDir, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: chkId,
            title: `Check ${checkSeq}`,
            kind: "data",
            role: "primary",
            direction: "same",
            declaredInputs: ["assay.csv"],
            scriptFile: `scripts/${chkId}.py`,
            params: { input_csv: "assay.csv" },
            targetClaimIds: [`claim-b25-${checkSeq}`],
          },
        ],
        changes: [
          {
            kind: "add-claim",
            claimId: `claim-b25-${checkSeq}`,
            proposedText: `Original agent finding ${checkSeq} (+{{${chkId}:mean_diff}}).`,
            reason: "Direct assay comparison.",
          },
        ],
      }),
      "utf-8",
    );
  });

  const env = await startTestServer(program);
  try {
    const csvFile = path.join(env.tmpDir, "assay.csv");
    await writeFile(csvFile, ASSAY_CSV, "utf-8");
    const headers = { "Content-Type": "application/json", "X-Deep-Dive-Token": env.token };

    const createRes = await fetch(`${env.baseUrl}/api/v2/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "Pin & Stale Suggestion Guards",
        question: "Does treatment raise assay values?",
        sourcePaths: [csvFile],
        startIntake: true,
        skipDirectionGrill: true,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as V2ProjectStateResponse;
    const projectId = created.evaluated.project.id;

    const afterIntake = await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      return st.activeRuns.length === 0 && st.questionSuggestion !== undefined ? st : undefined;
    });

    // Bug #5a: questionSuggestion carries a generated id (`qs-...`), kind, and forQuestionId.
    const suggestionV1 = afterIntake.questionSuggestion!;
    assert.ok(suggestionV1.id && suggestionV1.id.startsWith("qs-"), "Expected unique qs-* suggestion id");
    assert.equal(suggestionV1.kind, "refine");
    assert.equal(suggestionV1.forQuestionId, "q-1");

    // Bug #5b: mismatched suggestionId returns HTTP 409 for apply, add-and-run, and dismiss!
    for (const action of ["apply", "add-and-run", "dismiss"] as const) {
      const staleRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/question-suggestion`, {
        method: "POST",
        headers,
        body: JSON.stringify({ action, suggestionId: "qs-stale-wrong-id" }),
      });
      assert.equal(staleRes.status, 409, `Stale suggestionId on ${action} must return HTTP 409`);
    }

    // Bug #2b: plannedTests-only PATCH on an agent-authored unreviewed Hypothesis MUST NOT auto-pin it!
    const hyp = afterIntake.evaluated.claims.find((c) => c.claim.id.startsWith("hyp-"))!.claim;
    assert.equal(hyp.reviewState, "unreviewed");
    assert.equal(hyp.authoredBy.actor, "agent");

    const patchPlanRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/claims/${hyp.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        plannedTests: [
          { text: "Edited primary test", role: "primary" },
          { text: "Added control test", role: "control" },
        ],
      }),
    });
    assert.equal(patchPlanRes.status, 200);
    const afterPlanPatch = (await patchPlanRes.json()) as V2ProjectStateResponse;
    const patchedHyp = afterPlanPatch.evaluated.claims.find((c) => c.claim.id === hyp.id)!.claim;
    assert.equal(patchedHyp.authoredBy.actor, "agent", "plannedTests-only edit must preserve agent authoredBy");
    assert.equal(patchedHyp.reviewState, "unreviewed", "plannedTests-only edit must NOT pin (clear reviewState)");
    assert.equal(patchedHyp.plannedTests?.length, 2);

    // Bug #2a: Pin an agent-authored Finding -> run targeted test -> synthesis MUST NOT overwrite pinned Finding text!
    const agentFinding = afterIntake.evaluated.claims.find((c) => c.claim.id.startsWith("claim-b25-"))!.claim;
    const originalFindingText = agentFinding.text;
    const pinRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/pin`, {
      method: "POST",
      headers,
      body: JSON.stringify({ claimId: agentFinding.id, pinned: true }),
    });
    assert.equal(pinRes.status, 200);
    const afterPin = (await pinRes.json()) as V2ProjectStateResponse;
    const pinnedClaim = afterPin.evaluated.claims.find((c) => c.claim.id === agentFinding.id)!.claim;
    assert.equal(pinnedClaim.reviewState, undefined, "Pinned claim has reviewState cleared");

    const askPinnedRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "Verify pinned finding further", claimId: agentFinding.id }),
    });
    assert.equal(askPinnedRes.status, 202);
    const afterTargeted = await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      return st.activeRuns.length === 0 && synthCount >= 2 ? st : undefined;
    });
    const pinnedAfterSynth = afterTargeted.evaluated.claims.find((c) => c.claim.id === agentFinding.id)!.claim;
    assert.equal(
      pinnedAfterSynth.text,
      originalFindingText,
      "Synthesis MUST NEVER auto-overwrite a Pinned Finding's text",
    );

    // Bug #5c: Apply with exact current suggestionId succeeds, then manual edit via PATCH /meta clears previousQuestion!
    const currentSuggestion = afterTargeted.questionSuggestion!;
    const applyOkRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/question-suggestion`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "apply", suggestionId: currentSuggestion.id }),
    });
    assert.equal(applyOkRes.status, 200);
    const afterApply = (await applyOkRes.json()) as V2ProjectStateResponse;
    assert.equal(afterApply.previousQuestion, "Does treatment raise assay values?");

    const manualMetaRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/meta`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ question: "Manually edited question via PATCH /meta?" }),
    });
    assert.equal(manualMetaRes.status, 200);
    const afterManualMeta = (await manualMetaRes.json()) as V2ProjectStateResponse;
    assert.equal(afterManualMeta.previousQuestion, undefined, "Manual PATCH /meta question edit must clear previousQuestion");
    assert.equal(afterManualMeta.questions?.[0]?.previousQuestion, undefined);
  } finally {
    await env.cleanup();
  }
});

test("Audit Bug #3: unfinished plannedTests stay intact on partial completion/side-discovery in Run & Run all, and proposedNeedsData is preserved", async () => {
  let checkSeq = 0;

  const { program } = makeScriptedAgentProgram("FakeBug3PlannedTests", async (request, stagingDir) => {
    await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
    const inst = request.instruction;

    if (inst.includes("You are synthesizing the results of a completed parallel investigation wave")) {
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({ answerSummary: "Partial test wave completed.", hypotheses: [] }),
        "utf-8",
      );
      return;
    }

    // Worker 1 (primary): lands a real verified check on target claim.
    if (inst.includes('assigned strictly to: "PASS_PRIMARY_TEST')) {
      checkSeq += 1;
      const chkId = `chk-pass-${checkSeq}`;
      await writeFile(path.join(stagingDir, "scripts", `${chkId}.py`), FAST_CHECK_SCRIPT, "utf-8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: chkId,
              title: "Passing primary test",
              kind: "data",
              role: "primary",
              direction: "same",
              declaredInputs: ["assay.csv"],
              scriptFile: `scripts/${chkId}.py`,
              params: { input_csv: "assay.csv" },
            },
          ],
          changes: [],
        }),
        "utf-8",
      );
      return;
    }

    // Worker 2 (side-discovery only): produces a check linked ONLY to a side discovery, NOT targetClaim!
    if (inst.includes('assigned strictly to: "SIDE_ONLY_TEST')) {
      checkSeq += 1;
      const chkId = `chk-side-${checkSeq}`;
      const matchTarget = /"targetClaim":\s*\{\s*"id":\s*"([^"]+)"/.exec(inst);
      const targetId = matchTarget?.[1] ?? "claim-1";
      await writeFile(path.join(stagingDir, "scripts", `${chkId}.py`), FAST_CHECK_SCRIPT, "utf-8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: chkId,
              title: "Side discovery check",
              kind: "data",
              role: "primary",
              direction: "same",
              declaredInputs: ["assay.csv"],
              scriptFile: `scripts/${chkId}.py`,
              params: { input_csv: "assay.csv" },
              targetLinks: [{ claimId: `side-${checkSeq}`, role: "primary" }],
            },
          ],
          changes: [
            {
              kind: "add-claim",
              claimId: `side-${checkSeq}`,
              proposedText: `Side finding (+{{${chkId}:mean_diff}}).`,
              proposedExplainsClaimId: targetId,
              reason: "Genuine side discovery.",
            },
          ],
        }),
        "utf-8",
      );
      return;
    }

    // Worker 3 (failing control): crashes so control plannedTest must remain unfinished!
    if (inst.includes('assigned strictly to: "FAIL_CONTROL_TEST')) {
      throw new Error("Simulated control worker timeout");
    }

    // Worker 4 (needs data): reports proposedNeedsData because files lack required measurement.
    if (inst.includes('assigned strictly to: "MISSING_DATA_HYP')) {
      const matchTarget = /"targetClaim":\s*\{\s*"id":\s*"([^"]+)"/.exec(inst);
      const targetId = matchTarget?.[1] ?? "claim-2";
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [],
          changes: [
            {
              kind: "reword-claim",
              claimId: targetId,
              proposedText: "Hypothesis requires 72h proteomics.",
              proposedNeedsData: "72h post-treatment proteomics measurements across sites",
              reason: "Current assay CSV lacks proteomics columns.",
            },
          ],
        }),
        "utf-8",
      );
      return;
    }

    await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify({ checks: [], changes: [] }), "utf-8");
  });

  const env = await startTestServer(program);
  try {
    const csvFile = path.join(env.tmpDir, "assay.csv");
    await writeFile(csvFile, ASSAY_CSV, "utf-8");
    const headers = { "Content-Type": "application/json", "X-Deep-Dive-Token": env.token };

    const createRes = await fetch(`${env.baseUrl}/api/v2/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "Planned Tests Retention Study",
        question: "Does treatment raise assay values?",
        sourcePaths: [csvFile],
        startIntake: false,
      }),
    });
    const projectId = ((await createRes.json()) as V2ProjectStateResponse).evaluated.project.id;

    // 1. Single-hypothesis Run (startOrchestratedAskRun): 1 primary passes, 1 side-only does NOT attach to target -> side-only plannedTest MUST stay!
    const addHyp1 = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/claims`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        text: "Hypothesis 1 for single Run partial completion",
        plannedTests: [
          { text: "PASS_PRIMARY_TEST on assay data", role: "primary" },
          { text: "SIDE_ONLY_TEST check", role: "break-it" },
        ],
      }),
    });
    const hyp1Id = ((await addHyp1.json()) as V2ProjectStateResponse).evaluated.claims[0]!.claim.id;

    const run1Res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "Run planned tests on hyp1", claimId: hyp1Id }),
    });
    assert.equal(run1Res.status, 202);
    const afterRun1 = await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      return st.activeRuns.length === 0 ? st : undefined;
    });
    const hyp1After = afterRun1.evaluated.claims.find((c) => c.claim.id === hyp1Id)!.claim;
    assert.equal(hyp1After.plannedTests?.length, 1, "Only completed plannedTest linked to targetClaimId should be removed");
    assert.match(hyp1After.plannedTests![0]!.text, /SIDE_ONLY_TEST/);

    // 2. Run all (POST /test-all):
    //    - Hyp2 has 2 plannedTests: primary passes, control fails -> control plannedTest MUST remain intact!
    //    - Hyp3 has 0 plannedTests and reports proposedNeedsData -> needsData MUST be preserved on Hyp3!
    const addHyp2 = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/claims`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        text: "Hypothesis 2 for Run all partial completion",
        plannedTests: [
          { text: "PASS_PRIMARY_TEST in Run all", role: "primary" },
          { text: "FAIL_CONTROL_TEST in Run all", role: "control" },
        ],
      }),
    });
    const hyp2Id = ((await addHyp2.json()) as V2ProjectStateResponse).evaluated.claims.find((c) =>
      c.claim.text.includes("Hypothesis 2"),
    )!.claim.id;

    const addHyp3 = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/claims`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        text: "MISSING_DATA_HYP cannot be tested on current CSV",
      }),
    });
    const hyp3Id = ((await addHyp3.json()) as V2ProjectStateResponse).evaluated.claims.find((c) =>
      c.claim.text.includes("MISSING_DATA_HYP"),
    )!.claim.id;

    const testAllRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/test-all`, {
      method: "POST",
      headers,
      body: JSON.stringify({ claimIds: [hyp2Id, hyp3Id] }),
    });
    assert.equal(testAllRes.status, 202);
    const afterTestAll = await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      return st.activeRuns.length === 0 ? st : undefined;
    });

    const hyp2After = afterTestAll.evaluated.claims.find((c) => c.claim.id === hyp2Id)!.claim;
    assert.equal(hyp2After.plannedTests?.length, 1, "Run all must keep unexecuted/failed plannedTests intact");
    assert.equal(hyp2After.plannedTests![0]!.role, "control");
    assert.match(hyp2After.plannedTests![0]!.text, /FAIL_CONTROL_TEST/);

    const hyp3After = afterTestAll.evaluated.claims.find((c) => c.claim.id === hyp3Id)!.claim;
    assert.equal(
      hyp3After.needsData,
      "72h post-treatment proteomics measurements across sites",
      "Run all must preserve proposedNeedsData when worker reports files cannot test the hypothesis",
    );
  } finally {
    await env.cleanup();
  }
});

test("Audit Bug #4 & #6: accurate directFetchable heuristics, recommendations/:id/add 409 lock, and improved Focus/needsData scrubbing", async () => {
  // 1. Unit checks for isLikelyDirectFetchableUrl (Bug #4).
  assert.equal(isLikelyDirectFetchableUrl("https://arxiv.org/pdf/2501.01234.pdf", "paper"), true);
  assert.equal(isLikelyDirectFetchableUrl("https://arxiv.org/abs/2501.01234", "paper"), true);
  assert.equal(isLikelyDirectFetchableUrl("https://www.biorxiv.org/content/10.1101/2025.01.01.123456v1", "paper"), true);
  assert.equal(isLikelyDirectFetchableUrl("https://pmc.ncbi.nlm.nih.gov/articles/PMC1234567/", "paper"), true);
  assert.equal(isLikelyDirectFetchableUrl("https://doi.org/10.1038/s41586-025-00001-x", "paper"), true);
  assert.equal(isLikelyDirectFetchableUrl("https://www.nature.com/articles/s41586-025-00001-x", "paper"), false);
  assert.equal(isLikelyDirectFetchableUrl("https://example.org/supplement.xlsx", "paper"), false);
  assert.equal(isLikelyDirectFetchableUrl("https://example.org/archive.zip", "paper"), false);

  assert.equal(isLikelyDirectFetchableUrl("https://raw.githubusercontent.com/org/repo/main/data.csv", "table"), true);
  assert.equal(isLikelyDirectFetchableUrl("https://zenodo.org/records/12345/files/cohort.tsv?download=1", "table"), true);
  assert.equal(isLikelyDirectFetchableUrl("https://www.ncbi.nlm.nih.gov/geo/query/acc.cgi?acc=GSE99999", "table"), false);
  assert.equal(isLikelyDirectFetchableUrl("https://zenodo.org/records/12345", "table"), false);
  assert.equal(isLikelyDirectFetchableUrl("https://figshare.com/articles/dataset/12345", "table"), false);
  assert.equal(isLikelyDirectFetchableUrl("https://github.com/org/repo", "table"), false);
  assert.equal(isLikelyDirectFetchableUrl("https://example.org/data.csv.gz", "table"), false);
  assert.equal(isLikelyDirectFetchableUrl("https://example.org/table.xlsx", "table"), false);

  // 2. Unit checks for improved scrubbing (Bug #6): short English columns allowed, filenames/stems & technical columns scrubbed!
  const mockSources = [
    {
      name: "cohort_alpha.csv",
      sizeBytes: 100,
      kind: "csv" as const,
      columns: ["id", "age", "sex", "site", "type", "value", "sample_id", "patientAge", "expressionScore"],
    },
  ];
  const scrubbed = scrubFocusNotesForWebSearch(
    [
      { id: "g-1", text: "Stratify by age, sex, and site across clinical cohorts", createdAt: "2026-01-01T00:00:00Z" },
      { id: "g-2", text: "Check outliers in cohort_alpha.csv", createdAt: "2026-01-01T00:00:00Z" },
      { id: "g-3", text: "Drop cohort_alpha duplicates", createdAt: "2026-01-01T00:00:00Z" },
      { id: "g-4", text: "Deduplicate by sample_id", createdAt: "2026-01-01T00:00:00Z" },
      { id: "g-5", text: "Adjust for patientAge covariate", createdAt: "2026-01-01T00:00:00Z" },
      { id: "g-6", text: "Filter on expressionScore > 5", createdAt: "2026-01-01T00:00:00Z" },
    ],
    mockSources,
  );
  assert.deepEqual(scrubbed, ["Stratify by age, sex, and site across clinical cohorts"]);
  assert.equal(scrubTextForWebSearch("Need longitudinal age and sex matched controls", mockSources), "Need longitudinal age and sex matched controls");
  assert.equal(scrubTextForWebSearch("Check missing sample_id records", mockSources), undefined);
  assert.equal(scrubTextForWebSearch("Compare against cohort_alpha baseline", mockSources), undefined);

  // 3. End-to-end: recommendOnly persists accurate directFetchable AND POST /recommendations/:id/add returns 409 during active run!
  let gateAsk = false;
  let releaseAsk: (() => void) | undefined;
  let markAskEntered: (() => void) | undefined;

  const { program } = makeScriptedAgentProgram("FakeBug4And6", async (request, stagingDir) => {
    await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
    if (request.instruction.includes("You are the Research Orchestrator")) {
      await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify({ singleWorker: true }), "utf-8");
      return;
    }
    if (request.webAccess === true) {
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          fetch: [
            {
              id: "cand-pdf",
              kind: "paper",
              url: "https://arxiv.org/pdf/2501.00001.pdf",
              title: "Direct arXiv PDF",
              reason: "Open-access preprint.",
            },
            {
              id: "cand-geo",
              kind: "table",
              url: "https://www.ncbi.nlm.nih.gov/geo/query/acc.cgi?acc=GSE12345",
              title: "GEO Repository Page",
              reason: "Repository landing page.",
            },
          ],
        }),
        "utf-8",
      );
      return;
    }
    if (gateAsk) {
      gateAsk = false;
      markAskEntered?.();
      await new Promise<void>((resolve) => {
        releaseAsk = resolve;
      });
    }
    await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify({ checks: [], changes: [] }), "utf-8");
  });

  const env = await startTestServer(program);
  try {
    const csvFile = path.join(env.tmpDir, "assay.csv");
    await writeFile(csvFile, ASSAY_CSV, "utf-8");
    const headers = { "Content-Type": "application/json", "X-Deep-Dive-Token": env.token };

    const createRes = await fetch(`${env.baseUrl}/api/v2/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "Recommendations Fetchable & Lock",
        question: "Does treatment raise assay values?",
        sourcePaths: [csvFile],
        startIntake: false,
      }),
    });
    const projectId = ((await createRes.json()) as V2ProjectStateResponse).evaluated.project.id;

    const enableWebRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/search-settings`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ allowWebSearch: true }),
    });
    assert.equal(enableWebRes.status, 200);

    const searchRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/search`, {
      method: "POST",
      headers,
      body: JSON.stringify({ recommendOnly: true, kind: "any" }),
    });
    assert.equal(searchRes.status, 202);
    const afterSearch = await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      return st.activeRuns.length === 0 && (st.recommendedSources?.length ?? 0) === 2 ? st : undefined;
    });

    const pdfRec = afterSearch.recommendedSources!.find((r) => r.title === "Direct arXiv PDF");
    const geoRec = afterSearch.recommendedSources!.find((r) => r.title === "GEO Repository Page");
    assert.equal(pdfRec?.directFetchable, true, "Direct arXiv PDF must be directFetchable: true");
    assert.equal(geoRec?.directFetchable, false, "GEO landing page must be directFetchable: false");

    // Start a gated ask run and verify POST /recommendations/:recId/add is non-blocking (never 409)!
    gateAsk = true;
    const entered = new Promise<void>((resolve) => {
      markAskEntered = resolve;
    });
    const askRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "Hold run lock" }),
    });
    assert.equal(askRes.status, 202);
    await entered;

    const recAddDuringRun = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/recommendations/${pdfRec!.id}/add`, {
      method: "POST",
      headers,
      body: JSON.stringify({ analyze: true }),
    });
    assert.equal(recAddDuringRun.status, 200, "POST /recommendations/:id/add during active run must be non-blocking (200, never 409)");
  } finally {
    releaseAsk?.();
    await env.cleanup();
  }
});

test("Part 2 Multi-Question E2E: POST /questions Q2, cross-question synthesis updating Q1+Q2, staleQuestionAnswerIds, multi-Q export, add-and-run Q3, and structured overview prompt", async () => {
  // 1. Verify structured Source overview instructions in createDirectionPrompt & createIntakePrompt.
  const dummyProject: DraftProject = {
    schemaVersion: 1,
    id: "overview-prompt-check",
    title: "Overview Check",
    question: "",
    scopeNotes: "",
    requireBreakItForReplication: true,
    claims: [],
    checks: {},
    trackedChanges: [],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  const dirPrompt = createDirectionPrompt(dummyProject, [{ name: "assay.csv", sizeBytes: 100, kind: "csv" }], []);
  assert.match(dirPrompt, /ONE crisp lead sentence followed by 2–4 short plain-English bullet lines/);
  const blankIntakePrompt = createIntakePrompt("", "", ["assay.csv"]);
  assert.match(blankIntakePrompt, /ONE crisp lead sentence followed by 2–4 short plain-English bullet lines/);

  // 2. Full Multi-Question E2E across Q1 -> Q2 (with crossLinks + updatedOtherAnswers) -> staleQuestionAnswerIds -> add-and-run Q3!
  let waveNumber = 0;
  let checkSeq = 0;
  const seenWorkerInstructions: string[] = [];

  const { program } = makeScriptedAgentProgram("FakeMultiQuestion", async (request, stagingDir) => {
    await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
    const inst = request.instruction;

    if (inst.includes("You are the Research Orchestrator")) {
      waveNumber += 1;
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          workstreams: [
            { id: `ws-w${waveNumber}-a`, title: `Wave ${waveNumber} primary`, goal: "Primary test.", kind: "data", estimatedSpeed: "fast" },
            { id: `ws-w${waveNumber}-b`, title: `Wave ${waveNumber} site`, goal: "Site test.", kind: "data", estimatedSpeed: "fast" },
          ],
        }),
        "utf-8",
      );
      return;
    }

    if (inst.includes("You are synthesizing the results of a completed parallel investigation wave")) {
      if (inst.includes('"activeQuestionId": "q-1"')) {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            answerSummary: "Q1 initial answer: treatment strongly increases assay values.",
            hypotheses: [],
          }),
          "utf-8",
        );
        return;
      }
      if (inst.includes('"activeQuestionId": "q-2"')) {
        // Cross-link the first Q2 claim back to Q1 AND update Q1's answerSummary in the SAME synthesis pass!
        const q2ClaimMatch = /"id":\s*"(claim-mq-3)"/.exec(inst);
        const crossClaimId = q2ClaimMatch?.[1] ?? "claim-mq-3";
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            answerSummary: "Q2 answer: the treatment effect is consistent across SiteA and SiteB.",
            hypotheses: [],
            crossLinks: [{ claimId: crossClaimId, questionId: "q-1" }],
            updatedOtherAnswers: {
              "q-1": "Q1 updated answer: treatment strongly increases assay values consistently across both sites.",
            },
            questionSuggestion: {
              kind: "new-question",
              text: "Does batch order introduce systematic drift in baseline readings?",
              rationale: "Site replication revealed a distinct overarching batch-drift question.",
            },
          }),
          "utf-8",
        );
        return;
      }
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          answerSummary: "Q3 answer: baseline readings remain stable across batches.",
          hypotheses: [],
        }),
        "utf-8",
      );
      return;
    }

    seenWorkerInstructions.push(inst);
    checkSeq += 1;
    const chkId = `chk-mq-${checkSeq}`;
    const claimId = `claim-mq-${checkSeq}`;
    await writeFile(path.join(stagingDir, "scripts", `${chkId}.py`), FAST_CHECK_SCRIPT, "utf-8");
    await writeFile(
      path.join(stagingDir, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: chkId,
            title: `Check ${checkSeq}`,
            kind: "data",
            role: "primary",
            direction: "same",
            declaredInputs: ["assay.csv"],
            scriptFile: `scripts/${chkId}.py`,
            params: { input_csv: "assay.csv" },
            targetClaimIds: [claimId],
          },
        ],
        changes: [
          {
            kind: "add-claim",
            claimId,
            proposedText: `Finding ${checkSeq}: treated exceeds vehicle by {{${chkId}:mean_diff}}.`,
            reason: "Assay analysis.",
          },
        ],
      }),
      "utf-8",
    );
  });

  const env = await startTestServer(program);
  try {
    const csvFile = path.join(env.tmpDir, "assay.csv");
    await writeFile(csvFile, ASSAY_CSV, "utf-8");
    const headers = { "Content-Type": "application/json", "X-Deep-Dive-Token": env.token };

    // Wave 1: Create project with Q1 and run intake.
    const createRes = await fetch(`${env.baseUrl}/api/v2/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "Multi-Question Interconnected Study",
        question: "Does treatment raise assay values?",
        sourcePaths: [csvFile],
        startIntake: true,
        skipDirectionGrill: true,
      }),
    });
    assert.equal(createRes.status, 201);
    const projectId = ((await createRes.json()) as V2ProjectStateResponse).evaluated.project.id;

    const afterQ1 = await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      return st.activeRuns.length === 0 && st.answerSummary?.includes("Q1 initial answer") ? st : undefined;
    });
    assert.equal(afterQ1.questions?.length, 1);
    assert.equal(afterQ1.questions![0]!.id, "q-1");
    assert.deepEqual(afterQ1.staleQuestionAnswerIds, []);

    // Wave 2: POST /questions adds Q2 and runs intake scoped to Q2 (taking Undo snapshot before adding Q2).
    const addQ2Res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/questions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "Does the treatment effect generalize across sites?" }),
    });
    assert.equal(addQ2Res.status, 202);

    const afterQ2 = await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      return st.activeRuns.length === 0 && (st.questions?.find((q) => q.id === "q-2")?.answerSummary?.length ?? 0) > 0
        ? st
        : undefined;
    });

    // Q2 workers saw Q1 in otherQuestions and already-verified findings/checks!
    const q2WorkerInst = seenWorkerInstructions.find((s) => s.includes('"activeQuestionId": "q-2"'));
    assert.ok(q2WorkerInst, "Expected Q2 workers to receive activeQuestionId q-2");
    assert.match(q2WorkerInst, /"otherQuestions"/);
    assert.match(q2WorkerInst, /"existingFindings"/);
    assert.match(q2WorkerInst, /"reusableChecks"/);

    // Synthesis cross-linked claim-mq-3 to BOTH q-2 AND q-1, and updated BOTH answers in one pass!
    const q1AfterQ2 = afterQ2.questions!.find((q) => q.id === "q-1")!;
    const q2AfterQ2 = afterQ2.questions!.find((q) => q.id === "q-2")!;
    assert.equal(
      q1AfterQ2.answerSummary,
      "Q1 updated answer: treatment strongly increases assay values consistently across both sites.",
    );
    assert.equal(afterQ2.answerSummary, q1AfterQ2.answerSummary, "Top-level answerSummary mirrors Q1");
    assert.equal(
      q2AfterQ2.answerSummary,
      "Q2 answer: the treatment effect is consistent across SiteA and SiteB.",
    );
    assert.deepEqual(afterQ2.staleQuestionAnswerIds, [], "Freshly updated Q1 & Q2 answers should not be stale");

    const sharedClaim = afterQ2.evaluated.claims.find((c) => c.claim.id === "claim-mq-3")!.claim;
    assert.deepEqual(
      [...(sharedClaim.questionIds ?? [])].sort(),
      ["q-1", "q-2"],
      "Cross-linked finding must belong to both q-1 and q-2",
    );

    // Multi-question Markdown & HTML export renders both Questions, prints shared Finding once under primary Q2, and cross-references under Q1!
    const md = renderDraftMarkdown(afterQ2.evaluated);
    assert.match(md, /## Questions/);
    assert.match(md, /### Q1: Does treatment raise assay values\?/);
    assert.match(md, /### Q2: Does the treatment effect generalize across sites\?/);
    assert.match(md, /Cross-linked findings/);
    const fullHeadingMatches = md.match(/#### claim-mq-3 —/g) ?? [];
    assert.equal(fullHeadingMatches.length, 1, "Shared finding full block must be printed only once");
    const html = renderDraftHtml(afterQ2.evaluated);
    assert.match(html, /data-question-id="q-1"/);
    assert.match(html, /data-question-id="q-2"/);
    assert.match(html, /Cross-linked findings:/);

    // Adding a new Finding linked to Q1 shifts Q1's answerBasis -> staleQuestionAnswerIds flags "q-1" (and NOT "q-2")!
    const addQ1ClaimRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/claims`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "Additional Q1 observation", questionId: "q-1" }),
    });
    assert.equal(addQ1ClaimRes.status, 201);
    const afterStaleTrigger = (await addQ1ClaimRes.json()) as V2ProjectStateResponse;
    assert.deepEqual(
      afterStaleTrigger.staleQuestionAnswerIds,
      ["q-1"],
      "Adding a claim under Q1 must mark Q1 answerSummary stale while leaving Q2 fresh",
    );

    // Wave 3: questionSuggestion (kind: "new-question") -> POST /question-suggestion { action: "add-and-run", suggestionId } creates Q3 & launches intake!
    assert.equal(afterStaleTrigger.questionSuggestion?.kind, "new-question");
    const addAndRunRes = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/question-suggestion`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        action: "add-and-run",
        suggestionId: afterStaleTrigger.questionSuggestion!.id,
      }),
    });
    assert.equal(addAndRunRes.status, 202);

    const afterQ3 = await waitFor(async () => {
      const res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}`, { headers });
      const st = (await res.json()) as V2ProjectStateResponse;
      return st.activeRuns.length === 0 && (st.questions?.find((q) => q.id === "q-3")?.answerSummary?.length ?? 0) > 0
        ? st
        : undefined;
    });
    assert.equal(afterQ3.questions?.length, 3);
    assert.equal(afterQ3.questions![2]!.id, "q-3");
    assert.equal(afterQ3.questions![2]!.text, "Does batch order introduce systematic drift in baseline readings?");
    assert.equal(afterQ3.questionSuggestion, undefined);

    // PATCH /questions/q-2 edits Q2 text cleanly without touching Q1!
    const editQ2Res = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/questions/q-2`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ text: "Does the treatment effect hold consistently across clinical sites?" }),
    });
    assert.equal(editQ2Res.status, 200);
    const afterEditQ2 = (await editQ2Res.json()) as V2ProjectStateResponse;
    assert.equal(
      afterEditQ2.questions?.find((q) => q.id === "q-2")?.text,
      "Does the treatment effect hold consistently across clinical sites?",
    );
    assert.equal(afterEditQ2.questions?.find((q) => q.id === "q-1")?.text, "Does treatment raise assay values?");
  } finally {
    await env.cleanup();
  }
});

test("Track B regressions: planned-test role enforcement, concurrent planned-test edit protection, non-PDF passage verification, and search-brief scrubbing", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-trackb-orch-"));
  const cacheDir = path.join(root, "cache");
  await mkdir(cacheDir, { recursive: true });

  try {
    const now = "2026-12-20T00:00:00.000Z";
    const projectDir = path.join(root, "proj-trackb");
    await createProjectFolder(projectDir, {
      id: "proj-trackb",
      title: "Track B Orchestrator Regressions",
      question: "In assay.csv does sample_id shift value by 42.5% (p = 0.001)?",
      scopeNotes: "",
    });
    await writeFile(path.join(projectDir, "sources", "assay.csv"), ASSAY_CSV, "utf-8");
    await writeFile(
      path.join(projectDir, "sources", "notes.txt"),
      "Independent protocol notes: vehicle wells remained stable across both SiteA and SiteB with zero baseline drift.\n",
      "utf-8",
    );

    const baseProject = await readProject(projectDir);
    await writeProject(projectDir, {
      ...baseProject,
      questions: [
        {
          id: "q-1",
          text: "In assay.csv does sample_id shift value by 42.5% (p = 0.001)?",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "q-2",
          text: "Does site stratification hold in independent cohorts?",
          createdAt: now,
          updatedAt: now,
        },
      ],
      claims: [
        {
          id: "hyp-ctrl-and-edit",
          text: "Treatment increases assay values independently of site.",
          evidence: [],
          questionIds: ["q-1"],
          plannedTests: [
            { id: "pt-ctrl", text: "Run negative control check on vehicle wells", role: "control" },
            { id: "pt-edited", text: "Original planned primary test text", role: "primary" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    // 1 & 2: Planned-test role enforcement (control never downgraded to primary) + concurrent edit protection!
    let editedDuringRun = false;
    const { program } = makeScriptedAgentProgram("TrackBFake", async (request, stagingDir) => {
      await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
      // Match the worker's own run directory (sibling workstream descriptions appear in every worker prompt).
      if (stagingDir.includes("worker-pt-ctrl-")) {
        // Worker deliberately emits WRONG role ("primary") via targetLinks and rawCheck.role!
        await writeFile(path.join(stagingDir, "scripts", "chk-ctrl.py"), FAST_CHECK_SCRIPT, "utf-8");
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-ctrl",
                kind: "data",
                title: "Negative control on vehicle wells",
                role: "primary",
                targetLinks: [{ claimId: "hyp-ctrl-and-edit", role: "primary" }],
                declaredInputs: ["assay.csv"],
                scriptFile: "scripts/chk-ctrl.py",
                params: { input_csv: "assay.csv" },
              },
            ],
            changes: [],
          }),
          "utf-8",
        );
        return;
      }

      if (stagingDir.includes("worker-pt-edited-")) {
        // Simulate scientist editing pt-edited's text on disk under the project lock WHILE the worker is still running!
        if (!editedDuringRun) {
          editedDuringRun = true;
          await withProjectLock(projectDir, async () => {
            const liveProj = await readProject(projectDir);
            const updatedClaims = liveProj.claims.map((c) =>
              c.id === "hyp-ctrl-and-edit"
                ? {
                    ...c,
                    plannedTests: (c.plannedTests ?? []).map((pt) =>
                      pt.id === "pt-edited"
                        ? { ...pt, text: "Scientist-edited planned test text (must survive!)" }
                        : pt,
                    ),
                  }
                : c,
            );
            await writeProject(projectDir, { ...liveProj, claims: updatedClaims });
          });
        }
        await writeFile(path.join(stagingDir, "scripts", "chk-old-primary.py"), FAST_CHECK_SCRIPT, "utf-8");
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-old-primary",
                kind: "data",
                title: "Primary test from pre-edit snapshot",
                role: "primary",
                targetClaimIds: ["hyp-ctrl-and-edit"],
                declaredInputs: ["assay.csv"],
                scriptFile: "scripts/chk-old-primary.py",
                params: { input_csv: "assay.csv" },
              },
            ],
            changes: [],
          }),
          "utf-8",
        );
        return;
      }

      // Synthesis turn or Turn A search:
      if (request.webAccess === true) {
        await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify({ fetch: [] }), "utf-8");
        return;
      }
      await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify({ checks: [], changes: [] }), "utf-8");
    });

    const runner = new V2AgentRunner({
      agentPrograms: [program],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
    });

    const launchedAsk = await runner.startOrchestratedAskRun(
      "proj-trackb",
      projectDir,
      "Run planned tests for hyp-ctrl-and-edit",
      { claimId: "hyp-ctrl-and-edit" },
    );
    const askOutcome = await launchedAsk.done;
    assert.equal(askOutcome.error, undefined);

    const afterAsk = await readProject(projectDir);
    const hypAfter = afterAsk.claims.find((c) => c.id === "hyp-ctrl-and-edit");
    assert.ok(hypAfter);

    // Role enforcement: pt-ctrl's check MUST be enforced as "control" on BOTH check.role and claim.evidence[].role!
    const ctrlLink = hypAfter.evidence.find((e) => e.checkId.includes("chk-ctrl"));
    assert.ok(ctrlLink, "Expected negative control check to be linked to hyp-ctrl-and-edit");
    assert.equal(ctrlLink.role, "control", "Planned control test must NEVER slip through as primary");
    assert.equal(afterAsk.checks[ctrlLink.checkId]?.role, "control");

    // pt-ctrl (unchanged text) MUST be removed; pt-edited (edited concurrently by scientist) MUST survive!
    const remainingIds = (hypAfter.plannedTests ?? []).map((pt) => pt.id);
    assert.ok(!remainingIds.includes("pt-ctrl"), "Unedited completed planned test pt-ctrl must be removed");
    assert.ok(remainingIds.includes("pt-edited"), "Concurrently edited planned test pt-edited must NEVER be deleted");
    assert.equal(
      hypAfter.plannedTests?.find((pt) => pt.id === "pt-edited")?.text,
      "Scientist-edited planned test text (must survive!)",
    );

    // 3. Non-PDF passage verification (H4): checks real text on disk!
    const passageStaging = path.join(root, "staging-non-pdf");
    await mkdir(passageStaging, { recursive: true });
    await writeFile(
      path.join(passageStaging, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-txt-valid",
            kind: "passage",
            title: "Verified notes.txt quote",
            role: "context",
            targetClaimIds: ["hyp-ctrl-and-edit"],
            verdict: "supports",
            summary: "Notes confirm zero baseline drift.",
            passage: {
              sourceFile: "notes.txt",
              page: 1,
              quote: "vehicle wells remained stable across both SiteA and SiteB with zero baseline drift.",
            },
          },
          {
            id: "chk-txt-fake",
            kind: "passage",
            title: "Fabricated notes.txt quote",
            role: "context",
            targetClaimIds: ["hyp-ctrl-and-edit"],
            verdict: "supports",
            summary: "Notes claim 99% toxicity.",
            passage: {
              sourceFile: "notes.txt",
              page: 1,
              quote: "Compound caused 99 percent catastrophic toxicity in every cohort.",
            },
          },
        ],
        changes: [],
      }),
      "utf-8",
    );
    const passageIngest = await ingestAgentProposal(
      projectDir,
      "run-non-pdf",
      { actor: "agent", agentProgram: "TrackBFake", model: "fake-1" },
      { stagingDir: passageStaging },
    );
    const validCheck = passageIngest.after.project.checks["chk-txt-valid"];
    const fakeCheck = passageIngest.after.project.checks["chk-txt-fake"];
    assert.equal(validCheck?.verdict, "supports", "Exact non-PDF text passage on disk must verify as supports");
    assert.equal(fakeCheck?.verdict, "inconclusive", "Fabricated non-PDF text passage must be downgraded to inconclusive");
    assert.match(fakeCheck?.summary ?? "", /\(unverified passage\)$/);

    // 4. Search discovery brief scrubbing (question, query, priorAttempts) + questionId threading!
    await recordSearchAttempt(projectDir, {
      query: "Check assay.csv sample_id effect 42.5%",
      kind: "papers",
      foundCount: 0,
      keptCount: 0,
      note: "Failed on sample_id column",
    });

    let capturedSearchBrief: Record<string, unknown> | undefined;
    const { program: searchInspectProgram } = makeScriptedAgentProgram("SearchInspectFake", async (req, stagingDir) => {
      if (req.webAccess === true) {
        capturedSearchBrief = JSON.parse(await readFile(path.join(req.boardFolder, "search-brief.json"), "utf-8")) as Record<string, unknown>;
        await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify({ fetch: [] }), "utf-8");
      }
    });
    const searchRunner = new V2AgentRunner({
      agentPrograms: [searchInspectProgram],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
    });
    const launchedSearch = await searchRunner.startSearchRun("proj-trackb", projectDir, {
      query: "Treatment increases assay values independently of site. (p = 0.001, 42.5%)",
      kind: "papers",
    });
    await launchedSearch.done;

    assert.ok(capturedSearchBrief, "Expected Turn A to receive search-brief.json");
    const briefSerialized = JSON.stringify(capturedSearchBrief);
    assert.doesNotMatch(briefSerialized, /assay\.csv/i, "search-brief.json must never leak uploaded filename");
    assert.doesNotMatch(briefSerialized, /sample_id/i, "search-brief.json must never leak technical column name");
    assert.doesNotMatch(briefSerialized, /42\.5%/, "search-brief.json must never leak unpublished percentage measurements");
    assert.doesNotMatch(briefSerialized, /p\s*=\s*0\.001/i, "search-brief.json must never leak raw p-values");
    assert.equal(capturedSearchBrief.query, undefined, "Rendered finding / measured numeric query must be scrubbed out");

    await runner.close();
    await searchRunner.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Round 2 Track R2-B: scrubbing precision, alphabetic passage boundaries, streaming CSV counts/profiles, Web OFF races, planned-test guards, and synthesis concurrency + single robustness flag", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-r2b-"));
  const projectDir = path.join(root, "proj-r2b");
  const cacheDir = path.join(root, "cache");
  try {
    await mkdir(path.join(projectDir, "sources"), { recursive: true });

    // 1. Fable #2 + Astra #3 + Astra #4: redactQuestion preserves ordinary 8+ char English words while scrubbing technical cols, leading decimals, thousands, and local paths.
    const sourcesForScrub = [
      {
        name: "assay_cohort.csv",
        sizeBytes: 512,
        kind: "csv" as const,
        columns: ["treatment", "survival", "expression", "patient_id", "batchCode"],
      },
    ];
    const scrubbedQ = scrubQuestionForWebSearch(
      "Does treatment improve survival and expression across patient_id in /Users/foo/bar.csv with p = .003 and n = 12,345?",
      sourcesForScrub,
    );
    assert.match(scrubbedQ, /\btreatment\b/i, "Ordinary English column word 'treatment' must not be redacted");
    assert.match(scrubbedQ, /\bsurvival\b/i, "Ordinary English column word 'survival' must not be redacted");
    assert.match(scrubbedQ, /\bexpression\b/i, "Ordinary English column word 'expression' must not be redacted");
    assert.doesNotMatch(scrubbedQ, /patient_id/i, "Technical snake_case column must be redacted");
    assert.doesNotMatch(scrubbedQ, /\/Users\/foo\/bar\.csv/i, "Local absolute path must be redacted");
    assert.doesNotMatch(scrubbedQ, /\.003/, "Leading decimal p-value must be redacted");
    assert.doesNotMatch(scrubbedQ, /12,345/, "Thousands-grouped count must be redacted");

    const focusNotes = scrubFocusNotesForWebSearch(
      [
        { id: "g1", text: "Compare treatment, survival, and expression outcomes across studies", createdAt: "2026-01-01T00:00:00Z" },
        { id: "g2", text: "Filter p = .003 hits", createdAt: "2026-01-01T00:00:00Z" },
        { id: "g3", text: "Cohort size is 12,345 subjects", createdAt: "2026-01-01T00:00:00Z" },
        { id: "g4", text: "Threshold .05 cutoff", createdAt: "2026-01-01T00:00:00Z" },
        { id: "g5", text: "Check /Users/alice/private/data.csv", createdAt: "2026-01-01T00:00:00Z" },
        { id: "g6", text: "Check C:\\lab\\cohort\\table.csv", createdAt: "2026-01-01T00:00:00Z" },
      ],
      sourcesForScrub,
    );
    assert.deepEqual(focusNotes, ["Compare treatment, survival, and expression outcomes across studies"]);
    assert.equal(scrubTextForWebSearch("p = .003 significant", sourcesForScrub), undefined);
    assert.equal(scrubTextForWebSearch("n = 12,345 samples", sourcesForScrub), undefined);
    assert.equal(scrubTextForWebSearch("File at /home/alice/secret.csv", sourcesForScrub), undefined);

    // 2. Astra #13: alphabetic word boundaries in includesWithNumericBoundaries & verifyTextPassage.
    assert.equal(
      includesWithNumericBoundaries("the therapy was ineffective in patients.", "effective in patients"),
      false,
      "Alphabetic quote start must not match mid-word inside 'ineffective'",
    );
    assert.equal(
      includesWithNumericBoundaries("the therapy was effective in patients_v2.", "effective in patients"),
      false,
      "Alphabetic quote end must not match mid-identifier inside 'patients_v2'",
    );
    assert.equal(
      includesWithNumericBoundaries("the therapy was effective in patients.", "effective in patients"),
      true,
    );

    // 3. Fable #1 + Astra #7 + Fable #6: inspectSourcesQuick keeps exact row counts > 64 KiB, and streaming profiler scans ALL rows & marks distinctCapped.
    const largeRows: string[] = ["sample_id,condition,site,value"];
    for (let i = 0; i < 2000; i += 1) {
      largeRows.push(`SAMPLE_${String(i).padStart(5, "0")},vehicle,SiteA,${(10 + (i % 5) * 0.1).toFixed(2)}`);
    }
    for (let i = 2000; i < 2500; i += 1) {
      largeRows.push(`SAMPLE_${String(i).padStart(5, "0")},treated,SiteB,${(18 + (i % 5) * 0.1).toFixed(2)}`);
    }
    const largeCsvPath = path.join(projectDir, "sources", "large_sorted.csv");
    await writeFile(largeCsvPath, `${largeRows.join("\n")}\n`, "utf-8");
    const quickSources = await inspectSourcesQuick(projectDir);
    const largeInfo = quickSources.find((s) => s.name === "large_sorted.csv");
    assert.ok(largeInfo && largeInfo.sizeBytes > 64 * 1024, "Fixture CSV should exceed 64 KiB");
    assert.equal(
      largeInfo.summary,
      "CSV · 2500 rows · 4 cols",
      "inspectSourcesQuick must stream and cache exact row counts up to 64 MiB",
    );

    const streamedProfile = await profileCsvFileStreaming(largeCsvPath, "large_sorted.csv", ",", { distinctCap: 256 });
    assert.equal(streamedProfile.rowCount, 2500);
    const condCol = streamedProfile.columns.find((c) => c.name === "condition");
    const idCol = streamedProfile.columns.find((c) => c.name === "sample_id");
    assert.deepEqual(condCol?.distinctValues?.slice().sort(), ["treated", "vehicle"]);
    assert.equal(idCol?.distinctCapped, true, "High-cardinality column must set distinctCapped: true");
    validateCheckDesignAgainstCsv(
      {
        input_csv: "large_sorted.csv",
        value_column: "value",
        unit_column: "sample_id",
        group_columns: ["site"],
        comparison: {
          kind: "two-group",
          condition_column: "condition",
          group_a: "vehicle",
          group_b: "treated",
        },
      },
      streamedProfile,
    );

    // 4. Create project with text source + hypothesis with planned test to verify Astra #13, #17, #1, #2, #4, #18, #19.
    await writeFile(
      path.join(projectDir, "sources", "notes.txt"),
      "In the pilot cohort, the therapy was ineffective in patients receiving standard dosing.\n",
      "utf-8",
    );
    await writeFile(path.join(projectDir, "sources", "assay.csv"), ASSAY_CSV, "utf-8");

    await createProjectFolder(projectDir, {
      id: "proj-r2b",
      title: "R2B Verification",
      question: "Does treatment improve survival in assay?",
      claims: [
        {
          id: "hyp-unverified-pt",
          text: "Treatment is effective in patients receiving standard dosing.",
          evidence: [],
          plannedTests: [{ id: "pt-keep", text: "Verify clinical efficacy in notes.txt", role: "primary" }],
          authoredBy: { actor: "agent", agentProgram: "FakeA", model: "a-1" },
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "hyp-concurrent-pt",
          text: "Site stratification explains assay variance.",
          evidence: [],
          authoredBy: { actor: "agent", agentProgram: "FakeA", model: "a-1" },
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });

    // 4a. Astra #13 + #17: unverified passage ("effective in patients" vs "ineffective in patients") MUST NOT remove planned test!
    const { program: unverifiedPassProgram } = makeScriptedAgentProgram("UnverifiedPassageProg", async (_req, stagingDir) => {
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: "chk-unver-pass",
              kind: "passage",
              title: "Misquoted efficacy",
              role: "primary",
              targetClaimIds: ["hyp-unverified-pt"],
              verdict: "supports",
              summary: "Notes say effective in patients.",
              passage: {
                sourceFile: "notes.txt",
                page: 1,
                quote: "effective in patients",
              },
            },
          ],
          changes: [],
        }),
        "utf-8",
      );
    });
    const runnerUnver = new V2AgentRunner({
      agentPrograms: [unverifiedPassProgram],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
    });
    const runUnver = await runnerUnver.startOrchestratedAskRun("proj-r2b", projectDir, "Test planned test", {
      claimId: "hyp-unverified-pt",
    });
    await runUnver.done;
    const afterUnver = await readProject(projectDir);
    const hypAfterUnver = afterUnver.claims.find((c) => c.id === "hyp-unverified-pt");
    assert.equal(hypAfterUnver?.plannedTests?.length, 1, "Unverified passage must NOT delete the planned test");
    assert.equal(hypAfterUnver?.plannedTests?.[0]?.id, "pt-keep");
    const addedPassageCheck = Object.values(afterUnver.checks).find((chk) => chk.id.includes("chk-unver-pass"));
    assert.equal(addedPassageCheck?.verdict, "inconclusive", "Mid-word quote match must be rejected and downgraded");
    assert.match(addedPassageCheck?.summary ?? "", /\(unverified passage\)$/);
    await runnerUnver.close();

    // 4b. Astra #17: concurrently added scientist plannedTests during planner turn must be preserved!
    const { program: concurrentPtProgram } = makeScriptedAgentProgram("ConcurrentPtProg", async (req, stagingDir) => {
      if (req.instruction.includes("You are the Research Orchestrator")) {
        // Simulate scientist concurrently adding a planned test while planner runs.
        await withProjectLock(projectDir, async () => {
          const cur = await readProject(projectDir);
          const next = {
            ...cur,
            claims: cur.claims.map((c) =>
              c.id === "hyp-concurrent-pt"
                ? { ...c, plannedTests: [{ id: "pt-scientist", text: "Scientist custom control test", role: "control" as const }] }
                : c,
            ),
          };
          await writeProject(projectDir, next);
        });
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            workstreams: [
              { id: "ws-1", title: "Planner test 1", goal: "Planner generated test 1", kind: "data", estimatedSpeed: "fast", role: "primary" },
              { id: "ws-2", title: "Planner test 2", goal: "Planner generated test 2", kind: "data", estimatedSpeed: "fast", role: "control" },
            ],
          }),
          "utf-8",
        );
        return;
      }
      await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify({ checks: [], changes: [] }), "utf-8");
    });
    const runnerConcPt = new V2AgentRunner({
      agentPrograms: [concurrentPtProgram],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
    });
    const concPtLaunch = await runnerConcPt.startOrchestratedAskRun("proj-r2b", projectDir, "Test site variance", {
      claimId: "hyp-concurrent-pt",
    });
    await concPtLaunch.done;
    const afterConcPt = await readProject(projectDir);
    const hypConcAfter = afterConcPt.claims.find((c) => c.id === "hyp-concurrent-pt");
    assert.deepEqual(
      hypConcAfter?.plannedTests?.map((pt) => pt.id),
      ["pt-scientist"],
      "Concurrently added scientist plannedTests must not be overwritten by planner output",
    );
    await runnerConcPt.close();

    // 4c. Astra #1: startBreakItRun uses options.fallbackChoice when requestedChoice is omitted.
    let usedBreakItProgram = "";
    const { program: progAlpha } = makeScriptedAgentProgram("AlphaProg", async (_req, stagingDir) => {
      usedBreakItProgram = "AlphaProg";
      await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify({ checks: [], changes: [] }), "utf-8");
    });
    const { program: progBeta } = makeScriptedAgentProgram("BetaProg", async (_req, stagingDir) => {
      usedBreakItProgram = "BetaProg";
      await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify({ checks: [], changes: [] }), "utf-8");
    });
    const runnerBreakIt = new V2AgentRunner({
      agentPrograms: [progAlpha, progBeta],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
    });
    const biRun = await runnerBreakIt.startBreakItRun("proj-r2b", projectDir, "hyp-unverified-pt", undefined, {
      parallel: false,
      fallbackChoice: { agentProgram: "BetaProg", model: "BetaProg-model" },
    });
    const biOutcome = await biRun.done;
    assert.equal(usedBreakItProgram, "BetaProg");
    assert.equal(biOutcome.agentProgram, "BetaProg");
    await runnerBreakIt.close();

    // 4d. Astra #2 & #4: startSearchRun aborts cleanly when Web is toggled OFF mid-run (before repair/download) AND persists scrubbed query in search-log.json.
    await setAllowWebSearch(projectDir, true);
    let downloadCalled = false;
    const { program: webToggleProg } = makeScriptedAgentProgram("WebToggleProg", async (req, stagingDir) => {
      if (req.webAccess === true) {
        // User turns Web OFF during Turn A discovery before download starts!
        await setAllowWebSearch(projectDir, false);
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            fetch: [
              {
                id: "cand-1",
                kind: "paper",
                url: "https://arxiv.org/pdf/2501.00001.pdf",
                title: "Candidate paper",
                reason: "Test",
              },
            ],
          }),
          "utf-8",
        );
      }
    });
    const runnerWebRace = new V2AgentRunner({
      agentPrograms: [webToggleProg],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
    });
    const raceSearch = await runnerWebRace.startSearchRun("proj-r2b", projectDir, {
      query: "Check /Users/foo/bar.csv patient_id p = .003",
      kind: "papers",
      requirePersistedWebSearch: true,
      downloadPaperFn: async () => {
        downloadCalled = true;
        throw new Error("Should not download when Web was toggled OFF mid-run");
      },
    });
    const raceOutcome = await raceSearch.done;
    assert.equal(raceOutcome.stopped, true, "Turning Web OFF mid-discovery must stop search cleanly before download");
    assert.equal(downloadCalled, false, "Download must NOT run after Web was toggled OFF");
    await runnerWebRace.close();

    // Verify search-log.json persists scrubbed query (never raw filename / path / measurement).
    const { program: scrubbedLogProg } = makeScriptedAgentProgram("ScrubLogProg", async (_req, stagingDir) => {
      await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify({ fetch: [] }), "utf-8");
    });
    const runnerScrubLog = new V2AgentRunner({
      agentPrograms: [scrubbedLogProg],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
    });
    const logSearch = await runnerScrubLog.startSearchRun("proj-r2b", projectDir, {
      query: "Check assay.csv patient_id p = .003 at /Users/foo/bar.csv",
      kind: "papers",
    });
    await logSearch.done;
    const savedSearchState = await readSearchState(projectDir);
    const lastAttempt = savedSearchState.attempts.at(-1);
    assert.ok(lastAttempt, "Expected search attempt to be recorded");
    assert.doesNotMatch(lastAttempt.query, /assay\.csv|patient_id|\.003|\/Users\/foo/i, "search-log.json must store scrubbed query only");
    await runnerScrubLog.close();

    // 4e. Astra #18 & #19 + Fable #4: startOrchestratedIntakeRun sets ranPreSynthesisRobustness: true AND synthesis stamps inputBasis when claims change concurrently!
    const waveDir = path.join(root, "proj-wave");
    await mkdir(path.join(waveDir, "sources"), { recursive: true });
    await writeFile(path.join(waveDir, "sources", "assay.csv"), ASSAY_CSV, "utf-8");
    await createProjectFolder(waveDir, {
      id: "proj-wave",
      title: "Wave Concurrency",
      question: "Does treatment increase value?",
    });
    const { program: waveProg } = makeScriptedAgentProgram("WaveProg", async (req, stagingDir) => {
      await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
      if (req.instruction.includes("You are the Research Orchestrator")) {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            workstreams: [
              { id: "w1", title: "Worker 1", goal: "Check assay effect", kind: "data", estimatedSpeed: "fast" },
              { id: "w2", title: "Worker 2", goal: "Check site consistency", kind: "data", estimatedSpeed: "fast" },
            ],
          }),
          "utf-8",
        );
        return;
      }
      if (req.instruction.includes("You are synthesizing the results of a completed parallel investigation wave")) {
        // Simulate a concurrent scientist claim edit while synthesis is running!
        await withProjectLock(waveDir, async () => {
          const cur = await readProject(waveDir);
          const next = {
            ...cur,
            claims: [
              ...cur.claims,
              {
                id: "claim-concurrent-scientist",
                text: "Scientist added a concurrent finding during synthesis.",
                evidence: [],
                questionIds: ["q-1"],
                authoredBy: { actor: "scientist" as const },
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
            ],
          };
          await writeProject(waveDir, next);
        });
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            answerSummary: "Treatment raises assay values across sites, though sample size is small.",
          }),
          "utf-8",
        );
        return;
      }
      const isW1 = stagingDir.includes("worker-w1-");
      const cid = isW1 ? "c-w1" : "c-w2";
      const chkid = isW1 ? "chk-w1" : "chk-w2";
      await writeFile(path.join(stagingDir, "scripts", `${chkid}.py`), FAST_CHECK_SCRIPT, "utf-8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: chkid,
              kind: "data",
              title: isW1 ? "Check 1" : "Check 2",
              role: "primary",
              targetClaimIds: [cid],
              declaredInputs: ["assay.csv"],
              scriptFile: `scripts/${chkid}.py`,
              params: { input_csv: "assay.csv" },
            },
          ],
          changes: [
            {
              kind: "add-claim",
              claimId: cid,
              proposedText: isW1
                ? "Treated samples have higher values with delta {{chk-w1:mean_diff}}."
                : "Site-level assay delta is {{chk-w2:mean_diff}}.",
              proposedEvidence: [{ checkId: chkid, role: "primary" }],
              reason: "Worker finding",
            },
          ],
        }),
        "utf-8",
      );
    });
    const python3Bin = findSystemCommand("python3", []);
    assert.ok(python3Bin, "Expected python3 on PATH");
    const waveRunner = new V2AgentRunner({
      agentPrograms: [waveProg],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      pythonCommand: python3Bin,
      sandboxMode: "workspace-only",
    });
    const waveLaunch = await waveRunner.startOrchestratedIntakeRun("proj-wave", waveDir);
    const waveOutcome = await waveLaunch.done;
    assert.equal(
      waveOutcome.ranPreSynthesisRobustness,
      true,
      "startOrchestratedIntakeRun must set ranPreSynthesisRobustness: true when pre-synthesis robustness ran",
    );
    const waveProjAfter = await readProject(waveDir);
    const waveHashesAfter = await readOnDiskCheckHashes(waveDir, waveProjAfter);
    const waveEvalAfter = evaluateProject(waveProjAfter, waveHashesAfter);
    const q1After = waveProjAfter.questions?.find((q) => q.id === "q-1");
    assert.ok(q1After?.answerSummary && q1After.answerBasis, "Expected synthesis to write answerSummary and answerBasis");
    assert.notEqual(
      q1After.answerBasis,
      computeQuestionAnswerBasis(waveEvalAfter, "q-1"),
      "Concurrent claim edit during synthesis must leave answerBasis at pre-synthesis inputBasis so staleQuestionAnswerIds flags it",
    );
    await waveRunner.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Round 3 Track R3-B: quoted/Unicode path & range scrubbing, legacy search-log redaction, multiline 64 KiB CSV & TSV bare quotes, and cross-question synthesis freshness guard", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-r3b-"));
  const projectDir = path.join(root, "proj-r3b");
  const cacheDir = path.join(root, "cache");
  try {
    await mkdir(path.join(projectDir, "sources"), { recursive: true });

    // 1. Astra #3a + Fable M1: Quoted/Unicode/spaced local paths stripped BEFORE filename substitution,
    //    and hyphenated numeric ranges redacted to a fixed point with zero trailing residue.
    const scrubSources = [
      {
        name: "assay.csv",
        sizeBytes: 256,
        kind: "csv" as const,
        columns: ["treatment", "survival", "expression", "patient_id"],
      },
      {
        name: "file.tsv",
        sizeBytes: 256,
        kind: "tsv" as const,
        columns: ["batch_code"],
      },
    ];
    const scrubbedPathsQ = scrubQuestionForWebSearch(
      'Does treatment improve survival in "/Users/foo/Deep Dive/Patient Smith/assay.csv", "Deep Dive/Patient Smith/assay.csv", Deep Dive/Patient Smith/assay.csv, ~/Données/étude/file.tsv, and C:\\Data\\Patient Smith\\file.csv?',
      scrubSources,
    );
    assert.match(scrubbedPathsQ, /\btreatment\b/i);
    assert.match(scrubbedPathsQ, /\bsurvival\b/i);
    assert.doesNotMatch(
      scrubbedPathsQ,
      /Users|Deep Dive|Patient Smith|assay\.csv|Données|étude|file\.tsv|C:\\Data|file\.csv/i,
      `Expected zero path residue, got: "${scrubbedPathsQ}"`,
    );

    const scrubbedRangesQ = scrubQuestionForWebSearch(
      "Does IL-6 expression in 2023-2026 fall outside 0.4-0.9, 0.4–0.9, 1,200-1,500, and CI = 0.25-0.85?",
      scrubSources,
    );
    assert.match(scrubbedRangesQ, /\bIL-6\b/, "Gene symbol IL-6 must be preserved");
    assert.match(scrubbedRangesQ, /\b2023-2026\b/, "Year range 2023-2026 must be preserved");
    assert.doesNotMatch(
      scrubbedRangesQ,
      /0\.4|0\.9|1,200|1,500|0\.25|0\.85|\s[-–—−]\s*\d/,
      `Expected zero numeric range residue, got: "${scrubbedRangesQ}"`,
    );

    assert.equal(scrubTextForWebSearch('See "Deep Dive/Patient Smith/assay.csv"', scrubSources), undefined);
    assert.equal(scrubTextForWebSearch("See ~/Données/étude/file.tsv", scrubSources), undefined);
    assert.equal(scrubTextForWebSearch("See C:\\Data\\Patient Smith\\file.csv", scrubSources), undefined);
    assert.equal(scrubTextForWebSearch("Range was 0.4-0.9 across samples", scrubSources), undefined);
    assert.equal(scrubTextForWebSearch("Count was 1,200-1,500 subjects", scrubSources), undefined);

    const scrubbedNotes = scrubFocusNotesForWebSearch(
      [
        { id: "g1", text: "Prioritize longitudinal clinical studies from 2023-2026", createdAt: "2026-01-01T00:00:00Z" },
        { id: "g2", text: 'Load "Deep Dive/Patient Smith/assay.csv"', createdAt: "2026-01-01T00:00:00Z" },
        { id: "g3", text: "Load ~/Données/étude/file.tsv", createdAt: "2026-01-01T00:00:00Z" },
        { id: "g4", text: "Effect range 0.4-0.9", createdAt: "2026-01-01T00:00:00Z" },
      ],
      scrubSources,
    );
    assert.deepEqual(scrubbedNotes, ["Prioritize longitudinal clinical studies from 2023-2026"]);

    // 2. Astra #3b: Legacy SearchAttemptRecord without sanitizedVersion: 2 has raw query & note omitted from Turn A search-brief.json.
    await createProjectFolder(projectDir, {
      id: "proj-r3b",
      title: "Legacy Search Log & Tabular Streaming",
      question: "Does treatment raise expression?",
    });
    await setAllowWebSearch(projectDir, true);
    await recordSearchAttempt(projectDir, {
      id: "srch-legacy",
      query: "deleted_patient_cohort_2025.csv private query",
      kind: "papers",
      foundCount: 1,
      keptCount: 0,
      note: "secret_legacy_note_filename.tsv",
    });
    await recordSearchAttempt(projectDir, {
      id: "srch-v2",
      query: "public survival meta-analysis",
      kind: "papers",
      foundCount: 2,
      keptCount: 1,
      note: "Kept open access review",
      sanitizedVersion: 2,
    });

    let capturedBriefRaw = "";
    const { program: briefCaptureProg } = makeScriptedAgentProgram("BriefCaptureProg", async (req, stagingDir) => {
      capturedBriefRaw = await readFile(path.join(req.boardFolder, "search-brief.json"), "utf8");
      await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify({ fetch: [] }), "utf8");
    });
    const briefRunner = new V2AgentRunner({
      agentPrograms: [briefCaptureProg],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
    });
    const briefLaunch = await briefRunner.startSearchRun("proj-r3b", projectDir, {
      query: "survival meta-analysis",
      kind: "papers",
      requirePersistedWebSearch: true,
    });
    await briefLaunch.done;
    await briefRunner.close();

    assert.ok(capturedBriefRaw.length > 0, "Expected Turn A to read search-brief.json");
    assert.doesNotMatch(
      capturedBriefRaw,
      /deleted_patient_cohort_2025\.csv|secret_legacy_note_filename\.tsv/,
      "Legacy pre-upgrade query/note free text must NEVER appear in Turn A search-brief.json",
    );
    const parsedBrief = JSON.parse(capturedBriefRaw) as {
      priorAttempts: Array<{ id: string; query: string; note?: string; sanitizedVersion?: number }>;
    };
    const legacyEntry = parsedBrief.priorAttempts.find((a) => a.id === "srch-legacy");
    assert.ok(legacyEntry, "Expected legacy attempt metadata entry to be present");
    assert.equal(legacyEntry.query, "[redacted legacy search]");
    assert.equal(legacyEntry.note, undefined, "Legacy attempt note must be omitted from Turn A brief");
    const v2Entry = parsedBrief.priorAttempts.find((a) => a.id === "srch-v2");
    assert.ok(v2Entry, "Expected sanitizedVersion: 2 attempt to remain readable");
    assert.equal(v2Entry.query, "public survival meta-analysis");
    assert.equal(v2Entry.note, "Kept open access review");

    const stateAfterSearch = await readSearchState(projectDir);
    const newestAttempt = stateAfterSearch.attempts.at(-1);
    assert.equal(newestAttempt?.sanitizedVersion, 2, "New search attempts must be stamped with sanitizedVersion: 2");

    // 3. Astra #5 + Fable M3: Multiline CSV spanning 64 KiB preserves columns & exact row count in inspectSourcesQuick,
    //    and TSV with bare quotes ("5 inch / "A" allele) streams cleanly in countCsvDataRowsStreaming & profileCsvFileStreaming.
    const longMultilineNotes = Array.from({ length: 1200 }, (_, i) => `Line ${i}: repeated annotation text payload for boundary test`).join("\n");
    const multilineCsvContent = [
      "sample_id,cohort_notes,value_score",
      'S1,"short note",10.5',
      `S2,"${longMultilineNotes}",12.3`,
      'S3,"final note",14.1',
      "",
    ].join("\n");
    const multilineCsvPath = path.join(projectDir, "sources", "multiline_over64k.csv");
    await writeFile(multilineCsvPath, multilineCsvContent, "utf8");

    const bareQuoteTsvContent = [
      "gene_id\tannotation\tscore",
      'G1\t"5 inch fragment\t1.5',
      'G2\t"A" allele variant\t2.5',
      'G3\t"quoted\tcell"\t3.5',
      "",
    ].join("\n");
    const bareQuoteTsvPath = path.join(projectDir, "sources", "bare_quotes.tsv");
    await writeFile(bareQuoteTsvPath, bareQuoteTsvContent, "utf8");

    const quickList = await inspectSourcesQuick(projectDir);
    const multiCsvInfo = quickList.find((s) => s.name === "multiline_over64k.csv");
    assert.ok(multiCsvInfo && multiCsvInfo.sizeBytes > 64 * 1024, "Multiline CSV fixture must exceed 64 KiB");
    assert.deepEqual(
      multiCsvInfo.columns,
      ["sample_id", "cohort_notes", "value_score"],
      "inspectSourcesQuick must preserve header column names even when row 2 spans 64 KiB",
    );
    assert.equal(
      multiCsvInfo.summary,
      "CSV · 3 rows · 3 cols",
      "inspectSourcesQuick must preserve exact row count and column count for multiline > 64 KiB CSV",
    );

    const tsvRowCount = await countCsvDataRowsStreaming(bareQuoteTsvPath, "\t");
    assert.equal(tsvRowCount, 3, "countCsvDataRowsStreaming must count bare-quote TSV rows accurately");
    const tsvProfile = await profileCsvFileStreaming(bareQuoteTsvPath, "bare_quotes.tsv", "\t");
    assert.equal(tsvProfile.rowCount, 3);
    assert.deepEqual(
      tsvProfile.columns.map((c) => c.name),
      ["gene_id", "annotation", "score"],
    );
    const annCol = tsvProfile.columns.find((c) => c.name === "annotation");
    assert.ok(annCol?.distinctValues?.includes('"5 inch fragment'), "Bare opening quote must be preserved literally");
    assert.ok(annCol?.distinctValues?.includes('"A" allele variant'), "Quoted prefix with trailing text must be preserved literally");
    assert.ok(annCol?.distinctValues?.includes("quoted\tcell"), "Valid RFC-4180 quoted TSV field must still parse cleanly");

    // 4. Astra #9: Cross-question synthesis rejects cross-link + dependent Q1 answer when Q2 source finding changed concurrently.
    const synthDir = path.join(root, "proj-synth-freshness");
    await mkdir(path.join(synthDir, "sources"), { recursive: true });
    await writeFile(path.join(synthDir, "sources", "assay.csv"), ASSAY_CSV, "utf8");
    await createProjectFolder(synthDir, {
      id: "proj-synth-freshness",
      title: "Cross-Question Freshness Guard",
      question: "Q1: Does treatment raise assay values?",
    });
    const synthBase = await readProject(synthDir);
    await writeProject(synthDir, {
      ...synthBase,
      answerSummary: "Original Q1 answer before Q2 synthesis.",
      questions: [
        {
          id: "q-1",
          text: "Q1: Does treatment raise assay values?",
          answerSummary: "Original Q1 answer before Q2 synthesis.",
          answerBasis: "qab-v1-original00000001",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
        {
          id: "q-2",
          text: "Q2: Does site confound the treatment effect?",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ],
    });

    let synthesisRan = false;
    const { program: synthFreshProg } = makeScriptedAgentProgram("SynthFreshProg", async (req, stagingDir) => {
      await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
      if (req.instruction.includes("You are the Research Orchestrator")) {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            workstreams: [
              { id: "w1", title: "Site check 1", goal: "Check site A effect", kind: "data", estimatedSpeed: "fast" },
              { id: "w2", title: "Site check 2", goal: "Check site B effect", kind: "data", estimatedSpeed: "fast" },
            ],
          }),
          "utf8",
        );
        return;
      }
      if (req.instruction.includes("You are synthesizing the results of a completed parallel investigation wave")) {
        synthesisRan = true;
        // Mutate the live Q2 source finding c-w1 concurrently while synthesis is in flight!
        let targetSourceClaimId = "c-w1";
        await withProjectLock(synthDir, async () => {
          const cur = await readProject(synthDir);
          const found = cur.claims.find((c) => c.id.includes("c-w1"));
          assert.ok(found, "Expected worker 1 claim to be a live Finding before synthesis mutation");
          targetSourceClaimId = found.id;
          const nextClaims = cur.claims.map((c) =>
            c.id === targetSourceClaimId
              ? { ...c, text: "Concurrently edited Q2 finding with reversed conclusion.", updatedAt: new Date().toISOString() }
              : c,
          );
          await writeProject(synthDir, { ...cur, claims: nextClaims });
        });
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            answerSummary: "Site stratification confirms treatment effect across sites.",
            crossLinks: [{ claimId: targetSourceClaimId, questionId: "q-1" }],
            updatedOtherAnswers: {
              "q-1": "Stale Q1 answer relying on mutated Q2 source finding.",
            },
          }),
          "utf8",
        );
        return;
      }
      const isW1 = stagingDir.includes("worker-w1-");
      const cid = isW1 ? "c-w1" : "c-w2";
      const chkid = isW1 ? "chk-w1" : "chk-w2";
      await writeFile(path.join(stagingDir, "scripts", `${chkid}.py`), FAST_CHECK_SCRIPT, "utf8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: chkid,
              kind: "data",
              title: isW1 ? "Site A check" : "Site B check",
              role: "primary",
              targetClaimIds: [cid],
              declaredInputs: ["assay.csv"],
              scriptFile: `scripts/${chkid}.py`,
              params: { input_csv: "assay.csv" },
            },
          ],
          changes: [
            {
              kind: "add-claim",
              claimId: cid,
              proposedText: isW1
                ? "Site A shows delta {{chk-w1:mean_diff}}."
                : "Site B shows delta {{chk-w2:mean_diff}}.",
              proposedEvidence: [{ checkId: chkid, role: "primary" }],
              reason: "Worker site finding",
            },
          ],
        }),
        "utf8",
      );
    });

    const python3Bin = findSystemCommand("python3", []);
    assert.ok(python3Bin, "Expected python3 on PATH");
    const synthRunner = new V2AgentRunner({
      agentPrograms: [synthFreshProg],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      pythonCommand: python3Bin,
      sandboxMode: "workspace-only",
    });
    const synthLaunch = await synthRunner.startOrchestratedIntakeRun("proj-synth-freshness", synthDir, undefined, {
      questionId: "q-2",
      onWorkerIngested: async (ing) => {
        if (ing.addedChangeIds.length > 0) {
          await applyFullAutoPolicies(synthDir, {
            onlyChangeIds: new Set(ing.addedChangeIds),
            questionId: "q-2",
          });
        }
      },
    });
    await synthLaunch.done;
    await synthRunner.close();

    assert.equal(synthesisRan, true, "Expected Stage 3 synthesis pass to execute");
    const synthAfter = await readProject(synthDir);
    const mutatedClaim = synthAfter.claims.find((c) => c.id.includes("c-w1"));
    assert.ok(mutatedClaim, "Expected c-w1 claim after synthesis");
    assert.equal(mutatedClaim.text, "Concurrently edited Q2 finding with reversed conclusion.");
    assert.ok(
      !(mutatedClaim.questionIds ?? []).includes("q-1"),
      "Stale cross-link from concurrently modified Q2 finding must be rejected",
    );
    const q1AfterSynth = synthAfter.questions?.find((q) => q.id === "q-1");
    assert.equal(
      q1AfterSynth?.answerSummary,
      "Original Q1 answer before Q2 synthesis.",
      "Dependent Q1 updatedOtherAnswers must NOT be committed when its cross-link was rejected",
    );
    assert.equal(
      q1AfterSynth?.answerBasis,
      "qab-v1-original00000001",
      "Dependent Q1 answerBasis must NOT be stamped fresh when its cross-link was rejected",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Round 4 regressions (#3a, #5, #8, #9): punctuated paths, unnamed CSV index column scrubbing, Break-It/Ask question scoping, and context PDF freshness cross-link rejection", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-r4-"));
  const cacheDir = path.join(root, "cache");
  await mkdir(cacheDir, { recursive: true });

  try {
    const now = "2026-12-20T00:00:00.000Z";

    // 1. Astra #3a: Quoted paths with apostrophes/escaped quotes & unquoted paths with parentheses/spaces
    //    must be stripped cleanly in linear time while preserving URLs and biological notation.
    const t0 = Date.now();
    const p1 = scrubQuestionForWebSearch(
      "Compare /Users/Ann/Deep Dive/Patient Smith (pilot)/assay.csv with public cohorts",
      [],
    );
    assert.equal(p1, "Compare with public cohorts");
    assert.equal(
      scrubQuestionForWebSearch("Check '/Users/Ann/O\\'Brien/file.csv' against controls", []),
      "Check against controls",
    );
    assert.equal(
      scrubQuestionForWebSearch('Check "/Users/Ann/Ann\'s Data/Patient Smith (pilot)/file.csv" vs baseline', []),
      "Check vs baseline",
    );
    assert.equal(
      scrubQuestionForWebSearch("Compare /Users/Ann/Deep Dive/Patient Smith (pilot) with public cohorts", []),
      "Compare with public cohorts",
    );
    // Astra Round 4 & 5 #3a: comma/semicolon-separated, single-level POSIX, attached-bracket directory names,
    // and adjacent Windows/POSIX paths after public PDF URLs!
    assert.equal(
      scrubQuestionForWebSearch("Compare /Users/Ann/Deep Dive/Smith, Jane MRN123 (pilot) with controls", []),
      "Compare with controls",
    );
    assert.equal(
      scrubQuestionForWebSearch("Compare /data/Smith, Jane MRN123 (pilot) with controls", []),
      "Compare with controls",
    );
    assert.equal(
      scrubQuestionForWebSearch("Check https://example.org/study.pdf;C:\\Users\\Ann\\Smith[MRN123] against controls", []),
      "Check https://example.org/study.pdf; against controls",
    );
    assert.equal(
      scrubTextForWebSearch("Check https://example.org/study.pdf;C:\\Users\\Ann\\Smith[MRN123] against controls", []),
      undefined,
    );
    assert.equal(
      scrubQuestionForWebSearch("Compare /Users/Ann/Deep Dive/Smith[MRN123] with controls", []),
      "Compare with controls",
    );
    assert.equal(
      scrubQuestionForWebSearch("Compare /Users/Ann/Deep Dive/patient[MRN123] with controls", []),
      "Compare with controls",
    );
    assert.equal(
      scrubQuestionForWebSearch(
        "Compare https://example.org/2025-Paper/study.pdf and https://doi.org/10.1038/s41586-024-0001.pdf with controls",
        [],
      ),
      "Compare https://example.org/2025-Paper/study.pdf and https://doi.org/10.1038/s41586-024-0001.pdf with controls",
    );
    assert.equal(
      scrubTextForWebSearch(
        "Compare https://example.org/2025-Paper/study.pdf and https://doi.org/10.1038/s41586-024-0001.pdf with controls",
        [],
      ),
      "Compare https://example.org/2025-Paper/study.pdf and https://doi.org/10.1038/s41586-024-0001.pdf with controls",
    );
    assert.equal(
      scrubQuestionForWebSearch(
        "Compare https://pubmed.ncbi.nlm.nih.gov/12345/ for TP53/IL-6 in 3' UTR (2020-2025)",
        [],
      ),
      "Compare https://pubmed.ncbi.nlm.nih.gov/12345/ for TP53/IL-6 in 3' UTR (2020-2025)",
    );
    // Worst-case 60-word non-matching string must finish in < 500ms (zero catastrophic backtracking).
    scrubQuestionForWebSearch(`/Users/a ${"word ".repeat(60)}noext`, []);
    assert.ok(Date.now() - t0 < 500, "Path scrubbing must remain linear-time");

    // 2. Astra #5: CSV with unnamed pandas index column (,Smith_MRN123,arm) must still extract all named
    //    columns in inspectSourcesQuick so Smith_MRN123 is scrubbed before reaching Turn A!
    const csvProjDir = path.join(root, "proj-unnamed-idx");
    await createProjectFolder(csvProjDir, {
      id: "proj-unnamed-idx",
      title: "Unnamed Index CSV Scrub",
      question: "Does Smith_MRN123 predict arm response?",
      scopeNotes: "",
    });
    await writeFile(
      path.join(csvProjDir, "sources", "cohort.csv"),
      ",Smith_MRN123,arm\n0,101,treated\n1,102,control\n",
      "utf8",
    );
    const inspected = await inspectSourcesQuick(csvProjDir);
    const cohortInfo = inspected.find((s) => s.name === "cohort.csv");
    assert.deepEqual(
      cohortInfo?.columns,
      ["__unnamed_0", "Smith_MRN123", "arm"],
      "Unnamed leading CSV index column must NOT drop named columns from inspectSourcesQuick",
    );
    const scrubbedUnnamedQ = scrubQuestionForWebSearch("Does Smith_MRN123 predict arm response?", inspected);
    assert.equal(scrubbedUnnamedQ.includes("Smith_MRN123"), false, `Smith_MRN123 leaked: ${scrubbedUnnamedQ}`);
    assert.equal(scrubbedUnnamedQ.includes("arm"), true, "Plain biological/design word 'arm' stays intact");

    // 3. Astra #8: startOrchestratedAskRun & startAskRun reject mismatched (claimId, questionId),
    //    and startBreakItRun without questionId scopes allowedExistingClaimIds to the target claim's question.
    const scopeDir = path.join(root, "proj-r4-scope");
    await createProjectFolder(scopeDir, {
      id: "proj-r4-scope",
      title: "R4 Question Scope",
      question: "Q1: Does treatment raise assay values?",
      scopeNotes: "",
    });
    await writeFile(path.join(scopeDir, "sources", "assay.csv"), ASSAY_CSV, "utf8");
    const baseScopeProj = await readProject(scopeDir);
    await writeProject(scopeDir, {
      ...baseScopeProj,
      answerSummary: "Original Q1 answer untouched.",
      questions: [
        {
          id: "q-1",
          text: "Q1: Does treatment raise assay values?",
          answerSummary: "Original Q1 answer untouched.",
          createdAt: now,
          updatedAt: now,
        },
        { id: "q-2", text: "Q2: Does batch affect baseline?", createdAt: now, updatedAt: now },
      ],
      claims: [
        {
          id: "clm-q1-only",
          text: "Q1 finding.",
          evidence: [],
          questionIds: ["q-1"],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "clm-q2-only",
          text: "Q2 finding.",
          evidence: [],
          questionIds: ["q-2"],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    const { program: scopeProg } = makeScriptedAgentProgram("R4ScopeFake", async (req, stagingDir) => {
      await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
      if (req.instruction.includes("You are the Research Orchestrator")) {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            workstreams: [
              { id: "w1", title: "Verify Q2 target", goal: "Check assay for Q2 target", kind: "data", estimatedSpeed: "fast" },
              { id: "w2", title: "Second Q2 target check", goal: "Check batch for Q2 target", kind: "data", estimatedSpeed: "fast" },
            ],
          }),
          "utf8",
        );
        return;
      }
      if (req.instruction.includes("You are synthesizing the results of a completed parallel investigation wave")) {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            answerSummary: "Q2 targeted answer from All tab.",
            hypotheses: [],
          }),
          "utf8",
        );
        return;
      }
      if (stagingDir.includes("worker-")) {
        const isW1 = stagingDir.includes("worker-w1-");
        const chkid = isW1 ? "chk-q2-all-1" : "chk-q2-all-2";
        await writeFile(path.join(stagingDir, "scripts", `${chkid}.py`), FAST_CHECK_SCRIPT, "utf8");
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: chkid,
                kind: "data",
                title: isW1 ? "Q2 All-tab check 1" : "Q2 All-tab check 2",
                role: "primary",
                targetClaimIds: ["clm-q2-only"],
                declaredInputs: ["assay.csv"],
                scriptFile: `scripts/${chkid}.py`,
                params: { input_csv: "assay.csv" },
              },
            ],
            changes: [
              {
                kind: "reword-claim",
                claimId: "clm-q1-only",
                proposedText: "ILLEGALLY MUTATED Q1 CLAIM FROM Q2 ALL-TAB ASK",
                reason: "Cross-question violation attempt",
              },
            ],
          }),
          "utf8",
        );
        return;
      }
      // Break-It on clm-q1-only deliberately attempts to reword clm-q2-only (must be blocked by Q1 scoping!).
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [],
          changes: [
            {
              kind: "reword-claim",
              claimId: "clm-q2-only",
              proposedText: "ILLEGALLY MUTATED Q2 CLAIM FROM Q1 BREAK-IT",
              reason: "Cross-question violation attempt",
            },
          ],
        }),
        "utf8",
      );
    });
    const python3Bin = findSystemCommand("python3", []);
    assert.ok(python3Bin, "Expected python3 on PATH");
    const scopeRunner = new V2AgentRunner({
      agentPrograms: [scopeProg],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      pythonCommand: python3Bin,
      sandboxMode: "workspace-only",
    });

    await assert.rejects(
      () =>
        scopeRunner.startOrchestratedAskRun("proj-r4-scope", scopeDir, "Test Q1 claim under Q2", {
          claimId: "clm-q1-only",
          questionId: "q-2",
        }),
      /does not belong to question "q-2"/,
    );
    await assert.rejects(
      () =>
        scopeRunner.startAskRun("proj-r4-scope", scopeDir, "Check Q1 claim under Q2", {
          claimId: "clm-q1-only",
          questionId: "q-2",
        }),
      /does not belong to question "q-2"/,
    );

    // Break-It invoked WITHOUT questionId must still derive Q1 scope from clm-q1-only and block mutating clm-q2-only!
    const breakItLaunch = await scopeRunner.startBreakItRun("proj-r4-scope", scopeDir, "clm-q1-only", undefined, {
      parallel: false,
    });
    await breakItLaunch.done;

    const afterBreakItScope = await readProject(scopeDir);
    assert.equal(
      afterBreakItScope.claims.find((c) => c.id === "clm-q2-only")?.text,
      "Q2 finding.",
      "Break-It without questionId must NOT mutate unrelated Q2 claim",
    );
    assert.equal(
      afterBreakItScope.trackedChanges.some((ch) => ch.claimId === "clm-q2-only"),
      false,
      "Break-It without questionId must NOT even propose a tracked change on unrelated Q2 claim",
    );

    // Astra Round 4 #8: Targeted orchestrated Ask from the All tab (questionId omitted) targeting Q2-only claim
    // MUST derive Q2 scope, save synthesized answer to Q2 (never overwriting Q1), and block mutating Q1 claims!
    const allTabAskLaunch = await scopeRunner.startOrchestratedAskRun(
      "proj-r4-scope",
      scopeDir,
      "Investigate Q2 claim from All tab",
      {
        claimId: "clm-q2-only",
        onWorkerIngested: async (ing) => {
          if (ing.addedChangeIds.length > 0) {
            await applyFullAutoPolicies(scopeDir, {
              onlyChangeIds: new Set(ing.addedChangeIds),
              questionId: "q-2",
            });
          }
        },
      },
    );
    await allTabAskLaunch.done;
    await scopeRunner.close();

    const afterAllTabAsk = await readProject(scopeDir);
    assert.equal(
      afterAllTabAsk.questions?.find((q) => q.id === "q-1")?.answerSummary,
      "Original Q1 answer untouched.",
      "Targeted Ask on Q2 claim from All tab must NEVER overwrite Q1 answerSummary",
    );
    assert.equal(
      afterAllTabAsk.questions?.find((q) => q.id === "q-2")?.answerSummary,
      "Q2 targeted answer from All tab.",
      "Targeted Ask on Q2 claim from All tab must save synthesized answer to Q2",
    );
    assert.equal(
      afterAllTabAsk.claims.find((c) => c.id === "clm-q1-only")?.text,
      "Q1 finding.",
      "Targeted Ask on Q2 claim from All tab must block mutating unrelated Q1 claim",
    );
    assert.equal(
      afterAllTabAsk.trackedChanges.some((ch) => ch.claimId === "clm-q1-only"),
      false,
      "Targeted Ask on Q2 claim from All tab must not even propose a tracked change on unrelated Q1 claim",
    );

    // 4. Astra #9: Replacing a context PDF on disk during synthesis flips checkFreshness.isStale ->
    //    computeClaimSourceFingerprint changes -> cross-link and dependent Q1 answer update are rejected!
    const pdfSynthDir = path.join(root, "proj-r4-pdf-stale");
    await createProjectFolder(pdfSynthDir, {
      id: "proj-r4-pdf-stale",
      title: "R4 Context PDF Freshness Cross-Link",
      question: "Q1: Does treatment raise assay values?",
      scopeNotes: "",
    });
    await writeFile(path.join(pdfSynthDir, "sources", "assay.csv"), ASSAY_CSV, "utf8");
    const ctxPdfPath = path.join(pdfSynthDir, "sources", "context-note.txt");
    const origCtxContent = "Prior clinical cohort reported concordant directional effects across sites.\n";
    await writeFile(ctxPdfPath, origCtxContent, "utf8");
    const origCtxHash = createHash("sha256").update(origCtxContent, "utf8").digest("hex");

    const basePdfProj = await readProject(pdfSynthDir);
    const ctxCheck: Check = {
      id: "chk-ctx-paper",
      kind: "passage",
      title: "Context literature note",
      role: "context",
      verdict: "supports",
      summary: "Prior clinical cohort reported concordant directional effects.",
      dataUnit: { unitIds: [], inputHashes: [origCtxHash], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      declaredInputs: ["context-note.txt"],
      passage: {
        sourceFile: "context-note.txt",
        sourceHash: origCtxHash,
        page: 1,
        quote: "Prior clinical cohort reported concordant directional effects across sites.",
      },
      authoredBy: { actor: "agent", agentProgram: "R4PdfFake", model: "fake-v1" },
      createdAt: now,
    };
    await writeProject(pdfSynthDir, {
      ...basePdfProj,
      answerSummary: "Original Q1 answer before context PDF drift.",
      questions: [
        {
          id: "q-1",
          text: "Q1: Does treatment raise assay values?",
          answerSummary: "Original Q1 answer before context PDF drift.",
          answerBasis: "qab-v1-original00000002",
          createdAt: now,
          updatedAt: now,
        },
        { id: "q-2", text: "Q2: Does effect generalize?", createdAt: now, updatedAt: now },
      ],
      checks: { "chk-ctx-paper": ctxCheck },
      claims: [
        {
          id: "clm-q2-ctx",
          text: "Treatment increases values across sites.",
          evidence: [{ checkId: "chk-ctx-paper", role: "context" }],
          questionIds: ["q-2"],
          authoredBy: { actor: "agent", agentProgram: "R4PdfFake", model: "fake-v1" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    let pdfSynthRan = false;
    const { program: pdfSynthProg } = makeScriptedAgentProgram("R4PdfFake", async (req, stagingDir) => {
      await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
      if (req.instruction.includes("You are the Research Orchestrator")) {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            workstreams: [
              { id: "w1", title: "Verify Q2 assay", goal: "Check assay values for Q2", kind: "data", estimatedSpeed: "fast" },
              { id: "w2", title: "Secondary Q2 check", goal: "Check site breakdown for Q2", kind: "data", estimatedSpeed: "fast" },
            ],
          }),
          "utf8",
        );
        return;
      }
      if (req.instruction.includes("You are synthesizing the results of a completed parallel investigation wave")) {
        pdfSynthRan = true;
        const curBeforeMut = await readProject(pdfSynthDir);
        const w1Claim = curBeforeMut.claims.find((c) => c.id.includes("c-pdf-w1"));
        assert.ok(w1Claim, "Expected c-pdf-w1 Finding to exist before synthesis");
        // Concurrently replace the context source file on disk while synthesis is running!
        // Notice primaryStatus stays "observed" because chk-ctx-paper has role: "context",
        // so ONLY checkFreshness.isStale catches this drift!
        await writeFile(ctxPdfPath, "REPLACED CONTEXT PAPER WITH DIFFERENT CONTENT\n", "utf8");
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            answerSummary: "Q2 synthesis answer.",
            crossLinks: [{ claimId: w1Claim.id, questionId: "q-1" }],
            updatedOtherAnswers: { "q-1": "STALE Q1 ANSWER FROM STALE CONTEXT PDF" },
            hypotheses: [],
          }),
          "utf8",
        );
        return;
      }
      const isW1 = stagingDir.includes("worker-w1-");
      const cid = isW1 ? "c-pdf-w1" : "c-pdf-w2";
      const chkid = isW1 ? "chk-pdf-w1" : "chk-pdf-w2";
      await writeFile(path.join(stagingDir, "scripts", `${chkid}.py`), FAST_CHECK_SCRIPT, "utf8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: chkid,
              kind: "data",
              title: isW1 ? "Primary data check" : "Secondary data check",
              role: "primary",
              targetClaimIds: [cid],
              declaredInputs: ["assay.csv"],
              scriptFile: `scripts/${chkid}.py`,
              params: { input_csv: "assay.csv" },
            },
          ],
          changes: [
            {
              kind: "add-claim",
              claimId: cid,
              proposedText: isW1
                ? "Site A increases by {{chk-pdf-w1:mean_diff}} with prior context."
                : "Site B increases by {{chk-pdf-w2:mean_diff}}.",
              proposedEvidence: isW1
                ? [
                    { checkId: chkid, role: "primary" },
                    { checkId: "chk-ctx-paper", role: "context" },
                  ]
                : [{ checkId: chkid, role: "primary" }],
              reason: "Worker Q2 finding",
            },
          ],
        }),
        "utf8",
      );
    });

    const pdfSynthRunner = new V2AgentRunner({
      agentPrograms: [pdfSynthProg],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      pythonCommand: python3Bin,
      sandboxMode: "workspace-only",
    });
    const pdfLaunch = await pdfSynthRunner.startOrchestratedIntakeRun("proj-r4-pdf-stale", pdfSynthDir, undefined, {
      questionId: "q-2",
      onWorkerIngested: async (ing) => {
        if (ing.addedChangeIds.length > 0) {
          await applyFullAutoPolicies(pdfSynthDir, {
            onlyChangeIds: new Set(ing.addedChangeIds),
            questionId: "q-2",
          });
        }
      },
    });
    await pdfLaunch.done;
    await pdfSynthRunner.close();

    assert.equal(pdfSynthRan, true, "Expected synthesis to execute");
    const afterPdfSynth = await readProject(pdfSynthDir);
    const ctxClaimAfter = afterPdfSynth.claims.find((c) => c.id.includes("c-pdf-w1"));
    assert.ok(ctxClaimAfter);
    const afterPdfHashes = await readOnDiskCheckHashes(pdfSynthDir, afterPdfSynth);
    const afterPdfEval = evaluateProject(afterPdfSynth, afterPdfHashes);
    assert.equal(
      afterPdfEval.claims.find((c) => c.claim.id === ctxClaimAfter.id)?.primaryStatus,
      "observed",
      "Primary status stays observed even when context paper is stale",
    );
    assert.equal(
      afterPdfEval.checkFreshness["chk-ctx-paper"]?.isStale,
      true,
      "Context paper check must be marked stale on disk",
    );
    assert.equal(
      (ctxClaimAfter.questionIds ?? []).includes("q-1"),
      false,
      "Cross-link must be rejected when a linked context source became stale during synthesis",
    );
    assert.equal(
      afterPdfSynth.questions?.find((q) => q.id === "q-1")?.answerSummary,
      "Original Q1 answer before context PDF drift.",
      "Dependent Q1 answerSummary must NOT be updated when context-stale cross-link was rejected",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Track 2: omitted reason defaults on add-claim while retire-claim without reason still rejects", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-track2-reason-"));
  try {
    const projectDir = path.join(root, "proj-reason");
    const python3Bin = findSystemCommand("python3", []);
    assert.ok(python3Bin, "Expected python3 on PATH");
    const now = new Date().toISOString();
    await createProjectFolder(projectDir, {
      id: "proj-reason",
      title: "Default Reason Study",
      question: "Does treatment increase assay values?",
    });
    await writeFile(path.join(projectDir, "sources", "assay.csv"), ASSAY_CSV, "utf8");
    const proj = await readProject(projectDir);
    await writeProject(projectDir, {
      ...proj,
      claims: [
        {
          id: "c-existing",
          text: "Existing baseline claim.",
          evidence: [],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      updatedAt: now,
    });

    const stagingDir = path.join(root, "staging-reason");
    await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
    await writeFile(path.join(stagingDir, "scripts", "chk-reason.py"), FAST_CHECK_SCRIPT, "utf8");
    await writeFile(
      path.join(stagingDir, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-reason",
            kind: "data",
            title: "Treatment assay check",
            role: "primary",
            targetClaimIds: ["c-new-no-reason"],
            declaredInputs: ["assay.csv"],
            scriptFile: "scripts/chk-reason.py",
            params: { input_csv: "assay.csv" },
          },
        ],
        changes: [
          {
            kind: "add-claim",
            claimId: "c-new-no-reason",
            proposedText: "Treatment raises assay output by {{chk-reason:mean_diff}}.",
            proposedEvidence: [{ checkId: "chk-reason", role: "primary" }],
            // reason intentionally omitted
          },
          {
            kind: "retire-claim",
            claimId: "c-existing",
            // reason intentionally omitted — must still reject!
          },
        ],
      }),
      "utf8",
    );

    const ingestion = await ingestAgentProposal(
      projectDir,
      "run-reason-test",
      { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
      {
        stagingDir,
        pythonsFolder: path.join(root, "pythons"),
        uvPath: "uv",
        pythonCommand: python3Bin,
        sandboxMode: "workspace-only",
      },
    );

    const addChange = ingestion.after.project.trackedChanges.find(
      (c) => c.kind === "add-claim" && c.claimId === "c-new-no-reason",
    );
    assert.ok(addChange, "add-claim with omitted reason must succeed");
    assert.equal(addChange.reason, "Proposed from verified check evidence.");
    assert.ok(
      ingestion.rejectedItems.some(
        (item) => item.itemRef === "change:c-existing" && /reason/i.test(item.error),
      ),
      `retire-claim with omitted reason must still reject; got: ${JSON.stringify(ingestion.rejectedItems)}`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Track 2: parallel worker failing turn-1 validation triggers 1 repair turn in-place without double-renaming owned IDs", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-track2-worker-repair-"));
  try {
    const projectDir = path.join(root, "proj-worker-repair");
    const cacheDir = path.join(root, "cache");
    const python3Bin = findSystemCommand("python3", []);
    assert.ok(python3Bin, "Expected python3 on PATH");
    await createProjectFolder(projectDir, {
      id: "proj-worker-repair",
      title: "Parallel Worker Repair",
      question: "Does treatment increase assay values across sites?",
    });
    await writeFile(path.join(projectDir, "sources", "assay.csv"), ASSAY_CSV, "utf8");

    const worker1Attempts: string[] = [];
    let repairProgressSeen = false;
    const { program } = makeScriptedAgentProgram("fake-worker-repair", async (req, stagingDir) => {
      if (req.instruction.includes("You are planning the initial scientific intake wave")) {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            workstreams: [
              { id: "alpha", title: "Alpha site check", goal: "Check treated vs vehicle in alpha", kind: "data", estimatedSpeed: "fast" },
              { id: "beta", title: "Beta site check", goal: "Check treated vs vehicle in beta", kind: "data", estimatedSpeed: "fast" },
            ],
          }),
          "utf8",
        );
        return;
      }
      if (req.instruction.includes("You are synthesizing the results of a completed parallel investigation wave")) {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            answerSummary: "Treatment elevates values across both sites.",
            hypotheses: [],
          }),
          "utf8",
        );
        return;
      }

      const isAlpha = stagingDir.includes("worker-alpha-");
      if (isAlpha) {
        const isRepair = req.instruction.includes("Your previous proposal had validation errors");
        worker1Attempts.push(isRepair ? "repair" : "turn1");
        await writeFile(path.join(stagingDir, "scripts", "chk-shared.py"), FAST_CHECK_SCRIPT, "utf8");
        if (!isRepair) {
          // Turn 1: 1 valid check (ID "chk-shared" collides with beta!) + 1 invalid retire-claim missing reason -> triggers repair!
          await writeFile(
            path.join(stagingDir, "proposal.json"),
            JSON.stringify({
              checks: [
                {
                  id: "chk-shared",
                  kind: "data",
                  title: "Alpha check",
                  role: "primary",
                  targetClaimIds: ["c-shared"],
                  declaredInputs: ["assay.csv"],
                  scriptFile: "scripts/chk-shared.py",
                  params: { input_csv: "assay.csv" },
                },
              ],
              changes: [
                {
                  kind: "add-claim",
                  claimId: "c-shared",
                  proposedText: "Alpha treated group rises by {{chk-shared:mean_diff}}.",
                  proposedEvidence: [{ checkId: "chk-shared", role: "primary" }],
                  reason: "Alpha turn 1",
                },
                {
                  kind: "retire-claim",
                  claimId: "c-nonexistent",
                },
              ],
            }),
            "utf8",
          );
          return;
        }
        // Repair turn: read current deduped proposal.json (which holds alpha's owned IDs) and fix by dropping bad change!
        const currentProposal = JSON.parse(await readFile(path.join(stagingDir, "proposal.json"), "utf8")) as {
          checks: Array<{ id: string }>;
          changes: Array<{ kind: string; claimId: string }>;
        };
        const keptCheckId = currentProposal.checks[0]!.id;
        const keptClaimId = currentProposal.changes[0]!.claimId;
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: currentProposal.checks,
            changes: [
              {
                kind: "add-claim",
                claimId: keptClaimId,
                proposedText: `Alpha treated group rises by {{${keptCheckId}:mean_diff}}.`,
                proposedEvidence: [{ checkId: keptCheckId, role: "primary" }],
                reason: "Alpha repaired cleanly",
              },
            ],
          }),
          "utf8",
        );
        return;
      }

      // Beta worker: uses same raw IDs ("chk-shared", "c-shared") cleanly on turn 1
      await writeFile(path.join(stagingDir, "scripts", "chk-shared.py"), FAST_CHECK_SCRIPT, "utf8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: "chk-shared",
              kind: "data",
              title: "Beta check",
              role: "primary",
              targetClaimIds: ["c-shared"],
              declaredInputs: ["assay.csv"],
              scriptFile: "scripts/chk-shared.py",
              params: { input_csv: "assay.csv" },
            },
          ],
          changes: [
            {
              kind: "add-claim",
              claimId: "c-shared",
              proposedText: "Beta treated group rises by {{chk-shared:mean_diff}}.",
              proposedEvidence: [{ checkId: "chk-shared", role: "primary" }],
              reason: "Beta finding",
            },
          ],
        }),
        "utf8",
      );
    });

    const runner = new V2AgentRunner({
      agentPrograms: [program],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      pythonCommand: python3Bin,
      sandboxMode: "workspace-only",
    });
    runner.on("changed", () => {
      const runs = runner.listActiveRuns("proj-worker-repair");
      for (const r of runs) {
        if (r.workers?.some((w) => w.progress === "Repairing proposal…")) {
          repairProgressSeen = true;
        }
      }
    });

    const launched = await runner.startOrchestratedIntakeRun("proj-worker-repair", projectDir, undefined, {
      onWorkerIngested: async (ing) => {
        if (ing.addedChangeIds.length > 0) {
          await applyFullAutoPolicies(projectDir, { onlyChangeIds: new Set(ing.addedChangeIds) });
        }
      },
    });
    assert.equal(launched.report.questionId, "q-1", "Orchestrated intake report must carry active questionId");
    const outcome = await launched.done;
    await runner.close();

    assert.equal(outcome.stopped, false);
    assert.deepEqual(worker1Attempts, ["turn1", "repair"], "Alpha worker must run Turn 1 + 1 repair turn");
    assert.equal(repairProgressSeen, true, "Worker progress must transition to 'Repairing proposal…'");

    const afterProj = await readProject(projectDir);
    const checkIds = Object.keys(afterProj.checks);
    assert.equal(checkIds.length, 2, `Expected both alpha and beta checks to land; got: ${JSON.stringify(checkIds)}`);
    // Verify NO double-renaming occurred (no "-alpha-alpha" or "-alpha-2" suffix on alpha's owned ID)
    assert.ok(
      checkIds.every((id) => !id.includes("-alpha-alpha") && !id.includes("-beta-beta")),
      `Owned IDs must not be double-renamed after repair: ${JSON.stringify(checkIds)}`,
    );
    assert.equal(afterProj.claims.length, 2, "Both alpha and beta findings must land cleanly");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Track 2: planOnly=true on startOrchestratedAskRun saves 1+ plannedTests even with 0 sources without running any worker checks", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-track2-plan-only-"));
  try {
    const projectDir = path.join(root, "proj-plan-only");
    const cacheDir = path.join(root, "cache");
    const now = new Date().toISOString();
    await createProjectFolder(projectDir, {
      id: "proj-plan-only",
      title: "Plan Only Study",
      question: "Does mechanism X explain the response?",
    });
    // Intentionally leave sources/ EMPTY (0 sources) to verify planOnly skips the sources.length === 0 fallback!
    const proj = await readProject(projectDir);
    await writeProject(projectDir, {
      ...proj,
      claims: [
        {
          id: "hyp-target",
          text: "Mechanism X drives the treatment response.",
          evidence: [],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      updatedAt: now,
    });

    const { program, calls } = makeScriptedAgentProgram("fake-plan-only", async (_req, stagingDir) => {
      // Return a SINGLE workstream (verifies planOnly accepts 1 or more workstreams!)
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          workstreams: [
            {
              id: "main-mech",
              title: "Test mechanism X directly",
              goal: "Compare treated vs control response stratified by mechanism X",
              kind: "data",
              estimatedSpeed: "fast",
              role: "primary",
            },
          ],
        }),
        "utf8",
      );
    });

    const runner = new V2AgentRunner({
      agentPrograms: [program],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
    });

    const launched = await runner.startOrchestratedAskRun(
      "proj-plan-only",
      projectDir,
      "Plan tests for hypothesis hyp-target",
      {
        claimId: "hyp-target",
        planOnly: true,
      },
    );
    assert.equal(launched.report.label, "Planning tests");
    assert.equal(launched.report.claimId, "hyp-target");
    assert.equal(launched.report.questionId, "q-1");

    const outcome = await launched.done;
    await runner.close();

    assert.equal(outcome.stopped, false);
    assert.equal(outcome.executedCheckCount, 0);
    assert.equal(calls.length, 1, "planOnly must run ONLY Stage 1 planner (no Stage 2 workers, no Stage 3 synthesis)");

    const updated = await readProject(projectDir);
    const updatedClaim = updated.claims.find((c) => c.id === "hyp-target");
    assert.ok(updatedClaim);
    assert.equal(updatedClaim.plannedTests?.length, 1);
    assert.equal(updatedClaim.plannedTests?.[0]?.text, "Compare treated vs control response stratified by mechanism X");
    assert.equal(updatedClaim.plannedTests?.[0]?.role, "primary");
    assert.equal(Object.keys(updated.checks).length, 0, "planOnly must execute zero checks");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Track 2: wave synthesis persists multi-finding relatedClaimIds on synthesized hypotheses", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-track2-related-synth-"));
  try {
    const projectDir = path.join(root, "proj-related-synth");
    const cacheDir = path.join(root, "cache");
    const python3Bin = findSystemCommand("python3", []);
    assert.ok(python3Bin, "Expected python3 on PATH");
    await createProjectFolder(projectDir, {
      id: "proj-related-synth",
      title: "Multi-Finding Hypothesis Synthesis",
      question: "What explains the observed site patterns?",
    });
    await writeFile(path.join(projectDir, "sources", "assay.csv"), ASSAY_CSV, "utf8");

    const { program } = makeScriptedAgentProgram("fake-related-synth", async (req, stagingDir) => {
      if (req.instruction.includes("You are planning the initial scientific intake wave")) {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            workstreams: [
              { id: "site-a", title: "Site A check", goal: "Check Site A effect", kind: "data", estimatedSpeed: "fast" },
              { id: "site-b", title: "Site B check", goal: "Check Site B effect", kind: "data", estimatedSpeed: "fast" },
            ],
          }),
          "utf8",
        );
        return;
      }
      if (req.instruction.includes("You are synthesizing the results of a completed parallel investigation wave")) {
        const current = await readProject(projectDir);
        const liveIds = current.claims.filter((c) => c.retiredAt === undefined).map((c) => c.id);
        assert.ok(liveIds.length >= 2, `Expected >= 2 live findings before synthesis, got ${JSON.stringify(liveIds)}`);
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            answerSummary: "Both sites show a consistent treatment increase.",
            hypotheses: [
              {
                text: "A shared batch-independent receptor pathway drives both site effects.",
                relatedClaimIds: [liveIds[0], liveIds[1], "non-existent-id"],
                plannedTests: [{ text: "Test batch stratification across both sites", role: "break-it" }],
              },
            ],
          }),
          "utf8",
        );
        return;
      }

      const isA = stagingDir.includes("worker-site-a-");
      const chkid = isA ? "chk-site-a" : "chk-site-b";
      const cid = isA ? "c-site-a" : "c-site-b";
      await writeFile(path.join(stagingDir, "scripts", `${chkid}.py`), FAST_CHECK_SCRIPT, "utf8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: chkid,
              kind: "data",
              title: isA ? "Site A check" : "Site B check",
              role: "primary",
              targetClaimIds: [cid],
              declaredInputs: ["assay.csv"],
              scriptFile: `scripts/${chkid}.py`,
              params: { input_csv: "assay.csv" },
            },
          ],
          changes: [
            {
              kind: "add-claim",
              claimId: cid,
              proposedText: isA
                ? "Site A increases by {{chk-site-a:mean_diff}}."
                : "Site B increases by {{chk-site-b:mean_diff}}.",
              proposedEvidence: [{ checkId: chkid, role: "primary" }],
              reason: "Worker finding",
            },
          ],
        }),
        "utf8",
      );
    });

    const runner = new V2AgentRunner({
      agentPrograms: [program],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      pythonCommand: python3Bin,
      sandboxMode: "workspace-only",
    });

    const launched = await runner.startOrchestratedIntakeRun("proj-related-synth", projectDir, undefined, {
      onWorkerIngested: async (ing) => {
        if (ing.addedChangeIds.length > 0) {
          await applyFullAutoPolicies(projectDir, { onlyChangeIds: new Set(ing.addedChangeIds) });
        }
      },
    });
    await launched.done;
    await runner.close();

    const finalProject = await readProject(projectDir);
    const synthesizedHyp = finalProject.claims.find((c) =>
      c.text.includes("shared batch-independent receptor pathway"),
    );
    assert.ok(synthesizedHyp, "Expected synthesized hypothesis to be persisted");
    assert.equal(synthesizedHyp.explainsClaimId, undefined, "Overarching hypothesis must not set explainsClaimId");
    assert.deepEqual(
      [...(synthesizedHyp.relatedClaimIds ?? [])].sort(),
      ["c-site-a", "c-site-b"],
      "Synthesized hypothesis must persist valid unique live relatedClaimIds and drop non-existent IDs",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Council R1 (Astra #1/#2 & Fable #2): repair rollback enforces retained valid IDs and wipes failed repair artifacts", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-r1-repair-ids-"));
  try {
    const projectDir = path.join(root, "proj-repair-ids");
    const cacheDir = path.join(root, "cache");
    const python3Bin = findSystemCommand("python3", []);
    assert.ok(python3Bin, "python3 must be available");
    await createProjectFolder(projectDir, {
      id: "proj-repair-ids",
      title: "Repair ID Retention & Failure Rollback",
      question: "Does treatment alter signal?",
    });
    await writeFile(path.join(projectDir, "sources", "assay.csv"), ASSAY_CSV, "utf8");

    // Case 1: Worker A has valid check chk-orig + invalid check chk-bad on Turn 1.
    // Repair drops chk-orig and writes DIFFERENT valid check chk-swap (same count = 1!).
    // Rollback MUST restore chk-orig instead of letting chk-swap silently discard chk-orig.
    // Case 2: Worker B writes invalid JSON on Turn 1 (0 valid items), then during repair writes
    // a proposal with a primary check before crashing -> rollback MUST wipe the failed repair
    // proposal so it is never ingested without role normalization.
    let workerATurns = 0;
    let workerBTurns = 0;
    const { program } = makeScriptedAgentProgram("fake-r1-repair", async (req, stagingDir) => {
      if (req.instruction.includes("You are planning the initial scientific intake wave")) {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            workstreams: [
              { id: "ws-a", title: "Worker A", goal: "Analyze A", kind: "data", estimatedSpeed: "fast" },
              { id: "ws-b", title: "Worker B", goal: "Analyze B", kind: "data", estimatedSpeed: "fast" },
            ],
          }),
          "utf8",
        );
        return;
      }
      if (req.instruction.includes("Synthesis") || req.instruction.includes("Synthesize")) {
        await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify({ checks: [], changes: [], answerSummary: "Treatment changes signal." }), "utf8");
        return;
      }
      await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
      if (req.instruction.includes("Analyze A") || req.instruction.includes("chk-orig")) {
        workerATurns += 1;
        if (workerATurns === 1) {
          await writeFile(path.join(stagingDir, "scripts", "chk-orig.py"), FAST_CHECK_SCRIPT, "utf8");
          await writeFile(
            path.join(stagingDir, "proposal.json"),
            JSON.stringify({
              checks: [
                {
                  id: "chk-orig",
                  kind: "data",
                  title: "Original valid check",
                  role: "primary",
                  targetClaimIds: ["c-orig"],
                  declaredInputs: ["assay.csv"],
                  scriptFile: "scripts/chk-orig.py",
                  params: { input_csv: "assay.csv" },
                },
                {
                  id: "chk-bad",
                  kind: "data",
                  title: "Broken missing script check",
                  role: "primary",
                  targetClaimIds: ["c-bad"],
                  declaredInputs: ["assay.csv"],
                  scriptFile: "scripts/does-not-exist.py",
                  params: { input_csv: "assay.csv" },
                },
              ],
              changes: [
                {
                  kind: "add-claim",
                  claimId: "c-orig",
                  proposedText: "Original finding shows {{chk-orig:mean_diff}}.",
                  proposedEvidence: [{ checkId: "chk-orig", role: "primary" }],
                  reason: "Turn 1 valid finding",
                },
              ],
            }),
            "utf8",
          );
        } else {
          // Repair drops chk-orig and substitutes chk-swap (same count = 1!)
          await writeFile(path.join(stagingDir, "scripts", "chk-swap.py"), FAST_CHECK_SCRIPT, "utf8");
          await writeFile(
            path.join(stagingDir, "proposal.json"),
            JSON.stringify({
              checks: [
                {
                  id: "chk-swap",
                  kind: "data",
                  title: "Swapped check",
                  role: "primary",
                  targetClaimIds: ["c-swap"],
                  declaredInputs: ["assay.csv"],
                  scriptFile: "scripts/chk-swap.py",
                  params: { input_csv: "assay.csv" },
                },
              ],
              changes: [
                {
                  kind: "add-claim",
                  claimId: "c-swap",
                  proposedText: "Swapped finding shows {{chk-swap:mean_diff}}.",
                  proposedEvidence: [{ checkId: "chk-swap", role: "primary" }],
                  reason: "Swapped finding",
                },
              ],
            }),
            "utf8",
          );
        }
        return;
      }

      // Worker B
      workerBTurns += 1;
      if (workerBTurns === 1) {
        await writeFile(path.join(stagingDir, "proposal.json"), "{ invalid json", "utf8");
      } else {
        await writeFile(path.join(stagingDir, "scripts", "chk-rogue.py"), FAST_CHECK_SCRIPT, "utf8");
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-rogue",
                kind: "data",
                title: "Rogue primary check from failed repair",
                role: "primary",
                targetClaimIds: ["c-rogue"],
                declaredInputs: ["assay.csv"],
                scriptFile: "scripts/chk-rogue.py",
                params: { input_csv: "assay.csv" },
              },
            ],
            changes: [
              {
                kind: "add-claim",
                claimId: "c-rogue",
                proposedText: "Rogue finding {{chk-rogue:mean_diff}}.",
                proposedEvidence: [{ checkId: "chk-rogue", role: "primary" }],
                reason: "Should never land",
              },
            ],
          }),
          "utf8",
        );
        throw new Error("Simulated repair crash after writing un-normalized proposal");
      }
    });

    const runner = new V2AgentRunner({
      agentPrograms: [program],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      pythonCommand: python3Bin,
      sandboxMode: "workspace-only",
    });

    const launched = await runner.startOrchestratedIntakeRun("proj-repair-ids", projectDir, undefined, {
      onWorkerIngested: async (ing) => {
        if (ing.addedChangeIds.length > 0) {
          await applyFullAutoPolicies(projectDir, { onlyChangeIds: new Set(ing.addedChangeIds) });
        }
      },
    });
    await launched.done;
    await runner.close();

    const afterProj = await readProject(projectDir);
    assert.ok(afterProj.checks["chk-orig"], "Rollback MUST restore original valid check chk-orig when repair replaces it");
    assert.equal(afterProj.checks["chk-swap"], undefined, "Replacement check chk-swap must be discarded by rollback");
    assert.equal(afterProj.checks["chk-rogue"], undefined, "Failed repair proposal must be wiped and never ingested");
    assert.ok(afterProj.claims.some((c) => c.id === "c-orig"), "Original valid claim c-orig must survive");
    assert.ok(!afterProj.claims.some((c) => c.id === "c-rogue"), "Failed repair claim c-rogue must never land");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Council R1 (Astra #3, #7, #8): Q2 read-new-sources scoping, Inconclusive Finding web privacy guard, and malformed proposedRelatedClaimIds isolation", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-r1-scope-privacy-"));
  try {
    const projectDir = path.join(root, "proj-r1-guards");
    const cacheDir = path.join(root, "cache");
    const now = new Date().toISOString();
    await createProjectFolder(projectDir, {
      id: "proj-r1-guards",
      title: "Multi-Q Scope & Privacy Guards",
      question: "Question One about alpha pathways?",
    });
    await writeFile(path.join(projectDir, "sources", "new-note.pdf"), "%PDF-1.4\n", "utf8");
    const baseProj = await readProject(projectDir);
    // Create a genuinely FRESH inconclusive control check (with matching on-disk script/params/result hashes)
    // AND a STALE previously completed control check (missing lastRun) so BOTH cases are tested!
    const freshCheckDir = path.join(projectDir, "checks", "chk-inc-fresh");
    await mkdir(path.join(freshCheckDir, "out"), { recursive: true });
    const freshScript = "print('ok')\n";
    const freshParams = "{}\n";
    const freshResult = JSON.stringify({ metrics: { score: 0.42 }, verdict: "inconclusive", summary: "Fresh inconclusive" });
    await writeFile(path.join(freshCheckDir, "script.py"), freshScript, "utf8");
    await writeFile(path.join(freshCheckDir, "params.json"), freshParams, "utf8");
    await writeFile(path.join(freshCheckDir, "out", "result.json"), freshResult, "utf8");
    const freshInconclusiveCheck: Check = {
      id: "chk-inc-fresh",
      kind: "data",
      role: "control",
      title: "Fresh control check",
      summary: "Fresh inconclusive pilot check",
      dataUnit: { unitIds: ["s1", "s2"], inputHashes: [], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      declaredInputs: [],
      verdict: "inconclusive",
      result: { metrics: { score: 0.42 }, verdict: "inconclusive", summary: "Fresh inconclusive" },
      lastRun: {
        ranAt: now,
        command: "python3",
        args: ["run.py"],
        pythonVersion: "3.13",
        scriptHash: createHash("sha256").update(freshScript, "utf8").digest("hex"),
        paramsHash: createHash("sha256").update(freshParams, "utf8").digest("hex"),
        resultHash: createHash("sha256").update(freshResult, "utf8").digest("hex"),
        inputHashes: {},
        exitCode: 0,
        durationMs: 10,
      },
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };
    const staleInconclusiveCheck: Check = {
      id: "chk-inc-stale",
      kind: "data",
      role: "break-it",
      title: "Stale break-it check",
      summary: "Stale previously completed check",
      dataUnit: { unitIds: ["s1", "s2"], inputHashes: [], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      declaredInputs: [],
      verdict: "inconclusive",
      result: { metrics: { score: 0.42 }, verdict: "inconclusive", summary: "Stale inconclusive" },
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };
    await writeProject(projectDir, {
      ...baseProj,
      questions: [
        { id: "q-1", text: "Question One about alpha pathways?", createdAt: now, updatedAt: now },
        { id: "q-2", text: "Question Two about beta conservation?", createdAt: now, updatedAt: now },
      ],
      checks: { "chk-inc-fresh": freshInconclusiveCheck, "chk-inc-stale": staleInconclusiveCheck },
      claims: [
        {
          id: "c-q1-only",
          text: "Alpha finding belonging only to Q1.",
          evidence: [],
          questionIds: ["q-1"],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "c-inc-finding-fresh",
          text: "Secret unpublished fresh inconclusive pilot outcome from internal cohort.",
          evidence: [{ checkId: "chk-inc-fresh", role: "control" }],
          questionIds: ["q-1"],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "c-inc-finding-stale",
          text: "Secret unpublished stale previously completed pilot outcome from internal cohort.",
          evidence: [{ checkId: "chk-inc-stale", role: "break-it" }],
          questionIds: ["q-1"],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "c-q2-live",
          text: "Beta finding belonging to Q2.",
          evidence: [],
          questionIds: ["q-2"],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      updatedAt: now,
    });

    // 1. Astra #3 + #8: startReadNewSourcesRun scoped to q-2 must pass Q2 text in prompt,
    // reject cross-question edit to c-q1-only, and drop malformed proposedRelatedClaimIds on retire-claim
    // without losing valid sibling add-claim!
    const seenPrompts: string[] = [];
    const { program } = makeScriptedAgentProgram("fake-r1-read", async (req, stagingDir) => {
      seenPrompts.push(req.instruction);
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [],
          changes: [
            {
              kind: "retire-claim",
              claimId: "c-q2-live",
              proposedRelatedClaimIds: ["nonexistent-id"],
              reason: "Malformed retire with forbidden proposedRelatedClaimIds",
            },
            {
              kind: "reword-claim",
              claimId: "c-q1-only",
              proposedText: "Should be blocked because c-q1-only is outside Q2 scope.",
              reason: "Cross-question edit",
            },
            {
              kind: "add-claim",
              claimId: "c-q2-new",
              proposedText: "Beta conservation holds in the new source.",
              proposedRelatedClaimIds: ["c-q2-live"],
              reason: "Valid Q2 sibling finding",
            },
          ],
          answerSummary: "Beta conservation is supported by the new note.",
        }),
        "utf8",
      );
    });

    const runner = new V2AgentRunner({
      agentPrograms: [program],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
    });

    const readLaunch = await runner.startReadNewSourcesRun("proj-r1-guards", projectDir, ["new-note.pdf"], {
      questionId: "q-2",
    });
    const readOutcome = await readLaunch.done;
    assert.equal(readOutcome.stopped, false);
    assert.equal(readOutcome.error, undefined, `Read new source must not fail on malformed sibling: ${readOutcome.error}`);
    assert.ok(seenPrompts[0]?.includes("Question Two about beta conservation?"), "Prompt must use Q2 text, not Q1");
    assert.ok(seenPrompts[0]?.includes('"activeQuestionId": "q-2"'), "Prompt must carry activeQuestionId q-2");

    const afterRead = await readProject(projectDir);
    assert.ok(
      afterRead.trackedChanges.some((c) => c.claimId === "c-q2-new" && c.kind === "add-claim"),
      "Valid sibling add-claim c-q2-new must survive when malformed retire-claim is dropped",
    );
    assert.ok(
      !afterRead.trackedChanges.some((c) => c.claimId === "c-q1-only"),
      "Cross-question edit to Q1-only claim must be blocked during Q2 read-new-sources",
    );
    assert.ok(
      !afterRead.trackedChanges.some((c) => c.kind === "retire-claim" && c.claimId === "c-q2-live"),
      "Malformed retire-claim carrying proposedRelatedClaimIds must be dropped cleanly",
    );

    // 2. Astra #7: Completed Inconclusive Finding (executedCheckIds non-empty, primaryStatus === 'untested')
    // must NOT leak verbatim into Turn A discovery dataGaps.nextTest!
    const searchPrompts: string[] = [];
    const { program: searchProg } = makeScriptedAgentProgram("fake-r1-search", async (req, stagingDir) => {
      searchPrompts.push(req.instruction);
      await writeFile(path.join(stagingDir, "candidates.json"), JSON.stringify({ candidates: [] }), "utf8");
    });
    const searchRunner = new V2AgentRunner({
      agentPrograms: [searchProg],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
    });
    const searchLaunch = await searchRunner.startSearchRun("proj-r1-guards", projectDir, {
      recommendOnly: true,
      questionId: "q-1",
    });
    await searchLaunch.done;
    await searchRunner.close();
    await runner.close();

    // Verify preconditions: c-inc-finding-fresh has isStale=false & primaryStatus="untested",
    // while c-inc-finding-stale has isStale=true & primaryStatus="untested".
    const preSearchProj = await readProject(projectDir);
    const preSearchEval = evaluateProject(preSearchProj, await readOnDiskCheckHashes(projectDir, preSearchProj));
    assert.equal(preSearchEval.checkFreshness["chk-inc-fresh"]?.isStale, false);
    assert.equal(preSearchEval.checkFreshness["chk-inc-stale"]?.isStale, true);
    assert.equal(preSearchEval.claims.find((c) => c.claim.id === "c-inc-finding-fresh")?.primaryStatus, "untested");
    assert.equal(preSearchEval.claims.find((c) => c.claim.id === "c-inc-finding-stale")?.primaryStatus, "untested");

    assert.ok(searchPrompts.length >= 1);
    assert.ok(
      searchPrompts.every((p) => !p.includes("Secret unpublished fresh inconclusive pilot outcome")),
      "Fresh completed Inconclusive Finding must never leak into Turn A web discovery brief",
    );
    assert.ok(
      searchPrompts.every((p) => !p.includes("Secret unpublished stale previously completed pilot outcome")),
      "Stale previously completed Finding must never leak into Turn A web discovery brief",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Council R2 (Astra #4): topological acceptance order preserves proposedRelatedClaimIds and explainsClaimId chains in both applyDirectRunPolicy and applyFullAutoPolicies", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-r2-topo-order-"));
  try {
    const projectDir = path.join(root, "proj-topo");
    const now = new Date().toISOString();
    await createProjectFolder(projectDir, {
      id: "proj-topo",
      title: "Dependency Ordering",
      question: "How do findings and hypotheses chain?",
    });

    // Deliberately put dependent claims BEFORE the claims they depend on:
    // 1. hyp-rival explains c-mid (proposedExplainsClaimId: c-mid)
    // 2. c-mid relates to c-root (proposedRelatedClaimIds: [c-root])
    // 3. c-root has no dependencies
    // Topological order MUST accept c-root -> c-mid -> hyp-rival so BOTH links survive!
    let proj = await readProject(projectDir);
    proj = proposeChange(
      proj,
      {
        id: "chg-hyp-rival",
        kind: "add-claim",
        claimId: "hyp-rival",
        proposedText: "Rival hypothesis explaining mid finding.",
        proposedExplainsClaimId: "c-mid",
        proposedNeedsData: "Need independent replication cohort to test rival.",
        reason: "Rival explanation",
      },
      "agent",
      now,
    );
    proj = proposeChange(
      proj,
      {
        id: "chg-c-mid",
        kind: "add-claim",
        claimId: "c-mid",
        proposedText: "Mid finding related to root finding.",
        proposedRelatedClaimIds: ["c-root"],
        reason: "Mid finding",
      },
      "agent",
      now,
    );
    proj = proposeChange(
      proj,
      {
        id: "chg-c-root",
        kind: "add-claim",
        claimId: "c-root",
        proposedText: "Root finding.",
        reason: "Root finding",
      },
      "agent",
      now,
    );

    // 1. Verify applyDirectRunPolicy preserves the entire dependency chain.
    const directResult = applyDirectRunPolicy(proj, evaluateProject(proj));
    assert.equal(directResult.rejectedPolicyIds.length, 0);
    assert.equal(directResult.acceptedChangeIds.length, 3);
    assert.deepEqual(
      directResult.project.claims.find((c) => c.id === "c-mid")?.relatedClaimIds,
      ["c-root"],
      "applyDirectRunPolicy must preserve proposedRelatedClaimIds when target appears later",
    );
    assert.equal(
      directResult.project.claims.find((c) => c.id === "hyp-rival")?.explainsClaimId,
      "c-mid",
      "applyDirectRunPolicy must accept causal rival whose parent finding also has relatedClaimIds",
    );

    // 2. Verify applyFullAutoPolicies preserves the exact same dependency chain.
    await writeProject(projectDir, proj);
    const autoResult = await applyFullAutoPolicies(projectDir);
    assert.equal(autoResult.rejectedPolicyIds.length, 0);
    assert.equal(autoResult.acceptedChangeIds.length, 3);
    const afterAuto = await readProject(projectDir);
    assert.deepEqual(
      afterAuto.claims.find((c) => c.id === "c-mid")?.relatedClaimIds,
      ["c-root"],
      "applyFullAutoPolicies must preserve proposedRelatedClaimIds when target appears later",
    );
    assert.equal(
      afterAuto.claims.find((c) => c.id === "hyp-rival")?.explainsClaimId,
      "c-mid",
      "applyFullAutoPolicies must accept causal rival whose parent finding appears later",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("v1.4.3 Track B: multi-file row fingerprinting, partialFailures, synthesis unlinked-ref rejection, and synthesisError surfacing", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-trackb-polish-"));
  const projectDir = path.join(root, "proj-trackb-polish");
  const cacheDir = path.join(root, "cache");
  try {
    await mkdir(path.join(projectDir, "sources"), { recursive: true });
    const trainCsv = [
      "sample_id,site,condition,value",
      "S1,SiteA,vehicle,10.0",
      "S2,SiteA,treated,18.0",
      "S3,SiteB,vehicle,10.5",
      "S4,SiteB,treated,18.5",
      "",
    ].join("\n");
    const testCsv = [
      "sample_id,site,condition,value",
      "S1,SiteA,vehicle,10.0",
      "S5,SiteC,vehicle,9.8",
      "S6,SiteC,treated,17.8",
      "",
    ].join("\n");
    const overlapCsv = [
      "sample_id,site,condition,value",
      "S2,SiteA,treated,18.0",
      "S9,SiteD,vehicle,10.1",
      "S10,SiteD,treated,18.1",
      "",
    ].join("\n");
    await writeFile(path.join(projectDir, "sources", "train.csv"), trainCsv, "utf-8");
    await writeFile(path.join(projectDir, "sources", "test.csv"), testCsv, "utf-8");
    await writeFile(path.join(projectDir, "sources", "overlap.csv"), overlapCsv, "utf-8");

    await createProjectFolder(projectDir, {
      id: "proj-trackb-polish",
      title: "Track B Polish Tests",
      question: "Does treatment increase value across cohorts?",
    });

    // 1. Multi-file tabular row fingerprinting across train.csv + test.csv catches shared rows with overlap.csv
    //    and sums duplicate row counts cleanly across files.
    const multiStaging = path.join(root, "staging-multi-fp");
    await mkdir(path.join(multiStaging, "scripts"), { recursive: true });
    await writeFile(path.join(multiStaging, "scripts", "chk-multi.py"), FAST_CHECK_SCRIPT, "utf-8");
    await writeFile(path.join(multiStaging, "scripts", "chk-overlap.py"), FAST_CHECK_SCRIPT, "utf-8");
    await writeFile(
      path.join(multiStaging, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-multi",
            kind: "data",
            title: "Multi-file train+test analysis",
            role: "primary",
            declaredInputs: ["train.csv", "test.csv"],
            unitColumn: "sample_id",
            unitKind: "global",
            scriptFile: "scripts/chk-multi.py",
            params: { input_csv: "train.csv" },
          },
          {
            id: "chk-overlap",
            kind: "data",
            title: "Overlap cohort analysis",
            role: "replication",
            declaredInputs: ["overlap.csv"],
            unitColumn: "sample_id",
            unitKind: "global",
            scriptFile: "scripts/chk-overlap.py",
            params: { input_csv: "overlap.csv" },
          },
        ],
        changes: [
          {
            kind: "add-claim",
            claimId: "claim-multi",
            proposedText: "Treatment increases value by {{chk-multi:mean_diff}}.",
            proposedEvidence: [{ checkId: "chk-multi", role: "primary" }],
            reason: "Multi-file check",
          },
        ],
      }),
      "utf-8",
    );

    const multiIngest = await ingestAgentProposal(
      projectDir,
      "run-multi-fp",
      { actor: "agent", agentProgram: "TrackBFake", model: "fake-1" },
      { stagingDir: multiStaging, sandboxMode: "workspace-only" },
    );
    const multiCheck = multiIngest.after.project.checks["chk-multi"];
    const overlapCheck = multiIngest.after.project.checks["chk-overlap"];
    assert.ok(multiCheck, "Expected chk-multi to be ingested");
    assert.ok(overlapCheck, "Expected chk-overlap to be ingested");
    const multiRowCounts = Object.values(multiCheck.dataUnit.rowFingerprintCounts);
    assert.equal(multiRowCounts.length, 6, "Expected 6 distinct rows across train.csv (4) and test.csv (3, 1 shared S1)");
    assert.equal(
      multiRowCounts.reduce((sum, n) => sum + n, 0),
      7,
      "Expected duplicate S1 row across train.csv + test.csv to sum counts to 7 total rows",
    );
    assert.equal(multiRowCounts.includes(2), true, "Expected shared row S1 count to be summed to 2");
    assert.deepEqual(
      [...multiCheck.dataUnit.unitIds].sort(),
      ["S1", "S2", "S3", "S4", "S5", "S6"],
      "Expected unitIds merged across both tabular files",
    );
    assert.equal(multiCheck.dataUnit.inputHashes.length, 2, "Expected both CSV file hashes recorded");

    // Verify row-fingerprint overlap detection works even if unitIds were absent (test row multiset directly).
    const multiRowOnly = { ...multiCheck.dataUnit, unitIds: [], inputHashes: ["hash-a"] };
    const overlapRowOnly = { ...overlapCheck.dataUnit, unitIds: [], inputHashes: ["hash-b"] };
    const rel = classifyDataRelation(multiRowOnly, overlapRowOnly);
    assert.equal(rel.relation, "overlapping", "Shared row S2 between multi-file check and overlap.csv must be detected as overlapping");

    // 2. Partial worker failure surfaces `partialFailures` on V2RunOutcome instead of dropping worker errors.
    const { program: partialProgram } = makeScriptedAgentProgram("PartialFailProg", async (req, stagingDir) => {
      if (req.instruction.includes("You are the Research Orchestrator")) {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            workstreams: [
              { id: "ws-ok", title: "Valid cohort check", goal: "Run train.csv check.", kind: "data", estimatedSpeed: "fast" },
              { id: "ws-bad", title: "Failing cohort check", goal: "Fail cleanly.", kind: "data", estimatedSpeed: "fast" },
            ],
          }),
          "utf-8",
        );
        return;
      }
      if (stagingDir.includes("ws-bad")) {
        throw new Error("Worker ws-bad crashed with simulated provider error");
      }
      await writeFile(path.join(stagingDir, "scripts", "chk-ws-ok.py"), FAST_CHECK_SCRIPT, "utf-8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: "chk-ws-ok",
              kind: "data",
              title: "Worker OK check",
              role: "primary",
              declaredInputs: ["train.csv"],
              scriptFile: "scripts/chk-ws-ok.py",
              params: { input_csv: "train.csv" },
            },
          ],
          changes: [
            {
              kind: "add-claim",
              claimId: "claim-ws-ok",
              proposedText: "Treatment improves outcome by {{chk-ws-ok:mean_diff}}.",
              proposedEvidence: [{ checkId: "chk-ws-ok", role: "primary" }],
              reason: "Worker 1 succeeded",
            },
          ],
        }),
        "utf-8",
      );
    });
    const partialRunner = new V2AgentRunner({
      agentPrograms: [partialProgram],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
    });
    const partialLaunch = await partialRunner.startOrchestratedIntakeRun("proj-trackb-polish", projectDir);
    const partialOutcome = await partialLaunch.done;
    assert.equal(partialOutcome.error, undefined, "Run should not fail fatally when one worker succeeds");
    assert.ok(partialOutcome.partialFailures, "Expected partialFailures when 1 of 2 workers fails");
    assert.equal(partialOutcome.partialFailures.succeeded, 1);
    assert.equal(partialOutcome.partialFailures.failed, 1);
    assert.equal(partialOutcome.partialFailures.errors.length, 1);
    assert.match(partialOutcome.partialFailures.errors[0]!, /simulated provider error/);
    await partialRunner.close();

    // 3. Wave synthesis rejects target claim rewords referencing a check NOT linked in targetClaim.evidence!
    await withProjectLock(projectDir, async () => {
      const cur = await readProject(projectDir);
      const now = new Date().toISOString();
      const targetClaim = {
        id: "claim-reword-target",
        text: "Original target claim text.",
        evidence: [],
        plannedTests: [{ id: "pt-reword-1", text: "Test on train.csv", role: "primary" as const }],
        reviewState: "unreviewed" as const,
        authoredBy: { actor: "agent" as const, agentProgram: "TrackBFake", model: "fake-1" },
        createdAt: now,
        updatedAt: now,
      };
      await writeProject(projectDir, { ...cur, claims: [...cur.claims, targetClaim] });
    });

    const { program: badRefSynthProgram } = makeScriptedAgentProgram("BadRefSynthProg", async (_req, stagingDir) => {
      if (stagingDir.includes("synth-")) {
        // References chk-overlap (exists in project.checks, NOT linked in claim-reword-target.evidence!)
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            answerSummary: "Summary after testing target claim.",
            refinedTargetClaimText: "Broken reword referencing unlinked check {{chk-overlap:mean_diff}}.",
          }),
          "utf-8",
        );
        return;
      }
      await writeFile(path.join(stagingDir, "scripts", "chk-reword-ok.py"), FAST_CHECK_SCRIPT, "utf-8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: "chk-reword-ok",
              kind: "data",
              title: "Linked primary check",
              role: "primary",
              targetClaimIds: ["claim-reword-target"],
              declaredInputs: ["train.csv"],
              scriptFile: "scripts/chk-reword-ok.py",
              params: { input_csv: "train.csv" },
            },
          ],
          changes: [],
        }),
        "utf-8",
      );
    });
    const badRefRunner = new V2AgentRunner({
      agentPrograms: [badRefSynthProgram],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
    });
    const badRefLaunch = await badRefRunner.startOrchestratedAskRun(
      "proj-trackb-polish",
      projectDir,
      "Test target claim",
      { claimId: "claim-reword-target" },
    );
    const badRefOutcome = await badRefLaunch.done;
    assert.equal(badRefOutcome.error, undefined);
    const afterBadRefProj = await readProject(projectDir);
    const afterBadRefHashes = await readOnDiskCheckHashes(projectDir, afterBadRefProj);
    const afterBadRefEval = evaluateProject(afterBadRefProj, afterBadRefHashes);
    const targetEval = afterBadRefEval.claims.find((c) => c.claim.id === "claim-reword-target");
    assert.ok(targetEval);
    assert.equal(
      targetEval.claim.text,
      "Original target claim text.",
      "Synthesis reword with unlinked {{chk-overlap:mean_diff}} must be rejected",
    );
    assert.notEqual(
      targetEval.primaryStatus,
      "stale",
      "Claim must NOT be turned into stale / Needs rerun by an unlinked synthesis ref",
    );
    await badRefRunner.close();

    // 4. Wave synthesis error surfaces `synthesisError` on V2RunOutcome while keeping landed findings intact!
    const { program: synthFailProgram } = makeScriptedAgentProgram("SynthFailProg", async (req, stagingDir) => {
      if (stagingDir.includes("synth-")) {
        throw new Error("Simulated synthesis model crash");
      }
      if (req.instruction.includes("You are the Research Orchestrator")) {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            workstreams: [
              { id: "ws-s1", title: "Synth test worker 1", goal: "Run train.csv check.", kind: "data", estimatedSpeed: "fast" },
              { id: "ws-s2", title: "Synth test worker 2", goal: "Run test.csv check.", kind: "data", estimatedSpeed: "fast" },
            ],
          }),
          "utf-8",
        );
        return;
      }
      const isSecond = stagingDir.includes("ws-s2");
      const chkId = isSecond ? "chk-synth-w2" : "chk-synth-w1";
      const claimId = isSecond ? "claim-synth-w2" : "claim-synth-w1";
      await writeFile(path.join(stagingDir, "scripts", `${chkId}.py`), FAST_CHECK_SCRIPT, "utf-8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: chkId,
              kind: "data",
              title: `Worker ${isSecond ? "2" : "1"} check`,
              role: "primary",
              declaredInputs: [isSecond ? "test.csv" : "train.csv"],
              scriptFile: `scripts/${chkId}.py`,
              params: { input_csv: isSecond ? "test.csv" : "train.csv" },
            },
          ],
          changes: [
            {
              kind: "add-claim",
              claimId,
              proposedText: `Worker ${isSecond ? "2" : "1"} finding {{${chkId}:mean_diff}}.`,
              proposedEvidence: [{ checkId: chkId, role: "primary" }],
              reason: "Worker landed finding",
            },
          ],
        }),
        "utf-8",
      );
    });
    const synthFailRunner = new V2AgentRunner({
      agentPrograms: [synthFailProgram],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
    });
    const synthFailLaunch = await synthFailRunner.startOrchestratedAskRun(
      "proj-trackb-polish",
      projectDir,
      "Compare train and test cohorts in parallel",
    );
    const synthFailOutcome = await synthFailLaunch.done;
    assert.equal(synthFailOutcome.error, undefined, "Synthesis error must remain non-fatal so findings stay intact");
    assert.ok(synthFailOutcome.synthesisError, "Expected synthesisError to be surfaced on V2RunOutcome");
    assert.match(synthFailOutcome.synthesisError, /Simulated synthesis model crash/);
    assert.ok(
      (synthFailOutcome.ingestion?.addedCheckIds.length ?? 0) >= 2,
      "Both worker checks must survive even when synthesis fails",
    );

    // 5. V2AgentRunner.startSearchRun propagates background: true onto V2ActiveRunReport!
    const bgSearchLaunch = await synthFailRunner.startSearchRun("proj-trackb-polish", projectDir, {
      recommendOnly: true,
      background: true,
      kind: "papers",
    });
    assert.equal(bgSearchLaunch.report.background, true, "startSearchRun must set report.background = true");
    await bgSearchLaunch.done;

    await synthFailRunner.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("v1.4.3 Council R1 (Astra #2/#3/#4/#5, Fable #2/#3/#4, Opus H2/H3): corrupt-check privacy, multi-file unitIds/malformed CSV/rerun parity, and synthesis live-ref guard", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v143-council-r1-"));
  try {
    const projectDir = path.join(root, "proj-v143-r1");
    const cacheDir = path.join(root, "cache");
    const python3Bin = findSystemCommand("python3", []);
    assert.ok(python3Bin, "python3 must be available");
    await createProjectFolder(projectDir, {
      id: "proj-v143-r1",
      title: "v1.4.3 Council R1 Regressions",
      question: "Does treatment shift primary endpoints?",
    });

    const sourcesDir = path.join(projectDir, "sources");
    const csvA = path.join(sourcesDir, "a.csv");
    const csvBlankId = path.join(sourcesDir, "b-blank-id.csv");
    const csvMalformedSecondary = path.join(sourcesDir, "c-malformed.csv");
    await writeFile(csvA, "sample_id,group,val\nS1,treated,20\nS2,control,10\n", "utf8");
    await writeFile(csvBlankId, "sample_id,group,val\n,treated,22\nS9,control,11\n", "utf8");
    await writeFile(csvMalformedSecondary, 'group,val\n"unterminated,21\n', "utf8");

    // 1. Astra #3 / Fable #3 / Opus H3: incomplete sample IDs in one table MUST clear unitIds for the whole check
    // while retaining rowFingerprintCounts so overlapping datasets cannot be falsely marked disjoint!
    const partialIdUnit = await extractMultiFileTabularDataUnit(
      [
        { relPath: "a.csv", absPath: csvA, isTabular: true },
        { relPath: "b-blank-id.csv", absPath: csvBlankId, isTabular: true },
      ],
      {
        unitColumn: "sample_id",
        unitKind: "global",
        cohortIds: ["cohort-1"],
        derivedFromHashes: [],
      },
    );
    assert.deepEqual(partialIdUnit.unitIds, [], "Incomplete sample IDs across multi-file inputs must clear unitIds");
    assert.equal(partialIdUnit.unitKind, undefined, "unitKind must be omitted when unitIds are cleared");
    assert.equal(partialIdUnit.unitColumn, undefined, "unitColumn must be omitted when unitIds are cleared");
    assert.ok(
      Object.keys(partialIdUnit.rowFingerprintCounts).length >= 3,
      "Row fingerprints must still be retained when unitIds are cleared",
    );

    // 2. Opus H2 / Fable #4: unparseable secondary CSV must NOT throw;
    // preserves both inputHashes, marks rowFingerprintsTruncated: true, and clears unitIds.
    const malformedSecondaryUnit = await extractMultiFileTabularDataUnit(
      [
        { relPath: "a.csv", absPath: csvA, isTabular: true },
        { relPath: "c-malformed.csv", absPath: csvMalformedSecondary, isTabular: true },
      ],
      {
        unitColumn: "sample_id",
        unitKind: "global",
        cohortIds: ["cohort-2"],
        derivedFromHashes: [],
      },
    );
    assert.equal(malformedSecondaryUnit.inputHashes.length, 2, "Both input hashes must be preserved");
    assert.equal(malformedSecondaryUnit.rowFingerprintsTruncated, true, "Unparseable secondary CSV must set truncated flag");
    assert.deepEqual(malformedSecondaryUnit.unitIds, [], "Unparseable secondary CSV must clear unitIds");

    // 3. Astra #2: corrupt check placeholder must NOT expose its finding to Turn A web discovery!
    const now = new Date().toISOString();
    const baseProj = await readProject(projectDir);
    const corruptCheckDir = path.join(projectDir, "checks", "chk-corrupt-priv");
    await mkdir(corruptCheckDir, { recursive: true });
    await writeFile(path.join(corruptCheckDir, "check.json"), "{corrupt-json", "utf8");
    await writeProject(projectDir, {
      ...baseProj,
      claims: [
        {
          id: "c-corrupt-finding",
          text: "Confidential pilot result whose check became corrupt on disk.",
          evidence: [{ checkId: "chk-corrupt-priv", role: "primary" }],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      updatedAt: now,
    });

    const searchPrompts: string[] = [];
    const { program: searchProg } = makeScriptedAgentProgram("fake-r1-corrupt-priv", async (req, stagingDir) => {
      searchPrompts.push(req.instruction);
      await writeFile(path.join(stagingDir, "candidates.json"), JSON.stringify({ candidates: [] }), "utf8");
    });
    const runner = new V2AgentRunner({
      agentPrograms: [searchProg],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      pythonCommand: python3Bin,
      sandboxMode: "workspace-only",
    });
    const searchLaunch = await runner.startSearchRun("proj-v143-r1", projectDir, {
      recommendOnly: true,
      background: true,
    });
    await searchLaunch.done;
    assert.ok(searchPrompts.length >= 1);
    assert.ok(
      searchPrompts.every((p) => !p.includes("Confidential pilot result")),
      "Finding linked to a corrupt check placeholder must never leak into Turn A web discovery",
    );

    // 3b. Astra R2 High #3 & R3 High #2/#3: multiline Ask queries matching long or short (<20 char)
    // unpublished findings OR newline-split uploaded filenames MUST be stripped before Turn A web discovery!
    await writeFile(path.join(projectDir, "sources", "Secret Trial.csv"), "id,val\n1,2\n", "utf8");
    const withShortFinding = await readProject(projectDir);
    await writeProject(projectDir, {
      ...withShortFinding,
      claims: [
        ...withShortFinding.claims,
        {
          id: "c-short-finding",
          text: "FOXP3 decreased.",
          evidence: [{ checkId: "chk-corrupt-priv", role: "primary" }],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      updatedAt: now,
    });

    searchPrompts.length = 0;
    const multilineSearchLaunch = await runner.startSearchRun("proj-v143-r1", projectDir, {
      query: "Search PubMed for Confidential pilot result\nwhose check became corrupt on disk.",
      kind: "papers",
    });
    await multilineSearchLaunch.done;
    assert.ok(searchPrompts.length >= 1);
    assert.ok(
      searchPrompts.every((p) => !p.includes("Confidential pilot result")),
      "Multiline Ask query matching an unpublished finding must be stripped before Turn A web discovery",
    );

    searchPrompts.length = 0;
    const shortFindingSearchLaunch = await runner.startSearchRun("proj-v143-r1", projectDir, {
      query: "Search PubMed for FOXP3\ndecreased.",
      kind: "papers",
    });
    await shortFindingSearchLaunch.done;
    assert.ok(searchPrompts.length >= 1);
    assert.ok(
      searchPrompts.every((p) => !p.toLowerCase().includes("foxp3")),
      "Short (<20 char) unpublished finding split across newline must be stripped before Turn A web discovery",
    );

    // Astra R4 High #2: curly-quoted short finding must ALSO be caught via Unicode boundaries!
    searchPrompts.length = 0;
    const curlyQuotedShortLaunch = await runner.startSearchRun("proj-v143-r1", projectDir, {
      query: "Search PubMed for \u201cFOXP3 decreased.\u201d",
      kind: "papers",
    });
    await curlyQuotedShortLaunch.done;
    assert.ok(searchPrompts.length >= 1);
    assert.ok(
      searchPrompts.every((p) => !p.toLowerCase().includes("foxp3")),
      "Curly-quoted short unpublished finding must be stripped before Turn A web discovery",
    );

    // Astra R4 High #3 + Standards Medium: double-spaced uploaded filename & multiline filename in query AND question!
    await writeFile(path.join(projectDir, "sources", "Double  Spaced.csv"), "id,val\n1,2\n", "utf8");
    const withMultilineQuestion = await readProject(projectDir);
    await writeProject(projectDir, {
      ...withMultilineQuestion,
      question: "Does treatment work in Secret\nTrial.csv?",
      updatedAt: now,
    });

    searchPrompts.length = 0;
    const splitFilenameSearchLaunch = await runner.startSearchRun("proj-v143-r1", projectDir, {
      query: "Search PubMed for Secret\nTrial.csv",
      kind: "papers",
    });
    await splitFilenameSearchLaunch.done;
    assert.ok(searchPrompts.length >= 1);
    assert.ok(
      searchPrompts.every((p) => !p.includes("Trial.csv") && !p.includes("Secret")),
      "Uploaded filename split across newline in query or project question must be completely absent from Turn A prompt",
    );

    searchPrompts.length = 0;
    const doubleSpaceFilenameLaunch = await runner.startSearchRun("proj-v143-r1", projectDir, {
      query: "Search PubMed for Double Spaced.csv",
      kind: "papers",
    });
    await doubleSpaceFilenameLaunch.done;
    assert.ok(searchPrompts.length >= 1);
    assert.ok(
      searchPrompts.every((p) => !p.includes("Spaced.csv") && !p.includes("Double")),
      "Uploaded filename with consecutive spaces must still be caught when queried with single space",
    );

    // 4. Astra #5 / Fable #2 / Opus M3: wave synthesis reword that drops an existing live {{chk:metric}} ref
    // MUST NOT auto-accept over an unreviewed target claim (must be proposed as pending instead).
    const synthProjDir = path.join(root, "proj-v143-synth-ref");
    await createProjectFolder(synthProjDir, {
      id: "proj-v143-synth-ref",
      title: "Synthesis Live Ref Guard",
      question: "Does treatment raise values?",
    });
    await writeFile(path.join(synthProjDir, "sources", "assay.csv"), ASSAY_CSV, "utf8");
    const synthBase = await readProject(synthProjDir);
    const liveCheckDir = path.join(synthProjDir, "checks", "chk-live-1");
    await mkdir(path.join(liveCheckDir, "out"), { recursive: true });
    await writeFile(path.join(liveCheckDir, "script.py"), FAST_CHECK_SCRIPT, "utf8");
    await writeFile(path.join(liveCheckDir, "params.json"), '{"input_csv":"assay.csv"}\n', "utf8");
    const liveResultJson = JSON.stringify({ metrics: { mean_diff: 10.5 }, verdict: "supports", summary: "ok" });
    await writeFile(path.join(liveCheckDir, "out", "result.json"), liveResultJson, "utf8");
    const liveCheck: Check = {
      id: "chk-live-1",
      kind: "data",
      role: "primary",
      title: "Live check",
      summary: "ok",
      declaredInputs: ["assay.csv"],
      dataUnit: {
        unitIds: [],
        inputHashes: [createHash("sha256").update(ASSAY_CSV, "utf8").digest("hex")],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: {},
      },
      verdict: "supports",
      result: { metrics: { mean_diff: 10.5 }, verdict: "supports", summary: "ok" },
      lastRun: {
        ranAt: now,
        command: "python3",
        args: ["script.py"],
        pythonVersion: "3.13",
        scriptHash: createHash("sha256").update(FAST_CHECK_SCRIPT, "utf8").digest("hex"),
        paramsHash: createHash("sha256").update('{"input_csv":"assay.csv"}\n', "utf8").digest("hex"),
        resultHash: createHash("sha256").update(liveResultJson, "utf8").digest("hex"),
        inputHashes: { "assay.csv": createHash("sha256").update(ASSAY_CSV, "utf8").digest("hex") },
        exitCode: 0,
        durationMs: 10,
      },
      authoredBy: { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
      createdAt: now,
    };
    await writeProject(synthProjDir, {
      ...synthBase,
      checks: { "chk-live-1": liveCheck },
      claims: [
        {
          id: "c-target-ref",
          text: "Treatment increases output by {{chk-live-1:mean_diff}}.",
          evidence: [{ checkId: "chk-live-1", role: "primary" }],
          reviewState: "unreviewed",
          plannedTests: [{ id: "pt-1", text: "Verify across replicate groups", role: "control" }],
          authoredBy: { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      updatedAt: now,
    });

    const { program: synthRefProg } = makeScriptedAgentProgram("fake-r1-synth-ref", async (req, stagingDir) => {
      if (req.instruction.includes("You are synthesizing the results of a completed parallel investigation wave")) {
        // Attempt to replace {{chk-live-1:mean_diff}} with hardcoded literal "10.5"!
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            answerSummary: "Treatment raises output.",
            refinedTargetClaimText: "Treatment increases output by 10.5 units.",
            hypotheses: [],
          }),
          "utf8",
        );
        return;
      }
      await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
      await writeFile(path.join(stagingDir, "scripts", "chk-ctrl.py"), FAST_CHECK_SCRIPT, "utf8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: "chk-ctrl",
              kind: "data",
              title: "Control check",
              role: "control",
              targetClaimIds: ["c-target-ref"],
              declaredInputs: ["assay.csv"],
              scriptFile: "scripts/chk-ctrl.py",
              params: { input_csv: "assay.csv" },
            },
          ],
          changes: [],
        }),
        "utf8",
      );
    });
    const synthRefRunner = new V2AgentRunner({
      agentPrograms: [synthRefProg],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      pythonCommand: python3Bin,
      sandboxMode: "workspace-only",
    });
    const testLaunch = await synthRefRunner.startOrchestratedAskRun(
      "proj-v143-synth-ref",
      synthProjDir,
      "Test c-target-ref",
      { claimId: "c-target-ref" },
    );
    const synthOutcome = await testLaunch.done;
    await synthRefRunner.close();
    await runner.close();

    const afterSynth = await readProject(synthProjDir);
    const targetAfter = afterSynth.claims.find((c) => c.id === "c-target-ref");
    assert.equal(
      targetAfter?.text,
      "Treatment increases output by {{chk-live-1:mean_diff}}.",
      "Synthesis reword dropping live {{chk-live-1:mean_diff}} must NOT overwrite the claim automatically",
    );
    const queuedReword = afterSynth.trackedChanges.find(
      (tc) => tc.kind === "reword-claim" && tc.claimId === "c-target-ref" && tc.status === "pending",
    );
    assert.ok(
      queuedReword !== undefined,
      "Synthesis reword dropping live ref must be queued as pending for scientist review instead",
    );
    // Astra M1 / Opus M1: queued synthesis rewording must NOT be in addedChangeIds so the server's
    // post-run applyDirectRunPolicy preserves it as pending instead of rejecting it.
    assert.equal(
      synthOutcome.ingestion?.addedChangeIds.includes(queuedReword.id),
      false,
      "Queued synthesis rewording must stay excluded from addedChangeIds so applyDirectRunPolicy preserves it",
    );

    // 5. Astra R2 M6: invalid synthesis JSON ({} without answerSummary) must surface synthesisError!
    await writeProject(synthProjDir, {
      ...afterSynth,
      claims: afterSynth.claims.map((c) =>
        c.id === "c-target-ref"
          ? { ...c, plannedTests: [{ id: "pt-empty-synth", text: "Verify replicate", role: "control" as const }] }
          : c,
      ),
      updatedAt: new Date().toISOString(),
    });
    const { program: emptySynthProg } = makeScriptedAgentProgram("fake-r2-empty-synth", async (req, stagingDir) => {
      if (req.instruction.includes("You are synthesizing the results of a completed parallel investigation wave")) {
        await writeFile(path.join(stagingDir, "proposal.json"), "{}", "utf8");
        return;
      }
      await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
      await writeFile(path.join(stagingDir, "scripts", "chk-empty-s.py"), FAST_CHECK_SCRIPT, "utf8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: "chk-empty-s",
              kind: "data",
              title: "Control check",
              role: "control",
              targetClaimIds: ["c-target-ref"],
              declaredInputs: ["assay.csv"],
              scriptFile: "scripts/chk-empty-s.py",
              params: { input_csv: "assay.csv" },
            },
          ],
          changes: [],
        }),
        "utf8",
      );
    });
    const emptySynthRunner = new V2AgentRunner({
      agentPrograms: [emptySynthProg],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      pythonCommand: python3Bin,
      sandboxMode: "workspace-only",
    });
    const emptySynthLaunch = await emptySynthRunner.startOrchestratedAskRun(
      "proj-v143-synth-ref",
      synthProjDir,
      "Re-check c-target-ref",
      { claimId: "c-target-ref" },
    );
    const emptySynthOutcome = await emptySynthLaunch.done;
    await emptySynthRunner.close();
    assert.ok(
      typeof emptySynthOutcome.synthesisError === "string" && emptySynthOutcome.synthesisError.length > 0,
      "Empty synthesis object {} without valid answerSummary must surface synthesisError",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("v1.4.4 on-demand check environment: per-check resolvePythonEnv(envSpec), flag rejection, and isolated install failure", async () => {
  const python3Bin = findSystemCommand("python3", []) ?? "python3";
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v144-envspec-"));
  const cacheDir = path.join(root, "cache");
  const projectDir = path.join(root, "proj-envspec");
  await mkdir(cacheDir, { recursive: true });
  try {
    await createProjectFolder(projectDir, {
      id: "proj-envspec",
      title: "On-demand environment test",
      question: "Does treatment raise assay values?",
    });
    await writeFile(path.join(projectDir, "sources", "assay.csv"), ASSAY_CSV, "utf8");

    // Verify initial intake vs follow-up Ask worker runtime guidance directly on createWorkerTaskPrompt:
    const projectForPrompt = await readProject(projectDir);
    const sampleWs = {
      id: "ws-cnn",
      title: "Train CNN follow-up",
      kind: "data" as const,
      goal: "Train a PyTorch CNN",
      estimatedSpeed: "medium" as const,
    };
    const intakeWorkerPrompt = createWorkerTaskPrompt(projectForPrompt, sampleWs, [sampleWs], ["assay.csv"]);
    assert.ok(
      intakeWorkerPrompt.includes("do NOT train neural networks"),
      "Initial intake worker prompt must stay fast and interpretable",
    );
    const followUpWorkerPrompt = createWorkerTaskPrompt(projectForPrompt, sampleWs, [sampleWs], ["assay.csv"], {
      isFollowUp: true,
    });
    assert.ok(
      followUpWorkerPrompt.includes("deeper follow-up models") && followUpWorkerPrompt.includes("300 s"),
      "Follow-up Ask worker prompt (isFollowUp: true) must allow deeper models and on-demand packages within 300 s",
    );
    assert.equal(
      followUpWorkerPrompt.includes("do NOT train neural networks"),
      false,
      "Follow-up Ask worker prompt must not carry first-pass neural-network prohibition",
    );

    // Verify SharedCheckBudget reserves up to capacity without over-reserving:
    const unitBudget = new SharedCheckBudget(1);
    assert.equal(unitBudget.tryReserve(), true);
    assert.equal(unitBudget.getRemaining(), 0);
    assert.equal(unitBudget.tryReserve(), false);

    const seenEnvSpecs: Array<{ pipPackages?: string[]; condaPackages?: string[]; verifyTolerance?: number } | undefined> = [];
    const capturedWorkerInstructions: string[] = [];
    const { program } = makeScriptedAgentProgram("fake-v144-envspec", async (req, stagingDir) => {
      if (stagingDir.includes("worker-ws-noop-")) {
        capturedWorkerInstructions.push(req.instruction);
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({ checks: [], changes: [] }),
          "utf8",
        );
        return;
      }
      if (!stagingDir.includes("worker-ws-torch-")) {
        if (req.instruction.includes("workstreams")) {
          await writeFile(
            path.join(stagingDir, "proposal.json"),
            JSON.stringify({
              workstreams: [
                {
                  id: "ws-torch",
                  title: "PyTorch follow-up check",
                  kind: "data",
                  goal: "Train a small PyTorch model on assay.csv",
                  estimatedSpeed: "medium",
                },
                {
                  id: "ws-noop",
                  title: "Aux check",
                  kind: "data",
                  goal: "Optional auxiliary audit",
                  estimatedSpeed: "fast",
                },
              ],
            }),
            "utf8",
          );
          return;
        }
        // Synthesis turn:
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({ checks: [], changes: [] }),
          "utf8",
        );
        return;
      }
      capturedWorkerInstructions.push(req.instruction);
      await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
      await writeFile(path.join(stagingDir, "scripts", "chk-missing-conda.py"), FAST_CHECK_SCRIPT, "utf8");
      await writeFile(path.join(stagingDir, "scripts", "chk-missing-conda-2.py"), FAST_CHECK_SCRIPT, "utf8");
      await writeFile(path.join(stagingDir, "scripts", "chk-bad-flag.py"), FAST_CHECK_SCRIPT, "utf8");
      await writeFile(path.join(stagingDir, "scripts", "chk-torch.py"), FAST_CHECK_SCRIPT, "utf8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: "chk-missing-conda",
              kind: "data",
              title: "Missing conda package check 1",
              role: "control",
              declaredInputs: ["assay.csv"],
              scriptFile: "scripts/chk-missing-conda.py",
              params: { input_csv: "assay.csv" },
              environment: { condaPackages: ["bioconda::nonexistent-tool-xyz"] },
            },
            {
              id: "chk-missing-conda-2",
              kind: "data",
              title: "Missing conda package check 2 (same bad spec)",
              role: "control",
              declaredInputs: ["assay.csv"],
              scriptFile: "scripts/chk-missing-conda-2.py",
              params: { input_csv: "assay.csv" },
              environment: { condaPackages: ["bioconda::nonexistent-tool-xyz"] },
            },
            {
              id: "chk-bad-flag",
              kind: "data",
              title: "Unsafe flag check",
              role: "control",
              declaredInputs: ["assay.csv"],
              scriptFile: "scripts/chk-bad-flag.py",
              params: { input_csv: "assay.csv" },
              environment: { pipPackages: ["--index-url=http://evil.invalid"] },
            },
            {
              id: "chk-torch",
              kind: "data",
              title: "PyTorch follow-up check",
              role: "primary",
              declaredInputs: ["assay.csv"],
              scriptFile: "scripts/chk-torch.py",
              params: { input_csv: "assay.csv" },
              environment: { pipPackages: ["torch"], verifyTolerance: 0.02 },
            },
          ],
          changes: [
            {
              kind: "add-claim",
              claimId: "clm-torch",
              proposedText: "Treatment raises values with mean diff {{chk-torch:mean_diff}}.",
              proposedEvidence: [{ checkId: "chk-torch", role: "primary" }],
              reason: "Primary evidence",
            },
          ],
        }),
        "utf8",
      );
    });

    const torchLockPath = path.join(cacheDir, "torch-resolved-requirements.lock.txt");
    await writeFile(torchLockPath, "torch==2.10.0\n", "utf8");

    const runner = new V2AgentRunner({
      agentPrograms: [program],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      resolvePythonEnv: async (_signal, envSpec) => {
        seenEnvSpecs.push(envSpec);
        if (envSpec?.condaPackages?.includes("bioconda::nonexistent-tool-xyz")) {
          throw new Error("Simulated micromamba package not found");
        }
        return {
          pythonPath: python3Bin,
          envLockHash: envSpec?.pipPackages?.includes("torch") ? "customtorch12345" : "baseenv123456789",
          ...(envSpec?.pipPackages?.includes("torch")
            ? { resolvedPackages: ["torch==2.10.0"], resolvedLockPath: torchLockPath }
            : {}),
        };
      },
      sandboxMode: "workspace-only",
    });

    // maxCheckExecutions: 1 forces SharedCheckBudget(1): both failing missing-conda checks fail during
    // resolveEnvForCheck BEFORE SharedCheckBudget.tryReserve() is called, leaving the single slot for chk-torch.
    const launch = await runner.startOrchestratedAskRun("proj-envspec", projectDir, "Test with PyTorch CNN", {
      maxCheckExecutions: 1,
    });
    const outcome = await launch.done;
    await runner.close();

    assert.equal(outcome.error, undefined);

    // Worker prompt assertions: no placeholder package names in schemaExample, and follow-up runtime guidance active!
    assert.ok(capturedWorkerInstructions.length >= 1, "Expected parallel Ask worker to receive an instruction");
    const workerInstruction = capturedWorkerInstructions[0]!;
    assert.equal(
      workerInstruction.includes("optional-extra-pypi-package-when-needed"),
      false,
      "schemaExample must not include fake pip placeholder package name",
    );
    assert.equal(
      workerInstruction.includes("optional-bioconda-or-conda-forge-package"),
      false,
      "schemaExample must not include fake conda placeholder package name",
    );
    assert.ok(
      workerInstruction.includes("deeper follow-up models") && workerInstruction.includes("300 s"),
      "startOrchestratedAskRun worker prompt must enable follow-up runtime guidance (isFollowUp: true)",
    );
    assert.equal(
      workerInstruction.includes("do NOT train neural networks"),
      false,
      "startOrchestratedAskRun worker prompt must not block follow-up neural networks",
    );

    // Unsafe flag check rejected during validation, both missing-conda checks isolated, and chk-torch succeeded
    // despite SharedCheckBudget(1) because budget is reserved only after env resolution succeeds!
    assert.ok(
      workerInstruction.includes("result.details.device"),
      "Worker prompt must instruct GPU/accelerated checks to record result.details.device",
    );
    assert.ok(
      workerInstruction.includes("VERDICT & PREDICTION ALIGNMENT") &&
        workerInstruction.includes("result.intervals[metric]"),
      "Worker prompt must enforce verdict-to-claim alignment and mandatory result.intervals[metric] for predicts",
    );
    assert.ok(outcome.ingestion?.addedCheckIds.includes("chk-torch"));
    assert.equal(outcome.ingestion?.addedCheckIds.includes("chk-bad-flag"), false);
    assert.equal(outcome.ingestion?.addedCheckIds.includes("chk-missing-conda"), false);
    assert.equal(outcome.ingestion?.addedCheckIds.includes("chk-missing-conda-2"), false);
    assert.ok(
      outcome.ingestion?.rejectedItems.some((r) => r.itemRef === "check:chk-bad-flag" && /clean PyPI/i.test(r.error)),
      "Unsafe pip CLI flag must be rejected during validation",
    );
    assert.ok(
      outcome.ingestion?.rejectedItems.some(
        (r) => r.itemRef === "check:chk-missing-conda" && /Simulated micromamba/i.test(r.error),
      ),
      "Missing conda package install failure must isolate to chk-missing-conda",
    );
    assert.ok(
      outcome.ingestion?.rejectedItems.some(
        (r) => r.itemRef === "check:chk-missing-conda-2" && /Simulated micromamba/i.test(r.error),
      ),
      "Second check with same bad conda spec must fail fast with cached install error",
    );

    // In-ingestion failure cache: resolvePythonEnv must be called ONLY ONCE for the bad conda spec, not twice!
    const badCondaCalls = seenEnvSpecs.filter((s) => s?.condaPackages?.includes("bioconda::nonexistent-tool-xyz"));
    assert.equal(
      badCondaCalls.length,
      1,
      `Expected resolvePythonEnv to be called once for bad conda spec (cached on second check), got ${badCondaCalls.length}`,
    );
    assert.ok(
      seenEnvSpecs.some((s) => s?.pipPackages?.includes("torch") && s.verifyTolerance === 0.02),
      "Expected resolvePythonEnv to receive normalized check.environment spec",
    );

    const saved = await readProject(projectDir);
    const savedTorch = saved.checks["chk-torch"];
    assert.deepEqual(savedTorch?.environment, { pipPackages: ["torch"], verifyTolerance: 0.02 });
    assert.equal(savedTorch?.lastRun?.envLockHash, "customtorch12345");
    assert.deepEqual(savedTorch?.lastRun?.resolvedPackages, ["torch==2.10.0"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("v1.4.4 Council R4 (Astra H1 & H2): fetched-source temp copy sits under installer-denied root and pre-existing check dirs/symlinks are never deleted", async () => {
  const python3Bin = findSystemCommand("python3", ["/usr/bin/python3", "/opt/homebrew/bin/python3"]);
  assert.ok(python3Bin, "python3 must be available on PATH");

  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v144-r4-"));
  try {
    const projectDir = path.join(root, "proj-r4");
    await createProjectFolder(projectDir, {
      id: "proj-r4",
      title: "Round 4 Astra H1/H2 test",
      question: "Does ingestion isolate fetched-source copies and protect pre-existing check paths?",
    });
    const secretMarker = "CONFIDENTIAL_PROJECT_CSV_MARKER_R4";
    await writeFile(path.join(projectDir, "sources", "data.csv"), `x,y\n1,${secretMarker}\n`, "utf8");

    // Stage a fetched source so ingestAgentProposal triggers buildImmutableSourcesRoot().
    const stagedDir = path.join(root, "staged-fetch");
    await mkdir(stagedDir, { recursive: true });
    const fetchedCsvBytes = Buffer.from("a,b\n10,20\n", "utf8");
    const fetchedStagedPath = path.join(stagedDir, "fetched.csv");
    await writeFile(fetchedStagedPath, fetchedCsvBytes);
    const fetchedSha = createHash("sha256").update(fetchedCsvBytes).digest("hex");
    const stagedFetchedSources = new Map([
      [
        "fetched/fetched.csv",
        {
          stagedPath: fetchedStagedPath,
          record: {
            relPath: "fetched/fetched.csv",
            title: "Fetched Table",
            requestedUrl: "https://example.org/fetched.csv",
            finalUrl: "https://example.org/fetched.csv",
            host: "example.org",
            retrievedAt: new Date().toISOString(),
            sha256: fetchedSha,
            sizeBytes: fetchedCsvBytes.length,
            kind: "table" as const,
            reason: "External table for Round 4 isolation test",
          },
        },
      ],
    ]);

    // Pre-create (a) a leftover directory missing check.json and (b) a symlink pointing to an existing project dir.
    await mkdir(path.join(projectDir, "checks", "chk-preexisting-dir"), { recursive: true });
    const sentinelDirFile = path.join(projectDir, "checks", "chk-preexisting-dir", "sentinel.txt");
    await writeFile(sentinelDirFile, "DO_NOT_DELETE_DIR_SENTINEL", "utf8");

    const protectedTargetDir = path.join(projectDir, "protected-target");
    await mkdir(protectedTargetDir, { recursive: true });
    const protectedTargetFile = path.join(protectedTargetDir, "keep.txt");
    await writeFile(protectedTargetFile, "DO_NOT_DELETE_SYMLINK_TARGET", "utf8");
    await symlink(protectedTargetDir, path.join(projectDir, "checks", "chk-preexisting-link"));

    // Prepare agent staging directory with 3 checks:
    // 1. chk-fetched-env (custom pip env, triggers resolvePythonEnv while immutableSourcesRoot is alive)
    // 2. chk-preexisting-dir (collides with pre-existing leftover dir missing check.json)
    // 3. chk-preexisting-link (collides with pre-existing symlink inside checks/)
    const stagingDir = path.join(root, "agent-staging");
    await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
    const simpleScript = [
      "import json, pathlib, sys",
      "out = pathlib.Path(sys.argv[sys.argv.index('--out') + 1])",
      "out.mkdir(parents=True, exist_ok=True)",
      "(out / 'result.json').write_text(json.dumps({'verdict': 'supports', 'summary': 'ok', 'metrics': {'n': 1}}))",
    ].join("\n");
    await Promise.all([
      writeFile(path.join(stagingDir, "scripts", "chk-fetched-env.py"), simpleScript, "utf8"),
      writeFile(path.join(stagingDir, "scripts", "chk-preexisting-dir.py"), simpleScript, "utf8"),
      writeFile(path.join(stagingDir, "scripts", "chk-preexisting-link.py"), simpleScript, "utf8"),
      writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: "chk-fetched-env",
              kind: "data",
              role: "primary",
              title: "Custom env check during fetched-source ingestion",
              scriptFile: "scripts/chk-fetched-env.py",
              params: {},
              declaredInputs: ["data.csv", "fetched/fetched.csv"],
              environment: { pipPackages: ["seaborn"] },
            },
            {
              id: "chk-preexisting-dir",
              kind: "data",
              role: "primary",
              title: "Collides with leftover dir",
              scriptFile: "scripts/chk-preexisting-dir.py",
              params: {},
              declaredInputs: ["data.csv"],
            },
            {
              id: "chk-preexisting-link",
              kind: "data",
              role: "primary",
              title: "Collides with symlink dir",
              scriptFile: "scripts/chk-preexisting-link.py",
              params: {},
              declaredInputs: ["data.csv"],
            },
          ],
          changes: [],
        }),
        "utf8",
      ),
    ]);

    const lockPath = path.join(root, "resolved-requirements.lock.txt");
    await writeFile(lockPath, "seaborn==0.13.2\n", "utf8");

    const checkRunsRoot = path.join(tmpdir(), V2_CHECK_RUNS_TEMP_SUBDIR);
    let sawVerifiedSourcesUnderDeniedRoot = false;
    let sawVerifiedSourcesDirectlyInTmpdir = false;
    let macosInstallerDeniedRead = false;

    const result = await ingestAgentProposal(
      projectDir,
      "run-r4-test",
      {
        actor: "agent",
        agentProgram: "test-agent",
        model: "test-model",
      },
      {
        stagingDir,
      stagedFetchedSources,
      sandboxMode: "workspace-only",
      resolvePythonEnv: async () => {
        const directEntries = await readdir(tmpdir());
        if (directEntries.some((entry) => entry.startsWith("deep-dive-v2-verified-sources-"))) {
          sawVerifiedSourcesDirectlyInTmpdir = true;
        }
        const deniedRootEntries = await readdir(checkRunsRoot).catch(() => []);
        const verifiedDirs = deniedRootEntries.filter((entry) => entry.startsWith("deep-dive-v2-verified-sources-"));
        if (verifiedDirs.length > 0) {
          sawVerifiedSourcesUnderDeniedRoot = true;
          if (process.platform === "darwin") {
            const copiedCsvPath = path.join(checkRunsRoot, verifiedDirs[0]!, "sources", "data.csv");
            const probeEnvDir = path.join(root, "probe-env");
            const probeCacheDir = path.join(root, "probe-cache");
            await Promise.all([
              mkdir(probeEnvDir, { recursive: true }),
              mkdir(probeCacheDir, { recursive: true }),
            ]);
            const { execFile } = await import("node:child_process");
            const { promisify } = await import("node:util");
            const execFileAsync = promisify(execFile);
            const wrapped = buildSandboxedInstallerCommand({
              sandboxMode: "os",
              realEnvDir: probeEnvDir,
              realInstallerCacheFolder: probeCacheDir,
              realPythonsFolder: root,
              uvPath: python3Bin,
              boardsFolder: projectDir,
              command: python3Bin,
              args: ["-c", `open(${JSON.stringify(copiedCsvPath)}).read()`],
            });
            try {
              await execFileAsync(wrapped.command, wrapped.args);
            } catch {
              macosInstallerDeniedRead = true;
            }
          }
        }
        return {
          pythonPath: python3Bin,
          envLockHash: "r4customenv12345",
          resolvedPackages: ["seaborn==0.13.2"],
          resolvedLockPath: lockPath,
        };
      },
      },
    );

    assert.equal(sawVerifiedSourcesDirectlyInTmpdir, false, "Verified sources copy must NOT sit directly under tmpdir()");
    assert.equal(sawVerifiedSourcesUnderDeniedRoot, true, "Verified sources copy must live under V2_CHECK_RUNS_TEMP_SUBDIR");
    if (process.platform === "darwin") {
      assert.equal(macosInstallerDeniedRead, true, "macOS custom installer sandbox must deny reading verified sources copy");
    }

    assert.ok(result.addedCheckIds.includes("chk-fetched-env"));
    assert.equal(result.addedCheckIds.includes("chk-preexisting-dir"), false);
    assert.equal(result.addedCheckIds.includes("chk-preexisting-link"), false);
    assert.ok(
      result.rejectedItems.some((r) => r.itemRef === "check:chk-preexisting-dir" && /already exists/i.test(r.error)),
      "Pre-existing directory at checks/<id> must be rejected before writing",
    );
    assert.ok(
      result.rejectedItems.some((r) => r.itemRef === "check:chk-preexisting-link" && /already exists/i.test(r.error)),
      "Pre-existing symlink at checks/<id> must be rejected before writing",
    );

    // Crucial Astra H2 invariant: NEITHER pre-existing directory NOR symlink target was deleted or overwritten!
    assert.equal(await readFile(sentinelDirFile, "utf8"), "DO_NOT_DELETE_DIR_SENTINEL");
    assert.equal(await readFile(protectedTargetFile, "utf8"), "DO_NOT_DELETE_SYMLINK_TARGET");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("T4: runAnswerRefreshSynthesis skips raw sources/, clears answerStaleReason only on matching questionId & current answerBasis, and keeps prior Answer with synthesis-failed on failure", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-t4-refresh-answer-"));
  try {
    const projectDir = path.join(root, "proj-refresh");
    const cacheDir = path.join(root, "cache");
    const now = "2026-12-20T00:00:00Z";
    await createProjectFolder(projectDir, {
      id: "proj-refresh",
      title: "Refresh Answer Synthesis",
      question: "Does treatment raise assay values?",
    });
    await writeFile(path.join(projectDir, "sources", "assay.csv"), ASSAY_CSV, "utf8");
    const baseProj = await readProject(projectDir);
    await writeProject(projectDir, {
      ...baseProj,
      answerSummary: "Prior Q1 answer.",
      questions: [
        {
          id: "q-1",
          text: "Does treatment raise assay values?",
          answerSummary: "Prior Q1 answer.",
          answerStaleReason: "edited",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "q-2",
          text: "Second question?",
          answerSummary: "Prior Q2 answer.",
          answerStaleReason: "edited",
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    // 1. Success path: verify raw sources/ is NOT copied into synthesis workspace, and ONLY q-1's answerStaleReason clears!
    let sawSourcesDirInSynthWorkspace = false;
    let sawDraftMdInSynthWorkspace = false;
    let mode: "ok" | "concurrent-edit" | "fail" = "ok";

    const { program } = makeScriptedAgentProgram("FakeSynth", async (request, stagingDir) => {
      try {
        const entries = await readdir(path.join(request.boardFolder, "sources"));
        sawSourcesDirInSynthWorkspace = entries.length > 0;
      } catch {
        sawSourcesDirInSynthWorkspace = false;
      }
      try {
        await readFile(path.join(request.boardFolder, "DRAFT.md"), "utf8");
        sawDraftMdInSynthWorkspace = true;
      } catch {
        sawDraftMdInSynthWorkspace = false;
      }

      if (mode === "fail") {
        throw new Error("Simulated synthesis provider error");
      }
      if (mode === "concurrent-edit") {
        // Simulate a concurrent verified finding arriving on q-1 while synthesis was running!
        const cur = await readProject(projectDir);
        const concCheck: Check = {
          id: "chk-concurrent",
          kind: "data",
          title: "Concurrent check",
          role: "primary",
          verdict: "supports",
          summary: "Measured.",
          declaredInputs: ["assay.csv"],
          dataUnit: { unitIds: ["S1"], inputHashes: ["h1"], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
          lastRun: {
            ranAt: "2026-12-20T01:00:00Z",
            command: "python3",
            args: [],
            exitCode: 0,
            durationMs: 10,
            pythonVersion: "3.12",
            scriptHash: "s",
            paramsHash: "p",
            inputHashes: { "assay.csv": "h1" },
            resultHash: "r",
          },
          result: { verdict: "supports", summary: "Measured.", metrics: {} },
          authoredBy: { actor: "scientist" },
          createdAt: "2026-12-20T01:00:00Z",
        };
        await writeProject(projectDir, {
          ...cur,
          checks: { ...cur.checks, "chk-concurrent": concCheck },
          claims: [
            ...cur.claims,
            {
              id: "clm-concurrent",
              text: "Concurrent finding added mid-synthesis.",
              questionIds: ["q-1"],
              evidence: [{ checkId: "chk-concurrent", role: "primary" }],
              authoredBy: { actor: "scientist" },
              createdAt: "2026-12-20T01:00:00Z",
              updatedAt: "2026-12-20T01:00:00Z",
            },
          ],
        });
      }
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          answerSummary: "Freshly synthesized Q1 answer.",
          checks: [],
          changes: [],
        }),
        "utf8",
      );
    });

    const runner = new V2AgentRunner({
      agentPrograms: [program],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "/usr/bin/env",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(root, "scratch"),
    });

    const okRes = await runner.runAnswerRefreshSynthesis("proj-refresh", projectDir, { questionId: "q-1" });
    assert.equal(okRes.answerSummary, "Freshly synthesized Q1 answer.");
    assert.equal(okRes.clearedStaleReason, true);
    assert.equal(sawSourcesDirInSynthWorkspace, false, "Synthesis workspace must skip copying raw sources/");
    assert.equal(sawDraftMdInSynthWorkspace, true, "Synthesis workspace must include DRAFT.md");

    const afterOk = await readProject(projectDir);
    const q1Ok = afterOk.questions?.find((q) => q.id === "q-1");
    const q2Ok = afterOk.questions?.find((q) => q.id === "q-2");
    assert.equal(q1Ok?.answerSummary, "Freshly synthesized Q1 answer.");
    assert.equal(q1Ok?.answerStaleReason, undefined);
    assert.equal(q2Ok?.answerStaleReason, "edited", "Unrelated question stale reason must remain untouched");

    // 2. Failure path: preserves prior Answer and marks answerStaleReason: "synthesis-failed".
    mode = "fail";
    const failRes = await runner.runAnswerRefreshSynthesis("proj-refresh", projectDir, { questionId: "q-1" });
    assert.equal(failRes.answerSummary, undefined);
    assert.equal(failRes.clearedStaleReason, false);
    assert.match(failRes.synthesisError ?? "", /Simulated synthesis provider error/);
    const afterFail = await readProject(projectDir);
    assert.equal(
      afterFail.questions?.find((q) => q.id === "q-1")?.answerSummary,
      "Freshly synthesized Q1 answer.",
      "Prior Answer must be preserved when synthesis fails",
    );
    assert.equal(afterFail.questions?.find((q) => q.id === "q-1")?.answerStaleReason, "synthesis-failed");

    // 3. Concurrent change path: answerBasis changed mid-synthesis -> answerStaleReason is NOT cleared!
    mode = "concurrent-edit";
    await runner.runAnswerRefreshSynthesis("proj-refresh", projectDir, { questionId: "q-1" });
    const afterConcurrent = await readProject(projectDir);
    assert.equal(
      afterConcurrent.questions?.find((q) => q.id === "q-1")?.answerStaleReason,
      "synthesis-failed",
      "Stale reason must NOT be cleared when project changed concurrently during synthesis",
    );

    await runner.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("T4: wave synthesis never silently overwrites target.text or substitutes worker summary on failure, and target mode preserves declared roles & rival claims", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-t4-target-roles-"));
  try {
    const projectDir = path.join(root, "proj-target-roles");
    const cacheDir = path.join(root, "cache");
    const now = "2026-12-20T00:00:00Z";
    await createProjectFolder(projectDir, {
      id: "proj-target-roles",
      title: "Target Mode Roles & Safe Rewording",
      question: "Does Compound X raise assay values?",
    });
    await writeFile(path.join(projectDir, "sources", "assay.csv"), ASSAY_CSV, "utf8");
    const baseProj = await readProject(projectDir);
    await writeProject(projectDir, {
      ...baseProj,
      answerSummary: "Existing curated Q1 Answer.",
      questions: [
        {
          id: "q-1",
          text: "Does Compound X raise assay values?",
          answerSummary: "Existing curated Q1 Answer.",
          createdAt: now,
          updatedAt: now,
        },
      ],
      claims: [
        {
          id: "clm-target",
          text: "Compound X increases assay values.",
          questionIds: ["q-1"],
          evidence: [],
          reviewState: "unreviewed",
          authoredBy: { actor: "agent", agentProgram: "FakeRoles", model: "fake-1" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    // Part A: Direct-proposal fallback in startOrchestratedAskRun targeting clm-target:
    //   - Preserves declared role "replication" on chk-rep (never coerced to "primary")
    //   - Preserves rival add-claim explaining clm-target with its own check chk-rival (never discards rival while attaching chk-rival to clm-target)
    const { program: directProg } = makeScriptedAgentProgram("FakeRoles", async (_req, stagingDir) => {
      await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
      await writeFile(path.join(stagingDir, "scripts", "chk-rep.py"), FAST_CHECK_SCRIPT, "utf8");
      await writeFile(path.join(stagingDir, "scripts", "chk-rival-site.py"), FAST_CHECK_SCRIPT, "utf8");
      await writeFile(path.join(stagingDir, "scripts", "chk-rival-batch.py"), FAST_CHECK_SCRIPT, "utf8");
      await writeFile(path.join(stagingDir, "scripts", "chk-dropped-rival.py"), FAST_CHECK_SCRIPT, "utf8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: "chk-rep",
              kind: "data",
              title: "Replication check on assay.csv",
              role: "replication",
              targetClaimIds: ["clm-target"],
              declaredInputs: ["assay.csv"],
              scriptFile: "scripts/chk-rep.py",
              params: { input_csv: "assay.csv" },
            },
            {
              id: "chk-rival-site",
              kind: "data",
              title: "Site mechanism signature check",
              role: "primary",
              declaredInputs: ["assay.csv"],
              scriptFile: "scripts/chk-rival-site.py",
              params: { input_csv: "assay.csv", col: "site" },
            },
            {
              id: "chk-rival-batch",
              kind: "data",
              title: "Batch mechanism signature check",
              role: "primary",
              declaredInputs: ["assay.csv"],
              scriptFile: "scripts/chk-rival-batch.py",
              params: { input_csv: "assay.csv", col: "batch" },
            },
            {
              id: "chk-dropped-rival",
              kind: "data",
              title: "Check belonging to dropped unrelated rival",
              role: "primary",
              declaredInputs: ["assay.csv"],
              scriptFile: "scripts/chk-dropped-rival.py",
              params: { input_csv: "assay.csv" },
            },
          ],
          changes: [
            {
              kind: "add-claim",
              claimId: "clm-rival-site",
              proposedText: "Site confounding explains the apparent assay shift.",
              proposedExplainsClaimId: "clm-target",
              proposedCompetingGroupId: "grp-rivals",
              proposedMechanismColumn: "site",
              proposedEvidence: [{ checkId: "chk-rival-site", role: "primary", predicts: { metric: "mean_diff", low: 1.0 } }],
              reason: "Alternative site explanation for target claim",
            },
            {
              kind: "add-claim",
              claimId: "clm-rival-batch",
              proposedText: "Batch confounding explains the apparent assay shift.",
              proposedExplainsClaimId: "clm-target",
              proposedCompetingGroupId: "grp-rivals",
              proposedMechanismColumn: "batch",
              proposedEvidence: [{ checkId: "chk-rival-batch", role: "primary", predicts: { metric: "mean_diff", low: 1.0 } }],
              reason: "Alternative batch explanation for target claim",
            },
            {
              kind: "add-claim",
              claimId: "clm-dropped-rival",
              proposedText: "Unrelated rival claim not explaining clm-target.",
              proposedCompetingGroupId: "grp-unrelated",
              proposedEvidence: [{ checkId: "chk-dropped-rival", role: "primary" }],
              reason: "Should be dropped without attaching chk-dropped-rival to clm-target",
            },
          ],
        }),
        "utf8",
      );
    });

    const runnerA = new V2AgentRunner({
      agentPrograms: [directProg],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "/usr/bin/env",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(root, "scratch-a"),
    });
    const askLaunched = await runnerA.startOrchestratedAskRun(
      "proj-target-roles",
      projectDir,
      "Test replication and rival mechanism for clm-target",
      { claimId: "clm-target", questionId: "q-1" },
    );
    const askOut = await askLaunched.done;
    assert.equal(askOut.error, undefined);
    const afterDirect = await readProject(projectDir);
    const targetAfterDirect = afterDirect.claims.find((c) => c.id === "clm-target")!;
    assert.ok(
      targetAfterDirect.evidence.some((e) => e.checkId === "chk-rep" && e.role === "replication"),
      `Declared replication role must be preserved on clm-target; got ${JSON.stringify(targetAfterDirect.evidence)}`,
    );
    assert.equal(
      targetAfterDirect.evidence.some((e) => e.checkId === "chk-rival-site" || e.checkId === "chk-rival-batch"),
      false,
      "Kept rival claims' checks must NOT be silently attached to clm-target",
    );
    assert.equal(
      targetAfterDirect.evidence.some((e) => e.checkId === "chk-dropped-rival"),
      false,
      "Dropped rival claim's check must NOT be silently attached to clm-target",
    );
    assert.ok(
      afterDirect.trackedChanges.some((c) => c.kind === "add-claim" && c.claimId === "clm-rival-site") &&
        afterDirect.trackedChanges.some((c) => c.kind === "add-claim" && c.claimId === "clm-rival-batch"),
      `Rival explanations explaining clm-target must be preserved as pending add-claims; rejected=${JSON.stringify(askOut.ingestion?.rejectedItems)} changes=${JSON.stringify(afterDirect.trackedChanges)}`,
    );
    await runnerA.close();

    // Part B: Parallel wave where synthesis proposes refinedTargetClaimText (must NEVER silently overwrite
    // even on unreviewed agent claim) AND returns empty answerSummary (must NOT substitute worker summary;
    // must preserve prior Answer with answerStaleReason: "synthesis-failed").
    let callNum = 0;
    const { program: waveProg } = makeScriptedAgentProgram("FakeWave", async (req, stagingDir) => {
      callNum += 1;
      await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
      if (callNum === 1) {
        // Planner returns 2 workstreams
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            workstreams: [
              { id: "ws-1", title: "Primary check", goal: "Check treated vs vehicle", kind: "data", role: "primary" },
              { id: "ws-2", title: "Control check", goal: "Check control arm", kind: "data", role: "control" },
            ],
          }),
          "utf8",
        );
        return;
      }
      if (req.instruction.includes("refinedTargetClaimText")) {
        // Synthesis pass: tries to rewrite target text AND fails to produce answerSummary (empty string).
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            refinedTargetClaimText: "Silently rewritten target claim text.",
            checks: [],
            changes: [],
          }),
          "utf8",
        );
        return;
      }
      const cid = `chk-wave-${callNum}`;
      await writeFile(path.join(stagingDir, "scripts", `${cid}.py`), FAST_CHECK_SCRIPT, "utf8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          answerSummary: "WORKER SUMMARY MUST NEVER BECOME PROJECT ANSWER",
          checks: [
            {
              id: cid,
              kind: "data",
              title: `Wave check ${callNum}`,
              role: "control",
              targetClaimIds: ["clm-target"],
              declaredInputs: ["assay.csv"],
              scriptFile: `scripts/${cid}.py`,
              params: { input_csv: "assay.csv" },
            },
          ],
          changes: [],
        }),
        "utf8",
      );
    });

    const runnerB = new V2AgentRunner({
      agentPrograms: [waveProg],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "/usr/bin/env",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(root, "scratch-b"),
    });
    const waveLaunched = await runnerB.startOrchestratedAskRun(
      "proj-target-roles",
      projectDir,
      "Run parallel checks on clm-target",
      { claimId: "clm-target", questionId: "q-1" },
    );
    const waveOut = await waveLaunched.done;
    assert.equal(waveOut.error, undefined);

    const afterWave = await readProject(projectDir);
    const targetAfterWave = afterWave.claims.find((c) => c.id === "clm-target")!;
    // Target text was NOT silently overwritten!
    assert.equal(targetAfterWave.text, "Compound X increases assay values.");
    // Instead, refinedTargetClaimText was queued as a pending reword-claim tracked change!
    assert.ok(
      afterWave.trackedChanges.some(
        (c) =>
          c.kind === "reword-claim" &&
          c.claimId === "clm-target" &&
          c.status === "pending" &&
          c.proposedText === "Silently rewritten target claim text.",
      ),
      "refinedTargetClaimText must be queued as a pending reword-claim suggestion",
    );
    // Worker summary was NEVER substituted; prior Answer kept with answerStaleReason: "synthesis-failed"!
    const q1AfterWave = afterWave.questions?.find((q) => q.id === "q-1");
    assert.equal(q1AfterWave?.answerSummary, "Existing curated Q1 Answer.");
    assert.equal(q1AfterWave?.answerStaleReason, "synthesis-failed");

    await runnerB.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Fix #1 & Fix #8: disposable mkdtemp runs pass disableHotSpare: true, and plannedRoleCheckIndex ignores dropped rival and kept side-explanation checks", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-fix1-fix8-"));
  const cacheDir = path.join(root, "cache");
  await mkdir(cacheDir, { recursive: true });

  try {
    const now = "2026-12-20T00:00:00.000Z";
    const projectDir = path.join(root, "proj-fix1-fix8");
    await createProjectFolder(projectDir, {
      id: "proj-fix1-fix8",
      title: "Hot Spare & PlannedRole Regression",
      question: "Does Compound X increase assay values?",
      scopeNotes: "",
    });
    await writeFile(path.join(projectDir, "sources", "assay.csv"), ASSAY_CSV, "utf8");

    const baseProject = await readProject(projectDir);
    await writeProject(projectDir, {
      ...baseProject,
      claims: [
        {
          id: "clm-target",
          text: "Compound X increases assay values.",
          evidence: [],
          plannedTests: [
            { id: "pt-rival-first", text: "Run control check (with dropped rival ahead of it)", role: "control" },
            { id: "pt-side-first", text: "Run break-it check (with kept side-explanation ahead of it)", role: "break-it" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    const observedHotSpareFlags: Array<boolean | undefined> = [];
    const { program } = makeScriptedAgentProgram("Fix1Fix8Fake", async (request, stagingDir) => {
      observedHotSpareFlags.push((request as RunRequest & { disableHotSpare?: boolean }).disableHotSpare);
      await mkdir(path.join(stagingDir, "scripts"), { recursive: true });

      if (stagingDir.includes("worker-pt-rival-first-")) {
        // Check 0 targets a DROPPED rival claim with role="control"; Check 1 targets clm-target with role="primary".
        // Fix #8: Check 0 must NOT consume plannedRoleCheckIndex; Check 1 must receive plannedRole="control"!
        await writeFile(path.join(stagingDir, "scripts", "chk-rival-drop.py"), FAST_CHECK_SCRIPT, "utf8");
        await writeFile(path.join(stagingDir, "scripts", "chk-target-ctrl.py"), FAST_CHECK_SCRIPT, "utf8");
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-rival-drop",
                kind: "data",
                title: "Dropped rival check",
                role: "control",
                targetClaimIds: ["clm-rival-drop"],
                declaredInputs: ["assay.csv"],
                scriptFile: "scripts/chk-rival-drop.py",
                params: { input_csv: "assay.csv" },
              },
              {
                id: "chk-target-ctrl",
                kind: "data",
                title: "Target control check misdeclared as primary",
                role: "primary",
                targetLinks: [{ claimId: "clm-target", role: "primary" }],
                declaredInputs: ["assay.csv"],
                scriptFile: "scripts/chk-target-ctrl.py",
                params: { input_csv: "assay.csv" },
              },
            ],
            changes: [
              {
                kind: "add-claim",
                claimId: "clm-rival-drop",
                proposedText: "Rival explanation dropped in target mode",
                proposedCompetingGroupId: "grp-rivals",
                proposedEvidence: [{ checkId: "chk-rival-drop", role: "control" }],
              },
            ],
          }),
          "utf8",
        );
        return;
      }

      if (stagingDir.includes("worker-pt-side-first-")) {
        // Check 0 targets a KEPT side-explanation claim with role="break-it"; Check 1 targets clm-target with role="primary".
        // Fix #8: Check 0 must NOT consume plannedRoleCheckIndex; Check 1 must receive plannedRole="break-it"!
        await writeFile(path.join(stagingDir, "scripts", "chk-side-kept.py"), FAST_CHECK_SCRIPT, "utf8");
        await writeFile(path.join(stagingDir, "scripts", "chk-target-bi.py"), FAST_CHECK_SCRIPT, "utf8");
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-side-kept",
                kind: "data",
                title: "Kept side explanation check",
                role: "break-it",
                targetLinks: [{ claimId: "clm-side-kept", role: "primary" }],
                declaredInputs: ["assay.csv"],
                scriptFile: "scripts/chk-side-kept.py",
                params: { input_csv: "assay.csv" },
              },
              {
                id: "chk-target-bi",
                kind: "data",
                title: "Target break-it check misdeclared as primary",
                role: "primary",
                targetLinks: [{ claimId: "clm-target", role: "primary" }],
                declaredInputs: ["assay.csv"],
                scriptFile: "scripts/chk-target-bi.py",
                params: { input_csv: "assay.csv" },
              },
            ],
            changes: [
              {
                kind: "add-claim",
                claimId: "clm-side-kept",
                proposedText: "Mechanistic side explanation kept for review",
                proposedExplainsClaimId: "clm-target",
                proposedEvidence: [{ checkId: "chk-side-kept", role: "primary" }],
              },
            ],
          }),
          "utf8",
        );
        return;
      }

      // Synthesis turn: write empty proposal
      await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify({ checks: [], changes: [] }), "utf8");
    });

    const runner = new V2AgentRunner({
      agentPrograms: [program],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "/usr/bin/env",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(root, "scratch"),
    });

    const launched = await runner.startOrchestratedAskRun(
      "proj-fix1-fix8",
      projectDir,
      "Run planned tests on clm-target",
      { claimId: "clm-target" },
    );
    const out = await launched.done;
    assert.equal(out.error, undefined);

    // Fix #1: EVERY disposable mkdtemp startRun call MUST pass disableHotSpare: true!
    assert.ok(observedHotSpareFlags.length >= 2, "Expected at least 2 worker startRun calls");
    assert.ok(
      observedHotSpareFlags.every((flag) => flag === true),
      `Every disposable mkdtemp run must pass disableHotSpare: true, got: ${JSON.stringify(observedHotSpareFlags)}`,
    );

    // Fix #8: Both target checks must have their plannedRole enforced despite dropped rival / kept side checks preceding them!
    const after = await readProject(projectDir);
    const targetClaim = after.claims.find((c) => c.id === "clm-target")!;
    const ctrlLink = targetClaim.evidence.find((e) => e.checkId.includes("chk-target-ctrl"));
    const biLink = targetClaim.evidence.find((e) => e.checkId.includes("chk-target-bi"));
    assert.equal(ctrlLink?.role, "control", "Dropped rival check ahead of target check must NOT consume plannedRoleCheckIndex");
    assert.equal(biLink?.role, "break-it", "Kept side-explanation check ahead of target check must NOT consume plannedRoleCheckIndex");
    assert.equal(after.checks[ctrlLink!.checkId]?.role, "control");
    assert.equal(after.checks[biLink!.checkId]?.role, "break-it");

    await runner.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Duo R1 Builder C: MF #3 planned primary test never promotes explicit control/break-it to primary, and SF Refresh Answer validates live refs against current non-failed checks for the target question", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-r1-mf3-refresh-"));
  const cacheDir = path.join(root, "cache");
  await mkdir(cacheDir, { recursive: true });

  try {
    const now = "2026-12-20T00:00:00.000Z";
    const projectDir = path.join(root, "proj-r1-mf3");
    await createProjectFolder(projectDir, {
      id: "proj-r1-mf3",
      title: "MF3 & Refresh Answer Validation",
      question: "Does Compound X raise assay values?",
      scopeNotes: "",
    });
    await writeFile(path.join(projectDir, "sources", "assay.csv"), ASSAY_CSV, "utf8");

    const baseProject = await readProject(projectDir);
    await writeProject(projectDir, {
      ...baseProject,
      claims: [
        {
          id: "clm-mf3",
          text: "Compound X increases assay values.",
          evidence: [],
          plannedTests: [
            { id: "pt-primary", text: "Primary assay comparison", role: "primary" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    // Worker for plannedRole="primary" emits an explicit role="control" check AND an explicit role="break-it" check;
    // NEITHER may be promoted to "primary" merely by positional index!
    const { program } = makeScriptedAgentProgram("MF3Fake", async (_request, stagingDir) => {
      await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
      if (stagingDir.includes("worker-pt-primary-")) {
        await writeFile(path.join(stagingDir, "scripts", "chk-explicit-ctrl.py"), FAST_CHECK_SCRIPT, "utf8");
        await writeFile(path.join(stagingDir, "scripts", "chk-explicit-bi.py"), FAST_CHECK_SCRIPT, "utf8");
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-explicit-ctrl",
                kind: "data",
                title: "Explicit control check",
                role: "control",
                targetLinks: [{ claimId: "clm-mf3", role: "control" }],
                declaredInputs: ["assay.csv"],
                scriptFile: "scripts/chk-explicit-ctrl.py",
                params: { input_csv: "assay.csv" },
              },
              {
                id: "chk-explicit-bi",
                kind: "data",
                title: "Explicit break-it check",
                role: "break-it",
                targetLinks: [{ claimId: "clm-mf3", role: "break-it" }],
                declaredInputs: ["assay.csv"],
                scriptFile: "scripts/chk-explicit-bi.py",
                params: { input_csv: "assay.csv" },
              },
            ],
            changes: [],
          }),
          "utf8",
        );
        return;
      }
      await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify({ checks: [], changes: [] }), "utf8");
    });

    const runner = new V2AgentRunner({
      agentPrograms: [program],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "/usr/bin/env",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(root, "scratch"),
    });

    const launched = await runner.startOrchestratedAskRun(
      "proj-r1-mf3",
      projectDir,
      "Test clm-mf3",
      { claimId: "clm-mf3" },
    );
    const out = await launched.done;
    assert.equal(out.error, undefined);

    const afterMF3 = await readProject(projectDir);
    const targetClaim = afterMF3.claims.find((c) => c.id === "clm-mf3")!;
    const ctrlLink = targetClaim.evidence.find((e) => e.checkId.includes("chk-explicit-ctrl"));
    const biLink = targetClaim.evidence.find((e) => e.checkId.includes("chk-explicit-bi"));
    assert.equal(ctrlLink?.role, "control", "Explicit control check must NEVER be promoted to primary");
    assert.equal(biLink?.role, "break-it", "Explicit break-it check must NEVER be promoted to primary");
    assert.equal(afterMF3.checks[ctrlLink!.checkId]?.role, "control");
    assert.equal(afterMF3.checks[biLink!.checkId]?.role, "break-it");
    await runner.close();

    // Part 2: SF Refresh Answer validates every live value ref against actual metrics on current,
    // non-failed checks linked to claims of the target question!
    const refreshProjDir = path.join(root, "proj-r1-refresh");
    await createProjectFolder(refreshProjDir, {
      id: "proj-r1-refresh",
      title: "Refresh Answer Live Ref Validation",
      question: "Question one?",
      scopeNotes: "",
    });
    const { createHash } = await import("node:crypto");
    const { writeCheckFiles } = await import("../../src/v2/store.ts");
    const rProj = await readProject(refreshProjDir);
    const okScript = "print('ok')\n";
    const okParams = { alpha: 0.05 };
    const okParamsText = `${JSON.stringify(okParams, null, 2)}\n`;
    const okResult = { verdict: "supports" as const, summary: "ok", metrics: { diff: 8.2 } };
    const okResultText = `${JSON.stringify(okResult, null, 2)}\n`;
    const okChk = {
      id: "chk-q1-ok",
      kind: "data" as const,
      title: "Valid Q1 check",
      role: "primary" as const,
      verdict: "supports" as const,
      summary: "ok",
      declaredInputs: [],
      scriptPath: "checks/chk-q1-ok/script.py",
      paramsPath: "checks/chk-q1-ok/params.json",
      outDir: "checks/chk-q1-ok/out",
      dataUnit: { unitIds: [], inputHashes: [], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      result: okResult,
      lastRun: {
        command: "python3",
        args: ["script.py"],
        pythonVersion: "Python 3.12",
        scriptHash: createHash("sha256").update(okScript, "utf8").digest("hex"),
        paramsHash: createHash("sha256").update(okParamsText, "utf8").digest("hex"),
        inputHashes: {},
        resultHash: createHash("sha256").update(okResultText, "utf8").digest("hex"),
        exitCode: 0,
        durationMs: 5,
        ranAt: now,
      },
      authoredBy: { actor: "agent" as const },
      createdAt: now,
    };
    await writeCheckFiles(refreshProjDir, okChk, { script: okScript, params: okParams });
    await writeFile(path.join(refreshProjDir, "checks", "chk-q1-ok", "out", "result.json"), okResultText, "utf8");
    const failedChk = {
      id: "chk-q1-failed",
      kind: "data" as const,
      title: "Failed Q1 check",
      role: "primary" as const,
      verdict: "failed" as const,
      summary: "failed",
      declaredInputs: [],
      dataUnit: { unitIds: [], inputHashes: [], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      result: { verdict: "failed" as const, summary: "failed", metrics: { diff: 99.0 } },
      authoredBy: { actor: "agent" as const },
      createdAt: now,
    };
    const q2Chk = {
      id: "chk-q2-only",
      kind: "data" as const,
      title: "Q2 check",
      role: "primary" as const,
      verdict: "supports" as const,
      summary: "ok",
      declaredInputs: [],
      dataUnit: { unitIds: [], inputHashes: [], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      result: { verdict: "supports" as const, summary: "ok", metrics: { score: 4.5 } },
      authoredBy: { actor: "agent" as const },
      createdAt: now,
    };
    await writeProject(refreshProjDir, {
      ...rProj,
      answerSummary: "Prior Q1 answer.",
      questions: [
        { id: "q-1", text: "Question one?", answerSummary: "Prior Q1 answer.", answerStaleReason: "edited", createdAt: now, updatedAt: now },
        { id: "q-2", text: "Question two?", createdAt: now, updatedAt: now },
      ],
      checks: {
        "chk-q1-ok": okChk,
        "chk-q1-failed": failedChk,
        "chk-q2-only": q2Chk,
      },
      claims: [
        {
          id: "clm-q1",
          text: "Q1 finding.",
          questionIds: ["q-1"],
          evidence: [
            { checkId: "chk-q1-ok", role: "primary" },
            { checkId: "chk-q1-failed", role: "primary" },
          ],
          authoredBy: { actor: "agent" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "clm-q2",
          text: "Q2 finding.",
          questionIds: ["q-2"],
          evidence: [{ checkId: "chk-q2-only", role: "primary" }],
          authoredBy: { actor: "agent" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    const badAnswers = [
      "Effect was {{chk-q1-failed:diff:.1f}} units.",       // failed check!
      "Effect was {{chk-q1-ok:missing_metric:.1f}} units.", // missing metric on ok check!
      "Effect was {{chk-q2-only:score:.1f}} units.",        // check belongs only to Q2, not Q1!
    ];
    for (const badAnswer of badAnswers) {
      const { program: badProg } = makeScriptedAgentProgram("BadSynth", async (_req, stg) => {
        await writeFile(path.join(stg, "proposal.json"), JSON.stringify({ answerSummary: badAnswer }), "utf8");
      });
      const rRunner = new V2AgentRunner({
        agentPrograms: [badProg],
        packageCacheFolder: cacheDir,
        pythonsFolder: cacheDir,
        uvPath: "/usr/bin/env",
        sandboxMode: "workspace-only",
        scratchRootFolder: path.join(root, "scratch"),
      });
      const res = await rRunner.runAnswerRefreshSynthesis("proj-r1-refresh", refreshProjDir, { questionId: "q-1" });
      await rRunner.close();
      assert.equal(res.clearedStaleReason, false, `Invalid answer "${badAnswer}" must NOT clear stale reason`);
      assert.ok(res.synthesisError !== undefined, `Invalid answer "${badAnswer}" must report synthesisError`);
      const afterBad = await readProject(refreshProjDir);
      assert.equal(afterBad.questions?.find((q) => q.id === "q-1")?.answerSummary, "Prior Q1 answer.");
    }

    // Valid metric on current, non-failed Q1 check succeeds and clears answerStaleReason!
    const { program: goodProg } = makeScriptedAgentProgram("GoodSynth", async (_req, stg) => {
      await writeFile(
        path.join(stg, "proposal.json"),
        JSON.stringify({ answerSummary: "Effect increased by {{chk-q1-ok:diff:.1f}} units across samples." }),
        "utf8",
      );
    });
    const goodRunner = new V2AgentRunner({
      agentPrograms: [goodProg],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "/usr/bin/env",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(root, "scratch"),
    });
    const okRes = await goodRunner.runAnswerRefreshSynthesis("proj-r1-refresh", refreshProjDir, { questionId: "q-1" });
    await goodRunner.close();
    assert.equal(okRes.clearedStaleReason, true);
    assert.equal(okRes.synthesisError, undefined);
    const afterGood = await readProject(refreshProjDir);
    assert.equal(
      afterGood.questions?.find((q) => q.id === "q-1")?.answerSummary,
      "Effect increased by {{chk-q1-ok:diff:.1f}} units across samples.",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Duo R2 Builder C: SF Wording deduplication avoids queueing duplicate pending reword-claim during synthesis", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-r2-wording-dedup-"));
  const projectDir = path.join(root, "proj-wording-dedup");
  const cacheDir = path.join(root, "cache");
  try {
    await mkdir(cacheDir, { recursive: true });
    await createProjectFolder(projectDir, {
      id: "proj-wording-dedup",
      title: "Wording Dedup",
      question: "Does treatment raise assay values?",
    });
    await writeFile(path.join(projectDir, "sources", "assay.csv"), ASSAY_CSV, "utf8");
    const now = new Date().toISOString();
    const base = await readProject(projectDir);
    await writeProject(projectDir, {
      ...base,
      claims: [
        {
          id: "clm-dedup",
          text: "Treatment may raise assay values.",
          evidence: [],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      trackedChanges: [
        {
          id: "chg-existing-reword",
          kind: "reword-claim",
          claimId: "clm-dedup",
          proposedText: "Treatment increases assay values in treated samples.",
          reason: "Earlier wording suggestion.",
          status: "pending",
          authoredBy: { actor: "agent", agentProgram: "DedupProg", model: "fake-1" },
          createdAt: now,
        },
      ],
    });

    const { program } = makeScriptedAgentProgram("DedupProg", async (_req, stagingDir) => {
      if (stagingDir.includes("synth-")) {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            answerSummary: "Treatment increases assay values.",
            refinedTargetClaimText: "Treatment   increases assay values in treated samples.",
          }),
          "utf8",
        );
        return;
      }
      await writeFile(path.join(stagingDir, "scripts", "chk-dedup.py"), FAST_CHECK_SCRIPT, "utf8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: "chk-dedup",
              kind: "data",
              title: "Assay check",
              role: "primary",
              targetClaimIds: ["clm-dedup"],
              declaredInputs: ["assay.csv"],
              scriptFile: "scripts/chk-dedup.py",
              params: { input_csv: "assay.csv" },
            },
          ],
          changes: [],
        }),
        "utf8",
      );
    });

    const runner = new V2AgentRunner({
      agentPrograms: [program],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(root, "scratch"),
    });
    const launch = await runner.startOrchestratedAskRun("proj-wording-dedup", projectDir, "Verify claim wording", {
      claimId: "clm-dedup",
    });
    const outcome = await launch.done;
    await runner.close();
    assert.equal(outcome.error, undefined);

    const after = await readProject(projectDir);
    const pendingRewords = after.trackedChanges.filter(
      (c) => c.status === "pending" && c.kind === "reword-claim" && c.claimId === "clm-dedup",
    );
    assert.equal(
      pendingRewords.length,
      1,
      "Synthesis must NOT append a duplicate pending reword-claim when an identical normalized wording is already pending",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
