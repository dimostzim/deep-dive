// Project snapshots and atomic one-click undo for Deep Dive v2 runs.

import { randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { BRIEFING_FILE } from "./briefing.ts";
import { renderDraftMarkdown } from "./draft-renderer.ts";
import { evaluateProject } from "./evaluator.ts";
import {
  assertSafeRelativePath,
  assertValidId,
  isValidId,
  readOnDiskCheckHashes,
  readProject,
  resolveSafeProjectPath,
  sha256File,
  sha256Text,
  withProjectLock,
} from "./store.ts";

const PROJECT_FILE = "project.json";
const CLAIMS_FILE = "claims.json";
const DRAFT_MD_FILE = "DRAFT.md";
const CHECKS_DIR = "checks";
const SOURCES_DIR = "sources";
const FETCHED_SUBDIR = "fetched";
const FETCHED_PREFIX = `${FETCHED_SUBDIR}/`;
const SNAPSHOTS_REL_DIR = "work/v2-snapshots";
const MAX_RETAINED_CONSUMED_SNAPSHOTS = 5;
const SNAPSHOT_IO_CONCURRENCY = 8;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const idx = nextIndex++;
        results[idx] = await fn(items[idx]!);
      }
    }),
  );
  return results;
}

export class SnapshotStaleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotStaleError";
  }
}

export interface FullAutoSnapshotRecord {
  snapshotId: string;
  runId: string;
  runKind?: string;
  createdAt: string;
  claimsJson: string;
  projectJson: string;
  briefingJson?: string;
  existingCheckIds: string[];
  existingFetchedFiles?: string[];
  /** Set by finalizeFullAutoSnapshot once the run finishes so later edits block undo. */
  finalized?: boolean;
  afterProjectHash?: string;
  afterClaimsHash?: string;
  sessionCreatedCheckIds?: string[];
  sessionCreatedCheckHashes?: Record<string, string>;
  /** Relative paths under sources/ (always starting with "fetched/") created during this run. */
  sessionFetchedFiles?: string[];
  sessionFetchedFileHashes?: Record<string, string>;
  consumed?: boolean;
  consumedAt?: string;
}

export type FullAutoSnapshot = FullAutoSnapshotRecord;

export interface RunDiskDelta {
  hasDiskDelta: boolean;
  consumed: boolean;
  createdCheckIds: string[];
  addedFetchedFiles: string[];
}

export type SnapshotDeltaRef = string | CreatedFullAutoSnapshot | FullAutoSnapshotRecord;

export interface CreateSnapshotOptions {
  runKind?: string;
}

export interface FinalizeSnapshotOptions {
  sessionFetchedFiles?: readonly string[];
}

export interface CreatedFullAutoSnapshot {
  snapshotId: string;
  snapshotPath: string;
}

export interface UndoFullAutoSnapshotOptions {
  /** Optional hooks used by tests to simulate mid-Undo failures cleanly. */
  onBeforeStageCheckRemoval?: (checkId: string) => void | Promise<void>;
  onBeforeStageFetchedRemoval?: (relPath: string) => void | Promise<void>;
  onBeforeRestoreBriefing?: () => void | Promise<void>;
  onBeforeConsumeSnapshot?: () => void | Promise<void>;
}

export interface UndoFullAutoSnapshotResult {
  restoredChecksRemoved: string[];
  restoredFetchedFilesRemoved: string[];
}

export interface LatestUndoableSnapshot {
  snapshotId: string;
  createdAt: string;
  runId: string;
  runKind?: string;
}

function isErrnoWithCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function writeTextAtomic(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, filePath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function listCheckEntryIds(projectDir: string): Promise<string[]> {
  const checksDir = await resolveSafeProjectPath(projectDir, CHECKS_DIR, CHECKS_DIR);
  let entries: string[];
  try {
    entries = await readdir(checksDir);
  } catch (err) {
    if (isErrnoWithCode(err, "ENOENT")) {
      return [];
    }
    throw err;
  }
  return entries.filter((name) => !name.startsWith(".")).sort();
}

function assertFetchedRelPath(relPath: unknown, label: string): string {
  const safe = assertSafeRelativePath(relPath, label);
  if (!safe.startsWith(FETCHED_PREFIX) || safe.length <= FETCHED_PREFIX.length) {
    throw new Error(`Invalid ${label}: "${safe}" must be a relative path inside "${FETCHED_PREFIX}"`);
  }
  return safe;
}

async function listFetchedFileRelPaths(projectDir: string): Promise<string[]> {
  const rootReal = await realpath(projectDir);
  const sourcesDir = path.join(rootReal, SOURCES_DIR);
  const sourcesStat = await lstat(sourcesDir).catch((err: unknown) => {
    if (isErrnoWithCode(err, "ENOENT")) return undefined;
    throw err;
  });
  if (!sourcesStat || sourcesStat.isSymbolicLink() || !sourcesStat.isDirectory()) {
    return [];
  }

  const fetchedDir = path.join(sourcesDir, FETCHED_SUBDIR);
  const fetchedStat = await lstat(fetchedDir).catch((err: unknown) => {
    if (isErrnoWithCode(err, "ENOENT")) return undefined;
    throw err;
  });
  if (!fetchedStat || fetchedStat.isSymbolicLink() || !fetchedStat.isDirectory()) {
    return [];
  }

  const results: string[] = [];
  async function walk(absDir: string, relPrefix: string): Promise<void> {
    const entries = await readdir(absDir);
    for (const name of entries) {
      if (name.startsWith(".")) continue;
      const absEntry = path.join(absDir, name);
      const entryStat = await lstat(absEntry).catch((err: unknown) => {
        if (isErrnoWithCode(err, "ENOENT")) return undefined;
        throw err;
      });
      if (!entryStat || entryStat.isSymbolicLink()) continue;
      const rel = `${relPrefix}/${name}`;
      if (entryStat.isDirectory()) {
        await walk(absEntry, rel);
      } else if (entryStat.isFile()) {
        results.push(rel);
      }
    }
  }

  await walk(fetchedDir, FETCHED_SUBDIR);
  return results.sort();
}

/**
 * Verifies that a sessionFetchedFiles entry resolves strictly inside `<projectDir>/sources/fetched/`
 * with zero symlinks along the path and points to a regular file (or returns null if already absent).
 */
async function resolveSafeFetchedFileForDeletion(projectDir: string, relPath: string): Promise<string | null> {
  const safeRel = assertFetchedRelPath(relPath, "sessionFetchedFiles entry");
  const rootReal = await realpath(projectDir);

  const sourcesDir = path.join(rootReal, SOURCES_DIR);
  const sourcesStat = await lstat(sourcesDir).catch((err: unknown) => {
    if (isErrnoWithCode(err, "ENOENT")) return undefined;
    throw err;
  });
  if (!sourcesStat) return null;
  if (sourcesStat.isSymbolicLink() || !sourcesStat.isDirectory()) {
    throw new Error(`Refusing to delete "${safeRel}": sources directory is not a real directory`);
  }

  const fetchedDir = path.join(sourcesDir, FETCHED_SUBDIR);
  const fetchedStat = await lstat(fetchedDir).catch((err: unknown) => {
    if (isErrnoWithCode(err, "ENOENT")) return undefined;
    throw err;
  });
  if (!fetchedStat) return null;
  if (fetchedStat.isSymbolicLink() || !fetchedStat.isDirectory()) {
    throw new Error(`Refusing to delete "${safeRel}": sources/fetched directory is not a real directory`);
  }

  const fetchedRootReal = await realpath(fetchedDir);
  if (!fetchedRootReal.startsWith(rootReal + path.sep)) {
    throw new Error(`Refusing to delete "${safeRel}": sources/fetched escapes project root`);
  }

  const segments = safeRel.slice(FETCHED_PREFIX.length).split("/");
  let current = fetchedRootReal;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    const next = path.resolve(current, segment);
    if (!next.startsWith(fetchedRootReal + path.sep)) {
      throw new Error(`Refusing to delete "${safeRel}": resolved path escapes sources/fetched`);
    }
    const entryStat = await lstat(next).catch((err: unknown) => {
      if (isErrnoWithCode(err, "ENOENT")) return undefined;
      throw err;
    });
    if (!entryStat) return null;
    if (entryStat.isSymbolicLink()) {
      throw new Error(`Refusing to delete "${safeRel}": symlinks are not allowed inside sources/fetched`);
    }
    const isLast = i === segments.length - 1;
    if (isLast) {
      if (!entryStat.isFile()) {
        throw new Error(`Refusing to delete "${safeRel}": target is not a regular file`);
      }
    } else if (!entryStat.isDirectory()) {
      return null;
    }
    current = next;
  }

  return current;
}

