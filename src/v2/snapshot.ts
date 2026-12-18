// Project snapshots and atomic one-click undo for Deep Dive v2 Full Auto runs.

import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { BRIEFING_FILE } from "./briefing.ts";
import { renderDraftMarkdown } from "./draft-renderer.ts";
import { evaluateProject } from "./evaluator.ts";
import {
  assertValidId,
  isValidId,
  readOnDiskCheckHashes,
  readProject,
  resolveSafeProjectPath,
  sha256Text,
  withProjectLock,
} from "./store.ts";

const PROJECT_FILE = "project.json";
const CLAIMS_FILE = "claims.json";
const DRAFT_MD_FILE = "DRAFT.md";
const CHECKS_DIR = "checks";
const SNAPSHOTS_REL_DIR = "work/v2-snapshots";
const MAX_RETAINED_CONSUMED_SNAPSHOTS = 5;

export class SnapshotStaleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotStaleError";
  }
}

export interface FullAutoSnapshotRecord {
  snapshotId: string;
  runId: string;
  createdAt: string;
  claimsJson: string;
  projectJson: string;
  briefingJson?: string;
  existingCheckIds: string[];
  /** Set by finalizeFullAutoSnapshot once the Full Auto session finishes so later edits block undo. */
  finalized?: boolean;
  afterProjectHash?: string;
  afterClaimsHash?: string;
  sessionCreatedCheckIds?: string[];
  consumed?: boolean;
  consumedAt?: string;
}

export interface CreatedFullAutoSnapshot {
  snapshotId: string;
  snapshotPath: string;
}

export interface UndoFullAutoSnapshotResult {
  restoredChecksRemoved: string[];
}

