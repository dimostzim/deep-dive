// Tests of the digest the app keeps of each source's contents, which ties a card to the version of the sources it was made from.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AgentRun, RunRequest } from "../src/agent-programs/agent-program.ts";
import { FakeAgentProgram } from "../src/agent-programs/fake-agent-program.ts";
import { BOARD_FILE, BoardStore, CARDS_FOLDER, readMemoryCheckCards, SOURCE_DIGESTS_FILE, SOURCES_FOLDER } from "../src/server/board-store.ts";
import { buildStyledSvg, CARD_STYLE, WONG_PALETTE } from "../src/server/figure-style.ts";
import { writeLineOfOrigin } from "../src/server/line-of-origin.ts";
import { pinUvDownload } from "../src/server/python-environment.ts";
import { RunController } from "../src/server/run-controller.ts";
import { writeTinyPaper } from "./tiny-paper.ts";

const UV_FOLDERS = [fileURLToPath(new URL("stand-in-uv", import.meta.url))];

/** A fake agent program that can do something, such as replace a source, once a run has started and before its agent program works. */
class ReplacingAgentProgram extends FakeAgentProgram {
  beforeRun: (() => Promise<void>) | undefined;

  constructor() {
    super([]);
  }

  override startRun(request: RunRequest, reportProgress: (message: string) => void): AgentRun {
    const beforeRun = this.beforeRun;
    this.beforeRun = undefined;
    if (beforeRun === undefined) return super.startRun(request, reportProgress);
    const done = beforeRun().then(() => super.startRun(request, reportProgress).done);
    return { done, stop: async () => {} };
  }
}

async function waitUntil(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, "the awaited condition did not hold within ten seconds");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const GROWTH_CSV = "strain,od600\nA,0.82\nB,0.61\n";
const OTHER_GROWTH_CSV = "strain,od600\nA,0.11\nB,0.95\n";

function computedCardHtml(title: string): string {
  const svg = buildStyledSvg(
    1,
    200,
    title,
    `<path class="axis" d="M 48 16 V 156 H 284"/>
<line class="tick" x1="44" y1="156" x2="48" y2="156"/><text class="tick-label" x="40" y="160" text-anchor="end">0</text>
<line class="tick" x1="44" y1="36" x2="48" y2="36"/><text class="tick-label" x="40" y="40" text-anchor="end">10</text>
<text class="axis-label" x="166" y="186" text-anchor="middle">Strain</text>
<rect x="116" y="52" width="100" height="104" fill="${WONG_PALETTE.blue}" data-tip="A: 0.82"/>`,
  );
  return `<!doctype html><html><head><meta name="card-width" content="1"><style>${CARD_STYLE}</style></head><body><div class="figure">${svg}</div><h1>${title}</h1><p>From growth.csv.</p></body></html>\n`;
}

// A 1x1 PNG, the crop of an extracted card.
const CROP_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
const EXTRACTED_CARD_HTML = `<!doctype html><html><head><meta name="card-width" content="1"><style>${CARD_STYLE}</style></head><body><div class="figure"><img src="data:image/png;base64,${CROP_PNG_BASE64}" alt="Figure 1a"></div><h1>Strain A doubles fastest</h1><p>From paper.pdf.</p></body></html>\n`;

// The card record that Claude Code with Haiku at low effort wrote for an extracted card: the source with the sources folder in front.
const EXTRACTED_RECORD_WITH_FOLDER = {
  kind: "extracted",
  agentProgram: "Claude Code",
  model: "claude-haiku-5-5",
  date: "2026-12-12",
  followUpQuestion: "How were the doubling times fitted from the growth curves, and over which OD range?",
  source: "sources/paper.pdf",
  page: 1,
  figure: "1a",
  caption: "a, Doubling time of each strain, from the slope of the growth curve in the exponential phase.",
};

const COMPUTED_RECORD = {
  kind: "computed" as const,
  agentProgram: "fake agent program",
  model: "fake-model",
  date: "2026-12-12",
  followUpQuestion: "Why?",
  code: "print(open('sources/growth.csv').read())",
  inputFiles: ["growth.csv"],
  packageVersions: { python: "3.12.7" },
};

