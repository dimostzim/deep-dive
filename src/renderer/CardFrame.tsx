import { useEffect, useRef, useState } from "react";
import { CARD_HEIGHT_MESSAGE, CARD_THEME_MESSAGE, type CardView, type Theme } from "../shared/api.ts";
import { boardPath } from "./api.ts";
import { CardActions } from "./CardActions.tsx";

// The board grid has rows of this height; a card spans as many as its content needs.
export const GRID_ROW_HEIGHT = 8;
export const GRID_GAP = 16;
const CARD_BORDER = 1;
const DEFAULT_CARD_HEIGHT = 240;
const MAX_CARD_HEIGHT = 1200;
// A New card has a strip above its content for the "New" label, so that the label covers nothing of the card.
const NEW_STRIP_HEIGHT = 24;

/** One card, in a frame that runs the card's scripts in an opaque origin, apart from the app and other cards. */
export function CardFrame({ boardId, card, position, theme }: { boardId: string; card: CardView; position: number; theme: Theme }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(DEFAULT_CARD_HEIGHT);
  // The first theme rides in the fragment; changing the address later would reload the card.
  const [source] = useState(() => `${boardPath(boardId)}/cards/${encodeURIComponent(card.id)}#theme=${theme}`);

  useEffect(() => {
    function onMessage(event: MessageEvent) {
      if (event.source !== frame.current?.contentWindow || event.data?.type !== CARD_HEIGHT_MESSAGE) return;
      if (Number.isFinite(event.data.height)) setHeight(Math.min(MAX_CARD_HEIGHT, Math.max(0, event.data.height)));
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const postTheme = () => frame.current?.contentWindow?.postMessage({ type: CARD_THEME_MESSAGE, theme }, "*");
  useEffect(postTheme, [theme]);

  const rows = Math.ceil((height + (card.isNew ? NEW_STRIP_HEIGHT : 0) + 2 * CARD_BORDER + GRID_GAP) / GRID_ROW_HEIGHT);
  return (
    <div className={`card width-${card.width}`} style={{ gridRowEnd: `span ${rows}`, order: position }}>
      <CardActions boardId={boardId} card={card} />
      {card.isNew && (
        <div className="new-strip" style={{ height: NEW_STRIP_HEIGHT }}>
          <span className="new-label">New</span>
        </div>
      )}
      <iframe ref={frame} src={source} sandbox="allow-scripts" title={card.id} height={height} onLoad={postTheme} />
    </div>
  );
}
