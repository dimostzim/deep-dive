// What the tests of the connections share: variants of a stand-in, and waits for the
// processes a stand-in starts.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AgentRun } from "../src/agent-programs/agent-program.ts";

/**
 * How a stand-in differs from the agent program it stands in for: it is signed out, its model catalog has another
 * shape, or (Antigravity) its account is to be verified, or its listing of models fails with a link in its error.
 */
export type StandInVariant = "signed-out" | "changed-catalog" | "unverified" | "failing-catalog" | "early-init" | "early-init-auto" | "slow-close";

/** Writes a command into the folder that runs the stand-in as the variant, and returns its path; `linkForm` picks a link of stand-in-links.ts. */
export async function writeStandInVariant(folder: string, standIn: string, variant: StandInVariant, linkForm = 0): Promise<string> {
  const command = path.join(folder, `${variant}-${linkForm}-${path.basename(standIn, ".ts")}`);
  await writeFile(command, `#!/bin/sh\nSTAND_IN_VARIANT=${variant} STAND_IN_LINK_FORM=${linkForm} exec "${standIn}" "$@"\n`);
  await chmod(command, 0o755);
  return command;
}

export function countProcessesRunning(commandLine: string): number {
  return execFileSync("ps", ["-A", "-ww", "-o", "command="], { encoding: "utf8" }).split("\n").filter((row) => row.trim() === commandLine).length;
}

/** Waits until the command runs, and fails at once when the run ends first. */
export async function waitUntilRunning(commandLine: string, run: AgentRun): Promise<void> {
  let hasEnded = false;
  void run.done.finally(() => (hasEnded = true)).catch(() => {});
  while (countProcessesRunning(commandLine) === 0) {
    assert.equal(hasEnded, false, `the run ended before ${commandLine} ran`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Waits up to a second for the command to be gone, as a killed process takes a moment to end. */
export async function waitUntilGone(commandLine: string): Promise<number> {
  for (let attempt = 0; attempt < 50 && countProcessesRunning(commandLine) > 0; attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
  return countProcessesRunning(commandLine);
}
