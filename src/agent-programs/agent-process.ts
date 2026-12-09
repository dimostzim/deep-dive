// An agent program run as a process: started in the board folder in a process group of its own, read
// line by line while it works, and stopped together with every process it started.

import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createWriteStream } from "node:fs";
import { finished } from "node:stream";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { AgentProgramUnavailable, RunCutShort, type AgentRun } from "./agent-program.ts";

export interface ProcessCommand {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  /**
   * Applied to each line of stdout and of stderr, in order, before it is kept, read or shown, to leave out what
   * must not be kept, such as a sign-in link; may keep state across lines.
   */
  redactOutput?: (text: string) => string;
  /** Reads a line of stderr, after redactOutput, for an agent program that can report the end of a run there. */
  parseStderrLine?: LineParser;
}

export interface CommandOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** What one output line of the agent program says. */
export type OutputEvent =
  | { kind: "progress"; message: string }
  /**
   * "cut short": the agent program ended the run early without failing; "refused": the agent program started
   * without the expected write limit, and is stopped at once.
   */
  | { kind: "end"; outcome: "finished" | "failed" | "cut short" | "refused"; reason: string };

/** Turns one output line of the agent program into events; may keep state across lines. */
export type LineParser = (line: string) => OutputEvent[];

const STDERR_TAIL_BYTES = 4000;
/** Codex's model catalog is about 0.8 MB, close to execFile's default limit of 1 MB. */
const SHORT_COMMAND_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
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
    // Taken when the line that decides the end is read, while the agent program still runs: Codex starts its
    // shell commands outside its process group, so only the tree reaches a command it leaves running.
    let processTreeAtEnd: ProcessTreeSnapshot = { pids: [], groupLeaders: [] };

    this.child.on("error", (error) => (startError = error));
    const redact = command.redactOutput ?? ((text: string) => text);
    const handleEvent = (event: OutputEvent) => {
      if (event.kind === "progress" && !this.isStopRequested) reportProgress(event.message);
      // A refusal stays the end even when the agent program reports its own end while it is killed.
      if (event.kind === "end" && end?.outcome !== "refused") end = event;
      if (event.kind === "end" && !this.hasExited) processTreeAtEnd = listDescendantSnapshot(name, this.child.pid!);
      if (event.kind === "end" && event.outcome === "refused") this.killAll(processTreeAtEnd);
    };
    // Redacted line by line, so that a cut of the tail cannot split what is to be left out.
    createInterface({ input: this.child.stderr! }).on("line", (stderrLine) => {
      const line = redact(stderrLine);
      stderrTail = (stderrTail + line + "\n").slice(-STDERR_TAIL_BYTES);
      if (command.parseStderrLine !== undefined) parseLineSafely(name, command.parseStderrLine, line).forEach(handleEvent);
    });
    createInterface({ input: this.child.stdout! }).on("line", (outputLine) => {
      const line = redact(outputLine);
      log.write(line + "\n");
      parseLineSafely(name, parseLine, line).forEach(handleEvent);
    });
    this.exited = new Promise((resolve) => this.child.once("exit", () => resolve()));
    void this.exited.then(() => {
      this.hasExited = true;
      // Processes the agent program left running, such as a command started in the background, end with
      // it; otherwise they would go on writing in the board folder after the run.
      this.killAll(processTreeAtEnd);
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
      if (end?.outcome === "cut short") throw new RunCutShort(end.reason);
      throw new Error(`${name} ended without reporting how the run ended (exit code ${exitCode}, signal ${signal}): ${oneLine(stderrTail)}`);
    });
  }

  stop(): Promise<void> {
    this.stopping ??= this.stopProcess();
    return this.stopping;
  }

  /** SIGTERM to the process group, then, after the grace time, SIGKILL to the group, any child process groups, and every process of the tree. */
  private async stopProcess(): Promise<void> {
    const pid = this.child.pid;
    // A run whose process could not start, or has already exited, keeps the end it reported.
    if (pid !== undefined && !this.hasExited) {
      this.isStopRequested = true;
      const before = snapshotProcessTree([pid]);
      killGroup(pid, "SIGTERM");
      await settlesWithin(this.exited, this.stopGraceMs);
      // Query descendants starting from every PID captured before SIGTERM so children reparented to init
      // after the root exits are still walked along with any grandchildren they spawned during grace time.
      const after = snapshotProcessTree(before.pids);
      this.killAll({
        pids: [...new Set([...before.pids, ...after.pids])],
        groupLeaders: [...new Set([...before.groupLeaders, ...after.groupLeaders])],
      });
    }
    if (!(await settlesWithin(this.closed, KILL_WAIT_MS))) {
      throw new Error(`${this.name} (process ${pid}) did not end within ${KILL_WAIT_MS} ms of being killed.`);
    }
  }

  private killAll(snapshot: ProcessTreeSnapshot): void {
    killGroup(this.child.pid!, "SIGKILL");
    for (const pgid of snapshot.groupLeaders) {
      if (pgid !== process.pid) killGroup(pgid, "SIGKILL");
    }
    for (const pid of snapshot.pids) {
      if (pid !== process.pid) killProcess(pid);
    }
  }
}

