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

  const canFitAt = (row: number, column: number, span: number, rowSpan: number): boolean => {
    if (column < 0 || column + span > columns) return false;
    const mask = ((1 << span) - 1) << column;
    for (let offset = 0; offset < rowSpan; offset++) {
      if (((occupied[row + offset] ?? 0) & mask) !== 0) return false;
    }
    return true;
  };

  const occupyAt = (row: number, column: number, span: number, rowSpan: number): void => {
    const mask = ((1 << span) - 1) << column;
    for (let offset = 0; offset < rowSpan; offset++) {
      occupied[row + offset] = (occupied[row + offset] ?? 0) | mask;
    }
  };

  const placeInFirstGap = (minRow: number, span: number, rowSpan: number): { row: number; column: number } => {
    for (let row = minRow; ; row++) {
      for (let column = 0; column <= columns - span; column++) {
        if (!canFitAt(row, column, span, rowSpan)) continue;
        occupyAt(row, column, span, rowSpan);
        return { row, column };
      }
    }
  };

  // Best-fit column-filling packer for pinned cards: keeps the most recently pinned card at the
  // start of each empty row, then fills any partial-row gap with the widest remaining pinned card
  // that fits cleanly (pairing 3+1 and 2+2 to eliminate leftover column gaps, breaking ties by pin order).
  const remainingPinned = cards
    .filter((card) => card.pinned)
    .map((card) => ({
      card,
      span: Math.min(card.width, columns),
      rowSpan: Math.max(1, card.rows),
    }));

  let pinnedMaxStartRow = 0;
  const hasPinned = remainingPinned.length > 0;
  while (remainingPinned.length > 0) {
    let placed = false;
    for (let row = 0; !placed; row++) {
      const rowMask = occupied[row] ?? 0;
      const isRowEmpty = rowMask === 0;
      let col = 0;
      while (col < columns) {
        if ((rowMask & (1 << col)) !== 0) {
          col++;
          continue;
        }
        let gapEnd = col;
        while (gapEnd < columns && (rowMask & (1 << gapEnd)) === 0) gapEnd++;
        const gapWidth = gapEnd - col;

        let chosenIndex = -1;
        if (isRowEmpty && gapWidth === columns) {
          for (let i = 0; i < remainingPinned.length; i++) {
            const candidate = remainingPinned[i]!;
            if (candidate.span <= gapWidth && canFitAt(row, col, candidate.span, candidate.rowSpan)) {
              chosenIndex = i;
              break;
            }
          }
        } else {
          // Best-fit: maximize column span filling this partial-row gap; break ties by pin order.
          let bestSpan = -1;
          for (let i = 0; i < remainingPinned.length; i++) {
            const candidate = remainingPinned[i]!;
            if (candidate.span > gapWidth || candidate.span <= bestSpan) continue;
            if (canFitAt(row, col, candidate.span, candidate.rowSpan)) {
              bestSpan = candidate.span;
              chosenIndex = i;
              if (bestSpan === gapWidth) break;
            }
          }
        }

        if (chosenIndex !== -1) {
          const [picked] = remainingPinned.splice(chosenIndex, 1);
          occupyAt(row, col, picked!.span, picked!.rowSpan);
          if (row > pinnedMaxStartRow) pinnedMaxStartRow = row;
          placements.set(picked!.card.id, { column: col + 1, span: picked!.span, row: row + 1, rowSpan: picked!.rowSpan });
          placed = true;
          break;
        }
        col = gapEnd;
      }
    }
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

/**
 * Places the More results band, `bandRows` grid rows high across all columns, below the board's cards placed at
 * `boardPlacements`, and the cards under More results below the band, packed as regular cards. Returns the band's
 * 1-based grid row and the placements of those cards.
 */
export function placeMoreResults(
  boardPlacements: ReadonlyMap<string, CardPlacement>,
  moreResultsCards: readonly PinboardCardInput[],
  columns: BoardColumns,
  bandRows: number,
): { bandRow: number; placements: Map<string, CardPlacement> } {
  const bandRow = Math.max(1, ...[...boardPlacements.values()].map((placement) => placement.row + placement.rowSpan));
  const packed = placeBoardCards(
    moreResultsCards.map((card) => ({ ...card, pinned: false, isDemoted: false })),
    columns,
  );
  const placements = new Map([...packed].map(([cardId, placement]) => [cardId, { ...placement, row: placement.row + bandRow + bandRows - 1 }]));
  return { bandRow, placements };
}
