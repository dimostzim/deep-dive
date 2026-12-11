import { ChevronDown, ListTodo, Loader2, Square } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FocusEvent } from "react";
import { createPortal } from "react-dom";
import type { ActiveProcessReport, BoardReport, QueuedJobReport } from "../shared/api.ts";
import { stopAllProcesses, stopRun, stopSuggestedAnalysis, stopTargetedRun } from "./api.ts";
import { placePopover } from "./popover-position.ts";
import { ElapsedTime } from "./RunBar.tsx";

const FOCUSABLE_SELECTOR =
  'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

interface FocusMemory {
  index: number;
  role: "main" | "stop" | "stop-all";
}

export interface JobsDropdownProps {
  boardId: string;
  processes: readonly ActiveProcessReport[];
  queuedJobs: readonly QueuedJobReport[];
  isInitializingBoard?: boolean;
  onFocusCard: (cardId: string) => void;
  onBoardUpdated?: (board: BoardReport) => void;
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter((el) => el.offsetParent !== null);
}

/**
 * Top-bar Jobs button and viewport-clamped popover with two sections: Queued (jobs waiting for the user to run them)
 * and Running (general board run, targeted subagent runs, exports, and running/waiting background analyses) with
 * kind badges, live status + tabular elapsed timers, jump-to-card, per-process Stop, and Stop all.
 */