/**
 * Runs a short command of the agent program, such as one that lists its models, to its end. A command that
 * is not found or does not end within `timeoutMs` makes the agent program unavailable; any exit code is returned.
 */
export function runShortCommand(
  agentProgram: string,
  command: string,
  args: string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): Promise<CommandOutput> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { encoding: "utf8", timeout: timeoutMs, maxBuffer: SHORT_COMMAND_MAX_OUTPUT_BYTES, ...(env !== undefined ? { env } : {}) }, (error, stdout, stderr) => {
      if (error === null) return resolve({ exitCode: 0, stdout, stderr });
      if (error.code === "ENOENT") return reject(new AgentProgramUnavailable(agentProgram, `not installed: ${command} was not found`, "not-installed"));
      if (error.killed) return reject(new AgentProgramUnavailable(agentProgram, `${command} ${args.join(" ")} did not answer within ${timeoutMs} ms`));
      if (typeof error.code === "number") return resolve({ exitCode: error.code, stdout, stderr });
      // Such as a file that cannot be run, a crash by a signal, or more output than the limit.
      reject(new AgentProgramUnavailable(agentProgram, `${command} ${args.join(" ")} failed: ${oneLine(error.message)}`));
    });
  });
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
export async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  const timeout = new AbortController();
  try {
    return await Promise.race([promise.then(() => true, () => true), sleep(ms, false, { signal: timeout.signal })]);
  } finally {
    timeout.abort();
  }
}

export function killGroup(groupId: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-groupId, signal);
  } catch (error) {
    // ESRCH: the whole group is already gone; EPERM: on macOS, only exited processes (zombies) are left in it.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH" && code !== "EPERM") throw error;
  }
}

export function killProcess(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    // ESRCH: the process is already gone; EPERM: on macOS, it has exited and is not yet reaped, or it is not ours.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH" && code !== "EPERM") throw error;
  }
}

export interface ProcessTreeSnapshot {
  pids: number[];
  /** Descendant PIDs that lead their own process group (`pgid === pid`), so killing `-pgid` stops their whole subgroup. */
  groupLeaders: number[];
}

/**
 * The descendants of the agent program's process and any subgroups they lead; empty when `ps` cannot be
 * started, such as at the user's limit of processes, so that this check, made while an output line is read,
 * cannot end the server.
 */
function listDescendantSnapshot(name: string, pid: number): ProcessTreeSnapshot {
  try {
    const snapshot = snapshotProcessTree([pid]);
    return {
      pids: snapshot.pids.filter((entry) => entry !== pid),
      groupLeaders: snapshot.groupLeaders.filter((entry) => entry !== pid),
    };
  } catch (error) {
    console.error(`The processes of ${name} could not be listed:`, error);
    return { pids: [], groupLeaders: [] };
  }
}

/** The root process(es) and all their descendants, found through parent process ids, plus any process group leaders among them. */
export function snapshotProcessTree(rootPids: readonly number[]): ProcessTreeSnapshot {
  const children = new Map<number, number[]>();
  const pgidByPid = new Map<number, number>();
  for (const row of execFileSync("ps", ["-A", "-o", "pid=,ppid=,pgid="], { encoding: "utf8" }).trim().split("\n")) {
    const parts = row.trim().split(/\s+/);
    if (parts.length < 3) continue;
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    const pgid = Number(parts[2]);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid) || !Number.isInteger(pgid)) continue;
    pgidByPid.set(pid, pgid);
    const list = children.get(ppid);
    if (list === undefined) children.set(ppid, [pid]);
    else list.push(pid);
  }
  const seen = new Set<number>(rootPids);
  const pids = [...seen];
  for (let index = 0; index < pids.length; index++) {
    for (const childPid of children.get(pids[index]!) ?? []) {
      if (seen.has(childPid)) continue;
      seen.add(childPid);
      pids.push(childPid);
    }
  }
  const groupLeaders = pids.filter((pid) => pgidByPid.get(pid) === pid);
  return { pids, groupLeaders };
}

/** The process and all its descendants, found through parent process ids. */
export function listProcessTree(rootPid: number): number[] {
  return snapshotProcessTree([rootPid]).pids;
}

/** Parses a text of the agent program as JSON; a text that is not JSON gives undefined. */
export function parseJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** Shortens a text of the agent program to one line for the status line or a message. */
export function oneLine(value: unknown, maxLength = 160): string {
  if (value === undefined || value === null) return "";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > maxLength ? line.slice(0, maxLength) + "…" : line;
}
