import { FileClock, RefreshCw, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { BoardReport } from "../shared/api.ts";
import { DISPUTED_MARK, MEMORY_FILE_NAMES, STATED_MARK, type MemoryFileKind } from "../shared/board-memory.ts";
import { rebuildFindings, writeMemoryFile } from "./api.ts";
import { MemoryHistory } from "./MemoryHistory.tsx";

/** The user's unsaved edit, and the text it started from. */
interface MemoryEdit {
  base: string;
  draft: string;
}

const TABS: { kind: MemoryFileKind; label: string; placeholder: string }[] = [
  {
    kind: "interest-profile",
    label: "Interest profile",
    placeholder: "Nothing yet. A run writes here where the research should go, and you can write here yourself.",
  },
  {
    kind: "findings",
    label: "Findings",
    placeholder: "Nothing yet. A run writes here what the board has established, with the cards behind each finding.",
  },
];

/** Splits the text at its marks, so that they can be shown fainter than the lines they mark. */
const MARK_PATTERN = new RegExp(`(${[STATED_MARK, DISPUTED_MARK].map((mark) => mark.replace(/[[\]]/g, "\\$&")).join("|")})`, "gi");

/**
 * The interest profile and the findings note as plain text, for reading and editing, one at a time. Each shows the
 * text the server reports, so a rewrite by a run appears at once; an unsaved edit of each is kept, and the user is
 * told when a run rewrote the text under it. An edit is saved only while no board run is going, because a board run
 * rewrites both, and an edit of the findings note only while it is not being rebuilt from the cards. The versions of
 * each sit behind one button, and the findings tab has one more that starts a rebuild of the note from the cards.
 */
export function BoardMemory({
  board,
  hidden,
  onClose,
  onBoardSaved,
}: {
  board: BoardReport;
  hidden: boolean;
  onClose: (returnFocus?: boolean) => void;
  onBoardSaved: (board: BoardReport) => void;
}) {
  const [kind, setKind] = useState<MemoryFileKind>("interest-profile");
  const [edits, setEdits] = useState<Partial<Record<MemoryFileKind, MemoryEdit>>>({});
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);
  // Blocks a second save that arrives before the first one is answered.
  const isSavingRef = useRef(false);
  const sectionRef = useRef<HTMLElement>(null);
  const highlightsRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string>();
  const shownText = kind === "interest-profile" ? board.interestProfile : board.findings;
  const edit = edits[kind];
  const isRewritten = edit !== undefined && edit.base !== shownText;
  const text = edit?.draft ?? shownText;
  const tab = TABS.find((candidate) => candidate.kind === kind)!;
  const rejectedReason = board.rejectedRewrites?.[kind];
  const isRebuilding = board.targetedRuns.some((run) => run.kind === "findings-rebuild");
  const isSaveBlocked = board.run !== null || (kind === "findings" && isRebuilding);
  const isChangeReverted = board.revertedChanges?.includes(kind) ?? false;

  useEffect(() => {
    if (hidden) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (sectionRef.current?.closest("[inert]") !== null) return;
      if (document.querySelector(".add-card-backdrop, .enlarged-backdrop") !== null) return;
      event.preventDefault();
      onClose(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hidden, onClose]);

  const setEdit = (next: MemoryEdit | undefined) => setEdits((current) => ({ ...current, [kind]: next }));

  async function save() {
    if (edit === undefined || isSavingRef.current) return;
    isSavingRef.current = true;
    setError(undefined);
    const savedKind = kind;
    const savedDraft = edit.draft;
    try {
      const saved = await writeMemoryFile(board.id, savedKind, { text: savedDraft });
      onBoardSaved(saved);
      const savedText = savedKind === "interest-profile" ? saved.interestProfile : saved.findings;
      // Text typed while the edit was being saved stays as an edit of the saved text, which has the marks the server added.
      setEdits((current) => {
        const latest = current[savedKind];
        return { ...current, [savedKind]: latest === undefined || latest.draft === savedDraft ? undefined : { base: savedText, draft: latest.draft } };
      });
    } catch (error) {
      setError((error as Error).message);
    } finally {
      isSavingRef.current = false;
    }
  }

  async function rebuild() {
    setError(undefined);
    try {
      onBoardSaved(await rebuildFindings(board.id));
    } catch (error) {
      setError((error as Error).message);
    }
  }

  return (
    <section ref={sectionRef} className="board-memory" hidden={hidden} aria-label="Interest profile and findings">
      <header>
        <div className="board-memory-tabs" role="tablist" aria-label="Interest profile and findings">
          {TABS.map((candidate) => (
            <button
              key={candidate.kind}
              type="button"
              role="tab"
              aria-selected={candidate.kind === kind}
              className={candidate.kind === kind ? "board-memory-tab active" : "board-memory-tab"}
              onClick={() => {
                setKind(candidate.kind);
                setError(undefined);
              }}
            >
              {candidate.label}
              {edits[candidate.kind] !== undefined && <span className="board-memory-unsaved" aria-label="unsaved edit" title="Unsaved edit" />}
            </button>
          ))}
        </div>
        <div className="board-memory-actions">
          {kind === "findings" && (
            <button
              type="button"
              className="board-memory-rebuild-button"
              onClick={rebuild}
              disabled={board.run !== null || isRebuilding}
              title={
                board.run !== null
                  ? "The findings note can be rebuilt when the run has ended."
                  : "Write the findings note anew from the cards, pinned cards first. Findings that leave it are kept in the findings archive."
              }
            >
              <RefreshCw size={13} strokeWidth={1.85} aria-hidden="true" className={isRebuilding ? "spin" : undefined} />
              {isRebuilding ? "Rebuilding…" : "Rebuild from cards"}
            </button>
          )}
          <button
            type="button"
            className={isHistoryOpen ? "board-memory-history-button active" : "board-memory-history-button"}
            onClick={() => setIsHistoryOpen((isOpen) => !isOpen)}
            aria-pressed={isHistoryOpen}
            aria-label={`History of the ${MEMORY_FILE_NAMES[kind]}`}
            title="History"
          >
            <FileClock size={14} strokeWidth={1.85} aria-hidden="true" />
          </button>
          <button type="button" className="close" onClick={() => onClose(true)} aria-label="Close the interest profile and findings" title="Close">
            <X size={14} strokeWidth={1.85} aria-hidden="true" />
          </button>
        </div>
      </header>
      {isHistoryOpen ? (
        <MemoryHistory key={kind} board={board} kind={kind} onBoardSaved={onBoardSaved} onDone={() => setIsHistoryOpen(false)} />
      ) : (
        <>
          <div className="board-memory-editor">
            {/* Draws the text behind the textarea, whose own text is transparent, so that the marks can be fainter. */}
            <div ref={highlightsRef} className="board-memory-highlights" aria-hidden="true">
              {text.split(MARK_PATTERN).map((part, index) =>
                index % 2 === 1 ? (
                  <span key={index} className={part.toLowerCase() === STATED_MARK ? "board-memory-mark" : "board-memory-mark disputed"}>
                    {part}
                  </span>
                ) : (
                  part
                ),
              )}
              {/* A last empty line needs a character to take up its height, as it does in the textarea. */}
              {"​"}
            </div>
            <textarea
              value={text}
              onChange={(event) => {
                const draft = event.target.value;
                // An edit taken back is no edit, so a rewrite by a run shows again.
                setEdit(draft === shownText ? undefined : { base: edit?.base ?? shownText, draft });
              }}
              onScroll={(event) => {
                if (highlightsRef.current !== null) highlightsRef.current.scrollTop = event.currentTarget.scrollTop;
              }}
              placeholder={tab.placeholder}
              aria-label={`${tab.label} text`}
              spellCheck={false}
            />
          </div>
          {rejectedReason !== undefined && <p className="muted">The last rewrite by a run was not accepted: {rejectedReason}</p>}
          {isChangeReverted && <p className="muted">A run that may not change this file changed it; the last accepted version was written back.</p>}
          {isRewritten && (
            <p className="muted">
              The {MEMORY_FILE_NAMES[kind]} changed while you were editing. Save replaces it with your text; Discard shows the new text.
            </p>
          )}
          {edit !== undefined && isSaveBlocked && (
            <p className="muted">Your edit can be saved when the {board.run !== null ? "run" : "rebuild"} has ended.</p>
          )}
          {error !== undefined && <p className="error">{error}</p>}
          <footer>
            <p className="board-memory-hint">Lines you write become {STATED_MARK}; runs keep them.</p>
            {edit !== undefined && (
              <button className="secondary" onClick={() => setEdit(undefined)}>
                Discard
              </button>
            )}
            <button className="primary" onClick={save} disabled={edit === undefined || isSaveBlocked}>
              Save
            </button>
          </footer>
        </>
      )}
    </section>
  );
}
