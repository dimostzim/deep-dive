import { AlertCircle, Check, ChevronUp, Download, Loader2, LogIn } from "lucide-react";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type { AgentModel } from "../agent-programs/agent-program.ts";
import type {
  AgentProgramChoice,
  AgentProgramReport,
  AgentProgramSetupAction,
  AgentProgramSetupReport,
  BoardReport,
} from "../shared/api.ts";
import {
  AGENT_PROGRAMS_EVENTS_PATH,
  agentProgramSetupEventsPath,
  cancelAgentProgramSetup,
  listAgentProgramsSnapshot,
  readAgentProgramSetup,
  startAgentProgramSetup,
  submitAgentProgramSetupCode,
  writeAgentProgramChoice,
} from "./api.ts";
import {
  AIM_GUARD_DELAY_MS,
  HOVER_INTENT_DELAY_MS,
  NARROW_LAYOUT_MEDIA_QUERY,
  classifyProviderStatus,
  computePopoverMaxHeight,
  computePopoverShiftX,
  describeChoice,
  endSentence,
  findChoiceProblem,
  hasPointerMoved,
  isActiveSetupPhase,
  isPointerAimingAtPane,
  isSameChoice,
  resolveFocusedProvider,
  selectEffortForModel,
  type Point,
  type RailOrientation,
} from "./picker-state.ts";
import { ProviderLogo } from "./ProviderLogos.tsx";

/**
 * The two-pane picker beside the prompt box: one compact trigger button that shows the agent program, the
 * model and the effort level the board's next run uses, and opens a T3 Code-style split popover with providers
 * on the left rail and the focused provider's models, effort selector, or inline Install / Sign in setup on
 * the right pane. The list is refreshed via cached snapshot + SSE each time it opens, so an agent program
 * installed or signed in meanwhile updates live. Closing the picker cancels any install or sign-in in progress.
 */
