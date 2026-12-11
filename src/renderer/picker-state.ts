// Pure state, hover-intent and viewport geometry helpers for the two-pane agent program & model picker.

import type { AgentModel } from "../agent-programs/agent-program.ts";
import type { AgentProgramChoice, AgentProgramReport, AgentProgramSetupPhase } from "../shared/api.ts";

export type ProviderStatusKind = "ready" | "not-installed" | "not-signed-in" | "unavailable";
export type RailOrientation = "vertical" | "horizontal";

export interface ProviderStatus {
  kind: ProviderStatusKind;
  label: string;
}

export interface Point {
  x: number;
  y: number;
}

export interface PaneRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** Matches `@media (max-width: 520px)` in `src/renderer/styles.css`. */
export const NARROW_LAYOUT_MEDIA_QUERY = "(max-width: 520px)";
export const HOVER_INTENT_DELAY_MS = 90;
export const AIM_GUARD_DELAY_MS = 180;
const AIM_CONE_SLOP_PX = 12;

export function isActiveSetupPhase(phase: AgentProgramSetupPhase): boolean {
  return phase === "running" || phase === "waiting-for-browser" || phase === "waiting-for-code" || phase === "verifying";
}

export function isSameChoice(a: AgentProgramChoice, b: AgentProgramChoice): boolean {
  return a.agentProgram === b.agentProgram && a.model === b.model && a.effort === b.effort;
}

/** Ends the text with a full stop, unless it already ends a sentence. */
export function endSentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** Classifies a provider's availability into a crisp status badge/dot kind and short label. */
export function classifyProviderStatus(report: AgentProgramReport): ProviderStatus {
  if (report.unavailableReason === null) return { kind: "ready", label: "Ready" };
  if (report.setupAction === "sign-in" || /^not signed in\b/i.test(report.unavailableReason)) {
    return { kind: "not-signed-in", label: "Not signed in" };
  }
  if (report.setupAction === "install" || /^not installed\b/i.test(report.unavailableReason)) {
    return { kind: "not-installed", label: "Not installed" };
  }
  return { kind: "unavailable", label: "Unavailable" };
}

/**
 * Resolves which provider is focused in the left rail: explicit focus if still present, else the active provider,
 * else the first ready provider, else the first provider that can be installed or signed in to, else the first provider.
 */
export function resolveFocusedProvider(
  reports: AgentProgramReport[] | undefined,
  focusedProvider: string | undefined,
  activeAgentProgram: string | undefined,
): string | undefined {
  if (reports === undefined || reports.length === 0) return undefined;
  if (focusedProvider !== undefined && reports.some((report) => report.name === focusedProvider)) return focusedProvider;
  if (activeAgentProgram !== undefined) {
    const active = reports.find((report) => report.name === activeAgentProgram);
    if (active !== undefined) return active.name;
  }
  return (
    reports.find((report) => report.unavailableReason === null)?.name ??
    reports.find((report) => report.setupAction !== null)?.name ??
    reports[0]?.name
  );
}

function defaultChoiceForReport(report: AgentProgramReport): AgentProgramChoice | undefined {
  const candidate: AgentProgramChoice = {
    agentProgram: report.name,
    model: report.defaultChoice.model,
    ...(report.defaultChoice.effort === undefined ? {} : { effort: report.defaultChoice.effort }),
  };
  if (findChoiceProblem(candidate, [report]) === undefined) return candidate;
  const firstModel = report.models[0];
  if (firstModel === undefined) return undefined;
  const effort = selectEffortForModel(undefined, report, firstModel);
  return {
    agentProgram: report.name,
    model: firstModel.name,
    ...(effort === undefined ? {} : { effort }),
  };
}

/**
 * Resolves the initial provider/model choice on the Home page:
 * - Preserves `savedChoice` when its provider is ready (or falls back to that provider's default if a saved model/effort was retired).
 * - Auto-selects only when a single agent program is configured total (e.g. `--fake-agent-program`) and ready.
 * - Otherwise returns `undefined` so the user picks a provider and model explicitly (never defaulting to Claude Code).
 */
export function resolveInitialHomeChoice(
  reports: AgentProgramReport[] | undefined,
  savedChoice: AgentProgramChoice | undefined,
): AgentProgramChoice | undefined {
  if (reports === undefined || reports.length === 0) return undefined;
  if (savedChoice !== undefined) {
    const savedReport = reports.find((report) => report.name === savedChoice.agentProgram);
    if (savedReport !== undefined && savedReport.unavailableReason === null) {
      if (findChoiceProblem(savedChoice, reports) === undefined) return savedChoice;
      return defaultChoiceForReport(savedReport);
    }
  }
  if (reports.length === 1) {
    const onlyReport = reports[0]!;
    if (onlyReport.unavailableReason === null) return defaultChoiceForReport(onlyReport);
  }
  return undefined;
}

/** The current effort level when the model offers it, else the agent program's default effort level, else its lowest. */
export function selectEffortForModel(
  currentEffort: string | undefined,
  report: AgentProgramReport,
  model: AgentModel,
): string | undefined {
  return [currentEffort, report.defaultChoice.effort].find((level) => level !== undefined && model.efforts.includes(level)) ?? model.efforts[0];
}

