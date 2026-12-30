// Tests of the connection to Claude Code, with a stand-in program that prints the lines Claude Code
// prints: how its output becomes progress and the end of a run, refusal, hot-spare lifecycle, and stop.

import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AgentRun, RunRequest } from "../src/agent-programs/agent-program.ts";
import { ClaudeCodeConnection } from "../src/agent-programs/claude-code.ts";
import {
  assertEnvironmentNames,
  countProcessesRunning,
  UNRELATED_VARIABLE,
  waitUntilGone,
  waitUntilRunning,
  withAppEnvironment,
  writeStandInVariant,
} from "./stand-in-helpers.ts";

const STAND_IN = fileURLToPath(new URL("stand-in-claude.ts", import.meta.url));
// Short, so that a stop of a stand-in that ignores SIGTERM does not wait long.
const STOP_GRACE_MS = 200;
/** A stop must end within this time: the grace time, the kill, and the wait for the output pipes to close. */
const STOP_BOUND_MS = STOP_GRACE_MS + 4500;

let boardFolder: string;
/** Stands in for the app's package cache folder, outside the board folder. */
let packageCacheFolder: string;
let progress: string[];
let runs: AgentRun[];
const connection = new ClaudeCodeConnection(STAND_IN, { stopGraceMs: STOP_GRACE_MS });

beforeEach(async () => {
  boardFolder = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-claude-code-")));
  packageCacheFolder = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-package-cache-")));
  progress = [];
  runs = [];
});

afterEach(async () => {
  // A failed assertion must not leave a stand-in that ignores SIGTERM running, nor leave hot spares alive.
  await Promise.all(runs.map((run) => run.stop()));
  await connection.close();
  await rm(boardFolder, { recursive: true, force: true });
  await rm(packageCacheFolder, { recursive: true, force: true });
});

function startRun(instruction: string, request: Partial<RunRequest> = {}): AgentRun {
  const run = connection.startRun(
    {
      boardFolder,
      instruction,
      model: "sonnet",
      effort: "medium",
      runLogFile: path.join(boardFolder, "run.jsonl"),
      packageCacheFolder,
      pythonsFolder: path.join(boardFolder, "pythons"),
      uvPath: path.join(boardFolder, "uv"),
      ...request,
    },
    (message) => progress.push(message),
  );
  runs.push(run);
  return run;
}

async function readCall(): Promise<{ args: string[]; temporaryFolder: string; pid: number; turnCount: number; instruction: string; environmentNames: string[] }> {
  return JSON.parse(await readFile(path.join(boardFolder, "stand-in-call.json"), "utf8"));
}

async function readTurns(folder = boardFolder): Promise<{ pid: number; turnCount: number; instruction: string }[]> {
  const raw = await readFile(path.join(folder, "stand-in-turns.jsonl"), "utf8");
  return raw.trim().split("\n").map((line) => JSON.parse(line));
}

async function waitForSpares(expectedCount: number, folder = boardFolder): Promise<{ pid: number; args: string[] }[]> {
  for (let attempt = 0; attempt < 150; attempt++) {
    try {
      const raw = await readFile(path.join(folder, "stand-in-spares.jsonl"), "utf8");
      const rows = raw.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { pid: number; args: string[] });
      if (rows.length >= expectedCount) return rows;
    } catch {
      // Not written yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Expected at least ${expectedCount} hot-spare entries in ${folder}`);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("the models, with Claude Code's own names for them, and their effort levels come from Claude Code's answer to the initialize request", async () => {
  assert.deepEqual(await connection.listModels(), [
    { name: "sonnet", displayName: "Sonnet 5.5", efforts: ["low", "medium", "high"] },
    { name: "old-model", displayName: "Old model", efforts: [] },
  ]);
});

test("Claude Code that is not signed in is reported as unavailable, with the reason", async () => {
  const signedOut = new ClaudeCodeConnection(await writeStandInVariant(boardFolder, STAND_IN, "signed-out"));
  await assert.rejects(signedOut.listModels(), {
    reason: "not signed in: sign in to Claude Code to use it here",
    message: "Claude Code is unavailable: not signed in: sign in to Claude Code to use it here",
  });
});

