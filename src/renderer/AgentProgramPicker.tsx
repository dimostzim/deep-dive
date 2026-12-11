import { AlertCircle, ChevronDown, ChevronUp, Loader2 } from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { AgentProgramChoice, AgentProgramSetupAction, BoardReport } from "../shared/api.ts";
import { AgentProgramSplitPane } from "./AgentProgramSplitPane.tsx";
import { writeAgentProgramChoice } from "./api.ts";
import {
  computePopoverShiftX,
  describeChoice,
  endSentence,
  findChoiceProblem,
  isSameChoice,
  placePopoverVertically,
  resolveFocusedProvider,
  type Point,
  type PopoverSide,
} from "./picker-state.ts";
import { ProviderLogo } from "./ProviderLogos.tsx";
import { useAgentProgramSetup, type AgentProgramSetupController } from "./useAgentProgramSetup.ts";

/** The picker beside the board's prompt box; a choice is saved to the board and counts from the next run. */
export function BoardAgentProgramPicker({ board, onBoardSaved }: { board: BoardReport; onBoardSaved: (board: BoardReport) => void }) {
  const [isOpen, setIsOpen] = useState(false);
  const [choiceError, setChoiceError] = useState<string>();
  const [pendingChoice, setPendingChoice] = useState<{ opId: number; choice: AgentProgramChoice }>();
  const choiceOpIdRef = useRef(0);
  const setup = useAgentProgramSetup({ subscribeEvents: isOpen });

  const choice = pendingChoice?.choice ?? board.agentProgramChoice;

  useEffect(() => {
    setPendingChoice(undefined);
    setChoiceError(undefined);
  }, [board.id]);

  async function choose(nextChoice: AgentProgramChoice) {
    const opId = ++choiceOpIdRef.current;
    setChoiceError(undefined);
    setPendingChoice({ opId, choice: nextChoice });
    try {
      const updated = await writeAgentProgramChoice(board.id, nextChoice);
      if (choiceOpIdRef.current === opId) {
        setPendingChoice(undefined);
        onBoardSaved(updated);
      }
    } catch (error) {
      if (choiceOpIdRef.current === opId) {
        setPendingChoice(undefined);
        setChoiceError((error as Error).message);
      }
    }
  }

  const runChoice = board.run?.agentProgramChoice ?? null;
  const isRunChoiceOther = runChoice !== null && !isSameChoice(runChoice, choice);

  return (
    <AgentProgramPicker
      setup={setup}
      preferredSide="above"
      choice={choice}
      onChoose={(nextChoice) => void choose(nextChoice)}
      onOpenChange={(nextIsOpen) => {
        if (nextIsOpen) setChoiceError(undefined);
        setIsOpen(nextIsOpen);
      }}
      problemLead="The next run cannot start"
      choiceError={choiceError}
      footerNote={
        board.run === null ? undefined : (
          <>
            {isRunChoiceOther && <>The run going now uses {describeChoice(runChoice, setup.reports)}. </>}A change counts from the next run.
          </>
        )
      }
    />
  );
}

interface AgentProgramPickerProps {
  setup: AgentProgramSetupController;
  /** The side of the button the popover opens on when its full height fits there; else the other side if it fits there. */
  preferredSide: PopoverSide;
  /** Undefined until a model is chosen, as on the home page before the user picks one. */
  choice: AgentProgramChoice | undefined;
  onChoose: (choice: AgentProgramChoice) => void;
  onOpenChange?: (isOpen: boolean) => void;
  /** The start of the banner that names a problem with the chosen model, such as "The next run cannot start". */
  problemLead: string;
  choiceError?: string;
  footerNote?: ReactNode;
}

/**
 * The model picker: one compact button that shows the agent program, the model and the effort level, and opens a
 * T3 Code-style split popover with providers on the left rail and the focused provider's models, effort selector,
 * or Install / Sign in setup on the right pane. The popover opens on the preferred side of the button where it fits.
 * Closing the picker cancels any install or sign-in in progress.
 */
