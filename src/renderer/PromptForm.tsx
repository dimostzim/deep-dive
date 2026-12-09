import { useRef, useState, type FormEvent } from "react";

/** A one-line prompt with its send button; the text is cleared once the prompt is sent. */
export function PromptForm({
  className,
  initialText = "",
  placeholder,
  label,
  send,
  onError,
}: {
  className: string;
  initialText?: string;
  placeholder: string;
  label: string;
  send: (text: string) => Promise<unknown>;
  onError: (message: string | undefined) => void;
}) {
  const [text, setText] = useState(initialText);
  // Blocks a second send that arrives before the first one is answered.
  const isSendingRef = useRef(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (isSendingRef.current || text.trim() === "") return;
    isSendingRef.current = true;
    onError(undefined);
    const sentText = text;
    try {
      await send(sentText);
      // Text typed while the prompt was being sent stays.
      setText((current) => (current === sentText ? "" : current));
    } catch (error) {
      onError((error as Error).message);
    } finally {
      isSendingRef.current = false;
    }
  }

  return (
    <form className={className} onSubmit={submit}>
      <input value={text} onChange={(event) => setText(event.target.value)} placeholder={placeholder} aria-label={label} />
      <button type="submit" disabled={text.trim() === ""} aria-label="Send the prompt" title="Send the prompt">
        <SendIcon />
      </button>
    </form>
  );
}

function SendIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" />
    </svg>
  );
}
