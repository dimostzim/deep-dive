// Pinboard placement for the board grid: packs cards of varied widths (1, 2, 3 or 4 columns) into the
// available columns so no column stays empty while a card further down fits into it, while keeping
// pinned cards on top, regular cards next, and sent-to-end (demoted) cards last.

import type { CardWidth } from "../shared/api.ts";

/** Viewport breakpoints that match `.board` in styles.css. */
export const TWO_COLUMN_MIN_WIDTH = 640;
export const THREE_COLUMN_MIN_WIDTH = 960;
export const FOUR_COLUMN_MIN_WIDTH = 1280;

export type BoardColumns = 1 | 2 | 3 | 4;

export interface PinboardCardInput {
  id: string;
  width: CardWidth;
  rows: number;
  pinned: boolean;
  isDemoted?: boolean;
}

export interface CardPlacement {
  /** 1-based CSS grid column start. */
  column: number;
  /** Number of grid columns spanned at the current viewport width. */
  span: number;
  /** 1-based CSS grid row start. */
  row: number;
  /** Number of grid rows spanned. */
  rowSpan: number;
}

export function countBoardColumns(viewportWidth: number): BoardColumns {
  if (viewportWidth >= FOUR_COLUMN_MIN_WIDTH) return 4;
  if (viewportWidth >= THREE_COLUMN_MIN_WIDTH) return 3;
  if (viewportWidth >= TWO_COLUMN_MIN_WIDTH) return 2;
  return 1;
}

/**
 * Computes explicit CSS Grid placements for cards ordered with pinned cards first, regular cards
 * next, and sent-to-end (demoted) cards last. A narrower card may stand higher than its place in
 * the order when it fills a gap beside a wider or taller card within the same tier; no regular card
 * starts above any pinned card, and sent-to-end cards start below all pinned and regular cards.
 */
export function placeBoardCards(cards: readonly PinboardCardInput[], columns: BoardColumns): Map<string, CardPlacement> {
  const placements = new Map<string, CardPlacement>();
  // Bitmask of occupied columns per 0-based grid row.
  const occupied: number[] = [];

  const placeInFirstGap = (minRow: number, span: number, rowSpan: number): { row: number; column: number } => {
    for (let row = minRow; ; row++) {
      for (let column = 0; column <= columns - span; column++) {
        const mask = ((1 << span) - 1) << column;
        let fits = true;
        for (let offset = 0; offset < rowSpan; offset++) {
          if (((occupied[row + offset] ?? 0) & mask) !== 0) {
            fits = false;
            break;
          }
        }
        if (!fits) continue;
        for (let offset = 0; offset < rowSpan; offset++) {
          occupied[row + offset] = (occupied[row + offset] ?? 0) | mask;
        }
        return { row, column };
      }
    }
  };

  let pinnedMaxStartRow = 0;
  let hasPinned = false;
  for (const card of cards) {
    if (!card.pinned) continue;
    hasPinned = true;
    const span = Math.min(card.width, columns);
    const rowSpan = Math.max(1, card.rows);
    const slot = placeInFirstGap(0, span, rowSpan);
    if (slot.row > pinnedMaxStartRow) pinnedMaxStartRow = slot.row;
    placements.set(card.id, { column: slot.column + 1, span, row: slot.row + 1, rowSpan });
  }

  const regularMinRow = hasPinned ? pinnedMaxStartRow : 0;
  for (const card of cards) {
    if (card.pinned || card.isDemoted) continue;
    const span = Math.min(card.width, columns);
    const rowSpan = Math.max(1, card.rows);
    const slot = placeInFirstGap(regularMinRow, span, rowSpan);
    placements.set(card.id, { column: slot.column + 1, span, row: slot.row + 1, rowSpan });
  }

  const demotedMinRow = occupied.length;
  for (const card of cards) {
    if (card.pinned || !card.isDemoted) continue;
    const span = Math.min(card.width, columns);
    const rowSpan = Math.max(1, card.rows);
    const slot = placeInFirstGap(demotedMinRow, span, rowSpan);
    placements.set(card.id, { column: slot.column + 1, span, row: slot.row + 1, rowSpan });
  }

  return placements;
}
