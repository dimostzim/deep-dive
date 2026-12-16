import {
  AlertTriangle,
  Check as CheckIcon,
  Edit3,
  File,
  FileSpreadsheet,
  FileText,
  GitCompareArrows,
  Loader2,
  Microscope,
  Pencil,
  Play,
  Plus,
  Scale,
  ShieldAlert,
  ShieldCheck,
  X,
} from "lucide-react";
import { Fragment, useMemo, useState, type FormEvent, type ReactNode } from "react";
import type {
  V2ActiveRunReport,
  V2FigureItem,
  V2SourceInfo,
} from "../../v2/api-types.ts";
import type {
  AuthorStamp,
  Check,
  CheckRole,
  ClaimPrimaryStatus,
  EvaluatedClaim,
  EvaluatedProject,
  TrackedChange,
  TrackedChangeKind,
} from "../../v2/types.ts";

export interface DraftDocumentProps {
  evaluated: EvaluatedProject;
  sources: V2SourceInfo[];
  figures: V2FigureItem[];
  activeRuns: V2ActiveRunReport[];
  selectedClaimId?: string;
  isAddClaimOpen: boolean;
  onSetAddClaimOpen: (open: boolean) => void;
  onUpdateMeta: (patch: { title?: string; question?: string; scopeNotes?: string }) => Promise<void>;
  onAddSources: () => void;
  onStartIntake: () => Promise<void>;
  onAddClaim: (text: string, competingGroupId?: string) => Promise<void>;
  onEditClaim: (claimId: string, text: string, competingGroupId?: string | null) => Promise<void>;
  onAcceptChange: (changeId: string) => Promise<void>;
  onRejectChange: (changeId: string) => Promise<void>;
  onInspectClaim: (claimId: string, checkId?: string) => void;
  onInspectLiveValue: (claimId: string, checkId: string) => void;
  onChallengeClaim: (claimId: string) => Promise<void>;
}

const STATUS_LABELS: Record<ClaimPrimaryStatus, string> = {
  replicated: "REPLICATED",
  observed: "OBSERVED",
  fragile: "FRAGILE",
  contradicted: "CONTRADICTED",
  stale: "STALE",
  untested: "UNTESTED",
};

const CHANGE_BADGE: Record<TrackedChangeKind, { symbol: string; label: string; tone: "add" | "edit" | "remove" }> = {
  "add-claim": { symbol: "+", label: "Add claim", tone: "add" },
  "reword-claim": { symbol: "~", label: "Reword claim", tone: "edit" },
  "retire-claim": { symbol: "−", label: "Retire claim", tone: "remove" },
  "remove-evidence": { symbol: "−", label: "Remove evidence", tone: "remove" },
  "reclassify-evidence": { symbol: "⇄", label: "Reclassify evidence", tone: "edit" },
};

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
}

