// Plain-language persisted briefing builder and atomic briefing.json store for Deep Dive v2.

import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { classifyLiveClaimBucket } from "./claim-buckets.ts";
import {
  classifyRetiredKind,
  formatStopReasonPlain,
  getEffectiveNeedsData,
  hasOpenDirectionBrief,
  hasSupportingPassageEvidence,
  isHypothesisClaim,
  stripClaimProsePrefix,
} from "./draft-renderer.ts";
import { formatTextWithLiveValues } from "./live-values.ts";
import { resolveSafeProjectPath } from "./store.ts";
import type {
  BriefingDiff,
  CheckRole,
  DraftProject,
  EvaluatedClaim,
  EvaluatedProject,
  PersistedBriefing,
  TrackedChange,
  TrackedChangeKind,
} from "./types.ts";

export const BRIEFING_FILE = "briefing.json";

export interface BuildPersistedBriefingMeta {
  runId?: string;
  mode: "guided" | "full-auto" | "single-run";
  generatedAt?: string;
  stopReason?: string;
  runsCompleted?: number;
  elapsedMs?: number;
  undoAvailable?: boolean;
  snapshotId?: string;
  runLabel?: string;
}

export interface FormatCompactRunSummaryMeta {
  mode?: "guided" | "full-auto" | "single-run";
  elapsedMs?: number;
  stopReason?: string;
  runLabel?: string;
}

const STOP_REASON_LABELS: Readonly<Record<string, string>> = {
  "one-supported-survivor": "one hypothesis held up while rival explanations were ruled out",
  "none-survived": "none of the competing hypotheses held up against the data",
  "not-separable": "the available data could not separate the remaining competing hypotheses",
  "data-insufficient": "the available data cannot decide between all remaining explanations yet",
  "papers-synthesized": "the papers were compared and synthesized",
  "awaiting-user-review": "new updates need your decision",
  "run-budget-reached": "the run limit was reached",
  "time-budget-reached": "the time limit was reached",
  "provider-quota-exhausted": "paused because the model usage limit was reached",
  "stopped-by-user": "stopped at your request",
  "no-further-actions": "all planned checks finished",
  completed: "the analysis pass finished",
  "teardown-failed": "stopped after a run cleanup issue",
};

const VALID_MODES: ReadonlySet<string> = new Set(["guided", "full-auto", "single-run"]);

