import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createWriteStream } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

/** One model an agent program offers, with the effort levels it accepts from lowest to highest (empty when it takes none). */
export interface ModelChoice {
  id: string;
  displayName: string;
  effortLevels: string[];
}

export interface RunRequest {
  folder: string;
  instruction: string;
  model: string;
  /** Absent only for a model whose effortLevels is empty. */
  effort?: string;
}

export type ProgressKind = "started" | "message" | "tool-call" | "tool-result" | "finished" | "error";

/**
 * How a run ended. "cut short": the agent program ended the run itself before the work was done (Antigravity
 * at a denied action). "refused": the connection stopped the run because the agent program started without
 * the expected write limit.
 */
export type Outcome = "finished" | "failed" | "cut short" | "refused" | "stopped";

export interface ProgressEvent {
  kind: ProgressKind;
  text: string;
  /** Set on the event that decides how the run ended; "refused" makes the run stop the agent program at once. */
  end?: { outcome: Exclude<Outcome, "stopped">; reason: string };
}

/** Turns the agent program's output lines into progress events; may keep state across lines. */
export type LineParser = (line: string) => ProgressEvent[];

export interface ProcessCommand {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

export interface RunEnd {
  outcome: Outcome;
  reason: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stderrTail: string;
}

export interface StopReport {
  /** The agent program's process and all its descendants when the stop began. */
  processTree: number[];
  /** Processes of that tree still alive after the process group was killed, then killed one by one. */
  outsideGroup: number[];
  /** Processes of that tree still alive at the end of the stop. */
  survivors: number[];
}

/** The agent program cannot be used, for example because it is not installed or not signed in. */
export class AgentProgramUnavailableError extends Error {}

/** The four operations Deep Dive needs from every agent program. */
export interface AgentProgramConnection {
  readonly name: string;
  /** Throws AgentProgramUnavailableError with the reason when the agent program cannot be used. */
  listModels(): Promise<ModelChoice[]>;
  /** Throws when the connection refuses the folder before starting (Antigravity with hooks or rules in it). */
  startRun(request: RunRequest, onProgress: (event: ProgressEvent) => void, logPath: string): Run;
}

const STDERR_TAIL_BYTES = 4000;
/** How long the output pipes may stay open after the agent program's process has exited. */
const PIPE_CLOSE_GRACE_MS = 2000;
const LIST_MODELS_TIMEOUT_MS = 60_000;

/** One running agent program process, started in its own process group so that stop reaches its children. */
export class Run {
  readonly pid: number | undefined;
  readonly ended: Promise<RunEnd>;
  private readonly child: ChildProcess;
  private readonly exited: Promise<void>;
  private hasExited = false;
  private stopRequested = false;

  constructor(
    command: ProcessCommand,
    folder: string,
    parseLine: LineParser,
    onProgress: (event: ProgressEvent) => void,
    logPath: string,
  ) {
    this.child = spawn(command.command, command.args, {
      cwd: folder,
      detached: true,
      env: command.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.pid = this.child.pid;
    const log = createWriteStream(logPath, { flags: "a" });
    let startError: Error | undefined;
    let lastEnd: ProgressEvent["end"];
    let stderrTail = "";

    this.child.on("error", (error) => (startError = error));
    this.child.stderr!.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-STDERR_TAIL_BYTES);
    });
    createInterface({ input: this.child.stdout! }).on("line", (line) => {
      log.write(line + "\n");
      for (const event of parseLineSafely(parseLine, line)) {
        // A refusal stays the outcome even when the agent program reports its own end while being stopped.
        if (event.end !== undefined && lastEnd?.outcome !== "refused") lastEnd = event.end;
        onProgress(event);
        if (event.end?.outcome === "refused") void this.stop(0);
      }
    });
    this.exited = new Promise((resolve) => this.child.once("exit", () => resolve()));
    void this.exited.then(() => {
      this.hasExited = true;
      // A descendant that left the process group can hold the output pipes open after the process exited.
      setTimeout(() => {
        this.child.stdout!.destroy();
        this.child.stderr!.destroy();
      }, PIPE_CLOSE_GRACE_MS).unref();
    });
    this.ended = new Promise((resolve) => {
      this.child.once("close", (exitCode, signal) => {
        log.end();
        resolve(decideEnd({ exitCode, signal, stderrTail, startError, lastEnd, stopRequested: this.stopRequested }));
      });
    });
  }

  /** Ends the run: SIGTERM to the process group, SIGKILL after graceMs, then SIGKILL to any descendant that left the group. */
  async stop(graceMs: number): Promise<StopReport> {
    if (this.pid === undefined) return { processTree: [], outsideGroup: [], survivors: [] };
    const processTree = listProcessTree(this.pid);
    // A run whose process had already exited keeps the outcome it reported.
    if (!this.hasExited) {
      this.stopRequested = true;
      if (graceMs === 0) {
        killGroup(this.pid, "SIGKILL");
      } else {
        killGroup(this.pid, "SIGTERM");
        const exitedInTime = await Promise.race([this.exited.then(() => true), sleep(graceMs).then(() => false)]);
        if (!exitedInTime) killGroup(this.pid, "SIGKILL");
      }
      await this.exited;
    }
    const outsideGroup = processTree.filter(isAlive);
    for (const pid of outsideGroup) killProcess(pid);
    await sleep(500);
    await this.ended;
    return { processTree, outsideGroup, survivors: processTree.filter(isAlive) };
  }