export function AgentProgramPicker({
  setup,
  preferredSide,
  choice,
  onChoose,
  onOpenChange,
  problemLead,
  choiceError,
  footerNote,
}: AgentProgramPickerProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [focusedProvider, setFocusedProvider] = useState<string>();
  const [popoverShiftX, setPopoverShiftX] = useState(0);
  const [popoverSide, setPopoverSide] = useState<PopoverSide>(preferredSide);
  const [popoverMaxHeight, setPopoverMaxHeight] = useState<number>();
  const pickerElement = useRef<HTMLDivElement>(null);
  const buttonElement = useRef<HTMLButtonElement>(null);
  const listElement = useRef<HTMLDivElement>(null);
  const activePaneElement = useRef<HTMLElement | null>(null);
  // Set when the list opens; the focus and the scroll go to the chosen model (or focused provider) once the list holds reports.
  const isFocusWaiting = useRef(false);
  // Tracks whether keyboard focus belongs inside the picker so unmounting a focused control during live updates restores focus cleanly.
  const hadFocusInsideRef = useRef(false);
  // Shared with AgentProgramSplitPane so stationary pointers ignore layout shifts on open.
  const lastPointerRef = useRef<Point | null>(null);

  const { reports, listingError, setups, isSetupActive, cancelAllAndReset } = setup;

  const problem = choice === undefined ? undefined : findChoiceProblem(choice, reports);
  const effectiveFocusedName = resolveFocusedProvider(reports, focusedProvider, choice?.agentProgram);

  function open() {
    isFocusWaiting.current = true;
    hadFocusInsideRef.current = true;
    setFocusedProvider(undefined);
    setIsOpen(true);
    onOpenChange?.(true);
  }

  function close(isFocusReturned: boolean) {
    cancelAllAndReset();
    hadFocusInsideRef.current = false;
    setFocusedProvider(undefined);
    setPopoverShiftX(0);
    setPopoverMaxHeight(undefined);
    setPopoverSide(preferredSide);
    setIsOpen(false);
    onOpenChange?.(false);
    if (isFocusReturned) buttonElement.current?.focus();
  }

  const closeRef = useRef(close);
  closeRef.current = close;

  useEffect(() => {
    if (!isOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!pickerElement.current?.contains(event.target as Node)) closeRef.current(false);
    };
    // Capture-phase Escape ensures closing the picker works even if focus moved outside a nested control,
    // and sets defaultPrevented so underlying views (e.g. an enlarged card) stay open.
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      closeRef.current(true);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onWindowKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onWindowKeyDown, true);
    };
  }, [isOpen]);

  // A click into a card's frame takes focus from the window and closes the picker when no setup is running.
  // While an install or sign-in is active (including before the start request returns), switching to the browser must keep the picker open.
  useEffect(() => {
    if (!isOpen || isSetupActive) return;
    const onWindowBlur = () => closeRef.current(false);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [isOpen, isSetupActive]);

  const label =
    choice !== undefined
      ? describeChoice(choice, reports)
      : reports === undefined
        ? listingError === undefined
          ? "Checking providers…"
          : "Could not check providers"
        : reports.some((report) => report.unavailableReason === null)
          ? "Choose a model"
          : "Set up a model";

  // Recalculate side, horizontal shift and vertical cap whenever the anchor, composer dock, or viewport moves/resizes while open.
  useLayoutEffect(() => {
    if (!isOpen) return;
    const updatePosition = () => {
      const anchor = pickerElement.current;
      const popover = listElement.current;
      if (anchor === null || popover === null) return;
      const anchorRect = anchor.getBoundingClientRect();
      const nextShiftX = computePopoverShiftX(anchorRect.left, popover.offsetWidth, window.innerWidth);
      // The full height is the popover's height without any height limit.
      const currentMaxHeight = popover.style.maxHeight;
      popover.style.maxHeight = "none";
      const fullHeight = popover.offsetHeight;
      popover.style.maxHeight = currentMaxHeight;
      const { side: nextSide, maxHeight: nextMaxHeight } = placePopoverVertically(
        anchorRect.top,
        anchorRect.bottom,
        window.innerHeight,
        fullHeight,
        preferredSide,
      );
      setPopoverShiftX((current) => (current === nextShiftX ? current : nextShiftX));
      setPopoverSide(nextSide);
      setPopoverMaxHeight((current) => (current === nextMaxHeight ? current : nextMaxHeight));
    };
    updatePosition();

    const anchor = pickerElement.current;
    const popover = listElement.current;
    const dock = anchor?.closest(".prompt-dock") ?? anchor?.parentElement ?? null;
    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            updatePosition();
          })
        : undefined;
    if (resizeObserver !== undefined) {
      const observed = new Set<Element>();
      for (const candidate of [anchor, popover, anchor?.parentElement ?? null, dock, document.documentElement]) {
        if (candidate !== null && !observed.has(candidate)) {
          observed.add(candidate);
          resizeObserver.observe(candidate);
        }
      }
    }

    // Also catch style/class shifts on the anchor, siblings, or dock that change bounding rect without changing dimensions.
    const mutationObserver =
      typeof MutationObserver !== "undefined" && dock !== null
        ? new MutationObserver((records) => {
            const hasExternalMutation = records.some((record) => !popover?.contains(record.target));
            if (hasExternalMutation) updatePosition();
          })
        : undefined;
    if (mutationObserver !== undefined && dock !== null) {
      mutationObserver.observe(dock, { attributes: true, attributeFilter: ["style", "class"], childList: true, subtree: true });
      mutationObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "class"] });
      mutationObserver.observe(document.body, { attributes: true, attributeFilter: ["style", "class"] });
    }

    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [isOpen, label, reports, choiceError, problem, preferredSide]);

  function listProviders(): HTMLButtonElement[] {
    return [...(listElement.current?.querySelectorAll<HTMLButtonElement>(".picker-provider") ?? [])];
  }

  function listOptions(): HTMLButtonElement[] {
    return [...(activePaneElement.current?.querySelectorAll<HTMLButtonElement>(".picker-option") ?? [])];
  }

  useEffect(() => {
    if (!isOpen || !isFocusWaiting.current || reports === undefined) return;
    isFocusWaiting.current = false;
    const options = listOptions();
    const target =
      options.find((option) => option.getAttribute("aria-pressed") === "true") ??
      options[0] ??
      listProviders().find((provider) => provider.getAttribute("aria-selected") === "true") ??
      listProviders()[0];
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: "nearest" });
  }, [isOpen, reports]);

  // If a live SSE snapshot or setup phase transition unmounts the focused element (model option or code input),
  // restore focus to a surviving control inside the picker instead of letting focus drop to document.body.
  useLayoutEffect(() => {
    if (!isOpen || isFocusWaiting.current || !hadFocusInsideRef.current) return;
    const picker = pickerElement.current;
    if (picker === null) return;
    const active = document.activeElement;
    if (active !== null && picker.contains(active)) return;
    const pane = activePaneElement.current;
    const surviving =
      pane?.querySelector<HTMLElement>("input:not(:disabled)") ??
      listOptions().find((option) => option.getAttribute("aria-pressed") === "true") ??
      listOptions()[0] ??
      pane?.querySelector<HTMLElement>("button:not(:disabled)") ??
      listProviders().find((provider) => provider.getAttribute("aria-selected") === "true") ??
      listProviders()[0] ??
      listElement.current;
    surviving?.focus({ preventScroll: true });
  }, [isOpen, reports, setups, effectiveFocusedName]);

  function onFocusCapture() {
    if (isOpen) hadFocusInsideRef.current = true;
  }

  function onKeyDown(event: KeyboardEvent) {
    if (!isOpen || event.defaultPrevented) return;
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const options = listOptions();
      const providers = listProviders();
      const target =
        options.length > 0
          ? options[event.key === "ArrowDown" ? 0 : options.length - 1]
          : providers.find((provider) => provider.getAttribute("aria-selected") === "true") ?? providers[0];
      target?.focus();
    }
  }

  // The list closes when Tab moves focus to another control outside the picker.
  function onBlur(event: FocusEvent) {
    const next = event.relatedTarget as Node | null;
    if (isOpen && next !== null && !pickerElement.current?.contains(next)) close(false);
  }

  function handleBeginSetup(agentProgram: string, action: AgentProgramSetupAction) {
    listElement.current?.focus({ preventScroll: true });
    void setup.beginSetup(agentProgram, action);
  }

  function handleCancelSetup(agentProgram: string) {
    listElement.current?.focus({ preventScroll: true });
    void setup.cancelSetup(agentProgram);
  }

  const popoverStyle: CSSProperties | undefined =
    popoverShiftX !== 0 || popoverMaxHeight !== undefined
      ? {
          ...(popoverShiftX === 0 ? {} : { left: `${popoverShiftX}px` }),
          ...(popoverMaxHeight === undefined ? {} : { maxHeight: `${popoverMaxHeight}px` }),
        }
      : undefined;

  return (
    <div className="picker" ref={pickerElement} onKeyDown={onKeyDown} onBlur={onBlur} onFocus={onFocusCapture}>
      <button
        ref={buttonElement}
        type="button"
        className={isOpen ? "picker-button active" : "picker-button"}
        onPointerDown={(event) => {
          if (event.pointerType !== "touch") lastPointerRef.current = { x: event.clientX, y: event.clientY };
        }}
        onClick={() => (isOpen ? close(false) : open())}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-label={`Agent program, model and effort: ${label}`}
        title={problem === undefined ? label : `${label}: ${problem}`}
      >
        {problem !== undefined || (reports === undefined && listingError !== undefined) ? (
          <AlertCircle size={16} strokeWidth={2} className="picker-warning-icon" aria-hidden="true" />
        ) : choice !== undefined ? (
          <ProviderLogo name={choice.agentProgram} size={18} />
        ) : reports === undefined ? (
          <Loader2 size={16} strokeWidth={2} className="spin picker-spinner" aria-hidden="true" />
        ) : null}
        <span className="picker-label">{label}</span>
        {/* Points the way the popover opens, and turns while it is open. */}
        {(isOpen ? popoverSide : preferredSide) === "above" ? (
          <ChevronUp size={14} strokeWidth={1.85} className={isOpen ? "picker-chevron open" : "picker-chevron"} aria-hidden="true" />
        ) : (
          <ChevronDown size={14} strokeWidth={1.85} className={isOpen ? "picker-chevron open" : "picker-chevron"} aria-hidden="true" />
        )}
      </button>
      {isOpen && (
        // Focusable, so that a click on its text keeps the focus inside the picker.
        <div
          ref={listElement}
          className={popoverSide === "below" ? "picker-list below" : "picker-list"}
          role="dialog"
          aria-label="Agent program, model and effort"
          tabIndex={-1}
          style={popoverStyle}
          onPointerMove={(event) => {
            if (event.pointerType !== "touch") lastPointerRef.current = { x: event.clientX, y: event.clientY };
          }}
        >
          {problem !== undefined && (
            <p className="picker-banner error">
              {problemLead}: {endSentence(problem)}
            </p>
          )}
          {listingError !== undefined && <p className="picker-banner error">{listingError}</p>}
          {reports === undefined ? (
            listingError === undefined && <p className="picker-loading muted">Checking providers…</p>
          ) : (
            <AgentProgramSplitPane
              reports={reports}
              choice={choice}
              focusedProvider={focusedProvider}
              onFocusProvider={setFocusedProvider}
              onSelectChoice={onChoose}
              setups={setups}
              codeInputs={setup.codeInputs}
              codeErrors={setup.codeErrors}
              submittingCode={setup.submittingCode}
              isSetupActive={isSetupActive}
              onBeginSetup={handleBeginSetup}
              onCancelSetup={handleCancelSetup}
              onCodeInputChange={setup.setCodeInput}
              onSubmitCode={(agentProgram) => void setup.submitCode(agentProgram)}
              lastPointerRef={lastPointerRef}
              activePaneRef={activePaneElement}
            />
          )}
          {footerNote !== undefined && <p className="picker-footer-note muted">{footerNote}</p>}
          {choiceError !== undefined && <p className="picker-banner error">{choiceError}</p>}
        </div>
      )}
    </div>
  );
}
