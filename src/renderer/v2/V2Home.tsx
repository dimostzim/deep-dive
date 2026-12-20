import {
  ChevronRight,
  FileText,
  FileUp,
  Loader2,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useEffect, useRef, useState, type DragEvent, type FormEvent } from "react";
import type { AgentProgramChoice } from "../../shared/api.ts";
import type { V2ProjectSummary } from "../../v2/api-types.ts";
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

function summarizeProjectStatuses(statusCounts: V2ProjectSummary["statusCounts"]): Array<{
  tone: string;
  count: number;
  label: string;
}> {
  const held = (statusCounts.replicated ?? 0) + (statusCounts.observed ?? 0);
  const fragile = statusCounts.fragile ?? 0;
  const ruledOut = statusCounts.contradicted ?? 0;
  const stale = statusCounts.stale ?? 0;
  const items: Array<{ tone: string; count: number; label: string }> = [];
  if (held > 0) items.push({ tone: "held", count: held, label: "supported" });
  if (fragile > 0) items.push({ tone: "fragile", count: fragile, label: "fragile" });
  if (ruledOut > 0) items.push({ tone: "ruled-out", count: ruledOut, label: "rejected" });
  if (stale > 0) items.push({ tone: "stale", count: stale, label: "needs rerun" });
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

  const canCreate =
    !isCreating &&
    !setup.isSetupActive &&
    title.trim() !== "" &&
    (sourcePaths.length === 0 || isChoiceReady);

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
      <div className="v2-home-intro">
        <h1 className="v2-home-title">Projects</h1>
        <p className="v2-home-subtitle">
          Drop your papers and data tables to test hypotheses and build reproducible results backed by runnable Python checks.
        </p>
      </div>

      <form className="v2-create-card" onSubmit={(event) => void handleSubmit(event)}>
        <div className="v2-create-grid">
          <label className="v2-field">
            <span className="v2-field-label">Project title</span>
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
            <span className="v2-field-label">Research question (optional — leave blank for suggested questions)</span>
            <input
              type="text"
              className="v2-input"
              value={question}
              onChange={(event) => setQuestion(event.target.value)}
              placeholder="Leave blank to get suggested questions from your files"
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
          <div className="v2-dropzone-head">
            <div className="v2-dropzone-copy">
              {isDragOver ? (
                <FileUp size={18} strokeWidth={1.9} className="v2-accent-icon" aria-hidden="true" />
              ) : (
                <Upload size={18} strokeWidth={1.8} className="v2-muted-icon" aria-hidden="true" />
              )}
              <div>
                <p className="v2-dropzone-title">Drop PDFs, CSV, or TSV files</p>
                <p className="v2-dropzone-hint">Files are copied into the project folder and verified by hash.</p>
              </div>
            </div>
            <button type="button" className="v2-btn v2-btn--secondary v2-btn--sm" onClick={handleChooseFiles}>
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
            {sourcePaths.length > 0 && !isChoiceReady && (
              <span className="v2-create-hint">Select a ready model to analyze attached sources.</span>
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
          <h2 className="v2-section-title">Your projects</h2>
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
            <p className="v2-empty-title">No projects yet</p>
            <p className="v2-empty-subtitle">Create your first project above to get started.</p>
          </div>
        ) : (
          <div className="v2-projects-list">
            {projects.map((project) => {
              const isConfirming = confirmingDeleteId === project.id;
              const isDeleting = deletingIds.has(project.id);
              const nonZeroStatuses = summarizeProjectStatuses(project.statusCounts);
              const displayTitle = resolveTextWithLiveValues(project.title, {});
              const displayQuestion = resolveTextWithLiveValues(project.question, {});

              return (
                <article key={project.id} className="v2-project-row">
                  <button
                    type="button"
                    className="v2-project-row-main"
                    onClick={() => onOpenProject({ id: project.id, title: displayTitle })}
                  >
                    <div className="v2-project-row-head">
                      <span className="v2-project-row-title">{displayTitle}</span>
                      {project.hasActiveRun && (
                        <span className="v2-running-badge">
                          <Loader2 size={12} className="v2-spin" aria-hidden="true" />
                          Running
                        </span>
                      )}
                    </div>

                    {displayQuestion.trim() !== "" && (
                      <p className="v2-project-row-question">{displayQuestion}</p>
                    )}

                    <div className="v2-project-row-meta">
                      <span className="v2-project-meta-item">
                        {project.sourceCount} {project.sourceCount === 1 ? "source" : "sources"}
                      </span>
                      <span className="v2-project-meta-item">
                        {project.claimCount} {project.claimCount === 1 ? "finding" : "findings"}
                      </span>
                      {nonZeroStatuses.map((status) => (
                        <span
                          key={status.tone}
                          className={`v2-outcome-pill v2-outcome-pill--${status.tone} v2-outcome-pill--xs`}
                        >
                          {status.count} {status.label}
                        </span>
                      ))}
                      <span className="v2-project-meta-time">{formatRelativeTime(project.updatedAt)}</span>
                    </div>
                  </button>

                  <div className="v2-project-row-actions">
                    {isConfirming ? (
                      <div className="v2-delete-confirm">
                        <button
                          type="button"
                          className="v2-btn v2-btn--danger v2-btn--xs"
                          disabled={isDeleting}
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
                        onClick={() => setConfirmingDeleteId(project.id)}
                        aria-label={`Delete ${project.title}`}
                        title="Delete project"
                      >
                        <Trash2 size={14} strokeWidth={1.9} aria-hidden="true" />
                      </button>
                    )}
                    <ChevronRight size={16} strokeWidth={1.8} className="v2-muted-icon" aria-hidden="true" />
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
