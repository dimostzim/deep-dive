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
  extractCsvDataUnit,
  readProject,
  writeCheckFiles,
  writeProject,
} from "../../src/v2/store.ts";
import { proposeChange } from "../../src/v2/tracked-changes.ts";
import type { Check, ProjectGuidanceItem } from "../../src/v2/types.ts";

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
});
