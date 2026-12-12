// Tests of the app's records of ended spec runs: the private record of each run, the board-folder mirrors made
// from them, and the one-time import of the manifests that older boards kept only in the board folder.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { mock, test, type TestContext } from "node:test";
import { BOARD_FILE, BoardStore, SPEC_RUNS_MIGRATED_MARKER, SPEC_RUNS_STATE_FOLDER } from "../src/server/board-store.ts";
import { JobStore, MAX_LEGACY_RUN_ENTRIES_EXAMINED, specRunFolder, type SpecRunEnding } from "../src/server/job-store.ts";
import type { SpecRunOutcome } from "../src/shared/api.ts";

const CHOICE = { agentProgram: "fake", model: "m" };

async function makeBoard(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-job-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const boardsFolder = path.join(root, "boards");
  const appDataFolder = path.join(root, "data");
  const sourceFile = path.join(root, "notes.txt");
  await Promise.all([mkdir(boardsFolder), mkdir(appDataFolder), writeFile(sourceFile, "hello\n")]);
  const boards = new BoardStore(boardsFolder, CHOICE, appDataFolder);
  const { id: boardId } = await boards.createBoard({ name: "Spec runs", sourcePaths: [sourceFile], interestLine: "" });
  const boardFolder = path.join(boardsFolder, boardId);
  const { stateId } = JSON.parse(await readFile(path.join(boardFolder, BOARD_FILE), "utf8")) as { stateId: string };
  const stateDir = path.join(appDataFolder, "board-state", stateId);
  /** A new JobStore and BoardStore on the same folders, as after the app quit and started again. */
  const restart = () => new JobStore(new BoardStore(boardsFolder, CHOICE, appDataFolder), appDataFolder);
  return { boardId, boardFolder, stateDir, jobs: new JobStore(boards, appDataFolder), restart };
}

async function writeSpec(boardFolder: string, specId: string): Promise<void> {
  await mkdir(path.join(boardFolder, "work/jobs"), { recursive: true });
  await writeFile(path.join(boardFolder, "work/jobs", `${specId}.md`), `# Spec ${specId}\n\n## Estimate\nabout 5-10 min\n`);
}

function ending(runId: string, startedAt: string, outcome: SpecRunOutcome = "done", cardIds: string[] = []): SpecRunEnding {
  return { runId, startedAt, outcome, agentProgram: "fake", model: "m", cardIds };
}

async function readJob(jobs: JobStore, boardId: string, specId: string) {
  const job = (await jobs.readJobs(boardId)).find((item) => item.id === specId);
  return { state: job?.state, lastRunId: job?.lastRun?.runId ?? null, lastOutcome: job?.lastRun?.outcome ?? null };
}

async function readIndexRunIds(boardFolder: string): Promise<string[]> {
  const index = JSON.parse(await readFile(path.join(boardFolder, "work/analyses/index.json"), "utf8")) as { runs: { runId: string }[] };
  return index.runs.map((run) => run.runId);
}

test("a completed run of a spec stays recorded when the agent left folders where its board-folder manifest and the analyses index go", async (t) => {
  const { boardId, boardFolder, jobs, restart } = await makeBoard(t);
  await writeSpec(boardFolder, "spec-a");
  await jobs.readJobs(boardId);
  const started = await jobs.startSpecRun(boardId, "spec-a", "tr-mirror1");
  await mkdir(path.join(boardFolder, started.runFolder, "manifest.json"));
  await mkdir(path.join(boardFolder, "work/analyses/index.json"), { recursive: true });
  const warn = mock.method(console, "warn", () => {});
  t.after(() => warn.mock.restore());

  await jobs.finishSpecRun(boardId, "spec-a", started, ending("tr-mirror1", "2026-12-11T10:00:00.000Z")).catch(() => {});

  const expected = { state: "done", lastRunId: "tr-mirror1", lastOutcome: "done" };
  assert.deepEqual(await readJob(jobs, boardId, "spec-a"), expected);
  assert.deepEqual(await readJob(restart(), boardId, "spec-a"), expected);
});

