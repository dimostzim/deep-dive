import {
  Check as CheckIcon,
  Compass,
  ExternalLink,
  Globe,
  HelpCircle,
  Loader2,
  Pencil,
  Pin,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import type {
  V2ActiveRunReport,
  V2FigureItem,
  V2QuestionSuggestionRequest,
  V2ResolveDirectionRequest,
  V2SourceInfo,
} from "../../v2/api-types.ts";
import { classifyLiveClaimBucket, isEligibleMeasuredDataCheck } from "../../v2/claim-buckets.ts";
import {
  classifyRetiredKind,
  computeClaimSupersededCheckIds,
  formatActiveRunLabelPlain,
  formatClaimProsePlain,
  formatClaimWhySentence,
  formatEvidenceRoleLabel,
  formatEvidenceSourceLabel,
  formatPlainOutcomeLabel,
  formatRobustnessSummary,
  formatStaleReasonsPlain,
  getEffectiveNeedsData,
  getLinkedFindingIds,
  hasOpenDirectionBrief,
  isHypothesisClaim,
  isQuestionAnswerBasisStale,
  resolveEffectiveCheckVerdictForClaim,
  resolvePlainOutcomeTone,
  resolveTextWithLiveValues,
  sanitizeProgressMessage,
  stripClaimProsePrefix,
  truncatePlainText,
  WORDING_EDIT_STALE_REASON,
  type PlainOutcomeTone,
} from "../../v2/draft-renderer.ts";
import type {
  Check,
  CheckFreshness,
  Claim,
  ClaimRelevanceRole,
  DirectionAnswer,
  DirectionQuestion,
  EvaluatedClaim,
  EvaluatedProject,
  ProjectDirectionBrief,
  ProjectQuestion,
  QuestionSuggestion,
  RecommendedSourceRecord,
  TrackedChange,
} from "../../v2/types.ts";

export type DocTab = "findings" | "hypotheses" | "recommendations";

const EMPTY_STRING_ARRAY: string[] = [];
const EMPTY_RECOMMENDED_SOURCES: RecommendedSourceRecord[] = [];
const EMPTY_TRACKED_CHANGES: TrackedChange[] = [];
const EMPTY_OTHER_QUESTION_LINKS: OtherQuestionLink[] = [];

export interface DraftDocumentProps {
  evaluated: EvaluatedProject;
  sources: V2SourceInfo[];
  figures: V2FigureItem[];
  activeRuns: V2ActiveRunReport[];
  overviewSummary?: string;
  suggestedQuestions?: string[];
  directionBrief?: ProjectDirectionBrief;
  allowWebSearch: boolean;
  answerSummary?: string;
  questions?: ProjectQuestion[];
  staleQuestionAnswerIds?: string[];
  selectedQuestionId?: string | "all";
  questionSuggestion?: QuestionSuggestion;
  previousQuestion?: string;
  recommendedSources?: RecommendedSourceRecord[];
  selectedClaimId?: string;
  activeDocTab?: DocTab;
  onChangeDocTab?: (tab: DocTab) => void;
  onUpdateMeta: (patch: { title?: string; question?: string; scopeNotes?: string }) => Promise<void>;
  onSelectQuestion: (question: string) => Promise<void>;
  onSelectQuestionTab?: (questionId: string | "all") => void;
  onAddQuestion?: (text: string, startRun: boolean) => Promise<void>;
  onEditQuestion?: (questionId: string, text: string) => Promise<void>;
  onResolveQuestionSuggestion?: (action: V2QuestionSuggestionRequest["action"]) => Promise<void>;
  onToggleAllowWebSearch: (allowWebSearch: boolean) => Promise<void>;
  onStartDirectionGrill: () => Promise<void>;
  onResolveDirectionGrill: (req: Omit<V2ResolveDirectionRequest, "choice">) => Promise<void>;
  onAddSources: () => void;
  onOpenSourcesForData?: (claimId?: string) => void;
  onSearchPapers: () => Promise<void>;
  onRecommendSources?: () => Promise<void>;
  onAddRecommendation?: (recId: string) => Promise<void>;
  onDismissRecommendation?: (recId: string) => Promise<void>;
  onStartIntake: () => Promise<void>;
  onEditClaim: (claimId: string, text: string) => Promise<void>;
  onPinClaim: (claimId: string, pinned: boolean) => Promise<void>;
  onDismissClaim: (claimId: string, reason?: string) => Promise<void>;
  onRestoreClaim?: (claimId: string) => Promise<void>;
  onConfirmClaimWording?: (claimId: string) => Promise<void>;
  onRefreshAnswer?: (questionId: string) => Promise<void>;
  onAcceptChange: (changeId: string) => Promise<void>;
  onRejectChange: (changeId: string, reason?: string) => Promise<void>;
  onInspectClaim: (claimId: string, checkId?: string) => void;
  onInspectLiveValue: (claimId: string, checkId: string) => void;
  onChallengeClaim: (claimId: string) => Promise<void>;
  onTestClaim: (claimId: string) => Promise<void>;
  onPlanTests?: (claimId: string) => Promise<void>;
  onRerunStaleChecks?: (claimId?: string) => Promise<void>;
  onTestAllNextTests?: () => Promise<void>;
  onSearchForClaim: (claimId: string, kind?: "papers" | "data" | "any") => Promise<void>;
  onOpenFigureLightbox?: (checkId: string) => void;
  onStopRuns?: () => void;
  readOnly?: boolean;
  onAddHypothesis?: (
    text: string,
    options?: { planTests?: boolean; relatedClaimIds?: string[] },
  ) => Promise<void>;
}

export function openExternalUrlSafely(url: string): void {
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) return;
  const openExternal = window.deepDive?.openExternalUrl;
  if (typeof openExternal === "function") {
    void openExternal(trimmed).catch(() => {});
    return;
  }
  window.open(trimmed, "_blank", "noopener,noreferrer");
}

export interface SanitizedAnswerProse {
  text: string;
  hasStaleValues: boolean;
  hasUnavailableValues: boolean;
}

export function scrubRawLiveValueMarkers(text: string): string {
  return text
    .replace(/\[STALE:\s*\{\{[\s\S]*?\}\}\]/g, "[needs rerun]")
    .replace(/\[MISSING:\s*\{\{[\s\S]*?\}\}\]/g, "[value unavailable]");
}

export function resolveCleanProseText(
  text: string,
  checks: Readonly<Record<string, Check>>,
  checkFreshness?: Readonly<Record<string, CheckFreshness>>,
): string {
  return resolveTextWithLiveValues(
    scrubRawLiveValueMarkers(text),
    checks,
    checkFreshness !== undefined ? { checkFreshness } : undefined,
  );
}

function renderCleanProseBadges(resolvedText: string): ReactNode {
  if (!resolvedText.includes("[needs rerun]") && !resolvedText.includes("[value unavailable]")) {
    return resolvedText;
  }
  const parts = resolvedText.split(/(\[needs rerun\]|\[value unavailable\])/g);
  return parts.map((part, idx) => {
    if (part === "[needs rerun]") {
      return (
        <span key={idx} className="v2-live-val v2-live-val--stale">
          [needs rerun]
        </span>
      );
    }
    if (part === "[value unavailable]") {
      return (
        <span key={idx} className="v2-live-val v2-live-val--missing">
          [value unavailable]
        </span>
      );
    }
    return <Fragment key={idx}>{part}</Fragment>;
  });
}

