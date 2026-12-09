// Tests of the connection to Claude Code, with a stand-in program that prints the lines Claude Code
// prints: how its output becomes progress and the end of a run, refusal, and stop.

import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AgentRun, RunRequest } from "../src/agent-programs/agent-program.ts";
import { claudeCodeLimitNote, ClaudeCodeConnection } from "../src/agent-programs/claude-code.ts";
import { countProcessesRunning, waitUntilGone, waitUntilRunning, writeStandInVariant } from "./stand-in-helpers.ts";

const STAND_IN = fileURLToPath(new URL("stand-in-claude.ts", import.meta.url));
// Short, so that a stop of a stand-in that ignores SIGTERM does not wait long.
const STOP_GRACE_MS = 200;
/** A stop must end within this time: the grace time, the kill, and the wait for the output pipes to close. */
const STOP_BOUND_MS = STOP_GRACE_MS + 2500;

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
  // A failed assertion must not leave a stand-in that ignores SIGTERM running.
  await Promise.all(runs.map((run) => run.stop()));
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

async function readCall(): Promise<{ args: string[]; temporaryFolder: string }> {
  return JSON.parse(await readFile(path.join(boardFolder, "stand-in-call.json"), "utf8"));
}

test("the models, with Claude Code's own names for them, and their effort levels come from Claude Code's answer to the initialize request", async () => {
  assert.deepEqual(await connection.listModels(), [
    { name: "sonnet", displayName: "Sonnet 5.5", efforts: ["low", "medium", "high"] },
    { name: "old-model", displayName: "Old model", efforts: [] },
  ]);
});

test("Claude Code that is not signed in is reported as unavailable, with the reason", async () => {
  const signedOut = new ClaudeCodeConnection(await writeStandInVariant(boardFolder, STAND_IN, "signed-out"));
  await assert.rejects(signedOut.listModels(), { reason: 'not signed in: run "claude auth login" in a terminal', message: 'Claude Code is unavailable: not signed in: run "claude auth login" in a terminal' });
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
  assert.deepEqual(args.slice(-2), ["--", "finish"]);
  const runLog = await readFile(path.join(boardFolder, "run.jsonl"), "utf8");
  assert.match(runLog, /"type":"result"/);
  assert.match(runLog, /a line that is not JSON/);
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

test("Claude Code limit note names /private/tmp on macOS and /tmp on Linux", () => {
  assert.equal(
    claudeCodeLimitNote("darwin", 501),
    "A run can also write to Claude Code's own temporary folder (/private/tmp/claude-501), which Claude Code's other sessions on this Mac also use.",
  );
  assert.equal(
    claudeCodeLimitNote("linux", 1005),
    "A run can also write to Claude Code's own temporary folder (/tmp/claude-1005), which Claude Code's other sessions on this machine also use.",
  );
});
