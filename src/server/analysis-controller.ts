// Starts, queues and stops background Python analyses started from analysis suggestion cards.
// Up to MAX_CONCURRENT_ANALYSES run concurrently per board; further analyses wait in FIFO order.
// Each analysis runs in the board's Python environment inside an OS-backed write + process-lifetime sandbox,
// outside any board run.

import path from "node:path";
import {
  ANALYSES_WORK_FOLDER,
  clearConfinedFolder,
  listConfinedFiles,
  WORK_FOLDER,
  writeConfinedFile,
  writeFailedAnalysisLog,
  type BoardStore,
  type DurableAnalysisState,
  type LiveAnalysisState,
} from "./board-store.ts";
import { extractOneLineError, type BoardPythonManager } from "./python-environment.ts";
import { BOARD_CHANGED, BoardBeingDeleted, TargetedRunAlreadyGoing, type RunController } from "./run-controller.ts";

/** Safety ceiling for background analyses running concurrently on one board. */
export const MAX_CONCURRENT_ANALYSES = 16;

const ANALYSIS_SCRIPT_NAME = "analysis.py";
const ANALYSIS_RESULT_NAME = "result.json";

export class AnalysisAlreadyRunning extends Error {}

interface AnalysisJob {
  boardFolder: string;
  cardId: string;
  title?: string;
  code: string;
  packages: string[];
  /** If retrying after a previous conversion failure at this 1-based log line, stopping clears that failure cleanly. */
  retryAfterLogLine?: number;
}

interface RunningAnalysis extends AnalysisJob {
  startedAt: string;
  stopping: AbortController;
  isStopRequested: boolean;
  ended: Promise<void>;
}

interface PendingAnalysisHandoff {
  cardId: string;
  entry: RunningAnalysis;
  done: Promise<void>;
}

interface BoardAnalyses {
  running: Map<string, RunningAnalysis>;
  waiting: AnalysisJob[];
  failed: Map<string, string>;
  /** Cards whose previous conversion failure at `afterLogLine` was dismissed by a subsequent stopped retry. */
  dismissed: Map<string, number>;
  /** In-flight analysis-result handoffs between `running.delete` and `startTargetedRun` settling. */
  pendingHandoffs: Set<PendingAnalysisHandoff>;
}

export class AnalysisController {
  private readonly store: BoardStore;
  private readonly runs: RunController;
  private readonly python: BoardPythonManager;
  private readonly maxConcurrentAnalyses: number;
  private readonly boards = new Map<string, BoardAnalyses>();
  private readonly reconciling = new Set<string>();
  private readonly deletingBoards = new Set<string>();
  private readonly onBoardChanged: (boardId: string) => void;
  private isClosing = false;

  constructor(
    store: BoardStore,
    runs: RunController,
    python: BoardPythonManager,
    maxConcurrentAnalyses = MAX_CONCURRENT_ANALYSES,
  ) {
    this.store = store;
    this.runs = runs;
    this.python = python;
    this.maxConcurrentAnalyses = Math.max(1, Math.floor(maxConcurrentAnalyses));
    this.onBoardChanged = (boardId: string) => {
      if (!this.isClosing) void this.reconcileWithBoard(boardId);
    };
    this.runs.events.on(BOARD_CHANGED, this.onBoardChanged);
  }

  /** Marks `boardId` as being deleted so no background analysis can start or advance on it. */
  markBoardDeleting(boardId: string): void {
    this.deletingBoards.add(boardId);
  }

  /** Clears the deleting guard for `boardId` once deletion has finished. */
  clearBoardDeleting(boardId: string): void {
    this.deletingBoards.delete(boardId);
  }

  /** Clears per-board cached failure and dismissal state after a board is permanently deleted. */
  clearDeletedBoardState(boardId: string): void {
    const board = this.boards.get(boardId);
    if (board === undefined) return;
    board.waiting.length = 0;
    board.failed.clear();
    board.dismissed.clear();
    this.pruneBoard(boardId, board);
  }

  /** Reports whether at least one background analysis is currently working on the board. */
  hasActiveAnalysis(boardId: string): boolean {
    return (this.boards.get(boardId)?.running.size ?? 0) > 0;
  }

