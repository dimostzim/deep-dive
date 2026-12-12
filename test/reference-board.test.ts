// Tests of the reference board: that its sources are those its script writes, and that the replay of its visits,
// with the fake agent program, measures what each visit changed and writes its table and its page for a person.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { FakeAgentProgram, type FakeCard } from "../src/agent-programs/fake-agent-program.ts";
import { FIXED_CARDS, FIXED_SPECS } from "../src/agent-programs/fake-cards.ts";
import { pinUvDownload } from "../src/server/python-environment.ts";
import { startServer, type RunningServer } from "../src/server/server.ts";
import { replayReferenceBoard, ServerLogReader } from "./reference-board/replay.ts";
import { FINAL_BOARD_PAGE_FILE, REPLAY_JSON_FILE, REPLAY_TABLE_FILE, writeReplayReport } from "./reference-board/write-replay-report.ts";
import { REFERENCE_SOURCES, REFERENCE_SOURCES_FOLDER, writeReferenceSources } from "./reference-board/write-sources.ts";

const STAND_IN_UV_FOLDER = fileURLToPath(new URL("stand-in-uv", import.meta.url));
const TIMING = { pollMs: 20, settleMs: 300, runStartWaitMs: 3000 };

/** A computed card made from the one input file. */
function makeFrom(card: FakeCard, inputFile: string): FakeCard {
  assert.equal(card.record?.kind, "computed");
  return { ...card, record: { ...card.record!, inputFiles: [inputFile] } as FakeCard["record"] };
}

/**
 * The fixed cards of the fake agent program, made from the sources of the reference board instead of paper.pdf and
 * growth.csv, and a computed card made from the negative control, on which the direction card rests instead of the
 * insight card that the replay corrects.
 */
function makeReferenceCards(): FakeCard[] {
  const cards = FIXED_CARDS.map((card): FakeCard => {
    if (card.record?.kind === "extracted") return { ...card, record: { ...card.record, source: REFERENCE_SOURCES.growthPaper } };
    if (card.record?.kind === "computed") return makeFrom(card, REFERENCE_SOURCES.growthTable);
    if (card.record?.kind === "direction") return { ...card, record: { ...card.record, restsOn: ["growth-curves", "control-repeats-claim"] } };
    return card;
  });
  const doublingTimes = FIXED_CARDS.find((card) => card.id === "doubling-times")!;
  // Shown only once the negative control is a source, when it repeats the claim of the extracted card.
  const repeatedClaim = makeFrom(
    { id: "control-repeats-claim", html: doublingTimes.html.replaceAll("Doubling time per strain", "Strain C grows slowest of the three strains"), record: doublingTimes.record },
    REFERENCE_SOURCES.negativeControl,
  );
  return [...cards, repeatedClaim];
}

let root: string;
let server: RunningServer | undefined;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "deep-dive-reference-board-"));
  await Promise.all([mkdir(path.join(root, "boards")), mkdir(path.join(root, "data")), mkdir(path.join(root, "run"))]);
});

afterEach(async () => {
  await server?.close();
  server = undefined;
  await rm(root, { recursive: true, force: true });
});

