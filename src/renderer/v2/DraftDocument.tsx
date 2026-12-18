import {
  AlertTriangle,
  BookOpen,
  Check as CheckIcon,
  Compass,
  Edit3,
  EyeOff,
  File,
  FileSpreadsheet,
  FileText,
  Filter,
  GitBranchPlus,
  GitCompareArrows,
  HelpCircle,
  Loader2,
  MessageSquare,
  Microscope,
  Pencil,
  Play,
  Plus,
  Scale,
  ShieldAlert,
  ShieldCheck,
  Target,
  X,
} from "lucide-react";
import { Fragment, useMemo, useState, type FormEvent, type ReactNode } from "react";
import type {
  V2ActiveRunReport,
  V2FigureItem,
  V2SourceInfo,
} from "../../v2/api-types.ts";
import {
  formatActiveRunLabelPlain,
  formatBreakItLine,
  formatClaimStatusLabel,
  formatClaimWhySentence,
  formatEvidenceRoleLabel,
  formatStaleReasonsPlain,
  getEffectiveNeedsData,
  resolveClaimStatusTone,
  stripClaimProsePrefix,
} from "../../v2/draft-renderer.ts";
import type {
  Check,
  EvaluatedClaim,
  EvaluatedProject,
  ProjectGuidanceItem,
  TrackedChange,
  TrackedChangeKind,
} from "../../v2/types.ts";

export interface DraftDocumentProps {
  evaluated: EvaluatedProject;
  sources: V2SourceInfo[];
  figures: V2FigureItem[];
  guidance: ProjectGuidanceItem[];
  activeRuns: V2ActiveRunReport[];
  selectedClaimId?: string;
  isAddClaimOpen: boolean;
  onSetAddClaimOpen: (open: boolean) => void;
  onUpdateMeta: (patch: { title?: string; question?: string; scopeNotes?: string }) => Promise<void>;
  onAddSources: () => void;
  onStartIntake: () => Promise<void>;
  onAddClaim: (text: string) => Promise<void>;
  onEditClaim: (claimId: string, text: string) => Promise<void>;
  onConfirmClaim: (claimId: string) => Promise<void>;
  onAddRival: (claimId: string) => Promise<void>;
  onQuickConfound: (claimId: string, column: string) => Promise<void>;
  onFocusAskClaim: (claimId: string) => void;
  onAddGuidance: (text: string, claimId?: string) => Promise<void>;
  onDeleteGuidance: (guidanceId: string) => Promise<void>;
  onAcceptChange: (changeId: string) => Promise<void>;
  onRejectChange: (changeId: string, reason?: string) => Promise<void>;
  onInspectClaim: (claimId: string, checkId?: string) => void;
  onInspectLiveValue: (claimId: string, checkId: string) => void;
  onChallengeClaim: (claimId: string) => Promise<void>;
}

const DEFAULT_VISIBLE_PENDING_CHANGES = 3;

const REJECT_REASON_CHIPS = [
  "Wrong",
  "Already known",
  "Confounded",
  "Not interesting",
] as const;

const CHANGE_BADGE: Record<TrackedChangeKind, { symbol: string; label: string; tone: "add" | "edit" | "remove" }> = {
  "add-claim": { symbol: "+", label: "New finding", tone: "add" },
  "reword-claim": { symbol: "~", label: "Reword finding", tone: "edit" },
  "retire-claim": { symbol: "−", label: "Rule out finding", tone: "remove" },
  "remove-evidence": { symbol: "−", label: "Remove evidence", tone: "remove" },
  "reclassify-evidence": { symbol: "⇄", label: "Update evidence role", tone: "edit" },
};

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
}

function truncateText(text: string, maxLen = 56): string {
  const clean = stripClaimProsePrefix(text).replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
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
          onClick={() => onInspectLiveValue(evaluatedClaim.claim.id, nextBinding.checkId)}
        >
          {nextBinding.formatted}
        </button>
      );
    }

    const nextBroken = evaluatedClaim.brokenValueRefs[brokenIdx];
    if (nextBroken === raw) {
      brokenIdx += 1;
      const isStale = evaluatedClaim.renderedText.includes(`[STALE: ${raw}]`);
      const targetCheckId = extractCheckIdFromRaw(raw);
      const hasCheck = targetCheckId !== undefined && checks[targetCheckId] !== undefined;
      const label = isStale ? "[needs rerun]" : "[missing value]";
      if (hasCheck && targetCheckId !== undefined) {
        return (
          <button
            key={index}
            type="button"
            className={isStale ? "v2-live-val v2-live-val--stale" : "v2-live-val v2-live-val--missing"}
            title={isStale ? "Value needs rerun — click to open check" : "Missing computed value — click to inspect"}
            onClick={() => onInspectLiveValue(evaluatedClaim.claim.id, targetCheckId)}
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
          onClick={() => onInspectLiveValue(evaluatedClaim.claim.id, fallbackBinding.checkId)}
        >
          {fallbackBinding.formatted}
        </button>
      );
    }

    return <Fragment key={index}>{raw}</Fragment>;
  });
}

function SourceIcon({ kind }: { kind: V2SourceInfo["kind"] }) {
  if (kind === "pdf") return <FileText size={13} strokeWidth={1.9} aria-hidden="true" />;
  if (kind === "csv") return <FileSpreadsheet size={13} strokeWidth={1.9} aria-hidden="true" />;
  return <File size={13} strokeWidth={1.9} aria-hidden="true" />;
}

type ClaimStreamItem =
  | { kind: "standalone"; claim: EvaluatedClaim }
  | { kind: "competing"; groupId: string; claims: EvaluatedClaim[] };

/**
 * Separates top-level active claims from causal explanations (`explainsClaimId`),
 * guarding against both dangling parent references and cycles so no claim can ever
 * infinite-loop or disappear.
 */
function buildExplanationTree(activeClaims: EvaluatedClaim[]): {
  topLevel: EvaluatedClaim[];
  childrenByParent: Map<string, EvaluatedClaim[]>;
} {
  const byId = new Map<string, EvaluatedClaim>();
  for (const item of activeClaims) {
    byId.set(item.claim.id, item);
  }

  function hasValidNonCyclicParent(claimId: string): string | undefined {
    const start = byId.get(claimId);
    const immediateParent = start?.claim.explainsClaimId?.trim();
    if (immediateParent === undefined || immediateParent === "" || immediateParent === claimId) {
      return undefined;
    }
    if (!byId.has(immediateParent)) return undefined;

    // Walk up the ancestor chain with a visited set to detect cycles.
    const visited = new Set<string>([claimId]);
    let cursor: string | undefined = immediateParent;
    while (cursor !== undefined) {
      if (visited.has(cursor)) return undefined;
      visited.add(cursor);
      const node = byId.get(cursor);
      const nextParent = node?.claim.explainsClaimId?.trim();
      if (nextParent === undefined || nextParent === "" || !byId.has(nextParent)) {
        break;
      }
      cursor = nextParent;
    }
    return immediateParent;
  }

  const childrenByParent = new Map<string, EvaluatedClaim[]>();
  const nestedIds = new Set<string>();

  for (const item of activeClaims) {
    const parentId = hasValidNonCyclicParent(item.claim.id);
    if (parentId !== undefined) {
      nestedIds.add(item.claim.id);
      const existing = childrenByParent.get(parentId);
      if (existing !== undefined) {
        existing.push(item);
      } else {
        childrenByParent.set(parentId, [item]);
      }
    }
  }

  const topLevel = activeClaims.filter((item) => !nestedIds.has(item.claim.id));
  return { topLevel, childrenByParent };
}