export function sanitizeAnswerProse(resolved: string): SanitizedAnswerProse {
  const scrubbed = scrubRawLiveValueMarkers(resolved);
  const hasStaleValues = scrubbed.includes("[needs rerun]");
  const hasUnavailableValues = scrubbed.includes("[value unavailable]");
  if (!hasStaleValues && !hasUnavailableValues) {
    return { text: scrubbed, hasStaleValues: false, hasUnavailableValues: false };
  }
  const cleaned = scrubbed
    .replace(/\s*\([^()]*\[(?:needs rerun|value unavailable)\][^()]*\)/g, "")
    .replace(/[+-]?\[needs rerun\][%x×]?/g, "a pending value")
    .replace(/[+-]?\[value unavailable\][%x×]?/g, "an unavailable value")
    .replace(/\s+([.,;:])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
  return {
    text: cleaned,
    hasStaleValues,
    hasUnavailableValues,
  };
}

const RELEVANCE_RANK: Record<ClaimRelevanceRole, number> = {
  direct: 0,
  limitation: 1,
  alternative: 2,
  background: 3,
};

function getRelevanceRank(role: ClaimRelevanceRole | undefined): number {
  if (role === undefined) return 0;
  return RELEVANCE_RANK[role];
}

function extractCheckIdFromRaw(raw: string): string | undefined {
  if (!raw.startsWith("{{") || !raw.endsWith("}}")) return undefined;
  const body = raw.slice(2, -2);
  const colonIdx = body.indexOf(":");
  if (colonIdx <= 0) return undefined;
  return body.slice(0, colonIdx);
}

interface TextSegment {
  kind: "text" | "token";
  value: string;
}

function scanPlaceholderTokens(text: string): TextSegment[] {
  const segments: TextSegment[] = [];
  let pos = 0;
  let plainStart = 0;

  while (pos < text.length) {
    const openIdx = text.indexOf("{{", pos);
    if (openIdx === -1) break;

    if (openIdx > plainStart) {
      segments.push({ kind: "text", value: text.slice(plainStart, openIdx) });
    }

    const closeIdx = text.indexOf("}}", openIdx + 2);
    const nextOpenIdx = text.indexOf("{{", openIdx + 2);

    if (closeIdx === -1) {
      segments.push({ kind: "token", value: text.slice(openIdx) });
      plainStart = text.length;
      break;
    }

    if (nextOpenIdx !== -1 && nextOpenIdx < closeIdx) {
      segments.push({ kind: "token", value: text.slice(openIdx, nextOpenIdx) });
      pos = nextOpenIdx;
      plainStart = nextOpenIdx;
      continue;
    }

    const end = closeIdx + 2;
    segments.push({ kind: "token", value: text.slice(openIdx, end) });
    pos = end;
    plainStart = end;
  }

  if (plainStart < text.length) {
    segments.push({ kind: "text", value: text.slice(plainStart) });
  }
  return segments;
}

function renderClaimProse(
  evaluatedClaim: EvaluatedClaim,
  checks: Record<string, Check>,
  checkFreshness: Readonly<Record<string, CheckFreshness>>,
  onInspectLiveValue: (claimId: string, checkId: string) => void,
): ReactNode {
  const segments = scanPlaceholderTokens(scrubRawLiveValueMarkers(evaluatedClaim.claim.text));
  let bindingIdx = 0;
  let brokenIdx = 0;
  let strippedLeadingPrefix = false;

  return segments.map((segment, index) => {
    if (segment.kind === "text") {
      const value = !strippedLeadingPrefix ? stripClaimProsePrefix(segment.value) : segment.value;
      strippedLeadingPrefix = true;
      return <Fragment key={index}>{renderCleanProseBadges(value)}</Fragment>;
    }
    strippedLeadingPrefix = true;

    const raw = segment.value;
    const nextBinding = evaluatedClaim.bindings[bindingIdx];
    if (nextBinding !== undefined && nextBinding.raw === raw) {
      bindingIdx += 1;
      const checkTitle = checks[nextBinding.checkId]?.title ?? "data check";
      return (
        <button
          key={index}
          type="button"
          className="v2-live-val"
          title={`Live value from ${checkTitle} — click to inspect parameters`}
          onClick={(event) => {
            event.stopPropagation();
            onInspectLiveValue(evaluatedClaim.claim.id, nextBinding.checkId);
          }}
        >
          {nextBinding.formatted}
        </button>
      );
    }

    const nextBroken = evaluatedClaim.brokenValueRefs[brokenIdx];
    if (nextBroken === raw) {
      brokenIdx += 1;
      const targetCheckId = extractCheckIdFromRaw(raw);
      const isStale =
        evaluatedClaim.renderedText.includes(`[STALE: ${raw}]`) ||
        (targetCheckId !== undefined &&
          (checks[targetCheckId]?.verdict === "stale" || checkFreshness[targetCheckId]?.isStale === true));
      const hasCheck = targetCheckId !== undefined && checks[targetCheckId] !== undefined;
      const label = isStale ? "[needs rerun]" : "[value unavailable]";
      if (hasCheck && targetCheckId !== undefined) {
        return (
          <button
            key={index}
            type="button"
            className={isStale ? "v2-live-val v2-live-val--stale" : "v2-live-val v2-live-val--missing"}
            title={isStale ? "Value needs rerun — click to open check" : "Computed value unavailable — click to inspect"}
            onClick={(event) => {
              event.stopPropagation();
              onInspectLiveValue(evaluatedClaim.claim.id, targetCheckId);
            }}
          >
            {label}
          </button>
        );
      }
      return (
        <span
          key={index}
          className={isStale ? "v2-live-val v2-live-val--stale" : "v2-live-val v2-live-val--missing"}
        >
          {label}
        </span>
      );
    }

    const fallbackBinding = evaluatedClaim.bindings.find((item) => item.raw === raw);
    if (fallbackBinding !== undefined) {
      const checkTitle = checks[fallbackBinding.checkId]?.title ?? "data check";
      return (
        <button
          key={index}
          type="button"
          className="v2-live-val"
          title={`Live value from ${checkTitle} — click to inspect parameters`}
          onClick={(event) => {
            event.stopPropagation();
            onInspectLiveValue(evaluatedClaim.claim.id, fallbackBinding.checkId);
          }}
        >
          {fallbackBinding.formatted}
        </button>
      );
    }

    const resolvedFallback = resolveCleanProseText(raw, checks, checkFreshness);
    return <Fragment key={index}>{renderCleanProseBadges(resolvedFallback)}</Fragment>;
  });
}

type StatusDotTone = "good" | "warn" | "danger" | "inconclusive" | "neutral" | "accent";

function toStatusDotTone(tone: PlainOutcomeTone): StatusDotTone {
  switch (tone) {
    case "held":
    case "reported":
      return "good";
    case "fragile":
    case "needs-data":
    case "papers-disagree":
    case "stale":
      return "warn";
    case "ruled-out":
      return "danger";
    case "inconclusive":
      return "inconclusive";
    case "not-tested":
    case "retired":
      return "neutral";
  }
}

function StatusDot({
  tone,
  label,
  suffix,
}: {
  tone: PlainOutcomeTone;
  label: string;
  suffix?: string;
}) {
  return (
    <span className={`v2-status-dot-row v2-status-dot-row--${toStatusDotTone(tone)}`}>
      <span className="v2-status-dot" aria-hidden="true" />
      <span className="v2-status-dot-label">{label}</span>
      {suffix !== undefined && suffix !== "" && (
        <span className="v2-status-dot-suffix">· {suffix}</span>
      )}
    </span>
  );
}

function PinnedIndicator() {
  return (
    <span
      className="v2-status-dot-row v2-status-dot-row--neutral"
      title="Pinned — Full Auto won't overwrite without asking"
    >
      <Pin size={11} strokeWidth={2} aria-hidden="true" />
      <span className="v2-status-dot-label">Pinned</span>
    </span>
  );
}

interface PartitionedClaims {
  mainFindings: EvaluatedClaim[];
  backgroundFindings: EvaluatedClaim[];
  hypothesisClaims: EvaluatedClaim[];
  retiredOtherClaims: EvaluatedClaim[];
}

export function getClaimQuestionIds(
  claim: Pick<Claim, "questionIds">,
  primaryQuestionId: string,
): string[] {
  if (claim.questionIds !== undefined && claim.questionIds.length > 0) {
    return claim.questionIds;
  }
  return [primaryQuestionId];
}

function renderOverviewInline(text: string): ReactNode {
  const trimmed = text.trim();
  const boldPrefixMatch = /^\*\*([^*\n]{1,36}?):?\*\*:?\s+(.+)$/.exec(trimmed);
  if (boldPrefixMatch !== null) {
    const label = boldPrefixMatch[1]!.replace(/:$/, "").trim();
    const rest = boldPrefixMatch[2]!.trim();
    return (
      <>
        <strong className="v2-source-overview-label">{label}:</strong> {renderCleanProseBadges(rest)}
      </>
    );
  }
  const plainPrefixMatch = /^([A-Z][A-Za-z0-9 /&()-]{1,28}):\s+(.+)$/.exec(trimmed);
  if (plainPrefixMatch !== null) {
    const label = plainPrefixMatch[1]!.trim();
    const rest = plainPrefixMatch[2]!.trim();
    if (!label.includes("http") && label.split(/\s+/).length <= 3) {
      return (
        <>
          <strong className="v2-source-overview-label">{label}:</strong> {renderCleanProseBadges(rest)}
        </>
      );
    }
  }
  return renderCleanProseBadges(trimmed);
}

function splitOverviewSentences(text: string): string[] {
  const ABBREV_RE = /(?:^|[\s(])(?:et al|e\.g|i\.e|vs|fig|figs|dr|mr|mrs|ms|prof|st|no|vol|ref|refs|approx|est|inc|ltd)\.?$/i;
  const sentences: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch !== "." && ch !== "!" && ch !== "?") continue;
    const next = text[i + 1];
    if (next === undefined || !/\s/.test(next)) continue;
    let j = i + 1;
    while (j < text.length && /\s/.test(text[j]!)) j += 1;
    if (j >= text.length) continue;
    const lookahead = text[j]!;
    if (!/[A-Z0-9"'(]/.test(lookahead)) continue;
    const candidate = text.slice(start, i + 1).trim();
    if (ch === "." && ABBREV_RE.test(candidate.slice(0, -1))) continue;
    if (ch === "." && /(?:^|\s)[A-Z]$/.test(candidate.slice(0, -1))) continue;
    if (candidate.length > 0) {
      sentences.push(candidate);
      start = j;
      i = j - 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail.length > 0) sentences.push(tail);
  return sentences;
}

const OVERVIEW_BULLET_RE = /^(?:[-*•]|\d+[.)])\s+(.+)$/;
const OVERVIEW_LABEL_LINE_RE = /^(?:\*\*[^*\n]{1,36}?:?\*\*:?|[A-Z][A-Za-z0-9 /&()-]{1,28}:)\s+.+$/;

export function renderStructuredOverview(text: string): ReactNode {
  const normalized = text.replace(/\r\n?/g, "\n").trim();
  if (normalized === "") return null;

  const lines = normalized
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

  const hasBulletLines = lines.some((line) => OVERVIEW_BULLET_RE.test(line));
  if (hasBulletLines) {
    const leadLines: string[] = [];
    const bulletItems: string[] = [];
    const trailingLines: string[] = [];
    let seenBullet = false;

    for (const line of lines) {
      const bulletMatch = OVERVIEW_BULLET_RE.exec(line);
      if (bulletMatch !== null) {
        seenBullet = true;
        bulletItems.push(bulletMatch[1]!.trim());
      } else if (!seenBullet) {
        leadLines.push(line);
      } else {
        trailingLines.push(line);
      }
    }

    return (
      <div className="v2-source-overview-body">
        {leadLines.length > 0 && (
          <p className="v2-source-overview-text">{renderOverviewInline(leadLines.join(" "))}</p>
        )}
        {bulletItems.length > 0 && (
          <ul className="v2-source-overview-list">
            {bulletItems.map((item, idx) => (
              <li key={idx} className="v2-source-overview-item">
                {renderOverviewInline(item)}
              </li>
            ))}
          </ul>
        )}
        {trailingLines.map((line, idx) => (
          <p key={`tail-${idx}`} className="v2-source-overview-text">
            {renderOverviewInline(line)}
          </p>
        ))}
      </div>
    );
  }

  if (lines.length >= 2) {
    const restLines = lines.slice(1);
    const useListForRest =
      restLines.length >= 2 || restLines.some((line) => OVERVIEW_LABEL_LINE_RE.test(line));
    if (useListForRest) {
      return (
        <div className="v2-source-overview-body">
          <p className="v2-source-overview-text">{renderOverviewInline(lines[0]!)}</p>
          <ul className="v2-source-overview-list">
            {restLines.map((item, idx) => (
              <li key={idx} className="v2-source-overview-item">
                {renderOverviewInline(item)}
              </li>
            ))}
          </ul>
        </div>
      );
    }
    return (
      <div className="v2-source-overview-body">
        {lines.map((line, idx) => (
          <p key={idx} className="v2-source-overview-text">
            {renderOverviewInline(line)}
          </p>
        ))}
      </div>
    );
  }

  // Legacy single-paragraph overview: split 3+ sentences into a 1-sentence lead + scannable bullets.
  const sentences = splitOverviewSentences(normalized);
  if (sentences.length >= 3) {
    return (
      <div className="v2-source-overview-body">
        <p className="v2-source-overview-text">{renderOverviewInline(sentences[0]!)}</p>
        <ul className="v2-source-overview-list">
          {sentences.slice(1).map((sentence, idx) => (
            <li key={idx} className="v2-source-overview-item">
              {renderOverviewInline(sentence)}
            </li>
          ))}
        </ul>
      </div>
    );
  }

  return <p className="v2-source-overview-text">{renderOverviewInline(normalized)}</p>;
}

export function countCompletedTests(
  evaluatedClaim: EvaluatedClaim,
  checks: Readonly<Record<string, Check>>,
): number {
  const seen = new Set<string>();
  let count = 0;
  for (const link of evaluatedClaim.claim.evidence) {
    if (seen.has(link.checkId) || !Object.hasOwn(checks, link.checkId)) continue;
    seen.add(link.checkId);
    const check = checks[link.checkId];
    if (check === undefined) continue;
    if (check.kind === "passage" || check.result !== undefined || check.lastRun !== undefined) {
      count += 1;
    }
  }
  return count;
}

export function formatFindingTestSummary(
  evaluatedClaim: EvaluatedClaim,
  checks: Readonly<Record<string, Check>>,
): string | undefined {
  const completedCount = countCompletedTests(evaluatedClaim, checks);
  if (completedCount <= 1) return undefined;
  const k = evaluatedClaim.predicates.K;
  if (k >= 1 && k < completedCount) {
    return `${completedCount} tests · ${k} independent`;
  }
  return `${completedCount} tests`;
}

function partitionDocumentClaims(
  allClaims: readonly EvaluatedClaim[],
  checks: Readonly<Record<string, Check>>,
  checkFreshness: Readonly<Record<string, CheckFreshness>>,
): PartitionedClaims {
  const mainFindingsRaw: EvaluatedClaim[] = [];
  const backgroundFindings: EvaluatedClaim[] = [];
  const hypothesisClaims: EvaluatedClaim[] = [];
  const retiredOtherClaims: EvaluatedClaim[] = [];

  for (const item of allClaims) {
    if (item.claim.retiredAt !== undefined) {
      retiredOtherClaims.push(item);
      continue;
    }

    if (isHypothesisClaim(item, checks, checkFreshness)) {
      hypothesisClaims.push(item);
    } else if (item.claim.relevanceRole === "background") {
      backgroundFindings.push(item);
    } else {
      mainFindingsRaw.push(item);
    }
  }

  const mainFindings = [...mainFindingsRaw].sort(
    (a, b) => getRelevanceRank(a.claim.relevanceRole) - getRelevanceRank(b.claim.relevanceRole),
  );

  return {
    mainFindings,
    backgroundFindings,
    hypothesisClaims,
    retiredOtherClaims,
  };
}

export function getClaimSupersededCheckIds(
  evaluatedClaim: EvaluatedClaim | undefined,
  checks: Readonly<Record<string, Check>>,
  checkFreshness: Readonly<Record<string, CheckFreshness>>,
): ReadonlySet<string> {
  if (evaluatedClaim === undefined) return new Set();
  const supersededIds = new Set(evaluatedClaim.supersededCheckIds ?? []);
  for (const id of computeClaimSupersededCheckIds(
    evaluatedClaim.claim,
    checks,
    checkFreshness,
    (check) => check !== undefined && checkFreshness[check.id]?.isCorrupt === true,
  )) {
    supersededIds.add(id);
  }
  return supersededIds;
}

function findPrimaryFigure(
  evaluatedClaim: EvaluatedClaim,
  checks: Readonly<Record<string, Check>>,
  checkFreshness: Readonly<Record<string, CheckFreshness>>,
  figureByCheckId: ReadonlyMap<string, V2FigureItem>,
): V2FigureItem | undefined {
  const supersededIds = getClaimSupersededCheckIds(evaluatedClaim, checks, checkFreshness);
  const activeEvidenceLinks = evaluatedClaim.claim.evidence.filter(
    (link) => !supersededIds.has(link.checkId),
  );
  const activeCoreEvidenceIds = new Set(
    activeEvidenceLinks
      .filter((link) => link.role === "primary" || link.role === "replication")
      .map((link) => link.checkId),
  );

  const isCheckCorrupt = (checkId: string): boolean => checkFreshness[checkId]?.isCorrupt === true;
  const isCheckStale = (checkId: string, check: Check | undefined): boolean =>
    check === undefined ||
    check.verdict === "stale" ||
    checkFreshness[checkId]?.isStale === true;
  const isCheckCurrent = (checkId: string, check: Check | undefined): boolean =>
    check !== undefined &&
    !isCheckCorrupt(checkId) &&
    check.verdict !== "failed" &&
    !isCheckStale(checkId, check);
  const isOrphanedAuxiliary = (check: Check): boolean => {
    if (check.targetCheckId === undefined) return false;
    const targetCheck = Object.hasOwn(checks, check.targetCheckId)
      ? checks[check.targetCheckId]
      : undefined;
    return (
      targetCheck === undefined ||
      !activeCoreEvidenceIds.has(check.targetCheckId) ||
      !isCheckCurrent(check.targetCheckId, targetCheck)
    );
  };

  // Pass 1: current (non-stale) primary or replication check with a figure (prefer primary, then replication).
  for (const role of ["primary", "replication"] as const) {
    for (const link of activeEvidenceLinks) {
      if (link.role !== role) continue;
      if (!isCheckCurrent(link.checkId, checks[link.checkId])) continue;
      const fig = figureByCheckId.get(link.checkId);
      if (fig?.figureUrl !== undefined) return fig;
    }
  }

  // Pass 2: current, non-orphaned auxiliary check (control / break-it / context) with a figure.
  for (const link of activeEvidenceLinks) {
    if (link.role === "primary" || link.role === "replication") continue;
    const check = checks[link.checkId];
    if (check === undefined || !isCheckCurrent(link.checkId, check) || isOrphanedAuxiliary(check)) {
      continue;
    }
    const fig = figureByCheckId.get(link.checkId);
    if (fig?.figureUrl !== undefined) return fig;
  }

  // Pass 3: last resort only when no current primary/replication check exists at all (e.g. Needs rerun).
  const hasCurrentCoreCheck = activeEvidenceLinks.some(
    (link) =>
      (link.role === "primary" || link.role === "replication") &&
      isCheckCurrent(link.checkId, checks[link.checkId]),
  );
  if (hasCurrentCoreCheck) return undefined;

  for (const role of ["primary", "replication"] as const) {
    for (const link of activeEvidenceLinks) {
      if (link.role !== role) continue;
      const check = checks[link.checkId];
      if (check === undefined || isCheckCorrupt(link.checkId) || check.verdict === "failed") {
        continue;
      }
      const fig = figureByCheckId.get(link.checkId);
      if (fig?.figureUrl !== undefined) return fig;
    }
  }

  return undefined;
}

function claimHasDataCheck(evaluatedClaim: EvaluatedClaim, checks: Record<string, Check>): boolean {
  return evaluatedClaim.claim.evidence.some((link) => {
    const check = checks[link.checkId];
    return check !== undefined && check.kind === "data";
  });
}

function claimHasRerunDataCheck(evaluatedClaim: EvaluatedClaim, checks: Record<string, Check>): boolean {
  if (claimHasDataCheck(evaluatedClaim, checks)) return true;
  const placeholderPattern = /\{\{([^:{}]+):/g;
  const sources = [...evaluatedClaim.brokenValueRefs, evaluatedClaim.claim.text];
  for (const text of sources) {
    if (!text.includes("{{")) continue;
    placeholderPattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = placeholderPattern.exec(text)) !== null) {
      const checkId = match[1]?.trim();
      if (checkId !== undefined && checks[checkId]?.kind === "data") {
        return true;
      }
    }
  }
  return false;
}

function claimHasActiveStaleOrFailedDataCheck(
  evaluatedClaim: EvaluatedClaim,
  checks: Record<string, Check>,
  checkFreshness: Record<string, CheckFreshness>,
): boolean {
  const supersededIds = getClaimSupersededCheckIds(evaluatedClaim, checks, checkFreshness);
  for (const link of evaluatedClaim.claim.evidence) {
    if (supersededIds.has(link.checkId)) continue;
    const check = checks[link.checkId];
    if (check === undefined || check.kind !== "data") continue;
    const freshness = checkFreshness[link.checkId];
    if (freshness?.isCorrupt === true) continue;
    if (check.verdict === "stale" || check.verdict === "failed" || freshness?.isStale === true) {
      return true;
    }
  }
  return false;
}

export function claimHasFreshMeasuredPrimaryCheck(
  evaluatedClaim: EvaluatedClaim,
  checks: Readonly<Record<string, Check>>,
  checkFreshness: Readonly<Record<string, CheckFreshness>>,
): boolean {
  const supersededIds = getClaimSupersededCheckIds(evaluatedClaim, checks, checkFreshness);
  for (const link of evaluatedClaim.claim.evidence) {
    if (link.role !== "primary" && link.role !== "replication") continue;
    if (supersededIds.has(link.checkId)) continue;
    const check = checks[link.checkId];
    if (check === undefined || !isEligibleMeasuredDataCheck(check)) continue;
    const freshness = checkFreshness[link.checkId];
    if (freshness?.isCorrupt === true || freshness?.isStale === true) continue;
    if (check.verdict === "stale" || check.verdict === "failed") continue;
    return true;
  }
  return false;
}

export function claimHasReplicationGapExplanation(
  evaluatedClaim: EvaluatedClaim,
  checks: Readonly<Record<string, Check>>,
  checkFreshness: Readonly<Record<string, CheckFreshness>>,
): boolean {
  if (evaluatedClaim.claim.retiredAt !== undefined) {
    return false;
  }
  if (classifyLiveClaimBucket(evaluatedClaim, checks, checkFreshness) !== "supported") {
    return false;
  }
  if (
    evaluatedClaim.replicationBlockedReason !== undefined &&
    evaluatedClaim.replicationBlockedReason.trim() !== ""
  ) {
    return true;
  }
  return (evaluatedClaim.measuredDataK ?? evaluatedClaim.predicates.K) >= 2;
}

interface ClaimRowActionsProps {
  outcomeTone: PlainOutcomeTone;
  isHypothesis: boolean;
  isWordingConfirmationOnly?: boolean;
  hasDataCheck: boolean;
  hasFreshMeasuredPrimaryCheck?: boolean;
  hasStaleDataCheck?: boolean;
  plannedTestCount?: number;
  isPinned: boolean;
  isBusy: boolean;
  isPinBusy: boolean;
  readOnly?: boolean;
  needsDataAction?: {
    label: string;
    onClick: () => void;
    isBusy?: boolean;
  };
  onChallenge: () => Promise<void>;
  onTest: () => Promise<void>;
  onPlanTests?: () => Promise<void>;
  onRerun?: () => Promise<void>;
  onPinToggle: () => Promise<void>;
  onStartEdit: () => void;
  onStartDismiss: () => void;
}

function ClaimRowActions({
  outcomeTone,
  isHypothesis,
  isWordingConfirmationOnly = false,
  hasDataCheck,
  hasFreshMeasuredPrimaryCheck = false,
  hasStaleDataCheck = false,
  plannedTestCount = 0,
  isPinned,
  isBusy,
  isPinBusy,
  readOnly = false,
  needsDataAction,
  onChallenge,
  onTest,
  onPlanTests,
  onRerun,
  onPinToggle,
  onStartEdit,
  onStartDismiss,
}: ClaimRowActionsProps) {
  const canStressTest =
    !isHypothesis &&
    hasDataCheck &&
    (outcomeTone === "held" ||
      outcomeTone === "fragile" ||
      (outcomeTone === "stale" && hasFreshMeasuredPrimaryCheck));
  const showDisabledStressTestHint =
    !isHypothesis &&
    hasDataCheck &&
    outcomeTone === "stale" &&
    !hasFreshMeasuredPrimaryCheck;
  const canRerunStale =
    !isHypothesis &&
    !isWordingConfirmationOnly &&
    onRerun !== undefined &&
    (outcomeTone === "stale" || hasStaleDataCheck);
  const showHypothesisPlan =
    isHypothesis && outcomeTone !== "needs-data" && plannedTestCount === 0 && onPlanTests !== undefined;
  const showHypothesisRun =
    isHypothesis && outcomeTone !== "needs-data" && (plannedTestCount > 0 || onPlanTests === undefined);
  return (
    <div className="v2-row-actions" onClick={(event) => event.stopPropagation()}>
      {canRerunStale && (
        <button
          type="button"
          className="v2-row-action-btn v2-row-action-btn--primary-inline"
          disabled={readOnly || isBusy}
          onClick={() => void onRerun()}
        >
          {isBusy && <Loader2 size={12} className="v2-spin" aria-hidden="true" />}
          Rerun
        </button>
      )}

      {isHypothesis && outcomeTone === "needs-data" && needsDataAction !== undefined && (
        <button
          type="button"
          className="v2-row-action-btn v2-row-action-btn--primary-inline"
          disabled={readOnly || needsDataAction.isBusy === true || isBusy}
          onClick={needsDataAction.onClick}
        >
          {(needsDataAction.isBusy === true || isBusy) && (
            <Loader2 size={12} className="v2-spin" aria-hidden="true" />
          )}
          {needsDataAction.label}
        </button>
      )}

      {showHypothesisPlan && (
        <button
          type="button"
          className="v2-row-action-btn v2-row-action-btn--primary-inline"
          disabled={readOnly || isBusy}
          onClick={() => void onPlanTests!()}
        >
          {isBusy && <Loader2 size={12} className="v2-spin" aria-hidden="true" />}
          Plan tests
        </button>
      )}

      {showHypothesisRun && (
        <button
          type="button"
          className="v2-row-action-btn v2-row-action-btn--primary-inline"
          disabled={readOnly || isBusy}
          onClick={() => void onTest()}
        >
          {isBusy && <Loader2 size={12} className="v2-spin" aria-hidden="true" />}
          Run
        </button>
      )}

      {canStressTest && (
        <div className="v2-hover-explain-anchor">
          <button
            type="button"
            className={
              canRerunStale
                ? "v2-row-action-btn"
                : "v2-row-action-btn v2-row-action-btn--primary-inline"
            }
            disabled={readOnly || isBusy}
            onClick={() => void onChallenge()}
          >
            {isBusy && <Loader2 size={12} className="v2-spin" aria-hidden="true" />}
            Stress-test
          </button>
          <div className="v2-hover-explain v2-hover-explain--right v2-hover-explain--compact" role="tooltip">
            <p className="v2-hover-explain-body">
              Checks whether this finding holds under subgroups, confounders, or controls.
            </p>
          </div>
        </div>
      )}

      {showDisabledStressTestHint && (
        <div className="v2-hover-explain-anchor">
          <button
            type="button"
            className="v2-row-action-btn"
            disabled={true}
            title="Rerun or replace the primary check first before running new stress tests."
          >
            Stress-test
          </button>
          <div className="v2-hover-explain v2-hover-explain--right v2-hover-explain--compact" role="tooltip">
            <p className="v2-hover-explain-body">
              Rerun or replace the primary check first before running new stress tests.
            </p>
          </div>
        </div>
      )}

      <div className="v2-hover-explain-anchor">
        <button
          type="button"
          className={isPinned ? "v2-row-action-btn v2-row-action-btn--pinned" : "v2-row-action-btn"}
          disabled={readOnly || isPinBusy}
          onClick={() => void onPinToggle()}
        >
          {isPinned ? "Unpin" : "Pin"}
        </button>
        <div className="v2-hover-explain v2-hover-explain--right" role="tooltip">
          <div className="v2-hover-explain-title">{isPinned ? "Unpin" : "Pin"}</div>
          <p className="v2-hover-explain-body">
            {isPinned
              ? "Unlocks this item so Full Auto can update it if new evidence arrives."
              : "Locks this item so Full Auto won't overwrite it without asking."}
          </p>
        </div>
      </div>

      <button type="button" className="v2-row-action-btn" disabled={readOnly} onClick={onStartEdit}>
        Edit
      </button>

      <button
        type="button"
        className="v2-row-action-btn v2-row-action-btn--danger"
        disabled={readOnly}
        onClick={onStartDismiss}
      >
        Dismiss
      </button>
    </div>
  );
}

interface AddHypothesisFormProps {
  placeholder: string;
  availableFindings: readonly EvaluatedClaim[];
  checks: Record<string, Check>;
  checkFreshness: Readonly<Record<string, CheckFreshness>>;
  onAddHypothesis?: (
    text: string,
    options?: { planTests?: boolean; relatedClaimIds?: string[] },
  ) => Promise<void>;
  onClose: () => void;
}

function AddHypothesisForm({
  placeholder,
  availableFindings,
  checks,
  checkFreshness,
  onAddHypothesis,
  onClose,
}: AddHypothesisFormProps) {
  const [text, setText] = useState("");
  const [selectedFindingIds, setSelectedFindingIds] = useState<string[]>([]);
  const [submittingMode, setSubmittingMode] = useState<"save" | "plan">();
  const [error, setError] = useState<string>();

  function toggleFinding(findingId: string) {
    setSelectedFindingIds((prev) =>
      prev.includes(findingId) ? prev.filter((id) => id !== findingId) : [...prev, findingId],
    );
  }

  async function submit(planTests: boolean) {
    const trimmed = text.trim();
    if (trimmed === "" || submittingMode !== undefined) return;
    setSubmittingMode(planTests ? "plan" : "save");
    setError(undefined);
    try {
      await onAddHypothesis?.(trimmed, {
        planTests,
        ...(selectedFindingIds.length > 0 ? { relatedClaimIds: selectedFindingIds } : {}),
      });
      setText("");
      setSelectedFindingIds([]);
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmittingMode(undefined);
    }
  }

  const isBusy = submittingMode !== undefined;
  const canSubmit = text.trim() !== "" && !isBusy;

  return (
    <form
      className="v2-add-hypothesis-form"
      onClick={(event) => event.stopPropagation()}
      onSubmit={(event) => {
        event.preventDefault();
        void submit(true);
      }}
    >
      <div className="v2-add-hypothesis-row">
        <input
          type="text"
          className="v2-input v2-add-hypothesis-input"
          value={text}
          disabled={isBusy}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              onClose();
            }
          }}
          placeholder={placeholder}
          aria-label={placeholder}
          autoFocus
        />
      </div>

      {availableFindings.length > 0 && (
        <div className="v2-related-findings-picker">
          <span className="v2-related-findings-picker-label">
            Related findings (optional)
            {selectedFindingIds.length > 0 ? ` · ${selectedFindingIds.length} selected` : ""}
          </span>
          <div className="v2-related-findings-checklist" role="group" aria-label="Related findings">
            {availableFindings.map((finding) => {
              const checked = selectedFindingIds.includes(finding.claim.id);
              const label = truncatePlainText(
                formatClaimProsePlain(finding, checks, checkFreshness),
                96,
              );
              return (
                <label key={finding.claim.id} className="v2-related-finding-option">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={isBusy}
                    onChange={() => toggleFinding(finding.claim.id)}
                  />
                  <span>{label}</span>
                </label>
              );
            })}
          </div>
        </div>
      )}

      <div className="v2-add-hypothesis-actions">
        <button type="submit" className="v2-btn v2-btn--primary v2-btn--xs" disabled={!canSubmit}>
          {submittingMode === "plan" && <Loader2 size={11} className="v2-spin" aria-hidden="true" />}
          Add &amp; plan tests
        </button>
        <button
          type="button"
          className="v2-btn v2-btn--secondary v2-btn--xs"
          disabled={!canSubmit}
          onClick={() => void submit(false)}
        >
          {submittingMode === "save" && <Loader2 size={11} className="v2-spin" aria-hidden="true" />}
          Save only
        </button>
        <button type="button" className="v2-btn v2-btn--ghost v2-btn--xs" disabled={isBusy} onClick={onClose}>
          Cancel
        </button>
      </div>
      {error !== undefined && <p className="v2-inline-error">{error}</p>}
    </form>
  );
}

