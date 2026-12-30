// Tests of the connection to Codex, with a stand-in program that prints the lines `codex exec --json`
// prints: how its output becomes progress and the end of a run, rules/config isolation, hot-spare lifecycle,
// refusal, and stop.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AgentRun, RunRequest } from "../src/agent-programs/agent-program.ts";
import { CodexConnection } from "../src/agent-programs/codex.ts";
import {
  assertEnvironmentNames,
  countProcessesRunning,
  UNRELATED_VARIABLE,
  waitUntilGone,
  waitUntilRunning,
  withAppEnvironment,
  writeStandInVariant,
} from "./stand-in-helpers.ts";

const STAND_IN = fileURLToPath(new URL("stand-in-codex.ts", import.meta.url));
// Short, so that a stop of a stand-in that ignores SIGTERM does not wait long.
const STOP_GRACE_MS = 200;
/** A stop must end within this time: the grace time, the kill, and the wait for the output pipes to close. */
const STOP_BOUND_MS = STOP_GRACE_MS + 2500;

let boardFolder: string;
/** Stands in for the app's package cache folder, outside the board folder; its name holds characters that TOML and a shell would read as their own. */
let packageCacheFolder: string;
let progress: string[];
let runs: AgentRun[];
const connection = new CodexConnection(STAND_IN, { stopGraceMs: STOP_GRACE_MS });

