// Headless Chromium UI verification for the top-bar Actions menu in dark and light modes.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { FakeAgentProgram } from "../src/agent-programs/fake-agent-program.ts";
import { pinUvDownload } from "../src/server/python-environment.ts";
import { startServer, type RunningServer } from "../src/server/server.ts";
import type { BoardReport } from "../src/shared/api.ts";
import { makeGrowthCard } from "./growth-card.ts";

const execFileAsync = promisify(execFile);
const DIST_RENDERER_FOLDER = fileURLToPath(new URL("../dist/renderer", import.meta.url));
const STAND_IN_UV_FOLDER = fileURLToPath(new URL("stand-in-uv", import.meta.url));

describe("Actions menu UI", () => {
  let root: string;
  let boardsFolder: string;
  let dataFolder: string;
  let server: RunningServer | undefined;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "deep-dive-actions-ui-"));
    boardsFolder = path.join(root, "boards");
    dataFolder = path.join(root, "data");
    await Promise.all([mkdir(boardsFolder, { recursive: true }), mkdir(dataFolder, { recursive: true })]);
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    await rm(root, { recursive: true, force: true });
  });

  test("Actions menu opens each dialog, disables Export pinned at 0 pinned with the reason, handles arrows, Home, End, Enter and Escape with focus back on the button, and adds sources from Add data and from a drop", async (t) => {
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
    const chosenCsv = path.join(root, "chosen.csv");
    const droppedCsv = path.join(root, "dropped.csv");
    await Promise.all([
      writeFile(sourceCsv, "strain,od\nA,0.5\nB,0.9\n"),
      writeFile(chosenCsv, "strain,lag\nA,40\nB,55\n"),
      writeFile(droppedCsv, "strain,yield\nA,1.2\nB,1.4\n"),
    ]);

    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder: DIST_RENDERER_FOLDER,
      agentPrograms: [new FakeAgentProgram([makeGrowthCard("overview", "Growth Overview")])],
      cardCheckIntervalMs: 20,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
      // No git on the PATH, as on a Mac without the Command Line Tools.
      gitLookup: { env: { PATH: path.join(root, "no-git") } },
    });

    const createResp = await fetch(`${server.url}api/boards`, {
      method: "POST",
      headers: server.authHeaders,
      body: JSON.stringify({ name: "Actions Board", sourcePaths: [sourceCsv], interestLine: "" }),
    });
    assert.equal(createResp.status, 201);
    const created = (await createResp.json()) as BoardReport;

    const pythonUiCheck = `
import json, sys, urllib.parse, urllib.request
from playwright.sync_api import sync_playwright

url, launch_url, token, board_id, chosen_path, dropped_path = sys.argv[1:7]
console_errors = []
page_errors = []

def focused_item():
    return page.evaluate("() => document.activeElement?.getAttribute('role') === 'menuitem' ? document.activeElement.textContent : null")

def assert_closed_with_focus_on_button():
    page.wait_for_selector(".actions-menu", state="detached")
    assert page.evaluate("() => document.activeElement?.classList.contains('actions-trigger')"), "Focus must return to the Actions button"
    assert page.locator(".actions-trigger").get_attribute("aria-expanded") == "false"

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
    page.on("pageerror", lambda err: page_errors.append(str(err)))

    page.goto(launch_url, wait_until="networkidle")
    page.get_by_role("button", name="Actions Board", exact=True).click()
    page.wait_for_selector('.card[data-card-id="overview"]')
    page.wait_for_selector(".jobs-trigger.is-active", state="detached")
    # The desktop window gives the file chooser and the paths of dropped files; the browser gets stand-ins.
    page.evaluate("""([chosenPath, droppedPath]) => {
      window.__chooseFilesCalls = 0;
      window.deepDive = Object.assign({}, window.deepDive || {}, {
        chooseFiles: async () => { window.__chooseFilesCalls += 1; return [chosenPath]; },
        pathForFile: () => droppedPath,
      });
    }""", [chosen_path, dropped_path])

    # Top-bar order on a board: Jobs, Update board, Actions, Limits, theme.
    order = page.evaluate("""() => [...document.querySelectorAll('.jobs-trigger, .run-button, .actions-trigger, .limits-trigger, .theme-toggle')]
      .map((el) => el.className.split(' ')[0])""")
    assert order == ["jobs-trigger", "run-button", "actions-trigger", "limits-trigger", "theme-toggle"], order

    # Click opens the menu with the items in order and focus on the first one; Export pinned is disabled at 0 pinned with the reason.
    trigger = page.locator(".actions-trigger")
    trigger.click()
    page.wait_for_selector(".actions-menu")
    assert trigger.get_attribute("aria-expanded") == "true"
    item_texts = page.evaluate("() => [...document.querySelectorAll('[role=menuitem]')].map((el) => el.textContent)")
    assert item_texts == ["Add data", "Add panel", "Find online", "Export pinned0"], item_texts
    assert focused_item() == "Add data"
    export_item = page.get_by_role("menuitem", name="Export pinned")
    assert export_item.is_disabled()
    assert export_item.get_attribute("title") == "Pin at least one card to export"
    export_item.click(force=True)
    assert page.locator(".export-modal").count() == 0, "A disabled Export pinned must not open its dialog"
    assert page.locator(".actions-menu").is_visible(), "A disabled item leaves the menu open"
    box = page.locator(".actions-menu").bounding_box()
    assert box["x"] >= 11 and box["x"] + box["width"] <= 1440 - 11

    # Arrows move through every item and wrap; Home and End go to the ends; Escape closes and gives the focus back.
    page.get_by_role("menuitem", name="Add data").focus()
    for expected in ("Add panel", "Find online", "Export pinned0", "Add data"):
        page.keyboard.press("ArrowDown")
        assert focused_item() == expected, (expected, focused_item())
    page.keyboard.press("ArrowUp")
    assert focused_item() == "Export pinned0"
    page.keyboard.press("Home")
    assert focused_item() == "Add data"
    page.keyboard.press("End")
    assert focused_item() == "Export pinned0"
    page.keyboard.press("Escape")
    assert_closed_with_focus_on_button()

    # ArrowDown on the button opens at the first item, ArrowUp at the last; Tab closes.
    page.keyboard.press("ArrowDown")
    page.wait_for_selector(".actions-menu")
    assert focused_item() == "Add data"
    page.keyboard.press("Escape")
    assert_closed_with_focus_on_button()
    page.keyboard.press("ArrowUp")
    page.wait_for_selector(".actions-menu")
    assert focused_item() == "Export pinned0"
    page.keyboard.press("Tab")
    assert_closed_with_focus_on_button()

    # The arrows still work after a click on the separator took the focus off the items.
    trigger.click()
    page.wait_for_selector(".actions-menu")
    page.locator(".actions-separator").click()
    page.keyboard.press("ArrowDown")
    assert focused_item() == "Add data"
    page.locator(".actions-separator").click()
    page.keyboard.press("ArrowUp")
    assert focused_item() == "Export pinned0"

    # Outside click closes and leaves the focus off the Actions button.
    page.locator(".actions-backdrop").click(position={"x": 20, "y": 600})
    page.wait_for_selector(".actions-menu", state="detached")
    assert not page.evaluate("() => document.activeElement?.classList.contains('actions-trigger')")

    # Enter on Add panel opens its dialog; closing it gives the focus back to the Actions button.
    trigger.focus()
    page.keyboard.press("Enter")
    page.wait_for_selector(".actions-menu")
    page.keyboard.press("ArrowDown")
    page.keyboard.press("Enter")
    page.wait_for_selector("#add-card-modal-title")
    assert page.locator(".actions-menu").count() == 0
    page.keyboard.press("Escape")
    page.wait_for_selector("#add-card-modal-title", state="detached")
    assert page.evaluate("() => document.activeElement?.classList.contains('actions-trigger')")

    # Find online opens its dialog.
    trigger.click()
    page.get_by_role("menuitem", name="Find online").click()
    page.wait_for_selector(".web-search-modal")
    page.keyboard.press("Escape")
    page.wait_for_selector(".web-search-modal", state="detached")
    assert page.evaluate("() => document.activeElement?.classList.contains('actions-trigger')")

    # Add data opens the file chooser and adds the chosen file as a source.
    trigger.click()
    page.get_by_role("menuitem", name="Add data").click()
    page.wait_for_function("() => window.__chooseFilesCalls === 1")
    assert_closed_with_focus_on_button()

    # Dropping files on the board still adds them as sources.
    page.evaluate("""() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(["strain,yield"], "dropped.csv", { type: "text/csv" }));
      window.__dropTransfer = transfer;
      window.dispatchEvent(new DragEvent("dragenter", { dataTransfer: transfer }));
    }""")
    page.wait_for_selector(".drop-cover")
    page.evaluate("() => document.querySelector('.drop-cover').dispatchEvent(new DragEvent('drop', { dataTransfer: window.__dropTransfer, bubbles: true, cancelable: true }))")
    page.wait_for_selector(".drop-cover", state="detached")

    # Once a card is pinned, Export pinned shows the count and opens its dialog.
    req = urllib.request.Request(
        f"{url}api/boards/{urllib.parse.quote(board_id)}/cards/overview/actions",
        data=json.dumps({"action": "pin"}).encode(),
        headers={"Content-Type": "application/json", "X-Deep-Dive-Token": token},
        method="POST",
    )
    urllib.request.urlopen(req).read()
    page.locator(".theme-toggle").click()
    page.wait_for_function("() => document.documentElement.dataset.theme === 'light'")
    page.set_viewport_size({"width": 800, "height": 720})
    trigger.click()
    page.get_by_role("menuitem", name="Export pinned (1)").wait_for()
    box = page.locator(".actions-menu").bounding_box()
    assert box["x"] >= 11 and box["x"] + box["width"] <= 800 - 11 and box["y"] + box["height"] <= 720 - 11
    page.get_by_role("menuitem", name="Export pinned (1)").click()
    page.wait_for_selector(".export-modal")
    # Before the export, one sentence says what else the report holds besides the pinned cards.
    assert page.locator("#export-report-scope").inner_text() == "Besides the pinned cards, REPORT.md lists the board's other findings under \\"Not included in this report\\" and the open questions of the interest profile, so read it before you share it."
    # Without git, Initialize git repository is unticked and disabled, with one line that says why.
    page.wait_for_selector("#export-git-missing")
    git_box = page.get_by_role("checkbox", name="Initialize git repository")
    assert not git_box.is_checked() and git_box.is_disabled()
    assert page.locator("#export-git-missing").inner_text() == "git is not installed, so the export is a folder without a git repository."
    assert git_box.get_attribute("aria-describedby") == "export-git-missing"
    page.keyboard.press("Escape")
    page.wait_for_selector(".export-modal", state="detached")
    assert page.evaluate("() => document.activeElement?.classList.contains('actions-trigger')")

    assert console_errors == [], f"Console errors: {console_errors}"
    assert page_errors == [], f"Page errors: {page_errors}"
    browser.close()
`;

    await execFileAsync(
      "python3",
      ["-c", pythonUiCheck, server.url, server.launchUrl, server.token, created.id, chosenCsv, droppedCsv],
      { timeout: 25_000 },
    );

    const sourcesFolder = path.join(boardsFolder, created.id, "sources");
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await readdir(sourcesFolder)).length === 3) break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    assert.deepEqual((await readdir(sourcesFolder)).sort(), ["chosen.csv", "dropped.csv", "growth.csv"]);
  });
});
