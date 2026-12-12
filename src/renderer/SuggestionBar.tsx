import { ExternalLink, FileText, FolderOpen, Loader2, Plus, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { SuggestionCardInfo } from "../shared/api.ts";
import { ApiError, addSourcesWithNames, addSuggestedPaper, openSuggestionLink, removeSource } from "./api.ts";

/**
 * The app-owned action bar at the bottom of a suggestion card, shown both on the board and when enlarged.
 * A suggested paper or online resource shows its validated link and "Add as source" (which downloads an
 * open-access PDF, saves a clean Markdown snapshot for readable non-PDF web resources, or explains that
 * the PDF could not be accessed and switches to "Manually add" / "Save web page"); once added, the add
 * button is replaced with "Remove source". Its buttons wait while the card shown is an older version than the card on the board.
 */
export function SuggestionBar({
  boardId,
  cardId,
  cardVersion,
  isHeld,
  suggestion,
}: {
  boardId: string;
  cardId: string;
  /** The version of the card shown, which the requests about the card name. */
  cardVersion: string;
  isHeld: boolean;
  suggestion: SuggestionCardInfo;
}) {
  const [isBusy, setIsBusy] = useState(false);
  const [status, setStatus] = useState<string>();
  const [error, setError] = useState<string>();
  const [needsManualAdd, setNeedsManualAdd] = useState(false);
  const [canSaveWebSnapshot, setCanSaveWebSnapshot] = useState(false);
  const [localAddedSources, setLocalAddedSources] = useState<string[]>();

  const persistedAddedSources = suggestion.addedSources ?? [];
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
      const result = await addSuggestedPaper(boardId, cardId, { cardVersion, ...(allowWebSnapshot ? { allowWebSnapshot: true } : {}) });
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

  function openLink() {
    setError(undefined);
    openSuggestionLink(boardId, cardId, { cardVersion }).catch((err: Error) => setError(err.message));
  }

  const displayStatus =
    status ??
    (hasAddedSources
      ? effectiveAddedSources.length === 1
        ? `Added as ${effectiveAddedSources[0]}`
        : `Added ${effectiveAddedSources.length} sources`
      : undefined);

  return (
    <div className="suggestion-bar">
      <div className="suggestion-bar-row">
        <button
          className="suggestion-link"
          onClick={openLink}
          disabled={isHeld}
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
            disabled={isBusy || isHeld}
          >
            {isBusy ? <Loader2 size={12} strokeWidth={2} className="spin" aria-hidden="true" /> : <Trash2 size={12} strokeWidth={1.9} aria-hidden="true" />}
            <span>{isBusy ? "Removing…" : "Remove source"}</span>
          </button>
        ) : needsManualAdd ? (
          <button type="button" className="suggestion-action" onClick={() => void chooseFileAction()} disabled={isBusy || isHeld}>
            {isBusy ? <Loader2 size={12} strokeWidth={2} className="spin" aria-hidden="true" /> : <FolderOpen size={12} strokeWidth={1.85} aria-hidden="true" />}
            <span>{isBusy ? "Adding…" : "Manually add"}</span>
          </button>
        ) : (
          <button type="button" className="suggestion-action" onClick={() => void addPaper(false)} disabled={isBusy || isHeld}>
            {isBusy ? <Loader2 size={12} strokeWidth={2} className="spin" aria-hidden="true" /> : <Plus size={12} strokeWidth={2} aria-hidden="true" />}
            <span>{isBusy ? "Adding…" : "Add as source"}</span>
          </button>
        )}
      </div>
      {!hasAddedSources && canSaveWebSnapshot && (
        <div className="suggestion-fallback-actions">
          <button
            type="button"
            className="suggestion-action suggestion-action--secondary"
            onClick={() => void addPaper(true)}
            disabled={isBusy || isHeld}
          >
            <FileText size={12} strokeWidth={1.85} aria-hidden="true" />
            <span>Save web page</span>
          </button>
        </div>
      )}
      {displayStatus !== undefined && <p className="suggestion-status muted">{displayStatus}</p>}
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
