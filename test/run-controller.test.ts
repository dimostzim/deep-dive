// Tests of the run controller that need an agent program which is slow to start.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AgentModel, AgentRun, RunRequest } from "../src/agent-programs/agent-program.ts";
import { FAKE_AGENT_PROGRAM_NAME, FakeAgentProgram } from "../src/agent-programs/fake-agent-program.ts";
import { AnalysisController } from "../src/server/analysis-controller.ts";
import { BoardStore } from "../src/server/board-store.ts";
import { BoardPythonManager, pinUvDownload } from "../src/server/python-environment.ts";
import { BOARD_CHANGED, BoardBeingDeleted, RunController, TargetedRunAlreadyGoing } from "../src/server/run-controller.ts";
import { createRunInstruction, createTargetedRunInstruction } from "../src/server/run-instruction.ts";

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
