// Persists and restores the main window's size, position and maximized state across restarts,
// clamping saved bounds to visible display work areas so disconnected monitors never strand the window.

import { randomBytes } from "node:crypto";
import { constants, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";

export const WINDOW_STATE_FILE = "window-state.json";
export const MAX_WINDOW_STATE_BYTES = 16 * 1024;
export const WINDOW_STATE_SAVE_DEBOUNCE_MS = 500;

export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  isMaximized: boolean;
}

export interface WindowGeometryLimits {
  defaultWidth: number;
  defaultHeight: number;
  minWidth: number;
  minHeight: number;
}

export interface TrackedWindow {
  isDestroyed(): boolean;
  isMaximized(): boolean;
  getNormalBounds(): WindowBounds;
}

export const DEFAULT_WINDOW_LIMITS: WindowGeometryLimits = {
  defaultWidth: 1280,
  defaultHeight: 860,
  minWidth: 480,
  minHeight: 360,
};

/** Returns the default window state when no saved state exists or the saved file cannot be read. */
export function defaultWindowState(limits: WindowGeometryLimits = DEFAULT_WINDOW_LIMITS): WindowState {
  return {
    width: limits.defaultWidth,
    height: limits.defaultHeight,
    isMaximized: false,
  };
}

/** Validates and normalizes parsed JSON into a WindowState, falling back to safe defaults on corrupt fields. */
export function parseWindowState(raw: unknown, limits: WindowGeometryLimits = DEFAULT_WINDOW_LIMITS): WindowState {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return defaultWindowState(limits);
  }
  const record = raw as Record<string, unknown>;
  const width = isPositiveFiniteNumber(record.width)
    ? Math.max(Math.round(record.width), limits.minWidth)
    : limits.defaultWidth;
  const height = isPositiveFiniteNumber(record.height)
    ? Math.max(Math.round(record.height), limits.minHeight)
    : limits.defaultHeight;
  const isMaximized = record.isMaximized === true;
  if (isFiniteNumber(record.x) && isFiniteNumber(record.y)) {
    return {
      x: Math.round(record.x),
      y: Math.round(record.y),
      width,
      height,
      isMaximized,
    };
  }
  return { width, height, isMaximized };
}

/**
 * Clamps a saved window state to the given display work areas (primary display first).
 * If a saved position overlaps a display, it is kept on the display with the largest overlap
 * and nudged fully inside that display's work area. If no display overlaps (for example after
 * disconnecting an external monitor), the window is centered inside the primary display's work area.
 */
export function clampWindowState(
  state: WindowState,
  workAreas: readonly WindowBounds[],
  limits: WindowGeometryLimits = DEFAULT_WINDOW_LIMITS,
): WindowState {
  const validAreas = workAreas.filter((area) => isPositiveFiniteNumber(area.width) && isPositiveFiniteNumber(area.height));
  if (validAreas.length === 0) {
    return {
      ...(isFiniteNumber(state.x) && isFiniteNumber(state.y) ? { x: Math.round(state.x), y: Math.round(state.y) } : {}),
      width: Math.max(Math.round(state.width), limits.minWidth),
      height: Math.max(Math.round(state.height), limits.minHeight),
      isMaximized: state.isMaximized,
    };
  }

  const primary = validAreas[0]!;
  if (!isFiniteNumber(state.x) || !isFiniteNumber(state.y)) {
    return {
      width: clampDimension(state.width, limits.minWidth, primary.width),
      height: clampDimension(state.height, limits.minHeight, primary.height),
      isMaximized: state.isMaximized,
    };
  }

  const savedRect: WindowBounds = {
    x: Math.round(state.x),
    y: Math.round(state.y),
    width: Math.max(Math.round(state.width), limits.minWidth),
    height: Math.max(Math.round(state.height), limits.minHeight),
  };

  let bestArea: WindowBounds | undefined;
  let bestOverlap = 0;
  for (const area of validAreas) {
    const overlap = intersectionArea(savedRect, area);
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      bestArea = area;
    }
  }

  if (bestArea === undefined) {
    const width = clampDimension(savedRect.width, limits.minWidth, primary.width);
    const height = clampDimension(savedRect.height, limits.minHeight, primary.height);
    return {
      x: Math.round(primary.x + (primary.width - width) / 2),
      y: Math.round(primary.y + (primary.height - height) / 2),
      width,
      height,
      isMaximized: state.isMaximized,
    };
  }

  const width = clampDimension(savedRect.width, limits.minWidth, bestArea.width);
  const height = clampDimension(savedRect.height, limits.minHeight, bestArea.height);
  const maxX = bestArea.x + bestArea.width - width;
  const maxY = bestArea.y + bestArea.height - height;
  return {
    x: clampPosition(savedRect.x, bestArea.x, maxX),
    y: clampPosition(savedRect.y, bestArea.y, maxY),
    width,
    height,
    isMaximized: state.isMaximized,
  };
}

/**
 * Reads `window-state.json` without following symlinks and rejects non-regular or oversized files.
 * Missing, unreadable, or corrupt files fall back to default bounds so startup never fails.
 */