function formatAuthor(author: AuthorStamp): string {
  if (author.actor === "scientist") return "Scientist";
  const parts = [author.agentProgram ?? "Agent"];
  if (author.model !== undefined && author.model !== "") parts.push(author.model);
  return parts.join(" · ");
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

  return segments.map((segment, index) => {
    if (segment.kind === "text") {
      return <Fragment key={index}>{segment.value}</Fragment>;
    }

    const raw = segment.value;
    const nextBinding = evaluatedClaim.bindings[bindingIdx];
    if (nextBinding !== undefined && nextBinding.raw === raw) {
      bindingIdx += 1;
      return (
        <button
          key={index}
          type="button"
          className="v2-live-val"
          title={`${nextBinding.checkId}:${nextBinding.key}`}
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
      const label = isStale ? `[STALE: ${raw}]` : `[MISSING: ${raw}]`;
      if (hasCheck && targetCheckId !== undefined) {
        return (
          <button
            key={index}
            type="button"
            className={isStale ? "v2-live-val v2-live-val--stale" : "v2-live-val v2-live-val--missing"}
            title={isStale ? `Stale live value from ${targetCheckId} — click to re-run` : `Missing value from ${targetCheckId}`}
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
      return (
        <button
          key={index}
          type="button"
          className="v2-live-val"
          title={`${fallbackBinding.checkId}:${fallbackBinding.key}`}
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

function groupClaimsStream(claims: EvaluatedClaim[]): ClaimStreamItem[] {
  const items: ClaimStreamItem[] = [];
  const emittedGroups = new Set<string>();

  for (const evaluatedClaim of claims) {
    const groupId = evaluatedClaim.claim.competingGroupId;
    if (evaluatedClaim.isCompeting && groupId !== undefined && groupId !== "") {
      if (emittedGroups.has(groupId)) continue;
      emittedGroups.add(groupId);
      const members = claims.filter(
        (candidate) => candidate.isCompeting && candidate.claim.competingGroupId === groupId,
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

interface ClaimCardProps {
  evaluatedClaim: EvaluatedClaim;
  checks: Record<string, Check>;
  figureByCheckId: ReadonlyMap<string, V2FigureItem>;
  isSelected: boolean;
  isChallenging: boolean;
  compact: boolean;
  onInspectClaim: (claimId: string, checkId?: string) => void;
  onInspectLiveValue: (claimId: string, checkId: string) => void;
  onChallengeClaim: (claimId: string) => Promise<void>;
  onEditClaim: (claimId: string, text: string, competingGroupId?: string | null) => Promise<void>;
}

function ClaimRowCard({
  evaluatedClaim,
  checks,
  figureByCheckId,
  isSelected,
  isChallenging,
  compact,
  onInspectClaim,
  onInspectLiveValue,
  onChallengeClaim,
  onEditClaim,
}: ClaimCardProps) {
  const [isEditing, setIsEditing] = useState(false);
  const [editText, setEditText] = useState(evaluatedClaim.claim.text);
  const [editGroup, setEditGroup] = useState(evaluatedClaim.claim.competingGroupId ?? "");
  const [isSaving, setIsSaving] = useState(false);
  const [editError, setEditError] = useState<string>();

  const primaryFigure = findPrimaryFigure(evaluatedClaim, figureByCheckId);
  const { predicates, primaryStatus } = evaluatedClaim;

  async function saveEdit(event: FormEvent) {
    event.preventDefault();
    const trimmed = editText.trim();
    if (trimmed === "") {
      setEditError("Claim text cannot be empty.");
      return;
    }
    setIsSaving(true);
    setEditError(undefined);
    try {
      const groupTrimmed = editGroup.trim();
      await onEditClaim(
        evaluatedClaim.claim.id,
        trimmed,
        groupTrimmed === "" ? null : groupTrimmed,
      );
      setIsEditing(false);
    } catch (err) {
      setEditError((err as Error).message);
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <article
      id={`v2-claim-${evaluatedClaim.claim.id}`}
      className={[
        "v2-claim-card",
        compact ? "v2-claim-card--compact" : "",
        isSelected ? "v2-claim-card--selected" : "",
      ]
        .filter(Boolean)
        .join(" ")}
    >
      <div className="v2-claim-prose-col">
        <div className="v2-claim-eyebrow">
          <div className="v2-claim-eyebrow-meta">
            <span className="v2-claim-id">{evaluatedClaim.claim.id}</span>
            <span className="v2-claim-author">{formatAuthor(evaluatedClaim.claim.authoredBy)}</span>
          </div>
          {compact && (
            <div className="v2-claim-eyebrow-badges">
              <span className={`v2-status-pill v2-status-pill--${primaryStatus}`}>
                {STATUS_LABELS[primaryStatus]}
              </span>
              <span className="v2-cluster-pill" title="Maximum pairwise-disjoint supporting evidence sets">
                {predicates.K >= 2 ? `K = ${predicates.K} independent` : `K = ${predicates.K}`}
              </span>
            </div>
          )}
        </div>

        {isEditing ? (
          <form className="v2-claim-edit-form" onSubmit={(event) => void saveEdit(event)}>
            <textarea
              className="v2-textarea"
              rows={3}
              value={editText}
              onChange={(event) => setEditText(event.target.value)}
              aria-label="Edit claim prose"
              autoFocus
            />
            <div className="v2-claim-edit-footer">
              <input
                type="text"
                className="v2-input v2-input--sm"
                value={editGroup}
                onChange={(event) => setEditGroup(event.target.value)}
                placeholder="Optional competing group ID"
                aria-label="Competing group ID"
              />
              <div className="v2-inline-actions">
                <button
                  type="button"
                  className="v2-btn v2-btn--ghost v2-btn--sm"
                  disabled={isSaving}
                  onClick={() => {
                    setIsEditing(false);
                    setEditText(evaluatedClaim.claim.text);
                    setEditGroup(evaluatedClaim.claim.competingGroupId ?? "");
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

        {primaryFigure !== undefined && primaryFigure.figureUrl !== undefined && (
          <figure className="v2-claim-figure">
            <button
              type="button"
              className="v2-figure-surface v2-figure-surface--inline"
              onClick={() => onInspectClaim(evaluatedClaim.claim.id, primaryFigure.checkId)}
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

        {evaluatedClaim.claim.evidence.length > 0 && (
          <div className="v2-claim-evidence-strip">
            {evaluatedClaim.claim.evidence.map((link) => {
              const check = checks[link.checkId];
              return (
                <button
                  key={`${link.checkId}-${link.role}`}
                  type="button"
                  className="v2-evidence-pill"
                  title={check?.summary ?? link.checkId}
                  onClick={() => onInspectClaim(evaluatedClaim.claim.id, link.checkId)}
                >
                  <span className={`v2-dot v2-dot--verdict-${check?.verdict ?? "inconclusive"}`} aria-hidden="true" />
                  <span className="v2-evidence-pill-role">{link.role}</span>
                  <span className="v2-evidence-pill-title">{check?.title ?? link.checkId}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="v2-claim-margin-col">
        {!compact && (
          <div className="v2-margin-badges">
            <span className={`v2-status-pill v2-status-pill--${primaryStatus}`}>
              {STATUS_LABELS[primaryStatus]}
            </span>
            <span className="v2-cluster-pill" title="Maximum pairwise-disjoint supporting evidence sets">
              {predicates.K >= 2 ? `K = ${predicates.K} independent` : `K = ${predicates.K}`}
            </span>
          </div>
        )}

        {(predicates.T && primaryStatus !== "stale") ||
        (predicates.F && primaryStatus !== "fragile") ||
        evaluatedClaim.hasUnknownIndependence ||
        evaluatedClaim.controlPassed !== null ? (
          <div className="v2-orthogonal-warnings">
            {predicates.T && primaryStatus !== "stale" && (
              <span className="v2-warn-pill v2-warn-pill--warn">
                <AlertTriangle size={11} strokeWidth={2.2} aria-hidden="true" />
                Stale
              </span>
            )}
            {predicates.F && primaryStatus !== "fragile" && (
              <span className="v2-warn-pill v2-warn-pill--warn">
                <ShieldAlert size={11} strokeWidth={2.2} aria-hidden="true" />
                Fragile
              </span>
            )}
            {evaluatedClaim.hasUnknownIndependence && (
              <span className="v2-warn-pill v2-warn-pill--warn">Independence unknown</span>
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
          <ul className="v2-margin-notes" aria-label="Break-It notes">
            {evaluatedClaim.breakItSummaries.map((note, idx) => (
              <li key={idx} className="v2-margin-note">
                {note}
              </li>
            ))}
          </ul>
        )}

        {evaluatedClaim.staleReasons.length > 0 && (
          <ul className="v2-margin-notes v2-margin-notes--stale" aria-label="Stale reasons">
            {evaluatedClaim.staleReasons.map((reason, idx) => (
              <li key={idx} className="v2-margin-note">
                {reason}
              </li>
            ))}
          </ul>
        )}

        <div className="v2-margin-actions">
          <button
            type="button"
            className="v2-btn v2-btn--ghost v2-btn--xs"
            onClick={() => onInspectClaim(evaluatedClaim.claim.id)}
          >
            <Microscope size={12} strokeWidth={2} aria-hidden="true" />
            Inspect
          </button>
          <button
            type="button"
            className="v2-btn v2-btn--ghost v2-btn--xs"
            disabled={isChallenging}
            onClick={() => void onChallengeClaim(evaluatedClaim.claim.id)}
            title="Run a cross-provider Break-It robustness pass on this claim"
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
            onClick={() => {
              setEditText(evaluatedClaim.claim.text);
              setEditGroup(evaluatedClaim.claim.competingGroupId ?? "");
              setEditError(undefined);
              setIsEditing(true);
            }}
          >
            <Edit3 size={12} strokeWidth={2} aria-hidden="true" />
            Edit
          </button>
        </div>
      </div>
    </article>
  );
}

export function DraftDocument({
  evaluated,
  sources,
  figures,
  activeRuns,
  selectedClaimId,
  isAddClaimOpen,
  onSetAddClaimOpen,
  onUpdateMeta,
  onAddSources,
  onStartIntake,
  onAddClaim,
  onEditClaim,
  onAcceptChange,
  onRejectChange,
  onInspectClaim,
  onInspectLiveValue,
  onChallengeClaim,
}: DraftDocumentProps) {
  const { project } = evaluated;
  const [editingQuestion, setEditingQuestion] = useState(false);
  const [questionDraft, setQuestionDraft] = useState(project.question);
  const [editingScope, setEditingScope] = useState(false);
  const [scopeDraft, setScopeDraft] = useState(project.scopeNotes);
  const [savingMeta, setSavingMeta] = useState(false);
  const [metaError, setMetaError] = useState<string>();

  const [newClaimText, setNewClaimText] = useState("");
  const [newClaimGroup, setNewClaimGroup] = useState("");
  const [isAddingClaim, setIsAddingClaim] = useState(false);
  const [addClaimError, setAddClaimError] = useState<string>();

  const [resolvingChangeIds, setResolvingChangeIds] = useState<ReadonlySet<string>>(() => new Set());
  const [challengingClaimIds, setChallengingClaimIds] = useState<ReadonlySet<string>>(() => new Set());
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

  const streamItems = useMemo(() => groupClaimsStream(evaluated.claims), [evaluated.claims]);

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

  async function commitScope() {
    setSavingMeta(true);
    setMetaError(undefined);
    try {
      await onUpdateMeta({ scopeNotes: scopeDraft.trim() });
      setEditingScope(false);
    } catch (err) {
      setMetaError((err as Error).message);
    } finally {
      setSavingMeta(false);
    }
  }

  async function submitNewClaim(event: FormEvent) {
    event.preventDefault();
    const trimmed = newClaimText.trim();
    if (trimmed === "") {
      setAddClaimError("Enter a claim statement first.");
      return;
    }
    setIsAddingClaim(true);
    setAddClaimError(undefined);
    try {
      const groupTrimmed = newClaimGroup.trim();
      await onAddClaim(trimmed, groupTrimmed === "" ? undefined : groupTrimmed);
      setNewClaimText("");
      setNewClaimGroup("");
      onSetAddClaimOpen(false);
    } catch (err) {
      setAddClaimError((err as Error).message);
    } finally {
      setIsAddingClaim(false);
    }
  }

  async function handleChangeDecision(changeId: string, accept: boolean) {
    setResolvingChangeIds((prev) => new Set(prev).add(changeId));
    try {
      if (accept) {
        await onAcceptChange(changeId);
      } else {
        await onRejectChange(changeId);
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

  function renderTrackedChangeBody(change: TrackedChange) {
    const existingClaim = claimById.get(change.claimId);
    const targetCheck = change.targetCheckId !== undefined ? project.checks[change.targetCheckId] : undefined;

    if (change.kind === "add-claim") {
      return (
        <div className="v2-change-content">
          <p className="v2-change-proposed">{change.proposedText ?? ""}</p>
        </div>
      );
    }

    if (change.kind === "reword-claim") {
      return (
        <div className="v2-change-content v2-change-diff">
          {existingClaim !== undefined && (
            <div className="v2-change-diff-block v2-change-diff-block--old">
              <span className="v2-change-diff-label">Current ({change.claimId})</span>
              <p>{existingClaim.renderedText}</p>
            </div>
          )}
          <div className="v2-change-diff-block v2-change-diff-block--new">
            <span className="v2-change-diff-label">Proposed</span>
            <p>{change.proposedText ?? ""}</p>
          </div>
        </div>
      );
    }

    if (change.kind === "retire-claim") {
      return (
        <div className="v2-change-content">
          <p className="v2-change-retired">
            {existingClaim !== undefined ? existingClaim.renderedText : `Claim ${change.claimId}`}
          </p>
        </div>
      );
    }

    if (change.kind === "remove-evidence") {
      return (
        <div className="v2-change-content">
          <p className="v2-change-evidence-line">
            Remove check <code>{change.targetCheckId ?? "unknown"}</code>
            {targetCheck !== undefined ? ` (${targetCheck.title})` : ""} from claim <code>{change.claimId}</code>
          </p>
        </div>
      );
    }

    const roleLabel: CheckRole | string = change.proposedRole ?? "context";
    return (
      <div className="v2-change-content">
        <p className="v2-change-evidence-line">
          Reclassify check <code>{change.targetCheckId ?? "unknown"}</code>
          {targetCheck !== undefined ? ` (${targetCheck.title})` : ""} on claim <code>{change.claimId}</code> →{" "}
          <span className="v2-meta-tag">{roleLabel}</span>
        </p>
      </div>
    );
  }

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

        <div className="v2-doc-scope-block">
          {editingScope ? (
            <form
              className="v2-inline-edit-form"
              onSubmit={(event) => {
                event.preventDefault();
                void commitScope();
              }}
            >
              <input
                type="text"
                className="v2-input v2-input--sm"
                value={scopeDraft}
                onChange={(event) => setScopeDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    setEditingScope(false);
                    setScopeDraft(project.scopeNotes);
                  }
                }}
                placeholder="Scope & preferences, e.g. ignore mouse data, require FDR < 0.05"
                autoFocus
              />
              <button type="submit" className="v2-btn v2-btn--primary v2-btn--xs" disabled={savingMeta}>
                Save
              </button>
              <button
                type="button"
                className="v2-btn v2-btn--ghost v2-btn--xs"
                onClick={() => {
                  setEditingScope(false);
                  setScopeDraft(project.scopeNotes);
                }}
              >
                Cancel
              </button>
            </form>
          ) : (
            <button
              type="button"
              className="v2-doc-scope-btn"
              onClick={() => {
                setScopeDraft(project.scopeNotes);
                setEditingScope(true);
              }}
            >
              <span className="v2-doc-scope-label">Scope:</span>
              <span className={project.scopeNotes.trim() === "" ? "v2-doc-scope-placeholder" : "v2-doc-scope-value"}>
                {project.scopeNotes.trim() !== "" ? project.scopeNotes : "Add optional preferences or exclusions…"}
              </span>
              <Pencil size={12} strokeWidth={1.9} className="v2-edit-hint-icon" aria-hidden="true" />
            </button>
          )}
        </div>

        {metaError !== undefined && <p className="v2-inline-error">{metaError}</p>}

        <div className="v2-sources-strip" aria-label="Project sources">
          <span className="v2-sources-count">
            {sources.length} {sources.length === 1 ? "source" : "sources"}
          </span>
          {sources.map((src) => (
            <span
              key={src.name}
              className={`v2-source-chip v2-source-chip--${src.kind}`}
              title={src.summary !== undefined ? `${src.name} (${formatFileSize(src.sizeBytes)}) — ${src.summary}` : `${src.name} (${formatFileSize(src.sizeBytes)})`}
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

      {evaluated.pendingChanges.length > 0 && (
        <section className="v2-changes-section" aria-label="Pending tracked changes">
          <div className="v2-section-header">
            <div className="v2-section-title-row">
              <GitCompareArrows size={15} strokeWidth={2} aria-hidden="true" />
              <h2 className="v2-section-title">Pending tracked changes</h2>
              <span className="v2-count-pill">{evaluated.pendingChanges.length}</span>
            </div>
            <span className="v2-section-hint">Agent proposals require your acceptance before entering the draft.</span>
          </div>

          <div className="v2-changes-list">
            {evaluated.pendingChanges.map((change) => {
              const badge = CHANGE_BADGE[change.kind];
              const isBusy = resolvingChangeIds.has(change.id);
              return (
                <article key={change.id} className={`v2-change-card v2-change-card--${badge.tone}`}>
                  <div className="v2-change-card-head">
                    <span className={`v2-change-badge v2-change-badge--${badge.tone}`}>
                      <span aria-hidden="true">{badge.symbol}</span> {badge.label}
                    </span>
                    <span className="v2-change-author">{formatAuthor(change.authoredBy)}</span>
                  </div>

                  {renderTrackedChangeBody(change)}

                  <p className="v2-change-reason">
                    <strong>Reason:</strong> {change.reason}
                  </p>

                  <div className="v2-change-actions">
                    <button
                      type="button"
                      className="v2-btn v2-btn--accept v2-btn--sm"
                      disabled={isBusy}
                      onClick={() => void handleChangeDecision(change.id, true)}
                    >
                      <CheckIcon size={13} strokeWidth={2.3} aria-hidden="true" />
                      Accept
                    </button>
                    <button
                      type="button"
                      className="v2-btn v2-btn--reject v2-btn--sm"
                      disabled={isBusy}
                      onClick={() => void handleChangeDecision(change.id, false)}
                    >
                      <X size={13} strokeWidth={2.3} aria-hidden="true" />
                      Reject
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      )}

      {isAddClaimOpen && (
        <form className="v2-add-claim-card" onSubmit={(event) => void submitNewClaim(event)}>
          <div className="v2-add-claim-head">
            <h3 className="v2-add-claim-title">Add manual claim</h3>
            <button
              type="button"
              className="v2-icon-btn"
              onClick={() => onSetAddClaimOpen(false)}
              aria-label="Cancel adding claim"
            >
              <X size={15} strokeWidth={2} aria-hidden="true" />
            </button>
          </div>
          <textarea
            className="v2-textarea"
            rows={3}
            value={newClaimText}
            onChange={(event) => setNewClaimText(event.target.value)}
            placeholder="Write a scientific claim. You can include live values like {{chk-1:effect_size:.2f}} once checks exist."
            autoFocus
          />
          <div className="v2-claim-edit-footer">
            <input
              type="text"
              className="v2-input v2-input--sm"
              value={newClaimGroup}
              onChange={(event) => setNewClaimGroup(event.target.value)}
              placeholder="Optional competing group ID (e.g. hypothesis-a)"
            />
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
                {isAddingClaim ? "Adding…" : "Add claim"}
              </button>
            </div>
          </div>
          {addClaimError !== undefined && <p className="v2-inline-error">{addClaimError}</p>}
        </form>
      )}

      {streamItems.length === 0 ? (
        <section className="v2-draft-empty" aria-label="Getting started">
          {activeRuns.length > 0 ? (
            <div className="v2-intake-progress-card">
              <Loader2 size={18} className="v2-spin v2-accent-icon" aria-hidden="true" />
              <div>
                <h2 className="v2-intake-title">{activeRuns[0]!.label}</h2>
                <p className="v2-intake-subtitle">
                  {activeRuns[0]!.progress || "Reading your files and drafting initial claims and checks…"}
                </p>
              </div>
            </div>
          ) : (
            <div className="v2-empty-box">
              <h2 className="v2-empty-title">Your Living Results Draft is ready</h2>
              <p className="v2-empty-subtitle">
                {sources.length > 0
                  ? "Run an initial intake pass to extract claims and executable checks from your sources, or write your first claim directly."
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
                    Run initial intake
                  </button>
                )}
                <button
                  type="button"
                  className="v2-btn v2-btn--secondary"
                  onClick={() => onSetAddClaimOpen(true)}
                >
                  <Plus size={14} strokeWidth={2.2} aria-hidden="true" />
                  Add your first claim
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
      ) : (
        <section className="v2-claims-stream" aria-label="Claims">
          {streamItems.map((item) => {
            if (item.kind === "competing") {
              return (
                <div key={`group-${item.groupId}`} className="v2-competing-block">
                  <div className="v2-competing-header">
                    <Scale size={14} strokeWidth={2} aria-hidden="true" />
                    <span>Competing explanations</span>
                    <span className="v2-competing-group-tag">{item.groupId}</span>
                  </div>
                  <div className="v2-competing-grid">
                    {item.claims.map((member) => (
                      <ClaimRowCard
                        key={member.claim.id}
                        evaluatedClaim={member}
                        checks={project.checks}
                        figureByCheckId={figureByCheckId}
                        isSelected={selectedClaimId === member.claim.id}
                        isChallenging={challengingClaimIds.has(member.claim.id)}
                        compact
                        onInspectClaim={onInspectClaim}
                        onInspectLiveValue={onInspectLiveValue}
                        onChallengeClaim={handleChallenge}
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
                isSelected={selectedClaimId === item.claim.claim.id}
                isChallenging={challengingClaimIds.has(item.claim.claim.id)}
                compact={false}
                onInspectClaim={onInspectClaim}
                onInspectLiveValue={onInspectLiveValue}
                onChallengeClaim={handleChallenge}
                onEditClaim={onEditClaim}
              />
            );
          })}
        </section>
      )}
    </div>
  );
}
