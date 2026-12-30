// Shared hot-spare single-run process lifecycle and per-board pool used by Claude Code, Codex, and Antigravity.
// Every run gets a 100% fresh conversation (preserving ADR 0002): one idle hot-spare process per board waits on
// stdin, serves exactly one run, is terminated with an unconditional OS-session + process-group + descendant SIGKILL
// when the run ends, and (after a clean finish) pre-warms the next hot spare in the background.

import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, constants, createWriteStream, existsSync, fstatSync, lstatSync, openSync, realpathSync, type WriteStream } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { finished, Writable } from "node:stream";
import { RunCutShort, type AgentRun } from "./agent-program.ts";
import {
  killGroup,
  killSnapshot,
  listDescendantSnapshot,
  oneLine,
  parseLineSafely,
  PIPE_CLOSE_GRACE_MS,
  snapshotProcessTree,
  STDERR_TAIL_BYTES,
  terminateChildTree,
  type LineParser,
  type OutputEvent,
  type ProcessTreeSnapshot,
} from "./agent-process.ts";

/** Default idle timeout after which an unused hot spare closes cleanly. */
export const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000;
/** Brief wait after closing stdin when gracefully shutting down a finished single-run process or idle hot spare. */
export const GRACEFUL_STDIN_CLOSE_MS = 300;

export interface HotSpareProcessCallbacks {
  onStdoutLine: (line: string) => void;
  onStderrLine: (line: string) => void;
  onExit: (exitCode: number | null, signal: NodeJS.Signals | null) => void;
  onClose: (exitCode: number | null, signal: NodeJS.Signals | null) => void;
}

/**
 * A detached child process with piped stdio, session-level stderr redaction, observable stdin delivery errors,
 * line-by-line stdout/stderr readers, and unconditional OS-session + process-group + descendant termination
 * on exit, refusal, stop, or close.
 */
export class WarmAgentProcess {
  readonly name: string;
  readonly child: ChildProcess;
  readonly exited: Promise<void>;
  readonly closed: Promise<void>;
  startError: Error | undefined;
  exitCleanupError: Error | undefined;
  hasExited = false;
  hasClosed = false;
  exitCode: number | null = null;
  signal: NodeJS.Signals | null = null;
  stderrTail = "";
  private readonly stopGraceMs: number;
  private readonly redactStderr: (line: string) => string;
  private isClosing = false;
  private closing: Promise<void> | undefined;
  private callbacks: HotSpareProcessCallbacks | undefined;
  private stdinErrorHandler: ((error: Error) => void) | undefined;

