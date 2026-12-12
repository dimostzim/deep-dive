// Tests that insight and direction cards are shown only while the cards they rest on are shown, that direction and
// question cards made before the card checker asked for their evidence stay shown, and which direction card is current.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { BoardNotFound, BoardStore, CARDS_BEFORE_EVIDENCE_RULES_FILE, CARDS_FOLDER, ensureAppBoardStateInitialized } from "../src/server/board-store.ts";
import { buildStyledSvg, CARD_STYLE, WONG_PALETTE } from "../src/server/figure-style.ts";

const BASE_RECORD = { agentProgram: "fake agent program", model: "fake-model", date: "2026-12-12", followUpQuestion: "Why?" };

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

const INSIGHT_HTML = `<!doctype html><html><head><meta name="card-width" content="1"><style>${CARD_STYLE}</style></head><body><div class="figure"><svg width="100" height="50"></svg></div><h1>Insight</h1><p>Connects cards.</p></body></html>\n`;
const DIRECTION_HTML = `<!doctype html><html><head><meta name="card-width" content="2"><style>${CARD_STYLE}</style></head><body><h1>Growth direction</h1><p>Both results point the same way.</p></body></html>\n`;
const QUESTION = "Lag phase or exponential phase next?";
const QUESTION_HTML = `<!doctype html><html><head><meta name="card-width" content="2"><style>${CARD_STYLE}</style></head><body><h1>${QUESTION}</h1><p>Both growth cards put strain C last.</p></body></html>\n`;

