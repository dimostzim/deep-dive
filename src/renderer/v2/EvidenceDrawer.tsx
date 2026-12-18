import {
  AlertTriangle,
  ArrowRight,
  Check as CheckIcon,
  Code2,
  Copy,
  Database,
  ExternalLink,
  FileSearch,
  Loader2,
  Play,
  RotateCcw,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  V2CheckDetailResponse,
  V2FigureItem,
  V2ProjectStateResponse,
  V2UpdateParamsResponse,
} from "../../v2/api-types.ts";
import type {
  BriefingDiff,
  Check,
  DataRelationKind,
  EvaluatedClaim,
  EvaluatedProject,
} from "../../v2/types.ts";
import {
  formatClaimStatusLabel,
  formatClaimWhySentence,
  formatPrimaryStatusLabel,
  getEffectiveNeedsData,
  resolveClaimStatusTone,
} from "../../v2/draft-renderer.ts";
import { openV2SourcePage, readV2CheckDetail, updateV2CheckParams } from "./v2-api.ts";

export type EvidenceDrawerTab = "evidence" | "params" | "code";

export interface EvidenceDrawerProps {
  projectId: string;
  evaluated: EvaluatedProject;
  figures: V2FigureItem[];
  claimId?: string;
  initialCheckId?: string;
  initialTab?: EvidenceDrawerTab;
  onStateUpdated: (state: V2ProjectStateResponse) => void;
  onClose: () => void;
}

interface ParamFieldDraft {
  kind: "boolean" | "number" | "string" | "json";
  value: boolean | string;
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
  verdictBefore?: string;
  verdictAfter: string;
}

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

function parseParamDrafts(
  drafts: Record<string, ParamFieldDraft>,
): { ok: true; patch: Record<string, unknown> } | { ok: false; error: string } {
  const patch = createNullDict<unknown>();
  for (const key of Object.keys(drafts)) {
    const field = drafts[key]!;
    if (field.kind === "boolean") {
      setOwnProperty(patch, key, Boolean(field.value));
    } else if (field.kind === "number") {
      const str = String(field.value).trim();
      const parsed = Number(str);
      if (str === "" || !Number.isFinite(parsed)) {
        return { ok: false, error: `Parameter "${key}" must be a finite number.` };
      }
      setOwnProperty(patch, key, parsed);
    } else if (field.kind === "string") {
      setOwnProperty(patch, key, String(field.value));
    } else {
      const str = String(field.value).trim();
      try {
        setOwnProperty(patch, key, JSON.parse(str));
      } catch {
        return { ok: false, error: `Parameter "${key}" must be valid JSON (e.g. [10, 11, 12]).` };
      }
    }
  }
  return { ok: true, patch };
}

