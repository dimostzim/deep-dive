import {
  AlertTriangle,
  ChevronRight,
  FileText,
  FileUp,
  Globe,
  Loader2,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useEffect, useRef, useState, type DragEvent, type FormEvent } from "react";
import type { AgentProgramChoice } from "../../shared/api.ts";
import type { V2ProjectSummary } from "../../v2/api-types.ts";
import {
  DISPLAY_CLAIM_BUCKETS,
  DISPLAY_CLAIM_BUCKET_LABELS,
  type DisplayClaimBucket,
} from "../../v2/claim-buckets.ts";
import { resolveTextWithLiveValues } from "../../v2/draft-renderer.ts";
import { AgentProgramPicker } from "../AgentProgramPicker.tsx";
import { readSettings } from "../api.ts";
import { readDroppedFiles } from "../dropped-files.ts";
import { findChoiceProblem, resolveInitialHomeChoice } from "../picker-state.ts";
import { useAgentProgramSetup } from "../useAgentProgramSetup.ts";
import { createV2Project, deleteV2Project, listV2Projects } from "./v2-api.ts";

export interface V2HomeProps {
  onOpenProject: (project: { id: string; title: string }) => void;
}

const DISPLAY_BUCKET_TONE: Readonly<
  Record<DisplayClaimBucket, "good" | "warn" | "danger" | "inconclusive" | "neutral">
> = {
  replicated: "good",
  supported: "good",
  reported: "neutral",
  fragile: "warn",
  rejected: "danger",
  needsRerun: "warn",
  needsConfirmation: "warn",
  papersDisagree: "warn",
  needsData: "warn",
  inconclusive: "inconclusive",
  untested: "neutral",
};

function summarizeProjectStatuses(
  statusCounts: V2ProjectSummary["statusCounts"],
  displayStatusCounts?: V2ProjectSummary["displayStatusCounts"],
): Array<{
  tone: "good" | "warn" | "danger" | "inconclusive" | "neutral";
  count: number;
  label: string;
}> {
  const items: Array<{
    tone: "good" | "warn" | "danger" | "inconclusive" | "neutral";
    count: number;
    label: string;
  }> = [];
  if (displayStatusCounts !== undefined) {
    for (const bucket of DISPLAY_CLAIM_BUCKETS) {
      const count = displayStatusCounts[bucket] ?? 0;
      if (count > 0) {
        items.push({
          tone: DISPLAY_BUCKET_TONE[bucket],
          count,
          label: DISPLAY_CLAIM_BUCKET_LABELS[bucket],
        });
      }
    }
    return items;
  }
  const replicated = statusCounts.replicated ?? 0;
  const supported = statusCounts.observed ?? 0;
  const fragile = statusCounts.fragile ?? 0;
  const ruledOut = statusCounts.contradicted ?? 0;
  const stale = statusCounts.stale ?? 0;
  const untested = statusCounts.untested ?? 0;
  if (replicated > 0) items.push({ tone: "good", count: replicated, label: DISPLAY_CLAIM_BUCKET_LABELS.replicated });
  if (supported > 0) items.push({ tone: "good", count: supported, label: DISPLAY_CLAIM_BUCKET_LABELS.supported });
  if (fragile > 0) items.push({ tone: "warn", count: fragile, label: DISPLAY_CLAIM_BUCKET_LABELS.fragile });
  if (ruledOut > 0) items.push({ tone: "danger", count: ruledOut, label: DISPLAY_CLAIM_BUCKET_LABELS.rejected });
  if (stale > 0) items.push({ tone: "warn", count: stale, label: DISPLAY_CLAIM_BUCKET_LABELS.needsRerun });
  if (untested > 0) items.push({ tone: "neutral", count: untested, label: DISPLAY_CLAIM_BUCKET_LABELS.untested });
  return items;
}

function fileBasename(fullPath: string): string {
  const parts = fullPath.split(/[\\/]/);
  return parts[parts.length - 1] ?? fullPath;
}

function formatRelativeTime(isoDate: string): string {
  const parsed = Date.parse(isoDate);
  if (!Number.isFinite(parsed)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - parsed) / 1000));
  if (diffSec < 60) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 14) return `${days}d ago`;
  return new Date(parsed).toLocaleDateString();
}

