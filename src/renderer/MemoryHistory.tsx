import { useEffect, useState } from "react";
import type { BoardReport, MemoryVersion, MemoryVersionCause } from "../shared/api.ts";
import { MEMORY_FILE_NAMES, type MemoryFileKind } from "../shared/board-memory.ts";
import { readMemoryVersions, writeMemoryFile } from "./api.ts";
import { compareVersions, summarizeComparison, type ComparedLine } from "./memory-diff.ts";

function formatFullTime(isoTime: string): string {
  return new Date(isoTime).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** The time of a version of today, or the date of an older one. */
function formatShortTime(isoTime: string): string {
  const date = new Date(isoTime);
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString(undefined, { timeStyle: "short" })
    : date.toLocaleDateString(undefined, { dateStyle: "medium" });
}

const RUN_KIND_NAMES: Record<Extract<MemoryVersionCause, { by: "run" }>["runKind"], string> = {
  board: "Board run",
  "interest-profile": "Interest profile update",
  "findings-rebuild": "Rebuild from cards",
};

/** Who made the version, as "Board run · Codex" or "You went back to #2". */
function describeCause({ cause }: MemoryVersion): string {
  if (cause.by === "history-start") return "When the history began";
  if (cause.by === "run") return `${RUN_KIND_NAMES[cause.runKind]} · ${cause.agentProgram}`;
  return cause.goBackTo === undefined ? "Your edit" : `You went back to #${cause.goBackTo}`;
}

/** The full time of the version and, for a run, its model and the lines of the log it learned from. */
function describeVersionDetails({ time, cause }: MemoryVersion): string {
  if (cause.by !== "run") return formatFullTime(time);
  const learnedLines = cause.afterLine === cause.upToLine ? "no log line" : `log lines ${cause.afterLine + 1} to ${cause.upToLine}`;
  return `${formatFullTime(time)}; model ${cause.model}; learned from ${learnedLines}`;
}

/**
 * The versions of the interest profile or the findings note that the app accepted, newest first, each with what
 * changed from the version before it, and going back to one. Going back is the user's edit, so it waits for the board
 * run to end.
 */
export function MemoryHistory({
  board,
  kind,
  onBoardSaved,
  onDone,
}: {
  board: BoardReport;
  kind: MemoryFileKind;
  onBoardSaved: (board: BoardReport) => void;
  onDone: () => void;
}) {
  const [versions, setVersions] = useState<MemoryVersion[]>();
  const [selectedNumber, setSelectedNumber] = useState<number>();
  const [isGoingBack, setIsGoingBack] = useState(false);
  const [error, setError] = useState<string>();
  const shownText = kind === "interest-profile" ? board.interestProfile : board.findings;
  const isRebuilding = kind === "findings" && board.targetedRuns.some((run) => run.kind === "findings-rebuild");

  // Read again when the file changes, so that a new version shows at once.
  useEffect(() => {
    let isCurrent = true;
    readMemoryVersions(board.id, kind).then(
      (report) => {
        if (!isCurrent) return;
        setVersions(report.versions);
        setSelectedNumber((number) => (report.versions.some((version) => version.number === number) ? number : report.versions.at(-1)?.number));
      },
      (readError: unknown) => {
        if (isCurrent) setError((readError as Error).message);
      },
    );
    return () => {
      isCurrent = false;
    };
  }, [board.id, kind, shownText]);

  const selectedIndex = versions?.findIndex((version) => version.number === selectedNumber) ?? -1;
  const selected = versions?.[selectedIndex];
  const isCurrent = versions !== undefined && selectedIndex === versions.length - 1;
  const compare = (index: number): ComparedLine[] => {
    const version = versions![index]!;
    return index === 0 ? compareVersions(version.text, version.text) : compareVersions(versions![index - 1]!.text, version.text);
  };

  async function goBack() {
    if (selected === undefined || isGoingBack) return;
    setIsGoingBack(true);
    setError(undefined);
    try {
      onBoardSaved(await writeMemoryFile(board.id, kind, { goBackTo: selected.number }));
      setSelectedNumber(undefined);
    } catch (saveError) {
      setError((saveError as Error).message);
    } finally {
      setIsGoingBack(false);
    }
  }

  return (
    <>
      <div className="memory-history">
        {versions !== undefined && versions.length === 0 && <p className="muted">No versions yet: the first is kept when a run starts or you save.</p>}
        {versions !== undefined && versions.length > 0 && (
          <ol className="memory-history-list" aria-label={`Versions of the ${MEMORY_FILE_NAMES[kind]}, newest first`}>
            {versions
              .map((version, index) => (
                <li key={version.number}>
                  <button
                    type="button"
                    className={version.number === selectedNumber ? "memory-history-item selected" : "memory-history-item"}
                    aria-pressed={version.number === selectedNumber}
                    onClick={() => setSelectedNumber(version.number)}
                    title={describeVersionDetails(version)}
                  >
                    <span className="memory-history-number">#{version.number}</span>
                    <span className="memory-history-time">
                      {formatShortTime(version.time)}
                      {index === versions.length - 1 && <span className="muted"> · current</span>}
                    </span>
                    <span className="memory-history-cause">{describeCause(version)}</span>
                    <span className="memory-history-summary">{index === 0 ? "First version kept" : summarizeComparison(compare(index))}</span>
                  </button>
                </li>
              ))
              .reverse()}
          </ol>
        )}
        {selected !== undefined && (
          <div className="memory-history-view" aria-label={`Version #${selected.number} of the ${MEMORY_FILE_NAMES[kind]}, changed lines marked`}>
            {compare(selectedIndex).map((line, index) => (
              <div key={index} className={`memory-history-line ${line.change}${line.text.startsWith("#") ? " heading" : ""}`}>
                {line.text}
              </div>
            ))}
            {selected.text.trim() === "" && <p className="muted">Empty</p>}
          </div>
        )}
      </div>
      {selected !== undefined && !isCurrent && (board.run !== null || isRebuilding) && (
        <p className="muted">You can go back when the {board.run !== null ? "run" : "rebuild"} has ended.</p>
      )}
      {error !== undefined && <p className="error">{error}</p>}
      <footer>
        <button className="secondary" onClick={onDone}>
          Back to the text
        </button>
        <button className="primary" onClick={goBack} disabled={selected === undefined || isCurrent || board.run !== null || isRebuilding || isGoingBack}>
          Go back to this version
        </button>
      </footer>
    </>
  );
}
