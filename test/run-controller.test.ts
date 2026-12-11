// Tests of the run controller that need an agent program which is slow to start.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AgentModel, AgentRun, RunRequest } from "../src/agent-programs/agent-program.ts";
import { FAKE_AGENT_PROGRAM_NAME, FakeAgentProgram } from "../src/agent-programs/fake-agent-program.ts";
import { AnalysisController } from "../src/server/analysis-controller.ts";
import { BoardStore, readLastFinishedRun } from "../src/server/board-store.ts";
import { BoardPythonManager, pinUvDownload } from "../src/server/python-environment.ts";
import { BOARD_CHANGED, BoardBeingDeleted, RunController, TargetedRunAlreadyGoing } from "../src/server/run-controller.ts";
import {
  createExportReportInstruction,
  createInterestProfileUpdateInstruction,
  createRunInstruction,
  createTargetedRunInstruction,
  INTEREST_PROFILE_UPDATE_INSTRUCTION_HEADER,
  TARGETED_RUN_INSTRUCTION_HEADER,
} from "../src/server/run-instruction.ts";

const DEFAULT_CHOICE = { agentProgram: FAKE_AGENT_PROGRAM_NAME, model: "fake-model", effort: "none" };
const UV_FOLDERS = [fileURLToPath(new URL("stand-in-uv", import.meta.url))];

/** A fake agent program whose model list waits until the test lets it answer, and which counts its runs. */
class SlowStartingAgentProgram extends FakeAgentProgram {
  startCount = 0;
  readonly modelsAsked: Promise<void>;
  private markAsked = () => {};
  private answer = () => {};

  constructor() {
    super([{ id: "card", html: "<!doctype html><html><body><svg></svg></body></html>", record: undefined }]);
    this.modelsAsked = new Promise((resolve) => (this.markAsked = resolve));
  }

  override async listModels(): Promise<AgentModel[]> {
    this.markAsked();
    await new Promise<void>((resolve) => (this.answer = resolve));
    return super.listModels();
  }

  override startRun(request: RunRequest, reportProgress: (message: string) => void): AgentRun {
    this.startCount++;
    return super.startRun(request, reportProgress);
  }

  answerModels(): void {
    this.answer();
  }
}

/** A fake agent program that records when each run starts and ends, and holds the runs it is told to hold until they are stopped or let go. */
class RecordingAgentProgram extends FakeAgentProgram {
  readonly events: string[] = [];
  holdsBoardRuns = false;
  holdsTargetedRuns = false;
  holdsInterestProfileUpdates = false;
  private readonly letGoHeldRuns: (() => void)[] = [];

  constructor() {
    super([]);
  }

  override startRun(request: RunRequest, reportProgress: (message: string) => void): AgentRun {
    const name = request.instruction.startsWith(INTEREST_PROFILE_UPDATE_INSTRUCTION_HEADER)
      ? "interest profile update"
      : request.instruction.startsWith(TARGETED_RUN_INSTRUCTION_HEADER)
        ? "targeted run"
        : "board run";
    this.events.push(`${name} started`);
    const isHeld = { "board run": this.holdsBoardRuns, "targeted run": this.holdsTargetedRuns, "interest profile update": this.holdsInterestProfileUpdates }[name];
    let isStopped = false;
    let letGo = () => {};
    const held = new Promise<void>((resolve) => (letGo = resolve));
    if (isHeld) this.letGoHeldRuns.push(letGo);
    let run: AgentRun | undefined;
    const done = (async () => {
      if (isHeld) await held;
      if (isStopped) return;
      run = super.startRun(request, reportProgress);
      await run.done;
    })().finally(() => this.events.push(`${name} ${isStopped ? "stopped" : "ended"}`));
    const stop = async () => {
      isStopped = true;
      letGo();
      await run?.stop();
      await done.catch(() => {});
    };
    return { done, stop };
  }

  letGo(): void {
    this.holdsBoardRuns = false;
    this.holdsTargetedRuns = false;
    this.holdsInterestProfileUpdates = false;
    for (const letGo of this.letGoHeldRuns.splice(0)) letGo();
  }
}

