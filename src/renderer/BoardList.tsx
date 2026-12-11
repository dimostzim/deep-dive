import { AlertCircle, ChevronRight, FileUp, LayoutGrid, Trash2, Upload, X } from "lucide-react";
import { useEffect, useRef, useState, type DragEvent, type FormEvent } from "react";
import type { AgentProgramChoice, BoardSummary } from "../shared/api.ts";
import { AgentProgramSplitPane } from "./AgentProgramSplitPane.tsx";
import { ApiError, createBoard, deleteBoard, listBoards, readSettings } from "./api.ts";
import { readDroppedFiles } from "./dropped-files.ts";
import { describeChoice, endSentence, findChoiceProblem, resolveInitialHomeChoice } from "./picker-state.ts";
import { ProviderLogo } from "./ProviderLogos.tsx";
import { useAgentProgramSetup } from "./useAgentProgramSetup.ts";

const BOARDS_RETRY_MS = 3_000;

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
  const [isCreating, setIsCreating] = useState(false);
  const [savedChoice, setSavedChoice] = useState<AgentProgramChoice>();
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [selectedChoice, setSelectedChoice] = useState<AgentProgramChoice>();
  const [focusedProvider, setFocusedProvider] = useState<string>();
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
    // The server answers 503 while the app installs the Python that reads board folders; the list is asked again until it is ready.
    const load = () =>
      listBoards().then(
        (loaded) => {
          setBoardError(undefined);
          setBoards(loaded);
        },
        (loadError: Error) => {
          setBoardError(loadError.message);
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
  const hasReadyProvider = setup.reports !== undefined && setup.reports.some((report) => report.unavailableReason === null);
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
    setFocusedProvider(nextChoice.agentProgram);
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
    setIsCreating(true);
    try {
      onOpen(await createBoard({ name, sourcePaths, interestLine, agentProgramChoice: selectedChoice }));
    } catch (submitError) {
      setError((submitError as Error).message);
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
        <div className="home-provider-section">
          <div className="home-provider-header">
            <span className="home-provider-label">Provider &amp; model</span>
            <div className="home-provider-summary">
              {setup.reports === undefined ? (
                setup.listingError !== undefined ? (
                  <span className="home-provider-status home-provider-status--error">Could not check providers</span>
                ) : (
                  <span className="home-provider-status muted">Checking providers…</span>
                )
              ) : selectedChoice !== undefined && selectedChoiceProblem === undefined ? (
                <span className="home-provider-selected">
                  <ProviderLogo name={selectedChoice.agentProgram} size={14} />
                  <span className="home-provider-selected-text">{describeChoice(selectedChoice, setup.reports)}</span>
                </span>
              ) : selectedChoice !== undefined && selectedChoiceProblem !== undefined ? (
                <span className="home-provider-status home-provider-status--error" title={selectedChoiceProblem}>
                  <AlertCircle size={13} strokeWidth={2} aria-hidden="true" />
                  <span className="home-provider-selected-text">{endSentence(selectedChoiceProblem)}</span>
                </span>
              ) : !hasReadyProvider ? (
                <span className="home-provider-status muted">Install or sign in to a provider</span>
              ) : (
                <span className="home-provider-status muted">Choose a model</span>
              )}
            </div>
          </div>
          <div className="home-provider-picker">
            {setup.listingError !== undefined && <p className="picker-banner error">{setup.listingError}</p>}
            {setup.reports === undefined ? (
              setup.listingError === undefined && <p className="picker-loading muted">Checking providers…</p>
            ) : setup.reports.length === 0 ? (
              <p className="picker-loading muted">No providers configured.</p>
            ) : (
              <AgentProgramSplitPane
                inline
                reports={setup.reports}
                choice={selectedChoice}
                focusedProvider={focusedProvider}
                onFocusProvider={setFocusedProvider}
                onSelectChoice={handleSelectChoice}
                setups={setup.setups}
                codeInputs={setup.codeInputs}
                codeErrors={setup.codeErrors}
                submittingCode={setup.submittingCode}
                isSetupActive={setup.isSetupActive}
                onBeginSetup={(agentProgram, action) => void setup.beginSetup(agentProgram, action)}
                onCancelSetup={(agentProgram) => void setup.cancelSetup(agentProgram)}
                onCodeInputChange={setup.setCodeInput}
                onSubmitCode={(agentProgram) => void setup.submitCode(agentProgram)}
              />
            )}
          </div>
        </div>
        {error !== undefined && <p className="error">{error}</p>}
        <button className="primary" type="submit" disabled={!canCreate}>
          {isCreating ? "Creating…" : "Create board"}
        </button>
      </form>
    </div>
  );
}