export function V2Home({ onOpenProject }: V2HomeProps) {
  const [projects, setProjects] = useState<V2ProjectSummary[]>();
  const [listError, setListError] = useState<string>();

  const [title, setTitle] = useState("");
  const [question, setQuestion] = useState("");
  const [sourcePaths, setSourcePaths] = useState<string[]>([]);
  const [allowWebSearch, setAllowWebSearch] = useState(true);
  const [isDragOver, setIsDragOver] = useState(false);
  const [formError, setFormError] = useState<string>();
  const [isCreating, setIsCreating] = useState(false);

  const [savedChoice, setSavedChoice] = useState<AgentProgramChoice>();
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [selectedChoice, setSelectedChoice] = useState<AgentProgramChoice>();
  const hasUserChosenRef = useRef(false);
  const isCreatingRef = useRef(false);
  const isMountedRef = useRef(true);

  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string>();
  const [deletingIds, setDeletingIds] = useState<ReadonlySet<string>>(() => new Set());

  const setup = useAgentProgramSetup({ subscribeEvents: true });

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let isActive = true;
    listV2Projects().then(
      (loaded) => {
        if (!isActive) return;
        setProjects(loaded);
        setListError(undefined);
      },
      (err: Error) => {
        if (!isActive) return;
        setListError(err.message);
      },
    );

    readSettings().then(
      (settings) => {
        if (!isActive) return;
        setSavedChoice(settings.lastAgentProgramChoice);
        setSettingsLoaded(true);
      },
      () => {
        if (isActive) setSettingsLoaded(true);
      },
    );

    return () => {
      isActive = false;
    };
  }, []);

  useEffect(() => {
    if (hasUserChosenRef.current || !settingsLoaded || setup.reports === undefined) return;
    setSelectedChoice(resolveInitialHomeChoice(setup.reports, savedChoice));
  }, [settingsLoaded, savedChoice, setup.reports]);

  const selectedChoiceProblem =
    selectedChoice === undefined ? undefined : findChoiceProblem(selectedChoice, setup.reports);
  const isChoiceReady =
    selectedChoice !== undefined && setup.reports !== undefined && selectedChoiceProblem === undefined;

  const needsReadyModel =
    sourcePaths.length > 0 || (question.trim() !== "" && allowWebSearch);

  const canCreate =
    !isCreating &&
    !setup.isSetupActive &&
    title.trim() !== "" &&
    (!needsReadyModel || isChoiceReady);

  function addPaths(paths: string[], refusal: string | undefined) {
    if (paths.length > 0) {
      setSourcePaths((current) => [...new Set([...current, ...paths])]);
    }
    setFormError(refusal);
  }

  function handleDrop(event: DragEvent) {
    event.preventDefault();
    setIsDragOver(false);
    const { sourcePaths: dropped, refusal } = readDroppedFiles(event.dataTransfer);
    addPaths(dropped, refusal);
  }

  function handleChooseFiles() {
    const choose = window.deepDive?.chooseFiles;
    if (typeof choose !== "function") {
      setFormError("Open the desktop app to choose files from disk.");
      return;
    }
    choose().then(
      (chosen) => {
        if (!isMountedRef.current) return;
        if (chosen.length > 0) addPaths(chosen, undefined);
      },
      (err: Error) => {
        if (isMountedRef.current) setFormError(err.message);
      },
    );
  }

  function removeSourcePath(pathToRemove: string) {
    setSourcePaths((current) => current.filter((item) => item !== pathToRemove));
    setFormError(undefined);
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (isCreatingRef.current || !canCreate) return;
    isCreatingRef.current = true;
    setIsCreating(true);
    setFormError(undefined);
    try {
      const created = await createV2Project({
        title: title.trim(),
        ...(question.trim() !== "" ? { question: question.trim() } : {}),
        ...(sourcePaths.length > 0 ? { sourcePaths } : {}),
        ...(selectedChoice !== undefined ? { choice: selectedChoice } : {}),
        startIntake: sourcePaths.length > 0,
        allowWebSearch,
      });
      if (!isMountedRef.current) return;
      onOpenProject({
        id: created.evaluated.project.id,
        title: resolveTextWithLiveValues(
          created.evaluated.project.title,
          created.evaluated.project.checks,
          { checkFreshness: created.evaluated.checkFreshness },
        ),
      });
    } catch (err) {
      if (!isMountedRef.current) return;
      setFormError((err as Error).message);
      isCreatingRef.current = false;
      setIsCreating(false);
    }
  }

  async function handleConfirmDelete(projectId: string) {
    setDeletingIds((prev) => new Set(prev).add(projectId));
    setListError(undefined);
    try {
      await deleteV2Project(projectId);
      if (!isMountedRef.current) return;
      setProjects((current) => current?.filter((item) => item.id !== projectId));
      setConfirmingDeleteId((current) => (current === projectId ? undefined : current));
    } catch (err) {
      if (!isMountedRef.current) return;
      setListError((err as Error).message);
    } finally {
      if (isMountedRef.current) {
        setDeletingIds((prev) => {
          const next = new Set(prev);
          next.delete(projectId);
          return next;
        });
      }
    }
  }

  return (
    <div className="v2-home">
      <form className="v2-create-card" onSubmit={(event) => void handleSubmit(event)}>
        <h1 className="v2-home-section-heading">New project</h1>

        <div className="v2-create-grid">
          <label className="v2-field">
            <span className="v2-field-label v2-field-label--home">Project title</span>
            <input
              type="text"
              className="v2-input"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="e.g. TR9 Fluorescence & Cell Viability"
              required
            />
          </label>

          <label className="v2-field">
            <span className="v2-field-label v2-field-label--home">Research question (optional)</span>
            <input
              type="text"
              className="v2-input"
              value={question}
              onChange={(event) => setQuestion(event.target.value)}
              placeholder="What do you want to find out? Leave blank to explore your files first"
            />
          </label>
        </div>

        <div
          className={isDragOver ? "v2-dropzone v2-dropzone--active" : "v2-dropzone"}
          onDragOver={(event) => {
            event.preventDefault();
            setIsDragOver(true);
          }}
          onDragLeave={() => setIsDragOver(false)}
          onDrop={handleDrop}
        >
          <div className="v2-dropzone-center">
            {isDragOver ? (
              <FileUp size={22} strokeWidth={1.8} className="v2-accent-icon" aria-hidden="true" />
            ) : (
              <Upload size={22} strokeWidth={1.7} className="v2-muted-icon" aria-hidden="true" />
            )}
            <p className="v2-dropzone-title">Drop papers and data files</p>
            <button type="button" className="v2-btn v2-btn--ghost v2-btn--sm" onClick={handleChooseFiles}>
              Choose files
            </button>
          </div>

          {sourcePaths.length > 0 && (
            <ul className="v2-file-chips">
              {sourcePaths.map((path) => (
                <li key={path} className="v2-file-chip" title={path}>
                  <FileText size={12} strokeWidth={2} aria-hidden="true" />
                  <span className="v2-file-chip-name">{fileBasename(path)}</span>
                  <button
                    type="button"
                    className="v2-chip-clear"
                    onClick={() => removeSourcePath(path)}
                    aria-label={`Remove ${fileBasename(path)}`}
                  >
                    <X size={12} strokeWidth={2.2} aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        {formError !== undefined && <p className="v2-inline-error">{formError}</p>}

        <div className="v2-create-footer">
          <div className="v2-create-picker">
            <AgentProgramPicker
              setup={setup}
              preferredSide="below"
              choice={selectedChoice}
              onChoose={(nextChoice) => {
                hasUserChosenRef.current = true;
                setSelectedChoice(nextChoice);
              }}
              problemLead="Cannot start investigation"
            />
            <button
              type="button"
              className={allowWebSearch ? "v2-web-pill v2-web-pill--on" : "v2-web-pill"}
              aria-pressed={allowWebSearch}
              title={allowWebSearch ? "Web search on" : "Web search off"}
              onClick={() => setAllowWebSearch((on) => !on)}
            >
              <Globe size={13} strokeWidth={2} aria-hidden="true" />
              <span>{allowWebSearch ? "Web: On" : "Web: Off"}</span>
            </button>
            {needsReadyModel && !isChoiceReady && (
              <span className="v2-create-hint">
                {sourcePaths.length > 0
                  ? "Select a ready model to analyze attached sources."
                  : "Select a ready model to find related papers and data online."}
              </span>
            )}
          </div>

          <button type="submit" className="v2-btn v2-btn--primary" disabled={!canCreate}>
            {isCreating ? (
              <>
                <Loader2 size={14} className="v2-spin" aria-hidden="true" />
                Starting…
              </>
            ) : (
              <>
                <Sparkles size={14} strokeWidth={2} aria-hidden="true" />
                Start investigation
              </>
            )}
          </button>
        </div>
      </form>

      <section className="v2-projects-section" aria-label="Your projects">
        <div className="v2-section-header">
          <h2 className="v2-home-section-heading">Your projects</h2>
          {projects !== undefined && <span className="v2-count-pill">{projects.length}</span>}
        </div>

        {listError !== undefined && <p className="v2-inline-error">{listError}</p>}

        {projects === undefined ? (
          <div className="v2-drawer-loading">
            <Loader2 size={16} className="v2-spin" aria-hidden="true" />
            <span>Loading projects…</span>
          </div>
        ) : projects.length === 0 ? (
          <div className="v2-empty-box v2-empty-box--compact">
            <p className="v2-empty-subtitle">No projects yet.</p>
          </div>
        ) : (
          <div className="v2-projects-list">
            {projects.map((project) => {
              const isConfirming = confirmingDeleteId === project.id;
              const isDeleting = deletingIds.has(project.id);
              const hasLoadError = project.loadError !== undefined;
              const idMismatch = project.idMismatch;
              const hasIdMismatch = idMismatch !== undefined;
              const nonZeroStatuses = summarizeProjectStatuses(project.statusCounts, project.displayStatusCounts);
              const displayTitle = resolveTextWithLiveValues(project.title, {});
              const displayQuestion = resolveTextWithLiveValues(project.question, {});
              const displayFindingCount = project.findingCount ?? project.claimCount;

              return (
                <article
                  key={project.id}
                  className={
                    hasLoadError
                      ? "v2-project-row v2-project-row--error"
                      : hasIdMismatch
                        ? "v2-project-row v2-project-row--mismatch"
                        : "v2-project-row"
                  }
                >
                  <button
                    type="button"
                    className="v2-project-row-main"
                    disabled={hasLoadError}
                    onClick={() => {
                      if (!hasLoadError) {
                        onOpenProject({ id: project.id, title: displayTitle });
                      }
                    }}
                  >
                    <div className="v2-project-row-head">
                      <span className="v2-project-row-title">{displayTitle}</span>
                      {hasLoadError ? (
                        <span className="v2-project-error-badge" title={project.loadError}>
                          Could not open: {project.loadError}
                        </span>
                      ) : hasIdMismatch ? (
                        <span
                          className="v2-project-mismatch-badge"
                          title={`Folder "${idMismatch.folderId}" differs from project.json id "${idMismatch.storedId}"`}
                        >
                          <AlertTriangle size={12} strokeWidth={2.1} aria-hidden="true" />
                          <span>Folder ID mismatch · read-only</span>
                        </span>
                      ) : project.hasActiveRun ? (
                        <span className="v2-running-badge">
                          <Loader2 size={12} className="v2-spin" aria-hidden="true" />
                          Running
                        </span>
                      ) : null}
                    </div>

                    {!hasLoadError && hasIdMismatch && (
                      <p className="v2-project-mismatch-note">
                        Copied folder <code>{idMismatch.folderId}</code> still has id{" "}
                        <code>{idMismatch.storedId}</code> in <code>project.json</code>. Set{" "}
                        <code>&quot;id&quot;</code> in <code>project.json</code> to{" "}
                        <code>{idMismatch.folderId}</code>, or rename the folder to a new unique name
                        matching a new <code>&quot;id&quot;</code> in <code>project.json</code>, to
                        enable edits and deletion.
                      </p>
                    )}

                    {!hasLoadError && displayQuestion.trim() !== "" && (
                      <p className="v2-project-row-question">{displayQuestion}</p>
                    )}

                    {!hasLoadError && (
                      <div className="v2-project-row-meta">
                        <span className="v2-project-meta-item">
                          {project.sourceCount} {project.sourceCount === 1 ? "source" : "sources"}
                        </span>
                        <span className="v2-project-meta-item">
                          {displayFindingCount} {displayFindingCount === 1 ? "finding" : "findings"}
                        </span>
                        {nonZeroStatuses.map((status) => (
                          <span
                            key={`${status.tone}-${status.label}`}
                            className={`v2-status-dot-row v2-status-dot-row--${status.tone}`}
                          >
                            <span className="v2-status-dot" aria-hidden="true" />
                            <span className="v2-status-dot-label">
                              {status.count} {status.label}
                            </span>
                          </span>
                        ))}
                        <span className="v2-project-meta-time">{formatRelativeTime(project.updatedAt)}</span>
                      </div>
                    )}
                  </button>

                  <div className="v2-project-row-actions">
                    {isConfirming && !hasIdMismatch ? (
                      <div className="v2-delete-confirm">
                        <button
                          type="button"
                          className="v2-btn v2-btn--danger v2-btn--xs"
                          disabled={isDeleting || hasIdMismatch}
                          onClick={() => void handleConfirmDelete(project.id)}
                        >
                          {isDeleting ? "Deleting…" : "Delete"}
                        </button>
                        <button
                          type="button"
                          className="v2-btn v2-btn--ghost v2-btn--xs"
                          disabled={isDeleting}
                          onClick={() => setConfirmingDeleteId(undefined)}
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="v2-icon-btn v2-icon-btn--danger"
                        disabled={hasIdMismatch}
                        onClick={() => {
                          if (!hasIdMismatch) setConfirmingDeleteId(project.id);
                        }}
                        aria-label={`Delete ${displayTitle}`}
                        title={
                          hasIdMismatch
                            ? "Delete is disabled until project.json id matches this copied folder name"
                            : "Delete project"
                        }
                      >
                        <Trash2 size={14} strokeWidth={1.9} aria-hidden="true" />
                      </button>
                    )}
                    {!hasLoadError && (
                      <ChevronRight size={16} strokeWidth={1.8} className="v2-muted-icon" aria-hidden="true" />
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