  constructor(
    name: string,
    command: string,
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    stopGraceMs: number,
    redactStderr: (line: string) => string = (line) => line,
  ) {
    this.name = name;
    this.stopGraceMs = stopGraceMs;
    this.redactStderr = redactStderr;
    this.child = spawn(command, args, {
      cwd,
      detached: true,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    // Forward async stdin write errors (e.g. EPIPE / ERR_STREAM_DESTROYED when a child closes stdin early)
    // to the active run so prompt delivery failure tears down the child and rejects the run instead of hanging.
    this.child.stdin!.on("error", (error) => {
      this.stdinErrorHandler?.(error instanceof Error ? error : new Error(String(error)));
    });
    this.child.on("error", (error) => {
      this.startError = error;
    });
    createInterface({ input: this.child.stdout! }).on("line", (line) => {
      this.callbacks?.onStdoutLine(line);
    });
    createInterface({ input: this.child.stderr! }).on("line", (rawLine) => {
      const line = this.redactStderr(rawLine);
      this.stderrTail = (this.stderrTail + line + "\n").slice(-STDERR_TAIL_BYTES);
      this.callbacks?.onStderrLine(line);
    });
    this.exited = new Promise((resolve) =>
      this.child.once("exit", (exitCode, signal) => {
        this.hasExited = true;
        this.exitCode = exitCode;
        this.signal = signal;
        // Guaranteed cleanup path on exit: unconditionally kill `-pid` even if `ps` fails, plus any surviving
        // OS-session, process-group, or descendant-tree members (covers mid-turn crashes with separate subgroups).
        const pid = this.child.pid;
        if (pid !== undefined) {
          let remaining: ProcessTreeSnapshot = { pids: [], groupLeaders: [] };
          try {
            remaining = snapshotProcessTree([pid], [pid]);
          } catch (error) {
            this.exitCleanupError = error instanceof Error ? error : new Error(String(error));
          } finally {
            try {
              killSnapshot(pid, remaining, true);
            } catch (error) {
              try {
                killGroup(pid, "SIGKILL");
              } catch {
                // Best-effort fallback kill of the root group.
              }
              this.exitCleanupError ??= error instanceof Error ? error : new Error(String(error));
            }
          }
        }
        this.callbacks?.onExit(exitCode, signal);
        setTimeout(() => {
          this.child.stdout!.destroy();
          this.child.stderr!.destroy();
        }, PIPE_CLOSE_GRACE_MS).unref();
        resolve();
      }),
    );
    this.closed = new Promise((resolve) =>
      this.child.once("close", (exitCode, signal) => {
        this.hasClosed = true;
        this.exitCode = exitCode;
        this.signal = signal;
        this.callbacks?.onClose(exitCode, signal);
        resolve();
      }),
    );
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get isAlive(): boolean {
    return !this.hasExited && !this.hasClosed && !this.isClosing && this.startError === undefined;
  }

  setCallbacks(callbacks: HotSpareProcessCallbacks): void {
    this.callbacks = callbacks;
  }

  setStdinErrorHandler(handler: ((error: Error) => void) | undefined): void {
    this.stdinErrorHandler = handler;
  }

  writeLine(line: string, onError?: (error: Error) => void): boolean {
    return this.writeRaw(line + "\n", false, onError);
  }

  writeRaw(text: string, closeStdin: boolean, onError?: (error: Error) => void): boolean {
    if (!this.isAlive || this.child.stdin === null || this.child.stdin.destroyed || !this.child.stdin.writable) {
      onError?.(new Error("stdin is closed or not writable"));
      return false;
    }
    const handleCallbackError = (error?: Error | null) => {
      if (error) onError?.(error);
    };
    try {
      this.child.stdin.write(text, "utf8", handleCallbackError);
      if (closeStdin) this.child.stdin.end();
      return true;
    } catch (error) {
      onError?.(error instanceof Error ? error : new Error(String(error)));
      return false;
    }
  }

  /** Immediately SIGKILLs the root process group and all OS-session/descendant subgroups and PIDs (used on refusal). */
  killImmediately(): void {
    this.isClosing = true;
    const pid = this.child.pid;
    if (pid === undefined) return;
    try {
      const descendants = listDescendantSnapshot(this.name, pid);
      killSnapshot(pid, descendants, true);
    } catch (error) {
      try {
        killGroup(pid, "SIGKILL");
      } catch {
        // Best-effort fallback kill of the root group.
      }
      this.exitCleanupError ??= error instanceof Error ? error : new Error(String(error));
    }
  }

  /** Stops the process and unconditionally SIGKILLs its entire OS session, process group, and descendant tree within bounded time. */
  close(options: { gracefulStdinCloseMs?: number } = {}): Promise<void> {
    this.isClosing = true;
    this.stdinErrorHandler = undefined;
    this.closing ??= terminateChildTree(
      this.name,
      this.child,
      () => this.hasExited,
      this.exited,
      this.closed,
      this.stopGraceMs,
      options,
    );
    return this.closing;
  }
}

type EndEvent = Extract<OutputEvent, { kind: "end" }>;

export interface SingleRunTurnOptions {
  logFile: string;
  sendTurnInput: (process: WarmAgentProcess, onError: (error: Error) => void) => void;
  parseLine: LineParser;
  parseStderrLine?: LineParser;
  redactOutput?: (line: string) => string;
  onProgress: (message: string) => void;
  onStopInterrupt?: (process: WarmAgentProcess) => void;
  /** Optional hook called when the turn finishes cleanly, after teardown, to pre-warm the next hot spare. */
  onFinishedCleanly?: () => void;
  /** Tracks every close promise in the owning pool so `closeAll()` never returns while a kill is in flight. */
  trackClose: (closing: Promise<void>) => Promise<void>;
  /** Called once the run leaves the active set. */
  onDone: () => void;
}

interface ActiveRunState {
  log: WriteStream;
  parseLine: LineParser;
  parseStderrLine?: LineParser;
  redactOutput: (line: string) => string;
  onProgress: (message: string) => void;
  onStopInterrupt?: (process: WarmAgentProcess) => void;
  onFinishedCleanly?: () => void;
  trackClose: (closing: Promise<void>) => Promise<void>;
  onDone: () => void;
  end: EndEvent | undefined;
  isStopRequested: boolean;
  isSettling: boolean;
  isSettled: boolean;
  teardown: Promise<void> | undefined;
  stopping: Promise<void> | undefined;
  resolveDone: () => void;
  rejectDone: (error: Error) => void;
  done: Promise<void>;
}

/**
 * One single-run hot-spare process: starts idle waiting on stdin (buffering any early startup stdout lines such as
 * Antigravity's `init` event and redacting stderr from byte 0), serves at most ONE run, and terminates with a full
 * OS-session + process-group + descendant SIGKILL when that run finishes, fails, is refused, stops, crashes, or times out idle.
 */
export class HotSpareSession {
  readonly key: string;
  readonly process: WarmAgentProcess;
  private readonly idleTimeoutMs: number;
  private readonly cwd: string;
  private readonly onIdleRemoved: () => void;
  private readonly trackClose: (closing: Promise<void>) => Promise<void>;
  private readonly bufferedStdout: string[] = [];
  private readonly bufferedStderr: string[] = [];
  private activeRun: ActiveRunState | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  private isClaimed = false;
  private isClosed = false;

  constructor(options: {
    key: string;
    name: string;
    command: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    stopGraceMs: number;
    idleTimeoutMs?: number;
    redactStderr?: (line: string) => string;
    onIdleRemoved: () => void;
    trackClose: (closing: Promise<void>) => Promise<void>;
    armIdleTimer?: boolean;
  }) {
    this.key = options.key;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.cwd = options.cwd;
    this.onIdleRemoved = options.onIdleRemoved;
    this.trackClose = options.trackClose;
    this.process = new WarmAgentProcess(
      options.name,
      options.command,
      options.args,
      options.cwd,
      options.env,
      options.stopGraceMs,
      options.redactStderr,
    );
    this.process.setCallbacks({
      onStdoutLine: (line) => this.handleStdoutLine(line),
      onStderrLine: (line) => this.handleStderrLine(line),
      onExit: () => this.handleProcessExit(),
      onClose: (exitCode, signal) => this.handleProcessClose(exitCode, signal),
    });
    if (options.armIdleTimer === true) this.armIdleTimer();
  }

  get isAvailableSpare(): boolean {
    return !this.isClaimed && !this.isClosed && this.process.isAlive;
  }

  /** Claims this hot spare for its single run and starts streaming output immediately. */
  runOnce(options: SingleRunTurnOptions): AgentRun {
    this.isClaimed = true;
    this.clearIdleTimer();
    const log = openRunLog(options.logFile, this.cwd);
    let resolveDone!: () => void;
    let rejectDone!: (error: Error) => void;
    const done = new Promise<void>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    const run: ActiveRunState = {
      log,
      parseLine: options.parseLine,
      parseStderrLine: options.parseStderrLine,
      redactOutput: options.redactOutput ?? ((text: string) => text),
      onProgress: options.onProgress,
      onStopInterrupt: options.onStopInterrupt,
      onFinishedCleanly: options.onFinishedCleanly,
      trackClose: options.trackClose,
      onDone: options.onDone,
      end: undefined,
      isStopRequested: false,
      isSettling: false,
      isSettled: false,
      teardown: undefined,
      stopping: undefined,
      resolveDone,
      rejectDone,
      done,
    };
    this.activeRun = run;

    // Replay any startup lines emitted while idle as a hot spare (e.g. Antigravity's early `init` event).
    for (const bufferedLine of this.bufferedStdout.splice(0)) {
      this.processStdoutLine(run, bufferedLine);
    }
    for (const bufferedErr of this.bufferedStderr.splice(0)) {
      this.processStderrLine(run, bufferedErr);
    }

    if (!run.isSettling) {
      if (!this.process.isAlive) {
        this.finishRunFromProcessClose(run, this.process.exitCode, this.process.signal);
      } else {
        const onDeliveryError = (error: Error) => this.handlePromptDeliveryError(run, error);
        this.process.setStdinErrorHandler(onDeliveryError);
        options.sendTurnInput(this.process, onDeliveryError);
      }
    }

    return {
      done,
      stop: () => {
        // Mark stop requested even if teardown is already in flight so a finishing run never pre-warms after Stop.
        run.isStopRequested = true;
        if (run.isSettled) return Promise.resolve();
        if (run.teardown !== undefined) return run.teardown;
        run.stopping ??= this.stopActiveRun(run);
        return run.stopping;
      },
    };
  }

  /** Stops the process and kills its entire OS session + process group + descendant tree within bounded time. */
  close(options: { gracefulStdinCloseMs?: number } = {}): Promise<void> {
    this.isClosed = true;
    this.clearIdleTimer();
    const gracefulMs = options.gracefulStdinCloseMs ?? (this.activeRun === undefined ? GRACEFUL_STDIN_CLOSE_MS : 0);
    return this.trackClose(this.process.close({ gracefulStdinCloseMs: gracefulMs }));
  }

  /** `input`: what the agent program was sent, such as "the run instruction". */
  private handlePromptDeliveryError(run: ActiveRunState, error: Error, input = "the run instruction"): void {
    if (run.isSettling || run.isStopRequested || this.isClosed || run.end !== undefined) return;
    run.end = {
      kind: "end",
      outcome: "failed",
      reason: `${this.process.name} could not receive ${input}: ${oneLine(error.message)}`,
    };
    this.isClosed = true;
    this.process.setStdinErrorHandler(undefined);
    run.teardown = this.settleAfterTeardown(run, 0);
  }

  private handleStdoutLine(rawLine: string): void {
    const run = this.activeRun;
    if (run === undefined) {
      if (!this.isClaimed && !this.isClosed) this.bufferedStdout.push(rawLine);
      return;
    }
    if (run.isSettling) return;
    this.processStdoutLine(run, rawLine);
  }

  private processStdoutLine(run: ActiveRunState, rawLine: string): void {
    if (run.isSettling) return;
    const line = run.redactOutput(rawLine);
    run.log.write(line + "\n");
    for (const event of parseLineSafely(this.process.name, run.parseLine, line)) {
      this.handleEvent(run, event);
    }
  }

  private handleStderrLine(redactedLine: string): void {
    const run = this.activeRun;
    if (run === undefined) {
      if (!this.isClaimed && !this.isClosed) this.bufferedStderr.push(redactedLine);
      return;
    }
    if (run.isSettling) return;
    this.processStderrLine(run, redactedLine);
  }

  private processStderrLine(run: ActiveRunState, redactedLine: string): void {
    if (run.isSettling || run.parseStderrLine === undefined) return;
    for (const event of parseLineSafely(this.process.name, run.parseStderrLine, redactedLine)) {
      this.handleEvent(run, event);
    }
  }

  private handleEvent(run: ActiveRunState, event: OutputEvent): void {
    if (run.isSettling) return;
    if (event.kind === "progress") {
      if (!run.isStopRequested) run.onProgress(event.message);
      return;
    }
    // A refusal stays the end even when the agent program reports its own end while being killed.
    if (run.end?.outcome === "refused") return;
    if (event.kind === "reply") {
      if (run.end !== undefined || run.isStopRequested) return;
      const onDeliveryError = (error: Error) => this.handlePromptDeliveryError(run, error, "the next turn of the run");
      this.process.setStdinErrorHandler(onDeliveryError);
      this.process.writeLine(event.line, onDeliveryError);
      return;
    }
    run.end = event;
    this.process.setStdinErrorHandler(undefined);
    if (event.outcome === "refused") {
      this.isClosed = true;
      this.process.killImmediately();
      run.teardown = this.settleAfterTeardown(run, 0);
      return;
    }
    // Every single-run outcome (finished, failed, cut short) closes the process with a full group + tree SIGKILL.
    this.isClosed = true;
    run.teardown = this.settleAfterTeardown(run, GRACEFUL_STDIN_CLOSE_MS);
  }

  private async settleAfterTeardown(run: ActiveRunState, gracefulStdinCloseMs: number): Promise<void> {
    if (run.isSettling) return;
    run.isSettling = true;
    this.isClosed = true;
    this.clearIdleTimer();
    this.process.setStdinErrorHandler(undefined);
    const closePromise = run.trackClose(this.process.close({ gracefulStdinCloseMs }));
    const [closeResult] = await Promise.allSettled([closePromise, flushRunLog(run.log)]);
    const teardownError =
      closeResult.status === "rejected"
        ? closeResult.reason instanceof Error
          ? closeResult.reason
          : new Error(String(closeResult.reason))
        : this.process.exitCleanupError;
    if (this.activeRun === run) this.activeRun = undefined;
    run.isSettled = true;
    run.onDone();
    if (run.end?.outcome === "refused") {
      run.rejectDone(new Error(run.end.reason));
      return;
    }
    if (teardownError !== undefined) {
      // Never report success or pre-warm a new spare when teardown/cleanup failed.
      run.rejectDone(teardownError);
      return;
    }
    if (run.isStopRequested) {
      run.resolveDone();
      return;
    }
    if (run.end?.outcome === "finished") {
      run.onFinishedCleanly?.();
      run.resolveDone();
      return;
    }
    if (run.end?.outcome === "cut short") {
      run.rejectDone(new RunCutShort(run.end.reason));
      return;
    }
    if (run.end?.outcome === "failed") {
      run.rejectDone(new Error(run.end.reason));
      return;
    }
    run.rejectDone(
      new Error(
        `${this.process.name} ended without reporting how the run ended (exit code ${this.process.exitCode}, signal ${this.process.signal}): ${oneLine(this.process.stderrTail)}`,
      ),
    );
  }

  private async stopActiveRun(run: ActiveRunState): Promise<void> {
    run.isStopRequested = true;
    this.isClosed = true;
    this.clearIdleTimer();
    this.process.setStdinErrorHandler(undefined);
    try {
      run.onStopInterrupt?.(this.process);
    } catch {
      // Best-effort protocol interrupt before process-tree termination.
    }
    let closeError: Error | undefined;
    try {
      await run.trackClose(this.process.close({ gracefulStdinCloseMs: 0 }));
    } catch (error) {
      closeError = error instanceof Error ? error : new Error(String(error));
    }
    if (!run.isSettling) {
      run.isSettling = true;
      await flushRunLog(run.log);
      if (this.activeRun === run) this.activeRun = undefined;
      run.isSettled = true;
      run.onDone();
      if (run.end?.outcome === "refused") run.rejectDone(new Error(run.end.reason));
      else if (closeError !== undefined) run.rejectDone(closeError);
      else run.resolveDone();
    } else if (run.teardown !== undefined) {
      await run.teardown;
    }
    if (closeError !== undefined) throw closeError;
  }

  private handleProcessExit(): void {
    this.clearIdleTimer();
    if (!this.isClaimed) {
      this.isClosed = true;
      this.onIdleRemoved();
    }
  }

  private handleProcessClose(exitCode: number | null, signal: NodeJS.Signals | null): void {
    const run = this.activeRun;
    if (run === undefined) {
      this.isClosed = true;
      this.onIdleRemoved();
      return;
    }
    this.finishRunFromProcessClose(run, exitCode, signal);
  }

  private finishRunFromProcessClose(run: ActiveRunState, exitCode: number | null, signal: NodeJS.Signals | null): void {
    if (run.isSettling) return;
    run.isSettling = true;
    this.isClosed = true;
    this.clearIdleTimer();
    this.process.setStdinErrorHandler(undefined);
    run.teardown = flushRunLog(run.log).then(() => {
      if (this.activeRun === run) this.activeRun = undefined;
      run.isSettled = true;
      run.onDone();
      if (this.process.startError !== undefined) {
        run.rejectDone(new Error(`${this.process.name} could not be started: ${this.process.startError.message}`));
      } else if (run.end?.outcome === "refused") {
        run.rejectDone(new Error(run.end.reason));
      } else if (this.process.exitCleanupError !== undefined) {
        run.rejectDone(this.process.exitCleanupError);
      } else if (run.isStopRequested) {
        run.resolveDone();
      } else if (run.end?.outcome === "finished") {
        run.onFinishedCleanly?.();
        run.resolveDone();
      } else if (run.end?.outcome === "failed") {
        run.rejectDone(new Error(run.end.reason));
      } else if (run.end?.outcome === "cut short") {
        run.rejectDone(new RunCutShort(run.end.reason));
      } else {
        run.rejectDone(
          new Error(
            `${this.process.name} ended without reporting how the run ended (exit code ${exitCode}, signal ${signal}): ${oneLine(this.process.stderrTail)}`,
          ),
        );
      }
    });
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (this.idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (!this.isClaimed && !this.isClosed) {
        this.isClosed = true;
        this.onIdleRemoved();
        void this.trackClose(this.process.close({ gracefulStdinCloseMs: GRACEFUL_STDIN_CLOSE_MS })).catch(() => {});
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }
}

/**
 * Manages at most one idle hot-spare process per canonical board folder plus all currently active runs and
 * in-flight process closes, so `retireBoardSpare()`, `closeBoardSession()`, and `closeAll()` never return
 * while any kill they initiated is still in flight.
 */
export class HotSparePool {
  private readonly spares = new Map<string, HotSpareSession>();
  private readonly active = new Map<string, Set<HotSpareSession>>();
  private readonly inFlightCloses = new Set<Promise<void>>();
  private readonly boardGenerations = new Map<string, number>();
  private readonly prewarmGenerations = new Map<string, number>();
  private globalGeneration = 0;

  readonly trackClose = (closing: Promise<void>): Promise<void> => {
    if (this.inFlightCloses.has(closing)) return closing;
    const tracked = closing.finally(() => {
      this.inFlightCloses.delete(tracked);
    });
    this.inFlightCloses.add(tracked);
    return tracked;
  };

  get poolGeneration(): number {
    return this.globalGeneration;
  }

  generationOf(boardFolder: string): number {
    return this.boardGenerations.get(boardFolder) ?? 0;
  }

  prewarmGenerationOf(boardFolder: string): number {
    return this.prewarmGenerations.get(boardFolder) ?? 0;
  }

  bumpBoardGeneration(boardFolder: string): number {
    const next = this.generationOf(boardFolder) + 1;
    this.boardGenerations.set(boardFolder, next);
    return next;
  }

  bumpPrewarmGeneration(boardFolder: string): number {
    const next = this.prewarmGenerationOf(boardFolder) + 1;
    this.prewarmGenerations.set(boardFolder, next);
    return next;
  }

  /** Claims and removes the idle hot spare for `boardFolder` if present. */
  takeSpare(boardFolder: string): HotSpareSession | undefined {
    const spare = this.spares.get(boardFolder);
    if (spare !== undefined) this.spares.delete(boardFolder);
    return spare;
  }

  deleteSpareIfSame(boardFolder: string, session: HotSpareSession): void {
    if (this.spares.get(boardFolder) === session) this.spares.delete(boardFolder);
  }

  /** Registers an idle hot spare for `boardFolder`, retiring any previous spare if present. */
  setSpare(boardFolder: string, session: HotSpareSession): void {
    const previous = this.spares.get(boardFolder);
    if (previous !== undefined && previous !== session) {
      this.spares.delete(boardFolder);
      void this.trackClose(previous.close({ gracefulStdinCloseMs: GRACEFUL_STDIN_CLOSE_MS })).catch(() => {});
    }
    this.spares.set(boardFolder, session);
  }

  addActive(boardFolder: string, session: HotSpareSession): void {
    let set = this.active.get(boardFolder);
    if (set === undefined) {
      set = new Set();
      this.active.set(boardFolder, set);
    }
    set.add(session);
  }

  removeActive(boardFolder: string, session: HotSpareSession): void {
    const set = this.active.get(boardFolder);
    if (set === undefined) return;
    set.delete(session);
    if (set.size === 0) this.active.delete(boardFolder);
  }

  hasActive(boardFolder: string): boolean {
    return (this.active.get(boardFolder)?.size ?? 0) > 0;
  }

  /**
   * Retires any idle hot spare for `boardFolder` and invalidates pending post-run pre-warms for any currently
   * active run on that board WITHOUT interrupting the active run itself (used on choice change or leaving a board).
   */
  async retireBoardSpare(boardFolder: string): Promise<void> {
    const keys = resolveBoardKeys(boardFolder);
    const pending: Promise<void>[] = [];
    for (const key of keys) {
      this.bumpPrewarmGeneration(key);
      const spare = this.spares.get(key);
      if (spare !== undefined) {
        this.spares.delete(key);
        pending.push(this.trackClose(spare.close({ gracefulStdinCloseMs: GRACEFUL_STDIN_CLOSE_MS })));
      }
    }
    await Promise.allSettled(pending);
  }

  /** Closes any idle hot spare (and any active session) for `boardFolder` and bumps its generations. */
  async closeBoardSession(boardFolder: string): Promise<void> {
    const keys = resolveBoardKeys(boardFolder);
    const pending: Promise<void>[] = [];
    for (const key of keys) {
      this.bumpBoardGeneration(key);
      this.bumpPrewarmGeneration(key);
      const spare = this.spares.get(key);
      if (spare !== undefined) {
        this.spares.delete(key);
        pending.push(this.trackClose(spare.close({ gracefulStdinCloseMs: GRACEFUL_STDIN_CLOSE_MS })));
      }
      const activeSet = this.active.get(key);
      if (activeSet !== undefined) {
        for (const session of [...activeSet]) {
          pending.push(this.trackClose(session.close({ gracefulStdinCloseMs: 0 })));
        }
      }
    }
    await Promise.allSettled(pending);
  }

  /** Closes all idle spares and active runs across all boards, cancels pending starts/pre-warms, and waits for every in-flight kill. */
  async closeAll(): Promise<void> {
    this.globalGeneration += 1;
    for (const [boardFolder, spare] of [...this.spares.entries()]) {
      this.bumpBoardGeneration(boardFolder);
      this.bumpPrewarmGeneration(boardFolder);
      this.spares.delete(boardFolder);
      void this.trackClose(spare.close({ gracefulStdinCloseMs: GRACEFUL_STDIN_CLOSE_MS })).catch(() => {});
    }
    for (const [boardFolder, activeSet] of [...this.active.entries()]) {
      this.bumpBoardGeneration(boardFolder);
      this.bumpPrewarmGeneration(boardFolder);
      for (const session of [...activeSet]) {
        void this.trackClose(session.close({ gracefulStdinCloseMs: 0 })).catch(() => {});
      }
    }
    while (this.inFlightCloses.size > 0) {
      await Promise.allSettled([...this.inFlightCloses]);
    }
  }
}

function resolveBoardKeys(boardFolder: string): Set<string> {
  const keys = new Set<string>([boardFolder]);
  if (existsSync(boardFolder)) {
    try {
      keys.add(realpathSync(boardFolder));
    } catch {
      // Folder may have disappeared concurrently.
    }
  }
  return keys;
}

export interface StartHotSpareRunOptions {
  pool: HotSparePool;
  name: string;
  boardFolder: string;
  sessionKey: string;
  /** When true, skip hot-spare adoption and post-run pre-warming (for disposable one-shot workspaces). */
  disableHotSpare?: boolean;
  /**
   * Re-validates all board safety invariants and rebuilds provider settings/args immediately before spawning.
   * Throws when safety preconditions fail (for deferred replacement spawns, this rejects `run.done` without
   * spawning; for background pre-warming, the error is caught and pre-warming is skipped cleanly).
   */
  createSession: (options: { isSpare: boolean }) => HotSpareSession;
  buildTurnOptions: (onFinishedCleanly: () => void, onDone: () => void) => Omit<SingleRunTurnOptions, "trackClose">;
}

/**
 * Claims a matching idle hot spare for `boardFolder` (or tears down any mismatched/dead spare, re-validates safety
 * invariants & settings after teardown, and spawns a fresh process), runs ONE turn on it, kills its entire OS
 * session + process group when the turn ends, and pre-warms the next hot spare in the background after a clean finish
 * (unless invalidated by choice change, board leave, Stop, or close, or disabled via `disableHotSpare`).
 */
export function startHotSpareRun(options: StartHotSpareRunOptions): AgentRun {
  const { pool, name, boardFolder, sessionKey, disableHotSpare = false, createSession, buildTurnOptions } = options;
  if (disableHotSpare) {
    const session = createSession({ isSpare: false });
    pool.addActive(boardFolder, session);
    const turnOptions = buildTurnOptions(
      () => {},
      () => pool.removeActive(boardFolder, session),
    );
    return session.runOnce({ ...turnOptions, trackClose: pool.trackClose });
  }
  const poolGenAtStart = pool.poolGeneration;
  // Read (do not bump) boardGeneration so concurrent runs on the same board do not cancel each other's spare teardown;
  // closeBoardSession / closeAll still bump boardGeneration and cancel any pending replacement spawn.
  const boardGenAtStart = pool.generationOf(boardFolder);
  const prewarmGenAtStart = pool.bumpPrewarmGeneration(boardFolder);

  const prewarmNextSpare = () => {
    if (
      pool.poolGeneration !== poolGenAtStart ||
      pool.generationOf(boardFolder) !== boardGenAtStart ||
      pool.prewarmGenerationOf(boardFolder) !== prewarmGenAtStart
    ) {
      return;
    }
    if (pool.hasActive(boardFolder)) return;
    let spare: HotSpareSession;
    try {
      spare = createSession({ isSpare: true });
    } catch {
      // Board safety precondition or folder vanished after run; skip background pre-warming cleanly.
      return;
    }
    pool.setSpare(boardFolder, spare);
  };

  const launchOnSession = (session: HotSpareSession): AgentRun => {
    pool.addActive(boardFolder, session);
    const turnOptions = buildTurnOptions(prewarmNextSpare, () => pool.removeActive(boardFolder, session));
    return session.runOnce({ ...turnOptions, trackClose: pool.trackClose });
  };

  const existingSpare = pool.takeSpare(boardFolder);
  if (existingSpare !== undefined && existingSpare.isAvailableSpare && existingSpare.key === sessionKey) {
    return launchOnSession(existingSpare);
  }
  if (existingSpare === undefined) {
    return launchOnSession(createSession({ isSpare: false }));
  }

  // Mismatched or dead spare: tear it down first, then re-check generations AND re-validate safety preconditions
  // and rebuild provider settings immediately before spawning the replacement.
  const teardown = pool.trackClose(existingSpare.close({ gracefulStdinCloseMs: GRACEFUL_STDIN_CLOSE_MS }));
  let isStopRequested = false;
  let activeRun: AgentRun | undefined;
  const done = (async () => {
    await teardown.catch(() => {});
    if (isStopRequested) return;
    if (pool.poolGeneration !== poolGenAtStart || pool.generationOf(boardFolder) !== boardGenAtStart) {
      throw new Error(`${name} session was closed before the run could start.`);
    }
    const session = createSession({ isSpare: false });
    const run = launchOnSession(session);
    activeRun = run;
    if (isStopRequested) {
      await run.stop();
    }
    await run.done;
  })();
  return {
    done,
    stop: async () => {
      isStopRequested = true;
      await teardown.catch(() => {});
      await activeRun?.stop();
      await done.catch(() => {});
    },
  };
}

export interface VerifiedRunLogIdentity {
  realPath: string;
  realDir: string;
  dev: number;
  ino: number;
  registeredAt: number;
}

const VERIFIED_RUN_LOG_TTL_MS = 60 * 60_000;
const verifiedRunLogs = new Map<string, VerifiedRunLogIdentity>();

/** Registers the verified real path and inode of a run log created exclusively by `createRunLog`. */
export function registerVerifiedRunLog(logFile: string, identity: Omit<VerifiedRunLogIdentity, "registeredAt">): void {
  const now = Date.now();
  for (const [key, entry] of verifiedRunLogs) {
    if (now - entry.registeredAt > VERIFIED_RUN_LOG_TTL_MS) verifiedRunLogs.delete(key);
  }
  const record: VerifiedRunLogIdentity = { ...identity, registeredAt: now };
  verifiedRunLogs.set(path.resolve(logFile), record);
  verifiedRunLogs.set(identity.realPath, record);
}

export function openRunLog(logFile: string, confinedBoardFolder?: string): WriteStream {
  let fd: number | undefined;
  try {
    const resolvedKey = path.resolve(logFile);
    const expected = verifiedRunLogs.get(resolvedKey);
    if (expected !== undefined) {
      verifiedRunLogs.delete(resolvedKey);
      verifiedRunLogs.delete(expected.realPath);
      // Verify the parent directory has not been swapped for a symlink, then open WITHOUT O_CREAT
      // and confirm the exact device, inode, and single-link regular file identity.
      if (realpathSync(expected.realDir) !== expected.realDir) {
        throw new Error(`Run logs folder "${expected.realDir}" changed before opening "${logFile}".`);
      }
      fd = openSync(expected.realPath, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stats = fstatSync(fd);
      if (
        !stats.isFile() ||
        stats.nlink !== 1 ||
        stats.dev !== expected.dev ||
        stats.ino !== expected.ino ||
        realpathSync(expected.realDir) !== expected.realDir
      ) {
        closeSync(fd);
        fd = undefined;
        throw new Error(`Run log "${logFile}" identity changed before opening.`);
      }
    } else if (confinedBoardFolder !== undefined) {
      // Unregistered callers (e.g., direct provider unit tests) may only create a brand-new exclusive file
      // inside a verified non-symlink parent directory confined within `confinedBoardFolder`.
      const realBoard = realpathSync(confinedBoardFolder);
      const parentDir = path.dirname(resolvedKey);
      const parentLstat = lstatSync(parentDir);
      if (parentLstat.isSymbolicLink() || !parentLstat.isDirectory()) {
        throw new Error(`Run log parent "${parentDir}" is not a real folder.`);
      }
      const realParent = realpathSync(parentDir);
      const rel = path.relative(realBoard, realParent);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new Error(`Run log "${logFile}" points outside "${realBoard}".`);
      }
      const targetPath = path.join(realParent, path.basename(resolvedKey));
      fd = openSync(targetPath, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o644);
      const stats = fstatSync(fd);
      if (!stats.isFile() || stats.nlink !== 1 || realpathSync(parentDir) !== realParent) {
        closeSync(fd);
        fd = undefined;
        throw new Error(`Run log "${logFile}" failed confinement verification.`);
      }
    } else {
      throw new Error(`Run log "${logFile}" has no verified registration; refusing unregistered open.`);
    }
    const log = createWriteStream("", { fd, autoClose: true });
    // A run log that cannot be written loses the agent program's output but does not end the run.
    log.on("error", (error) => console.error(`The run log "${logFile}" could not be written:`, error));
    return log;
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors while handling an open failure.
      }
    }
    console.error(`The run log "${logFile}" could not be opened safely:`, error);
    return new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    }) as unknown as WriteStream;
  }
}

export function flushRunLog(log: WriteStream): Promise<void> {
  return new Promise((resolve) => {
    if (log.destroyed || log.writableEnded) {
      resolve();
      return;
    }
    log.end();
    finished(log, () => resolve());
  });
}
