import { Parser, type Node } from "commonmark";
import { FileText, Loader2, Pencil, X } from "lucide-react";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import type { BoardReport, QueuedJobReport } from "../shared/api.ts";
import { readSpecText, writeSpecText } from "./api.ts";

const FOCUSABLE_SELECTOR =
  'button:not(:disabled), textarea:not(:disabled), input:not(:disabled), select:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

/**
 * Dialog that shows a spec of the Jobs queue as rendered Markdown, and edits its text after Edit, which a running spec
 * does not offer, or from its opening when `startsEditing`. Saving an edit marks the spec edited and its estimate out
 * of date. Escape, the close button or a click outside closes it.
 */
export function SpecModal({
  boardId,
  job,
  startsEditing = false,
  onClose,
  onBoardUpdated,
}: {
  boardId: string;
  job: QueuedJobReport;
  startsEditing?: boolean;
  onClose: () => void;
  onBoardUpdated: (board: BoardReport) => void;
}) {
  const [mode, setMode] = useState<"view" | "edit">(startsEditing ? "edit" : "view");
  const [text, setText] = useState<string>();
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string>();
  const [isSaving, setIsSaving] = useState(false);
  const modalRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    let isCurrent = true;
    readSpecText(boardId, job.id).then(
      (report) => {
        if (!isCurrent) return;
        setText(report.text);
        setDraft(report.text);
      },
      (err: Error) => {
        if (isCurrent) setError(err.message);
      },
    );
    return () => {
      isCurrent = false;
    };
  }, [boardId, job.id]);

  useEffect(() => {
    if (text === undefined) return;
    if (mode === "edit") textareaRef.current?.focus();
    else modalRef.current?.focus();
  }, [mode, text]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== "Tab") return;
      const modal = modalRef.current;
      if (modal === null) return;
      const focusables = [...modal.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter((element) => element.offsetParent !== null);
      if (focusables.length === 0) {
        event.preventDefault();
        modal.focus();
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement;
      if (!modal.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && (active === first || active === modal)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  async function save() {
    if (isSaving) return;
    setIsSaving(true);
    setError(undefined);
    try {
      onBoardUpdated(await writeSpecText(boardId, job.id, draft));
      setText(draft);
      setMode("view");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <div
      className="add-card-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div ref={modalRef} tabIndex={-1} className="add-card-modal spec-modal" role="dialog" aria-modal="true" aria-label={job.title}>
        <header className="add-card-header">
          <h2 className="spec-modal-title">
            <FileText size={15} strokeWidth={1.85} aria-hidden="true" />
            <span>Analysis plan</span>
          </h2>
          <button type="button" className="add-card-close" onClick={onClose} aria-label="Close the analysis plan" title="Close">
            <X size={15} strokeWidth={1.85} aria-hidden="true" />
          </button>
        </header>

        {text === undefined ? (
          error === undefined && (
            <p className="muted spec-modal-loading">
              <Loader2 size={13} strokeWidth={2} className="spin" aria-hidden="true" />
              <span>Loading the analysis plan…</span>
            </p>
          )
        ) : mode === "view" ? (
          <div className="spec-markdown">{renderMarkdown(text)}</div>
        ) : (
          <textarea
            ref={textareaRef}
            className="spec-editor"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            aria-label="Analysis plan text"
            spellCheck={false}
            disabled={isSaving}
          />
        )}

        {mode === "edit" && text !== undefined && <p className="muted spec-modal-note">The next run updates the estimate.</p>}
        {error !== undefined && (
          <p className="error add-card-error" role="alert">
            {error}
          </p>
        )}

        {text !== undefined && (
          <footer className="add-card-footer">
            {mode === "view" ? (
              <button
                type="button"
                className="secondary spec-modal-edit"
                disabled={job.state === "running"}
                title={job.state === "running" ? "A running analysis plan cannot be edited" : undefined}
                onClick={() => setMode("edit")}
              >
                <Pencil size={13} strokeWidth={1.9} aria-hidden="true" />
                <span>Edit</span>
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => {
                    setDraft(text);
                    setError(undefined);
                    setMode("view");
                  }}
                  disabled={isSaving}
                >
                  Cancel
                </button>
                <button type="button" className="primary" onClick={() => void save()} disabled={isSaving || draft === text || job.state === "running"}>
                  {isSaving ? "Saving…" : "Save"}
                </button>
              </>
            )}
          </footer>
        )}
      </div>
    </div>
  );
}

/** Renders Markdown as React elements; raw HTML is shown as text and links lead nowhere. */
function renderMarkdown(text: string): ReactNode {
  return renderChildren(new Parser().parse(text));
}

function renderChildren(node: Node): ReactNode[] {
  const children: ReactNode[] = [];
  for (let child = node.firstChild, index = 0; child !== null; child = child.next, index++) {
    children.push(renderNode(child, index));
  }
  return children;
}

function renderNode(node: Node, key: number): ReactNode {
  switch (node.type) {
    case "paragraph":
      return <p key={key}>{renderChildren(node)}</p>;
    case "heading": {
      const Heading = `h${Math.min(6, node.level + 2)}` as "h3";
      return <Heading key={key}>{renderChildren(node)}</Heading>;
    }
    case "list":
      return node.listType === "ordered" ? (
        <ol key={key} start={node.listStart ?? 1}>
          {renderChildren(node)}
        </ol>
      ) : (
        <ul key={key}>{renderChildren(node)}</ul>
      );
    case "item":
      return <li key={key}>{renderChildren(node)}</li>;
    case "block_quote":
      return <blockquote key={key}>{renderChildren(node)}</blockquote>;
    case "code_block":
      return (
        <pre key={key}>
          <code>{node.literal}</code>
        </pre>
      );
    case "thematic_break":
      return <hr key={key} />;
    case "emph":
      return <em key={key}>{renderChildren(node)}</em>;
    case "strong":
      return <strong key={key}>{renderChildren(node)}</strong>;
    case "code":
      return <code key={key}>{node.literal}</code>;
    case "softbreak":
      return " ";
    case "linebreak":
      return <br key={key} />;
    case "link":
    case "image":
      return <span key={key}>{renderChildren(node)}</span>;
    default:
      // text, html_block, html_inline and custom nodes show their text.
      return <Fragment key={key}>{node.literal ?? renderChildren(node)}</Fragment>;
  }
}
