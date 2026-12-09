import { ArrowUp } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";

/** A one-line prompt with its send button; clears optimistically on submit and restores the text on error. */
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
    // Clear immediately for instant feedback; on failure the sent text comes back, in front of anything typed meanwhile.
    setText("");
    try {
      await send(sentText);
    } catch (error) {
      setText((current) => (current === "" ? sentText : `${sentText} ${current}`));
      onError((error as Error).message);
    } finally {
      isSendingRef.current = false;
    }
  }

  return (
    <form className={className} onSubmit={submit}>
      <input value={text} onChange={(event) => setText(event.target.value)} placeholder={placeholder} aria-label={label} />
      <button type="submit" disabled={text.trim() === ""} aria-label="Send the prompt" title="Send the prompt">
        <ArrowUp size={14} strokeWidth={2.1} aria-hidden="true" />
      </button>
    </form>
  );
}
