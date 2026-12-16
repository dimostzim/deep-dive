import { ArrowRight, Clock, FileCheck2, ShieldAlert, Sparkles, X } from "lucide-react";
import type { BriefingDiff, ClaimPrimaryStatus } from "../../v2/types.ts";

export interface BriefingBannerProps {
  briefing: BriefingDiff;
  onDismiss: () => void;
  onSelectClaim?: (claimId: string) => void;
}

const STATUS_DISPLAY: Record<ClaimPrimaryStatus, string> = {
  replicated: "Replicated",
  observed: "Observed",
  fragile: "Fragile",
  contradicted: "Contradicted",
  stale: "Stale",
  untested: "Untested",
};

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

export function hasBriefingContent(briefing: BriefingDiff | undefined): briefing is BriefingDiff {
  if (briefing === undefined) return false;
  return (
    briefing.stopReason !== undefined ||
    briefing.elapsedMs !== undefined ||
    briefing.statusTransitions.length > 0 ||
    briefing.newBreakItSummaries.length > 0 ||
    briefing.addedCheckIds.length > 0 ||
    briefing.newPendingChangeIds.length > 0
  );
}

export function BriefingBanner({ briefing, onDismiss, onSelectClaim }: BriefingBannerProps) {
  if (!hasBriefingContent(briefing)) return null;

  return (
    <section className="v2-briefing" aria-label="Morning briefing">
      <div className="v2-briefing-header">
        <div className="v2-briefing-title-group">
          <Sparkles size={15} strokeWidth={2} className="v2-briefing-icon" aria-hidden="true" />
          <h2 className="v2-briefing-title">Run briefing</h2>
          {briefing.elapsedMs !== undefined && (
            <span className="v2-briefing-meta-pill">
              <Clock size={12} strokeWidth={2} aria-hidden="true" />
              {formatDuration(briefing.elapsedMs)}
            </span>
          )}
          {briefing.stopReason !== undefined && briefing.stopReason.trim() !== "" && (
            <span className="v2-briefing-meta-pill">{briefing.stopReason}</span>
          )}
        </div>
        <div className="v2-briefing-summary-pills">
          {briefing.addedCheckIds.length > 0 && (
            <span className="v2-briefing-count-pill">
              <FileCheck2 size={12} strokeWidth={2} aria-hidden="true" />
              +{briefing.addedCheckIds.length} {briefing.addedCheckIds.length === 1 ? "check" : "checks"}
            </span>
          )}
          {briefing.newPendingChangeIds.length > 0 && (
            <span className="v2-briefing-count-pill v2-briefing-count-pill--accent">
              {briefing.newPendingChangeIds.length}{" "}
              {briefing.newPendingChangeIds.length === 1 ? "pending change" : "pending changes"}
            </span>
          )}
          <button
            type="button"
            className="v2-icon-btn"
            onClick={onDismiss}
            aria-label="Dismiss briefing"
            title="Dismiss briefing"
          >
            <X size={15} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
      </div>

      {briefing.statusTransitions.length > 0 && (
        <ul className="v2-briefing-list">
          {briefing.statusTransitions.map((transition, index) => (
            <li key={`${transition.claimId}-${index}`} className="v2-briefing-transition">
              <button
                type="button"
                className="v2-briefing-claim-link"
                onClick={() => onSelectClaim?.(transition.claimId)}
              >
                <span className="v2-briefing-claim-id">{transition.claimId}</span>
              </button>
              <span className="v2-briefing-transition-badges">
                {transition.beforeStatus !== undefined && (
                  <span className={`v2-status-pill v2-status-pill--${transition.beforeStatus} v2-status-pill--xs`}>
                    {STATUS_DISPLAY[transition.beforeStatus]}
                  </span>
                )}
                {transition.beforeStatus !== undefined && transition.afterStatus !== undefined && (
                  <ArrowRight size={12} strokeWidth={2} className="v2-muted-icon" aria-hidden="true" />
                )}
                {transition.afterStatus !== undefined && (
                  <span className={`v2-status-pill v2-status-pill--${transition.afterStatus} v2-status-pill--xs`}>
                    {STATUS_DISPLAY[transition.afterStatus]}
                  </span>
                )}
                {transition.beforeK !== undefined &&
                  transition.afterK !== undefined &&
                  transition.beforeK !== transition.afterK && (
                    <span className="v2-briefing-k-change">
                      K: {transition.beforeK} → {transition.afterK}
                    </span>
                  )}
              </span>
              <span className="v2-briefing-transition-summary">{transition.summary}</span>
            </li>
          ))}
        </ul>
      )}

      {briefing.newBreakItSummaries.length > 0 && (
        <div className="v2-briefing-breakits">
          {briefing.newBreakItSummaries.map((item) => (
            <div key={item.checkId} className="v2-briefing-breakit-row">
              <ShieldAlert size={13} strokeWidth={2} className="v2-briefing-breakit-icon" aria-hidden="true" />
              <span className={`v2-verdict-chip v2-verdict-chip--${item.verdict}`}>{item.verdict}</span>
              <span className="v2-briefing-breakit-text">{item.summary}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
