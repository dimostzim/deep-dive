import {
  AlertTriangle,
  ArrowLeft,
  Check,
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
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent } from "react";
import { createPortal } from "react-dom";
import type { AgentProgramChoice, Theme } from "../../shared/api.ts";
import type {
  V2AutopilotConfig,
  V2ExportResponse,
  V2ProjectStateResponse,
  V2ResolveDirectionRequest,
  V2SourceInfo,
} from "../../v2/api-types.ts";
import {
  formatActiveRunLabelPlain,
  formatAutopilotStepPlain,
  formatClaimProsePlain,
  formatPrimaryStatusLabel,
  formatStopReasonPlain,
  resolveTextWithLiveValues,
  stripClaimProsePrefix,
} from "../../v2/draft-renderer.ts";
import { AgentProgramPicker } from "../AgentProgramPicker.tsx";
import { readDroppedFiles } from "../dropped-files.ts";
import { resolveInitialHomeChoice } from "../picker-state.ts";
import { useAgentProgramSetup } from "../useAgentProgramSetup.ts";
import { AutopilotPopover } from "./AutopilotPopover.tsx";
import { DraftDocument } from "./DraftDocument.tsx";
import { EvidenceDrawer, type EvidenceDrawerTab } from "./EvidenceDrawer.tsx";
import { FiguresGallery } from "./FiguresGallery.tsx";
import {
  acceptV2Change,
  addV2Guidance,
  addV2Sources,
  askV2Project,
  deleteV2Guidance,
  dismissV2Claim,
  editV2Claim,
  exportV2Project,
  openV2SourcePage,
  pinV2Claim,
  readNewV2Sources,
  readV2Project,
  rejectV2Change,
  removeV2Source,
  resolveV2DirectionGrill,
  searchV2Sources,
  selectV2Question,
  startV2Autopilot,
  startV2DirectionGrill,
  startV2Intake,
  stopV2Autopilot,
  stopV2Run,
  subscribeV2ProjectEvents,
  triggerV2BreakIt,
  undoV2FullAuto,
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

const SSE_RECONNECT_DELAY_MS = 2_500;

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

export function DraftWorkspace({
  projectId,
  runBarSlot,
  onBack,
  onTitleChange,
}: DraftWorkspaceProps) {
  const [state, setState] = useState<V2ProjectStateResponse>();
  const [loadError, setLoadError] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [statusToast, setStatusToast] = useState<string>();
  const [isReconnecting, setIsReconnecting] = useState(false);
  const [activeTab, setActiveTab] = useState<WorkspaceTab>("draft");
  const [isSourcesOpen, setIsSourcesOpen] = useState(false);
  const [recentlyAddedFiles, setRecentlyAddedFiles] = useState<string[]>([]);
  const [isReadingNewFiles, setIsReadingNewFiles] = useState(false);
  const [removingSources, setRemovingSources] = useState<ReadonlySet<string>>(() => new Set());
  const [confirmingRemoveSource, setConfirmingRemoveSource] = useState<string>();
  const [isSearchingPapers, setIsSearchingPapers] = useState(false);
  const [drawerTarget, setDrawerTarget] = useState<DrawerTarget>();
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
  const [saveAsFocus, setSaveAsFocus] = useState(false);
  const [isSendingAsk, setIsSendingAsk] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [localChoice, setLocalChoice] = useState<AgentProgramChoice>();

  const setup = useAgentProgramSetup({ subscribeEvents: pickerOpen });
  const revisionRef = useRef(-1);
  const dragDepthRef = useRef(0);
  const askInputRef = useRef<HTMLInputElement>(null);

  const adoptState = useCallback(
    (next: V2ProjectStateResponse) => {
      if (next.evaluated.project.id !== projectId) return;
      if (next.revision < revisionRef.current) return;
      revisionRef.current = next.revision;
      setState(next);
      setLoadError(undefined);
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
    setStatusToast(undefined);
    setDrawerTarget(undefined);
    setFocusedAskClaimId(undefined);
    setRecentlyAddedFiles([]);
    setConfirmingRemoveSource(undefined);
    setIsSourcesOpen(false);
    setIsWhatChangedOpen(false);
    setActiveTab("draft");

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
    return found;
  }, [activeAskClaimId, state]);

  useEffect(() => {
    if (focusedAskClaimId === undefined || state === undefined) return;
    const found = state.evaluated.claims.find((item) => item.claim.id === focusedAskClaimId);
    if (found === undefined || found.claim.retiredAt !== undefined) {
      setFocusedAskClaimId(undefined);
    }
  }, [focusedAskClaimId, state]);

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
    setActionError(undefined);
    try {
      const updated = await updateV2Meta(projectId, { choice: nextChoice });
      adoptState(updated);
    } catch (err) {
      setActionError((err as Error).message);
    }
  }

  async function handleAddSourcePaths(filePaths: string[]) {
    if (filePaths.length === 0) return;
    setActionError(undefined);
    try {
      const result = await addV2Sources(projectId, filePaths);
      adoptState(result.state);
      if (result.addedFiles.length > 0) {
        setRecentlyAddedFiles((prev) => [...new Set([...prev, ...result.addedFiles])]);
      }
    } catch (err) {
      setActionError((err as Error).message);
    }
  }

  function handleChooseFiles() {
    const choose = window.deepDive?.chooseFiles;
    if (typeof choose !== "function") {
      setActionError("Open the desktop app to choose source files from disk.");
      return;
    }
    choose().then(
      (chosenPaths) => {
        if (chosenPaths.length > 0) void handleAddSourcePaths(chosenPaths);
      },
      (err: Error) => setActionError(err.message),
    );
  }

  async function handleReadNewFiles() {
    if (recentlyAddedFiles.length === 0 || isReadingNewFiles) return;
    setIsReadingNewFiles(true);
    setActionError(undefined);
    try {
      const result = await readNewV2Sources(projectId, recentlyAddedFiles, effectiveChoice);
      adoptState(result.state);
      setRecentlyAddedFiles([]);
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setIsReadingNewFiles(false);
    }
  }

  async function handleRemoveSource(sourceName: string) {
    setConfirmingRemoveSource((current) => (current === sourceName ? undefined : current));
    setRemovingSources((prev) => new Set(prev).add(sourceName));
    setActionError(undefined);
    try {
      const updated = await removeV2Source(projectId, sourceName);
      adoptState(updated);
      setRecentlyAddedFiles((prev) => prev.filter((name) => name !== sourceName));
      setStatusToast(`Removed ${sourceName}.`);
    } catch (err) {
      setActionError((err as Error).message);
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
    setActionError(undefined);
    try {
      const result = await searchV2Sources(projectId, {
        kind: "papers",
        ...(effectiveChoice !== undefined ? { choice: effectiveChoice } : {}),
      });
      adoptState(result.state);
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setIsSearchingPapers(false);
    }
  }

  async function handleSearchForClaim(claimId: string, kind: "papers" | "data" | "any" = "data") {
    setActionError(undefined);
    try {
      const result = await searchV2Sources(projectId, {
        claimId,
        kind,
        ...(effectiveChoice !== undefined ? { choice: effectiveChoice } : {}),
      });
      adoptState(result.state);
    } catch (err) {
      setActionError((err as Error).message);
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
    if (refusal !== undefined) setActionError(refusal);
    if (sourcePaths.length > 0) void handleAddSourcePaths(sourcePaths);
  }

  async function handleExport() {
    if (isExporting) return;
    setActionError(undefined);
    const chooseFolder = window.deepDive?.chooseExportFolder;
    let destinationFolder: string | null = null;
    if (typeof chooseFolder === "function") {
      try {
        destinationFolder = await chooseFolder();
      } catch (err) {
        setActionError((err as Error).message);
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
      setActionError((err as Error).message);
    } finally {
      setIsExporting(false);
    }
  }

  async function handleOpenExportFolder(folderPath: string) {
    const openFolder = window.deepDive?.openExportFolder;
    if (typeof openFolder !== "function") return;
    try {
      await openFolder(folderPath);
    } catch (err) {
      setActionError((err as Error).message);
    }
  }

  async function handleUpdateMeta(patch: { title?: string; question?: string; scopeNotes?: string }) {
    const updated = await updateV2Meta(projectId, patch);
    adoptState(updated);
  }

  async function handleSelectQuestion(question: string) {
    const trimmed = question.trim();
    if (trimmed === "") return;
    setActionError(undefined);
    try {
      const updated = await selectV2Question(projectId, {
        question: trimmed,
        startRun: true,
        ...(effectiveChoice !== undefined ? { choice: effectiveChoice } : {}),
      });
      adoptState(updated);
    } catch (err) {
      setActionError((err as Error).message);
      throw err;
    }
  }

  async function handleEditClaim(claimId: string, text: string) {
    const updated = await editV2Claim(projectId, claimId, { text });
    adoptState(updated);
  }

  async function handlePinClaim(claimId: string, pinned: boolean) {
    setActionError(undefined);
    try {
      const updated = await pinV2Claim(projectId, claimId, pinned);
      adoptState(updated);
      setStatusToast(pinned ? "Pinned finding." : "Unpinned finding.");
    } catch (err) {
      setActionError((err as Error).message);
    }
  }

  async function handleDismissClaim(claimId: string, reason?: string) {
    setActionError(undefined);
    try {
      const updated = await dismissV2Claim(projectId, claimId, reason);
      adoptState(updated);
      if (focusedAskClaimId === claimId) {
        setFocusedAskClaimId(undefined);
      }
      if (drawerTarget?.claimId === claimId) {
        setDrawerTarget(undefined);
      }
    } catch (err) {
      setActionError((err as Error).message);
      throw err;
    }
  }

  async function handleAddGuidance(text: string, claimId?: string) {
    setActionError(undefined);
    try {
      const updated = await addV2Guidance(projectId, {
        text,
        ...(claimId !== undefined ? { claimId } : {}),
      });
      adoptState(updated);
    } catch (err) {
      setActionError((err as Error).message);
      throw err;
    }
  }

  async function handleDeleteGuidance(guidanceId: string) {
    setActionError(undefined);
    try {
      const updated = await deleteV2Guidance(projectId, guidanceId);
      adoptState(updated);
    } catch (err) {
      setActionError((err as Error).message);
    }
  }

  async function handleAcceptChange(changeId: string) {
    setActionError(undefined);
    try {
      const updated = await acceptV2Change(projectId, changeId);
      adoptState(updated);
    } catch (err) {
      setActionError((err as Error).message);
    }
  }

  async function handleRejectChange(changeId: string, reason?: string) {
    setActionError(undefined);
    try {
      const updated = await rejectV2Change(projectId, changeId, reason);
      adoptState(updated);
    } catch (err) {
      setActionError((err as Error).message);
    }
  }

  async function handleChallengeClaim(claimId: string) {
    setActionError(undefined);
    try {
      const updated = await triggerV2BreakIt(projectId, claimId, { mode: "agent" });
      adoptState(updated);
    } catch (err) {
      setActionError((err as Error).message);
    }
  }

  async function handleTestClaim(claimId: string) {
    setActionError(undefined);
    try {
      const updated = await askV2Project(projectId, {
        prompt: "Test this hypothesis against the available files and record the result.",
        claimId,
        ...(effectiveChoice !== undefined ? { choice: effectiveChoice } : {}),
      });
      adoptState(updated);
    } catch (err) {
      setActionError((err as Error).message);
    }
  }

  async function handleStartIntake() {
    setActionError(undefined);
    try {
      const updated = await startV2Intake(projectId, effectiveChoice);
      adoptState(updated);
    } catch (err) {
      setActionError((err as Error).message);
    }
  }

  async function handleStartDirectionGrill() {
    setActionError(undefined);
    try {
      const updated = await startV2DirectionGrill(
        projectId,
        effectiveChoice !== undefined ? { choice: effectiveChoice } : {},
      );
      adoptState(updated);
    } catch (err) {
      setActionError((err as Error).message);
    }
  }

  async function handleResolveDirectionGrill(req: Omit<V2ResolveDirectionRequest, "choice">) {
    setActionError(undefined);
    try {
      const updated = await resolveV2DirectionGrill(projectId, {
        ...req,
        ...(effectiveChoice !== undefined ? { choice: effectiveChoice } : {}),
      });
      adoptState(updated);
    } catch (err) {
      setActionError((err as Error).message);
    }
  }

  async function handleStopActiveRun(runId?: string) {
    setActionError(undefined);
    try {
      const updated = await stopV2Run(projectId, runId);
      adoptState(updated);
    } catch (err) {
      setActionError((err as Error).message);
    }
  }

  async function handleToggleAllowWebSearch(allowWebSearch: boolean) {
    setIsUpdatingSearchSettings(true);
    setActionError(undefined);
    try {
      const updated = await updateV2SearchSettings(projectId, allowWebSearch);
      adoptState(updated);
    } finally {
      setIsUpdatingSearchSettings(false);
    }
  }

  async function handleStartAutopilot(config: V2AutopilotConfig) {
    setIsAutopilotBusy(true);
    try {
      const updated = await startV2Autopilot(projectId, config);
      adoptState(updated);
      setIsAutopilotOpen(false);
    } finally {
      setIsAutopilotBusy(false);
    }
  }

  async function handleStopAutopilot() {
    setIsAutopilotBusy(true);
    try {
      const updated = await stopV2Autopilot(projectId);
      adoptState(updated);
    } finally {
      setIsAutopilotBusy(false);
    }
  }

  async function handleUndoFullAuto() {
    if (isUndoingFullAuto) return;
    setIsUndoingFullAuto(true);
    setActionError(undefined);
    try {
      const result = await undoV2FullAuto(projectId);
      adoptState(result.state);
      const removedCount = result.restoredChecksRemoved.length;
      setStatusToast(
        removedCount > 0
          ? `Undid last run and removed ${removedCount} generated ${removedCount === 1 ? "check" : "checks"}.`
          : "Undid last run and restored the previous state.",
      );
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setIsUndoingFullAuto(false);
    }
  }

  async function handleSubmitAsk(event: FormEvent) {
    event.preventDefault();
    const prompt = askPrompt.trim();
    if (prompt === "" || isSendingAsk) return;
    setIsSendingAsk(true);
    setActionError(undefined);
    try {
      if (saveAsFocus) {
        const updated = await addV2Guidance(projectId, {
          text: prompt,
          ...(activeAskClaim !== undefined ? { claimId: activeAskClaim.claim.id } : {}),
        });
        adoptState(updated);
        setAskPrompt("");
        setSaveAsFocus(false);
      } else {
        const updated = await askV2Project(projectId, {
          prompt,
          ...(activeAskClaim !== undefined ? { claimId: activeAskClaim.claim.id } : {}),
          ...(effectiveChoice !== undefined ? { choice: effectiveChoice } : {}),
        });
        adoptState(updated);
        setAskPrompt("");
      }
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setIsSendingAsk(false);
    }
  }

  async function handleOpenSourcePage(sourceFile: string, page: number) {
    setActionError(undefined);
    try {
      await openV2SourcePage(projectId, sourceFile, page);
    } catch (err) {
      setActionError((err as Error).message);
    }
  }

  const persistedBriefing = state?.persistedBriefing;
  const fallbackBriefing = state?.lastBriefing ?? state?.autopilot.lastBriefing;
  const undoAvailable = state?.undoAvailable ?? persistedBriefing?.undoAvailable ?? false;
  const isRunningAnything = (state?.activeRuns.length ?? 0) > 0 || state?.autopilot.isRunning === true;
  const primaryActiveRun = state?.activeRuns[0];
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
  const allowWebSearch = state?.allowWebSearch ?? false;

  const resolvedRunSummary = useMemo(() => {
    if (state === undefined) return undefined;
    const raw = state.lastRunSummary ?? persistedBriefing?.oneSentenceAnswer;
    if (raw === undefined || raw.trim() === "") return undefined;
    return resolveTextWithLiveValues(raw, state.evaluated.project.checks, {
      checkFreshness: state.evaluated.checkFreshness,
    }).trim();
  }, [state, persistedBriefing?.oneSentenceAnswer]);

  const whatChangedLines = useMemo(() => {
    if (state === undefined) return [];
    const lines: string[] = [];
    const checks = state.evaluated.project.checks;
    const claimById = new Map(state.evaluated.claims.map((c) => [c.claim.id, c]));

    const stopPlain = formatStopReasonPlain(
      persistedBriefing?.stopReason ?? persistedBriefing?.diff.stopReason ?? fallbackBriefing?.stopReason,
    );
    if (stopPlain !== undefined) {
      lines.push(stopPlain);
    }

    const transitions = persistedBriefing?.diff.statusTransitions ?? fallbackBriefing?.statusTransitions ?? [];
    for (const tr of transitions) {
      const claim = claimById.get(tr.claimId);
      const label =
        claim !== undefined
          ? truncateAskLabel(formatClaimProsePlain(claim, checks, state.evaluated.checkFreshness), 64)
          : "Finding";
      const before = tr.beforeStatus !== undefined ? formatPrimaryStatusLabel(tr.beforeStatus) : "New";
      const after = tr.afterStatus !== undefined ? formatPrimaryStatusLabel(tr.afterStatus) : "Updated";
      lines.push(`${label}: ${before} → ${after}`);
    }

    if (transitions.length === 0 && persistedBriefing !== undefined) {
      const opts = { checkFreshness: state.evaluated.checkFreshness };
      for (const item of persistedBriefing.whatHeld) {
        lines.push(`Held: ${resolveTextWithLiveValues(item.summary, checks, opts)}`);
      }
      for (const item of persistedBriefing.whatRuledOut) {
        lines.push(`Ruled out: ${resolveTextWithLiveValues(item.summary, checks, opts)}`);
      }
      for (const item of persistedBriefing.whatCannotBeDecided) {
        const suffix = item.needsData
          ? ` (needs ${resolveTextWithLiveValues(item.needsData, checks, opts)})`
          : "";
        lines.push(`Needs data: ${resolveTextWithLiveValues(item.summary, checks, opts)}${suffix}`);
      }
    }

    const addedChecks = persistedBriefing?.diff.addedCheckIds ?? fallbackBriefing?.addedCheckIds ?? [];
    if (addedChecks.length > 0 && lines.length === 0) {
      lines.push(`Ran ${addedChecks.length} ${addedChecks.length === 1 ? "check" : "checks"}.`);
    }

    if (persistedBriefing?.runLogSummary && persistedBriefing.runLogSummary.trim() !== "") {
      lines.push(
        resolveTextWithLiveValues(persistedBriefing.runLogSummary, checks, {
          checkFreshness: state.evaluated.checkFreshness,
        }),
      );
    }

    return [...new Set(lines)].slice(0, 6);
  }, [state, persistedBriefing, fallbackBriefing]);

  const showStatusBar =
    isRunningAnything || resolvedRunSummary !== undefined || undoAvailable;

  const topBarControls =
    state !== undefined && runBarSlot !== null
      ? createPortal(
          <div className="v2-topbar-controls">
            <button
              type="button"
              className="v2-topbar-btn v2-topbar-btn--back"
              onClick={onBack}
              title="Back to Projects"
            >
              <ArrowLeft size={13.5} strokeWidth={2} aria-hidden="true" />
              <span className="v2-topbar-btn-label">Projects</span>
            </button>

            <button
              type="button"
              className={isSourcesOpen ? "v2-topbar-btn v2-topbar-btn--active" : "v2-topbar-btn"}
              aria-expanded={isSourcesOpen}
              onClick={() => setIsSourcesOpen((open) => !open)}
              title="View or manage project sources"
            >
              <FileText size={13.5} strokeWidth={1.9} aria-hidden="true" />
              <span className="v2-topbar-btn-label">Sources</span>
              <span className="v2-tab-count">{localSources.length + fetchedSources.length}</span>
            </button>

            {state.figures.length > 0 && (
              <button
                type="button"
                className={activeTab === "figures" ? "v2-topbar-btn v2-topbar-btn--active" : "v2-topbar-btn"}
                aria-pressed={activeTab === "figures"}
                onClick={() => setActiveTab((tab) => (tab === "figures" ? "draft" : "figures"))}
                title={activeTab === "figures" ? "Return to findings" : "Browse project figures"}
              >
                <ImageIcon size={13.5} strokeWidth={1.9} aria-hidden="true" />
                <span className="v2-topbar-btn-label">Figures</span>
                <span className="v2-tab-count">{state.figures.length}</span>
              </button>
            )}

            <div className="v2-autopilot-anchor">
              <button
                type="button"
                className={
                  state.autopilot.isRunning
                    ? "v2-topbar-btn v2-topbar-btn--autopilot-active"
                    : "v2-topbar-btn"
                }
                aria-haspopup="dialog"
                aria-expanded={isAutopilotOpen}
                onClick={() => setIsAutopilotOpen((open) => !open)}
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
              {isAutopilotOpen && (
                <AutopilotPopover
                  autopilot={state.autopilot}
                  question={resolveTextWithLiveValues(
                    state.evaluated.project.question,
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

            <button
              type="button"
              className="v2-topbar-btn"
              disabled={isExporting}
              onClick={() => void handleExport()}
              title="Export reproducible project bundle"
            >
              {isExporting ? (
                <Loader2 size={13.5} className="v2-spin" aria-hidden="true" />
              ) : (
                <Download size={13.5} strokeWidth={2} aria-hidden="true" />
              )}
              <span className="v2-topbar-btn-label">Export</span>
            </button>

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

  const resolvedPrimaryProgress =
    primaryActiveRun?.progress !== undefined && primaryActiveRun.progress.trim() !== ""
      ? resolveTextWithLiveValues(primaryActiveRun.progress, state.evaluated.project.checks, {
          checkFreshness: state.evaluated.checkFreshness,
        }).trim()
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

  return (
    <div
      className="v2-workspace"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {topBarControls}

      <div className={drawerTarget !== undefined ? "v2-workspace-body v2-workspace-body--drawer-open" : "v2-workspace-body"}>
        <div className="v2-workspace-main">
          {isReconnecting && (
            <div className="v2-status-notice" role="status">
              <Loader2 size={13} className="v2-spin" aria-hidden="true" />
              <span>Reconnecting live stream…</span>
            </div>
          )}

          {(actionError !== undefined || state.lastError !== undefined) && (
            <div className="v2-error-banner" role="alert">
              <AlertTriangle size={14} strokeWidth={2} aria-hidden="true" />
              <span className="v2-error-banner-text">{actionError ?? state.lastError}</span>
              {actionError !== undefined && (
                <button
                  type="button"
                  className="v2-icon-btn"
                  onClick={() => setActionError(undefined)}
                  aria-label="Dismiss error"
                >
                  <X size={14} strokeWidth={2} aria-hidden="true" />
                </button>
              )}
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
                    Add files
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
                    Find papers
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
                      No local files yet. Drop PDFs, CSV, or TSV files here, or click Find papers.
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
                <div className="v2-status-bar v2-status-bar--running" role="status">
                  <Loader2 size={14} className="v2-spin v2-accent-icon" aria-hidden="true" />
                  <span className="v2-status-bar-text">{runningStatusText}</span>
                  {state.autopilot.isRunning && autopilotRemaining !== undefined && (
                    <span className="v2-topbar-countdown">{autopilotRemaining}</span>
                  )}
                  <button
                    type="button"
                    className="v2-btn v2-btn--danger v2-btn--xs"
                    disabled={isAutopilotBusy}
                    onClick={() =>
                      state.autopilot.isRunning
                        ? void handleStopAutopilot()
                        : void handleStopActiveRun(primaryActiveRun?.id)
                    }
                  >
                    <Square size={10} fill="currentColor" aria-hidden="true" />
                    Stop
                  </button>
                </div>
              ) : (
                <div className="v2-status-bar" role="status">
                  <span className="v2-status-bar-text">
                    {resolvedRunSummary ?? "Last automated run finished."}
                  </span>
                  <div className="v2-status-bar-actions">
                    {whatChangedLines.length > 0 && (
                      <button
                        type="button"
                        className="v2-btn v2-btn--ghost v2-btn--xs"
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
                        className="v2-btn v2-btn--ghost v2-btn--xs"
                        disabled={isUndoingFullAuto || isRunningAnything}
                        title="Undo available until your next edit"
                        onClick={() => void handleUndoFullAuto()}
                      >
                        {isUndoingFullAuto ? (
                          <Loader2 size={11} className="v2-spin" aria-hidden="true" />
                        ) : (
                          <Undo2 size={12} strokeWidth={2} aria-hidden="true" />
                        )}
                        Undo
                      </button>
                    )}
                  </div>
                </div>
              )}

              {!isRunningAnything && isWhatChangedOpen && whatChangedLines.length > 0 && (
                <ul className="v2-status-bar-details">
                  {whatChangedLines.map((line, idx) => (
                    <li key={idx}>{line}</li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {activeTab === "draft" ? (
            <DraftDocument
              evaluated={state.evaluated}
              sources={state.sources}
              figures={state.figures}
              guidance={guidanceItems}
              activeRuns={state.activeRuns}
              overviewSummary={overviewSummary}
              suggestedQuestions={suggestedQuestions}
              directionBrief={directionBrief}
              allowWebSearch={allowWebSearch}
              answerSummary={answerSummary}
              selectedClaimId={focusedAskClaimId ?? drawerTarget?.claimId}
              onUpdateMeta={handleUpdateMeta}
              onSelectQuestion={handleSelectQuestion}
              onToggleAllowWebSearch={handleToggleAllowWebSearch}
              onStartDirectionGrill={handleStartDirectionGrill}
              onResolveDirectionGrill={handleResolveDirectionGrill}
              onAddSources={handleChooseFiles}
              onSearchPapers={handleSearchPapers}
              onStartIntake={handleStartIntake}
              onEditClaim={handleEditClaim}
              onPinClaim={handlePinClaim}
              onDismissClaim={handleDismissClaim}
              onAddGuidance={handleAddGuidance}
              onDeleteGuidance={handleDeleteGuidance}
              onAcceptChange={handleAcceptChange}
              onRejectChange={handleRejectChange}
              onInspectClaim={(claimId, checkId) => {
                const target = state.evaluated.claims.find((c) => c.claim.id === claimId);
                if (target !== undefined && target.claim.retiredAt === undefined) {
                  setFocusedAskClaimId(claimId);
                }
                setDrawerTarget({ claimId, ...(checkId !== undefined ? { checkId } : {}), tab: "evidence" });
              }}
              onInspectLiveValue={(claimId, checkId) => {
                const target = state.evaluated.claims.find((c) => c.claim.id === claimId);
                if (target !== undefined && target.claim.retiredAt === undefined) {
                  setFocusedAskClaimId(claimId);
                }
                setDrawerTarget({ claimId, checkId, tab: "params" });
              }}
              onChallengeClaim={handleChallengeClaim}
              onTestClaim={handleTestClaim}
              onSearchForClaim={handleSearchForClaim}
            />
          ) : (
            <div className="v2-figures-container">
              <div className="v2-figures-back-row">
                <button
                  type="button"
                  className="v2-btn v2-btn--ghost v2-btn--sm"
                  onClick={() => setActiveTab("draft")}
                >
                  <ArrowLeft size={13} strokeWidth={2} aria-hidden="true" />
                  Back to findings
                </button>
              </div>
              <FiguresGallery
                figures={state.figures}
                claims={state.evaluated.claims}
                checks={state.evaluated.project.checks}
                checkFreshness={state.evaluated.checkFreshness}
                onInspectCheck={(checkId, claimId) =>
                  setDrawerTarget({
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

        {drawerTarget !== undefined && (
          <>
            <div
              className="v2-drawer-backdrop"
              onClick={() => setDrawerTarget(undefined)}
              aria-hidden="true"
            />
            <EvidenceDrawer
              projectId={projectId}
              evaluated={state.evaluated}
              sources={state.sources}
              figures={state.figures}
              claimId={drawerTarget.claimId}
              initialCheckId={drawerTarget.checkId}
              initialTab={drawerTarget.tab}
              onStateUpdated={adoptState}
              onClose={() => setDrawerTarget(undefined)}
            />
          </>
        )}
      </div>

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
                        setDrawerTarget(undefined);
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
            <input
              ref={askInputRef}
              type="text"
              className="v2-ask-input"
              value={askPrompt}
              onChange={(event) => setAskPrompt(event.target.value)}
              placeholder={
                saveAsFocus
                  ? "Add a standing focus rule for future runs (e.g. ignore mouse data)…"
                  : "Ask a question, propose a hypothesis, search for papers/data, or steer the focus…"
              }
              aria-label="Ask or steer project"
            />
            <button
              type="button"
              aria-pressed={saveAsFocus}
              className={saveAsFocus ? "v2-always-toggle v2-always-toggle--active" : "v2-always-toggle"}
              onClick={() => setSaveAsFocus((on) => !on)}
              title="Save this instruction as a standing Focus rule for all future runs"
            >
              <Compass size={12} strokeWidth={2} aria-hidden="true" />
              <span>Always</span>
            </button>
            <button
              type="submit"
              className="v2-btn v2-btn--primary v2-ask-send"
              disabled={isSendingAsk || askPrompt.trim() === ""}
            >
              {isSendingAsk ? (
                <Loader2 size={14} className="v2-spin" aria-hidden="true" />
              ) : (
                <Send size={14} strokeWidth={2} aria-hidden="true" />
              )}
              <span>{saveAsFocus ? "Save focus" : "Send"}</span>
            </button>
          </div>
        </form>
      </footer>

      {isDragOver && (
        <div className="v2-drop-cover" aria-hidden="true">
          <div className="v2-drop-cover-inner">
            <FileUp size={26} strokeWidth={1.6} aria-hidden="true" />
            <span>Drop PDFs, CSV, or TSV files to add them to this project</span>
          </div>
        </div>
      )}

      {statusToast !== undefined && (
        <div className="v2-status-toast" role="status">
          <span className="v2-export-toast-icon" aria-hidden="true">
            <Check size={14} strokeWidth={2.3} />
          </span>
          <span className="v2-status-toast-text">{statusToast}</span>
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
    </div>
  );
}
