import { useState, type ReactNode } from "react";

/**
 * A message in the top bar, on one line cut to the room there; a click shows the whole message below the
 * top bar, one paragraph per line of the message, each followed by its buttons, if any. Give it the message as its key,
 * so that a new message starts closed.
 */
export function MessageButton({ message, lineButtons }: { message: string; lineButtons?: (lineIndex: number) => ReactNode }) {
  const [isOpen, setIsOpen] = useState(false);
  return (
    <>
      <button className="run-message" onClick={() => setIsOpen(!isOpen)} aria-expanded={isOpen} title="Show the whole message">
        {message}
      </button>
      {isOpen && (
        <div className="run-message-panel">
          {message.split("\n").map((line, index) => (
            <p key={index}>
              {line}
              {lineButtons?.(index)}
            </p>
          ))}
        </div>
      )}
    </>
  );
}
