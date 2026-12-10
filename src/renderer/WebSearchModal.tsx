import { Globe, Loader2, Search, Sparkles, X } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { BoardReport } from "../shared/api.ts";
import { startWebSearch } from "./api.ts";

const FOCUSABLE_SELECTOR =
  'button:not(:disabled), input:not(:disabled):not(.visually-hidden):not([type="hidden"]), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

/**
 * Compact modal dialog for launching a parallel targeted web search for external papers, preprints,
 * repositories, datasets, and online resources relevant to the current board.
 */
export function WebSearchModal({
  boardId,
  onClose,
  onStarted,
}: {
  boardId: string;
  onClose: () => void;
  onStarted: (board: BoardReport) => void;
}) {
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string>();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const isSubmittingRef = useRef(false);
  const modalRef = useRef<HTMLDivElement>(null);
  const queryInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    queryInputRef.current?.focus();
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

  const trimmedQuery = query.trim();
  const hasQuery = trimmedQuery !== "";

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (isSubmittingRef.current) return;
    isSubmittingRef.current = true;
    setIsSubmitting(true);
    setError(undefined);
    try {
      const updatedBoard = await startWebSearch(boardId, hasQuery ? { query: trimmedQuery } : {});
      onStarted(updatedBoard);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  }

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
        className="add-card-modal web-search-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="web-search-modal-title"
      >
        <header className="add-card-header">
          <div>
            <h2 id="web-search-modal-title" className="web-search-modal-title">
              <Globe size={15} strokeWidth={1.85} aria-hidden="true" />
              <span>Find online</span>
            </h2>
            <p className="muted">
              Search PubMed, bioRxiv, arXiv, GitHub, and public datasets for papers and resources not yet on this board.
            </p>
          </div>
          <button
            type="button"
            className="add-card-close"
            onClick={onClose}
            disabled={isSubmitting}
            aria-label="Close find online dialog"
            title="Close"
          >
            <X size={15} strokeWidth={1.85} aria-hidden="true" />
          </button>
        </header>

        <form className="add-card-form" onSubmit={submit} noValidate>
          <div className="add-card-field">
            <label htmlFor="web-search-query-input">
              Topic or query <span className="muted">(optional)</span>
            </label>
            <input
              ref={queryInputRef}
              id="web-search-query-input"
              type="text"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                if (error !== undefined) setError(undefined);
              }}
              placeholder="e.g. miRNA target benchmarks, recent preprints, public datasets"
              maxLength={500}
              disabled={isSubmitting}
            />
            <p className="web-search-hint muted">
              {hasQuery
                ? "Runs in the background alongside your board; new suggestions appear as cards when found."
                : "Leave blank to search automatically from this board's current sources and interest profile."}
            </p>
          </div>

          {error !== undefined && (
            <p className="error add-card-error" role="alert">
              {error}
            </p>
          )}

          <footer className="add-card-footer">
            <button type="button" className="secondary" onClick={onClose} disabled={isSubmitting}>
              Cancel
            </button>
            <button type="submit" className="primary web-search-submit" disabled={isSubmitting}>
              {isSubmitting ? (
                <Loader2 size={13} strokeWidth={2} className="spin" aria-hidden="true" />
              ) : hasQuery ? (
                <Search size={13} strokeWidth={2} aria-hidden="true" />
              ) : (
                <Sparkles size={13} strokeWidth={1.9} aria-hidden="true" />
              )}
              <span>
                {isSubmitting ? "Starting search…" : hasQuery ? "Search online" : "Find related papers & resources"}
              </span>
            </button>
          </footer>
        </form>
      </div>
    </div>
  );
}
