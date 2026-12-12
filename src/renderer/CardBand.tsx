import { ChevronRight } from "lucide-react";
import type { Ref } from "react";

/**
 * A band below the board's cards that opens and closes a group of cards, such as More results: a line across the board
 * with the group's name and the count of its cards, `rows` grid rows high from grid row `row`.
 */
export function CardBand({
  label,
  count,
  newCount,
  row,
  rows,
  isOpen,
  isInert,
  onToggle,
}: {
  label: string;
  count: number;
  /** How many of its cards are New, said beside the count when there are any; left out for a band that does not say it. */
  newCount?: number;
  row: number;
  rows: number;
  isOpen: boolean;
  isInert: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="card-band" inert={isInert} style={{ gridColumn: "1 / -1", gridRow: `${row} / span ${rows}` }}>
      <button type="button" className="card-band-toggle" aria-expanded={isOpen} onClick={onToggle}>
        <ChevronRight size={15} strokeWidth={1.85} aria-hidden="true" />
        <span>{label}</span>
        <span className="card-band-count">
          · {count}
          {newCount !== undefined && newCount > 0 && ` · ${newCount} new`}
        </span>
      </button>
    </div>
  );
}

/** Under a card in a band: the one button that moves the card onto the board, after a line of text, such as the sources the card was made from. */
export function CardBandBar({
  ref,
  text,
  buttonLabel,
  isDisabled,
  onClick,
}: {
  ref: Ref<HTMLDivElement>;
  text?: string;
  buttonLabel: string;
  /** The button waits while an enlarged card shows a version that is no longer the card's. */
  isDisabled: boolean;
  onClick: () => void;
}) {
  return (
    <div ref={ref} className="card-band-bar">
      <span className="card-band-bar-text" title={text}>
        {text}
      </span>
      <button
        type="button"
        className="secondary"
        disabled={isDisabled}
        onClick={(event) => {
          event.stopPropagation();
          onClick();
        }}
      >
        {buttonLabel}
      </button>
    </div>
  );
}
