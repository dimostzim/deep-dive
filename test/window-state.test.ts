import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  clampWindowState,
  DEFAULT_WINDOW_LIMITS,
  defaultWindowState,
  MAX_WINDOW_STATE_BYTES,
  parseWindowState,
  readWindowState,
  WINDOW_STATE_FILE,
  WindowStatePersister,
  writeWindowStateSync,
  type TrackedWindow,
  type WindowBounds,
} from "../src/main/window-state.ts";

describe("window-state", () => {
  const primaryDisplay: WindowBounds = { x: 0, y: 25, width: 1440, height: 875 };
  const externalDisplay: WindowBounds = { x: 1440, y: 0, width: 2560, height: 1440 };

  it("parses valid saved bounds and rounds fractional coordinates", () => {
    const parsed = parseWindowState({ x: 120.4, y: 80.6, width: 1100.2, height: 750.8, isMaximized: true });
    assert.deepEqual(parsed, { x: 120, y: 81, width: 1100, height: 751, isMaximized: true });
  });

  it("falls back to safe defaults for corrupt or partial saved data", () => {
    assert.deepEqual(parseWindowState(null), defaultWindowState());
    assert.deepEqual(parseWindowState([1, 2, 3]), defaultWindowState());
    assert.deepEqual(parseWindowState("bad"), defaultWindowState());
    assert.deepEqual(parseWindowState({ x: 100, y: "bad", width: -10, height: Number.NaN, isMaximized: "yes" }), {
      width: DEFAULT_WINDOW_LIMITS.defaultWidth,
      height: DEFAULT_WINDOW_LIMITS.defaultHeight,
      isMaximized: false,
    });
    assert.deepEqual(parseWindowState({ width: 100, height: 100 }), {
      width: DEFAULT_WINDOW_LIMITS.minWidth,
      height: DEFAULT_WINDOW_LIMITS.minHeight,
      isMaximized: false,
    });
  });

  it("keeps bounds unchanged when fully inside a connected secondary display", () => {
    const saved = { x: 1600, y: 120, width: 1400, height: 900, isMaximized: false };
    assert.deepEqual(clampWindowState(saved, [primaryDisplay, externalDisplay]), saved);
  });

  it("centers the window on the primary display when its previous external monitor is disconnected", () => {
    const saved = { x: 2200, y: 200, width: 1200, height: 800, isMaximized: true };
    assert.deepEqual(clampWindowState(saved, [primaryDisplay]), {
      x: 120,
      y: 63,
      width: 1200,
      height: 800,
      isMaximized: true,
    });
  });

  it("nudges a partially off-screen window fully back inside its overlapping display work area", () => {
    const saved = { x: 1000, y: 500, width: 900, height: 600, isMaximized: false };
    assert.deepEqual(clampWindowState(saved, [primaryDisplay]), {
      x: 540,
      y: 300,
      width: 900,
      height: 600,
      isMaximized: false,
    });
  });

  it("shrinks oversized saved dimensions to fit a smaller screen while preserving minimums when possible", () => {
    const smallDisplay: WindowBounds = { x: 0, y: 0, width: 1024, height: 600 };
    const saved = { x: 50, y: 50, width: 1600, height: 1000, isMaximized: false };
    assert.deepEqual(clampWindowState(saved, [smallDisplay]), {
      x: 0,
      y: 0,
      width: 1024,
      height: 600,
      isMaximized: false,
    });

    const firstLaunch = clampWindowState(defaultWindowState(), [smallDisplay]);
    assert.deepEqual(firstLaunch, {
      width: 1024,
      height: 600,
      isMaximized: false,
    });
  });

  it("reads missing or corrupt window-state.json files safely and persists atomically", async () => {
    const folder = await mkdtemp(path.join(tmpdir(), "deep-dive-window-state-"));
    const stateFile = path.join(folder, "nested", WINDOW_STATE_FILE);
    try {
      assert.deepEqual(await readWindowState(stateFile), defaultWindowState());

      const syncState = { x: 100, y: 60, width: 1000, height: 700, isMaximized: true };
      writeWindowStateSync(stateFile, syncState);
      assert.deepEqual(await readWindowState(stateFile), syncState);
      assert.deepEqual(JSON.parse(await readFile(stateFile, "utf8")), syncState);

      // No leftover temporary files after atomic renames.
      const entries = await readdir(path.dirname(stateFile));
      assert.deepEqual(entries, [WINDOW_STATE_FILE]);

      await writeFile(stateFile, "{corrupt json", "utf8");
      assert.deepEqual(await readWindowState(stateFile), defaultWindowState());
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it("refuses symlinks, directories, and oversized files in readWindowState", async () => {
    const folder = await mkdtemp(path.join(tmpdir(), "deep-dive-window-state-hardening-"));
    try {
      const targetFile = path.join(folder, "target.json");
      await writeFile(targetFile, JSON.stringify({ x: 10, y: 20, width: 900, height: 600, isMaximized: false }), "utf8");
      const linkPath = path.join(folder, "link-window-state.json");
      await symlink(targetFile, linkPath);
      assert.deepEqual(await readWindowState(linkPath), defaultWindowState());

      const dirPath = path.join(folder, "dir-window-state.json");
      await mkdir(dirPath);
      assert.deepEqual(await readWindowState(dirPath), defaultWindowState());

      const hugePath = path.join(folder, "huge-window-state.json");
      const padding = " ".repeat(MAX_WINDOW_STATE_BYTES + 128);
      await writeFile(hugePath, `{"x":10,"y":20,"width":900,"height":600,"isMaximized":false}${padding}`, "utf8");
      assert.deepEqual(await readWindowState(hugePath), defaultWindowState());

      if (process.platform !== "win32") {
        const fifoPath = path.join(folder, "fifo-window-state.json");
        execFileSync("mkfifo", [fifoPath]);
        assert.deepEqual(await readWindowState(fifoPath), defaultWindowState());
      }
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it("keeps close-time save authoritative over pending or earlier debounced saves", async () => {
    const folder = await mkdtemp(path.join(tmpdir(), "deep-dive-window-state-order-"));
    const stateFile = path.join(folder, WINDOW_STATE_FILE);
    try {
      let currentBounds: WindowBounds = { x: 100, y: 100, width: 1200, height: 800 };
      let maximized = false;
      const fakeWindow: TrackedWindow = {
        isDestroyed: () => false,
        isMaximized: () => maximized,
        getNormalBounds: () => ({ ...currentBounds }),
      };

      const persister = new WindowStatePersister(stateFile, currentBounds, { debounceMs: 40 });
      // First debounced save completes synchronously on timer fire.
      persister.scheduleSave(fakeWindow);
      await sleep(70);
      assert.deepEqual(await readWindowState(stateFile), { x: 100, y: 100, width: 1200, height: 800, isMaximized: false });

      // Schedule a second debounced save, then immediately move & close before the debounce expires.
      currentBounds = { x: 150, y: 150, width: 1100, height: 700 };
      persister.scheduleSave(fakeWindow);
      currentBounds = { x: 420, y: 210, width: 960, height: 640 };
      persister.flushOnClose(fakeWindow);

      // Even after waiting past the debounce window, the close-time state stays intact.
      await sleep(70);
      assert.deepEqual(await readWindowState(stateFile), { x: 420, y: 210, width: 960, height: 640, isMaximized: false });
      persister.dispose();
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it("captures updated normal bounds when resized/moved and maximized within the debounce window", async () => {
    const folder = await mkdtemp(path.join(tmpdir(), "deep-dive-window-state-max-"));
    const stateFile = path.join(folder, WINDOW_STATE_FILE);
    try {
      const initialBounds: WindowBounds = { x: 80, y: 60, width: 1280, height: 860 };
      let normalBounds: WindowBounds = { ...initialBounds };
      let maximized = false;
      const fakeWindow: TrackedWindow = {
        isDestroyed: () => false,
        isMaximized: () => maximized,
        getNormalBounds: () => ({ ...normalBounds }),
      };

      const persister = new WindowStatePersister(stateFile, initialBounds, { debounceMs: 40 });
      // User resizes/moves, then maximizes within < 40 ms (before the debounce timer fires).
      normalBounds = { x: 300, y: 180, width: 1080, height: 720 };
      persister.scheduleSave(fakeWindow);
      maximized = true;
      persister.scheduleSave(fakeWindow);

      await sleep(70);
      assert.deepEqual(await readWindowState(stateFile), {
        x: 300,
        y: 180,
        width: 1080,
        height: 720,
        isMaximized: true,
      });

      // Closing while maximized also preserves the latest normal bounds + maximized flag.
      normalBounds = { x: 340, y: 200, width: 1040, height: 700 };
      persister.flushOnClose(fakeWindow);
      assert.deepEqual(await readWindowState(stateFile), {
        x: 340,
        y: 200,
        width: 1040,
        height: 700,
        isMaximized: true,
      });
      persister.dispose();
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});
