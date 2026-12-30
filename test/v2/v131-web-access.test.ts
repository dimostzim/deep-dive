// Tests for shell network lockdown when `webAccess: false` vs `webAccess: true`
// across Claude Code and Codex adapters (plus hot-spare sessionKey isolation).

import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AgentProgram, RunRequest } from "../../src/agent-programs/agent-program.ts";
import { ClaudeCodeConnection } from "../../src/agent-programs/claude-code.ts";
import { CodexConnection } from "../../src/agent-programs/codex.ts";
import { V2AgentRunner } from "../../src/v2/agent-runner.ts";
import { createOsSandboxedCommandWrapper } from "../../src/v2/sandbox-runner.ts";
import { readSearchState, setAllowWebSearch, upsertRecommendedSources } from "../../src/v2/search-log.ts";
import { createV2ServerRouter } from "../../src/v2/server-routes.ts";
import { createProjectFolder, readProject, writeProject } from "../../src/v2/store.ts";

const STAND_IN_CLAUDE = fileURLToPath(new URL("../stand-in-claude.ts", import.meta.url));
const STAND_IN_CODEX = fileURLToPath(new URL("../stand-in-codex.ts", import.meta.url));

async function waitForSpares(folder: string, expectedCount: number): Promise<{ pid: number; args: string[] }[]> {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    try {
      const raw = await readFile(path.join(folder, "stand-in-spares.jsonl"), "utf8");
      const rows = raw
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { pid: number; args: string[] });
      if (rows.length >= expectedCount) return rows;
    } catch {
      // Not written yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${expectedCount} hot-spare entries in ${folder}`);
}