/** Waits until `condition` holds, checking every few milliseconds for at most ten seconds. */
async function waitUntil(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, "the awaited condition did not hold within ten seconds");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function makeBoardFolder(): Promise<string> {
  const boardFolder = await mkdtemp(path.join(tmpdir(), "deep-dive-run-controller-"));
  await mkdir(path.join(boardFolder, "cards"));
  await mkdir(path.join(boardFolder, "sources"));
  return boardFolder;
}

test("a run stopped while its agent program is starting never starts the agent program", async () => {
  const boardFolder = await makeBoardFolder();
  const agentProgram = new SlowStartingAgentProgram();
  const runs = new RunController(new BoardStore(tmpdir(), DEFAULT_CHOICE), [agentProgram], 5, { uvFolders: UV_FOLDERS, dataFolder: path.join(boardFolder, "data"), uvDownload: pinUvDownload() });
  await runs.startRun("board", boardFolder);
  await agentProgram.modelsAsked;

  const stopped = runs.stopRun("board");
  agentProgram.answerModels();
  await stopped;
  assert.equal(agentProgram.startCount, 0);
  assert.equal(runs.isRunning("board"), false);
  assert.deepEqual(await readdir(path.join(boardFolder, "cards")), []);
  // Stopped before the run log was made, so it leaves none.
  // "data" is this test's data folder of the app, which holds the Pythons installed before the agent program starts.
  assert.deepEqual((await readdir(boardFolder)).filter((name) => name !== "data"), ["cards", "cards-before-last-run.json", "sources"]);
  await rm(boardFolder, { recursive: true, force: true });
});

test("a run stopped while its run log is being made never starts the agent program", async () => {
  const boardFolder = await makeBoardFolder();
  const agentProgram = new SlowStartingAgentProgram();
  const runs = new RunController(new BoardStore(tmpdir(), DEFAULT_CHOICE), [agentProgram], 5, { uvFolders: UV_FOLDERS, dataFolder: path.join(boardFolder, "data"), uvDownload: pinUvDownload() });
  await runs.startRun("board", boardFolder);
  await agentProgram.modelsAsked;

  agentProgram.answerModels();
  // Every waiting continuation runs before any file operation ends, so after these turns the run has
  // passed the model check and is waiting for its run log and the board's uv command to be made.
  for (let turn = 0; turn < 50; turn++) await Promise.resolve();
  await runs.stopRun("board");
  assert.equal(agentProgram.startCount, 0);
  assert.equal(runs.isRunning("board"), false);
  // The run log exists, so the stop came while it was being made.
  assert.equal((await readdir(path.join(boardFolder, "run-logs"))).length, 1);
  await rm(boardFolder, { recursive: true, force: true });
});

test("markBoardDeleting refuses new/waiting runs and clearDeletedBoardState keeps boardStopGenerations monotonic", async () => {
  const boardFolder = await makeBoardFolder();
  const agentProgram = new SlowStartingAgentProgram();
  const runs = new RunController(new BoardStore(tmpdir(), DEFAULT_CHOICE), [agentProgram], 5, {
    uvFolders: UV_FOLDERS,
    dataFolder: path.join(boardFolder, "data"),
    uvDownload: pinUvDownload(),
  });
  try {
    const initialStopGen = runs.readStopGeneration("board");
    await runs.startRun("board", boardFolder);
    await agentProgram.modelsAsked;

    runs.markBoardDeleting("board");
    await assert.rejects(() => runs.requestRun("board", boardFolder), BoardBeingDeleted);
    assert.equal(runs.readRunReport("board")?.isNextRunWaiting, false);
    await assert.rejects(
      () =>
        runs.startTargetedRun("board", boardFolder, {
          kind: "prompt",
          label: "Late prompt",
          promptText: "Late prompt",
          logLineNumber: 1,
        }),
      BoardBeingDeleted,
    );
    assert.throws(
      () =>
        runs.startBackgroundExport("board", "Export", async () => {
          throw new Error("should not execute");
        }),
      BoardBeingDeleted,
    );
    await assert.rejects(
      () => runs.runExportReportSynthesis("board", boardFolder, [], "Synthesize"),
      BoardBeingDeleted,
    );

    const stopped = runs.stopAllBoardRuns("board");
    agentProgram.answerModels();
    await stopped;
    runs.clearDeletedBoardState("board");
    runs.clearBoardDeleting("board");

    assert.equal(agentProgram.startCount, 0);
    assert.equal(runs.isRunning("board"), false);
    assert.ok(runs.readStopGeneration("board") > initialStopGen);
    await assert.rejects(
      () =>
        runs.startTargetedRun(
          "board",
          boardFolder,
          { kind: "prompt", label: "Stale prompt", promptText: "Stale prompt", logLineNumber: 1 },
          { expectedStopGeneration: initialStopGen },
        ),
      TargetedRunAlreadyGoing,
    );
  } finally {
    await rm(boardFolder, { recursive: true, force: true });
  }
});

