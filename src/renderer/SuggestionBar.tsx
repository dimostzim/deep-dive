import { useState } from "react";
import type { SuggestionCardInfo } from "../shared/api.ts";
import { addSources, addSuggestedPaper, openSuggestionLink, runSuggestedAnalysis } from "./api.ts";

/**
 * The app-owned action bar at the bottom of a suggestion card, shown both on the board and when enlarged.
 * A suggested paper shows its validated link and "Add as source" (which downloads an open-access PDF or
 * opens the file chooser); a suggested analysis shows "Run".
 */
export function SuggestionBar({ boardId, cardId, suggestion }: { boardId: string; cardId: string; suggestion: SuggestionCardInfo }) {
  const [isBusy, setIsBusy] = useState(false);
  const [status, setStatus] = useState<string>();
  const [error, setError] = useState<string>();

  async function addPaper() {
    setIsBusy(true);
    setStatus(undefined);
    setError(undefined);
    try {
      const result = await addSuggestedPaper(boardId, cardId);
      if (result.status === "added") {
        setStatus(`Added as ${result.sourceName}`);
        return;
      }
      const chooseFiles = window.deepDive?.chooseFiles;
      if (chooseFiles === undefined) {
        setStatus(`No open-access PDF could be downloaded (${result.reason}). Open the desktop app and choose the file there.`);
        return;
      }
      const chosenPaths = await chooseFiles();
      if (chosenPaths.length === 0) {
        setStatus(`No open-access PDF could be downloaded (${result.reason}).`);
        return;
      }
      await addSources(boardId, { sourcePaths: chosenPaths });
      setStatus(chosenPaths.length === 1 ? "Added as source" : `Added ${chosenPaths.length} sources`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsBusy(false);
    }
  }

  async function runAnalysis() {
    setIsBusy(true);
    setStatus(undefined);
    setError(undefined);
    try {
      const board = await runSuggestedAnalysis(boardId, cardId);
      setStatus(board.run?.isNextRunWaiting ? "Queued for the next run" : "Started");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsBusy(false);
    }
  }

  function openLink() {
    setError(undefined);
    openSuggestionLink(boardId, cardId).catch((err: Error) => setError(err.message));
  }

  return (
    <div className="suggestion-bar">
      <div className="suggestion-bar-row">
        {suggestion.kind === "paper" ? (
          <>
            <button
              className="suggestion-link"
              onClick={openLink}
              title={suggestion.link}
              aria-label={`Open ${suggestion.link}`}
            >
              {formatLinkLabel(suggestion.link)}
            </button>
            <button className="suggestion-action" onClick={addPaper} disabled={isBusy}>
              {isBusy ? "Adding…" : "Add as source"}
            </button>
          </>
        ) : (
          <button className="suggestion-action" onClick={runAnalysis} disabled={isBusy}>
            {isBusy ? "Starting…" : "Run"}
          </button>
        )}
      </div>
      {status !== undefined && <p className="suggestion-status muted">{status}</p>}
      {error !== undefined && <p className="suggestion-status error">{error}</p>}
    </div>
  );
}

function formatLinkLabel(link: string): string {
  try {
    const url = new URL(link);
    return url.host + (url.pathname === "/" ? "" : url.pathname);
  } catch {
    return link;
  }
}
