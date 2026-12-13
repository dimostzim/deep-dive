import { useState, type ReactNode } from "react";

/**
 * A message in the top bar, on one line cut to the room there; a click shows the whole message below the
 * top bar, one paragraph per line of the message, or one paragraph per item of `rows` when given. A message that
 * reports no problem, `isProblem` false, is shown in muted colours instead of the colours of an error. Give it the
 * message as its key, so that a new message starts closed.
 */
export function MessageButton({
  message,
  rows,
  isProblem = true,
}: {
  message: string;
  rows?: ReactNode[];
  isProblem?: boolean;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const toneClass = isProblem ? "" : " run-message--no-problem";
  return (
    <>
      <button className={`run-message${toneClass}`} onClick={() => setIsOpen(!isOpen)} aria-expanded={isOpen} title="Show the whole message">
        {message}
      </button>
      {isOpen && (
        <div className={`run-message-panel${toneClass}`}>
          {(rows ?? message.split("\n")).map((row, index) => (
            <p key={index}>{row}</p>
          ))}
        </div>
      )}
    </>
  );
}
