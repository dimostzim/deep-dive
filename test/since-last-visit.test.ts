// What changed on a board since the user last left it: the derivation from the board's records, and the server that
// keeps when the user left, across a restart, with the fake agent program running while the user is away.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { FakeAgentProgram } from "../src/agent-programs/fake-agent-program.ts";
import { pinUvDownload } from "../src/server/python-environment.ts";
import { startServer, type RunningServer } from "../src/server/server.ts";
import { describeChangesSince, type BoardRecordsSince } from "../src/server/since-last-visit.ts";
import type { BoardReport, CardView, MemoryVersion, SinceLastVisitReport } from "../src/shared/api.ts";
import type { CardKind } from "../src/shared/card-record.ts";
import { makeGrowthCard } from "./growth-card.ts";

const LAST_VISIT = "2026-12-12T10:00:00.000Z";
const BEFORE = Date.parse(LAST_VISIT) - 60_000;
const AFTER = Date.parse(LAST_VISIT) + 60_000;
const isoTime = (ms: number) => new Date(ms).toISOString();

function makeCard(id: string, fields: Partial<CardView> = {}): CardView {
  return { id, width: 1, version: id, title: `Title of ${id}`, pinned: false, thumbsUp: false, isNew: false, ...fields };
}

function makeBoard(fields: Partial<BoardReport> = {}): BoardReport {
  return {
    id: "board",
    revision: 1,
    name: "Board",
    interestProfile: "",
    findings: "",
    agentProgramChoice: { agentProgram: "fake agent program", model: "fake-model" },
    run: null,
    targetedRuns: [],
    activeProcesses: [],
    queuedJobs: [],
    endOfRunMessage: null,
    nothingQualifiedMessage: null,
    cards: [],
    ...fields,
  };
}

function makeVersion(number: number, time: number, text: string): MemoryVersion {
  return { number, time: isoTime(time), cause: { by: "history-start" }, text };
}

/** The records of a board whose cards' card records were written at the given times, with nothing else changed. */
function makeRecords(board: BoardReport, cardTimes: Record<string, { kind: CardKind; writtenAt: number }> = {}, fields: Partial<BoardRecordsSince> = {}): BoardRecordsSince {
  return {
    board,
    cardRecords: new Map(Object.entries(cardTimes)),
    findingsVersions: [],
    specAddedTimes: new Map(),
    failedSpecRuns: [],
    endOfRunMessageWrittenAt: undefined,
    startUpQuestionsAskedAt: undefined,
    ...fields,
  };
}

const QUESTION = { text: "Which strain first?", options: [{ answer: "A", effect: "Fit A" }, { answer: "B", effect: "Fit B" }], recommendedAnswer: "A" };