test("run instructions guide tool-name-free subagent fan-out across board updates, prompts, and web searches and replace unpinned fulfilled paper suggestions", () => {
  const forbiddenToolNames = /\b(invoke_subagent|spawn_agent|multi_agent_v2|WebSearch|WebFetch)\b/;

  const boardInstruction = createRunInstruction(
    "Codex",
    "gpt-6.2-sol",
    new Date(2026, 11, 10),
    { interactionLogLines: 2, sources: ["paper-a.pdf", "paper-b.pdf"] },
    { interactionLogLines: 1, sources: ["paper-a.pdf"] },
    "run-logs/run.jsonl",
  );
  assert.match(boardInstruction, /fan out parallel subagents across independent items/i);
  assert.match(boardInstruction, /same card file/i);
  assert.match(boardInstruction, /fulfills an existing unpinned paper or online resource suggestion card/i);
  assert.match(boardInstruction, /NEVER remove a card that the user pinned/i);
  assert.match(boardInstruction, /unpinned paper or online resource suggestion cards replaced by real cards/i);
  assert.doesNotMatch(boardInstruction, forbiddenToolNames);

  const promptInstruction = createTargetedRunInstruction(
    "Claude Code",
    "sonnet",
    new Date(2026, 11, 10),
    "run-logs/targeted-prompt.jsonl",
    {
      kind: "prompt",
      runId: "tr-prompt01",
      promptText: "Compare all methods across the uploaded papers",
      outputManifestPath: "work/targeted-runs/tr-prompt01/output-cards.json",
    },
  );
  assert.match(promptInstruction, /broad or multi-part/i);
  assert.match(promptInstruction, /fan out parallel subagents/i);
  assert.match(promptInstruction, /keep narrow single-fact prompts direct/i);
  assert.doesNotMatch(promptInstruction, forbiddenToolNames);

  const webSearchInstruction = createTargetedRunInstruction(
    "Antigravity",
    "gemini-4-neon",
    new Date(2026, 11, 10),
    "run-logs/targeted-web.jsonl",
    {
      kind: "web-search",
      runId: "tr-web01",
      query: "CRISPR base editing benchmarks",
      outputManifestPath: "work/targeted-runs/tr-web01/output-cards.json",
    },
  );
  assert.match(webSearchInstruction, /multiple topics, venues/i);
  assert.match(webSearchInstruction, /fan out parallel subagents/i);
  assert.doesNotMatch(webSearchInstruction, forbiddenToolNames);
});