  /** Returns the current in-memory states of analysis suggestion cards on the board. */
  readBoardStates(boardId: string): ReadonlyMap<string, LiveAnalysisState> {
    const states = new Map<string, LiveAnalysisState>();
    const board = this.boards.get(boardId);
    if (board === undefined) return states;
    for (const [cardId, afterLogLine] of board.dismissed) states.set(cardId, { status: "dismissed", afterLogLine });
    for (const [cardId, reason] of board.failed) states.set(cardId, { status: "failed", reason });
    for (const waiting of board.waiting) states.set(waiting.cardId, { status: "waiting" });
    for (const [cardId, running] of board.running) states.set(cardId, { status: "running", startedAt: running.startedAt });
    return states;
  }

  /**
   * Starts a background analysis for `cardId`, or places it at the back of the board's FIFO waiting queue
   * when MAX_CONCURRENT_ANALYSES are already working on that board. Refuses with AnalysisAlreadyRunning (409)
   * when the card is already running, waiting, or waiting for its result card from an earlier completion.
   */
  startAnalysis(
    boardId: string,
    boardFolder: string,
    cardId: string,
    code: string,
    packages: string[],
    durableState?: DurableAnalysisState,
    title?: string,
  ): void {
    if (this.isClosing) throw new Error(`No analysis starts on board "${boardId}": the app is closing.`);
    if (this.deletingBoards.has(boardId)) throw new BoardBeingDeleted(`Board "${boardId}" is being deleted.`);
    if (durableState?.status === "waiting-for-result-card" || this.runs.hasActiveTargetedRunForCard(boardId, cardId)) {
      throw new AnalysisAlreadyRunning(`The analysis "${cardId}" already finished and is waiting for its result card.`);
    }
    const board = this.getOrCreateBoard(boardId);
    if (
      board.running.has(cardId) ||
      board.waiting.some((waiting) => waiting.cardId === cardId) ||
      [...board.pendingHandoffs].some((handoff) => handoff.cardId === cardId)
    ) {
      throw new AnalysisAlreadyRunning(`The analysis "${cardId}" is already running or waiting on board "${boardId}".`);
    }
    board.failed.delete(cardId);
    board.dismissed.delete(cardId);
    const job: AnalysisJob = {
      boardFolder,
      cardId,
      ...(title === undefined ? {} : { title }),
      code,
      packages,
      retryAfterLogLine: durableState?.status === "conversion-failed" ? durableState.lineNumber : undefined,
    };
    if (board.running.size < this.maxConcurrentAnalyses) {
      this.launchAnalysis(boardId, board, job);
    } else {
      board.waiting.push(job);
    }
    this.runs.events.emit(BOARD_CHANGED, boardId);
  }

  /**
   * Stops a working or waiting analysis for `cardId` (cancelling a waiting one immediately, or killing the
   * process group of a working one and awaiting its exit) and clears any in-memory failed state for it.
   */
  async stopAnalysis(boardId: string, cardId: string): Promise<void> {
    const board = this.boards.get(boardId);
    if (board === undefined) return;
    let changed = board.failed.delete(cardId);
    const waitingIndex = board.waiting.findIndex((waiting) => waiting.cardId === cardId);
    if (waitingIndex !== -1) {
      const [removed] = board.waiting.splice(waitingIndex, 1);
      if (removed?.retryAfterLogLine !== undefined) board.dismissed.set(cardId, removed.retryAfterLogLine);
      changed = true;
    }
    const running = board.running.get(cardId);
    const matchingHandoffs = [...board.pendingHandoffs].filter((handoff) => handoff.cardId === cardId);
    for (const handoff of matchingHandoffs) {
      handoff.entry.isStopRequested = true;
    }
    if (running !== undefined) {
      if (running.retryAfterLogLine !== undefined) board.dismissed.set(cardId, running.retryAfterLogLine);
      running.isStopRequested = true;
      running.stopping.abort();
      await Promise.all([running.ended, ...matchingHandoffs.map((handoff) => handoff.done)]);
      return;
    }
    if (matchingHandoffs.length > 0) {
      await Promise.all(matchingHandoffs.map((handoff) => handoff.done));
      this.pruneBoard(boardId, board);
      if (changed) this.runs.events.emit(BOARD_CHANGED, boardId);
      return;
    }
    this.pruneBoard(boardId, board);
    if (changed) this.runs.events.emit(BOARD_CHANGED, boardId);
  }

