// Safe local file and folder helpers shared by settings and Python environment setup.

import { lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const APP_TEMPORARY_EXTENSION = ".app-tmp";

/**
 * Writes the file whole under the app's own temporary name and then renames it into place, so that no read
 * and no interrupted write meets half a file. A link at the file's name or at the temporary name is removed
 * or replaced, never followed.
 */
export async function writeFileWhole(filePath: string, text: string, mode = 0o644): Promise<void> {
  const temporaryPath = filePath + APP_TEMPORARY_EXTENSION;
  await rm(temporaryPath, { force: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ERR_FS_EISDIR") {
      throw new Error(`"${temporaryPath}" is a folder in the place of a file the app writes, so "${filePath}" is not written.`);
    }
    throw error;
  });
  await writeFile(temporaryPath, text, { flag: "wx", mode });
  await rename(temporaryPath, filePath);
}

export class NotARealFolder extends Error {}

/**
 * Makes the folder `name` in `parentFolder` unless it exists, and returns its path. Throws NotARealFolder
 * when something else than a folder, such as a symlink or a file, has that name.
 */
export async function makeRealFolder(parentFolder: string, name: string): Promise<string> {
  const folder = path.join(parentFolder, name);
  await mkdir(folder).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  if (!(await lstat(folder)).isDirectory()) {
    throw new NotARealFolder(`"${folder}" is not a folder but a link or a file, so it is not used.`);
  }
  return folder;
}
