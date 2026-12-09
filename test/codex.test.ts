// Tests of the connection to Codex, with a stand-in program that prints the lines Codex prints: how its
// output becomes progress and the end of a run, refusal, and stop.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AgentRun, RunRequest } from "../src/agent-programs/agent-program.ts";
import { CodexConnection } from "../src/agent-programs/codex.ts";
import { countProcessesRunning, waitUntilGone, waitUntilRunning, writeStandInVariant } from "./stand-in-helpers.ts";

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
  // A failed assertion must not leave a stand-in that ignores SIGTERM running.
  await Promise.all(runs.map((run) => run.stop()));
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

async function readCallArgs(): Promise<string[]> {
  return JSON.parse(await readFile(path.join(boardFolder, "stand-in-call.json"), "utf8")).args;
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
  await assert.rejects(signedOut.listModels(), { reason: 'not signed in: run "codex login" in a terminal', message: 'Codex is unavailable: not signed in: run "codex login" in a terminal' });
});

test("a run starts a fresh session limited to the board folder, reports progress, keeps the output in the run log, and finishes", async () => {
  await startRun("finish").done;
  assert.deepEqual(progress, [
    "Codex started with gpt-stand-in",
    "Codex: Reconnecting... 1/5",
    "Reading the sources.",
    "Running: /bin/zsh -lc 'pdfinfo sources/paper.pdf'",
    "Writing cards/table-1.html",
    "Searching the web",
  ]);
  const args = await readCallArgs();
  const valuesOf = (flag: string) => args.flatMap((arg, index) => (arg === flag ? [args[index + 1]] : []));
  assert.equal(args[0], "exec");
  // A fresh session that is not saved, without the user's config file and rules, nor an AGENTS.md of the board folder.
  for (const flag of ["--json", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules", "--strict-config"]) {
    assert.ok(args.includes(flag), flag);
  }
  assert.ok(!args.includes("resume"));
  assert.deepEqual(valuesOf("--cd"), [boardFolder]);
  assert.deepEqual(valuesOf("--model"), ["gpt-stand-in"]);
  // Writes only to the board folder and the package cache folder, the web open, and no approval asked.
  assert.deepEqual(valuesOf("--sandbox"), ["workspace-write"]);
  assert.deepEqual(valuesOf("--config"), [
    "project_doc_max_bytes=0",
    'model_reasoning_effort="medium"',
    `sandbox_workspace_write.writable_roots=["${packageCacheFolder.replaceAll('"', '\\"')}"]`,
    'approval_policy="never"',
    "sandbox_workspace_write.network_access=true",
    "sandbox_workspace_write.exclude_slash_tmp=true",
    "sandbox_workspace_write.exclude_tmpdir_env_var=true",
    'web_search="live"',
  ]);
  assert.deepEqual(args.slice(-2), ["--", "finish"]);
  const runLog = await readFile(path.join(boardFolder, "run.jsonl"), "utf8");
  assert.match(runLog, /"type":"turn.completed"/);
  assert.match(runLog, /a line that is not JSON/);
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
    await mkdir(path.join(boardFolder, folderName, "skills"), { recursive: true });
    assert.throws(() => startRun("finish"), {
      message: `Codex was not started: the board folder holds "${folderName}", from which Codex would load skills as instructions. Remove it to run Codex.`,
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
