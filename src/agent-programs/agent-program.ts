// The one interface behind which every agent program is driven.

export interface AgentModel {
  name: string;
  efforts: string[];
}

export interface RunRequest {
  /** The agent program reads and writes only inside this folder. */
  boardFolder: string;
  instruction: string;
  model: string;
  effort: string;
}

export interface AgentRun {
  /** Resolves when the agent program has finished or was stopped, and rejects when it failed. */
  done: Promise<void>;
  stop(): Promise<void>;
}

export interface AgentProgram {
  name: string;
  listModels(): Promise<AgentModel[]>;
  /** Starts a fresh session in the board folder; `reportProgress` receives what the agent program says it is doing. */
  startRun(request: RunRequest, reportProgress: (message: string) => void): AgentRun;
}