export interface LatestUndoableSnapshot {
  snapshotId: string;
  createdAt: string;
  runId: string;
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

async function consumeAllOtherSnapshots(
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

async function doesDiskMatchFinalizedSnapshot(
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

/**
 * Captures an atomic pre-run snapshot of project.json, claims.json, optional briefing.json,
 * and existing checks/ directory names under `<projectDir>/work/v2-snapshots/<snapshotId>.json`.
 * Marks any older unconsumed snapshots consumed so undo never cascades across sessions.
 */
export async function createFullAutoSnapshot(
  projectDir: string,
  runId: string,
): Promise<CreatedFullAutoSnapshot> {
  if (typeof runId !== "string" || runId.trim().length === 0) {
    throw new Error("runId must be a non-empty string");
  }
  const safeRunId = runId.trim();

  return withProjectLock(projectDir, async () => {
    const [projectPath, claimsPath, briefingPath, snapshotsDir] = await Promise.all([
      resolveSafeProjectPath(projectDir, PROJECT_FILE, PROJECT_FILE),
      resolveSafeProjectPath(projectDir, CLAIMS_FILE, CLAIMS_FILE),
      resolveSafeProjectPath(projectDir, BRIEFING_FILE, BRIEFING_FILE),
      resolveSafeProjectPath(projectDir, SNAPSHOTS_REL_DIR, SNAPSHOTS_REL_DIR),
    ]);

    const [projectJson, claimsJson, briefingJson, existingCheckIds] = await Promise.all([
      readFile(projectPath, "utf8"),
      readFile(claimsPath, "utf8"),
      readFile(briefingPath, "utf8").catch((err: unknown) => {
        if (isErrnoWithCode(err, "ENOENT")) return undefined;
        throw err;
      }),
      listCheckEntryIds(projectDir),
    ]);

    const snapshotId = assertValidId(`snap-${randomBytes(6).toString("hex")}`, "snapshotId");
    const snapshotRel = `${SNAPSHOTS_REL_DIR}/${snapshotId}.json`;
    const snapshotPath = await resolveSafeProjectPath(projectDir, snapshotRel, "snapshotPath");
    await mkdir(snapshotsDir, { recursive: true });

    await consumeAllOtherSnapshots(projectDir, snapshotId);

    const record: FullAutoSnapshotRecord = {
      snapshotId,
      runId: safeRunId,
      createdAt: new Date().toISOString(),
      claimsJson,
      projectJson,
      ...(briefingJson !== undefined ? { briefingJson } : {}),
      existingCheckIds,
      consumed: false,
    };

    await writeTextAtomic(snapshotPath, `${JSON.stringify(record, null, 2)}\n`);
    return { snapshotId, snapshotPath };
  });
}

/**
 * Records the exact post-session state hashes and session-created check IDs once a Full Auto
 * session finishes, so undo is only offered while the draft has not been edited since that session.
 */
export async function finalizeFullAutoSnapshot(
  projectDir: string,
  snapshotId: string,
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
    const [afterProjectJson, afterClaimsJson, currentCheckIds] = await Promise.all([
      readFile(projectPath, "utf8"),
      readFile(claimsPath, "utf8"),
      listCheckEntryIds(projectDir),
    ]);

    const existingSet = new Set(record.existingCheckIds);
    const sessionCreatedCheckIds = currentCheckIds.filter((id) => !existingSet.has(id)).sort();

    const finalizedRecord: FullAutoSnapshotRecord = {
      ...record,
      finalized: true,
      afterProjectHash: sha256Text(afterProjectJson),
      afterClaimsHash: sha256Text(afterClaimsJson),
      sessionCreatedCheckIds,
    };
    await writeTextAtomic(snapshotPath, `${JSON.stringify(finalizedRecord, null, 2)}\n`);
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
  if (
    raw.sessionCreatedCheckIds !== undefined &&
    (!Array.isArray(raw.sessionCreatedCheckIds) ||
      raw.sessionCreatedCheckIds.some((id) => typeof id !== "string"))
  ) {
    throw new Error(`Snapshot "${expectedId}" has invalid sessionCreatedCheckIds`);
  }
  return {
    snapshotId,
    runId: raw.runId,
    createdAt: raw.createdAt,
    claimsJson: raw.claimsJson,
    projectJson: raw.projectJson,
    ...(raw.briefingJson !== undefined ? { briefingJson: raw.briefingJson } : {}),
    existingCheckIds: [...raw.existingCheckIds],
    ...(raw.finalized === true ? { finalized: true } : {}),
    ...(typeof raw.afterProjectHash === "string" ? { afterProjectHash: raw.afterProjectHash } : {}),
    ...(typeof raw.afterClaimsHash === "string" ? { afterClaimsHash: raw.afterClaimsHash } : {}),
    ...(Array.isArray(raw.sessionCreatedCheckIds)
      ? { sessionCreatedCheckIds: [...(raw.sessionCreatedCheckIds as string[])] }
      : {}),
    consumed: raw.consumed === true,
    ...(typeof raw.consumedAt === "string" ? { consumedAt: raw.consumedAt } : {}),
  };
}

/**
 * Atomically restores `project.json` and `claims.json` byte-for-byte from a snapshot,
 * removes check directories created after the snapshot, restores or clears `briefing.json`,
 * marks the snapshot consumed, and regenerates `DRAFT.md`.
 */
export async function undoFullAutoSnapshot(
  projectDir: string,
  snapshotId: string,
): Promise<UndoFullAutoSnapshotResult> {
  const safeSnapshotId = assertValidId(snapshotId, "snapshotId");

  return withProjectLock(projectDir, async () => {
    const snapshotRel = `${SNAPSHOTS_REL_DIR}/${safeSnapshotId}.json`;
    const snapshotPath = await resolveSafeProjectPath(projectDir, snapshotRel, "snapshotId");

    let rawText: string;
    try {
      rawText = await readFile(snapshotPath, "utf8");
    } catch (err) {
      if (isErrnoWithCode(err, "ENOENT")) {
        throw new Error(`Full Auto snapshot "${safeSnapshotId}" not found`);
      }
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new Error(`Full Auto snapshot "${safeSnapshotId}" contains invalid JSON`);
    }

    const record = parseSnapshotRecord(parsed, safeSnapshotId);
    if (record.consumed === true) {
      throw new Error(`Full Auto snapshot "${safeSnapshotId}" has already been undone`);
    }

    if (record.finalized !== true) {
      throw new SnapshotStaleError(
        "Cannot undo Full Auto because that session did not finish cleanly.",
      );
    }

    const stillMatches = await doesDiskMatchFinalizedSnapshot(projectDir, record);
    if (!stillMatches) {
      throw new SnapshotStaleError(
        "Cannot undo Full Auto because the draft has been modified since that Full Auto session ended.",
      );
    }

    const [projectPath, claimsPath, briefingPath, draftPath] = await Promise.all([
      resolveSafeProjectPath(projectDir, PROJECT_FILE, PROJECT_FILE),
      resolveSafeProjectPath(projectDir, CLAIMS_FILE, CLAIMS_FILE),
      resolveSafeProjectPath(projectDir, BRIEFING_FILE, BRIEFING_FILE),
      resolveSafeProjectPath(projectDir, DRAFT_MD_FILE, DRAFT_MD_FILE),
    ]);

    // Restore project.json and claims.json byte-for-byte via atomic temp+rename.
    await writeTextAtomic(projectPath, record.projectJson);
    await writeTextAtomic(claimsPath, record.claimsJson);

    // Remove only check directories explicitly recorded as created during the finalized Full Auto session.
    const existingSet = new Set(record.existingCheckIds);
    const currentCheckEntries = await listCheckEntryIds(projectDir);
    const removableSet = new Set(record.sessionCreatedCheckIds ?? []);
    const restoredChecksRemoved: string[] = [];
    for (const entryName of currentCheckEntries) {
      if (existingSet.has(entryName)) continue;
      if (!removableSet.has(entryName)) continue;
      const checkDirFull = await resolveSafeProjectPath(projectDir, `${CHECKS_DIR}/${entryName}`, `check("${entryName}")`);
      await rm(checkDirFull, { recursive: true, force: true });
      restoredChecksRemoved.push(entryName);
    }
    restoredChecksRemoved.sort();

    // Restore previous briefing.json if one existed before Full Auto; otherwise remove it.
    if (record.briefingJson !== undefined) {
      await writeTextAtomic(briefingPath, record.briefingJson);
    } else {
      await rm(briefingPath, { force: true });
    }

    // Mark this snapshot AND any older snapshots consumed so a second undo never cascades.
    const consumedRecord: FullAutoSnapshotRecord = {
      ...record,
      consumed: true,
      consumedAt: new Date().toISOString(),
    };
    await writeTextAtomic(snapshotPath, `${JSON.stringify(consumedRecord, null, 2)}\n`);
    await consumeAllOtherSnapshots(projectDir, safeSnapshotId);

    // Regenerate DRAFT.md from the restored project state.
    const restoredProject = await readProject(projectDir);
    const onDiskHashes = await readOnDiskCheckHashes(projectDir, restoredProject);
    const evaluated = evaluateProject(restoredProject, onDiskHashes);
    await writeTextAtomic(draftPath, renderDraftMarkdown(evaluated));

    return { restoredChecksRemoved };
  });
}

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

  const candidates: Array<{ record: FullAutoSnapshotRecord; mtimeMs: number }> = [];
  for (const name of entries) {
    if (!name.endsWith(".json") || name.startsWith(".")) continue;
    const expectedId = name.slice(0, -".json".length);
    if (!isValidId(expectedId)) continue;
    try {
      const fullPath = await resolveSafeProjectPath(projectDir, `${SNAPSHOTS_REL_DIR}/${name}`, "snapshotFile");
      const [info, rawText] = await Promise.all([stat(fullPath), readFile(fullPath, "utf8")]);
      if (!info.isFile()) continue;
      const parsed: unknown = JSON.parse(rawText);
      const record = parseSnapshotRecord(parsed, expectedId);
      if (record.consumed === true) continue;
      candidates.push({ record, mtimeMs: info.mtimeMs });
    } catch {
      // Ignore unreadable or corrupted snapshot files instead of crashing project loading.
    }
  }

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
  };
}
