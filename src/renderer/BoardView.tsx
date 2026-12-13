import { AlertTriangle, Check, FileUp, FolderOpen, Loader2, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { createPortal } from "react-dom";
import { CARD_DRAG_MESSAGE, WAITING_JOB_STATES, type BoardReport, type CardAction, type CardView, type SinceLastVisitReport, type Theme } from "../shared/api.ts";
import type { MemoryFileKind } from "../shared/board-memory.ts";
import { ActionsMenu } from "./ActionsMenu.tsx";
import { AddCardModal } from "./AddCardModal.tsx";
import {
  addSources,
  boardPath,
  dismissLastExport,
  readBoard,
  readSinceLastVisit,
  recordLastVisit,
  remakeCard,
  runSpec,
  sendCardAction,
  sendCardToEnd,
  sendPrompt,
  thumbsDownCard,
} from "./api.ts";
import {
  countBoardColumns,
  FOUR_COLUMN_MIN_WIDTH,
  placeBand,
  placeBoardCards,
  THREE_COLUMN_MIN_WIDTH,
  TWO_COLUMN_MIN_WIDTH,
  type BoardColumns,
} from "./board-layout.ts";
import { CardBand } from "./CardBand.tsx";
import { calculateCardRows, CardFrame, DEFAULT_CARD_HEIGHT, GRID_GAP, GRID_ROW_HEIGHT } from "./CardFrame.tsx";
import { readDroppedFiles } from "./dropped-files.ts";
import type { NextTestSpecView } from "./DirectionParts.tsx";
import { EnlargedCardDetails } from "./EnlargedCardDetails.tsx";
import { ExportPinnedModal } from "./ExportPinnedModal.tsx";
import { formatEstimate } from "./format-estimate.ts";
import { JobsDropdown } from "./JobsDropdown.tsx";
import { MessageButton } from "./MessageButton.tsx";
import {
  applyOptimisticBoardState,
  isNewerBoardReport,
  type OptimisticCardAction,
  type PendingCardAction,
  type PendingPromptState,
} from "./optimistic-board.ts";
import { PromptBox } from "./PromptBox.tsx";
import { ElapsedTime, RunBar } from "./RunBar.tsx";
import { SinceLastVisit } from "./SinceLastVisit.tsx";
import { SpecModal } from "./SpecModal.tsx";
import { StartUpQuestions } from "./StartUpQuestions.tsx";
import { ThumbsDownPopover, type ThumbsDownPopoverProps } from "./ThumbsDownPopover.tsx";
import { WebSearchModal } from "./WebSearchModal.tsx";

// A card on the board that takes the keyboard focus this many times within this time is no longer shown:
// a card may take it once or twice by accident, while one that takes it in a loop would keep catching keys.
const FOCUS_TAKINGS_TO_STOP_CARD = 3;
const FOCUS_TAKINGS_SPAN_MS = 10_000;
// A broken stream of live updates is said to be reconnecting once it has stayed broken this long, and a stream the
// server closed is opened again after this long.
const RECONNECTING_NOTICE_DELAY_MS = 2_000;
const STREAM_REOPEN_DELAY_MS = 3_000;
// The height of a band below the board, such as More results, in board grid rows: its line and its button, and the gap below it.
const BAND_ROWS = Math.ceil((38 + GRID_GAP) / GRID_ROW_HEIGHT);

export function BoardView({
  boardId,
  theme,
  runBarSlot,
  onBack,
}: {
  boardId: string;
  theme: Theme;
  runBarSlot: HTMLElement | null;
  onBack: () => void;
}) {
  const [serverBoard, setServerBoard] = useState<BoardReport>();
  // Why the last read of the board failed, until a read succeeds; then the board shown may be out of date.
  const [readError, setReadError] = useState<string>();
  // Counts the user's retries; each opens the live updates again.
  const [readAttempt, setReadAttempt] = useState(0);
  // The live updates broke a while ago and have not come back yet, so the board shown may be out of date.
  const [isReconnecting, setIsReconnecting] = useState(false);
  const [pendingCardActions, setPendingCardActions] = useState<PendingCardAction[]>([]);
  const [pendingPrompts, setPendingPrompts] = useState<PendingPromptState[]>([]);
  const [actionError, setActionError] = useState<{ cardId: string; message: string }>();
  const [openExportError, setOpenExportError] = useState<string>();
  const nextOpIdRef = useRef(0);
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
  const [isExportModalOpen, setIsExportModalOpen] = useState(false);
  const isExportModalOpenRef = useRef(false);
  isExportModalOpenRef.current = isExportModalOpen;
  const [isWebSearchOpen, setIsWebSearchOpen] = useState(false);
  /** The spec opened for editing from the direction card whose next test it carries out. */
  const [openSpecId, setOpenSpecId] = useState<string>();
  const jobsButtonRef = useRef<HTMLButtonElement>(null);
  const isWebSearchOpenRef = useRef(false);
  isWebSearchOpenRef.current = isWebSearchOpen;
  // The dialogs opened from the Actions menu give the focus back to its button when they close.
  const actionsButtonRef = useRef<HTMLButtonElement>(null);
  const [thumbsDownTarget, setThumbsDownTarget] = useState<{ cardId: string; anchor: HTMLButtonElement; initial?: ThumbsDownPopoverProps["initial"] }>();
  // The cards that kept taking the keyboard focus, while the board is open; their frames are removed from the page.
  const [stoppedCardIds, setStoppedCardIds] = useState<ReadonlySet<string>>(new Set());
  const [columns, setColumns] = useState<BoardColumns>(() => countBoardColumns(window.innerWidth));
  const [cardHeights, setCardHeights] = useState<ReadonlyMap<string, { content: number; footer: number }>>(new Map());
  const [highlightedCardIds, setHighlightedCardIds] = useState<ReadonlySet<string>>(new Set());
  const highlightTimerRef = useRef<number | undefined>(undefined);
  // More results and Set aside are closed when a board opens; closed, their cards are not loaded.
  const [isMoreResultsOpen, setIsMoreResultsOpen] = useState(false);
  const [isSetAsideOpen, setIsSetAsideOpen] = useState(false);
  // The cards to scroll to once More results or Set aside has opened for them.
  const pendingScrollCardIdsRef = useRef<string[] | undefined>(undefined);
  // What changed since the user last left the board, as it was when the board opened, until the user dismisses it.
  const [sinceLastVisit, setSinceLastVisit] = useState<SinceLastVisitReport | null>(null);
  // The file of the board's memory that a link asked to show; a new request opens it again.
  const [memoryRequest, setMemoryRequest] = useState<{ kind: MemoryFileKind }>();

  const board = useMemo(
    () => applyOptimisticBoardState(serverBoard, pendingCardActions, pendingPrompts),
    [serverBoard, pendingCardActions, pendingPrompts],
  );
  const enlargedCard = board?.cards.find((card) => card.id === enlargedCardId);
  const boardRef = useRef(board);
  boardRef.current = board;
  // The enlarged card as it is shown: the version at its opening, until the user reloads it, kept up to date while it is that version.
  const [shownCard, setShownCard] = useState<CardView>();
  const isEnlargedCardChanged = enlargedCard !== undefined && enlargedCard.version !== shownCard?.version;
  if (enlargedCard !== undefined && !isEnlargedCardChanged && enlargedCard !== shownCard) setShownCard(enlargedCard);
  const findShownVersion = (card: CardView) => (card.id === enlargedCard?.id && isEnlargedCardChanged ? shownCard! : card);

  useEffect(() => {
    setServerBoard(undefined);
    setReadError(undefined);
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
    setHighlightedCardIds(new Set());
    setIsMoreResultsOpen(false);
    pendingScrollCardIdsRef.current = undefined;
    hadActiveBoardOrIngestRunRef.current = false;
    window.clearTimeout(highlightTimerRef.current);
  }, [boardId]);

  useEffect(() => () => window.clearTimeout(highlightTimerRef.current), []);

  useEffect(() => {
    let isCurrent = true;
    setSinceLastVisit(null);
    readSinceLastVisit(boardId).then(
      (report) => {
        if (isCurrent) setSinceLastVisit(report);
      },
      (error: Error) => console.error(`Reading what changed on board "${boardId}" since the last visit failed:`, error.message),
    );
    return () => {
      isCurrent = false;
    };
  }, [boardId]);

  const dismissSinceLastVisit = useCallback(() => {
    setSinceLastVisit(null);
    recordLastVisit(boardId).catch((error: Error) => console.error(`Recording the visit of board "${boardId}" failed:`, error.message));
  }, [boardId]);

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

  /** Shows a board report from the live updates or from a response, unless it is of another board or the window shows a later one. */
  const adoptBoard = useCallback((next: BoardReport) => {
    if (next.id !== activeBoardIdRef.current) return;
    setServerBoard((current) => (isNewerBoardReport(current, next) ? next : current));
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
        adoptBoard(updatedBoard);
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
    [boardId, adoptBoard],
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

  const handleOpenThumbsDown = useCallback((cardId: string, anchor: HTMLButtonElement, initial?: ThumbsDownPopoverProps["initial"]) => {
    setThumbsDownTarget((current) => (current?.cardId === cardId ? undefined : { cardId, anchor, ...(initial === undefined ? {} : { initial }) }));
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
    (cardId: string, reason: string | undefined, acrossBoard: boolean) =>
      dispatchOptimisticCardAction(
        cardId,
        "thumbs-down",
        () => thumbsDownCard(boardId, cardId, reason === undefined ? {} : { reason, acrossBoard }),
        `Removing card "${cardId}"`,
        { applyOptimistic: false, reportBoardError: false },
      ),
    [boardId, dispatchOptimisticCardAction],
  );

  const handleSendCardToEnd = useCallback(
    (cardId: string, reason: string | undefined, acrossBoard: boolean) =>
      dispatchOptimisticCardAction(
        cardId,
        "send-to-end",
        () => sendCardToEnd(boardId, cardId, reason === undefined ? {} : { reason, acrossBoard }),
        `Setting card "${cardId}" aside`,
        { reportBoardError: false },
      ),
    [boardId, dispatchOptimisticCardAction],
  );

  const handleRemakeCard = useCallback(
    (cardId: string, feedback: string, acrossBoard: boolean) =>
      dispatchOptimisticCardAction(
        cardId,
        "remake-card",
        () => remakeCard(boardId, cardId, { feedback, acrossBoard }),
        `Remaking card "${cardId}"`,
        { reportBoardError: false },
      ),
    [boardId, dispatchOptimisticCardAction],
  );

  const handleSendPrompt = useCallback(
    async (text: string, cardId?: string) => {
      const requestBoardId = boardId;
      const opId = ++nextOpIdRef.current;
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
        adoptBoard(updatedBoard);
        return updatedBoard;
      } catch (error) {
        if (activeBoardIdRef.current === requestBoardId) {
          setPendingPrompts((current) => current.filter((item) => item.opId !== opId));
        }
        throw error;
      }
    },
    [boardId, adoptBoard],
  );

  const handleEnlarge = useCallback((cardId: string) => {
    const active = document.activeElement;
    returnFocusRef.current =
      active instanceof HTMLElement && active !== document.body && !(active instanceof HTMLIFrameElement) ? active : null;
    setActionError((current) => (current?.cardId === cardId ? current : undefined));
    setShownCard(boardRef.current?.cards.find((card) => card.id === cardId));
    setEnlargedCardId(cardId);
  }, []);

  // A card under a closed More results or Set aside opens with its band, so that it is in its place when it closes.
  const handleOpenCard = useCallback(
    (cardId: string) => {
      const card = boardRef.current?.cards.find((shown) => shown.id === cardId);
      if (card?.moreResults !== undefined) setIsMoreResultsOpen(true);
      if (card?.isDemoted) setIsSetAsideOpen(true);
      handleEnlarge(cardId);
    },
    [handleEnlarge],
  );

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

  const focusActionsButton = useCallback(() => {
    queueMicrotask(() => actionsButtonRef.current?.focus({ preventScroll: true }));
  }, []);

  const handleCloseAddCard = useCallback(() => {
    setIsAddCardOpen(false);
    focusActionsButton();
  }, [focusActionsButton]);

  const handleCloseExportModal = useCallback(() => {
    setIsExportModalOpen(false);
    focusActionsButton();
  }, [focusActionsButton]);

  // The enlarged card holds the keyboard focus, so it closes for the spec, which opens over the board, and for Jobs.
  const handleEditSpec = useCallback(
    (specId: string) => {
      handleCloseEnlarged();
      setOpenSpecId(specId);
    },
    [handleCloseEnlarged],
  );
  const handleOpenJobs = useCallback(() => {
    handleCloseEnlarged();
    // The Jobs button also closes Jobs, so it is clicked only while Jobs is closed.
    if (jobsButtonRef.current?.getAttribute("aria-expanded") !== "true") jobsButtonRef.current?.click();
  }, [handleCloseEnlarged]);

  // The same request as Run in Jobs; a refusal is shown at the card.
  const handleRunSpec = useCallback(
    (cardId: string, specId: string) => {
      const requestBoardId = boardId;
      setActionError(undefined);
      runSpec(boardId, specId).then(
        (updated) => {
          if (activeBoardIdRef.current === requestBoardId) adoptBoard(updated);
        },
        (error: Error) => {
          if (activeBoardIdRef.current === requestBoardId) setActionError({ cardId, message: error.message });
        },
      );
    },
    [boardId, adoptBoard],
  );

  const handleCloseWebSearch = useCallback(() => {
    setIsWebSearchOpen(false);
    focusActionsButton();
  }, [focusActionsButton]);

  const handleShowAgain = useCallback((cardId: string) => {
    setStoppedCardIds((current) => {
      if (!current.has(cardId)) return current;
      const shown = new Set(current);
      shown.delete(cardId);
      return shown;
    });
  }, []);

  useEffect(() => {
    let events: EventSource;
    let reconnectingTimer: number | undefined;
    let reopenTimer: number | undefined;
    const openEvents = () => {
      events = new EventSource(`${boardPath(boardId)}/events`);
      // Only a board report from the stream shows that the live updates are back.
      events.onmessage = (event) => {
        window.clearTimeout(reconnectingTimer);
        reconnectingTimer = undefined;
        setIsReconnecting(false);
        setReadError(undefined);
        adoptBoard(JSON.parse(event.data) as BoardReport);
      };
      // A failed read ends the stream with its reason; the browser then opens the stream again.
      events.addEventListener("read-failed", (event) => setReadError((JSON.parse(event.data) as { error: string }).error));
      events.onerror = () => {
        reconnectingTimer ??= window.setTimeout(() => setIsReconnecting(true), RECONNECTING_NOTICE_DELAY_MS);
        // The browser opens a broken stream again by itself, but not one the server closed: the board's own read
        // says why, and the stream is opened again a little later.
        if (events.readyState !== EventSource.CLOSED) return;
        readBoard(boardId).then(
          (report) => {
            setReadError(undefined);
            adoptBoard(report);
          },
          (error: Error) => setReadError(error.message),
        );
        reopenTimer = window.setTimeout(openEvents, STREAM_REOPEN_DELAY_MS);
      };
    };
    openEvents();
    return () => {
      events.close();
      window.clearTimeout(reconnectingTimer);
      window.clearTimeout(reopenTimer);
      setIsReconnecting(false);
    };
  }, [boardId, adoptBoard, readAttempt]);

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
  // A spec that leaves Jobs, such as one the user dismissed, closes.
  const openSpecJob = board?.queuedJobs.find((job) => job.id === openSpecId);
  // A card that is no longer shown, after a thumbs down for example, is closed, so that it does not open by itself when it comes back.
  useEffect(() => {
    if (!isCardEnlarged) setEnlargedCardId(undefined);
  }, [isCardEnlarged]);

  const thumbsDownTargetCard = thumbsDownTarget === undefined ? undefined : board?.cards.find((card) => card.id === thumbsDownTarget.cardId);
  const isThumbsDownCardPresent = thumbsDownTargetCard !== undefined;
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

  const moreResultsCards = useMemo(() => orderedCards.filter((card) => card.moreResults !== undefined), [orderedCards]);
  const setAsideCards = useMemo(() => orderedCards.filter((card) => card.isDemoted), [orderedCards]);
  const { placements, moreResultsBandRow, setAsideBandRow } = useMemo(() => {
    const toPinboardCard = (card: CardView) => {
      const measured = cardHeights.get(card.id);
      return {
        id: card.id,
        width: card.width,
        pinned: card.pinned,
        rows: calculateCardRows(
          measured?.content ?? DEFAULT_CARD_HEIGHT,
          measured?.footer ?? 0,
          card.isNew || Boolean(card.isRemaking) || card.restsOnRemade !== undefined,
          stoppedCardIds.has(card.id),
        ),
      };
    };
    const boardPlacements = placeBoardCards(orderedCards.filter((card) => card.moreResults === undefined && !card.isDemoted).map(toPinboardCard), columns);
    const moreResults = moreResultsCards.length === 0 ? undefined : placeBand(boardPlacements, 1, moreResultsCards.map(toPinboardCard), columns, BAND_ROWS);
    // Set aside comes after the More results band, and after its cards when it is open.
    const abovePlacements = moreResults !== undefined && isMoreResultsOpen ? new Map([...boardPlacements, ...moreResults.placements]) : boardPlacements;
    const setAside = setAsideCards.length === 0 ? undefined : placeBand(abovePlacements, moreResults === undefined ? 1 : moreResults.bandRow + BAND_ROWS, setAsideCards.map(toPinboardCard), columns, BAND_ROWS);
    return {
      placements: new Map([...boardPlacements, ...(moreResults?.placements ?? []), ...(setAside?.placements ?? [])]),
      moreResultsBandRow: moreResults?.bandRow,
      setAsideBandRow: setAside?.bandRow,
    };
  }, [orderedCards, moreResultsCards, setAsideCards, isMoreResultsOpen, cardHeights, stoppedCardIds, columns]);
  // A closed band loads none of its cards, except one that is enlarged, which stays open where it is.
  const cardsById = useMemo(
    () =>
      orderedCards
        .filter((card) => ((card.moreResults === undefined || isMoreResultsOpen) && (!card.isDemoted || isSetAsideOpen)) || card.id === enlargedCardId)
        .sort((a, b) => a.id.localeCompare(b.id)),
    [orderedCards, isMoreResultsOpen, isSetAsideOpen, enlargedCardId],
  );
  const newMoreResultsCount = moreResultsCards.filter((card) => card.isNew).length;

  const shownCardIds = useMemo(() => new Set(orderedCards.map((card) => card.id)), [orderedCards]);
  /** The title of a card that is shown, on the board or in a band, or its card id when its card file has none; undefined for a card that is not shown. */
  const findCardTitle = (cardId: string | undefined) => {
    const card = cardId === undefined ? undefined : orderedCards.find((shown) => shown.id === cardId);
    return card === undefined ? undefined : (card.title ?? card.id);
  };
  /** Where the spec of a direction card's next test stands; undefined once it is dismissed or gone. */
  const findNextTestSpec = (specId: string | undefined): NextTestSpecView | undefined => {
    const job = specId === undefined ? undefined : board?.queuedJobs.find((queued) => queued.id === specId);
    if (job === undefined) return undefined;
    const { title } = job;
    if (WAITING_JOB_STATES.includes(job.state)) {
      return { status: "waiting", title, ...(job.estimate === null ? {} : { estimate: formatEstimate(job.estimate) }), isEstimateOutOfDate: job.estimateOutOfDate };
    }
    if (job.state === "done") {
      const cardId = job.lastRun?.cardIds.find((madeCardId) => shownCardIds.has(madeCardId));
      return { status: "finished", title, ...(cardId === undefined ? {} : { cardId }) };
    }
    if (job.state === "running" || job.state === "failed" || job.state === "stopped") return { status: job.state, title };
    return undefined;
  };

  /** Scrolls the board to the first of the cards, in the order the board shows them, and highlights all of them briefly; opens More results or Set aside first when it holds one of them. */
  const scrollToCards = useCallback(
    (cardIds: string[]) => {
      setEnlargedCardId(undefined);
      const opensMoreResults = !isMoreResultsOpen && moreResultsCards.some((card) => cardIds.includes(card.id));
      const opensSetAside = !isSetAsideOpen && setAsideCards.some((card) => cardIds.includes(card.id));
      if (opensMoreResults || opensSetAside) {
        pendingScrollCardIdsRef.current = cardIds;
        if (opensMoreResults) setIsMoreResultsOpen(true);
        if (opensSetAside) setIsSetAsideOpen(true);
        return;
      }
      // The page keeps the cards in the order of their ids, so the first card on the board is found by its place.
      const [firstCardId] = cardIds
        .filter((cardId) => placements.has(cardId))
        .sort((a, b) => placements.get(a)!.row - placements.get(b)!.row || placements.get(a)!.column - placements.get(b)!.column);
      const targetElement =
        firstCardId === undefined ? null : boardElement.current?.querySelector<HTMLElement>(`.card[data-card-id="${CSS.escape(firstCardId)}"]`);
      targetElement?.scrollIntoView({ behavior: "smooth", block: "center" });
      setHighlightedCardIds(new Set(cardIds));
      window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = window.setTimeout(() => setHighlightedCardIds(new Set()), 1500);
    },
    [placements, isMoreResultsOpen, moreResultsCards, isSetAsideOpen, setAsideCards],
  );
  useEffect(() => {
    const cardIds = pendingScrollCardIdsRef.current;
    if (cardIds === undefined) return;
    pendingScrollCardIdsRef.current = undefined;
    scrollToCards(cardIds);
  }, [isMoreResultsOpen, isSetAsideOpen, scrollToCards]);
  const scrollToCard = useCallback((cardId: string) => scrollToCards([cardId]), [scrollToCards]);

  const hasActiveProcesses = board !== undefined && (board.run !== null || board.activeProcesses.length > 0);
  const isInitializingBoard = board !== undefined && orderedCards.length === 0 && hasActiveProcesses;
  const activeStartedAt =
    board?.run?.startedAt ?? board?.activeProcesses.find((process) => process.startedAt !== undefined)?.startedAt;
  const startUpQuestions = board?.startUpQuestions ?? [];
  const leftOutStartUpQuestionCount = board?.leftOutStartUpQuestionCount ?? 0;

  return (
    <>
    {(startUpQuestions.length > 0 || leftOutStartUpQuestionCount > 0) && (
      <StartUpQuestions
        boardId={boardId}
        questions={startUpQuestions}
        firstAnalysisStartsAt={board?.firstAnalysisStartsAt}
        startedAt={activeStartedAt}
        leftOutCount={leftOutStartUpQuestionCount}
        onBoardUpdated={adoptBoard}
      />
    )}
    {isReconnecting && readError === undefined && (
      <p className="board-reconnecting" role="status">
        <Loader2 size={14} strokeWidth={1.85} className="spin" aria-hidden="true" />
        <span>Reconnecting… What is shown may be out of date.</span>
      </p>
    )}
    {readError !== undefined && (
      <div className={serverBoard === undefined ? "board-read-error board-read-error-alone" : "board-read-error"} role="alert">
        <h2 className="board-empty-title">Deep Dive could not read this board.</h2>
        <p className="board-empty-subtitle">
          {serverBoard === undefined ? readError : `${readError}\nWhat is shown may be out of date.`}
        </p>
        <div className="board-read-error-actions">
          <button
            type="button"
            className="primary"
            onClick={() => {
              setReadError(undefined);
              setReadAttempt((attempt) => attempt + 1);
            }}
          >
            Retry
          </button>
          <button type="button" className="secondary" onClick={onBack}>
            Back to the boards
          </button>
        </div>
      </div>
    )}
    {sinceLastVisit !== null && (
      <SinceLastVisit
        report={sinceLastVisit}
        onOpenCard={handleEnlarge}
        onOpenMemory={(kind) => setMemoryRequest({ kind })}
        onOpenSpec={handleEditSpec}
        onOpenStartUpQuestions={() => document.querySelector(".start-up-questions")?.scrollIntoView({ behavior: "smooth", block: "start" })}
        onDismiss={dismissSinceLastVisit}
      />
    )}
    <div
      ref={boardElement}
      className={areFramesLettingDragsThrough ? "board frames-let-drags-through" : "board"}
      style={orderedCards.length > 0 ? { gridAutoRows: GRID_ROW_HEIGHT, columnGap: GRID_GAP } : { columnGap: GRID_GAP }}
    >
      {board !== undefined && orderedCards.length === 0 && startUpQuestions.length === 0 && leftOutStartUpQuestionCount === 0 && (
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
              {board.endOfRunMessage ?? board.nothingQualifiedMessage ?? "Click Update board or send a prompt to get started."}
            </p>
          </div>
        )
      )}
      {cardsById.map((card) => (
        <CardFrame
          key={card.id}
          boardId={boardId}
          card={card}
          shownCard={findShownVersion(card)}
          placement={placements.get(card.id)!}
          theme={theme}
          isEnlarged={card.id === enlargedCard?.id}
          isBackgroundInert={isCardEnlarged && card.id !== enlargedCard?.id}
          isStopped={stoppedCardIds.has(card.id)}
          isHighlighted={highlightedCardIds.has(card.id)}
          isThumbsDownOpen={thumbsDownTarget?.cardId === card.id}
          actionError={actionError?.cardId === card.id ? actionError.message : undefined}
          onBoardHeightChange={handleBoardHeightChange}
          onCardAction={handleCardAction}
          onOpenThumbsDown={handleOpenThumbsDown}
          onEnlarge={handleEnlarge}
          onClose={handleCloseEnlarged}
          onShowAgain={handleShowAgain}
          onReload={setShownCard}
          onOpenCard={handleOpenCard}
          onRunSpec={handleRunSpec}
          onEditSpec={handleEditSpec}
          onOpenJobs={handleOpenJobs}
          nextTestSpec={findNextTestSpec(findShownVersion(card).direction?.nextTestSpec)}
          supportsTitle={findCardTitle(findShownVersion(card).direction?.supports)}
          againstTitle={findCardTitle(findShownVersion(card).direction?.against)}
        >
          {card.id === enlargedCard?.id && (
            <EnlargedCardDetails
              board={board!}
              cardId={card.id}
              version={shownCard!.version}
              isHeld={isEnlargedCardChanged}
              onOpenCard={handleOpenCard}
              onSendPrompt={handleSendPrompt}
            />
          )}
        </CardFrame>
      ))}
      {moreResultsBandRow !== undefined && (
        <CardBand
          label="More results"
          count={moreResultsCards.length}
          newCount={newMoreResultsCount}
          row={moreResultsBandRow}
          rows={BAND_ROWS}
          isOpen={isMoreResultsOpen}
          isInert={isCardEnlarged}
          onToggle={() => setIsMoreResultsOpen((isOpen) => !isOpen)}
        />
      )}
      {setAsideBandRow !== undefined && (
        <CardBand
          label="Set aside"
          count={setAsideCards.length}
          row={setAsideBandRow}
          rows={BAND_ROWS}
          isOpen={isSetAsideOpen}
          isInert={isCardEnlarged}
          onToggle={() => setIsSetAsideOpen((isOpen) => !isOpen)}
        />
      )}
      {isCardEnlarged && <div className="enlarged-backdrop" onClick={handleCloseEnlarged} />}
      {thumbsDownTarget !== undefined && isThumbsDownCardPresent && !(isEnlargedCardChanged && thumbsDownTarget.cardId === enlargedCardId) && (
        <ThumbsDownPopover
          key={thumbsDownTarget.cardId}
          cardId={thumbsDownTarget.cardId}
          anchor={thumbsDownTarget.anchor}
          onRemove={handleRemoveCard}
          onSendToEnd={handleSendCardToEnd}
          onRemake={thumbsDownTargetCard?.isUserCard ? undefined : handleRemakeCard}
          onClose={handleCloseThumbsDown}
          {...(thumbsDownTarget.initial === undefined ? {} : { initial: thumbsDownTarget.initial })}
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
        runBarSlot !== null &&
        createPortal(
          <>
            {addSourcesError !== undefined && <MessageButton key={addSourcesError} message={addSourcesError} />}
            {actionError !== undefined && actionError.cardId !== enlargedCard?.id && (
              <MessageButton key={`action:${actionError.cardId}:${actionError.message}`} message={actionError.message} />
            )}
            <JobsDropdown
              triggerRef={jobsButtonRef}
              boardId={boardId}
              processes={board.activeProcesses}
              queuedJobs={board.queuedJobs}
              isInitializingBoard={isInitializingBoard}
              shownCardIds={shownCardIds}
              onFocusCard={scrollToCard}
              onShowCards={scrollToCards}
              onBoardUpdated={adoptBoard}
            />
            <RunBar board={board} onOpenCard={handleEnlarge} />
            <ActionsMenu
              triggerRef={actionsButtonRef}
              pinnedCount={pinnedCount}
              onAddData={chooseFiles}
              onAddPanel={() => {
                setEnlargedCardId(undefined);
                setIsExportModalOpen(false);
                setIsWebSearchOpen(false);
                setIsAddCardOpen(true);
              }}
              onFindOnline={() => {
                setEnlargedCardId(undefined);
                setIsAddCardOpen(false);
                setIsExportModalOpen(false);
                setIsWebSearchOpen(true);
              }}
              onExportPinned={() => {
                setEnlargedCardId(undefined);
                setIsAddCardOpen(false);
                setIsWebSearchOpen(false);
                setIsExportModalOpen(true);
              }}
            />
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
                .then(adoptBoard)
                .catch((err: Error) => setOpenExportError(err.message));
            }}
          >
            <X size={14} strokeWidth={1.85} aria-hidden="true" />
          </button>
        </div>
      )}
      {board !== undefined && isWebSearchOpen && (
        <WebSearchModal boardId={boardId} onClose={handleCloseWebSearch} onStarted={adoptBoard} />
      )}
      {openSpecJob !== undefined &&
        createPortal(
          <SpecModal boardId={boardId} job={openSpecJob} startsEditing onClose={() => setOpenSpecId(undefined)} onBoardUpdated={adoptBoard} />,
          document.body,
        )}
      {board !== undefined && isAddCardOpen && (
        <AddCardModal boardId={boardId} onClose={handleCloseAddCard} onCreated={adoptBoard} />
      )}
      {board !== undefined && isExportModalOpen && (
        <ExportPinnedModal
          board={board}
          pinnedCount={pinnedCount}
          onClose={handleCloseExportModal}
          onStarted={adoptBoard}
        />
      )}
      {board !== undefined && (
        <div className="prompt-dock-host" inert={isCardEnlarged}>
          <PromptBox
            board={board}
            onBoardSaved={adoptBoard}
            onSendPrompt={handleSendPrompt}
            onFocusCard={scrollToCard}
            onOpenCard={handleEnlarge}
            memoryRequest={memoryRequest}
          />
        </div>
      )}
    </div>
    </>
  );
}
