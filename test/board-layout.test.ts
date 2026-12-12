// Tests for pinboard card placement on 1-, 2-, 3- and 4-column boards.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { countBoardColumns, placeBoardCards, placeMoreResults, type CardPlacement, type PinboardCardInput } from "../src/renderer/board-layout.ts";

function assertNoOverlap(placements: Map<string, CardPlacement>, columns: number): void {
  const seen = new Map<string, string>();
  for (const [id, placement] of placements) {
    assert.ok(placement.column >= 1 && placement.column + placement.span - 1 <= columns, `${id} stays within ${columns} columns`);
    assert.ok(placement.row >= 1 && placement.rowSpan >= 1, `${id} starts at row >= 1`);
    for (let r = placement.row; r < placement.row + placement.rowSpan; r++) {
      for (let c = placement.column; c < placement.column + placement.span; c++) {
        const key = `${r},${c}`;
        assert.equal(seen.get(key), undefined, `${id} overlaps ${seen.get(key)} at (${key})`);
        seen.set(key, id);
      }
    }
  }
}

describe("pinboard board layout", () => {
  test("maps viewport widths to 1, 2, 3 or 4 columns at the CSS breakpoints", () => {
    assert.equal(countBoardColumns(500), 1);
    assert.equal(countBoardColumns(639), 1);
    assert.equal(countBoardColumns(640), 2);
    assert.equal(countBoardColumns(959), 2);
    assert.equal(countBoardColumns(960), 3);
    assert.equal(countBoardColumns(1279), 3);
    assert.equal(countBoardColumns(1280), 4);
    assert.equal(countBoardColumns(1600), 4);
  });

  test("on a 4-column board, width-2 pairs sit 50% / 50% and width-1 cards tuck beside width-3 cards", () => {
    const cards: PinboardCardInput[] = [
      { id: "half-1", width: 2, rows: 30, pinned: false },
      { id: "half-2", width: 2, rows: 30, pinned: false },
      { id: "three-quarter", width: 3, rows: 25, pinned: false },
      { id: "full", width: 4, rows: 20, pinned: false },
      { id: "compact", width: 1, rows: 20, pinned: false },
    ];
    const placements = placeBoardCards(cards, 4);
    assertNoOverlap(placements, 4);
    assert.deepEqual(placements.get("half-1"), { column: 1, span: 2, row: 1, rowSpan: 30 });
    assert.deepEqual(placements.get("half-2"), { column: 3, span: 2, row: 1, rowSpan: 30 });
    assert.deepEqual(placements.get("three-quarter"), { column: 1, span: 3, row: 31, rowSpan: 25 });
    assert.deepEqual(placements.get("full"), { column: 1, span: 4, row: 56, rowSpan: 20 });
    // compact tucks into column 4 beside three-quarter instead of leaving a gap.
    assert.deepEqual(placements.get("compact"), { column: 4, span: 1, row: 31, rowSpan: 20 });
  });

  test("on a 3-column board, narrower cards further down fill the empty column beside width-2 cards", () => {
    const cards: PinboardCardInput[] = [
      { id: "wide-1", width: 2, rows: 30, pinned: false },
      { id: "wide-2", width: 2, rows: 30, pinned: false },
      { id: "narrow-1", width: 1, rows: 25, pinned: false },
      { id: "narrow-2", width: 1, rows: 25, pinned: false },
    ];
    const placements = placeBoardCards(cards, 3);
    assertNoOverlap(placements, 3);
    assert.deepEqual(placements.get("wide-1"), { column: 1, span: 2, row: 1, rowSpan: 30 });
    assert.deepEqual(placements.get("wide-2"), { column: 1, span: 2, row: 31, rowSpan: 30 });
    // narrow-1 stands higher than wide-2 so column 3 of the first row is not left empty.
    assert.deepEqual(placements.get("narrow-1"), { column: 3, span: 1, row: 1, rowSpan: 25 });
    assert.deepEqual(placements.get("narrow-2"), { column: 3, span: 1, row: 26, rowSpan: 25 });
  });

  test("a short card fills a vertical gap left beside a taller wide card", () => {
    const cards: PinboardCardInput[] = [
      { id: "short-1", width: 1, rows: 20, pinned: false },
      { id: "tall-wide", width: 3, rows: 40, pinned: false },
      { id: "next-wide", width: 2, rows: 20, pinned: false },
      { id: "filler", width: 1, rows: 20, pinned: false },
    ];
    const placements = placeBoardCards(cards, 4);
    assertNoOverlap(placements, 4);
    assert.deepEqual(placements.get("short-1"), { column: 1, span: 1, row: 1, rowSpan: 20 });
    assert.deepEqual(placements.get("tall-wide"), { column: 2, span: 3, row: 1, rowSpan: 40 });
    assert.deepEqual(placements.get("next-wide"), { column: 1, span: 2, row: 41, rowSpan: 20 });
    assert.deepEqual(placements.get("filler"), { column: 1, span: 1, row: 21, rowSpan: 20 });
  });

  test("pinned cards stay on top: no unpinned card jumps above a pinned card", () => {
    const cards: PinboardCardInput[] = [
      { id: "pin-1", width: 3, rows: 30, pinned: true },
      { id: "pin-2", width: 3, rows: 30, pinned: true },
      { id: "unpinned-narrow", width: 1, rows: 20, pinned: false },
      { id: "unpinned-narrow-2", width: 1, rows: 20, pinned: false },
    ];
    const placements = placeBoardCards(cards, 4);
    assertNoOverlap(placements, 4);
    const pin1 = placements.get("pin-1")!;
    const pin2 = placements.get("pin-2")!;
    const unpinned1 = placements.get("unpinned-narrow")!;
    assert.deepEqual(pin1, { column: 1, span: 3, row: 1, rowSpan: 30 });
    assert.deepEqual(pin2, { column: 1, span: 3, row: 31, rowSpan: 30 });
    // Unpinned narrow card sits beside pin-2 (row 31), never above pin-2 in row 1.
    assert.ok(unpinned1.row >= pin2.row);
    assert.deepEqual(unpinned1, { column: 4, span: 1, row: 31, rowSpan: 20 });
  });

  test("among pinned cards, a narrower pinned card fills a gap beside wider pinned cards", () => {
    const cards: PinboardCardInput[] = [
      { id: "pin-wide-1", width: 3, rows: 30, pinned: true },
      { id: "pin-wide-2", width: 3, rows: 30, pinned: true },
      { id: "pin-narrow", width: 1, rows: 20, pinned: true },
      { id: "unpinned", width: 1, rows: 20, pinned: false },
    ];
    const placements = placeBoardCards(cards, 4);
    assertNoOverlap(placements, 4);
    assert.deepEqual(placements.get("pin-narrow"), { column: 4, span: 1, row: 1, rowSpan: 20 });
    assert.ok(placements.get("unpinned")!.row >= placements.get("pin-wide-2")!.row);
  });

  test("pinned cards use best-fit column-filling (pairing 2+2 and 3+1 instead of strict first-come-first-serve)", () => {
    const cards: PinboardCardInput[] = [
      { id: "pin-a", width: 2, rows: 20, pinned: true },
      { id: "pin-b", width: 1, rows: 20, pinned: true },
      { id: "pin-c", width: 3, rows: 20, pinned: true },
      { id: "pin-d", width: 2, rows: 20, pinned: true },
    ];
    const placements = placeBoardCards(cards, 4);
    assertNoOverlap(placements, 4);
    // Row 1 starts with most recently pinned (pin-a, width 2) and pairs it with pin-d (width 2) to fill all 4 columns cleanly.
    assert.deepEqual(placements.get("pin-a"), { column: 1, span: 2, row: 1, rowSpan: 20 });
    assert.deepEqual(placements.get("pin-d"), { column: 3, span: 2, row: 1, rowSpan: 20 });
    // Row 2 pairs pin-b (width 1) with pin-c (width 3) to fill all 4 columns cleanly with zero gaps.
    assert.deepEqual(placements.get("pin-b"), { column: 1, span: 1, row: 21, rowSpan: 20 });
    assert.deepEqual(placements.get("pin-c"), { column: 2, span: 3, row: 21, rowSpan: 20 });
  });

  test("when a single width-2 card is pinned on row 1, unpinned cards fill the remaining columns of row 1", () => {
    const cards: PinboardCardInput[] = [
      { id: "pin-one", width: 2, rows: 30, pinned: true },
      { id: "unpinned-1", width: 2, rows: 20, pinned: false },
      { id: "unpinned-2", width: 1, rows: 15, pinned: false },
    ];
    const placements = placeBoardCards(cards, 4);
    assertNoOverlap(placements, 4);
    assert.deepEqual(placements.get("pin-one"), { column: 1, span: 2, row: 1, rowSpan: 30 });
    assert.deepEqual(placements.get("unpinned-1"), { column: 3, span: 2, row: 1, rowSpan: 20 });
    assert.deepEqual(placements.get("unpinned-2"), { column: 3, span: 1, row: 21, rowSpan: 15 });
  });

  test("clamps card widths cleanly on 3-column, 2-column and 1-column boards", () => {
    const cards: PinboardCardInput[] = [
      { id: "full", width: 4, rows: 20, pinned: false },
      { id: "three-quarter", width: 3, rows: 20, pinned: false },
      { id: "narrow", width: 1, rows: 20, pinned: false },
      { id: "wide", width: 2, rows: 20, pinned: false },
      { id: "narrow-2", width: 1, rows: 20, pinned: false },
    ];
    const threeCol = placeBoardCards(cards, 3);
    assertNoOverlap(threeCol, 3);
    assert.deepEqual(threeCol.get("full"), { column: 1, span: 3, row: 1, rowSpan: 20 });
    assert.deepEqual(threeCol.get("three-quarter"), { column: 1, span: 3, row: 21, rowSpan: 20 });
    assert.deepEqual(threeCol.get("narrow"), { column: 1, span: 1, row: 41, rowSpan: 20 });
    assert.deepEqual(threeCol.get("wide"), { column: 2, span: 2, row: 41, rowSpan: 20 });
    assert.deepEqual(threeCol.get("narrow-2"), { column: 1, span: 1, row: 61, rowSpan: 20 });

    const twoCol = placeBoardCards(cards, 2);
    assertNoOverlap(twoCol, 2);
    assert.deepEqual(twoCol.get("full"), { column: 1, span: 2, row: 1, rowSpan: 20 });
    assert.deepEqual(twoCol.get("three-quarter"), { column: 1, span: 2, row: 21, rowSpan: 20 });
    assert.deepEqual(twoCol.get("narrow"), { column: 1, span: 1, row: 41, rowSpan: 20 });
    assert.deepEqual(twoCol.get("narrow-2"), { column: 2, span: 1, row: 41, rowSpan: 20 });
    assert.deepEqual(twoCol.get("wide"), { column: 1, span: 2, row: 61, rowSpan: 20 });

    const oneCol = placeBoardCards(cards, 1);
    assertNoOverlap(oneCol, 1);
    assert.deepEqual(
      cards.map((c) => oneCol.get(c.id)),
      [
        { column: 1, span: 1, row: 1, rowSpan: 20 },
        { column: 1, span: 1, row: 21, rowSpan: 20 },
        { column: 1, span: 1, row: 41, rowSpan: 20 },
        { column: 1, span: 1, row: 61, rowSpan: 20 },
        { column: 1, span: 1, row: 81, rowSpan: 20 },
      ],
    );
  });

  test("places pinned cards first, regular cards next, and sent-to-end (demoted) cards strictly last", () => {
    const cards: PinboardCardInput[] = [
      { id: "pin-wide", width: 3, rows: 30, pinned: true },
      { id: "regular-wide", width: 3, rows: 30, pinned: false },
      { id: "regular-tall", width: 2, rows: 40, pinned: false },
      { id: "demoted-narrow-1", width: 1, rows: 20, pinned: false, isDemoted: true },
      { id: "demoted-narrow-2", width: 1, rows: 20, pinned: false, isDemoted: true },
      { id: "demoted-wide", width: 2, rows: 25, pinned: false, isDemoted: true },
    ];
    const placements = placeBoardCards(cards, 4);
    assertNoOverlap(placements, 4);

    const pin = placements.get("pin-wide")!;
    const regWide = placements.get("regular-wide")!;
    const regTall = placements.get("regular-tall")!;
    const dem1 = placements.get("demoted-narrow-1")!;
    const dem2 = placements.get("demoted-narrow-2")!;
    const demWide = placements.get("demoted-wide")!;

    assert.equal(pin.row, 1);
    assert.ok(regWide.row >= pin.row);
    const nonDemotedEnd = Math.max(pin.row + pin.rowSpan, regWide.row + regWide.rowSpan, regTall.row + regTall.rowSpan);
    // Even narrow demoted cards never sneak into gaps beside pinned or regular cards.
    assert.equal(dem1.row, nonDemotedEnd);
    assert.equal(dem1.column, 1);
    // Multiple demoted cards pack cleanly side by side at the bottom.
    assert.equal(dem2.row, nonDemotedEnd);
    assert.equal(dem2.column, 2);
    assert.equal(demWide.row, nonDemotedEnd);
    assert.equal(demWide.column, 3);
  });

  test("packs a board with only demoted cards starting at row 1", () => {
    const cards: PinboardCardInput[] = [
      { id: "d1", width: 2, rows: 20, pinned: false, isDemoted: true },
      { id: "d2", width: 2, rows: 20, pinned: false, isDemoted: true },
    ];
    const placements = placeBoardCards(cards, 4);
    assertNoOverlap(placements, 4);
    assert.deepEqual(placements.get("d1"), { column: 1, span: 2, row: 1, rowSpan: 20 });
    assert.deepEqual(placements.get("d2"), { column: 3, span: 2, row: 1, rowSpan: 20 });
  });

  test("More results starts below every board card, sent-to-end cards included, and its band rows stay free", () => {
    const boardCards: PinboardCardInput[] = [
      { id: "tall", width: 2, rows: 40, pinned: false },
      { id: "short", width: 2, rows: 10, pinned: false },
      { id: "sent-to-end", width: 4, rows: 12, pinned: false, isDemoted: true },
    ];
    const boardPlacements = placeBoardCards(boardCards, 4);
    const lastBoardRow = Math.max(...[...boardPlacements.values()].map((placement) => placement.row + placement.rowSpan - 1));
    const { bandRow, placements } = placeMoreResults(boardPlacements, [{ id: "more-1", width: 2, rows: 20, pinned: false }, { id: "more-2", width: 2, rows: 20, pinned: false }], 4, 7);
    assert.equal(bandRow, lastBoardRow + 1);
    for (const placement of placements.values()) assert.ok(placement.row >= bandRow + 7, "a More results card starts below the band");
    assertNoOverlap(new Map([...boardPlacements, ...placements]), 4);
    assert.equal(placeMoreResults(new Map(), [{ id: "more-1", width: 1, rows: 5, pinned: false }], 2, 7).bandRow, 1, "on an empty board the band starts at the top");
  });
});
