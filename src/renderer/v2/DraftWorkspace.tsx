import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Compass,
  Download,
  ExternalLink,
  File,
  FileSpreadsheet,
  FileText,
  FileUp,
  FolderOpen,
  Globe,
  Image as ImageIcon,
  Info,
  Loader2,
  Plus,
  Search,
  Send,
  Sparkles,
  Square,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type FormEvent } from "react";
import { createPortal } from "react-dom";
import type { AgentProgramChoice, Theme } from "../../shared/api.ts";
import type {
  V2AutopilotConfig,
  V2ExportResponse,
  V2ProjectStateResponse,
  V2QuestionSuggestionRequest,
  V2ResolveDirectionRequest,
  V2SourceInfo,
  V2WorkerProgressItem,
} from "../../v2/api-types.ts";
import {
  formatActiveRunLabelPlain,
  formatAutopilotStepPlain,
  formatClaimProsePlain,
  formatClaimStatusTransitionLabel,
  formatPlainOutcomeLabel,
  formatStopReasonPlain,
  isHypothesisClaim,
  resolvePlainOutcomeTone,
  resolveTextWithLiveValues,
  sanitizeProgressMessage,
  stripClaimProsePrefix,
  type PlainOutcomeTone,
} from "../../v2/draft-renderer.ts";
import type { ClaimPrimaryStatus, PlannedTestRole, ProjectQuestion } from "../../v2/types.ts";
import { AgentProgramPicker } from "../AgentProgramPicker.tsx";
import { readDroppedFiles } from "../dropped-files.ts";
import { resolveInitialHomeChoice } from "../picker-state.ts";
import { useAgentProgramSetup } from "../useAgentProgramSetup.ts";
import { AutopilotPopover } from "./AutopilotPopover.tsx";
import {
  DraftDocument,
  getClaimQuestionIds,
  openExternalUrlSafely,
  type DocTab,
} from "./DraftDocument.tsx";
import { EvidenceDrawer, type EvidenceDrawerTab } from "./EvidenceDrawer.tsx";
import { FiguresGallery } from "./FiguresGallery.tsx";
import {
  acceptV2Change,
  addV2Claim,
  addV2Guidance,
  addV2ProjectQuestion,
  addV2Recommendation,
  addV2Sources,
  askV2Project,
  deleteV2Guidance,
  dismissV2Claim,
  dismissV2Recommendation,
  editV2Claim,
  editV2ProjectQuestion,
  exportV2Project,
  openV2SourcePage,
  pinV2Claim,
  readNewV2Sources,
  readV2Project,
  rejectV2Change,
  removeV2Source,
  resolveV2DirectionGrill,
  resolveV2QuestionSuggestion,
  searchV2Sources,
  selectV2Question,
  startV2Autopilot,
  startV2DirectionGrill,
  startV2Intake,
  stopV2Autopilot,
  stopV2Run,
  subscribeV2ProjectEvents,
  testAllV2NextTests,
  triggerV2BreakIt,
  undoV2FullAuto,
  updateV2CheckParams,
  updateV2Meta,
  updateV2SearchSettings,
} from "./v2-api.ts";

export interface DraftWorkspaceProps {
  projectId: string;
  theme?: Theme;
  runBarSlot: HTMLElement | null;
  onBack: () => void;
  onTitleChange?: (projectId: string, title: string) => void;
}

type WorkspaceTab = "draft" | "figures";

interface DrawerTarget {
  claimId?: string;
  checkId?: string;
  tab: EvidenceDrawerTab;
}

type StatusDotTone = "good" | "warn" | "danger" | "inconclusive" | "neutral" | "accent";

interface WhatChangedItem {
  text: string;
  statusBadge?: string;
  statusTone?: StatusDotTone;
  claimId?: string;
}

function statusToDotTone(status: ClaimPrimaryStatus | undefined): StatusDotTone {
  switch (status) {
    case "replicated":
    case "observed":
      return "good";
    case "fragile":
    case "stale":
      return "warn";
    case "contradicted":
      return "danger";
    case "untested":
    case undefined:
      return "neutral";
  }
}

function plainOutcomeToDotTone(tone: PlainOutcomeTone): StatusDotTone {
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

const SSE_RECONNECT_DELAY_MS = 2_500;

export function formatFriendlyRunError(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "") return "Something went wrong. Your previous findings are intact.";

  if (
    /did not produce\s+\S*\.json/i.test(trimmed) ||
    /proposal\.json/i.test(trimmed) ||
    /invalid json.*proposal/i.test(trimmed)
  ) {
    return "The run finished without producing usable results. Your previous findings are intact.";
  }

  if (/timed?\s*out|ETIMEDOUT/i.test(trimmed)) {
    return "The run timed out before finishing. Your previous findings are intact.";
  }

  if (/failed to fetch|ECONNREFUSED|network\s*error/i.test(trimmed)) {
    return "Could not reach the local server. Check that Deep Dive is still running and try again.";
  }

  if (/\b429\b|rate[- ]?limit|quota exceeded/i.test(trimmed)) {
    return "The selected model provider is temporarily rate-limited. Wait a moment or switch models and try again.";
  }

  if (/agent run\s+["'][^"']+["']\s+(?:failed|exited)/i.test(trimmed)) {
    return "The analysis run stopped unexpectedly. Your previous findings are intact.";
  }

  return trimmed;
}

