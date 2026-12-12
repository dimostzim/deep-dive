import { FileText } from "lucide-react";
import type { DirectionCardInfo } from "../shared/api.ts";

/**
 * What a direction card shows below its card file: for a direction that a newer one replaced, the date it was made;
 * its conclusion, limitation and next test; and the button that opens the spec of the next test while that spec is in Jobs,
 * which waits while the card shown is an older version than the card on the board.
 */
export function DirectionParts({
  direction,
  nextTestSpecTitle,
  isHeld,
  onOpenSpec,
}: {
  direction: DirectionCardInfo;
  /** The title of the spec of the next test, while it is in Jobs. */
  nextTestSpecTitle: string | undefined;
  isHeld: boolean;
  onOpenSpec: (specId: string) => void;
}) {
  const { parts, nextTestSpec, date, isCurrent } = direction;
  return (
    <div className="direction-parts">
      {!isCurrent && <p className="direction-earlier">Earlier direction, made {date}</p>}
      {parts !== undefined && (
        <dl>
          <dt>Conclusion</dt>
          <dd>{parts.conclusion}</dd>
          <dt>Limitation</dt>
          <dd>{parts.limitation}</dd>
          <dt>Next test</dt>
          <dd>{parts.nextTest}</dd>
        </dl>
      )}
      {nextTestSpec !== undefined && nextTestSpecTitle !== undefined && (
        <button type="button" className="direction-spec" disabled={isHeld} onClick={() => onOpenSpec(nextTestSpec)} title={`Read the spec ${nextTestSpecTitle}`}>
          <FileText size={13} strokeWidth={1.85} aria-hidden="true" />
          <span>Spec in Jobs: {nextTestSpecTitle}</span>
        </button>
      )}
    </div>
  );
}
