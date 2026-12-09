// An agent program run as a process: started in the board folder in a process group of its own, read
// line by line while it works, and stopped together with every process it started.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createWriteStream } from "node:fs";
import { finished } from "node:stream";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import type { AgentRun } from "./agent-program.ts";

export interface ProcessCommand {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

/** What one output line of the agent program says. */
export type OutputEvent =
  | { kind: "progress"; message: string }
  /** "refused": the agent program started without the expected write limit, and is stopped at once. */
  | { kind: "end"; outcome: "finished" | "failed" | "refused"; reason: string };

/** Turns one output line of the agent program into events; may keep state across lines. */
export type LineParser = (line: string) => OutputEvent[];

const STDERR_TAIL_BYTES = 4000;
/** How long the output pipes may stay open after the process has exited, held by a process it left behind. */
const PIPE_CLOSE_GRACE_MS = 1000;
/** How long a stop waits for the run to end after every process of it was killed. */
const KILL_WAIT_MS = 3000;

type End = Extract<OutputEvent, { kind: "end" }>;

export class AgentProcess implements AgentRun {
  readonly done: Promise<void>;
  /** The agent program's name, as the user knows it, for the messages of a run that failed. */
  private readonly name: string;
  private readonly stopGraceMs: number;
  private readonly child: ChildProcess;
  private readonly exited: Promise<void>;
  private readonly closed: Promise<void>;
  private hasExited = false;
  private isStopRequested = false;
  private stopping: Promise<void> | undefined;

  /** `stopGraceMs`: how long a stop waits after SIGTERM before it kills every process of the run. */
  constructor(
    name: string,
    command: ProcessCommand,
    folder: string,
    logFile: string,
    parseLine: LineParser,
    reportProgress: (message: string) => void,
    stopGraceMs: number,
  ) {
    this.name = name;
    this.stopGraceMs = stopGraceMs;
    this.child = spawn(command.command, command.args, {
      cwd: folder,
      detached: true,
      env: command.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const log = createWriteStream(logFile, { flags: "a" });
    // A run log that cannot be written loses the agent program's output but does not end the run.
    log.on("error", (error) => console.error(`The run log "${logFile}" could not be written:`, error));
    let startError: Error | undefined;
    let end: End | undefined;
    let stderrTail = "";

    this.child.on("error", (error) => (startError = error));
    this.child.stderr!.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-STDERR_TAIL_BYTES);
    });
    createInterface({ input: this.child.stdout! }).on("line", (line) => {
      log.write(line + "\n");
      for (const event of parseLineSafely(name, parseLine, line)) {
        if (event.kind === "progress" && !this.isStopRequested) reportProgress(event.message);
        // A refusal stays the end even when the agent program reports its own end while it is killed.
        if (event.kind === "end" && end?.outcome !== "refused") end = event;
        if (event.kind === "end" && event.outcome === "refused") this.killAll(listProcessTree(this.child.pid!));
      }
    });
    this.exited = new Promise((resolve) => this.child.once("exit", () => resolve()));
    void this.exited.then(() => {
      this.hasExited = true;
      // Processes the agent program left running in its process group, such as a command started in the
      // background, end with it; otherwise they would go on writing in the board folder after the run.
      killGroup(this.child.pid!, "SIGKILL");
      setTimeout(() => {
        this.child.stdout!.destroy();
        this.child.stderr!.destroy();
      }, PIPE_CLOSE_GRACE_MS).unref();
    });
    const outcome = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      this.child.once("close", (exitCode, signal) => {
        // The run ends once its log holds everything, also when the log could not be written.
        log.end();
        finished(log, () => resolve({ exitCode, signal }));
      }),
    );
    this.closed = outcome.then(() => {});
    this.done = outcome.then(({ exitCode, signal }) => {
      if (startError !== undefined) throw new Error(`${name} could not be started: ${startError.message}`);
      if (end?.outcome === "refused") throw new Error(end.reason);
      if (this.isStopRequested) return;
      if (end?.outcome === "finished") return;
      if (end?.outcome === "failed") throw new Error(end.reason);
      throw new Error(`${name} ended without reporting how the run ended (exit code ${exitCode}, signal ${signal}): ${oneLine(stderrTail)}`);
    });
  }

  stop(): Promise<void> {
    this.stopping ??= this.stopProcess();
    return this.stopping;
  }

  /** SIGTERM to the process group, then, after the grace time, SIGKILL to the group and to every process of the tree. */
  private async stopProcess(): Promise<void> {
    const pid = this.child.pid;
    // A run whose process could not start, or has already exited, keeps the end it reported.
    if (pid !== undefined && !this.hasExited) {
      this.isStopRequested = true;
      const processTree = listProcessTree(pid);
      killGroup(pid, "SIGTERM");
      const hasExitedInTime = await settlesWithin(this.exited, this.stopGraceMs);
      // A process that left the group, as a command started in a group of its own does, is reached through the tree.
      this.killAll(hasExitedInTime ? processTree : [...processTree, ...listProcessTree(pid)]);
    }
    if (!(await settlesWithin(this.closed, KILL_WAIT_MS))) {
      throw new Error(`${this.name} (process ${pid}) did not end within ${KILL_WAIT_MS} ms of being killed.`);
    }
  }

  private killAll(processTree: number[]): void {
    killGroup(this.child.pid!, "SIGKILL");
    for (const pid of processTree) killProcess(pid);
  }
}

/** Parses one output line; a line the parser cannot read is left out, and stays in the run log. */
function parseLineSafely(name: string, parseLine: LineParser, line: string): OutputEvent[] {
  try {
    return parseLine(line);
  } catch (error) {
    // SyntaxError: the line is not JSON; TypeError: the JSON has a shape the parser does not know.
    if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
    console.warn(`An output line of ${name} could not be read (${error.message}): ${oneLine(line)}`);
    return [];
  }
}

/** Waits for the promise to settle, for at most `ms`; returns whether it settled. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  const timeout = new AbortController();
  try {
    return await Promise.race([promise.then(() => true, () => true), sleep(ms, false, { signal: timeout.signal })]);
  } finally {
    timeout.abort();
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
    // ESRCH: the process is already gone; EPERM: on macOS, it has exited and is not yet reaped, or it is not ours.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH" && code !== "EPERM") throw error;
  }
}

/** The process and all its descendants, found through parent process ids. */
function listProcessTree(rootPid: number): number[] {
  const children = new Map<number, number[]>();
  for (const row of execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }).trim().split("\n")) {
    const [pid, ppid] = row.trim().split(/\s+/).map(Number) as [number, number];
    children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  }
  const tree = [rootPid];
  for (let index = 0; index < tree.length; index++) tree.push(...(children.get(tree[index]!) ?? []));
  return tree;
}

/** Shortens a text of the agent program to one line for the status line or a message. */
export function oneLine(value: unknown, maxLength = 160): string {
  if (value === undefined || value === null) return "";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > maxLength ? line.slice(0, maxLength) + "…" : line;
}
