import { X } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import {
  CARD_CLOSE_MESSAGE,
  CARD_ENLARGED_MESSAGE,
  CARD_HEIGHT_MESSAGE,
  CARD_THEME_MESSAGE,
  type CardAction,
  type CardView,
  type Theme,
} from "../shared/api.ts";
import { answerQuestion, cardPath } from "./api.ts";
import type { CardPlacement } from "./board-layout.ts";
import { CardActions } from "./CardActions.tsx";
import { CardBandBar } from "./CardBand.tsx";
import { DirectionParts, type NextTestSpecView } from "./DirectionParts.tsx";
import { areCardPlacementsEqual, areCardViewsEqual } from "./optimistic-board.ts";
import { QuestionAnswers } from "./QuestionAnswers.tsx";
import { SuggestionBar } from "./SuggestionBar.tsx";
import type { ThumbsDownPopoverProps } from "./ThumbsDownPopover.tsx";

// The board grid has rows of this height; a card spans as many as its content needs.
export const GRID_ROW_HEIGHT = 8;
export const GRID_GAP = 16;
const CARD_BORDER = 1;
export const DEFAULT_CARD_HEIGHT = 240;
const MAX_CARD_HEIGHT = 1200;
// A New card has a strip above its content for the "New" label, so that the label covers nothing of the card.
const NEW_STRIP_HEIGHT = 24;
// The notice in the place of a card that kept taking the keyboard focus.
const STOPPED_NOTICE_HEIGHT = 96;
const FOCUSABLE_SELECTOR =
  'button:not(:disabled):not([tabindex="-1"]), input:not(:disabled):not(.visually-hidden):not([type="hidden"]):not([tabindex="-1"]), textarea:not(:disabled):not([tabindex="-1"]), select:not(:disabled):not([tabindex="-1"]), a[href]:not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])';

/** How many board grid rows a card spans on the board, including its border, status strip (New / Remaking), suggestion, question, direction or band bar and vertical gap. */
export function calculateCardRows(boardHeight: number, footerHeight: number, hasStatusStrip: boolean, isStopped: boolean): number {
  return Math.ceil(((isStopped ? STOPPED_NOTICE_HEIGHT : boardHeight) + (hasStatusStrip ? NEW_STRIP_HEIGHT : 0) + footerHeight + 2 * CARD_BORDER + GRID_GAP) / GRID_ROW_HEIGHT);
}

interface CardFrameProps {
  boardId: string;
  card: CardView;
  /**
   * The version of the card that is shown, with its suggestion, question, direction and More results: the card on the board,
   * or, enlarged, the older version shown before the card on the board changed, until the user reloads it.
   */
  shownCard: CardView;
  placement: CardPlacement;
  theme: Theme;
  isEnlarged: boolean;
  isBackgroundInert?: boolean;
  isStopped: boolean;
  isHighlighted?: boolean;
  isThumbsDownOpen: boolean;
  /** For a direction card whose next test a spec carries out: where that spec stands, while it is in Jobs. */
  nextTestSpec?: NextTestSpecView;
  /** For a direction card whose card record names the result that supports its conclusion: the title of that card, while it is shown. */
  supportsTitle?: string;
  /** For a direction card whose card record names the result against its conclusion: the title of that card, while it is shown. */
  againstTitle?: string;
  actionError?: string;
  onBoardHeightChange: (cardId: string, contentHeight: number, footerHeight: number) => void;
  onCardAction: (cardId: string, action: CardAction) => void;
  onOpenThumbsDown: (cardId: string, anchor: HTMLButtonElement, initial?: ThumbsDownPopoverProps["initial"]) => void;
  onEnlarge: (cardId: string) => void;
  onClose: () => void;
  onShowAgain: (cardId: string) => void;
  onReload: (card: CardView) => void;
  /** Opens another card, such as a result that a direction card names. */
  onOpenCard: (cardId: string) => void;
  /** Starts the spec of a direction card's next test, as Run in Jobs does. */
  onRunSpec: (cardId: string, specId: string) => void;
  /** Opens the spec of a direction card's next test for editing. */
  onEditSpec: (specId: string) => void;
  onOpenJobs: () => void;
  children: ReactNode;
}

/**
 * One card, in a frame that runs the card's scripts in an opaque origin, apart from the app and other cards.
 * Enlarged, the card floats over the board with `children` below it; its frame stays where it is in the
 * page, so that the card is not loaded again, and its place on the board is kept. While the card on the board is a
 * newer version than the one shown, every control that acts on the card waits until the user reloads it. A stopped
 * card, one that kept taking the keyboard focus, has no frame, so its script no longer runs, and a notice in its place.
 */