describe("what changed since the last visit, from the board's records", () => {
  test("nothing is reported when nothing was written after the last visit", () => {
    const board = makeBoard({
      cards: [makeCard("old-result"), makeCard("old-question", { question: QUESTION })],
      findings: "## Established\n- Strain A grows faster (cards: old-result)\n",
      queuedJobs: [{ id: "old-spec", title: "Old spec", estimate: null, estimateOutOfDate: false, state: "proposed", run: null, lastRun: null }],
      statedLineProposals: [{ id: "p1", statedLine: "Look at A", reason: "Because", time: isoTime(BEFORE) }],
      endOfRunMessage: "The run failed: old.",
    });
    const records = makeRecords(board, { "old-result": { kind: "computed", writtenAt: BEFORE }, "old-question": { kind: "question", writtenAt: BEFORE } }, {
      findingsVersions: [makeVersion(1, BEFORE, board.findings)],
      specAddedTimes: new Map([["old-spec", isoTime(BEFORE)]]),
      endOfRunMessageWrittenAt: BEFORE,
    });
    assert.equal(describeChangesSince(LAST_VISIT, records), null);
  });

  test("a new card on the board or under More results is listed with its kind, and a pinned card, a card set aside or a panel of the user is not", () => {
    const board = makeBoard({
      cards: [
        makeCard("pinned", { pinned: true }),
        makeCard("shown"),
        makeCard("panel", { isUserCard: true }),
        makeCard("waiting", { moreResults: { sources: ["growth.csv"] } }),
        makeCard("aside", { isDemoted: true, demotedOrder: 0 }),
        makeCard("old"),
      ],
    });
    const records = makeRecords(board, {
      pinned: { kind: "computed", writtenAt: AFTER },
      shown: { kind: "insight", writtenAt: AFTER },
      panel: { kind: "user", writtenAt: AFTER },
      waiting: { kind: "extracted", writtenAt: AFTER },
      aside: { kind: "computed", writtenAt: AFTER },
      old: { kind: "computed", writtenAt: BEFORE },
    });
    assert.deepEqual(describeChangesSince(LAST_VISIT, records)?.newCards, [
      { cardId: "shown", title: "Title of shown", kind: "insight", isInMoreResults: false },
      { cardId: "waiting", title: "Title of waiting", kind: "extracted", isInMoreResults: true },
    ]);
  });

  test("findings that runs added, reworded, marked disputed or dropped into the findings archive are listed against the version kept when the user left", () => {
    const atVisit = [
      "## Established",
      "- Strain A grows faster than strain B in rich medium (cards: growth)",
      "- The lag phase is short for every strain (cards: lag)",
      "- Strain C stops growing at high density (cards: density)",
      "- Strain D is unchanged by the drug (cards: drug)",
      "- Strain E grows at 42 degrees (cards: heat)",
      "- [disputed] Strain F needs no iron (cards: iron)",
    ].join("\n");
    // Added, then marked disputed by a later run while the user was away; reworded and disputed; archived while disputed.
    const now = [
      "## Established",
      "- Strain A grows faster than strain B in rich medium and minimal medium (cards: growth)",
      "- [disputed] The lag phase is short for every strain (cards: lag)",
      "- Strain C stops growing at high density (cards: density)",
      "- Glucose limits the final density (cards: glucose)",
      "- [disputed] All strains respond to the drug (cards: respond)",
      "- [disputed] Strain E grows at 42 degrees and at 45 degrees (cards: heat)",
    ].join("\n");
    const versions = [makeVersion(1, BEFORE - 1000, ""), makeVersion(2, BEFORE, atVisit), makeVersion(3, AFTER, now)];
    assert.deepEqual(describeChangesSince(LAST_VISIT, makeRecords(makeBoard({ findings: now }), {}, { findingsVersions: versions }))?.findings, [
      { text: "Strain A grows faster than strain B in rich medium and minimal medium", change: "reworded", isDisputed: false },
      { text: "The lag phase is short for every strain", change: "disputed", isDisputed: true },
      { text: "Glucose limits the final density", change: "added", isDisputed: false },
      { text: "All strains respond to the drug", change: "added", isDisputed: true },
      { text: "Strain E grows at 42 degrees and at 45 degrees", change: "reworded", isDisputed: true },
      { text: "Strain D is unchanged by the drug", change: "archived", isDisputed: false },
      { text: "Strain F needs no iron", change: "archived", isDisputed: true },
    ]);
  });

  test("a findings note whose first version came after the last visit lists every finding as added", () => {
    const now = "## Established\n- Strain A grows faster (cards: growth)\n";
    const report = describeChangesSince(LAST_VISIT, makeRecords(makeBoard({ findings: now }), {}, { findingsVersions: [makeVersion(1, AFTER, now)] }));
    assert.deepEqual(report?.findings, [{ text: "Strain A grows faster", change: "added", isDisputed: false }]);
  });

  test("the current direction card is listed when a run wrote it with a conclusion that no earlier direction card shown states", () => {
    const direction = (conclusion: string, isCurrent: boolean) => ({ parts: { conclusion, limitation: "L", nextTest: "T" }, date: "2026-12-12", isCurrent });
    const board = makeBoard({
      cards: [makeCard("new-direction", { direction: direction("Growth rate depends on medium", true) }), makeCard("old-direction", { direction: direction("Growth rate is fixed", false) })],
    });
    const cardTimes = { "new-direction": { kind: "direction" as const, writtenAt: AFTER }, "old-direction": { kind: "direction" as const, writtenAt: BEFORE } };
    const report = describeChangesSince(LAST_VISIT, makeRecords(board, cardTimes));
    assert.deepEqual(report?.direction, { cardId: "new-direction", title: "Title of new-direction", conclusion: "Growth rate depends on medium" });
    assert.deepEqual(report?.newCards, [], "a direction card is listed only as the direction");

    const sameConclusion = makeBoard({
      cards: [makeCard("new-direction", { direction: direction("Growth rate is fixed", true) }), makeCard("old-direction", { direction: direction("Growth rate is fixed", false) })],
    });
    assert.equal(describeChangesSince(LAST_VISIT, makeRecords(sameConclusion, cardTimes)), null);
  });

  test("the choices that came while the user was away are listed: start-up questions and question cards without an answer, proposals to change a stated line, and specs", () => {
    const board = makeBoard({
      startUpQuestions: [
        { cardId: "start-1", question: { ...QUESTION, text: "Which medium?" } },
        { cardId: "start-2", question: QUESTION, answer: "A" },
        { cardId: "start-3", question: QUESTION, isDeclined: true },
      ],
      cards: [makeCard("question", { question: QUESTION }), makeCard("start-1", { question: { ...QUESTION, text: "Which medium?" } })],
      statedLineProposals: [
        { id: "new-proposal", statedLine: "Look at strain A", reason: "A later prompt asks for B", time: isoTime(AFTER) },
        { id: "old-proposal", statedLine: "Look at strain C", reason: "Older", time: isoTime(BEFORE) },
      ],
      queuedJobs: [
        { id: "new-spec", title: "Fit the lag phase", estimate: null, estimateOutOfDate: false, state: "proposed", run: null, lastRun: null },
        { id: "running-spec", title: "Running", estimate: null, estimateOutOfDate: false, state: "running", run: null, lastRun: null },
      ],
    });
    const records = makeRecords(board, { question: { kind: "question", writtenAt: AFTER }, "start-1": { kind: "question", writtenAt: AFTER } }, {
      specAddedTimes: new Map([
        ["new-spec", isoTime(AFTER)],
        ["running-spec", isoTime(AFTER)],
      ]),
      startUpQuestionsAskedAt: AFTER,
    });
    assert.deepEqual(describeChangesSince(LAST_VISIT, records)?.choices, [
      { kind: "start-up-question", cardId: "start-1", question: "Which medium?" },
      { kind: "question-card", cardId: "question", question: "Which strain first?" },
      { kind: "stated-line-proposal", proposalId: "new-proposal", statedLine: "Look at strain A" },
      { kind: "spec", specId: "new-spec", title: "Fit the lag phase" },
    ]);
  });

  test("the sentences of an end-of-run message written after the last visit are messages, and a run counts as failed only when its saved outcome is failed", () => {
    // A board run that succeeded with a warning leaves one message and no failed run.
    const warning = "1 question card was not shown: it was longer than the app allows.";
    const warned = describeChangesSince(LAST_VISIT, makeRecords(makeBoard({ endOfRunMessage: warning }), {}, { endOfRunMessageWrittenAt: AFTER }));
    assert.deepEqual([warned?.failedRuns, warned?.messages], [[], [warning]]);
    // One run of an analysis plan failed while the board run left two messages; a failure before the visit is not listed.
    const failedRun = { specId: "lag", title: "Fit the lag phase", endedAt: isoTime(AFTER), reason: "no data" };
    const report = describeChangesSince(
      LAST_VISIT,
      makeRecords(makeBoard({ endOfRunMessage: 'The run failed: the agent program quit.\n"growth.csv" could not be read: the table is cut short.' }), {}, {
        endOfRunMessageWrittenAt: AFTER,
        failedSpecRuns: [failedRun, { ...failedRun, specId: "earlier", endedAt: isoTime(BEFORE) }],
      }),
    );
    assert.deepEqual(report?.failedRuns, [failedRun]);
    assert.deepEqual(report?.messages, ["The run failed: the agent program quit.", '"growth.csv" could not be read: the table is cut short.']);
  });
});

