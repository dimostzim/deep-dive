// Tests for Ticket 32: clean top bar (no raw commands), initial board run state,
// manual PDF add fallback copy/button, confined source deletion, and persisted "Remove source".

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { RunRequest } from "../src/agent-programs/agent-program.ts";
import { FakeAgentProgram, type FakeCard } from "../src/agent-programs/fake-agent-program.ts";
import { BoardStore, buildActiveProcesses, InvalidBoardRequest } from "../src/server/board-store.ts";
import { CARD_STYLE } from "../src/server/figure-style.ts";
import { DEFAULT_PAPER_DOWNLOAD } from "../src/server/paper-download.ts";
import { pinUvDownload } from "../src/server/python-environment.ts";
import { ADDED_SOURCES_HEADER, startServer, type RunningServer } from "../src/server/server.ts";
import type { AddSuggestedPaperResponse, BoardReport, CardView, RunReport } from "../src/shared/api.ts";
import { makeGrowthCard } from "./growth-card.ts";
import { writeTinyPaper } from "./tiny-paper.ts";

const execFileAsync = promisify(execFile);
const DIST_RENDERER_FOLDER = fileURLToPath(new URL("../dist/renderer", import.meta.url));
const SRC_RENDERER_FOLDER = fileURLToPath(new URL("../src/renderer", import.meta.url));
const STAND_IN_UV_FOLDER = fileURLToPath(new URL("stand-in-uv", import.meta.url));

function makePaperSuggestionCard(id: string, title: string, link: string): FakeCard {
  return {
    id,
    html: `<!doctype html><html><head><meta name="card-width" content="1"><style>${CARD_STYLE}</style></head><body><div class="figure"><svg width="140" height="70"></svg></div><h1>${title}</h1><p>Suggested paper ${title}.</p></body></html>`,
    record: {
      kind: "suggestion",
      agentProgram: "fake agent program",
      model: "fake-model",
      date: "2026-12-10",
      reason: `Read ${title}.`,
      link,
      followUpQuestion: `How does ${title} compare?`,
    },
  };
}

describe("buildActiveProcesses initial board run label", () => {
  const sampleRun: RunReport = {
    startedAt: "2026-12-10T18:00:00.000Z",
    progress: 'bash -lc "python3 analyze.py"',
    isNextRunWaiting: false,
    agentProgramChoice: { agentProgram: "Fake", model: "fake-model" },
  };

  test('labels a 0-card board run "Initializing board" and switches to "Board update" once at least one card exists', () => {
    const initProcesses = buildActiveProcesses(sampleRun, [], [], new Map());
    assert.equal(initProcesses.length, 1);
    assert.equal(initProcesses[0]!.source, "board-run");
    assert.equal(initProcesses[0]!.title, "Initializing board");
    assert.equal(initProcesses[0]!.status, sampleRun.progress);

    const card: CardView = {
      id: "overview",
      width: 2,
      version: "v1",
      pinned: false,
      thumbsUp: false,
      isNew: true,
    };
    const updateProcesses = buildActiveProcesses({ ...sampleRun, isNextRunWaiting: true }, [], [card], new Map([["overview", "Overview"]]));
    assert.equal(updateProcesses.length, 1);
    assert.equal(updateProcesses[0]!.title, "Board update");
    assert.equal(updateProcesses[0]!.status, `${sampleRun.progress} (next run waiting)`);
  });
});

