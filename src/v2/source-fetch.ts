// Hardened web source download, PDF/table verification, accession extraction, staging,
// promotion into sources/fetched/, and safe source deletion for Deep Dive v2.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, realpath, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  DEFAULT_PAPER_DOWNLOAD,
  downloadPublicTableFile,
  downloadSuggestedPaper,
  type PaperDownloadOptions,
  type PaperDownloadRequestOptions,
  type PaperDownloadResult,
  type PublicTableDownloadOptions,
  type PublicTableDownloadResult,
} from "../server/paper-download.ts";
import { parseHttpUrl } from "../shared/url.ts";
import type { V2SourceInfo } from "./api-types.ts";
import { isSourceBlocked, normalizeDoi, normalizeSourceUrl, type ProjectSearchState } from "./search-log.ts";
import { assertSafeRelativePath, extractCsvDataUnit, resolveSafeProjectPath } from "./store.ts";
import { sniffTabularDelimiter } from "./tabular-format.ts";
import type { FetchedSourceRecord, RecommendedSourceRecord } from "./types.ts";

const execFileAsync = promisify(execFile);

export const FETCHED_SOURCES_SUBDIR = "fetched";
export const MAX_FETCH_PAPER_BYTES = 50 * 1024 * 1024;
export const MAX_FETCH_TABLE_BYTES = 50 * 1024 * 1024;
export const MAX_FETCH_SESSION_BYTES = 100 * 1024 * 1024;
export const MAX_FETCH_PAPERS_PER_RUN = 10;
export const MAX_FETCH_TABLES_PER_RUN = 5;
export const MAX_FETCH_SOURCES_PER_PROJECT = 30;

const SOURCES_DIR = "sources";
const PDF_VERIFY_TIMEOUT_MS = 15_000;
const PDF_ACCESSION_MAX_PAGES = 20;
const MAX_COLLISION_ATTEMPTS = 1000;
const MAX_SAFE_BASENAME_CHARS = 180;
const MAX_LOCAL_PDF_IDENTITY_CACHE_ENTRIES = 256;
const MIN_LOCAL_TITLE_MATCH_COMPACT_CHARS = 25;
const EMBEDDED_DOI_PATTERN = /10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+/g;
const BIDI_CONTROL_PATTERN = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g;

const TITLE_STOPWORDS = new Set([
  "about",
  "after",
  "also",
  "among",
  "been",
  "before",
  "between",
  "both",
  "does",
  "during",
  "each",
  "from",
  "have",
  "into",
  "more",
  "most",
  "onto",
  "other",
  "over",
  "same",
  "some",
  "such",
  "than",
  "that",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "through",
  "under",
  "using",
  "very",
  "were",
  "what",
  "when",
  "where",
  "which",
  "while",
  "will",
  "with",
  "within",
  "without",
]);

export interface FetchCandidate {
  id: string;
  url: string;
  kind: "paper" | "table";
  title: string;
  doi?: string;
  forClaimId?: string;
  reason: string;
}

export interface FetchSessionBudget {
  remainingBytes: number;
  downloadedPapers: number;
  downloadedTables: number;
  maxPapers: number;
  maxTables: number;
}

export interface DownloadAndStageOptions {
  stagingDir: string;
  existingSourceHashes: ReadonlySet<string>;
  existingUrls: ReadonlySet<string>;
  searchState: ProjectSearchState;
  remainingSessionBytes: number;
  /** Optional shared mutable session budget: transport bytes debit immediately, while paper/table counts increment only after payload validation succeeds. */
  sessionBudget?: FetchSessionBudget;
  pdfToolsFolder?: string;
  signal?: AbortSignal;
  agentProgram?: string;
  model?: string;
  /** Permits loopback/private addresses; false by default, enabled only by local test fixtures. */
  allowPrivateAddresses?: boolean;
  /** Optional DNS lookup override for local SSRF tests without external DNS traffic. */
  lookupHost?: (hostname: string) => Promise<{ address: string }[]>;
  downloadPaperFn?: (
    link: string,
    fallbackStem: string,
    signal: AbortSignal,
    options: PaperDownloadOptions,
    requestOptions: PaperDownloadRequestOptions,
  ) => Promise<PaperDownloadResult>;
  downloadTableFn?: (
    url: string,
    options: PublicTableDownloadOptions,
  ) => Promise<PublicTableDownloadResult>;
}

export type DownloadAndStageResult =
  | {
      ok: true;
      stagedPath: string;
      relPathCandidate: string;
      record: FetchedSourceRecord;
      bytesLength: number;
      bytesDownloaded: number;
    }
  | {
      ok: false;
      reason: string;
      unsupportedFormat?: string;
      finalUrl?: string;
      bytesDownloaded?: number;
    };

function isErrnoWithCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}

