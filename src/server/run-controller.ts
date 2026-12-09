// Starts and stops runs of the agent program on boards, keeps what each run reports, and tells
// listeners when a board changes.

import { EventEmitter } from "node:events";
import type { AgentProgram, AgentRun } from "../agent-programs/agent-program.ts";
import type { RunReport } from "../shared/api.ts";
import { watchRunFiles, writeCardsBeforeRun } from "./board-store.ts";
import { RUN_INSTRUCTION } from "./run-instruction.ts";

export const BOARD_CHANGED = "board-changed";
const FIRST_PROGRESS = "Starting the agent program";

export class RunAlreadyGoing extends Error {}

interface BoardRun {
  report: RunReport;
  agentRun: Promise<AgentRun>;
  /** Resolves when the run has ended, however it ended. */
  ended: Promise<void>;
}

export class RunController {
  readonly agentProgram: AgentProgram;
  /** How often the cards, card order and interest profile of a board are checked for changes during a run. */
  readonly cardCheckIntervalMs: number;
  /**
   * Emits BOARD_CHANGED with the board id when a run starts, reports progress, changes the cards or the
   * interest profile, gets a run waiting after it, or ends; the server also emits it when the user acts
   * on a card or saves the interest profile.
   */
  readonly events = new EventEmitter();
  private readonly runs = new Map<string, BoardRun>();
  /** Set once the runs are being stopped for good; no run starts after that. */
  private isClosing = false;

  constructor(agentProgram: AgentProgram, cardCheckIntervalMs: number) {
    this.agentProgram = agentProgram;
    this.cardCheckIntervalMs = cardCheckIntervalMs;
  }

  isRunning(boardId: string): boolean {
    return this.runs.has(boardId);
  }

  /** Returns what the run going on the board reports now, or null when no run is going. */
  readRunReport(boardId: string): RunReport | null {
    const report = this.runs.get(boardId)?.report;
    // A copy, so that a board read that takes a while does not report progress from after it started.
    return report === undefined ? null : { ...report };
  }

  /**
   * Starts a run, or, when a run is going on the board, has one more run start when that run ends, also
   * when it was stopped or failed. Every request during one run leads to that one waiting run; what the
   * waiting run is for, such as a prompt, is already in the board folder when it starts.
   */
  async requestRun(boardId: string, boardFolder: string): Promise<void> {
    const run = this.runs.get(boardId);
    if (run === undefined) return this.startRun(boardId, boardFolder);
    run.report.isNextRunWaiting = true;
    this.events.emit(BOARD_CHANGED, boardId);
  }

  /**
   * Starts a run with no time limit. Resolves once the cards made before the run are recorded, so that
   * the board read afterwards shows them as no longer New; rejects, and starts no run, when that fails.
   */
  async startRun(boardId: string, boardFolder: string): Promise<void> {
    if (this.isClosing) throw new Error(`No run starts on board "${boardId}": the runs are being stopped for good.`);
    // The board is taken at once, so that a second start is refused while the first one gets ready.
    if (this.isRunning(boardId)) throw new RunAlreadyGoing(`A run is already going on board "${boardId}".`);
    const report: RunReport = { startedAt: new Date().toISOString(), progress: FIRST_PROGRESS, isNextRunWaiting: false };
    const emitBoardChanged = () => this.events.emit(BOARD_CHANGED, boardId);
    const reportProgress = (message: string) => {
      report.progress = message;
      emitBoardChanged();
    };
    const cardsBeforeWritten = writeCardsBeforeRun(boardFolder);
    let stopWatching = () => {};
    const agentRun = cardsBeforeWritten.then(() => {
      stopWatching = watchRunFiles(boardFolder, this.cardCheckIntervalMs, emitBoardChanged);
      return this.startAgentRun(boardFolder, reportProgress);
    });
    const ended = agentRun
      .then((run) => run.done)
      .catch((error: unknown) => console.error(`The run on board "${boardId}" failed:`, error))
      .finally(async () => {
        stopWatching();
        this.runs.delete(boardId);
        // The waiting run takes the board at once and reports it once the cards before it are recorded.
        // One that fails to start is reported where it ends, as every run is.
        if (report.isNextRunWaiting && !this.isClosing) await this.startRun(boardId, boardFolder).catch(() => {});
        else emitBoardChanged();
      });
    this.runs.set(boardId, { report, agentRun, ended });
    await cardsBeforeWritten;
    emitBoardChanged();
  }

  /** Stops the run going on the board, if any, and waits until it has ended. */
  async stopRun(boardId: string): Promise<void> {
    const run = this.runs.get(boardId);
    if (run !== undefined) await stopBoardRun(run);
  }

  /** Stops every run that is going and waits until each has ended; no run starts from now on, also no waiting run. */
  async stopRuns(): Promise<void> {
    this.isClosing = true;
    await Promise.all([...this.runs.values()].map(stopBoardRun));
  }

  /** Uses the first model and effort level the agent program offers. */
  private async startAgentRun(boardFolder: string, reportProgress: (message: string) => void): Promise<AgentRun> {
    const [model] = await this.agentProgram.listModels();
    if (model === undefined) throw new Error(`${this.agentProgram.name} offers no model.`);
    const effort = model.efforts[0];
    if (effort === undefined) throw new Error(`${this.agentProgram.name} offers no effort level for ${model.name}.`);
    return this.agentProgram.startRun({ boardFolder, instruction: RUN_INSTRUCTION, model: model.name, effort }, reportProgress);
  }
}

async function stopBoardRun({ agentRun, ended }: BoardRun): Promise<void> {
  // A run whose agent program did not start has already been reported where it ended.
  const run = await agentRun.catch(() => undefined);
  await run?.stop();
  await ended;
}
