// Downloads an open-access PDF from a suggested paper's link. Only http and https addresses are followed,
// with a redirect cap, size limit, raw PDF-header byte check, one-hop citation_pdf_url discovery on HTML
// landing pages, safe file naming and cancellation through AbortSignal and a time limit.

import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { parseHttpUrl } from "../shared/card-record.ts";

export interface PaperDownloadOptions {
  /** Overall time limit for the download, including redirects and following a landing page's PDF link. */
  timeoutMs: number;
  /** Maximum size of a downloaded PDF in bytes. */
  maxPdfBytes: number;
}

export const DEFAULT_PAPER_DOWNLOAD: PaperDownloadOptions = {
  timeoutMs: 30_000,
  maxPdfBytes: 100 * 1024 * 1024,
};

export type PaperDownloadResult =
  | { ok: true; fileName: string; bytes: Buffer }
  | { ok: false; reason: string };

const MAX_REDIRECTS = 5;
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const HTML_MEDIA_TYPES = new Set(["text/html", "application/xhtml+xml"]);
/** Exact first 5 bytes of a PDF file (`%PDF-`). Compared byte-for-byte so high bits are never stripped. */
const PDF_HEADER_BYTES = [0x25, 0x50, 0x44, 0x46, 0x2d] as const;
const REQUEST_HEADERS = { Accept: "application/pdf, text/html;q=0.9, */*;q=0.1", "User-Agent": "DeepDive/0.1" };

/**
 * Attempts to download an open-access PDF from `link`. Returns the validated PDF bytes and a safe `.pdf`
 * file name on success, or `{ ok: false, reason }` when no open-access PDF could be downloaded.
 */
export async function downloadSuggestedPaper(
  link: string,
  fallbackStem: string,
  signal: AbortSignal,
  options: PaperDownloadOptions = DEFAULT_PAPER_DOWNLOAD,
): Promise<PaperDownloadResult> {
  const initialUrl = parseHttpUrl(link);
  if (initialUrl === undefined) return { ok: false, reason: "the link is not an http or https address" };

  const timeoutSignal = AbortSignal.timeout(options.timeoutMs);
  const combinedSignal = AbortSignal.any([signal, timeoutSignal]);

  const fetched = await fetchWithRedirects(initialUrl, combinedSignal, signal, timeoutSignal);
  if ("error" in fetched) return { ok: false, reason: fetched.error };

  const { response, finalUrl } = fetched;
  if (response.status !== 200) {
    await cancelBody(response);
    return { ok: false, reason: `the server answered ${response.status}` };
  }

  const mediaType = parseMediaType(response.headers.get("content-type"));
  if (HTML_MEDIA_TYPES.has(mediaType)) {
    const htmlBody = await readBoundedBytes(response, MAX_HTML_BYTES, signal, timeoutSignal);
    if ("error" in htmlBody) return { ok: false, reason: htmlBody.error };
    const discovered = findCitationPdfUrl(htmlBody.bytes.toString("utf8"), finalUrl);
    if (discovered === undefined) return { ok: false, reason: "the link is a web page with no open-access PDF link" };

    const pdfFetched = await fetchWithRedirects(discovered, combinedSignal, signal, timeoutSignal);
    if ("error" in pdfFetched) return { ok: false, reason: pdfFetched.error };
    if (pdfFetched.response.status !== 200) {
      await cancelBody(pdfFetched.response);
      return { ok: false, reason: `the PDF link answered ${pdfFetched.response.status}` };
    }
    return readValidatedPdf(pdfFetched.response, pdfFetched.finalUrl, fallbackStem, options.maxPdfBytes, signal, timeoutSignal);
  }

  return readValidatedPdf(response, finalUrl, fallbackStem, options.maxPdfBytes, signal, timeoutSignal);
}

async function readValidatedPdf(
  response: Response,
  finalUrl: URL,
  fallbackStem: string,
  maxPdfBytes: number,
  callerSignal: AbortSignal,
  timeoutSignal: AbortSignal,
): Promise<PaperDownloadResult> {
  const body = await readBoundedBytes(response, maxPdfBytes, callerSignal, timeoutSignal);
  if ("error" in body) return { ok: false, reason: body.error };
  if (!isPdfBytes(body.bytes)) return { ok: false, reason: "the link did not return a PDF file" };
  return { ok: true, fileName: choosePdfFileName(response.headers.get("content-disposition"), finalUrl, fallbackStem), bytes: body.bytes };
}

async function fetchWithRedirects(
  startUrl: URL,
  signal: AbortSignal,
  callerSignal: AbortSignal,
  timeoutSignal: AbortSignal,
): Promise<{ response: Response; finalUrl: URL } | { error: string }> {
  let currentUrl = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let response: Response;
    try {
      response = await fetch(currentUrl, { redirect: "manual", credentials: "omit", headers: REQUEST_HEADERS, signal });
    } catch (error) {
      return { error: describeFetchError(error, callerSignal, timeoutSignal) };
    }
    if (!REDIRECT_STATUSES.has(response.status)) return { response, finalUrl: currentUrl };

    await cancelBody(response);
    const location = response.headers.get("location");
    if (location === null || location.trim() === "") return { error: "the server redirected without a target address" };
    if (hop === MAX_REDIRECTS) return { error: "the link redirected too many times" };

    let resolved: URL;
    try {
      resolved = new URL(location, currentUrl);
    } catch {
      return { error: "the link redirected to an address that is not valid" };
    }
    const nextUrl = parseHttpUrl(resolved.href);
    if (nextUrl === undefined) return { error: "the link redirected to an address that is not http or https" };
    currentUrl = nextUrl;
  }
  return { error: "the link redirected too many times" };
}

