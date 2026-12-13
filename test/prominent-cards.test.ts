// Tests of the choice of prominent cards: the new result cards that runs make are candidates, the run that sees the
// whole board chooses at most three of them, the app checks the choice, and the others go under More results.

import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AgentRun, RunRequest } from "../src/agent-programs/agent-program.ts";
import { FakeAgentProgram, type FakeCard } from "../src/agent-programs/fake-agent-program.ts";
import { CANDIDATE_CARDS_FILE, ensureAppBoardStateInitialized, INTERACTION_LOG_FILE, RUN_LOGS_FOLDER } from "../src/server/board-store.ts";
import { CARD_STYLE } from "../src/server/figure-style.ts";
import { pinUvDownload } from "../src/server/python-environment.ts";
import { TARGETED_RUN_INSTRUCTION_HEADER, type TargetedRunInstructionOptions } from "../src/server/run-instruction.ts";
import { startServer, type RunningServer } from "../src/server/server.ts";
import type { BoardReport } from "../src/shared/api.ts";
import { writeTinyPaper } from "./tiny-paper.ts";

const STAND_IN_UV_FOLDER = fileURLToPath(new URL("stand-in-uv", import.meta.url));
const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const SOURCE_CARD_COUNTS = { "paper-a.pdf": 3, "paper-b.pdf": 3, "paper-c.pdf": 2 };

/** An extracted card of page 1 of `source`, which passes the card checker. */
function makeExtractedCard(id: string, source: string, figure: string): FakeCard {
  return {
    id,
    html: `<!doctype html><html><head><meta charset="utf-8"><meta name="card-width" content="1"><style>${CARD_STYLE}</style></head><body><div class="figure"><img src="${TINY_PNG_DATA_URL}" alt="${figure}"></div><h1>${figure} of ${source}</h1><p>A figure of ${source}.</p></body></html>`,
    record: {
      kind: "extracted",
      agentProgram: "fake agent program",
      model: "fake-model",
      date: "2026-12-12",
      source,
      page: 1,
      figure,
      answers: `What does ${figure} of ${source} show?`,
    },
  };
}

/** An insight card that rests on the cards `restsOn` and passes the card checker. */
function makeInsightCard(id: string, restsOn: string[]): FakeCard {
  return {
    id,
    html: `<!doctype html><html><head><meta charset="utf-8"><meta name="card-width" content="1"><style>${CARD_STYLE}</style></head><body><svg></svg><h1>Insight ${id}</h1><p>What follows from ${restsOn.join(" and ")}.</p></body></html>`,
    record: { kind: "insight", agentProgram: "fake agent program", model: "fake-model", date: "2026-12-12", followUpQuestion: "Why?", restsOn, reasoning: "Because." },
  };
}

/** A fake agent program whose source ingests write SOURCE_CARD_COUNTS cards under their run's card id prefix, and that can hold its board runs and its prompts. */
class ChoosingAgent extends FakeAgentProgram {
  readonly boardRunInstructions: string[] = [];
  boardRunGate: { started: () => void; release: Promise<void> } | undefined;
  private readonly pauses: { next: () => Promise<void> };

  constructor() {
    const pauses = { next: async () => {} };
    super([], () => pauses.next());
    this.pauses = pauses;
  }

  /** Holds the run that writes the card record `recordPath` at its first pause after writing it, until `release` is called. */
  holdAfterWriting(recordPath: string): { held: Promise<void>; release: () => void } {
    let held!: () => void;
    let release!: () => void;
    const heldPromise = new Promise<void>((resolve) => (held = resolve));
    const releasePromise = new Promise<void>((resolve) => (release = resolve));
    this.pauses.next = async () => {
      if (!(await access(recordPath).then(() => true, () => false))) return;
      this.pauses.next = async () => {};
      held();
      await releasePromise;
    };
    return { held: heldPromise, release };
  }

  /** Holds the run that comes next to a pause, such as a prompt before it writes its cards, until `release` is called. */
  holdAtNextPause(): { held: Promise<void>; release: () => void } {
    let held!: () => void;
    let release!: () => void;
    const heldPromise = new Promise<void>((resolve) => (held = resolve));
    const releasePromise = new Promise<void>((resolve) => (release = resolve));
    this.pauses.next = async () => {
      this.pauses.next = async () => {};
      held();
      await releasePromise;
    };
    return { held: heldPromise, release };
  }

  /** Holds the next board run once it has started, until `release` is called. */
  holdBoardRun(): { started: Promise<void>; release: () => void } {
    let started!: () => void;
    let release!: () => void;
    const startedPromise = new Promise<void>((resolve) => (started = resolve));
    const releasePromise = new Promise<void>((resolve) => (release = resolve));
    this.boardRunGate = { started, release: releasePromise };
    return { started: startedPromise, release };
  }

  override startRun(request: RunRequest, reportProgress: (message: string) => void): AgentRun {
    const task = parseTargetedTask(request.instruction);
    if (task?.kind === "source-ingest") {
      const count = SOURCE_CARD_COUNTS[task.sourceName as keyof typeof SOURCE_CARD_COUNTS];
      this.sourceIngestCards[task.sourceName] = Array.from({ length: count }, (_, index) =>
        makeExtractedCard(`${task.cardIdPrefix}fig-${index + 1}`, task.sourceName, `Figure ${index + 1}`),
      );
    }
    const isBoardRun = task === undefined && request.instruction.startsWith("You are filling a board");
    const gate = isBoardRun ? this.boardRunGate : undefined;
    if (isBoardRun) this.boardRunInstructions.push(request.instruction);
    if (gate === undefined) return super.startRun(request, reportProgress);
    this.boardRunGate = undefined;
    gate.started();
    const done = gate.release.then(() => super.startRun(request, reportProgress).done);
    return { done, stop: async () => {} };
  }
}

