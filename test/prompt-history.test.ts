// Tests for Ticket 37: asked questions provenance (`askedPrompt`) on enlarged cards,
// `board.promptHistory`, authoritative app-private derivation, and headless Chromium dark/light UI.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { FakeAgentProgram } from "../src/agent-programs/fake-agent-program.ts";
import { FIXED_CARDS } from "../src/agent-programs/fake-cards.ts";
import { INTERACTION_LOG_FILE, TARGETED_OUTCOMES_FILE } from "../src/server/board-store.ts";
import { pinUvDownload } from "../src/server/python-environment.ts";
import { startServer, type RunningServer } from "../src/server/server.ts";
import type { BoardReport, CardRecordReport } from "../src/shared/api.ts";
import { makeGrowthCard } from "./growth-card.ts";
import { writeTinyPaper } from "./tiny-paper.ts";

const execFileAsync = promisify(execFile);
const DIST_RENDERER_FOLDER = fileURLToPath(new URL("../dist/renderer", import.meta.url));
const SRC_RENDERER_FOLDER = fileURLToPath(new URL("../src/renderer", import.meta.url));
const STAND_IN_UV_FOLDER = fileURLToPath(new URL("stand-in-uv", import.meta.url));

async function waitForBoard(
  server: RunningServer,
  boardId: string,
  predicate: (board: BoardReport) => boolean,
  timeoutMs = 10_000,
): Promise<BoardReport> {
  const deadline = Date.now() + timeoutMs;
  let latest: BoardReport | undefined;
  while (Date.now() < deadline) {
    const resp = await fetch(`${server.url}api/boards/${encodeURIComponent(boardId)}`, {
      headers: server.authHeaders,
    });
    assert.equal(resp.status, 200);
    latest = (await resp.json()) as BoardReport;
    if (predicate(latest)) return latest;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for board "${boardId}" condition. Last state: ${JSON.stringify(latest)}`);
}

describe("Prompt provenance and history API", () => {
  let root: string;
  let boardsFolder: string;
  let dataFolder: string;
  let sourceCsv: string;
  let server: RunningServer | undefined;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "deep-dive-prompt-history-"));
    boardsFolder = path.join(root, "boards");
    dataFolder = path.join(root, "data");
    await Promise.all([mkdir(boardsFolder, { recursive: true }), mkdir(dataFolder, { recursive: true })]);
    sourceCsv = path.join(root, "growth.csv");
    await writeFile(sourceCsv, "strain,od\nA,0.5\nB,0.9\n");
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    await rm(root, { recursive: true, force: true });
  });

  test("records prompts newest-first in board.promptHistory, returns authoritative askedPrompt on card records, and filters removed cards from outputCardIds", async () => {
    const fakeAgent = new FakeAgentProgram([makeGrowthCard("overview", "Growth Overview")]);
    fakeAgent.promptCards = [
      makeGrowthCard("answer-a", "Strain Lag Analysis"),
      makeGrowthCard("answer-b", "Control Baseline"),
    ];

    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder: SRC_RENDERER_FOLDER,
      agentPrograms: [fakeAgent],
      cardCheckIntervalMs: 10,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    const createResp = await fetch(`${server.url}api/boards`, {
      method: "POST",
      headers: server.authHeaders,
      body: JSON.stringify({ name: "Provenance Board", sourcePaths: [sourceCsv], interestLine: "" }),
    });
    assert.equal(createResp.status, 201);
    const created = (await createResp.json()) as BoardReport;

    const initialBoard = await waitForBoard(server, created.id, (b) => b.run === null && b.cards.some((card) => card.id === "overview"));
    // Omitted when empty so existing board JSON contracts remain unchanged.
    assert.equal("promptHistory" in initialBoard, false);

    // Non-prompt card omits askedPrompt from GET .../record.
    const overviewRecordResp = await fetch(
      `${server.url}api/boards/${encodeURIComponent(created.id)}/cards/overview/record`,
      { headers: server.authHeaders },
    );
    assert.equal(overviewRecordResp.status, 200);
    const overviewRecord = (await overviewRecordResp.json()) as CardRecordReport;
    assert.equal("askedPrompt" in overviewRecord, false);

    // Ask first (board-level) prompt producing two cards.
    const firstQuestion = "Why does strain B lag behind strain A?";
    const firstPromptResp = await fetch(`${server.url}api/boards/${encodeURIComponent(created.id)}/prompts`, {
      method: "POST",
      headers: server.authHeaders,
      body: JSON.stringify({ text: firstQuestion }),
    });
    assert.equal(firstPromptResp.status, 201);

    const afterFirst = await waitForBoard(
      server,
      created.id,
      (b) => b.targetedRuns.length === 0 && (b.promptHistory?.[0]?.outputCardIds.length ?? 0) === 2,
    );
    assert.equal(afterFirst.promptHistory?.length, 1);
    assert.equal(afterFirst.promptHistory![0]!.text, firstQuestion);
    assert.equal(afterFirst.promptHistory![0]!.cardId, undefined);
    assert.deepEqual(afterFirst.promptHistory![0]!.outputCardIds, ["answer-a", "answer-b"]);
    assert.ok(afterFirst.promptHistory![0]!.time.length > 0);

    // Ask second (card-specific) prompt producing one card.
    const secondQuestion = "Compare variance across replicates";
    fakeAgent.promptCards = [makeGrowthCard("answer-c", "Replicate Variance")];
    const secondPromptResp = await fetch(`${server.url}api/boards/${encodeURIComponent(created.id)}/prompts`, {
      method: "POST",
      headers: server.authHeaders,
      body: JSON.stringify({ text: secondQuestion, cardId: "overview" }),
    });
    assert.equal(secondPromptResp.status, 201);

    const afterSecond = await waitForBoard(
      server,
      created.id,
      (b) => b.targetedRuns.length === 0 && b.promptHistory?.length === 2 && b.promptHistory[0]!.outputCardIds.length === 1,
    );
    // Newest first!
    assert.equal(afterSecond.promptHistory![0]!.text, secondQuestion);
    assert.equal(afterSecond.promptHistory![0]!.cardId, "overview");
    assert.deepEqual(afterSecond.promptHistory![0]!.outputCardIds, ["answer-c"]);
    assert.equal(afterSecond.promptHistory![1]!.text, firstQuestion);
    assert.deepEqual(afterSecond.promptHistory![1]!.outputCardIds, ["answer-a", "answer-b"]);

    // GET .../record returns askedPrompt for prompt-generated cards and omits it for overview.
    const answerARecord = (await (
      await fetch(`${server.url}api/boards/${encodeURIComponent(created.id)}/cards/answer-a/record`, {
        headers: server.authHeaders,
      })
    ).json()) as CardRecordReport;
    assert.equal(answerARecord.askedPrompt, firstQuestion);

    const answerCRecord = (await (
      await fetch(`${server.url}api/boards/${encodeURIComponent(created.id)}/cards/answer-c/record`, {
        headers: server.authHeaders,
      })
    ).json()) as CardRecordReport;
    assert.equal(answerCRecord.askedPrompt, secondQuestion);

    // Agent tampering with board-folder mirror interaction-log.jsonl or targeted-outcomes.json cannot spoof askedPrompt or promptHistory.
    const boardFolder = path.join(boardsFolder, created.id);
    await writeFile(
      path.join(boardFolder, INTERACTION_LOG_FILE),
      JSON.stringify({ time: "2026-12-10T00:00:00.000Z", action: "prompt", text: "SPOOFED PROMPT" }) + "\n",
    );
    await writeFile(
      path.join(boardFolder, TARGETED_OUTCOMES_FILE),
      JSON.stringify({ analyses: {}, remakes: {}, webSearches: {}, prompts: { fake: { lineNumber: 1, outputCardIds: ["overview"] } }, handledLines: [1] }) + "\n",
    );
    const spoofCheckOverview = (await (
      await fetch(`${server.url}api/boards/${encodeURIComponent(created.id)}/cards/overview/record`, {
        headers: server.authHeaders,
      })
    ).json()) as CardRecordReport;
    assert.equal("askedPrompt" in spoofCheckOverview, false);
    const spoofCheckAnswerA = (await (
      await fetch(`${server.url}api/boards/${encodeURIComponent(created.id)}/cards/answer-a/record`, {
        headers: server.authHeaders,
      })
    ).json()) as CardRecordReport;
    assert.equal(spoofCheckAnswerA.askedPrompt, firstQuestion);

    // Removing one prompt-generated card filters it cleanly out of outputCardIds while preserving surviving cards.
    const removeResp = await fetch(
      `${server.url}api/boards/${encodeURIComponent(created.id)}/cards/answer-a/thumbs-down`,
      {
        method: "POST",
        headers: server.authHeaders,
        body: JSON.stringify({ reason: "No longer needed" }),
      },
    );
    assert.equal(removeResp.status, 200);
    const afterRemove = (await removeResp.json()) as BoardReport;
    assert.deepEqual(afterRemove.promptHistory![1]!.outputCardIds, ["answer-b"]);

    // Removing the second card leaves outputCardIds empty for that prompt while keeping the prompt entry in history.
    const removeSecondResp = await fetch(
      `${server.url}api/boards/${encodeURIComponent(created.id)}/cards/answer-b/thumbs-down`,
      {
        method: "POST",
        headers: server.authHeaders,
        body: JSON.stringify({}),
      },
    );
    assert.equal(removeSecondResp.status, 200);
    const afterRemoveBoth = (await removeSecondResp.json()) as BoardReport;
    assert.deepEqual(afterRemoveBoth.promptHistory![1]!.outputCardIds, []);
  });

  test("caps board.promptHistory at 100 newest prompts while still resolving askedPrompt for older prompt-created cards", async () => {
    const fakeAgent = new FakeAgentProgram([makeGrowthCard("overview", "Growth Overview")]);
    fakeAgent.promptCards = [makeGrowthCard("early-answer", "Early Prompt Card")];

    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder: SRC_RENDERER_FOLDER,
      agentPrograms: [fakeAgent],
      cardCheckIntervalMs: 10,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    const createResp = await fetch(`${server.url}api/boards`, {
      method: "POST",
      headers: server.authHeaders,
      body: JSON.stringify({ name: "Capped History Board", sourcePaths: [sourceCsv], interestLine: "" }),
    });
    assert.equal(createResp.status, 201);
    const created = (await createResp.json()) as BoardReport;
    await waitForBoard(server, created.id, (b) => b.run === null && b.cards.some((card) => card.id === "overview"));

    // Send prompt #1 through the real API so it produces `early-answer` and records targeted-outcomes.json.
    const firstQuestion = "Prompt number 1";
    const p1 = await fetch(`${server.url}api/boards/${encodeURIComponent(created.id)}/prompts`, {
      method: "POST",
      headers: server.authHeaders,
      body: JSON.stringify({ text: firstQuestion }),
    });
    assert.equal(p1.status, 201);
    await waitForBoard(
      server,
      created.id,
      (b) => b.targetedRuns.length === 0 && b.promptHistory?.[0]?.outputCardIds.includes("early-answer") === true,
    );

    // Append 104 more prompt entries directly to the app-private interaction log to exercise the 100-item cap without 104 runs.
    const stateRoot = path.join(dataFolder, "board-state");
    const stateEntries = (await readdir(stateRoot, { withFileTypes: true })).filter((d) => d.isDirectory());
    assert.equal(stateEntries.length, 1);
    const privateLog = path.join(stateRoot, stateEntries[0]!.name, INTERACTION_LOG_FILE);
    const extraLines: string[] = [];
    for (let i = 2; i <= 105; i++) {
      extraLines.push(
        JSON.stringify({
          time: new Date(Date.UTC(2026, 11, 10, 12, 0, i)).toISOString(),
          action: "prompt",
          text: `Prompt number ${i}`,
        }),
      );
    }
    await appendFile(privateLog, extraLines.join("\n") + "\n", "utf8");

    const boardResp = await fetch(`${server.url}api/boards/${encodeURIComponent(created.id)}`, {
      headers: server.authHeaders,
    });
    assert.equal(boardResp.status, 200);
    const board = (await boardResp.json()) as BoardReport;
    assert.equal(board.promptHistory?.length, 100);
    assert.equal(board.promptHistory![0]!.text, "Prompt number 105");
    assert.equal(board.promptHistory![99]!.text, "Prompt number 6");

    // Card created by prompt #1 (outside the 100-item board history window) still resolves askedPrompt via streaming lookup!
    const earlyRecordResp = await fetch(
      `${server.url}api/boards/${encodeURIComponent(created.id)}/cards/early-answer/record`,
      { headers: server.authHeaders },
    );
    assert.equal(earlyRecordResp.status, 200);
    const earlyRecord = (await earlyRecordResp.json()) as CardRecordReport;
    assert.equal(earlyRecord.askedPrompt, firstQuestion);
  });
});

describe("Prompt history and enlarged card provenance UI", () => {
  let root: string;
  let boardsFolder: string;
  let dataFolder: string;
  let server: RunningServer | undefined;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "deep-dive-prompt-history-ui-"));
    boardsFolder = path.join(root, "boards");
    dataFolder = path.join(root, "data");
    await Promise.all([mkdir(boardsFolder, { recursive: true }), mkdir(dataFolder, { recursive: true })]);
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    await rm(root, { recursive: true, force: true });
  });

  test("History popover opens above prompt dock, jumps to generated card, reuses questions, closes on Escape/outside-click with focus restore, clamps at 1440px/800px/800x360, and shows Asked: provenance in enlarged details", async (t) => {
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

    const fakeAgent = new FakeAgentProgram([
      makeGrowthCard("overview", "Growth Overview"),
      makeGrowthCard("baseline", "Baseline Controls"),
    ]);

    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder: DIST_RENDERER_FOLDER,
      agentPrograms: [fakeAgent],
      cardCheckIntervalMs: 20,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    const createResp = await fetch(`${server.url}api/boards`, {
      method: "POST",
      headers: server.authHeaders,
      body: JSON.stringify({ name: "History UI Board", sourcePaths: [sourceCsv], interestLine: "" }),
    });
    assert.equal(createResp.status, 201);
    const created = (await createResp.json()) as BoardReport;
    // The card of the source ingest of growth.csv and the two cards of the first analysis run.
    await waitForBoard(server, created.id, (b) => b.run === null && b.cards.length === 3);

    const pythonUiCheck = `
import sys
from playwright.sync_api import sync_playwright

launch_url = sys.argv[1]
console_errors = []
page_errors = []

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
    page.on("pageerror", lambda err: page_errors.append(str(err)))

    page.goto(launch_url, wait_until="networkidle")

    # Standalone browser guard on Home (window.deepDive is undefined): Add files must show inline message without crashing.
    page.get_by_role("button", name="Add files", exact=True).click()
    assert "Open the desktop app" in page.locator(".new-board .error").inner_text()

    page.get_by_role("button", name="History UI Board", exact=True).click()
    page.wait_for_selector('.card[data-card-id="overview"]')
    page.wait_for_function("""() => {
      const frames = [...document.querySelectorAll('.card iframe')];
      return frames.length === 3 && frames.every((f) => Number(f.getAttribute('height')) !== 240);
    }""")

    # Standalone browser guard on Board: Add data must show inline message without crashing.
    page.locator(".actions-trigger").click()
    page.get_by_role("menuitem", name="Add data").click()
    assert "Open the desktop app" in page.locator(".top-bar .run-message").inner_text()

    # Interest profile and findings drawer closes on Escape and restores focus to its trigger button.
    profile_btn = page.locator('button.profile-button[aria-label="Interest profile and findings"]')
    profile_btn.click()
    page.locator(".board-memory textarea").wait_for(state="visible")
    # The findings note is the second tab of the same drawer.
    page.get_by_role("tab", name="Findings").click()
    page.locator('textarea[aria-label="Findings text"]').wait_for(state="visible")
    page.get_by_role("tab", name="Interest profile").click()
    page.locator('textarea[aria-label="Interest profile text"]').wait_for(state="visible")
    page.locator(".board-memory textarea").focus()
    page.keyboard.press("Escape")
    page.locator(".board-memory").wait_for(state="hidden")
    assert page.evaluate("""() => document.activeElement?.getAttribute('aria-label') === 'Interest profile and findings'"""), "Escape must restore focus to Interest profile and findings trigger"

    # History button must be hidden when no prompts have been asked yet.
    assert page.locator('button[aria-label="Asked questions"]').count() == 0

    # Board tiles must never show asked-prompt clutter.
    assert page.locator(".asked-prompt").count() == 0

    # Ask first question via the prompt box.
    q1 = "How does strain B compare to strain A?"
    prompt_input = page.locator('textarea[aria-label="Prompt for the board"]')
    prompt_input.fill(q1)
    prompt_input.press("Enter")

    # Wait for History button and the generated card chip to appear.
    history_btn = page.locator('button[aria-label="Asked questions"]')
    history_btn.wait_for(state="visible")
    page.wait_for_function("""() => document.querySelectorAll('.card').length === 4""")

    # Verify History trigger is borderless.
    border_width = page.evaluate("""() => getComputedStyle(document.querySelector('button[aria-label="Asked questions"]')).borderTopWidth""")
    assert border_width == "0px", f"Expected borderless History button, got borderTopWidth={border_width}"

    # Ask a second question so we verify newest-first ordering.
    q2 = "What outliers appear in replicate 3?"
    prompt_input.fill(q2)
    prompt_input.press("Enter")
    page.wait_for_function("""() => document.querySelectorAll('.card').length === 5""")

    # Track iframe reloads once all 5 cards have finished loading.
    page.wait_for_function("""() => {
      const frames = [...document.querySelectorAll('.card iframe')];
      return frames.length === 5 && frames.every((f) => Number(f.getAttribute('height')) !== 240);
    }""")
    page.evaluate("""() => {
      window.__iframeLoads = [];
      for (const frame of document.querySelectorAll('iframe')) {
        frame.addEventListener('load', () => { window.__iframeLoads.push(frame.dataset.cardId); });
      }
    }""")

    # Open History popover in dark mode at 1440x900 and verify ordering, title tooltips, chips, and clamping above dock.
    history_btn.click()
    popover = page.locator(".prompt-history-popover")
    popover.wait_for(state="visible")
    # Wait until both rows have their chips populated (after targeted prompt outcomes settle).
    page.wait_for_function("""() => document.querySelectorAll('.prompt-history-chip').length === 2""")

    rows = page.locator(".prompt-history-row")
    assert rows.count() == 2
    assert rows.nth(0).locator(".prompt-history-text").inner_text().strip() == q2
    assert rows.nth(0).locator(".prompt-history-text").get_attribute("title") == q2
    assert rows.nth(1).locator(".prompt-history-text").inner_text().strip() == q1
    assert rows.nth(1).locator(".prompt-history-text").get_attribute("title") == q1
    assert rows.nth(0).locator(".prompt-history-time").inner_text().strip() != ""

    def assert_clamped(vw, vh):
        pbox = popover.bounding_box()
        tbox = history_btn.bounding_box()
        assert pbox is not None and tbox is not None
        assert pbox["x"] >= 11, f"Left overflow at {vw}x{vh}: {pbox}"
        assert pbox["y"] >= 11, f"Top overflow at {vw}x{vh}: {pbox}"
        assert pbox["x"] + pbox["width"] <= vw - 11, f"Right overflow at {vw}x{vh}: {pbox}"
        assert pbox["y"] + pbox["height"] <= vh - 11, f"Bottom overflow at {vw}x{vh}: {pbox}"
        assert pbox["y"] + pbox["height"] <= tbox["y"] + 1, f"Popover overlaps prompt dock at {vw}x{vh}: {pbox} vs {tbox}"

    assert_clamped(1440, 900)

    # Verify clamping at 800x640 and 800x360!
    page.set_viewport_size({"width": 800, "height": 640})
    page.wait_for_timeout(50)
    assert_clamped(800, 640)

    page.set_viewport_size({"width": 800, "height": 360})
    page.wait_for_timeout(50)
    assert_clamped(800, 360)

    # Restore desktop viewport and test Escape closes cleanly + returns focus to trigger button.
    page.set_viewport_size({"width": 1440, "height": 900})
    page.wait_for_timeout(50)
    page.keyboard.press("Escape")
    popover.wait_for(state="detached")
    assert page.evaluate("""() => document.activeElement?.getAttribute('aria-label') === 'Asked questions'"""), "Escape must restore focus to History trigger"

    # Re-open and test outside-click closes cleanly + returns focus to trigger button.
    history_btn.click()
    popover.wait_for(state="visible")
    page.locator(".prompt-history-backdrop").click(position={"x": 40, "y": 40})
    popover.wait_for(state="detached")
    assert page.evaluate("""() => document.activeElement?.getAttribute('aria-label') === 'Asked questions'"""), "Outside click must restore focus to History trigger"

    # Re-open and click the first row's card chip -> jumps & highlights that card and closes popover.
    history_btn.click()
    popover.wait_for(state="visible")
    first_chip = rows.nth(0).locator(".prompt-history-chip").first
    generated_card_id = first_chip.get_attribute("data-card-id")
    assert generated_card_id is not None and generated_card_id != ""
    first_chip.click()
    popover.wait_for(state="detached")
    page.wait_for_selector(f'.card[data-card-id="{generated_card_id}"].card-highlight')

    # Re-open and click Reuse button on second row -> closes popover and populates prompt textarea.
    history_btn.click()
    popover.wait_for(state="visible")
    rows.nth(1).locator(".prompt-history-reuse").click()
    popover.wait_for(state="detached")
    assert prompt_input.input_value() == q1
    assert page.evaluate("""() => document.activeElement?.getAttribute('aria-label') === 'Prompt for the board'""")
    prompt_input.fill("")

    # Enlarge the prompt-generated card and verify Asked: provenance beside line of origin, font size, and compact follow-up prompt box.
    def assert_enlarged_prompt_compact(label):
        prompt_box = page.locator(".card-details .prompt-box.card-prompt")
        prompt_box.wait_for(state="visible")
        box = prompt_box.bounding_box()
        assert box is not None
        assert 40 <= box["height"] <= 80, f"Expected compact card prompt box in {label}, got height={box['height']}"
        textarea_box = prompt_box.locator("textarea").bounding_box()
        submit_box = prompt_box.locator('button[type="submit"]').bounding_box()
        vh = page.viewport_size["height"]
        assert textarea_box is not None and submit_box is not None
        assert textarea_box["y"] + textarea_box["height"] <= vh, f"Textarea clipped below viewport in {label}: {textarea_box} vs {vh}"
        assert submit_box["y"] + submit_box["height"] <= vh, f"Submit button clipped below viewport in {label}: {submit_box} vs {vh}"

    page.locator(f'.card[data-card-id="{generated_card_id}"]').click(position={"x": 40, "y": 40})
    asked_el = page.locator(".origin-row .asked-prompt")
    asked_el.wait_for(state="visible")
    asked_text = asked_el.inner_text().strip()
    assert asked_text == f'Asked: "{q2}"', f"Unexpected asked provenance text: {asked_text!r}"
    assert asked_el.get_attribute("title") == q2
    asked_font_size = page.evaluate("""() => getComputedStyle(document.querySelector('.origin-row .asked-prompt')).fontSize""")
    assert asked_font_size == "14.5px", f"Expected .asked-prompt font-size 14.5px (--text-ui), got {asked_font_size}"
    assert_enlarged_prompt_compact("dark 1440x900")

    page.set_viewport_size({"width": 800, "height": 900})
    page.wait_for_timeout(50)
    assert_enlarged_prompt_compact("dark 800x900")
    page.set_viewport_size({"width": 1440, "height": 900})
    page.wait_for_timeout(50)

    # Close enlarged card, switch to light mode, verify History popover clamping & non-prompt card omits Asked:.
    page.keyboard.press("Escape")
    page.wait_for_selector(".card-panel.enlarged", state="detached")
    page.locator(".theme-toggle").click()
    page.wait_for_function("() => document.documentElement.dataset.theme === 'light'")

    history_btn.click()
    popover.wait_for(state="visible")
    assert_clamped(1440, 900)
    page.keyboard.press("Escape")
    popover.wait_for(state="detached")

    # Enlarge non-prompt card -> origin-row exists, no .asked-prompt, and compact follow-up prompt box in light mode at 1440x900 and 800x900.
    page.locator('.card[data-card-id="overview"]').click(position={"x": 40, "y": 40})
    page.locator(".origin-row .line-of-origin").wait_for(state="visible")
    assert page.locator(".origin-row .asked-prompt").count() == 0
    assert_enlarged_prompt_compact("light 1440x900")

    page.set_viewport_size({"width": 800, "height": 900})
    page.wait_for_timeout(50)
    assert_enlarged_prompt_compact("light 800x900")

    iframe_loads = page.evaluate("() => window.__iframeLoads")
    assert iframe_loads == [], f"Expected 0 iframe reloads, got {iframe_loads}"
    assert console_errors == [], f"Console errors: {console_errors}"
    assert page_errors == [], f"Page errors: {page_errors}"
    browser.close()
`;

    await execFileAsync("python3", ["-c", pythonUiCheck, server.launchUrl], { timeout: 25_000 });
  });
});

describe("Question card answers UI", () => {
  let root: string;
  let server: RunningServer | undefined;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "deep-dive-question-ui-"));
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    await rm(root, { recursive: true, force: true });
  });

  test("a question card shows Why?, closed, and its options without boxes or borders, the recommended one marked, and a field below the card; an answer takes the card off the board and the prompt history changes it, in dark and light mode at 1440px and 800px", async (t) => {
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
    const boardsFolder = path.join(root, "boards");
    const dataFolder = path.join(root, "data");
    await Promise.all([mkdir(boardsFolder, { recursive: true }), mkdir(dataFolder, { recursive: true })]);
    const sourceCsv = path.join(root, "growth.csv");
    await writeFile(sourceCsv, "strain,od\nA,0.5\nB,0.9\n");
    // The extracted card that the question card rests on is made from paper.pdf.
    const sourcePaper = path.join(root, "paper.pdf");
    await writeTinyPaper(sourcePaper);
    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder: DIST_RENDERER_FOLDER,
      agentPrograms: [new FakeAgentProgram(FIXED_CARDS)],
      cardCheckIntervalMs: 20,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });
    const createResp = await fetch(`${server.url}api/boards`, {
      method: "POST",
      headers: server.authHeaders,
      body: JSON.stringify({ name: "Question UI Board", sourcePaths: [sourceCsv, sourcePaper], interestLine: "" }),
    });
    assert.equal(createResp.status, 201);
    const created = (await createResp.json()) as BoardReport;
    await waitForBoard(server, created.id, (b) => b.run === null && b.cards.some((card) => card.id === "growth-question"));

    const pythonUiCheck = `
import sys
from playwright.sync_api import sync_playwright

errors = []
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    page.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" else None)
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.goto(sys.argv[1], wait_until="networkidle")
    page.get_by_role("button", name="Question UI Board", exact=True).click()
    card = page.locator('.card[data-card-id="growth-question"]')
    card.locator(".question-bar").wait_for()

    def measure_when_still():
        # After a resize the layout can still move: the card and its answer bar are measured together until two measurements agree.
        measure = """card => [card, card.querySelector('.question-bar')].map((element) => {
            const { x, y, width, height } = element.getBoundingClientRect();
            return { x, y, width, height };
        })"""
        previous = None
        while True:
            boxes = card.evaluate(measure)
            if boxes == previous:
                return boxes
            previous = boxes
            page.wait_for_timeout(50)

    def set_theme(theme):
        if page.evaluate("() => document.documentElement.dataset.theme") != theme:
            page.locator(".theme-toggle").click()
            page.wait_for_function(f"() => document.documentElement.dataset.theme === '{theme}'")

    for theme in ["dark", "light"]:
        set_theme(theme)
        for width in [1440, 800]:
            page.set_viewport_size({"width": width, "height": 900})
            card.scroll_into_view_if_needed()
            # Only the thumbs down, which declines the question; the answers are the app's, below the card.
            assert card.locator(".card-actions button").count() == 1
            options = card.locator(".question-option")
            assert [options.nth(i).locator(".question-option-answer").inner_text().strip() for i in range(options.count())] == ["Lag phase recommended", "Exponential phase"]
            # An option is its answer alone, a line of text without a box.
            assert card.locator(".question-option-effect").count() == 0
            assert options.nth(1).get_attribute("title") is None
            boxes = card.evaluate("""card => [...card.querySelectorAll('.question-option')].map((element) => {
                const style = getComputedStyle(element);
                return [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth, style.boxShadow, style.backgroundColor];
            })""")
            assert boxes == [["0px", "0px", "0px", "0px", "none", "rgba(0, 0, 0, 0)"]] * 2, boxes
            why = card.locator(".question-why-toggle")
            assert why.get_attribute("aria-expanded") == "false" and card.locator(".question-why").count() == 0
            card_box, bar_box = measure_when_still()
            assert bar_box["y"] + bar_box["height"] <= card_box["y"] + card_box["height"] + 1, (width, card_box, bar_box)
            card.locator(".question-typed input").click()
            assert page.locator(".card-panel.enlarged").count() == 0
            assert page.evaluate("() => document.documentElement.scrollWidth <= window.innerWidth"), width

    why = card.locator(".question-why-toggle")
    why.click()
    assert page.locator(".card-panel.enlarged").count() == 0
    assert card.locator(".question-why").inner_text().strip() == "Figure 2b and the computed doubling times both put strain C last, but neither tells the lag phase and the exponential phase apart."
    card_box, bar_box = measure_when_still()
    assert bar_box["y"] + bar_box["height"] <= card_box["y"] + card_box["height"] + 1, (card_box, bar_box)
    why.click()
    assert card.locator(".question-why").count() == 0

    # The enlarged question card has the answer field and no prompt box of its own.
    card.locator("iframe").click(position={"x": 30, "y": 20}, force=True)
    page.wait_for_selector(".card-panel.enlarged .question-bar")
    page.locator(".card-panel.enlarged .line-of-origin").wait_for()
    assert page.locator(".card-panel.enlarged .card-prompt").count() == 0
    assert page.locator(".card-panel.enlarged input, .card-panel.enlarged textarea").count() == 1
    page.keyboard.press("Escape")
    page.wait_for_selector(".card-panel.enlarged", state="detached")

    set_theme("dark")
    page.set_viewport_size({"width": 1440, "height": 900})
    card.locator(".question-option", has_text="Lag phase").click()
    card.wait_for(state="detached")

    history_btn = page.locator('button[aria-label="Asked questions"]')
    popover = page.locator(".prompt-history-popover")
    row = popover.locator('.prompt-history-row[data-prompt-id="question:growth-question"]')
    for theme, width in [("dark", 1440), ("light", 800)]:
        set_theme(theme)
        page.set_viewport_size({"width": width, "height": 900})
        history_btn.click()
        popover.wait_for(state="visible")
        assert row.locator(".prompt-history-text").inner_text().strip() == "Study strain C's lag phase or its exponential phase next?"
        assert row.locator(".prompt-history-answer-text").inner_text().strip() == "Lag phase"
        row.locator('button[aria-label="Change the answer"]').click()
        assert row.locator('.question-option[aria-pressed="true"]').inner_text().startswith("Lag phase")
        box = popover.bounding_box()
        assert box["x"] >= 11 and box["x"] + box["width"] <= width - 11 and box["y"] >= 11, (width, box)
        if theme == "dark":
            page.keyboard.press("Escape")
            popover.wait_for(state="detached")

    # The answer's own request returns after the board the server pushes, as it can on a busy machine: the answers close when it returns.
    answer_requests = []
    page.route("**/answer", lambda route: answer_requests.append((route, route.fetch())))
    row.locator(".question-typed input").fill("Neither: the stationary phase")
    row.locator(".question-typed input").press("Enter")
    page.wait_for_function("""() => document.querySelector('.prompt-history-row[data-prompt-id="question:growth-question"] .prompt-history-answer-text')?.textContent === 'Neither: the stationary phase'""")
    while not answer_requests:
        page.wait_for_timeout(20)
    route, response = answer_requests[0]
    route.fulfill(response=response)
    row.locator(".question-answers").wait_for(state="detached")
    assert errors == [], errors
    browser.close()
`;
    await execFileAsync("python3", ["-c", pythonUiCheck, server.launchUrl], { timeout: 25_000 });
    const answers = (await readFile(path.join(boardsFolder, created.id, INTERACTION_LOG_FILE), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((line) => line.action === "answer-question")
      .map((line) => line.answer);
    assert.deepEqual(answers, ["Lag phase", "Neither: the stationary phase"]);
  });

  test("after a changed answer the asked questions list the cards made with the earlier answer, whose titles open the card, and Keep them closes the list, in dark and light mode at 1440px and 800px; the end-of-run message of Redo these names the remade card, whose title opens it", async (t) => {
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
    const boardsFolder = path.join(root, "boards");
    const dataFolder = path.join(root, "data");
    await Promise.all([mkdir(boardsFolder, { recursive: true }), mkdir(dataFolder, { recursive: true })]);
    const sourceCsv = path.join(root, "growth.csv");
    await writeFile(sourceCsv, "strain,od\nA,0.5\nB,0.9\n");
    const sourcePaper = path.join(root, "paper.pdf");
    await writeTinyPaper(sourcePaper);
    const fakeAgent = new FakeAgentProgram(FIXED_CARDS);
    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder: DIST_RENDERER_FOLDER,
      agentPrograms: [fakeAgent],
      cardCheckIntervalMs: 20,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });
    const running = server;
    const post = async (urlPath: string, body?: unknown) => {
      const response = await fetch(`${running.url}api/boards${urlPath}`, { method: "POST", headers: running.authHeaders, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      assert.ok(response.ok, `${urlPath}: ${response.status}`);
      return (await response.json()) as BoardReport;
    };
    const created = await post("", { name: "Earlier Answer Board", sourcePaths: [sourceCsv, sourcePaper], interestLine: "" });
    const boardPath = `/${encodeURIComponent(created.id)}`;
    const isIdle = (board: BoardReport) => board.run === null && board.targetedRuns.length === 0;
    await waitForBoard(server, created.id, (b) => isIdle(b) && b.cards.some((card) => card.id === "growth-question"));
    await post(`${boardPath}/cards/growth-question/answer`, { answer: "Lag phase" });
    await waitForBoard(server, created.id, isIdle);
    // A run after the answer makes a computed card with it.
    fakeAgent.cards = [...FIXED_CARDS, makeGrowthCard("lag-doubling-times", "Doubling time in the lag phase")];
    await post(`${boardPath}/run`);
    await waitForBoard(server, created.id, (b) => isIdle(b) && b.cards.some((card) => card.id === "lag-doubling-times"));
    await post(`${boardPath}/cards/growth-question/answer`, { answer: "Exponential phase" });
    await waitForBoard(server, created.id, isIdle);

    const pythonUiCheck = `
import sys
from playwright.sync_api import sync_playwright

errors = []
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    page.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" else None)
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.goto(sys.argv[1], wait_until="networkidle")
    page.get_by_role("button", name="Earlier Answer Board", exact=True).click()
    page.locator('.card[data-card-id="lag-doubling-times"]').wait_for()

    def set_theme(theme):
        if page.evaluate("() => document.documentElement.dataset.theme") != theme:
            page.locator(".theme-toggle").click()
            page.wait_for_function(f"() => document.documentElement.dataset.theme === '{theme}'")

    history_btn = page.locator('button[aria-label="Asked questions"]')
    popover = page.locator(".prompt-history-popover")
    cards = popover.locator('.prompt-history-row[data-prompt-id="question:growth-question"] .earlier-answer-cards')
    for theme, width in [("dark", 1440), ("light", 800)]:
        set_theme(theme)
        page.set_viewport_size({"width": width, "height": 900})
        history_btn.click()
        popover.wait_for(state="visible")
        assert cards.locator(".earlier-answer-cards-count").inner_text().strip() == "1 card was made with the earlier answer"
        assert cards.locator(".earlier-answer-card-link").inner_text().strip() == "Doubling time in the lag phase"
        assert [button.inner_text().strip() for button in cards.locator(".earlier-answer-cards-actions button").all()] == ["Redo these", "Keep them"]
        # The list and its buttons are plain text, without a box.
        for element in [cards, *cards.locator(".earlier-answer-cards-actions button").all()]:
            look = element.evaluate("(el) => { const style = getComputedStyle(el); return [style.borderTopStyle, style.backgroundColor]; }")
            assert look == ["none", "rgba(0, 0, 0, 0)"], look
        box = cards.bounding_box()
        popover_box = popover.bounding_box()
        assert box["x"] >= popover_box["x"] and box["x"] + box["width"] <= popover_box["x"] + popover_box["width"], (width, box, popover_box)
        # A title opens its card.
        cards.locator(".earlier-answer-card-link").click()
        popover.wait_for(state="detached")
        page.locator('.card[data-card-id="lag-doubling-times"] .card-panel.enlarged').wait_for()
        page.keyboard.press("Escape")
        page.wait_for_selector(".card-panel.enlarged", state="detached")

    history_btn.click()
    popover.wait_for(state="visible")
    cards.locator("button", has_text="Keep them").click()
    cards.wait_for(state="detached")
    assert errors == [], errors
    browser.close()
`;
    await execFileAsync("python3", ["-c", pythonUiCheck, server.launchUrl], { timeout: 25_000 });
    const after = await waitForBoard(server, created.id, isIdle);
    assert.equal(after.promptHistory?.find((item) => item.answeredQuestion?.cardId === "growth-question")?.answeredQuestion?.cardsOfEarlierAnswer, undefined);
    assert.deepEqual(after.targetedRuns, []);

    // The answer changed once more lists the card again; Redo these remakes it, and the end-of-run message names it.
    await post(`${boardPath}/cards/growth-question/answer`, { answer: "Lag phase" });
    await waitForBoard(server, created.id, isIdle);
    fakeAgent.remakeCards = { "lag-doubling-times": [makeGrowthCard("lag-doubling-times", "Doubling time remade")] };
    const pythonRedoCheck = `
import sys
from playwright.sync_api import sync_playwright

errors = []
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    page.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" else None)
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.goto(sys.argv[1], wait_until="networkidle")
    page.get_by_role("button", name="Earlier Answer Board", exact=True).click()
    page.locator('.card[data-card-id="lag-doubling-times"]').wait_for()
    page.locator('button[aria-label="Asked questions"]').click()
    cards = page.locator('.prompt-history-popover .prompt-history-row[data-prompt-id="question:growth-question"] .earlier-answer-cards')
    cards.locator("button", has_text="Redo these").click()
    cards.wait_for(state="detached")
    page.keyboard.press("Escape")
    message = page.locator("button.run-message", has_text="Redo these remade")
    message.wait_for(timeout=20000)
    text = message.inner_text().strip()
    assert text.startswith('Redo these remade 1 of 1 card made with the earlier answer to "') and text.endswith(': "Doubling time remade".'), text
    message.click()
    link = page.locator(".run-message-panel .run-message-card-link")
    assert link.inner_text().strip() == "Doubling time remade"
    link.click()
    page.locator('.card[data-card-id="lag-doubling-times"] .card-panel.enlarged').wait_for()
    assert errors == [], errors
    browser.close()
`;
    await execFileAsync("python3", ["-c", pythonRedoCheck, server.launchUrl], { timeout: 40_000 });
  });
});
