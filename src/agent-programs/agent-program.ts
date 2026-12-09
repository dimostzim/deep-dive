// The one interface behind which every agent program is driven.

export interface AgentModel {
  name: string;
  /** The name the agent program itself shows for the model. */
  displayName: string;
  efforts: string[];
}

/** A model and effort level that the agent program offers. */
export interface ModelChoice {
  model: string;
  /** Absent exactly when the model offers no effort level. */
  effort?: string;
}

export interface RunRequest {
  /** The agent program reads and writes only inside this folder. */
  boardFolder: string;
  instruction: string;
  model: string;
  /** Absent exactly when the model offers no effort level. */
  effort?: string;
  /** The file in the board folder that keeps what the agent program printed during the run. */
  runLogFile: string;
}

export interface AgentRun {
  /** Resolves when the agent program has finished or was stopped, and rejects when it failed. */
  done: Promise<void>;
  /**
   * Ends the run and resolves once the agent program has ended. It may be called more than once, also
   * after the run has ended, and rejects only when the agent program cannot be stopped, not because the run failed.
   */
  stop(): Promise<void>;
}

/** The agent program cannot be run now, such as when it is not installed or not signed in. */
export class AgentProgramUnavailable extends Error {
  /** Why, in a few words, as "not signed in: Not logged in". */
  readonly reason: string;

  constructor(agentProgram: string, reason: string) {
    super(`${agentProgram} is unavailable: ${reason}`);
    this.reason = reason;
  }
}

export interface AgentProgram {
  name: string;
  /** The model and effort level of a board that has not chosen any. */
  defaultChoice: ModelChoice;
  /** Lists the models and effort levels without starting a run; rejects with AgentProgramUnavailable when the agent program cannot be run. */
  listModels(): Promise<AgentModel[]>;
  /**
   * Starts a fresh session in the board folder; `reportProgress` receives what the agent program says it is
   * doing. Throws, and starts nothing, when the board folder holds files that the agent program would follow as instructions.
   */
  startRun(request: RunRequest, reportProgress: (message: string) => void): AgentRun;
}
