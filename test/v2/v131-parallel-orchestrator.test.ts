// Tests for Deep Dive Parallel Orchestrator & Multi-Worker Progressive Landing Engine.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AgentProgram, AgentRun, RunRequest } from "../../src/agent-programs/agent-program.ts";
import { findSystemCommand } from "../../src/server/platform.ts";
import { pinUvDownload } from "../../src/server/python-environment.ts";
import { startServer, type RunningServer } from "../../src/server/server.ts";
import type { V2ProjectStateResponse, V2UndoFullAutoResponse } from "../../src/v2/api-types.ts";
import {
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
    cardCheckIntervalMs: 5000,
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
  const parsed = parseOrchestratorPlan(
    {
      workstreams: [
        { id: "deep-model", title: "Model comparison", goal: "Compare baseline models.", kind: "data", estimatedSpeed: "medium" },
        { id: "fast-audit", title: "Split audit", goal: "Check sample counts and balance.", kind: "data", estimatedSpeed: "fast" },
        { id: "dup-title", title: "Split audit", goal: "Duplicate should be dropped.", kind: "data", estimatedSpeed: "fast" },
        { id: "bad-placeholder", title: "Bad {{ref}}", goal: "Should drop.", kind: "data", estimatedSpeed: "fast" },
        { id: "papers", title: "Paper baselines", goal: "Extract published benchmarks.", kind: "papers", estimatedSpeed: "fast" },
        { id: "extra-1", title: "Site sensitivity", goal: "Leave-one-site-out check.", kind: "data", estimatedSpeed: "medium" },
        { id: "extra-2", title: "Fifth stream", goal: "Exceeds max cap.", kind: "data", estimatedSpeed: "medium" },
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
    ["fast-audit", "papers", "deep-model", "extra-1"],
  );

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
