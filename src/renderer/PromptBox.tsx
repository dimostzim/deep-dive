import { useRef, useState, type FormEvent } from "react";
import type { BoardReport } from "../shared/api.ts";
import { sendPrompt } from "./api.ts";
import { InterestProfile } from "./InterestProfile.tsx";

/** The prompt box for the whole board, at the bottom right, and the button beside it that opens the interest profile. */
export function PromptBox({ board, onBoardSaved }: { board: BoardReport; onBoardSaved: (board: BoardReport) => void }) {
  const [text, setText] = useState("");
  // Blocks a second send that arrives before the first one is answered.
  const isSendingRef = useRef(false);
  const [error, setError] = useState<string>();
  const [isProfileOpen, setIsProfileOpen] = useState(false);

  async function send(event: FormEvent) {
    event.preventDefault();
    if (isSendingRef.current || text.trim() === "") return;
    isSendingRef.current = true;
    setError(undefined);
    const sentText = text;
    try {
      await sendPrompt(board.id, sentText);
      // Text typed while the prompt was being sent stays.
      setText((current) => (current === sentText ? "" : current));
    } catch (error) {
      setError((error as Error).message);
    } finally {
      isSendingRef.current = false;
    }
  }

  return (
    <div className="prompt-dock">
      {/* Kept in the page while closed, so that an unsaved edit survives closing it. */}
      <InterestProfile board={board} hidden={!isProfileOpen} onClose={() => setIsProfileOpen(false)} onBoardSaved={onBoardSaved} />
      {error !== undefined && <p className="error">{error}</p>}
      <div className="prompt-row">
        <form className="prompt-box" onSubmit={send}>
          <input
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder={board.run === null ? "Prompt for the board" : "Prompt (waits for the run)"}
            aria-label="Prompt for the board"
          />
          <button type="submit" disabled={text.trim() === ""} aria-label="Send the prompt" title="Send the prompt">
            <SendIcon />
          </button>
        </form>
        <button
          className={isProfileOpen ? "profile-button active" : "profile-button"}
          onClick={() => setIsProfileOpen(!isProfileOpen)}
          aria-label="Interest profile"
          aria-pressed={isProfileOpen}
          title="Interest profile"
        >
          <ProfileIcon />
        </button>
      </div>
    </div>
  );
}

function SendIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" />
    </svg>
  );
}

function ProfileIcon() {
  return (
    <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3.5 1.75h6l3 3v9.5h-9Z" />
      <path d="M5.75 7.5h4.5M5.75 10h4.5M5.75 5h2" />
    </svg>
  );
}