test("Claude Code that is not installed is reported as unavailable, with the reason", async () => {
  const missing = new ClaudeCodeConnection(path.join(boardFolder, "no-claude"));
  const reason = `not installed: ${path.join(boardFolder, "no-claude")} was not found`;
  await assert.rejects(missing.listModels(), { reason, message: `Claude Code is unavailable: ${reason}` });
});

test("a run starts a fresh session limited to the board folder, reports progress, keeps the output in the run log, and finishes", async () => {
  await startRun("finish").done;
  assert.deepEqual(progress, ["Claude Code started with claude-stand-in", "Reading the sources.", "Writing cards/table-1.html"]);
  const { args, temporaryFolder } = await readCall();
  const valueOf = (flag: string) => args[args.indexOf(flag) + 1];
  // A fresh session that is not saved, without the user's own setup.
  assert.ok(args.includes("--no-session-persistence") && !args.includes("--resume") && !args.includes("--continue"));
  assert.ok(args.includes("--safe-mode"));
  assert.equal(valueOf("--setting-sources"), "");
  assert.deepEqual([valueOf("--model"), valueOf("--effort")], ["sonnet", "medium"]);
  // Built-in tools only, edits in the folder accepted, nothing asks, shell and web without asking.
  assert.equal(valueOf("--tools"), "Bash,Read,Write,Edit,NotebookEdit,Glob,Grep,WebFetch,WebSearch,Task");
  assert.equal(valueOf("--permission-mode"), "acceptEdits");
  assert.equal(valueOf("--permission-prompts"), "none");
  assert.equal(valueOf("--allowedTools"), "Bash,WebFetch,WebSearch");
  // The sandbox limits the shell's writes to the folder and the package cache folder, with the web open and no way out of the sandbox.
  const settings = JSON.parse(valueOf("--settings")!);
  assert.deepEqual(
    { ...settings.sandbox, filesystem: undefined },
    { enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false, network: { allowedDomains: ["*"] }, filesystem: undefined },
  );
  const closed = [path.join(process.env.HOME!, ".claude"), path.join(process.env.HOME!, ".npm", "_logs")];
  assert.deepEqual(settings.sandbox.filesystem, { allowWrite: [packageCacheFolder], denyWrite: closed });
  assert.deepEqual(settings.permissions.deny, closed.map((folder) => `Edit(/${folder}/**)`));
  assert.deepEqual(settings.pluginConfigs, { "agents-md@builtin": { options: { instructionFiles: "managed-only" } } });
  assert.equal(temporaryFolder, path.join(boardFolder, ".claude-tmp"));
  assert.equal(valueOf("--input-format"), "stream-json");
  assert.equal(valueOf("--output-format"), "stream-json");
  assert.equal((await readCall()).instruction, "finish");
  const runLog = await readFile(path.join(boardFolder, "run.jsonl"), "utf8");
  assert.match(runLog, /"type":"result"/);
  assert.match(runLog, /a line that is not JSON/);
});

test("Claude Code reports concise subagent progress for Task tool calls instead of raw JSON", async () => {
  await startRun("subagents").done;
  assert.deepEqual(progress, [
    "Claude Code started with claude-stand-in",
    "Running subagent: Extract Figure 2 panels",
    "Running subagent: Compare methods across papers",
    "Running subagent",
  ]);
});

test("a run with a model that has no effort level is started without one", async () => {
  await startRun("finish", { model: "old-model", effort: undefined }).done;
  const { args } = await readCall();
  assert.equal(args[args.indexOf("--model") + 1], "old-model");
  assert.ok(!args.includes("--effort"));
});