test("a board run acts only on the new lines no targeted run handled, and the interest profile learns from every line after those it learned from", () => {
  const boardInstruction = createRunInstruction(
    "Codex",
    "gpt-6.2-sol",
    new Date(2026, 11, 10),
    { interactionLogLines: 4, sources: [] },
    { interactionLogLines: 1, sources: [], interestProfileLines: 3 },
    "run-logs/run.jsonl",
    [],
    [2, 4],
  );
  assert.match(
    boardInstruction,
    /lines 2 to 4 are new\. Do not act on lines 2, 4 again: handled or being handled by a targeted run \(see targeted-outcomes\.json\)\. The interest profile learns from line 4 of the log, including the lines that targeted runs handled\./,
  );
  assert.match(boardInstruction, /rewrite it from its current text and the lines of the log that the interest profile learns from, named above, only/);
  // A log shorter than the interest profile learned from was changed by hand, so the interest profile learns from every line again.
  const changedLogInstruction = createRunInstruction(
    "Codex",
    "gpt-6.2-sol",
    new Date(2026, 11, 10),
    { interactionLogLines: 2, sources: [] },
    { interactionLogLines: 1, sources: [], interestProfileLines: 3 },
    "run-logs/run.jsonl",
  );
  assert.match(changedLogInstruction, /The interest profile learns from lines 1 to 2 of the log/);

  const updateInstruction = createInterestProfileUpdateInstruction(1, 3);
  assert.match(updateInstruction, /^You are updating the interest profile of one board/);
  assert.match(updateInstruction, /^The interest profile learns from lines 2 to 3 of the log, including the lines that targeted runs handled\. /m);
  assert.match(updateInstruction, /in at most about ten lines\. It does not record what the user did and holds no answers/);
});

test("an interest profile update after a finished prompt waits for the board run that is going, and a board run that starts stops it first", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-interest-profile-update-"));
  const boardsFolder = path.join(root, "boards");
  const dataFolder = path.join(root, "data");
  await Promise.all([mkdir(boardsFolder, { recursive: true }), mkdir(dataFolder, { recursive: true })]);
  const store = new BoardStore(boardsFolder, DEFAULT_CHOICE, dataFolder);
  const agentProgram = new RecordingAgentProgram();
  const runs = new RunController(store, [agentProgram], 5, { uvFolders: UV_FOLDERS, dataFolder, uvDownload: pinUvDownload() });
  try {
    const sourceCsv = path.join(root, "input.csv");
    await writeFile(sourceCsv, "x,y\n1,2\n");
    const { id: boardId } = await store.createBoard({ name: "Interest profile update", sourcePaths: [sourceCsv], interestLine: "" });
    const boardFolder = await store.boardFolder(boardId);
    const isIdle = () => !runs.hasAnyActiveRun(boardId);
    const sendPrompt = async (text: string) => {
      const { lineNumber } = await store.recordPrompt(boardId, text, undefined);
      await runs.startTargetedRun(boardId, boardFolder, { kind: "prompt", label: text, promptText: text, logLineNumber: lineNumber });
    };
    // An interest profile update records what it learned in the record of the last finished run, so one run finishes first.
    await runs.startRun(boardId, boardFolder);
    await waitUntil(isIdle);
    agentProgram.events.splice(0);

    // A prompt that finishes during a board run starts no interest profile update until the board run has ended.
    agentProgram.holdsBoardRuns = true;
    await runs.startRun(boardId, boardFolder);
    await waitUntil(() => agentProgram.events.includes("board run started"));
    await sendPrompt("compare the strains");
    await waitUntil(() => agentProgram.events.includes("targeted run ended") && !runs.hasActiveTargetedRuns(boardId));
    agentProgram.letGo();
    await waitUntil(() => isIdle() && agentProgram.events.includes("interest profile update ended"));
    assert.deepEqual(agentProgram.events.splice(0), [
      "board run started",
      "targeted run started",
      "targeted run ended",
      "board run ended",
      "interest profile update started",
      "interest profile update ended",
    ]);
    assert.equal(await readFile(path.join(boardFolder, "interest-profile.md"), "utf8"), "compare the strains\n");
    assert.equal((await readLastFinishedRun(boardFolder, dataFolder))?.interestProfileLines, 1);

    // A board run that starts during an interest profile update stops it before its agent program starts, and learns from its lines.
    agentProgram.holdsInterestProfileUpdates = true;
    await sendPrompt("why is strain C slow");
    await waitUntil(() => agentProgram.events.includes("interest profile update started"));
    assert.deepEqual(runs.readTargetedRunReports(boardId).map((report) => report.kind), ["interest-profile"]);
    await runs.startRun(boardId, boardFolder);
    await waitUntil(isIdle);
    assert.deepEqual(agentProgram.events, [
      "targeted run started",
      "targeted run ended",
      "interest profile update started",
      "interest profile update stopped",
      "board run started",
      "board run ended",
    ]);
    assert.equal(await readFile(path.join(boardFolder, "interest-profile.md"), "utf8"), "compare the strains\nwhy is strain C slow\n");
    assert.deepEqual(await readLastFinishedRun(boardFolder, dataFolder), { interactionLogLines: 2, sources: ["input.csv"] });
  } finally {
    agentProgram.letGo();
    await runs.stopRuns();
    await rm(root, { recursive: true, force: true });
  }
});

