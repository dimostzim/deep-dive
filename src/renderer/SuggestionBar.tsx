import { AlertCircle, ExternalLink, FileText, FolderOpen, Loader2, Play, Plus, Square, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { AnalysisState, SuggestionCardInfo } from "../shared/api.ts";
import {
  ApiError,
  addSourcesWithNames,
  addSuggestedPaper,
  openSuggestionLink,
  removeSource,
  runSuggestedAnalysis,
  stopSuggestedAnalysis,
} from "./api.ts";
import { ElapsedTime } from "./RunBar.tsx";

/**
 * The app-owned action bar at the bottom of a suggestion card, shown both on the board and when enlarged.
 * A suggested paper or online resource shows its validated link and "Add as source" (which downloads an
 * open-access PDF, saves a clean Markdown snapshot for readable non-PDF web resources, or explains that
 * the PDF could not be accessed and switches to "Manually add" / "Save web page"); once added, the add
 * button is replaced with "Remove source". A suggested analysis shows its background analysis state label
 * ("Not started", "Waiting", "Running" with elapsed time, "Waiting for result card", or "Failed" with the
 * reason) and "Run" or "Stop" (no button while waiting for its result card).
 */
export function SuggestionBar({ boardId, cardId, suggestion }: { boardId: string; cardId: string; suggestion: SuggestionCardInfo }) {
  const [isBusy, setIsBusy] = useState(false);
  const [status, setStatus] = useState<string>();
  const [error, setError] = useState<string>();
  const [needsManualAdd, setNeedsManualAdd] = useState(false);
  const [canSaveWebSnapshot, setCanSaveWebSnapshot] = useState(false);
  const [localAddedSources, setLocalAddedSources] = useState<string[]>();

  const persistedAddedSources = suggestion.kind === "paper" ? (suggestion.addedSources ?? []) : [];
  const persistedAddedKey = persistedAddedSources.join("\0");
  const effectiveAddedSources = localAddedSources ?? persistedAddedSources;
  const hasAddedSources = effectiveAddedSources.length > 0;
  const prevPersistedSourcesRef = useRef<readonly string[]>(persistedAddedSources);
  const removedByUserRef = useRef(false);

  useEffect(() => {
    const prev = prevPersistedSourcesRef.current;
    prevPersistedSourcesRef.current = persistedAddedSources;
    const shrankOrCleared = prev.some((name) => !persistedAddedSources.includes(name));
    setLocalAddedSources(undefined);
    if (shrankOrCleared) {
      if (removedByUserRef.current) {
        removedByUserRef.current = false;
      } else {
        setStatus(undefined);
        setError(undefined);
      }
    }
  }, [persistedAddedKey]);

  useEffect(() => {
    prevPersistedSourcesRef.current = persistedAddedSources;
    removedByUserRef.current = false;
    setLocalAddedSources(undefined);
    setNeedsManualAdd(false);
    setCanSaveWebSnapshot(false);
    setStatus(undefined);
    setError(undefined);
  }, [boardId, cardId]);

  const analysisStatus = suggestion.kind === "analysis" ? suggestion.analysis.status : undefined;
  useEffect(() => {
    setError(undefined);
  }, [analysisStatus]);

  async function chooseLocalFiles() {
    const chooseFiles = window.deepDive?.chooseFiles;
    if (chooseFiles === undefined) {
      setStatus("Open the desktop app to choose the downloaded file and add it to the board.");
      return;
    }
    const chosenPaths = await chooseFiles();
    if (chosenPaths.length === 0) return;
    const { addedSources: savedNames } = await addSourcesWithNames(boardId, {
      sourcePaths: chosenPaths,
      suggestionCardId: cardId,
    });
    setLocalAddedSources(savedNames);
    setNeedsManualAdd(false);
    setCanSaveWebSnapshot(false);
    setStatus(savedNames.length === 1 ? `Added as ${savedNames[0]}` : `Added ${savedNames.length} sources`);
  }

  async function addPaper(allowWebSnapshot = false) {
    removedByUserRef.current = false;
    setIsBusy(true);
    setStatus(undefined);
    setError(undefined);
    try {
      const result = await addSuggestedPaper(boardId, cardId, allowWebSnapshot ? { allowWebSnapshot: true } : undefined);
      if (result.status === "added") {
        setLocalAddedSources([result.sourceName]);
        setNeedsManualAdd(false);
        setCanSaveWebSnapshot(false);
        setStatus(result.sourceKind === "web-snapshot" ? `Saved web page as ${result.sourceName}` : `Added as ${result.sourceName}`);
        return;
      }
      const offerWebSnapshot = !allowWebSnapshot && Boolean(result.canSaveWebSnapshot);
      setNeedsManualAdd(true);
      setCanSaveWebSnapshot(offerWebSnapshot);
      setStatus(
        offerWebSnapshot
          ? `Could not access or download the PDF (${result.reason}). Please download it manually and add it to the board, or save the web page as a note.`
          : `Could not access or download the PDF (${result.reason}). Please download it manually and add it to the board.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsBusy(false);
    }
  }

  async function chooseFileAction() {
    removedByUserRef.current = false;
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

  async function removeAddedSources() {
    if (effectiveAddedSources.length === 0) return;
    removedByUserRef.current = true;
    setIsBusy(true);
    setError(undefined);
    const remaining = [...effectiveAddedSources];
    try {
      for (const sourceName of effectiveAddedSources) {
        try {
          await removeSource(boardId, sourceName);
        } catch (err) {
          if (!(err instanceof ApiError && err.status === 404)) {
            throw err;
          }
        }
        const index = remaining.indexOf(sourceName);
        if (index !== -1) remaining.splice(index, 1);
        setLocalAddedSources([...remaining]);
      }
      setNeedsManualAdd(false);
      setCanSaveWebSnapshot(false);
      setError(undefined);
      setStatus("Removed source");
    } catch (err) {
      removedByUserRef.current = false;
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
  const displayStatus =
    status ??
    (suggestion.kind === "paper" && hasAddedSources
      ? effectiveAddedSources.length === 1
        ? `Added as ${effectiveAddedSources[0]}`
        : `Added ${effectiveAddedSources.length} sources`
      : undefined);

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
            {hasAddedSources ? (
              <button
                type="button"
                className="suggestion-action suggestion-action--remove"
                onClick={() => void removeAddedSources()}
                disabled={isBusy}
              >
                {isBusy ? <Loader2 size={12} strokeWidth={2} className="spin" aria-hidden="true" /> : <Trash2 size={12} strokeWidth={1.9} aria-hidden="true" />}
                <span>{isBusy ? "Removing…" : "Remove source"}</span>
              </button>
            ) : needsManualAdd ? (
              <button type="button" className="suggestion-action" onClick={() => void chooseFileAction()} disabled={isBusy}>
                {isBusy ? <Loader2 size={12} strokeWidth={2} className="spin" aria-hidden="true" /> : <FolderOpen size={12} strokeWidth={1.85} aria-hidden="true" />}
                <span>{isBusy ? "Adding…" : "Manually add"}</span>
              </button>
            ) : (
              <button type="button" className="suggestion-action" onClick={() => void addPaper(false)} disabled={isBusy}>
                {isBusy ? <Loader2 size={12} strokeWidth={2} className="spin" aria-hidden="true" /> : <Plus size={12} strokeWidth={2} aria-hidden="true" />}
                <span>{isBusy ? "Adding…" : "Add as source"}</span>
              </button>
            )}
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
      {suggestion.kind === "paper" && !hasAddedSources && canSaveWebSnapshot && (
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
        </div>
      )}
      {suggestion.kind === "analysis" && suggestion.analysis.status === "failed" && (
        <p className="suggestion-status error">{suggestion.analysis.reason}</p>
      )}
      {displayStatus !== undefined && <p className="suggestion-status muted">{displayStatus}</p>}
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
