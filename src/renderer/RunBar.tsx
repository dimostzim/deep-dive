import { RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { BoardReport, RedoResult } from "../shared/api.ts";
import { remakeCard, sendCardAction, startRun } from "./api.ts";
import { MessageButton } from "./MessageButton.tsx";

/** The feedback of a Remake asked for from the notice of pinned cards that are not shown. */
const REMAKE_HIDDEN_CARD_FEEDBACK = "Make this card again from its sources as they are now.";

/** A text as one line, its white space made single, for a message that shows one row per item. */
function makeSingleSpaced(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * What a run of Redo these did, in two parts around the titles of the cards it remade, if any: how many of the cards
 * made with the earlier answer it remade, and how many it left as they were because they do not depend on the changed
 * answer, with the run's sentence on why, or that they are listed again when the app cannot tell.
 */
function describeRedoResult({ question, listedCount, remadeCards, leftCount, sentence, isLeftListedAgain }: RedoResult): { before: string; after: string } {
  const before = `Redo these remade ${remadeCards.length} of ${listedCount} ${listedCount === 1 ? "card" : "cards"} made with the earlier answer to ${JSON.stringify(makeSingleSpaced(question))}${remadeCards.length === 0 ? "." : ": "}`;
  const left =
    leftCount === 0
      ? ""
      : isLeftListedAgain === true
        ? leftCount === 1
          ? " It left 1 card as it was without a reason the app accepts that its result does not depend on the changed answer, so Asked questions lists it again."
          : ` It left ${leftCount} cards as they were without a reason the app accepts that their results do not depend on the changed answer, so Asked questions lists them again.`
        : leftCount === 1
        ? " It left 1 card as it was: its result does not depend on the changed answer."
        : ` It left ${leftCount} cards as they were: their results do not depend on the changed answer.`;
  return { before, after: `${remadeCards.length === 0 ? "" : "."}${left}${sentence === undefined ? "" : ` ${makeSingleSpaced(sentence)}`}` };
}

/**
 * Why a pinned card is not shown, with buttons to remake or unpin it. When idle: what the last run reported at its end,
 * which runs ended without anything new that qualified, the cards that prompts named as answers and what the runs of
 * Redo these did, each card opening with `onOpenCard`, and "Update board".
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
    ?.map(({ prompt, cardId, title, sentence }) => `Prompt ${JSON.stringify(prompt)} is answered by ${JSON.stringify(title ?? cardId)}: ${makeSingleSpaced(sentence)}`)
    .join("\n");
  const redoResultsMessage = board.redoResults
    ?.map((result) => {
      const { before, after } = describeRedoResult(result);
      return before + result.remadeCards.map(({ id, title }) => JSON.stringify(title ?? id)).join(", ") + after;
    })
    .join("\n");

  return (
    <>
      {error !== undefined && <MessageButton key={error} message={error} />}
      {hiddenPinnedMessage !== undefined && (
        <MessageButton
          key={hiddenPinnedMessage}
          message={hiddenPinnedMessage}
          // One row per card, so that a line break in a reason, such as in a source's name, never makes a row of its own.
          rows={board.hiddenPinnedCards!.map(({ id: cardId, title, reason }) => (
            <>
              Pinned card {JSON.stringify(title ?? cardId)} is not shown: {reason}.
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
          ))}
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
              rows={board.namedCards!.map(({ prompt, cardId, title, sentence }) => (
                <>
                  Prompt {JSON.stringify(prompt)} is answered by{" "}
                  <button className="run-message-card-link" onClick={() => onOpenCard(cardId)}>
                    {title ?? cardId}
                  </button>
                  : {makeSingleSpaced(sentence)}
                </>
              ))}
            />
          )}
          {redoResultsMessage !== undefined && (
            <MessageButton
              key={redoResultsMessage}
              message={redoResultsMessage}
              isProblem={false}
              rows={board.redoResults!.map((result) => {
                const { before, after } = describeRedoResult(result);
                return (
                  <>
                    {before}
                    {result.remadeCards.map(({ id, title }, cardIndex) => (
                      <span key={id}>
                        {cardIndex > 0 && ", "}
                        <button className="run-message-card-link" onClick={() => onOpenCard(id)}>
                          {title ?? id}
                        </button>
                      </span>
                    ))}
                    {after}
                  </>
                );
              })}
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