/**
 * Verifies via lstat (never following symlinks) that `<projectDir>/checks` and `<projectDir>/checks/<checkId>`
 * are real directories strictly inside `<projectDir>/checks/` (or returns null if already absent).
 */
async function resolveSafeCheckDirForDeletion(projectDir: string, checkId: string): Promise<string | null> {
  if (
    checkId.length === 0 ||
    checkId === "." ||
    checkId === ".." ||
    checkId.includes("/") ||
    checkId.includes("\\") ||
    checkId.includes("\0")
  ) {
    throw new Error(`Refusing to delete check "${checkId}": unsafe check directory name`);
  }
  const rootReal = await realpath(projectDir);
  const checksDir = path.join(rootReal, CHECKS_DIR);
  const checksStat = await lstat(checksDir).catch((err: unknown) => {
    if (isErrnoWithCode(err, "ENOENT")) return undefined;
    throw err;
  });
  if (!checksStat) return null;
  if (checksStat.isSymbolicLink() || !checksStat.isDirectory()) {
    throw new Error(`Refusing to delete check "${checkId}": checks directory is not a real directory`);
  }

  const targetPath = path.resolve(checksDir, checkId);
  if (!targetPath.startsWith(checksDir + path.sep)) {
    throw new Error(`Refusing to delete check "${checkId}": resolved path escapes checks/`);
  }
  const targetStat = await lstat(targetPath).catch((err: unknown) => {
    if (isErrnoWithCode(err, "ENOENT")) return undefined;
    throw err;
  });
  if (!targetStat) return null;
  if (targetStat.isSymbolicLink()) {
    throw new Error(`Refusing to delete check "${checkId}": symlinks are not allowed inside checks/`);
  }
  if (!targetStat.isDirectory()) {
    throw new Error(`Refusing to delete check "${checkId}": target is not a directory`);
  }
  return targetPath;
}

async function hashCheckDirForUndo(checkDirPath: string, checkId: string): Promise<string> {
  // Cryptographically fingerprint all regular entries recursively inside checks/<checkId>
  // (including check.json, script.py, params.json, out/*) and reject any symlink.
  const entries: Array<[string, string]> = [];
  async function walk(absDir: string, relPrefix: string): Promise<void> {
    const names = (await readdir(absDir)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) {
      const absEntry = path.join(absDir, name);
      const entryStat = await lstat(absEntry);
      const rel = relPrefix.length > 0 ? `${relPrefix}/${name}` : name;
      if (entryStat.isSymbolicLink()) {
        throw new Error(`Refusing to undo check "${checkId}": "${rel}" must not be a symlink inside checks/${checkId}`);
      }
      if (entryStat.isDirectory()) {
        entries.push([rel, "dir"]);
        await walk(absEntry, rel);
      } else if (entryStat.isFile()) {
        entries.push([rel, await sha256File(absEntry)]);
      } else {
        throw new Error(`Refusing to undo check "${checkId}": unsupported non-regular entry "${rel}"`);
      }
    }
  }
  await walk(checkDirPath, "");
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return `dir:${sha256Text(JSON.stringify(entries))}`;
}

/**
 * Inspects whether the project on disk has mutated relative to a pre-run snapshot
 * (comparing project.json, claims.json, checks/ entries, and sources/fetched/ files).
 */
