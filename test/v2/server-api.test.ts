// Comprehensive HTTP, SSE, auth, OS-sandbox rerun, Break-It, tracked changes,
// autopilot, and reproducible export integration tests for Deep Dive v2 server routes.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { AgentProgram, AgentRun, RunRequest } from "../../src/agent-programs/agent-program.ts";
import { findSystemCommand } from "../../src/server/platform.ts";
import { pinUvDownload } from "../../src/server/python-environment.ts";
import { startServer, type RunningServer } from "../../src/server/server.ts";
import type {
  V2CheckDetailResponse,
  V2ExportResponse,
  V2ProjectStateResponse,
  V2ProjectSummary,
  V2UndoFullAutoResponse,
  V2UpdateParamsResponse,
} from "../../src/v2/api-types.ts";
import { resolveRequirementsLockPath } from "../../src/v2/python-env.ts";
import { runSandboxedDataCheck } from "../../src/v2/sandbox-runner.ts";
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
  extractCsvDataUnit,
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
            await writeFile(path.join(partialCheckDir, "check.json"), `${JSON.stringify(partialCheck, null, 2)}\n`, "utf8");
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
});
