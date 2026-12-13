import { CornerDownLeft, CornerDownRight, FileText, History, Pencil } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AnsweredQuestion, BoardReport, CardOfEarlierAnswer, EarlierAnswerChoice, PromptHistoryItem } from "../shared/api.ts";
import type { MemoryFileKind } from "../shared/board-memory.ts";
import { BoardAgentProgramPicker } from "./AgentProgramPicker.tsx";
import { answerQuestion, chooseAboutEarlierAnswerCards } from "./api.ts";
import { BoardMemory } from "./BoardMemory.tsx";
import { PromptForm } from "./PromptForm.tsx";
import { QuestionAnswers } from "./QuestionAnswers.tsx";

const VIEWPORT_MARGIN = 12;
const ANCHOR_GAP = 8;
const MAX_POPOVER_HEIGHT = 440;
const FOCUSABLE_SELECTOR =
  'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter((el) => el.offsetParent !== null);
}

function formatRelativeTime(isoTime: string, nowMs: number): { label: string; full: string } | undefined {
  if (isoTime === "") return undefined;
  const parsedMs = Date.parse(isoTime);
  if (Number.isNaN(parsedMs)) return undefined;
  const date = new Date(parsedMs);
  const full = date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  const diffSec = Math.max(0, Math.floor((nowMs - parsedMs) / 1000));
  if (diffSec < 60) return { label: "just now", full };
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return { label: `${diffMin}m ago`, full };
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return { label: `${diffHours}h ago`, full };
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return { label: `${diffDays}d ago`, full };
  const label = date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return { label, full };
}

