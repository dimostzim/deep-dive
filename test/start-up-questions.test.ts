// Tests for the start-up questions: one round of questions on the "Initializing board…" screen while a new board's
// sources are read, a first analysis run that waits for them and is given their answers, answers through the answer
// path of question cards, and question cards for the unanswered ones.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import fsPromises, { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { FakeAgentProgram, type FakeCard } from "../src/agent-programs/fake-agent-program.ts";
import { FIXED_CARDS, FIXED_START_UP_QUESTIONS } from "../src/agent-programs/fake-cards.ts";
import { BoardStore, INTERACTION_LOG_FILE, REMOVED_CARDS_FILE } from "../src/server/board-store.ts";
import { BoardPythonManager, pinUvDownload, UserNamespaceRefused } from "../src/server/python-environment.ts";
import { RunController } from "../src/server/run-controller.ts";
import { startServer, type RunningServer } from "../src/server/server.ts";
import { createStartUpQuestionsInstruction } from "../src/server/run-instruction.ts";
import { makeStartUpQuestionCards, parseStartUpQuestions, type StartUpQuestion } from "../src/server/start-up-questions.ts";
import type { BoardReport, SinceLastVisitReport, StartUpQuestionReport } from "../src/shared/api.ts";
import type { CardRecord } from "../src/shared/card-record.ts";
import { writeTinyPaper } from "./tiny-paper.ts";

const execFileAsync = promisify(execFile);
const DIST_RENDERER_FOLDER = fileURLToPath(new URL("../dist/renderer", import.meta.url));
const STAND_IN_UV_FOLDER = fileURLToPath(new URL("stand-in-uv", import.meta.url));
const DOUBLING_TIMES = FIXED_CARDS.find((card) => card.id === "doubling-times")!;
/** Long enough that the wait for answers never ends by itself during a test that does not wait for it to end. */
const LONG_WAIT_MS = 120_000;
/** Short enough that a test can wait for the wait for answers to end by itself. */
const SHORT_WAIT_MS = 300;
/** What the app says when the system refuses its sandbox a user namespace, as Ubuntu 24.04 does before the step of README.md. */
const UBUNTU_REFUSAL = `Deep Dive's sandbox (bubblewrap) could not start, because this system does not let it make a user namespace (bwrap: setting up uid map: Permission denied). On Ubuntu 24.04, follow the section "Ubuntu 24.04" of README.md, which lets bwrap make user namespaces.`;
/** What the first analysis run's instruction says once the source ingest of growth.csv has ended. */
const INGESTED_GROWTH = /were already ingested by parallel per-source workers[^\n]*: "growth\.csv"\./;
/** What the instruction of the first analysis run asks for, whatever the start-up questions. */
const FIRST_ANALYSIS_TASK = "This run is the first analysis run of this new board, after the source ingests";
/** The start-up questions about growth.csv alone, which a board with only growth.csv keeps. */
const [, SCALE_QUESTION, COMPARISON_QUESTION] = FIXED_START_UP_QUESTIONS as [StartUpQuestion, StartUpQuestion, StartUpQuestion];

/** What the board reports of a start-up question that the user has not answered. */
function reportQuestion(question: StartUpQuestion, cardId: string): StartUpQuestionReport {
  return { cardId, question: { text: question.question, options: question.options, recommendedAnswer: question.recommendedAnswer, why: question.why } };
}

/** Holds the runs that wait for it until `release`. */
class Gate {
  private open = () => {};
  private readonly opened = new Promise<void>((resolve) => (this.open = resolve));
  readonly pause = () => this.opened;
  release(): void {
    this.open();
  }
}

/** The line of the first analysis run's instruction about one start-up question, as `describeStartUpQuestions` writes it. */
function describeQuestion(question: StartUpQuestion, cardId: string, answer: string | undefined): string {
  const answerText = answer === undefined ? `No answer; recommended: ${JSON.stringify(question.recommendedAnswer)}.` : `The user's answer: ${JSON.stringify(answer)}.`;
  return `- ${cardId}: ${JSON.stringify(question.question)} Why: ${JSON.stringify(question.why)} Options: ${JSON.stringify(question.options)}. ${answerText}`;
}

