// Headless Chromium UI verification for deleting boards from the Home page in dark and light modes.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chmod, mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { FakeAgentProgram, type FakeCard } from "../src/agent-programs/fake-agent-program.ts";
import { CARD_STYLE } from "../src/server/figure-style.ts";
import { pinUvDownload } from "../src/server/python-environment.ts";
import { startServer, type RunningServer } from "../src/server/server.ts";
import type { BoardReport } from "../src/shared/api.ts";

const execFileAsync = promisify(execFile);
const DIST_RENDERER_FOLDER = fileURLToPath(new URL("../dist/renderer", import.meta.url));
const STAND_IN_UV_FOLDER = fileURLToPath(new URL("stand-in-uv", import.meta.url));

const SAMPLE_CARD: FakeCard = {
  id: "overview",
  html: `<!doctype html><html><head><meta name="card-width" content="2"><style>${CARD_STYLE}</style></head><body><div class="figure"><svg width="160" height="80"></svg></div><h1>Overview</h1><p>Summary.</p></body></html>`,
  record: {
    kind: "suggestion",
    agentProgram: "fake agent program",
    model: "fake-model",
    date: "2026-12-10",
    reason: "Observed from data.",
    link: "https://example.org/overview.pdf",
    followUpQuestion: "What next?",
  },
};

