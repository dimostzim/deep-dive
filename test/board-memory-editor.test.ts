// Headless Chromium test of the editor of the interest profile and the findings note.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { FakeAgentProgram, type FakeCard } from "../src/agent-programs/fake-agent-program.ts";
import { FIXED_CARDS } from "../src/agent-programs/fake-cards.ts";
import { pinUvDownload } from "../src/server/python-environment.ts";
import { startServer } from "../src/server/server.ts";
import type { BoardReport } from "../src/shared/api.ts";
import { makeGrowthCard } from "./growth-card.ts";
import { writeTinyPaper } from "./tiny-paper.ts";

const execFileAsync = promisify(execFile);
const DIST_RENDERER_FOLDER = fileURLToPath(new URL("../dist/renderer", import.meta.url));
const STAND_IN_UV_FOLDER = fileURLToPath(new URL("stand-in-uv", import.meta.url));

/** A server with the fake agent program and one board on it whose first run has ended; undefined when the test is skipped. */
async function startBoard(t: TestContext, name: string, cards: FakeCard[] = []) {
  const hasDistRenderer = await stat(path.join(DIST_RENDERER_FOLDER, "index.html"))
    .then((info) => info.isFile())
    .catch(() => false);
  if (!hasDistRenderer) {
    t.skip("dist/renderer is not built yet; run npm run build first");
    return undefined;
  }
  const hasPlaywright = await execFileAsync("python3", ["-c", "import playwright.sync_api"], { timeout: 10_000 })
    .then(() => true)
    .catch(() => false);
  if (!hasPlaywright) {
    t.skip("Python Playwright is not installed on this host");
    return undefined;
  }
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-board-memory-editor-"));
  const boardsFolder = path.join(root, "boards");
  const dataFolder = path.join(root, "data");
  await Promise.all([mkdir(boardsFolder, { recursive: true }), mkdir(dataFolder, { recursive: true })]);
  const sourceCsv = path.join(root, "growth.csv");
  await writeFile(sourceCsv, "strain,od\nA,0.5\n");
  const fakeAgent = new FakeAgentProgram(cards);
  const server = await startServer({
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
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  const request = async (urlPath: string, init: RequestInit = {}) =>
    (await (await fetch(`${server.url}api/boards${urlPath}`, { headers: server.authHeaders, ...init })).json()) as BoardReport;
  const created = await request("", { method: "POST", body: JSON.stringify({ name, sourcePaths: [sourceCsv], interestLine: "" }) });
  const boardPath = `/${encodeURIComponent(created.id)}`;
  /** Waits until no run is going on the board and `isDone` holds for it. */
  const waitForBoard = async (isDone: (board: BoardReport) => boolean = () => true) => {
    for (let board = await request(boardPath); ; board = await request(boardPath)) {
      if (board.run === null && board.targetedRuns.length === 0 && isDone(board)) return board;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  await waitForBoard();
  return { server, fakeAgent, boardsFolder, board: created, boardPath, request, waitForBoard };
}

test("typing while an edit of the interest profile is being saved cannot take off the stated mark the server added", async (t) => {
  const started = await startBoard(t, "Memory Editor Board");
  if (started === undefined) return;
  const { server, boardsFolder, board: created } = started;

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

test("the proposals of runs wait as a count on the board memory button and are accepted or kept in the drawer, where earlier decisions can be put back, and a card's feedback can apply across the board", async (t) => {
  const started = await startBoard(t, "Proposals Board", [makeGrowthCard("growth", "Growth of strain A")]);
  if (started === undefined) return;
  const { server, boardsFolder, board, boardPath, request, waitForBoard } = started;
  await request(`${boardPath}/interest-profile`, { method: "PUT", body: JSON.stringify({ text: "## Open questions\n- growth on glucose\n- growth at 30 C\n" }) });
  for (const text of ['growth on galactose instead of "growth on glucose"', 'growth at 37 C instead of "growth at 30 C"']) {
    await request(`${boardPath}/prompts`, { method: "POST", body: JSON.stringify({ text }) });
  }
  await waitForBoard((current) => current.statedLineProposals?.length === 2);

  const pythonUiCheck = `
import sys
from playwright.sync_api import sync_playwright

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    errors = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.goto(sys.argv[1], wait_until="networkidle")
    page.get_by_role("button", name="Proposals Board", exact=True).click()
    button = page.locator("button.profile-button")
    assert button.get_attribute("aria-label") == "Interest profile and findings: 2 proposed changes wait", button.get_attribute("aria-label")
    assert page.locator(".profile-button-count").inner_text() == "2"
    button.click()
    proposals = page.locator(".stated-line-proposal")
    assert proposals.count() == 2
    assert page.locator(".board-memory-proposed").count() == 2
    proposals.filter(has_text="growth at 30 C").get_by_role("button", name="Keep").click()
    page.wait_for_function("() => document.querySelectorAll('.stated-line-proposal').length === 1")
    proposals.filter(has_text="growth on glucose").get_by_role("button", name="Accept").click()
    page.wait_for_function("() => document.querySelectorAll('.stated-line-proposal').length === 0")
    assert page.locator(".profile-button-count").count() == 0
    textarea = page.locator('textarea[aria-label="Interest profile text"]')
    assert textarea.input_value() == "## Open questions\\n- [stated] growth on galactose\\n- [stated] growth at 30 C\\n", textarea.input_value()
    decision = page.locator(".earlier-decisions li", has_text="growth on glucose")
    decision.wait_for()
    decision.get_by_role("button", name="Put back").click()
    page.wait_for_function("() => document.querySelector('textarea[aria-label=\\"Interest profile text\\"]').value.includes('- [stated] growth on glucose')")
    page.locator(".earlier-decisions li", has_text="growth on glucose").wait_for(state="detached")
    page.get_by_role("button", name="Close the interest profile and findings").click()

    # The card's actions show while the pointer is over the card.
    page.locator('.card[data-card-id="growth"]').hover()
    page.locator('.card[data-card-id="growth"] button[aria-label="Thumbs down"]').click()
    popover = page.locator(".thumbs-down-popover")
    option = popover.get_by_label("Apply across the board")
    assert option.is_disabled()
    popover.get_by_role("radio", name="Set aside").click()
    popover.locator("textarea").fill("reviews matter less")
    option.check()
    popover.get_by_role("button", name="Set aside", exact=True).click()
    popover.wait_for(state="detached")
    assert errors == [], errors
    browser.close()
`;
  await execFileAsync("python3", ["-c", pythonUiCheck, server.launchUrl], { timeout: 25_000 });
  const log = (await readFile(path.join(boardsFolder, board.id, "interaction-log.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  const { time, ...sendToEnd } = log.at(-1)!;
  assert.deepEqual(sendToEnd, { action: "send-to-end", cardId: "growth", reason: "reviews matter less", acrossBoard: true });
});

test("the findings tab says when findings left the note because the cards they named were made from a removed or replaced source, and where they are kept", async (t) => {
  const started = await startBoard(t, "Source Change Board", [makeGrowthCard("growth", "Growth of strain A")]);
  if (started === undefined) return;
  const { server } = started;

  const pythonUiCheck = `
import json, sys
from playwright.sync_api import sync_playwright

def count_dropped(route):
    # The last version of the findings note dropped two findings that named cards whose source changed.
    report = route.fetch().json()
    report["versions"][-1]["droppedWithSourceChangedCards"] = 2
    route.fulfill(json=report)

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    errors = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.route("**/findings/versions", count_dropped)
    page.goto(sys.argv[1], wait_until="networkidle")
    page.get_by_role("button", name="Source Change Board", exact=True).click()
    page.locator("button.profile-button").click()
    notice = page.get_by_text("findings that named cards made from a source that was removed or replaced")
    assert notice.count() == 0
    page.get_by_role("tab", name="Findings").click()
    notice.wait_for()
    text = notice.inner_text()
    assert text.startswith("2 findings that named cards made from a source that was removed or replaced by another version left the note"), text
    assert "findings-archive.md in the board folder" in text, text
    assert errors == [], errors
    browser.close()
`;
  await execFileAsync("python3", ["-c", pythonUiCheck, server.launchUrl], { timeout: 25_000 });
});

test("the findings tab lists the findings the user wrote that rest only on cards made from a removed or replaced source", async (t) => {
  const started = await startBoard(t, "Stated Findings Board", [makeGrowthCard("growth", "Growth of strain A")]);
  if (started === undefined) return;
  const { server, boardPath, request } = started;
  // The board as the server reports it once the source of the card "growth" is replaced by another version.
  const report = { ...(await request(boardPath)), statedFindingsWithSourceChangedCards: ["Strain A grows fastest. (cards: growth)"] };

  const pythonUiCheck = `
import json, sys
from playwright.sync_api import sync_playwright

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    errors = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.route("**/events", lambda route: route.fulfill(status=200, headers={"Content-Type": "text/event-stream"}, body="retry: 600000\\ndata: " + sys.argv[2] + "\\n\\n"))
    page.goto(sys.argv[1], wait_until="networkidle")
    page.get_by_role("button", name="Stated Findings Board", exact=True).click()
    page.locator("button.profile-button").click()
    notice = page.get_by_text("A finding you wrote rests only on cards made from a source that was removed or replaced")
    assert notice.count() == 0
    page.get_by_role("tab", name="Findings").click()
    notice.wait_for()
    assert notice.inner_text().endswith('edit or remove it if it no longer holds: "Strain A grows fastest. (cards: growth)".'), notice.inner_text()
    assert errors == [], errors
    browser.close()
`;
  await execFileAsync("python3", ["-c", pythonUiCheck, server.launchUrl, JSON.stringify(report)], { timeout: 25_000 });
});

test("the interest profile tab lists the open questions that the last run closed, each with the finding that answers it or why it left", async (t) => {
  const started = await startBoard(t, "Closed Questions Board", [makeGrowthCard("growth", "Growth of strain A")]);
  if (started === undefined) return;
  const { server } = started;

  const pythonUiCheck = `
import sys
from playwright.sync_api import sync_playwright

def close_questions(route):
    # The last version of the interest profile closed one open question with a finding and one the user put out of scope.
    report = route.fetch().json()
    report["versions"][-1]["closedOpenQuestions"] = [
        {"question": "Does strain C grow slowest?", "finding": "Strain C grows slowest. (cards: growth)"},
        {"question": "Is the medium the cause?", "outOfScope": "The user set the medium aside."},
    ]
    route.fulfill(json=report)

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    errors = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.route("**/interest-profile/versions", close_questions)
    page.goto(sys.argv[1], wait_until="networkidle")
    page.get_by_role("button", name="Closed Questions Board", exact=True).click()
    page.locator("button.profile-button").click()
    closed = page.get_by_role("region", name="Open questions closed by the last run")
    closed.wait_for()
    items = closed.locator("li")
    assert items.count() == 2
    assert items.nth(0).inner_text().split("\\n") == ["Does strain C grow slowest?", "Answered by the finding: Strain C grows slowest. (cards: growth)"], items.nth(0).inner_text()
    assert items.nth(1).inner_text().split("\\n") == ["Is the medium the cause?", "Put out of scope: The user set the medium aside."], items.nth(1).inner_text()
    page.get_by_role("tab", name="Findings").click()
    closed.wait_for(state="detached")
    assert errors == [], errors
    browser.close()
`;
  await execFileAsync("python3", ["-c", pythonUiCheck, server.launchUrl], { timeout: 25_000 });
});

test("the drawer shows the first three proposals that wait and says how many more wait behind them", async (t) => {
  const started = await startBoard(t, "Many Proposals Board", [makeGrowthCard("growth", "Growth of strain A")]);
  if (started === undefined) return;
  const { server, boardPath, request, waitForBoard } = started;
  const lines = ["growth on glucose", "growth at 30 C", "growth in rich medium", "growth in the dark"];
  await request(`${boardPath}/interest-profile`, { method: "PUT", body: JSON.stringify({ text: `## Open questions\n${lines.map((line) => `- ${line}\n`).join("")}` }) });
  for (const line of lines) {
    await request(`${boardPath}/prompts`, { method: "POST", body: JSON.stringify({ text: `${line} and more instead of "${line}"` }) });
  }
  await waitForBoard((current) => current.statedLineProposals?.length === 4);

  const pythonUiCheck = `
import sys
from playwright.sync_api import sync_playwright

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    errors = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.goto(sys.argv[1], wait_until="networkidle")
    page.get_by_role("button", name="Many Proposals Board", exact=True).click()
    assert page.locator(".profile-button-count").inner_text() == "4"
    page.locator("button.profile-button").click()
    proposals = page.locator(".stated-line-proposal")
    proposals.first.wait_for()
    assert proposals.count() == 3
    more = page.get_by_text("1 more proposal waits; each shows when you accept or keep one of these.")
    more.wait_for()
    proposals.first.get_by_role("button", name="Keep").click()
    more.wait_for(state="detached")
    assert proposals.count() == 3
    assert errors == [], errors
    browser.close()
`;
  await execFileAsync("python3", ["-c", pythonUiCheck, server.launchUrl], { timeout: 25_000 });
});

test("a card and a finding that rest on a remade card carry a line that names it, opens it, and offers Remake with a note to check the card against it", async (t) => {
  const started = await startBoard(t, "Remade Card Board", FIXED_CARDS);
  if (started === undefined) return;
  const { server, fakeAgent, boardsFolder, board, boardPath, request, waitForBoard } = started;
  const paper = path.join(boardsFolder, "..", "paper.pdf");
  await writeTinyPaper(paper);
  await request(`${boardPath}/sources`, { method: "POST", body: JSON.stringify({ sourcePaths: [paper] }) });
  await waitForBoard((current) => current.cards.some((card) => card.id === "doubling-matches-figure"));
  const fixed = FIXED_CARDS.find((card) => card.id === "doubling-times")!;
  fakeAgent.remakeCards = { "doubling-times": [{ ...fixed, html: fixed.html.replaceAll("42 min", "35 min") }] };
  await request(`${boardPath}/cards/doubling-times/remake`, { method: "POST", body: JSON.stringify({ feedback: "Use the exponential phase." }) });
  const remade = await waitForBoard((current) => current.findingsOnRemadeCards !== undefined);
  const title = remade.cards.find((card) => card.id === "doubling-times")!.title!;

  const pythonUiCheck = `
import json, sys
from playwright.sync_api import sync_playwright

title = sys.argv[2]
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    errors = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.goto(sys.argv[1], wait_until="networkidle")
    page.get_by_role("button", name="Remade Card Board", exact=True).click()
    mark = page.locator('.card[data-card-id="doubling-matches-figure"] .remade-mark')
    mark.wait_for()
    assert mark.text_content().startswith("Rests on " + title + ", which was remade on "), mark.text_content()
    assert page.locator('.card[data-card-id="growth-direction"] .remade-mark').count() == 1
    assert page.locator('.card[data-card-id="doubling-times"] .remade-mark').count() == 0
    # The link opens the remade card.
    mark.locator(".remade-mark-link").click()
    page.wait_for_selector('.card[data-card-id="doubling-times"] .card-panel.enlarged')
    page.keyboard.press("Escape")
    page.wait_for_selector(".card-panel.enlarged", state="detached")
    # Remake opens the Remake form with a note that asks to check the card against the remade card.
    mark.locator(".remade-mark-remake").click()
    popover = page.locator(".thumbs-down-popover")
    assert popover.get_by_role("radio", name="Remake").is_checked()
    note = popover.locator('textarea[aria-label="Feedback for remaking this card"]').input_value()
    assert note == "Check this card against the remade " + json.dumps(title) + ", and make it follow it.", note
    page.keyboard.press("Escape")
    popover.wait_for(state="detached")
    # The findings tab carries the same line under each finding that names the remade card.
    page.locator('button.profile-button[aria-label^="Interest profile and findings"]').click()
    page.get_by_role("tab", name="Findings").click()
    finding = page.locator(".findings-on-remade-cards li").first
    finding.wait_for()
    assert "Rests on " + title + ", which was remade on " in finding.inner_text(), finding.inner_text()
    assert "The next board run checks it." in finding.inner_text(), finding.inner_text()
    finding.get_by_role("button", name=title).click()
    page.wait_for_selector('.card[data-card-id="doubling-times"] .card-panel.enlarged')
    assert errors == [], errors
    browser.close()
`;
  await execFileAsync("python3", ["-c", pythonUiCheck, server.launchUrl, title], { timeout: 25_000 });
  // The user's findings note is not changed by the marks.
  assert.equal(await readFile(path.join(boardsFolder, board.id, "findings.md"), "utf8"), remade.findings);
});
