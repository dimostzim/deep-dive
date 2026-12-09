import { useState } from "react";
import type { BoardReport } from "../shared/api.ts";
import { AgentProgramPicker } from "./AgentProgramPicker.tsx";
import { sendPrompt } from "./api.ts";
import { InterestProfile } from "./InterestProfile.tsx";
import { PromptForm } from "./PromptForm.tsx";

/** The prompt box for the whole board, at the bottom right, with the picker on its left and the button that opens the interest profile on its right. */
export function PromptBox({ board, onBoardSaved }: { board: BoardReport; onBoardSaved: (board: BoardReport) => void }) {
  const [error, setError] = useState<string>();
  const [isProfileOpen, setIsProfileOpen] = useState(false);

  return (
    <div className="prompt-dock">
      {/* Kept in the page while closed, so that an unsaved edit survives closing it. */}
      <InterestProfile board={board} hidden={!isProfileOpen} onClose={() => setIsProfileOpen(false)} onBoardSaved={onBoardSaved} />
      {error !== undefined && <p className="error">{error}</p>}
      <div className="prompt-row">
        <AgentProgramPicker board={board} onBoardSaved={onBoardSaved} />
        <PromptForm
          className="prompt-box"
          placeholder={board.run === null ? "Prompt for the board" : "Prompt (waits for the run)"}
          label="Prompt for the board"
          send={(text) => sendPrompt(board.id, { text })}
          onError={setError}
        />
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

function ProfileIcon() {
  return (
    <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3.5 1.75h6l3 3v9.5h-9Z" />
      <path d="M5.75 7.5h4.5M5.75 10h4.5M5.75 5h2" />
    </svg>
  );
}
