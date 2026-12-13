import { ArrowDownToLine, RefreshCw, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";

export type ThumbsDownMode = "remove" | "send-to-end" | "remake";

export interface ThumbsDownPopoverProps {
  cardId: string;
  anchor: HTMLButtonElement;
  /** `acrossBoard` is "Apply across the board": the reason states something for the whole board, not only this card. */
  onRemove: (cardId: string, reason: string | undefined, acrossBoard: boolean) => Promise<void>;
  onSendToEnd: (cardId: string, reason: string | undefined, acrossBoard: boolean) => Promise<void>;
  /** Left out for a panel the user added, which is never remade: the popover then offers no Remake. */
  onRemake?: (cardId: string, feedback: string, acrossBoard: boolean) => Promise<void>;
  onClose: (returnFocus: boolean) => void;
  /** The mode the popover opens in, with its text filled in; it opens to remove the card when left out. */
  initial?: { mode: ThumbsDownMode; note: string };
}

interface ModeConfig {
  id: ThumbsDownMode;
  label: string;
  hint: string;
  chips: readonly string[];
  placeholder: string;
  textareaLabel: string;
  submitLabel: string;
  submittingLabel: string;
  requiresText: boolean;
}

const MODES: readonly ModeConfig[] = [
  {
    id: "remove",
    label: "Remove",
    hint: "Drop card",
    chips: ["Not relevant", "Duplicate"],
    placeholder: "Why remove? (optional)",
    textareaLabel: "Optional reason for removing this card",
    submitLabel: "Remove",
    submittingLabel: "Removing…",
    requiresText: false,
  },
  {
    id: "send-to-end",
    label: "Set aside",
    hint: "Move below",
    chips: ["Background context", "Low priority"],
    placeholder: "Note (optional)",
    textareaLabel: "Optional note for setting this card aside",
    submitLabel: "Set aside",
    submittingLabel: "Setting aside…",
    requiresText: false,
  },
  {
    id: "remake",
    label: "Remake",
    hint: "Revise",
    chips: ["Split crammed panels", "Fix crop", "Clearer plot"],
    placeholder: "How should this card be remade?",
    textareaLabel: "Feedback for remaking this card",
    submitLabel: "Remake",
    submittingLabel: "Remaking…",
    requiresText: true,
  },
];

const VIEWPORT_MARGIN = 12;
const ANCHOR_GAP = 8;
const MAX_TEXTAREA_HEIGHT = 120;
const FOCUSABLE_SELECTOR =
  'button:not(:disabled):not([tabindex="-1"]), input:not(:disabled):not([tabindex="-1"]), textarea:not(:disabled):not([tabindex="-1"]), select:not(:disabled):not([tabindex="-1"]), a[href]:not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])';

/**
 * Anchored feedback dialog opened from a card's Thumbs down button. Rendered in a body portal
 * with viewport-clamped fixed positioning so card/modal `overflow: hidden` never clips it and
 * card iframes never reload.
 */
export function ThumbsDownPopover({ cardId, anchor, onRemove, onSendToEnd, onRemake, onClose, initial }: ThumbsDownPopoverProps) {
  const [mode, setMode] = useState<ThumbsDownMode>(initial?.mode ?? "remove");
  const [notes, setNotes] = useState<Record<ThumbsDownMode, string>>({
    remove: "",
    "send-to-end": "",
    remake: "",
    ...(initial === undefined ? {} : { [initial.mode]: initial.note }),
  });
  const [isAcrossBoard, setIsAcrossBoard] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string>();
  const [position, setPosition] = useState<{ top: number; left: number }>({ top: VIEWPORT_MARGIN, left: VIEWPORT_MARGIN });
  const popoverRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const modeButtonRefs = useRef<Partial<Record<ThumbsDownMode, HTMLButtonElement | null>>>({});
  const isSubmittingRef = useRef(false);
  const isMountedRef = useRef(true);

  const modes = onRemake === undefined ? MODES.filter((item) => item.id !== "remake") : MODES;
  const activeConfig = modes.find((item) => item.id === mode)!;
  const activeText = notes[mode];
  const canSubmit = !isSubmitting && (!activeConfig.requiresText || activeText.trim() !== "");

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const updatePosition = useCallback(() => {
    const popover = popoverRef.current;
    if (popover === null) return;
    const anchorRect = anchor.getBoundingClientRect();
    const popoverRect = popover.getBoundingClientRect();
    const width = popoverRect.width || 340;
    const height = popoverRect.height || 240;

    const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - width - VIEWPORT_MARGIN);
    const preferredLeft = anchorRect.right - width;
    const left = Math.min(Math.max(VIEWPORT_MARGIN, preferredLeft), maxLeft);

    const belowTop = anchorRect.bottom + ANCHOR_GAP;
    const aboveTop = anchorRect.top - height - ANCHOR_GAP;
    const maxTop = Math.max(VIEWPORT_MARGIN, window.innerHeight - height - VIEWPORT_MARGIN);
    const preferredTop =
      belowTop + height <= window.innerHeight - VIEWPORT_MARGIN
        ? belowTop
        : aboveTop >= VIEWPORT_MARGIN
          ? aboveTop
          : belowTop;
    const top = Math.min(Math.max(VIEWPORT_MARGIN, preferredTop), maxTop);
    setPosition((current) => (current.top === top && current.left === left ? current : { top, left }));
  }, [anchor]);

  const resizeTextarea = useCallback(() => {
    const element = textareaRef.current;
    if (element === null) return;
    element.style.height = "auto";
    const nextHeight = Math.min(element.scrollHeight, MAX_TEXTAREA_HEIGHT);
    element.style.height = `${nextHeight}px`;
    element.style.overflowY = element.scrollHeight > MAX_TEXTAREA_HEIGHT ? "auto" : "hidden";
  }, []);

  useLayoutEffect(() => {
    resizeTextarea();
    updatePosition();
  }, [activeText, mode, submitError, resizeTextarea, updatePosition]);

  useEffect(() => {
    const popover = popoverRef.current;
    if (popover === null) return;
    const observer = new ResizeObserver(updatePosition);
    observer.observe(popover);
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [updatePosition]);

  // Focus the initial active mode option on open so keyboard users can switch modes or press Escape immediately.
  useEffect(() => {
    modeButtonRefs.current.remove?.focus({ preventScroll: true });
  }, []);

  // Capture Escape and Tab before BoardView's enlarged-card listeners so closing the popover leaves an enlarged card open
  // and Tab / Shift+Tab stay trapped cleanly inside the popover.
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (!isSubmittingRef.current) onClose(true);
        return;
      }
      if (event.key !== "Tab") return;
      const popover = popoverRef.current;
      if (popover === null) return;
      event.preventDefault();
      event.stopPropagation();
      const focusables = [...popover.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
        (element) => element.offsetParent !== null,
      );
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
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  function selectMode(nextMode: ThumbsDownMode) {
    if (isSubmittingRef.current) return;
    setSubmitError(undefined);
    setMode(nextMode);
    if (nextMode === "remake") {
      queueMicrotask(() => textareaRef.current?.focus({ preventScroll: true }));
    }
  }

  function handleModeKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (isSubmittingRef.current) return;
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft" && event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const delta = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
    const next = modes[(index + delta + modes.length) % modes.length]!;
    setSubmitError(undefined);
    setMode(next.id);
    modeButtonRefs.current[next.id]?.focus({ preventScroll: true });
  }

  function applyChip(chip: string) {
    if (isSubmittingRef.current) return;
    setSubmitError(undefined);
    setNotes((current) => {
      const trimmed = current[mode].trim();
      let nextValue: string;
      if (trimmed === chip) {
        nextValue = "";
      } else if (trimmed === "" || activeConfig.chips.includes(trimmed)) {
        nextValue = chip;
      } else if (trimmed.includes(chip)) {
        nextValue = trimmed;
      } else {
        nextValue = `${trimmed}\n${chip}`;
      }
      return { ...current, [mode]: nextValue };
    });
    textareaRef.current?.focus({ preventScroll: true });
  }

  async function submitActiveAction() {
    if (isSubmittingRef.current || !canSubmit) return;
    const trimmed = activeText.trim();
    isSubmittingRef.current = true;
    setIsSubmitting(true);
    setSubmitError(undefined);
    // Only a reason or feedback can apply across the board.
    const acrossBoard = isAcrossBoard && trimmed !== "";
    try {
      if (mode === "remove") {
        await onRemove(cardId, trimmed === "" ? undefined : trimmed, acrossBoard);
        if (isMountedRef.current) onClose(false);
        return;
      }
      if (mode === "send-to-end") {
        await onSendToEnd(cardId, trimmed === "" ? undefined : trimmed, acrossBoard);
        if (isMountedRef.current) onClose(true);
        return;
      }
      await onRemake!(cardId, trimmed, acrossBoard);
      if (isMountedRef.current) onClose(true);
    } catch (error) {
      if (!isMountedRef.current) return;
      setSubmitError(error instanceof Error ? error.message : String(error));
    } finally {
      isSubmittingRef.current = false;
      if (isMountedRef.current) setIsSubmitting(false);
    }
  }

  useEffect(() => {
    if (submitError !== undefined && !isSubmitting) {
      textareaRef.current?.focus({ preventScroll: true });
    }
  }, [submitError, isSubmitting]);

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    void submitActiveAction();
  }

  function handleTextareaKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    void submitActiveAction();
  }

  return createPortal(
    <>
      <div className="thumbs-down-backdrop" onClick={() => !isSubmittingRef.current && onClose(true)} aria-hidden="true" />
      <div
        ref={popoverRef}
        className="thumbs-down-popover"
        role="dialog"
        aria-modal="true"
        aria-label="Thumbs down options"
        aria-busy={isSubmitting || undefined}
        tabIndex={-1}
        data-card-id={cardId}
        style={{ top: position.top, left: position.left }}
      >
        <div className="thumbs-down-header">
          <span className="thumbs-down-title">Card feedback</span>
          <button
            type="button"
            className="thumbs-down-close"
            disabled={isSubmitting}
            onClick={() => onClose(true)}
            aria-label="Cancel"
            title="Cancel"
          >
            <X size={14} strokeWidth={1.85} aria-hidden="true" />
          </button>
        </div>

        <div className="thumbs-down-modes" role="radiogroup" aria-label="Thumbs down action">
          {modes.map((option, index) => {
            const isSelected = option.id === mode;
            const Icon = option.id === "remove" ? Trash2 : option.id === "send-to-end" ? ArrowDownToLine : RefreshCw;
            return (
              <button
                key={option.id}
                ref={(element) => {
                  modeButtonRefs.current[option.id] = element;
                }}
                type="button"
                role="radio"
                aria-checked={isSelected}
                tabIndex={isSelected ? 0 : -1}
                disabled={isSubmitting}
                className={isSelected ? `thumbs-down-mode thumbs-down-mode--${option.id} active` : `thumbs-down-mode thumbs-down-mode--${option.id}`}
                onClick={() => selectMode(option.id)}
                onKeyDown={(event) => handleModeKeyDown(event, index)}
              >
                <span className="thumbs-down-mode-top">
                  <Icon size={13} strokeWidth={1.85} aria-hidden="true" />
                  <span className="thumbs-down-mode-label">{option.label}</span>
                </span>
                <span className="thumbs-down-mode-hint">{option.hint}</span>
              </button>
            );
          })}
        </div>

        <form className="thumbs-down-form" onSubmit={handleSubmit}>
          <div className="thumbs-down-chips" role="group" aria-label="Quick suggestions">
            {activeConfig.chips.map((chip) => {
              const isChipSelected = activeText.trim() === chip;
              return (
                <button
                  key={chip}
                  type="button"
                  disabled={isSubmitting}
                  className={isChipSelected ? "thumbs-down-chip active" : "thumbs-down-chip"}
                  aria-pressed={isChipSelected}
                  onClick={() => applyChip(chip)}
                >
                  {chip}
                </button>
              );
            })}
          </div>

          <textarea
            ref={textareaRef}
            className="thumbs-down-textarea"
            rows={mode === "remake" ? 2 : 1}
            disabled={isSubmitting}
            value={activeText}
            onChange={(event) => {
              setSubmitError(undefined);
              setNotes((current) => ({ ...current, [mode]: event.target.value }));
            }}
            onKeyDown={handleTextareaKeyDown}
            placeholder={activeConfig.placeholder}
            aria-label={activeConfig.textareaLabel}
          />

          {submitError !== undefined && (
            <p className="thumbs-down-error" role="alert">
              {submitError}
            </p>
          )}

          <div className="thumbs-down-footer">
            <label
              className="thumbs-down-across-board"
              title="Keep this as a lasting decision for the whole board, in the interest profile, not only for this card"
            >
              <input
                type="checkbox"
                checked={isAcrossBoard && activeText.trim() !== ""}
                disabled={isSubmitting || activeText.trim() === ""}
                onChange={(event) => setIsAcrossBoard(event.target.checked)}
              />
              Apply across the board
            </label>
            <button type="button" className="thumbs-down-cancel" disabled={isSubmitting} onClick={() => onClose(true)}>
              Cancel
            </button>
            <button
              key={mode}
              type="submit"
              className={mode === "remove" ? "thumbs-down-submit thumbs-down-submit--danger" : "thumbs-down-submit"}
              disabled={!canSubmit}
            >
              {isSubmitting ? activeConfig.submittingLabel : activeConfig.submitLabel}
            </button>
          </div>
        </form>
      </div>
    </>,
    document.body,
  );
}
