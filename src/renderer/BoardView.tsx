import { useCallback, useEffect, useRef, useState, type DragEvent } from "react";
import { createPortal } from "react-dom";
import { CARD_DRAG_MESSAGE, type BoardReport, type Theme } from "../shared/api.ts";
import { addSources, boardPath } from "./api.ts";
import {
  countBoardColumns,
  FOUR_COLUMN_MIN_WIDTH,
  placeBoardCards,
  THREE_COLUMN_MIN_WIDTH,
  TWO_COLUMN_MIN_WIDTH,
  type BoardColumns,
} from "./board-layout.ts";
import { calculateCardRows, CardFrame, DEFAULT_CARD_HEIGHT, GRID_GAP, GRID_ROW_HEIGHT } from "./CardFrame.tsx";
import { readDroppedFiles } from "./dropped-files.ts";
import { MessageButton } from "./MessageButton.tsx";
import { EnlargedCardDetails } from "./EnlargedCardDetails.tsx";
import { PromptBox } from "./PromptBox.tsx";
import { RunBar } from "./RunBar.tsx";

// A card on the board that takes the keyboard focus this many times within this time is no longer shown:
// a card may take it once or twice by accident, while one that takes it in a loop would keep catching keys.
const FOCUS_TAKINGS_TO_STOP_CARD = 3;
const FOCUS_TAKINGS_SPAN_MS = 10_000;

