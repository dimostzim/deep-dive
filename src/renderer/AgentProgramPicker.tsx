import { AlertCircle, Check, ChevronUp, Download, Loader2, LogIn } from "lucide-react";
import { useEffect, useRef, useState, type FocusEvent, type FormEvent, type KeyboardEvent } from "react";
import type { AgentModel } from "../agent-programs/agent-program.ts";
import type {
  AgentProgramChoice,
  AgentProgramReport,
  AgentProgramSetupAction,
  AgentProgramSetupPhase,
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

function isActiveSetupPhase(phase: AgentProgramSetupPhase): boolean {
  return phase === "running" || phase === "waiting-for-browser" || phase === "waiting-for-code" || phase === "verifying";
}

/**
 * The picker beside the prompt box: one small button that shows the agent program, the model and the effort
 * level the board's next run uses, and opens the list of them. An agent program that cannot be run now is
 * listed with the reason (and an Install or Sign in button when it is not installed or not signed in), and one
 * whose run can do more than the limits of a run allow with a note that says what. The list is read again each
 * time it opens, so that an agent program installed or signed in meanwhile shows. When the list opens, the focus
 * goes to the chosen model; the arrow keys move between the models, and Escape closes the list and returns the
 * focus to the button. Closing the picker cancels any install or sign-in in progress.
 */
export function AgentProgramPicker({ board, onBoardSaved }: { board: BoardReport; onBoardSaved: (board: BoardReport) => void }) {
  const [reports, setReports] = useState<AgentProgramReport[]>();
  const [isOpen, setIsOpen] = useState(false);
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
  const streamsRef = useRef<Map<string, EventSource>>(new Map());
  const activeOpsRef = useRef<Map<string, string>>(new Map());
  // Incremented on close, unmount and pagehide so in-flight start/code/SSE callbacks cancel themselves instead of reviving state.
  const pickerSessionRef = useRef(0);
  // Per-program attempt counter so a cancel or retry invalidates any late response from an earlier attempt.
  const setupAttemptRef = useRef<Map<string, number>>(new Map());
  // Only the answer of the newest listing/revision is shown, as an older HTTP or SSE snapshot may arrive after a newer one.
  const newestListing = useRef(0);
  const latestRevision = useRef(0);
  // Set when the list opens; the focus and the scroll go to the chosen model once the list holds models.
  const isFocusWaiting = useRef(false);
  const choice = pendingChoice?.choice ?? board.agentProgramChoice;
  const chosenModel = reports?.find((report) => report.name === choice.agentProgram)?.models.find((model) => model.name === choice.model);
  const problem = findChoiceProblem(choice, reports);
  const isSetupActive = Object.values(setups).some((setup) => isActiveSetupPhase(setup.phase));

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
      window.removeEventListener("pagehide", onPageHide);
      cancelAllActiveSetups();
    };
  }, []);

  function open() {
    isFocusWaiting.current = true;
    setChoiceError(undefined);
    setIsOpen(true);
  }

  function close(isFocusReturned: boolean) {
    cancelAllActiveSetups();
    setSetups({});
    setCodeInputs({});
    setCodeErrors({});
    setSubmittingCode({});
    setIsOpen(false);
    if (isFocusReturned) buttonElement.current?.focus();
  }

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
      if (!pickerElement.current?.contains(event.target as Node)) close(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => {
      events.close();
      window.removeEventListener("pointerdown", onPointerDown);
    };
  }, [isOpen]);

  // A click into a card's frame takes focus from the window and closes the picker when no setup is running.
  // While an install or sign-in is active (including before the start request returns), switching to the browser must keep the picker open.
  useEffect(() => {
    if (!isOpen || isSetupActive) return;
    const onWindowBlur = () => close(false);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [isOpen, isSetupActive]);

  useEffect(() => {
    if (!isOpen || !isFocusWaiting.current || reports === undefined) return;
    isFocusWaiting.current = false;
    const options = listOptions();
    const target = options.find((option) => option.getAttribute("aria-pressed") === "true") ?? options[0];
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: "nearest" });
  }, [isOpen, reports]);

  function listOptions(): HTMLButtonElement[] {
    return [...(listElement.current?.querySelectorAll<HTMLButtonElement>(".picker-option") ?? [])];
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === "Escape" && isOpen) {
      event.preventDefault();
      close(true);
      return;
    }
    if (!isOpen || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
    event.preventDefault();
    const options = listOptions();
    const index = options.indexOf(document.activeElement as HTMLButtonElement);
    const step = event.key === "ArrowDown" ? 1 : -1;
    const nextIndex = index === -1 ? (step === 1 ? 0 : options.length - 1) : Math.min(Math.max(index + step, 0), options.length - 1);
    options[nextIndex]?.focus();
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

  /** The current effort level when the model offers it, else the agent program's default effort level, else its lowest. */
  function chooseModel(report: AgentProgramReport, model: AgentModel) {
    const effort = [choice.effort, report.defaultChoice.effort].find((level) => level !== undefined && model.efforts.includes(level)) ?? model.efforts[0];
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

  const label = describeChoice(choice, reports);
  const runChoice = board.run?.agentProgramChoice ?? null;
  const isRunChoiceOther = runChoice !== null && !isSameChoice(runChoice, choice);
  // The arrow keys move between the models, so only one of them is a Tab stop: the chosen one, else the first.
  const firstModels = reports?.find((report) => report.models.length > 0);
  const isTabStop = (report: AgentProgramReport, model: AgentModel, isChosen: boolean) =>
    chosenModel === undefined ? report === firstModels && model === report.models[0] : isChosen;
  return (
    <div className="picker" ref={pickerElement} onKeyDown={onKeyDown} onBlur={onBlur}>
      <button
        ref={buttonElement}
        className={isOpen ? "picker-button active" : "picker-button"}
        onClick={() => (isOpen ? close(false) : open())}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-label={`Agent program, model and effort: ${label}`}
        title={problem === undefined ? label : `${label}: ${problem}`}
      >
        {problem !== undefined && <AlertCircle size={13} strokeWidth={2} className="picker-warning-icon" aria-hidden="true" />}
        <span className="picker-label">{label}</span>
        <ChevronUp size={13} strokeWidth={1.85} className={isOpen ? "picker-chevron open" : "picker-chevron"} aria-hidden="true" />
      </button>
      {isOpen && (
        // Focusable, so that a click on its text keeps the focus inside the picker.
        <div ref={listElement} className="picker-list" role="dialog" aria-label="Agent program, model and effort" tabIndex={-1}>
          {problem !== undefined && <p className="error">The next run cannot start: {endSentence(problem)}</p>}
          {reports === undefined && listingError === undefined && <p className="muted">Looking for the agent programs…</p>}
          {listingError !== undefined && <p className="error">{listingError}</p>}
          <div className="picker-models">
            {reports?.map((report) => {
              const setup = setups[report.name];
              const isRunningHere = setup !== undefined && isActiveSetupPhase(setup.phase);
              return (
                <section key={report.name} aria-label={report.name}>
                  <div className="picker-section-header">
                    <h3>{report.name}</h3>
                    {report.unavailableReason === null && <span className="picker-badge picker-badge--ready">Ready</span>}
                  </div>
                  {report.limitNote !== null && <p className="picker-note">{report.limitNote}</p>}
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
                                onChange={(event) => setCodeInputs((current) => ({ ...current, [report.name]: event.target.value }))}
                                disabled={submittingCode[report.name]}
                              />
                              <button type="submit" className="picker-action" disabled={submittingCode[report.name]}>
                                Submit
                              </button>
                            </form>
                          )}
                          {codeErrors[report.name] !== undefined && <p className="picker-setup-error">{codeErrors[report.name]}</p>}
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
                                className="picker-action"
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
                  ) : (
                    <ul>
                      {report.models.map((model) => {
                        const isChosen = report.name === choice.agentProgram && model.name === choice.model;
                        return (
                          <li key={model.name}>
                            <button
                              aria-pressed={isChosen}
                              tabIndex={isTabStop(report, model, isChosen) ? 0 : -1}
                              className={isChosen ? "picker-option chosen" : "picker-option"}
                              onClick={() => chooseModel(report, model)}
                            >
                              <span>{model.displayName}</span>
                              {isChosen && <Check size={14} strokeWidth={2.1} aria-hidden="true" />}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>
              );
            })}
          </div>
          {chosenModel !== undefined && (
            <footer>
              <span className="muted">Effort</span>
              {chosenModel.efforts.length === 0 ? (
                <span className="muted">none for this model</span>
              ) : (
                <div className="picker-efforts">
                  {chosenModel.efforts.map((effort) => (
                    <button key={effort} aria-pressed={effort === choice.effort} onClick={() => void choose({ ...choice, effort })}>
                      {effort}
                    </button>
                  ))}
                </div>
              )}
            </footer>
          )}
          {board.run !== null && (
            <p className="muted">
              {isRunChoiceOther && <>The run going now uses {describeChoice(runChoice, reports)}. </>}A change counts from the next run.
            </p>
          )}
          {choiceError !== undefined && <p className="error">{choiceError}</p>}
        </div>
      )}
    </div>
  );
}

function isSameChoice(a: AgentProgramChoice, b: AgentProgramChoice): boolean {
  return a.agentProgram === b.agentProgram && a.model === b.model && a.effort === b.effort;
}

/** Ends the text with a full stop, unless it already ends a sentence. */
function endSentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** "Agent program · model · effort level", with the model's own name once the list is read. */
function describeChoice(choice: AgentProgramChoice, reports: AgentProgramReport[] | undefined): string {
  const model = reports?.find((report) => report.name === choice.agentProgram)?.models.find((candidate) => candidate.name === choice.model);
  return [choice.agentProgram, model?.displayName ?? choice.model, choice.effort].filter((part) => part !== undefined).join(" · ");
}

/** Why a run cannot start with the choice, as the run controller checks it; undefined until the list is read, or when it can. */
function findChoiceProblem(choice: AgentProgramChoice, reports: AgentProgramReport[] | undefined): string | undefined {
  if (reports === undefined) return undefined;
  const report = reports.find((candidate) => candidate.name === choice.agentProgram);
  if (report === undefined) return `this app does not run the agent program ${choice.agentProgram}`;
  if (report.unavailableReason !== null) return `${report.name} is unavailable: ${report.unavailableReason}`;
  const model = report.models.find((candidate) => candidate.name === choice.model);
  if (model === undefined) return `${report.name} does not offer the model ${choice.model}`;
  if (choice.effort === undefined && model.efforts.length > 0) return `${model.displayName} needs an effort level`;
  if (choice.effort !== undefined && !model.efforts.includes(choice.effort)) return `${model.displayName} does not offer the effort level ${choice.effort}`;
  return undefined;
}
