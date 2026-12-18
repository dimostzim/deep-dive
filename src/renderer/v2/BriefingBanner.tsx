import {
  ArrowRight,
  CheckCircle2,
  Clock,
  FileCheck2,
  HelpCircle,
  Image as ImageIcon,
  Loader2,
  ShieldAlert,
  Sparkles,
  Undo2,
  X,
  XCircle,
} from "lucide-react";
import { useMemo } from "react";
import {
  formatBreakItLine,
  formatPrimaryStatusLabel,
  formatStopReasonPlain,
  stripClaimProsePrefix,
} from "../../v2/draft-renderer.ts";
import type {
  BriefingDiff,
  CheckVerdict,
  EvaluatedClaim,
  PersistedBriefing,
  TrackedChangeKind,
} from "../../v2/types.ts";

export interface BriefingBannerProps {
  persistedBriefing?: PersistedBriefing;
  fallbackBriefing?: BriefingDiff;
  claims?: EvaluatedClaim[];
  pendingChangeIds?: ReadonlySet<string>;
  undoAvailable?: boolean;
  undoDisabled?: boolean;
  isUndoing?: boolean;
  onUndoFullAuto?: () => Promise<void>;
  onDismiss: () => void;
  onSelectClaim?: (claimId: string) => void;
  onInspectFigure?: (checkId: string, claimId?: string) => void;
  onScrollToDecisions?: () => void;
}

const VERDICT_PLAIN: Record<CheckVerdict, string> = {
  supports: "Passed",
  contradicts: "Ruled out",
  fragile: "Fragile",
  inconclusive: "Inconclusive",
  failed: "Error",
  stale: "Needs rerun",
};

