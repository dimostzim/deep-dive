// Headless Chromium checks of the board window: what the card controls offer, opening cards from the keyboard,
// which board report the window keeps, a failed board read, and Show cards in Jobs.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { FakeAgentProgram, type FakeCard } from "../src/agent-programs/fake-agent-program.ts";
import { pinUvDownload } from "../src/server/python-environment.ts";
import { startServer, type RunningServer } from "../src/server/server.ts";
import type { BoardReport, CardWidth } from "../src/shared/api.ts";
import { makeGrowthCard } from "./growth-card.ts";

const execFileAsync = promisify(execFile);
const DIST_RENDERER_FOLDER = fileURLToPath(new URL("../dist/renderer", import.meta.url));
const STAND_IN_UV_FOLDER = fileURLToPath(new URL("stand-in-uv", import.meta.url));

// A computed card made from the board's growth.csv, whose code the card details show.
function makeResultCard(id: string, title: string, width: CardWidth = 2): FakeCard {
  return makeGrowthCard(id, title, width, "# Observed from data.\nprint(open('sources/growth.csv').read())");
}

/** The Python preamble of every check: opens the board named `board_name` in headless Chromium at `width` pixels. */
const PYTHON_PREAMBLE = `
import json, sys, urllib.parse, urllib.request
from playwright.sync_api import sync_playwright

url, launch_url, token, board_id, board_name = sys.argv[1:6]
enc = urllib.parse.quote(board_id)
page_errors = []

def api(path, body=None, method=None):
    data = None if body is None else json.dumps(body).encode()
    headers = {"X-Deep-Dive-Token": token}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(f"{url}{path}", data=data, headers=headers, method=method or ("GET" if data is None else "POST"))
    with urllib.request.urlopen(req) as resp:
        return resp.status, json.loads(resp.read().decode() or "null")

def open_board(p, width):
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": width, "height": 900})
    page.on("pageerror", lambda err: page_errors.append(str(err)))
    page.goto(launch_url, wait_until="networkidle")
    page.get_by_role("button", name=board_name, exact=True).click()
    page.wait_for_selector(".card[data-card-id]")
    return browser, page
`;

