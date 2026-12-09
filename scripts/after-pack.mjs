// Strips group/world write bits from unpacked Linux binaries before fpm builds the .deb
// (Electron's Linux zips can carry 0777 file modes that fpm would otherwise preserve verbatim).

import { chmod, lstat, readdir } from "node:fs/promises";
import path from "node:path";

async function removeSharedWriteAccess(targetPath) {
  const stats = await lstat(targetPath);
  if (stats.isSymbolicLink()) return;
  if (stats.mode & 0o022) {
    await chmod(targetPath, stats.mode & 0o7755);
  }
  if (!stats.isDirectory()) return;
  for (const entry of await readdir(targetPath)) {
    await removeSharedWriteAccess(path.join(targetPath, entry));
  }
}

export default async function afterPack(context) {
  if (context.electronPlatformName === "linux") {
    await removeSharedWriteAccess(context.appOutDir);
  }
}
