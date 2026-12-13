// Tests of the run controller that need an agent program which is slow to start.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AgentModel, AgentRun, RunRequest } from "../src/agent-programs/agent-program.ts";
import { FAKE_AGENT_PROGRAM_NAME, FakeAgentProgram, type FakeCard } from "../src/agent-programs/fake-agent-program.ts";
import { FIXED_CARDS } from "../src/agent-programs/fake-cards.ts";
import {
  BoardStore,
  END_OF_RUN_MESSAGE_FILE,
  InvalidBoardRequest,
  readLastFinishedRun,
  STATED_LINE_PROPOSALS_FILE,
} from "../src/server/board-store.ts";
import { applyStatedLineProposal, CLOSED_OPEN_QUESTIONS_FILE, FINDINGS_ARCHIVE_FILE, findEarlierDecisions } from "../src/shared/board-memory.ts";
import { buildStyledSvg, CARD_STYLE, WONG_PALETTE } from "../src/server/figure-style.ts";
import { pinUvDownload } from "../src/server/python-environment.ts";
import type { CardRecord } from "../src/shared/card-record.ts";
import { BoardBeingDeleted, RunAlreadyGoing, RunController, TargetedRunAlreadyGoing } from "../src/server/run-controller.ts";
import {
  createExportReportInstruction,
  createFindingsRebuildInstruction,
  createInterestProfileUpdateInstruction,
  createRunInstruction,
  createTargetedRunInstruction,
  FINDINGS_REBUILD_INSTRUCTION_HEADER,
  FINDINGS_REBUILD_START,
  INTEREST_PROFILE_UPDATE_INSTRUCTION_HEADER,
  TARGETED_RUN_INSTRUCTION_HEADER,
  type TargetedRunInstructionOptions,
} from "../src/server/run-instruction.ts";

const DEFAULT_CHOICE = { agentProgram: FAKE_AGENT_PROGRAM_NAME, model: "fake-model", effort: "none" };
const UV_FOLDERS = [fileURLToPath(new URL("stand-in-uv", import.meta.url))];
/** The run's log named in an interest profile update instruction. */
const RUN_LOG_FILE = "run-logs/interest-profile-update.jsonl";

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