/** Returns false when client coordinates are unchanged (synthetic enter fired by a layout shift under a stationary pointer). */
export function hasPointerMoved(previous: Point | null, current: Point): boolean {
  return previous === null || previous.x !== current.x || previous.y !== current.y;
}

/**
 * Returns true when moving from `previous` to `current` aims into the triangle toward the active panel,
 * so a diagonal drag from a rail tab into its right (or lower) pane does not accidentally switch providers en route.
 */
export function isPointerAimingAtPane(
  previous: Point,
  current: Point,
  paneRect: PaneRect,
  orientation: RailOrientation,
): boolean {
  if (orientation === "vertical") {
    if (current.x <= previous.x || previous.x >= paneRect.left) return false;
    const dxToPane = paneRect.left - previous.x;
    const minSlope = (paneRect.top - AIM_CONE_SLOP_PX - previous.y) / dxToPane;
    const maxSlope = (paneRect.bottom + AIM_CONE_SLOP_PX - previous.y) / dxToPane;
    const moveSlope = (current.y - previous.y) / (current.x - previous.x);
    return moveSlope >= minSlope && moveSlope <= maxSlope;
  }
  if (current.y <= previous.y || previous.y >= paneRect.top) return false;
  const dyToPane = paneRect.top - previous.y;
  const minSlope = (paneRect.left - AIM_CONE_SLOP_PX - previous.x) / dyToPane;
  const maxSlope = (paneRect.right + AIM_CONE_SLOP_PX - previous.x) / dyToPane;
  const moveSlope = (current.x - previous.x) / (current.y - previous.y);
  return moveSlope >= minSlope && moveSlope <= maxSlope;
}

/**
 * Horizontal `left` offset (px, relative to the `.picker` anchor) that keeps the popover within
 * `[margin, viewportWidth - margin]` so it never clips off the right or left edge at any viewport width.
 */
export function computePopoverShiftX(anchorLeft: number, popoverWidth: number, viewportWidth: number, margin = 16): number {
  let shiftX = 0;
  const maxRight = viewportWidth - margin;
  if (anchorLeft + popoverWidth > maxRight) shiftX = maxRight - (anchorLeft + popoverWidth);
  if (anchorLeft + shiftX < margin) shiftX = margin - anchorLeft;
  return Math.round(shiftX);
}

export type PopoverSide = "above" | "below";

/**
 * Which side of the anchor the popover opens on, and its maximum height (px) there: the preferred side when the
 * popover's full height (capped) fits between the anchor and the top bar or the window's bottom edge, else the other
 * side when it fits there, else the side with more room.
 */
export function placePopoverVertically(
  anchorTop: number,
  anchorBottom: number,
  viewportHeight: number,
  popoverHeight: number,
  preferredSide: PopoverSide,
  topClearance = 52,
  gap = 8,
  bottomMargin = 16,
  cap = 440,
): { side: PopoverSide; maxHeight: number } {
  const room: Record<PopoverSide, number> = {
    above: anchorTop - gap - topClearance,
    below: viewportHeight - anchorBottom - gap - bottomMargin,
  };
  const otherSide: PopoverSide = preferredSide === "above" ? "below" : "above";
  const neededHeight = Math.min(popoverHeight, cap);
  const side =
    room[preferredSide] >= neededHeight
      ? preferredSide
      : room[otherSide] >= neededHeight || room[otherSide] > room[preferredSide]
        ? otherSide
        : preferredSide;
  return { side, maxHeight: Math.max(120, Math.min(cap, Math.floor(room[side]))) };
}

/** "Agent program · model · effort level", with the model's own name once the list is read. */
export function describeChoice(choice: AgentProgramChoice, reports: AgentProgramReport[] | undefined): string {
  const model = reports?.find((report) => report.name === choice.agentProgram)?.models.find((candidate) => candidate.name === choice.model);
  return [choice.agentProgram, model?.displayName ?? choice.model, choice.effort].filter((part) => part !== undefined).join(" · ");
}

/** Why a run cannot start with the choice, as the run controller checks it; undefined until the list is read, or when it can. */
export function findChoiceProblem(choice: AgentProgramChoice, reports: AgentProgramReport[] | undefined): string | undefined {
  if (reports === undefined) return undefined;
  const report = reports.find((candidate) => candidate.name === choice.agentProgram);
  if (report === undefined) return `this app does not run the agent program ${choice.agentProgram}`;
  if (report.unavailableReason !== null) return `${report.name} is unavailable: ${report.unavailableReason}`;
  const model = report.models.find((candidate) => candidate.name === choice.model);
  if (model === undefined) return `${report.name} does not offer the model ${choice.model}`;
  if (choice.effort === undefined && model.efforts.length > 0) return `${model.displayName} needs an effort level`;
  if (choice.effort !== undefined && !model.efforts.includes(choice.effort)) return `${model.displayName} does not offer the effort level ${choice.effort}`;
  return undefined;
}
