// Shared two-pane T3 Code-style provider rail + model/effort/inline-setup pane, used both in the board popover and inline on the Home page.

import { Check, Download, Loader2, LogIn } from "lucide-react";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import type { AgentModel } from "../agent-programs/agent-program.ts";
import type {
  AgentProgramChoice,
  AgentProgramReport,
  AgentProgramSetupAction,
  AgentProgramSetupReport,
} from "../shared/api.ts";
import {
  AIM_GUARD_DELAY_MS,
  HOVER_INTENT_DELAY_MS,
  NARROW_LAYOUT_MEDIA_QUERY,
  classifyProviderStatus,
  hasPointerMoved,
  isActiveSetupPhase,
  isPointerAimingAtPane,
  resolveFocusedProvider,
  selectEffortForModel,
  type Point,
  type RailOrientation,
} from "./picker-state.ts";
import { ProviderLogo } from "./ProviderLogos.tsx";

export interface AgentProgramSplitPaneProps {
  reports: AgentProgramReport[];
  choice: AgentProgramChoice | undefined;
  focusedProvider: string | undefined;
  onFocusProvider: (providerName: string) => void;
  onSelectChoice: (choice: AgentProgramChoice) => void;
  setups: Record<string, AgentProgramSetupReport>;
  codeInputs: Record<string, string>;
  codeErrors: Record<string, string>;
  submittingCode: Record<string, boolean>;
  isSetupActive: boolean;
  onBeginSetup: (agentProgram: string, action: AgentProgramSetupAction) => void;
  onCancelSetup: (agentProgram: string) => void;
  onCodeInputChange: (agentProgram: string, value: string) => void;
  onSubmitCode: (agentProgram: string) => void;
  /** Renders inline inside an outer `<form>` (avoids nested `<form>` and stray hover tab switches). */
  inline?: boolean;
  /** Shared pointer position ref from a parent popover so synthetic enter events under a stationary pointer are ignored. */
  lastPointerRef?: RefObject<Point | null>;
  /** Optional ref kept synced with the focused right-pane `<section>` for parent focus management. */
  activePaneRef?: RefObject<HTMLElement | null>;
}

