import { Pin, ThumbsDown, ThumbsUp } from "lucide-react";
import type { CardAction, CardView } from "../shared/api.ts";

/** The thumbs up, thumbs down and pin of one card; dispatches optimistically through BoardView. */
export function CardActions({ card, onAction }: { card: CardView; onAction: (cardId: string, action: CardAction) => void }) {
  return (
    <div className="card-actions">
      <button
        className={card.thumbsUp ? "active" : undefined}
        onClick={() => onAction(card.id, card.thumbsUp ? "withdraw-thumbs-up" : "thumbs-up")}
        aria-label={card.thumbsUp ? "Withdraw the thumbs up" : "Thumbs up"}
        aria-pressed={card.thumbsUp}
        title={card.thumbsUp ? "Withdraw the thumbs up" : "Thumbs up"}
      >
        <ThumbsUp size={14} strokeWidth={1.75} fill={card.thumbsUp ? "currentColor" : "none"} aria-hidden="true" />
      </button>
      <button
        className="thumbs-down"
        onClick={() => onAction(card.id, "thumbs-down")}
        aria-label="Thumbs down: remove the card"
        title="Thumbs down: remove the card"
      >
        <ThumbsDown size={14} strokeWidth={1.75} aria-hidden="true" />
      </button>
      <button
        className={card.pinned ? "active" : undefined}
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
