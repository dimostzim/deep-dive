import { ChevronRight, FileUp, LayoutGrid, Upload, X } from "lucide-react";
import { useEffect, useRef, useState, type DragEvent, type FormEvent } from "react";
import type { BoardSummary } from "../shared/api.ts";
import { createBoard, listBoards } from "./api.ts";
import { readDroppedFiles } from "./dropped-files.ts";

export function BoardList({ onOpen }: { onOpen: (board: BoardSummary) => void }) {
  const [boards, setBoards] = useState<BoardSummary[]>();
  const [name, setName] = useState("");
  const [sourcePaths, setSourcePaths] = useState<string[]>([]);
  const [interestLine, setInterestLine] = useState("");
  const [isDragOver, setIsDragOver] = useState(false);
  const [error, setError] = useState<string>();
  const [isCreating, setIsCreating] = useState(false);
  // Blocks a second submit that arrives before the disabled button is rendered.
  const isCreatingRef = useRef(false);

  useEffect(() => {
    listBoards().then(setBoards, (error: Error) => setError(error.message));
  }, []);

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
    window.deepDive.chooseFiles().then(
      (chosenPaths) => chosenPaths.length > 0 && addSourcePaths(chosenPaths, undefined),
      (error: Error) => setError(error.message),
    );
  }

  function removeSource(sourcePath: string) {
    setSourcePaths((current) => current.filter((path) => path !== sourcePath));
    setError(undefined);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (isCreatingRef.current) return;
    isCreatingRef.current = true;
    setError(undefined);
    setIsCreating(true);
    try {
      onOpen(await createBoard({ name, sourcePaths, interestLine }));
    } catch (error) {
      setError((error as Error).message);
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
          {boards.map((board) => (
            <li key={board.id}>
              <button onClick={() => onOpen(board)}>
                <LayoutGrid size={14} strokeWidth={1.75} className="board-item-icon" aria-hidden="true" />
                <span className="board-item-name">{board.name}</span>
                <ChevronRight size={14} strokeWidth={1.75} className="board-item-chevron" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}

      <form className="new-board" onSubmit={submit}>
        <h2>New board</h2>
        <input value={name} onChange={(event) => setName(event.target.value)} placeholder="Name" aria-label="Name" />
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
              <FileUp size={18} strokeWidth={1.6} aria-hidden="true" />
              <span className="muted">Drop papers and data files here</span>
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
            <Upload size={12} strokeWidth={1.9} aria-hidden="true" />
            <span>Upload files</span>
          </button>
        </div>
        <input
          value={interestLine}
          onChange={(event) => setInterestLine(event.target.value)}
          placeholder="What are you looking for? (optional)"
          aria-label="What are you looking for? (optional)"
        />
        {error !== undefined && <p className="error">{error}</p>}
        <button className="primary" type="submit" disabled={isCreating || name.trim() === "" || sourcePaths.length === 0}>
          {isCreating ? "Creating…" : "Create board"}
        </button>
      </form>
    </div>
  );
}