function formatRemainingShort(deadlineAt: string | undefined, nowMs: number): string | undefined {
  if (deadlineAt === undefined) return undefined;
  const deadlineMs = Date.parse(deadlineAt);
  if (!Number.isFinite(deadlineMs)) return undefined;
  const remainingSec = Math.max(0, Math.floor((deadlineMs - nowMs) / 1000));
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function truncateAskLabel(text: string, maxLen = 48): string {
  const clean = stripClaimProsePrefix(text).replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
}

function isSafeHttpUrl(url: string | undefined): url is string {
  if (url === undefined) return false;
  return /^https?:\/\//i.test(url.trim());
}

function SourceKindIcon({ kind }: { kind: V2SourceInfo["kind"] }) {
  if (kind === "pdf") return <FileText size={14} strokeWidth={1.9} className="v2-muted-icon" aria-hidden="true" />;
  if (kind === "csv" || kind === "tsv") {
    return <FileSpreadsheet size={14} strokeWidth={1.9} className="v2-muted-icon" aria-hidden="true" />;
  }
  return <File size={14} strokeWidth={1.9} className="v2-muted-icon" aria-hidden="true" />;
}

function WorkerStatusIcon({ status }: { status: V2WorkerProgressItem["status"] }) {
  switch (status) {
    case "done":
      return <Check size={13.5} strokeWidth={2.2} className="v2-worker-icon v2-worker-icon--done" aria-hidden="true" />;
    case "running":
      return <Loader2 size={13.5} className="v2-spin v2-worker-icon v2-worker-icon--running" aria-hidden="true" />;
    case "queued":
      return <span className="v2-worker-queued-dot" aria-hidden="true" />;
    case "failed":
      return (
        <AlertTriangle size={13.5} strokeWidth={2} className="v2-worker-icon v2-worker-icon--failed" aria-hidden="true" />
      );
    case "stopped":
      return <Square size={11} className="v2-worker-icon v2-worker-icon--stopped" aria-hidden="true" />;
  }
}

function humanizeWorkerError(rawError: string | undefined): string {
  const trimmed = rawError?.trim();
  if (trimmed === undefined || trimmed === "") return "Could not finish";
  if (/\b429\b|rate[- ]?limit|quota|usage[- ]?limit|insufficient[- ]?credit|billing/i.test(trimmed)) {
    return "Usage limit reached";
  }
  if (/timed?\s*out|ETIMEDOUT/i.test(trimmed)) {
    return "Timed out";
  }
  if (
    /schema|validation|zod|invalid\s+json|unexpected\s+token|parse|must\s+be\s+an?\b|missing\s+required/i.test(
      trimmed,
    )
  ) {
    return "Couldn't validate this analysis";
  }
  if (/did\s+not\s+produce|proposal\.json|no\s+usable\s+results|empty\s+output|no\s+results/i.test(trimmed)) {
    return "Finished without results";
  }
  if (/ECONNREFUSED|failed\s+to\s+fetch|network\s*error|socket\s+hang\s+up/i.test(trimmed)) {
    return "Connection error";
  }
  if (/abort|cancel|stopped|sigterm|sigint|exited\s+with\s+code|exit\s+code/i.test(trimmed)) {
    return "Stopped early";
  }
  const looksTechnical =
    trimmed.length > 56 ||
    /[{}`\\/]|\b(?:Error|Exception|TypeError|SyntaxError|ENOENT|EACCES|HTTP\s+\d{3})\b/i.test(trimmed);
  return looksTechnical ? "Stopped early" : trimmed;
}

function formatWorkerDetail(worker: V2WorkerProgressItem): string {
  switch (worker.status) {
    case "done": {
      const findings = worker.findingsAdded ?? 0;
      if (findings > 0) return `${findings} ${findings === 1 ? "finding" : "findings"}`;
      const checks = worker.checksAdded ?? 0;
      if (checks > 0) return `${checks} ${checks === 1 ? "check" : "checks"}`;
      return "Done";
    }
    case "running": {
      const raw = worker.progress?.trim();
      const cleaned = raw !== undefined && raw !== "" ? sanitizeProgressMessage(raw, "orchestrate") : "";
      return cleaned !== "" ? cleaned : "Working…";
    }
    case "queued":
      return "Queued";
    case "failed":
      return humanizeWorkerError(worker.error);
    case "stopped":
      return "Stopped";
  }
}

interface ActionErrorState {
  message: string;
  retry?: () => Promise<void>;
}

interface ServerErrorState {
  key: string;
  retry?: () => Promise<void>;
}

interface PendingRunRetry {
  retry: () => Promise<void>;
  startedAtRevision: number;
  sawActiveRun: boolean;
}

type StatusToastTone = "success" | "warning" | "error";

interface StatusToastState {
  message: string;
  tone: StatusToastTone;
  persist?: boolean;
}

function extractPlaceholderCheckIds(text: string | undefined): string[] {
  if (text === undefined || !text.includes("{{")) return [];
  const ids: string[] = [];
  const pattern = /\{\{([^:{}]+):/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const id = match[1]?.trim();
    if (id !== undefined && id !== "") {
      ids.push(id);
    }
  }
  return ids;
}

export function DraftWorkspace({
  projectId,
  runBarSlot,
  onBack,
  onTitleChange,
}: DraftWorkspaceProps) {
  const [state, setState] = useState<V2ProjectStateResponse>();
  const [loadError, setLoadError] = useState<string>();
  const [actionError, setActionError] = useState<ActionErrorState>();
  const [serverError, setServerError] = useState<ServerErrorState>();
  const [dismissedErrorKey, setDismissedErrorKey] = useState<string>();
  const [dismissedNoticeKey, setDismissedNoticeKey] = useState<string>();
  const [isRunNoticeDetailOpen, setIsRunNoticeDetailOpen] = useState(false);
  const [statusToast, setStatusToast] = useState<StatusToastState>();
  const [isReconnecting, setIsReconnecting] = useState(false);
  const [activeTab, setActiveTab] = useState<WorkspaceTab>("draft");
  const [activeDocTab, setActiveDocTab] = useState<DocTab>("findings");
  const [selectedQuestionId, setSelectedQuestionId] = useState<string | "all">("q-1");
  const [isSourcesOpen, setIsSourcesOpen] = useState(false);
  const [busySourceRecIds, setBusySourceRecIds] = useState<ReadonlySet<string>>(() => new Set());
  const [isFocusOpen, setIsFocusOpen] = useState(false);
  const [focusInput, setFocusInput] = useState("");
  const [isSavingFocus, setIsSavingFocus] = useState(false);
  const [recentlyAddedFiles, setRecentlyAddedFiles] = useState<string[]>([]);
  const [isReadingNewFiles, setIsReadingNewFiles] = useState(false);
  const [removingSources, setRemovingSources] = useState<ReadonlySet<string>>(() => new Set());
  const [confirmingRemoveSource, setConfirmingRemoveSource] = useState<string>();
  const [isSearchingPapers, setIsSearchingPapers] = useState(false);
  const [drawerTarget, setDrawerTarget] = useState<DrawerTarget>();
  const [lightboxCheckId, setLightboxCheckId] = useState<string>();
  const [lightboxZoomActual, setLightboxZoomActual] = useState(false);
  const [focusedAskClaimId, setFocusedAskClaimId] = useState<string>();
  const [isAutopilotOpen, setIsAutopilotOpen] = useState(false);
  const [isAutopilotBusy, setIsAutopilotBusy] = useState(false);
  const [isUpdatingSearchSettings, setIsUpdatingSearchSettings] = useState(false);
  const [isUndoingFullAuto, setIsUndoingFullAuto] = useState(false);
  const [isWhatChangedOpen, setIsWhatChangedOpen] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [exportToast, setExportToast] = useState<V2ExportResponse>();
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // Unified bottom steering bar state
  const [askPrompt, setAskPrompt] = useState("");
  const [isSendingAsk, setIsSendingAsk] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [localChoice, setLocalChoice] = useState<AgentProgramChoice>();

  const setup = useAgentProgramSetup({ subscribeEvents: pickerOpen });
  const revisionRef = useRef(-1);
  const dragDepthRef = useRef(0);
  const askInputRef = useRef<HTMLTextAreaElement>(null);
  const focusAnchorRef = useRef<HTMLDivElement>(null);
  const allowWebSearchRef = useRef(false);
  const workspaceMainRef = useRef<HTMLDivElement>(null);
  const savedScrollTopRef = useRef(0);
  const activeDocTabRef = useRef<DocTab>(activeDocTab);
  activeDocTabRef.current = activeDocTab;
  const tabScrollTopsRef = useRef<Record<DocTab, number>>({
    findings: 0,
    hypotheses: 0,
    recommendations: 0,
  });
  const detailOriginTabRef = useRef<DocTab>("findings");
  const lastInspectedClaimIdRef = useRef<string | undefined>(undefined);
  const pendingRunRetryRef = useRef<PendingRunRetry | undefined>(undefined);
  const prevLastErrorRef = useRef<string | undefined>(undefined);
  const sawActiveRunSinceErrorRef = useRef(false);
  const lightboxDialogRef = useRef<HTMLDivElement>(null);
  const lightboxTriggerRef = useRef<HTMLElement | null>(null);
  const wasLightboxOpenRef = useRef(false);

  useEffect(() => {
    if (!isFocusOpen) return;
    function handlePointerDown(event: MouseEvent) {
      if (focusAnchorRef.current && !focusAnchorRef.current.contains(event.target as Node)) {
        setIsFocusOpen(false);
      }
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setIsFocusOpen(false);
      }
    }
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [isFocusOpen]);

  const showToast = useCallback(
    (message: string, tone: StatusToastTone = "success", persist = false) => {
      setStatusToast({ message, tone, persist });
    },
    [],
  );

  useEffect(() => {
    if (statusToast === undefined || statusToast.tone !== "success" || statusToast.persist === true) return;
    const timer = setTimeout(() => {
      setStatusToast(undefined);
    }, 5_000);
    return () => clearTimeout(timer);
  }, [statusToast]);

  const syncAskTextareaHeight = useCallback(() => {
    const el = askInputRef.current;
    if (el === null) return;
    if (el.value === "") {
      el.style.height = "";
      return;
    }
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, []);

  useLayoutEffect(() => {
    syncAskTextareaHeight();
  }, [askPrompt, syncAskTextareaHeight]);

  useEffect(() => {
    setIsRunNoticeDetailOpen(false);
  }, [state?.lastRunNotice?.id ?? state?.lastRunNotice?.text]);

  const beginAction = useCallback((runRetry?: () => Promise<void>) => {
    setActionError(undefined);
    setStatusToast(undefined);
    setServerError((prev) => (prev !== undefined ? { key: prev.key } : undefined));
    pendingRunRetryRef.current =
      runRetry !== undefined
        ? {
            retry: runRetry,
            startedAtRevision: revisionRef.current,
            sawActiveRun: false,
          }
        : undefined;
  }, []);

  const failAction = useCallback((message: string, retry?: () => Promise<void>) => {
    pendingRunRetryRef.current = undefined;
    setStatusToast(undefined);
    setActionError(retry !== undefined ? { message, retry } : { message });
  }, []);

  const adoptState = useCallback(
    (next: V2ProjectStateResponse) => {
      if (next.evaluated.project.id !== projectId) return;
      if (next.revision < revisionRef.current) return;
      revisionRef.current = next.revision;
      setState(next);
      setLoadError(undefined);

      const hasActiveRuns = next.activeRuns.some((r) => !r.background);
      if (hasActiveRuns) {
        sawActiveRunSinceErrorRef.current = true;
        if (pendingRunRetryRef.current !== undefined) {
          pendingRunRetryRef.current.sawActiveRun = true;
        }
      }

      const prevLastError = prevLastErrorRef.current;
      prevLastErrorRef.current = next.lastError;
      if (next.lastError === undefined) {
        setServerError(undefined);
        setDismissedErrorKey(undefined);
        const pending = pendingRunRetryRef.current;
        if (
          !hasActiveRuns &&
          pending !== undefined &&
          (pending.sawActiveRun || next.revision > pending.startedAtRevision)
        ) {
          pendingRunRetryRef.current = undefined;
        }
      } else {
        const isNewServerError =
          prevLastError === undefined ||
          prevLastError !== next.lastError ||
          sawActiveRunSinceErrorRef.current;
        if (isNewServerError) {
          const retry = pendingRunRetryRef.current?.retry;
          pendingRunRetryRef.current = undefined;
          sawActiveRunSinceErrorRef.current = false;
          setServerError({
            key: `${next.revision}:${next.lastError}`,
            ...(retry !== undefined ? { retry } : {}),
          });
          setDismissedErrorKey(undefined);
        }
      }

      const resolvedTitle = resolveTextWithLiveValues(
        next.evaluated.project.title,
        next.evaluated.project.checks,
        { checkFreshness: next.evaluated.checkFreshness },
      );
      onTitleChange?.(projectId, resolvedTitle);
    },
    [projectId, onTitleChange],
  );

  // Initial load + live SSE subscription with clean automatic reconnect.
  useEffect(() => {
    revisionRef.current = -1;
    setState(undefined);
    setLoadError(undefined);
    setActionError(undefined);
    setServerError(undefined);
    setDismissedErrorKey(undefined);
    setDismissedNoticeKey(undefined);
    setIsRunNoticeDetailOpen(false);
    pendingRunRetryRef.current = undefined;
    prevLastErrorRef.current = undefined;
    sawActiveRunSinceErrorRef.current = false;
    setStatusToast(undefined);
    setDrawerTarget(undefined);
    setLightboxCheckId(undefined);
    setLightboxZoomActual(false);
    savedScrollTopRef.current = 0;
    tabScrollTopsRef.current = { findings: 0, hypotheses: 0, recommendations: 0 };
    detailOriginTabRef.current = "findings";
    setFocusedAskClaimId(undefined);
    setRecentlyAddedFiles([]);
    setConfirmingRemoveSource(undefined);
    setBusySourceRecIds(new Set());
    setIsSourcesOpen(false);
    setIsWhatChangedOpen(false);
    setActiveTab("draft");
    setActiveDocTab("findings");
    setSelectedQuestionId("q-1");

    let isActive = true;
    let unsubscribe: (() => void) | undefined;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

    const loadSnapshot = () => {
      readV2Project(projectId).then(
        (loaded) => {
          if (!isActive) return;
          adoptState(loaded);
          setIsReconnecting(false);
        },
        (err: Error) => {
          if (!isActive) return;
          setLoadError(err.message);
        },
      );
    };

    const connectSse = () => {
      if (!isActive) return;
      unsubscribe?.();
      unsubscribe = subscribeV2ProjectEvents(
        projectId,
        (next) => {
          if (!isActive) return;
          setIsReconnecting(false);
          adoptState(next);
        },
        () => {
          if (!isActive) return;
          setIsReconnecting(true);
          unsubscribe?.();
          unsubscribe = undefined;
          clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(() => {
            if (!isActive) return;
            loadSnapshot();
            connectSse();
          }, SSE_RECONNECT_DELAY_MS);
        },
      );
    };

    loadSnapshot();
    connectSse();

    return () => {
      isActive = false;
      clearTimeout(reconnectTimer);
      unsubscribe?.();
    };
  }, [projectId, adoptState]);

  // Countdown tick while Full Auto is running.
  useEffect(() => {
    if (!state?.autopilot.isRunning) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [state?.autopilot.isRunning]);

  // Fall back to Results view if all figures disappear.
  useEffect(() => {
    if (activeTab === "figures" && state !== undefined && state.figures.length === 0) {
      setActiveTab("draft");
    }
  }, [activeTab, state]);

  // Reset lightbox zoom whenever a different figure is opened.
  useEffect(() => {
    setLightboxZoomActual(false);
  }, [lightboxCheckId]);

  const lightboxFigures = useMemo(() => {
    const withUrl = (state?.figures ?? []).filter((fig) => fig.figureUrl !== undefined);
    if (state === undefined || withUrl.length <= 1) return withUrl;

    const activeClaims = state.evaluated.claims.filter((c) => c.claim.retiredAt === undefined);
    const isUntestedHypothesis = (c: (typeof activeClaims)[number]): boolean =>
      isHypothesisClaim(c, state.evaluated.project.checks, state.evaluated.checkFreshness);

    const directFindings = activeClaims.filter(
      (c) =>
        !isUntestedHypothesis(c) &&
        (c.claim.relevanceRole === undefined || c.claim.relevanceRole === "direct"),
    );
    const limitationFindings = activeClaims.filter(
      (c) => !isUntestedHypothesis(c) && c.claim.relevanceRole === "limitation",
    );
    const alternativeFindings = activeClaims.filter(
      (c) => !isUntestedHypothesis(c) && c.claim.relevanceRole === "alternative",
    );
    const hypothesisClaims = activeClaims.filter((c) => isUntestedHypothesis(c));
    const backgroundFindings = activeClaims.filter(
      (c) => !isUntestedHypothesis(c) && c.claim.relevanceRole === "background",
    );

    const roleOrder: Record<string, number> = {
      primary: 0,
      replication: 1,
      control: 2,
      "break-it": 3,
      context: 4,
    };

    const visualRank = new Map<string, number>();
    let rank = 0;
    for (const c of [
      ...directFindings,
      ...limitationFindings,
      ...alternativeFindings,
      ...hypothesisClaims,
      ...backgroundFindings,
    ]) {
      const sortedLinks = [...c.claim.evidence].sort(
        (a, b) => (roleOrder[a.role] ?? 9) - (roleOrder[b.role] ?? 9),
      );
      for (const link of sortedLinks) {
        if (!visualRank.has(link.checkId)) {
          visualRank.set(link.checkId, rank++);
        }
      }
    }

    return withUrl
      .map((fig, idx) => ({
        fig,
        idx,
        rank: visualRank.get(fig.checkId) ?? Number.MAX_SAFE_INTEGER,
      }))
      .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.idx - b.idx))
      .map(({ fig }) => fig);
  }, [state]);

  const activeLightboxIndex = useMemo(() => {
    if (lightboxCheckId === undefined) return -1;
    return lightboxFigures.findIndex((fig) => fig.checkId === lightboxCheckId);
  }, [lightboxCheckId, lightboxFigures]);

  const activeLightboxFigure =
    activeLightboxIndex >= 0 ? lightboxFigures[activeLightboxIndex] : undefined;
  const isLightboxOpen =
    activeLightboxFigure !== undefined && activeLightboxFigure.figureUrl !== undefined;

  const openFigureLightbox = useCallback((checkId: string) => {
    if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body) {
      lightboxTriggerRef.current = document.activeElement;
    }
    setLightboxCheckId(checkId);
  }, []);

  useEffect(() => {
    if (isLightboxOpen && !wasLightboxOpenRef.current) {
      requestAnimationFrame(() => {
        const dialog = lightboxDialogRef.current;
        if (dialog === null) return;
        const closeBtn = dialog.querySelector<HTMLElement>(
          'button[aria-label="Close figure viewer"]',
        );
        const firstBtn = dialog.querySelector<HTMLElement>("button:not([disabled])");
        (closeBtn ?? firstBtn ?? dialog).focus();
      });
    } else if (!isLightboxOpen && wasLightboxOpenRef.current) {
      const trigger = lightboxTriggerRef.current;
      lightboxTriggerRef.current = null;
      if (trigger !== null && trigger.isConnected) {
        requestAnimationFrame(() => {
          trigger.focus({ preventScroll: true });
        });
      }
    }
    wasLightboxOpenRef.current = isLightboxOpen;
  }, [isLightboxOpen]);

  useEffect(() => {
    if (lightboxCheckId === undefined) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setLightboxCheckId(undefined);
      } else if (event.key === "Tab") {
        const dialog = lightboxDialogRef.current;
        if (dialog === null) return;
        const focusables = Array.from(
          dialog.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((el) => el.offsetParent !== null);
        if (focusables.length === 0) {
          event.preventDefault();
          dialog.focus();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement;
        if (event.shiftKey) {
          if (active === first || !dialog.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last || !dialog.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      } else if (event.key === "ArrowLeft" && lightboxFigures.length > 1) {
        event.preventDefault();
        event.stopPropagation();
        const prevIdx =
          activeLightboxIndex <= 0 ? lightboxFigures.length - 1 : activeLightboxIndex - 1;
        setLightboxCheckId(lightboxFigures[prevIdx]?.checkId);
      } else if (event.key === "ArrowRight" && lightboxFigures.length > 1) {
        event.preventDefault();
        event.stopPropagation();
        const nextIdx =
          activeLightboxIndex < 0 || activeLightboxIndex >= lightboxFigures.length - 1
            ? 0
            : activeLightboxIndex + 1;
        setLightboxCheckId(lightboxFigures[nextIdx]?.checkId);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [lightboxCheckId, lightboxFigures, activeLightboxIndex]);

  const handleChangeDocTab = useCallback((nextTab: DocTab) => {
    const prevTab = activeDocTabRef.current;
    if (prevTab !== nextTab) {
      tabScrollTopsRef.current[prevTab] = workspaceMainRef.current?.scrollTop ?? 0;
    }
    setActiveDocTab(nextTab);
    requestAnimationFrame(() => {
      if (workspaceMainRef.current !== null) {
        workspaceMainRef.current.scrollTop = tabScrollTopsRef.current[nextTab] ?? 0;
      }
    });
  }, []);

  const openDetailView = useCallback(
    (target: DrawerTarget) => {
      if (drawerTarget === undefined && activeTab === "draft") {
        const currentTab = activeDocTabRef.current;
        const currentTop = workspaceMainRef.current?.scrollTop ?? 0;
        detailOriginTabRef.current = currentTab;
        savedScrollTopRef.current = currentTop;
        tabScrollTopsRef.current[currentTab] = currentTop;
      }
      if (target.claimId !== undefined) {
        lastInspectedClaimIdRef.current = target.claimId;
        setFocusedAskClaimId(target.claimId);
      }
      setDrawerTarget(target);
      setActiveTab("draft");
      requestAnimationFrame(() => {
        if (workspaceMainRef.current !== null && target.checkId === undefined) {
          workspaceMainRef.current.scrollTop = 0;
        }
      });
    },
    [drawerTarget, activeTab],
  );

  const closeDetailView = useCallback(() => {
    const originTab = detailOriginTabRef.current;
    const restoreTop = tabScrollTopsRef.current[originTab] ?? savedScrollTopRef.current;
    const restoreClaimId = lastInspectedClaimIdRef.current ?? drawerTarget?.claimId;
    setActiveDocTab(originTab);
    setDrawerTarget(undefined);
    setFocusedAskClaimId(undefined);
    requestAnimationFrame(() => {
      if (workspaceMainRef.current !== null) {
        workspaceMainRef.current.scrollTop = restoreTop;
      }
      if (restoreClaimId !== undefined) {
        const cardEl = document.getElementById(`v2-claim-${restoreClaimId}`);
        if (cardEl !== null) {
          if (!cardEl.hasAttribute("tabindex")) {
            cardEl.setAttribute("tabindex", "-1");
          }
          cardEl.focus({ preventScroll: true });
        }
      }
    });
  }, [drawerTarget?.claimId]);

  const projectQuestions = useMemo((): ProjectQuestion[] => {
    if (state === undefined) return [];
    const fromResp = state.questions;
    if (fromResp !== undefined && fromResp.length > 0) return fromResp;
    const fromProject = state.evaluated.project.questions;
    if (fromProject !== undefined && fromProject.length > 0) return fromProject;
    const rawAnswer = state.answerSummary ?? state.evaluated.project.answerSummary;
    const rawPrevious = state.previousQuestion ?? state.evaluated.project.previousQuestion;
    if (
      state.evaluated.project.question.trim() !== "" ||
      (rawAnswer !== undefined && rawAnswer.trim() !== "")
    ) {
      return [
        {
          id: "q-1",
          text: state.evaluated.project.question,
          ...(rawAnswer !== undefined ? { answerSummary: rawAnswer } : {}),
          ...(rawPrevious !== undefined ? { previousQuestion: rawPrevious } : {}),
          createdAt: state.evaluated.project.createdAt,
          updatedAt: state.evaluated.project.updatedAt,
        },
      ];
    }
    return [];
  }, [state]);

  const primaryQuestionId = projectQuestions[0]?.id ?? "q-1";
  const effectiveSelectedQuestionId: string | "all" =
    projectQuestions.length >= 2 && selectedQuestionId === "all"
      ? "all"
      : selectedQuestionId !== "all" && projectQuestions.some((q) => q.id === selectedQuestionId)
        ? selectedQuestionId
        : primaryQuestionId;

  const activeQuestion = useMemo(
    () =>
      effectiveSelectedQuestionId === "all"
        ? undefined
        : (projectQuestions.find((q) => q.id === effectiveSelectedQuestionId) ?? projectQuestions[0]),
    [effectiveSelectedQuestionId, projectQuestions],
  );

  const activeQuestionId = effectiveSelectedQuestionId === "all" ? undefined : activeQuestion?.id;

  const { mainFindingIds, backgroundFindingIds, hypothesisIds } = useMemo(() => {
    if (state === undefined) {
      return {
        mainFindingIds: [] as string[],
        backgroundFindingIds: [] as string[],
        hypothesisIds: [] as string[],
      };
    }
    const relevanceRank: Record<string, number> = {
      direct: 0,
      limitation: 1,
      alternative: 2,
      background: 3,
    };
    const filterByQuestion = projectQuestions.length >= 2 && effectiveSelectedQuestionId !== "all";
    const main: typeof state.evaluated.claims = [];
    const bg: string[] = [];
    const hypotheses: string[] = [];
    for (const item of state.evaluated.claims) {
      if (item.claim.retiredAt !== undefined) continue;
      if (
        filterByQuestion &&
        !getClaimQuestionIds(item.claim, primaryQuestionId).includes(effectiveSelectedQuestionId)
      ) {
        continue;
      }
      if (isHypothesisClaim(item, state.evaluated.project.checks, state.evaluated.checkFreshness)) {
        hypotheses.push(item.claim.id);
      } else if (item.claim.relevanceRole === "background") {
        bg.push(item.claim.id);
      } else {
        main.push(item);
      }
    }
    main.sort(
      (a, b) =>
        (relevanceRank[a.claim.relevanceRole ?? "direct"] ?? 0) -
        (relevanceRank[b.claim.relevanceRole ?? "direct"] ?? 0),
    );
    return {
      mainFindingIds: main.map((item) => item.claim.id),
      backgroundFindingIds: bg,
      hypothesisIds: hypotheses,
    };
  }, [state, projectQuestions.length, effectiveSelectedQuestionId, primaryQuestionId]);

  const navigableClaimIds = useMemo(() => {
    const currentId = drawerTarget?.claimId;
    if (currentId !== undefined) {
      if (mainFindingIds.includes(currentId)) return mainFindingIds;
      if (hypothesisIds.includes(currentId)) return hypothesisIds;
      if (backgroundFindingIds.includes(currentId)) return backgroundFindingIds;
    }
    return mainFindingIds;
  }, [drawerTarget?.claimId, mainFindingIds, backgroundFindingIds, hypothesisIds]);

  const currentNavIndex = useMemo(() => {
    if (drawerTarget?.claimId === undefined) return -1;
    return navigableClaimIds.indexOf(drawerTarget.claimId);
  }, [drawerTarget?.claimId, navigableClaimIds]);

  const navigateDetailByOffset = useCallback(
    (delta: -1 | 1) => {
      if (currentNavIndex < 0) return;
      const nextIdx = currentNavIndex + delta;
      if (nextIdx < 0 || nextIdx >= navigableClaimIds.length) return;
      const nextId = navigableClaimIds[nextIdx];
      if (nextId !== undefined) {
        openDetailView({ claimId: nextId, tab: "evidence" });
        if (workspaceMainRef.current !== null) {
          workspaceMainRef.current.scrollTop = 0;
        }
      }
    },
    [currentNavIndex, navigableClaimIds, openDetailView],
  );

  useEffect(() => {
    if (drawerTarget?.claimId === undefined || navigableClaimIds.length <= 1) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      if (lightboxCheckId !== undefined || document.querySelector(".v2-lightbox-backdrop") !== null) return;
      if (
        document.querySelector(
          ".v2-detail-inline-form, .v2-dismiss-inline-form, .v2-planned-test-edit-form",
        ) !== null
      ) {
        return;
      }
      const activeEl = document.activeElement as HTMLElement | null;
      if (
        activeEl !== null &&
        (activeEl.tagName === "INPUT" ||
          activeEl.tagName === "TEXTAREA" ||
          activeEl.tagName === "SELECT" ||
          activeEl.isContentEditable)
      ) {
        return;
      }
      const idx = navigableClaimIds.indexOf(drawerTarget.claimId!);
      if (idx < 0) return;
      const nextIdx =
        event.key === "ArrowRight"
          ? Math.min(navigableClaimIds.length - 1, idx + 1)
          : Math.max(0, idx - 1);
      if (nextIdx === idx) return;
      event.preventDefault();
      const nextId = navigableClaimIds[nextIdx]!;
      openDetailView({ claimId: nextId, tab: "evidence" });
      if (workspaceMainRef.current !== null) {
        workspaceMainRef.current.scrollTop = 0;
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [drawerTarget?.claimId, navigableClaimIds, lightboxCheckId, openDetailView]);

  const handleOpenSourcesForData = useCallback(() => {
    setIsSourcesOpen(true);
    setIsFocusOpen(false);
    setIsAutopilotOpen(false);
    requestAnimationFrame(() => {
      if (workspaceMainRef.current !== null) {
        workspaceMainRef.current.scrollTop = 0;
      }
    });
  }, []);

  const effectiveChoice = useMemo(() => {
    if (localChoice !== undefined) return localChoice;
    if (state?.agentProgramChoice !== undefined) return state.agentProgramChoice;
    return resolveInitialHomeChoice(setup.reports, undefined);
  }, [localChoice, state?.agentProgramChoice, setup.reports]);

  const activeAskClaimId = focusedAskClaimId ?? drawerTarget?.claimId;
  const activeAskClaim = useMemo(() => {
    if (activeAskClaimId === undefined || state === undefined) return undefined;
    const found = state.evaluated.claims.find((item) => item.claim.id === activeAskClaimId);
    if (found === undefined || found.claim.retiredAt !== undefined) return undefined;
    if (activeQuestionId !== undefined) {
      const qIds =
        found.claim.questionIds && found.claim.questionIds.length > 0
          ? found.claim.questionIds
          : [primaryQuestionId];
      if (!qIds.includes(activeQuestionId)) return undefined;
    }
    return found;
  }, [activeAskClaimId, activeQuestionId, primaryQuestionId, state]);

  useEffect(() => {
    if (focusedAskClaimId === undefined || state === undefined) return;
    const found = state.evaluated.claims.find((item) => item.claim.id === focusedAskClaimId);
    if (found === undefined || found.claim.retiredAt !== undefined) {
      setFocusedAskClaimId(undefined);
      return;
    }
    if (activeQuestionId !== undefined) {
      const qIds =
        found.claim.questionIds && found.claim.questionIds.length > 0
          ? found.claim.questionIds
          : [primaryQuestionId];
      if (!qIds.includes(activeQuestionId)) {
        setFocusedAskClaimId(undefined);
      }
    }
  }, [focusedAskClaimId, activeQuestionId, primaryQuestionId, state]);

  const handleSelectQuestionTab = useCallback(
    (nextQuestionId: string | "all") => {
      setSelectedQuestionId(nextQuestionId);
      if (nextQuestionId !== "all" && state !== undefined) {
        if (focusedAskClaimId !== undefined) {
          const found = state.evaluated.claims.find((item) => item.claim.id === focusedAskClaimId);
          const qIds =
            found?.claim.questionIds && found.claim.questionIds.length > 0
              ? found.claim.questionIds
              : [primaryQuestionId];
          if (found === undefined || !qIds.includes(nextQuestionId)) {
            setFocusedAskClaimId(undefined);
          }
        }
      }
    },
    [focusedAskClaimId, primaryQuestionId, state],
  );

  const { localSources, fetchedSources } = useMemo(() => {
    const local: V2SourceInfo[] = [];
    const fetched: V2SourceInfo[] = [];
    const seenFetchedPaths = new Set<string>();
    const fetchedMetaByPath = new Map(
      (state?.evaluated.project.fetchedSources ?? []).map((rec) => [rec.relPath, rec]),
    );
    for (const src of state?.sources ?? []) {
      const meta = src.fetchedMeta ?? fetchedMetaByPath.get(src.name);
      if (src.origin === "fetched" || meta !== undefined) {
        seenFetchedPaths.add(src.name);
        if (meta !== undefined) seenFetchedPaths.add(meta.relPath);
        fetched.push(
          meta !== undefined && src.fetchedMeta === undefined
            ? { ...src, origin: "fetched", fetchedMeta: meta }
            : src,
        );
      } else {
        local.push(src);
      }
    }
    for (const rec of state?.evaluated.project.fetchedSources ?? []) {
      if (seenFetchedPaths.has(rec.relPath)) continue;
      seenFetchedPaths.add(rec.relPath);
      const ext = rec.relPath.toLowerCase();
      const kind: V2SourceInfo["kind"] =
        rec.kind === "paper" || ext.endsWith(".pdf")
          ? "pdf"
          : ext.endsWith(".tsv")
            ? "tsv"
            : ext.endsWith(".csv")
              ? "csv"
              : "other";
      fetched.push({
        name: rec.relPath,
        sizeBytes: rec.sizeBytes,
        kind,
        sha256: rec.sha256,
        origin: "fetched",
        fetchedMeta: rec,
      });
    }
    return { localSources: local, fetchedSources: fetched };
  }, [state?.sources, state?.evaluated.project.fetchedSources]);

  async function handleChooseAgentProgram(nextChoice: AgentProgramChoice) {
    setLocalChoice(nextChoice);
    beginAction();
    try {
      const updated = await updateV2Meta(projectId, { choice: nextChoice });
      adoptState(updated);
    } catch (err) {
      failAction((err as Error).message);
    }
  }

  async function handleAddSourcePaths(filePaths: string[]) {
    if (filePaths.length === 0) return;
    beginAction();
    try {
      const result = await addV2Sources(projectId, filePaths);
      adoptState(result.state);
      if (result.addedFiles.length > 0) {
        setRecentlyAddedFiles((prev) => [...new Set([...prev, ...result.addedFiles])]);
      }
    } catch (err) {
      failAction((err as Error).message);
    }
  }

  function handleChooseFiles() {
    const choose = window.deepDive?.chooseFiles;
    if (typeof choose !== "function") {
      failAction("Open the desktop app to choose source files from disk.");
      return;
    }
    beginAction();
    choose().then(
      (chosenPaths) => {
        if (chosenPaths.length > 0) void handleAddSourcePaths(chosenPaths);
      },
      (err: Error) => failAction(err.message),
    );
  }

  async function runReadNewFiles(fileNames: string[]) {
    if (fileNames.length === 0 || isReadingNewFiles) return;
    setIsReadingNewFiles(true);
    const retry = () => runReadNewFiles(fileNames);
    beginAction(retry);
    try {
      const result = await readNewV2Sources(projectId, fileNames, effectiveChoice);
      adoptState(result.state);
      setRecentlyAddedFiles([]);
    } catch (err) {
      failAction((err as Error).message, retry);
    } finally {
      setIsReadingNewFiles(false);
    }
  }

  async function handleReadNewFiles() {
    await runReadNewFiles([...recentlyAddedFiles]);
  }

  async function handleRemoveSource(sourceName: string) {
    setConfirmingRemoveSource((current) => (current === sourceName ? undefined : current));
    setRemovingSources((prev) => new Set(prev).add(sourceName));
    beginAction();
    try {
      const updated = await removeV2Source(projectId, sourceName);
      adoptState(updated);
      setRecentlyAddedFiles((prev) => prev.filter((name) => name !== sourceName));
      showToast(`Removed ${sourceName}.`);
    } catch (err) {
      failAction((err as Error).message);
    } finally {
      setRemovingSources((prev) => {
        const next = new Set(prev);
        next.delete(sourceName);
        return next;
      });
    }
  }

  async function handleSearchPapers() {
    if (isSearchingPapers) return;
    setIsSearchingPapers(true);
    const retry = () => handleSearchPapers();
    beginAction(retry);
    try {
      const result = await searchV2Sources(projectId, {
        kind: "papers",
        ...(activeQuestionId !== undefined ? { questionId: activeQuestionId } : {}),
        ...(effectiveChoice !== undefined ? { choice: effectiveChoice } : {}),
      });
      adoptState(result.state);
    } catch (err) {
      failAction((err as Error).message, retry);
    } finally {
      setIsSearchingPapers(false);
    }
  }

  async function handleSearchForClaim(claimId: string, kind: "papers" | "data" | "any" = "data") {
    const retry = () => handleSearchForClaim(claimId, kind);
    beginAction(retry);
    try {
      const searchQuestionId = resolveQuestionIdForClaim(claimId);
      const result = await searchV2Sources(projectId, {
        claimId,
        kind,
        recommendOnly: true,
        ...(searchQuestionId !== undefined ? { questionId: searchQuestionId } : {}),
        ...(effectiveChoice !== undefined ? { choice: effectiveChoice } : {}),
      });
      adoptState(result.state);
    } catch (err) {
      failAction((err as Error).message, retry);
    }
  }

  function handleDragEnter(event: DragEvent) {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setIsDragOver(true);
  }

  function handleDragOver(event: DragEvent) {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
  }

  function handleDragLeave(event: DragEvent) {
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragOver(false);
    }
  }

  function handleDrop(event: DragEvent) {
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = 0;
    setIsDragOver(false);
    const { sourcePaths, refusal } = readDroppedFiles(event.dataTransfer);
    if (refusal !== undefined) failAction(refusal);
    if (sourcePaths.length > 0) void handleAddSourcePaths(sourcePaths);
  }

  async function handleExport() {
    if (isExporting) return;
    beginAction();
    const chooseFolder = window.deepDive?.chooseExportFolder;
    let destinationFolder: string | null = null;
    if (typeof chooseFolder === "function") {
      try {
        destinationFolder = await chooseFolder();
      } catch (err) {
        failAction((err as Error).message);
        return;
      }
    } else {
      destinationFolder = window.prompt("Enter destination folder path for export:");
    }
    if (destinationFolder === null || destinationFolder.trim() === "") return;

    setIsExporting(true);
    try {
      const result = await exportV2Project(projectId, destinationFolder.trim());
      setExportToast(result);
    } catch (err) {
      failAction((err as Error).message);
    } finally {
      setIsExporting(false);
    }
  }

  async function handleOpenExportFolder(folderPath: string) {
    const openFolder = window.deepDive?.openExportFolder;
    if (typeof openFolder !== "function") return;
    beginAction();
    try {
      await openFolder(folderPath);
    } catch (err) {
      failAction((err as Error).message);
    }
  }

  async function handleUpdateMeta(patch: { title?: string; question?: string; scopeNotes?: string }) {
    beginAction();
    const updated = await updateV2Meta(projectId, patch);
    adoptState(updated);
  }

  async function handleSelectQuestion(question: string) {
    const trimmed = question.trim();
    if (trimmed === "") return;
    const retry = () => handleSelectQuestion(trimmed);
    beginAction(retry);
    try {
      const updated = await selectV2Question(projectId, {
        question: trimmed,
        startRun: true,
        ...(effectiveChoice !== undefined ? { choice: effectiveChoice } : {}),
      });
      adoptState(updated);
    } catch (err) {
      failAction((err as Error).message, retry);
      throw err;
    }
  }

  async function handleTestAllNextTests() {
    const retry = () => handleTestAllNextTests();
    beginAction(retry);
    try {
      const updated = await testAllV2NextTests(projectId, {
        ...(activeQuestionId !== undefined ? { questionId: activeQuestionId } : {}),
        ...(effectiveChoice !== undefined ? { choice: effectiveChoice } : {}),
      });
      adoptState(updated);
    } catch (err) {
      failAction((err as Error).message, retry);
      throw err;
    }
  }

  async function handleRerunStaleChecks(claimId?: string) {
    if (state === undefined) return;
    beginAction();

    const targetCheckIds: string[] = [];
    const seen = new Set<string>();
    const addIfRunnableTarget = (checkId: string) => {
      if (seen.has(checkId)) return;
      const check = state.evaluated.project.checks[checkId];
      if (check === undefined || check.kind !== "data") return;
      if (state.evaluated.checkFreshness[checkId]?.isCorrupt === true) return;
      const isStale =
        check.verdict === "stale" || state.evaluated.checkFreshness[checkId]?.isStale === true;
      const isFailed = check.verdict === "failed";
      if (isStale || isFailed) {
        seen.add(checkId);
        targetCheckIds.push(checkId);
      }
    };

    const collectFromClaim = (target: (typeof state.evaluated.claims)[number]) => {
      for (const link of target.claim.evidence) {
        addIfRunnableTarget(link.checkId);
      }
      for (const broken of target.brokenValueRefs) {
        for (const id of extractPlaceholderCheckIds(broken)) {
          addIfRunnableTarget(id);
        }
      }
      for (const id of extractPlaceholderCheckIds(target.claim.text)) {
        addIfRunnableTarget(id);
      }
    };

    if (claimId !== undefined) {
      const target = state.evaluated.claims.find((item) => item.claim.id === claimId);
      if (target !== undefined) {
        collectFromClaim(target);
      }
    } else {
      const filterByQuestion = projectQuestions.length >= 2 && effectiveSelectedQuestionId !== "all";
      for (const item of state.evaluated.claims) {
        if (item.claim.retiredAt !== undefined) continue;
        if (
          filterByQuestion &&
          !getClaimQuestionIds(item.claim, primaryQuestionId).includes(effectiveSelectedQuestionId)
        ) {
          continue;
        }
        collectFromClaim(item);
      }
      const activeAnswerTexts: Array<string | undefined> =
        effectiveSelectedQuestionId === "all"
          ? projectQuestions.map((q) => q.answerSummary)
          : [
              activeQuestion?.answerSummary ??
                state.answerSummary ??
                state.evaluated.project.answerSummary,
            ];
      for (const answerText of activeAnswerTexts) {
        for (const id of extractPlaceholderCheckIds(answerText)) {
          addIfRunnableTarget(id);
        }
      }
    }

    if (targetCheckIds.length === 0) {
      failAction(
        claimId !== undefined
          ? "No runnable stale or failed data checks are attached to this finding."
          : "No runnable stale data checks need a rerun in this question.",
      );
      return;
    }

    let latestState: V2ProjectStateResponse | undefined;
    let succeeded = 0;
    let stillFailed = 0;
    let stillStale = 0;
    const stillFailedTitles: string[] = [];
    const errors: string[] = [];
    for (let idx = 0; idx < targetCheckIds.length; idx += 1) {
      const checkId = targetCheckIds[idx]!;
      showToast(`Rerunning check ${idx + 1} of ${targetCheckIds.length}…`, "success", true);
      try {
        const res = await updateV2CheckParams(projectId, checkId, {});
        latestState = res.state;
        const returnedCheck = res.check;
        const returnedIsStale =
          returnedCheck.verdict === "stale" ||
          res.state.evaluated.checkFreshness[checkId]?.isStale === true;
        if (returnedCheck.verdict === "failed") {
          stillFailed += 1;
          stillFailedTitles.push(returnedCheck.title || checkId);
        } else if (returnedIsStale) {
          stillStale += 1;
        } else {
          succeeded += 1;
        }
      } catch (err) {
        errors.push((err as Error).message);
      }
    }

    if (latestState !== undefined) {
      adoptState(latestState);
    }
    const retryRerun = () => handleRerunStaleChecks(claimId);
    if (errors.length > 0 && stillFailed > 0) {
      const totalFailed = errors.length + stillFailed;
      failAction(
        succeeded > 0
          ? `Reran ${succeeded} ${succeeded === 1 ? "test" : "tests"}, but ${totalFailed} still failed (${errors[0]}).`
          : `${totalFailed} test reruns failed (${errors[0]}).`,
        retryRerun,
      );
    } else if (errors.length > 0) {
      failAction(
        succeeded > 0
          ? `Reran ${succeeded} ${succeeded === 1 ? "test" : "tests"}, but ${errors.length} failed to run: ${errors[0]}`
          : errors[0]!,
        retryRerun,
      );
    } else if (stillFailed > 0) {
      const detail = stillFailedTitles.length > 0 ? `: ${stillFailedTitles[0]}` : "";
      failAction(
        succeeded > 0
          ? `Reran ${succeeded} ${succeeded === 1 ? "test" : "tests"}, but ${stillFailed} still failed${detail}.`
          : stillFailed === 1
            ? `Test rerun still failed${detail}.`
            : `${stillFailed} test reruns still failed${detail}.`,
        retryRerun,
      );
    } else if (stillStale > 0) {
      failAction(
        succeeded > 0
          ? `Reran ${succeeded} ${succeeded === 1 ? "test" : "tests"}, but ${stillStale} still need a rerun.`
          : stillStale === 1
            ? "Reran test, but it still needs a rerun."
            : `Reran ${stillStale} tests, but they still need a rerun.`,
        retryRerun,
      );
    } else if (succeeded > 0) {
      showToast(
        succeeded === 1
          ? "Reran 1 check."
          : `Reran ${succeeded} checks.`,
      );
    }
  }

  async function handleAddQuestion(text: string, startRun: boolean) {
    const trimmed = text.trim();
    if (trimmed === "") return;
    const retry = startRun ? () => handleAddQuestion(trimmed, startRun) : undefined;
    beginAction(retry);
    const beforeIds = new Set(projectQuestions.map((q) => q.id));
    try {
      const updated = await addV2ProjectQuestion(projectId, {
        text: trimmed,
        startRun,
        ...(effectiveChoice !== undefined ? { choice: effectiveChoice } : {}),
      });
      adoptState(updated);
      const nextQuestions = updated.questions ?? updated.evaluated.project.questions ?? [];
      const created =
        nextQuestions.find((q) => !beforeIds.has(q.id)) ??
        nextQuestions[nextQuestions.length - 1];
      if (created !== undefined) {
        setSelectedQuestionId(created.id);
      }
    } catch (err) {
      failAction((err as Error).message, retry);
      throw err;
    }
  }

  async function handleEditQuestion(questionId: string, text: string) {
    beginAction();
    const persistedQuestions = state?.questions ?? state?.evaluated.project.questions ?? [];
    const hasPersisted = persistedQuestions.some((q) => q.id === questionId);
    try {
      const updated = hasPersisted
        ? await editV2ProjectQuestion(projectId, questionId, { text })
        : await updateV2Meta(projectId, { question: text });
      adoptState(updated);
    } catch (err) {
      failAction((err as Error).message);
      throw err;
    }
  }

  async function handleRecommendSources() {
    const retry = () => handleRecommendSources();
    beginAction(retry);
    try {
      const { state: updated } = await searchV2Sources(projectId, {
        kind: "any",
        recommendOnly: true,
        ...(activeQuestionId !== undefined ? { questionId: activeQuestionId } : {}),
        ...(effectiveChoice !== undefined ? { choice: effectiveChoice } : {}),
      });
      adoptState(updated);
    } catch (err) {
      failAction((err as Error).message, retry);
      throw err;
    }
  }

  async function handleAddRecommendation(recId: string) {
    beginAction();
    const beforeRunIds = new Set((state?.activeRuns ?? []).map((run) => run.id));
    try {
      const res = await addV2Recommendation(projectId, recId, {
        analyze: true,
        ...(activeQuestionId !== undefined ? { questionId: activeQuestionId } : {}),
        ...(effectiveChoice !== undefined ? { choice: effectiveChoice } : {}),
      });
      adoptState(res.state);
      if (res.ok) {
        if (res.alreadyLocal === true) {
          showToast("Already in Sources.");
        } else if (res.analysisError !== undefined && res.analysisError.trim() !== "") {
          showToast(
            `Added to Sources, but analysis could not start: ${res.analysisError.trim()}`,
            "warning",
          );
        } else if (res.queuedForAnalysis === true) {
          showToast("Added. Will be read after the current run.");
        } else if (
          res.analysisStarted === true ||
          res.state.activeRuns.some((run) => !beforeRunIds.has(run.id))
        ) {
          showToast("Added and started reading.");
        } else {
          showToast("Added to Sources.");
        }
      } else if (res.reason) {
        showToast(`Could not download directly (${res.reason}). Use Open instead.`, "warning");
      }
    } catch (err) {
      failAction((err as Error).message);
      throw err;
    }
  }

  async function handleDismissRecommendation(recId: string) {
    beginAction();
    try {
      const updated = await dismissV2Recommendation(projectId, recId);
      adoptState(updated);
    } catch (err) {
      failAction((err as Error).message);
    }
  }

  async function handleResolveQuestionSuggestion(action: V2QuestionSuggestionRequest["action"]) {
    beginAction();
    const currentSuggestion = state?.questionSuggestion ?? state?.evaluated.project.questionSuggestion;
    const beforeIds = new Set(projectQuestions.map((q) => q.id));
    try {
      const updated = await resolveV2QuestionSuggestion(projectId, {
        action,
        ...(action !== "revert" && currentSuggestion?.id !== undefined
          ? { suggestionId: currentSuggestion.id }
          : {}),
        ...(activeQuestionId !== undefined ? { questionId: activeQuestionId } : {}),
        ...(action === "add-and-run" && effectiveChoice !== undefined ? { choice: effectiveChoice } : {}),
      });
      adoptState(updated);
      if (action === "add-and-run") {
        const nextQuestions = updated.questions ?? updated.evaluated.project.questions ?? [];
        const created =
          nextQuestions.find((q) => !beforeIds.has(q.id)) ??
          nextQuestions[nextQuestions.length - 1];
        if (created !== undefined) {
          setSelectedQuestionId(created.id);
        }
      }
    } catch (err) {
      failAction((err as Error).message);
      throw err;
    }
  }

  async function handleEditClaim(claimId: string, text: string) {
    beginAction();
    const updated = await editV2Claim(projectId, claimId, { text });
    adoptState(updated);
  }

  async function handleUpdatePlannedTests(
    claimId: string,
    plannedTests: Array<{ id?: string; text: string; role?: PlannedTestRole }>,
  ) {
    beginAction();
    try {
      const updated = await editV2Claim(projectId, claimId, { plannedTests });
      adoptState(updated);
    } catch (err) {
      failAction((err as Error).message);
      throw err;
    }
  }

  async function handleRunPlannedTests(claimId: string) {
    const retry = () => handleRunPlannedTests(claimId);
    beginAction(retry);
    try {
      const updated = await askV2Project(projectId, {
        prompt: "Run the planned tests for this hypothesis against the available files and record the results.",
        claimId,
        isHypothesis: true,
        allowWebSearch: false,
        ...(activeQuestionId !== undefined ? { questionId: activeQuestionId } : {}),
        ...(effectiveChoice !== undefined ? { choice: effectiveChoice } : {}),
      });
      adoptState(updated);
    } catch (err) {
      failAction((err as Error).message, retry);
      throw err;
    }
  }

  async function handlePinClaim(claimId: string, pinned: boolean) {
    beginAction();
    try {
      const updated = await pinV2Claim(projectId, claimId, pinned);
      adoptState(updated);
      showToast(pinned ? "Pinned finding." : "Unpinned finding.");
    } catch (err) {
      failAction((err as Error).message);
    }
  }

  async function handleDismissClaim(claimId: string, reason?: string) {
    beginAction();
    try {
      const updated = await dismissV2Claim(projectId, claimId, reason);
      adoptState(updated);
      if (focusedAskClaimId === claimId) {
        setFocusedAskClaimId(undefined);
      }
      if (drawerTarget?.claimId === claimId) {
        closeDetailView();
      }
    } catch (err) {
      failAction((err as Error).message);
      throw err;
    }
  }

  async function handleAddGuidance(text: string, claimId?: string) {
    beginAction();
    try {
      const updated = await addV2Guidance(projectId, {
        text,
        ...(claimId !== undefined ? { claimId } : {}),
      });
      adoptState(updated);
    } catch (err) {
      failAction((err as Error).message);
      throw err;
    }
  }

  async function handleDeleteGuidance(guidanceId: string) {
    beginAction();
    try {
      const updated = await deleteV2Guidance(projectId, guidanceId);
      adoptState(updated);
    } catch (err) {
      failAction((err as Error).message);
    }
  }

  async function handleAcceptChange(changeId: string) {
    beginAction();
    try {
      const updated = await acceptV2Change(projectId, changeId);
      adoptState(updated);
    } catch (err) {
      failAction((err as Error).message);
    }
  }

  async function handleRejectChange(changeId: string, reason?: string) {
    beginAction();
    try {
      const updated = await rejectV2Change(projectId, changeId, reason);
      adoptState(updated);
    } catch (err) {
      failAction((err as Error).message);
    }
  }

  function resolveQuestionIdForClaim(
    claimId: string | undefined,
    stateSnapshot: V2ProjectStateResponse | undefined = state,
  ): string | undefined {
    if (claimId === undefined) return activeQuestionId;
    const targetClaim = stateSnapshot?.evaluated.claims.find((item) => item.claim.id === claimId);
    if (targetClaim === undefined) {
      // Newly created claim not yet in React state: fall back to activeQuestionId (or let the server derive from disk).
      return activeQuestionId;
    }
    const targetQuestionIds =
      targetClaim.claim.questionIds && targetClaim.claim.questionIds.length > 0
        ? targetClaim.claim.questionIds
        : [primaryQuestionId];
    if (activeQuestionId !== undefined && targetQuestionIds.includes(activeQuestionId)) {
      return activeQuestionId;
    }
    return targetQuestionIds[0];
  }

  async function handleChallengeClaim(claimId: string) {
    const retry = () => handleChallengeClaim(claimId);
    beginAction(retry);
    try {
      const challengeQuestionId = resolveQuestionIdForClaim(claimId);
      const updated = await triggerV2BreakIt(projectId, claimId, {
        mode: "agent",
        ...(challengeQuestionId !== undefined ? { questionId: challengeQuestionId } : {}),
        ...(effectiveChoice !== undefined ? { choice: effectiveChoice } : {}),
      });
      adoptState(updated);
    } catch (err) {
      failAction((err as Error).message, retry);
    }
  }

  async function handleUpdateRelatedFindings(claimId: string, relatedClaimIds: string[]) {
    beginAction();
    try {
      const updated = await editV2Claim(projectId, claimId, { relatedClaimIds });
      adoptState(updated);
    } catch (err) {
      failAction((err as Error).message);
      throw err;
    }
  }

  async function handlePlanTests(claimId: string, explicitQuestionId?: string) {
    const retry = () => handlePlanTests(claimId, explicitQuestionId);
    beginAction(retry);
    try {
      const planQuestionId = explicitQuestionId ?? resolveQuestionIdForClaim(claimId);
      const updated = await askV2Project(projectId, {
        prompt: "Plan concrete, falsifiable tests for this hypothesis against the available files.",
        claimId,
        isHypothesis: true,
        allowWebSearch: false,
        planOnly: true,
        ...(planQuestionId !== undefined ? { questionId: planQuestionId } : {}),
        ...(effectiveChoice !== undefined ? { choice: effectiveChoice } : {}),
      });
      adoptState(updated);
    } catch (err) {
      failAction((err as Error).message, retry);
      throw err;
    }
  }

  async function handleTestClaim(claimId: string, explicitQuestionId?: string) {
    const retry = () => handleTestClaim(claimId, explicitQuestionId);
    beginAction(retry);
    try {
      const testQuestionId = explicitQuestionId ?? resolveQuestionIdForClaim(claimId);
      const updated = await askV2Project(projectId, {
        prompt: "Test this hypothesis against the available files and record the result.",
        claimId,
        isHypothesis: true,
        allowWebSearch: false,
        ...(testQuestionId !== undefined ? { questionId: testQuestionId } : {}),
        ...(effectiveChoice !== undefined ? { choice: effectiveChoice } : {}),
      });
      adoptState(updated);
    } catch (err) {
      failAction((err as Error).message, retry);
    }
  }

  async function handleAddHypothesis(
    text: string,
    options?: { planTests?: boolean; relatedClaimIds?: string[] },
  ) {
    const trimmed = text.trim();
    if (trimmed === "") return;
    beginAction();
    try {
      const beforeIds = new Set((state?.evaluated.claims ?? []).map((item) => item.claim.id));
      const relatedClaimIds = options?.relatedClaimIds?.filter((id) => id.trim() !== "");
      const addedState = await addV2Claim(projectId, {
        text: trimmed,
        ...(activeQuestionId !== undefined ? { questionId: activeQuestionId } : {}),
        ...(relatedClaimIds !== undefined && relatedClaimIds.length > 0 ? { relatedClaimIds } : {}),
      });
      adoptState(addedState);
      if (options?.planTests === true) {
        const created =
          addedState.evaluated.claims.find((item) => !beforeIds.has(item.claim.id)) ??
          [...addedState.evaluated.claims].reverse().find((item) => item.claim.text.trim() === trimmed);
        if (created !== undefined) {
          const createdQuestionId = resolveQuestionIdForClaim(created.claim.id, addedState);
          try {
            await handlePlanTests(created.claim.id, createdQuestionId);
          } catch (planErr) {
            showToast(
              `Saved hypothesis, but planning could not start: ${(planErr as Error).message}`,
              "warning",
            );
          }
          return;
        }
      }
      showToast("Added hypothesis.");
    } catch (err) {
      failAction((err as Error).message);
      throw err;
    }
  }

  async function handleStartIntake() {
    const retry = () => handleStartIntake();
    beginAction(retry);
    try {
      const updated = await startV2Intake(projectId, effectiveChoice);
      adoptState(updated);
    } catch (err) {
      failAction((err as Error).message, retry);
    }
  }

  async function handleStartDirectionGrill() {
    const retry = () => handleStartDirectionGrill();
    beginAction(retry);
    try {
      const updated = await startV2DirectionGrill(
        projectId,
        effectiveChoice !== undefined ? { choice: effectiveChoice } : {},
      );
      adoptState(updated);
    } catch (err) {
      failAction((err as Error).message, retry);
    }
  }

  async function handleResolveDirectionGrill(req: Omit<V2ResolveDirectionRequest, "choice">) {
    beginAction();
    try {
      const updated = await resolveV2DirectionGrill(projectId, {
        ...req,
        ...(effectiveChoice !== undefined ? { choice: effectiveChoice } : {}),
      });
      adoptState(updated);
    } catch (err) {
      failAction((err as Error).message);
    }
  }

  async function handleStopActiveRun(runId?: string) {
    beginAction();
    try {
      const updated = await stopV2Run(projectId, runId);
      adoptState(updated);
    } catch (err) {
      failAction((err as Error).message);
    }
  }

  async function handleToggleAllowWebSearch(nextAllowWebSearch: boolean) {
    setIsUpdatingSearchSettings(true);
    beginAction();
    try {
      const updated = await updateV2SearchSettings(projectId, nextAllowWebSearch);
      adoptState(updated);
    } catch (err) {
      failAction((err as Error).message);
      throw err;
    } finally {
      setIsUpdatingSearchSettings(false);
    }
  }

  async function handleStartAutopilot(config: V2AutopilotConfig) {
    setIsAutopilotBusy(true);
    const retry = () => handleStartAutopilot(config);
    beginAction(retry);
    try {
      const updated = await startV2Autopilot(projectId, {
        ...config,
        ...(activeQuestionId !== undefined ? { questionId: activeQuestionId } : {}),
      });
      adoptState(updated);
      setIsAutopilotOpen(false);
    } catch (err) {
      failAction((err as Error).message, retry);
      throw err;
    } finally {
      setIsAutopilotBusy(false);
    }
  }

  async function handleStopAutopilot() {
    setIsAutopilotBusy(true);
    beginAction();
    try {
      const updated = await stopV2Autopilot(projectId);
      adoptState(updated);
    } catch (err) {
      failAction((err as Error).message);
    } finally {
      setIsAutopilotBusy(false);
    }
  }

  async function handleUndoFullAuto() {
    if (isUndoingFullAuto) return;
    setIsUndoingFullAuto(true);
    beginAction();
    try {
      const result = await undoV2FullAuto(projectId);
      adoptState(result.state);
      const removedCount = result.restoredChecksRemoved.length;
      showToast(
        removedCount > 0
          ? `Undid last run and removed ${removedCount} generated ${removedCount === 1 ? "check" : "checks"}.`
          : "Undid last run and restored the previous state.",
      );
    } catch (err) {
      failAction((err as Error).message);
    } finally {
      setIsUndoingFullAuto(false);
    }
  }

  async function handleSubmitFocusRule(event: FormEvent) {
    event.preventDefault();
    const trimmed = focusInput.trim();
    if (trimmed === "" || isSavingFocus) return;
    setIsSavingFocus(true);
    try {
      await handleAddGuidance(trimmed);
      setFocusInput("");
    } catch {
      // Action error is already surfaced via handleAddGuidance.
    } finally {
      setIsSavingFocus(false);
    }
  }

  async function submitAskPrompt(
    prompt: string,
    targetQuestionId: string | undefined,
    targetClaimId: string | undefined,
    useWebSearch: boolean,
    clearInputOnSuccess: boolean,
  ) {
    if (prompt === "" || isSendingAsk) return;
    setIsSendingAsk(true);
    const retry = () =>
      submitAskPrompt(prompt, targetQuestionId, targetClaimId, useWebSearch && allowWebSearchRef.current, false);
    beginAction(retry);
    try {
      const resolvedTargetQuestionId = targetQuestionId ?? resolveQuestionIdForClaim(targetClaimId);
      const updated = await askV2Project(projectId, {
        prompt,
        allowWebSearch: useWebSearch,
        ...(resolvedTargetQuestionId !== undefined ? { questionId: resolvedTargetQuestionId } : {}),
        ...(targetClaimId !== undefined ? { claimId: targetClaimId } : {}),
        ...(effectiveChoice !== undefined ? { choice: effectiveChoice } : {}),
      });
      adoptState(updated);
      if (clearInputOnSuccess) {
        setAskPrompt("");
      }
    } catch (err) {
      failAction((err as Error).message, retry);
    } finally {
      setIsSendingAsk(false);
    }
  }

  async function handleSubmitAsk(event: FormEvent) {
    event.preventDefault();
    if (isUpdatingSearchSettings) return;
    const prompt = askPrompt.trim();
    await submitAskPrompt(prompt, activeQuestionId, activeAskClaim?.claim.id, allowWebSearch, true);
  }

  async function handleOpenSourcePage(sourceFile: string, page: number) {
    beginAction();
    try {
      await openV2SourcePage(projectId, sourceFile, page);
    } catch (err) {
      failAction((err as Error).message);
    }
  }

  const persistedBriefing = state?.persistedBriefing;
  const fallbackBriefing = state?.lastBriefing ?? state?.autopilot.lastBriefing;
  const undoAvailable = state?.undoAvailable ?? persistedBriefing?.undoAvailable ?? false;
  const activeRuns = state?.activeRuns ?? [];
  const foregroundRuns = activeRuns.filter((r) => !r.background);
  const hasForegroundRun = foregroundRuns.length > 0;
  const isRunningAnything = hasForegroundRun || state?.autopilot.isRunning === true;
  const primaryActiveRun = foregroundRuns[0];
  const activeWorkerRun = foregroundRuns.find((r) => r.workers !== undefined && r.workers.length > 0);

  function handleStopRuns() {
    if (state?.autopilot.isRunning) {
      void handleStopAutopilot();
    } else {
      void handleStopActiveRun(activeWorkerRun?.id ?? primaryActiveRun?.id ?? activeRuns[0]?.id);
    }
  }
  const primaryActiveRunLabel = useMemo(() => {
    if (state?.autopilot.isRunning) {
      return (
        formatAutopilotStepPlain(
          state.autopilot.currentStep,
          state.evaluated.claims,
          state.evaluated.project.checks,
          state.evaluated.checkFreshness,
        ) ?? "Full Auto running…"
      );
    }
    return primaryActiveRun !== undefined
      ? formatActiveRunLabelPlain(
          primaryActiveRun,
          state?.evaluated.claims,
          state?.evaluated.project.checks,
          state?.evaluated.checkFreshness,
        )
      : undefined;
  }, [
    state?.autopilot.isRunning,
    state?.autopilot.currentStep,
    primaryActiveRun,
    state?.evaluated.claims,
    state?.evaluated.project.checks,
    state?.evaluated.checkFreshness,
  ]);

  const autopilotRemaining = formatRemainingShort(state?.autopilot.deadlineAt, nowMs);
  const guidanceItems = state?.guidance ?? state?.evaluated.project.guidance ?? [];
  const scopeNoteText = state?.evaluated.project.scopeNotes.trim() ?? "";
  const focusRuleCount = guidanceItems.length + (scopeNoteText !== "" ? 1 : 0);
  const allowWebSearch = state?.allowWebSearch ?? false;
  allowWebSearchRef.current = allowWebSearch;

  const resolvedRunSummary = useMemo(() => {
    if (state === undefined) return undefined;
    const raw = state.lastRunSummary ?? persistedBriefing?.oneSentenceAnswer;
    if (raw === undefined || raw.trim() === "") return undefined;
    return resolveTextWithLiveValues(raw, state.evaluated.project.checks, {
      checkFreshness: state.evaluated.checkFreshness,
    }).trim();
  }, [state, persistedBriefing?.oneSentenceAnswer]);

  const whatChangedItems = useMemo((): WhatChangedItem[] => {
    if (state === undefined) return [];
    const items: WhatChangedItem[] = [];
    const seenKeys = new Set<string>();
    const checks = state.evaluated.project.checks;
    const claimById = new Map(state.evaluated.claims.map((c) => [c.claim.id, c]));
    const opts = { checkFreshness: state.evaluated.checkFreshness };

    const pushItem = (item: WhatChangedItem) => {
      const key = `${item.claimId ?? ""}|${item.statusBadge ?? ""}|${item.text}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      items.push(item);
    };

    const stopPlain = formatStopReasonPlain(
      persistedBriefing?.stopReason ?? persistedBriefing?.diff.stopReason ?? fallbackBriefing?.stopReason,
    );
    if (stopPlain !== undefined) {
      pushItem({ text: stopPlain });
    }

    const transitions = persistedBriefing?.diff.statusTransitions ?? fallbackBriefing?.statusTransitions ?? [];
    for (const tr of transitions) {
      const claim = claimById.get(tr.claimId);
      const text =
        claim !== undefined
          ? formatClaimProsePlain(claim, checks, state.evaluated.checkFreshness)
          : resolveTextWithLiveValues(tr.summary, checks, opts).trim() || "Finding updated";

      let statusBadge: string;
      let statusTone: StatusDotTone;
      if (claim !== undefined) {
        const plainTone = resolvePlainOutcomeTone(claim, checks, state.evaluated.checkFreshness);
        const plainLabel = formatPlainOutcomeLabel(claim, checks, state.evaluated.checkFreshness);
        const isUntestedHyp = isHypothesisClaim(claim, checks, state.evaluated.checkFreshness);
        if (tr.beforeStatus === undefined) {
          if (isUntestedHyp) {
            statusBadge = "Hypotheses";
            statusTone = "neutral";
          } else {
            statusBadge = "New findings";
            statusTone = plainOutcomeToDotTone(plainTone);
          }
        } else {
          const beforeLabel = formatClaimStatusTransitionLabel(tr.beforeStatus);
          statusBadge =
            beforeLabel !== plainLabel ? `Changed · ${beforeLabel} → ${plainLabel}` : "Changed";
          statusTone = plainOutcomeToDotTone(plainTone);
        }
      } else {
        statusTone = statusToDotTone(tr.afterStatus);
        statusBadge =
          tr.beforeStatus === undefined
            ? "New findings"
            : tr.afterStatus !== undefined
              ? `Changed · ${formatClaimStatusTransitionLabel(tr.beforeStatus)} → ${formatClaimStatusTransitionLabel(tr.afterStatus)}`
              : "Changed";
      }

      pushItem({
        text,
        statusBadge,
        statusTone,
        ...(claim !== undefined ? { claimId: tr.claimId } : {}),
      });
    }

    if (transitions.length === 0 && persistedBriefing !== undefined) {
      for (const item of persistedBriefing.whatHeld) {
        const claim = claimById.get(item.claimId);
        const text =
          claim !== undefined
            ? formatClaimProsePlain(claim, checks, state.evaluated.checkFreshness)
            : resolveTextWithLiveValues(item.summary, checks, opts);
        pushItem({
          text,
          statusBadge: "Supported",
          statusTone: "good",
          ...(claim !== undefined ? { claimId: item.claimId } : {}),
        });
      }
      for (const item of persistedBriefing.whatRuledOut) {
        const claim = claimById.get(item.claimId);
        const text =
          claim !== undefined
            ? formatClaimProsePlain(claim, checks, state.evaluated.checkFreshness)
            : resolveTextWithLiveValues(item.summary, checks, opts);
        pushItem({
          text,
          statusBadge: "Rejected",
          statusTone: "danger",
          ...(claim !== undefined ? { claimId: item.claimId } : {}),
        });
      }
      for (const item of persistedBriefing.whatCannotBeDecided) {
        const claim = claimById.get(item.claimId);
        const suffix = item.needsData
          ? ` (needs ${resolveTextWithLiveValues(item.needsData, checks, opts)})`
          : "";
        const baseText =
          claim !== undefined
            ? formatClaimProsePlain(claim, checks, state.evaluated.checkFreshness)
            : resolveTextWithLiveValues(item.summary, checks, opts);
        pushItem({
          text: `${baseText}${suffix}`,
          statusBadge: "Needs data",
          statusTone: "warn",
          ...(claim !== undefined ? { claimId: item.claimId } : {}),
        });
      }
    }

    const addedChecks = persistedBriefing?.diff.addedCheckIds ?? fallbackBriefing?.addedCheckIds ?? [];
    if (addedChecks.length > 0 && items.length === 0) {
      pushItem({
        text: `Ran ${addedChecks.length} ${addedChecks.length === 1 ? "check" : "checks"}.`,
      });
    }

    if (persistedBriefing?.runLogSummary && persistedBriefing.runLogSummary.trim() !== "") {
      pushItem({
        text: resolveTextWithLiveValues(persistedBriefing.runLogSummary, checks, opts),
      });
    }

    return items.slice(0, 12);
  }, [state, persistedBriefing, fallbackBriefing]);

  const groupedWhatChanged = useMemo(() => {
    const groups: Array<{
      key: string;
      statusBadge?: string;
      statusTone?: StatusDotTone;
      items: WhatChangedItem[];
    }> = [];
    const byKey = new Map<string, (typeof groups)[number]>();
    for (const item of whatChangedItems) {
      const key = item.statusBadge ?? "__plain__";
      let group = byKey.get(key);
      if (group === undefined) {
        group = {
          key,
          ...(item.statusBadge !== undefined ? { statusBadge: item.statusBadge } : {}),
          ...(item.statusTone !== undefined ? { statusTone: item.statusTone } : {}),
          items: [],
        };
        byKey.set(key, group);
        groups.push(group);
      }
      group.items.push(item);
    }
    return groups;
  }, [whatChangedItems]);

  const hasAnyDocumentContent =
    state !== undefined &&
    (state.evaluated.claims.length > 0 ||
      state.evaluated.project.trackedChanges.some(
        (tc) => tc.status === "pending" && tc.kind === "add-claim",
      ));
  const hasParallelWorkers =
    activeWorkerRun?.workers !== undefined && activeWorkerRun.workers.length > 0;
  const isDirectionRunActive = foregroundRuns.some((r) => r.kind === "direction");
  const activeDirectionBrief = state?.directionBrief ?? state?.evaluated.project.directionBrief;
  const activeSuggestedQuestions =
    state?.suggestedQuestions ?? state?.evaluated.project.suggestedQuestions;
  const isDirectionCardOpen =
    !isDirectionRunActive &&
    activeDirectionBrief?.status === "awaiting-user" &&
    activeDirectionBrief.questions.length > 0;
  const hasLegacyQuestionPicker =
    !isDirectionCardOpen &&
    !isDirectionRunActive &&
    (state?.evaluated.project.question.trim() ?? "") === "" &&
    (activeSuggestedQuestions?.some((q) => q.trim() !== "") ?? false);
  const isShowingInlineEmptyProgress =
    isRunningAnything &&
    activeTab === "draft" &&
    drawerTarget === undefined &&
    !hasAnyDocumentContent &&
    !hasParallelWorkers &&
    (isDirectionRunActive || (!isDirectionCardOpen && !hasLegacyQuestionPicker));

  const rawRunNotice = state?.lastRunNotice;
  const rawRunNoticeKey = rawRunNotice !== undefined ? (rawRunNotice.id ?? rawRunNotice.text) : undefined;
  const visibleRunNotice =
    !isRunningAnything &&
    rawRunNotice !== undefined &&
    rawRunNotice.text.trim() !== "" &&
    dismissedNoticeKey !== rawRunNoticeKey
      ? rawRunNotice
      : undefined;

  const showStatusBar =
    (!isShowingInlineEmptyProgress && isRunningAnything) ||
    (!isRunningAnything &&
      (resolvedRunSummary !== undefined || undoAvailable || visibleRunNotice !== undefined));

  const topBarControls =
    state !== undefined && runBarSlot !== null
      ? createPortal(
          <div className="v2-topbar-controls">
            <div className="v2-hover-explain-anchor">
              <button
                type="button"
                className={isSourcesOpen ? "v2-topbar-btn v2-topbar-btn--active" : "v2-topbar-btn"}
                aria-expanded={isSourcesOpen}
                onClick={() => {
                  setIsSourcesOpen((open) => !open);
                  setIsFocusOpen(false);
                  setIsAutopilotOpen(false);
                }}
              >
                <FileText size={13.5} strokeWidth={1.9} aria-hidden="true" />
                <span className="v2-topbar-btn-label">Sources</span>
                <span className="v2-tab-count">{localSources.length + fetchedSources.length}</span>
              </button>
              {!isSourcesOpen && (
                <div className="v2-hover-explain" role="tooltip">
                  <div className="v2-hover-explain-title">Sources</div>
                  <p className="v2-hover-explain-body">
                    Inspect your dropped files and any papers or datasets found online, add new files, or remove sources from this project.
                  </p>
                </div>
              )}
            </div>

            <div className="v2-focus-anchor v2-hover-explain-anchor" ref={focusAnchorRef}>
              <button
                type="button"
                className={isFocusOpen ? "v2-topbar-btn v2-topbar-btn--active" : "v2-topbar-btn"}
                aria-haspopup="dialog"
                aria-expanded={isFocusOpen}
                onClick={() => {
                  setIsFocusOpen((open) => !open);
                  setIsAutopilotOpen(false);
                }}
              >
                <Compass size={13.5} strokeWidth={1.9} aria-hidden="true" />
                <span className="v2-topbar-btn-label">Focus</span>
                {focusRuleCount > 0 && <span className="v2-tab-count">{focusRuleCount}</span>}
              </button>
              {!isFocusOpen && (
                <div className="v2-hover-explain" role="tooltip">
                  <div className="v2-hover-explain-title">Focus rules</div>
                  <p className="v2-hover-explain-body">
                    Standing instructions applied automatically to every future run—like which subgroups, metrics, or exclusions to keep in mind.
                  </p>
                </div>
              )}
              {isFocusOpen && (
                <div className="v2-focus-popover" role="dialog" aria-label="Focus rules">
                  <div className="v2-focus-popover-head">
                    <div className="v2-focus-popover-heading">
                      <h3 className="v2-focus-popover-title">Focus rules</h3>
                      <p className="v2-focus-popover-subtitle">
                        Standing rules applied automatically to every future run.
                      </p>
                    </div>
                    <button
                      type="button"
                      className="v2-icon-btn"
                      onClick={() => setIsFocusOpen(false)}
                      aria-label="Close Focus rules"
                    >
                      <X size={14} strokeWidth={2} aria-hidden="true" />
                    </button>
                  </div>

                  {focusRuleCount === 0 ? (
                    <p className="v2-focus-popover-empty">
                      No standing rules yet. Add one below to steer all future runs.
                    </p>
                  ) : (
                    <ul className="v2-focus-rules-list">
                      {scopeNoteText !== "" && (() => {
                        const scopeDisplay = resolveTextWithLiveValues(
                          scopeNoteText,
                          state.evaluated.project.checks,
                          { checkFreshness: state.evaluated.checkFreshness },
                        );
                        return (
                          <li className="v2-focus-rule-row">
                            <span className="v2-focus-rule-text">{scopeDisplay}</span>
                            <button
                              type="button"
                              className="v2-icon-btn v2-focus-rule-remove"
                              onClick={() => void handleUpdateMeta({ scopeNotes: "" })}
                              aria-label={`Remove focus: ${scopeDisplay}`}
                            >
                              <X size={13} strokeWidth={2} aria-hidden="true" />
                            </button>
                          </li>
                        );
                      })()}
                      {guidanceItems.map((item) => {
                        const guidanceDisplay = resolveTextWithLiveValues(
                          item.text,
                          state.evaluated.project.checks,
                          { checkFreshness: state.evaluated.checkFreshness },
                        );
                        return (
                          <li key={item.id} className="v2-focus-rule-row">
                            <span className="v2-focus-rule-text">{guidanceDisplay}</span>
                            <button
                              type="button"
                              className="v2-icon-btn v2-focus-rule-remove"
                              onClick={() => void handleDeleteGuidance(item.id)}
                              aria-label={`Remove focus: ${guidanceDisplay}`}
                            >
                              <X size={13} strokeWidth={2} aria-hidden="true" />
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}

                  <form
                    className="v2-focus-add-form"
                    onSubmit={(event) => void handleSubmitFocusRule(event)}
                  >
                    <input
                      type="text"
                      className="v2-input v2-focus-add-input"
                      value={focusInput}
                      onChange={(event) => setFocusInput(event.target.value)}
                      placeholder="Add a standing rule (e.g. ignore mouse data)…"
                      aria-label="Add focus rule"
                    />
                    <button
                      type="submit"
                      className="v2-btn v2-btn--primary v2-btn--sm"
                      disabled={isSavingFocus || focusInput.trim() === ""}
                    >
                      {isSavingFocus ? "Saving…" : "Add"}
                    </button>
                  </form>
                </div>
              )}
            </div>

            {state.figures.length > 0 && (
              <button
                type="button"
                className={activeTab === "figures" ? "v2-topbar-btn v2-topbar-btn--active" : "v2-topbar-btn"}
                aria-pressed={activeTab === "figures"}
                onClick={() => {
                  setDrawerTarget(undefined);
                  setActiveTab((tab) => (tab === "figures" ? "draft" : "figures"));
                }}
              >
                <ImageIcon size={13.5} strokeWidth={1.9} aria-hidden="true" />
                <span className="v2-topbar-btn-label">Figures</span>
                <span className="v2-tab-count">{state.figures.length}</span>
              </button>
            )}

            <div className="v2-autopilot-anchor v2-hover-explain-anchor">
              <button
                type="button"
                className={
                  state.autopilot.isRunning
                    ? "v2-topbar-btn v2-topbar-btn--autopilot-active"
                    : isAutopilotOpen
                      ? "v2-topbar-btn v2-topbar-btn--active"
                      : "v2-topbar-btn"
                }
                aria-haspopup="dialog"
                aria-expanded={isAutopilotOpen}
                onClick={() => {
                  setIsAutopilotOpen((open) => !open);
                  setIsFocusOpen(false);
                }}
              >
                {state.autopilot.isRunning ? (
                  <>
                    <span className="v2-pulse-dot" aria-hidden="true" />
                    <span>Full Auto</span>
                    {autopilotRemaining !== undefined && (
                      <span className="v2-topbar-countdown">{autopilotRemaining}</span>
                    )}
                  </>
                ) : (
                  <>
                    <Sparkles size={13.5} strokeWidth={1.9} aria-hidden="true" />
                    <span>Full Auto</span>
                  </>
                )}
              </button>
              {!isAutopilotOpen && (
                <div className="v2-hover-explain v2-hover-explain--right" role="tooltip">
                  <div className="v2-hover-explain-title">Full Auto</div>
                  <p className="v2-hover-explain-body">
                    Runs autonomously up to your time limit: tests findings against your files, stress-tests them with follow-up checks, compares competing hypotheses, and optionally searches online for missing papers or datasets. Everything it changes can be undone in one click.
                  </p>
                </div>
              )}
              {isAutopilotOpen && (
                <AutopilotPopover
                  autopilot={state.autopilot}
                  question={resolveTextWithLiveValues(
                    activeQuestion?.text ?? state.evaluated.project.question,
                    state.evaluated.project.checks,
                    { checkFreshness: state.evaluated.checkFreshness },
                  )}
                  sources={state.sources}
                  claims={state.evaluated.claims}
                  allowWebSearch={allowWebSearch}
                  choice={effectiveChoice}
                  isBusy={isAutopilotBusy}
                  isUpdatingSearchSettings={isUpdatingSearchSettings}
                  onToggleAllowWebSearch={handleToggleAllowWebSearch}
                  onStart={handleStartAutopilot}
                  onStop={handleStopAutopilot}
                  onClose={() => setIsAutopilotOpen(false)}
                />
              )}
            </div>

            <div className="v2-hover-explain-anchor">
              <button
                type="button"
                className="v2-topbar-btn"
                disabled={isExporting}
                onClick={() => void handleExport()}
              >
                {isExporting ? (
                  <Loader2 size={13.5} className="v2-spin" aria-hidden="true" />
                ) : (
                  <Download size={13.5} strokeWidth={2} aria-hidden="true" />
                )}
                <span className="v2-topbar-btn-label">Export</span>
              </button>
              <div className="v2-hover-explain v2-hover-explain--right" role="tooltip">
                <div className="v2-hover-explain-title">Export bundle</div>
                <p className="v2-hover-explain-body">
                  Saves a standalone reproducible folder containing the draft, figures, runnable Python checks, and a verification script.
                </p>
              </div>
            </div>

            <div className="v2-topbar-picker">
              <AgentProgramPicker
                setup={setup}
                preferredSide="below"
                choice={effectiveChoice}
                onChoose={(choice) => void handleChooseAgentProgram(choice)}
                onOpenChange={setPickerOpen}
                problemLead="The next run cannot start"
              />
            </div>
          </div>,
          runBarSlot,
        )
      : null;

  if (loadError !== undefined && state === undefined) {
    return (
      <div className="v2-workspace-state">
        <div className="v2-empty-box">
          <AlertTriangle size={20} strokeWidth={2} className="v2-error-icon" aria-hidden="true" />
          <h2 className="v2-empty-title">Could not load project</h2>
          <p className="v2-empty-subtitle">{loadError}</p>
          <button type="button" className="v2-btn v2-btn--secondary" onClick={onBack}>
            Back to Projects
          </button>
        </div>
      </div>
    );
  }

  if (state === undefined) {
    return (
      <div className="v2-workspace-state">
        <div className="v2-drawer-loading">
          <Loader2 size={18} className="v2-spin" aria-hidden="true" />
          <span>Loading project…</span>
        </div>
      </div>
    );
  }

  const overviewSummary = state.overviewSummary ?? state.evaluated.project.overviewSummary;
  const suggestedQuestions = state.suggestedQuestions ?? state.evaluated.project.suggestedQuestions;
  const directionBrief = state.directionBrief ?? state.evaluated.project.directionBrief;
  const answerSummary = state.answerSummary ?? state.evaluated.project.answerSummary;
  const questionSuggestion = state.questionSuggestion ?? state.evaluated.project.questionSuggestion;
  const previousQuestion = state.previousQuestion ?? state.evaluated.project.previousQuestion;

  const resolvedPrimaryProgress =
    primaryActiveRun?.progress !== undefined && primaryActiveRun.progress.trim() !== ""
      ? resolveTextWithLiveValues(
          sanitizeProgressMessage(primaryActiveRun.progress, primaryActiveRun.kind),
          state.evaluated.project.checks,
          { checkFreshness: state.evaluated.checkFreshness },
        ).trim()
      : undefined;
  const normalizeStatusText = (text: string): string => text.replace(/[….]+$/, "").trim().toLowerCase();
  const showProgressSuffix =
    resolvedPrimaryProgress !== undefined &&
    (primaryActiveRunLabel === undefined ||
      normalizeStatusText(resolvedPrimaryProgress) !== normalizeStatusText(primaryActiveRunLabel));
  const baseStatusLabel = primaryActiveRunLabel ?? "Running…";
  const runningStatusText = showProgressSuffix
    ? `${baseStatusLabel.replace(/…+$/, "").trimEnd()} — ${resolvedPrimaryProgress}`
    : baseStatusLabel;

  const activeServerErrorKey =
    state.lastError !== undefined ? (serverError?.key ?? `${state.revision}:${state.lastError}`) : undefined;
  const visibleLastError =
    state.lastError !== undefined && activeServerErrorKey !== dismissedErrorKey
      ? state.lastError
      : undefined;
  const rawBannerError = actionError?.message ?? visibleLastError;
  const friendlyBannerError =
    rawBannerError !== undefined ? formatFriendlyRunError(rawBannerError) : undefined;
  const retryBannerAction =
    actionError !== undefined
      ? actionError.retry
      : visibleLastError !== undefined
        ? (serverError?.retry ??
          (state.sources.length > 0 && !hasAnyDocumentContent ? () => handleStartIntake() : undefined))
        : undefined;

  return (
    <div
      className="v2-workspace"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {topBarControls}

      <div className="v2-workspace-body">
        <div className="v2-workspace-main" ref={workspaceMainRef}>
          {isReconnecting && (
            <div className="v2-status-notice" role="status">
              <Loader2 size={13} className="v2-spin" aria-hidden="true" />
              <span>Reconnecting live stream…</span>
            </div>
          )}

          {friendlyBannerError !== undefined && (
            <div className="v2-error-banner" role="alert">
              <AlertTriangle size={14} strokeWidth={2} aria-hidden="true" />
              <span className="v2-error-banner-text">{friendlyBannerError}</span>
              <div className="v2-error-banner-actions">
                {!isRunningAnything && retryBannerAction !== undefined && (
                  <button
                    type="button"
                    className="v2-btn v2-btn--ghost v2-btn--xs"
                    onClick={() => {
                      setActionError(undefined);
                      if (visibleLastError !== undefined && activeServerErrorKey !== undefined) {
                        setDismissedErrorKey(activeServerErrorKey);
                      }
                      void retryBannerAction().catch(() => {});
                    }}
                  >
                    Retry
                  </button>
                )}
                <button
                  type="button"
                  className="v2-btn v2-btn--ghost v2-btn--xs"
                  onClick={() => {
                    if (actionError !== undefined) {
                      setActionError(undefined);
                    }
                    if (visibleLastError !== undefined && activeServerErrorKey !== undefined) {
                      setDismissedErrorKey(activeServerErrorKey);
                    }
                  }}
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}

          {isSourcesOpen && (
            <section className="v2-sources-panel" aria-label="Sources">
              <div className="v2-sources-panel-head">
                <div className="v2-sources-panel-title-group">
                  <h2 className="v2-sources-panel-title">Sources</h2>
                  <span className="v2-count-pill">{localSources.length + fetchedSources.length}</span>
                </div>
                <div className="v2-sources-panel-actions">
                  <button
                    type="button"
                    className="v2-btn v2-btn--secondary v2-btn--xs"
                    onClick={handleChooseFiles}
                  >
                    <Plus size={12} strokeWidth={2.2} aria-hidden="true" />
                    Add from my files
                  </button>
                  <button
                    type="button"
                    className="v2-btn v2-btn--ghost v2-btn--xs"
                    disabled={isSearchingPapers}
                    onClick={() => void handleSearchPapers()}
                  >
                    {isSearchingPapers ? (
                      <Loader2 size={12} className="v2-spin" aria-hidden="true" />
                    ) : (
                      <Search size={12} strokeWidth={2} aria-hidden="true" />
                    )}
                    Search online
                  </button>
                  <button
                    type="button"
                    className="v2-icon-btn"
                    onClick={() => {
                      setIsSourcesOpen(false);
                      setConfirmingRemoveSource(undefined);
                    }}
                    aria-label="Close Sources panel"
                  >
                    <X size={14} strokeWidth={2} aria-hidden="true" />
                  </button>
                </div>
              </div>

              <div className="v2-sources-columns">
                <div className="v2-sources-group">
                  <h3 className="v2-sources-group-title">Your files ({localSources.length})</h3>
                  {localSources.length === 0 ? (
                    <p className="v2-sources-empty">
                      No local files yet. Drop papers and data files here, or click Search online.
                    </p>
                  ) : (
                    <ul className="v2-sources-list">
                      {localSources.map((src) => {
                        const isRemoving = removingSources.has(src.name);
                        const isConfirming = confirmingRemoveSource === src.name;
                        return (
                          <li key={src.name} className="v2-source-row">
                            <SourceKindIcon kind={src.kind} />
                            <div className="v2-source-row-main">
                              <div className="v2-source-row-head">
                                <span className="v2-source-row-name" title={src.name}>{src.name}</span>
                                <span className="v2-source-row-meta">{formatFileSize(src.sizeBytes)}</span>
                              </div>
                              {src.summary !== undefined && src.summary.trim() !== "" && (
                                <p className="v2-source-row-desc">
                                  {resolveTextWithLiveValues(src.summary, state.evaluated.project.checks, {
                                    checkFreshness: state.evaluated.checkFreshness,
                                  })}
                                </p>
                              )}
                            </div>
                            {isConfirming ? (
                              <div className="v2-source-remove-confirm">
                                <button
                                  type="button"
                                  className="v2-btn v2-btn--danger v2-btn--xs"
                                  disabled={isRemoving}
                                  onClick={() => void handleRemoveSource(src.name)}
                                  aria-label={`Confirm remove ${src.name}`}
                                >
                                  {isRemoving ? (
                                    <Loader2 size={11} className="v2-spin" aria-hidden="true" />
                                  ) : (
                                    <Trash2 size={11} strokeWidth={2} aria-hidden="true" />
                                  )}
                                  Confirm remove
                                </button>
                                <button
                                  type="button"
                                  className="v2-btn v2-btn--ghost v2-btn--xs"
                                  disabled={isRemoving}
                                  onClick={() => setConfirmingRemoveSource(undefined)}
                                >
                                  Cancel
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                className="v2-btn v2-btn--ghost v2-btn--xs"
                                disabled={isRemoving}
                                onClick={() => setConfirmingRemoveSource(src.name)}
                                aria-label={`Remove ${src.name}`}
                              >
                                {isRemoving ? (
                                  <Loader2 size={11} className="v2-spin" aria-hidden="true" />
                                ) : (
                                  <Trash2 size={11} strokeWidth={2} aria-hidden="true" />
                                )}
                                Remove
                              </button>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>

                <div className="v2-sources-group">
                  <h3 className="v2-sources-group-title">
                    <Globe size={12} strokeWidth={2} aria-hidden="true" />
                    Found online ({fetchedSources.length})
                  </h3>
                  {fetchedSources.length === 0 ? (
                    <p className="v2-sources-empty">
                      Papers and public tables fetched during searches appear here with their source URL.
                    </p>
                  ) : (
                    <ul className="v2-sources-list">
                      {fetchedSources.map((src) => {
                        const isRemoving = removingSources.has(src.name);
                        const isConfirming = confirmingRemoveSource === src.name;
                        const meta = src.fetchedMeta;
                        const displayTitle = meta?.title.trim()
                          ? resolveTextWithLiveValues(meta.title, state.evaluated.project.checks, {
                              checkFreshness: state.evaluated.checkFreshness,
                            })
                          : src.name;
                        const resolvedReason = meta?.reason
                          ? resolveTextWithLiveValues(meta.reason, state.evaluated.project.checks, {
                              checkFreshness: state.evaluated.checkFreshness,
                            })
                          : undefined;
                        const safeUrl = isSafeHttpUrl(meta?.finalUrl)
                          ? meta.finalUrl
                          : isSafeHttpUrl(meta?.requestedUrl)
                            ? meta.requestedUrl
                            : undefined;
                        return (
                          <li key={src.name} className="v2-source-row v2-source-row--fetched">
                            <SourceKindIcon kind={src.kind} />
                            <div className="v2-source-row-main">
                              <div className="v2-source-row-head">
                                {safeUrl !== undefined ? (
                                  <a
                                    href={safeUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="v2-source-row-link"
                                    title={safeUrl}
                                    onClick={(event) => {
                                      event.preventDefault();
                                      openExternalUrlSafely(safeUrl);
                                    }}
                                  >
                                    <span>{displayTitle}</span>
                                    <ExternalLink size={11} strokeWidth={2} aria-hidden="true" />
                                  </a>
                                ) : (
                                  <span className="v2-source-row-name" title={src.name}>{displayTitle}</span>
                                )}
                                {meta?.host && <span className="v2-source-host-badge">{meta.host}</span>}
                              </div>
                              {resolvedReason && <p className="v2-source-row-desc">{resolvedReason}</p>}
                            </div>
                            {isConfirming ? (
                              <div className="v2-source-remove-confirm">
                                <button
                                  type="button"
                                  className="v2-btn v2-btn--danger v2-btn--xs"
                                  disabled={isRemoving}
                                  onClick={() => void handleRemoveSource(src.name)}
                                  aria-label={`Confirm remove ${displayTitle}`}
                                >
                                  {isRemoving ? (
                                    <Loader2 size={11} className="v2-spin" aria-hidden="true" />
                                  ) : (
                                    <Trash2 size={11} strokeWidth={2} aria-hidden="true" />
                                  )}
                                  Confirm remove
                                </button>
                                <button
                                  type="button"
                                  className="v2-btn v2-btn--ghost v2-btn--xs"
                                  disabled={isRemoving}
                                  onClick={() => setConfirmingRemoveSource(undefined)}
                                >
                                  Cancel
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                className="v2-btn v2-btn--ghost v2-btn--xs"
                                disabled={isRemoving}
                                onClick={() => setConfirmingRemoveSource(src.name)}
                                aria-label={`Remove ${displayTitle}`}
                              >
                                {isRemoving ? (
                                  <Loader2 size={11} className="v2-spin" aria-hidden="true" />
                                ) : (
                                  <Trash2 size={11} strokeWidth={2} aria-hidden="true" />
                                )}
                                Remove
                              </button>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </div>

              {(state.recommendedSources ?? []).length > 0 && (
                <div className="v2-sources-recommendations">
                  <h3 className="v2-sources-group-title">
                    Recommended ({(state.recommendedSources ?? []).length})
                  </h3>
                  <ul className="v2-rec-list">
                    {(state.recommendedSources ?? []).map((rec) => {
                      const canDirectAdd = rec.directFetchable !== false;
                      const isRecBusy = busySourceRecIds.has(rec.id);
                      const metaParts = [
                        rec.kind === "table" ? "Dataset" : "Paper",
                        ...(rec.host !== undefined && rec.host.trim() !== "" ? [rec.host.trim()] : []),
                        ...(rec.accession !== undefined && rec.accession.trim() !== ""
                          ? [rec.accession.trim()]
                          : []),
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
                                disabled={isRecBusy}
                                onClick={() => {
                                  setBusySourceRecIds((prev) => new Set(prev).add(rec.id));
                                  void handleAddRecommendation(rec.id)
                                    .catch(() => {})
                                    .finally(() => {
                                      setBusySourceRecIds((prev) => {
                                        const next = new Set(prev);
                                        next.delete(rec.id);
                                        return next;
                                      });
                                    });
                                }}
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
                            {isSafeHttpUrl(rec.url) && (
                              <a
                                href={rec.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className={
                                  canDirectAdd
                                    ? "v2-btn v2-btn--secondary v2-btn--xs"
                                    : "v2-btn v2-btn--primary v2-btn--xs"
                                }
                                onClick={(event) => {
                                  event.preventDefault();
                                  openExternalUrlSafely(rec.url);
                                }}
                              >
                                <ExternalLink size={11} aria-hidden="true" />
                                Open
                              </a>
                            )}
                            <button
                              type="button"
                              className="v2-btn v2-btn--ghost v2-btn--xs"
                              disabled={isRecBusy}
                              onClick={() => void handleDismissRecommendation(rec.id)}
                            >
                              Dismiss
                            </button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </section>
          )}

          {recentlyAddedFiles.length > 0 && (
            <div className="v2-added-files-banner" role="status">
              <span className="v2-added-files-text">
                Added {recentlyAddedFiles.join(", ")} —
              </span>
              <button
                type="button"
                className="v2-btn v2-btn--primary v2-btn--xs"
                disabled={isReadingNewFiles}
                onClick={() => void handleReadNewFiles()}
              >
                {isReadingNewFiles ? (
                  <>
                    <Loader2 size={11} className="v2-spin" aria-hidden="true" />
                    Reading…
                  </>
                ) : (
                  "Read new files"
                )}
              </button>
              <button
                type="button"
                className="v2-icon-btn"
                onClick={() => setRecentlyAddedFiles([])}
                aria-label="Dismiss added files notice"
              >
                <X size={13} strokeWidth={2} aria-hidden="true" />
              </button>
            </div>
          )}

          {showStatusBar && (
            <section className="v2-status-bar-wrap" aria-label="Run status">
              {isRunningAnything ? (
                activeWorkerRun?.workers !== undefined && activeWorkerRun.workers.length > 0 ? (
                  (() => {
                    const workers = activeWorkerRun.workers;
                    const completedCount = workers.filter((w) => w.status === "done").length;
                    const isStillStarting =
                      completedCount === 0 && workers.every((w) => w.status === "queued");
                    const summaryCount = isStillStarting
                      ? "Planning…"
                      : `${completedCount} of ${workers.length} complete`;
                    return (
                      <div
                        className="v2-status-bar v2-status-bar--running v2-status-bar--parallel"
                        role="status"
                      >
                        <div className="v2-status-bar-head">
                          <div className="v2-status-bar-lead">
                            <Loader2 size={14} className="v2-spin v2-accent-icon" aria-hidden="true" />
                            <span className="v2-status-bar-text">Investigating in parallel</span>
                            <span className="v2-status-bar-count">· {summaryCount}</span>
                          </div>
                          <div className="v2-status-bar-actions">
                            {state.autopilot.isRunning && autopilotRemaining !== undefined && (
                              <span className="v2-topbar-countdown">{autopilotRemaining}</span>
                            )}
                            <button
                              type="button"
                              className="v2-btn v2-btn--ghost v2-btn--xs v2-status-stop-btn"
                              disabled={isAutopilotBusy}
                              onClick={handleStopRuns}
                            >
                              <Square size={10} fill="currentColor" aria-hidden="true" />
                              Stop
                            </button>
                          </div>
                        </div>
                        <ul className="v2-workers-list" aria-label="Parallel workers">
                          {workers.map((worker) => {
                            const detail = formatWorkerDetail(worker);
                            const detailTitle =
                              worker.status === "failed" && worker.error?.trim()
                                ? worker.error.trim()
                                : detail;
                            return (
                              <li
                                key={worker.id}
                                className={`v2-worker-row v2-worker-row--${worker.status}`}
                              >
                                <span className="v2-worker-status-slot" aria-hidden="true">
                                  <WorkerStatusIcon status={worker.status} />
                                </span>
                                <span className="v2-worker-title" title={worker.title}>
                                  {worker.title}
                                </span>
                                <span className="v2-worker-detail" title={detailTitle}>
                                  {detail}
                                </span>
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    );
                  })()
                ) : (
                  <div className="v2-status-bar v2-status-bar--running" role="status">
                    <Loader2 size={14} className="v2-spin v2-accent-icon" aria-hidden="true" />
                    <span className="v2-status-bar-text">{runningStatusText}</span>
                    {state.autopilot.isRunning && autopilotRemaining !== undefined && (
                      <span className="v2-topbar-countdown">{autopilotRemaining}</span>
                    )}
                    <button
                      type="button"
                      className="v2-btn v2-btn--ghost v2-btn--xs v2-status-stop-btn"
                      disabled={isAutopilotBusy}
                      onClick={handleStopRuns}
                    >
                      <Square size={10} fill="currentColor" aria-hidden="true" />
                      Stop
                    </button>
                  </div>
                )
              ) : resolvedRunSummary !== undefined || undoAvailable ? (
                <div className="v2-status-bar" role="status">
                  <span className="v2-status-bar-text">
                    {resolvedRunSummary ?? "Last automated run finished."}
                  </span>
                  <div className="v2-status-bar-actions">
                    {whatChangedItems.length > 0 && (
                      <button
                        type="button"
                        className="v2-row-action-btn"
                        aria-expanded={isWhatChangedOpen}
                        onClick={() => setIsWhatChangedOpen((open) => !open)}
                      >
                        <span>What changed</span>
                        {isWhatChangedOpen ? (
                          <ChevronUp size={12} strokeWidth={2} aria-hidden="true" />
                        ) : (
                          <ChevronDown size={12} strokeWidth={2} aria-hidden="true" />
                        )}
                      </button>
                    )}
                    {undoAvailable && (
                      <button
                        type="button"
                        className="v2-row-action-btn"
                        disabled={isUndoingFullAuto || isRunningAnything}
                        title="Undo available until your next edit"
                        onClick={() => void handleUndoFullAuto()}
                      >
                        {isUndoingFullAuto ? (
                          <Loader2 size={11} className="v2-spin" aria-hidden="true" />
                        ) : (
                          <Undo2 size={12} strokeWidth={2} aria-hidden="true" />
                        )}
                        <span>Undo</span>
                      </button>
                    )}
                  </div>
                </div>
              ) : null}

              {visibleRunNotice !== undefined && (
                <div
                  className={`v2-run-notice v2-run-notice--${visibleRunNotice.tone}`}
                  role={visibleRunNotice.tone === "error" ? "alert" : "status"}
                >
                  <div className="v2-run-notice-row">
                    <span className="v2-run-notice-icon" aria-hidden="true">
                      {visibleRunNotice.tone === "error" ? (
                        <AlertCircle size={14} strokeWidth={2} />
                      ) : visibleRunNotice.tone === "warning" ? (
                        <AlertTriangle size={14} strokeWidth={2} />
                      ) : (
                        <Info size={14} strokeWidth={2} />
                      )}
                    </span>
                    <span
                      className="v2-run-notice-text"
                      title={
                        visibleRunNotice.detail !== undefined && visibleRunNotice.detail.trim() !== ""
                          ? visibleRunNotice.detail.trim()
                          : undefined
                      }
                    >
                      {visibleRunNotice.text}
                    </span>
                    <div className="v2-run-notice-actions">
                      {visibleRunNotice.detail !== undefined && visibleRunNotice.detail.trim() !== "" && (
                        <button
                          type="button"
                          className="v2-row-action-btn"
                          aria-expanded={isRunNoticeDetailOpen}
                          onClick={() => setIsRunNoticeDetailOpen((open) => !open)}
                        >
                          <span>Details</span>
                          {isRunNoticeDetailOpen ? (
                            <ChevronUp size={12} strokeWidth={2} aria-hidden="true" />
                          ) : (
                            <ChevronDown size={12} strokeWidth={2} aria-hidden="true" />
                          )}
                        </button>
                      )}
                      <button
                        type="button"
                        className="v2-icon-btn v2-run-notice-dismiss"
                        onClick={() => {
                          setDismissedNoticeKey(rawRunNoticeKey);
                          setIsRunNoticeDetailOpen(false);
                        }}
                        aria-label="Dismiss run notice"
                      >
                        <X size={13} strokeWidth={2} aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                  {isRunNoticeDetailOpen &&
                    visibleRunNotice.detail !== undefined &&
                    visibleRunNotice.detail.trim() !== "" && (
                      <p className="v2-run-notice-detail">{visibleRunNotice.detail.trim()}</p>
                    )}
                </div>
              )}

              {!isRunningAnything && isWhatChangedOpen && groupedWhatChanged.length > 0 && (
                <div className="v2-what-changed-groups">
                  {groupedWhatChanged.map((group) => (
                    <div key={group.key} className="v2-what-changed-group">
                      {group.statusBadge !== undefined && (
                        <div className="v2-what-changed-group-head">
                          <span
                            className={`v2-status-dot-row v2-status-dot-row--${group.statusTone ?? "neutral"}`}
                          >
                            <span className="v2-status-dot" aria-hidden="true" />
                            <span className="v2-status-dot-label">
                              {group.statusBadge} ({group.items.length})
                            </span>
                          </span>
                        </div>
                      )}
                      <ul className="v2-what-changed-list">
                        {group.items.map((item, idx) => (
                          <li key={idx} className="v2-what-changed-item">
                            {item.claimId !== undefined ? (
                              <button
                                type="button"
                                className="v2-what-changed-btn"
                                onClick={() => {
                                  const target = state.evaluated.claims.find((c) => c.claim.id === item.claimId);
                                  if (target !== undefined && target.claim.retiredAt === undefined) {
                                    setFocusedAskClaimId(item.claimId);
                                  }
                                  openDetailView({ claimId: item.claimId, tab: "evidence" });
                                }}
                              >
                                <span className="v2-what-changed-text">{item.text}</span>
                              </button>
                            ) : (
                              <div className="v2-what-changed-static">
                                <span className="v2-what-changed-text">{item.text}</span>
                              </div>
                            )}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          {activeTab === "draft" ? (
            drawerTarget !== undefined ? (
              <EvidenceDrawer
                projectId={projectId}
                evaluated={state.evaluated}
                sources={state.sources}
                figures={state.figures}
                claimId={drawerTarget.claimId}
                initialCheckId={drawerTarget.checkId}
                initialTab={drawerTarget.tab}
                navIndex={currentNavIndex >= 0 ? currentNavIndex : undefined}
                navTotal={currentNavIndex >= 0 ? navigableClaimIds.length : undefined}
                onPrevClaim={
                  currentNavIndex > 0 ? () => navigateDetailByOffset(-1) : undefined
                }
                onNextClaim={
                  currentNavIndex >= 0 && currentNavIndex < navigableClaimIds.length - 1
                    ? () => navigateDetailByOffset(1)
                    : undefined
                }
                onStateUpdated={adoptState}
                onClose={closeDetailView}
                onSelectClaim={(nextClaimId) => openDetailView({ claimId: nextClaimId, tab: "evidence" })}
                onOpenSourcesForData={handleOpenSourcesForData}
                onOpenFigureLightbox={openFigureLightbox}
                onPinClaim={handlePinClaim}
                onEditClaim={handleEditClaim}
                onDismissClaim={handleDismissClaim}
                onChallengeClaim={handleChallengeClaim}
                onTestClaim={handleTestClaim}
                onPlanTests={handlePlanTests}
                isRunning={isRunningAnything}
                onUpdatePlannedTests={handleUpdatePlannedTests}
                onRunPlannedTests={handleRunPlannedTests}
                onUpdateRelatedFindings={handleUpdateRelatedFindings}
              />
            ) : (
              <DraftDocument
                evaluated={state.evaluated}
                sources={state.sources}
                figures={state.figures}
                activeRuns={state.activeRuns}
                overviewSummary={overviewSummary}
                suggestedQuestions={suggestedQuestions}
                directionBrief={directionBrief}
                allowWebSearch={allowWebSearch}
                answerSummary={answerSummary}
                questions={projectQuestions}
                staleQuestionAnswerIds={state.staleQuestionAnswerIds}
                selectedQuestionId={effectiveSelectedQuestionId}
                questionSuggestion={questionSuggestion}
                previousQuestion={previousQuestion}
                recommendedSources={state.recommendedSources ?? []}
                selectedClaimId={focusedAskClaimId}
                activeDocTab={activeDocTab}
                onChangeDocTab={handleChangeDocTab}
                onUpdateMeta={handleUpdateMeta}
                onSelectQuestion={handleSelectQuestion}
                onSelectQuestionTab={handleSelectQuestionTab}
                onAddQuestion={handleAddQuestion}
                onEditQuestion={handleEditQuestion}
                onResolveQuestionSuggestion={handleResolveQuestionSuggestion}
                onToggleAllowWebSearch={handleToggleAllowWebSearch}
                onStartDirectionGrill={handleStartDirectionGrill}
                onResolveDirectionGrill={handleResolveDirectionGrill}
                onAddSources={handleChooseFiles}
                onOpenSourcesForData={handleOpenSourcesForData}
                onSearchPapers={handleSearchPapers}
                onRecommendSources={handleRecommendSources}
                onAddRecommendation={handleAddRecommendation}
                onDismissRecommendation={handleDismissRecommendation}
                onStartIntake={handleStartIntake}
                onEditClaim={handleEditClaim}
                onPinClaim={handlePinClaim}
                onDismissClaim={handleDismissClaim}
                onAcceptChange={handleAcceptChange}
                onRejectChange={handleRejectChange}
                onInspectClaim={(claimId, checkId) => {
                  const target = state.evaluated.claims.find((c) => c.claim.id === claimId);
                  if (target !== undefined && target.claim.retiredAt === undefined) {
                    setFocusedAskClaimId(claimId);
                  }
                  openDetailView({
                    claimId,
                    ...(checkId !== undefined ? { checkId } : {}),
                    tab: "evidence",
                  });
                }}
                onInspectLiveValue={(claimId, checkId) => {
                  const target = state.evaluated.claims.find((c) => c.claim.id === claimId);
                  if (target !== undefined && target.claim.retiredAt === undefined) {
                    setFocusedAskClaimId(claimId);
                  }
                  openDetailView({ claimId, checkId, tab: "params" });
                }}
                onChallengeClaim={handleChallengeClaim}
                onTestClaim={handleTestClaim}
                onPlanTests={handlePlanTests}
                onRerunStaleChecks={handleRerunStaleChecks}
                onTestAllNextTests={handleTestAllNextTests}
                onSearchForClaim={handleSearchForClaim}
                onOpenFigureLightbox={openFigureLightbox}
                onStopRuns={handleStopRuns}
                onAddHypothesis={handleAddHypothesis}
              />
            )
          ) : (
            <div className="v2-figures-container">
              <div className="v2-figures-back-row">
                <button
                  type="button"
                  className="v2-btn v2-btn--secondary v2-detail-back-btn"
                  onClick={() => setActiveTab("draft")}
                  title="Back"
                >
                  <ArrowLeft size={15} strokeWidth={2.1} aria-hidden="true" />
                  <span>Back</span>
                </button>
              </div>
              <FiguresGallery
                figures={state.figures}
                claims={state.evaluated.claims}
                checks={state.evaluated.project.checks}
                checkFreshness={state.evaluated.checkFreshness}
                onInspectCheck={(checkId, claimId) =>
                  openDetailView({
                    checkId,
                    ...(claimId !== undefined ? { claimId } : {}),
                    tab: "evidence",
                  })
                }
                onOpenSourcePage={(sourceFile, page) => void handleOpenSourcePage(sourceFile, page)}
              />
            </div>
          )}
        </div>
      </div>

      {(state.evaluated.claims.some((c) => c.claim.retiredAt === undefined) ||
        (answerSummary !== undefined && answerSummary.trim() !== "")) && (
      <footer className="v2-ask-bar-wrap">
        <form className="v2-ask-bar" onSubmit={(event) => void handleSubmitAsk(event)}>
          {activeAskClaim !== undefined && (() => {
            const activeAskPlain = formatClaimProsePlain(
              activeAskClaim,
              state.evaluated.project.checks,
              state.evaluated.checkFreshness,
            );
            return (
              <div className="v2-ask-context-row">
                <span className="v2-ask-context-chip" title={activeAskPlain}>
                  <span>Focused on: {truncateAskLabel(activeAskPlain)}</span>
                  <button
                    type="button"
                    className="v2-chip-clear"
                    onClick={() => {
                      setFocusedAskClaimId(undefined);
                      if (focusedAskClaimId === undefined && drawerTarget !== undefined) {
                        closeDetailView();
                      }
                    }}
                    aria-label="Clear focused finding"
                  >
                    <X size={11} strokeWidth={2.2} aria-hidden="true" />
                  </button>
                </span>
              </div>
            );
          })()}

          <div className="v2-ask-input-row">
            <textarea
              ref={askInputRef}
              rows={1}
              className="v2-ask-input"
              value={askPrompt}
              onChange={(event) => setAskPrompt(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  if (
                    !isRunningAnything &&
                    !isSendingAsk &&
                    !isUpdatingSearchSettings &&
                    askPrompt.trim() !== ""
                  ) {
                    event.currentTarget.form?.requestSubmit();
                  }
                }
              }}
              placeholder={
                isRunningAnything
                  ? "Wait for the current run to finish, or click Stop…"
                  : "Ask a follow-up…"
              }
              aria-label="Ask or steer project"
            />
            <div className="v2-hover-explain-anchor">
              <button
                type="button"
                className={allowWebSearch ? "v2-web-pill v2-web-pill--on" : "v2-web-pill"}
                aria-pressed={allowWebSearch}
                disabled={isUpdatingSearchSettings}
                title={allowWebSearch ? "Web search on" : "Web search off"}
                onClick={() => void handleToggleAllowWebSearch(!allowWebSearch).catch(() => {})}
              >
                <Globe size={13} strokeWidth={2} aria-hidden="true" />
                <span>{allowWebSearch ? "Web: On" : "Web: Off"}</span>
              </button>
              <div className="v2-hover-explain v2-hover-explain--top v2-hover-explain--right v2-hover-explain--compact" role="tooltip">
                <p className="v2-hover-explain-body">
                  {allowWebSearch ? "Web search on" : "Web search off"}
                </p>
              </div>
            </div>
            <button
              type="submit"
              className="v2-btn v2-btn--primary v2-ask-send"
              disabled={isRunningAnything || isSendingAsk || isUpdatingSearchSettings || askPrompt.trim() === ""}
              title={isRunningAnything ? "Wait for the current run to finish, or click Stop" : undefined}
            >
              {isSendingAsk ? (
                <Loader2 size={14} className="v2-spin" aria-hidden="true" />
              ) : (
                <Send size={14} strokeWidth={2} aria-hidden="true" />
              )}
              <span>Send</span>
            </button>
          </div>
        </form>
      </footer>
      )}

      {isDragOver && (
        <div className="v2-drop-cover" aria-hidden="true">
          <div className="v2-drop-cover-inner">
            <FileUp size={26} strokeWidth={1.6} aria-hidden="true" />
            <span>Drop papers and data files to add them to this project</span>
          </div>
        </div>
      )}

      {statusToast !== undefined && (
        <div
          className={
            statusToast.tone === "success"
              ? "v2-status-toast"
              : `v2-status-toast v2-status-toast--${statusToast.tone}`
          }
          role={statusToast.tone === "error" ? "alert" : "status"}
        >
          <span className="v2-status-toast-icon" aria-hidden="true">
            {statusToast.tone === "error" ? (
              <AlertCircle size={14} strokeWidth={2.2} />
            ) : statusToast.tone === "warning" ? (
              <AlertTriangle size={14} strokeWidth={2.2} />
            ) : (
              <CheckCircle2 size={14} strokeWidth={2.2} />
            )}
          </span>
          <span className="v2-status-toast-text">{statusToast.message}</span>
          <button
            type="button"
            className="v2-icon-btn"
            onClick={() => setStatusToast(undefined)}
            aria-label="Dismiss notice"
          >
            <X size={14} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
      )}

      {exportToast !== undefined && (
        <div className="v2-export-toast" role="status">
          <span className="v2-export-toast-icon" aria-hidden="true">
            <Check size={14} strokeWidth={2.3} />
          </span>
          <div className="v2-export-toast-body">
            <span className="v2-export-toast-title">
              Exported {exportToast.exportedChecks.length} checks &amp; {exportToast.exportedSources.length} sources
              {exportToast.skippedChecks !== undefined && exportToast.skippedChecks.length > 0
                ? ` (${exportToast.skippedChecks.length} failed non-supporting skipped)`
                : ""}
            </span>
            <code className="v2-export-toast-path" title={exportToast.exportFolder}>
              {exportToast.exportFolder}
            </code>
            {exportToast.warnings !== undefined && exportToast.warnings.length > 0 && (
              <span className="v2-export-toast-warning" title={exportToast.warnings.join("\n")}>
                {exportToast.warnings.join(" · ")}
              </span>
            )}
          </div>
          {typeof window.deepDive?.openExportFolder === "function" && (
            <button
              type="button"
              className="v2-btn v2-btn--ghost v2-btn--xs"
              onClick={() => void handleOpenExportFolder(exportToast.exportFolder)}
            >
              <FolderOpen size={13} strokeWidth={2} aria-hidden="true" />
              Open folder
            </button>
          )}
          <button
            type="button"
            className="v2-icon-btn"
            onClick={() => setExportToast(undefined)}
            aria-label="Dismiss export notice"
          >
            <X size={14} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
      )}

      {activeLightboxFigure !== undefined &&
        activeLightboxFigure.figureUrl !== undefined &&
        createPortal(
          <div
            ref={lightboxDialogRef}
            tabIndex={-1}
            className="v2-lightbox-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label="Figure viewer"
            onClick={(event) => {
              if (event.target === event.currentTarget) {
                setLightboxCheckId(undefined);
              }
            }}
          >
            <div className="v2-lightbox-shell" onClick={(event) => event.stopPropagation()}>
              <div className="v2-lightbox-bar">
                <div className="v2-lightbox-title">
                  <span className="v2-lightbox-title-main">
                    {resolveTextWithLiveValues(
                      activeLightboxFigure.checkTitle,
                      state.evaluated.project.checks,
                      { checkFreshness: state.evaluated.checkFreshness },
                    )}
                  </span>
                </div>

                <div className="v2-lightbox-controls">
                  {lightboxFigures.length > 1 && (
                    <div className="v2-lightbox-nav">
                      <button
                        type="button"
                        className="v2-icon-btn"
                        onClick={() => {
                          const prevIdx =
                            activeLightboxIndex <= 0
                              ? lightboxFigures.length - 1
                              : activeLightboxIndex - 1;
                          setLightboxCheckId(lightboxFigures[prevIdx]?.checkId);
                        }}
                        aria-label="Previous figure"
                        title="Previous figure (←)"
                      >
                        <ArrowLeft size={15} strokeWidth={2} aria-hidden="true" />
                      </button>
                      <span className="v2-lightbox-counter">
                        {activeLightboxIndex + 1} / {lightboxFigures.length}
                      </span>
                      <button
                        type="button"
                        className="v2-icon-btn"
                        onClick={() => {
                          const nextIdx =
                            activeLightboxIndex >= lightboxFigures.length - 1
                              ? 0
                              : activeLightboxIndex + 1;
                          setLightboxCheckId(lightboxFigures[nextIdx]?.checkId);
                        }}
                        aria-label="Next figure"
                        title="Next figure (→)"
                      >
                        <ArrowRight size={15} strokeWidth={2} aria-hidden="true" />
                      </button>
                    </div>
                  )}

                  <button
                    type="button"
                    className="v2-row-action-btn"
                    aria-pressed={lightboxZoomActual}
                    onClick={() => setLightboxZoomActual((actual) => !actual)}
                    title={lightboxZoomActual ? "Fit figure to window" : "View at 100% size"}
                  >
                    {lightboxZoomActual ? "Fit" : "100%"}
                  </button>

                  <button
                    type="button"
                    className="v2-icon-btn"
                    onClick={() => setLightboxCheckId(undefined)}
                    aria-label="Close figure viewer"
                    title="Close (Esc)"
                  >
                    <X size={16} strokeWidth={2} aria-hidden="true" />
                  </button>
                </div>
              </div>

              <div
                className={
                  lightboxZoomActual
                    ? "v2-lightbox-stage v2-lightbox-stage--actual"
                    : "v2-lightbox-stage"
                }
                onClick={(event) => {
                  if (event.target === event.currentTarget) {
                    setLightboxCheckId(undefined);
                  }
                }}
              >
                <img
                  src={activeLightboxFigure.figureUrl}
                  alt={resolveTextWithLiveValues(
                    activeLightboxFigure.checkTitle,
                    state.evaluated.project.checks,
                    { checkFreshness: state.evaluated.checkFreshness },
                  )}
                  className={
                    lightboxZoomActual ? "v2-lightbox-img v2-lightbox-img--actual" : "v2-lightbox-img"
                  }
                />
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