test("a completed run of a spec that the app recorded privately before it quit is reported with its outcome after a restart", async (t) => {
  const { boardId, boardFolder, jobs, restart } = await makeBoard(t);
  await writeSpec(boardFolder, "spec-a");
  await jobs.readJobs(boardId);
  const started = await jobs.startSpecRun(boardId, "spec-a", "tr-quit1");
  // The app quits after recording the run privately and before it writes the spec's new state.
  const writeState = mock.method(JobStore.prototype as unknown as { writeState: () => Promise<void> }, "writeState", async () => {
    throw new Error("The app quit.");
  });
  await assert.rejects(jobs.finishSpecRun(boardId, "spec-a", started, ending("tr-quit1", "2026-12-11T10:00:00.000Z", "stopped")));
  writeState.mock.restore();

  const expected = { state: "stopped", lastRunId: "tr-quit1", lastOutcome: "stopped" };
  assert.deepEqual(await readJob(restart(), boardId, "spec-a"), expected);
  assert.deepEqual(await readIndexRunIds(boardFolder), ["tr-quit1"]);
});

test("a completed run of a spec whose private record could not be written at its end keeps its outcome, and the next read of Jobs writes the record", async (t) => {
  const { boardId, boardFolder, jobs, restart } = await makeBoard(t);
  await writeSpec(boardFolder, "spec-a");
  await jobs.readJobs(boardId);
  const started = await jobs.startSpecRun(boardId, "spec-a", "tr-unwritten1");
  const writeRunRecord = mock.method(
    JobStore.prototype as unknown as { writeRunRecord: () => Promise<void> },
    "writeRunRecord",
    async () => {
      throw new Error("The disk is full.");
    },
    { times: 1 },
  );
  t.after(() => writeRunRecord.mock.restore());
  await assert.rejects(jobs.finishSpecRun(boardId, "spec-a", started, ending("tr-unwritten1", "2026-12-11T10:00:00.000Z")), /The disk is full\./);

  const expected = { state: "done", lastRunId: "tr-unwritten1", lastOutcome: "done" };
  assert.deepEqual(await readJob(jobs, boardId, "spec-a"), expected);
  assert.deepEqual(await readJob(restart(), boardId, "spec-a"), expected);
  assert.deepEqual(await readIndexRunIds(boardFolder), ["tr-unwritten1"]);
});

test("the record of a run whose outputs each cite the same many scripts stays under its size limit, lists each path once, and is read after a restart", async (t) => {
  const { boardId, boardFolder, stateDir, jobs, restart } = await makeBoard(t);
  const specId = "spec-with-a-longer-name";
  const runId = "tr-0123456789ab";
  await writeSpec(boardFolder, specId);
  await jobs.readJobs(boardId);
  const started = await jobs.startSpecRun(boardId, specId, runId);
  const runFolder = path.join(boardFolder, started.runFolder);
  const scripts = Array.from({ length: 100 }, (_, index) => `scripts/a${String(index).padStart(2, "0")}.py`);
  const outputs = Array.from({ length: 145 }, (_, index) => `outputs/o${String(index).padStart(3, "0")}.csv`);
  for (const file of [...scripts, ...outputs]) await writeFile(path.join(runFolder, file), "1\n");
  const described = outputs.map((file, index) => ({ file, description: `Table ${index}.`, scripts: index === 0 ? [scripts[0], scripts[0], `${started.runFolder}/${scripts[0]}`] : scripts }));
  const outputsText = JSON.stringify({ summary: "Many tables.", outputs: described });
  assert.ok(Buffer.byteLength(outputsText) < 256 * 1024, "the agent's outputs file is under its own limit");
  await writeFile(path.join(runFolder, "outputs.json"), outputsText);

  await jobs.finishSpecRun(boardId, specId, started, ending(runId, "2026-12-11T10:00:00.000Z"));

  const recordText = await readFile(path.join(stateDir, SPEC_RUNS_STATE_FOLDER, `${specId}.${runId}.json`), "utf8");
  assert.ok(Buffer.byteLength(recordText) <= 1024 * 1024, `the record holds ${Buffer.byteLength(recordText)} bytes`);
  const record = JSON.parse(recordText) as { outcome: string; summary: string; filesLeftOut?: number; outputs: { file: string; scripts: string[] }[] };
  assert.equal(record.outcome, "done");
  assert.equal(record.summary, "Many tables.");
  assert.ok((record.filesLeftOut ?? 0) > 0);
  for (const output of record.outputs) assert.equal(new Set(output.scripts).size, output.scripts.length, output.file);
  const expected = { state: "done", lastRunId: runId, lastOutcome: "done" };
  assert.deepEqual(await readJob(restart(), boardId, specId), expected);
});