/** The prompt box for the whole board, at the bottom right, with the picker on its left and the history and the interest profile and findings buttons on its right. */
export function PromptBox({
  board,
  onBoardSaved,
  onSendPrompt,
  onFocusCard,
  onOpenCard,
  memoryRequest,
}: {
  board: BoardReport;
  onBoardSaved: (board: BoardReport) => void;
  onSendPrompt: (text: string) => Promise<unknown>;
  onFocusCard: (cardId: string) => void;
  onOpenCard: (cardId: string) => void;
  /** Opens the interest profile and findings at this file each time it is a new request. */
  memoryRequest?: { kind: MemoryFileKind };
}) {
  const [error, setError] = useState<string>();
  const [isProfileOpen, setIsProfileOpen] = useState(false);
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);
  const [promptDraft, setPromptDraft] = useState<{ id: number; text: string }>();
  const historyTriggerRef = useRef<HTMLButtonElement>(null);
  const profileTriggerRef = useRef<HTMLButtonElement>(null);

  const promptHistory = board.promptHistory ?? [];
  const hasHistory = promptHistory.length > 0;
  const shownCardIds = useMemo(() => new Set(board.cards.map((card) => card.id)), [board.cards]);

  useEffect(() => {
    setIsProfileOpen(false);
    setIsHistoryOpen(false);
    setPromptDraft(undefined);
    setError(undefined);
  }, [board.id]);

  useEffect(() => {
    if (!hasHistory && isHistoryOpen) setIsHistoryOpen(false);
  }, [hasHistory, isHistoryOpen]);

  useEffect(() => {
    if (memoryRequest === undefined) return;
    setIsHistoryOpen(false);
    setIsProfileOpen(true);
  }, [memoryRequest]);

  const closeHistory = useCallback((returnFocus: boolean) => {
    setIsHistoryOpen(false);
    if (returnFocus) {
      queueMicrotask(() => {
        if (historyTriggerRef.current?.isConnected) {
          historyTriggerRef.current.focus({ preventScroll: true });
        }
      });
    }
  }, []);

  const closeProfile = useCallback((returnFocus = false) => {
    setIsProfileOpen(false);
    if (returnFocus) {
      queueMicrotask(() => {
        if (profileTriggerRef.current?.isConnected) {
          profileTriggerRef.current.focus({ preventScroll: true });
        }
      });
    }
  }, []);

  const handleReusePrompt = useCallback(
    (text: string) => {
      closeHistory(false);
      setPromptDraft((current) => ({ id: (current?.id ?? 0) + 1, text }));
    },
    [closeHistory],
  );

  const handleChangeAnswer = useCallback(
    async (cardId: string, answer: string) => onBoardSaved(await answerQuestion(board.id, cardId, { answer })),
    [board.id, onBoardSaved],
  );

  const handleChooseAboutEarlierAnswerCards = useCallback(
    async (cardId: string, choice: EarlierAnswerChoice) => onBoardSaved(await chooseAboutEarlierAnswerCards(board.id, cardId, { choice })),
    [board.id, onBoardSaved],
  );

  const handleOpenCard = useCallback(
    (cardId: string) => {
      closeHistory(false);
      onOpenCard(cardId);
    },
    [onOpenCard, closeHistory],
  );

  const handleJumpToCard = useCallback(
    (cardId: string) => {
      onFocusCard(cardId);
      closeHistory(true);
    },
    [onFocusCard, closeHistory],
  );

  const proposalCount = board.statedLineProposals?.length ?? 0;

  return (
    <div className="prompt-dock">
      {/* Kept in the page while closed, so that an unsaved edit survives closing it. */}
      <BoardMemory
        board={board}
        hidden={!isProfileOpen}
        kindRequest={memoryRequest}
        onClose={closeProfile}
        onBoardSaved={onBoardSaved}
        onOpenCard={(cardId) => {
          closeProfile();
          onOpenCard(cardId);
        }}
      />
      {error !== undefined && <p className="error">{error}</p>}
      <div className="prompt-row">
        <BoardAgentProgramPicker board={board} onBoardSaved={onBoardSaved} />
        <PromptForm
          className="prompt-box"
          draft={promptDraft}
          placeholder="Prompt for the board"
          label="Prompt for the board"
          send={onSendPrompt}
          onError={setError}
        />
        {hasHistory && (
          <button
            ref={historyTriggerRef}
            type="button"
            className={isHistoryOpen ? "prompt-history-button active" : "prompt-history-button"}
            onClick={() => {
              if (isHistoryOpen) {
                closeHistory(true);
              } else {
                setIsProfileOpen(false);
                setIsHistoryOpen(true);
              }
            }}
            aria-haspopup="dialog"
            aria-expanded={isHistoryOpen}
            aria-label="Asked questions"
            title="Asked questions"
          >
            <History size={15} strokeWidth={1.75} aria-hidden="true" />
          </button>
        )}
        <button
          ref={profileTriggerRef}
          type="button"
          className={isProfileOpen ? "profile-button active" : "profile-button"}
          onClick={() => {
            const next = !isProfileOpen;
            if (next) setIsHistoryOpen(false);
            setIsProfileOpen(next);
          }}
          aria-label={proposalCount === 0 ? "Interest profile and findings" : `Interest profile and findings: ${describeProposalCount(proposalCount)}`}
          aria-pressed={isProfileOpen}
          title={proposalCount === 0 ? "Interest profile and findings" : `Interest profile and findings: ${describeProposalCount(proposalCount)}`}
        >
          <FileText size={15} strokeWidth={1.75} aria-hidden="true" />
          {proposalCount > 0 && (
            <span className="profile-button-count" aria-hidden="true">
              {proposalCount}
            </span>
          )}
        </button>
      </div>
      {isHistoryOpen && hasHistory && (
        <PromptHistoryPopover
          items={promptHistory}
          shownCardIds={shownCardIds}
          anchorRef={historyTriggerRef}
          onClose={closeHistory}
          onJumpToCard={handleJumpToCard}
          onReusePrompt={handleReusePrompt}
          onChangeAnswer={handleChangeAnswer}
          onChooseAboutEarlierAnswerCards={handleChooseAboutEarlierAnswerCards}
          onOpenCard={handleOpenCard}
        />
      )}
    </div>
  );
}

