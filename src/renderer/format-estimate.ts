// The estimate of a spec as the Jobs dropdown shows it.

import type { EstimateRange } from "../shared/api.ts";

/** The estimate of a spec in a few words, such as "est. 10-30 min", "est. 1-2 h", "est. under 1 min" or "est. 10 min or more". */
export function formatEstimate({ fromMinutes, toMinutes }: EstimateRange): string {
  if (toMinutes === null) return `est. ${formatMinutes(Math.max(1, fromMinutes))} or more`;
  if (toMinutes < 1) return "est. under 1 min";
  if (fromMinutes === toMinutes) return `est. ${formatMinutes(toMinutes)}`;
  if (toMinutes < 60) {
    const low = formatNumber(Math.max(1, fromMinutes));
    const high = formatNumber(toMinutes);
    return low === high ? `est. ${high} min` : `est. ${low}-${high} min`;
  }
  if (fromMinutes >= 60) {
    const low = formatNumber(fromMinutes / 60);
    const high = formatNumber(toMinutes / 60);
    return low === high ? `est. ${high} h` : `est. ${low}-${high} h`;
  }
  return `est. ${formatMinutes(Math.max(1, fromMinutes))}-${formatMinutes(toMinutes)}`;
}

/** A time in minutes or, from one hour on, in hours, such as "45 min" or "1.5 h". */
function formatMinutes(minutes: number): string {
  return minutes < 60 ? `${formatNumber(minutes)} min` : `${formatNumber(minutes / 60)} h`;
}

/** A number with at most one decimal. */
function formatNumber(value: number): string {
  return String(Math.round(value * 10) / 10);
}