describe("POST /sources header, persisted suggestion sources, and confined DELETE /sources/:sourceName", () => {
  let root: string;
  let boardsFolder: string;
  let dataFolder: string;
  let sourceCsv: string;
  let remoteServer: Server;
  let remoteOrigin: string;
  let validPdf: Buffer;
  let server: RunningServer | undefined;
  let fakeAgent: FakeAgentProgram;

  function apiFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    for (const [k, v] of Object.entries(server!.authHeaders)) {
      if (!headers.has(k)) headers.set(k, v);
    }
    return fetch(input, { ...init, headers });
  }

  async function waitUntilIdle(boardId: string): Promise<BoardReport> {
    for (let i = 0; i < 150; i++) {
      const board = (await (await apiFetch(`${server!.url}api/boards/${encodeURIComponent(boardId)}`)).json()) as BoardReport;
      if (board.run === null && board.targetedRuns.length === 0) return board;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("Board run did not finish");
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "deep-dive-ticket32-server-"));
    boardsFolder = path.join(root, "boards");
    dataFolder = path.join(root, "data");
    await Promise.all([mkdir(boardsFolder, { recursive: true }), mkdir(dataFolder, { recursive: true })]);
    sourceCsv = path.join(root, "growth.csv");
    await writeFile(sourceCsv, "strain,od\nA,0.5\nB,0.9\n");

    const pdfPath = path.join(root, "sample.pdf");
    await writeTinyPaper(pdfPath);
    validPdf = await readFile(pdfPath);

    remoteServer = createServer((req, res) => {
      if (req.url === "/open.pdf") {
        res.writeHead(200, { "Content-Type": "application/pdf" });
        res.end(validPdf);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((resolve) => remoteServer.listen(0, "127.0.0.1", resolve));
    remoteOrigin = `http://127.0.0.1:${(remoteServer.address() as AddressInfo).port}`;

    fakeAgent = new FakeAgentProgram([
      makeGrowthCard("overview", "Overview"),
      makePaperSuggestionCard("paper-a", "Open Access Paper", `${remoteOrigin}/open.pdf`),
      makePaperSuggestionCard("paper-b", "Manual Paper", `${remoteOrigin}/missing.pdf`),
    ]);

    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder: SRC_RENDERER_FOLDER,
      agentPrograms: [fakeAgent],
      cardCheckIntervalMs: 15,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      paperDownload: { ...DEFAULT_PAPER_DOWNLOAD, allowPrivateAddresses: true },
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    await new Promise<void>((resolve) => remoteServer.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });

  async function createBoard(name = "Sources Board"): Promise<BoardReport> {
    const resp = await apiFetch(`${server!.url}api/boards`, {
      method: "POST",
      body: JSON.stringify({ name, sourcePaths: [sourceCsv], interestLine: "" }),
    });
    assert.equal(resp.status, 201);
    const created = (await resp.json()) as BoardReport;
    return await waitUntilIdle(created.id);
  }

  test("POST /sources exposes X-Deep-Dive-Added-Sources (including duplicates and Unicode) and persists optional suggestionCardId mapping", async () => {
    const board = await createBoard("Header & Mapping");
    const enc = encodeURIComponent(board.id);

    const file1 = path.join(root, "manual-study.pdf");
    await writeFile(file1, validPdf);
    const unicodeFile = path.join(root, "αβγ-study.pdf");
    await writeFile(unicodeFile, validPdf);
    // Pinned, so that the app keeps the suggestion card once cards made from the papers added from it are shown.
    const pinResp = await apiFetch(`${server!.url}api/boards/${enc}/cards/paper-b/actions`, { method: "POST", body: JSON.stringify({ action: "pin" }) });
    assert.equal(pinResp.status, 200);

    // 1. Add with suggestionCardId -> header returns exact saved names, BoardReport exposes addedSources on paper-b.
    const firstResp = await apiFetch(`${server!.url}api/boards/${enc}/sources`, {
      method: "POST",
      body: JSON.stringify({ sourcePaths: [file1, unicodeFile], suggestionCardId: "paper-b" }),
    });
    assert.equal(firstResp.status, 201);
    const firstHeader = firstResp.headers.get(ADDED_SOURCES_HEADER);
    assert.ok(firstHeader !== null);
    assert.deepEqual(JSON.parse(firstHeader), ["manual-study.pdf", "αβγ-study.pdf"]);
    const firstBoard = (await firstResp.json()) as BoardReport;
    const paperB = firstBoard.cards.find((c) => c.id === "paper-b")?.suggestion;
    assert.equal(paperB?.kind, "paper");
    assert.deepEqual(paperB.addedSources, ["manual-study.pdf", "αβγ-study.pdf"]);
    await waitUntilIdle(board.id);

    // 2. Adding duplicate filename returns numbered filename in header without breaking BoardReport.
    const dupResp = await apiFetch(`${server!.url}api/boards/${enc}/sources`, {
      method: "POST",
      body: JSON.stringify({ sourcePaths: [file1] }),
    });
    assert.equal(dupResp.status, 201);
    assert.deepEqual(JSON.parse(dupResp.headers.get(ADDED_SOURCES_HEADER)!), ["manual-study 2.pdf"]);
    await waitUntilIdle(board.id);

    // 3. Invalid suggestionCardId (non-paper or missing) is rejected cleanly without copying files.
    const extraFile = path.join(root, "should-not-copy.pdf");
    await writeFile(extraFile, validPdf);
    assert.equal(
      (
        await apiFetch(`${server!.url}api/boards/${enc}/sources`, {
          method: "POST",
          body: JSON.stringify({ sourcePaths: [extraFile], suggestionCardId: "overview" }),
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await apiFetch(`${server!.url}api/boards/${enc}/sources`, {
          method: "POST",
          body: JSON.stringify({ sourcePaths: [extraFile], suggestionCardId: "missing-card" }),
        })
      ).status,
      404,
    );
    const sourcesAfterBad = await readdir(path.join(boardsFolder, board.id, "sources"));
    assert.ok(!sourcesAfterBad.includes("should-not-copy.pdf"));

    // 4. DELETE removes the source, clears it from paper-b.addedSources, and does not start a board run.
    const del1 = await apiFetch(`${server!.url}api/boards/${enc}/sources/${encodeURIComponent("manual-study.pdf")}`, {
      method: "DELETE",
    });
    assert.equal(del1.status, 200);
    const boardAfterDel1 = (await del1.json()) as BoardReport;
    assert.equal(boardAfterDel1.run, null);
    const paperBAfterDel1 = boardAfterDel1.cards.find((c) => c.id === "paper-b")?.suggestion;
    assert.equal(paperBAfterDel1?.kind, "paper");
    assert.deepEqual(paperBAfterDel1.addedSources, ["αβγ-study.pdf"]);

    const del2 = await apiFetch(`${server!.url}api/boards/${enc}/sources/${encodeURIComponent("αβγ-study.pdf")}`, {
      method: "DELETE",
    });
    assert.equal(del2.status, 200);
    const boardAfterDel2 = (await del2.json()) as BoardReport;
    const paperBAfterDel2 = boardAfterDel2.cards.find((c) => c.id === "paper-b")?.suggestion;
    assert.equal(paperBAfterDel2?.kind, "paper");
    assert.equal(paperBAfterDel2.addedSources, undefined);
  });

  test("a suggestion card named like a built-in JavaScript property is read before and after its paper is downloaded", async () => {
    fakeAgent.cards = [
      makeGrowthCard("overview", "Overview"),
      makePaperSuggestionCard("constructor", "Built-in Name Paper", `${remoteOrigin}/open.pdf`),
      makePaperSuggestionCard("toString", "Another Built-in Name", `${remoteOrigin}/missing.pdf`),
    ];
    const board = await createBoard("Built-in Names");
    const enc = encodeURIComponent(board.id);
    assert.deepEqual(board.cards.map((card) => card.id.replace(/^s-[0-9a-f]{6}-/, "s-<run>-")).sort(), ["constructor", "overview", "s-<run>-growth", "toString"]);
    assert.equal(board.cards.find((card) => card.id === "constructor")?.suggestion?.addedSources, undefined);

    const addResp = await apiFetch(`${server!.url}api/boards/${enc}/cards/constructor/add-source`, { method: "POST" });
    assert.equal(addResp.status, 201);
    await waitUntilIdle(board.id);
    const reread = (await (await apiFetch(`${server!.url}api/boards/${enc}`)).json()) as BoardReport;
    assert.deepEqual(reread.cards.find((card) => card.id === "constructor")?.suggestion?.addedSources, ["open.pdf"]);
    assert.equal(reread.cards.find((card) => card.id === "toString")?.suggestion?.addedSources, undefined);
  });

  test("add-source persists addedSources across board reads and clears when removed via DELETE /sources/:sourceName", async () => {
    const board = await createBoard("Add-source Persistence");
    const enc = encodeURIComponent(board.id);

    const addResp = await apiFetch(`${server!.url}api/boards/${enc}/cards/paper-a/add-source`, { method: "POST" });
    assert.equal(addResp.status, 201);
    const addBody = (await addResp.json()) as AddSuggestedPaperResponse;
    assert.equal(addBody.status, "added");
    assert.equal(addBody.sourceName, "open.pdf");
    const paperAInResp = addBody.board.cards.find((c) => c.id === "paper-a")?.suggestion;
    assert.equal(paperAInResp?.kind, "paper");
    assert.deepEqual(paperAInResp.addedSources, ["open.pdf"]);
    await waitUntilIdle(board.id);

    // Re-read board -> addedSources still persisted.
    const reread = (await (await apiFetch(`${server!.url}api/boards/${enc}`)).json()) as BoardReport;
    const paperAReread = reread.cards.find((c) => c.id === "paper-a")?.suggestion;
    assert.equal(paperAReread?.kind, "paper");
    assert.deepEqual(paperAReread.addedSources, ["open.pdf"]);

    // DELETE removes open.pdf and clears persisted addedSources.
    const delResp = await apiFetch(`${server!.url}api/boards/${enc}/sources/${encodeURIComponent("open.pdf")}`, {
      method: "DELETE",
    });
    assert.equal(delResp.status, 200);
    const afterDel = (await delResp.json()) as BoardReport;
    const paperAAfterDel = afterDel.cards.find((c) => c.id === "paper-a")?.suggestion;
    assert.equal(paperAAfterDel?.kind, "paper");
    assert.equal(paperAAfterDel.addedSources, undefined);
    const remainingSources = await readdir(path.join(boardsFolder, board.id, "sources"));
    assert.ok(!remainingSources.includes("open.pdf"));

    // External deletion prunes stale suggestion mapping on board read, so later dragging an unrelated file
    // with the same name does NOT revive addedSources on paper-a.
    const readdResp = await apiFetch(`${server!.url}api/boards/${enc}/cards/paper-a/add-source`, { method: "POST" });
    assert.equal(readdResp.status, 201);
    await waitUntilIdle(board.id);

    await rm(path.join(boardsFolder, board.id, "sources", "open.pdf"));
    const afterExternalDelete = (await (await apiFetch(`${server!.url}api/boards/${enc}`)).json()) as BoardReport;
    const paperAAfterExternal = afterExternalDelete.cards.find((c) => c.id === "paper-a")?.suggestion;
    assert.equal(paperAAfterExternal?.kind, "paper");
    assert.equal(paperAAfterExternal.addedSources, undefined);

    const unrelatedSameName = path.join(root, "open.pdf");
    await writeFile(unrelatedSameName, validPdf);
    const dragResp = await apiFetch(`${server!.url}api/boards/${enc}/sources`, {
      method: "POST",
      body: JSON.stringify({ sourcePaths: [unrelatedSameName] }),
    });
    assert.equal(dragResp.status, 201);
    const afterUnrelatedDrag = (await dragResp.json()) as BoardReport;
    const paperAAfterDrag = afterUnrelatedDrag.cards.find((c) => c.id === "paper-a")?.suggestion;
    assert.equal(paperAAfterDrag?.kind, "paper");
    assert.equal(paperAAfterDrag.addedSources, undefined, "Pruned mapping must not revive for an unrelated file with the same name");
    await waitUntilIdle(board.id);

    // POST /sources refuses filenames with backslashes or leading dots cleanly (matching DELETE/mapping rules).
    const backslashFile = path.join(root, "bad\\name.pdf");
    const hiddenFile = path.join(root, ".dotfile.pdf");
    await writeFile(backslashFile, validPdf);
    await writeFile(hiddenFile, validPdf);
    assert.equal(
      (await apiFetch(`${server!.url}api/boards/${enc}/sources`, { method: "POST", body: JSON.stringify({ sourcePaths: [backslashFile] }) })).status,
      400,
    );
    assert.equal(
      (await apiFetch(`${server!.url}api/boards/${enc}/sources`, { method: "POST", body: JSON.stringify({ sourcePaths: [hiddenFile] }) })).status,
      400,
    );
  });

  test("DELETE /sources/:sourceName strictly enforces confinement and refuses traversal, slashes, hidden names, symlinks, directories, case mismatches, and missing files", async () => {
    const board = await createBoard("Confinement");
    const enc = encodeURIComponent(board.id);
    const boardFolder = path.join(boardsFolder, board.id);
    const sourcesFolder = path.join(boardFolder, "sources");

    // Create targets that must NEVER be deleted:
    // - outside file referenced by a symlink inside sources/
    // - hidden file inside sources/
    // - subdirectory inside sources/
    // - board.json outside sources/
    const outsideSecret = path.join(root, "outside-secret.txt");
    await writeFile(outsideSecret, "do not delete");
    await symlink(outsideSecret, path.join(sourcesFolder, "escape-link.pdf"));
    await symlink(path.join(sourcesFolder, "growth.csv"), path.join(sourcesFolder, "internal-link.csv"));
    await writeFile(path.join(sourcesFolder, ".hidden.pdf"), "hidden");
    await mkdir(path.join(sourcesFolder, "subdir"));
    await writeFile(path.join(sourcesFolder, "subdir", "nested.pdf"), "nested");

    const badRequests: [string, number][] = [
      ["%2e%2e", 404],
      ["%2e", 400],
      [encodeURIComponent("../board.json"), 400],
      [encodeURIComponent("..\\board.json"), 400],
      [encodeURIComponent("subdir/nested.pdf"), 400],
      [encodeURIComponent(".hidden.pdf"), 400],
      [encodeURIComponent("escape-link.pdf"), 400],
      [encodeURIComponent("internal-link.csv"), 400],
      [encodeURIComponent("subdir"), 400],
      [encodeURIComponent("does-not-exist.pdf"), 404],
      [encodeURIComponent("GROWTH.CSV"), 404],
    ];

    for (const [encodedName, expectedStatus] of badRequests) {
      const resp = await apiFetch(`${server!.url}api/boards/${enc}/sources/${encodedName}`, {
        method: "DELETE",
      });
      assert.equal(resp.status, expectedStatus, `Expected ${expectedStatus} for DELETE ${encodedName}, got ${resp.status}`);
    }

    // Direct store calls also refuse dot segments, empty names, and NUL bytes with InvalidBoardRequest.
    const directStore = new BoardStore(boardsFolder, { agentProgram: "Fake", model: "fake-model" }, dataFolder);
    for (const invalidName of ["", ".", "..", "a\0b.pdf", "../board.json"]) {
      await assert.rejects(() => directStore.removeSource(board.id, invalidName), InvalidBoardRequest);
    }

    // Missing board -> 404; cross-site -> 403.
    assert.equal(
      (await apiFetch(`${server!.url}api/boards/missing-board/sources/growth.csv`, { method: "DELETE" })).status,
      404,
    );
    assert.equal(
      (
        await apiFetch(`${server!.url}api/boards/${enc}/sources/growth.csv`, {
          method: "DELETE",
          headers: { "sec-fetch-site": "cross-site" },
        })
      ).status,
      403,
    );

    // Verify all protected files and directories survived untouched.
    assert.equal(await readFile(outsideSecret, "utf8"), "do not delete");
    assert.equal(await readFile(path.join(sourcesFolder, ".hidden.pdf"), "utf8"), "hidden");
    assert.equal(await readFile(path.join(sourcesFolder, "subdir", "nested.pdf"), "utf8"), "nested");
    assert.ok((await stat(path.join(boardFolder, "board.json"))).isFile());
    assert.ok((await stat(path.join(sourcesFolder, "growth.csv"))).isFile());

    // Symlinked sources/ directory itself must refuse deletion and never touch external files.
    const outsideDir = path.join(root, "outside-sources");
    await mkdir(outsideDir);
    await writeFile(path.join(outsideDir, "victim.pdf"), "keep me");
    await rm(sourcesFolder, { recursive: true, force: true });
    await symlink(outsideDir, sourcesFolder);

    const symlinkDirResp = await apiFetch(`${server!.url}api/boards/${enc}/sources/victim.pdf`, { method: "DELETE" });
    assert.ok(symlinkDirResp.status === 400 || symlinkDirResp.status === 404, `Unexpected status ${symlinkDirResp.status}`);
    assert.equal(await readFile(path.join(outsideDir, "victim.pdf"), "utf8"), "keep me");
  });
});

describe("Ticket 32 headless Chromium UI: clean top bar, initial board state, manual PDF add, and Remove source", () => {
  let root: string;
  let boardsFolder: string;
  let dataFolder: string;
  let server: RunningServer | undefined;
  let webServer: Server | undefined;
  let controlServer: Server | undefined;
  let releaseWaiters: (() => void)[] = [];
  let isHolding = false;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "deep-dive-ticket32-ui-"));
    boardsFolder = path.join(root, "boards");
    dataFolder = path.join(root, "data");
    await Promise.all([mkdir(boardsFolder, { recursive: true }), mkdir(dataFolder, { recursive: true })]);
    releaseWaiters = [];
    isHolding = false;
  });

  afterEach(async () => {
    isHolding = false;
    for (const release of releaseWaiters.splice(0)) release();
    await server?.close();
    server = undefined;
    if (controlServer !== undefined) {
      await new Promise<void>((resolve) => controlServer!.close(() => resolve()));
      controlServer = undefined;
    }
    if (webServer !== undefined) {
      await new Promise<void>((resolve) => webServer!.close(() => resolve()));
      webServer = undefined;
    }
    await rm(root, { recursive: true, force: true });
  });

  test("top bar hides raw commands while dropdown keeps them, 0-card init state renders cleanly, and paper suggestion manual-add + Remove source persist across board reopen", { timeout: 120_000 }, async (t) => {
    const hasDistRenderer = await stat(path.join(DIST_RENDERER_FOLDER, "index.html"))
      .then((info) => info.isFile())
      .catch(() => false);
    if (!hasDistRenderer) {
      t.skip("dist/renderer is not built yet; run npm run build first");
      return;
    }
    const hasPlaywright = await execFileAsync("python3", ["-c", "import playwright.sync_api"], { timeout: 10_000 })
      .then(() => true)
      .catch(() => false);
    if (!hasPlaywright) {
      t.skip("Python Playwright is not installed on this host");
      return;
    }

    const pdfPath = path.join(root, "open-paper.pdf");
    await writeTinyPaper(pdfPath);
    const validPdf = await readFile(pdfPath);

    const manualPdfPath = path.join(root, "manual-paper.pdf");
    await writeFile(manualPdfPath, validPdf);

    webServer = createServer((req, res) => {
      if (req.url === "/open-paper.pdf") {
        res.writeHead(200, { "Content-Type": "application/pdf" });
        res.end(validPdf);
      } else if (req.url === "/blocked-paper") {
        res.writeHead(403, { "Content-Type": "text/html" });
        res.end("<html><body>Access Denied</body></html>");
      } else if (req.url === "/paywall-abstract") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          "<!doctype html><html><head><title>Paywalled Abstract</title></head>" +
            "<body><article><p>Summary of bacterial lag phase kinetics across glucose shifts. Subscribe to read the full article or access through your institution.</p></article></body></html>",
        );
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((resolve) => webServer!.listen(0, "127.0.0.1", resolve));
    const webOrigin = `http://127.0.0.1:${(webServer.address() as AddressInfo).port}`;

    const sourceCsv = path.join(root, "growth.csv");
    await writeFile(sourceCsv, "strain,od\nA,0.5\nB,0.9\n");

    const rawShellCommand = 'bash -lc "python3 -c \'import pandas; print(42)\'"';

    const fakeAgent = new FakeAgentProgram(
      [
        makeGrowthCard("overview", "Growth Overview"),
        makePaperSuggestionCard("blocked-paper", "Blocked Journal Paper", `${webOrigin}/blocked-paper`),
        makePaperSuggestionCard("paywall-paper", "Paywalled Abstract Paper", `${webOrigin}/paywall-abstract`),
        makePaperSuggestionCard("open-pdf-paper", "Open Access Paper", `${webOrigin}/open-paper.pdf`),
      ],
      () => {
        if (!isHolding) return Promise.resolve();
        return new Promise<void>((resolve) => releaseWaiters.push(resolve));
      },
    );
    const origStartRun = fakeAgent.startRun.bind(fakeAgent);
    fakeAgent.startRun = (request: RunRequest, reportProgress: (message: string) => void) => {
      reportProgress(rawShellCommand);
      return origStartRun(request, (msg) => reportProgress(msg === "Writing cards" ? rawShellCommand : rawShellCommand));
    };

    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder: DIST_RENDERER_FOLDER,
      agentPrograms: [fakeAgent],
      cardCheckIntervalMs: 25,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      paperDownload: { ...DEFAULT_PAPER_DOWNLOAD, allowPrivateAddresses: true },
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    controlServer = createServer((req, res) => {
      if (req.url === "/release") {
        isHolding = false;
        for (const release of releaseWaiters.splice(0)) release();
      } else if (req.url === "/hold") {
        isHolding = true;
      }
      res.writeHead(200);
      res.end("ok");
    });
    await new Promise<void>((resolve) => controlServer!.listen(0, "127.0.0.1", resolve));
    const controlOrigin = `http://127.0.0.1:${(controlServer.address() as AddressInfo).port}`;

    // Hold the source ingest of the new board so Chromium observes "Initializing board…".
    isHolding = true;
    const createResp = await fetch(`${server.url}api/boards`, {
      method: "POST",
      headers: server.authHeaders,
      body: JSON.stringify({ name: "Init & Manual Add Board", sourcePaths: [sourceCsv], interestLine: "" }),
    });
    assert.equal(createResp.status, 201);
    const created = (await createResp.json()) as BoardReport;
    while (releaseWaiters.length === 0) await new Promise((r) => setTimeout(r, 10));

    const pythonUiCheck = `
import os, re, sys, urllib.request
from playwright.sync_api import sync_playwright

launch_url, control_url, manual_pdf_path, raw_cmd, sources_dir = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]
console_errors = []
page_errors = []

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1280, "height": 840})
    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
    page.on("pageerror", lambda err: page_errors.append(str(err)))

    page.goto(launch_url, wait_until="networkidle")
    page.get_by_role("button", name="Init & Manual Add Board", exact=True).click()

    # 1. 0-card initializing state: the centered board state shows "Initializing board…" and the pill counts the source ingest, with NO raw shell command.
    page.wait_for_selector(".board-initializing")
    page.wait_for_function("() => document.querySelector('.jobs-trigger')?.textContent?.includes('1 running')")
    assert page.locator(".run-status").count() == 0, "Raw .run-status must be removed from top bar"
    assert page.locator(".run-button--stop").count() == 0, "Standalone Stop button must be removed from top bar"
    top_bar_text = page.locator(".top-bar").inner_text()
    assert raw_cmd not in top_bar_text, f"Raw command leaked into top bar: {top_bar_text}"
    assert "bash -lc" not in top_bar_text, f"Raw command leaked into top bar: {top_bar_text}"

    init_text = page.locator(".board-initializing").inner_text()
    assert "Initializing board…" in init_text
    assert "Reading your sources and building the first cards." in init_text
    assert raw_cmd not in init_text
    elapsed = page.locator(".board-initializing-elapsed").inner_text().strip()
    assert re.match(r"^\\d+:\\d{2}(:\\d{2})?$", elapsed), f"Unexpected init timer: {elapsed}"

    # Open dropdown -> raw command, the source ingest, elapsed timer, and Stop ARE inside popover.
    page.locator(".jobs-trigger").click()
    page.wait_for_selector(".jobs-popover")
    popover_text = page.locator(".jobs-popover").inner_text()
    assert "Analyzing growth.csv" in popover_text
    assert raw_cmd in popover_text
    assert page.locator(".process-stop-button").is_visible()

    # Stop the source ingest -> idle 0-card board shows clean .board-empty and "Update board" button; the open Jobs dropdown shows nothing running.
    page.locator(".process-stop-button").click()
    page.wait_for_selector(".board-empty")
    page.wait_for_selector(".jobs-trigger.is-active", state="detached")
    assert page.locator('.jobs-section[aria-label="Running"] .jobs-empty').inner_text() == "Nothing running"
    page.keyboard.press("Escape")
    page.wait_for_selector(".jobs-popover", state="detached")
    empty_text = page.locator(".board-empty").inner_text()
    assert "No cards yet" in empty_text
    assert "Click Update board or send a prompt to get started." in empty_text
    assert page.locator(".run-button", has_text="Update board").is_visible()

    # Release and click "Update board" -> cards appear and initializing/empty states disappear!
    urllib.request.urlopen(f"{control_url}/release").read()
    page.locator(".run-button", has_text="Update board").click()
    page.wait_for_selector('.card[data-card-id="open-pdf-paper"]')
    page.wait_for_selector(".board-initializing", state="detached")
    page.wait_for_selector(".board-empty", state="detached")
    page.wait_for_selector(".jobs-trigger.is-active", state="detached")

    # 2. Subsequent board update with cards present: pill says "1 running", top bar has no raw commands, dropdown has "Board update" + raw command.
    urllib.request.urlopen(f"{control_url}/hold").read()
    page.locator(".run-button", has_text="Update board").click()
    page.wait_for_function("() => document.querySelector('.jobs-trigger')?.textContent?.includes('1 running')")
    assert page.locator(".run-status").count() == 0
    assert page.locator(".run-button--stop").count() == 0
    assert raw_cmd not in page.locator(".top-bar").inner_text()
    page.locator(".jobs-trigger").click()
    page.wait_for_selector(".jobs-popover")
    page.wait_for_function("(cmd) => document.querySelector('.jobs-popover')?.textContent?.includes(cmd)", arg=raw_cmd)
    update_popover = page.locator(".jobs-popover").inner_text()
    assert "Board update" in update_popover
    assert raw_cmd in update_popover
    assert raw_cmd not in page.locator(".top-bar").inner_text()
    page.keyboard.press("Escape")
    page.wait_for_selector(".jobs-popover", state="detached")
    urllib.request.urlopen(f"{control_url}/release").read()
    page.wait_for_selector(".jobs-trigger.is-active", state="detached")

    # 3. Paper suggestion manual-add copy, "Manually add" button, desktop-app hint, and "Remove source" replacement.
    page.evaluate(f"""() => {{
      window.__chooseFilesCalls = 0;
      window.__manualPdfPath = {manual_pdf_path!r};
      window.deepDive = Object.assign({{}}, window.deepDive || {{}}, {{
        chooseFiles: async () => {{
          window.__chooseFilesCalls += 1;
          return [window.__manualPdfPath];
        }}
      }});
    }}""")

    # 3a. Blocked paper (403, canSaveWebSnapshot=false): clicking "Add as source" must NOT open file picker; shows manual copy + "Manually add".
    blocked_card = page.locator('.card[data-card-id="blocked-paper"]')
    blocked_card.locator(".suggestion-action", has_text="Add as source").click()
    blocked_card.locator(".suggestion-action", has_text="Manually add").wait_for(state="visible")
    assert page.evaluate("() => window.__chooseFilesCalls") == 0, "Must not abruptly open native OS file picker on needs-file"
    blocked_status = blocked_card.locator(".suggestion-status").inner_text()
    assert "Could not access or download the PDF (" in blocked_status
    assert "Please download it manually and add it to the board." in blocked_status
    assert blocked_card.locator(".suggestion-fallback-actions").count() == 0

    # Outside-Electron fallback hint when chooseFiles is absent:
    page.evaluate("() => { window.__savedChooseFiles = window.deepDive.chooseFiles; delete window.deepDive.chooseFiles; }")
    blocked_card.locator(".suggestion-action", has_text="Manually add").click()
    page.wait_for_function("""() => document.querySelector('.card[data-card-id="blocked-paper"] .suggestion-status')?.textContent?.includes('Open the desktop app')""")
    page.evaluate("() => { window.deepDive.chooseFiles = window.__savedChooseFiles; }")

    # Click "Manually add" with chooseFiles available -> adds manual-paper.pdf, removes add button, shows "Remove source".
    blocked_card.locator(".suggestion-action", has_text="Manually add").click()
    blocked_card.locator(".suggestion-action", has_text="Remove source").wait_for(state="visible")
    assert page.evaluate("() => window.__chooseFilesCalls") == 1
    assert blocked_card.locator(".suggestion-action", has_text="Add as source").count() == 0
    assert blocked_card.locator(".suggestion-action", has_text="Manually add").count() == 0
    assert "Added as manual-paper.pdf" in blocked_card.locator(".suggestion-status").inner_text()
    page.wait_for_selector(".jobs-trigger.is-active", state="detached")

    # 3b. Paywalled abstract (canSaveWebSnapshot=true): shows manual copy + ", or save the web page as a note." + "Manually add" + "Save web page".
    paywall_card = page.locator('.card[data-card-id="paywall-paper"]')
    paywall_card.locator(".suggestion-action", has_text="Add as source").click()
    paywall_card.locator(".suggestion-action", has_text="Manually add").wait_for(state="visible")
    paywall_save = paywall_card.locator(".suggestion-fallback-actions button", has_text="Save web page")
    paywall_save.wait_for(state="visible")
    assert page.evaluate("() => window.__chooseFilesCalls") == 1, "Paywall fallback must not auto-open file picker"
    paywall_status = paywall_card.locator(".suggestion-status").inner_text()
    assert "Could not access or download the PDF (" in paywall_status
    assert "Please download it manually and add it to the board, or save the web page as a note." in paywall_status

    paywall_save.click()
    paywall_card.locator(".suggestion-action", has_text="Remove source").wait_for(state="visible")
    assert paywall_card.locator(".suggestion-fallback-actions").count() == 0
    assert "Saved web page as paywall-abstract.md" in paywall_card.locator(".suggestion-status").inner_text()
    page.wait_for_selector(".jobs-trigger.is-active", state="detached")

    # 3c. Open-access PDF: auto-downloads and switches directly to "Remove source".
    open_card = page.locator('.card[data-card-id="open-pdf-paper"]')
    open_card.locator(".suggestion-action", has_text="Add as source").click()
    open_card.locator(".suggestion-action", has_text="Remove source").wait_for(state="visible")
    assert "Added as open-paper.pdf" in open_card.locator(".suggestion-status").inner_text()
    page.wait_for_selector(".jobs-trigger.is-active", state="detached")

    # 4. Persistence across board close and reopen: all three added paper cards still show "Remove source".
    page.get_by_role("button", name="Back to the boards").click()
    page.get_by_role("button", name="Init & Manual Add Board", exact=True).wait_for(state="visible")
    page.get_by_role("button", name="Init & Manual Add Board", exact=True).click()
    for cid in ("blocked-paper", "paywall-paper", "open-pdf-paper"):
        page.locator(f'.card[data-card-id="{cid}"] .suggestion-action', has_text="Remove source").wait_for(state="visible")

    # 5. Click "Remove source" on blocked-paper and open-pdf-paper -> deletes files and restores "Add as source" with "Removed source".
    page.locator('.card[data-card-id="blocked-paper"] .suggestion-action', has_text="Remove source").click()
    page.locator('.card[data-card-id="blocked-paper"] .suggestion-action', has_text="Add as source").wait_for(state="visible")
    assert "Removed source" in page.locator('.card[data-card-id="blocked-paper"] .suggestion-status').inner_text()

    page.locator('.card[data-card-id="open-pdf-paper"] .suggestion-action', has_text="Remove source").click()
    page.locator('.card[data-card-id="open-pdf-paper"] .suggestion-action', has_text="Add as source").wait_for(state="visible")
    assert "Removed source" in page.locator('.card[data-card-id="open-pdf-paper"] .suggestion-status').inner_text()

    assert console_errors == [], f"Unexpected console errors before 404 regression test: {console_errors}"

    # 6. External deletion regressions:
    # 6a. Clicking "Remove source" on a file already deleted externally on disk treats 404 as already removed (no error, shows "Removed source", restores "Add as source").
    os.remove(os.path.join(sources_dir, "paywall-abstract.md"))
    paywall_card_after = page.locator('.card[data-card-id="paywall-paper"]')
    paywall_card_after.locator(".suggestion-action", has_text="Remove source").click()
    paywall_card_after.locator(".suggestion-action", has_text="Add as source").wait_for(state="visible")
    assert paywall_card_after.locator(".suggestion-status.error").count() == 0, "404 on already-deleted source must not show an error"
    assert "Removed source" in paywall_card_after.locator(".suggestion-status").inner_text()
    # Chromium logs a console error for the intentional HTTP 404 response; ensure no other console errors occurred.
    assert all("404" in msg for msg in console_errors), f"Unexpected console errors on 404 remove: {console_errors}"
    console_errors.clear()

    # 6b. Re-add open-pdf-paper (shows "Added as open-paper.pdf"), delete it externally on disk, then update board ->
    #     server drops addedSources via SSE, stale "Added as open-paper.pdf" status is cleared, and "Add as source" is restored cleanly.
    open_card_after = page.locator('.card[data-card-id="open-pdf-paper"]')
    open_card_after.locator(".suggestion-action", has_text="Add as source").click()
    open_card_after.locator(".suggestion-action", has_text="Remove source").wait_for(state="visible")
    assert "Added as open-paper.pdf" in open_card_after.locator(".suggestion-status").inner_text()
    page.wait_for_selector(".jobs-trigger.is-active", state="detached")

    os.remove(os.path.join(sources_dir, "open-paper.pdf"))
    page.locator(".run-button", has_text="Update board").click()
    open_card_after.locator(".suggestion-action", has_text="Add as source").wait_for(state="visible")
    page.wait_for_selector(".jobs-trigger.is-active", state="detached")
    assert open_card_after.locator(".suggestion-status").count() == 0, "External deletion must clear stale Added as / error status"

    # Verify light mode renders cleanly with 0 console/page errors.
    page.locator(".theme-toggle").click()
    page.wait_for_function("() => document.documentElement.dataset.theme === 'light'")
    assert paywall_card_after.locator(".suggestion-action", has_text="Add as source").is_visible()

    assert console_errors == [], f"Console errors: {console_errors}"
    assert page_errors == [], f"Page errors: {page_errors}"
    browser.close()
`;

    await execFileAsync(
      "python3",
      ["-c", pythonUiCheck, server.launchUrl, controlOrigin, manualPdfPath, rawShellCommand, path.join(boardsFolder, created.id, "sources")],
      // On a slow Linux machine the script takes more than 30 s since the app makes the board's Python environment before the first run.
      { timeout: 90_000 },
    );

    const remainingSources = (await readdir(path.join(boardsFolder, created.id, "sources"))).sort();
    assert.deepEqual(remainingSources, ["growth.csv"]);
  });
});
