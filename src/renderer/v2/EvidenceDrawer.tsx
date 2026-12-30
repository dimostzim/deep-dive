import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check as CheckIcon,
  ChevronLeft,
  ChevronRight,
  Copy,
  Database,
  ExternalLink,
  HelpCircle,
  Loader2,
  Pencil,
  Play,
  RotateCcw,
  X,
} from "lucide-react";
import { Fragment, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import type {
  V2CheckDetailResponse,
  V2FigureItem,
  V2ProjectStateResponse,
  V2SourceInfo,
  V2UpdateParamsResponse,
} from "../../v2/api-types.ts";
import {
  classifyRetiredKind,
  formatClaimProsePlain,
  formatClaimStatusTransitionLabel,
  formatClaimWhySentence,
  formatEvidenceRoleLabel,
  formatEvidenceSourceLabel,
  formatPlainOutcomeLabel,
  formatStaleReasonsPlain,
  getEffectiveNeedsData,
  getLinkedFindingIds,
  isHypothesisClaim,
  resolveEffectiveCheckVerdictForClaim,
  resolveEffectiveLinkVerdict,
  resolvePlainOutcomeTone,
  resolveTextWithLiveValues,
  stripClaimProsePrefix,
  truncatePlainText,
  type PlainOutcomeTone,
} from "../../v2/draft-renderer.ts";
import type {
  BriefingDiff,
  Check,
  CheckFreshness,
  CheckRole,
  CheckVerdict,
  Claim,
  ClaimEvidenceLink,
  DataRelationKind,
  EvaluatedClaim,
  EvaluatedProject,
  FetchedSourceRecord,
  PlannedTest,
  PlannedTestRole,
} from "../../v2/types.ts";
import {
  claimHasFreshMeasuredPrimaryCheck,
  claimHasReplicationGapExplanation,
  formatFindingTestSummary,
  getClaimSupersededCheckIds,
  openExternalUrlSafely,
} from "./DraftDocument.tsx";
import { openV2SourcePage, readV2CheckDetail, updateV2CheckParams, V2ApiError } from "./v2-api.ts";

export type EvidenceDrawerTab = "evidence" | "params" | "code";

export interface EvidenceDrawerProps {
  projectId: string;
  evaluated: EvaluatedProject;
  sources?: V2SourceInfo[];
  figures: V2FigureItem[];
  claimId?: string;
  initialCheckId?: string;
  initialTab?: EvidenceDrawerTab;
  navIndex?: number;
  navTotal?: number;
  onPrevClaim?: () => void;
  onNextClaim?: () => void;
  onStateUpdated: (state: V2ProjectStateResponse) => void;
  onClose: () => void;
  onSelectClaim?: (claimId: string) => void;
  onOpenSourcesForData?: (claimId?: string) => void;
  onOpenFigureLightbox?: (checkId: string) => void;
  onPinClaim?: (claimId: string, pinned: boolean) => Promise<void>;
  onEditClaim?: (claimId: string, text: string) => Promise<void>;
  onDismissClaim?: (claimId: string, reason?: string) => Promise<void>;
  onRestoreClaim?: (claimId: string) => Promise<void>;
  onConfirmClaimWording?: (claimId: string) => Promise<void>;
  onChallengeClaim?: (claimId: string) => Promise<void>;
  onTestClaim?: (claimId: string) => Promise<void>;
  onPlanTests?: (claimId: string) => Promise<void>;
  isRunning?: boolean;
  readOnly?: boolean;
  onUpdatePlannedTests?: (
    claimId: string,
    plannedTests: Array<{ id?: string; text: string; role?: PlannedTestRole }>,
  ) => Promise<void>;
  onRunPlannedTests?: (claimId: string) => Promise<void>;
  onUpdateRelatedFindings?: (claimId: string, relatedClaimIds: string[]) => Promise<void>;
}

interface ParamFieldDraft {
  kind: "boolean" | "number" | "string" | "json";
  value: boolean | string;
}

interface ParamErrorDiagnostic {
  message: string;
  detail?: string;
}

interface MetricChange {
  key: string;
  before: string;
  after: string;
}

interface RerunFeedback {
  checkId: string;
  diff: BriefingDiff;
  metricChanges: MetricChange[];
  verdictBefore?: CheckVerdict;
  wasStaleBefore: boolean;
  verdictAfter: CheckVerdict;
  isStillStale: boolean;
  staleReasons: string[];
  nextStepHint?: string;
  designCleared: boolean;
  staleDependentCheckIds: string[];
  staleDependentCheckTitles: string[];
}

type StatusDotTone = "good" | "warn" | "danger" | "inconclusive" | "neutral" | "accent";

const CHECK_ROLE_ORDER: Record<CheckRole, number> = {
  primary: 0,
  replication: 1,
  control: 2,
  "break-it": 3,
  context: 4,
};

const RELATION_LABEL: Record<DataRelationKind, string> = {
  disjoint: "Independent",
  overlapping: "Overlapping",
  identical: "Identical",
  unknown: "Unknown",
};

function createNullDict<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function setOwnProperty<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function hasOwn(record: Record<string, unknown> | undefined, key: string): boolean {
  return record !== undefined && Object.prototype.hasOwnProperty.call(record, key);
}

function makeCheckDraftKey(projectId: string, checkId: string): string {
  return `${projectId}::${checkId}`;
}

function makeCheckRunKey(check: Check | undefined): string {
  if (check?.lastRun === undefined) return "no-run";
  return `${check.lastRun.ranAt}|${check.lastRun.resultHash}|${check.lastRun.paramsHash}|${check.lastRun.scriptHash}`;
}

function buildParamDrafts(params: Record<string, unknown> | undefined): Record<string, ParamFieldDraft> {
  const drafts = createNullDict<ParamFieldDraft>();
  if (params === undefined) return drafts;
  for (const key of Object.keys(params)) {
    const raw = params[key];
    if (typeof raw === "boolean") {
      setOwnProperty(drafts, key, { kind: "boolean", value: raw });
    } else if (typeof raw === "number") {
      setOwnProperty(drafts, key, { kind: "number", value: String(raw) });
    } else if (typeof raw === "string") {
      setOwnProperty(drafts, key, { kind: "string", value: raw });
    } else {
      setOwnProperty(drafts, key, { kind: "json", value: JSON.stringify(raw) });
    }
  }
  return drafts;
}

function cloneParamDraftsWithUpdate(
  current: Record<string, ParamFieldDraft>,
  key: string,
  field: ParamFieldDraft,
): Record<string, ParamFieldDraft> {
  const next = createNullDict<ParamFieldDraft>();
  for (const existingKey of Object.keys(current)) {
    setOwnProperty(next, existingKey, current[existingKey]!);
  }
  setOwnProperty(next, key, field);
  return next;
}

function mergeParamRecords(
  existing: Record<string, unknown> | undefined,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const merged = createNullDict<unknown>();
  if (existing !== undefined) {
    for (const key of Object.keys(existing)) {
      setOwnProperty(merged, key, existing[key]);
    }
  }
  for (const key of Object.keys(patch)) {
    setOwnProperty(merged, key, patch[key]);
  }
  return merged;
}

function areParamValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => areParamValuesEqual(item, b[idx]));
  }
  const aRec = a as Record<string, unknown>;
  const bRec = b as Record<string, unknown>;
  const aKeys = Object.keys(aRec);
  const bKeys = Object.keys(bRec);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!hasOwn(bRec, key) || !areParamValuesEqual(aRec[key], bRec[key])) {
      return false;
    }
  }
  return true;
}

const STRESS_TEST_REQUIRED_STRUCTURAL_PARAMS = new Set<string>([
  "unit_column",
  "condition_column",
  "value_column",
  "group_column",
  "stratum_column",
  "threshold_column",
  "id_column",
  "pair_column",
  "block_column",
  "visit_column",
  "subgroup_column",
  "omit_group_column",
  "estimand",
  "claim_assertion",
]);

function parseParamDrafts(
  drafts: Record<string, ParamFieldDraft>,
  loadedParams?: Record<string, unknown>,
  options?: { isStressTest?: boolean },
): { ok: true; patch: Record<string, unknown> } | { ok: false; error: string } {
  const patch = createNullDict<unknown>();
  for (const key of Object.keys(drafts)) {
    const field = drafts[key]!;
    const prevVal = hasOwn(loadedParams, key) ? loadedParams![key] : undefined;
    const isRequiredFactorColumns =
      options?.isStressTest === true &&
      key === "factor_columns" &&
      Array.isArray(prevVal) &&
      prevVal.length > 0;
    let parsedValue: unknown;
    if (field.kind === "boolean") {
      parsedValue = Boolean(field.value);
    } else if (field.kind === "number") {
      const str = String(field.value).trim();
      const parsed = Number(str);
      if (str === "" || !Number.isFinite(parsed)) {
        return { ok: false, error: `Parameter "${key}" must be a finite number.` };
      }
      parsedValue = parsed;
    } else if (field.kind === "string") {
      const rawStr = String(field.value);
      if (
        options?.isStressTest === true &&
        STRESS_TEST_REQUIRED_STRUCTURAL_PARAMS.has(key) &&
        typeof prevVal === "string" &&
        prevVal.trim() !== "" &&
        rawStr.trim() === ""
      ) {
        return {
          ok: false,
          error: `Cannot clear required structural parameter "${key}" on a stress test. Restore ${
            key.endsWith("_column") ? "a column name" : "its value"
          } or run a new analysis.`,
        };
      }
      parsedValue = rawStr;
    } else {
      const str = String(field.value).trim();
      if (isRequiredFactorColumns && str === "") {
        parsedValue = "";
      } else {
        try {
          parsedValue = JSON.parse(str);
        } catch {
          return { ok: false, error: `Parameter "${key}" must be valid JSON (e.g. [10, 11, 12]).` };
        }
      }
    }
    if (
      isRequiredFactorColumns &&
      (parsedValue === null ||
        (typeof parsedValue === "string" && parsedValue.trim() === "") ||
        (Array.isArray(parsedValue) &&
          (parsedValue.length === 0 ||
            parsedValue.every((item) => typeof item === "string" && item.trim() === ""))))
    ) {
      return {
        ok: false,
        error:
          'Cannot clear required structural parameter "factor_columns" on a stress test. Restore declared factors or run a new analysis.',
      };
    }
    if (!hasOwn(loadedParams, key) || !areParamValuesEqual(parsedValue, loadedParams![key])) {
      setOwnProperty(patch, key, parsedValue);
    }
  }
  return { ok: true, patch };
}

function computeMetricChanges(
  beforeMetrics: Record<string, number | string | boolean> | undefined,
  afterMetrics: Record<string, number | string | boolean> | undefined,
): MetricChange[] {
  const keys = new Set([...Object.keys(beforeMetrics ?? {}), ...Object.keys(afterMetrics ?? {})]);
  const changes: MetricChange[] = [];
  for (const key of keys) {
    const beforeVal = hasOwn(beforeMetrics, key) ? beforeMetrics![key] : undefined;
    const afterVal = hasOwn(afterMetrics, key) ? afterMetrics![key] : undefined;
    const beforeStr = beforeVal === undefined ? "—" : String(beforeVal);
    const afterStr = afterVal === undefined ? "—" : String(afterVal);
    if (beforeStr !== afterStr) {
      changes.push({ key, before: beforeStr, after: afterStr });
    }
  }
  return changes;
}

function shortHash(hash: string): string {
  return hash.length > 14 ? `${hash.slice(0, 12)}…` : hash;
}

function isSafeHttpUrl(url: string | undefined): url is string {
  if (url === undefined) return false;
  return /^https?:\/\//i.test(url.trim());
}

function computeEffectiveVerdict(
  check: Check,
  link: ClaimEvidenceLink,
  claim: Claim | undefined,
  allClaims: readonly Claim[],
): CheckVerdict {
  if (claim !== undefined) {
    return resolveEffectiveCheckVerdictForClaim(claim, check, allClaims, link);
  }
  return resolveEffectiveLinkVerdict(check, link);
}

