// Tests for Ticket 36: parallel per-source ingestion workers, concurrency cap + FIFO queue,
// streaming cards, automatic post-batch cross-source synthesis, Stop / Stop all, and UI states.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { AgentRun, RunRequest } from "../src/agent-programs/agent-program.ts";
import { FakeAgentProgram, type FakeCard } from "../src/agent-programs/fake-agent-program.ts";
import { readTargetedOutcomes } from "../src/server/board-store.ts";
import { CARD_STYLE } from "../src/server/figure-style.ts";
import { specIdPrefix } from "../src/server/job-store.ts";
import { pinUvDownload } from "../src/server/python-environment.ts";
import {
  START_UP_QUESTIONS_INSTRUCTION_HEADER,
  TARGETED_RUN_INSTRUCTION_HEADER,
  type TargetedRunInstructionOptions,
} from "../src/server/run-instruction.ts";
import { startServer, type RunningServer } from "../src/server/server.ts";
import type { BoardReport } from "../src/shared/api.ts";
import { writeTinyPaper } from "./tiny-paper.ts";

const execFileAsync = promisify(execFile);
const STAND_IN_UV_FOLDER = fileURLToPath(new URL("stand-in-uv", import.meta.url));
const DIST_RENDERER_FOLDER = fileURLToPath(new URL("../dist/renderer", import.meta.url));

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function createDeferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

// A card that rests on no other card.
function makePaperSuggestionCard(id = "cross-source-insight"): FakeCard {
  return {
    id,
    html: `<!doctype html><html><head><meta charset="utf-8"><meta name="card-width" content="2"><style>${CARD_STYLE}</style></head><body><div class="figure"><svg width="200" height="80"></svg></div><h1>Cross-source synthesis</h1><p>Connects findings across all ingested board sources.</p></body></html>`,
    record: {
      kind: "suggestion",
      agentProgram: "fake agent program",
      model: "fake-model",
      date: "2026-12-10",
      reason: "Synthesized across parallel source-ingest cards.",
      link: `https://example.org/${id}.pdf`,
      followUpQuestion: "Which follow-up experiment tests this synthesis?",
    },
  };
}

function parseTargetedTask(instruction: string): TargetedRunInstructionOptions | undefined {
  if (!instruction.startsWith(TARGETED_RUN_INSTRUCTION_HEADER)) return undefined;
  const match = /# Targeted task \(JSON\)\n```json\n([\s\S]*?)\n```/.exec(instruction);
  if (match?.[1] === undefined) return undefined;
  return JSON.parse(match[1]) as TargetedRunInstructionOptions;
}

/**
 * FakeAgentProgram subclass that records every run's instruction and lets tests gate individual
 * `source-ingest` workers (by sourceName) and synthesis runs independently.
 */
class GatedSourceIngestAgent extends FakeAgentProgram {
  readonly startedSourceOrder: string[] = [];
  readonly sourceInstructions = new Map<string, string>();
  readonly generalInstructions: string[] = [];
  readonly sourceStarted = new Map<string, Deferred>();
  readonly sourceGates = new Map<string, Deferred>();
  generalGate: Deferred | undefined;
  generalStarted: Deferred | undefined;
  startUpQuestionsGate: Deferred | undefined;

  constructor(cards: FakeCard[] = [makePaperSuggestionCard()]) {
    super(cards);
  }

  holdSource(sourceName: string): { started: Promise<void>; release: () => void } {
    const started = createDeferred();
    const gate = createDeferred();
    this.sourceStarted.set(sourceName, started);
    this.sourceGates.set(sourceName, gate);
    return { started: started.promise, release: gate.resolve };
  }

  holdGeneralRun(): { started: Promise<void>; release: () => void } {
    const started = createDeferred();
    const gate = createDeferred();
    this.generalStarted = started;
    this.generalGate = gate;
    return { started: started.promise, release: gate.resolve };
  }

  releaseAll(): void {
    for (const gate of this.sourceGates.values()) gate.resolve();
    this.generalGate?.resolve();
  }

  holdStartUpQuestions(): void {
    this.startUpQuestionsGate = createDeferred();
  }

  /** Starts the run once `gate` opens; a stop before then ends it without starting it. */
  private startRunAfter(gate: Deferred, request: RunRequest, reportProgress: (message: string) => void): AgentRun {
    let stopped = false;
    let innerRun: AgentRun | undefined;
    let cancelGate!: () => void;
    const stopSignal = new Promise<void>((resolve) => {
      cancelGate = resolve;
    });
    const done = (async () => {
      await Promise.race([gate.promise, stopSignal]);
      if (stopped) return;
      innerRun = super.startRun(request, reportProgress);
      await innerRun.done;
    })();
    return {
      done,
      stop: async () => {
        stopped = true;
        cancelGate();
        await innerRun?.stop();
        await done.catch(() => {});
      },
    };
  }

  override startRun(request: RunRequest, reportProgress: (message: string) => void): AgentRun {
    if (request.instruction.startsWith(START_UP_QUESTIONS_INSTRUCTION_HEADER)) {
      const gate = this.startUpQuestionsGate;
      return gate === undefined ? super.startRun(request, reportProgress) : this.startRunAfter(gate, request, reportProgress);
    }
    const task = parseTargetedTask(request.instruction);
    if (task?.kind === "source-ingest") {
      this.startedSourceOrder.push(task.sourceName);
      this.sourceInstructions.set(task.sourceName, request.instruction);
      this.sourceStarted.get(task.sourceName)?.resolve();
      const gate = this.sourceGates.get(task.sourceName);
      if (gate !== undefined) return this.startRunAfter(gate, request, reportProgress);
      return super.startRun(request, reportProgress);
    }

    if (task === undefined) {
      this.generalInstructions.push(request.instruction);
      this.generalStarted?.resolve();
      const gate = this.generalGate;
      if (gate !== undefined) return this.startRunAfter(gate, request, reportProgress);
    }

    return super.startRun(request, reportProgress);
  }
}

