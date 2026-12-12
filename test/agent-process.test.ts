// Unit tests for process-tree signaling, Linux UID filtering, and non-throwing refusal kills.

import assert from "node:assert/strict";
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { killGroup, readProcessList, readProcessListWithoutBlocking, signalProcess, snapshotProcessTree } from "../src/agent-programs/agent-process.ts";
import { ClaudeCodeConnection } from "../src/agent-programs/claude-code.ts";
import { WarmAgentProcess } from "../src/agent-programs/warm-session.ts";

const STAND_IN_CLAUDE = fileURLToPath(new URL("stand-in-claude.ts", import.meta.url));

function errnoError(code: string): NodeJS.ErrnoException {
  const error = new Error(`kill ${code}`) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

test("killGroup and signalProcess ignore EACCES, EPERM, and ESRCH without throwing, while rethrowing unexpected errors", (t) => {
  for (const code of ["EACCES", "EPERM", "ESRCH"]) {
    const calls: [number, string | number | undefined][] = [];
    const killMock = t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
      calls.push([pid, signal]);
      throw errnoError(code);
    });
    try {
      assert.doesNotThrow(() => killGroup(42424, "SIGKILL"));
      assert.doesNotThrow(() => signalProcess(42424, "SIGKILL"));
      assert.deepEqual(calls, [
        [-42424, "SIGKILL"],
        [42424, "SIGKILL"],
      ]);
    } finally {
      killMock.mock.restore();
    }
  }

  const einvalMock = t.mock.method(process, "kill", () => {
    throw errnoError("EINVAL");
  });
  try {
    assert.throws(() => killGroup(42424, "SIGKILL"), /kill EINVAL/);
    assert.throws(() => signalProcess(42424, "SIGKILL"), /kill EINVAL/);
  } finally {
    einvalMock.mock.restore();
  }
});

test("the process list is read whole when it prints more than execFile's default limit of 1 MB, as on a busy machine", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "deep-dive-ps-"));
  const originalPath = process.env.PATH;
  t.after(async () => {
    process.env.PATH = originalPath;
    await rm(folder, { recursive: true, force: true });
  });
  // A ps that prints 2 MiB of command lines.
  await writeFile(path.join(folder, "ps"), "#!/bin/sh\nhead -c 2097152 /dev/zero | tr '\\0' x\n");
  await chmod(path.join(folder, "ps"), 0o755);
  process.env.PATH = `${folder}${path.delimiter}${originalPath}`;
  assert.equal(readProcessList(["-ww", "-o", "command="]).length, 2097152);
  assert.equal((await readProcessListWithoutBlocking(["-o", "pid="])).length, 2097152);
});

test("snapshotProcessTree on Linux includes uid= and skips other-UID processes and their process groups", () => {
  let capturedFormat = "";
  const psRows = [
    // pid ppid pgid sid uid
    "100 1 100 100 1000", // server itself
    "200 100 200 200 1000", // detached agent root
    "201 200 201 200 0", // setuid bwrap helper (UID 0, own pgid 201)
    "202 201 202 200 1000", // sandboxed child dropped back to user UID in same session
    "203 200 200 200 1000", // direct user child
    "300 1 300 300 0", // unrelated root process
  ].join("\n");

  const snapshot = snapshotProcessTree([200], [200], {
    platform: "linux",
    ownPid: 100,
    ownUid: 1000,
    readPsOutput: (format) => {
      capturedFormat = format;
      return psRows;
    },
  });

  assert.equal(capturedFormat, "pid=,ppid=,pgid=,sid=,uid=");
  assert.deepEqual([...snapshot.pids].sort((a, b) => a - b), [200, 202, 203]);
  assert.deepEqual([...snapshot.groupLeaders].sort((a, b) => a - b), [200, 202]);
  assert.ok(!snapshot.pids.includes(201), "other-UID helper PID must be excluded");
  assert.ok(!snapshot.groupLeaders.includes(201), "other-UID helper PGID must be excluded");
});

test("WarmAgentProcess.killImmediately() never throws synchronously when signaling fails and records exitCleanupError", async (t) => {
  const proc = new WarmAgentProcess("TestAgent", process.execPath, ["-e", "setInterval(() => {}, 1000)"], tmpdir(), process.env, 200);
  try {
    assert.ok(proc.pid !== undefined);
    const killMock = t.mock.method(process, "kill", () => {
      throw errnoError("EINVAL");
    });
    try {
      assert.doesNotThrow(() => proc.killImmediately());
      assert.match(proc.exitCleanupError?.message ?? "", /kill EINVAL/);
    } finally {
      killMock.mock.restore();
    }
  } finally {
    await proc.close({ gracefulStdinCloseMs: 0 });
  }
});

test("refusal inside readline line listener never throws synchronously even if killImmediately hits an unexpected kill error", async (t) => {
  const boardFolder = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-refusal-safe-")));
  const packageCacheFolder = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-refusal-cache-")));
  const connection = new ClaudeCodeConnection(STAND_IN_CLAUDE, { stopGraceMs: 200 });
  const realKill = process.kill.bind(process);
  let injectedFailure = false;
  const killMock = t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
    if (!injectedFailure && signal === "SIGKILL") {
      injectedFailure = true;
      throw errnoError("EINVAL");
    }
    return realKill(pid, signal);
  });
  try {
    const run = connection.startRun(
      {
        boardFolder,
        instruction: "sandbox-undefined",
        model: "sonnet",
        effort: "medium",
        runLogFile: path.join(boardFolder, "run.jsonl"),
        packageCacheFolder,
        pythonsFolder: path.join(boardFolder, "pythons"),
        uvPath: path.join(boardFolder, "uv"),
      },
      () => {},
    );
    await assert.rejects(
      run.done,
      /Claude Code did not report its sandbox status \(sandbox_enabled is undefined\), so the run was refused\./,
    );
    assert.equal(injectedFailure, true, "injected kill error should have been exercised on refusal");
  } finally {
    killMock.mock.restore();
    await connection.close();
    await rm(boardFolder, { recursive: true, force: true });
    await rm(packageCacheFolder, { recursive: true, force: true });
  }
});