function parseTargetedTask(instruction: string): TargetedRunInstructionOptions | undefined {
  if (!instruction.startsWith(TARGETED_RUN_INSTRUCTION_HEADER)) return undefined;
  const match = /# Targeted task \(JSON\)\n```json\n([\s\S]*?)\n```/.exec(instruction);
  return match?.[1] === undefined ? undefined : (JSON.parse(match[1]) as TargetedRunInstructionOptions);
}

async function* readBoardEvents(server: RunningServer, boardId: string): AsyncGenerator<BoardReport> {
  const response = await fetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/events`, { headers: server.authHeaders });
  assert.ok(response.ok && response.body);
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    for (let end = buffer.indexOf("\n\n"); end !== -1; end = buffer.indexOf("\n\n")) {
      yield JSON.parse(buffer.slice("data: ".length, end)) as BoardReport;
      buffer = buffer.slice(end + 2);
    }
  }
}

async function waitForBoard(server: RunningServer, boardId: string, predicate: (board: BoardReport) => boolean): Promise<BoardReport> {
  const events = readBoardEvents(server, boardId);
  try {
    for (let next = await events.next(); !next.done; next = await events.next()) {
      if (predicate(next.value)) return next.value;
    }
    throw new Error("The stream of board events ended before the board reached the awaited state.");
  } finally {
    await events.return(undefined);
  }
}

const isIdle = (board: BoardReport) => board.run === null && board.targetedRuns.length === 0 && board.activeProcesses.length === 0;
const onBoard = (board: BoardReport) => board.cards.filter((card) => card.moreResults === undefined).map((card) => card.id);
const inMoreResults = (board: BoardReport) => board.cards.filter((card) => card.moreResults !== undefined);

describe("the choice of prominent cards", () => {
  let root: string;
  let boardsFolder: string;
  let dataFolder: string;
  let incomingFolder: string;
  let server: RunningServer | undefined;
  let agent: ChoosingAgent;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "deep-dive-prominent-cards-"));
    boardsFolder = path.join(root, "boards");
    dataFolder = path.join(root, "data");
    incomingFolder = path.join(root, "incoming");
    const rendererFolder = path.join(root, "renderer");
    await Promise.all([boardsFolder, dataFolder, incomingFolder, rendererFolder].map((folder) => mkdir(folder, { recursive: true })));
    await writeFile(path.join(rendererFolder, "index.html"), "<!doctype html><html><head></head><body></body></html>");
    await Promise.all(Object.keys(SOURCE_CARD_COUNTS).map((source) => writeTinyPaper(path.join(incomingFolder, source))));
    agent = new ChoosingAgent();
    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder,
      agentPrograms: [agent],
      cardCheckIntervalMs: 20,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    await rm(root, { recursive: true, force: true });
  });

  /** Makes a board of the three related papers and returns it once its source ingests have ended and its first analysis run is held. */
  async function createBoardWithHeldFirstAnalysis(): Promise<{ boardId: string; release: () => void }> {
    const hold = agent.holdBoardRun();
    const response = await fetch(`${server!.url}api/boards`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...server!.authHeaders },
      body: JSON.stringify({
        name: "Three related papers",
        sourcePaths: Object.keys(SOURCE_CARD_COUNTS).map((source) => path.join(incomingFolder, source)),
        interestLine: "Compare the growth of the strains across the papers.",
      }),
    });
    assert.equal(response.status, 201);
    const boardId = ((await response.json()) as BoardReport).id;
    await hold.started;
    return { boardId, release: hold.release };
  }

  async function postCardAction(boardId: string, cardId: string, action: string): Promise<BoardReport> {
    const response = await fetch(`${server!.url}api/boards/${encodeURIComponent(boardId)}/cards/${encodeURIComponent(cardId)}/actions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...server!.authHeaders },
      body: JSON.stringify({ action }),
    });
    assert.equal(response.status, 200);
    return (await response.json()) as BoardReport;
  }

  /** Returns the values of `field` in the lines of the board's run logs that have it. */
  async function readRunLogField(boardId: string, field: string): Promise<string[]> {
    const logsFolder = path.join(boardsFolder, boardId, RUN_LOGS_FOLDER);
    const lines = (await Promise.all((await readdir(logsFolder)).map((name) => readFile(path.join(logsFolder, name), "utf8")))).flatMap((text) => text.split("\n"));
    return lines.filter((line) => line.includes(`"${field}"`)).map((line) => (JSON.parse(line) as Record<string, string>)[field]!);
  }

  const readRefusedChoices = (boardId: string) => readRunLogField(boardId, "refusedChoice");

  async function readBoardReport(boardId: string): Promise<BoardReport> {
    const response = await fetch(`${server!.url}api/boards/${encodeURIComponent(boardId)}`, { headers: server!.authHeaders });
    return (await response.json()) as BoardReport;
  }

  test("three sources whose ingests write eight cards: the first analysis run is told all eight, chooses three, and the other five go under More results with their sources", async () => {
    const { boardId, release } = await createBoardWithHeldFirstAnalysis();
    const candidates = (await readBoardReport(boardId)).cards.map((card) => card.id);
    assert.equal(candidates.length, 8, "the source ingests show what they read before the choice");
    for (const cardId of candidates) assert.ok(agent.boardRunInstructions[0]!.includes(JSON.stringify(cardId)), `the first analysis run is told the candidate ${cardId}`);
    const chosen = [candidates[7]!, candidates[0]!, candidates[3]!];
    agent.prominentCards = { prominent: chosen };
    release();
    const board = await waitForBoard(server!, boardId, isIdle);
    assert.deepEqual(onBoard(board).sort(), [...chosen].sort());
    const more = inMoreResults(board);
    assert.equal(more.length, 5);
    for (const card of more) {
      assert.equal(card.moreResults!.sources.length, 1);
      assert.match(card.moreResults!.sources[0]!, /^paper-[abc]\.pdf$/);
      assert.equal(card.isNew, true, "a card under More results stays New, so the count of new ones there tells the user");
    }
    assert.deepEqual(await readRefusedChoices(boardId), []);
  });

  test("a choice of zero puts every candidate under More results, and moving one up shows it on the board, logs it and tells the next run", async () => {
    const { boardId, release } = await createBoardWithHeldFirstAnalysis();
    agent.prominentCards = { prominent: [] };
    release();
    const board = await waitForBoard(server!, boardId, isIdle);
    assert.deepEqual(onBoard(board), []);
    assert.equal(inMoreResults(board).length, 8);

    const movedUp = inMoreResults(board)[2]!.id;
    const afterMove = await postCardAction(boardId, movedUp, "show-on-board");
    assert.deepEqual(onBoard(afterMove), [movedUp]);
    assert.equal(inMoreResults(afterMove).length, 7);
    const logLines = (await readFile(path.join(boardsFolder, boardId, INTERACTION_LOG_FILE), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(
      logLines.filter((line) => line.action === "show-on-board").map((line) => line.cardId),
      [movedUp],
    );

    // A card on the board is not under More results, so moving it up again changes nothing.
    const again = await postCardAction(boardId, movedUp, "show-on-board");
    assert.deepEqual(onBoard(again), [movedUp]);

    // A card the user sends to the end leaves More results for the end of the board.
    const sentToEnd = inMoreResults(again)[0]!.id;
    const sendResponse = await fetch(`${server!.url}api/boards/${encodeURIComponent(boardId)}/cards/${encodeURIComponent(sentToEnd)}/send-to-end`, {
      method: "POST",
      headers: server!.authHeaders,
    });
    assert.equal(sendResponse.status, 200);
    const afterSend = (await sendResponse.json()) as BoardReport;
    assert.deepEqual(onBoard(afterSend), [movedUp, sentToEnd]);

    agent.prominentCards = undefined;
    const runResponse = await fetch(`${server!.url}api/boards/${encodeURIComponent(boardId)}/run`, { method: "POST", headers: server!.authHeaders });
    assert.equal(runResponse.status, 201);
    const afterRun = await waitForBoard(server!, boardId, (next) => isIdle(next) && agent.boardRunInstructions.length === 2);
    const instruction = agent.boardRunInstructions[1]!;
    assert.match(instruction, /"show-on-board": the user moved the card "cardId" onto the board, either from More results, where it interests the user, as a thumbs up says, or back from Set aside/);
    assert.match(instruction, /"show-on-board": the same as "thumbs-up" when the user moved the card from More results; nothing when the user brought it back from Set aside/, "the interest profile learns from it as from a thumbs up only from More results");
    assert.deepEqual(onBoard(afterRun), [movedUp, sentToEnd], "a later run that makes no choice moves no card");
    assert.equal(inMoreResults(afterRun).length, 6);
  });

  test("a choice that names a card that is not a candidate, or names more than three, is ignored with its reason in the run's log, and the cards stay on the board", async () => {
    const { boardId, release } = await createBoardWithHeldFirstAnalysis();
    const candidates = (await readBoardReport(boardId)).cards.map((card) => card.id);
    agent.prominentCards = { prominent: [candidates[0], "no-such-card"] };
    release();
    const board = await waitForBoard(server!, boardId, isIdle);
    assert.deepEqual(onBoard(board).sort(), [...candidates].sort());
    assert.deepEqual(await readRefusedChoices(boardId), [
      'The choice of prominent cards was ignored, and the new cards stay on the board: it names "no-such-card", which is not a new candidate card that passed the card checker.',
    ]);
    const candidateCards = JSON.parse(await readFile(path.join(await ensureAppBoardStateInitialized(path.join(boardsFolder, boardId), dataFolder), CANDIDATE_CARDS_FILE), "utf8")) as { waiting: string[] };
    assert.deepEqual(candidateCards.waiting, [], "the ignored choice leaves no candidate waiting, so no later choice moves them");

    // A later card and a choice of four: over the limit of three.
    const extraHtml = `<!doctype html><html><head><meta charset="utf-8"><meta name="card-width" content="1"><style>${CARD_STYLE}</style></head><body><div class="figure"><img src="${TINY_PNG_DATA_URL}" alt="Table 1"></div><h1>Table 1</h1><p>A table.</p></body></html>`;
    agent.cards = ["t-1", "t-2", "t-3", "t-4"].map((id) => ({ ...makeExtractedCard(id, "paper-a.pdf", `Table ${id}`), html: extraHtml }));
    agent.prominentCards = { prominent: ["t-1", "t-2", "t-3", "t-4"] };
    await fetch(`${server!.url}api/boards/${encodeURIComponent(boardId)}/run`, { method: "POST", headers: server!.authHeaders });
    const afterRun = await waitForBoard(server!, boardId, (next) => isIdle(next) && next.cards.length === 12);
    assert.equal(inMoreResults(afterRun).length, 0);
    assert.equal((await readRefusedChoices(boardId))[1], "The choice of prominent cards was ignored, and the new cards stay on the board: it names 4 cards, more than the limit of 3.");
  });

  test("a choice that would move a card the user pinned while the choosing run worked is ignored", async () => {
    const { boardId, release } = await createBoardWithHeldFirstAnalysis();
    const candidates = (await readBoardReport(boardId)).cards.map((card) => card.id);
    await postCardAction(boardId, candidates[1]!, "pin");
    agent.prominentCards = { prominent: [candidates[1], candidates[2]] };
    release();
    const board = await waitForBoard(server!, boardId, isIdle);
    assert.equal(inMoreResults(board).length, 0, "the ignored choice moves no card");
    assert.equal(board.cards[0]!.id, candidates[1], "the pinned card stays pinned at the top");
    assert.deepEqual(await readRefusedChoices(boardId), [
      `The choice of prominent cards was ignored, and the new cards stay on the board: it names the card ${JSON.stringify(candidates[1])}, which the user pinned.`,
    ]);
  });

  test("a candidate the user gives a thumbs up while the choosing run works stays on the board when the choice leaves it out", async () => {
    const { boardId, release } = await createBoardWithHeldFirstAnalysis();
    const candidates = (await readBoardReport(boardId)).cards.map((card) => card.id);
    await postCardAction(boardId, candidates[4]!, "thumbs-up");
    agent.prominentCards = { prominent: [] };
    release();
    const board = await waitForBoard(server!, boardId, isIdle);
    assert.deepEqual(onBoard(board), [candidates[4]]);
    assert.equal(inMoreResults(board).length, 7);
    const afterWithdraw = await postCardAction(boardId, candidates[4]!, "withdraw-thumbs-up");
    assert.deepEqual(onBoard(afterWithdraw), [candidates[4]], "the card does not move under More results later");
  });

  test("a prompt that asks for several things may get one prominent card per part, quoted from the prompt", async () => {
    const { boardId, release } = await createBoardWithHeldFirstAnalysis();
    agent.prominentCards = { prominent: [] };
    release();
    await waitForBoard(server!, boardId, isIdle);

    const sendPrompt = async (text: string) => {
      const response = await fetch(`${server!.url}api/boards/${encodeURIComponent(boardId)}/prompts`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...server!.authHeaders },
        body: JSON.stringify({ text }),
      });
      assert.equal(response.status, 201);
    };
    const prompt = "Show Figure 1 of paper A, Figure 1 of paper B, Figure 1 of paper C and Table 1 of paper A";
    agent.promptCards = ["p-a", "p-b", "p-c", "p-t", "p-extra"].map((id) => makeExtractedCard(id, "paper-a.pdf", `Prompt ${id}`));
    agent.prominentCards = {
      prominent: ["p-a", "p-b", "p-c", "p-t"],
      promptParts: ["Figure 1 of paper A", "Figure 1 of paper B", "Figure 1 of paper C", "Table 1 of paper A"],
    };
    await sendPrompt(prompt);
    const afterParts = await waitForBoard(server!, boardId, (next) => isIdle(next) && next.cards.some((card) => card.id === "p-extra"));
    for (const cardId of ["p-a", "p-b", "p-c", "p-t"]) assert.ok(onBoard(afterParts).includes(cardId), `${cardId} is prominent`);
    assert.ok(inMoreResults(afterParts).some((card) => card.id === "p-extra"), "the card the prompt run did not choose goes under More results");
    assert.deepEqual(await readRefusedChoices(boardId), []);

    agent.promptCards = ["q-1", "q-2", "q-3", "q-4"].map((id) => makeExtractedCard(id, "paper-b.pdf", `Prompt ${id}`));
    agent.prominentCards = { prominent: ["q-1", "q-2", "q-3", "q-4"], promptParts: ["Figure 1 of paper A", "a part the prompt does not hold"] };
    await sendPrompt("Show Figure 1 of paper A");
    const afterRefused = await waitForBoard(server!, boardId, (next) => isIdle(next) && next.cards.some((card) => card.id === "q-4"));
    for (const cardId of ["q-1", "q-2", "q-3", "q-4"]) assert.ok(onBoard(afterRefused).includes(cardId), `${cardId} stays on the board`);
    assert.equal(
      (await readRefusedChoices(boardId)).at(-1),
      'The choice of prominent cards was ignored, and the new cards stay on the board: the part "a part the prompt does not hold" is not in the prompt.',
    );
  });

  test("a card under More results shows the sources that the cards it rests on lead to, through other insight cards, and a panel the user added as such", async () => {
    const { boardId, release } = await createBoardWithHeldFirstAnalysis();
    agent.prominentCards = { prominent: [] };
    release();
    await waitForBoard(server!, boardId, isIdle);
    const added = await fetch(`${server!.url}api/boards/${encodeURIComponent(boardId)}/cards`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...server!.authHeaders },
      body: JSON.stringify({ title: "Bench notes", note: "Strain C grew slowly." }),
    });
    assert.equal(added.status, 201);
    const userCardId = ((await added.json()) as BoardReport).cards[0]!.id;

    agent.promptCards = [
      makeExtractedCard("p-base", "paper-b.pdf", "Figure 4"),
      makeInsightCard("p-mid", ["p-base"]),
      makeInsightCard("p-top", ["p-mid"]),
      makeInsightCard("p-panel", [userCardId]),
    ];
    agent.prominentCards = { prominent: ["p-base", "p-mid"] };
    await sendPrompt(boardId, "What follows from Figure 4 of paper B and my notes?");
    const board = await waitForBoard(server!, boardId, (next) => isIdle(next) && next.cards.some((card) => card.id === "p-panel"));
    const sourcesOf = (cardId: string) => board.cards.find((card) => card.id === cardId)?.moreResults?.sources;
    assert.deepEqual(sourcesOf("p-top"), ["paper-b.pdf"]);
    assert.deepEqual(sourcesOf("p-panel"), ["Your panel"]);
  });

  async function sendPrompt(boardId: string, text: string): Promise<void> {
    const response = await fetch(`${server!.url}api/boards/${encodeURIComponent(boardId)}/prompts`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...server!.authHeaders },
      body: JSON.stringify({ text }),
    });
    assert.equal(response.status, 201);
  }

  async function startBoardRun(boardId: string): Promise<void> {
    const response = await fetch(`${server!.url}api/boards/${encodeURIComponent(boardId)}/run`, { method: "POST", headers: server!.authHeaders });
    assert.equal(response.status, 201);
  }

  test("a card a prompt made while a board run worked takes the place the prompt chose, whether the board run or the prompt ends first", async () => {
    const { boardId, release } = await createBoardWithHeldFirstAnalysis();
    agent.prominentCards = { prominent: [] };
    release();
    await waitForBoard(server!, boardId, isIdle);
    const recordPath = (cardId: string) => path.join(boardsFolder, boardId, "cards", `${cardId}.json`);

    // The board run ends first, while the prompt's card is already on the board, and leaves that card out of its choice.
    let boardRun = agent.holdBoardRun();
    await startBoardRun(boardId);
    await boardRun.started;
    const prompt = agent.holdAfterWriting(recordPath("prompt-card-a"));
    agent.promptCards = [makeExtractedCard("prompt-card-a", "paper-a.pdf", "Figure 7")];
    agent.prominentCards = { prominent: ["prompt-card-a"] };
    await sendPrompt(boardId, "Show Figure 7 of paper A");
    await prompt.held;
    agent.prominentCards = { prominent: [] };
    boardRun.release();
    await waitForBoard(server!, boardId, (next) => next.run === null);
    prompt.release();
    const afterBoardRunFirst = await waitForBoard(server!, boardId, isIdle);
    assert.ok(onBoard(afterBoardRunFirst).includes("prompt-card-a"), "the prompt's choice puts its card on the board");

    // The prompt ends first.
    boardRun = agent.holdBoardRun();
    await startBoardRun(boardId);
    await boardRun.started;
    agent.promptCards = [makeExtractedCard("prompt-card-b", "paper-b.pdf", "Figure 7")];
    agent.prominentCards = { prominent: ["prompt-card-b"] };
    await sendPrompt(boardId, "Show Figure 7 of paper B");
    await waitForBoard(server!, boardId, (next) => next.targetedRuns.length === 0 && next.cards.some((card) => card.id === "prompt-card-b"));
    agent.prominentCards = { prominent: [] };
    boardRun.release();
    const afterPromptFirst = await waitForBoard(server!, boardId, (next) => isIdle(next) && agent.boardRunInstructions.length === 3);
    assert.ok(onBoard(afterPromptFirst).includes("prompt-card-b"), "the board run does not choose among the prompt's cards");
    assert.ok(onBoard(afterPromptFirst).includes("prompt-card-a"));
    assert.deepEqual(await readRefusedChoices(boardId), []);
  });

  test("a board run that ends while a prompt has written its card but not reported it neither counts the card as its own nor puts it under More results", async () => {
    const { boardId, release } = await createBoardWithHeldFirstAnalysis();
    agent.prominentCards = { prominent: [] };
    release();
    await waitForBoard(server!, boardId, isIdle);

    const boardRun = agent.holdBoardRun();
    await startBoardRun(boardId);
    await boardRun.started;
    // The prompt's card carries the prefix of the prompt's run, which is known once the prompt has started.
    const promptCards: FakeCard[] = [];
    agent.promptCards = promptCards;
    agent.prominentCards = { prominent: [] };
    const beforeWriting = agent.holdAtNextPause();
    await sendPrompt(boardId, "Show Figure 7 of paper A");
    await beforeWriting.held;
    const runId = (await readBoardReport(boardId)).targetedRuns[0]!.id;
    const cardId = `p-${runId.replace(/^tr-/, "").slice(0, 6)}-figure-7`;
    promptCards.push(makeExtractedCard(cardId, "paper-a.pdf", "Figure 7"));
    const prompt = agent.holdAfterWriting(path.join(boardsFolder, boardId, "cards", `${cardId}.json`));
    beforeWriting.release();
    await prompt.held;

    boardRun.release();
    const afterBoardRun = await waitForBoard(server!, boardId, (next) => next.run === null && next.cards.some((card) => card.id === cardId));
    assert.equal(afterBoardRun.cards.find((card) => card.id === cardId)!.moreResults, undefined, "the board run leaves the prompt's card where it is");
    assert.match(afterBoardRun.nothingQualifiedMessage ?? "", /Update board/, "the board run made nothing of its own");
    prompt.release();
    await waitForBoard(server!, boardId, isIdle);
  });

  test("a card the user moved onto the board stays there when a later prompt names it among its cards and chooses none", async () => {
    const { boardId, release } = await createBoardWithHeldFirstAnalysis();
    agent.prominentCards = { prominent: [] };
    release();
    const board = await waitForBoard(server!, boardId, isIdle);
    const movedUp = inMoreResults(board)[2]!.id;
    await postCardAction(boardId, movedUp, "show-on-board");

    // The prompt writes the card again under its id and names it as its own.
    agent.promptCards = [makeExtractedCard(movedUp, "paper-a.pdf", "Figure 1")];
    agent.prominentCards = { prominent: [] };
    await sendPrompt(boardId, "Show Figure 1 of paper A again");
    const afterPrompt = await waitForBoard(server!, boardId, (next) => isIdle(next) && (next.promptHistory?.length ?? 0) > 0);
    assert.ok(onBoard(afterPrompt).includes(movedUp));
    assert.equal(inMoreResults(afterPrompt).length, 7);
  });

  test("an existing board made before candidates were kept: every card on it stays where it is, and only cards made after are candidates", async () => {
    const { boardId, release } = await createBoardWithHeldFirstAnalysis();
    release();
    const board = await waitForBoard(server!, boardId, isIdle);
    assert.equal(board.cards.length, 8);
    // A board made before this change has no record of candidates, and its source ingests' cards were never candidates.
    await rm(path.join(await ensureAppBoardStateInitialized(path.join(boardsFolder, boardId), dataFolder), CANDIDATE_CARDS_FILE), { force: true });

    agent.cards = [makeExtractedCard("later-card", "paper-c.pdf", "Figure 2")];
    agent.prominentCards = { prominent: [] };
    await fetch(`${server!.url}api/boards/${encodeURIComponent(boardId)}/run`, { method: "POST", headers: server!.authHeaders });
    const afterRun = await waitForBoard(server!, boardId, (next) => isIdle(next) && next.cards.length === 9);
    assert.deepEqual(onBoard(afterRun).sort(), board.cards.map((card) => card.id).sort());
    assert.deepEqual(inMoreResults(afterRun).map((card) => card.id), ["later-card"]);
  });

  test("a prompt names existing cards as answers: one under More results and one set aside move onto the board without a thumbs up, a pinned one stays where the user placed it, a name of no card is dropped, and the message lists them", async () => {
    const { boardId, release } = await createBoardWithHeldFirstAnalysis();
    const [chosen, pinned] = (await readBoardReport(boardId)).cards.map((card) => card.id);
    agent.prominentCards = { prominent: [chosen, pinned] };
    release();
    const board = await waitForBoard(server!, boardId, isIdle);
    const [waiting, setAside] = inMoreResults(board).map((card) => card.id);
    await postCardAction(boardId, pinned!, "pin");
    const sendResponse = await fetch(`${server!.url}api/boards/${encodeURIComponent(boardId)}/cards/${encodeURIComponent(setAside!)}/send-to-end`, {
      method: "POST",
      headers: server!.authHeaders,
    });
    assert.equal(sendResponse.status, 200);
    assert.equal(((await sendResponse.json()) as BoardReport).cards.find((card) => card.id === setAside)!.isDemoted, true);
    const title = (cardId: string) => board.cards.find((card) => card.id === cardId)!.title;

    const prompt = "Show the growth, table and curve, and compare";
    agent.promptCards = [makeExtractedCard("p-new", "paper-c.pdf", "Figure 9")];
    agent.prominentCards = {
      prominent: ["p-new"],
      namedCards: [
        { cardId: waiting, sentence: "It shows the growth figure of paper A." },
        { cardId: setAside, sentence: "It shows the table\nof paper B." },
        { cardId: pinned, sentence: "It shows the curve of paper C." },
        { cardId: "no-such-card", sentence: "It shows nothing." },
        { cardId: "p-new", sentence: "It is the new comparison." },
      ],
    };
    await sendPrompt(boardId, prompt);
    const afterPrompt = await waitForBoard(server!, boardId, (next) => isIdle(next) && next.cards.some((card) => card.id === "p-new"));
    assert.equal(afterPrompt.cards[0]!.id, pinned, "the pinned card stays pinned at the top");
    assert.equal(afterPrompt.cards[0]!.pinned, true);
    for (const cardId of [chosen, waiting, setAside, "p-new"]) assert.ok(onBoard(afterPrompt).includes(cardId!), `${cardId} is on the board`);
    assert.equal(afterPrompt.cards.find((card) => card.id === setAside)!.isDemoted, undefined, "the card set aside is back on the board");
    assert.deepEqual(afterPrompt.namedCards, [
      { prompt, cardId: waiting, title: title(waiting!), sentence: "It shows the growth figure of paper A." },
      { prompt, cardId: setAside, title: title(setAside!), sentence: "It shows the table of paper B." },
      { prompt, cardId: pinned, title: title(pinned!), sentence: "It shows the curve of paper C." },
    ]);
    assert.equal(afterPrompt.nothingQualifiedMessage, null);
    assert.deepEqual(await readRunLogField(boardId, "droppedNamedCard"), [
      'The named card "no-such-card" was dropped: it is not a card shown on the board, under More results or under Set aside.',
      'The named card "p-new" was dropped: it is a card that this prompt made, not one that already existed.',
    ]);
    const logLines = (await readFile(path.join(boardsFolder, boardId, INTERACTION_LOG_FILE), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(
      logLines.filter((line) => line.action === "thumbs-up" || line.action === "show-on-board"),
      [],
      "naming a card records neither a thumbs up nor a move of the user",
    );

    // A prompt answered only by an existing card is not a prompt without a result, and the next prompt replaces the list.
    agent.promptCards = [];
    agent.prominentCards = { prominent: [], namedCards: [{ cardId: chosen, sentence: "It shows the curve of paper C." }] };
    await sendPrompt(boardId, "Show the curve of paper C");
    const afterSecond = await waitForBoard(server!, boardId, (next) => isIdle(next) && next.namedCards?.length === 1);
    assert.equal(afterSecond.nothingQualifiedMessage, null);
    assert.equal(afterSecond.endOfRunMessage, null);
    assert.deepEqual(afterSecond.namedCards, [{ prompt: "Show the curve of paper C", cardId: chosen, title: title(chosen!), sentence: "It shows the curve of paper C." }]);
    // The prompt history keeps the cards each prompt named, apart from the cards it made, after the message is replaced.
    assert.deepEqual(
      afterSecond.promptHistory?.map(({ text, outputCardIds, namedCards }) => ({ text, outputCardIds, namedCards })),
      [
        { text: "Show the curve of paper C", outputCardIds: [], namedCards: [{ cardId: chosen, sentence: "It shows the curve of paper C." }] },
        {
          text: prompt,
          outputCardIds: ["p-new"],
          namedCards: [
            { cardId: waiting, sentence: "It shows the growth figure of paper A." },
            { cardId: setAside, sentence: "It shows the table of paper B." },
            { cardId: pinned, sentence: "It shows the curve of paper C." },
          ],
        },
      ],
    );
  });

  test("a prompt's new extracted card that repeats a crop on the board is refused with the existing card to name instead, while another panel of the same figure and an insight card about existing cards are kept", async () => {
    const { boardId, release } = await createBoardWithHeldFirstAnalysis();
    agent.prominentCards = { prominent: [] };
    release();
    const board = await waitForBoard(server!, boardId, isIdle);
    const figureOneOfPaperA = board.cards.find((card) => card.title === "Figure 1 of paper-a.pdf")!.id;

    const otherPage = makeExtractedCard("p-other-page", "paper-a.pdf", "Figure 1");
    agent.promptCards = [
      makeExtractedCard("p-repeat", "paper-a.pdf", "fig.  1"),
      makeExtractedCard("p-panel", "paper-a.pdf", "Figure 1b"),
      { ...otherPage, record: { ...otherPage.record!, page: 2 } as FakeCard["record"] },
      makeInsightCard("p-insight", [figureOneOfPaperA]),
    ];
    agent.prominentCards = { prominent: ["p-panel", "p-insight"] };
    await sendPrompt(boardId, "Show Figure 1 of paper A and what follows from it");
    const afterPrompt = await waitForBoard(server!, boardId, (next) => isIdle(next) && next.cards.some((card) => card.id === "p-insight"));
    const shown = afterPrompt.cards.map((card) => card.id);
    assert.ok(!shown.includes("p-repeat"), "the repeated crop is refused");
    for (const cardId of ["p-panel", "p-other-page", "p-insight"]) assert.ok(shown.includes(cardId), `${cardId} is kept`);
    assert.deepEqual(await readRunLogField(boardId, "refusedCard"), [
      `The card "p-repeat" was refused: it shows fig.  1 on page 1 of "paper-a.pdf", as the card ${JSON.stringify(figureOneOfPaperA)} does. Name ${JSON.stringify(figureOneOfPaperA)} in "namedCards" of prominent-cards.json instead.`,
    ]);
    assert.deepEqual(await readRefusedChoices(boardId), []);
    assert.ok(onBoard(afterPrompt).includes(figureOneOfPaperA), "the existing card the refused crop repeats is moved onto the board");
    assert.deepEqual(afterPrompt.namedCards, [
      { prompt: "Show Figure 1 of paper A and what follows from…", cardId: figureOneOfPaperA, title: "Figure 1 of paper-a.pdf", sentence: "It already shows Figure 1 on page 1 of paper-a.pdf." },
    ]);
  });

  test("a prompt answered only by a refused repeated crop shows the existing card instead, named once when the run named it too, and a name with an over-long sentence keeps its card with the app's sentence", async () => {
    const { boardId, release } = await createBoardWithHeldFirstAnalysis();
    agent.prominentCards = { prominent: [] };
    release();
    const board = await waitForBoard(server!, boardId, isIdle);
    const cardIdOf = (title: string) => board.cards.find((card) => card.title === title)!.id;
    const [figureOneOfPaperB, figureTwoOfPaperB, figureThreeOfPaperB] = ["Figure 1", "Figure 2", "Figure 3"].map((figure) => cardIdOf(`${figure} of paper-b.pdf`));

    // The run makes the crop again and names nothing.
    agent.promptCards = [makeExtractedCard("p-again", "paper-b.pdf", "Figure 1")];
    agent.prominentCards = { prominent: [] };
    await sendPrompt(boardId, "Show Figure 1 of paper B");
    const afterRepeat = await waitForBoard(server!, boardId, (next) => isIdle(next) && next.namedCards !== undefined);
    assert.ok(!afterRepeat.cards.some((card) => card.id === "p-again"), "the repeated crop is refused");
    assert.ok(onBoard(afterRepeat).includes(figureOneOfPaperB!), "the existing card leaves More results for the board");
    assert.deepEqual(afterRepeat.namedCards, [
      { prompt: "Show Figure 1 of paper B", cardId: figureOneOfPaperB, title: "Figure 1 of paper-b.pdf", sentence: "It already shows Figure 1 on page 1 of paper-b.pdf." },
    ]);
    assert.equal(afterRepeat.nothingQualifiedMessage, null);
    assert.equal(afterRepeat.endOfRunMessage, null);

    // The run makes the crop again and also names the card; a name whose sentence is too long keeps its card.
    const longSentence = Array.from({ length: 61 }, () => "word").join(" ");
    agent.promptCards = [makeExtractedCard("p-again-2", "paper-b.pdf", "Figure 2")];
    agent.prominentCards = {
      prominent: [],
      namedCards: [
        { cardId: figureTwoOfPaperB, sentence: "It shows Figure 2 of paper B." },
        { cardId: figureThreeOfPaperB, sentence: longSentence },
      ],
    };
    await sendPrompt(boardId, "Show Figures 2 and 3 of paper B");
    const afterBoth = await waitForBoard(server!, boardId, (next) => isIdle(next) && next.namedCards?.length === 2);
    assert.deepEqual(afterBoth.namedCards, [
      { prompt: "Show Figures 2 and 3 of paper B", cardId: figureTwoOfPaperB, title: "Figure 2 of paper-b.pdf", sentence: "It shows Figure 2 of paper B." },
      { prompt: "Show Figures 2 and 3 of paper B", cardId: figureThreeOfPaperB, title: "Figure 3 of paper-b.pdf", sentence: "It already shows Figure 3 on page 1 of paper-b.pdf." },
    ]);
    for (const cardId of [figureTwoOfPaperB, figureThreeOfPaperB]) assert.ok(onBoard(afterBoth).includes(cardId!), `${cardId} is on the board`);
    assert.deepEqual(await readRunLogField(boardId, "droppedNamedCard"), [
      `The sentence for the named card ${JSON.stringify(figureThreeOfPaperB)} was dropped: it has 61 words, more than 60. The card is listed with a sentence of the app.`,
    ]);
  });

  test("the app's sentence for an existing card whose figure label holds a line break is one line", async () => {
    const { boardId, release } = await createBoardWithHeldFirstAnalysis();
    agent.prominentCards = { prominent: [] };
    release();
    await waitForBoard(server!, boardId, isIdle);
    agent.promptCards = [makeExtractedCard("p-two-lines", "paper-a.pdf", "Figure 5\npanel B")];
    agent.prominentCards = { prominent: ["p-two-lines"] };
    await sendPrompt(boardId, "Show panel B of Figure 5 of paper A");
    await waitForBoard(server!, boardId, (next) => isIdle(next) && next.cards.some((card) => card.id === "p-two-lines"));

    agent.promptCards = [makeExtractedCard("p-one-line", "paper-a.pdf", "Figure 5 panel B")];
    agent.prominentCards = { prominent: [] };
    await sendPrompt(boardId, "Show Figure 5 panel B");
    const board = await waitForBoard(server!, boardId, (next) => isIdle(next) && next.namedCards !== undefined);
    assert.deepEqual(
      board.namedCards?.map(({ cardId, sentence }) => ({ cardId, sentence })),
      [{ cardId: "p-two-lines", sentence: "It already shows Figure 5 panel B on page 1 of paper-a.pdf." }],
    );
  });

  test("of two new extracted cards of one prompt with the same crop, the second is refused, and a different panel of the same figure is kept", async () => {
    const { boardId, release } = await createBoardWithHeldFirstAnalysis();
    agent.prominentCards = { prominent: [] };
    release();
    await waitForBoard(server!, boardId, isIdle);
    agent.promptCards = [
      makeExtractedCard("p-copy-1", "paper-c.pdf", "Figure 2b"),
      makeExtractedCard("p-copy-2", "paper-c.pdf", "Fig. 2B"),
      makeExtractedCard("p-panel-c", "paper-c.pdf", "Figure 2c"),
    ];
    agent.prominentCards = { prominent: ["p-copy-1", "p-panel-c"] };
    await sendPrompt(boardId, "Show panels b and c of Figure 2 of paper C");
    const board = await waitForBoard(server!, boardId, (next) => isIdle(next) && next.cards.some((card) => card.id === "p-panel-c"));
    const shown = board.cards.map((card) => card.id);
    for (const cardId of ["p-copy-1", "p-panel-c"]) assert.ok(onBoard(board).includes(cardId), `${cardId} is on the board`);
    assert.ok(!shown.includes("p-copy-2"), "the second copy is refused");
    assert.deepEqual(await readRunLogField(boardId, "refusedCard"), [
      'The card "p-copy-2" was refused: it shows Fig. 2B on page 1 of "paper-c.pdf", as the card "p-copy-1" of this prompt does.',
    ]);
    assert.equal(board.namedCards, undefined, "a card of the same prompt is not listed as an existing card");
    assert.deepEqual(await readRefusedChoices(boardId), []);
  });
});
