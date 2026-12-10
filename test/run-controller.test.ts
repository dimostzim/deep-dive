// Tests of the run controller that need an agent program which is slow to start.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AgentModel, AgentRun, RunRequest } from "../src/agent-programs/agent-program.ts";
import { FAKE_AGENT_PROGRAM_NAME, FakeAgentProgram } from "../src/agent-programs/fake-agent-program.ts";
import { BoardStore } from "../src/server/board-store.ts";
import { pinUvDownload } from "../src/server/python-environment.ts";
import { BoardBeingDeleted, RunController, TargetedRunAlreadyGoing } from "../src/server/run-controller.ts";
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
