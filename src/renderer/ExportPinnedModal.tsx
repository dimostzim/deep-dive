import { AlertTriangle, Check, Folder, FolderOpen, X } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { BoardReport, ExportPinnedResponse } from "../shared/api.ts";
import { exportPinned } from "./api.ts";

const FOCUSABLE_SELECTOR =
  'button:not(:disabled), input:not(:disabled):not(.visually-hidden):not([type="hidden"]), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

/** Modal dialog for exporting pinned cards on a board into a reproducible repository and scientific report. */
export function ExportPinnedModal({
  board,
  pinnedCount,
  onClose,
}: {
  board: BoardReport;
  pinnedCount: number;
  onClose: () => void;
}) {
  const [title, setTitle] = useState(board.name);
  const [notes, setNotes] = useState("");
  const [destinationFolder, setDestinationFolder] = useState("");
  const [initGit, setInitGit] = useState(true);
  const [synthesizeReport, setSynthesizeReport] = useState(false);
  const [isChoosingFolder, setIsChoosingFolder] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<ExportPinnedResponse>();
  const [openFolderError, setOpenFolderError] = useState<string>();

  const isSubmittingRef = useRef(false);
  const isMountedRef = useRef(true);
  const abortControllerRef = useRef<AbortController | null>(null);
  const modalRef = useRef<HTMLDivElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const destinationInputRef = useRef<HTMLInputElement>(null);
  const notesTextareaRef = useRef<HTMLTextAreaElement>(null);

  const canChooseNativeFolder = typeof window.deepDive?.chooseExportFolder === "function";
  const canOpenNativeFolder = typeof window.deepDive?.openExportFolder === "function";

  function handleRequestClose() {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    onClose();
  }

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
    };
  }, []);

  useEffect(() => {
    titleInputRef.current?.focus();
    titleInputRef.current?.select();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        abortControllerRef.current?.abort();
        abortControllerRef.current = null;
        onClose();
        return;
      }
      if (event.key !== "Tab") return;
      const modal = modalRef.current;
      if (modal === null) return;
      const focusables = [...modal.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
        (element) => element.offsetParent !== null,
      );
      if (focusables.length === 0) {
        event.preventDefault();
        modal.focus();
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement;
      if (!modal.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey && (active === first || active === modal)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  useEffect(() => {
    const textarea = notesTextareaRef.current;
    if (textarea === null) return;
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(180, Math.max(72, textarea.scrollHeight))}px`;
  }, [notes]);

  async function handleChooseFolder() {
    if (!canChooseNativeFolder || isChoosingFolder || isSubmitting) return;
    setIsChoosingFolder(true);
    setError(undefined);
    try {
      const chosen = await window.deepDive.chooseExportFolder!();
      if (isMountedRef.current && chosen !== null && chosen.trim() !== "") {
        setDestinationFolder(chosen);
      }
    } catch (err) {
      if (isMountedRef.current) setError((err as Error).message);
    } finally {
      if (isMountedRef.current) setIsChoosingFolder(false);
    }
  }

  async function handleOpenFolder() {
    if (!canOpenNativeFolder || result === undefined) return;
    setOpenFolderError(undefined);
    try {
      await window.deepDive.openExportFolder!(result.exportFolder);
    } catch (err) {
      if (isMountedRef.current) setOpenFolderError((err as Error).message);
    }
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (isSubmittingRef.current) return;
    const trimmedDest = destinationFolder.trim();
    if (trimmedDest === "") {
      setError("Choose a destination folder for the exported repository.");
      destinationInputRef.current?.focus();
      return;
    }
    isSubmittingRef.current = true;
    setIsSubmitting(true);
    setError(undefined);
    const controller = new AbortController();
    abortControllerRef.current = controller;
    try {
      const trimmedTitle = title.trim();
      const trimmedNotes = notes.trim();
      const response = await exportPinned(
        board.id,
        {
          destinationFolder: trimmedDest,
          ...(trimmedTitle === "" ? {} : { title: trimmedTitle }),
          ...(trimmedNotes === "" ? {} : { notes }),
          initGit,
          synthesizeReport,
        },
        controller.signal,
      );
      if (isMountedRef.current && !controller.signal.aborted) setResult(response);
    } catch (err) {
      if (isMountedRef.current && !controller.signal.aborted) setError((err as Error).message);
    } finally {
      if (abortControllerRef.current === controller) abortControllerRef.current = null;
      isSubmittingRef.current = false;
      if (isMountedRef.current) setIsSubmitting(false);
    }
  }

  const canSubmit = !isSubmitting && !isChoosingFolder && pinnedCount > 0 && destinationFolder.trim() !== "";

  return (
    <div
      className="add-card-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget && !isSubmittingRef.current) handleRequestClose();
      }}
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => event.preventDefault()}
    >
      <div
        ref={modalRef}
        tabIndex={-1}
        className="add-card-modal export-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="export-pinned-modal-title"
      >
        <header className="add-card-header">
          <div>
            <h2 id="export-pinned-modal-title">{result === undefined ? "Export pinned cards" : "Export complete"}</h2>
            <p className="muted">
              {result === undefined
                ? `Bundle ${pinnedCount} pinned ${pinnedCount === 1 ? "card" : "cards"} into a reproducible repository and scientific report.`
                : `Exported ${result.pinnedCount} pinned ${result.pinnedCount === 1 ? "card" : "cards"} into a new self-contained folder.`}
            </p>
          </div>
          <button
            type="button"
            className="add-card-close"
            onClick={handleRequestClose}
            aria-label="Close export pinned dialog"
            title="Close"
          >
            <X size={15} strokeWidth={1.85} aria-hidden="true" />
          </button>
        </header>

        {result === undefined ? (
          <form className="add-card-form" onSubmit={handleSubmit} noValidate>
            <div className="add-card-field">
              <label htmlFor="export-title-input">Report title</label>
              <input
                ref={titleInputRef}
                id="export-title-input"
                type="text"
                value={title}
                onChange={(event) => {
                  setTitle(event.target.value);
                  if (error !== undefined) setError(undefined);
                }}
                placeholder={board.name}
                disabled={isSubmitting}
              />
            </div>

            <div className="add-card-field">
              <label htmlFor="export-notes-input">
                Research summary / notes <span className="muted">(optional)</span>
              </label>
              <textarea
                ref={notesTextareaRef}
                id="export-notes-input"
                value={notes}
                onChange={(event) => {
                  setNotes(event.target.value);
                  if (error !== undefined) setError(undefined);
                }}
                placeholder="Context, takeaways, or experimental notes to include in REPORT.md…"
                rows={3}
                disabled={isSubmitting}
              />
            </div>

            <div className="add-card-field">
              <label htmlFor="export-destination-input">Destination folder</label>
              <div className="export-destination-row">
                <input
                  ref={destinationInputRef}
                  id="export-destination-input"
                  type="text"
                  value={destinationFolder}
                  onChange={(event) => {
                    setDestinationFolder(event.target.value);
                    if (error !== undefined) setError(undefined);
                  }}
                  placeholder={canChooseNativeFolder ? "Choose a folder or paste an absolute path…" : "/path/to/export-parent-folder"}
                  disabled={isSubmitting}
                  required
                />
                {canChooseNativeFolder && (
                  <button
                    type="button"
                    className="secondary export-choose-folder"
                    onClick={handleChooseFolder}
                    disabled={isSubmitting || isChoosingFolder}
                  >
                    <Folder size={13} strokeWidth={1.85} aria-hidden="true" />
                    <span>{isChoosingFolder ? "Choosing…" : "Choose…"}</span>
                  </button>
                )}
              </div>
              <span className="export-field-hint">
                Creates a new folder named after the report title inside this directory without overwriting existing files.
              </span>
            </div>

            <div className="export-options">
              <label className="export-checkbox">
                <input
                  type="checkbox"
                  checked={initGit}
                  onChange={(event) => setInitGit(event.target.checked)}
                  disabled={isSubmitting}
                />
                <span className="export-checkbox-body">
                  <span className="export-checkbox-title">Initialize git repository</span>
                  <span className="export-checkbox-desc">Create a clean git repository with an initial commit.</span>
                </span>
              </label>

              <label className="export-checkbox">
                <input
                  type="checkbox"
                  checked={synthesizeReport}
                  onChange={(event) => {
                    setSynthesizeReport(event.target.checked);
                    if (error !== undefined) setError(undefined);
                  }}
                  disabled={isSubmitting}
                />
                <span className="export-checkbox-body">
                  <span className="export-checkbox-title">Synthesize narrative report with active agent</span>
                  <span className="export-checkbox-desc">
                    Run {board.agentProgramChoice.agentProgram} ({board.agentProgramChoice.model}) in an isolated sandbox copy of the pinned cards to
                    draft a narrative summary embedded above the provenance appendix in REPORT.md.
                  </span>
                </span>
              </label>
            </div>

            {error !== undefined && (
              <p className="error add-card-error" role="alert">
                {error}
              </p>
            )}

            <footer className="add-card-footer">
              <button type="button" className="secondary" onClick={handleRequestClose}>
                Cancel
              </button>
              <button type="submit" className="primary" disabled={!canSubmit}>
                {isSubmitting ? (synthesizeReport ? "Synthesizing & exporting…" : "Exporting…") : "Export pinned"}
              </button>
            </footer>
          </form>
        ) : (
          <div className="export-success">
            <div className="export-success-banner">
              <span className="export-success-icon" aria-hidden="true">
                <Check size={14} strokeWidth={2.3} />
              </span>
              <div className="export-success-meta">
                <div className="export-success-counts">
                  {result.pinnedCount} {result.pinnedCount === 1 ? "card" : "cards"} · {result.sourcesCount}{" "}
                  {result.sourcesCount === 1 ? "source" : "sources"} · {result.scriptsCount}{" "}
                  {result.scriptsCount === 1 ? "script" : "scripts"} · {result.figuresCount}{" "}
                  {result.figuresCount === 1 ? "figure" : "figures"}
                </div>
                <code className="export-success-path" title={result.exportFolder}>
                  {result.exportFolder}
                </code>
              </div>
            </div>

            <ul className="export-status-list">
              <li>
                <span className="muted">Report:</span> <code>REPORT.md</code> and <code>README.md</code>
              </li>
              <li>
                <span className="muted">Git:</span>{" "}
                {result.gitInitialized
                  ? "Initialized with initial commit"
                  : result.gitWarning !== undefined
                    ? result.gitWarning
                    : "Skipped"}
              </li>
              {result.reportSynthesized && (
                <li>
                  <span className="muted">Narrative:</span> Synthesized with active agent and embedded in <code>REPORT.md</code>
                </li>
              )}
            </ul>

            {result.synthesisWarning !== undefined && (
              <div className="export-warning-box" role="status">
                <AlertTriangle size={14} strokeWidth={1.9} aria-hidden="true" />
                <span>Narrative synthesis fell back to the deterministic report: {result.synthesisWarning}</span>
              </div>
            )}

            {result.packageConflicts.length > 0 && (
              <div className="export-warning-box" role="status">
                <AlertTriangle size={14} strokeWidth={1.9} aria-hidden="true" />
                <span>
                  Package version conflicts detected ({result.packageConflicts.map((c) => c.packageName).join(", ")}). Details are recorded in{" "}
                  <code>README.md</code> and <code>manifest.json</code>.
                </span>
              </div>
            )}

            {result.skippedPackages.length > 0 && (
              <div className="export-warning-box" role="status">
                <AlertTriangle size={14} strokeWidth={1.9} aria-hidden="true" />
                <span>
                  Skipped {result.skippedPackages.length} non-standard package{" "}
                  {result.skippedPackages.length === 1 ? "entry" : "entries"} ({result.skippedPackages.map((p) => p.name).join(", ")}). Details are
                  recorded in <code>README.md</code> and <code>manifest.json</code>.
                </span>
              </div>
            )}

            {result.warnings
              .filter(
                (warning) =>
                  warning !== result.gitWarning &&
                  warning !== result.synthesisWarning &&
                  !warning.startsWith("Skipped "),
              )
              .map((warning) => (
                <div key={warning} className="export-warning-box" role="status">
                  <AlertTriangle size={14} strokeWidth={1.9} aria-hidden="true" />
                  <span>{warning}</span>
                </div>
              ))}

            {openFolderError !== undefined && (
              <p className="error add-card-error" role="alert">
                {openFolderError}
              </p>
            )}

            <footer className="add-card-footer">
              {canOpenNativeFolder && (
                <button type="button" className="secondary export-open-folder" onClick={handleOpenFolder}>
                  <FolderOpen size={13} strokeWidth={1.85} aria-hidden="true" />
                  <span>Open folder</span>
                </button>
              )}
              <button type="button" className="primary" onClick={onClose}>
                Done
              </button>
            </footer>
          </div>
        )}
      </div>
    </div>
  );
}