const failedRuns: [string, string][] = [
  ["error", "Claude Code reported an error (error_during_execution): usage limit reached"],
  ["no-end", "Claude Code ended without reporting how the run ended (exit code 1, signal null): stand-in crashed"],
  ["sandbox-off", "Claude Code did not report its sandbox as on (sandbox_enabled is false), so the run was refused."],
  [
    "sandbox-undefined",
    "Claude Code did not report its sandbox status (sandbox_enabled is undefined), so the run was refused. Older Claude Code versions omit sandbox_enabled — update Claude Code, and on Linux ensure bubblewrap and socat are installed.",
  ],
  ["work-before-init", "Claude Code worked before it reported its sandbox as on, so the run was refused."],
];
for (const [scenario, message] of failedRuns) {
  test(`a run that ends with "${scenario}" fails with the reason, and a refused one is killed at once`, async () => {
    const startedAt = Date.now();
    await assert.rejects(startRun(scenario).done, { message });
    // The sandbox-off stand-in would run for good if it were not killed.
    assert.ok(Date.now() - startedAt < STOP_BOUND_MS);
  });
}

test("a run that finishes leaves no command running that the agent program left in its process group", async () => {
  const marker = String(7000 + (process.pid % 1000));
  await startRun(`leave-behind ${marker}`).done;
  assert.equal(await waitUntilGone(`sleep ${marker}`), 0);
});

test("reparented backgrounded child is killed on normal finish, on close(), and on mid-turn crash", async () => {
  const finishMarker = String(7100 + (process.pid % 300));
  await startRun(`reparented-finish ${finishMarker}`).done;
  assert.equal(await waitUntilGone(`sleep ${finishMarker}`), 0);

  const crashMarker = String(7400 + (process.pid % 300));
  await assert.rejects(startRun(`reparented-crash ${crashMarker}`).done, /ended without reporting how the run ended/);
  assert.equal(await waitUntilGone(`sleep ${crashMarker}`), 0);

  const closeMarker = String(7700 + (process.pid % 300));
  const hungRun = startRun(`reparented-hang ${closeMarker}`);
  await waitUntilRunning(`sleep ${closeMarker}`, hungRun);
  await connection.close();
  await assert.rejects(hungRun.done, /ended without reporting how the run ended/);
  assert.equal(await waitUntilGone(`sleep ${closeMarker}`), 0);
});

test("Stop kills an agent program that ignores SIGTERM and the command it started in a process group of its own, in bounded time", async () => {
  const marker = String(5000 + (process.pid % 1000));
  const run = startRun(`ignore-stop ${marker}`);
  await waitUntilRunning(`sleep ${marker}`, run);

  const stopStartedAt = Date.now();
  await run.stop();
  assert.ok(Date.now() - stopStartedAt < STOP_BOUND_MS, `the stop took ${Date.now() - stopStartedAt} ms`);
  await run.done;
  assert.equal(await waitUntilGone(`sleep ${marker}`), 0);
  // A second stop, after the end, changes nothing.
  await run.stop();
});

test("Stop right after the start leaves no agent program running", async () => {
  const marker = String(6000 + (process.pid % 1000));
  const run = startRun(`ignore-stop ${marker}`);
  await run.stop();
  await run.done;
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(countProcessesRunning(`sleep ${marker}`), 0);
});

test("Stop after a run has finished keeps its end", async () => {
  const run = startRun("finish");
  await run.done;
  await run.stop();
  await run.done;
});

test("Stop kills a stubborn multi-process tree whose detached child group spawns grandchildren", async () => {
  const marker = String(6500 + (process.pid % 500));
  const run = startRun(`ignore-stop-tree ${marker}`);
  await waitUntilRunning(`sleep ${marker}`, run);
  const stopStartedAt = Date.now();
  await run.stop();
  assert.ok(Date.now() - stopStartedAt < STOP_BOUND_MS, `the stop took ${Date.now() - stopStartedAt} ms`);
  await run.done;
  assert.equal(await waitUntilGone(`sleep ${marker}`), 0);
});

