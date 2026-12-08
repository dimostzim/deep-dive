// Starts runs of the agent program on boards and tells listeners when a board changes.

import { EventEmitter } from "node:events";
import type { AgentProgram, AgentRun } from "../agent-programs/agent-program.ts";
import { RUN_INSTRUCTION } from "./run-instruction.ts";

export const BOARD_CHANGED = "board-changed";

interface BoardRun {
  agentRun: Promise<AgentRun>;
  /** Resolves when the run has ended, however it ended. */
  ended: Promise<void>;
}

export class RunController {
  readonly agentProgram: AgentProgram;
  /** Emits BOARD_CHANGED with the board id when a run starts or ends; the server also emits it when the user acts on a card. */
  readonly events = new EventEmitter();
  private readonly runs = new Map<string, BoardRun>();

  constructor(agentProgram: AgentProgram) {
    this.agentProgram = agentProgram;
  }

  isRunning(boardId: string): boolean {
    return this.runs.has(boardId);
  }

  startRun(boardId: string, boardFolder: string): void {
    if (this.isRunning(boardId)) throw new Error(`A run is already going on board "${boardId}".`);
    const agentRun = this.startAgentRun(boardFolder);
    const ended = agentRun
      .then((run) => run.done)
      .catch((error: unknown) => console.error(`The run on board "${boardId}" failed:`, error))
      .finally(() => {
        this.runs.delete(boardId);
        this.events.emit(BOARD_CHANGED, boardId);
      });
    this.runs.set(boardId, { agentRun, ended });
    this.events.emit(BOARD_CHANGED, boardId);
  }

  /** Stops every run that is going and waits until each has ended. */
  async stopRuns(): Promise<void> {
    await Promise.all(
      [...this.runs.values()].map(async ({ agentRun, ended }) => {
        // A run that failed has already been reported where it ended.
        await agentRun.then((run) => run.stop()).catch(() => {});
        await ended;
      }),
    );
  }

  /** Uses the first model and effort level the agent program offers. */
  private async startAgentRun(boardFolder: string): Promise<AgentRun> {
    const [model] = await this.agentProgram.listModels();
    if (model === undefined) throw new Error(`${this.agentProgram.name} offers no model.`);
    const effort = model.efforts[0];
    if (effort === undefined) throw new Error(`${this.agentProgram.name} offers no effort level for ${model.name}.`);
    return this.agentProgram.startRun({ boardFolder, instruction: RUN_INSTRUCTION, model: model.name, effort }, () => {});
  }
}