const VALID_CHANGE_KINDS: ReadonlySet<string> = new Set<TrackedChangeKind>([
  "add-claim",
  "reword-claim",
  "retire-claim",
  "remove-evidence",
  "reclassify-evidence",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isErrnoWithCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function clipText(text: string, maxLen: number): string {
  const clean = collapseWhitespace(text);
  if (clean.length <= maxLen) return clean;
  const sliced = clean.slice(0, Math.max(1, maxLen - 1));
  const lastSpace = sliced.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(maxLen * 0.6) ? sliced.slice(0, lastSpace) : sliced;
  return `${cut.replace(/[,;:\-–—\s]+$/, "")}…`;
}

function stripTrailingPunctuation(text: string): string {
  return text.replace(/[.!?]+$/, "").trim();
}

function ensureSentence(text: string): string {
  const clean = collapseWhitespace(text);
  if (clean.length === 0) return "";
  return /[.!?…]$/.test(clean) ? clean : `${clean}.`;
}

function stripCandidatePrefix(text: string): string {
  return stripClaimProsePrefix(text).trim();
}

function plainRoleLabel(role: CheckRole | undefined): string {
  switch (role) {
    case "primary":
      return "main evidence";
    case "replication":
      return "independent repeat";
    case "control":
      return "control test";
    case "break-it":
      return "robustness test";
    case "context":
      return "background note";
    default:
      return "supporting check";
  }
}

/**
 * Translates any internal stop-reason slug into plain scientific English.
 */
export function translateStopReason(stopReason: string | undefined): string {
  if (!stopReason || stopReason.trim().length === 0) {
    return "the analysis pass finished";
  }
  const trimmed = stopReason.trim();
  if (Object.hasOwn(STOP_REASON_LABELS, trimmed)) {
    return STOP_REASON_LABELS[trimmed]!;
  }
  const plain = formatStopReasonPlain(trimmed);
  if (plain !== undefined && plain.length > 0) {
    const withoutPeriod = stripTrailingPunctuation(plain);
    return withoutPeriod.charAt(0).toLowerCase() + withoutPeriod.slice(1);
  }
  return trimmed.replace(/[-_]+/g, " ");
}

function collectStaleCheckIds(project: DraftProject, evaluated?: EvaluatedProject): Set<string> {
  const stale = new Set<string>();
  if (evaluated !== undefined) {
    for (const [checkId, freshness] of Object.entries(evaluated.checkFreshness)) {
      if (freshness.isStale) stale.add(checkId);
    }
  }
  for (const check of Object.values(project.checks)) {
    if (check.verdict === "stale") stale.add(check.id);
  }
  return stale;
}

/**
 * Lightly cleans scientist/claim prose, check summaries, and needsData notes WITHOUT rewriting
 * hyphenated scientific terms (e.g. "dose-response", "claim-level") or scientific notation
 * (e.g. "K = 3 clusters"), resolving live {{check:metric:fmt}} placeholders against checks.
 */
function cleanScientificProse(
  raw: string,
  project?: DraftProject,
  staleCheckIds?: ReadonlySet<string>,
): string {
  let text = stripCandidatePrefix(raw);
  text = text.replace(/\[(?:MISSING|STALE):\s*\{\{[^}\]]*(?:\}\})?\]/g, "[value unavailable]");
  if (project !== undefined) {
    text = formatTextWithLiveValues(text, project.checks, { staleCheckIds }).renderedText;
  } else {
    text = text.replace(/\{\{[^}]*\}\}/g, "[value unavailable]");
  }
  text = text
    .replace(/\[(?:MISSING|STALE):\s*\{\{[^}\]]*(?:\}\})?\]/g, "[value unavailable]")
    .replace(/\{\{[^}]*\}\}/g, "[value unavailable]")
    .replace(/\{\{[^\s]*$/g, "[value unavailable]");
  return collapseWhitespace(text);
}

/**
 * Scrubs engine-generated strings (tracked-change reasons, run labels, check metadata)
 * of known stop-reason slugs, parenthetical K-cluster counters, live placeholders, and explicit
 * internal Deep Dive IDs that exist in the project (never arbitrary hyphenated prose words).
 */
function sanitizeEngineText(
  raw: string,
  project: DraftProject,
  extraIds?: readonly string[],
  staleCheckIds?: ReadonlySet<string>,
): string {
  let text = cleanScientificProse(raw, project, staleCheckIds);

  // Replace known hyphenated stop-reason slugs.
  for (const [slug, phrase] of Object.entries(STOP_REASON_LABELS)) {
    if (slug.includes("-")) {
      text = text.replace(new RegExp(`\\b${escapeRegExp(slug)}\\b`, "gi"), phrase);
    }
  }

  // Strip parenthetical K-cluster notation like "(K = 1)" or transitions "K: 1 -> 2",
  // while preserving scientific text like "K = 3 clusters".
  text = text
    .replace(/\(\s*K\s*[:=]\s*\d+(?:\s*(?:->|→)\s*\d+)?(?:\s*,\s*([^)]+))?\)/g, (_m, rest?: string) =>
      rest && rest.trim().length > 0 ? `(${rest.trim()})` : "",
    )
    .replace(/\bK\s*:\s*\d+\s*(?:->|→)\s*\d+\b/g, "independent evidence count updated");

  // Only replace IDs that match explicit internal Deep Dive ID prefixes AND belong to this project.
  const internalPrefix = /^(?:claim|chk|chg|breakit|grp|expl)-[a-z0-9-]+$/i;
  const idSet = new Set<string>();
  const maybeAdd = (id: string | undefined) => {
    if (id !== undefined && internalPrefix.test(id)) {
      idSet.add(id);
    }
  };
  for (const id of extraIds ?? []) maybeAdd(id);
  for (const claim of project.claims) {
    maybeAdd(claim.id);
    maybeAdd(claim.competingGroupId);
  }
  for (const checkId of Object.keys(project.checks)) maybeAdd(checkId);
  for (const change of project.trackedChanges) {
    maybeAdd(change.id);
    maybeAdd(change.claimId);
    maybeAdd(change.targetCheckId);
    maybeAdd(change.proposedCompetingGroupId);
  }

  const orderedIds = Array.from(idSet).sort((a, b) => b.length - a.length);
  for (const id of orderedIds) {
    const escaped = escapeRegExp(id);
    text = text.replace(new RegExp(`\\bclaim\\s+["'\`]?${escaped}["'\`]?`, "gi"), "this finding");
    text = text.replace(new RegExp(`\\bcheck\\s+["'\`]?${escaped}["'\`]?`, "gi"), "this check");
    text = text.replace(new RegExp(`\\bgroup\\s+["'\`]?${escaped}["'\`]?`, "gi"), "this set of explanations");
    text = text.replace(new RegExp(`["'\`]?\\b${escaped}\\b["'\`]?`, "g"), "this item");
  }

  text = text
    .replace(/\s+([,.;:!?])/g, "$1")
    .replace(/\(\s*\)/g, "");

  return collapseWhitespace(text);
}

function findFigureCheckId(claim: EvaluatedClaim, project: DraftProject): string | undefined {
  const orderedIds = [
    ...claim.supportingCheckIds,
    ...claim.claim.evidence.map((e) => e.checkId),
  ];
  const seen = new Set<string>();
  for (const checkId of orderedIds) {
    if (seen.has(checkId)) continue;
    seen.add(checkId);
    const check = Object.hasOwn(project.checks, checkId) ? project.checks[checkId] : undefined;
    if (!check) continue;
    if (check.kind === "data" && check.result?.figurePath) {
      return check.id;
    }
    if (check.kind === "passage" && check.passage?.cropPath) {
      return check.id;
    }
  }
  return undefined;
}

