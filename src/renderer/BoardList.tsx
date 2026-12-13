import { ChevronRight, FileUp, LayoutGrid, Loader2, Trash2, Upload, X } from "lucide-react";
import { useEffect, useRef, useState, type DragEvent, type FormEvent } from "react";
import type { AgentProgramChoice, BoardSummary } from "../shared/api.ts";
import { AgentProgramPicker } from "./AgentProgramPicker.tsx";
import { ApiError, createBoard, deleteBoard, listBoards, listSkippedBoardFolders, readSettings } from "./api.ts";
import { readDroppedFiles } from "./dropped-files.ts";
import { findChoiceProblem, resolveInitialHomeChoice } from "./picker-state.ts";
import { useAgentProgramSetup } from "./useAgentProgramSetup.ts";

const BOARDS_RETRY_MS = 3_000;

/** While the app installs the Python that reads board folders, the server asks to be asked again: a wait, not a failure. */
function isPythonInstallWait(error: unknown): error is ApiError {
  return error instanceof ApiError && error.isNotReadyYet;
}

type PendingFocus =
  | { kind: "delete-button"; boardId: string }
  | { kind: "open-button"; boardId: string }
  | { kind: "new-board-name" };

export function BoardList({ onOpen }: { onOpen: (board: BoardSummary) => void }) {
  const [boards, setBoards] = useState<BoardSummary[]>();
  const [name, setName] = useState("");
  const [sourcePaths, setSourcePaths] = useState<string[]>([]);
  const [interestLine, setInterestLine] = useState("");
  const [isDragOver, setIsDragOver] = useState(false);
  const [error, setError] = useState<string>();
  const [boardError, setBoardError] = useState<string>();
  /** The message of a wait on the Python install, shown as a notice instead of an error, for the list and for Create board. */
  const [boardWait, setBoardWait] = useState<string>();
  const [skippedBoardFolders, setSkippedBoardFolders] = useState<string[]>([]);
  const [createWait, setCreateWait] = useState<string>();
  const [isCreating, setIsCreating] = useState(false);
  const [savedChoice, setSavedChoice] = useState<AgentProgramChoice>();
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [selectedChoice, setSelectedChoice] = useState<AgentProgramChoice>();
  const [confirmingBoardId, setConfirmingBoardId] = useState<string>();
  const [deletingBoardIds, setDeletingBoardIds] = useState<ReadonlySet<string>>(() => new Set());
  // Blocks a second submit that arrives before the disabled button is rendered.
  const isCreatingRef = useRef(false);
  // Once the user picks a model explicitly on this page, live SSE refreshes must not overwrite their choice.
  const hasUserChosenRef = useRef(false);
  const deletingBoardIdsRef = useRef<Set<string>>(new Set());
  const confirmingBoardIdRef = useRef<string | undefined>(undefined);
  confirmingBoardIdRef.current = confirmingBoardId;
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const openButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const deleteButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const newBoardNameRef = useRef<HTMLInputElement | null>(null);
  const pendingFocusRef = useRef<PendingFocus | undefined>(undefined);

  const setup = useAgentProgramSetup({ subscribeEvents: true });

  useEffect(() => {
    let retry: ReturnType<typeof setTimeout> | undefined;
    let isClosed = false;
    const load = () =>
      listBoards().then(
        (loaded) => {
          setBoardError(undefined);
          setBoardWait(undefined);
          setCreateWait(undefined);
          setBoards(loaded);
          listSkippedBoardFolders().then(setSkippedBoardFolders, (skippedError: Error) => setBoardError(skippedError.message));
        },
        (loadError: Error) => {
          if (isPythonInstallWait(loadError)) {
            setBoardError(undefined);
            setBoardWait(loadError.message);
          } else {
            setBoardWait(undefined);
            setBoardError(loadError.message);
          }
          // The server answers 503 while the app installs Python, and also once that install failed; the list is asked again.
          if (!isClosed && loadError instanceof ApiError && loadError.status === 503) retry = setTimeout(load, BOARDS_RETRY_MS);
        },
      );
    load();
    readSettings().then(
      (settings) => {
        setSavedChoice(settings.lastAgentProgramChoice);
        setSettingsLoaded(true);
      },
      () => {
        setSettingsLoaded(true);
      },
    );
    return () => {
      isClosed = true;
      clearTimeout(retry);
    };
  }, []);

  useEffect(() => {
    if (hasUserChosenRef.current || !settingsLoaded || setup.reports === undefined) return;
    setSelectedChoice(resolveInitialHomeChoice(setup.reports, savedChoice));
  }, [settingsLoaded, savedChoice, setup.reports]);

  useEffect(() => {
    if (confirmingBoardId !== undefined) {
      cancelButtonRef.current?.focus();
    }
  }, [confirmingBoardId]);

  useEffect(() => {
    if (confirmingBoardId !== undefined) return;
    const pendingFocus = pendingFocusRef.current;
    if (pendingFocus === undefined) return;
    if (pendingFocus.kind === "delete-button") {
      if (deletingBoardIds.has(pendingFocus.boardId)) return;
      const target = deleteButtonRefs.current.get(pendingFocus.boardId);
      if (target !== undefined) {
        pendingFocusRef.current = undefined;
        target.focus();
      }
      return;
    }
    pendingFocusRef.current = undefined;
    if (pendingFocus.kind === "open-button") {
      const target = openButtonRefs.current.get(pendingFocus.boardId);
      if (target !== undefined) {
        target.focus();
        return;
      }
    }
    newBoardNameRef.current?.focus();
  }, [confirmingBoardId, boards, deletingBoardIds]);

  const selectedChoiceProblem = selectedChoice === undefined ? undefined : findChoiceProblem(selectedChoice, setup.reports);
  const isChoiceReady = selectedChoice !== undefined && setup.reports !== undefined && selectedChoiceProblem === undefined;
  const canCreate = !isCreating && !setup.isSetupActive && name.trim() !== "" && sourcePaths.length > 0 && isChoiceReady;

  /** Adds the files to the list; a file already in it is listed once. */
  function addSourcePaths(paths: string[], refusal: string | undefined) {
    setSourcePaths((current) => [...new Set([...current, ...paths])]);
    setError(refusal);
  }

  function dropFiles(event: DragEvent) {
    event.preventDefault();
    setIsDragOver(false);
    const { sourcePaths, refusal } = readDroppedFiles(event.dataTransfer);
    addSourcePaths(sourcePaths, refusal);
  }

  function chooseFiles() {
    const choose = window.deepDive?.chooseFiles;
    if (typeof choose !== "function") {
      setError("Open the desktop app to choose files from disk.");
      return;
    }
    choose().then(
      (chosenPaths) => chosenPaths.length > 0 && addSourcePaths(chosenPaths, undefined),
      (chooseError: Error) => setError(chooseError.message),
    );
  }

  function removeSource(sourcePath: string) {
    setSourcePaths((current) => current.filter((path) => path !== sourcePath));
    setError(undefined);
  }

  function handleSelectChoice(nextChoice: AgentProgramChoice) {
    hasUserChosenRef.current = true;
    setSelectedChoice(nextChoice);
  }

  function startDeleteConfirm(boardId: string) {
    if (deletingBoardIdsRef.current.has(boardId)) return;
    setBoardError(undefined);
    pendingFocusRef.current = undefined;
    setConfirmingBoardId(boardId);
  }

  function cancelDelete(boardId: string, restoreFocus: boolean) {
    if (deletingBoardIdsRef.current.has(boardId)) return;
    pendingFocusRef.current = restoreFocus ? { kind: "delete-button", boardId } : undefined;
    setConfirmingBoardId((current) => (current === boardId ? undefined : current));
  }

  async function confirmDelete(boardId: string) {
    if (deletingBoardIdsRef.current.has(boardId)) return;
    deletingBoardIdsRef.current.add(boardId);
    setDeletingBoardIds(new Set(deletingBoardIdsRef.current));
    setBoardError(undefined);
    pendingFocusRef.current = undefined;
    try {
      await deleteBoard(boardId);
      const shouldRestoreFocus =
        confirmingBoardIdRef.current === undefined || confirmingBoardIdRef.current === boardId;
      setBoards((current) => {
        if (current === undefined) return current;
        const removedIndex = current.findIndex((item) => item.id === boardId);
        const next = current.filter((item) => item.id !== boardId);
        if (shouldRestoreFocus) {
          if (next.length > 0) {
            const survivor = next[Math.min(Math.max(0, removedIndex), next.length - 1)]!;
            pendingFocusRef.current = { kind: "open-button", boardId: survivor.id };
          } else {
            pendingFocusRef.current = { kind: "new-board-name" };
          }
        }
        return next;
      });
      setConfirmingBoardId((current) => (current === boardId ? undefined : current));
    } catch (error) {
      setBoardError((error as Error).message);
      if (confirmingBoardIdRef.current === undefined || confirmingBoardIdRef.current === boardId) {
        pendingFocusRef.current = { kind: "delete-button", boardId };
      }
      setConfirmingBoardId((current) => (current === boardId ? undefined : current));
    } finally {
      deletingBoardIdsRef.current.delete(boardId);
      setDeletingBoardIds(new Set(deletingBoardIdsRef.current));
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (isCreatingRef.current || !canCreate || selectedChoice === undefined) return;
    isCreatingRef.current = true;
    setError(undefined);
    setCreateWait(undefined);
    setIsCreating(true);
    try {
      onOpen(await createBoard({ name, sourcePaths, interestLine, agentProgramChoice: selectedChoice }));
    } catch (submitError) {
      if (isPythonInstallWait(submitError)) setCreateWait(submitError.message);
      else setError((submitError as Error).message);
      isCreatingRef.current = false;
      setIsCreating(false);
    }
  }

  return (
    <div className="board-list">
      <h1>Boards</h1>
      {boards !== undefined && boards.length === 0 && <p className="muted empty-boards">No boards yet.</p>}
      {boards !== undefined && boards.length > 0 && (
        <ul className="boards">
          {boards.map((board) => {
            const isConfirming = confirmingBoardId === board.id;
            const isDeleting = deletingBoardIds.has(board.id);
            const rowClassName = isDeleting
              ? "board-row board-row--deleting"
              : isConfirming
                ? "board-row board-row--confirming"
                : "board-row";
            return (
              <li
                key={board.id}
                className={rowClassName}
                data-board-id={board.id}
                onKeyDown={
                  isConfirming && !isDeleting
                    ? (event) => {
                        if (event.key === "Escape") {
                          event.preventDefault();
                          cancelDelete(board.id, true);
                        }
                      }
                    : undefined
                }
              >
                <button
                  ref={(element) => {
                    if (element === null) openButtonRefs.current.delete(board.id);
                    else openButtonRefs.current.set(board.id, element);
                  }}
                  type="button"
                  className="board-open"
                  disabled={isDeleting}
                  onClick={() => onOpen(board)}
                >
                  <LayoutGrid size={14} strokeWidth={1.75} className="board-item-icon" aria-hidden="true" />
                  <span className="board-item-name">{board.name}</span>
                  {!isConfirming && !isDeleting && (
                    <ChevronRight size={14} strokeWidth={1.75} className="board-item-chevron" aria-hidden="true" />
                  )}
                </button>
                {isConfirming || isDeleting ? (
                  <div className="board-delete-confirm" role="group" aria-label={`Confirm deleting ${board.name}`}>
                    <span className="board-delete-prompt">{isDeleting ? "Deleting…" : "Delete?"}</span>
                    <button
                      ref={isConfirming ? cancelButtonRef : undefined}
                      type="button"
                      className="board-delete-cancel"
                      disabled={isDeleting}
                      onClick={() => cancelDelete(board.id, true)}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="board-delete-confirm-button"
                      disabled={isDeleting}
                      onClick={() => void confirmDelete(board.id)}
                    >
                      Delete
                    </button>
                  </div>
                ) : (
                  <button
                    ref={(element) => {
                      if (element === null) deleteButtonRefs.current.delete(board.id);
                      else deleteButtonRefs.current.set(board.id, element);
                    }}
                    type="button"
                    className="board-delete"
                    aria-label={`Delete ${board.name}`}
                    title="Delete board"
                    onClick={() => startDeleteConfirm(board.id)}
                  >
                    <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {boardError !== undefined && (
        <p className="error board-list-error" role="alert">
          {boardError}
        </p>
      )}
      {boardWait !== undefined && <PythonInstallNotice className="board-list-notice" message={boardWait} />}
      {skippedBoardFolders.map((folder) => (
        <p key={folder} className="muted board-list-notice skipped-board-folder">
          The folder "{folder}" holds a board that is not listed, because Deep Dive does not open a board whose folder name starts with a dot or holds a backslash.
          Rename the folder so that its name does neither, and the board is listed the next time this list opens.
        </p>
      ))}

      <form className="new-board" onSubmit={submit}>
        <h2>New board</h2>
        <input
          ref={newBoardNameRef}
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Name"
          aria-label="Name"
        />
        <div
          className={isDragOver ? "drop-zone drag-over" : "drop-zone"}
          onDragOver={(event) => {
            event.preventDefault();
            setIsDragOver(true);
          }}
          onDragLeave={() => setIsDragOver(false)}
          onDrop={dropFiles}
        >
          {sourcePaths.length === 0 ? (
            <div className="drop-zone-empty">
              <FileUp size={17} strokeWidth={1.6} aria-hidden="true" />
              <span className="muted">Drop files</span>
            </div>
          ) : (
            <ul className="file-chips">
              {sourcePaths.map((sourcePath) => {
                const fileName = sourcePath.split("/").pop();
                return (
                  <li key={sourcePath} title={sourcePath} className="file-chip">
                    <span className="file-chip-name">{fileName}</span>
                    <button type="button" className="remove" onClick={() => removeSource(sourcePath)} aria-label={`Remove ${fileName}`}>
                      <X size={12} strokeWidth={2} aria-hidden="true" />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          <button type="button" className="upload" onClick={chooseFiles}>
            <Upload size={13} strokeWidth={1.9} aria-hidden="true" />
            <span>Add files</span>
          </button>
        </div>
        <input
          value={interestLine}
          onChange={(event) => setInterestLine(event.target.value)}
          placeholder="Focus (optional)"
          aria-label="What are you looking for? (optional)"
        />
        {error !== undefined && <p className="error">{error}</p>}
        {createWait !== undefined && <PythonInstallNotice className="new-board-notice" message={createWait} />}
        <div className="new-board-footer">
          <AgentProgramPicker
            setup={setup}
            preferredSide="below"
            choice={selectedChoice}
            onChoose={handleSelectChoice}
            problemLead="The board cannot be created"
          />
          <button className="primary" type="submit" disabled={!canCreate}>
            {isCreating ? "Creating…" : "Create board"}
          </button>
        </div>
      </form>
    </div>
  );
}

/** A wait that reports no problem: muted text with a spinner. */
function PythonInstallNotice({ className, message }: { className: string; message: string }) {
  return (
    <p className={`notice ${className}`} role="status">
      <Loader2 size={13} strokeWidth={2} className="spin" aria-hidden="true" />
      <span>{message}</span>
    </p>
  );
}
