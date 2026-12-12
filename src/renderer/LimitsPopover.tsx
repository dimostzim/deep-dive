import { AlertCircle, Gauge, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { LimitBucketReport, LimitsSnapshotReport, ProviderLimitsReport } from "../shared/api.ts";
import { readProviderLimits, refreshProviderLimits } from "./api.ts";
import { ProviderLogo } from "./ProviderLogos.tsx";

const VIEWPORT_MARGIN = 12;
const ANCHOR_GAP = 8;
const POPOVER_WIDTH = 368;
const FOCUSABLE_SELECTOR =
  'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

type Severity = "none" | "warning" | "critical";

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter((el) => el.offsetParent !== null);
}

/** Formats an ISO reset timestamp into a concise relative countdown ("Resets in 37m", "Resets in 5d 16h"). */
export function formatResetCountdown(resetsAt: string | null, nowMs: number): string | null {
  if (resetsAt === null) return null;
  const targetMs = Date.parse(resetsAt);
  if (!Number.isFinite(targetMs)) return null;
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return "Resets soon";
  const totalMinutes = Math.ceil(diffMs / 60_000);
  if (totalMinutes < 60) return `Resets in ${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    return remMinutes > 0 ? `Resets in ${totalHours}h ${remMinutes}m` : `Resets in ${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `Resets in ${days}d ${remHours}h` : `Resets in ${days}d`;
}

function formatUpdatedAgo(updatedAt: string | undefined, nowMs: number): string | null {
  if (updatedAt === undefined) return null;
  const ts = Date.parse(updatedAt);
  if (!Number.isFinite(ts)) return null;
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 45) return "Updated just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `Updated ${diffMin}m ago`;
  return `Updated ${Math.floor(diffMin / 60)}h ago`;
}

function bucketTone(bucket: LimitBucketReport): "disabled" | "critical" | "warning" | "ok" {
  if (bucket.disabled || bucket.remainingPercent === null) return "disabled";
  if (bucket.remainingPercent <= 0) return "critical";
  if (bucket.remainingPercent <= 20) return "warning";
  return "ok";
}

/** The tooltip of the Limits button, which says what its dot means. */
const TRIGGER_TITLES: Record<Severity, string> = {
  none: "Usage limits",
  warning: "Usage limits: an agent program has 15% or less left of one of its limits",
  critical: "Usage limits: an agent program has used up one of its limits or reports a problem with them",
};

function overallSeverity(snapshot: LimitsSnapshotReport | undefined): Severity {
  if (snapshot === undefined) return "none";
  let worst: Severity = "none";
  for (const provider of snapshot.providers) {
    if (provider.status !== "ok") continue;
    if (provider.statusNote !== undefined) return "critical";
    for (const bucket of provider.buckets) {
      if (bucket.disabled || bucket.remainingPercent === null) continue;
      if (bucket.remainingPercent <= 0) return "critical";
      if (bucket.remainingPercent <= 15) worst = "warning";
    }
  }
  return worst;
}

function groupBuckets(buckets: readonly LimitBucketReport[]): { group: string | undefined; items: LimitBucketReport[] }[] {
  const result: { group: string | undefined; items: LimitBucketReport[] }[] = [];
  for (const bucket of buckets) {
    const existing = result.find((entry) => entry.group === bucket.group);
    if (existing !== undefined) existing.items.push(bucket);
    else result.push({ group: bucket.group, items: [bucket] });
  }
  return result;
}

/**
 * Compact top-bar "Limits" button and T3-Code-style popover showing live remaining usage limits
 * across Claude Code, Codex, and Antigravity. Lazy-loads on first open and never reloads card iframes.
 */