describe("the version of the sources a card was made from", () => {
  let root: string;
  let boardsFolder: string;
  let appDataFolder: string;
  let store: BoardStore;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "deep-dive-source-versions-"));
    boardsFolder = path.join(root, "boards");
    appDataFolder = path.join(root, "data");
    await Promise.all([mkdir(boardsFolder), mkdir(appDataFolder), mkdir(path.join(root, "first")), mkdir(path.join(root, "second"))]);
    store = new BoardStore(boardsFolder, { agentProgram: "fake agent program", model: "fake-model", effort: "none" }, appDataFolder);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function createBoardWithGrowthCard(name: string): Promise<{ boardId: string; boardFolder: string }> {
    const growthFile = path.join(root, "first", "growth.csv");
    await writeFile(growthFile, GROWTH_CSV);
    const created = await store.createBoard({ name, sourcePaths: [growthFile], interestLine: "" });
    const boardFolder = path.join(boardsFolder, created.id);
    await writeFile(path.join(boardFolder, CARDS_FOLDER, "growth-card.html"), computedCardHtml("Growth by strain"));
    await writeFile(path.join(boardFolder, CARDS_FOLDER, "growth-card.json"), JSON.stringify(COMPUTED_RECORD));
    return { boardId: created.id, boardFolder };
  }

  async function shownCardIds(boardId: string): Promise<string[]> {
    return (await store.readBoard(boardId, null)).cards.map((card) => card.id);
  }

  test("a source removed and added again with other contents gets a fresh name and leaves the old card hidden; the same contents bring the card back", async () => {
    const { boardId } = await createBoardWithGrowthCard("Replaced table");
    assert.deepEqual(await shownCardIds(boardId), ["growth-card"]);

    await store.removeSource(boardId, "growth.csv");
    assert.deepEqual(await shownCardIds(boardId), []);

    const replacement = path.join(root, "second", "growth.csv");
    await writeFile(replacement, OTHER_GROWTH_CSV);
    assert.deepEqual(await store.addSources(boardId, [replacement]), ["growth 2.csv"]);
    assert.deepEqual(await shownCardIds(boardId), [], "a different table must not bring back the card made from the removed one");

    const restored = path.join(root, "first", "growth.csv");
    assert.deepEqual(await store.addSources(boardId, [restored]), ["growth.csv"]);
    assert.deepEqual(await shownCardIds(boardId), ["growth-card"], "the same table brings the card back");
  });

  test("a source changed in place hides the cards made from its earlier version, also on a board whose digests are computed on first read, and an edit of such a card does not show it again", async () => {
    const { boardId, boardFolder } = await createBoardWithGrowthCard("Changed table");
    // A board made by an earlier version has no digests: they are computed on its first read.
    const { stateId } = JSON.parse(await readFile(path.join(boardFolder, BOARD_FILE), "utf8")) as { stateId: string };
    await rm(path.join(appDataFolder, "board-state", stateId, SOURCE_DIGESTS_FILE), { force: true });
    assert.deepEqual(await shownCardIds(boardId), ["growth-card"]);

    await writeFile(path.join(boardFolder, SOURCES_FOLDER, "growth.csv"), OTHER_GROWTH_CSV);
    assert.deepEqual(await shownCardIds(boardId), [], "a card made from the earlier table must not be shown with the changed one");

    await writeFile(path.join(boardFolder, SOURCES_FOLDER, "growth.csv"), GROWTH_CSV);
    assert.deepEqual(await shownCardIds(boardId), ["growth-card"]);

    // A new date, the question the card answers or a new card file is no new analysis of the changed table.
    await writeFile(path.join(boardFolder, SOURCES_FOLDER, "growth.csv"), OTHER_GROWTH_CSV);
    for (const record of [{ ...COMPUTED_RECORD, date: "2026-12-13" }, { ...COMPUTED_RECORD, date: "2026-12-13", answers: "Which strain grows fastest?" }]) {
      await writeFile(path.join(boardFolder, CARDS_FOLDER, "growth-card.json"), JSON.stringify(record));
      // Also in the read that first sees the edited card, it was made from a changed source, so its finding may leave the findings note.
      assert.deepEqual([...(await readMemoryCheckCards(boardFolder, appDataFolder)).sourceChangedCardIds], ["growth-card"]);
      assert.deepEqual(await shownCardIds(boardId), [], `the card record ${JSON.stringify(record)} does not make the card from the changed table`);
      assert.deepEqual([...(await readMemoryCheckCards(boardFolder, appDataFolder)).sourceChangedCardIds], ["growth-card"]);
    }
    await writeFile(path.join(boardFolder, CARDS_FOLDER, "growth-card.html"), computedCardHtml("Growth by strain, relabelled"));
    assert.deepEqual(await shownCardIds(boardId), [], "a new card file does not make the card from the changed table");

    // The edited card was still made from the earlier table.
    await writeFile(path.join(boardFolder, SOURCES_FOLDER, "growth.csv"), GROWTH_CSV);
    assert.deepEqual(await shownCardIds(boardId), ["growth-card"]);
  });

  test("a remake of a card hidden by a changed source shows it again, and a card that a run made while its source was replaced is tied to the version the run started with", async (t) => {
    const agentProgram = new ReplacingAgentProgram();
    const runs = new RunController(store, [agentProgram], 5, { uvFolders: UV_FOLDERS, dataFolder: appDataFolder, uvDownload: pinUvDownload() });
    t.after(() => runs.stopRuns());
    const { boardId, boardFolder } = await createBoardWithGrowthCard("Remade card");
    const isIdle = () => !runs.hasAnyActiveRun(boardId);
    await store.recordCardAction(boardId, "growth-card", "pin");
    assert.deepEqual(await shownCardIds(boardId), ["growth-card"]);
    await writeFile(path.join(boardFolder, SOURCES_FOLDER, "growth.csv"), OTHER_GROWTH_CSV);
    assert.deepEqual((await store.readBoard(boardId, null)).hiddenPinnedCards?.map((card) => card.id), ["growth-card"]);

    agentProgram.remakeCards["growth-card"] = [{ id: "growth-card", html: computedCardHtml("Growth by strain, second table"), record: COMPUTED_RECORD }];
    const remake = await store.recordRemakeCard(boardId, "growth-card", "Use the new table", false);
    await runs.startTargetedRun(boardId, boardFolder, { kind: "remake-card", targetCardId: "growth-card", label: "Growth by strain", feedback: "Use the new table", logLineNumber: remake.lineNumber });
    await waitUntil(isIdle);
    assert.deepEqual(await shownCardIds(boardId), ["growth-card"], "the remade card was made from the second table");

    // The table is replaced after the prompt run started, before its card is written.
    agentProgram.promptCards = [{ id: "growth-again", html: computedCardHtml("Growth again"), record: COMPUTED_RECORD }];
    agentProgram.beforeRun = () => writeFile(path.join(boardFolder, SOURCES_FOLDER, "growth.csv"), GROWTH_CSV);
    const prompt = await store.recordPrompt(boardId, "plot growth again", undefined);
    await runs.startTargetedRun(boardId, boardFolder, { kind: "prompt", label: "plot growth again", promptText: "plot growth again", logLineNumber: prompt.lineNumber });
    await waitUntil(isIdle);
    assert.deepEqual(await shownCardIds(boardId), [], "both cards were made from the second table");
    await writeFile(path.join(boardFolder, SOURCES_FOLDER, "growth.csv"), OTHER_GROWTH_CSV);
    assert.deepEqual((await shownCardIds(boardId)).sort(), ["growth-again", "growth-card"]);
  });

  test("a source or a card named like a property of every object keeps its own version", async () => {
    const { boardId, boardFolder } = await createBoardWithGrowthCard("Built-in names");
    for (const name of ["constructor", "__proto__"]) await writeFile(path.join(boardFolder, SOURCES_FOLDER, name), GROWTH_CSV);
    for (const [cardId, source] of [["constructor", "constructor"], ["toString", "__proto__"]]) {
      await writeFile(path.join(boardFolder, CARDS_FOLDER, `${cardId}.html`), computedCardHtml(`Growth from ${source}`));
      await writeFile(path.join(boardFolder, CARDS_FOLDER, `${cardId}.json`), JSON.stringify({ ...COMPUTED_RECORD, inputFiles: [source] }));
    }
    assert.deepEqual((await shownCardIds(boardId)).sort(), ["constructor", "growth-card", "toString"]);
    const { stateId } = JSON.parse(await readFile(path.join(boardFolder, BOARD_FILE), "utf8")) as { stateId: string };
    const kept = JSON.parse(await readFile(path.join(appDataFolder, "board-state", stateId, SOURCE_DIGESTS_FILE), "utf8")) as {
      sources: Record<string, unknown>;
      cards: Record<string, unknown>;
    };
    assert.deepEqual(Object.keys(kept.sources).sort(), ["__proto__", "constructor", "growth.csv"]);
    assert.deepEqual(Object.keys(kept.cards).sort(), ["constructor", "growth-card", "toString"]);

    for (const name of ["constructor", "__proto__"]) await writeFile(path.join(boardFolder, SOURCES_FOLDER, name), OTHER_GROWTH_CSV);
    assert.deepEqual(await shownCardIds(boardId), ["growth-card"]);
    for (const name of ["constructor", "__proto__"]) await writeFile(path.join(boardFolder, SOURCES_FOLDER, name), GROWTH_CSV);
    assert.deepEqual((await shownCardIds(boardId)).sort(), ["constructor", "growth-card", "toString"]);
  });

  test("a card record that names a source with the sources folder in front names that file in the checker, the digests, the line of origin and the removal of the source, and no other path does", async () => {
    const paperFile = path.join(root, "first", "paper.pdf");
    const growthFile = path.join(root, "first", "growth.csv");
    await Promise.all([writeTinyPaper(paperFile), writeFile(growthFile, GROWTH_CSV)]);
    const created = await store.createBoard({ name: "Folder in front", sourcePaths: [paperFile, growthFile], interestLine: "" });
    const boardFolder = path.join(boardsFolder, created.id);
    const computedRecord = {
      ...COMPUTED_RECORD,
      inputFiles: ["./sources/growth.csv"],
      originalFigure: { source: "sources/paper.pdf", page: 1, figure: "Figure 1a" },
    };
    const writeCard = async (cardId: string, html: string, record: object) => {
      await writeFile(path.join(boardFolder, CARDS_FOLDER, `${cardId}.html`), html);
      await writeFile(path.join(boardFolder, CARDS_FOLDER, `${cardId}.json`), JSON.stringify(record));
    };
    await writeCard("s-918f79-fig1a", EXTRACTED_CARD_HTML, EXTRACTED_RECORD_WITH_FOLDER);
    await writeCard("growth-card", computedCardHtml("Growth by strain"), computedRecord);
    assert.deepEqual((await shownCardIds(created.id)).sort(), ["growth-card", "s-918f79-fig1a"]);
    assert.equal(writeLineOfOrigin(EXTRACTED_RECORD_WITH_FOLDER), "1a, paper.pdf, page 1");
    assert.equal(writeLineOfOrigin(computedRecord), "Computed from growth.csv, recreating Figure 1a, paper.pdf, page 1");

    const elsewhere = path.join(boardFolder, SOURCES_FOLDER, "paper.pdf");
    for (const source of ["sources/../sources/paper.pdf", "sources/./paper.pdf", elsewhere, "other/paper.pdf", "./paper.pdf", "sources//paper.pdf", "sources\\paper.pdf", "sources/missing.pdf", "sources/"]) {
      await writeCard("other-crop", EXTRACTED_CARD_HTML, { ...EXTRACTED_RECORD_WITH_FOLDER, source });
      await writeCard("other-growth", computedCardHtml("Growth again"), { ...COMPUTED_RECORD, inputFiles: [source.replace("paper.pdf", "growth.csv")] });
      assert.deepEqual((await shownCardIds(created.id)).sort(), ["growth-card", "s-918f79-fig1a"], `the source ${JSON.stringify(source)} is not a file in the sources folder`);
    }
    await Promise.all(["other-crop", "other-growth"].flatMap((cardId) => [".html", ".json"].map((extension) => rm(path.join(boardFolder, CARDS_FOLDER, `${cardId}${extension}`)))));

    await writeFile(path.join(boardFolder, SOURCES_FOLDER, "growth.csv"), OTHER_GROWTH_CSV);
    assert.deepEqual(await shownCardIds(created.id), ["s-918f79-fig1a"], "the computed card was made from the earlier growth.csv");
    await writeFile(path.join(boardFolder, SOURCES_FOLDER, "growth.csv"), GROWTH_CSV);
    await store.removeSource(created.id, "paper.pdf");
    assert.deepEqual(await shownCardIds(created.id), [], "both cards name paper.pdf, which is removed");
  });

  test("a board folder renamed outside the app keeps the versions its cards were made from", async () => {
    const { boardId, boardFolder } = await createBoardWithGrowthCard("Renamed board");
    assert.deepEqual(await shownCardIds(boardId), ["growth-card"]);
    const renamedId = `${boardId}-renamed`;
    await rename(boardFolder, path.join(boardsFolder, renamedId));
    await writeFile(path.join(boardsFolder, renamedId, SOURCES_FOLDER, "growth.csv"), OTHER_GROWTH_CSV);
    assert.deepEqual(await shownCardIds(renamedId), [], "the renamed board still knows the version its card was made from");
  });

  test("a pinned card whose source is removed is listed with why until it is unpinned, or until its card is gone", async () => {
    const { boardId, boardFolder } = await createBoardWithGrowthCard("Removed table");
    await writeFile(path.join(boardFolder, CARDS_FOLDER, "second-card.html"), computedCardHtml("Growth again"));
    await writeFile(path.join(boardFolder, CARDS_FOLDER, "second-card.json"), JSON.stringify(COMPUTED_RECORD));
    await store.recordCardAction(boardId, "growth-card", "pin");
    await store.recordCardAction(boardId, "second-card", "pin");

    await store.removeSource(boardId, "growth.csv");
    const hidden = await store.readBoard(boardId, null);
    assert.deepEqual(hidden.cards, []);
    assert.deepEqual(hidden.hiddenPinnedCards?.map((card) => card.id), ["second-card", "growth-card"]);

    await store.recordCardAction(boardId, "growth-card", "unpin");
    assert.deepEqual((await store.readBoard(boardId, null)).hiddenPinnedCards?.map((card) => card.id), ["second-card"]);
    await rm(path.join(boardFolder, CARDS_FOLDER, "second-card.html"));
    await rm(path.join(boardFolder, CARDS_FOLDER, "second-card.json"));
    assert.equal((await store.readBoard(boardId, null)).hiddenPinnedCards, undefined);
  });
});