function CardFrameInner({
  boardId,
  card,
  shownCard,
  placement,
  theme,
  isEnlarged,
  isBackgroundInert = false,
  isStopped,
  isHighlighted = false,
  isThumbsDownOpen,
  nextTestSpec,
  supportsTitle,
  againstTitle,
  actionError,
  onBoardHeightChange,
  onCardAction,
  onOpenThumbsDown,
  onEnlarge,
  onClose,
  onShowAgain,
  onReload,
  onOpenCard,
  onRunSpec,
  onEditSpec,
  onOpenJobs,
  children,
}: CardFrameProps) {
  const frame = useRef<HTMLIFrameElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const bodyScroll = useRef<HTMLDivElement>(null);
  const footer = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(DEFAULT_CARD_HEIGHT);
  const heightRef = useRef(DEFAULT_CARD_HEIGHT);
  const footerHeightRef = useRef(0);
  const isChanged = shownCard.version !== card.version;
  const hasDirectionBar =
    shownCard.direction !== undefined && (!shownCard.direction.isCurrent || shownCard.direction.parts !== undefined || nextTestSpec !== undefined);
  // The theme at loading rides in the fragment, and later ones by message. The address changes, which loads
  // the card again, only when the version shown changed.
  const [loaded, setLoaded] = useState({ version: shownCard.version, theme });
  if (loaded.version !== shownCard.version) setLoaded({ version: shownCard.version, theme });
  const source = `${cardPath(boardId, card.id)}?version=${encodeURIComponent(loaded.version)}#theme=${loaded.theme}`;

  useEffect(() => {
    function onMessage(event: MessageEvent) {
      if (event.source !== frame.current?.contentWindow) return;
      const type = event.data?.type;
      if (type === CARD_HEIGHT_MESSAGE && Number.isFinite(event.data.height)) {
        const reportedHeight = Math.min(MAX_CARD_HEIGHT, Math.max(0, event.data.height));
        heightRef.current = reportedHeight;
        setHeight(reportedHeight);
        if (!isEnlarged) onBoardHeightChange(card.id, reportedHeight, footerHeightRef.current);
      }
      if (type === CARD_CLOSE_MESSAGE && isEnlarged && !isThumbsDownOpen) onClose();
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [card.id, isEnlarged, isThumbsDownOpen, onBoardHeightChange, onClose]);

  useEffect(() => {
    const element = footer.current;
    if (element === null) {
      footerHeightRef.current = 0;
      if (!isEnlarged) onBoardHeightChange(card.id, heightRef.current, 0);
      return;
    }
    const measure = () => {
      const measured = Math.ceil(element.getBoundingClientRect().height);
      footerHeightRef.current = measured;
      if (!isEnlarged) onBoardHeightChange(card.id, heightRef.current, measured);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [card.id, shownCard.suggestion !== undefined, shownCard.question !== undefined, hasDirectionBar, shownCard.moreResults !== undefined, shownCard.isDemoted, isEnlarged, onBoardHeightChange]);

  useLayoutEffect(() => {
    if (isEnlarged && bodyScroll.current !== null) bodyScroll.current.scrollTop = 0;
  }, [isEnlarged]);

  // The keyboard focus goes to the enlarged card, so that Escape reaches the window. A card that grew while
  // enlarged, at a height that does not depend on its width, reports no new height when closed. A card closed
  // with Escape pressed inside it still holds the keyboard focus, so the focus is taken out of its frame.
  useEffect(() => {
    if (isEnlarged) {
      panel.current?.focus({ preventScroll: true });
      return;
    }
    onBoardHeightChange(card.id, heightRef.current, footerHeightRef.current);
    if (frame.current !== null && document.activeElement === frame.current) frame.current.blur();
  }, [card.id, isEnlarged, onBoardHeightChange]);

  // Trap Tab and Shift+Tab strictly inside the enlarged card dialog while leaving nested popovers in charge.
  useEffect(() => {
    if (!isEnlarged) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab" || event.defaultPrevented || isThumbsDownOpen) return;
      const dialog = panel.current;
      if (dialog === null) return;
      const focusables = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
        (element) => element.offsetParent !== null,
      );
      if (focusables.length === 0) {
        event.preventDefault();
        dialog.focus({ preventScroll: true });
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement;
      if (active === null || !dialog.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus({ preventScroll: true });
        return;
      }
      if (event.shiftKey && (active === first || active === dialog)) {
        event.preventDefault();
        last.focus({ preventScroll: true });
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus({ preventScroll: true });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isEnlarged, isThumbsDownOpen]);

  const postTheme = () => frame.current?.contentWindow?.postMessage({ type: CARD_THEME_MESSAGE, theme }, "*");
  useEffect(postTheme, [theme]);
  const postEnlarged = () => frame.current?.contentWindow?.postMessage({ type: CARD_ENLARGED_MESSAGE, enlarged: isEnlarged }, "*");
  useEffect(postEnlarged, [isEnlarged]);
  const onFrameLoad = () => {
    postTheme();
    postEnlarged();
  };

  /** A click anywhere on a card on the board enlarges it, since its frame lets the pointer through to the card. */
  function enlargeOnClick(event: MouseEvent) {
    if (!isEnlarged && !isStopped && !(event.target as Element).closest("button, .suggestion-bar, .question-bar, .card-band-bar")) onEnlarge(card.id);
  }

  return (
    <div
      className={isHighlighted ? `card width-${card.width} card-highlight` : `card width-${card.width}`}
      data-card-id={card.id}
      inert={isBackgroundInert}
      style={{
        gridColumn: `${placement.column} / span ${placement.span}`,
        gridRow: `${placement.row} / span ${placement.rowSpan}`,
      }}
      onClick={enlargeOnClick}
    >
      {/* The keyboard's way to open the card, seen only while it has the focus; the focus comes back to it when the card closes. */}
      {!isStopped && (
        <button type="button" className="open-card" tabIndex={isEnlarged ? -1 : undefined} onClick={() => onEnlarge(card.id)} aria-label={`Open ${card.title ?? card.id}`}>
          Open
        </button>
      )}
      <div
        ref={panel}
        className={isEnlarged ? `card-panel enlarged enlarged-width-${card.width}` : "card-panel"}
        tabIndex={-1}
        aria-modal={isEnlarged || undefined}
        aria-label={isEnlarged ? `Card ${card.id}` : undefined}
        role={isEnlarged ? "dialog" : undefined}
      >
        <div className={isEnlarged ? "enlarged-card-header" : "card-actions-slot"}>
          <CardActions card={card} isThumbsDownOpen={isThumbsDownOpen} isHeld={isChanged} onAction={onCardAction} onOpenThumbsDown={onOpenThumbsDown} />
          {isEnlarged && (
            <button className="close-card" onClick={onClose} aria-label="Close the enlarged card" title="Close">
              <X size={15} strokeWidth={1.85} aria-hidden="true" />
            </button>
          )}
        </div>
        {isEnlarged && isChanged && (
          <div className="card-changed" role="status">
            <span>This card changed since you opened it.</span>
            <button type="button" className="secondary" onClick={() => onReload(card)}>
              Reload
            </button>
          </div>
        )}
        {isEnlarged && actionError !== undefined && (
          <p className="enlarged-card-error" role="alert">
            {actionError}
          </p>
        )}
        <div ref={bodyScroll} className="card-body-scroll">
          {(card.isNew || card.isRemaking || card.restsOnRemade !== undefined) && (
            <div className="new-strip" style={{ height: NEW_STRIP_HEIGHT }}>
              {card.isNew && <span className="new-label">New</span>}
              {card.restsOnRemade !== undefined && !card.isRemaking && (
                <span className="remade-mark">
                  <span
                    className="remade-mark-text"
                    title={card.restsOnRemade
                      .map((remade, index) => `${index === 0 ? "Rests on" : "It also rests on"} ${remade.title ?? remade.id}, which was remade on ${new Date(`${remade.date}T00:00:00`).toLocaleDateString()}.`)
                      .join(" ")}
                  >
                    {card.restsOnRemade.map((remade, index) => (
                      <span key={remade.id} className="remade-mark-entry">
                        <span className="remade-mark-start">{index === 0 ? "Rests on " : " It also rests on "}</span>
                        <button type="button" className="remade-mark-link" onClick={() => onOpenCard(remade.id)}>
                          {remade.title ?? remade.id}
                        </button>
                        <span className="remade-mark-end">, which was remade on {new Date(`${remade.date}T00:00:00`).toLocaleDateString()}.</span>
                      </span>
                    ))}
                  </span>
                  <button
                    type="button"
                    className="remade-mark-remake"
                    disabled={isChanged}
                    onClick={(event) =>
                      onOpenThumbsDown(card.id, event.currentTarget, {
                        mode: "remake",
                        note: `Check this card against the remade ${card.restsOnRemade!.map((remade) => JSON.stringify(remade.title ?? remade.id)).join(" and ")}, and make it follow ${card.restsOnRemade!.length === 1 ? "it" : "them"}.`,
                      })
                    }
                  >
                    Remake
                  </button>
                </span>
              )}
              {card.isRemaking && (
                <span className="remaking-label" role="status">
                  <span className="run-dot" aria-hidden="true" />
                  <span>Remaking…</span>
                </span>
              )}
            </div>
          )}
          {/* On the board, a card does not get the pointer, so it has no say in being enlarged; the board takes back the keyboard focus that its script takes. */}
          {isStopped ? (
            <div className="stopped-card" style={{ height: STOPPED_NOTICE_HEIGHT }}>
              <p>This card kept taking the keyboard focus from the window, so it is not shown.</p>
              <button className="secondary" onClick={() => onShowAgain(card.id)}>
                Show the card again
              </button>
            </div>
          ) : (
            <iframe
              ref={frame}
              src={source}
              sandbox="allow-scripts"
              title={card.id}
              data-card-id={card.id}
              height={height}
              onLoad={onFrameLoad}
              inert={!isEnlarged}
            />
          )}
          {shownCard.suggestion !== undefined && (
            <div ref={footer}>
              <SuggestionBar boardId={boardId} cardId={card.id} cardVersion={shownCard.version} isHeld={isChanged} suggestion={shownCard.suggestion} />
            </div>
          )}
          {shownCard.question !== undefined && (
            <div ref={footer} className="question-bar">
              <QuestionAnswers
                question={shownCard.question}
                disabled={isChanged}
                onAnswer={async (answer) => {
                  // The board without the card arrives with the board's next change.
                  await answerQuestion(boardId, card.id, { answer, cardVersion: shownCard.version });
                }}
              />
            </div>
          )}
          {shownCard.moreResults !== undefined && (
            <CardBandBar
              ref={footer}
              text={shownCard.moreResults.sources.join(", ")}
              buttonLabel="Show on board"
              isDisabled={isChanged}
              onClick={() => onCardAction(card.id, "show-on-board")}
            />
          )}
          {shownCard.isDemoted && (
            <CardBandBar ref={footer} buttonLabel="Bring back" isDisabled={isChanged} onClick={() => onCardAction(card.id, "show-on-board")} />
          )}
          {hasDirectionBar && (
            <div ref={footer} className="direction-bar">
              <DirectionParts
                direction={shownCard.direction!}
                supportsTitle={supportsTitle}
                againstTitle={againstTitle}
                nextTestSpec={nextTestSpec}
                isHeld={isChanged}
                onOpenCard={onOpenCard}
                onRunSpec={(specId) => onRunSpec(card.id, specId)}
                onEditSpec={onEditSpec}
                onOpenJobs={onOpenJobs}
              />
            </div>
          )}
          {children}
        </div>
      </div>
    </div>
  );
}

function areCardFramePropsEqual(prev: CardFrameProps, next: CardFrameProps): boolean {
  if (
    prev.boardId !== next.boardId ||
    prev.theme !== next.theme ||
    prev.isEnlarged !== next.isEnlarged ||
    prev.isBackgroundInert !== next.isBackgroundInert ||
    prev.isStopped !== next.isStopped ||
    prev.isHighlighted !== next.isHighlighted ||
    prev.isThumbsDownOpen !== next.isThumbsDownOpen ||
    JSON.stringify(prev.nextTestSpec) !== JSON.stringify(next.nextTestSpec) ||
    prev.supportsTitle !== next.supportsTitle ||
    prev.againstTitle !== next.againstTitle ||
    prev.actionError !== next.actionError ||
    prev.onBoardHeightChange !== next.onBoardHeightChange ||
    prev.onCardAction !== next.onCardAction ||
    prev.onOpenThumbsDown !== next.onOpenThumbsDown ||
    prev.onEnlarge !== next.onEnlarge ||
    prev.onClose !== next.onClose ||
    prev.onShowAgain !== next.onShowAgain ||
    prev.onReload !== next.onReload ||
    prev.onOpenCard !== next.onOpenCard ||
    prev.onRunSpec !== next.onRunSpec ||
    prev.onEditSpec !== next.onEditSpec ||
    prev.onOpenJobs !== next.onOpenJobs
  ) {
    return false;
  }
  if (!areCardViewsEqual(prev.card, next.card) || !areCardViewsEqual(prev.shownCard, next.shownCard)) return false;
  if (!areCardPlacementsEqual(prev.placement, next.placement)) return false;
  // When neither is enlarged, children is false/null; when enlarged, re-render so EnlargedCardDetails stays fresh.
  if (prev.isEnlarged || next.isEnlarged) return prev.children === next.children;
  return true;
}

export const CardFrame = memo(CardFrameInner, areCardFramePropsEqual);
