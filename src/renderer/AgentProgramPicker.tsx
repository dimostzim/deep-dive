import { useEffect, useRef, useState, type FocusEvent, type KeyboardEvent } from "react";
import type { AgentModel } from "../agent-programs/agent-program.ts";
import type { AgentProgramChoice, AgentProgramReport, BoardReport } from "../shared/api.ts";
import { listAgentPrograms, writeAgentProgramChoice } from "./api.ts";

/**
 * The picker beside the prompt box: one small button that shows the agent program, the model and the effort
 * level the board's next run uses, and opens the list of them. An agent program that cannot be run now is
 * listed with the reason, and one whose run can do more than the limits of a run allow with a note that says what. The list is read again each time it opens, so that an agent program installed or
 * signed in meanwhile shows. When the list opens, the focus goes to the chosen model; the arrow keys move
 * between the models, and Escape closes the list and returns the focus to the button.
 */
export function AgentProgramPicker({ board, onBoardSaved }: { board: BoardReport; onBoardSaved: (board: BoardReport) => void }) {
  const [reports, setReports] = useState<AgentProgramReport[]>();
  const [isOpen, setIsOpen] = useState(false);
  const [listingError, setListingError] = useState<string>();
  const [choiceError, setChoiceError] = useState<string>();
  const pickerElement = useRef<HTMLDivElement>(null);
  const buttonElement = useRef<HTMLButtonElement>(null);
  const listElement = useRef<HTMLDivElement>(null);
  // Only the answer of the newest listing is shown, as an older one may arrive after it.
  const newestListing = useRef(0);
  // Set when the list opens; the focus and the scroll go to the chosen model once the list holds models.
  const isFocusWaiting = useRef(false);
  const choice = board.agentProgramChoice;
  const chosenModel = reports?.find((report) => report.name === choice.agentProgram)?.models.find((model) => model.name === choice.model);
  const problem = findChoiceProblem(choice, reports);

  function readReports() {
    const listing = ++newestListing.current;
    listAgentPrograms().then(
      (nextReports) => {
        if (listing !== newestListing.current) return;
        setReports(nextReports);
        setListingError(undefined);
      },
      (error: Error) => {
        if (listing === newestListing.current) setListingError(error.message);
      },
    );
  }

  useEffect(readReports, []);

  function open() {
    isFocusWaiting.current = true;
    setChoiceError(undefined);
    setIsOpen(true);
  }

  function close(isFocusReturned: boolean) {
    setIsOpen(false);
    if (isFocusReturned) buttonElement.current?.focus();
  }

  useEffect(() => {
    if (!isOpen) return;
    readReports();
    // A press outside the picker, or a click into a card's frame (which takes the focus from the window), closes it.
    const onPointerDown = (event: PointerEvent) => {
      if (!pickerElement.current?.contains(event.target as Node)) close(false);
    };
    const onWindowBlur = () => close(false);
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [isOpen]);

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
    event.preventDefault();
    const options = listOptions();
    const index = options.indexOf(document.activeElement as HTMLButtonElement);
    const step = event.key === "ArrowDown" ? 1 : -1;
    const nextIndex = index === -1 ? (step === 1 ? 0 : options.length - 1) : Math.min(Math.max(index + step, 0), options.length - 1);
    options[nextIndex]?.focus();
  }

  // The list closes when the focus leaves the picker, as by Tab.
  function onBlur(event: FocusEvent) {
    if (isOpen && !pickerElement.current?.contains(event.relatedTarget as Node | null)) close(false);
  }

  async function choose(nextChoice: AgentProgramChoice) {
    setChoiceError(undefined);
    try {
      onBoardSaved(await writeAgentProgramChoice(board.id, nextChoice));
    } catch (error) {
      setChoiceError((error as Error).message);
    }
  }

  /** The current effort level when the model offers it, else the agent program's default effort level, else its lowest. */
  function chooseModel(report: AgentProgramReport, model: AgentModel) {
    const effort = [choice.effort, report.defaultChoice.effort].find((level) => level !== undefined && model.efforts.includes(level)) ?? model.efforts[0];
    void choose({ agentProgram: report.name, model: model.name, ...(effort === undefined ? {} : { effort }) });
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
        {problem !== undefined && <span className="picker-warning" aria-hidden="true">!</span>}
        <span className="picker-label">{label}</span>
        <ChevronIcon />
      </button>
      {isOpen && (
        // Focusable, so that a click on its text keeps the focus inside the picker.
        <div ref={listElement} className="picker-list" role="dialog" aria-label="Agent program, model and effort" tabIndex={-1}>
          {problem !== undefined && <p className="error">The next run cannot start: {endSentence(problem)}</p>}
          {reports === undefined && listingError === undefined && <p className="muted">Looking for the agent programs…</p>}
          {listingError !== undefined && <p className="error">{listingError}</p>}
          <div className="picker-models">
            {reports?.map((report) => (
              <section key={report.name} aria-label={report.name}>
                <h3>{report.name}</h3>
                {report.limitNote !== null && <p className="picker-note">{report.limitNote}</p>}
                {report.unavailableReason !== null ? (
                  <p className="picker-unavailable">Unavailable: {report.unavailableReason}</p>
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
                            {model.displayName}
                            {isChosen && <CheckIcon />}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            ))}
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

function ChevronIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4.5 10 8 6.5l3.5 3.5" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="m3.5 8.5 3 3 6-7" />
    </svg>
  );
}
