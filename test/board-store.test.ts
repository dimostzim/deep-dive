// Tests of the check of a run's files, which tells the server when to report the board again during a run.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BOARD_FILE, BoardRecordsConflict, BoardStore, readUserStatements, watchRunFiles } from "../src/server/board-store.ts";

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

test("the user's statements are counted with the question cards the user answered; a request about one card or one search, spec lines and edits are not statements", async (t) => {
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
    { action: "send-to-end", cardId: "d", reason: "background only" },
    { action: "remake-card", cardId: "e", feedback: "bigger labels here" },
    { action: "thumbs-down", cardId: "f", reason: "never mouse data", acrossBoard: true },
    { action: "send-to-end", cardId: "g", reason: "reviews matter less", acrossBoard: true },
    { action: "remake-card", cardId: "h", feedback: "always show individual samples", acrossBoard: true },
  ];
  await writeFile(path.join(boardFolder, "interaction-log.jsonl"), lines.map((line) => JSON.stringify({ time: "2026-12-11T10:00:00Z", ...line }) + "\n").join(""));
  assert.deepEqual(await readUserStatements(boardFolder, 0, 11), { statements: 2, answeredQuestionIds: new Set(["q"]) });
  assert.deepEqual(await readUserStatements(boardFolder, 11, lines.length), { statements: 3, answeredQuestionIds: new Set() });
});

for (const installationOfB of ["this", "another"] as const) {
  for (const openingOrder of [["B", "A"], ["A", "B"], ["B deleted unopened", "A"]] as const) {
    test(`after board folder A is renamed and board B from ${installationOfB} installation takes A's old name, each board keeps its own private records (${openingOrder.join(" then ")})`, async (t) => {
      const root = await mkdtemp(path.join(tmpdir(), "deep-dive-board-rename-"));
      t.after(() => rm(root, { recursive: true, force: true }));
      const boardsFolder = path.join(root, "boards");
      const appDataFolder = path.join(root, "data");
      const otherBoardsFolder = path.join(root, "other-boards");
      const otherAppDataFolder = path.join(root, "other-data");
      const sourceFile = path.join(root, "notes.txt");
      await Promise.all([mkdir(boardsFolder), mkdir(appDataFolder), mkdir(otherBoardsFolder), mkdir(otherAppDataFolder), writeFile(sourceFile, "hello\n")]);
      const store = new BoardStore(boardsFolder, { agentProgram: "fake", model: "m" }, appDataFolder);
      const storeOfB =
        installationOfB === "this" ? store : new BoardStore(otherBoardsFolder, { agentProgram: "fake", model: "m" }, otherAppDataFolder);
      const a = await store.createBoard({ name: "Board A", sourcePaths: [sourceFile], interestLine: "Study A" });
      const b = await storeOfB.createBoard({ name: "Board B", sourcePaths: [sourceFile], interestLine: "Study B" });
      await store.writeMemoryFile(a.id, "interest-profile", { text: "Study A\nAlso A\n" });
      const profileA = (await store.readBoard(a.id, null)).interestProfile;
      const profileB = (await storeOfB.readBoard(b.id, null)).interestProfile;
      assert.match(profileA, /Study A/);
      assert.match(profileB, /Study B/);

      await rename(path.join(boardsFolder, a.id), path.join(boardsFolder, "Board A moved"));
      await rename(path.join(storeOfB === store ? boardsFolder : otherBoardsFolder, b.id), path.join(boardsFolder, a.id));
      const folderOf = { A: "Board A moved", B: a.id };
      if (openingOrder[0] === "B deleted unopened") {
        await store.deleteBoard(folderOf.B);
        assert.equal((await store.readBoard(folderOf.A, null)).interestProfile, profileA);
        assert.equal((await store.listMemoryVersions(folderOf.A, "interest-profile")).length, 2);
        return;
      }
      const profiles = new Map<string, string>();
      for (const board of openingOrder) profiles.set(board, (await store.readBoard(folderOf[board], null)).interestProfile);
      assert.equal(profiles.get("A"), profileA);
      assert.equal(profiles.get("B"), profileB);

      await store.writeMemoryFile(folderOf.B, "interest-profile", { text: `${profileB}\nOnly B\n` });
      assert.doesNotMatch((await store.readBoard(folderOf.A, null)).interestProfile, /Only B/);
      assert.match((await store.readBoard(folderOf.B, null)).interestProfile, /Only B/);
      assert.equal((await store.listMemoryVersions(folderOf.A, "interest-profile")).length, 2);
    });
  }
}

test("a board folder whose folder number and board.json lead to the records of two different boards is not opened, and nothing is copied or changed", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-board-conflict-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const boardsFolder = path.join(root, "boards");
  const appDataFolder = path.join(root, "data");
  const sourceFile = path.join(root, "notes.txt");
  await Promise.all([mkdir(boardsFolder), mkdir(appDataFolder), writeFile(sourceFile, "hello\n")]);
  const store = new BoardStore(boardsFolder, { agentProgram: "fake", model: "m" }, appDataFolder);
  const a = await store.createBoard({ name: "Board A", sourcePaths: [sourceFile], interestLine: "Study A" });
  const b = await store.createBoard({ name: "Board B", sourcePaths: [sourceFile], interestLine: "Study B" });
  const boardFileA = JSON.parse(await readFile(path.join(boardsFolder, a.id, BOARD_FILE), "utf8")) as { stateId: string };
  const boardFileB = JSON.parse(await readFile(path.join(boardsFolder, b.id, BOARD_FILE), "utf8")) as Record<string, unknown>;
  await writeFile(path.join(boardsFolder, b.id, BOARD_FILE), JSON.stringify({ ...boardFileB, stateId: boardFileA.stateId }));
  const snapshot = async () => {
    const files = new Map<string, string>();
    for (const folder of [path.join(boardsFolder, b.id), appDataFolder]) {
      for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
        if (entry.isFile()) files.set(path.join(entry.parentPath, entry.name), await readFile(path.join(entry.parentPath, entry.name), "utf8"));
      }
    }
    return files;
  };
  const before = await snapshot();

  await assert.rejects(store.readBoard(b.id, null), (error: unknown) => {
    assert.ok(error instanceof BoardRecordsConflict);
    assert.equal(error.message, `Deep Dive did not open the folder "${b.id}" because it matches the records of two different boards. Nothing was changed.`);
    return true;
  });
  await assert.rejects(store.writeMemoryFile(b.id, "interest-profile", { text: "Changed\n" }), BoardRecordsConflict);
  await assert.rejects(store.syncMirrorsBeforeRun(path.join(boardsFolder, b.id)), BoardRecordsConflict);
  assert.deepEqual(await snapshot(), before);
  assert.match((await store.readBoard(a.id, null)).interestProfile, /Study A/);
});