/** A board with a fake agent program that records its runs, on which one board run has finished, as an interest profile update needs. */
async function startBoardWithFinishedRun(): Promise<{
  root: string;
  dataFolder: string;
  store: BoardStore;
  runs: RunController;
  agentProgram: RecordingAgentProgram;
  boardId: string;
  boardFolder: string;
  isIdle: () => boolean;
  sendPrompt: (text: string) => Promise<void>;
  readUpdateCount: () => number;
}> {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-interest-profile-update-"));
  const boardsFolder = path.join(root, "boards");
  const dataFolder = path.join(root, "data");
  await Promise.all([mkdir(boardsFolder, { recursive: true }), mkdir(dataFolder, { recursive: true })]);
  const store = new BoardStore(boardsFolder, DEFAULT_CHOICE, dataFolder);
  const agentProgram = new RecordingAgentProgram();
  const runs = new RunController(store, [agentProgram], 5, { uvFolders: UV_FOLDERS, dataFolder, uvDownload: pinUvDownload() });
  const sourceCsv = path.join(root, "input.csv");
  await writeFile(sourceCsv, "x,y\n1,2\n");
  const { id: boardId } = await store.createBoard({ name: "Interest profile update", sourcePaths: [sourceCsv], interestLine: "" });
  const boardFolder = await store.boardFolder(boardId);
  const isIdle = () => !runs.hasAnyActiveRun(boardId);
  await runs.startRun(boardId, boardFolder);
  await waitUntil(isIdle);
  agentProgram.events.splice(0);
  return {
    root,
    dataFolder,
    store,
    runs,
    agentProgram,
    boardId,
    boardFolder,
    isIdle,
    sendPrompt: async (text) => {
      const { lineNumber } = await store.recordPrompt(boardId, text, undefined);
      await runs.startTargetedRun(boardId, boardFolder, { kind: "prompt", label: text, promptText: text, logLineNumber: lineNumber });
    },
    readUpdateCount: () => agentProgram.events.filter((event) => event === "interest profile update started").length,
  };
}

test("stopping an interest profile update starts no other one, also when a prompt finished during it", async () => {
  const { root, runs, agentProgram, boardId, sendPrompt, readUpdateCount } = await startBoardWithFinishedRun();
  try {
    agentProgram.holdsInterestProfileUpdates = true;
    await sendPrompt("compare the strains");
    await waitUntil(() => readUpdateCount() === 1);
    await sendPrompt("why is strain C slow");
    await waitUntil(() => runs.readTargetedRunReports(boardId).every((report) => report.kind === "interest-profile"));
    const [update] = runs.readTargetedRunReports(boardId);
    assert.equal(update?.kind, "interest-profile");
    assert.equal(await runs.stopTargetedRun(boardId, update.id), true);
    assert.equal(readUpdateCount(), 1);
    assert.deepEqual(runs.readTargetedRunReports(boardId), []);
  } finally {
    agentProgram.letGo();
    await runs.stopRuns();
    await rm(root, { recursive: true, force: true });
  }
});

