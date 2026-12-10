import { ImagePlus, Trash2, Upload, X } from "lucide-react";
import { useEffect, useRef, useState, type ChangeEvent, type DragEvent, type FormEvent } from "react";
import {
  CARD_WIDTHS,
  MAX_USER_CARD_IMAGE_BYTES,
  USER_CARD_IMAGE_MIME_TYPES,
  type BoardReport,
  type CardWidth,
  type UserCardImageMimeType,
} from "../shared/api.ts";
import { createUserCard } from "./api.ts";

interface AttachedImage {
  name: string;
  mimeType: UserCardImageMimeType;
  dataBase64: string;
  previewUrl: string;
  sizeBytes: number;
}

const IMAGE_ACCEPT = "image/png,image/jpeg,image/webp,image/svg+xml,.png,.jpg,.jpeg,.webp,.svg";
const EXTENSION_MIME_TYPES: Record<string, UserCardImageMimeType> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

const FOCUSABLE_SELECTOR =
  'button:not(:disabled), input:not(:disabled):not(.visually-hidden):not([type="hidden"]), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

/** Modal dialog for adding a user-authored custom panel (note, figure/image, or both) directly to the board. */
export function AddCardModal({
  boardId,
  onClose,
  onCreated,
}: {
  boardId: string;
  onClose: () => void;
  onCreated: (board: BoardReport) => void;
}) {
  const [title, setTitle] = useState("");
  const [note, setNote] = useState("");
  const [width, setWidth] = useState<CardWidth>(1);
  const [hasUserChosenWidth, setHasUserChosenWidth] = useState(false);
  const [image, setImage] = useState<AttachedImage>();
  const [isDragOver, setIsDragOver] = useState(false);
  const [error, setError] = useState<string>();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const isSubmittingRef = useRef(false);
  const modalRef = useRef<HTMLDivElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const noteTextareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    titleInputRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isSubmittingRef.current) {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== "Tab") return;
      const modal = modalRef.current;
      if (modal === null) return;
      const focusables = [...modal.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
        (element) => element.offsetParent !== null,
      );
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
        return;
      }
      if (event.shiftKey && (active === first || active === modal)) {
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

  useEffect(() => {
    const textarea = noteTextareaRef.current;
    if (textarea === null) return;
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(220, Math.max(84, textarea.scrollHeight))}px`;
  }, [note]);

  function attachFile(file: File) {
    const mimeType = resolveImageMimeType(file);
    if (mimeType === undefined) {
      setError("Unsupported file type. Choose a PNG, JPEG, WebP, or SVG image.");
      return;
    }
    if (file.size === 0) {
      setError("The selected image file is empty.");
      return;
    }
    if (file.size > MAX_USER_CARD_IMAGE_BYTES) {
      setError("Image exceeds the 20 MiB size limit.");
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => setError("Could not read the selected image file.");
    reader.onload = () => {
      if (typeof reader.result !== "string") {
        setError("Could not read the selected image file.");
        return;
      }
      const commaIndex = reader.result.indexOf(",");
      if (commaIndex === -1) {
        setError("Could not read the selected image file.");
        return;
      }
      const dataBase64 = reader.result.slice(commaIndex + 1);
      setImage({
        name: file.name,
        mimeType,
        dataBase64,
        previewUrl: `data:${mimeType};base64,${dataBase64}`,
        sizeBytes: file.size,
      });
      if (!hasUserChosenWidth) setWidth(2);
      setError(undefined);
    };
    reader.readAsDataURL(file);
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (file !== undefined) attachFile(file);
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    setIsDragOver(false);
    const file = event.dataTransfer.files?.[0];
    if (file !== undefined) attachFile(file);
  }

  function removeImage() {
    setImage(undefined);
    if (fileInputRef.current !== null) fileInputRef.current.value = "";
    if (!hasUserChosenWidth) setWidth(1);
    setError(undefined);
  }

  function selectWidth(nextWidth: CardWidth) {
    setWidth(nextWidth);
    setHasUserChosenWidth(true);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (isSubmittingRef.current) return;
    const trimmedTitle = title.trim();
    if (trimmedTitle === "") {
      setError("Enter a title for this panel.");
      titleInputRef.current?.focus();
      return;
    }
    const trimmedNote = note.trim();
    if (trimmedNote === "" && image === undefined) {
      setError("Add a note, an image, or both.");
      return;
    }
    isSubmittingRef.current = true;
    setIsSubmitting(true);
    setError(undefined);
    try {
      const updatedBoard = await createUserCard(boardId, {
        title: trimmedTitle,
        ...(trimmedNote === "" ? {} : { note }),
        width,
        ...(image === undefined
          ? {}
          : { image: { name: image.name, mimeType: image.mimeType, dataBase64: image.dataBase64 } }),
      });
      onCreated(updatedBoard);
      onClose();
    } catch (err) {
      setError((err as Error).message);
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  }

  const canSubmit = !isSubmitting && title.trim() !== "" && (note.trim() !== "" || image !== undefined);

  return (
    <div
      className="add-card-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget && !isSubmittingRef.current) onClose();
      }}
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => event.preventDefault()}
    >
      <div ref={modalRef} tabIndex={-1} className="add-card-modal" role="dialog" aria-modal="true" aria-labelledby="add-card-modal-title">
        <header className="add-card-header">
          <div>
            <h2 id="add-card-modal-title">Add custom panel</h2>
            <p className="muted">Add a note, a figure, or both. Agent runs keep your panels intact.</p>
          </div>
          <button
            type="button"
            className="add-card-close"
            onClick={onClose}
            disabled={isSubmitting}
            aria-label="Close add panel dialog"
            title="Close"
          >
            <X size={15} strokeWidth={1.85} aria-hidden="true" />
          </button>
        </header>

        <form className="add-card-form" onSubmit={submit} noValidate>
          <div className="add-card-field">
            <label htmlFor="add-card-title-input">Title</label>
            <input
              ref={titleInputRef}
              id="add-card-title-input"
              type="text"
              value={title}
              onChange={(event) => {
                setTitle(event.target.value);
                if (error !== undefined) setError(undefined);
              }}
              placeholder="e.g. Western blot replicate 3 or Key takeaway"
              disabled={isSubmitting}
              required
            />
          </div>

          <div className="add-card-field">
            <label htmlFor="add-card-note-input">
              Note <span className="muted">(optional)</span>
            </label>
            <textarea
              ref={noteTextareaRef}
              id="add-card-note-input"
              value={note}
              onChange={(event) => {
                setNote(event.target.value);
                if (error !== undefined) setError(undefined);
              }}
              placeholder="Observations, hypotheses, or context for this board…"
              rows={3}
              disabled={isSubmitting}
            />
          </div>

          <div className="add-card-field">
            <span className="add-card-label">
              Figure or image <span className="muted">(optional — PNG, JPEG, WebP, SVG up to 20 MiB)</span>
            </span>
            <input
              ref={fileInputRef}
              type="file"
              accept={IMAGE_ACCEPT}
              className="visually-hidden"
              tabIndex={-1}
              onChange={handleFileChange}
              aria-label="Choose figure or image file"
              disabled={isSubmitting}
            />
            {image === undefined ? (
              <div
                className={isDragOver ? "drop-zone add-card-drop-zone drag-over" : "drop-zone add-card-drop-zone"}
                onDragEnter={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  setIsDragOver(true);
                }}
                onDragOver={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  setIsDragOver(true);
                }}
                onDragLeave={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  if (event.currentTarget === event.target) setIsDragOver(false);
                }}
                onDrop={handleDrop}
              >
                <div className="drop-zone-empty">
                  <ImagePlus size={18} strokeWidth={1.6} aria-hidden="true" />
                  <span className="muted">Drop an image here or choose a file</span>
                </div>
                <button
                  type="button"
                  className="upload"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={isSubmitting}
                >
                  <Upload size={12} strokeWidth={1.9} aria-hidden="true" />
                  <span>Choose image</span>
                </button>
              </div>
            ) : (
              <div className="add-card-preview">
                <div className="add-card-preview-figure">
                  <img src={image.previewUrl} alt={`Preview of ${image.name}`} />
                </div>
                <div className="add-card-preview-bar">
                  <span className="add-card-preview-name" title={image.name}>
                    {image.name}
                  </span>
                  <span className="muted add-card-preview-size">{formatBytes(image.sizeBytes)}</span>
                  <button
                    type="button"
                    className="add-card-remove-image"
                    onClick={removeImage}
                    disabled={isSubmitting}
                    aria-label="Remove image"
                  >
                    <Trash2 size={12} strokeWidth={1.85} aria-hidden="true" />
                    <span>Remove</span>
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="add-card-field">
            <span className="add-card-label">Width</span>
            <div className="add-card-widths" role="group" aria-label="Panel width in columns">
              {CARD_WIDTHS.map((option) => (
                <button
                  key={option}
                  type="button"
                  aria-pressed={width === option}
                  onClick={() => selectWidth(option)}
                  disabled={isSubmitting}
                >
                  {option} {option === 1 ? "col" : "cols"}
                </button>
              ))}
            </div>
          </div>

          {error !== undefined && (
            <p className="error add-card-error" role="alert">
              {error}
            </p>
          )}

          <footer className="add-card-footer">
            <button type="button" className="secondary" onClick={onClose} disabled={isSubmitting}>
              Cancel
            </button>
            <button type="submit" className="primary" disabled={!canSubmit}>
              {isSubmitting ? "Adding…" : "Add panel"}
            </button>
          </footer>
        </form>
      </div>
    </div>
  );
}

function resolveImageMimeType(file: File): UserCardImageMimeType | undefined {
  const loweredType = file.type.trim().toLowerCase();
  if (USER_CARD_IMAGE_MIME_TYPES.includes(loweredType as UserCardImageMimeType)) {
    return loweredType as UserCardImageMimeType;
  }
  const dotIndex = file.name.lastIndexOf(".");
  if (dotIndex === -1) return undefined;
  return EXTENSION_MIME_TYPES[file.name.slice(dotIndex).toLowerCase()];
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