interface InlinePendingBannerProps {
  change: TrackedChange;
  isPinned: boolean;
  checks: Record<string, Check>;
  checkFreshness: Readonly<Record<string, CheckFreshness>>;
  isBusy: boolean;
  readOnly?: boolean;
  onAccept: (changeId: string) => Promise<void>;
  onReject: (changeId: string) => Promise<void>;
}

function InlinePendingUpdateBanner({
  change,
  isPinned,
  checks,
  checkFreshness,
  isBusy,
  readOnly = false,
  onAccept,
  onReject,
}: InlinePendingBannerProps) {
  const resolveInline = (raw: string): string => resolveCleanProseText(raw, checks, checkFreshness);
  const proposedText =
    change.proposedText !== undefined
      ? stripClaimProsePrefix(resolveInline(change.proposedText))
      : undefined;
  const targetCheck = change.targetCheckId !== undefined ? checks[change.targetCheckId] : undefined;

  let headline = isPinned
    ? "Suggested update to your pinned finding:"
    : "Suggested update to this finding:";
  let detailText = proposedText;

  if (change.kind === "retire-claim") {
    headline = isPinned
      ? "Suggested rejecting this pinned finding:"
      : "Suggested rejecting this finding:";
    detailText = resolveInline(change.reason);
  } else if (change.kind === "remove-evidence") {
    headline = "Suggested removing linked evidence:";
    detailText = targetCheck !== undefined ? resolveInline(targetCheck.title) : resolveInline(change.reason);
  } else if (change.kind === "reclassify-evidence") {
    headline = "Suggested reclassifying linked evidence:";
    const roleLabel =
      change.proposedRole !== undefined
        ? formatEvidenceRoleLabel(change.proposedRole) || "Primary evidence"
        : "Paper excerpt";
    detailText = `${targetCheck !== undefined ? resolveInline(targetCheck.title) : "Linked check"} → ${roleLabel}`;
  }

  return (
    <div
      className="v2-inline-update-banner"
      role="region"
      aria-label="Suggested update"
      onClick={(event) => event.stopPropagation()}
    >
      <div className="v2-inline-update-copy">
        <span className="v2-inline-update-kicker">{headline}</span>
        {detailText !== undefined && detailText !== "" && (
          <p className="v2-inline-update-text">{detailText}</p>
        )}
        {change.kind !== "retire-claim" && change.reason.trim() !== "" && (
          <p className="v2-inline-update-reason">
            {resolveInline(change.reason)}
          </p>
        )}
      </div>
      <div className="v2-inline-update-actions">
        <button
          type="button"
          className="v2-btn v2-btn--ghost v2-btn--xs"
          disabled={readOnly || isBusy}
          onClick={() => void onReject(change.id)}
        >
          Keep mine
        </button>
        <button
          type="button"
          className="v2-btn v2-btn--primary v2-btn--xs"
          disabled={readOnly || isBusy}
          onClick={() => void onAccept(change.id)}
        >
          Use this
        </button>
      </div>
    </div>
  );
}

interface HypothesisRowProps {
  evaluatedClaim: EvaluatedClaim;
  checks: Record<string, Check>;
  checkFreshness: Readonly<Record<string, CheckFreshness>>;
  pendingUpdates: TrackedChange[];
  linkedFindingCount: number;
  selectedClaimId?: string;
  allowWebSearch: boolean;
  readOnly?: boolean;
  activeRunForRow?: V2ActiveRunReport;
  isBusy: boolean;
  isPinBusy: boolean;
  resolvingChangeIds: ReadonlySet<string>;
  onInspectClaim: (claimId: string, checkId?: string) => void;
  onInspectLiveValue: (claimId: string, checkId: string) => void;
  onOpenSourcesForData?: (claimId?: string) => void;
  onFindDataOnline?: (claimId: string) => Promise<void>;
  onChallengeClaim: (claimId: string) => Promise<void>;
  onTestClaim: (claimId: string) => Promise<void>;
  onPlanTests?: (claimId: string) => Promise<void>;
  onPinClaim: (claimId: string, pinned: boolean) => Promise<void>;
  onEditClaim: (claimId: string, text: string) => Promise<void>;
  onDismissClaim: (claimId: string, reason?: string) => Promise<void>;
  onAcceptChange: (changeId: string) => Promise<void>;
  onRejectChange: (changeId: string) => Promise<void>;
}

const HypothesisRow = memo(function HypothesisRow({
  evaluatedClaim,
  checks,
  checkFreshness,
  pendingUpdates,
  linkedFindingCount,
  selectedClaimId,
  allowWebSearch,
  readOnly = false,
  activeRunForRow,
  isBusy,
  isPinBusy,
  resolvingChangeIds,
  onInspectClaim,
  onInspectLiveValue,
  onOpenSourcesForData,
  onFindDataOnline,
  onChallengeClaim,
  onTestClaim,
  onPlanTests,
  onPinClaim,
  onEditClaim,
  onDismissClaim,
  onAcceptChange,
  onRejectChange,
}: HypothesisRowProps) {
  const [isEditing, setIsEditing] = useState(false);
  const [editDraft, setEditDraft] = useState(evaluatedClaim.claim.text);
  const [isSavingEdit, setIsSavingEdit] = useState(false);
  const [editError, setEditError] = useState<string>();
  const [isDismissOpen, setIsDismissOpen] = useState(false);
  const [dismissReason, setDismissReason] = useState("");
  const [isDismissing, setIsDismissing] = useState(false);

  const claimId = evaluatedClaim.claim.id;
  const isRetired = evaluatedClaim.claim.retiredAt !== undefined;
  const isPinned = !isRetired && evaluatedClaim.claim.reviewState !== "unreviewed";
  const isSelected = selectedClaimId === claimId;
  const tone = resolvePlainOutcomeTone(evaluatedClaim, checks, checkFreshness);
  const effectiveNeedsData = tone === "needs-data" ? getEffectiveNeedsData(evaluatedClaim, checks) : undefined;
  const hasDataCheck = claimHasDataCheck(evaluatedClaim, checks);
  const plannedTestCount = evaluatedClaim.claim.plannedTests?.length ?? 0;
  const isRunningThisRow = activeRunForRow !== undefined;
  const isPlanningRun =
    isRunningThisRow &&
    (/\bplan/i.test(activeRunForRow.label) || /\bplan/i.test(activeRunForRow.progress));

  const needsDataAction =
    effectiveNeedsData !== undefined
      ? allowWebSearch && onFindDataOnline !== undefined
        ? {
            label: "Find data",
            onClick: () => void onFindDataOnline(claimId),
            isBusy: isBusy || isRunningThisRow,
          }
        : onOpenSourcesForData !== undefined
          ? {
              label: "Add file",
              onClick: () => onOpenSourcesForData(claimId),
            }
          : undefined
      : undefined;

  async function commitEdit(event: FormEvent) {
    event.preventDefault();
    const trimmed = editDraft.trim();
    if (trimmed === "") {
      setEditError("Hypothesis text cannot be empty.");
      return;
    }
    setIsSavingEdit(true);
    setEditError(undefined);
    try {
      await onEditClaim(claimId, trimmed);
      setIsEditing(false);
    } catch (err) {
      setEditError((err as Error).message);
    } finally {
      setIsSavingEdit(false);
    }
  }

  async function commitDismiss(event: FormEvent) {
    event.preventDefault();
    if (isDismissing) return;
    setIsDismissing(true);
    try {
      await onDismissClaim(claimId, dismissReason.trim() || undefined);
      setIsDismissOpen(false);
      setDismissReason("");
    } finally {
      setIsDismissing(false);
    }
  }

  const isInteractiveCard = !isEditing && !isDismissOpen;

  return (
    <article
      id={`v2-claim-${claimId}`}
      tabIndex={isInteractiveCard ? 0 : undefined}
      role={isInteractiveCard ? "button" : undefined}
      aria-label={isInteractiveCard ? "View hypothesis details" : undefined}
      className={
        isSelected
          ? "v2-finding-card v2-next-test-card v2-finding-card--selected"
          : "v2-finding-card v2-next-test-card"
      }
      onClick={() => {
        if (isInteractiveCard) {
          onInspectClaim(claimId);
        }
      }}
      onKeyDown={(event) => {
        if (!isInteractiveCard || event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onInspectClaim(claimId);
        }
      }}
    >
      {(effectiveNeedsData !== undefined || isPinned || linkedFindingCount > 0) && (
        <div className="v2-finding-head v2-next-test-head">
          <div className="v2-finding-badges">
            {effectiveNeedsData !== undefined && <StatusDot tone="needs-data" label="Needs data" />}
            {isPinned && <PinnedIndicator />}
            {linkedFindingCount > 0 && (
              <span className="v2-hypothesis-linked-badge">
                Linked to {linkedFindingCount} {linkedFindingCount === 1 ? "finding" : "findings"}
              </span>
            )}
          </div>
        </div>
      )}

      {isEditing ? (
        <form
          className="v2-claim-edit-form"
          onClick={(event) => event.stopPropagation()}
          onSubmit={(event) => void commitEdit(event)}
        >
          <textarea
            className="v2-textarea"
            rows={2}
            value={editDraft}
            onChange={(event) => setEditDraft(event.target.value)}
            aria-label="Edit hypothesis"
            autoFocus
          />
          <div className="v2-claim-edit-footer">
            <div className="v2-inline-actions">
              <button
                type="button"
                className="v2-btn v2-btn--ghost v2-btn--sm"
                disabled={isSavingEdit}
                onClick={() => {
                  setIsEditing(false);
                  setEditDraft(evaluatedClaim.claim.text);
                  setEditError(undefined);
                }}
              >
                Cancel
              </button>
              <button type="submit" className="v2-btn v2-btn--primary v2-btn--sm" disabled={isSavingEdit}>
                {isSavingEdit ? "Saving…" : "Save"}
              </button>
            </div>
          </div>
          {editError !== undefined && <p className="v2-inline-error">{editError}</p>}
        </form>
      ) : (
        <p className="v2-claim-prose v2-next-test-prose">
          {renderClaimProse(evaluatedClaim, checks, checkFreshness, onInspectLiveValue)}
        </p>
      )}

      {!isEditing &&
        (isRunningThisRow ? (
          <p className="v2-next-test-running" role="status">
            <Loader2 size={12} className="v2-spin" aria-hidden="true" />
            <span>{isPlanningRun ? "Planning tests…" : "Running…"}</span>
          </p>
        ) : effectiveNeedsData !== undefined ? (
          <p className="v2-next-test-gap">
            {renderCleanProseBadges(resolveCleanProseText(effectiveNeedsData, checks, checkFreshness))}
          </p>
        ) : plannedTestCount > 0 ? (
          <p className="v2-hypothesis-planned-count">
            {plannedTestCount} {plannedTestCount === 1 ? "test" : "tests"} planned
          </p>
        ) : null)}

      {!isRetired && !isEditing && (
        <div className="v2-next-test-actions">
          <ClaimRowActions
            outcomeTone={tone}
            isHypothesis={true}
            hasDataCheck={hasDataCheck}
            plannedTestCount={plannedTestCount}
            isPinned={isPinned}
            isBusy={isBusy || isRunningThisRow}
            isPinBusy={isPinBusy}
            readOnly={readOnly}
            needsDataAction={needsDataAction}
            onChallenge={() => onChallengeClaim(claimId)}
            onTest={() => onTestClaim(claimId)}
            {...(onPlanTests !== undefined ? { onPlanTests: () => onPlanTests(claimId) } : {})}
            onPinToggle={() => onPinClaim(claimId, !isPinned)}
            onStartEdit={() => {
              setEditDraft(evaluatedClaim.claim.text);
              setEditError(undefined);
              setIsEditing(true);
            }}
            onStartDismiss={() => {
              setDismissReason("");
              setIsDismissOpen(true);
            }}
          />
        </div>
      )}

      {isDismissOpen && (
        <form
          className="v2-dismiss-inline-form"
          onClick={(event) => event.stopPropagation()}
          onSubmit={(event) => void commitDismiss(event)}
        >
          <input
            type="text"
            className="v2-input v2-input--sm"
            value={dismissReason}
            onChange={(event) => setDismissReason(event.target.value)}
            placeholder="Optional reason (saved as a Focus rule for future runs)…"
            aria-label="Dismiss reason"
            autoFocus
          />
          <button type="submit" className="v2-btn v2-btn--danger v2-btn--xs" disabled={isDismissing}>
            {isDismissing ? "Dismissing…" : "Dismiss"}
          </button>
          <button
            type="button"
            className="v2-btn v2-btn--ghost v2-btn--xs"
            onClick={() => setIsDismissOpen(false)}
          >
            Cancel
          </button>
        </form>
      )}

      {pendingUpdates.map((change) => (
        <InlinePendingUpdateBanner
          key={change.id}
          change={change}
          isPinned={isPinned}
          checks={checks}
          checkFreshness={checkFreshness}
          isBusy={resolvingChangeIds.has(change.id)}
          readOnly={readOnly}
          onAccept={onAcceptChange}
          onReject={onRejectChange}
        />
      ))}
    </article>
  );
});

interface OtherQuestionLink {
  id: string;
  label: string;
  text: string;
}

interface FindingCardProps {
  evaluatedClaim: EvaluatedClaim;
  allClaims: readonly Claim[];
  checks: Record<string, Check>;
  checkFreshness: Readonly<Record<string, CheckFreshness>>;
  figureByCheckId: ReadonlyMap<string, V2FigureItem>;
  pendingUpdates: TrackedChange[];
  otherQuestionLinks?: OtherQuestionLink[];
  onSelectQuestionTab?: (questionId: string | "all") => void;
  selectedClaimId?: string;
  busyClaimIds: ReadonlySet<string>;
  pinBusyClaimIds: ReadonlySet<string>;
  resolvingChangeIds: ReadonlySet<string>;
  readOnly?: boolean;
  onInspectClaim: (claimId: string, checkId?: string) => void;
  onInspectLiveValue: (claimId: string, checkId: string) => void;
  onOpenFigureLightbox?: (checkId: string) => void;
  onOpenSourcesForData?: (claimId?: string) => void;
  onChallengeClaim: (claimId: string) => Promise<void>;
  onTestClaim: (claimId: string) => Promise<void>;
  onRerunStaleChecks?: (claimId: string) => Promise<void>;
  onConfirmClaimWording?: (claimId: string) => Promise<void>;
  onPinClaim: (claimId: string, pinned: boolean) => Promise<void>;
  onEditClaim: (claimId: string, text: string) => Promise<void>;
  onDismissClaim: (claimId: string, reason?: string) => Promise<void>;
  onAcceptChange: (changeId: string) => Promise<void>;
  onRejectChange: (changeId: string) => Promise<void>;
}

