// The PDF tools of poppler: the agent program renders and crops pages of PDF sources and reads their text with them,
// and the card checker counts the pages of a PDF with them. The packaged macOS app carries its own and installs them
// into its data folder; otherwise they are found on the PATH.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { popplerInstallHint } from "./platform.ts";

export const PDF_TOOLS = ["pdftoppm", "pdfinfo", "pdftotext"];

/** The folder, in the resources of the packaged macOS app, that holds the PDF tools it carries, with the tools in its `bin` folder. */
export const CARRIED_PDF_TOOLS_FOLDER = "pdf-tools";

/** The folder, in the app's data folder, that holds the installed copy of the carried PDF tools, in a folder named by their digest. */
export const INSTALLED_PDF_TOOLS_FOLDER = "pdf-tools";

const INSTALLING_PREFIX = ".installing-";
/** The name of an installed copy: the first 16 hex digits of the digest of the carried files. */
const DIGEST_LENGTH = 16;
const INSTALLED_COPY_NAME = new RegExp(`^[0-9a-f]{${DIGEST_LENGTH}}$`);
/** An unfinished install older than this was left by an app that stopped; a newer one may belong to another running copy of the app. */
const STALE_INSTALL_MS = 10 * 60_000;

export class PdfToolsUnavailable extends Error {}

/** Page counts by PDF path, kept while the file's size and change time stay the same. */
const pageCounts = new Map<string, { size: number; mtimeMs: number; pages: number | undefined }>();

/** The installed copy of the carried PDF tools, once the app uses it; undefined while the PATH provides the tools. */
let installedPdfTools: { folder: string } | { error: string } | undefined;

interface CarriedFile {
  relativePath: string;
  mode: number;
  bytes: Buffer;
}

/**
 * Installs the PDF tools carried in `resourcesFolder` into `<dataFolder>/pdf-tools/<digest>`, unless a complete copy
 * is there, removes older copies, and puts the copy's `bin` folder first on the PATH, so that the app and the shell
 * commands of its runs use them ahead of any other poppler. The tools never run from inside the app: macOS marks
 * every file of an app downloaded with a browser, and a marked tool signed ad hoc is stopped or held on a prompt
 * when it runs; the app's own files may also be read-only. The copy is written from the files' bytes, so it carries
 * no mark, and the bytes are the same, so the tools' signatures still hold. Returns the copy's folder; on failure
 * the tools are reported as unavailable with the reason.
 */
export function prependPdfToolsToPath(folder: string): void {
  const binFolder = path.join(folder, "bin");
  const others = (process.env.PATH ?? "").split(path.delimiter).filter((entry) => entry !== "" && entry !== binFolder);
  process.env.PATH = [binFolder, ...others].join(path.delimiter);
}

export async function installCarriedPdfTools(
  resourcesFolder: string,
  dataFolder: string,
  options: { prependToPath?: boolean } = {},
): Promise<string | undefined> {
  const parentFolder = path.join(dataFolder, INSTALLED_PDF_TOOLS_FOLDER);
  try {
    const files = await readCarriedFiles(path.join(resourcesFolder, CARRIED_PDF_TOOLS_FOLDER));
    const folder = path.join(parentFolder, digestCarriedFiles(files));
    if (!(await isIntactCopy(folder, files))) await writeCopy(parentFolder, folder, files);
    await removeOtherCopies(parentFolder, folder);
    if (options.prependToPath !== false) {
      prependPdfToolsToPath(folder);
    }
    installedPdfTools = { folder };
    return folder;
  } catch (error) {
    installedPdfTools = { error: `Deep Dive could not set up its PDF tools in ${parentFolder}: ${(error as Error).message}` };
    console.warn(installedPdfTools.error);
    return undefined;
  }
}

/** The folder of the installed copy of the carried PDF tools, which runs read and run but never write; undefined without one. */
export function installedPdfToolsFolder(): string | undefined {
  return installedPdfTools !== undefined && "folder" in installedPdfTools ? installedPdfTools.folder : undefined;
}

async function readCarriedFiles(carriedFolder: string): Promise<CarriedFile[]> {
  const entries = await readdir(carriedFolder, { recursive: true, withFileTypes: true });
  const fileEntries = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) throw new Error(`${path.join(entry.parentPath, entry.name)} is a link; the carried PDF tools hold only files.`);
    if (entry.isFile()) fileEntries.push(entry);
  }
  const files = await Promise.all(
    fileEntries.map(async (entry): Promise<CarriedFile> => {
      const file = path.join(entry.parentPath, entry.name);
      const [bytes, info] = await Promise.all([readFile(file), stat(file)]);
      return { relativePath: path.relative(carriedFolder, file), mode: info.mode & 0o777, bytes };
    }),
  );
  if (!PDF_TOOLS.every((tool) => files.some((file) => file.relativePath === path.join("bin", tool)))) {
    throw new Error(`the app's PDF tools in ${carriedFolder} are incomplete`);
  }
  return files.sort((a, b) => (a.relativePath < b.relativePath ? -1 : 1));
}

/** A digest of the carried files' paths, modes and bytes, which names the folder of their installed copy. */
function digestCarriedFiles(files: CarriedFile[]): string {
  const digest = createHash("sha256");
  for (const file of files) {
    digest.update(`${file.relativePath}\0${file.mode.toString(8)}\0${file.bytes.length}\0`);
    digest.update(file.bytes);
  }
  return digest.digest("hex").slice(0, DIGEST_LENGTH);
}

