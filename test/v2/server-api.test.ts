// Comprehensive HTTP, SSE, auth, OS-sandbox rerun, Break-It, tracked changes,
// autopilot, and reproducible export integration tests for Deep Dive v2 server routes.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, open, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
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
  V2ProjectStateResponse,
  V2ProjectSummary,
  V2UndoFullAutoResponse,
  V2UpdateParamsResponse,
} from "../../src/v2/api-types.ts";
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
      cardCheckIntervalMs: 50,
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

    // Verify v2 project folder is completely hidden from v1 /api/boards and /api/skipped-board-folders!
    const v1Boards = await apiJson<unknown[]>("/api/boards");
    assert.equal(v1Boards.status, 200);
    assert.deepEqual(v1Boards.body, []);
    const v1Skipped = await apiJson<string[]>("/api/skipped-board-folders");
    assert.equal(v1Skipped.status, 200);
    assert.deepEqual(v1Skipped.body, []);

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
      cardCheckIntervalMs: 50,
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
      cardCheckIntervalMs: 50,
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
      cardCheckIntervalMs: 50,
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
    const afterIntake = await waitForIdle();
    assert.equal(afterIntake.undoAvailable, true, "Intake run must make Undo available");
    assert.equal(
      afterIntake.evaluated.claims.some((c) => c.claim.id === "claim-intake-1"),
      true,
      "Intake must publish claim-intake-1",
    );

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
    const linuxCmd = buildSandboxedCommand("/tmp/board-1", "/tmp/cache-1", "/opt/venv/bin/python3", ["script.py"], {
      platform: "linux",
      bwrapPath: "/usr/bin/bwrap",
      homeDir: "/home/scientist",
      pythonsFolder: "/home/scientist/.local/share/deep-dive/python",
      uvPath: "/home/scientist/.local/bin/uv",
    });
    assert.equal(linuxCmd.isBubblewrap, true);
    const hasRootRoBind = linuxCmd.args.some(
      (arg, idx) => arg === "--ro-bind" && linuxCmd.args[idx + 1] === "/" && linuxCmd.args[idx + 2] === "/",
    );
    assert.equal(hasRootRoBind, false, "Linux bwrap must never pass --ro-bind / /");
    const bindsHome = linuxCmd.args.some(
      (arg, idx) => (arg === "--ro-bind" || arg === "--bind") && linuxCmd.args[idx + 1] === "/home/scientist",
    );
    assert.equal(bindsHome, false, "Linux bwrap must never mount $HOME");
    assert.ok(
      linuxCmd.args.some(
        (arg, idx) =>
          arg === "--ro-bind" && linuxCmd.args[idx + 1] === "/home/scientist/.local/share/deep-dive/python",
      ),
      "Linux bwrap must allowlist pythonsFolder read-only",
    );
    assert.ok(
      linuxCmd.args.some((arg, idx) => arg === "--ro-bind" && linuxCmd.args[idx + 1] === "/opt/venv"),
      "Linux bwrap must allowlist Python venv prefix read-only",
    );
    assert.ok(
      linuxCmd.args.some((arg, idx) => arg === "--remount-ro" && linuxCmd.args[idx + 1] === "/"),
      "Linux bwrap must remount private root / read-only",
    );

    // 4b. Fable #5 + Astra #23: uvPath under ~/.cargo/bin/uv or ~/.local/bin/uv binds ONLY the uv executable
    //     file itself and NEVER mounts ~/.cargo, ~/.cargo/bin, ~/.local, or ~/.local/bin.
    const cargoUvCmd = buildSandboxedCommand("/tmp/board-2", "/tmp/cache-2", "/home/alice/.local/bin/python3", ["script.py"], {
      platform: "linux",
      bwrapPath: "/usr/bin/bwrap",
      homeDir: "/home/alice",
      pythonsFolder: "/home/alice/.local/share/deep-dive/python",
      uvPath: "/home/alice/.cargo/bin/uv",
    });
    const roTargets: string[] = [];
    for (let i = 0; i < cargoUvCmd.args.length; i += 1) {
      if (cargoUvCmd.args[i] === "--ro-bind" && cargoUvCmd.args[i + 1] !== undefined) {
        roTargets.push(cargoUvCmd.args[i + 1]!);
      }
    }
    assert.ok(roTargets.includes("/home/alice/.cargo/bin/uv"), "Expected exact uv executable file ro-bind");
    assert.ok(roTargets.includes("/home/alice/.local/bin/python3"), "Expected exact python executable file ro-bind");
    for (const forbidden of [
      "/home/alice",
      "/home/alice/.cargo",
      "/home/alice/.cargo/bin",
      "/home/alice/.local",
      "/home/alice/.local/bin",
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

    // 2. Astra #10b (part 1): Dismissing Q2's only finding clears Q2's answerSummary & answerBasis
    //    while preserving Q1's unaffected answerSummary.
    const dismissedQ2 = await apiJson<V2ProjectStateResponse>(
      `/api/v2/projects/${projectId}/claims/${q2Claim.id}/dismiss`,
      {
        method: "POST",
        body: { reason: "Q2 artifact" },
      },
    );
    assert.equal(dismissedQ2.status, 200);
    const q2AfterDismiss = (dismissedQ2.body.questions ?? []).find((q) => q.id === "q-2");
    assert.equal(q2AfterDismiss?.answerSummary, undefined, "Dismissing Q2's only finding must clear Q2 answerSummary");
    assert.equal(q2AfterDismiss?.answerBasis, undefined, "Dismissing Q2's only finding must clear Q2 answerBasis");
    const q1AfterDismiss = (dismissedQ2.body.questions ?? []).find((q) => q.id === "q-1");
    assert.equal(q1AfterDismiss?.answerSummary, "Q1 live answer stays valid.");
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

    // Also test virtual /opt/custom-cargo/bin/uv path directly as command === uvPath.
    const linuxVirtualUvCmd = buildSandboxedCommand(
      "/tmp/board",
      "/tmp/cache",
      "/opt/custom-cargo/bin/uv",
      ["--version"],
      {
        platform: "linux",
        bwrapPath: "/usr/bin/bwrap",
        homeDir: "/home/scientist",
        pythonsFolder: "/home/scientist/.local/share/deep-dive/python",
        uvPath: "/opt/custom-cargo/bin/uv",
      },
    );
    const virtualRoBinds: string[] = [];
    for (let i = 0; i < linuxVirtualUvCmd.args.length; i += 1) {
      if (linuxVirtualUvCmd.args[i] === "--ro-bind" && i + 1 < linuxVirtualUvCmd.args.length) {
        virtualRoBinds.push(linuxVirtualUvCmd.args[i + 1]!);
      }
    }
    assert.ok(virtualRoBinds.includes("/opt/custom-cargo/bin/uv"));
    assert.equal(virtualRoBinds.includes("/opt/custom-cargo"), false);
    assert.equal(virtualRoBinds.includes("/opt/custom-cargo/bin"), false);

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
    assert.equal(blockedAskSearch.status, 409, "POST /ask with allowWebSearch: true must reject when persisted Web is OFF");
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
      body: { title: "Queued Add Batching & Stop", question: "Q1?", startIntake: false },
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
