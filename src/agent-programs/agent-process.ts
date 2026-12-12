// Shared process-tree reaping, bounded teardown, short-command probing, and JSON/line helpers for agent programs.

import { execFile, execFileSync, type ChildProcess } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { AgentProgramUnavailable } from "./agent-program.ts";

export interface CommandOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** What one output line of the agent program says. */
export type OutputEvent =
  | { kind: "progress"; message: string }
  /** A line for the agent program's input that starts another turn of the same run, such as one that says a step was refused. */
  | { kind: "reply"; line: string }
  /**
   * "cut short": the agent program ended the run early without failing; "refused": the agent program started
   * without the expected write limit, and is stopped at once.
   */
  | { kind: "end"; outcome: "finished" | "failed" | "cut short" | "refused"; reason: string };

/** Turns one output line of the agent program into events; may keep state across lines. */
export type LineParser = (line: string) => OutputEvent[];

export const STDERR_TAIL_BYTES = 4000;
/** Codex's model catalog is about 0.8 MB, close to execFile's default limit of 1 MB. */
const SHORT_COMMAND_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
/** Far more than the whole process list prints, even with full command lines; execFile's default limit is 1 MB, which a busy machine passes. */
const PROCESS_LIST_MAX_BYTES = 256 * 1024 * 1024;
/** How long the output pipes may stay open after the process has exited, held by a process it left behind. */
export const PIPE_CLOSE_GRACE_MS = 1000;
/** How long a stop waits for the run to end after every process of it was killed. */
export const KILL_WAIT_MS = 3000;
/** Brief settle pause before the post-kill sweep that catches late-spawning or setsid-orphaned children. */
const POST_KILL_SWEEP_DELAY_MS = 40;
/** The system, locale, proxy and certificate settings, on macOS and Linux, that every agent program gets from the app. */
const SHARED_AGENT_PROGRAM_VARIABLE =
  /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|TERM|TZ|LANG|LC_.*|XDG_.*|DBUS_SESSION_BUS_ADDRESS|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|http_proxy|https_proxy|all_proxy|no_proxy|SSL_CERT_FILE|SSL_CERT_DIR|NIX_SSL_CERT_FILE|NODE_EXTRA_CA_CERTS|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE)$/;

/**
 * The app's environment without the variables an agent program has no use for, such as the credentials of other
 * services: only the shared settings and the agent program's own variables, those that one of `ownVariables` matches.
 */
export function selectAgentProgramEnv(ownVariables: readonly RegExp[], baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(baseEnv).filter(([name]) => SHARED_AGENT_PROGRAM_VARIABLE.test(name) || ownVariables.some((pattern) => pattern.test(name))),
  );
}

/** Sends `signal` to every process group leader and PID in `snapshot`; when `includeRootGroup` is false, leaves `rootPid` alone. */
export function signalSnapshot(
  rootPid: number,
  snapshot: ProcessTreeSnapshot,
  signal: NodeJS.Signals,
  includeRootGroup: boolean,
): void {
  if (includeRootGroup && rootPid > 1 && rootPid !== process.pid) killGroup(rootPid, signal);
  for (const pgid of snapshot.groupLeaders) {
    if (pgid > 1 && pgid !== process.pid && (includeRootGroup || pgid !== rootPid)) killGroup(pgid, signal);
  }
  for (const pid of snapshot.pids) {
    if (pid > 1 && pid !== process.pid && (includeRootGroup || pid !== rootPid)) signalProcess(pid, signal);
  }
}

/** Kills every process group leader and PID in `snapshot`; when `includeRootGroup` is false, leaves `rootPid` alive. */
export function killSnapshot(rootPid: number, snapshot: ProcessTreeSnapshot, includeRootGroup: boolean): void {
  signalSnapshot(rootPid, snapshot, "SIGKILL", includeRootGroup);
}

/** Kills any leftover descendant processes of `rootPid` (and subgroups they lead) without killing `rootPid` itself. */
export function killDescendants(name: string, rootPid: number): void {
  const snapshot = listDescendantSnapshot(name, rootPid);
  if (snapshot.pids.length > 0 || snapshot.groupLeaders.length > 0) {
    killSnapshot(rootPid, snapshot, false);
  }
}