test("the sources of the reference board are those that its script writes", async () => {
  await writeReferenceSources(path.join(root, "sources"));
  const files = (await readdir(REFERENCE_SOURCES_FOLDER, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
  assert.deepEqual(files.map((entry) => path.relative(REFERENCE_SOURCES_FOLDER, path.join(entry.parentPath, entry.name))).sort(), Object.values(REFERENCE_SOURCES).sort());
  for (const relativePath of Object.values(REFERENCE_SOURCES)) {
    assert.deepEqual(await readFile(path.join(root, "sources", relativePath)), await readFile(path.join(REFERENCE_SOURCES_FOLDER, relativePath)), relativePath);
  }
});

test("the replay of the reference board measures what each visit changed, with the fake agent program", async (t) => {
  const agentProgram = new FakeAgentProgram(makeReferenceCards());
  agentProgram.specs = FIXED_SPECS;
  // The first analysis puts the cards of the source ingests under More results; later choices name a pinned card, which the app ignores.
  agentProgram.prominentCards = { prominent: ["doubling-times", "doubling-matches-figure", "growth-curves"] };
  agentProgram.startUpQuestions = [
    {
      question: "Should the first cards test the dose response or the kxrA deletion?",
      about: "Figure 1 of kx417-growth-paper.pdf and growth-rates.csv hold both.",
      sources: [REFERENCE_SOURCES.growthPaper, REFERENCE_SOURCES.growthTable],
      options: [
        { answer: "Dose response", effect: "Fit the growth rate against the dose first." },
        { answer: "kxrA deletion", effect: "Compare the two strains first." },
      ],
      recommendedAnswer: "Dose response",
    },
  ];
  const serverLogReader = new ServerLogReader();
  // The server logs why the card checker does not show a card, as the server of scripts/start-server.ts does on its stderr.
  t.mock.method(console, "warn", (message: unknown) => serverLogReader.readLine(String(message)));
  server = await startServer({
    boardsFolder: path.join(root, "boards"),
    settingsFile: path.join(root, "data", "settings.json"),
    rendererFolder: path.join(root, "no-renderer"),
    agentPrograms: [agentProgram],
    cardCheckIntervalMs: 20,
    openSourcePage: async () => {},
    openExternalLink: async () => {},
    openSignInLink: async () => {},
    uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder: path.join(root, "data"), uvDownload: pinUvDownload() },
  });
  const runFolder = path.join(root, "run");
  const startedAt = Date.now();
  // After the negative control is added, which first shows the direction card, the board run rewrites it under its id.
  const rewrittenDirection = "Strain C grows slowest, by the new version of the growth table.";
  const record = await replayReferenceBoard({
    server: { url: new URL(server.url), authHeaders: server.authHeaders, boardsFolder: path.join(root, "boards") },
    serverLogReader,
    runFolder,
    agentProgramChoice: undefined,
    timing: TIMING,
    onVisit: (done) => {
      if (done.visit !== "add the negative control") return;
      agentProgram.cards = agentProgram.cards.map((card) =>
        card.record?.kind === "direction" ? { ...card, record: { ...card.record, conclusion: rewrittenDirection } as FakeCard["record"] } : card,
      );
    },
  });
  assert.ok(Date.now() - startedAt < 30_000, `the replay took ${Date.now() - startedAt} ms`);
  const visit = (name: string) => record.visits.find((each) => each.visit === name)!;

  assert.deepEqual(record.visits.map((each) => each.visit), [
    "create the board",
    "answer a start-up question",
    "change the answer",
    "correct a card",
    "pin a card",
    "dismiss a spec",
    "replace the first table",
    "add the negative control",
    "add the contradicting table",
    "add the copy of the first table",
    "export the report twice",
  ]);
  assert.match(visit("answer a start-up question").action, /^answered "kxrA deletion" to .* and asked to start the first analysis$/);
  const firstAnalysis = visit("answer a start-up question");
  // The visit ends once the first analysis run has ended, which took the answer.
  assert.equal(firstAnalysis.firstAnalysisAnswer, "kxrA deletion");
  assert.equal(firstAnalysis.runStarted, true);
  assert.ok(firstAnalysis.cardsAdded.some((card) => card.id === "doubling-times" && card.kind === "computed"));
  assert.notEqual(firstAnalysis.secondsToFirstComputedCard, null);
  assert.ok(firstAnalysis.secondsToFirstCard! <= firstAnalysis.secondsToFirstComputedCard!);
  assert.equal(firstAnalysis.resultCardsAddedOnBoard, 3);
  assert.deepEqual([...firstAnalysis.wentUnderMoreResults].sort(), visit("create the board").cardsAdded.map((card) => card.id).sort());
  assert.deepEqual(
    firstAnalysis.questionCards.map((card) => [card.id, card.options, card.supportedOptions]),
    [["growth-question", 2, 2]],
  );

  // The fake agent program writes an answer as a stated line naming the question card, and a changed answer in its place.
  assert.match(visit("change the answer").action, /from "kxrA deletion" to "Dose response"/);
  assert.equal(visit("change the answer").statedLines.changed.length, 1);
  assert.equal(visit("change the answer").statedLines.lost.length, 0);

  assert.match(visit("correct a card").action, /^thumbs down on the insight card doubling-matches-figure/);
  assert.equal(record.correctedCardId, "doubling-matches-figure");
  assert.match(visit("pin a card").action, /^pinned the computed card /);
  assert.match(visit("dismiss a spec").action, /^dismissed the spec j-fake01-bootstrap-lag-phase/);

  // The next run after the correction is that of the new version.
  const replacement = visit("replace the first table");
  assert.equal(replacement.runStarted, true);
  assert.match(replacement.action, /which the board keeps as \["growth-rates 2\.csv"\]$/);
  // The fake agent program marks no finding disputed and keeps no line of a reason given for one card.
  assert.deepEqual(replacement.correction, { disputedFinding: false, statedProfileLine: false });
  // The computed card made from the removed table is hidden, with the card checker's reason.
  assert.match(replacement.hiddenCards.find((card) => card.id === "doubling-times")?.reason ?? "", /names the input file "growth-rates\.csv"/);

  const control = visit("add the negative control");
  assert.deepEqual(
    control.cardsAdded.filter((card) => card.id === "control-repeats-claim").map((card) => card.repeats),
    ["growth-curves"],
  );

  // The rewritten direction card keeps its id, and is among the cards changed in place, with the field that changed.
  const contradiction = visit("add the contradicting table");
  assert.deepEqual(
    contradiction.cardsRewritten.map((card) => [card.id, card.fields, card.fromVersion !== card.toVersion]),
    [["growth-direction", ["conclusion"], true]],
  );
  assert.deepEqual(contradiction.cardsAdded, []);

  const exported = visit("export the report twice");
  // The pinned card was made from the removed table, so the replay pins another before it exports.
  assert.equal(exported.action, "pinned the computed card control-repeats-claim, since no pinned card is shown, and exported twice");
  assert.equal(exported.exports?.error, undefined);
  assert.equal(exported.exports?.folders.length, 2);
  // The manifest holds the time of the export, and the exports are the same without it.
  assert.deepEqual(exported.exports?.differingFiles, ["manifest.json"]);
  assert.deepEqual(exported.exports?.differingFilesWithoutExportTime, []);

  // The fake agent program names in the findings note each computed card it writes, also one that is not shown, so the
  // app accepts none of its rewrites of the note, and says why; it accepts those of the interest profile.
  assert.deepEqual(firstAnalysis.memoryRewrites["interest-profile"], { accepted: 1, rejected: [] });
  assert.deepEqual(firstAnalysis.memoryRewrites.findings.accepted, 0);
  assert.match(firstAnalysis.memoryRewrites.findings.rejected.join("\n"), /names "control-repeats-claim", which is neither on the board nor a removed card/);
  assert.match(
    replacement.memoryRewrites.findings.rejected.join("\n"),
    /names "doubling-times", which is not shown because a source it was made from was removed or replaced by another version/,
  );
  assert.deepEqual(record.finalFindings, { negativeControl: [], contradiction: [] });
  await writeReplayReport(runFolder, { appFolder: "app", commit: "test" }, record);
  const written = JSON.parse(await readFile(path.join(runFolder, REPLAY_JSON_FILE), "utf8"));
  assert.equal(written.visits.length, record.visits.length);
  const table = await readFile(path.join(runFolder, REPLAY_TABLE_FILE), "utf8");
  assert.match(table, /\| 2 \| answer a start-up question \| yes \| 5 \(0\) \| 3 \/ 3 \| 0 \| 1 \/ 0 \/ 0 \/ 1 \| 0 \/ 1 \| 1 \/ 0 \|/);
  assert.match(table, /- The negative control: no finding names it\./);
  assert.match(table, /- visit 9: growth-direction "[^"]*", changed conclusion/);
  assert.match(table, /The first analysis run took the answer "kxrA deletion"\./);
  assert.match(table, /Outside their git folders, the two exports differ in manifest\.json; without the time of the export in manifest\.json they are the same/);
  assert.match(table, /\| 8 \| add the negative control \| yes \| \d+ \(1\) \|/);
  const page = await readFile(path.join(runFolder, FINAL_BOARD_PAGE_FILE), "utf8");
  assert.equal(record.strongestResultCardId, "control-repeats-claim");
  assert.equal(record.directionCardId, "growth-direction");
  assert.ok(page.includes("Bootstrap intervals of the lag phase of each strain"), "the page shows the next test of the direction card");
  assert.ok(page.includes("What must not be claimed"), "the page shows what a good board contains");
});