test("sandbox_required_unavailable startup failure (e.g. missing socat on Linux) refuses the run and strips the unsandboxed suggestion", async () => {
  await assert.rejects(startRun("sandbox-unavailable").done, (error: Error) => {
    assert.match(error.message, /^Claude Code could not start its sandbox: .*socat not installed/);
    assert.doesNotMatch(error.message, /failIfUnavailable=false/i);
    if (process.platform === "linux") {
      assert.match(error.message, /sudo apt install bubblewrap socat/);
    }
    return true;
  });
});

test("hot-spare single-run lifecycle pre-warms an idle Claude Code spare after turn 1, claims it for a fresh turn 2, and kills each process after its run", async () => {
  await startRun("finish", { runLogFile: path.join(boardFolder, "turn1.jsonl") }).done;
  const sparesAfterTurn1 = await waitForSpares(2);
  const turn1Pid = sparesAfterTurn1[0]!.pid;
  const prewarmedSparePid = sparesAfterTurn1[1]!.pid;
  assert.notEqual(prewarmedSparePid, turn1Pid);
  assert.equal(isPidAlive(turn1Pid), false);
  assert.equal(isPidAlive(prewarmedSparePid), true);

  await startRun("finish", { runLogFile: path.join(boardFolder, "turn2.jsonl") }).done;
  const turns = await readTurns();
  assert.equal(turns.length, 2);
  assert.equal(turns[0]!.pid, turn1Pid);
  assert.equal(turns[1]!.pid, prewarmedSparePid);
  // Every run gets a 100% fresh conversation (turnCount === 1).
  assert.equal(turns[0]!.turnCount, 1);
  assert.equal(turns[1]!.turnCount, 1);
  assert.equal(isPidAlive(prewarmedSparePid), false);

  const sparesAfterTurn2 = await waitForSpares(3);
  assert.equal(isPidAlive(sparesAfterTurn2[2]!.pid), true);
  assert.match(await readFile(path.join(boardFolder, "turn1.jsonl"), "utf8"), /"type":"result"/);
  assert.match(await readFile(path.join(boardFolder, "turn2.jsonl"), "utf8"), /"type":"result"/);
});

