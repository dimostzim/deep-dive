import { AlertCircle, ExternalLink, FileText, FolderOpen, Loader2, Play, Plus, Square } from "lucide-react";
import { useEffect, useState } from "react";
import type { AnalysisState, SuggestionCardInfo } from "../shared/api.ts";
import { addSources, addSuggestedPaper, openSuggestionLink, runSuggestedAnalysis, stopSuggestedAnalysis } from "./api.ts";
import { ElapsedTime } from "./RunBar.tsx";

/**
 * The app-owned action bar at the bottom of a suggestion card, shown both on the board and when enlarged.
 * A suggested paper or online resource shows its validated link and "Add as source" (which downloads an
 * open-access PDF, saves a clean Markdown snapshot for readable non-PDF web resources, or falls back to
 * choosing a local file / saving the web page as a note); a suggested analysis shows its background analysis
 * state label ("Not started", "Waiting", "Running" with elapsed time, "Waiting for result card", or "Failed"
 * with the reason) and "Run" or "Stop" (no button while waiting for its result card).
 */
export function SuggestionBar({ boardId, cardId, suggestion }: { boardId: string; cardId: string; suggestion: SuggestionCardInfo }) {
  const [isBusy, setIsBusy] = useState(false);
  const [status, setStatus] = useState<string>();
  const [error, setError] = useState<string>();
  const [canSaveWebSnapshot, setCanSaveWebSnapshot] = useState(false);

  const analysisStatus = suggestion.kind === "analysis" ? suggestion.analysis.status : undefined;
  useEffect(() => {
    setError(undefined);
  }, [analysisStatus]);

  async function chooseLocalFiles(fallbackReason?: string) {
    const chooseFiles = window.deepDive?.chooseFiles;
    if (chooseFiles === undefined) {
      setStatus(
        fallbackReason === undefined
          ? "Open the desktop app and choose the file there."
          : `No open-access PDF could be downloaded (${fallbackReason}). Open the desktop app and choose the file there.`,
      );
      return;
    }
    const chosenPaths = await chooseFiles();
    if (chosenPaths.length === 0) {
      if (fallbackReason !== undefined) setStatus(`No open-access PDF could be downloaded (${fallbackReason}).`);
      return;
    }
    await addSources(boardId, { sourcePaths: chosenPaths });
    setCanSaveWebSnapshot(false);
    setStatus(chosenPaths.length === 1 ? "Added as source" : `Added ${chosenPaths.length} sources`);
  }

  async function addPaper(allowWebSnapshot = false) {
    setIsBusy(true);
    setStatus(undefined);
    setError(undefined);
    try {
      const result = await addSuggestedPaper(boardId, cardId, allowWebSnapshot ? { allowWebSnapshot: true } : undefined);
      if (result.status === "added") {
        setCanSaveWebSnapshot(false);
        setStatus(result.sourceKind === "web-snapshot" ? `Saved web page as ${result.sourceName}` : `Added as ${result.sourceName}`);
        return;
      }
      if (!allowWebSnapshot && result.canSaveWebSnapshot) {
        setCanSaveWebSnapshot(true);
        setStatus(`No open-access PDF found (${result.reason}). Save the web page as a note or choose a local file.`);
        return;
      }
      setCanSaveWebSnapshot(false);
      await chooseLocalFiles(result.reason);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsBusy(false);
    }
  }

  async function chooseFileAction() {
    setIsBusy(true);
    setError(undefined);
    try {
      await chooseLocalFiles();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsBusy(false);
    }
  }

  async function runAnalysis() {
    setIsBusy(true);
    setError(undefined);
    try {
      await runSuggestedAnalysis(boardId, cardId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsBusy(false);
    }
  }

  async function stopAnalysis() {
    setIsBusy(true);
    setError(undefined);
    try {
      await stopSuggestedAnalysis(boardId, cardId);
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

  const isAnalysisActive = suggestion.kind === "analysis" && (suggestion.analysis.status === "running" || suggestion.analysis.status === "waiting");
  const isWaitingForResultCard = suggestion.kind === "analysis" && suggestion.analysis.status === "waiting-for-result-card";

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
              <ExternalLink size={12} strokeWidth={1.85} aria-hidden="true" />
              <span>{formatLinkLabel(suggestion.link)}</span>
            </button>
            <button className="suggestion-action" onClick={() => void addPaper(false)} disabled={isBusy}>
              {isBusy ? <Loader2 size={12} strokeWidth={2} className="spin" aria-hidden="true" /> : <Plus size={12} strokeWidth={2} aria-hidden="true" />}
              <span>{isBusy ? "Adding…" : "Add as source"}</span>
            </button>
          </>
        ) : (
          <>
            <AnalysisStateLabel analysis={suggestion.analysis} />
            {isAnalysisActive ? (
              <button className="suggestion-action suggestion-action--stop" onClick={stopAnalysis} disabled={isBusy}>
                {isBusy ? <Loader2 size={11} strokeWidth={2} className="spin" aria-hidden="true" /> : <Square size={10} strokeWidth={2} fill="currentColor" aria-hidden="true" />}
                <span>{isBusy ? "Stopping…" : "Stop"}</span>
              </button>
            ) : isWaitingForResultCard ? null : (
              <button className="suggestion-action" onClick={runAnalysis} disabled={isBusy}>
                {isBusy ? <Loader2 size={11} strokeWidth={2} className="spin" aria-hidden="true" /> : <Play size={11} strokeWidth={2} fill="currentColor" aria-hidden="true" />}
                <span>{isBusy ? "Starting…" : "Run"}</span>
              </button>
            )}
          </>
        )}
      </div>
      {suggestion.kind === "paper" && canSaveWebSnapshot && (
        <div className="suggestion-fallback-actions">
          <button
            type="button"
            className="suggestion-action suggestion-action--secondary"
            onClick={() => void addPaper(true)}
            disabled={isBusy}
          >
            <FileText size={12} strokeWidth={1.85} aria-hidden="true" />
            <span>Save web page</span>
          </button>
          {window.deepDive?.chooseFiles !== undefined && (
            <button
              type="button"
              className="suggestion-action suggestion-action--secondary"
              onClick={() => void chooseFileAction()}
              disabled={isBusy}
            >
              <FolderOpen size={12} strokeWidth={1.85} aria-hidden="true" />
              <span>Choose file</span>
            </button>
          )}
        </div>
      )}
      {suggestion.kind === "analysis" && suggestion.analysis.status === "failed" && (
        <p className="suggestion-status error">{suggestion.analysis.reason}</p>
      )}
      {status !== undefined && <p className="suggestion-status muted">{status}</p>}
      {error !== undefined && <p className="suggestion-status error">{error}</p>}
    </div>
  );
}

function AnalysisStateLabel({ analysis }: { analysis: AnalysisState }) {
  switch (analysis.status) {
    case "not-started":
      return <span className="analysis-state analysis-state--not-started">Not started</span>;
    case "waiting":
      return <span className="analysis-state analysis-state--waiting">Waiting</span>;
    case "running":
      return (
        <span className="analysis-state analysis-state--running">
          <span className="run-dot" aria-hidden="true" />
          <span>Running</span>
          <ElapsedTime since={analysis.startedAt} className="analysis-elapsed" />
        </span>
      );
    case "waiting-for-result-card":
      return (
        <span className="analysis-state analysis-state--waiting-for-result-card">
          <Loader2 size={11} strokeWidth={2} className="spin" aria-hidden="true" />
          <span>Waiting for result card</span>
        </span>
      );
    case "failed":
      return (
        <span className="analysis-state analysis-state--failed">
          <AlertCircle size={12} strokeWidth={2} aria-hidden="true" />
          <span>Failed</span>
        </span>
      );
  }
}

function formatLinkLabel(link: string): string {
  try {
    const url = new URL(link);
    return url.host + (url.pathname === "/" ? "" : url.pathname);
  } catch {
    return link;
  }
}
