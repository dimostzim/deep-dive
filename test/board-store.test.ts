// Tests of the check of a run's files, which tells the server when to report the board again during a run.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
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

/** Where a board in the rename tests comes from: made in this installation, imported from another, or imported from an older installation whose board.json names no records. */
const ORIGINS = ["this", "another", "an older"] as const;
type Origin = (typeof ORIGINS)[number];

/** Two installations of the app, this one and another, with a text file to make boards from. */
async function makeInstallations(root: string) {
  const boardsFolder = path.join(root, "boards");
  const otherBoardsFolder = path.join(root, "other-boards");
  const sourceFile = path.join(root, "notes.txt");
  await Promise.all([mkdir(boardsFolder), mkdir(path.join(root, "data")), mkdir(otherBoardsFolder), mkdir(path.join(root, "other-data")), writeFile(sourceFile, "hello\n")]);
  const store = new BoardStore(boardsFolder, { agentProgram: "fake", model: "m" }, path.join(root, "data"));
  const otherStore = new BoardStore(otherBoardsFolder, { agentProgram: "fake", model: "m" }, path.join(root, "other-data"));
  /** Makes a board with this interest line where `origin` says, and returns its folder and its interest profile there. */
  const makeBoard = async (origin: Origin, name: string, interestLine: string) => {
    const madeBy = origin === "this" ? store : otherStore;
    const board = await madeBy.createBoard({ name, sourcePaths: [sourceFile], interestLine });
    const folder = path.join(origin === "this" ? boardsFolder : otherBoardsFolder, board.id);
    const profile = (await madeBy.readBoard(board.id, null)).interestProfile;
    if (origin === "an older") {
      const { stateId: _, ...withoutStateId } = JSON.parse(await readFile(path.join(folder, BOARD_FILE), "utf8")) as Record<string, unknown>;
      await writeFile(path.join(folder, BOARD_FILE), JSON.stringify(withoutStateId));
    }
    return { id: board.id, folder, profile };
  };
  /** Makes board A where `origin` says, moves it into this installation's boards folder, opens it there and changes its interest profile. */
  const makeOpenedBoardA = async (origin: Origin) => {
    const a = await makeBoard(origin, "Board A", "Study A");
    if (origin !== "this") await rename(a.folder, path.join(boardsFolder, a.id));
    await store.writeMemoryFile(a.id, "interest-profile", { text: "Study A\nAlso A\n" });
    const profileA = (await store.readBoard(a.id, null)).interestProfile;
    assert.match(profileA, /Study A/);
    return { id: a.id, profileA };
  };
  return { boardsFolder, store, makeBoard, makeOpenedBoardA };
}

for (const originOfA of ORIGINS) {
  for (const originOfB of ORIGINS) {
    for (const openingOrder of [["B", "A"], ["A", "B"], ["B deleted unopened", "A"]] as const) {
      test(`after board folder A from ${originOfA} installation is renamed and board B from ${originOfB} installation takes A's old name, each board keeps its own private records (${openingOrder.join(" then ")})`, async (t) => {
        const root = await mkdtemp(path.join(tmpdir(), "deep-dive-board-rename-"));
        t.after(() => rm(root, { recursive: true, force: true }));
        const { boardsFolder, store, makeBoard, makeOpenedBoardA } = await makeInstallations(root);
        const a = await makeOpenedBoardA(originOfA);
        const b = await makeBoard(originOfB, "Board B", "Study B");
        assert.match(b.profile, /Study B/);

        await rename(path.join(boardsFolder, a.id), path.join(boardsFolder, "Board A moved"));
        await rename(b.folder, path.join(boardsFolder, a.id));
        const folderOf = { A: "Board A moved", B: a.id };
        if (openingOrder[0] === "B deleted unopened") {
          await store.deleteBoard(folderOf.B);
          assert.equal((await store.readBoard(folderOf.A, null)).interestProfile, a.profileA);
          assert.equal((await store.listMemoryVersions(folderOf.A, "interest-profile")).length, 2);
          return;
        }
        const profiles = new Map<string, string>();
        for (const board of openingOrder) profiles.set(board, (await store.readBoard(folderOf[board], null)).interestProfile);
        assert.equal(profiles.get("A"), a.profileA);
        assert.equal(profiles.get("B"), b.profile);

        await store.writeMemoryFile(folderOf.B, "interest-profile", { text: `${b.profile}\nOnly B\n` });
        assert.doesNotMatch((await store.readBoard(folderOf.A, null)).interestProfile, /Only B/);
        assert.match((await store.readBoard(folderOf.B, null)).interestProfile, /Only B/);
        assert.equal((await store.listMemoryVersions(folderOf.A, "interest-profile")).length, 2);
      });
    }
  }
}

for (const originOfA of ORIGINS) {
  for (const originOfB of ORIGINS) {
    for (const isBOpened of [true, false]) {
      test(`after board folder A from ${originOfA} installation is moved outside the boards folder and board B from ${originOfB} installation is put at its old name and deleted${isBOpened ? " after it was opened" : " unopened"}, A keeps its private records once it is moved back`, async (t) => {
        const root = await mkdtemp(path.join(tmpdir(), "deep-dive-board-move-out-"));
        t.after(() => rm(root, { recursive: true, force: true }));
        const { boardsFolder, store, makeBoard, makeOpenedBoardA } = await makeInstallations(root);
        const a = await makeOpenedBoardA(originOfA);
        const b = await makeBoard(originOfB, "Board B", "Study B");

        await rename(path.join(boardsFolder, a.id), path.join(root, "Board A outside"));
        await rename(b.folder, path.join(boardsFolder, a.id));
        if (isBOpened) assert.equal((await store.readBoard(a.id, null)).interestProfile, b.profile);
        await store.deleteBoard(a.id);
        await rename(path.join(root, "Board A outside"), path.join(boardsFolder, "Board A back"));
        assert.equal((await store.readBoard("Board A back", null)).interestProfile, a.profileA);
        assert.equal((await store.listMemoryVersions("Board A back", "interest-profile")).length, 2);
      });
    }
  }
}

