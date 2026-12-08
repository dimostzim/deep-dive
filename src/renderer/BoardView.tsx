import { useEffect, useState } from "react";
import type { BoardReport, Theme } from "../shared/api.ts";
import { boardPath } from "./api.ts";
import { CardFrame, GRID_GAP, GRID_ROW_HEIGHT } from "./CardFrame.tsx";

export function BoardView({ boardId, theme }: { boardId: string; theme: Theme }) {
  const [board, setBoard] = useState<BoardReport>();

  useEffect(() => {
    const events = new EventSource(`${boardPath(boardId)}/events`);
    events.onmessage = (event) => setBoard(JSON.parse(event.data));
    return () => events.close();
  }, [boardId]);

  return (
    <div className="board" style={{ gridAutoRows: GRID_ROW_HEIGHT, columnGap: GRID_GAP }}>
      {board?.cards.map((card) => (
        <CardFrame key={card.id} boardId={boardId} card={card} theme={theme} />
      ))}
    </div>
  );
}
