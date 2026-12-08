import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Run, type ProgressEvent } from "./connection.ts";

function countProcessesRunning(commandLine: string): number {
  return execFileSync("ps", ["-A", "-o", "command="], { encoding: "utf8" }).split("\n").filter((row) => row.trim() === commandLine).length;
}

test("killNow kills a child that the agent program put into a process group of its own", async () => {
  const folder = mkdtempSync(join(tmpdir(), "run-test-"));
  // Codex starts its shell commands outside its own process group in the same way.
  const command = { command: "/bin/sh", args: ["-c", `perl -e 'setpgrp(0,0); exec "sleep", "4242"' & sleep 4243`] };
  const run = new Run(command, folder, () => [], () => {}, join(folder, "log"));
  await sleep(800);
  assert.equal(countProcessesRunning("sleep 4242"), 1);
  run.killNow();
  await sleep(500);
  assert.equal(countProcessesRunning("sleep 4242"), 0);
  assert.equal(countProcessesRunning("sleep 4243"), 0);
});

test("a refusal stays the outcome when the agent program reports its own end while being stopped", async () => {
  const folder = mkdtempSync(join(tmpdir(), "run-test-"));
  const command = { command: "/bin/sh", args: ["-c", "echo refuse; echo end; while true; do sleep 0.1; done"] };
  const parseLine = (line: string): ProgressEvent[] => line === "refuse"
    ? [{ kind: "error", text: line, end: { outcome: "refused", reason: "permission mode is auto" } }]
    : [{ kind: "error", text: line, end: { outcome: "failed", reason: "interrupted" } }];
  const run = new Run(command, folder, parseLine, () => {}, join(folder, "log"));
  const end = await run.ended;
  assert.equal(end.outcome, "refused");
  assert.equal(end.reason, "permission mode is auto");
});
