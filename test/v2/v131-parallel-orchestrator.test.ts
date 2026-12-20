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
import {
  createDirectionPrompt,
  createIntakePrompt,
  scrubFocusNotesForWebSearch,
  scrubTextForWebSearch,
  type PdfPreviewSummary,
} from "../../src/v2/agent-prompts.ts";
import { extractProjectPdfPreviews, isLikelyDirectFetchableUrl } from "../../src/v2/agent-runner.ts";
import { renderDraftHtml, renderDraftMarkdown } from "../../src/v2/draft-renderer.ts";
import { readSearchState } from "../../src/v2/search-log.ts";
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

    // 2. allowWebSearch: true with explicit web-search prompt routes to isolated Turn A (webAccess: true, NO sources/).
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
    // 3. Mentions long/technical CSV column name `condition` (len >= 8) -> MUST be scrubbed.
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

    // Start a gated ask run and verify POST /recommendations/:recId/add returns 409 BEFORE touching sources!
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

    const recAddBlocked = await fetch(`${env.baseUrl}/api/v2/projects/${projectId}/recommendations/${pdfRec!.id}/add`, {
      method: "POST",
      headers,
      body: JSON.stringify({ analyze: true }),
    });
    assert.equal(recAddBlocked.status, 409, "POST /recommendations/:id/add with analyze=true during active run must return 409");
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
