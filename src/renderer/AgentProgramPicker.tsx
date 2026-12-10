import { AlertCircle, ChevronUp } from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent,
} from "react";
import type { AgentProgramChoice, AgentProgramSetupAction, BoardReport } from "../shared/api.ts";
import { AgentProgramSplitPane } from "./AgentProgramSplitPane.tsx";
import { writeAgentProgramChoice } from "./api.ts";
import {
  computePopoverMaxHeight,
  computePopoverShiftX,
  describeChoice,
  endSentence,
  findChoiceProblem,
  isSameChoice,
  resolveFocusedProvider,
  type Point,
} from "./picker-state.ts";
import { ProviderLogo } from "./ProviderLogos.tsx";
import { useAgentProgramSetup } from "./useAgentProgramSetup.ts";

/**
 * The two-pane picker beside the prompt box: one compact trigger button that shows the agent program, the
 * model and the effort level the board's next run uses, and opens a T3 Code-style split popover with providers
 * on the left rail and the focused provider's models, effort selector, or inline Install / Sign in setup on
 * the right pane. The list is refreshed via cached snapshot + SSE each time it opens, so an agent program
 * installed or signed in meanwhile updates live. Closing the picker cancels any install or sign-in in progress.
 */
export function AgentProgramPicker({ board, onBoardSaved }: { board: BoardReport; onBoardSaved: (board: BoardReport) => void }) {
  const [isOpen, setIsOpen] = useState(false);
  const [focusedProvider, setFocusedProvider] = useState<string>();
  const [popoverShiftX, setPopoverShiftX] = useState(0);
  const [popoverMaxHeight, setPopoverMaxHeight] = useState<number>();
  const [choiceError, setChoiceError] = useState<string>();
  const [pendingChoice, setPendingChoice] = useState<{ opId: number; choice: AgentProgramChoice }>();
  const choiceOpIdRef = useRef(0);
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

  const setup = useAgentProgramSetup({ subscribeEvents: isOpen });
  const { reports, listingError, setups, isSetupActive, cancelAllAndReset } = setup;

  const choice = pendingChoice?.choice ?? board.agentProgramChoice;
  const problem = findChoiceProblem(choice, reports);
  const effectiveFocusedName = resolveFocusedProvider(reports, focusedProvider, choice.agentProgram);

  useEffect(() => {
    setPendingChoice(undefined);
    setChoiceError(undefined);
  }, [board.id]);

  function open() {
    isFocusWaiting.current = true;
    hadFocusInsideRef.current = true;
    setFocusedProvider(undefined);
    setChoiceError(undefined);
    setIsOpen(true);
  }

  function close(isFocusReturned: boolean) {
    cancelAllAndReset();
    hadFocusInsideRef.current = false;
    setFocusedProvider(undefined);
    setPopoverShiftX(0);
    setPopoverMaxHeight(undefined);
    setIsOpen(false);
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

  const label = describeChoice(choice, reports);

  // Recalculate horizontal shift and vertical cap whenever the anchor, composer dock, or viewport moves/resizes while open.
  useLayoutEffect(() => {
    if (!isOpen) return;
    const updatePosition = () => {
      const anchor = pickerElement.current;
      const popover = listElement.current;
      if (anchor === null || popover === null) return;
      const anchorRect = anchor.getBoundingClientRect();
      const nextShiftX = computePopoverShiftX(anchorRect.left, popover.offsetWidth, window.innerWidth);
      const nextMaxHeight = computePopoverMaxHeight(anchorRect.top);
      setPopoverShiftX((current) => (current === nextShiftX ? current : nextShiftX));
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
  }, [isOpen, label, reports, choiceError, problem]);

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

  function handleBeginSetup(agentProgram: string, action: AgentProgramSetupAction) {
    listElement.current?.focus({ preventScroll: true });
    void setup.beginSetup(agentProgram, action);
  }

  function handleCancelSetup(agentProgram: string) {
    listElement.current?.focus({ preventScroll: true });
    void setup.cancelSetup(agentProgram);
  }

  const runChoice = board.run?.agentProgramChoice ?? null;
  const isRunChoiceOther = runChoice !== null && !isSameChoice(runChoice, choice);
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
        {problem !== undefined ? (
          <AlertCircle size={14} strokeWidth={2} className="picker-warning-icon" aria-hidden="true" />
        ) : (
          <ProviderLogo name={choice.agentProgram} size={15} />
        )}
        <span className="picker-label">{label}</span>
        <ChevronUp size={14} strokeWidth={1.85} className={isOpen ? "picker-chevron open" : "picker-chevron"} aria-hidden="true" />
      </button>
      {isOpen && (
        // Focusable, so that a click on its text keeps the focus inside the picker.
        <div
          ref={listElement}
          className="picker-list"
          role="dialog"
          aria-label="Agent program, model and effort"
          tabIndex={-1}
          style={popoverStyle}
          onPointerMove={(event) => {
            if (event.pointerType !== "touch") lastPointerRef.current = { x: event.clientX, y: event.clientY };
          }}
        >
          {problem !== undefined && <p className="picker-banner error">The next run cannot start: {endSentence(problem)}</p>}
          {listingError !== undefined && <p className="picker-banner error">{listingError}</p>}
          {reports === undefined ? (
            listingError === undefined && <p className="picker-loading muted">Looking for the agent programs…</p>
          ) : (
            <AgentProgramSplitPane
              reports={reports}
              choice={choice}
              focusedProvider={focusedProvider}
              onFocusProvider={setFocusedProvider}
              onSelectChoice={(nextChoice) => void choose(nextChoice)}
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
          {board.run !== null && (
            <p className="picker-footer-note muted">
              {isRunChoiceOther && <>The run going now uses {describeChoice(runChoice, reports)}. </>}A change counts from the next run.
            </p>
          )}
          {choiceError !== undefined && <p className="picker-banner error">{choiceError}</p>}
        </div>
      )}
    </div>
  );
}
