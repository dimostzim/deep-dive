// Tests for the start-up questions: one round of questions on the "Initializing board…" screen while a new board's
// sources are read, answers through the answer path of question cards, and question cards for the unanswered ones.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import fsPromises, { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { FakeAgentProgram, START_UP_ANALYSES_SPEC_ID } from "../src/agent-programs/fake-agent-program.ts";
import { FIXED_CARDS, FIXED_START_UP_QUESTIONS } from "../src/agent-programs/fake-cards.ts";
import { BoardStore, INTERACTION_LOG_FILE, REMOVED_CARDS_FILE } from "../src/server/board-store.ts";
import { pinUvDownload } from "../src/server/python-environment.ts";
import { RunController } from "../src/server/run-controller.ts";
import { startServer, type RunningServer } from "../src/server/server.ts";
import { parseStartUpQuestions, type StartUpQuestion } from "../src/server/start-up-questions.ts";
import type { BoardReport, StartUpQuestionReport } from "../src/shared/api.ts";
import { writeTinyPaper } from "./tiny-paper.ts";

const execFileAsync = promisify(execFile);
const DIST_RENDERER_FOLDER = fileURLToPath(new URL("../dist/renderer", import.meta.url));
const STAND_IN_UV_FOLDER = fileURLToPath(new URL("stand-in-uv", import.meta.url));
const DOUBLING_TIMES = FIXED_CARDS.find((card) => card.id === "doubling-times")!;

/** What the board reports of a start-up question that the user has not answered. */
function reportQuestion(question: StartUpQuestion, cardId: string): StartUpQuestionReport {
  return { cardId, question: { text: question.question, options: question.options, recommendedAnswer: question.recommendedAnswer }, about: question.about };
}

/** Holds every run of the fake agent program at its first pause until `release`; the start-up questions run has no pause. */
class Gate {
  private open = () => {};
  private readonly opened = new Promise<void>((resolve) => (this.open = resolve));
  readonly pause = () => this.opened;
  release(): void {
    this.open();
  }
}

