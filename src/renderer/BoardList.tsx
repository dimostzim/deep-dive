import { useEffect, useRef, useState, type DragEvent, type FormEvent } from "react";
import type { BoardSummary } from "../shared/api.ts";
import { createBoard, listBoards } from "./api.ts";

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

  /** Adds the dropped files; a folder or an item that is not a file on disk is refused with a message. */
  function dropFiles(event: DragEvent) {
    event.preventDefault();
    setIsDragOver(false);
    const dropped: string[] = [];
    const refusals: string[] = [];
    for (const item of event.dataTransfer.items) {
      const file = item.getAsFile();
      if (file === null) continue;
      const sourcePath = window.deepDive.pathForFile(file);
      if (item.webkitGetAsEntry()?.isDirectory) refusals.push(`"${file.name}" is a folder; drop the files inside it.`);
      else if (sourcePath === "") refusals.push(`"${file.name}" is not a file on disk.`);
      else dropped.push(sourcePath);
    }
    setSourcePaths((current) => [...new Set([...current, ...dropped])]);
    setError(refusals.length === 0 ? undefined : refusals.join(" "));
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
      {boards !== undefined && boards.length === 0 && <p className="muted">No boards yet.</p>}
      <ul className="boards">
        {boards?.map((board) => (
          <li key={board.id}>
            <button onClick={() => onOpen(board)}>{board.name}</button>
          </li>
        ))}
      </ul>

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
            <span className="muted">Drop papers and data files here</span>
          ) : (
            <ul>
              {sourcePaths.map((sourcePath) => {
                const fileName = sourcePath.split("/").pop();
                return (
                  <li key={sourcePath} title={sourcePath}>
                    {fileName}
                    <button type="button" className="remove" onClick={() => removeSource(sourcePath)} aria-label={`Remove ${fileName}`}>
                      ×
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        <input
          value={interestLine}
          onChange={(event) => setInterestLine(event.target.value)}
          placeholder="What are you looking for? (optional)"
          aria-label="What are you looking for? (optional)"
        />
        {error !== undefined && <p className="error">{error}</p>}
        <button className="primary" type="submit" disabled={isCreating || name.trim() === "" || sourcePaths.length === 0}>
          Create board
        </button>
      </form>
    </div>
  );
}
