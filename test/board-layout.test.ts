// Tests for pinboard card placement on 1-, 2- and 3-column boards.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { countBoardColumns, placeBoardCards, type CardPlacement, type PinboardCardInput } from "../src/renderer/board-layout.ts";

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
  test("maps viewport widths to 1, 2 or 3 columns at the CSS breakpoints", () => {
    assert.equal(countBoardColumns(600), 1);
    assert.equal(countBoardColumns(759), 1);
    assert.equal(countBoardColumns(760), 2);
    assert.equal(countBoardColumns(1139), 2);
    assert.equal(countBoardColumns(1140), 3);
    assert.equal(countBoardColumns(1600), 3);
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
      { id: "tall-wide", width: 2, rows: 40, pinned: false },
      { id: "next-wide", width: 2, rows: 20, pinned: false },
      { id: "filler", width: 1, rows: 20, pinned: false },
    ];
    const placements = placeBoardCards(cards, 3);
    assertNoOverlap(placements, 3);
    assert.deepEqual(placements.get("short-1"), { column: 1, span: 1, row: 1, rowSpan: 20 });
    assert.deepEqual(placements.get("tall-wide"), { column: 2, span: 2, row: 1, rowSpan: 40 });
    assert.deepEqual(placements.get("next-wide"), { column: 1, span: 2, row: 41, rowSpan: 20 });
    assert.deepEqual(placements.get("filler"), { column: 1, span: 1, row: 21, rowSpan: 20 });
  });

  test("pinned cards stay on top: no unpinned card jumps above a pinned card", () => {
    const cards: PinboardCardInput[] = [
      { id: "pin-1", width: 2, rows: 30, pinned: true },
      { id: "pin-2", width: 2, rows: 30, pinned: true },
      { id: "unpinned-narrow", width: 1, rows: 20, pinned: false },
      { id: "unpinned-narrow-2", width: 1, rows: 20, pinned: false },
    ];
    const placements = placeBoardCards(cards, 3);
    assertNoOverlap(placements, 3);
    const pin1 = placements.get("pin-1")!;
    const pin2 = placements.get("pin-2")!;
    const unpinned1 = placements.get("unpinned-narrow")!;
    assert.deepEqual(pin1, { column: 1, span: 2, row: 1, rowSpan: 30 });
    assert.deepEqual(pin2, { column: 1, span: 2, row: 31, rowSpan: 30 });
    // Unpinned narrow card sits beside pin-2 (row 31), never above pin-2 in row 1.
    assert.ok(unpinned1.row >= pin2.row);
    assert.deepEqual(unpinned1, { column: 3, span: 1, row: 31, rowSpan: 20 });
  });

  test("among pinned cards, a narrower pinned card fills a gap beside wider pinned cards", () => {
    const cards: PinboardCardInput[] = [
      { id: "pin-wide-1", width: 2, rows: 30, pinned: true },
      { id: "pin-wide-2", width: 2, rows: 30, pinned: true },
      { id: "pin-narrow", width: 1, rows: 20, pinned: true },
      { id: "unpinned", width: 1, rows: 20, pinned: false },
    ];
    const placements = placeBoardCards(cards, 3);
    assertNoOverlap(placements, 3);
    assert.deepEqual(placements.get("pin-narrow"), { column: 3, span: 1, row: 1, rowSpan: 20 });
    assert.ok(placements.get("unpinned")!.row >= placements.get("pin-wide-2")!.row);
  });

  test("when a single width-1 or width-2 card is pinned on row 1, unpinned cards fill the remaining columns of row 1", () => {
    const cards: PinboardCardInput[] = [
      { id: "pin-one", width: 2, rows: 30, pinned: true },
      { id: "unpinned-1", width: 1, rows: 20, pinned: false },
      { id: "unpinned-2", width: 1, rows: 20, pinned: false },
    ];
    const placements = placeBoardCards(cards, 3);
    assertNoOverlap(placements, 3);
    assert.deepEqual(placements.get("pin-one"), { column: 1, span: 2, row: 1, rowSpan: 30 });
    assert.deepEqual(placements.get("unpinned-1"), { column: 3, span: 1, row: 1, rowSpan: 20 });
    assert.deepEqual(placements.get("unpinned-2"), { column: 3, span: 1, row: 21, rowSpan: 20 });
  });

  test("clamps card widths cleanly on 2-column and 1-column boards", () => {
    const cards: PinboardCardInput[] = [
      { id: "full", width: 3, rows: 20, pinned: false },
      { id: "narrow", width: 1, rows: 20, pinned: false },
      { id: "wide", width: 2, rows: 20, pinned: false },
      { id: "narrow-2", width: 1, rows: 20, pinned: false },
    ];
    const twoCol = placeBoardCards(cards, 2);
    assertNoOverlap(twoCol, 2);
    assert.deepEqual(twoCol.get("full"), { column: 1, span: 2, row: 1, rowSpan: 20 });
    assert.deepEqual(twoCol.get("narrow"), { column: 1, span: 1, row: 21, rowSpan: 20 });
    assert.deepEqual(twoCol.get("narrow-2"), { column: 2, span: 1, row: 21, rowSpan: 20 });
    assert.deepEqual(twoCol.get("wide"), { column: 1, span: 2, row: 41, rowSpan: 20 });

    const oneCol = placeBoardCards(cards, 1);
    assertNoOverlap(oneCol, 1);
    assert.deepEqual(
      cards.map((c) => oneCol.get(c.id)),
      [
        { column: 1, span: 1, row: 1, rowSpan: 20 },
        { column: 1, span: 1, row: 21, rowSpan: 20 },
        { column: 1, span: 1, row: 41, rowSpan: 20 },
        { column: 1, span: 1, row: 61, rowSpan: 20 },
      ],
    );
  });
});