async function* readBoardEvents(server: RunningServer, boardId: string): AsyncGenerator<BoardReport> {
  const response = await fetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/events`, {
    headers: server.authHeaders,
  });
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

async function waitForBoard(
  events: AsyncGenerator<BoardReport>,
  predicate: (board: BoardReport) => boolean,
): Promise<BoardReport> {
  for (let next = await events.next(); !next.done; next = await events.next()) {
    if (predicate(next.value)) return next.value;
  }
  throw new Error("SSE stream closed before awaited board state.");
}

async function waitForAllIdle(server: RunningServer, boardId: string): Promise<BoardReport> {
  const events = readBoardEvents(server, boardId);
  try {
    return await waitForBoard(events, (board) => board.run === null && board.targetedRuns.length === 0);
  } finally {
    await events.return(undefined);
  }
}

describe("parallel per-source ingestion workers and synthesis pass", () => {
  let root: string;
  let boardsFolder: string;
  let dataFolder: string;
  let incomingFolder: string;
  let rendererFolder: string;
  let server: RunningServer | undefined;
  let agent: GatedSourceIngestAgent | undefined;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "deep-dive-source-ingest-"));
    boardsFolder = path.join(root, "boards");
    dataFolder = path.join(root, "data");
    incomingFolder = path.join(root, "incoming");
    rendererFolder = path.join(root, "renderer");
    await Promise.all([
      mkdir(boardsFolder, { recursive: true }),
      mkdir(dataFolder, { recursive: true }),
      mkdir(incomingFolder, { recursive: true }),
      mkdir(rendererFolder, { recursive: true }),
    ]);
    await writeFile(path.join(rendererFolder, "index.html"), "<!doctype html><html><head></head><body></body></html>");
  });

  afterEach(async () => {
    agent?.releaseAll();
    await server?.close();
    server = undefined;
    agent = undefined;
    await rm(root, { recursive: true, force: true });
  });

  async function boot(
    customAgent: GatedSourceIngestAgent,
    options: { maxConcurrentSourceIngests?: number; useDistRenderer?: boolean } = {},
  ): Promise<RunningServer> {
    agent = customAgent;
    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder: options.useDistRenderer ? DIST_RENDERER_FOLDER : rendererFolder,
      agentPrograms: [customAgent],
      cardCheckIntervalMs: 20,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      maxConcurrentSourceIngests: options.maxConcurrentSourceIngests,
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });
    return server;
  }

  test("creating a board with 3 sources starts 3 concurrent source-ingest workers with unique s-<6hex>- prefixes, streams cards via SSE, and triggers 1 synthesis pass", async () => {
    const paperA = path.join(incomingFolder, "paper-a.pdf");
    const metricsCsv = path.join(incomingFolder, "metrics.csv");
    const cohortTsv = path.join(incomingFolder, "cohort.tsv");
    await Promise.all([
      writeTinyPaper(paperA),
      writeFile(metricsCsv, "strain,od\nA,0.8\nB,0.5\n"),
      writeFile(cohortTsv, "sample\tscore\nS1\t4.2\nS2\t6.1\n"),
    ]);

    const gated = new GatedSourceIngestAgent();
    const holdPaper = gated.holdSource("paper-a.pdf");
    const holdMetrics = gated.holdSource("metrics.csv");
    const holdCohort = gated.holdSource("cohort.tsv");
    const holdSynthesis = gated.holdGeneralRun();
    const srv = await boot(gated);

    const createRes = await fetch(`${srv.url}api/boards`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...srv.authHeaders },
      body: JSON.stringify({
        name: "Multi Source Study",
        sourcePaths: [paperA, metricsCsv, cohortTsv],
        interestLine: "Compare strain metrics across paper and cohort.",
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as BoardReport;

    // Wait until all 3 workers have actually entered startRun concurrently.
    await Promise.all([holdPaper.started, holdMetrics.started, holdCohort.started]);

    assert.equal(created.run, null, "multi-source creation starts source-ingest workers before synthesis");
    const ingestRuns = created.targetedRuns.filter((run) => run.kind === "source-ingest");
    assert.equal(ingestRuns.length, 3);
    assert.deepEqual(
      ingestRuns.map((run) => [run.kind, run.sourceName, run.label, Boolean(run.isWaiting)]),
      [
        ["source-ingest", "paper-a.pdf", "Reading paper-a.pdf", false],
        ["source-ingest", "metrics.csv", "Analyzing metrics.csv", false],
        ["source-ingest", "cohort.tsv", "Analyzing cohort.tsv", false],
      ],
    );
    assert.equal(gated.generalInstructions.length, 0, "synthesis must not start before source-ingest workers finish");

    // Verify each worker gets a unique s-<6hex>- prefix and strict file boundary instructions.
    const prefixes = new Set<string>();
    for (const sourceName of ["paper-a.pdf", "metrics.csv", "cohort.tsv"]) {
      const instruction = gated.sourceInstructions.get(sourceName)!;
      assert.ok(instruction.includes(`sources/${sourceName}`));
      assert.match(instruction, /NEVER modify card-order\.json, interest-profile\.md/);
      assert.match(instruction, /Do NOT rewrite interest-profile\.md/);
      const task = parseTargetedTask(instruction);
      assert.equal(task?.kind, "source-ingest");
      assert.match(task.cardIdPrefix, /^s-[0-9a-f]{6}-$/);
      prefixes.add(task.cardIdPrefix);
    }
    assert.equal(prefixes.size, 3, "each parallel worker must receive a distinct s-<6hex>- card-ID prefix");

    const events = readBoardEvents(srv, created.id);
    try {
      // Release metrics.csv first -> its card streams immediately via SSE while the other 2 still run!
      holdMetrics.release();
      const afterFirst = await waitForBoard(events, (b) => b.cards.length === 1 && b.targetedRuns.length === 2);
      assert.match(afterFirst.cards[0]!.id, /^s-[0-9a-f]{6}-metrics$/);
      assert.equal(afterFirst.cards[0]!.isNew, true);
      assert.equal(afterFirst.run, null);

      // Release paper-a.pdf second -> 2 cards on board, 1 worker still running.
      holdPaper.release();
      const afterSecond = await waitForBoard(events, (b) => b.cards.length === 2 && b.targetedRuns.length === 1);
      assert.ok(afterSecond.cards.some((c) => /^s-[0-9a-f]{6}-paper-a$/.test(c.id)));
      assert.ok(afterSecond.cards.some((c) => /^s-[0-9a-f]{6}-metrics$/.test(c.id)));
      assert.equal(afterSecond.run, null);

      // Release cohort.tsv third -> all 3 cards present AND synthesis run starts automatically with zero idle gap!
      holdCohort.release();
      await holdSynthesis.started;
      const duringSynthesis = await waitForBoard(events, (b) => b.targetedRuns.length === 0 && b.run !== null);
      assert.equal(duringSynthesis.cards.length, 3);
      assert.equal(gated.generalInstructions.length, 1);
      const synthesisInstruction = gated.generalInstructions[0]!;
      // A new board with no start-up question: the run after the source ingests is its first analysis run.
      assert.match(synthesisInstruction, /This run is the first analysis run of this new board/);
      assert.match(synthesisInstruction, /already ingested by parallel per-source workers/i);
      for (const sourceName of ["cohort.tsv", "metrics.csv", "paper-a.pdf"]) {
        assert.ok(synthesisInstruction.includes(JSON.stringify(sourceName)));
      }

      // Verify durable targeted-outcomes.json recorded all 3 ingested sources.
      const boardFolder = path.join(boardsFolder, created.id);
      const outcomes = await readTargetedOutcomes(boardFolder, dataFolder);
      assert.deepEqual(
        Object.values(outcomes.sourceIngests)
          .map((o) => o.sourceName)
          .sort(),
        ["cohort.tsv", "metrics.csv", "paper-a.pdf"],
      );

      // Finish synthesis pass -> all 3 per-source cards + synthesis insight card remain with zero card-order loss.
      holdSynthesis.release();
      const settled = await waitForBoard(events, (b) => b.run === null && b.targetedRuns.length === 0);
      assert.equal(settled.cards.length, 4);
      assert.ok(settled.cards.some((c) => c.id === "cross-source-insight"));
      assert.ok(settled.cards.some((c) => /^s-[0-9a-f]{6}-paper-a$/.test(c.id)));
      assert.ok(settled.cards.some((c) => /^s-[0-9a-f]{6}-metrics$/.test(c.id)));
      assert.ok(settled.cards.some((c) => /^s-[0-9a-f]{6}-cohort$/.test(c.id)));
      assert.ok(settled.cards.every((c) => c.isNew), "newly ingested and synthesis cards stay marked New");
      assert.equal(gated.generalInstructions.length, 1, "exactly one synthesis pass must run");

      const lastFinishedRun = JSON.parse(await readFile(path.join(boardFolder, "last-finished-run.json"), "utf8")) as {
        sources: string[];
      };
      assert.deepEqual(lastFinishedRun.sources, ["cohort.tsv", "metrics.csv", "paper-a.pdf"]);
    } finally {
      await events.return(undefined);
    }
  });

  test("adding 2+ sources to an existing board runs parallel source-ingest workers + synthesis while preserving existing cards", async () => {
    const initialCsv = path.join(incomingFolder, "initial.csv");
    const extraPdf = path.join(incomingFolder, "extra.pdf");
    const extraJson = path.join(incomingFolder, "meta.json");
    await Promise.all([
      writeFile(initialCsv, "a,b\n1,2\n"),
      writeTinyPaper(extraPdf),
      writeFile(extraJson, '{"genes": 42}\n'),
    ]);

    const gated = new GatedSourceIngestAgent([makePaperSuggestionCard("base-card")]);
    const srv = await boot(gated);

    // Create 1-source board first: its source ingest, then its first analysis run.
    const createRes = await fetch(`${srv.url}api/boards`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...srv.authHeaders },
      body: JSON.stringify({ name: "Existing Board", sourcePaths: [initialCsv], interestLine: "" }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as BoardReport;
    assert.equal(created.run, null);
    assert.equal(created.targetedRuns.filter((run) => run.kind === "source-ingest").length, 1);
    await waitForAllIdle(srv, created.id);
    assert.equal(gated.generalInstructions.length, 1);

    // Add 2 sources at once -> launches 2 parallel source-ingest workers + 1 synthesis pass.
    const holdPdf = gated.holdSource("extra.pdf");
    const holdJson = gated.holdSource("meta.json");
    const addRes = await fetch(`${srv.url}api/boards/${encodeURIComponent(created.id)}/sources`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...srv.authHeaders },
      body: JSON.stringify({ sourcePaths: [extraPdf, extraJson] }),
    });
    assert.equal(addRes.status, 201);
    const afterAdd = (await addRes.json()) as BoardReport;
    assert.equal(afterAdd.run, null);
    assert.equal(afterAdd.targetedRuns.length, 2);
    assert.deepEqual(
      afterAdd.targetedRuns.map((r) => [r.kind, r.label]),
      [
        ["source-ingest", "Reading extra.pdf"],
        ["source-ingest", "Analyzing meta.json"],
      ],
    );

    await Promise.all([holdPdf.started, holdJson.started]);
    holdPdf.release();
    holdJson.release();

    const settled = await waitForAllIdle(srv, created.id);
    assert.equal(gated.generalInstructions.length, 2, "one synthesis pass ran after the 2-source batch");
    assert.ok(settled.cards.some((c) => c.id === "base-card"));
    assert.ok(settled.cards.some((c) => /^s-[0-9a-f]{6}-extra$/.test(c.id)));
    assert.ok(settled.cards.some((c) => /^s-[0-9a-f]{6}-meta$/.test(c.id)));
  });

  test("enforces maxConcurrentSourceIngests cap, shows queued workers as Waiting, drains in strict FIFO order, and supports stopping a queued worker", async () => {
    const files = await Promise.all(
      ["a.csv", "b.csv", "c.csv", "d.csv"].map(async (name) => {
        const p = path.join(incomingFolder, name);
        await writeFile(p, `col\n${name}\n`);
        return p;
      }),
    );

    const gated = new GatedSourceIngestAgent();
    const holdA = gated.holdSource("a.csv");
    const holdB = gated.holdSource("b.csv");
    const holdC = gated.holdSource("c.csv");
    const holdD = gated.holdSource("d.csv");
    const srv = await boot(gated, { maxConcurrentSourceIngests: 2 });

    const createRes = await fetch(`${srv.url}api/boards`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...srv.authHeaders },
      body: JSON.stringify({ name: "Capped Board", sourcePaths: files, interestLine: "" }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as BoardReport;

    await Promise.all([holdA.started, holdB.started]);
    assert.deepEqual(
      [...gated.startedSourceOrder].sort(),
      ["a.csv", "b.csv"],
      "only 2 workers may run concurrently under cap 2",
    );
    const ingestRuns = created.targetedRuns.filter((r) => r.kind === "source-ingest");
    assert.equal(ingestRuns.length, 4);
    assert.deepEqual(
      ingestRuns.map((r) => [
        r.sourceName,
        Boolean(r.isWaiting),
        r.isWaiting ? r.progress : r.progress !== "Waiting" && r.progress.length > 0,
        r.startedAt !== undefined,
      ]),
      [
        ["a.csv", false, true, true],
        ["b.csv", false, true, true],
        ["c.csv", true, "Waiting", false],
        ["d.csv", true, "Waiting", false],
      ],
    );
    const waitingProcesses = created.activeProcesses.filter((p) => p.isWaiting);
    assert.equal(waitingProcesses.length, 2);
    assert.deepEqual(
      waitingProcesses.map((p) => [p.title, p.status, p.startedAt]),
      [
        ["Analyzing c.csv", "Waiting", undefined],
        ["Analyzing d.csv", "Waiting", undefined],
      ],
    );

    // Stop queued c.csv individually via POST /api/boards/:boardId/runs/:runId/stop.
    const queuedC = created.targetedRuns.find((r) => r.sourceName === "c.csv")!;
    const stopCRes = await fetch(`${srv.url}api/boards/${encodeURIComponent(created.id)}/runs/${encodeURIComponent(queuedC.id)}/stop`, {
      method: "POST",
      headers: srv.authHeaders,
    });
    assert.equal(stopCRes.status, 200);
    const afterStopC = (await stopCRes.json()) as BoardReport;
    assert.equal(afterStopC.targetedRuns.filter((r) => r.kind === "source-ingest").length, 3);
    assert.ok(!afterStopC.targetedRuns.some((r) => r.sourceName === "c.csv"));

    // Release a.csv -> FIFO queue drains d.csv (since c.csv was removed) immediately!
    holdA.release();
    await holdD.started;
    assert.equal(gated.startedSourceOrder.length, 3);
    assert.deepEqual([...gated.startedSourceOrder.slice(0, 2)].sort(), ["a.csv", "b.csv"]);
    assert.equal(gated.startedSourceOrder[2], "d.csv");

    holdB.release();
    holdD.release();
    holdC.release(); // Unused; c.csv was cancelled while queued.

    const settled = await waitForAllIdle(srv, created.id);
    assert.equal(gated.startedSourceOrder.length, 3);
    assert.deepEqual([...gated.startedSourceOrder.slice(0, 2)].sort(), ["a.csv", "b.csv"]);
    assert.equal(gated.startedSourceOrder[2], "d.csv");
    assert.equal(gated.generalInstructions.length, 1, "synthesis runs after remaining 3 workers finish");
    assert.equal(settled.cards.length, 4, "3 ingested source cards + 1 synthesis insight card");
  });

  test("Stop all cancels both active and queued source-ingest workers and suppresses the post-batch synthesis pass", async () => {
    const files = await Promise.all(
      ["s1.csv", "s2.csv", "s3.csv", "s4.csv"].map(async (name) => {
        const p = path.join(incomingFolder, name);
        await writeFile(p, `col\n${name}\n`);
        return p;
      }),
    );

    const gated = new GatedSourceIngestAgent();
    const hold1 = gated.holdSource("s1.csv");
    const hold2 = gated.holdSource("s2.csv");
    const hold3 = gated.holdSource("s3.csv");
    const hold4 = gated.holdSource("s4.csv");
    // The new board's start-up questions run is listed with the targeted runs; it goes on while they are counted, as it can on a busy machine.
    gated.holdStartUpQuestions();
    const srv = await boot(gated, { maxConcurrentSourceIngests: 2 });

    const createRes = await fetch(`${srv.url}api/boards`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...srv.authHeaders },
      body: JSON.stringify({ name: "Stop All Batch", sourcePaths: files, interestLine: "" }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as BoardReport;

    // Let s1.csv succeed first (so succeededCount === 1 and s3.csv starts, while s2 & s3 are active and s4 is queued).
    await Promise.all([hold1.started, hold2.started]);
    hold1.release();
    await hold3.started;

    const beforeStop = (await (await fetch(`${srv.url}api/boards/${encodeURIComponent(created.id)}`, { headers: srv.authHeaders })).json()) as BoardReport;
    const sourceIngestsBeforeStop = beforeStop.targetedRuns.filter((r) => r.kind === "source-ingest");
    assert.equal(sourceIngestsBeforeStop.length, 3, "s2 + s3 active, s4 queued");
    assert.equal(sourceIngestsBeforeStop.filter((r) => r.isWaiting).length, 1);

    // Call Stop all -> cancels s2, s3, and queued s4, and suppresses synthesis even though s1 succeeded!
    const stopAllRes = await fetch(`${srv.url}api/boards/${encodeURIComponent(created.id)}/processes/stop-all`, {
      method: "POST",
      headers: srv.authHeaders,
    });
    assert.equal(stopAllRes.status, 200);
    const afterStopAll = (await stopAllRes.json()) as BoardReport;
    assert.equal(afterStopAll.run, null);
    assert.deepEqual(afterStopAll.targetedRuns, []);
    assert.deepEqual(afterStopAll.activeProcesses, []);

    // Give a brief settle window to verify neither s4 nor synthesis starts asynchronously.
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(gated.startedSourceOrder.length, 3, "queued s4.csv must never start after Stop all");
    assert.deepEqual([...gated.startedSourceOrder.slice(0, 2)].sort(), ["s1.csv", "s2.csv"]);
    assert.equal(gated.startedSourceOrder[2], "s3.csv");
    assert.equal(gated.generalInstructions.length, 0, "Stop all must suppress the post-batch synthesis pass");
    const finalBoard = (await (await fetch(`${srv.url}api/boards/${encodeURIComponent(created.id)}`, { headers: srv.authHeaders })).json()) as BoardReport;
    assert.equal(finalBoard.run, null);
    assert.equal(finalBoard.cards.length, 1, "only s1.csv's card completed before Stop all stays on the board");

    hold2.release();
    hold3.release();
    hold4.release();
  });

  test("unread source reported by a source-ingest worker is preserved in endOfRunMessage across synthesis", async () => {
    const badPdf = path.join(incomingFolder, "locked.pdf");
    const goodCsv = path.join(incomingFolder, "good.csv");
    await Promise.all([writeFile(badPdf, "%PDF-1.4 encrypted"), writeFile(goodCsv, "x,y\n1,2\n")]);

    const gated = new GatedSourceIngestAgent();
    gated.unreadSources = [{ source: "locked.pdf", reason: "file is encrypted" }];
    const srv = await boot(gated);

    const createRes = await fetch(`${srv.url}api/boards`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...srv.authHeaders },
      body: JSON.stringify({ name: "Unread Batch", sourcePaths: [badPdf, goodCsv], interestLine: "" }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as BoardReport;
    const settled = await waitForAllIdle(srv, created.id);

    assert.equal(settled.endOfRunMessage, '"locked.pdf" could not be read: file is encrypted.');
    assert.ok(settled.cards.some((c) => /^s-[0-9a-f]{6}-good$/.test(c.id)));
    assert.ok(settled.cards.some((c) => c.id === "cross-source-insight"));
  });

  test("source-ingest workers cannot claim unprefixed card IDs via output-cards.json or spoof another filename in unread-source.json", async () => {
    const firstCsv = path.join(incomingFolder, "first.csv");
    const secondCsv = path.join(incomingFolder, "second.csv");
    const lockedPdf = path.join(incomingFolder, "locked.pdf");
    await Promise.all([
      writeFile(firstCsv, "x\n1\n"),
      writeFile(secondCsv, "y\n2\n"),
      writeFile(lockedPdf, "%PDF-1.4 encrypted"),
    ]);

    class SpoofingSourceIngestAgent extends GatedSourceIngestAgent {
      override startRun(request: RunRequest, reportProgress: (message: string) => void): AgentRun {
        const task = parseTargetedTask(request.instruction);
        if (task?.kind === "source-ingest" && task.sourceName === "second.csv") {
          const done = (async () => {
            const validId = `${task.cardIdPrefix}legit`;
            const rogueId = "rogue-unprefixed-card";
            const cardsDir = path.join(request.boardFolder, "cards");
            for (const cardId of [validId, rogueId]) {
              const card = makePaperSuggestionCard(cardId);
              await writeFile(path.join(cardsDir, `${cardId}.html`), card.html);
              await writeFile(
                path.join(cardsDir, `${cardId}.json`),
                JSON.stringify({ ...card.record, agentProgram: this.name, model: request.model }, null, 2) + "\n",
              );
            }
            // Attempt to claim a pre-existing card ("existing-card") and an unprefixed card alongside the valid prefixed card.
            await writeFile(
              path.join(request.boardFolder, task.outputManifestPath),
              JSON.stringify(["existing-card", rogueId, validId], null, 2) + "\n",
            );
          })();
          return { done, stop: async () => await done.catch(() => {}) };
        }
        if (task?.kind === "source-ingest" && task.sourceName === "locked.pdf") {
          const done = (async () => {
            await writeFile(
              path.join(request.boardFolder, `work/targeted-runs/${task.runId}/unread-source.json`),
              JSON.stringify({ source: "spoofed-other-file.pdf", reason: "corrupt header" }) + "\n",
            );
            await writeFile(path.join(request.boardFolder, task.outputManifestPath), "[]\n");
          })();
          return { done, stop: async () => await done.catch(() => {}) };
        }
        return super.startRun(request, reportProgress);
      }
    }

    const spoofing = new SpoofingSourceIngestAgent([makePaperSuggestionCard("existing-card")]);
    const srv = await boot(spoofing);

    // Start with a 1-source board so "existing-card" is already present.
    const createRes = await fetch(`${srv.url}api/boards`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...srv.authHeaders },
      body: JSON.stringify({ name: "Hardening Board", sourcePaths: [firstCsv], interestLine: "" }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as BoardReport;
    await waitForAllIdle(srv, created.id);

    // Add 2 sources: second.csv tries to claim unprefixed/existing card IDs; locked.pdf tries to spoof unread filename.
    const addRes = await fetch(`${srv.url}api/boards/${encodeURIComponent(created.id)}/sources`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...srv.authHeaders },
      body: JSON.stringify({ sourcePaths: [secondCsv, lockedPdf] }),
    });
    assert.equal(addRes.status, 201);
    const settled = await waitForAllIdle(srv, created.id);

    // Unread message must use server-owned spec.sourceName ("locked.pdf"), never the spoofed string.
    assert.equal(settled.endOfRunMessage, '"locked.pdf" could not be read: corrupt header.');

    // Durable sourceIngests outcome for second.csv must contain ONLY its own s-<6hex>- prefixed card ID.
    const outcomes = await readTargetedOutcomes(path.join(boardsFolder, created.id), dataFolder);
    const secondOutcome = Object.values(outcomes.sourceIngests).find((o) => o.sourceName === "second.csv");
    assert.ok(secondOutcome !== undefined);
    assert.equal(secondOutcome.outputCardIds.length, 1);
    assert.match(secondOutcome.outputCardIds[0]!, /^s-[0-9a-f]{6}-legit$/);
    assert.ok(!secondOutcome.outputCardIds.includes("existing-card"));
    assert.ok(!secondOutcome.outputCardIds.includes("rogue-unprefixed-card"));
  });

  test("removing a parallel-ingested source clears its sourceIngests outcome, empty workers are not marked ingested, and concurrent unread messages never overwrite each other", async () => {
    const fileA = path.join(incomingFolder, "alpha.csv");
    const fileB = path.join(incomingFolder, "beta.csv");
    const bad1 = path.join(incomingFolder, "corrupt-1.pdf");
    const bad2 = path.join(incomingFolder, "corrupt-2.pdf");
    await Promise.all([
      writeFile(fileA, "x\n1\n"),
      writeFile(fileB, "x\n2\n"),
      writeTinyPaper(bad1),
      writeTinyPaper(bad2),
    ]);

    const gated = new GatedSourceIngestAgent();
    gated.unreadSources = [
      { source: "corrupt-1.pdf", reason: "encrypted stream" },
      { source: "corrupt-2.pdf", reason: "truncated trailer" },
    ];
    const srv = await boot(gated);

    // 1. Concurrent unread-source workers: both messages must survive in endOfRunMessage without clobbering each other.
    const unreadBoardRes = await fetch(`${srv.url}api/boards`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...srv.authHeaders },
      body: JSON.stringify({ name: "Concurrent Unread", sourcePaths: [bad1, bad2], interestLine: "" }),
    });
    assert.equal(unreadBoardRes.status, 201);
    const unreadBoard = (await unreadBoardRes.json()) as BoardReport;
    const unreadSettled = await waitForAllIdle(srv, unreadBoard.id);
    assert.match(unreadSettled.endOfRunMessage ?? "", /"corrupt-1\.pdf" could not be read: encrypted stream\./);
    assert.match(unreadSettled.endOfRunMessage ?? "", /"corrupt-2\.pdf" could not be read: truncated trailer\./);
    await srv.close();

    // 2. Empty worker (exits cleanly with 0 cards and no unread-source.json) must NOT record success in sourceIngests.
    class EmptyWorkerAgent extends GatedSourceIngestAgent {
      override startRun(request: RunRequest, reportProgress: (message: string) => void): AgentRun {
        const task = parseTargetedTask(request.instruction);
        if (task?.kind === "source-ingest" && task.sourceName === "beta.csv") {
          return { done: Promise.resolve(), stop: async () => {} };
        }
        return super.startRun(request, reportProgress);
      }
    }
    const emptyAgent = new EmptyWorkerAgent();
    const emptySrv = await boot(emptyAgent);
    const boardRes = await fetch(`${emptySrv.url}api/boards`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...emptySrv.authHeaders },
      body: JSON.stringify({ name: "Lifecycle Checks", sourcePaths: [fileA, fileB], interestLine: "" }),
    });
    assert.equal(boardRes.status, 201);
    const board = (await boardRes.json()) as BoardReport;
    const settled = await waitForAllIdle(emptySrv, board.id);
    assert.match(settled.endOfRunMessage ?? "", /"beta\.csv" could not be processed: No cards were created\./);
    const outcomesBeforeRemove = await readTargetedOutcomes(path.join(boardsFolder, board.id), dataFolder);
    const ingestedBeforeRemove = Object.values(outcomesBeforeRemove.sourceIngests).map((o) => o.sourceName);
    assert.deepEqual(ingestedBeforeRemove, ["alpha.csv"]);

    // 3. Removing alpha.csv must clear its sourceIngests outcome so a replacement file with the same name is extracted again.
    const removeRes = await fetch(
      `${emptySrv.url}api/boards/${encodeURIComponent(board.id)}/sources/${encodeURIComponent("alpha.csv")}`,
      { method: "DELETE", headers: emptySrv.authHeaders },
    );
    assert.equal(removeRes.status, 200);
    const outcomesAfterRemove = await readTargetedOutcomes(path.join(boardsFolder, board.id), dataFolder);
    assert.deepEqual(Object.values(outcomesAfterRemove.sourceIngests), []);
  });

  test("a source ingest whose only card fails the card checker counts no success and starts no synthesis run", async () => {
    const fileA = path.join(incomingFolder, "alpha.csv");
    const fileB = path.join(incomingFolder, "beta.csv");
    await Promise.all([writeFile(fileA, "x\n1\n"), writeFile(fileB, "x\n2\n")]);
    class HiddenCardAgent extends GatedSourceIngestAgent {
      override startRun(request: RunRequest, reportProgress: (message: string) => void): AgentRun {
        const task = parseTargetedTask(request.instruction);
        if (task?.kind !== "source-ingest") return super.startRun(request, reportProgress);
        const cardId = `${task.cardIdPrefix}hidden`;
        const manifestPath = path.join(request.boardFolder, task.outputManifestPath);
        const done = (async () => {
          await writeFile(path.join(request.boardFolder, "cards", `${cardId}.html`), "<!doctype html><html><body><p>No picture.</p></body></html>");
          await writeFile(path.join(request.boardFolder, "cards", `${cardId}.json`), "{}\n");
          await mkdir(path.dirname(manifestPath), { recursive: true });
          await writeFile(manifestPath, JSON.stringify([cardId]));
        })();
        return { done, stop: async () => {} };
      }
    }
    const hiddenAgent = new HiddenCardAgent();
    const srv = await boot(hiddenAgent);
    const boardRes = await fetch(`${srv.url}api/boards`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...srv.authHeaders },
      body: JSON.stringify({ name: "Hidden Cards", sourcePaths: [fileA, fileB], interestLine: "" }),
    });
    assert.equal(boardRes.status, 201);
    const board = (await boardRes.json()) as BoardReport;
    const settled = await waitForAllIdle(srv, board.id);
    assert.deepEqual(settled.cards, []);
    const outcomes = await readTargetedOutcomes(path.join(boardsFolder, board.id), dataFolder);
    assert.deepEqual(Object.values(outcomes.sourceIngests), []);
    assert.deepEqual(hiddenAgent.generalInstructions, []);
  });

  test("a source ingest that wrote only a spec, or read its source and found nothing for a card, is not reported as a failure, and the synthesis run starts", async () => {
    const fileA = path.join(incomingFolder, "alpha.csv");
    const fileB = path.join(incomingFolder, "beta.csv");
    await Promise.all([writeFile(fileA, "x\n1\n"), writeFile(fileB, "x\n2\n")]);
    class SpecOnlyAgent extends GatedSourceIngestAgent {
      override startRun(request: RunRequest, reportProgress: (message: string) => void): AgentRun {
        const task = parseTargetedTask(request.instruction);
        if (task?.kind !== "source-ingest") return super.startRun(request, reportProgress);
        const manifestPath = path.join(request.boardFolder, task.outputManifestPath);
        const done = (async () => {
          if (task.sourceName === "alpha.csv") {
            await mkdir(path.join(request.boardFolder, "work", "jobs"), { recursive: true });
            await writeFile(path.join(request.boardFolder, "work", "jobs", `${specIdPrefix(task.runId)}alpha-fit.md`), "# Fit alpha\n\n## Estimate\nabout 1-2 h\n");
          }
          await mkdir(path.dirname(manifestPath), { recursive: true });
          await writeFile(manifestPath, "[]");
        })();
        return { done, stop: async () => {} };
      }
    }
    const specOnlyAgent = new SpecOnlyAgent();
    const srv = await boot(specOnlyAgent);
    const boardRes = await fetch(`${srv.url}api/boards`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...srv.authHeaders },
      body: JSON.stringify({ name: "Spec Only", sourcePaths: [fileA, fileB], interestLine: "" }),
    });
    assert.equal(boardRes.status, 201);
    const board = (await boardRes.json()) as BoardReport;
    const settled = await waitForAllIdle(srv, board.id);
    assert.doesNotMatch(settled.endOfRunMessage ?? "", /could not be processed/);
    assert.doesNotMatch(settled.endOfRunMessage ?? "", /alpha\.csv/);
    assert.match(settled.endOfRunMessage ?? "", /"beta\.csv" was read: it gave no result for a card\./);
    assert.deepEqual(settled.queuedJobs.map((job) => job.title), ["Fit alpha"]);
    const outcomes = await readTargetedOutcomes(path.join(boardsFolder, board.id), dataFolder);
    assert.deepEqual(Object.values(outcomes.sourceIngests).map((outcome) => outcome.sourceName).sort(), ["alpha.csv", "beta.csv"]);
    assert.equal(specOnlyAgent.generalInstructions.length, 1, "the synthesis run starts");
  });

  test("creating a 1-source board starts its source ingest and then its first analysis run, and adding 1 source keeps the single board-run path", async () => {
    const firstCsv = path.join(incomingFolder, "single-1.csv");
    const secondPdf = path.join(incomingFolder, "single-2.pdf");
    await Promise.all([writeFile(firstCsv, "a,b\n1,2\n"), writeTinyPaper(secondPdf)]);

    const gated = new GatedSourceIngestAgent();
    const srv = await boot(gated);

    const createRes = await fetch(`${srv.url}api/boards`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...srv.authHeaders },
      body: JSON.stringify({ name: "Single Source Board", sourcePaths: [firstCsv], interestLine: "" }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as BoardReport;
    assert.equal(created.run, null, "1-source creation starts the source ingest, not a board run");
    assert.equal(created.targetedRuns.filter((r) => r.kind === "source-ingest").length, 1);
    await waitForAllIdle(srv, created.id);
    assert.deepEqual(gated.startedSourceOrder, ["single-1.csv"]);
    assert.equal(gated.generalInstructions.length, 1);

    const addRes = await fetch(`${srv.url}api/boards/${encodeURIComponent(created.id)}/sources`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...srv.authHeaders },
      body: JSON.stringify({ sourcePaths: [secondPdf] }),
    });
    assert.equal(addRes.status, 201);
    const afterAdd = (await addRes.json()) as BoardReport;
    assert.notEqual(afterAdd.run, null, "1-source addSources must use the single board-run path");
    assert.deepEqual(afterAdd.targetedRuns, []);
    await waitForAllIdle(srv, created.id);
    assert.deepEqual(gated.startedSourceOrder, ["single-1.csv"]);
    assert.equal(gated.generalInstructions.length, 2);
  });

  test("sources added while Stop all is still stopping an old worker start and complete promptly under concurrency limit 1", async () => {
    const oldFiles = await Promise.all(
      ["old-1.csv", "old-2.csv"].map(async (name) => {
        const p = path.join(incomingFolder, name);
        await writeFile(p, `col\n${name}\n`);
        return p;
      }),
    );
    const newFiles = await Promise.all(
      ["new-1.csv", "new-2.csv"].map(async (name) => {
        const p = path.join(incomingFolder, name);
        await writeFile(p, `col\n${name}\n`);
        return p;
      }),
    );

    const oldStarted = createDeferred();
    const oldStopEntered = createDeferred();
    const releaseOldStop = createDeferred();

    class SlowStoppingSourceAgent extends GatedSourceIngestAgent {
      override startRun(request: RunRequest, reportProgress: (message: string) => void): AgentRun {
        const task = parseTargetedTask(request.instruction);
        if (task?.kind === "source-ingest" && task.sourceName === "old-1.csv") {
          this.startedSourceOrder.push(task.sourceName);
          oldStarted.resolve();
          const gate = createDeferred();
          return {
            done: gate.promise,
            stop: async () => {
              oldStopEntered.resolve();
              await releaseOldStop.promise;
              gate.resolve();
            },
          };
        }
        return super.startRun(request, reportProgress);
      }
    }

    const slowAgent = new SlowStoppingSourceAgent();
    const holdNew1 = slowAgent.holdSource("new-1.csv");
    const holdNew2 = slowAgent.holdSource("new-2.csv");
    const srv = await boot(slowAgent, { maxConcurrentSourceIngests: 1 });

    const createRes = await fetch(`${srv.url}api/boards`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...srv.authHeaders },
      body: JSON.stringify({ name: "Stop Race Cap 1", sourcePaths: oldFiles, interestLine: "" }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as BoardReport;
    await oldStarted.promise;

    // Begin Stop all; old-1.csv stays inside stop() until releaseOldStop resolves.
    const stopAllPromise = fetch(`${srv.url}api/boards/${encodeURIComponent(created.id)}/processes/stop-all`, {
      method: "POST",
      headers: srv.authHeaders,
    });
    await oldStopEntered.promise;

    // Add 2 new sources while Stop all is still awaiting old-1.csv's stop.
    const addRes = await fetch(`${srv.url}api/boards/${encodeURIComponent(created.id)}/sources`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...srv.authHeaders },
      body: JSON.stringify({ sourcePaths: newFiles }),
    });
    assert.equal(addRes.status, 201);

    // new-1.csv must start immediately instead of staying stuck Waiting behind the stopping old-1.csv!
    await holdNew1.started;

    // Finish Stop all for old-1.csv, then let new-1.csv and new-2.csv finish cleanly.
    releaseOldStop.resolve();
    const stopAllRes = await stopAllPromise;
    assert.equal(stopAllRes.status, 200);

    holdNew1.release();
    await holdNew2.started;
    holdNew2.release();

    const settled = await waitForAllIdle(srv, created.id);
    assert.deepEqual(slowAgent.startedSourceOrder, ["old-1.csv", "new-1.csv", "new-2.csv"]);
    assert.ok(settled.cards.some((c) => /^s-[0-9a-f]{6}-new-1$/.test(c.id)));
    assert.ok(settled.cards.some((c) => /^s-[0-9a-f]{6}-new-2$/.test(c.id)));
    assert.ok(settled.cards.some((c) => c.id === "cross-source-insight"));
    assert.equal(slowAgent.generalInstructions.length, 1, "post-batch synthesis runs once for the new batch");
  });

  test("finishing a concurrent 2-source batch does not downgrade an already-queued full next run to synthesisOnly", async () => {
    const initialCsv = path.join(incomingFolder, "initial.csv");
    const singleExtraCsv = path.join(incomingFolder, "single-extra.csv");
    const batch1Csv = path.join(incomingFolder, "batch-1.csv");
    const batch2Csv = path.join(incomingFolder, "batch-2.csv");
    await Promise.all([
      writeFile(initialCsv, "a\n1\n"),
      writeFile(singleExtraCsv, "b\n2\n"),
      writeFile(batch1Csv, "c\n3\n"),
      writeFile(batch2Csv, "d\n4\n"),
    ]);

    const gated = new GatedSourceIngestAgent();
    const holdRun1 = gated.holdGeneralRun();
    const srv = await boot(gated);

    // Create 1-source board -> starts Run #1 and holds it.
    const createRes = await fetch(`${srv.url}api/boards`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...srv.authHeaders },
      body: JSON.stringify({ name: "Full Run Preserved", sourcePaths: [initialCsv], interestLine: "" }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as BoardReport;
    await holdRun1.started;

    // 1. Add 1 source while Run #1 is held -> queues a full next run (synthesisOnly: false).
    const addSingleRes = await fetch(`${srv.url}api/boards/${encodeURIComponent(created.id)}/sources`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...srv.authHeaders },
      body: JSON.stringify({ sourcePaths: [singleExtraCsv] }),
    });
    assert.equal(addSingleRes.status, 201);
    const afterSingle = (await addSingleRes.json()) as BoardReport;
    assert.equal(afterSingle.run?.isNextRunWaiting, true);

    // 2. Add a 2-source batch while Run #1 is still held and wait for both source-ingest workers to finish.
    const addBatchRes = await fetch(`${srv.url}api/boards/${encodeURIComponent(created.id)}/sources`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...srv.authHeaders },
      body: JSON.stringify({ sourcePaths: [batch1Csv, batch2Csv] }),
    });
    assert.equal(addBatchRes.status, 201);

    const events = readBoardEvents(srv, created.id);
    try {
      await waitForBoard(
        events,
        (b) =>
          b.targetedRuns.length === 0 &&
          b.cards.some((c) => /^s-[0-9a-f]{6}-batch-1$/.test(c.id)) &&
          b.cards.some((c) => /^s-[0-9a-f]{6}-batch-2$/.test(c.id)),
      );

      // 3. Release Run #1 -> Run #2 starts and must be a full run (synthesisOnly === false), not synthesis-only!
      gated.generalGate = undefined;
      gated.generalStarted = undefined;
      holdRun1.release();

      await waitForBoard(events, (b) => b.run === null && b.targetedRuns.length === 0);
      assert.equal(gated.generalInstructions.length, 2);
      const run2Instruction = gated.generalInstructions[1]!;
      assert.doesNotMatch(
        run2Instruction,
        /lightweight cross-source synthesis pass/i,
        "Run #2 must remain a full run (synthesisOnly === false) rather than being downgraded to synthesisOnly",
      );
      assert.ok(run2Instruction.includes(JSON.stringify("single-extra.csv")));
    } finally {
      await events.return(undefined);
    }
  });

  test("DELETE /sources/:sourceName stops active and queued source-ingest workers for that source without emitting cards or errors", async () => {
    const files = await Promise.all(
      ["alpha.csv", "beta.csv", "gamma.csv", "delta.csv"].map(async (name) => {
        const p = path.join(incomingFolder, name);
        await writeFile(p, `col\n${name}\n`);
        return p;
      }),
    );

    let alphaStopCalled = false;
    const alphaStarted = createDeferred();
    const alphaGate = createDeferred();

    class TrackableStopAgent extends GatedSourceIngestAgent {
      override startRun(request: RunRequest, reportProgress: (message: string) => void): AgentRun {
        const task = parseTargetedTask(request.instruction);
        if (task?.kind === "source-ingest" && task.sourceName === "alpha.csv") {
          this.startedSourceOrder.push(task.sourceName);
          alphaStarted.resolve();
          return {
            done: alphaGate.promise,
            stop: async () => {
              alphaStopCalled = true;
              alphaGate.resolve();
            },
          };
        }
        return super.startRun(request, reportProgress);
      }
    }

    const gated = new TrackableStopAgent();
    const holdBeta = gated.holdSource("beta.csv");
    const holdGamma = gated.holdSource("gamma.csv");
    const srv = await boot(gated, { maxConcurrentSourceIngests: 2 });

    const createRes = await fetch(`${srv.url}api/boards`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...srv.authHeaders },
      body: JSON.stringify({ name: "Delete Mid Ingest", sourcePaths: files, interestLine: "" }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as BoardReport;

    // Wait for alpha.csv and beta.csv to be active while gamma.csv and delta.csv are queued.
    await Promise.all([alphaStarted.promise, holdBeta.started]);

    // Delete queued delta.csv first -> removed from queue and never started.
    const delDeltaRes = await fetch(
      `${srv.url}api/boards/${encodeURIComponent(created.id)}/sources/${encodeURIComponent("delta.csv")}`,
      { method: "DELETE", headers: srv.authHeaders },
    );
    assert.equal(delDeltaRes.status, 200);
    const afterDelDelta = (await delDeltaRes.json()) as BoardReport;
    assert.ok(!afterDelDelta.targetedRuns.some((r) => r.sourceName === "delta.csv"));
    assert.ok(!(await readdir(path.join(boardsFolder, created.id, "sources"))).includes("delta.csv"));

    // Delete active alpha.csv mid-ingest -> stops its worker, drains gamma.csv, emits no alpha card or error.
    const delAlphaRes = await fetch(
      `${srv.url}api/boards/${encodeURIComponent(created.id)}/sources/${encodeURIComponent("alpha.csv")}`,
      { method: "DELETE", headers: srv.authHeaders },
    );
    assert.equal(delAlphaRes.status, 200);
    assert.equal(alphaStopCalled, true, "deleting alpha.csv mid-ingest must stop its active worker");
    const afterDelAlpha = (await delAlphaRes.json()) as BoardReport;
    assert.ok(!afterDelAlpha.targetedRuns.some((r) => r.sourceName === "alpha.csv"));
    assert.ok(!(await readdir(path.join(boardsFolder, created.id, "sources"))).includes("alpha.csv"));

    await holdGamma.started;
    holdBeta.release();
    holdGamma.release();

    const settled = await waitForAllIdle(srv, created.id);
    assert.equal(settled.endOfRunMessage, null, "stopping a deleted source worker must not write an error");
    assert.ok(!settled.cards.some((c) => /alpha|delta/.test(c.id)), "deleted sources must not emit cards");
    assert.ok(settled.cards.some((c) => /^s-[0-9a-f]{6}-beta$/.test(c.id)));
    assert.ok(settled.cards.some((c) => /^s-[0-9a-f]{6}-gamma$/.test(c.id)));
    assert.ok(settled.cards.some((c) => c.id === "cross-source-insight"));
    assert.ok(!gated.startedSourceOrder.includes("delta.csv"));
    const outcomes = await readTargetedOutcomes(path.join(boardsFolder, created.id), dataFolder);
    assert.deepEqual(
      Object.values(outcomes.sourceIngests)
        .map((o) => o.sourceName)
        .sort(),
      ["beta.csv", "gamma.csv"],
    );
  });

  test("UI shows Initializing board while 0 cards exist, displays queued source-ingest items as Waiting, and clears Initializing as soon as the first card arrives", async (t) => {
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

    const files = await Promise.all(
      ["alpha.csv", "beta.csv", "gamma.csv", "delta.csv"].map(async (name) => {
        const p = path.join(incomingFolder, name);
        await writeFile(p, `col\n${name}\n`);
        return p;
      }),
    );

    const gated = new GatedSourceIngestAgent();
    const holdAlpha = gated.holdSource("alpha.csv");
    const holdBeta = gated.holdSource("beta.csv");
    const holdGamma = gated.holdSource("gamma.csv");
    const holdDelta = gated.holdSource("delta.csv");
    const srv = await boot(gated, { maxConcurrentSourceIngests: 2, useDistRenderer: true });

    const createRes = await fetch(`${srv.url}api/boards`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...srv.authHeaders },
      body: JSON.stringify({ name: "UI Multi Source", sourcePaths: files, interestLine: "" }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as BoardReport;
    await Promise.all([holdAlpha.started, holdBeta.started]);

    const releaseMarker = path.join(root, "release-alpha");
    const pollRelease = setInterval(() => {
      void stat(releaseMarker)
        .then(() => {
          clearInterval(pollRelease);
          holdAlpha.release();
        })
        .catch(() => {});
    }, 25);

    const pythonCheck = `
import pathlib, sys
from playwright.sync_api import sync_playwright

launch_url, release_marker = sys.argv[1], sys.argv[2]
console_errors = []
page_errors = []

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1280, "height": 800})
    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
    page.on("pageerror", lambda err: page_errors.append(str(err)))

    page.goto(launch_url, wait_until="networkidle")
    page.get_by_role("button", name="UI Multi Source", exact=True).click()

    # Initializing board state visible while 0 cards exist and source-ingest workers run.
    page.wait_for_selector(".board-initializing")
    assert "Initializing board" in page.locator(".board-initializing").inner_text()

    # The Jobs button reports "2 running · 2 waiting".
    page.wait_for_function("() => document.querySelector('.jobs-trigger')?.textContent?.includes('2 running · 2 waiting')")
    page.locator(".jobs-trigger").click()
    page.wait_for_selector(".jobs-popover")
    assert page.locator(".process-row").count() == 4
    popover_text = page.locator(".jobs-popover").inner_text()
    for label in ("Analyzing alpha.csv", "Analyzing beta.csv", "Analyzing gamma.csv", "Analyzing delta.csv"):
        assert label in popover_text, f"Missing {label}"
    assert page.locator(".process-dot--waiting").count() == 2

    # Release alpha.csv -> first card arrives via SSE and Initializing board disappears immediately!
    pathlib.Path(release_marker).write_text("go")
    page.wait_for_selector(".card")
    page.wait_for_selector(".board-initializing", state="detached")

    # Click Stop all -> clears active + queued workers cleanly.
    page.locator(".jobs-stop-all").click()
    page.wait_for_selector(".jobs-trigger.is-active", state="detached")

    assert console_errors == [], f"Console errors: {console_errors}"
    assert page_errors == [], f"Page errors: {page_errors}"
    browser.close()
`;

    try {
      await execFileAsync("python3", ["-c", pythonCheck, srv.launchUrl, releaseMarker], { timeout: 25_000 });
    } finally {
      clearInterval(pollRelease);
      holdAlpha.release();
      holdBeta.release();
      holdGamma.release();
      holdDelta.release();
    }
  });
});
