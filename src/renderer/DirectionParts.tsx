import type { DirectionCardInfo } from "../shared/api.ts";

/**
 * Where the spec of a direction card's next test stands, with its title: waiting in Jobs, with its estimate as Jobs
 * shows it; being carried out; finished, with the first card its run made that is shown; failed; or stopped by the user.
 */
export type NextTestSpecView =
  | { status: "waiting"; title: string; estimate?: string; isEstimateOutOfDate: boolean }
  | { status: "running" | "failed" | "stopped"; title: string }
  | { status: "finished"; title: string; cardId?: string };

/**
 * What a direction card shows below its card file: for a direction that a newer one replaced, the date it was made;
 * its conclusion, with the result that supports it, its limitation, with the result against it, and its next step; and
 * where the spec of the next step stands: Run analysis, with its estimate, and Edit analysis plan while it waits in
 * Jobs; Analysis running, which opens Jobs; Analysis finished, which opens the card its run made, or Jobs when it made
 * none; Analysis failed or Analysis stopped, which open Jobs. A result, Run analysis and Edit analysis plan wait while
 * the card shown is an older version than the card on the board.
 */
export function DirectionParts({
  direction,
  supportsTitle,
  againstTitle,
  nextTestSpec,
  isHeld,
  onOpenCard,
  onRunSpec,
  onEditSpec,
  onOpenJobs,
}: {
  direction: DirectionCardInfo;
  /** The title of the result that supports the conclusion, while that card is shown. */
  supportsTitle: string | undefined;
  /** The title of the result against the conclusion, while that card is shown. */
  againstTitle: string | undefined;
  nextTestSpec: NextTestSpecView | undefined;
  isHeld: boolean;
  onOpenCard: (cardId: string) => void;
  onRunSpec: (specId: string) => void;
  onEditSpec: (specId: string) => void;
  onOpenJobs: () => void;
}) {
  const { parts, supports, against, date, isCurrent } = direction;
  const specId = direction.nextTestSpec;
  // A link the board report leaves out, or whose card is not shown, leaves no words behind.
  const resultLink = (lead: string, cardId: string | undefined, title: string | undefined) =>
    cardId !== undefined &&
    title !== undefined && (
      <>
        {" "}
        <span className="direction-cite">
          <span className="muted">{lead}</span>{" "}
          <button type="button" className="direction-link" disabled={isHeld} onClick={() => onOpenCard(cardId)} title={`Open ${title}`}>
            {title}
          </button>
        </span>
      </>
    );
  const actions = specId !== undefined && nextTestSpec !== undefined && (
    <div className="direction-actions">
      {nextTestSpec.status === "waiting" ? (
        <>
          <span className="direction-run">
            <button type="button" className="direction-link" disabled={isHeld} onClick={() => onRunSpec(specId)} title={nextTestSpec.title}>
              Run analysis
            </button>
            {nextTestSpec.estimate !== undefined && (
              <span className="muted" title={nextTestSpec.isEstimateOutOfDate ? "Estimated before the analysis plan was edited" : undefined}>
                {nextTestSpec.estimate}
              </span>
            )}
          </span>
          <button type="button" className="direction-link" disabled={isHeld} onClick={() => onEditSpec(specId)} title={nextTestSpec.title}>
            Edit analysis plan
          </button>
        </>
      ) : nextTestSpec.status === "finished" ? (
        <button
          type="button"
          className="direction-link"
          onClick={() => (nextTestSpec.cardId === undefined ? onOpenJobs() : onOpenCard(nextTestSpec.cardId))}
          title={nextTestSpec.title}
        >
          Analysis finished
        </button>
      ) : (
        <button type="button" className="direction-link" onClick={onOpenJobs} title={nextTestSpec.title}>
          {nextTestSpec.status === "running" ? "Analysis running" : nextTestSpec.status === "failed" ? "Analysis failed" : "Analysis stopped"}
        </button>
      )}
    </div>
  );
  return (
    <div className="direction-parts">
      {!isCurrent && <p className="direction-earlier">Earlier direction, made {date}</p>}
      {parts === undefined ? (
        actions
      ) : (
        <dl>
          <dt>What the results show</dt>
          <dd>
            {parts.conclusion}
            {resultLink("Based on:", supports, supportsTitle)}
          </dd>
          <dt>What could change this</dt>
          <dd>
            {parts.limitation}
            {resultLink("See:", against, againstTitle)}
          </dd>
          <dt>What to do next</dt>
          <dd>
            {parts.nextTest}
            {actions}
          </dd>
        </dl>
      )}
    </div>
  );
}