export function LimitsPopover() {
  const [isOpen, setIsOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<LimitsSnapshotReport>();
  const [isLoading, setIsLoading] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string>();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [position, setPosition] = useState<{ top: number; left: number; maxHeight: number }>({
    top: VIEWPORT_MARGIN,
    left: VIEWPORT_MARGIN,
    maxHeight: 520,
  });

  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const isMountedRef = useRef(true);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const loadLimits = useCallback(async (force: boolean) => {
    const seq = ++requestSeqRef.current;
    if (force) setIsRefreshing(true);
    else setIsLoading(true);
    setError(undefined);
    try {
      const next = force ? await refreshProviderLimits() : await readProviderLimits();
      if (!isMountedRef.current || requestSeqRef.current !== seq) return;
      setSnapshot(next);
      setNowMs(Date.now());
    } catch (loadError) {
      if (!isMountedRef.current || requestSeqRef.current !== seq) return;
      setError(loadError instanceof Error ? loadError.message : "Could not load usage limits.");
    } finally {
      if (isMountedRef.current && requestSeqRef.current === seq) {
        setIsLoading(false);
        setIsRefreshing(false);
      }
    }
  }, []);

  const closePopover = useCallback((restoreFocus: boolean) => {
    setIsOpen(false);
    if (restoreFocus) {
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, []);

  const toggleOpen = () => {
    if (isOpen) {
      closePopover(true);
      return;
    }
    setNowMs(Date.now());
    setIsOpen(true);
    void loadLimits(false);
  };

  // Refresh countdown text every 30s while open.
  useEffect(() => {
    if (!isOpen) return;
    const interval = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(interval);
  }, [isOpen]);

  const reposition = useCallback(() => {
    const trigger = triggerRef.current;
    if (trigger === null) return;
    const triggerRect = trigger.getBoundingClientRect();
    const popoverWidth = popoverRef.current?.offsetWidth || POPOVER_WIDTH;
    const rawLeft = triggerRect.right - popoverWidth;
    const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - popoverWidth - VIEWPORT_MARGIN);
    const left = Math.max(VIEWPORT_MARGIN, Math.min(rawLeft, maxLeft));
    const top = Math.max(VIEWPORT_MARGIN, triggerRect.bottom + ANCHOR_GAP);
    const maxHeight = Math.max(180, window.innerHeight - top - VIEWPORT_MARGIN);
    setPosition({ top, left, maxHeight });
  }, []);

  useLayoutEffect(() => {
    if (!isOpen) return;
    reposition();
  }, [isOpen, snapshot, isLoading, error, reposition]);

  useEffect(() => {
    if (!isOpen) return;
    const rafId = requestAnimationFrame(() => {
      const popover = popoverRef.current;
      if (popover === null) return;
      const firstFocusable = getFocusableElements(popover)[0] ?? popover;
      firstFocusable.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(rafId);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target === null) return;
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      closePopover(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closePopover(true);
        return;
      }
      if (event.key === "Tab" && popoverRef.current !== null) {
        const focusables = getFocusableElements(popoverRef.current);
        if (focusables.length === 0) {
          event.preventDefault();
          popoverRef.current.focus({ preventScroll: true });
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement as HTMLElement | null;
        if (!popoverRef.current.contains(active)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus({ preventScroll: true });
        } else if (event.shiftKey && active === first) {
          event.preventDefault();
          last.focus({ preventScroll: true });
        } else if (!event.shiftKey && active === last) {
          event.preventDefault();
          first.focus({ preventScroll: true });
        }
      }
    };
    const onViewportChange = () => reposition();
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onViewportChange, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
    };
  }, [isOpen, closePopover, reposition]);

  const severity = overallSeverity(snapshot);
  const updatedText = formatUpdatedAgo(snapshot?.updatedAt, nowMs);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`limits-trigger${isOpen ? " is-open" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-label="Usage limits"
        title={TRIGGER_TITLES[severity]}
        onClick={toggleOpen}
      >
        <Gauge size={15} strokeWidth={1.75} aria-hidden="true" />
        <span className="limits-trigger-label">Limits</span>
        {severity !== "none" && <span className={`limits-dot limits-dot--${severity}`} aria-hidden="true" />}
      </button>
      {isOpen &&
        createPortal(
          <div
            ref={popoverRef}
            className="limits-popover"
            role="dialog"
            aria-label="Usage limits"
            tabIndex={-1}
            style={{ top: position.top, left: position.left, maxHeight: position.maxHeight }}
          >
            <div className="limits-popover-header">
              <div className="limits-popover-heading">
                <span className="limits-popover-title">Usage limits</span>
                {updatedText !== null && <span className="limits-updated">{updatedText}</span>}
              </div>
              <button
                type="button"
                className="limits-refresh-button"
                aria-label="Refresh usage limits"
                title="Refresh usage limits"
                disabled={isLoading || isRefreshing}
                onClick={() => void loadLimits(true)}
              >
                <RefreshCw size={13.5} strokeWidth={1.85} className={isLoading || isRefreshing ? "spin" : undefined} aria-hidden="true" />
              </button>
            </div>
            <div className="limits-popover-body">
              {error !== undefined && (
                <div className="limits-error" role="alert">
                  <AlertCircle size={14} strokeWidth={1.8} aria-hidden="true" />
                  <span>{error}</span>
                </div>
              )}
              {isLoading && snapshot === undefined ? (
                <div className="limits-loading" role="status">
                  Checking provider limits…
                </div>
              ) : snapshot !== undefined && snapshot.providers.length === 0 ? (
                <div className="limits-empty">No providers configured.</div>
              ) : (
                snapshot?.providers.map((provider) => (
                  <ProviderLimitsSection key={provider.name} provider={provider} nowMs={nowMs} />
                ))
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

function ProviderLimitsSection({ provider, nowMs }: { provider: ProviderLimitsReport; nowMs: number }) {
  const groups = groupBuckets(provider.buckets);
  return (
    <section className="limits-provider" aria-label={provider.name}>
      <div className="limits-provider-header">
        <span className="limits-provider-identity">
          <ProviderLogo name={provider.name} size={18} />
          <span className="limits-provider-name">{provider.name}</span>
          {provider.plan !== undefined && <span className="limits-plan-badge">{provider.plan}</span>}
        </span>
        {provider.statusNote !== undefined && <span className="limits-status-note">{provider.statusNote}</span>}
      </div>
      {provider.status !== "ok" ? (
        <p className={`limits-provider-message${provider.status === "error" ? " is-error" : ""}`}>
          {provider.unavailableReason ?? "Unavailable"}
        </p>
      ) : provider.buckets.length === 0 ? (
        <p className="limits-provider-message">No limit windows reported.</p>
      ) : (
        <div className="limits-groups">
          {groups.map((entry, idx) => (
            <div key={entry.group ?? `group-${idx}`} className="limits-group">
              {entry.group !== undefined && <div className="limits-group-title">{entry.group}</div>}
              {entry.items.map((bucket) => {
                const tone = bucketTone(bucket);
                const countdown = formatResetCountdown(bucket.resetsAt, nowMs);
                const fillWidth = bucket.remainingPercent === null ? 0 : Math.max(0, Math.min(100, bucket.remainingPercent));
                return (
                  <div key={bucket.id} className="limits-row">
                    <div className="limits-row-top">
                      <span className="limits-row-label">{bucket.label}</span>
                      <span className={`limits-row-value limits-row-value--${tone}`}>
                        {bucket.disabled || bucket.remainingPercent === null ? "Disabled" : `${bucket.remainingPercent}% left`}
                      </span>
                    </div>
                    <div className="limits-bar-track" aria-hidden="true">
                      <div className={`limits-bar-fill limits-bar-fill--${tone}`} style={{ width: `${fillWidth}%` }} />
                    </div>
                    {(countdown !== null || bucket.detail !== undefined) && (
                      <div className="limits-row-meta">{bucket.disabled && bucket.detail !== undefined ? bucket.detail : countdown}</div>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
