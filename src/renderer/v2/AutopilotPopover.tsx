import { Clock, Loader2, Play, ShieldCheck, Square, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { AgentProgramChoice } from "../../shared/api.ts";
import type {
  V2AutopilotConfig,
  V2AutopilotScope,
  V2AutopilotStatus,
  V2AutopilotStopWhen,
} from "../../v2/api-types.ts";
import { formatAutopilotStepPlain, stripClaimProsePrefix } from "../../v2/draft-renderer.ts";
import type { EvaluatedClaim } from "../../v2/types.ts";

export interface AutopilotPopoverProps {
  autopilot: V2AutopilotStatus;
  claims: EvaluatedClaim[];
  choice?: AgentProgramChoice;
  isBusy: boolean;
  onStart: (config: V2AutopilotConfig) => Promise<void>;
  onStop: () => Promise<void>;
  onClose: () => void;
}

type AutopilotMode = "guided" | "full-auto";

const DURATION_OPTIONS = [
  { label: "5 min", ms: 5 * 60_000, defaultRuns: 4 },
  { label: "15 min", ms: 15 * 60_000, defaultRuns: 8 },
  { label: "30 min", ms: 30 * 60_000, defaultRuns: 12 },
  { label: "1 hr", ms: 60 * 60_000, defaultRuns: 20 },
] as const;

const MAX_RUNS_OPTIONS = [4, 8, 12, 20] as const;

const STOP_RULE_OPTIONS: Array<{ value: V2AutopilotStopWhen; label: string; hint: string }> = [
  {
    value: "separated",
    label: "Until hypotheses separate",
    hint: "Stops early once findings resolve or stabilize.",
  },
  {
    value: "budget",
    label: "Until time budget",
    hint: "Uses the full time and run cap.",
  },
];

function formatClock(ms: number): string {
  const clamped = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(clamped / 60);
  const seconds = clamped % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function truncateClaimText(text: string, maxLen = 58): string {
  const normalized = stripClaimProsePrefix(text).replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen - 1).trimEnd()}…`;
}

export function AutopilotPopover({
  autopilot,
  claims,
  choice,
  isBusy,
  onStart,
  onStop,
  onClose,
}: AutopilotPopoverProps) {
  const [mode, setMode] = useState<AutopilotMode>(autopilot.mode ?? "full-auto");
  const [maxDurationMs, setMaxDurationMs] = useState<number>(15 * 60_000);
  const [maxRuns, setMaxRuns] = useState<number>(8);
  const [customMaxRuns, setCustomMaxRuns] = useState<boolean>(false);
  const [scope, setScope] = useState<V2AutopilotScope>(autopilot.scope ?? "all");
  const [stopWhen, setStopWhen] = useState<V2AutopilotStopWhen>("separated");
  const [crossProviderBreakIt, setCrossProviderBreakIt] = useState<boolean>(true);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [error, setError] = useState<string>();
  const panelRef = useRef<HTMLDivElement>(null);

  const activeClaims = claims.filter((item) => item.claim.retiredAt === undefined);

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

  function selectDuration(ms: number, defaultRuns: number) {
    setMaxDurationMs(ms);
    if (!customMaxRuns) {
      setMaxRuns(defaultRuns);
    }
  }

  async function handleStart() {
    setError(undefined);
    try {
      await onStart({
        mode,
        scope,
        maxDurationMs,
        maxRuns,
        stopWhen,
        ...(choice !== undefined ? { choice } : {}),
        crossProviderBreakIt,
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

  return (
    <div ref={panelRef} className="v2-popover v2-autopilot-popover" role="dialog" aria-label="Autopilot">
      <div className="v2-popover-header">
        <div>
          <h3 className="v2-popover-title">Autopilot</h3>
          <p className="v2-popover-subtitle">Test claims, check confounds, and explore rivals automatically.</p>
        </div>
        <button type="button" className="v2-icon-btn" onClick={onClose} aria-label="Close Autopilot menu">
          <X size={15} strokeWidth={2} aria-hidden="true" />
        </button>
      </div>

      {autopilot.isRunning ? (
        <div className="v2-autopilot-running">
          <div className="v2-autopilot-live-row">
            <span className="v2-pulse-dot" aria-hidden="true" />
            <Loader2 size={14} className="v2-spin" aria-hidden="true" />
            <span className="v2-autopilot-live-label">
              {autopilot.mode === "full-auto" ? "Full Auto" : "Guided"} · {autopilot.runsCompleted} / {autopilot.maxRuns} runs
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
            Stop now
          </button>
        </div>
      ) : (
        <div className="v2-autopilot-form">
          <div className="v2-field">
            <span className="v2-field-label">Mode</span>
            <div className="v2-segmented v2-autopilot-mode-toggle" role="group" aria-label="Autopilot mode">
              <button
                type="button"
                aria-pressed={mode === "guided"}
                className={mode === "guided" ? "v2-segmented-btn v2-segmented-btn--active" : "v2-segmented-btn"}
                onClick={() => setMode("guided")}
              >
                Guided
              </button>
              <button
                type="button"
                aria-pressed={mode === "full-auto"}
                className={mode === "full-auto" ? "v2-segmented-btn v2-segmented-btn--active" : "v2-segmented-btn"}
                onClick={() => setMode("full-auto")}
              >
                Full Auto
              </button>
            </div>
            <p className="v2-autopilot-mode-hint">
              {mode === "full-auto"
                ? "Runs end-to-end, stress-tests findings, explores rivals, and saves a one-click Undo snapshot."
                : "Pauses for your approval whenever an agent proposes adding, editing, or ruling out a finding."}
            </p>
          </div>

          <div className="v2-field">
            <span className="v2-field-label">Time budget</span>
            <div className="v2-chip-row">
              {DURATION_OPTIONS.map((opt) => (
                <button
                  key={opt.label}
                  type="button"
                  className={maxDurationMs === opt.ms ? "v2-choice-chip v2-choice-chip--active" : "v2-choice-chip"}
                  onClick={() => selectDuration(opt.ms, opt.defaultRuns)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <details className="v2-autopilot-advanced">
            <summary>Advanced</summary>
            <div className="v2-autopilot-advanced-body">
              <label className="v2-field">
                <span className="v2-field-label">Scope</span>
                <select
                  className="v2-select"
                  value={scope}
                  onChange={(event) => setScope(event.target.value as V2AutopilotScope)}
                >
                  <option value="all">All findings</option>
                  <option value="break-it">Stress-test sweep</option>
                  <option value="literature">Literature check</option>
                  {activeClaims.length > 0 && (
                    <optgroup label="Specific finding">
                      {activeClaims.map((item) => (
                        <option key={item.claim.id} value={`claim:${item.claim.id}`}>
                          {truncateClaimText(item.renderedText)}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </label>

              <div className="v2-field">
                <span className="v2-field-label">Max runs</span>
                <div className="v2-chip-row">
                  {MAX_RUNS_OPTIONS.map((count) => (
                    <button
                      key={count}
                      type="button"
                      className={maxRuns === count ? "v2-choice-chip v2-choice-chip--active" : "v2-choice-chip"}
                      onClick={() => {
                        setMaxRuns(count);
                        setCustomMaxRuns(true);
                      }}
                    >
                      {count} runs
                    </button>
                  ))}
                </div>
              </div>

              <div className="v2-field">
                <span className="v2-field-label">Stop rule</span>
                <div className="v2-stop-rules">
                  {STOP_RULE_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      className={stopWhen === opt.value ? "v2-stop-rule v2-stop-rule--active" : "v2-stop-rule"}
                      onClick={() => setStopWhen(opt.value)}
                    >
                      <span className="v2-stop-rule-title">{opt.label}</span>
                      <span className="v2-stop-rule-hint">{opt.hint}</span>
                    </button>
                  ))}
                </div>
              </div>

              <label className="v2-checkbox-row">
                <input
                  type="checkbox"
                  checked={crossProviderBreakIt}
                  onChange={(event) => setCrossProviderBreakIt(event.target.checked)}
                />
                <ShieldCheck size={14} strokeWidth={2} className="v2-muted-icon" aria-hidden="true" />
                <span>Use a different model provider for stress tests</span>
              </label>
            </div>
          </details>

          {error !== undefined && <p className="v2-inline-error">{error}</p>}

          <button
            type="button"
            className="v2-btn v2-btn--primary v2-btn--full"
            disabled={isBusy}
            onClick={() => void handleStart()}
          >
            <Play size={13} strokeWidth={2.2} aria-hidden="true" />
            {mode === "full-auto" ? "Start Full Auto" : "Start Guided run"}
          </button>
        </div>
      )}
    </div>
  );
}
