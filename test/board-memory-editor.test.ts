// Headless Chromium test of the editor of the interest profile and the findings note.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { FakeAgentProgram } from "../src/agent-programs/fake-agent-program.ts";
import { pinUvDownload } from "../src/server/python-environment.ts";
import { startServer } from "../src/server/server.ts";
import type { BoardReport } from "../src/shared/api.ts";

const execFileAsync = promisify(execFile);
const DIST_RENDERER_FOLDER = fileURLToPath(new URL("../dist/renderer", import.meta.url));
const STAND_IN_UV_FOLDER = fileURLToPath(new URL("stand-in-uv", import.meta.url));

test("typing while an edit of the interest profile is being saved cannot take off the stated mark the server added", async (t) => {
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
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-board-memory-editor-"));
  const boardsFolder = path.join(root, "boards");
  const dataFolder = path.join(root, "data");
  await Promise.all([mkdir(boardsFolder, { recursive: true }), mkdir(dataFolder, { recursive: true })]);
  const sourceCsv = path.join(root, "growth.csv");
  await writeFile(sourceCsv, "strain,od\nA,0.5\n");
  const server = await startServer({
    boardsFolder,
    settingsFile: path.join(dataFolder, "settings.json"),
    rendererFolder: DIST_RENDERER_FOLDER,
    agentPrograms: [new FakeAgentProgram([])],
    cardCheckIntervalMs: 20,
    openSourcePage: async () => {},
    openExternalLink: async () => {},
    openSignInLink: async () => {},
    uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
  });
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  const created = (await (
    await fetch(`${server.url}api/boards`, {
      method: "POST",
      headers: server.authHeaders,
      body: JSON.stringify({ name: "Memory Editor Board", sourcePaths: [sourceCsv], interestLine: "" }),
    })
  ).json()) as BoardReport;
  for (let board = created; board.run !== null || board.targetedRuns.length > 0; ) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    board = (await (await fetch(`${server.url}api/boards/${encodeURIComponent(created.id)}`, { headers: server.authHeaders })).json()) as BoardReport;
  }

  const pythonUiCheck = `
import sys
from playwright.sync_api import sync_playwright

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    errors = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.goto(sys.argv[1], wait_until="networkidle")
    page.get_by_role("button", name="Memory Editor Board", exact=True).click()
    page.locator('button.profile-button[aria-label="Interest profile and findings"]').click()
    textarea = page.locator('textarea[aria-label="Interest profile text"]')
    textarea.fill("## Goal\\n- Study A\\n")

    # The save is held until the user has tried to type.
    held = []
    page.route("**/interest-profile", lambda route: held.append(route) if route.request.method == "PUT" else route.continue_())
    page.get_by_role("button", name="Save", exact=True).click()
    while not held:
        page.wait_for_timeout(20)
    assert textarea.evaluate("element => element.readOnly")
    textarea.press("End")
    page.keyboard.type("more")
    with page.expect_response(lambda response: response.request.method == "PUT"):
        held[0].continue_()
    page.wait_for_timeout(200)
    assert textarea.input_value() == "## Goal\\n- [stated] Study A\\n", textarea.input_value()
    assert page.locator(".board-memory-unsaved").count() == 0
    assert not textarea.evaluate("element => element.readOnly")
    assert errors == [], errors
    browser.close()
`;
  await execFileAsync("python3", ["-c", pythonUiCheck, server.launchUrl], { timeout: 25_000 });
  assert.equal(await readFile(path.join(boardsFolder, created.id, "interest-profile.md"), "utf8"), "## Goal\n- [stated] Study A\n");
});
