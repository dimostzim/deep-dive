// Comprehensive HTTP, SSE, auth, OS-sandbox rerun, Break-It, tracked changes,
// autopilot, and reproducible export integration tests for Deep Dive v2 server routes.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, open, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { AgentProgram, AgentRun, RunRequest } from "../../src/agent-programs/agent-program.ts";
import { findSystemCommand } from "../../src/server/platform.ts";
import { buildSandboxedCommand, pinUvDownload } from "../../src/server/python-environment.ts";
import { startServer, type RunningServer } from "../../src/server/server.ts";
import { V2AgentRunner } from "../../src/v2/agent-runner.ts";
import type {
  V2CheckDetailResponse,
  V2ExportResponse,
  V2ProgressSseEvent,
  V2ProjectStateResponse,
  V2ProjectSummary,
  V2UndoFullAutoResponse,
  V2UpdateParamsResponse,
  V2UpsertSourceSamplingRecordResponse,
} from "../../src/v2/api-types.ts";
import { hasFreshMatchingDeterministicBreakIt } from "../../src/v2/autopilot.ts";
import { computeClaimWordingBasis } from "../../src/v2/draft-renderer.ts";
import { evaluateProject } from "../../src/v2/evaluator.ts";
import { exportReproducibleBundle } from "../../src/v2/export-runner.ts";
import { resolveRequirementsLockPath } from "../../src/v2/python-env.ts";
import { runSandboxedDataCheck } from "../../src/v2/sandbox-runner.ts";
import { detectAskWebAccessProhibition, detectAskWebSearchIntent } from "../../src/v2/server-routes.ts";
import {
  addBlockedSource,
  isSourceBlocked,
  readSearchState,
  removeBlockedSource,
  setAllowWebSearch,
  withSearchStateLock,
} from "../../src/v2/search-log.ts";
import { createRunSnapshot, finalizeRunSnapshot } from "../../src/v2/snapshot.ts";
import {
  computeQuestionAnswerBasis,
  extractCsvDataUnit,
  readOnDiskCheckHashes,
  readProject,
  writeCheckFiles,
  writeProject,
} from "../../src/v2/store.ts";
import { proposeChange } from "../../src/v2/tracked-changes.ts";
import type { Check, Claim, FetchedSourceRecord, ProjectGuidanceItem } from "../../src/v2/types.ts";

const execFileAsync = promisify(execFile);
const STAND_IN_UV_FOLDER = fileURLToPath(new URL("../stand-in-uv", import.meta.url));

const ASSAY_CSV = [
  "sample_id,site,condition,value",
  "S1,SiteA,vehicle,10.0",
  "S2,SiteA,treated,18.0",
  "S3,SiteB,vehicle,10.5",
  "S4,SiteB,treated,17.5",
  "S5,SiteC,vehicle,9.8",
  "S6,SiteC,treated,18.2",
  "",
].join("\n");

// Single-site-driven dataset where dropping SiteZ collapses the effect (triggers leave-one-group-out fragility).
const FRAGILE_SITE_CSV = [
  "sample_id,site,condition,value",
  "A1,SiteA,vehicle,10.0",
  "A2,SiteA,treated,10.1",
  "A3,SiteA,vehicle,9.9",
  "A4,SiteA,treated,10.0",
  "B1,SiteB,vehicle,10.0",
  "B2,SiteB,treated,10.1",
  "B3,SiteB,vehicle,10.1",
  "B4,SiteB,treated,10.0",
  "Z1,SiteZ,vehicle,10.0",
  "Z2,SiteZ,treated,30.0",
  "Z3,SiteZ,vehicle,10.0",
  "Z4,SiteZ,treated,32.0",
  "",
].join("\n");

const SCALABLE_SVG_SCRIPT = `import argparse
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
    scale = float(params.get("scale", 1.0))
    min_diff = float(params.get("min_diff", 5.0))

    vals = {"vehicle": [], "treated": []}
    with csv_path.open("r", encoding="utf-8", newline="") as handle:
        for row in csv.DictReader(handle):
            vals[row["condition"]].append(float(row["value"]))

    raw_diff = (sum(vals["treated"]) / len(vals["treated"])) - (sum(vals["vehicle"]) / len(vals["vehicle"]))
    scaled_diff = round(raw_diff * scale, 4)
    verdict = "supports" if scaled_diff >= min_diff else "contradicts"

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="160" viewBox="0 0 320 160">'
        '<rect width="320" height="160" fill="#ffffff"/>'
        f'<text x="16" y="42" font-family="sans-serif" font-size="14">scaled_diff={scaled_diff:.2f}</text>'
        '<rect x="40" y="70" width="80" height="60" fill="#2563eb"/>'
        '<rect x="160" y="90" width="80" height="40" fill="#94a3b8"/>'
        "</svg>\\n"
    )
    (out_dir / "plot.svg").write_text(svg, encoding="utf-8")

    payload = {
        "verdict": verdict,
        "summary": f"Scaled treated-vehicle difference is {scaled_diff:.2f} (scale={scale:.1f}, min_diff={min_diff:.1f}).",
        "metrics": {
            "mean_diff": scaled_diff,
            "scale": scale,
            "n_samples": len(vals["vehicle"]) + len(vals["treated"]),
        },
        "figurePath": "plot.svg",
    }
    (out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")

if __name__ == "__main__":
    main()
`;

function createMockProposalAgent(
  name: string,
  model: string,
  behavior: (request: RunRequest, onProgress: (msg: string) => void) => Promise<void>,
): AgentProgram {
  return {
    name,
    defaultChoice: { model },
    listModels: async () => [{ name: model, displayName: model, efforts: [] }],
    startRun(request: RunRequest, onProgress: (message: string) => void): AgentRun {
      let stopped = false;
      const done = (async () => {
        if (stopped) return;
        await behavior(request, onProgress);
      })();
      return {
        done,
        stop: async () => {
          stopped = true;
        },
      };
    },
  };
}

function extractStagingDir(request: RunRequest): string {
  const stagingDir = request.extraWritableFolders?.[0];
  assert.ok(stagingDir, "Expected extraWritableFolders[0] staging directory");
  return stagingDir;
}

/**
 * Seeds a ready v2 Python environment marker under `<dataFolder>/python/v2-env-<lockHash>`
 * pointing at local `python3` so `server.ts`'s `resolvePythonEnv` hits `ensureV2PythonEnv`'s
 * `.ready` fast path without downloading packages during offline unit tests.
 */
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

describe("Deep Dive v2 server API", () => {
  let root: string;
  let boardsFolder: string;
  let dataFolder: string;
  let rendererFolder: string;
  let server: RunningServer | undefined;
  let openedSources: Array<{ filePath: string; page: number }>;
  let exportedFolders: string[];
  let runCounter: number;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-api-"));
    boardsFolder = path.join(root, "boards");
    dataFolder = path.join(root, "data");
    rendererFolder = path.join(root, "renderer");
    await Promise.all([mkdir(boardsFolder), mkdir(dataFolder), mkdir(rendererFolder)]);
    await seedReadyV2PythonEnvForTest(dataFolder);
    await writeFile(
      path.join(rendererFolder, "index.html"),
      '<!doctype html><html data-theme="{{theme}}"><head></head><body>ok</body></html>\n',
      "utf8",
    );
    openedSources = [];
    exportedFolders = [];
    runCounter = 0;

    const mockClaude = createMockProposalAgent("Claude", "claude-sonnet-4-6", async (request, onProgress) => {
      runCounter += 1;
      onProgress("Drafting proposal");
      const stagingDir = extractStagingDir(request);
      const proposal = {
        checks: [
          {
            id: `agent-pass-${runCounter}`,
            kind: "passage",
            title: "Mock literature verification",
            role: "context",
            verdict: "supports",
            summary: "Corroborates assay direction in source table.",
            passage: {
              sourceFile: "assay.csv",
              page: 1,
              quote: "S1,SiteA,vehicle,10.0",
            },
          },
        ],
        changes: [],
      };
      await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify(proposal, null, 2), "utf8");
    });

    const mockCodex = createMockProposalAgent("Codex", "gpt-5.4", async (request, onProgress) => {
      runCounter += 1;
      onProgress("Running adversarial check");
      const stagingDir = extractStagingDir(request);
      const proposal = {
        checks: [
          {
            id: `adversarial-pass-${runCounter}`,
            kind: "passage",
            title: "Cross-provider adversarial note",
            role: "break-it",
            verdict: "supports",
            summary: "No sampling leak detected in adversarial audit.",
            passage: {
              sourceFile: "assay.csv",
              page: 1,
              quote: "sample_id,site,condition,value",
            },
          },
        ],
        changes: [],
      };
      await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify(proposal, null, 2), "utf8");
    });

    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder,
      agentPrograms: [mockClaude, mockCodex],
      openSourcePage: async (filePath, page) => {
        openedSources.push({ filePath, page });
      },
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      onExportCreated: (exportFolder) => {
        exportedFolders.push(exportFolder);
      },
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
    init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; body: T; headers: Headers }> {
    assert.ok(server);
    const headers: Record<string, string> = {
      ...server.authHeaders,
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(init.headers ?? {}),
    };
    const response = await fetch(`${server.url}${urlPath.replace(/^\//, "")}`, {
      method: init.method ?? "GET",
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    const text = await response.text();
    const parsed = text.trim() === "" ? (undefined as T) : (JSON.parse(text) as T);
    return { status: response.status, body: parsed, headers: response.headers };
  }

  test("enforces per-launch token and CSRF rules on /api/v2/* while allowing cookie-authenticated GET events/figure", async () => {
    assert.ok(server);

    // 1. Unauthenticated read & mutation rejected with 403.
    const unauthGet = await fetch(`${server.url}api/v2/projects`);
    assert.equal(unauthGet.status, 403);

    const unauthPost = await fetch(`${server.url}api/v2/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Unauthorized" }),
    });
    assert.equal(unauthPost.status, 403);

    // 2. Obtain session cookie via authenticated GET /.
    const homeResp = await fetch(server.launchUrl);
    assert.equal(homeResp.status, 200);
    const setCookie = homeResp.headers.get("set-cookie");
    assert.ok(setCookie && setCookie.includes("deep_dive_session="), "Expected session cookie on GET /");
    const cookieHeader = setCookie.split(";")[0]!;

    // 3. Cookie alone MUST be rejected for JSON reads and mutations.
    const cookieGetList = await fetch(`${server.url}api/v2/projects`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(cookieGetList.status, 403);

    const cookiePost = await fetch(`${server.url}api/v2/projects`, {
      method: "POST",
      headers: { Cookie: cookieHeader, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Cookie Mutation" }),
    });
    assert.equal(cookiePost.status, 403);

    // 4. Cross-site Sec-Fetch-Site rejected even with valid token.
    const crossSite = await fetch(`${server.url}api/v2/projects`, {
      headers: {
        ...server.authHeaders,
        "Sec-Fetch-Site": "cross-site",
      },
    });
    assert.equal(crossSite.status, 403);

    // 5. Authenticated list succeeds.
    const okList = await apiJson<V2ProjectSummary[]>("/api/v2/projects");
    assert.equal(okList.status, 200);
    assert.deepEqual(okList.body, []);
  });

  test("full v2 lifecycle: create, v1 isolation, param rerun + SSE, Break-It, tracked changes, autopilot, export, delete", async () => {
    assert.ok(server);

    const assayCsvPath = path.join(root, "assay.csv");
    const fragileCsvPath = path.join(root, "fragile_sites.csv");
    await writeFile(assayCsvPath, ASSAY_CSV, "utf8");
    await writeFile(fragileCsvPath, FRAGILE_SITE_CSV, "utf8");

    // Reject symlink and directory source paths on project creation.
    const symlinkPath = path.join(root, "link.csv");
    await symlink(assayCsvPath, symlinkPath);
    const badSymlink = await apiJson<{ error: string }>("/api/v2/projects", {
      method: "POST",
      body: { title: "Bad Symlink", sourcePaths: [symlinkPath], startIntake: false },
    });
    assert.equal(badSymlink.status, 400);

    const badDir = await apiJson<{ error: string }>("/api/v2/projects", {
      method: "POST",
      body: { title: "Bad Dir", sourcePaths: [root], startIntake: false },
    });
    assert.equal(badDir.status, 400);

    // Create valid v2 project without auto-intake.
    const created = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: {
        title: "TR9 Viability Study",
        question: "Does TR9 increase treated signal across assay sites?",
        scopeNotes: "Require leave-one-group-out checks.",
        sourcePaths: [assayCsvPath],
        startIntake: false,
      },
    });
    assert.equal(created.status, 201);
    const projectId = created.body.evaluated.project.id;
    assert.equal(projectId, "tr9-viability-study");
    assert.equal(created.body.sources.length, 1);
    assert.equal(created.body.sources[0]?.name, "assay.csv");

    // Verify removed legacy v1 routes return 404.
    const v1Boards = await apiJson<{ error: string }>("/api/boards");
    assert.equal(v1Boards.status, 404);
    const v1Skipped = await apiJson<{ error: string }>("/api/skipped-board-folders");
    assert.equal(v1Skipped.status, 404);

    // Verify v2 projects list reports the new project.
    const v2List = await apiJson<V2ProjectSummary[]>("/api/v2/projects");
    assert.equal(v2List.status, 200);
    assert.equal(v2List.body.length, 1);
    assert.equal(v2List.body[0]?.id, projectId);
    assert.equal(v2List.body[0]?.sourceCount, 1);

    // Update meta + add second source (plus duplicate name deduplication).
    const metaUpdated = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/meta`, {
      method: "PATCH",
      body: {
        title: "TR9 Viability Study (Updated)",
        scopeNotes: "Updated scope notes.",
        choice: { agentProgram: "Claude", model: "claude-sonnet-4-6" },
      },
    });
    assert.equal(metaUpdated.status, 200);
    assert.equal(metaUpdated.body.evaluated.project.title, "TR9 Viability Study (Updated)");
    assert.equal(metaUpdated.body.agentProgramChoice?.agentProgram, "Claude");

    const addedSources = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/sources`, {
      method: "POST",
      body: { sourcePaths: [fragileCsvPath, assayCsvPath] },
    });
    assert.equal(addedSources.status, 200);
    const sourceNames = addedSources.body.sources.map((s) => s.name).sort();
    assert.deepEqual(sourceNames, ["assay-2.csv", "assay.csv", "fragile_sites.csv"]);

    // Verify open-source validates confinement and page number.
    const badOpenTraversal = await apiJson<{ error: string }>(`/api/v2/projects/${projectId}/open-source`, {
      method: "POST",
      body: { sourceFile: "../project.json", page: 1 },
    });
    assert.equal(badOpenTraversal.status, 400);

    const badOpenPage = await apiJson<{ error: string }>(`/api/v2/projects/${projectId}/open-source`, {
      method: "POST",
      body: { sourceFile: "assay.csv", page: 0 },
    });
    assert.equal(badOpenPage.status, 400);

    const okOpen = await apiJson<void>(`/api/v2/projects/${projectId}/open-source`, {
      method: "POST",
      body: { sourceFile: "assay.csv", page: 2 },
    });
    assert.equal(okOpen.status, 204);
    assert.equal(openedSources.length, 1);
    assert.equal(openedSources[0]?.page, 2);
    assert.ok(openedSources[0]?.filePath.endsWith(path.join(projectId, "sources", "assay.csv")));

    // Add a scientist claim and attach a live-bound parameterized data check with an SVG figure.
    const addedClaim = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/claims`, {
      method: "POST",
      body: { text: "Initial hypothesis text." },
    });
    assert.equal(addedClaim.status, 201);
    const claimId = addedClaim.body.evaluated.claims[0]!.claim.id;
    assert.equal(claimId, "claim-1");

    const editedClaim = await apiJson<V2ProjectStateResponse>(
      `/api/v2/projects/${projectId}/claims/${claimId}`,
      {
        method: "PATCH",
        body: {
          text: "TR9 raises signal by {{chk-assay:mean_diff:.2f}} units (scale={{chk-assay:scale:.1f}}).",
          competingGroupId: "grp-tr9",
        },
      },
    );
    assert.equal(editedClaim.status, 200);
    assert.equal(editedClaim.body.evaluated.claims[0]?.claim.competingGroupId, "grp-tr9");

    // Seed check chk-assay on disk and run it once inside the OS sandbox.
    const projectDir = path.join(boardsFolder, projectId);
    const dataUnit = await extractCsvDataUnit(path.join(projectDir, "sources", "assay.csv"), {
      unitColumn: "sample_id",
      unitKind: "global",
      cohortIds: ["assay-1"],
    });
    const now = new Date().toISOString();
    const check: Check = {
      id: "chk-assay",
      kind: "data",
      title: "Assay treated vs vehicle mean difference",
      role: "primary",
      verdict: "inconclusive",
      summary: "Pending execution",
      dataUnit,
      declaredInputs: ["assay.csv"],
      scriptPath: "checks/chk-assay/script.py",
      paramsPath: "checks/chk-assay/params.json",
      outDir: "checks/chk-assay/out",
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };
    await writeCheckFiles(projectDir, check, {
      script: SCALABLE_SVG_SCRIPT,
      params: { input_file: "assay.csv", scale: 1.0, min_diff: 5.0 },
    });
    const projectBeforeRun = await readProject(projectDir);
    await writeProject(projectDir, {
      ...projectBeforeRun,
      checks: { ...projectBeforeRun.checks, "chk-assay": check },
      claims: projectBeforeRun.claims.map((c) =>
        c.id === claimId ? { ...c, evidence: [{ checkId: "chk-assay", role: "primary" as const }] } : c,
      ),
      updatedAt: now,
    });
    await runSandboxedDataCheck(projectDir, "chk-assay", { sandboxMode: "os" });

    // Check detail and figure serving (including cookie-authenticated GET figure + strict SVG CSP!).
    const detailResp = await apiJson<V2CheckDetailResponse>(`/api/v2/projects/${projectId}/checks/chk-assay`);
    assert.equal(detailResp.status, 200);
    assert.ok(detailResp.body.script?.includes("scaled_diff"));
    assert.equal(detailResp.body.params?.scale, 1);
    assert.ok(detailResp.body.figureUrl?.includes(`/api/v2/projects/${projectId}/checks/chk-assay/figure`));

    const homeResp = await fetch(server.launchUrl);
    const cookieHeader = homeResp.headers.get("set-cookie")!.split(";")[0]!;
    const figResp = await fetch(`${server.url}${detailResp.body.figureUrl!.replace(/^\//, "")}`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(figResp.status, 200);
    assert.equal(figResp.headers.get("content-type"), "image/svg+xml");
    assert.equal(figResp.headers.get("x-content-type-options"), "nosniff");
    assert.equal(figResp.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    const figSvg = await figResp.text();
    assert.ok(figSvg.includes("<svg"));
    assert.ok(figSvg.includes("scaled_diff=7.80"));

    // Subscribe to SSE with session cookie, then trigger PATCH .../params and verify live SSE push!
    const sseAbort = new AbortController();
    const sseResp = await fetch(`${server.url}api/v2/projects/${projectId}/events`, {
      headers: { Cookie: cookieHeader },
      signal: sseAbort.signal,
    });
    assert.equal(sseResp.status, 200);
    assert.ok(sseResp.headers.get("content-type")?.includes("text/event-stream"));

    const sseReader = sseResp.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = "";
    const readNextStateEvent = async (): Promise<V2ProjectStateResponse> => {
      while (true) {
        const sep = sseBuffer.indexOf("\n\n");
        if (sep !== -1) {
          const frame = sseBuffer.slice(0, sep);
          sseBuffer = sseBuffer.slice(sep + 2);
          const dataLine = frame.split("\n").find((line) => line.startsWith("data: "));
          if (dataLine) {
            return JSON.parse(dataLine.slice("data: ".length)) as V2ProjectStateResponse;
          }
          continue;
        }
        const chunk = await sseReader.read();
        if (chunk.done) throw new Error("SSE stream closed unexpectedly");
        sseBuffer += decoder.decode(chunk.value, { stream: true });
      }
    };

    const initialSseState = await readNextStateEvent();
    assert.equal(initialSseState.evaluated.claims[0]?.primaryStatus, "observed");
    assert.equal(
      initialSseState.evaluated.claims[0]?.renderedText,
      "TR9 raises signal by 7.80 units (scale=1.0).",
    );

    // PATCH params -> OS-sandboxed Python rerun updates live number from 7.80 to 15.60!
    const rerunResp = await apiJson<V2UpdateParamsResponse>(
      `/api/v2/projects/${projectId}/checks/chk-assay/params`,
      {
        method: "PATCH",
        body: { paramsPatch: { scale: 2.0 } },
      },
    );
    assert.equal(rerunResp.status, 200);
    assert.equal(rerunResp.body.check.result?.metrics.mean_diff, 15.6);
    assert.equal(
      rerunResp.body.state.evaluated.claims[0]?.renderedText,
      "TR9 raises signal by 15.60 units (scale=2.0).",
    );

    const pushedSseState = await readNextStateEvent();
    assert.equal(
      pushedSseState.evaluated.claims[0]?.renderedText,
      "TR9 raises signal by 15.60 units (scale=2.0).",
    );
    sseAbort.abort();

    // Deterministic Break-It check downgrades claim-1 from observed -> fragile!
    const breakItResp = await apiJson<V2ProjectStateResponse>(
      `/api/v2/projects/${projectId}/claims/${claimId}/break-it`,
      {
        method: "POST",
        body: {
          mode: "deterministic",
          deterministicKind: "leave-one-group-out",
          sourceFile: "fragile_sites.csv",
          params: {
            group_column: "site",
            condition_column: "condition",
            value_column: "value",
            group_a: "vehicle",
            group_b: "treated",
            expected_sign: "positive",
            min_survival_fraction: 1.0,
          },
        },
      },
    );
    assert.equal(breakItResp.status, 200);
    assert.equal(breakItResp.body.evaluated.claims[0]?.primaryStatus, "fragile");
    assert.ok(
      breakItResp.body.lastBriefing?.statusTransitions.some(
        (tr) => tr.claimId === claimId && tr.beforeStatus === "observed" && tr.afterStatus === "fragile",
      ),
      "Expected observed -> fragile transition in lastBriefing",
    );

    // Tracked changes: Accept & Reject (+ 409 on re-accept).
    let projForChanges = await readProject(projectDir);
    projForChanges = proposeChange(
      projForChanges,
      {
        id: "chg-accept-1",
        kind: "add-claim",
        claimId: "claim-2",
        proposedText: "Vehicle controls remain flat across all three sites.",
        reason: "Document baseline control behavior.",
      },
      "agent",
    );
    projForChanges = proposeChange(
      projForChanges,
      {
        id: "chg-reject-1",
        kind: "reword-claim",
        claimId,
        proposedText: "Overstated claim wording.",
        reason: "Proposed rewording to test rejection.",
      },
      "agent",
    );
    await writeProject(projectDir, projForChanges);

    const accepted = await apiJson<V2ProjectStateResponse>(
      `/api/v2/projects/${projectId}/changes/chg-accept-1/accept`,
      { method: "POST" },
    );
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.evaluated.claims.length, 2);
    assert.ok(accepted.body.evaluated.claims.some((c) => c.claim.id === "claim-2"));

    const doubleAccept = await apiJson<{ error: string }>(
      `/api/v2/projects/${projectId}/changes/chg-accept-1/accept`,
      { method: "POST" },
    );
    assert.equal(doubleAccept.status, 409);

    const rejected = await apiJson<V2ProjectStateResponse>(
      `/api/v2/projects/${projectId}/changes/chg-reject-1/reject`,
      { method: "POST" },
    );
    assert.equal(rejected.status, 200);
    assert.equal(rejected.body.evaluated.pendingChanges.length, 0);
    assert.equal(
      rejected.body.evaluated.claims.find((c) => c.claim.id === claimId)?.claim.text,
      "TR9 raises signal by {{chk-assay:mean_diff:.2f}} units (scale={{chk-assay:scale:.1f}}).",
    );

    // Autopilot start + wait/stop + briefing diff.
    const apStart = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/autopilot/start`, {
      method: "POST",
      body: {
        scope: "literature",
        maxDurationMs: 10_000,
        maxRuns: 1,
        stopWhen: "budget",
      },
    });
    assert.equal(apStart.status, 202);

    // Wait briefly for the fast mock run to finish, or stop cleanly.
    let apState = apStart.body;
    for (let i = 0; i < 40 && apState.autopilot.isRunning; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      const polled = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
      apState = polled.body;
    }
    const apStop = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/autopilot/stop`, {
      method: "POST",
    });
    assert.equal(apStop.status, 200);
    assert.equal(apStop.body.autopilot.isRunning, false);
    assert.ok(apStop.body.lastBriefing !== undefined, "Expected briefing diff after autopilot");

    // Export validation: reject inside boardsFolder / projectDir.
    const badExport = await apiJson<{ error: string }>(`/api/v2/projects/${projectId}/export`, {
      method: "POST",
      body: { destinationFolder: path.join(boardsFolder, "nested-export") },
    });
    assert.equal(badExport.status, 400);

    // Export to external folder and execute exported run_all.py!
    const exportDest = path.join(root, "exported-bundle");
    const exported = await apiJson<V2ExportResponse>(`/api/v2/projects/${projectId}/export`, {
      method: "POST",
      body: { destinationFolder: exportDest },
    });
    assert.equal(exported.status, 201);
    assert.equal(exported.body.exportedChecks.includes("chk-assay"), true);
    assert.equal(exportedFolders.length, 1);

    const runAll = await execFileAsync("python3", [exported.body.runAllPath], { timeout: 30_000 });
    const runAllReport = JSON.parse(runAll.stdout) as { ok: boolean; errors: string[] };
    assert.equal(runAllReport.ok, true, `run_all.py failed: ${runAll.stdout}\n${runAll.stderr}`);
    assert.deepEqual(runAllReport.errors, []);

    // Delete project and verify cleanup.
    const deleted = await apiJson<void>(`/api/v2/projects/${projectId}`, { method: "DELETE" });
    assert.equal(deleted.status, 204);
    const existsAfterDelete = await stat(projectDir).then(
      () => true,
      () => false,
    );
    assert.equal(existsAfterDelete, false);

    const getAfterDelete = await apiJson<{ error: string }>(`/api/v2/projects/${projectId}`);
    assert.equal(getAfterDelete.status, 404);
  });

  test("Must-Fix #3, #13, #14 & Should-Fix: concurrent mutations, safe deletion, monotonic revision, and figure cache-busting", async () => {
    assert.ok(server);

    const assayCsvPath = path.join(root, "assay.csv");
    await writeFile(assayCsvPath, ASSAY_CSV, "utf8");

    // Create project.
    const created = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: {
        title: "Concurrency & Revision Project",
        question: "Are concurrent updates serialized and revisions monotonic?",
        sourcePaths: [assayCsvPath],
        startIntake: false,
      },
    });
    assert.equal(created.status, 201);
    const projectId = created.body.evaluated.project.id;
    const revInitial = created.body.revision;
    assert.ok(revInitial >= 1);

    // Repeated reads without mutations keep the exact same revision (never inflating on read).
    const read1 = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
    const read2 = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
    assert.equal(read1.body.revision, revInitial);
    assert.equal(read2.body.revision, revInitial);

    // Must-Fix #3: 5 concurrent POST /claims never lose updates or collide on IDs.
    const claimResults = await Promise.all(
      [1, 2, 3, 4, 5].map((n) =>
        apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/claims`, {
          method: "POST",
          body: { text: `Concurrent claim ${n}.` },
        }),
      ),
    );
    for (const res of claimResults) {
      assert.equal(res.status, 201);
    }
    const afterClaims = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
    assert.equal(afterClaims.body.evaluated.claims.length, 5);
    assert.deepEqual(
      afterClaims.body.evaluated.claims.map((c) => c.claim.id).sort(),
      ["claim-1", "claim-2", "claim-3", "claim-4", "claim-5"],
    );
    assert.ok(afterClaims.body.revision >= revInitial + 5, "Revision must increment monotonically per mutation");

    // Must-Fix #3: Concurrent POST /sources with identical basename never collide or fail on EEXIST.
    const sourceAdds = await Promise.all(
      [1, 2, 3].map(() =>
        apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/sources`, {
          method: "POST",
          body: { sourcePaths: [assayCsvPath] },
        }),
      ),
    );
    for (const res of sourceAdds) {
      assert.equal(res.status, 200);
    }
    const afterSources = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
    assert.equal(afterSources.body.sources.length, 4);

    // Must-Fix #3: Concurrent POST /changes/:id/accept allows exactly ONE 200 and ONE 409!
    const projectDir = path.join(boardsFolder, projectId);
    const projForChange = await readProject(projectDir);
    const withChange = proposeChange(
      projForChange,
      {
        id: "chg-race-1",
        kind: "add-claim",
        claimId: "claim-race-added",
        proposedText: "Added once under concurrency.",
        reason: "Race test",
      },
      "agent",
    );
    await writeProject(projectDir, withChange);

    const acceptRace = await Promise.all([
      apiJson<V2ProjectStateResponse | { error: string }>(
        `/api/v2/projects/${projectId}/changes/chg-race-1/accept`,
        { method: "POST" },
      ),
      apiJson<V2ProjectStateResponse | { error: string }>(
        `/api/v2/projects/${projectId}/changes/chg-race-1/accept`,
        { method: "POST" },
      ),
    ]);
    const acceptStatuses = acceptRace.map((r) => r.status).sort();
    assert.deepEqual(acceptStatuses, [200, 409]);

    // Should-Fix: Figure cache-busting changes ?v= when plot-only param updates SVG bytes while result.json stays identical!
    const plotOnlyScript = `import argparse, json
from pathlib import Path
parser = argparse.ArgumentParser()
parser.add_argument("--params", required=True)
parser.add_argument("--out", required=True)
args = parser.parse_args()
params = json.loads(Path(args.params).read_text(encoding="utf-8"))
color = params.get("color", "#0072B2")
out_dir = Path(args.out)
out_dir.mkdir(parents=True, exist_ok=True)
(out_dir / "fig.svg").write_text(f'<svg xmlns="http://www.w3.org/2000/svg"><rect fill="{color}" width="10" height="10"/></svg>\\n', encoding="utf-8")
(out_dir / "result.json").write_text(json.dumps({
    "verdict": "supports",
    "summary": "Identical metrics payload",
    "metrics": {"x": 1.0},
    "figurePath": "fig.svg",
}, indent=2) + "\\n", encoding="utf-8")
`;
    const dataUnit = await extractCsvDataUnit(path.join(projectDir, "sources", "assay.csv"), {
      unitColumn: "sample_id",
      unitKind: "global",
    });
    const plotCheck: Check = {
      id: "chk-plot-only",
      kind: "data",
      title: "Plot-only cache bust check",
      role: "primary",
      verdict: "inconclusive",
      summary: "Pending",
      dataUnit,
      declaredInputs: ["assay.csv"],
      scriptPath: "checks/chk-plot-only/script.py",
      paramsPath: "checks/chk-plot-only/params.json",
      outDir: "checks/chk-plot-only/out",
      authoredBy: { actor: "scientist" },
      createdAt: new Date().toISOString(),
    };
    await writeCheckFiles(projectDir, plotCheck, { script: plotOnlyScript, params: { color: "#0072B2" } });
    const projSeed = await readProject(projectDir);
    await writeProject(projectDir, {
      ...projSeed,
      checks: { ...projSeed.checks, "chk-plot-only": plotCheck },
    });
    await runSandboxedDataCheck(projectDir, "chk-plot-only", { sandboxMode: "workspace-only" });

    const beforePlotState = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
    const urlBefore = beforePlotState.body.figures.find((f) => f.checkId === "chk-plot-only")?.figureUrl;
    assert.ok(urlBefore && urlBefore.includes("?v="));

    const afterPlotRerun = await apiJson<V2UpdateParamsResponse>(
      `/api/v2/projects/${projectId}/checks/chk-plot-only/params`,
      { method: "PATCH", body: { paramsPatch: { color: "#D55E00" } } },
    );
    assert.equal(afterPlotRerun.status, 200);
    const urlAfter = afterPlotRerun.body.state.figures.find((f) => f.checkId === "chk-plot-only")?.figureUrl;
    assert.ok(urlAfter && urlAfter.includes("?v="));
    assert.notEqual(urlBefore, urlAfter, "Figure cache-buster must change when SVG bytes change even if result.json is identical");

    // Must-Fix #14: Monotonic revision across rapid sequential mutations + concurrent reads.
    const revBeforePatch = afterPlotRerun.body.state.revision;
    const [concurrentRead, metaPatch] = await Promise.all([
      apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`),
      apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/meta`, {
        method: "PATCH",
        body: { scopeNotes: "Updated revision check" },
      }),
    ]);
    assert.equal(metaPatch.status, 200);
    assert.ok(metaPatch.body.revision > revBeforePatch);
    assert.ok(concurrentRead.body.revision <= metaPatch.body.revision);
    if (concurrentRead.body.evaluated.project.scopeNotes !== "Updated revision check") {
      assert.ok(
        concurrentRead.body.revision < metaPatch.body.revision,
        "A stale read must NEVER carry a revision >= the newer mutation revision",
      );
    }

    // Must-Fix #13: Delete project cleans Autopilot/briefing/error history so recreating same ID starts fresh.
    const delResp = await apiJson<void>(`/api/v2/projects/${projectId}`, { method: "DELETE" });
    assert.equal(delResp.status, 204);
    assert.equal(await stat(projectDir).then(() => true, () => false), false);

    const recreated = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: {
        title: "Concurrency & Revision Project",
        question: "Freshly recreated project",
        startIntake: false,
      },
    });
    assert.equal(recreated.status, 201);
    assert.equal(recreated.body.evaluated.project.id, projectId);
    assert.equal(recreated.body.lastBriefing, undefined, "Recreated project must not inherit deleted project's lastBriefing");
    assert.equal(recreated.body.lastError, undefined, "Recreated project must not inherit deleted project's lastError");
    assert.equal(recreated.body.autopilot.runsCompleted, 0);
  });

  test("Round 2 endpoints: reject-with-reason, confirm-claim, hand-edit confirms & blocks retired, rivals, quick-confound, guidance, persisted briefing across restarts, and Full Auto undo", async () => {
    assert.ok(server);

    const assayCsvPath = path.join(root, "assay.csv");
    await writeFile(assayCsvPath, ASSAY_CSV, "utf8");

    const created = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: {
        title: "Round 2 Endpoints Study",
        question: "Does treatment raise assay signal across sites?",
        sourcePaths: [assayCsvPath],
        startIntake: false,
      },
    });
    assert.equal(created.status, 201);
    const projectId = created.body.evaluated.project.id;
    const projectDir = path.join(boardsFolder, projectId);

    // CSV columns must be populated on V2SourceInfo for quick-confound UI chips.
    assert.deepEqual(created.body.sources[0]?.columns, ["sample_id", "site", "condition", "value"]);

    // Seed an unreviewed claim (simulating Full Auto acceptance), a retired claim, and a primary check with design.
    const dataUnit = await extractCsvDataUnit(path.join(projectDir, "sources", "assay.csv"), {
      unitColumn: "sample_id",
      unitKind: "global",
      cohortIds: ["assay-1"],
    });
    const now = new Date().toISOString();
    const primaryCheck: Check = {
      id: "chk-assay",
      kind: "data",
      title: "Assay treated vs vehicle mean difference",
      role: "primary",
      verdict: "inconclusive",
      summary: "Pending execution",
      dataUnit,
      declaredInputs: ["assay.csv"],
      scriptPath: "checks/chk-assay/script.py",
      paramsPath: "checks/chk-assay/params.json",
      outDir: "checks/chk-assay/out",
      design: {
        input_csv: "assay.csv",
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
      authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
      createdAt: now,
    };
    await writeCheckFiles(projectDir, primaryCheck, {
      script: SCALABLE_SVG_SCRIPT,
      params: { input_file: "assay.csv", scale: 1.0, min_diff: 5.0 },
    });

    let seeded = await readProject(projectDir);
    seeded = {
      ...seeded,
      checks: { ...seeded.checks, "chk-assay": primaryCheck },
      claims: [
        {
          id: "claim-unrev-1",
          text: "Treatment increases assay value by {{chk-assay:mean_diff:.2f}}.",
          evidence: [{ checkId: "chk-assay", role: "primary" }],
          reviewState: "unreviewed",
          authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-unrev-2",
          text: "Secondary auto-accepted claim to confirm via hand edit.",
          evidence: [],
          reviewState: "unreviewed",
          authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-retired-1",
          text: "Ruled-out historical claim.",
          evidence: [],
          retiredAt: now,
          retiredReason: "Contradicted by follow-up assay.",
          authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      updatedAt: now,
    };
    seeded = proposeChange(
      seeded,
      {
        id: "chg-reason-test",
        kind: "reword-claim",
        claimId: "claim-unrev-1",
        proposedText: "Overly broad claim text.",
        reason: "Test rejection note persistence.",
      },
      "agent",
    );
    await writeProject(projectDir, seeded);
    await runSandboxedDataCheck(projectDir, "chk-assay", { sandboxMode: "os" });

    // Trap #4: GET /api/v2/projects summary MUST exclude retired claims from claimCount and statusCounts!
    const summaryList = await apiJson<V2ProjectSummary[]>("/api/v2/projects");
    assert.equal(summaryList.status, 200);
    const projSummary = summaryList.body.find((p) => p.id === projectId);
    assert.ok(projSummary);
    assert.equal(projSummary.claimCount, 2, "Retired claim must not count in V2ProjectSummary.claimCount");
    const totalCounted = Object.values(projSummary.statusCounts).reduce((a, b) => a + b, 0);
    assert.equal(totalCounted, 2, "Retired claim must not count in V2ProjectSummary.statusCounts");

    // Reject with reason > 500 chars fails with 400; valid reason persists resolutionNote.
    const tooLongReject = await apiJson<{ error: string }>(
      `/api/v2/projects/${projectId}/changes/chg-reason-test/reject`,
      { method: "POST", body: { reason: "x".repeat(501) } },
    );
    assert.equal(tooLongReject.status, 400);

    const okReject = await apiJson<V2ProjectStateResponse>(
      `/api/v2/projects/${projectId}/changes/chg-reason-test/reject`,
      { method: "POST", body: { reason: "Confounded by site batching" } },
    );
    assert.equal(okReject.status, 200);
    const rejectedChange = okReject.body.evaluated.project.trackedChanges.find((c) => c.id === "chg-reason-test");
    assert.equal(rejectedChange?.status, "rejected");
    assert.equal(rejectedChange?.resolutionNote, "Confounded by site batching");

    // Confirm unreviewed claim via POST .../confirm; retired claim rejected with 409.
    const confirmRetired = await apiJson<{ error: string }>(
      `/api/v2/projects/${projectId}/claims/claim-retired-1/confirm`,
      { method: "POST" },
    );
    assert.equal(confirmRetired.status, 409);

    const confirmedResp = await apiJson<{ state: V2ProjectStateResponse }>(
      `/api/v2/projects/${projectId}/claims/claim-unrev-1/confirm`,
      { method: "POST" },
    );
    assert.equal(confirmedResp.status, 200);
    assert.equal(
      confirmedResp.body.state.evaluated.claims.find((c) => c.claim.id === "claim-unrev-1")?.claim.reviewState,
      undefined,
    );

    // Trap #4: PATCH retired claim returns 409; PATCH unreviewed claim clears reviewState!
    const editRetired = await apiJson<{ error: string }>(
      `/api/v2/projects/${projectId}/claims/claim-retired-1`,
      { method: "PATCH", body: { text: "Attempt to edit retired claim." } },
    );
    assert.equal(editRetired.status, 409);

    const editUnrev = await apiJson<V2ProjectStateResponse>(
      `/api/v2/projects/${projectId}/claims/claim-unrev-2`,
      { method: "PATCH", body: { text: "Scientist-edited confirmed wording." } },
    );
    assert.equal(editUnrev.status, 200);
    const editedClaim2 = editUnrev.body.evaluated.claims.find((c) => c.claim.id === "claim-unrev-2")?.claim;
    assert.equal(editedClaim2?.reviewState, undefined, "Hand-editing an unreviewed claim must clear reviewState");
    assert.equal(editedClaim2?.authoredBy.actor, "scientist");

    // Guidance CRUD + validation.
    const badGuidance = await apiJson<{ error: string }>(`/api/v2/projects/${projectId}/guidance`, {
      method: "POST",
      body: { text: "   " },
    });
    assert.equal(badGuidance.status, 400);

    const addedGuidance = await apiJson<{ state: V2ProjectStateResponse; guidanceItem: ProjectGuidanceItem }>(
      `/api/v2/projects/${projectId}/guidance`,
      {
        method: "POST",
        body: { text: "Check site-level batch confounding", claimId: "claim-unrev-1" },
      },
    );
    assert.equal(addedGuidance.status, 201);
    assert.equal(addedGuidance.body.guidanceItem.text, "Check site-level batch confounding");
    assert.equal(addedGuidance.body.guidanceItem.claimId, "claim-unrev-1");
    assert.equal(addedGuidance.body.state.guidance?.length, 1);

    const deletedGuidance = await apiJson<{ state: V2ProjectStateResponse }>(
      `/api/v2/projects/${projectId}/guidance/${addedGuidance.body.guidanceItem.id}`,
      { method: "DELETE" },
    );
    assert.equal(deletedGuidance.status, 200);
    assert.equal(deletedGuidance.body.state.guidance?.length, 0);

    // Guidance targeting a retired claim MUST return 409.
    const retiredGuidance = await apiJson<{ error: string }>(`/api/v2/projects/${projectId}/guidance`, {
      method: "POST",
      body: { text: "Focus on retired claim", claimId: "claim-retired-1" },
    });
    assert.equal(retiredGuidance.status, 409);

    // Quick confound on a claim WITHOUT a linked two-group design MUST return 400 (never invent a comparison!).
    const noDesignResp = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/claims`, {
      method: "POST",
      body: { text: "Claim without any linked two-group check design." },
    });
    assert.equal(noDesignResp.status, 201);
    const noDesignId = noDesignResp.body.evaluated.claims.find(
      (c) => c.claim.text === "Claim without any linked two-group check design.",
    )!.claim.id;
    const noDesignConfound = await apiJson<{ error: string }>(
      `/api/v2/projects/${projectId}/claims/${noDesignId}/quick-confound`,
      { method: "POST", body: { column: "site" } },
    );
    assert.equal(noDesignConfound.status, 400);

    // Quick confound endpoint: 400 on nonexistent column, 409 on retired claim, 200 on real CSV column `site`.
    const badConfoundCol = await apiJson<{ error: string }>(
      `/api/v2/projects/${projectId}/claims/claim-unrev-1/quick-confound`,
      { method: "POST", body: { column: "nonexistent_col" } },
    );
    assert.equal(badConfoundCol.status, 400);

    const retiredConfound = await apiJson<{ error: string }>(
      `/api/v2/projects/${projectId}/claims/claim-retired-1/quick-confound`,
      { method: "POST", body: { column: "site" } },
    );
    assert.equal(retiredConfound.status, 409);

    const okConfound = await apiJson<{ state: V2ProjectStateResponse; check: Check }>(
      `/api/v2/projects/${projectId}/claims/claim-unrev-1/quick-confound`,
      { method: "POST", body: { column: "site" } },
    );
    assert.equal(okConfound.status, 200);
    assert.equal(okConfound.body.check.role, "break-it");
    assert.equal(okConfound.body.check.verdict, "supports");

    // Rivals endpoint: 409 on retired claim, 202 on live claim.
    const retiredRivals = await apiJson<{ error: string }>(
      `/api/v2/projects/${projectId}/claims/claim-retired-1/rivals`,
      { method: "POST", body: {} },
    );
    assert.equal(retiredRivals.status, 409);

    const okRivals = await apiJson<{ run: { kind: string }; state: V2ProjectStateResponse }>(
      `/api/v2/projects/${projectId}/claims/claim-unrev-1/rivals`,
      { method: "POST", body: {} },
    );
    assert.equal(okRivals.status, 202);
    assert.equal(okRivals.body.run.kind, "rivals");
    for (let i = 0; i < 40; i += 1) {
      const polled = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
      if (polled.body.activeRuns.length === 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    // Snapshot & Full Auto run -> persists briefing.json -> survives server restart & param rerun -> Undo restores byte-for-byte!
    const claimsBeforeFullAuto = await readFile(path.join(projectDir, "claims.json"), "utf8");
    const fullAutoStart = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/autopilot/start`, {
      method: "POST",
      body: {
        mode: "full-auto",
        scope: "break-it",
        maxDurationMs: 15_000,
        maxRuns: 3,
        stopWhen: "budget",
      },
    });
    assert.equal(fullAutoStart.status, 202);

    let afterFullAuto = fullAutoStart.body;
    for (let i = 0; i < 300 && afterFullAuto.autopilot.isRunning; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      afterFullAuto = (await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`)).body;
    }
    assert.equal(afterFullAuto.autopilot.isRunning, false);
    assert.equal(afterFullAuto.undoAvailable, true);
    assert.ok(afterFullAuto.persistedBriefing !== undefined, "Expected persistedBriefing after Full Auto");
    const savedAnswer = afterFullAuto.persistedBriefing!.oneSentenceAnswer;

    // Close and restart the server -> persisted briefing.json & undoAvailable survive restart!
    await server.close();
    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder,
      agentPrograms: [
        createMockProposalAgent("Claude", "claude-sonnet-4-6", async () => {}),
        createMockProposalAgent("Codex", "gpt-5.4", async () => {}),
      ],
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    const afterRestart = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
    assert.equal(afterRestart.status, 200);
    assert.equal(afterRestart.body.persistedBriefing?.oneSentenceAnswer, savedAnswer);
    assert.equal(afterRestart.body.undoAvailable, true);

    // One-click Undo restores claims.json byte-for-byte and removes checks created during Full Auto!
    const undoResp = await apiJson<V2UndoFullAutoResponse>(`/api/v2/projects/${projectId}/undo-full-auto`, {
      method: "POST",
    });
    assert.equal(undoResp.status, 200);
    assert.ok(undoResp.body.restoredChecksRemoved.length > 0, "Expected checks created during Full Auto to be removed");
    assert.equal(undoResp.body.state.undoAvailable, false);
    const claimsAfterUndo = await readFile(path.join(projectDir, "claims.json"), "utf8");
    assert.equal(claimsAfterUndo, claimsBeforeFullAuto, "claims.json must be restored byte-for-byte on undo");

    // Second undo returns 404 since the snapshot was consumed.
    const secondUndo = await apiJson<{ error: string }>(`/api/v2/projects/${projectId}/undo-full-auto`, {
      method: "POST",
    });
    assert.equal(secondUndo.status, 404);

    // Run Full Auto again, then perform a parameter rerun: briefing.json survives, while undoAvailable turns false so Undo never wipes later scientist work!
    const secondFullAuto = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/autopilot/start`, {
      method: "POST",
      body: {
        mode: "full-auto",
        scope: "break-it",
        maxDurationMs: 15_000,
        maxRuns: 3,
        stopWhen: "budget",
      },
    });
    assert.equal(secondFullAuto.status, 202);
    let afterSecondAuto = secondFullAuto.body;
    for (let i = 0; i < 300 && afterSecondAuto.autopilot.isRunning; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      afterSecondAuto = (await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`)).body;
    }
    assert.equal(afterSecondAuto.undoAvailable, true);
    const savedAnswer2 = afterSecondAuto.persistedBriefing!.oneSentenceAnswer;

    const paramRerun = await apiJson<V2UpdateParamsResponse>(
      `/api/v2/projects/${projectId}/checks/chk-assay/params`,
      { method: "PATCH", body: { paramsPatch: { scale: 1.5 } } },
    );
    assert.equal(paramRerun.status, 200);
    assert.equal(paramRerun.body.state.persistedBriefing?.oneSentenceAnswer, savedAnswer2);
    assert.equal(
      paramRerun.body.state.undoAvailable,
      false,
      "Later parameter edit must disable Full Auto undo so scientist work cannot be lost",
    );
  });

  test("F3 regressions: overlapping outermost runs return 409, scientist edits during/after runs invalidate Undo, no-op/failed launch preserves previous Undo, stopped/failed partial run is Undoable, and deterministic Break-It & Quick Confound support Undo", async () => {
    assert.ok(server);
    await server.close();

    // Start a server with controllable blocking/no-op/partial-write/throw agent modes.
    let gateResolve: (() => void) | undefined;
    let gateStartedResolve: (() => void) | undefined;
    let gateStarted = new Promise<void>((r) => {
      gateStartedResolve = r;
    });

    const controlledClaude: AgentProgram = {
      name: "Claude",
      defaultChoice: { model: "claude-sonnet-4-6" },
      listModels: async () => [{ name: "claude-sonnet-4-6", displayName: "claude-sonnet-4-6", efforts: [] }],
      startRun(request: RunRequest): AgentRun {
        if (request.instruction.includes("THROW_ON_LAUNCH")) {
          throw new Error("Simulated launch failure before run started");
        }
        let stopped = false;
        const done = (async () => {
          const stagingDir = extractStagingDir(request);
          if (request.instruction.includes("BLOCK_UNTIL_RELEASED")) {
            gateStartedResolve?.();
            await new Promise<void>((resolve) => {
              gateResolve = resolve;
            });
            if (stopped) return;
            await writeFile(
              path.join(stagingDir, "proposal.json"),
              JSON.stringify({
                checks: [
                  {
                    id: "chk-after-edit",
                    kind: "passage",
                    title: "Passage written after scientist edited",
                    role: "context",
                    verdict: "supports",
                    summary: "Written after intervening edit.",
                    passage: {
                      sourceFile: "notes.txt",
                      page: 1,
                      quote: "Independent assay note confirms treatment direction.",
                    },
                  },
                ],
                changes: [],
              }),
              "utf8",
            );
            return;
          }
          if (request.instruction.includes("STOP_AFTER_PARTIAL_WRITE")) {
            // Simulate a run that already wrote a partial check + fetched file on disk before failing (outcome.ingestion === undefined).
            const partialProjectDir = path.join(boardsFolder, "f3-concurrency-undo-study");
            const partialCheckDir = path.join(partialProjectDir, "checks", "chk-partial-99");
            await mkdir(partialCheckDir, { recursive: true });
            const partialCheck: Check = {
              id: "chk-partial-99",
              kind: "passage",
              title: "Partial passage check",
              role: "context",
              verdict: "inconclusive",
              summary: "Partial output written before failure.",
              dataUnit: {
                unitIds: [],
                inputHashes: [],
                derivedFromHashes: [],
                cohortIds: [],
                rowFingerprintCounts: {},
              },
              declaredInputs: ["notes.txt"],
              passage: {
                sourceFile: "notes.txt",
                sourceHash: "partialhash",
                page: 1,
                quote: "Independent assay note confirms treatment direction.",
              },
              authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
              createdAt: new Date().toISOString(),
            };
            const partialCheckTmp = path.join(partialCheckDir, "check.json.tmp");
            await writeFile(partialCheckTmp, `${JSON.stringify(partialCheck, null, 2)}\n`, "utf8");
            await rename(partialCheckTmp, path.join(partialCheckDir, "check.json"));
            const fetchedDir = path.join(partialProjectDir, "sources", "fetched");
            await mkdir(fetchedDir, { recursive: true });
            await writeFile(path.join(fetchedDir, "partial-source.csv"), "a,b\n1,2\n", "utf8");
            throw new Error("Run failed after writing partial check");
          }
          if (request.instruction.includes("NOOP_RUN")) {
            await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify({ checks: [], changes: [] }), "utf8");
            return;
          }
          await writeFile(
            path.join(stagingDir, "proposal.json"),
            JSON.stringify({
              checks: [
                {
                  id: "chk-valid-undo-1",
                  kind: "passage",
                  title: "Valid undoable check",
                  role: "context",
                  verdict: "supports",
                  summary: "Supports assay.",
                  passage: {
                    sourceFile: "notes.txt",
                    page: 1,
                    quote: "Independent assay note confirms treatment direction.",
                  },
                },
              ],
              changes: [],
            }),
            "utf8",
          );
        })();
        return {
          done,
          stop: async () => {
            stopped = true;
            gateResolve?.();
            await done.catch(() => {});
          },
        };
      },
    };

    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder,
      agentPrograms: [controlledClaude],
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    const assayCsvPath = path.join(root, "assay.csv");
    const notesTxtPath = path.join(root, "notes.txt");
    await writeFile(assayCsvPath, ASSAY_CSV, "utf8");
    await writeFile(notesTxtPath, "Independent assay note confirms treatment direction.\n", "utf8");

    const created = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: {
        title: "F3 Concurrency Undo Study",
        question: "Does treatment raise assay value?",
        sourcePaths: [assayCsvPath, notesTxtPath],
        startIntake: false,
      },
    });
    assert.equal(created.status, 201);
    const projectId = created.body.evaluated.project.id;
    const projectDir = path.join(boardsFolder, projectId);

    const waitForIdle = async (): Promise<V2ProjectStateResponse> => {
      for (let i = 0; i < 150; i += 1) {
        const st = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
        if (st.body.activeRuns.length === 0 && !st.body.autopilot.isRunning) {
          return st.body;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error("Timed out waiting for project to become idle");
    };

    // Seed a claim with a two-group primary check design for deterministic Break-It & Quick Confound Undo tests.
    const dataUnit = await extractCsvDataUnit(path.join(projectDir, "sources", "assay.csv"), {
      unitColumn: "sample_id",
      unitKind: "global",
      cohortIds: ["assay-1"],
    });
    const now = new Date().toISOString();
    const seedCheck: Check = {
      id: "chk-assay",
      kind: "data",
      title: "Seeded two-group check",
      role: "primary",
      verdict: "supports",
      summary: "Treated > vehicle.",
      dataUnit,
      declaredInputs: ["assay.csv"],
      scriptPath: "checks/chk-assay/script.py",
      paramsPath: "checks/chk-assay/params.json",
      outDir: "checks/chk-assay/out",
      design: {
        input_csv: "assay.csv",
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
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };
    await writeCheckFiles(projectDir, seedCheck, {
      script: SCALABLE_SVG_SCRIPT,
      params: { input_file: "assay.csv", scale: 1.0, min_diff: 5.0 },
    });
    const seededProj = await readProject(projectDir);
    await writeProject(projectDir, {
      ...seededProj,
      checks: { "chk-assay": seedCheck },
      claims: [
        {
          id: "claim-1",
          text: "Treatment raises signal.",
          evidence: [{ checkId: "chk-assay", role: "primary" }],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });
    await runSandboxedDataCheck(projectDir, "chk-assay", { sandboxMode: "workspace-only" });

    // 1. Deterministic Break-It creates an Undoable snapshot that removes the created check cleanly!
    const detBi = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/claims/claim-1/break-it`, {
      method: "POST",
      body: {
        mode: "deterministic",
        deterministicKind: "duplicate-rows",
        sourceFile: "assay.csv",
        params: {
          id_column: "sample_id",
          value_columns: ["value"],
        },
      },
    });
    assert.equal(detBi.status, 200);
    assert.equal(detBi.body.undoAvailable, true, "Deterministic Break-It must create an undoable snapshot");
    const detBiCheckIds = Object.keys(detBi.body.evaluated.project.checks).filter((id) => id.startsWith("breakit-"));
    assert.equal(detBiCheckIds.length, 1);

    const undoDetBi = await apiJson<V2UndoFullAutoResponse>(`/api/v2/projects/${projectId}/undo-full-auto`, {
      method: "POST",
    });
    assert.equal(undoDetBi.status, 200);
    assert.deepEqual(undoDetBi.body.restoredChecksRemoved, detBiCheckIds);
    assert.equal(Object.keys(undoDetBi.body.state.evaluated.project.checks).includes(detBiCheckIds[0]!), false);

    // 2. Quick Confound creates an Undoable snapshot that removes the created check cleanly!
    const qc = await apiJson<{ state: V2ProjectStateResponse; check: Check }>(
      `/api/v2/projects/${projectId}/claims/claim-1/quick-confound`,
      { method: "POST", body: { column: "site" } },
    );
    assert.equal(qc.status, 200);
    assert.equal(qc.body.state.undoAvailable, true, "Quick confound must create an undoable snapshot");
    const qcCheckId = qc.body.check.id;

    const undoQc = await apiJson<V2UndoFullAutoResponse>(`/api/v2/projects/${projectId}/undo-full-auto`, {
      method: "POST",
    });
    assert.equal(undoQc.status, 200);
    assert.deepEqual(undoQc.body.restoredChecksRemoved, [qcCheckId]);

    // 3. Valid run -> Undo available; then NO-OP run & FAILED launch MUST PRESERVE previous Undo!
    const validRun = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      body: { prompt: "Run valid passage check" },
    });
    assert.equal(validRun.status, 202);
    const afterValid = await waitForIdle();
    assert.equal(
      afterValid.undoAvailable,
      true,
      `Expected undoAvailable after validRun; checks=${JSON.stringify(Object.keys(afterValid.evaluated.project.checks))}; lastError=${JSON.stringify(afterValid.lastError)}; activeRuns=${JSON.stringify(afterValid.activeRuns)}`,
    );
    assert.ok(afterValid.evaluated.project.checks["chk-valid-undo-1"]);

    const noopRun = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      body: { prompt: "NOOP_RUN" },
    });
    assert.equal(noopRun.status, 202);
    const afterNoop = await waitForIdle();
    assert.equal(afterNoop.undoAvailable, true, "No-op run must preserve previous valid Undo snapshot");

    const failedLaunch = await apiJson<{ error: string }>(`/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      body: { prompt: "THROW_ON_LAUNCH" },
    });
    assert.ok(failedLaunch.status >= 400);
    const afterFailedLaunch = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
    assert.equal(
      afterFailedLaunch.body.undoAvailable,
      true,
      "Failed launch must discard unfinalized snapshot and preserve previous valid Undo",
    );

    // Undo still cleanly rolls back chk-valid-undo-1!
    const undoValid = await apiJson<V2UndoFullAutoResponse>(`/api/v2/projects/${projectId}/undo-full-auto`, {
      method: "POST",
    });
    assert.equal(undoValid.status, 200);
    assert.equal(undoValid.body.restoredChecksRemoved.includes("chk-valid-undo-1"), true);

    // 4. Failed run that already wrote partial results on disk MUST finalize Undo so scientist can roll back partial work!
    const partialFail = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      body: { prompt: "STOP_AFTER_PARTIAL_WRITE" },
    });
    assert.equal(partialFail.status, 202, `Expected 202, got ${partialFail.status}: ${JSON.stringify(partialFail.body)}`);
    const afterPartialFail = await waitForIdle();
    assert.ok(afterPartialFail.lastError?.includes("partial check"));
    assert.equal(
      afterPartialFail.undoAvailable,
      true,
      "Failed run with partial disk mutations must finalize Undo so partial work can be rolled back",
    );
    const undoPartial = await apiJson<V2UndoFullAutoResponse>(`/api/v2/projects/${projectId}/undo-full-auto`, {
      method: "POST",
    });
    assert.equal(undoPartial.status, 200);
    assert.equal(undoPartial.body.restoredChecksRemoved.includes("chk-partial-99"), true);
    assert.deepEqual(undoPartial.body.restoredFetchedFilesRemoved, ["fetched/partial-source.csv"]);
    assert.equal(
      await stat(path.join(projectDir, "checks", "chk-partial-99")).then(() => true, () => false),
      false,
    );
    assert.equal(
      await stat(path.join(projectDir, "sources", "fetched", "partial-source.csv")).then(() => true, () => false),
      false,
    );

    // 5. Overlapping outermost runs rejected with 409; PATCH /search-settings & POST /runs/stop allowed;
    //    AND scientist edit DURING active run prevents that run from finalizing Undo over the scientist's edit!
    const blockingAsk = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      body: { prompt: "BLOCK_UNTIL_RELEASED" },
    });
    assert.equal(blockingAsk.status, 202);
    await gateStarted;

    // Overlapping ask, intake, search, rivals, deterministic break-it, quick-confound, autopilot ALL return 409!
    const overlapAsk = await apiJson<{ error: string }>(`/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      body: { prompt: "Second overlapping ask" },
    });
    assert.equal(overlapAsk.status, 409);
    assert.match(overlapAsk.body.error, /already in progress/i);

    const overlapIntake = await apiJson<{ error: string }>(`/api/v2/projects/${projectId}/intake`, {
      method: "POST",
      body: {},
    });
    assert.equal(overlapIntake.status, 409);

    const overlapQuickConfound = await apiJson<{ error: string }>(
      `/api/v2/projects/${projectId}/claims/claim-1/quick-confound`,
      { method: "POST", body: { column: "site" } },
    );
    assert.equal(overlapQuickConfound.status, 409);

    const overlapAutopilot = await apiJson<{ error: string }>(`/api/v2/projects/${projectId}/autopilot/start`, {
      method: "POST",
      body: { scope: "all", maxDurationMs: 10_000, maxRuns: 1, stopWhen: "budget" },
    });
    assert.equal(overlapAutopilot.status, 409);

    // PATCH /search-settings MUST still succeed while a run is active!
    const toggleDuringRun = await apiJson<V2ProjectStateResponse>(
      `/api/v2/projects/${projectId}/search-settings`,
      { method: "PATCH", body: { allowWebSearch: true } },
    );
    assert.equal(toggleDuringRun.status, 200);
    assert.equal(toggleDuringRun.body.allowWebSearch, true);

    // Scientist adds a claim WHILE the blocking run is in flight -> invalidates active run's Undo!
    const editDuringRun = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/claims`, {
      method: "POST",
      body: { text: "Scientist claim added during active run." },
    });
    assert.equal(editDuringRun.status, 201);

    // Release the blocking run and wait for it to finish.
    gateResolve?.();
    const afterEditedRun = await waitForIdle();
    assert.equal(
      afterEditedRun.undoAvailable,
      false,
      "Run that saw an intervening scientist edit must NOT finalize Undo over the scientist's edit",
    );
    assert.ok(
      afterEditedRun.evaluated.claims.some((c) => c.claim.text === "Scientist claim added during active run."),
    );

    // Reset gate and verify POST /runs/stop works while a run is active.
    gateStarted = new Promise<void>((r) => {
      gateStartedResolve = r;
    });
    const blockingForStop = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      body: { prompt: "BLOCK_UNTIL_RELEASED" },
    });
    assert.equal(blockingForStop.status, 202);
    await gateStarted;
    const stopRes = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/runs/stop`, {
      method: "POST",
    });
    assert.equal(stopRes.status, 200);
    await waitForIdle();
  });

  test("R2-B2 regressions: no-op Full Auto preserves intake Undo, Undo & question/select reserve concurrency cleanly, manual accept enforces freshness with HTTP 409, and DELETE /sources rolls back transactionally on failure", async () => {
    assert.ok(server);
    await server.close();

    let blockGateResolve: (() => void) | undefined;
    let blockGateStartedResolve: (() => void) | undefined;
    let blockGateStarted = new Promise<void>((r) => {
      blockGateStartedResolve = r;
    });

    const r2Claude: AgentProgram = {
      name: "Claude",
      defaultChoice: { model: "claude-sonnet-4-6" },
      listModels: async () => [{ name: "claude-sonnet-4-6", displayName: "claude-sonnet-4-6", efforts: [] }],
      startRun(request: RunRequest): AgentRun {
        let stopped = false;
        const done = (async () => {
          const stagingDir = extractStagingDir(request);
          if (request.instruction.includes("BLOCK_CONCURRENCY_CHECK")) {
            blockGateStartedResolve?.();
            await new Promise<void>((resolve) => {
              blockGateResolve = resolve;
            });
            if (stopped) return;
            await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify({ checks: [], changes: [] }), "utf8");
            return;
          }
          if (request.instruction.includes("initial scientific intake")) {
            await writeFile(
              path.join(stagingDir, "proposal.json"),
              JSON.stringify({
                checks: [
                  {
                    id: "chk-intake-note",
                    kind: "passage",
                    title: "Intake passage check",
                    role: "primary",
                    verdict: "supports",
                    summary: "Supports treatment direction.",
                    passage: {
                      sourceFile: "notes.txt",
                      page: 1,
                      quote: "Independent assay note confirms treatment direction.",
                    },
                  },
                ],
                changes: [
                  {
                    kind: "add-claim",
                    claimId: "claim-intake-1",
                    proposedText: "Intake finding: treatment raises signal.",
                    proposedEvidence: [{ checkId: "chk-intake-note", role: "primary" }],
                    reason: "Observed in intake.",
                  },
                ],
              }),
              "utf8",
            );
            return;
          }
          // All follow-up Full Auto runs emit zero mutations!
          await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify({ checks: [], changes: [] }), "utf8");
        })();
        return {
          done,
          stop: async () => {
            stopped = true;
            blockGateResolve?.();
            await done.catch(() => {});
          },
        };
      },
    };

    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder,
      agentPrograms: [r2Claude],
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    const notesTxtPath = path.join(root, "notes.txt");
    await writeFile(notesTxtPath, "Independent assay note confirms treatment direction.\n", "utf8");

    const created = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: {
        title: "R2-B2 HTTP Regression Study",
        question: "Initial question before Full Auto",
        sourcePaths: [notesTxtPath],
        startIntake: true,
      },
    });
    assert.equal(created.status, 201);
    const projectId = created.body.evaluated.project.id;
    const projectDir = path.join(boardsFolder, projectId);

    const waitForIdle = async (): Promise<V2ProjectStateResponse> => {
      for (let i = 0; i < 150; i += 1) {
        const st = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
        if (st.body.activeRuns.length === 0 && !st.body.autopilot.isRunning) {
          return st.body;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error("Timed out waiting for project to become idle");
    };

    // 1. Astra M1 + Fable M2: Intake publishes finding -> Undo available -> Full Auto changes nothing ->
    //    previous intake Undo stays valid and reverts the intake finding!
    let afterIntake: V2ProjectStateResponse | undefined;
    for (let i = 0; i < 150; i += 1) {
      const st = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
      if (
        st.body.activeRuns.length === 0 &&
        !st.body.autopilot.isRunning &&
        st.body.evaluated.claims.some((c) => c.claim.id === "claim-intake-1")
      ) {
        afterIntake = st.body;
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(afterIntake, "Intake must complete and publish claim-intake-1");
    assert.equal(afterIntake.undoAvailable, true, "Intake run must make Undo available");

    const noopFullAuto = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/autopilot/start`, {
      method: "POST",
      body: {
        mode: "full-auto",
        scope: "all",
        maxDurationMs: 15_000,
        maxRuns: 3,
        stopWhen: "budget",
      },
    });
    assert.equal(noopFullAuto.status, 202);
    const afterNoopFullAuto = await waitForIdle();
    assert.equal(
      afterNoopFullAuto.undoAvailable,
      true,
      "No-op Full Auto must discard its empty snapshot and preserve previous intake Undo",
    );

    const undoIntake = await apiJson<V2UndoFullAutoResponse>(`/api/v2/projects/${projectId}/undo-full-auto`, {
      method: "POST",
    });
    assert.equal(undoIntake.status, 200);
    assert.equal(
      undoIntake.body.state.evaluated.claims.some((c) => c.claim.id === "claim-intake-1"),
      false,
      "Preserved intake Undo must revert claim-intake-1 cleanly",
    );
    assert.equal(undoIntake.body.restoredChecksRemoved.includes("chk-intake-note"), true);

    // 2. Astra M7 + Fable Minor 1: While an outermost run is active, POST /undo-full-auto returns 409,
    //    AND POST /question/select (startRun: true) returns 409 WITHOUT mutating project.json!
    const blockingRun = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      body: { prompt: "BLOCK_CONCURRENCY_CHECK" },
    });
    assert.equal(blockingRun.status, 202);
    await blockGateStarted;

    const undoDuringRun = await apiJson<{ error: string }>(`/api/v2/projects/${projectId}/undo-full-auto`, {
      method: "POST",
    });
    assert.equal(undoDuringRun.status, 409);

    const questionBeforeSelect = (await readProject(projectDir)).question;
    const selectDuringRun = await apiJson<{ error: string }>(`/api/v2/projects/${projectId}/question/select`, {
      method: "POST",
      body: { question: "Overwritten question that must NOT persist on 409", startRun: true },
    });
    assert.equal(selectDuringRun.status, 409);
    assert.equal(
      (await readProject(projectDir)).question,
      questionBeforeSelect,
      "Failed 409 question/select must NOT overwrite project.json",
    );

    blockGateResolve?.();
    await waitForIdle();

    // 3. Astra M10 + Fable M1 part 3: Manual POST /changes/:id/accept enforces on-disk freshness
    //    and returns HTTP 409 (never 500) on stale referenced checks OR missing explained claim!
    const assayCsvPath = path.join(projectDir, "sources", "assay-fresh.csv");
    await writeFile(assayCsvPath, ASSAY_CSV, "utf8");
    const dataUnit = await extractCsvDataUnit(assayCsvPath, {
      unitColumn: "sample_id",
      unitKind: "global",
      cohortIds: ["assay-fresh"],
    });
    const now = new Date().toISOString();
    const freshCheck: Check = {
      id: "chk-fresh-1",
      kind: "data",
      title: "Freshness check",
      role: "primary",
      verdict: "supports",
      summary: "Treated > vehicle.",
      dataUnit,
      declaredInputs: ["assay-fresh.csv"],
      scriptPath: "checks/chk-fresh-1/script.py",
      paramsPath: "checks/chk-fresh-1/params.json",
      outDir: "checks/chk-fresh-1/out",
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };
    await writeCheckFiles(projectDir, freshCheck, {
      script: SCALABLE_SVG_SCRIPT,
      params: { input_file: "assay-fresh.csv", scale: 1.0, min_diff: 5.0 },
    });
    let projForAccept = await readProject(projectDir);
    projForAccept = {
      ...projForAccept,
      checks: { ...projForAccept.checks, "chk-fresh-1": freshCheck },
    };
    await writeProject(projectDir, projForAccept);
    await runSandboxedDataCheck(projectDir, "chk-fresh-1", { sandboxMode: "workspace-only" });

    projForAccept = await readProject(projectDir);
    projForAccept = proposeChange(
      projForAccept,
      {
        id: "chg-stale-ref",
        kind: "add-claim",
        claimId: "claim-from-stale",
        proposedText: "Effect is {{chk-fresh-1:mean_diff:.2f}} units.",
        proposedEvidence: [{ checkId: "chk-fresh-1", role: "primary" }],
        reason: "References chk-fresh-1 live metric.",
      },
      "agent",
      now,
    );
    projForAccept = proposeChange(
      projForAccept,
      {
        id: "chg-missing-parent",
        kind: "add-claim",
        claimId: "claim-orphan-hyp",
        proposedText: "Hypothesis explaining an unaccepted parent.",
        proposedExplainsClaimId: "claim-not-yet-accepted",
        reason: "Explained claim is not accepted yet.",
      },
      "agent",
      now,
    );
    await writeProject(projectDir, projForAccept);

    // Mutate assay-fresh.csv on disk so chk-fresh-1 becomes STALE on disk without changing check.verdict!
    await writeFile(assayCsvPath, `${ASSAY_CSV}S7,SiteC,treated,25.0\n`, "utf8");

    const acceptStale = await apiJson<{ error: string }>(
      `/api/v2/projects/${projectId}/changes/chg-stale-ref/accept`,
      { method: "POST" },
    );
    assert.equal(acceptStale.status, 409, `Expected 409 for stale check reference, got ${acceptStale.status}: ${JSON.stringify(acceptStale.body)}`);
    assert.match(acceptStale.body.error, /stale/i);

    const acceptOrphan = await apiJson<{ error: string }>(
      `/api/v2/projects/${projectId}/changes/chg-missing-parent/accept`,
      { method: "POST" },
    );
    assert.equal(acceptOrphan.status, 409, `Expected 409 for unaccepted explainsClaimId, got ${acceptOrphan.status}: ${JSON.stringify(acceptOrphan.body)}`);
    assert.match(acceptOrphan.body.error, /not been accepted/i);

    // 4. Astra M11: Transactional rollback on DELETE /sources when file unlink fails,
    //    and retiredKind === "source-removed" on successful delete!
    const fetchedDir = path.join(projectDir, "sources", "fetched");
    await mkdir(fetchedDir, { recursive: true });
    const fetchedRel = "fetched/rollback-test.txt";
    const fetchedAbs = path.join(projectDir, "sources", fetchedRel);
    const fetchedContent = "Fetched paper text for rollback test.\n";
    await writeFile(fetchedAbs, fetchedContent, "utf8");
    const fetchedHash = createHash("sha256").update(fetchedContent).digest("hex");

    const fetchedRec: FetchedSourceRecord = {
      relPath: fetchedRel,
      title: "Rollback Test Paper",
      requestedUrl: "https://example.org/rollback-paper.pdf",
      finalUrl: "https://cdn.example.org/rollback-paper.pdf",
      host: "cdn.example.org",
      retrievedAt: now,
      sha256: fetchedHash,
      sizeBytes: Buffer.byteLength(fetchedContent, "utf8"),
      kind: "paper",
      doi: "10.9999/rollback.test",
      reason: "Test rollback",
    };
    const fetchedCheck: Check = {
      id: "chk-rollback-src",
      kind: "passage",
      title: "Rollback passage check",
      role: "primary",
      verdict: "supports",
      summary: "Supports claim from fetched source.",
      origin: "fetched",
      dataUnit: {
        unitIds: [],
        inputHashes: [fetchedHash],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: {},
      },
      declaredInputs: [fetchedRel],
      passage: {
        sourceFile: fetchedRel,
        sourceHash: fetchedHash,
        page: 1,
        quote: "Fetched paper text for rollback test.",
      },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    const soleClaim: Claim = {
      id: "claim-rollback-sole",
      text: "Sole-source finding from fetched paper.",
      evidence: [{ checkId: "chk-rollback-src", role: "primary" }],
      reviewState: "unreviewed",
      authoredBy: { actor: "agent" },
      createdAt: now,
      updatedAt: now,
    };

    const projBeforeDel = await readProject(projectDir);
    await writeProject(projectDir, {
      ...projBeforeDel,
      fetchedSources: [fetchedRec],
      checks: { ...projBeforeDel.checks, [fetchedCheck.id]: fetchedCheck },
      claims: [...projBeforeDel.claims, soleClaim],
    });

    const projectJsonBeforeFail = await readFile(path.join(projectDir, "project.json"), "utf8");
    const claimsJsonBeforeFail = await readFile(path.join(projectDir, "claims.json"), "utf8");
    const checkJsonBeforeFail = await readFile(path.join(projectDir, "checks", "chk-rollback-src", "check.json"), "utf8");

    // Force unlink failure by making sources/fetched read-only (0o555) so lstat succeeds but unlink throws EACCES!
    if (process.getuid?.() !== 0) {
      await chmod(fetchedDir, 0o555);
      try {
        const failedDelete = await apiJson<{ error: string }>(`/api/v2/projects/${projectId}/sources`, {
          method: "DELETE",
          body: { sourceName: fetchedRel },
        });
        assert.ok(failedDelete.status >= 400, `Expected failure when unlink is blocked, got ${failedDelete.status}`);
      } finally {
        await chmod(fetchedDir, 0o755);
      }

      // Verify FULL transactional rollback: project.json, claims.json, check.json, and blocklist are completely intact!
      assert.equal(await readFile(path.join(projectDir, "project.json"), "utf8"), projectJsonBeforeFail);
      assert.equal(await readFile(path.join(projectDir, "claims.json"), "utf8"), claimsJsonBeforeFail);
      assert.equal(
        await readFile(path.join(projectDir, "checks", "chk-rollback-src", "check.json"), "utf8"),
        checkJsonBeforeFail,
      );
      const searchStateAfterRollback = await readSearchState(projectDir);
      assert.equal(
        isSourceBlocked(searchStateAfterRollback, {
          url: fetchedRec.requestedUrl,
          finalUrl: fetchedRec.finalUrl,
          doi: fetchedRec.doi,
        }),
        false,
        "Blocklist must be rolled back when source deletion fails",
      );
    }

    // Now delete succeeds cleanly and sets retiredKind === "source-removed"!
    const okDelete = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/sources`, {
      method: "DELETE",
      body: { sourceName: fetchedRel },
    });
    assert.equal(okDelete.status, 200);
    const retiredClaim = okDelete.body.evaluated.claims.find((c) => c.claim.id === "claim-rollback-sole");
    assert.ok(retiredClaim?.claim.retiredAt !== undefined);
    assert.equal(retiredClaim?.claim.retiredKind, "source-removed");
    assert.equal(retiredClaim?.claim.retiredReason, `Source removed: ${fetchedRel}`);
  });

  test("R3-B regressions: Astra M7 params rerun reserves outermost run against Undo, Astra M11 DELETE /sources rollback preserves concurrent allowWebSearch, and Astra M20 GET /api/v2/projects resolves placeholders", async () => {
    const created = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: {
        title: "R3-B API Study",
        question: "Does treated exceed vehicle?",
      },
    });
    assert.equal(created.status, 201);
    const actualProjectId = created.body.evaluated.project.id;
    const projectDir = path.join(boardsFolder, actualProjectId);

    const assayPath = path.join(projectDir, "sources", "assay.csv");
    await writeFile(assayPath, ASSAY_CSV, "utf8");
    const dataUnit = await extractCsvDataUnit(assayPath, {
      unitColumn: "sample_id",
      unitKind: "global",
      cohortIds: ["assay-r3b"],
    });

    const slowScript = [
      "import argparse, json, time",
      "from pathlib import Path",
      "",
      "def main():",
      "    parser = argparse.ArgumentParser()",
      "    parser.add_argument('--params', required=True)",
      "    parser.add_argument('--out', required=True)",
      "    args = parser.parse_args()",
      "    params = json.loads(Path(args.params).read_text(encoding='utf-8'))",
      "    out = Path(args.out)",
      "    out.mkdir(parents=True, exist_ok=True)",
      "    sleep_s = float(params.get('sleep_s', 0.0))",
      "    if sleep_s > 0:",
      "        time.sleep(sleep_s)",
      "    delta = float(params.get('delta', 7.5))",
      "    (out / 'metrics.json').write_text(json.dumps({'delta': delta, 'n_samples': 4}), encoding='utf-8')",
      "    (out / 'result.json').write_text(json.dumps({",
      "        'verdict': 'supports',",
      "        'summary': f'Observed delta {delta:.1f}',",
      "        'metrics': {'delta': delta, 'n_samples': 4},",
      "    }), encoding='utf-8')",
      "",
      "if __name__ == '__main__':",
      "    main()",
      "",
    ].join("\n");

    const now = new Date().toISOString();
    const slowCheck: Check = {
      id: "chk-slow",
      kind: "data",
      title: "Gated assay check",
      role: "primary",
      verdict: "inconclusive",
      summary: "Pending execution",
      dataUnit,
      declaredInputs: ["assay.csv"],
      scriptPath: "checks/chk-slow/script.py",
      paramsPath: "checks/chk-slow/params.json",
      outDir: "checks/chk-slow/out",
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };

    await writeCheckFiles(projectDir, slowCheck, {
      script: slowScript,
      params: { delta: 7.5 },
    });
    const initialProj = await readProject(projectDir);
    await writeProject(projectDir, {
      ...initialProj,
      title: "R3-B Study (n={{chk-slow:n_samples:,.0f}})",
      question: "Does delta={{chk-slow:delta:+.1f}} hold vs {{chk-missing:val}}?",
      checks: { ...initialProj.checks, [slowCheck.id]: slowCheck },
    });

    // Run once without gate to populate metrics for Astra M20 verification.
    const initialRun = await runSandboxedDataCheck(projectDir, slowCheck.id, { sandboxMode: "os" });
    assert.equal(initialRun.check.verdict, "supports");

    // 1. Astra M20: GET /api/v2/projects MUST resolve {{...}} in title & question with zero raw "{{".
    const listResp = await apiJson<V2ProjectSummary[]>("/api/v2/projects");
    assert.equal(listResp.status, 200);
    const summary = listResp.body.find((item) => item.id === actualProjectId);
    assert.ok(summary, "Expected project in GET /api/v2/projects list");
    assert.equal(summary.title, "R3-B Study (n=4)");
    assert.ok(summary.question.includes("+7.5"), `Expected resolved delta in Home question: ${summary.question}`);
    assert.ok(
      summary.question.includes("[value unavailable]"),
      `Expected missing ref fallback in Home question: ${summary.question}`,
    );
    assert.equal(summary.title.includes("{{"), false, "Home title must never contain raw {{");
    assert.equal(summary.question.includes("{{"), false, "Home question must never contain raw {{");

    // 2. Astra M7: PATCH /checks/:checkId/params reserves activeOutermostRunByProject BEFORE invalidating Undo
    //    and running Python, so concurrent Undo and concurrent params reruns return 409 Conflict!
    const snap = await createRunSnapshot(projectDir, "run-before-params");
    await finalizeRunSnapshot(projectDir, snap.snapshotId);

    const paramsPromise = apiJson<V2UpdateParamsResponse>(
      `/api/v2/projects/${actualProjectId}/checks/${slowCheck.id}/params`,
      {
        method: "PATCH",
        body: {
          paramsPatch: {
            delta: 9.2,
            sleep_s: 0.8,
          },
        },
      },
    );

    // Give the HTTP request time to reserve activeOutermostRunByProject and enter Python execution.
    await new Promise((resolve) => setTimeout(resolve, 150));

    const undoDuringParams = await apiJson<{ error: string }>(
      `/api/v2/projects/${actualProjectId}/undo-full-auto`,
      { method: "POST" },
    );
    assert.equal(
      undoDuringParams.status,
      409,
      "POST /undo-full-auto must return 409 Conflict while a parameter rerun holds activeOutermostRunByProject",
    );

    const overlappingParams = await apiJson<{ error: string }>(
      `/api/v2/projects/${actualProjectId}/checks/${slowCheck.id}/params`,
      {
        method: "PATCH",
        body: { paramsPatch: { delta: 11.0, sleep_s: 0 } },
      },
    );
    assert.equal(
      overlappingParams.status,
      409,
      "Overlapping PATCH /checks/:id/params must return 409 Conflict",
    );

    const paramsDone = await paramsPromise;
    assert.equal(paramsDone.status, 200);
    assert.equal(paramsDone.body.check.result?.metrics.delta, 9.2);

    // Undo was invalidated BEFORE running Python, so after completion no undoable snapshot remains.
    const undoAfterParams = await apiJson<{ error: string }>(
      `/api/v2/projects/${actualProjectId}/undo-full-auto`,
      { method: "POST" },
    );
    assert.equal(undoAfterParams.status, 404);

    // 3. Astra M11: Concurrent PATCH /search-settings (allowWebSearch: true) is preserved even when
    //    DELETE /sources rolls back on unlink failure, and removeBlockedSource only removes target keys!
    const fetchedDir = path.join(projectDir, "sources", "fetched");
    await mkdir(fetchedDir, { recursive: true });
    const fetchedRel = "fetched/concurrent-rollback.txt";
    const fetchedAbs = path.join(projectDir, "sources", fetchedRel);
    const fetchedContent = "Fetched paper for concurrent search-settings rollback test.\n";
    await writeFile(fetchedAbs, fetchedContent, "utf8");
    const fetchedHash = createHash("sha256").update(fetchedContent).digest("hex");

    const fetchedRec: FetchedSourceRecord = {
      relPath: fetchedRel,
      title: "Concurrent Rollback Paper",
      requestedUrl: "https://example.org/concurrent-rollback.pdf",
      finalUrl: "https://cdn.example.org/concurrent-rollback.pdf",
      host: "cdn.example.org",
      retrievedAt: now,
      sha256: fetchedHash,
      sizeBytes: Buffer.byteLength(fetchedContent, "utf8"),
      kind: "paper",
      doi: "10.9999/concurrent.rollback",
      reason: "Test concurrent rollback preservation",
    };

    const projWithFetched = await readProject(projectDir);
    await writeProject(projectDir, {
      ...projWithFetched,
      fetchedSources: [fetchedRec],
    });

    // Seed a pre-existing blocked source and explicit allowWebSearch=false before the concurrent race.
    await setAllowWebSearch(projectDir, false);
    await addBlockedSource(projectDir, {
      url: "https://preexisting.example.org/stay-blocked.pdf",
      doi: "10.9999/preexisting.stay",
    });

    // Direct unit check on removeBlockedSource + withSearchStateLock preserving allowWebSearch & other entries.
    await addBlockedSource(projectDir, { url: "https://temp.example.org/remove-me.pdf" });
    await setAllowWebSearch(projectDir, true);
    await withSearchStateLock(projectDir, async () => {
      // Lock callback executes cleanly without interfering with subsequent locked calls.
      const inside = await readSearchState(projectDir);
      assert.equal(inside.allowWebSearch, true);
    });
    const afterDirectRemove = await removeBlockedSource(projectDir, { url: "https://temp.example.org/remove-me.pdf" });
    assert.equal(afterDirectRemove.allowWebSearch, true);
    assert.equal(isSourceBlocked(afterDirectRemove, { url: "https://temp.example.org/remove-me.pdf" }), false);
    assert.equal(isSourceBlocked(afterDirectRemove, { url: "https://preexisting.example.org/stay-blocked.pdf" }), true);

    // Reset allowWebSearch to false, then race failing DELETE /sources with PATCH /search-settings (allowWebSearch: true)!
    await setAllowWebSearch(projectDir, false);
    if (process.getuid?.() !== 0) {
      await chmod(fetchedDir, 0o555);
      try {
        const [failedDelete, toggleRes] = await Promise.all([
          apiJson<{ error: string }>(`/api/v2/projects/${actualProjectId}/sources`, {
            method: "DELETE",
            body: { sourceName: fetchedRel },
          }),
          apiJson<V2ProjectStateResponse>(`/api/v2/projects/${actualProjectId}/search-settings`, {
            method: "PATCH",
            body: { allowWebSearch: true },
          }),
        ]);
        assert.ok(failedDelete.status >= 400, `Expected unlink failure, got ${failedDelete.status}`);
        assert.equal(toggleRes.status, 200);
      } finally {
        await chmod(fetchedDir, 0o755);
      }

      const stateAfterConcurrentRollback = await readSearchState(projectDir);
      assert.equal(
        stateAfterConcurrentRollback.allowWebSearch,
        true,
        "Concurrent PATCH /search-settings (allowWebSearch: true) must survive DELETE /sources rollback",
      );
      assert.equal(
        isSourceBlocked(stateAfterConcurrentRollback, {
          url: fetchedRec.requestedUrl,
          finalUrl: fetchedRec.finalUrl,
          doi: fetchedRec.doi,
        }),
        false,
        "Failed DELETE /sources must still roll back its own newly added blocklist entries",
      );
      assert.equal(
        isSourceBlocked(stateAfterConcurrentRollback, {
          url: "https://preexisting.example.org/stay-blocked.pdf",
          doi: "10.9999/preexisting.stay",
        }),
        true,
        "Pre-existing blocked sources must remain intact after DELETE /sources rollback",
      );
    }
  });

  test("Track C regressions: strips rowFingerprintCounts from API state, surfaces corrupt projects with loadError, computes findingCount excluding hypotheses, refuses >500 MiB imports, and tightens Linux bwrap", async () => {
    const created = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: {
        title: "Track C Home & Perf Study",
        question: "Does treatment improve assay response?",
        startIntake: false,
      },
    });
    assert.equal(created.status, 201);
    const projectId = created.body.evaluated.project.id;
    const projectDir = path.join(boardsFolder, projectId);

    const assayPath = path.join(projectDir, "sources", "assay.csv");
    await writeFile(assayPath, ASSAY_CSV, "utf8");
    const dataUnit = await extractCsvDataUnit(assayPath, {
      unitColumn: "sample_id",
      unitKind: "global",
      cohortIds: ["track-c"],
    });
    assert.ok(Object.keys(dataUnit.rowFingerprintCounts).length > 0, "Expected non-empty on-disk rowFingerprintCounts");

    const now = new Date().toISOString();
    const check: Check = {
      id: "chk-fp-strip",
      kind: "data",
      title: "Row fingerprint check",
      role: "primary",
      verdict: "inconclusive",
      summary: "Pending",
      dataUnit,
      declaredInputs: ["assay.csv"],
      scriptPath: "checks/chk-fp-strip/script.py",
      paramsPath: "checks/chk-fp-strip/params.json",
      outDir: "checks/chk-fp-strip/out",
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };
    await writeCheckFiles(projectDir, check, {
      script: SCALABLE_SVG_SCRIPT,
      params: { input_file: "assay.csv", scale: 1.0, min_diff: 5.0 },
    });

    const findingClaim: Claim = {
      id: "claim-finding-1",
      text: "Treated increases value by {{chk-fp-strip:mean_diff:.1f}}.",
      evidence: [{ checkId: "chk-fp-strip", role: "primary" }],
      authoredBy: { actor: "scientist" },
      createdAt: now,
      updatedAt: now,
    };
    const untestedHypothesis: Claim = {
      id: "claim-hyp-untested",
      text: "Untested mechanistic hypothesis.",
      evidence: [],
      authoredBy: { actor: "scientist" },
      createdAt: now,
      updatedAt: now,
    };
    const needsDataHypothesis: Claim = {
      id: "claim-hyp-needs-data",
      text: "Hypothesis requiring new cohort.",
      evidence: [],
      needsData: "Need independent replication plate.",
      authoredBy: { actor: "scientist" },
      createdAt: now,
      updatedAt: now,
    };
    const retiredClaim: Claim = {
      id: "claim-retired-1",
      text: "Dismissed idea.",
      evidence: [],
      retiredAt: now,
      retiredKind: "dismissed",
      retiredReason: "No longer relevant.",
      authoredBy: { actor: "scientist" },
      createdAt: now,
      updatedAt: now,
    };

    const projBeforeRun = await readProject(projectDir);
    await writeProject(projectDir, {
      ...projBeforeRun,
      checks: { [check.id]: check },
      claims: [findingClaim, untestedHypothesis, needsDataHypothesis, retiredClaim],
    });
    const ran = await runSandboxedDataCheck(projectDir, check.id, { sandboxMode: "os" });
    assert.equal(ran.check.verdict, "supports");
    assert.ok(Object.keys(ran.check.dataUnit.rowFingerprintCounts).length > 0);

    // 1. V2ProjectStateResponse, GET /checks/:id, and PATCH /checks/:id/params ALL strip rowFingerprintCounts to {}
    //    without mutating on-disk row-fingerprints.json.
    const stateResp = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
    assert.equal(stateResp.status, 200);
    assert.deepEqual(
      stateResp.body.evaluated.project.checks[check.id]?.dataUnit.rowFingerprintCounts,
      {},
      "API state response must strip dataUnit.rowFingerprintCounts to {}",
    );
    const checkDetailResp = await apiJson<V2CheckDetailResponse>(`/api/v2/projects/${projectId}/checks/${check.id}`);
    assert.equal(checkDetailResp.status, 200);
    assert.deepEqual(
      checkDetailResp.body.check.dataUnit.rowFingerprintCounts,
      {},
      "GET /checks/:id must strip dataUnit.rowFingerprintCounts to {}",
    );
    const paramsPatchResp = await apiJson<V2UpdateParamsResponse>(
      `/api/v2/projects/${projectId}/checks/${check.id}/params`,
      {
        method: "PATCH",
        body: { paramsPatch: { scale: 1.0 } },
      },
    );
    assert.equal(paramsPatchResp.status, 200);
    assert.deepEqual(
      paramsPatchResp.body.check.dataUnit.rowFingerprintCounts,
      {},
      "PATCH /checks/:id/params must strip dataUnit.rowFingerprintCounts to {}",
    );
    const onDiskAfterGet = await readProject(projectDir);
    assert.ok(
      Object.keys(onDiskAfterGet.checks[check.id]?.dataUnit.rowFingerprintCounts ?? {}).length > 0,
      "On-disk row-fingerprints.json must retain full rowFingerprintCounts",
    );

    // 2. GET /api/v2/projects surfaces corrupt/unreadable project with loadError and accurate findingCount.
    const corruptDir = path.join(boardsFolder, "corrupt-home-proj");
    await mkdir(corruptDir, { recursive: true });
    await writeFile(path.join(corruptDir, "project.json"), "{ invalid json", "utf8");
    await writeFile(path.join(corruptDir, "claims.json"), '{"claims":[]}\n', "utf8");

    const listResp = await apiJson<V2ProjectSummary[]>("/api/v2/projects");
    assert.equal(listResp.status, 200);
    const validSummary = listResp.body.find((p) => p.id === projectId);
    assert.ok(validSummary, "Expected valid project in Home list");
    assert.equal(validSummary.claimCount, 3, "claimCount counts all live non-retired claims");
    assert.equal(validSummary.findingCount, 1, "findingCount excludes untested and needs-data hypotheses");
    assert.equal(validSummary.loadError, undefined);

    const corruptSummary = listResp.body.find((p) => p.id === "corrupt-home-proj");
    assert.ok(corruptSummary, "Corrupt project folder must NOT be silently hidden from GET /api/v2/projects");
    assert.equal(corruptSummary.title, "corrupt-home-proj");
    assert.equal(corruptSummary.question, "");
    assert.equal(corruptSummary.claimCount, 0);
    assert.equal(corruptSummary.findingCount, 0);
    assert.equal(corruptSummary.sourceCount, 0);
    assert.equal(corruptSummary.hasActiveRun, false);
    assert.ok(typeof corruptSummary.loadError === "string" && corruptSummary.loadError.length > 0);

    // 3. Refuse single source files exceeding 500 MiB on both POST /projects and POST /sources.
    const oversizePath = path.join(root, "huge-file.csv");
    const handle = await open(oversizePath, "w");
    try {
      await handle.truncate(500 * 1024 * 1024 + 1024);
    } finally {
      await handle.close();
    }
    const createOversize = await apiJson<{ error: string }>("/api/v2/projects", {
      method: "POST",
      body: { title: "Too Big", sourcePaths: [oversizePath], startIntake: false },
    });
    assert.equal(createOversize.status, 400);
    assert.match(createOversize.body.error, /500 MiB/);

    const addOversize = await apiJson<{ error: string }>(`/api/v2/projects/${projectId}/sources`, {
      method: "POST",
      body: { sourcePaths: [oversizePath] },
    });
    assert.equal(addOversize.status, 400);
    assert.match(addOversize.body.error, /500 MiB/);

    // 4. Linux bwrap tightens root mounts (no --ro-bind / / and never mounts $HOME).
    const bwrapTestRoot = path.join(root, "bwrap-mounts");
    const sciHome = path.join(bwrapTestRoot, "scientist");
    const sciPythons = path.join(sciHome, ".local", "share", "deep-dive", "python");
    const sciUv = path.join(sciHome, ".local", "bin", "uv");
    const optVenvDir = path.join(bwrapTestRoot, "opt-venv");
    const optVenvPy = path.join(optVenvDir, "bin", "python3");
    await mkdir(sciPythons, { recursive: true });
    await mkdir(path.dirname(sciUv), { recursive: true });
    await mkdir(path.dirname(optVenvPy), { recursive: true });
    await writeFile(sciUv, "#!/bin/sh\nexit 0\n", "utf8");
    await writeFile(optVenvPy, "#!/bin/sh\nexit 0\n", "utf8");
    const linuxCmd = buildSandboxedCommand("/tmp/board-1", "/tmp/cache-1", optVenvPy, ["script.py"], {
      platform: "linux",
      bwrapPath: "/usr/bin/bwrap",
      homeDir: sciHome,
      pythonsFolder: sciPythons,
      uvPath: sciUv,
    });
    assert.equal(linuxCmd.isBubblewrap, true);
    const hasRootRoBind = linuxCmd.args.some(
      (arg, idx) => arg === "--ro-bind" && linuxCmd.args[idx + 1] === "/" && linuxCmd.args[idx + 2] === "/",
    );
    assert.equal(hasRootRoBind, false, "Linux bwrap must never pass --ro-bind / /");
    const bindsHome = linuxCmd.args.some(
      (arg, idx) => (arg === "--ro-bind" || arg === "--bind") && linuxCmd.args[idx + 1] === sciHome,
    );
    assert.equal(bindsHome, false, "Linux bwrap must never mount $HOME");
    assert.ok(
      linuxCmd.args.some(
        (arg, idx) => arg === "--ro-bind" && linuxCmd.args[idx + 1] === sciPythons,
      ),
      "Linux bwrap must allowlist pythonsFolder read-only",
    );
    assert.ok(
      linuxCmd.args.some((arg, idx) => arg === "--ro-bind" && linuxCmd.args[idx + 1] === optVenvDir),
      "Linux bwrap must allowlist Python venv prefix read-only",
    );
    assert.ok(
      linuxCmd.args.some((arg, idx) => arg === "--remount-ro" && linuxCmd.args[idx + 1] === "/"),
      "Linux bwrap must remount private root / read-only",
    );

    // 4b. Fable #5 + Astra #23: uvPath under ~/.cargo/bin/uv or ~/.local/bin/uv binds ONLY the uv executable
    //     file itself and NEVER mounts ~/.cargo, ~/.cargo/bin, ~/.local, or ~/.local/bin.
    const aliceHome = path.join(bwrapTestRoot, "alice");
    const alicePythons = path.join(aliceHome, ".local", "share", "deep-dive", "python");
    const aliceLocalPy = path.join(aliceHome, ".local", "bin", "python3");
    const aliceCargoUv = path.join(aliceHome, ".cargo", "bin", "uv");
    await mkdir(alicePythons, { recursive: true });
    await mkdir(path.dirname(aliceLocalPy), { recursive: true });
    await mkdir(path.dirname(aliceCargoUv), { recursive: true });
    await writeFile(aliceLocalPy, "#!/bin/sh\nexit 0\n", "utf8");
    await writeFile(aliceCargoUv, "#!/bin/sh\nexit 0\n", "utf8");
    const cargoUvCmd = buildSandboxedCommand("/tmp/board-2", "/tmp/cache-2", aliceLocalPy, ["script.py"], {
      platform: "linux",
      bwrapPath: "/usr/bin/bwrap",
      homeDir: aliceHome,
      pythonsFolder: alicePythons,
      uvPath: aliceCargoUv,
    });
    const roTargets: string[] = [];
    for (let i = 0; i < cargoUvCmd.args.length; i += 1) {
      if (cargoUvCmd.args[i] === "--ro-bind" && cargoUvCmd.args[i + 1] !== undefined) {
        roTargets.push(cargoUvCmd.args[i + 1]!);
      }
    }
    assert.ok(roTargets.includes(aliceCargoUv), "Expected exact uv executable file ro-bind");
    assert.ok(roTargets.includes(aliceLocalPy), "Expected exact python executable file ro-bind");
    for (const forbidden of [
      aliceHome,
      path.join(aliceHome, ".cargo"),
      path.join(aliceHome, ".cargo", "bin"),
      path.join(aliceHome, ".local"),
      path.join(aliceHome, ".local", "bin"),
    ]) {
      assert.equal(roTargets.includes(forbidden), false, `Linux bwrap must never ro-bind ${forbidden}`);
    }
  });

  test("Track C regressions: 0-file recommendation Add & analyze triggers initial intake (or direction grill when question is blank)", async (t) => {
    const startIntakeSpy = t.mock.method(V2AgentRunner.prototype, "startOrchestratedIntakeRun");
    const startDirectionSpy = t.mock.method(V2AgentRunner.prototype, "startDirectionRun");
    const startReadNewSpy = t.mock.method(V2AgentRunner.prototype, "startReadNewSourcesRun");

    t.mock.method(
      V2AgentRunner.prototype,
      "addRecommendedSourceToProject",
      async (_projId: string, projDir: string, recId: string) => {
        const fetchedDir = path.join(projDir, "sources", "fetched");
        await mkdir(fetchedDir, { recursive: true });
        const relPath = `fetched/${recId}.csv`;
        await writeFile(path.join(projDir, "sources", relPath), ASSAY_CSV, "utf8");
        const now = new Date().toISOString();
        const sha256 = createHash("sha256").update(ASSAY_CSV, "utf8").digest("hex");
        const record: FetchedSourceRecord = {
          relPath,
          title: `Fetched ${recId}`,
          requestedUrl: `https://example.org/${recId}.csv`,
          finalUrl: `https://example.org/${recId}.csv`,
          host: "example.org",
          retrievedAt: now,
          sha256,
          sizeBytes: Buffer.byteLength(ASSAY_CSV, "utf8"),
          kind: "table",
          reason: "Test fetched recommendation",
        };
        const current = await readProject(projDir);
        await writeProject(projDir, {
          ...current,
          fetchedSources: [...(current.fetchedSources ?? []), record],
          updatedAt: now,
        });
        return { ok: true as const, relPath, record };
      },
    );

    // 1. 0-file project WITH a research question: Add & analyze launches initial intake!
    const withQ = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: {
        title: "Zero File With Question",
        question: "Does treatment raise assay values?",
        startIntake: false,
        allowWebSearch: true,
      },
    });
    assert.equal(withQ.status, 201);
    const withQId = withQ.body.evaluated.project.id;

    const addWithQ = await apiJson<{ ok: boolean; relPath: string; state: V2ProjectStateResponse }>(
      `/api/v2/projects/${withQId}/recommendations/rec-q1/add`,
      { method: "POST", body: { analyze: true } },
    );
    assert.equal(addWithQ.status, 200);
    assert.equal(addWithQ.body.ok, true);
    assert.equal(addWithQ.body.relPath, "fetched/rec-q1.csv");
    assert.equal(startIntakeSpy.mock.callCount(), 1, "0-file project with question must launch orchestrated intake");
    assert.equal(startReadNewSpy.mock.callCount(), 0);

    // 2. 0-file project with BLANK question: Add & analyze launches direction run!
    const blankQ = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: {
        title: "Zero File Blank Question",
        question: "",
        startIntake: false,
        allowWebSearch: true,
      },
    });
    assert.equal(blankQ.status, 201);
    const blankQId = blankQ.body.evaluated.project.id;

    const addBlankQ = await apiJson<{ ok: boolean; relPath: string; state: V2ProjectStateResponse }>(
      `/api/v2/projects/${blankQId}/recommendations/rec-blank/add`,
      { method: "POST", body: { analyze: true } },
    );
    assert.equal(addBlankQ.status, 200);
    assert.equal(addBlankQ.body.ok, true);
    assert.equal(startDirectionSpy.mock.callCount(), 1, "0-file project with blank question must launch direction run");
  });

  test("Track C regressions: export rejects 409 during active run, sanitizes check.json & guidance, excludes dismissed-only checks/sources, and replays .1% / +.2f / ,d / ,.1f format specs", async () => {
    const created = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: {
        title: "Track C Export Study",
        question: "Do exported bundles sanitize paths, guidance, dismissed checks, and verify all format specs?",
        startIntake: false,
      },
    });
    assert.equal(created.status, 201);
    const projectId = created.body.evaluated.project.id;
    const projectDir = path.join(boardsFolder, projectId);

    const activeCsvPath = path.join(projectDir, "sources", "active_data.csv");
    const dismissedCsvPath = path.join(projectDir, "sources", "dismissed_only.csv");
    await writeFile(activeCsvPath, ASSAY_CSV, "utf8");
    await writeFile(dismissedCsvPath, "id,v\n1,99\n", "utf8");

    const formatScript = [
      "import argparse, json, sys, time",
      "from pathlib import Path",
      "",
      "def main():",
      "    parser = argparse.ArgumentParser()",
      "    parser.add_argument('--params', required=True)",
      "    parser.add_argument('--out', required=True)",
      "    args = parser.parse_args()",
      "    params = json.loads(Path(args.params).read_text(encoding='utf-8'))",
      "    sleep_s = float(params.get('sleep_s', 0.0))",
      "    if sleep_s > 0:",
      "        time.sleep(sleep_s)",
      "    print('Read /Users/alice/Projects/secret/script.py with HOME_DIR=/Users/alice')",
      "    sys.stderr.write('Notice: /home/bob/private.csv /usr/bin/sandbox-exec -f /tmp/p.sb\\n')",
      "    out = Path(args.out)",
      "    out.mkdir(parents=True, exist_ok=True)",
      "    payload = {",
      "        'verdict': 'supports',",
      "        'summary': 'Formatted metrics computed cleanly.',",
      "        'metrics': {",
      "            'rate': 0.195,",
      "            'delta': 1.25,",
      "            'n_obs': 12345,",
      "            'big_val': 1234.56,",
      "        },",
      "    }",
      "    (out / 'result.json').write_text(json.dumps(payload, indent=2) + '\\n', encoding='utf-8')",
      "",
      "if __name__ == '__main__':",
      "    main()",
      "",
    ].join("\n");

    const dismissedScript = [
      "import argparse, json",
      "from pathlib import Path",
      "parser = argparse.ArgumentParser()",
      "parser.add_argument('--params', required=True)",
      "parser.add_argument('--out', required=True)",
      "args = parser.parse_args()",
      "out = Path(args.out)",
      "out.mkdir(parents=True, exist_ok=True)",
      "(out / 'result.json').write_text(json.dumps({'verdict': 'supports', 'summary': 'Dismissed check', 'metrics': {'x': 1}}), encoding='utf-8')",
      "",
    ].join("\n");

    const now = new Date().toISOString();
    const activeUnit = await extractCsvDataUnit(activeCsvPath, {
      unitColumn: "sample_id",
      unitKind: "global",
      cohortIds: ["active-c"],
    });
    const dismissedUnit = await extractCsvDataUnit(dismissedCsvPath, {
      unitColumn: "id",
      unitKind: "global",
      cohortIds: ["dismissed-c"],
    });

    const fmtCheck: Check = {
      id: "chk-fmt",
      kind: "data",
      title: "Format parity check",
      role: "primary",
      verdict: "inconclusive",
      summary: "Pending",
      dataUnit: activeUnit,
      declaredInputs: ["active_data.csv"],
      scriptPath: "checks/chk-fmt/script.py",
      paramsPath: "checks/chk-fmt/params.json",
      outDir: "checks/chk-fmt/out",
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };
    const dismissedCheck: Check = {
      id: "chk-dismissed-only",
      kind: "data",
      title: "Dismissed-only check",
      role: "primary",
      verdict: "inconclusive",
      summary: "Pending",
      dataUnit: dismissedUnit,
      declaredInputs: ["dismissed_only.csv"],
      scriptPath: "checks/chk-dismissed-only/script.py",
      paramsPath: "checks/chk-dismissed-only/params.json",
      outDir: "checks/chk-dismissed-only/out",
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };

    await writeCheckFiles(projectDir, fmtCheck, { script: formatScript, params: { sleep_s: 0 } });
    await writeCheckFiles(projectDir, dismissedCheck, { script: dismissedScript, params: {} });

    const activeClaim: Claim = {
      id: "claim-fmt",
      text: "Rate={{chk-fmt:rate:.1%}}, Delta={{chk-fmt:delta:+.2f}}, N={{chk-fmt:n_obs:,d}}, Big={{chk-fmt:big_val:,.1f}}.",
      evidence: [{ checkId: "chk-fmt", role: "primary" }],
      authoredBy: { actor: "scientist" },
      createdAt: now,
      updatedAt: now,
    };
    const dismissedClaim: Claim = {
      id: "claim-dismissed-only",
      text: "Dismissed claim referencing {{chk-dismissed-only:x:,d}}.",
      evidence: [{ checkId: "chk-dismissed-only", role: "primary" }],
      retiredAt: now,
      retiredKind: "dismissed",
      retiredReason: "Dismissed by scientist.",
      authoredBy: { actor: "scientist" },
      createdAt: now,
      updatedAt: now,
    };
    const privateGuidance: ProjectGuidanceItem = {
      id: "guid-private-1",
      text: "Private PI focus note — do not export",
      createdAt: now,
    };

    const dismissedFetchedPdfRel = "fetched/dismissed-paper.pdf";
    await mkdir(path.join(projectDir, "sources", "fetched"), { recursive: true });
    await writeFile(path.join(projectDir, "sources", dismissedFetchedPdfRel), "%PDF-1.4 dismissed\n", "utf8");
    const dismissedFetchedHash = createHash("sha256").update("%PDF-1.4 dismissed\n", "utf8").digest("hex");
    const dismissedFetchedRecord: FetchedSourceRecord = {
      relPath: dismissedFetchedPdfRel,
      title: "Dismissed-Only Fetched Paper",
      requestedUrl: "https://example.org/dismissed-paper.pdf",
      finalUrl: "https://example.org/dismissed-paper.pdf",
      host: "example.org",
      retrievedAt: now,
      sha256: dismissedFetchedHash,
      sizeBytes: 19,
      kind: "paper",
      reason: "Referenced only by dismissed claim",
    };

    const projInit = await readProject(projectDir);
    await writeProject(projectDir, {
      ...projInit,
      checks: { [fmtCheck.id]: fmtCheck, [dismissedCheck.id]: dismissedCheck },
      claims: [activeClaim, dismissedClaim],
      guidance: [privateGuidance],
      fetchedSources: [dismissedFetchedRecord],
    });

    const ranFmt = await runSandboxedDataCheck(projectDir, fmtCheck.id, { sandboxMode: "os" });
    assert.equal(ranFmt.check.verdict, "supports");
    const ranDismissed = await runSandboxedDataCheck(projectDir, dismissedCheck.id, { sandboxMode: "os" });
    assert.equal(ranDismissed.check.verdict, "supports");

    // 1. Export MUST return 409 Conflict while a run is active on the project.
    const slowParamsPromise = apiJson<V2UpdateParamsResponse>(
      `/api/v2/projects/${projectId}/checks/${fmtCheck.id}/params`,
      {
        method: "PATCH",
        body: { paramsPatch: { sleep_s: 0.7 } },
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    const exportWhileBusyDir = path.join(root, "export-busy");
    const exportWhileBusy = await apiJson<{ error: string }>(`/api/v2/projects/${projectId}/export`, {
      method: "POST",
      body: { destinationFolder: exportWhileBusyDir },
    });
    assert.equal(exportWhileBusy.status, 409, "POST /export must return 409 while a run is active");
    const slowDone = await slowParamsPromise;
    assert.equal(slowDone.status, 200);

    // Reset sleep_s back to 0 so replay is fast.
    const resetParams = await apiJson<V2UpdateParamsResponse>(
      `/api/v2/projects/${projectId}/checks/${fmtCheck.id}/params`,
      {
        method: "PATCH",
        body: { paramsPatch: { sleep_s: 0 } },
      },
    );
    assert.equal(resetParams.status, 200);

    // 2. Clean export succeeds, stages atomically, omits guidance, excludes dismissed-only check/source,
    //    sanitizes check.json lastRun, and replays .1% / +.2f / ,d / ,.1f cleanly.
    const exportDest = path.join(root, "export-clean");
    const exported = await apiJson<V2ExportResponse>(`/api/v2/projects/${projectId}/export`, {
      method: "POST",
      body: { destinationFolder: exportDest },
    });
    assert.equal(exported.status, 201);
    assert.deepEqual(exported.body.exportedChecks, ["chk-fmt"]);
    assert.deepEqual(exported.body.exportedSources, ["active_data.csv"]);
    assert.ok(exported.body.skippedChecks?.some((s) => s.checkId === "chk-dismissed-only"));

    // Dismissed-only source file, check, claim, and fetchedSource are completely omitted from the bundle!
    await assert.rejects(() => stat(path.join(exported.body.exportFolder, "sources", "dismissed_only.csv")));
    await assert.rejects(() => stat(path.join(exported.body.exportFolder, "checks", "chk-dismissed-only")));
    assert.equal(exported.body.referenceSources, undefined, "Dismissed-only fetchedSources must not appear in referenceSources");

    // Exported project.json, claims.json, DRAFT.md, DRAFT.html, and expected/manifest.json are generated
    // from one consistent filtered snapshot: no private guidance, no dismissed claims/checks/fetchedSources.
    const exportedProjectText = await readFile(path.join(exported.body.exportFolder, "project.json"), "utf8");
    const exportedProjectJson = JSON.parse(exportedProjectText) as Record<string, unknown>;
    assert.equal("guidance" in exportedProjectJson, false, "Exported project.json must omit private guidance");
    assert.equal("fetchedSources" in exportedProjectJson, false, "Exported project.json must omit dismissed-only fetchedSources");
    assert.equal(exportedProjectText.includes("Private PI focus note"), false);
    assert.equal(exportedProjectText.includes("dismissed-paper.pdf"), false);

    const exportedClaimsText = await readFile(path.join(exported.body.exportFolder, "claims.json"), "utf8");
    const exportedClaimsJson = JSON.parse(exportedClaimsText) as { claims: Array<{ id: string }> };
    assert.deepEqual(exportedClaimsJson.claims.map((c) => c.id), ["claim-fmt"]);
    assert.equal(exportedClaimsText.includes("claim-dismissed-only"), false);
    assert.equal(exportedClaimsText.includes("chk-dismissed-only"), false);

    const exportedDraftMd = await readFile(path.join(exported.body.exportFolder, "DRAFT.md"), "utf8");
    assert.equal(exportedDraftMd.includes("Private PI focus note"), false);
    assert.equal(exportedDraftMd.includes("claim-dismissed-only"), false);
    assert.equal(exportedDraftMd.includes("chk-dismissed-only"), false);

    const exportedDraftHtml = await readFile(path.join(exported.body.exportFolder, "DRAFT.html"), "utf8");
    assert.equal(exportedDraftHtml.includes("Private PI focus note"), false);
    assert.equal(exportedDraftHtml.includes("claim-dismissed-only"), false);
    assert.equal(exportedDraftHtml.includes("chk-dismissed-only"), false);

    const exportedManifestText = await readFile(
      path.join(exported.body.exportFolder, "expected", "manifest.json"),
      "utf8",
    );
    assert.equal(exportedManifestText.includes("claim-dismissed-only"), false);
    assert.equal(exportedManifestText.includes("chk-dismissed-only"), false);
    assert.equal(exportedManifestText.includes("dismissed-paper.pdf"), false);

    // Exported check.json strips HOME_DIR / sandbox profile / local usernames from lastRun, stdoutTail, and stderrTail.
    const exportedCheckText = await readFile(
      path.join(exported.body.exportFolder, "checks", "chk-fmt", "check.json"),
      "utf8",
    );
    assert.equal(exportedCheckText.includes("HOME_DIR="), false, "Exported check.json must strip HOME_DIR=");
    assert.equal(exportedCheckText.includes("sandbox-exec"), false, "Exported check.json must strip sandbox-exec");
    assert.equal(exportedCheckText.includes("/Users/alice"), false, "Exported check.json must strip /Users/alice");
    assert.equal(exportedCheckText.includes("alice"), false, "Exported check.json must strip macOS username from logs");
    assert.equal(exportedCheckText.includes("/home/bob"), false, "Exported check.json must strip /home/bob");
    assert.equal(exportedCheckText.includes("bob"), false, "Exported check.json must strip Linux username from logs");
    const exportedCheckJson = JSON.parse(exportedCheckText) as {
      lastRun: { command: string; args: string[]; stdoutTail?: string; stderrTail?: string };
    };
    assert.equal(exportedCheckJson.lastRun.command, "python3");
    assert.deepEqual(exportedCheckJson.lastRun.args, ["script.py", "--params", "params.json", "--out", "out"]);
    assert.ok(exportedCheckJson.lastRun.stdoutTail?.includes("~/Projects/secret/script.py"));

    // Standalone Python replay passes cleanly with .1%, +.2f, ,d, ,.1f format specs!
    const { stdout: replayStdout } = await execFileAsync("python3", [exported.body.runAllPath], {
      cwd: exported.body.exportFolder,
      encoding: "utf8",
    });
    const replayReport = JSON.parse(replayStdout) as {
      ok: boolean;
      resolvedLiveValues: Array<{ raw: string; formatted: string }>;
      errors: string[];
    };
    assert.equal(replayReport.ok, true, `Expected clean replay, got errors: ${JSON.stringify(replayReport.errors)}`);
    assert.deepEqual(
      replayReport.resolvedLiveValues.map((v) => ({ raw: v.raw, formatted: v.formatted })),
      [
        { raw: "{{chk-fmt:rate:.1%}}", formatted: "19.5%" },
        { raw: "{{chk-fmt:delta:+.2f}}", formatted: "+1.25" },
        { raw: "{{chk-fmt:n_obs:,d}}", formatted: "12,345" },
        { raw: "{{chk-fmt:big_val:,.1f}}", formatted: "1,234.6" },
      ],
    );

    // 3. Tampering manifest check verdict must fail run_all.py loudly.
    const manifestPath = path.join(exported.body.exportFolder, "expected", "manifest.json");
    const origManifest = await readFile(manifestPath, "utf8");
    const tamperedManifest = JSON.parse(origManifest) as { checks: Array<{ id: string; verdict: string }> };
    tamperedManifest.checks[0]!.verdict = "contradicts";
    await writeFile(manifestPath, `${JSON.stringify(tamperedManifest, null, 2)}\n`, "utf8");
    await assert.rejects(
      () => execFileAsync("python3", [exported.body.runAllPath], { cwd: exported.body.exportFolder, encoding: "utf8" }),
      (err: unknown) => {
        const stdout = String((err as { stdout?: unknown }).stdout ?? "");
        assert.match(stdout, /verdict mismatch/i);
        return true;
      },
    );
  });

  test("Track R2-C regressions: manual Stress-test uses saved project choice, quick-confound strips rowFingerprintCounts, and pre-synthesis robustness skips duplicate post-run allowance", async (t) => {
    const assayPath = path.join(root, "r2c-assay.csv");
    await writeFile(assayPath, ASSAY_CSV, "utf8");

    // Create project with saved provider choice Codex (non-default second provider).
    const created = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: {
        title: "R2-C Provider & Robustness Study",
        question: "Does treatment raise assay values?",
        sourcePaths: [assayPath],
        choice: { agentProgram: "Codex", model: "gpt-5.4" },
        startIntake: false,
      },
    });
    assert.equal(created.status, 201);
    const projectId = created.body.evaluated.project.id;
    const projectDir = path.join(boardsFolder, projectId);

    const now = new Date().toISOString();
    const dataUnit = await extractCsvDataUnit(path.join(projectDir, "sources", "r2c-assay.csv"), {
      unitColumn: "sample_id",
      unitKind: "global",
      cohortIds: ["r2c"],
    });
    const primaryCheck: Check = {
      id: "chk-r2c-primary",
      kind: "data",
      title: "Primary assay check",
      role: "primary",
      verdict: "inconclusive",
      summary: "Pending",
      dataUnit,
      declaredInputs: ["r2c-assay.csv"],
      scriptPath: "checks/chk-r2c-primary/script.py",
      paramsPath: "checks/chk-r2c-primary/params.json",
      outDir: "checks/chk-r2c-primary/out",
      design: {
        input_csv: "r2c-assay.csv",
        value_column: "value",
        comparison: {
          kind: "two-group",
          condition_column: "condition",
          group_a: "treated",
          group_b: "vehicle",
        },
        group_columns: ["site"],
      },
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };
    await writeCheckFiles(projectDir, primaryCheck, {
      script: SCALABLE_SVG_SCRIPT,
      params: { input_file: "r2c-assay.csv", scale: 1.0, min_diff: 5.0 },
    });
    const claim: Claim = {
      id: "claim-r2c-1",
      text: "Treated increases assay value by {{chk-r2c-primary:mean_diff:.1f}}.",
      evidence: [{ checkId: "chk-r2c-primary", role: "primary" }],
      authoredBy: { actor: "scientist" },
      createdAt: now,
      updatedAt: now,
    };
    const initProj = await readProject(projectDir);
    await writeProject(projectDir, {
      ...initProj,
      checks: { [primaryCheck.id]: primaryCheck },
      claims: [claim],
    });
    const ran = await runSandboxedDataCheck(projectDir, primaryCheck.id, { sandboxMode: "os" });
    assert.equal(ran.check.verdict, "supports");

    // 1. Astra #5: POST /quick-confound strips rowFingerprintCounts in its check response.
    const confoundRes = await apiJson<{ state: V2ProjectStateResponse; check: Check }>(
      `/api/v2/projects/${projectId}/claims/${claim.id}/quick-confound`,
      {
        method: "POST",
        body: { column: "site" },
      },
    );
    assert.equal(confoundRes.status, 200);
    assert.deepEqual(
      confoundRes.body.check.dataUnit.rowFingerprintCounts,
      {},
      "POST /quick-confound must strip dataUnit.rowFingerprintCounts to {}",
    );

    // 2. Astra #1: Manual POST /claims/:claimId/break-it with omitted body.choice resolves saved project choice (Codex).
    let capturedBreakItChoice: unknown;
    const origStartBreakIt = V2AgentRunner.prototype.startBreakItRun;
    t.mock.method(
      V2AgentRunner.prototype,
      "startBreakItRun",
      async function (
        this: V2AgentRunner,
        pId: string,
        pDir: string,
        cId: string,
        choice: unknown,
        opts: unknown,
      ) {
        capturedBreakItChoice = choice;
        return origStartBreakIt.call(this, pId, pDir, cId, choice as never, opts as never);
      },
    );
    const breakItRes = await apiJson<V2ProjectStateResponse>(
      `/api/v2/projects/${projectId}/claims/${claim.id}/break-it`,
      {
        method: "POST",
        body: { mode: "agent" },
      },
    );
    assert.equal(breakItRes.status, 202);
    assert.deepEqual(
      capturedBreakItChoice,
      { agentProgram: "Codex", model: "gpt-5.4" },
      "Manual Stress-test must pass the project's saved agentProgramChoice when body.choice is omitted",
    );
    // Wait for break-it run to settle before next assertion.
    for (let i = 0; i < 60; i += 1) {
      const poll = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
      if (poll.body.activeRuns.length === 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    // 3. Astra #19 + Fable #4: When outcome.ranPreSynthesisRobustness === true, post-run hook skips
    //    runAutoDeterministicRobustnessForClaims so no second robustness budget runs after synthesis.
    const detBreakItSpy = t.mock.method(V2AgentRunner.prototype, "runDeterministicBreakIt");
    t.mock.method(
      V2AgentRunner.prototype,
      "startOrchestratedAskRun",
      async () => {
        const before = (await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`)).body.evaluated;
        return {
          runId: "ask-presynth-1",
          report: {
            id: "ask-presynth-1",
            kind: "ask" as const,
            label: "Ask",
            agentProgram: "Codex",
            model: "gpt-5.4",
            startedAt: new Date().toISOString(),
          },
          done: Promise.resolve({
            runId: "ask-presynth-1",
            kind: "ask" as const,
            agentProgram: "Codex",
            model: "gpt-5.4",
            stopped: false,
            ranPreSynthesisRobustness: true,
            ingestion: {
              before,
              after: before,
              diff: {
                newlySupported: [],
                newlyFragile: [],
                newlyContradicted: [],
                newlyStale: [],
                newPendingChanges: [],
                needsData: [],
              },
              addedCheckIds: [primaryCheck.id],
              addedChangeIds: [],
              executedCheckCount: 1,
              keptFetchedFiles: [],
            },
          }),
          stop: async () => {},
        };
      },
    );
    const askRes = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      body: { prompt: "Summarize results" },
    });
    assert.equal(askRes.status, 202);
    for (let i = 0; i < 60; i += 1) {
      const poll = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
      if (poll.body.activeRuns.length === 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(
      detBreakItSpy.mock.callCount(),
      0,
      "Post-run hook must skip runAutoDeterministicRobustnessForClaims when outcome.ranPreSynthesisRobustness === true",
    );
  });

  test("Track R3-C regressions: Fable M2 staleQuestionAnswerIds, Astra #2 composer Web OFF guard, Astra #10a/b/c dismiss & export hardening, and Astra #11 Linux uv command mounts", async (t) => {
    const csvPath = path.join(root, "r3c-assay.csv");
    await writeFile(csvPath, ASSAY_CSV, "utf8");

    const created = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: {
        title: "R3-C Regressions",
        question: "Does treatment raise assay values?",
        sourcePaths: [csvPath],
        startIntake: false,
      },
    });
    assert.equal(created.status, 201);
    const projectId = created.body.evaluated.project.id;
    const projectDir = path.join(boardsFolder, projectId);

    const now = new Date().toISOString();
    const dataUnit = await extractCsvDataUnit(path.join(projectDir, "sources", "r3c-assay.csv"), {
      unitColumn: "sample_id",
      unitKind: "global",
      cohortIds: ["r3c"],
    });
    const q1Check: Check = {
      id: "chk-r3c-q1",
      kind: "data",
      title: "Q1 primary check",
      role: "primary",
      verdict: "inconclusive",
      summary: "Pending",
      dataUnit,
      declaredInputs: ["r3c-assay.csv"],
      scriptPath: "checks/chk-r3c-q1/script.py",
      paramsPath: "checks/chk-r3c-q1/params.json",
      outDir: "checks/chk-r3c-q1/out",
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };
    const q2Check: Check = {
      id: "chk-r3c-q2",
      kind: "data",
      title: "Q2 check",
      role: "primary",
      verdict: "inconclusive",
      summary: "Pending",
      dataUnit,
      declaredInputs: ["r3c-assay.csv"],
      scriptPath: "checks/chk-r3c-q2/script.py",
      paramsPath: "checks/chk-r3c-q2/params.json",
      outDir: "checks/chk-r3c-q2/out",
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };
    await writeCheckFiles(projectDir, q1Check, {
      script: SCALABLE_SVG_SCRIPT,
      params: { input_file: "r3c-assay.csv", scale: 1.0, min_diff: 5.0 },
    });
    await writeCheckFiles(projectDir, q2Check, {
      script: SCALABLE_SVG_SCRIPT,
      params: { input_file: "r3c-assay.csv", scale: 1.0, min_diff: 5.0 },
    });

    const q1Claim: Claim = {
      id: "claim-r3c-q1",
      text: "Q1 finding: treatment raises value by {{chk-r3c-q1:mean_diff:.1f}}.",
      questionIds: ["q-1"],
      evidence: [{ checkId: "chk-r3c-q1", role: "primary" }],
      authoredBy: { actor: "scientist" },
      createdAt: now,
      updatedAt: now,
    };
    const q2Claim: Claim = {
      id: "claim-r3c-q2",
      text: "Q2 finding: secondary effect is {{chk-r3c-q2:mean_diff:.1f}}.",
      questionIds: ["q-2"],
      evidence: [{ checkId: "chk-r3c-q2", role: "primary" }],
      authoredBy: { actor: "scientist" },
      createdAt: now,
      updatedAt: now,
    };

    const baseProject = await readProject(projectDir);
    await writeProject(projectDir, {
      ...baseProject,
      checks: { [q1Check.id]: q1Check, [q2Check.id]: q2Check },
      claims: [q1Claim, q2Claim],
    });
    await runSandboxedDataCheck(projectDir, q1Check.id, { sandboxMode: "os" });
    await runSandboxedDataCheck(projectDir, q2Check.id, { sandboxMode: "os" });

    // 1. Fable M2: staleQuestionAnswerIds uses isQuestionAnswerBasisStale so legacy unprefixed
    //    answerBasis values are NOT falsely flagged stale, while mismatched v2: and refined: ARE flagged.
    const afterChecksProj = await readProject(projectDir);
    const afterChecksHashes = await readOnDiskCheckHashes(projectDir, afterChecksProj);
    const afterChecksEval = evaluateProject(afterChecksProj, afterChecksHashes);
    const currentQ4Basis = computeQuestionAnswerBasis(afterChecksEval, "q-4");

    await writeProject(projectDir, {
      ...afterChecksProj,
      answerSummary: "Q1 live answer stays valid.",
      directionBrief: {
        status: "applied",
        createdAt: now,
        resolvedAt: now,
        resolvedBy: "scientist",
        questions: [
          {
            id: "dir-q1",
            prompt: "Any private notes?",
            effect: "focus",
            groundedIn: ["r3c-assay.csv"],
            options: [{ id: "opt-1", label: "Standard", recommended: true }],
          },
        ],
        answers: {
          "dir-q1": {
            otherText: "PRIVATE FOCUS BRIEF RESPONSE — NEVER EXPORT",
          },
        },
      },
      questions: [
        {
          id: "q-1",
          text: "Does treatment raise assay values?",
          answerSummary: "Q1 live answer stays valid.",
          answerBasis: "legacyunprefixed1234",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "q-2",
          text: "What about secondary outcomes?",
          answerSummary: "Q2 dismissed conclusion that must vanish.",
          answerBasis: "v2:0000000000000000",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "q-3",
          text: "Refined question?",
          answerSummary: "Old answer before refinement.",
          answerBasis: `refined:${now}`,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "q-4",
          text: "Fresh question?",
          answerSummary: "Fresh answer matching current basis.",
          answerBasis: currentQ4Basis,
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    const stateBeforeDismiss = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
    assert.equal(stateBeforeDismiss.status, 200);
    const staleIds = stateBeforeDismiss.body.staleQuestionAnswerIds ?? [];
    assert.equal(
      staleIds.includes("q-1"),
      false,
      "Legacy unprefixed answerBasis on Q1 must NOT be flagged stale in staleQuestionAnswerIds",
    );
    assert.equal(
      staleIds.includes("q-2"),
      true,
      "Mismatched v2: answerBasis on Q2 must be flagged stale",
    );
    assert.equal(
      staleIds.includes("q-3"),
      true,
      "refined: answerBasis on Q3 must be flagged stale",
    );
    assert.equal(
      staleIds.includes("q-4"),
      false,
      "Matching v2: answerBasis on Q4 must NOT be flagged stale",
    );

    // 2. Dismissing Q2's only finding preserves Q2's answerSummary visibly marked out of date
    //    (answerStaleReason: "dismissed") without recomputing answerBasis, while leaving Q1 untouched.
    const dismissedQ2 = await apiJson<V2ProjectStateResponse>(
      `/api/v2/projects/${projectId}/claims/${q2Claim.id}/dismiss`,
      {
        method: "POST",
        body: { reason: "Q2 artifact" },
      },
    );
    assert.equal(dismissedQ2.status, 200);
    const q2AfterDismiss = (dismissedQ2.body.questions ?? []).find((q) => q.id === "q-2");
    assert.equal(
      q2AfterDismiss?.answerSummary,
      "Q2 dismissed conclusion that must vanish.",
      "Dismissing Q2's finding must preserve Q2 answerSummary",
    );
    assert.equal(q2AfterDismiss?.answerStaleReason, "dismissed");
    assert.ok(
      dismissedQ2.body.staleQuestionAnswerIds?.includes("q-2"),
      "Dismissed question must appear in staleQuestionAnswerIds",
    );
    const q1AfterDismiss = (dismissedQ2.body.questions ?? []).find((q) => q.id === "q-1");
    assert.equal(q1AfterDismiss?.answerSummary, "Q1 live answer stays valid.");
    assert.equal(q1AfterDismiss?.answerStaleReason, undefined);
    assert.equal(dismissedQ2.body.answerSummary, "Q1 live answer stays valid.");

    // 3. Astra #10a & #10b (part 2): Even if a dismissed question still carries an answerSummary on disk,
    //    Export omits directionBrief completely AND drops answers for questions with dismissed findings / 0 claims
    //    across exported project.json, DRAFT.md, and DRAFT.html.
    const persistedBeforeExport = await readProject(projectDir);
    await writeProject(projectDir, {
      ...persistedBeforeExport,
      questions: (persistedBeforeExport.questions ?? []).map((q) =>
        q.id === "q-2"
          ? {
              ...q,
              answerSummary: "LEAKED Q2 DISMISSED ANSWER",
              answerBasis: "v2:1111111111111111",
            }
          : q,
      ),
    });

    const cleanExportDest = path.join(root, "r3c-export-clean");
    const exportRes = await apiJson<V2ExportResponse>(`/api/v2/projects/${projectId}/export`, {
      method: "POST",
      body: { destinationFolder: cleanExportDest },
    });
    assert.equal(exportRes.status, 201);
    const exportedProjJson = JSON.parse(
      await readFile(path.join(exportRes.body.exportFolder, "project.json"), "utf8"),
    ) as {
      directionBrief?: unknown;
      answerSummary?: string;
      questions?: Array<{ id: string; answerSummary?: string; answerBasis?: string }>;
    };
    assert.equal(exportedProjJson.directionBrief, undefined, "Exported project.json must omit directionBrief");
    assert.equal(exportedProjJson.answerSummary, "Q1 live answer stays valid.");
    const exportedQ2 = exportedProjJson.questions?.find((q) => q.id === "q-2");
    assert.equal(exportedQ2?.answerSummary, undefined, "Export must drop answerSummary for question with dismissed claims");
    assert.equal(exportedQ2?.answerBasis, undefined, "Export must drop answerBasis for question with dismissed claims");
    const exportedQ4 = exportedProjJson.questions?.find((q) => q.id === "q-4");
    assert.equal(exportedQ4?.answerSummary, undefined, "Export must drop answerSummary for question with 0 live claims");

    const exportedMd = await readFile(path.join(exportRes.body.exportFolder, "DRAFT.md"), "utf8");
    const exportedHtml = await readFile(path.join(exportRes.body.exportFolder, "DRAFT.html"), "utf8");
    assert.equal(exportedMd.includes("PRIVATE FOCUS BRIEF RESPONSE"), false);
    assert.equal(exportedHtml.includes("PRIVATE FOCUS BRIEF RESPONSE"), false);
    assert.equal(exportedMd.includes("LEAKED Q2 DISMISSED ANSWER"), false);
    assert.equal(exportedHtml.includes("LEAKED Q2 DISMISSED ANSWER"), false);
    assert.equal(exportedMd.includes("Q1 live answer stays valid."), true);

    // 4. Astra #10c: Export fails loudly when a source file mutates between evaluation and staging
    //    (verifies copied staged files against originally evaluated hashes, never re-hashing live disk).
    const mutatedExportDest = path.join(root, "r3c-export-mutated");
    const liveSourcePath = path.join(projectDir, "sources", "r3c-assay.csv");
    const originalSourceBytes = await readFile(liveSourcePath, "utf8");
    try {
      await assert.rejects(
        () =>
          exportReproducibleBundle(projectDir, mutatedExportDest, {
            readOnDiskHashesFn: async (dir, proj) => {
              const hashes = await readOnDiskCheckHashes(dir, proj);
              await writeFile(liveSourcePath, `${originalSourceBytes}S7,SiteD,treated,99.9\n`, "utf8");
              return hashes;
            },
          }),
        /changed during export/,
        "Export must fail loudly when a source file mutates after evaluation before staging",
      );
      await assert.rejects(() => stat(mutatedExportDest), "Failed export must not publish destination directory");
    } finally {
      await writeFile(liveSourcePath, originalSourceBytes, "utf8");
    }

    // 5. Astra #11: Linux buildSandboxedCommand when command === uvPath (including symlink resolving outside $HOME)
    //    binds ONLY the uv executable file & target, NEVER /opt/custom-cargo or ~/.cargo.
    const uvSandboxRoot = path.join(root, "uv-symlink-sandbox");
    const fakeHome = path.join(uvSandboxRoot, "home");
    const fakeCargoDir = path.join(fakeHome, ".cargo");
    const fakeCargoBin = path.join(fakeCargoDir, "bin");
    const fakeOptCargoDir = path.join(uvSandboxRoot, "opt", "custom-cargo");
    const fakeOptCargoBin = path.join(fakeOptCargoDir, "bin");
    const fakeOptUv = path.join(fakeOptCargoBin, "uv");
    const fakeCargoUvLink = path.join(fakeCargoBin, "uv");
    await mkdir(fakeCargoBin, { recursive: true });
    await mkdir(fakeOptCargoBin, { recursive: true });
    await writeFile(fakeOptUv, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(fakeOptUv, 0o755);
    await symlink(fakeOptUv, fakeCargoUvLink);

    const linuxUvCmd = buildSandboxedCommand(
      path.join(uvSandboxRoot, "board"),
      path.join(uvSandboxRoot, "cache"),
      fakeCargoUvLink,
      ["sync"],
      {
        platform: "linux",
        bwrapPath: "/usr/bin/bwrap",
        homeDir: fakeHome,
        pythonsFolder: path.join(uvSandboxRoot, "pythons"),
        uvPath: fakeCargoUvLink,
      },
    );
    const roBindTargets: string[] = [];
    for (let i = 0; i < linuxUvCmd.args.length; i += 1) {
      if (linuxUvCmd.args[i] === "--ro-bind" && i + 1 < linuxUvCmd.args.length) {
        roBindTargets.push(linuxUvCmd.args[i + 1]!);
      }
    }
    assert.ok(roBindTargets.includes(fakeCargoUvLink), "Must bind uv symlink file");
    assert.ok(
      roBindTargets.some((p) => p.endsWith(path.join("custom-cargo", "bin", "uv"))),
      "Must bind resolved uv binary target file",
    );
    assert.equal(
      roBindTargets.some((p) => p.endsWith("custom-cargo") || p.endsWith(path.join("custom-cargo", "bin"))),
      false,
      "Must NEVER mount /opt/custom-cargo or /opt/custom-cargo/bin directory for uv command",
    );
    assert.equal(
      roBindTargets.some((p) => p === fakeCargoDir || p === fakeCargoBin || p.endsWith(".cargo") || p.endsWith(path.join(".cargo", "bin"))),
      false,
      "Must NEVER mount ~/.cargo or ~/.cargo/bin directory for uv command",
    );

    // Also test direct non-symlink custom-cargo/bin/uv path as command === uvPath.
    const linuxDirectUvCmd = buildSandboxedCommand(
      path.join(uvSandboxRoot, "board"),
      path.join(uvSandboxRoot, "cache"),
      fakeOptUv,
      ["--version"],
      {
        platform: "linux",
        bwrapPath: "/usr/bin/bwrap",
        homeDir: fakeHome,
        pythonsFolder: path.join(uvSandboxRoot, "pythons"),
        uvPath: fakeOptUv,
      },
    );
    const directRoBinds: string[] = [];
    for (let i = 0; i < linuxDirectUvCmd.args.length; i += 1) {
      if (linuxDirectUvCmd.args[i] === "--ro-bind" && i + 1 < linuxDirectUvCmd.args.length) {
        directRoBinds.push(linuxDirectUvCmd.args[i + 1]!);
      }
    }
    assert.ok(directRoBinds.includes(fakeOptUv));
    assert.equal(directRoBinds.includes(fakeOptCargoDir), false);
    assert.equal(directRoBinds.includes(fakeOptCargoBin), false);

    // 6. Astra #2: Composer search (POST /ask with allowWebSearch: true) MUST NOT launch startSearchRun
    //    when persisted allowWebSearch is false, and MUST pass requirePersistedWebSearch: true when enabled.
    let capturedSearchOpts: unknown;
    const startSearchSpy = t.mock.method(
      V2AgentRunner.prototype,
      "startSearchRun",
      async (_pId: string, _pDir: string, opts?: unknown) => {
        capturedSearchOpts = opts;
        return {
          runId: "search-r3c-1",
          report: {
            id: "search-r3c-1",
            kind: "search" as const,
            label: "Search",
            agentProgram: "Codex",
            model: "gpt-5.4",
            startedAt: new Date().toISOString(),
          },
          done: Promise.resolve({
            runId: "search-r3c-1",
            kind: "search" as const,
            agentProgram: "Codex",
            model: "gpt-5.4",
            stopped: false,
            executedCheckCount: 0,
            keptFetchedFiles: [],
          }),
          stop: async () => {},
        };
      },
    );

    assert.equal((await readSearchState(projectDir)).allowWebSearch, false);
    const blockedAskSearch = await apiJson<{ error: string }>(`/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      body: {
        prompt: "Search PubMed for AGO2 CLASH papers",
        allowWebSearch: true,
      },
    });
    assert.equal(blockedAskSearch.status, 403, "POST /ask with allowWebSearch: true must reject with 403 when persisted Web is OFF");
    assert.equal(startSearchSpy.mock.callCount(), 0, "startSearchRun must NOT be called when persisted allowWebSearch is false");

    // Now enable persisted allowWebSearch -> POST /ask with allowWebSearch: true launches startSearchRun
    // WITH requirePersistedWebSearch: true!
    await setAllowWebSearch(projectDir, true);
    const allowedAskSearch = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      body: {
        prompt: "Search PubMed for AGO2 CLASH papers",
        allowWebSearch: true,
      },
    });
    assert.equal(allowedAskSearch.status, 202);
    assert.equal(startSearchSpy.mock.callCount(), 1);
    assert.equal(
      (capturedSearchOpts as { requirePersistedWebSearch?: boolean } | undefined)?.requirePersistedWebSearch,
      true,
      "Composer POST /ask search must ALWAYS pass requirePersistedWebSearch: true",
    );
    for (let i = 0; i < 60; i += 1) {
      const poll = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
      if (poll.body.activeRuns.length === 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    // 7. Astra #8 HTTP scoping: POST /claims/:claimId/break-it defaults questionId to the target claim's question
    //    and rejects mismatched questionId with 409; POST /ask rejects mismatched (claimId, questionId) with 409!
    let capturedBreakItOpts: unknown;
    const breakItSpy = t.mock.method(
      V2AgentRunner.prototype,
      "startBreakItRun",
      async (_pid: string, _pdir: string, _cid: string, _choice?: unknown, opts?: unknown) => {
        capturedBreakItOpts = opts;
        return {
          runId: "breakit-r4-1",
          report: {
            id: "breakit-r4-1",
            kind: "break-it" as const,
            label: "Break-It",
            agentProgram: "Codex",
            model: "gpt-5.4",
            startedAt: new Date().toISOString(),
          },
          done: Promise.resolve({
            runId: "breakit-r4-1",
            kind: "break-it" as const,
            agentProgram: "Codex",
            model: "gpt-5.4",
            stopped: false,
            executedCheckCount: 0,
            keptFetchedFiles: [],
          }),
          stop: async () => {},
        };
      },
    );

    const mismatchedAsk = await apiJson<{ error: string }>(`/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      body: {
        prompt: "Test Q1 claim under Q2",
        claimId: "claim-r3c-q1",
        questionId: "q-2",
      },
    });
    assert.equal(mismatchedAsk.status, 409, "POST /ask with mismatched (claimId, questionId) must return 409");

    const mismatchedFocus = await apiJson<{ error: string }>(`/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      body: {
        prompt: "Focus note on wrong question",
        claimId: "claim-r3c-q1",
        questionId: "q-2",
        saveAsFocus: true,
      },
    });
    assert.equal(
      mismatchedFocus.status,
      409,
      "POST /ask with saveAsFocus: true and mismatched (claimId, questionId) must return 409",
    );

    let capturedAskOpts: unknown;
    const askSpy = t.mock.method(
      V2AgentRunner.prototype,
      "startOrchestratedAskRun",
      async (_pid: string, _pdir: string, _prompt: string, opts?: unknown) => {
        capturedAskOpts = opts;
        return {
          runId: "ask-r4-alltab-q2",
          report: {
            id: "ask-r4-alltab-q2",
            kind: "ask" as const,
            label: "Ask",
            agentProgram: "Codex",
            model: "gpt-5.4",
            startedAt: new Date().toISOString(),
          },
          done: Promise.resolve({
            runId: "ask-r4-alltab-q2",
            kind: "ask" as const,
            agentProgram: "Codex",
            model: "gpt-5.4",
            stopped: false,
            executedCheckCount: 0,
            keptFetchedFiles: [],
          }),
          stop: async () => {},
        };
      },
    );
    const addLiveQ2ClaimRes = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/claims`, {
      method: "POST",
      body: {
        text: "Live Q2 hypothesis for All-tab targeting test.",
        questionId: "q-2",
      },
    });
    assert.equal(addLiveQ2ClaimRes.status, 201);
    const liveQ2Claim = addLiveQ2ClaimRes.body.evaluated.claims.find(
      (c) => c.claim.retiredAt === undefined && c.claim.questionIds?.includes("q-2"),
    );
    assert.ok(liveQ2Claim, "Expected newly added live Q2 claim");

    const allTabQ2Ask = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      body: {
        prompt: "Follow up on Q2 claim from All tab",
        claimId: liveQ2Claim.claim.id,
      },
    });
    assert.equal(allTabQ2Ask.status, 202);
    assert.equal(askSpy.mock.callCount(), 1);
    assert.equal(
      (capturedAskOpts as { questionId?: string } | undefined)?.questionId,
      "q-2",
      "POST /ask targeting a Q2 claim with omitted questionId (All tab) must derive questionId q-2",
    );
    for (let i = 0; i < 60; i += 1) {
      const poll = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
      if (poll.body.activeRuns.length === 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    // Astra Round 5 #8: Direct POST /search validates (claimId, questionId) mismatch (409) and derives q-2
    // when targeting a Q2 claim without questionId so accepted findings land under Q2 (never Q1)!
    const mismatchedDirectSearch = await apiJson<{ error: string }>(`/api/v2/projects/${projectId}/search`, {
      method: "POST",
      body: {
        claimId: liveQ2Claim.claim.id,
        questionId: "q-1",
        kind: "papers",
      },
    });
    assert.equal(
      mismatchedDirectSearch.status,
      409,
      "Direct POST /search with mismatched (claimId, questionId) must return 409",
    );

    const searchCallsBeforeDirect = startSearchSpy.mock.callCount();
    const directQ2Search = await apiJson<{ runId: string; state: V2ProjectStateResponse }>(
      `/api/v2/projects/${projectId}/search`,
      {
        method: "POST",
        body: {
          claimId: liveQ2Claim.claim.id,
          kind: "papers",
        },
      },
    );
    assert.equal(directQ2Search.status, 202);
    assert.equal(startSearchSpy.mock.callCount(), searchCallsBeforeDirect + 1);
    assert.equal(
      (capturedSearchOpts as { questionId?: string } | undefined)?.questionId,
      "q-2",
      "Direct POST /search targeting a Q2 claim without questionId must derive questionId q-2",
    );
    for (let i = 0; i < 60; i += 1) {
      const poll = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
      if (poll.body.activeRuns.length === 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    const mismatchedBreakIt = await apiJson<{ error: string }>(
      `/api/v2/projects/${projectId}/claims/claim-r3c-q1/break-it`,
      {
        method: "POST",
        body: { mode: "agent", questionId: "q-2" },
      },
    );
    assert.equal(mismatchedBreakIt.status, 409, "POST /break-it with mismatched questionId must return 409");
    assert.equal(breakItSpy.mock.callCount(), 0);

    const defaultScopedBreakIt = await apiJson<V2ProjectStateResponse>(
      `/api/v2/projects/${projectId}/claims/claim-r3c-q1/break-it`,
      {
        method: "POST",
        body: { mode: "agent" },
      },
    );
    assert.equal(defaultScopedBreakIt.status, 202);
    assert.equal(breakItSpy.mock.callCount(), 1);
    assert.equal(
      (capturedBreakItOpts as { questionId?: string } | undefined)?.questionId,
      "q-1",
      "POST /break-it without body.questionId must default questionId to the target claim's question",
    );
    for (let i = 0; i < 60; i += 1) {
      const poll = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
      if (poll.body.activeRuns.length === 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
  });

  test("Track 2: POST /claims and PATCH /claims/:claimId validate and persist relatedClaimIds", async () => {
    const created = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: {
        title: "Related Claim IDs API",
        question: "Which findings connect to overarching hypotheses?",
        startIntake: false,
      },
    });
    assert.equal(created.status, 201);
    const projectId = created.body.evaluated.project.id;

    const f1 = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/claims`, {
      method: "POST",
      body: { text: "Finding one on site A." },
    });
    assert.equal(f1.status, 201);
    const f1Id = f1.body.evaluated.claims[0]!.claim.id;

    const f2 = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/claims`, {
      method: "POST",
      body: { text: "Finding two on site B." },
    });
    assert.equal(f2.status, 201);
    const f2Id = f2.body.evaluated.claims.find((c) => c.claim.id !== f1Id)!.claim.id;

    // Invalid relatedClaimIds rejected with 400
    const badAdd = await apiJson<{ error: string }>(`/api/v2/projects/${projectId}/claims`, {
      method: "POST",
      body: { text: "Bad hypothesis", relatedClaimIds: ["non-existent-claim"] },
    });
    assert.equal(badAdd.status, 400);

    // Valid POST /claims deduplicates and persists relatedClaimIds
    const hypRes = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/claims`, {
      method: "POST",
      body: {
        text: "Overarching hypothesis linking both findings.",
        relatedClaimIds: [f1Id, f2Id, f1Id],
      },
    });
    assert.equal(hypRes.status, 201);
    const hyp = hypRes.body.evaluated.claims.find((c) => c.claim.text.includes("Overarching hypothesis"))!;
    assert.ok(hyp);
    assert.deepEqual(hyp.claim.relatedClaimIds, [f1Id, f2Id]);

    // PATCH self-reference rejected with 400
    const selfPatch = await apiJson<{ error: string }>(`/api/v2/projects/${projectId}/claims/${hyp.claim.id}`, {
      method: "PATCH",
      body: { relatedClaimIds: [hyp.claim.id] },
    });
    assert.equal(selfPatch.status, 400);

    // PATCH updates relatedClaimIds
    const updatePatch = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/claims/${hyp.claim.id}`, {
      method: "PATCH",
      body: { relatedClaimIds: [f2Id] },
    });
    assert.equal(updatePatch.status, 200);
    assert.deepEqual(
      updatePatch.body.evaluated.claims.find((c) => c.claim.id === hyp.claim.id)?.claim.relatedClaimIds,
      [f2Id],
    );

    // PATCH null clears relatedClaimIds
    const clearPatch = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/claims/${hyp.claim.id}`, {
      method: "PATCH",
      body: { relatedClaimIds: null },
    });
    assert.equal(clearPatch.status, 200);
    assert.equal(
      clearPatch.body.evaluated.claims.find((c) => c.claim.id === hyp.claim.id)?.claim.relatedClaimIds,
      undefined,
    );
  });

  test("Track 2: POST /ask with planOnly=true validates claimId and saves planned tests without running checks", async (t) => {
    const created = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: {
        title: "Plan Only Route Test",
        question: "Does treatment improve survival?",
        startIntake: false,
      },
    });
    assert.equal(created.status, 201);
    const projectId = created.body.evaluated.project.id;

    // Missing claimId with planOnly=true returns 400
    const missingClaimRes = await apiJson<{ error: string }>(`/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      body: { prompt: "Plan tests", planOnly: true },
    });
    assert.equal(missingClaimRes.status, 400);

    const claimRes = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/claims`, {
      method: "POST",
      body: { text: "Treatment extends median survival." },
    });
    assert.equal(claimRes.status, 201);
    const claimId = claimRes.body.evaluated.claims[0]!.claim.id;

    let capturedOpts: { planOnly?: boolean; claimId?: string } | undefined;
    const spy = t.mock.method(
      V2AgentRunner.prototype,
      "startOrchestratedAskRun",
      async (_pid: string, projDir: string, _prompt: string, opts?: { planOnly?: boolean; claimId?: string }) => {
        capturedOpts = opts;
        const proj = await readProject(projDir);
        const now = new Date().toISOString();
        await writeProject(projDir, {
          ...proj,
          claims: proj.claims.map((c) =>
            c.id === claimId
              ? { ...c, plannedTests: [{ id: "pt-1", text: "Compare survival curves", role: "primary" as const }], updatedAt: now }
              : c,
          ),
          updatedAt: now,
        });
        return {
          runId: "plan-only-run",
          report: {
            id: "plan-only-run",
            kind: "orchestrate" as const,
            label: "Planning tests",
            claimId,
            questionId: "q-1",
            agentProgram: "Codex",
            model: "gpt-5.4",
            startedAt: now,
            progress: "Planning tests…",
          },
          done: Promise.resolve({
            runId: "plan-only-run",
            kind: "orchestrate" as const,
            claimId,
            agentProgram: "Codex",
            model: "gpt-5.4",
            stopped: false,
            executedCheckCount: 0,
          }),
          stop: async () => {},
        };
      },
    );

    const planRes = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      body: { prompt: "Plan subtests for survival claim", claimId, planOnly: true },
    });
    assert.equal(planRes.status, 202);
    assert.equal(spy.mock.callCount(), 1);
    assert.equal(capturedOpts?.planOnly, true);
    assert.equal(capturedOpts?.claimId, claimId);

    for (let i = 0; i < 60; i += 1) {
      const poll = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
      if (poll.body.activeRuns.length === 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const finalState = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
    const savedClaim = finalState.body.evaluated.claims.find((c) => c.claim.id === claimId);
    assert.equal(savedClaim?.claim.plannedTests?.length, 1);
    assert.equal(savedClaim?.claim.plannedTests?.[0]?.text, "Compare survival curves");
    assert.equal(Object.keys(finalState.body.evaluated.project.checks).length, 0);
  });

  test("Track 2: POST /recommendations/:id/add during active run downloads immediately, queues, and drains in one batched read run", async (t) => {
    const created = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: {
        title: "Non-Blocking Recommendation Queue",
        question: "Does treatment work across cohorts?",
        startIntake: false,
        allowWebSearch: true,
      },
    });
    assert.equal(created.status, 201);
    const projectId = created.body.evaluated.project.id;

    // Seed an existing live claim so drained sources launch read-new-sources
    const claimRes = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/claims`, {
      method: "POST",
      body: { text: "Baseline cohort shows positive response." },
    });
    assert.equal(claimRes.status, 201);

    let releaseActiveRun!: () => void;
    const activeRunGate = new Promise<void>((resolve) => {
      releaseActiveRun = resolve;
    });

    t.mock.method(
      V2AgentRunner.prototype,
      "startOrchestratedAskRun",
      async () => ({
        runId: "active-blocking-run",
        report: {
          id: "active-blocking-run",
          kind: "orchestrate" as const,
          label: "Active test",
          questionId: "q-1",
          agentProgram: "Codex",
          model: "gpt-5.4",
          startedAt: new Date().toISOString(),
          progress: "Running…",
        },
        done: activeRunGate.then(() => ({
          runId: "active-blocking-run",
          kind: "orchestrate" as const,
          agentProgram: "Codex",
          model: "gpt-5.4",
          stopped: false,
          executedCheckCount: 0,
        })),
        stop: async () => {
          releaseActiveRun();
        },
      }),
    );

    t.mock.method(
      V2AgentRunner.prototype,
      "addRecommendedSourceToProject",
      async (_pid: string, projDir: string, recId: string) => {
        const relPath = `fetched/${recId}.csv`;
        const abs = path.join(projDir, "sources", relPath);
        await mkdir(path.dirname(abs), { recursive: true });
        await writeFile(abs, ASSAY_CSV, "utf8");
        const now = new Date().toISOString();
        const sha256 = createHash("sha256").update(ASSAY_CSV, "utf8").digest("hex");
        const record: FetchedSourceRecord = {
          relPath,
          title: `Fetched ${recId}`,
          requestedUrl: `https://example.org/${recId}.csv`,
          finalUrl: `https://example.org/${recId}.csv`,
          host: "example.org",
          retrievedAt: now,
          sha256,
          sizeBytes: Buffer.byteLength(ASSAY_CSV, "utf8"),
          kind: "table",
          reason: "Queued recommendation test",
        };
        const cur = await readProject(projDir);
        await writeProject(projDir, {
          ...cur,
          fetchedSources: [...(cur.fetchedSources ?? []), record],
          updatedAt: now,
        });
        return { ok: true as const, relPath, record };
      },
    );

    const drainedBatches: string[][] = [];
    const drainedQuestionIds: Array<string | undefined> = [];
    const readNewSpy = t.mock.method(
      V2AgentRunner.prototype,
      "startReadNewSourcesRun",
      async (_pid: string, _projDir: string, sourceNames: readonly string[], opts?: { questionId?: string }) => {
        drainedBatches.push([...sourceNames]);
        drainedQuestionIds.push(opts?.questionId);
        return {
          runId: "drained-read-run",
          report: {
            id: "drained-read-run",
            kind: "ask" as const,
            label: `Read new sources (${sourceNames.length})`,
            ...(opts?.questionId !== undefined ? { questionId: opts.questionId } : {}),
            agentProgram: "Codex",
            model: "gpt-5.4",
            startedAt: new Date().toISOString(),
            progress: "Done",
          },
          done: Promise.resolve({
            runId: "drained-read-run",
            kind: "ask" as const,
            agentProgram: "Codex",
            model: "gpt-5.4",
            stopped: false,
            executedCheckCount: 0,
          }),
          stop: async () => {},
        };
      },
    );

    // 1. Start an active run
    const askStart = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      body: { prompt: "Long running investigation" },
    });
    assert.equal(askStart.status, 202);

    // 2. Add two recommendations WHILE the active run is still running — MUST return 200 + queuedForAnalysis: true (NOT 409!)
    const add1 = await apiJson<{
      ok: boolean;
      relPath: string;
      queuedForAnalysis?: boolean;
      analysisStarted?: boolean;
    }>(`/api/v2/projects/${projectId}/recommendations/rec-1/add`, {
      method: "POST",
      body: { analyze: true, questionId: "q-1" },
    });
    assert.equal(add1.status, 200, "Add recommendation during active run must NOT return 409");
    assert.equal(add1.body.ok, true);
    assert.equal(add1.body.relPath, "fetched/rec-1.csv");
    assert.equal(add1.body.queuedForAnalysis, true);
    assert.equal(add1.body.analysisStarted, false);

    const add2 = await apiJson<{
      ok: boolean;
      relPath: string;
      queuedForAnalysis?: boolean;
      analysisStarted?: boolean;
    }>(`/api/v2/projects/${projectId}/recommendations/rec-2/add`, {
      method: "POST",
      body: { analyze: true, questionId: "q-1" },
    });
    assert.equal(add2.status, 200);
    assert.equal(add2.body.queuedForAnalysis, true);
    assert.equal(readNewSpy.mock.callCount(), 0, "Queued sources must wait for active run to finish");

    // 3. Finish active run -> both queued sources drain in ONE batched startReadNewSourcesRun!
    releaseActiveRun();
    for (let i = 0; i < 80; i += 1) {
      if (drainedBatches.length > 0) {
        const poll = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
        if (poll.body.activeRuns.length === 0) break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }

    assert.equal(readNewSpy.mock.callCount(), 1, "Queued recommendations must drain in a single batched read run");
    assert.deepEqual(drainedBatches[0], ["fetched/rec-1.csv", "fetched/rec-2.csv"]);
    assert.equal(drainedQuestionIds[0], "q-1");
  });

  test("Track 2: staleQuestionAnswerIds is suppressed during an active run for that question and reappears after run finishes", async (t) => {
    const created = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: {
        title: "Stale Answer Flicker Suppression",
        question: "Does Q1 hold?",
        startIntake: false,
      },
    });
    assert.equal(created.status, 201);
    const projectId = created.body.evaluated.project.id;
    const projectDir = path.join(boardsFolder, projectId);

    // Seed Q1 and Q2 both with stale answerBasis
    const proj = await readProject(projectDir);
    const now = new Date().toISOString();
    await writeProject(projectDir, {
      ...proj,
      answerSummary: "Old Q1 answer.",
      questions: [
        {
          id: "q-1",
          text: "Does Q1 hold?",
          answerSummary: "Old Q1 answer.",
          answerBasis: "v2:0000000000000001",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "q-2",
          text: "Does Q2 hold?",
          answerSummary: "Old Q2 answer.",
          answerBasis: "v2:0000000000000002",
          createdAt: now,
          updatedAt: now,
        },
      ],
      claims: [
        {
          id: "c-q1",
          text: "Q1 finding.",
          evidence: [],
          questionIds: ["q-1"],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "c-q2",
          text: "Q2 finding.",
          evidence: [],
          questionIds: ["q-2"],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      updatedAt: now,
    });

    // Baseline: both Q1 and Q2 are stale when idle
    const beforeState = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
    assert.deepEqual(beforeState.body.staleQuestionAnswerIds, ["q-1", "q-2"]);

    let releaseRun!: () => void;
    const runGate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });

    t.mock.method(
      V2AgentRunner.prototype,
      "startOrchestratedAskRun",
      async () => ({
        runId: "q1-scoped-run",
        report: {
          id: "q1-scoped-run",
          kind: "orchestrate" as const,
          label: "Investigating Q1",
          questionId: "q-1",
          agentProgram: "Codex",
          model: "gpt-5.4",
          startedAt: new Date().toISOString(),
          progress: "Running…",
        },
        done: runGate.then(() => ({
          runId: "q1-scoped-run",
          kind: "orchestrate" as const,
          agentProgram: "Codex",
          model: "gpt-5.4",
          stopped: false,
          executedCheckCount: 0,
        })),
        stop: async () => {
          releaseRun();
        },
      }),
    );

    const started = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/ask`, {
      method: "POST",
      body: { prompt: "Update Q1 analysis", questionId: "q-1" },
    });
    assert.equal(started.status, 202);
    // While Q1 run is active, Q1 is suppressed from staleQuestionAnswerIds while Q2 remains visible!
    assert.deepEqual(
      started.body.staleQuestionAnswerIds,
      ["q-2"],
      "Active run scoped to q-1 must suppress q-1 from staleQuestionAnswerIds without hiding unrelated q-2",
    );

    releaseRun();
    for (let i = 0; i < 60; i += 1) {
      const poll = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
      if (poll.body.activeRuns.length === 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const afterState = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
    assert.deepEqual(
      afterState.body.staleQuestionAnswerIds,
      ["q-1", "q-2"],
      "Once the run completes without refreshing Q1 answerBasis, q-1 must reappear in staleQuestionAnswerIds",
    );
  });

  test("Council R1 (Fable #1): PATCH /claims/:id unlinks legacy explainsClaimId when removed from relatedClaimIds", async () => {
    const created = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: { title: "Unlink Legacy ExplainsClaimId", question: "Does X cause Y?", startIntake: false },
    });
    assert.equal(created.status, 201);
    const projectId = created.body.evaluated.project.id;
    const projectDir = path.join(boardsFolder, projectId);
    const now = new Date().toISOString();
    const proj = await readProject(projectDir);
    await writeProject(projectDir, {
      ...proj,
      claims: [
        {
          id: "c-finding-1",
          text: "Observed finding 1.",
          evidence: [],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "c-finding-2",
          text: "Observed finding 2.",
          evidence: [],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "c-hyp-legacy",
          text: "Legacy hypothesis linked via explainsClaimId.",
          evidence: [],
          explainsClaimId: "c-finding-1",
          competingGroupId: "grp-legacy-rivals",
          authoredBy: { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      updatedAt: now,
    });

    // 1. Adding a second finding keeps explainsClaimId intact and stores only the extra ID in relatedClaimIds.
    const addedLink = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/claims/c-hyp-legacy`, {
      method: "PATCH",
      body: { relatedClaimIds: ["c-finding-1", "c-finding-2"] },
    });
    assert.equal(addedLink.status, 200);
    const afterAdd = (await readProject(projectDir)).claims.find((c) => c.id === "c-hyp-legacy");
    assert.equal(afterAdd?.explainsClaimId, "c-finding-1");
    assert.deepEqual(afterAdd?.relatedClaimIds, ["c-finding-2"]);

    // 2. Clicking "x" on c-finding-1 (leaving only c-finding-2) clears explainsClaimId!
    const unlinkedLegacy = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/claims/c-hyp-legacy`, {
      method: "PATCH",
      body: { relatedClaimIds: ["c-finding-2"] },
    });
    assert.equal(unlinkedLegacy.status, 200);
    const afterUnlink = (await readProject(projectDir)).claims.find((c) => c.id === "c-hyp-legacy");
    assert.equal(afterUnlink?.explainsClaimId, undefined, "Unlinking legacy explainsClaimId must clear it");
    assert.equal(
      afterUnlink?.competingGroupId,
      undefined,
      "Unlinking explainsClaimId must also clear implicit causal competingGroupId",
    );
    assert.deepEqual(afterUnlink?.relatedClaimIds, ["c-finding-2"]);
  });

  test("Council R1 (Astra #4, #5, #6 & Fable #3): queued Adds preserve separate question/provider batches and Stop cancels pending queued reads", async (t) => {
    const created = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: { title: "Queued Add Batching & Stop", question: "Q1?", startIntake: false, allowWebSearch: true },
    });
    assert.equal(created.status, 201);
    const projectId = created.body.evaluated.project.id;
    const projectDir = path.join(boardsFolder, projectId);
    const now = new Date().toISOString();
    const proj = await readProject(projectDir);
    await writeProject(projectDir, {
      ...proj,
      questions: [
        { id: "q-1", text: "Q1?", createdAt: now, updatedAt: now },
        { id: "q-2", text: "Q2?", createdAt: now, updatedAt: now },
      ],
      claims: [
        {
          id: "c-base",
          text: "Existing finding.",
          evidence: [],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      updatedAt: now,
    });

    t.mock.method(
      V2AgentRunner.prototype,
      "addRecommendedSourceToProject",
      async (_pid: string, projDir: string, recId: string) => {
        const relPath = `fetched/${recId}.csv`;
        const abs = path.join(projDir, "sources", relPath);
        await mkdir(path.dirname(abs), { recursive: true });
        await writeFile(abs, ASSAY_CSV, "utf8");
        const record: FetchedSourceRecord = {
          relPath,
          title: `Fetched ${recId}`,
          requestedUrl: `https://example.org/${recId}.csv`,
          finalUrl: `https://example.org/${recId}.csv`,
          host: "example.org",
          retrievedAt: now,
          sha256: createHash("sha256").update(`${recId}:${ASSAY_CSV}`).digest("hex"),
          sizeBytes: Buffer.byteLength(ASSAY_CSV, "utf8"),
          kind: "table",
          reason: "Batch test",
        };
        return { ok: true as const, relPath, record };
      },
    );

    const drainedCalls: Array<{ files: string[]; questionId?: string }> = [];
    t.mock.method(
      V2AgentRunner.prototype,
      "startReadNewSourcesRun",
      async (_pid: string, _projDir: string, sourceNames: readonly string[], opts?: { questionId?: string }) => {
        drainedCalls.push({ files: [...sourceNames], ...(opts?.questionId !== undefined ? { questionId: opts.questionId } : {}) });
        return {
          runId: `drain-${drainedCalls.length}`,
          report: {
            id: `drain-${drainedCalls.length}`,
            kind: "ask" as const,
            label: "Read queued",
            agentProgram: "Codex",
            model: "gpt-5.4",
            startedAt: new Date().toISOString(),
            progress: "Done",
          },
          done: Promise.resolve({
            runId: `drain-${drainedCalls.length}`,
            kind: "ask" as const,
            agentProgram: "Codex",
            model: "gpt-5.4",
            stopped: false,
            executedCheckCount: 0,
          }),
          stop: async () => {},
        };
      },
    );

    let releaseRun1!: () => void;
    let releaseRun2!: () => void;
    let stopActiveMock: (() => Promise<void>) | undefined;
    let runCounter = 0;
    t.mock.method(V2AgentRunner.prototype, "stopProjectRuns", async () => {
      await stopActiveMock?.();
    });
    t.mock.method(V2AgentRunner.prototype, "startOrchestratedAskRun", async () => {
      runCounter += 1;
      const num = runCounter;
      let stopped = false;
      const gate = new Promise<void>((resolve) => {
        if (num === 1) releaseRun1 = resolve;
        else releaseRun2 = resolve;
      });
      const stopFn = async () => {
        stopped = true;
        if (num === 1) releaseRun1();
        else releaseRun2();
      };
      stopActiveMock = stopFn;
      return {
        runId: `ask-run-${num}`,
        report: {
          id: `ask-run-${num}`,
          kind: "orchestrate" as const,
          label: `Ask ${num}`,
          agentProgram: "Codex",
          model: "gpt-5.4",
          startedAt: new Date().toISOString(),
          progress: "Running…",
        },
        done: gate.then(() => ({
          runId: `ask-run-${num}`,
          kind: "orchestrate" as const,
          agentProgram: "Codex",
          model: "gpt-5.4",
          stopped,
          executedCheckCount: 0,
        })),
        stop: stopFn,
      };
    });

    // Part 1: Separate Q1 and Q2 Adds during active run drain in 2 separate runs preserving each questionId!
    assert.equal((await apiJson(`/api/v2/projects/${projectId}/ask`, { method: "POST", body: { prompt: "Run 1" } })).status, 202);
    assert.equal(
      (await apiJson(`/api/v2/projects/${projectId}/recommendations/rec-q1/add`, { method: "POST", body: { analyze: true, questionId: "q-1" } })).status,
      200,
    );
    assert.equal(
      (await apiJson(`/api/v2/projects/${projectId}/recommendations/rec-q2/add`, { method: "POST", body: { analyze: true, questionId: "q-2" } })).status,
      200,
    );
    releaseRun1();
    for (let i = 0; i < 80; i += 1) {
      if (drainedCalls.length >= 2) {
        const st = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
        if (st.body.activeRuns.length === 0) break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.deepEqual(drainedCalls, [
      { files: ["fetched/rec-q1.csv"], questionId: "q-1" },
      { files: ["fetched/rec-q2.csv"], questionId: "q-2" },
    ]);

    // Part 2: Stop clears pending queued reads while retaining downloaded file on disk!
    assert.equal((await apiJson(`/api/v2/projects/${projectId}/ask`, { method: "POST", body: { prompt: "Run 2" } })).status, 202);
    const queuedBeforeStop = await apiJson<{ ok: boolean; relPath: string; queuedForAnalysis?: boolean }>(
      `/api/v2/projects/${projectId}/recommendations/rec-stop/add`,
      { method: "POST", body: { analyze: true, questionId: "q-1" } },
    );
    assert.equal(queuedBeforeStop.status, 200);
    assert.equal(queuedBeforeStop.body.queuedForAnalysis, true);

    const stopRes = await apiJson(`/api/v2/projects/${projectId}/runs/stop`, { method: "POST" });
    assert.equal(stopRes.status, 200);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(drainedCalls.length, 2, "Stop MUST cancel pending queued read analysis");
    const retainedCsv = await readFile(path.join(projectDir, "sources", "fetched", "rec-stop.csv"), "utf8");
    assert.equal(retainedCsv, ASSAY_CSV, "Downloaded file must remain on disk after Stop cancels queued analysis");

    // Part 3 (Astra R2/R3 #1): Stop clicked while first download is in flight cancels automatic
    // reading for BOTH the in-flight Add AND a second Add waiting behind withRecommendationLock!
    let releaseDownload!: () => void;
    const downloadGate = new Promise<void>((resolve) => {
      releaseDownload = resolve;
    });
    let downloadEntered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      downloadEntered = resolve;
    });
    let downloadCalls = 0;
    t.mock.method(
      V2AgentRunner.prototype,
      "addRecommendedSourceToProject",
      async (_pid: string, projDir: string, recId: string) => {
        downloadCalls += 1;
        if (downloadCalls === 1) {
          downloadEntered();
          await downloadGate;
        }
        const relPath = `fetched/${recId}.csv`;
        const abs = path.join(projDir, "sources", relPath);
        await mkdir(path.dirname(abs), { recursive: true });
        await writeFile(abs, ASSAY_CSV, "utf8");
        const record: FetchedSourceRecord = {
          relPath,
          title: `Fetched ${recId}`,
          requestedUrl: `https://example.org/${recId}.csv`,
          finalUrl: `https://example.org/${recId}.csv`,
          host: "example.org",
          retrievedAt: now,
          sha256: createHash("sha256").update(`${recId}:${ASSAY_CSV}`).digest("hex"),
          sizeBytes: Buffer.byteLength(ASSAY_CSV, "utf8"),
          kind: "table",
          reason: "In-flight Stop test",
        };
        return { ok: true as const, relPath, record };
      },
    );

    const inflightAdd1 = apiJson<{ ok: boolean; relPath: string; analysisStarted?: boolean; queuedForAnalysis?: boolean }>(
      `/api/v2/projects/${projectId}/recommendations/rec-inflight-1/add`,
      { method: "POST", body: { analyze: true, questionId: "q-1" } },
    );
    await enteredPromise;
    // Submit second Add BEFORE pressing Stop — it waits behind withRecommendationLock!
    const inflightAdd2 = apiJson<{ ok: boolean; relPath: string; analysisStarted?: boolean; queuedForAnalysis?: boolean }>(
      `/api/v2/projects/${projectId}/recommendations/rec-inflight-2/add`,
      { method: "POST", body: { analyze: true, questionId: "q-1" } },
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal((await apiJson(`/api/v2/projects/${projectId}/runs/stop`, { method: "POST" })).status, 200);
    releaseDownload();
    const [res1, res2] = await Promise.all([inflightAdd1, inflightAdd2]);
    assert.equal(res1.status, 200);
    assert.equal(res1.body.ok, true);
    assert.equal(res1.body.analysisStarted, false);
    assert.equal(res2.status, 200);
    assert.equal(res2.body.ok, true);
    assert.equal(res2.body.analysisStarted, false);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(drainedCalls.length, 2, "Stop during download must cancel reading for both in-flight and lock-queued Adds");

    // Part 4 (Astra R3/R4 #1 Window 2): Stop pressed while direct Add initialization is mid-init
    // inside startReadNewSourcesRun aborts the signal and stops the launched run immediately!
    let releaseInit!: () => void;
    const initGate = new Promise<void>((resolve) => {
      releaseInit = resolve;
    });
    let initEntered!: () => void;
    const initEnteredPromise = new Promise<void>((resolve) => {
      initEntered = resolve;
    });
    let initSignalAbortedAfterStop = false;
    let initLaunchedStopCalled = false;
    t.mock.method(
      V2AgentRunner.prototype,
      "startReadNewSourcesRun",
      async (_pid: string, _projDir: string, _sourceNames: readonly string[], opts?: { signal?: AbortSignal }) => {
        initEntered();
        await initGate;
        initSignalAbortedAfterStop = opts?.signal?.aborted === true;
        return {
          runId: "aborted-init-run",
          report: {
            id: "aborted-init-run",
            kind: "ask" as const,
            label: "Aborted init",
            agentProgram: "Codex",
            model: "gpt-5.4",
            startedAt: new Date().toISOString(),
            progress: "Init",
          },
          done: Promise.resolve({
            runId: "aborted-init-run",
            kind: "ask" as const,
            agentProgram: "Codex",
            model: "gpt-5.4",
            stopped: true,
            executedCheckCount: 0,
          }),
          stop: async () => {
            initLaunchedStopCalled = true;
          },
        };
      },
    );

    const addInitPromise = apiJson<{ ok: boolean; relPath: string; analysisStarted?: boolean }>(
      `/api/v2/projects/${projectId}/recommendations/rec-init-abort/add`,
      { method: "POST", body: { analyze: true, questionId: "q-1" } },
    );
    await initEnteredPromise;
    assert.equal((await apiJson(`/api/v2/projects/${projectId}/runs/stop`, { method: "POST" })).status, 200);
    releaseInit();
    const addInitRes = await addInitPromise;
    assert.equal(addInitRes.status, 200);
    assert.equal(addInitRes.body.ok, true);
    assert.equal(addInitRes.body.analysisStarted, false);
    assert.equal(initSignalAbortedAfterStop, true, "Stop during runner init must abort the passed signal");
    assert.equal(initLaunchedStopCalled, true, "Stop during runner init must invoke launched.stop() before registering");
  });

  test("v1.4.3 Track B: background search non-blocking, model-only PATCH preserves Undo, failed POST /projects keeps sources, Stop updates briefing, and lastRunNotice surfaces partial/synthesis warnings", async (t) => {
    const csvPath = path.join(root, "trackb-assay.csv");
    await writeFile(csvPath, ASSAY_CSV, "utf8");

    // 1. Failed initial launch on POST /projects preserves project + copied sources and sets lastError (201, NOT 500)!
    {
      const failDirMock = t.mock.method(V2AgentRunner.prototype, "startDirectionRun", async () => {
        throw new Error("Simulated provider unavailable at initial launch");
      });
      const created = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
        method: "POST",
        body: {
          title: "Launch Failure Preserved",
          question: "Does treatment raise assay values?",
          sourcePaths: [csvPath],
        },
      });
      failDirMock.mock.restore();

      assert.equal(created.status, 201, "POST /projects must return 201 and keep project when only initial launch throws");
      const preservedId = created.body.evaluated.project.id;
      assert.match(created.body.lastError ?? "", /Simulated provider unavailable at initial launch/);
      assert.ok(
        created.body.sources.some((s) => s.name === "trackb-assay.csv"),
        "Copied source file must be preserved on disk when initial launch fails",
      );
      const refetched = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${preservedId}`);
      assert.equal(refetched.status, 200);
      assert.ok(refetched.body.sources.some((s) => s.name === "trackb-assay.csv"));
      assert.match(refetched.body.lastError ?? "", /Simulated provider unavailable at initial launch/);
    }

    // Create a clean project for the remaining Track B server assertions.
    const createRes = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: {
        title: "Track B Server Polish",
        question: "Does treatment increase value?",
        sourcePaths: [csvPath],
        startIntake: false,
      },
    });
    assert.equal(createRes.status, 201);
    const projectId = createRes.body.evaluated.project.id;
    const projectDir = path.join(boardsFolder, projectId);

    // 2. Model-only PATCH /meta preserves undoAvailable: true, while metadata edits still invalidate Undo.
    const snap = await createRunSnapshot(projectDir, "run-undo-model-test", { runKind: "ask" });
    const projBeforeSnap = await readProject(projectDir);
    await writeProject(projectDir, {
      ...projBeforeSnap,
      claims: [
        ...projBeforeSnap.claims,
        {
          id: "claim-undo-keep",
          text: "Undo test claim.",
          evidence: [],
          authoredBy: { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ],
    });
    await finalizeRunSnapshot(projectDir, snap.snapshotId);

    const beforeChoiceSwitch = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
    assert.equal(beforeChoiceSwitch.body.undoAvailable, true, "Precondition: undoAvailable must be true");

    const choiceOnlyPatch = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/meta`, {
      method: "PATCH",
      body: {
        choice: { agentProgram: "Codex", model: "gpt-5.4" },
      },
    });
    assert.equal(choiceOnlyPatch.status, 200);
    assert.deepEqual(choiceOnlyPatch.body.agentProgramChoice, { agentProgram: "Codex", model: "gpt-5.4" });
    assert.equal(
      choiceOnlyPatch.body.undoAvailable,
      true,
      "Model/provider-only PATCH /meta must NOT wipe Undo",
    );

    const titleEditPatch = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/meta`, {
      method: "PATCH",
      body: { title: "Track B Server Polish (Renamed)" },
    });
    assert.equal(titleEditPatch.status, 200);
    assert.equal(titleEditPatch.body.undoAvailable, false, "Actual title edit must still invalidate Undo");

    // 3. Background recommendation search sets background: true and does NOT block Export or question/meta edits!
    let releaseBgSearch!: () => void;
    const bgSearchGate = new Promise<void>((resolve) => {
      releaseBgSearch = resolve;
    });
    let bgSearchEntered!: () => void;
    const bgSearchEnteredPromise = new Promise<void>((resolve) => {
      bgSearchEntered = resolve;
    });
    let capturedBgSearchFlag: boolean | undefined;
    let activeBgReport: V2ProjectStateResponse["activeRuns"][number] | undefined;
    const origListActiveRuns = V2AgentRunner.prototype.listActiveRuns;
    const listRunsSpy = t.mock.method(
      V2AgentRunner.prototype,
      "listActiveRuns",
      function (this: V2AgentRunner, pid: string) {
        const base = origListActiveRuns.call(this, pid);
        if (pid === projectId && activeBgReport !== undefined) {
          return [...base, activeBgReport];
        }
        return base;
      },
    );
    const bgSearchSpy = t.mock.method(
      V2AgentRunner.prototype,
      "startSearchRun",
      async (_pid: string, _pdir: string, opts?: { background?: boolean }) => {
        capturedBgSearchFlag = opts?.background;
        const report = {
          id: "search-bg-trackb",
          kind: "search" as const,
          label: "Search online sources",
          agentProgram: "Codex",
          model: "gpt-5.4",
          questionId: "q-1",
          ...(opts?.background === true ? { background: true } : {}),
          startedAt: new Date().toISOString(),
          progress: "Discovering related papers…",
        };
        activeBgReport = report;
        bgSearchEntered();
        const done = (async () => {
          await bgSearchGate;
          activeBgReport = undefined;
          return {
            runId: report.id,
            kind: "search" as const,
            agentProgram: "Codex",
            model: "gpt-5.4",
            stopped: false,
            executedCheckCount: 0,
            keptFetchedFiles: [],
          };
        })();
        return {
          runId: report.id,
          report,
          done,
          stop: async () => {
            releaseBgSearch();
            await done;
          },
        };
      },
    );

    try {
      await setAllowWebSearch(projectDir, true);
      // Seed a questionSuggestion and apply it, which triggers maybeStartAutoRecommendations!
      const pForSuggest = await readProject(projectDir);
      await writeProject(projectDir, {
        ...pForSuggest,
        questionSuggestion: {
          id: "qs-bg-1",
          kind: "refine",
          text: "Does treatment raise assay values across sites?",
          rationale: "Clarify scope",
          forQuestionId: "q-1",
          createdAt: new Date().toISOString(),
        },
      });
      const applyQsRes = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/question-suggestion`, {
        method: "POST",
        body: { action: "apply", suggestionId: "qs-bg-1" },
      });
      assert.equal(applyQsRes.status, 200);
      await bgSearchEnteredPromise;

      assert.equal(capturedBgSearchFlag, true, "maybeStartAutoRecommendations must pass background: true");
      const duringBg = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
      const bgRun = duringBg.body.activeRuns.find((r) => r.kind === "search");
      assert.ok(bgRun, "Expected background recommendation search to appear in activeRuns");
      assert.equal(bgRun.background, true, "Active recommendation search report must carry background: true");

      // Export must succeed (201, NOT 409!) while background recommendation search is active!
      const bgExportDest = path.join(root, "bg-export-dest");
      const bgExportRes = await apiJson<V2ExportResponse>(`/api/v2/projects/${projectId}/export`, {
        method: "POST",
        body: { destinationFolder: bgExportDest },
      });
      assert.equal(bgExportRes.status, 201, "POST /export must NOT be blocked by background recommendation search");

      // PATCH /meta question edit must succeed (200, NOT 409!) while background recommendation search is active!
      const bgMetaEdit = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/meta`, {
        method: "PATCH",
        body: { question: "Does treatment raise assay values across SiteA and SiteB?" },
      });
      assert.equal(bgMetaEdit.status, 200, "PATCH /meta question edit must NOT be blocked by background search");

      // PATCH /questions/q-1 edit must succeed (200, NOT 409!) while background recommendation search is active!
      const bgQEdit = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/questions/q-1`, {
        method: "PATCH",
        body: { text: "Does treatment raise assay values across all sites?" },
      });
      assert.equal(bgQEdit.status, 200, "PATCH /questions/:id must NOT be blocked by background search");
    } finally {
      releaseBgSearch();
      activeBgReport = undefined;
      bgSearchSpy.mock.restore();
      listRunsSpy.mock.restore();
      await setAllowWebSearch(projectDir, false);
      for (let i = 0; i < 60; i += 1) {
        const poll = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
        if (poll.body.activeRuns.length === 0) break;
        await new Promise((r) => setTimeout(r, 40));
      }
    }

    // 4. lastRunNotice surfaces partialFailures + synthesisError and clears on next foreground run!
    {
      const noticeSpy = t.mock.method(
        V2AgentRunner.prototype,
        "startOrchestratedAskRun",
        async () => ({
          runId: "ask-notice-1",
          report: {
            id: "ask-notice-1",
            kind: "orchestrate" as const,
            label: "Ask with partial failure",
            agentProgram: "Codex",
            model: "gpt-5.4",
            startedAt: new Date().toISOString(),
            progress: "Running",
          },
          done: Promise.resolve({
            runId: "ask-notice-1",
            kind: "orchestrate" as const,
            agentProgram: "Codex",
            model: "gpt-5.4",
            stopped: false,
            executedCheckCount: 1,
            partialFailures: {
              succeeded: 2,
              failed: 1,
              errors: ["Worker 3: rate limit exceeded"],
            },
            synthesisError: "Synthesis timeout",
          }),
          stop: async () => {},
        }),
      );
      const askNoticeRes = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/ask`, {
        method: "POST",
        body: { prompt: "Run analysis with partial failure" },
      });
      assert.equal(askNoticeRes.status, 202);
      for (let i = 0; i < 60; i += 1) {
        const poll = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
        if (poll.body.activeRuns.length === 0 && poll.body.lastRunNotice !== undefined) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      noticeSpy.mock.restore();

      const afterNotice = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
      assert.ok(afterNotice.body.lastRunNotice, "Expected lastRunNotice to be populated");
      assert.equal(afterNotice.body.lastRunNotice.tone, "warning");
      assert.match(afterNotice.body.lastRunNotice.text, /2 of 3 analyses completed/);
      assert.match(afterNotice.body.lastRunNotice.text, /1 failed/);
      assert.match(afterNotice.body.lastRunNotice.text, /answer summary could not be refreshed/);
      assert.match(afterNotice.body.lastRunNotice.detail ?? "", /rate limit exceeded/);
      assert.match(afterNotice.body.lastRunNotice.detail ?? "", /Synthesis timeout/);
    }

    // 5. Stop after progressive landing updates lastBriefing and persistedBriefing with stopReason: "stopped-by-user"!
    {
      let releaseStoppedRun!: () => void;
      const stopGate = new Promise<void>((resolve) => {
        releaseStoppedRun = resolve;
      });
      let progressiveLanded!: () => void;
      const progressiveLandedPromise = new Promise<void>((resolve) => {
        progressiveLanded = resolve;
      });

      const stopSpy = t.mock.method(
        V2AgentRunner.prototype,
        "startOrchestratedAskRun",
        async (
          _pid: string,
          pdir: string,
          _prompt: string,
          opts?: { onWorkerIngested?: (ingestion: unknown) => Promise<void> | void },
        ) => {
          const done = (async () => {
            // Simulate Worker 1 landing a new claim + check progressively BEFORE user hits Stop.
            const beforeProj = await readProject(pdir);
            const beforeEval = evaluateProject(beforeProj, await readOnDiskCheckHashes(pdir, beforeProj));
            const now = new Date().toISOString();
            const newCheck: Check = {
              id: "chk-partial-stop",
              kind: "passage",
              title: "Partial landed check before Stop",
              role: "primary",
              declaredInputs: ["trackb-assay.csv"],
              dataUnit: {
                unitIds: [],
                inputHashes: [],
                derivedFromHashes: [],
                cohortIds: [],
                rowFingerprintCounts: {},
              },
              verdict: "supports",
              summary: "Landed before Stop",
              passage: {
                sourceFile: "trackb-assay.csv",
                page: 1,
                quote: "S1,SiteA,vehicle,10.0",
                sourceHash: createHash("sha256").update(ASSAY_CSV).digest("hex"),
              },
              authoredBy: { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
              createdAt: now,
            };
            let mutated = {
              ...beforeProj,
              checks: { ...beforeProj.checks, [newCheck.id]: newCheck },
              updatedAt: now,
            };
            mutated = proposeChange(
              mutated,
              {
                id: "chg-partial-stop",
                kind: "add-claim",
                claimId: "claim-partial-stop",
                proposedText: "Finding landed progressively before Stop.",
                proposedEvidence: [{ checkId: "chk-partial-stop", role: "primary" }],
                reason: "Worker 1 completed before Stop",
              },
              "agent",
              now,
            );
            await writeProject(pdir, mutated);
            const afterWorkerEval = evaluateProject(mutated, await readOnDiskCheckHashes(pdir, mutated));
            await opts?.onWorkerIngested?.({
              before: beforeEval,
              after: afterWorkerEval,
              diff: {
                addedCheckIds: ["chk-partial-stop"],
                updatedCheckIds: [],
                addedClaimIds: [],
                statusTransitions: [],
                pendingChangeCount: 1,
                headline: "1 check added",
              },
              addedCheckIds: ["chk-partial-stop"],
              addedChangeIds: ["chg-partial-stop"],
              rejectedItems: [],
              executedCheckCount: 1,
            });
            progressiveLanded();
            await stopGate;
            return {
              runId: "ask-partial-stop",
              kind: "orchestrate" as const,
              agentProgram: "Codex",
              model: "gpt-5.4",
              stopped: true,
              executedCheckCount: 1,
            };
          })();

          return {
            runId: "ask-partial-stop",
            report: {
              id: "ask-partial-stop",
              kind: "orchestrate" as const,
              label: "Progressive stop run",
              agentProgram: "Codex",
              model: "gpt-5.4",
              startedAt: new Date().toISOString(),
              progress: "Running workers",
            },
            done,
            stop: async () => {
              releaseStoppedRun();
              await done;
            },
          };
        },
      );

      const origStopProjectRuns = V2AgentRunner.prototype.stopProjectRuns;
      const stopRunsSpy = t.mock.method(
        V2AgentRunner.prototype,
        "stopProjectRuns",
        async function (this: V2AgentRunner, pid: string) {
          if (pid === projectId) {
            releaseStoppedRun();
          }
          await origStopProjectRuns.call(this, pid);
        },
      );

      try {
        const startPartial = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/ask`, {
          method: "POST",
          body: { prompt: "Run two workers then stop" },
        });
        assert.equal(startPartial.status, 202);
        // Launching a new foreground run must also clear the previous run's lastRunNotice!
        assert.equal(
          startPartial.body.lastRunNotice,
          undefined,
          "Starting a new foreground run must clear previous lastRunNotice",
        );

        await progressiveLandedPromise;
        const stopRes = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/runs/stop`, {
          method: "POST",
        });
        assert.equal(stopRes.status, 200);

        for (let i = 0; i < 60; i += 1) {
          const poll = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
          if (poll.body.activeRuns.length === 0 && poll.body.persistedBriefing?.stopReason === "stopped-by-user") break;
          await new Promise((r) => setTimeout(r, 40));
        }

        const afterStop = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
        assert.ok(afterStop.body.lastBriefing, "Expected lastBriefing to be updated after Stop with partial results");
        assert.ok(
          afterStop.body.lastBriefing.addedCheckIds.includes("chk-partial-stop"),
          `Expected lastBriefing.addedCheckIds to include chk-partial-stop, got ${JSON.stringify(afterStop.body.lastBriefing.addedCheckIds)}`,
        );
        assert.equal(
          afterStop.body.persistedBriefing?.stopReason,
          "stopped-by-user",
          "Expected persistedBriefing.stopReason to be stopped-by-user",
        );
      } finally {
        releaseStoppedRun();
        stopSpy.mock.restore();
        stopRunsSpy.mock.restore();
      }
    }

    // 6. Astra #6 & Opus L1 / Fable Low: multiline web-search prohibition ("Do not\nsearch PubMed...")
    // blocks online search while unrelated negations on an earlier line do NOT suppress an explicit search line.
    assert.deepEqual(
      detectAskWebSearchIntent("Do not\nsearch PubMed for unpublished results"),
      { isSearch: false },
      "Multiline web-search negation must block web-search routing",
    );
    assert.deepEqual(
      detectAskWebSearchIntent("Never\nuse the web to find papers"),
      { isSearch: false },
      "Multiline web-access prohibition must block web-search routing",
    );
    assert.deepEqual(
      detectAskWebSearchIntent("Compound X has no effect in Lab 2\nSearch PubMed for similar results"),
      { isSearch: true, kind: "papers" },
      "Unrelated 'no effect' on an earlier line must not suppress explicit search request on next line",
    );
    assert.deepEqual(
      detectAskWebSearchIntent("Do not change the plots\nSearch PubMed for similar results"),
      { isSearch: true, kind: "papers" },
      "Unrelated 'Do not change the plots' on an earlier line must not suppress explicit search on next line",
    );
    // Astra R3/R4 High #1 + Fable M1/Low 1 + Opus Low 1/Low 2:
    assert.deepEqual(detectAskWebSearchIntent("Without\nusing the web, find papers on BRCA1"), { isSearch: false });
    assert.equal(detectAskWebAccessProhibition("Without\nusing the web, find papers on BRCA1"), true);
    assert.deepEqual(detectAskWebSearchIntent("No\nweb search. Find papers on BRCA1"), { isSearch: false });
    assert.equal(detectAskWebAccessProhibition("No\nweb search. Summarize the data."), true);
    assert.deepEqual(detectAskWebSearchIntent("Do not find public data on BRCA1"), { isSearch: false });
    assert.equal(detectAskWebAccessProhibition("Do not find public data on BRCA1"), true);
    assert.deepEqual(detectAskWebSearchIntent("Do not\nfind recent papers on BRCA1"), { isSearch: false });
    assert.equal(detectAskWebAccessProhibition("Do not\nfind recent papers on BRCA1"), true);
    assert.deepEqual(detectAskWebSearchIntent("Do not\nlook online for papers on BRCA1"), { isSearch: false });
    assert.equal(detectAskWebAccessProhibition("Do not\nlook online for papers on BRCA1"), true);
    assert.deepEqual(detectAskWebSearchIntent("Do not look\nonline for papers on BRCA1"), { isSearch: false });
    assert.equal(detectAskWebAccessProhibition("Do not look\nonline for papers on BRCA1"), true);
    assert.equal(detectAskWebAccessProhibition("I do not get why the data look noisy.\nSearch PubMed for BRCA1"), false);
    assert.deepEqual(
      detectAskWebSearchIntent("I do not get why the data look noisy.\nSearch PubMed for BRCA1"),
      { isSearch: true, kind: "papers" },
    );
    assert.equal(detectAskWebAccessProhibition("Answer without\nusing the internet"), true);
    assert.equal(detectAskWebAccessProhibition("Do not go\nonline"), true);
    assert.equal(detectAskWebAccessProhibition("Please don't use any\nonline sources"), true);
    assert.equal(
      detectAskWebAccessProhibition("I do not get why the p-value is so high"),
      false,
      "Ordinary analysis wording ('do not get') must not trigger web prohibition",
    );
    assert.deepEqual(
      detectAskWebSearchIntent("We do not find an effect.\nSearch online for papers on X"),
      { isSearch: true, kind: "any" },
      "Unrelated 'do not find an effect' must not block explicit online search on the next line",
    );

    // 6b. Astra R2 High #2: explicit web prohibition on a Web-enabled project must suppress
    // automatic background recommendations after the local Ask finishes!
    {
      await setAllowWebSearch(projectDir, true);
      let webSearchCalls = 0;
      const searchGuardSpy = t.mock.method(V2AgentRunner.prototype, "startSearchRun", async () => {
        webSearchCalls += 1;
        throw new Error("startSearchRun must not be called when prompt explicitly prohibits web access");
      });
      const localAskSpy = t.mock.method(V2AgentRunner.prototype, "startOrchestratedAskRun", async () => ({
        runId: "ask-no-web-prohibit",
        report: {
          id: "ask-no-web-prohibit",
          kind: "orchestrate" as const,
          label: "Local ask",
          agentProgram: "Codex",
          model: "gpt-5.4",
          startedAt: new Date().toISOString(),
          progress: "Running…",
        },
        done: Promise.resolve({
          runId: "ask-no-web-prohibit",
          kind: "orchestrate" as const,
          agentProgram: "Codex",
          model: "gpt-5.4",
          stopped: false,
          executedCheckCount: 0,
        }),
        stop: async () => {},
      }));
      try {
        const prohibitedAsk = await apiJson(`/api/v2/projects/${projectId}/ask`, {
          method: "POST",
          body: { prompt: "Never\nuse the web to find papers" },
        });
        assert.equal(prohibitedAsk.status, 202);
        for (let i = 0; i < 40; i += 1) {
          const poll = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
          if (poll.body.activeRuns.length === 0) break;
          await new Promise((r) => setTimeout(r, 25));
        }
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(
          webSearchCalls,
          0,
          "Explicit web prohibition must suppress automatic background recommendations even when Web is ON",
        );

        const noWebSummarizeAsk = await apiJson(`/api/v2/projects/${projectId}/ask`, {
          method: "POST",
          body: { prompt: "No\nweb search. Summarize the data." },
        });
        assert.equal(noWebSummarizeAsk.status, 202);
        for (let i = 0; i < 40; i += 1) {
          const poll = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
          if (poll.body.activeRuns.length === 0) break;
          await new Promise((r) => setTimeout(r, 25));
        }
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(
          webSearchCalls,
          0,
          "'No\\nweb search. Summarize the data.' must also suppress automatic background recommendations",
        );
      } finally {
        localAskSpy.mock.restore();
        searchGuardSpy.mock.restore();
        await setAllowWebSearch(projectDir, false);
      }
    }

    // 6c. Astra R2 High #1 / Fable #1 / Opus H1-R: HTTP params rerun on a corrupt check.json returns 409
    // BEFORE mutating params.json or invalidating Undo, leaving all files byte-for-byte unchanged.
    {
      const corruptDir = path.join(projectDir, "checks", "chk-corrupt-http");
      await mkdir(path.join(corruptDir, "out"), { recursive: true });
      const origCheckBytes = "{corrupt-http-check";
      const origParamsBytes = '{"alpha":0.05}\n';
      const origResultBytes = '{"verdict":"supports","summary":"old","metrics":{}}\n';
      const origFpBytes = '{"fp1":1}\n';
      await writeFile(path.join(corruptDir, "check.json"), origCheckBytes, "utf8");
      await writeFile(path.join(corruptDir, "params.json"), origParamsBytes, "utf8");
      await writeFile(path.join(corruptDir, "out", "result.json"), origResultBytes, "utf8");
      await writeFile(path.join(corruptDir, "row-fingerprints.json"), origFpBytes, "utf8");

      const rerunRes = await apiJson<{ error: string }>(`/api/v2/projects/${projectId}/checks/chk-corrupt-http/params`, {
        method: "POST",
        body: { paramsPatch: { alpha: 0.01 } },
      });
      assert.equal(rerunRes.status, 409, "Rerunning a corrupt check via HTTP must return 409 Conflict");
      assert.equal(await readFile(path.join(corruptDir, "check.json"), "utf8"), origCheckBytes);
      assert.equal(await readFile(path.join(corruptDir, "params.json"), "utf8"), origParamsBytes);
      assert.equal(await readFile(path.join(corruptDir, "out", "result.json"), "utf8"), origResultBytes);
      assert.equal(await readFile(path.join(corruptDir, "row-fingerprints.json"), "utf8"), origFpBytes);
    }

    // 7. Astra #7 & Opus M1: passage-only progress attached before Stop updates briefing via snapshot delta
    // AND stopped run with worker errors must NOT show a spurious partial-failure lastRunNotice!
    {
      let releasePassageStop!: () => void;
      const passageStopGate = new Promise<void>((resolve) => {
        releasePassageStop = resolve;
      });
      let passageWritten!: () => void;
      const passageWrittenPromise = new Promise<void>((resolve) => {
        passageWritten = resolve;
      });
      const passageStopSpy = t.mock.method(V2AgentRunner.prototype, "stopProjectRuns", async () => {
        releasePassageStop();
      });
      const passageAskSpy = t.mock.method(
        V2AgentRunner.prototype,
        "startOrchestratedAskRun",
        async (_pid: string, pdir: string) => {
          const done = (async () => {
            const cur = await readProject(pdir);
            const now = new Date().toISOString();
            const passageCheck: Check = {
              id: "chk-passage-stop",
              kind: "passage",
              role: "context",
              title: "Passage attached before Stop",
              declaredInputs: ["trackb-assay.csv"],
              dataUnit: {
                unitIds: [],
                inputHashes: [],
                derivedFromHashes: [],
                cohortIds: [],
                rowFingerprintCounts: {},
              },
              verdict: "supports",
              summary: "Quote landed before Stop",
              passage: {
                sourceFile: "trackb-assay.csv",
                page: 1,
                quote: "S1,SiteA,vehicle,10.0",
                sourceHash: createHash("sha256").update(ASSAY_CSV).digest("hex"),
              },
              authoredBy: { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
              createdAt: now,
            };
            await writeProject(pdir, {
              ...cur,
              checks: { ...cur.checks, [passageCheck.id]: passageCheck },
              updatedAt: now,
            });
            passageWritten();
            await passageStopGate;
            return {
              runId: "ask-passage-stop",
              kind: "orchestrate" as const,
              agentProgram: "Codex",
              model: "gpt-5.4",
              stopped: true,
              executedCheckCount: 0,
              partialFailures: { succeeded: 1, failed: 2, errors: ["aborted worker"] },
            };
          })();
          return {
            runId: "ask-passage-stop",
            report: {
              id: "ask-passage-stop",
              kind: "orchestrate" as const,
              label: "Passage stop test",
              agentProgram: "Codex",
              model: "gpt-5.4",
              startedAt: new Date().toISOString(),
              progress: "Running…",
            },
            done,
            stop: async () => {
              releasePassageStop();
            },
          };
        },
      );
      try {
        assert.equal(
          (await apiJson(`/api/v2/projects/${projectId}/ask`, { method: "POST", body: { prompt: "Attach passage" } })).status,
          202,
        );
        await passageWrittenPromise;
        assert.equal((await apiJson(`/api/v2/projects/${projectId}/runs/stop`, { method: "POST" })).status, 200);
        for (let i = 0; i < 60; i += 1) {
          const poll = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
          if (poll.body.activeRuns.length === 0 && poll.body.lastBriefing?.addedCheckIds.includes("chk-passage-stop")) {
            break;
          }
          await new Promise((r) => setTimeout(r, 40));
        }
        const afterPassageStop = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
        assert.ok(
          afterPassageStop.body.lastBriefing?.addedCheckIds.includes("chk-passage-stop"),
          "Passage-only mutation landed before Stop must update lastBriefing via snapshot disk delta",
        );
        assert.equal(
          afterPassageStop.body.lastRunNotice,
          undefined,
          "User-stopped run must not display a spurious partial-failure lastRunNotice",
        );
      } finally {
        releasePassageStop();
        passageAskSpy.mock.restore();
        passageStopSpy.mock.restore();
      }
    }
  });

  test("v1.4 T5: copied project folders expose idMismatch keyed by folder slug and return 409 on DELETE and mutating routes", async () => {
    const created = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: {
        title: "Original Study",
        question: "Does X raise Y?",
        startIntake: false,
      },
    });
    assert.equal(created.status, 201);
    const origId = created.body.evaluated.project.id;
    const copyId = `${origId}-copy`;
    await cp(path.join(boardsFolder, origId), path.join(boardsFolder, copyId), { recursive: true });

    // GET /api/v2/projects lists BOTH original and copy keyed by folder slug with idMismatch on the copy.
    const listed = await apiJson<V2ProjectSummary[]>("/api/v2/projects");
    assert.equal(listed.status, 200);
    const origRow = listed.body.find((p) => p.id === origId);
    const copyRow = listed.body.find((p) => p.id === copyId);
    assert.ok(origRow !== undefined, "Original project must appear in list");
    assert.ok(copyRow !== undefined, "Copied project folder must appear keyed by folder slug without colliding");
    assert.equal(origRow.idMismatch, undefined);
    assert.deepEqual(copyRow.idMismatch, { folderId: copyId, storedId: origId });
    assert.ok(origRow.displayStatusCounts !== undefined, "V2ProjectSummary must populate displayStatusCounts");

    // GET /api/v2/projects/:copyId remains readable and exposes idMismatch + displayStatusCounts.
    const copyState = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${copyId}`);
    assert.equal(copyState.status, 200);
    assert.deepEqual(copyState.body.idMismatch, { folderId: copyId, storedId: origId });
    assert.ok(copyState.body.displayStatusCounts !== undefined);

    // DELETE and mutating routes on copied folder MUST reject with HTTP 409 and guidance on fixing project.json.id.
    const delCopy = await apiJson<{ error: string }>(`/api/v2/projects/${copyId}`, { method: "DELETE" });
    assert.equal(delCopy.status, 409);
    assert.match(delCopy.body.error, /project\.json/i);
    assert.match(delCopy.body.error, new RegExp(copyId));

    const metaCopy = await apiJson<{ error: string }>(`/api/v2/projects/${copyId}/meta`, {
      method: "PATCH",
      body: { title: "Should Fail" },
    });
    assert.equal(metaCopy.status, 409);

    const claimCopy = await apiJson<{ error: string }>(`/api/v2/projects/${copyId}/claims`, {
      method: "POST",
      body: { text: "Should Fail" },
    });
    assert.equal(claimCopy.status, 409);

    // Original folder must remain completely untouched and deletable/mutable.
    const metaOrig = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${origId}/meta`, {
      method: "PATCH",
      body: { title: "Original Still Mutable" },
    });
    assert.equal(metaOrig.status, 200);
    assert.equal(metaOrig.body.evaluated.project.title, "Original Still Mutable");
  });

  test("v1.4 T5: PUT /sources/:sourceName/sampling-record confirms SHA-256 provenance and upgrades Supported -> Replicated", async () => {
    const csvA = path.join(root, "cohort-a.csv");
    const csvB = path.join(root, "cohort-b.csv");
    const contentA = "sample_id,condition,value\nA1,vehicle,10.0\nA2,treated,18.0\nA3,vehicle,10.2\nA4,treated,17.8\n";
    const contentB = "sample_id,condition,value\nB1,vehicle,9.8\nB2,treated,17.6\nB3,vehicle,10.1\nB4,treated,18.4\n";
    await writeFile(csvA, contentA, "utf8");
    await writeFile(csvB, contentB, "utf8");

    const created = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: {
        title: "Sampling Record Study",
        question: "Does treatment replicate across independent cohorts?",
        sourcePaths: [csvA, csvB],
        startIntake: false,
      },
    });
    assert.equal(created.status, 201);
    const projectId = created.body.evaluated.project.id;
    const projectDir = path.join(boardsFolder, projectId);
    const hashA = createHash("sha256").update(contentA, "utf8").digest("hex");
    const hashB = createHash("sha256").update(contentB, "utf8").digest("hex");
    const now = new Date().toISOString();

    const repScript = "print('ok')\n";
    const repScriptHash = createHash("sha256").update(repScript, "utf8").digest("hex");
    const repParams = { alpha: 0.05 };
    const repParamsHash = createHash("sha256").update(`${JSON.stringify(repParams, null, 2)}\n`, "utf8").digest("hex");
    const repResult = { verdict: "supports" as const, summary: "Positive effect", metrics: { diff: 7.8 } };
    const repResultText = `${JSON.stringify(repResult, null, 2)}\n`;
    const repResultHash = createHash("sha256").update(repResultText, "utf8").digest("hex");

    const makeCheck = (id: string, role: "primary" | "replication", file: string, hash: string, units: string[]): Check => ({
      id,
      kind: "data",
      title: `Measured check on ${file}`,
      role,
      verdict: "supports",
      summary: "Treatment raised values.",
      evidenceSourceKind: "measured",
      declaredInputs: [file],
      scriptPath: `checks/${id}/script.py`,
      paramsPath: `checks/${id}/params.json`,
      outDir: `checks/${id}/out`,
      dataUnit: {
        unitKind: "global",
        unitColumn: "sample_id",
        unitColumnByInput: { [file]: "sample_id" },
        unitIds: units,
        inputHashes: [hash],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: { [`fp-${id}-1`]: 1 },
      },
      result: repResult,
      lastRun: {
        command: "python3",
        args: ["script.py"],
        pythonVersion: "Python 3.12.0",
        scriptHash: repScriptHash,
        paramsHash: repParamsHash,
        inputHashes: { [file]: hash },
        inputFileKinds: { [file]: "tabular" },
        resultHash: repResultHash,
        exitCode: 0,
        durationMs: 10,
        ranAt: now,
      },
      authoredBy: { actor: "agent" },
      createdAt: now,
    });

    const chkA = makeCheck("chk-a", "primary", "cohort-a.csv", hashA, ["A1", "A2", "A3", "A4"]);
    const chkB = makeCheck("chk-b", "replication", "cohort-b.csv", hashB, ["B1", "B2", "B3", "B4"]);
    await writeCheckFiles(projectDir, chkA, { script: repScript, params: repParams });
    await writeCheckFiles(projectDir, chkB, { script: repScript, params: repParams });
    await writeFile(path.join(projectDir, "checks/chk-a/out/result.json"), repResultText, "utf8");
    await writeFile(path.join(projectDir, "checks/chk-b/out/result.json"), repResultText, "utf8");

    const proj = await readProject(projectDir);
    await writeProject(projectDir, {
      ...proj,
      requireBreakItForReplication: false,
      checks: {
        "chk-a": chkA,
        "chk-b": chkB,
      },
      claims: [
        {
          id: "claim-rep",
          text: "Treatment increases readout across cohorts.",
          evidence: [
            { checkId: "chk-a", role: "primary" },
            { checkId: "chk-b", role: "replication" },
          ],
          authoredBy: { actor: "agent" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    // Without scientist-confirmed sampling records, claim stays Supported (observed), NOT Replicated!
    const beforeConfirm = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
    assert.equal(beforeConfirm.status, 200);
    assert.equal(beforeConfirm.body.evaluated.claims[0]?.primaryStatus, "observed");
    assert.equal(beforeConfirm.body.displayStatusCounts?.supported, 1);
    assert.equal(beforeConfirm.body.displayStatusCounts?.replicated, 0);

    // Missing sourceHash must reject with HTTP 400 (MF #1)!
    const missingHash = await apiJson<{ error: string }>(
      `/api/v2/projects/${projectId}/sources/${encodeURIComponent("cohort-a.csv")}/sampling-record`,
      {
        method: "PUT",
        body: {
          sampledPopulation: "Clinic A adults",
          sampleIdSystem: "participant_id",
          cohortId: "cohort-a",
        },
      },
    );
    assert.equal(missingHash.status, 400);

    // Invalid sampleIdColumn not in tabular headers must reject with HTTP 400!
    const badCol = await apiJson<{ error: string }>(
      `/api/v2/projects/${projectId}/sources/${encodeURIComponent("cohort-a.csv")}/sampling-record`,
      {
        method: "PUT",
        body: {
          sourceHash: hashA,
          sampledPopulation: "Clinic A adults",
          sampleIdSystem: "participant_id",
          sampleIdColumn: "nonexistent_id_col",
          cohortId: "cohort-a",
        },
      },
    );
    assert.equal(badCol.status, 400);

    // Mismatched sourceHash must reject with HTTP 409!
    const mismatch = await apiJson<{ error: string }>(
      `/api/v2/projects/${projectId}/sources/${encodeURIComponent("cohort-a.csv")}/sampling-record`,
      {
        method: "PUT",
        body: {
          sourceHash: "0000deadbeef",
          sampledPopulation: "Clinic A adults",
          sampleIdSystem: "participant_id",
          cohortId: "cohort-a",
        },
      },
    );
    assert.equal(mismatch.status, 409);

    // Confirm both sources with exact sourceHash, valid sampleIdColumn, distinct cohorts, and compatible sampleIdSystem -> upgrades to Replicated!
    const putA = await apiJson<V2UpsertSourceSamplingRecordResponse>(
      `/api/v2/projects/${projectId}/sources/${encodeURIComponent("cohort-a.csv")}/sampling-record`,
      {
        method: "PUT",
        body: {
          sourceHash: hashA,
          sampledPopulation: "Clinic A adults",
          sampleIdSystem: "participant_id",
          sampleIdColumn: "sample_id",
          cohortId: "cohort-a",
        },
      },
    );
    assert.equal(putA.status, 200);
    assert.equal(putA.body.record.sourceHash, hashA);
    assert.equal(putA.body.record.sampleIdColumn, "sample_id");
    assert.equal(putA.body.record.confirmedBy, "scientist");

    const putB = await apiJson<V2UpsertSourceSamplingRecordResponse>(
      `/api/v2/projects/${projectId}/sources/${encodeURIComponent("cohort-b.csv")}/sampling-record`,
      {
        method: "PUT",
        body: {
          sourceHash: hashB,
          sampledPopulation: "Clinic B adults",
          sampleIdSystem: "participant_id",
          sampleIdColumn: "sample_id",
          cohortId: "cohort-b",
        },
      },
    );
    assert.equal(putB.status, 200);
    assert.equal(putB.body.record.sourceHash, hashB);
    assert.equal(putB.body.record.sampleIdColumn, "sample_id");
    assert.equal(putB.body.state.evaluated.claims[0]?.primaryStatus, "replicated");
    assert.equal(putB.body.state.displayStatusCounts?.replicated, 1);
    assert.equal(putB.body.state.displayStatusCounts?.supported, 0);
    assert.equal(putB.body.state.sourceSamplingRecords?.["cohort-a.csv"]?.cohortId, "cohort-a");
    assert.equal(
      putB.body.state.sources.find((s) => s.name === "cohort-b.csv")?.samplingRecord?.cohortId,
      "cohort-b",
    );
    const draftMd = await readFile(path.join(projectDir, "DRAFT.md"), "utf8");
    assert.match(draftMd, /Replicated/);
  });

  test("v1.4 T5: manual edit sets wording confirmation hold, confirm-wording restores status without pinning, and failed params rerun preserves Undo", async () => {
    const csvPath = path.join(root, "wording-assay.csv");
    await writeFile(csvPath, ASSAY_CSV, "utf8");
    const created = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: {
        title: "Wording & Undo Ordering Study",
        question: "Does treatment raise readout?",
        sourcePaths: [csvPath],
        startIntake: false,
      },
    });
    assert.equal(created.status, 201);
    const projectId = created.body.evaluated.project.id;
    const projectDir = path.join(boardsFolder, projectId);
    const now = new Date().toISOString();
    const csvHash = createHash("sha256").update(ASSAY_CSV, "utf8").digest("hex");

    const script = [
      "import argparse, json, pathlib, sys",
      "parser = argparse.ArgumentParser()",
      "parser.add_argument('--params', required=True)",
      "parser.add_argument('--out', required=True)",
      "args = parser.parse_args()",
      "params = json.loads(pathlib.Path(args.params).read_text())",
      "if params.get('should_fail'):",
      "    sys.exit(2)",
      "out = pathlib.Path(args.out)",
      "out.mkdir(parents=True, exist_ok=True)",
      "(out / 'figure.svg').write_text('<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>')",
      "(out / 'result.json').write_text(json.dumps({'verdict': 'supports', 'summary': 'ok', 'metrics': {'scale': params['scale']}, 'figurePath': 'figure.svg'}))",
      "",
    ].join("\n");
    const paramsText = `${JSON.stringify({ scale: 1, should_fail: false }, null, 2)}\n`;
    const resultPayload = { verdict: "supports" as const, summary: "ok", metrics: { scale: 1 } };
    const resultText = `${JSON.stringify(resultPayload, null, 2)}\n`;
    const check: Check = {
      id: "chk-word",
      kind: "data",
      title: "Primary assay",
      role: "primary",
      verdict: "supports",
      summary: "ok",
      evidenceSourceKind: "measured",
      declaredInputs: ["wording-assay.csv"],
      scriptPath: "checks/chk-word/script.py",
      paramsPath: "checks/chk-word/params.json",
      outDir: "checks/chk-word/out",
      dataUnit: {
        unitKind: "global",
        unitIds: ["S1", "S2"],
        inputHashes: [csvHash],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: {},
      },
      result: resultPayload,
      lastRun: {
        command: "python3",
        args: ["script.py"],
        pythonVersion: "Python 3.12.0",
        scriptHash: createHash("sha256").update(script, "utf8").digest("hex"),
        paramsHash: createHash("sha256").update(paramsText, "utf8").digest("hex"),
        inputHashes: { "wording-assay.csv": csvHash },
        inputFileKinds: { "wording-assay.csv": "tabular" },
        resultHash: createHash("sha256").update(resultText, "utf8").digest("hex"),
        exitCode: 0,
        durationMs: 10,
        ranAt: now,
      },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };

    const proj = await readProject(projectDir);
    await writeCheckFiles(projectDir, check, { script, params: { scale: 1, should_fail: false } });
    await writeFile(path.join(projectDir, "checks/chk-word/out/result.json"), resultText, "utf8");
    await writeProject(projectDir, {
      ...proj,
      answerSummary: "Initial answer before edit.",
      questions: [{ id: "q-1", text: proj.question, answerSummary: "Initial answer before edit.", createdAt: now, updatedAt: now }],
      checks: { "chk-word": check },
      claims: [
        {
          id: "claim-word",
          text: "Treatment raises readout by > 5.0 units.",
          evidence: [{ checkId: "chk-word", role: "primary" }],
          reviewState: "unreviewed",
          authoredBy: { actor: "agent" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    // 1. Failed parameter rerun MUST preserve Undo; successful rerun MUST invalidate Undo!
    const snap = await createRunSnapshot(projectDir, "run-before-params-order");
    await finalizeRunSnapshot(projectDir, snap.snapshotId);
    const failedRerun = await apiJson<{ error: string }>(`/api/v2/projects/${projectId}/checks/chk-word/params`, {
      method: "PATCH",
      body: { paramsPatch: { should_fail: true } },
    });
    assert.notEqual(failedRerun.status, 200);
    const afterFailedRerun = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}`);
    assert.equal(afterFailedRerun.body.undoAvailable, true, "Failed params rerun must preserve Undo");

    const okRerun = await apiJson<V2UpdateParamsResponse>(`/api/v2/projects/${projectId}/checks/chk-word/params`, {
      method: "PATCH",
      body: { paramsPatch: { scale: 2, should_fail: false } },
    });
    assert.equal(okRerun.status, 200);
    assert.equal(okRerun.body.state.undoAvailable, false, "Successful params rerun must invalidate Undo");

    // 2. Substantive edit (changing > 5.0 to -5.0) triggers needsConfirmation & marks Answer stale ("edited").
    const edited = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/claims/claim-word`, {
      method: "PATCH",
      body: { text: "Treatment lowers readout by -5.0 units." },
    });
    assert.equal(edited.status, 200);
    const editedClaim = edited.body.evaluated.claims.find((c) => c.claim.id === "claim-word")!;
    assert.equal(editedClaim.primaryStatus, "stale");
    assert.equal(editedClaim.needsWordingConfirmation, true);
    assert.equal(edited.body.displayStatusCounts?.needsConfirmation, 1);
    assert.equal(edited.body.questions?.[0]?.answerStaleReason, "edited");
    assert.equal(edited.body.questions?.[0]?.answerSummary, "Initial answer before edit.");

    // 3. confirm-wording requires expectedBasis (400 on missing/blank), rejects mismatched expectedBasis with 409,
    //    and on match stores wordingConfirmedBasis without touching reviewState.
    const missingBasisConfirm = await apiJson<{ error: string }>(
      `/api/v2/projects/${projectId}/claims/claim-word/confirm-wording`,
      { method: "POST", body: {} },
    );
    assert.equal(missingBasisConfirm.status, 400, "Missing expectedBasis must return HTTP 400");

    const staleConfirm = await apiJson<{ error: string }>(
      `/api/v2/projects/${projectId}/claims/claim-word/confirm-wording`,
      { method: "POST", body: { expectedBasis: "w1:wrongbasis000000000000" } },
    );
    assert.equal(staleConfirm.status, 409);

    // Re-set reviewState="unreviewed" on disk so we verify confirm-wording does NOT pin the claim.
    const projBeforeConfirm = await readProject(projectDir);
    const targetForBasis = projBeforeConfirm.claims.find((c) => c.id === "claim-word")!;
    await writeProject(projectDir, {
      ...projBeforeConfirm,
      claims: projBeforeConfirm.claims.map((c) =>
        c.id === "claim-word" ? { ...c, reviewState: "unreviewed" as const } : c,
      ),
    });
    const exactBasis = computeClaimWordingBasis(targetForBasis, projBeforeConfirm.checks);
    const confirmed = await apiJson<{ state: V2ProjectStateResponse }>(
      `/api/v2/projects/${projectId}/claims/claim-word/confirm-wording`,
      { method: "POST", body: { expectedBasis: exactBasis } },
    );
    assert.equal(confirmed.status, 200);
    const afterConfirm = confirmed.body.state.evaluated.claims.find((c) => c.claim.id === "claim-word")!;
    assert.equal(afterConfirm.primaryStatus, "observed");
    assert.equal(afterConfirm.claim.wordingConfirmedBasis, exactBasis);
    assert.equal(afterConfirm.claim.reviewState, "unreviewed", "confirm-wording must remain distinct from pinClaim");
    assert.equal(confirmed.body.state.displayStatusCounts?.supported, 1);
  });

  test("v1.4 T5: reversible Dismiss, Refresh Answer synthesis, and sequential source removal A -> B", async (t) => {
    const csvA = path.join(root, "seq-a.csv");
    const csvB = path.join(root, "seq-b.csv");
    const csvC = path.join(root, "seq-c.csv");
    await writeFile(csvA, ASSAY_CSV, "utf8");
    await writeFile(csvB, ASSAY_CSV, "utf8");
    await writeFile(csvC, ASSAY_CSV, "utf8");

    const created = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: {
        title: "Dismiss Restore & Sequential Source Removal",
        question: "Does mechanism M hold?",
        sourcePaths: [csvA, csvB, csvC],
        startIntake: false,
      },
    });
    assert.equal(created.status, 201);
    const projectId = created.body.evaluated.project.id;
    const projectDir = path.join(boardsFolder, projectId);
    const now = new Date().toISOString();
    const h = createHash("sha256").update(ASSAY_CSV, "utf8").digest("hex");

    const makePassage = (id: string, file: string, verdict: "supports" | "stale" = "supports"): Check => ({
      id,
      kind: "passage",
      title: `Passage ${id}`,
      role: "primary",
      verdict,
      summary: `Evidence from ${file}`,
      declaredInputs: [file],
      dataUnit: { unitIds: [], inputHashes: [h], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      passage: { sourceFile: file, sourceHash: h, page: 1, quote: "S1,SiteA,vehicle,10.0" },
      authoredBy: { actor: "agent" },
      createdAt: now,
    });

    const proj = await readProject(projectDir);
    await writeProject(projectDir, {
      ...proj,
      answerSummary: "Existing synthesized Answer.",
      questions: [
        {
          id: "q-1",
          text: proj.question,
          answerSummary: "Existing synthesized Answer.",
          answerBasis: "v2:aaaa1111bbbb2222",
          createdAt: now,
          updatedAt: now,
        },
      ],
      checks: {
        "chk-a": makePassage("chk-a", "seq-a.csv"),
        "chk-b": makePassage("chk-b", "seq-b.csv"),
        "chk-stale-c": makePassage("chk-stale-c", "seq-c.csv", "stale"),
      },
      claims: [
        {
          id: "claim-dismiss",
          text: "Dismissible finding.",
          evidence: [{ checkId: "chk-a", role: "primary" }],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-rejected",
          text: "Contradicted retired finding.",
          evidence: [],
          retiredAt: now,
          retiredKind: "contradicted",
          retiredReason: "Refuted by data",
          authoredBy: { actor: "agent" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-ab",
          text: "Finding backed by A and B.",
          evidence: [
            { checkId: "chk-a", role: "primary" },
            { checkId: "chk-b", role: "replication" },
          ],
          authoredBy: { actor: "agent" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-a-and-stale",
          text: "Finding backed by A and an ordinary stale check C.",
          evidence: [
            { checkId: "chk-a", role: "primary" },
            { checkId: "chk-stale-c", role: "replication" },
          ],
          authoredBy: { actor: "agent" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    // 1. Dismiss claim -> preserves answerSummary & answerBasis, sets answerStaleReason: "dismissed"
    const dismissRes = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/claims/claim-dismiss/dismiss`, {
      method: "POST",
      body: { reason: "Not relevant right now" },
    });
    assert.equal(dismissRes.status, 200);
    assert.equal(dismissRes.body.questions?.[0]?.answerSummary, "Existing synthesized Answer.");
    assert.equal(dismissRes.body.questions?.[0]?.answerBasis, "v2:aaaa1111bbbb2222");
    assert.equal(dismissRes.body.questions?.[0]?.answerStaleReason, "dismissed");
    assert.equal((dismissRes.body.guidance ?? []).some((g) => g.claimId === "claim-dismiss"), true);

    // 2. Restore rejected (contradicted) claim -> HTTP 409!
    const restoreRejected = await apiJson<{ error: string }>(
      `/api/v2/projects/${projectId}/claims/claim-rejected/restore`,
      { method: "POST", body: {} },
    );
    assert.equal(restoreRejected.status, 409);

    // 3. Restore dismissed claim -> succeeds, removes dismissal Focus chip, sets answerStaleReason: "edited"!
    const restoreRes = await apiJson<{
      state: V2ProjectStateResponse;
      removedGuidanceIds: string[];
      removedSourceCheckIds: string[];
      removedSourceFiles: string[];
    }>(`/api/v2/projects/${projectId}/claims/claim-dismiss/restore`, { method: "POST", body: {} });
    assert.equal(restoreRes.status, 200);
    assert.equal(restoreRes.body.removedGuidanceIds.length, 1);
    assert.equal(
      restoreRes.body.state.evaluated.claims.find((c) => c.claim.id === "claim-dismiss")?.claim.retiredAt,
      undefined,
    );
    assert.equal(restoreRes.body.state.questions?.[0]?.answerStaleReason, "edited");

    // 4. Refresh Answer calls runAnswerRefreshSynthesis and returns { state, clearedStaleReason, synthesisError }.
    const refreshSpy = t.mock.method(
      V2AgentRunner.prototype,
      "runAnswerRefreshSynthesis",
      async (_pId: string, pDir: string, opts?: { questionId?: string }) => {
        const cur = await readProject(pDir);
        const ts = new Date().toISOString();
        const ev = evaluateProject(cur);
        const basis = computeQuestionAnswerBasis(ev, opts?.questionId ?? "q-1");
        const qs = (cur.questions ?? []).map((q) => {
          if (q.id !== (opts?.questionId ?? "q-1")) return q;
          const { answerStaleReason: _cleared, ...restQ } = q;
          return { ...restQ, answerSummary: "Refreshed synthesized Answer.", answerBasis: basis, updatedAt: ts };
        });
        await writeProject(pDir, { ...cur, answerSummary: "Refreshed synthesized Answer.", questions: qs, updatedAt: ts });
        return {
          questionId: opts?.questionId ?? "q-1",
          answerSummary: "Refreshed synthesized Answer.",
          answerBasis: basis,
          clearedStaleReason: true,
          stopped: false,
        };
      },
    );
    const refreshed = await apiJson<{
      state: V2ProjectStateResponse;
      clearedStaleReason: boolean;
      synthesisError?: string;
    }>(`/api/v2/projects/${projectId}/questions/q-1/refresh-answer`, { method: "POST", body: {} });
    assert.equal(refreshed.status, 200);
    assert.equal(refreshSpy.mock.callCount(), 1);
    assert.equal(refreshed.body.clearedStaleReason, true);
    assert.equal(refreshed.body.state.questions?.[0]?.answerSummary, "Refreshed synthesized Answer.");
    assert.equal(refreshed.body.state.questions?.[0]?.answerStaleReason, undefined);
    refreshSpy.mock.restore();

    // 5. Sequential source removal A -> B:
    //    Remove A -> chk-a gets sourceRemovedFiles: ["seq-a.csv"], claim-ab & claim-a-and-stale stay LIVE, Answer marked stale ("source-removed").
    const delA = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/sources`, {
      method: "DELETE",
      body: { sourceName: "seq-a.csv" },
    });
    assert.equal(delA.status, 200);
    assert.deepEqual(delA.body.evaluated.project.checks["chk-a"]?.sourceRemovedFiles, ["seq-a.csv"]);
    assert.equal(delA.body.evaluated.claims.find((c) => c.claim.id === "claim-ab")?.claim.retiredAt, undefined);
    assert.equal(delA.body.evaluated.claims.find((c) => c.claim.id === "claim-a-and-stale")?.claim.retiredAt, undefined);
    assert.equal(delA.body.questions?.[0]?.answerSummary, "Refreshed synthesized Answer.");
    assert.equal(delA.body.questions?.[0]?.answerStaleReason, "source-removed");

    //    Remove B -> chk-b gets sourceRemovedFiles: ["seq-b.csv"], claim-ab is NOW retired (retiredKind: "source-removed"),
    //    while claim-a-and-stale (whose chk-stale-c is ordinary stale without sourceRemovedFiles) stays LIVE!
    const delB = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/sources`, {
      method: "DELETE",
      body: { sourceName: "seq-b.csv" },
    });
    assert.equal(delB.status, 200);
    assert.deepEqual(delB.body.evaluated.project.checks["chk-b"]?.sourceRemovedFiles, ["seq-b.csv"]);
    const claimAB = delB.body.evaluated.claims.find((c) => c.claim.id === "claim-ab")!.claim;
    assert.ok(claimAB.retiredAt !== undefined, "Sequential removal of A then B must retire claim-ab");
    assert.equal(claimAB.retiredKind, "source-removed");
    const claimStale = delB.body.evaluated.claims.find((c) => c.claim.id === "claim-a-and-stale")!.claim;
    assert.equal(claimStale.retiredAt, undefined, "Ordinary stale check without removed source must NOT cause retirement");
  });

  test("v1.4 T5: SSE emits lightweight event: progress on progress ticks, Break-It forwards targetCheckId/supersedesCheckId, and autopilot dedup checks targetCheckRunHash & inputHashes", async (t) => {
    const csvPath = path.join(root, "sse-progress.csv");
    await writeFile(csvPath, ASSAY_CSV, "utf8");
    const created = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: {
        title: "SSE Progress & Dedup Study",
        question: "Q1 question?",
        sourcePaths: [csvPath],
        startIntake: false,
        allowWebSearch: true,
      },
    });
    assert.equal(created.status, 201);
    const projectId = created.body.evaluated.project.id;
    const projectDir = path.join(boardsFolder, projectId);
    const now = new Date().toISOString();

    // Seed claim + Q2 + matching old failed duplicate-rows check so we can test Break-It forwarding & active questionId auto-recommendations.
    const proj = await readProject(projectDir);
    const primaryTargetCheck: Check = {
      id: "chk-target-1",
      kind: "data",
      title: "Primary target",
      role: "primary",
      verdict: "supports",
      summary: "Primary passed",
      declaredInputs: ["sse-progress.csv"],
      design: {
        input_csv: "sse-progress.csv",
        value_column: "value",
        unit_column: "sample_id",
        comparison: { kind: "two-group", condition_column: "condition", group_a: "treated", group_b: "control" },
      },
      dataUnit: { unitIds: [], inputHashes: [], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    const oldFailedDup: Check = {
      id: "chk-old-failed-1",
      kind: "data",
      title: "Duplicate rows check (sample_id)",
      role: "break-it",
      verdict: "failed",
      summary: "Previous attempt failed",
      declaredInputs: ["sse-progress.csv"],
      targetCheckId: "chk-target-1",
      supersedesMeta: { claimId: "claim-bi", role: "break-it", kind: "duplicate-rows" },
      dataUnit: { unitIds: [], inputHashes: [], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    await writeProject(projectDir, {
      ...proj,
      questions: [
        { id: "q-1", text: "Q1 question?", createdAt: now, updatedAt: now },
        { id: "q-2", text: "Q2 follow-up question?", createdAt: now, updatedAt: now },
      ],
      checks: {
        ...proj.checks,
        "chk-target-1": primaryTargetCheck,
        "chk-old-failed-1": oldFailedDup,
      },
      claims: [
        {
          id: "claim-bi",
          text: "Primary effect.",
          questionIds: ["q-2"],
          evidence: [
            { checkId: "chk-target-1", role: "primary" },
            { checkId: "chk-old-failed-1", role: "break-it" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    // 1. POST /claims/:id/break-it forwards targetCheckId and supersedesCheckId to runDeterministicBreakIt.
    let capturedBreakItReq: Record<string, unknown> | undefined;
    const detBreakSpy = t.mock.method(
      V2AgentRunner.prototype,
      "runDeterministicBreakIt",
      async (_pDir: string, _cId: string, req: Record<string, unknown>) => {
        capturedBreakItReq = req;
        const cur = await readProject(projectDir);
        const ev = evaluateProject(cur);
        return {
          check: {} as Check,
          project: cur,
          evaluated: ev,
          diff: {
            before: ev,
            after: ev,
            addedClaimIds: [],
            retiredClaimIds: [],
            statusChanges: [],
            addedCheckIds: [],
            pendingChangeCount: 0,
          },
        };
      },
    );
    const biRes = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/claims/claim-bi/break-it`, {
      method: "POST",
      body: {
        mode: "deterministic",
        deterministicKind: "duplicate-rows",
        sourceFile: "sse-progress.csv",
        params: {},
        targetCheckId: "chk-target-1",
        supersedesCheckId: "chk-old-failed-1",
      },
    });
    assert.equal(biRes.status, 200);
    assert.equal(capturedBreakItReq?.targetCheckId, "chk-target-1");
    assert.equal(capturedBreakItReq?.supersedesCheckId, "chk-old-failed-1");
    detBreakSpy.mock.restore();

    // 2. Unit check on hasFreshMatchingDeterministicBreakIt: ignores failed, stale, superseded, mismatched inputHashes, and mismatched targetCheckRunHash!
    const matchingCheck: Check = {
      id: "chk-det-1",
      kind: "data",
      title: "Det",
      role: "break-it",
      verdict: "supports",
      summary: "ok",
      declaredInputs: ["sse-progress.csv"],
      targetCheckId: "chk-primary",
      targetCheckRunHash: "sP:pP:rP",
      dataUnit: { unitIds: [], inputHashes: ["h1"], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      lastRun: {
        command: "python3",
        args: [],
        pythonVersion: "3.12",
        scriptHash: "sD",
        paramsHash: "pD",
        inputHashes: { "sse-progress.csv": "h1" },
        resultHash: "rD",
        exitCode: 0,
        durationMs: 1,
        ranAt: now,
      },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    const claimForDedup: Claim = {
      id: "c-d",
      text: "x",
      evidence: [{ checkId: "chk-det-1", role: "break-it" }],
      authoredBy: { actor: "agent" },
      createdAt: now,
      updatedAt: now,
    };
    const projForDedup = { ...proj, checks: { "chk-det-1": matchingCheck }, claims: [claimForDedup] };
    assert.equal(
      hasFreshMatchingDeterministicBreakIt(claimForDedup, projForDedup, {}, {
        scriptHash: "sD",
        paramsHash: "pD",
        expectedInputHashes: { "sse-progress.csv": "h1" },
        expectedTargetRunHash: "sP:pP:rP",
      }),
      true,
    );
    assert.equal(
      hasFreshMatchingDeterministicBreakIt(claimForDedup, projForDedup, {}, {
        scriptHash: "sD",
        paramsHash: "pD",
        expectedInputHashes: { "sse-progress.csv": "h2-changed" },
        expectedTargetRunHash: "sP:pP:rP",
      }),
      false,
      "Must re-run when inputHashes changed",
    );
    assert.equal(
      hasFreshMatchingDeterministicBreakIt(claimForDedup, projForDedup, {}, {
        scriptHash: "sD",
        paramsHash: "pD",
        expectedInputHashes: { "sse-progress.csv": "h1" },
        expectedTargetRunHash: "sP:pP-NEW:rP-NEW",
      }),
      false,
      "Must re-run when targetCheckRunHash changed",
    );
    assert.equal(
      hasFreshMatchingDeterministicBreakIt(
        claimForDedup,
        projForDedup,
        { "chk-det-1": { checkId: "chk-det-1", isStale: true, reasons: ["stale"] } },
        {
          scriptHash: "sD",
          paramsHash: "pD",
          expectedInputHashes: { "sse-progress.csv": "h1" },
          expectedTargetRunHash: "sP:pP:rP",
        },
      ),
      false,
      "Must re-run when existing check is stale",
    );

    // 3. SSE emits lightweight `event: progress` on progress-only ticks (and passes active questionId to auto-recommendations).
    const pageResp = await fetch(server!.launchUrl);
    const setCookie = pageResp.headers.get("set-cookie");
    assert.ok(setCookie, "Expected session cookie from GET launchUrl");
    const sseCookieHeader = setCookie.split(";")[0]!;
    const sseAbort = new AbortController();
    const sseResp = await fetch(`${server!.url}api/v2/projects/${projectId}/events`, {
      headers: { Cookie: sseCookieHeader },
      signal: sseAbort.signal,
    });
    assert.equal(sseResp.status, 200);
    const reader = sseResp.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = "";
    const parsedEvents: Array<{ event: string; data: unknown }> = [];
    const readEventsUntil = async (predicate: () => boolean, timeoutMs = 4000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate() && Date.now() < deadline) {
        const chunk = await Promise.race([
          reader.read(),
          new Promise<{ done: true; value: undefined }>((r) => setTimeout(() => r({ done: true, value: undefined }), 150)),
        ]);
        if (chunk.value) {
          sseBuffer += decoder.decode(chunk.value, { stream: true });
          const frames = sseBuffer.split("\n\n");
          sseBuffer = frames.pop() ?? "";
          for (const frame of frames) {
            let evName = "message";
            let dataLine = "";
            for (const line of frame.split("\n")) {
              if (line.startsWith("event: ")) evName = line.slice(7).trim();
              if (line.startsWith("data: ")) dataLine += line.slice(6);
            }
            if (dataLine) {
              try {
                parsedEvents.push({ event: evName, data: JSON.parse(dataLine) });
              } catch {
                // ignore malformed
              }
            }
          }
        }
      }
    };

    // Initial connect emits `event: state`.
    await readEventsUntil(() => parsedEvents.some((e) => e.event === "state"));
    assert.ok(parsedEvents.some((e) => e.event === "state"), "Initial SSE connect must emit event: state");

    // Launch a mock run that emits two progress ticks with identical structural signature -> triggers `event: progress`!
    let autoRecQuestionId: string | undefined;
    const autoRecSpy = t.mock.method(
      V2AgentRunner.prototype,
      "startSearchRun",
      async (_pId: string, _pDir: string, opts?: { questionId?: string; background?: boolean }) => {
        if (opts?.background === true) {
          autoRecQuestionId = opts.questionId;
        }
        return {
          runId: "auto-rec-q2",
          report: {
            id: "auto-rec-q2",
            kind: "search" as const,
            label: "Recommend",
            background: true,
            agentProgram: "Codex",
            model: "gpt-5.4",
            startedAt: new Date().toISOString(),
            progress: "Done",
          },
          done: Promise.resolve({
            runId: "auto-rec-q2",
            kind: "search" as const,
            agentProgram: "Codex",
            model: "gpt-5.4",
            stopped: false,
            executedCheckCount: 0,
          }),
          stop: async () => {},
        };
      },
    );

    let finishRun!: () => void;
    const runGate = new Promise<void>((r) => {
      finishRun = r;
    });
    let runnerInstance: V2AgentRunner | undefined;
    const progressReport = {
      id: "sse-prog-run",
      kind: "orchestrate" as const,
      label: "Investigating",
      questionId: "q-2",
      agentProgram: "Codex",
      model: "gpt-5.4",
      startedAt: new Date().toISOString(),
      progress: "Step 1",
    };
    const origListRuns = V2AgentRunner.prototype.listActiveRuns;
    let fakeRunActive = false;
    t.mock.method(V2AgentRunner.prototype, "listActiveRuns", function (this: V2AgentRunner, pId: string) {
      if (pId === projectId && fakeRunActive) return [{ ...progressReport }];
      return origListRuns.call(this, pId);
    });
    t.mock.method(
      V2AgentRunner.prototype,
      "startOrchestratedAskRun",
      async function (this: V2AgentRunner) {
        runnerInstance = this;
        fakeRunActive = true;
        this.emit("changed", projectId);
        return {
          runId: "sse-prog-run",
          report: { ...progressReport },
          done: runGate.then(() => {
            fakeRunActive = false;
            return {
              runId: "sse-prog-run",
              kind: "orchestrate" as const,
              agentProgram: "Codex",
              model: "gpt-5.4",
              stopped: false,
              executedCheckCount: 0,
            };
          }),
          stop: async () => {
            fakeRunActive = false;
            finishRun();
          },
        };
      },
    );

    try {
      const startAsk = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/ask`, {
        method: "POST",
        body: { prompt: "Analyze Q2", questionId: "q-2" },
      });
      assert.equal(startAsk.status, 202);
      // Emit progress-only tick after throttle window -> must emit lightweight `event: progress`!
      await new Promise((r) => setTimeout(r, 280));
      progressReport.progress = "Step 2: reading table";
      runnerInstance?.emit("changed", projectId);
      await readEventsUntil(() => parsedEvents.some((e) => e.event === "progress"));
      const progEvt = parsedEvents.find((e) => e.event === "progress")?.data as V2ProgressSseEvent | undefined;
      assert.ok(progEvt !== undefined, "Progress-only tick must emit lightweight event: progress");
      assert.equal(progEvt.runId, "sse-prog-run");
      assert.equal(
        progEvt.revision,
        startAsk.body.revision,
        "Fix #4: event: progress must stamp current revision without bumping it ahead of event: state",
      );
      assert.equal(progEvt.activeRuns[0]?.progress, "Step 2: reading table");

      finishRun();
      for (let i = 0; i < 60 && autoRecQuestionId === undefined; i += 1) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(
        autoRecQuestionId,
        "q-2",
        "maybeStartAutoRecommendations must forward the active run's questionId",
      );
    } finally {
      finishRun();
      sseAbort.abort();
      await reader.cancel().catch(() => {});
      autoRecSpy.mock.restore();
    }
  });
});

test("Round 3 Council (Astra M1 & Fable M3): tampered lockfile rejects 409 before resolvePythonEnv and preserves Undo on 409/install failure", async () => {
  const { createServer } = await import("node:http");
  const { createV2ServerRouter } = await import("../../src/v2/server-routes.ts");
  const { RESOLVED_REQUIREMENTS_LOCK_FILE } = await import("../../src/v2/check-runner.ts");
  const { getLatestUndoableSnapshot } = await import("../../src/v2/snapshot.ts");
  const { createProjectFolder, sha256File } = await import("../../src/v2/store.ts");

  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-r3-m1-"));
  const boardsDir = path.join(root, "boards");
  const pythonsDir = path.join(root, "pythons");
  const pkgCacheDir = path.join(root, "pkg-cache");
  await Promise.all([mkdir(boardsDir), mkdir(pythonsDir), mkdir(pkgCacheDir)]);

  let resolveCalls = 0;
  let resolveMode: "ok" | "conda-drift" | "throw-error" = "ok";

  const router = createV2ServerRouter({
    boardsFolder: boardsDir,
    agentPrograms: [],
    packageCacheFolder: pkgCacheDir,
    pythonsFolder: pythonsDir,
    uvPath: "uv",
    sandboxMode: "workspace-only",
    resolvePythonEnv: async (_signal, _envSpec) => {
      resolveCalls += 1;
      if (resolveMode === "throw-error") {
        throw new Error("Simulated installer network failure");
      }
      if (resolveMode === "conda-drift") {
        return {
          pythonPath: "python3",
          envLockHash: "driftedhash99999",
          resolvedPackages: ["samtools==1.21"],
        };
      }
      return {
        pythonPath: "python3",
        envLockHash: "origenvhash12345",
        resolvedPackages: ["biopython==1.85"],
      };
    },
    openSourcePage: async () => {},
  });

  const httpServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    void router.handle(req, res, url).then((handled) => {
      if (!handled && !res.headersSent) {
        res.writeHead(404);
        res.end();
      }
    });
  });

  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
  const address = httpServer.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const projectId = "proj-r3-m1";
    const projectDir = path.join(boardsDir, projectId);
    await mkdir(path.join(projectDir, "sources"), { recursive: true });
    const csvPath = path.join(projectDir, "sources", "assay.csv");
    await writeFile(csvPath, ASSAY_CSV, "utf8");
    const csvHash = await sha256File(csvPath);
    const now = new Date().toISOString();

    const lockText = "biopython==1.85\n";
    const lockHash = createHash("sha256").update(lockText, "utf8").digest("hex");
    const condaText = "name: custom\ndependencies:\n  - samtools=1.20\n";
    const condaHash = createHash("sha256").update(condaText, "utf8").digest("hex");

    const script = [
      "import argparse, json",
      "from pathlib import Path",
      "p = argparse.ArgumentParser()",
      "p.add_argument('--params', required=True)",
      "p.add_argument('--out', required=True)",
      "a = p.parse_args()",
      "out = Path(a.out)",
      "out.mkdir(parents=True, exist_ok=True)",
      "(out / 'result.json').write_text(json.dumps({'verdict':'supports','summary':'ok','metrics':{'v':1}}), encoding='utf-8')",
      "",
    ].join("\n");

    const pipCheck: Check = {
      id: "chk-pip-m1",
      kind: "data",
      title: "Custom pip check",
      role: "primary",
      verdict: "supports",
      summary: "ok",
      dataUnit: { unitIds: [], inputHashes: [csvHash], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      declaredInputs: ["assay.csv"],
      scriptPath: "checks/chk-pip-m1/script.py",
      paramsPath: "checks/chk-pip-m1/params.json",
      outDir: "checks/chk-pip-m1/out",
      environment: { pipPackages: ["biopython==1.85"] },
      lastRun: {
        command: "python3",
        args: ["script.py"],
        pythonVersion: "Python 3.12.0",
        scriptHash: createHash("sha256").update(script, "utf8").digest("hex"),
        paramsHash: createHash("sha256").update('{"alpha":0.05}\n', "utf8").digest("hex"),
        inputHashes: { "assay.csv": csvHash },
        resultHash: "abc",
        envLockHash: "origenvhash12345",
        resolvedLockHash: lockHash,
        exitCode: 0,
        durationMs: 10,
        ranAt: now,
      },
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };

    const condaCheck: Check = {
      ...pipCheck,
      id: "chk-conda-m3",
      title: "Custom conda check",
      scriptPath: "checks/chk-conda-m3/script.py",
      paramsPath: "checks/chk-conda-m3/params.json",
      outDir: "checks/chk-conda-m3/out",
      environment: { condaPackages: ["bioconda::samtools"] },
      lastRun: {
        ...pipCheck.lastRun!,
        condaEnvHash: condaHash,
      },
    };

    await createProjectFolder(projectDir, {
      id: projectId,
      title: "Astra M1 Test",
      question: "Does lockfile mismatch reject before install and preserve Undo?",
      claims: [],
      checks: {
        "chk-pip-m1": pipCheck,
        "chk-conda-m3": condaCheck,
      },
      createdAt: now,
      updatedAt: now,
    });
    await writeCheckFiles(projectDir, pipCheck, { script, params: { alpha: 0.05 } });
    await writeCheckFiles(projectDir, condaCheck, { script, params: { alpha: 0.05 } });
    const lockPath = path.join(projectDir, "checks/chk-pip-m1", RESOLVED_REQUIREMENTS_LOCK_FILE);
    await writeFile(lockPath, "biopython==9.9.9\n", "utf8"); // tampered!

    const snap = await createRunSnapshot(projectDir, "run-before-m1-reject");
    await finalizeRunSnapshot(projectDir, snap.snapshotId);
    assert.ok(await getLatestUndoableSnapshot(projectDir), "Undo snapshot must exist before rerun attempt");

    const patchParams = async (checkId: string) => {
      const resp = await fetch(`${baseUrl}/api/v2/projects/${projectId}/checks/${checkId}/params`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paramsPatch: { alpha: 0.01 } }),
      });
      return { status: resp.status, body: (await resp.json()) as { error?: string } };
    };

    // 1. Tampered lockfile -> 409 BEFORE resolvePythonEnv is called, Undo preserved!
    const tamperedResp = await patchParams("chk-pip-m1");
    assert.equal(tamperedResp.status, 409, `Expected 409 for tampered lockfile, got ${tamperedResp.status}`);
    assert.match(tamperedResp.body.error ?? "", /SHA-256.*does not match/i);
    assert.equal(resolveCalls, 0, "resolvePythonEnv must NOT be invoked when lockfile SHA-256 fails");
    assert.ok(await getLatestUndoableSnapshot(projectDir), "Undo must remain available after 409 tampered-lockfile rejection");

    // 2. Conda env drift -> 409 with actionable re-run/re-propose guidance, Undo preserved!
    resolveMode = "conda-drift";
    const condaDriftResp = await patchParams("chk-conda-m3");
    assert.equal(condaDriftResp.status, 409);
    assert.equal(resolveCalls, 1);
    assert.match(condaDriftResp.body.error ?? "", /conda environment.*drifted.*re-run or re-propose/i);
    assert.ok(await getLatestUndoableSnapshot(projectDir), "Undo must remain available after 409 conda drift rejection");

    // 3. Installer failure during resolvePythonEnv -> non-200 error, Undo STILL preserved!
    await writeFile(lockPath, lockText, "utf8"); // restore valid lockfile
    resolveMode = "throw-error";
    const installFailResp = await patchParams("chk-pip-m1");
    assert.notEqual(installFailResp.status, 200);
    assert.equal(resolveCalls, 2);
    assert.ok(await getLatestUndoableSnapshot(projectDir), "Undo must remain available when resolvePythonEnv fails");
  } finally {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await router.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Fix #7, Fix #9 & Speedup #10a: per-claim superseding on DELETE /sources, non-CSV binary data in autopilot, and countSourcesQuick + parallel GET /projects", async () => {
  const { createServer } = await import("node:http");
  const { createV2ServerRouter } = await import("../../src/v2/server-routes.ts");
  const { countSourcesQuick, V2AgentRunner } = await import("../../src/v2/agent-runner.ts");
  const { V2AutopilotController } = await import("../../src/v2/autopilot.ts");
  const { createProjectFolder, readProject, writeCheckFiles, writeProject } = await import("../../src/v2/store.ts");

  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-fix7-10a-"));
  const boardsDir = path.join(root, "boards");
  const pythonsDir = path.join(root, "pythons");
  const pkgCacheDir = path.join(root, "pkg-cache");
  await Promise.all([mkdir(boardsDir), mkdir(pythonsDir), mkdir(pkgCacheDir)]);

  const router = createV2ServerRouter({
    boardsFolder: boardsDir,
    agentPrograms: [],
    packageCacheFolder: pkgCacheDir,
    pythonsFolder: pythonsDir,
    uvPath: "uv",
    sandboxMode: "workspace-only",
    openSourcePage: async () => {},
  });
  const httpServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    void router.handle(req, res, url).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const addr = httpServer.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Speedup #10a: countSourcesQuick works on sources-only directory without project.json.
    const sourcesOnlyDir = path.join(root, "sources-only");
    await mkdir(path.join(sourcesOnlyDir, "sources", "nested"), { recursive: true });
    await writeFile(path.join(sourcesOnlyDir, "sources", "a.csv"), "x,y\n1,2\n", "utf8");
    await writeFile(path.join(sourcesOnlyDir, "sources", "nested", "b.pdf"), "%PDF-1.4\n", "utf8");
    assert.equal(await countSourcesQuick(sourcesOnlyDir), 2);

    // 2. Fix #7: Per-claim computeSupersededCheckIdsForClaim in DELETE /sources/:name.
    const now = "2026-12-20T00:00:00.000Z";
    const projId = "per-claim-supersede";
    const projDir = path.join(boardsDir, projId);
    const script = "print('ok')\n";
    const oldCheck: Check = {
      id: "chk-old-shared",
      kind: "data",
      title: "Stale check on sourceA.csv",
      role: "primary",
      verdict: "stale",
      summary: "Stale primary check",
      dataUnit: { unitIds: [], inputHashes: ["hash-a"], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      declaredInputs: ["sourceA.csv"],
      scriptPath: "checks/chk-old-shared/script.py",
      paramsPath: "checks/chk-old-shared/params.json",
      outDir: "checks/chk-old-shared/out",
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };
    const newCheckForA: Check = {
      id: "chk-new-for-a",
      kind: "data",
      title: "Fresh replacement on sourceB.csv for claim-a only",
      role: "primary",
      verdict: "supports",
      summary: "Fresh primary check for claim-a",
      supersedesCheckId: "chk-old-shared",
      supersedesMeta: { claimId: "claim-a", role: "primary" },
      dataUnit: { unitIds: [], inputHashes: ["hash-b"], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      declaredInputs: ["sourceB.csv"],
      scriptPath: "checks/chk-new-for-a/script.py",
      paramsPath: "checks/chk-new-for-a/params.json",
      outDir: "checks/chk-new-for-a/out",
      authoredBy: { actor: "scientist" },
      createdAt: "2026-12-20T00:01:00.000Z",
    };

    await createProjectFolder(projDir, {
      id: projId,
      title: "Per-Claim Supersede Study",
      question: "Does removing sourceA retire only claim-b?",
      claims: [
        {
          id: "claim-a",
          text: "Claim A has a fresh replacement check on sourceB.",
          evidence: [
            { checkId: "chk-old-shared", role: "primary" },
            { checkId: "chk-new-for-a", role: "primary" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-b",
          text: "Claim B depends solely on chk-old-shared (NOT superseded on claim-b).",
          evidence: [{ checkId: "chk-old-shared", role: "primary" }],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      checks: {
        "chk-old-shared": oldCheck,
        "chk-new-for-a": newCheckForA,
      },
      createdAt: now,
      updatedAt: "2026-12-20T00:05:00.000Z",
    });
    await writeFile(path.join(projDir, "sources", "sourceA.csv"), "id,val\n1,10\n", "utf8");
    await writeFile(path.join(projDir, "sources", "sourceB.csv"), "id,val\n2,20\n", "utf8");
    await writeCheckFiles(projDir, oldCheck, { script, params: {} });
    await writeCheckFiles(projDir, newCheckForA, { script, params: {} });

    const delResp = await fetch(`${baseUrl}/api/v2/projects/${projId}/sources`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceName: "sourceA.csv" }),
    });
    assert.equal(delResp.status, 200);
    const afterDel = await readProject(projDir);
    const claimA = afterDel.claims.find((c) => c.id === "claim-a")!;
    const claimB = afterDel.claims.find((c) => c.id === "claim-b")!;
    assert.equal(claimA.retiredAt, undefined, "claim-a has active replacement on sourceB and must stay live");
    assert.notEqual(
      claimB.retiredAt,
      undefined,
      "Fix #7: claim-b must be retired when sourceA is removed (claim-a superseding chk-old-shared must NOT hide it on claim-b)",
    );

    // 3. Speedup #10a: parallel listProjects preserves descending updatedAt order, accurate sourceCount, and loadError fallback!
    const olderDir = path.join(boardsDir, "older-proj");
    await createProjectFolder(olderDir, {
      id: "older-proj",
      title: "Older Project",
      question: "Older question?",
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z",
    });
    await writeFile(path.join(olderDir, "sources", "s1.csv"), "a,b\n1,2\n", "utf8");
    await writeFile(path.join(olderDir, "sources", "s2.csv"), "a,b\n3,4\n", "utf8");

    const corruptDir = path.join(boardsDir, "corrupt-proj");
    await mkdir(corruptDir, { recursive: true });
    await writeFile(path.join(corruptDir, "project.json"), "{ invalid json", "utf8");

    const listResp = await fetch(`${baseUrl}/api/v2/projects`);
    assert.equal(listResp.status, 200);
    const listed = (await listResp.json()) as Array<{ id: string; sourceCount: number; updatedAt: string; loadError?: string }>;
    const byId = new Map(listed.map((p) => [p.id, p]));
    assert.equal(byId.get(projId)?.sourceCount, 1);
    assert.equal(byId.get("older-proj")?.sourceCount, 2);
    assert.ok(byId.get("corrupt-proj")?.loadError !== undefined, "Corrupt project must retain loadError entry");
    for (let i = 1; i < listed.length; i += 1) {
      assert.ok(
        listed[i - 1]!.updatedAt.localeCompare(listed[i]!.updatedAt) >= 0,
        "listProjects must remain sorted by updatedAt descending",
      );
    }

    // 4. Fix #9: binary data sources (.parquet with PAR1 magic) are classified as binary-data (not papers-only)
    // so autopilot does NOT stop prematurely with papers-only data-insufficient when a competing claim lacks break-it!
    const parquetProjDir = path.join(root, "parquet-autopilot-proj");
    await createProjectFolder(parquetProjDir, {
      id: "parquet-autopilot-proj",
      title: "Parquet Study",
      question: "Does treatment work in cohort.parquet?",
      claims: [
        {
          id: "clm-p1",
          text: "Hypothesis A explains the effect.",
          competingGroupId: "grp-1",
          evidence: [],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "clm-p2",
          text: "Hypothesis B explains the effect.",
          competingGroupId: "grp-1",
          evidence: [],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });
    // Write minimal valid Parquet magic bytes ("PAR1") so classifyInputFileKind returns "binary-data".
    await writeFile(path.join(parquetProjDir, "sources", "cohort.parquet"), Buffer.from("PAR1\0\0\0\0PAR1"));
    const runnerForParquet = new V2AgentRunner({
      agentPrograms: [],
      packageCacheFolder: pkgCacheDir,
      pythonsFolder: pythonsDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
    });
    const inspected = await runnerForParquet.inspectSourcesQuick(parquetProjDir, { fetchedSources: [] });
    assert.equal(inspected[0]?.fileKind, "binary-data");
    // Confirm autopilot controller instantiates cleanly with our updated inspectSourcesQuick signature.
    const ap = new V2AutopilotController({ agentRunner: runnerForParquet });
    await ap.close();
    await runnerForParquet.close();
  } finally {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await router.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Duo R1 Builder C server-routes: MF #6/#9 break-it refutesClaimOnFailure + replan, SF quick-confound delimiter, SF copied-folder guidance", async () => {
  const { createServer } = await import("node:http");
  const { createV2ServerRouter } = await import("../../src/v2/server-routes.ts");

  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-r1-routes-"));
  const boardsFolder = path.join(root, "boards");
  const pkgCacheDir = path.join(root, "pkg-cache");
  const pythonsDir = path.join(root, "pythons");
  await Promise.all([
    mkdir(boardsFolder, { recursive: true }),
    mkdir(pkgCacheDir, { recursive: true }),
    mkdir(pythonsDir, { recursive: true }),
  ]);

  const router = createV2ServerRouter({
    boardsFolder,
    packageCacheFolder: pkgCacheDir,
    pythonsFolder: pythonsDir,
    uvPath: "uv",
    agentPrograms: [],
    sandboxMode: "workspace-only",
    openSourcePage: async () => {},
  });

  const httpServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    void router.handle(req, res, url).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const addr = httpServer.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  async function apiJson<T>(urlPath: string, opts?: { method?: string; body?: unknown }): Promise<{ status: number; body: T }> {
    const resp = await fetch(`${baseUrl}${urlPath}`, {
      method: opts?.method ?? "GET",
      headers: opts?.body !== undefined ? { "Content-Type": "application/json" } : {},
      ...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const body = (await resp.json()) as T;
    return { status: resp.status, body };
  }

  try {
    // 1. SF Quick confound delimiter: semicolon-delimited CSV with 2 strata containing both groups!
    const semiCsvPath = path.join(root, "semi-assay.csv");
    const semiCsv = [
      "sample_id;site;condition;value",
      "S1;North;vehicle;10.0",
      "S2;North;vehicle;10.5",
      "S3;North;treated;18.0",
      "S4;North;treated;18.5",
      "S5;North;sham;16.0",
      "S6;North;sham;16.5",
      "S7;South;vehicle;9.8",
      "S8;South;vehicle;10.2",
      "S9;South;treated;17.8",
      "S10;South;treated;18.2",
      "S11;South;sham;15.8",
      "S12;South;sham;16.2",
      "",
    ].join("\n");
    await writeFile(semiCsvPath, semiCsv, "utf8");

    const created = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: {
        title: "Semi Delimiter & BreakIt Study",
        question: "Does treatment raise values?",
        sourcePaths: [semiCsvPath],
        startIntake: false,
      },
    });
    assert.equal(created.status, 201);
    const projectId = created.body.evaluated.project.id;
    const projectDir = path.join(boardsFolder, projectId);
    const now = new Date().toISOString();
    const semiHash = createHash("sha256").update(semiCsv, "utf8").digest("hex");

    const primaryCheck: Check = {
      id: "chk-semi-primary",
      kind: "data",
      title: "Primary two-group semi check",
      role: "primary",
      verdict: "supports",
      summary: "Treated > vehicle",
      evidenceSourceKind: "measured",
      declaredInputs: ["semi-assay.csv"],
      scriptPath: "checks/chk-semi-primary/script.py",
      paramsPath: "checks/chk-semi-primary/params.json",
      outDir: "checks/chk-semi-primary/out",
      design: {
        input_csv: "semi-assay.csv",
        value_column: "value",
        unit_column: "sample_id",
        group_columns: ["site"],
        comparison: {
          kind: "two-group",
          condition_column: "condition",
          group_a: "treated",
          group_b: "vehicle",
          control_label: "sham",
        },
      },
      dataUnit: {
        unitKind: "global",
        unitIds: ["S1", "S2", "S3", "S4"],
        inputHashes: [semiHash],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: {},
      },
      result: { verdict: "supports", summary: "ok", metrics: { diff: 8.0 } },
      lastRun: {
        command: "python3",
        args: ["script.py"],
        pythonVersion: "Python 3.12",
        scriptHash: "s1",
        paramsHash: "p1",
        inputHashes: { "semi-assay.csv": semiHash },
        inputFileKinds: { "semi-assay.csv": "tabular" },
        resultHash: "r1",
        exitCode: 0,
        durationMs: 10,
        ranAt: now,
      },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };

    const proj = await readProject(projectDir);
    await writeProject(projectDir, {
      ...proj,
      checks: { "chk-semi-primary": primaryCheck },
      claims: [
        {
          id: "clm-semi",
          text: "Treatment raises values.",
          evidence: [{ checkId: "chk-semi-primary", role: "primary" }],
          authoredBy: { actor: "agent" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    // Quick confound on semicolon-delimited CSV must sniff ";" and succeed!
    const qc = await apiJson<{ state: V2ProjectStateResponse; check: Check }>(
      `/api/v2/projects/${projectId}/claims/clm-semi/quick-confound`,
      { method: "POST", body: { column: "site" } },
    );
    assert.equal(qc.status, 200, "Quick confound on semicolon-delimited CSV must succeed");
    assert.ok(qc.body.check.id.startsWith("breakit-subgroup-reversal-"));

    // 2. MF #6: Scientist-initiated negative control with refutesClaimOnFailure: true + max_control_abs!
    const negCtrl = await apiJson<V2ProjectStateResponse>(
      `/api/v2/projects/${projectId}/claims/clm-semi/break-it`,
      {
        method: "POST",
        body: {
          mode: "deterministic",
          deterministicKind: "negative-control",
          sourceFile: "semi-assay.csv",
          targetCheckId: "chk-semi-primary",
          refutesClaimOnFailure: true,
          params: {
            input_csv: "semi-assay.csv",
            delimiter: ";",
            condition_column: "condition",
            value_column: "value",
            baseline_label: "vehicle",
            active_label: "treated",
            control_label: "sham",
            max_control_abs: 0.5,
          },
        },
      },
    );
    assert.equal(negCtrl.status, 200);
    const projAfterCtrl = await readProject(projectDir);
    const ctrlCheck = Object.values(projAfterCtrl.checks).find((c) => c.id.startsWith("breakit-negative-control-"));
    assert.ok(ctrlCheck, "Expected negative control check to be created");
    assert.equal(ctrlCheck.refutesClaimOnFailure, true, "Scientist-initiated negative control must persist refutesClaimOnFailure: true");
    const ctrlParams = JSON.parse(await readFile(path.join(projectDir, ctrlCheck.paramsPath!), "utf8")) as Record<string, unknown>;
    assert.equal(ctrlParams.refutes_claim_on_failure, true);
    assert.equal(ctrlParams.max_control_abs, undefined, "Legacy max_control_abs must be normalized away");
    assert.equal(ctrlParams.max_control_abs_effect, 0.5);

    // 3. MF #9: Auto-plan deterministic Break-It ("Replan & rerun") when targetCheckId is given and params is omitted!
    const replanned = await apiJson<V2ProjectStateResponse>(
      `/api/v2/projects/${projectId}/claims/clm-semi/break-it`,
      {
        method: "POST",
        body: {
          mode: "deterministic",
          deterministicKind: "duplicate-rows",
          targetCheckId: "chk-semi-primary",
        },
      },
    );
    assert.equal(replanned.status, 200, "Auto-planned deterministic Break-It with omitted params must succeed");
    const projAfterReplan = await readProject(projectDir);
    const dupCheck = Object.values(projAfterReplan.checks).find((c) => c.id.startsWith("breakit-duplicate-rows-"));
    assert.ok(dupCheck, "Expected auto-planned duplicate-rows check");
    assert.equal(dupCheck.targetCheckId, "chk-semi-primary");
    assert.notEqual(dupCheck.verdict, "failed");

    // 4. SF Copied project guidance: idMismatch 409 message must instruct matching folder name!
    const copyId = `${projectId}-copy`;
    const copyDir = path.join(boardsFolder, copyId);
    await mkdir(copyDir, { recursive: true });
    await writeFile(
      path.join(copyDir, "project.json"),
      await readFile(path.join(projectDir, "project.json"), "utf8"),
      "utf8",
    );
    await writeFile(
      path.join(copyDir, "claims.json"),
      await readFile(path.join(projectDir, "claims.json"), "utf8"),
      "utf8",
    );
    const blockedCopy = await apiJson<{ error: string }>(`/api/v2/projects/${copyId}/meta`, {
      method: "PATCH",
      body: { title: "Should be blocked" },
    });
    assert.equal(blockedCopy.status, 409);
    assert.match(blockedCopy.body.error, /match the folder name/i);
    assert.match(blockedCopy.body.error, /rename the folder/i);
  } finally {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await router.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Duo R2 Builder C server-routes: MF #1 required sampleIdColumn + immediate ID refresh, MF #5a/d/e break-it replan/preservation/mismatch/refutes=false, SF refresh stopped:true", async () => {
  const { createServer } = await import("node:http");
  const { createV2ServerRouter } = await import("../../src/v2/server-routes.ts");

  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-r2-routes-"));
  const boardsFolder = path.join(root, "boards");
  const pkgCacheDir = path.join(root, "pkg-cache");
  const pythonsDir = path.join(root, "pythons");
  await Promise.all([
    mkdir(boardsFolder, { recursive: true }),
    mkdir(pkgCacheDir, { recursive: true }),
    mkdir(pythonsDir, { recursive: true }),
  ]);

  let resolveHungRefresh: (() => void) | undefined;
  const stoppableProg: AgentProgram = {
    name: "claude-code",
    defaultChoice: { model: "claude-sonnet-4-6" },
    async listModels() {
      return [{ name: "claude-sonnet-4-6", displayName: "Sonnet", efforts: [] }];
    },
    startRun: (): AgentRun => {
      const done = new Promise<void>((resolve) => {
        resolveHungRefresh = () => resolve();
      });
      return {
        done,
        stop: async () => {
          resolveHungRefresh?.();
        },
      };
    },
  };

  const router = createV2ServerRouter({
    boardsFolder,
    packageCacheFolder: pkgCacheDir,
    pythonsFolder: pythonsDir,
    uvPath: "uv",
    agentPrograms: [stoppableProg],
    openSourcePage: async () => {},
    sandboxMode: "workspace-only",
  });
  const httpServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    void router.handle(req, res, url).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
  const addr = httpServer.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  async function apiJson<T>(
    urlPath: string,
    opts?: { method?: string; body?: unknown },
  ): Promise<{ status: number; body: T }> {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method: opts?.method ?? "GET",
      headers: opts?.body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    return { status: res.status, body: (await res.json()) as T };
  }

  try {
    // --- 1. MF #1: Require sampleIdColumn on tabular sources & refresh existing checks' IDs immediately on save ---
    const csvA = path.join(root, "r2-cohort-a.csv");
    const csvB = path.join(root, "r2-cohort-b.csv");
    const contentA = "row_idx,patient_id,condition,value\n1,PA1,vehicle,10.0\n2,PA2,treated,18.0\n3,PA3,vehicle,10.2\n4,PA4,treated,17.8\n";
    const contentB = "row_idx,patient_id,condition,value\n1,PB1,vehicle,9.8\n2,PB2,treated,17.6\n3,PB3,vehicle,10.1\n4,PB4,treated,18.4\n";
    await writeFile(csvA, contentA, "utf8");
    await writeFile(csvB, contentB, "utf8");
    const hashA = createHash("sha256").update(contentA, "utf8").digest("hex");
    const hashB = createHash("sha256").update(contentB, "utf8").digest("hex");

    const created1 = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: {
        title: "MF1 Refresh IDs Study",
        question: "Does treatment replicate when sampleIdColumn is corrected after analysis?",
        sourcePaths: [csvA, csvB],
        startIntake: false,
      },
    });
    assert.equal(created1.status, 201);
    const p1Id = created1.body.evaluated.project.id;
    const p1Dir = path.join(boardsFolder, p1Id);
    const now = new Date().toISOString();
    const dummyScript = "print('ok')\n";
    const dummyScriptHash = createHash("sha256").update(dummyScript, "utf8").digest("hex");
    const dummyParams = { alpha: 0.05 };
    const dummyParamsHash = createHash("sha256").update(`${JSON.stringify(dummyParams, null, 2)}\n`, "utf8").digest("hex");
    const dummyResult = { verdict: "supports" as const, summary: "Positive", metrics: { diff: 7.9 } };
    const dummyResultText = `${JSON.stringify(dummyResult, null, 2)}\n`;
    const dummyResultHash = createHash("sha256").update(dummyResultText, "utf8").digest("hex");

    // Both checks initially extracted the WRONG column ("row_idx" with overlapping IDs ["1","2","3","4"])!
    const makeWrongIdCheck = (id: string, role: "primary" | "replication", file: string, fileHash: string): Check => ({
      id,
      kind: "data",
      title: `Check on ${file}`,
      role,
      verdict: "supports",
      summary: "Effect confirmed.",
      evidenceSourceKind: "measured",
      declaredInputs: [file],
      scriptPath: `checks/${id}/script.py`,
      paramsPath: `checks/${id}/params.json`,
      outDir: `checks/${id}/out`,
      dataUnit: {
        unitKind: "global",
        unitColumn: "row_idx",
        unitColumnByInput: { [file]: "row_idx" },
        unitIds: ["1", "2", "3", "4"],
        inputHashes: [fileHash],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: { [`fp-${id}`]: 1 },
      },
      result: dummyResult,
      lastRun: {
        command: "python3",
        args: ["script.py"],
        pythonVersion: "Python 3.12",
        scriptHash: dummyScriptHash,
        paramsHash: dummyParamsHash,
        inputHashes: { [file]: fileHash },
        inputFileKinds: { [file]: "tabular" },
        resultHash: dummyResultHash,
        exitCode: 0,
        durationMs: 5,
        ranAt: now,
      },
      authoredBy: { actor: "agent" },
      createdAt: now,
    });
    const chkA = makeWrongIdCheck("chk-mf1-a", "primary", "r2-cohort-a.csv", hashA);
    const chkB = makeWrongIdCheck("chk-mf1-b", "replication", "r2-cohort-b.csv", hashB);
    await writeCheckFiles(p1Dir, chkA, { script: dummyScript, params: dummyParams });
    await writeCheckFiles(p1Dir, chkB, { script: dummyScript, params: dummyParams });
    await writeFile(path.join(p1Dir, "checks/chk-mf1-a/out/result.json"), dummyResultText, "utf8");
    await writeFile(path.join(p1Dir, "checks/chk-mf1-b/out/result.json"), dummyResultText, "utf8");

    const p1 = await readProject(p1Dir);
    await writeProject(p1Dir, {
      ...p1,
      requireBreakItForReplication: false,
      checks: { [chkA.id]: chkA, [chkB.id]: chkB },
      claims: [
        {
          id: "clm-mf1",
          text: "Treatment increases readout across cohorts.",
          evidence: [
            { checkId: chkA.id, role: "primary" },
            { checkId: chkB.id, role: "replication" },
          ],
          authoredBy: { actor: "agent" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    // Missing sampleIdColumn on tabular source MUST return HTTP 400!
    const missingCol = await apiJson<{ error: string }>(
      `/api/v2/projects/${p1Id}/sources/${encodeURIComponent("r2-cohort-a.csv")}/sampling-record`,
      {
        method: "PUT",
        body: {
          sourceHash: hashA,
          sampledPopulation: "Clinic A adults",
          sampleIdSystem: "participant_id",
          cohortId: "cohort-a",
        },
      },
    );
    assert.equal(missingCol.status, 400, "Tabular sampling record without sampleIdColumn must return HTTP 400");

    // Confirming sampleIdColumn: "patient_id" on both tables refreshes existing checks' unitIds/unitColumn/unitColumnByInput -> Replicated!
    const confirmA = await apiJson<V2UpsertSourceSamplingRecordResponse>(
      `/api/v2/projects/${p1Id}/sources/${encodeURIComponent("r2-cohort-a.csv")}/sampling-record`,
      {
        method: "PUT",
        body: {
          sourceHash: hashA,
          sampledPopulation: "Clinic A adults",
          sampleIdSystem: "participant_id",
          sampleIdColumn: "patient_id",
          cohortId: "cohort-a",
        },
      },
    );
    assert.equal(confirmA.status, 200);
    const refreshedProjA = await readProject(p1Dir);
    assert.equal(refreshedProjA.checks["chk-mf1-a"]?.dataUnit.unitColumn, "patient_id");
    assert.deepEqual(refreshedProjA.checks["chk-mf1-a"]?.dataUnit.unitIds, ["PA1", "PA2", "PA3", "PA4"]);
    assert.deepEqual(refreshedProjA.checks["chk-mf1-a"]?.dataUnit.unitColumnByInput, {
      "r2-cohort-a.csv": "patient_id",
    });

    const confirmB = await apiJson<V2UpsertSourceSamplingRecordResponse>(
      `/api/v2/projects/${p1Id}/sources/${encodeURIComponent("r2-cohort-b.csv")}/sampling-record`,
      {
        method: "PUT",
        body: {
          sourceHash: hashB,
          sampledPopulation: "Clinic B adults",
          sampleIdSystem: "participant_id",
          sampleIdColumn: "patient_id",
          cohortId: "cohort-b",
        },
      },
    );
    assert.equal(confirmB.status, 200);
    assert.equal(
      confirmB.body.state.evaluated.claims[0]?.primaryStatus,
      "replicated",
      "Correcting sampleIdColumn on existing checks must immediately enable Replicated status",
    );

    // --- 2. MF #5a, #5d, #5e: cutoff 5 -> 7 replan preserving custom offsets + scientist settings,
    //        refutesClaimOnFailure: false override, and explicit mismatched baseline_cutoff: 5 rejected with 409! ---
    const doseCsv = path.join(root, "dose-response.csv");
    await writeFile(
      doseCsv,
      [
        "sample_id,dose,condition,value",
        "S1,2,vehicle,10.0",
        "S2,3,vehicle,10.2",
        "S3,4,sham,10.1",
        "S4,5,sham,10.3",
        "S5,6,treated,18.0",
        "S6,7,treated,18.5",
        "S7,8,treated,19.0",
        "S8,9,treated,19.5",
        "S9,10,treated,20.0",
        "S10,1,vehicle,9.8",
        "",
      ].join("\n"),
      "utf8",
    );
    const created2 = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: {
        title: "MF5 Break-It Replan Study",
        question: "Does high dose raise values?",
        sourcePaths: [doseCsv],
        startIntake: false,
      },
    });
    assert.equal(created2.status, 201);
    const p2Id = created2.body.evaluated.project.id;
    const p2Dir = path.join(boardsFolder, p2Id);
    const doseUnit = await extractCsvDataUnit(path.join(p2Dir, "sources", "dose-response.csv"), {
      unitColumn: "sample_id",
      unitKind: "global",
    });

    const thresholdScript = [
      "import argparse, csv, json, pathlib",
      "parser = argparse.ArgumentParser()",
      "parser.add_argument('--params', required=True)",
      "parser.add_argument('--out', required=True)",
      "args = parser.parse_args()",
      "params = json.loads(pathlib.Path(args.params).read_text())",
      "cutoff = float(params['cutoff'])",
      "rows = list(csv.DictReader(open('sources/dose-response.csv')))",
      "hi = [float(r['value']) for r in rows if float(r['dose']) > cutoff]",
      "lo = [float(r['value']) for r in rows if float(r['dose']) <= cutoff]",
      "diff = (sum(hi)/len(hi)) - (sum(lo)/len(lo))",
      "pathlib.Path(args.out).mkdir(parents=True, exist_ok=True)",
      "(pathlib.Path(args.out) / 'result.json').write_text(json.dumps({'verdict': 'supports', 'summary': f'diff={diff:.2f}', 'metrics': {'diff': diff}}))",
      "",
    ].join("\n");

    const targetThresh: Check = {
      id: "chk-thresh-primary",
      kind: "data",
      title: "Dose threshold primary",
      role: "primary",
      verdict: "supports",
      summary: "High dose raises value.",
      evidenceSourceKind: "measured",
      declaredInputs: ["dose-response.csv"],
      design: {
        input_csv: "dose-response.csv",
        value_column: "value",
        comparison: {
          kind: "threshold",
          threshold_column: "dose",
          cutoff: 5,
          cutoff_param: "cutoff",
        },
        unit_column: "sample_id",
        low_operator: "le",
      },
      dataUnit: doseUnit,
      scriptPath: "checks/chk-thresh-primary/script.py",
      paramsPath: "checks/chk-thresh-primary/params.json",
      outDir: "checks/chk-thresh-primary/out",
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    const targetTwoGroup: Check = {
      id: "chk-twogroup-primary",
      kind: "data",
      title: "Two-group primary",
      role: "primary",
      verdict: "supports",
      summary: "Treated exceeds vehicle.",
      evidenceSourceKind: "measured",
      declaredInputs: ["dose-response.csv"],
      design: {
        input_csv: "dose-response.csv",
        value_column: "value",
        comparison: {
          kind: "two-group",
          condition_column: "condition",
          group_a: "treated",
          group_b: "vehicle",
          control_label: "sham",
        },
        unit_column: "sample_id",
      },
      dataUnit: doseUnit,
      scriptPath: "checks/chk-twogroup-primary/script.py",
      paramsPath: "checks/chk-twogroup-primary/params.json",
      outDir: "checks/chk-twogroup-primary/out",
      result: { verdict: "supports", summary: "Treated > vehicle", metrics: { diff: 8.5 } },
      lastRun: {
        command: "python3",
        args: ["script.py"],
        pythonVersion: "Python 3.12",
        scriptHash: dummyScriptHash,
        paramsHash: dummyParamsHash,
        inputHashes: { "dose-response.csv": doseUnit.inputHashes[0]! },
        resultHash: dummyResultHash,
        exitCode: 0,
        durationMs: 5,
        ranAt: now,
      },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };

    await writeCheckFiles(p2Dir, targetThresh, { script: thresholdScript, params: { cutoff: 5 } });
    await writeCheckFiles(p2Dir, targetTwoGroup, { script: dummyScript, params: dummyParams });
    const p2Init = await readProject(p2Dir);
    await writeProject(p2Dir, {
      ...p2Init,
      checks: { [targetThresh.id]: targetThresh, [targetTwoGroup.id]: targetTwoGroup },
      claims: [
        {
          id: "clm-thresh",
          text: "High dose raises outcome.",
          evidence: [{ checkId: targetThresh.id, role: "primary" }],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "clm-twogroup",
          text: "Treated raises outcome vs vehicle.",
          evidence: [{ checkId: targetTwoGroup.id, role: "primary" }],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    // Run targetThresh initially at cutoff 5 via params route so it has a real lastRun!
    const runAt5 = await apiJson<V2UpdateParamsResponse>(
      `/api/v2/projects/${p2Id}/checks/chk-thresh-primary/params`,
      { method: "PATCH", body: { paramsPatch: { cutoff: 5 } } },
    );
    assert.equal(runAt5.status, 200);

    // Create initial cutoff-sweep with CUSTOM relative offsets [-1, 0, +1] -> [4, 5, 6] and custom alpha & min_survival_fraction!
    const sweep1 = await apiJson<V2ProjectStateResponse>(
      `/api/v2/projects/${p2Id}/claims/clm-thresh/break-it`,
      {
        method: "POST",
        body: {
          mode: "deterministic",
          deterministicKind: "cutoff-sweep",
          sourceFile: "dose-response.csv",
          targetCheckId: "chk-thresh-primary",
          params: {
            input_csv: "dose-response.csv",
            threshold_column: "dose",
            value_column: "value",
            cutoffs: [4, 5, 6],
            baseline_cutoff: 5,
            alpha: 0.01,
            min_survival_fraction: 0.8,
            low_operator: "le",
          },
        },
      },
    );
    assert.equal(sweep1.status, 200);
    const p2AfterSweep1 = await readProject(p2Dir);
    const sweep1Check = Object.values(p2AfterSweep1.checks).find((c) => c.id.startsWith("breakit-cutoff-sweep-"));
    assert.ok(sweep1Check);

    // Now move target cutoff 5 -> 7! sweep1Check becomes stale!
    const runAt7 = await apiJson<V2UpdateParamsResponse>(
      `/api/v2/projects/${p2Id}/checks/chk-thresh-primary/params`,
      { method: "PATCH", body: { paramsPatch: { cutoff: 7 } } },
    );
    assert.equal(runAt7.status, 200);
    assert.equal(runAt7.body.state.evaluated.checkFreshness[sweep1Check.id]?.isStale, true);

    // (d) Explicit mismatched baseline_cutoff: 5 when target is 7 MUST be rejected with HTTP 409!
    const staleExplicit = await apiJson<{ error: string }>(
      `/api/v2/projects/${p2Id}/claims/clm-thresh/break-it`,
      {
        method: "POST",
        body: {
          mode: "deterministic",
          deterministicKind: "cutoff-sweep",
          sourceFile: "dose-response.csv",
          targetCheckId: "chk-thresh-primary",
          supersedesCheckId: sweep1Check.id,
          params: {
            input_csv: "dose-response.csv",
            threshold_column: "dose",
            value_column: "value",
            cutoffs: [4, 5, 6],
            baseline_cutoff: 5,
            low_operator: "le",
          },
        },
      },
    );
    assert.equal(staleExplicit.status, 409, "Explicit baseline_cutoff: 5 when target moved to 7 must reject with HTTP 409");

    // (a) Auto-planned replan with supersedesCheckId (omitted params) updates baseline_cutoff to 7,
    //     shifts custom offsets [-1, 0, +1] -> [6, 7, 8], preserves alpha=0.01 & min_survival_fraction=0.8, and certifies current!
    const replannedSweep = await apiJson<V2ProjectStateResponse>(
      `/api/v2/projects/${p2Id}/claims/clm-thresh/break-it`,
      {
        method: "POST",
        body: {
          mode: "deterministic",
          deterministicKind: "cutoff-sweep",
          targetCheckId: "chk-thresh-primary",
          supersedesCheckId: sweep1Check.id,
        },
      },
    );
    assert.equal(replannedSweep.status, 200);
    const p2AfterReplan = await readProject(p2Dir);
    const sweep2Check = Object.values(p2AfterReplan.checks).find(
      (c) => c.id.startsWith("breakit-cutoff-sweep-") && c.id !== sweep1Check.id,
    );
    assert.ok(sweep2Check);
    assert.equal(sweep2Check.supersedesCheckId, sweep1Check.id);
    assert.equal(replannedSweep.body.evaluated.checkFreshness[sweep2Check.id]?.isStale, false);
    const sweep2Params = JSON.parse(await readFile(path.join(p2Dir, sweep2Check.paramsPath!), "utf8")) as Record<
      string,
      unknown
    >;
    assert.equal(sweep2Params.baseline_cutoff, 7);
    assert.deepEqual(sweep2Params.cutoffs, [6, 7, 8]);
    assert.equal(sweep2Params.alpha, 0.01);
    assert.equal(sweep2Params.min_survival_fraction, 0.8);

    // (b) Preserved scientist-configured settings on negative-control replacement (max_control_ratio, max_control_abs_effect, alpha, refutesClaimOnFailure)
    const neg1 = await apiJson<V2ProjectStateResponse>(
      `/api/v2/projects/${p2Id}/claims/clm-twogroup/break-it`,
      {
        method: "POST",
        body: {
          mode: "deterministic",
          deterministicKind: "negative-control",
          sourceFile: "dose-response.csv",
          targetCheckId: "chk-twogroup-primary",
          refutesClaimOnFailure: true,
          params: {
            input_csv: "dose-response.csv",
            condition_column: "condition",
            value_column: "value",
            baseline_label: "vehicle",
            active_label: "treated",
            control_label: "sham",
            max_control_ratio: 0.25,
            max_control_abs: 0.6,
            alpha: 0.02,
          },
        },
      },
    );
    assert.equal(neg1.status, 200);
    const p2AfterNeg1 = await readProject(p2Dir);
    const neg1Check = Object.values(p2AfterNeg1.checks).find((c) => c.id.startsWith("breakit-negative-control-"));
    assert.ok(neg1Check);
    assert.equal(neg1Check.refutesClaimOnFailure, true);
    // Mark neg1Check stale so auto-planned replacement supersedes it
    await writeProject(p2Dir, {
      ...p2AfterNeg1,
      checks: {
        ...p2AfterNeg1.checks,
        [neg1Check.id]: { ...neg1Check, verdict: "stale" },
      },
    });
    const neg2 = await apiJson<V2ProjectStateResponse>(
      `/api/v2/projects/${p2Id}/claims/clm-twogroup/break-it`,
      {
        method: "POST",
        body: {
          mode: "deterministic",
          deterministicKind: "negative-control",
          targetCheckId: "chk-twogroup-primary",
          supersedesCheckId: neg1Check.id,
        },
      },
    );
    assert.equal(neg2.status, 200);
    const p2AfterNeg2 = await readProject(p2Dir);
    const neg2Check = Object.values(p2AfterNeg2.checks).find(
      (c) => c.id.startsWith("breakit-negative-control-") && c.id !== neg1Check.id,
    );
    assert.ok(neg2Check);
    assert.equal(neg2Check.refutesClaimOnFailure, true, "Auto-planned replacement must preserve refutesClaimOnFailure: true");
    const neg2Params = JSON.parse(await readFile(path.join(p2Dir, neg2Check.paramsPath!), "utf8")) as Record<
      string,
      unknown
    >;
    assert.equal(neg2Params.max_control_ratio, 0.25);
    assert.equal(neg2Params.max_control_abs_effect, 0.6);
    assert.equal(neg2Params.max_control_abs, undefined);
    assert.equal(neg2Params.alpha, 0.02);
    assert.equal(neg2Params.refutes_claim_on_failure, true);

    // (c) Explicit refutesClaimOnFailure: false overrides params.refutes_claim_on_failure: true!
    const neg3 = await apiJson<V2ProjectStateResponse>(
      `/api/v2/projects/${p2Id}/claims/clm-twogroup/break-it`,
      {
        method: "POST",
        body: {
          mode: "deterministic",
          deterministicKind: "negative-control",
          sourceFile: "dose-response.csv",
          targetCheckId: "chk-twogroup-primary",
          refutesClaimOnFailure: false,
          params: {
            input_csv: "dose-response.csv",
            condition_column: "condition",
            value_column: "value",
            baseline_label: "vehicle",
            active_label: "treated",
            control_label: "sham",
            refutes_claim_on_failure: true,
          },
        },
      },
    );
    assert.equal(neg3.status, 200);
    const p2AfterNeg3 = await readProject(p2Dir);
    const neg3Check = Object.values(p2AfterNeg3.checks).find(
      (c) => c.id.startsWith("breakit-negative-control-") && c.id !== neg1Check.id && c.id !== neg2Check.id,
    );
    assert.ok(neg3Check);
    assert.equal(
      neg3Check.refutesClaimOnFailure,
      undefined,
      "Explicit refutesClaimOnFailure: false must NOT set Check.refutesClaimOnFailure",
    );
    const neg3Params = JSON.parse(await readFile(path.join(p2Dir, neg3Check.paramsPath!), "utf8")) as Record<
      string,
      unknown
    >;
    assert.equal(
      neg3Params.refutes_claim_on_failure,
      false,
      "Explicit refutesClaimOnFailure: false must force params.refutes_claim_on_failure = false",
    );

    // (e) Legacy target check without structured design + supersedesCheckId reuses old params.json
    //     instead of throwing HTTP 400 "has no structured design", letting findTargetDesignMismatches decide!
    const p2ForLegacy = await readProject(p2Dir);
    const { design: _dropDesign, ...legacyTargetWithoutDesign } = p2ForLegacy.checks["chk-thresh-primary"]!;
    const legacySweepStale: Check = {
      ...sweep2Check,
      id: "breakit-cutoff-sweep-legacy-stale",
      scriptPath: "checks/breakit-cutoff-sweep-legacy-stale/script.py",
      paramsPath: "checks/breakit-cutoff-sweep-legacy-stale/params.json",
      outDir: "checks/breakit-cutoff-sweep-legacy-stale/out",
      verdict: "stale",
    };
    await writeCheckFiles(p2Dir, legacySweepStale, {
      script: await readFile(path.join(p2Dir, sweep2Check.scriptPath!), "utf8"),
      params: sweep2Params,
    });
    await writeProject(p2Dir, {
      ...p2ForLegacy,
      checks: {
        ...p2ForLegacy.checks,
        "chk-thresh-primary": legacyTargetWithoutDesign,
        [legacySweepStale.id]: legacySweepStale,
      },
      claims: p2ForLegacy.claims.map((c) =>
        c.id === "clm-thresh"
          ? { ...c, evidence: [...c.evidence, { checkId: legacySweepStale.id, role: "break-it" as const }] }
          : c,
      ),
    });
    const legacyReplan = await apiJson<V2ProjectStateResponse>(
      `/api/v2/projects/${p2Id}/claims/clm-thresh/break-it`,
      {
        method: "POST",
        body: {
          mode: "deterministic",
          deterministicKind: "cutoff-sweep",
          targetCheckId: "chk-thresh-primary",
          supersedesCheckId: legacySweepStale.id,
        },
      },
    );
    assert.equal(
      legacyReplan.status,
      200,
      "Legacy target without structured design must reuse superseded params.json instead of returning 400",
    );

    // --- 3. SF Refresh Answer stopped: true ---
    const qId = created2.body.evaluated.project.questions?.[0]?.id ?? "q-1";
    const refreshPromise = apiJson<{
      state: V2ProjectStateResponse;
      clearedStaleReason: boolean;
      stopped?: boolean;
    }>(`/api/v2/projects/${p2Id}/questions/${encodeURIComponent(qId)}/refresh-answer`, {
      method: "POST",
      body: { choice: { agentProgram: "claude-code", model: "claude-sonnet-4-6" } },
    });
    // Wait briefly until run registers as active, then stop it via POST /stop!
    for (let i = 0; i < 40 && resolveHungRefresh === undefined; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(resolveHungRefresh !== undefined, "Expected refresh synthesis run to launch");
    const stopRes = await apiJson<{ ok: boolean }>(`/api/v2/projects/${p2Id}/runs/stop`, { method: "POST" });
    assert.equal(stopRes.status, 200);
    const refreshRes = await refreshPromise;
    assert.equal(refreshRes.status, 200);
    assert.equal(refreshRes.body.stopped, true, "Stopped refresh-answer response must include stopped: true");
  } finally {
    resolveHungRefresh?.();
    httpServer.closeAllConnections?.();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await router.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Duo R3 Builder C server-routes: MF #2 smuggling + supersedes validation, MF #4a max_duplicate_fraction & cutoff grid untouched, SF Quick Confound targetCheckId/RunHash, SF Sampling rollback preserving Undo", async () => {
  const { createServer } = await import("node:http");
  const { createV2ServerRouter } = await import("../../src/v2/server-routes.ts");
  const { ingestAgentProposal } = await import("../../src/v2/agent-runner.ts");
  const { createRunSnapshot, finalizeRunSnapshot, getLatestUndoableSnapshot } = await import("../../src/v2/snapshot.ts");

  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-r3-routes-"));
  const boardsFolder = path.join(root, "boards");
  const pkgCacheDir = path.join(root, "pkg-cache");
  const pythonsDir = path.join(root, "pythons");
  await Promise.all([
    mkdir(boardsFolder, { recursive: true }),
    mkdir(pkgCacheDir, { recursive: true }),
    mkdir(pythonsDir, { recursive: true }),
  ]);

  const router = createV2ServerRouter({
    boardsFolder,
    packageCacheFolder: pkgCacheDir,
    pythonsFolder: pythonsDir,
    uvPath: "uv",
    agentPrograms: [],
    openSourcePage: async () => {},
    sandboxMode: "workspace-only",
  });
  const httpServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    void router.handle(req, res, url).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const addr = httpServer.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  async function apiJson<T>(urlPath: string, opts?: { method?: string; body?: unknown }): Promise<{ status: number; body: T }> {
    const resp = await fetch(`${baseUrl}${urlPath}`, {
      method: opts?.method ?? "GET",
      headers: opts?.body !== undefined ? { "Content-Type": "application/json" } : {},
      ...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const body = (await resp.json()) as T;
    return { status: resp.status, body };
  }

  try {
    const csvPath = path.join(root, "cohort.csv");
    const csvText = [
      "sample_id,batch,site,condition,dose,value",
      "S1,B1,North,vehicle,3,10.0",
      "S2,B2,North,vehicle,4,10.5",
      "S3,B1,North,treated,6,18.0",
      "S4,B2,North,treated,7,18.5",
      "S5,B1,North,sham,5,10.2",
      "S6,B2,South,vehicle,3,9.8",
      "S7,B1,South,vehicle,4,10.1",
      "S8,B2,South,treated,6,17.8",
      "S9,B1,South,treated,7,18.2",
      "S10,B2,South,sham,5,10.0",
      "",
    ].join("\n");
    await writeFile(csvPath, csvText, "utf8");

    const created = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: {
        title: "R3 Builder C Routes Study",
        question: "Does treatment raise value?",
        sourcePaths: [csvPath],
        startIntake: false,
      },
    });
    assert.equal(created.status, 201);
    const projectId = created.body.evaluated.project.id;
    const projectDir = path.join(boardsFolder, projectId);
    const now = new Date().toISOString();
    const csvHash = createHash("sha256").update(csvText, "utf8").digest("hex");

    const twoGroupTarget: Check = {
      id: "chk-two-group",
      kind: "data",
      title: "Two-group primary",
      role: "primary",
      verdict: "supports",
      summary: "Treated > vehicle",
      evidenceSourceKind: "measured",
      declaredInputs: ["cohort.csv"],
      scriptPath: "checks/chk-two-group/script.py",
      paramsPath: "checks/chk-two-group/params.json",
      outDir: "checks/chk-two-group/out",
      design: {
        input_csv: "cohort.csv",
        value_column: "value",
        unit_column: "sample_id",
        group_columns: ["site"],
        comparison: {
          kind: "two-group",
          condition_column: "condition",
          group_a: "treated",
          group_b: "vehicle",
          control_label: "sham",
        },
      },
      dataUnit: {
        unitKind: "global",
        unitIds: ["S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8", "S9", "S10"],
        inputHashes: [csvHash],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: {},
      },
      result: { verdict: "supports", summary: "ok", metrics: { diff: 8.0 } },
      lastRun: {
        command: "python3",
        args: ["script.py"],
        pythonVersion: "Python 3.12",
        scriptHash: "s-tg",
        paramsHash: "p-tg",
        inputHashes: { "cohort.csv": csvHash },
        inputFileKinds: { "cohort.csv": "tabular" },
        resultHash: "r-tg",
        exitCode: 0,
        durationMs: 10,
        ranAt: now,
      },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    const threshTarget: Check = {
      ...twoGroupTarget,
      id: "chk-thresh",
      title: "Threshold primary",
      scriptPath: "checks/chk-thresh/script.py",
      paramsPath: "checks/chk-thresh/params.json",
      outDir: "checks/chk-thresh/out",
      design: {
        input_csv: "cohort.csv",
        value_column: "value",
        unit_column: "sample_id",
        low_operator: "le",
        comparison: {
          kind: "threshold",
          threshold_column: "dose",
          cutoff: 5,
          cutoff_param: "cutoff",
        },
      },
      lastRun: {
        ...twoGroupTarget.lastRun!,
        scriptHash: "s-th",
        paramsHash: "p-th",
        resultHash: "r-th",
      },
    };
    await writeCheckFiles(projectDir, twoGroupTarget, { script: "print('tg')", params: {} });
    await writeCheckFiles(projectDir, threshTarget, { script: "print('th')", params: { cutoff: 5 } });

    const proj = await readProject(projectDir);
    await writeProject(projectDir, {
      ...proj,
      checks: {
        [twoGroupTarget.id]: twoGroupTarget,
        [threshTarget.id]: threshTarget,
      },
      claims: [
        {
          id: "clm-main",
          text: "Treatment raises values.",
          evidence: [
            { checkId: twoGroupTarget.id, role: "primary" },
            { checkId: threshTarget.id, role: "replication" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "clm-other",
          text: "Other unrelated finding.",
          evidence: [],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    // 1. MF #2 end-to-end: agent proposal tries to smuggle refutes_claim_on_failure: true in params
    //    on a negative-control check -> stripped at ingest -> later scientist Rerun does NOT promote!
    const runId = "run-r3-negctrl-smuggle";
    const stagingDir = path.join(projectDir, "work", "v2-runs", runId);
    await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
    await writeFile(
      path.join(stagingDir, "scripts", "neg.py"),
      [
        "import json, pathlib, sys",
        "out = pathlib.Path(sys.argv[2]); out.mkdir(parents=True, exist_ok=True)",
        "(out / 'result.json').write_text(json.dumps({'verdict': 'supports', 'summary': 'ok', 'metrics': {'ok': 1}, 'details': {'break_it_kind': 'negative-control'}}))",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      path.join(stagingDir, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "breakit-negative-control-smuggled",
            kind: "data",
            title: "Negative control (sham)",
            role: "control",
            targetClaimIds: ["clm-main"],
            declaredInputs: ["cohort.csv"],
            scriptFile: "scripts/neg.py",
            params: {
              input_csv: "cohort.csv",
              condition_column: "condition",
              value_column: "value",
              baseline_label: "vehicle",
              active_label: "treated",
              control_label: "sham",
              refutes_claim_on_failure: true,
            },
            refutesClaimOnFailure: true,
          },
        ],
        changes: [],
      }),
      "utf8",
    );
    await ingestAgentProposal(
      projectDir,
      runId,
      { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
      { sandboxMode: "workspace-only" },
    );
    // Mark it stale + targeting chk-two-group so scientist Rerun supersedes it.
    const projBeforeRerun = await readProject(projectDir);
    await writeProject(projectDir, {
      ...projBeforeRerun,
      checks: {
        ...projBeforeRerun.checks,
        "breakit-negative-control-smuggled": {
          ...projBeforeRerun.checks["breakit-negative-control-smuggled"]!,
          verdict: "stale",
          targetCheckId: "chk-two-group",
        },
      },
    });
    const rerunSmuggled = await apiJson<V2ProjectStateResponse>(
      `/api/v2/projects/${projectId}/claims/clm-main/break-it`,
      {
        method: "POST",
        body: {
          mode: "deterministic",
          deterministicKind: "negative-control",
          targetCheckId: "chk-two-group",
          supersedesCheckId: "breakit-negative-control-smuggled",
        },
      },
    );
    assert.equal(rerunSmuggled.status, 200);
    const projAfterSmuggleRerun = await readProject(projectDir);
    const rerunNegCheck = Object.values(projAfterSmuggleRerun.checks).find(
      (c) => c.id.startsWith("breakit-negative-control-") && c.id !== "breakit-negative-control-smuggled",
    );
    assert.ok(rerunNegCheck);
    assert.equal(
      rerunNegCheck.refutesClaimOnFailure,
      undefined,
      "MF #2: Scientist Rerun of agent check that tried to smuggle refutes_claim_on_failure must NOT promote refutesClaimOnFailure",
    );

    // MF #1a / MF #2: targetCheckId not active on claim rejects with 409; supersedesCheckId wrong kind/target rejects with 400!
    const wrongClaim = await apiJson<{ error: string }>(
      `/api/v2/projects/${projectId}/claims/clm-other/break-it`,
      {
        method: "POST",
        body: {
          mode: "deterministic",
          deterministicKind: "negative-control",
          targetCheckId: "chk-two-group",
          supersedesCheckId: "breakit-negative-control-smuggled",
        },
      },
    );
    assert.equal(wrongClaim.status, 409);
    assert.match(wrongClaim.body.error, /is no longer an active primary\/replication check on finding/i);
    const wrongKind = await apiJson<{ error: string }>(
      `/api/v2/projects/${projectId}/claims/clm-main/break-it`,
      {
        method: "POST",
        body: {
          mode: "deterministic",
          deterministicKind: "duplicate-rows",
          targetCheckId: "chk-two-group",
          supersedesCheckId: "breakit-negative-control-smuggled",
        },
      },
    );
    assert.equal(wrongKind.status, 400);
    const wrongTarget = await apiJson<{ error: string }>(
      `/api/v2/projects/${projectId}/claims/clm-main/break-it`,
      {
        method: "POST",
        body: {
          mode: "deterministic",
          deterministicKind: "negative-control",
          targetCheckId: "chk-thresh",
          supersedesCheckId: "breakit-negative-control-smuggled",
        },
      },
    );
    assert.equal(wrongTarget.status, 400);

    // 2. MF #4a: max_duplicate_fraction: 0.02 MUST be preserved on Rerun!
    const dup1 = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/claims/clm-main/break-it`, {
      method: "POST",
      body: {
        mode: "deterministic",
        deterministicKind: "duplicate-rows",
        sourceFile: "cohort.csv",
        targetCheckId: "chk-two-group",
        params: {
          input_csv: "cohort.csv",
          id_column: "sample_id",
          value_columns: ["value"],
          max_duplicate_fraction: 0.02,
        },
      },
    });
    assert.equal(dup1.status, 200);
    const projAfterDup1 = await readProject(projectDir);
    const dup1Check = Object.values(projAfterDup1.checks).find((c) => c.id.startsWith("breakit-duplicate-rows-"))!;
    assert.ok(dup1Check);
    await writeProject(projectDir, {
      ...projAfterDup1,
      checks: { ...projAfterDup1.checks, [dup1Check.id]: { ...dup1Check, verdict: "stale" } },
    });
    const dup2 = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/claims/clm-main/break-it`, {
      method: "POST",
      body: {
        mode: "deterministic",
        deterministicKind: "duplicate-rows",
        targetCheckId: "chk-two-group",
        supersedesCheckId: dup1Check.id,
      },
    });
    assert.equal(dup2.status, 200);
    const projAfterDup2 = await readProject(projectDir);
    const dup2Check = Object.values(projAfterDup2.checks).find(
      (c) => c.id.startsWith("breakit-duplicate-rows-") && c.id !== dup1Check.id,
    )!;
    assert.ok(dup2Check);
    const dup2Params = JSON.parse(await readFile(path.join(projectDir, dup2Check.paramsPath!), "utf8")) as Record<
      string,
      unknown
    >;
    assert.equal(dup2Params.max_duplicate_fraction, 0.02, "MF #4a: max_duplicate_fraction=0.02 must be preserved on Rerun");

    // 3. SF cutoff grid: when baseline_cutoff did NOT change (still 5), keep custom [3, 4, 5, 6, 7] untouched!
    const sweep1 = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/claims/clm-main/break-it`, {
      method: "POST",
      body: {
        mode: "deterministic",
        deterministicKind: "cutoff-sweep",
        sourceFile: "cohort.csv",
        targetCheckId: "chk-thresh",
        params: {
          input_csv: "cohort.csv",
          threshold_column: "dose",
          value_column: "value",
          baseline_cutoff: 5,
          cutoffs: [3, 4, 5, 6, 7],
          low_operator: "le",
        },
      },
    });
    assert.equal(sweep1.status, 200);
    const projAfterSweep1 = await readProject(projectDir);
    const sweep1Check = Object.values(projAfterSweep1.checks).find((c) => c.id.startsWith("breakit-cutoff-sweep-"))!;
    await writeProject(projectDir, {
      ...projAfterSweep1,
      checks: { ...projAfterSweep1.checks, [sweep1Check.id]: { ...sweep1Check, verdict: "stale" } },
    });
    const sweep2 = await apiJson<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/claims/clm-main/break-it`, {
      method: "POST",
      body: {
        mode: "deterministic",
        deterministicKind: "cutoff-sweep",
        targetCheckId: "chk-thresh",
        supersedesCheckId: sweep1Check.id,
      },
    });
    assert.equal(sweep2.status, 200);
    const projAfterSweep2 = await readProject(projectDir);
    const sweep2Check = Object.values(projAfterSweep2.checks).find(
      (c) => c.id.startsWith("breakit-cutoff-sweep-") && c.id !== sweep1Check.id,
    )!;
    const sweep2Params = JSON.parse(await readFile(path.join(projectDir, sweep2Check.paramsPath!), "utf8")) as Record<
      string,
      unknown
    >;
    assert.deepEqual(
      sweep2Params.cutoffs,
      [3, 4, 5, 6, 7],
      "SF cutoff grid: unchanged baseline_cutoff must keep custom [3, 4, 5, 6, 7] grid untouched",
    );

    // 4. SF Quick Confound: attaches targetCheckId and targetCheckRunHash, AND works on custom column "batch" not in design.group_columns!
    const qc = await apiJson<{ state: V2ProjectStateResponse; check: Check }>(
      `/api/v2/projects/${projectId}/claims/clm-main/quick-confound`,
      { method: "POST", body: { column: "batch" } },
    );
    assert.equal(qc.status, 200);
    assert.equal(qc.body.check.targetCheckId, "chk-two-group", "SF Quick Confound must attach targetCheckId");
    assert.ok(qc.body.check.targetCheckRunHash, "SF Quick Confound must attach targetCheckRunHash");

    // 5. SF Sampling Save: if DRAFT.md write fails, project.json rolls back and Undo is NEVER cleared!
    const snap = await createRunSnapshot(projectDir, "snap-r3-undo-test", { runKind: "ask" });
    await finalizeRunSnapshot(projectDir, snap.snapshotId);
    assert.ok(await getLatestUndoableSnapshot(projectDir), "Expected active undoable snapshot before sampling save");
    // Replace DRAFT.md with a directory so atomic write to DRAFT.md fails!
    const draftPath = path.join(projectDir, "DRAFT.md");
    await rm(draftPath, { recursive: true, force: true });
    await mkdir(draftPath, { recursive: true });
    const failedSave = await apiJson<{ error: string }>(
      `/api/v2/projects/${projectId}/sources/${encodeURIComponent("cohort.csv")}/sampling-record`,
      {
        method: "PUT",
        body: {
          sourceHash: csvHash,
          sampledPopulation: "Clinic cohort",
          sampleIdSystem: "sample_id",
          sampleIdColumn: "sample_id",
          cohortId: "cohort-1",
        },
      },
    );
    assert.notEqual(failedSave.status, 200, "Saving when DRAFT.md write fails must report an error");
    assert.ok(
      await getLatestUndoableSnapshot(projectDir),
      "SF Sampling Save: Undo snapshot must NOT be cleared when DRAFT.md write fails",
    );
    const projAfterFailedSave = await readProject(projectDir);
    assert.equal(
      projAfterFailedSave.sourceSamplingRecords?.["cohort.csv"],
      undefined,
      "SF Sampling Save: project.json must roll back when DRAFT.md write fails",
    );
    await rm(draftPath, { recursive: true, force: true });
  } finally {
    httpServer.closeAllConnections?.();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await router.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Duo R4 Builder C server-routes: MF #1a unified sampling headers (# Program, R write.table, .txt.gz), MF #2 cross-finding targetCheckId 400, MF #5 estimand derivation & unit_column clear 409, MF #6 Quick Confound rerun preserves custom batch & fails clearly if removed", async () => {
  const { createServer } = await import("node:http");
  const { gzipSync } = await import("node:zlib");
  const { createV2ServerRouter } = await import("../../src/v2/server-routes.ts");
  const { extractCsvDataUnit, sha256File, sha256Text, writeCheckFiles } = await import("../../src/v2/store.ts");

  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-r4-srv-"));
  const boardsFolder = path.join(root, "boards");
  const pkgDir = path.join(root, "pkg");
  const pyDir = path.join(root, "py");
  await Promise.all([
    mkdir(boardsFolder, { recursive: true }),
    mkdir(pkgDir, { recursive: true }),
    mkdir(pyDir, { recursive: true }),
  ]);

  const router = createV2ServerRouter({
    boardsFolder,
    packageCacheFolder: pkgDir,
    pythonsFolder: pyDir,
    uvPath: "uv",
    agentPrograms: [],
    openSourcePage: async () => {},
    sandboxMode: "workspace-only",
  });
  const httpServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    void router.handle(req, res, url).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const addr = httpServer.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  async function apiJson<T>(
    urlPath: string,
    opts: { method?: string; body?: unknown } = {},
  ): Promise<{ status: number; body: T }> {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method: opts.method ?? "GET",
      headers: opts.body !== undefined ? { "Content-Type": "application/json" } : {},
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
  }

  try {
    const csvWithBatch = [
      "sample_id,site,batch,condition,value",
      "S1,SiteA,B1,vehicle,10.0",
      "S2,SiteA,B2,treated,22.0",
      "S3,SiteA,B1,vehicle,10.5",
      "S4,SiteA,B2,treated,21.5",
      "S5,SiteB,B1,vehicle,11.0",
      "S6,SiteB,B2,treated,23.0",
      "S7,SiteB,B1,vehicle,10.2",
      "S8,SiteB,B2,treated,22.4",
      "",
    ].join("\n");
    const fcTsv = [
      "# Program:featureCounts v2.0.6; Command:\"featureCounts -a gtf\"",
      "Geneid\tChr\tStart\tEnd\tSample1\tSample2",
      "G1\tchr1\t100\t200\t42\t88",
      "G2\tchr1\t300\t400\t15\t31",
      "",
    ].join("\n");
    const rTableCsv = [
      "\"condition\",\"value\"",
      "\"row1\",\"vehicle\",10.0",
      "\"row2\",\"treated\",20.0",
      "",
    ].join("\n");
    const plateReaderCsv = [
      "SpectraMax Plate Reader Export v3.1",
      "Run Date: 2026-12-01",
      "well_id,condition,absorbance",
      "A1,vehicle,0.12",
      "A2,treated,0.84",
      "",
    ].join("\n");
    const win1252Buf = Buffer.concat([
      Buffer.from("sample_id,conc_", "ascii"),
      Buffer.from([0xb5]), // Windows-1252 'µ'
      Buffer.from("M,value\nS1,10,1.2\nS2,20,2.4\n", "ascii"),
    ]);
    const csvPath = path.join(root, "cohort.csv");
    const fcPath = path.join(root, "counts.tsv");
    const rTablePath = path.join(root, "r_table.csv");
    const gzPath = path.join(root, "compressed.txt.gz");
    const platePath = path.join(root, "plate.csv");
    const win1252Path = path.join(root, "win1252.csv");
    await Promise.all([
      writeFile(csvPath, csvWithBatch, "utf8"),
      writeFile(fcPath, fcTsv, "utf8"),
      writeFile(rTablePath, rTableCsv, "utf8"),
      writeFile(gzPath, gzipSync(Buffer.from("sample_id\tcondition\tvalue\nS1\tvehicle\t10\nS2\ttreated\t20\n", "utf8"))),
      writeFile(platePath, plateReaderCsv, "utf8"),
      writeFile(win1252Path, win1252Buf),
    ]);

    const created = await apiJson<V2ProjectStateResponse>("/api/v2/projects", {
      method: "POST",
      body: {
        title: "R4 Server Tests",
        question: "Does treatment work?",
        sourcePaths: [csvPath, fcPath, rTablePath, gzPath, platePath, win1252Path],
        startIntake: false,
      },
    });
    assert.equal(created.status, 201);
    const projectId = created.body.evaluated.project.id;
    const projectDir = path.join(boardsFolder, projectId);
    const now = new Date().toISOString();

    // 0. MF #1a: Sampling confirmation accepts real headers on featureCounts `# Program`, R `write.table` (`__row_name`),
    //    plate-reader title lines, Windows-1252, and `.txt.gz`!
    const fcHash = await sha256File(path.join(projectDir, "sources", "counts.tsv"));
    const fcSampling = await apiJson<{ record: { sampleIdColumn?: string } }>(
      `/api/v2/projects/${projectId}/sources/${encodeURIComponent("counts.tsv")}/sampling-record`,
      {
        method: "PUT",
        body: {
          sourceHash: fcHash,
          sampledPopulation: "RNA-seq genes",
          sampleIdSystem: "gene_id",
          sampleIdColumn: "Geneid",
          cohortId: "rnaseq-1",
        },
      },
    );
    assert.equal(fcSampling.status, 200, `featureCounts sampling confirmation failed: ${JSON.stringify(fcSampling.body)}`);
    assert.equal(fcSampling.body.record.sampleIdColumn, "Geneid");

    const rTableHash = await sha256File(path.join(projectDir, "sources", "r_table.csv"));
    const rSampling = await apiJson<{ record: { sampleIdColumn?: string } }>(
      `/api/v2/projects/${projectId}/sources/${encodeURIComponent("r_table.csv")}/sampling-record`,
      {
        method: "PUT",
        body: {
          sourceHash: rTableHash,
          sampledPopulation: "R table rows",
          sampleIdSystem: "row_id",
          sampleIdColumn: "__row_name",
          cohortId: "r-1",
        },
      },
    );
    assert.equal(rSampling.status, 200, `R write.table sampling confirmation failed: ${JSON.stringify(rSampling.body)}`);
    assert.equal(rSampling.body.record.sampleIdColumn, "__row_name");

    const gzHash = await sha256File(path.join(projectDir, "sources", "compressed.txt.gz"));
    const gzSampling = await apiJson<{ record: { sampleIdColumn?: string } }>(
      `/api/v2/projects/${projectId}/sources/${encodeURIComponent("compressed.txt.gz")}/sampling-record`,
      {
        method: "PUT",
        body: {
          sourceHash: gzHash,
          sampledPopulation: "Compressed TSV samples",
          sampleIdSystem: "sample_id",
          sampleIdColumn: "sample_id",
          cohortId: "gz-1",
        },
      },
    );
    assert.equal(gzSampling.status, 200, `.txt.gz sampling confirmation failed: ${JSON.stringify(gzSampling.body)}`);
    assert.equal(gzSampling.body.record.sampleIdColumn, "sample_id");

    const plateHash = await sha256File(path.join(projectDir, "sources", "plate.csv"));
    const plateSampling = await apiJson<{ record: { sampleIdColumn?: string } }>(
      `/api/v2/projects/${projectId}/sources/${encodeURIComponent("plate.csv")}/sampling-record`,
      {
        method: "PUT",
        body: {
          sourceHash: plateHash,
          sampledPopulation: "Plate reader wells",
          sampleIdSystem: "well_id",
          sampleIdColumn: "well_id",
          cohortId: "plate-1",
        },
      },
    );
    assert.equal(plateSampling.status, 200, `Plate-reader sampling confirmation failed: ${JSON.stringify(plateSampling.body)}`);
    assert.equal(plateSampling.body.record.sampleIdColumn, "well_id");

    const win1252Hash = await sha256File(path.join(projectDir, "sources", "win1252.csv"));
    const win1252Sampling = await apiJson<{ record: { sampleIdColumn?: string } }>(
      `/api/v2/projects/${projectId}/sources/${encodeURIComponent("win1252.csv")}/sampling-record`,
      {
        method: "PUT",
        body: {
          sourceHash: win1252Hash,
          sampledPopulation: "Windows-1252 table",
          sampleIdSystem: "conc_uM",
          sampleIdColumn: "conc_\u00b5M",
          cohortId: "win-1",
        },
      },
    );
    assert.equal(win1252Sampling.status, 200, `Windows-1252 sampling confirmation failed: ${JSON.stringify(win1252Sampling.body)}`);
    assert.equal(win1252Sampling.body.record.sampleIdColumn, "conc_\u00b5M");

    const dataUnit = await extractCsvDataUnit(path.join(projectDir, "sources", "cohort.csv"), {
      unitColumn: "sample_id",
    });

    const primaryScript = "print('primary')\n";
    const primParams = { input_csv: "sources/cohort.csv" };
    const primParamsText = `${JSON.stringify(primParams, null, 2)}\n`;
    const primResultObj = { verdict: "supports" as const, summary: "ok", metrics: { diff: 11.0 } };
    const primResultText = `${JSON.stringify(primResultObj, null, 2)}\n`;
    const cohortHash = await sha256File(path.join(projectDir, "sources", "cohort.csv"));
    const prim1: Check = {
      id: "chk-prim-1",
      kind: "data",
      title: "Adjusted primary",
      role: "primary",
      verdict: "supports",
      summary: "ok",
      declaredInputs: ["cohort.csv"],
      dataUnit,
      design: {
        input_csv: "cohort.csv",
        value_column: "value",
        unit_column: "sample_id",
        group_columns: ["site"], // deliberately only "site", NOT "batch"
        estimand: "adjusted",
        claimAssertion: "effect",
        comparison: { kind: "two-group", condition_column: "condition", group_a: "treated", group_b: "vehicle" },
      },
      scriptPath: "checks/chk-prim-1/script.py",
      paramsPath: "checks/chk-prim-1/params.json",
      outDir: "checks/chk-prim-1/out",
      result: primResultObj,
      lastRun: {
        command: "python3",
        args: ["script.py"],
        pythonVersion: "Python 3.12",
        scriptHash: sha256Text(primaryScript),
        paramsHash: sha256Text(primParamsText),
        inputHashes: { "cohort.csv": cohortHash },
        inputFileKinds: { "cohort.csv": "tabular" },
        resultHash: sha256Text(primResultText),
        exitCode: 0,
        durationMs: 10,
        ranAt: now,
      },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    await writeCheckFiles(projectDir, prim1, { script: primaryScript, params: primParams });
    await mkdir(path.join(projectDir, "checks", "chk-prim-1", "out"), { recursive: true });
    await writeFile(path.join(projectDir, "checks", "chk-prim-1", "out", "result.json"), primResultText, "utf8");

    const proj = await readProject(projectDir);
    await writeProject(projectDir, {
      ...proj,
      checks: { [prim1.id]: prim1 },
      claims: [
        {
          id: "clm-1",
          text: "Finding 1.",
          evidence: [{ checkId: prim1.id, role: "primary" }],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "clm-2",
          text: "Finding 2 (different finding).",
          evidence: [],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    // 1. MF #2: targetCheckId belonging to clm-1 MUST be rejected with HTTP 400 on clm-2!
    const crossFindingRes = await apiJson<{ error: string }>(
      `/api/v2/projects/${projectId}/claims/clm-2/break-it`,
      {
        method: "POST",
        body: {
          mode: "deterministic",
          deterministicKind: "duplicate-rows",
          targetCheckId: "chk-prim-1",
          sourceFile: "cohort.csv",
          params: { input_csv: "cohort.csv", id_column: "sample_id", value_columns: ["value"] },
        },
      },
    );
    assert.equal(crossFindingRes.status, 409);
    assert.match(crossFindingRes.body.error, /is no longer an active primary\/replication check on finding "clm-2"/);

    // 2. MF #5: Explicit params with unit_column: "" or conflicting estimand -> HTTP 409;
    //    omitted estimand -> derived "adjusted" so label-permutation returns inconclusive (not fragile)!
    const clearedUnit = await apiJson<{ error: string }>(
      `/api/v2/projects/${projectId}/claims/clm-1/break-it`,
      {
        method: "POST",
        body: {
          mode: "deterministic",
          deterministicKind: "label-permutation",
          targetCheckId: "chk-prim-1",
          sourceFile: "cohort.csv",
          params: {
            input_csv: "cohort.csv",
            condition_column: "condition",
            value_column: "value",
            group_a: "treated",
            group_b: "vehicle",
            unit_column: "",
          },
        },
      },
    );
    assert.equal(clearedUnit.status, 409);

    const derivedRes = await apiJson<V2ProjectStateResponse>(
      `/api/v2/projects/${projectId}/claims/clm-1/break-it`,
      {
        method: "POST",
        body: {
          mode: "deterministic",
          deterministicKind: "label-permutation",
          targetCheckId: "chk-prim-1",
          sourceFile: "cohort.csv",
          params: {
            input_csv: "cohort.csv",
            condition_column: "condition",
            value_column: "value",
            group_a: "treated",
            group_b: "vehicle",
            n_permutations: 40,
          },
        },
      },
    );
    assert.equal(derivedRes.status, 200);
    const permChk = Object.values(derivedRes.body.evaluated.project.checks).find(
      (c) => c.builtInBreakItKind === "label-permutation",
    );
    assert.ok(permChk);
    assert.equal(permChk.verdict, "inconclusive");

    // 3. MF #6: Quick Confound on custom column "batch" (when design.group_columns only declares ["site"]):
    //    Rerun MUST preserve "batch" (never silently substitute "site"!), and if "batch" is removed from CSV,
    //    Rerun MUST fail clearly with HTTP 409!
    const qc = await apiJson<{ state: V2ProjectStateResponse; check: Check }>(
      `/api/v2/projects/${projectId}/claims/clm-1/quick-confound`,
      { method: "POST", body: { column: "batch" } },
    );
    assert.equal(qc.status, 200);
    const qcId = qc.body.check.id;
    const qcKind = qc.body.check.builtInBreakItKind as "leave-one-group-out" | "subgroup-reversal";
    assert.ok(qcKind === "leave-one-group-out" || qcKind === "subgroup-reversal");

    // Mark the Quick Confound check stale, then Rerun via POST /break-it with empty params:
    const projBeforeRerun = await readProject(projectDir);
    await writeProject(projectDir, {
      ...projBeforeRerun,
      checks: {
        ...projBeforeRerun.checks,
        [qcId]: { ...projBeforeRerun.checks[qcId]!, verdict: "stale" },
      },
    });
    const rerunQc = await apiJson<V2ProjectStateResponse>(
      `/api/v2/projects/${projectId}/claims/clm-1/break-it`,
      {
        method: "POST",
        body: {
          mode: "deterministic",
          deterministicKind: qcKind,
          targetCheckId: "chk-prim-1",
          supersedesCheckId: qcId,
        },
      },
    );
    assert.equal(rerunQc.status, 200, `Rerun of custom-column Quick Confound must succeed (got ${JSON.stringify(rerunQc.body)})`);
    const rerunQcCheck = Object.values(rerunQc.body.evaluated.project.checks).find(
      (c) => c.supersedesCheckId === qcId,
    );
    assert.ok(rerunQcCheck);
    const rerunQcParams = JSON.parse(await readFile(path.join(projectDir, rerunQcCheck.paramsPath!), "utf8")) as Record<
      string,
      unknown
    >;
    const colKey = qcKind === "leave-one-group-out" ? "group_column" : "stratum_column";
    assert.equal(
      rerunQcParams[colKey],
      "batch",
      `MF #6: Rerun of Quick Confound on 'batch' must preserve 'batch', NOT substitute 'site'`,
    );

    // Now remove "batch" column from cohort.csv and rerun the Quick Confound check -> must return HTTP 409!
    const csvWithoutBatch = [
      "sample_id,site,condition,value",
      "S1,SiteA,vehicle,10.0",
      "S2,SiteA,treated,22.0",
      "S3,SiteB,vehicle,10.5",
      "S4,SiteB,treated,21.5",
      "",
    ].join("\n");
    await writeFile(path.join(projectDir, "sources", "cohort.csv"), csvWithoutBatch, "utf8");
    const rerunRemovedCol = await apiJson<{ error: string }>(
      `/api/v2/projects/${projectId}/claims/clm-1/break-it`,
      {
        method: "POST",
        body: {
          mode: "deterministic",
          deterministicKind: qcKind,
          targetCheckId: "chk-prim-1",
          supersedesCheckId: rerunQcCheck.id,
        },
      },
    );
    assert.equal(rerunRemovedCol.status, 409);
    assert.match(rerunRemovedCol.body.error, /batch.*no longer exists/i);
  } finally {
    httpServer.closeAllConnections?.();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await router.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Duo R5 SF regressions: Quick Confound (.gz/plate-reader/superseded primary), Threshold vs arm permutation & cutoff_param, factor_columns: [], and external on-disk params.json edit", async () => {
  const { createV2ServerRouter } = await import("../../src/v2/server-routes.ts");
  const { createProjectFolder } = await import("../../src/v2/store.ts");
  const { findTargetDesignMismatches, updateCheckParamsAndRerun } = await import("../../src/v2/check-runner.ts");
  const { createLabelPermutationScript, createDuplicateRowsScript } = await import("../../src/v2/break-it.ts");
  const { computeTargetCheckRunHash } = await import("../../src/v2/evaluator.ts");
  const { gzipSync } = await import("node:zlib");
  const http = await import("node:http");

  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-r5-sf-routes-"));
  const boardsDir = path.join(root, "projects");
  const pkgDir = path.join(root, "pkg");
  const pyDir = path.join(root, "py");
  await Promise.all([
    mkdir(boardsDir, { recursive: true }),
    mkdir(pkgDir, { recursive: true }),
    mkdir(pyDir, { recursive: true }),
  ]);

  const projectId = "proj-r5-sf";
  const projectDir = path.join(boardsDir, projectId);
  await createProjectFolder(projectDir, {
    id: projectId,
    title: "Round 5 SF Regressions",
    question: "Does drugA raise score?",
    scopeNotes: "",
  });

  // 1. Gzipped CSV with plate-reader title line + Windows-1252 micro symbol in column value!
  const plateCsvText = [
    "Plate Reader Export 2026-12-29",
    "sample_id,site,batch,condition,value",
    "S1,SiteA,B1,placebo,10.0",
    "S2,SiteA,B1,placebo,10.2",
    "S3,SiteA,B1,drugA,18.0",
    "S4,SiteA,B1,drugA,18.3",
    "S5,SiteB,B2,placebo,10.1",
    "S6,SiteB,B2,placebo,9.9",
    "S7,SiteB,B2,drugA,18.2",
    "S8,SiteB,B2,drugA,17.9",
    "",
  ].join("\n");
  await writeFile(path.join(projectDir, "sources", "plate.csv.gz"), gzipSync(Buffer.from(plateCsvText, "latin1")));

  // 2. Plain CSV for threshold + factor_columns + external params.json edit tests
  await writeFile(
    path.join(projectDir, "sources", "assay.csv"),
    [
      "sample_id,site,condition,dose,value",
      "S1,SiteA,placebo,2,10.0",
      "S2,SiteA,placebo,3,10.2",
      "S3,SiteA,placebo,2,9.8",
      "S4,SiteA,drugA,8,18.0",
      "S5,SiteA,drugA,9,18.4",
      "S6,SiteA,drugA,8,18.2",
      "S7,SiteA,drugB,8,14.0",
      "S8,SiteB,placebo,2,10.1",
      "S9,SiteB,placebo,3,9.9",
      "S10,SiteB,placebo,2,10.3",
      "S11,SiteB,drugA,8,18.1",
      "S12,SiteB,drugA,9,18.5",
      "S13,SiteB,drugA,8,17.9",
      "S14,SiteB,drugB,8,14.2",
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
  const router = createV2ServerRouter({
    boardsFolder: boardsDir,
    packageCacheFolder: pkgDir,
    pythonsFolder: pyDir,
    uvPath: "uv",
    agentPrograms: [dummyAgent],
    openSourcePage: async () => {},
    sandboxMode: "workspace-only",
  });
  const httpServer = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    void router.handle(req, res, url).then((handled) => {
      if (!handled) {
        res.statusCode = 404;
        res.end("not found");
      }
    });
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
  const addr = httpServer.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const apiJson = async <T>(
    urlPath: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<{ status: number; body: T }> => {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method: init.method ?? "GET",
      headers: init.body !== undefined ? { "Content-Type": "application/json" } : {},
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: (text === "" ? undefined : JSON.parse(text)) as T };
  };

  try {
    const now = "2026-12-29T14:00:00.000Z";
    const plateHash = await readFile(path.join(projectDir, "sources", "plate.csv.gz")).then((b) =>
      createHash("sha256").update(b).digest("hex"),
    );
    const assayHash = await readFile(path.join(projectDir, "sources", "assay.csv")).then((b) =>
      createHash("sha256").update(b).digest("hex"),
    );
    const simplePrimaryScript = `import argparse, json
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument("--params", required=True)
p.add_argument("--out", required=True)
a = p.parse_args()
params = json.loads(Path(a.params).read_text(encoding="utf-8"))
out = Path(a.out); out.mkdir(parents=True, exist_ok=True)
(out / "result.json").write_text(json.dumps({"verdict": "supports", "summary": f"ok {params.get('treatment', 'drugA')}", "metrics": {"diff": 8.0}}) + "\\n", encoding="utf-8")
`;
    const baseDataUnit = (h: string) => ({
      unitColumn: "sample_id",
      unitIds: ["S1", "S2", "S3", "S4"],
      inputHashes: [h],
      derivedFromHashes: [] as string[],
      cohortIds: [] as string[],
      rowFingerprintCounts: {},
    });

    // Superseded primary on clm-qc pointing to assay.csv, superseded by active primary pointing to plate.csv.gz!
    const oldQcPrimary: Check = {
      id: "chk-qc-old",
      kind: "data",
      title: "Old superseded primary",
      role: "primary",
      verdict: "stale",
      summary: "Old.",
      declaredInputs: ["assay.csv"],
      evidenceSourceKind: "measured",
      design: {
        input_csv: "assay.csv",
        value_column: "value",
        comparison: { kind: "two-group", condition_column: "condition", group_a: "drugA", group_b: "placebo" },
        unit_column: "sample_id",
        group_columns: ["site"],
      },
      scriptPath: "checks/chk-qc-old/script.py",
      paramsPath: "checks/chk-qc-old/params.json",
      outDir: "checks/chk-qc-old/out",
      dataUnit: baseDataUnit(assayHash),
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    const activeQcPrimary: Check = {
      id: "chk-qc-active",
      kind: "data",
      title: "Active plate.csv.gz primary",
      role: "primary",
      verdict: "supports",
      summary: "Active.",
      supersedesCheckId: "chk-qc-old",
      supersedesMeta: { claimId: "clm-qc", role: "primary" },
      declaredInputs: ["plate.csv.gz"],
      evidenceSourceKind: "measured",
      design: {
        input_csv: "plate.csv.gz",
        value_column: "value",
        comparison: { kind: "two-group", condition_column: "condition", group_a: "drugA", group_b: "placebo" },
        unit_column: "sample_id",
        group_columns: ["site"],
      },
      scriptPath: "checks/chk-qc-active/script.py",
      paramsPath: "checks/chk-qc-active/params.json",
      outDir: "checks/chk-qc-active/out",
      dataUnit: baseDataUnit(plateHash),
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    const threshPrimary: Check = {
      id: "chk-thresh-r5",
      kind: "data",
      title: "Threshold primary",
      role: "primary",
      verdict: "supports",
      summary: "Threshold.",
      declaredInputs: ["assay.csv"],
      evidenceSourceKind: "measured",
      design: {
        input_csv: "assay.csv",
        value_column: "value",
        comparison: { kind: "threshold", threshold_column: "dose", cutoff: 5, cutoff_param: "dose_cutoff" },
        unit_column: "sample_id",
      },
      scriptPath: "checks/chk-thresh-r5/script.py",
      paramsPath: "checks/chk-thresh-r5/params.json",
      outDir: "checks/chk-thresh-r5/out",
      dataUnit: baseDataUnit(assayHash),
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    const drugAPrimary: Check = {
      id: "chk-ext-edit",
      kind: "data",
      title: "Primary drugA",
      role: "primary",
      verdict: "inconclusive",
      summary: "Pending.",
      declaredInputs: ["assay.csv"],
      evidenceSourceKind: "measured",
      design: {
        input_csv: "assay.csv",
        value_column: "value",
        comparison: { kind: "two-group", condition_column: "condition", group_a: "drugA", group_b: "placebo" },
        unit_column: "sample_id",
        group_columns: ["site"],
      },
      scriptPath: "checks/chk-ext-edit/script.py",
      paramsPath: "checks/chk-ext-edit/params.json",
      outDir: "checks/chk-ext-edit/out",
      dataUnit: baseDataUnit(assayHash),
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    const drugAPerm: Check = {
      id: "breakit-label-permutation-ext",
      kind: "data",
      title: "Label permutation (drugA)",
      role: "break-it",
      verdict: "inconclusive",
      summary: "Pending.",
      targetCheckId: "chk-ext-edit",
      builtInBreakItKind: "label-permutation",
      declaredInputs: ["assay.csv"],
      evidenceSourceKind: "measured",
      scriptPath: "checks/breakit-label-permutation-ext/script.py",
      paramsPath: "checks/breakit-label-permutation-ext/params.json",
      outDir: "checks/breakit-label-permutation-ext/out",
      dataUnit: baseDataUnit(assayHash),
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };
    const dupCheck: Check = {
      id: "breakit-duplicate-rows-ext",
      kind: "data",
      title: "Duplicate rows",
      role: "break-it",
      verdict: "inconclusive",
      summary: "Pending.",
      targetCheckId: "chk-ext-edit",
      builtInBreakItKind: "duplicate-rows",
      declaredInputs: ["assay.csv"],
      evidenceSourceKind: "measured",
      scriptPath: "checks/breakit-duplicate-rows-ext/script.py",
      paramsPath: "checks/breakit-duplicate-rows-ext/params.json",
      outDir: "checks/breakit-duplicate-rows-ext/out",
      dataUnit: baseDataUnit(assayHash),
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };

    await writeCheckFiles(projectDir, oldQcPrimary, { script: simplePrimaryScript, params: {} });
    await writeCheckFiles(projectDir, activeQcPrimary, { script: simplePrimaryScript, params: {} });
    await writeCheckFiles(projectDir, threshPrimary, { script: simplePrimaryScript, params: { dose_cutoff: 5 } });
    await writeCheckFiles(projectDir, drugAPrimary, { script: simplePrimaryScript, params: { treatment: "drugA" } });
    await writeCheckFiles(projectDir, drugAPerm, {
      script: createLabelPermutationScript(),
      params: {
        input_csv: "sources/assay.csv",
        condition_column: "condition",
        value_column: "value",
        group_a: "drugA",
        group_b: "placebo",
        claim_assertion: "effect",
        n_permutations: 200,
        alpha: 0.05,
        seed: 42,
      },
    });
    await writeCheckFiles(projectDir, dupCheck, {
      script: createDuplicateRowsScript(),
      params: {
        input_csv: "sources/assay.csv",
        id_column: "sample_id",
        value_columns: ["value"],
        factor_columns: ["site", "condition"],
      },
    });

    const p0 = await readProject(projectDir);
    await writeProject(projectDir, {
      ...p0,
      checks: {
        [oldQcPrimary.id]: oldQcPrimary,
        [activeQcPrimary.id]: activeQcPrimary,
        [threshPrimary.id]: threshPrimary,
        [drugAPrimary.id]: drugAPrimary,
        [drugAPerm.id]: drugAPerm,
        [dupCheck.id]: dupCheck,
      },
      claims: [
        {
          id: "clm-qc",
          text: "drugA raises value in plate.csv.gz.",
          evidence: [
            { checkId: oldQcPrimary.id, role: "primary" },
            { checkId: activeQcPrimary.id, role: "primary" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "clm-thresh",
          text: "Dose >= 5 raises value.",
          evidence: [{ checkId: threshPrimary.id, role: "primary" }],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "clm-ext",
          text: "drugA raises value in assay.csv.",
          evidence: [
            { checkId: drugAPrimary.id, role: "primary" },
            { checkId: drugAPerm.id, role: "break-it" },
            { checkId: dupCheck.id, role: "break-it" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    // Execute baseline checks so they have real lastRun hashes
    await updateCheckParamsAndRerun(projectDir, activeQcPrimary.id, {});
    await updateCheckParamsAndRerun(projectDir, threshPrimary.id, {});
    const runDrugA = await updateCheckParamsAndRerun(projectDir, drugAPrimary.id, {});
    const runPermA = await updateCheckParamsAndRerun(projectDir, drugAPerm.id, {});
    assert.equal(runPermA.check.verdict, "supports");
    const runDupA = await updateCheckParamsAndRerun(projectDir, dupCheck.id, {});
    assert.equal(runDupA.check.verdict, "supports");

    // A. SF Quick Confound: MUST skip superseded oldQcPrimary (assay.csv, no "batch" col) and run on active plate.csv.gz (with plate-reader title & .gz)!
    const qcResp = await apiJson<{ state: V2ProjectStateResponse }>(`/api/v2/projects/${projectId}/claims/clm-qc/quick-confound`, {
      method: "POST",
      body: { column: "batch" },
    });
    assert.equal(qcResp.status, 200, `Quick confound on .gz plate-reader CSV failed: ${JSON.stringify(qcResp.body)}`);
    const qcCreated = Object.values(qcResp.body.state.evaluated.project.checks).find(
      (c) => c.targetCheckId === activeQcPrimary.id && (c.builtInBreakItKind === "subgroup-reversal" || c.builtInBreakItKind === "leave-one-group-out"),
    );
    assert.ok(qcCreated, "Expected Quick Confound check targeting active plate.csv.gz primary (skipping superseded check)");
    assert.equal(qcCreated.verdict, "supports");

    // B. SF Threshold vs arm permutation + literal cutoff_param rule:
    const threshAfterRun = (await readProject(projectDir)).checks[threshPrimary.id]!;
    const armOnThreshMismatches = findTargetDesignMismatches(
      {
        input_csv: "assay.csv",
        condition_column: "condition",
        value_column: "value",
        group_a: "drugA",
        group_b: "placebo",
        n_permutations: 100,
      },
      threshAfterRun,
      { dose_cutoff: 5 },
      { builtInBreakItKind: "label-permutation" },
    );
    assert.ok(
      armOnThreshMismatches.some((m) => m.includes("threshold target design")),
      `Expected arm permutation on threshold target to mismatch, got: ${JSON.stringify(armOnThreshMismatches)}`,
    );
    // Literal `cutoff` is ignored on a non-cutoff-sweep check when cutoff_param is "dose_cutoff" (not "cutoff"):
    const unrelatedCutoffMismatches = findTargetDesignMismatches(
      { input_csv: "assay.csv", value_column: "value", cutoff: 999 },
      threshAfterRun,
      { dose_cutoff: 5 },
    );
    assert.deepEqual(unrelatedCutoffMismatches, []);
    // HTTP POST /break-it rejecting label-permutation against threshold target with 409:
    const armHttpResp = await apiJson<{ error: string }>(`/api/v2/projects/${projectId}/claims/clm-thresh/break-it`, {
      method: "POST",
      body: {
        mode: "deterministic",
        deterministicKind: "label-permutation",
        targetCheckId: threshPrimary.id,
      },
    });
    assert.equal(armHttpResp.status, 409);
    assert.match(armHttpResp.body.error, /threshold design/i);

    // C. SF `factor_columns: []` on duplicate-rows rerun MUST keep check stale (and HTTP POST rejects with 409)!
    const clearedFactorsRerun = await updateCheckParamsAndRerun(projectDir, dupCheck.id, { factor_columns: [] });
    assert.equal(clearedFactorsRerun.check.verdict, "stale", "Clearing factor_columns to [] must keep duplicate-rows stale");
    assert.match(clearedFactorsRerun.check.summary, /factor_columns/i);
    const clearedFactorsHttp = await apiJson<{ error: string }>(`/api/v2/projects/${projectId}/claims/clm-ext/break-it`, {
      method: "POST",
      body: {
        mode: "deterministic",
        deterministicKind: "duplicate-rows",
        sourceFile: "assay.csv",
        targetCheckId: drugAPrimary.id,
        params: {
          input_csv: "assay.csv",
          id_column: "sample_id",
          value_columns: ["value"],
          factor_columns: [],
        },
      },
    });
    assert.equal(clearedFactorsHttp.status, 409);
    assert.match(clearedFactorsHttp.body.error, /factor_columns/i);

    // D. SF External on-disk params.json edit (`drugA` -> `drugB`): rerunning with `{}` MUST invalidate `design` and keep drugA permutation stale!
    assert.ok(runDrugA.check.design);
    await writeFile(
      path.join(projectDir, "checks", drugAPrimary.id, "params.json"),
      `${JSON.stringify({ treatment: "drugB" }, null, 2)}\n`,
      "utf8",
    );
    const rerunAfterExtEdit = await updateCheckParamsAndRerun(projectDir, drugAPrimary.id, {});
    assert.equal(
      rerunAfterExtEdit.check.design,
      undefined,
      "External on-disk edit to params.json must invalidate cached design on rerun",
    );
    assert.equal(
      rerunAfterExtEdit.after.project.checks[drugAPerm.id]?.verdict,
      "stale",
      "Dependent drugA permutation must be marked stale after external on-disk edit",
    );
    const permRerunAfterExt = await updateCheckParamsAndRerun(projectDir, drugAPerm.id, {});
    assert.equal(
      permRerunAfterExt.check.verdict,
      "stale",
      "drugA permutation must stay stale because external edit invalidated target design (target now drugB)",
    );
    assert.notEqual(
      computeTargetCheckRunHash(rerunAfterExtEdit.check),
      computeTargetCheckRunHash(runDrugA.check),
    );
  } finally {
    httpServer.closeAllConnections?.();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await router.close();
    await rm(root, { recursive: true, force: true });
  }
});