test("the record of a run whose script imports a helper module lists neither the __pycache__ folder nor .pyc files among its scripts and outputs", async (t) => {
  const { boardId, boardFolder, stateDir, jobs } = await makeBoard(t);
  await writeSpec(boardFolder, "spec-a");
  await jobs.readJobs(boardId);
  const started = await jobs.startSpecRun(boardId, "spec-a", "tr-helper1");
  const runFolder = path.join(boardFolder, started.runFolder);
  await Promise.all([mkdir(path.join(runFolder, "scripts/__pycache__")), mkdir(path.join(runFolder, "outputs/__pycache__"))]);
  const files = ["scripts/fit.py", "scripts/helpers.py", "scripts/__pycache__/helpers.cpython-312.pyc", "scripts/stray.pyc", "outputs/rates.csv", "outputs/__pycache__/notes.txt", "outputs/old.pyc"];
  for (const file of files) await writeFile(path.join(runFolder, file), "1\n");
  await writeFile(
    path.join(runFolder, "outputs.json"),
    JSON.stringify({ outcome: "done", summary: "Rates.", outputs: [{ file: "outputs/rates.csv", description: "Rates.", scripts: ["scripts/fit.py", "scripts/__pycache__/helpers.cpython-312.pyc"] }] }),
  );

  await jobs.finishSpecRun(boardId, "spec-a", started, ending("tr-helper1", "2026-12-11T10:00:00.000Z"));

  const inRun = (file: string) => `${started.runFolder}/${file}`;
  const expected = { scripts: [inRun("scripts/fit.py"), inRun("scripts/helpers.py")], outputs: [{ file: inRun("outputs/rates.csv"), description: "Rates.", scripts: [inRun("scripts/fit.py")] }] };
  type Record = { runId: string; scripts: string[]; outputs: { file: string; description: string | null; scripts: string[] }[] };
  const listed = ({ scripts, outputs }: Record) => ({ scripts: [...scripts].sort(), outputs });
  const privateRecord = JSON.parse(await readFile(path.join(stateDir, SPEC_RUNS_STATE_FOLDER, "spec-a.tr-helper1.json"), "utf8")) as Record;
  const boardFolderManifest = JSON.parse(await readFile(path.join(runFolder, "manifest.json"), "utf8")) as Record;
  const index = JSON.parse(await readFile(path.join(boardFolder, "work/analyses/index.json"), "utf8")) as { runs: Record[] };
  assert.deepEqual(listed(privateRecord), expected, "the private record");
  assert.deepEqual(listed(boardFolderManifest), expected, "manifest.json");
  assert.deepEqual(listed(index.runs.find((run) => run.runId === "tr-helper1")!), expected, "the analyses index");
});