function findNeedsDataNote(
  claim: EvaluatedClaim,
  project: DraftProject,
  staleCheckIds?: ReadonlySet<string>,
): string | undefined {
  const effective = getEffectiveNeedsData(claim, project.checks);
  return effective !== undefined ? cleanScientificProse(effective, project, staleCheckIds) : undefined;
}

function findRuledOutReason(
  claim: EvaluatedClaim,
  project: DraftProject,
  staleCheckIds?: ReadonlySet<string>,
): string {
  if (typeof claim.claim.retiredReason === "string" && claim.claim.retiredReason.trim().length > 0) {
    return clipText(sanitizeEngineText(claim.claim.retiredReason, project, undefined, staleCheckIds), 200);
  }
  for (const checkId of claim.contradictingCheckIds) {
    const check = Object.hasOwn(project.checks, checkId) ? project.checks[checkId] : undefined;
    const raw = check?.result?.summary || check?.summary;
    if (raw && raw.trim().length > 0) {
      return clipText(sanitizeEngineText(raw, project, undefined, staleCheckIds), 200);
    }
  }
  return "Contradicted by the data checks.";
}

function countSupportingDataChecks(claim: EvaluatedClaim, project: DraftProject): number {
  let count = 0;
  for (const id of claim.supportingCheckIds) {
    const check = Object.hasOwn(project.checks, id) ? project.checks[id] : undefined;
    if (check?.kind === "data") count += 1;
  }
  return count;
}

function getEffectiveMeasuredDataK(claim: EvaluatedClaim, project: DraftProject): number {
  if (claim.measuredDataK !== undefined) {
    return claim.measuredDataK;
  }
  const dataCount = countSupportingDataChecks(claim, project);
  if (dataCount === 0) return 0;
  return Math.min(claim.predicates.K, dataCount);
}

function hasValidSupportingPassage(claim: EvaluatedClaim, evaluated: EvaluatedProject): boolean {
  if (claim.supportingPassageCheckIds !== undefined && claim.supportingPassageCheckIds.length > 0) {
    return true;
  }
  for (const id of claim.supportingCheckIds) {
    const check = Object.hasOwn(evaluated.project.checks, id) ? evaluated.project.checks[id] : undefined;
    if (check?.kind === "passage") return true;
  }
  return false;
}

function hasPassingBreakIt(claim: EvaluatedClaim, evaluated: EvaluatedProject): boolean {
  for (const link of claim.claim.evidence) {
    if (link.role !== "break-it") continue;
    const check = Object.hasOwn(evaluated.project.checks, link.checkId)
      ? evaluated.project.checks[link.checkId]
      : undefined;
    if (!check) continue;
    if (check.verdict !== "supports") continue;
    const freshness = evaluated.checkFreshness[check.id];
    if (freshness?.isStale) continue;
    return true;
  }
  return false;
}

function changePriority(change: TrackedChange, claimsById: ReadonlyMap<string, EvaluatedClaim>): number {
  if (change.kind === "remove-evidence" || change.kind === "reclassify-evidence") {
    return 1;
  }
  const target = claimsById.get(change.claimId);
  if (change.kind === "reword-claim" || change.kind === "retire-claim") {
    // Scientist-confirmed claims get higher review priority than unreviewed ones.
    return target && target.claim.reviewState === undefined ? 2 : 3;
  }
  return 4;
}

function formatDecisionSummary(
  change: TrackedChange,
  claimsById: ReadonlyMap<string, EvaluatedClaim>,
  project: DraftProject,
  staleCheckIds?: ReadonlySet<string>,
): string {
  const targetClaim = claimsById.get(change.claimId);
  const targetProse = targetClaim
    ? clipText(cleanScientificProse(targetClaim.renderedText, project, staleCheckIds), 110)
    : "existing finding";
  const targetCheck =
    change.targetCheckId !== undefined && Object.hasOwn(project.checks, change.targetCheckId)
      ? project.checks[change.targetCheckId]
      : undefined;
  const checkTitle = targetCheck
    ? clipText(cleanScientificProse(targetCheck.title, project, staleCheckIds), 80)
    : "an analysis check";

  switch (change.kind) {
    case "add-claim":
      return `Add finding: ${clipText(cleanScientificProse(change.proposedText ?? "", project, staleCheckIds), 120)}`;
    case "reword-claim":
      return `Revise wording to: ${clipText(cleanScientificProse(change.proposedText ?? "", project, staleCheckIds), 120)}`;
    case "retire-claim":
      return `Retire finding: ${targetProse}`;
    case "remove-evidence":
      return `Detach "${checkTitle}" from "${targetProse}"`;
    case "reclassify-evidence":
      return `Reclassify "${checkTitle}" as ${plainRoleLabel(change.proposedRole)}`;
  }
}