export async function inspectRunDiskDelta(
  projectDir: string,
  snapshot: SnapshotDeltaRef,
): Promise<RunDiskDelta> {
  let record: FullAutoSnapshotRecord;
  if (typeof snapshot !== "string" && "projectJson" in snapshot && typeof snapshot.projectJson === "string") {
    record = snapshot;
  } else {
    const rawId = typeof snapshot === "string" ? snapshot : snapshot.snapshotId;
    const safeSnapshotId = assertValidId(rawId, "snapshotId");
    const snapshotRel = `${SNAPSHOTS_REL_DIR}/${safeSnapshotId}.json`;
    const snapshotPath = await resolveSafeProjectPath(projectDir, snapshotRel, "snapshotId");
    let rawText: string;
    try {
      rawText = await readFile(snapshotPath, "utf8");
    } catch (err) {
      if (isErrnoWithCode(err, "ENOENT")) {
        return { hasDiskDelta: false, consumed: true, createdCheckIds: [], addedFetchedFiles: [] };
      }
      throw err;
    }
    record = parseSnapshotRecord(JSON.parse(rawText), safeSnapshotId);
  }

  if (record.consumed === true) {
    return { hasDiskDelta: false, consumed: true, createdCheckIds: [], addedFetchedFiles: [] };
  }

  const [projectPath, claimsPath] = await Promise.all([
    resolveSafeProjectPath(projectDir, PROJECT_FILE, PROJECT_FILE),
    resolveSafeProjectPath(projectDir, CLAIMS_FILE, CLAIMS_FILE),
  ]);
  const [currentProjectJson, currentClaimsJson, currentCheckIds, currentFetchedFiles] = await Promise.all([
    readFile(projectPath, "utf8"),
    readFile(claimsPath, "utf8"),
    listCheckEntryIds(projectDir),
    listFetchedFileRelPaths(projectDir),
  ]);

  const existingCheckSet = new Set(record.existingCheckIds);
  const createdCheckIds = currentCheckIds.filter((id) => !existingCheckSet.has(id)).sort();
  const existingFetchedSet = new Set(record.existingFetchedFiles ?? []);
  const addedFetchedFiles = currentFetchedFiles.filter((rel) => !existingFetchedSet.has(rel)).sort();

  const projectChanged = sha256Text(currentProjectJson) !== sha256Text(record.projectJson);
  const claimsChanged = sha256Text(currentClaimsJson) !== sha256Text(record.claimsJson);
  const checksChanged = createdCheckIds.length > 0 || currentCheckIds.length !== existingCheckSet.size;
  const fetchedChanged = addedFetchedFiles.length > 0 || currentFetchedFiles.length !== existingFetchedSet.size;

  return {
    hasDiskDelta: projectChanged || claimsChanged || checksChanged || fetchedChanged,
    consumed: false,
    createdCheckIds,
    addedFetchedFiles,
  };
}

export async function consumeAllOtherSnapshots(
  projectDir: string,
  keepSnapshotId?: string,
): Promise<void> {
  const snapshotsDir = await resolveSafeProjectPath(projectDir, SNAPSHOTS_REL_DIR, SNAPSHOTS_REL_DIR);
  let entries: string[];
  try {
    entries = await readdir(snapshotsDir);
  } catch (err) {
    if (isErrnoWithCode(err, "ENOENT")) return;
    throw err;
  }

  const now = new Date().toISOString();
  const consumedFiles: Array<{ fullPath: string; createdAt: string; name: string }> = [];

  for (const name of entries) {
    if (!name.endsWith(".json") || name.startsWith(".")) continue;
    const expectedId = name.slice(0, -".json".length);
    if (!isValidId(expectedId) || expectedId === keepSnapshotId) continue;
    try {
      const fullPath = await resolveSafeProjectPath(projectDir, `${SNAPSHOTS_REL_DIR}/${name}`, "snapshotFile");
      const rawText = await readFile(fullPath, "utf8");
      const record = parseSnapshotRecord(JSON.parse(rawText), expectedId);
      if (record.consumed !== true) {
        const updated: FullAutoSnapshotRecord = {
          ...record,
          consumed: true,
          consumedAt: now,
        };
        await writeTextAtomic(fullPath, `${JSON.stringify(updated, null, 2)}\n`);
      }
      consumedFiles.push({ fullPath, createdAt: record.createdAt, name });
    } catch {
      // Ignore corrupt snapshot files during cleanup.
    }
  }

  // Prune older consumed snapshots so work/v2-snapshots does not grow unbounded.
  if (consumedFiles.length > MAX_RETAINED_CONSUMED_SNAPSHOTS) {
    consumedFiles.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.name.localeCompare(a.name));
    for (const stale of consumedFiles.slice(MAX_RETAINED_CONSUMED_SNAPSHOTS)) {
      await rm(stale.fullPath, { force: true }).catch(() => {});
    }
  }
}