/** Whether every carried file is in the copy with its mode and the same bytes; reading them adds about 15 ms at start. */
async function isIntactCopy(folder: string, files: CarriedFile[]): Promise<boolean> {
  const checks = await Promise.all(
    files.map(async (file): Promise<boolean> => {
      const installed = path.join(folder, file.relativePath);
      const info = await lstat(installed).catch(() => undefined);
      if (info === undefined || !info.isFile() || info.size !== file.bytes.length || (info.mode & 0o777) !== file.mode) return false;
      return (await readFile(installed)).equals(file.bytes);
    }),
  );
  return checks.every(Boolean);
}

/** Writes the files into a new folder beside `folder` and renames it into place, so that `folder` is complete or absent. */
async function writeCopy(parentFolder: string, folder: string, files: CarriedFile[]): Promise<void> {
  await mkdir(parentFolder, { recursive: true });
  const workFolder = await mkdtemp(path.join(parentFolder, INSTALLING_PREFIX));
  try {
    for (const file of files) {
      const target = path.join(workFolder, file.relativePath);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, file.bytes, { mode: file.mode });
      await chmod(target, file.mode);
    }
    await rm(folder, { recursive: true, force: true });
    try {
      await rename(workFolder, folder);
    } catch (error) {
      // Another copy of the app may have put a complete copy in place first.
      if (!(await isIntactCopy(folder, files))) throw error;
    }
  } finally {
    await rm(workFolder, { recursive: true, force: true });
  }
}

/**
 * Removes the copies of earlier versions of the tools, and unfinished installs that a stopped app left: only folders
 * named as the app names them, and only when the PDF tools folder is a folder, not a link. Anything else is kept.
 */
async function removeOtherCopies(parentFolder: string, folder: string): Promise<void> {
  const parent = await lstat(parentFolder).catch(() => undefined);
  if (parent === undefined || !parent.isDirectory()) return;
  for (const entry of await readdir(parentFolder, { withFileTypes: true })) {
    const entryPath = path.join(parentFolder, entry.name);
    if (entryPath === folder || !entry.isDirectory()) continue;
    if (entry.name.startsWith(INSTALLING_PREFIX)) {
      const info = await lstat(entryPath).catch(() => undefined);
      if (info === undefined || Date.now() - info.mtimeMs < STALE_INSTALL_MS) continue;
    } else if (!INSTALLED_COPY_NAME.test(entry.name)) {
      continue;
    }
    await rm(entryPath, { recursive: true, force: true });
  }
}

/** Throws PdfToolsUnavailable, naming the first tool that is not found or does not run. */
export async function checkPdfToolsInstalled(): Promise<void> {
  for (const tool of PDF_TOOLS) {
    try {
      await promisify(execFile)(locatePdfTool(tool), ["-v"]);
    } catch (error) {
      throw new PdfToolsUnavailable(describeUnavailableTool(tool, error));
    }
  }
}

/** Returns the number of pages of the PDF, or undefined when the file is not a PDF that can be read. */
export async function countPdfPages(pdfPath: string): Promise<number | undefined> {
  const { size, mtimeMs } = await stat(pdfPath);
  const known = pageCounts.get(pdfPath);
  if (known !== undefined && known.size === size && known.mtimeMs === mtimeMs) return known.pages;
  const pages = await readPageCount(pdfPath);
  pageCounts.set(pdfPath, { size, mtimeMs, pages });
  return pages;
}

async function readPageCount(pdfPath: string): Promise<number | undefined> {
  try {
    const { stdout } = await promisify(execFile)(locatePdfTool("pdfinfo"), [pdfPath], { encoding: "utf8" });
    const pages = /^Pages:\s+(\d+)$/m.exec(stdout);
    return pages === null ? undefined : Number(pages[1]);
  } catch (error) {
    // A failed start has a text code; an exit with an error, such as on a file that is not a PDF, has the exit code.
    const code = (error as { code?: unknown }).code;
    if (code === "ENOENT") throw new PdfToolsUnavailable(describeUnavailableTool("pdfinfo", error));
    if (typeof code === "number") return undefined;
    throw error;
  }
}

/** The installed tool by its path, so that a missing one is not replaced by another poppler on the PATH; otherwise the name. */
function locatePdfTool(tool: string): string {
  if (installedPdfTools === undefined) return tool;
  if ("error" in installedPdfTools) throw new PdfToolsUnavailable(installedPdfTools.error);
  return path.join(installedPdfTools.folder, "bin", tool);
}

function describeUnavailableTool(tool: string, error: unknown): string {
  if (error instanceof PdfToolsUnavailable) return error.message;
  const notFound = (error as NodeJS.ErrnoException).code === "ENOENT";
  if (installedPdfTools !== undefined) {
    return `${tool}, one of the PDF tools that come with Deep Dive, ${notFound ? "is missing" : "does not run"}. Download Deep Dive again and replace the app with the new copy.`;
  }
  return notFound ? `${tool} was not found. ${popplerInstallHint()}` : `${tool} does not run. ${popplerInstallHint()}`;
}
