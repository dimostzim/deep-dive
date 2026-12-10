import { Moon, Sun } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import brandIconUrl from "../../assets/icon/deep-dive-icon.svg";
import type { Theme } from "../shared/api.ts";
import { writeSettings } from "./api.ts";
import { BoardList } from "./BoardList.tsx";
import { BoardView } from "./BoardView.tsx";

export function App({ initialTheme }: { initialTheme: Theme }) {
  const [theme, setTheme] = useState(initialTheme);
  const [board, setBoard] = useState<{ id: string; name: string }>();
  // The open board puts its title-adjacent actions (Export pinned) and run bar in these top-bar slots.
  const [titleActionsSlot, setTitleActionsSlot] = useState<HTMLDivElement | null>(null);
  const [runBarSlot, setRunBarSlot] = useState<HTMLDivElement | null>(null);
  const themeToggleSeqRef = useRef(0);
  const lastSavedThemeRef = useRef<Theme>(initialTheme);
  const lastSavedSeqRef = useRef(0);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  function toggleTheme() {
    const nextTheme: Theme = theme === "dark" ? "light" : "dark";
    const toggleSeq = ++themeToggleSeqRef.current;
    setTheme(nextTheme);
    writeSettings({ theme: nextTheme }).then(
      () => {
        if (toggleSeq > lastSavedSeqRef.current) {
          lastSavedSeqRef.current = toggleSeq;
          lastSavedThemeRef.current = nextTheme;
        }
      },
      (error: Error) => {
        console.error("Saving theme failed:", error.message);
        if (themeToggleSeqRef.current === toggleSeq) setTheme(lastSavedThemeRef.current);
      },
    );
  }

  return (
    <>
      <header className="top-bar">
        {board === undefined ? (
          <span className="brand-mark">
            <img className="brand-icon" src={brandIconUrl} width={22} height={22} alt="" aria-hidden="true" draggable={false} />
            <span className="app-name">Deep Dive</span>
          </span>
        ) : (
          <>
            <button
              type="button"
              className="brand-mark brand-button"
              onClick={() => setBoard(undefined)}
              aria-label="Back to the boards"
              title="Back to the boards"
            >
              <img className="brand-icon" src={brandIconUrl} width={22} height={22} alt="" aria-hidden="true" draggable={false} />
              <span className="app-name">Deep Dive</span>
            </button>
            <span className="topbar-sep" aria-hidden="true">/</span>
            <span className="board-name" title={board.name}>{board.name}</span>
            <div className="title-actions-slot" ref={setTitleActionsSlot} />
            <div className="run-bar" ref={setRunBarSlot} />
          </>
        )}
        <button
          type="button"
          className="theme-toggle"
          onClick={toggleTheme}
          aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
          title={theme === "dark" ? "Light mode" : "Dark mode"}
        >
          {theme === "dark" ? <Sun size={15} strokeWidth={1.75} aria-hidden="true" /> : <Moon size={15} strokeWidth={1.75} aria-hidden="true" />}
        </button>
      </header>
      <main>
        {board === undefined ? (
          <BoardList onOpen={setBoard} />
        ) : (
          <BoardView boardId={board.id} theme={theme} titleActionsSlot={titleActionsSlot} runBarSlot={runBarSlot} />
        )}
      </main>
    </>
  );
}
