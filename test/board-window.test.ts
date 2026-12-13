// Headless Chromium checks of the board window: what the card controls offer, Set aside, opening cards from the
// keyboard, which board report the window keeps, a failed board read, Show cards in Jobs, and the results a direction card links to.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { FakeAgentProgram, type FakeCard, type FakePause, type FakeSpec, type FakeSpecRunWork } from "../src/agent-programs/fake-agent-program.ts";
import { CARD_STYLE } from "../src/server/figure-style.ts";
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

def open_board(p, width, init_script=None):
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": width, "height": 900})
    page.on("pageerror", lambda err: page_errors.append(str(err)))
    if init_script is not None:
        page.add_init_script(init_script)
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

  /**
   * Starts the server with the fake agent program writing `cards`, and the specs, choice of prominent cards and pause
   * given, and makes a board; undefined when Chromium cannot run here.
   */
  async function startBoard(
    t: TestContext,
    cards: FakeCard[],
    name: string,
    agent: { specs?: FakeSpec[]; specRunWork?: Record<string, FakeSpecRunWork>; prominentCards?: { prominent: string[] }; pause?: FakePause } = {},
  ): Promise<BoardReport | undefined> {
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
    fakeAgent = new FakeAgentProgram(cards, agent.pause);
    fakeAgent.prominentCards = agent.prominentCards;
    fakeAgent.specs = agent.specs ?? [];
    Object.assign(fakeAgent.specRunWork, agent.specRunWork);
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

  test("a card set aside from the feedback box waits under Set aside, closed below the board, and Bring back, a pin or a thumbs up moves it back", async (t) => {
    const board = await startBoard(
      t,
      [makeResultCard("first", "First growth result"), makeResultCard("second", "Second growth result"), makeResultCard("third", "Third growth result")],
      "Set aside",
    );
    if (board === undefined) return;
    await runCheck(
      board,
      `
def card(card_id):
    return page.locator(f'.card[data-card-id="{card_id}"]')
def band():
    return page.locator(".card-band-toggle", has_text="Set aside")
def wait_for_set_aside_count(count):
    page.wait_for_function("(count) => [...document.querySelectorAll('.card-band-toggle')].some((toggle) => toggle.textContent.startsWith('Set aside') && toggle.querySelector('.card-band-count').textContent.trim() === '· ' + count)", arg=count)

with sync_playwright() as p:
    browser, page = open_board(p, 1440)
    assert band().count() == 0, "no band without a card set aside"

    # The feedback box sets the card aside: its card leaves the board for the closed band.
    card("second").hover()
    card("second").locator("button.thumbs-down").click()
    popover = page.locator(".thumbs-down-popover")
    popover.get_by_role("radio", name="Set aside").click()
    assert popover.get_by_label("Optional note for setting this card aside").is_visible()
    popover.get_by_role("button", name="Set aside", exact=True).click()
    popover.wait_for(state="detached")
    card("second").wait_for(state="detached")
    wait_for_set_aside_count(1)
    assert band().get_attribute("aria-expanded") == "false"

    status, _ = api(f"api/boards/{enc}/cards/third/send-to-end", {})
    assert status == 200
    wait_for_set_aside_count(2)
    card("third").wait_for(state="detached")

    # Open, the band shows its cards below its line, each with Bring back.
    band().click()
    assert band().get_attribute("aria-expanded") == "true"
    card("second").wait_for()
    card("third").wait_for()
    band_bottom = band().bounding_box()["y"] + band().bounding_box()["height"]
    first_top = card("first").bounding_box()["y"]
    for card_id in ["second", "third"]:
        assert card(card_id).bounding_box()["y"] > band_bottom, card_id
        assert card(card_id).bounding_box()["y"] > first_top, card_id
    assert card("first").get_by_role("button", name="Bring back", exact=True).count() == 0

    card("second").get_by_role("button", name="Bring back", exact=True).click()
    wait_for_set_aside_count(1)
    assert card("second").bounding_box()["y"] < band().bounding_box()["y"], "the card brought back is on the board, above the band"
    assert card("second").get_by_role("button", name="Bring back", exact=True).count() == 0
    # Bring back takes the setting aside back and gives no thumbs up.
    card("second").hover()
    assert card("second").locator('.card-actions button[aria-label="Thumbs up"]').get_attribute("aria-pressed") == "false"

    # A pin on a card set aside brings it back too, and the band goes with its last card.
    card("third").hover()
    card("third").locator('.card-actions button[aria-label="Pin to the top"]').click()
    band().wait_for(state="detached")
    assert card("third").bounding_box()["y"] <= card("first").bounding_box()["y"]

    status, current = api(f"api/boards/{enc}")
    assert [c["id"] for c in current["cards"] if c.get("isDemoted")] == [], current["cards"]
    assert [c["thumbsUp"] for c in current["cards"] if c["id"] == "second"] == [False], current["cards"]
    assert page_errors == [], page_errors
    browser.close()
`,
    );
    const log = (await readFile(path.join(root, "boards", board.id, "interaction-log.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { action: string; cardId: string });
    assert.deepEqual(
      log.filter((line) => line.cardId === "second").map((line) => line.action),
      ["send-to-end", "show-on-board"],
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
# Keeps each board report that the live updates bring, before the window takes it.
record_live_reports = '''
const BoardEvents = window.EventSource;
window.liveReports = [];
window.EventSource = class extends BoardEvents {
  constructor(...args) {
    super(...args);
    this.addEventListener("message", (event) => window.liveReports.push(JSON.parse(event.data)));
  }
};
'''
with sync_playwright() as p:
    browser, page = open_board(p, 1440, record_live_reports)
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
    # A live update read after the pin's response and showing the unpin is taken while that response is held, and the window draws it.
    page.wait_for_function(
        "(revision) => window.liveReports.some((report) => report.revision > revision && !report.cards[0].pinned)",
        arg=held[0][1].json()["revision"],
    )
    page.evaluate("() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
    unpin = page.locator('.card[data-card-id="overview"] .card-actions button[aria-label="Unpin"]')
    assert unpin.count() == 1, "until its response, the window shows the pin it asked for"
    route, response = held[0]
    route.fulfill(response=response)
    # The window's own pin goes once the response is processed; then the newer live update shows.
    page.locator('.card[data-card-id="overview"] .card-actions button[aria-label="Pin to the top"]').wait_for(state="attached", timeout=10000)
    assert unpin.count() == 0, "the card shows as pinned again"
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

  test("the message at the end of a prompt lists the existing card it named, back from Set aside, and its title opens the card", async (t) => {
    const board = await startBoard(t, [makeResultCard("first", "First growth result"), makeResultCard("second", "Second growth result")], "Named cards");
    if (board === undefined) return;
    const boardUrl = `${server!.url}api/boards/${encodeURIComponent(board.id)}`;
    assert.equal((await fetch(`${boardUrl}/cards/second/send-to-end`, { method: "POST", headers: server!.authHeaders })).status, 200);
    fakeAgent.promptCards = [];
    fakeAgent.prominentCards = { prominent: [], namedCards: [{ cardId: "second", sentence: "It shows the growth of the second strain." }] };
    const prompted = await fetch(`${boardUrl}/prompts`, { method: "POST", headers: server!.authHeaders, body: JSON.stringify({ text: "How did the second strain grow?" }) });
    assert.equal(prompted.status, 201);
    for (let attempt = 0; attempt < 200; attempt++) {
      const current = (await (await fetch(boardUrl, { headers: server!.authHeaders })).json()) as BoardReport;
      if (current.targetedRuns.length === 0 && current.namedCards !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await runCheck(
      board,
      `
with sync_playwright() as p:
    browser, page = open_board(p, 1440)
    page.locator('.card[data-card-id="second"]').wait_for()
    assert page.locator(".card-band-toggle", has_text="Set aside").count() == 0, "the named card left Set aside"
    message = page.locator(".run-message.run-message--no-problem")
    assert message.inner_text() == 'Prompt "How did the second strain grow?" is answered by "Second growth result": It shows the growth of the second strain.', message.inner_text()
    message.click()
    panel = page.locator(".run-message-panel")
    assert panel.inner_text() == 'Prompt "How did the second strain grow?" is answered by Second growth result: It shows the growth of the second strain.', panel.inner_text()
    panel.get_by_role("button", name="Second growth result", exact=True).click()
    page.wait_for_selector('.card[data-card-id="second"] .card-panel.enlarged')
    assert page_errors == [], page_errors
    browser.close()
`,
    );
  });

  test("a named card and a run of Redo these whose saved texts hold line breaks show one row each, their white space made single", async (t) => {
    const board = await startBoard(t, [makeResultCard("first", "First growth result"), makeResultCard("second", "Second growth result")], "Line breaks");
    if (board === undefined) return;
    const boardFolder = path.join(root, "boards", board.id);
    await writeFile(
      path.join(boardFolder, "named-cards.json"),
      JSON.stringify([{ prompt: "Show Figure 1 panel B", cardId: "second", sentence: "It already shows Figure 1\npanel B on page 1 of paper.pdf." }]),
    );
    await writeFile(
      path.join(boardFolder, "redo-results.json"),
      JSON.stringify([{ question: "Which strain\nfirst?", listedCount: 2, remadeCardIds: ["first"], leftCount: 1, sentence: "Its result\ndoes not depend\n\non the answer." }]),
    );
    await runCheck(
      board,
      `
with sync_playwright() as p:
    browser, page = open_board(p, 1440)
    messages = page.locator(".run-message.run-message--no-problem")
    messages.first.wait_for()
    assert messages.count() == 2, messages.all_inner_texts()
    messages.nth(0).click()
    rows = page.locator(".run-message-panel p")
    assert rows.all_inner_texts() == ['Prompt "Show Figure 1 panel B" is answered by Second growth result: It already shows Figure 1 panel B on page 1 of paper.pdf.'], rows.all_inner_texts()
    messages.nth(0).click()
    messages.nth(1).click()
    assert rows.all_inner_texts() == ['Redo these remade 1 of 2 cards made with the earlier answer to "Which strain first?": First growth result. It left 1 card as it was: its result does not depend on the changed answer. Its result does not depend on the answer.'], rows.all_inner_texts()
    assert page_errors == [], page_errors
    browser.close()
`,
    );
  });

  test("a board opened again shows one closed line of what runs did while the user was away, ten items per group, links to their places, and no line once dismissed", async (t) => {
    const board = await startBoard(t, [makeResultCard("overview", "Growth overview")], "Away board");
    if (board === undefined) return;
    fakeAgent.cards = Array.from({ length: 12 }, (_, index) => makeResultCard(`away-${index + 1}`, `Result ${index + 1} made while away`));
    fakeAgent.specs = [{ id: "away-spec", text: "# Fit the lag phase\n\n## Estimate\nabout 10-30 min\n" }];
    fakeAgent.unreadSources = [{ source: "growth.csv", reason: "the table is cut short" }];
    const { stateId } = JSON.parse(await readFile(path.join(root, "boards", board.id, "board.json"), "utf8")) as { stateId: string };
    await runCheck(
      board,
      `
import os, time
last_visit_path = ${JSON.stringify(path.join(root, "data", "board-state", "STATE_ID", "last-visit.json"))}.replace("STATE_ID", ${JSON.stringify(stateId)})

def wait_until(condition, message):
    deadline = time.time() + 20
    while not condition():
        assert time.time() < deadline, message
        time.sleep(0.05)

with sync_playwright() as p:
    browser, page = open_board(p, 1280)
    assert page.locator(".since-last-visit").count() == 0, "no line at the first opening of a new board"
    page.get_by_role("button", name="Back to the boards").click()
    wait_until(lambda: os.path.exists(last_visit_path), "leaving the board records when")

    status, _ = api(f"api/boards/{enc}/run", method="POST")
    assert status == 201, status
    wait_until(lambda: (lambda b: b["run"] is None and not b["targetedRuns"])(api(f"api/boards/{enc}")[1]), "the run while away ended")

    page.get_by_role("button", name=board_name, exact=True).click()
    line = page.locator(".since-last-visit")
    line.wait_for()
    toggle = line.locator(".since-last-visit-toggle")
    assert toggle.inner_text() == "Since your last visit: 12 new cards, 12 findings changed, 1 analysis plan waiting, 1 message", toggle.inner_text()
    assert toggle.get_attribute("aria-expanded") == "false"
    toggle.click()
    def group(name):
        return line.get_by_role("region", name=name, exact=True)
    for name in ["New cards", "Findings"]:
        assert group(name).locator(".since-last-visit-link").count() == 10, name
        assert group(name).locator("li.muted").inner_text() == "2 more", name
    assert "Computed card" in group("New cards").inner_text(), group("New cards").inner_text()
    assert group("Messages").inner_text().endswith('"growth.csv" could not be read: the table is cut short.'), group("Messages").inner_text()

    # A new card opens enlarged, a finding opens the Findings tab of the board memory, and an analysis plan opens its dialog.
    group("New cards").locator(".since-last-visit-link").first.click()
    page.wait_for_selector('.card[data-card-id="away-1"] .card-panel.enlarged')
    page.keyboard.press("Escape")
    page.wait_for_selector(".card-panel.enlarged", state="detached")
    group("Findings").locator(".since-last-visit-link").first.click()
    memory = page.locator(".board-memory")
    memory.wait_for(state="visible")
    assert memory.get_by_role("tab", name="Findings").get_attribute("aria-selected") == "true"
    memory.get_by_role("button", name="Close the interest profile and findings").click()
    memory.wait_for(state="hidden")
    group("Choices waiting").get_by_role("button", name="Fit the lag phase").click()
    page.wait_for_selector(".spec-modal")
    page.get_by_role("button", name="Close the analysis plan").click()
    page.wait_for_selector(".spec-modal", state="detached")

    # Dismissed, the line goes, and the board opened again with nothing changed has none.
    line.get_by_role("button", name="Dismiss what changed since your last visit").click()
    line.wait_for(state="detached")
    page.get_by_role("button", name="Back to the boards").click()
    page.get_by_role("button", name=board_name, exact=True).click()
    page.wait_for_selector(".card[data-card-id]")
    page.wait_for_load_state("networkidle")
    assert page.locator(".since-last-visit").count() == 0, "nothing changed since the last visit"
    assert page_errors == [], page_errors
    browser.close()
`,
    );
  });

  test("a direction card links to the results for and against its conclusion, on the board and enlarged, and opens one under More results or Set aside from its band", async (t) => {
    const directionCard = (id: string, title: string, fields: Record<string, unknown>): FakeCard => ({
      id,
      html: `<!doctype html><html><head><meta name="card-width" content="2"><style>${CARD_STYLE}</style></head><body><h1>${title}</h1></body></html>`,
      record: {
        kind: "direction",
        agentProgram: "fake agent program",
        model: "fake-model",
        date: "2026-12-12",
        restsOn: ["r-first", "r-second", "r-control"],
        conclusion: "Strain C grows slowest in both experiments.",
        limitation: "The heat-killed control drifts upward, so part of the gap may be drift.",
        nextTest: "Repeat the curves with a fresh control.",
        ...fields,
      },
    });
    const cards = [
      makeGrowthCard("r-first", "Growth of strain A", 1, "print(1)"),
      makeGrowthCard("r-second", "Growth of strain B", 1, "print(2)"),
      makeGrowthCard("r-third", "Growth of strain C", 1, "print(3)"),
      makeGrowthCard("r-control", "Heat-killed control", 1, "print(4)"),
      // Written first, it is the earlier direction; it names no result, as a direction card made before the links does not.
      directionCard("direction-plain", "Strain C may grow slowest", {}),
      directionCard("direction-linked", "Strain C grows slowest", { supports: "r-first", against: "r-control" }),
    ];
    const board = await startBoard(t, cards, "Direction links", { prominentCards: { prominent: ["r-first", "r-second", "r-third"] } });
    if (board === undefined) return;
    assert.ok(board.cards.find((card) => card.id === "r-control")!.moreResults !== undefined, "the result against waits under More results");
    await runCheck(
      board,
      `
def card(card_id):
    return page.locator(f'.card[data-card-id="{card_id}"]')
def band(label):
    return page.locator(".card-band-toggle", has_text=label)
def labels(locator):
    return [label.strip() for label in locator.locator(".direction-parts dt").all_inner_texts()]
def texts(locator):
    return [text.strip() for text in locator.locator(".direction-parts dd").all_inner_texts()]
def enlarged(card_id):
    return page.locator(f'.card[data-card-id="{card_id}"] .card-panel.enlarged')

with sync_playwright() as p:
    browser, page = open_board(p, 1280)
    linked = card("direction-linked")
    linked.locator(".direction-link").first.wait_for()
    # Each label stands above its text, and each link follows the text it backs, after muted words.
    assert labels(linked) == ["What the results show", "What could change this", "What to do next"], labels(linked)
    assert linked.locator(".direction-parts dt").first.bounding_box()["y"] < linked.locator(".direction-parts dd").first.bounding_box()["y"]
    # Each label is heavier and one size larger than its text; "Based on:" and "See:" stay at the size of the text.
    def style(locator):
        return locator.evaluate("el => { const style = getComputedStyle(el); return [Number(style.fontWeight), parseFloat(style.fontSize)]; }")
    for index in range(3):
        label_weight, label_size = style(linked.locator(".direction-parts dt").nth(index))
        text_weight, text_size = style(linked.locator(".direction-parts dd").nth(index))
        assert label_weight > text_weight and label_size > text_size, (index, label_weight, text_weight, label_size, text_size)
    assert [style(lead)[1] for lead in linked.locator(".direction-parts dd .muted").all()] == [text_size, text_size]
    assert texts(linked)[0].endswith("Based on: Growth of strain A"), texts(linked)
    assert texts(linked)[1].endswith("See: Heat-killed control"), texts(linked)
    assert linked.locator(".direction-parts dd .muted").all_inner_texts() == ["Based on:", "See:"]
    assert linked.locator(".direction-link").all_inner_texts() == ["Growth of strain A", "Heat-killed control"]
    # A direction card that names no result shows its three parts with no link and no words for one.
    assert labels(card("direction-plain")) == ["What the results show", "What could change this", "What to do next"], labels(card("direction-plain"))
    assert card("direction-plain").locator(".direction-link").count() == 0
    assert not any("Based on:" in text or "See:" in text for text in texts(card("direction-plain"))), texts(card("direction-plain"))

    # The result against waits under More results: its link opens the band and the card from there.
    assert band("More results").get_attribute("aria-expanded") == "false"
    linked.get_by_role("button", name="Heat-killed control").click()
    enlarged("r-control").wait_for()
    assert band("More results").get_attribute("aria-expanded") == "true"
    page.keyboard.press("Escape")
    page.locator(".card-panel.enlarged").wait_for(state="detached")
    assert card("r-control").bounding_box()["y"] > band("More results").bounding_box()["y"], "the card is in its place under the open band"

    # Enlarged, the direction card shows the same links, and Rests on shows the titles, with the card id as tooltip.
    status, _ = api(f"api/boards/{enc}/cards/r-second/send-to-end", {})
    assert status == 200
    band("Set aside").wait_for()
    linked.locator(".direction-parts dt").first.click()
    rests_on = enlarged("direction-linked").locator(".rests-on button")
    rests_on.first.wait_for()
    assert [(button.inner_text(), button.get_attribute("title")) for button in rests_on.all()] == [("Growth of strain A", "r-first"), ("Growth of strain B", "r-second"), ("Heat-killed control", "r-control")]
    assert enlarged("direction-linked").locator(".direction-link").all_inner_texts() == ["Growth of strain A", "Heat-killed control"]
    # A card set aside opens from Rests on with its band.
    assert band("Set aside").get_attribute("aria-expanded") == "false"
    rests_on.get_by_text("Growth of strain B").click()
    enlarged("r-second").wait_for()
    assert band("Set aside").get_attribute("aria-expanded") == "true"
    page.keyboard.press("Escape")
    # The link for the result that supports the conclusion opens it on the board.
    linked.get_by_role("button", name="Growth of strain A").click()
    enlarged("r-first").wait_for()
    assert page_errors == [], page_errors
    browser.close()

    # A link to a card that is no longer shown is not drawn.
    status, report = api(f"api/boards/{enc}")
    for shown in report["cards"]:
        if shown["id"] == "direction-linked":
            shown["direction"]["against"] = "r-gone"
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1280, "height": 900})
    page.on("pageerror", lambda err: page_errors.append(str(err)))
    page.route("**/events", lambda route: route.fulfill(status=200, headers={"Content-Type": "text/event-stream"}, body="retry: 600000\\ndata: " + json.dumps(report) + "\\n\\n"))
    page.goto(launch_url, wait_until="networkidle")
    page.get_by_role("button", name=board_name, exact=True).click()
    linked = card("direction-linked")
    linked.locator(".direction-link").first.wait_for()
    assert labels(linked) == ["What the results show", "What could change this", "What to do next"], labels(linked)
    assert texts(linked)[0].endswith("Based on: Growth of strain A"), texts(linked)
    assert "See:" not in texts(linked)[1], texts(linked)
    assert page_errors == [], page_errors
    browser.close()
`,
    );
  });
  test("a direction card shows where the analysis of its next step stands: Run analysis with its estimate and Edit analysis plan while it waits, then running, finished, failed or stopped, and nothing once dismissed; a held card and a refusal", async (t) => {
    // A run of a spec is held at its pauses while this file exists; the browser check makes it.
    const holdFile = path.join(root, "hold-spec-runs");
    const directionCard = (id: string, specId: string): FakeCard => ({
      id,
      html: `<!doctype html><html><head><meta name="card-width" content="2"><style>${CARD_STYLE}</style></head><body><h1>Direction ${id}</h1></body></html>`,
      record: {
        kind: "direction",
        agentProgram: "fake agent program",
        model: "fake-model",
        date: "2026-12-12",
        restsOn: ["r-first", "r-second"],
        conclusion: "Strain C grows slowest.",
        limitation: "A longer lag phase and a slower exponential phase explain it equally well.",
        nextTest: "Resample the growth curves of each strain.",
        nextTestSpec: specId,
        supports: "r-first",
        against: "r-second",
      },
    });
    const spec = (id: string, title: string, estimate = ""): FakeSpec => ({ id, text: `# ${title}\n\n## Question\nHow certain is it?\n${estimate}` });
    const board = await startBoard(
      t,
      [
        makeGrowthCard("r-first", "Growth of strain A", 1, "print(1)"),
        makeGrowthCard("r-second", "Growth of strain B", 1, "print(2)"),
        directionCard("direction-run", "j-ui0002-lag-phase"),
        directionCard("direction-stopped", "j-ui0002-stopped"),
        directionCard("direction-empty", "j-ui0002-empty"),
        directionCard("direction-failed", "j-ui0002-failed"),
        directionCard("direction-dismissed", "j-ui0002-medium"),
        directionCard("direction-refused", "j-ui0002-refused"),
      ],
      "Direction analysis",
      {
        specs: [
          spec("j-ui0002-lag-phase", "Bootstrap the lag phase", "\n## Estimate\nabout 10-30 min\n"),
          spec("j-ui0002-stopped", "Permutation test"),
          spec("j-ui0002-empty", "Look for a fourth strain"),
          spec("j-ui0002-failed", "Fit a growth model"),
          spec("j-ui0002-medium", "Strain by medium model"),
          spec("j-ui0002-refused", "Compare two media"),
        ],
        specRunWork: {
          "j-ui0002-lag-phase": { outputs: [{ file: "lag.csv", text: "strain,lag_h\nA,1.5\n" }], cards: [makeGrowthCard("lag-ci", "Bootstrap lag intervals", 1, "print(5)")] },
          "j-ui0002-empty": { outputs: [], cards: [], summary: "No fourth strain is in the data." },
          "j-ui0002-failed": { outputs: [], cards: [makeGrowthCard("model-fit", "Growth model fit", 1, "print(7)")], summary: "The fit did not converge.", reportedOutcome: "failed" },
        },
        // Every board run chooses no candidate, so the card that the run of the analysis plan makes goes under More results.
        prominentCards: { prominent: [] },
        pause: async () => {
          while (existsSync(holdFile)) await new Promise((resolve) => setTimeout(resolve, 20));
        },
      },
    );
    if (board === undefined) return;
    await runCheck(
      board,
      `
import os
hold_file = ${JSON.stringify(holdFile)}
record_file = ${JSON.stringify(path.join(root, "boards", board.id, "cards", "direction-run.json"))}
def card(card_id):
    return page.locator(f'.card[data-card-id="{card_id}"]')
def actions(card_id):
    return [text.strip() for text in card(card_id).locator(".direction-actions button").all_inner_texts()]
def wait_for_actions(card_id, expected):
    page.wait_for_function("([cardId, expected]) => JSON.stringify([...document.querySelectorAll('.card[data-card-id=\\"' + cardId + '\\"] .direction-actions button')].map((button) => button.textContent.trim())) === JSON.stringify(expected)", arg=[card_id, expected], timeout=20000)
def open_jobs_from(card_id, label):
    card(card_id).get_by_role("button", name=label).click()
    page.locator(".jobs-popover").wait_for()
    page.keyboard.press("Escape")
    page.locator(".jobs-popover").wait_for(state="detached")

with sync_playwright() as p:
    browser, page = open_board(p, 1280)
    run_card = card("direction-run")
    run_card.locator(".direction-actions").wait_for()
    # The actions of the analysis plan stand below the text of What to do next.
    assert run_card.locator(".direction-parts dt").all_inner_texts()[2] == "What to do next", run_card.locator(".direction-parts dt").all_inner_texts()
    assert run_card.locator(".direction-parts dd").nth(2).locator(".direction-actions").count() == 1
    assert run_card.locator(".direction-actions").bounding_box()["y"] > run_card.locator(".direction-parts dt").nth(2).bounding_box()["y"] + run_card.locator(".direction-parts dt").nth(2).bounding_box()["height"]
    # Waiting: the two actions, the estimate as Jobs shows it beside Run analysis, and the title of the analysis plan only as tooltip.
    assert actions("direction-run") == ["Run analysis", "Edit analysis plan"], actions("direction-run")
    assert run_card.locator(".direction-run .muted").inner_text() == "est. 10-30 min"
    assert "Bootstrap the lag phase" not in run_card.locator(".direction-bar").inner_text()
    run_button = run_card.get_by_role("button", name="Run analysis")
    edit_button = run_card.get_by_role("button", name="Edit analysis plan")
    # The two actions are the app's buttons: Run analysis the main one, Edit analysis plan the quieter one.
    assert run_button.get_attribute("class") == "primary", run_button.get_attribute("class")
    assert edit_button.get_attribute("class") == "secondary", edit_button.get_attribute("class")
    assert run_button.get_attribute("title") == "Bootstrap the lag phase"
    assert edit_button.get_attribute("title") == "Bootstrap the lag phase"
    # No estimate, no text.
    assert card("direction-dismissed").locator(".direction-run .muted").count() == 0

    # Edit analysis plan opens the plan in its editing state; Cancel goes back to reading it, as from Jobs.
    edit_button.click()
    editor = page.locator(".spec-modal .spec-editor")
    page.wait_for_function("() => document.querySelector('.spec-editor')?.value.includes('about 10-30 min')")
    page.locator(".spec-modal").get_by_role("button", name="Cancel").click()
    page.locator(".spec-modal .spec-markdown").wait_for()
    page.keyboard.press("Escape")
    page.locator(".spec-modal").wait_for(state="detached")
    # Saving an edit works as from Jobs: the estimate beside Run analysis follows the new text, with the note that Jobs gives.
    edit_button.click()
    page.wait_for_function("() => document.querySelector('.spec-editor')?.value.includes('about 10-30 min')")
    editor.fill(editor.input_value().replace("about 10-30 min", "about 2-3 h"))
    page.locator(".spec-modal").get_by_role("button", name="Save").click()
    page.locator(".spec-modal .spec-markdown").wait_for()
    page.keyboard.press("Escape")
    page.locator(".spec-modal").wait_for(state="detached")
    page.wait_for_function("() => document.querySelector('.card[data-card-id=\\"direction-run\\"] .direction-run .muted')?.textContent === 'est. 2-3 h'")
    assert run_card.locator(".direction-run .muted").get_attribute("title") == "Estimated before the analysis plan was edited"

    # A held card, open while its card record changed, waits: Run analysis, Edit analysis plan and the two result links are disabled until it is reloaded.
    run_card.locator(".direction-parts dt").first.click()
    panel = page.locator('.card[data-card-id="direction-run"] .card-panel.enlarged')
    panel.wait_for()
    # The card record names the analysis plan of the next test with the app's word.
    panel.locator(".line-of-origin").click()
    assert "Analysis plan of the next test" in panel.locator(".card-record dt").all_inner_texts(), panel.locator(".card-record dt").all_inner_texts()
    with open(record_file) as file:
        record = json.load(file)
    record["conclusion"] = "Strain C grows slowest in both experiments."
    with open(record_file, "w") as file:
        json.dump(record, file)
    # Another change on the board brings the changed card to the window.
    api(f"api/boards/{enc}/cards/r-second/actions", {"action": "pin"})
    panel.locator(".card-changed").wait_for(timeout=10000)
    for name in ["Run analysis", "Edit analysis plan", "Growth of strain A", "Growth of strain B"]:
        assert panel.locator(".direction-bar").get_by_role("button", name=name, exact=True).is_disabled(), name
    panel.locator(".card-changed").get_by_role("button", name="Reload").click()
    panel.locator(".card-changed").wait_for(state="detached")
    for name in ["Run analysis", "Edit analysis plan", "Growth of strain A", "Growth of strain B"]:
        assert panel.locator(".direction-bar").get_by_role("button", name=name, exact=True).is_enabled(), name
    page.keyboard.press("Escape")
    panel.wait_for(state="detached")

    # Run analysis starts the analysis as Run in Jobs does; while it is carried out the card says so and opens Jobs.
    open(hold_file, "w").close()
    run_button.click()
    wait_for_actions("direction-run", ["Analysis running"])
    status, report = api(f"api/boards/{enc}")
    assert [job["state"] for job in report["queuedJobs"] if job["id"] == "j-ui0002-lag-phase"] == ["running"], report["queuedJobs"]
    open_jobs_from("direction-run", "Analysis running")
    # With Jobs open, Analysis running leaves it open.
    page.locator(".jobs-trigger").click()
    page.locator(".jobs-popover").wait_for()
    run_card.get_by_role("button", name="Analysis running").evaluate("button => button.click()")
    page.wait_for_timeout(300)
    assert page.locator(".jobs-popover").count() == 1, "Jobs stays open"
    page.keyboard.press("Escape")
    page.locator(".jobs-popover").wait_for(state="detached")
    # Stopped by the user, the analysis says so and opens Jobs.
    status, report = api(f"api/boards/{enc}/jobs/j-ui0002-stopped/run", {})
    assert status == 201, status
    run_id = [job["run"]["id"] for job in report["queuedJobs"] if job["id"] == "j-ui0002-stopped"][0]
    status, _ = api(f"api/boards/{enc}/runs/{run_id}/stop", {})
    assert status == 200, status
    wait_for_actions("direction-stopped", ["Analysis stopped"])
    open_jobs_from("direction-stopped", "Analysis stopped")

    # Finished: Analysis finished opens the card the run made, from More results when the board run that follows did not choose it.
    os.remove(hold_file)
    wait_for_actions("direction-run", ["Analysis finished"])
    for attempt in range(400):
        status, report = api(f"api/boards/{enc}")
        if report["run"] is None and any(c["id"].endswith("lag-ci") and "moreResults" in c for c in report["cards"]):
            break
        page.wait_for_timeout(50)
    else:
        raise AssertionError("the card of the analysis did not go under More results")
    more_results = page.locator(".card-band-toggle", has_text="More results")
    assert more_results.get_attribute("aria-expanded") == "false"
    run_card.get_by_role("button", name="Analysis finished").click()
    page.locator('.card[data-card-id$="lag-ci"] .card-panel.enlarged').wait_for()
    assert more_results.get_attribute("aria-expanded") == "true"
    page.keyboard.press("Escape")
    page.locator(".card-panel.enlarged").wait_for(state="detached")
    # A run that made no card opens Jobs; a failed run says so and opens Jobs.
    for spec_id in ["j-ui0002-empty", "j-ui0002-failed"]:
        status, _ = api(f"api/boards/{enc}/jobs/{spec_id}/run", {})
        assert status == 201, status
    wait_for_actions("direction-empty", ["Analysis finished"])
    open_jobs_from("direction-empty", "Analysis finished")
    wait_for_actions("direction-failed", ["Analysis failed"])
    # Jobs says why the analysis failed and that the card it made is not shown; the card is not on the board.
    card("direction-failed").get_by_role("button", name="Analysis failed").click()
    reason = page.locator('.jobs-popover .queued-job-row[data-job-id="j-ui0002-failed"] .queued-job-reason')
    assert reason.inner_text() == "The fit did not converge. It made 1 card before it failed, which is not shown. Run again to try once more.", reason.inner_text()
    assert page.locator('.card[data-card-id$="-model-fit"]').count() == 0
    page.keyboard.press("Escape")
    page.locator(".jobs-popover").wait_for(state="detached")

    # Dismissed in Jobs, the analysis leaves the card.
    status, _ = api(f"api/boards/{enc}/jobs/j-ui0002-medium/dismiss", {})
    assert status == 200, status
    card("direction-dismissed").locator(".direction-actions").wait_for(state="detached")

    # A refusal of Run analysis is shown as the refusals of other actions on a card are: in the top bar for a card on the
    # board, in the card when it is enlarged. This window keeps a board report in which the analysis still waits, and the
    # server refuses to start it again once it runs.
    status, report = api(f"api/boards/{enc}")
    page = browser.new_page(viewport={"width": 1280, "height": 900})
    page.on("pageerror", lambda err: page_errors.append(str(err)))
    page.route("**/events", lambda route: route.fulfill(status=200, headers={"Content-Type": "text/event-stream"}, body="retry: 600000\\ndata: " + json.dumps(report) + "\\n\\n"))
    page.goto(launch_url, wait_until="networkidle")
    page.get_by_role("button", name=board_name, exact=True).click()
    refused = card("direction-refused")
    refused.get_by_role("button", name="Run analysis").wait_for()
    open(hold_file, "w").close()
    status, _ = api(f"api/boards/{enc}/jobs/j-ui0002-refused/run", {})
    assert status == 201, status
    refused.get_by_role("button", name="Run analysis").click()
    page.locator(".run-message", has_text='The analysis plan "j-ui0002-refused" is already running.').wait_for()
    refused.locator(".direction-parts dt").first.click()
    refused_panel = refused.locator(".card-panel.enlarged")
    refused_panel.wait_for()
    refused_panel.get_by_role("button", name="Run analysis").click()
    refused_panel.locator(".enlarged-card-error", has_text='The analysis plan "j-ui0002-refused" is already running.').wait_for()
    os.remove(hold_file)
    assert page_errors == [], page_errors
    browser.close()
`,
    );
  });

  test("the links for the direction, a question card and a proposal to change a stated line open the card and the Interest profile tab", async (t) => {
    const board = await startBoard(t, [makeResultCard("overview", "Growth overview")], "Links board");
    if (board === undefined) return;
    await runCheck(
      board,
      `
report = {
    "newCards": [],
    "findings": [],
    "direction": {"cardId": "overview", "title": "Growth overview", "conclusion": "Growth depends on the medium"},
    "choices": [
        {"kind": "question-card", "cardId": "overview", "question": "Which strain first?"},
        {"kind": "stated-line-proposal", "proposalId": "p1", "statedLine": "Look at strain A"},
    ],
    "failedRuns": [],
    "messages": [],
}
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 800, "height": 900})
    page.on("pageerror", lambda err: page_errors.append(str(err)))
    page.route("**/since-last-visit", lambda route: route.fulfill(status=200, content_type="application/json", body=json.dumps(report)))
    page.goto(launch_url, wait_until="networkidle")
    page.get_by_role("button", name=board_name, exact=True).click()
    page.wait_for_selector('.card[data-card-id="overview"]')
    line = page.locator(".since-last-visit")
    toggle = line.locator(".since-last-visit-toggle")
    assert toggle.inner_text() == "Since your last visit: the direction changed, 1 question waiting, 1 proposed change waiting", toggle.inner_text()
    toggle.click()
    for name in ["Growth depends on the medium", "Which strain first?"]:
        line.get_by_role("button", name=name).click()
        page.wait_for_selector('.card[data-card-id="overview"] .card-panel.enlarged')
        page.keyboard.press("Escape")
        page.wait_for_selector(".card-panel.enlarged", state="detached")
    # The memory was left on its Findings tab, and the proposal opens it on the Interest profile tab.
    page.locator(".profile-button").click()
    memory = page.locator(".board-memory")
    memory.get_by_role("tab", name="Findings").click()
    memory.get_by_role("button", name="Close the interest profile and findings").click()
    memory.wait_for(state="hidden")
    line.get_by_role("button", name="Look at strain A").click()
    memory.wait_for(state="visible")
    assert memory.get_by_role("tab", name="Interest profile").get_attribute("aria-selected") == "true"
    assert page_errors == [], page_errors
    browser.close()
`,
    );
  });
});
