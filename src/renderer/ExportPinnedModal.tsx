import { Folder, X } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { BoardReport } from "../shared/api.ts";
import { readGitStatus, startExportPinned } from "./api.ts";

const FOCUSABLE_SELECTOR =
  'button:not(:disabled), input:not(:disabled):not(.visually-hidden):not([type="hidden"]), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

/**
 * Compact modal dialog for launching a background export of pinned cards into a reproducible
 * repository and report. Submits asynchronously and closes immediately so the user can keep
 * working while progress appears in the Jobs dropdown.
 */
export function ExportPinnedModal({
  board,
  pinnedCount,
  onClose,
  onStarted,
}: {
  board: BoardReport;
  pinnedCount: number;
  onClose: () => void;
  onStarted: (board: BoardReport) => void;
}) {
  const [title, setTitle] = useState(board.name);
  const [notes, setNotes] = useState("");
  const [destinationFolder, setDestinationFolder] = useState("");
  const [initGit, setInitGit] = useState(true);
  /** Whether a git that runs without asking anything is installed; undefined until the server says. */
  const [isGitInstalled, setIsGitInstalled] = useState<boolean>();
  const [synthesizeReport, setSynthesizeReport] = useState(false);
  const [isChoosingFolder, setIsChoosingFolder] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string>();

  const isSubmittingRef = useRef(false);
  const isMountedRef = useRef(true);
  const modalRef = useRef<HTMLDivElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const destinationInputRef = useRef<HTMLInputElement>(null);
  const notesTextareaRef = useRef<HTMLTextAreaElement>(null);

  const canChooseNativeFolder = typeof window.deepDive?.chooseExportFolder === "function";

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    readGitStatus().then(
      (status) => {
        if (!isMountedRef.current) return;
        setIsGitInstalled(status.isInstalled);
        if (!status.isInstalled) setInitGit(false);
      },
      () => {},
    );
  }, []);

  useEffect(() => {
    titleInputRef.current?.focus();
    titleInputRef.current?.select();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isSubmittingRef.current) {
        event.preventDefault();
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
    textarea.style.height = `${Math.min(160, Math.max(64, textarea.scrollHeight))}px`;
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

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (isSubmittingRef.current) return;
    const trimmedDest = destinationFolder.trim();
    if (trimmedDest === "") {
      setError("Choose a destination folder.");
      destinationInputRef.current?.focus();
      return;
    }
    isSubmittingRef.current = true;
    setIsSubmitting(true);
    setError(undefined);
    try {
      const trimmedTitle = title.trim();
      const trimmedNotes = notes.trim();
      const started = await startExportPinned(board.id, {
        destinationFolder: trimmedDest,
        ...(trimmedTitle === "" ? {} : { title: trimmedTitle }),
        ...(trimmedNotes === "" ? {} : { notes }),
        initGit,
        synthesizeReport,
      });
      if (isMountedRef.current) {
        onStarted(started.board);
        onClose();
      }
    } catch (err) {
      if (isMountedRef.current) setError((err as Error).message);
      isSubmittingRef.current = false;
      if (isMountedRef.current) setIsSubmitting(false);
    }
  }

  const canSubmit = !isSubmitting && !isChoosingFolder && pinnedCount > 0 && destinationFolder.trim() !== "";

  return (
    <div
      className="add-card-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget && !isSubmittingRef.current) onClose();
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
          <h2 id="export-pinned-modal-title" className="export-modal-title">
            <span>Export pinned</span>
            <span className="export-pinned-count">{pinnedCount}</span>
          </h2>
          <button
            type="button"
            className="add-card-close"
            onClick={onClose}
            disabled={isSubmitting}
            aria-label="Close export pinned dialog"
            title="Close"
          >
            <X size={15} strokeWidth={1.85} aria-hidden="true" />
          </button>
        </header>

        <form className="add-card-form" onSubmit={handleSubmit} noValidate>
          <div className="add-card-field">
            <label htmlFor="export-title-input">Title</label>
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
              Notes <span className="muted">(optional)</span>
            </label>
            <textarea
              ref={notesTextareaRef}
              id="export-notes-input"
              value={notes}
              onChange={(event) => {
                setNotes(event.target.value);
                if (error !== undefined) setError(undefined);
              }}
              placeholder="Summary or notes for REPORT.md…"
              rows={2}
              disabled={isSubmitting}
            />
          </div>

          <div className="add-card-field">
            <label htmlFor="export-destination-input">Folder</label>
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
                placeholder={canChooseNativeFolder ? "Choose folder…" : "/path/to/folder"}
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
          </div>

          <div className="export-options">
            <label className="export-checkbox">
              <input
                type="checkbox"
                checked={initGit}
                onChange={(event) => setInitGit(event.target.checked)}
                disabled={isSubmitting || isGitInstalled === false}
                aria-describedby={isGitInstalled === false ? "export-git-missing" : undefined}
              />
              <span className="export-checkbox-title">Initialize git repository</span>
            </label>
            {isGitInstalled === false && (
              <p id="export-git-missing" className="export-checkbox-note muted">
                git is not installed, so the export is a folder without a git repository.
              </p>
            )}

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
              <span className="export-checkbox-title">
                Synthesize narrative report <span className="muted">({board.agentProgramChoice.model})</span>
              </span>
            </label>
          </div>

          <p id="export-report-scope" className="export-report-scope muted">
            {
              'Besides the pinned cards, REPORT.md lists the board\'s other findings under "Not included in this report" and the open questions of the interest profile, so read it before you share it.'
            }
          </p>

          {error !== undefined && (
            <p className="error add-card-error" role="alert">
              {error}
            </p>
          )}

          <footer className="add-card-footer">
            <button type="button" className="secondary" onClick={onClose} disabled={isSubmitting}>
              Cancel
            </button>
            <button type="submit" className="primary" disabled={!canSubmit}>
              {isSubmitting ? "Starting…" : "Export"}
            </button>
          </footer>
        </form>
      </div>
    </div>
  );
}