describe("start-up questions", () => {
  let root: string;
  let server: RunningServer | undefined;
  let gate: Gate;
  let agentProgram: FakeAgentProgram;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "deep-dive-start-up-"));
    gate = new Gate();
    agentProgram = new FakeAgentProgram([DOUBLING_TIMES], gate.pause);
    agentProgram.startUpQuestions = FIXED_START_UP_QUESTIONS;
    await Promise.all([mkdir(path.join(root, "boards")), mkdir(path.join(root, "data")), mkdir(path.join(root, "dropped"))]);
    await writeTinyPaper(path.join(root, "dropped", "paper.pdf"));
    await writeFile(path.join(root, "dropped", "growth.csv"), "strain,od\nA,0.4\nB,0.9\n");
    server = await startServer({
      boardsFolder: path.join(root, "boards"),
      settingsFile: path.join(root, "data", "settings.json"),
      rendererFolder: DIST_RENDERER_FOLDER,
      agentPrograms: [agentProgram],
      cardCheckIntervalMs: 20,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder: path.join(root, "data"), uvDownload: pinUvDownload() },
    });
  });

  afterEach(async () => {
    gate.release();
    await server?.close();
    server = undefined;
    await rm(root, { recursive: true, force: true });
  });

  async function request<T>(urlPath: string, body?: unknown, expectedStatus = 200): Promise<T> {
    const response = await fetch(`${server!.url}${urlPath}`, {
      method: body === undefined ? "GET" : "POST",
      headers: server!.authHeaders,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert.equal(response.status, expectedStatus, await response.clone().text());
    return (await response.json()) as T;
  }

  function createBoard(name: string, sourceNames: string[]): Promise<BoardReport> {
    const sourcePaths = sourceNames.map((sourceName) => path.join(root, "dropped", sourceName));
    return request<BoardReport>("api/boards", { name, sourcePaths, interestLine: "" }, 201);
  }

  function answer(boardId: string, cardId: string, text: string): Promise<BoardReport> {
    return request<BoardReport>(`api/boards/${encodeURIComponent(boardId)}/cards/${encodeURIComponent(cardId)}/answer`, { answer: text });
  }

  async function waitForBoard(boardId: string, isAwaited: (board: BoardReport) => boolean): Promise<BoardReport> {
    const deadline = Date.now() + 15_000;
    let latest: BoardReport | undefined;
    while (Date.now() < deadline) {
      latest = await request<BoardReport>(`api/boards/${encodeURIComponent(boardId)}`);
      if (isAwaited(latest)) return latest;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`The board never reached the awaited state; last: ${JSON.stringify(latest)}`);
  }

  /** Waits until the start-up questions run has ended and its questions are shown. */
  function waitForQuestions(boardId: string): Promise<BoardReport> {
    return waitForBoard(boardId, (board) => board.startUpQuestions !== undefined && !board.targetedRuns.some((run) => run.kind === "start-up-questions"));
  }

  /** Waits until no run is going and the start-up questions are no longer shown. */
  function waitForStartUpEnd(boardId: string): Promise<BoardReport> {
    return waitForBoard(boardId, (board) => board.run === null && board.targetedRuns.length === 0 && board.startUpQuestions === undefined);
  }

  async function readJsonLines(boardId: string): Promise<Record<string, unknown>[]> {
    const text = await readFile(path.join(root, "boards", boardId, INTERACTION_LOG_FILE), "utf8");
    return text.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  async function readRemovedCards(boardId: string): Promise<string[]> {
    return JSON.parse(await readFile(path.join(root, "boards", boardId, REMOVED_CARDS_FILE), "utf8")) as string[];
  }

  interface StartUpAnswers {
    revision: number;
    questions: { cardId: string; question: string; recommendedAnswer: string; answer?: string }[];
  }

  /** Waits until the start-up answers file of the board's run exists and passes `isAwaited`, and returns it. */
  async function waitForStartUpAnswers(boardId: string, isAwaited: (answers: StartUpAnswers) => boolean): Promise<StartUpAnswers> {
    const folder = path.join(root, "boards", boardId, "work", "start-up-answers");
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const files = await readdir(folder).catch(() => []);
      assert.ok(files.length <= 1, `one start-up answers file at most: ${files.join(", ")}`);
      if (files.length === 1) {
        const answers = JSON.parse(await readFile(path.join(folder, files[0]!), "utf8")) as StartUpAnswers;
        if (isAwaited(answers)) return answers;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("The start-up answers file never reached the awaited state.");
  }

  /** The lines of the spec in which the fake board run records the answer it chose its analyses with, one per question; undefined without the spec. */
  async function readStartUpAnalyses(boardId: string): Promise<string[] | undefined> {
    const text = await readFile(path.join(root, "boards", boardId, "work", "jobs", `${START_UP_ANALYSES_SPEC_ID}.md`), "utf8").catch(() => undefined);
    return text?.split("\n").filter((line) => line.startsWith("- "));
  }

  /** The revisions of the start-up answers file that the board's runs recorded in their run logs. */
  async function readRecordedRevisions(boardId: string): Promise<number[]> {
    const folder = path.join(root, "boards", boardId, "run-logs");
    const revisions: number[] = [];
    for (const file of await readdir(folder)) {
      for (const line of (await readFile(path.join(folder, file), "utf8")).split("\n")) {
        if (!line.includes("startUpAnswersRevision")) continue;
        revisions.push((JSON.parse(line) as { startUpAnswersRevision: number }).startUpAnswersRevision);
      }
    }
    return revisions;
  }

  const openQuestionCardIds = (board: BoardReport) => board.cards.filter((card) => card.question !== undefined).map((card) => card.id);

  test("a board with several sources shows the questions while the sources are read; answers, picked or typed, become stated lines of the synthesis pass, and the unanswered question a question card", async () => {
    const created = await createBoard("Several sources", ["paper.pdf", "growth.csv"]);
    assert.equal(created.run, null);
    const asking = await waitForQuestions(created.id);
    assert.deepEqual(
      asking.startUpQuestions,
      FIXED_START_UP_QUESTIONS.map((question, index) => reportQuestion(question, `start-up-question-${index + 1}`)),
    );
    assert.deepEqual(
      asking.targetedRuns.map((run) => run.kind),
      ["source-ingest", "source-ingest"],
    );

    const picked = await answer(created.id, "start-up-question-1", "Exponential phase");
    assert.equal(picked.startUpQuestions?.[0]?.answer, "Exponential phase");
    const typed = await answer(created.id, "start-up-question-2", " Log scale, with the plateau inset in linear scale ");
    assert.deepEqual(
      typed.startUpQuestions?.map((question) => question.answer),
      ["Exponential phase", "Log scale, with the plateau inset in linear scale", undefined],
    );
    const answerLines = (await readJsonLines(created.id)).map(({ time, ...line }) => line);
    assert.deepEqual(answerLines, [
      { action: "answer-question", cardId: "start-up-question-1", question: FIXED_START_UP_QUESTIONS[0]!.question, answer: "Exponential phase" },
      { action: "answer-question", cardId: "start-up-question-2", question: FIXED_START_UP_QUESTIONS[1]!.question, answer: "Log scale, with the plateau inset in linear scale" },
    ]);

    gate.release();
    const done = await waitForStartUpEnd(created.id);
    assert.ok(done.cards.some((card) => card.id === "doubling-times"), "the synthesis pass ran");
    assert.ok(done.interestProfile.includes(`- [stated] Answer to "${FIXED_START_UP_QUESTIONS[0]!.question}": Exponential phase`), done.interestProfile);
    assert.ok(done.interestProfile.includes(`- [stated] Answer to "${FIXED_START_UP_QUESTIONS[1]!.question}": Log scale, with the plateau inset in linear scale`), done.interestProfile);
    assert.deepEqual(await readRemovedCards(created.id), ["start-up-question-1", "start-up-question-2"]);
    const questionCards = done.cards.filter((card) => card.question !== undefined);
    assert.deepEqual(questionCards.map((card) => [card.id, card.question?.text]), [["start-up-question-3", FIXED_START_UP_QUESTIONS[2]!.question]]);
    // The question card rests on the cards made from growth.csv, the source its question is about.
    const record = JSON.parse(await readFile(path.join(root, "boards", created.id, "cards", "start-up-question-3.json"), "utf8")) as { restsOn: string[] };
    const growthCardIds = done.cards.filter((card) => card.id.startsWith("s-") && card.id.includes("growth")).map((card) => card.id);
    assert.ok(growthCardIds.length > 0);
    assert.deepEqual(record.restsOn, growthCardIds);
    // The prompt history keeps the answers with their options, from the question cards' records.
    assert.deepEqual(
      done.promptHistory?.map((item) => [item.answeredQuestion?.cardId, item.answeredQuestion?.answer, item.answeredQuestion?.question?.options.length]),
      [
        ["start-up-question-2", "Log scale, with the plateau inset in linear scale", 2],
        ["start-up-question-1", "Exponential phase", 3],
      ],
    );
  });

  test("when the user answers nothing, nothing waits: the questions become question cards, two shown and the third once one is answered", async () => {
    gate.release();
    const created = await createBoard("Ignored questions", ["paper.pdf", "growth.csv"]);
    const done = await waitForStartUpEnd(created.id);
    assert.ok(done.cards.some((card) => card.id === "doubling-times"), "the synthesis pass ran");
    const questionCardIds = (board: BoardReport) => board.cards.filter((card) => card.question !== undefined).map((card) => card.id);
    assert.deepEqual(questionCardIds(done), ["start-up-question-1", "start-up-question-2"]);
    assert.ok(!(await readJsonLines(created.id).catch(() => [])).some((line) => line.action === "answer-question"));
    assert.ok(!done.interestProfile.includes("[stated]"), done.interestProfile);

    const afterAnswer = await answer(created.id, "start-up-question-1", "Lag phase");
    assert.deepEqual(questionCardIds(afterAnswer), ["start-up-question-2", "start-up-question-3"]);
  });

  test("answering a waiting start-up question after initialization keeps it off the board, and a start-up questions run cannot rewrite the interest profile", async () => {
    // Have the start-up questions run try to write interest-profile.md; the app must revert the unaccepted write.
    const origStartRun = agentProgram.startRun.bind(agentProgram);
    agentProgram.startRun = (request, reportProgress) => {
      const run = origStartRun(request, reportProgress);
      if (request.instruction.includes("start-up-questions.json")) {
        return {
          ...run,
          done: run.done.then(() =>
            writeFile(path.join(request.boardFolder, "interest-profile.md"), "## Goal\n- Unauthorized line from start-up questions.\n"),
          ),
        };
      }
      return run;
    };

    const created = await createBoard("Waiting and memory guard", ["paper.pdf", "growth.csv"]);
    await waitForQuestions(created.id);
    // The unauthorized write to interest-profile.md was reverted as soon as the start-up questions run ended.
    assert.equal(await readFile(path.join(root, "boards", created.id, "interest-profile.md"), "utf8"), "");

    gate.release();
    const done = await waitForStartUpEnd(created.id);
    const questionCardIds = (board: BoardReport) => board.cards.filter((card) => card.question !== undefined).map((card) => card.id);
    assert.deepEqual(questionCardIds(done), ["start-up-question-1", "start-up-question-2"]);

    // Answering the 3rd (waiting) start-up question records the answer and adds it to removed-cards.json.
    await answer(created.id, "start-up-question-3", "New comparisons");
    assert.ok((await readRemovedCards(created.id)).includes("start-up-question-3"));
    const afterFirstAnswer = await answer(created.id, "start-up-question-1", "Lag phase");
    assert.deepEqual(questionCardIds(afterFirstAnswer), ["start-up-question-2"]);
  });

  test("a board with one source starts its board run at once; an answer during it is learned by the interest profile update after it, and the unanswered question becomes a question card", async () => {
    const created = await createBoard("One source", ["growth.csv"]);
    assert.notEqual(created.run, null);
    const asking = await waitForQuestions(created.id);
    // The first fixed question is also about paper.pdf, which this board lacks, so it is left out.
    assert.deepEqual(
      asking.startUpQuestions,
      FIXED_START_UP_QUESTIONS.slice(1).map((question, index) => reportQuestion(question, `start-up-question-${index + 1}`)),
    );
    assert.notEqual(asking.run, null);
    await answer(created.id, "start-up-question-1", "Linear scale");

    gate.release();
    const done = await waitForStartUpEnd(created.id);
    assert.ok(done.interestProfile.includes(`- [stated] Answer to "${FIXED_START_UP_QUESTIONS[1]!.question}": Linear scale`), done.interestProfile);
    assert.deepEqual(await readRemovedCards(created.id), ["start-up-question-1"]);
    assert.deepEqual(
      done.cards.filter((card) => card.question !== undefined).map((card) => card.id),
      ["start-up-question-2"],
    );
    const record = JSON.parse(await readFile(path.join(root, "boards", created.id, "cards", "start-up-question-2.json"), "utf8")) as { restsOn: string[] };
    assert.deepEqual(record.restsOn, ["doubling-times"]);
  });

  test("on a board with one source, the first board run chooses its analyses with the answers given before it examined the source and with the recommended answer, as inferred, of a question still open, whose question card stays open", async () => {
    const [scaleQuestion, comparisonQuestion] = FIXED_START_UP_QUESTIONS.slice(1);
    agentProgram.startUpAnswersPause = gate.pause;
    const created = await createBoard("One source answered", ["growth.csv"]);
    await waitForQuestions(created.id);
    await answer(created.id, "start-up-question-1", "Linear scale");
    const atCutoff = await waitForStartUpAnswers(created.id, (answers) => answers.questions[0]?.answer === "Linear scale");
    assert.deepEqual(
      atCutoff.questions.map(({ cardId, answer }) => [cardId, answer]),
      [["start-up-question-1", "Linear scale"], ["start-up-question-2", undefined]],
    );

    gate.release();
    const done = await waitForStartUpEnd(created.id);
    assert.deepEqual(await readStartUpAnalyses(created.id), [
      `- ${scaleQuestion!.question}: Linear scale (stated)`,
      `- ${comparisonQuestion!.question}: ${comparisonQuestion!.recommendedAnswer} (inferred)`,
    ]);
    assert.deepEqual(await readRecordedRevisions(created.id), [atCutoff.revision]);
    assert.deepEqual(openQuestionCardIds(done), ["start-up-question-2"]);
  });

  test("on a board with one source, an answer given after the first board run chose its analyses is published to it but learned by the interest profile update after it", async () => {
    const [scaleQuestion, comparisonQuestion] = FIXED_START_UP_QUESTIONS.slice(1);
    // The board run examines the source until `examination` is released, and then holds at its first card until `gate` is.
    const examination = new Gate();
    agentProgram.startUpAnswersPause = examination.pause;
    try {
      const created = await createBoard("One source late answer", ["growth.csv"]);
      await waitForQuestions(created.id);
      const atCutoff = await waitForStartUpAnswers(created.id, (answers) => answers.questions.length === 2);
      examination.release();
      await waitForBoard(created.id, () => existsSync(path.join(root, "boards", created.id, "work", "jobs", `${START_UP_ANALYSES_SPEC_ID}.md`)));
      await answer(created.id, "start-up-question-2", "New comparisons");
      const afterCutoff = await waitForStartUpAnswers(created.id, (answers) => answers.questions[1]?.answer === "New comparisons");
      assert.ok(afterCutoff.revision > atCutoff.revision);

      gate.release();
      const done = await waitForStartUpEnd(created.id);
      assert.deepEqual(await readStartUpAnalyses(created.id), [
        `- ${scaleQuestion!.question}: ${scaleQuestion!.recommendedAnswer} (inferred)`,
        `- ${comparisonQuestion!.question}: ${comparisonQuestion!.recommendedAnswer} (inferred)`,
      ]);
      assert.deepEqual(await readRecordedRevisions(created.id), [atCutoff.revision]);
      assert.ok(done.interestProfile.includes(`- [stated] Answer to "${comparisonQuestion!.question}": New comparisons`), done.interestProfile);
      assert.deepEqual(openQuestionCardIds(done), ["start-up-question-1"]);
    } finally {
      examination.release();
    }
  });

  test("on a board with one source and no start-up questions, the first board run reads that none are asked and goes on", async () => {
    agentProgram.startUpQuestions = [];
    const created = await createBoard("One source no questions", ["growth.csv"]);
    gate.release();
    const done = await waitForStartUpEnd(created.id);
    assert.ok(done.cards.some((card) => card.id === "doubling-times"), "the board run made its cards");
    assert.equal(await readStartUpAnalyses(created.id), undefined);
    assert.equal((await readRecordedRevisions(created.id)).length, 1);
    assert.deepEqual(openQuestionCardIds(done), []);
  });

  test("when the run asks nothing, no questions are shown and no question cards made", async () => {
    agentProgram.startUpQuestions = [];
    const created = await createBoard("No questions", ["paper.pdf", "growth.csv"]);
    const asked = await waitForBoard(created.id, (board) => !board.targetedRuns.some((run) => run.kind === "start-up-questions"));
    assert.equal(asked.startUpQuestions, undefined);
    gate.release();
    const done = await waitForStartUpEnd(created.id);
    assert.ok(!done.cards.some((card) => card.question !== undefined));
  });

  test("no start-up questions run starts on a board without sources", async () => {
    const emptyBoardFolder = path.join(root, "boards", "empty-board");
    await mkdir(path.join(emptyBoardFolder, "sources"), { recursive: true });
    await mkdir(path.join(emptyBoardFolder, "cards"), { recursive: true });
    await writeFile(path.join(emptyBoardFolder, "board.json"), JSON.stringify({ name: "Empty", createdAt: new Date().toISOString() }) + "\n");
    const probeAgent = new FakeAgentProgram([]);
    const store = new BoardStore(path.join(root, "boards"), { agentProgram: probeAgent.name, ...probeAgent.defaultChoice }, path.join(root, "data"));
    let startedRuns = 0;
    const origStartRun = probeAgent.startRun.bind(probeAgent);
    probeAgent.startRun = (request, reportProgress) => {
      startedRuns++;
      return origStartRun(request, reportProgress);
    };
    const controller = new RunController(store, [probeAgent], 20, {
      uvFolders: [STAND_IN_UV_FOLDER],
      dataFolder: path.join(root, "data"),
      uvDownload: pinUvDownload(),
    });
    try {
      await controller.startStartUpQuestions("empty-board", emptyBoardFolder);
      assert.equal(startedRuns, 0);
      assert.deepEqual(controller.readStartUpQuestions("empty-board"), []);
      assert.deepEqual(controller.readTargetedRunReports("empty-board"), []);
    } finally {
      await controller.stopRuns();
    }
  });

  test("the initializing screen shows the questions with the recommended answers preselected; a typed answer and accepting the recommended answers answer them all, in dark and light mode at 1440px and 800px", async (t) => {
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
    const created = await createBoard("Start-up UI", ["paper.pdf", "growth.csv"]);
    await waitForQuestions(created.id);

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
    page.get_by_role("button", name="Start-up UI", exact=True).click()
    panel = page.locator(".start-up-questions")
    panel.wait_for()
    questions = panel.locator(".start-up-question")

    def set_theme(theme):
        if page.evaluate("() => document.documentElement.dataset.theme") != theme:
            page.locator(".theme-toggle").click()
            page.wait_for_function(f"() => document.documentElement.dataset.theme === '{theme}'")

    for theme in ["dark", "light"]:
        set_theme(theme)
        for width in [1440, 800]:
            page.set_viewport_size({"width": width, "height": 900})
            page.wait_for_timeout(50)
            assert panel.locator("h2").inner_text().strip() == "Initializing board…"
            assert questions.count() == 3
            pressed = [questions.nth(i).locator('.question-option[aria-pressed="true"] .question-option-answer').inner_text().strip() for i in range(3)]
            assert pressed == ["Lag phase recommended", "Log scale recommended", "Recreate the figures recommended"], pressed
            assert page.evaluate("() => document.documentElement.scrollWidth <= window.innerWidth"), width

    set_theme("dark")
    page.set_viewport_size({"width": 1440, "height": 900})
    questions.nth(1).locator(".question-typed input").fill("Log scale, with a linear inset")
    questions.nth(1).locator(".question-typed input").press("Enter")
    questions.nth(1).locator(".start-up-question-answered").wait_for()
    accept = panel.locator(".start-up-questions-accept")
    assert accept.inner_text().strip() == "Accept the 2 recommended answers"
    batch_requests = []
    controls_disabled_during_batch = []

    def observe_batch(route):
        batch_requests.append(route.request.url)
        # While the batch request is in flight, individual answer buttons and inputs must be disabled.
        disabled_states = [
            questions.nth(0).locator(".question-option").first.is_disabled(),
            questions.nth(2).locator(".question-typed input").is_disabled(),
            accept.is_disabled(),
        ]
        controls_disabled_during_batch.extend(disabled_states)
        route.continue_()

    page.route("**/start-up-questions/accept-recommended", observe_batch)
    accept.click()
    accept.wait_for(state="detached")
    assert len(batch_requests) == 1, batch_requests
    assert controls_disabled_during_batch == [True, True, True], controls_disabled_during_batch
    answered = [questions.nth(i).locator(".start-up-question-answered strong").inner_text() for i in range(3)]
    assert answered == ["Lag phase", "Log scale, with a linear inset", "Recreate the figures"], answered
    assert errors == [], errors
    browser.close()
`;
    await execFileAsync("python3", ["-c", pythonUiCheck, server!.launchUrl], { timeout: 25_000 });
    const answers = (await readJsonLines(created.id)).map((line) => [line.cardId, line.answer]);
    assert.deepEqual(answers, [
      ["start-up-question-2", "Log scale, with a linear inset"],
      ["start-up-question-1", "Lag phase"],
      ["start-up-question-3", "Recreate the figures"],
    ]);
  });

  test("retrying an accept of the recommended answers that failed after its first answer takes every answered question card off the board", async () => {
    gate.release();
    const created = await createBoard("Interrupted accept", ["paper.pdf", "growth.csv"]);
    const questionCardIds = (board: BoardReport) => board.cards.filter((card) => card.question !== undefined).map((card) => card.id);
    assert.deepEqual(questionCardIds(await waitForStartUpEnd(created.id)), ["start-up-question-1", "start-up-question-2"]);

    // The second answer of the batch fails: the app's log of interactions cannot be opened once it holds the first answer.
    const realOpen = fsPromises.open;
    let isFailureArmed = true;
    mock.method(fsPromises, "open", async (...args: Parameters<typeof fsPromises.open>) => {
      const file = String(args[0]);
      if (isFailureArmed && file.endsWith(`${path.sep}${INTERACTION_LOG_FILE}`) && !file.startsWith(path.join(root, "boards")) && readFileSync(file, "utf8").includes('"answer-question"')) {
        isFailureArmed = false;
        throw Object.assign(new Error("input/output error"), { code: "EIO" });
      }
      return realOpen(...args);
    });
    syncBuiltinESMExports();
    try {
      await request(`api/boards/${encodeURIComponent(created.id)}/start-up-questions/accept-recommended`, {}, 500);
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(isFailureArmed, false);
    assert.deepEqual((await readJsonLines(created.id)).map((line) => line.cardId), ["start-up-question-1"]);

    const retried = await request<BoardReport>(`api/boards/${encodeURIComponent(created.id)}/start-up-questions/accept-recommended`, {});
    assert.deepEqual((await readJsonLines(created.id)).map((line) => [line.cardId, line.answer]), [
      ["start-up-question-1", "Lag phase"],
      ["start-up-question-2", "Log scale"],
      ["start-up-question-3", "Recreate the figures"],
    ]);
    assert.deepEqual(questionCardIds(retried), []);
    assert.deepEqual((await readRemovedCards(created.id)).sort(), ["start-up-question-1", "start-up-question-2", "start-up-question-3"]);
  });

  test("accepting recommended answers runs atomically under the answer queue and never overwrites an explicit answer", async () => {
    const created = await createBoard("Concurrent accept", ["paper.pdf", "growth.csv"]);
    await waitForQuestions(created.id);

    // 1. Explicit answer submitted before accept-recommended must be skipped by the batch.
    await answer(created.id, "start-up-question-2", "Linear scale");
    const afterBatch = await request<BoardReport>(
      `api/boards/${encodeURIComponent(created.id)}/start-up-questions/accept-recommended`,
      {},
    );
    assert.deepEqual(
      afterBatch.startUpQuestions?.map((q) => q.answer),
      ["Lag phase", "Linear scale", "Recreate the figures"],
    );
    const logAfterFirst = (await readJsonLines(created.id)).map((line) => [line.cardId, line.answer]);
    assert.deepEqual(logAfterFirst, [
      ["start-up-question-2", "Linear scale"],
      ["start-up-question-1", "Lag phase"],
      ["start-up-question-3", "Recreate the figures"],
    ]);

    // 2. Racing an explicit answer concurrently with accept-recommended on a fresh board must always keep the explicit answer.
    const second = await createBoard("Concurrent race", ["paper.pdf", "growth.csv"]);
    await waitForQuestions(second.id);
    await Promise.all([
      request<BoardReport>(`api/boards/${encodeURIComponent(second.id)}/start-up-questions/accept-recommended`, {}),
      answer(second.id, "start-up-question-3", "New comparisons"),
    ]);
    const finalBoard = await request<BoardReport>(`api/boards/${encodeURIComponent(second.id)}`);
    assert.deepEqual(
      finalBoard.startUpQuestions?.map((q) => q.answer),
      ["Lag phase", "Log scale", "New comparisons"],
    );
    // Calling accept-recommended again when all questions are answered appends nothing.
    const linesBeforeRepeat = (await readJsonLines(second.id)).length;
    await request<BoardReport>(`api/boards/${encodeURIComponent(second.id)}/start-up-questions/accept-recommended`, {});
    assert.equal((await readJsonLines(second.id)).length, linesBeforeRepeat);
  });
});

describe("reading the start-up questions file", () => {
  const valid = FIXED_START_UP_QUESTIONS[1]!;
  const cases: [string, unknown, number][] = [
    ["a valid question", [valid], 1],
    ["a question about a source the board lacks", [{ ...valid, sources: ["other.csv"] }], 0],
    ["a question that recommends no option", [{ ...valid, recommendedAnswer: "Neither" }], 0],
    ["a question with one option", [{ ...valid, options: [valid.options[0]] }], 0],
    ["a question without what it is about", [{ ...valid, about: " " }], 0],
    ["more questions than the most a run asks", [valid, valid, valid, valid, valid], 4],
    ["a file that is not a list", { questions: [valid] }, 0],
  ];
  for (const [name, content, count] of cases) {
    test(`keeps ${count} of ${name}`, () => {
      assert.equal(parseStartUpQuestions(JSON.stringify(content), ["growth.csv", "paper.pdf"]).length, count);
    });
  }
});