export function AgentProgramSplitPane({
  reports,
  choice,
  focusedProvider,
  onFocusProvider,
  onSelectChoice,
  setups,
  codeInputs,
  codeErrors,
  submittingCode,
  isSetupActive,
  onBeginSetup,
  onCancelSetup,
  onCodeInputChange,
  onSubmitCode,
  inline = false,
  lastPointerRef,
  activePaneRef,
}: AgentProgramSplitPaneProps) {
  const idPrefix = useId();
  const [isNarrowLayout, setIsNarrowLayout] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(NARROW_LAYOUT_MEDIA_QUERY).matches : false,
  );
  const splitElementRef = useRef<HTMLDivElement>(null);
  const localActivePaneRef = useRef<HTMLElement | null>(null);
  const internalPointerRef = useRef<Point | null>(null);
  const pointerRef = lastPointerRef ?? internalPointerRef;
  const railAnchorRef = useRef<Point | null>(null);
  const hoverTimerRef = useRef<number | undefined>(undefined);
  const pendingHoverProviderRef = useRef<string | undefined>(undefined);

  const hoverToFocus = !inline;
  const effectiveFocusedName = resolveFocusedProvider(reports, focusedProvider, choice?.agentProgram);
  const railOrientation: RailOrientation = isNarrowLayout ? "horizontal" : "vertical";
  const chosenModel =
    choice === undefined
      ? undefined
      : reports.find((report) => report.name === choice.agentProgram)?.models.find((model) => model.name === choice.model);

  function cancelHoverIntent() {
    if (hoverTimerRef.current !== undefined) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = undefined;
    }
    pendingHoverProviderRef.current = undefined;
  }

  function scheduleHoverSwitch(providerName: string, delayMs: number) {
    if (!hoverToFocus || isSetupActive) return;
    if (providerName === effectiveFocusedName) {
      cancelHoverIntent();
      return;
    }
    cancelHoverIntent();
    pendingHoverProviderRef.current = providerName;
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = undefined;
      pendingHoverProviderRef.current = undefined;
      onFocusProvider(providerName);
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

  useEffect(() => () => cancelHoverIntent(), []);

  function setActivePaneNode(node: HTMLElement | null) {
    localActivePaneRef.current = node;
    if (activePaneRef !== undefined) activePaneRef.current = node;
  }

  function listProviders(): HTMLButtonElement[] {
    return [...(splitElementRef.current?.querySelectorAll<HTMLButtonElement>(".picker-provider") ?? [])];
  }

  function listOptions(): HTMLButtonElement[] {
    return [...(localActivePaneRef.current?.querySelectorAll<HTMLButtonElement>(".picker-option") ?? [])];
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
    const fallback = localActivePaneRef.current?.querySelector<HTMLElement>("input:not(:disabled), button:not(:disabled)");
    if (fallback !== null && fallback !== undefined) {
      fallback.focus({ preventScroll: true });
      return;
    }
    focusActiveProvider();
  }

  function onKeyDown(event: KeyboardEvent) {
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
        if (nextName !== undefined) onFocusProvider(nextName);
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
    }
  }

  function handleProviderPointerEnter(event: ReactPointerEvent<HTMLButtonElement>, providerName: string) {
    if (!hoverToFocus || event.pointerType === "touch") return;
    const current: Point = { x: event.clientX, y: event.clientY };
    const previous = pointerRef.current;
    if (!hasPointerMoved(previous, current)) return;
    pointerRef.current = current;
    if (isSetupActive) return;
    if (providerName === effectiveFocusedName) {
      railAnchorRef.current = current;
      cancelHoverIntent();
      return;
    }
    const origin = railAnchorRef.current ?? previous;
    const paneRect = localActivePaneRef.current?.getBoundingClientRect();
    const isAiming = origin !== null && paneRect !== undefined && isPointerAimingAtPane(origin, current, paneRect, railOrientation);
    scheduleHoverSwitch(providerName, isAiming ? AIM_GUARD_DELAY_MS : HOVER_INTENT_DELAY_MS);
  }

  function handleProviderPointerMove(event: ReactPointerEvent<HTMLButtonElement>, providerName: string) {
    if (!hoverToFocus || event.pointerType === "touch") return;
    const current: Point = { x: event.clientX, y: event.clientY };
    const previous = pointerRef.current;
    if (!hasPointerMoved(previous, current)) return;
    pointerRef.current = current;
    if (isSetupActive) return;
    if (providerName === effectiveFocusedName) {
      railAnchorRef.current = current;
      cancelHoverIntent();
      return;
    }
    const paneRect = localActivePaneRef.current?.getBoundingClientRect();
    const isStepAiming = previous !== null && paneRect !== undefined && isPointerAimingAtPane(previous, current, paneRect, railOrientation);
    if (isStepAiming) {
      scheduleHoverSwitch(providerName, AIM_GUARD_DELAY_MS);
      return;
    }
    if (pendingHoverProviderRef.current !== providerName) {
      scheduleHoverSwitch(providerName, HOVER_INTENT_DELAY_MS);
    }
  }

  function chooseModel(report: AgentProgramReport, model: AgentModel) {
    const effort = selectEffortForModel(choice?.effort, report, model);
    onSelectChoice({ agentProgram: report.name, model: model.name, ...(effort === undefined ? {} : { effort }) });
  }

  return (
    <div ref={splitElementRef} className={inline ? "picker-split picker-split--inline" : "picker-split"} onKeyDown={onKeyDown}>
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
          const isActiveChoice = choice !== undefined && report.name === choice.agentProgram;
          const railStatusText = isRunningHere
            ? setup.action === "install"
              ? "Installing…"
              : "Signing in…"
            : status.kind === "ready" && isActiveChoice
              ? inline
                ? "Selected"
                : "Active"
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
                onFocusProvider(report.name);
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
                    {!isRunningHere && <span className={`picker-status-dot picker-status-dot--${status.kind}`} aria-hidden="true" />}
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
        const isActiveProvider = choice !== undefined && report.name === choice.agentProgram;
        const hasChosenModel = isActiveProvider && chosenModel !== undefined;
        return (
          <section
            key={report.name}
            ref={setActivePaneNode}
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
                      {setup.phase === "waiting-for-code" &&
                        (inline ? (
                          <div className="picker-code-form">
                            <input
                              type="password"
                              autoComplete="off"
                              spellCheck={false}
                              autoFocus
                              placeholder="Paste code…"
                              aria-label={`Sign-in code for ${report.name}`}
                              value={codeInputs[report.name] ?? ""}
                              onChange={(event) => onCodeInputChange(report.name, event.target.value)}
                              onKeyDown={(event) => {
                                if (event.key === "Enter") {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  onSubmitCode(report.name);
                                }
                              }}
                              disabled={submittingCode[report.name]}
                            />
                            <button
                              type="button"
                              className="picker-action"
                              disabled={submittingCode[report.name]}
                              onClick={() => onSubmitCode(report.name)}
                            >
                              Submit
                            </button>
                          </div>
                        ) : (
                          <form
                            className="picker-code-form"
                            onSubmit={(event) => {
                              event.preventDefault();
                              onSubmitCode(report.name);
                            }}
                          >
                            <input
                              type="password"
                              autoComplete="off"
                              spellCheck={false}
                              autoFocus
                              placeholder="Paste code…"
                              aria-label={`Sign-in code for ${report.name}`}
                              value={codeInputs[report.name] ?? ""}
                              onChange={(event) => onCodeInputChange(report.name, event.target.value)}
                              disabled={submittingCode[report.name]}
                            />
                            <button type="submit" className="picker-action" disabled={submittingCode[report.name]}>
                              Submit
                            </button>
                          </form>
                        ))}
                      {codeErrors[report.name] !== undefined && <p className="picker-setup-error">{codeErrors[report.name]}</p>}
                      <div className="picker-setup-actions">
                        <button
                          type="button"
                          className="picker-action"
                          onClick={() => {
                            cancelHoverIntent();
                            onCancelSetup(report.name);
                          }}
                        >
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
                            onClick={() => {
                              cancelHoverIntent();
                              onBeginSetup(report.name, report.setupAction!);
                            }}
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
                            onClick={() => onSelectChoice({ ...choice, effort })}
                          >
                            {effort}
                          </button>
                        ))}
                      </div>
                    )}
                  </>
                ) : (
                  <span className="muted">
                    {inline && choice === undefined
                      ? `Select a model to use ${report.name}`
                      : `Select a model to switch to ${report.name}`}
                  </span>
                )}
              </footer>
            )}
          </section>
        );
      })}
    </div>
  );
}
