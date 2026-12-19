import {
  Check as CheckIcon,
  Compass,
  Edit3,
  EyeOff,
  FilePlus2,
  Globe,
  HelpCircle,
  Loader2,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Play,
  Plus,
  Scale,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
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
  formatPlainOutcomeLabel,
  formatRobustnessSummary,
  formatStaleReasonsPlain,
  getEffectiveNeedsData,
  hasOpenDirectionBrief,
  resolvePlainOutcomeTone,
  resolveTextWithLiveValues,
  stripClaimProsePrefix,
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
  ProjectGuidanceItem,
  TrackedChange,
} from "../../v2/types.ts";

export interface DraftDocumentProps {
  evaluated: EvaluatedProject;
  sources: V2SourceInfo[];
  figures: V2FigureItem[];
  guidance: ProjectGuidanceItem[];
  activeRuns: V2ActiveRunReport[];
  overviewSummary?: string;
  suggestedQuestions?: string[];
  directionBrief?: ProjectDirectionBrief;
  allowWebSearch: boolean;
  answerSummary?: string;
  selectedClaimId?: string;
  onUpdateMeta: (patch: { title?: string; question?: string; scopeNotes?: string }) => Promise<void>;
  onSelectQuestion: (question: string) => Promise<void>;
  onToggleAllowWebSearch: (allowWebSearch: boolean) => Promise<void>;
  onStartDirectionGrill: () => Promise<void>;
  onResolveDirectionGrill: (req: Omit<V2ResolveDirectionRequest, "choice">) => Promise<void>;
  onAddSources: () => void;
  onSearchPapers: () => Promise<void>;
  onStartIntake: () => Promise<void>;
  onEditClaim: (claimId: string, text: string) => Promise<void>;
  onPinClaim: (claimId: string, pinned: boolean) => Promise<void>;
  onDismissClaim: (claimId: string, reason?: string) => Promise<void>;
  onAddGuidance: (text: string, claimId?: string) => Promise<void>;
  onDeleteGuidance: (guidanceId: string) => Promise<void>;
  onAcceptChange: (changeId: string) => Promise<void>;
  onRejectChange: (changeId: string, reason?: string) => Promise<void>;
  onInspectClaim: (claimId: string, checkId?: string) => void;
  onInspectLiveValue: (claimId: string, checkId: string) => void;
  onChallengeClaim: (claimId: string) => Promise<void>;
  onTestClaim: (claimId: string) => Promise<void>;
  onSearchForClaim: (claimId: string, kind?: "papers" | "data" | "any") => Promise<void>;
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

type ClaimStreamItem =
  | { kind: "standalone"; claim: EvaluatedClaim }
  | { kind: "competing"; groupId: string; claims: EvaluatedClaim[] };

/**
 * Separates top-level active claims from causal explanations (`explainsClaimId`),
 * guarding against dangling parent references and cycles.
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

function formatHypothesisPrediction(
  evaluatedClaim: EvaluatedClaim,
  checks: Record<string, Check>,
  checkFreshness: Readonly<Record<string, CheckFreshness>>,
): string {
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
  if (preds.length > 0) return preds.join("; ");
  if (evaluatedClaim.claim.mechanismColumn !== undefined && evaluatedClaim.claim.mechanismColumn.trim() !== "") {
    return `Acts via ${evaluatedClaim.claim.mechanismColumn.trim()}`;
  }
  if (evaluatedClaim.claim.relevanceNote !== undefined && evaluatedClaim.claim.relevanceNote.trim() !== "") {
    return resolveTextWithLiveValues(evaluatedClaim.claim.relevanceNote.trim(), checks, { checkFreshness });
  }
  return "—";
}

function formatHypothesisResultCell(
  evaluatedClaim: EvaluatedClaim,
  checks: Record<string, Check>,
  checkFreshness: Readonly<Record<string, CheckFreshness>>,
): string {
  const needs = getEffectiveNeedsData(evaluatedClaim, checks);
  if (needs !== undefined) {
    return `Needs: ${resolveTextWithLiveValues(needs, checks, { checkFreshness })}`;
  }
  const robustness = formatRobustnessSummary(evaluatedClaim, checks, checkFreshness);
  if (robustness !== undefined) {
    return robustness.label;
  }
  return formatClaimWhySentence(evaluatedClaim, checks, checkFreshness);
}

function computeFixedMenuStyle(trigger: HTMLElement, estimatedHeight = 148): CSSProperties {
  const rect = trigger.getBoundingClientRect();
  const spaceBelow = window.innerHeight - rect.bottom;
  const openAbove = spaceBelow < estimatedHeight && rect.top > estimatedHeight;
  const right = Math.max(8, window.innerWidth - rect.right);
  return openAbove
    ? { bottom: Math.max(8, window.innerHeight - rect.top + 4), right }
    : { top: Math.min(window.innerHeight - 16, rect.bottom + 4), right };
}

interface FindDataButtonProps {
  claimId: string;
  isBusy: boolean;
  onSearchOnline: (claimId: string) => Promise<void>;
  onAddFiles: () => void;
}

function FindDataMenuButton({ claimId, isBusy, onSearchOnline, onAddFiles }: FindDataButtonProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [menuStyle, setMenuStyle] = useState<CSSProperties>();
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!isOpen || triggerRef.current === null) return;
    setMenuStyle(computeFixedMenuStyle(triggerRef.current, 110));
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        wrapRef.current !== null &&
        !wrapRef.current.contains(target) &&
        (menuRef.current === null || !menuRef.current.contains(target))
      ) {
        setIsOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setIsOpen(false);
    };
    const onScrollOrResize = (event: Event) => {
      if (menuRef.current !== null && event.target instanceof Node && menuRef.current.contains(event.target)) {
        return;
      }
      if (triggerRef.current === null || !triggerRef.current.isConnected) {
        setIsOpen(false);
        return;
      }
      const rect = triggerRef.current.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > window.innerHeight) {
        setIsOpen(false);
        return;
      }
      setMenuStyle(computeFixedMenuStyle(triggerRef.current, 104));
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScrollOrResize, true);
    window.addEventListener("resize", onScrollOrResize);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
    };
  }, [isOpen]);

  const menuEl =
    isOpen && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={menuRef}
            className="v2-inline-popover-menu v2-inline-popover-menu--portal"
            style={menuStyle}
            role="menu"
            aria-label="Find data options"
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              role="menuitem"
              className="v2-menu-item"
              onClick={() => {
                setIsOpen(false);
                void onSearchOnline(claimId);
              }}
            >
              <Globe size={13} strokeWidth={1.9} aria-hidden="true" />
              <span>Search online</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="v2-menu-item"
              onClick={() => {
                setIsOpen(false);
                onAddFiles();
              }}
            >
              <FilePlus2 size={13} strokeWidth={1.9} aria-hidden="true" />
              <span>Add my files</span>
            </button>
          </div>,
          document.body,
        )
      : null;

  return (
    <div
      ref={wrapRef}
      className="v2-find-data-wrap"
      onClick={(event) => event.stopPropagation()}
    >
      <button
        ref={triggerRef}
        type="button"
        className="v2-btn v2-btn--secondary v2-btn--xs"
        disabled={isBusy}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        onClick={() => setIsOpen((open) => !open)}
      >
        {isBusy ? (
          <Loader2 size={12} className="v2-spin" aria-hidden="true" />
        ) : (
          <Search size={12} strokeWidth={2} aria-hidden="true" />
        )}
        Find data
      </button>
      {menuEl}
    </div>
  );
}

interface OverflowMenuProps {
  claimId: string;
  isPinned: boolean;
  isPinBusy: boolean;
  onPinToggle: () => Promise<void>;
  onStartEdit: () => void;
  onStartDismiss: () => void;
}

function ClaimOverflowMenu({
  isPinned,
  isPinBusy,
  onPinToggle,
  onStartEdit,
  onStartDismiss,
}: OverflowMenuProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [menuStyle, setMenuStyle] = useState<CSSProperties>();
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!isOpen || triggerRef.current === null) return;
    setMenuStyle(computeFixedMenuStyle(triggerRef.current, 148));
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        wrapRef.current !== null &&
        !wrapRef.current.contains(target) &&
        (menuRef.current === null || !menuRef.current.contains(target))
      ) {
        setIsOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setIsOpen(false);
    };
    const onScrollOrResize = (event: Event) => {
      if (menuRef.current !== null && event.target instanceof Node && menuRef.current.contains(event.target)) {
        return;
      }
      if (triggerRef.current === null || !triggerRef.current.isConnected) {
        setIsOpen(false);
        return;
      }
      const rect = triggerRef.current.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > window.innerHeight) {
        setIsOpen(false);
        return;
      }
      setMenuStyle(computeFixedMenuStyle(triggerRef.current, 148));
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScrollOrResize, true);
    window.addEventListener("resize", onScrollOrResize);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
    };
  }, [isOpen]);

  const menuEl =
    isOpen && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={menuRef}
            className="v2-inline-popover-menu v2-inline-popover-menu--portal"
            style={menuStyle}
            role="menu"
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              role="menuitem"
              className="v2-menu-item"
              disabled={isPinBusy}
              onClick={() => {
                setIsOpen(false);
                void onPinToggle();
              }}
            >
              {isPinned ? (
                <>
                  <PinOff size={13} strokeWidth={1.9} aria-hidden="true" />
                  <span>Unpin</span>
                </>
              ) : (
                <>
                  <Pin size={13} strokeWidth={1.9} aria-hidden="true" />
                  <span>Pin</span>
                </>
              )}
            </button>
            <button
              type="button"
              role="menuitem"
              className="v2-menu-item"
              onClick={() => {
                setIsOpen(false);
                onStartEdit();
              }}
            >
              <Edit3 size={13} strokeWidth={1.9} aria-hidden="true" />
              <span>Edit</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="v2-menu-item v2-menu-item--danger"
              onClick={() => {
                setIsOpen(false);
                onStartDismiss();
              }}
            >
              <EyeOff size={13} strokeWidth={1.9} aria-hidden="true" />
              <span>Dismiss</span>
            </button>
          </div>,
          document.body,
        )
      : null;

  return (
    <div
      ref={wrapRef}
      className="v2-more-menu-wrap"
      onClick={(event) => event.stopPropagation()}
    >
      <button
        ref={triggerRef}
        type="button"
        className="v2-icon-btn v2-icon-btn--sm"
        aria-label="More actions"
        aria-haspopup="menu"
        aria-expanded={isOpen}
        onClick={() => setIsOpen((open) => !open)}
      >
        <MoreHorizontal size={14} strokeWidth={2} aria-hidden="true" />
      </button>
      {menuEl}
    </div>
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
      ? "Suggested ruling out this pinned finding:"
      : "Suggested ruling out this finding:";
    detailText = resolveInline(change.reason);
  } else if (change.kind === "remove-evidence") {
    headline = "Suggested removing linked evidence:";
    detailText = targetCheck !== undefined ? resolveInline(targetCheck.title) : resolveInline(change.reason);
  } else if (change.kind === "reclassify-evidence") {
    headline = "Suggested reclassifying linked evidence:";
    const roleLabel =
      change.proposedRole !== undefined ? formatEvidenceRoleLabel(change.proposedRole) : "Paper excerpt";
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

interface HypothesesTableProps {
  title: string;
  hypotheses: EvaluatedClaim[];
  checks: Record<string, Check>;
  checkFreshness: Readonly<Record<string, CheckFreshness>>;
  figureByCheckId: ReadonlyMap<string, V2FigureItem>;
  pendingByClaimId: ReadonlyMap<string, TrackedChange[]>;
  selectedClaimId?: string;
  busyClaimIds: ReadonlySet<string>;
  pinBusyClaimIds: ReadonlySet<string>;
  resolvingChangeIds: ReadonlySet<string>;
  onInspectClaim: (claimId: string, checkId?: string) => void;
  onInspectLiveValue: (claimId: string, checkId: string) => void;
  onChallengeClaim: (claimId: string) => Promise<void>;
  onTestClaim: (claimId: string) => Promise<void>;
  onSearchForClaim: (claimId: string) => Promise<void>;
  onAddSources: () => void;
  onPinClaim: (claimId: string, pinned: boolean) => Promise<void>;
  onEditClaim: (claimId: string, text: string) => Promise<void>;
  onDismissClaim: (claimId: string, reason?: string) => Promise<void>;
  onAcceptChange: (changeId: string) => Promise<void>;
  onRejectChange: (changeId: string) => Promise<void>;
}

function HypothesesTable({
  title,
  hypotheses,
  checks,
  checkFreshness,
  figureByCheckId,
  pendingByClaimId,
  selectedClaimId,
  busyClaimIds,
  pinBusyClaimIds,
  resolvingChangeIds,
  onInspectClaim,
  onInspectLiveValue,
  onChallengeClaim,
  onTestClaim,
  onSearchForClaim,
  onAddSources,
  onPinClaim,
  onEditClaim,
  onDismissClaim,
  onAcceptChange,
  onRejectChange,
}: HypothesesTableProps) {
  const [editingClaimId, setEditingClaimId] = useState<string>();
  const [editDraft, setEditDraft] = useState("");
  const [isSavingEdit, setIsSavingEdit] = useState(false);
  const [dismissingClaimId, setDismissingClaimId] = useState<string>();
  const [dismissReason, setDismissReason] = useState("");
  const [isDismissing, setIsDismissing] = useState(false);

  async function commitRowEdit(event: FormEvent, claimId: string) {
    event.preventDefault();
    const trimmed = editDraft.trim();
    if (trimmed === "" || isSavingEdit) return;
    setIsSavingEdit(true);
    try {
      await onEditClaim(claimId, trimmed);
      setEditingClaimId(undefined);
    } finally {
      setIsSavingEdit(false);
    }
  }

  async function commitRowDismiss(event: FormEvent, claimId: string) {
    event.preventDefault();
    if (isDismissing) return;
    setIsDismissing(true);
    try {
      await onDismissClaim(claimId, dismissReason.trim() || undefined);
      setDismissingClaimId(undefined);
      setDismissReason("");
    } finally {
      setIsDismissing(false);
    }
  }

  return (
    <section className="v2-hypotheses-section" aria-label={title}>
      <div className="v2-hypotheses-header">
        <Scale size={14} strokeWidth={2} className="v2-muted-icon" aria-hidden="true" />
        <h3 className="v2-hypotheses-title">{title}</h3>
      </div>

      <div className="v2-hypotheses-table-wrap">
        <table className="v2-hypotheses-table">
          <thead>
            <tr>
              <th>Hypothesis</th>
              <th>Predicts</th>
              <th>Result / Data needed</th>
              <th>Outcome</th>
            </tr>
          </thead>
          <tbody>
            {hypotheses.map((item) => {
              const claimId = item.claim.id;
              const tone = resolvePlainOutcomeTone(item, checks, checkFreshness);
              const label = formatPlainOutcomeLabel(item, checks, checkFreshness);
              const isPinned = item.claim.reviewState !== "unreviewed";
              const isSelected = selectedClaimId === claimId;
              const isBusy = busyClaimIds.has(claimId);
              const isPinBusy = pinBusyClaimIds.has(claimId);
              const pendingUpdates = pendingByClaimId.get(claimId) ?? [];
              const primaryFig = findPrimaryFigure(item, figureByCheckId);
              const isEditing = editingClaimId === claimId;
              const isDismissOpen = dismissingClaimId === claimId;

              return (
                <Fragment key={claimId}>
                  <tr
                    id={`v2-claim-${claimId}`}
                    className={isSelected ? "v2-hyp-row v2-hyp-row--selected" : "v2-hyp-row"}
                    onClick={() => onInspectClaim(claimId)}
                  >
                    <td className="v2-hyp-cell-main">
                      {isEditing ? (
                        <form
                          className="v2-inline-edit-form"
                          onClick={(event) => event.stopPropagation()}
                          onSubmit={(event) => void commitRowEdit(event, claimId)}
                        >
                          <input
                            type="text"
                            className="v2-input v2-input--sm"
                            value={editDraft}
                            onChange={(event) => setEditDraft(event.target.value)}
                            autoFocus
                          />
                          <button type="submit" className="v2-btn v2-btn--primary v2-btn--xs" disabled={isSavingEdit}>
                            Save
                          </button>
                          <button
                            type="button"
                            className="v2-btn v2-btn--ghost v2-btn--xs"
                            onClick={() => setEditingClaimId(undefined)}
                          >
                            Cancel
                          </button>
                        </form>
                      ) : (
                        <div className="v2-hyp-prose-wrap">
                          <span className="v2-hyp-prose">
                            {renderClaimProse(item, checks, checkFreshness, onInspectLiveValue)}
                          </span>
                          {isPinned && (
                            <span className="v2-pinned-badge" title="Pinned finding">
                              <Pin size={10} strokeWidth={2.2} aria-hidden="true" />
                              Pinned
                            </span>
                          )}
                        </div>
                      )}
                      {primaryFig?.figureUrl !== undefined && (
                        <button
                          type="button"
                          className="v2-hyp-fig-thumb"
                          onClick={(event) => {
                            event.stopPropagation();
                            onInspectClaim(claimId, primaryFig.checkId);
                          }}
                          title={`Inspect figure: ${resolveTextWithLiveValues(primaryFig.checkTitle, checks, { checkFreshness })}`}
                        >
                          <img
                            src={primaryFig.figureUrl}
                            alt={resolveTextWithLiveValues(primaryFig.checkTitle, checks, { checkFreshness })}
                            loading="lazy"
                          />
                        </button>
                      )}
                    </td>
                    <td className="v2-hyp-cell-predicts">
                      {formatHypothesisPrediction(item, checks, checkFreshness)}
                    </td>
                    <td className="v2-hyp-cell-result">
                      {formatHypothesisResultCell(item, checks, checkFreshness)}
                    </td>
                    <td className="v2-hyp-cell-outcome">
                      <div className="v2-hyp-outcome-stack">
                        <span className={`v2-outcome-pill v2-outcome-pill--${tone}`}>{label}</span>
                        <div className="v2-hyp-row-actions" onClick={(event) => event.stopPropagation()}>
                          {tone === "needs-data" ? (
                            <FindDataMenuButton
                              claimId={claimId}
                              isBusy={isBusy}
                              onSearchOnline={onSearchForClaim}
                              onAddFiles={onAddSources}
                            />
                          ) : tone === "not-tested" ? (
                            <button
                              type="button"
                              className="v2-btn v2-btn--secondary v2-btn--xs"
                              disabled={isBusy}
                              onClick={() => void onTestClaim(claimId)}
                            >
                              {isBusy ? (
                                <Loader2 size={11} className="v2-spin" aria-hidden="true" />
                              ) : (
                                <Play size={11} strokeWidth={2.2} aria-hidden="true" />
                              )}
                              Test
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="v2-btn v2-btn--ghost v2-btn--xs"
                              disabled={isBusy}
                              onClick={() => void onChallengeClaim(claimId)}
                            >
                              {isBusy ? (
                                <Loader2 size={11} className="v2-spin" aria-hidden="true" />
                              ) : (
                                <ShieldAlert size={11} strokeWidth={2} aria-hidden="true" />
                              )}
                              Challenge
                            </button>
                          )}
                          <ClaimOverflowMenu
                            claimId={claimId}
                            isPinned={isPinned}
                            isPinBusy={isPinBusy}
                            onPinToggle={() => onPinClaim(claimId, !isPinned)}
                            onStartEdit={() => {
                              setEditDraft(item.claim.text);
                              setEditingClaimId(claimId);
                            }}
                            onStartDismiss={() => {
                              setDismissReason("");
                              setDismissingClaimId(claimId);
                            }}
                          />
                        </div>
                      </div>
                    </td>
                  </tr>
                  {isDismissOpen && (
                    <tr className="v2-hyp-subrow">
                      <td colSpan={4}>
                        <form
                          className="v2-dismiss-inline-form"
                          onSubmit={(event) => void commitRowDismiss(event, claimId)}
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
                            onClick={() => setDismissingClaimId(undefined)}
                          >
                            Cancel
                          </button>
                        </form>
                      </td>
                    </tr>
                  )}
                  {pendingUpdates.map((change) => (
                    <tr key={change.id} className="v2-hyp-subrow">
                      <td colSpan={4}>
                        <InlinePendingUpdateBanner
                          change={change}
                          isPinned={isPinned}
                          checks={checks}
                          checkFreshness={checkFreshness}
                          isBusy={resolvingChangeIds.has(change.id)}
                          onAccept={onAcceptChange}
                          onReject={onRejectChange}
                        />
                      </td>
                    </tr>
                  ))}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

interface FindingCardProps {
  evaluatedClaim: EvaluatedClaim;
  checks: Record<string, Check>;
  checkFreshness: Readonly<Record<string, CheckFreshness>>;
  figureByCheckId: ReadonlyMap<string, V2FigureItem>;
  nestedHypotheses: EvaluatedClaim[];
  pendingUpdates: TrackedChange[];
  pendingByClaimId: ReadonlyMap<string, TrackedChange[]>;
  selectedClaimId?: string;
  busyClaimIds: ReadonlySet<string>;
  pinBusyClaimIds: ReadonlySet<string>;
  resolvingChangeIds: ReadonlySet<string>;
  onInspectClaim: (claimId: string, checkId?: string) => void;
  onInspectLiveValue: (claimId: string, checkId: string) => void;
  onChallengeClaim: (claimId: string) => Promise<void>;
  onTestClaim: (claimId: string) => Promise<void>;
  onSearchForClaim: (claimId: string) => Promise<void>;
  onAddSources: () => void;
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
  nestedHypotheses,
  pendingUpdates,
  pendingByClaimId,
  selectedClaimId,
  busyClaimIds,
  pinBusyClaimIds,
  resolvingChangeIds,
  onInspectClaim,
  onInspectLiveValue,
  onChallengeClaim,
  onTestClaim,
  onSearchForClaim,
  onAddSources,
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
  const effectiveNeedsData = getEffectiveNeedsData(evaluatedClaim, checks);
  const primaryFigure = findPrimaryFigure(evaluatedClaim, figureByCheckId);
  const robustness = useMemo(
    () => formatRobustnessSummary(evaluatedClaim, checks, checkFreshness),
    [evaluatedClaim, checks, checkFreshness],
  );
  const plainStaleReasons = useMemo(
    () => formatStaleReasonsPlain(evaluatedClaim.staleReasons, checks),
    [evaluatedClaim.staleReasons, checks],
  );
  const relevanceNote = useMemo(() => {
    const raw = evaluatedClaim.claim.relevanceNote?.trim();
    if (raw === undefined || raw === "") return undefined;
    return resolveTextWithLiveValues(raw, checks, { checkFreshness });
  }, [evaluatedClaim.claim.relevanceNote, checks, checkFreshness]);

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
          <span className={`v2-outcome-pill v2-outcome-pill--${outcomeTone}`}>{outcomeLabel}</span>
          {isPinned && (
            <span className="v2-pinned-badge" title="Pinned — Full Auto will not overwrite without asking">
              <Pin size={10.5} strokeWidth={2.2} aria-hidden="true" />
              Pinned
            </span>
          )}
        </div>

        <div className="v2-finding-actions" onClick={(event) => event.stopPropagation()}>
          {outcomeTone === "needs-data" ? (
            <FindDataMenuButton
              claimId={claimId}
              isBusy={isBusy}
              onSearchOnline={onSearchForClaim}
              onAddFiles={onAddSources}
            />
          ) : outcomeTone === "not-tested" ? (
            <button
              type="button"
              className="v2-btn v2-btn--secondary v2-btn--xs"
              disabled={isBusy}
              onClick={() => void onTestClaim(claimId)}
            >
              {isBusy ? (
                <Loader2 size={12} className="v2-spin" aria-hidden="true" />
              ) : (
                <Play size={12} strokeWidth={2.2} aria-hidden="true" />
              )}
              Test
            </button>
          ) : (
            <button
              type="button"
              className="v2-btn v2-btn--ghost v2-btn--xs"
              disabled={isBusy}
              onClick={() => void onChallengeClaim(claimId)}
            >
              {isBusy ? (
                <Loader2 size={12} className="v2-spin" aria-hidden="true" />
              ) : (
                <ShieldAlert size={12} strokeWidth={2} aria-hidden="true" />
              )}
              Challenge
            </button>
          )}

          <ClaimOverflowMenu
            claimId={claimId}
            isPinned={isPinned}
            isPinBusy={isPinBusy}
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

      {relevanceNote !== undefined && <p className="v2-relevance-note">{relevanceNote}</p>}

      {effectiveNeedsData !== undefined && (
        <div className="v2-needs-data-callout" role="note">
          <HelpCircle size={13} strokeWidth={2.1} aria-hidden="true" />
          <span>
            <strong>Needs data:</strong> {resolveTextWithLiveValues(effectiveNeedsData, checks, { checkFreshness })}
          </span>
        </div>
      )}

      {primaryFigure !== undefined && primaryFigure.figureUrl !== undefined && (() => {
        const figTitle = resolveTextWithLiveValues(primaryFigure.checkTitle, checks, { checkFreshness });
        const figCaption =
          primaryFigure.caption !== undefined
            ? resolveTextWithLiveValues(primaryFigure.caption, checks, { checkFreshness })
            : undefined;
        return (
          <figure className="v2-claim-figure" onClick={(event) => event.stopPropagation()}>
            <button
              type="button"
              className="v2-figure-surface v2-figure-surface--inline"
              onClick={() => onInspectClaim(claimId, primaryFigure.checkId)}
              aria-label={`Inspect figure ${figTitle}`}
            >
              <img src={primaryFigure.figureUrl} alt={figTitle} className="v2-figure-img" loading="lazy" />
            </button>
            <figcaption className="v2-claim-figcaption">
              <span>{figTitle}</span>
              {figCaption !== undefined && (
                <span className="v2-claim-figcaption-sub"> — {figCaption}</span>
              )}
            </figcaption>
          </figure>
        );
      })()}

      {robustness !== undefined && (
        <button
          type="button"
          className={`v2-robustness-strip v2-robustness-strip--${robustness.tone}`}
          onClick={(event) => {
            event.stopPropagation();
            onInspectClaim(claimId, robustness.checkIds[0]);
          }}
        >
          {robustness.tone === "ok" ? (
            <ShieldCheck size={13} strokeWidth={2} aria-hidden="true" />
          ) : (
            <ShieldAlert size={13} strokeWidth={2} aria-hidden="true" />
          )}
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

      {nestedHypotheses.length > 0 && (
        <div className="v2-nested-hypotheses" onClick={(event) => event.stopPropagation()}>
          <HypothesesTable
            title={nestedHypotheses.length >= 2 ? "Competing hypotheses" : "Hypotheses"}
            hypotheses={nestedHypotheses}
            checks={checks}
            checkFreshness={checkFreshness}
            figureByCheckId={figureByCheckId}
            pendingByClaimId={pendingByClaimId}
            selectedClaimId={selectedClaimId}
            busyClaimIds={busyClaimIds}
            pinBusyClaimIds={pinBusyClaimIds}
            resolvingChangeIds={resolvingChangeIds}
            onInspectClaim={onInspectClaim}
            onInspectLiveValue={onInspectLiveValue}
            onChallengeClaim={onChallengeClaim}
            onTestClaim={onTestClaim}
            onSearchForClaim={onSearchForClaim}
            onAddSources={onAddSources}
            onPinClaim={onPinClaim}
            onEditClaim={onEditClaim}
            onDismissClaim={onDismissClaim}
            onAcceptChange={onAcceptChange}
            onRejectChange={onRejectChange}
          />
        </div>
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
  const [optimisticWebSearch, setOptimisticWebSearch] = useState<boolean>();
  const [isTogglingWeb, setIsTogglingWeb] = useState(false);
  const [localError, setLocalError] = useState<string>();

  const effectiveAllowWebSearch = optimisticWebSearch ?? allowWebSearch;

  // Reset radio selections and custom inputs whenever a new direction brief is generated or project changes.
  useEffect(() => {
    setSelectedByQuestion(buildInitialDirectionSelections(directionBrief.questions));
    setOtherTextByQuestion({});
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

  return (
    <section className="v2-direction-card" aria-label="Align your direction">
      <div className="v2-direction-header">
        <div className="v2-direction-heading-row">
          <Compass size={16} strokeWidth={2} className="v2-accent-icon" aria-hidden="true" />
          <h2 className="v2-direction-title">Align your direction</h2>
        </div>
        <p className="v2-direction-subtitle">
          Pick how Deep Dive should focus on your files—defaults are already selected.
        </p>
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
                {question.groundedIn.length > 0 && (
                  <div className="v2-direction-grounding" aria-label="Grounded in project files">
                    {question.groundedIn.map((tag, idx) => (
                      <span key={`${tag}-${idx}`} className="v2-direction-grounding-pill">
                        {resolveInline(tag)}
                      </span>
                    ))}
                  </div>
                )}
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
            Start investigation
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
  guidance,
  activeRuns,
  overviewSummary,
  suggestedQuestions,
  directionBrief,
  allowWebSearch,
  answerSummary,
  selectedClaimId,
  onUpdateMeta,
  onSelectQuestion,
  onToggleAllowWebSearch,
  onStartDirectionGrill,
  onResolveDirectionGrill,
  onAddSources,
  onSearchPapers,
  onStartIntake,
  onEditClaim,
  onPinClaim,
  onDismissClaim,
  onAddGuidance,
  onDeleteGuidance,
  onAcceptChange,
  onRejectChange,
  onInspectClaim,
  onInspectLiveValue,
  onChallengeClaim,
  onTestClaim,
  onSearchForClaim,
}: DraftDocumentProps) {
  const { project } = evaluated;
  const [editingQuestion, setEditingQuestion] = useState(false);
  const [questionDraft, setQuestionDraft] = useState(project.question);
  const [customQuestionDraft, setCustomQuestionDraft] = useState("");
  const [selectingQuestion, setSelectingQuestion] = useState<string>();
  const [savingMeta, setSavingMeta] = useState(false);
  const [metaError, setMetaError] = useState<string>();

  const [isAddingFocus, setIsAddingFocus] = useState(false);
  const [focusInput, setFocusInput] = useState("");
  const [isSavingFocus, setIsSavingFocus] = useState(false);

  const [resolvingChangeIds, setResolvingChangeIds] = useState<ReadonlySet<string>>(() => new Set());
  const [busyClaimIds, setBusyClaimIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pinBusyClaimIds, setPinBusyClaimIds] = useState<ReadonlySet<string>>(() => new Set());
  const [isStartingIntake, setIsStartingIntake] = useState(false);
  const [isStartingDirection, setIsStartingDirection] = useState(false);
  const [isSkippingDirectionProgress, setIsSkippingDirectionProgress] = useState(false);
  const [isSearchingPapers, setIsSearchingPapers] = useState(false);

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

  const { ruledOutClaims, dismissedClaims } = useMemo(() => {
    const ruledOut: EvaluatedClaim[] = [];
    const dismissed: EvaluatedClaim[] = [];
    for (const item of evaluated.claims) {
      if (item.claim.retiredAt === undefined) continue;
      if (classifyRetiredKind(item.claim, item.predicates) === "contradicted") {
        ruledOut.push(item);
      } else {
        dismissed.push(item);
      }
    }
    return { ruledOutClaims: ruledOut, dismissedClaims: dismissed };
  }, [evaluated.claims]);

  const activeClaimIds = useMemo(
    () => new Set(activeClaims.map((item) => item.claim.id)),
    [activeClaims],
  );

  const { topLevel, childrenByParent } = useMemo(
    () => buildExplanationTree(activeClaims),
    [activeClaims],
  );

  const { mainStreamItems, backgroundClaims } = useMemo(() => {
    const main: EvaluatedClaim[] = [];
    const background: EvaluatedClaim[] = [];
    for (const item of topLevel) {
      if (item.claim.relevanceRole === "background") {
        background.push(item);
      } else {
        main.push(item);
      }
    }
    const rankedMain = [...main].sort(
      (a, b) => getRelevanceRank(a.claim.relevanceRole) - getRelevanceRank(b.claim.relevanceRole),
    );
    return {
      mainStreamItems: groupClaimsStream(rankedMain),
      backgroundClaims: background,
    };
  }, [topLevel]);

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
    const resolved = resolveTextWithLiveValues(raw, project.checks, {
      checkFreshness: evaluated.checkFreshness,
    }).trim();
    const normalized = resolved.replace(/[….]+$/, "").trim().toLowerCase();
    if (normalized === "" || normalized === "scanning your files to align direction") {
      return "Reviewing your files to suggest focus areas and next steps…";
    }
    return resolved;
  }, [directionRun?.progress, project.checks, evaluated.checkFreshness]);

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

  async function submitInlineFocus(event: FormEvent) {
    event.preventDefault();
    const trimmed = focusInput.trim();
    if (trimmed === "" || isSavingFocus) return;
    setIsSavingFocus(true);
    try {
      await onAddGuidance(trimmed);
      setFocusInput("");
      setIsAddingFocus(false);
    } finally {
      setIsSavingFocus(false);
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

  const hasScopeNoteChip = project.scopeNotes.trim() !== "";
  const hasAnyContent =
    mainStreamItems.length > 0 ||
    backgroundClaims.length > 0 ||
    ruledOutClaims.length > 0 ||
    dismissedClaims.length > 0 ||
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
            <span className={`v2-outcome-pill v2-outcome-pill--${retiredTone} v2-outcome-pill--xs`}>
              {retiredLabel}
            </span>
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

  return (
    <div className="v2-draft-page">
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
        ) : showDirectionCard && project.question.trim() === "" ? null : (
          <div className="v2-doc-question-block">
            <span className="v2-doc-kicker">Question</span>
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

        <div className="v2-focus-strip" aria-label="Focus">
          <span className="v2-focus-label">
            <Compass size={12} strokeWidth={2} aria-hidden="true" />
            Focus
          </span>
          {hasScopeNoteChip && (() => {
            const scopeDisplay = resolveTextWithLiveValues(project.scopeNotes.trim(), project.checks, {
              checkFreshness: evaluated.checkFreshness,
            });
            return (
              <span className="v2-focus-chip" title={scopeDisplay}>
                <span>{scopeDisplay}</span>
                <button
                  type="button"
                  className="v2-chip-clear"
                  onClick={() => void onUpdateMeta({ scopeNotes: "" })}
                  aria-label={`Remove focus: ${scopeDisplay}`}
                >
                  <X size={11} strokeWidth={2.2} aria-hidden="true" />
                </button>
              </span>
            );
          })()}
          {guidance.map((item) => {
            const guidanceDisplay = resolveTextWithLiveValues(item.text, project.checks, {
              checkFreshness: evaluated.checkFreshness,
            });
            return (
              <span key={item.id} className="v2-focus-chip" title={guidanceDisplay}>
                <span>{guidanceDisplay}</span>
                <button
                  type="button"
                  className="v2-chip-clear"
                  onClick={() => void onDeleteGuidance(item.id)}
                  aria-label={`Remove focus: ${guidanceDisplay}`}
                >
                  <X size={11} strokeWidth={2.2} aria-hidden="true" />
                </button>
              </span>
            );
          })}
          {isAddingFocus ? (
            <form className="v2-focus-inline-form" onSubmit={(event) => void submitInlineFocus(event)}>
              <input
                type="text"
                className="v2-input v2-input--xs"
                value={focusInput}
                onChange={(event) => setFocusInput(event.target.value)}
                placeholder="e.g. ignore mouse data"
                aria-label="Add focus rule"
                autoFocus
              />
              <button type="submit" className="v2-btn v2-btn--primary v2-btn--xs" disabled={isSavingFocus || focusInput.trim() === ""}>
                Add
              </button>
              <button
                type="button"
                className="v2-btn v2-btn--ghost v2-btn--xs"
                onClick={() => {
                  setIsAddingFocus(false);
                  setFocusInput("");
                }}
              >
                Cancel
              </button>
            </form>
          ) : (
            <button
              type="button"
              className="v2-focus-add-btn"
              onClick={() => setIsAddingFocus(true)}
            >
              <Plus size={11} strokeWidth={2.2} aria-hidden="true" />
              Add focus
            </button>
          )}
        </div>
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
            <Loader2 size={18} className="v2-spin v2-accent-icon" aria-hidden="true" />
            <div className="v2-direction-progress-copy">
              <h2 className="v2-intake-title">Scanning your files to align direction…</h2>
              <p className="v2-intake-subtitle">{resolvedDirectionProgressSubtitle}</p>
            </div>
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

      {!hasAnyContent && !showBlankQuestionPicker && !showDirectionProgress && !showDirectionCard ? (
        <section className="v2-draft-empty" aria-label="Getting started">
          {activeRuns.length > 0 ? (
            <div className="v2-intake-progress-card">
              <Loader2 size={18} className="v2-spin v2-accent-icon" aria-hidden="true" />
              <div>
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
                    ? resolveTextWithLiveValues(activeRuns[0]!.progress, project.checks, {
                        checkFreshness: evaluated.checkFreshness,
                      })
                    : "Reading your files and drafting initial findings…"}
                </p>
              </div>
            </div>
          ) : (
            <div className="v2-empty-box">
              <h2 className="v2-empty-title">Your project is ready</h2>
              <p className="v2-empty-subtitle">
                {sources.length > 0
                  ? "Analyze your files to extract findings and testable hypotheses, or ask a question below."
                  : "Drop PDFs, CSV, or TSV files anywhere here, search for papers online, or ask a question below."}
              </p>
              <div className="v2-empty-actions">
                {sources.length > 0 ? (
                  <>
                    <button
                      type="button"
                      className="v2-btn v2-btn--primary"
                      disabled={isStartingIntake || isStartingDirection}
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
                      Analyze files
                    </button>
                    <button
                      type="button"
                      className="v2-btn v2-btn--secondary"
                      disabled={isStartingDirection || isStartingIntake}
                      onClick={() => {
                        setIsStartingDirection(true);
                        void onStartDirectionGrill().finally(() => setIsStartingDirection(false));
                      }}
                    >
                      {isStartingDirection ? (
                        <Loader2 size={14} className="v2-spin" aria-hidden="true" />
                      ) : (
                        <Compass size={14} strokeWidth={2} aria-hidden="true" />
                      )}
                      Align direction
                    </button>
                  </>
                ) : (
                  <>
                    <button type="button" className="v2-btn v2-btn--primary" onClick={onAddSources}>
                      <Plus size={14} strokeWidth={2.2} aria-hidden="true" />
                      Add files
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
                      Find papers
                    </button>
                  </>
                )}
              </div>
            </div>
          )}
        </section>
      ) : (
        <>
          {mainStreamItems.length > 0 && (
            <section className="v2-findings-stream" aria-label="Findings">
              <div className="v2-section-header">
                <h2 className="v2-section-title">Findings</h2>
              </div>
              {mainStreamItems.map((item) => {
                if (item.kind === "competing") {
                  return (
                    <HypothesesTable
                      key={`group-${item.groupId}`}
                      title="Competing hypotheses"
                      hypotheses={item.claims}
                      checks={project.checks}
                      checkFreshness={evaluated.checkFreshness}
                      figureByCheckId={figureByCheckId}
                      pendingByClaimId={pendingByClaimId}
                      selectedClaimId={selectedClaimId}
                      busyClaimIds={busyClaimIds}
                      pinBusyClaimIds={pinBusyClaimIds}
                      resolvingChangeIds={resolvingChangeIds}
                      onInspectClaim={onInspectClaim}
                      onInspectLiveValue={onInspectLiveValue}
                      onChallengeClaim={(id) => runBusyClaimAction(id, () => onChallengeClaim(id))}
                      onTestClaim={(id) => runBusyClaimAction(id, () => onTestClaim(id))}
                      onSearchForClaim={(id) => runBusyClaimAction(id, () => onSearchForClaim(id, "data"))}
                      onAddSources={onAddSources}
                      onPinClaim={handlePin}
                      onEditClaim={onEditClaim}
                      onDismissClaim={onDismissClaim}
                      onAcceptChange={handleAccept}
                      onRejectChange={handleReject}
                    />
                  );
                }

                const claim = item.claim;
                return (
                  <FindingCard
                    key={claim.claim.id}
                    evaluatedClaim={claim}
                    checks={project.checks}
                    checkFreshness={evaluated.checkFreshness}
                    figureByCheckId={figureByCheckId}
                    nestedHypotheses={childrenByParent.get(claim.claim.id) ?? []}
                    pendingUpdates={pendingByClaimId.get(claim.claim.id) ?? []}
                    pendingByClaimId={pendingByClaimId}
                    selectedClaimId={selectedClaimId}
                    busyClaimIds={busyClaimIds}
                    pinBusyClaimIds={pinBusyClaimIds}
                    resolvingChangeIds={resolvingChangeIds}
                    onInspectClaim={onInspectClaim}
                    onInspectLiveValue={onInspectLiveValue}
                    onChallengeClaim={(id) => runBusyClaimAction(id, () => onChallengeClaim(id))}
                    onTestClaim={(id) => runBusyClaimAction(id, () => onTestClaim(id))}
                    onSearchForClaim={(id) => runBusyClaimAction(id, () => onSearchForClaim(id, "data"))}
                    onAddSources={onAddSources}
                    onPinClaim={handlePin}
                    onEditClaim={onEditClaim}
                    onDismissClaim={onDismissClaim}
                    onAcceptChange={handleAccept}
                    onRejectChange={handleReject}
                  />
                );
              })}
            </section>
          )}

          {backgroundClaims.length > 0 && (
            <details className="v2-background-section">
              <summary className="v2-collapsible-summary">
                <span>Background &amp; context ({backgroundClaims.length})</span>
              </summary>
              <div className="v2-findings-stream v2-findings-stream--nested">
                {backgroundClaims.map((claim) => (
                  <FindingCard
                    key={claim.claim.id}
                    evaluatedClaim={claim}
                    checks={project.checks}
                    checkFreshness={evaluated.checkFreshness}
                    figureByCheckId={figureByCheckId}
                    nestedHypotheses={childrenByParent.get(claim.claim.id) ?? []}
                    pendingUpdates={pendingByClaimId.get(claim.claim.id) ?? []}
                    pendingByClaimId={pendingByClaimId}
                    selectedClaimId={selectedClaimId}
                    busyClaimIds={busyClaimIds}
                    pinBusyClaimIds={pinBusyClaimIds}
                    resolvingChangeIds={resolvingChangeIds}
                    onInspectClaim={onInspectClaim}
                    onInspectLiveValue={onInspectLiveValue}
                    onChallengeClaim={(id) => runBusyClaimAction(id, () => onChallengeClaim(id))}
                    onTestClaim={(id) => runBusyClaimAction(id, () => onTestClaim(id))}
                    onSearchForClaim={(id) => runBusyClaimAction(id, () => onSearchForClaim(id, "data"))}
                    onAddSources={onAddSources}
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

          {ruledOutClaims.length > 0 && (
            <details className="v2-ruled-out-section" data-section="ruled-out">
              <summary className="v2-collapsible-summary">
                <span>Ruled out ({ruledOutClaims.length})</span>
              </summary>
              <div className="v2-ruled-out-list">
                {ruledOutClaims.map((retired) => renderRetiredCard(retired))}
              </div>
            </details>
          )}

          {dismissedClaims.length > 0 && (
            <details className="v2-ruled-out-section v2-dismissed-section" data-section="dismissed">
              <summary className="v2-collapsible-summary">
                <span>Dismissed &amp; removed ({dismissedClaims.length})</span>
              </summary>
              <div className="v2-ruled-out-list">
                {dismissedClaims.map((retired) => renderRetiredCard(retired))}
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
      )}
    </div>
  );
}