async function verifyCoreDiskMatchesFinalizedSnapshot(
  projectDir: string,
  record: FullAutoSnapshotRecord,
): Promise<boolean> {
  if (record.finalized !== true) return false;
  if (record.afterProjectHash === undefined || record.afterClaimsHash === undefined) return false;
  try {
    const [projectPath, claimsPath] = await Promise.all([
      resolveSafeProjectPath(projectDir, PROJECT_FILE, PROJECT_FILE),
      resolveSafeProjectPath(projectDir, CLAIMS_FILE, CLAIMS_FILE),
    ]);
    const [currentProjectJson, currentClaimsJson, currentCheckIds] = await Promise.all([
      readFile(projectPath, "utf8"),
      readFile(claimsPath, "utf8"),
      listCheckEntryIds(projectDir),
    ]);
    if (sha256Text(currentProjectJson) !== record.afterProjectHash) return false;
    if (sha256Text(currentClaimsJson) !== record.afterClaimsHash) return false;

    const allowedChecks = new Set<string>([
      ...record.existingCheckIds,
      ...(record.sessionCreatedCheckIds ?? []),
    ]);
    for (const checkId of currentCheckIds) {
      if (!allowedChecks.has(checkId)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function doesDiskMatchFinalizedSnapshot(
  projectDir: string,
  record: FullAutoSnapshotRecord,
): Promise<boolean> {
  if (!(await verifyCoreDiskMatchesFinalizedSnapshot(projectDir, record))) {
    return false;
  }
  try {
    const existingCheckSet = new Set(record.existingCheckIds);
    const checksToVerify = (record.sessionCreatedCheckIds ?? []).filter((id) => !existingCheckSet.has(id));
    const existingFetchedSet = new Set(record.existingFetchedFiles ?? []);
    const fetchedToVerify = (record.sessionFetchedFiles ?? []).filter((rel) => !existingFetchedSet.has(rel));

    let matched = true;
    const tasks: Array<() => Promise<boolean>> = [
      ...checksToVerify.map((checkId) => async () => {
        if (!matched) return false;
        const dirPath = await resolveSafeCheckDirForDeletion(projectDir, checkId);
        const expectedHash =
          record.sessionCreatedCheckHashes !== undefined && Object.hasOwn(record.sessionCreatedCheckHashes, checkId)
            ? record.sessionCreatedCheckHashes[checkId]
            : undefined;
        if (dirPath === null) {
          return expectedHash === undefined;
        }
        if (expectedHash === undefined) return false;
        const currentHash = await hashCheckDirForUndo(dirPath, checkId);
        return currentHash === expectedHash;
      }),
      ...fetchedToVerify.map((relPath) => async () => {
        if (!matched) return false;
        const fullPath = await resolveSafeFetchedFileForDeletion(projectDir, relPath);
        const expectedHash =
          record.sessionFetchedFileHashes !== undefined && Object.hasOwn(record.sessionFetchedFileHashes, relPath)
            ? record.sessionFetchedFileHashes[relPath]
            : undefined;
        if (fullPath === null) {
          return expectedHash === undefined;
        }
        if (expectedHash === undefined) return false;
        return (await sha256File(fullPath)) === expectedHash;
      }),
    ];

    await mapWithConcurrency(tasks, SNAPSHOT_IO_CONCURRENCY, async (runTask) => {
      if (!matched) return;
      const ok = await runTask();
      if (!ok) matched = false;
    });
    return matched;
  } catch {
    return false;
  }
}

/**
 * Captures an atomic pre-run snapshot of project.json, claims.json, optional briefing.json,
 * and existing checks/ and sources/fetched/ entries under `<projectDir>/work/v2-snapshots/<snapshotId>.json`.
 * Older undoable snapshots are NOT consumed until `finalizeFullAutoSnapshot` succeeds.
 */
export async function createFullAutoSnapshot(
  projectDir: string,
  runId: string,
  options?: CreateSnapshotOptions,
): Promise<CreatedFullAutoSnapshot> {
  if (typeof runId !== "string" || runId.trim().length === 0) {
    throw new Error("runId must be a non-empty string");
  }
  const safeRunId = runId.trim();
  const safeRunKind =
    typeof options?.runKind === "string" && options.runKind.trim().length > 0 ? options.runKind.trim() : undefined;

  return withProjectLock(projectDir, async () => {
    const [projectPath, claimsPath, briefingPath, snapshotsDir] = await Promise.all([
      resolveSafeProjectPath(projectDir, PROJECT_FILE, PROJECT_FILE),
      resolveSafeProjectPath(projectDir, CLAIMS_FILE, CLAIMS_FILE),
      resolveSafeProjectPath(projectDir, BRIEFING_FILE, BRIEFING_FILE),
      resolveSafeProjectPath(projectDir, SNAPSHOTS_REL_DIR, SNAPSHOTS_REL_DIR),
    ]);

    const [projectJson, claimsJson, briefingJson, existingCheckIds, existingFetchedFiles] = await Promise.all([
      readFile(projectPath, "utf8"),
      readFile(claimsPath, "utf8"),
      readFile(briefingPath, "utf8").catch((err: unknown) => {
        if (isErrnoWithCode(err, "ENOENT")) return undefined;
        throw err;
      }),
      listCheckEntryIds(projectDir),
      listFetchedFileRelPaths(projectDir),
    ]);

    const snapshotId = assertValidId(`snap-${randomBytes(6).toString("hex")}`, "snapshotId");
    const snapshotRel = `${SNAPSHOTS_REL_DIR}/${snapshotId}.json`;
    const snapshotPath = await resolveSafeProjectPath(projectDir, snapshotRel, "snapshotPath");
    await mkdir(snapshotsDir, { recursive: true });

    const record: FullAutoSnapshotRecord = {
      snapshotId,
      runId: safeRunId,
      ...(safeRunKind !== undefined ? { runKind: safeRunKind } : {}),
      createdAt: new Date().toISOString(),
      claimsJson,
      projectJson,
      ...(briefingJson !== undefined ? { briefingJson } : {}),
      existingCheckIds,
      ...(existingFetchedFiles.length > 0 ? { existingFetchedFiles } : {}),
      consumed: false,
    };

    await writeTextAtomic(snapshotPath, `${JSON.stringify(record, null, 2)}\n`);
    return { snapshotId, snapshotPath };
  });
}

/**
 * Deletes only the specified unfinalized snapshot (e.g. after a failed launch or no-op run)
 * without consuming or modifying any previous finalized undo snapshot.
 */
export async function discardUnfinalizedSnapshot(
  projectDir: string,
  snapshotId: string,
): Promise<boolean> {
  const safeSnapshotId = assertValidId(snapshotId, "snapshotId");

  return withProjectLock(projectDir, async () => {
    const snapshotRel = `${SNAPSHOTS_REL_DIR}/${safeSnapshotId}.json`;
    const snapshotPath = await resolveSafeProjectPath(projectDir, snapshotRel, "snapshotId");
    let rawText: string;
    try {
      rawText = await readFile(snapshotPath, "utf8");
    } catch (err) {
      if (isErrnoWithCode(err, "ENOENT")) return false;
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      await rm(snapshotPath, { force: true });
      return true;
    }
    const record = parseSnapshotRecord(parsed, safeSnapshotId);
    if (record.finalized === true) {
      return false;
    }
    await rm(snapshotPath, { force: true });
    return true;
  });
}

/**
 * Records the exact post-session state hashes, session-created check IDs/hashes, and session-fetched
 * files/hashes once a run finishes, then consumes older snapshots so undo never cascades across sessions.
 */
export async function finalizeFullAutoSnapshot(
  projectDir: string,
  snapshotId: string,
  options?: FinalizeSnapshotOptions,
): Promise<void> {
  const safeSnapshotId = assertValidId(snapshotId, "snapshotId");

  return withProjectLock(projectDir, async () => {
    const snapshotRel = `${SNAPSHOTS_REL_DIR}/${safeSnapshotId}.json`;
    const snapshotPath = await resolveSafeProjectPath(projectDir, snapshotRel, "snapshotId");
    let rawText: string;
    try {
      rawText = await readFile(snapshotPath, "utf8");
    } catch (err) {
      if (isErrnoWithCode(err, "ENOENT")) return;
      throw err;
    }

    const record = parseSnapshotRecord(JSON.parse(rawText), safeSnapshotId);
    if (record.consumed === true) return;

    const [projectPath, claimsPath] = await Promise.all([
      resolveSafeProjectPath(projectDir, PROJECT_FILE, PROJECT_FILE),
      resolveSafeProjectPath(projectDir, CLAIMS_FILE, CLAIMS_FILE),
    ]);
    const [afterProjectJson, afterClaimsJson, currentCheckIds, currentFetchedFiles] = await Promise.all([
      readFile(projectPath, "utf8"),
      readFile(claimsPath, "utf8"),
      listCheckEntryIds(projectDir),
      options?.sessionFetchedFiles !== undefined ? Promise.resolve(undefined) : listFetchedFileRelPaths(projectDir),
    ]);

    const existingSet = new Set(record.existingCheckIds);
    const sessionCreatedCheckIds = currentCheckIds.filter((id) => !existingSet.has(id)).sort();

    const existingFetchedSet = new Set(record.existingFetchedFiles ?? []);
    let sessionFetchedFiles: string[];
    if (options?.sessionFetchedFiles !== undefined) {
      const seen = new Set<string>();
      sessionFetchedFiles = [];
      for (const rel of options.sessionFetchedFiles) {
        const safeRel = assertFetchedRelPath(rel, "sessionFetchedFiles entry");
        if (existingFetchedSet.has(safeRel) || seen.has(safeRel)) continue;
        seen.add(safeRel);
        sessionFetchedFiles.push(safeRel);
      }
      sessionFetchedFiles.sort();
    } else {
      sessionFetchedFiles = (currentFetchedFiles ?? []).filter((rel) => !existingFetchedSet.has(rel)).sort();
    }

    const sessionCreatedCheckHashes: Record<string, string> = {};
    for (const checkId of sessionCreatedCheckIds) {
      const checkDir = await resolveSafeCheckDirForDeletion(projectDir, checkId);
      if (checkDir !== null) {
        sessionCreatedCheckHashes[checkId] = await hashCheckDirForUndo(checkDir, checkId);
      }
    }

    const sessionFetchedFileHashes: Record<string, string> = {};
    for (const relPath of sessionFetchedFiles) {
      const fullPath = await resolveSafeFetchedFileForDeletion(projectDir, relPath);
      if (fullPath !== null) {
        sessionFetchedFileHashes[relPath] = await sha256File(fullPath);
      }
    }

    const finalizedRecord: FullAutoSnapshotRecord = {
      ...record,
      finalized: true,
      afterProjectHash: sha256Text(afterProjectJson),
      afterClaimsHash: sha256Text(afterClaimsJson),
      sessionCreatedCheckIds,
      ...(Object.keys(sessionCreatedCheckHashes).length > 0 ? { sessionCreatedCheckHashes } : {}),
      ...(sessionFetchedFiles.length > 0 ? { sessionFetchedFiles } : {}),
      ...(Object.keys(sessionFetchedFileHashes).length > 0 ? { sessionFetchedFileHashes } : {}),
    };
    await writeTextAtomic(snapshotPath, `${JSON.stringify(finalizedRecord, null, 2)}\n`);
    await consumeAllOtherSnapshots(projectDir, safeSnapshotId);
  });
}

function parseSnapshotRecord(raw: unknown, expectedId: string): FullAutoSnapshotRecord {
  if (!isPlainObject(raw)) {
    throw new Error(`Snapshot "${expectedId}" is corrupted (expected JSON object)`);
  }
  const snapshotId = assertValidId(raw.snapshotId, "snapshot.snapshotId");
  if (snapshotId !== expectedId) {
    throw new Error(`Snapshot ID mismatch: expected "${expectedId}", got "${snapshotId}"`);
  }
  if (typeof raw.runId !== "string" || raw.runId.trim().length === 0) {
    throw new Error(`Snapshot "${expectedId}" has invalid runId`);
  }
  if (typeof raw.createdAt !== "string" || raw.createdAt.trim().length === 0) {
    throw new Error(`Snapshot "${expectedId}" has invalid createdAt`);
  }
  if (typeof raw.claimsJson !== "string") {
    throw new Error(`Snapshot "${expectedId}" is missing claimsJson`);
  }
  if (typeof raw.projectJson !== "string") {
    throw new Error(`Snapshot "${expectedId}" is missing projectJson`);
  }
  if (!Array.isArray(raw.existingCheckIds) || raw.existingCheckIds.some((id) => typeof id !== "string")) {
    throw new Error(`Snapshot "${expectedId}" has invalid existingCheckIds`);
  }
  if (raw.briefingJson !== undefined && typeof raw.briefingJson !== "string") {
    throw new Error(`Snapshot "${expectedId}" has invalid briefingJson`);
  }
  if (raw.consumed !== undefined && typeof raw.consumed !== "boolean") {
    throw new Error(`Snapshot "${expectedId}" has invalid consumed flag`);
  }
  if (raw.finalized !== undefined && typeof raw.finalized !== "boolean") {
    throw new Error(`Snapshot "${expectedId}" has invalid finalized flag`);
  }
  if (raw.afterProjectHash !== undefined && typeof raw.afterProjectHash !== "string") {
    throw new Error(`Snapshot "${expectedId}" has invalid afterProjectHash`);
  }
  if (raw.afterClaimsHash !== undefined && typeof raw.afterClaimsHash !== "string") {
    throw new Error(`Snapshot "${expectedId}" has invalid afterClaimsHash`);
  }
  if (raw.runKind !== undefined && typeof raw.runKind !== "string") {
    throw new Error(`Snapshot "${expectedId}" has invalid runKind`);
  }
  if (
    raw.existingFetchedFiles !== undefined &&
    (!Array.isArray(raw.existingFetchedFiles) ||
      raw.existingFetchedFiles.some((item) => typeof item !== "string"))
  ) {
    throw new Error(`Snapshot "${expectedId}" has invalid existingFetchedFiles`);
  }
  if (
    raw.sessionCreatedCheckIds !== undefined &&
    (!Array.isArray(raw.sessionCreatedCheckIds) ||
      raw.sessionCreatedCheckIds.some((id) => typeof id !== "string"))
  ) {
    throw new Error(`Snapshot "${expectedId}" has invalid sessionCreatedCheckIds`);
  }
  if (
    raw.sessionFetchedFiles !== undefined &&
    (!Array.isArray(raw.sessionFetchedFiles) ||
      raw.sessionFetchedFiles.some((item) => typeof item !== "string"))
  ) {
    throw new Error(`Snapshot "${expectedId}" has invalid sessionFetchedFiles`);
  }
  const parseHashMap = (value: unknown, fieldName: string): Record<string, string> | undefined => {
    if (value === undefined) return undefined;
    if (!isPlainObject(value)) {
      throw new Error(`Snapshot "${expectedId}" has invalid ${fieldName}`);
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(value)) {
      if (typeof v !== "string" || v.length === 0) {
        throw new Error(`Snapshot "${expectedId}" has invalid ${fieldName}["${k}"]`);
      }
      out[k] = v;
    }
    return out;
  };
  const sessionCreatedCheckHashes = parseHashMap(raw.sessionCreatedCheckHashes, "sessionCreatedCheckHashes");
  const sessionFetchedFileHashes = parseHashMap(raw.sessionFetchedFileHashes, "sessionFetchedFileHashes");
  return {
    snapshotId,
    runId: raw.runId,
    ...(typeof raw.runKind === "string" && raw.runKind.trim().length > 0 ? { runKind: raw.runKind } : {}),
    createdAt: raw.createdAt,
    claimsJson: raw.claimsJson,
    projectJson: raw.projectJson,
    ...(raw.briefingJson !== undefined ? { briefingJson: raw.briefingJson } : {}),
    existingCheckIds: [...raw.existingCheckIds],
    ...(Array.isArray(raw.existingFetchedFiles)
      ? { existingFetchedFiles: [...(raw.existingFetchedFiles as string[])] }
      : {}),
    ...(raw.finalized === true ? { finalized: true } : {}),
    ...(typeof raw.afterProjectHash === "string" ? { afterProjectHash: raw.afterProjectHash } : {}),
    ...(typeof raw.afterClaimsHash === "string" ? { afterClaimsHash: raw.afterClaimsHash } : {}),
    ...(Array.isArray(raw.sessionCreatedCheckIds)
      ? { sessionCreatedCheckIds: [...(raw.sessionCreatedCheckIds as string[])] }
      : {}),
    ...(sessionCreatedCheckHashes !== undefined ? { sessionCreatedCheckHashes } : {}),
    ...(Array.isArray(raw.sessionFetchedFiles)
      ? { sessionFetchedFiles: [...(raw.sessionFetchedFiles as string[])] }
      : {}),
    ...(sessionFetchedFileHashes !== undefined ? { sessionFetchedFileHashes } : {}),
    consumed: raw.consumed === true,
    ...(typeof raw.consumedAt === "string" ? { consumedAt: raw.consumedAt } : {}),
  };
}

/**
 * Reversibly restores `project.json`, `claims.json`, and `briefing.json` from a snapshot,
 * stages created check directories and newly fetched files into a temporary rollback folder
 * before permanently purging them, consumes the snapshot only after all steps succeed, and
 * regenerates only app-owned `DRAFT.md` (never creating `DRAFT.html`). If any step fails,
 * every staged move and core JSON edit is rolled back and the snapshot remains intact.
 */
export async function undoFullAutoSnapshot(
  projectDir: string,
  snapshotId: string,
  options?: UndoFullAutoSnapshotOptions,
): Promise<UndoFullAutoSnapshotResult> {
  const safeSnapshotId = assertValidId(snapshotId, "snapshotId");

  return withProjectLock(projectDir, async () => {
    const snapshotRel = `${SNAPSHOTS_REL_DIR}/${safeSnapshotId}.json`;
    const snapshotPath = await resolveSafeProjectPath(projectDir, snapshotRel, "snapshotId");
    const snapshotsDir = path.dirname(snapshotPath);

    let rawText: string;
    try {
      rawText = await readFile(snapshotPath, "utf8");
    } catch (err) {
      if (isErrnoWithCode(err, "ENOENT")) {
        throw new Error(`Last run snapshot "${safeSnapshotId}" not found`);
      }
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new Error(`Last run snapshot "${safeSnapshotId}" contains invalid JSON`);
    }

    const record = parseSnapshotRecord(parsed, safeSnapshotId);
    if (record.consumed === true) {
      throw new Error(`Last run snapshot "${safeSnapshotId}" has already been undone`);
    }

    if (record.finalized !== true) {
      throw new SnapshotStaleError(
        "Cannot undo last run because that session did not finish cleanly.",
      );
    }

    const coreMatches = await verifyCoreDiskMatchesFinalizedSnapshot(projectDir, record);
    if (!coreMatches) {
      throw new SnapshotStaleError(
        "Cannot undo last run because the draft has been modified since the last run ended.",
      );
    }

    // Validate EVERY check directory and fetched file target BEFORE mutating any file on disk.
    const existingSet = new Set(record.existingCheckIds);
    const verifiedChecksToDelete: Array<{ checkId: string; fullPath: string }> = [];
    for (const checkId of record.sessionCreatedCheckIds ?? []) {
      if (existingSet.has(checkId)) continue;
      const checkDirFull = await resolveSafeCheckDirForDeletion(projectDir, checkId);
      const expectedCheckHash =
        record.sessionCreatedCheckHashes !== undefined && Object.hasOwn(record.sessionCreatedCheckHashes, checkId)
          ? record.sessionCreatedCheckHashes[checkId]
          : undefined;
      if (checkDirFull === null) {
        if (expectedCheckHash !== undefined) {
          throw new SnapshotStaleError(
            `Cannot undo last run because check "${checkId}" was modified or removed since the last run ended.`,
          );
        }
        continue;
      }
      if (expectedCheckHash === undefined) {
        throw new SnapshotStaleError(
          `Cannot undo last run because check "${checkId}" lacks a verified pre-undo hash.`,
        );
      }
      const currentCheckHash = await hashCheckDirForUndo(checkDirFull, checkId);
      if (currentCheckHash !== expectedCheckHash) {
        throw new SnapshotStaleError(
          `Cannot undo last run because check "${checkId}" was modified since the last run ended.`,
        );
      }
      verifiedChecksToDelete.push({ checkId, fullPath: checkDirFull });
    }

    const existingFetchedSet = new Set(record.existingFetchedFiles ?? []);
    const verifiedFetchedToDelete: Array<{ relPath: string; fullPath: string }> = [];
    for (const relPath of record.sessionFetchedFiles ?? []) {
      if (existingFetchedSet.has(relPath)) continue;
      const fullPath = await resolveSafeFetchedFileForDeletion(projectDir, relPath);
      const expectedFileHash =
        record.sessionFetchedFileHashes !== undefined && Object.hasOwn(record.sessionFetchedFileHashes, relPath)
          ? record.sessionFetchedFileHashes[relPath]
          : undefined;
      if (fullPath === null) {
        if (expectedFileHash !== undefined) {
          throw new SnapshotStaleError(
            `Cannot undo last run because fetched file "${relPath}" was modified or removed since the last run ended.`,
          );
        }
        continue;
      }
      if (expectedFileHash === undefined) {
        throw new SnapshotStaleError(
          `Cannot undo last run because fetched file "${relPath}" lacks a verified pre-undo hash.`,
        );
      }
      const currentFileHash = await sha256File(fullPath);
      if (currentFileHash !== expectedFileHash) {
        throw new SnapshotStaleError(
          `Cannot undo last run because fetched file "${relPath}" was modified since the last run ended.`,
        );
      }
      verifiedFetchedToDelete.push({ relPath, fullPath });
    }

    const [projectPath, claimsPath, briefingPath, draftPath] = await Promise.all([
      resolveSafeProjectPath(projectDir, PROJECT_FILE, PROJECT_FILE),
      resolveSafeProjectPath(projectDir, CLAIMS_FILE, CLAIMS_FILE),
      resolveSafeProjectPath(projectDir, BRIEFING_FILE, BRIEFING_FILE),
      resolveSafeProjectPath(projectDir, DRAFT_MD_FILE, DRAFT_MD_FILE),
    ]);

    // Capture pre-Undo backups of core JSON files BEFORE any filesystem mutation.
    const [prevProjectJson, prevClaimsJson, prevBriefingJson] = await Promise.all([
      readFile(projectPath, "utf8"),
      readFile(claimsPath, "utf8"),
      readFile(briefingPath, "utf8").catch((err: unknown) => {
        if (isErrnoWithCode(err, "ENOENT")) return undefined;
        throw err;
      }),
    ]);

    const rollbackDir = path.join(
      snapshotsDir,
      `.undo-staging-${safeSnapshotId}-${process.pid}-${randomBytes(6).toString("hex")}`,
    );
    const stagedChecksDir = path.join(rollbackDir, CHECKS_DIR);
    const stagedFetchedDir = path.join(rollbackDir, FETCHED_SUBDIR);
    await Promise.all([
      mkdir(stagedChecksDir, { recursive: true }),
      mkdir(stagedFetchedDir, { recursive: true }),
    ]);

    const movedChecks: Array<{ checkId: string; originalPath: string; stagedPath: string }> = [];
    const movedFetched: Array<{ relPath: string; originalPath: string; stagedPath: string }> = [];
    let wroteProject = false;
    let wroteClaims = false;
    let wroteBriefing = false;
    let wroteSnapshot = false;
    let restoredProject: Awaited<ReturnType<typeof readProject>>;

    try {
      // Stage created check folders into the rollback folder before any permanent deletion.
      for (const { checkId, fullPath } of verifiedChecksToDelete) {
        await options?.onBeforeStageCheckRemoval?.(checkId);
        const stagedPath = path.join(stagedChecksDir, checkId);
        await rename(fullPath, stagedPath);
        movedChecks.push({ checkId, originalPath: fullPath, stagedPath });
      }

      // Stage newly fetched files into the rollback folder before any permanent deletion.
      for (let i = 0; i < verifiedFetchedToDelete.length; i += 1) {
        const { relPath, fullPath } = verifiedFetchedToDelete[i]!;
        await options?.onBeforeStageFetchedRemoval?.(relPath);
        const stagedPath = path.join(stagedFetchedDir, `${i}-${path.basename(fullPath)}`);
        await rename(fullPath, stagedPath);
        movedFetched.push({ relPath, originalPath: fullPath, stagedPath });
      }

      // Restore project.json and claims.json byte-for-byte via atomic temp+rename.
      await writeTextAtomic(projectPath, record.projectJson);
      wroteProject = true;
      await writeTextAtomic(claimsPath, record.claimsJson);
      wroteClaims = true;

      // Restore previous briefing.json if one existed before the run; otherwise remove it.
      await options?.onBeforeRestoreBriefing?.();
      if (record.briefingJson !== undefined) {
        await writeTextAtomic(briefingPath, record.briefingJson);
      } else {
        await rm(briefingPath, { force: true });
      }
      wroteBriefing = true;

      // Verify restored core JSONs parse cleanly before consuming the snapshot.
      restoredProject = await readProject(projectDir);

      // Consume the snapshot ONLY AFTER every restore step has succeeded.
      await options?.onBeforeConsumeSnapshot?.();
      const consumedRecord: FullAutoSnapshotRecord = {
        ...record,
        consumed: true,
        consumedAt: new Date().toISOString(),
      };
      await writeTextAtomic(snapshotPath, `${JSON.stringify(consumedRecord, null, 2)}\n`);
      wroteSnapshot = true;
    } catch (undoErr) {
      // Roll back every mutation in reverse order and preserve the unconsumed snapshot so a second Undo succeeds.
      const formatErr = (err: unknown): string => (err instanceof Error ? err.message : String(err));
      const rollbackErrors: string[] = [];
      if (wroteSnapshot) {
        try {
          await writeTextAtomic(snapshotPath, rawText);
        } catch (err) {
          rollbackErrors.push(`restore snapshot "${safeSnapshotId}": ${formatErr(err)}`);
        }
      }
      if (wroteBriefing) {
        try {
          if (prevBriefingJson !== undefined) {
            await writeTextAtomic(briefingPath, prevBriefingJson);
          } else {
            await rm(briefingPath, { force: true });
          }
        } catch (err) {
          rollbackErrors.push(`restore ${BRIEFING_FILE}: ${formatErr(err)}`);
        }
      }
      if (wroteClaims) {
        try {
          await writeTextAtomic(claimsPath, prevClaimsJson);
        } catch (err) {
          rollbackErrors.push(`restore ${CLAIMS_FILE}: ${formatErr(err)}`);
        }
      }
      if (wroteProject) {
        try {
          await writeTextAtomic(projectPath, prevProjectJson);
        } catch (err) {
          rollbackErrors.push(`restore ${PROJECT_FILE}: ${formatErr(err)}`);
        }
      }
      let allRestored = true;
      for (const moved of [...movedFetched].reverse()) {
        try {
          await mkdir(path.dirname(moved.originalPath), { recursive: true });
          await rename(moved.stagedPath, moved.originalPath);
        } catch (err) {
          allRestored = false;
          rollbackErrors.push(`restore fetched file "${moved.relPath}": ${formatErr(err)}`);
        }
      }
      for (const moved of [...movedChecks].reverse()) {
        try {
          await mkdir(path.dirname(moved.originalPath), { recursive: true });
          await rename(moved.stagedPath, moved.originalPath);
        } catch (err) {
          allRestored = false;
          rollbackErrors.push(`restore check "${moved.checkId}": ${formatErr(err)}`);
        }
      }
      if (allRestored) {
        try {
          await rm(rollbackDir, { recursive: true, force: true });
        } catch (err) {
          rollbackErrors.push(`cleanup rollback dir "${rollbackDir}": ${formatErr(err)}`);
        }
      }
      if (rollbackErrors.length > 0) {
        const preservedNote = allRestored ? "" : ` (rollback staging preserved at ${rollbackDir})`;
        throw new Error(
          `${formatErr(undoErr)}; undo rollback also failed (${rollbackErrors.join("; ")})${preservedNote}`,
          { cause: undoErr },
        );
      }
      throw undoErr;
    }

    // Permanently purge staged removals and consume older snapshots only after the transaction committed.
    try {
      await rm(rollbackDir, { recursive: true, force: true });
    } catch (err) {
      console.warn(`[v2/snapshot] Failed to remove rollback staging directory "${rollbackDir}" after undo:`, err);
    }
    try {
      await consumeAllOtherSnapshots(projectDir, safeSnapshotId);
    } catch (err) {
      console.warn("[v2/snapshot] Failed to consume older snapshots after undo:", err);
    }

    // Regenerate only app-owned DRAFT.md (never create DRAFT.html) best-effort after commit.
    try {
      const onDiskHashes = await readOnDiskCheckHashes(projectDir, restoredProject);
      const evaluated = evaluateProject(restoredProject, onDiskHashes);
      await writeTextAtomic(draftPath, renderDraftMarkdown(evaluated));
    } catch (err) {
      console.warn("[v2/snapshot] Failed to regenerate derived DRAFT.md after undo:", err);
    }

    const restoredChecksRemoved = movedChecks.map((m) => m.checkId).sort();
    const restoredFetchedFilesRemoved = movedFetched.map((m) => m.relPath).sort();
    return { restoredChecksRemoved, restoredFetchedFilesRemoved };
  });
}

export const createRunSnapshot = createFullAutoSnapshot;
export const finalizeRunSnapshot = finalizeFullAutoSnapshot;
export const undoRunSnapshot = undoFullAutoSnapshot;

/**
 * Scans `<projectDir>/work/v2-snapshots/*.json` and returns the newest unconsumed snapshot,
 * or `undefined` when none exist.
 */
export async function getLatestUndoableSnapshot(
  projectDir: string,
): Promise<LatestUndoableSnapshot | undefined> {
  let snapshotsDir: string;
  try {
    snapshotsDir = await resolveSafeProjectPath(projectDir, SNAPSHOTS_REL_DIR, SNAPSHOTS_REL_DIR);
  } catch {
    return undefined;
  }

  let entries: string[];
  try {
    entries = await readdir(snapshotsDir);
  } catch (err) {
    if (isErrnoWithCode(err, "ENOENT")) {
      return undefined;
    }
    throw err;
  }

  const validEntries = entries
    .filter((name) => name.endsWith(".json") && !name.startsWith("."))
    .map((name) => ({ name, expectedId: name.slice(0, -".json".length) }))
    .filter(({ expectedId }) => isValidId(expectedId));

  const readResults = await mapWithConcurrency(
    validEntries,
    SNAPSHOT_IO_CONCURRENCY,
    async ({ name, expectedId }): Promise<{ record: FullAutoSnapshotRecord; mtimeMs: number } | undefined> => {
      try {
        const fullPath = await resolveSafeProjectPath(projectDir, `${SNAPSHOTS_REL_DIR}/${name}`, "snapshotFile");
        const [info, rawText] = await Promise.all([stat(fullPath), readFile(fullPath, "utf8")]);
        if (!info.isFile()) return undefined;
        const parsed: unknown = JSON.parse(rawText);
        const record = parseSnapshotRecord(parsed, expectedId);
        if (record.consumed === true) return undefined;
        return { record, mtimeMs: info.mtimeMs };
      } catch {
        // Ignore unreadable or corrupted snapshot files instead of crashing project loading.
        return undefined;
      }
    },
  );
  const candidates = readResults.filter(
    (entry): entry is { record: FullAutoSnapshotRecord; mtimeMs: number } => entry !== undefined,
  );

  if (candidates.length === 0) {
    return undefined;
  }

  candidates.sort((a, b) => {
    const timeCmp = b.record.createdAt.localeCompare(a.record.createdAt);
    if (timeCmp !== 0) return timeCmp;
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return b.record.snapshotId.localeCompare(a.record.snapshotId);
  });

  const newest = candidates[0]!.record;
  if (newest.finalized !== true) {
    return undefined;
  }
  const stillMatches = await doesDiskMatchFinalizedSnapshot(projectDir, newest);
  if (!stillMatches) {
    return undefined;
  }

  return {
    snapshotId: newest.snapshotId,
    createdAt: newest.createdAt,
    runId: newest.runId,
    ...(newest.runKind !== undefined ? { runKind: newest.runKind } : {}),
  };
}
