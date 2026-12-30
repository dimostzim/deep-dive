import { ArrowUpCircle, Moon, Sun } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AppUpdateReport, Theme } from "../shared/api.ts";
import { openAppUpdateRelease, readAppUpdate, writeSettings } from "./api.ts";
import { ErrorBoundary } from "./ErrorBoundary.tsx";
import { LimitsPopover } from "./LimitsPopover.tsx";
import { DraftWorkspace } from "./v2/DraftWorkspace.tsx";
import { V2Home } from "./v2/V2Home.tsx";

type ActiveView =
  | { kind: "home" }
  | { kind: "v2"; project: { id: string; title: string } };

export function App({ initialTheme }: { initialTheme: Theme }) {
  const [theme, setTheme] = useState(initialTheme);
  const [view, setView] = useState<ActiveView>({ kind: "home" });
  const [appUpdate, setAppUpdate] = useState<AppUpdateReport>();
  const [isOpeningUpdate, setIsOpeningUpdate] = useState(false);
  const [updateError, setUpdateError] = useState<string>();
  // The open workspace puts its controls in this top-bar slot.
  const [runBarSlot, setRunBarSlot] = useState<HTMLDivElement | null>(null);
  const themeToggleSeqRef = useRef(0);
  const lastSavedThemeRef = useRef<Theme>(initialTheme);
  const lastSavedSeqRef = useRef(0);

  const isHome = view.kind === "home";
  const activeTitle = view.kind === "v2" ? view.project.title : undefined;

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    if (!isHome) return;
    let isActive = true;
    readAppUpdate().then(
      (report) => {
        if (isActive) setAppUpdate(report);
      },
      () => {
        // Stay quiet when offline or unable to reach the server.
      },
    );
    return () => {
      isActive = false;
    };
  }, [isHome]);

  const handleBackHome = useCallback(() => {
    setView({ kind: "home" });
  }, []);

  const handleV2TitleChange = useCallback((projectId: string, title: string) => {
    setView((current) =>
      current.kind === "v2" && current.project.id === projectId && current.project.title !== title
        ? { kind: "v2", project: { ...current.project, title } }
        : current,
    );
  }, []);

  function handleOpenUpdate() {
    if (isOpeningUpdate) return;
    setIsOpeningUpdate(true);
    setUpdateError(undefined);
    openAppUpdateRelease()
      .catch((error: Error) => {
        setUpdateError(error.message);
      })
      .finally(() => {
        setIsOpeningUpdate(false);
      });
  }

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
        {isHome ? (
          <span className="brand-mark">Deep Dive</span>
        ) : (
          <>
            <button
              type="button"
              className="brand-mark brand-button"
              onClick={handleBackHome}
              aria-label="Back to projects"
              title="Back to projects"
            >
              Deep Dive
            </button>
            <span className="topbar-sep" aria-hidden="true">/</span>
            <span className="board-name" title={activeTitle}>{activeTitle}</span>
            <div className="run-bar" ref={setRunBarSlot} />
          </>
        )}
        <div className="top-bar-utility">
          {isHome && appUpdate?.updateAvailable && appUpdate.latestVersion !== null && (
            <button
              type="button"
              className="update-available-button"
              disabled={isOpeningUpdate}
              onClick={handleOpenUpdate}
              aria-label={`Update available: Deep Dive v${appUpdate.latestVersion}`}
              title={updateError ?? `Open Deep Dive v${appUpdate.latestVersion} release on GitHub`}
            >
              <ArrowUpCircle size={14.5} strokeWidth={1.85} aria-hidden="true" />
              <span>Update · v{appUpdate.latestVersion}</span>
            </button>
          )}
          <LimitsPopover />
          <button
            type="button"
            className="theme-toggle"
            onClick={toggleTheme}
            aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
            title={theme === "dark" ? "Light mode" : "Dark mode"}
          >
            {theme === "dark" ? <Sun size={15} strokeWidth={1.75} aria-hidden="true" /> : <Moon size={15} strokeWidth={1.75} aria-hidden="true" />}
          </button>
        </div>
      </header>
      <main>
        <ErrorBoundary
          resetKey={view.kind === "home" ? "home" : `v2:${view.project.id}`}
          onBackHome={view.kind === "v2" ? handleBackHome : undefined}
        >
          {view.kind === "home" ? (
            <V2Home onOpenProject={(project) => setView({ kind: "v2", project })} />
          ) : (
            <DraftWorkspace
              key={view.project.id}
              projectId={view.project.id}
              theme={theme}
              runBarSlot={runBarSlot}
              onBack={handleBackHome}
              onTitleChange={handleV2TitleChange}
            />
          )}
        </ErrorBoundary>
      </main>
    </>
  );
}
