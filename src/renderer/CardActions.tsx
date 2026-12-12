import { Pin, ThumbsDown, ThumbsUp } from "lucide-react";
import type { CardAction, CardView } from "../shared/api.ts";

/** The thumbs up, thumbs down and pin of one card, or only the thumbs down of a question card; dispatches optimistically through BoardView. */
export function CardActions({
  card,
  isThumbsDownOpen,
  isHeld = false,
  onAction,
  onOpenThumbsDown,
}: {
  card: CardView;
  isThumbsDownOpen: boolean;
  /** The actions wait while the card shown is an older version than the card on the board. */
  isHeld?: boolean;
  onAction: (cardId: string, action: CardAction) => void;
  onOpenThumbsDown: (cardId: string, anchor: HTMLButtonElement) => void;
}) {
  // On a sent-to-end card (even if previously thumbed up), one click sends "thumbs-up" to restore it immediately.
  const thumbsUpAction: CardAction = card.thumbsUp && !card.isDemoted ? "withdraw-thumbs-up" : "thumbs-up";
  const thumbsUpLabel = card.isDemoted
    ? "Thumbs up: restore from the end"
    : card.thumbsUp
      ? "Withdraw the thumbs up"
      : "Thumbs up";

  // A question card is answered under the card; its thumbs down declines the question at once.
  if (card.question !== undefined) {
    return (
      <div className="card-actions">
        <button
          className="thumbs-down"
          disabled={isHeld}
          onClick={(event) => {
            event.stopPropagation();
            onAction(card.id, "thumbs-down");
          }}
          aria-label="Thumbs down: do not ask this"
          title="Thumbs down: do not ask this"
        >
          <ThumbsDown size={14} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>
    );
  }

  return (
    <div className="card-actions">
      <button
        className={card.thumbsUp ? "active" : undefined}
        disabled={isHeld}
        onClick={() => onAction(card.id, thumbsUpAction)}
        aria-label={thumbsUpLabel}
        aria-pressed={card.thumbsUp}
        title={thumbsUpLabel}
      >
        <ThumbsUp size={14} strokeWidth={1.75} fill={card.thumbsUp ? "currentColor" : "none"} aria-hidden="true" />
      </button>
      <button
        className={isThumbsDownOpen ? "thumbs-down open" : "thumbs-down"}
        disabled={isHeld}
        onClick={(event) => {
          event.stopPropagation();
          onOpenThumbsDown(card.id, event.currentTarget);
        }}
        aria-label="Thumbs down"
        aria-haspopup="dialog"
        aria-expanded={isThumbsDownOpen}
        title="Thumbs down"
      >
        <ThumbsDown size={14} strokeWidth={1.75} aria-hidden="true" />
      </button>
      <button
        className={card.pinned ? "active" : undefined}
        disabled={isHeld}
        onClick={() => onAction(card.id, card.pinned ? "unpin" : "pin")}
        aria-label={card.pinned ? "Unpin" : "Pin to the top"}
        aria-pressed={card.pinned}
        title={card.pinned ? "Unpin" : "Pin to the top"}
      >
        <Pin size={14} strokeWidth={1.75} fill={card.pinned ? "currentColor" : "none"} aria-hidden="true" />
      </button>
    </div>
  );
}
