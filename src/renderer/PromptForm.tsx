import { ArrowUp } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";

const MAX_PROMPT_HEIGHT = 160;

/** An auto-growing prompt with its send button; Enter sends, Shift+Enter adds a newline, clears optimistically on submit and restores text on error. */
export function PromptForm({
  className,
  initialText = "",
  draft,
  placeholder,
  label,
  send,
  onError,
  isHeld = false,
}: {
  className: string;
  initialText?: string;
  /** Replaces the textarea text and focuses it whenever `draft.id` changes (used by Prompt History reuse). */
  draft?: { id: number; text: string };
  placeholder: string;
  label: string;
  send: (text: string) => Promise<unknown>;
  onError: (message: string | undefined) => void;
  /** Keeps the text but sends nothing, while what the prompt is about is not the version shown. */
  isHeld?: boolean;
}) {
  const [text, setText] = useState(initialText);
  const [isSending, setIsSending] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // Blocks a second send that arrives before the first one is answered.
  const isSendingRef = useRef(false);
  const lastDraftIdRef = useRef<number | undefined>(undefined);

  if (draft !== undefined && draft.id !== lastDraftIdRef.current) {
    lastDraftIdRef.current = draft.id;
    setText(draft.text);
  }

  useLayoutEffect(() => {
    if (draft === undefined) return;
    const element = textareaRef.current;
    if (element !== null) {
      element.focus({ preventScroll: true });
      element.setSelectionRange(draft.text.length, draft.text.length);
    }
  }, [draft]);

  const resizeTextarea = () => {
    const element = textareaRef.current;
    if (element === null) return;
    element.style.height = "auto";
    const nextHeight = Math.min(element.scrollHeight, MAX_PROMPT_HEIGHT);
    element.style.height = `${nextHeight}px`;
    element.style.overflowY = element.scrollHeight > MAX_PROMPT_HEIGHT ? "auto" : "hidden";
  };

  useLayoutEffect(resizeTextarea, [text]);

  useEffect(() => {
    const element = textareaRef.current;
    if (element === null) return;
    let lastWidth = element.clientWidth;
    const observer = new ResizeObserver(() => {
      if (element.clientWidth === lastWidth) return;
      lastWidth = element.clientWidth;
      resizeTextarea();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  async function submitPrompt() {
    if (isHeld || isSendingRef.current || text.trim() === "") return;
    isSendingRef.current = true;
    setIsSending(true);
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
      setIsSending(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    void submitPrompt();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    void submitPrompt();
  }

  return (
    <form className={className} onSubmit={submit}>
      <textarea
        ref={textareaRef}
        rows={1}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={handleKeyDown}
        placeholder={placeholder}
        aria-label={label}
      />
      <button type="submit" disabled={isHeld || isSending || text.trim() === ""} aria-label="Send the prompt" title="Send the prompt">
        <ArrowUp size={14} strokeWidth={2.1} aria-hidden="true" />
      </button>
    </form>
  );
}