/** The proposals to change stated lines that wait, in words, as "1 proposed change waits". */
function describeProposalCount(count: number): string {
  return count === 1 ? "1 proposed change waits" : `${count} proposed changes wait`;
}

function PromptHistoryPopover({
  items,
  shownCardIds,
  anchorRef,
  onClose,
  onJumpToCard,
  onReusePrompt,
  onChangeAnswer,
  onChooseAboutEarlierAnswerCards,
  onOpenCard,
}: {
  items: readonly PromptHistoryItem[];
  shownCardIds: ReadonlySet<string>;
  anchorRef: React.RefObject<HTMLButtonElement | null>;
  onClose: (returnFocus: boolean) => void;
  onJumpToCard: (cardId: string) => void;
  onReusePrompt: (text: string) => void;
  onChangeAnswer: (cardId: string, answer: string) => Promise<void>;
  onChooseAboutEarlierAnswerCards: (cardId: string, choice: EarlierAnswerChoice) => Promise<void>;
  onOpenCard: (cardId: string) => void;
}) {
  const popoverRef = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<{ top: number; left: number; maxHeight: number }>({
    top: VIEWPORT_MARGIN,
    left: VIEWPORT_MARGIN,
    maxHeight: MAX_POPOVER_HEIGHT,
  });
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const updatePosition = useCallback(() => {
    const anchor = anchorRef.current;
    const popover = popoverRef.current;
    if (anchor === null || popover === null) return;
    const anchorRect = anchor.getBoundingClientRect();
    const popoverRect = popover.getBoundingClientRect();
    const width = popoverRect.width || Math.min(392, window.innerWidth - VIEWPORT_MARGIN * 2);

    const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - width - VIEWPORT_MARGIN);
    const preferredLeft = anchorRect.right - width;
    const left = Math.min(Math.max(VIEWPORT_MARGIN, preferredLeft), maxLeft);

    const spaceAbove = anchorRect.top - ANCHOR_GAP - VIEWPORT_MARGIN;
    const maxHeight = Math.max(96, Math.min(MAX_POPOVER_HEIGHT, spaceAbove, window.innerHeight - VIEWPORT_MARGIN * 2));
    const height = Math.min(popoverRect.height || maxHeight, maxHeight);
    const preferredTop = anchorRect.top - ANCHOR_GAP - height;
    const maxTop = Math.max(VIEWPORT_MARGIN, window.innerHeight - height - VIEWPORT_MARGIN);
    const top = Math.min(Math.max(VIEWPORT_MARGIN, preferredTop), maxTop);

    setLayout((current) =>
      current.top === top && current.left === left && current.maxHeight === maxHeight ? current : { top, left, maxHeight },
    );
  }, [anchorRef]);

  useLayoutEffect(() => {
    updatePosition();
  }, [items.length, updatePosition]);

  useEffect(() => {
    const popover = popoverRef.current;
    if (popover === null) return;
    const target = getFocusableElements(popover)[0] ?? popover;
    target.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const popover = popoverRef.current;
    const observer = popover !== null ? new ResizeObserver(updatePosition) : undefined;
    if (popover !== null) observer?.observe(popover);
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [updatePosition]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose(true);
        return;
      }
      if (event.key === "Tab") {
        const popover = popoverRef.current;
        if (popover === null) return;
        event.preventDefault();
        const focusables = getFocusableElements(popover);
        if (focusables.length === 0) {
          popover.focus({ preventScroll: true });
          return;
        }
        const active = document.activeElement as HTMLElement | null;
        const currentIndex = active === null ? -1 : focusables.indexOf(active);
        if (currentIndex === -1) {
          (event.shiftKey ? focusables[focusables.length - 1] : focusables[0])!.focus({ preventScroll: true });
          return;
        }
        const nextIndex = (currentIndex + (event.shiftKey ? -1 : 1) + focusables.length) % focusables.length;
        focusables[nextIndex]!.focus({ preventScroll: true });
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  return createPortal(
    <>
      <div className="prompt-history-backdrop" onClick={() => onClose(true)} aria-hidden="true" />
      <div
        ref={popoverRef}
        className="prompt-history-popover"
        role="dialog"
        aria-label="Asked questions"
        tabIndex={-1}
        style={{ top: layout.top, left: layout.left, maxHeight: layout.maxHeight }}
      >
        <div className="prompt-history-header">
          <div className="prompt-history-heading">
            <span className="prompt-history-title">Asked questions</span>
            <span className="prompt-history-count">{items.length}</span>
          </div>
        </div>
        <ul className="prompt-history-list">
          {items.map((item) => {
            if (item.answeredQuestion !== undefined) {
              return (
                <AnsweredQuestionRow
                  key={item.id}
                  item={item}
                  answeredQuestion={item.answeredQuestion}
                  timeInfo={formatRelativeTime(item.time, nowMs)}
                  onChangeAnswer={onChangeAnswer}
                  onChooseAboutEarlierAnswerCards={onChooseAboutEarlierAnswerCards}
                  onOpenCard={onOpenCard}
                />
              );
            }
            const visibleCardIds = item.outputCardIds.filter((cardId) => shownCardIds.has(cardId));
            const visibleNamedCards = (item.namedCards ?? []).filter(({ cardId }) => shownCardIds.has(cardId));
            const hasCards = visibleCardIds.length > 0 || visibleNamedCards.length > 0;
            const timeInfo = formatRelativeTime(item.time, nowMs);
            return (
              <li key={item.id} className="prompt-history-row" data-prompt-id={item.id}>
                <div className="prompt-history-row-top">
                  {!hasCards ? (
                    <button
                      type="button"
                      className="prompt-history-text prompt-history-text--button"
                      title={item.text}
                      onClick={() => onReusePrompt(item.text)}
                    >
                      {item.text}
                    </button>
                  ) : (
                    <p className="prompt-history-text" title={item.text}>
                      {item.text}
                    </p>
                  )}
                  <button
                    type="button"
                    className="prompt-history-reuse"
                    aria-label="Reuse question"
                    title="Reuse question"
                    onClick={() => onReusePrompt(item.text)}
                  >
                    <CornerDownLeft size={13} strokeWidth={1.85} aria-hidden="true" />
                  </button>
                </div>
                {(timeInfo !== undefined || hasCards) && (
                  <div className="prompt-history-meta">
                    {timeInfo !== undefined && (
                      <time className="prompt-history-time" dateTime={item.time} title={timeInfo.full}>
                        {timeInfo.label}
                      </time>
                    )}
                    {hasCards && (
                      <div className="prompt-history-chips">
                        {visibleCardIds.map((cardId) => (
                          <button
                            key={cardId}
                            type="button"
                            className="prompt-history-chip"
                            data-card-id={cardId}
                            title={`Jump to ${cardId}`}
                            onClick={() => onJumpToCard(cardId)}
                          >
                            {cardId}
                          </button>
                        ))}
                        {visibleNamedCards.map(({ cardId, sentence }) => (
                          <button
                            key={cardId}
                            type="button"
                            className="prompt-history-chip"
                            data-card-id={cardId}
                            title={sentence}
                            onClick={() => onJumpToCard(cardId)}
                          >
                            {cardId}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </>,
    document.body,
  );
}

/**
 * A question card the user answered: the question, the answer, and the answers to change it with; after a change, the
 * cards made with the earlier answer until the user chooses Redo these or Keep them.
 */
function AnsweredQuestionRow({
  item,
  answeredQuestion,
  timeInfo,
  onChangeAnswer,
  onChooseAboutEarlierAnswerCards,
  onOpenCard,
}: {
  item: PromptHistoryItem;
  answeredQuestion: AnsweredQuestion;
  timeInfo: { label: string; full: string } | undefined;
  onChangeAnswer: (cardId: string, answer: string) => Promise<void>;
  onChooseAboutEarlierAnswerCards: (cardId: string, choice: EarlierAnswerChoice) => Promise<void>;
  onOpenCard: (cardId: string) => void;
}) {
  const [isChanging, setIsChanging] = useState(false);
  return (
    <li className="prompt-history-row" data-prompt-id={item.id}>
      <p className="prompt-history-text" title={item.text}>
        {item.text}
      </p>
      <div className="prompt-history-answer">
        <CornerDownRight size={13} strokeWidth={1.85} aria-hidden="true" />
        <span className="prompt-history-answer-text" title={answeredQuestion.answer}>
          {answeredQuestion.answer}
        </span>
        <button
          type="button"
          className={isChanging ? "prompt-history-reuse active" : "prompt-history-reuse"}
          aria-label="Change the answer"
          aria-expanded={isChanging}
          title="Change the answer"
          onClick={() => setIsChanging((current) => !current)}
        >
          <Pencil size={13} strokeWidth={1.85} aria-hidden="true" />
        </button>
      </div>
      {isChanging && (
        <QuestionAnswers
          question={answeredQuestion.question}
          currentAnswer={answeredQuestion.answer}
          onAnswer={async (answer) => {
            await onChangeAnswer(answeredQuestion.cardId, answer);
            setIsChanging(false);
          }}
        />
      )}
      {answeredQuestion.cardsOfEarlierAnswer !== undefined && (
        <CardsOfEarlierAnswer
          cards={answeredQuestion.cardsOfEarlierAnswer}
          isRedoGoing={answeredQuestion.isRedoGoing === true}
          onChoose={(choice) => onChooseAboutEarlierAnswerCards(answeredQuestion.cardId, choice)}
          onOpenCard={onOpenCard}
        />
      )}
      {timeInfo !== undefined && (
        <div className="prompt-history-meta">
          <time className="prompt-history-time" dateTime={item.time} title={timeInfo.full}>
            {timeInfo.label}
          </time>
        </div>
      )}
    </li>
  );
}

/**
 * The cards made with the earlier answer to a question whose answer the user changed, each opening its card, with Redo
 * these and Keep them; while a run of Redo these for the answer is going, without them.
 */
function CardsOfEarlierAnswer({
  cards,
  isRedoGoing,
  onChoose,
  onOpenCard,
}: {
  cards: readonly CardOfEarlierAnswer[];
  isRedoGoing: boolean;
  onChoose: (choice: EarlierAnswerChoice) => Promise<void>;
  onOpenCard: (cardId: string) => void;
}) {
  const [isChoosing, setIsChoosing] = useState(false);
  const [error, setError] = useState<string>();

  async function choose(choice: EarlierAnswerChoice) {
    setIsChoosing(true);
    setError(undefined);
    try {
      await onChoose(choice);
    } catch (chooseError) {
      setError(chooseError instanceof Error ? chooseError.message : String(chooseError));
      setIsChoosing(false);
    }
  }

  return (
    <div className="earlier-answer-cards" role="group" aria-label="Cards made with the earlier answer">
      <p className="earlier-answer-cards-count">
        {cards.length === 1 ? "1 card was made with the earlier answer" : `${cards.length} cards were made with the earlier answer`}
      </p>
      <ul className="earlier-answer-cards-list">
        {cards.map((card) => (
          <li key={card.id}>
            <button type="button" className="earlier-answer-card-link" data-card-id={card.id} onClick={() => onOpenCard(card.id)}>
              {card.title ?? card.id}
            </button>
          </li>
        ))}
      </ul>
      {error !== undefined && <p className="error">{error}</p>}
      {isRedoGoing ? (
        <p className="earlier-answer-cards-count">Redo these is still going for this answer. Choose about these cards when it ends.</p>
      ) : (
        <div className="earlier-answer-cards-actions">
          <button type="button" className="earlier-answer-cards-action" disabled={isChoosing} onClick={() => void choose("redo")}>
            Redo these
          </button>
          <button type="button" className="earlier-answer-cards-action" disabled={isChoosing} onClick={() => void choose("keep")}>
            Keep them
          </button>
        </div>
      )}
    </div>
  );
}