test("after board folder Study is renamed Original and a copy of it with its board.json takes the name Study, opening the copy first gives it records of its own", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-board-copy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { boardsFolder, store, makeOpenedBoardA } = await makeInstallations(root);
  const original = await makeOpenedBoardA("this");
  await rename(path.join(boardsFolder, original.id), path.join(boardsFolder, "Original"));
  await cp(path.join(boardsFolder, "Original"), path.join(boardsFolder, original.id), { recursive: true });

  assert.equal((await store.readBoard(original.id, null)).interestProfile, original.profileA);
  assert.equal((await store.readBoard("Original", null)).interestProfile, original.profileA);
  await store.writeMemoryFile(original.id, "interest-profile", { text: `${original.profileA}Only the copy\n` });
  assert.doesNotMatch((await store.readBoard("Original", null)).interestProfile, /Only the copy/);
  assert.equal((await store.listMemoryVersions("Original", "interest-profile")).length, 2);
});

test("records that an earlier version kept under the hash of a board folder's path go to an older board at that path only while no folder holds them, and never to a board imported there later", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-board-legacy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { boardsFolder, store, makeBoard, makeOpenedBoardA } = await makeInstallations(root);
  const stateRoot = path.join(root, "data", "board-state");
  /** Gives board A's records the name an earlier version gave them, the hash of the folder's path, as that version left them. */
  const keepUnderPathHash = async (folderName: string, isRecorded: boolean) => {
    const boardFile = JSON.parse(await readFile(path.join(boardsFolder, folderName, BOARD_FILE), "utf8")) as { name: string; createdAt: string; stateId: string };
    const realBoard = await realpath(path.join(boardsFolder, folderName));
    const pathHash = createHash("sha256").update(realBoard).digest("hex").slice(0, 32);
    await rename(path.join(stateRoot, boardFile.stateId), path.join(stateRoot, pathHash));
    const index = JSON.parse(await readFile(path.join(stateRoot, "folder-index.json"), "utf8")) as Record<string, string>;
    for (const [key, id] of Object.entries(index)) if (id === boardFile.stateId) index[key] = isRecorded ? pathHash : "";
    await writeFile(path.join(stateRoot, "folder-index.json"), JSON.stringify(Object.fromEntries(Object.entries(index).filter(([, id]) => id !== ""))));
    await writeFile(path.join(boardsFolder, folderName, BOARD_FILE), JSON.stringify(isRecorded ? { ...boardFile, stateId: pathHash } : { name: boardFile.name, createdAt: boardFile.createdAt }));
  };

  // Version 0.1.1: neither board.json nor the folder index names the records.
  const older = await makeOpenedBoardA("this");
  await keepUnderPathHash(older.id, false);
  assert.equal((await store.readBoard(older.id, null)).interestProfile, older.profileA);
  assert.equal((await store.listMemoryVersions(older.id, "interest-profile")).length, 2);

  // A board that an earlier version imported got the hash of its path; renamed, it keeps those records, and a board
  // imported later at its old path gets records of its own.
  await store.deleteBoard(older.id);
  const imported = await makeOpenedBoardA("another");
  await keepUnderPathHash(imported.id, true);
  await rename(path.join(boardsFolder, imported.id), path.join(boardsFolder, "Board A moved"));
  assert.equal((await store.readBoard("Board A moved", null)).interestProfile, imported.profileA);
  for (const origin of ["another", "an older"] as const) {
    const later = await makeBoard(origin, `Board ${origin}`, "Study B");
    await rename(later.folder, path.join(boardsFolder, imported.id));
    assert.equal((await store.readBoard(imported.id, null)).interestProfile, later.profile);
    await store.deleteBoard(imported.id);
  }
  assert.equal((await store.readBoard("Board A moved", null)).interestProfile, imported.profileA);
  assert.equal((await store.listMemoryVersions("Board A moved", "interest-profile")).length, 2);
});

test("at start, the app's staging folder that is a link to a folder elsewhere keeps that folder's files, and only the app's own temporary entries are removed from a real export folder", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-staging-link-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const boardsFolder = path.join(root, "boards");
  const appDataFolder = path.join(root, "data");
  const elsewhere = path.join(root, "elsewhere");
  await Promise.all([mkdir(boardsFolder), mkdir(path.join(appDataFolder, "export-staging"), { recursive: true }), mkdir(elsewhere)]);
  await writeFile(path.join(elsewhere, "thesis.docx"), "chapter 1\n");
  await mkdir(path.join(elsewhere, ".sources-being-copied-AbC123"));
  await symlink(elsewhere, path.join(appDataFolder, "staging"));
  await mkdir(path.join(appDataFolder, "export-staging", "export-AbC123"));
  await writeFile(path.join(appDataFolder, "export-staging", "notes.txt"), "mine\n");
  const store = new BoardStore(boardsFolder, { agentProgram: "fake", model: "m" }, appDataFolder);

  await store.removeUnfinishedSourceCopies();

  assert.deepEqual((await readdir(elsewhere)).sort(), [".sources-being-copied-AbC123", "thesis.docx"]);
  assert.equal(await readFile(path.join(elsewhere, "thesis.docx"), "utf8"), "chapter 1\n");
  assert.deepEqual(await readdir(path.join(appDataFolder, "export-staging")), ["notes.txt"]);
});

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
