import type { CardAction, CardView } from "../shared/api.ts";
import { sendCardAction } from "./api.ts";

/** The thumbs up, thumbs down and pin of one card. The board shows the result when the server reports the changed board. */
export function CardActions({ boardId, card }: { boardId: string; card: CardView }) {
  const send = (action: CardAction) => {
    sendCardAction(boardId, card.id, action).catch((error: Error) => console.error(`The ${action} on card "${card.id}" failed:`, error.message));
  };
  return (
    <div className="card-actions">
      <button
        className={card.thumbsUp ? "active" : undefined}
        onClick={() => send(card.thumbsUp ? "withdraw-thumbs-up" : "thumbs-up")}
        aria-label={card.thumbsUp ? "Withdraw the thumbs up" : "Thumbs up"}
        aria-pressed={card.thumbsUp}
        title={card.thumbsUp ? "Withdraw the thumbs up" : "Thumbs up"}
      >
        <ThumbIcon filled={card.thumbsUp} />
      </button>
      <button onClick={() => send("thumbs-down")} aria-label="Thumbs down: remove the card" title="Thumbs down: remove the card">
        <ThumbIcon filled={false} down />
      </button>
      <button
        className={card.pinned ? "active" : undefined}
        onClick={() => send(card.pinned ? "unpin" : "pin")}
        aria-label={card.pinned ? "Unpin" : "Pin to the top"}
        aria-pressed={card.pinned}
        title={card.pinned ? "Unpin" : "Pin to the top"}
      >
        <PinIcon filled={card.pinned} />
      </button>
    </div>
  );
}

function ThumbIcon({ filled, down = false }: { filled: boolean; down?: boolean }) {
  return (
    <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round">
      <g transform={down ? "rotate(180 8 8)" : undefined} fill={filled ? "currentColor" : "none"}>
        <path d="M2 7h2.5v7H2z" />
        <path d="M4.5 7.5 7.4 2.2c1 0 1.9.9 1.7 1.9l-.5 2.4h3.9c.9 0 1.6.9 1.4 1.8l-1.1 4.6c-.2.7-.8 1.1-1.5 1.1H4.5" />
      </g>
    </svg>
  );
}

function PinIcon({ filled }: { filled: boolean }) {
  return (
    <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5.5 2h5M6.5 2v4L4 9.5h8L9.5 6V2Z" fill={filled ? "currentColor" : "none"} />
      <path d="M8 9.5V14" fill="none" />
    </svg>
  );
}
