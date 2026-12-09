import { useEffect, useRef, useState } from "react";
import type { BoardReport } from "../shared/api.ts";
import { startRun, stopRun } from "./api.ts";
import { MessageButton } from "./MessageButton.tsx";

/**
 * During a run: what the agent program is doing, the elapsed time, whether a next run waits, and "Stop".
 * Otherwise: what the last run reported at its end, and "Update board".
 */
export function RunBar({ board }: { board: BoardReport }) {
  const [isSending, setIsSending] = useState(false);
  // Blocks a second click that arrives before the disabled button is rendered.
  const isSendingRef = useRef(false);
  const [error, setError] = useState<string>();

  // An error belongs to the run that was going, or not going, when it came.
  useEffect(() => setError(undefined), [board.run?.startedAt]);

  async function send(request: (boardId: string) => Promise<BoardReport>) {
    if (isSendingRef.current) return;
    isSendingRef.current = true;
    setIsSending(true);
    setError(undefined);
    try {
      await request(board.id);
    } catch (error) {
      setError((error as Error).message);
    } finally {
      isSendingRef.current = false;
      setIsSending(false);
    }
  }

  return (
    <>
      {error !== undefined && <MessageButton key={error} message={error} />}
      {board.run === null ? (
        <>
          {board.endOfRunMessage !== null && <MessageButton key={board.endOfRunMessage} message={board.endOfRunMessage} />}
          <button className="run-button" onClick={() => send(startRun)} disabled={isSending}>
            Update board
          </button>
        </>
      ) : (
        <>
          <span className="run-status" title={board.run.progress}>
            <span className="run-dot" aria-hidden="true" />
            <span className="run-progress">{board.run.progress}</span>
            <ElapsedTime since={board.run.startedAt} />
            {board.run.isNextRunWaiting && <span className="run-waiting">Next run waits</span>}
          </span>
          <button className="run-button" onClick={() => send(stopRun)} disabled={isSending}>
            Stop
          </button>
        </>
      )}
    </>
  );
}

export function ElapsedTime({ since, className = "run-elapsed" }: { since: string; className?: string }) {
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [since]);

  const seconds = Math.max(0, Math.floor((now - Date.parse(since)) / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const secondsText = String(seconds % 60).padStart(2, "0");
  const text = hours === 0 ? `${minutes}:${secondsText}` : `${hours}:${String(minutes).padStart(2, "0")}:${secondsText}`;
  return <span className={className}>{text}</span>;
}