function computeMetricChanges(
  beforeMetrics: Record<string, number | string | boolean> | undefined,
  afterMetrics: Record<string, number | string | boolean> | undefined,
): MetricChange[] {
  const keys = new Set([
    ...Object.keys(beforeMetrics ?? {}),
    ...Object.keys(afterMetrics ?? {}),
  ]);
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

const RELATION_LABEL: Record<DataRelationKind, string> = {
  disjoint: "Disjoint",
  overlapping: "Overlapping",
  identical: "Identical",
  unknown: "Unknown",
};

export function EvidenceDrawer({
  projectId,
  evaluated,
  figures,
  claimId,
  initialCheckId,
  initialTab = "evidence",
  onStateUpdated,
  onClose,
}: EvidenceDrawerProps) {
  const [activeTab, setActiveTab] = useState<EvidenceDrawerTab>(initialTab);
  const [selectedCheckId, setSelectedCheckId] = useState<string | undefined>(initialCheckId);
  const [detail, setDetail] = useState<V2CheckDetailResponse>();
  const [isLoadingDetail, setIsLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState<string>();
  const [dirtyDraftsByKey, setDirtyDraftsByKey] = useState<Map<string, Record<string, ParamFieldDraft>>>(
    () => new Map(),
  );
  const [paramValidationError, setParamValidationError] = useState<string>();
  const [rerunningKeys, setRerunningKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [rerunFeedback, setRerunFeedback] = useState<RerunFeedback>();
  const [openPdfError, setOpenPdfError] = useState<string>();
  const [copiedScript, setCopiedScript] = useState(false);

  const requestSeqRef = useRef(0);
  const rerunSeqRef = useRef(0);
  const activeTargetRef = useRef<{ projectId: string; checkId: string | undefined }>({
    projectId,
    checkId: selectedCheckId,
  });
  activeTargetRef.current = { projectId, checkId: selectedCheckId };
  const detailRef = useRef<V2CheckDetailResponse | undefined>(detail);
  detailRef.current = detail;
  const syncedRunKeyRef = useRef<string | undefined>(undefined);

  const evaluatedClaim: EvaluatedClaim | undefined = useMemo(
    () => (claimId === undefined ? undefined : evaluated.claims.find((item) => item.claim.id === claimId)),
    [claimId, evaluated.claims],
  );

  const linkedChecks = useMemo(() => {
    if (evaluatedClaim !== undefined) {
      return evaluatedClaim.claim.evidence
        .map((link) => {
          const check = evaluated.project.checks[link.checkId];
          return check === undefined ? undefined : { link, check };
        })
        .filter((entry): entry is { link: EvaluatedClaim["claim"]["evidence"][number]; check: Check } => entry !== undefined);
    }
    if (initialCheckId !== undefined) {
      const check = evaluated.project.checks[initialCheckId];
      if (check !== undefined) {
        return [{ link: { checkId: check.id, role: check.role }, check }];
      }
    }
    return Object.values(evaluated.project.checks).map((check) => ({
      link: { checkId: check.id, role: check.role },
      check,
    }));
  }, [evaluatedClaim, evaluated.project.checks, initialCheckId]);

  const figureByCheckId = useMemo(() => {
    const map = new Map<string, V2FigureItem>();
    for (const fig of figures) {
      map.set(fig.checkId, fig);
    }
    return map;
  }, [figures]);

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab, claimId, initialCheckId]);

  useEffect(() => {
    if (initialCheckId !== undefined && evaluated.project.checks[initialCheckId] !== undefined) {
      setSelectedCheckId(initialCheckId);
      return;
    }
    setSelectedCheckId((current) => {
      if (current !== undefined && linkedChecks.some((entry) => entry.check.id === current)) {
        return current;
      }
      const firstData = linkedChecks.find((entry) => entry.check.kind === "data");
      return firstData?.check.id ?? linkedChecks[0]?.check.id;
    });
  }, [initialCheckId, linkedChecks, evaluated.project.checks]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const selectedCheck = selectedCheckId !== undefined ? evaluated.project.checks[selectedCheckId] : undefined;
  const selectedCheckRunKey = makeCheckRunKey(selectedCheck);
  const activeDraftKey =
    selectedCheckId !== undefined ? makeCheckDraftKey(projectId, selectedCheckId) : undefined;
  const activeDetail =
    detail !== undefined && detail.check.id === selectedCheckId ? detail : undefined;
  const loadedParamDrafts = useMemo(
    () => buildParamDrafts(activeDetail?.params),
    [activeDetail],
  );
  const paramDrafts =
    activeDraftKey !== undefined && dirtyDraftsByKey.has(activeDraftKey)
      ? dirtyDraftsByKey.get(activeDraftKey)!
      : loadedParamDrafts;
  const isRerunning = activeDraftKey !== undefined && rerunningKeys.has(activeDraftKey);

  useEffect(() => {
    setParamValidationError(undefined);
  }, [projectId, selectedCheckId]);

  useEffect(() => {
    if (selectedCheckId === undefined) {
      requestSeqRef.current += 1;
      syncedRunKeyRef.current = undefined;
      setDetail(undefined);
      setDetailError(undefined);
      setIsLoadingDetail(false);
      return;
    }

    const fullRunKey = `${projectId}::${selectedCheckId}::${selectedCheckRunKey}`;
    if (
      syncedRunKeyRef.current === fullRunKey &&
      detailRef.current?.check.id === selectedCheckId
    ) {
      return;
    }

    const targetProjectId = projectId;
    const targetCheckId = selectedCheckId;
    const seq = ++requestSeqRef.current;
    let isActive = true;
    setIsLoadingDetail(true);
    setDetailError(undefined);
    readV2CheckDetail(targetProjectId, targetCheckId).then(
      (loaded) => {
        if (
          !isActive ||
          requestSeqRef.current !== seq ||
          activeTargetRef.current.projectId !== targetProjectId ||
          activeTargetRef.current.checkId !== targetCheckId
        ) {
          return;
        }
        syncedRunKeyRef.current = `${targetProjectId}::${targetCheckId}::${makeCheckRunKey(loaded.check)}`;
        setDetail(loaded);
        setIsLoadingDetail(false);
      },
      (err: Error) => {
        if (
          !isActive ||
          requestSeqRef.current !== seq ||
          activeTargetRef.current.projectId !== targetProjectId ||
          activeTargetRef.current.checkId !== targetCheckId
        ) {
          return;
        }
        setDetailError(err.message);
        setIsLoadingDetail(false);
      },
    );
    return () => {
      isActive = false;
    };
  }, [projectId, selectedCheckId, selectedCheckRunKey]);

  function updateParamDraftField(key: string, field: ParamFieldDraft) {
    if (activeDraftKey === undefined) return;
    setDirtyDraftsByKey((current) => {
      const base = current.get(activeDraftKey) ?? loadedParamDrafts;
      const next = new Map(current);
      next.set(activeDraftKey, cloneParamDraftsWithUpdate(base, key, field));
      return next;
    });
  }

  async function handleOpenPdf(sourceFile: string, page: number) {
    const targetProjectId = projectId;
    setOpenPdfError(undefined);
    try {
      await openV2SourcePage(targetProjectId, sourceFile, page);
    } catch (err) {
      if (activeTargetRef.current.projectId === targetProjectId) {
        setOpenPdfError((err as Error).message);
      }
    }
  }

  async function handleRerunParams() {
    if (selectedCheckId === undefined || activeDraftKey === undefined) return;
    const parsed = parseParamDrafts(paramDrafts);
    if (!parsed.ok) {
      setParamValidationError(parsed.error);
      return;
    }
    const targetProjectId = projectId;
    const targetCheckId = selectedCheckId;
    const targetDraftKey = activeDraftKey;
    const submittedDrafts = paramDrafts;
    const rerunSeq = ++rerunSeqRef.current;

    setParamValidationError(undefined);
    setRerunningKeys((prev) => new Set(prev).add(targetDraftKey));
    const beforeMetrics = activeDetail?.result?.metrics ?? selectedCheck?.result?.metrics;
    const beforeVerdict = selectedCheck?.verdict;
    try {
      const response: V2UpdateParamsResponse = await updateV2CheckParams(
        targetProjectId,
        targetCheckId,
        parsed.patch,
      );
      setDirtyDraftsByKey((current) => {
        if (!current.has(targetDraftKey) || current.get(targetDraftKey) !== submittedDrafts) {
          return current;
        }
        const next = new Map(current);
        next.delete(targetDraftKey);
        return next;
      });
      if (activeTargetRef.current.projectId === targetProjectId) {
        onStateUpdated(response.state);
      }
      if (
        rerunSeqRef.current !== rerunSeq ||
        activeTargetRef.current.projectId !== targetProjectId ||
        activeTargetRef.current.checkId !== targetCheckId
      ) {
        return;
      }
      requestSeqRef.current += 1;
      const updatedFigureUrl = response.state.figures.find((fig) => fig.checkId === targetCheckId)?.figureUrl;
      const prevDetail = detailRef.current;
      const hasMatchingPrev = prevDetail !== undefined && prevDetail.check.id === targetCheckId;
      const nextDetail: V2CheckDetailResponse = {
        ...(hasMatchingPrev && prevDetail.script !== undefined ? { script: prevDetail.script } : {}),
        check: response.check,
        params: mergeParamRecords(hasMatchingPrev ? prevDetail.params : undefined, parsed.patch),
        ...(response.check.result !== undefined ? { result: response.check.result } : {}),
        ...(updatedFigureUrl !== undefined
          ? { figureUrl: updatedFigureUrl }
          : hasMatchingPrev && prevDetail.figureUrl !== undefined
            ? { figureUrl: prevDetail.figureUrl }
            : {}),
      };
      if (hasMatchingPrev) {
        syncedRunKeyRef.current = `${targetProjectId}::${targetCheckId}::${makeCheckRunKey(response.check)}`;
      }
      setDetail(nextDetail);
      setRerunFeedback({
        checkId: targetCheckId,
        diff: response.diff,
        metricChanges: computeMetricChanges(beforeMetrics, response.check.result?.metrics),
        ...(beforeVerdict !== undefined ? { verdictBefore: beforeVerdict } : {}),
        verdictAfter: response.check.verdict,
      });
    } catch (err) {
      if (
        rerunSeqRef.current === rerunSeq &&
        activeTargetRef.current.projectId === targetProjectId &&
        activeTargetRef.current.checkId === targetCheckId
      ) {
        setParamValidationError((err as Error).message);
      }
    } finally {
      setRerunningKeys((prev) => {
        if (!prev.has(targetDraftKey)) return prev;
        const next = new Set(prev);
        next.delete(targetDraftKey);
        return next;
      });
    }
  }

  async function handleCopyScript() {
    if (activeDetail?.script === undefined) return;
    try {
      await navigator.clipboard.writeText(activeDetail.script);
      setCopiedScript(true);
      setTimeout(() => setCopiedScript(false), 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  }

  const paramEntries = Object.entries(paramDrafts);
  const activeResult = activeDetail?.result ?? selectedCheck?.result;
  const activeFigureUrl = activeDetail?.figureUrl ?? (selectedCheckId !== undefined ? figureByCheckId.get(selectedCheckId)?.figureUrl : undefined);
  const showDetailSpinner = isLoadingDetail && activeDetail === undefined;

  return (
    <aside className="v2-drawer" role="complementary" aria-label="Evidence and parameters inspector">
      <div className="v2-drawer-header">
        <div className="v2-drawer-heading">
          <span className="v2-drawer-kicker">
            {evaluatedClaim !== undefined ? `Claim ${evaluatedClaim.claim.id}` : selectedCheck !== undefined ? `Check ${selectedCheck.id}` : "Inspector"}
          </span>
          <h2 className="v2-drawer-title">
            {selectedCheck !== undefined ? selectedCheck.title : evaluatedClaim !== undefined ? "Claim evidence" : "Evidence"}
          </h2>
        </div>
        <button
          type="button"
          className="v2-icon-btn"
          onClick={onClose}
          aria-label="Close inspector"
          title="Close (Esc)"
        >
          <X size={16} strokeWidth={2} aria-hidden="true" />
        </button>
      </div>

      {linkedChecks.length > 1 && (
        <div className="v2-drawer-check-switcher">
          {linkedChecks.map(({ check, link }) => (
            <button
              key={check.id}
              type="button"
              className={
                selectedCheckId === check.id
                  ? "v2-drawer-check-pill v2-drawer-check-pill--active"
                  : "v2-drawer-check-pill"
              }
              onClick={() => {
                setSelectedCheckId(check.id);
                setRerunFeedback(undefined);
              }}
            >
              <span className={`v2-dot v2-dot--verdict-${check.verdict}`} aria-hidden="true" />
              <span className="v2-drawer-check-pill-id">{check.id}</span>
              <span className="v2-drawer-check-pill-role">{link.role}</span>
            </button>
          ))}
        </div>
      )}

      <div className="v2-drawer-tabs" role="tablist" aria-label="Inspector sections">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "evidence"}
          className={activeTab === "evidence" ? "v2-drawer-tab v2-drawer-tab--active" : "v2-drawer-tab"}
          onClick={() => setActiveTab("evidence")}
        >
          <FileSearch size={14} strokeWidth={1.9} aria-hidden="true" />
          Evidence
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "params"}
          className={activeTab === "params" ? "v2-drawer-tab v2-drawer-tab--active" : "v2-drawer-tab"}
          onClick={() => setActiveTab("params")}
        >
          <SlidersHorizontal size={14} strokeWidth={1.9} aria-hidden="true" />
          Data &amp; Params
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "code"}
          className={activeTab === "code" ? "v2-drawer-tab v2-drawer-tab--active" : "v2-drawer-tab"}
          onClick={() => setActiveTab("code")}
        >
          <Code2 size={14} strokeWidth={1.9} aria-hidden="true" />
          Code &amp; Provenance
        </button>
      </div>

      <div className="v2-drawer-body">
        {openPdfError !== undefined && <p className="v2-inline-error">{openPdfError}</p>}

        {activeTab === "evidence" && (
          <div className="v2-drawer-section-stack">
            {evaluatedClaim !== undefined && (
              <section className="v2-drawer-block" aria-label="Claim summary">
                <div className="v2-drawer-block-head">
                  <span className={`v2-status-pill v2-status-pill--${resolveClaimStatusTone(evaluatedClaim, evaluated.project.checks)} v2-status-pill--xs`}>
                    {formatClaimStatusLabel(evaluatedClaim, evaluated.project.checks)}
                  </span>
                  <span className="v2-drawer-block-hint">
                    K = {evaluatedClaim.predicates.K} independent
                  </span>
                </div>
                <p className="v2-evidence-summary">
                  {formatClaimWhySentence(evaluatedClaim, evaluated.project.checks)}
                </p>
                {getEffectiveNeedsData(evaluatedClaim, evaluated.project.checks) !== undefined && (
                  <p className="v2-drawer-block-hint">
                    <strong>Needs data:</strong> {getEffectiveNeedsData(evaluatedClaim, evaluated.project.checks)}
                  </p>
                )}
              </section>
            )}

            {linkedChecks.length === 0 ? (
              <div className="v2-empty-box v2-empty-box--compact">
                <p className="v2-empty-title">No checks linked to this claim yet</p>
                <p className="v2-empty-subtitle">Ask the agent to verify this claim against your data or papers.</p>
              </div>
            ) : (
              <div className="v2-drawer-checks-list">
                {linkedChecks.map(({ link, check }) => {
                  const freshness = evaluated.checkFreshness[check.id];
                  const figUrl = figureByCheckId.get(check.id)?.figureUrl;
                  const isSelected = check.id === selectedCheckId;
                  return (
                    <article
                      key={check.id}
                      className={isSelected ? "v2-evidence-card v2-evidence-card--selected" : "v2-evidence-card"}
                    >
                      <div className="v2-evidence-card-head">
                        <button
                          type="button"
                          className="v2-evidence-card-title-btn"
                          onClick={() => setSelectedCheckId(check.id)}
                        >
                          <span className="v2-evidence-card-title">{check.title}</span>
                          <span className="v2-evidence-card-id">{check.id}</span>
                        </button>
                        <span className={`v2-verdict-chip v2-verdict-chip--${check.verdict}`}>{check.verdict}</span>
                      </div>

                      <div className="v2-evidence-meta-row">
                        <span className="v2-meta-tag">{link.role}</span>
                        <span className="v2-meta-tag">{check.kind}</span>
                        {link.direction === "opposite" && (
                          <span className="v2-meta-tag v2-meta-tag--warn">opposite direction</span>
                        )}
                        {freshness?.isStale && (
                          <span className="v2-meta-tag v2-meta-tag--warn" title={freshness.reasons.join("; ")}>
                            <AlertTriangle size={11} strokeWidth={2} aria-hidden="true" />
                            stale
                          </span>
                        )}
                      </div>

                      <p className="v2-evidence-summary">{check.summary}</p>

                      {freshness?.isStale && freshness.reasons.length > 0 && (
                        <ul className="v2-stale-reasons">
                          {freshness.reasons.map((reason, idx) => (
                            <li key={idx}>{reason}</li>
                          ))}
                        </ul>
                      )}

                      {figUrl !== undefined && (
                        <div className="v2-figure-surface v2-figure-surface--drawer">
                          <img src={figUrl} alt={check.title} className="v2-figure-img" />
                        </div>
                      )}

                      {check.passage !== undefined && (
                        <div className="v2-passage-box">
                          <blockquote className="v2-passage-quote">“{check.passage.quote}”</blockquote>
                          <div className="v2-passage-footer">
                            <span className="v2-passage-source" title={check.passage.sourceFile}>
                              {check.passage.sourceFile} · p.{check.passage.page}
                              {check.passage.figureOrTable !== undefined ? ` (${check.passage.figureOrTable})` : ""}
                            </span>
                            <button
                              type="button"
                              className="v2-btn v2-btn--ghost v2-btn--xs"
                              onClick={() => void handleOpenPdf(check.passage!.sourceFile, check.passage!.page)}
                            >
                              <ExternalLink size={12} strokeWidth={2} aria-hidden="true" />
                              Open PDF at page {check.passage.page}
                            </button>
                          </div>
                        </div>
                      )}

                      {check.kind === "data" && (
                        <div className="v2-evidence-card-actions">
                          <button
                            type="button"
                            className="v2-btn v2-btn--ghost v2-btn--xs"
                            onClick={() => {
                              setSelectedCheckId(check.id);
                              setActiveTab("params");
                            }}
                          >
                            <SlidersHorizontal size={12} strokeWidth={2} aria-hidden="true" />
                            Edit parameters &amp; re-run
                          </button>
                          <button
                            type="button"
                            className="v2-btn v2-btn--ghost v2-btn--xs"
                            onClick={() => {
                              setSelectedCheckId(check.id);
                              setActiveTab("code");
                            }}
                          >
                            <Code2 size={12} strokeWidth={2} aria-hidden="true" />
                            Inspect code
                          </button>
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}

            {evaluatedClaim !== undefined && evaluatedClaim.pairwiseRelations.length > 0 && (
              <section className="v2-drawer-block" aria-label="Independence matrix">
                <h3 className="v2-drawer-block-title">Independence matrix</h3>
                <p className="v2-drawer-block-hint">
                  Pairwise dataset overlap between checks backing this claim (K = {evaluatedClaim.predicates.K} independent).
                </p>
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
                      {(pair.relation.rowOverlapRatio !== undefined || pair.relation.sharedRowCount !== undefined) && (
                        <div className="v2-matrix-stats">
                          {pair.relation.rowOverlapRatio !== undefined && (
                            <span>Row overlap: {(pair.relation.rowOverlapRatio * 100).toFixed(1)}%</span>
                          )}
                          {pair.relation.sharedRowCount !== undefined && (
                            <span>Shared rows: {pair.relation.sharedRowCount}</span>
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        )}

        {activeTab === "params" && (
          <div className="v2-drawer-section-stack">
            {showDetailSpinner ? (
              <div className="v2-drawer-loading">
                <Loader2 size={16} className="v2-spin" aria-hidden="true" />
                <span>Loading check parameters…</span>
              </div>
            ) : detailError !== undefined ? (
              <p className="v2-inline-error">{detailError}</p>
            ) : selectedCheck === undefined ? (
              <div className="v2-empty-box v2-empty-box--compact">
                <p className="v2-empty-title">Select a data check to adjust parameters</p>
              </div>
            ) : selectedCheck.kind !== "data" ? (
              <div className="v2-empty-box v2-empty-box--compact">
                <p className="v2-empty-title">Passage check — no executable parameters</p>
                <p className="v2-empty-subtitle">
                  This evidence comes from a paper passage ({selectedCheck.passage?.sourceFile ?? "source"}). Switch to a
                  data check above to re-run with new parameters.
                </p>
              </div>
            ) : (
              <>
                <section className="v2-drawer-block">
                  <div className="v2-drawer-block-head">
                    <h3 className="v2-drawer-block-title">Parameters (params.json)</h3>
                    <button
                      type="button"
                      className="v2-btn v2-btn--ghost v2-btn--xs"
                      onClick={() => {
                        if (activeDraftKey !== undefined) {
                          setDirtyDraftsByKey((current) => {
                            if (!current.has(activeDraftKey)) return current;
                            const next = new Map(current);
                            next.delete(activeDraftKey);
                            return next;
                          });
                        }
                        setParamValidationError(undefined);
                      }}
                      title="Reset parameter edits"
                    >
                      <RotateCcw size={12} strokeWidth={2} aria-hidden="true" />
                      Reset
                    </button>
                  </div>

                  {paramEntries.length === 0 ? (
                    <p className="v2-drawer-block-hint">This check defines no editable parameters in params.json.</p>
                  ) : (
                    <div className="v2-params-form">
                      {paramEntries.map(([key, field]) => (
                        <div key={key} className="v2-param-row">
                          <label className="v2-param-label" htmlFor={`v2-param-${key}`}>
                            <code>{key}</code>
                          </label>
                          {field.kind === "boolean" ? (
                            <label className="v2-toggle">
                              <input
                                id={`v2-param-${key}`}
                                type="checkbox"
                                checked={Boolean(field.value)}
                                onChange={(event) =>
                                  updateParamDraftField(key, {
                                    kind: "boolean",
                                    value: event.target.checked,
                                  })
                                }
                              />
                              <span>{Boolean(field.value) ? "true" : "false"}</span>
                            </label>
                          ) : field.kind === "number" ? (
                            <input
                              id={`v2-param-${key}`}
                              type="number"
                              step="any"
                              className="v2-input v2-input--mono"
                              value={String(field.value)}
                              onChange={(event) =>
                                updateParamDraftField(key, {
                                  kind: "number",
                                  value: event.target.value,
                                })
                              }
                            />
                          ) : (
                            <input
                              id={`v2-param-${key}`}
                              type="text"
                              className={field.kind === "json" ? "v2-input v2-input--mono" : "v2-input"}
                              value={String(field.value)}
                              onChange={(event) =>
                                updateParamDraftField(key, {
                                  kind: field.kind,
                                  value: event.target.value,
                                })
                              }
                            />
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  {paramValidationError !== undefined && (
                    <p className="v2-inline-error">{paramValidationError}</p>
                  )}

                  <button
                    type="button"
                    className="v2-btn v2-btn--primary v2-btn--full"
                    disabled={isRerunning}
                    onClick={() => void handleRerunParams()}
                  >
                    {isRerunning ? (
                      <>
                        <Loader2 size={14} className="v2-spin" aria-hidden="true" />
                        Re-running check…
                      </>
                    ) : (
                      <>
                        <Play size={13} strokeWidth={2.2} aria-hidden="true" />
                        Re-run now (no AI)
                      </>
                    )}
                  </button>

                  {rerunFeedback !== undefined && rerunFeedback.checkId === selectedCheckId && (
                    <div className="v2-rerun-diff" role="status">
                      <div className="v2-rerun-diff-head">
                        <CheckIcon size={14} strokeWidth={2.2} aria-hidden="true" />
                        <span>Re-run complete — draft updated live</span>
                      </div>
                      {rerunFeedback.verdictBefore !== undefined &&
                        rerunFeedback.verdictBefore !== rerunFeedback.verdictAfter && (
                          <div className="v2-rerun-diff-row">
                            <span>Verdict:</span>
                            <span className={`v2-verdict-chip v2-verdict-chip--${rerunFeedback.verdictBefore}`}>
                              {rerunFeedback.verdictBefore}
                            </span>
                            <ArrowRight size={12} aria-hidden="true" />
                            <span className={`v2-verdict-chip v2-verdict-chip--${rerunFeedback.verdictAfter}`}>
                              {rerunFeedback.verdictAfter}
                            </span>
                          </div>
                        )}
                      {rerunFeedback.diff.statusTransitions.map((tr, i) => (
                        <div key={i} className="v2-rerun-diff-row">
                          <code>{tr.claimId}</code>
                          <span>
                            {tr.beforeStatus !== undefined ? formatPrimaryStatusLabel(tr.beforeStatus) : "—"} →{" "}
                            {tr.afterStatus !== undefined ? formatPrimaryStatusLabel(tr.afterStatus) : "—"}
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
                      ) : (
                        <p className="v2-drawer-block-hint">All scalar metrics remained unchanged.</p>
                      )}
                    </div>
                  )}
                </section>

                {activeFigureUrl !== undefined && (
                  <section className="v2-drawer-block">
                    <h3 className="v2-drawer-block-title">Output figure</h3>
                    <div className="v2-figure-surface v2-figure-surface--drawer">
                      <img src={activeFigureUrl} alt={selectedCheck.title} className="v2-figure-img" />
                    </div>
                  </section>
                )}

                {activeResult !== undefined && Object.keys(activeResult.metrics).length > 0 && (
                  <section className="v2-drawer-block">
                    <h3 className="v2-drawer-block-title">Metrics</h3>
                    <dl className="v2-metrics-grid">
                      {Object.entries(activeResult.metrics).map(([metricKey, val]) => (
                        <div key={metricKey} className="v2-metric-item">
                          <dt>{metricKey}</dt>
                          <dd>{String(val)}</dd>
                        </div>
                      ))}
                    </dl>
                  </section>
                )}

                {activeResult?.table !== undefined && (
                  <section className="v2-drawer-block">
                    <div className="v2-drawer-block-head">
                      <h3 className="v2-drawer-block-title">
                        <Database size={13} strokeWidth={2} aria-hidden="true" />
                        Result table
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
                                return <td key={col}>{cell === null || cell === undefined ? "—" : String(cell)}</td>;
                              })}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </section>
                )}
              </>
            )}
          </div>
        )}

        {activeTab === "code" && (
          <div className="v2-drawer-section-stack">
            {showDetailSpinner ? (
              <div className="v2-drawer-loading">
                <Loader2 size={16} className="v2-spin" aria-hidden="true" />
                <span>Loading script and provenance…</span>
              </div>
            ) : detailError !== undefined ? (
              <p className="v2-inline-error">{detailError}</p>
            ) : selectedCheck === undefined ? (
              <div className="v2-empty-box v2-empty-box--compact">
                <p className="v2-empty-title">No check selected</p>
              </div>
            ) : (
              <>
                {activeDetail?.script !== undefined && (
                  <section className="v2-drawer-block">
                    <div className="v2-drawer-block-head">
                      <h3 className="v2-drawer-block-title">{selectedCheck.scriptPath ?? "script.py"}</h3>
                      <button
                        type="button"
                        className="v2-btn v2-btn--ghost v2-btn--xs"
                        onClick={() => void handleCopyScript()}
                      >
                        {copiedScript ? <CheckIcon size={12} strokeWidth={2.2} aria-hidden="true" /> : <Copy size={12} strokeWidth={2} aria-hidden="true" />}
                        {copiedScript ? "Copied" : "Copy"}
                      </button>
                    </div>
                    <pre className="v2-code-block">
                      <code>{activeDetail.script}</code>
                    </pre>
                  </section>
                )}

                {selectedCheck.lastRun !== undefined && (
                  <section className="v2-drawer-block">
                    <h3 className="v2-drawer-block-title">Execution record</h3>
                    <dl className="v2-kv-list">
                      <div className="v2-kv-row">
                        <dt>Command</dt>
                        <dd>
                          <code>{[selectedCheck.lastRun.command, ...selectedCheck.lastRun.args].join(" ")}</code>
                        </dd>
                      </div>
                      <div className="v2-kv-row">
                        <dt>Python</dt>
                        <dd>{selectedCheck.lastRun.pythonVersion}</dd>
                      </div>
                      <div className="v2-kv-row">
                        <dt>Duration</dt>
                        <dd>{selectedCheck.lastRun.durationMs} ms</dd>
                      </div>
                      <div className="v2-kv-row">
                        <dt>Exit code</dt>
                        <dd>{selectedCheck.lastRun.exitCode}</dd>
                      </div>
                      <div className="v2-kv-row">
                        <dt>Ran at</dt>
                        <dd>{new Date(selectedCheck.lastRun.ranAt).toLocaleString()}</dd>
                      </div>
                    </dl>
                  </section>
                )}

                {selectedCheck.lastRun !== undefined && (
                  <section className="v2-drawer-block">
                    <h3 className="v2-drawer-block-title">Cryptographic hashes (SHA-256)</h3>
                    <dl className="v2-kv-list">
                      <div className="v2-kv-row">
                        <dt>scriptHash</dt>
                        <dd title={selectedCheck.lastRun.scriptHash}>
                          <code>{shortHash(selectedCheck.lastRun.scriptHash)}</code>
                        </dd>
                      </div>
                      <div className="v2-kv-row">
                        <dt>paramsHash</dt>
                        <dd title={selectedCheck.lastRun.paramsHash}>
                          <code>{shortHash(selectedCheck.lastRun.paramsHash)}</code>
                        </dd>
                      </div>
                      <div className="v2-kv-row">
                        <dt>resultHash</dt>
                        <dd title={selectedCheck.lastRun.resultHash}>
                          <code>{shortHash(selectedCheck.lastRun.resultHash)}</code>
                        </dd>
                      </div>
                      {Object.entries(selectedCheck.lastRun.inputHashes).map(([fileName, hash]) => (
                        <div key={fileName} className="v2-kv-row">
                          <dt title={fileName}>input: {fileName}</dt>
                          <dd title={hash}>
                            <code>{shortHash(hash)}</code>
                          </dd>
                        </div>
                      ))}
                    </dl>
                  </section>
                )}

                <section className="v2-drawer-block">
                  <h3 className="v2-drawer-block-title">Sampling provenance</h3>
                  <dl className="v2-kv-list">
                    <div className="v2-kv-row">
                      <dt>Inputs</dt>
                      <dd>{selectedCheck.declaredInputs.join(", ") || "—"}</dd>
                    </div>
                    <div className="v2-kv-row">
                      <dt>Unit kind</dt>
                      <dd>{selectedCheck.dataUnit.unitKind ?? "unspecified"}</dd>
                    </div>
                    {selectedCheck.dataUnit.unitColumn !== undefined && (
                      <div className="v2-kv-row">
                        <dt>Unit column</dt>
                        <dd>
                          <code>{selectedCheck.dataUnit.unitColumn}</code>
                        </dd>
                      </div>
                    )}
                    {selectedCheck.dataUnit.studyId !== undefined && (
                      <div className="v2-kv-row">
                        <dt>Study ID</dt>
                        <dd>{selectedCheck.dataUnit.studyId}</dd>
                      </div>
                    )}
                    <div className="v2-kv-row">
                      <dt>Observed units</dt>
                      <dd>{selectedCheck.dataUnit.unitIds.length}</dd>
                    </div>
                    {selectedCheck.dataUnit.cohortIds.length > 0 && (
                      <div className="v2-kv-row">
                        <dt>Cohorts</dt>
                        <dd>{selectedCheck.dataUnit.cohortIds.join(", ")}</dd>
                      </div>
                    )}
                  </dl>
                </section>
              </>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