export async function readWindowState(
  filePath: string,
  limits: WindowGeometryLimits = DEFAULT_WINDOW_LIMITS,
): Promise<WindowState> {
  let handle;
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return defaultWindowState(limits);
    console.warn(`Could not read window state "${filePath}"; default window bounds are used:`, error);
    return defaultWindowState(limits);
  }

  let raw: string;
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      console.warn(`Window state "${filePath}" is not a regular file; default window bounds are used.`);
      return defaultWindowState(limits);
    }
    if (info.size > MAX_WINDOW_STATE_BYTES) {
      console.warn(`Window state "${filePath}" exceeds ${MAX_WINDOW_STATE_BYTES} bytes; default window bounds are used.`);
      return defaultWindowState(limits);
    }
    const buffer = Buffer.allocUnsafe(MAX_WINDOW_STATE_BYTES + 1);
    let totalRead = 0;
    while (totalRead < buffer.length) {
      const { bytesRead } = await handle.read(buffer, totalRead, buffer.length - totalRead, null);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }
    if (totalRead > MAX_WINDOW_STATE_BYTES) {
      console.warn(`Window state "${filePath}" exceeds ${MAX_WINDOW_STATE_BYTES} bytes; default window bounds are used.`);
      return defaultWindowState(limits);
    }
    raw = buffer.subarray(0, totalRead).toString("utf8");
  } catch (error) {
    console.warn(`Could not read window state "${filePath}"; default window bounds are used:`, error);
    return defaultWindowState(limits);
  } finally {
    await handle.close();
  }

  try {
    return parseWindowState(JSON.parse(raw), limits);
  } catch {
    console.warn(`Window state "${filePath}" is not valid JSON; default window bounds are used.`);
    return defaultWindowState(limits);
  }
}

/** Synchronous atomic write via a temp file in the same directory, used for both debounced and close saves. */
export function writeWindowStateSync(filePath: string, state: WindowState): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tempPath = path.join(dir, `.${path.basename(filePath)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tempPath, formatWindowState(state), { flag: "wx", mode: 0o644 });
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // Ignore cleanup failure; rethrow the original write error.
    }
    throw error;
  }
}

/**
 * Coordinates debounced move/resize/maximize saves and close-time persistence using the same
 * synchronous atomic writer so no in-flight async write can ever overwrite a newer close save.
 */
export class WindowStatePersister {
  private readonly filePath: string;
  private readonly debounceMs: number;
  private readonly onError: (context: string, error: unknown) => void;
  private lastNormalBounds: WindowBounds;
  private saveTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    filePath: string,
    initialNormalBounds: WindowBounds,
    options: { debounceMs?: number; onError?: (context: string, error: unknown) => void } = {},
  ) {
    this.filePath = filePath;
    this.lastNormalBounds = { ...initialNormalBounds };
    this.debounceMs = options.debounceMs ?? WINDOW_STATE_SAVE_DEBOUNCE_MS;
    this.onError = options.onError ?? ((context, error) => console.warn(`${context}:`, error));
  }

  /** Always reads getNormalBounds() on live windows (even when maximized) and records isMaximized separately. */
  capture(window: TrackedWindow): WindowState {
    if (!window.isDestroyed()) {
      const normal = window.getNormalBounds();
      if (isValidBounds(normal)) {
        this.lastNormalBounds = {
          x: Math.round(normal.x),
          y: Math.round(normal.y),
          width: Math.round(normal.width),
          height: Math.round(normal.height),
        };
      }
      return {
        ...this.lastNormalBounds,
        isMaximized: window.isMaximized(),
      };
    }
    return {
      ...this.lastNormalBounds,
      isMaximized: false,
    };
  }

  /** Debounces persistence on resize, move, maximize, and unmaximize events. */
  scheduleSave(window: TrackedWindow): void {
    this.cancelPendingSave();
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      if (window.isDestroyed()) return;
      try {
        writeWindowStateSync(this.filePath, this.capture(window));
      } catch (error) {
        this.onError("Saving window state failed", error);
      }
    }, this.debounceMs);
  }

  /** Cancels any pending debounced save and writes the authoritative final state synchronously. */
  flushOnClose(window: TrackedWindow): void {
    this.cancelPendingSave();
    try {
      writeWindowStateSync(this.filePath, this.capture(window));
    } catch (error) {
      this.onError("Saving window state on close failed", error);
    }
  }

  /** Cancels any pending debounced save when the window is disposed. */
  dispose(): void {
    this.cancelPendingSave();
  }

  private cancelPendingSave(): void {
    if (this.saveTimer !== undefined) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
  }
}

function formatWindowState(state: WindowState): string {
  const payload: WindowState = {
    ...(isFiniteNumber(state.x) && isFiniteNumber(state.y) ? { x: Math.round(state.x), y: Math.round(state.y) } : {}),
    width: Math.round(state.width),
    height: Math.round(state.height),
    isMaximized: state.isMaximized,
  };
  return JSON.stringify(payload, null, 2) + "\n";
}

function clampDimension(value: number, min: number, max: number): number {
  const roundedMax = Math.max(1, Math.floor(max));
  if (roundedMax <= min) return roundedMax;
  return Math.min(Math.max(Math.round(value), min), roundedMax);
}

function clampPosition(value: number, min: number, max: number): number {
  if (max <= min) return Math.round(min);
  return Math.min(Math.max(Math.round(value), Math.round(min)), Math.round(max));
}

function intersectionArea(a: WindowBounds, b: WindowBounds): number {
  const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return overlapX > 0 && overlapY > 0 ? overlapX * overlapY : 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPositiveFiniteNumber(value: unknown): value is number {
  return isFiniteNumber(value) && value > 0;
}

function isValidBounds(bounds: WindowBounds): boolean {
  return (
    isFiniteNumber(bounds.x) &&
    isFiniteNumber(bounds.y) &&
    isPositiveFiniteNumber(bounds.width) &&
    isPositiveFiniteNumber(bounds.height)
  );
}