describe("board window", () => {
  let root: string;
  let server: RunningServer | undefined;
  let fakeAgent: FakeAgentProgram;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "deep-dive-board-window-"));
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    await rm(root, { recursive: true, force: true });
  });

  /** Starts the server with the fake agent program writing `cards`, and makes a board; undefined when Chromium cannot run here. */
  async function startBoard(t: TestContext, cards: FakeCard[], name: string): Promise<BoardReport | undefined> {
    const hasDistRenderer = await stat(path.join(DIST_RENDERER_FOLDER, "index.html")).then(
      (info) => info.isFile(),
      () => false,
    );
    if (!hasDistRenderer) {
      t.skip("dist/renderer is not built yet; run npm run build first");
      return undefined;
    }
    const hasPlaywright = await execFileAsync("python3", ["-c", "import playwright.sync_api"], { timeout: 10_000 }).then(
      () => true,
      () => false,
    );
    if (!hasPlaywright) {
      t.skip("Python Playwright is not installed on this host");
      return undefined;
    }
    const boardsFolder = path.join(root, "boards");
    const dataFolder = path.join(root, "data");
    await Promise.all([mkdir(boardsFolder), mkdir(dataFolder)]);
    const sourceCsv = path.join(root, "growth.csv");
    await writeFile(sourceCsv, "strain,od\nA,0.5\nB,0.9\n");
    fakeAgent = new FakeAgentProgram(cards);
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
    const created = await fetch(`${server.url}api/boards`, {
      method: "POST",
      headers: server.authHeaders,
      body: JSON.stringify({ name, sourcePaths: [sourceCsv], interestLine: "" }),
    });
    assert.equal(created.status, 201);
    const board = (await created.json()) as BoardReport;
    for (let attempt = 0; attempt < 200; attempt++) {
      const current = (await (await fetch(`${server.url}api/boards/${encodeURIComponent(board.id)}`, { headers: server.authHeaders })).json()) as BoardReport;
      // The card of the source ingest and every card of the first analysis run.
      if (current.run === null && current.targetedRuns.length === 0 && current.cards.length > cards.length) return current;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("The first run did not end");
  }

  async function runCheck(board: BoardReport, script: string): Promise<void> {
    await execFileAsync("python3", ["-c", PYTHON_PREAMBLE + script, server!.url, server!.launchUrl, server!.token, board.id, board.name], {
      timeout: 60_000,
    });
  }

  test("the card feedback offers no Remake for a panel the user added, and offers it for other cards", async (t) => {
    const board = await startBoard(t, [makeResultCard("overview", "Growth overview")], "Remake offer");
    if (board === undefined) return;
    const created = await fetch(`${server!.url}api/boards/${encodeURIComponent(board.id)}/cards`, {
      method: "POST",
      headers: server!.authHeaders,
      body: JSON.stringify({ title: "Bench notes", note: "Strain C grew slowly." }),
    });
    assert.equal(created.status, 201);
    const userCardId = ((await created.json()) as BoardReport).cards[0]!.id;
    await runCheck(
      board,
      `
user_card_id = ${JSON.stringify(userCardId)}
with sync_playwright() as p:
    browser, page = open_board(p, 1440)
    def modes(card_id):
        page.locator(f'.card[data-card-id="{card_id}"]').hover()
        page.locator(f'.card[data-card-id="{card_id}"] button.thumbs-down').click()
        page.wait_for_selector(".thumbs-down-popover")
        labels = [label.strip() for label in page.locator('.thumbs-down-modes [role="radio"]').all_inner_texts()]
        page.keyboard.press("Escape")
        page.wait_for_selector(".thumbs-down-popover", state="detached")
        return labels
    user_modes = modes(user_card_id)
    agent_modes = modes("overview")
    assert not any("Remake" in label for label in user_modes), user_modes
    assert len(user_modes) == 2, user_modes
    assert any("Remake" in label for label in agent_modes), agent_modes
    assert page_errors == [], page_errors
    browser.close()
`,
    );
  });

  test("a card action's response that comes after a newer live update does not put the older board back on screen", async (t) => {
    const board = await startBoard(t, [makeResultCard("overview", "Growth overview")], "Late response");
    if (board === undefined) return;
    await runCheck(
      board,
      `
import time
held = []
with sync_playwright() as p:
    browser, page = open_board(p, 1440)
    # The pin is done on the server at once; only its response reaches the window late.
    page.route("**/cards/overview/actions", lambda route: held.append((route, route.fetch())))
    pin = page.locator('.card[data-card-id="overview"] .card-actions button[aria-label="Pin to the top"]')
    page.locator('.card[data-card-id="overview"]').hover()
    pin.click()
    deadline = time.time() + 10
    while not held and time.time() < deadline:
        page.wait_for_timeout(50)
    assert held, "the pin request did not reach the server"
    status, unpinned_board = api(f"api/boards/{enc}/cards/overview/actions", {"action": "unpin"})
    assert status == 200 and not unpinned_board["cards"][0]["pinned"], unpinned_board
    # The live update of the unpin arrives while the response of the pin is held.
    page.wait_for_timeout(1000)
    route, response = held[0]
    route.fulfill(response=response)
    page.wait_for_timeout(1000)
    assert page.locator('.card[data-card-id="overview"] .card-actions button[aria-label="Unpin"]').count() == 0, "the card shows as pinned again"
    assert page_errors == [], page_errors
    browser.close()
`,
    );
  });
  test("a failed board read says why and offers Retry and Back, and the message goes once a read succeeds", async (t) => {
    const board = await startBoard(t, [makeResultCard("overview", "Growth overview")], "Unreadable board");
    if (board === undefined) return;
    await runCheck(
      board,
      `
import os, urllib.error
board_file = ${JSON.stringify(path.join(root, "boards", board.id, "board.json"))}
with sync_playwright() as p:
    browser, page = open_board(p, 800)
    original = open(board_file).read()
    with open(board_file, "w") as file:
        file.write("{")
    # A change on the board makes the window read it again, and that read fails.
    try:
        api(f"api/boards/{enc}/cards/overview/actions", {"action": "pin"})
    except urllib.error.HTTPError:
        pass
    alert = page.locator(".board-read-error")
    alert.wait_for(timeout=10000)
    text = alert.inner_text()
    assert "Deep Dive could not read this board." in text and "out of date" in text, text
    assert page.locator('.card[data-card-id="overview"]').count() == 1, "the board shown before is kept"
    with open(board_file, "w") as file:
        file.write(original)
    page.get_by_role("button", name="Retry").click()
    alert.wait_for(state="detached", timeout=10000)
    page.locator('.card[data-card-id="overview"] .card-actions button[aria-label="Unpin"]').wait_for(timeout=10000)

    # A board whose first read fails shows the reason in place of a blank board, and Back leads to the boards.
    page2 = browser.new_page(viewport={"width": 800, "height": 900})
    page2.route("**/events", lambda route: route.fulfill(status=200, headers={"Content-Type": "text/event-stream"}, body='retry: 600000\\nevent: read-failed\\ndata: {"error": "The board.json of this board cannot be read."}\\n\\n'))
    page2.goto(launch_url, wait_until="networkidle")
    page2.get_by_role("button", name=board_name, exact=True).click()
    alone = page2.locator(".board-read-error.board-read-error-alone")
    alone.wait_for(timeout=10000)
    assert "The board.json of this board cannot be read." in alone.inner_text()
    assert "out of date" not in alone.inner_text()
    alone.get_by_role("button", name="Back to the boards").click()
    page2.get_by_role("button", name=board_name, exact=True).wait_for(timeout=10000)
    assert page_errors == [], page_errors
    browser.close()
`,
    );
  });
  test("a keyboard user opens a card with Tab and Enter, closes it with Escape, and gets the focus back on the card at 800px", async (t) => {
    const board = await startBoard(
      t,
      [makeResultCard("overview", "Growth overview"), makeResultCard("lag-phase", "Lag phase by strain", 1)],
      "Keyboard opening",
    );
    if (board === undefined) return;
    await runCheck(
      board,
      `
with sync_playwright() as p:
    browser, page = open_board(p, 800)
    open_button = page.get_by_role("button", name="Open Lag phase by strain", exact=True)
    assert open_button.count() == 1, "each card has an Open button named with its title"
    box = open_button.bounding_box()
    assert box is None or box["width"] <= 1, f"the Open button is not seen before it has the focus: {box}"
    for _ in range(60):
        if page.evaluate("() => document.activeElement?.getAttribute('aria-label')") == "Open Lag phase by strain":
            break
        page.keyboard.press("Tab")
    else:
        raise AssertionError("Tab never reached the Open button of the card")
    box = open_button.bounding_box()
    assert box is not None and box["width"] > 20, f"the focused Open button is seen: {box}"
    page.keyboard.press("Enter")
    page.wait_for_selector('.card[data-card-id="lag-phase"] .card-panel.enlarged')
    page.keyboard.press("Escape")
    page.wait_for_selector(".card-panel.enlarged", state="detached")
    page.wait_for_function("() => document.activeElement?.getAttribute('aria-label') === 'Open Lag phase by strain'")
    assert page_errors == [], page_errors
    browser.close()
`,
    );
  });
  test("an open card whose card record changed says so, holds its actions until it is reloaded, and then shows the new record", async (t) => {
    const board = await startBoard(
      t,
      [makeResultCard("overview", "Growth overview"), makeResultCard("lag-phase", "Lag phase by strain", 1)],
      "Changed while open",
    );
    if (board === undefined) return;
    await runCheck(
      board,
      `
record_file = ${JSON.stringify(path.join(root, "boards", board.id, "cards", "overview.json"))}
with sync_playwright() as p:
    browser, page = open_board(p, 1440)
    page.locator('.card[data-card-id="overview"]').click()
    panel = page.locator('.card[data-card-id="overview"] .card-panel.enlarged')
    panel.wait_for()
    details = page.locator(".card-details")
    details.locator(".line-of-origin").click()
    page.wait_for_function("() => document.querySelector('.card-details')?.textContent.includes('Observed from data.')")
    with open(record_file) as file:
        record = json.load(file)
    record["code"] = "# Observed again in new data."
    with open(record_file, "w") as file:
        json.dump(record, file)
    # Another change on the board brings the changed card to the window.
    api(f"api/boards/{enc}/cards/lag-phase/actions", {"action": "pin"})
    notice = panel.locator(".card-changed")
    notice.wait_for(timeout=10000)
    assert "This card changed since you opened it." in notice.inner_text(), notice.inner_text()
    assert panel.locator('button[aria-label="Pin to the top"]').is_disabled(), "the actions wait for the reload"
    assert "Observed from data." in details.inner_text(), "the record shown is still the one of the card shown"
    notice.get_by_role("button", name="Reload").click()
    notice.wait_for(state="detached")
    page.wait_for_function("() => document.querySelector('.card-details')?.textContent.includes('Observed again in new data.')")
    assert panel.locator('button[aria-label="Pin to the top"]').is_enabled()
    assert page_errors == [], page_errors
    browser.close()
`,
    );
  });
  test("an open suggestion card that changed keeps its suggestion with the card shown and holds every button that acts on it until it is reloaded", async (t) => {
    const suggestion: FakeCard = {
      id: "paper",
      html: `<!doctype html><html><head><meta name="card-width" content="2"></head><body><h1>A paper on lag phase</h1><p>It measures the lag phase.</p></body></html>`,
      record: { kind: "suggestion", agentProgram: "fake agent program", model: "fake-model", date: "2026-12-10", reason: "It measures the lag phase.", link: "https://example.org/first.pdf" },
    };
    const board = await startBoard(t, [suggestion, makeResultCard("overview", "Growth overview")], "Suggestion changed while open");
    if (board === undefined) return;
    await runCheck(
      board,
      `
import urllib.error
record_file = ${JSON.stringify(path.join(root, "boards", board.id, "cards", "paper.json"))}
with sync_playwright() as p:
    browser, page = open_board(p, 1440)
    page.locator('.card[data-card-id="paper"] .open-card').focus()
    page.keyboard.press("Enter")
    panel = page.locator('.card[data-card-id="paper"] .card-panel.enlarged')
    panel.wait_for()
    shown_version = next(card["version"] for card in api(f"api/boards/{enc}")[1]["cards"] if card["id"] == "paper")
    with open(record_file) as file:
        record = json.load(file)
    record["link"] = "https://example.org/second.pdf"
    with open(record_file, "w") as file:
        json.dump(record, file)
    # Another change on the board brings the changed card to the window.
    api(f"api/boards/{enc}/cards/overview/actions", {"action": "pin"})
    panel.locator(".card-changed").wait_for(timeout=10000)
    bar = panel.locator(".suggestion-bar")
    assert "example.org/first.pdf" in bar.inner_text(), bar.inner_text()
    assert bar.locator(".suggestion-link").is_disabled(), "the link waits for the reload"
    assert bar.get_by_role("button", name="Add as source").is_disabled(), "Add as source waits for the reload"
    # A request about the version shown is refused now that the card changed.
    try:
        api(f"api/boards/{enc}/cards/paper/add-source", {"cardVersion": shown_version})
        raise AssertionError("Add as source of the earlier version was not refused")
    except urllib.error.HTTPError as error:
        assert error.code == 409, error.code
    panel.locator(".card-changed").get_by_role("button", name="Reload").click()
    panel.locator(".card-changed").wait_for(state="detached")
    assert "example.org/second.pdf" in bar.inner_text(), bar.inner_text()
    assert bar.get_by_role("button", name="Add as source").is_enabled()
    assert bar.locator(".suggestion-link").is_enabled()
    assert page_errors == [], page_errors
    browser.close()
`,
    );
  });
  test("a board whose live updates broke or were closed says it is reconnecting, opens them again, and stops saying so at the first live board report", async (t) => {
    const board = await startBoard(t, [makeResultCard("overview", "Growth overview")], "Reconnecting");
    if (board === undefined) return;
    await runCheck(
      board,
      `
status, report = api(f"api/boards/{enc}")
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    page.on("pageerror", lambda err: page_errors.append(str(err)))
    # The server closes the stream: an answer that is not a stream, which the browser does not retry.
    mode = {"events": "closed"}
    def answer_events(route):
        if mode["events"] == "closed":
            route.fulfill(status=503, body="")
        elif mode["events"] == "broken":
            # A stream that ends at once, after one board report the first time; the browser opens it again by itself.
            body = "retry: 300\\n\\n" if mode.get("reported") else "retry: 300\\ndata: " + json.dumps(report) + "\\n\\n"
            mode["reported"] = True
            route.fulfill(status=200, headers={"Content-Type": "text/event-stream"}, body=body)
        else:
            route.continue_()
    is_board_events = lambda address: address.endswith(f"/api/boards/{enc}/events")
    page.route(is_board_events, answer_events)
    page.goto(launch_url, wait_until="networkidle")
    page.get_by_role("button", name=board_name, exact=True).click()
    page.wait_for_selector('.card[data-card-id="overview"]')
    notice = page.locator(".board-reconnecting")
    notice.wait_for(timeout=10000)
    assert "Reconnecting" in notice.inner_text(), notice.inner_text()
    mode["events"] = "live"
    notice.wait_for(state="detached", timeout=10000)
    api(f"api/boards/{enc}/cards/overview/actions", {"action": "pin"})
    page.locator('.card[data-card-id="overview"] .card-actions button[aria-label="Unpin"]').wait_for(timeout=10000)

    page2 = browser.new_page(viewport={"width": 1440, "height": 900})
    page2.on("pageerror", lambda err: page_errors.append(str(err)))
    mode["events"] = "broken"
    page2.route(is_board_events, answer_events)
    page2.goto(launch_url, wait_until="networkidle")
    page2.get_by_role("button", name=board_name, exact=True).click()
    page2.wait_for_selector('.card[data-card-id="overview"]')
    notice2 = page2.locator(".board-reconnecting")
    notice2.wait_for(timeout=10000)
    mode["events"] = "live"
    notice2.wait_for(state="detached", timeout=10000)
    page2.locator('.card[data-card-id="overview"] .card-actions button[aria-label="Unpin"]').wait_for(timeout=10000)
    assert page_errors == [], page_errors
    browser.close()
`,
    );
  });
  test("Show cards in Jobs scrolls to the matching card that comes first on the board and highlights every match", async (t) => {
    // The page keeps cards in the order of their ids; on the board "zeta" comes first and "alpha" last.
    const ids = ["zeta", "beta", "gamma", "delta", "epsilon", "alpha"];
    const board = await startBoard(t, ids.map((id) => makeResultCard(id, `Result ${id}`, 4)), "Show cards");
    if (board === undefined) return;
    await runCheck(
      board,
      `
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    page.on("pageerror", lambda err: page_errors.append(str(err)))
    status, report = api(f"api/boards/{enc}")
    # The board's cards after the card of the source ingest of the board's source.
    assert [card["id"] for card in report["cards"]][1:] == ${JSON.stringify(ids)}, [card["id"] for card in report["cards"]]
    report["queuedJobs"] = [{"id": "job-1", "title": "Growth curves", "estimate": None, "estimateOutOfDate": False, "state": "done", "run": None, "lastRun": {"runId": "tr-111111222222", "outcome": "done", "cardIds": ["alpha", "zeta"]}}]
    page.route("**/events", lambda route: route.fulfill(status=200, headers={"Content-Type": "text/event-stream"}, body="retry: 600000\\ndata: " + json.dumps(report) + "\\n\\n"))
    page.goto(launch_url, wait_until="networkidle")
    page.get_by_role("button", name=board_name, exact=True).click()
    page.wait_for_selector('.card[data-card-id="alpha"]')
    page.evaluate("() => window.scrollTo(0, document.body.scrollHeight)")
    page.locator(".jobs-trigger").click()
    page.locator(".queued-job-show-cards").click()
    highlighted = page.eval_on_selector_all(".card.card-highlight", "cards => cards.map(card => card.dataset.cardId)")
    assert sorted(highlighted) == ["alpha", "zeta"], highlighted
    page.wait_for_timeout(1000)
    box = page.locator('.card[data-card-id="zeta"]').bounding_box()
    assert box is not None and box["y"] >= 0 and box["y"] < 900, f"the first match on the board is in view: {box}"
    assert page_errors == [], page_errors
    browser.close()
`,
    );
  });
});
