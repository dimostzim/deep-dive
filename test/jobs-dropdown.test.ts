// Headless Chromium UI verification for the Jobs dropdown in dark and light modes.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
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

function makeAnalysisCard(id: string, title: string, code: string): FakeCard {
  return {
    id,
    html: `<!doctype html><html><head><meta name="card-width" content="1"><style>${CARD_STYLE}</style></head><body><div class="figure"><svg width="100" height="50"></svg></div><h1>${title}</h1><p>Suggested analysis ${title}.</p></body></html>`,
    record: {
      kind: "suggestion",
      agentProgram: "fake agent program",
      model: "fake-model",
      date: "2026-12-10",
      reason: `Run ${title}.`,
      code,
      followUpQuestion: `What does ${title} reveal?`,
    },
  };
}

function makeInsightCard(id: string, title: string, restsOn: string[] = [id]): FakeCard {
  return {
    id,
    html: `<!doctype html><html><head><meta name="card-width" content="2"><style>${CARD_STYLE}</style></head><body><div class="figure"><svg width="160" height="80"></svg></div><h1>${title}</h1><p>Summary for ${title}.</p></body></html>`,
    record: {
      kind: "insight",
      agentProgram: "fake agent program",
      model: "fake-model",
      date: "2026-12-10",
      restsOn,
      reasoning: "Observed from data.",
      followUpQuestion: "What next?",
    },
  };
}

function sleeperAnalysisCode(cardId: string): string {
  return [
    "import pathlib, time",
    `ready = pathlib.Path("work/ready-${cardId}")`,
    "ready.parent.mkdir(parents=True, exist_ok=True)",
    'ready.write_text("ready\\n", encoding="utf-8")',
    'while not pathlib.Path("work/release-all").exists():',
    "    time.sleep(0.05)",
    `print("done:${cardId}")`,
  ].join("\n") + "\n";
}

