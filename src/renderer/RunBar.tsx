import { RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { BoardReport } from "../shared/api.ts";
import { remakeCard, sendCardAction, startRun } from "./api.ts";
import { MessageButton } from "./MessageButton.tsx";

/** The feedback of a Remake asked for from the notice of pinned cards that are not shown. */
const REMAKE_HIDDEN_CARD_FEEDBACK = "Make this card again from its sources as they are now.";

/**
 * Why a pinned card is not shown, with buttons to remake or unpin it. When idle: what the last run reported at its end,
 * which runs ended without anything new that qualified, the cards that prompts named as answers, each opening the card
 * with `onOpenCard`, and "Update board".
 * During a run: the Jobs dropdown is the single top-bar indicator, so RunBar shows only any start error.
 */
export function RunBar({ board, onOpenCard }: { board: BoardReport; onOpenCard: (cardId: string) => void }) {
  const [isSending, setIsSending] = useState(false);
  // Blocks a second click that arrives before the disabled button is rendered.
  const isSendingRef = useRef(false);
  const [error, setError] = useState<string>();

  // An error belongs to the run that was going, or not going, when it came.
  useEffect(() => setError(undefined), [board.run?.startedAt]);

  async function send(request: (boardId: string) => Promise<BoardReport>) {
    if (isSendingRef.current) return;
    isSendingRef.current = true;
    setIsSending(true);
    setError(undefined);
    try {
      await request(board.id);
    } catch (error) {
      setError((error as Error).message);
    } finally {
      isSendingRef.current = false;
      setIsSending(false);
    }
  }

  const hiddenPinnedMessage = board.hiddenPinnedCards
    ?.map(({ id, title, reason }) => `Pinned card ${JSON.stringify(title ?? id)} is not shown: ${reason}.`)
    .join("\n");
  const namedCardsMessage = board.namedCards
    ?.map(({ prompt, cardId, title, sentence }) => `Prompt ${JSON.stringify(prompt)} is answered by ${JSON.stringify(title ?? cardId)}: ${sentence}`)
    .join("\n");

  return (
    <>
      {error !== undefined && <MessageButton key={error} message={error} />}
      {hiddenPinnedMessage !== undefined && (
        <MessageButton
          key={hiddenPinnedMessage}
          message={hiddenPinnedMessage}
          lineButtons={(index) => {
            const cardId = board.hiddenPinnedCards![index]!.id;
            return (
              <>
                <button
                  className="run-message-line-button"
                  onClick={() => send((boardId) => remakeCard(boardId, cardId, { feedback: REMAKE_HIDDEN_CARD_FEEDBACK }))}
                  disabled={isSending}
                >
                  Remake
                </button>
                <button className="run-message-line-button" onClick={() => send((boardId) => sendCardAction(boardId, cardId, "unpin"))} disabled={isSending}>
                  Unpin
                </button>
              </>
            );
          }}
        />
      )}
      {board.run === null && (
        <>
          {board.endOfRunMessage !== null && <MessageButton key={board.endOfRunMessage} message={board.endOfRunMessage} />}
          {board.nothingQualifiedMessage !== null && (
            <MessageButton key={board.nothingQualifiedMessage} message={board.nothingQualifiedMessage} isProblem={false} />
          )}
          {namedCardsMessage !== undefined && (
            <MessageButton
              key={namedCardsMessage}
              message={namedCardsMessage}
              isProblem={false}
              renderLine={(index) => {
                const { prompt, cardId, title, sentence } = board.namedCards![index]!;
                return (
                  <>
                    Prompt {JSON.stringify(prompt)} is answered by{" "}
                    <button className="run-message-card-link" onClick={() => onOpenCard(cardId)}>
                      {title ?? cardId}
                    </button>
                    : {sentence}
                  </>
                );
              }}
            />
          )}
          <button className="run-button" onClick={() => send(startRun)} disabled={isSending}>
            <RefreshCw size={12} strokeWidth={1.9} className={isSending ? "spin" : undefined} aria-hidden="true" />
            <span>Update board</span>
          </button>
        </>
      )}
    </>
  );
}

export function ElapsedTime({ since, className = "run-elapsed" }: { since: string; className?: string }) {
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [since]);

  const seconds = Math.max(0, Math.floor((now - Date.parse(since)) / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const secondsText = String(seconds % 60).padStart(2, "0");
  const text = hours === 0 ? `${minutes}:${secondsText}` : `${hours}:${String(minutes).padStart(2, "0")}:${secondsText}`;
  return <span className={className}>{text}</span>;
}