/**
 * Kills `rootPid`, any already-known descendants/groups from `initialSnapshot`, and any newly discovered
 * descendants or session members, then pauses briefly and runs a post-kill SIGKILL sweep so children launched
 * with `posix_spawn(setsid=True)` or spawned during teardown cannot survive.
 */
export async function sweepAndKillProcessTree(
  rootPid: number,
  initialSnapshot: ProcessTreeSnapshot = { pids: [], groupLeaders: [] },
  options: { delayMs?: number } = {},
): Promise<void> {
  const knownPids = new Set<number>([rootPid, ...initialSnapshot.pids]);
  const knownGroups = new Set<number>([rootPid, ...initialSnapshot.groupLeaders]);
  const collectAndKill = () => {
    const fresh = snapshotProcessTree([...knownPids], [...knownPids, ...knownGroups]);
    for (const pid of fresh.pids) knownPids.add(pid);
    for (const pgid of fresh.groupLeaders) knownGroups.add(pgid);
    killSnapshot(rootPid, { pids: [...knownPids], groupLeaders: [...knownGroups] }, true);
  };
  let firstError: Error | undefined;
  try {
    collectAndKill();
  } catch (error) {
    firstError = toError(error);
    try {
      killSnapshot(rootPid, { pids: [...knownPids], groupLeaders: [...knownGroups] }, true);
    } catch {
      try {
        killGroup(rootPid, "SIGKILL");
      } catch {
        // Best-effort fallback kill of the root group.
      }
    }
  }
  const delayMs = options.delayMs ?? POST_KILL_SWEEP_DELAY_MS;
  if (delayMs > 0) await sleep(delayMs);
  try {
    collectAndKill();
  } catch (error) {
    firstError ??= toError(error);
    try {
      killSnapshot(rootPid, { pids: [...knownPids], groupLeaders: [...knownGroups] }, true);
    } catch {
      try {
        killGroup(rootPid, "SIGKILL");
      } catch {
        // Best-effort fallback kill of the root group.
      }
    }
  }
  if (firstError !== undefined) throw firstError;
}

/**
 * Stops a detached child process and every process in its OS session, process group, and descendant tree within
 * bounded time. Captures a full `ppid` + `pgid` + `sid` snapshot BEFORE closing stdin or sending SIGTERM (which
 * catches children created via `posix_spawn(setsid=True)` while still parented under the tree), sends SIGTERM to
 * every captured group and PID, waits `stopGraceMs`, and ALWAYS sends SIGKILL followed by a brief post-kill sweep
 * inside `finally` so no late-spawning or session-orphaned descendants can survive.
 * Propagates any snapshot/kill/close failure so callers never silently treat a failed teardown as clean.
 */