describe("Home page board deletion UI", () => {
  let root: string;
  let boardsFolder: string;
  let dataFolder: string;
  let server: RunningServer | undefined;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "deep-dive-delete-board-ui-"));
    boardsFolder = path.join(root, "boards");
    dataFolder = path.join(root, "data");
    await Promise.all([mkdir(boardsFolder, { recursive: true }), mkdir(dataFolder, { recursive: true })]);
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    await rm(root, { recursive: true, force: true });
  });

  test("Delete confirmation, Cancel/Escape focus restoration, and confirmed deletion work cleanly in dark and light modes at 1440px and 800px", async (t) => {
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

    const sourceCsv = path.join(root, "growth.csv");
    await writeFile(sourceCsv, "strain,od\nA,0.5\nB,0.9\n");

    const fakeAgent = new FakeAgentProgram([SAMPLE_CARD]);
    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder: DIST_RENDERER_FOLDER,
      agentPrograms: [fakeAgent],
      cardCheckIntervalMs: 25,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    async function createReadyBoard(name: string): Promise<BoardReport> {
      const resp = await fetch(`${server!.url}api/boards`, {
        method: "POST",
        headers: server!.authHeaders,
        body: JSON.stringify({ name, sourcePaths: [sourceCsv], interestLine: "" }),
      });
      assert.equal(resp.status, 201);
      const created = (await resp.json()) as BoardReport;
      for (let attempt = 0; attempt < 100; attempt++) {
        const current = (
          await (await fetch(`${server!.url}api/boards/${encodeURIComponent(created.id)}`, { headers: server!.authHeaders })).json()
        ) as BoardReport;
        if (current.run === null && !current.targetedRuns.some((run) => run.kind === "source-ingest" || run.kind === "start-up-questions")) return current;
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      throw new Error(`Board "${name}" run did not finish in time.`);
    }

    const alpha = await createReadyBoard("Alpha Proteomics");
    const longBoard = await createReadyBoard("Long Single-Cell RNA Sequencing Differential Expression Study 2026");
    const gamma = await createReadyBoard("Gamma Metabolomics");

    const pythonUiCheck = `
import sys
from playwright.sync_api import sync_playwright

launch_url = sys.argv[1]
alpha_id, long_id, gamma_id = sys.argv[2], sys.argv[3], sys.argv[4]
console_errors = []
page_errors = []

def assert_layout_clean(page):
    overflow = page.evaluate("() => document.documentElement.scrollWidth > window.innerWidth")
    assert not overflow, "Unexpected horizontal overflow"
    nested = page.evaluate("() => document.querySelectorAll('button button').length")
    assert nested == 0, f"Found {nested} nested buttons"
    bounds_ok = page.evaluate("""() => {
      const list = document.querySelector('.boards');
      if (!list) return true;
      const listRect = list.getBoundingClientRect();
      for (const row of list.querySelectorAll('.board-row')) {
        const r = row.getBoundingClientRect();
        if (r.left < listRect.left - 1 || r.right > listRect.right + 1) return false;
        for (const btn of row.querySelectorAll('button')) {
          const b = btn.getBoundingClientRect();
          if (b.left < listRect.left - 1 || b.right > listRect.right + 1) return false;
        }
      }
      return true;
    }""")
    assert bounds_ok, "Board row controls exceeded .boards container bounds"

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    allow_simulated_500 = False
    def on_console(msg):
        if msg.type != "error":
            return
        if allow_simulated_500 and "status of 500" in msg.text:
            return
        console_errors.append(msg.text)
    page.on("console", on_console)
    page.on("pageerror", lambda err: page_errors.append(str(err)))

    page.goto(launch_url, wait_until="networkidle")
    page.wait_for_selector(".board-row")
    assert page.evaluate("() => document.documentElement.dataset.theme") == "dark"
    assert page.locator(".board-row").count() == 3
    assert_layout_clean(page)

    # Dark mode at 1440px: click delete icon on Alpha -> opens inline confirmation and focuses Cancel.
    alpha_row = page.locator(f'.board-row[data-board-id="{alpha_id}"]')
    alpha_delete = alpha_row.get_by_role("button", name="Delete Alpha Proteomics")
    assert alpha_delete.get_attribute("title") == "Delete board"
    alpha_delete.click()
    assert alpha_row.locator(".board-delete-prompt").inner_text().strip() == "Delete?"
    assert page.evaluate("() => document.activeElement?.classList.contains('board-delete-cancel')"), "Confirmation must focus Cancel"
    assert_layout_clean(page)

    # Escape cancels and returns focus to the delete button.
    page.keyboard.press("Escape")
    assert alpha_row.locator(".board-delete-confirm").count() == 0
    assert page.evaluate("() => document.activeElement?.classList.contains('board-delete')"), "Escape must restore focus to delete button"
    assert page.locator(".board-row").count() == 3

    # Dark mode at 800px: verify Cancel button works cleanly and restores focus.
    page.set_viewport_size({"width": 800, "height": 700})
    alpha_delete.click()
    assert_layout_clean(page)
    alpha_row.locator(".board-delete-cancel").click()
    assert alpha_row.locator(".board-delete-confirm").count() == 0
    assert page.evaluate("() => document.activeElement?.classList.contains('board-delete')"), "Cancel must restore focus to delete button"

    # Confirm deleting Alpha in dark mode at 800px -> focus moves to a surviving row's open button (never BODY).
    alpha_delete.click()
    alpha_row.locator(".board-delete-confirm-button").click()
    page.wait_for_function("() => document.querySelectorAll('.board-row').length === 2")
    assert page.locator(f'.board-row[data-board-id="{alpha_id}"]').count() == 0
    assert page.evaluate("() => document.activeElement?.classList.contains('board-open')"), "Successful delete must focus surviving board open button"

    # Switch to light mode and verify at 1440px and 800px with the long board name.
    page.locator(".theme-toggle").click()
    page.wait_for_function("() => document.documentElement.dataset.theme === 'light'")

    page.set_viewport_size({"width": 1440, "height": 900})
    long_row = page.locator(f'.board-row[data-board-id="{long_id}"]')
    long_row.locator(".board-delete").click()
    assert long_row.locator(".board-delete-prompt").inner_text().strip() == "Delete?"
    assert page.evaluate("() => document.activeElement?.classList.contains('board-delete-cancel')")
    assert_layout_clean(page)

    page.set_viewport_size({"width": 800, "height": 700})
    assert_layout_clean(page)

    # Simulate one failed DELETE -> error banner renders and focus returns to that row's delete button.
    def fail_once(route):
        if route.request.method == "DELETE":
            route.fulfill(status=500, content_type="application/json", body='{"error":"Simulated delete failure"}')
        else:
            route.continue_()

    allow_simulated_500 = True
    page.route("**/api/boards/*", fail_once)
    long_row.locator(".board-delete-confirm-button").click()
    page.wait_for_selector(".board-list-error")
    assert "Simulated delete failure" in page.locator(".board-list-error").inner_text()
    assert page.evaluate(f"""() => document.activeElement?.classList.contains('board-delete') && document.activeElement.closest('.board-row')?.dataset.boardId === {long_id!r}"""), "Failed delete must return focus to that row's delete button"
    page.unroute("**/api/boards/*", fail_once)
    allow_simulated_500 = False

    # Confirm deleting the long-named board in light mode.
    long_row.locator(".board-delete").click()
    long_row.locator(".board-delete-confirm-button").click()
    page.wait_for_function("() => document.querySelectorAll('.board-row').length === 1")
    assert page.evaluate("() => document.activeElement?.classList.contains('board-open')"), "Successful delete must focus surviving board open button"

    # Confirm deleting the final board shows the empty state and moves focus to the New board name input.
    gamma_row = page.locator(f'.board-row[data-board-id="{gamma_id}"]')
    gamma_row.locator(".board-delete").click()
    gamma_row.locator(".board-delete-confirm-button").click()
    page.wait_for_selector(".empty-boards")
    assert page.locator(".board-row").count() == 0
    assert page.evaluate("() => document.activeElement?.tagName === 'INPUT' && document.activeElement.getAttribute('aria-label') === 'Name'"), "Deleting the last board must focus the New board name input"

    assert console_errors == [], f"Console errors: {console_errors}"
    assert page_errors == [], f"Page errors: {page_errors}"
    browser.close()
`;

    await execFileAsync(
      "python3",
      ["-c", pythonUiCheck, server.launchUrl, alpha.id, longBoard.id, gamma.id],
      { timeout: 25_000 },
    );

    assert.equal(existsSync(path.join(boardsFolder, alpha.id)), false);
    assert.equal(existsSync(path.join(boardsFolder, longBoard.id)), false);
    assert.equal(existsSync(path.join(boardsFolder, gamma.id)), false);
  });

  test("DELETE /api/boards/:id aborts and awaits in-flight paper downloads and synchronous exports so neither leaks after deletion", async () => {
    const sourceCsv = path.join(root, "growth.csv");
    await writeFile(sourceCsv, "strain,od\nA,0.5\nB,0.9\n");

    let downloadStartedResolve!: () => void;
    const downloadStarted = new Promise<void>((resolve) => (downloadStartedResolve = resolve));
    let releaseDownloadResolve!: () => void;
    const releaseDownload = new Promise<void>((resolve) => (releaseDownloadResolve = resolve));
    const paperServer = createHttpServer((_req, res) => {
      downloadStartedResolve();
      void releaseDownload.then(() => {
        if (!res.destroyed) {
          res.writeHead(200, { "Content-Type": "application/pdf" });
          res.end("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");
        }
      });
    });
    await new Promise<void>((resolve) => paperServer.listen(0, "127.0.0.1", resolve));
    const paperPort = (paperServer.address() as AddressInfo).port;
    const paperUrl = `http://127.0.0.1:${paperPort}/preprint.pdf`;

    const paperCard: FakeCard = {
      id: "suggested-paper",
      html: `<!doctype html><html><head><meta name="card-width" content="1"><style>${CARD_STYLE}</style></head><body><div class="figure"><svg width="120" height="60"></svg></div><h1>Suggested Paper</h1><p>Open access.</p></body></html>`,
      record: {
        kind: "suggestion",
        agentProgram: "fake agent program",
        model: "fake-model",
        date: "2026-12-10",
        reason: "Open access preprint.",
        link: paperUrl,
        followUpQuestion: "Does this preprint replicate?",
      },
    };
    let synthStartedResolve!: () => void;
    const synthStarted = new Promise<void>((resolve) => (synthStartedResolve = resolve));
    class SlowSynthAgent extends FakeAgentProgram {
      override startRun(request: Parameters<FakeAgentProgram["startRun"]>[0], reportProgress: (msg: string) => void) {
        if (request.instruction.includes("work/export-report.md")) {
          synthStartedResolve();
          let finishResolve!: () => void;
          const done = new Promise<void>((resolve) => (finishResolve = resolve));
          return {
            done,
            stop: async () => {
              finishResolve();
            },
          };
        }
        return super.startRun(request, reportProgress);
      }
    }

    const exportDest = path.join(root, "exports");
    await mkdir(exportDest, { recursive: true });
    const exportedFolders: string[] = [];

    try {
      server = await startServer({
        boardsFolder,
        settingsFile: path.join(dataFolder, "settings.json"),
        rendererFolder: DIST_RENDERER_FOLDER,
        agentPrograms: [new SlowSynthAgent([SAMPLE_CARD, paperCard])],
        cardCheckIntervalMs: 25,
        openSourcePage: async () => {},
        openExternalLink: async () => {},
        openSignInLink: async () => {},
        paperDownload: { timeoutMs: 5_000, maxPdfBytes: 5 * 1024 * 1024, allowPrivateAddresses: true },
        onExportCreated: (folder) => exportedFolders.push(folder),
        uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
      });

      const createAndWait = async (name: string): Promise<BoardReport> => {
        const res = await fetch(`${server!.url}api/boards`, {
          method: "POST",
          headers: server!.authHeaders,
          body: JSON.stringify({ name, sourcePaths: [sourceCsv], interestLine: "" }),
        });
        assert.equal(res.status, 201);
        const created = (await res.json()) as BoardReport;
        for (let i = 0; i < 100; i++) {
          const cur = (
            await (await fetch(`${server!.url}api/boards/${encodeURIComponent(created.id)}`, { headers: server!.authHeaders })).json()
          ) as BoardReport;
          if (cur.run === null && !cur.targetedRuns.some((run) => run.kind === "source-ingest" || run.kind === "start-up-questions")) return cur;
          await new Promise((r) => setTimeout(r, 25));
        }
        throw new Error("Timed out waiting for board run");
      };

      const first = await createAndWait("Race Board");
      const addSourcePromise = fetch(
        `${server.url}api/boards/${encodeURIComponent(first.id)}/cards/suggested-paper/add-source`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", ...server.authHeaders },
          body: JSON.stringify({}),
        },
      );
      await downloadStarted;

      const deletePromise = fetch(`${server.url}api/boards/${encodeURIComponent(first.id)}`, {
        method: "DELETE",
        headers: server.authHeaders,
      });
      releaseDownloadResolve();
      const [delRes, addRes] = await Promise.all([deletePromise, addSourcePromise]);
      assert.equal(delRes.status, 204);
      assert.equal(addRes.status, 409);

      const recreated = await createAndWait("Race Board");
      const recreatedSources = await readdir(path.join(boardsFolder, recreated.id, "sources"));
      assert.deepEqual(recreatedSources, ["growth.csv"]);

      const pinRes = await fetch(`${server.url}api/boards/${encodeURIComponent(recreated.id)}/cards/overview/actions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...server.authHeaders },
        body: JSON.stringify({ action: "pin" }),
      });
      assert.equal(pinRes.status, 200);

      const syncExportPromise = fetch(`${server.url}api/boards/${encodeURIComponent(recreated.id)}/export-pinned`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...server.authHeaders },
        body: JSON.stringify({ destinationFolder: exportDest, synthesizeReport: true, initGit: false }),
      });
      await synthStarted;

      const delRes2 = await fetch(`${server.url}api/boards/${encodeURIComponent(recreated.id)}`, {
        method: "DELETE",
        headers: server.authHeaders,
      });
      const exportRes = await syncExportPromise;
      assert.equal(delRes2.status, 204);
      assert.equal(exportRes.status, 409);
      assert.deepEqual(exportedFolders, []);
      assert.deepEqual(await readdir(exportDest), []);
    } finally {
      releaseDownloadResolve();
      paperServer.closeAllConnections();
      await new Promise<void>((resolve) => paperServer.close(() => resolve()));
    }
  });

  test("failed DELETE preserves in-memory board state and sanitizes unexpected 500 filesystem errors without hiding explicit client errors", async () => {
    const sourceCsv = path.join(root, "growth.csv");
    await writeFile(sourceCsv, "strain,od\nA,0.5\nB,0.9\n");
    const exportDest = path.join(root, "exports");
    await mkdir(exportDest, { recursive: true });
    const minimalRenderer = path.join(root, "renderer");
    await mkdir(minimalRenderer, { recursive: true });
    await writeFile(path.join(minimalRenderer, "index.html"), "<!doctype html><html><head></head><body></body></html>");

    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder: minimalRenderer,
      agentPrograms: [new FakeAgentProgram([SAMPLE_CARD])],
      cardCheckIntervalMs: 25,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    const createRes = await fetch(`${server.url}api/boards`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...server.authHeaders },
      body: JSON.stringify({ name: "Persist On Failed Delete", sourcePaths: [sourceCsv], interestLine: "" }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as BoardReport;
    for (let i = 0; i < 100; i++) {
      const cur = (
        await (await fetch(`${server.url}api/boards/${encodeURIComponent(created.id)}`, { headers: server.authHeaders })).json()
      ) as BoardReport;
      if (cur.run === null && !cur.targetedRuns.some((run) => run.kind === "source-ingest" || run.kind === "start-up-questions")) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    // Pin a card and run a background export so in-memory `lastExport` state is populated on the board.
    const pinRes = await fetch(`${server.url}api/boards/${encodeURIComponent(created.id)}/cards/overview/actions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...server.authHeaders },
      body: JSON.stringify({ action: "pin" }),
    });
    assert.equal(pinRes.status, 200);

    const exportRes = await fetch(`${server.url}api/boards/${encodeURIComponent(created.id)}/export-pinned`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...server.authHeaders },
      body: JSON.stringify({ destinationFolder: exportDest, synthesizeReport: false, initGit: false, async: true }),
    });
    assert.equal(exportRes.status, 202);
    let withExport!: BoardReport;
    for (let i = 0; i < 100; i++) {
      withExport = (
        await (await fetch(`${server.url}api/boards/${encodeURIComponent(created.id)}`, { headers: server.authHeaders })).json()
      ) as BoardReport;
      if (withExport.lastExport?.status === "succeeded") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(withExport.lastExport?.status, "succeeded");

    // Make the board folder read-only so store.deleteBoard fails with EACCES -> must return sanitized 500 AND preserve lastExport!
    const boardFolder = path.join(boardsFolder, created.id);
    await chmod(boardFolder, 0o555);
    try {
      const failedDelete = await fetch(`${server.url}api/boards/${encodeURIComponent(created.id)}`, {
        method: "DELETE",
        headers: server.authHeaders,
      });
      assert.equal(failedDelete.status, 500);
      const body = (await failedDelete.json()) as { error: string };
      assert.equal(body.error, "The server could not complete the request.");
      assert.ok(!body.error.includes(boardsFolder), "500 response must not leak host filesystem paths");

      const afterFailedDeleteRes = await fetch(`${server.url}api/boards/${encodeURIComponent(created.id)}`, {
        headers: server.authHeaders,
      });
      assert.equal(afterFailedDeleteRes.status, 200);
      const afterFailedDelete = (await afterFailedDeleteRes.json()) as BoardReport;
      assert.equal(
        afterFailedDelete.lastExport?.status,
        "succeeded",
        "failed DELETE must not wipe in-memory board state while the board remains on disk",
      );
    } finally {
      await chmod(boardFolder, 0o755);
    }

    // Explicit client error messages (BoardNotFound / RequestError) remain intact.
    const missingBoard = await fetch(`${server.url}api/boards/does-not-exist`, { headers: server.authHeaders });
    assert.equal(missingBoard.status, 404);
    assert.match(((await missingBoard.json()) as { error: string }).error, /No board "does-not-exist"/);

    // Restoring permissions lets DELETE succeed cleanly.
    const okDelete = await fetch(`${server.url}api/boards/${encodeURIComponent(created.id)}`, {
      method: "DELETE",
      headers: server.authHeaders,
    });
    assert.equal(okDelete.status, 204);
    assert.equal(existsSync(path.join(boardsFolder, created.id)), false);
  });

  test("a board folder renamed to start with a dot is named under the boards, with how to rename it, and the board beside it opens", async (t) => {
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
    const boardFile = JSON.stringify({ name: "Study", createdAt: new Date().toISOString() });
    for (const folderName of ["Study", ".Study"]) {
      await mkdir(path.join(boardsFolder, folderName));
      await writeFile(path.join(boardsFolder, folderName, "board.json"), boardFile);
    }
    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder: DIST_RENDERER_FOLDER,
      agentPrograms: [new FakeAgentProgram([])],
      cardCheckIntervalMs: 25,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    const pythonUiCheck = `
import sys
from playwright.sync_api import sync_playwright

launch_url, hidden_folder = sys.argv[1], sys.argv[2]
errors = []
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 800, "height": 900})
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.goto(launch_url, wait_until="networkidle")
    note = page.locator(".skipped-board-folder")
    note.wait_for()
    assert " ".join(note.inner_text().split()) == f'The folder "{hidden_folder}" holds a board that is not listed, because Deep Dive does not open a board whose folder name starts with a dot or holds a backslash. Rename the folder so that its name does neither, and the board is listed the next time this list opens.', note.inner_text()
    assert page.locator(".board-row").count() == 1
    page.get_by_role("button", name="Study", exact=True).click()
    page.locator(".board-title, .top-bar").first.wait_for()
    page.wait_for_load_state("networkidle")
    assert page.get_by_role("button", name="Back to the boards").count() == 1
    assert errors == [], errors
    browser.close()
`;
    await execFileAsync("python3", ["-c", pythonUiCheck, server.launchUrl, path.join(boardsFolder, ".Study")], { timeout: 40_000 });
  });
});