const RENDERER_FOLDER = fileURLToPath(new URL("../src/renderer", import.meta.url));
const STAND_IN_UV_FOLDER = fileURLToPath(new URL("stand-in-uv", import.meta.url));

describe("the time of the last visit on the server", () => {
  let root: string;
  let server: RunningServer | undefined;
  let fakeAgent: FakeAgentProgram;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "deep-dive-since-last-visit-"));
    await Promise.all([mkdir(path.join(root, "boards")), mkdir(path.join(root, "data"))]);
    await writeFile(path.join(root, "growth.csv"), "strain,od\nA,0.5\nB,0.9\n");
    fakeAgent = new FakeAgentProgram([makeGrowthCard("first-result", "First result")]);
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    await rm(root, { recursive: true, force: true });
  });

  async function start(): Promise<RunningServer> {
    const dataFolder = path.join(root, "data");
    server = await startServer({
      boardsFolder: path.join(root, "boards"),
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder: RENDERER_FOLDER,
      agentPrograms: [fakeAgent],
      cardCheckIntervalMs: 25,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });
    return server;
  }

  const boardUrl = (boardId: string, item = "") => `${server!.url}api/boards/${encodeURIComponent(boardId)}${item}`;

  async function readBoard(boardId: string): Promise<BoardReport> {
    return (await (await fetch(boardUrl(boardId), { headers: server!.authHeaders })).json()) as BoardReport;
  }

  async function waitForRunsToEnd(boardId: string): Promise<BoardReport> {
    for (let attempt = 0; attempt < 400; attempt++) {
      const board = await readBoard(boardId);
      if (board.run === null && board.targetedRuns.length === 0) return board;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("The runs did not end");
  }

  async function createBoard(): Promise<BoardReport> {
    const response = await fetch(`${server!.url}api/boards`, {
      method: "POST",
      headers: server!.authHeaders,
      body: JSON.stringify({ name: "Away board", sourcePaths: [path.join(root, "growth.csv")], interestLine: "" }),
    });
    assert.equal(response.status, 201);
    return waitForRunsToEnd(((await response.json()) as BoardReport).id);
  }

  async function readSinceLastVisit(boardId: string): Promise<SinceLastVisitReport | null> {
    const response = await fetch(boardUrl(boardId, "/since-last-visit"), { headers: server!.authHeaders });
    assert.equal(response.status, 200);
    return (await response.json()) as SinceLastVisitReport | null;
  }

  /** The private record of when the user last left the board; undefined while there is none. */
  async function readLastVisitRecord(boardId: string): Promise<string | undefined> {
    const { stateId } = JSON.parse(await readFile(path.join(root, "boards", boardId, "board.json"), "utf8")) as { stateId: string };
    const text = await readFile(path.join(root, "data", "board-state", stateId, "last-visit.json"), "utf8").catch(() => undefined);
    return text === undefined ? undefined : (JSON.parse(text) as { time: string }).time;
  }

  /** Opens the board as the window does, with its live updates, and returns what leaves it. */
  async function openBoard(boardId: string): Promise<() => Promise<void>> {
    const controller = new AbortController();
    const response = await fetch(boardUrl(boardId, "/events"), { headers: server!.authHeaders, signal: controller.signal });
    const reader = response.body!.getReader();
    await reader.read();
    return async () => {
      const before = await readLastVisitRecord(boardId);
      controller.abort();
      await reader.closed.catch(() => {});
      for (let attempt = 0; attempt < 200 && (await readLastVisitRecord(boardId)) === before; attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
    };
  }

  /** Has the fake agent program make a new result, a spec and an unread source, in a run started while no one has the board open. */
  async function runWhileAway(boardId: string): Promise<void> {
    fakeAgent.cards = [makeGrowthCard("away-result", "Result made while away")];
    fakeAgent.specs = [{ id: "away-spec", text: "# Fit the lag phase\n\n## Estimate\nabout 10-30 min\n" }];
    fakeAgent.unreadSources = [{ source: "growth.csv", reason: "the table is cut short" }];
    const response = await fetch(boardUrl(boardId, "/run"), { method: "POST", headers: server!.authHeaders });
    assert.equal(response.status, 201);
    await waitForRunsToEnd(boardId);
  }

  test("a new board shows no line at its first opening, and leaving it with nothing changed shows none at the next", async () => {
    await start();
    const board = await createBoard();
    assert.equal(await readSinceLastVisit(board.id), null);
    const leave = await openBoard(board.id);
    await leave();
    assert.notEqual(await readLastVisitRecord(board.id), undefined, "leaving the board records when");
    assert.equal(await readSinceLastVisit(board.id), null);
  });

  test("a run while the user is away lists its new card, its finding, its spec and what it could not read, and dismissing sets a new time", async () => {
    await start();
    const board = await createBoard();
    await (await openBoard(board.id))();
    await runWhileAway(board.id);
    const report = await readSinceLastVisit(board.id);
    assert.deepEqual(report?.newCards.map((card) => [card.cardId, card.kind]), [["away-result", "computed"]]);
    assert.deepEqual(report?.findings.map((finding) => finding.change), ["added"]);
    assert.match(report!.findings[0]!.text, /Result made while away/);
    assert.deepEqual(report?.choices, [{ kind: "spec", specId: "away-spec", title: "Fit the lag phase" }]);
    assert.deepEqual([report?.failedRuns, report?.messages], [[], ['"growth.csv" could not be read: the table is cut short.']]);
    // What happens while the board is open does not change what its opening showed, and opening it again shows the same until the user leaves.
    assert.deepEqual(await readSinceLastVisit(board.id), report);

    const response = await fetch(boardUrl(board.id, "/last-visit"), { method: "POST", headers: server!.authHeaders });
    assert.equal(response.status, 204);
    assert.equal(await readSinceLastVisit(board.id), null);
  });

  test("the time of the last visit is kept across a restart, and closing the app with the board open ends the visit", async () => {
    await start();
    const board = await createBoard();
    await openBoard(board.id);
    await server!.close();
    const leftAt = await readLastVisitRecord(board.id);
    assert.notEqual(leftAt, undefined, "closing the app leaves the open board");

    await start();
    assert.equal(await readLastVisitRecord(board.id), leftAt);
    assert.equal(await readSinceLastVisit(board.id), null);
    await runWhileAway(board.id);
    assert.deepEqual((await readSinceLastVisit(board.id))?.newCards.map((card) => card.cardId), ["away-result"]);
    assert.ok((await stat(path.join(root, "boards", board.id, "cards", "away-result.json"))).mtimeMs > Date.parse(leftAt!));
  });
});
