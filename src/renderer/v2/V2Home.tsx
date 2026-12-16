import {
  ChevronDown,
  ChevronRight,
  FileText,
  FileUp,
  FolderKanban,
  GitCompareArrows,
  Loader2,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useEffect, useRef, useState, type DragEvent, type FormEvent } from "react";
import type { AgentProgramChoice, BoardSummary } from "../../shared/api.ts";
import type { V2ProjectSummary } from "../../v2/api-types.ts";
import type { ClaimPrimaryStatus } from "../../v2/types.ts";
import { AgentProgramPicker } from "../AgentProgramPicker.tsx";
import { listBoards, readSettings } from "../api.ts";
import { readDroppedFiles } from "../dropped-files.ts";
import { findChoiceProblem, resolveInitialHomeChoice } from "../picker-state.ts";
import { useAgentProgramSetup } from "../useAgentProgramSetup.ts";
import { createV2Project, deleteV2Project, listV2Projects } from "./v2-api.ts";

export interface V2HomeProps {
  onOpenProject: (project: { id: string; title: string }) => void;
  onOpenV1Board?: (board: BoardSummary) => void;
}

const ORDERED_STATUSES: Array<{ key: ClaimPrimaryStatus; label: string }> = [
  { key: "replicated", label: "replicated" },
  { key: "observed", label: "observed" },
  { key: "fragile", label: "fragile" },
  { key: "contradicted", label: "contradicted" },
  { key: "stale", label: "stale" },
];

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

export function V2Home({ onOpenProject, onOpenV1Board }: V2HomeProps) {
  const [projects, setProjects] = useState<V2ProjectSummary[]>();
  const [listError, setListError] = useState<string>();

  const [title, setTitle] = useState("");
  const [question, setQuestion] = useState("");
  const [scopeNotes, setScopeNotes] = useState("");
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

  const [legacyBoards, setLegacyBoards] = useState<BoardSummary[]>([]);
  const [isLegacyOpen, setIsLegacyOpen] = useState(false);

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

    listBoards().then(
      (boards) => {
        if (isActive) setLegacyBoards(boards);
      },
      () => {
        // Legacy v1 boards are optional; stay quiet if unavailable.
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
        ...(scopeNotes.trim() !== "" ? { scopeNotes: scopeNotes.trim() } : {}),
        ...(sourcePaths.length > 0 ? { sourcePaths } : {}),
        ...(selectedChoice !== undefined ? { choice: selectedChoice } : {}),
        startIntake: sourcePaths.length > 0,
      });
      if (!isMountedRef.current) return;
      onOpenProject({
        id: created.evaluated.project.id,
        title: created.evaluated.project.title,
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
        <h1 className="v2-home-title">Living Results Drafts</h1>
        <p className="v2-home-subtitle">
          Drop your papers and tables to build a claim-by-claim scientific draft backed by executable Python checks.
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
            <span className="v2-field-label">Research question (optional)</span>
            <input
              type="text"
              className="v2-input"
              value={question}
              onChange={(event) => setQuestion(event.target.value)}
              placeholder="What are you investigating? Leave blank to explore your files first"
            />
          </label>

          <label className="v2-field">
            <span className="v2-field-label">Scope &amp; preferences (optional)</span>
            <input
              type="text"
              className="v2-input"
              value={scopeNotes}
              onChange={(event) => setScopeNotes(event.target.value)}
              placeholder="Optional preferences, e.g. ignore mouse data"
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
                <p className="v2-dropzone-title">Drop PDFs or CSV/TSV files here</p>
                <p className="v2-dropzone-hint">Sources are copied into the draft workspace and verified by hash.</p>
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
              problemLead="Cannot start intake"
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

      <section className="v2-projects-section" aria-label="Research Drafts">
        <div className="v2-section-header">
          <h2 className="v2-section-title">Research Drafts</h2>
          {projects !== undefined && <span className="v2-count-pill">{projects.length}</span>}
        </div>

        {listError !== undefined && <p className="v2-inline-error">{listError}</p>}

        {projects === undefined ? (
          <div className="v2-drawer-loading">
            <Loader2 size={16} className="v2-spin" aria-hidden="true" />
            <span>Loading research drafts…</span>
          </div>
        ) : projects.length === 0 ? (
          <div className="v2-empty-box v2-empty-box--compact">
            <p className="v2-empty-title">No research drafts yet</p>
            <p className="v2-empty-subtitle">Create your first Living Results Draft above to get started.</p>
          </div>
        ) : (
          <div className="v2-projects-list">
            {projects.map((project) => {
              const isConfirming = confirmingDeleteId === project.id;
              const isDeleting = deletingIds.has(project.id);
              const nonZeroStatuses = ORDERED_STATUSES.filter((item) => (project.statusCounts[item.key] ?? 0) > 0);

              return (
                <article key={project.id} className="v2-project-row">
                  <button
                    type="button"
                    className="v2-project-row-main"
                    onClick={() => onOpenProject({ id: project.id, title: project.title })}
                  >
                    <div className="v2-project-row-head">
                      <span className="v2-project-row-title">{project.title}</span>
                      {project.hasActiveRun && (
                        <span className="v2-running-badge">
                          <Loader2 size={12} className="v2-spin" aria-hidden="true" />
                          Running
                        </span>
                      )}
                      {project.pendingChangeCount > 0 && (
                        <span className="v2-pending-badge">
                          <GitCompareArrows size={11} strokeWidth={2} aria-hidden="true" />
                          {project.pendingChangeCount} pending
                        </span>
                      )}
                    </div>

                    {project.question.trim() !== "" && (
                      <p className="v2-project-row-question">{project.question}</p>
                    )}

                    <div className="v2-project-row-meta">
                      <span className="v2-project-meta-item">
                        {project.sourceCount} {project.sourceCount === 1 ? "source" : "sources"}
                      </span>
                      <span className="v2-project-meta-item">
                        {project.claimCount} {project.claimCount === 1 ? "claim" : "claims"}
                      </span>
                      {nonZeroStatuses.map((status) => (
                        <span
                          key={status.key}
                          className={`v2-status-pill v2-status-pill--${status.key} v2-status-pill--xs`}
                        >
                          {project.statusCounts[status.key]} {status.label}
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
                          {isDeleting ? "Deleting…" : "Confirm"}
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
                        title="Delete draft"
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

      {legacyBoards.length > 0 && (
        <section className="v2-legacy-section" aria-label="Legacy v1 boards">
          <button
            type="button"
            className="v2-legacy-toggle"
            aria-expanded={isLegacyOpen}
            onClick={() => setIsLegacyOpen((open) => !open)}
          >
            {isLegacyOpen ? (
              <ChevronDown size={15} strokeWidth={2} aria-hidden="true" />
            ) : (
              <ChevronRight size={15} strokeWidth={2} aria-hidden="true" />
            )}
            <FolderKanban size={14} strokeWidth={1.9} aria-hidden="true" />
            <span>Legacy v1 boards</span>
            <span className="v2-count-pill">{legacyBoards.length}</span>
          </button>

          {isLegacyOpen && (
            <div className="v2-legacy-list">
              {legacyBoards.map((board) => (
                <button
                  key={board.id}
                  type="button"
                  className="v2-legacy-row"
                  onClick={() => onOpenV1Board?.(board)}
                >
                  <span className="v2-legacy-row-name">{board.name}</span>
                  <span className="v2-legacy-row-meta">v1 board</span>
                  <ChevronRight size={14} strokeWidth={1.8} className="v2-muted-icon" aria-hidden="true" />
                </button>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
