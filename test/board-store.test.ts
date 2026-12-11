// Tests of the check of a run's files, which tells the server when to report the board again during a run.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { watchRunFiles } from "../src/server/board-store.ts";

const CHECK_INTERVAL_MS = 5;

for (const fileName of ["card-order.json", "interest-profile.md", "cards-to-bring-back.json", "cards/card.json", "work/jobs/spec.md"]) {
  test(`the check of a run's files notices a change of ${fileName}`, { timeout: 5000 }, async (t) => {
    const boardFolder = await mkdtemp(path.join(tmpdir(), "deep-dive-board-store-"));
    await mkdir(path.join(boardFolder, "cards"));
    await mkdir(path.join(boardFolder, "work/jobs"), { recursive: true });
    let reportChange = () => {};
    const changes = () => new Promise<void>((resolve) => (reportChange = resolve));
    let changed = changes();
    const stopWatching = watchRunFiles(boardFolder, CHECK_INTERVAL_MS, () => reportChange());
    // Also after a timeout, so that the check does not keep the tests running.
    t.after(async () => {
      stopWatching();
      await rm(boardFolder, { recursive: true, force: true });
    });
    // The first check reports a change, and records the files as they are.
    await changed;
    changed = changes();
    await writeFile(path.join(boardFolder, fileName), "[]\n");
    await changed;
  });
}
