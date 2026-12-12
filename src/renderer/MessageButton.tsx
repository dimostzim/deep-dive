import { useState, type ReactNode } from "react";

/**
 * A message in the top bar, on one line cut to the room there; a click shows the whole message below the
 * top bar, one paragraph per line of the message, as `renderLine` shows it if given, each followed by its buttons, if
 * any. A message that reports no problem, `isProblem` false, is shown in muted colours instead of the colours of an
 * error. Give it the message as its key, so that a new message starts closed.
 */
export function MessageButton({
  message,
  lineButtons,
  renderLine,
  isProblem = true,
}: {
  message: string;
  lineButtons?: (lineIndex: number) => ReactNode;
  renderLine?: (lineIndex: number) => ReactNode;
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
          {message.split("\n").map((line, index) => (
            <p key={index}>
              {renderLine === undefined ? line : renderLine(index)}
              {lineButtons?.(index)}
            </p>
          ))}
        </div>
      )}
    </>
  );
}