  /**
   * Stops any running or waiting analysis whose suggestion card is no longer shown on the board or whose
   * code changed (for example, when a board run removes or replaces the suggestion card).
   */
  async reconcileWithBoard(boardId: string): Promise<void> {
    if (this.deletingBoards.has(boardId)) return;
    const board = this.boards.get(boardId);
    if (board === undefined || (board.running.size === 0 && board.waiting.length === 0)) return;
    if (this.reconciling.has(boardId)) return;
    this.reconciling.add(boardId);
    try {
      const shownCodes = await this.store.readShownAnalysisCodes(boardId).catch(() => undefined);
      if (shownCodes === undefined || this.isClosing) return;

      let changed = false;
      for (let index = board.waiting.length - 1; index >= 0; index--) {
        const job = board.waiting[index]!;
        if (shownCodes.get(job.cardId) !== job.code) {
          board.waiting.splice(index, 1);
          changed = true;
        }
      }

      const staleRunning: RunningAnalysis[] = [];
      for (const running of board.running.values()) {
        if (shownCodes.get(running.cardId) !== running.code) {
          running.isStopRequested = true;
          running.stopping.abort();
          staleRunning.push(running);
        }
      }
      if (staleRunning.length > 0) {
        await Promise.all(staleRunning.map((running) => running.ended));
      } else if (changed) {
        this.pruneBoard(boardId, board);
        this.runs.events.emit(BOARD_CHANGED, boardId);
      }
    } finally {
      this.reconciling.delete(boardId);
    }
  }

  /** Stops every running and waiting background analysis on one board without preventing future analyses. */
  async stopBoardAnalyses(boardId: string): Promise<void> {
    const board = this.boards.get(boardId);
    if (board === undefined) return;
    let changed = false;
    while (board.waiting.length > 0) {
      const removed = board.waiting.shift()!;
      if (removed.retryAfterLogLine !== undefined) board.dismissed.set(removed.cardId, removed.retryAfterLogLine);
      changed = true;
    }
    const active: RunningAnalysis[] = [];
    for (const running of board.running.values()) {
      if (running.retryAfterLogLine !== undefined) board.dismissed.set(running.cardId, running.retryAfterLogLine);
      running.isStopRequested = true;
      running.stopping.abort();
      active.push(running);
    }
    const handoffs = [...board.pendingHandoffs];
    for (const handoff of handoffs) {
      handoff.entry.isStopRequested = true;
    }
    if (active.length > 0 || handoffs.length > 0) {
      await Promise.all([...active.map((running) => running.ended), ...handoffs.map((handoff) => handoff.done)]);
      this.pruneBoard(boardId, board);
      if (changed && active.length === 0) this.runs.events.emit(BOARD_CHANGED, boardId);
      return;
    }
    this.pruneBoard(boardId, board);
    if (changed) this.runs.events.emit(BOARD_CHANGED, boardId);
  }

  /** Stops every working and waiting analysis across all boards; no analysis starts after this. */
  async stopAll(): Promise<void> {
    this.isClosing = true;
    this.runs.events.off(BOARD_CHANGED, this.onBoardChanged);
    const active: RunningAnalysis[] = [];
    const handoffs: Promise<void>[] = [];
    for (const board of this.boards.values()) {
      board.waiting.length = 0;
      board.failed.clear();
      board.dismissed.clear();
      for (const running of board.running.values()) {
        running.isStopRequested = true;
        running.stopping.abort();
        active.push(running);
      }
      for (const handoff of board.pendingHandoffs) {
        handoff.entry.isStopRequested = true;
        handoffs.push(handoff.done);
      }
    }
    await Promise.all([...active.map((running) => running.ended), ...handoffs]);
    this.boards.clear();
  }