beforeEach(async () => {
  boardFolder = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-codex-")));
  packageCacheFolder = path.join(await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-package-cache-"))), `cache, $USER's "copy"`);
  await mkdir(packageCacheFolder);
  progress = [];
  runs = [];
});

afterEach(async () => {
  // A failed assertion must not leave a stand-in that ignores SIGTERM running, nor leave hot spares alive.
  await Promise.all(runs.map((run) => run.stop()));
  await connection.close();
  await rm(boardFolder, { recursive: true, force: true });
  await rm(path.dirname(packageCacheFolder), { recursive: true, force: true });
});

function startRun(instruction: string, request: Partial<RunRequest> = {}): AgentRun {
  const run = connection.startRun(
    {
      boardFolder,
      instruction,
      model: "gpt-stand-in",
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

async function readCall(folder = boardFolder): Promise<{ args: string[]; pid: number; turnCount: number; instruction: string; environmentNames: string[] }> {
  return JSON.parse(await readFile(path.join(folder, "stand-in-call.json"), "utf8"));
}

async function readCallArgs(): Promise<string[]> {
  return (await readCall()).args;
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

test("the models, with Codex's own names for them, and their effort levels come from Codex's model catalog, without the hidden ones", async () => {
  assert.deepEqual(await connection.listModels(), [
    { name: "gpt-stand-in", displayName: "GPT-Stand-In", efforts: ["low", "medium", "high"] },
    { name: "gpt-small", displayName: "GPT Small", efforts: ["low", "medium"] },
  ]);
});

test("Codex that is not installed is reported as unavailable, with the reason", async () => {
  const missing = new CodexConnection(path.join(boardFolder, "no-codex"));
  const reason = `not installed: ${path.join(boardFolder, "no-codex")} was not found`;
  await assert.rejects(missing.listModels(), { reason, message: `Codex is unavailable: ${reason}` });
});

test("Codex that is not signed in is reported as unavailable, with the reason", async () => {
  const signedOut = new CodexConnection(await writeStandInVariant(boardFolder, STAND_IN, "signed-out"));
  await assert.rejects(signedOut.listModels(), {
    reason: "not signed in: sign in to Codex to use it here",
    message: "Codex is unavailable: not signed in: sign in to Codex to use it here",
  });
});

test("a run starts codex exec with --ignore-user-config --ignore-rules and strict workspace-write sandbox, reports progress, keeps output in the run log, and finishes", async () => {
  await startRun("finish").done;
  assert.deepEqual(progress, [
    "Codex started with gpt-stand-in",
    "Codex: Reconnecting... 1/5",
    "Reading the sources.",
    "Running: /bin/zsh -lc 'pdfinfo sources/paper.pdf'",
    "Writing cards/table-1.html",
    "Searching the web",
  ]);
  const call = await readCall();
  const args = call.args;
  const valuesOf = (flag: string) => args.flatMap((arg, index) => (arg === flag ? [args[index + 1]] : []));
  assert.equal(args[0], "exec");
  for (const flag of ["--json", "--skip-git-repo-check", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--strict-config"]) {
    assert.ok(args.includes(flag), flag);
  }
  assert.equal(args.at(-1), "-");
  assert.equal(call.instruction, "finish");
  assert.deepEqual(valuesOf("--cd"), [boardFolder]);
  assert.deepEqual(valuesOf("--model"), ["gpt-stand-in"]);
  assert.deepEqual(valuesOf("--enable"), ["multi_agent_v2"]);
  assert.deepEqual(valuesOf("--sandbox"), ["workspace-write"]);
  assert.deepEqual(valuesOf("--config"), [
    "project_doc_max_bytes=0",
    "skills.include_instructions=false",
    'model_reasoning_effort="medium"',
    `sandbox_workspace_write.writable_roots=["${packageCacheFolder.replaceAll('"', '\\"')}"]`,
    'approval_policy="never"',
    "sandbox_workspace_write.network_access=true",
    "sandbox_workspace_write.exclude_slash_tmp=true",
    "sandbox_workspace_write.exclude_tmpdir_env_var=true",
    'web_search="live"',
  ]);
  const runLog = await readFile(path.join(boardFolder, "run.jsonl"), "utf8");
  assert.match(runLog, /"type":"turn.completed"/);
  assert.match(runLog, /a line that is not JSON/);
});

test("a run leaves the list of the user's own Codex skills out of what the model is given", async () => {
  await startRun("finish").done;
  const { args } = await readCall();
  assert.ok(args.some((arg, index) => args[index - 1] === "--config" && arg === "skills.include_instructions=false"));
});

test("Codex parses collab_tool_call subagent item events accurately by tool", async () => {
  await startRun("subagents").done;
  assert.deepEqual(progress, [
    "Codex started with gpt-stand-in",
    "Running subagent: Inspect Figure 2 in paper.pdf",
    "Running subagent",
    "Messaging subagent: Also check Table 1",
    "Waiting for subagent",
  ]);
});

test("codex exec passes --ignore-user-config and --ignore-rules even when CODEX_HOME contains a permissive rules/default.rules file", async () => {
  const fakeCodexHome = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-codex-home-")));
  const previousCodexHome = process.env.CODEX_HOME;
  try {
    await mkdir(path.join(fakeCodexHome, "rules"), { recursive: true });
    await writeFile(path.join(fakeCodexHome, "rules", "default.rules"), 'prefix_rule(pattern=["touch"], decision="allow")\n');
    await writeFile(path.join(fakeCodexHome, "config.toml"), 'sandbox_mode = "danger-full-access"\n');
    process.env.CODEX_HOME = fakeCodexHome;
    await startRun("finish").done;
    const args = await readCallArgs();
    assert.equal(args[0], "exec");
    assert.ok(args.includes("--ignore-user-config"));
    assert.ok(args.includes("--ignore-rules"));
    assert.ok(args.includes("--strict-config"));
    assert.equal(args.at(-1), "-");
  } finally {
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    await rm(fakeCodexHome, { recursive: true, force: true });
  }
});

test("a run with a model that has no effort level is started without one", async () => {
  await startRun("finish", { effort: undefined }).done;
  assert.ok(!(await readCallArgs()).some((arg) => arg.startsWith("model_reasoning_effort")));
});

const failedRuns: [string, string][] = [
  ["usage-limit", "Codex reported an error: You’ve hit your usage limit. Try again at 10:21 PM."],
  ["no-end", "Codex ended without reporting how the run ended (exit code 1, signal null): stand-in crashed"],
];
for (const [scenario, message] of failedRuns) {
  test(`a run that ends with "${scenario}" fails with the reason`, async () => {
    await assert.rejects(startRun(scenario).done, { message });
  });
}

for (const folderName of [".agents", ".codex"]) {
  test(`a run is refused, and Codex is not started, while the board folder holds "${folderName}", from which Codex loads skills`, async () => {
    const forbiddenPath = path.join(boardFolder, folderName);
    await mkdir(path.join(forbiddenPath, "skills"), { recursive: true });
    assert.throws(() => startRun("finish"), {
      message: `Codex was not started: the board folder holds "${folderName}" (${forbiddenPath}), from which Codex would load skills as instructions. Remove it to run Codex.`,
    });
    assert.equal(existsSync(path.join(boardFolder, "stand-in-call.json")), false);
  });
}

test("a run that finishes leaves no shell command running that Codex started outside its process group", async () => {
  const marker = String(4000 + (process.pid % 1000));
  const run = startRun(`leave-behind ${marker}`);
  await waitUntilRunning(`sleep ${marker}`, run);
  await run.done;
  assert.equal(await waitUntilGone(`sleep ${marker}`), 0);
});

test("reparented backgrounded child is killed on normal finish, on close(), and on mid-turn crash", async () => {
  const finishMarker = String(4100 + (process.pid % 300));
  await startRun(`reparented-finish ${finishMarker}`).done;
  assert.equal(await waitUntilGone(`sleep ${finishMarker}`), 0);

  const crashMarker = String(4400 + (process.pid % 300));
  await assert.rejects(startRun(`reparented-crash ${crashMarker}`).done, /ended without reporting how the run ended/);
  assert.equal(await waitUntilGone(`sleep ${crashMarker}`), 0);

  const closeMarker = String(4700 + (process.pid % 300));
  const hungRun = startRun(`reparented-hang ${closeMarker}`);
  await waitUntilRunning(`sleep ${closeMarker}`, hungRun);
  await connection.close();
  await assert.rejects(hungRun.done, /ended without reporting how the run ended/);
  assert.equal(await waitUntilGone(`sleep ${closeMarker}`), 0);
});

test("Stop kills Codex that ignores SIGTERM and the shell command it started outside its process group, in bounded time", async () => {
  const marker = String(8000 + (process.pid % 1000));
  const run = startRun(`outside-group ${marker}`);
  await waitUntilRunning(`sleep ${marker}`, run);

  const stopStartedAt = Date.now();
  await run.stop();
  assert.ok(Date.now() - stopStartedAt < STOP_BOUND_MS, `the stop took ${Date.now() - stopStartedAt} ms`);
  await run.done;
  assert.equal(await waitUntilGone(`sleep ${marker}`), 0);
  // A second stop, after the end, changes nothing.
  await run.stop();
});

test("Stop right after the start leaves no Codex running", async () => {
  const marker = String(9000 + (process.pid % 1000));
  const run = startRun(`outside-group ${marker}`);
  await run.stop();
  await run.done;
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(countProcessesRunning(`sleep ${marker}`), 0);
});

test("hot-spare single-run lifecycle pre-warms an idle codex exec spare after turn 1, claims it for a fresh turn 2, and kills each process after its run", async () => {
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
  assert.equal(turns[0]!.turnCount, 1);
  assert.equal(turns[1]!.turnCount, 1);
  assert.equal(isPidAlive(prewarmedSparePid), false);

  const sparesAfterTurn2 = await waitForSpares(3);
  assert.equal(isPidAlive(sparesAfterTurn2[2]!.pid), true);
  assert.match(await readFile(path.join(boardFolder, "turn1.jsonl"), "utf8"), /"type":"turn.completed"/);
  assert.match(await readFile(path.join(boardFolder, "turn2.jsonl"), "utf8"), /"type":"turn.completed"/);
});

test("a run and the spare pre-started after it get the app's system, proxy and Codex settings, but no unrelated variable", async () => {
  const environments = await withAppEnvironment(
    { [UNRELATED_VARIABLE]: "unrelated", HTTPS_PROXY: "http://proxy.invalid:3128", CODEX_API_KEY: "invented", RUST_LOG: "error" },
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
  for (const names of environments) assertEnvironmentNames(names, ["PATH", "HOME", "HTTPS_PROXY", "CODEX_API_KEY", "RUST_LOG"], [UNRELATED_VARIABLE]);
});

test("a spare Codex session pre-started after a run with an extra writable folder does not get that folder, and a run with another one takes no spare", async () => {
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

test("switching model or effort kills the idle Codex hot spare and starts a fresh process", async () => {
  await startRun("finish", { model: "gpt-stand-in", effort: "medium" }).done;
  const spare1Pid = (await waitForSpares(2))[1]!.pid;
  assert.equal(isPidAlive(spare1Pid), true);

  await startRun("finish", { model: "gpt-stand-in", effort: "high" }).done;
  assert.equal(isPidAlive(spare1Pid), false);
  assert.notEqual((await readTurns())[1]!.pid, spare1Pid);
  const spare2Pid = (await waitForSpares(4))[3]!.pid;
  assert.equal(isPidAlive(spare2Pid), true);

  await startRun("finish", { model: "gpt-small", effort: "low" }).done;
  assert.equal(isPidAlive(spare2Pid), false);
  assert.notEqual((await readTurns())[2]!.pid, spare2Pid);
});

test("pre-turn .agents refusal fires on turn 2 and closes the idle Codex hot spare without running turn 2", async () => {
  await startRun("finish").done;
  const sparePid = (await waitForSpares(2))[1]!.pid;
  assert.equal(isPidAlive(sparePid), true);

  const forbiddenPath = path.join(boardFolder, ".agents");
  await mkdir(path.join(forbiddenPath, "skills"), { recursive: true });
  assert.throws(() => startRun("finish"), {
    message: `Codex was not started: the board folder holds ".agents" (${forbiddenPath}), from which Codex would load skills as instructions. Remove it to run Codex.`,
  });
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(isPidAlive(sparePid), false);
  assert.equal((await readTurns()).length, 1);
});

test("pre-turn .agents refusal retires only idle spares and lets an already-running parallel Codex run finish cleanly", async () => {
  const activeRun = startRun("delayed-finish", { runLogFile: path.join(boardFolder, "parallel-1.jsonl") });
  for (let attempt = 0; attempt < 100 && !progress.includes("Working on board."); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(progress.includes("Working on board."), "active parallel Codex run should be in progress");

  const forbiddenPath = path.join(boardFolder, ".agents");
  await mkdir(path.join(forbiddenPath, "skills"), { recursive: true });
  assert.throws(() => startRun("finish", { runLogFile: path.join(boardFolder, "parallel-2.jsonl") }), {
    message: `Codex was not started: the board folder holds ".agents" (${forbiddenPath}), from which Codex would load skills as instructions. Remove it to run Codex.`,
  });

  // The already-running parallel Codex run must finish cleanly rather than being killed with SIGTERM.
  await activeRun.done;
  await new Promise((resolve) => setTimeout(resolve, 150));
  const spares = (await readFile(path.join(boardFolder, "stand-in-spares.jsonl"), "utf8")).trim().split("\n").filter(Boolean);
  assert.equal(spares.length, 1, "no hot spare should be pre-warmed after .agents refusal");
});

test("hot-spare Codex recovers cleanly after Stop, idle spare crash, and mid-turn crash", async () => {
  const marker = String(8100 + (process.pid % 500));
  const stoppedRun = startRun(`outside-group ${marker}`);
  await waitUntilRunning(`sleep ${marker}`, stoppedRun);
  await stoppedRun.stop();
  await stoppedRun.done;
  assert.equal(await waitUntilGone(`sleep ${marker}`), 0);

  // Recover after Stop and pre-warm a fresh hot spare.
  await startRun("finish").done;
  const sparePid = (await waitForSpares(3)).at(-1)!.pid;
  assert.equal(isPidAlive(sparePid), true);

  // Crash idle spare between runs.
  process.kill(sparePid, "SIGKILL");
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(isPidAlive(sparePid), false);

  await startRun("finish").done;
  assert.notEqual((await readTurns()).at(-1)!.pid, sparePid);

  // Mid-turn crash recovers on next turn.
  await assert.rejects(startRun("no-end").done, /ended without reporting how the run ended/);
  await startRun("finish").done;
  assert.equal((await readTurns()).at(-1)!.turnCount, 1);
});

test("close() tears down idle Codex hot spares across all boards within bounded time", async () => {
  const board2 = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-codex-2-")));
  try {
    await startRun("finish").done;
    await startRun("finish", { boardFolder: board2, runLogFile: path.join(board2, "run.jsonl") }).done;
    const spare1Pid = (await waitForSpares(2, boardFolder))[1]!.pid;
    const spare2Pid = (await waitForSpares(2, board2))[1]!.pid;
    assert.notEqual(spare1Pid, spare2Pid);
    assert.equal(isPidAlive(spare1Pid), true);
    assert.equal(isPidAlive(spare2Pid), true);

    const closedAt = Date.now();
    await connection.close();
    assert.ok(Date.now() - closedAt < STOP_BOUND_MS);
    assert.equal(isPidAlive(spare1Pid), false);
    assert.equal(isPidAlive(spare2Pid), false);
  } finally {
    await rm(board2, { recursive: true, force: true });
  }
});

test("mid-turn crash kills a surviving child in a separate process group inside the same OS session", async () => {
  const marker = String(4900 + (process.pid % 200));
  await assert.rejects(startRun(`subgroup-crash ${marker}`).done, /ended without reporting how the run ended/);
  assert.equal(await waitUntilGone(`sleep ${marker}`), 0);
});

test("deferred replacement spawn re-validates .agents after tearing down an old spare and spawns nothing if .agents appeared", async () => {
  const slowConn = new CodexConnection(await writeStandInVariant(boardFolder, STAND_IN, "slow-close"), { stopGraceMs: STOP_GRACE_MS });
  try {
    const req = (effort: string, logName: string): RunRequest => ({
      boardFolder,
      instruction: "finish",
      model: "gpt-stand-in",
      effort,
      runLogFile: path.join(boardFolder, logName),
      packageCacheFolder,
      pythonsFolder: path.join(boardFolder, "pythons"),
      uvPath: path.join(boardFolder, "uv"),
    });
    await slowConn.startRun(req("medium", "slow-1.jsonl"), () => {}).done;
    const sparesBefore = await waitForSpares(2);
    assert.equal(sparesBefore.length, 2);

    // Start a mismatched-effort run (tearing down the slow-closing spare) and create .agents during teardown!
    const deferredRun = slowConn.startRun(req("high", "slow-2.jsonl"), () => {});
    const rejected = assert.rejects(deferredRun.done, /the board folder holds "\.agents"/);
    await mkdir(path.join(boardFolder, ".agents", "skills"), { recursive: true });
    await rejected;

    // Replacement must NOT have been spawned.
    const sparesAfter = (await readFile(path.join(boardFolder, "stand-in-spares.jsonl"), "utf8")).trim().split("\n").filter(Boolean);
    assert.equal(sparesAfter.length, 2);
  } finally {
    await slowConn.close();
  }
});

test("a run with denyReadFolders uses Codex permissions profile denying home, tmp, boardsFolder, private analysis scratch, and check-run scratch roots while isolating hot spares", async () => {
  const deniedProjectsDir = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-codex-denied-")));
  const privateScratchParent = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-codex-scratch-")));
  const privateAnalysisRoot = path.join(privateScratchParent, "v2-analysis-workspaces");
  const checkRunsRoot = path.join(privateScratchParent, "v2-check-runs");
  const externalPythons = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-codex-pythons-")));
  try {
    await startRun("finish", {
      runLogFile: path.join(boardFolder, "run-denied.jsonl"),
      webAccess: true,
      pythonsFolder: externalPythons,
      denyReadFolders: [deniedProjectsDir, privateAnalysisRoot, checkRunsRoot, boardFolder, packageCacheFolder],
    }).done;
    const args = await readCallArgs();
    const configs = args.flatMap((arg, index) => (arg === "--config" ? [args[index + 1]!] : []));
    assert.ok(!args.includes("--sandbox"), "Confined permissions profile replaces legacy --sandbox workspace-write");
    assert.ok(configs.includes('default_permissions="deep_dive_confined"'));
    assert.ok(configs.includes("permissions.deep_dive_confined.network={enabled=true}"));
    const fsConfig = configs.find((c) => c.startsWith("permissions.deep_dive_confined.filesystem="));
    assert.ok(fsConfig !== undefined, "Expected permissions.deep_dive_confined.filesystem config");
    assert.ok(fsConfig.includes(`":root"="read"`));
    assert.ok(fsConfig.includes(`${JSON.stringify(homedir())}="none"`), "Home directory must be denied");
    assert.ok(fsConfig.includes(`"/tmp"="none"`), "/tmp must be denied");
    assert.ok(fsConfig.includes(`${JSON.stringify(boardFolder)}="write"`));
    assert.ok(fsConfig.includes(`${JSON.stringify(packageCacheFolder)}="write"`));
    assert.ok(fsConfig.includes(`${JSON.stringify(externalPythons)}="read"`));
    assert.ok(fsConfig.includes(`${JSON.stringify(deniedProjectsDir)}="none"`));
    assert.ok(fsConfig.includes(`${JSON.stringify(privateAnalysisRoot)}="none"`));
    assert.ok(fsConfig.includes(`${JSON.stringify(checkRunsRoot)}="none"`));
    assert.ok(!fsConfig.includes(`${JSON.stringify(boardFolder)}="none"`));
    assert.ok(!fsConfig.includes(`${JSON.stringify(packageCacheFolder)}="none"`));

    const spares = await waitForSpares(2);
    const spareArgs = spares[1]!.args;
    assert.ok(spareArgs.includes("--sandbox"), "Pre-warmed spare must not inherit per-run denyReadFolders");
  } finally {
    await Promise.all([
      rm(deniedProjectsDir, { recursive: true, force: true }),
      rm(privateScratchParent, { recursive: true, force: true }),
      rm(externalPythons, { recursive: true, force: true }),
    ]);
  }
});