function mapPlainOutcomeToDotTone(tone: PlainOutcomeTone): StatusDotTone {
  switch (tone) {
    case "held":
    case "reported":
      return "good";
    case "fragile":
    case "stale":
    case "needs-data":
    case "papers-disagree":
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

function formatStaleDependentNextStepHint(titles: readonly string[], designCleared: boolean): string {
  const depList = titles.map((title) => `"${title}"`).join(", ");
  const depNoun = titles.length === 1 ? "test" : "tests";
  const depVerb = titles.length === 1 ? "is" : "are";
  const depPronoun = titles.length === 1 ? "it" : "them";
  return designCleared
    ? `Editing this parameter cleared this check's structured design, so dependent stress ${depNoun} (${depList}) ${depVerb} now stale and cannot automatically verify against it. Ask for a new analysis on this finding, click Use this on the proposed wording update first if the finding cites live values from the old check, click Use this to accept the proposed removal of the obsolete check and stress test, and then click Stress-test to run fresh stress tests.`
    : `Dependent stress ${depNoun} (${depList}) ${depVerb} now stale. Click Rerun on the finding card to update ${depPronoun} against the new parameters.`;
}

function formatEffectiveVerdictDisplay(
  verdict: CheckVerdict,
  isStale: boolean,
): { label: string; tone: StatusDotTone } {
  if (isStale || verdict === "stale") {
    return { label: "Needs rerun", tone: "warn" };
  }
  switch (verdict) {
    case "supports":
      return { label: "Supports", tone: "good" };
    case "contradicts":
      return { label: "Contradicts", tone: "danger" };
    case "fragile":
      return { label: "Fragile", tone: "warn" };
    case "failed":
      return { label: "Failed", tone: "danger" };
    case "inconclusive":
      return { label: "Inconclusive", tone: "inconclusive" };
  }
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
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

function extractCheckIdFromRaw(raw: string): string | undefined {
  if (!raw.startsWith("{{") || !raw.endsWith("}}")) return undefined;
  const body = raw.slice(2, -2);
  const colonIdx = body.indexOf(":");
  if (colonIdx <= 0) return undefined;
  return body.slice(0, colonIdx);
}

function scrubLiveMarkers(text: string): string {
  return text
    .replace(/\[STALE:\s*\{\{[\s\S]*?\}\}\]/g, "[needs rerun]")
    .replace(/\[MISSING:\s*\{\{[\s\S]*?\}\}\]/g, "[value unavailable]");
}

function renderDetailStatement(
  evaluatedClaim: EvaluatedClaim,
  checks: Readonly<Record<string, Check>>,
  checkFreshness: Readonly<Record<string, CheckFreshness>>,
  onJumpToCheckParams: (checkId: string) => void,
): ReactNode {
  const segments = scanPlaceholderTokens(scrubLiveMarkers(evaluatedClaim.claim.text));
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
          title={`Live value from ${checkTitle} — click to jump to parameters`}
          onClick={() => onJumpToCheckParams(nextBinding.checkId)}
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
            title={isStale ? "Value needs rerun — click to jump to check" : "Value unavailable — click to jump to check"}
            onClick={() => onJumpToCheckParams(targetCheckId)}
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
          title={`Live value from ${checkTitle} — click to jump to parameters`}
          onClick={() => onJumpToCheckParams(fallbackBinding.checkId)}
        >
          {fallbackBinding.formatted}
        </button>
      );
    }

    return (
      <Fragment key={index}>
        {resolveTextWithLiveValues(raw, checks, { checkFreshness })}
      </Fragment>
    );
  });
}

