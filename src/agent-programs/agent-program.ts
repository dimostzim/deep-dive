// The one interface behind which every agent program is driven.

export interface AgentModel {
  name: string;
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

export interface AgentProgram {
  name: string;
  /** The model and effort level a run uses until the user can choose them. */
  defaultChoice: ModelChoice;
  listModels(): Promise<AgentModel[]>;
  /** Starts a fresh session in the board folder; `reportProgress` receives what the agent program says it is doing. */
  startRun(request: RunRequest, reportProgress: (message: string) => void): AgentRun;
}
