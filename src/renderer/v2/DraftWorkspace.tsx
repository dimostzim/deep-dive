import {
  AlertTriangle,
  BookOpen,
  Check,
  Download,
  FileText,
  FileUp,
  FolderOpen,
  Image as ImageIcon,
  Loader2,
  Plus,
  Send,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent } from "react";
import { createPortal } from "react-dom";
import type { AgentProgramChoice, Theme } from "../../shared/api.ts";
import type {
  V2AutopilotConfig,
  V2ExportResponse,
  V2ProjectStateResponse,
} from "../../v2/api-types.ts";
import { AgentProgramPicker } from "../AgentProgramPicker.tsx";
import { readDroppedFiles } from "../dropped-files.ts";
import { resolveInitialHomeChoice } from "../picker-state.ts";
import { useAgentProgramSetup } from "../useAgentProgramSetup.ts";
import { AutopilotPopover } from "./AutopilotPopover.tsx";
import { BriefingBanner, hasBriefingContent } from "./BriefingBanner.tsx";
import { DraftDocument } from "./DraftDocument.tsx";
import { EvidenceDrawer, type EvidenceDrawerTab } from "./EvidenceDrawer.tsx";
import { FiguresGallery } from "./FiguresGallery.tsx";
import {
  acceptV2Change,
  addV2Claim,
  addV2Sources,
  askV2Project,
  editV2Claim,
  exportV2Project,
  openV2SourcePage,
  readV2Project,
  rejectV2Change,
  startV2Autopilot,
  startV2Intake,
  stopV2Autopilot,
  stopV2Run,
  subscribeV2ProjectEvents,
  triggerV2BreakIt,
  updateV2Meta,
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

export function DraftWorkspace({
  projectId,
  runBarSlot,
  onBack,
  onTitleChange,
}: DraftWorkspaceProps) {
  const [state, setState] = useState<V2ProjectStateResponse>();
  const [loadError, setLoadError] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [isReconnecting, setIsReconnecting] = useState(false);
  const [activeTab, setActiveTab] = useState<WorkspaceTab>("draft");
  const [drawerTarget, setDrawerTarget] = useState<DrawerTarget>();
  const [isAutopilotOpen, setIsAutopilotOpen] = useState(false);
  const [isAutopilotBusy, setIsAutopilotBusy] = useState(false);
  const [isAddClaimOpen, setIsAddClaimOpen] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [exportToast, setExportToast] = useState<V2ExportResponse>();
  const [dismissedBriefingKey, setDismissedBriefingKey] = useState<string>();
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // Ask Bar state
  const [askPrompt, setAskPrompt] = useState("");
  const [askKind, setAskKind] = useState<"ask" | "literature">("ask");
  const [isSendingAsk, setIsSendingAsk] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [localChoice, setLocalChoice] = useState<AgentProgramChoice>();

  const setup = useAgentProgramSetup({ subscribeEvents: pickerOpen });
  const revisionRef = useRef(-1);
  const dragDepthRef = useRef(0);

  const adoptState = useCallback(
    (next: V2ProjectStateResponse) => {
      if (next.evaluated.project.id !== projectId) return;
      if (next.revision < revisionRef.current) return;
      revisionRef.current = next.revision;
      setState(next);
      setLoadError(undefined);
      onTitleChange?.(projectId, next.evaluated.project.title);
    },
    [projectId, onTitleChange],
  );

  // Initial load + live SSE subscription with clean automatic reconnect.
  useEffect(() => {
    revisionRef.current = -1;
    setState(undefined);
    setLoadError(undefined);
    setActionError(undefined);
    setDrawerTarget(undefined);
    setDismissedBriefingKey(undefined);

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

  // Countdown tick while Autopilot is running.
  useEffect(() => {
    if (!state?.autopilot.isRunning) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [state?.autopilot.isRunning]);

  // Effective agent program choice: local override -> project saved choice -> single ready default.
  const effectiveChoice = useMemo(() => {
    if (localChoice !== undefined) return localChoice;
    if (state?.agentProgramChoice !== undefined) return state.agentProgramChoice;
    return resolveInitialHomeChoice(setup.reports, undefined);
  }, [localChoice, state?.agentProgramChoice, setup.reports]);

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
      const updated = await addV2Sources(projectId, filePaths);
      adoptState(updated);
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

  async function handleAddClaim(text: string, competingGroupId?: string) {
    const updated = await addV2Claim(projectId, {
      text,
      ...(competingGroupId !== undefined ? { competingGroupId } : {}),
    });
    adoptState(updated);
  }

  async function handleEditClaim(claimId: string, text: string, competingGroupId?: string | null) {
    const updated = await editV2Claim(projectId, claimId, {
      text,
      ...(competingGroupId !== undefined ? { competingGroupId } : {}),
    });
    adoptState(updated);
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

  async function handleRejectChange(changeId: string) {
    setActionError(undefined);
    try {
      const updated = await rejectV2Change(projectId, changeId);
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

  async function handleStartIntake() {
    setActionError(undefined);
    try {
      const updated = await startV2Intake(projectId, effectiveChoice);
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

  async function handleSubmitAsk(event: FormEvent) {
    event.preventDefault();
    const prompt = askPrompt.trim();
    if (prompt === "" || isSendingAsk) return;
    setIsSendingAsk(true);
    setActionError(undefined);
    try {
      const updated = await askV2Project(projectId, {
        prompt,
        kind: askKind,
        ...(drawerTarget?.claimId !== undefined ? { claimId: drawerTarget.claimId } : {}),
        ...(effectiveChoice !== undefined ? { choice: effectiveChoice } : {}),
      });
      adoptState(updated);
      setAskPrompt("");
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

  function scrollToClaim(claimId: string) {
    setActiveTab("draft");
    setDrawerTarget({ claimId, tab: "evidence" });
    requestAnimationFrame(() => {
      document.getElementById(`v2-claim-${claimId}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
  }

  const activeBriefing = state?.lastBriefing ?? state?.autopilot.lastBriefing;
  const briefingKey = useMemo(() => {
    if (!hasBriefingContent(activeBriefing)) return undefined;
    return JSON.stringify({
      t: activeBriefing.statusTransitions.map((x) => `${x.claimId}:${x.afterStatus ?? ""}`),
      c: activeBriefing.addedCheckIds,
      b: activeBriefing.newBreakItSummaries.map((x) => x.checkId),
      p: activeBriefing.newPendingChangeIds,
      s: activeBriefing.stopReason ?? "",
      e: activeBriefing.elapsedMs ?? "",
    });
  }, [activeBriefing]);

  const showBriefing =
    hasBriefingContent(activeBriefing) && briefingKey !== undefined && dismissedBriefingKey !== briefingKey;

  const primaryActiveRun = state?.activeRuns[0];
  const autopilotRemaining = formatRemainingShort(state?.autopilot.deadlineAt, nowMs);

  const topBarControls =
    state !== undefined && runBarSlot !== null
      ? createPortal(
          <div className="v2-topbar-controls">
            <div className="v2-segmented v2-segmented--topbar" role="tablist" aria-label="Workspace view">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "draft"}
                className={activeTab === "draft" ? "v2-segmented-btn v2-segmented-btn--active" : "v2-segmented-btn"}
                onClick={() => setActiveTab("draft")}
              >
                <FileText size={13} strokeWidth={2} aria-hidden="true" />
                Draft
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "figures"}
                className={activeTab === "figures" ? "v2-segmented-btn v2-segmented-btn--active" : "v2-segmented-btn"}
                onClick={() => setActiveTab("figures")}
              >
                <ImageIcon size={13} strokeWidth={2} aria-hidden="true" />
                Figures
                <span className="v2-tab-count">{state.figures.length}</span>
              </button>
            </div>

            {primaryActiveRun !== undefined && (
              <div className="v2-active-run-pill" title={primaryActiveRun.progress || primaryActiveRun.label}>
                <Loader2 size={13} className="v2-spin" aria-hidden="true" />
                <span className="v2-active-run-label">{primaryActiveRun.label}</span>
                <button
                  type="button"
                  className="v2-active-run-stop"
                  onClick={() => void handleStopActiveRun(primaryActiveRun.id)}
                  title="Stop active run"
                  aria-label="Stop active run"
                >
                  <Square size={10} fill="currentColor" aria-hidden="true" />
                  Stop
                </button>
              </div>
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
                    <span>Autopilot</span>
                    {autopilotRemaining !== undefined && (
                      <span className="v2-topbar-countdown">{autopilotRemaining}</span>
                    )}
                  </>
                ) : (
                  <>
                    <Sparkles size={13.5} strokeWidth={1.9} aria-hidden="true" />
                    <span>Autopilot</span>
                  </>
                )}
              </button>
              {isAutopilotOpen && (
                <AutopilotPopover
                  autopilot={state.autopilot}
                  claims={state.evaluated.claims}
                  choice={effectiveChoice}
                  isBusy={isAutopilotBusy}
                  onStart={handleStartAutopilot}
                  onStop={handleStopAutopilot}
                  onClose={() => setIsAutopilotOpen(false)}
                />
              )}
            </div>

            <button
              type="button"
              className="v2-topbar-btn"
              onClick={handleChooseFiles}
              title="Add PDF or CSV source files"
            >
              <Plus size={14} strokeWidth={2.2} aria-hidden="true" />
              <span className="v2-topbar-btn-label">Sources</span>
            </button>

            <button
              type="button"
              className="v2-topbar-btn"
              disabled={isExporting}
              onClick={() => void handleExport()}
              title="Export reproducible Living Results Draft and verification scripts"
            >
              {isExporting ? (
                <Loader2 size={13.5} className="v2-spin" aria-hidden="true" />
              ) : (
                <Download size={13.5} strokeWidth={2} aria-hidden="true" />
              )}
              <span className="v2-topbar-btn-label">Export</span>
            </button>
          </div>,
          runBarSlot,
        )
      : null;

  if (loadError !== undefined && state === undefined) {
    return (
      <div className="v2-workspace-state">
        <div className="v2-empty-box">
          <AlertTriangle size={20} strokeWidth={2} className="v2-error-icon" aria-hidden="true" />
          <h2 className="v2-empty-title">Could not load research draft</h2>
          <p className="v2-empty-subtitle">{loadError}</p>
          <button type="button" className="v2-btn v2-btn--secondary" onClick={onBack}>
            Back to projects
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
          <span>Loading Living Results Draft…</span>
        </div>
      </div>
    );
  }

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

          {showBriefing && activeBriefing !== undefined && (
            <BriefingBanner
              briefing={activeBriefing}
              onDismiss={() => setDismissedBriefingKey(briefingKey)}
              onSelectClaim={scrollToClaim}
            />
          )}

          {activeTab === "draft" ? (
            <DraftDocument
              evaluated={state.evaluated}
              sources={state.sources}
              figures={state.figures}
              activeRuns={state.activeRuns}
              selectedClaimId={drawerTarget?.claimId}
              isAddClaimOpen={isAddClaimOpen}
              onSetAddClaimOpen={setIsAddClaimOpen}
              onUpdateMeta={handleUpdateMeta}
              onAddSources={handleChooseFiles}
              onStartIntake={handleStartIntake}
              onAddClaim={handleAddClaim}
              onEditClaim={handleEditClaim}
              onAcceptChange={handleAcceptChange}
              onRejectChange={handleRejectChange}
              onInspectClaim={(claimId, checkId) =>
                setDrawerTarget({ claimId, ...(checkId !== undefined ? { checkId } : {}), tab: "evidence" })
              }
              onInspectLiveValue={(claimId, checkId) =>
                setDrawerTarget({ claimId, checkId, tab: "params" })
              }
              onChallengeClaim={handleChallengeClaim}
            />
          ) : (
            <FiguresGallery
              figures={state.figures}
              claims={state.evaluated.claims}
              onInspectCheck={(checkId, claimId) =>
                setDrawerTarget({
                  checkId,
                  ...(claimId !== undefined ? { claimId } : {}),
                  tab: "evidence",
                })
              }
              onOpenSourcePage={(sourceFile, page) => void handleOpenSourcePage(sourceFile, page)}
            />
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
          <div className="v2-ask-top-row">
            <div className="v2-segmented v2-segmented--sm" role="group" aria-label="Prompt mode">
              <button
                type="button"
                className={askKind === "ask" ? "v2-segmented-btn v2-segmented-btn--active" : "v2-segmented-btn"}
                onClick={() => setAskKind("ask")}
              >
                Ask
              </button>
              <button
                type="button"
                className={askKind === "literature" ? "v2-segmented-btn v2-segmented-btn--active" : "v2-segmented-btn"}
                onClick={() => setAskKind("literature")}
              >
                <BookOpen size={12} strokeWidth={2} aria-hidden="true" />
                Find literature
              </button>
            </div>

            {drawerTarget?.claimId !== undefined && (
              <span className="v2-ask-context-chip">
                Focused on <code>{drawerTarget.claimId}</code>
                <button
                  type="button"
                  className="v2-chip-clear"
                  onClick={() => setDrawerTarget(undefined)}
                  aria-label="Clear focused claim"
                >
                  <X size={11} strokeWidth={2.2} aria-hidden="true" />
                </button>
              </span>
            )}

            <div className="v2-ask-bar-tools">
              <button
                type="button"
                className="v2-btn v2-btn--ghost v2-btn--xs"
                onClick={() => {
                  setActiveTab("draft");
                  setIsAddClaimOpen((open) => !open);
                }}
              >
                <Plus size={12} strokeWidth={2.2} aria-hidden="true" />
                Add manual claim
              </button>
              <div className="v2-picker-wrap">
                <AgentProgramPicker
                  setup={setup}
                  preferredSide="above"
                  choice={effectiveChoice}
                  onChoose={(choice) => void handleChooseAgentProgram(choice)}
                  onOpenChange={setPickerOpen}
                  problemLead="The next run cannot start"
                />
              </div>
            </div>
          </div>

          <div className="v2-ask-input-row">
            <input
              type="text"
              className="v2-ask-input"
              value={askPrompt}
              onChange={(event) => setAskPrompt(event.target.value)}
              placeholder={
                askKind === "literature"
                  ? "Search papers or compare claims against published studies…"
                  : "Ask a question, test a hypothesis, or request a new check…"
              }
              aria-label={askKind === "literature" ? "Find literature prompt" : "Ask prompt"}
            />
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
              <span>Send</span>
            </button>
          </div>
        </form>
      </footer>

      {isDragOver && (
        <div className="v2-drop-cover" aria-hidden="true">
          <div className="v2-drop-cover-inner">
            <FileUp size={26} strokeWidth={1.6} aria-hidden="true" />
            <span>Drop PDF or CSV files to add them to this draft</span>
          </div>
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
            </span>
            <code className="v2-export-toast-path" title={exportToast.exportFolder}>
              {exportToast.exportFolder}
            </code>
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