export function EvidenceDrawer({
  projectId,
  evaluated,
  sources,
  figures,
  claimId,
  initialCheckId,
  initialTab = "evidence",
  navIndex,
  navTotal,
  onPrevClaim,
  onNextClaim,
  onStateUpdated,
  onClose,
  onSelectClaim,
  onOpenSourcesForData,
  onOpenFigureLightbox,
  onPinClaim,
  onEditClaim,
  onDismissClaim,
  onRestoreClaim,
  onConfirmClaimWording,
  onChallengeClaim,
  onTestClaim,
  onPlanTests,
  isRunning = false,
  readOnly = false,
  onUpdatePlannedTests,
  onRunPlannedTests,
  onUpdateRelatedFindings,
}: EvidenceDrawerProps) {
  const [detailsByCheckId, setDetailsByCheckId] = useState<Record<string, V2CheckDetailResponse>>({});
  const [loadingCheckIds, setLoadingCheckIds] = useState<ReadonlySet<string>>(() => new Set());
  const [detailErrorByCheckId, setDetailErrorByCheckId] = useState<Record<string, string>>({});
  const [dirtyDraftsByKey, setDirtyDraftsByKey] = useState<Map<string, Record<string, ParamFieldDraft>>>(
    () => new Map(),
  );
  const [paramErrorByCheckId, setParamErrorByCheckId] = useState<Record<string, ParamErrorDiagnostic>>({});
  const [rerunningKeys, setRerunningKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [rerunFeedbackByCheckId, setRerunFeedbackByCheckId] = useState<Record<string, RerunFeedback>>({});
  const [openPdfError, setOpenPdfError] = useState<string>();
  const [copiedScriptCheckId, setCopiedScriptCheckId] = useState<string>();

  // Header action states
  const [isEditing, setIsEditing] = useState(false);
  const [editDraft, setEditDraft] = useState("");
  const [isSavingEdit, setIsSavingEdit] = useState(false);
  const [isDismissing, setIsDismissing] = useState(false);
  const [dismissReason, setDismissReason] = useState("");
  const [isSubmittingDismiss, setIsSubmittingDismiss] = useState(false);
  const [headerBusyAction, setHeaderBusyAction] = useState<
    "pin" | "challenge" | "test" | "plan" | "restore" | "confirm-wording"
  >();
  const [headerError, setHeaderError] = useState<string>();
  const [isUpdatingRelatedFindings, setIsUpdatingRelatedFindings] = useState(false);

  // Planned tests inline editor states
  const [showPlannedTestsForFinding, setShowPlannedTestsForFinding] = useState(false);
  const [editingPlannedTestId, setEditingPlannedTestId] = useState<string>();
  const [editingPlannedTestDraft, setEditingPlannedTestDraft] = useState("");
  const [newPlannedTestDraft, setNewPlannedTestDraft] = useState("");
  const [isSavingPlannedTests, setIsSavingPlannedTests] = useState(false);
  const [plannedTestsError, setPlannedTestsError] = useState<string>();
  const [isRunningPlannedTests, setIsRunningPlannedTests] = useState(false);
  const [isPlanningTests, setIsPlanningTests] = useState(false);

  const mountedProjectRef = useRef(projectId);
  mountedProjectRef.current = projectId;
  const syncedRunKeyByCheckRef = useRef<Map<string, string>>(new Map());
  const detailsRef = useRef<Record<string, V2CheckDetailResponse>>(detailsByCheckId);
  detailsRef.current = detailsByCheckId;
  const lastScrolledTargetRef = useRef<string | undefined>(undefined);

  const evaluatedClaim: EvaluatedClaim | undefined = useMemo(
    () => (claimId === undefined ? undefined : evaluated.claims.find((item) => item.claim.id === claimId)),
    [claimId, evaluated.claims],
  );

  const isRetired = evaluatedClaim?.claim.retiredAt !== undefined;
  const isPinned =
    evaluatedClaim !== undefined &&
    !isRetired &&
    evaluatedClaim.claim.reviewState !== "unreviewed";
  const claimRawTone: PlainOutcomeTone | undefined =
    evaluatedClaim !== undefined
      ? resolvePlainOutcomeTone(evaluatedClaim, evaluated.project.checks, evaluated.checkFreshness)
      : undefined;
  const isHypothesis =
    evaluatedClaim !== undefined &&
    isHypothesisClaim(evaluatedClaim, evaluated.project.checks, evaluated.checkFreshness);

  const activeFindings = useMemo(
    () =>
      evaluated.claims.filter(
        (item) =>
          item.claim.retiredAt === undefined &&
          item.claim.id !== evaluatedClaim?.claim.id &&
          !isHypothesisClaim(item, evaluated.project.checks, evaluated.checkFreshness),
      ),
    [evaluated.claims, evaluated.project.checks, evaluated.checkFreshness, evaluatedClaim?.claim.id],
  );

  const linkedFindings = useMemo(() => {
    if (evaluatedClaim === undefined || !isHypothesis) return [];
    const linkedIds = new Set(getLinkedFindingIds(evaluatedClaim.claim));
    return activeFindings.filter((item) => linkedIds.has(item.claim.id));
  }, [evaluatedClaim, isHypothesis, activeFindings]);

  const linkableFindings = useMemo(() => {
    if (evaluatedClaim === undefined || !isHypothesis) return [];
    const linkedIds = new Set(linkedFindings.map((item) => item.claim.id));
    return activeFindings.filter((item) => !linkedIds.has(item.claim.id));
  }, [evaluatedClaim, isHypothesis, activeFindings, linkedFindings]);

  const linkedHypotheses = useMemo(() => {
    if (evaluatedClaim === undefined || isHypothesis) return [];
    const targetId = evaluatedClaim.claim.id;
    return evaluated.claims.filter(
      (item) =>
        item.claim.retiredAt === undefined &&
        item.claim.id !== targetId &&
        isHypothesisClaim(item, evaluated.project.checks, evaluated.checkFreshness) &&
        getLinkedFindingIds(item.claim).includes(targetId),
    );
  }, [evaluatedClaim, isHypothesis, evaluated.claims, evaluated.project.checks, evaluated.checkFreshness]);

  // Reset inline header and planned-test forms when switching findings.
  useEffect(() => {
    setIsEditing(false);
    setEditDraft("");
    setIsDismissing(false);
    setDismissReason("");
    setHeaderError(undefined);
    setOpenPdfError(undefined);
    setShowPlannedTestsForFinding(false);
    setEditingPlannedTestId(undefined);
    setEditingPlannedTestDraft("");
    setNewPlannedTestDraft("");
    setPlannedTestsError(undefined);
  }, [projectId, claimId]);

  // Clear or narrow stale rerun warnings once external updates (e.g. SSE or Stress-test) resolve staleness while mounted.
  useEffect(() => {
    setRerunFeedbackByCheckId((prev) => {
      const entries = Object.entries(prev);
      if (entries.length === 0) return prev;
      const supersededIds = new Set<string>();
      if (evaluatedClaim !== undefined) {
        for (const id of getClaimSupersededCheckIds(
          evaluatedClaim,
          evaluated.project.checks,
          evaluated.checkFreshness,
        )) {
          supersededIds.add(id);
        }
      } else {
        for (const item of evaluated.claims) {
          if (item.claim.retiredAt !== undefined) continue;
          for (const id of getClaimSupersededCheckIds(
            item,
            evaluated.project.checks,
            evaluated.checkFreshness,
          )) {
            supersededIds.add(id);
          }
        }
      }
      const linkedCheckIds =
        evaluatedClaim !== undefined
          ? new Set(evaluatedClaim.claim.evidence.map((link) => link.checkId))
          : undefined;
      let changed = false;
      const next: Record<string, RerunFeedback> = {};
      for (const [checkId, feedback] of entries) {
        const hadStaleWarning = feedback.isStillStale || feedback.staleDependentCheckIds.length > 0;
        if (!hadStaleWarning) {
          next[checkId] = feedback;
          continue;
        }
        if (
          supersededIds.has(checkId) ||
          (linkedCheckIds !== undefined && !linkedCheckIds.has(checkId))
        ) {
          changed = true;
          continue;
        }
        const currentCheck = hasOwn(evaluated.project.checks, checkId)
          ? evaluated.project.checks[checkId]
          : undefined;
        const checkStillStale =
          feedback.isStillStale &&
          currentCheck !== undefined &&
          (currentCheck.verdict === "stale" || evaluated.checkFreshness[checkId]?.isStale === true);
        const remainingDepIds: string[] = [];
        const remainingDepTitles: string[] = [];
        for (let i = 0; i < feedback.staleDependentCheckIds.length; i += 1) {
          const depId = feedback.staleDependentCheckIds[i]!;
          if (supersededIds.has(depId)) continue;
          if (linkedCheckIds !== undefined && !linkedCheckIds.has(depId)) continue;
          const depCheck = hasOwn(evaluated.project.checks, depId)
            ? evaluated.project.checks[depId]
            : undefined;
          if (depCheck === undefined) continue;
          const depStillStale =
            depCheck.verdict === "stale" || evaluated.checkFreshness[depId]?.isStale === true;
          if (!depStillStale) continue;
          remainingDepIds.push(depId);
          remainingDepTitles.push(
            feedback.staleDependentCheckTitles[i] ?? (depCheck.title.trim() || depId),
          );
        }
        if (!checkStillStale && remainingDepIds.length === 0) {
          changed = true;
          continue;
        }
        if (
          checkStillStale !== feedback.isStillStale ||
          remainingDepIds.length !== feedback.staleDependentCheckIds.length
        ) {
          changed = true;
          const nextStaleReasons = checkStillStale ? feedback.staleReasons : [];
          const nextHint =
            !checkStillStale && remainingDepTitles.length > 0
              ? formatStaleDependentNextStepHint(remainingDepTitles, feedback.designCleared)
              : feedback.nextStepHint;
          next[checkId] = {
            ...feedback,
            isStillStale: checkStillStale,
            staleReasons: nextStaleReasons,
            ...(nextHint !== undefined ? { nextStepHint: nextHint } : {}),
            staleDependentCheckIds: remainingDepIds,
            staleDependentCheckTitles: remainingDepTitles,
          };
        } else {
          next[checkId] = feedback;
        }
      }
      return changed ? next : prev;
    });
  }, [evaluated.claims, evaluated.project.checks, evaluated.checkFreshness, evaluatedClaim]);

  const linkedChecks = useMemo(() => {
    let entries: Array<{ link: ClaimEvidenceLink; check: Check }> = [];
    if (evaluatedClaim !== undefined) {
      entries = evaluatedClaim.claim.evidence
        .map((link) => {
          const check = evaluated.project.checks[link.checkId];
          return check === undefined ? undefined : { link, check };
        })
        .filter((entry): entry is { link: ClaimEvidenceLink; check: Check } => entry !== undefined);
    } else if (initialCheckId !== undefined) {
      const check = evaluated.project.checks[initialCheckId];
      if (check !== undefined) {
        entries = [{ link: { checkId: check.id, role: check.role }, check }];
      }
    } else {
      entries = Object.values(evaluated.project.checks).map((check) => ({
        link: { checkId: check.id, role: check.role },
        check,
      }));
    }

    return entries
      .map((entry, idx) => ({ entry, idx }))
      .sort((a, b) => {
        const rankA = CHECK_ROLE_ORDER[a.entry.link.role] ?? 99;
        const rankB = CHECK_ROLE_ORDER[b.entry.link.role] ?? 99;
        if (rankA !== rankB) return rankA - rankB;
        return a.idx - b.idx;
      })
      .map(({ entry }) => entry);
  }, [evaluatedClaim, evaluated.project.checks, initialCheckId]);

  const figureByCheckId = useMemo(() => {
    const map = new Map<string, V2FigureItem>();
    for (const fig of figures) {
      map.set(fig.checkId, fig);
    }
    return map;
  }, [figures]);

  const fetchedByRelPath = useMemo(() => {
    const map = new Map<string, FetchedSourceRecord>();
    for (const rec of evaluated.project.fetchedSources ?? []) {
      map.set(rec.relPath, rec);
    }
    for (const src of sources ?? []) {
      if (src.fetchedMeta !== undefined) {
        map.set(src.name, src.fetchedMeta);
        map.set(src.fetchedMeta.relPath, src.fetchedMeta);
      }
    }
    return map;
  }, [evaluated.project.fetchedSources, sources]);

  // Escape closes inline form first (even while focused inside it), otherwise returns to list.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (document.querySelector(".v2-lightbox-backdrop") !== null) return;
      if (isEditing || isDismissing || editingPlannedTestId !== undefined) {
        event.preventDefault();
        setIsEditing(false);
        setIsDismissing(false);
        setEditingPlannedTestId(undefined);
        return;
      }
      if (isEditableElement(event.target)) return;
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, isEditing, isDismissing, editingPlannedTestId]);

  // Scroll smoothly to initialCheckId on mount or when target check changes.
  useEffect(() => {
    if (initialCheckId === undefined) {
      lastScrolledTargetRef.current = undefined;
      return;
    }
    const targetKey = `${claimId ?? ""}::${initialCheckId}::${initialTab}`;
    if (lastScrolledTargetRef.current === targetKey) return;
    const raf = requestAnimationFrame(() => {
      const targetEl =
        initialTab === "params"
          ? (document.getElementById(`v2-check-${initialCheckId}-params`) ??
            document.getElementById(`v2-check-${initialCheckId}`))
          : document.getElementById(`v2-check-${initialCheckId}`);
      if (targetEl !== null) {
        lastScrolledTargetRef.current = targetKey;
        targetEl.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [claimId, initialCheckId, initialTab, linkedChecks.length]);

  // Load full details (params, script, full results) for every linked check in the vertical stack.
  const checkRunSignature = linkedChecks
    .map(({ check }) => `${check.id}:${makeCheckRunKey(check)}`)
    .join(";");

  useEffect(() => {
    let isActive = true;
    const targetProjectId = projectId;

    const toFetch = linkedChecks.filter(({ check }) => {
      const fullKey = `${targetProjectId}::${check.id}::${makeCheckRunKey(check)}`;
      return (
        syncedRunKeyByCheckRef.current.get(check.id) !== fullKey ||
        detailsRef.current[check.id] === undefined
      );
    });

    if (toFetch.length === 0) return;

    setLoadingCheckIds((prev) => {
      const next = new Set(prev);
      for (const { check } of toFetch) next.add(check.id);
      return next;
    });

    for (const { check } of toFetch) {
      const targetCheckId = check.id;
      readV2CheckDetail(targetProjectId, targetCheckId).then(
        (loaded) => {
          if (!isActive || mountedProjectRef.current !== targetProjectId) return;
          syncedRunKeyByCheckRef.current.set(
            targetCheckId,
            `${targetProjectId}::${targetCheckId}::${makeCheckRunKey(loaded.check)}`,
          );
          setDetailsByCheckId((prev) => ({ ...prev, [targetCheckId]: loaded }));
          setDetailErrorByCheckId((prev) => {
            if (!(targetCheckId in prev)) return prev;
            const next = { ...prev };
            delete next[targetCheckId];
            return next;
          });
          setLoadingCheckIds((prev) => {
            if (!prev.has(targetCheckId)) return prev;
            const next = new Set(prev);
            next.delete(targetCheckId);
            return next;
          });
        },
        (err: Error) => {
          if (!isActive || mountedProjectRef.current !== targetProjectId) return;
          setDetailErrorByCheckId((prev) => ({ ...prev, [targetCheckId]: err.message }));
          setLoadingCheckIds((prev) => {
            if (!prev.has(targetCheckId)) return prev;
            const next = new Set(prev);
            next.delete(targetCheckId);
            return next;
          });
        },
      );
    }

    return () => {
      isActive = false;
    };
  }, [projectId, checkRunSignature, linkedChecks]);

  function scrollToCheckParams(checkId: string) {
    const targetEl =
      document.getElementById(`v2-check-${checkId}-params`) ??
      document.getElementById(`v2-check-${checkId}`);
    targetEl?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function updateParamDraftField(checkId: string, loadedDrafts: Record<string, ParamFieldDraft>, key: string, field: ParamFieldDraft) {
    const draftKey = makeCheckDraftKey(projectId, checkId);
    setDirtyDraftsByKey((current) => {
      const base = current.get(draftKey) ?? loadedDrafts;
      const next = new Map(current);
      next.set(draftKey, cloneParamDraftsWithUpdate(base, key, field));
      return next;
    });
  }

  async function handleOpenPdf(sourceFile: string, page: number) {
    const targetProjectId = projectId;
    setOpenPdfError(undefined);
    try {
      await openV2SourcePage(targetProjectId, sourceFile, page);
    } catch (err) {
      if (mountedProjectRef.current === targetProjectId) {
        setOpenPdfError((err as Error).message);
      }
    }
  }

  async function handleRerunParams(
    check: Check,
    link: ClaimEvidenceLink,
    paramDrafts: Record<string, ParamFieldDraft>,
    loadedParams?: Record<string, unknown>,
  ) {
    if (readOnly) return;
    const draftKey = makeCheckDraftKey(projectId, check.id);
    const prevDetail = detailsRef.current[check.id];
    const isStressTest =
      check.role === "break-it" || link.role === "break-it" || check.targetCheckId !== undefined;
    const parsed = parseParamDrafts(paramDrafts, loadedParams ?? prevDetail?.params, { isStressTest });
    if (!parsed.ok) {
      setParamErrorByCheckId((prev) => ({ ...prev, [check.id]: { message: parsed.error } }));
      return;
    }

    const targetProjectId = projectId;
    const targetCheckId = check.id;
    const submittedDrafts = paramDrafts;

    setParamErrorByCheckId((prev) => {
      if (!(targetCheckId in prev)) return prev;
      const next = { ...prev };
      delete next[targetCheckId];
      return next;
    });
    setRerunFeedbackByCheckId((prev) => {
      if (!hasOwn(prev, targetCheckId)) return prev;
      const next = { ...prev };
      delete next[targetCheckId];
      return next;
    });
    setRerunningKeys((prev) => new Set(prev).add(draftKey));

    const beforeMetrics = prevDetail?.result?.metrics ?? check.result?.metrics;
    const beforeIsStale =
      check.verdict === "stale" || evaluated.checkFreshness[check.id]?.isStale === true;
    const beforeVerdict = computeEffectiveVerdict(
      check,
      link,
      evaluatedClaim?.claim,
      evaluated.project.claims,
    );

    try {
      const response: V2UpdateParamsResponse = await updateV2CheckParams(
        targetProjectId,
        targetCheckId,
        parsed.patch,
      );
      if (mountedProjectRef.current !== targetProjectId) {
        return;
      }

      if (response.check.verdict === "failed" || response.check.result?.verdict === "failed") {
        const failureMessage =
          response.check.summary.trim() !== ""
            ? response.check.summary.trim()
            : "Parameter rerun failed. Your previous verified result was preserved.";
        const failureDetail = [response.check.lastRun?.stderrTail, response.check.lastRun?.stdoutTail]
          .filter((part): part is string => typeof part === "string" && part.trim() !== "")
          .join("\n")
          .trim();
        setParamErrorByCheckId((prev) => ({
          ...prev,
          [targetCheckId]: {
            message: failureMessage,
            ...(failureDetail !== "" ? { detail: failureDetail } : {}),
          },
        }));
        return;
      }

      const responseParamsRaw = (response as V2UpdateParamsResponse & { params?: unknown }).params;
      const directParams =
        typeof responseParamsRaw === "object" && responseParamsRaw !== null && !Array.isArray(responseParamsRaw)
          ? (responseParamsRaw as Record<string, unknown>)
          : undefined;
      const refreshedDetail =
        directParams === undefined
          ? await readV2CheckDetail(targetProjectId, targetCheckId).catch(() => undefined)
          : undefined;
      if (mountedProjectRef.current !== targetProjectId) {
        return;
      }

      setDirtyDraftsByKey((current) => {
        if (!current.has(draftKey) || current.get(draftKey) !== submittedDrafts) {
          return current;
        }
        const next = new Map(current);
        next.delete(draftKey);
        return next;
      });
      onStateUpdated(response.state);

      const updatedFigureUrl = response.state.figures.find((fig) => fig.checkId === targetCheckId)?.figureUrl;
      const existingDetail = detailsRef.current[targetCheckId];
      const syncedParams =
        directParams ?? refreshedDetail?.params ?? mergeParamRecords(existingDetail?.params, parsed.patch);
      const nextScript = refreshedDetail?.script ?? existingDetail?.script;
      const nextResult = response.check.result ?? refreshedDetail?.result;
      const nextFigureUrl = updatedFigureUrl ?? refreshedDetail?.figureUrl ?? existingDetail?.figureUrl;
      const nextDetail: V2CheckDetailResponse = {
        ...(nextScript !== undefined ? { script: nextScript } : {}),
        check: response.check,
        params: syncedParams,
        ...(nextResult !== undefined ? { result: nextResult } : {}),
        ...(nextFigureUrl !== undefined ? { figureUrl: nextFigureUrl } : {}),
      };
      syncedRunKeyByCheckRef.current.set(
        targetCheckId,
        `${targetProjectId}::${targetCheckId}::${makeCheckRunKey(response.check)}`,
      );
      setDetailsByCheckId((prev) => ({ ...prev, [targetCheckId]: nextDetail }));
      const afterEvaluatedClaim =
        evaluatedClaim === undefined
          ? undefined
          : response.state.evaluated.claims.find((item) => item.claim.id === evaluatedClaim.claim.id);
      const afterClaim = afterEvaluatedClaim?.claim ?? evaluatedClaim?.claim;
      const nextChecks = response.state.evaluated.project.checks;
      const nextFreshness = response.state.evaluated.checkFreshness;
      const returnedFreshness = nextFreshness[targetCheckId];
      const returnedIsStale =
        response.check.verdict === "stale" || returnedFreshness?.isStale === true;
      const designCleared = check.design !== undefined && response.check.design === undefined;
      const supersededIdsAfter = getClaimSupersededCheckIds(
        afterEvaluatedClaim,
        nextChecks,
        nextFreshness,
      );
      const staleDependentCheckIds: string[] = [];
      const staleDependentCheckTitles: string[] = [];
      const seenDepIds = new Set<string>();
      for (const [otherId, otherCheck] of Object.entries(nextChecks)) {
        if (otherId === targetCheckId || supersededIdsAfter.has(otherId)) continue;
        const otherStaleAfter =
          otherCheck.verdict === "stale" || nextFreshness[otherId]?.isStale === true;
        if (!otherStaleAfter) continue;
        const prevOther = evaluated.project.checks[otherId];
        const otherStaleBefore =
          prevOther !== undefined &&
          (prevOther.verdict === "stale" || evaluated.checkFreshness[otherId]?.isStale === true);
        const targetsThisCheck = otherCheck.targetCheckId === targetCheckId;
        const coLinkedNewlyStale =
          !otherStaleBefore &&
          (afterEvaluatedClaim?.claim.evidence.some((e) => e.checkId === otherId) ?? false);
        if ((targetsThisCheck || coLinkedNewlyStale) && !seenDepIds.has(otherId)) {
          seenDepIds.add(otherId);
          staleDependentCheckIds.push(otherId);
          staleDependentCheckTitles.push(otherCheck.title.trim() || otherId);
        }
      }
      const staleReasons = returnedIsStale
        ? formatStaleReasonsPlain(returnedFreshness?.reasons ?? [], nextChecks)
        : [];
      let nextStepHint: string | undefined;
      if (returnedIsStale) {
        if (response.check.targetCheckId !== undefined) {
          const auditTarget = nextChecks[response.check.targetCheckId];
          const targetLinkOnClaim = afterEvaluatedClaim?.claim.evidence.find(
            (e) => e.checkId === response.check.targetCheckId,
          );
          const targetIsInactiveOrMissing =
            auditTarget === undefined ||
            (afterEvaluatedClaim !== undefined &&
              (targetLinkOnClaim === undefined ||
                (targetLinkOnClaim.role !== "primary" && targetLinkOnClaim.role !== "replication") ||
                supersededIdsAfter.has(response.check.targetCheckId)));
          if (targetIsInactiveOrMissing) {
            nextStepHint =
              "The primary check this stress test audits was replaced or removed. If the finding cites live values from the old check, click Use this on the proposed wording update first, then click Use this to accept the proposed removal of this obsolete stress test, and click Stress-test on the current primary check.";
          } else if (auditTarget.design === undefined) {
            nextStepHint =
              "The primary check no longer has a structured design, so this stress test remains stale. Ask for a new analysis on this finding, click Use this on the proposed wording update first if the finding cites live values from the old check, click Use this to accept the proposed removal of the obsolete check and stress test, and then click Stress-test to run fresh stress tests.";
          } else {
            nextStepHint =
              "The primary check changed since this stress test was planned, so this check remains stale. Click Rerun on the finding card to replan it against the current primary check, or run Stress-test.";
          }
        } else {
          nextStepHint =
            "This check still needs attention before its result is current. Resolve the stale condition and rerun.";
        }
      } else if (staleDependentCheckTitles.length > 0) {
        nextStepHint = formatStaleDependentNextStepHint(staleDependentCheckTitles, designCleared);
      } else if (designCleared) {
        nextStepHint =
          "Editing this parameter cleared this check's structured design. To run automatic stress tests later, ask for a new analysis on this finding and accept the updated check with Use this.";
      }
      setRerunFeedbackByCheckId((prev) => ({
        ...prev,
        [targetCheckId]: {
          checkId: targetCheckId,
          diff: response.diff,
          metricChanges: computeMetricChanges(beforeMetrics, response.check.result?.metrics),
          verdictBefore: beforeVerdict,
          wasStaleBefore: beforeIsStale,
          verdictAfter: computeEffectiveVerdict(
            response.check,
            link,
            afterClaim,
            response.state.evaluated.project.claims,
          ),
          isStillStale: returnedIsStale,
          staleReasons,
          ...(nextStepHint !== undefined ? { nextStepHint } : {}),
          designCleared,
          staleDependentCheckIds,
          staleDependentCheckTitles,
        },
      }));
    } catch (err) {
      if (mountedProjectRef.current === targetProjectId) {
        const message = (err as Error).message || "Parameter rerun failed.";
        const detail =
          err instanceof V2ApiError
            ? [err.detail, err.stderrTail, err.stdoutTail]
                .filter((part): part is string => typeof part === "string" && part.trim() !== "")
                .join("\n")
                .trim()
            : "";
        setParamErrorByCheckId((prev) => ({
          ...prev,
          [targetCheckId]: {
            message,
            ...(detail !== "" && detail !== message ? { detail } : {}),
          },
        }));
      }
    } finally {
      setRerunningKeys((prev) => {
        if (!prev.has(draftKey)) return prev;
        const next = new Set(prev);
        next.delete(draftKey);
        return next;
      });
    }
  }

  async function handleCopyScript(checkId: string, script: string) {
    try {
      await navigator.clipboard.writeText(script);
      setCopiedScriptCheckId(checkId);
      setTimeout(() => {
        setCopiedScriptCheckId((cur) => (cur === checkId ? undefined : cur));
      }, 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  }

  async function handleSaveEdit(event: FormEvent) {
    event.preventDefault();
    if (evaluatedClaim === undefined || onEditClaim === undefined || isSavingEdit) return;
    const trimmed = editDraft.trim();
    if (trimmed === "") return;
    setIsSavingEdit(true);
    setHeaderError(undefined);
    try {
      await onEditClaim(evaluatedClaim.claim.id, trimmed);
      setIsEditing(false);
    } catch (err) {
      setHeaderError((err as Error).message);
    } finally {
      setIsSavingEdit(false);
    }
  }

  async function handleSubmitDismiss(event: FormEvent) {
    event.preventDefault();
    if (evaluatedClaim === undefined || onDismissClaim === undefined || isSubmittingDismiss) return;
    setIsSubmittingDismiss(true);
    setHeaderError(undefined);
    try {
      await onDismissClaim(
        evaluatedClaim.claim.id,
        dismissReason.trim() !== "" ? dismissReason.trim() : undefined,
      );
      setIsDismissing(false);
      setDismissReason("");
    } catch (err) {
      setHeaderError((err as Error).message);
    } finally {
      setIsSubmittingDismiss(false);
    }
  }

  async function handleUpdateRelatedFindingIds(nextIds: string[]) {
    if (
      readOnly ||
      evaluatedClaim === undefined ||
      onUpdateRelatedFindings === undefined ||
      isUpdatingRelatedFindings
    ) {
      return;
    }
    setIsUpdatingRelatedFindings(true);
    setHeaderError(undefined);
    try {
      await onUpdateRelatedFindings(evaluatedClaim.claim.id, nextIds);
    } catch (err) {
      setHeaderError((err as Error).message);
    } finally {
      setIsUpdatingRelatedFindings(false);
    }
  }

  const plannedTests: readonly PlannedTest[] = evaluatedClaim?.claim.plannedTests ?? [];

  function toPlannedTestPayload(
    items: readonly PlannedTest[],
  ): Array<{ id?: string; text: string; role?: PlannedTestRole }> {
    return items.map((item) => ({
      id: item.id,
      text: item.text,
      ...(item.role !== undefined ? { role: item.role } : {}),
    }));
  }

  async function handleAddPlannedTest(event: FormEvent) {
    event.preventDefault();
    if (
      readOnly ||
      evaluatedClaim === undefined ||
      onUpdatePlannedTests === undefined ||
      isSavingPlannedTests
    ) {
      return;
    }
    const trimmed = newPlannedTestDraft.trim();
    if (trimmed === "") return;
    setIsSavingPlannedTests(true);
    setPlannedTestsError(undefined);
    try {
      // Omit role on user-added tests so the worker infers it automatically.
      const next = [...toPlannedTestPayload(plannedTests), { text: trimmed }];
      await onUpdatePlannedTests(evaluatedClaim.claim.id, next);
      setNewPlannedTestDraft("");
    } catch (err) {
      setPlannedTestsError((err as Error).message);
    } finally {
      setIsSavingPlannedTests(false);
    }
  }

  async function handleSavePlannedTestEdit(event: FormEvent) {
    event.preventDefault();
    if (
      readOnly ||
      evaluatedClaim === undefined ||
      onUpdatePlannedTests === undefined ||
      editingPlannedTestId === undefined ||
      isSavingPlannedTests
    ) {
      return;
    }
    const trimmed = editingPlannedTestDraft.trim();
    if (trimmed === "") {
      setPlannedTestsError("Planned test cannot be empty.");
      return;
    }
    setIsSavingPlannedTests(true);
    setPlannedTestsError(undefined);
    try {
      // Preserve any existing internal role metadata behind the scenes when saving text edits.
      const next = plannedTests.map((item) =>
        item.id === editingPlannedTestId
          ? { id: item.id, text: trimmed, ...(item.role !== undefined ? { role: item.role } : {}) }
          : { id: item.id, text: item.text, ...(item.role !== undefined ? { role: item.role } : {}) },
      );
      await onUpdatePlannedTests(evaluatedClaim.claim.id, next);
      setEditingPlannedTestId(undefined);
      setEditingPlannedTestDraft("");
    } catch (err) {
      setPlannedTestsError((err as Error).message);
    } finally {
      setIsSavingPlannedTests(false);
    }
  }

  async function handleRemovePlannedTest(testId: string) {
    if (
      readOnly ||
      evaluatedClaim === undefined ||
      onUpdatePlannedTests === undefined ||
      isSavingPlannedTests
    ) {
      return;
    }
    setIsSavingPlannedTests(true);
    setPlannedTestsError(undefined);
    try {
      const next = toPlannedTestPayload(plannedTests.filter((item) => item.id !== testId));
      await onUpdatePlannedTests(evaluatedClaim.claim.id, next);
      if (editingPlannedTestId === testId) {
        setEditingPlannedTestId(undefined);
      }
    } catch (err) {
      setPlannedTestsError((err as Error).message);
    } finally {
      setIsSavingPlannedTests(false);
    }
  }

  async function handleRunPlannedTestsClick() {
    if (evaluatedClaim === undefined || isRunningPlannedTests || isRunning) return;
    const runner = onRunPlannedTests ?? onTestClaim;
    if (runner === undefined) return;
    setIsRunningPlannedTests(true);
    setPlannedTestsError(undefined);
    try {
      await runner(evaluatedClaim.claim.id);
    } catch (err) {
      setPlannedTestsError((err as Error).message);
    } finally {
      setIsRunningPlannedTests(false);
    }
  }

  async function handlePlanTestsClick() {
    if (evaluatedClaim === undefined || onPlanTests === undefined || isPlanningTests || isRunning) return;
    setIsPlanningTests(true);
    setPlannedTestsError(undefined);
    try {
      await onPlanTests(evaluatedClaim.claim.id);
    } catch (err) {
      setPlannedTestsError((err as Error).message);
    } finally {
      setIsPlanningTests(false);
    }
  }

  function findFetchedMetaForCheck(check: Check): FetchedSourceRecord | undefined {
    if (check.passage !== undefined) {
      const hit = fetchedByRelPath.get(check.passage.sourceFile);
      if (hit !== undefined) return hit;
    }
    for (const input of check.declaredInputs) {
      const hit = fetchedByRelPath.get(input);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }

  const resolveDrawerText = (text: string): string =>
    resolveTextWithLiveValues(scrubLiveMarkers(text), evaluated.project.checks, {
      checkFreshness: evaluated.checkFreshness,
    });

  const activeLinkedChecksForWordingConfirm = useMemo(() => {
    if (evaluatedClaim === undefined || evaluatedClaim.needsWordingConfirmation !== true) return [];
    const supersededIds = getClaimSupersededCheckIds(
      evaluatedClaim,
      evaluated.project.checks,
      evaluated.checkFreshness,
    );
    const seenIds = new Set<string>();
    const items: Array<{ id: string; title: string; verdictLabel: string }> = [];
    for (const link of evaluatedClaim.claim.evidence) {
      if (supersededIds.has(link.checkId) || seenIds.has(link.checkId)) continue;
      const check = evaluated.project.checks[link.checkId];
      if (check === undefined) continue;
      seenIds.add(link.checkId);
      const effectiveVerdict = computeEffectiveVerdict(
        check,
        link,
        evaluatedClaim.claim,
        evaluated.project.claims,
      );
      const isStale =
        effectiveVerdict === "stale" || evaluated.checkFreshness[check.id]?.isStale === true;
      const verdictLabel = isStale ? "stale" : effectiveVerdict;
      const cleanTitle = resolveTextWithLiveValues(
        scrubLiveMarkers(check.title || check.id),
        evaluated.project.checks,
        { checkFreshness: evaluated.checkFreshness },
      );
      items.push({ id: check.id, title: cleanTitle, verdictLabel });
    }
    return items;
  }, [evaluatedClaim, evaluated.project.checks, evaluated.project.claims, evaluated.checkFreshness]);

  const claimOutcomeTone: StatusDotTone | undefined =
    claimRawTone !== undefined ? mapPlainOutcomeToDotTone(claimRawTone) : undefined;
  const claimOutcomeLabel =
    evaluatedClaim !== undefined
      ? formatPlainOutcomeLabel(evaluatedClaim, evaluated.project.checks, evaluated.checkFreshness)
      : undefined;
  const claimEvidenceSource =
    evaluatedClaim !== undefined
      ? formatEvidenceSourceLabel(evaluatedClaim, evaluated.project.checks)
      : undefined;
  const cleanedClaimEvidenceSource =
    claimEvidenceSource === "Data check" ? undefined : claimEvidenceSource;
  const claimTestSummary =
    evaluatedClaim !== undefined
      ? formatFindingTestSummary(evaluatedClaim, evaluated.project.checks)
      : undefined;
  const claimHeaderSuffix = claimTestSummary ?? cleanedClaimEvidenceSource;
  const claimNeedsData =
    evaluatedClaim !== undefined && claimRawTone === "needs-data"
      ? getEffectiveNeedsData(evaluatedClaim, evaluated.project.checks)
      : undefined;
  const hasDataCheck = linkedChecks.some(({ check }) => check.kind === "data");
  const hasFreshMeasuredPrimaryCheck =
    evaluatedClaim !== undefined &&
    claimHasFreshMeasuredPrimaryCheck(
      evaluatedClaim,
      evaluated.project.checks,
      evaluated.checkFreshness,
    );
  const canStressTestFinding =
    evaluatedClaim !== undefined &&
    !isRetired &&
    !isHypothesis &&
    hasDataCheck &&
    (claimRawTone === "held" ||
      claimRawTone === "fragile" ||
      (claimRawTone === "stale" && hasFreshMeasuredPrimaryCheck));
  const showDisabledStressTestHint =
    evaluatedClaim !== undefined &&
    !isRetired &&
    !isHypothesis &&
    hasDataCheck &&
    claimRawTone === "stale" &&
    !hasFreshMeasuredPrimaryCheck;
  const canPlanHypothesis =
    evaluatedClaim !== undefined &&
    !isRetired &&
    isHypothesis &&
    claimRawTone !== "needs-data" &&
    plannedTests.length === 0 &&
    onPlanTests !== undefined;
  const canRunHypothesis =
    evaluatedClaim !== undefined &&
    !isRetired &&
    isHypothesis &&
    claimRawTone !== "needs-data" &&
    (plannedTests.length > 0 || onPlanTests === undefined) &&
    onTestClaim !== undefined;
  const showPlannedTestsBlock =
    evaluatedClaim !== undefined &&
    (isHypothesis || plannedTests.length > 0 || showPlannedTestsForFinding);
  const hasNavArrows = navIndex !== undefined && navTotal !== undefined && navTotal > 1;

  return (
    <section
      className={hasNavArrows ? "v2-detail-page v2-detail-shell" : "v2-detail-page"}
      aria-label="Evidence inspector"
    >
      {hasNavArrows && (
        <div className="v2-detail-side-col v2-detail-side-col--left">
          <button
            type="button"
            className="v2-detail-side-arrow"
            disabled={onPrevClaim === undefined || navIndex <= 0}
            onClick={onPrevClaim}
            aria-label="Previous"
            title="Previous (←)"
          >
            <ChevronLeft size={28} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
      )}

      <div className="v2-detail-content">
      <div className="v2-detail-topbar">
        <button
          type="button"
          className="v2-btn v2-btn--secondary v2-detail-back-btn"
          onClick={onClose}
          title="Back (Esc)"
        >
          <ArrowLeft size={15} strokeWidth={2.1} aria-hidden="true" />
          <span>Back</span>
        </button>

        {navIndex !== undefined && navTotal !== undefined && navTotal > 0 && (
          <div className="v2-detail-nav" aria-label="Navigate items">
            <span className="v2-detail-nav-counter">
              {navIndex + 1} of {navTotal}
            </span>
            {navTotal > 1 && (
              <div className="v2-detail-nav-arrows">
                <button
                  type="button"
                  className="v2-detail-nav-btn"
                  disabled={onPrevClaim === undefined || navIndex <= 0}
                  onClick={onPrevClaim}
                  aria-label="Previous"
                  title="Previous (←)"
                >
                  <ChevronLeft size={18} strokeWidth={2} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="v2-detail-nav-btn"
                  disabled={onNextClaim === undefined || navIndex >= navTotal - 1}
                  onClick={onNextClaim}
                  aria-label="Next"
                  title="Next (→)"
                >
                  <ChevronRight size={18} strokeWidth={2} aria-hidden="true" />
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      <header className="v2-detail-header v2-detail-section v2-detail-section--claim">
        {evaluatedClaim !== undefined ? (
          <>
            <div className="v2-detail-header-meta">
              <div className="v2-detail-status-cluster">
                {claimOutcomeTone !== undefined && claimOutcomeLabel !== undefined && (
                  <span className={`v2-status-dot-row v2-status-dot-row--${claimOutcomeTone}`}>
                    <span className="v2-status-dot" aria-hidden="true" />
                    <span className="v2-status-dot-label">{claimOutcomeLabel}</span>
                    {claimHeaderSuffix !== undefined && (
                      <span className="v2-status-dot-suffix">· {claimHeaderSuffix}</span>
                    )}
                  </span>
                )}
                {isPinned && <span className="v2-detail-pinned-label">Pinned</span>}
              </div>

              {isRetired &&
                classifyRetiredKind(evaluatedClaim.claim, evaluatedClaim.predicates) === "dismissed" &&
                onRestoreClaim !== undefined && (
                  <div className="v2-row-actions">
                    <button
                      type="button"
                      className="v2-row-action-btn v2-row-action-btn--primary-inline"
                      disabled={readOnly || headerBusyAction !== undefined}
                      onClick={async () => {
                        setHeaderBusyAction("restore");
                        setHeaderError(undefined);
                        try {
                          await onRestoreClaim(evaluatedClaim.claim.id);
                        } catch (err) {
                          setHeaderError((err as Error).message);
                        } finally {
                          setHeaderBusyAction(undefined);
                        }
                      }}
                    >
                      {headerBusyAction === "restore" ? "Restoring…" : "Restore"}
                    </button>
                  </div>
                )}

              {!isRetired && (
                <div className="v2-row-actions">
                  {canPlanHypothesis && (
                    <button
                      type="button"
                      className="v2-row-action-btn v2-row-action-btn--primary-inline"
                      disabled={readOnly || headerBusyAction !== undefined || isRunning}
                      onClick={async () => {
                        setHeaderBusyAction("plan");
                        setHeaderError(undefined);
                        try {
                          await onPlanTests!(evaluatedClaim.claim.id);
                        } catch (err) {
                          setHeaderError((err as Error).message);
                        } finally {
                          setHeaderBusyAction(undefined);
                        }
                      }}
                    >
                      {headerBusyAction === "plan" ? "Planning…" : "Plan tests"}
                    </button>
                  )}

                  {canRunHypothesis && (
                    <button
                      type="button"
                      className="v2-row-action-btn v2-row-action-btn--primary-inline"
                      disabled={readOnly || headerBusyAction !== undefined || isRunning}
                      onClick={async () => {
                        setHeaderBusyAction("test");
                        setHeaderError(undefined);
                        try {
                          await onTestClaim!(evaluatedClaim.claim.id);
                        } catch (err) {
                          setHeaderError((err as Error).message);
                        } finally {
                          setHeaderBusyAction(undefined);
                        }
                      }}
                    >
                      {headerBusyAction === "test" ? "Running…" : "Run"}
                    </button>
                  )}

                  {canStressTestFinding && onChallengeClaim !== undefined && (
                    <div className="v2-hover-explain-anchor">
                      <button
                        type="button"
                        className="v2-row-action-btn v2-row-action-btn--primary-inline"
                        disabled={readOnly || headerBusyAction !== undefined}
                        onClick={async () => {
                          setHeaderBusyAction("challenge");
                          setHeaderError(undefined);
                          try {
                            await onChallengeClaim(evaluatedClaim.claim.id);
                          } catch (err) {
                            setHeaderError((err as Error).message);
                          } finally {
                            setHeaderBusyAction(undefined);
                          }
                        }}
                      >
                        {headerBusyAction === "challenge" ? "Stress-testing…" : "Stress-test"}
                      </button>
                      <div className="v2-hover-explain v2-hover-explain--right v2-hover-explain--compact" role="tooltip">
                        <p className="v2-hover-explain-body">
                          Checks whether this finding holds under subgroups, confounders, or controls.
                        </p>
                      </div>
                    </div>
                  )}

                  {showDisabledStressTestHint && onChallengeClaim !== undefined && (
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

                  {onPinClaim !== undefined && (
                    <button
                      type="button"
                      className={isPinned ? "v2-row-action-btn v2-row-action-btn--pinned" : "v2-row-action-btn"}
                      disabled={readOnly || headerBusyAction !== undefined}
                      onClick={async () => {
                        setHeaderBusyAction("pin");
                        setHeaderError(undefined);
                        try {
                          await onPinClaim(evaluatedClaim.claim.id, !isPinned);
                        } catch (err) {
                          setHeaderError((err as Error).message);
                        } finally {
                          setHeaderBusyAction(undefined);
                        }
                      }}
                    >
                      {isPinned ? "Unpin" : "Pin"}
                    </button>
                  )}

                  {onEditClaim !== undefined && (
                    <button
                      type="button"
                      className="v2-row-action-btn"
                      disabled={readOnly}
                      onClick={() => {
                        setEditDraft(evaluatedClaim.claim.text);
                        setIsEditing((open) => !open);
                        setIsDismissing(false);
                      }}
                    >
                      Edit
                    </button>
                  )}

                  {onDismissClaim !== undefined && (
                    <button
                      type="button"
                      className="v2-row-action-btn v2-row-action-btn--danger"
                      disabled={readOnly}
                      onClick={() => {
                        setIsDismissing((open) => !open);
                        setIsEditing(false);
                      }}
                    >
                      Dismiss
                    </button>
                  )}
                </div>
              )}
            </div>

            {isEditing ? (
              <form className="v2-detail-inline-form" onSubmit={(event) => void handleSaveEdit(event)}>
                <textarea
                  className="v2-textarea"
                  value={editDraft}
                  onChange={(event) => setEditDraft(event.target.value)}
                  rows={3}
                  aria-label="Edit finding statement"
                  autoFocus
                />
                <div className="v2-detail-inline-actions">
                  <button
                    type="submit"
                    className="v2-btn v2-btn--primary v2-btn--xs"
                    disabled={isSavingEdit || editDraft.trim() === ""}
                  >
                    {isSavingEdit ? "Saving…" : "Save"}
                  </button>
                  <button
                    type="button"
                    className="v2-btn v2-btn--ghost v2-btn--xs"
                    disabled={isSavingEdit}
                    onClick={() => setIsEditing(false)}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            ) : (
              <h1 className="v2-detail-statement">
                {renderDetailStatement(
                  evaluatedClaim,
                  evaluated.project.checks,
                  evaluated.checkFreshness,
                  scrollToCheckParams,
                )}
              </h1>
            )}

            {!isRetired &&
              evaluatedClaim.needsWordingConfirmation === true &&
              onConfirmClaimWording !== undefined && (
                <div className="v2-wording-confirm-banner" role="note">
                  <div className="v2-wording-confirm-text">
                    <span>
                      Wording was edited after checks ran. Confirm that this exact wording matches the current checks below.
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
                    {(isEditing || isSavingEdit) && (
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
                    disabled={readOnly || headerBusyAction !== undefined || isEditing || isSavingEdit}
                    title={isEditing || isSavingEdit ? "Save your wording edit first" : undefined}
                    onClick={async () => {
                      setHeaderBusyAction("confirm-wording");
                      setHeaderError(undefined);
                      try {
                        await onConfirmClaimWording(evaluatedClaim.claim.id);
                      } catch (err) {
                        setHeaderError((err as Error).message);
                      } finally {
                        setHeaderBusyAction(undefined);
                      }
                    }}
                  >
                    {headerBusyAction === "confirm-wording" ? "Confirming…" : "Confirm matches checks"}
                  </button>
                </div>
              )}

            {claimNeedsData !== undefined ? (
              <div className="v2-needs-data-callout" role="note">
                <HelpCircle size={13} strokeWidth={2.1} aria-hidden="true" />
                <span className="v2-needs-data-text">
                  <strong>Needs data:</strong> {resolveDrawerText(claimNeedsData)}
                </span>
                {onOpenSourcesForData !== undefined && (
                  <button
                    type="button"
                    className="v2-needs-data-link"
                    onClick={() => onOpenSourcesForData(evaluatedClaim.claim.id)}
                  >
                    Add data
                  </button>
                )}
              </div>
            ) : claimRawTone === "fragile" ||
              claimRawTone === "ruled-out" ||
              claimRawTone === "stale" ||
              claimRawTone === "papers-disagree" ||
              claimRawTone === "retired" ||
              claimHasReplicationGapExplanation(
                evaluatedClaim,
                evaluated.project.checks,
                evaluated.checkFreshness,
              ) ? (
              <p className="v2-detail-why">
                {formatClaimWhySentence(
                  evaluatedClaim,
                  evaluated.project.checks,
                  evaluated.checkFreshness,
                  evaluated.project.claims,
                )}
              </p>
            ) : null}

            {isDismissing && (
              <form
                className="v2-dismiss-inline-form"
                onSubmit={(event) => void handleSubmitDismiss(event)}
              >
                <input
                  type="text"
                  className="v2-input v2-input--sm"
                  value={dismissReason}
                  onChange={(event) => setDismissReason(event.target.value)}
                  placeholder="Optional reason for dismissing…"
                  aria-label="Reason for dismissing"
                  autoFocus
                />
                <button
                  type="submit"
                  className="v2-btn v2-btn--danger v2-btn--xs"
                  disabled={isSubmittingDismiss}
                >
                  {isSubmittingDismiss ? "Dismissing…" : "Confirm dismiss"}
                </button>
                <button
                  type="button"
                  className="v2-btn v2-btn--ghost v2-btn--xs"
                  onClick={() => setIsDismissing(false)}
                >
                  Cancel
                </button>
              </form>
            )}

            {isHypothesis &&
              (linkedFindings.length > 0 ||
                (!isRetired && onUpdateRelatedFindings !== undefined && linkableFindings.length > 0)) && (
                <div className="v2-related-findings-bar" aria-label="Related findings">
                  <span className="v2-related-findings-label">Related findings</span>
                  <div className="v2-related-findings-chips">
                    {linkedFindings.map((finding) => {
                      const label = truncatePlainText(
                        formatClaimProsePlain(finding, evaluated.project.checks, evaluated.checkFreshness),
                        68,
                      );
                      return (
                        <span key={finding.claim.id} className="v2-related-finding-chip">
                          <button
                            type="button"
                            className="v2-related-finding-link"
                            title={formatClaimProsePlain(
                              finding,
                              evaluated.project.checks,
                              evaluated.checkFreshness,
                            )}
                            onClick={() => onSelectClaim?.(finding.claim.id)}
                          >
                            {label}
                          </button>
                          {!isRetired && onUpdateRelatedFindings !== undefined && (
                            <button
                              type="button"
                              className="v2-related-finding-unlink"
                              disabled={readOnly || isUpdatingRelatedFindings}
                              aria-label={`Unlink finding: ${label}`}
                              title="Unlink finding"
                              onClick={() => {
                                const nextIds = linkedFindings
                                  .map((item) => item.claim.id)
                                  .filter((id) => id !== finding.claim.id);
                                void handleUpdateRelatedFindingIds(nextIds);
                              }}
                            >
                              <X size={12} strokeWidth={2} aria-hidden="true" />
                            </button>
                          )}
                        </span>
                      );
                    })}
                    {!isRetired &&
                      onUpdateRelatedFindings !== undefined &&
                      linkableFindings.length > 0 && (
                        <select
                          className="v2-select v2-related-finding-select"
                          aria-label="Link finding"
                          value=""
                          disabled={readOnly || isUpdatingRelatedFindings}
                          onChange={(event) => {
                            const selectedId = event.target.value;
                            if (selectedId === "") return;
                            const nextIds = [
                              ...linkedFindings.map((item) => item.claim.id),
                              selectedId,
                            ];
                            void handleUpdateRelatedFindingIds(nextIds);
                          }}
                        >
                          <option value="">+ Link finding</option>
                          {linkableFindings.map((finding) => (
                            <option key={finding.claim.id} value={finding.claim.id}>
                              {truncatePlainText(
                                formatClaimProsePlain(
                                  finding,
                                  evaluated.project.checks,
                                  evaluated.checkFreshness,
                                ),
                                72,
                              )}
                            </option>
                          ))}
                        </select>
                      )}
                  </div>
                </div>
              )}

            {headerError !== undefined && <p className="v2-inline-error">{headerError}</p>}
          </>
        ) : (
          <h1 className="v2-detail-statement">
            {linkedChecks[0] !== undefined ? resolveDrawerText(linkedChecks[0].check.title) : "Evidence"}
          </h1>
        )}
      </header>

      {openPdfError !== undefined && <p className="v2-inline-error">{openPdfError}</p>}

      <section className="v2-detail-section v2-detail-section--evidence" aria-label="Tests">
        <div className="v2-detail-section-head">
          <h2 className="v2-detail-section-heading">
            Tests <span className="v2-detail-section-count">({linkedChecks.length})</span>
          </h2>
          {evaluatedClaim !== undefined &&
            !isRetired &&
            !readOnly &&
            onUpdatePlannedTests !== undefined &&
            !showPlannedTestsBlock && (
              <button
                type="button"
                className="v2-row-action-btn"
                onClick={() => setShowPlannedTestsForFinding(true)}
              >
                + Add test
              </button>
            )}
        </div>

        {linkedChecks.length === 0 ? (
          !showPlannedTestsBlock && (
            <div className="v2-detail-empty">
              <p className="v2-empty-title">No tests completed yet</p>
              <p className="v2-empty-subtitle">No completed tests are attached yet.</p>
            </div>
          )
        ) : (
          <div className="v2-detail-checks-stack">
            {linkedChecks.map(({ check, link }) => {
              const isPassageCheck = check.kind === "passage";
              const checkDetail = detailsByCheckId[check.id];
              const checkFreshness = evaluated.checkFreshness[check.id];
              const isStale = checkFreshness?.isStale === true || check.verdict === "stale";
              const effVerdict = computeEffectiveVerdict(
                check,
                link,
                evaluatedClaim?.claim,
                evaluated.project.claims,
              );
              const verdictDisplay = formatEffectiveVerdictDisplay(effVerdict, isStale);
              const rawRoleLabel = formatEvidenceRoleLabel(link.role).trim();
              const roleLabel = isPassageCheck
                ? "Paper excerpt"
                : link.role === "primary"
                  ? ""
                  : rawRoleLabel;
              const showVerdictDot = isStale || effVerdict !== "supports";

              const resolvedTitle = resolveDrawerText(check.title);
              const resolvedSummary = resolveDrawerText(check.summary);
              const passageSurroundingContext = check.passage?.surroundingContext?.trim() ?? "";
              const showPassageSurroundingContext =
                passageSurroundingContext !== "" &&
                passageSurroundingContext.replace(/\s+/g, " ") !==
                  (check.passage?.quote.replace(/\s+/g, " ").trim() ?? "");
              const rawPassageInconclusiveReason = check.passage?.inconclusiveReason?.trim() ?? "";
              const passageInconclusiveReason =
                rawPassageInconclusiveReason !== ""
                  ? resolveDrawerText(rawPassageInconclusiveReason)
                  : (check.verdict === "inconclusive" || effVerdict === "inconclusive") && resolvedSummary !== ""
                    ? resolvedSummary
                    : "";
              const staleReasonsPlain = checkFreshness?.isStale
                ? formatStaleReasonsPlain(checkFreshness.reasons, evaluated.project.checks)
                : [];

              const fetchedMeta = findFetchedMetaForCheck(check);
              const safeFetchedUrl = isSafeHttpUrl(fetchedMeta?.finalUrl)
                ? fetchedMeta.finalUrl
                : isSafeHttpUrl(fetchedMeta?.requestedUrl)
                  ? fetchedMeta.requestedUrl
                  : undefined;

              const figureUrl = checkDetail?.figureUrl ?? figureByCheckId.get(check.id)?.figureUrl;
              const activeResult = checkDetail?.result ?? check.result;
              const metricEntries =
                activeResult !== undefined ? Object.entries(activeResult.metrics) : [];
              const draftKey = makeCheckDraftKey(projectId, check.id);
              const loadedParamDrafts = buildParamDrafts(checkDetail?.params);
              const isDirty = dirtyDraftsByKey.has(draftKey);
              const paramDrafts = isDirty ? dirtyDraftsByKey.get(draftKey)! : loadedParamDrafts;
              const paramEntries = Object.entries(paramDrafts);
              const isRerunning = rerunningKeys.has(draftKey);
              const paramError = paramErrorByCheckId[check.id];
              const detailError = detailErrorByCheckId[check.id];
              const isLoadingThisCheck = loadingCheckIds.has(check.id) && checkDetail === undefined;
              const rerunFeedback = hasOwn(rerunFeedbackByCheckId, check.id)
                ? rerunFeedbackByCheckId[check.id]
                : undefined;
              const defaultCodeOpen = initialTab === "code" && initialCheckId === check.id;
              const sampleCount = check.dataUnit.unitIds.length;

              return (
                <article
                  key={check.id}
                  id={`v2-check-${check.id}`}
                  className={
                    isPassageCheck
                      ? "v2-detail-check-section v2-detail-check-section--passage"
                      : "v2-detail-check-section v2-detail-check-section--data"
                  }
                >
                  <div className="v2-detail-check-header">
                    {showVerdictDot && (
                      <>
                        <span className={`v2-status-dot-row v2-status-dot-row--${verdictDisplay.tone}`}>
                          <span className="v2-status-dot" aria-hidden="true" />
                          <span className="v2-status-dot-label">{verdictDisplay.label}</span>
                        </span>
                        <span className="v2-detail-sep" aria-hidden="true">·</span>
                      </>
                    )}

                    {roleLabel !== "" && (
                      <>
                        <span className="v2-detail-check-role">{roleLabel}</span>
                        <span className="v2-detail-sep" aria-hidden="true">·</span>
                      </>
                    )}

                    <h3 className="v2-detail-check-title">{resolvedTitle}</h3>

                    {safeFetchedUrl !== undefined && (
                      <span className="v2-detail-check-meta">
                        <a
                          href={safeFetchedUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="v2-detail-source-link"
                          title={safeFetchedUrl}
                          onClick={(event) => {
                            event.preventDefault();
                            openExternalUrlSafely(safeFetchedUrl);
                          }}
                        >
                          <span>{fetchedMeta?.host ?? "Online source"}</span>
                          <ExternalLink size={11} strokeWidth={2} aria-hidden="true" />
                        </a>
                      </span>
                    )}
                  </div>

                  {!isPassageCheck && figureUrl !== undefined && (
                    <button
                      type="button"
                      className="v2-detail-figure-btn"
                      onClick={() => onOpenFigureLightbox?.(check.id)}
                      aria-label={`View ${resolvedTitle} full screen`}
                    >
                      <img src={figureUrl} alt={resolvedTitle} className="v2-figure-img" />
                      <span className="v2-detail-figure-hint" aria-hidden="true">
                        Click to view full screen
                      </span>
                    </button>
                  )}

                  {!isPassageCheck && resolvedSummary !== "" && (
                    <p className="v2-detail-check-summary">{resolvedSummary}</p>
                  )}

                  {staleReasonsPlain.length > 0 && (
                    <ul className="v2-stale-reasons">
                      {staleReasonsPlain.map((reason, idx) => (
                        <li key={idx}>{reason}</li>
                      ))}
                    </ul>
                  )}

                  {check.passage !== undefined && (
                    <div className="v2-passage-box">
                      <blockquote className="v2-passage-quote">“{check.passage.quote}”</blockquote>
                      {showPassageSurroundingContext && (
                        <div
                          className="v2-passage-context"
                          style={{
                            padding: "8px 10px",
                            borderRadius: "var(--radius-sm)",
                            border: "1px solid var(--border)",
                            background: "var(--surface-elevated)",
                            fontSize: "12.5px",
                            lineHeight: 1.5,
                            color: "var(--muted)",
                          }}
                        >
                          <div
                            className="v2-passage-context-label"
                            style={{
                              fontSize: "11px",
                              fontWeight: 600,
                              letterSpacing: "0.02em",
                              marginBottom: "4px",
                              color: "var(--muted)",
                            }}
                          >
                            Surrounding context on p. {check.passage.page}
                          </div>
                          <p
                            className="v2-passage-context-text"
                            style={{ margin: 0, color: "var(--text)" }}
                          >
                            {passageSurroundingContext}
                          </p>
                        </div>
                      )}
                      {passageInconclusiveReason !== "" && (
                        <div
                          className="v2-passage-inconclusive-reason"
                          role="note"
                          style={{
                            display: "flex",
                            alignItems: "flex-start",
                            gap: "6px",
                            padding: "8px 10px",
                            borderRadius: "var(--radius-sm)",
                            background: "var(--warning-soft)",
                            color: "var(--warning-text)",
                            fontSize: "12.5px",
                            lineHeight: 1.45,
                          }}
                        >
                          <AlertTriangle
                            size={13}
                            strokeWidth={2.2}
                            aria-hidden="true"
                            style={{ flexShrink: 0, marginTop: "2px" }}
                          />
                          <span>
                            <strong>Marked inconclusive:</strong> {passageInconclusiveReason}
                          </span>
                        </div>
                      )}
                      <div className="v2-passage-footer">
                        <span className="v2-passage-source" title={check.passage.sourceFile}>
                          {check.passage.sourceFile} · p.{check.passage.page}
                          {check.passage.figureOrTable !== undefined
                            ? ` (${check.passage.figureOrTable})`
                            : ""}
                        </span>
                        <button
                          type="button"
                          className="v2-row-action-btn"
                          onClick={() => void handleOpenPdf(check.passage!.sourceFile, check.passage!.page)}
                        >
                          <ExternalLink size={12} strokeWidth={2} aria-hidden="true" />
                          <span>Open page {check.passage.page}</span>
                        </button>
                      </div>
                    </div>
                  )}

                  {!isPassageCheck && activeResult?.table !== undefined && (
                  <div className="v2-detail-subsection">
                    <div className="v2-drawer-block-head">
                      <h3 className="v2-detail-subsection-title">
                        <Database size={12.5} strokeWidth={2} aria-hidden="true" />
                        <span>Result table</span>
                      </h3>
                      <span className="v2-drawer-block-hint">
                        key: <code>{activeResult.table.keyColumn}</code> · {activeResult.table.rows.length} rows
                      </span>
                    </div>
                    <div className="v2-table-scroll">
                      <table className="v2-data-table">
                        <thead>
                          <tr>
                            {activeResult.table.columns.map((col) => (
                              <th key={col}>{col}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {activeResult.table.rows.map((row, rowIdx) => (
                            <tr key={rowIdx}>
                              {activeResult.table!.columns.map((col) => {
                                const cell = row[col];
                                return (
                                  <td key={col}>
                                    {cell === null || cell === undefined ? "—" : String(cell)}
                                  </td>
                                );
                              })}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {check.kind === "data" && (paramEntries.length > 0 || isLoadingThisCheck || isStale || paramError !== undefined) && (
                  <div
                    id={`v2-check-${check.id}-params`}
                    className="v2-detail-subsection v2-detail-params-section"
                  >
                    <div className="v2-drawer-block-head">
                      <h3 className="v2-detail-subsection-title">Parameters</h3>
                      {isDirty && (
                        <button
                          type="button"
                          className="v2-row-action-btn"
                          onClick={() => {
                            setDirtyDraftsByKey((current) => {
                              if (!current.has(draftKey)) return current;
                              const next = new Map(current);
                              next.delete(draftKey);
                              return next;
                            });
                            setParamErrorByCheckId((prev) => {
                              if (!(check.id in prev)) return prev;
                              const next = { ...prev };
                              delete next[check.id];
                              return next;
                            });
                          }}
                          title="Reset parameter edits"
                        >
                          <RotateCcw size={12} strokeWidth={2} aria-hidden="true" />
                          <span>Reset</span>
                        </button>
                      )}
                    </div>

                    {isLoadingThisCheck ? (
                      <div className="v2-detail-inline-loading">
                        <Loader2 size={13} className="v2-spin" aria-hidden="true" />
                        <span>Loading parameters…</span>
                      </div>
                    ) : (
                      <>
                        <div className="v2-params-form">
                          {paramEntries.map(([key, field]) => {
                            const inputId = `v2-param-${check.id}-${key}`;
                            return (
                              <div key={key} className="v2-param-row">
                                <label className="v2-param-label" htmlFor={inputId}>
                                  <code>{key}</code>
                                </label>
                                {field.kind === "boolean" ? (
                                  <label className="v2-toggle">
                                    <input
                                      id={inputId}
                                      type="checkbox"
                                      checked={Boolean(field.value)}
                                      disabled={readOnly || isRerunning}
                                      onChange={(event) =>
                                        updateParamDraftField(check.id, loadedParamDrafts, key, {
                                          kind: "boolean",
                                          value: event.target.checked,
                                        })
                                      }
                                    />
                                    <span>{Boolean(field.value) ? "true" : "false"}</span>
                                  </label>
                                ) : field.kind === "number" ? (
                                  <input
                                    id={inputId}
                                    type="number"
                                    step="any"
                                    className="v2-input v2-input--sm v2-input--mono"
                                    value={String(field.value)}
                                    disabled={readOnly || isRerunning}
                                    onChange={(event) =>
                                      updateParamDraftField(check.id, loadedParamDrafts, key, {
                                        kind: "number",
                                        value: event.target.value,
                                      })
                                    }
                                  />
                                ) : (
                                  <input
                                    id={inputId}
                                    type="text"
                                    className={
                                      field.kind === "json"
                                        ? "v2-input v2-input--sm v2-input--mono"
                                        : "v2-input v2-input--sm"
                                    }
                                    value={String(field.value)}
                                    disabled={readOnly || isRerunning}
                                    onChange={(event) =>
                                      updateParamDraftField(check.id, loadedParamDrafts, key, {
                                        kind: field.kind,
                                        value: event.target.value,
                                      })
                                    }
                                  />
                                )}
                              </div>
                            );
                          })}
                        </div>

                        {paramError !== undefined && (
                          <div className="v2-rerun-error" role="alert">
                            <div className="v2-rerun-error-head">
                              <AlertTriangle size={13} strokeWidth={2.2} aria-hidden="true" />
                              <span>Parameter rerun failed</span>
                            </div>
                            <p className="v2-rerun-error-msg">{paramError.message}</p>
                            <p className="v2-rerun-error-note">
                              Your previous verified results, metrics, figure, and saved parameters were kept intact.
                            </p>
                            {paramError.detail !== undefined && (
                              <details className="v2-rerun-error-details">
                                <summary>Diagnostics</summary>
                                <pre className="v2-code-block">
                                  <code>{paramError.detail}</code>
                                </pre>
                              </details>
                            )}
                          </div>
                        )}

                        <div className="v2-detail-params-actions">
                          <button
                            type="button"
                            className="v2-btn v2-btn--primary v2-btn--sm"
                            disabled={readOnly || isRerunning}
                            onClick={() => void handleRerunParams(check, link, paramDrafts, checkDetail?.params)}
                          >
                            {isRerunning ? (
                              <>
                                <Loader2 size={13} className="v2-spin" aria-hidden="true" />
                                <span>Re-running…</span>
                              </>
                            ) : (
                              <>
                                <Play size={12} strokeWidth={2.2} aria-hidden="true" />
                                <span>Rerun</span>
                              </>
                            )}
                          </button>
                        </div>

                        {rerunFeedback !== undefined && (() => {
                          const needsFollowUp =
                            rerunFeedback.isStillStale ||
                            rerunFeedback.staleDependentCheckTitles.length > 0;
                          const feedbackHeading = rerunFeedback.isStillStale
                            ? "Check is still stale — action needed"
                            : rerunFeedback.staleDependentCheckTitles.length > 0
                              ? "Parameters updated — dependent stress tests are stale"
                              : "Rerun complete — updated live";
                          return (
                            <div
                              className="v2-rerun-diff"
                              role="status"
                              style={
                                needsFollowUp
                                  ? {
                                      background: "var(--warning-soft)",
                                      borderColor:
                                        "color-mix(in srgb, var(--warning-text) 35%, transparent)",
                                    }
                                  : undefined
                              }
                            >
                              <div
                                className="v2-rerun-diff-head"
                                style={needsFollowUp ? { color: "var(--warning-text)" } : undefined}
                              >
                                {needsFollowUp ? (
                                  <AlertTriangle size={13} strokeWidth={2.2} aria-hidden="true" />
                                ) : (
                                  <CheckIcon size={13} strokeWidth={2.2} aria-hidden="true" />
                                )}
                                <span>{feedbackHeading}</span>
                              </div>
                              {rerunFeedback.staleReasons.length > 0 && (
                                <div className="v2-rerun-diff-row">
                                  <span>{rerunFeedback.staleReasons.join(" ")}</span>
                                </div>
                              )}
                              {rerunFeedback.nextStepHint !== undefined && (
                                <div className="v2-rerun-diff-row">
                                  <span>{rerunFeedback.nextStepHint}</span>
                                </div>
                              )}
                              {(() => {
                                if (rerunFeedback.verdictBefore === undefined) return null;
                                const beforeLabel = formatEffectiveVerdictDisplay(
                                  rerunFeedback.verdictBefore,
                                  rerunFeedback.wasStaleBefore,
                                ).label;
                                const afterLabel = formatEffectiveVerdictDisplay(
                                  rerunFeedback.verdictAfter,
                                  rerunFeedback.isStillStale,
                                ).label;
                                if (beforeLabel === afterLabel) return null;
                                return (
                                  <div className="v2-rerun-diff-row">
                                    <span>Verdict:</span>
                                    <span>{beforeLabel}</span>
                                    <ArrowRight size={12} aria-hidden="true" />
                                    <span>{afterLabel}</span>
                                  </div>
                                );
                              })()}
                              {rerunFeedback.diff.statusTransitions.map((tr, idx) => (
                                <div key={idx} className="v2-rerun-diff-row">
                                  <span>
                                    {tr.beforeStatus !== undefined
                                      ? `${formatClaimStatusTransitionLabel(tr.beforeStatus)} → ${
                                          tr.afterStatus !== undefined
                                            ? formatClaimStatusTransitionLabel(tr.afterStatus)
                                            : "Updated"
                                        }`
                                      : tr.afterStatus !== undefined
                                        ? `Added · ${formatClaimStatusTransitionLabel(tr.afterStatus)}`
                                        : "Updated"}
                                  </span>
                                </div>
                              ))}
                              {rerunFeedback.metricChanges.length > 0 ? (
                                <div className="v2-rerun-metric-diffs">
                                  {rerunFeedback.metricChanges.map((change) => (
                                    <div key={change.key} className="v2-rerun-metric-line">
                                      <code>{change.key}</code>
                                      <span className="v2-diff-old">{change.before}</span>
                                      <ArrowRight size={11} aria-hidden="true" />
                                      <span className="v2-diff-new">{change.after}</span>
                                    </div>
                                  ))}
                                </div>
                              ) : !rerunFeedback.isStillStale ? (
                                <p className="v2-drawer-block-hint">All scalar metrics remained unchanged.</p>
                              ) : null}
                            </div>
                          );
                        })()}
                      </>
                    )}
                  </div>
                )}

                {!isPassageCheck && (
                <details className="v2-repro-details" open={defaultCodeOpen ? true : undefined}>
                  <summary className="v2-repro-summary">Code &amp; provenance</summary>
                  <div className="v2-repro-body">
                    {isLoadingThisCheck && (
                      <div className="v2-detail-inline-loading">
                        <Loader2 size={13} className="v2-spin" aria-hidden="true" />
                        <span>Loading code &amp; provenance…</span>
                      </div>
                    )}

                    {detailError !== undefined && <p className="v2-inline-error">{detailError}</p>}

                    {checkDetail?.script !== undefined && (
                      <div className="v2-detail-repro-block">
                        <div className="v2-drawer-block-head">
                          <h4 className="v2-drawer-block-title">{check.scriptPath ?? "script.py"}</h4>
                          <button
                            type="button"
                            className="v2-row-action-btn"
                            onClick={() => void handleCopyScript(check.id, checkDetail.script!)}
                          >
                            {copiedScriptCheckId === check.id ? (
                              <CheckIcon size={12} strokeWidth={2.2} aria-hidden="true" />
                            ) : (
                              <Copy size={12} strokeWidth={2} aria-hidden="true" />
                            )}
                            <span>{copiedScriptCheckId === check.id ? "Copied" : "Copy"}</span>
                          </button>
                        </div>
                        <pre className="v2-code-block">
                          <code>{checkDetail.script}</code>
                        </pre>
                      </div>
                    )}

                    {check.lastRun !== undefined && (
                      <div className="v2-detail-repro-block">
                        <h4 className="v2-drawer-block-title">Execution record</h4>
                        <dl className="v2-kv-list">
                          <div className="v2-kv-row">
                            <dt>Check ID</dt>
                            <dd><code>{check.id}</code></dd>
                          </div>
                          {evaluatedClaim !== undefined && (
                            <div className="v2-kv-row">
                              <dt>Finding ID</dt>
                              <dd><code>{evaluatedClaim.claim.id}</code></dd>
                            </div>
                          )}
                          <div className="v2-kv-row">
                            <dt>Command</dt>
                            <dd>
                              <code>{[check.lastRun.command, ...check.lastRun.args].join(" ")}</code>
                            </dd>
                          </div>
                          <div className="v2-kv-row">
                            <dt>Python</dt>
                            <dd>{check.lastRun.pythonVersion}</dd>
                          </div>
                          {check.lastRun.device !== undefined && (
                            <div className="v2-kv-row">
                              <dt>Device</dt>
                              <dd><code>{check.lastRun.device}</code></dd>
                            </div>
                          )}
                          {((check.environment?.pipPackages?.length ?? 0) > 0 ||
                            (check.environment?.condaPackages?.length ?? 0) > 0) && (
                            <div className="v2-kv-row">
                              <dt>Environment</dt>
                              <dd>
                                <code>
                                  {[
                                    ...(check.environment?.condaPackages ?? []).map((pkg) => `conda:${pkg}`),
                                    ...(check.environment?.pipPackages ?? []),
                                  ].join(", ")}
                                </code>
                              </dd>
                            </div>
                          )}
                          {(check.lastRun.resolvedPackages?.length ?? 0) > 0 && (
                            <div className="v2-kv-row">
                              <dt>Packages</dt>
                              <dd>
                                {check.lastRun.resolvedPackages!.length <= 6 ? (
                                  <code>{check.lastRun.resolvedPackages!.join(", ")}</code>
                                ) : (
                                  <details>
                                    <summary>{check.lastRun.resolvedPackages!.length} installed packages</summary>
                                    <code>{check.lastRun.resolvedPackages!.join(", ")}</code>
                                  </details>
                                )}
                              </dd>
                            </div>
                          )}
                          <div className="v2-kv-row">
                            <dt>Duration</dt>
                            <dd>{check.lastRun.durationMs} ms</dd>
                          </div>
                          <div className="v2-kv-row">
                            <dt>Exit code</dt>
                            <dd>{check.lastRun.exitCode}</dd>
                          </div>
                          <div className="v2-kv-row">
                            <dt>Ran at</dt>
                            <dd>{new Date(check.lastRun.ranAt).toLocaleString()}</dd>
                          </div>
                        </dl>
                      </div>
                    )}

                    {check.lastRun !== undefined && (
                      <div className="v2-detail-repro-block">
                        <h4 className="v2-drawer-block-title">Cryptographic hashes (SHA-256)</h4>
                        <dl className="v2-kv-list">
                          <div className="v2-kv-row">
                            <dt>scriptHash</dt>
                            <dd title={check.lastRun.scriptHash}>
                              <code>{shortHash(check.lastRun.scriptHash)}</code>
                            </dd>
                          </div>
                          <div className="v2-kv-row">
                            <dt>paramsHash</dt>
                            <dd title={check.lastRun.paramsHash}>
                              <code>{shortHash(check.lastRun.paramsHash)}</code>
                            </dd>
                          </div>
                          <div className="v2-kv-row">
                            <dt>resultHash</dt>
                            <dd title={check.lastRun.resultHash}>
                              <code>{shortHash(check.lastRun.resultHash)}</code>
                            </dd>
                          </div>
                          {Object.entries(check.lastRun.inputHashes).map(([fileName, hash]) => (
                            <div key={fileName} className="v2-kv-row">
                              <dt title={fileName}>input: {fileName}</dt>
                              <dd title={hash}>
                                <code>{shortHash(hash)}</code>
                              </dd>
                            </div>
                          ))}
                        </dl>
                      </div>
                    )}

                    {metricEntries.length > 0 && (
                      <div className="v2-detail-repro-block">
                        <h4 className="v2-drawer-block-title">Recorded metrics</h4>
                        <dl className="v2-kv-list">
                          {metricEntries.map(([metricKey, rawVal]) => {
                            const interval = activeResult?.intervals?.[metricKey];
                            const formattedValue =
                              interval !== undefined
                                ? `${String(rawVal)} (${String(interval.low)} to ${String(interval.high)})`
                                : String(rawVal);
                            return (
                              <div key={metricKey} className="v2-kv-row">
                                <dt><code>{metricKey}</code></dt>
                                <dd>{formattedValue}</dd>
                              </div>
                            );
                          })}
                        </dl>
                      </div>
                    )}

                    <div className="v2-detail-repro-block">
                      <h4 className="v2-drawer-block-title">Input files &amp; sampling provenance</h4>
                      <dl className="v2-kv-list">
                        <div className="v2-kv-row">
                          <dt>Inputs</dt>
                          <dd>{check.declaredInputs.join(", ") || "—"}</dd>
                        </div>
                        {check.dataUnit.unitKind !== undefined && (
                          <div className="v2-kv-row">
                            <dt>Unit kind</dt>
                            <dd>{check.dataUnit.unitKind}</dd>
                          </div>
                        )}
                        {check.dataUnit.unitColumn !== undefined && (
                          <div className="v2-kv-row">
                            <dt>Unit column</dt>
                            <dd><code>{check.dataUnit.unitColumn}</code></dd>
                          </div>
                        )}
                        {check.dataUnit.studyId !== undefined && (
                          <div className="v2-kv-row">
                            <dt>Study ID</dt>
                            <dd>{check.dataUnit.studyId}</dd>
                          </div>
                        )}
                        {sampleCount > 0 && (
                          <div className="v2-kv-row">
                            <dt>Observed units</dt>
                            <dd>{sampleCount}</dd>
                          </div>
                        )}
                        {check.dataUnit.cohortIds.length > 0 && (
                          <div className="v2-kv-row">
                            <dt>Cohorts</dt>
                            <dd>{check.dataUnit.cohortIds.join(", ")}</dd>
                          </div>
                        )}
                      </dl>
                    </div>
                  </div>
                </details>
                )}
              </article>
            );
          })}
        </div>
      )}

        {showPlannedTestsBlock && evaluatedClaim !== undefined && (
          <div className="v2-planned-tests-block" aria-label="Planned tests">
            <div className="v2-planned-tests-head">
              <h3 className="v2-planned-tests-heading">
                Planned tests{" "}
                {plannedTests.length > 0 && (
                  <span className="v2-detail-section-count">({plannedTests.length})</span>
                )}
              </h3>
              {!isRetired &&
                plannedTests.length > 0 &&
                (onRunPlannedTests !== undefined || onTestClaim !== undefined) && (
                  <button
                    type="button"
                    className="v2-btn v2-btn--primary v2-btn--xs"
                    disabled={
                      readOnly ||
                      isRunning ||
                      isRunningPlannedTests ||
                      isSavingPlannedTests ||
                      headerBusyAction !== undefined
                    }
                    onClick={() => void handleRunPlannedTestsClick()}
                  >
                    {isRunningPlannedTests ? (
                      <Loader2 size={11} className="v2-spin" aria-hidden="true" />
                    ) : (
                      <Play size={11} strokeWidth={2.2} aria-hidden="true" />
                    )}
                    <span>
                      {plannedTests.length === 1 ? "Run test" : `Run ${plannedTests.length} tests`}
                    </span>
                  </button>
                )}
              {!isRetired && plannedTests.length === 0 && onPlanTests !== undefined && (
                <button
                  type="button"
                  className="v2-btn v2-btn--primary v2-btn--xs"
                  disabled={
                    readOnly ||
                    isRunning ||
                    isPlanningTests ||
                    isSavingPlannedTests ||
                    headerBusyAction !== undefined
                  }
                  onClick={() => void handlePlanTestsClick()}
                >
                  {isPlanningTests && <Loader2 size={11} className="v2-spin" aria-hidden="true" />}
                  <span>{isPlanningTests ? "Planning…" : "Plan tests"}</span>
                </button>
              )}
            </div>

            {plannedTests.length > 0 ? (
              <ul className="v2-planned-tests-list">
                {plannedTests.map((pt) => {
                  const isEditingThis = editingPlannedTestId === pt.id;
                  const resolvedPtText = resolveDrawerText(pt.text);
                  return (
                    <li key={pt.id} className="v2-planned-test-row">
                      {isEditingThis ? (
                        <form
                          className="v2-planned-test-edit-form"
                          onSubmit={(event) => void handleSavePlannedTestEdit(event)}
                        >
                          <input
                            type="text"
                            className="v2-input v2-input--sm v2-planned-test-input"
                            value={editingPlannedTestDraft}
                            disabled={isSavingPlannedTests}
                            onChange={(event) => setEditingPlannedTestDraft(event.target.value)}
                            aria-label="Edit planned test"
                            autoFocus
                          />
                          <button
                            type="submit"
                            className="v2-btn v2-btn--primary v2-btn--xs"
                            disabled={isSavingPlannedTests || editingPlannedTestDraft.trim() === ""}
                          >
                            Save
                          </button>
                          <button
                            type="button"
                            className="v2-btn v2-btn--ghost v2-btn--xs"
                            disabled={isSavingPlannedTests}
                            onClick={() => setEditingPlannedTestId(undefined)}
                          >
                            Cancel
                          </button>
                        </form>
                      ) : (
                        <>
                          {!isRetired && !readOnly && onUpdatePlannedTests !== undefined ? (
                            <button
                              type="button"
                              className="v2-planned-test-text-btn"
                              onClick={() => {
                                setEditingPlannedTestId(pt.id);
                                setEditingPlannedTestDraft(pt.text);
                                setPlannedTestsError(undefined);
                              }}
                              title="Click to edit test"
                            >
                              <span className="v2-planned-test-text">{resolvedPtText}</span>
                            </button>
                          ) : (
                            <span className="v2-planned-test-text">{resolvedPtText}</span>
                          )}
                          {!isRetired && !readOnly && onUpdatePlannedTests !== undefined && (
                            <div className="v2-planned-test-row-actions">
                              <button
                                type="button"
                                className="v2-icon-btn v2-planned-test-icon-btn"
                                disabled={readOnly || isSavingPlannedTests}
                                aria-label={`Edit planned test: ${resolvedPtText}`}
                                title="Edit test"
                                onClick={() => {
                                  setEditingPlannedTestId(pt.id);
                                  setEditingPlannedTestDraft(pt.text);
                                  setPlannedTestsError(undefined);
                                }}
                              >
                                <Pencil size={12} strokeWidth={2} aria-hidden="true" />
                              </button>
                              <button
                                type="button"
                                className="v2-icon-btn v2-icon-btn--danger v2-planned-test-icon-btn"
                                disabled={readOnly || isSavingPlannedTests}
                                aria-label={`Remove planned test: ${resolvedPtText}`}
                                title="Remove test"
                                onClick={() => void handleRemovePlannedTest(pt.id)}
                              >
                                <X size={13} strokeWidth={2} aria-hidden="true" />
                              </button>
                            </div>
                          )}
                        </>
                      )}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="v2-section-hint">No tests planned yet. Plan tests or add one below.</p>
            )}

            {!isRetired && !readOnly && onUpdatePlannedTests !== undefined && (
              <form
                className="v2-planned-test-add-form"
                onSubmit={(event) => void handleAddPlannedTest(event)}
              >
                <input
                  type="text"
                  className="v2-input v2-input--sm v2-planned-test-input"
                  value={newPlannedTestDraft}
                  disabled={isSavingPlannedTests}
                  onChange={(event) => setNewPlannedTestDraft(event.target.value)}
                  placeholder="Add a test to run…"
                  aria-label="Add planned test"
                  autoFocus={showPlannedTestsForFinding && plannedTests.length === 0}
                />
                <button
                  type="submit"
                  className="v2-btn v2-btn--secondary v2-btn--xs"
                  disabled={isSavingPlannedTests || newPlannedTestDraft.trim() === ""}
                >
                  {isSavingPlannedTests ? (
                    <Loader2 size={11} className="v2-spin" aria-hidden="true" />
                  ) : null}
                  + Add test
                </button>
              </form>
            )}

            {plannedTestsError !== undefined && (
              <p className="v2-inline-error">{plannedTestsError}</p>
            )}
          </div>
        )}
      </section>

      {evaluatedClaim !== undefined && !isHypothesis && linkedHypotheses.length > 0 && (
        <section className="v2-detail-section v2-detail-section--hypotheses" aria-label="Related hypotheses">
          <div className="v2-detail-section-head">
            <h2 className="v2-detail-section-heading">
              Related hypotheses <span className="v2-detail-section-count">({linkedHypotheses.length})</span>
            </h2>
          </div>

          <ul className="v2-detail-hyp-list">
            {linkedHypotheses.map((hyp) => {
              const hypTone = resolvePlainOutcomeTone(hyp, evaluated.project.checks, evaluated.checkFreshness);
              const hypLabel = formatPlainOutcomeLabel(hyp, evaluated.project.checks, evaluated.checkFreshness);
              const hypText = formatClaimProsePlain(hyp, evaluated.project.checks, evaluated.checkFreshness);
              return (
                <li key={hyp.claim.id}>
                  <button
                    type="button"
                    className="v2-detail-hyp-item"
                    onClick={() => onSelectClaim?.(hyp.claim.id)}
                  >
                    <span className={`v2-status-dot-row v2-status-dot-row--${mapPlainOutcomeToDotTone(hypTone)}`}>
                      <span className="v2-status-dot" aria-hidden="true" />
                      <span className="v2-status-dot-label">{hypLabel}</span>
                    </span>
                    <span className="v2-detail-hyp-text">{hypText}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {evaluatedClaim !== undefined && evaluatedClaim.pairwiseRelations.length > 0 && (() => {
        const dataK = evaluatedClaim.measuredDataK ?? evaluatedClaim.predicates.K;
        const independenceLabel =
          dataK > 0
            ? `${dataK} independent ${dataK === 1 ? "dataset" : "datasets"}`
            : `${evaluatedClaim.predicates.K} ${evaluatedClaim.predicates.K === 1 ? "paper source" : "paper sources"}`;
        return (
          <details className="v2-repro-details">
            <summary className="v2-repro-summary">
              Sampling independence ({independenceLabel})
            </summary>
            <div className="v2-repro-body">
              <div className="v2-matrix-list">
                {evaluatedClaim.pairwiseRelations.map((pair, idx) => (
                  <div key={`${pair.a}-${pair.b}-${idx}`} className="v2-matrix-row">
                    <div className="v2-matrix-pair-head">
                      <span className="v2-matrix-pair-ids">
                        <code>{pair.a}</code>
                        <span className="v2-muted-sep">vs</span>
                        <code>{pair.b}</code>
                      </span>
                      <span className={`v2-relation-badge v2-relation-badge--${pair.relation.relation}`}>
                        {RELATION_LABEL[pair.relation.relation]}
                      </span>
                    </div>
                    <p className="v2-matrix-reason">{pair.relation.reason}</p>
                  </div>
                ))}
              </div>
            </div>
          </details>
        );
      })()}
      </div>

      {hasNavArrows && (
        <div className="v2-detail-side-col v2-detail-side-col--right">
          <button
            type="button"
            className="v2-detail-side-arrow"
            disabled={onNextClaim === undefined || navIndex >= navTotal - 1}
            onClick={onNextClaim}
            aria-label="Next"
            title="Next (→)"
          >
            <ChevronRight size={28} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
      )}
    </section>
  );
}