function groupClaimsStream(claims: EvaluatedClaim[]): ClaimStreamItem[] {
  const items: ClaimStreamItem[] = [];
  const emittedGroups = new Set<string>();

  for (const evaluatedClaim of claims) {
    const groupId = evaluatedClaim.claim.competingGroupId?.trim();
    if (evaluatedClaim.isCompeting && groupId !== undefined && groupId !== "") {
      if (emittedGroups.has(groupId)) continue;
      emittedGroups.add(groupId);
      const members = claims.filter(
        (candidate) => candidate.isCompeting && candidate.claim.competingGroupId?.trim() === groupId,
      );
      if (members.length >= 2) {
        items.push({ kind: "competing", groupId, claims: members });
        continue;
      }
    }
    items.push({ kind: "standalone", claim: evaluatedClaim });
  }

  return items;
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

function resolveStatusPillClass(evaluatedClaim: EvaluatedClaim, checks: Record<string, Check>): string {
  return `v2-status-pill v2-status-pill--${resolveClaimStatusTone(evaluatedClaim, checks)}`;
}

function getClaimConfoundColumns(
  evaluatedClaim: EvaluatedClaim,
  checks: Record<string, Check>,
  csvColumnsByFile: ReadonlyMap<string, string[]>,
): string[] {
  let primaryTwoGroup: Check | undefined;
  let fallbackTwoGroup: Check | undefined;
  for (const link of evaluatedClaim.claim.evidence) {
    const check = checks[link.checkId];
    if (check === undefined || check.kind !== "data") continue;
    if (check.design?.comparison.kind !== "two-group") continue;
    if (link.role === "primary" || link.role === "replication") {
      primaryTwoGroup ??= check;
    } else {
      fallbackTwoGroup ??= check;
    }
  }

  const chosen = primaryTwoGroup ?? fallbackTwoGroup;
  const design = chosen?.design;
  if (design === undefined || design.comparison.kind !== "two-group") {
    return [];
  }

  const excluded = new Set<string>([
    design.value_column,
    design.comparison.condition_column,
  ]);
  if (design.unit_column !== undefined) {
    excluded.add(design.unit_column);
  }

  const cols = csvColumnsByFile.get(design.input_csv) ?? [];
  return cols.filter((col) => !excluded.has(col));
}

interface ClaimCardProps {
  evaluatedClaim: EvaluatedClaim;
  checks: Record<string, Check>;
  figureByCheckId: ReadonlyMap<string, V2FigureItem>;
  csvColumnsByFile: ReadonlyMap<string, string[]>;
  csvColumns: string[];
  nestedExplanations: EvaluatedClaim[];
  childrenByParent: ReadonlyMap<string, EvaluatedClaim[]>;
  visitedAncestors: ReadonlySet<string>;
  selectedClaimId?: string;
  challengingClaimIds: ReadonlySet<string>;
  confirmingClaimIds: ReadonlySet<string>;
  rivalBusyClaimIds: ReadonlySet<string>;
  confoundBusyClaimIds: ReadonlySet<string>;
  compact: boolean;
  isNested?: boolean;
  onInspectClaim: (claimId: string, checkId?: string) => void;
  onInspectLiveValue: (claimId: string, checkId: string) => void;
  onChallengeClaim: (claimId: string) => Promise<void>;
  onConfirmClaim: (claimId: string) => Promise<void>;
  onAddRival: (claimId: string) => Promise<void>;
  onQuickConfound: (claimId: string, column: string) => Promise<void>;
  onFocusAskClaim: (claimId: string) => void;
  onAddGuidance: (text: string, claimId?: string) => Promise<void>;
  onEditClaim: (claimId: string, text: string) => Promise<void>;
}

function ClaimRowCard({
  evaluatedClaim,
  checks,
  figureByCheckId,
  csvColumnsByFile,
  csvColumns,
  nestedExplanations,
  childrenByParent,
  visitedAncestors,
  selectedClaimId,
  challengingClaimIds,
  confirmingClaimIds,
  rivalBusyClaimIds,
  confoundBusyClaimIds,
  compact,
  isNested = false,
  onInspectClaim,
  onInspectLiveValue,
  onChallengeClaim,
  onConfirmClaim,
  onAddRival,
  onQuickConfound,
  onFocusAskClaim,
  onAddGuidance,
  onEditClaim,
}: ClaimCardProps) {
  const [isEditing, setIsEditing] = useState(false);
  const [editText, setEditText] = useState(evaluatedClaim.claim.text);
  const [isSaving, setIsSaving] = useState(false);
  const [editError, setEditError] = useState<string>();
  const [isConfoundOpen, setIsConfoundOpen] = useState(false);
  const [isAddingQuickGuidance, setIsAddingQuickGuidance] = useState(false);

  const claimId = evaluatedClaim.claim.id;
  const claimCsvColumns = useMemo(
    () => getClaimConfoundColumns(evaluatedClaim, checks, csvColumnsByFile),
    [evaluatedClaim, checks, csvColumnsByFile],
  );
  const plainStaleReasons = useMemo(
    () => formatStaleReasonsPlain(evaluatedClaim.staleReasons, checks),
    [evaluatedClaim.staleReasons, checks],
  );
  const isSelected = selectedClaimId === claimId;
  const isChallenging = challengingClaimIds.has(claimId);
  const isConfirming = confirmingClaimIds.has(claimId);
  const isAddingRival = rivalBusyClaimIds.has(claimId);
  const isRunningConfound = confoundBusyClaimIds.has(claimId);

  const primaryFigure = findPrimaryFigure(evaluatedClaim, figureByCheckId);
  const { predicates, primaryStatus } = evaluatedClaim;
  const statusLabel = formatClaimStatusLabel(evaluatedClaim, checks);
  const statusPillClass = resolveStatusPillClass(evaluatedClaim, checks);
  const whySentence = formatClaimWhySentence(evaluatedClaim, checks);
  const effectiveNeedsData = getEffectiveNeedsData(evaluatedClaim, checks);
  const isUnreviewed = evaluatedClaim.claim.reviewState === "unreviewed";

  const { activeEvidence, backgroundPassages } = useMemo(() => {
    const active: EvaluatedClaim["claim"]["evidence"] = [];
    const background: EvaluatedClaim["claim"]["evidence"] = [];
    for (const link of evaluatedClaim.claim.evidence) {
      const check = checks[link.checkId];
      if (
        check !== undefined &&
        check.kind === "passage" &&
        (link.role === "context" || check.verdict === "inconclusive")
      ) {
        background.push(link);
      } else {
        active.push(link);
      }
    }
    return { activeEvidence: active, backgroundPassages: background };
  }, [evaluatedClaim.claim.evidence, checks]);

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

  async function pickConfoundColumn(column: string) {
    setIsConfoundOpen(false);
    await onQuickConfound(claimId, column);
  }

  const nextVisited = useMemo(() => {
    const next = new Set(visitedAncestors);
    next.add(claimId);
    return next;
  }, [visitedAncestors, claimId]);

  const safeNestedExplanations = nestedExplanations.filter((child) => !nextVisited.has(child.claim.id));

  const statusBadgesBlock = (
    <div className="v2-margin-badges">
      <span className={statusPillClass}>{statusLabel}</span>
      {isUnreviewed && (
        <>
          <span className="v2-unreviewed-pill">Unreviewed</span>
          <button
            type="button"
            className="v2-btn v2-btn--accept v2-btn--xs v2-confirm-btn"
            disabled={isConfirming}
            onClick={() => void onConfirmClaim(claimId)}
          >
            {isConfirming ? (
              <Loader2 size={11} className="v2-spin" aria-hidden="true" />
            ) : (
              <CheckIcon size={11} strokeWidth={2.4} aria-hidden="true" />
            )}
            Confirm
          </button>
        </>
      )}
      {evaluatedClaim.claim.mechanismColumn !== undefined &&
        evaluatedClaim.claim.mechanismColumn.trim() !== "" && (
          <span className="v2-meta-tag">via {evaluatedClaim.claim.mechanismColumn}</span>
        )}
    </div>
  );

  return (
    <article
      id={`v2-claim-${claimId}`}
      className={[
        "v2-claim-card",
        compact ? "v2-claim-card--compact" : "",
        isNested ? "v2-claim-card--nested" : "",
        isSelected ? "v2-claim-card--selected" : "",
      ]
        .filter(Boolean)
        .join(" ")}
    >
      <div className="v2-claim-prose-col">
        {compact && <div className="v2-claim-eyebrow">{statusBadgesBlock}</div>}

        {isEditing ? (
          <form className="v2-claim-edit-form" onSubmit={(event) => void saveEdit(event)}>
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
            {renderClaimProse(evaluatedClaim, checks, onInspectLiveValue)}
          </p>
        )}

        <p className="v2-claim-why">{whySentence}</p>

        {effectiveNeedsData !== undefined && (
          <div className="v2-needs-data-callout" role="note">
            <HelpCircle size={13} strokeWidth={2.1} aria-hidden="true" />
            <span>
              <strong>Needs data:</strong> {effectiveNeedsData}
            </span>
          </div>
        )}

        {primaryFigure !== undefined && primaryFigure.figureUrl !== undefined && (
          <figure className="v2-claim-figure">
            <button
              type="button"
              className="v2-figure-surface v2-figure-surface--inline"
              onClick={() => onInspectClaim(claimId, primaryFigure.checkId)}
              aria-label={`Inspect figure ${primaryFigure.checkTitle}`}
            >
              <img src={primaryFigure.figureUrl} alt={primaryFigure.checkTitle} className="v2-figure-img" loading="lazy" />
            </button>
            <figcaption className="v2-claim-figcaption">
              <span>{primaryFigure.checkTitle}</span>
              {primaryFigure.caption !== undefined && (
                <span className="v2-claim-figcaption-sub"> — {primaryFigure.caption}</span>
              )}
            </figcaption>
          </figure>
        )}

        {activeEvidence.length > 0 && (
          <div className="v2-claim-evidence-strip">
            {activeEvidence.map((link) => {
              const check = checks[link.checkId];
              return (
                <button
                  key={`${link.checkId}-${link.role}`}
                  type="button"
                  className="v2-evidence-pill"
                  title={check?.summary ?? "Inspect check"}
                  onClick={() => onInspectClaim(claimId, link.checkId)}
                >
                  <span className={`v2-dot v2-dot--verdict-${check?.verdict ?? "inconclusive"}`} aria-hidden="true" />
                  <span className="v2-evidence-pill-role">{formatEvidenceRoleLabel(link.role)}</span>
                  <span className="v2-evidence-pill-title">{check?.title ?? "Check"}</span>
                </button>
              );
            })}
          </div>
        )}

        {backgroundPassages.length > 0 && (
          <details className="v2-background-papers">
            <summary>
              <BookOpen size={12} strokeWidth={2} aria-hidden="true" />
              <span>Background from papers ({backgroundPassages.length})</span>
            </summary>
            <ul className="v2-background-papers-list">
              {backgroundPassages.map((link) => {
                const check = checks[link.checkId];
                if (check === undefined) return null;
                return (
                  <li key={link.checkId} className="v2-background-paper-item">
                    <button
                      type="button"
                      className="v2-background-paper-btn"
                      onClick={() => onInspectClaim(claimId, link.checkId)}
                    >
                      <span className="v2-background-paper-title">{check.title}</span>
                      {check.passage !== undefined ? (
                        <span className="v2-background-paper-meta">
                          {check.passage.sourceFile} · p.{check.passage.page}
                        </span>
                      ) : (
                        <span className="v2-background-paper-meta">{check.summary}</span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          </details>
        )}

        <div className="v2-claim-quick-bar">
          <button
            type="button"
            className="v2-btn v2-btn--ghost v2-btn--xs"
            onClick={() => onInspectClaim(claimId)}
          >
            <Microscope size={12} strokeWidth={2} aria-hidden="true" />
            Inspect
          </button>
          <button
            type="button"
            className="v2-btn v2-btn--ghost v2-btn--xs"
            disabled={isChallenging}
            onClick={() => void onChallengeClaim(claimId)}
            title="Stress-test this finding with another model"
          >
            {isChallenging ? (
              <Loader2 size={12} className="v2-spin" aria-hidden="true" />
            ) : (
              <ShieldAlert size={12} strokeWidth={2} aria-hidden="true" />
            )}
            Challenge
          </button>
          <button
            type="button"
            className="v2-btn v2-btn--ghost v2-btn--xs"
            disabled={isAddingRival}
            onClick={() => void onAddRival(claimId)}
            title="Generate rival explanations for this finding"
          >
            {isAddingRival ? (
              <Loader2 size={12} className="v2-spin" aria-hidden="true" />
            ) : (
              <GitBranchPlus size={12} strokeWidth={2} aria-hidden="true" />
            )}
            Add rival
          </button>
          {claimCsvColumns.length > 0 && (
            <button
              type="button"
              className={isConfoundOpen ? "v2-btn v2-btn--accent-soft v2-btn--xs" : "v2-btn v2-btn--ghost v2-btn--xs"}
              disabled={isRunningConfound}
              aria-expanded={isConfoundOpen}
              onClick={() => setIsConfoundOpen((open) => !open)}
              title="Test whether this finding is confounded by a CSV column"
            >
              {isRunningConfound ? (
                <Loader2 size={12} className="v2-spin" aria-hidden="true" />
              ) : (
                <Filter size={12} strokeWidth={2} aria-hidden="true" />
              )}
              Confounded by…
            </button>
          )}
          <button
            type="button"
            className="v2-btn v2-btn--ghost v2-btn--xs"
            onClick={() => onFocusAskClaim(claimId)}
          >
            <MessageSquare size={12} strokeWidth={2} aria-hidden="true" />
            Ask about this
          </button>
          <button
            type="button"
            className="v2-btn v2-btn--ghost v2-btn--xs"
            disabled={isAddingQuickGuidance}
            onClick={() => {
              if (isAddingQuickGuidance) return;
              setIsAddingQuickGuidance(true);
              void onAddGuidance(`Focus on: ${truncateText(evaluatedClaim.renderedText, 64)}`, claimId)
                .catch(() => {})
                .finally(() => setIsAddingQuickGuidance(false));
            }}
            title="Tell upcoming runs to prioritize this finding"
          >
            <Target size={12} strokeWidth={2} aria-hidden="true" />
            Focus here
          </button>
          <button
            type="button"
            className="v2-btn v2-btn--ghost v2-btn--xs"
            disabled={isAddingQuickGuidance}
            onClick={() => {
              if (isAddingQuickGuidance) return;
              setIsAddingQuickGuidance(true);
              void onAddGuidance(`Ignore: ${truncateText(evaluatedClaim.renderedText, 64)}`, claimId)
                .catch(() => {})
                .finally(() => setIsAddingQuickGuidance(false));
            }}
            title="Tell upcoming runs to deprioritize this finding"
          >
            <EyeOff size={12} strokeWidth={2} aria-hidden="true" />
            Ignore
          </button>
          <button
            type="button"
            className="v2-btn v2-btn--ghost v2-btn--xs"
            onClick={() => {
              setEditText(evaluatedClaim.claim.text);
              setEditError(undefined);
              setIsEditing(true);
            }}
          >
            <Edit3 size={12} strokeWidth={2} aria-hidden="true" />
            Edit
          </button>
        </div>

        {isConfoundOpen && claimCsvColumns.length > 0 && (
          <div className="v2-confound-picker" role="region" aria-label="Check confound by column">
            <span className="v2-confound-picker-label">Check confound by column:</span>
            <div className="v2-confound-chips">
              {claimCsvColumns.map((col) => (
                <button
                  key={col}
                  type="button"
                  className="v2-confound-chip"
                  disabled={isRunningConfound}
                  onClick={() => void pickConfoundColumn(col)}
                >
                  {col}
                </button>
              ))}
            </div>
          </div>
        )}

        {safeNestedExplanations.length > 0 && (
          <div className="v2-explanations-block" aria-label="Possible explanations">
            <div className="v2-explanations-header">
              Possible explanations ({safeNestedExplanations.length})
            </div>
            <div className="v2-explanations-list">
              {safeNestedExplanations.map((child) => (
                <ClaimRowCard
                  key={child.claim.id}
                  evaluatedClaim={child}
                  checks={checks}
                  figureByCheckId={figureByCheckId}
                  csvColumnsByFile={csvColumnsByFile}
                  csvColumns={csvColumns}
                  nestedExplanations={childrenByParent.get(child.claim.id) ?? []}
                  childrenByParent={childrenByParent}
                  visitedAncestors={nextVisited}
                  selectedClaimId={selectedClaimId}
                  challengingClaimIds={challengingClaimIds}
                  confirmingClaimIds={confirmingClaimIds}
                  rivalBusyClaimIds={rivalBusyClaimIds}
                  confoundBusyClaimIds={confoundBusyClaimIds}
                  compact
                  isNested
                  onInspectClaim={onInspectClaim}
                  onInspectLiveValue={onInspectLiveValue}
                  onChallengeClaim={onChallengeClaim}
                  onConfirmClaim={onConfirmClaim}
                  onAddRival={onAddRival}
                  onQuickConfound={onQuickConfound}
                  onFocusAskClaim={onFocusAskClaim}
                  onAddGuidance={onAddGuidance}
                  onEditClaim={onEditClaim}
                />
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="v2-claim-margin-col">
        {!compact && statusBadgesBlock}

        {(predicates.T && primaryStatus !== "stale") ||
        (predicates.F && primaryStatus !== "fragile") ||
        evaluatedClaim.hasUnknownIndependence ||
        (evaluatedClaim.refinedSupportBlockedCheckIds?.length ?? 0) > 0 ||
        (effectiveNeedsData !== undefined && statusLabel !== "Needs data") ||
        evaluatedClaim.controlPassed !== null ? (
          <div className="v2-orthogonal-warnings">
            {effectiveNeedsData !== undefined && statusLabel !== "Needs data" && (
              <span className="v2-warn-pill v2-warn-pill--warn">Needs data</span>
            )}
            {predicates.T && primaryStatus !== "stale" && (
              <span className="v2-warn-pill v2-warn-pill--warn">
                <AlertTriangle size={11} strokeWidth={2.2} aria-hidden="true" />
                Needs rerun
              </span>
            )}
            {predicates.F && primaryStatus !== "fragile" && (
              <span className="v2-warn-pill v2-warn-pill--warn">
                <ShieldAlert size={11} strokeWidth={2.2} aria-hidden="true" />
                Fragile
              </span>
            )}
            {evaluatedClaim.hasUnknownIndependence && (
              <span className="v2-warn-pill v2-warn-pill--warn">Dataset overlap unclear</span>
            )}
            {(evaluatedClaim.refinedSupportBlockedCheckIds?.length ?? 0) > 0 && (
              <span
                className="v2-warn-pill v2-warn-pill--warn"
                title="Narrowed follow-up needs new independent data before it counts as supported"
              >
                Needs independent data
              </span>
            )}
            {evaluatedClaim.controlPassed === true && (
              <span className="v2-warn-pill v2-warn-pill--ok">
                <ShieldCheck size={11} strokeWidth={2.2} aria-hidden="true" />
                Control passed
              </span>
            )}
            {evaluatedClaim.controlPassed === false && (
              <span className="v2-warn-pill v2-warn-pill--danger">
                <ShieldAlert size={11} strokeWidth={2.2} aria-hidden="true" />
                Control failed
              </span>
            )}
          </div>
        ) : null}

        {evaluatedClaim.breakItSummaries.length > 0 && (
          <ul className="v2-margin-notes" aria-label="Stress-test notes">
            {evaluatedClaim.breakItSummaries.map((note, idx) => (
              <li key={idx} className="v2-margin-note">
                {formatBreakItLine(note)}
              </li>
            ))}
          </ul>
        )}

        {plainStaleReasons.length > 0 && (
          <ul className="v2-margin-notes v2-margin-notes--stale" aria-label="Rerun reasons">
            {plainStaleReasons.map((reason, idx) => (
              <li key={idx} className="v2-margin-note">
                {reason}
              </li>
            ))}
          </ul>
        )}
      </div>
    </article>
  );
}

export function DraftDocument({
  evaluated,
  sources,
  figures,
  guidance,
  activeRuns,
  selectedClaimId,
  isAddClaimOpen,
  onSetAddClaimOpen,
  onUpdateMeta,
  onAddSources,
  onStartIntake,
  onAddClaim,
  onEditClaim,
  onConfirmClaim,
  onAddRival,
  onQuickConfound,
  onFocusAskClaim,
  onAddGuidance,
  onDeleteGuidance,
  onAcceptChange,
  onRejectChange,
  onInspectClaim,
  onInspectLiveValue,
  onChallengeClaim,
}: DraftDocumentProps) {
  const { project } = evaluated;
  const [editingQuestion, setEditingQuestion] = useState(false);
  const [questionDraft, setQuestionDraft] = useState(project.question);
  const [savingMeta, setSavingMeta] = useState(false);
  const [metaError, setMetaError] = useState<string>();

  const [guidanceInput, setGuidanceInput] = useState("");
  const [isSavingGuidance, setIsSavingGuidance] = useState(false);
  const [guidanceError, setGuidanceError] = useState<string>();

  const [newClaimText, setNewClaimText] = useState("");
  const [isAddingClaim, setIsAddingClaim] = useState(false);
  const [addClaimError, setAddClaimError] = useState<string>();

  const [showAllPending, setShowAllPending] = useState(false);
  const [rejectingChangeId, setRejectingChangeId] = useState<string>();
  const [rejectNote, setRejectNote] = useState("");

  const [resolvingChangeIds, setResolvingChangeIds] = useState<ReadonlySet<string>>(() => new Set());
  const [challengingClaimIds, setChallengingClaimIds] = useState<ReadonlySet<string>>(() => new Set());
  const [confirmingClaimIds, setConfirmingClaimIds] = useState<ReadonlySet<string>>(() => new Set());
  const [rivalBusyClaimIds, setRivalBusyClaimIds] = useState<ReadonlySet<string>>(() => new Set());
  const [confoundBusyClaimIds, setConfoundBusyClaimIds] = useState<ReadonlySet<string>>(() => new Set());
  const [isStartingIntake, setIsStartingIntake] = useState(false);

  const figureByCheckId = useMemo(() => {
    const map = new Map<string, V2FigureItem>();
    for (const fig of figures) {
      map.set(fig.checkId, fig);
    }
    return map;
  }, [figures]);

  const claimById = useMemo(() => {
    const map = new Map<string, EvaluatedClaim>();
    for (const item of evaluated.claims) {
      map.set(item.claim.id, item);
    }
    return map;
  }, [evaluated.claims]);

  const { csvColumns, csvColumnsByFile } = useMemo(() => {
    const seen = new Set<string>();
    const cols: string[] = [];
    const byFile = new Map<string, string[]>();
    for (const src of sources) {
      if (src.kind !== "csv" || src.columns === undefined) continue;
      const fileCols: string[] = [];
      const fileSeen = new Set<string>();
      for (const rawCol of src.columns) {
        const col = rawCol.trim();
        if (col === "") continue;
        if (!fileSeen.has(col)) {
          fileSeen.add(col);
          fileCols.push(col);
        }
        if (!seen.has(col)) {
          seen.add(col);
          cols.push(col);
        }
      }
      byFile.set(src.name, fileCols);
    }
    return { csvColumns: cols, csvColumnsByFile: byFile };
  }, [sources]);

  const activeClaims = useMemo(
    () => evaluated.claims.filter((item) => item.claim.retiredAt === undefined),
    [evaluated.claims],
  );

  const retiredClaims = useMemo(
    () => evaluated.claims.filter((item) => item.claim.retiredAt !== undefined),
    [evaluated.claims],
  );

  const { topLevel, childrenByParent } = useMemo(
    () => buildExplanationTree(activeClaims),
    [activeClaims],
  );

  const streamItems = useMemo(() => groupClaimsStream(topLevel), [topLevel]);

  const { primaryPendingChanges, redundantRetireChanges } = useMemo(() => {
    const primary: TrackedChange[] = [];
    const redundant: TrackedChange[] = [];
    for (const change of evaluated.pendingChanges) {
      if (change.kind === "retire-claim") {
        const existing = claimById.get(change.claimId);
        if (existing?.primaryStatus === "contradicted") {
          redundant.push(change);
          continue;
        }
      }
      primary.push(change);
    }
    return { primaryPendingChanges: primary, redundantRetireChanges: redundant };
  }, [evaluated.pendingChanges, claimById]);

  const visiblePendingChanges = showAllPending
    ? primaryPendingChanges
    : primaryPendingChanges.slice(0, DEFAULT_VISIBLE_PENDING_CHANGES);
  const hiddenPendingCount = Math.max(0, primaryPendingChanges.length - visiblePendingChanges.length);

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

  async function submitGuidance(event: FormEvent) {
    event.preventDefault();
    const trimmed = guidanceInput.trim();
    if (trimmed === "" || isSavingGuidance) return;
    setIsSavingGuidance(true);
    setGuidanceError(undefined);
    try {
      await onAddGuidance(trimmed);
      setGuidanceInput("");
    } catch (err) {
      setGuidanceError((err as Error).message);
    } finally {
      setIsSavingGuidance(false);
    }
  }

  async function submitNewClaim(event: FormEvent) {
    event.preventDefault();
    const trimmed = newClaimText.trim();
    if (trimmed === "") {
      setAddClaimError("Enter a finding statement first.");
      return;
    }
    setIsAddingClaim(true);
    setAddClaimError(undefined);
    try {
      await onAddClaim(trimmed);
      setNewClaimText("");
      onSetAddClaimOpen(false);
    } catch (err) {
      setAddClaimError((err as Error).message);
    } finally {
      setIsAddingClaim(false);
    }
  }

  async function handleAccept(changeId: string) {
    setResolvingChangeIds((prev) => new Set(prev).add(changeId));
    try {
      await onAcceptChange(changeId);
      if (rejectingChangeId === changeId) {
        setRejectingChangeId(undefined);
        setRejectNote("");
      }
    } finally {
      setResolvingChangeIds((prev) => {
        const next = new Set(prev);
        next.delete(changeId);
        return next;
      });
    }
  }

  async function handleRejectSubmit(changeId: string, reason?: string) {
    setResolvingChangeIds((prev) => new Set(prev).add(changeId));
    try {
      await onRejectChange(changeId, reason);
      if (rejectingChangeId === changeId) {
        setRejectingChangeId(undefined);
        setRejectNote("");
      }
    } finally {
      setResolvingChangeIds((prev) => {
        const next = new Set(prev);
        next.delete(changeId);
        return next;
      });
    }
  }

  async function handleChallenge(claimId: string) {
    setChallengingClaimIds((prev) => new Set(prev).add(claimId));
    try {
      await onChallengeClaim(claimId);
    } finally {
      setChallengingClaimIds((prev) => {
        const next = new Set(prev);
        next.delete(claimId);
        return next;
      });
    }
  }

  async function handleConfirm(claimId: string) {
    setConfirmingClaimIds((prev) => new Set(prev).add(claimId));
    try {
      await onConfirmClaim(claimId);
    } finally {
      setConfirmingClaimIds((prev) => {
        const next = new Set(prev);
        next.delete(claimId);
        return next;
      });
    }
  }

  async function handleRival(claimId: string) {
    setRivalBusyClaimIds((prev) => new Set(prev).add(claimId));
    try {
      await onAddRival(claimId);
    } finally {
      setRivalBusyClaimIds((prev) => {
        const next = new Set(prev);
        next.delete(claimId);
        return next;
      });
    }
  }

  async function handleQuickConfound(claimId: string, column: string) {
    setConfoundBusyClaimIds((prev) => new Set(prev).add(claimId));
    try {
      await onQuickConfound(claimId, column);
    } finally {
      setConfoundBusyClaimIds((prev) => {
        const next = new Set(prev);
        next.delete(claimId);
        return next;
      });
    }
  }

  function renderTrackedChangeBody(change: TrackedChange) {
    const existingClaim = claimById.get(change.claimId);
    const targetCheck = change.targetCheckId !== undefined ? project.checks[change.targetCheckId] : undefined;

    if (change.kind === "add-claim") {
      return (
        <div className="v2-change-content">
          <p className="v2-change-proposed">{stripClaimProsePrefix(change.proposedText ?? "")}</p>
        </div>
      );
    }

    if (change.kind === "reword-claim") {
      return (
        <div className="v2-change-content v2-change-diff">
          {existingClaim !== undefined && (
            <div className="v2-change-diff-block v2-change-diff-block--old">
              <span className="v2-change-diff-label">Current</span>
              <p>{stripClaimProsePrefix(existingClaim.renderedText)}</p>
            </div>
          )}
          <div className="v2-change-diff-block v2-change-diff-block--new">
            <span className="v2-change-diff-label">Proposed</span>
            <p>{stripClaimProsePrefix(change.proposedText ?? "")}</p>
          </div>
        </div>
      );
    }

    if (change.kind === "retire-claim") {
      return (
        <div className="v2-change-content">
          <p className="v2-change-retired">
            {existingClaim !== undefined ? stripClaimProsePrefix(existingClaim.renderedText) : "Proposed retirement"}
          </p>
        </div>
      );
    }

    if (change.kind === "remove-evidence") {
      return (
        <div className="v2-change-content">
          <p className="v2-change-evidence-line">
            Remove check <strong>{targetCheck?.title ?? "evidence check"}</strong>
            {existingClaim !== undefined ? ` from “${truncateText(existingClaim.renderedText, 64)}”` : ""}
          </p>
        </div>
      );
    }

    const roleLabel =
      change.proposedRole !== undefined ? formatEvidenceRoleLabel(change.proposedRole) : "Paper excerpt";
    return (
      <div className="v2-change-content">
        <p className="v2-change-evidence-line">
          Change <strong>{targetCheck?.title ?? "evidence check"}</strong> to{" "}
          <span className="v2-meta-tag">{roleLabel}</span>
          {existingClaim !== undefined ? ` on “${truncateText(existingClaim.renderedText, 64)}”` : ""}
        </p>
      </div>
    );
  }

  function renderTrackedChangeCard(change: TrackedChange) {
    const badge = CHANGE_BADGE[change.kind];
    const isBusy = resolvingChangeIds.has(change.id);
    const isRejecting = rejectingChangeId === change.id;

    return (
      <article key={change.id} className={`v2-change-card v2-change-card--${badge.tone}`}>
        <div className="v2-change-card-head">
          <span className={`v2-change-badge v2-change-badge--${badge.tone}`}>
            <span aria-hidden="true">{badge.symbol}</span> {badge.label}
          </span>
        </div>

        {renderTrackedChangeBody(change)}

        <p className="v2-change-reason">
          <strong>Why:</strong> {change.reason}
        </p>

        <div className="v2-change-actions">
          <button
            type="button"
            className="v2-btn v2-btn--accept v2-btn--sm"
            disabled={isBusy}
            onClick={() => void handleAccept(change.id)}
          >
            <CheckIcon size={13} strokeWidth={2.3} aria-hidden="true" />
            Accept
          </button>
          <button
            type="button"
            className="v2-btn v2-btn--reject v2-btn--sm"
            disabled={isBusy}
            aria-expanded={isRejecting}
            onClick={() => {
              if (isRejecting) {
                setRejectingChangeId(undefined);
                setRejectNote("");
              } else {
                setRejectingChangeId(change.id);
                setRejectNote("");
              }
            }}
          >
            <X size={13} strokeWidth={2.3} aria-hidden="true" />
            Reject
          </button>
        </div>

        {isRejecting && (
          <div className="v2-reject-tray" role="region" aria-label="Rejection reason">
            <div className="v2-reject-chips">
              {REJECT_REASON_CHIPS.map((chip) => (
                <button
                  key={chip}
                  type="button"
                  className="v2-reject-chip"
                  disabled={isBusy}
                  onClick={() => {
                    const note = rejectNote.trim();
                    const combined = note !== "" ? `${chip}: ${note}` : chip;
                    void handleRejectSubmit(change.id, combined);
                  }}
                >
                  {chip}
                </button>
              ))}
            </div>
            <form
              className="v2-reject-note-row"
              onSubmit={(event) => {
                event.preventDefault();
                void handleRejectSubmit(change.id, rejectNote);
              }}
            >
              <input
                type="text"
                className="v2-input v2-input--sm"
                value={rejectNote}
                onChange={(event) => setRejectNote(event.target.value)}
                placeholder="Optional short note (agents will remember this)…"
                aria-label="Optional rejection note"
                autoFocus
              />
              <button type="submit" className="v2-btn v2-btn--reject v2-btn--xs" disabled={isBusy}>
                {rejectNote.trim() !== "" ? "Reject with note" : "Skip reason"}
              </button>
              <button
                type="button"
                className="v2-btn v2-btn--ghost v2-btn--xs"
                disabled={isBusy}
                onClick={() => {
                  setRejectingChangeId(undefined);
                  setRejectNote("");
                }}
              >
                Cancel
              </button>
            </form>
          </div>
        )}
      </article>
    );
  }

  const emptyVisited = useMemo(() => new Set<string>(), []);

  return (
    <div className="v2-draft-page">
      <header className="v2-doc-header">
        <div className="v2-doc-question-block">
          <span className="v2-doc-kicker">Research Question</span>
          {editingQuestion ? (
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
                placeholder="State the central question you are investigating…"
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
          ) : (
            <button
              type="button"
              className="v2-doc-question-btn"
              onClick={() => {
                setQuestionDraft(project.question);
                setEditingQuestion(true);
              }}
              title="Click to edit research question"
            >
              <h1 className={project.question.trim() === "" ? "v2-doc-question v2-doc-question--placeholder" : "v2-doc-question"}>
                {project.question.trim() !== "" ? project.question : "Add a research question to focus the draft…"}
              </h1>
              <Pencil size={14} strokeWidth={1.9} className="v2-edit-hint-icon" aria-hidden="true" />
            </button>
          )}
        </div>

        {metaError !== undefined && <p className="v2-inline-error">{metaError}</p>}

        <section className="v2-guidance-bar" aria-label="Guidance">
          <div className="v2-guidance-head">
            <Compass size={13} strokeWidth={2} className="v2-muted-icon" aria-hidden="true" />
            <span className="v2-guidance-label">Guidance</span>
            <span className="v2-guidance-hint">Steer analysis runs at any time</span>
          </div>

          {guidance.length > 0 && (
            <ul className="v2-guidance-list">
              {guidance.map((item) => {
                const scopedClaim = item.claimId !== undefined ? claimById.get(item.claimId) : undefined;
                return (
                  <li key={item.id} className="v2-guidance-chip">
                    <span className="v2-guidance-chip-text">{item.text}</span>
                    {scopedClaim !== undefined && (
                      <span
                        className="v2-guidance-chip-scope"
                        title={stripClaimProsePrefix(scopedClaim.renderedText)}
                      >
                        finding
                      </span>
                    )}
                    <button
                      type="button"
                      className="v2-chip-clear"
                      onClick={() => void onDeleteGuidance(item.id)}
                      aria-label={`Remove guidance: ${item.text}`}
                    >
                      <X size={11} strokeWidth={2.2} aria-hidden="true" />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          <form className="v2-guidance-form" onSubmit={(event) => void submitGuidance(event)}>
            <input
              type="text"
              className="v2-input v2-input--sm"
              value={guidanceInput}
              onChange={(event) => setGuidanceInput(event.target.value)}
              placeholder='Add steering note, e.g. "ignore mouse data" or "check batch effect"…'
              aria-label="Add guidance note"
            />
            <button
              type="submit"
              className="v2-btn v2-btn--secondary v2-btn--xs"
              disabled={isSavingGuidance || guidanceInput.trim() === ""}
            >
              <Plus size={12} strokeWidth={2.2} aria-hidden="true" />
              Add note
            </button>
          </form>

          {guidanceError !== undefined && <p className="v2-inline-error">{guidanceError}</p>}

          {project.scopeNotes.trim() !== "" && (
            <p className="v2-project-note">
              <strong>Project note:</strong> {project.scopeNotes.trim()}
            </p>
          )}
        </section>

        <div className="v2-sources-strip" aria-label="Project sources">
          <span className="v2-sources-count">
            {sources.length} {sources.length === 1 ? "source" : "sources"}
          </span>
          {sources.map((src) => (
            <span
              key={src.name}
              className={`v2-source-chip v2-source-chip--${src.kind}`}
              title={
                src.summary !== undefined
                  ? `${src.name} (${formatFileSize(src.sizeBytes)}) — ${src.summary}`
                  : `${src.name} (${formatFileSize(src.sizeBytes)})`
              }
            >
              <SourceIcon kind={src.kind} />
              <span className="v2-source-chip-name">{src.name}</span>
              <span className="v2-source-chip-size">{formatFileSize(src.sizeBytes)}</span>
            </span>
          ))}
          <button type="button" className="v2-source-add-chip" onClick={onAddSources}>
            <Plus size={12} strokeWidth={2.2} aria-hidden="true" />
            Add sources
          </button>
        </div>
      </header>

      {isAddClaimOpen && (
        <form className="v2-add-claim-card" onSubmit={(event) => void submitNewClaim(event)}>
          <div className="v2-add-claim-head">
            <h3 className="v2-add-claim-title">Add manual finding</h3>
            <button
              type="button"
              className="v2-icon-btn"
              onClick={() => onSetAddClaimOpen(false)}
              aria-label="Cancel adding finding"
            >
              <X size={15} strokeWidth={2} aria-hidden="true" />
            </button>
          </div>
          <textarea
            className="v2-textarea"
            rows={3}
            value={newClaimText}
            onChange={(event) => setNewClaimText(event.target.value)}
            placeholder="Write a scientific hypothesis or finding to test against your sources…"
            autoFocus
          />
          <div className="v2-claim-edit-footer">
            <div className="v2-inline-actions">
              <button
                type="button"
                className="v2-btn v2-btn--ghost v2-btn--sm"
                disabled={isAddingClaim}
                onClick={() => onSetAddClaimOpen(false)}
              >
                Cancel
              </button>
              <button type="submit" className="v2-btn v2-btn--primary v2-btn--sm" disabled={isAddingClaim}>
                {isAddingClaim ? "Adding…" : "Add finding"}
              </button>
            </div>
          </div>
          {addClaimError !== undefined && <p className="v2-inline-error">{addClaimError}</p>}
        </form>
      )}

      {streamItems.length === 0 &&
      retiredClaims.length === 0 &&
      primaryPendingChanges.length === 0 &&
      redundantRetireChanges.length === 0 ? (
        <section className="v2-draft-empty" aria-label="Getting started">
          {activeRuns.length > 0 ? (
            <div className="v2-intake-progress-card">
              <Loader2 size={18} className="v2-spin v2-accent-icon" aria-hidden="true" />
              <div>
                <h2 className="v2-intake-title">
                  {formatActiveRunLabelPlain(activeRuns[0]!, evaluated.claims)}
                </h2>
                <p className="v2-intake-subtitle">
                  {activeRuns[0]!.progress || "Reading your files and drafting initial findings and checks…"}
                </p>
              </div>
            </div>
          ) : (
            <div className="v2-empty-box">
              <h2 className="v2-empty-title">Your Living Results Draft is ready</h2>
              <p className="v2-empty-subtitle">
                {sources.length > 0
                  ? "Run an initial pass to extract findings and executable checks from your sources, or write your first hypothesis directly."
                  : "Drop PDFs or CSV tables anywhere on this window, or write your first hypothesis to test."}
              </p>
              <div className="v2-empty-actions">
                {sources.length > 0 && (
                  <button
                    type="button"
                    className="v2-btn v2-btn--primary"
                    disabled={isStartingIntake}
                    onClick={() => {
                      setIsStartingIntake(true);
                      void onStartIntake().finally(() => setIsStartingIntake(false));
                    }}
                  >
                    {isStartingIntake ? (
                      <Loader2 size={14} className="v2-spin" aria-hidden="true" />
                    ) : (
                      <Play size={14} strokeWidth={2.2} aria-hidden="true" />
                    )}
                    Run initial analysis
                  </button>
                )}
                <button
                  type="button"
                  className="v2-btn v2-btn--secondary"
                  onClick={() => onSetAddClaimOpen(true)}
                >
                  <Plus size={14} strokeWidth={2.2} aria-hidden="true" />
                  Add your first finding
                </button>
              </div>
            </div>
          )}

          {sources.length > 0 && (
            <div className="v2-source-cards-grid">
              {sources.map((src) => (
                <div key={src.name} className="v2-source-card">
                  <div className="v2-source-card-head">
                    <span className={`v2-kind-badge v2-kind-badge--${src.kind === "pdf" ? "passage" : "data"}`}>
                      <SourceIcon kind={src.kind} />
                      {src.kind.toUpperCase()}
                    </span>
                    <span className="v2-source-card-size">{formatFileSize(src.sizeBytes)}</span>
                  </div>
                  <h3 className="v2-source-card-name" title={src.name}>
                    {src.name}
                  </h3>
                  <p className="v2-source-card-summary">
                    {src.summary ?? "Indexed and ready for Python checks or passage extraction."}
                  </p>
                </div>
              ))}
            </div>
          )}
        </section>
      ) : streamItems.length > 0 ? (
        <section className="v2-claims-stream" aria-label="Findings">
          {streamItems.map((item) => {
            if (item.kind === "competing") {
              return (
                <div key={`group-${item.groupId}`} className="v2-competing-block">
                  <div className="v2-competing-header">
                    <Scale size={14} strokeWidth={2} aria-hidden="true" />
                    <span>Competing explanations</span>
                  </div>
                  <div className="v2-competing-grid">
                    {item.claims.map((member) => (
                      <ClaimRowCard
                        key={member.claim.id}
                        evaluatedClaim={member}
                        checks={project.checks}
                        figureByCheckId={figureByCheckId}
                        csvColumnsByFile={csvColumnsByFile}
                        csvColumns={csvColumns}
                        nestedExplanations={childrenByParent.get(member.claim.id) ?? []}
                        childrenByParent={childrenByParent}
                        visitedAncestors={emptyVisited}
                        selectedClaimId={selectedClaimId}
                        challengingClaimIds={challengingClaimIds}
                        confirmingClaimIds={confirmingClaimIds}
                        rivalBusyClaimIds={rivalBusyClaimIds}
                        confoundBusyClaimIds={confoundBusyClaimIds}
                        compact
                        onInspectClaim={onInspectClaim}
                        onInspectLiveValue={onInspectLiveValue}
                        onChallengeClaim={handleChallenge}
                        onConfirmClaim={handleConfirm}
                        onAddRival={handleRival}
                        onQuickConfound={handleQuickConfound}
                        onFocusAskClaim={onFocusAskClaim}
                        onAddGuidance={onAddGuidance}
                        onEditClaim={onEditClaim}
                      />
                    ))}
                  </div>
                </div>
              );
            }

            return (
              <ClaimRowCard
                key={item.claim.claim.id}
                evaluatedClaim={item.claim}
                checks={project.checks}
                figureByCheckId={figureByCheckId}
                csvColumnsByFile={csvColumnsByFile}
                csvColumns={csvColumns}
                nestedExplanations={childrenByParent.get(item.claim.claim.id) ?? []}
                childrenByParent={childrenByParent}
                visitedAncestors={emptyVisited}
                selectedClaimId={selectedClaimId}
                challengingClaimIds={challengingClaimIds}
                confirmingClaimIds={confirmingClaimIds}
                rivalBusyClaimIds={rivalBusyClaimIds}
                confoundBusyClaimIds={confoundBusyClaimIds}
                compact={false}
                onInspectClaim={onInspectClaim}
                onInspectLiveValue={onInspectLiveValue}
                onChallengeClaim={handleChallenge}
                onConfirmClaim={handleConfirm}
                onAddRival={handleRival}
                onQuickConfound={handleQuickConfound}
                onFocusAskClaim={onFocusAskClaim}
                onAddGuidance={onAddGuidance}
                onEditClaim={onEditClaim}
              />
            );
          })}
        </section>
      ) : null}

      {retiredClaims.length > 0 && (
        <details className="v2-ruled-out-section" open>
          <summary className="v2-ruled-out-summary">
            <span>Ruled out ({retiredClaims.length})</span>
            <span className="v2-section-hint">Kept visible so rejected ideas stay documented</span>
          </summary>
          <div className="v2-ruled-out-list">
            {retiredClaims.map((retired) => (
              <article
                key={retired.claim.id}
                id={`v2-claim-${retired.claim.id}`}
                className="v2-ruled-out-card"
              >
                <div className="v2-ruled-out-main">
                  <div className="v2-ruled-out-head">
                    <span className="v2-status-pill v2-status-pill--contradicted v2-status-pill--xs">
                      Ruled out
                    </span>
                    <p className="v2-ruled-out-prose">{stripClaimProsePrefix(retired.renderedText)}</p>
                  </div>
                  <p className="v2-ruled-out-reason">
                    {formatClaimWhySentence(retired, project.checks)}
                  </p>
                </div>
                <button
                  type="button"
                  className="v2-btn v2-btn--ghost v2-btn--xs"
                  onClick={() => onInspectClaim(retired.claim.id)}
                >
                  <Microscope size={12} strokeWidth={2} aria-hidden="true" />
                  Inspect
                </button>
              </article>
            ))}
          </div>
        </details>
      )}

      {(primaryPendingChanges.length > 0 || redundantRetireChanges.length > 0) && (
        <section id="v2-pending-decisions" className="v2-changes-section" aria-label="Pending decisions">
          <div className="v2-section-header">
            <div className="v2-section-title-row">
              <GitCompareArrows size={15} strokeWidth={2} aria-hidden="true" />
              <h2 className="v2-section-title">Pending decisions</h2>
              <span className="v2-count-pill">{primaryPendingChanges.length}</span>
            </div>
            <span className="v2-section-hint">Review proposed additions or edits before they enter the draft.</span>
          </div>

          {visiblePendingChanges.length > 0 && (
            <div className="v2-changes-list">
              {visiblePendingChanges.map((change) => renderTrackedChangeCard(change))}
            </div>
          )}

          {primaryPendingChanges.length > DEFAULT_VISIBLE_PENDING_CHANGES && (
            <div className="v2-changes-expand-row">
              <button
                type="button"
                className="v2-btn v2-btn--ghost v2-btn--sm"
                onClick={() => setShowAllPending((expanded) => !expanded)}
              >
                {showAllPending ? "Show fewer" : `Show ${hiddenPendingCount} more`}
              </button>
            </div>
          )}

          {redundantRetireChanges.length > 0 && (
            <details className="v2-redundant-changes">
              <summary>
                {redundantRetireChanges.length} redundant retirement{" "}
                {redundantRetireChanges.length === 1 ? "proposal" : "proposals"} (already ruled out)
              </summary>
              <div className="v2-changes-list">
                {redundantRetireChanges.map((change) => renderTrackedChangeCard(change))}
              </div>
            </details>
          )}
        </section>
      )}
    </div>
  );
}
