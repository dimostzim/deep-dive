// Tests of the digest the app keeps of each source's contents, which ties a card to the version of the sources it was made from.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { BOARD_FILE, BoardStore, CARDS_FOLDER, SOURCE_DIGESTS_FILE, SOURCES_FOLDER } from "../src/server/board-store.ts";
import { buildStyledSvg, CARD_STYLE, WONG_PALETTE } from "../src/server/figure-style.ts";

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

const COMPUTED_RECORD = {
  kind: "computed",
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
    store = new BoardStore(boardsFolder, { agentProgram: "fake agent program", model: "fake-model" }, appDataFolder);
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

  test("a source changed in place hides the cards made from its earlier version, also on a board whose digests are computed on first read", async () => {
    const { boardId, boardFolder } = await createBoardWithGrowthCard("Changed table");
    // A board made by an earlier version has no digests: they are computed on its first read.
    const { stateId } = JSON.parse(await readFile(path.join(boardFolder, BOARD_FILE), "utf8")) as { stateId: string };
    await rm(path.join(appDataFolder, "board-state", stateId, SOURCE_DIGESTS_FILE), { force: true });
    assert.deepEqual(await shownCardIds(boardId), ["growth-card"]);

    await writeFile(path.join(boardFolder, SOURCES_FOLDER, "growth.csv"), OTHER_GROWTH_CSV);
    assert.deepEqual(await shownCardIds(boardId), [], "a card made from the earlier table must not be shown with the changed one");

    await writeFile(path.join(boardFolder, SOURCES_FOLDER, "growth.csv"), GROWTH_CSV);
    assert.deepEqual(await shownCardIds(boardId), ["growth-card"]);

    // A card made again from the changed table is shown.
    await writeFile(path.join(boardFolder, SOURCES_FOLDER, "growth.csv"), OTHER_GROWTH_CSV);
    await writeFile(path.join(boardFolder, CARDS_FOLDER, "growth-card.json"), JSON.stringify({ ...COMPUTED_RECORD, date: "2026-12-13" }));
    assert.deepEqual(await shownCardIds(boardId), ["growth-card"]);

    // So is a card made again with the same card record, such as on the same day with the same code, and a new card file.
    await writeFile(path.join(boardFolder, SOURCES_FOLDER, "growth.csv"), GROWTH_CSV);
    assert.deepEqual(await shownCardIds(boardId), []);
    await writeFile(path.join(boardFolder, CARDS_FOLDER, "growth-card.html"), computedCardHtml("Growth by strain, first table"));
    assert.deepEqual(await shownCardIds(boardId), ["growth-card"]);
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
