import { ChevronDown, FolderOutput, Globe, Plus, SquarePlus } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { placePopover } from "./popover-position.ts";

export interface ActionsMenuProps {
  /** The Actions button, which takes the focus back when the menu or a dialog opened from it closes. */
  triggerRef: RefObject<HTMLButtonElement | null>;
  pinnedCount: number;
  onAddData: () => void;
  onAddPanel: () => void;
  onFindOnline: () => void;
  onExportPinned: () => void;
}

/** The top-bar Actions button and its menu of the board's actions; arrows move between items, Enter picks one, Escape closes. */
export function ActionsMenu({ triggerRef, pinnedCount, onAddData, onAddPanel, onFindOnline, onExportPinned }: ActionsMenuProps) {
  const [isOpen, setIsOpen] = useState(false);
  // Which item takes the focus when the menu opens: the first, or the last after ArrowUp on the button.
  const [initialFocus, setInitialFocus] = useState<"first" | "last">("first");
  const [position, setPosition] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const menuRef = useRef<HTMLDivElement>(null);

  // A click outside leaves the focus where the click put it, as the Jobs dropdown and the Limits popover do.
  const close = useCallback(
    (restoreFocus = true) => {
      setIsOpen(false);
      if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
    },
    [triggerRef],
  );

  const updatePosition = useCallback(() => {
    if (triggerRef.current === null || menuRef.current === null) return;
    setPosition(placePopover(triggerRef.current, menuRef.current));
  }, [triggerRef]);

  useLayoutEffect(() => {
    if (!isOpen) return;
    updatePosition();
    const items = menuItems(menuRef.current!);
    items[initialFocus === "first" ? 0 : items.length - 1]!.focus({ preventScroll: true });
  }, [isOpen, initialFocus, updatePosition]);

  useEffect(() => {
    if (!isOpen) return;
    window.addEventListener("resize", updatePosition);
    // Keys are caught on the window, before anything else listening there, such as an enlarged card, and
    // so that the arrows still work after a click on the menu's padding took the focus off its items.
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" || event.key === "Tab") {
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      }
      const items = menuItems(menuRef.current!);
      const index = items.indexOf(document.activeElement as HTMLElement);
      const nextIndex =
        event.key === "ArrowDown"
          ? (index + 1) % items.length
          : event.key === "ArrowUp"
            ? (index <= 0 ? items.length : index) - 1
            : event.key === "Home"
              ? 0
              : event.key === "End"
                ? items.length - 1
                : undefined;
      if (nextIndex === undefined) return;
      event.preventDefault();
      event.stopPropagation();
      items[nextIndex]!.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [isOpen, updatePosition, close]);

  function open(focus: "first" | "last") {
    setInitialFocus(focus);
    setIsOpen(true);
  }

  function handleTriggerKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    open(event.key === "ArrowDown" ? "first" : "last");
  }

  function pick(action: () => void) {
    close();
    action();
  }

  const canExport = pinnedCount > 0;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={isOpen ? "actions-trigger open" : "actions-trigger"}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        onClick={() => (isOpen ? close() : open("first"))}
        onKeyDown={handleTriggerKeyDown}
      >
        <span>Actions</span>
        <ChevronDown size={12} strokeWidth={2} className={isOpen ? "actions-chevron open" : "actions-chevron"} aria-hidden="true" />
      </button>
      {isOpen &&
        createPortal(
          <>
            <div className="actions-backdrop" onClick={() => close(false)} aria-hidden="true" />
            <div
              ref={menuRef}
              className="actions-menu"
              role="menu"
              aria-label="Actions"
              style={{ top: position.top, left: position.left }}
            >
              <button type="button" role="menuitem" tabIndex={-1} className="actions-item" onClick={() => pick(onAddData)}>
                <Plus size={15} strokeWidth={1.9} aria-hidden="true" />
                <span>Add data</span>
              </button>
              <button type="button" role="menuitem" tabIndex={-1} className="actions-item" onClick={() => pick(onAddPanel)}>
                <SquarePlus size={15} strokeWidth={1.85} aria-hidden="true" />
                <span>Add panel</span>
              </button>
              <button type="button" role="menuitem" tabIndex={-1} className="actions-item" onClick={() => pick(onFindOnline)}>
                <Globe size={15} strokeWidth={1.85} aria-hidden="true" />
                <span>Find online</span>
              </button>
              <div className="actions-separator" role="separator" />
              {/* Disabled with aria-disabled rather than disabled, so that it keeps the focus and shows why on hover. */}
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                className="actions-item"
                aria-disabled={!canExport}
                aria-label={canExport ? `Export pinned (${pinnedCount})` : "Export pinned"}
                title={canExport ? undefined : "Pin at least one card to export"}
                onClick={() => {
                  if (canExport) pick(onExportPinned);
                }}
              >
                <FolderOutput size={15} strokeWidth={1.85} aria-hidden="true" />
                <span>Export pinned</span>
                <span className="export-pinned-count">{pinnedCount}</span>
              </button>
            </div>
          </>,
          document.body,
        )}
    </>
  );
}

function menuItems(menu: HTMLElement): HTMLElement[] {
  return [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')];
}