test("a spec's last run stays in Jobs and in the analyses index after many large runs of another spec", { timeout: 300_000 }, async (t) => {
  const { boardId, boardFolder, jobs, restart } = await makeBoard(t);
  await writeSpec(boardFolder, "spec-old");
  await writeSpec(boardFolder, "spec-busy");
  await jobs.readJobs(boardId);
  const oldStarted = await jobs.startSpecRun(boardId, "spec-old", "tr-old");
  await jobs.finishSpecRun(boardId, "spec-old", oldStarted, ending("tr-old", "2026-12-11T09:00:00.000Z"));
  // Each run of the busy spec describes its output in about 240 KiB, so together they pass 8 MiB.
  const description = "x".repeat(240 * 1024);
  const busyRuns = 36;
  for (let index = 0; index < busyRuns; index++) {
    const runId = `tr-busy${String(index).padStart(2, "0")}`;
    const started = await jobs.startSpecRun(boardId, "spec-busy", runId);
    const runFolder = path.join(boardFolder, started.runFolder);
    await writeFile(path.join(runFolder, "outputs", "table.csv"), "a\n1\n");
    await writeFile(path.join(runFolder, "outputs.json"), JSON.stringify({ summary: "Busy.", outputs: [{ file: "outputs/table.csv", description, scripts: [] }] }));
    const startedAt = new Date(Date.parse("2026-12-11T10:00:00.000Z") + index * 60_000).toISOString();
    await jobs.finishSpecRun(boardId, "spec-busy", started, ending(runId, startedAt));
  }

  const expected = { state: "done", lastRunId: "tr-old", lastOutcome: "done" };
  assert.deepEqual(await readJob(jobs, boardId, "spec-old"), expected);
  assert.deepEqual(await readJob(restart(), boardId, "spec-old"), expected);
  const indexed = await readIndexRunIds(boardFolder);
  assert.equal(indexed[0], `tr-busy${busyRuns - 1}`);
  assert.ok(indexed.includes("tr-old"), "the analyses index lists the last run of every spec");
});

test("a new board never imports board-folder manifests; an older board imports them once and within bounds, and a damaged private record is kept and never replaced", async (t) => {
  const { boardId, boardFolder, stateDir, jobs, restart } = await makeBoard(t);
  const warn = mock.method(console, "warn", () => {});
  t.after(() => warn.mock.restore());
  const plantManifest = async (specId: string, runId: string, cardIds: string[]) => {
    const runFolder = path.join(boardFolder, specRunFolder(specId, runId));
    await mkdir(runFolder, { recursive: true });
    const manifest = { specId, title: specId, runId, startedAt: "2026-12-11T08:00:00.000Z", endedAt: "2026-12-11T08:10:00.000Z", outcome: "done", agentProgram: null, model: null, summary: null, scripts: [], outputs: [], cardIds };
    await writeFile(path.join(runFolder, "manifest.json"), JSON.stringify(manifest));
  };
  await writeSpec(boardFolder, "spec-a");
  await writeSpec(boardFolder, "spec-z");
  await plantManifest("spec-a", "tr-planted", ["forged-card"]);
  assert.deepEqual(await readJob(jobs, boardId, "spec-a"), { state: "proposed", lastRunId: null, lastOutcome: null });

  // An older board: no marker and no private records yet. Its listing is examined in name order and only up to the bound.
  await rm(path.join(stateDir, SPEC_RUNS_MIGRATED_MARKER), { force: true });
  await rm(path.join(stateDir, SPEC_RUNS_STATE_FOLDER), { recursive: true, force: true });
  for (let index = 0; index < MAX_LEGACY_RUN_ENTRIES_EXAMINED; index++) {
    await mkdir(path.join(boardFolder, specRunFolder("spec-m", `tr-empty${String(index).padStart(5, "0")}`)), { recursive: true });
  }
  await plantManifest("spec-z", "tr-beyond", ["beyond-bound"]);
  const legacy = restart();
  assert.deepEqual(await readJob(legacy, boardId, "spec-a"), { state: "proposed", lastRunId: "tr-planted", lastOutcome: "done" });
  assert.deepEqual(await readJob(legacy, boardId, "spec-z"), { state: "proposed", lastRunId: null, lastOutcome: null });

  // After the import, the board-folder copies are never read again, and a damaged private record is kept as it is.
  await plantManifest("spec-z", "tr-later", ["later-card"]);
  const recordPath = path.join(stateDir, SPEC_RUNS_STATE_FOLDER, "spec-a.tr-planted.json");
  await writeFile(recordPath, "{ damaged");
  const reopened = restart();
  assert.deepEqual(await readJob(reopened, boardId, "spec-a"), { state: "proposed", lastRunId: null, lastOutcome: null });
  assert.deepEqual(await readJob(reopened, boardId, "spec-z"), { state: "proposed", lastRunId: null, lastOutcome: null });
  assert.equal(await readFile(recordPath, "utf8"), "{ damaged");
  assert.ok(warn.mock.calls.some((call) => String(call.arguments[0]).includes("spec-a.tr-planted.json")));
});
