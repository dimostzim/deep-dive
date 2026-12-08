import { useEffect, useState } from "react";
import type { Theme } from "../shared/api.ts";
import { writeSettings } from "./api.ts";
import { BoardList } from "./BoardList.tsx";
import { BoardView } from "./BoardView.tsx";

export function App({ initialTheme }: { initialTheme: Theme }) {
  const [theme, setTheme] = useState(initialTheme);
  const [board, setBoard] = useState<{ id: string; name: string }>();
  // The open board puts its run bar in this place in the top bar.
  const [runBarSlot, setRunBarSlot] = useState<HTMLDivElement | null>(null);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  function toggleTheme() {
    const nextTheme = theme === "dark" ? "light" : "dark";
    setTheme(nextTheme);
    void writeSettings({ theme: nextTheme });
  }

  return (
    <>
      <header className="top-bar">
        {board === undefined ? (
          <span className="app-name">Deep Dive</span>
        ) : (
          <>
            <button className="back" onClick={() => setBoard(undefined)} aria-label="Back to the boards">
              <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                <path d="M10 3 5 8l5 5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              Boards
            </button>
            <span className="board-name">{board.name}</span>
            <div className="run-bar" ref={setRunBarSlot} />
          </>
        )}
        <button
          className="theme-toggle"
          onClick={toggleTheme}
          aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
          title={theme === "dark" ? "Light mode" : "Dark mode"}
        >
          {theme === "dark" ? <SunIcon /> : <MoonIcon />}
        </button>
      </header>
      <main>
        {board === undefined ? (
          <BoardList onOpen={setBoard} />
        ) : (
          <BoardView boardId={board.id} theme={theme} runBarSlot={runBarSlot} />
        )}
      </main>
    </>
  );
}

function SunIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
      <circle cx="8" cy="8" r="3" />
      <path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1" />
    </svg>
  );
}

function MoonIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
      <path d="M13.5 9.5A5.5 5.5 0 0 1 6.5 2.5a5.5 5.5 0 1 0 7 7Z" />
    </svg>
  );
}