async function readBoundedBytes(
  response: Response,
  maxBytes: number,
  callerSignal: AbortSignal,
  timeoutSignal: AbortSignal,
): Promise<{ bytes: Buffer } | { error: string }> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null) {
    const parsedLength = Number(contentLength);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      await cancelBody(response);
      return { error: "the file is too large" };
    }
  }
  if (response.body === null) return { bytes: Buffer.alloc(0) };

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { error: "the file is too large" };
      }
      chunks.push(value);
    }
    return { bytes: Buffer.concat(chunks, total) };
  } catch (error) {
    await reader.cancel().catch(() => {});
    return { error: describeFetchError(error, callerSignal, timeoutSignal) };
  } finally {
    reader.releaseLock();
  }
}

/**
 * Finds the first `<meta name="citation_pdf_url" content="...">` in an HTML page that resolves (against
 * the document's first `<base href>`, if present, or `pageUrl`) to a valid http or https URL.
 */
function findCitationPdfUrl(html: string, pageUrl: URL): URL | undefined {
  const document = parse(html);
  const baseUrl = findBaseUrl(document, pageUrl);
  for (const content of collectMetaContents(document, "citation_pdf_url")) {
    try {
      const resolved = parseHttpUrl(new URL(content, baseUrl).href);
      if (resolved !== undefined) return resolved;
    } catch {
      continue;
    }
  }
  return undefined;
}

function findBaseUrl(document: DefaultTreeAdapterTypes.Document, pageUrl: URL): URL {
  const baseHref = findFirstBaseHref(document);
  if (baseHref === undefined) return pageUrl;
  try {
    return parseHttpUrl(new URL(baseHref, pageUrl).href) ?? pageUrl;
  } catch {
    return pageUrl;
  }
}

function findFirstBaseHref(node: DefaultTreeAdapterTypes.ParentNode): string | undefined {
  for (const child of node.childNodes) {
    if (!("tagName" in child)) continue;
    if (child.tagName === "base") {
      const href = child.attrs.find((attr) => attr.name === "href")?.value.trim();
      if (href !== undefined) return href;
    }
    const nested = findFirstBaseHref(child);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

function collectMetaContents(node: DefaultTreeAdapterTypes.ParentNode, targetName: string): string[] {
  const contents: string[] = [];
  for (const child of node.childNodes) {
    if (!("tagName" in child)) continue;
    if (child.tagName === "meta") {
      const name = child.attrs.find((attr) => attr.name === "name")?.value.trim().toLowerCase();
      const content = child.attrs.find((attr) => attr.name === "content")?.value.trim();
      if (name === targetName && content !== undefined && content !== "") contents.push(content);
    }
    contents.push(...collectMetaContents(child, targetName));
  }
  return contents;
}

function isPdfBytes(bytes: Buffer): boolean {
  return bytes.byteLength >= PDF_HEADER_BYTES.length && PDF_HEADER_BYTES.every((byte, index) => bytes[index] === byte);
}

function parseMediaType(contentType: string | null): string {
  return (contentType ?? "").split(",")[0]!.split(";")[0]!.trim().toLowerCase();
}

function choosePdfFileName(contentDisposition: string | null, finalUrl: URL, fallbackStem: string): string {
  const fromHeader = parseContentDispositionFileName(contentDisposition);
  if (fromHeader !== undefined) {
    const sanitized = sanitizePdfFileName(fromHeader);
    if (sanitized !== undefined) return sanitized;
  }
  const lastSegment = finalUrl.pathname.split("/").filter((part) => part !== "").at(-1);
  if (lastSegment !== undefined) {
    const decoded = decodeSafely(lastSegment);
    const sanitized = sanitizePdfFileName(decoded);
    if (sanitized !== undefined) return sanitized;
  }
  return `${sanitizeStem(fallbackStem) || "paper"}.pdf`;
}

function parseContentDispositionFileName(header: string | null): string | undefined {
  if (header === null) return undefined;
  const extended = /filename\*\s*=\s*(?:utf-8|iso-8859-1)?'[^']*'([^;\s]+)/i.exec(header);
  if (extended !== null) return decodeSafely(extended[1]!);
  const quoted = /filename\s*=\s*"((?:\\.|[^"\\])*)"/i.exec(header);
  if (quoted !== null) return quoted[1]!.replace(/\\(.)/g, "$1");
  const unquoted = /filename\s*=\s*([^;\s]+)/i.exec(header);
  return unquoted?.[1];
}

function sanitizePdfFileName(raw: string): string | undefined {
  // Keep only the last path component so no directory separators or traversal segments survive.
  const base = raw.replace(/\\/g, "/").split("/").at(-1) ?? "";
  const withoutExtension = base.replace(/\.pdf$/i, "");
  const stem = sanitizeStem(withoutExtension);
  return stem === "" ? undefined : `${stem}.pdf`;
}

function sanitizeStem(raw: string): string {
  return raw
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/[/:*?"<>|]/g, "-")
    .replace(/^[.\s]+/, "")
    .replace(/[.\s]+$/, "");
}

function decodeSafely(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function describeFetchError(error: unknown, callerSignal: AbortSignal, timeoutSignal: AbortSignal): string {
  if (callerSignal.aborted) return "the download was cancelled";
  if (timeoutSignal.aborted) return "the download timed out";
  if (error instanceof Error) return error.cause instanceof Error ? error.cause.message : error.message;
  return String(error);
}

async function cancelBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {});
}