describe("Jobs dropdown UI", () => {
  let root: string;
  let boardsFolder: string;
  let dataFolder: string;
  let server: RunningServer | undefined;
  let releaseWaiters: (() => void)[] = [];
  let isHolding = false;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "deep-dive-jobs-ui-"));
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
    await rm(root, { recursive: true, force: true });
  });

  test("Jobs dropdown shows counts, lists parallel analyses and runs under Running and queued jobs under Queued, updates live via SSE, jumps to cards without iframe reloads, stops one or all, and renders cleanly in dark and light modes", async (t) => {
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

    const uvFolder = await mkdtemp(path.join(root, "uv-"));
    const uvSource = await readFile(path.join(STAND_IN_UV_FOLDER, "uv"), "utf8");
    const realPythonCommand =
      process.platform === "darwin"
        ? (["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"].find((candidate) => existsSync(candidate)) ?? "/usr/bin/env python3")
        : "/usr/bin/env python3";
    await writeFile(path.join(uvFolder, "real-python"), `#!/bin/sh\nexec ${realPythonCommand} "$@"\n`, { mode: 0o755 });
    await writeFile(
      path.join(uvFolder, "uv"),
      uvSource.replace(`"$(dirname "$0")/stand-in-python"`, `"$(dirname "$0")/real-python"`),
      { mode: 0o755 },
    );

    const sourceCsv = path.join(root, "growth.csv");
    await writeFile(sourceCsv, "strain,od\nA,0.5\nB,0.9\n");

    const fakeAgent = new FakeAgentProgram(
      [
        makeInsightCard("overview", "Growth Overview"),
        makeAnalysisCard("an-1", "Nonlinear Growth Fit", sleeperAnalysisCode("an-1")),
        makeAnalysisCard("an-2", "Lag Phase Bootstrap", sleeperAnalysisCode("an-2")),
        makeAnalysisCard("an-3", "Strain Interaction ANOVA", sleeperAnalysisCode("an-3")),
        makeAnalysisCard("an-4", "Residual Diagnostics", sleeperAnalysisCode("an-4")),
      ],
      () => {
        if (!isHolding) return Promise.resolve();
        return new Promise<void>((resolve) => {
          releaseWaiters.push(resolve);
        });
      },
    );

    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder: DIST_RENDERER_FOLDER,
      agentPrograms: [fakeAgent],
      cardCheckIntervalMs: 25,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [uvFolder], dataFolder, uvDownload: pinUvDownload() },
    });

    // Create the board and wait for the initial run to populate all 5 cards.
    const createResp = await fetch(`${server.url}api/boards`, {
      method: "POST",
      headers: server.authHeaders,
      body: JSON.stringify({ name: "Parallel Processes Board", sourcePaths: [sourceCsv], interestLine: "" }),
    });
    assert.equal(createResp.status, 201);
    const created = (await createResp.json()) as BoardReport;

    // Wait until initial run completes.
    for (let attempt = 0; attempt < 100; attempt++) {
      const current = (
        await (await fetch(`${server.url}api/boards/${encodeURIComponent(created.id)}`, { headers: server.authHeaders })).json()
      ) as BoardReport;
      if (current.run === null && current.cards.length === 5) break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }

    // Hold subsequent agent runs so targeted remake & general board run stay active while Chromium inspects the dropdown.
    isHolding = true;

    const pythonUiCheck = `
import json, re, sys, urllib.parse, urllib.request
from playwright.sync_api import sync_playwright

url, launch_url, token, board_id = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
console_errors = []
page_errors = []

def api_post(path, body=None):
    data = None if body is None else json.dumps(body).encode()
    headers = {"X-Deep-Dive-Token": token}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(
        f"{url}{path}",
        data=data,
        headers=headers,
        method="POST",
    )
    with urllib.request.urlopen(req) as resp:
        return resp.status, json.loads(resp.read().decode())

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1360, "height": 860})
    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
    page.on("pageerror", lambda err: page_errors.append(str(err)))

    page.goto(launch_url, wait_until="networkidle")
    page.get_by_role("button", name="Parallel Processes Board", exact=True).click()
    page.wait_for_selector('.card[data-card-id="an-4"]')
    # Wait until every card iframe has finished its initial load before counting reloads.
    page.wait_for_function("""() => {
      const frames = [...document.querySelectorAll('.card iframe')];
      return frames.length === 5 && frames.every((f) => Number(f.getAttribute('height')) !== 240);
    }""")

    # 0 processes running and nothing queued -> the Jobs button is there and says just "Jobs"; both sections show their empty state.
    assert page.locator(".jobs-trigger").inner_text().strip() == "Jobs"
    assert page.locator(".jobs-trigger.is-active").count() == 0
    page.locator(".jobs-trigger").click()
    page.wait_for_selector(".jobs-popover")
    assert page.locator('.jobs-section[aria-label="Queued"] .jobs-empty').inner_text() == "Nothing queued"
    assert page.locator('.jobs-section[aria-label="Running"] .jobs-empty').inner_text() == "Nothing running"
    page.keyboard.press("Escape")
    page.wait_for_selector(".jobs-popover", state="detached")
    assert page.evaluate("() => document.documentElement.dataset.theme") == "dark"

    # Track iframe load counts to verify 0 iframe reloads during dropdown open/close/jump/SSE updates.
    page.evaluate("""() => {
      window.__iframeLoads = [];
      for (const frame of document.querySelectorAll('iframe')) {
        frame.addEventListener('load', () => { window.__iframeLoads.push(frame.dataset.cardId); });
      }
    }""")

    # Start 4 background analyses in parallel + 1 targeted remake run -> 5 concurrent processes!
    enc = urllib.parse.quote(board_id)
    for cid in ("an-1", "an-2", "an-3", "an-4"):
        status, _ = api_post(f"api/boards/{enc}/cards/{cid}/run")
        assert status == 201
    status, _ = api_post(f"api/boards/{enc}/cards/overview/remake", {"feedback": "Make labels clearer"})
    assert status == 201

    page.wait_for_function("() => document.querySelector('.jobs-trigger')?.textContent?.includes('5 running')")
    trigger = page.locator(".jobs-trigger")

    # Keyboard open: focus trigger and press Enter -> opens popover and moves focus inside popover.
    trigger.focus()
    page.keyboard.press("Enter")
    page.wait_for_selector(".jobs-popover")
    assert page.evaluate("() => document.querySelector('.jobs-popover')?.contains(document.activeElement) && document.activeElement?.tagName === 'BUTTON'"), "Opening popover must move focus to a control inside the popover"

    # Tab, Shift+Tab, ArrowDown, and ArrowUp navigate cleanly and wrap inside the popover while open.
    for _ in range(14):
        page.keyboard.press("Tab")
        assert page.evaluate("() => document.querySelector('.jobs-popover')?.contains(document.activeElement)"), "Tab must stay trapped inside .jobs-popover"
    for _ in range(5):
        page.keyboard.press("Shift+Tab")
        assert page.evaluate("() => document.querySelector('.jobs-popover')?.contains(document.activeElement)"), "Shift+Tab must stay trapped inside .jobs-popover"

    focusable_count = page.evaluate("""() => {
      const popover = document.querySelector('.jobs-popover');
      return [...popover.querySelectorAll('button:not(:disabled)')].filter((el) => el.offsetParent !== null).length;
    }""")
    assert focusable_count >= 3
    first_focus_index = page.evaluate("""() => {
      const popover = document.querySelector('.jobs-popover');
      const btns = [...popover.querySelectorAll('button:not(:disabled)')].filter((el) => el.offsetParent !== null);
      btns[0].focus();
      return btns.indexOf(document.activeElement);
    }""")
    assert first_focus_index == 0
    page.keyboard.press("ArrowDown")
    assert page.evaluate("""() => {
      const popover = document.querySelector('.jobs-popover');
      const btns = [...popover.querySelectorAll('button:not(:disabled)')].filter((el) => el.offsetParent !== null);
      return btns.indexOf(document.activeElement);
    }""") == 1, "ArrowDown must advance focus to the next control"
    page.keyboard.press("ArrowUp")
    assert page.evaluate("""() => {
      const popover = document.querySelector('.jobs-popover');
      const btns = [...popover.querySelectorAll('button:not(:disabled)')].filter((el) => el.offsetParent !== null);
      return btns.indexOf(document.activeElement);
    }""") == 0, "ArrowUp must move focus back to the previous control"
    page.keyboard.press("ArrowUp")
    assert page.evaluate("""() => {
      const popover = document.querySelector('.jobs-popover');
      const btns = [...popover.querySelectorAll('button:not(:disabled)')].filter((el) => el.offsetParent !== null);
      return btns.indexOf(document.activeElement);
    }""") == focusable_count - 1, "ArrowUp at first control must wrap to the last control"
    page.keyboard.press("ArrowDown")
    assert page.evaluate("""() => {
      const popover = document.querySelector('.jobs-popover');
      const btns = [...popover.querySelectorAll('button:not(:disabled)')].filter((el) => el.offsetParent !== null);
      return btns.indexOf(document.activeElement);
    }""") == 0, "ArrowDown at last control must wrap to the first control"

    # Verify viewport clamping in dark mode.
    box = page.locator(".jobs-popover").bounding_box()
    assert box is not None
    assert box["x"] >= 11 and box["y"] >= 11
    assert box["x"] + box["width"] <= 1360 - 11
    assert box["y"] + box["height"] <= 860 - 11

    assert page.locator('.jobs-section[aria-label="Running"] .jobs-count').inner_text().strip() == "5"
    assert page.locator('.jobs-section[aria-label="Queued"] .jobs-count').inner_text().strip() == "0"
    assert page.locator(".jobs-stop-all").is_visible()
    rows = page.locator(".process-row")
    assert rows.count() == 5

    # Verify badges, titles, and tabular elapsed timers (m:ss).
    popover_text = page.locator(".jobs-popover").inner_text()
    for expected_title in ("Nonlinear Growth Fit", "Lag Phase Bootstrap", "Strain Interaction ANOVA", "Residual Diagnostics", "Growth Overview"):
        assert expected_title in popover_text, f"Missing {expected_title} in dropdown"
    assert page.locator(".process-badge--analysis").count() == 4
    assert page.locator(".process-badge--run").count() == 1
    elapsed_texts = [page.locator(".process-elapsed").nth(i).inner_text().strip() for i in range(5)]
    for t in elapsed_texts:
        assert re.match(r"^\\d+:\\d{2}(:\\d{2})?$", t), f"Unexpected timer format: {t}"

    # Live SSE update while dropdown stays open: start a general board run -> count rises to 6 without closing!
    status, _ = api_post(f"api/boards/{enc}/run")
    assert status == 201
    page.wait_for_function("() => document.querySelectorAll('.process-row').length === 6")
    assert page.locator(".jobs-popover").is_visible(), "Dropdown must stay open across SSE updates"
    assert "Board update" in page.locator(".jobs-popover").inner_text()

    # Escape closes dropdown and restores focus to trigger.
    page.keyboard.press("Escape")
    page.wait_for_selector(".jobs-popover", state="detached")
    assert page.evaluate("() => document.activeElement?.classList.contains('jobs-trigger')"), "Escape must restore focus to trigger"

    # Re-open and click a card-linked row -> scrolls & highlights that card and closes dropdown.
    trigger.click()
    page.wait_for_selector(".jobs-popover")
    page.locator('.process-row[data-process-id="analysis:an-4"] .process-row-main--link').click()
    page.wait_for_selector(".jobs-popover", state="detached")
    page.wait_for_selector('.card[data-card-id="an-4"].card-highlight')

    # Re-open and close on outside click (backdrop).
    trigger.click()
    page.wait_for_selector(".jobs-popover")
    page.locator(".jobs-backdrop").click(position={"x": 20, "y": 500})
    page.wait_for_selector(".jobs-popover", state="detached")

    # Re-open and press Enter on inline Stop of one analysis -> stops only that process, dropdown stays open with 5 remaining, and focus moves cleanly inside popover (never BODY).
    trigger.click()
    page.wait_for_selector(".jobs-popover")
    stop_an1 = page.locator('.process-row[data-process-id="analysis:an-1"] .process-stop-button')
    stop_an1.focus()
    page.keyboard.press("Enter")
    page.wait_for_function("() => document.querySelectorAll('.process-row').length === 5")
    assert page.locator(".jobs-popover").is_visible()
    assert page.locator('.process-row[data-process-id="analysis:an-1"]').count() == 0
    assert page.evaluate("() => document.querySelector('.jobs-popover')?.contains(document.activeElement) && document.activeElement?.tagName === 'BUTTON'"), "Stopping focused row must move focus to a surviving button inside popover"

    # Close, switch to light mode, re-open, verify viewport clamping & keyboard Stop all clears all remaining processes without dropping focus to BODY.
    page.keyboard.press("Escape")
    page.wait_for_selector(".jobs-popover", state="detached")
    page.locator(".theme-toggle").click()
    page.wait_for_function("() => document.documentElement.dataset.theme === 'light'")

    trigger.click()
    page.wait_for_selector(".jobs-popover")
    light_box = page.locator(".jobs-popover").bounding_box()
    assert light_box is not None and light_box["x"] >= 11 and light_box["x"] + light_box["width"] <= 1360 - 11
    stop_all_btn = page.locator(".jobs-stop-all")
    stop_all_btn.focus()
    page.keyboard.press("Enter")
    page.wait_for_selector(".jobs-trigger.is-active", state="detached")
    assert page.locator('.jobs-section[aria-label="Running"] .jobs-empty').inner_text() == "Nothing running"
    assert page.evaluate("() => document.activeElement?.classList.contains('jobs-popover')"), "Stop all must keep focus inside the open popover instead of BODY"
    assert page.locator(".jobs-trigger").inner_text().strip() == "Jobs"
    page.keyboard.press("Escape")
    page.wait_for_selector(".jobs-popover", state="detached")

    iframe_loads = page.evaluate("() => window.__iframeLoads")
    assert iframe_loads == [], f"Expected 0 iframe reloads, got {iframe_loads}"

    # Queued, Running, and Finished sections are shown in order, and the Jobs button leaves finished specs out.
    board = json.loads(urllib.request.urlopen(urllib.request.Request(f"{url}api/boards/{enc}", headers={"X-Deep-Dive-Token": token})).read().decode())
    board["queuedJobs"] = [
        {"id": "job-1", "title": "Bootstrap lag-phase intervals", "estimate": {"fromMinutes": 10, "toMinutes": 30}, "estimateOutOfDate": False, "state": "proposed", "run": None, "lastRun": None},
        {"id": "job-2", "title": "Strain by medium model", "estimate": None, "estimateOutOfDate": False, "state": "edited", "run": None, "lastRun": None},
        {"id": "job-3", "title": "Finished earlier", "estimate": {"fromMinutes": 5, "toMinutes": 10}, "estimateOutOfDate": False, "state": "done", "run": None, "lastRun": {"runId": "tr-111111222222", "outcome": "done", "cardIds": []}},
    ]
    page.route("**/events", lambda route: route.fulfill(status=200, headers={"Content-Type": "text/event-stream"}, body="retry: 600000\\ndata: " + json.dumps(board) + "\\n\\n"))
    page.reload(wait_until="networkidle")
    page.get_by_role("button", name="Parallel Processes Board", exact=True).click()
    page.wait_for_function("() => document.querySelector('.jobs-trigger')?.textContent === '2 queued'")
    page.locator(".jobs-trigger").click()
    page.wait_for_selector(".jobs-popover")
    assert [el.get_attribute("aria-label") for el in page.locator(".jobs-section").all()] == ["Queued", "Running", "Finished"]
    assert page.locator('.jobs-section[aria-label="Queued"] .jobs-count').inner_text().strip() == "2"
    assert page.locator('.jobs-section[aria-label="Finished"] .jobs-count').inner_text().strip() == "1"
    assert page.locator('.jobs-section[aria-label="Queued"] .queued-job-title').all_inner_texts() == ["Bootstrap lag-phase intervals", "Strain by medium model"]
    assert page.locator('.jobs-section[aria-label="Finished"] .queued-job-title').all_inner_texts() == ["Finished earlier"]
    assert page.locator('.jobs-section[aria-label="Finished"] .queued-job-outcome').inner_text() == "Done · no new cards"

    assert console_errors == [], f"Console errors: {console_errors}"
    assert page_errors == [], f"Page errors: {page_errors}"
    browser.close()
`;

    await execFileAsync("python3", ["-c", pythonUiCheck, server.url, server.launchUrl, server.token, created.id], { timeout: 25_000 });
  });

  test("Jobs rows show only what fits each state across Queued, Running and Finished; title opens the spec, Edit disables while running, overtime asks to keep going, and Show cards highlights created cards", async (t) => {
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
    // A run of a spec is held at its pauses while this file exists; the browser check makes it.
    const holdFile = path.join(root, "hold-spec-runs");
    const fakeAgent = new FakeAgentProgram([makeInsightCard("overview", "Growth Overview")], async () => {
      while (existsSync(holdFile)) await new Promise((resolve) => setTimeout(resolve, 20));
    });
    fakeAgent.specs = [
      {
        id: "j-ui0001-lag-phase",
        text: "# Bootstrap the lag phase\n\n## Question\nHow certain is the lag phase?\n\n## Steps\n1. Fit each strain. (independent)\n2. Resample <b>raw</b> points.\n\n## Estimate\nabout 10-30 min\n",
      },
      { id: "j-ui0001-medium-model", text: "# Strain by medium model\n\n## Estimate\nabout 1-2 h\n" },
      // 0.002 min is 120 ms, so its run asks after 360 ms.
      { id: "j-ui0001-slow", text: "# Slow permutation test\n\n## Estimate\nabout 0.001-0.002 min\n" },
    ];
    fakeAgent.specRunWork["j-ui0001-lag-phase"] = {
      outputs: [{ file: "summary.csv", text: "strain,lag_h\nA,1.5\n", description: "The fitted lag phase." }],
      cards: [makeInsightCard("lag-ci", "Bootstrap Lag CI", ["overview"])],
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
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });
    const createResp = await fetch(`${server.url}api/boards`, {
      method: "POST",
      headers: server.authHeaders,
      body: JSON.stringify({ name: "Specs Board", sourcePaths: [sourceCsv], interestLine: "" }),
    });
    assert.equal(createResp.status, 201);
    const created = (await createResp.json()) as BoardReport;
    for (let attempt = 0; attempt < 100; attempt++) {
      const current = (await (await fetch(`${server.url}api/boards/${encodeURIComponent(created.id)}`, { headers: server.authHeaders })).json()) as BoardReport;
      if (current.run === null && current.queuedJobs.length === 3) break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }

    const pythonUiCheck = `
import sys
from playwright.sync_api import sync_playwright

launch_url = sys.argv[1]
hold_file = sys.argv[2]
console_errors = []
page_errors = []
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1360, "height": 860})
    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
    page.on("pageerror", lambda err: page_errors.append(str(err)))
    page.goto(launch_url, wait_until="networkidle")
    page.get_by_role("button", name="Specs Board", exact=True).click()
    page.wait_for_function("() => document.querySelector('.jobs-trigger')?.textContent === '3 queued'")
    trigger = page.locator(".jobs-trigger")
    trigger.click()
    page.wait_for_selector(".jobs-popover")
    assert [el.get_attribute("aria-label") for el in page.locator(".jobs-section").all()] == ["Queued", "Running", "Finished"]
    row = page.locator('.jobs-section[aria-label="Queued"] .queued-job-row[data-job-id="j-ui0001-lag-phase"]')
    assert row.locator(".queued-job-title").inner_text() == "Bootstrap the lag phase"
    assert row.locator(".queued-job-estimate").inner_text() == "est. 10-30 min"
    assert row.locator(".queued-job-view, .queued-job-edit, .queued-job-outputs-toggle, .job-state").count() == 0

    # Clicking the spec title button opens the spec to read, with raw HTML shown as text.
    row.locator(".queued-job-title").click()
    page.wait_for_selector(".jobs-popover", state="detached")
    page.wait_for_selector(".spec-markdown")
    assert page.locator(".spec-markdown h3").inner_text() == "Bootstrap the lag phase"
    assert page.locator(".spec-markdown h4").all_inner_texts()[0].lower() == "question"
    assert page.locator(".spec-markdown ol li").count() == 2
    assert page.locator(".spec-markdown b").count() == 0
    assert "<b>raw</b>" in page.locator(".spec-markdown").inner_text()

    # Edit inside the modal saves the text; the row never shows "out of date".
    page.locator(".spec-modal-edit").click()
    editor = page.locator(".spec-editor")
    editor.fill(editor.input_value().replace("about 10-30 min", "about 2-3 h"))
    page.get_by_role("button", name="Save").click()
    page.wait_for_selector(".spec-markdown")
    page.keyboard.press("Escape")
    page.wait_for_selector(".spec-modal", state="detached")
    assert page.evaluate("() => document.activeElement?.classList.contains('jobs-trigger')")
    trigger.click()
    page.wait_for_selector(".jobs-popover")
    assert row.locator(".queued-job-estimate").inner_text() == "est. 2-3 h"
    assert "out of date" not in page.locator(".jobs-popover").inner_text().lower()

    # Run carries out the spec; once done it moves to Finished with "Done · 1 card", Show cards, Run again, and Remove.
    row.get_by_role("button", name="Run Bootstrap the lag phase").click()
    finished_row = page.locator('.jobs-section[aria-label="Finished"] .queued-job-row[data-job-id="j-ui0001-lag-phase"]')
    finished_row.wait_for()
    assert finished_row.locator(".queued-job-outcome").inner_text() == "Done · 1 card"
    assert finished_row.locator(".queued-job-run").inner_text().strip() == "Run again"
    assert finished_row.locator(".queued-job-outputs-toggle").count() == 0
    # Show cards closes the dropdown and highlights the card made by the spec run.
    finished_row.locator(".queued-job-show-cards").click()
    page.wait_for_selector(".jobs-popover", state="detached")
    page.wait_for_selector(".card.card-highlight")
    highlighted_ids = [el.get_attribute("data-card-id") for el in page.locator(".card.card-highlight").all()]
    assert len(highlighted_ids) == 1 and highlighted_ids[0].endswith("-lag-ci"), highlighted_ids
    # Wait for the post-spec synthesis board run to end so only the two queued specs remain active.
    page.wait_for_function("() => document.querySelector('.jobs-trigger')?.textContent === '2 queued'")

    # A running spec sits under Running with elapsed time, Stop, disabled Edit inside the modal, and overtime ask at 3x.
    open(hold_file, "w").close()
    trigger.click()
    page.wait_for_selector(".jobs-popover")
    slow_queued = page.locator('.jobs-section[aria-label="Queued"] .queued-job-row[data-job-id="j-ui0001-slow"]')
    assert slow_queued.locator(".queued-job-estimate").inner_text() == "est. under 1 min"
    slow_queued.get_by_role("button", name="Run Slow permutation test").click()
    slow_running = page.locator('.jobs-section[aria-label="Running"] .queued-job-row[data-job-id="j-ui0001-slow"]')
    slow_running.locator(".queued-job-overtime").wait_for()
    assert slow_running.locator(".queued-job-elapsed").count() == 1
    assert "1 over time" in trigger.inner_text()
    # Clicking the running spec's title opens it to read with Edit disabled.
    slow_running.locator(".queued-job-title").click()
    page.wait_for_selector(".spec-markdown")
    assert page.locator(".spec-modal-edit").is_disabled()
    page.keyboard.press("Escape")
    page.wait_for_selector(".spec-modal", state="detached")
    trigger.click()
    page.wait_for_selector(".jobs-popover")
    slow_running.get_by_role("button", name="Keep going").click()
    slow_running.locator(".queued-job-overtime").wait_for(state="detached")
    slow_running.locator(".queued-job-overtime").wait_for()
    slow_running.locator(".queued-job-overtime-stop").click()
    slow_finished = page.locator('.jobs-section[aria-label="Finished"] .queued-job-row[data-job-id="j-ui0001-slow"]')
    slow_finished.wait_for()
    assert slow_finished.locator(".queued-job-outcome").inner_text() == "Stopped"
    assert slow_finished.locator(".queued-job-show-cards").count() == 0
    assert slow_finished.locator(".queued-job-overtime").count() == 0
    assert "over time" not in trigger.inner_text()

    # Dismiss takes the queued spec out of the queue and keeps focus inside the popover; Finished specs do not add to the button count.
    dismiss = page.locator('.jobs-section[aria-label="Queued"] .queued-job-row[data-job-id="j-ui0001-medium-model"] .queued-job-dismiss')
    dismiss.focus()
    page.keyboard.press("Enter")
    page.wait_for_function("() => document.querySelectorAll('.queued-job-row').length === 2")
    assert page.evaluate("() => document.querySelector('.jobs-popover')?.contains(document.activeElement) && document.activeElement?.tagName === 'BUTTON'")
    assert trigger.inner_text().strip() == "Jobs"
    assert console_errors == [], f"Console errors: {console_errors}"
    assert page_errors == [], f"Page errors: {page_errors}"
    browser.close()
`;
    await execFileAsync("python3", ["-c", pythonUiCheck, server.launchUrl, holdFile], { timeout: 25_000 });
    // The run of the spec rewrote the estimate that the edit made out of date.
    assert.match(await readFile(path.join(boardsFolder, created.id, "work/jobs/j-ui0001-lag-phase.md"), "utf8"), /## Estimate\nabout 5-10 min\n/);
  });
});
