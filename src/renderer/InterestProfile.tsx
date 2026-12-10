import { X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { BoardReport } from "../shared/api.ts";
import { writeInterestProfile } from "./api.ts";

/** The user's unsaved edit, and the interest profile it started from. */
interface ProfileEdit {
  base: string;
  draft: string;
}

/**
 * The interest profile as plain text, for reading and editing. It shows the text the server reports, so a
 * rewrite by a run appears at once; an unsaved edit is kept, and the user is told when a run rewrote the
 * interest profile under it. An edit is saved only while no run is going, because a run rewrites the interest profile.
 */
export function InterestProfile({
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
  const [edit, setEdit] = useState<ProfileEdit>();
  // Blocks a second save that arrives before the first one is answered.
  const isSavingRef = useRef(false);
  const sectionRef = useRef<HTMLElement>(null);
  const [error, setError] = useState<string>();
  const isRewritten = edit !== undefined && edit.base !== board.interestProfile;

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

  async function save() {
    if (edit === undefined || isSavingRef.current) return;
    isSavingRef.current = true;
    setError(undefined);
    const savedDraft = edit.draft;
    try {
      onBoardSaved(await writeInterestProfile(board.id, savedDraft));
      // Text typed while the edit was being saved stays as an edit of the saved text.
      setEdit((current) => (current === undefined || current.draft === savedDraft ? undefined : { base: savedDraft, draft: current.draft }));
    } catch (error) {
      setError((error as Error).message);
    } finally {
      isSavingRef.current = false;
    }
  }

  return (
    <section ref={sectionRef} className="interest-profile" hidden={hidden} aria-label="Interest profile">
      <header>
        <h2>Interest profile</h2>
        <button type="button" className="close" onClick={() => onClose(true)} aria-label="Close the interest profile" title="Close">
          <X size={14} strokeWidth={1.85} aria-hidden="true" />
        </button>
      </header>
      <textarea
        value={edit?.draft ?? board.interestProfile}
        onChange={(event) => {
          const draft = event.target.value;
          // An edit taken back is no edit, so a rewrite by a run shows again.
          setEdit(draft === board.interestProfile ? undefined : { base: edit?.base ?? board.interestProfile, draft });
        }}
        placeholder="Nothing yet. A run writes what it learns about your interests here, and you can write here yourself."
        aria-label="Interest profile text"
        spellCheck={false}
      />
      {isRewritten && <p className="muted">A run rewrote the interest profile while you were editing. Save replaces it with your text; Discard shows the new text.</p>}
      {edit !== undefined && board.run !== null && <p className="muted">Your edit can be saved when the run has ended.</p>}
      {error !== undefined && <p className="error">{error}</p>}
      <footer>
        {edit !== undefined && (
          <button className="secondary" onClick={() => setEdit(undefined)}>
            Discard
          </button>
        )}
        <button className="primary" onClick={save} disabled={edit === undefined || board.run !== null}>
          Save
        </button>
      </footer>
    </section>
  );
}