export function AgentProgramPicker({ board, onBoardSaved }: { board: BoardReport; onBoardSaved: (board: BoardReport) => void }) {
  const idPrefix = useId();
  const [reports, setReports] = useState<AgentProgramReport[]>();
  const [isOpen, setIsOpen] = useState(false);
  const [focusedProvider, setFocusedProvider] = useState<string>();
  const [popoverShiftX, setPopoverShiftX] = useState(0);
  const [popoverMaxHeight, setPopoverMaxHeight] = useState<number>();
  const [isNarrowLayout, setIsNarrowLayout] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(NARROW_LAYOUT_MEDIA_QUERY).matches : false,
  );
  const [listingError, setListingError] = useState<string>();
  const [choiceError, setChoiceError] = useState<string>();
  const [pendingChoice, setPendingChoice] = useState<{ opId: number; choice: AgentProgramChoice }>();
  const choiceOpIdRef = useRef(0);
  const [setups, setSetups] = useState<Record<string, AgentProgramSetupReport>>({});
  const [codeInputs, setCodeInputs] = useState<Record<string, string>>({});
  const [codeErrors, setCodeErrors] = useState<Record<string, string>>({});
  const [submittingCode, setSubmittingCode] = useState<Record<string, boolean>>({});
  const pickerElement = useRef<HTMLDivElement>(null);
  const buttonElement = useRef<HTMLButtonElement>(null);
  const listElement = useRef<HTMLDivElement>(null);
  const activePaneElement = useRef<HTMLElement | null>(null);
  const streamsRef = useRef<Map<string, EventSource>>(new Map());
  const activeOpsRef = useRef<Map<string, string>>(new Map());
  // Incremented on close, unmount and pagehide so in-flight start/code/SSE callbacks cancel themselves instead of reviving state.
  const pickerSessionRef = useRef(0);
  // Per-program attempt counter so a cancel or retry invalidates any late response from an earlier attempt.
  const setupAttemptRef = useRef<Map<string, number>>(new Map());
  // Only the answer of the newest listing/revision is shown, as an older HTTP or SSE snapshot may arrive after a newer one.
  const newestListing = useRef(0);
  const latestRevision = useRef(0);
  // Set when the list opens; the focus and the scroll go to the chosen model (or focused provider) once the list holds reports.
  const isFocusWaiting = useRef(false);
  // Tracks whether keyboard focus belongs inside the picker so unmounting a focused control during live updates restores focus cleanly.
  const hadFocusInsideRef = useRef(false);
  // Tracks real pointer movement and hover-intent timer so stationary pointers ignore layout shifts and diagonal drags reach the right pane.
  const lastPointerRef = useRef<Point | null>(null);
  const railAnchorRef = useRef<Point | null>(null);
  const hoverTimerRef = useRef<number | undefined>(undefined);
  const pendingHoverProviderRef = useRef<string | undefined>(undefined);

  const choice = pendingChoice?.choice ?? board.agentProgramChoice;
  const chosenModel = reports?.find((report) => report.name === choice.agentProgram)?.models.find((model) => model.name === choice.model);
  const problem = findChoiceProblem(choice, reports);
  const isSetupActive = Object.values(setups).some((setup) => isActiveSetupPhase(setup.phase));
  const effectiveFocusedName = resolveFocusedProvider(reports, focusedProvider, choice.agentProgram);
  const railOrientation: RailOrientation = isNarrowLayout ? "horizontal" : "vertical";

  function cancelHoverIntent() {
    if (hoverTimerRef.current !== undefined) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = undefined;
    }
    pendingHoverProviderRef.current = undefined;
  }

  function scheduleHoverSwitch(providerName: string, delayMs: number) {
    if (isSetupActive) return;
    if (providerName === effectiveFocusedName) {
      cancelHoverIntent();
      return;
    }
    cancelHoverIntent();
    pendingHoverProviderRef.current = providerName;
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = undefined;
      pendingHoverProviderRef.current = undefined;
      setFocusedProvider(providerName);
    }, delayMs);
  }

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(NARROW_LAYOUT_MEDIA_QUERY);
    setIsNarrowLayout(media.matches);
    const onChange = (event: MediaQueryListEvent) => setIsNarrowLayout(event.matches);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    setPendingChoice(undefined);
    setChoiceError(undefined);
  }, [board.id]);

  function applySnapshot(nextReports: AgentProgramReport[], revision: number) {
    if (revision > 0 && revision < latestRevision.current) return;
    if (revision > latestRevision.current) latestRevision.current = revision;
    setReports(nextReports);
    setListingError(undefined);
  }

  function readReports() {
    const listing = ++newestListing.current;
    listAgentProgramsSnapshot().then(
      ({ revision, agentPrograms }) => {
        if (listing !== newestListing.current) return;
        applySnapshot(agentPrograms, revision);
      },
      (error: Error) => {
        if (listing === newestListing.current) setListingError(error.message);
      },
    );
  }

  useEffect(readReports, []);

  function isCurrentAttempt(agentProgram: string, session: number, attempt: number, operationId?: string): boolean {
    if (pickerSessionRef.current !== session) return false;
    if (setupAttemptRef.current.get(agentProgram) !== attempt) return false;
    if (operationId !== undefined && activeOpsRef.current.get(agentProgram) !== operationId) return false;
    return true;
  }

  function closeStream(agentProgram: string) {
    const stream = streamsRef.current.get(agentProgram);
    if (stream !== undefined) {
      stream.close();
      streamsRef.current.delete(agentProgram);
    }
  }

  function cancelAllActiveSetups() {
    pickerSessionRef.current += 1;
    setupAttemptRef.current.clear();
    const entries = [...activeOpsRef.current.entries()];
    activeOpsRef.current.clear();
    for (const [agentProgram, operationId] of entries) {
      closeStream(agentProgram);
      void cancelAgentProgramSetup(agentProgram, operationId).catch(() => {});
    }
    for (const agentProgram of [...streamsRef.current.keys()]) closeStream(agentProgram);
  }

  useEffect(() => {
    const onPageHide = () => cancelAllActiveSetups();
    window.addEventListener("pagehide", onPageHide);
    return () => {
      cancelHoverIntent();
      window.removeEventListener("pagehide", onPageHide);
      cancelAllActiveSetups();
    };
  }, []);

  function open() {
    cancelHoverIntent();
    isFocusWaiting.current = true;
    hadFocusInsideRef.current = true;
    railAnchorRef.current = null;
    setFocusedProvider(undefined);
    setChoiceError(undefined);
    setIsOpen(true);
  }

  function close(isFocusReturned: boolean) {
    cancelHoverIntent();
    cancelAllActiveSetups();
    hadFocusInsideRef.current = false;
    railAnchorRef.current = null;
    setSetups({});
    setCodeInputs({});
    setCodeErrors({});
    setSubmittingCode({});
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
    // Open the SSE stream before triggering the fetch so a fast background refresh cannot complete before subscription.
    const events = new EventSource(AGENT_PROGRAMS_EVENTS_PATH);
    events.onmessage = (event) => {
      try {
        const parsed = JSON.parse(event.data) as { revision?: number; agentPrograms?: AgentProgramReport[] } | AgentProgramReport[];
        const nextReports = Array.isArray(parsed) ? parsed : parsed.agentPrograms;
        const revision = Array.isArray(parsed) ? 0 : typeof parsed.revision === "number" ? parsed.revision : 0;
        if (!Array.isArray(nextReports)) return;
        if (revision > 0 && revision < latestRevision.current) return;
        newestListing.current += 1;
        applySnapshot(nextReports, revision);
      } catch {
        // Ignore malformed SSE payloads.
      }
    };
    readReports();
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
      events.close();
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

  function focusActiveProvider() {
    const providers = listProviders();
    const target = providers.find((provider) => provider.getAttribute("aria-selected") === "true") ?? providers[0];
    target?.focus({ preventScroll: true });
  }

  function focusRightPane() {
    const options = listOptions();
    const target = options.find((option) => option.getAttribute("aria-pressed") === "true") ?? options[0];
    if (target !== undefined) {
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "nearest" });
      return;
    }
    const fallback = activePaneElement.current?.querySelector<HTMLElement>(
      "input:not(:disabled), button:not(:disabled)",
    );
    if (fallback !== null && fallback !== undefined) {
      fallback.focus({ preventScroll: true });
      return;
    }
    focusActiveProvider();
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
    if (!isOpen) return;
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;

    const activeElement = document.activeElement;
    const providers = listProviders();
    const providerIndex = providers.indexOf(activeElement as HTMLButtonElement);
    if (providerIndex !== -1) {
      const nextKey = isNarrowLayout ? "ArrowRight" : "ArrowDown";
      const prevKey = isNarrowLayout ? "ArrowLeft" : "ArrowUp";
      const enterPaneKey = isNarrowLayout ? "ArrowDown" : "ArrowRight";
      if (event.key === nextKey || event.key === prevKey || event.key === "Home" || event.key === "End") {
        event.preventDefault();
        cancelHoverIntent();
        const nextIndex =
          event.key === "Home"
            ? 0
            : event.key === "End"
              ? providers.length - 1
              : Math.min(Math.max(providerIndex + (event.key === nextKey ? 1 : -1), 0), providers.length - 1);
        const nextProvider = providers[nextIndex];
        const nextName = nextProvider?.dataset.provider;
        if (nextName !== undefined) setFocusedProvider(nextName);
        nextProvider?.focus();
        return;
      }
      if (event.key === enterPaneKey) {
        event.preventDefault();
        focusRightPane();
        return;
      }
      return;
    }

    const options = listOptions();
    const optionIndex = options.indexOf(activeElement as HTMLButtonElement);
    if (optionIndex !== -1) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
        event.preventDefault();
        if (isNarrowLayout && event.key === "ArrowUp" && optionIndex === 0) {
          focusActiveProvider();
          return;
        }
        const nextIndex =
          event.key === "Home"
            ? 0
            : event.key === "End"
              ? options.length - 1
              : Math.min(Math.max(optionIndex + (event.key === "ArrowDown" ? 1 : -1), 0), options.length - 1);
        options[nextIndex]?.focus();
        return;
      }
      if (!isNarrowLayout && event.key === "ArrowLeft") {
        event.preventDefault();
        focusActiveProvider();
        return;
      }
      return;
    }

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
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

  function handleProviderPointerEnter(event: ReactPointerEvent<HTMLButtonElement>, providerName: string) {
    if (event.pointerType === "touch") return;
    const current: Point = { x: event.clientX, y: event.clientY };
    const previous = lastPointerRef.current;
    if (!hasPointerMoved(previous, current)) return;
    lastPointerRef.current = current;
    if (isSetupActive) return;
    if (providerName === effectiveFocusedName) {
      railAnchorRef.current = current;
      cancelHoverIntent();
      return;
    }
    const origin = railAnchorRef.current ?? previous;
    const paneRect = activePaneElement.current?.getBoundingClientRect();
    const isAiming =
      origin !== null && paneRect !== undefined && isPointerAimingAtPane(origin, current, paneRect, railOrientation);
    scheduleHoverSwitch(providerName, isAiming ? AIM_GUARD_DELAY_MS : HOVER_INTENT_DELAY_MS);
  }

  function handleProviderPointerMove(event: ReactPointerEvent<HTMLButtonElement>, providerName: string) {
    if (event.pointerType === "touch") return;
    const current: Point = { x: event.clientX, y: event.clientY };
    const previous = lastPointerRef.current;
    if (!hasPointerMoved(previous, current)) return;
    lastPointerRef.current = current;
    if (isSetupActive) return;
    if (providerName === effectiveFocusedName) {
      railAnchorRef.current = current;
      cancelHoverIntent();
      return;
    }
    const paneRect = activePaneElement.current?.getBoundingClientRect();
    const isStepAiming =
      previous !== null && paneRect !== undefined && isPointerAimingAtPane(previous, current, paneRect, railOrientation);
    if (isStepAiming) {
      scheduleHoverSwitch(providerName, AIM_GUARD_DELAY_MS);
      return;
    }
    if (pendingHoverProviderRef.current !== providerName) {
      scheduleHoverSwitch(providerName, HOVER_INTENT_DELAY_MS);
    }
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

  function chooseModel(report: AgentProgramReport, model: AgentModel) {
    const effort = selectEffortForModel(choice.effort, report, model);
    void choose({ agentProgram: report.name, model: model.name, ...(effort === undefined ? {} : { effort }) });
  }

  function clearCodeState(agentProgram: string) {
    setCodeInputs((current) => ({ ...current, [agentProgram]: "" }));
    setCodeErrors((current) => {
      const next = { ...current };
      delete next[agentProgram];
      return next;
    });
    setSubmittingCode((current) => ({ ...current, [agentProgram]: false }));
  }

  async function beginSetup(agentProgram: string, action: AgentProgramSetupAction) {
    cancelHoverIntent();
    listElement.current?.focus({ preventScroll: true });
    closeStream(agentProgram);
    const session = pickerSessionRef.current;
    const attempt = (setupAttemptRef.current.get(agentProgram) ?? 0) + 1;
    setupAttemptRef.current.set(agentProgram, attempt);
    clearCodeState(agentProgram);
    // Mark pending immediately so window blur does not close the picker and Cancel works before the POST returns.
    setSetups((current) => ({
      ...current,
      [agentProgram]: {
        operationId: "",
        agentProgram,
        action,
        phase: "running",
        message: action === "install" ? `Starting ${agentProgram} install…` : `Starting ${agentProgram} sign-in…`,
        manualCommand: null,
      },
    }));

    let initial: AgentProgramSetupReport;
    try {
      initial = await startAgentProgramSetup(agentProgram, action);
    } catch (error) {
      if (!isCurrentAttempt(agentProgram, session, attempt)) return;
      setSetups((current) => ({
        ...current,
        [agentProgram]: {
          operationId: "",
          agentProgram,
          action,
          phase: "failed",
          message: (error as Error).message,
          manualCommand: null,
        },
      }));
      return;
    }

    // If the picker closed, unmounted, or this attempt was cancelled while POST was in flight, cancel the late operation.
    if (!isCurrentAttempt(agentProgram, session, attempt)) {
      void cancelAgentProgramSetup(agentProgram, initial.operationId).catch(() => {});
      return;
    }

    activeOpsRef.current.set(agentProgram, initial.operationId);
    setSetups((current) => ({ ...current, [agentProgram]: initial }));
    if (!isActiveSetupPhase(initial.phase)) {
      activeOpsRef.current.delete(agentProgram);
      if (initial.phase === "succeeded") {
        setSetups((current) => {
          const next = { ...current };
          delete next[agentProgram];
          return next;
        });
        readReports();
      }
      return;
    }

    const stream = new EventSource(agentProgramSetupEventsPath(agentProgram, initial.operationId));
    streamsRef.current.set(agentProgram, stream);
    stream.onmessage = (event) => {
      const update = JSON.parse(event.data) as AgentProgramSetupReport;
      if (!isCurrentAttempt(agentProgram, session, attempt, update.operationId)) return;
      setSetups((current) => {
        if (update.phase === "succeeded") {
          const next = { ...current };
          delete next[agentProgram];
          return next;
        }
        return { ...current, [agentProgram]: update };
      });
      if (!isActiveSetupPhase(update.phase)) {
        closeStream(agentProgram);
        activeOpsRef.current.delete(agentProgram);
        clearCodeState(agentProgram);
        if (update.phase === "succeeded") readReports();
      }
    };
    stream.onerror = () => {
      if (streamsRef.current.get(agentProgram) !== stream) return;
      closeStream(agentProgram);
      if (!isCurrentAttempt(agentProgram, session, attempt, initial.operationId)) return;
      void (async () => {
        try {
          const latest = await readAgentProgramSetup(agentProgram, initial.operationId);
          if (!isCurrentAttempt(agentProgram, session, attempt, initial.operationId)) return;
          if (latest.phase === "succeeded") {
            activeOpsRef.current.delete(agentProgram);
            clearCodeState(agentProgram);
            setSetups((current) => {
              const next = { ...current };
              delete next[agentProgram];
              return next;
            });
            readReports();
            return;
          }
          if (latest.phase === "failed") {
            activeOpsRef.current.delete(agentProgram);
            clearCodeState(agentProgram);
            setSetups((current) => ({ ...current, [agentProgram]: latest }));
            return;
          }
          // Still active on the server or already cancelled on disconnect: cancel explicitly and allow retry.
          const finalReport = isActiveSetupPhase(latest.phase)
            ? await cancelAgentProgramSetup(agentProgram, initial.operationId).catch(() => undefined)
            : latest;
          if (!isCurrentAttempt(agentProgram, session, attempt, initial.operationId)) return;
          activeOpsRef.current.delete(agentProgram);
          clearCodeState(agentProgram);
          setSetups((current) => ({
            ...current,
            [agentProgram]:
              finalReport?.phase === "failed"
                ? finalReport
                : {
                    operationId: initial.operationId,
                    agentProgram,
                    action,
                    phase: "failed",
                    message: "Lost connection to the setup progress stream. Try again.",
                    manualCommand: null,
                  },
          }));
        } catch {
          void cancelAgentProgramSetup(agentProgram, initial.operationId).catch(() => {});
          if (!isCurrentAttempt(agentProgram, session, attempt, initial.operationId)) return;
          activeOpsRef.current.delete(agentProgram);
          clearCodeState(agentProgram);
          setSetups((current) => ({
            ...current,
            [agentProgram]: {
              operationId: initial.operationId,
              agentProgram,
              action,
              phase: "failed",
              message: "Lost connection to the app server. Try again.",
              manualCommand: null,
            },
          }));
        }
      })();
    };
  }

  async function cancelSetup(agentProgram: string) {
    listElement.current?.focus({ preventScroll: true });
    // Invalidate any in-flight start request so its late response sends DELETE immediately.
    setupAttemptRef.current.set(agentProgram, (setupAttemptRef.current.get(agentProgram) ?? 0) + 1);
    const operationId = activeOpsRef.current.get(agentProgram);
    activeOpsRef.current.delete(agentProgram);
    closeStream(agentProgram);
    setSetups((current) => {
      const next = { ...current };
      delete next[agentProgram];
      return next;
    });
    clearCodeState(agentProgram);
    if (operationId !== undefined) void cancelAgentProgramSetup(agentProgram, operationId).catch(() => {});
  }

  async function submitCode(event: FormEvent, agentProgram: string) {
    event.preventDefault();
    const setup = setups[agentProgram];
    if (setup === undefined || setup.operationId === "" || submittingCode[agentProgram]) return;
    const session = pickerSessionRef.current;
    const attempt = setupAttemptRef.current.get(agentProgram);
    if (attempt === undefined) return;
    const operationId = setup.operationId;
    const code = codeInputs[agentProgram] ?? "";
    setSubmittingCode((current) => ({ ...current, [agentProgram]: true }));
    setCodeErrors((current) => {
      const next = { ...current };
      delete next[agentProgram];
      return next;
    });
    try {
      const updated = await submitAgentProgramSetupCode(agentProgram, operationId, code);
      if (!isCurrentAttempt(agentProgram, session, attempt, operationId)) return;
      setCodeInputs((current) => ({ ...current, [agentProgram]: "" }));
      setSetups((current) => {
        const existing = current[agentProgram];
        if (existing === undefined || existing.operationId !== operationId || !isActiveSetupPhase(existing.phase)) return current;
        return { ...current, [agentProgram]: updated };
      });
    } catch (error) {
      if (!isCurrentAttempt(agentProgram, session, attempt, operationId)) return;
      setCodeErrors((current) => ({ ...current, [agentProgram]: (error as Error).message }));
    } finally {
      if (isCurrentAttempt(agentProgram, session, attempt, operationId)) {
        setSubmittingCode((current) => ({ ...current, [agentProgram]: false }));
      }
    }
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
            <div className="picker-split">
              <div
                className="picker-rail"
                role="tablist"
                aria-label="Agent programs"
                aria-orientation={railOrientation}
                onPointerLeave={cancelHoverIntent}
              >
                {reports.map((report, index) => {
                  const status = classifyProviderStatus(report);
                  const setup = setups[report.name];
                  const isRunningHere = setup !== undefined && isActiveSetupPhase(setup.phase);
                  const isFocused = report.name === effectiveFocusedName;
                  const isActiveChoice = report.name === choice.agentProgram;
                  const railStatusText = isRunningHere
                    ? setup.action === "install"
                      ? "Installing…"
                      : "Signing in…"
                    : status.kind === "ready" && isActiveChoice
                      ? "Active"
                      : status.label;
                  const classes = ["picker-provider"];
                  if (isFocused) classes.push("focused");
                  if (isActiveChoice) classes.push("active-choice");
                  if (status.kind !== "ready") classes.push("unavailable");
                  return (
                    <button
                      key={report.name}
                      type="button"
                      role="tab"
                      id={`${idPrefix}-tab-${index}`}
                      aria-selected={isFocused}
                      aria-controls={`${idPrefix}-panel-${index}`}
                      tabIndex={isFocused ? 0 : -1}
                      data-provider={report.name}
                      className={classes.join(" ")}
                      onClick={() => {
                        cancelHoverIntent();
                        setFocusedProvider(report.name);
                      }}
                      onPointerEnter={(event) => handleProviderPointerEnter(event, report.name)}
                      onPointerMove={(event) => handleProviderPointerMove(event, report.name)}
                    >
                      <span className="picker-provider-indicator" aria-hidden="true" />
                      <span className="picker-provider-main">
                        <span className="picker-provider-top">
                          <span className="picker-provider-icon" aria-hidden="true">
                            {isRunningHere ? (
                              <Loader2 size={14} strokeWidth={2.2} className="spin picker-spinner" aria-hidden="true" />
                            ) : (
                              <ProviderLogo name={report.name} size={15} />
                            )}
                            {!isRunningHere && (
                              <span className={`picker-status-dot picker-status-dot--${status.kind}`} aria-hidden="true" />
                            )}
                          </span>
                          <span className="picker-provider-name">{report.name}</span>
                        </span>
                        <span
                          className={
                            isActiveChoice && status.kind === "ready" && !isRunningHere
                              ? "picker-provider-status is-active"
                              : "picker-provider-status"
                          }
                        >
                          {railStatusText}
                        </span>
                      </span>
                      {isActiveChoice && <Check size={12} strokeWidth={2.2} className="picker-provider-check" aria-hidden="true" />}
                    </button>
                  );
                })}
              </div>

              {reports.map((report, index) => {
                const isFocused = report.name === effectiveFocusedName;
                const panelId = `${idPrefix}-panel-${index}`;
                const tabId = `${idPrefix}-tab-${index}`;
                if (!isFocused) {
                  return (
                    <section
                      key={report.name}
                      className="picker-pane"
                      role="tabpanel"
                      id={panelId}
                      aria-labelledby={tabId}
                      aria-label={report.name}
                      hidden
                    />
                  );
                }
                const status = classifyProviderStatus(report);
                const setup = setups[report.name];
                const isRunningHere = setup !== undefined && isActiveSetupPhase(setup.phase);
                const isActiveProvider = report.name === choice.agentProgram;
                const hasChosenModel = isActiveProvider && chosenModel !== undefined;
                return (
                  <section
                    key={report.name}
                    ref={(node) => {
                      activePaneElement.current = node;
                    }}
                    className="picker-pane"
                    role="tabpanel"
                    id={panelId}
                    aria-labelledby={tabId}
                    aria-label={report.name}
                    onPointerEnter={cancelHoverIntent}
                  >
                    <header className="picker-pane-header">
                      <h3 className="picker-pane-title">
                        <ProviderLogo name={report.name} size={14} />
                        <span>{report.name}</span>
                      </h3>
                      <span className={`picker-badge picker-badge--${status.kind}`}>{status.label}</span>
                    </header>
                    {report.limitNote !== null && <p className="picker-note">{report.limitNote}</p>}
                    <div className="picker-pane-body">
                      {report.unavailableReason !== null ? (
                        <div className="picker-unavailable-block">
                          <p className="picker-unavailable">Unavailable: {report.unavailableReason}</p>
                          {isRunningHere ? (
                            <div className="picker-setup" aria-live="polite">
                              <div className="picker-setup-status">
                                <Loader2 size={13} strokeWidth={2} className="spin picker-spinner" aria-hidden="true" />
                                <span>{setup.message}</span>
                              </div>
                              {setup.phase === "waiting-for-code" && (
                                <form className="picker-code-form" onSubmit={(event) => void submitCode(event, report.name)}>
                                  <input
                                    type="password"
                                    autoComplete="off"
                                    spellCheck={false}
                                    autoFocus
                                    placeholder="Paste code…"
                                    aria-label={`Sign-in code for ${report.name}`}
                                    value={codeInputs[report.name] ?? ""}
                                    onChange={(event) =>
                                      setCodeInputs((current) => ({ ...current, [report.name]: event.target.value }))
                                    }
                                    disabled={submittingCode[report.name]}
                                  />
                                  <button type="submit" className="picker-action" disabled={submittingCode[report.name]}>
                                    Submit
                                  </button>
                                </form>
                              )}
                              {codeErrors[report.name] !== undefined && (
                                <p className="picker-setup-error">{codeErrors[report.name]}</p>
                              )}
                              <div className="picker-setup-actions">
                                <button type="button" className="picker-action" onClick={() => void cancelSetup(report.name)}>
                                  Cancel
                                </button>
                              </div>
                            </div>
                          ) : (
                            <>
                              {setup?.phase === "failed" && (
                                <div className="picker-setup-failure" role="alert">
                                  <p className="picker-setup-error">{setup.message}</p>
                                  {setup.manualCommand !== null && (
                                    <div className="picker-manual-command">
                                      <span className="muted">Run by hand:</span>
                                      <code>{setup.manualCommand}</code>
                                    </div>
                                  )}
                                </div>
                              )}
                              {report.setupAction !== null && (
                                <div className="picker-setup-actions">
                                  <button
                                    type="button"
                                    className="picker-action picker-action--primary"
                                    onClick={() => void beginSetup(report.name, report.setupAction!)}
                                  >
                                    {report.setupAction === "install" ? (
                                      <Download size={12} strokeWidth={1.9} aria-hidden="true" />
                                    ) : (
                                      <LogIn size={12} strokeWidth={1.9} aria-hidden="true" />
                                    )}
                                    <span>{report.setupAction === "install" ? "Install" : "Sign in"}</span>
                                  </button>
                                </div>
                              )}
                            </>
                          )}
                        </div>
                      ) : report.models.length === 0 ? (
                        <p className="picker-empty muted">No models listed.</p>
                      ) : (
                        <ul className="picker-model-list">
                          {report.models.map((model, modelIndex) => {
                            const isChosen = isActiveProvider && model.name === choice.model;
                            const isTabStop = hasChosenModel ? isChosen : modelIndex === 0;
                            return (
                              <li key={model.name}>
                                <button
                                  type="button"
                                  aria-pressed={isChosen}
                                  tabIndex={isTabStop ? 0 : -1}
                                  className={isChosen ? "picker-option chosen" : "picker-option"}
                                  onClick={() => chooseModel(report, model)}
                                >
                                  <span className="picker-option-name">{model.displayName}</span>
                                  {isChosen && <Check size={14} strokeWidth={2.1} aria-hidden="true" />}
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>
                    {report.unavailableReason === null && (
                      <footer className="picker-pane-footer">
                        {hasChosenModel ? (
                          <>
                            <span className="picker-effort-label">Effort</span>
                            {chosenModel.efforts.length === 0 ? (
                              <span className="muted">None for this model</span>
                            ) : (
                              <div className="picker-efforts" role="group" aria-label={`Effort level for ${chosenModel.displayName}`}>
                                {chosenModel.efforts.map((effort) => (
                                  <button
                                    key={effort}
                                    type="button"
                                    aria-pressed={effort === choice.effort}
                                    onClick={() => void choose({ ...choice, effort })}
                                  >
                                    {effort}
                                  </button>
                                ))}
                              </div>
                            )}
                          </>
                        ) : (
                          <span className="muted">Select a model to switch to {report.name}</span>
                        )}
                      </footer>
                    )}
                  </section>
                );
              })}
            </div>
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