test("a run and the spare pre-started after it get the app's system, proxy and Claude Code settings, but no unrelated variable and no cloud credentials that Claude Code is not set to use", async () => {
  const environments = await withAppEnvironment(
    { [UNRELATED_VARIABLE]: "unrelated", HTTPS_PROXY: "http://proxy.invalid:3128", ANTHROPIC_BASE_URL: "https://anthropic.invalid", AWS_SECRET_ACCESS_KEY: "invented" },
    async () => {
      await startRun("finish").done;
      const first = await readCall();
      const spares = await waitForSpares(2);
      await startRun("finish").done;
      const second = await readCall();
      assert.equal(second.pid, spares[1]!.pid);
      return [first.environmentNames, second.environmentNames];
    },
  );
  for (const names of environments) {
    assertEnvironmentNames(names, ["PATH", "HOME", "HTTPS_PROXY", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_TMPDIR"], [UNRELATED_VARIABLE, "AWS_SECRET_ACCESS_KEY"]);
  }
});

test("a run of Claude Code that is set to use Amazon Bedrock gets the app's AWS settings", async () => {
  await withAppEnvironment({ CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "us-east-1", AWS_PROFILE: "invented" }, () => startRun("finish").done);
  assertEnvironmentNames((await readCall()).environmentNames, ["CLAUDE_CODE_USE_BEDROCK", "AWS_REGION", "AWS_PROFILE"], []);
});

test("a run with an extra writable folder lets Claude Code's own file tools write there, as its shell may", async () => {
  const extraFolder = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-staging-")));
  try {
    await startRun("finish", { extraWritableFolders: [extraFolder] }).done;
    const { args } = await readCall();
    const settings = JSON.parse(args[args.indexOf("--settings") + 1]!);
    assert.ok(settings.sandbox.filesystem.allowWrite.includes(extraFolder));
    assert.deepEqual(settings.permissions.allow, [`Edit(/${extraFolder}/**)`]);
  } finally {
    await rm(extraFolder, { recursive: true, force: true });
  }
});

test("a spare Claude Code session pre-started after a run with an extra writable folder does not get that folder, and a run with another one takes no spare", async () => {
  const firstFolder = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-candidates-a-")));
  const secondFolder = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-candidates-b-")));
  try {
    await startRun("finish", { extraWritableFolders: [firstFolder] }).done;
    const spares = await waitForSpares(2);
    assert.ok(spares[0]!.args.join(" ").includes(firstFolder));
    assert.ok(!spares[1]!.args.join(" ").includes(firstFolder));
    // A run without an extra folder takes the spare.
    await startRun("finish").done;
    assert.equal((await readTurns())[1]!.pid, spares[1]!.pid);
    // A run with another extra folder takes no spare, and gets only its own folder.
    const sparePid = (await waitForSpares(3))[2]!.pid;
    await startRun("finish", { extraWritableFolders: [secondFolder] }).done;
    const lastRun = (await waitForSpares(4))[3]!;
    assert.notEqual((await readTurns())[2]!.pid, sparePid);
    assert.equal((await readTurns())[2]!.pid, lastRun.pid);
    assert.ok(lastRun.args.join(" ").includes(secondFolder));
    assert.ok(!lastRun.args.join(" ").includes(firstFolder));
  } finally {
    await rm(firstFolder, { recursive: true, force: true });
    await rm(secondFolder, { recursive: true, force: true });
  }
});

test("switching model or effort kills the idle Claude Code hot spare and starts a fresh process", async () => {
  await startRun("finish", { model: "sonnet", effort: "medium" }).done;
  const spare1Pid = (await waitForSpares(2))[1]!.pid;
  assert.equal(isPidAlive(spare1Pid), true);

  await startRun("finish", { model: "sonnet", effort: "high" }).done;
  assert.equal(isPidAlive(spare1Pid), false);
  const turnsAfterEffort = await readTurns();
  assert.notEqual(turnsAfterEffort[1]!.pid, spare1Pid);
  const spare2Pid = (await waitForSpares(4))[3]!.pid;
  assert.equal(isPidAlive(spare2Pid), true);

  await startRun("finish", { model: "old-model", effort: undefined }).done;
  assert.equal(isPidAlive(spare2Pid), false);
  const turnsAfterModel = await readTurns();
  assert.notEqual(turnsAfterModel[2]!.pid, spare2Pid);
});

test("hot-spare Claude Code recovers cleanly after Stop, idle spare crash, and mid-turn crash", async () => {
  const marker = String(5100 + (process.pid % 500));
  const stoppedRun = startRun(`ignore-stop ${marker}`);
  await waitUntilRunning(`sleep ${marker}`, stoppedRun);
  await stoppedRun.stop();
  await stoppedRun.done;
  assert.equal(await waitUntilGone(`sleep ${marker}`), 0);

  // Recovers after Stop and pre-warms a fresh hot spare.
  await startRun("finish").done;
  const sparePid = (await waitForSpares(3)).at(-1)!.pid;
  assert.equal(isPidAlive(sparePid), true);

  // Crash the idle hot spare between runs -> next run spawns fresh cleanly.
  process.kill(sparePid, "SIGKILL");
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(isPidAlive(sparePid), false);

  await startRun("finish").done;
  const turnsAfterCrash = await readTurns();
  assert.notEqual(turnsAfterCrash.at(-1)!.pid, sparePid);

  // Mid-turn crash retires process without leaving a broken spare, and next turn recovers.
  await assert.rejects(startRun("no-end").done, /ended without reporting how the run ended/);
  await startRun("finish").done;
  assert.equal((await readTurns()).at(-1)!.turnCount, 1);
});

test("close() tears down idle Claude Code hot spares across all boards and rejects a start interrupted mid-teardown", async () => {
  const board2 = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-claude-code-2-")));
  try {
    await startRun("finish").done;
    await startRun("finish", { boardFolder: board2, runLogFile: path.join(board2, "run.jsonl") }).done;
    const spare1Pid = (await waitForSpares(2, boardFolder))[1]!.pid;
    const spare2Pid = (await waitForSpares(2, board2))[1]!.pid;
    assert.notEqual(spare1Pid, spare2Pid);
    assert.equal(isPidAlive(spare1Pid), true);
    assert.equal(isPidAlive(spare2Pid), true);

    // Trigger a mismatched-config start (tearing down spare1) and concurrently call close(): startRun must reject, not silently resolve!
    const interruptedStart = startRun("finish", { model: "sonnet", effort: "high" });
    const rejected = assert.rejects(interruptedStart.done, /session was closed before the run could start/);
    const closedAt = Date.now();
    await connection.close();
    assert.ok(Date.now() - closedAt < STOP_BOUND_MS);
    await rejected;
    assert.equal(isPidAlive(spare1Pid), false);
    assert.equal(isPidAlive(spare2Pid), false);
  } finally {
    await rm(board2, { recursive: true, force: true });
  }
});

test("mid-turn crash kills a surviving child in a separate process group inside the same OS session", async () => {
  const marker = String(7900 + (process.pid % 200));
  await assert.rejects(startRun(`subgroup-crash ${marker}`).done, /ended without reporting how the run ended/);
  assert.equal(await waitUntilGone(`sleep ${marker}`), 0);
});

test("prompt delivery failure (child closes stdin immediately while staying alive) rejects promptly and kills the child", async () => {
  const marker = String(7850 + (process.pid % 150));
  const script = path.join(boardFolder, "close-stdin-early.sh");
  // Close stdin immediately (causing EPIPE on write) while keeping the child process alive forever unless killed.
  await writeFile(script, `#!/bin/sh\nexec 0<&-\nexec sleep ${marker}\n`, { mode: 0o755 });
  await chmod(script, 0o755);
  const broken = new ClaudeCodeConnection(script, { stopGraceMs: STOP_GRACE_MS });
  try {
    const startedAt = Date.now();
    // Write a large instruction (~256 KB) so the pipe write is guaranteed to hit EPIPE even if the OS pipe buffer would absorb a tiny line before fd 0 closes.
    const run = broken.startRun(
      {
        boardFolder,
        instruction: "x".repeat(256 * 1024),
        model: "sonnet",
        effort: "medium",
        runLogFile: path.join(boardFolder, "epipe.jsonl"),
        packageCacheFolder,
        pythonsFolder: path.join(boardFolder, "pythons"),
        uvPath: path.join(boardFolder, "uv"),
      },
      () => {},
    );
    await assert.rejects(run.done, /could not receive the run instruction/);
    assert.ok(Date.now() - startedAt < STOP_BOUND_MS, `prompt delivery failure took ${Date.now() - startedAt} ms`);
    assert.equal(await waitUntilGone(`sleep ${marker}`), 0);
  } finally {
    await broken.close();
  }
});

test("Stop called during post-turn teardown suppresses pre-warming the next hot spare", async () => {
  const run = startRun("slow-teardown-finish");
  // Wait until the turn has emitted progress & result (teardown is now in flight waiting STOP_GRACE_MS).
  for (let i = 0; i < 100 && !progress.includes("Finishing slowly."); i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await new Promise((resolve) => setTimeout(resolve, 30));
  await run.stop();
  await run.done;
  await new Promise((resolve) => setTimeout(resolve, 150));
  const spares = (await readFile(path.join(boardFolder, "stand-in-spares.jsonl"), "utf8")).trim().split("\n").filter(Boolean);
  assert.equal(spares.length, 1, "Stop during teardown must not pre-warm a next hot spare");
});

test("listModels spawns a detached process group and kills grandchildren on timeout so none are orphaned", async () => {
  const marker = String(7600 + (process.pid % 200));
  const script = path.join(boardFolder, "hanging-claude-models.sh");
  await writeFile(
    script,
    [
      "#!/bin/sh",
      'if [ "$1" = "auth" ] && [ "$2" = "status" ]; then',
      '  printf \'{"loggedIn":true}\\n\'',
      "  exit 0",
      "fi",
      `sleep ${marker} </dev/null >/dev/null 2>&1 &`,
      "wait",
    ].join("\n") + "\n",
    { mode: 0o755 },
  );
  await chmod(script, 0o755);
  const slow = new ClaudeCodeConnection(script, { stopGraceMs: STOP_GRACE_MS, listModelsTimeoutMs: 250 });
  try {
    await assert.rejects(slow.listModels(), /did not answer within 250 ms/);
    assert.equal(await waitUntilGone(`sleep ${marker}`), 0);
  } finally {
    await slow.close();
  }
});

test("a run with denyReadFolders adds sandbox.filesystem.denyRead and Read/Grep/Glob denies for projects, private analysis scratch, and check-run scratch roots as an explicit exclusion list while isolating hot spares", async () => {
  const deniedProjectsDir = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-claude-denied-")));
  const scratchParent = await mkdtemp(path.join(tmpdir(), "deep-dive-claude-scratch-"));
  const privateAnalysisRoot = path.join(scratchParent, "v2-analysis-workspaces");
  const privateAnalysisReal = path.join(await realpath(scratchParent), "v2-analysis-workspaces");
  const checkRunsRoot = path.join(scratchParent, "v2-check-runs");
  const checkRunsReal = path.join(await realpath(scratchParent), "v2-check-runs");
  try {
    await startRun("finish", {
      runLogFile: path.join(boardFolder, "run-denied.jsonl"),
      webAccess: true,
      denyReadFolders: [deniedProjectsDir, privateAnalysisRoot, checkRunsRoot, boardFolder, packageCacheFolder],
    }).done;
    const callDenied = await readCall();
    const settingsDenied = JSON.parse(callDenied.args[callDenied.args.indexOf("--settings") + 1]!) as {
      sandbox: { filesystem: { denyRead?: string[] } };
      permissions: { deny: string[] };
    };
    assert.ok(settingsDenied.sandbox.filesystem.denyRead?.includes(deniedProjectsDir));
    assert.ok(settingsDenied.sandbox.filesystem.denyRead?.includes(privateAnalysisReal));
    assert.ok(settingsDenied.sandbox.filesystem.denyRead?.includes(checkRunsReal));
    // Claude Code's sandbox.filesystem.denyRead is an explicit exclusion list (does not implicitly deny homedir()).
    assert.ok(!settingsDenied.sandbox.filesystem.denyRead?.includes(homedir()));
    for (const denied of [deniedProjectsDir, privateAnalysisReal, checkRunsReal]) {
      assert.ok(settingsDenied.permissions.deny.includes(`Read(/${denied})`));
      assert.ok(settingsDenied.permissions.deny.includes(`Read(/${denied}/**)`));
      assert.ok(settingsDenied.permissions.deny.includes(`Grep(/${denied})`));
      assert.ok(settingsDenied.permissions.deny.includes(`Grep(/${denied}/**)`));
      assert.ok(settingsDenied.permissions.deny.includes(`Glob(/${denied})`));
      assert.ok(settingsDenied.permissions.deny.includes(`Glob(/${denied}/**)`));
    }
    assert.ok(!settingsDenied.sandbox.filesystem.denyRead?.includes(boardFolder));
    assert.ok(!settingsDenied.sandbox.filesystem.denyRead?.includes(packageCacheFolder));

    const spares = await waitForSpares(2);
    const spareSettings = JSON.parse(spares[1]!.args[spares[1]!.args.indexOf("--settings") + 1]!) as {
      sandbox: { filesystem: { denyRead?: string[] } };
    };
    assert.equal(spareSettings.sandbox.filesystem.denyRead, undefined, "Pre-warmed spare must not inherit per-run denyReadFolders");
  } finally {
    await Promise.all([
      rm(deniedProjectsDir, { recursive: true, force: true }),
      rm(scratchParent, { recursive: true, force: true }),
    ]);
  }
});

test("denyReadFolders blocks regular credential files (exact path + subtree rules) in Claude Code built-in tools", async () => {
  const credDir = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-claude-creds-")));
  const credFiles = [".npmrc", ".pypirc", ".netrc", ".git-credentials"].map((name) => path.join(credDir, name));
  try {
    await Promise.all(credFiles.map((filePath) => writeFile(filePath, "secret-token\n", "utf8")));
    await startRun("finish", {
      runLogFile: path.join(boardFolder, "run-cred-files.jsonl"),
      webAccess: true,
      denyReadFolders: credFiles,
    }).done;
    const call = await readCall();
    const settings = JSON.parse(call.args[call.args.indexOf("--settings") + 1]!) as {
      sandbox: { filesystem: { denyRead?: string[] } };
      permissions: { deny: string[] };
    };
    for (const filePath of credFiles) {
      assert.ok(settings.sandbox.filesystem.denyRead?.includes(filePath), `sandbox denyRead missing ${filePath}`);
      assert.ok(settings.permissions.deny.includes(`Read(/${filePath})`), `permissions.deny missing exact Read rule for ${filePath}`);
      assert.ok(settings.permissions.deny.includes(`Read(/${filePath}/**)`), `permissions.deny missing subtree Read rule for ${filePath}`);
      assert.ok(settings.permissions.deny.includes(`Grep(/${filePath})`), `permissions.deny missing exact Grep rule for ${filePath}`);
      assert.ok(settings.permissions.deny.includes(`Grep(/${filePath}/**)`), `permissions.deny missing subtree Grep rule for ${filePath}`);
      assert.ok(settings.permissions.deny.includes(`Glob(/${filePath})`), `permissions.deny missing exact Glob rule for ${filePath}`);
      assert.ok(settings.permissions.deny.includes(`Glob(/${filePath}/**)`), `permissions.deny missing subtree Glob rule for ${filePath}`);
    }
  } finally {
    await rm(credDir, { recursive: true, force: true });
  }
});

test("disableHotSpare skips hot-spare adoption and post-run pre-warming for disposable one-shot workspaces", async () => {
  // 1. One-shot run with disableHotSpare: true must NOT pre-warm a replacement spare after finishing.
  await startRun("finish", { runLogFile: path.join(boardFolder, "oneshot-1.jsonl"), disableHotSpare: true }).done;
  await new Promise((resolve) => setTimeout(resolve, 150));
  const sparesAfterOneshot = (await readFile(path.join(boardFolder, "stand-in-spares.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { pid: number });
  assert.equal(sparesAfterOneshot.length, 1, "disableHotSpare must not pre-warm a spare after finishing");
  assert.equal(isPidAlive(sparesAfterOneshot[0]!.pid), false);

  // 2. Normal run pre-warms an idle spare; a subsequent disableHotSpare run must NOT adopt that spare.
  await startRun("finish", { runLogFile: path.join(boardFolder, "normal-1.jsonl") }).done;
  const sparesAfterNormal = await waitForSpares(3);
  const idleSparePid = sparesAfterNormal[2]!.pid;
  assert.equal(isPidAlive(idleSparePid), true);

  await startRun("finish", { runLogFile: path.join(boardFolder, "oneshot-2.jsonl"), disableHotSpare: true }).done;
  const turns = await readTurns();
  assert.notEqual(turns.at(-1)!.pid, idleSparePid, "disableHotSpare must not adopt an existing idle spare");
  assert.equal(isPidAlive(idleSparePid), true, "existing idle spare should remain untouched by a disableHotSpare run");
  await new Promise((resolve) => setTimeout(resolve, 150));
  const finalSpares = (await readFile(path.join(boardFolder, "stand-in-spares.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean);
  assert.equal(finalSpares.length, 4, "disableHotSpare must spawn only its own process and no replacement spare");
});
