// Tests of the check of a run's files, which tells the server when to report the board again during a run.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { countUserStatements, watchRunFiles } from "../src/server/board-store.ts";

const CHECK_INTERVAL_MS = 5;

for (const fileName of ["card-order.json", "interest-profile.md", "findings.md", "cards-to-bring-back.json", "cards/card.json", "work/jobs/spec.md"]) {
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

test("the user's statements are counted, all of them and those after the user's last edit of the file; answers to question cards are statements, spec lines and edits are not", async (t) => {
  const boardFolder = await mkdtemp(path.join(tmpdir(), "deep-dive-board-store-"));
  t.after(() => rm(boardFolder, { recursive: true, force: true }));
  const lines = [
    { action: "prompt", text: "compare the strains" },
    { action: "thumbs-down", cardId: "a", reason: "no mouse data" },
    { action: "edit-interest-profile" },
    { action: "web-search", query: "lag phase models" },
    { action: "edit-spec", specId: "s-1" },
    { action: "dismiss-spec", specId: "s-2" },
    { action: "thumbs-down", cardId: "b" },
    { action: "pin", cardId: "c" },
    { action: "answer-question", cardId: "q", question: "Lag phase or exponential phase?", answer: "Lag phase" },
  ];
  await writeFile(path.join(boardFolder, "interaction-log.jsonl"), lines.map((line) => JSON.stringify({ time: "2026-12-11T10:00:00Z", ...line }) + "\n").join(""));
  assert.deepEqual(await countUserStatements(boardFolder, "interest-profile", 0, lines.length), { statements: 4, statementsAfterLastEdit: 2 });
  assert.deepEqual(await countUserStatements(boardFolder, "findings", 0, lines.length), { statements: 4, statementsAfterLastEdit: 4 });
  assert.deepEqual(await countUserStatements(boardFolder, "findings", 1, 3), { statements: 1, statementsAfterLastEdit: 1 });
});