const FindingCard = memo(function FindingCard({
  evaluatedClaim,
  allClaims,
  checks,
  checkFreshness,
  figureByCheckId,
  pendingUpdates,
  otherQuestionLinks,
  onSelectQuestionTab,
  selectedClaimId,
  busyClaimIds,
  pinBusyClaimIds,
  resolvingChangeIds,
  readOnly = false,
  onInspectClaim,
  onInspectLiveValue,
  onOpenFigureLightbox,
  onOpenSourcesForData,
  onChallengeClaim,
  onTestClaim,
  onRerunStaleChecks,
  onConfirmClaimWording,
  onPinClaim,
  onEditClaim,
  onDismissClaim,
  onAcceptChange,
  onRejectChange,
}: FindingCardProps) {
  const [isEditing, setIsEditing] = useState(false);
  const [editText, setEditText] = useState(evaluatedClaim.claim.text);
  const [isSaving, setIsSaving] = useState(false);
  const [editError, setEditError] = useState<string>();
  const [isDismissOpen, setIsDismissOpen] = useState(false);
  const [dismissReason, setDismissReason] = useState("");
  const [isDismissing, setIsDismissing] = useState(false);

  const claimId = evaluatedClaim.claim.id;
  const isSelected = selectedClaimId === claimId;
  const isBusy = busyClaimIds.has(claimId);
  const isPinBusy = pinBusyClaimIds.has(claimId);
  const isPinned = evaluatedClaim.claim.reviewState !== "unreviewed";
  const outcomeTone = resolvePlainOutcomeTone(evaluatedClaim, checks, checkFreshness);
  const outcomeLabel = formatPlainOutcomeLabel(evaluatedClaim, checks, checkFreshness);
  const evidenceSource = formatEvidenceSourceLabel(evaluatedClaim, checks);
  const cleanedEvidenceSource = evidenceSource === "Data check" ? undefined : evidenceSource;
  const testSummary = formatFindingTestSummary(evaluatedClaim, checks);
  const statusSuffix = testSummary ?? cleanedEvidenceSource;
  const hasDataCheck = claimHasDataCheck(evaluatedClaim, checks);
  const hasRerunDataCheck = claimHasRerunDataCheck(evaluatedClaim, checks);
  const hasStaleDataCheck = claimHasActiveStaleOrFailedDataCheck(evaluatedClaim, checks, checkFreshness);
  const hasFreshMeasuredPrimaryCheck = claimHasFreshMeasuredPrimaryCheck(
    evaluatedClaim,
    checks,
    checkFreshness,
  );
  const effectiveNeedsData =
    outcomeTone === "needs-data" ? getEffectiveNeedsData(evaluatedClaim, checks) : undefined;
  const primaryFigure = findPrimaryFigure(evaluatedClaim, checks, checkFreshness, figureByCheckId);
  const robustness = useMemo(
    () => formatRobustnessSummary(evaluatedClaim, checks, checkFreshness, allClaims),
    [evaluatedClaim, checks, checkFreshness, allClaims],
  );
  const isWordingConfirmationOnly =
    evaluatedClaim.needsWordingConfirmation === true &&
    evaluatedClaim.brokenValueRefs.length === 0 &&
    evaluatedClaim.staleReasons.every((reason) => reason === WORDING_EDIT_STALE_REASON);
  const plainStaleReasons = useMemo(() => {
    const rawReasons =
      evaluatedClaim.needsWordingConfirmation === true && onConfirmClaimWording !== undefined
        ? evaluatedClaim.staleReasons.filter((reason) => reason !== WORDING_EDIT_STALE_REASON)
        : evaluatedClaim.staleReasons;
    return formatStaleReasonsPlain(rawReasons, checks);
  }, [evaluatedClaim.needsWordingConfirmation, evaluatedClaim.staleReasons, checks, onConfirmClaimWording]);

  const activeLinkedChecksForWordingConfirm = useMemo(() => {
    if (evaluatedClaim.needsWordingConfirmation !== true) return [];
    const supersededIds = getClaimSupersededCheckIds(evaluatedClaim, checks, checkFreshness);
    const seenIds = new Set<string>();
    const items: Array<{ id: string; title: string; verdictLabel: string }> = [];
    for (const link of evaluatedClaim.claim.evidence) {
      if (supersededIds.has(link.checkId) || seenIds.has(link.checkId)) continue;
      const check = checks[link.checkId];
      if (check === undefined) continue;
      seenIds.add(link.checkId);
      const effectiveVerdict = resolveEffectiveCheckVerdictForClaim(
        evaluatedClaim.claim,
        check,
        allClaims,
        link,
      );
      const isStale = effectiveVerdict === "stale" || checkFreshness[check.id]?.isStale === true;
      const verdictLabel = isStale ? "stale" : effectiveVerdict;
      const cleanTitle = resolveCleanProseText(check.title || check.id, checks, checkFreshness);
      items.push({ id: check.id, title: cleanTitle, verdictLabel });
    }
    return items;
  }, [evaluatedClaim, allClaims, checks, checkFreshness]);

  async function saveEdit(event: FormEvent) {
    event.preventDefault();
    const trimmed = editText.trim();
    if (trimmed === "") {
      setEditError("Finding text cannot be empty.");
      return;
    }
    setIsSaving(true);
    setEditError(undefined);
    try {
      await onEditClaim(claimId, trimmed);
      setIsEditing(false);
    } catch (err) {
      setEditError((err as Error).message);
    } finally {
      setIsSaving(false);
    }
  }

  async function submitDismiss(event: FormEvent) {
    event.preventDefault();
    if (isDismissing) return;
    setIsDismissing(true);
    try {
      await onDismissClaim(claimId, dismissReason.trim() || undefined);
      setIsDismissOpen(false);
      setDismissReason("");
    } finally {
      setIsDismissing(false);
    }
  }

  const isInteractiveCard = !isEditing && !isDismissOpen;

  return (
    <article
      id={`v2-claim-${claimId}`}
      tabIndex={isInteractiveCard ? 0 : undefined}
      role={isInteractiveCard ? "button" : undefined}
      aria-label={isInteractiveCard ? "View finding details" : undefined}
      className={isSelected ? "v2-finding-card v2-finding-card--selected" : "v2-finding-card"}
      onClick={() => {
        if (isInteractiveCard) {
          onInspectClaim(claimId);
        }
      }}
      onKeyDown={(event) => {
        if (!isInteractiveCard || event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onInspectClaim(claimId);
        }
      }}
    >
      <div className="v2-finding-head">
        <div className="v2-finding-badges">
          <StatusDot tone={outcomeTone} label={outcomeLabel} suffix={statusSuffix} />
          {isPinned && <PinnedIndicator />}
          {otherQuestionLinks !== undefined &&
            otherQuestionLinks.length > 0 &&
            onSelectQuestionTab !== undefined &&
            (otherQuestionLinks.length === 1 ? (
              <button
                type="button"
                className="v2-also-answers-link"
                title={otherQuestionLinks[0]!.text}
                onClick={(event) => {
                  event.stopPropagation();
                  onSelectQuestionTab(otherQuestionLinks[0]!.id);
                }}
              >
                Also answers {otherQuestionLinks[0]!.label}
              </button>
            ) : (
              <span
                className="v2-also-answers-group"
                onClick={(event) => event.stopPropagation()}
              >
                <span>Also answers</span>
                {otherQuestionLinks.map((other, idx) => (
                  <Fragment key={other.id}>
                    {idx > 0 && <span aria-hidden="true">·</span>}
                    <button
                      type="button"
                      className="v2-also-answers-link"
                      title={other.text}
                      onClick={() => onSelectQuestionTab(other.id)}
                    >
                      {other.label}
                    </button>
                  </Fragment>
                ))}
              </span>
            ))}
        </div>

        <ClaimRowActions
          outcomeTone={outcomeTone}
          isHypothesis={false}
          isWordingConfirmationOnly={isWordingConfirmationOnly}
          hasDataCheck={hasDataCheck}
          hasFreshMeasuredPrimaryCheck={hasFreshMeasuredPrimaryCheck}
          hasStaleDataCheck={hasStaleDataCheck}
          isPinned={isPinned}
          isBusy={isBusy}
          isPinBusy={isPinBusy}
          readOnly={readOnly}
          onChallenge={() => onChallengeClaim(claimId)}
          onTest={() => onTestClaim(claimId)}
          {...(onRerunStaleChecks !== undefined && hasRerunDataCheck
            ? { onRerun: () => onRerunStaleChecks(claimId) }
            : {})}
          onPinToggle={() => onPinClaim(claimId, !isPinned)}
          onStartEdit={() => {
            setEditText(evaluatedClaim.claim.text);
            setEditError(undefined);
            setIsEditing(true);
          }}
          onStartDismiss={() => {
            setDismissReason("");
            setIsDismissOpen(true);
          }}
        />
      </div>

      {isEditing ? (
        <form
          className="v2-claim-edit-form"
          onClick={(event) => event.stopPropagation()}
          onSubmit={(event) => void saveEdit(event)}
        >
          <textarea
            className="v2-textarea"
            rows={3}
            value={editText}
            onChange={(event) => setEditText(event.target.value)}
            aria-label="Edit finding prose"
            autoFocus
          />
          <div className="v2-claim-edit-footer">
            <div className="v2-inline-actions">
              <button
                type="button"
                className="v2-btn v2-btn--ghost v2-btn--sm"
                disabled={isSaving}
                onClick={() => {
                  setIsEditing(false);
                  setEditText(evaluatedClaim.claim.text);
                  setEditError(undefined);
                }}
              >
                Cancel
              </button>
              <button type="submit" className="v2-btn v2-btn--primary v2-btn--sm" disabled={isSaving}>
                {isSaving ? "Saving…" : "Save"}
              </button>
            </div>
          </div>
          {editError !== undefined && <p className="v2-inline-error">{editError}</p>}
        </form>
      ) : (
        <p className="v2-claim-prose">
          {renderClaimProse(evaluatedClaim, checks, checkFreshness, onInspectLiveValue)}
        </p>
      )}

      {effectiveNeedsData !== undefined && (
        <div className="v2-needs-data-callout" role="note" onClick={(event) => event.stopPropagation()}>
          <HelpCircle size={13} strokeWidth={2.1} aria-hidden="true" />
          <span className="v2-needs-data-text">
            <strong>Needs data:</strong>{" "}
            {renderCleanProseBadges(resolveCleanProseText(effectiveNeedsData, checks, checkFreshness))}
          </span>
          {onOpenSourcesForData !== undefined && (
            <button
              type="button"
              className="v2-needs-data-link"
              onClick={(event) => {
                event.stopPropagation();
                onOpenSourcesForData(claimId);
              }}
            >
              Add data
            </button>
          )}
        </div>
      )}

      {evaluatedClaim.needsWordingConfirmation === true && onConfirmClaimWording !== undefined && (
        <div
          className="v2-wording-confirm-banner"
          role="note"
          onClick={(event) => event.stopPropagation()}
        >
          <div className="v2-wording-confirm-text">
            <span>
              Wording changed after checks ran. Confirm that the current wording matches the linked checks.
            </span>
            {activeLinkedChecksForWordingConfirm.length > 0 && (
              <div
                className="v2-wording-confirm-checks"
                aria-label="Linked checks to confirm"
                style={{ marginTop: "4px", fontSize: "11.5px", opacity: 0.92 }}
              >
                <strong>Linked checks:</strong>{" "}
                {activeLinkedChecksForWordingConfirm
                  .map((item) => `${item.title} (${item.verdictLabel})`)
                  .join(" · ")}
              </div>
            )}
            {(isEditing || isSaving) && (
              <div
                className="v2-wording-confirm-hint"
                style={{ marginTop: "4px", fontSize: "11.5px", fontWeight: 600 }}
              >
                Save your wording edit first.
              </div>
            )}
          </div>
          <button
            type="button"
            className="v2-btn v2-btn--primary v2-btn--xs"
            disabled={readOnly || isBusy || isEditing || isSaving}
            title={isEditing || isSaving ? "Save your wording edit first" : undefined}
            onClick={() => void onConfirmClaimWording(claimId)}
          >
            {isBusy && <Loader2 size={11} className="v2-spin" aria-hidden="true" />}
            Confirm matches checks
          </button>
        </div>
      )}

      {evaluatedClaim.rejectedOnEarlierWording === true && (
        <p className="v2-wording-note v2-wording-note--rejected" role="note">
          {formatClaimWhySentence(evaluatedClaim, checks, checkFreshness, allClaims)}
        </p>
      )}

      {evaluatedClaim.rejectedOnEarlierWording !== true &&
        claimHasReplicationGapExplanation(evaluatedClaim, checks, checkFreshness) && (
          <p className="v2-wording-note" role="note">
            {formatClaimWhySentence(evaluatedClaim, checks, checkFreshness, allClaims)}
          </p>
        )}

      {primaryFigure !== undefined && primaryFigure.figureUrl !== undefined && (() => {
        const figTitle = resolveCleanProseText(primaryFigure.checkTitle, checks, checkFreshness);
        return (
          <figure className="v2-claim-figure" onClick={(event) => event.stopPropagation()}>
            <button
              type="button"
              className="v2-figure-surface v2-figure-surface--inline"
              onClick={(event) => {
                event.stopPropagation();
                onOpenFigureLightbox?.(primaryFigure.checkId);
              }}
              aria-label={`Open figure ${figTitle}`}
            >
              <img src={primaryFigure.figureUrl} alt={figTitle} className="v2-figure-img" loading="lazy" />
            </button>
          </figure>
        );
      })()}

      {robustness !== undefined && robustness.tone !== "ok" && (
        <button
          type="button"
          className={`v2-robustness-strip v2-robustness-strip--${robustness.tone}`}
          onClick={(event) => {
            event.stopPropagation();
            onInspectClaim(claimId, robustness.checkIds[0]);
          }}
        >
          <ShieldAlert size={13} strokeWidth={2} aria-hidden="true" />
          <span>{robustness.label}</span>
        </button>
      )}

      {plainStaleReasons.length > 0 && (
        <ul className="v2-stale-inline-notes" aria-label="Rerun reasons">
          {plainStaleReasons.map((reason, idx) => (
            <li key={idx}>{reason}</li>
          ))}
        </ul>
      )}

      {isDismissOpen && (
        <form
          className="v2-dismiss-inline-form"
          onClick={(event) => event.stopPropagation()}
          onSubmit={(event) => void submitDismiss(event)}
        >
          <input
            type="text"
            className="v2-input v2-input--sm"
            value={dismissReason}
            onChange={(event) => setDismissReason(event.target.value)}
            placeholder="Optional reason (saved as a Focus rule for future runs)…"
            aria-label="Dismiss reason"
            autoFocus
          />
          <button type="submit" className="v2-btn v2-btn--danger v2-btn--xs" disabled={isDismissing}>
            {isDismissing ? "Dismissing…" : "Dismiss"}
          </button>
          <button
            type="button"
            className="v2-btn v2-btn--ghost v2-btn--xs"
            onClick={() => setIsDismissOpen(false)}
          >
            Cancel
          </button>
        </form>
      )}

      {pendingUpdates.map((change) => (
        <InlinePendingUpdateBanner
          key={change.id}
          change={change}
          isPinned={isPinned}
          checks={checks}
          checkFreshness={checkFreshness}
          isBusy={resolvingChangeIds.has(change.id)}
          readOnly={readOnly}
          onAccept={onAcceptChange}
          onReject={onRejectChange}
        />
      ))}
    </article>
  );
});

function buildInitialDirectionSelections(
  questions: readonly DirectionQuestion[],
): Record<string, string> {
  const initial: Record<string, string> = {};
  for (const q of questions) {
    const recommended = q.options.find((opt) => opt.recommended === true) ?? q.options[0];
    if (recommended !== undefined) {
      initial[q.id] = recommended.id;
    }
  }
  return initial;
}

interface DirectionGrillCardProps {
  projectId: string;
  directionBrief: ProjectDirectionBrief;
  resolvedOverview?: string;
  checks: Record<string, Check>;
  checkFreshness: Readonly<Record<string, CheckFreshness>>;
  allowWebSearch: boolean;
  readOnly?: boolean;
  onResolveDirectionGrill: (req: Omit<V2ResolveDirectionRequest, "choice">) => Promise<void>;
}

