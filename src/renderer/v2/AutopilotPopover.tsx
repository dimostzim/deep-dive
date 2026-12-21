import { Clock, Globe, Loader2, Play, Square, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { AgentProgramChoice } from "../../shared/api.ts";
import type {
  V2AutopilotConfig,
  V2AutopilotStatus,
  V2SourceInfo,
} from "../../v2/api-types.ts";
import { formatAutopilotStepPlain } from "../../v2/draft-renderer.ts";
import type { EvaluatedClaim } from "../../v2/types.ts";

export interface AutopilotPopoverProps {
  autopilot: V2AutopilotStatus;
  question: string;
  sources: V2SourceInfo[];
  claims: EvaluatedClaim[];
  allowWebSearch: boolean;
  choice?: AgentProgramChoice;
  isBusy: boolean;
  isUpdatingSearchSettings?: boolean;
  onToggleAllowWebSearch: (allowWebSearch: boolean) => Promise<void>;
  onStart: (config: V2AutopilotConfig) => Promise<void>;
  onStop: () => Promise<void>;
  onClose: () => void;
}

const DURATION_OPTIONS = [
  { label: "5 min", ms: 5 * 60_000, defaultRuns: 4 },
  { label: "15 min", ms: 15 * 60_000, defaultRuns: 8 },
  { label: "30 min", ms: 30 * 60_000, defaultRuns: 12 },
  { label: "60 min", ms: 60 * 60_000, defaultRuns: 20 },
] as const;

function formatClock(ms: number): string {
  const clamped = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(clamped / 60);
  const seconds = clamped % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function summarizeSources(sources: readonly V2SourceInfo[]): string {
  let papers = 0;
  let tables = 0;
  let other = 0;
  for (const src of sources) {
    if (src.kind === "pdf") {
      papers += 1;
    } else if (src.kind === "csv" || src.kind === "tsv") {
      tables += 1;
    } else {
      other += 1;
    }
  }
  const parts: string[] = [];
  if (papers > 0) parts.push(`${papers} ${papers === 1 ? "paper" : "papers"}`);
  if (tables > 0) parts.push(`${tables} ${tables === 1 ? "table" : "tables"}`);
  if (other > 0) parts.push(`${other} ${other === 1 ? "file" : "files"}`);
  return parts.length > 0 ? parts.join(", ") : "No sources attached yet";
}

export function AutopilotPopover({
  autopilot,
  question,
  sources,
  claims,
  allowWebSearch,
  choice,
  isBusy,
  isUpdatingSearchSettings = false,
  onToggleAllowWebSearch,
  onStart,
  onStop,
  onClose,
}: AutopilotPopoverProps) {
  const [selectedDurationIdx, setSelectedDurationIdx] = useState<number>(1);
  const [crossProviderBreakIt, setCrossProviderBreakIt] = useState<boolean>(false);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [error, setError] = useState<string>();
  const panelRef = useRef<HTMLDivElement>(null);

  const selectedDuration = DURATION_OPTIONS[selectedDurationIdx] ?? DURATION_OPTIONS[1];

  useEffect(() => {
    if (!autopilot.isRunning) return;
    setNowMs(Date.now());
    const interval = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(interval);
  }, [autopilot.isRunning]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    };
    const onPointerDown = (event: MouseEvent) => {
      if (panelRef.current !== null && !panelRef.current.contains(event.target as Node)) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mousedown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mousedown", onPointerDown);
    };
  }, [onClose]);

  const startedMs = autopilot.startedAt !== undefined ? Date.parse(autopilot.startedAt) : NaN;
  const deadlineMs = autopilot.deadlineAt !== undefined ? Date.parse(autopilot.deadlineAt) : NaN;
  const elapsedMs = Number.isFinite(startedMs) ? Math.max(0, nowMs - startedMs) : undefined;
  const remainingMs = Number.isFinite(deadlineMs) ? Math.max(0, deadlineMs - nowMs) : undefined;

  async function handleStart() {
    setError(undefined);
    try {
      await onStart({
        mode: "full-auto",
        scope: "all",
        maxDurationMs: selectedDuration.ms,
        maxRuns: selectedDuration.defaultRuns,
        stopWhen: "separated",
        allowWebSearch,
        crossProviderBreakIt,
        ...(choice !== undefined ? { choice } : {}),
      });
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function handleStop() {
    setError(undefined);
    try {
      await onStop();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function handleToggleWeb(next: boolean) {
    setError(undefined);
    try {
      await onToggleAllowWebSearch(next);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <div ref={panelRef} className="v2-popover v2-autopilot-popover" role="dialog" aria-label="Full Auto">
      <div className="v2-popover-header">
        <div>
          <h3 className="v2-popover-title">Full Auto</h3>
          <p className="v2-popover-subtitle">
            Works through open next tests and stress-tests until resolved—never changing your question, focus, or pinned findings.
          </p>
        </div>
        <button type="button" className="v2-icon-btn" onClick={onClose} aria-label="Close Full Auto menu">
          <X size={15} strokeWidth={2} aria-hidden="true" />
        </button>
      </div>

      {autopilot.isRunning ? (
        <div className="v2-autopilot-running">
          <div className="v2-autopilot-live-row">
            <span className="v2-pulse-dot" aria-hidden="true" />
            <Loader2 size={14} className="v2-spin" aria-hidden="true" />
            <span className="v2-autopilot-live-label">
              Full Auto · {autopilot.runsCompleted} / {autopilot.maxRuns} runs
            </span>
          </div>
          {autopilot.currentStep !== undefined && (
            <p className="v2-autopilot-step">{formatAutopilotStepPlain(autopilot.currentStep, claims)}</p>
          )}
          <div className="v2-autopilot-timers">
            {elapsedMs !== undefined && (
              <span className="v2-autopilot-timer">
                <Clock size={12} strokeWidth={2} aria-hidden="true" />
                Elapsed {formatClock(elapsedMs)}
              </span>
            )}
            {remainingMs !== undefined && (
              <span className="v2-autopilot-timer">Remaining {formatClock(remainingMs)}</span>
            )}
          </div>
          {error !== undefined && <p className="v2-inline-error">{error}</p>}
          <button
            type="button"
            className="v2-btn v2-btn--danger v2-btn--full"
            disabled={isBusy}
            onClick={() => void handleStop()}
          >
            <Square size={13} strokeWidth={2} aria-hidden="true" />
            Stop Full Auto
          </button>
        </div>
      ) : (
        <div className="v2-autopilot-form">
          <dl className="v2-autopilot-context">
            <div className="v2-autopilot-context-row">
              <dt>Question</dt>
              <dd>{question.trim() !== "" ? question.trim() : "No question set yet"}</dd>
            </div>
            <div className="v2-autopilot-context-row">
              <dt>Sources</dt>
              <dd>{summarizeSources(sources)}</dd>
            </div>
          </dl>

          <div className="v2-field">
            <span className="v2-field-label">Time limit</span>
            <div className="v2-chip-row">
              {DURATION_OPTIONS.map((opt, idx) => (
                <button
                  key={opt.label}
                  type="button"
                  aria-pressed={selectedDurationIdx === idx}
                  className={selectedDurationIdx === idx ? "v2-choice-chip v2-choice-chip--active" : "v2-choice-chip"}
                  onClick={() => setSelectedDurationIdx(idx)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <label className="v2-web-toggle-row">
            <input
              type="checkbox"
              checked={allowWebSearch}
              disabled={isUpdatingSearchSettings}
              onChange={(event) => void handleToggleWeb(event.target.checked)}
            />
            <span className="v2-web-toggle-copy">
              <span className="v2-web-toggle-title">
                <Globe size={13} strokeWidth={2} aria-hidden="true" />
                <span>Allow web search</span>
                <span className={allowWebSearch ? "v2-web-state-tag v2-web-state-tag--on" : "v2-web-state-tag"}>
                  {allowWebSearch ? "On" : "Off"}
                </span>
              </span>
            </span>
          </label>

          <label
            className="v2-web-toggle-row"
            title="Uses another installed model provider to stress-test findings."
          >
            <input
              type="checkbox"
              checked={crossProviderBreakIt}
              onChange={(event) => setCrossProviderBreakIt(event.target.checked)}
            />
            <span className="v2-web-toggle-copy">
              <span className="v2-web-toggle-title">
                <span>Cross-provider stress-test</span>
              </span>
            </span>
          </label>

          {error !== undefined && <p className="v2-inline-error">{error}</p>}

          <button
            type="button"
            className="v2-btn v2-btn--primary v2-btn--full"
            disabled={isBusy}
            onClick={() => void handleStart()}
          >
            <Play size={13} strokeWidth={2.2} aria-hidden="true" />
            Start Full Auto
          </button>
        </div>
      )}
    </div>
  );
}
