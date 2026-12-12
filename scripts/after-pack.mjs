// Strips group/world write bits from unpacked Linux binaries before fpm builds the .deb
// (Electron's Linux zips can carry 0777 file modes that fpm would otherwise preserve verbatim),
// and puts the PDF tools into the macOS app for Apple Silicon before it is signed.

import { Arch } from "electron-builder";
import { chmod, lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { CARRIED_PDF_TOOLS_FOLDER } from "../src/server/pdf-tools.ts";
import { carryPdfTools } from "./carry-pdf-tools.ts";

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
  // The Intel build, which is not released, finds the PDF tools on the PATH.
  if (context.electronPlatformName === "darwin" && context.arch === Arch.arm64) {
    const resourcesFolder = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, "Contents", "Resources");
    await carryPdfTools(path.join(resourcesFolder, CARRIED_PDF_TOOLS_FOLDER));
  }
}