export function JobsDropdown({
  boardId,
  processes,
  queuedJobs,
  isInitializingBoard = false,
  onFocusCard,
  onBoardUpdated,
}: JobsDropdownProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [position, setPosition] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const [stoppingIds, setStoppingIds] = useState<ReadonlySet<string>>(new Set());
  const [isStoppingAll, setIsStoppingAll] = useState(false);
  const [error, setError] = useState<string>();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const isMountedRef = useRef(true);
  const lastFocusRef = useRef<FocusMemory | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Reset local dropdown state when switching boards.
  useEffect(() => {
    setIsOpen(false);
    setStoppingIds(new Set());
    setIsStoppingAll(false);
    setError(undefined);
    lastFocusRef.current = null;
  }, [boardId]);

  const focusFirstInPopover = useCallback(() => {
    const popover = popoverRef.current;
    if (popover === null) return;
    const listTarget = [...popover.querySelectorAll<HTMLElement>(".jobs-list")].flatMap(getFocusableElements)[0];
    const target = listTarget ?? getFocusableElements(popover)[0] ?? popover;
    target.focus({ preventScroll: true });
  }, []);

  const focusSurvivingInPopover = useCallback(
    (processCount: number) => {
      const popover = popoverRef.current;
      if (popover === null) return;
      const memory = lastFocusRef.current;
      if (memory !== null && memory.role !== "stop-all" && processCount > 0) {
        const rows = popover.querySelectorAll<HTMLElement>(".process-row");
        const targetRow = rows[Math.min(memory.index, rows.length - 1)];
        if (targetRow !== undefined) {
          const preferredSelector = memory.role === "stop" ? ".process-stop-button:not(:disabled)" : ".process-row-main--link:not(:disabled)";
          const preferred =
            targetRow.querySelector<HTMLElement>(preferredSelector) ?? getFocusableElements(targetRow)[0];
          if (preferred !== undefined) {
            preferred.focus({ preventScroll: true });
            return;
          }
        }
      }
      focusFirstInPopover();
    },
    [focusFirstInPopover],
  );

  const close = useCallback((returnFocus: boolean) => {
    setIsOpen(false);
    setError(undefined);
    lastFocusRef.current = null;
    if (returnFocus) {
      queueMicrotask(() => triggerRef.current?.focus({ preventScroll: true }));
    }
  }, []);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    const popover = popoverRef.current;
    if (trigger === null || popover === null) return;
    const { top, left } = placePopover(trigger, popover);
    setPosition((current) => (current.top === top && current.left === left ? current : { top, left }));
  }, []);

  useLayoutEffect(() => {
    if (!isOpen) return;
    updatePosition();
  }, [isOpen, processes.length, queuedJobs.length, error, updatePosition]);

  // Move focus inside the portal popover on open so keyboard users immediately navigate within it.
  useEffect(() => {
    if (!isOpen) return;
    focusFirstInPopover();
  }, [isOpen, focusFirstInPopover]);

  // Keep focus inside the popover whenever a focused row disappears (Stop or SSE completion) or becomes disabled.
  useLayoutEffect(() => {
    if (!isOpen) return;
    const popover = popoverRef.current;
    if (popover === null) return;
    const active = document.activeElement;
    if (active === null || !popover.contains(active) || (active instanceof HTMLButtonElement && active.disabled)) {
      focusSurvivingInPopover(processes.length);
    }
  }, [isOpen, processes, stoppingIds, isStoppingAll, focusSurvivingInPopover]);

  useEffect(() => {
    if (!isOpen) return;
    const popover = popoverRef.current;
    const observer = popover !== null ? new ResizeObserver(updatePosition) : undefined;
    if (popover !== null) observer?.observe(popover);
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [isOpen, updatePosition]);

  // Capture Escape, Tab, and ArrowUp/ArrowDown while open so Escape closes before enlarged cards and keyboard focus stays inside the popover.
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close(true);
        return;
      }
      const isTab = event.key === "Tab";
      const isArrow = (event.key === "ArrowDown" || event.key === "ArrowUp") && !event.altKey && !event.ctrlKey && !event.metaKey;
      if (isTab || isArrow) {
        const popover = popoverRef.current;
        if (popover === null) return;
        event.preventDefault();
        const focusables = getFocusableElements(popover);
        if (focusables.length === 0) {
          popover.focus({ preventScroll: true });
          return;
        }
        const moveBack = isTab ? event.shiftKey : event.key === "ArrowUp";
        const active = document.activeElement as HTMLElement | null;
        const currentIndex = active === null ? -1 : focusables.indexOf(active);
        const target =
          currentIndex === -1
            ? (moveBack ? focusables[focusables.length - 1] : focusables[0])!
            : focusables[(currentIndex + (moveBack ? -1 : 1) + focusables.length) % focusables.length]!;
        target.focus({ preventScroll: true });
        target.scrollIntoView({ block: "nearest" });
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [isOpen, close]);

  function handlePopoverFocusCapture(event: FocusEvent<HTMLDivElement>) {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (target.classList.contains("jobs-stop-all")) {
      lastFocusRef.current = { index: 0, role: "stop-all" };
      return;
    }
    const row = target.closest<HTMLElement>(".process-row");
    if (row === null || popoverRef.current === null) return;
    const rows = [...popoverRef.current.querySelectorAll<HTMLElement>(".process-row")];
    const index = rows.indexOf(row);
    if (index === -1) return;
    const role: FocusMemory["role"] = target.classList.contains("process-stop-button") ? "stop" : "main";
    lastFocusRef.current = { index, role };
  }

  async function handleStopProcess(process: ActiveProcessReport, rowIndex: number) {
    if (stoppingIds.has(process.id) || isStoppingAll) return;
    lastFocusRef.current = { index: rowIndex, role: "stop" };
    setError(undefined);
    setStoppingIds((current) => new Set(current).add(process.id));
    try {
      let updated: BoardReport;
      if (process.source === "board-run") {
        updated = await stopRun(boardId);
      } else if (process.source === "targeted-run" && process.runId !== undefined) {
        updated = await stopTargetedRun(boardId, process.runId);
      } else if (process.source === "export") {
        updated = await stopTargetedRun(boardId, process.id);
      } else if (process.source === "analysis" && process.cardId !== undefined) {
        updated = await stopSuggestedAnalysis(boardId, process.cardId);
      } else {
        return;
      }
      if (isMountedRef.current) onBoardUpdated?.(updated);
    } catch (err) {
      if (isMountedRef.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (isMountedRef.current) {
        setStoppingIds((current) => {
          if (!current.has(process.id)) return current;
          const next = new Set(current);
          next.delete(process.id);
          return next;
        });
      }
    }
  }

  async function handleStopAll() {
    if (isStoppingAll) return;
    lastFocusRef.current = { index: 0, role: "stop-all" };
    setError(undefined);
    setIsStoppingAll(true);
    try {
      const updated = await stopAllProcesses(boardId);
      if (isMountedRef.current) onBoardUpdated?.(updated);
    } catch (err) {
      if (isMountedRef.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (isMountedRef.current) setIsStoppingAll(false);
    }
  }

  const waitingCount = processes.filter((process) => process.isWaiting).length;
  const runningCount = processes.length - waitingCount;
  const triggerLabel =
    isInitializingBoard && processes.length === 1 && processes[0]?.source === "board-run"
      ? "Initializing board…"
      : formatTriggerLabel(runningCount, waitingCount, queuedJobs.length);
  const triggerClassName = ["jobs-trigger", processes.length > 0 ? "is-active" : "", isOpen ? "open" : ""].filter(Boolean).join(" ");

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={triggerClassName}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-label={triggerLabel === "Jobs" ? "Jobs" : `Jobs: ${triggerLabel}`}
        title="Show jobs"
        onClick={() => (isOpen ? close(true) : setIsOpen(true))}
      >
        {processes.length === 0 ? (
          <ListTodo size={14} strokeWidth={1.85} aria-hidden="true" />
        ) : (
          <span className={runningCount > 0 ? "run-dot" : "process-dot process-dot--waiting"} aria-hidden="true" />
        )}
        <span>{triggerLabel}</span>
        <ChevronDown size={12} strokeWidth={2} className={isOpen ? "jobs-chevron open" : "jobs-chevron"} aria-hidden="true" />
      </button>
      {isOpen &&
        createPortal(
          <>
            <div className="jobs-backdrop" onClick={() => close(false)} aria-hidden="true" />
            <div
              ref={popoverRef}
              className="jobs-popover"
              role="dialog"
              aria-label="Jobs"
              tabIndex={-1}
              style={{ top: position.top, left: position.left }}
              onFocusCapture={handlePopoverFocusCapture}
            >
              <section className="jobs-section" aria-label="Queued">
                <div className="jobs-section-header">
                  <div className="jobs-heading">
                    <span className="jobs-section-title">Queued</span>
                    <span className="jobs-count">{queuedJobs.length}</span>
                  </div>
                </div>
                {queuedJobs.length === 0 ? (
                  <p className="jobs-empty">Nothing queued</p>
                ) : (
                  <ul className="jobs-list">
                    {queuedJobs.map((job) => (
                      <li key={job.id} className="queued-job-row" data-job-id={job.id}>
                        <span className="queued-job-title" title={job.title}>
                          {job.title}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="jobs-section" aria-label="Running">
                <div className="jobs-section-header">
                  <div className="jobs-heading">
                    <span className="jobs-section-title">Running</span>
                    <span className="jobs-count">{processes.length}</span>
                  </div>
                  {processes.length >= 2 && (
                    <button type="button" className="jobs-stop-all" disabled={isStoppingAll} onClick={() => void handleStopAll()}>
                      {isStoppingAll ? (
                        <Loader2 size={11} strokeWidth={2} className="spin" aria-hidden="true" />
                      ) : (
                        <Square size={9} strokeWidth={2} fill="currentColor" aria-hidden="true" />
                      )}
                      <span>{isStoppingAll ? "Stopping…" : "Stop all"}</span>
                    </button>
                  )}
                </div>

                {error !== undefined && (
                  <p className="jobs-error" role="alert">
                    {error}
                  </p>
                )}

                {processes.length === 0 ? (
                  <p className="jobs-empty">Nothing running</p>
                ) : (
                  <ul className="jobs-list">
                    {processes.map((process, rowIndex) => {
                      const isStopping = isStoppingAll || stoppingIds.has(process.id);
                      const badgeLabel =
                        process.kind === "analysis" ? "Analysis" : process.kind === "export" ? "Export" : "Run";
                      const mainContent = (
                        <>
                          <span className="process-row-header">
                            <span className={process.isWaiting ? "process-dot process-dot--waiting" : "run-dot"} aria-hidden="true" />
                            <span className="process-title" title={process.title}>
                              {process.title}
                            </span>
                            <span className={`process-badge process-badge--${process.kind}`}>{badgeLabel}</span>
                          </span>
                          <span className="process-row-meta">
                            <span className="process-status" title={process.status}>
                              {process.status}
                            </span>
                            {process.startedAt !== undefined && <ElapsedTime since={process.startedAt} className="process-elapsed" />}
                          </span>
                        </>
                      );

                      return (
                        <li key={process.id} className="process-row" data-process-id={process.id}>
                          {process.cardId !== undefined ? (
                            <button
                              type="button"
                              className="process-row-main process-row-main--link"
                              title={`Jump to ${process.title}`}
                              onClick={() => {
                                onFocusCard(process.cardId!);
                                close(true);
                              }}
                            >
                              {mainContent}
                            </button>
                          ) : (
                            <div className="process-row-main">{mainContent}</div>
                          )}
                          <button
                            type="button"
                            className="process-stop-button"
                            disabled={isStopping || process.canStop === false}
                            aria-label={`Stop ${process.title}`}
                            title={process.canStop === false ? "Starting…" : `Stop ${process.title}`}
                            onClick={() => void handleStopProcess(process, rowIndex)}
                          >
                            {isStopping ? (
                              <Loader2 size={11} strokeWidth={2} className="spin" aria-hidden="true" />
                            ) : (
                              <Square size={9} strokeWidth={2} fill="currentColor" aria-hidden="true" />
                            )}
                            <span>{isStopping ? "Stopping…" : "Stop"}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            </div>
          </>,
          document.body,
        )}
    </>
  );
}

function formatTriggerLabel(runningCount: number, waitingCount: number, queuedCount: number): string {
  const parts = [
    runningCount > 0 ? `${runningCount} running` : undefined,
    waitingCount > 0 ? `${waitingCount} waiting` : undefined,
    queuedCount > 0 ? `${queuedCount} queued` : undefined,
  ].filter((part) => part !== undefined);
  return parts.length === 0 ? "Jobs" : parts.join(" · ");
}