  private launchAnalysis(boardId: string, board: BoardAnalyses, job: AnalysisJob, verifyBeforeStart = false): void {
    const stopGen = this.runs.readStopGeneration(boardId);
    const stopping = new AbortController();
    const entry: RunningAnalysis = {
      ...job,
      startedAt: new Date().toISOString(),
      stopping,
      isStopRequested: false,
      ended: Promise.resolve(),
    };
    board.running.set(job.cardId, entry);

    entry.ended = (async () => {
      let finishedLogLine: number | undefined;
      let finishedResultFile: string | undefined;
      let releaseEnvLease: (() => Promise<void>) | undefined;
      let handoff: PendingAnalysisHandoff | undefined;
      let resolveHandoff: (() => void) | undefined;
      try {
        if (verifyBeforeStart) {
          const stillValid = await this.isJobStillValid(boardId, job);
          if (!stillValid || entry.isStopRequested || this.isClosing) return;
        }

        const analysisSegments = [WORK_FOLDER, "analyses", job.cardId];
        releaseEnvLease = await this.python.prepareForAnalysis(job.boardFolder, job.packages, stopping.signal);
        if (entry.isStopRequested || this.isClosing) return;

        // Re-check card state before clearing outputs so a stale or newly pending job never wipes files.
        if (!(await this.isJobStillValid(boardId, job)) || entry.isStopRequested || this.isClosing) return;
        await clearConfinedFolder(job.boardFolder, analysisSegments, this.store.appDataFolder);

        const scriptRelativePath = path.join(ANALYSES_WORK_FOLDER, job.cardId, ANALYSIS_SCRIPT_NAME);
        await writeConfinedFile(job.boardFolder, analysisSegments, ANALYSIS_SCRIPT_NAME, job.code);
        if (entry.isStopRequested || this.isClosing) return;

        const output = await this.python.runAnalysisScript(job.boardFolder, scriptRelativePath, stopping.signal);
        if (entry.isStopRequested || this.isClosing) return;

        // Drop completion if the suggestion card was removed, replaced, or its code changed while running.
        if (!(await this.isJobStillValid(boardId, job)) || entry.isStopRequested || this.isClosing) return;

        // Capture package versions while still holding the env lease, before any later run can trim python/env.
        const environmentVersions = await this.python.readEnvironmentManifest(job.boardFolder, stopping.signal);
        if (entry.isStopRequested || this.isClosing) return;

        const outputFiles = await listConfinedFiles(
          job.boardFolder,
          analysisSegments,
          new Set([ANALYSIS_SCRIPT_NAME, ANALYSIS_RESULT_NAME]),
        );
        const resultRelativePath = path.join(ANALYSES_WORK_FOLDER, job.cardId, ANALYSIS_RESULT_NAME);
        const resultPayload = {
          cardId: job.cardId,
          finishedAt: new Date().toISOString(),
          script: scriptRelativePath,
          outputFolder: path.join(ANALYSES_WORK_FOLDER, job.cardId),
          packages: job.packages,
          environmentVersions,
          stdout: output.stdout,
          stderr: output.stderr,
          outputFiles,
        };
        await writeConfinedFile(job.boardFolder, analysisSegments, ANALYSIS_RESULT_NAME, JSON.stringify(resultPayload, null, 2) + "\n");
        if (entry.isStopRequested || this.isClosing) return;

        finishedLogLine = await this.store.recordAnalysisFinishedIfUnchanged(boardId, job.cardId, job.code, resultRelativePath);
        finishedResultFile = resultRelativePath;
      } catch (error) {
        if (entry.isStopRequested || this.isClosing || this.deletingBoards.has(boardId)) return;
        const reason = extractOneLineError(error instanceof Error ? error.message : String(error), "The analysis failed");
        board.failed.set(job.cardId, reason);
        await writeFailedAnalysisLog(job.boardFolder, job.cardId, { failedAnalysis: job.cardId, error: reason }).catch((logError: unknown) =>
          console.error(`Logging failed analysis "${job.cardId}" on board "${boardId}" failed:`, logError),
        );
      } finally {
        if (releaseEnvLease !== undefined) await releaseEnvLease().catch(() => {});
        if (
          finishedLogLine !== undefined &&
          finishedResultFile !== undefined &&
          !this.isClosing &&
          !this.deletingBoards.has(boardId)
        ) {
          const done = new Promise<void>((resolve) => {
            resolveHandoff = resolve;
          });
          handoff = { cardId: job.cardId, entry, done };
          board.pendingHandoffs.add(handoff);
        }
        board.running.delete(job.cardId);
        if (!this.isClosing && !this.deletingBoards.has(boardId)) {
          this.startNextWaiting(boardId, board);
          this.pruneBoard(boardId, board);
          this.runs.events.emit(BOARD_CHANGED, boardId);
        } else {
          this.pruneBoard(boardId, board);
        }
      }

      if (handoff !== undefined) {
        try {
          const recordStoppedConversion = async () => {
            if (this.isClosing || this.deletingBoards.has(boardId)) return;
            await this.store
              .recordTargetedAnalysisOutcome(job.boardFolder, job.cardId, {
                lineNumber: finishedLogLine!,
                succeeded: false,
                reason: "Stopped before creating result card",
              })
              .catch((recordError: unknown) =>
                console.error(`Recording stopped conversion outcome for "${job.cardId}" on board "${boardId}" failed:`, recordError),
              );
            this.runs.events.emit(BOARD_CHANGED, boardId);
          };
          if (
            entry.isStopRequested ||
            this.isClosing ||
            this.deletingBoards.has(boardId) ||
            stopGen !== this.runs.readStopGeneration(boardId)
          ) {
            await recordStoppedConversion();
          } else {
            try {
              await this.runs.startTargetedRun(
                boardId,
                job.boardFolder,
                {
                  kind: "analysis-result",
                  targetCardId: job.cardId,
                  label: job.title ?? job.cardId,
                  resultFile: finishedResultFile!,
                  logLineNumber: finishedLogLine!,
                },
                { expectedStopGeneration: stopGen },
              );
            } catch (error) {
              const stoppedByGeneration =
                error instanceof TargetedRunAlreadyGoing && stopGen !== this.runs.readStopGeneration(boardId);
              if (entry.isStopRequested || stoppedByGeneration) {
                await recordStoppedConversion();
              } else if (!this.isClosing && !this.deletingBoards.has(boardId)) {
                const reason = extractOneLineError(
                  error instanceof Error ? error.message : String(error),
                  "Could not start the run to turn the analysis result into a card",
                );
                const currentBoard = this.getOrCreateBoard(boardId);
                currentBoard.failed.set(job.cardId, reason);
                const isDuplicateAnalysisConversion =
                  error instanceof TargetedRunAlreadyGoing &&
                  this.runs.hasActiveTargetedRunOfKind(boardId, job.cardId, "analysis-result");
                if (!isDuplicateAnalysisConversion) {
                  await this.store
                    .recordTargetedAnalysisOutcome(job.boardFolder, job.cardId, {
                      lineNumber: finishedLogLine!,
                      succeeded: false,
                      reason,
                    })
                    .catch((recordError: unknown) =>
                      console.error(`Recording failed conversion outcome for "${job.cardId}" on board "${boardId}" failed:`, recordError),
                    );
                }
                await writeFailedAnalysisLog(job.boardFolder, job.cardId, { failedAnalysis: job.cardId, error: reason }).catch((logError: unknown) =>
                  console.error(`Logging failed analysis "${job.cardId}" on board "${boardId}" failed:`, logError),
                );
                this.runs.events.emit(BOARD_CHANGED, boardId);
              }
            }
          }
        } finally {
          board.pendingHandoffs.delete(handoff);
          this.pruneBoard(boardId, board);
          resolveHandoff?.();
        }
      }
    })();
  }