  /** Kills the process group and every process of the tree at once; for a driver that is quitting. */
  killNow(): void {
    if (this.pid === undefined) return;
    const processTree = listProcessTree(this.pid);
    killGroup(this.pid, "SIGKILL");
    for (const pid of processTree) killProcess(pid);
  }
}

function decideEnd(state: {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stderrTail: string;
  startError: Error | undefined;
  lastEnd: ProgressEvent["end"];
  stopRequested: boolean;
}): RunEnd {
  const { exitCode, signal, stderrTail } = state;
  const ended = (outcome: Outcome, reason: string): RunEnd => ({ outcome, reason, exitCode, signal, stderrTail });
  if (state.startError !== undefined) return ended("failed", `could not start: ${state.startError.message}`);
  if (state.lastEnd?.outcome === "refused") return ended("refused", state.lastEnd.reason);
  if (state.stopRequested) return ended("stopped", "stopped on request");
  if (state.lastEnd !== undefined) return ended(state.lastEnd.outcome, state.lastEnd.reason);
  return ended("failed", `ended without a final event, exit code ${exitCode}, signal ${signal}: ${summarize(stderrTail)}`);
}

function parseLineSafely(parseLine: LineParser, line: string): ProgressEvent[] {
  try {
    return parseLine(line);
  } catch (error) {
    // SyntaxError: the line is not JSON; TypeError: the JSON has a shape the parser does not know.
    if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
    return [{ kind: "error", text: `could not read output line (${error.message}): ${summarize(line)}` }];
  }
}

function killGroup(groupId: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-groupId, signal);
  } catch (error) {
    // ESRCH: the whole group is already gone; EPERM: on macOS, only exited processes (zombies) are left in it.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH" && code !== "EPERM") throw error;
  }
}

function killProcess(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

/** The process and all its descendants, found through parent process ids. */
function listProcessTree(rootPid: number): number[] {
  const children = new Map<number, number[]>();
  for (const row of execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }).trim().split("\n")) {
    const [pid, ppid] = row.trim().split(/\s+/).map(Number);
    children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  }
  const tree = [rootPid];
  for (let index = 0; index < tree.length; index++) tree.push(...(children.get(tree[index]) ?? []));
  return tree;
}

/** Runs a short command of an agent program and returns its standard output; turns "not installed" and failures into AgentProgramUnavailableError. */
export async function readCommandOutput(command: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await promisify(execFile)(command, args, { encoding: "utf8", timeout: LIST_MODELS_TIMEOUT_MS });
    return stdout;
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string; killed?: boolean };
    if (failure.code === "ENOENT") throw new AgentProgramUnavailableError(`not installed: ${command} was not found`);
    if (failure.killed) throw new AgentProgramUnavailableError(`${command} ${args.join(" ")} did not answer within ${LIST_MODELS_TIMEOUT_MS} ms`);
    throw new AgentProgramUnavailableError(`${command} ${args.join(" ")} failed: ${summarize(failure.stderr || failure.message)}`);
  }
}

/** Reads JSON lines from a started process until `pick` returns a value; turns "not installed" and silence into AgentProgramUnavailableError. */
export async function readFirstMatchingLine<T>(child: ChildProcess, command: string, pick: (message: any) => T | undefined): Promise<T> {
  let stderrTail = "";
  child.stderr?.on("data", (chunk: Buffer) => (stderrTail = (stderrTail + chunk.toString()).slice(-STDERR_TAIL_BYTES)));
  const failed = new Promise<never>((_, reject) => {
    child.once("error", (error: NodeJS.ErrnoException) =>
      reject(new AgentProgramUnavailableError(error.code === "ENOENT" ? `not installed: ${command} was not found` : error.message)));
    setTimeout(() => reject(new AgentProgramUnavailableError(`${command} did not answer within ${LIST_MODELS_TIMEOUT_MS} ms`)), LIST_MODELS_TIMEOUT_MS).unref();
  });
  const answered = (async () => {
    for await (const line of createInterface({ input: child.stdout! })) {
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch (error) {
        if (error instanceof SyntaxError) continue; // A line that is not JSON is not the answer.
        throw error;
      }
      const value = pick(message);
      if (value !== undefined) return value;
    }
    throw new AgentProgramUnavailableError(`${command} exited without answering: ${summarize(stderrTail)}`);
  })();
  try {
    return await Promise.race([answered, failed]);
  } finally {
    child.kill();
  }
}

/** Shortens one value of an agent program's output to one line for a progress event. */
export function summarize(value: unknown, maxLength = 160): string {
  if (value === undefined || value === null) return "";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > maxLength ? line.slice(0, maxLength) + "…" : line;
}