function sha256Buffer(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function resolvePdfToolBinary(tool: "pdfinfo" | "pdftotext", pdfToolsFolder?: string): string {
  if (pdfToolsFolder !== undefined && pdfToolsFolder.trim().length > 0) {
    return path.join(pdfToolsFolder, "bin", tool);
  }
  return tool;
}

/**
 * Extracts normalized unique public repository dataset/study accessions from text:
 * GEO (`GSE*`), BioProject (`PRJ*`), SRA/ENA/DDBJ (`SRP*`, `ERR*`, `DRP*`),
 * ArrayExpress/BioStudies (`E-*`), and Zenodo (`ZENODO:*`).
 * Publication DOIs (`10.*`) are intentionally excluded so reference lists or
 * preprint-vs-published DOIs never pollute dataset provenance.
 */
export function extractDatasetAccessions(text: string): string[] {
  const cleaned = text.replace(/\u00AD/g, "");
  const seen = new Set<string>();
  const results: string[] = [];

  const add = (value: string | undefined) => {
    if (value === undefined || value === "" || seen.has(value)) return;
    seen.add(value);
    results.push(value);
  };

  for (const match of cleaned.matchAll(/\b(GSE\d+|PRJ[A-Z]+\d+|SRP\d+|ERR\d+|DRP\d+|E-[A-Z]+-\d+)\b/gi)) {
    add(match[1]!.toUpperCase());
  }
  for (const match of cleaned.matchAll(/\bZENODO[:.](\d+)\b/gi)) {
    add(`ZENODO:${match[1]!}`);
  }

  return results;
}

export const extractPublicAccessions = extractDatasetAccessions;

function normalizeTextForIdentityMatch(text: string): string {
  return text
    .replace(/\u00AD/g, "")
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .toLowerCase();
}

function extractSignificantTitleWords(title: string): string[] {
  const tokens = normalizeTextForIdentityMatch(title)
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((word) => word.length >= 4);
  const uniqueAll = [...new Set(tokens)];
  const filtered = uniqueAll.filter((word) => !TITLE_STOPWORDS.has(word));
  return filtered.length > 0 ? filtered : uniqueAll;
}

function verifyPdfIdentityOnFirstPages(pagesText: string, title: string, doi?: string): { matched: boolean; reason?: string } {
  const normalizedText = normalizeTextForIdentityMatch(pagesText);
  const compactDoiText = normalizedText.replace(/\s+/g, "");

  const normalizedDoi = normalizeDoi(doi);
  if (normalizedDoi !== undefined) {
    if (normalizedText.includes(normalizedDoi) || compactDoiText.includes(normalizedDoi)) {
      return { matched: true };
    }
  }

  const significantWords = extractSignificantTitleWords(title);
  if (significantWords.length === 0) {
    return {
      matched: false,
      reason: "Downloaded PDF could not be verified: candidate has no DOI and no significant title words",
    };
  }

  const pageWords = new Set(
    normalizedText
      .replace(/[^a-z0-9]+/g, " ")
      .trim()
      .split(/\s+/)
      .filter((w) => w.length >= 4),
  );
  let matchedWordCount = 0;
  for (const word of significantWords) {
    if (pageWords.has(word) || normalizedText.includes(word)) {
      matchedWordCount += 1;
    }
  }
  const requiredMatches = Math.max(Math.min(3, significantWords.length), Math.ceil(significantWords.length * 0.6));
  if (matchedWordCount >= requiredMatches) {
    return { matched: true };
  }

  return {
    matched: false,
    reason: `Downloaded PDF did not match candidate title or DOI on pages 1-2 (matched ${matchedWordCount}/${requiredMatches} required title words)`,
  };
}

async function inspectPdfPages(
  pdfPath: string,
  options: { pdfToolsFolder?: string; signal?: AbortSignal },
): Promise<{ ok: true; pageCount: number } | { ok: false; reason: string }> {
  try {
    const { stdout } = await execFileAsync(resolvePdfToolBinary("pdfinfo", options.pdfToolsFolder), [pdfPath], {
      encoding: "utf8",
      timeout: PDF_VERIFY_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    const match = /^Pages:\s+(\d+)$/m.exec(stdout);
    const pageCount = match !== null ? Number(match[1]) : NaN;
    if (!Number.isInteger(pageCount) || pageCount < 1) {
      return { ok: false, reason: "pdfinfo did not report a valid page count" };
    }
    return { ok: true, pageCount };
  } catch (err) {
    return {
      ok: false,
      reason: `pdfinfo failed to validate PDF: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function extractPdfTextRange(
  pdfPath: string,
  firstPage: number,
  lastPage: number,
  options: { pdfToolsFolder?: string; signal?: AbortSignal },
): Promise<{ ok: true; text: string } | { ok: false; reason: string; timedOut?: boolean }> {
  try {
    const { stdout } = await execFileAsync(
      resolvePdfToolBinary("pdftotext", options.pdfToolsFolder),
      ["-f", String(firstPage), "-l", String(lastPage), pdfPath, "-"],
      {
        encoding: "utf8",
        timeout: PDF_VERIFY_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      },
    );
    return { ok: true, text: stdout };
  } catch (err) {
    const timedOut =
      typeof err === "object" &&
      err !== null &&
      ((err as { killed?: unknown }).killed === true || (err as { signal?: unknown }).signal === "SIGTERM");
    return {
      ok: false,
      reason: `pdftotext failed on pages ${firstPage}-${lastPage}: ${err instanceof Error ? err.message : String(err)}`,
      ...(timedOut ? { timedOut: true } : {}),
    };
  }
}

function sanitizeFetchedBaseName(rawName: string, expectedExt: ".pdf" | ".csv" | ".tsv"): string {
  const base = rawName.replace(BIDI_CONTROL_PATTERN, "").replace(/\\/g, "/").split("/").at(-1) ?? "";
  const withoutExt = base.replace(/\.(?:pdf|csv|tsv|tab|txt)$/i, "");
  const cleanStem = withoutExt
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/[^a-zA-Z0-9._ -]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.\s]+/, "")
    .replace(/[-.\s]+$/, "")
    .slice(0, MAX_SAFE_BASENAME_CHARS - expectedExt.length)
    .replace(/[-.\s]+$/, "");
  const fallbackStem = expectedExt === ".pdf" ? "paper" : "table";
  return `${cleanStem || fallbackStem}${expectedExt}`;
}

function buildNumberedName(baseName: string, attempt: number): string {
  if (attempt <= 1) return baseName;
  const ext = path.extname(baseName);
  const stem = ext.length > 0 ? baseName.slice(0, -ext.length) : baseName;
  return `${stem}-${attempt}${ext}`;
}

async function writeUniqueExclusiveFile(
  targetDir: string,
  preferredName: string,
  bytes: Buffer,
): Promise<{ fileName: string; fullPath: string }> {
  const dirReal = await realpath(targetDir);
  for (let attempt = 1; attempt <= MAX_COLLISION_ATTEMPTS; attempt += 1) {
    const fileName = buildNumberedName(preferredName, attempt);
    const fullPath = path.resolve(dirReal, fileName);
    if (!fullPath.startsWith(dirReal + path.sep)) {
      throw new Error(`Refusing to write "${fileName}": path escapes target directory`);
    }
    try {
      await writeFile(fullPath, bytes, { flag: "wx" });
      return { fileName, fullPath };
    } catch (err) {
      if (isErrnoWithCode(err, "EEXIST")) continue;
      throw err;
    }
  }
  throw new Error(`Could not allocate a unique filename for "${preferredName}"`);
}

function buildNormalizedUrlSet(urls: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  for (const raw of urls) {
    const normalized = normalizeSourceUrl(raw);
    if (normalized !== undefined) {
      out.add(normalized);
    } else if (raw.trim() !== "") {
      out.add(raw.trim());
    }
  }
  return out;
}

/**
 * Downloads, validates, and stages a single web-discovered paper PDF or public CSV/TSV table
 * inside `options.stagingDir`. Never writes to the project's `sources/` folder directly.
 */
export async function downloadAndStageFetchedSource(
  candidate: FetchCandidate,
  options: DownloadAndStageOptions,
): Promise<DownloadAndStageResult> {
  const parsedRequested = parseHttpUrl(candidate.url);
  if (parsedRequested === undefined) {
    return { ok: false, reason: "Candidate URL is not a valid http or https address" };
  }

  if (isSourceBlocked(options.searchState, { url: candidate.url, doi: candidate.doi })) {
    return { ok: false, reason: "This source was previously removed or blocked by the user" };
  }

  const existingUrlSet = buildNormalizedUrlSet(options.existingUrls);
  const normalizedRequested = normalizeSourceUrl(candidate.url);
  if (normalizedRequested !== undefined && existingUrlSet.has(normalizedRequested)) {
    return { ok: false, reason: "This source URL is already present in the project" };
  }

  const effectiveRemainingBytes =
    options.sessionBudget !== undefined
      ? Math.min(options.remainingSessionBytes, options.sessionBudget.remainingBytes)
      : options.remainingSessionBytes;

  if (!Number.isFinite(effectiveRemainingBytes) || effectiveRemainingBytes <= 0) {
    return { ok: false, reason: "Session download byte limit reached", bytesDownloaded: 0 };
  }

  if (options.sessionBudget !== undefined) {
    if (candidate.kind === "paper" && options.sessionBudget.downloadedPapers >= options.sessionBudget.maxPapers) {
      return { ok: false, reason: "Session paper download limit reached", bytesDownloaded: 0 };
    }
    if (candidate.kind === "table" && options.sessionBudget.downloadedTables >= options.sessionBudget.maxTables) {
      return { ok: false, reason: "Session table download limit reached", bytesDownloaded: 0 };
    }
  }

  const signal = options.signal ?? new AbortController().signal;
  const fallbackStem = candidate.id || candidate.title || (candidate.kind === "paper" ? "paper" : "table");

  if (candidate.kind === "paper") {
    const maxBytes = Math.min(MAX_FETCH_PAPER_BYTES, Math.floor(effectiveRemainingBytes));
    const downloadPaper = options.downloadPaperFn ?? downloadSuggestedPaper;
    const downloadOpts: PaperDownloadOptions = {
      ...DEFAULT_PAPER_DOWNLOAD,
      maxPdfBytes: maxBytes,
      maxBytes,
      allowPrivateAddresses: options.allowPrivateAddresses ?? false,
      ...(options.lookupHost !== undefined ? { lookupHost: options.lookupHost } : {}),
    };
    const downloaded = await downloadPaper(candidate.url, fallbackStem, signal, downloadOpts, {
      allowWebSnapshot: false,
      maxBytes,
    });
    if (!downloaded.ok) {
      const failedBytes =
        typeof downloaded.bytesDownloaded === "number" &&
        Number.isFinite(downloaded.bytesDownloaded) &&
        downloaded.bytesDownloaded > 0
          ? downloaded.bytesDownloaded
          : 0;
      if (options.sessionBudget !== undefined && failedBytes > 0) {
        options.sessionBudget.remainingBytes = Math.max(0, options.sessionBudget.remainingBytes - failedBytes);
      }
      return { ok: false, reason: downloaded.reason, bytesDownloaded: failedBytes };
    }
    const fileSizeBytes = downloaded.bytes.byteLength;
    const bytesDownloaded =
      typeof downloaded.bytesDownloaded === "number" &&
      Number.isFinite(downloaded.bytesDownloaded) &&
      downloaded.bytesDownloaded >= fileSizeBytes
        ? downloaded.bytesDownloaded
        : fileSizeBytes;
    if (options.sessionBudget !== undefined) {
      options.sessionBudget.remainingBytes = Math.max(0, options.sessionBudget.remainingBytes - bytesDownloaded);
    }
    if (downloaded.sourceKind !== "pdf") {
      return {
        ok: false,
        reason: "Downloaded resource was not a PDF",
        finalUrl: downloaded.finalUrl,
        bytesDownloaded,
      };
    }
    if (fileSizeBytes === 0 || fileSizeBytes > maxBytes) {
      return {
        ok: false,
        reason: "Downloaded PDF exceeds size limit or is empty",
        finalUrl: downloaded.finalUrl,
        bytesDownloaded,
      };
    }

    if (isSourceBlocked(options.searchState, { url: candidate.url, finalUrl: downloaded.finalUrl, doi: candidate.doi })) {
      return {
        ok: false,
        reason: "Resolved source URL is blocked by the user",
        finalUrl: downloaded.finalUrl,
        bytesDownloaded,
      };
    }
    const normalizedFinal = normalizeSourceUrl(downloaded.finalUrl);
    if (normalizedFinal !== undefined && existingUrlSet.has(normalizedFinal)) {
      return {
        ok: false,
        reason: "Resolved source URL is already present in the project",
        finalUrl: downloaded.finalUrl,
        bytesDownloaded,
      };
    }

    const sha256 = sha256Buffer(downloaded.bytes);
    if (options.existingSourceHashes.has(sha256)) {
      return {
        ok: false,
        reason: "Downloaded file duplicates an existing source (matching SHA-256)",
        finalUrl: downloaded.finalUrl,
        bytesDownloaded,
      };
    }

    await mkdir(options.stagingDir, { recursive: true });
    const safeName = sanitizeFetchedBaseName(downloaded.fileName, ".pdf");
    const staged = await writeUniqueExclusiveFile(options.stagingDir, safeName, downloaded.bytes);

    const pdfInfo = await inspectPdfPages(staged.fullPath, {
      ...(options.pdfToolsFolder !== undefined ? { pdfToolsFolder: options.pdfToolsFolder } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    if (!pdfInfo.ok) {
      await unlink(staged.fullPath).catch(() => {});
      return { ok: false, reason: pdfInfo.reason, finalUrl: downloaded.finalUrl, bytesDownloaded };
    }

    const identityLastPage = Math.min(2, pdfInfo.pageCount);
    const pages12 = await extractPdfTextRange(staged.fullPath, 1, identityLastPage, {
      ...(options.pdfToolsFolder !== undefined ? { pdfToolsFolder: options.pdfToolsFolder } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    if (!pages12.ok) {
      await unlink(staged.fullPath).catch(() => {});
      return { ok: false, reason: pages12.reason, finalUrl: downloaded.finalUrl, bytesDownloaded };
    }

    const identityCheck = verifyPdfIdentityOnFirstPages(pages12.text, candidate.title, candidate.doi);
    if (!identityCheck.matched) {
      await unlink(staged.fullPath).catch(() => {});
      return {
        ok: false,
        reason: identityCheck.reason ?? "Downloaded PDF did not match candidate title or DOI",
        finalUrl: downloaded.finalUrl,
        bytesDownloaded,
      };
    }

    let accessionSourceText = pages12.text;
    if (pdfInfo.pageCount > identityLastPage) {
      const accessionLastPage = Math.min(PDF_ACCESSION_MAX_PAGES, pdfInfo.pageCount);
      const fullExtract = await extractPdfTextRange(staged.fullPath, 1, accessionLastPage, {
        ...(options.pdfToolsFolder !== undefined ? { pdfToolsFolder: options.pdfToolsFolder } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
      if (fullExtract.ok) {
        accessionSourceText = fullExtract.text;
      }
    }
    const extractedAccessions = extractDatasetAccessions(accessionSourceText);

    const normalizedDoi = normalizeDoi(candidate.doi);
    const finalHost = new URL(downloaded.finalUrl).hostname.toLowerCase();
    const relPathCandidate = `${FETCHED_SOURCES_SUBDIR}/${staged.fileName}`;
    const record: FetchedSourceRecord = {
      relPath: relPathCandidate,
      title: candidate.title,
      requestedUrl: candidate.url,
      finalUrl: downloaded.finalUrl,
      host: finalHost,
      retrievedAt: new Date().toISOString(),
      sha256,
      sizeBytes: fileSizeBytes,
      kind: "paper",
      ...(normalizedDoi !== undefined ? { doi: normalizedDoi } : {}),
      ...(candidate.forClaimId !== undefined ? { forClaimId: candidate.forClaimId } : {}),
      reason: candidate.reason,
      ...(extractedAccessions.length > 0 ? { extractedAccessions } : {}),
      ...(options.agentProgram !== undefined ? { agentProgram: options.agentProgram } : {}),
      ...(options.model !== undefined ? { model: options.model } : {}),
    };

    if (options.sessionBudget !== undefined) {
      options.sessionBudget.downloadedPapers += 1;
    }

    return {
      ok: true,
      stagedPath: staged.fullPath,
      relPathCandidate,
      record,
      bytesLength: fileSizeBytes,
      bytesDownloaded,
    };
  }

  // candidate.kind === "table"
  const maxBytes = Math.min(MAX_FETCH_TABLE_BYTES, Math.floor(effectiveRemainingBytes));
  const downloadTable = options.downloadTableFn ?? downloadPublicTableFile;
  const downloaded = await downloadTable(candidate.url, {
    signal,
    maxBytes,
    fallbackStem,
    allowPrivateAddresses: options.allowPrivateAddresses ?? false,
    ...(options.lookupHost !== undefined ? { lookupHost: options.lookupHost } : {}),
  });
  if (!downloaded.ok) {
    const failedBytes =
      typeof downloaded.bytesDownloaded === "number" &&
      Number.isFinite(downloaded.bytesDownloaded) &&
      downloaded.bytesDownloaded > 0
        ? downloaded.bytesDownloaded
        : 0;
    if (options.sessionBudget !== undefined && failedBytes > 0) {
      options.sessionBudget.remainingBytes = Math.max(0, options.sessionBudget.remainingBytes - failedBytes);
    }
    return {
      ok: false,
      reason: downloaded.message,
      bytesDownloaded: failedBytes,
      ...(downloaded.unsupportedFormat !== undefined ? { unsupportedFormat: downloaded.unsupportedFormat } : {}),
      ...(downloaded.finalUrl !== undefined ? { finalUrl: downloaded.finalUrl } : {}),
    };
  }
  const fileSizeBytes = downloaded.bytes.byteLength;
  const bytesDownloaded =
    typeof downloaded.bytesDownloaded === "number" &&
    Number.isFinite(downloaded.bytesDownloaded) &&
    downloaded.bytesDownloaded >= fileSizeBytes
      ? downloaded.bytesDownloaded
      : fileSizeBytes;
  if (options.sessionBudget !== undefined) {
    options.sessionBudget.remainingBytes = Math.max(0, options.sessionBudget.remainingBytes - bytesDownloaded);
  }
  if (fileSizeBytes === 0 || fileSizeBytes > maxBytes) {
    return {
      ok: false,
      reason: "Downloaded table exceeds size limit or is empty",
      finalUrl: downloaded.finalUrl,
      bytesDownloaded,
    };
  }

  if (isSourceBlocked(options.searchState, { url: candidate.url, finalUrl: downloaded.finalUrl, doi: candidate.doi })) {
    return {
      ok: false,
      reason: "Resolved source URL is blocked by the user",
      finalUrl: downloaded.finalUrl,
      bytesDownloaded,
    };
  }
  const normalizedFinal = normalizeSourceUrl(downloaded.finalUrl);
  if (normalizedFinal !== undefined && existingUrlSet.has(normalizedFinal)) {
    return {
      ok: false,
      reason: "Resolved source URL is already present in the project",
      finalUrl: downloaded.finalUrl,
      bytesDownloaded,
    };
  }

  const sha256 = sha256Buffer(downloaded.bytes);
  if (options.existingSourceHashes.has(sha256)) {
    return {
      ok: false,
      reason: "Downloaded file duplicates an existing source (matching SHA-256)",
      finalUrl: downloaded.finalUrl,
      bytesDownloaded,
    };
  }

  await mkdir(options.stagingDir, { recursive: true });
  const expectedExt = downloaded.format === "tsv" ? ".tsv" : ".csv";
  const safeName = sanitizeFetchedBaseName(downloaded.fileName, expectedExt);
  const staged = await writeUniqueExclusiveFile(options.stagingDir, safeName, downloaded.bytes);

  try {
    const sampleText = downloaded.bytes.subarray(0, 64 * 1024).toString("utf8");
    const delimiter =
      downloaded.format === "tsv" ? "\t" : sniffTabularDelimiter(sampleText, staged.fullPath);
    const dataUnit = await extractCsvDataUnit(staged.fullPath, { delimiter });
    if (Object.keys(dataUnit.rowFingerprintCounts).length < 1) {
      await unlink(staged.fullPath).catch(() => {});
      return {
        ok: false,
        reason: "Downloaded table contains a header but zero data rows",
        finalUrl: downloaded.finalUrl,
        bytesDownloaded,
      };
    }
  } catch (err) {
    await unlink(staged.fullPath).catch(() => {});
    return {
      ok: false,
      reason: `Downloaded file is not a valid ${downloaded.format.toUpperCase()} table: ${err instanceof Error ? err.message : String(err)}`,
      finalUrl: downloaded.finalUrl,
      bytesDownloaded,
    };
  }

  const normalizedDoi = normalizeDoi(candidate.doi);
  const finalHost = new URL(downloaded.finalUrl).hostname.toLowerCase();
  const relPathCandidate = `${FETCHED_SOURCES_SUBDIR}/${staged.fileName}`;
  const record: FetchedSourceRecord = {
    relPath: relPathCandidate,
    title: candidate.title,
    requestedUrl: candidate.url,
    finalUrl: downloaded.finalUrl,
    host: finalHost,
    retrievedAt: new Date().toISOString(),
    sha256,
    sizeBytes: fileSizeBytes,
    kind: "table",
    ...(normalizedDoi !== undefined ? { doi: normalizedDoi } : {}),
    ...(candidate.forClaimId !== undefined ? { forClaimId: candidate.forClaimId } : {}),
    reason: candidate.reason,
    ...(options.agentProgram !== undefined ? { agentProgram: options.agentProgram } : {}),
    ...(options.model !== undefined ? { model: options.model } : {}),
  };

  if (options.sessionBudget !== undefined) {
    options.sessionBudget.downloadedTables += 1;
  }

  return {
    ok: true,
    stagedPath: staged.fullPath,
    relPathCandidate,
    record,
    bytesLength: fileSizeBytes,
    bytesDownloaded,
  };
}

async function ensureRealSubdir(parentDir: string, childName: string, label: string): Promise<string> {
  const target = path.join(parentDir, childName);
  const existing = await lstat(target).catch((err: unknown) => {
    if (isErrnoWithCode(err, "ENOENT")) return undefined;
    throw err;
  });
  if (existing !== undefined) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error(`Refusing operation: ${label} is not a real directory`);
    }
    return realpath(target);
  }
  await mkdir(target);
  const created = await lstat(target);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error(`Refusing operation: ${label} is not a real directory`);
  }
  return realpath(target);
}

/**
 * Promotes a validated staged file into `<projectDir>/sources/fetched/<uniqueName>` using exclusive
 * writes (`wx`), rejecting symlinks and path traversal, and returns the updated provenance record.
 */
export async function promoteFetchedSourceToProject(
  projectDir: string,
  stagedPath: string,
  record: FetchedSourceRecord,
): Promise<FetchedSourceRecord> {
  const stagedStat = await lstat(stagedPath);
  if (stagedStat.isSymbolicLink() || !stagedStat.isFile()) {
    throw new Error(`Refusing to promote "${stagedPath}": staged source must be a regular file`);
  }

  const rootReal = await realpath(projectDir);
  const sourcesReal = await ensureRealSubdir(rootReal, SOURCES_DIR, "sources/");
  if (!sourcesReal.startsWith(rootReal + path.sep)) {
    throw new Error("Refusing to promote fetched source: sources/ escapes project root");
  }
  const fetchedReal = await ensureRealSubdir(sourcesReal, FETCHED_SOURCES_SUBDIR, "sources/fetched/");
  if (!fetchedReal.startsWith(sourcesReal + path.sep)) {
    throw new Error("Refusing to promote fetched source: sources/fetched/ escapes sources/");
  }

  const safeRecordRel = assertSafeRelativePath(record.relPath, "record.relPath");
  const rawBaseName = path.posix.basename(safeRecordRel);
  const expectedExt: ".pdf" | ".csv" | ".tsv" =
    record.kind === "paper" ? ".pdf" : rawBaseName.toLowerCase().endsWith(".tsv") ? ".tsv" : ".csv";
  const preferredName = sanitizeFetchedBaseName(rawBaseName, expectedExt);

  const bytes = await readFile(stagedPath);
  const actualSha256 = sha256Buffer(bytes);
  if (actualSha256 !== record.sha256) {
    throw new Error(
      `Refusing to promote "${stagedPath}": staged file SHA-256 mismatch (expected ${record.sha256}, got ${actualSha256})`,
    );
  }
  const promoted = await writeUniqueExclusiveFile(fetchedReal, preferredName, bytes);
  const promotedStat = await lstat(promoted.fullPath);
  if (promotedStat.isSymbolicLink() || !promotedStat.isFile()) {
    throw new Error(`Promoted source "${promoted.fileName}" is not a regular file`);
  }

  return {
    ...record,
    relPath: `${FETCHED_SOURCES_SUBDIR}/${promoted.fileName}`,
  };
}

/**
 * Removes a source file strictly inside `<projectDir>/sources/`, rejecting traversal, symlinks,
 * and non-regular files. Returns `{ removed: false, resolvedRelPath }` when the file is already absent.
 */
export async function removeProjectSourceFile(
  projectDir: string,
  relPath: string,
): Promise<{ removed: boolean; resolvedRelPath: string }> {
  const safeRel = assertSafeRelativePath(relPath, "source relPath");
  const rootReal = await realpath(projectDir);
  const sourcesDir = path.join(rootReal, SOURCES_DIR);
  const sourcesStat = await lstat(sourcesDir).catch((err: unknown) => {
    if (isErrnoWithCode(err, "ENOENT")) return undefined;
    throw err;
  });
  if (sourcesStat === undefined) {
    return { removed: false, resolvedRelPath: safeRel };
  }
  if (sourcesStat.isSymbolicLink() || !sourcesStat.isDirectory()) {
    throw new Error(`Refusing to remove "${safeRel}": sources directory is not a real directory`);
  }

  const sourcesRootReal = await realpath(sourcesDir);
  if (!sourcesRootReal.startsWith(rootReal + path.sep)) {
    throw new Error(`Refusing to remove "${safeRel}": sources directory escapes project root`);
  }

  const segments = safeRel.split("/");
  let current = sourcesRootReal;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    const next = path.resolve(current, segment);
    if (!next.startsWith(sourcesRootReal + path.sep)) {
      throw new Error(`Refusing to remove "${safeRel}": resolved path escapes sources/`);
    }
    const entryStat = await lstat(next).catch((err: unknown) => {
      if (isErrnoWithCode(err, "ENOENT")) return undefined;
      throw err;
    });
    if (entryStat === undefined) {
      return { removed: false, resolvedRelPath: safeRel };
    }
    if (entryStat.isSymbolicLink()) {
      throw new Error(`Refusing to remove "${safeRel}": symlinks are not allowed inside sources/`);
    }
    const isLast = i === segments.length - 1;
    if (isLast) {
      if (!entryStat.isFile()) {
        throw new Error(`Refusing to remove "${safeRel}": target is not a regular file`);
      }
    } else if (!entryStat.isDirectory()) {
      return { removed: false, resolvedRelPath: safeRel };
    }
    current = next;
  }

  try {
    await unlink(current);
    return { removed: true, resolvedRelPath: safeRel };
  } catch (err) {
    if (isErrnoWithCode(err, "ENOENT")) {
      return { removed: false, resolvedRelPath: safeRel };
    }
    throw err;
  }
}

interface LocalPdfIdentityFingerprint {
  dois: ReadonlySet<string>;
  compactText: string;
  compactTitle: string;
}

const localPdfIdentityCache = new Map<string, LocalPdfIdentityFingerprint>();

function compactTextForExactTitleMatch(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function extractNormalizedDoisFromText(text: string): Set<string> {
  const dois = new Set<string>();
  const cleaned = text.replace(/\u00AD/g, "");
  for (const match of cleaned.matchAll(EMBEDDED_DOI_PATTERN)) {
    const normalized = match[0]!.replace(/[.,;:)\]]+$/, "").toLowerCase();
    if (normalized.length > 0) {
      dois.add(normalized);
    }
  }
  return dois;
}

async function extractPdfInfoTitle(
  pdfPath: string,
  options: { pdfToolsFolder?: string; signal?: AbortSignal },
): Promise<string> {
  try {
    const { stdout } = await execFileAsync(resolvePdfToolBinary("pdfinfo", options.pdfToolsFolder), [pdfPath], {
      encoding: "utf8",
      timeout: PDF_VERIFY_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    const match = /^Title:\s*(.+)$/m.exec(stdout);
    return match !== null ? match[1]!.trim() : "";
  } catch {
    return "";
  }
}

const MAX_LOCAL_PDF_IDENTITY_HEADER_CHARS = 3000;
const MAX_CONCURRENT_PDF_INSPECTIONS = 4;
const REFERENCES_HEADING_PATTERN = /^\s*(?:references|bibliography|works cited|literature cited)\b/im;

function extractPdfHeaderTextBeforeReferences(page1Text: string): string {
  const refMatch = REFERENCES_HEADING_PATTERN.exec(page1Text);
  const beforeRefs = refMatch !== null ? page1Text.slice(0, refMatch.index) : page1Text;
  return beforeRefs.slice(0, MAX_LOCAL_PDF_IDENTITY_HEADER_CHARS);
}

async function readLocalPdfIdentityFingerprint(
  projectDir: string,
  sourceName: string,
  pdfToolsFolder?: string,
): Promise<LocalPdfIdentityFingerprint | undefined> {
  let absPath: string;
  let st: Awaited<ReturnType<typeof stat>>;
  try {
    absPath = await resolveSafeProjectPath(projectDir, `${SOURCES_DIR}/${sourceName}`, "local pdf source");
    st = await stat(absPath);
    if (!st.isFile()) return undefined;
  } catch {
    return undefined;
  }

  const cacheKey = `${absPath}|${st.size}|${st.mtimeMs}`;
  const cached = localPdfIdentityCache.get(cacheKey);
  if (cached !== undefined) {
    localPdfIdentityCache.delete(cacheKey);
    localPdfIdentityCache.set(cacheKey, cached);
    return cached;
  }

  // Inspect page 1 header/front-matter only (excluding References) so cited papers in a short
  // commentary or reply's reference list are not treated as the local PDF's own identity.
  const [pagesResult, pdfInfoTitle] = await Promise.all([
    extractPdfTextRange(absPath, 1, 1, {
      ...(pdfToolsFolder !== undefined ? { pdfToolsFolder } : {}),
    }),
    extractPdfInfoTitle(absPath, {
      ...(pdfToolsFolder !== undefined ? { pdfToolsFolder } : {}),
    }),
  ]);

  const headerText = pagesResult.ok ? extractPdfHeaderTextBeforeReferences(pagesResult.text) : "";
  const dois = extractNormalizedDoisFromText(`${headerText}\n${pdfInfoTitle}`);
  const fingerprint: LocalPdfIdentityFingerprint = {
    dois,
    compactText: compactTextForExactTitleMatch(headerText),
    compactTitle: compactTextForExactTitleMatch(pdfInfoTitle),
  };

  if (!(!pagesResult.ok && pagesResult.timedOut === true)) {
    if (localPdfIdentityCache.size >= MAX_LOCAL_PDF_IDENTITY_CACHE_ENTRIES) {
      const oldestKey = localPdfIdentityCache.keys().next().value;
      if (oldestKey !== undefined) {
        localPdfIdentityCache.delete(oldestKey);
      }
    }
    localPdfIdentityCache.set(cacheKey, fingerprint);
  }
  return fingerprint;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function filenameMatchesDatasetAccession(fileName: string, accession: string): boolean {
  const lowerFile = fileName.toLowerCase();
  const zenodoMatch = /^ZENODO:(\d+)$/i.exec(accession);
  if (zenodoMatch !== null) {
    return new RegExp(`(?:^|[^a-z0-9])zenodo[:._-]${zenodoMatch[1]!}(?![0-9])`, "i").test(lowerFile);
  }
  const escaped = escapeRegExp(accession.toLowerCase());
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?![0-9])`, "i").test(lowerFile);
}

/**
 * Filters out web recommendations that duplicate already-uploaded local sources,
 * using purely local in-memory PDF page 1 header / metadata inspection (zero network, zero disk cache).
 */
export async function filterRecommendationsAgainstLocalSources(
  projectDir: string,
  sources: readonly V2SourceInfo[],
  recommendations: readonly RecommendedSourceRecord[],
  pdfToolsFolder?: string,
): Promise<RecommendedSourceRecord[]> {
  if (recommendations.length === 0 || sources.length === 0) {
    return [...recommendations];
  }

  const isLocalSource = (source: V2SourceInfo): boolean =>
    source.origin !== "fetched" && !source.name.startsWith(`${FETCHED_SOURCES_SUBDIR}/`);

  const localPdfSources = sources.filter((source) => source.kind === "pdf" && isLocalSource(source));
  const localNonPdfNames = sources
    .filter((source) => source.kind !== "pdf" && isLocalSource(source))
    .map((source) => source.name);

  const hasPaperRec = recommendations.some((rec) => rec.kind === "paper");
  const pdfFingerprints: LocalPdfIdentityFingerprint[] = [];
  if (hasPaperRec && localPdfSources.length > 0) {
    let cursor = 0;
    const workerCount = Math.min(MAX_CONCURRENT_PDF_INSPECTIONS, localPdfSources.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < localPdfSources.length) {
          const idx = cursor;
          cursor += 1;
          const fp = await readLocalPdfIdentityFingerprint(projectDir, localPdfSources[idx]!.name, pdfToolsFolder);
          if (fp !== undefined) {
            pdfFingerprints.push(fp);
          }
        }
      }),
    );
  }

  const kept: RecommendedSourceRecord[] = [];
  for (const rec of recommendations) {
    if (rec.kind === "paper") {
      if (pdfFingerprints.length > 0) {
        const candidateDois = new Set<string>();
        const directDoi = normalizeDoi(rec.doi);
        if (directDoi !== undefined) {
          candidateDois.add(directDoi);
        }
        let decodedUrl = rec.url;
        try {
          decodedUrl = decodeURIComponent(rec.url);
        } catch {
          // Keep raw URL when percent-encoding is malformed.
        }
        for (const urlDoi of extractNormalizedDoisFromText(decodedUrl)) {
          candidateDois.add(urlDoi);
        }

        let matchedPdf = false;
        if (candidateDois.size > 0) {
          for (const fp of pdfFingerprints) {
            for (const doi of candidateDois) {
              if (fp.dois.has(doi)) {
                matchedPdf = true;
                break;
              }
            }
            if (matchedPdf) break;
          }
        }

        if (!matchedPdf) {
          const compactRecTitle = compactTextForExactTitleMatch(rec.title);
          if (compactRecTitle.length >= MIN_LOCAL_TITLE_MATCH_COMPACT_CHARS) {
            for (const fp of pdfFingerprints) {
              if (fp.compactText.includes(compactRecTitle) || fp.compactTitle.includes(compactRecTitle)) {
                matchedPdf = true;
                break;
              }
            }
          }
        }

        if (matchedPdf) continue;
      }
      kept.push(rec);
    } else {
      // Dataset / table recommendation: only match accessions against local non-PDF filenames.
      if (localNonPdfNames.length > 0) {
        const accessions = extractDatasetAccessions(
          `${rec.title} ${rec.url}${rec.accession !== undefined ? ` ${rec.accession}` : ""}`,
        );
        const matchedTable = accessions.some((acc) =>
          localNonPdfNames.some((fileName) => filenameMatchesDatasetAccession(fileName, acc)),
        );
        if (matchedTable) continue;
      }
      kept.push(rec);
    }
  }

  return kept;
}