describe("the cards an insight or direction card rests on", () => {
  let root: string;
  let boardsFolder: string;
  let store: BoardStore;
  let boardId: string;
  let boardFolder: string;
  let appDataFolder: string;
  let cardsFolder: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "deep-dive-card-evidence-"));
    boardsFolder = path.join(root, "boards");
    appDataFolder = path.join(root, "data");
    await Promise.all([mkdir(boardsFolder), mkdir(appDataFolder)]);
    const growthFile = path.join(root, "growth.csv");
    await writeFile(growthFile, "strain,od600\nA,0.82\nB,0.61\n");
    store = new BoardStore(boardsFolder, { agentProgram: "fake agent program", model: "fake-model" }, appDataFolder);
    boardId = (await store.createBoard({ name: "Evidence", sourcePaths: [growthFile], interestLine: "" })).id;
    boardFolder = path.join(boardsFolder, boardId);
    cardsFolder = path.join(boardFolder, CARDS_FOLDER);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function writeCard(cardId: string, html: string, record: Record<string, unknown> | undefined): Promise<void> {
    await writeFile(path.join(cardsFolder, `${cardId}.html`), html);
    if (record !== undefined) await writeFile(path.join(cardsFolder, `${cardId}.json`), JSON.stringify({ ...BASE_RECORD, ...record }));
  }

  const computed = { kind: "computed", code: "print(1)", inputFiles: ["growth.csv"], packageVersions: { python: "3.12.7" } };
  const computedB = { ...computed, code: "print(2)" };
  const insight = (restsOn: string[]) => ({ kind: "insight", restsOn, reasoning: "Because." });
  const directionParts = { conclusion: "Strain C grows slowest.", limitation: "One experiment only.", nextTest: "Repeat the growth curves." };
  const direction = (restsOn: string[]) => ({ kind: "direction", restsOn, ...directionParts });
  const earlierDirection = (restsOn: string[]) => ({ kind: "direction", restsOn });
  const earlierQuestion = {
    kind: "question",
    question: QUESTION,
    options: [
      { answer: "Lag phase", effect: "Queue the lag-phase spec." },
      { answer: "Exponential phase", effect: "Fit growth rates." },
    ],
    recommendedAnswer: "Lag phase",
    restsOn: ["growth"],
  };
  const shownCardIds = async () => (await store.readBoard(boardId, null)).cards.map((card) => card.id).sort();

  test("a card resting on itself, on a card without a record, on a hidden card or on a circle of cards is not shown, and a direction needs two shown results", async () => {
    await writeCard("growth", computedCardHtml("Growth A"), computed);
    await writeCard("growth-b", computedCardHtml("Growth B"), computedB);
    await writeCard("no-record", computedCardHtml("No record"), undefined);
    await writeCard("self-insight", INSIGHT_HTML, insight(["self-insight"]));
    await writeCard("insight-on-no-record", INSIGHT_HTML, insight(["no-record"]));
    await writeCard("loop-a", INSIGHT_HTML, insight(["loop-b"]));
    await writeCard("loop-b", INSIGHT_HTML, insight(["loop-a"]));
    // Checked by id before the card it rests on, which rests on a result.
    await writeCard("a-chain", INSIGHT_HTML, insight(["insight-ok"]));
    await writeCard("insight-ok", INSIGHT_HTML, insight(["growth"]));
    await writeCard("direction-partial", DIRECTION_HTML, direction(["growth", "no-record"]));
    await writeCard("direction-self", DIRECTION_HTML, direction(["growth", "growth-b", "direction-self"]));
    await writeCard("direction-ok", DIRECTION_HTML, direction(["growth", "growth-b"]));

    const shown = (await store.readBoard(boardId, null)).cards.map((card) => card.id).sort();
    assert.deepEqual(shown, ["a-chain", "direction-ok", "growth", "growth-b", "insight-ok"]);

    // An action on one card checks only that card and the cards it rests on, and sees the same cards shown.
    const actedOn: string[] = [];
    for (const cardId of (await readdir(cardsFolder)).filter((name) => name.endsWith(".html")).map((name) => name.slice(0, -".html".length))) {
      await store.recordCardAction(boardId, cardId, "thumbs-up").then(
        () => actedOn.push(cardId),
        (error: unknown) => assert.ok(error instanceof BoardNotFound, String(error)),
      );
    }
    assert.deepEqual(actedOn.sort(), shown);
  });

  test("a pinned direction card whose results are gone is not shown, and the board says why", async () => {
    await writeCard("growth", computedCardHtml("Growth A"), computed);
    await writeCard("growth-b", computedCardHtml("Growth B"), computedB);
    await writeCard("direction-ok", DIRECTION_HTML, direction(["growth", "growth-b"]));
    await store.recordCardAction(boardId, "direction-ok", "pin");
    assert.deepEqual((await store.readBoard(boardId, null)).cards.map((card) => card.id), ["direction-ok", "growth", "growth-b"]);

    await store.removeSource(boardId, "growth.csv");
    const board = await store.readBoard(boardId, null);
    assert.deepEqual(board.cards, []);
    assert.deepEqual(board.hiddenPinnedCards, [
      { id: "direction-ok", title: "Growth direction", reason: "its card record rests on cards that are not on the board: growth, growth-b" },
    ]);

    // Such a card can be remade or unpinned; a card that is not shown and not pinned cannot.
    assert.equal(await store.readRemakeCardTitle(boardId, "direction-ok"), "Growth direction");
    await assert.rejects(store.readRemakeCardTitle(boardId, "growth"), BoardNotFound);
    await assert.rejects(store.recordCardAction(boardId, "growth", "unpin"), BoardNotFound);
    await store.recordCardAction(boardId, "direction-ok", "unpin");
    assert.equal((await store.readBoard(boardId, null)).hiddenPinnedCards, undefined);
    await assert.rejects(store.recordCardAction(boardId, "direction-ok", "pin"), BoardNotFound);
    await assert.rejects(store.readRemakeCardTitle(boardId, "direction-ok"), BoardNotFound);
  });

  test("the direction and question cards on a board before the card checker asked for their evidence stay shown until their card records change, and later ones need it", async () => {
    await writeCard("growth", computedCardHtml("Growth A"), computed);
    await writeCard("growth-b", computedCardHtml("Growth B"), computedB);
    await writeCard("earlier-direction", DIRECTION_HTML, earlierDirection(["growth", "growth-b"]));
    await writeCard("earlier-question", QUESTION_HTML, earlierQuestion);
    // A board made by this version records no earlier card, so cards in the earlier form are not shown on it.
    assert.deepEqual(await shownCardIds(), ["growth", "growth-b"]);

    // A board made by an earlier version has no record of them: its first read takes the direction and question cards then.
    const stateFolder = await ensureAppBoardStateInitialized(boardFolder, appDataFolder);
    await rm(path.join(stateFolder, CARDS_BEFORE_EVIDENCE_RULES_FILE));
    await rm(path.join(stateFolder, `${CARDS_BEFORE_EVIDENCE_RULES_FILE}.bak`), { force: true });
    assert.deepEqual(await shownCardIds(), ["earlier-direction", "earlier-question", "growth", "growth-b"]);

    await writeCard("later-direction", DIRECTION_HTML, earlierDirection(["growth", "growth-b"]));
    await writeCard("later-question", QUESTION_HTML, earlierQuestion);
    assert.deepEqual(await shownCardIds(), ["earlier-direction", "earlier-question", "growth", "growth-b"]);
    // A run that rewrites the earlier direction card in the earlier form hides it.
    await writeCard("earlier-direction", DIRECTION_HTML, { ...earlierDirection(["growth", "growth-b"]), date: "2026-12-13" });
    assert.deepEqual(await shownCardIds(), ["earlier-question", "growth", "growth-b"]);
    await writeCard("earlier-direction", DIRECTION_HTML, { ...direction(["growth", "growth-b"]), date: "2026-12-13" });
    assert.deepEqual(await shownCardIds(), ["earlier-direction", "earlier-question", "growth", "growth-b"]);
  });

  test("a pinned direction card that a newer one replaced shows the date it was made, and the current one shows its three parts", async () => {
    await writeCard("growth", computedCardHtml("Growth A"), computed);
    await writeCard("growth-b", computedCardHtml("Growth B"), computedB);
    await writeCard("direction-old", DIRECTION_HTML, { ...direction(["growth", "growth-b"]), date: "2026-12-01" });
    await store.recordCardAction(boardId, "direction-old", "pin");
    const readDirections = async () =>
      Object.fromEntries((await store.readBoard(boardId, null)).cards.filter((card) => card.direction !== undefined).map((card) => [card.id, card.direction]));
    // One direction card, pinned, is the current one.
    assert.deepEqual(await readDirections(), { "direction-old": { parts: directionParts, date: "2026-12-01", isCurrent: true } });

    await writeCard("direction-new", DIRECTION_HTML, { ...direction(["growth", "growth-b"]), date: "2026-12-12", nextTestSpec: "j-run01-repeat" });
    assert.deepEqual(await readDirections(), {
      "direction-old": { parts: directionParts, date: "2026-12-01", isCurrent: false },
      "direction-new": { parts: directionParts, nextTestSpec: "j-run01-repeat", date: "2026-12-12", isCurrent: true },
    });
    // Pinned too, the newer one stays the current one, though the older one was pinned first.
    await store.recordCardAction(boardId, "direction-new", "pin");
    await store.recordCardAction(boardId, "direction-old", "unpin");
    await store.recordCardAction(boardId, "direction-old", "pin");
    assert.deepEqual(
      Object.fromEntries(Object.entries(await readDirections()).map(([cardId, info]) => [cardId, info!.isCurrent])),
      { "direction-old": false, "direction-new": true },
    );
  });
});