/** The interest profile the fake agent program writes with these stated open questions. */
function makeFakeInterestProfile(...openQuestions: string[]): string {
  return `## Goal\n- Find what the sources show about the questions below.\n\n## Open questions\n${openQuestions.map((question) => `- [stated] ${question}\n`).join("")}\n## Out of scope\n\n## How to show results\n`;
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
  assert.deepEqual((await readdir(boardFolder)).filter((name) => name !== "data"), ["cards", "cards-before-evidence-rules.json", "cards-before-last-run.json", "cards-before-result-rules.json", "cards-before-short-question-rules.json", "sources"]);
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
    await assert.rejects(() => runs.requestRun("board", boardFolder, runs.readStopGeneration("board")), BoardBeingDeleted);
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
      () => runs.runExportReportSynthesis("board", boardFolder, [], "", [], "Synthesize"),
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

test("run instructions guide tool-name-free subagent fan-out across board updates, prompts, and web searches, let a board run neither remove a suggestion card nor change a user card, and put a result from a replaced source into a new card", () => {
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
  assert.doesNotMatch(boardInstruction, /remove[^.]*suggestion card/i);
  assert.doesNotMatch(boardInstruction, /unless the user explicitly asks/i);
  assert.match(boardInstruction, /When the user asks for a change of a user card, make a new card with the change and leave the user card as it is\./);
  assert.match(
    boardInstruction,
    /Put a result made from a source that was replaced by another version into a new card under a new id, and leave the files of the earlier card made from that source as they are: a card that is not shown because a source it was made from was removed or replaced by another version stays not shown whatever is written under its id/,
  );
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

test("every run that can make a computed card leaves the board's own figure style module out of packageVersions", () => {
  const packageVersionsRule =
    /"packageVersions": \{"python": "<only the version number that `python\/python --version` reports, such as 3\.12\.13>", "<package>": "<version>"\}: python always, also when the code imports no installed package, and every installed package the code imported, with the name and version that `python\/uv pip list` reports; leave out Python's standard library and the board's built-in figure_style module/;
  const date = new Date(2026, 11, 11);
  const outputManifestPath = "work/targeted-runs/tr-1/output-cards.json";
  const targetedOptions: TargetedRunInstructionOptions[] = [
    { kind: "prompt", runId: "tr-1", promptText: "compare the strains", outputManifestPath },
    { kind: "source-ingest", runId: "tr-1", sourceName: "growth.csv", isNewBoard: false, cardIdPrefix: "growth-", outputManifestPath },
    { kind: "remake-card", runId: "tr-1", targetCardId: "doubling", feedback: "Shorter", outputManifestPath },
    { kind: "spec", runId: "tr-1", specId: "spec-1", specFile: "specs/spec-1.md", runFolder: "spec-runs/tr-1", estimateOutOfDate: false, cardIdPrefix: "s-", outputManifestPath },
  ];
  for (const options of targetedOptions) {
    assert.match(createTargetedRunInstruction("Codex", "gpt-6.2-sol", date, "run-logs/run.jsonl", options), packageVersionsRule, options.kind);
  }
  assert.match(createRunInstruction("Codex", "gpt-6.2-sol", date, { interactionLogLines: 0, sources: [] }, undefined, "run-logs/run.jsonl"), packageVersionsRule);
});

test("every place the instruction of a run tells it to write a card is one that run may write: a remake and a redo these never write the files of a card on the board, and a remade direction card gets the board run's supports and against rules", () => {
  const date = new Date(2026, 11, 13);
  const outputManifestPath = "work/targeted-runs/tr-1/output-cards.json";
  const remadeCardFolder = "work/targeted-runs/tr-1/remade-card/";
  // A clause that tells the run to write, and every path in the cards folder it names.
  const writeClause = /\bwrite\b|\bWrite\b|Modify ONLY|The card file is/;
  const liveCardPaths = (instruction: string) =>
    instruction
      .split(/\n|[;,] /)
      .filter((clause) => writeClause.test(clause))
      .flatMap((clause) => [...clause.matchAll(/(?<![\w/-])cards\/[^\s"`),:;]*/g)].map((match) => match[0].replace(/\.$/, "")));
  const runs: { options: TargetedRunInstructionOptions; allowedLivePaths: string[] }[] = [
    { options: { kind: "remake-card", runId: "tr-1", targetCardId: "doubling", feedback: "Shorter", outputManifestPath }, allowedLivePaths: ["cards/<new-card-id>.html", "cards/<new-card-id>.json"] },
    { options: { kind: "redo-cards", runId: "tr-1", targetCardIds: ["doubling"], question: "Which phase?", answer: "Lag phase", restsOn: {}, outputManifestPath }, allowedLivePaths: [] },
  ];
  for (const { options, allowedLivePaths } of runs) {
    const instruction = createTargetedRunInstruction("Codex", "gpt-6.2-sol", date, "run-logs/run.jsonl", options);
    assert.deepEqual(liveCardPaths(instruction).filter((cardPath) => !allowedLivePaths.includes(cardPath)), [], options.kind);
    assert.ok(instruction.includes(`The card file is ${remadeCardFolder}<card-id>.html`), options.kind);
    assert.ok(instruction.includes(`write_card_html("${remadeCardFolder}<card-id>.html"`), options.kind);
  }
  // The runs that make new cards in the cards folder are still told to write there.
  for (const options of [
    { kind: "prompt", runId: "tr-1", promptText: "compare the strains", outputManifestPath },
    { kind: "source-ingest", runId: "tr-1", sourceName: "growth.csv", isNewBoard: false, cardIdPrefix: "growth-", outputManifestPath },
  ] satisfies TargetedRunInstructionOptions[]) {
    assert.ok(liveCardPaths(createTargetedRunInstruction("Codex", "gpt-6.2-sol", date, "run-logs/run.jsonl", options)).includes("cards/<card-id>.html"), options.kind);
  }
  const boardInstruction = createRunInstruction("Codex", "gpt-6.2-sol", date, { interactionLogLines: 0, sources: [] }, undefined, "run-logs/run.jsonl");
  const resultLinkRules = [
    /"supports": the card id of the result that most strongly supports the conclusion/,
    /"against", only when a result speaks against the conclusion: the card id of the strongest such result, or of the one the limitation is about; never invent one/,
    /"supports" and "against" each name an extracted, computed or user card that "restsOn" leads to, directly or through insight or direction cards, and the app shows its title below the card as a link to it/,
  ];
  for (const instruction of [boardInstruction, ...runs.map(({ options }) => createTargetedRunInstruction("Codex", "gpt-6.2-sol", date, "run-logs/run.jsonl", options))]) {
    for (const rule of resultLinkRules) assert.match(instruction, rule);
  }
});

test("only a prompt run is told to name an existing card that answers a part of the prompt instead of making it again", () => {
  const date = new Date(2026, 11, 12);
  const outputManifestPath = "work/targeted-runs/tr-1/output-cards.json";
  const namedCardsRule = /When a card that already exists answers a part of the prompt, whether it is on the board, under More results or under Set aside, do not make it again: name it in the same file, adding "namedCards"/;
  const promptInstruction = createTargetedRunInstruction("Codex", "gpt-6.2-sol", date, "run-logs/run.jsonl", { kind: "prompt", runId: "tr-1", promptText: "compare the strains", outputManifestPath });
  assert.match(promptInstruction, namedCardsRule);
  assert.match(promptInstruction, /"sentence": "<one sentence of at most 25 words that says which part of the prompt the card answers>"/);
  assert.match(promptInstruction, /The app refuses a new extracted card that shows the same figure or table on the same page of the same source as an existing extracted card/);
  const remakeInstruction = createTargetedRunInstruction("Codex", "gpt-6.2-sol", date, "run-logs/run.jsonl", { kind: "remake-card", runId: "tr-1", targetCardId: "doubling", feedback: "Shorter", outputManifestPath });
  assert.doesNotMatch(remakeInstruction, /namedCards/);
  assert.doesNotMatch(createRunInstruction("Codex", "gpt-6.2-sol", date, { interactionLogLines: 0, sources: [] }, undefined, "run-logs/run.jsonl"), /namedCards/);
});

test("every targeted run may create the board's Python environment when it does not exist yet, and change it through the board's uv command", () => {
  const date = new Date(2026, 11, 12);
  const outputManifestPath = "work/targeted-runs/tr-1/output-cards.json";
  const targetedOptions: TargetedRunInstructionOptions[] = [
    { kind: "prompt", runId: "tr-1", promptText: "compare the strains", outputManifestPath },
    { kind: "source-ingest", runId: "tr-1", sourceName: "growth.csv", isNewBoard: true, cardIdPrefix: "growth-", outputManifestPath },
    { kind: "remake-card", runId: "tr-1", targetCardId: "doubling", feedback: "Shorter", outputManifestPath },
    { kind: "spec", runId: "tr-1", specId: "spec-1", specFile: "specs/spec-1.md", runFolder: "spec-runs/tr-1", estimateOutOfDate: false, cardIdPrefix: "s-", outputManifestPath },
  ];
  for (const options of targetedOptions) {
    const instruction = createTargetedRunInstruction("Codex", "gpt-6.2-sol", date, "run-logs/run.jsonl", options);
    assert.match(instruction, /- Modify ONLY [^\n]*the board's Python environment python\/env\/ through python\/uv,/, options.kind);
    assert.match(instruction, /`python\/uv venv` creates the board's Python environment, python\/env\/, when it does not exist yet/, options.kind);
  }
});

test("every run that writes card records names a file in the sources folder by its file name alone, and a source ingest gives that name", () => {
  const sourceFileNameRule = /A card record names a file in sources\/ \("source", "inputFiles" and the "source" of "originalFigure"\) by its file name alone, such as "paper\.pdf", never "sources\/paper\.pdf"/;
  const date = new Date(2026, 11, 11);
  const outputManifestPath = "work/targeted-runs/tr-1/output-cards.json";
  const targetedOptions: TargetedRunInstructionOptions[] = [
    { kind: "prompt", runId: "tr-1", promptText: "compare the strains", outputManifestPath },
    { kind: "source-ingest", runId: "tr-1", sourceName: "paper.pdf", isNewBoard: false, cardIdPrefix: "paper-", outputManifestPath },
    { kind: "source-ingest", runId: "tr-1", sourceName: "growth.csv", isNewBoard: false, cardIdPrefix: "growth-", outputManifestPath },
    { kind: "remake-card", runId: "tr-1", targetCardId: "doubling", feedback: "Shorter", outputManifestPath },
    { kind: "spec", runId: "tr-1", specId: "spec-1", specFile: "specs/spec-1.md", runFolder: "spec-runs/tr-1", estimateOutOfDate: false, cardIdPrefix: "s-", outputManifestPath },
  ];
  for (const options of targetedOptions) {
    assert.match(createTargetedRunInstruction("Codex", "gpt-6.2-sol", date, "run-logs/run.jsonl", options), sourceFileNameRule, options.kind);
  }
  assert.match(createRunInstruction("Codex", "gpt-6.2-sol", date, { interactionLogLines: 0, sources: [] }, undefined, "run-logs/run.jsonl"), sourceFileNameRule);
  assert.match(createTargetedRunInstruction("Codex", "gpt-6.2-sol", date, "run-logs/run.jsonl", targetedOptions[1]!), /"extracted" cards with "source": "paper\.pdf"/);
  assert.match(createTargetedRunInstruction("Codex", "gpt-6.2-sol", date, "run-logs/run.jsonl", targetedOptions[2]!), /"computed" cards with "inputFiles": \["growth\.csv"\]/);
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
  assert.match(boardInstruction, /rewritten from its current text and the lines of the log that the interest profile learns from, named above, in this form:/);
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

  const updateInstruction = createInterestProfileUpdateInstruction(1, 3, RUN_LOG_FILE);
  assert.match(updateInstruction, /^You are updating the interest profile of one board/);
  assert.match(updateInstruction, /^The interest profile learns from lines 2 to 3 of the log, including the lines that targeted runs handled\. /m);
  assert.match(updateInstruction, /^## Goal\n- <one sentence/m);
  assert.match(updateInstruction, /Goal holds 1 line; Goal, Open questions and Out of scope hold at most 10 lines together, How to show results at most 3/);
  assert.match(updateInstruction, /It does not describe the user, record what the user did, or hold results; results go to the findings note, findings\.md\./);
  assert.match(
    updateInstruction,
    /Never drop or reword a \[stated\] line, or move it to another section, even when you think it is outdated: only the user changes it\. The one exception is a \[stated\] line that ends with "\(question: <card id>\)": a later answer to that question card replaces it\./,
  );
  assert.match(updateInstruction, /^- "pin": an inferred line that this direction matters\. "thumbs-up": the same, weaker\./m);
  assert.match(updateInstruction, /^- An open question that a result answered, but that no line of the findings note \(findings\.md\) answers yet, stays in place: the next board run writes the finding\. A \[stated\] open question stays until the user accepts your proposal to retire it\.$/m);
  assert.match(updateInstruction, /^- An inferred question the user puts out of scope leaves Open questions; for a \[stated\] one, propose retiring it\.$/m);
  assert.doesNotMatch(updateInstruction, /^## Established/m);
  assert.match(updateInstruction, /Each statement makes at most 3 new \[stated\] lines\./);
  assert.match(
    updateInstruction,
    /^- A spec: "dismiss-spec" is an inferred lack of interest in that analysis; "edit-spec" is at most an inferred line, since the spec says what the user wants from that one analysis, not where the board should go; "run-spec" is an inferred interest in that analysis\.$/m,
  );
  assert.doesNotMatch(updateInstruction, /The app did not accept/);
  assert.match(boardInstruction, /^- Direction card: where the work stands and what to test next, from the findings in the findings note \(findings\.md\)/m);
  // Only a board run writes the findings note, and every run reads it instead of rereading every card.
  assert.match(boardInstruction, /^- findings\.md, if it exists: the findings note, what this board has established, each finding naming the cards behind it\. Read it for what is known instead of rereading every card\.$/m);
  assert.match(boardInstruction, /^- findings\.md: the findings note, rewritten \(never only appended to\) from its current text and the cards, in this form:\n## Established\n- <a result in one sentence> \(cards: <card id>, <card id>\)$/m);
  assert.match(boardInstruction, /At most 30 lines, each one sentence of at most 200 characters before its cards: short and insightful, no filler/);
  assert.match(boardInstruction, /a dead end names its cards when it has any\. A question card is not a result: no finding names one\./);
  assert.match(boardInstruction, /^- "pin": the finding behind the card stays word for word in its section, also when the note is full; when a result contradicts it, put \[disputed\] after its dash and add the result as a finding of its own\./m);
  assert.match(boardInstruction, /^- "thumbs-down" with a "reason" that says it is wrong: put \[disputed\] after the dash of the finding\./m);
  assert.match(boardInstruction, /when it is full drop the weakest finding, never a \[stated\] line or one behind a pinned card\./);
  assert.match(boardInstruction, /^- An inferred open question that a result answers leaves the interest profile and enters the findings note: a line of your rewrite of the findings note answers it only when the app accepts that rewrite\. A \[stated\] open question that a result answers stays until the user accepts your proposal to retire it\.$/m);
  assert.match(boardInstruction, /^- "edit-interest-profile" and "edit-findings": the user edited interest-profile\.md or findings\.md/m);
  const promptInstruction = createTargetedRunInstruction("Codex", "gpt-6.2-sol", new Date(2026, 11, 10), "run-logs/run.jsonl", {
    kind: "prompt",
    runId: "tr-abc123",
    promptText: "compare the strains",
    outputManifestPath: "work/targeted-runs/tr-abc123/output-cards.json",
  });
  assert.match(promptInstruction, /NEVER modify card-order\.json, interest-profile\.md, findings\.md,/);
  assert.match(promptInstruction, /^- findings\.md, if it exists: the findings note/m);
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
    assert.equal(await readFile(path.join(boardFolder, "interest-profile.md"), "utf8"), makeFakeInterestProfile("compare the strains"));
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
    assert.equal(await readFile(path.join(boardFolder, "interest-profile.md"), "utf8"), makeFakeInterestProfile("compare the strains", "why is strain C slow"));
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
      await runs.saveMemoryFile(boardId, "interest-profile", { text: "growth on glucose\n" });
      assert.equal(readUpdateCount(), 1);
      assert.deepEqual(runs.readTargetedRunReports(boardId), []);
      assert.equal(await readFile(path.join(boardFolder, "interest-profile.md"), "utf8"), "growth on glucose\n");
      assert.equal((await readLastFinishedRun(boardFolder, dataFolder))?.interestProfileLines, undefined);

      agentProgram.letGo();
      await runs.startRun(boardId, boardFolder);
      await waitUntil(isIdle);
      const learned = promptDuringUpdate ? ["compare the strains", "why is strain C slow"] : ["compare the strains"];
      // The prompts came before the user's edit, so they add stated lines to it.
      assert.equal(await readFile(path.join(boardFolder, "interest-profile.md"), "utf8"), makeFakeInterestProfile("growth on glucose", ...learned));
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
    assert.equal(await readFile(path.join(boardFolder, "interest-profile.md"), "utf8"), makeFakeInterestProfile("compare the strains", "why is strain C slow"));
  } finally {
    agentProgram.letGo();
    await runs.stopRuns();
    await rm(root, { recursive: true, force: true });
  }
});

test("the board run and the runs that only rewrite the interest profile or the findings note say alike where to read the file and where to write the rewrite", () => {
  const rule = (file: string, candidatePath: string) =>
    `\nRead ${file} in the board folder, but write your rewrite of it to ${candidatePath}, never to ${file} in the board folder: the app checks the rewrite there and then puts it in the board folder.`;
  const profilePath = "/data/memory-staging/board/run-a/interest-profile.md";
  const findingsPath = "/data/memory-staging/board/run-a/findings.md";
  const boardInstruction = createRunInstruction("Codex", "gpt-6.2-sol", new Date(2026, 11, 11), { interactionLogLines: 0, sources: [] }, undefined, "run-logs/run.jsonl", [], [], [], [], [], false, {}, undefined, {
    "interest-profile": profilePath,
    findings: findingsPath,
  });
  assert.match(boardInstruction, /Write only inside the board folder, except your rewrites of interest-profile\.md and findings\.md, the files next to them that "Files to write at the end" names, and temporary files next to them\./);
  assert.ok(boardInstruction.includes(rule("interest-profile.md", profilePath)));
  assert.ok(boardInstruction.includes(rule("findings.md", findingsPath)));
  assert.ok(createInterestProfileUpdateInstruction(0, 2, RUN_LOG_FILE, undefined, profilePath).includes(rule("interest-profile.md", profilePath)));
  // The update writes the profile only to its private place, but appends the withdrawals of settled question cards to its run's log.
  assert.ok(
    createInterestProfileUpdateInstruction(0, 2, RUN_LOG_FILE, undefined, profilePath).includes(
      `Write only to ${profilePath}, the files next to it that "File to write" names, and temporary files next to them, and append lines only to the run's log, ${RUN_LOG_FILE}.`,
    ),
  );
  assert.ok(createFindingsRebuildInstruction({ pinnedCardIds: [], thumbsUpCardIds: [] }, [], undefined, findingsPath).includes(rule("findings.md", findingsPath)));
  assert.ok(createFindingsRebuildInstruction({ pinnedCardIds: [], thumbsUpCardIds: [] }, [], undefined, findingsPath).includes(`Write only to ${findingsPath} and temporary files next to it.`));
});

test("run instructions define the question card, its record and its cap, say what an answer and a declined question mean, and make an answer a stated line of the interest profile", () => {
  const boardInstruction = createRunInstruction("Codex", "gpt-6.2-sol", new Date(2026, 11, 11), { interactionLogLines: 0, sources: [] }, undefined, "run-logs/run.jsonl");
  assert.match(
    boardInstruction,
    /Question card: one question to the user, only when at least two next actions are each supported by cards on the board and the choice between them depends on what the user wants, which the cards cannot tell\. Ask no question when one option is clearly better on the evidence: do it, or make it the next test of the direction card\./,
  );
  assert.match(
    boardInstruction,
    /Never ask what the sources, the cards, the interest profile or the findings note already answer, never ask only for a confirmation of what you would do anyway, never ask a generic question/,
  );
  assert.match(boardInstruction, /When you decide not to ask and propose a spec for the next step, write the options you did not ask about into that spec, as alternative steps or alternative outcomes/);
  assert.match(
    boardInstruction,
    /At most 2 question cards are open at a time, which every question card in cards\/ that is not in removed-cards\.json is, other than those whose card id starts with "start-up-question-"; make one only while fewer are\. As a run ends, the app takes off a question card beyond these 2, and one that asks again a question that was asked\./,
  );
  const questionCheck =
    /Check again every question card in cards\/ that is not in removed-cards\.json, using findings\.md and interest-profile\.md: when an answer to another question card, a finding or the interest profile has settled it, or the sources or the cards now answer it, withdraw it with one line appended to the run's log, (\S+), with a shell command such as `echo '\{"withdrawnQuestion":"<card id>","reason":"<what settled it, in one line>"\}' >> \1`, writing each single quote in it as \\u0027; the app then takes it off the board\. Never remove or change its files\./;
  assert.equal(questionCheck.exec(boardInstruction)?.[1], "run-logs/run.jsonl");
  assert.match(boardInstruction, /A question card's <body> holds the question in <h1>, and nothing else: the app draws its why, its options and a field for a typed answer below the card, so put none of them in the card file/);
  assert.match(
    boardInstruction,
    /A question card's record also has:\n- "question": the question, as in its <h1>\n- "why": what the choice changes, which only the user can decide and the cards cannot tell\n- "options": 2 to 4 answers the user can pick, each \{"answer": "<a label>", "restsOn": \[<the ids of the cards on the board that support picking it>\]\}; at least two options each rest on cards, at least one of them an extracted, computed or user card, or an insight or direction card that rests on one; a suggestion or question card is no evidence\n- "recommendedAnswer": the "answer" of the option you recommend, copied exactly\n- "restsOn": a list of the ids of the cards on the board the question is about, at least one\nA question is quick to answer: "question" is one line of at most 12 words and names no file and no sheet; the "answer" of each option is a label of at most 8 words and nothing else; "why" is one sentence of at most 30 words that says what the choice changes, and may name a file or a sheet\. The app counts the words and refuses a question with a longer text; it never shortens one\. For example: \{"question":"Which phase of growth should the first analyses follow\?","why":"[^"]+","options":\[\{"answer":"Lag phase"\},\{"answer":"Exponential phase"\},\{"answer":"Both equally"\}\],"recommendedAnswer":"Lag phase"\}\n/,
  );
  assert.doesNotMatch(boardInstruction, /"effect"|"preference"/);
  assert.match(boardInstruction, /- "answer-question": the user answered the question card "cardId": "question" is its question, and "answer" the user's answer/);
  assert.match(boardInstruction, /Do what the chosen answer asks, read with the card record's "question" and "why", or what the typed answer asks, such as writing the specs it calls for/);
  assert.match(boardInstruction, /On a question card, it means the user declined the question: never ask it, or a question like it, again\./);
  assert.match(boardInstruction, /removed-cards\.json, if it exists: the ids of cards the user removed, of cards that remade cards replaced, and of question cards the user answered, a run withdrew or the app took off/);
  assert.match(boardInstruction, /A card record other than a question card's, which is itself a question, may also have:\n- "followUpQuestion", only when/);
  const statedAnswerRule =
    /- "answer-question": a \[stated\] line that states the "answer" to the "question" as where the work goes, in a sentence that reads without the question, and ends with the question card's "cardId", such as ".*\(question: growth-question\)"; a later answer to the same question card replaces that line\./;
  assert.match(boardInstruction, statedAnswerRule);
  const updateInstruction = createInterestProfileUpdateInstruction(0, 2, RUN_LOG_FILE);
  assert.match(updateInstruction, statedAnswerRule);
  assert.match(updateInstruction, /An "answer-question" line holds the "question" of a question card and the user's "answer"\./);
  // An answer can settle another question card, so the update that follows each answer checks them too.
  assert.equal(questionCheck.exec(updateInstruction)?.[1], RUN_LOG_FILE);
  assert.match(updateInstruction, /Change no other file of the board folder, except the lines you append to the run's log\./);
});

test('run instructions define the direction card, allow insight cards a few sentences or bullet points, ask for short insightful text and the name "analysis plan" everywhere, and move superseded cards to the bottom', () => {
  const shortTextRule = /Short, insightful text: .*write no filler, and never restate in words what a figure already shows/;
  const specNameRule = /Name a spec \(a plan for a long analysis\) "analysis plan" in every text the user reads, such as a card, a spec, the findings note, the interest profile or a report\./;
  const boardInstruction = createRunInstruction("Codex", "gpt-6.2-sol", new Date(2026, 11, 10), { interactionLogLines: 0, sources: [] }, undefined, "run-logs/run.jsonl");
  assert.match(boardInstruction, /Make cards of these six kinds only/);
  assert.match(
    boardInstruction,
    /in three parts of its card record: the conclusion that the cards it rests on have in common; its strongest limitation or a competing explanation, naming the cards on the board that speak against the conclusion when there are any; and the next test, the one observation or analysis that would tell the conclusion and the limitation apart\./,
  );
  assert.match(
    boardInstruction,
    /The cards it rests on lead to at least two independent results: an insight or direction card counts as the results it rests on, so a result and an insight that restates it are one result; extracted cards of one figure of one source, whatever the panel, are one result, and so are computed cards with the same input files and code\./,
  );
  assert.match(
    boardInstruction,
    /When the next test is an analysis that a spec can carry out, name that spec in its card record: a spec already in work\/jobs\/, or one new spec that you write in this run \(see "Specs for long analyses"\)\. One next test, not a list\./,
  );
  assert.match(boardInstruction, /When the results support two directions and only what the user wants tells them apart, write a question card instead\./);
  assert.match(boardInstruction, /No direction yet is a valid state: make no direction card while the results do not support one\./);
  assert.match(
    boardInstruction,
    /Keep at most one current direction card, and rewrite it under its card id only after materially new evidence since it was made: a new source, a finished run of a spec, a corrected or disputed finding, or a new answer to a question card\./,
  );
  assert.match(boardInstruction, /Never overwrite or remove a pinned direction card: it stays as a snapshot, and a changed direction goes into a new direction card beside it/);
  assert.match(boardInstruction, /After the user gave a direction card a thumbs down, make no direction card again until new sources or new cards arrive/);
  assert.match(boardInstruction, /A direction card's <body> holds the direction in one line in <h1>, and nothing else: the app shows its conclusion, limitation and next test from its card record, and the link to its spec, below the card\./);
  assert.match(
    boardInstruction,
    /A direction card's record also has:\n- "restsOn": a list of the ids of the cards on the board it rests on, which lead to at least two independent results, and the cards that speak against the conclusion\n- "conclusion": [^\n]+\n- "limitation": [^\n]+\n- "nextTest": [^\n]+\n- "nextTestSpec", only when a spec carries out the next test: its spec id\n/,
  );
  assert.match(boardInstruction, /Insight card: what follows from the cards it rests on, in a few sentences or bullet points/);
  assert.doesNotMatch(boardInstruction, /Insight card:[^\n]*at most two sentences/);
  assert.match(boardInstruction, shortTextRule);
  assert.match(boardInstruction, specNameRule);
  assert.match(
    boardInstruction,
    /A card that a newer card shows better or supersedes goes to the bottom of the card order, which keeps it out of Set aside; never delete it, and never move a pinned card or a user card for this reason\./,
  );

  const remakeInstruction = createTargetedRunInstruction("Claude Code", "sonnet", new Date(2026, 11, 10), "run-logs/targeted-remake.jsonl", {
    kind: "remake-card",
    runId: "tr-remake01",
    targetCardId: "growth-direction",
    feedback: "Shorter",
    outputManifestPath: "work/targeted-runs/tr-remake01/output-cards.json",
  });
  assert.match(remakeInstruction, /A direction card has no picture: its <body> holds the direction in one line in <h1>, and nothing else/);
  assert.match(remakeInstruction, /- direction, whose "restsOn" leads to at least two independent results \([^\n]+\):\n  - "restsOn": [^\n]+\n  - "conclusion": [^\n]+\n  - "limitation": [^\n]+\n  - "nextTest": [^\n]+\n  - "nextTestSpec", [^\n]+\n  - "supports": [^\n]+\n  - "against", [^\n]+/);
  assert.match(remakeInstruction, shortTextRule);
  assert.match(remakeInstruction, specNameRule);
  assert.match(
    remakeInstruction,
    /- Never change or remove cards\/growth-direction\.html or cards\/growth-direction\.json: once the run has ended, the app checks the remade cards and then decides whether "growth-direction" stays on the board\./,
  );
  assert.match(remakeInstruction, /write the remade card file and its full card record as work\/targeted-runs\/tr-remake01\/remade-card\/growth-direction\.html and work\/targeted-runs\/tr-remake01\/remade-card\/growth-direction\.json/);
  assert.doesNotMatch(remakeInstruction, /remove cards\/growth-direction\.html and/);
  assert.match(boardInstruction, /Only the app's own run for that request remakes the card, so do not remake, rewrite or split the card for the line, and leave the files of the card "cardId" as they are\./);

  const exportInstruction = createExportReportInstruction({ reportTitle: "Report", boardName: "Board", notes: "", interestProfile: "", pinnedCards: [], parts: [], isCurrentDirectionLeftOut: false });
  assert.match(exportInstruction, shortTextRule);
  assert.match(exportInstruction, specNameRule);
  assert.match(createInterestProfileUpdateInstruction(0, 2, RUN_LOG_FILE), specNameRule);
  assert.match(createFindingsRebuildInstruction({ pinnedCardIds: [], thumbsUpCardIds: [] }, []), specNameRule);
});

test("every instruction that makes cards asks for a follow-up question only when the card raises one, gives each card kind the same job and caption rule, draws no picture in place of a paper's figure, and lets a search or a prompt make no card", () => {
  const date = new Date(2026, 11, 12);
  const boardInstruction = createRunInstruction("Codex", "gpt-6.2-sol", date, { interactionLogLines: 0, sources: ["paper.pdf"] }, undefined, "run-logs/run.jsonl");
  const targeted = (options: TargetedRunInstructionOptions) => createTargetedRunInstruction("Codex", "gpt-6.2-sol", date, "run-logs/targeted.jsonl", options);
  const outputManifestPath = "work/targeted-runs/tr-abcdef12/output-cards.json";
  const ingestInstruction = targeted({ kind: "source-ingest", runId: "tr-abcdef12", sourceName: "paper.pdf", isNewBoard: true, cardIdPrefix: "s-abcdef-", outputManifestPath });
  const webSearchInstruction = targeted({ kind: "web-search", runId: "tr-abcdef12", outputManifestPath });
  const promptInstruction = targeted({ kind: "prompt", runId: "tr-abcdef12", promptText: "Compare the strains", outputManifestPath });
  const followUpRule = '"followUpQuestion", only when the card raises a specific next question that it does not answer: that question, which fills the prompt box of the enlarged card. Otherwise leave it out';
  const captionRule = '"caption": the caption of the figure or table, copied word for word from the source, from its label on';
  const jobs = [
    "Extracted card: one readable panel of a figure, or a table or a piece of code, from a PDF source, shown as a crop of the original page. Never redraw, retype or restyle it. Its title says in a few words why what it shows matters to the goal in the interest profile, such as \"Strain C lags 2 h longer than strains A and B\", not only what it shows, such as \"Lag phase across strains\"",
    "Computed card: a new result calculated from data files in sources/, such as tables of measurements, shown as a figure drawn from the result. Its text names the comparison, the units and, when the data allow it, the uncertainty",
    "Insight card: what follows from the cards it rests on, in a few sentences or bullet points, shown with clear versions of those cards (their crops, or the figure of a computed card as an <img> of its <svg>). A connection that was looked for and not found is an insight when knowing that is informative.",
  ];
  const suggestionFigureRule = "Otherwise it has no picture and shows only its title and the reason as text: never draw a picture in place of a figure";
  for (const instruction of [boardInstruction, ingestInstruction, webSearchInstruction, promptInstruction]) {
    assert.ok(instruction.includes(followUpRule));
    assert.doesNotMatch(instruction, /one question the user could ask next|one specific follow-up question/);
    assert.ok(instruction.includes(captionRule));
    for (const job of jobs) assert.ok(instruction.includes(job), job);
    assert.ok(instruction.includes(suggestionFigureRule));
    assert.doesNotMatch(instruction, /<svg> picture for the card|<svg> preview card|key figure as an <img> when one could be fetched, or an <svg>/);
  }
  assert.match(webSearchInstruction, /Look for up to 4 external papers or online resources not yet on the board that each address a gap: one of the Open questions of the interest profile, something the findings note leaves open, or the user's query\. One good source is enough, and none is a valid result/);
  assert.match(webSearchInstruction, /"reason": the gap on this board that the paper or online resource addresses, and how, in one or two sentences\./);
  assert.match(webSearchInstruction, /When no source addresses a gap, make no card and write `\[\]`: the app then tells the user that nothing new qualified\./);
  assert.doesNotMatch(webSearchInstruction, /2 to 4/);
  assert.match(boardInstruction, /official tool\/protocol pages\. Look for up to 4 external papers or online resources/);
  for (const instruction of [boardInstruction, promptInstruction]) {
    assert.match(instruction, /When nothing new is worth showing, make no card: the app then tells the user that nothing new qualified\./);
  }
  assert.match(promptInstruction, /rename it into place; write `\[\]` when you made and brought back none\)\./);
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

/**
 * A fake agent program whose board runs, interest profile updates and rebuilds of the findings note end by writing the
 * interest profile or the findings note as the test says, and whose targeted runs end by writing them as the test
 * says, although they may not.
 */
class MemoryWritingAgentProgram extends FakeAgentProgram {
  profile: string | undefined;
  findings: string | undefined;
  /** What its board runs and interest profile updates write as their proposals to change stated lines. */
  proposals: unknown[] | undefined;
  /** What its board runs and interest profile updates write as the open questions their rewrite took out. */
  closedQuestions: unknown[] | undefined;
  targetedRunWrites: { profile?: string; findings?: string } = {};
  /** Holds its interest profile updates once they have written the interest profile, until `letGoUpdates`. */
  holdsInterestProfileUpdates = false;
  /** Holds its rebuilds of the findings note once they have written it, until `letGoUpdates`. */
  holdsFindingsRebuilds = false;
  /** The instructions of its board runs, interest profile updates and rebuilds of the findings note, oldest first. */
  readonly instructions: string[] = [];
  private readonly letGoHeldUpdates: (() => void)[] = [];

  override startRun(request: RunRequest, reportProgress: (message: string) => void): AgentRun {
    const run = super.startRun(request, reportProgress);
    const writeBoardFiles = async ({ profile, findings }: { profile?: string; findings?: string }) => {
      if (profile !== undefined) await writeFile(path.join(request.boardFolder, "interest-profile.md"), profile);
      if (findings !== undefined) await writeFile(path.join(request.boardFolder, "findings.md"), findings);
    };
    const writeCandidateFiles = async ({ profile, findings, proposals, closedQuestions }: { profile?: string; findings?: string; proposals?: unknown[]; closedQuestions?: unknown[] }) => {
      if (profile !== undefined) {
        await writeFile(request.memoryCandidatePaths?.["interest-profile"] ?? path.join(request.boardFolder, "interest-profile.md"), profile);
      }
      const profileCandidatePath = request.memoryCandidatePaths?.["interest-profile"];
      if (proposals !== undefined && profileCandidatePath !== undefined) {
        await writeFile(path.join(path.dirname(profileCandidatePath), STATED_LINE_PROPOSALS_FILE), JSON.stringify(proposals));
      }
      if (closedQuestions !== undefined && profileCandidatePath !== undefined) {
        await writeFile(path.join(path.dirname(profileCandidatePath), CLOSED_OPEN_QUESTIONS_FILE), JSON.stringify(closedQuestions));
      }
      if (findings !== undefined) {
        await writeFile(request.memoryCandidatePaths?.findings ?? path.join(request.boardFolder, "findings.md"), findings);
      }
    };
    if (request.instruction.startsWith(TARGETED_RUN_INSTRUCTION_HEADER)) {
      const writes = this.targetedRunWrites;
      return { done: run.done.then(() => writeBoardFiles(writes)), stop: run.stop };
    }
    this.instructions.push(request.instruction);
    const isHeld =
      (this.holdsInterestProfileUpdates && request.instruction.startsWith(INTEREST_PROFILE_UPDATE_INSTRUCTION_HEADER)) ||
      (this.holdsFindingsRebuilds && request.instruction.startsWith(FINDINGS_REBUILD_INSTRUCTION_HEADER));
    let letGo = () => {};
    const held = new Promise<void>((resolve) => (letGo = resolve));
    const done = run.done.then(async () => {
      await writeCandidateFiles(this);
      if (!isHeld) return;
      this.letGoHeldUpdates.push(letGo);
      await held;
    });
    const stop = async () => {
      letGo();
      await run.stop();
    };
    return { done, stop };
  }

  /** Whether an interest profile update or a rebuild of the findings note has written its file and is held. */
  isUpdateHeld(): boolean {
    return this.letGoHeldUpdates.length > 0;
  }

  letGoUpdates(): void {
    this.holdsInterestProfileUpdates = false;
    this.holdsFindingsRebuilds = false;
    for (const letGo of this.letGoHeldUpdates.splice(0)) letGo();
  }
}

async function startMemoryBoard(cards: FakeCard[] = [], pause?: () => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-board-memory-"));
  const boardsFolder = path.join(root, "boards");
  const dataFolder = path.join(root, "data");
  await Promise.all([mkdir(boardsFolder, { recursive: true }), mkdir(dataFolder, { recursive: true })]);
  const store = new BoardStore(boardsFolder, DEFAULT_CHOICE, dataFolder);
  const agentProgram = new MemoryWritingAgentProgram(cards, pause);
  const runs = new RunController(store, [agentProgram], 5, { uvFolders: UV_FOLDERS, dataFolder, uvDownload: pinUvDownload() });
  const sourceCsv = path.join(root, "input.csv");
  await writeFile(sourceCsv, "x,y\n1,2\n");
  const { id: boardId } = await store.createBoard({ name: "Board memory", sourcePaths: [sourceCsv], interestLine: "growth on glucose" });
  const boardFolder = await store.boardFolder(boardId);
  const runToEnd = async () => {
    await runs.startRun(boardId, boardFolder);
    await waitUntil(() => !runs.hasAnyActiveRun(boardId));
  };
  const readBoardFile = (name: string) => readFile(path.join(boardFolder, name), "utf8").catch(() => undefined);
  const startPrompt = async (text: string) => {
    const { lineNumber } = await store.recordPrompt(boardId, text, undefined);
    await runs.startTargetedRun(boardId, boardFolder, { kind: "prompt", label: text, promptText: text, logLineNumber: lineNumber });
  };
  const cleanUp = async () => {
    await runs.stopRuns();
    await rm(root, { recursive: true, force: true });
  };
  return { dataFolder, store, runs, agentProgram, boardId, boardFolder, runToEnd, readBoardFile, startPrompt, cleanUp };
}

const DOUBLING_TIME_SVG = buildStyledSvg(
  1,
  200,
  "Doubling time",
  `<path class="axis" d="M 48 16 V 156 H 284"/>
<line class="tick" x1="44" y1="156" x2="48" y2="156"/><text class="tick-label" x="40" y="160" text-anchor="end">0</text>
<text class="axis-label" x="166" y="186" text-anchor="middle">Strain</text>
<rect x="116" y="52" width="100" height="104" fill="${WONG_PALETTE.blue}" data-tip="C: 3 h"/>`,
);

const COMPUTED_CARD: FakeCard = {
  id: "slow-strain",
  html: `<!doctype html><html><head><meta name="card-width" content="1"><style>${CARD_STYLE}</style></head><body><div class="figure">${DOUBLING_TIME_SVG}</div><h1>Strain C grows slowest</h1><p>It doubles in 3 h.</p></body></html>`,
  record: {
    kind: "computed",
    agentProgram: "",
    model: "",
    date: "2026-12-11",
    followUpQuestion: "Why?",
    code: "print(open('sources/input.csv').read())",
    inputFiles: ["input.csv"],
    packageVersions: { python: "3.12.7" },
  },
};

test("the fake agent program writes the interest profile and the findings note in their sections, and the app accepts them", async () => {
  const { store, boardId, runToEnd, readBoardFile, cleanUp } = await startMemoryBoard([COMPUTED_CARD]);
  try {
    await runToEnd();
    await store.recordPrompt(boardId, "compare the strains", undefined);
    await store.recordThumbsDown(boardId, "slow-strain", "no mouse data", true);
    await runToEnd();
    assert.equal(
      await readBoardFile("interest-profile.md"),
      "## Goal\n- Find what the sources show about the questions below.\n\n## Open questions\n- [stated] growth on glucose\n- [stated] compare the strains\n\n## Out of scope\n- [stated] no mouse data\n\n## How to show results\n",
    );
    assert.equal(await readBoardFile("findings.md"), "## Established\n- Strain C grows slowest holds. (cards: slow-strain)\n\n## Negative results\n\n## Dead ends\n");
    assert.equal(await readBoardFile(END_OF_RUN_MESSAGE_FILE), undefined);
  } finally {
    await cleanUp();
  }
});

const GLUCOSE_PROFILE = "## Goal\n- Find what the sources show about the questions below.\n\n## Open questions\n- [stated] growth on glucose\n\n## Out of scope\n\n## How to show results\n";
/** The board's first line, "growth on glucose", which stays outside the sections until a run has something to add. */
const FIRST_PROFILE = "growth on glucose\n";

test("a reason, remake feedback or search query about one card makes no stated line; the same reason applied across the board does", async () => {
  const { store, agentProgram, boardId, runToEnd, readBoardFile, cleanUp } = await startMemoryBoard([COMPUTED_CARD]);
  try {
    await runToEnd();
    assert.equal(await readBoardFile("interest-profile.md"), FIRST_PROFILE);
    await store.recordRemakeCard(boardId, "slow-strain", "bigger labels here");
    await store.recordWebSearch(boardId, "mouse growth models");
    await store.recordSendToEnd(boardId, "slow-strain", "no mouse data");
    // The run takes the reason about one card as a lasting decision.
    agentProgram.profile = GLUCOSE_PROFILE.replace("## Out of scope\n", "## Out of scope\n- [stated] no mouse data\n");
    await runToEnd();
    assert.equal(await readBoardFile("interest-profile.md"), FIRST_PROFILE);
    assert.equal(
      (await store.readBoard(boardId, null)).rejectedRewrites?.["interest-profile"],
      '1 stated line added, such as "no mouse data"; the user made 0 new statements.',
    );

    await store.recordThumbsDown(boardId, "slow-strain", "no mouse data", true);
    await runToEnd();
    assert.equal(await readBoardFile("interest-profile.md"), agentProgram.profile);
  } finally {
    await cleanUp();
  }
});

test("a run proposes to replace a stated line that a later prompt contradicts; Accept applies it as the user's own edit and the old line becomes an earlier decision", async () => {
  const { store, boardId, runToEnd, readBoardFile, cleanUp } = await startMemoryBoard([COMPUTED_CARD]);
  try {
    await runToEnd();
    await store.writeMemoryFile(boardId, "interest-profile", { text: GLUCOSE_PROFILE });
    const profile = (await readBoardFile("interest-profile.md"))!;
    await store.recordPrompt(boardId, 'growth on galactose instead of "growth on glucose"', undefined);
    await runToEnd();
    // The run never changes the stated line itself.
    assert.equal(await readBoardFile("interest-profile.md"), profile);
    const [proposal, ...otherProposals] = (await store.readBoard(boardId, null)).statedLineProposals ?? [];
    assert.deepEqual(otherProposals, []);
    assert.deepEqual([proposal!.statedLine, proposal!.newText, proposal!.reason], [
      "growth on glucose",
      "growth on galactose",
      'The later prompt "growth on galactose instead of "growth on glucose"" contradicts it.',
    ]);

    await store.writeMemoryFile(boardId, "interest-profile", { text: applyStatedLineProposal(profile, proposal!) });
    const board = await store.readBoard(boardId, null);
    assert.equal(board.interestProfile, profile.replace("growth on glucose", "growth on galactose"));
    assert.equal(board.statedLineProposals, undefined);
    const versions = await store.listMemoryVersions(boardId, "interest-profile");
    assert.deepEqual(versions.at(-1)!.cause, { by: "user" });
    assert.deepEqual(findEarlierDecisions(versions).map(({ section, text }) => ({ section, text })), [{ section: "Open questions", text: "growth on glucose" }]);
  } finally {
    await cleanUp();
  }
});

test("every proposal waits until the user decides: Keep discards one, which a run does not make again, however reworded, unless the user said something new; a later statement makes a proposal of its own; a proposal goes when the user edits its line", async () => {
  const { store, agentProgram, boardId, runToEnd, cleanUp } = await startMemoryBoard([COMPUTED_CARD]);
  const readProposals = async () => (await store.readBoard(boardId, null)).statedLineProposals ?? [];
  try {
    await runToEnd();
    const retireGlucose = { statedLine: "growth on glucose", reason: "A finding answers it." };
    agentProgram.proposals = [retireGlucose, { statedLine: "growth on galactose", reason: "It is not a line of the profile." }];
    await runToEnd();
    const [proposal] = await readProposals();
    assert.deepEqual([proposal!.statedLine, proposal!.newText, proposal!.reason], ["growth on glucose", undefined, "A finding answers it."]);
    assert.match(agentProgram.instructions.at(-1)!, /stated-line-proposals\.json/);
    assert.match(agentProgram.instructions.at(-1)!, /Add no new \[stated\] line that contradicts a \[stated\] line: put the user's later statement into the proposal about that line/);
    assert.doesNotMatch(agentProgram.instructions.at(-1)!, /the work follows that statement/, "with no proposal waiting, nothing to follow");

    // Made again with no new statement, it is the same decision.
    agentProgram.proposals = [{ ...retireGlucose, reason: "A finding answers it again." }];
    await runToEnd();
    assert.deepEqual((await readProposals()).map(({ id }) => id), [proposal!.id]);
    assert.ok(agentProgram.instructions.at(-1)!.includes(`These wait for the user; propose about their lines again only for a statement of the user that came after them: ${JSON.stringify(retireGlucose)}.`));
    assert.match(agentProgram.instructions.at(-1)!, /Until the user decides, where one of them comes from a later statement of the user, the work follows that statement, not the line\./);

    await store.keepStatedLineProposal(boardId, proposal!.id);
    assert.deepEqual(await readProposals(), []);
    agentProgram.proposals = [retireGlucose];
    await runToEnd();
    assert.deepEqual(await readProposals(), []);
    assert.ok(
      agentProgram.instructions.at(-1)!.includes(
        `The user kept the line against these; propose none of these changes again unless the user made a statement about it after it was kept: ${JSON.stringify(retireGlucose)}.`,
      ),
    );
    // A reworded reason is the same change.
    agentProgram.proposals = [{ ...retireGlucose, reason: "A later finding answers it." }];
    await runToEnd();
    assert.deepEqual(await readProposals(), []);
    // After a new statement of the user, the same change is a new decision.
    await store.recordPrompt(boardId, "only galactose from now on", undefined);
    agentProgram.proposals = [{ ...retireGlucose, reason: "A later prompt asks only for galactose." }];
    await runToEnd();
    assert.deepEqual((await readProposals()).map(({ reason }) => reason), ["A later prompt asks only for galactose."]);
    // A second statement about the same line makes a proposal beside the first.
    await store.recordPrompt(boardId, "growth on glucose at 30 degrees", undefined);
    agentProgram.proposals = [{ statedLine: "growth on glucose", newText: "growth on glucose at 30 degrees", reason: "A later prompt narrows it." }];
    await runToEnd();
    assert.deepEqual((await readProposals()).map(({ newText }) => newText), [undefined, "growth on glucose at 30 degrees"]);

    // The user rewords the line: the proposals about it go.
    await store.writeMemoryFile(boardId, "interest-profile", { text: GLUCOSE_PROFILE.replace("growth on glucose", "growth on glucose and galactose") });
    assert.deepEqual(await readProposals(), []);

    // No number of waiting proposals leaves one out; the drawer shows the first few.
    await store.writeMemoryFile(boardId, "interest-profile", { text: "## Open questions\n- a\n- b\n- c\n- d\n" });
    agentProgram.proposals = ["a", "b", "c", "d"].map((statedLine) => ({ statedLine, reason: "A finding answers it." }));
    await runToEnd();
    assert.deepEqual((await readProposals()).map(({ statedLine }) => statedLine), ["a", "b", "c", "d"]);
    await runToEnd();
    assert.doesNotMatch(agentProgram.instructions.at(-1)!, /Propose nothing now/);
  } finally {
    await cleanUp();
  }
});
test("Accept applies the proposal to the interest profile as it is now, only in the version the user saw, and only within its caps", async () => {
  const { store, agentProgram, boardId, runToEnd, readBoardFile, cleanUp } = await startMemoryBoard([COMPUTED_CARD]);
  const profileVersion = async () => (await store.listMemoryVersions(boardId, "interest-profile")).at(-1)!.number;
  try {
    await runToEnd();
    const profile = "## Open questions\n- [stated] growth on glucose\n- [stated] growth at 30 C\n";
    await store.writeMemoryFile(boardId, "interest-profile", { text: profile });
    await store.recordPrompt(boardId, "study galactose", undefined);
    agentProgram.profile = profile;
    agentProgram.proposals = [
      { statedLine: "growth on glucose", reason: "A later prompt moves the work to galactose.", waitingLine: { section: "Goal", text: "Study galactose." } },
      { statedLine: "growth at 30 C", newText: "growth at 37 C", reason: "A later prompt asks for 37 C." },
    ];
    await runToEnd();
    const [retireGlucose, replaceTemperature] = (await store.readBoard(boardId, null)).statedLineProposals ?? [];
    assert.deepEqual([retireGlucose!.statedLine, replaceTemperature!.statedLine], ["growth on glucose", "growth at 30 C"]);

    // The user adds a Goal after the proposals came.
    const seen = await profileVersion();
    await store.writeMemoryFile(boardId, "interest-profile", { text: `## Goal\n- Find what slows strain C.\n\n${profile}` });
    const edited = (await readBoardFile("interest-profile.md"))!;
    await assert.rejects(
      store.writeMemoryFile(boardId, "interest-profile", { acceptProposal: replaceTemperature!.id, version: seen }),
      /The interest profile changed after the proposal was shown; look at it again before you accept\./,
    );
    await assert.rejects(
      store.writeMemoryFile(boardId, "interest-profile", { acceptProposal: retireGlucose!.id, version: await profileVersion() }),
      /Accepting the proposal would leave Goal: 2 lines, more than 1\. Edit the interest profile instead\./,
    );
    await assert.rejects(store.writeMemoryFile(boardId, "interest-profile", { acceptProposal: "no-such-proposal", version: await profileVersion() }), /No proposal "no-such-proposal"/);
    assert.equal(await readBoardFile("interest-profile.md"), edited);

    // Accepted in the version the user sees, the change keeps the user's later edit.
    await store.writeMemoryFile(boardId, "interest-profile", { acceptProposal: replaceTemperature!.id, version: await profileVersion() });
    assert.equal(await readBoardFile("interest-profile.md"), edited.replace("growth at 30 C", "growth at 37 C"));
    assert.deepEqual(((await store.readBoard(boardId, null)).statedLineProposals ?? []).map(({ id }) => id), [retireGlucose!.id]);
  } finally {
    await cleanUp();
  }
});

test("a kept proposal does not hold back a later proposal with another waiting line, however alike their reasons", async () => {
  const { store, boardId, runToEnd, readBoardFile, cleanUp } = await startMemoryBoard([COMPUTED_CARD]);
  try {
    await runToEnd();
    const questions = Array.from({ length: 9 }, (_, index) => `question ${index + 1}`);
    await store.writeMemoryFile(boardId, "interest-profile", { text: `## Goal\n- Find what slows strain C.\n\n## Open questions\n${questions.map((question) => `- ${question}\n`).join("")}` });
    await store.recordPrompt(boardId, "compare the strains", undefined);
    await runToEnd();
    const [kept] = (await store.readBoard(boardId, null)).statedLineProposals ?? [];
    await store.keepStatedLineProposal(boardId, kept!.id);
    // The fake agent program gives every retirement of a full profile the same reason.
    await store.recordPrompt(boardId, "compare the media", undefined);
    await runToEnd();
    const [proposal, ...others] = (await store.readBoard(boardId, null)).statedLineProposals ?? [];
    assert.deepEqual(others, []);
    assert.deepEqual([proposal!.statedLine, proposal!.reason, proposal!.waitingLine], [kept!.statedLine, kept!.reason, { section: "Open questions", text: "compare the media" }]);
    assert.ok((await readBoardFile("interest-profile.md"))!.includes("- [stated] question 1\n"));
  } finally {
    await cleanUp();
  }
});

test("a new stated line that finds the profile full of stated lines waits in a proposal to retire one, and joins the profile only when the user accepts", async () => {
  const { store, boardId, runToEnd, readBoardFile, cleanUp } = await startMemoryBoard([COMPUTED_CARD]);
  try {
    await runToEnd();
    const questions = Array.from({ length: 9 }, (_, index) => `question ${index + 1}`);
    await store.writeMemoryFile(boardId, "interest-profile", { text: `## Goal\n- Find what slows strain C.\n\n## Open questions\n${questions.map((question) => `- ${question}\n`).join("")}` });
    const fullProfile = (await readBoardFile("interest-profile.md"))!;
    await store.recordPrompt(boardId, "compare the strains", undefined);
    await runToEnd();
    assert.equal(await readBoardFile("interest-profile.md"), fullProfile);
    const [proposal] = (await store.readBoard(boardId, null)).statedLineProposals ?? [];
    assert.deepEqual([proposal!.statedLine, proposal!.newText, proposal!.waitingLine], ["question 1", undefined, { section: "Open questions", text: "compare the strains" }]);

    // The statement is learned: the next run does not try to add it again, and it still waits in the proposal.
    await runToEnd();
    assert.equal(await readBoardFile("interest-profile.md"), fullProfile);
    assert.equal((await store.readBoard(boardId, null)).statedLineProposals?.length, 1);

    await store.writeMemoryFile(boardId, "interest-profile", { text: applyStatedLineProposal(fullProfile, proposal!) });
    const accepted = (await readBoardFile("interest-profile.md"))!;
    assert.ok(!accepted.includes("question 1\n") && accepted.includes("- [stated] question 9\n- [stated] compare the strains\n"), accepted);
    // The user's own edit had replaced the board's first line.
    assert.deepEqual(findEarlierDecisions(await store.listMemoryVersions(boardId, "interest-profile")).map(({ text }) => text), ["question 1", "growth on glucose"]);
  } finally {
    await cleanUp();
  }
});

test("a request the app refused is no statement of the user, and a findings note that learns from its line again is told to leave it out", async () => {
  const { store, agentProgram, boardId, boardFolder, runToEnd, readBoardFile, cleanUp } = await startMemoryBoard([COMPUTED_CARD]);
  try {
    await runToEnd();
    const findings = (await readBoardFile("findings.md"))!;
    const profile = (await readBoardFile("interest-profile.md"))!;
    await store.recordThumbsDown(boardId, "slow-strain");
    const { lineNumber } = await store.recordPrompt(boardId, "plot the refused thing", undefined);
    await store.recordRefusedRequest(boardFolder, lineNumber);

    // The run takes the refused prompt as a line the user stated, and writes a findings note that the app does not accept.
    agentProgram.profile =
      "## Goal\n- Find what the sources show about the questions below.\n\n## Open questions\n- [stated] growth on glucose\n- [stated] plot the refused thing\n\n## Out of scope\n\n## How to show results\n";
    agentProgram.findings = findings.replace("## Negative results", "- Strain C grows slowest of all. (cards: no-such-card)\n\n## Negative results");
    await runToEnd();
    assert.equal(await readBoardFile("interest-profile.md"), profile);
    assert.equal(
      (await store.readBoard(boardId, null)).rejectedRewrites?.["interest-profile"],
      '1 stated line added, such as "plot the refused thing"; the user made 0 new statements.',
    );

    await runToEnd();
    assert.match(agentProgram.instructions.at(-1)!, new RegExp(`The findings note learns from [^.]*, but not from line ${lineNumber}, which the app refused\\.`));
  } finally {
    await cleanUp();
  }
});

test("a board run keeps an open question until a line of the findings note as the app keeps it answers it: a rejected, identical or missing rewrite of the note answers none, and the next run's findings note learns from the same lines again", async () => {
  const { dataFolder, store, agentProgram, boardId, boardFolder, runToEnd, readBoardFile, cleanUp } = await startMemoryBoard([COMPUTED_CARD]);
  try {
    await runToEnd();
    const findings = (await readBoardFile("findings.md"))!;
    const profileWithQuestion = "## Goal\n- Find what slows strain C.\n\n## Open questions\n- [stated] growth on glucose\n- Does strain C grow slowest?\n\n## Out of scope\n\n## How to show results\n";
    agentProgram.profile = profileWithQuestion;
    await runToEnd();
    assert.equal(await readBoardFile("interest-profile.md"), profileWithQuestion);
    assert.match(agentProgram.instructions.at(-1)!, /Record each one you take out in [^ ]*closed-open-questions\.json, a JSON list of \{"question": "<the open question word for word>", "finding": /);

    // The user disputes the finding; the run closes the open question with a finding that the app does not accept.
    await store.recordThumbsDown(boardId, "slow-strain", "the growth rates are wrong");
    const profileWithoutQuestion = profileWithQuestion.replace("- Does strain C grow slowest?\n", "");
    agentProgram.profile = profileWithoutQuestion;
    agentProgram.closedQuestions = [{ question: "Does strain C grow slowest?", finding: "Strain C grows slowest of all." }];
    agentProgram.findings = findings.replace("## Negative results", "- Strain C grows slowest of all. (cards: no-such-card)\n\n## Negative results");
    await runToEnd();
    assert.equal(await readBoardFile("interest-profile.md"), profileWithQuestion);
    assert.equal(await readBoardFile("findings.md"), findings);
    assert.equal(
      (await store.readBoard(boardId, null)).rejectedRewrites?.["interest-profile"],
      `the finding that answers the open question "Does strain C grow slowest?" is not a line of the findings note: "Strain C grows slowest of all.".`,
    );
    assert.deepEqual(await readLastFinishedRun(boardFolder, dataFolder), { interactionLogLines: 1, sources: ["input.csv"], interestProfileLines: 0, findingsLines: 0 });

    // The next run learns from the thumbs down again for both files. It marks the finding disputed, which is accepted,
    // but a disputed finding does not answer the open question.
    const disputed = findings.replace("- Strain C grows slowest holds.", "- [disputed] Strain C grows slowest holds.");
    agentProgram.findings = disputed;
    agentProgram.closedQuestions = [{ question: "Does strain C grow slowest?", finding: "Strain C grows slowest holds." }];
    await runToEnd();
    assert.match(
      agentProgram.instructions.at(-1)!,
      /No line of the log is new: its 1 line was there when the last finished run started\. The interest profile learns from line 1 of the log, including the lines that targeted runs handled\. The findings note learns from line 1 of the log\./,
    );
    assert.equal(await readBoardFile("findings.md"), disputed);
    assert.equal(await readBoardFile("interest-profile.md"), profileWithQuestion);
    assert.equal(
      (await store.readBoard(boardId, null)).rejectedRewrites?.["interest-profile"],
      `the finding that answers the open question "Does strain C grow slowest?" is disputed: "Strain C grows slowest holds. (cards: slow-strain)".`,
    );

    // A finding that is not disputed answers it, and the version of the interest profile keeps that finding.
    const answered = disputed.replace("## Negative results", "- Strain C grows slowest on glucose. (cards: slow-strain)\n\n## Negative results");
    agentProgram.findings = answered;
    agentProgram.closedQuestions = [{ question: "Does strain C grow slowest?", finding: "Strain C grows slowest on glucose." }];
    await runToEnd();
    assert.equal(await readBoardFile("findings.md"), answered);
    assert.equal(await readBoardFile("interest-profile.md"), profileWithoutQuestion);
    assert.equal((await store.readBoard(boardId, null)).rejectedRewrites, undefined);
    assert.deepEqual((await store.listMemoryVersions(boardId, "interest-profile")).at(-1)!.closedOpenQuestions, [
      { question: "Does strain C grow slowest?", finding: "Strain C grows slowest on glucose. (cards: slow-strain)" },
    ]);
    assert.deepEqual(await readLastFinishedRun(boardFolder, dataFolder), { interactionLogLines: 1, sources: ["input.csv"] });

    // A run that takes out another open question while its rewrite of the findings note is the same as the note, or
    // missing, records no answer.
    const profileWithOtherQuestion = profileWithoutQuestion.replace("- [stated] growth on glucose\n", "- [stated] growth on glucose\n- Does strain A grow fastest?\n");
    agentProgram.profile = profileWithOtherQuestion;
    await runToEnd();
    assert.equal(await readBoardFile("interest-profile.md"), profileWithOtherQuestion);
    for (const findingsRewrite of [disputed, undefined]) {
      agentProgram.profile = profileWithoutQuestion;
      agentProgram.findings = findingsRewrite;
      await runToEnd();
      assert.equal(await readBoardFile("interest-profile.md"), profileWithOtherQuestion);
      assert.equal(
        (await store.readBoard(boardId, null)).rejectedRewrites?.["interest-profile"],
        `the open question "Does strain A grow fastest?" was taken out, but closed-open-questions.json does not say which finding answers it, that the user put it out of scope, or which open question replaces it.`,
      );
    }
  } finally {
    await cleanUp();
  }
});

test("a finding that rests on a question card is not accepted, in a board run and in a rebuild, also once the question is answered", async () => {
  const growthQuestion = FIXED_CARDS.find((card) => card.id === "growth-question")!;
  const questionRecord = growthQuestion.record as Extract<CardRecord, { kind: "question" }>;
  const questionCard: FakeCard = {
    ...growthQuestion,
    record: { ...questionRecord, restsOn: ["slow-strain"], options: questionRecord.options.map((option) => ({ ...option, restsOn: ["slow-strain"] })) },
  };
  const { store, runs, agentProgram, boardId, boardFolder, runToEnd, readBoardFile, cleanUp } = await startMemoryBoard([COMPUTED_CARD, questionCard]);
  try {
    await runToEnd();
    assert.ok((await store.readBoard(boardId, null)).cards.some((card) => card.id === "growth-question"));
    const findings = (await readBoardFile("findings.md"))!;
    const reason = `"Strain C lags. (cards: growth-question)" names the question card "growth-question"; a question is not evidence.`;
    agentProgram.findings = findings.replace("## Negative results", "- Strain C lags. (cards: growth-question)\n\n## Negative results");
    await runToEnd();
    assert.equal(await readBoardFile("findings.md"), findings);
    assert.equal((await store.readBoard(boardId, null)).rejectedRewrites?.findings, reason);
    // Answered, the question card is a removed card, and still no evidence.
    await store.recordAnswer(boardId, "growth-question", "Lag phase", undefined);
    await runs.startFindingsRebuild(boardId, boardFolder);
    await waitUntil(() => !runs.hasAnyActiveRun(boardId));
    assert.equal(await readBoardFile("findings.md"), findings);
    assert.equal((await store.readBoard(boardId, null)).rejectedRewrites?.findings, reason);
  } finally {
    await cleanUp();
  }
});

test("a board run withdraws a question card only when its rewrites of the findings note and the interest profile are accepted", async () => {
  const growthQuestion = FIXED_CARDS.find((card) => card.id === "growth-question")!;
  const questionRecord = growthQuestion.record as Extract<CardRecord, { kind: "question" }>;
  const questionCard: FakeCard = {
    ...growthQuestion,
    record: { ...questionRecord, restsOn: ["slow-strain"], options: questionRecord.options.map((option) => ({ ...option, restsOn: ["slow-strain"] })) },
  };
  const { store, agentProgram, boardId, runToEnd, readBoardFile, cleanUp } = await startMemoryBoard([COMPUTED_CARD, questionCard]);
  try {
    await runToEnd();
    const findings = (await readBoardFile("findings.md"))!;
    agentProgram.withdrawnQuestions = [{ withdrawnQuestion: "growth-question", reason: "The new finding settles it." }];
    agentProgram.findings = findings.replace("## Negative results", "- Strain C lags. (cards: no-such-card)\n\n## Negative results");
    await runToEnd();
    assert.ok((await store.readBoard(boardId, null)).rejectedRewrites?.findings);
    assert.ok((await store.readBoard(boardId, null)).cards.some((card) => card.id === "growth-question"));

    agentProgram.findings = findings.replace("## Negative results", "- Strain C lags. (cards: slow-strain)\n\n## Negative results");
    await runToEnd();
    assert.equal((await store.readBoard(boardId, null)).rejectedRewrites, undefined);
    assert.ok(!(await store.readBoard(boardId, null)).cards.some((card) => card.id === "growth-question"));
  } finally {
    await cleanUp();
  }
});

test("a board run's rewrites that break the rules are not accepted: the files are back, the reason is kept for the drawer and the next run, and the interest profile learns from the same lines once more", async () => {
  const { dataFolder, store, runs, agentProgram, boardId, boardFolder, runToEnd, readBoardFile, cleanUp } = await startMemoryBoard([COMPUTED_CARD]);
  try {
    await runToEnd();
    const profile = await readBoardFile("interest-profile.md");
    const findings = await readBoardFile("findings.md");
    await store.recordCardAction(boardId, "slow-strain", "pin");
    agentProgram.profile = "## Goal\n- Find what the sources show about the questions below.\n\n## Open questions\n- [stated] growth on galactose\n";
    agentProgram.findings = findings!.replace("## Negative results", "- Strain B lags. (cards: no-such-card)\n\n## Negative results");
    await runToEnd();
    assert.equal(await readBoardFile("interest-profile.md"), profile);
    assert.equal(await readBoardFile("findings.md"), findings);
    // The reasons stay off the board's end-of-run message; the board report carries them for the drawer.
    assert.equal(await readBoardFile(END_OF_RUN_MESSAGE_FILE), undefined);
    const profileReason = `the stated line "growth on glucose" was changed or dropped; only the user changes a stated line.`;
    const findingsReason = `"Strain B lags. (cards: no-such-card)" names "no-such-card", which is neither on the board nor a removed card.`;
    assert.deepEqual((await store.readBoard(boardId, null)).rejectedRewrites, { "interest-profile": profileReason, findings: findingsReason });
    // The pin is line 1 of the log: the next run takes the log from line 2, but the interest profile and the findings note learn from line 1 again.
    assert.deepEqual(await readLastFinishedRun(boardFolder, dataFolder), { interactionLogLines: 1, sources: ["input.csv"], interestProfileLines: 0, findingsLines: 0 });

    // The next run is told why; a second rewrite in a row over the same lines that is not accepted moves the interest profile on.
    await runToEnd();
    const instruction = agentProgram.instructions.at(-1)!;
    assert.ok(instruction.includes(`The app did not accept the last rewrite of interest-profile.md: ${profileReason}`));
    assert.ok(instruction.includes(`The app did not accept the last rewrite of findings.md: ${findingsReason}`));
    assert.deepEqual(await readLastFinishedRun(boardFolder, dataFolder), { interactionLogLines: 1, sources: ["input.csv"] });
    assert.equal((await store.readBoard(boardId, null)).rejectedRewrites?.["interest-profile"], profileReason);

    // A user save of the file, or an accepted rewrite, ends the notice.
    await runs.saveMemoryFile(boardId, "interest-profile", { text: `${profile}growth on galactose\n` });
    assert.deepEqual(Object.keys((await store.readBoard(boardId, null)).rejectedRewrites ?? {}), ["findings"]);
    agentProgram.profile = undefined;
    agentProgram.findings = undefined;
    agentProgram.cards = [{ ...COMPUTED_CARD, id: "fast-strain" }];
    await runToEnd();
    assert.equal((await store.readBoard(boardId, null)).rejectedRewrites, undefined);
  } finally {
    await cleanUp();
  }
});

test("a memory writer that changes the board folder's copy instead of writing its rewrite where it was told fails its submission and keeps the lines to learn, while one with nothing to change moves on", async () => {
  const { dataFolder, store, runs, agentProgram, boardId, boardFolder, runToEnd, readBoardFile, cleanUp } = await startMemoryBoard([COMPUTED_CARD]);
  try {
    await runToEnd();
    const acceptedProfile = (await readBoardFile("interest-profile.md"))!;
    const profileVersions = (await store.listMemoryVersions(boardId, "interest-profile")).length;

    // Nothing to change: a pin teaches the fake agent program nothing, so it writes no rewrite, and the run moves on.
    await store.recordCardAction(boardId, "slow-strain", "pin");
    await runToEnd();
    assert.equal((await store.readBoard(boardId, null)).rejectedRewrites, undefined);
    assert.deepEqual(await readLastFinishedRun(boardFolder, dataFolder), { interactionLogLines: 1, sources: ["input.csv"] });

    // A board run that writes the board folder's copy, as runs were told before: nothing is accepted, the copy is
    // written back, the failure is reported, and the interest profile learns the prompt's line again.
    const origStartRun = agentProgram.startRun.bind(agentProgram);
    const writeBoardCopy = (header?: string) => {
      agentProgram.startRun = (req, progress) =>
        origStartRun(header === undefined || req.instruction.startsWith(header) ? { ...req, memoryCandidatePaths: undefined } : req, progress);
    };
    writeBoardCopy();
    await store.recordPrompt(boardId, "compare the strains", undefined);
    await runToEnd();
    const boardCopyReason = /^interest-profile\.md in the board folder was changed, and no rewrite was written where the run was told to write it\.$/;
    assert.match((await store.readBoard(boardId, null)).rejectedRewrites?.["interest-profile"] ?? "", boardCopyReason);
    assert.equal(await readBoardFile("interest-profile.md"), acceptedProfile);
    assert.equal((await store.listMemoryVersions(boardId, "interest-profile")).length, profileVersions);
    assert.deepEqual(await readLastFinishedRun(boardFolder, dataFolder), { interactionLogLines: 2, sources: ["input.csv"], interestProfileLines: 1 });

    // The next board run writes its rewrite where it is told, and learns the prompt.
    agentProgram.startRun = origStartRun;
    await runToEnd();
    assert.ok((await readBoardFile("interest-profile.md"))!.includes("[stated] compare the strains"));
    assert.equal((await store.readBoard(boardId, null)).rejectedRewrites, undefined);

    // An interest profile update whose change of the board folder's copy another run writes back before the update ends.
    const learned = (await readLastFinishedRun(boardFolder, dataFolder))!;
    const profileBefore = (await readBoardFile("interest-profile.md"))!;
    writeBoardCopy(INTEREST_PROFILE_UPDATE_INSTRUCTION_HEADER);
    agentProgram.holdsInterestProfileUpdates = true;
    const { lineNumber } = await store.recordPrompt(boardId, "why is strain C slow", undefined);
    await runs.learnStatement(boardId, boardFolder, lineNumber);
    await waitUntil(() => agentProgram.isUpdateHeld());
    assert.ok((await readBoardFile("interest-profile.md"))!.includes("why is strain C slow"));
    await runs.startFindingsRebuild(boardId, boardFolder);
    await waitUntil(() => runs.readTargetedRunReports(boardId).every((run) => run.kind === "interest-profile"));
    assert.equal(await readBoardFile("interest-profile.md"), profileBefore);
    agentProgram.letGoUpdates();
    await waitUntil(() => !runs.hasAnyActiveRun(boardId));
    assert.match((await store.readBoard(boardId, null)).rejectedRewrites?.["interest-profile"] ?? "", boardCopyReason);
    assert.equal(await readBoardFile("interest-profile.md"), profileBefore);
    assert.deepEqual(await readLastFinishedRun(boardFolder, dataFolder), learned);

    // A rewrite too large to read is a failed submission too; the second in a row over the same lines moves on.
    agentProgram.startRun = origStartRun;
    agentProgram.profile = "x".repeat(4 * 1024 * 1024 + 1);
    await runToEnd();
    assert.equal((await store.readBoard(boardId, null)).rejectedRewrites?.["interest-profile"], "the rewrite where the run was told to write it is larger than 4 MiB.");
    assert.equal(await readBoardFile("interest-profile.md"), profileBefore);
    assert.deepEqual(await readLastFinishedRun(boardFolder, dataFolder), { interactionLogLines: 3, sources: ["input.csv"] });
  } finally {
    agentProgram.letGoUpdates();
    await cleanUp();
  }
});

test("an interest profile update whose rewrite breaks the rules is not accepted and learns the same lines once more, then moves on", async () => {
  const { dataFolder, store, runs, agentProgram, boardId, boardFolder, runToEnd, readBoardFile, cleanUp } = await startMemoryBoard();
  try {
    await runToEnd();
    const profile = await readBoardFile("interest-profile.md");
    agentProgram.profile = "focus on strain C\n";
    const sendPrompt = async (text: string) => {
      const { lineNumber } = await store.recordPrompt(boardId, text, undefined);
      await runs.startTargetedRun(boardId, boardFolder, { kind: "prompt", label: text, promptText: text, logLineNumber: lineNumber });
      await waitUntil(() => !runs.hasAnyActiveRun(boardId));
    };
    await sendPrompt("focus on strain C");
    assert.equal(await readBoardFile("interest-profile.md"), profile);
    assert.equal(await readBoardFile(END_OF_RUN_MESSAGE_FILE), undefined);
    assert.equal((await store.readBoard(boardId, null)).rejectedRewrites?.["interest-profile"], `"focus on strain C" is outside the sections.`);
    assert.equal((await readLastFinishedRun(boardFolder, dataFolder))?.interestProfileLines, undefined);
    await sendPrompt("why is strain C slow");
    assert.match(agentProgram.instructions.at(-1)!, /^The app did not accept the last rewrite of interest-profile\.md: "focus on strain C" is outside the sections\.$/m);
    assert.equal(await readBoardFile("interest-profile.md"), profile);
    assert.equal((await readLastFinishedRun(boardFolder, dataFolder))?.interestProfileLines, 2);
  } finally {
    await cleanUp();
  }
});

test("the findings note can be saved only while no board run is going; the user's lines become stated and the edit is logged", async () => {
  let letGo = () => {};
  const held = new Promise<void>((resolve) => (letGo = resolve));
  const { runs, boardId, boardFolder, readBoardFile, cleanUp } = await startMemoryBoard([COMPUTED_CARD], () => held);
  try {
    await runs.startRun(boardId, boardFolder);
    await assert.rejects(runs.saveMemoryFile(boardId, "findings", { text: "## Established\n- Strain C is slow.\n" }), RunAlreadyGoing);
    letGo();
    await waitUntil(() => !runs.hasAnyActiveRun(boardId));
    await runs.saveMemoryFile(boardId, "findings", { text: "## Established\n- Strain C is slow.\n" });
    assert.equal(await readBoardFile("findings.md"), "## Established\n- [stated] Strain C is slow.\n");
    const lastLine = (await readBoardFile("interaction-log.jsonl"))!.trimEnd().split("\n").at(-1)!;
    assert.equal(JSON.parse(lastLine).action, "edit-findings");
  } finally {
    await cleanUp();
  }
});

test("every accepted change of either file is kept as a version with its cause, and a rewrite that is not accepted is not", async () => {
  const { store, runs, agentProgram, boardId, runToEnd, readBoardFile, cleanUp } = await startMemoryBoard([COMPUTED_CARD]);
  try {
    await store.recordPrompt(boardId, "compare the strains", undefined);
    await runToEnd();
    const profile = (await readBoardFile("interest-profile.md"))!;
    const findings = (await readBoardFile("findings.md"))!;
    const boardRunCause = { by: "run", runKind: "board", agentProgram: FAKE_AGENT_PROGRAM_NAME, model: "fake-model", afterLine: 0, upToLine: 1 };
    const profileVersions = await store.listMemoryVersions(boardId, "interest-profile");
    assert.deepEqual(
      profileVersions.map(({ number, cause, text }) => ({ number, cause, text })),
      [
        { number: 1, cause: { by: "history-start" }, text: "growth on glucose\n" },
        { number: 2, cause: boardRunCause, text: profile },
      ],
    );
    assert.deepEqual(
      (await store.listMemoryVersions(boardId, "findings")).map(({ cause, text }) => ({ cause, text })),
      [
        { cause: { by: "history-start" }, text: "" },
        { cause: boardRunCause, text: findings },
      ],
    );

    agentProgram.findings = findings.replace("## Negative results", "- Strain B lags. (cards: no-such-card)\n\n## Negative results");
    await runToEnd();
    assert.equal((await store.listMemoryVersions(boardId, "findings")).length, 2);

    await runs.saveMemoryFile(boardId, "findings", { text: `${findings}- Strain C is slow.\n` });
    const userVersion = (await store.listMemoryVersions(boardId, "findings")).at(-1)!;
    assert.deepEqual([userVersion.number, userVersion.cause, userVersion.text], [3, { by: "user" }, `${findings}- [stated] Strain C is slow.\n`]);
  } finally {
    await cleanUp();
  }
});

test("going back to a version writes it as it was kept, is logged as the user's edit, keeps a new version, and is refused during a board run", async () => {
  let letGo = () => {};
  let isHeld = false;
  const held = new Promise<void>((resolve) => (letGo = resolve));
  const { store, runs, boardId, boardFolder, runToEnd, readBoardFile, cleanUp } = await startMemoryBoard([COMPUTED_CARD], () => (isHeld ? held : Promise.resolve()));
  try {
    await store.recordPrompt(boardId, "compare the strains", undefined);
    await runToEnd();
    const runProfile = (await readBoardFile("interest-profile.md"))!;
    const runGoal = "- Find what the sources show about the questions below.\n";
    assert.ok(runProfile.includes(`## Goal\n${runGoal}`));
    await runs.saveMemoryFile(boardId, "interest-profile", { text: runProfile.replace(runGoal, "- Find why strain C is slow.\n") });

    // The run's goal comes back without the stated mark that the user's own new line would get.
    await runs.saveMemoryFile(boardId, "interest-profile", { goBackTo: 2 });
    assert.equal(await readBoardFile("interest-profile.md"), runProfile);
    const versions = await store.listMemoryVersions(boardId, "interest-profile");
    assert.deepEqual(versions.at(-1)!.cause, { by: "user", goBackTo: 2 });
    assert.equal(versions.at(-1)!.text, runProfile);
    const lastLine = (await readBoardFile("interaction-log.jsonl"))!.trimEnd().split("\n").at(-1)!;
    assert.equal(JSON.parse(lastLine).action, "edit-interest-profile");
    await assert.rejects(runs.saveMemoryFile(boardId, "interest-profile", { goBackTo: 99 }), InvalidBoardRequest);

    isHeld = true;
    await runs.startRun(boardId, boardFolder);
    await assert.rejects(runs.saveMemoryFile(boardId, "interest-profile", { goBackTo: 1 }), RunAlreadyGoing);
    letGo();
    await waitUntil(() => !runs.hasAnyActiveRun(boardId));
  } finally {
    await cleanUp();
  }
});

test("the last 100 versions of a file are kept", async () => {
  const { store, boardId, cleanUp } = await startMemoryBoard();
  try {
    for (let edit = 1; edit <= 105; edit++) await store.writeMemoryFile(boardId, "findings", { text: `## Dead ends\n- Try ${edit}.\n` });
    const versions = await store.listMemoryVersions(boardId, "findings");
    assert.equal(versions.length, 100);
    // The text before the first edit is version 1, so the 105th edit is version 106.
    assert.deepEqual([versions[0]!.number, versions.at(-1)!.number], [7, 106]);
    assert.equal(versions.at(-1)!.text, "## Dead ends\n- [stated] Try 105.\n");
  } finally {
    await cleanUp();
  }
});

test("a change of either file that the app did not accept is written back at the end of a run, but not while a run that may write the file is going", async () => {
  const { store, runs, agentProgram, boardId, runToEnd, readBoardFile, startPrompt, cleanUp } = await startMemoryBoard([COMPUTED_CARD]);
  const lastVersionText = async (kind: "interest-profile" | "findings") => (await store.listMemoryVersions(boardId, kind)).at(-1)!.text;
  try {
    await runToEnd();
    const findings = (await readBoardFile("findings.md"))!;
    const madeUpFindings = `${findings}- A prompt run wrote this.\n`;
    agentProgram.targetedRunWrites = { profile: "## Goal\n- A prompt run wrote this.\n", findings: madeUpFindings };
    await startPrompt("why is strain C slow");
    await waitUntil(() => !runs.hasAnyActiveRun(boardId));
    assert.equal(await readBoardFile("findings.md"), findings);
    // The interest profile update that the prompt made due rewrote the interest profile after the prompt run's change was written back.
    assert.equal(await readBoardFile("interest-profile.md"), await lastVersionText("interest-profile"));
    assert.ok((await store.listMemoryVersions(boardId, "interest-profile")).every((version) => !version.text.includes("A prompt run wrote this.")));
    // The drawer says so, not the end-of-run message, until a version of the file is accepted: here the interest profile update's.
    assert.equal(await readBoardFile(END_OF_RUN_MESSAGE_FILE), undefined);
    assert.deepEqual((await store.readBoard(boardId, null)).revertedChanges, ["findings"]);

    // While an interest profile update is going, its unaccepted draft stays in its isolated candidate file
    // rather than leaking into the board folder, and a concurrent prompt run cannot disrupt it.
    agentProgram.targetedRunWrites = { findings: madeUpFindings };
    agentProgram.holdsInterestProfileUpdates = true;
    await startPrompt("is strain B slow too");
    await waitUntil(() => agentProgram.isUpdateHeld());
    assert.equal(await readBoardFile("findings.md"), findings);
    const acceptedProfileBeforeLetGo = await lastVersionText("interest-profile");
    assert.equal(await readBoardFile("interest-profile.md"), acceptedProfileBeforeLetGo);
    agentProgram.targetedRunWrites = {};
    await startPrompt("and strain A");
    await waitUntil(() => runs.readTargetedRunReports(boardId).every((report) => report.kind === "interest-profile"));
    assert.equal(await readBoardFile("interest-profile.md"), acceptedProfileBeforeLetGo);
    agentProgram.letGoUpdates();
    await waitUntil(() => !runs.hasAnyActiveRun(boardId));
    assert.equal((await store.listMemoryVersions(boardId, "interest-profile")).at(-1)!.text, await readBoardFile("interest-profile.md"));
    assert.match((await readBoardFile("interest-profile.md"))!, /is strain B slow too/);
    await runs.saveMemoryFile(boardId, "findings", { text: `${findings}- Strain B lags.\n` });
    assert.equal((await store.readBoard(boardId, null)).revertedChanges, undefined);
  } finally {
    await cleanUp();
  }
});

const FAST_CARD: FakeCard = {
  ...COMPUTED_CARD,
  id: "fast-strain",
  html: COMPUTED_CARD.html.replace("Strain C grows slowest", "Strain A grows fastest"),
};

/** The lines of the findings archive after its heading, without the date each finding was dropped. */
async function readArchivedFindings(readBoardFile: (name: string) => Promise<string | undefined>): Promise<string[]> {
  const today = new Date().toLocaleDateString("en-CA");
  const lines = ((await readBoardFile(FINDINGS_ARCHIVE_FILE)) ?? "").split("\n").filter((line) => line.startsWith("- "));
  assert.ok(lines.every((line) => line.startsWith(`- ${today} `)));
  return lines.map((line) => line.slice(`- ${today} `.length));
}

test("a finding whose card a run moves to another finding's line is dropped: it goes to the findings archive, and cannot be dropped when it names a pinned card", async () => {
  const { store, boardId, agentProgram, runToEnd, readBoardFile, cleanUp } = await startMemoryBoard([COMPUTED_CARD, FAST_CARD]);
  try {
    await runToEnd();
    const findings = (await readBoardFile("findings.md"))!;
    const fastFinding = "- Strain A grows fastest holds. (cards: fast-strain)\n";
    // The two findings share three of their five words, so the line that takes over the card is reworded.
    const takenOver = findings
      .replace(fastFinding, "")
      .replace("Strain C grows slowest holds. (cards: slow-strain)", "Strain C is the slowest grower. (cards: slow-strain, fast-strain)");
    assert.notEqual(takenOver, findings);

    await store.recordCardAction(boardId, "fast-strain", "pin");
    agentProgram.findings = takenOver;
    await runToEnd();
    assert.equal(await readBoardFile("findings.md"), findings);
    assert.equal(
      (await store.readBoard(boardId, null)).rejectedRewrites?.findings,
      `"Strain A grows fastest holds. (cards: fast-strain)" was dropped, but it names the pinned card "fast-strain": keep it word for word in its section, and when a result contradicts it, mark it [disputed] and add the result as a finding of its own.`,
    );

    await store.recordCardAction(boardId, "fast-strain", "unpin");
    await runToEnd();
    assert.equal(await readBoardFile("findings.md"), takenOver);
    assert.deepEqual(await readArchivedFindings(readBoardFile), [
      'Established: Strain C grows slowest holds. (cards: slow-strain) It was reworded as "Strain C is the slowest grower. (cards: slow-strain, fast-strain)".',
      "Established: Strain A grows fastest holds. (cards: fast-strain)",
    ]);
  } finally {
    await cleanUp();
  }
});

test("a finding that a run drops goes to the findings archive once, a reworded one goes there with its new wording, and one that names a pinned card cannot be dropped", async () => {
  const { store, boardId, agentProgram, runToEnd, readBoardFile, cleanUp } = await startMemoryBoard([COMPUTED_CARD, FAST_CARD]);
  try {
    await runToEnd();
    const findings = (await readBoardFile("findings.md"))!;
    const fastFinding = "- Strain A grows fastest holds. (cards: fast-strain)\n";
    assert.ok(findings.includes(fastFinding));
    assert.equal(await readBoardFile(FINDINGS_ARCHIVE_FILE), undefined);
    assert.match(agentProgram.instructions.at(-1)!, /findings-archive\.md, if it exists: the findings that runs dropped from the findings note/);

    const withoutFast = findings.replace(fastFinding, "");
    agentProgram.findings = withoutFast.replace("Strain C grows slowest holds.", "Strain C is the slowest grower.");
    await runToEnd();
    const archived = [
      'Established: Strain C grows slowest holds. (cards: slow-strain) It was reworded as "Strain C is the slowest grower. (cards: slow-strain)".',
      "Established: Strain A grows fastest holds. (cards: fast-strain)",
    ];
    assert.deepEqual(await readArchivedFindings(readBoardFile), archived);
    // Brought back and dropped again, it stays one entry.
    agentProgram.findings = findings;
    await runToEnd();
    agentProgram.findings = withoutFast;
    await runToEnd();
    archived.push('Established: Strain C is the slowest grower. (cards: slow-strain) It was reworded as "Strain C grows slowest holds. (cards: slow-strain)".');
    assert.deepEqual(await readArchivedFindings(readBoardFile), archived);

    // The copy in the board folder is the app's: a run's change of it is written back before the next run.
    await writeFile(path.join(await store.boardFolder(boardId), FINDINGS_ARCHIVE_FILE), "rewritten by a run\n");
    await runToEnd();
    assert.deepEqual(await readArchivedFindings(readBoardFile), archived);

    await store.recordCardAction(boardId, "slow-strain", "pin");
    agentProgram.findings = "## Established\n\n## Negative results\n\n## Dead ends\n";
    await runToEnd();
    assert.equal(await readBoardFile("findings.md"), withoutFast);
    assert.equal(
      (await store.readBoard(boardId, null)).rejectedRewrites?.findings,
      `"Strain C grows slowest holds. (cards: slow-strain)" was dropped, but it names the pinned card "slow-strain": keep it word for word in its section, and when a result contradicts it, mark it [disputed] and add the result as a finding of its own.`,
    );
  } finally {
    await cleanUp();
  }
});

test("after the table of a pinned card is replaced by a new version, a board run's rewrite of the findings note lets its finding leave and establishes another again on the new table; putting the old table back rejects nothing", async () => {
  const { dataFolder, store, boardId, agentProgram, runToEnd, readBoardFile, cleanUp } = await startMemoryBoard([COMPUTED_CARD, FAST_CARD]);
  try {
    await runToEnd();
    const slowFinding = "- Strain C grows slowest holds. (cards: slow-strain)\n";
    const findings = (await readBoardFile("findings.md"))!;
    assert.ok(findings.includes(slowFinding) && findings.includes("- Strain A grows fastest holds. (cards: fast-strain)\n"));
    await store.recordCardAction(boardId, "slow-strain", "pin");

    const newVersion = path.join(path.dirname(dataFolder), "new-version", "input.csv");
    await mkdir(path.dirname(newVersion));
    await writeFile(newVersion, "x,y\n1,3\n");
    await store.removeSource(boardId, "input.csv");
    assert.deepEqual(await store.addSources(boardId, [newVersion]), ["input 2.csv"]);
    const board = await store.readBoard(boardId, null);
    assert.deepEqual(board.cards.map((card) => card.id), []);
    assert.deepEqual(board.hiddenPinnedCards?.map((card) => card.id), ["slow-strain"]);

    // The run makes the fast-strain card again from the new table and establishes its finding on it, and lets the
    // finding of the pinned slow-strain card leave the note.
    agentProgram.cards = [{ ...FAST_CARD, id: "fast-strain-again", record: { ...FAST_CARD.record!, code: "print(open('sources/input 2.csv').read())", inputFiles: ["input 2.csv"] } as FakeCard["record"] }];
    const rewrite = "## Established\n- Strain A grows fastest holds in the new table. (cards: fast-strain-again)\n\n## Negative results\n\n## Dead ends\n";
    agentProgram.findings = rewrite;
    await runToEnd();
    assert.match(
      agentProgram.instructions.at(-1)!,
      /Cards that the findings note names and that are not shown, because a source they were made from was removed or replaced by another version: "slow-strain", "fast-strain"\./,
    );
    assert.equal((await store.readBoard(boardId, null)).rejectedRewrites?.findings, undefined);
    assert.equal(await readBoardFile("findings.md"), rewrite);
    assert.deepEqual(await readArchivedFindings(readBoardFile), [
      'Established: Strain C grows slowest holds. (cards: slow-strain) It named "slow-strain", not shown because a source it was made from was removed or replaced by another version.',
      'Established: Strain A grows fastest holds. (cards: fast-strain) It was reworded as "Strain A grows fastest holds in the new table. (cards: fast-strain-again)". It named "fast-strain", not shown because a source it was made from was removed or replaced by another version.',
    ]);
    assert.equal((await store.listMemoryVersions(boardId, "findings")).at(-1)!.droppedWithSourceChangedCards, 1);

    // The old table back, the pinned card is shown again, and a finding may name it again.
    assert.deepEqual(await store.addSources(boardId, [path.join(path.dirname(dataFolder), "input.csv")]), ["input.csv"]);
    assert.equal((await store.readBoard(boardId, null)).hiddenPinnedCards, undefined);
    agentProgram.findings = rewrite.replace("\n\n## Negative results", `\n${slowFinding}\n## Negative results`);
    await runToEnd();
    assert.equal((await store.readBoard(boardId, null)).rejectedRewrites?.findings, undefined);
    assert.equal(await readBoardFile("findings.md"), agentProgram.findings);
    assert.equal((await store.listMemoryVersions(boardId, "findings")).at(-1)!.droppedWithSourceChangedCards, undefined);
  } finally {
    await cleanUp();
  }
});

test("a finding the user wrote that names only cards whose source was replaced stays as written, and the board lists it for the user until it names a shown card again", async () => {
  const { dataFolder, store, runs, boardId, agentProgram, runToEnd, readBoardFile, cleanUp } = await startMemoryBoard([COMPUTED_CARD, FAST_CARD]);
  try {
    await runToEnd();
    const stated = "- [stated] Strain C grows slowest of all three. (cards: slow-strain)\n";
    const findings = (await readBoardFile("findings.md"))!.replace("\n\n## Negative results", `\n- Strain C grows slowest of all three. (cards: slow-strain)\n\n## Negative results`);
    await runs.saveMemoryFile(boardId, "findings", { text: findings });
    assert.ok((await readBoardFile("findings.md"))!.includes(stated));
    assert.equal((await store.readBoard(boardId, null)).statedFindingsWithSourceChangedCards, undefined);

    const newVersion = path.join(path.dirname(dataFolder), "new-version", "input.csv");
    await mkdir(path.dirname(newVersion));
    await writeFile(newVersion, "x,y\n1,3\n");
    await store.removeSource(boardId, "input.csv");
    assert.deepEqual(await store.addSources(boardId, [newVersion]), ["input 2.csv"]);
    // The inferred finding of the same card is not listed: a run may let it leave the note.
    assert.deepEqual((await store.readBoard(boardId, null)).statedFindingsWithSourceChangedCards, ["Strain C grows slowest of all three. (cards: slow-strain)"]);

    // A run keeps the stated finding word for word, and its rewrite is accepted.
    const rewrite = `## Established\n${stated}\n## Negative results\n\n## Dead ends\n`;
    agentProgram.cards = [];
    agentProgram.findings = rewrite;
    await runToEnd();
    assert.equal((await store.readBoard(boardId, null)).rejectedRewrites?.findings, undefined);
    assert.equal(await readBoardFile("findings.md"), rewrite);
    assert.deepEqual((await store.readBoard(boardId, null)).statedFindingsWithSourceChangedCards, ["Strain C grows slowest of all three. (cards: slow-strain)"]);

    assert.deepEqual(await store.addSources(boardId, [path.join(path.dirname(dataFolder), "input.csv")]), ["input.csv"]);
    assert.equal((await store.readBoard(boardId, null)).statedFindingsWithSourceChangedCards, undefined);
  } finally {
    await cleanUp();
  }
});

test("a board run that finds the findings note full is told to rebuild it from the cards, keeping the stated lines and disputed marks", async () => {
  const { store, runs, boardId, agentProgram, runToEnd, readBoardFile, cleanUp } = await startMemoryBoard([COMPUTED_CARD, FAST_CARD]);
  try {
    await runToEnd();
    const deadEnd = "- [stated] Clustering the time courses separates nothing.\n";
    await runs.saveMemoryFile(boardId, "findings", { text: `${(await readBoardFile("findings.md"))!}- Clustering the time courses separates nothing.\n` });
    assert.ok((await readBoardFile("findings.md"))!.endsWith(`## Dead ends\n${deadEnd}`));
    await store.recordCardAction(boardId, "fast-strain", "pin");
    await store.recordCardAction(boardId, "slow-strain", "thumbs-up");
    const fillers = Array.from({ length: 27 }, (_, index) => `- Approach ${index + 1} was tried.\n`);
    agentProgram.findings = `## Established\n- [disputed] Strain C grows slowest holds. (cards: slow-strain)\n- Strain A grows fastest holds. (cards: fast-strain)\n\n## Negative results\n\n## Dead ends\n${deadEnd}${fillers.join("")}`;
    await runToEnd();
    assert.equal(await readBoardFile("findings.md"), agentProgram.findings);
    assert.ok(!agentProgram.instructions.at(-1)!.includes(FINDINGS_REBUILD_START));

    agentProgram.findings = undefined;
    await runToEnd();
    assert.ok(
      agentProgram.instructions.at(-1)!.includes(
        `The note is full: to add a finding, rebuild it as follows. ${FINDINGS_REBUILD_START} first keep, word for word in their sections, every [stated] line and every finding that names a pinned card; then go through the cards on the board in this order, writing the findings they establish, until the note is full: the pinned cards ("fast-strain"), then the cards with a thumbs up ("slow-strain"), then`,
      ),
    );
    assert.ok(
      agentProgram.instructions.at(-1)!.includes(
        `When the lines you keep fill the note, add none. Read the current note only for the lines you keep and to put [disputed] after the dash of each finding that rests on the cards of a [disputed] finding. The other findings of the current note that do not fit leave it: the app keeps each finding that leaves the note, and the earlier wording of each finding you reword, in findings-archive.md.`,
      ),
    );
    assert.equal(
      await readBoardFile("findings.md"),
      `## Established\n- Strain A grows fastest holds. (cards: fast-strain)\n- [disputed] Strain C grows slowest holds. (cards: slow-strain)\n\n## Negative results\n\n## Dead ends\n${deadEnd}`,
    );
    assert.deepEqual(await readArchivedFindings(readBoardFile), fillers.map((line) => `Dead ends: ${line.slice(2, -1)}`));
  } finally {
    await cleanUp();
  }
});

test("rebuild from cards starts a run that only rebuilds the findings note, refused during a board run or another rebuild; a board run started during it takes the rebuild over", async () => {
  let isHeld = false;
  let letGo = () => {};
  const held = new Promise<void>((resolve) => (letGo = resolve));
  const { store, runs, boardId, boardFolder, agentProgram, runToEnd, readBoardFile, startPrompt, cleanUp } = await startMemoryBoard(
    [COMPUTED_CARD, FAST_CARD],
    () => (isHeld ? held : Promise.resolve()),
  );
  try {
    await runToEnd();
    isHeld = true;
    await runs.startRun(boardId, boardFolder);
    await assert.rejects(runs.startFindingsRebuild(boardId, boardFolder), RunAlreadyGoing);
    letGo();
    await waitUntil(() => !runs.hasAnyActiveRun(boardId));
    isHeld = false;

    await store.recordCardAction(boardId, "fast-strain", "pin");
    const findings = "## Established\n- Strain C grows slowest holds. (cards: slow-strain)\n- Strain A grows fastest holds. (cards: fast-strain)\n\n## Negative results\n\n## Dead ends\n";
    const rebuilt = "## Established\n- Strain A grows fastest holds. (cards: fast-strain)\n- Strain C grows slowest holds. (cards: slow-strain)\n\n## Negative results\n\n## Dead ends\n";
    assert.equal(await readBoardFile("findings.md"), findings);
    agentProgram.holdsFindingsRebuilds = true;
    const report = await runs.startFindingsRebuild(boardId, boardFolder);
    assert.equal(report.kind, "findings-rebuild");
    await assert.rejects(runs.startFindingsRebuild(boardId, boardFolder), TargetedRunAlreadyGoing);
    await waitUntil(() => agentProgram.isUpdateHeld());
    await assert.rejects(runs.saveMemoryFile(boardId, "findings", { text: "## Dead ends\n- Nothing.\n" }), RunAlreadyGoing);
    const instruction = agentProgram.instructions.at(-1)!;
    assert.ok(instruction.startsWith(FINDINGS_REBUILD_INSTRUCTION_HEADER));
    assert.ok(instruction.includes(`the pinned cards ("fast-strain"), then the cards with a thumbs up (none)`));
    // While the rebuild is in progress, its draft stays isolated outside the board folder even when a prompt ends.
    await startPrompt("why is strain C slow");
    await waitUntil(() => runs.readTargetedRunReports(boardId).every((run) => run.kind === "findings-rebuild"));
    assert.equal(await readBoardFile("findings.md"), findings);
    agentProgram.letGoUpdates();
    await waitUntil(() => runs.readTargetedRunReports(boardId).length === 0);
    const version = (await store.listMemoryVersions(boardId, "findings")).at(-1)!;
    assert.equal(version.text, rebuilt);
    assert.deepEqual(version.cause, { by: "run", runKind: "findings-rebuild", agentProgram: FAKE_AGENT_PROGRAM_NAME, model: "fake-model", afterLine: 1, upToLine: 1 });
    await waitUntil(() => !runs.hasAnyActiveRun(boardId));

    agentProgram.holdsFindingsRebuilds = true;
    await runs.startFindingsRebuild(boardId, boardFolder);
    await waitUntil(() => agentProgram.isUpdateHeld());
    await runToEnd();
    assert.ok(agentProgram.instructions.at(-1)!.includes(`The user asked to rebuild the note. ${FINDINGS_REBUILD_START}`));
    assert.equal(runs.readTargetedRunReports(boardId).length, 0);
  } finally {
    await cleanUp();
  }
});

test("incomplete findings commit replays missing archive entries on reopen, and archives past 16 MiB never block subsequent runs", async () => {
  const { dataFolder, store, agentProgram, boardId, boardFolder, runToEnd, readBoardFile, cleanUp } = await startMemoryBoard([COMPUTED_CARD, FAST_CARD]);
  try {
    await runToEnd();
    const boardJson = JSON.parse(await readFile(path.join(boardFolder, "board.json"), "utf8")) as { stateId: string };
    const stateDir = path.join(dataFolder, "board-state", boardJson.stateId);
    const prevFindings = (await readBoardFile("findings.md"))!;
    const newFindings = "## Established\n- Strain C grows slowest holds. (cards: slow-strain)\n\n## Negative results\n\n## Dead ends\n";

    // Simulate a crash after writing the pending commit journal before either archive or version completed.
    const versionsBefore = await store.listMemoryVersions(boardId, "findings");
    const nextVersionNumber = versionsBefore.at(-1)!.number + 1;
    await writeFile(
      path.join(stateDir, "pending-findings-commit.json"),
      JSON.stringify({
        previousText: prevFindings,
        newText: newFindings,
        cause: { by: "run", runKind: "board", agentProgram: FAKE_AGENT_PROGRAM_NAME, model: "fake-model", afterLine: 0, upToLine: 0 },
        versionNumber: nextVersionNumber,
        date: new Date().toLocaleDateString("en-CA"),
        droppedEntries: ["Established: Strain A grows fastest holds. (cards: fast-strain)"],
      }),
    );

    // Reopening/reading the board replays the pending commit idempotently (both archive and version).
    const versionsAfter = await store.listMemoryVersions(boardId, "findings");
    assert.equal(versionsAfter.at(-1)!.number, nextVersionNumber);
    assert.equal(versionsAfter.at(-1)!.text, newFindings);
    assert.deepEqual(await readArchivedFindings(readBoardFile), ["Established: Strain A grows fastest holds. (cards: fast-strain)"]);
    // Re-reading must not duplicate the version or the archive entry.
    assert.equal((await store.listMemoryVersions(boardId, "findings")).length, versionsAfter.length);
    assert.deepEqual(await readArchivedFindings(readBoardFile), ["Established: Strain A grows fastest holds. (cards: fast-strain)"]);

    // Grow private findings-archive.md just under 16 MiB, then drop another finding so the archive crosses 16 MiB.
    const privateArchivePath = path.join(stateDir, FINDINGS_ARCHIVE_FILE);
    const fillerLine = `- 2026-12-01 Established: Filler finding ${"x".repeat(4000)} (cards: slow-strain)\n`;
    await writeFile(privateArchivePath, `# Findings archive\n\n${fillerLine.repeat(4200)}`); // >16.5 MiB
    agentProgram.findings = "## Established\n\n## Negative results\n\n## Dead ends\n";
    await runToEnd();
    const archiveAfterCrossing = await readFile(privateArchivePath, "utf8");
    assert.ok(Buffer.byteLength(archiveAfterCrossing) > 16 * 1024 * 1024);
    assert.ok(archiveAfterCrossing.includes("Established: Strain C grows slowest holds. (cards: slow-strain)"));

    // A subsequent run (running syncMirrorsBeforeRun) must still succeed with the >16 MiB archive.
    agentProgram.findings = "## Established\n- Strain A grows fastest holds. (cards: fast-strain)\n\n## Negative results\n\n## Dead ends\n";
    await runToEnd();
    assert.equal((await store.readBoard(boardId, null)).findings, agentProgram.findings);
  } finally {
    await cleanUp();
  }
});

test("an interrupted or failed board run or findings rebuild that truncates findings.md restores the accepted findings without advancing history", async () => {
  const { store, runs, agentProgram, boardId, boardFolder, runToEnd, readBoardFile, cleanUp } = await startMemoryBoard([COMPUTED_CARD, FAST_CARD]);
  try {
    await runToEnd();
    const acceptedFindings = (await readBoardFile("findings.md"))!;
    assert.ok(acceptedFindings.includes("Strain C grows slowest holds."));
    const versionsBefore = await store.listMemoryVersions(boardId, "findings");

    const origStartRun = agentProgram.startRun.bind(agentProgram);

    // 1. A board run truncates its candidate and board findings.md and then fails: accepted findings must be restored and history must not advance.
    agentProgram.startRun = (req, progress) => {
      if (req.instruction.includes("Carry out") || !req.instruction.startsWith(FINDINGS_REBUILD_INSTRUCTION_HEADER)) {
        return {
          done: (async () => {
            await writeFile(path.join(req.boardFolder, "findings.md"), "");
            if (req.memoryCandidatePaths?.findings) await writeFile(req.memoryCandidatePaths.findings, "");
            throw new Error("Simulated mid-write crash");
          })(),
          stop: async () => {},
        };
      }
      return origStartRun(req, progress);
    };
    await runToEnd();
    assert.equal(await readBoardFile("findings.md"), acceptedFindings);
    assert.equal((await store.readBoard(boardId, null)).findings, acceptedFindings);
    assert.equal((await store.listMemoryVersions(boardId, "findings")).length, versionsBefore.length);
    assert.equal(await readBoardFile(FINDINGS_ARCHIVE_FILE), undefined);

    // 2. A findings-rebuild run truncates its candidate and board findings.md and is stopped: accepted findings must be restored without advancing history.
    let truncated!: () => void;
    let releaseStop!: () => void;
    const waitTruncated = new Promise<void>((resolve) => (truncated = resolve));
    const waitStopped = new Promise<void>((resolve) => (releaseStop = resolve));
    agentProgram.startRun = (req, progress) => {
      if (req.instruction.startsWith(FINDINGS_REBUILD_INSTRUCTION_HEADER)) {
        return {
          done: (async () => {
            await writeFile(path.join(req.boardFolder, "findings.md"), "");
            if (req.memoryCandidatePaths?.findings) await writeFile(req.memoryCandidatePaths.findings, "");
            truncated();
            await waitStopped;
          })(),
          stop: async () => {
            releaseStop();
          },
        };
      }
      return origStartRun(req, progress);
    };
    await runs.startFindingsRebuild(boardId, boardFolder);
    await waitTruncated;
    await runs.stopAllBoardRuns(boardId);
    assert.equal(await readBoardFile("findings.md"), acceptedFindings);
    assert.equal((await store.readBoard(boardId, null)).findings, acceptedFindings);
    assert.equal((await store.listMemoryVersions(boardId, "findings")).length, versionsBefore.length);
    assert.equal(await readBoardFile(FINDINGS_ARCHIVE_FILE), undefined);
  } finally {
    await cleanUp();
  }
});

test("an interest profile update and a findings rebuild going at once each write their rewrite in a private folder of their own, removed when they end", async () => {
  const { dataFolder, store, runs, agentProgram, boardId, boardFolder, runToEnd, cleanUp } = await startMemoryBoard([COMPUTED_CARD, FAST_CARD]);
  try {
    await runToEnd();
    const memoryRequests: RunRequest[] = [];
    const origStartRun = agentProgram.startRun.bind(agentProgram);
    agentProgram.startRun = (req, progress) => {
      if (req.memoryCandidatePaths !== undefined) memoryRequests.push(req);
      return origStartRun(req, progress);
    };
    agentProgram.holdsInterestProfileUpdates = true;
    agentProgram.holdsFindingsRebuilds = true;
    const { lineNumber } = await store.recordPrompt(boardId, "compare the strains", undefined);
    await runs.learnStatement(boardId, boardFolder, lineNumber);
    await runs.startFindingsRebuild(boardId, boardFolder);
    const candidatePaths = () => memoryRequests.flatMap((req) => Object.values(req.memoryCandidatePaths ?? {}));
    await waitUntil(() => candidatePaths().length === 2 && candidatePaths().every((candidatePath) => existsSync(candidatePath)));

    const stagingRoot = await realpath(path.join(dataFolder, "memory-staging"));
    const folders = memoryRequests.map((req) => req.extraWritableFolders ?? []);
    assert.deepEqual(folders.map((granted) => granted.length), [1, 1]);
    const [profileFolder, findingsFolder] = folders.map((granted) => granted[0]!);
    assert.notEqual(profileFolder, findingsFolder);
    for (const [folder, req] of [profileFolder, findingsFolder].map((folder, index) => [folder!, memoryRequests[index]!] as const)) {
      assert.ok((await realpath(folder)).startsWith(stagingRoot + path.sep), folder);
      for (const candidatePath of Object.values(req.memoryCandidatePaths!)) assert.equal(path.dirname(candidatePath), folder);
    }

    agentProgram.letGoUpdates();
    await waitUntil(() => !runs.hasAnyActiveRun(boardId));
    assert.equal(existsSync(profileFolder!), false);
    assert.equal(existsSync(findingsFolder!), false);
  } finally {
    agentProgram.letGoUpdates();
    await cleanUp();
  }
});

test("a concurrent prompt modifying board-folder memory files during an active board run cannot supply accepted rewrites or receive memory staging access", async () => {
  let holdBoardRun = false;
  let releaseBoardRun = () => {};
  let boardRunEntered = false;
  let boardRunEnteredResolve = () => {};
  const waitBoardRunEntered = new Promise<void>((resolve) => (boardRunEnteredResolve = resolve));
  const boardRunHold = new Promise<void>((resolve) => (releaseBoardRun = resolve));
  const { store, runs, agentProgram, boardId, boardFolder, runToEnd, readBoardFile, startPrompt, cleanUp } = await startMemoryBoard([
    COMPUTED_CARD,
    FAST_CARD,
  ]);
  try {
    await runToEnd();
    const acceptedFindings = (await readBoardFile("findings.md"))!;
    const acceptedProfile = (await readBoardFile("interest-profile.md"))!;
    const findingsVersionsBefore = await store.listMemoryVersions(boardId, "findings");

    const seenRequests: RunRequest[] = [];
    const origStartRun = agentProgram.startRun.bind(agentProgram);
    agentProgram.startRun = (req, progress) => {
      seenRequests.push(req);
      const isBoardRun =
        !req.instruction.startsWith(TARGETED_RUN_INSTRUCTION_HEADER) &&
        !req.instruction.startsWith(INTEREST_PROFILE_UPDATE_INSTRUCTION_HEADER) &&
        !req.instruction.startsWith(FINDINGS_REBUILD_INSTRUCTION_HEADER);
      if (holdBoardRun && isBoardRun) {
        return {
          done: (async () => {
            boardRunEntered = true;
            boardRunEnteredResolve();
            await boardRunHold;
          })(),
          stop: async () => {
            releaseBoardRun();
          },
        };
      }
      return origStartRun(req, progress);
    };

    // Start a board run that makes NO findings rewrite, and hold it open while a concurrent prompt
    // overwrites board-folder findings.md and interest-profile.md directly.
    holdBoardRun = true;
    await runs.startRun(boardId, boardFolder);
    await waitBoardRunEntered;
    assert.equal(boardRunEntered, true);

    agentProgram.targetedRunWrites = {
      findings: "## Established\n- Tampered by concurrent prompt (cards: slow-strain)\n\n## Negative results\n\n## Dead ends\n",
      profile: "## Goal\n- Tampered profile by concurrent prompt.\n",
    };
    await startPrompt("concurrent tamper attempt");
    await waitUntil(() => runs.readTargetedRunReports(boardId).length === 0);

    // The prompt run must NOT have received extraWritableFolders or memoryCandidatePaths,
    // and its tampering in the board folder must already be reverted immediately.
    const boardReq = seenRequests.find((req) => !req.instruction.startsWith(TARGETED_RUN_INSTRUCTION_HEADER));
    const promptReq = seenRequests.find((req) => req.instruction.startsWith(TARGETED_RUN_INSTRUCTION_HEADER));
    assert.ok(boardReq?.extraWritableFolders && boardReq.extraWritableFolders.length === 1);
    assert.ok(boardReq?.memoryCandidatePaths?.findings);
    assert.ok(boardReq?.memoryCandidatePaths?.["interest-profile"]);
    assert.equal(promptReq?.extraWritableFolders, undefined);
    assert.equal(promptReq?.memoryCandidatePaths, undefined);
    assert.equal(await readBoardFile("findings.md"), acceptedFindings);

    // Even if tampered again right before the board run ends, the board run only reads its isolated candidate file.
    await writeFile(path.join(boardFolder, "findings.md"), "## Established\n- Tampered right before board end (cards: slow-strain)\n");
    releaseBoardRun();
    await waitUntil(() => !runs.hasAnyActiveRun(boardId));

    // Findings must remain the accepted snapshot: no tampered text accepted, no spurious archive entry, no new findings version.
    assert.equal(await readBoardFile("findings.md"), acceptedFindings);
    assert.equal((await store.readBoard(boardId, null)).findings, acceptedFindings);
    assert.equal((await store.listMemoryVersions(boardId, "findings")).length, findingsVersionsBefore.length);
    assert.equal(await readBoardFile(FINDINGS_ARCHIVE_FILE), undefined);
    // Interest profile only reflects legitimate updates, never the prompt's direct tampering.
    const finalProfile = (await readBoardFile("interest-profile.md"))!;
    assert.ok(!finalProfile.includes("Tampered profile by concurrent prompt"));
    assert.ok(finalProfile === acceptedProfile || finalProfile.includes("concurrent tamper attempt"));
  } finally {
    releaseBoardRun();
    await cleanUp();
  }
});

test("an export report writer whose sources cannot be copied still runs, with no source in its workspace, and says why", async () => {
  const boardFolder = await makeBoardFolder();
  const agentProgram = new FakeAgentProgram([]);
  const runs = new RunController(new BoardStore(tmpdir(), DEFAULT_CHOICE), [agentProgram], 5, { uvFolders: UV_FOLDERS, dataFolder: path.join(boardFolder, "data"), uvDownload: pinUvDownload() });
  try {
    const readable = path.join(boardFolder, "sources", "a-readable.csv");
    await writeFile(readable, "x,y\n1,2\n");
    let workspaceSources: string[] | undefined;
    agentProgram.synthesizeExportReport = async (request) => {
      workspaceSources = await readdir(path.join(request.boardFolder, "sources"));
      return "## Summary\n\nStrain A grows fastest.\n";
    };
    const instruction = createExportReportInstruction({ reportTitle: "Report", boardName: "Board", notes: "", interestProfile: "", pinnedCards: [], parts: [], isCurrentDirectionLeftOut: false });
    const result = await runs.runExportReportSynthesis("board", boardFolder, [], "", [readable, path.join(boardFolder, "sources", "b-missing.csv")], instruction);
    assert.equal(result.ok, true);
    assert.ok(result.ok);
    assert.equal(result.markdown, "## Summary\n\nStrain A grows fastest.");
    assert.match(result.sourcesProblem ?? "", /ENOENT/);
    assert.deepEqual(workspaceSources, [], "a source copied before the failure is removed, so the writer reads none");
  } finally {
    await rm(boardFolder, { recursive: true, force: true });
  }
});