function formatDurationCompact(elapsedMs: number | undefined): string | undefined {
  if (elapsedMs === undefined || !Number.isFinite(elapsedMs) || elapsedMs < 0) return undefined;
  const seconds = Math.round(elapsedMs / 1000);
  if (seconds < 60) return `${Math.max(1, seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  const remSeconds = seconds % 60;
  return remSeconds > 0 ? `${minutes}m ${remSeconds}s` : `${minutes}m`;
}

function formatDurationWords(elapsedMs: number | undefined): string | undefined {
  if (elapsedMs === undefined || !Number.isFinite(elapsedMs) || elapsedMs < 0) return undefined;
  const seconds = Math.round(elapsedMs / 1000);
  if (seconds < 60) return `${Math.max(1, seconds)}s`;
  const minutes = Math.round(seconds / 60);
  return `${minutes} min`;
}

/**
 * Formats a compact, placeholder-free single-line summary of the latest run for workspace headers.
 */
export function formatCompactRunSummary(
  project: DraftProject,
  evaluated: EvaluatedProject,
  diff: BriefingDiff,
  meta?: FormatCompactRunSummaryMeta,
): string {
  const staleCheckIds = collectStaleCheckIds(project, evaluated);
  const liveClaims = evaluated.claims.filter((c) => c.claim.retiredAt === undefined);

  let heldCount = 0;
  let reportedCount = 0;
  let fragileCount = 0;
  let ruledOutCount = 0;
  let papersDisagreeCount = 0;
  let needsRerunCount = 0;
  let needsConfirmationCount = 0;
  let inconclusiveCount = 0;
  let needsDataCount = 0;
  let untestedCount = 0;

  for (const claim of liveClaims) {
    const bucket = classifyLiveClaimBucket(claim, project, evaluated.checkFreshness);
    switch (bucket) {
      case "replicated":
      case "supported":
        heldCount += 1;
        break;
      case "reported":
        reportedCount += 1;
        break;
      case "fragile":
        fragileCount += 1;
        break;
      case "rejected":
        ruledOutCount += 1;
        break;
      case "papersDisagree":
        papersDisagreeCount += 1;
        break;
      case "needsRerun":
        needsRerunCount += 1;
        break;
      case "needsConfirmation":
        needsConfirmationCount += 1;
        break;
      case "inconclusive":
        inconclusiveCount += 1;
        break;
      case "needsData":
        needsDataCount += 1;
        break;
      case "untested":
        untestedCount += 1;
        break;
    }
  }

  const liveClaimsById = new Map(liveClaims.map((c) => [c.claim.id, c]));
  const newlyAddedTransitions = diff.statusTransitions.filter(
    (tr) => tr.beforeStatus === undefined && tr.afterStatus !== undefined,
  );
  const newlyAddedClaimCount = newlyAddedTransitions.length;
  let addedFindings = 0;
  let addedHypothesesWithoutNeedsData = 0;
  for (const tr of newlyAddedTransitions) {
    const added = liveClaimsById.get(tr.claimId);
    if (added === undefined) continue;
    if (isHypothesisClaim(added, project.checks, evaluated.checkFreshness)) {
      if (getEffectiveNeedsData(added, project.checks) === undefined) {
        addedHypothesesWithoutNeedsData += 1;
      }
    } else {
      addedFindings += 1;
    }
  }
  const failedNewChecks = diff.addedCheckIds.filter((checkId) => {
    const check = Object.hasOwn(project.checks, checkId) ? project.checks[checkId] : undefined;
    return check?.verdict === "failed";
  }).length;
  const totalFailedChecks = Object.values(project.checks).filter((c) => c.verdict === "failed").length;

  const isAutopilot = meta?.mode === "full-auto" || meta?.mode === "guided";
  if (isAutopilot) {
    const duration = formatDurationWords(meta?.elapsedMs ?? diff.elapsedMs);
    const prefix = duration !== undefined ? `Full Auto ${duration}` : "Full Auto";
    const parts: string[] = [];
    if (heldCount > 0) parts.push(`${heldCount} supported`);
    if (reportedCount > 0) parts.push(`${reportedCount} reported`);
    if (fragileCount > 0) parts.push(`${fragileCount} fragile`);
    if (papersDisagreeCount > 0) parts.push(`${papersDisagreeCount} papers disagree`);
    if (inconclusiveCount > 0) parts.push(`${inconclusiveCount} inconclusive`);
    if (ruledOutCount > 0) parts.push(`${ruledOutCount} rejected`);
    if (needsRerunCount > 0) parts.push(`${needsRerunCount} ${needsRerunCount === 1 ? "needs" : "need"} rerun`);
    if (needsConfirmationCount > 0) {
      parts.push(`${needsConfirmationCount} ${needsConfirmationCount === 1 ? "needs" : "need"} confirmation`);
    }
    if (needsDataCount > 0) parts.push(`${needsDataCount} ${needsDataCount === 1 ? "needs" : "need"} data`);
    if (parts.length === 0 && untestedCount > 0) parts.push(`${untestedCount} untested`);
    if (parts.length > 0) {
      return cleanScientificProse(`${prefix}: ${parts.join(", ")}`, project, staleCheckIds);
    }
    if (hasOpenDirectionBrief(project)) {
      return `${prefix}: waiting to confirm research direction`;
    }
    if (project.question.trim().length === 0 && (project.suggestedQuestions?.length ?? 0) > 0) {
      const n = project.suggestedQuestions!.length;
      return `${prefix}: ${n} suggested ${n === 1 ? "question" : "questions"} ready`;
    }
    const stopPlain = translateStopReason(meta?.stopReason ?? diff.stopReason);
    return cleanScientificProse(`${prefix}: ${stopPlain}`, project, staleCheckIds);
  }

  if (hasOpenDirectionBrief(project)) {
    return "Ready to align your research direction";
  }

  if (
    project.question.trim().length === 0 &&
    liveClaims.length === 0 &&
    (project.suggestedQuestions?.length ?? 0) > 0
  ) {
    const n = project.suggestedQuestions!.length;
    return `${n} suggested ${n === 1 ? "question" : "questions"} ready to explore`;
  }

  if (newlyAddedClaimCount > 0) {
    const parts: string[] = [];
    if (addedFindings > 0) {
      parts.push(`Added ${addedFindings} ${addedFindings === 1 ? "finding" : "findings"}`);
    }
    if (addedHypothesesWithoutNeedsData > 0) {
      parts.push(
        `${addedFindings > 0 ? "" : "Added "}${addedHypothesesWithoutNeedsData} ${addedHypothesesWithoutNeedsData === 1 ? "hypothesis" : "hypotheses"}`,
      );
    }
    if (needsDataCount > 0) {
      parts.push(`${needsDataCount} ${needsDataCount === 1 ? "hypothesis needs" : "hypotheses need"} data`);
    }
    if (fragileCount > 0) {
      parts.push(`${fragileCount} fragile`);
    }
    if (inconclusiveCount > 0) {
      parts.push(`${inconclusiveCount} inconclusive`);
    }
    if (parts.length > 0) {
      return cleanScientificProse(parts.join(", "), project, staleCheckIds);
    }
  }

  const stateParts: string[] = [];
  if (heldCount > 0) stateParts.push(`${heldCount} ${heldCount === 1 ? "finding" : "findings"} supported`);
  if (reportedCount > 0) stateParts.push(`${reportedCount} reported`);
  if (fragileCount > 0) stateParts.push(`${fragileCount} fragile`);
  if (papersDisagreeCount > 0) stateParts.push(`${papersDisagreeCount} papers disagree`);
  if (inconclusiveCount > 0) stateParts.push(`${inconclusiveCount} inconclusive`);
  if (ruledOutCount > 0) stateParts.push(`${ruledOutCount} rejected`);
  if (needsRerunCount > 0) stateParts.push(`${needsRerunCount} ${needsRerunCount === 1 ? "needs" : "need"} rerun`);
  if (needsConfirmationCount > 0) {
    stateParts.push(`${needsConfirmationCount} ${needsConfirmationCount === 1 ? "needs" : "need"} confirmation`);
  }
  if (needsDataCount > 0) {
    stateParts.push(`${needsDataCount} ${needsDataCount === 1 ? "hypothesis needs" : "hypotheses need"} data`);
  }
  if (stateParts.length > 0) {
    return cleanScientificProse(stateParts.join(", "), project, staleCheckIds);
  }

  const failCount = failedNewChecks > 0 ? failedNewChecks : totalFailedChecks;
  if (failCount > 0) {
    return `${failCount} ${failCount === 1 ? "analysis" : "analyses"} failed — inspect details`;
  }

  if (diff.addedCheckIds.length > 0) {
    const n = diff.addedCheckIds.length;
    return `Added ${n} ${n === 1 ? "check" : "checks"}`;
  }

  if (typeof project.answerSummary === "string" && project.answerSummary.trim().length > 0) {
    return clipText(cleanScientificProse(project.answerSummary, project, staleCheckIds), 120);
  }

  return "Analysis finished";
}

/**
 * Builds a plain-language persisted briefing summarizing what held up, what was ruled out,
 * what cannot be decided yet, and up to 3 top decisions for the scientist.
 */
export function buildPersistedBriefing(
  before: EvaluatedProject,
  after: EvaluatedProject,
  diff: BriefingDiff,
  meta: BuildPersistedBriefingMeta,
): PersistedBriefing {
  const project = after.project;
  const staleCheckIds = collectStaleCheckIds(project, after);
  const beforeIds = [
    ...before.claims.map((c) => c.claim.id),
    ...Object.keys(before.project.checks),
  ];
  const claimsById = new Map<string, EvaluatedClaim>(after.claims.map((c) => [c.claim.id, c]));

  const whatHeld: PersistedBriefing["whatHeld"] = [];
  const whatRuledOut: PersistedBriefing["whatRuledOut"] = [];
  const whatCannotBeDecided: PersistedBriefing["whatCannotBeDecided"] = [];

  const heldCandidates: EvaluatedClaim[] = [];
  for (const claim of after.claims) {
    const isRetired = claim.claim.retiredAt !== undefined;
    if (isRetired) {
      // Only scientifically refuted retirements belong in whatRuledOut; administrative
      // dismissals and source removals (including legacy retiredReason strings) are excluded.
      if (classifyRetiredKind(claim.claim, claim.predicates) === "contradicted") {
        whatRuledOut.push({
          claimId: claim.claim.id,
          summary: clipText(cleanScientificProse(claim.renderedText, project, staleCheckIds), 160),
          reason: ensureSentence(findRuledOutReason(claim, project, staleCheckIds)),
        });
      }
      continue;
    }
    if (claim.primaryStatus === "contradicted") {
      whatRuledOut.push({
        claimId: claim.claim.id,
        summary: clipText(cleanScientificProse(claim.renderedText, project, staleCheckIds), 160),
        reason: ensureSentence(findRuledOutReason(claim, project, staleCheckIds)),
      });
      continue;
    }

    const needsData = findNeedsDataNote(claim, project, staleCheckIds);
    if (
      needsData !== undefined ||
      claim.primaryStatus === "fragile" ||
      claim.primaryStatus === "untested" ||
      claim.primaryStatus === "stale"
    ) {
      const baseText = stripTrailingPunctuation(
        clipText(cleanScientificProse(claim.renderedText, project, staleCheckIds), 140),
      );
      let detail: string;
      if (claim.primaryStatus === "fragile") {
        const firstBreakIt = claim.breakItSummaries[0];
        detail = firstBreakIt
          ? `Fragile under robustness checks: ${clipText(cleanScientificProse(firstBreakIt, project, staleCheckIds), 120)}`
          : "Fragile under robustness checks";
      } else if (claim.primaryStatus === "stale") {
        detail =
          classifyLiveClaimBucket(claim, project, after.checkFreshness) === "needsConfirmation"
            ? "Claim wording changed after evidence ran; confirm wording matches current evidence"
            : "Needs a fresh rerun because inputs or settings changed";
      } else if (claim.hasPapersDisagree === true) {
        detail = "Linked papers report conflicting results";
      } else if (needsData !== undefined) {
        detail = `Needs additional data: ${clipText(needsData, 140)}`;
      } else if (hasSupportingPassageEvidence(claim, project.checks, after.checkFreshness)) {
        detail = "Reported in linked papers; not yet tested against raw data";
      } else if (!isHypothesisClaim(claim, project.checks, after.checkFreshness)) {
        detail = claim.predicates.F
          ? "Fragile under robustness checks"
          : "Completed checks did not establish a clear direction";
      } else {
        detail = "Not yet tested by a decisive data check";
      }
      whatCannotBeDecided.push({
        claimId: claim.claim.id,
        summary: ensureSentence(cleanScientificProse(`${baseText} — ${detail}`, project, staleCheckIds)),
        ...(needsData !== undefined ? { needsData } : {}),
      });
      continue;
    }

    if (claim.primaryStatus === "replicated" || claim.primaryStatus === "observed") {
      heldCandidates.push(claim);
    }
  }

  heldCandidates.sort((a, b) => {
    const aMeasuredK = getEffectiveMeasuredDataK(a, project);
    const bMeasuredK = getEffectiveMeasuredDataK(b, project);
    const aRep = a.primaryStatus === "replicated" && aMeasuredK >= 2 ? 1 : 0;
    const bRep = b.primaryStatus === "replicated" && bMeasuredK >= 2 ? 1 : 0;
    if (bRep !== aRep) return bRep - aRep;
    if (bMeasuredK !== aMeasuredK) return bMeasuredK - aMeasuredK;
    return b.predicates.K - a.predicates.K;
  });

  for (const claim of heldCandidates) {
    const baseText = stripTrailingPunctuation(
      clipText(cleanScientificProse(claim.renderedText, project, staleCheckIds), 150),
    );
    const figureCheckId = findFigureCheckId(claim, project);
    const supportingDataCount = countSupportingDataChecks(claim, project);
    const measuredK = getEffectiveMeasuredDataK(claim, project);
    const hasPaperSupport = hasValidSupportingPassage(claim, after);
    let backingNote: string;
    if (supportingDataCount === 0 && hasPaperSupport) {
      backingNote = "Reported in linked papers; not yet tested against raw data";
    } else if (claim.primaryStatus === "replicated" && measuredK >= 2) {
      backingNote = `Repeated across ${measuredK} independent datasets and passed robustness checks`;
    } else if (supportingDataCount > 0 && measuredK < 2 && hasPaperSupport) {
      backingNote =
        "Supported in the current data (with supporting paper); not yet repeated in an independent dataset";
    } else if (hasPassingBreakIt(claim, after)) {
      backingNote = "Supported in the current data and passed robustness checks";
    } else {
      backingNote = "Seen in the current data; not yet repeated in independent data";
    }
    whatHeld.push({
      claimId: claim.claim.id,
      summary: ensureSentence(cleanScientificProse(`${baseText} (${backingNote})`, project, staleCheckIds)),
      ...(figureCheckId !== undefined ? { figureCheckId } : {}),
    });
  }

  // Up to 3 highest-priority pending changes, excluding redundant retire-claim proposals for already-contradicted claims.
  const filteredPending = after.pendingChanges.filter((change) => {
    if (change.kind !== "retire-claim") return true;
    const target = claimsById.get(change.claimId);
    if (!target) return false;
    return target.primaryStatus !== "contradicted" && target.claim.retiredAt === undefined;
  });

  const sortedPending = [...filteredPending].sort((a, b) => {
    const prioCmp = changePriority(a, claimsById) - changePriority(b, claimsById);
    if (prioCmp !== 0) return prioCmp;
    return a.createdAt.localeCompare(b.createdAt);
  });

  const decisionsForUser: PersistedBriefing["decisionsForUser"] = sortedPending.slice(0, 3).map((change) => ({
    changeId: change.id,
    kind: change.kind,
    summary: formatDecisionSummary(change, claimsById, project, staleCheckIds),
    reason: ensureSentence(clipText(sanitizeEngineText(change.reason, project, beforeIds, staleCheckIds), 160)),
  }));

  const effectiveStopReason = meta.stopReason ?? diff.stopReason;
  const plainStop = translateStopReason(effectiveStopReason);
  const liveClaimCount = after.claims.filter((c) => c.claim.retiredAt === undefined).length;
  const failedChecksCount = diff.addedCheckIds.filter((checkId) => {
    const check = Object.hasOwn(project.checks, checkId) ? project.checks[checkId] : undefined;
    return check?.verdict === "failed";
  }).length || Object.values(project.checks).filter((c) => c.verdict === "failed").length;

  // Build crisp, genuinely scientific one-sentence answer.
  let oneSentenceAnswer: string;
  if (hasOpenDirectionBrief(project)) {
    oneSentenceAnswer = "Ready to align your research direction before starting.";
  } else if (typeof project.answerSummary === "string" && project.answerSummary.trim().length > 0) {
    oneSentenceAnswer = ensureSentence(cleanScientificProse(project.answerSummary, project, staleCheckIds));
  } else if (
    project.question.trim().length === 0 &&
    liveClaimCount === 0 &&
    (project.suggestedQuestions?.length ?? 0) > 0
  ) {
    const n = project.suggestedQuestions!.length;
    oneSentenceAnswer = `${n} suggested ${n === 1 ? "question" : "questions"} ready to explore.`;
  } else if (effectiveStopReason === "data-insufficient" && whatCannotBeDecided.length > 0) {
    const missing = whatCannotBeDecided.find((item) => item.needsData !== undefined)?.needsData;
    if (whatHeld.length > 0) {
      const lead = stripTrailingPunctuation(
        clipText(cleanScientificProse(heldCandidates[0]!.renderedText, project, staleCheckIds), 100),
      );
      oneSentenceAnswer = ensureSentence(
        missing
          ? `${lead}, but remaining explanations cannot be separated without more data (${clipText(missing, 90)})`
          : `${lead}, but available data cannot decide all remaining explanations yet`,
      );
    } else {
      oneSentenceAnswer = ensureSentence(
        missing
          ? `Available data cannot decide the question yet because additional measurements are needed (${clipText(missing, 100)})`
          : "Available data cannot decide between the competing explanations yet",
      );
    }
  } else if (whatHeld.length > 0) {
    const lead = stripTrailingPunctuation(
      clipText(cleanScientificProse(heldCandidates[0]!.renderedText, project, staleCheckIds), 120),
    );
    const extras: string[] = [];
    if (whatRuledOut.length > 0) {
      extras.push(
        `${whatRuledOut.length} ${whatRuledOut.length === 1 ? "alternative was" : "alternatives were"} ruled out`,
      );
    }
    if (whatCannotBeDecided.length > 0) {
      extras.push(
        `${whatCannotBeDecided.length} ${whatCannotBeDecided.length === 1 ? "item remains" : "items remain"} undecided`,
      );
    }
    oneSentenceAnswer = ensureSentence(extras.length > 0 ? `${lead}; ${extras.join(" and ")}` : lead);
  } else if (whatRuledOut.length > 0) {
    const firstReason = stripTrailingPunctuation(clipText(whatRuledOut[0]!.reason, 120));
    oneSentenceAnswer = ensureSentence(
      whatRuledOut.length === 1
        ? `The tested claim was ruled out by the data: ${firstReason}`
        : `${whatRuledOut.length} tested claims were ruled out by the data`,
    );
  } else if (whatCannotBeDecided.length > 0) {
    const missing = whatCannotBeDecided.find((item) => item.needsData !== undefined)?.needsData;
    oneSentenceAnswer = ensureSentence(
      missing
        ? `Current files cannot decide this question yet; needed: ${clipText(missing, 110)}`
        : "Current findings are still fragile or untested and need stronger evidence",
    );
  } else if (failedChecksCount > 0) {
    oneSentenceAnswer = `${failedChecksCount} ${failedChecksCount === 1 ? "analysis" : "analyses"} failed — inspect details.`;
  } else if (typeof project.overviewSummary === "string" && project.overviewSummary.trim().length > 0) {
    oneSentenceAnswer = ensureSentence(
      clipText(cleanScientificProse(project.overviewSummary, project, staleCheckIds), 180),
    );
  } else if (decisionsForUser.length > 0) {
    const n = decisionsForUser.length;
    oneSentenceAnswer = `${n} suggested ${n === 1 ? "update on protected findings needs" : "updates on protected findings need"} your decision.`;
  } else {
    oneSentenceAnswer = ensureSentence(`Analysis finished: ${plainStop}`);
  }

  oneSentenceAnswer = cleanScientificProse(oneSentenceAnswer, project, staleCheckIds);

  // Compact one-line run log summary without raw slugs, placeholders, or IDs.
  const modePrefix =
    meta.mode === "full-auto"
      ? "Full Auto"
      : meta.mode === "guided"
        ? "Guided autopilot"
        : meta.runLabel
          ? sanitizeEngineText(meta.runLabel, project, beforeIds, staleCheckIds)
          : "Analysis run";
  const logParts: string[] = [];
  if (meta.runsCompleted !== undefined && meta.runsCompleted > 0) {
    logParts.push(`${meta.runsCompleted} ${meta.runsCompleted === 1 ? "step" : "steps"}`);
  }
  const addedChecks = diff.addedCheckIds.length;
  if (addedChecks > 0) {
    logParts.push(`added ${addedChecks} ${addedChecks === 1 ? "check" : "checks"}`);
  }
  const newChanges = diff.newPendingChangeIds.length;
  if (newChanges > 0) {
    logParts.push(`${newChanges} new ${newChanges === 1 ? "update" : "updates"}`);
  }
  const durationLabel = formatDurationCompact(meta.elapsedMs ?? diff.elapsedMs);
  if (durationLabel !== undefined) {
    logParts.push(`in ${durationLabel}`);
  }
  const activityClause = logParts.length > 0 ? `ran ${logParts.join(", ")}` : "completed";
  const runLogSummary = ensureSentence(
    cleanScientificProse(
      effectiveStopReason ? `${modePrefix} ${activityClause} — ${plainStop}` : `${modePrefix} ${activityClause}`,
      project,
      staleCheckIds,
    ),
  );

  return {
    ...(meta.runId !== undefined ? { runId: meta.runId } : {}),
    mode: meta.mode,
    generatedAt: meta.generatedAt ?? new Date().toISOString(),
    ...(effectiveStopReason !== undefined ? { stopReason: effectiveStopReason } : {}),
    oneSentenceAnswer,
    whatHeld,
    whatRuledOut,
    whatCannotBeDecided,
    decisionsForUser,
    runLogSummary,
    diff,
    ...(meta.undoAvailable !== undefined ? { undoAvailable: meta.undoAvailable } : {}),
    ...(meta.snapshotId !== undefined ? { snapshotId: meta.snapshotId } : {}),
  };
}

/**
 * Atomically writes `<projectDir>/briefing.json` via temporary file + rename.
 */
export async function writePersistedBriefing(
  projectDir: string,
  briefing: PersistedBriefing,
): Promise<void> {
  const briefingPath = await resolveSafeProjectPath(projectDir, BRIEFING_FILE, BRIEFING_FILE);
  await mkdir(path.dirname(briefingPath), { recursive: true });
  const tmpPath = `${briefingPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmpPath, `${JSON.stringify(briefing, null, 2)}\n`, "utf8");
    await rename(tmpPath, briefingPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

function isValidPersistedBriefing(raw: unknown): raw is PersistedBriefing {
  if (!isPlainObject(raw)) return false;
  if (typeof raw.mode !== "string" || !VALID_MODES.has(raw.mode)) return false;
  if (typeof raw.generatedAt !== "string" || raw.generatedAt.trim().length === 0) return false;
  if (typeof raw.oneSentenceAnswer !== "string") return false;
  if (typeof raw.runLogSummary !== "string") return false;
  if (!Array.isArray(raw.whatHeld) || !Array.isArray(raw.whatRuledOut) || !Array.isArray(raw.whatCannotBeDecided) || !Array.isArray(raw.decisionsForUser)) {
    return false;
  }
  for (const item of raw.decisionsForUser) {
    if (!isPlainObject(item) || typeof item.changeId !== "string" || typeof item.kind !== "string" || !VALID_CHANGE_KINDS.has(item.kind)) {
      return false;
    }
  }
  if (!isPlainObject(raw.diff)) return false;
  return true;
}

/**
 * Reads `<projectDir>/briefing.json`. Returns `undefined` if missing, unreadable,
 * or corrupted so project loading can never crash on a stale or damaged briefing file.
 */
export async function readPersistedBriefing(projectDir: string): Promise<PersistedBriefing | undefined> {
  try {
    const briefingPath = await resolveSafeProjectPath(projectDir, BRIEFING_FILE, BRIEFING_FILE);
    const rawText = await readFile(briefingPath, "utf8");
    const parsed: unknown = JSON.parse(rawText);
    return isValidPersistedBriefing(parsed) ? parsed : undefined;
  } catch (err) {
    if (isErrnoWithCode(err, "ENOENT")) {
      return undefined;
    }
    return undefined;
  }
}