const CHANGE_KIND_PLAIN: Record<TrackedChangeKind, string> = {
  "add-claim": "New finding",
  "reword-claim": "Reword finding",
  "retire-claim": "Rule out finding",
  "remove-evidence": "Remove evidence",
  "reclassify-evidence": "Update evidence role",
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

function truncateProse(text: string, maxLen = 72): string {
  const clean = stripClaimProsePrefix(text).replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function hasFallbackDiffContent(briefing: BriefingDiff | undefined): briefing is BriefingDiff {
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

export function hasBriefingContent(
  persistedBriefing: PersistedBriefing | undefined,
  fallbackBriefing: BriefingDiff | undefined,
  undoAvailable?: boolean,
): boolean {
  if (persistedBriefing !== undefined) return true;
  if (undoAvailable === true) return true;
  return hasFallbackDiffContent(fallbackBriefing);
}

export function BriefingBanner({
  persistedBriefing,
  fallbackBriefing,
  claims,
  pendingChangeIds,
  undoAvailable = false,
  undoDisabled = false,
  isUndoing = false,
  onUndoFullAuto,
  onDismiss,
  onSelectClaim,
  onInspectFigure,
  onScrollToDecisions,
}: BriefingBannerProps) {
  const claimTitleById = useMemo(() => {
    const map = new Map<string, string>();
    if (claims === undefined) return map;
    for (const item of claims) {
      map.set(item.claim.id, truncateProse(item.renderedText, 64));
    }
    return map;
  }, [claims]);

  if (!hasBriefingContent(persistedBriefing, fallbackBriefing, undoAvailable)) {
    return null;
  }

  const undoButton =
    undoAvailable && onUndoFullAuto !== undefined ? (
      <button
        type="button"
        className="v2-btn v2-btn--secondary v2-btn--xs v2-briefing-undo-btn"
        disabled={isUndoing || undoDisabled}
        title={undoDisabled ? "Stop active runs before undoing Full Auto" : "Restore the draft to its state before the last Full Auto run"}
        onClick={() => void onUndoFullAuto()}
      >
        {isUndoing ? (
          <Loader2 size={12} className="v2-spin" aria-hidden="true" />
        ) : (
          <Undo2 size={12} strokeWidth={2.1} aria-hidden="true" />
        )}
        <span>{isUndoing ? "Undoing…" : "Undo Full Auto run"}</span>
      </button>
    ) : null;

  if (persistedBriefing !== undefined) {
    const modeLabel =
      persistedBriefing.mode === "full-auto"
        ? "Full Auto"
        : persistedBriefing.mode === "guided"
          ? "Guided"
          : "Analysis";
    const stopSentence = formatStopReasonPlain(persistedBriefing.stopReason ?? persistedBriefing.diff.stopReason);
    const decisions = (
      pendingChangeIds !== undefined
        ? persistedBriefing.decisionsForUser.filter((d) => pendingChangeIds.has(d.changeId))
        : persistedBriefing.decisionsForUser
    ).slice(0, 3);
    const elapsedMs = persistedBriefing.diff.elapsedMs;

    return (
      <section className="v2-briefing" aria-label="Analysis briefing">
        <div className="v2-briefing-header">
          <div className="v2-briefing-title-group">
            <Sparkles size={15} strokeWidth={2} className="v2-briefing-icon" aria-hidden="true" />
            <h2 className="v2-briefing-title">{modeLabel} briefing</h2>
            {elapsedMs !== undefined && (
              <span className="v2-briefing-meta-pill">
                <Clock size={12} strokeWidth={2} aria-hidden="true" />
                {formatDuration(elapsedMs)}
              </span>
            )}
          </div>
          <div className="v2-briefing-summary-pills">
            {undoButton}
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

        <p className="v2-briefing-lead">{stripClaimProsePrefix(persistedBriefing.oneSentenceAnswer)}</p>

        {stopSentence !== undefined && <p className="v2-briefing-stop-note">{stopSentence}</p>}

        {(persistedBriefing.whatHeld.length > 0 ||
          persistedBriefing.whatRuledOut.length > 0 ||
          persistedBriefing.whatCannotBeDecided.length > 0) && (
          <div className="v2-briefing-sections">
            {persistedBriefing.whatHeld.length > 0 && (
              <div className="v2-briefing-section">
                <h3 className="v2-briefing-section-title v2-briefing-section-title--ok">
                  <CheckCircle2 size={13} strokeWidth={2.2} aria-hidden="true" />
                  What held up
                </h3>
                <ul className="v2-briefing-bullets">
                  {persistedBriefing.whatHeld.map((item, idx) => (
                    <li key={`${item.claimId}-${idx}`} className="v2-briefing-bullet">
                      <button
                        type="button"
                        className="v2-briefing-text-link"
                        onClick={() => onSelectClaim?.(item.claimId)}
                      >
                        {stripClaimProsePrefix(item.summary)}
                      </button>
                      {item.figureCheckId !== undefined && onInspectFigure !== undefined && (
                        <button
                          type="button"
                          className="v2-btn v2-btn--ghost v2-btn--xs"
                          onClick={() => onInspectFigure(item.figureCheckId!, item.claimId)}
                        >
                          <ImageIcon size={11} strokeWidth={2} aria-hidden="true" />
                          View figure
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {persistedBriefing.whatRuledOut.length > 0 && (
              <div className="v2-briefing-section">
                <h3 className="v2-briefing-section-title v2-briefing-section-title--danger">
                  <XCircle size={13} strokeWidth={2.2} aria-hidden="true" />
                  Ruled out
                </h3>
                <ul className="v2-briefing-bullets">
                  {persistedBriefing.whatRuledOut.map((item, idx) => (
                    <li key={`${item.claimId}-${idx}`} className="v2-briefing-bullet">
                      <button
                        type="button"
                        className="v2-briefing-text-link"
                        onClick={() => onSelectClaim?.(item.claimId)}
                      >
                        {stripClaimProsePrefix(item.summary)}
                      </button>
                      {item.reason.trim() !== "" && (
                        <span className="v2-briefing-subreason">— {item.reason}</span>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {persistedBriefing.whatCannotBeDecided.length > 0 && (
              <div className="v2-briefing-section">
                <h3 className="v2-briefing-section-title v2-briefing-section-title--warn">
                  <HelpCircle size={13} strokeWidth={2.2} aria-hidden="true" />
                  Cannot be decided yet
                </h3>
                <ul className="v2-briefing-bullets">
                  {persistedBriefing.whatCannotBeDecided.map((item, idx) => (
                    <li key={`${item.claimId}-${idx}`} className="v2-briefing-bullet">
                      <button
                        type="button"
                        className="v2-briefing-text-link"
                        onClick={() => onSelectClaim?.(item.claimId)}
                      >
                        {stripClaimProsePrefix(item.summary)}
                      </button>
                      {item.needsData !== undefined && item.needsData.trim() !== "" && (
                        <span className="v2-briefing-needs-pill">Needs: {item.needsData}</span>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        {decisions.length > 0 && (
          <div className="v2-briefing-decisions">
            <div className="v2-briefing-decisions-head">
              <span className="v2-briefing-decisions-title">
                Decisions for you ({decisions.length})
              </span>
              {onScrollToDecisions !== undefined && (
                <button
                  type="button"
                  className="v2-btn v2-btn--ghost v2-btn--xs"
                  onClick={onScrollToDecisions}
                >
                  Review below
                </button>
              )}
            </div>
            <ul className="v2-briefing-bullets">
              {decisions.map((decision) => (
                <li key={decision.changeId} className="v2-briefing-bullet">
                  <span className="v2-meta-tag">{CHANGE_KIND_PLAIN[decision.kind]}</span>
                  <span>{stripClaimProsePrefix(decision.summary)}</span>
                  {decision.reason.trim() !== "" && (
                    <span className="v2-briefing-subreason">— {decision.reason}</span>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}

        {persistedBriefing.runLogSummary.trim() !== "" && (
          <details className="v2-briefing-details">
            <summary>Run summary</summary>
            <p className="v2-briefing-log-text">{persistedBriefing.runLogSummary}</p>
          </details>
        )}
      </section>
    );
  }

  // Fallback to transient BriefingDiff translated cleanly into plain language.
  const stopSentence = formatStopReasonPlain(fallbackBriefing?.stopReason);

  return (
    <section className="v2-briefing" aria-label="Analysis briefing">
      <div className="v2-briefing-header">
        <div className="v2-briefing-title-group">
          <Sparkles size={15} strokeWidth={2} className="v2-briefing-icon" aria-hidden="true" />
          <h2 className="v2-briefing-title">Run briefing</h2>
          {fallbackBriefing?.elapsedMs !== undefined && (
            <span className="v2-briefing-meta-pill">
              <Clock size={12} strokeWidth={2} aria-hidden="true" />
              {formatDuration(fallbackBriefing.elapsedMs)}
            </span>
          )}
        </div>
        <div className="v2-briefing-summary-pills">
          {undoButton}
          {fallbackBriefing !== undefined && fallbackBriefing.addedCheckIds.length > 0 && (
            <span className="v2-briefing-count-pill">
              <FileCheck2 size={12} strokeWidth={2} aria-hidden="true" />
              +{fallbackBriefing.addedCheckIds.length}{" "}
              {fallbackBriefing.addedCheckIds.length === 1 ? "check" : "checks"}
            </span>
          )}
          {fallbackBriefing !== undefined && fallbackBriefing.newPendingChangeIds.length > 0 && (
            <span className="v2-briefing-count-pill v2-briefing-count-pill--accent">
              {fallbackBriefing.newPendingChangeIds.length}{" "}
              {fallbackBriefing.newPendingChangeIds.length === 1 ? "decision" : "decisions"}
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

      {stopSentence !== undefined && <p className="v2-briefing-lead">{stopSentence}</p>}

      {fallbackBriefing !== undefined && fallbackBriefing.statusTransitions.length > 0 && (
        <ul className="v2-briefing-list">
          {fallbackBriefing.statusTransitions.map((transition, index) => {
            const label = claimTitleById.get(transition.claimId) ?? "Finding";
            return (
              <li key={`${transition.claimId}-${index}`} className="v2-briefing-transition">
                <button
                  type="button"
                  className="v2-briefing-text-link"
                  onClick={() => onSelectClaim?.(transition.claimId)}
                >
                  {label}
                </button>
                <span className="v2-briefing-transition-badges">
                  {transition.beforeStatus !== undefined && (
                    <span className={`v2-status-pill v2-status-pill--${transition.beforeStatus} v2-status-pill--xs`}>
                      {formatPrimaryStatusLabel(transition.beforeStatus)}
                    </span>
                  )}
                  {transition.beforeStatus !== undefined && transition.afterStatus !== undefined && (
                    <ArrowRight size={12} strokeWidth={2} className="v2-muted-icon" aria-hidden="true" />
                  )}
                  {transition.afterStatus !== undefined && (
                    <span className={`v2-status-pill v2-status-pill--${transition.afterStatus} v2-status-pill--xs`}>
                      {formatPrimaryStatusLabel(transition.afterStatus)}
                    </span>
                  )}
                </span>
                {transition.beforeStatus === undefined && transition.afterStatus !== undefined && (
                  <span className="v2-briefing-transition-summary">Added to draft</span>
                )}
                {transition.beforeStatus !== undefined && transition.afterStatus === undefined && (
                  <span className="v2-briefing-transition-summary">Ruled out</span>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {fallbackBriefing !== undefined && fallbackBriefing.newBreakItSummaries.length > 0 && (
        <div className="v2-briefing-breakits">
          {fallbackBriefing.newBreakItSummaries.map((item) => (
            <div key={item.checkId} className="v2-briefing-breakit-row">
              <ShieldAlert size={13} strokeWidth={2} className="v2-briefing-breakit-icon" aria-hidden="true" />
              <span className={`v2-verdict-chip v2-verdict-chip--${item.verdict}`}>
                {VERDICT_PLAIN[item.verdict]}
              </span>
              <span className="v2-briefing-breakit-text">{formatBreakItLine(item.summary)}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