describe("AgentProgram shell network lockdown for webAccess: false vs true", () => {
  test("ClaudeCodeConnection locks sandbox.network.allowedDomains to [] when webAccess: false and enables ['*'] when webAccess: true", async () => {
    const boardFolder = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v131-web-claude-")));
    const packageCacheFolder = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v131-web-claude-cache-")));
    const connection = new ClaudeCodeConnection(STAND_IN_CLAUDE, { stopGraceMs: 200 });
    try {
      const baseReq = {
        boardFolder,
        instruction: "finish",
        model: "sonnet",
        effort: "medium",
        runLogFile: path.join(boardFolder, "run.jsonl"),
        packageCacheFolder,
        pythonsFolder: path.join(boardFolder, "pythons"),
        uvPath: path.join(boardFolder, "uv"),
      };
      const valueOf = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

      // webAccess: true -> shell network allowedDomains is ["*"] and WebFetch/WebSearch are allowed.
      await connection.startRun({ ...baseReq, runLogFile: path.join(boardFolder, "run-on.jsonl"), webAccess: true }, () => {}).done;
      const callOn = JSON.parse(await readFile(path.join(boardFolder, "stand-in-call.json"), "utf8")) as {
        args: string[];
        pid: number;
      };
      const settingsOn = JSON.parse(valueOf(callOn.args, "--settings")!) as {
        sandbox: { network: { allowedDomains: string[] } };
      };
      assert.deepEqual(settingsOn.sandbox.network.allowedDomains, ["*"]);
      assert.equal(valueOf(callOn.args, "--allowedTools"), "Bash,WebFetch,WebSearch");
      assert.ok(!callOn.args.includes("--disallowedTools"));

      const sparesAfterOn = await waitForSpares(boardFolder, 1);
      const webOnSparePid = sparesAfterOn[0]!.pid;

      // webAccess: false -> shell network allowedDomains MUST be [] (NEVER ["*"]), WebFetch/WebSearch disabled, hot spare isolated.
      await connection.startRun({ ...baseReq, runLogFile: path.join(boardFolder, "run-off.jsonl"), webAccess: false }, () => {}).done;
      const callOff = JSON.parse(await readFile(path.join(boardFolder, "stand-in-call.json"), "utf8")) as {
        args: string[];
        pid: number;
      };
      assert.notEqual(callOff.pid, webOnSparePid, "webAccess: false must not reuse a webAccess: true hot spare");
      const settingsOff = JSON.parse(valueOf(callOff.args, "--settings")!) as {
        sandbox: { network: { allowedDomains: string[] } };
      };
      assert.deepEqual(settingsOff.sandbox.network.allowedDomains, []);
      assert.equal(valueOf(callOff.args, "--allowedTools"), "Bash");
      assert.equal(valueOf(callOff.args, "--disallowedTools"), "WebFetch,WebSearch");
      assert.ok(!valueOf(callOff.args, "--tools")?.includes("WebSearch"));
      assert.ok(!valueOf(callOff.args, "--tools")?.includes("WebFetch"));
    } finally {
      await connection.close();
      await rm(boardFolder, { recursive: true, force: true });
      await rm(packageCacheFolder, { recursive: true, force: true });
    }
  });

  test("CodexConnection sets sandbox_workspace_write.network_access=false when webAccess: false and true when webAccess: true", async () => {
    const boardFolder = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v131-web-codex-")));
    const packageCacheFolder = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v131-web-codex-cache-")));
    const connection = new CodexConnection(STAND_IN_CODEX, { stopGraceMs: 200 });
    try {
      const baseReq = {
        boardFolder,
        instruction: "finish",
        model: "gpt-stand-in",
        effort: "medium",
        runLogFile: path.join(boardFolder, "run.jsonl"),
        packageCacheFolder,
        pythonsFolder: path.join(boardFolder, "pythons"),
        uvPath: path.join(boardFolder, "uv"),
      };
      const configsOf = (args: string[]) => args.flatMap((arg, idx) => (arg === "--config" ? [args[idx + 1]] : []));

      // webAccess: true -> network_access=true and web_search="live"
      await connection.startRun({ ...baseReq, runLogFile: path.join(boardFolder, "run-on.jsonl"), webAccess: true }, () => {}).done;
      const callOn = JSON.parse(await readFile(path.join(boardFolder, "stand-in-call.json"), "utf8")) as {
        args: string[];
        pid: number;
      };
      const onConfigs = configsOf(callOn.args);
      assert.ok(onConfigs.includes('web_search="live"'));
      assert.ok(onConfigs.includes("sandbox_workspace_write.network_access=true"));
      assert.ok(!onConfigs.includes("sandbox_workspace_write.network_access=false"));

      const sparesAfterOn = await waitForSpares(boardFolder, 1);
      const webOnSparePid = sparesAfterOn[0]!.pid;

      // webAccess: false -> network_access=false (NEVER true) and web_search="disabled"
      await connection.startRun({ ...baseReq, runLogFile: path.join(boardFolder, "run-off.jsonl"), webAccess: false }, () => {}).done;
      const callOff = JSON.parse(await readFile(path.join(boardFolder, "stand-in-call.json"), "utf8")) as {
        args: string[];
        pid: number;
      };
      assert.notEqual(callOff.pid, webOnSparePid, "webAccess: false must not reuse a webAccess: true Codex hot spare");
      const offConfigs = configsOf(callOff.args);
      assert.ok(offConfigs.includes('web_search="disabled"'));
      assert.ok(!offConfigs.includes('web_search="live"'));
      assert.ok(offConfigs.includes("sandbox_workspace_write.network_access=false"));
      assert.ok(!offConfigs.includes("sandbox_workspace_write.network_access=true"));
    } finally {
      await connection.close();
      await rm(boardFolder, { recursive: true, force: true });
      await rm(packageCacheFolder, { recursive: true, force: true });
    }
  });

  test("macOS combined Seatbelt profile places V2_PYTHON_READ_* AFTER HOME_DIR deny and BEFORE SSH_SOCK_* and network* denies", () => {
    const prevSock = process.env.SSH_AUTH_SOCK;
    process.env.SSH_AUTH_SOCK = "/tmp/test-ssh-agent.sock";
    try {
      const wrapper = createOsSandboxedCommandWrapper({
        platform: "darwin",
        homeDir: "/Users/scientist",
        pythonsFolder: "/Users/scientist/Library/Application Support/deep-dive/python",
      });
      // Base python lives in a different user-home prefix (~/miniconda3) than pythonsFolder,
      // forcing sandbox-runner.ts to inject V2_PYTHON_READ_0.
      const wrapped = wrapper("/Users/scientist/miniconda3/bin/python3", ["script.py"], "/tmp/check-ws");
      assert.equal(wrapped.command, "/usr/bin/sandbox-exec");
      assert.equal(wrapped.args[0], "-p");
      const profile = wrapped.args[1]!;
      const homeDenyIdx = profile.indexOf('(deny file-read* (subpath (param "HOME_DIR")))');
      const v2PythonAllowIdx = profile.indexOf('(allow file-read* (subpath (param "V2_PYTHON_READ_0")))');
      const sshNetDenyIdx = profile.indexOf('(deny network-outbound (literal (param "SSH_SOCK_0")))');
      const sshReadDenyIdx = profile.indexOf('(deny file-read* (literal (param "SSH_SOCK_0")))');
      const netDenyIdx = profile.indexOf("(deny network*)");

      assert.ok(homeDenyIdx !== -1, "Expected HOME_DIR read deny rule");
      assert.ok(v2PythonAllowIdx !== -1, "Expected V2_PYTHON_READ_0 allow rule");
      assert.ok(sshNetDenyIdx !== -1, "Expected SSH_SOCK_0 network-outbound deny rule");
      assert.ok(sshReadDenyIdx !== -1, "Expected SSH_SOCK_0 file-read* deny rule");
      assert.ok(netDenyIdx !== -1, "Expected (deny network*) rule");

      assert.ok(
        v2PythonAllowIdx > homeDenyIdx,
        "V2_PYTHON_READ_0 allow MUST come AFTER HOME_DIR deny so macOS Seatbelt last-match-wins allows Python imports",
      );
      assert.ok(
        v2PythonAllowIdx < sshNetDenyIdx && v2PythonAllowIdx < sshReadDenyIdx,
        "V2_PYTHON_READ_0 allow MUST come BEFORE SSH_SOCK_0 socket denies so socket denies always win",
      );
      assert.ok(netDenyIdx > sshReadDenyIdx, "(deny network*) must appear at the end of the combined profile");
      assert.ok(wrapped.args.includes("V2_PYTHON_READ_0=/Users/scientist/miniconda3"));
    } finally {
      if (prevSock === undefined) delete process.env.SSH_AUTH_SOCK;
      else process.env.SSH_AUTH_SOCK = prevSock;
    }
  });

  test("HTTP Web-off (allowWebSearch === false) returns 403 across all search & remote-add routes, defaults POST /search to recommendOnly: true, and wires boardsFolder into denyReadFolders", async (t) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v14-weboff-")));
    const boardsFolder = path.join(root, "boards");
    const appDataFolder = path.join(root, "app-data");
    const packageCacheFolder = path.join(appDataFolder, "package-cache");
    const pythonsFolder = path.join(appDataFolder, "pythons");
    await mkdir(boardsFolder, { recursive: true });
    await mkdir(packageCacheFolder, { recursive: true });
    await mkdir(pythonsFolder, { recursive: true });

    const observedRunRequests: RunRequest[] = [];
    const fakeProgram: AgentProgram = {
      name: "Claude Code",
      defaultChoice: { model: "sonnet", effort: "medium" },
      async listModels() {
        return [{ name: "sonnet", displayName: "Sonnet", efforts: ["medium"] }];
      },
      startRun(request) {
        observedRunRequests.push(request);
        return {
          done: Promise.resolve(),
          stop: async () => {},
        };
      },
    };

    const router = createV2ServerRouter({
      boardsFolder,
      appDataFolder,
      agentPrograms: [fakeProgram],
      packageCacheFolder,
      pythonsFolder,
      uvPath: "/usr/bin/env",
      sandboxMode: "workspace-only",
      openSourcePage: async () => {},
    });

    const server: Server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const handled = await router.handle(req, res, url);
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

    try {
      const projectId = "weboff-guard-proj";
      const projectDir = path.join(boardsFolder, projectId);
      const now = new Date().toISOString();
      await createProjectFolder(projectDir, {
        id: projectId,
        title: "Web Off Guard Study",
        question: "Does Compound X improve outcome?",
        createdAt: now,
        updatedAt: now,
      });
      const seeded = await readProject(projectDir);
      await writeProject(projectDir, {
        ...seeded,
        claims: [
          {
            id: "claim-1",
            text: "Compound X improves outcome.",
            evidence: [],
            authoredBy: { actor: "scientist" },
            createdAt: now,
            updatedAt: now,
          },
        ],
      });
      await upsertRecommendedSources(projectDir, [
        {
          id: "rec-remote-1",
          title: "Remote Paper",
          url: "https://example.org/paper.pdf",
          kind: "paper",
          reason: "Relevant external paper",
          discoveredAt: now,
        },
      ]);
      // Confirm Web search is OFF on disk.
      await setAllowWebSearch(projectDir, false);

      const post = async (route: string, body: Record<string, unknown>) => {
        const resp = await fetch(`${baseUrl}${route}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        return { status: resp.status, body: (await resp.json()) as Record<string, unknown> };
      };

      // 1. Interactive POST /search -> 403
      const rSearch = await post(`/api/v2/projects/${projectId}/search`, { query: "Compound X", kind: "papers" });
      assert.equal(rSearch.status, 403, "POST /search must return 403 when Web is off");

      // 2. Per-finding POST /search (with claimId) -> 403
      const rClaimSearch = await post(`/api/v2/projects/${projectId}/search`, {
        claimId: "claim-1",
        query: "Compound X replication",
      });
      assert.equal(rClaimSearch.status, 403, "Per-finding POST /search must return 403 when Web is off");

      // 3. Composer POST /ask with search intent + allowWebSearch: true -> 403
      const rComposer = await post(`/api/v2/projects/${projectId}/ask`, {
        prompt: "Search PubMed for Compound X trials",
        allowWebSearch: true,
      });
      assert.equal(rComposer.status, 403, "Composer POST /ask search must return 403 when Web is off");

      // 4. Remote recommendation POST /recommendations/:id/add -> 403
      const rAddRec = await post(`/api/v2/projects/${projectId}/recommendations/rec-remote-1/add`, {
        analyze: false,
      });
      assert.equal(rAddRec.status, 403, "Remote recommendation Add must return 403 when Web is off");

      // 5. Full Auto POST /autopilot/start with explicit allowWebSearch: true -> 403
      const rAutopilot = await post(`/api/v2/projects/${projectId}/autopilot/start`, {
        mode: "full-auto",
        scope: "all",
        maxDurationMs: 10_000,
        maxRuns: 1,
        stopWhen: "budget",
        allowWebSearch: true,
      });
      assert.equal(rAutopilot.status, 403, "POST /autopilot/start with allowWebSearch: true must return 403 when Web is off");

      // 6. Enable Web search -> POST /search defaults recommendOnly: true on server & passes boardsFolder into denyReadFolders!
      await setAllowWebSearch(projectDir, true);
      let capturedSearchOpts: Record<string, unknown> | undefined;
      const origStartSearch = V2AgentRunner.prototype.startSearchRun;
      t.mock.method(
        V2AgentRunner.prototype,
        "startSearchRun",
        async function (this: V2AgentRunner, pId: string, pDir: string, opts?: Record<string, unknown>) {
          capturedSearchOpts = opts;
          return origStartSearch.call(this, pId, pDir, opts);
        },
      );

      const rAllowed = await post(`/api/v2/projects/${projectId}/search`, { query: "Compound X", kind: "papers" });
      assert.equal(rAllowed.status, 202);
      assert.equal(
        capturedSearchOpts?.recommendOnly,
        true,
        "Interactive POST /search must default to recommendOnly: true on the server",
      );
      assert.equal(capturedSearchOpts?.requirePersistedWebSearch, true);

      // Wait briefly for Turn A startRun to record its RunRequest.
      for (let i = 0; i < 40 && observedRunRequests.length === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const webReq = observedRunRequests.find((r) => r.webAccess === true);
      assert.ok(webReq !== undefined, "Expected Turn A web discovery run to launch");
      assert.ok(
        webReq.denyReadFolders?.some((f) => path.resolve(f) === path.resolve(boardsFolder)),
        `Expected boardsFolder (${boardsFolder}) in denyReadFolders, got: ${JSON.stringify(webReq.denyReadFolders)}`,
      );
    } finally {
      await router.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });

  test("Fix #3: addRecommendedSourceToProject blocks direct Web-off calls, aborts mid-flight downloads on PATCH /search-settings Web OFF, and re-checks before promotion", async (t) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v131-rec-toctou-")));
    const boardsFolder = path.join(root, "boards");
    const scratchDir = path.join(root, "scratch");
    await mkdir(boardsFolder, { recursive: true });
    await mkdir(scratchDir, { recursive: true });

    const projectId = "rec-toctou-proj";
    const projectDir = path.join(boardsFolder, projectId);
    await createProjectFolder(projectDir, {
      id: projectId,
      title: "Recommendation Web-off TOCTOU",
      question: "Does Compound X replicate externally?",
    });
    await upsertRecommendedSources(projectDir, [
      {
        id: "rec-paper-1",
        url: "https://example.org/compound-x-trial.pdf",
        kind: "paper",
        title: "Compound X Multicenter Trial",
        reason: "External replication paper",
        directFetchable: true,
      },
    ]);

    const fakeProgram: AgentProgram = {
      name: "Codex",
      defaultChoice: { model: "gpt-5.4" },
      async listModels() {
        return [{ name: "gpt-5.4", displayName: "GPT-5.4", efforts: [] }];
      },
      startRun() {
        return { done: Promise.resolve(), stop: async () => {} };
      },
    };

    const runner = new V2AgentRunner({
      agentPrograms: [fakeProgram],
      packageCacheFolder: path.join(root, "pkg-cache"),
      pythonsFolder: path.join(root, "pythons"),
      uvPath: "uv",
      sandboxMode: "workspace-only",
      scratchRootFolder: scratchDir,
    });

    const router = createV2ServerRouter({
      boardsFolder,
      agentPrograms: [fakeProgram],
      packageCacheFolder: path.join(root, "pkg-cache"),
      pythonsFolder: path.join(root, "pythons"),
      uvPath: "uv",
      sandboxMode: "workspace-only",
      openSourcePage: async () => {},
    });

    const server: Server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      void router.handle(req, res, url).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. Direct call to addRecommendedSourceToProject when persisted allowWebSearch === false MUST fail cleanly
      // without invoking downloadPaperFn or marking the recommendation unfetchable!
      let directDownloadCalled = false;
      const directOff = await runner.addRecommendedSourceToProject(projectId, projectDir, "rec-paper-1", {
        downloadPaperFn: async () => {
          directDownloadCalled = true;
          return {
            ok: true,
            sourceKind: "pdf",
            bytes: Buffer.from("%PDF-1.4\n"),
            bytesDownloaded: 9,
            fileName: "trial.pdf",
            finalUrl: "https://example.org/compound-x-trial.pdf",
          };
        },
      });
      assert.equal(directOff.ok, false, "Direct addRecommendedSourceToProject must fail when Web is off");
      assert.equal(directDownloadCalled, false, "downloadPaperFn must NOT be called when Web is off");
      const recAfterDirectOff = (await readSearchState(projectDir)).recommendedSources.find((r) => r.id === "rec-paper-1");
      assert.equal(recAfterDirectOff?.directFetchable, true, "Web-off rejection must NOT mark recommendation unfetchable");

      // 2. Mid-flight TOCTOU via HTTP: start POST /recommendations/:id/add while Web is ON,
      // flip Web OFF via PATCH /search-settings during download -> AbortSignal aborts, HTTP returns 403,
      // nothing is promoted into sources/fetched/, and recommendation stays directFetchable: true!
      await setAllowWebSearch(projectDir, true);

      let downloadStartedResolve!: () => void;
      const downloadStarted = new Promise<void>((r) => {
        downloadStartedResolve = r;
      });
      let observedSignal: AbortSignal | undefined;

      const origAdd = V2AgentRunner.prototype.addRecommendedSourceToProject;
      t.mock.method(
        V2AgentRunner.prototype,
        "addRecommendedSourceToProject",
        function (
          this: V2AgentRunner,
          pId: string,
          pDir: string,
          recId: string,
          opts?: Parameters<V2AgentRunner["addRecommendedSourceToProject"]>[3],
        ) {
          observedSignal = opts?.signal;
          return origAdd.call(this, pId, pDir, recId, {
            ...opts,
            downloadPaperFn: async (_url, _stem, sig) => {
              downloadStartedResolve();
              await new Promise<void>((resolve) => {
                if (sig.aborted) {
                  resolve();
                  return;
                }
                sig.addEventListener("abort", () => resolve(), { once: true });
              });
              return { ok: false, reason: "aborted", bytesDownloaded: 0 };
            },
          });
        },
      );

      const addReqPromise = fetch(`${baseUrl}/api/v2/projects/${projectId}/recommendations/rec-paper-1/add`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ analyze: false }),
      });

      await downloadStarted;
      assert.ok(observedSignal !== undefined, "handleAddRecommendation must pass an AbortSignal");
      assert.equal(observedSignal.aborted, false);

      // Flip Web OFF while download is in flight!
      const toggleOffResp = await fetch(`${baseUrl}/api/v2/projects/${projectId}/search-settings`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ allowWebSearch: false }),
      });
      assert.equal(toggleOffResp.status, 200);
      assert.equal(observedSignal.aborted, true, "PATCH /search-settings allowWebSearch=false must abort in-flight recommendation download");

      const addResp = await addReqPromise;
      assert.equal(addResp.status, 403, "Aborted recommendation add due to Web OFF must return 403");
      const projAfterAbort = await readProject(projectDir);
      assert.equal((projAfterAbort.fetchedSources ?? []).length, 0, "No file may be promoted after mid-flight Web OFF");
      const recAfterAbort = (await readSearchState(projectDir)).recommendedSources.find((r) => r.id === "rec-paper-1");
      assert.equal(recAfterAbort?.directFetchable, true, "Aborted Web-off download must NOT mark recommendation unfetchable");

      // 3. Race right before promotion (download resolves with valid PDF bytes AFTER Web flipped OFF, without AbortSignal):
      // re-check inside withProjectLock must still refuse promotion!
      t.mock.restoreAll();
      await setAllowWebSearch(projectDir, true);
      const lateFlipResult = await runner.addRecommendedSourceToProject(projectId, projectDir, "rec-paper-1", {
        downloadPaperFn: async () => {
          await setAllowWebSearch(projectDir, false);
          return {
            ok: true,
            sourceKind: "pdf",
            bytes: Buffer.from("%PDF-1.4\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n"),
            bytesDownloaded: 44,
            fileName: "trial.pdf",
            finalUrl: "https://example.org/compound-x-trial.pdf",
          };
        },
      });
      assert.equal(lateFlipResult.ok, false, "Promotion must be blocked when allowWebSearch flips off before lock");
      assert.equal((await readProject(projectDir)).fetchedSources?.length ?? 0, 0);
    } finally {
      await runner.close();
      await router.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });
});