export async function terminateChildTree(
  name: string,
  child: ChildProcess,
  isExited: () => boolean,
  exited: Promise<void>,
  closed: Promise<void>,
  stopGraceMs: number,
  options: { gracefulStdinCloseMs?: number } = {},
): Promise<void> {
  const pid = child.pid;
  let teardownError: Error | undefined;
  if (pid !== undefined) {
    const knownPids = new Set<number>([pid]);
    const knownGroups = new Set<number>([pid]);
    const recordSnapshot = () => {
      try {
        const snap = snapshotProcessTree([...knownPids], [...knownPids, ...knownGroups]);
        for (const entry of snap.pids) knownPids.add(entry);
        for (const pgid of snap.groupLeaders) knownGroups.add(pgid);
      } catch (error) {
        teardownError ??= toError(error);
      }
    };
    try {
      recordSnapshot();
      if (!isExited() && options.gracefulStdinCloseMs !== undefined && options.gracefulStdinCloseMs > 0) {
        try {
          child.stdin?.end();
        } catch {
          // Stdin may already be closed or broken.
        }
        await settlesWithin(exited, options.gracefulStdinCloseMs);
      }
      if (!isExited()) {
        recordSnapshot();
        try {
          signalSnapshot(pid, { pids: [...knownPids], groupLeaders: [...knownGroups] }, "SIGTERM", true);
        } catch (error) {
          teardownError ??= toError(error);
        }
        await settlesWithin(exited, stopGraceMs);
      }
    } finally {
      // Guaranteed cleanup path: SIGKILL `-pid` plus every captured session/group/tree member, then wait briefly
      // and run a post-kill sweep to reap any newly spawned descendants or session orphans.
      try {
        await sweepAndKillProcessTree(pid, { pids: [...knownPids], groupLeaders: [...knownGroups] });
      } catch (error) {
        teardownError ??= toError(error);
      }
    }
  }
  if (!(await settlesWithin(closed, KILL_WAIT_MS))) {
    throw new Error(`${name} (process ${pid}) did not end within ${KILL_WAIT_MS} ms of being killed.`);
  }
  if (teardownError !== undefined) {
    throw new Error(`${name} (process ${pid}) cleanup failed: ${oneLine(teardownError.message)}`);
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
  signal?: AbortSignal,
): Promise<CommandOutput> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: SHORT_COMMAND_MAX_OUTPUT_BYTES,
        ...(env !== undefined ? { env } : {}),
        ...(signal !== undefined ? { signal } : {}),
      },
      (error, stdout, stderr) => {
        if (error === null) return resolve({ exitCode: 0, stdout, stderr });
        if (error.code === "ENOENT") return reject(new AgentProgramUnavailable(agentProgram, `not installed: ${command} was not found`, "not-installed"));
        if (error.name === "AbortError" || signal?.aborted) return reject(new Error(`${command} ${args.join(" ")} was cancelled`));
        if (error.killed) return reject(new AgentProgramUnavailable(agentProgram, `${command} ${args.join(" ")} did not answer within ${timeoutMs} ms`));
        if (typeof error.code === "number") return resolve({ exitCode: error.code, stdout, stderr });
        // Such as a file that cannot be run, a crash by a signal, or more output than the limit.
        reject(new AgentProgramUnavailable(agentProgram, `${command} ${args.join(" ")} failed: ${oneLine(error.message)}`));
      },
    );
  });
}

/** Parses one output line; a line the parser cannot read is left out, and stays in the run log. */
export function parseLineSafely(name: string, parseLine: LineParser, line: string): OutputEvent[] {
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
  if (groupId <= 1 || groupId === process.pid) return;
  try {
    process.kill(-groupId, signal);
  } catch (error) {
    // ESRCH: group is gone; EPERM: exited zombies on macOS or another user's group; EACCES: setuid/other-UID helper (e.g. bwrap) on Linux.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH" && code !== "EPERM" && code !== "EACCES") throw error;
  }
}

export function signalProcess(pid: number, signal: NodeJS.Signals): void {
  if (pid <= 1 || pid === process.pid) return;
  try {
    process.kill(pid, signal);
  } catch (error) {
    // ESRCH: process is gone; EPERM: unreaped zombie or not ours; EACCES: setuid/other-UID helper (e.g. bwrap) on Linux.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH" && code !== "EPERM" && code !== "EACCES") throw error;
  }
}

export function killProcess(pid: number): void {
  signalProcess(pid, "SIGKILL");
}

export interface ProcessTreeSnapshot {
  pids: number[];
  /** Distinct process group IDs belonging to captured processes (excluding our own process group), so `-pgid` stops whole subgroups. */
  groupLeaders: number[];
}

/**
 * The descendants and OS-session members of a detached root process and any subgroups they lead; empty when `ps`
 * cannot be started, such as at the user's limit of processes, so that an inline refusal check cannot crash the server.
 */
export function listDescendantSnapshot(name: string, pid: number): ProcessTreeSnapshot {
  try {
    const snapshot = snapshotProcessTree([pid], [pid]);
    return {
      pids: snapshot.pids.filter((entry) => entry !== pid),
      groupLeaders: snapshot.groupLeaders.filter((entry) => entry !== pid),
    };
  } catch (error) {
    console.error(`The processes of ${name} could not be listed:`, error);
    return { pids: [], groupLeaders: [] };
  }
}