export function BoardView({ boardId, theme, runBarSlot }: { boardId: string; theme: Theme; runBarSlot: HTMLElement | null }) {
  const [board, setBoard] = useState<BoardReport>();
  const boardElement = useRef<HTMLDivElement>(null);
  // While files are dragged over the window, a cover over the whole window takes the drop.
  const [isDragOver, setIsDragOver] = useState(false);
  // A drag over a card reaches only the card's frame, so when a card tells of files dragged into it, the
  // frames let drags through to the window, whose own drag events then raise the cover. A card can do no
  // more than that, so a card that tells of drags without one cannot cover the app.
  const [areFramesLettingDragsThrough, setAreFramesLettingDragsThrough] = useState(false);
  const [addSourcesError, setAddSourcesError] = useState<string>();
  const [enlargedCardId, setEnlargedCardId] = useState<string>();
  // The cards that kept taking the keyboard focus, while the board is open; their frames are removed from the page.
  const [stoppedCardIds, setStoppedCardIds] = useState<ReadonlySet<string>>(new Set());
  const [columns, setColumns] = useState<BoardColumns>(() => countBoardColumns(window.innerWidth));
  const [cardHeights, setCardHeights] = useState<ReadonlyMap<string, { content: number; footer: number }>>(new Map());
  const [highlightedCardId, setHighlightedCardId] = useState<string>();
  const highlightTimerRef = useRef<number | undefined>(undefined);
  const lastScrolledAnalysisRef = useRef<string | undefined>(undefined);
  const enlargedCard = board?.cards.find((card) => card.id === enlargedCardId);

  useEffect(() => {
    setCardHeights(new Map());
    setHighlightedCardId(undefined);
    lastScrolledAnalysisRef.current = undefined;
    window.clearTimeout(highlightTimerRef.current);
  }, [boardId]);

  useEffect(() => () => window.clearTimeout(highlightTimerRef.current), []);

  useEffect(() => {
    const twoColumns = window.matchMedia(`(min-width: ${TWO_COLUMN_MIN_WIDTH}px)`);
    const threeColumns = window.matchMedia(`(min-width: ${THREE_COLUMN_MIN_WIDTH}px)`);
    const fourColumns = window.matchMedia(`(min-width: ${FOUR_COLUMN_MIN_WIDTH}px)`);
    const updateColumns = () => setColumns(fourColumns.matches ? 4 : threeColumns.matches ? 3 : twoColumns.matches ? 2 : 1);
    updateColumns();
    twoColumns.addEventListener("change", updateColumns);
    threeColumns.addEventListener("change", updateColumns);
    fourColumns.addEventListener("change", updateColumns);
    return () => {
      twoColumns.removeEventListener("change", updateColumns);
      threeColumns.removeEventListener("change", updateColumns);
      fourColumns.removeEventListener("change", updateColumns);
    };
  }, []);

  const handleBoardHeightChange = useCallback((cardId: string, content: number, footer: number) => {
    setCardHeights((current) => {
      const existing = current.get(cardId);
      if (existing?.content === content && existing.footer === footer) return current;
      const updated = new Map(current);
      updated.set(cardId, { content, footer });
      return updated;
    });
  }, []);

  useEffect(() => {
    const events = new EventSource(`${boardPath(boardId)}/events`);
    events.onmessage = (event) => setBoard(JSON.parse(event.data));
    return () => events.close();
  }, [boardId]);

  // A refused or failed add is reported until the run after it has ended.
  useEffect(() => {
    if (board?.run === null) setAddSourcesError(undefined);
  }, [board?.run?.startedAt]);

  // A drag brings no pointer moves or presses, so these, a drop and a drag leaving the window mean that no files are being dragged.
  function endDrag() {
    setIsDragOver(false);
    setAreFramesLettingDragsThrough(false);
  }

  useEffect(() => {
    // Once the frames let drags through, a drag held still over a card may bring the window a dragover without a dragenter.
    const onDragEnterOrOver = (event: globalThis.DragEvent) => {
      if (event.dataTransfer?.types.includes("Files")) setIsDragOver(true);
    };
    const onMessage = (event: MessageEvent) => {
      const frames = [...(boardElement.current?.querySelectorAll("iframe") ?? [])];
      if (event.data?.type === CARD_DRAG_MESSAGE && frames.some((frame) => frame.contentWindow === event.source)) {
        setAreFramesLettingDragsThrough(true);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") endDrag();
    };
    const endDragEvents = ["mousemove", "mousedown", "blur"];
    window.addEventListener("dragenter", onDragEnterOrOver);
    window.addEventListener("dragover", onDragEnterOrOver);
    window.addEventListener("message", onMessage);
    window.addEventListener("keydown", onKeyDown);
    for (const eventName of endDragEvents) window.addEventListener(eventName, endDrag);
    return () => {
      window.removeEventListener("dragenter", onDragEnterOrOver);
      window.removeEventListener("dragover", onDragEnterOrOver);
      window.removeEventListener("message", onMessage);
      window.removeEventListener("keydown", onKeyDown);
      for (const eventName of endDragEvents) window.removeEventListener(eventName, endDrag);
    };
  }, []);

  /** Adds the files as sources, which starts a run or one more run; the board shows the run when the server reports it. */
  function addSourcePaths(sourcePaths: string[], refusal: string | undefined) {
    setAddSourcesError(refusal);
    if (sourcePaths.length === 0) return;
    addSources(boardId, { sourcePaths }).catch((error: Error) => setAddSourcesError(error.message));
  }

  function dropFiles(event: DragEvent) {
    event.preventDefault();
    endDrag();
    const { sourcePaths, refusal } = readDroppedFiles(event.dataTransfer);
    addSourcePaths(sourcePaths, refusal);
  }

  function chooseFiles() {
    window.deepDive.chooseFiles().then(
      (chosenPaths) => addSourcePaths(chosenPaths, undefined),
      (error: Error) => setAddSourcesError(error.message),
    );
  }

  // A card frame on the board can still take the keyboard focus with its script, inert as it is; the window
  // gives the focus back to where it was, so that keys typed into the window stay there, and stops showing
  // a card that keeps taking it.
  useEffect(() => {
    let lastFocused: HTMLElement | undefined;
    const focusTakings = new Map<string, number[]>();
    const countFocusTaking = (cardId: string) => {
      const now = Date.now();
      const takings = [...(focusTakings.get(cardId) ?? []), now].filter((time) => now - time < FOCUS_TAKINGS_SPAN_MS);
      focusTakings.set(cardId, takings);
      if (takings.length < FOCUS_TAKINGS_TO_STOP_CARD) return;
      // A card shown again is counted from zero.
      focusTakings.delete(cardId);
      setStoppedCardIds((current) => new Set(current).add(cardId));
    };
    const onFocusIn = (event: FocusEvent) => {
      if (!(event.target instanceof HTMLIFrameElement)) lastFocused = event.target as HTMLElement;
    };
    const onBlur = () => {
      // While the blur is handled the focus is not yet in the frame, and keys follow a focus given back only after it.
      setTimeout(() => {
        const focused = document.activeElement;
        if (!(focused instanceof HTMLIFrameElement) || !focused.inert) return;
        focused.blur();
        window.focus();
        if (lastFocused?.isConnected) lastFocused.focus({ preventScroll: true });
        countFocusTaking(focused.dataset.cardId!);
      }, 0);
    };
    document.addEventListener("focusin", onFocusIn);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("focusin", onFocusIn);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  const isCardEnlarged = enlargedCard !== undefined;
  // A card that is no longer shown, after a thumbs down for example, is closed, so that it does not open by itself when it comes back.
  useEffect(() => {
    if (!isCardEnlarged) setEnlargedCardId(undefined);
  }, [isCardEnlarged]);

  useEffect(() => {
    if (!isCardEnlarged) return;
    const onKeyDown = (event: KeyboardEvent) => {
      // An Escape that closed something inside the window first, such as the picker's list, leaves the card enlarged.
      if (event.key === "Escape" && !event.defaultPrevented) setEnlargedCardId(undefined);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isCardEnlarged]);

  // The cards stay in the page in the order of their ids, because a frame that moves in the page
  // loads its card again; each card takes its place on the board from pinboard packing.
  const orderedCards = board?.cards ?? [];
  const activeAnalysisCards = orderedCards.filter(
    (card) => card.suggestion?.kind === "analysis" && (card.suggestion.analysis.status === "running" || card.suggestion.analysis.status === "waiting"),
  );
  const activeAnalysisCardIds = activeAnalysisCards.map((card) => card.id);
  const runningAnalysisCount = activeAnalysisCards.filter(
    (card) => card.suggestion?.kind === "analysis" && card.suggestion.analysis.status === "running",
  ).length;
  const waitingAnalysisCount = activeAnalysisCards.length - runningAnalysisCount;
  const analysisCounterLabel = formatAnalysisCounterLabel(runningAnalysisCount, waitingAnalysisCount);
  const cardsById = [...orderedCards].sort((a, b) => a.id.localeCompare(b.id));
  const placements = placeBoardCards(
    orderedCards.map((card) => {
      const measured = cardHeights.get(card.id);
      return {
        id: card.id,
        width: card.width,
        pinned: card.pinned,
        rows: calculateCardRows(measured?.content ?? DEFAULT_CARD_HEIGHT, measured?.footer ?? 0, card.isNew, stoppedCardIds.has(card.id)),
      };
    }),
    columns,
  );

  function scrollToActiveAnalysis() {
    if (activeAnalysisCardIds.length === 0) return;
    setEnlargedCardId(undefined);
    const currentIndex =
      lastScrolledAnalysisRef.current === undefined ? -1 : activeAnalysisCardIds.indexOf(lastScrolledAnalysisRef.current);
    const nextIndex = currentIndex === -1 ? 0 : (currentIndex + 1) % activeAnalysisCardIds.length;
    const targetId = activeAnalysisCardIds[nextIndex]!;
    lastScrolledAnalysisRef.current = targetId;
    const targetElement = boardElement.current?.querySelector<HTMLElement>(`.card[data-card-id="${CSS.escape(targetId)}"]`);
    targetElement?.scrollIntoView({ behavior: "smooth", block: "center" });
    setHighlightedCardId(targetId);
    window.clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = window.setTimeout(() => setHighlightedCardId(undefined), 1500);
  }

  return (
    <div
      ref={boardElement}
      className={areFramesLettingDragsThrough ? "board frames-let-drags-through" : "board"}
      style={{ gridAutoRows: GRID_ROW_HEIGHT, columnGap: GRID_GAP }}
    >
      {cardsById.map((card) => (
        <CardFrame
          key={card.id}
          boardId={boardId}
          card={card}
          placement={placements.get(card.id)!}
          theme={theme}
          isEnlarged={card.id === enlargedCard?.id}
          isStopped={stoppedCardIds.has(card.id)}
          isHighlighted={card.id === highlightedCardId}
          onBoardHeightChange={handleBoardHeightChange}
          onEnlarge={() => setEnlargedCardId(card.id)}
          onClose={() => setEnlargedCardId(undefined)}
          onShowAgain={() =>
            setStoppedCardIds((current) => {
              const shown = new Set(current);
              shown.delete(card.id);
              return shown;
            })
          }
        >
          {card.id === enlargedCard?.id && <EnlargedCardDetails board={board!} cardId={card.id} onOpenCard={setEnlargedCardId} />}
        </CardFrame>
      ))}
      {isCardEnlarged && <div className="enlarged-backdrop" onClick={() => setEnlargedCardId(undefined)} />}
      {isDragOver && (
        <div
          className="drop-cover"
          onDragOver={(event) => event.preventDefault()}
          onDragLeave={endDrag}
          onDrop={dropFiles}
        >
          <span>Drop files to add them as sources</span>
        </div>
      )}
      {board !== undefined &&
        runBarSlot !== null &&
        createPortal(
          <>
            {addSourcesError !== undefined && <MessageButton key={addSourcesError} message={addSourcesError} />}
            {activeAnalysisCardIds.length > 0 && (
              <button
                className="analysis-counter"
                onClick={scrollToActiveAnalysis}
                title={activeAnalysisCardIds.length === 1 ? "Scroll to running analysis" : "Scroll to running analyses"}
              >
                <span className="run-dot" aria-hidden="true" />
                <span>{analysisCounterLabel}</span>
              </button>
            )}
            <RunBar board={board} />
            <button className="add-sources" onClick={chooseFiles} aria-label="Add sources" title="Add sources">
              <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                <path d="M8 3v10M3 8h10" />
              </svg>
            </button>
          </>,
          runBarSlot,
        )}
      {board !== undefined && <PromptBox board={board} onBoardSaved={setBoard} />}
    </div>
  );
}

function formatAnalysisCounterLabel(runningCount: number, waitingCount: number): string {
  const runningLabel = `${runningCount} ${runningCount === 1 ? "analysis" : "analyses"} running`;
  if (waitingCount === 0) return runningLabel;
  if (runningCount === 0) return `${waitingCount} ${waitingCount === 1 ? "analysis" : "analyses"} waiting`;
  return `${runningLabel}, ${waitingCount} waiting`;
}
