import {
  Check as CheckIcon,
  Compass,
  Globe,
  HelpCircle,
  Loader2,
  Pencil,
  Pin,
  Play,
  Plus,
  Search,
  ShieldAlert,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import { Fragment, useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import type {
  V2ActiveRunReport,
  V2FigureItem,
  V2ResolveDirectionRequest,
  V2SourceInfo,
} from "../../v2/api-types.ts";
import {
  classifyRetiredKind,
  formatActiveRunLabelPlain,
  formatClaimProsePlain,
  formatClaimWhySentence,
  formatEvidenceRoleLabel,
  formatEvidenceSourceLabel,
  formatPlainOutcomeLabel,
  formatRobustnessSummary,
  formatStaleReasonsPlain,
  getEffectiveNeedsData,
  hasOpenDirectionBrief,
  resolvePlainOutcomeTone,
  resolveTextWithLiveValues,
  sanitizeProgressMessage,
  stripClaimProsePrefix,
  truncatePlainText,
  type PlainOutcomeTone,
} from "../../v2/draft-renderer.ts";
import type {
  Check,
  CheckFreshness,
  ClaimRelevanceRole,
  DirectionAnswer,
  DirectionQuestion,
  EvaluatedClaim,
  EvaluatedProject,
  ProjectDirectionBrief,
  TrackedChange,
} from "../../v2/types.ts";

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
  selectedClaimId?: string;
  detailPane?: ReactNode;
  onUpdateMeta: (patch: { title?: string; question?: string; scopeNotes?: string }) => Promise<void>;
  onSelectQuestion: (question: string) => Promise<void>;
  onToggleAllowWebSearch: (allowWebSearch: boolean) => Promise<void>;
  onStartDirectionGrill: () => Promise<void>;
  onResolveDirectionGrill: (req: Omit<V2ResolveDirectionRequest, "choice">) => Promise<void>;
  onAddSources: () => void;
  onOpenSourcesForData?: (claimId?: string) => void;
  onSearchPapers: () => Promise<void>;
  onStartIntake: () => Promise<void>;
  onEditClaim: (claimId: string, text: string) => Promise<void>;
  onPinClaim: (claimId: string, pinned: boolean) => Promise<void>;
  onDismissClaim: (claimId: string, reason?: string) => Promise<void>;
  onAcceptChange: (changeId: string) => Promise<void>;
  onRejectChange: (changeId: string, reason?: string) => Promise<void>;
  onInspectClaim: (claimId: string, checkId?: string) => void;
  onInspectLiveValue: (claimId: string, checkId: string) => void;
  onChallengeClaim: (claimId: string) => Promise<void>;
  onTestClaim: (claimId: string) => Promise<void>;
  onSearchForClaim: (claimId: string, kind?: "papers" | "data" | "any") => Promise<void>;
  onOpenFigureLightbox?: (checkId: string) => void;
  onStopRuns?: () => void;
  onAddHypothesis?: (
    text: string,
    options?: { explainsClaimId?: string; testImmediately?: boolean },
  ) => Promise<void>;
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
  const segments = scanPlaceholderTokens(evaluatedClaim.claim.text);
  let bindingIdx = 0;
  let brokenIdx = 0;
  let strippedLeadingPrefix = false;

  return segments.map((segment, index) => {
    if (segment.kind === "text") {
      const value = !strippedLeadingPrefix ? stripClaimProsePrefix(segment.value) : segment.value;
      strippedLeadingPrefix = true;
      return <Fragment key={index}>{value}</Fragment>;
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

    const resolvedFallback = resolveTextWithLiveValues(raw, checks, { checkFreshness });
    return <Fragment key={index}>{resolvedFallback}</Fragment>;
  });
}

type StatusDotTone = "good" | "warn" | "danger" | "neutral" | "accent";

function toStatusDotTone(tone: PlainOutcomeTone): StatusDotTone {
  switch (tone) {
    case "held":
      return "good";
    case "fragile":
    case "needs-data":
    case "papers-disagree":
    case "stale":
      return "warn";
    case "ruled-out":
      return "danger";
    case "reported":
      return "accent";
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

interface HypothesisGroup {
  key: string;
  headingId?: string;
  heading: string;
  explainsClaimId?: string;
  claims: EvaluatedClaim[];
}

interface PartitionedClaims {
  mainFindings: EvaluatedClaim[];
  backgroundFindings: EvaluatedClaim[];
  hypothesisClaims: EvaluatedClaim[];
  hypothesisGroups: HypothesisGroup[];
  hypothesesByFindingId: Map<string, EvaluatedClaim[]>;
  retiredOtherClaims: EvaluatedClaim[];
}

function hasNonEmptyExplainsParent(item: EvaluatedClaim): boolean {
  const parentId = item.claim.explainsClaimId?.trim();
  return parentId !== undefined && parentId !== "" && parentId !== item.claim.id;
}

function hasCompetingGroup(item: EvaluatedClaim): boolean {
  const groupId = item.claim.competingGroupId?.trim();
  return groupId !== undefined && groupId !== "";
}

function isHypothesisClaim(item: EvaluatedClaim): boolean {
  if (hasNonEmptyExplainsParent(item)) return true;
  if (hasCompetingGroup(item)) return true;
  if (item.claim.relevanceRole === "alternative") return true;
  if (
    item.claim.retiredAt === undefined &&
    item.claim.authoredBy.actor === "scientist" &&
    item.claim.evidence.length === 0 &&
    item.claim.relevanceRole !== "background"
  ) {
    return true;
  }
  return false;
}

function partitionDocumentClaims(
  allClaims: readonly EvaluatedClaim[],
  checks: Readonly<Record<string, Check>>,
  checkFreshness: Readonly<Record<string, CheckFreshness>>,
): PartitionedClaims {
  const byId = new Map<string, EvaluatedClaim>();
  for (const item of allClaims) {
    byId.set(item.claim.id, item);
  }

  const mainFindingsRaw: EvaluatedClaim[] = [];
  const backgroundFindings: EvaluatedClaim[] = [];
  const hypothesisClaims: EvaluatedClaim[] = [];
  const retiredOtherClaims: EvaluatedClaim[] = [];

  for (const item of allClaims) {
    const isHyp = isHypothesisClaim(item);
    if (item.claim.retiredAt !== undefined) {
      const retiredKind = classifyRetiredKind(item.claim, item.predicates);
      if (retiredKind === "contradicted" && isHyp) {
        hypothesisClaims.push(item);
      } else {
        retiredOtherClaims.push(item);
      }
      continue;
    }

    if (isHyp) {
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

  // Group hypotheses: first by parent finding (explainsClaimId), then competingGroupId (>=2), then General.
  const hypothesesByFindingId = new Map<string, EvaluatedClaim[]>();
  const unparentedHypotheses: EvaluatedClaim[] = [];

  for (const item of hypothesisClaims) {
    const parentId = item.claim.explainsClaimId?.trim();
    if (parentId !== undefined && parentId !== "" && parentId !== item.claim.id && byId.has(parentId)) {
      const existing = hypothesesByFindingId.get(parentId);
      if (existing !== undefined) {
        existing.push(item);
      } else {
        hypothesesByFindingId.set(parentId, [item]);
      }
    } else {
      unparentedHypotheses.push(item);
    }
  }

  const hypothesisGroups: HypothesisGroup[] = [];
  const emittedParentIds = new Set<string>();

  function pushParentGroup(parentId: string) {
    if (emittedParentIds.has(parentId)) return;
    const members = hypothesesByFindingId.get(parentId);
    if (members === undefined || members.length === 0) return;
    emittedParentIds.add(parentId);
    const parent = byId.get(parentId);
    const parentSnippet =
      parent !== undefined
        ? truncatePlainText(formatClaimProsePlain(parent, checks, checkFreshness), 96)
        : parentId;
    hypothesisGroups.push({
      key: `explains-${parentId}`,
      headingId: `v2-hyp-group-${parentId}`,
      heading: `Explains: ${parentSnippet}`,
      explainsClaimId: parentId,
      claims: members,
    });
  }

  for (const finding of mainFindings) {
    pushParentGroup(finding.claim.id);
  }
  for (const finding of backgroundFindings) {
    pushParentGroup(finding.claim.id);
  }
  for (const parentId of hypothesesByFindingId.keys()) {
    pushParentGroup(parentId);
  }

  const competingMap = new Map<string, EvaluatedClaim[]>();
  const generalHypotheses: EvaluatedClaim[] = [];

  for (const item of unparentedHypotheses) {
    const groupId = item.claim.competingGroupId?.trim();
    if (groupId !== undefined && groupId !== "") {
      const list = competingMap.get(groupId);
      if (list !== undefined) {
        list.push(item);
      } else {
        competingMap.set(groupId, [item]);
      }
    } else {
      generalHypotheses.push(item);
    }
  }

  for (const [groupId, members] of competingMap.entries()) {
    if (members.length >= 2) {
      hypothesisGroups.push({
        key: `competing-${groupId}`,
        headingId: `v2-hyp-competing-${groupId}`,
        heading: "Competing hypotheses",
        claims: members,
      });
    } else {
      generalHypotheses.push(...members);
    }
  }

  if (generalHypotheses.length > 0) {
    hypothesisGroups.push({
      key: "general",
      heading: "General hypotheses",
      claims: generalHypotheses,
    });
  }

  return {
    mainFindings,
    backgroundFindings,
    hypothesisClaims,
    hypothesisGroups,
    hypothesesByFindingId,
    retiredOtherClaims,
  };
}

function formatLinkedHypothesesSummary(
  hypotheses: readonly EvaluatedClaim[],
  checks: Readonly<Record<string, Check>>,
  checkFreshness: Readonly<Record<string, CheckFreshness>>,
): string {
  const total = hypotheses.length;
  const counts = new Map<string, number>();
  const order = [
    "supported",
    "rejected",
    "fragile",
    "needs data",
    "untested",
    "papers disagree",
    "needs rerun",
  ] as const;

  for (const hyp of hypotheses) {
    const tone = resolvePlainOutcomeTone(hyp, checks, checkFreshness);
    const bucket =
      tone === "held" || tone === "reported"
        ? "supported"
        : tone === "ruled-out"
          ? "rejected"
          : tone === "fragile"
            ? "fragile"
            : tone === "needs-data"
              ? "needs data"
              : tone === "papers-disagree"
                ? "papers disagree"
                : tone === "stale"
                  ? "needs rerun"
                  : "untested";
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  }

  const parts: string[] = [];
  for (const key of order) {
    const n = counts.get(key) ?? 0;
    if (n > 0) {
      parts.push(`${n} ${key}`);
    }
  }

  const prefix = `${total} ${total === 1 ? "hypothesis" : "hypotheses"}`;
  return parts.length > 0 ? `${prefix} · ${parts.join(", ")} →` : `${prefix} →`;
}

function findPrimaryFigure(
  evaluatedClaim: EvaluatedClaim,
  figureByCheckId: ReadonlyMap<string, V2FigureItem>,
): V2FigureItem | undefined {
  for (const link of evaluatedClaim.claim.evidence) {
    if (link.role === "primary") {
      const fig = figureByCheckId.get(link.checkId);
      if (fig?.figureUrl !== undefined) return fig;
    }
  }
  for (const link of evaluatedClaim.claim.evidence) {
    const fig = figureByCheckId.get(link.checkId);
    if (fig?.figureUrl !== undefined) return fig;
  }
  return undefined;
}

function formatHypothesisPrediction(evaluatedClaim: EvaluatedClaim): string | undefined {
  const preds: string[] = [];
  for (const link of evaluatedClaim.claim.evidence) {
    if (link.predicts === undefined) continue;
    const { metric, low, high } = link.predicts;
    if (low !== null && high !== null) {
      preds.push(`${metric} between ${low} and ${high}`);
    } else if (low !== null) {
      preds.push(`${metric} ≥ ${low}`);
    } else if (high !== null) {
      preds.push(`${metric} ≤ ${high}`);
    }
  }
  if (preds.length > 0) return `Predicts: ${preds.join("; ")}`;
  if (evaluatedClaim.claim.mechanismColumn !== undefined && evaluatedClaim.claim.mechanismColumn.trim() !== "") {
    return `Mechanism: ${evaluatedClaim.claim.mechanismColumn.trim()}`;
  }
  return undefined;
}

function formatHypothesisObservedSummary(
  evaluatedClaim: EvaluatedClaim,
  checks: Record<string, Check>,
  checkFreshness: Readonly<Record<string, CheckFreshness>>,
): string | undefined {
  const tone = resolvePlainOutcomeTone(evaluatedClaim, checks, checkFreshness);
  if (tone === "needs-data") {
    return undefined;
  }
  const robustness = formatRobustnessSummary(evaluatedClaim, checks, checkFreshness);
  if (robustness !== undefined && robustness.tone !== "ok") {
    return robustness.label;
  }
  if (evaluatedClaim.claim.retiredAt !== undefined || evaluatedClaim.primaryStatus !== "untested") {
    const why = formatClaimWhySentence(evaluatedClaim, checks, checkFreshness).trim();
    if (why !== "") return why;
  }
  return undefined;
}

function claimHasDataCheck(evaluatedClaim: EvaluatedClaim, checks: Record<string, Check>): boolean {
  return evaluatedClaim.claim.evidence.some((link) => {
    const check = checks[link.checkId];
    return check !== undefined && check.kind === "data";
  });
}

interface ClaimRowActionsProps {
  outcomeTone: PlainOutcomeTone;
  isHypothesis: boolean;
  hasDataCheck: boolean;
  isPinned: boolean;
  isBusy: boolean;
  isPinBusy: boolean;
  onChallenge: () => Promise<void>;
  onTest: () => Promise<void>;
  onPinToggle: () => Promise<void>;
  onStartEdit: () => void;
  onStartDismiss: () => void;
}

function ClaimRowActions({
  outcomeTone,
  isHypothesis,
  hasDataCheck,
  isPinned,
  isBusy,
  isPinBusy,
  onChallenge,
  onTest,
  onPinToggle,
  onStartEdit,
  onStartDismiss,
}: ClaimRowActionsProps) {
  const canStressTest =
    !isHypothesis && hasDataCheck && (outcomeTone === "held" || outcomeTone === "fragile");
  return (
    <div className="v2-row-actions" onClick={(event) => event.stopPropagation()}>
      {isHypothesis && outcomeTone === "not-tested" && (
        <button
          type="button"
          className="v2-row-action-btn"
          disabled={isBusy}
          onClick={() => void onTest()}
        >
          {isBusy && <Loader2 size={11} className="v2-spin" aria-hidden="true" />}
          Test
        </button>
      )}

      {canStressTest && (
        <div className="v2-hover-explain-anchor">
          <button
            type="button"
            className="v2-row-action-btn"
            disabled={isBusy}
            onClick={() => void onChallenge()}
          >
            {isBusy && <Loader2 size={11} className="v2-spin" aria-hidden="true" />}
            Stress-test
          </button>
          <div className="v2-hover-explain v2-hover-explain--right" role="tooltip">
            <div className="v2-hover-explain-title">Stress-test</div>
            <p className="v2-hover-explain-body">
              Runs new checks designed to break this finding—testing subgroups, confounders, or controls.
            </p>
          </div>
        </div>
      )}

      <div className="v2-hover-explain-anchor">
        <button
          type="button"
          className="v2-row-action-btn"
          disabled={isPinBusy}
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

      <button type="button" className="v2-row-action-btn" onClick={onStartEdit}>
        Edit
      </button>

      <button
        type="button"
        className="v2-row-action-btn v2-row-action-btn--danger"
        onClick={onStartDismiss}
      >
        Dismiss
      </button>
    </div>
  );
}

interface AddHypothesisFormProps {
  placeholder: string;
  explainsClaimId?: string;
  onAddHypothesis?: (
    text: string,
    options?: { explainsClaimId?: string; testImmediately?: boolean },
  ) => Promise<void>;
  onClose: () => void;
}

function AddHypothesisForm({
  placeholder,
  explainsClaimId,
  onAddHypothesis,
  onClose,
}: AddHypothesisFormProps) {
  const [text, setText] = useState("");
  const [submittingMode, setSubmittingMode] = useState<"add" | "test">();
  const [error, setError] = useState<string>();

  async function submit(testImmediately: boolean) {
    const trimmed = text.trim();
    if (trimmed === "" || submittingMode !== undefined) return;
    setSubmittingMode(testImmediately ? "test" : "add");
    setError(undefined);
    try {
      await onAddHypothesis?.(trimmed, {
        ...(explainsClaimId !== undefined ? { explainsClaimId } : {}),
        testImmediately,
      });
      setText("");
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
        void submit(false);
      }}
    >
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
      <button type="submit" className="v2-btn v2-btn--secondary v2-btn--xs" disabled={!canSubmit}>
        {submittingMode === "add" && <Loader2 size={11} className="v2-spin" aria-hidden="true" />}
        Add
      </button>
      <button
        type="button"
        className="v2-btn v2-btn--primary v2-btn--xs"
        disabled={!canSubmit}
        onClick={() => void submit(true)}
      >
        {submittingMode === "test" && <Loader2 size={11} className="v2-spin" aria-hidden="true" />}
        Add &amp; test
      </button>
      <button type="button" className="v2-btn v2-btn--ghost v2-btn--xs" disabled={isBusy} onClick={onClose}>
        Cancel
      </button>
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
  onAccept: (changeId: string) => Promise<void>;
  onReject: (changeId: string) => Promise<void>;
}

function InlinePendingUpdateBanner({
  change,
  isPinned,
  checks,
  checkFreshness,
  isBusy,
  onAccept,
  onReject,
}: InlinePendingBannerProps) {
  const resolveInline = (raw: string): string =>
    resolveTextWithLiveValues(raw, checks, { checkFreshness });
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
          disabled={isBusy}
          onClick={() => void onReject(change.id)}
        >
          Keep mine
        </button>
        <button
          type="button"
          className="v2-btn v2-btn--primary v2-btn--xs"
          disabled={isBusy}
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
  figureByCheckId: ReadonlyMap<string, V2FigureItem>;
  pendingUpdates: TrackedChange[];
  selectedClaimId?: string;
  isSplitView?: boolean;
  isBusy: boolean;
  isPinBusy: boolean;
  resolvingChangeIds: ReadonlySet<string>;
  onInspectClaim: (claimId: string, checkId?: string) => void;
  onInspectLiveValue: (claimId: string, checkId: string) => void;
  onOpenFigureLightbox?: (checkId: string) => void;
  onOpenSourcesForData?: (claimId?: string) => void;
  onChallengeClaim: (claimId: string) => Promise<void>;
  onTestClaim: (claimId: string) => Promise<void>;
  onPinClaim: (claimId: string, pinned: boolean) => Promise<void>;
  onEditClaim: (claimId: string, text: string) => Promise<void>;
  onDismissClaim: (claimId: string, reason?: string) => Promise<void>;
  onAcceptChange: (changeId: string) => Promise<void>;
  onRejectChange: (changeId: string) => Promise<void>;
}

function HypothesisRow({
  evaluatedClaim,
  checks,
  checkFreshness,
  figureByCheckId,
  pendingUpdates,
  selectedClaimId,
  isSplitView,
  isBusy,
  isPinBusy,
  resolvingChangeIds,
  onInspectClaim,
  onInspectLiveValue,
  onOpenFigureLightbox,
  onOpenSourcesForData,
  onChallengeClaim,
  onTestClaim,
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
  const label = formatPlainOutcomeLabel(evaluatedClaim, checks, checkFreshness);
  const evidenceSource = formatEvidenceSourceLabel(evaluatedClaim, checks);
  const effectiveNeedsData = tone === "needs-data" ? getEffectiveNeedsData(evaluatedClaim, checks) : undefined;
  const hasDataCheck = claimHasDataCheck(evaluatedClaim, checks);
  const primaryFig = findPrimaryFigure(evaluatedClaim, figureByCheckId);
  const prediction = useMemo(() => formatHypothesisPrediction(evaluatedClaim), [evaluatedClaim]);
  const observedSummary = useMemo(
    () => formatHypothesisObservedSummary(evaluatedClaim, checks, checkFreshness),
    [evaluatedClaim, checks, checkFreshness],
  );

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

  return (
    <article
      id={`v2-claim-${claimId}`}
      className={isSelected ? "v2-finding-card v2-finding-card--selected" : "v2-finding-card"}
      onClick={() => {
        if (!isEditing && !isDismissOpen) {
          onInspectClaim(claimId);
        }
      }}
    >
      <div className="v2-finding-head">
        <div className="v2-finding-badges">
          <StatusDot tone={tone} label={label} suffix={evidenceSource} />
          {isPinned && <PinnedIndicator />}
        </div>

        {!isRetired && (
          <ClaimRowActions
            outcomeTone={tone}
            isHypothesis={true}
            hasDataCheck={hasDataCheck}
            isPinned={isPinned}
            isBusy={isBusy}
            isPinBusy={isPinBusy}
            onChallenge={() => onChallengeClaim(claimId)}
            onTest={() => onTestClaim(claimId)}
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
        )}
      </div>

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
        <p className="v2-claim-prose">
          {renderClaimProse(evaluatedClaim, checks, checkFreshness, onInspectLiveValue)}
        </p>
      )}

      {(prediction !== undefined || observedSummary !== undefined) && (
        <p className="v2-relevance-note">
          {[prediction, observedSummary].filter((part): part is string => part !== undefined).join(" · ")}
        </p>
      )}

      {effectiveNeedsData !== undefined && (
        <div className="v2-needs-data-callout" role="note" onClick={(event) => event.stopPropagation()}>
          <HelpCircle size={13} strokeWidth={2.1} aria-hidden="true" />
          <span className="v2-needs-data-text">
            <strong>Needs data:</strong> {resolveTextWithLiveValues(effectiveNeedsData, checks, { checkFreshness })}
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

      {!isSplitView && primaryFig?.figureUrl !== undefined && (() => {
        const figTitle = resolveTextWithLiveValues(primaryFig.checkTitle, checks, { checkFreshness });
        return (
          <button
            type="button"
            className="v2-hyp-fig-thumb"
            onClick={(event) => {
              event.stopPropagation();
              onOpenFigureLightbox?.(primaryFig.checkId);
            }}
            aria-label={`Open figure ${figTitle}`}
          >
            <img src={primaryFig.figureUrl} alt={figTitle} loading="lazy" />
          </button>
        );
      })()}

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
          onAccept={onAcceptChange}
          onReject={onRejectChange}
        />
      ))}
    </article>
  );
}

interface FindingCardProps {
  evaluatedClaim: EvaluatedClaim;
  checks: Record<string, Check>;
  checkFreshness: Readonly<Record<string, CheckFreshness>>;
  figureByCheckId: ReadonlyMap<string, V2FigureItem>;
  linkedHypotheses: EvaluatedClaim[];
  pendingUpdates: TrackedChange[];
  selectedClaimId?: string;
  isSplitView?: boolean;
  busyClaimIds: ReadonlySet<string>;
  pinBusyClaimIds: ReadonlySet<string>;
  resolvingChangeIds: ReadonlySet<string>;
  onInspectClaim: (claimId: string, checkId?: string) => void;
  onInspectLiveValue: (claimId: string, checkId: string) => void;
  onOpenFigureLightbox?: (checkId: string) => void;
  onOpenSourcesForData?: (claimId?: string) => void;
  onChallengeClaim: (claimId: string) => Promise<void>;
  onTestClaim: (claimId: string) => Promise<void>;
  onPinClaim: (claimId: string, pinned: boolean) => Promise<void>;
  onEditClaim: (claimId: string, text: string) => Promise<void>;
  onDismissClaim: (claimId: string, reason?: string) => Promise<void>;
  onAcceptChange: (changeId: string) => Promise<void>;
  onRejectChange: (changeId: string) => Promise<void>;
}

function FindingCard({
  evaluatedClaim,
  checks,
  checkFreshness,
  figureByCheckId,
  linkedHypotheses,
  pendingUpdates,
  selectedClaimId,
  isSplitView,
  busyClaimIds,
  pinBusyClaimIds,
  resolvingChangeIds,
  onInspectClaim,
  onInspectLiveValue,
  onOpenFigureLightbox,
  onOpenSourcesForData,
  onChallengeClaim,
  onTestClaim,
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
  const hasDataCheck = claimHasDataCheck(evaluatedClaim, checks);
  const effectiveNeedsData =
    outcomeTone === "needs-data" ? getEffectiveNeedsData(evaluatedClaim, checks) : undefined;
  const primaryFigure = findPrimaryFigure(evaluatedClaim, figureByCheckId);
  const robustness = useMemo(
    () => formatRobustnessSummary(evaluatedClaim, checks, checkFreshness),
    [evaluatedClaim, checks, checkFreshness],
  );
  const plainStaleReasons = useMemo(
    () => formatStaleReasonsPlain(evaluatedClaim.staleReasons, checks),
    [evaluatedClaim.staleReasons, checks],
  );
  const linkedHypSummary = useMemo(
    () =>
      linkedHypotheses.length > 0
        ? formatLinkedHypothesesSummary(linkedHypotheses, checks, checkFreshness)
        : undefined,
    [linkedHypotheses, checks, checkFreshness],
  );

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

  return (
    <article
      id={`v2-claim-${claimId}`}
      className={isSelected ? "v2-finding-card v2-finding-card--selected" : "v2-finding-card"}
      onClick={() => {
        if (!isEditing && !isDismissOpen) {
          onInspectClaim(claimId);
        }
      }}
    >
      <div className="v2-finding-head">
        <div className="v2-finding-badges">
          <StatusDot tone={outcomeTone} label={outcomeLabel} suffix={evidenceSource} />
          {isPinned && <PinnedIndicator />}
        </div>

        <ClaimRowActions
          outcomeTone={outcomeTone}
          isHypothesis={false}
          hasDataCheck={hasDataCheck}
          isPinned={isPinned}
          isBusy={isBusy}
          isPinBusy={isPinBusy}
          onChallenge={() => onChallengeClaim(claimId)}
          onTest={() => onTestClaim(claimId)}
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
            <strong>Needs data:</strong> {resolveTextWithLiveValues(effectiveNeedsData, checks, { checkFreshness })}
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

      {!isSplitView && primaryFigure !== undefined && primaryFigure.figureUrl !== undefined && (() => {
        const figTitle = resolveTextWithLiveValues(primaryFigure.checkTitle, checks, { checkFreshness });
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
          onAccept={onAcceptChange}
          onReject={onRejectChange}
        />
      ))}

      {linkedHypSummary !== undefined && (
        <button
          type="button"
          className="v2-finding-hyp-link"
          onClick={(event) => {
            event.stopPropagation();
            document
              .getElementById(`v2-hyp-group-${claimId}`)
              ?.scrollIntoView({ behavior: "smooth", block: "start" });
          }}
        >
          {linkedHypSummary}
        </button>
      )}
    </article>
  );
}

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
  onToggleAllowWebSearch: (allowWebSearch: boolean) => Promise<void>;
  onResolveDirectionGrill: (req: Omit<V2ResolveDirectionRequest, "choice">) => Promise<void>;
}

function DirectionGrillCard({
  projectId,
  directionBrief,
  resolvedOverview,
  checks,
  checkFreshness,
  allowWebSearch,
  onToggleAllowWebSearch,
  onResolveDirectionGrill,
}: DirectionGrillCardProps) {
  const [selectedByQuestion, setSelectedByQuestion] = useState<Record<string, string>>(() =>
    buildInitialDirectionSelections(directionBrief.questions),
  );
  const [otherTextByQuestion, setOtherTextByQuestion] = useState<Record<string, string>>({});
  const [resolvingAction, setResolvingAction] = useState<"apply" | "skip">();
  const [pickingOptionId, setPickingOptionId] = useState<string>();
  const [optimisticWebSearch, setOptimisticWebSearch] = useState<boolean>();
  const [isTogglingWeb, setIsTogglingWeb] = useState(false);
  const [localError, setLocalError] = useState<string>();

  const effectiveAllowWebSearch = optimisticWebSearch ?? allowWebSearch;

  // Reset radio selections and custom inputs whenever a new direction brief is generated or project changes.
  useEffect(() => {
    setSelectedByQuestion(buildInitialDirectionSelections(directionBrief.questions));
    setOtherTextByQuestion({});
    setPickingOptionId(undefined);
    setOptimisticWebSearch(undefined);
    setLocalError(undefined);
  }, [projectId, directionBrief.createdAt]);

  const resolveInline = (raw: string): string =>
    resolveTextWithLiveValues(raw, checks, { checkFreshness });

  async function handleToggleWeb(next: boolean) {
    if (isTogglingWeb || resolvingAction !== undefined) return;
    setOptimisticWebSearch(next);
    setIsTogglingWeb(true);
    setLocalError(undefined);
    try {
      await onToggleAllowWebSearch(next);
    } catch (err) {
      setLocalError((err as Error).message);
    } finally {
      setOptimisticWebSearch(undefined);
      setIsTogglingWeb(false);
    }
  }

  async function handlePickQuestionCard(questionId: string, optionId: string) {
    if (resolvingAction !== undefined) return;
    setResolvingAction("apply");
    setPickingOptionId(optionId);
    setLocalError(undefined);
    try {
      await onResolveDirectionGrill({
        action: "apply",
        answers: { [questionId]: { optionId } },
        allowWebSearch: effectiveAllowWebSearch,
      });
    } catch (err) {
      setLocalError((err as Error).message);
    } finally {
      setResolvingAction(undefined);
      setPickingOptionId(undefined);
    }
  }

  async function handleSubmitCustomDirectionQuestion(questionId: string, event: FormEvent) {
    event.preventDefault();
    const trimmed = (otherTextByQuestion[questionId] ?? "").trim();
    if (trimmed === "" || resolvingAction !== undefined) return;
    setResolvingAction("apply");
    setLocalError(undefined);
    try {
      await onResolveDirectionGrill({
        action: "apply",
        answers: { [questionId]: { otherText: trimmed } },
        allowWebSearch: effectiveAllowWebSearch,
      });
    } catch (err) {
      setLocalError((err as Error).message);
    } finally {
      setResolvingAction(undefined);
    }
  }

  async function handleApply() {
    if (resolvingAction !== undefined) return;
    setResolvingAction("apply");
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
      await onResolveDirectionGrill({ action: "apply", answers, allowWebSearch: effectiveAllowWebSearch });
    } finally {
      setResolvingAction(undefined);
    }
  }

  async function handleSkip() {
    if (resolvingAction !== undefined) return;
    setResolvingAction("skip");
    setLocalError(undefined);
    try {
      await onResolveDirectionGrill({ action: "skip", allowWebSearch: effectiveAllowWebSearch });
    } finally {
      setResolvingAction(undefined);
    }
  }

  function selectOption(questionId: string, optionId: string) {
    setSelectedByQuestion((prev) => ({ ...prev, [questionId]: optionId }));
    setOtherTextByQuestion((prev) => {
      if ((prev[questionId] ?? "") === "") return prev;
      return { ...prev, [questionId]: "" };
    });
  }

  const isBusy = resolvingAction !== undefined;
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
            <p className="v2-source-overview-text">{resolvedOverview}</p>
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
              {resolvingAction === "apply" && pickingOptionId === undefined && (
                <Loader2 size={12} className="v2-spin" aria-hidden="true" />
              )}
              Continue
            </button>
          </form>
        </div>

        {localError !== undefined && <p className="v2-inline-error">{localError}</p>}

        <div className="v2-direction-footer">
          <label className="v2-direction-web-toggle">
            <input
              type="checkbox"
              checked={effectiveAllowWebSearch}
              disabled={isTogglingWeb || isBusy}
              onChange={(event) => void handleToggleWeb(event.target.checked)}
            />
            <Globe size={13} strokeWidth={2} className="v2-muted-icon" aria-hidden="true" />
            <span>Allow web search — search online if data is missing</span>
          </label>

          <div className="v2-direction-actions">
            <button
              type="button"
              className="v2-btn v2-btn--secondary"
              disabled={isBusy}
              onClick={() => void handleSkip()}
            >
              {resolvingAction === "skip" && (
                <Loader2 size={13} className="v2-spin" aria-hidden="true" />
              )}
              Skip &amp; run now
            </button>
          </div>
        </div>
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
          <p className="v2-source-overview-text">{resolvedOverview}</p>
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

      <div className="v2-direction-footer">
        <label className="v2-direction-web-toggle">
          <input
            type="checkbox"
            checked={effectiveAllowWebSearch}
            disabled={isTogglingWeb || isBusy}
            onChange={(event) => void handleToggleWeb(event.target.checked)}
          />
          <Globe size={13} strokeWidth={2} className="v2-muted-icon" aria-hidden="true" />
          <span>Allow web search — search online if data is missing</span>
        </label>

        <div className="v2-direction-actions">
          <button
            type="button"
            className="v2-btn v2-btn--secondary"
            disabled={isBusy}
            onClick={() => void handleSkip()}
          >
            {resolvingAction === "skip" && (
              <Loader2 size={13} className="v2-spin" aria-hidden="true" />
            )}
            Skip &amp; run now
          </button>
          <button
            type="button"
            className="v2-btn v2-btn--primary"
            disabled={isBusy}
            onClick={() => void handleApply()}
          >
            {resolvingAction === "apply" ? (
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
  selectedClaimId,
  detailPane,
  onUpdateMeta,
  onSelectQuestion,
  onToggleAllowWebSearch,
  onStartDirectionGrill,
  onResolveDirectionGrill,
  onAddSources,
  onOpenSourcesForData,
  onSearchPapers,
  onStartIntake,
  onEditClaim,
  onPinClaim,
  onDismissClaim,
  onAcceptChange,
  onRejectChange,
  onInspectClaim,
  onInspectLiveValue,
  onChallengeClaim,
  onTestClaim,
  onSearchForClaim,
  onOpenFigureLightbox,
  onStopRuns,
  onAddHypothesis,
}: DraftDocumentProps) {
  const { project } = evaluated;
  const [editingQuestion, setEditingQuestion] = useState(false);
  const [questionDraft, setQuestionDraft] = useState(project.question);
  const [customQuestionDraft, setCustomQuestionDraft] = useState("");
  const [selectingQuestion, setSelectingQuestion] = useState<string>();
  const [savingMeta, setSavingMeta] = useState(false);
  const [metaError, setMetaError] = useState<string>();

  const isSplitView = detailPane !== undefined;
  const [resolvingChangeIds, setResolvingChangeIds] = useState<ReadonlySet<string>>(() => new Set());
  const [busyClaimIds, setBusyClaimIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pinBusyClaimIds, setPinBusyClaimIds] = useState<ReadonlySet<string>>(() => new Set());
  const [isStartingDirection, setIsStartingDirection] = useState(false);
  const [isSkippingDirectionProgress, setIsSkippingDirectionProgress] = useState(false);
  const [isSearchingPapers, setIsSearchingPapers] = useState(false);
  const [isAddingTopHypothesis, setIsAddingTopHypothesis] = useState(false);
  const [addingForGroupKey, setAddingForGroupKey] = useState<string>();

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

  const {
    mainFindings,
    backgroundFindings,
    hypothesisClaims,
    hypothesisGroups,
    hypothesesByFindingId,
    retiredOtherClaims,
  } = useMemo(
    () => partitionDocumentClaims(evaluated.claims, project.checks, evaluated.checkFreshness),
    [evaluated.claims, project.checks, evaluated.checkFreshness],
  );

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
    return resolveTextWithLiveValues(overviewSummary.trim(), project.checks, {
      checkFreshness: evaluated.checkFreshness,
    });
  }, [overviewSummary, project.checks, evaluated.checkFreshness]);

  const resolvedAnswer = useMemo(() => {
    if (answerSummary === undefined || answerSummary.trim() === "") return undefined;
    return resolveTextWithLiveValues(answerSummary.trim(), project.checks, {
      checkFreshness: evaluated.checkFreshness,
    });
  }, [answerSummary, project.checks, evaluated.checkFreshness]);

  const resolvedQuestion = useMemo(
    () =>
      resolveTextWithLiveValues(project.question, project.checks, {
        checkFreshness: evaluated.checkFreshness,
      }),
    [project.question, project.checks, evaluated.checkFreshness],
  );

  const clickableSuggestedQuestions = useMemo(
    () =>
      (suggestedQuestions ?? [])
        .map((q) =>
          resolveTextWithLiveValues(q.trim(), project.checks, {
            checkFreshness: evaluated.checkFreshness,
          }).trim(),
        )
        .filter((q) => q !== "")
        .slice(0, 3),
    [suggestedQuestions, project.checks, evaluated.checkFreshness],
  );

  const directionRun = useMemo(
    () => activeRuns.find((run) => run.kind === "direction"),
    [activeRuns],
  );
  const projectForDirection = useMemo(() => {
    if (directionBrief === project.directionBrief) return project;
    if (directionBrief !== undefined) return { ...project, directionBrief };
    const { directionBrief: _dropped, ...rest } = project;
    return rest;
  }, [project, directionBrief]);
  const isDirectionBriefOpen = hasOpenDirectionBrief(projectForDirection);
  const hasParallelWorkers = useMemo(
    () => activeRuns.some((run) => run.workers !== undefined && run.workers.length > 0),
    [activeRuns],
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

  const isRunning = activeRuns.length > 0;
  useEffect(() => {
    if (isRunning && editingQuestion) {
      setEditingQuestion(false);
      setQuestionDraft(project.question);
    }
  }, [isRunning, editingQuestion, project.question]);

  async function commitQuestion() {
    setSavingMeta(true);
    setMetaError(undefined);
    try {
      await onUpdateMeta({ question: questionDraft.trim() });
      setEditingQuestion(false);
    } catch (err) {
      setMetaError((err as Error).message);
    } finally {
      setSavingMeta(false);
    }
  }

  async function handleChooseSuggestedQuestion(question: string) {
    const trimmed = question.trim();
    if (trimmed === "" || selectingQuestion !== undefined) return;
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

  async function handleAccept(changeId: string) {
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
  }

  async function handleReject(changeId: string) {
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
  }

  async function runBusyClaimAction(claimId: string, action: () => Promise<void>) {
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
  }

  async function handlePin(claimId: string, pinned: boolean) {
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
  }

  const hasAnyContent =
    mainFindings.length > 0 ||
    hypothesisClaims.length > 0 ||
    backgroundFindings.length > 0 ||
    retiredOtherClaims.length > 0 ||
    legacyAddClaimChanges.length > 0;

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
    return (
      <article
        key={retired.claim.id}
        id={`v2-claim-${retired.claim.id}`}
        className="v2-ruled-out-card"
        onClick={() => onInspectClaim(retired.claim.id)}
      >
        <div className="v2-ruled-out-main">
          <div className="v2-ruled-out-head">
            <StatusDot tone={retiredTone} label={retiredLabel} />
            <p className="v2-ruled-out-prose">
              {formatClaimProsePlain(retired, project.checks, evaluated.checkFreshness)}
            </p>
          </div>
          <p className="v2-ruled-out-reason">
            {formatClaimWhySentence(retired, project.checks, evaluated.checkFreshness)}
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
    <div
      className={
        isSplitView
          ? "v2-draft-page v2-draft-page--board v2-draft-page--split"
          : hasAnyContent
            ? "v2-draft-page v2-draft-page--board"
            : "v2-draft-page"
      }
    >
      <header className="v2-doc-header">
        {showBlankQuestionPicker ? (
          <section className="v2-suggested-questions-block" aria-label="Choose a question">
            {resolvedOverview !== undefined && (
              <div className="v2-source-overview">
                <span className="v2-doc-kicker">Source overview</span>
                <p className="v2-source-overview-text">{resolvedOverview}</p>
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
                    disabled={selectingQuestion !== undefined}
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
                onChange={(event) => setCustomQuestionDraft(event.target.value)}
                placeholder="Or type your own question…"
                aria-label="Or type your own question"
              />
              <button
                type="submit"
                className="v2-btn v2-btn--primary v2-btn--sm"
                disabled={selectingQuestion !== undefined || customQuestionDraft.trim() === ""}
              >
                Investigate
              </button>
            </form>
          </section>
        ) : (showDirectionCard || showDirectionProgress) && project.question.trim() === "" ? null : (
          <div className="v2-doc-question-block">
            <span className="v2-doc-kicker">Question</span>
            {editingQuestion && !isRunning ? (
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
                      setQuestionDraft(project.question);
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
                    setQuestionDraft(project.question);
                  }}
                >
                  Cancel
                </button>
              </form>
            ) : isRunning ? (
              <div className="v2-doc-question-readonly">
                <h1 className="v2-doc-question">
                  {project.question.trim() !== "" ? resolvedQuestion : "Add a question to focus this project…"}
                </h1>
              </div>
            ) : (
              <button
                type="button"
                className="v2-doc-question-btn"
                onClick={() => {
                  setQuestionDraft(project.question);
                  setEditingQuestion(true);
                }}
                title="Click to edit question"
              >
                <h1 className={project.question.trim() === "" ? "v2-doc-question v2-doc-question--placeholder" : "v2-doc-question"}>
                  {project.question.trim() !== "" ? resolvedQuestion : "Add a question to focus this project…"}
                </h1>
                <Pencil size={14} strokeWidth={1.9} className="v2-edit-hint-icon" aria-hidden="true" />
              </button>
            )}
          </div>
        )}

        {metaError !== undefined && <p className="v2-inline-error">{metaError}</p>}
      </header>

      {resolvedAnswer !== undefined && (
        <section className="v2-answer-card" aria-label="Answer">
          <span className="v2-doc-kicker">Answer</span>
          <p className="v2-answer-text">{resolvedAnswer}</p>
        </section>
      )}

      {showDirectionProgress && (
        <section className="v2-draft-empty" aria-label="Aligning direction">
          <div className="v2-intake-progress-card v2-direction-progress-card">
            <Loader2 size={16} className="v2-spin v2-accent-icon" aria-hidden="true" />
            <div className="v2-direction-progress-copy">
              <h2 className="v2-intake-title">Scanning your files to align direction…</h2>
              <p className="v2-intake-subtitle">{resolvedDirectionProgressSubtitle}</p>
            </div>
            <div className="v2-progress-row-actions">
              {project.question.trim() !== "" && (
                <button
                  type="button"
                  className="v2-btn v2-btn--secondary v2-btn--sm"
                  disabled={isSkippingDirectionProgress}
                  onClick={() => {
                    setIsSkippingDirectionProgress(true);
                    void onResolveDirectionGrill({ action: "skip" }).finally(() =>
                      setIsSkippingDirectionProgress(false),
                    );
                  }}
                >
                  {isSkippingDirectionProgress && (
                    <Loader2 size={12} className="v2-spin" aria-hidden="true" />
                  )}
                  Skip &amp; run now
                </button>
              )}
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
          onToggleAllowWebSearch={onToggleAllowWebSearch}
          onResolveDirectionGrill={onResolveDirectionGrill}
        />
      )}

      {!hasAnyContent && !showBlankQuestionPicker && !showDirectionProgress && !showDirectionCard && (
        <section className="v2-draft-empty" aria-label="Getting started">
          {activeRuns.length > 0 ? (
            hasParallelWorkers ? null : (
              <div className="v2-intake-progress-card">
                <Loader2 size={16} className="v2-spin v2-accent-icon" aria-hidden="true" />
                <div className="v2-direction-progress-copy">
                  <h2 className="v2-intake-title">
                    {formatActiveRunLabelPlain(
                      activeRuns[0]!,
                      evaluated.claims,
                      project.checks,
                      evaluated.checkFreshness,
                    )}
                  </h2>
                  <p className="v2-intake-subtitle">
                    {activeRuns[0]!.progress
                      ? resolveTextWithLiveValues(
                          sanitizeProgressMessage(activeRuns[0]!.progress, activeRuns[0]!.kind),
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
                  ? "Analyze your files to extract findings and testable hypotheses, or ask a question below."
                  : "Drop papers and data files anywhere here, search for papers online, or ask a question below."}
              </p>
              <div className="v2-empty-actions">
                {sources.length > 0 ? (
                  <button
                    type="button"
                    className="v2-btn v2-btn--primary"
                    disabled={isStartingDirection}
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
                    <button type="button" className="v2-btn v2-btn--primary" onClick={onAddSources}>
                      <Plus size={14} strokeWidth={2.2} aria-hidden="true" />
                      Add from my files
                    </button>
                    <button
                      type="button"
                      className="v2-btn v2-btn--secondary"
                      disabled={isSearchingPapers}
                      onClick={() => {
                        setIsSearchingPapers(true);
                        void onSearchPapers().finally(() => setIsSearchingPapers(false));
                      }}
                    >
                      {isSearchingPapers ? (
                        <Loader2 size={14} className="v2-spin" aria-hidden="true" />
                      ) : (
                        <Search size={14} strokeWidth={2} aria-hidden="true" />
                      )}
                      Search online
                    </button>
                  </>
                )}
              </div>
            </div>
          )}
        </section>
      )}

      {hasAnyContent && (() => {
        const findingsColumn = (
          <>
            {mainFindings.length > 0 && (
              <section className="v2-findings-section v2-findings-stream" aria-label="Findings">
                <div className="v2-section-heading-row">
                  <h2 className="v2-section-title">Findings</h2>
                </div>
                {mainFindings.map((claim) => (
                  <FindingCard
                    key={claim.claim.id}
                    evaluatedClaim={claim}
                    checks={project.checks}
                    checkFreshness={evaluated.checkFreshness}
                    figureByCheckId={figureByCheckId}
                    linkedHypotheses={hypothesesByFindingId.get(claim.claim.id) ?? []}
                    pendingUpdates={pendingByClaimId.get(claim.claim.id) ?? []}
                    selectedClaimId={selectedClaimId}
                    isSplitView={isSplitView}
                    busyClaimIds={busyClaimIds}
                    pinBusyClaimIds={pinBusyClaimIds}
                    resolvingChangeIds={resolvingChangeIds}
                    onInspectClaim={onInspectClaim}
                    onInspectLiveValue={onInspectLiveValue}
                    onOpenFigureLightbox={onOpenFigureLightbox}
                    onOpenSourcesForData={onOpenSourcesForData}
                    onChallengeClaim={(id) => runBusyClaimAction(id, () => onChallengeClaim(id))}
                    onTestClaim={(id) => runBusyClaimAction(id, () => onTestClaim(id))}
                    onPinClaim={handlePin}
                    onEditClaim={onEditClaim}
                    onDismissClaim={onDismissClaim}
                    onAcceptChange={handleAccept}
                    onRejectChange={handleReject}
                  />
                ))}
              </section>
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
                      checks={project.checks}
                      checkFreshness={evaluated.checkFreshness}
                      figureByCheckId={figureByCheckId}
                      linkedHypotheses={hypothesesByFindingId.get(claim.claim.id) ?? []}
                      pendingUpdates={pendingByClaimId.get(claim.claim.id) ?? []}
                      selectedClaimId={selectedClaimId}
                      isSplitView={isSplitView}
                      busyClaimIds={busyClaimIds}
                      pinBusyClaimIds={pinBusyClaimIds}
                      resolvingChangeIds={resolvingChangeIds}
                      onInspectClaim={onInspectClaim}
                      onInspectLiveValue={onInspectLiveValue}
                      onOpenFigureLightbox={onOpenFigureLightbox}
                      onOpenSourcesForData={onOpenSourcesForData}
                      onChallengeClaim={(id) => runBusyClaimAction(id, () => onChallengeClaim(id))}
                      onTestClaim={(id) => runBusyClaimAction(id, () => onTestClaim(id))}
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
                      resolveTextWithLiveValues(change.proposedText ?? "", project.checks, {
                        checkFreshness: evaluated.checkFreshness,
                      }),
                    );
                    const resolvedReason = resolveTextWithLiveValues(change.reason, project.checks, {
                      checkFreshness: evaluated.checkFreshness,
                    });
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
                            disabled={isBusy}
                            onClick={() => void handleAccept(change.id)}
                          >
                            <CheckIcon size={12} strokeWidth={2.3} aria-hidden="true" />
                            Accept
                          </button>
                          <button
                            type="button"
                            className="v2-btn v2-btn--ghost v2-btn--xs"
                            disabled={isBusy}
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
          </>
        );

        const hypothesesColumn = (
          <section className="v2-hypotheses-top-section" aria-label="Hypotheses">
            <div className="v2-section-heading-row">
              <h2 className="v2-section-title">Hypotheses</h2>
              <button
                type="button"
                className="v2-row-action-btn"
                onClick={() => setIsAddingTopHypothesis((open) => !open)}
              >
                + Add hypothesis
              </button>
            </div>

            {isAddingTopHypothesis && (
              <AddHypothesisForm
                placeholder="Propose a hypothesis to test…"
                onAddHypothesis={onAddHypothesis}
                onClose={() => setIsAddingTopHypothesis(false)}
              />
            )}

            {hypothesisGroups.length === 0 && !isAddingTopHypothesis && (
              <p className="v2-section-hint">
                No hypotheses yet. Add a proposed explanation to test against your data.
              </p>
            )}

            {hypothesisGroups.map((group) => (
              <div key={group.key} className="v2-hypothesis-group">
                <div className="v2-section-heading-row">
                  <h3 id={group.headingId} className="v2-hypothesis-group-title">
                    {group.heading}
                  </h3>
                  {group.explainsClaimId !== undefined && (
                    <button
                      type="button"
                      className="v2-row-action-btn"
                      onClick={() =>
                        setAddingForGroupKey((prev) => (prev === group.key ? undefined : group.key))
                      }
                    >
                      + Add hypothesis
                    </button>
                  )}
                </div>

                {addingForGroupKey === group.key && group.explainsClaimId !== undefined && (
                  <AddHypothesisForm
                    placeholder="What else could explain this finding?"
                    explainsClaimId={group.explainsClaimId}
                    onAddHypothesis={onAddHypothesis}
                    onClose={() => setAddingForGroupKey(undefined)}
                  />
                )}

                <div className="v2-findings-stream">
                  {group.claims.map((hyp) => (
                    <HypothesisRow
                      key={hyp.claim.id}
                      evaluatedClaim={hyp}
                      checks={project.checks}
                      checkFreshness={evaluated.checkFreshness}
                      figureByCheckId={figureByCheckId}
                      pendingUpdates={pendingByClaimId.get(hyp.claim.id) ?? []}
                      selectedClaimId={selectedClaimId}
                      isSplitView={isSplitView}
                      isBusy={busyClaimIds.has(hyp.claim.id)}
                      isPinBusy={pinBusyClaimIds.has(hyp.claim.id)}
                      resolvingChangeIds={resolvingChangeIds}
                      onInspectClaim={onInspectClaim}
                      onInspectLiveValue={onInspectLiveValue}
                      onOpenFigureLightbox={onOpenFigureLightbox}
                      onOpenSourcesForData={onOpenSourcesForData}
                      onChallengeClaim={(id) => runBusyClaimAction(id, () => onChallengeClaim(id))}
                      onTestClaim={(id) => runBusyClaimAction(id, () => onTestClaim(id))}
                      onPinClaim={handlePin}
                      onEditClaim={onEditClaim}
                      onDismissClaim={onDismissClaim}
                      onAcceptChange={handleAccept}
                      onRejectChange={handleReject}
                    />
                  ))}
                </div>
              </div>
            ))}
          </section>
        );

        if (detailPane !== undefined) {
          return (
            <div className="v2-split-layout">
              <div className="v2-split-master">
                {findingsColumn}
                {hypothesesColumn}
              </div>
              <div className="v2-split-detail">{detailPane}</div>
            </div>
          );
        }

        return (
          <div className="v2-two-col-board">
            <div className="v2-board-col-findings">{findingsColumn}</div>
            <div className="v2-board-col-hypotheses">{hypothesesColumn}</div>
          </div>
        );
      })()}
    </div>
  );
}
