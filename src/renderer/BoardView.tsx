import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { BoardReport, Theme } from "../shared/api.ts";
import { boardPath } from "./api.ts";
import { CardFrame, GRID_GAP, GRID_ROW_HEIGHT } from "./CardFrame.tsx";
import { PromptBox } from "./PromptBox.tsx";
import { RunBar } from "./RunBar.tsx";

export function BoardView({ boardId, theme, runBarSlot }: { boardId: string; theme: Theme; runBarSlot: HTMLElement | null }) {
  const [board, setBoard] = useState<BoardReport>();

  useEffect(() => {
    const events = new EventSource(`${boardPath(boardId)}/events`);
    events.onmessage = (event) => setBoard(JSON.parse(event.data));
    return () => events.close();
  }, [boardId]);

  // The cards stay in the page in the order of their ids, because a frame that moves in the page
  // loads its card again; each card takes its place on the board from its position in the board.
  const cardsById = [...(board?.cards ?? [])].sort((a, b) => a.id.localeCompare(b.id));
  const positions = new Map(board?.cards.map((card, position) => [card.id, position]));
  return (
    <div className="board" style={{ gridAutoRows: GRID_ROW_HEIGHT, columnGap: GRID_GAP }}>
      {cardsById.map((card) => (
        <CardFrame key={card.id} boardId={boardId} card={card} position={positions.get(card.id)!} theme={theme} />
      ))}
      {board !== undefined && runBarSlot !== null && createPortal(<RunBar board={board} />, runBarSlot)}
      {board !== undefined && <PromptBox board={board} onBoardSaved={setBoard} />}
    </div>
  );
}
