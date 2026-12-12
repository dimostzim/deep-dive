// Tests of the standalone server script: which private data folder it uses and whether that folder outlives it.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { defaultUserDataParent } from "../src/server/platform.ts";

const START_SERVER_SCRIPT = fileURLToPath(new URL("../scripts/start-server.ts", import.meta.url));

let home: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "deep-dive-start-server-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** Starts the script with `home` as the home folder, waits for its address, then stops it with SIGTERM. */
async function startAndStop(args: string[]): Promise<void> {
  const child = spawn(process.execPath, [START_SERVER_SCRIPT, "--fake-agent-program", ...args], {
    env: { ...process.env, HOME: home, XDG_DATA_HOME: path.join(home, ".local", "share") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  await new Promise<void>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("token=")) resolve();
    });
    void exited.then((code) => reject(new Error(`the server exited with ${code} before it started: ${stderr}`)));
  });
  child.kill("SIGTERM");
  assert.equal(await exited, 0, stderr);
}

/** The data folders the standalone server keeps under `home`. */
async function listDataFolders(): Promise<string[]> {
  const root = path.join(defaultUserDataParent(process.platform, { XDG_DATA_HOME: path.join(home, ".local", "share") }, home), "deep-dive-standalone");
  return (await readdir(root).catch(() => [])).sort();
}

test("the standalone server keeps one private data folder per boards folder across starts, and removes a throwaway one", async () => {
  const boardsA = path.join(home, "boards-a");
  const boardsB = path.join(home, "boards-b");
  await Promise.all([mkdir(boardsA), mkdir(boardsB)]);

  await startAndStop(["--boards-folder", boardsA]);
  const afterFirstStart = await listDataFolders();
  assert.equal(afterFirstStart.length, 1, "the data folder of the boards folder outlives the server");

  await startAndStop(["--boards-folder", boardsA]);
  assert.deepEqual(await listDataFolders(), afterFirstStart, "a second start uses the same data folder");

  await startAndStop(["--boards-folder", boardsB]);
  const withSecondBoardsFolder = await listDataFolders();
  assert.equal(withSecondBoardsFolder.length, 2, "another boards folder has a data folder of its own");

  await startAndStop(["--boards-folder", boardsB, "--throwaway-data-folder"]);
  assert.deepEqual(await listDataFolders(), withSecondBoardsFolder, "a throwaway data folder is removed at exit");
});
