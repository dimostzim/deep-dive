// The PDF tools of poppler: the agent program renders and crops pages of PDF sources with them, and the
// card checker counts the pages of a PDF with them.

import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import { popplerInstallHint } from "./platform.ts";

const PDF_TOOLS = ["pdftoppm", "pdfinfo"];

export class PdfToolsMissing extends Error {}

/** Page counts by PDF path, kept while the file's size and change time stay the same. */
const pageCounts = new Map<string, { size: number; mtimeMs: number; pages: number | undefined }>();

/** Throws PdfToolsMissing, naming the first tool that is not on the PATH. */
export async function checkPdfToolsInstalled(): Promise<void> {
  for (const tool of PDF_TOOLS) {
    try {
      await promisify(execFile)(tool, ["-v"]);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new PdfToolsMissing(`${tool} was not found. ${popplerInstallHint()}`);
      throw error;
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
    const { stdout } = await promisify(execFile)("pdfinfo", [pdfPath], { encoding: "utf8" });
    const pages = /^Pages:\s+(\d+)$/m.exec(stdout);
    return pages === null ? undefined : Number(pages[1]);
  } catch (error) {
    // A failed start has a text code; an exit with an error, such as on a file that is not a PDF, has the exit code.
    const code = (error as { code?: unknown }).code;
    if (code === "ENOENT") throw new PdfToolsMissing(`pdfinfo was not found. ${popplerInstallHint()}`);
    if (typeof code === "number") return undefined;
    throw error;
  }
}
