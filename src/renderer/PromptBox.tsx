import { FileText } from "lucide-react";
import { useState } from "react";
import type { BoardReport } from "../shared/api.ts";
import { AgentProgramPicker } from "./AgentProgramPicker.tsx";
import { InterestProfile } from "./InterestProfile.tsx";
import { PromptForm } from "./PromptForm.tsx";

/** The prompt box for the whole board, at the bottom right, with the picker on its left and the button that opens the interest profile on its right. */
export function PromptBox({
  board,
  onBoardSaved,
  onSendPrompt,
}: {
  board: BoardReport;
  onBoardSaved: (board: BoardReport) => void;
  onSendPrompt: (text: string) => Promise<unknown>;
}) {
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
          send={onSendPrompt}
          onError={setError}
        />
        <button
          className={isProfileOpen ? "profile-button active" : "profile-button"}
          onClick={() => setIsProfileOpen(!isProfileOpen)}
          aria-label="Interest profile"
          aria-pressed={isProfileOpen}
          title="Interest profile"
        >
          <FileText size={15} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