for (const promptDuringUpdate of [false, true]) {
  test(`saving the interest profile during an interest profile update${promptDuringUpdate ? " after which a prompt finished" : ""} stops it, starts no other one, and a later board run keeps the edit`, async () => {
    const { root, dataFolder, runs, agentProgram, boardId, boardFolder, isIdle, sendPrompt, readUpdateCount } = await startBoardWithFinishedRun();
    try {
      agentProgram.holdsInterestProfileUpdates = true;
      await sendPrompt("compare the strains");
      await waitUntil(() => readUpdateCount() === 1);
      if (promptDuringUpdate) {
        await sendPrompt("why is strain C slow");
        await waitUntil(() => runs.readTargetedRunReports(boardId).every((report) => report.kind === "interest-profile"));
      }
      await runs.saveInterestProfile(boardId, "growth on glucose\n");
      assert.equal(readUpdateCount(), 1);
      assert.deepEqual(runs.readTargetedRunReports(boardId), []);
      assert.equal(await readFile(path.join(boardFolder, "interest-profile.md"), "utf8"), "growth on glucose\n");
      assert.equal((await readLastFinishedRun(boardFolder, dataFolder))?.interestProfileLines, undefined);

      agentProgram.letGo();
      await runs.startRun(boardId, boardFolder);
      await waitUntil(isIdle);
      const learned = promptDuringUpdate ? "compare the strains\nwhy is strain C slow\n" : "compare the strains\n";
      assert.equal(await readFile(path.join(boardFolder, "interest-profile.md"), "utf8"), `growth on glucose\n${learned}`);
      assert.equal(readUpdateCount(), 1);
    } finally {
      agentProgram.letGo();
      await runs.stopRuns();
      await rm(root, { recursive: true, force: true });
    }
  });
}

