import { AlertTriangle, Check, FileUp, FolderOpen, FolderOutput, Globe, Loader2, Plus, SquarePlus, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { createPortal } from "react-dom";
import { CARD_DRAG_MESSAGE, type BoardReport, type CardAction, type Theme } from "../shared/api.ts";
import { AddCardModal } from "./AddCardModal.tsx";
import {
  addSources,
  boardPath,
  dismissLastExport,
  remakeCard,
  sendCardAction,
  sendCardToEnd,
  sendPrompt,
  thumbsDownCard,
} from "./api.ts";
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
import { EnlargedCardDetails } from "./EnlargedCardDetails.tsx";
import { ExportPinnedModal } from "./ExportPinnedModal.tsx";
import { MessageButton } from "./MessageButton.tsx";
import {
  applyOptimisticBoardState,
  shouldAdoptPromptResponseSnapshot,
  type OptimisticCardAction,
  type PendingCardAction,
  type PendingPromptState,
} from "./optimistic-board.ts";
import { ProcessesDropdown } from "./ProcessesDropdown.tsx";
import { PromptBox } from "./PromptBox.tsx";
import { ElapsedTime, RunBar } from "./RunBar.tsx";
import { ThumbsDownPopover } from "./ThumbsDownPopover.tsx";
import { WebSearchModal } from "./WebSearchModal.tsx";

// A card on the board that takes the keyboard focus this many times within this time is no longer shown:
// a card may take it once or twice by accident, while one that takes it in a loop would keep catching keys.
const FOCUS_TAKINGS_TO_STOP_CARD = 3;
const FOCUS_TAKINGS_SPAN_MS = 10_000;

export function BoardView({
  boardId,
  theme,
  titleActionsSlot,
  runBarSlot,
}: {
  boardId: string;
  theme: Theme;
  titleActionsSlot: HTMLElement | null;
  runBarSlot: HTMLElement | null;
}) {
  const [serverBoard, setServerBoard] = useState<BoardReport>();
  const [pendingCardActions, setPendingCardActions] = useState<PendingCardAction[]>([]);
  const [pendingPrompts, setPendingPrompts] = useState<PendingPromptState[]>([]);
  const [actionError, setActionError] = useState<{ cardId: string; message: string }>();
  const [openExportError, setOpenExportError] = useState<string>();
  const nextOpIdRef = useRef(0);
  const lastSettledOpIdRef = useRef(0);
  const sseVersionRef = useRef(0);
  const seenTargetedRunIdsRef = useRef<Set<string>>(new Set());
  const hadActiveBoardOrIngestRunRef = useRef(false);
  const activeBoardIdRef = useRef(boardId);
  activeBoardIdRef.current = boardId;
  const boardElement = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  // While files are dragged over the window, a cover over the whole window takes the drop.
  const [isDragOver, setIsDragOver] = useState(false);
  // A drag over a card reaches only the card's frame, so when a card tells of files dragged into it, the
  // frames let drags through to the window, whose own drag events then raise the cover. A card can do no
  // more than that, so a card that tells of drags without one cannot cover the app.
  const [areFramesLettingDragsThrough, setAreFramesLettingDragsThrough] = useState(false);
  const [addSourcesError, setAddSourcesError] = useState<string>();
  const [enlargedCardId, setEnlargedCardId] = useState<string>();
  const [isAddCardOpen, setIsAddCardOpen] = useState(false);
  const isAddCardOpenRef = useRef(false);
  isAddCardOpenRef.current = isAddCardOpen;
  const addPanelButtonRef = useRef<HTMLButtonElement>(null);
  const [isExportModalOpen, setIsExportModalOpen] = useState(false);
  const isExportModalOpenRef = useRef(false);
  isExportModalOpenRef.current = isExportModalOpen;
  const exportPinnedButtonRef = useRef<HTMLButtonElement>(null);
  const [isWebSearchOpen, setIsWebSearchOpen] = useState(false);
  const isWebSearchOpenRef = useRef(false);
  isWebSearchOpenRef.current = isWebSearchOpen;
  const findOnlineButtonRef = useRef<HTMLButtonElement>(null);
  const [thumbsDownTarget, setThumbsDownTarget] = useState<{ cardId: string; anchor: HTMLButtonElement }>();
  // The cards that kept taking the keyboard focus, while the board is open; their frames are removed from the page.
  const [stoppedCardIds, setStoppedCardIds] = useState<ReadonlySet<string>>(new Set());
  const [columns, setColumns] = useState<BoardColumns>(() => countBoardColumns(window.innerWidth));
  const [cardHeights, setCardHeights] = useState<ReadonlyMap<string, { content: number; footer: number }>>(new Map());
  const [highlightedCardId, setHighlightedCardId] = useState<string>();
  const highlightTimerRef = useRef<number | undefined>(undefined);

  const board = useMemo(
    () => applyOptimisticBoardState(serverBoard, pendingCardActions, pendingPrompts),
    [serverBoard, pendingCardActions, pendingPrompts],
  );
  const enlargedCard = board?.cards.find((card) => card.id === enlargedCardId);

  useEffect(() => {
    setServerBoard(undefined);
    setPendingCardActions([]);
    setPendingPrompts([]);
    setActionError(undefined);
    setAddSourcesError(undefined);
    setOpenExportError(undefined);
    setEnlargedCardId(undefined);
    setIsAddCardOpen(false);
    setIsExportModalOpen(false);
    setIsWebSearchOpen(false);
    setThumbsDownTarget(undefined);
    setStoppedCardIds(new Set());
    setCardHeights(new Map());
    setHighlightedCardId(undefined);
    lastSettledOpIdRef.current = 0;
    sseVersionRef.current = 0;
    seenTargetedRunIdsRef.current = new Set();
    hadActiveBoardOrIngestRunRef.current = false;
    window.clearTimeout(highlightTimerRef.current);
  }, [boardId]);

  useEffect(() => () => window.clearTimeout(highlightTimerRef.current), []);

  useEffect(() => {
    // When the failing card is enlarged, its error stays visible in the modal until closed or retried.
    if (actionError === undefined || actionError.cardId === enlargedCardId) return;
    const timer = window.setTimeout(() => setActionError(undefined), 8000);
    return () => window.clearTimeout(timer);
  }, [actionError, enlargedCardId]);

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

  const dispatchOptimisticCardAction = useCallback(
    async (
      cardId: string,
      action: OptimisticCardAction,
      request: () => Promise<BoardReport>,
      errorContext: string,
      options: { applyOptimistic?: boolean; reportBoardError?: boolean } = {},
    ): Promise<void> => {
      const { applyOptimistic = true, reportBoardError = true } = options;
      const requestBoardId = boardId;
      const opId = ++nextOpIdRef.current;
      setActionError(undefined);
      if (applyOptimistic) {
        setPendingCardActions((current) => [...current, { opId, cardId, action }]);
      }
      try {
        const updatedBoard = await request();
        if (activeBoardIdRef.current !== requestBoardId) return;
        if (applyOptimistic) {
          setPendingCardActions((current) => current.filter((item) => !(item.cardId === cardId && item.opId <= opId)));
        }
        setActionError(undefined);
        if (opId > lastSettledOpIdRef.current) {
          lastSettledOpIdRef.current = opId;
          setServerBoard(updatedBoard);
        }
      } catch (error) {
        if (activeBoardIdRef.current !== requestBoardId) throw error;
        const message = error instanceof Error ? error.message : String(error);
        console.error(`${errorContext} failed:`, message);
        if (applyOptimistic) {
          setPendingCardActions((current) => current.filter((item) => item.opId !== opId));
        }
        if (reportBoardError) setActionError({ cardId, message });
        throw error;
      }
    },
    [boardId],
  );

  const handleCardAction = useCallback(
    (cardId: string, action: CardAction) => {
      void dispatchOptimisticCardAction(
        cardId,
        action,
        () => sendCardAction(boardId, cardId, action),
        `The ${action} on card "${cardId}"`,
      ).catch(() => {});
    },
    [boardId, dispatchOptimisticCardAction],
  );

  const handleOpenThumbsDown = useCallback((cardId: string, anchor: HTMLButtonElement) => {
    setThumbsDownTarget((current) => (current?.cardId === cardId ? undefined : { cardId, anchor }));
  }, []);

  const handleCloseThumbsDown = useCallback((returnFocus: boolean) => {
    setThumbsDownTarget((current) => {
      if (returnFocus && current !== undefined && current.anchor.isConnected) {
        const anchor = current.anchor;
        queueMicrotask(() => {
          if (anchor.isConnected) anchor.focus({ preventScroll: true });
        });
      }
      return undefined;
    });
  }, []);

  const handleRemoveCard = useCallback(
    (cardId: string, reason?: string) =>
      dispatchOptimisticCardAction(
        cardId,
        "thumbs-down",
        () => thumbsDownCard(boardId, cardId, reason === undefined ? {} : { reason }),
        `Removing card "${cardId}"`,
        { applyOptimistic: false, reportBoardError: false },
      ),
    [boardId, dispatchOptimisticCardAction],
  );

  const handleSendCardToEnd = useCallback(
    (cardId: string, reason?: string) =>
      dispatchOptimisticCardAction(
        cardId,
        "send-to-end",
        () => sendCardToEnd(boardId, cardId, reason === undefined ? {} : { reason }),
        `Sending card "${cardId}" to the end`,
        { reportBoardError: false },
      ),
    [boardId, dispatchOptimisticCardAction],
  );

  const handleRemakeCard = useCallback(
    (cardId: string, feedback: string) =>
      dispatchOptimisticCardAction(
        cardId,
        "remake-card",
        () => remakeCard(boardId, cardId, { feedback }),
        `Remaking card "${cardId}"`,
        { reportBoardError: false },
      ),
    [boardId, dispatchOptimisticCardAction],
  );

  const handleSendPrompt = useCallback(
    async (text: string, cardId?: string) => {
      const requestBoardId = boardId;
      const opId = ++nextOpIdRef.current;
      const sseVersionAtStart = sseVersionRef.current;
      const trimmed = text.replace(/\s+/g, " ").trim();
      const label = trimmed.length <= 48 ? trimmed : `${trimmed.slice(0, 47).trimEnd()}…`;
      setPendingPrompts((current) => [
        ...current,
        { opId, label: label || "Prompt", startedAt: new Date().toISOString(), ...(cardId === undefined ? {} : { cardId }) },
      ]);
      try {
        const updatedBoard = await sendPrompt(requestBoardId, cardId === undefined ? { text } : { text, cardId });
        if (activeBoardIdRef.current !== requestBoardId) return updatedBoard;
        setPendingPrompts((current) => current.filter((item) => item.opId !== opId));
        // Only adopt the POST snapshot when no newer SSE update has already advanced past or removed the new run.
        setServerBoard((current) =>
          shouldAdoptPromptResponseSnapshot(current, updatedBoard, {
            sseReceivedAfterStart: sseVersionRef.current > sseVersionAtStart,
            seenTargetedRunIds: seenTargetedRunIdsRef.current,
          })
            ? updatedBoard
            : current,
        );
        return updatedBoard;
      } catch (error) {
        if (activeBoardIdRef.current === requestBoardId) {
          setPendingPrompts((current) => current.filter((item) => item.opId !== opId));
        }
        throw error;
      }
    },
    [boardId],
  );

  const handleEnlarge = useCallback((cardId: string) => {
    const active = document.activeElement;
    returnFocusRef.current =
      active instanceof HTMLElement && active !== document.body && !(active instanceof HTMLIFrameElement) ? active : null;
    setActionError((current) => (current?.cardId === cardId ? current : undefined));
    setEnlargedCardId(cardId);
  }, []);

  const handleCloseEnlarged = useCallback(() => {
    setActionError(undefined);
    setThumbsDownTarget(undefined);
    setEnlargedCardId(undefined);
    const previous = returnFocusRef.current;
    returnFocusRef.current = null;
    if (previous !== null && previous.isConnected) {
      queueMicrotask(() => {
        if (previous.isConnected) previous.focus({ preventScroll: true });
      });
    }
  }, []);

  const handleCloseAddCard = useCallback(() => {
    setIsAddCardOpen(false);
    queueMicrotask(() => {
      if (addPanelButtonRef.current?.isConnected) addPanelButtonRef.current.focus({ preventScroll: true });
    });
  }, []);

  const handleCloseExportModal = useCallback(() => {
    setIsExportModalOpen(false);
    queueMicrotask(() => {
      if (exportPinnedButtonRef.current?.isConnected && !exportPinnedButtonRef.current.disabled) {
        exportPinnedButtonRef.current.focus({ preventScroll: true });
      }
    });
  }, []);

  const handleCloseWebSearch = useCallback(() => {
    setIsWebSearchOpen(false);
    queueMicrotask(() => {
      if (findOnlineButtonRef.current?.isConnected) findOnlineButtonRef.current.focus({ preventScroll: true });
    });
  }, []);

  const handleShowAgain = useCallback((cardId: string) => {
    setStoppedCardIds((current) => {
      if (!current.has(cardId)) return current;
      const shown = new Set(current);
      shown.delete(cardId);
      return shown;
    });
  }, []);

  useEffect(() => {
    const events = new EventSource(`${boardPath(boardId)}/events`);
    events.onmessage = (event) => {
      const nextBoard = JSON.parse(event.data) as BoardReport;
      sseVersionRef.current += 1;
      for (const run of nextBoard.targetedRuns) {
        seenTargetedRunIdsRef.current.add(run.id);
      }
      setServerBoard(nextBoard);
    };
    return () => events.close();
  }, [boardId]);

  const hasActiveBoardOrIngestRun =
    serverBoard !== undefined &&
    (serverBoard.run !== null || serverBoard.targetedRuns.some((run) => run.kind === "source-ingest"));

  // A refused or failed add is reported until the board run or source-ingest run(s) after it have ended.
  useEffect(() => {
    if (hadActiveBoardOrIngestRunRef.current && !hasActiveBoardOrIngestRun) {
      setAddSourcesError(undefined);
    }
    hadActiveBoardOrIngestRunRef.current = hasActiveBoardOrIngestRun;
  }, [hasActiveBoardOrIngestRun]);

  // A drag brings no pointer moves or presses, so these, a drop and a drag leaving the window mean that no files are being dragged.
  function endDrag() {
    setIsDragOver(false);
    setAreFramesLettingDragsThrough(false);
  }

  useEffect(() => {
    // Once the frames let drags through, a drag held still over a card may bring the window a dragover without a dragenter.
    const onDragEnterOrOver = (event: globalThis.DragEvent) => {
      if (isAddCardOpenRef.current || isExportModalOpenRef.current || isWebSearchOpenRef.current) return;
      if (event.dataTransfer?.types.includes("Files")) setIsDragOver(true);
    };
    const onMessage = (event: MessageEvent) => {
      if (isAddCardOpenRef.current || isExportModalOpenRef.current || isWebSearchOpenRef.current) return;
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
    const choose = window.deepDive?.chooseFiles;
    if (typeof choose !== "function") {
      setAddSourcesError("Open the desktop app to choose files from disk.");
      return;
    }
    choose().then(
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

  const isThumbsDownCardPresent = thumbsDownTarget !== undefined && (board?.cards.some((card) => card.id === thumbsDownTarget.cardId) ?? false);
  useEffect(() => {
    if (thumbsDownTarget !== undefined && !isThumbsDownCardPresent) setThumbsDownTarget(undefined);
  }, [thumbsDownTarget, isThumbsDownCardPresent]);

  useEffect(() => {
    if (!isCardEnlarged) return;
    const onKeyDown = (event: KeyboardEvent) => {
      // An Escape that closed something inside the window first, such as the picker's list, leaves the card enlarged.
      if (event.key === "Escape" && !event.defaultPrevented) handleCloseEnlarged();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isCardEnlarged, handleCloseEnlarged]);

  // The cards stay in the page in the order of their ids, because a frame that moves in the page
  // loads its card again; each card takes its place on the board from pinboard packing.
  const orderedCards = board?.cards ?? [];
  const pinnedCount = orderedCards.filter((card) => card.pinned).length;

  const cardsById = useMemo(() => [...orderedCards].sort((a, b) => a.id.localeCompare(b.id)), [orderedCards]);
  const placements = useMemo(
    () =>
      placeBoardCards(
        orderedCards.map((card) => {
          const measured = cardHeights.get(card.id);
          return {
            id: card.id,
            width: card.width,
            pinned: card.pinned,
            isDemoted: Boolean(card.isDemoted),
            rows: calculateCardRows(
              measured?.content ?? DEFAULT_CARD_HEIGHT,
              measured?.footer ?? 0,
              card.isNew || Boolean(card.isRemaking),
              stoppedCardIds.has(card.id),
            ),
          };
        }),
        columns,
      ),
    [orderedCards, cardHeights, stoppedCardIds, columns],
  );

  const scrollToCard = useCallback((cardId: string) => {
    setEnlargedCardId(undefined);
    const targetElement = boardElement.current?.querySelector<HTMLElement>(`.card[data-card-id="${CSS.escape(cardId)}"]`);
    targetElement?.scrollIntoView({ behavior: "smooth", block: "center" });
    setHighlightedCardId(cardId);
    window.clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = window.setTimeout(() => setHighlightedCardId(undefined), 1500);
  }, []);

  const hasActiveProcesses = board !== undefined && (board.run !== null || board.activeProcesses.length > 0);
  const isInitializingBoard = board !== undefined && orderedCards.length === 0 && hasActiveProcesses;
  const activeStartedAt =
    board?.run?.startedAt ?? board?.activeProcesses.find((process) => process.startedAt !== undefined)?.startedAt;

  return (
    <div
      ref={boardElement}
      className={areFramesLettingDragsThrough ? "board frames-let-drags-through" : "board"}
      style={orderedCards.length > 0 ? { gridAutoRows: GRID_ROW_HEIGHT, columnGap: GRID_GAP } : { columnGap: GRID_GAP }}
    >
      {board !== undefined && orderedCards.length === 0 && (
        hasActiveProcesses ? (
          <div className="board-initializing" role="status" aria-live="polite">
            <div className="board-initializing-header">
              <Loader2 size={18} strokeWidth={1.85} className="spin board-initializing-spinner" aria-hidden="true" />
              <h2 className="board-initializing-title">Initializing board…</h2>
            </div>
            <p className="board-initializing-subtitle">Reading your sources and building the first cards.</p>
            {activeStartedAt !== undefined && <ElapsedTime since={activeStartedAt} className="board-initializing-elapsed" />}
          </div>
        ) : (
          <div className="board-empty">
            <h2 className="board-empty-title">No cards yet</h2>
            <p className="board-empty-subtitle">
              {board.endOfRunMessage ?? "Click Update board or send a prompt to get started."}
            </p>
          </div>
        )
      )}
      {cardsById.map((card) => (
        <CardFrame
          key={card.id}
          boardId={boardId}
          card={card}
          placement={placements.get(card.id)!}
          theme={theme}
          isEnlarged={card.id === enlargedCard?.id}
          isBackgroundInert={isCardEnlarged && card.id !== enlargedCard?.id}
          isStopped={stoppedCardIds.has(card.id)}
          isHighlighted={card.id === highlightedCardId}
          isThumbsDownOpen={thumbsDownTarget?.cardId === card.id}
          actionError={actionError?.cardId === card.id ? actionError.message : undefined}
          onBoardHeightChange={handleBoardHeightChange}
          onCardAction={handleCardAction}
          onOpenThumbsDown={handleOpenThumbsDown}
          onEnlarge={handleEnlarge}
          onClose={handleCloseEnlarged}
          onShowAgain={handleShowAgain}
        >
          {card.id === enlargedCard?.id && (
            <EnlargedCardDetails board={board!} cardId={card.id} onOpenCard={handleEnlarge} onSendPrompt={handleSendPrompt} />
          )}
        </CardFrame>
      ))}
      {isCardEnlarged && <div className="enlarged-backdrop" onClick={handleCloseEnlarged} />}
      {thumbsDownTarget !== undefined && isThumbsDownCardPresent && (
        <ThumbsDownPopover
          key={thumbsDownTarget.cardId}
          cardId={thumbsDownTarget.cardId}
          anchor={thumbsDownTarget.anchor}
          onRemove={handleRemoveCard}
          onSendToEnd={handleSendCardToEnd}
          onRemake={handleRemakeCard}
          onClose={handleCloseThumbsDown}
        />
      )}
      {isDragOver && (
        <div
          className="drop-cover"
          onDragOver={(event) => event.preventDefault()}
          onDragLeave={endDrag}
          onDrop={dropFiles}
        >
          <div className="drop-cover-inner">
            <FileUp size={24} strokeWidth={1.6} aria-hidden="true" />
            <span>Drop files to add them as sources</span>
          </div>
        </div>
      )}
      {board !== undefined &&
        titleActionsSlot !== null &&
        createPortal(
          <button
            ref={exportPinnedButtonRef}
            className="export-pinned-button"
            onClick={() => {
              setEnlargedCardId(undefined);
              setIsAddCardOpen(false);
              setIsWebSearchOpen(false);
              setIsExportModalOpen(true);
            }}
            disabled={pinnedCount === 0}
            aria-label={pinnedCount > 0 ? `Export pinned (${pinnedCount})` : "Export pinned"}
            title={pinnedCount === 0 ? "Pin at least one card to export" : `Export ${pinnedCount} pinned`}
          >
            <FolderOutput size={14} strokeWidth={1.85} aria-hidden="true" />
            <span>Export pinned</span>
            {pinnedCount > 0 && <span className="export-pinned-count">{pinnedCount}</span>}
          </button>,
          titleActionsSlot,
        )}
      {board !== undefined &&
        runBarSlot !== null &&
        createPortal(
          <>
            {addSourcesError !== undefined && <MessageButton key={addSourcesError} message={addSourcesError} />}
            {actionError !== undefined && actionError.cardId !== enlargedCard?.id && (
              <MessageButton key={`action:${actionError.cardId}:${actionError.message}`} message={actionError.message} />
            )}
            <ProcessesDropdown
              boardId={boardId}
              processes={board.activeProcesses}
              isInitializingBoard={isInitializingBoard}
              onFocusCard={scrollToCard}
              onBoardUpdated={setServerBoard}
            />
            <RunBar board={board} />
            <button
              ref={findOnlineButtonRef}
              className="web-search-button"
              onClick={() => {
                setEnlargedCardId(undefined);
                setIsAddCardOpen(false);
                setIsExportModalOpen(false);
                setIsWebSearchOpen(true);
              }}
              aria-label="Find online"
              title="Find online"
            >
              <Globe size={14} strokeWidth={1.85} aria-hidden="true" />
              <span>Find online</span>
            </button>
            <button
              ref={addPanelButtonRef}
              className="add-panel-button"
              onClick={() => {
                setEnlargedCardId(undefined);
                setIsExportModalOpen(false);
                setIsWebSearchOpen(false);
                setIsAddCardOpen(true);
              }}
              aria-label="Add panel"
              title="Add panel"
            >
              <SquarePlus size={14} strokeWidth={1.85} aria-hidden="true" />
              <span>Add panel</span>
            </button>
            <button className="add-sources" onClick={chooseFiles} aria-label="Add data" title="Add data">
              <Plus size={14} strokeWidth={1.9} aria-hidden="true" />
              <span>Add data</span>
            </button>
          </>,
          runBarSlot,
        )}
      {board?.lastExport != null && (
        <div
          className={board.lastExport.status === "failed" ? "export-toast export-toast--error" : "export-toast"}
          role={board.lastExport.status === "failed" ? "alert" : "status"}
        >
          <span className="export-toast-icon" aria-hidden="true">
            {board.lastExport.status === "failed" ? (
              <AlertTriangle size={14} strokeWidth={2} />
            ) : (
              <Check size={14} strokeWidth={2.2} />
            )}
          </span>
          <div className="export-toast-body">
            {board.lastExport.status === "succeeded" && board.lastExport.result !== undefined ? (
              <>
                <span className="export-toast-title">
                  Exported {board.lastExport.result.pinnedCount}{" "}
                  {board.lastExport.result.pinnedCount === 1 ? "card" : "cards"}
                </span>
                <code className="export-toast-path" title={board.lastExport.result.exportFolder}>
                  {board.lastExport.result.exportFolder}
                </code>
                {board.lastExport.result.warnings.length > 0 && (
                  <span className="export-toast-warn" title={board.lastExport.result.warnings.join("\n")}>
                    {board.lastExport.result.warnings[0]}
                    {board.lastExport.result.warnings.length > 1
                      ? ` (+${board.lastExport.result.warnings.length - 1} more)`
                      : ""}
                  </span>
                )}
              </>
            ) : (
              <>
                <span className="export-toast-title">Export failed</span>
                <span className="export-toast-warn">{board.lastExport.error}</span>
              </>
            )}
            {openExportError !== undefined && <span className="export-toast-warn">{openExportError}</span>}
          </div>
          {board.lastExport.status === "succeeded" &&
            board.lastExport.result !== undefined &&
            typeof window.deepDive?.openExportFolder === "function" && (
              <button
                type="button"
                className="export-toast-open"
                onClick={() => {
                  setOpenExportError(undefined);
                  window.deepDive.openExportFolder!(board.lastExport!.result!.exportFolder).catch((err: Error) =>
                    setOpenExportError(err.message),
                  );
                }}
              >
                <FolderOpen size={13} strokeWidth={1.85} aria-hidden="true" />
                <span>Open folder</span>
              </button>
            )}
          <button
            type="button"
            className="export-toast-close"
            aria-label="Dismiss export notification"
            title="Dismiss"
            onClick={() => {
              setOpenExportError(undefined);
              void dismissLastExport(boardId)
                .then((updated) => {
                  if (activeBoardIdRef.current === boardId) setServerBoard(updated);
                })
                .catch((err: Error) => setOpenExportError(err.message));
            }}
          >
            <X size={14} strokeWidth={1.85} aria-hidden="true" />
          </button>
        </div>
      )}
      {board !== undefined && isWebSearchOpen && (
        <WebSearchModal boardId={boardId} onClose={handleCloseWebSearch} onStarted={setServerBoard} />
      )}
      {board !== undefined && isAddCardOpen && (
        <AddCardModal boardId={boardId} onClose={handleCloseAddCard} onCreated={setServerBoard} />
      )}
      {board !== undefined && isExportModalOpen && (
        <ExportPinnedModal
          board={board}
          pinnedCount={pinnedCount}
          onClose={handleCloseExportModal}
          onStarted={setServerBoard}
        />
      )}
      {board !== undefined && (
        <div className="prompt-dock-host" inert={isCardEnlarged}>
          <PromptBox
            board={board}
            onBoardSaved={setServerBoard}
            onSendPrompt={handleSendPrompt}
            onFocusCard={scrollToCard}
          />
        </div>
      )}
    </div>
  );
}
