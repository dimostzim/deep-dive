// Validates export destination directories, refusing relative paths, symlinks, and app/project folders.

import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

const MACOS_ROOT_SYMLINK_SEGMENTS = new Set(["var", "tmp", "etc"]);

export class InvalidExportRequest extends Error {}

export interface VerifiedExportDestination {
  realDest: string;
  dev: number;
  ino: number;
}

export async function validateExportDestinationFolder(
  rawDestination: string,
  forbiddenFolders: readonly string[],
): Promise<VerifiedExportDestination> {
  const trimmed = rawDestination.trim();
  if (trimmed === "" || trimmed.includes("\0")) {
    throw new InvalidExportRequest("Choose an absolute destination folder path.");
  }
  if (!path.isAbsolute(trimmed)) {
    throw new InvalidExportRequest("The destination folder must be an absolute path.");
  }
  const rawSegments = trimmed.split(/[\\/]/);
  if (rawSegments.includes("..")) {
    throw new InvalidExportRequest("The destination folder path cannot contain '..' segments.");
  }

  const normalized = path.resolve(trimmed);
  const { root } = path.parse(normalized);
  const relativeFromRoot = normalized.slice(root.length);
  const segments = relativeFromRoot === "" ? [] : relativeFromRoot.split(path.sep).filter((segment) => segment !== "");

  let current = root;
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index]!;
    const next = path.join(current, segment);
    const stats = await lstat(next).catch((error: unknown) => {
      if (hasErrorCode(error, "ENOENT", "ENOTDIR")) return undefined;
      throw error;
    });
    if (stats === undefined) {
      throw new InvalidExportRequest("The destination folder does not exist.");
    }
    if (stats.isSymbolicLink()) {
      const isMacOsRootLink =
        process.platform === "darwin" &&
        index === 0 &&
        MACOS_ROOT_SYMLINK_SEGMENTS.has(segment) &&
        (await realpath(next).catch(() => undefined)) === `/private/${segment}`;
      if (!isMacOsRootLink) {
        throw new InvalidExportRequest("The destination folder cannot be or pass through a symbolic link.");
      }
      current = `/private/${segment}`;
      continue;
    }
    if (!stats.isDirectory()) {
      throw new InvalidExportRequest("The destination path must be an existing directory.");
    }
    current = next;
  }

  const realDest = await realpath(normalized).catch(() => {
    throw new InvalidExportRequest("The destination folder could not be resolved.");
  });
  const finalStats = await lstat(realDest).catch(() => undefined);
  if (finalStats === undefined || finalStats.isSymbolicLink() || !finalStats.isDirectory()) {
    throw new InvalidExportRequest("The destination path must be an existing directory.");
  }

  const forbiddenInodes = new Set<string>();
  for (const forbidden of forbiddenFolders) {
    const realForbidden = await realpath(forbidden).catch(() => path.resolve(forbidden));
    if (isSameOrInside(realDest, realForbidden)) {
      throw new InvalidExportRequest(
        "The destination folder cannot be inside the projects folder or the Deep Dive app data folder.",
      );
    }
    const fStats = await lstat(realForbidden).catch(() => undefined);
    if (fStats !== undefined) {
      forbiddenInodes.add(`${fStats.dev}:${fStats.ino}`);
    }
  }
  // Compare (dev, ino) along every ancestor of realDest so firmlink/alias spellings
  // such as macOS `/System/Volumes/Data/...` cannot bypass the forbidden-folder check.
  if (forbiddenInodes.size > 0) {
    let cursor = realDest;
    for (;;) {
      const cStats = await lstat(cursor).catch(() => undefined);
      if (cStats !== undefined && forbiddenInodes.has(`${cStats.dev}:${cStats.ino}`)) {
        throw new InvalidExportRequest(
          "The destination folder cannot be inside the projects folder or the Deep Dive app data folder.",
        );
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  }
  return { realDest, dev: finalStats.dev, ino: finalStats.ino };
}

function isSameOrInside(candidate: string, parent: string): boolean {
  const rel = path.relative(parent, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function hasErrorCode(error: unknown, ...codes: string[]): boolean {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" && codes.includes(error.code);
}