  private async isJobStillValid(boardId: string, job: AnalysisJob): Promise<boolean> {
    if (this.runs.hasActiveTargetedRunForCard(boardId, job.cardId)) return false;
    const shownCodes = await this.store.readShownAnalysisCodes(boardId).catch(() => undefined);
    if (shownCodes === undefined || shownCodes.get(job.cardId) !== job.code) return false;
    const durable = await this.store
      .readCardDurableAnalysisState(boardId, job.cardId, this.runs.readActiveAnalysisResultCardIds(boardId))
      .catch(() => undefined);
    return durable?.status !== "waiting-for-result-card";
  }

  private startNextWaiting(boardId: string, board: BoardAnalyses): void {
    while (board.running.size < this.maxConcurrentAnalyses && board.waiting.length > 0) {
      const next = board.waiting.shift()!;
      this.launchAnalysis(boardId, board, next, true);
    }
  }

  private getOrCreateBoard(boardId: string): BoardAnalyses {
    let board = this.boards.get(boardId);
    if (board === undefined) {
      board = { running: new Map(), waiting: [], failed: new Map(), dismissed: new Map(), pendingHandoffs: new Set() };
      this.boards.set(boardId, board);
    }
    return board;
  }

  private pruneBoard(boardId: string, board: BoardAnalyses): void {
    if (
      board.running.size === 0 &&
      board.waiting.length === 0 &&
      board.failed.size === 0 &&
      board.dismissed.size === 0 &&
      board.pendingHandoffs.size === 0
    ) {
      this.boards.delete(boardId);
    }
  }
}