function DirectionGrillCard({
  projectId,
  directionBrief,
  resolvedOverview,
  checks,
  checkFreshness,
  allowWebSearch,
  readOnly = false,
  onResolveDirectionGrill,
}: DirectionGrillCardProps) {
  const [selectedByQuestion, setSelectedByQuestion] = useState<Record<string, string>>(() =>
    buildInitialDirectionSelections(directionBrief.questions),
  );
  const [otherTextByQuestion, setOtherTextByQuestion] = useState<Record<string, string>>({});
  const [isApplying, setIsApplying] = useState(false);
  const [pickingOptionId, setPickingOptionId] = useState<string>();
  const [localError, setLocalError] = useState<string>();

  // Reset radio selections and custom inputs whenever a new direction brief is generated or project changes.
  useEffect(() => {
    setSelectedByQuestion(buildInitialDirectionSelections(directionBrief.questions));
    setOtherTextByQuestion({});
    setPickingOptionId(undefined);
    setLocalError(undefined);
  }, [projectId, directionBrief.createdAt]);

  const resolveInline = (raw: string): string => resolveCleanProseText(raw, checks, checkFreshness);

  async function handlePickQuestionCard(questionId: string, optionId: string) {
    if (isApplying) return;
    setIsApplying(true);
    setPickingOptionId(optionId);
    setLocalError(undefined);
    try {
      await onResolveDirectionGrill({
        action: "apply",
        answers: { [questionId]: { optionId } },
        allowWebSearch,
      });
    } catch (err) {
      setLocalError((err as Error).message);
    } finally {
      setIsApplying(false);
      setPickingOptionId(undefined);
    }
  }

  async function handleSubmitCustomDirectionQuestion(questionId: string, event: FormEvent) {
    event.preventDefault();
    const trimmed = (otherTextByQuestion[questionId] ?? "").trim();
    if (trimmed === "" || isApplying) return;
    setIsApplying(true);
    setLocalError(undefined);
    try {
      await onResolveDirectionGrill({
        action: "apply",
        answers: { [questionId]: { otherText: trimmed } },
        allowWebSearch,
      });
    } catch (err) {
      setLocalError((err as Error).message);
    } finally {
      setIsApplying(false);
    }
  }

  async function handleApply() {
    if (isApplying) return;
    setIsApplying(true);
    setLocalError(undefined);
    try {
      const answers: Record<string, DirectionAnswer> = {};
      for (const q of directionBrief.questions) {
        const trimmedOther = (otherTextByQuestion[q.id] ?? "").trim();
        if (trimmedOther !== "") {
          answers[q.id] = { otherText: trimmedOther };
        } else {
          const fallbackOpt = q.options.find((opt) => opt.recommended === true) ?? q.options[0];
          const chosenOptionId = selectedByQuestion[q.id] ?? fallbackOpt?.id;
          if (chosenOptionId !== undefined) {
            answers[q.id] = { optionId: chosenOptionId };
          }
        }
      }
      await onResolveDirectionGrill({ action: "apply", answers, allowWebSearch });
    } finally {
      setIsApplying(false);
    }
  }

  function selectOption(questionId: string, optionId: string) {
    setSelectedByQuestion((prev) => ({ ...prev, [questionId]: optionId }));
    setOtherTextByQuestion((prev) => {
      if ((prev[questionId] ?? "") === "") return prev;
      return { ...prev, [questionId]: "" };
    });
  }

  const isBusy = isApplying || readOnly;
  const isQuestionSelectionOnly =
    directionBrief.questions.length === 1 &&
    directionBrief.questions[0]!.effect === "sets-question";

  if (isQuestionSelectionOnly) {
    const q = directionBrief.questions[0]!;
    const customDraft = otherTextByQuestion[q.id] ?? "";
    return (
      <section className="v2-direction-card v2-direction-card--cards" aria-label="Pick a direction to investigate">
        {resolvedOverview !== undefined && (
          <div className="v2-source-overview v2-direction-overview">
            <span className="v2-doc-kicker">Source overview</span>
            {renderStructuredOverview(resolvedOverview)}
          </div>
        )}

        <div className="v2-direction-cards-block">
          <span className="v2-doc-kicker">Pick a direction to investigate</span>
          <div className="v2-suggested-cards">
            {q.options.map((opt) => {
              const resolvedLabel = resolveInline(opt.label);
              const isPicking = pickingOptionId === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  className="v2-suggested-card"
                  disabled={isBusy}
                  onClick={() => void handlePickQuestionCard(q.id, opt.id)}
                >
                  <Sparkles size={14} strokeWidth={2} className="v2-accent-icon" aria-hidden="true" />
                  <span className="v2-suggested-card-body">
                    <span className="v2-suggested-card-text">{resolvedLabel}</span>
                    {opt.recommended === true && (
                      <span className="v2-suggested-card-rec">Recommended</span>
                    )}
                  </span>
                  {isPicking && <Loader2 size={13} className="v2-spin" aria-hidden="true" />}
                </button>
              );
            })}
          </div>

          <form
            className="v2-custom-question-form"
            onSubmit={(event) => void handleSubmitCustomDirectionQuestion(q.id, event)}
          >
            <input
              type="text"
              className="v2-input"
              value={customDraft}
              disabled={isBusy}
              onChange={(event) =>
                setOtherTextByQuestion((prev) => ({
                  ...prev,
                  [q.id]: event.target.value,
                }))
              }
              placeholder="Or type your own question…"
              aria-label="Or type your own question"
            />
            <button
              type="submit"
              className="v2-btn v2-btn--primary v2-btn--sm"
              disabled={isBusy || customDraft.trim() === ""}
            >
              {isApplying && pickingOptionId === undefined && (
                <Loader2 size={12} className="v2-spin" aria-hidden="true" />
              )}
              Continue
            </button>
          </form>
        </div>

        {localError !== undefined && <p className="v2-inline-error">{localError}</p>}
      </section>
    );
  }

  return (
    <section className="v2-direction-card" aria-label="Align your direction">
      <div className="v2-direction-header">
        <div className="v2-direction-heading-row">
          <Compass size={16} strokeWidth={2} className="v2-accent-icon" aria-hidden="true" />
          <h2 className="v2-direction-title">Align your direction</h2>
        </div>
      </div>

      {resolvedOverview !== undefined && (
        <div className="v2-source-overview v2-direction-overview">
          <span className="v2-doc-kicker">Source overview</span>
          {renderStructuredOverview(resolvedOverview)}
        </div>
      )}

      <div className="v2-direction-questions">
        {directionBrief.questions.map((question) => {
          const resolvedPrompt = resolveInline(question.prompt);
          const defaultOptionId =
            (question.options.find((opt) => opt.recommended === true) ?? question.options[0])?.id;
          const activeOptionId = selectedByQuestion[question.id] ?? defaultOptionId;
          const otherDraft = otherTextByQuestion[question.id] ?? "";
          const isOtherActive = otherDraft.trim() !== "";

          return (
            <div key={question.id} className="v2-direction-question">
              <div className="v2-direction-question-head">
                <p className="v2-direction-question-prompt">{resolvedPrompt}</p>
              </div>

              <div
                className="v2-direction-options"
                role="radiogroup"
                aria-label={resolvedPrompt}
              >
                {question.options.map((opt, optIdx) => {
                  const isSelected = !isOtherActive && activeOptionId === opt.id;
                  const resolvedLabel = resolveInline(opt.label);
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={isSelected}
                      disabled={isBusy}
                      className={
                        isSelected
                          ? "v2-direction-option v2-direction-option--selected"
                          : "v2-direction-option"
                      }
                      onClick={() => selectOption(question.id, opt.id)}
                      onKeyDown={(event) => {
                        let nextIndex: number | undefined;
                        if (event.key === "ArrowDown" || event.key === "ArrowRight") {
                          nextIndex = (optIdx + 1) % question.options.length;
                        } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
                          nextIndex = (optIdx - 1 + question.options.length) % question.options.length;
                        }
                        if (nextIndex === undefined) return;
                        event.preventDefault();
                        const targetOpt = question.options[nextIndex];
                        if (targetOpt !== undefined) {
                          selectOption(question.id, targetOpt.id);
                          (
                            event.currentTarget.parentElement?.querySelectorAll('[role="radio"]')[
                              nextIndex
                            ] as HTMLElement | undefined
                          )?.focus();
                        }
                      }}
                    >
                      <span className="v2-direction-radio-dot" aria-hidden="true" />
                      <span className="v2-direction-option-label">{resolvedLabel}</span>
                      {opt.recommended === true && (
                        <span className="v2-direction-recommended-pill">Recommended</span>
                      )}
                    </button>
                  );
                })}
              </div>

              <div className="v2-direction-other-row">
                <input
                  type="text"
                  className={
                    isOtherActive
                      ? "v2-input v2-direction-other-input v2-direction-other-input--active"
                      : "v2-input v2-direction-other-input"
                  }
                  value={otherDraft}
                  disabled={isBusy}
                  placeholder="Other…"
                  aria-label={`Other answer for: ${resolvedPrompt}`}
                  onChange={(event) =>
                    setOtherTextByQuestion((prev) => ({
                      ...prev,
                      [question.id]: event.target.value,
                    }))
                  }
                />
                {isOtherActive && (
                  <span className="v2-direction-other-badge">Custom</span>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {localError !== undefined && <p className="v2-inline-error">{localError}</p>}

      <div className="v2-direction-footer v2-direction-footer--end">
        <div className="v2-direction-actions">
          <button
            type="button"
            className="v2-btn v2-btn--primary"
            disabled={isBusy}
            onClick={() => void handleApply()}
          >
            {isApplying ? (
              <Loader2 size={13} className="v2-spin" aria-hidden="true" />
            ) : (
              <Play size={13} strokeWidth={2.2} aria-hidden="true" />
            )}
            {isQuestionSelectionOnly ? "Continue" : "Start investigation"}
          </button>
        </div>
      </div>
    </section>
  );
}

function isSafeHttpUrl(url: string | undefined): url is string {
  if (url === undefined) return false;
  return /^https?:\/\//i.test(url.trim());
}

interface RecommendationListProps {
  recommendations: readonly RecommendedSourceRecord[];
  busyRecIds: ReadonlySet<string>;
  allowWebSearch: boolean;
  readOnly?: boolean;
  onAddRecommendation?: (recId: string) => Promise<void>;
  onDismissRecommendation?: (recId: string) => Promise<void>;
  onMarkRecBusy: (recId: string, busy: boolean) => void;
}

function RecommendationList({
  recommendations,
  busyRecIds,
  allowWebSearch,
  readOnly = false,
  onAddRecommendation,
  onDismissRecommendation,
  onMarkRecBusy,
}: RecommendationListProps) {
  function runAdd(recId: string) {
    if (onAddRecommendation === undefined || !allowWebSearch || readOnly) return;
    onMarkRecBusy(recId, true);
    void onAddRecommendation(recId)
      .catch(() => {})
      .finally(() => onMarkRecBusy(recId, false));
  }

  return (
    <ul className="v2-rec-list">
      {recommendations.map((rec) => {
        const isRecBusy = busyRecIds.has(rec.id);
        const canDirectAdd = rec.directFetchable !== false && onAddRecommendation !== undefined;
        const isAddDisabled = isRecBusy || !allowWebSearch || readOnly;
        const safeUrl = isSafeHttpUrl(rec.url) ? rec.url : undefined;
        const metaParts = [
          rec.kind === "table" ? "Dataset" : "Paper",
          ...(rec.host !== undefined && rec.host.trim() !== "" ? [rec.host.trim()] : []),
          ...(rec.accession !== undefined && rec.accession.trim() !== "" ? [rec.accession.trim()] : []),
        ];
        return (
          <li key={rec.id} className="v2-rec-row">
            <div className="v2-rec-main">
              <div className="v2-rec-head">
                <span className="v2-rec-title">{rec.title}</span>
              </div>
              <div className="v2-rec-meta-line">{metaParts.join(" · ")}</div>
              {rec.reason.trim() !== "" && (
                <p className="v2-rec-reason" title={rec.reason.trim()}>
                  {rec.reason.trim()}
                </p>
              )}
              {rec.directFetchable === false && (
                <p className="v2-rec-manual-hint">Download and add via Sources above</p>
              )}
              {rec.fetchNote !== undefined && rec.fetchNote.trim() !== "" && (
                <p className="v2-rec-note">{rec.fetchNote.trim()}</p>
              )}
            </div>
            <div className="v2-rec-actions">
              {canDirectAdd && (
                <button
                  type="button"
                  className="v2-btn v2-btn--primary v2-btn--xs"
                  disabled={isAddDisabled}
                  title={
                    readOnly
                      ? "Read-only folder mismatch"
                      : !allowWebSearch
                        ? "Web search is off — turn on Web search to add online sources"
                        : undefined
                  }
                  onClick={() => runAdd(rec.id)}
                >
                  {isRecBusy ? (
                    <>
                      <Loader2 size={11} className="v2-spin" aria-hidden="true" />
                      Reading…
                    </>
                  ) : (
                    <>
                      <Plus size={11} aria-hidden="true" />
                      Add
                    </>
                  )}
                </button>
              )}
              {safeUrl !== undefined && (
                <a
                  href={safeUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={
                    canDirectAdd
                      ? "v2-btn v2-btn--secondary v2-btn--xs"
                      : "v2-btn v2-btn--primary v2-btn--xs"
                  }
                  onClick={(event) => {
                    event.preventDefault();
                    openExternalUrlSafely(safeUrl);
                  }}
                >
                  <ExternalLink size={11} aria-hidden="true" />
                  Open
                </a>
              )}
              {onDismissRecommendation !== undefined && (
                <button
                  type="button"
                  className="v2-btn v2-btn--ghost v2-btn--xs"
                  disabled={isRecBusy || readOnly}
                  onClick={() => void onDismissRecommendation(rec.id)}
                >
                  Dismiss
                </button>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

export function DraftDocument({
  evaluated,
  sources,
  figures,
  activeRuns,
  overviewSummary,
  suggestedQuestions,
  directionBrief,
  allowWebSearch,
  answerSummary,
  questions,
  staleQuestionAnswerIds = EMPTY_STRING_ARRAY,
  selectedQuestionId,
  questionSuggestion,
  previousQuestion,
  recommendedSources = EMPTY_RECOMMENDED_SOURCES,
  selectedClaimId,
  activeDocTab,
  onChangeDocTab,
  onUpdateMeta,
  onSelectQuestion,
  onSelectQuestionTab,
  onAddQuestion,
  onEditQuestion,
  onResolveQuestionSuggestion,
  onToggleAllowWebSearch,
  onStartDirectionGrill,
  onResolveDirectionGrill,
  onAddSources,
  onOpenSourcesForData,
  onRecommendSources,
  onAddRecommendation,
  onDismissRecommendation,
  onEditClaim,
  onPinClaim,
  onDismissClaim,
  onRestoreClaim,
  onConfirmClaimWording,
  onRefreshAnswer,
  onAcceptChange,
  onRejectChange,
  onInspectClaim,
  onInspectLiveValue,
  onChallengeClaim,
  onTestClaim,
  onPlanTests,
  onRerunStaleChecks,
  onTestAllNextTests,
  onSearchForClaim,
  onOpenFigureLightbox,
  onStopRuns,
  readOnly = false,
  onAddHypothesis,
}: DraftDocumentProps) {
  const { project } = evaluated;
  const [editingQuestion, setEditingQuestion] = useState(false);
  const [questionDraft, setQuestionDraft] = useState(project.question);
  const [customQuestionDraft, setCustomQuestionDraft] = useState("");
  const [selectingQuestion, setSelectingQuestion] = useState<string>();
  const [savingMeta, setSavingMeta] = useState(false);
  const [metaError, setMetaError] = useState<string>();
  const [isAddingQuestion, setIsAddingQuestion] = useState(false);
  const [newQuestionDraft, setNewQuestionDraft] = useState("");
  const [addingQuestionMode, setAddingQuestionMode] = useState<"add" | "run">();

  const [resolvingChangeIds, setResolvingChangeIds] = useState<ReadonlySet<string>>(() => new Set());
  const [busyClaimIds, setBusyClaimIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pinBusyClaimIds, setPinBusyClaimIds] = useState<ReadonlySet<string>>(() => new Set());
  const [isStartingDirection, setIsStartingDirection] = useState(false);
  const [isRefreshingRecs, setIsRefreshingRecs] = useState(false);
  const [isTogglingWeb, setIsTogglingWeb] = useState(false);
  const [isTestingAll, setIsTestingAll] = useState(false);
  const [isRerunningStaleAnswer, setIsRerunningStaleAnswer] = useState(false);
  const [refreshingAnswerIds, setRefreshingAnswerIds] = useState<ReadonlySet<string>>(() => new Set());
  const [busyRecIds, setBusyRecIds] = useState<ReadonlySet<string>>(() => new Set());
  const [isAddingTopHypothesis, setIsAddingTopHypothesis] = useState(false);
  const [isResolvingQuestionSuggestion, setIsResolvingQuestionSuggestion] = useState(false);
  const [internalDocTab, setInternalDocTab] = useState<DocTab>("findings");
  const docTabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const questionTabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const currentDocTab: DocTab = activeDocTab ?? internalDocTab;
  const selectDocTab = (tab: DocTab) => {
    if (onChangeDocTab !== undefined) {
      onChangeDocTab(tab);
    } else {
      setInternalDocTab(tab);
    }
  };
  const docTabOrder: readonly DocTab[] = ["findings", "hypotheses", "recommendations"];
  const handleDocTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    let nextIndex: number | undefined;
    if (event.key === "ArrowRight") {
      nextIndex = (currentIndex + 1) % docTabOrder.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (currentIndex - 1 + docTabOrder.length) % docTabOrder.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = docTabOrder.length - 1;
    }
    if (nextIndex === undefined) return;
    event.preventDefault();
    selectDocTab(docTabOrder[nextIndex]!);
    docTabRefs.current[nextIndex]?.focus();
  };

  const projectQuestions = useMemo((): ProjectQuestion[] => {
    const raw =
      questions !== undefined && questions.length > 0
        ? questions
        : project.questions !== undefined && project.questions.length > 0
          ? project.questions
          : undefined;
    if (raw !== undefined) return raw;
    if (project.question.trim() !== "" || (answerSummary !== undefined && answerSummary.trim() !== "")) {
      return [
        {
          id: "q-1",
          text: project.question,
          ...(answerSummary !== undefined ? { answerSummary } : {}),
          ...(previousQuestion !== undefined ? { previousQuestion } : {}),
          createdAt: project.createdAt,
          updatedAt: project.updatedAt,
        },
      ];
    }
    return [];
  }, [questions, project.questions, project.question, project.createdAt, project.updatedAt, answerSummary, previousQuestion]);

  const primaryQuestionId = projectQuestions[0]?.id ?? "q-1";
  const hasMultipleQuestions = projectQuestions.length >= 2;
  const questionTabIds = useMemo(
    (): Array<string | "all"> => [...projectQuestions.map((q) => q.id), "all"],
    [projectQuestions],
  );
  const handleQuestionTabKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    currentIndex: number,
  ) => {
    if (questionTabIds.length === 0) return;
    let nextIndex: number | undefined;
    if (event.key === "ArrowRight") {
      nextIndex = (currentIndex + 1) % questionTabIds.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (currentIndex - 1 + questionTabIds.length) % questionTabIds.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = questionTabIds.length - 1;
    }
    if (nextIndex === undefined) return;
    event.preventDefault();
    onSelectQuestionTab?.(questionTabIds[nextIndex]!);
    questionTabRefs.current[nextIndex]?.focus();
  };
  const effectiveSelectedQuestionId: string | "all" =
    hasMultipleQuestions && selectedQuestionId === "all"
      ? "all"
      : selectedQuestionId !== undefined &&
          selectedQuestionId !== "all" &&
          projectQuestions.some((q) => q.id === selectedQuestionId)
        ? selectedQuestionId
        : primaryQuestionId;

  const activeQuestion = useMemo(
    () =>
      effectiveSelectedQuestionId === "all"
        ? undefined
        : (projectQuestions.find((q) => q.id === effectiveSelectedQuestionId) ?? projectQuestions[0]),
    [effectiveSelectedQuestionId, projectQuestions],
  );

  const activeQuestionText = activeQuestion?.text ?? project.question;
  const activeQuestionIndex = useMemo(
    () => (activeQuestion !== undefined ? projectQuestions.findIndex((q) => q.id === activeQuestion.id) : -1),
    [activeQuestion, projectQuestions],
  );
  const activeQuestionLabel = activeQuestionIndex >= 0 ? `Q${activeQuestionIndex + 1}` : undefined;

  const questionInfoById = useMemo(() => {
    const map = new Map<string, { id: string; label: string; text: string }>();
    projectQuestions.forEach((q, idx) => {
      map.set(q.id, {
        id: q.id,
        label: `Q${idx + 1}`,
        text: resolveCleanProseText(q.text, project.checks, evaluated.checkFreshness),
      });
    });
    return map;
  }, [projectQuestions, project.checks, evaluated.checkFreshness]);

  const staleAnswerIdSet = useMemo(
    () => new Set(staleQuestionAnswerIds),
    [staleQuestionAnswerIds],
  );

  const figureByCheckId = useMemo(() => {
    const map = new Map<string, V2FigureItem>();
    for (const fig of figures) {
      map.set(fig.checkId, fig);
    }
    return map;
  }, [figures]);

  const activeClaims = useMemo(
    () => evaluated.claims.filter((item) => item.claim.retiredAt === undefined),
    [evaluated.claims],
  );

  const activeClaimIds = useMemo(
    () => new Set(activeClaims.map((item) => item.claim.id)),
    [activeClaims],
  );

  const visibleEvaluatedClaims = useMemo(() => {
    if (!hasMultipleQuestions || effectiveSelectedQuestionId === "all") {
      return evaluated.claims;
    }
    return evaluated.claims.filter((item) =>
      getClaimQuestionIds(item.claim, primaryQuestionId).includes(effectiveSelectedQuestionId),
    );
  }, [evaluated.claims, hasMultipleQuestions, effectiveSelectedQuestionId, primaryQuestionId]);

  const {
    mainFindings,
    backgroundFindings,
    hypothesisClaims,
    retiredOtherClaims,
  } = useMemo(
    () => partitionDocumentClaims(visibleEvaluatedClaims, project.checks, evaluated.checkFreshness),
    [visibleEvaluatedClaims, project.checks, evaluated.checkFreshness],
  );

  const otherQuestionLinksByClaimId = useMemo(() => {
    const map = new Map<string, OtherQuestionLink[]>();
    if (!hasMultipleQuestions || effectiveSelectedQuestionId === "all") return map;
    for (const item of visibleEvaluatedClaims) {
      const linkedIds = getClaimQuestionIds(item.claim, primaryQuestionId);
      const links: OtherQuestionLink[] = [];
      for (const qid of linkedIds) {
        if (qid === effectiveSelectedQuestionId) continue;
        const info = questionInfoById.get(qid);
        if (info !== undefined) {
          links.push(info);
        }
      }
      if (links.length > 0) {
        map.set(item.claim.id, links);
      }
    }
    return map;
  }, [hasMultipleQuestions, effectiveSelectedQuestionId, visibleEvaluatedClaims, primaryQuestionId, questionInfoById]);

  // Split pending changes into inline updates on active findings vs legacy add-claim proposals.
  const { pendingByClaimId, legacyAddClaimChanges } = useMemo(() => {
    const byClaim = new Map<string, TrackedChange[]>();
    const legacyAdd: TrackedChange[] = [];
    for (const change of evaluated.pendingChanges) {
      if (change.kind !== "add-claim" && activeClaimIds.has(change.claimId)) {
        const list = byClaim.get(change.claimId);
        if (list !== undefined) {
          list.push(change);
        } else {
          byClaim.set(change.claimId, [change]);
        }
      } else if (change.kind === "add-claim") {
        legacyAdd.push(change);
      }
    }
    return { pendingByClaimId: byClaim, legacyAddClaimChanges: legacyAdd };
  }, [evaluated.pendingChanges, activeClaimIds]);

  const resolvedOverview = useMemo(() => {
    if (overviewSummary === undefined || overviewSummary.trim() === "") return undefined;
    return resolveCleanProseText(overviewSummary.trim(), project.checks, evaluated.checkFreshness);
  }, [overviewSummary, project.checks, evaluated.checkFreshness]);

  const activeAnswerRaw = useMemo(() => {
    if (effectiveSelectedQuestionId === "all") return undefined;
    const raw =
      activeQuestion?.answerSummary ??
      (activeQuestion === undefined || activeQuestion.id === primaryQuestionId
        ? answerSummary
        : undefined);
    return raw !== undefined && raw.trim() !== "" ? raw.trim() : undefined;
  }, [effectiveSelectedQuestionId, activeQuestion, primaryQuestionId, answerSummary]);

  const resolvedAnswer = useMemo(() => {
    if (activeAnswerRaw === undefined) return undefined;
    return resolveCleanProseText(activeAnswerRaw, project.checks, evaluated.checkFreshness);
  }, [activeAnswerRaw, project.checks, evaluated.checkFreshness]);

  const isQuestionAnswerStale = useCallback(
    (question: ProjectQuestion | undefined): boolean => {
      if (question === undefined) return false;
      return staleAnswerIdSet.has(question.id) || isQuestionAnswerBasisStale(evaluated, question);
    },
    [staleAnswerIdSet, evaluated],
  );

  const isActiveAnswerStale = useMemo(
    () => isQuestionAnswerStale(activeQuestion),
    [isQuestionAnswerStale, activeQuestion],
  );

  const allAnsweredQuestions = useMemo(() => {
    if (effectiveSelectedQuestionId !== "all") return [];
    const results: Array<{ question: ProjectQuestion; index: number; resolved: string }> = [];
    projectQuestions.forEach((q, index) => {
      const raw = q.answerSummary ?? (index === 0 ? answerSummary : undefined);
      if (raw !== undefined && raw.trim() !== "") {
        results.push({
          question: q,
          index,
          resolved: resolveCleanProseText(raw.trim(), project.checks, evaluated.checkFreshness),
        });
      }
    });
    return results;
  }, [effectiveSelectedQuestionId, projectQuestions, answerSummary, project.checks, evaluated.checkFreshness]);

  const resolvedQuestion = useMemo(
    () => resolveCleanProseText(activeQuestionText, project.checks, evaluated.checkFreshness),
    [activeQuestionText, project.checks, evaluated.checkFreshness],
  );

  const resolvedQuestionSuggestionText = useMemo(() => {
    const raw = questionSuggestion?.text?.trim();
    if (raw === undefined || raw === "") return undefined;
    return resolveCleanProseText(raw, project.checks, evaluated.checkFreshness).trim();
  }, [questionSuggestion?.text, project.checks, evaluated.checkFreshness]);

  const resolvedQuestionSuggestionRationale = useMemo(() => {
    const raw = questionSuggestion?.rationale?.trim();
    if (raw === undefined || raw === "") return undefined;
    return resolveCleanProseText(raw, project.checks, evaluated.checkFreshness).trim();
  }, [questionSuggestion?.rationale, project.checks, evaluated.checkFreshness]);

  const activePreviousQuestionRaw =
    effectiveSelectedQuestionId === "all"
      ? undefined
      : (activeQuestion?.previousQuestion ??
          (activeQuestion === undefined || activeQuestion.id === primaryQuestionId
            ? previousQuestion
            : undefined));

  const resolvedPreviousQuestion = useMemo(() => {
    const raw = activePreviousQuestionRaw?.trim();
    if (raw === undefined || raw === "") return undefined;
    return resolveCleanProseText(raw, project.checks, evaluated.checkFreshness).trim();
  }, [activePreviousQuestionRaw, project.checks, evaluated.checkFreshness]);

  const suggestionKind = questionSuggestion?.kind ?? "refine";
  const suggestionTargetQuestionId = questionSuggestion?.forQuestionId ?? primaryQuestionId;

  const clickableSuggestedQuestions = useMemo(
    () =>
      (suggestedQuestions ?? [])
        .map((q) => resolveCleanProseText(q.trim(), project.checks, evaluated.checkFreshness).trim())
        .filter((q) => q !== "")
        .slice(0, 3),
    [suggestedQuestions, project.checks, evaluated.checkFreshness],
  );

  const foregroundRuns = useMemo(
    () => activeRuns.filter((run) => !run.background),
    [activeRuns],
  );
  const directionRun = useMemo(
    () => foregroundRuns.find((run) => run.kind === "direction"),
    [foregroundRuns],
  );
  const projectForDirection = useMemo(() => {
    if (directionBrief === project.directionBrief) return project;
    if (directionBrief !== undefined) return { ...project, directionBrief };
    const { directionBrief: _dropped, ...rest } = project;
    return rest;
  }, [project, directionBrief]);
  const isDirectionBriefOpen = hasOpenDirectionBrief(projectForDirection);
  const hasParallelWorkers = useMemo(
    () => foregroundRuns.some((run) => run.workers !== undefined && run.workers.length > 0),
    [foregroundRuns],
  );
  const showDirectionProgress = directionRun !== undefined && activeClaims.length === 0;
  const showDirectionCard = !showDirectionProgress && isDirectionBriefOpen;
  const showBlankQuestionPicker =
    !isDirectionBriefOpen &&
    !showDirectionProgress &&
    project.question.trim() === "" &&
    clickableSuggestedQuestions.length > 0 &&
    activeClaims.length === 0;
  const resolvedDirectionProgressSubtitle = useMemo(() => {
    const raw = directionRun?.progress?.trim();
    if (raw === undefined || raw === "") {
      return "Reviewing your files to suggest focus areas and next steps…";
    }
    const sanitized = sanitizeProgressMessage(raw, "direction");
    const resolved = resolveTextWithLiveValues(sanitized, project.checks, {
      checkFreshness: evaluated.checkFreshness,
    }).trim();
    const normalized = resolved.replace(/[….]+$/, "").trim().toLowerCase();
    if (normalized === "" || normalized === "scanning your files to align direction") {
      return "Reviewing your files to suggest focus areas and next steps…";
    }
    return resolved;
  }, [directionRun?.progress, project.checks, evaluated.checkFreshness]);

  const isRunning = foregroundRuns.length > 0;
  useEffect(() => {
    if (isRunning && editingQuestion) {
      setEditingQuestion(false);
      setQuestionDraft(activeQuestionText);
    }
  }, [isRunning, editingQuestion, activeQuestionText]);

  useEffect(() => {
    setEditingQuestion(false);
    setQuestionDraft(activeQuestionText);
  }, [effectiveSelectedQuestionId, activeQuestionText]);

  async function commitQuestion() {
    const trimmed = questionDraft.trim();
    setSavingMeta(true);
    setMetaError(undefined);
    try {
      if (activeQuestion !== undefined && onEditQuestion !== undefined) {
        await onEditQuestion(activeQuestion.id, trimmed);
      } else {
        await onUpdateMeta({ question: trimmed });
      }
      setEditingQuestion(false);
    } catch (err) {
      setMetaError((err as Error).message);
    } finally {
      setSavingMeta(false);
    }
  }

  async function submitNewQuestion(startRun: boolean) {
    const trimmed = newQuestionDraft.trim();
    if (trimmed === "" || onAddQuestion === undefined || addingQuestionMode !== undefined) return;
    setAddingQuestionMode(startRun ? "run" : "add");
    setMetaError(undefined);
    try {
      await onAddQuestion(trimmed, startRun);
      setNewQuestionDraft("");
      setIsAddingQuestion(false);
    } catch (err) {
      setMetaError((err as Error).message);
    } finally {
      setAddingQuestionMode(undefined);
    }
  }

  async function handleQuestionSuggestionAction(action: V2QuestionSuggestionRequest["action"]) {
    if (onResolveQuestionSuggestion === undefined || isResolvingQuestionSuggestion) return;
    setIsResolvingQuestionSuggestion(true);
    setMetaError(undefined);
    try {
      await onResolveQuestionSuggestion(action);
    } catch (err) {
      setMetaError((err as Error).message);
    } finally {
      setIsResolvingQuestionSuggestion(false);
    }
  }

  async function handleChooseSuggestedQuestion(question: string) {
    const trimmed = question.trim();
    if (readOnly || trimmed === "" || selectingQuestion !== undefined) return;
    setSelectingQuestion(trimmed);
    setMetaError(undefined);
    try {
      await onSelectQuestion(trimmed);
      setCustomQuestionDraft("");
    } catch (err) {
      setMetaError((err as Error).message);
    } finally {
      setSelectingQuestion(undefined);
    }
  }

  const handleAccept = useCallback(
    async (changeId: string) => {
      setResolvingChangeIds((prev) => new Set(prev).add(changeId));
      try {
        await onAcceptChange(changeId);
      } finally {
        setResolvingChangeIds((prev) => {
          const next = new Set(prev);
          next.delete(changeId);
          return next;
        });
      }
    },
    [onAcceptChange],
  );

  const handleReject = useCallback(
    async (changeId: string) => {
      setResolvingChangeIds((prev) => new Set(prev).add(changeId));
      try {
        await onRejectChange(changeId);
      } finally {
        setResolvingChangeIds((prev) => {
          const next = new Set(prev);
          next.delete(changeId);
          return next;
        });
      }
    },
    [onRejectChange],
  );

  const runBusyClaimAction = useCallback(async (claimId: string, action: () => Promise<void>) => {
    setBusyClaimIds((prev) => new Set(prev).add(claimId));
    try {
      await action();
    } finally {
      setBusyClaimIds((prev) => {
        const next = new Set(prev);
        next.delete(claimId);
        return next;
      });
    }
  }, []);

  const handleChallengeClaim = useCallback(
    (id: string) => runBusyClaimAction(id, () => onChallengeClaim(id)),
    [runBusyClaimAction, onChallengeClaim],
  );

  const handleTestClaim = useCallback(
    (id: string) => runBusyClaimAction(id, () => onTestClaim(id)),
    [runBusyClaimAction, onTestClaim],
  );

  const handleRerunStaleChecksForClaim = useMemo(
    () =>
      onRerunStaleChecks !== undefined
        ? (id: string) => runBusyClaimAction(id, () => onRerunStaleChecks(id))
        : undefined,
    [onRerunStaleChecks, runBusyClaimAction],
  );

  const handleConfirmClaimWordingForClaim = useMemo(
    () =>
      onConfirmClaimWording !== undefined
        ? (id: string) => runBusyClaimAction(id, () => onConfirmClaimWording(id))
        : undefined,
    [onConfirmClaimWording, runBusyClaimAction],
  );

  const handlePlanTestsForClaim = useMemo(
    () =>
      onPlanTests !== undefined
        ? (id: string) => runBusyClaimAction(id, () => onPlanTests(id))
        : undefined,
    [onPlanTests, runBusyClaimAction],
  );

  const handleFindDataOnlineForClaim = useCallback(
    (id: string) => runBusyClaimAction(id, () => onSearchForClaim(id, "data")),
    [runBusyClaimAction, onSearchForClaim],
  );

  const handlePin = useCallback(
    async (claimId: string, pinned: boolean) => {
      setPinBusyClaimIds((prev) => new Set(prev).add(claimId));
      try {
        await onPinClaim(claimId, pinned);
      } finally {
        setPinBusyClaimIds((prev) => {
          const next = new Set(prev);
          next.delete(claimId);
          return next;
        });
      }
    },
    [onPinClaim],
  );

  const isSearchRunActive = useMemo(
    () => activeRuns.some((run) => run.kind === "search"),
    [activeRuns],
  );

  const activeRunByClaimId = useMemo(() => {
    const map = new Map<string, V2ActiveRunReport>();
    for (const run of activeRuns) {
      if (run.claimId !== undefined && !map.has(run.claimId)) {
        map.set(run.claimId, run);
      }
    }
    return map;
  }, [activeRuns]);

  const activeFindingIdSet = useMemo(() => {
    const ids = new Set<string>();
    for (const item of activeClaims) {
      if (!isHypothesisClaim(item, project.checks, evaluated.checkFreshness)) {
        ids.add(item.claim.id);
      }
    }
    return ids;
  }, [activeClaims, project.checks, evaluated.checkFreshness]);

  const hasAnyContent =
    evaluated.claims.length > 0 || legacyAddClaimChanges.length > 0;

  const showQuestionSuggestion =
    resolvedQuestionSuggestionText !== undefined &&
    !editingQuestion &&
    directionRun === undefined &&
    onResolveQuestionSuggestion !== undefined &&
    (suggestionKind === "new-question" ||
      (effectiveSelectedQuestionId !== "all" &&
        (activeQuestion === undefined || activeQuestion.id === suggestionTargetQuestionId)));

  function markRecBusy(recId: string, busy: boolean) {
    setBusyRecIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(recId);
      else next.delete(recId);
      return next;
    });
  }

  async function handleEnableWebSearch() {
    if (isTogglingWeb) return;
    setIsTogglingWeb(true);
    setMetaError(undefined);
    try {
      await onToggleAllowWebSearch(true);
    } catch (err) {
      setMetaError((err as Error).message);
    } finally {
      setIsTogglingWeb(false);
    }
  }

  async function handleRefreshAnswerClick(questionId: string) {
    if (onRefreshAnswer === undefined || readOnly || refreshingAnswerIds.has(questionId)) return;
    setRefreshingAnswerIds((prev) => new Set(prev).add(questionId));
    try {
      await onRefreshAnswer(questionId);
    } catch {
      // Error surfaced via workspace action banner.
    } finally {
      setRefreshingAnswerIds((prev) => {
        const next = new Set(prev);
        next.delete(questionId);
        return next;
      });
    }
  }

  function formatAnswerStaleReasonHint(reason: ProjectQuestion["answerStaleReason"]): string | undefined {
    switch (reason) {
      case "dismissed":
        return "A linked finding was dismissed";
      case "source-removed":
        return "A source file was removed";
      case "synthesis-failed":
        return "Last refresh failed — showing previous answer";
      case "edited":
        return "Findings changed since this answer was written";
      default:
        return undefined;
    }
  }

  function renderRetiredCard(retired: EvaluatedClaim) {
    const retiredTone = resolvePlainOutcomeTone(
      retired,
      project.checks,
      evaluated.checkFreshness,
    );
    const retiredLabel = formatPlainOutcomeLabel(
      retired,
      project.checks,
      evaluated.checkFreshness,
    );
    const retiredKind = classifyRetiredKind(retired.claim, retired.predicates);
    const canRestore = retiredKind === "dismissed" && onRestoreClaim !== undefined;
    const isRestoring = busyClaimIds.has(retired.claim.id);
    return (
      <article
        key={retired.claim.id}
        id={`v2-claim-${retired.claim.id}`}
        tabIndex={0}
        role="button"
        aria-label="View retired finding details"
        className="v2-ruled-out-card"
        onClick={() => onInspectClaim(retired.claim.id)}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onInspectClaim(retired.claim.id);
          }
        }}
      >
        <div className="v2-ruled-out-main">
          <div className="v2-ruled-out-head">
            <StatusDot tone={retiredTone} label={retiredLabel} />
            <p className="v2-ruled-out-prose">
              {renderCleanProseBadges(formatClaimProsePlain(retired, project.checks, evaluated.checkFreshness))}
            </p>
            {canRestore && (
              <div className="v2-ruled-out-actions" onClick={(event) => event.stopPropagation()}>
                <button
                  type="button"
                  className="v2-row-action-btn"
                  disabled={readOnly || isRestoring}
                  onClick={() =>
                    void runBusyClaimAction(retired.claim.id, () => onRestoreClaim!(retired.claim.id))
                  }
                >
                  {isRestoring && <Loader2 size={11} className="v2-spin" aria-hidden="true" />}
                  Restore
                </button>
              </div>
            )}
          </div>
          <p className="v2-ruled-out-reason">
            {formatClaimWhySentence(retired, project.checks, evaluated.checkFreshness, project.claims)}
          </p>
        </div>
      </article>
    );
  }

  async function handleContinueAnalysis() {
    if (isStartingDirection) return;
    setIsStartingDirection(true);
    setMetaError(undefined);
    try {
      const unsavedQuestion = questionDraft.trim();
      if (editingQuestion && unsavedQuestion !== "" && unsavedQuestion !== project.question.trim()) {
        await onUpdateMeta({ question: unsavedQuestion });
        setEditingQuestion(false);
      } else if (editingQuestion) {
        setEditingQuestion(false);
      }
      await onStartDirectionGrill();
    } catch (err) {
      setMetaError((err as Error).message);
    } finally {
      setIsStartingDirection(false);
    }
  }

  return (
    <div className="v2-draft-page">
      <header className="v2-doc-header">
        {showBlankQuestionPicker ? (
          <section className="v2-suggested-questions-block" aria-label="Choose a question">
            {resolvedOverview !== undefined && (
              <div className="v2-source-overview">
                <span className="v2-doc-kicker">Source overview</span>
                {renderStructuredOverview(resolvedOverview)}
              </div>
            )}
            <span className="v2-doc-kicker">Pick a question to investigate</span>
            <div className="v2-suggested-cards">
              {clickableSuggestedQuestions.map((question) => {
                const isPicking = selectingQuestion === question;
                return (
                  <button
                    key={question}
                    type="button"
                    className="v2-suggested-card"
                    disabled={readOnly || selectingQuestion !== undefined}
                    onClick={() => void handleChooseSuggestedQuestion(question)}
                  >
                    <Sparkles size={14} strokeWidth={2} className="v2-accent-icon" aria-hidden="true" />
                    <span className="v2-suggested-card-text">{question}</span>
                    {isPicking && <Loader2 size={13} className="v2-spin" aria-hidden="true" />}
                  </button>
                );
              })}
            </div>
            <form
              className="v2-custom-question-form"
              onSubmit={(event) => {
                event.preventDefault();
                void handleChooseSuggestedQuestion(customQuestionDraft);
              }}
            >
              <input
                type="text"
                className="v2-input"
                value={customQuestionDraft}
                disabled={readOnly || selectingQuestion !== undefined}
                onChange={(event) => setCustomQuestionDraft(event.target.value)}
                placeholder="Or type your own question…"
                aria-label="Or type your own question"
              />
              <button
                type="submit"
                className="v2-btn v2-btn--primary v2-btn--sm"
                disabled={readOnly || selectingQuestion !== undefined || customQuestionDraft.trim() === ""}
              >
                Investigate
              </button>
            </form>
          </section>
        ) : (showDirectionCard || showDirectionProgress) && project.question.trim() === "" ? null : (
          <div className="v2-doc-question-block">
            <div className="v2-doc-question-kicker-row">
              {hasMultipleQuestions ? (
                <div className="v2-question-tabs" role="tablist" aria-label="Research questions">
                  {projectQuestions.map((q, idx) => {
                    const label = `Q${idx + 1}`;
                    const isTabActive = effectiveSelectedQuestionId === q.id;
                    const resolvedTabTitle = resolveCleanProseText(q.text, project.checks, evaluated.checkFreshness);
                    return (
                      <Fragment key={q.id}>
                        {idx > 0 && (
                          <span className="v2-question-tab-sep" aria-hidden="true">
                            ·
                          </span>
                        )}
                        <button
                          ref={(el) => {
                            questionTabRefs.current[idx] = el;
                          }}
                          id={`v2-question-tab-${q.id}`}
                          type="button"
                          role="tab"
                          aria-selected={isTabActive}
                          aria-controls={`v2-question-panel-${q.id}`}
                          tabIndex={isTabActive ? 0 : -1}
                          title={resolvedTabTitle}
                          className={
                            isTabActive
                              ? "v2-question-tab v2-question-tab--active"
                              : "v2-question-tab"
                          }
                          onClick={() => onSelectQuestionTab?.(q.id)}
                          onKeyDown={(event) => handleQuestionTabKeyDown(event, idx)}
                        >
                          {label}
                        </button>
                      </Fragment>
                    );
                  })}
                  <span className="v2-question-tab-sep" aria-hidden="true">
                    ·
                  </span>
                  <button
                    ref={(el) => {
                      questionTabRefs.current[projectQuestions.length] = el;
                    }}
                    id="v2-question-tab-all"
                    type="button"
                    role="tab"
                    aria-selected={effectiveSelectedQuestionId === "all"}
                    aria-controls="v2-question-panel-all"
                    tabIndex={effectiveSelectedQuestionId === "all" ? 0 : -1}
                    className={
                      effectiveSelectedQuestionId === "all"
                        ? "v2-question-tab v2-question-tab--active"
                        : "v2-question-tab"
                    }
                    onClick={() => onSelectQuestionTab?.("all")}
                    onKeyDown={(event) => handleQuestionTabKeyDown(event, projectQuestions.length)}
                  >
                    All
                  </button>
                </div>
              ) : (
                <span className="v2-doc-kicker">Question</span>
              )}

              <div className="v2-doc-question-kicker-actions">
                {!showQuestionSuggestion &&
                  resolvedPreviousQuestion !== undefined &&
                  effectiveSelectedQuestionId !== "all" &&
                  onResolveQuestionSuggestion !== undefined && (
                    <button
                      type="button"
                      className="v2-question-revert-btn"
                      disabled={readOnly || isRunning || isResolvingQuestionSuggestion}
                      title={`Revert to: ${resolvedPreviousQuestion}`}
                      onClick={() => void handleQuestionSuggestionAction("revert")}
                    >
                      Revert question
                    </button>
                  )}
                {onAddQuestion !== undefined &&
                  project.question.trim() !== "" &&
                  !showDirectionCard &&
                  !showDirectionProgress && (
                    <button
                      type="button"
                      className="v2-add-question-btn"
                      disabled={readOnly}
                      aria-expanded={isAddingQuestion}
                      onClick={() => {
                        setIsAddingQuestion((open) => !open);
                        setMetaError(undefined);
                      }}
                    >
                      + Add question
                    </button>
                  )}
              </div>
            </div>

            {isAddingQuestion && onAddQuestion !== undefined && (
              <form
                className="v2-add-question-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void submitNewQuestion(false);
                }}
              >
                <input
                  type="text"
                  className="v2-input v2-add-question-input"
                  value={newQuestionDraft}
                  disabled={addingQuestionMode !== undefined}
                  onChange={(event) => setNewQuestionDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      setIsAddingQuestion(false);
                      setNewQuestionDraft("");
                    }
                  }}
                  placeholder="Enter a new research question…"
                  aria-label="New research question"
                  autoFocus
                />
                <button
                  type="button"
                  className="v2-btn v2-btn--primary v2-btn--xs"
                  disabled={
                    isRunning || addingQuestionMode !== undefined || newQuestionDraft.trim() === ""
                  }
                  onClick={() => void submitNewQuestion(true)}
                >
                  {addingQuestionMode === "run" && (
                    <Loader2 size={11} className="v2-spin" aria-hidden="true" />
                  )}
                  Add &amp; run
                </button>
                <button
                  type="submit"
                  className="v2-btn v2-btn--secondary v2-btn--xs"
                  disabled={addingQuestionMode !== undefined || newQuestionDraft.trim() === ""}
                >
                  {addingQuestionMode === "add" && (
                    <Loader2 size={11} className="v2-spin" aria-hidden="true" />
                  )}
                  Add
                </button>
                <button
                  type="button"
                  className="v2-btn v2-btn--ghost v2-btn--xs"
                  disabled={addingQuestionMode !== undefined}
                  onClick={() => {
                    setIsAddingQuestion(false);
                    setNewQuestionDraft("");
                  }}
                >
                  Cancel
                </button>
              </form>
            )}

            <div
              id={`v2-question-panel-${effectiveSelectedQuestionId}`}
              role={hasMultipleQuestions ? "tabpanel" : undefined}
              aria-labelledby={
                hasMultipleQuestions ? `v2-question-tab-${effectiveSelectedQuestionId}` : undefined
              }
            >
              {effectiveSelectedQuestionId === "all" && hasMultipleQuestions ? (
              <ul className="v2-all-questions-list" aria-label="All research questions">
                {projectQuestions.map((q, idx) => {
                  const resolvedQText = resolveCleanProseText(q.text, project.checks, evaluated.checkFreshness);
                  return (
                    <li key={q.id} className="v2-all-question-item">
                      <button
                        type="button"
                        className="v2-all-question-row"
                        onClick={() => onSelectQuestionTab?.(q.id)}
                      >
                        <span className="v2-all-question-tag">Q{idx + 1}</span>
                        <span className="v2-all-question-text">{renderCleanProseBadges(resolvedQText)}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : editingQuestion && !isRunning && !readOnly ? (
              <form
                className="v2-inline-edit-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void commitQuestion();
                }}
              >
                <input
                  type="text"
                  className="v2-input v2-input--title"
                  value={questionDraft}
                  onChange={(event) => setQuestionDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      setEditingQuestion(false);
                      setQuestionDraft(activeQuestionText);
                    }
                  }}
                  placeholder="What question are you investigating?"
                  autoFocus
                />
                <button type="submit" className="v2-btn v2-btn--primary v2-btn--sm" disabled={savingMeta}>
                  Save
                </button>
                <button
                  type="button"
                  className="v2-btn v2-btn--ghost v2-btn--sm"
                  onClick={() => {
                    setEditingQuestion(false);
                    setQuestionDraft(activeQuestionText);
                  }}
                >
                  Cancel
                </button>
              </form>
            ) : isRunning || readOnly ? (
              <div className="v2-doc-question-readonly">
                <h1 className="v2-doc-question">
                  {activeQuestionText.trim() !== ""
                    ? renderCleanProseBadges(resolvedQuestion)
                    : "Add a question to focus this project…"}
                </h1>
              </div>
            ) : (
              <button
                type="button"
                className="v2-doc-question-btn"
                onClick={() => {
                  setQuestionDraft(activeQuestionText);
                  setEditingQuestion(true);
                }}
                title="Click to edit question"
              >
                <h1
                  className={
                    activeQuestionText.trim() === ""
                      ? "v2-doc-question v2-doc-question--placeholder"
                      : "v2-doc-question"
                  }
                >
                  {activeQuestionText.trim() !== ""
                    ? renderCleanProseBadges(resolvedQuestion)
                    : "Add a question to focus this project…"}
                </h1>
                <Pencil size={14} strokeWidth={1.9} className="v2-edit-hint-icon" aria-hidden="true" />
              </button>
            )}
            {showQuestionSuggestion && (
              <div className="v2-question-suggestion-line" role="note">
                <span
                  className="v2-question-suggestion-text"
                  title={resolvedQuestionSuggestionRationale}
                >
                  <span className="v2-question-suggestion-label">
                    {suggestionKind === "new-question" ? "Suggested next question:" : "Suggested:"}
                  </span>{" "}
                  {resolvedQuestionSuggestionText}
                </span>
                <span className="v2-question-suggestion-actions">
                  {suggestionKind === "new-question" ? (
                    <button
                      type="button"
                      className="v2-question-suggestion-action v2-question-suggestion-action--apply"
                      disabled={readOnly || isRunning || isResolvingQuestionSuggestion}
                      onClick={() => void handleQuestionSuggestionAction("add-and-run")}
                    >
                      Add &amp; run
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="v2-question-suggestion-action v2-question-suggestion-action--apply"
                      disabled={readOnly || isRunning || isResolvingQuestionSuggestion}
                      onClick={() => void handleQuestionSuggestionAction("apply")}
                    >
                      Replace
                    </button>
                  )}
                  <button
                    type="button"
                    className="v2-question-suggestion-action"
                    disabled={readOnly || isResolvingQuestionSuggestion}
                    onClick={() => void handleQuestionSuggestionAction("dismiss")}
                  >
                    Dismiss
                  </button>
                </span>
              </div>
            )}
            </div>
          </div>
        )}

        {metaError !== undefined && <p className="v2-inline-error">{metaError}</p>}
      </header>

      {effectiveSelectedQuestionId === "all" && allAnsweredQuestions.length > 0 ? (
        <section className="v2-answer-card" aria-label="Answers">
          <span className="v2-doc-kicker">Answers</span>
          <div className="v2-all-answers-list">
            {allAnsweredQuestions.map(({ question, index, resolved }) => {
              const sanitized = sanitizeAnswerProse(resolved);
              const isStale = isQuestionAnswerStale(question);
              const staleHint = formatAnswerStaleReasonHint(question.answerStaleReason);
              const isRefreshing = refreshingAnswerIds.has(question.id);
              return (
                <div key={question.id} className="v2-all-answer-item">
                  <div className="v2-answer-kicker-row">
                    <button
                      type="button"
                      className="v2-all-answer-tag"
                      onClick={() => onSelectQuestionTab?.(question.id)}
                    >
                      Q{index + 1}
                    </button>
                    {isStale && (
                      <>
                        <span className="v2-answer-stale-badge" title={staleHint}>
                          Out of date
                        </span>
                        {staleHint !== undefined && (
                          <span className="v2-answer-stale-note">{staleHint}</span>
                        )}
                        {onRefreshAnswer !== undefined && (
                          <button
                            type="button"
                            className="v2-row-action-btn v2-row-action-btn--primary-inline v2-refresh-answer-btn"
                            disabled={readOnly || isRunning || isRefreshing}
                            onClick={() => void handleRefreshAnswerClick(question.id)}
                          >
                            {isRefreshing ? (
                              <Loader2 size={11} className="v2-spin" aria-hidden="true" />
                            ) : (
                              <RefreshCw size={11} strokeWidth={2} aria-hidden="true" />
                            )}
                            Refresh Answer
                          </button>
                        )}
                      </>
                    )}
                  </div>
                  <p className="v2-answer-text">{sanitized.text}</p>
                  {(sanitized.hasStaleValues || sanitized.hasUnavailableValues) && (
                    <div className="v2-answer-rerun-note">
                      <span className="v2-answer-stale-note">
                        {sanitized.hasStaleValues
                          ? "Some values need a rerun to update."
                          : "Some values are unavailable."}
                      </span>
                      {sanitized.hasStaleValues && onRerunStaleChecks !== undefined && (
                        <button
                          type="button"
                          className="v2-row-action-btn"
                          disabled={readOnly || isRerunningStaleAnswer}
                          onClick={() => {
                            setIsRerunningStaleAnswer(true);
                            void onRerunStaleChecks()
                              .catch(() => {})
                              .finally(() => setIsRerunningStaleAnswer(false));
                          }}
                        >
                          {isRerunningStaleAnswer && (
                            <Loader2 size={11} className="v2-spin" aria-hidden="true" />
                          )}
                          Rerun stale tests
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      ) : resolvedAnswer !== undefined ? (
        (() => {
          const sanitized = sanitizeAnswerProse(resolvedAnswer);
          const targetQuestionId = activeQuestion?.id ?? primaryQuestionId;
          const staleHint = formatAnswerStaleReasonHint(activeQuestion?.answerStaleReason);
          const isRefreshing = refreshingAnswerIds.has(targetQuestionId);
          return (
            <section className="v2-answer-card" aria-label="Answer">
              <div className="v2-answer-kicker-row">
                <span className="v2-doc-kicker">Answer</span>
                {isActiveAnswerStale && (
                  <>
                    <span className="v2-answer-stale-badge" title={staleHint}>
                      Out of date
                    </span>
                    {staleHint !== undefined && (
                      <span className="v2-answer-stale-note">{staleHint}</span>
                    )}
                    {onRefreshAnswer !== undefined && (
                      <button
                        type="button"
                        className="v2-row-action-btn v2-row-action-btn--primary-inline v2-refresh-answer-btn"
                        disabled={readOnly || isRunning || isRefreshing}
                        onClick={() => void handleRefreshAnswerClick(targetQuestionId)}
                      >
                        {isRefreshing ? (
                          <Loader2 size={11} className="v2-spin" aria-hidden="true" />
                        ) : (
                          <RefreshCw size={11} strokeWidth={2} aria-hidden="true" />
                        )}
                        Refresh Answer
                      </button>
                    )}
                  </>
                )}
              </div>
              <p className="v2-answer-text">{sanitized.text}</p>
              {(sanitized.hasStaleValues || sanitized.hasUnavailableValues) && (
                <div className="v2-answer-rerun-note">
                  <span className="v2-answer-stale-note">
                    {sanitized.hasStaleValues
                      ? "Some values need a rerun to update."
                      : "Some values are unavailable."}
                  </span>
                  {sanitized.hasStaleValues && onRerunStaleChecks !== undefined && (
                    <button
                      type="button"
                      className="v2-row-action-btn"
                      disabled={readOnly || isRerunningStaleAnswer}
                      onClick={() => {
                        setIsRerunningStaleAnswer(true);
                        void onRerunStaleChecks()
                          .catch(() => {})
                          .finally(() => setIsRerunningStaleAnswer(false));
                      }}
                    >
                      {isRerunningStaleAnswer && (
                        <Loader2 size={11} className="v2-spin" aria-hidden="true" />
                      )}
                      Rerun stale tests
                    </button>
                  )}
                </div>
              )}
            </section>
          );
        })()
      ) : null}

      {showDirectionProgress && (
        <section className="v2-draft-empty" aria-label="Aligning direction">
          <div className="v2-intake-progress-card v2-direction-progress-card">
            <Loader2 size={16} className="v2-spin v2-accent-icon" aria-hidden="true" />
            <div className="v2-direction-progress-copy">
              <h2 className="v2-intake-title">Scanning your files to align direction…</h2>
              <p className="v2-intake-subtitle">{resolvedDirectionProgressSubtitle}</p>
            </div>
            {onStopRuns !== undefined && (
              <div className="v2-progress-row-actions">
                <button
                  type="button"
                  className="v2-btn v2-btn--ghost v2-btn--xs v2-status-stop-btn"
                  onClick={onStopRuns}
                >
                  <Square size={10} fill="currentColor" aria-hidden="true" />
                  Stop
                </button>
              </div>
            )}
          </div>
        </section>
      )}

      {showDirectionCard && directionBrief !== undefined && (
        <DirectionGrillCard
          projectId={project.id}
          directionBrief={directionBrief}
          resolvedOverview={resolvedOverview}
          checks={project.checks}
          checkFreshness={evaluated.checkFreshness}
          allowWebSearch={allowWebSearch}
          readOnly={readOnly}
          onResolveDirectionGrill={onResolveDirectionGrill}
        />
      )}

      {!hasAnyContent && !showBlankQuestionPicker && !showDirectionProgress && !showDirectionCard && (
        <section className="v2-draft-empty" aria-label="Getting started">
          {sources.length === 0 && isSearchRunActive ? (
            <div className="v2-empty-box v2-empty-box--searching">
              <div className="v2-intake-progress-card">
                <Loader2 size={16} className="v2-spin v2-accent-icon" aria-hidden="true" />
                <div className="v2-direction-progress-copy">
                  <h2 className="v2-intake-title">Searching for related papers &amp; data…</h2>
                  <p className="v2-intake-subtitle">
                    Looking online using only your question — drop your own files anytime.
                  </p>
                </div>
                <div className="v2-progress-row-actions">
                  <button
                    type="button"
                    className="v2-btn v2-btn--secondary v2-btn--xs"
                    disabled={readOnly}
                    onClick={onAddSources}
                  >
                    <Plus size={12} strokeWidth={2.2} aria-hidden="true" />
                    Add from my files
                  </button>
                  {onStopRuns !== undefined && (
                    <button
                      type="button"
                      className="v2-btn v2-btn--ghost v2-btn--xs v2-status-stop-btn"
                      onClick={onStopRuns}
                    >
                      <Square size={10} fill="currentColor" aria-hidden="true" />
                      Stop
                    </button>
                  )}
                </div>
              </div>

              {recommendedSources.length > 0 && (
                <div className="v2-recommendations-block v2-recommendations-block--pre">
                  <h3 className="v2-doc-kicker">
                    Recommended papers &amp; data ({recommendedSources.length})
                  </h3>
                  <RecommendationList
                    recommendations={recommendedSources}
                    busyRecIds={busyRecIds}
                    allowWebSearch={allowWebSearch}
                    readOnly={readOnly}
                    onAddRecommendation={onAddRecommendation}
                    onDismissRecommendation={onDismissRecommendation}
                    onMarkRecBusy={markRecBusy}
                  />
                </div>
              )}
            </div>
          ) : foregroundRuns.length > 0 ? (
            hasParallelWorkers ? null : (
              <div className="v2-intake-progress-card">
                <Loader2 size={16} className="v2-spin v2-accent-icon" aria-hidden="true" />
                <div className="v2-direction-progress-copy">
                  <h2 className="v2-intake-title">
                    {formatActiveRunLabelPlain(
                      foregroundRuns[0]!,
                      evaluated.claims,
                      project.checks,
                      evaluated.checkFreshness,
                    )}
                  </h2>
                  <p className="v2-intake-subtitle">
                    {foregroundRuns[0]!.progress
                      ? resolveTextWithLiveValues(
                          sanitizeProgressMessage(foregroundRuns[0]!.progress, foregroundRuns[0]!.kind),
                          project.checks,
                          { checkFreshness: evaluated.checkFreshness },
                        )
                      : "Reading your files and drafting initial findings…"}
                  </p>
                </div>
                {onStopRuns !== undefined && (
                  <div className="v2-progress-row-actions">
                    <button
                      type="button"
                      className="v2-btn v2-btn--ghost v2-btn--xs v2-status-stop-btn"
                      onClick={onStopRuns}
                    >
                      <Square size={10} fill="currentColor" aria-hidden="true" />
                      Stop
                    </button>
                  </div>
                )}
              </div>
            )
          ) : (
            <div className="v2-empty-box">
              <h2 className="v2-empty-title">Your project is ready</h2>
              <p className="v2-empty-subtitle">
                {sources.length > 0
                  ? "Run local analysis on your files to extract findings and test your question."
                  : allowWebSearch
                    ? "Drop papers and data files anywhere here, or add from recommended sources below."
                    : "Drop papers and data files anywhere here, or turn on Web search to find related papers and datasets."}
              </p>
              <div className="v2-empty-actions">
                {sources.length > 0 ? (
                  <button
                    type="button"
                    className="v2-btn v2-btn--primary"
                    disabled={readOnly || isStartingDirection}
                    onClick={() => void handleContinueAnalysis()}
                  >
                    {isStartingDirection ? (
                      <Loader2 size={14} className="v2-spin" aria-hidden="true" />
                    ) : (
                      <Play size={14} strokeWidth={2.2} aria-hidden="true" />
                    )}
                    Continue analysis
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="v2-btn v2-btn--primary"
                      disabled={readOnly}
                      onClick={onAddSources}
                    >
                      <Plus size={14} strokeWidth={2.2} aria-hidden="true" />
                      Add from my files
                    </button>
                    {!allowWebSearch && (
                      <button
                        type="button"
                        className="v2-btn v2-btn--secondary"
                        disabled={readOnly || isTogglingWeb}
                        onClick={() => void handleEnableWebSearch()}
                      >
                        {isTogglingWeb ? (
                          <Loader2 size={14} className="v2-spin" aria-hidden="true" />
                        ) : (
                          <Globe size={14} strokeWidth={2} aria-hidden="true" />
                        )}
                        Turn on Web search
                      </button>
                    )}
                  </>
                )}
              </div>

              {recommendedSources.length > 0 && (
                <div className="v2-recommendations-block v2-recommendations-block--pre">
                  <h3 className="v2-doc-kicker">
                    Recommended papers &amp; data ({recommendedSources.length})
                  </h3>
                  <RecommendationList
                    recommendations={recommendedSources}
                    busyRecIds={busyRecIds}
                    allowWebSearch={allowWebSearch}
                    readOnly={readOnly}
                    onAddRecommendation={onAddRecommendation}
                    onDismissRecommendation={onDismissRecommendation}
                    onMarkRecBusy={markRecBusy}
                  />
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {hasAnyContent && (() => {
        const runnableHypotheses = hypothesisClaims.filter(
          (item) => resolvePlainOutcomeTone(item, project.checks, evaluated.checkFreshness) !== "needs-data",
        );
        const linkableFindingsForCurrentQuestion = [...mainFindings, ...backgroundFindings];

        const findingsPanel = (
          <div
            id="v2-doc-panel-findings"
            className="v2-doc-tab-panel v2-findings-main-col"
            role="tabpanel"
            aria-labelledby="v2-doc-tab-findings"
            aria-label="Findings"
          >
            {mainFindings.length > 0 ? (
              <section className="v2-findings-section v2-findings-stream" aria-label="Findings">
                {mainFindings.map((claim) => (
                  <FindingCard
                    key={claim.claim.id}
                    evaluatedClaim={claim}
                    allClaims={project.claims}
                    checks={project.checks}
                    checkFreshness={evaluated.checkFreshness}
                    figureByCheckId={figureByCheckId}
                    pendingUpdates={pendingByClaimId.get(claim.claim.id) ?? EMPTY_TRACKED_CHANGES}
                    otherQuestionLinks={otherQuestionLinksByClaimId.get(claim.claim.id) ?? EMPTY_OTHER_QUESTION_LINKS}
                    onSelectQuestionTab={onSelectQuestionTab}
                    selectedClaimId={selectedClaimId}
                    busyClaimIds={busyClaimIds}
                    pinBusyClaimIds={pinBusyClaimIds}
                    resolvingChangeIds={resolvingChangeIds}
                    readOnly={readOnly}
                    onInspectClaim={onInspectClaim}
                    onInspectLiveValue={onInspectLiveValue}
                    onOpenFigureLightbox={onOpenFigureLightbox}
                    onOpenSourcesForData={onOpenSourcesForData}
                    onChallengeClaim={handleChallengeClaim}
                    onTestClaim={handleTestClaim}
                    {...(handleRerunStaleChecksForClaim !== undefined
                      ? { onRerunStaleChecks: handleRerunStaleChecksForClaim }
                      : {})}
                    {...(handleConfirmClaimWordingForClaim !== undefined
                      ? { onConfirmClaimWording: handleConfirmClaimWordingForClaim }
                      : {})}
                    onPinClaim={handlePin}
                    onEditClaim={onEditClaim}
                    onDismissClaim={onDismissClaim}
                    onAcceptChange={handleAccept}
                    onRejectChange={handleReject}
                  />
                ))}
              </section>
            ) : (
              backgroundFindings.length === 0 &&
              retiredOtherClaims.length === 0 && (
                <section className="v2-findings-section" aria-label="Findings">
                  <p className="v2-rail-empty-note">
                    {hasMultipleQuestions && effectiveSelectedQuestionId !== "all"
                      ? `No findings for ${activeQuestionLabel ?? "this question"} yet.`
                      : "No findings yet."}
                  </p>
                </section>
              )
            )}

            {backgroundFindings.length > 0 && (
              <details className="v2-background-section">
                <summary className="v2-collapsible-summary">
                  <span>Background &amp; context ({backgroundFindings.length})</span>
                </summary>
                <div className="v2-findings-stream v2-findings-stream--nested">
                  {backgroundFindings.map((claim) => (
                    <FindingCard
                      key={claim.claim.id}
                      evaluatedClaim={claim}
                      allClaims={project.claims}
                      checks={project.checks}
                      checkFreshness={evaluated.checkFreshness}
                      figureByCheckId={figureByCheckId}
                      pendingUpdates={pendingByClaimId.get(claim.claim.id) ?? EMPTY_TRACKED_CHANGES}
                      otherQuestionLinks={otherQuestionLinksByClaimId.get(claim.claim.id) ?? EMPTY_OTHER_QUESTION_LINKS}
                      onSelectQuestionTab={onSelectQuestionTab}
                      selectedClaimId={selectedClaimId}
                      busyClaimIds={busyClaimIds}
                      pinBusyClaimIds={pinBusyClaimIds}
                      resolvingChangeIds={resolvingChangeIds}
                      readOnly={readOnly}
                      onInspectClaim={onInspectClaim}
                      onInspectLiveValue={onInspectLiveValue}
                      onOpenFigureLightbox={onOpenFigureLightbox}
                      onOpenSourcesForData={onOpenSourcesForData}
                      onChallengeClaim={handleChallengeClaim}
                      onTestClaim={handleTestClaim}
                      {...(handleRerunStaleChecksForClaim !== undefined
                        ? { onRerunStaleChecks: handleRerunStaleChecksForClaim }
                        : {})}
                      {...(handleConfirmClaimWordingForClaim !== undefined
                        ? { onConfirmClaimWording: handleConfirmClaimWordingForClaim }
                        : {})}
                      onPinClaim={handlePin}
                      onEditClaim={onEditClaim}
                      onDismissClaim={onDismissClaim}
                      onAcceptChange={handleAccept}
                      onRejectChange={handleReject}
                    />
                  ))}
                </div>
              </details>
            )}

            {retiredOtherClaims.length > 0 && (
              <details className="v2-ruled-out-section" data-section="rejected-dismissed">
                <summary className="v2-collapsible-summary">
                  <span>Rejected &amp; dismissed ({retiredOtherClaims.length})</span>
                </summary>
                <div className="v2-ruled-out-list">
                  {retiredOtherClaims.map((retired) => renderRetiredCard(retired))}
                </div>
              </details>
            )}

            {legacyAddClaimChanges.length > 0 && (
              <section className="v2-legacy-proposals" aria-label="Proposed findings">
                <div className="v2-section-header">
                  <h2 className="v2-section-title">Proposed findings</h2>
                  <span className="v2-count-pill">{legacyAddClaimChanges.length}</span>
                </div>
                <div className="v2-changes-list">
                  {legacyAddClaimChanges.map((change) => {
                    const isBusy = resolvingChangeIds.has(change.id);
                    const resolvedProposal = stripClaimProsePrefix(
                      resolveCleanProseText(change.proposedText ?? "", project.checks, evaluated.checkFreshness),
                    );
                    const resolvedReason = resolveCleanProseText(
                      change.reason,
                      project.checks,
                      evaluated.checkFreshness,
                    );
                    const proposedFig = (change.proposedEvidence ?? [])
                      .map((link) => figureByCheckId.get(link.checkId))
                      .find((fig) => fig?.figureUrl !== undefined);

                    return (
                      <article key={change.id} className="v2-change-card v2-change-card--add">
                        <p className="v2-change-proposed">{resolvedProposal}</p>
                        {proposedFig?.figureUrl !== undefined && (
                          <div className="v2-figure-surface v2-figure-surface--inline">
                            <img
                              src={proposedFig.figureUrl}
                              alt={resolveTextWithLiveValues(proposedFig.checkTitle, project.checks, {
                                checkFreshness: evaluated.checkFreshness,
                              })}
                              className="v2-figure-img"
                              loading="lazy"
                            />
                          </div>
                        )}
                        {resolvedReason.trim() !== "" && (
                          <p className="v2-change-reason">{resolvedReason}</p>
                        )}
                        <div className="v2-change-actions">
                          <button
                            type="button"
                            className="v2-btn v2-btn--accept v2-btn--xs"
                            disabled={readOnly || isBusy}
                            onClick={() => void handleAccept(change.id)}
                          >
                            <CheckIcon size={12} strokeWidth={2.3} aria-hidden="true" />
                            Accept
                          </button>
                          <button
                            type="button"
                            className="v2-btn v2-btn--ghost v2-btn--xs"
                            disabled={readOnly || isBusy}
                            onClick={() => void handleReject(change.id)}
                          >
                            <X size={12} strokeWidth={2.2} aria-hidden="true" />
                            Dismiss
                          </button>
                        </div>
                      </article>
                    );
                  })}
                </div>
              </section>
            )}
          </div>
        );

        const hypothesesPanel = (
          <section
            id="v2-doc-panel-hypotheses"
            className="v2-doc-tab-panel v2-tab-section v2-hypotheses-section"
            role="tabpanel"
            aria-labelledby="v2-doc-tab-hypotheses"
            aria-label="Hypotheses"
          >
            <div className="v2-section-heading-row">
              <div className="v2-section-title-row">
                <h2 className="v2-section-title">Hypotheses</h2>
                {hypothesisClaims.length > 0 && (
                  <span className="v2-count-pill">{hypothesisClaims.length}</span>
                )}
              </div>
              <div className="v2-section-heading-actions">
                {runnableHypotheses.length >= 2 && onTestAllNextTests !== undefined && !isRunning && (
                  <button
                    type="button"
                    className="v2-btn v2-btn--secondary v2-btn--xs"
                    disabled={readOnly || isTestingAll}
                    onClick={() => {
                      setIsTestingAll(true);
                      void onTestAllNextTests()
                        .catch(() => {})
                        .finally(() => setIsTestingAll(false));
                    }}
                  >
                    {isTestingAll ? (
                      <Loader2 size={12} className="v2-spin" aria-hidden="true" />
                    ) : (
                      <Play size={11} strokeWidth={2.2} aria-hidden="true" />
                    )}
                    Run all ({runnableHypotheses.length})
                  </button>
                )}
                <button
                  type="button"
                  className="v2-row-action-btn"
                  disabled={readOnly}
                  onClick={() => setIsAddingTopHypothesis((open) => !open)}
                >
                  + Add hypothesis
                </button>
              </div>
            </div>

            {isAddingTopHypothesis && (
              <AddHypothesisForm
                placeholder="Propose a hypothesis…"
                availableFindings={linkableFindingsForCurrentQuestion}
                checks={project.checks}
                checkFreshness={evaluated.checkFreshness}
                onAddHypothesis={onAddHypothesis}
                onClose={() => setIsAddingTopHypothesis(false)}
              />
            )}

            {hypothesisClaims.length === 0 ? (
              !isAddingTopHypothesis && (
                <p className="v2-rail-empty-note">No open hypotheses.</p>
              )
            ) : (
              <div className="v2-findings-stream">
                {hypothesisClaims.map((hyp) => {
                  const linkedFindingCount = getLinkedFindingIds(hyp.claim).filter((id) =>
                    activeFindingIdSet.has(id),
                  ).length;
                  return (
                    <HypothesisRow
                      key={hyp.claim.id}
                      evaluatedClaim={hyp}
                      checks={project.checks}
                      checkFreshness={evaluated.checkFreshness}
                      pendingUpdates={pendingByClaimId.get(hyp.claim.id) ?? EMPTY_TRACKED_CHANGES}
                      linkedFindingCount={linkedFindingCount}
                      selectedClaimId={selectedClaimId}
                      allowWebSearch={allowWebSearch}
                      readOnly={readOnly}
                      activeRunForRow={activeRunByClaimId.get(hyp.claim.id)}
                      isBusy={busyClaimIds.has(hyp.claim.id)}
                      isPinBusy={pinBusyClaimIds.has(hyp.claim.id)}
                      resolvingChangeIds={resolvingChangeIds}
                      onInspectClaim={onInspectClaim}
                      onInspectLiveValue={onInspectLiveValue}
                      onOpenSourcesForData={onOpenSourcesForData}
                      onFindDataOnline={handleFindDataOnlineForClaim}
                      onChallengeClaim={handleChallengeClaim}
                      onTestClaim={handleTestClaim}
                      {...(handlePlanTestsForClaim !== undefined
                        ? { onPlanTests: handlePlanTestsForClaim }
                        : {})}
                      onPinClaim={handlePin}
                      onEditClaim={onEditClaim}
                      onDismissClaim={onDismissClaim}
                      onAcceptChange={handleAccept}
                      onRejectChange={handleReject}
                    />
                  );
                })}
              </div>
            )}
          </section>
        );

        const recommendationsPanel = (
          <section
            id="v2-doc-panel-recommendations"
            className="v2-doc-tab-panel v2-tab-section v2-recommendations-section v2-recommendations-section--tab"
            role="tabpanel"
            aria-labelledby="v2-doc-tab-recommendations"
            aria-label="Papers & data"
          >
            <div className="v2-section-heading-row">
              <div className="v2-section-title-row">
                <h2 className="v2-section-title">Papers &amp; data</h2>
                {recommendedSources.length > 0 && (
                  <span className="v2-count-pill">{recommendedSources.length}</span>
                )}
              </div>
              {onRecommendSources !== undefined && (
                <button
                  type="button"
                  className="v2-icon-btn v2-icon-btn--sm"
                  disabled={readOnly || !allowWebSearch || isRefreshingRecs || isSearchRunActive}
                  aria-label="Refresh recommendations"
                  title={
                    !allowWebSearch
                      ? "Web search is off — turn on Web search to refresh recommendations"
                      : "Refresh recommendations (uses only your question and open gaps)"
                  }
                  onClick={() => {
                    if (!allowWebSearch || readOnly) return;
                    setIsRefreshingRecs(true);
                    void onRecommendSources()
                      .catch(() => {})
                      .finally(() => setIsRefreshingRecs(false));
                  }}
                >
                  <RefreshCw
                    size={13}
                    strokeWidth={2}
                    className={isRefreshingRecs || isSearchRunActive ? "v2-spin" : undefined}
                    aria-hidden="true"
                  />
                </button>
              )}
            </div>

            {isSearchRunActive && (
              <div className="v2-rail-progress-note" role="status">
                <Loader2 size={12} className="v2-spin v2-accent-icon" aria-hidden="true" />
                <span>Searching for related papers &amp; data…</span>
              </div>
            )}

            {recommendedSources.length > 0 ? (
              <>
                {!allowWebSearch && (
                  <p className="v2-rail-empty-note v2-rec-web-off-note">
                    Web search is off — turn on Web search to download recommended sources.{" "}
                    <button
                      type="button"
                      className="v2-inline-link-btn"
                      disabled={readOnly || isTogglingWeb}
                      onClick={() => void handleEnableWebSearch()}
                    >
                      Turn on
                    </button>
                  </p>
                )}
                <RecommendationList
                  recommendations={recommendedSources}
                  busyRecIds={busyRecIds}
                  allowWebSearch={allowWebSearch}
                  readOnly={readOnly}
                  onAddRecommendation={onAddRecommendation}
                  onDismissRecommendation={onDismissRecommendation}
                  onMarkRecBusy={markRecBusy}
                />
              </>
            ) : !allowWebSearch ? (
              <p className="v2-rail-empty-note">
                Web search is off.{" "}
                <button
                  type="button"
                  className="v2-inline-link-btn"
                  disabled={readOnly || isTogglingWeb}
                  onClick={() => void handleEnableWebSearch()}
                >
                  Turn on
                </button>
              </p>
            ) : isRunning && !isSearchRunActive ? (
              <p className="v2-rail-empty-note">Updates automatically when this run finishes</p>
            ) : !isSearchRunActive ? (
              <p className="v2-rail-empty-note">No recommendations yet.</p>
            ) : null}
          </section>
        );

        return (
          <>
            <div className="v2-doc-tabs" role="tablist" aria-label="Workspace sections">
              <button
                ref={(el) => {
                  docTabRefs.current[0] = el;
                }}
                id="v2-doc-tab-findings"
                type="button"
                role="tab"
                aria-selected={currentDocTab === "findings"}
                aria-controls="v2-doc-panel-findings"
                tabIndex={currentDocTab === "findings" ? 0 : -1}
                className={
                  currentDocTab === "findings"
                    ? "v2-doc-tab-btn v2-doc-tab-btn--active"
                    : "v2-doc-tab-btn"
                }
                onClick={() => selectDocTab("findings")}
                onKeyDown={(event) => handleDocTabKeyDown(event, 0)}
              >
                Findings ({mainFindings.length})
              </button>
              <button
                ref={(el) => {
                  docTabRefs.current[1] = el;
                }}
                id="v2-doc-tab-hypotheses"
                type="button"
                role="tab"
                aria-selected={currentDocTab === "hypotheses"}
                aria-controls="v2-doc-panel-hypotheses"
                tabIndex={currentDocTab === "hypotheses" ? 0 : -1}
                className={
                  currentDocTab === "hypotheses"
                    ? "v2-doc-tab-btn v2-doc-tab-btn--active"
                    : "v2-doc-tab-btn"
                }
                onClick={() => selectDocTab("hypotheses")}
                onKeyDown={(event) => handleDocTabKeyDown(event, 1)}
              >
                Hypotheses ({hypothesisClaims.length})
              </button>
              <button
                ref={(el) => {
                  docTabRefs.current[2] = el;
                }}
                id="v2-doc-tab-recommendations"
                type="button"
                role="tab"
                aria-selected={currentDocTab === "recommendations"}
                aria-controls="v2-doc-panel-recommendations"
                tabIndex={currentDocTab === "recommendations" ? 0 : -1}
                className={
                  currentDocTab === "recommendations"
                    ? "v2-doc-tab-btn v2-doc-tab-btn--active"
                    : "v2-doc-tab-btn"
                }
                onClick={() => selectDocTab("recommendations")}
                onKeyDown={(event) => handleDocTabKeyDown(event, 2)}
              >
                <span>Papers &amp; data ({recommendedSources.length})</span>
                {isSearchRunActive && (
                  <Loader2 size={12} className="v2-spin v2-accent-icon" aria-hidden="true" />
                )}
              </button>
            </div>

            {currentDocTab === "findings" && findingsPanel}
            {currentDocTab === "hypotheses" && hypothesesPanel}
            {currentDocTab === "recommendations" && recommendationsPanel}
          </>
        );
      })()}
    </div>
  );
}