/** Reads the whole process list: `ps -A` with `psOptions`, such as `["-o", "pid=,ppid="]`. */
export function readProcessList(psOptions: readonly string[]): string {
  return execFileSync("ps", ["-A", ...psOptions], { encoding: "utf8", maxBuffer: PROCESS_LIST_MAX_BYTES });
}

/** readProcessList without blocking the event loop while `ps` runs. */
export async function readProcessListWithoutBlocking(psOptions: readonly string[]): Promise<string> {
  return (await promisify(execFile)("ps", ["-A", ...psOptions], { encoding: "utf8", maxBuffer: PROCESS_LIST_MAX_BYTES })).stdout;
}

/** The `ps -A -o` columns that snapshotProcessTree reads on `platform`, for a caller that reads the process list itself. */
export function choosePsFormat(platform: NodeJS.Platform): string {
  return platform === "linux" ? "pid=,ppid=,pgid=,sid=,uid=" : "pid=,ppid=,pgid=,uid=";
}

/**
 * Finds the root process(es), every process sharing any of their process groups (`pgid`), every process in any
 * specified detached OS session (`sessionIds`, e.g. a detached child that called `setpgrp(0, 0)` without `setsid`
 * and survived a root crash), and all of their descendants via `ppid`, plus every distinct process group ID
 * among them (excluding our own server's process group and session).
 */