for (const query of [undefined, "base editing benchmarks"]) {
  test(`a web search ${query === undefined ? "without a query starts no" : "with a query starts an"} interest profile update`, async () => {
    const { root, store, runs, agentProgram, boardId, boardFolder, isIdle, readUpdateCount } = await startBoardWithFinishedRun();
    try {
      const { lineNumber, query: recordedQuery } = await store.recordWebSearch(boardId, query);
      await runs.startTargetedRun(boardId, boardFolder, {
        kind: "web-search",
        label: "Web search",
        ...(recordedQuery === undefined ? {} : { query: recordedQuery }),
        logLineNumber: lineNumber,
      });
      await waitUntil(() => isIdle() && agentProgram.events.includes("targeted run ended"));
      assert.equal(readUpdateCount(), query === undefined ? 0 : 1);
    } finally {
      await runs.stopRuns();
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("two prompts that finish together start exactly one interest profile update, which learns from both", async () => {
  const { root, runs, agentProgram, boardFolder, isIdle, sendPrompt, readUpdateCount } = await startBoardWithFinishedRun();
  try {
    agentProgram.holdsTargetedRuns = true;
    await sendPrompt("compare the strains");
    await sendPrompt("why is strain C slow");
    await waitUntil(() => agentProgram.events.filter((event) => event === "targeted run started").length === 2);
    agentProgram.letGo();
    await waitUntil(() => isIdle() && agentProgram.events.includes("interest profile update ended"));
    assert.equal(readUpdateCount(), 1);
    assert.equal(await readFile(path.join(boardFolder, "interest-profile.md"), "utf8"), "compare the strains\nwhy is strain C slow\n");
  } finally {
    agentProgram.letGo();
    await runs.stopRuns();
    await rm(root, { recursive: true, force: true });
  }
});

test("run instructions define the direction card, allow insight cards a few sentences or bullet points, ask for short insightful text everywhere, and move superseded cards to the bottom", () => {
  const shortTextRule = /Short, insightful text: .*write no filler, and never restate in words what a figure already shows/;
  const boardInstruction = createRunInstruction("Codex", "gpt-6.2-sol", new Date(2026, 11, 10), { interactionLogLines: 0, sources: [] }, undefined, "run-logs/run.jsonl");
  assert.match(boardInstruction, /Make cards of these five kinds only/);
  assert.match(boardInstruction, /Make one only when enough results support it, such as several pinned or thumbs-up cards that connect/);
  assert.match(boardInstruction, /Keep at most one current direction card, and rewrite it under its card id when the direction changes/);
  assert.match(boardInstruction, /Never overwrite or remove a pinned direction card: it stays as a snapshot, and a changed direction goes into a new direction card beside it/);
  assert.match(boardInstruction, /After the user gave a direction card a thumbs down, make no direction card again until new sources or new cards arrive/);
  assert.match(boardInstruction, /make each next step worth taking a suggestion card/);
  assert.match(boardInstruction, /A direction card's record also has:\n- "restsOn": a list of the ids of the cards on the board it rests on, at least two/);
  assert.match(boardInstruction, /Insight card: what you conclude from connecting sources or cards, in a few sentences or bullet points/);
  assert.doesNotMatch(boardInstruction, /Insight card:[^\n]*at most two sentences/);
  assert.match(boardInstruction, shortTextRule);
  assert.match(
    boardInstruction,
    /A card that a newer card shows better or supersedes goes to the bottom of the card order, which keeps it above the cards the user sent to the end; never delete it, and never move a pinned card or a user card for this reason\./,
  );

  const remakeInstruction = createTargetedRunInstruction("Claude Code", "sonnet", new Date(2026, 11, 10), "run-logs/targeted-remake.jsonl", {
    kind: "remake-card",
    runId: "tr-remake01",
    targetCardId: "growth-direction",
    feedback: "Shorter",
    outputManifestPath: "work/targeted-runs/tr-remake01/output-cards.json",
  });
  assert.match(remakeInstruction, /A direction card is the one card without a picture/);
  assert.match(remakeInstruction, /- direction: "restsOn" \(list of at least two existing card ids\)/);
  assert.match(remakeInstruction, shortTextRule);

  const exportInstruction = createExportReportInstruction({ reportTitle: "Report", boardName: "Board", notes: "", interestProfile: "", pinnedCards: [] });
  assert.match(exportInstruction, shortTextRule);
});

test("Stop all during AnalysisController handoff between running.delete and startTargetedRun never starts a stray analysis-result run", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-analysis-handoff-"));
  const boardsFolder = path.join(root, "boards");
  const dataFolder = path.join(root, "data");
  await Promise.all([mkdir(boardsFolder, { recursive: true }), mkdir(dataFolder, { recursive: true })]);

  const uvSetup = { uvFolders: UV_FOLDERS, dataFolder, uvDownload: pinUvDownload() };
  const store = new BoardStore(boardsFolder, DEFAULT_CHOICE, dataFolder);
  const python = new BoardPythonManager(uvSetup);
  let startRunCount = 0;
  class CountingAgent extends FakeAgentProgram {
    override startRun(request: RunRequest, reportProgress: (message: string) => void): AgentRun {
      startRunCount++;
      return super.startRun(request, reportProgress);
    }
  }
  const agentProgram = new CountingAgent([]);
  let analyses!: AnalysisController;
  const runs = new RunController(store, [agentProgram], 5, uvSetup, python, (boardId) => analyses.hasActiveAnalysis(boardId));
  analyses = new AnalysisController(store, runs, python);

  try {
    const sourceCsv = path.join(root, "input.csv");
    await writeFile(sourceCsv, "x,y\n1,2\n");
    const { id: boardId } = await store.createBoard({ name: "Handoff Race", sourcePaths: [sourceCsv], interestLine: "" });
    const boardFolder = await store.boardFolder(boardId);

    const cardId = "fit-analysis";
    const code = "print('ok')\n";
    await writeFile(
      path.join(boardFolder, "cards", `${cardId}.html`),
      '<!doctype html><html><head><meta name="card-width" content="1"></head><body><svg viewBox="0 0 100 60"></svg><h1>Fit</h1><p>Run fit.</p></body></html>',
    );
    await writeFile(
      path.join(boardFolder, "cards", `${cardId}.json`),
      JSON.stringify({
        kind: "suggestion",
        agentProgram: FAKE_AGENT_PROGRAM_NAME,
        model: "fake-model",
        date: "2026-12-10",
        reason: "Check fit.",
        code,
        packages: [],
        followUpQuestion: "Does it converge?",
      }),
    );
    await writeFile(path.join(boardFolder, "card-order.json"), JSON.stringify([cardId]) + "\n");

    let stopAllPromise: Promise<unknown> | undefined;
    let sawRunning = false;
    runs.events.on(BOARD_CHANGED, (changedBoardId: string) => {
      if (changedBoardId !== boardId) return;
      if (analyses.hasActiveAnalysis(boardId)) {
        sawRunning = true;
        return;
      }
      // Trigger Stop all right inside the handoff window: board.running has already been cleared,
      // and launchAnalysis is about to invoke runs.startTargetedRun on the very next statement.
      if (sawRunning && stopAllPromise === undefined) {
        stopAllPromise = Promise.all([analyses.stopBoardAnalyses(boardId), runs.stopAllBoardRuns(boardId)]);
      }
    });

    const suggestion = await store.readAnalysisSuggestion(boardId, cardId);
    analyses.startAnalysis(boardId, suggestion.boardFolder, cardId, suggestion.code, suggestion.packages, suggestion.durableState, suggestion.title);

    // Wait for the analysis to reach the handoff window and for Stop all to finish.
    const deadline = Date.now() + 15_000;
    while (stopAllPromise === undefined && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(stopAllPromise !== undefined, "expected Stop all to trigger during the analysis handoff window");
    await stopAllPromise;
    await new Promise((resolve) => setTimeout(resolve, 100));

    assert.equal(startRunCount, 0, "Stop all during handoff must never start a stray analysis-result run");
    assert.equal(runs.hasActiveTargetedRuns(boardId), false);
    const durable = await store.readCardDurableAnalysisState(boardId, cardId, runs.readActiveAnalysisResultCardIds(boardId));
    assert.equal(durable?.status, "conversion-failed");
    assert.equal(durable?.reason, "Stopped before creating result card");
  } finally {
    await Promise.all([analyses.stopAll(), runs.stopRuns()]);
    await rm(root, { recursive: true, force: true });
  }
});

test("RunController.stopRuns awaits active runs before closing all provider warm spares and shares shutdown across concurrent calls", async () => {
  const boardFolder = await makeBoardFolder();
  const events: string[] = [];
  let closeCalls = 0;
  let releaseClose!: () => void;
  const closeGate = new Promise<void>((resolve) => {
    releaseClose = resolve;
  });

  class CloseTrackingAgent extends SlowStartingAgentProgram {
    async close(): Promise<void> {
      closeCalls++;
      events.push("close-start");
      await closeGate;
      events.push("close-end");
    }
  }

  const agentProgram = new CloseTrackingAgent();
  const runs = new RunController(new BoardStore(tmpdir(), DEFAULT_CHOICE), [agentProgram], 5, {
    uvFolders: UV_FOLDERS,
    dataFolder: path.join(boardFolder, "data"),
    uvDownload: pinUvDownload(),
  });

  try {
    await runs.startRun("board", boardFolder);
    await agentProgram.modelsAsked;

    const firstStop = runs.stopRuns();
    const secondStop = runs.stopRuns();
    agentProgram.answerModels();

    const deadline = Date.now() + 5_000;
    while (closeCalls === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(closeCalls, 1, "concurrent stopRuns calls must share one close pass");
    assert.equal(agentProgram.startCount, 0, "stopped run must never start the agent program");
    assert.equal(runs.isRunning("board"), false, "active run must finish before agentProgram.close() starts");

    releaseClose();
    await Promise.all([firstStop, secondStop]);
    assert.deepEqual(events, ["close-start", "close-end"]);
  } finally {
    releaseClose();
    await rm(boardFolder, { recursive: true, force: true });
  }
});