describe("start-up questions", () => {
  let root: string;
  let server: RunningServer | undefined;
  /** The gate at which every run of the fake agent program pauses; a test may put another in its place. */
  let gate: Gate;
  const gates: Gate[] = [];
  let agentProgram: FakeAgentProgram;
  /** The instructions of the board runs, in the order they started. */
  let boardRunInstructions: string[];

  function makeGate(): Gate {
    const made = new Gate();
    gates.push(made);
    return made;
  }

  function startTestServer(firstAnalysisWaitMs: number): Promise<RunningServer> {
    return startServer({
      boardsFolder: path.join(root, "boards"),
      settingsFile: path.join(root, "data", "settings.json"),
      rendererFolder: DIST_RENDERER_FOLDER,
      agentPrograms: [agentProgram],
      cardCheckIntervalMs: 20,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder: path.join(root, "data"), uvDownload: pinUvDownload() },
      firstAnalysisWaitMs,
    });
  }

  /** Replaces the server with one whose wait for answers is `firstAnalysisWaitMs`. */
  async function restartServer(firstAnalysisWaitMs: number): Promise<void> {
    await server?.close();
    server = await startTestServer(firstAnalysisWaitMs);
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "deep-dive-start-up-"));
    gate = makeGate();
    agentProgram = new FakeAgentProgram([DOUBLING_TIMES], () => gate.pause());
    agentProgram.startUpQuestions = FIXED_START_UP_QUESTIONS;
    boardRunInstructions = [];
    const startRun = agentProgram.startRun.bind(agentProgram);
    agentProgram.startRun = (request, reportProgress) => {
      if (request.instruction.startsWith("You are filling a board of cards")) boardRunInstructions.push(request.instruction);
      return startRun(request, reportProgress);
    };
    await Promise.all([mkdir(path.join(root, "boards")), mkdir(path.join(root, "data")), mkdir(path.join(root, "dropped"))]);
    await writeTinyPaper(path.join(root, "dropped", "paper.pdf"));
    await writeFile(path.join(root, "dropped", "growth.csv"), "strain,od\nA,0.4\nB,0.9\n");
    server = await startTestServer(LONG_WAIT_MS);
  });

  afterEach(async () => {
    for (const each of gates.splice(0)) each.release();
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

  function stopAll(boardId: string): Promise<BoardReport> {
    return request<BoardReport>(`api/boards/${encodeURIComponent(boardId)}/processes/stop-all`, {});
  }

  function startFirstAnalysis(boardId: string): Promise<BoardReport> {
    return request<BoardReport>(`api/boards/${encodeURIComponent(boardId)}/start-up-questions/start-first-analysis`, {});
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

  /** Waits until the source ingests have ended and made their cards. */
  function waitForSourceIngests(boardId: string): Promise<BoardReport> {
    return waitForBoard(boardId, (board) => board.cards.length > 0 && !board.targetedRuns.some((run) => run.kind === "source-ingest"));
  }

  /** Waits until the window waits for answers before the first analysis run. */
  function waitForWait(boardId: string): Promise<BoardReport> {
    return waitForBoard(boardId, (board) => board.firstAnalysisStartsAt !== undefined);
  }

  /** Waits until no run is going and the start-up questions are no longer shown. */
  function waitForStartUpEnd(boardId: string): Promise<BoardReport> {
    return waitForBoard(boardId, (board) => board.run === null && board.targetedRuns.length === 0 && board.startUpQuestions === undefined);
  }

  /** Has the first analysis run start once the window waits for answers, and waits until the start-up has ended. */
  async function startFirstAnalysisAndWaitForStartUpEnd(boardId: string): Promise<BoardReport> {
    await waitForWait(boardId);
    await startFirstAnalysis(boardId);
    return waitForStartUpEnd(boardId);
  }

  /** Lets time pass in which a run that should not start would have started. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

  async function readJsonLines(boardId: string): Promise<Record<string, unknown>[]> {
    const text = await readFile(path.join(root, "boards", boardId, INTERACTION_LOG_FILE), "utf8");
    return text.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  async function readRemovedCards(boardId: string): Promise<string[]> {
    return JSON.parse(await readFile(path.join(root, "boards", boardId, REMOVED_CARDS_FILE), "utf8")) as string[];
  }

  async function readQuestionCardRecord(boardId: string, cardId: string): Promise<{ restsOn: string[]; sources: string[] }> {
    return JSON.parse(await readFile(path.join(root, "boards", boardId, "cards", `${cardId}.json`), "utf8")) as { restsOn: string[]; sources: string[] };
  }

  const openQuestionCardIds = (board: BoardReport) => board.cards.filter((card) => card.question !== undefined).map((card) => card.id);

  test("a board with several sources shows the questions while the sources are read; answers, picked or typed, are given to the first analysis run as stated, and the unanswered question becomes a question card", async () => {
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
    // The first analysis run has not taken the answer yet, and a Stop can still keep it from starting.
    assert.equal(picked.startUpQuestions?.[0]?.answerUse, "saved");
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
    const done = await startFirstAnalysisAndWaitForStartUpEnd(created.id);
    assert.ok(done.cards.some((card) => card.id === "doubling-times"), "the first analysis run ran");
    assert.equal(boardRunInstructions.length, 1);
    assert.ok(boardRunInstructions[0]!.includes(describeQuestion(FIXED_START_UP_QUESTIONS[0]!, "start-up-question-1", "Exponential phase")));
    assert.ok(boardRunInstructions[0]!.includes(describeQuestion(SCALE_QUESTION, "start-up-question-2", "Log scale, with the plateau inset in linear scale")));
    assert.ok(boardRunInstructions[0]!.includes(describeQuestion(COMPARISON_QUESTION, "start-up-question-3", undefined)));
    assert.ok(done.interestProfile.includes(`- [stated] Answer to "${FIXED_START_UP_QUESTIONS[0]!.question}": Exponential phase`), done.interestProfile);
    assert.ok(done.interestProfile.includes(`- [stated] Answer to "${FIXED_START_UP_QUESTIONS[1]!.question}": Log scale, with the plateau inset in linear scale`), done.interestProfile);
    assert.deepEqual(await readRemovedCards(created.id), ["start-up-question-1", "start-up-question-2"]);
    const questionCards = done.cards.filter((card) => card.question !== undefined);
    assert.deepEqual(questionCards.map((card) => [card.id, card.question?.text]), [["start-up-question-3", FIXED_START_UP_QUESTIONS[2]!.question]]);
    // The question card rests on growth.csv, the source its question is about, alone.
    const record = await readQuestionCardRecord(created.id, "start-up-question-3");
    assert.deepEqual([record.restsOn, record.sources], [[], ["growth.csv"]]);
    // The prompt history keeps the answers with their options, from the question cards' records.
    assert.deepEqual(
      done.promptHistory?.map((item) => [item.answeredQuestion?.cardId, item.answeredQuestion?.answer, item.answeredQuestion?.question?.options.length]),
      [
        ["start-up-question-2", "Log scale, with the plateau inset in linear scale", 2],
        ["start-up-question-1", "Exponential phase", 3],
      ],
    );
  });

  test("a board with one source starts as a board with several does: a source ingest and the start-up questions run, and no board run until both have ended, also when the questions first appear after the source ingest ended", async () => {
    const questionsGate = makeGate();
    agentProgram.startUpQuestionsPause = questionsGate.pause;
    gate.release();
    const created = await createBoard("Fast table, slow questions", ["growth.csv"]);
    assert.equal(created.run, null);
    assert.deepEqual(new Set(created.targetedRuns.map((run) => run.kind)), new Set(["source-ingest", "start-up-questions"]));
    const ingested = await waitForSourceIngests(created.id);
    assert.ok(ingested.cards.every((card) => card.id.startsWith("s-")), "the source ingest made the first cards");
    await settle();
    assert.equal((await request<BoardReport>(`api/boards/${encodeURIComponent(created.id)}`)).run, null);
    assert.equal(boardRunInstructions.length, 0);

    questionsGate.release();
    const waiting = await waitForWait(created.id);
    assert.equal(waiting.run, null);
    assert.deepEqual(
      waiting.startUpQuestions,
      [SCALE_QUESTION, COMPARISON_QUESTION].map((question, index) => reportQuestion(question, `start-up-question-${index + 1}`)),
    );
    // Answering one question waits again; answering the last open one starts the first analysis run at once.
    const oneAnswered = await answer(created.id, "start-up-question-1", "Linear scale");
    assert.ok(oneAnswered.firstAnalysisStartsAt !== undefined);
    assert.equal(boardRunInstructions.length, 0);
    const allAnswered = await answer(created.id, "start-up-question-2", "New comparisons");
    assert.equal(allAnswered.firstAnalysisStartsAt, undefined);
    assert.deepEqual(allAnswered.startUpQuestions?.map((question) => question.answer), ["Linear scale", "New comparisons"]);
    const done = await waitForStartUpEnd(created.id);
    assert.equal(boardRunInstructions.length, 1);
    assert.ok(boardRunInstructions[0]!.includes(describeQuestion(SCALE_QUESTION, "start-up-question-1", "Linear scale")));
    assert.ok(boardRunInstructions[0]!.includes(describeQuestion(COMPARISON_QUESTION, "start-up-question-2", "New comparisons")));
    assert.ok(done.cards.some((card) => card.id === "doubling-times"), "the first analysis run made its computed card");
    assert.deepEqual(openQuestionCardIds(done), []);
  });

  test("on a board with one slow source, the questions are answered while it is read, and the first analysis run waits for the open one, counted from the last saved answer, until the user starts it", async () => {
    const created = await createBoard("Slow source, fast questions", ["growth.csv"]);
    const asking = await waitForQuestions(created.id);
    assert.ok(asking.targetedRuns.some((run) => run.kind === "source-ingest"));
    const answered = await answer(created.id, "start-up-question-1", "Linear scale");
    const answerSavedBy = Date.now();
    // No wait while the source is read.
    assert.equal(answered.firstAnalysisStartsAt, undefined);

    await settle();
    gate.release();
    const waiting = await waitForWait(created.id);
    assert.ok(Date.parse(waiting.firstAnalysisStartsAt!) <= answerSavedBy + LONG_WAIT_MS, "the wait is counted from the answer, not from the end of the source ingest");
    assert.equal(waiting.run, null);
    assert.equal(boardRunInstructions.length, 0);
    await startFirstAnalysis(created.id);
    const done = await waitForStartUpEnd(created.id);
    assert.equal(boardRunInstructions.length, 1);
    assert.ok(boardRunInstructions[0]!.includes(describeQuestion(SCALE_QUESTION, "start-up-question-1", "Linear scale")));
    assert.ok(boardRunInstructions[0]!.includes(describeQuestion(COMPARISON_QUESTION, "start-up-question-2", undefined)));
    assert.ok(done.interestProfile.includes(`- [stated] Answer to "${SCALE_QUESTION.question}": Linear scale`), done.interestProfile);
    assert.deepEqual(openQuestionCardIds(done), ["start-up-question-2"]);
  });

  test("when the source ingest ends after the wait for answers is over, the first analysis run starts at once, with no wait shown", async () => {
    const waitMs = 1_000;
    await restartServer(waitMs);
    const created = await createBoard("Slow source, ignored questions", ["growth.csv"]);
    await waitForQuestions(created.id);
    await new Promise((resolve) => setTimeout(resolve, waitMs + SHORT_WAIT_MS));
    const reading = await request<BoardReport>(`api/boards/${encodeURIComponent(created.id)}`);
    assert.ok(reading.targetedRuns.some((run) => run.kind === "source-ingest"));
    assert.deepEqual([reading.run, reading.firstAnalysisStartsAt], [null, undefined]);
    assert.equal(boardRunInstructions.length, 0);

    gate.release();
    await waitForBoard(created.id, (board) => {
      assert.equal(board.firstAnalysisStartsAt, undefined);
      return board.run !== null || board.cards.some((card) => card.id === "doubling-times");
    });
    await waitForStartUpEnd(created.id);
    assert.equal(boardRunInstructions.length, 1);
  });

  test("with no start-up questions, the first analysis run starts as soon as the source ingest has ended, with no moment between them that shows no run, and is given no start-up questions", async (t) => {
    agentProgram.startUpQuestions = [];
    // A slow read of the answers would show a board with no run between the source ingest and the first analysis run.
    const readStartUpAnswers = BoardStore.prototype.readStartUpAnswers;
    const slowRead = mock.method(BoardStore.prototype, "readStartUpAnswers", async function (this: BoardStore, ...args: Parameters<BoardStore["readStartUpAnswers"]>) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      return readStartUpAnswers.apply(this, args);
    });
    t.after(() => slowRead.mock.restore());
    const created = await createBoard("No questions", ["growth.csv"]);
    await waitForBoard(created.id, (board) => !board.targetedRuns.some((run) => run.kind === "start-up-questions"));
    gate.release();
    await waitForBoard(created.id, (board) => {
      assert.ok(board.run !== null || board.targetedRuns.length > 0, "the board shows a run");
      return board.run !== null;
    });
    const done = await waitForStartUpEnd(created.id);
    assert.ok(done.cards.some((card) => card.id === "doubling-times"), "the first analysis run made its cards");
    assert.equal(boardRunInstructions.length, 1);
    assert.match(boardRunInstructions[0]!, INGESTED_GROWTH);
    assert.ok(boardRunInstructions[0]!.includes(FIRST_ANALYSIS_TASK), "the run is asked for the first analyses");
    assert.ok(!boardRunInstructions[0]!.includes("start-up questions:"));
    assert.deepEqual(openQuestionCardIds(done), []);
  });

  test("when the source ingest reads its source and returns an empty list, the first analysis run still starts", async () => {
    agentProgram.sourceIngestCards = { "growth.csv": [] };
    agentProgram.startUpQuestions = [];
    gate.release();
    const created = await createBoard("Empty source ingest", ["growth.csv"]);
    await waitForBoard(created.id, (board) => boardRunInstructions.length === 1 && board.run === null && board.targetedRuns.length === 0);
    assert.ok(boardRunInstructions[0]!.includes(FIRST_ANALYSIS_TASK));
  });

  test("when nobody answers, the first analysis run starts by itself after the wait with the recommended answers, held only as inferred, and the questions become question cards", async () => {
    await restartServer(SHORT_WAIT_MS);
    gate.release();
    const created = await createBoard("Nobody answers", ["growth.csv"]);
    const done = await waitForStartUpEnd(created.id);
    assert.equal(boardRunInstructions.length, 1);
    assert.ok(boardRunInstructions[0]!.includes(describeQuestion(SCALE_QUESTION, "start-up-question-1", undefined)));
    assert.ok(boardRunInstructions[0]!.includes(describeQuestion(COMPARISON_QUESTION, "start-up-question-2", undefined)));
    assert.ok(boardRunInstructions[0]!.includes(`The app makes each question with no answer into a start-up question card after this run: follow its recommended answer as "Question card" below says of those`));
    assert.ok(boardRunInstructions[0]!.includes(`until the user answers it, follow its recommended answer, and hold that answer in the interest profile only as an inferred line`));
    assert.ok(!(await readJsonLines(created.id).catch(() => [])).some((line) => line.action === "answer-question"));
    assert.ok(!done.interestProfile.includes("[stated]"), done.interestProfile);
    assert.deepEqual(openQuestionCardIds(done), ["start-up-question-1", "start-up-question-2"]);
  });

  test("a thumbs down on a result made from its source leaves an unanswered start-up question card, which rests on its source alone", async () => {
    await restartServer(SHORT_WAIT_MS);
    gate.release();
    const created = await createBoard("Thumbs down beside a question", ["growth.csv"]);
    const done = await waitForStartUpEnd(created.id);
    assert.deepEqual(openQuestionCardIds(done), ["start-up-question-1", "start-up-question-2"]);
    const thumbsDown = await request<BoardReport>(`api/boards/${encodeURIComponent(created.id)}/cards/doubling-times/thumbs-down`, {});
    assert.ok(!thumbsDown.cards.some((card) => card.id === "doubling-times"));
    assert.deepEqual(openQuestionCardIds(thumbsDown), ["start-up-question-1", "start-up-question-2"]);
    assert.deepEqual(await readQuestionCardRecord(created.id, "start-up-question-1"), {
      ...(await readQuestionCardRecord(created.id, "start-up-question-1")),
      restsOn: [],
      sources: ["growth.csv"],
    });
  });

  test("when the user answers nothing on a board with several sources, the questions become question cards, two shown and the third once one is answered", async () => {
    await restartServer(SHORT_WAIT_MS);
    gate.release();
    const created = await createBoard("Ignored questions", ["paper.pdf", "growth.csv"]);
    const done = await waitForStartUpEnd(created.id);
    assert.ok(done.cards.some((card) => card.id === "doubling-times"), "the first analysis run ran");
    assert.deepEqual(openQuestionCardIds(done), ["start-up-question-1", "start-up-question-2"]);
    assert.ok(!(await readJsonLines(created.id).catch(() => [])).some((line) => line.action === "answer-question"));
    assert.ok(!done.interestProfile.includes("[stated]"), done.interestProfile);

    const afterAnswer = await answer(created.id, "start-up-question-1", "Lag phase");
    assert.deepEqual(openQuestionCardIds(afterAnswer), ["start-up-question-2", "start-up-question-3"]);
  });

  test("start-up question cards are open beside two other question cards, and no run's end takes one off", async () => {
    await restartServer(SHORT_WAIT_MS);
    gate.release();
    const growthQuestion = FIXED_CARDS.find((card) => card.id === "growth-question")!;
    const otherQuestion = "Compare strain C with strain A or with strain B next?";
    const secondQuestion = { ...growthQuestion, id: "second-question", html: growthQuestion.html.replace(/<h1>[^<]*<\/h1>/, `<h1>${otherQuestion}</h1>`), record: { ...growthQuestion.record!, question: otherQuestion } as CardRecord };
    agentProgram.cards = [...FIXED_CARDS.filter((card) => card.record?.kind !== "question" && card.record?.kind !== "direction"), growthQuestion, secondQuestion];
    const created = await createBoard("Separate questions", ["paper.pdf", "growth.csv"]);
    const done = await waitForStartUpEnd(created.id);
    assert.deepEqual(openQuestionCardIds(done).sort(), ["growth-question", "second-question", "start-up-question-1", "start-up-question-2"]);
    assert.ok(!(await readRemovedCards(created.id).catch((): string[] => [])).includes("start-up-question-3"));
    const afterAnswer = await answer(created.id, "start-up-question-1", "Lag phase");
    assert.deepEqual(openQuestionCardIds(afterAnswer).sort(), ["growth-question", "second-question", "start-up-question-2", "start-up-question-3"]);
  });

  test("an answer changed during the wait starts the wait again, and the first analysis run is given the changed answer", async () => {
    gate.release();
    const created = await createBoard("Changed answer", ["growth.csv"]);
    const waiting = await waitForWait(created.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const answered = await answer(created.id, "start-up-question-1", "Linear scale");
    assert.ok(Date.parse(answered.firstAnalysisStartsAt!) > Date.parse(waiting.firstAnalysisStartsAt!));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const changed = await answer(created.id, "start-up-question-1", "Log scale");
    assert.ok(Date.parse(changed.firstAnalysisStartsAt!) > Date.parse(answered.firstAnalysisStartsAt!));
    assert.equal(boardRunInstructions.length, 0);
    await startFirstAnalysis(created.id);
    await waitForStartUpEnd(created.id);
    assert.equal(boardRunInstructions.length, 1);
    assert.ok(boardRunInstructions[0]!.includes(describeQuestion(SCALE_QUESTION, "start-up-question-1", "Log scale")));
  });

  test("a declined start-up question is settled: the wait starts again, the first analysis run is told it was declined, with no stated decision, and it becomes no question card", async () => {
    gate.release();
    const created = await createBoard("Declined question", ["growth.csv"]);
    const waiting = await waitForWait(created.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const declined = await request<BoardReport>(`api/boards/${encodeURIComponent(created.id)}/start-up-questions/start-up-question-1/decline`, {});
    assert.deepEqual(
      declined.startUpQuestions?.map(({ isDeclined, answer: given, answerUse }) => [isDeclined, given, answerUse]),
      [[true, undefined, "saved"], [undefined, undefined, undefined]],
    );
    assert.ok(Date.parse(declined.firstAnalysisStartsAt!) > Date.parse(waiting.firstAnalysisStartsAt!));
    assert.equal(boardRunInstructions.length, 0);
    // Declining the last open question starts the first analysis run at once.
    gate = makeGate();
    await request<BoardReport>(`api/boards/${encodeURIComponent(created.id)}/start-up-questions/start-up-question-2/decline`, {});
    const running = await waitForBoard(created.id, (board) => board.run !== null && boardRunInstructions.length === 1 && board.startUpQuestions?.[0]?.answerUse === "first-analysis");
    assert.deepEqual(running.startUpQuestions?.map((question) => question.answerUse), ["first-analysis", "first-analysis"]);
    assert.ok(boardRunInstructions[0]!.includes(`- start-up-question-1: ${JSON.stringify(SCALE_QUESTION.question)} Why: ${JSON.stringify(SCALE_QUESTION.why)} Options: ${JSON.stringify(SCALE_QUESTION.options)}. The user declined it; recommended: ${JSON.stringify(SCALE_QUESTION.recommendedAnswer)}.`));
    gate.release();
    const done = await waitForStartUpEnd(created.id);
    assert.ok(!done.interestProfile.includes("[stated]"), done.interestProfile);
    assert.deepEqual(openQuestionCardIds(done), []);
    assert.deepEqual((await readRemovedCards(created.id)).sort(), ["start-up-question-1", "start-up-question-2"]);
    assert.deepEqual(
      (await readJsonLines(created.id)).map(({ action, cardId, question }) => [action, cardId, question]),
      [["thumbs-down", "start-up-question-1", SCALE_QUESTION.question], ["thumbs-down", "start-up-question-2", COMPARISON_QUESTION.question]],
    );

    // A later run that asks a declined question again, as an ordinary question card, has it taken off.
    const growthQuestion = FIXED_CARDS.find((card) => card.id === "growth-question")!;
    const growthRecord = growthQuestion.record as Extract<CardRecord, { kind: "question" }>;
    const askedAgain: FakeCard = {
      id: "asked-again",
      html: growthQuestion.html.replace(/<h1>[^<]*<\/h1>/, `<h1>${SCALE_QUESTION.question}</h1>`),
      record: { ...growthRecord, question: SCALE_QUESTION.question, restsOn: ["doubling-times"], options: growthRecord.options.map((option) => ({ ...option, restsOn: ["doubling-times"] })) },
    };
    agentProgram.cards = [DOUBLING_TIMES, askedAgain];
    await request<BoardReport>(`api/boards/${encodeURIComponent(created.id)}/run`, {}, 201);
    const askedAgainDone = await waitForBoard(created.id, (board) => board.run === null && board.targetedRuns.length === 0);
    assert.deepEqual(openQuestionCardIds(askedAgainDone), []);
    assert.ok((await readRemovedCards(created.id)).includes("asked-again"));
  });

  test("a start-up question can be declined only while it is shown", async () => {
    const created = await createBoard("Decline unknown", ["growth.csv"]);
    await waitForQuestions(created.id);
    await request(`api/boards/${encodeURIComponent(created.id)}/start-up-questions/start-up-question-3/decline`, {}, 404);
  });

  test("an answer saved after the first analysis run started applies from the next run, which the window says, and still reaches the interest profile", async () => {
    gate.release();
    const created = await createBoard("Late answer", ["growth.csv"]);
    await waitForWait(created.id);
    const early = await answer(created.id, "start-up-question-2", "New comparisons");
    assert.equal(early.startUpQuestions?.[1]?.answerUse, "saved");
    // The first analysis run holds at its first card.
    gate = makeGate();
    await startFirstAnalysis(created.id);
    await waitForBoard(created.id, (board) => board.run !== null && boardRunInstructions.length === 1);
    const late = await answer(created.id, "start-up-question-1", "Linear scale");
    assert.deepEqual(
      late.startUpQuestions?.map((question) => [question.answer, question.answerUse]),
      [["Linear scale", "next-run"], ["New comparisons", "first-analysis"]],
    );
    assert.ok(boardRunInstructions[0]!.includes(describeQuestion(SCALE_QUESTION, "start-up-question-1", undefined)));
    assert.ok(boardRunInstructions[0]!.includes(describeQuestion(COMPARISON_QUESTION, "start-up-question-2", "New comparisons")));

    gate.release();
    const done = await waitForStartUpEnd(created.id);
    await waitForBoard(created.id, (board) => board.interestProfile.includes(`- [stated] Answer to "${SCALE_QUESTION.question}": Linear scale`));
    assert.deepEqual(openQuestionCardIds(done), []);
    assert.deepEqual((await readRemovedCards(created.id)).sort(), ["start-up-question-1", "start-up-question-2"]);
  });

  test("Stop all during the source ingest starts no first analysis run, and the unanswered questions stay as question cards that name their source, though no card was made from it", async () => {
    const created = await createBoard("Stop during ingest", ["growth.csv"]);
    await waitForQuestions(created.id);
    const stopped = await stopAll(created.id);
    assert.deepEqual(stopped.targetedRuns, []);
    const done = await waitForBoard(created.id, (board) => board.startUpQuestions === undefined && board.targetedRuns.length === 0);
    await settle();
    assert.equal(boardRunInstructions.length, 0);
    assert.deepEqual(openQuestionCardIds(done), ["start-up-question-1", "start-up-question-2"]);
    assert.ok(!done.cards.some((card) => card.id.startsWith("s-")));
    assert.deepEqual(await readQuestionCardRecord(created.id, "start-up-question-1"), {
      ...(await readQuestionCardRecord(created.id, "start-up-question-1")),
      restsOn: [],
      sources: ["growth.csv"],
    });
  });

  test("Stop all during the wait cancels the wait and the first analysis run", async () => {
    gate.release();
    const created = await createBoard("Stop during wait", ["growth.csv"]);
    await waitForWait(created.id);
    const stopped = await stopAll(created.id);
    assert.equal(stopped.firstAnalysisStartsAt, undefined);
    assert.equal(stopped.startUpQuestions, undefined);
    // A start that comes after Stop all starts nothing either.
    await startFirstAnalysis(created.id);
    await settle();
    assert.equal(boardRunInstructions.length, 0);
    assert.deepEqual(openQuestionCardIds(await request<BoardReport>(`api/boards/${encodeURIComponent(created.id)}`)), ["start-up-question-1", "start-up-question-2"]);
  });

  test("Update board during the wait starts the first analysis run, with the start-up questions, and ends the wait; Start now after it starts no second board run", async () => {
    gate.release();
    const created = await createBoard("Update board during wait", ["growth.csv"]);
    await waitForWait(created.id);
    gate = makeGate();
    const updated = await request<BoardReport>(`api/boards/${encodeURIComponent(created.id)}/run`, {}, 201);
    assert.equal(updated.firstAnalysisStartsAt, undefined);
    await waitForBoard(created.id, (board) => board.run !== null && boardRunInstructions.length === 1);
    assert.ok(boardRunInstructions[0]!.includes(describeQuestion(SCALE_QUESTION, "start-up-question-1", undefined)));
    await startFirstAnalysis(created.id);
    gate.release();
    await waitForStartUpEnd(created.id);
    await settle();
    assert.equal(boardRunInstructions.length, 1);
  });

  test("Update board while the source is read starts no board run before the first analysis run, which follows the source ingest and the wait", async () => {
    const created = await createBoard("Update board during ingest", ["growth.csv"]);
    await waitForQuestions(created.id);
    const updated = await request<BoardReport>(`api/boards/${encodeURIComponent(created.id)}/run`, {}, 201);
    assert.equal(updated.run, null);
    await settle();
    assert.equal(boardRunInstructions.length, 0);
    gate.release();
    await startFirstAnalysisAndWaitForStartUpEnd(created.id);
    assert.equal(boardRunInstructions.length, 1);
    assert.ok(boardRunInstructions[0]!.includes(describeQuestion(SCALE_QUESTION, "start-up-question-1", undefined)));
  });

  test("during the wait the first analysis run is a waiting process, which Stop cancels; the next Update board is given the first-analysis task, and the one after it is not", async () => {
    gate.release();
    const created = await createBoard("Stop the wait", ["growth.csv"]);
    const waiting = await waitForWait(created.id);
    assert.deepEqual(waiting.activeProcesses, [
      { id: "first-analysis", kind: "run", source: "board-run", title: "First analysis", status: "Waiting for answers", isWaiting: true },
    ]);
    const response = await fetch(`${server!.url}api/boards/${encodeURIComponent(created.id)}/run`, { method: "DELETE", headers: server!.authHeaders });
    assert.equal(response.status, 200);
    const stopped = (await response.json()) as BoardReport;
    assert.deepEqual([stopped.firstAnalysisStartsAt, stopped.startUpQuestions, stopped.activeProcesses], [undefined, undefined, []]);
    await startFirstAnalysis(created.id);
    await settle();
    assert.equal(boardRunInstructions.length, 0);
    assert.deepEqual(openQuestionCardIds(await request<BoardReport>(`api/boards/${encodeURIComponent(created.id)}`)), ["start-up-question-1", "start-up-question-2"]);

    for (const count of [1, 2]) {
      await request<BoardReport>(`api/boards/${encodeURIComponent(created.id)}/run`, {}, 201);
      await waitForBoard(created.id, (board) => board.run === null && board.targetedRuns.length === 0 && boardRunInstructions.length === count);
    }
    assert.deepEqual(boardRunInstructions.map((instruction) => instruction.includes(FIRST_ANALYSIS_TASK)), [true, false]);
  });

  test("Stop all during the first analysis run stops it, the questions become question cards, and the next Update board is given the first-analysis task", async () => {
    gate.release();
    const created = await createBoard("Stop during first analysis", ["growth.csv"]);
    await waitForWait(created.id);
    gate = makeGate();
    await startFirstAnalysis(created.id);
    await waitForBoard(created.id, (board) => board.run !== null && boardRunInstructions.length === 1);
    await stopAll(created.id);
    const done = await waitForStartUpEnd(created.id);
    assert.ok(!done.cards.some((card) => card.id === "doubling-times"));
    await settle();
    assert.equal(boardRunInstructions.length, 1);
    assert.deepEqual(openQuestionCardIds(done), ["start-up-question-1", "start-up-question-2"]);

    gate.release();
    await request<BoardReport>(`api/boards/${encodeURIComponent(created.id)}/run`, {}, 201);
    await waitForBoard(created.id, (board) => board.run === null && boardRunInstructions.length === 2);
    assert.ok(boardRunInstructions[1]!.includes(FIRST_ANALYSIS_TASK));
  });

  test("an app restarted during the wait shows the same start-up questions with the answers given, asks no new ones, and starts the first analysis run once when the last is settled; a later restart shows none", async () => {
    gate.release();
    const created = await createBoard("Restart during wait", ["growth.csv"]);
    await waitForWait(created.id);
    const scaleAnswer = SCALE_QUESTION.options[0]!.answer;
    await answer(created.id, "start-up-question-1", scaleAnswer);
    let startUpQuestionsRuns = 0;
    const startRun = agentProgram.startRun.bind(agentProgram);
    agentProgram.startRun = (runRequest, reportProgress) => {
      if (runRequest.instruction.startsWith("You are asking the user a few questions")) startUpQuestionsRuns++;
      return startRun(runRequest, reportProgress);
    };
    await restartServer(LONG_WAIT_MS);

    const restarted = await request<BoardReport>(`api/boards/${encodeURIComponent(created.id)}`);
    assert.deepEqual(restarted.startUpQuestions, [
      { ...reportQuestion(SCALE_QUESTION, "start-up-question-1"), answer: scaleAnswer, answerUse: "saved" },
      reportQuestion(COMPARISON_QUESTION, "start-up-question-2"),
    ]);
    assert.notEqual(restarted.firstAnalysisStartsAt, undefined);
    assert.deepEqual(restarted.activeProcesses, [
      { id: "first-analysis", kind: "run", source: "board-run", title: "First analysis", status: "Waiting for answers", isWaiting: true },
    ]);
    await settle();
    assert.deepEqual([startUpQuestionsRuns, boardRunInstructions.length], [0, 0]);

    await request<BoardReport>(`api/boards/${encodeURIComponent(created.id)}/start-up-questions/start-up-question-2/decline`, {});
    const done = await waitForBoard(created.id, (board) => board.run === null && board.startUpQuestions === undefined && board.cards.some((card) => card.id === "doubling-times"));
    await settle();
    assert.equal(boardRunInstructions.length, 1);
    assert.ok(boardRunInstructions[0]!.includes(FIRST_ANALYSIS_TASK));
    assert.ok(boardRunInstructions[0]!.includes(describeQuestion(SCALE_QUESTION, "start-up-question-1", scaleAnswer)));
    assert.deepEqual(openQuestionCardIds(done), []);

    await restartServer(LONG_WAIT_MS);
    const again = await request<BoardReport>(`api/boards/${encodeURIComponent(created.id)}`);
    assert.deepEqual([again.startUpQuestions, again.firstAnalysisStartsAt], [undefined, undefined]);
    await settle();
    assert.deepEqual([startUpQuestionsRuns, boardRunInstructions.length], [0, 1]);
  });

  test("an app closed while the start-up questions are shown and the source is still read keeps them: after the restart they are question cards, the answered one settled, and no first analysis run starts", async () => {
    const created = await createBoard("Close while the source is read", ["growth.csv"]);
    await waitForQuestions(created.id);
    await answer(created.id, "start-up-question-1", SCALE_QUESTION.options[0]!.answer);
    await restartServer(LONG_WAIT_MS);

    const restarted = await waitForBoard(created.id, (board) => openQuestionCardIds(board).length > 0);
    assert.deepEqual([restarted.startUpQuestions, restarted.firstAnalysisStartsAt], [undefined, undefined]);
    assert.deepEqual(openQuestionCardIds(restarted), ["start-up-question-2"]);
    assert.ok((await readRemovedCards(created.id)).includes("start-up-question-1"));
    await settle();
    assert.equal(boardRunInstructions.length, 0);
    await restartServer(LONG_WAIT_MS);
    await settle();
    assert.deepEqual(openQuestionCardIds(await request<BoardReport>(`api/boards/${encodeURIComponent(created.id)}`)), ["start-up-question-2"]);
  });

  test("an app closed during a first analysis run started before any answer keeps the start-up questions: after the restart they are question cards, and no second first analysis run starts", async () => {
    gate.release();
    const created = await createBoard("Close during the first analysis", ["growth.csv"]);
    await waitForWait(created.id);
    gate = makeGate();
    await startFirstAnalysis(created.id);
    await waitForBoard(created.id, (board) => board.run !== null && boardRunInstructions.length === 1);
    await restartServer(LONG_WAIT_MS);

    const restarted = await waitForBoard(created.id, (board) => openQuestionCardIds(board).length > 0);
    assert.deepEqual([restarted.startUpQuestions, restarted.firstAnalysisStartsAt], [undefined, undefined]);
    assert.deepEqual(openQuestionCardIds(restarted), ["start-up-question-1", "start-up-question-2"]);
    await settle();
    assert.equal(boardRunInstructions.length, 1);
  });

  test("an app restarted during the wait starts the first analysis run once on Update board", async () => {
    gate.release();
    const created = await createBoard("Update board after restart", ["growth.csv"]);
    await waitForWait(created.id);
    await restartServer(LONG_WAIT_MS);
    await waitForWait(created.id);
    const updated = await request<BoardReport>(`api/boards/${encodeURIComponent(created.id)}/run`, {}, 201);
    assert.equal(updated.firstAnalysisStartsAt, undefined);
    await waitForStartUpEnd(created.id);
    await startFirstAnalysis(created.id);
    await settle();
    assert.equal(boardRunInstructions.length, 1);
    assert.ok(boardRunInstructions[0]!.includes(describeQuestion(SCALE_QUESTION, "start-up-question-1", undefined)));
  });

  test("start-up questions asked after the user left the board are listed since the last visit, also after a restart, and once the user leaves again they are not, also after two restarts", async () => {
    const questionsGate = makeGate();
    agentProgram.startUpQuestionsPause = () => questionsGate.pause();
    const created = await createBoard("Away during start-up", ["growth.csv"]);
    const boardUrl = `api/boards/${encodeURIComponent(created.id)}`;
    const leave = async () => assert.equal((await fetch(`${server!.url}${boardUrl}/last-visit`, { method: "POST", headers: server!.authHeaders })).status, 204);
    const listedStartUpQuestions = async () => {
      await waitForWait(created.id);
      const report = await request<SinceLastVisitReport | null>(`${boardUrl}/since-last-visit`);
      return (report?.choices ?? []).flatMap((choice) => (choice.kind === "start-up-question" ? [choice.cardId] : []));
    };
    await leave();
    gate.release();
    questionsGate.release();
    const askedQuestions = (await waitForWait(created.id)).startUpQuestions!.map((question) => question.cardId);
    assert.ok(askedQuestions.length > 0);
    assert.deepEqual(await listedStartUpQuestions(), askedQuestions);
    await restartServer(LONG_WAIT_MS);
    assert.deepEqual(await listedStartUpQuestions(), askedQuestions);

    await leave();
    assert.deepEqual(await listedStartUpQuestions(), []);
    await restartServer(LONG_WAIT_MS);
    await restartServer(LONG_WAIT_MS);
    assert.deepEqual(await listedStartUpQuestions(), []);
  });

  test("a start-up questions run that fails does not hold the first analysis run back", async () => {
    const startRun = agentProgram.startRun.bind(agentProgram);
    agentProgram.startRun = (runRequest, reportProgress) => {
      const run = startRun(runRequest, reportProgress);
      if (!runRequest.instruction.includes("start-up-questions.json")) return run;
      return { ...run, done: run.done.then(() => Promise.reject(new Error("The agent program crashed."))) };
    };
    gate.release();
    const created = await createBoard("Failed questions", ["growth.csv"]);
    const done = await waitForStartUpEnd(created.id);
    assert.equal(boardRunInstructions.length, 1);
    assert.match(boardRunInstructions[0]!, INGESTED_GROWTH);
    assert.ok(boardRunInstructions[0]!.includes(FIRST_ANALYSIS_TASK), "the run is asked for the first analyses");
    assert.ok(!boardRunInstructions[0]!.includes("start-up questions:"));
    assert.ok(done.cards.some((card) => card.id === "doubling-times"));
    assert.deepEqual(openQuestionCardIds(done), []);
  });

  test("deleting the board during the wait leaves nothing behind", async () => {
    gate.release();
    const created = await createBoard("Deleted during wait", ["growth.csv"]);
    await waitForWait(created.id);
    const response = await fetch(`${server!.url}api/boards/${encodeURIComponent(created.id)}`, { method: "DELETE", headers: server!.authHeaders });
    assert.equal(response.status, 204);
    await settle();
    assert.equal(boardRunInstructions.length, 0);
    assert.deepEqual(await request<unknown[]>("api/boards"), []);
    assert.equal(await stat(path.join(root, "boards", created.id)).catch(() => undefined), undefined);
  });

  test("when the run asks nothing, no questions are shown and no question cards made", async () => {
    agentProgram.startUpQuestions = [];
    const created = await createBoard("No questions, several sources", ["paper.pdf", "growth.csv"]);
    const asked = await waitForBoard(created.id, (board) => !board.targetedRuns.some((run) => run.kind === "start-up-questions"));
    assert.equal(asked.startUpQuestions, undefined);
    gate.release();
    const done = await waitForStartUpEnd(created.id);
    assert.ok(!done.cards.some((card) => card.id.startsWith("start-up-question-")));
  });

  /** The growth question with a question of 13 words, one more than the limit. */
  const TOO_LONG_SCALE_QUESTION: StartUpQuestion = { ...SCALE_QUESTION, question: "Should growth from growth.csv be drawn on a log or a linear scale?" };

  /** Records the instructions of the start-up questions runs, in the order they started, into the returned list. */
  function recordStartUpQuestionsInstructions(): string[] {
    const instructions: string[] = [];
    const startRun = agentProgram.startRun.bind(agentProgram);
    agentProgram.startRun = (runRequest, reportProgress) => {
      if (runRequest.instruction.startsWith("You are asking the user a few questions")) instructions.push(runRequest.instruction);
      return startRun(runRequest, reportProgress);
    };
    return instructions;
  }

  /** Waits until the first analysis run has ended and the start-up is over, also on a board whose every question was left out. */
  function waitForFirstAnalysisEnd(boardId: string): Promise<BoardReport> {
    return waitForBoard(
      boardId,
      (board) => board.run === null && board.targetedRuns.length === 0 && board.startUpQuestions === undefined && board.leftOutStartUpQuestionCount === undefined && board.cards.some((card) => card.id === "doubling-times"),
    );
  }

  test("a start-up question refused as too long is written again within the limits by one second try, which the first analysis run waits for; the question that passed is not asked again", async (t) => {
    const warnings: string[] = [];
    t.mock.method(console, "warn", (message: unknown) => warnings.push(String(message)));
    const instructions = recordStartUpQuestionsInstructions();
    const secondTryGate = makeGate();
    agentProgram.startUpQuestions = [TOO_LONG_SCALE_QUESTION, COMPARISON_QUESTION];
    agentProgram.startUpQuestionsAgain = [SCALE_QUESTION];
    agentProgram.startUpQuestionsAgainPause = () => secondTryGate.pause();
    const created = await createBoard("One question too long", ["growth.csv"]);
    // The question that passed is shown while the second try is going.
    const first = await waitForBoard(created.id, (board) => board.startUpQuestions !== undefined);
    assert.deepEqual(first.startUpQuestions, [reportQuestion(COMPARISON_QUESTION, "start-up-question-1")]);
    assert.equal(first.leftOutStartUpQuestionCount, undefined);
    assert.ok(warnings.includes("A start-up question was left out: it has a question of 13 words, more than 12."), warnings.join("\n"));
    const comparisonAnswer = COMPARISON_QUESTION.options[0]!.answer;
    await answer(created.id, "start-up-question-1", comparisonAnswer);

    // Every shown question is answered, but the first analysis run waits for the second try within the wait.
    gate.release();
    await waitForWait(created.id);
    await settle();
    assert.equal(boardRunInstructions.length, 0);
    assert.equal(instructions.length, 2);
    assert.ok(instructions[1]!.includes("\n# Questions to write again\n"), instructions[1]);
    assert.ok(instructions[1]!.includes(`- ${JSON.stringify(TOO_LONG_SCALE_QUESTION)}: it has a question of 13 words, more than 12.`), instructions[1]);
    assert.ok(!instructions[1]!.includes(COMPARISON_QUESTION.question), "the question that passed is not asked again");
    assert.ok(!instructions[0]!.includes("# Questions to write again"));

    secondTryGate.release();
    const asked = await waitForQuestions(created.id);
    assert.deepEqual(asked.startUpQuestions, [
      { ...reportQuestion(COMPARISON_QUESTION, "start-up-question-1"), answer: comparisonAnswer, answerUse: "saved" },
      reportQuestion(SCALE_QUESTION, "start-up-question-2"),
    ]);
    assert.equal(asked.leftOutStartUpQuestionCount, undefined);
    await answer(created.id, "start-up-question-2", "Linear scale");
    await waitForStartUpEnd(created.id);
    assert.equal(instructions.length, 2, "one second try only");
    assert.equal(boardRunInstructions.length, 1);
    assert.ok(boardRunInstructions[0]!.includes(describeQuestion(COMPARISON_QUESTION, "start-up-question-1", comparisonAnswer)));
    assert.ok(boardRunInstructions[0]!.includes(describeQuestion(SCALE_QUESTION, "start-up-question-2", "Linear scale")));
  });

  test("a start-up question still too long after the second try is left out, and the board says how many, also when it leaves out every question; the first analysis run starts once the source is read", async () => {
    const instructions = recordStartUpQuestionsInstructions();
    agentProgram.startUpQuestions = [TOO_LONG_SCALE_QUESTION, COMPARISON_QUESTION];
    agentProgram.startUpQuestionsAgain = [TOO_LONG_SCALE_QUESTION];
    const kept = await createBoard("One question too long twice", ["growth.csv"]);
    const keptAsked = await waitForBoard(kept.id, (board) => board.leftOutStartUpQuestionCount !== undefined);
    assert.deepEqual(keptAsked.startUpQuestions, [reportQuestion(COMPARISON_QUESTION, "start-up-question-1")]);
    assert.equal(keptAsked.leftOutStartUpQuestionCount, 1);
    assert.equal(instructions.length, 2);

    agentProgram.startUpQuestions = [TOO_LONG_SCALE_QUESTION];
    agentProgram.startUpQuestionsAgain = [];
    const refused = await createBoard("Every question too long", ["growth.csv"]);
    const refusedAsked = await waitForBoard(refused.id, (board) => board.leftOutStartUpQuestionCount !== undefined);
    assert.equal(refusedAsked.startUpQuestions, undefined);
    assert.equal(refusedAsked.leftOutStartUpQuestionCount, 1);
    assert.equal(instructions.length, 4);
    // The first analysis run is held at its end, and the board says so while it goes on.
    const firstAnalysisGate = makeGate();
    const startRun = agentProgram.startRun.bind(agentProgram);
    agentProgram.startRun = (runRequest, reportProgress) => {
      const run = startRun(runRequest, reportProgress);
      return runRequest.instruction.startsWith("You are filling a board of cards") ? { ...run, done: firstAnalysisGate.pause().then(() => run.done) } : run;
    };
    gate.release();
    const analysing = await waitForBoard(refused.id, (board) => board.run !== null);
    assert.equal(analysing.leftOutStartUpQuestionCount, 1);
    firstAnalysisGate.release();
    const done = await waitForFirstAnalysisEnd(refused.id);
    assert.ok(boardRunInstructions.some((instruction) => instruction.includes(FIRST_ANALYSIS_TASK) && !instruction.includes("start-up questions:")));
    assert.ok(!done.cards.some((card) => card.id.startsWith("start-up-question-")));
  });

  test("once the first analysis run has started, by Start now or at the end of the wait, a second try that is going is stopped and its question left out", async () => {
    const instructions = recordStartUpQuestionsInstructions();
    let secondTryGate = makeGate();
    agentProgram.startUpQuestions = [TOO_LONG_SCALE_QUESTION, COMPARISON_QUESTION];
    agentProgram.startUpQuestionsAgain = [SCALE_QUESTION];
    agentProgram.startUpQuestionsAgainPause = () => secondTryGate.pause();
    gate.release();
    const created = await createBoard("Start now during the second try", ["growth.csv"]);
    const waiting = await waitForWait(created.id);
    assert.deepEqual(waiting.startUpQuestions, [reportQuestion(COMPARISON_QUESTION, "start-up-question-1")]);
    assert.ok(waiting.targetedRuns.some((run) => run.kind === "start-up-questions"), "the second try is going");
    const started = await startFirstAnalysis(created.id);
    assert.equal(started.leftOutStartUpQuestionCount, 1);
    secondTryGate.release();
    const done = await waitForStartUpEnd(created.id);
    assert.equal(instructions.length, 2);
    assert.equal(boardRunInstructions.length, 1);
    assert.ok(boardRunInstructions[0]!.includes(describeQuestion(COMPARISON_QUESTION, "start-up-question-1", undefined)));
    assert.ok(!boardRunInstructions[0]!.includes(SCALE_QUESTION.question));
    assert.deepEqual(openQuestionCardIds(done), ["start-up-question-1"]);

    await restartServer(SHORT_WAIT_MS);
    secondTryGate = makeGate();
    const timedOut = await createBoard("Wait over during the second try", ["growth.csv"]);
    await waitForBoard(timedOut.id, () => boardRunInstructions.length === 2);
    const timedOutDone = await waitForStartUpEnd(timedOut.id);
    assert.equal(instructions.length, 4);
    assert.ok(boardRunInstructions[1]!.includes(describeQuestion(COMPARISON_QUESTION, "start-up-question-1", undefined)));
    assert.ok(!boardRunInstructions[1]!.includes(SCALE_QUESTION.question));
    assert.deepEqual(openQuestionCardIds(timedOutDone), ["start-up-question-1"]);
  });

  test("an app restarted between the two tries shows the question that passed and says the other was left out, and starts no second try again; one restarted after the second try shows the question it wrote", async () => {
    const secondTryGates = [makeGate(), makeGate()];
    let secondTries = 0;
    agentProgram.startUpQuestions = [TOO_LONG_SCALE_QUESTION, COMPARISON_QUESTION];
    agentProgram.startUpQuestionsAgain = [SCALE_QUESTION];
    agentProgram.startUpQuestionsAgainPause = () => secondTryGates[secondTries++]!.pause();
    gate.release();
    // The second try ends after the wait was recorded.
    const after = await createBoard("Restart after the second try", ["growth.csv"]);
    await waitForWait(after.id);
    secondTryGates[0]!.release();
    await waitForBoard(after.id, (board) => board.startUpQuestions?.length === 2);
    // The second try is going when the app closes.
    const between = await createBoard("Restart between the tries", ["growth.csv"]);
    await waitForWait(between.id);
    assert.ok((await request<BoardReport>(`api/boards/${encodeURIComponent(between.id)}`)).targetedRuns.some((run) => run.kind === "start-up-questions"));

    const instructions = recordStartUpQuestionsInstructions();
    await restartServer(LONG_WAIT_MS);
    const restartedBetween = await request<BoardReport>(`api/boards/${encodeURIComponent(between.id)}`);
    assert.deepEqual(restartedBetween.startUpQuestions, [reportQuestion(COMPARISON_QUESTION, "start-up-question-1")]);
    assert.equal(restartedBetween.leftOutStartUpQuestionCount, 1);
    assert.notEqual(restartedBetween.firstAnalysisStartsAt, undefined);
    const restartedAfter = await request<BoardReport>(`api/boards/${encodeURIComponent(after.id)}`);
    assert.deepEqual(restartedAfter.startUpQuestions, [reportQuestion(COMPARISON_QUESTION, "start-up-question-1"), reportQuestion(SCALE_QUESTION, "start-up-question-2")]);
    assert.equal(restartedAfter.leftOutStartUpQuestionCount, undefined);
    secondTryGates[1]!.release();
    await settle();
    assert.deepEqual([instructions.length, boardRunInstructions.length], [0, 0]);

    await answer(between.id, "start-up-question-1", COMPARISON_QUESTION.options[0]!.answer);
    await waitForStartUpEnd(between.id);
    assert.equal(boardRunInstructions.length, 1);
    assert.ok(!boardRunInstructions[0]!.includes(SCALE_QUESTION.question));
    assert.equal(instructions.length, 0);
  });

  test("an app closed while the source is read keeps the start-up questions saved when they appeared, with the questions of a second try that ended and the count of those of one that was going: after the restart they are question cards, and no second try starts again", async () => {
    const secondTryGates = [makeGate(), makeGate()];
    let secondTries = 0;
    agentProgram.startUpQuestions = [TOO_LONG_SCALE_QUESTION, COMPARISON_QUESTION];
    agentProgram.startUpQuestionsAgain = [SCALE_QUESTION];
    agentProgram.startUpQuestionsAgainPause = () => secondTryGates[secondTries++]!.pause();
    const readSavedQuestions = async (boardId: string) => {
      const { stateId } = JSON.parse(await readFile(path.join(root, "boards", boardId, "board.json"), "utf8")) as { stateId: string };
      return JSON.parse(await readFile(path.join(root, "data", "board-state", stateId, "start-up-wait.json"), "utf8")) as { questions: StartUpQuestion[]; leftOutQuestionCount?: number };
    };
    // The second try ends while the source is read.
    const after = await createBoard("Close after the second try, while the source is read", ["growth.csv"]);
    await waitForBoard(after.id, (board) => board.startUpQuestions !== undefined);
    secondTryGates[0]!.release();
    await waitForBoard(after.id, (board) => board.startUpQuestions?.length === 2);
    // The second try is going when the app closes.
    const between = await createBoard("Close during the second try, while the source is read", ["growth.csv"]);
    await waitForBoard(between.id, (board) => board.startUpQuestions !== undefined && board.targetedRuns.some((run) => run.kind === "start-up-questions"));
    assert.deepEqual((await readSavedQuestions(after.id)).questions.map((question) => question.question), [COMPARISON_QUESTION.question, SCALE_QUESTION.question]);
    assert.equal((await readSavedQuestions(after.id)).leftOutQuestionCount, undefined);
    assert.deepEqual((await readSavedQuestions(between.id)).questions.map((question) => question.question), [COMPARISON_QUESTION.question]);
    assert.equal((await readSavedQuestions(between.id)).leftOutQuestionCount, 1);

    const instructions = recordStartUpQuestionsInstructions();
    await restartServer(LONG_WAIT_MS);
    const restartedAfter = await waitForBoard(after.id, (board) => openQuestionCardIds(board).length > 0);
    assert.deepEqual(openQuestionCardIds(restartedAfter), ["start-up-question-1", "start-up-question-2"]);
    const restartedBetween = await waitForBoard(between.id, (board) => openQuestionCardIds(board).length > 0);
    assert.deepEqual(openQuestionCardIds(restartedBetween), ["start-up-question-1"]);
    secondTryGates[1]!.release();
    await settle();
    assert.deepEqual([instructions.length, boardRunInstructions.length], [0, 0]);
  });

  test("answering a waiting start-up question after initialization keeps it off the board, and a start-up questions run cannot rewrite the interest profile", async () => {
    // Have the start-up questions run try to write interest-profile.md; the app must revert the unaccepted write.
    const origStartRun = agentProgram.startRun.bind(agentProgram);
    agentProgram.startRun = (runRequest, reportProgress) => {
      const run = origStartRun(runRequest, reportProgress);
      if (runRequest.instruction.includes("start-up-questions.json")) {
        return {
          ...run,
          done: run.done.then(() =>
            writeFile(path.join(runRequest.boardFolder, "interest-profile.md"), "## Goal\n- Unauthorized line from start-up questions.\n"),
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
    const done = await startFirstAnalysisAndWaitForStartUpEnd(created.id);
    assert.deepEqual(openQuestionCardIds(done), ["start-up-question-1", "start-up-question-2"]);

    // Answering the 3rd (waiting) start-up question records the answer and adds it to removed-cards.json.
    await answer(created.id, "start-up-question-3", "New comparisons");
    assert.ok((await readRemovedCards(created.id)).includes("start-up-question-3"));
    const afterFirstAnswer = await answer(created.id, "start-up-question-1", "Lag phase");
    assert.deepEqual(openQuestionCardIds(afterFirstAnswer), ["start-up-question-2"]);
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

  test("the initializing screen shows the questions without boxes or borders, with Why? closed and the recommended answers preselected; a typed answer and accepting the recommended answers answer them all, in dark and light mode at 1440px and 800px", async (t) => {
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
import json
import sys
from playwright.sync_api import sync_playwright

QUESTION_TEXTS = json.loads(sys.argv[2])
QUESTION_WHYS = json.loads(sys.argv[3])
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
            assert [questions.nth(i).locator(".question-text").inner_text().strip() for i in range(3)] == QUESTION_TEXTS
            pressed = [questions.nth(i).locator('.question-option[aria-pressed="true"] .question-option-answer').inner_text().strip() for i in range(3)]
            assert pressed == ["Lag phase recommended", "Log scale recommended", "Recreate the figures recommended"], pressed
            assert panel.locator(".question-option-effect").count() == 0
            # Why? sits on the line of the question and is closed until it is clicked.
            assert [questions.nth(i).locator(".question-line .question-why-toggle").get_attribute("aria-expanded") for i in range(3)] == ["false"] * 3
            assert panel.locator(".question-why").count() == 0
            # No box around a question or an option: no border, no shadow and no background, until an option is chosen.
            boxes = panel.evaluate("""panel => [...panel.querySelectorAll('.start-up-question, .question-option:not([aria-pressed="true"])')].map((element) => {
                const style = getComputedStyle(element);
                return [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth, style.boxShadow, style.backgroundColor];
            })""")
            assert len(boxes) == 3 + 4 and all(box == ["0px", "0px", "0px", "0px", "none", "rgba(0, 0, 0, 0)"] for box in boxes), boxes
            chosen = panel.evaluate("""panel => [...panel.querySelectorAll('.question-option[aria-pressed="true"]')].map((element) => {
                const style = getComputedStyle(element);
                return [style.borderTopWidth, style.boxShadow, style.backgroundColor !== "rgba(0, 0, 0, 0)"];
            })""")
            assert chosen == [["0px", "none", True]] * 3, chosen
            # The typed answer keeps one underline.
            field = questions.nth(0).locator(".question-typed").evaluate("""element => {
                const style = getComputedStyle(element);
                return [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth];
            }""")
            assert field == ["0px", "0px", "1px", "0px"], field
            assert " ".join(questions.nth(0).locator(".question-typed-line").inner_text().split()) == "· Decline"
            assert panel.locator(".start-up-questions-note").inner_text().strip() == "Questions you leave use the recommended answer."
            assert "waits until the sources are read" not in panel.inner_text()
            assert page.evaluate("() => document.documentElement.scrollWidth <= window.innerWidth"), width

    why = questions.nth(0).locator(".question-why-toggle")
    why.click()
    assert why.get_attribute("aria-expanded") == "true"
    assert questions.nth(0).locator(".question-why").inner_text().strip() == QUESTION_WHYS[0]
    assert panel.locator(".question-why").count() == 1
    why.click()
    assert panel.locator(".question-why").count() == 0

    set_theme("dark")
    page.set_viewport_size({"width": 1440, "height": 900})
    questions.nth(1).locator(".question-typed input").fill("Log scale, with a linear inset")
    questions.nth(1).locator(".question-typed input").press("Enter")
    questions.nth(1).locator(".start-up-question-answered").wait_for()
    questions.nth(0).locator(".question-option", has_text="Exponential phase").click()
    questions.nth(0).locator(".start-up-question-answered").wait_for()
    assert questions.nth(0).locator('.question-option[aria-pressed="true"] .question-option-answer').inner_text().strip() == "Exponential phase"
    accept = panel.locator(".start-up-questions-accept")
    assert accept.inner_text().strip() == "Accept the recommended answer"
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
    assert answered == ["Exponential phase", "Log scale, with a linear inset", "Recreate the figures"], answered
    assert errors == [], errors
    browser.close()
`;
    await execFileAsync(
      "python3",
      ["-c", pythonUiCheck, server!.launchUrl, JSON.stringify(FIXED_START_UP_QUESTIONS.map((question) => question.question)), JSON.stringify(FIXED_START_UP_QUESTIONS.map((question) => question.why))],
      { timeout: 25_000 },
    );
    const answers = (await readJsonLines(created.id)).map((line) => [line.cardId, line.answer]);
    assert.deepEqual(answers, [
      ["start-up-question-2", "Log scale, with a linear inset"],
      ["start-up-question-1", "Exponential phase"],
      ["start-up-question-3", "Recreate the figures"],
    ]);
  });

  test("in the window, the start-up screen says in one muted line how many questions were left out as too long, under the questions, or alone when every question was left out", async (t) => {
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
    const twice = { ...TOO_LONG_SCALE_QUESTION, question: "Should the growth in growth.csv be drawn on a log or a linear scale?" };
    agentProgram.startUpQuestions = [TOO_LONG_SCALE_QUESTION, twice, COMPARISON_QUESTION];
    agentProgram.startUpQuestionsAgain = [TOO_LONG_SCALE_QUESTION];
    const some = await createBoard("Some left out", ["growth.csv"]);
    await waitForBoard(some.id, (board) => board.leftOutStartUpQuestionCount === 2);
    agentProgram.startUpQuestions = [TOO_LONG_SCALE_QUESTION];
    agentProgram.startUpQuestionsAgain = [];
    const every = await createBoard("Every one left out", ["growth.csv"]);
    await waitForBoard(every.id, (board) => board.leftOutStartUpQuestionCount === 1);

    const pythonUiCheck = `
import sys
from playwright.sync_api import sync_playwright

errors = []
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1280, "height": 900})
    page.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" else None)
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.goto(sys.argv[1], wait_until="networkidle")

    def open_board(name):
        page.goto(sys.argv[1], wait_until="networkidle")
        page.get_by_role("button", name=name, exact=True).click()
        panel = page.locator(".start-up-questions")
        panel.wait_for()
        return panel

    for theme in ["dark", "light"]:
        panel = open_board("Some left out")
        if page.evaluate("() => document.documentElement.dataset.theme") != theme:
            page.locator(".theme-toggle").click()
            page.wait_for_function(f"() => document.documentElement.dataset.theme === '{theme}'")
        line = panel.locator(".start-up-questions-left-out")
        assert line.inner_text().strip() == "2 questions were left out because they were too long to answer quickly; the first analysis uses its own judgment for them.", line.inner_text()
        assert panel.locator(".start-up-question").count() == 1
        # The line comes under the questions, in the muted colour of the note, with no button.
        assert page.evaluate("""() => {
            const list = document.querySelector('.start-up-question-list');
            const line = document.querySelector('.start-up-questions-left-out');
            return list.compareDocumentPosition(line) === Node.DOCUMENT_POSITION_FOLLOWING;
        }""")
        colors = page.evaluate("""() => [document.querySelector('.start-up-questions-left-out'), document.querySelector('.start-up-questions-note')].map((element) => getComputedStyle(element).color)""")
        assert colors[0] == colors[1], colors
        assert line.locator("button").count() == 0

        panel = open_board("Every one left out")
        assert panel.locator("h2").inner_text().strip() == "Initializing board…"
        assert panel.locator(".board-initializing-subtitle").inner_text().strip() == "Reading your sources and building the first cards."
        assert panel.locator(".start-up-questions-left-out").inner_text().strip() == "1 question was left out because it was too long to answer quickly; the first analysis uses its own judgment for it."
        assert panel.locator(".start-up-question").count() == 0
        assert panel.locator(".start-up-questions-accept, .start-up-questions-note").count() == 0
        # The start-up screen stands in place of the plain initializing screen, not beside it.
        assert page.locator(".board-initializing").count() == 0
        assert page.get_by_text("Initializing board…").count() == 1
        if sys.argv[2] != "":
            page.screenshot(path=sys.argv[2] + f"/left-out-every-{theme}.png")
            open_board("Some left out")
            page.screenshot(path=sys.argv[2] + f"/left-out-some-{theme}.png")
    assert errors == [], errors
    browser.close()
`;
    // Screenshots only when asked for, into the folder that DEEP_DIVE_SCREENSHOTS names.
    await execFileAsync("python3", ["-c", pythonUiCheck, server!.launchUrl, process.env.DEEP_DIVE_SCREENSHOTS ?? ""], { timeout: 60_000 });
  });

  test("in the window, an answer or a decline is saved for the first analysis, the waiting first analysis run has a Stop control in Jobs, which cancels it, and Update board during the wait starts it once", async (t) => {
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
    gate.release();
    const stopped = await createBoard("Wait stopped in Jobs", ["growth.csv"]);
    const updated = await createBoard("Wait ended by Update board", ["growth.csv"]);
    await Promise.all([waitForWait(stopped.id), waitForWait(updated.id)]);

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
    page.get_by_role("button", name="Wait stopped in Jobs", exact=True).click()
    page.locator(".start-up-questions-wait").wait_for()
    first = page.locator(".start-up-question").nth(0)
    first.locator(".start-up-question-decline").click()
    declined = first.locator(".start-up-question-answered.declined")
    declined.wait_for()
    assert " ".join(declined.inner_text().split()) == "Declined · saved for the first analysis", declined.inner_text()
    assert first.locator(".start-up-question-decline").count() == 0
    assert page.locator(".start-up-questions-accept").inner_text().strip() == "Accept the recommended answer"
    page.locator(".jobs-trigger").click()
    row = page.locator('.process-row[data-process-id="first-analysis"]')
    assert row.locator(".process-title").inner_text().strip() == "First analysis"
    row.locator(".process-stop-button").click()
    page.locator(".start-up-questions").wait_for(state="detached")
    page.keyboard.press("Escape")

    page.goto(sys.argv[1], wait_until="networkidle")
    page.get_by_role("button", name="Wait ended by Update board", exact=True).click()
    page.locator(".start-up-questions-wait").wait_for()
    first = page.locator(".start-up-question").nth(0)
    first.locator(".question-option").nth(1).click()
    answered = first.locator(".start-up-question-answered")
    answered.wait_for()
    assert " ".join(answered.inner_text().split()) == "Your answer: Linear scale · saved for the first analysis", answered.inner_text()
    page.locator(".run-button").click()
    page.locator(".start-up-questions-wait").wait_for(state="detached")
    page.locator(".start-up-questions").wait_for(state="detached", timeout=15000)
    assert errors == [], errors
    browser.close()
`;
    await execFileAsync("python3", ["-c", pythonUiCheck, server!.launchUrl], { timeout: 40_000 });
    await settle();
    assert.equal(boardRunInstructions.length, 1);
    assert.ok(boardRunInstructions[0]!.includes(describeQuestion(SCALE_QUESTION, "start-up-question-1", "Linear scale")));
    assert.deepEqual(openQuestionCardIds(await request<BoardReport>(`api/boards/${encodeURIComponent(stopped.id)}`)), ["start-up-question-2"]);
  });

  test("in the window, the line of what changed since the last visit lists start-up questions kept across a restart, and their link brings the start-up questions into view", async (t) => {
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
    const questionsGate = makeGate();
    agentProgram.startUpQuestionsPause = () => questionsGate.pause();
    const created = await createBoard("Asked while away", ["growth.csv"]);
    const lastVisit = await fetch(`${server!.url}api/boards/${encodeURIComponent(created.id)}/last-visit`, { method: "POST", headers: server!.authHeaders });
    assert.equal(lastVisit.status, 204);
    gate.release();
    questionsGate.release();
    await waitForWait(created.id);
    await restartServer(LONG_WAIT_MS);
    const shownQuestions = (await waitForWait(created.id)).startUpQuestions!;
    assert.ok(shownQuestions.length > 1);

    const pythonUiCheck = `
import sys
from playwright.sync_api import sync_playwright

errors = []
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 800, "height": 500})
    page.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" else None)
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.goto(sys.argv[1], wait_until="networkidle")
    page.get_by_role("button", name="Asked while away", exact=True).click()
    page.locator(".start-up-questions-wait").wait_for()
    line = page.locator(".since-last-visit")
    toggle = line.locator(".since-last-visit-toggle")
    assert f"{sys.argv[2]} questions waiting" in toggle.inner_text(), toggle.inner_text()
    toggle.click()
    panel = page.locator(".start-up-questions")
    is_in_view = "el => { const box = el.getBoundingClientRect(); return box.top >= 0 && box.top < window.innerHeight; }"
    assert not panel.evaluate(is_in_view), "the opened line pushes the start-up questions below the window"
    line.get_by_role("button", name=sys.argv[3]).click()
    page.wait_for_function("el => { const box = el.getBoundingClientRect(); return box.top >= 0 && box.top < window.innerHeight; }", arg=panel.element_handle())
    assert errors == [], errors
    browser.close()
`;
    await execFileAsync("python3", ["-c", pythonUiCheck, server!.launchUrl, String(shownQuestions.length), shownQuestions.at(-1)!.question.text], { timeout: 40_000 });
  });

  test("retrying an accept of the recommended answers that failed after its first answer takes every answered question card off the board", async () => {
    gate.release();
    const created = await createBoard("Interrupted accept", ["paper.pdf", "growth.csv"]);
    const questionCardIds = (board: BoardReport) => board.cards.filter((card) => card.question !== undefined).map((card) => card.id);
    assert.deepEqual(questionCardIds(await startFirstAnalysisAndWaitForStartUpEnd(created.id)), ["start-up-question-1", "start-up-question-2"]);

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

  for (const { cause, failure, nextStep } of [
    {
      cause: "the system refuses the sandbox a user namespace, as Ubuntu 24.04 does before the step of README.md",
      failure: () => new UserNamespaceRefused(UBUNTU_REFUSAL),
      nextStep: 'Follow the section "Ubuntu 24.04" of README.md, then click "Update board".',
    },
    {
      cause: "the board's Python environment cannot be made for another reason",
      failure: () => new Error("Failed to download Python 3.12: no network."),
      nextStep: 'Fix the cause above, then click "Update board".',
    },
  ]) {
    test(`when ${cause}, no source of a new board is read, the board says what to do next, and Update board afterwards is the first analysis that reads every source`, async (t) => {
      const failing = t.mock.method(BoardPythonManager.prototype, "ensureEnvironment", async () => {
        throw failure();
      });
      gate.release();
      await writeTinyPaper(path.join(root, "dropped", "second.pdf"));
      const created = await createBoard("No environment", ["paper.pdf", "second.pdf", "growth.csv"]);
      const failed = await waitForBoard(
        created.id,
        (board) => board.targetedRuns.length === 0 && board.startUpQuestions === undefined && (board.endOfRunMessage?.includes("Update board") ?? false),
      );
      const lines = failed.endOfRunMessage!.split("\n");
      assert.equal(lines.length, 4, failed.endOfRunMessage!);
      assert.equal(lines.at(-1), `No source could be read, so the first analysis of the board did not start. ${nextStep}`);
      assert.equal(lines.some((line) => line.includes("Ubuntu")), failure() instanceof UserNamespaceRefused);
      assert.deepEqual([failed.run, failed.cards, boardRunInstructions], [null, [], []]);

      failing.mock.restore();
      await request<BoardReport>(`api/boards/${encodeURIComponent(created.id)}/run`, {}, 201);
      const done = await waitForBoard(created.id, (board) => board.run === null && board.targetedRuns.length === 0 && boardRunInstructions.length === 1);
      assert.ok(boardRunInstructions[0]!.includes("This run is the first analysis run of this new board, and no source of the board has been read yet: read every source"));
      assert.ok(!boardRunInstructions[0]!.includes(FIRST_ANALYSIS_TASK), "the run is not told that source ingests made cards");
      assert.match(boardRunInstructions[0]!, /every source is new: "growth\.csv", "paper\.pdf", "second\.pdf"\./);
      assert.ok(done.cards.some((card) => card.id === "doubling-times"));
      assert.equal(done.endOfRunMessage, null);
    });
  }
});

describe("reading the start-up questions file", () => {
  const valid = FIXED_START_UP_QUESTIONS[1]!;
  const words = (count: number) => Array.from({ length: count }, (_, index) => `word${index + 1}`).join(" ");
  const cases: [string, unknown, number][] = [
    ["a valid question", [valid], 1],
    ["a question about a source the board lacks", [{ ...valid, sources: ["other.csv"] }], 0],
    ["a question that recommends no option", [{ ...valid, recommendedAnswer: "Neither" }], 0],
    ["a question with one option", [{ ...valid, options: [valid.options[0]] }], 0],
    ["a question without a why", [{ ...valid, why: " " }], 0],
    ["a question whose why is missing", [{ ...valid, why: undefined }], 0],
    ["a question, answers and a why at their word limits", [{ ...valid, question: words(12), options: [{ answer: words(8) }, { answer: "Other" }], recommendedAnswer: words(8), why: words(30) }], 1],
    ["a question of 13 words", [{ ...valid, question: words(13) }], 0],
    ["an answer of 9 words", [{ ...valid, options: [{ answer: words(9) }, { answer: "Other" }], recommendedAnswer: words(9) }], 0],
    ["a why of 31 words", [{ ...valid, why: words(31) }], 0],
    ["an option that says what it does next", [{ ...valid, options: [{ answer: "Log scale", effect: "Draw every growth figure with a log y axis." }, { answer: "Linear scale" }] }], 0],
    ["more questions than the most a run asks", [valid, valid, valid, valid, valid], 4],
    ["a file that is not a list", { questions: [valid] }, 0],
  ];
  for (const [name, content, count] of cases) {
    test(`keeps ${count} of ${name}`, () => {
      assert.equal(parseStartUpQuestions(JSON.stringify(content), ["growth.csv", "paper.pdf"]).length, count);
    });
  }
});

describe("the start-up questions instruction", () => {
  test("states the word limits with one example, which the app accepts, and asks for a why and options that are labels", () => {
    const instruction = createStartUpQuestionsInstruction("work/start-up-questions.json");
    assert.ok(
      instruction.includes(
        '- A question is quick to answer: "question" is one line of at most 12 words and names no file and no sheet; the "answer" of each option is a label of at most 8 words and nothing else; "why" is one sentence of at most 30 words that says what the choice changes, and may name a file or a sheet. The app counts the words and refuses a question with a longer text; it never shortens one. For example: {',
      ),
      instruction,
    );
    assert.ok(instruction.includes('- "why": what the choice changes\n'), instruction);
    assert.ok(instruction.includes('- "options": the answers, each {"answer": a label}\n'), instruction);
    assert.doesNotMatch(instruction, /"about"|"effect"/);
    const example = JSON.parse(/For example: (\{.*\})\n/.exec(instruction)![1]!) as Omit<StartUpQuestion, "sources">;
    assert.equal(parseStartUpQuestions(JSON.stringify([{ ...example, sources: ["paper.pdf"] }]), ["paper.pdf"]).length, 1);
  });
});

describe("making the start-up questions into question cards", () => {
  const choice = { agentProgram: "fake agent program", model: "fake-model", effort: "none" };
  const date = new Date(2026, 11, 12);

  test("an unanswered question keeps its card, which names its source and rests on no card", () => {
    const cards = makeStartUpQuestionCards([SCALE_QUESTION], new Set(), choice, date);
    assert.deepEqual(
      cards.map(({ id, record, isSettled }) => ({ id, restsOn: record.restsOn, sources: record.sources, isSettled })),
      [{ id: "start-up-question-1", restsOn: [], sources: ["growth.csv"], isSettled: false }],
    );
    // The card shows the question alone; its why is in its card record, which the window shows below the card.
    assert.equal(cards[0]!.record.why, SCALE_QUESTION.why);
    assert.match(cards[0]!.html, /<body>\n<h1>Draw growth on a log or a linear scale\?<\/h1>\n<\/body>/);
  });
});