export function snapshotProcessTree(
  rootPids: readonly number[],
  sessionIds: readonly number[] = [],
  options: {
    platform?: NodeJS.Platform;
    ownPid?: number;
    ownUid?: number;
    readPsOutput?: (format: string) => string;
  } = {},
): ProcessTreeSnapshot {
  const platform = options.platform ?? process.platform;
  const ownPid = options.ownPid ?? process.pid;
  const ownUid = options.ownUid ?? (typeof process.getuid === "function" ? process.getuid() : undefined);
  const readPsOutput = options.readPsOutput ?? ((format: string) => readProcessList(["-o", format]));
  const isLinux = platform === "linux";

  const children = new Map<number, number[]>();
  const membersByPgid = new Map<number, number[]>();
  const membersBySid = new Map<number, number[]>();
  const pgidByPid = new Map<number, number>();
  const sidByPid = new Map<number, number>();
  const uidByPid = new Map<number, number>();

  const psFormat = choosePsFormat(platform);
  const expectedColumns = isLinux ? 5 : 4;
  for (const row of readPsOutput(psFormat).trim().split("\n")) {
    const parts = row.trim().split(/\s+/);
    if (parts.length < expectedColumns) continue;
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    const pgid = Number(parts[2]);
    const sid = isLinux ? Number(parts[3]) : undefined;
    const uid = Number(parts[isLinux ? 4 : 3]);
    if (
      !Number.isInteger(pid) ||
      !Number.isInteger(ppid) ||
      !Number.isInteger(pgid) ||
      !Number.isInteger(uid) ||
      (sid !== undefined && !Number.isInteger(sid))
    ) {
      continue;
    }
    // Skip other-UID processes (such as setuid bwrap helpers on Linux) so we never target their PIDs or groups.
    if (isLinux && ownUid !== undefined && uid !== ownUid) continue;
    pgidByPid.set(pid, pgid);
    uidByPid.set(pid, uid);
    const childList = children.get(ppid);
    if (childList === undefined) children.set(ppid, [pid]);
    else childList.push(pid);
    const groupList = membersByPgid.get(pgid);
    if (groupList === undefined) membersByPgid.set(pgid, [pid]);
    else groupList.push(pid);
    if (sid !== undefined) {
      sidByPid.set(pid, sid);
      const sessionList = membersBySid.get(sid);
      if (sessionList === undefined) membersBySid.set(sid, [pid]);
      else sessionList.push(pid);
    }
  }

  const ownPgid = pgidByPid.get(ownPid);
  const ownSid = sidByPid.get(ownPid);
  const seen = new Set<number>();
  const pids: number[] = [];
  const seenPgids = new Set<number>();
  const enqueuePid = (pid: number) => {
    if (pid <= 1 || pid === ownPid || seen.has(pid)) return;
    seen.add(pid);
    pids.push(pid);
  };
  const enqueueGroup = (pgid: number) => {
    if (pgid <= 1 || pgid === ownPid || pgid === ownPgid || seenPgids.has(pgid)) return;
    seenPgids.add(pgid);
    for (const member of membersByPgid.get(pgid) ?? []) enqueuePid(member);
  };

  for (const rootPid of rootPids) {
    enqueuePid(rootPid);
    // Detached child roots lead their own process group (pgid === rootPid); walk the group even if rootPid already exited.
    enqueueGroup(rootPid);
    const livePgid = pgidByPid.get(rootPid);
    if (livePgid !== undefined) enqueueGroup(livePgid);
  }

  // Cover surviving children in separate process groups inside a detached root's OS session (e.g. `setpgrp(0, 0)` without `setsid`).
  if (sessionIds.length > 0) {
    if (isLinux) {
      for (const targetSid of sessionIds) {
        if (targetSid <= 0 || targetSid === ownPid || targetSid === ownSid) continue;
        for (const member of membersBySid.get(targetSid) ?? []) {
          enqueuePid(member);
          const memberPgid = pgidByPid.get(member);
          if (memberPgid !== undefined) enqueueGroup(memberPgid);
        }
      }
    } else if (platform === "darwin" && ownUid !== undefined) {
      const candidates: number[] = [];
      for (const [pid, uid] of uidByPid.entries()) {
        if (uid === ownUid && pid !== ownPid && !seen.has(pid)) candidates.push(pid);
      }
      for (const member of findMacOsSessionMembers(sessionIds, candidates)) {
        enqueuePid(member);
        const memberPgid = pgidByPid.get(member);
        if (memberPgid !== undefined) enqueueGroup(memberPgid);
      }
    }
  }

  for (let index = 0; index < pids.length; index++) {
    const current = pids[index]!;
    for (const childPid of children.get(current) ?? []) {
      enqueuePid(childPid);
      const childPgid = pgidByPid.get(childPid);
      if (childPgid !== undefined) enqueueGroup(childPgid);
    }
  }

  const groupLeadersSet = new Set<number>();
  for (const pid of pids) {
    const pgid = pgidByPid.get(pid);
    if (pgid !== undefined && pgid > 0 && pgid !== ownPid && pgid !== ownPgid) {
      groupLeadersSet.add(pgid);
    }
  }
  return { pids, groupLeaders: [...groupLeadersSet] };
}

/**
 * macOS `ps` redacts kernel session pointers (`sess=0`), so we resolve `Process.getsid(pid)` for candidate
 * user-owned PIDs via built-in `/usr/bin/ruby`. Excludes our own OS session automatically.
 */
function findMacOsSessionMembers(sessionIds: readonly number[], candidatePids: readonly number[]): number[] {
  const validTargets = [...new Set(sessionIds.filter((sid) => Number.isInteger(sid) && sid > 0 && sid !== process.pid))];
  if (validTargets.length === 0 || candidatePids.length === 0) return [];
  try {
    const output = execFileSync(
      "/usr/bin/ruby",
      [
        "-e",
        'own = Process.getsid(Process.pid); targets = ARGV.shift.split(",").map(&:to_i).reject { |s| s <= 0 || s == own }; exit 0 if targets.empty?; ARGV.each { |s| p = s.to_i; begin; puts p if targets.include?(Process.getsid(p)); rescue Errno::ESRCH, Errno::EPERM; end }',
        validTargets.join(","),
        ...candidatePids.map(String),
      ],
      { encoding: "utf8", timeout: 2000 },
    );
    return output
      .trim()
      .split("\n")
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    // Graceful fallback if /usr/bin/ruby is absent or busy; ps-based pgid/ppid walking still runs.
    return [];
  }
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

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
