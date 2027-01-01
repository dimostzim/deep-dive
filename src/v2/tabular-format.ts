// Browser-safe canonical tabular format helpers: delimiter sniffing, RFC-4180 parsing,
// preamble/R-row-name normalization, UTF-8/Windows-1252 decoding, gzip inspection,
// missing-value sentinels, and content-based input file-kind classification.

import type { InputFileKind } from "./types.ts";

export type TabularDelimiter = "," | "\t" | ";";
export type TabularTextEncoding = "utf-8" | "windows-1252";

export interface DecodedTextBuffer {
  text: string;
  encoding: TabularTextEncoding;
}

export interface TabularLayoutInfo {
  delimiter: TabularDelimiter;
  skippedPreambleLines: number;
  hasRRowNames: boolean;
  /** Character offset into the BOM-stripped text where the header row starts. */
  bodyStartOffset: number;
  headerCols: number;
  dataCols: number;
  isSingleColumnNumeric: boolean;
}

export interface PreparedTabularData {
  delimiter: TabularDelimiter;
  records: string[][];
  headers: string[];
  skippedPreambleLines: number;
  hasRRowNames: boolean;
}

export const SUPPORTED_TABULAR_DELIMITERS: readonly TabularDelimiter[] = [",", "\t", ";"];
export const MAX_TABULAR_FIELD_CHARS = 16 * 1024 * 1024;
export const MAX_DECOMPRESSED_GZIP_BYTES = 128 * 1024 * 1024;
export const MAX_STREAM_DECOMPRESSED_GZIP_BYTES = 2 * 1024 * 1024 * 1024;
export const GZIP_BOMB_CHECK_MIN_BYTES = 16 * 1024 * 1024;
export const MAX_GZIP_EXPANSION_RATIO = 100;

export class GzipDecompressionLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GzipDecompressionLimitError";
  }
}

export class Utf8StreamDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Utf8StreamDecodeError";
  }
}

export const MISSING_VALUE_SENTINELS: ReadonlySet<string> = new Set([
  "",
  "NA",
  "N/A",
  "NaN",
  "null",
  ".",
]);

const LOWERCASE_MISSING_SENTINELS: ReadonlySet<string> = new Set([
  "",
  "na",
  "n/a",
  "nan",
  "null",
  ".",
]);

export const NUMERIC_MISSING_VALUE_SENTINELS: ReadonlySet<string> = new Set([
  ...MISSING_VALUE_SENTINELS,
  "None",
]);

const LOWERCASE_NUMERIC_MISSING_SENTINELS: ReadonlySet<string> = new Set([
  ...LOWERCASE_MISSING_SENTINELS,
  "none",
]);

const BINARY_DATA_EXTENSIONS: ReadonlySet<string> = new Set([
  ".xlsx",
  ".xls",
  ".ods",
  ".parquet",
  ".h5ad",
  ".h5",
  ".hdf5",
  ".loom",
  ".rds",
  ".rda",
  ".rdata",
  ".npz",
  ".npy",
  ".feather",
  ".arrow",
  ".ipc",
  ".bam",
  ".cram",
  ".sam",
  ".bcf",
  ".vcf",
  ".fastq",
  ".fq",
  ".fasta",
  ".fa",
  ".fna",
  ".faa",
  ".bed",
  ".gff",
  ".gff3",
  ".gtf",
  ".mtx",
  ".nc",
  ".cdf",
  ".mat",
  ".sav",
  ".dta",
  ".sas7bdat",
  ".biom",
  ".mzml",
  ".mzxml",
  ".fcs",
  ".nii",
  ".json",
  ".jsonl",
  ".ndjson",
]);

const COMPRESSED_DATA_SUFFIXES: readonly string[] = [
  ".vcf.gz",
  ".fastq.gz",
  ".fq.gz",
  ".fasta.gz",
  ".fa.gz",
  ".fna.gz",
  ".faa.gz",
  ".bed.gz",
  ".gff.gz",
  ".gff3.gz",
  ".gtf.gz",
  ".mtx.gz",
  ".nii.gz",
  ".csv.gz",
  ".tsv.gz",
  ".tab.gz",
  ".sam.gz",
];

const INSPECTABLE_GZIP_INNER_EXTENSIONS: ReadonlySet<string> = new Set([
  ".txt",
  ".tsv",
  ".csv",
  ".tab",
  ".bed",
  ".vcf",
  ".fasta",
  ".fa",
  ".fna",
  ".faa",
  ".fastq",
  ".fq",
  ".gff",
  ".gff3",
  ".gtf",
  ".mtx",
  ".sam",
  ".json",
  ".jsonl",
  ".ndjson",
]);

const NOTES_EXTENSIONS: ReadonlySet<string> = new Set([
  ".md",
  ".markdown",
  ".txt",
  ".rst",
  ".rtf",
  ".doc",
  ".docx",
]);

const TABULAR_EXTENSIONS: ReadonlySet<string> = new Set([".csv", ".tsv", ".tab"]);

function getLowerBasename(filePathOrName: string): string {
  const normalized = filePathOrName.replace(/\\/g, "/").trim().toLowerCase();
  const slash = normalized.lastIndexOf("/");
  return slash >= 0 ? normalized.slice(slash + 1) : normalized;
}

function getLowerExtension(filePathOrName: string): string {
  const base = getLowerBasename(filePathOrName);
  const dot = base.lastIndexOf(".");
  return dot >= 0 ? base.slice(dot) : "";
}

export function stripGzipSuffix(filePathOrName: string): string {
  return filePathOrName.toLowerCase().endsWith(".gz") ? filePathOrName.slice(0, -3) : filePathOrName;
}

export function isInspectableGzipFileName(filePathOrName: string): boolean {
  if (!getLowerBasename(filePathOrName).endsWith(".gz")) return false;
  const innerExt = getLowerExtension(stripGzipSuffix(filePathOrName));
  return INSPECTABLE_GZIP_INNER_EXTENSIONS.has(innerExt);
}

export function isGzipBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

function delimiterHintFromFileName(filePathOrName?: string): "," | "\t" {
  if (!filePathOrName) return ",";
  const ext = getLowerExtension(stripGzipSuffix(filePathOrName));
  if (ext === ".tsv" || ext === ".tab") return "\t";
  return ",";
}

export function isMissingValueSentinel(raw: string): boolean {
  const trimmed = raw.trim();
  return MISSING_VALUE_SENTINELS.has(trimmed) || LOWERCASE_MISSING_SENTINELS.has(trimmed.toLowerCase());
}

/**
 * Returns true when `raw` is a missing-value sentinel for numeric parsing (includes Python's "None",
 * which must remain a valid categorical/group label such as a "None" treatment arm).
 */
export function isNumericMissingValueSentinel(raw: string): boolean {
  const trimmed = raw.trim();
  return (
    NUMERIC_MISSING_VALUE_SENTINELS.has(trimmed) ||
    LOWERCASE_NUMERIC_MISSING_SENTINELS.has(trimmed.toLowerCase())
  );
}

const NON_DECIMAL_NUMERIC_PREFIX_RE = /^[+-]?0[xbo]/i;

export function parseNumericCell(raw: string): number | null {
  const trimmed = raw.trim();
  if (isNumericMissingValueSentinel(trimmed)) return null;
  if (NON_DECIMAL_NUMERIC_PREFIX_RE.test(trimmed)) return null;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : null;
}

export function isNumericCell(raw: string): boolean {
  return parseNumericCell(raw) !== null;
}

/**
 * Normalizes raw tabular header names into canonical, unique, non-empty column names:
 * - empty / whitespace-only headers become `__unnamed_<index>` (e.g. `__unnamed_0`)
 * - duplicate headers receive deterministic `__2`, `__3`, ... suffixes
 */
export function normalizeTabularHeaders(rawHeaders: readonly string[]): string[] {
  const trimmed = rawHeaders.map((raw, idx) => {
    const clean = raw.trim();
    return clean.length > 0 ? clean : `__unnamed_${idx}`;
  });
  const used = new Set<string>();
  const occurrences = new Map<string, number>();
  const out: string[] = [];

  for (const base of trimmed) {
    const prevCount = occurrences.get(base) ?? 0;
    if (prevCount === 0 && !used.has(base)) {
      occurrences.set(base, 1);
      used.add(base);
      out.push(base);
      continue;
    }
    let suffix = Math.max(2, prevCount + 1);
    let candidate = `${base}__${suffix}`;
    while (used.has(candidate)) {
      suffix += 1;
      candidate = `${base}__${suffix}`;
    }
    occurrences.set(base, suffix);
    used.add(candidate);
    out.push(candidate);
  }
  return out;
}

export type QuotedTsvFieldStartDecision = "yes" | "no" | "need-more" | "too-large" | "unclosed";

/**
 * Determines whether an opening `"` at the start of a TSV field closes before `\t`, `\r`, `\n`,
 * or EOF (treating bare quote prefixes like `"A" allele` as literal unquoted text), scanning
 * continuously across chunk boundaries up to `maxFieldChars` (default 16 MiB).
 * Never falls back to literal text merely because the closing quote lies in a later chunk:
 * returns `"too-large"` past `maxFieldChars` and `"unclosed"` if EOF is reached without closing.
 */
export function checkQuotedTsvFieldStart(
  text: string,
  startQuoteIdx: number,
  isEof: boolean,
  maxFieldChars = MAX_TABULAR_FIELD_CHARS,
): QuotedTsvFieldStartDecision {
  let j = startQuoteIdx + 1;
  let fieldLen = 0;
  while (j < text.length) {
    const q = text.indexOf('"', j);
    if (q === -1) {
      fieldLen += text.length - j;
      if (fieldLen > maxFieldChars) {
        return "too-large";
      }
      return isEof ? "unclosed" : "need-more";
    }
    fieldLen += q - j;
    if (fieldLen > maxFieldChars) {
      return "too-large";
    }
    if (q + 1 >= text.length) {
      return isEof ? "yes" : "need-more";
    }
    if (text[q + 1] === '"') {
      fieldLen += 1;
      if (fieldLen > maxFieldChars) {
        return "too-large";
      }
      j = q + 2;
      continue;
    }
    let k = q + 1;
    while (k < text.length && text[k] === " ") {
      k += 1;
    }
    if (k >= text.length) {
      return isEof ? "yes" : "need-more";
    }
    return text[k] === "\t" || text[k] === "\r" || text[k] === "\n" ? "yes" : "no";
  }
  return isEof ? "unclosed" : "need-more";
}

/**
 * RFC-4180 delimited tabular parser supporting `,`, `\t`, and `;`, quoted fields, escaped quotes,
 * embedded newlines, CRLF/LF line endings, UTF-8 BOM, and blank trailing lines.
 * For tab-delimited TSV files, bare quotes inside unquoted fields (e.g. `5"UTR` or `gene "A"`)
 * are preserved as literal characters while still supporting RFC-4180 quoted TSV fields up to 16 MiB.
 */
export function parseTabularRecords(rawText: string, delimiter: TabularDelimiter = ","): string[][] {
  const formatLabel = delimiter === "\t" ? "TSV" : "CSV";
  const text = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
  const records: Array<{ fields: string[]; hadQuotedField: boolean }> = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let fieldStartedQuoted = false;
  let fieldClosedQuote = false;
  let rowHadQuotedField = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          if (field.length > MAX_TABULAR_FIELD_CHARS) {
            throw new Error(`Malformed ${formatLabel}: quoted field exceeds maximum size of ${MAX_TABULAR_FIELD_CHARS} characters`);
          }
          i += 2;
          continue;
        }
        inQuotes = false;
        fieldClosedQuote = true;
        i += 1;
        continue;
      }
      field += ch;
      if (field.length > MAX_TABULAR_FIELD_CHARS) {
        throw new Error(`Malformed ${formatLabel}: quoted field exceeds maximum size of ${MAX_TABULAR_FIELD_CHARS} characters`);
      }
      i += 1;
      continue;
    }

    if (fieldClosedQuote) {
      if (ch === delimiter) {
        row.push(field);
        field = "";
        fieldStartedQuoted = false;
        fieldClosedQuote = false;
        i += 1;
        continue;
      }
      if (ch === "\r" || ch === "\n") {
        row.push(field);
        field = "";
        fieldStartedQuoted = false;
        fieldClosedQuote = false;
        records.push({ fields: row, hadQuotedField: rowHadQuotedField });
        row = [];
        rowHadQuotedField = false;
        if (ch === "\r" && text[i + 1] === "\n") {
          i += 2;
        } else {
          i += 1;
        }
        continue;
      }
      if (ch === " " || (delimiter !== "\t" && ch === "\t")) {
        i += 1;
        continue;
      }
      throw new Error(`Malformed ${formatLabel}: unexpected character "${ch}" after closing quote`);
    }

    if (ch === '"') {
      if (field.length === 0 && !fieldStartedQuoted) {
        if (delimiter !== "\t") {
          inQuotes = true;
          fieldStartedQuoted = true;
          rowHadQuotedField = true;
          i += 1;
          continue;
        }
        const decision = checkQuotedTsvFieldStart(text, i, true);
        if (decision === "too-large") {
          throw new Error(`Malformed TSV: quoted field exceeds maximum size of ${MAX_TABULAR_FIELD_CHARS} characters`);
        }
        if (decision === "unclosed") {
          const nonBlankCount = records.filter(
            (rec) => rec.hadQuotedField || !(rec.fields.length === 1 && rec.fields[0]!.trim() === ""),
          ).length;
          throw new Error(`Malformed TSV: unclosed quoted field (row ${nonBlankCount + 1})`);
        }
        if (decision === "yes") {
          inQuotes = true;
          fieldStartedQuoted = true;
          rowHadQuotedField = true;
          i += 1;
          continue;
        }
        field += ch;
        i += 1;
        continue;
      }
      if (delimiter === "\t") {
        field += ch;
        if (field.length > MAX_TABULAR_FIELD_CHARS) {
          throw new Error(`Malformed ${formatLabel}: field exceeds maximum size of ${MAX_TABULAR_FIELD_CHARS} characters`);
        }
        i += 1;
        continue;
      }
      throw new Error(`Malformed ${formatLabel}: unexpected quote inside unquoted field`);
    }
    if (ch === delimiter) {
      row.push(field);
      field = "";
      fieldStartedQuoted = false;
      i += 1;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      row.push(field);
      field = "";
      fieldStartedQuoted = false;
      records.push({ fields: row, hadQuotedField: rowHadQuotedField });
      row = [];
      rowHadQuotedField = false;
      if (ch === "\r" && text[i + 1] === "\n") {
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    field += ch;
    if (field.length > MAX_TABULAR_FIELD_CHARS) {
      throw new Error(`Malformed ${formatLabel}: field exceeds maximum size of ${MAX_TABULAR_FIELD_CHARS} characters`);
    }
    i += 1;
  }

  if (inQuotes) {
    throw new Error(`Malformed ${formatLabel}: unclosed quoted field`);
  }
  if (field.length > 0 || row.length > 0 || fieldStartedQuoted) {
    row.push(field);
    records.push({ fields: row, hadQuotedField: rowHadQuotedField });
  }

  return records
    .filter((rec) => rec.hadQuotedField || !(rec.fields.length === 1 && rec.fields[0]!.trim() === ""))
    .map((rec) => rec.fields);
}

const SNIFF_SAMPLE_MAX_CHARS = 64 * 1024;
const ADAPTIVE_SAMPLE_MAX_BYTES = 16 * 1024 * 1024;
const ADAPTIVE_SAMPLE_STEPS = [256 * 1024, 1024 * 1024, 4 * 1024 * 1024, ADAPTIVE_SAMPLE_MAX_BYTES] as const;
const DETECTOR_SAMPLE_MAX_RECORDS = 30;
const GZIP_INSPECT_MAX_BYTES = 256 * 1024;
const TABULAR_PREFIX_INITIAL_BYTES = GZIP_INSPECT_MAX_BYTES;
const MAX_LEADING_HASH_LINES = 200;
const R_ROW_NAME_HEADER = "__row_name";

interface SampleParseEvaluation {
  delimiter: TabularDelimiter;
  valid: boolean;
  headerCols: number;
  dataCols: number;
  rowCount: number;
  consistentRows: number;
  consistencyRatio: number;
  hasMultipleCols: boolean;
  hasRRowNames: boolean;
  records: string[][];
}

function sliceStringToMaxUtf8Bytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  // Fast path: every UTF-16 code unit encodes to at most 3 UTF-8 bytes (surrogate pairs are 2 units -> 4 bytes).
  if (text.length * 3 <= maxBytes) {
    return { text, truncated: false };
  }
  let bytes = 0;
  let i = 0;
  const len = text.length;
  while (i < len) {
    const code = text.charCodeAt(i);
    let charBytes: number;
    let step = 1;
    if (code < 0x80) {
      charBytes = 1;
    } else if (code < 0x800) {
      charBytes = 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        charBytes = 4;
        step = 2;
      } else {
        charBytes = 3;
      }
    } else {
      charBytes = 3;
    }
    if (bytes + charBytes > maxBytes) {
      return { text: text.slice(0, i), truncated: true };
    }
    bytes += charBytes;
    i += step;
  }
  return { text, truncated: false };
}

function boundTextToAdaptiveSampleBytes(rawText: string): { clean: string; truncated: boolean } {
  const hasBom = rawText.startsWith("\uFEFF");
  const bomStripped = hasBom ? rawText.slice(1) : rawText;
  // Match readTabularPrefixDecoded's raw byte ceiling (UTF-8 BOM consumes 3 bytes when present).
  const maxContentBytes = hasBom ? ADAPTIVE_SAMPLE_MAX_BYTES - 3 : ADAPTIVE_SAMPLE_MAX_BYTES;
  const bounded = sliceStringToMaxUtf8Bytes(bomStripped, maxContentBytes);
  return { clean: bounded.text, truncated: bounded.truncated };
}

function sliceSampleForSniffing(
  rawText: string,
  maxLines = 25,
  maxChars = SNIFF_SAMPLE_MAX_CHARS,
  wasTruncated = false,
  delimiter: TabularDelimiter = ",",
): string {
  const clean = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
  const effectiveMaxChars = Math.max(maxChars, SNIFF_SAMPLE_MAX_CHARS);
  const slicedByMaxChars = clean.length > effectiveMaxChars;
  const capped = slicedByMaxChars ? clean.slice(0, effectiveMaxChars) : clean;
  const isEof = !wasTruncated && !slicedByMaxChars;
  // Walk up to maxLines complete records outside quotes so a truncated quote or partial trailing line
  // at the sample boundary doesn't falsely fail sniffing or column-count consistency.
  let inQuotes = false;
  let atFieldStart = true;
  let lineBreaks = 0;
  let lastSafeEnd = 0;
  for (let i = 0; i < capped.length; i += 1) {
    const ch = capped[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (capped[i + 1] === '"') {
          i += 1;
          continue;
        }
        inQuotes = false;
      }
      continue;
    }
    if (ch === '"' && atFieldStart) {
      atFieldStart = false;
      if (delimiter === "\t") {
        const decision = checkQuotedTsvFieldStart(capped, i, isEof);
        if (decision === "yes" || decision === "need-more") {
          inQuotes = true;
        }
      } else {
        inQuotes = true;
      }
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && capped[i + 1] === "\n") {
        i += 1;
      }
      lineBreaks += 1;
      lastSafeEnd = i + 1;
      atFieldStart = true;
      if (lineBreaks >= maxLines) {
        return capped.slice(0, lastSafeEnd);
      }
      continue;
    }
    if (ch === delimiter) {
      atFieldStart = true;
      continue;
    }
    atFieldStart = false;
  }
  if ((wasTruncated || slicedByMaxChars) && lastSafeEnd > 0) {
    return capped.slice(0, lastSafeEnd);
  }
  return capped;
}

function isSimpleNumericLiteral(cell: string): boolean {
  const trimmed = cell.trim();
  if (trimmed.length === 0) return false;
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed);
}

const PROSE_CLAUSE_WORD_RE =
  /\b(?:was|were|are|have|has|had|this|that|there|here|they|their|however|therefore|because|although|while|when|where|which|evidence|improvement|concluded|observed|tested|showed|found|seen)\b/i;
const ENTITY_ROW_ID_RE = /^[A-Za-z]{1,10}[-_]?\d+$/;
const TITLE_METADATA_TOKEN_RE = /(?:^|\s)\d+(?:\.\d+)*(?:\s|$)|[:;!?]/;

function looksLikeAbbreviatedHeaderCell(cell: string): boolean {
  const trimmed = cell.trim();
  if (trimmed.length === 0 || trimmed.length > 36) return false;
  if (!trimmed.endsWith(".")) return false;
  if (PROSE_CLAUSE_WORD_RE.test(trimmed)) return false;
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length < 1 || words.length > 4) return false;
  const lastWord = words[words.length - 1]!;
  // Accept short abbreviations such as "No.", "Dev.", "Avg.", "Wt.", "S.E.M."
  return /^[A-Za-z]{1,5}\.$/.test(lastWord) || /^[A-Za-z](?:\.[A-Za-z])+\.$/.test(lastWord);
}

function looksLikeQuestionHeaderCell(cell: string): boolean {
  const trimmed = cell.trim();
  if (trimmed.length === 0 || trimmed.length > 48) return false;
  if (!trimmed.endsWith("?")) return false;
  if (/[.!]/.test(trimmed)) return false;
  const words = trimmed.split(/\s+/).filter(Boolean);
  return words.length >= 1 && words.length <= 5;
}

function looksLikeProseSentenceCell(cell: string, allowAbbreviatedHeaders = false): boolean {
  const trimmed = cell.trim();
  if (trimmed.length === 0) return false;
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length < 2) return false;
  if (trimmed.endsWith("?")) {
    if (allowAbbreviatedHeaders && looksLikeQuestionHeaderCell(trimmed)) {
      return false;
    }
    return true;
  }
  if (trimmed.endsWith("!")) return true;
  if (trimmed.endsWith(".")) {
    if (allowAbbreviatedHeaders && looksLikeAbbreviatedHeaderCell(trimmed)) {
      return false;
    }
    return true;
  }
  return false;
}

function headerRowLooksValid(headerCells: readonly string[], allowAbbreviatedHeaders: boolean): boolean {
  if (headerCells.length === 0) return false;
  const headerWordCounts = headerCells.map((cell) => cell.trim().split(/\s+/).filter(Boolean).length);
  const avgHeaderWords = headerWordCounts.reduce((sum, n) => sum + n, 0) / headerCells.length;
  if (avgHeaderWords > 5) return false;
  for (let i = 0; i < headerCells.length; i += 1) {
    const trimmed = headerCells[i]!.trim();
    if (looksLikeProseSentenceCell(trimmed, allowAbbreviatedHeaders)) return false;
    if (trimmed.length > 60 && headerWordCounts[i]! >= 6) return false;
  }
  return true;
}

function rowLooksLikeHeaderNames(cells: readonly string[], allowAbbreviatedHeaders = true): boolean {
  if (cells.length === 0) return false;
  const nonEmpty = cells.map((c) => c.trim()).filter((c) => c.length > 0);
  if (nonEmpty.length === 0) return false;
  if (nonEmpty.every((c) => isSimpleNumericLiteral(c))) return false;
  return headerRowLooksValid(cells, allowAbbreviatedHeaders);
}

function evaluateDelimiterCandidate(sample: string, delimiter: TabularDelimiter): SampleParseEvaluation {
  try {
    const records = parseTabularRecords(sample, delimiter);
    if (records.length === 0) {
      return {
        delimiter,
        valid: false,
        headerCols: 0,
        dataCols: 0,
        rowCount: 0,
        consistentRows: 0,
        consistencyRatio: 0,
        hasMultipleCols: false,
        hasRRowNames: false,
        records: [],
      };
    }
    const headerRow = records[0]!;
    const headerCols = headerRow.length;
    const dataRows = records.slice(1);
    let consistentRows = 0;
    for (const row of records) {
      if (row.length === headerCols) consistentRows += 1;
    }
    const exactRatio = consistentRows / records.length;

    // MF #1b: R write.table row names — header has N >= 1 fields and >= 90% of data rows have N + 1 fields,
    // excluding trailing-delimiter artifacts where every extra N+1 trailing cell is blank.
    if (dataRows.length >= 1 && headerCols >= 1) {
      let rRowNameMatches = 0;
      let trailingEmptyExtraCount = 0;
      for (const row of dataRows) {
        if (row.length === headerCols + 1) {
          rRowNameMatches += 1;
          if (row[row.length - 1]!.trim().length === 0) {
            trailingEmptyExtraCount += 1;
          }
        }
      }
      const rRowRatio = rRowNameMatches / dataRows.length;
      const isTrailingDelimiterArtifact =
        rRowNameMatches > 0 && trailingEmptyExtraCount === rRowNameMatches;
      const isDecimalCommaSingleCol =
        delimiter === "," &&
        headerCols === 1 &&
        rRowNameMatches > 0 &&
        dataRows.every(
          (row) =>
            row.length !== 2 ||
            (/^-?\d+$/.test((row[0] ?? "").trim()) && /^\d+$/.test((row[1] ?? "").trim())),
        ) &&
        !sample
          .split(/\r?\n/)
          .slice(1)
          .some((line) => line.trimStart().startsWith('"'));
      const shouldPreferRRowNames =
        rRowRatio >= 0.9 &&
        !isTrailingDelimiterArtifact &&
        !isDecimalCommaSingleCol &&
        rowLooksLikeHeaderNames(headerRow, true) &&
        (headerCols < 2 || exactRatio < 0.9);
      if (shouldPreferRRowNames) {
        return {
          delimiter,
          valid: true,
          headerCols,
          dataCols: headerCols + 1,
          rowCount: records.length,
          consistentRows: rRowNameMatches + 1,
          consistencyRatio: rRowRatio,
          hasMultipleCols: headerCols + 1 >= 2,
          hasRRowNames: true,
          records,
        };
      }
    }

    return {
      delimiter,
      valid: true,
      headerCols,
      dataCols: headerCols,
      rowCount: records.length,
      consistentRows,
      consistencyRatio: exactRatio,
      hasMultipleCols: headerCols >= 2,
      hasRRowNames: false,
      records,
    };
  } catch {
    return {
      delimiter,
      valid: false,
      headerCols: 0,
      dataCols: 0,
      rowCount: 0,
      consistentRows: 0,
      consistencyRatio: 0,
      hasMultipleCols: false,
      hasRRowNames: false,
      records: [],
    };
  }
}

interface LeadingScanResult {
  bodyStartOffset: number;
  skippedLines: number;
  lastHashLineStart: number | undefined;
  lastHashSkippedLines: number;
}

function scanLeadingHashLines(cleanText: string, maxHashLines = MAX_LEADING_HASH_LINES): LeadingScanResult {
  let pos = 0;
  let skippedLines = 0;
  let hashLines = 0;
  let lastHashLineStart: number | undefined;
  let lastHashSkippedLines = 0;
  const len = cleanText.length;

  while (pos < len && hashLines < maxHashLines) {
    let lineEnd = pos;
    while (lineEnd < len && cleanText[lineEnd] !== "\n" && cleanText[lineEnd] !== "\r") {
      lineEnd += 1;
    }
    const line = cleanText.slice(pos, lineEnd);
    const trimmed = line.trim();
    let nextPos = lineEnd;
    if (nextPos < len) {
      if (cleanText[nextPos] === "\r" && cleanText[nextPos + 1] === "\n") {
        nextPos += 2;
      } else {
        nextPos += 1;
      }
    }
    if (trimmed.length === 0) {
      pos = nextPos;
      skippedLines += 1;
      continue;
    }
    if (trimmed.startsWith("#")) {
      lastHashLineStart = pos;
      lastHashSkippedLines = skippedLines;
      pos = nextPos;
      skippedLines += 1;
      hashLines += 1;
      continue;
    }
    break;
  }

  return {
    bodyStartOffset: pos,
    skippedLines,
    lastHashLineStart,
    lastHashSkippedLines,
  };
}

function findNextLineStart(text: string, startOffset: number): number | null {
  let i = startOffset;
  const len = text.length;
  while (i < len && text[i] !== "\n" && text[i] !== "\r") {
    i += 1;
  }
  if (i >= len) return null;
  if (text[i] === "\r" && text[i + 1] === "\n") {
    return i + 2;
  }
  return i + 1;
}

interface LayoutCandidate {
  evalResult: SampleParseEvaluation;
  bodyStartOffset: number;
  skippedPreambleLines: number;
  skippedTitleLine: boolean;
}

function evaluateLayoutForDelimiter(
  cleanText: string,
  delimiter: TabularDelimiter,
  wasTruncated: boolean,
): LayoutCandidate | null {
  const hashScan = scanLeadingHashLines(cleanText);
  const afterHashText = cleanText.slice(hashScan.bodyStartOffset);
  if (afterHashText.trim().length === 0) return null;

  // cleanText is already UTF-8 byte-bounded to ADAPTIVE_SAMPLE_MAX_BYTES by detectTabularLayout,
  // matching readTabularPrefixDecoded's 16 MiB adaptive ceiling for both ASCII and multi-byte UTF-8 text.
  const sampleMaxCharsForOffset = (offset: number): number =>
    Math.max(SNIFF_SAMPLE_MAX_CHARS, cleanText.length - offset);

  const sampleAfterHash = sliceSampleForSniffing(
    afterHashText,
    DETECTOR_SAMPLE_MAX_RECORDS,
    sampleMaxCharsForOffset(hashScan.bodyStartOffset),
    wasTruncated,
    delimiter,
  );
  if (sampleAfterHash.trim().length === 0) return null;

  // 1. Check whether the immediately preceding `#` line is actually the table header (same width as data rows below),
  //    e.g. `#SampleID\tGroup\tValue\nS1\tA\t1.2`, rather than a metadata comment like `# Program:featureCounts...`.
  if (hashScan.lastHashLineStart !== undefined) {
    const withLastHashText = cleanText.slice(hashScan.lastHashLineStart);
    const sampleWithHash = sliceSampleForSniffing(
      withLastHashText,
      DETECTOR_SAMPLE_MAX_RECORDS,
      sampleMaxCharsForOffset(hashScan.lastHashLineStart),
      wasTruncated,
      delimiter,
    );
    const evalWithHash = evaluateDelimiterCandidate(sampleWithHash, delimiter);
    if (
      evalWithHash.valid &&
      !evalWithHash.hasRRowNames &&
      evalWithHash.hasMultipleCols &&
      evalWithHash.rowCount >= 2 &&
      evalWithHash.consistencyRatio >= 0.9
    ) {
      const hashHeader = evalWithHash.records[0]!;
      const dataRowsAfterHash = evalWithHash.records.slice(1);
      const firstDataRow = dataRowsAfterHash[0]!;
      const firstHashCell = (hashHeader[0] ?? "").trim();
      const hashFirstCellLooksLikeComment =
        firstHashCell === "#" ||
        firstHashCell.startsWith("##") ||
        /^#\s/.test(firstHashCell) ||
        /[:=]/.test(firstHashCell);
      const firstDataHasNumeric = firstDataRow.some((cell) => isSimpleNumericLiteral(cell));
      const laterDataHasNumeric = dataRowsAfterHash
        .slice(1)
        .some((row) => row.some((cell) => isSimpleNumericLiteral(cell)));
      const firstRowLooksLikeSeparateHeader =
        hashFirstCellLooksLikeComment &&
        !firstDataHasNumeric &&
        laterDataHasNumeric &&
        !firstDataRow.some((cell) => isNumericMissingValueSentinel(cell)) &&
        rowLooksLikeHeaderNames(firstDataRow, true);
      const hashHeaderHasNumeric = hashHeader.some((cell) => isSimpleNumericLiteral(cell));
      if (!hashHeaderHasNumeric && !firstRowLooksLikeSeparateHeader && rowLooksLikeHeaderNames(hashHeader, true)) {
        return {
          evalResult: evalWithHash,
          bodyStartOffset: hashScan.lastHashLineStart,
          skippedPreambleLines: hashScan.lastHashSkippedLines,
          skippedTitleLine: false,
        };
      }
    }
  }

  // 2. Check R write.table row names BEFORE plate-reader title lines when row 0 has 1 header name
  //    and row 1..N have 2 fields, unless row 1 clearly looks like column headers (no numeric or
  //    missing-value cells) above numeric data or under a multi-word/prose title line (even if quoted).
  const directEval = evaluateDelimiterCandidate(sampleAfterHash, delimiter);
  const firstLineEnd = findNextLineStart(cleanText, hashScan.bodyStartOffset);
  const firstLineRaw =
    firstLineEnd !== null && firstLineEnd < cleanText.length
      ? cleanText.slice(hashScan.bodyStartOffset, firstLineEnd).replace(/[\r\n]+$/, "")
      : "";
  if (
    directEval.valid &&
    directEval.hasRRowNames &&
    directEval.hasMultipleCols &&
    directEval.rowCount >= 2 &&
    directEval.consistencyRatio >= 0.9
  ) {
    let preferRRowNames = directEval.headerCols >= 2;
    if (!preferRRowNames) {
      const row0Cell = (directEval.records[0]?.[0] ?? "").trim();
      const row1 = directEval.records[1] ?? [];
      const laterRows = directEval.records.slice(2);
      const row1HasNumeric = row1.some((cell) => isSimpleNumericLiteral(cell));
      const row1HasMissing = row1.some((cell) => isNumericMissingValueSentinel(cell));
      const row1LooksLikeHeader = !row1HasNumeric && !row1HasMissing && rowLooksLikeHeaderNames(row1, true);
      const laterRowsHaveNumeric = laterRows.some((row) => row.some((cell) => isSimpleNumericLiteral(cell)));
      const row0Words = row0Cell.split(/\s+/).filter(Boolean);
      const row0LooksLikeTitle =
        row0Words.length >= 3 ||
        looksLikeProseSentenceCell(row0Cell, false) ||
        (row0Words.length >= 2 && TITLE_METADATA_TOKEN_RE.test(row0Cell));
      const row1FirstCell = (row1[0] ?? "").trim();
      const row2FirstCell = (laterRows[0]?.[0] ?? "").trim();
      const row3FirstCell = (laterRows[1]?.[0] ?? "").trim();
      const row1FirstLooksLikeEntityId =
        ENTITY_ROW_ID_RE.test(row1FirstCell) &&
        (laterRows.length === 0 || !laterRowsHaveNumeric || ENTITY_ROW_ID_RE.test(row2FirstCell));
      const laterRowsStartWithEntityIds =
        laterRows.length > 0 &&
        ENTITY_ROW_ID_RE.test(row2FirstCell) &&
        (laterRows.length < 2 || ENTITY_ROW_ID_RE.test(row3FirstCell));
      preferRRowNames =
        !row1LooksLikeHeader ||
        row1FirstLooksLikeEntityId ||
        (!laterRowsHaveNumeric && !row0LooksLikeTitle && !laterRowsStartWithEntityIds);
    }
    if (preferRRowNames) {
      return {
        evalResult: directEval,
        bodyStartOffset: hashScan.bodyStartOffset,
        skippedPreambleLines: hashScan.skippedLines,
        skippedTitleLine: false,
      };
    }
  }

  // 3. Check MF #1h: Plate-reader single title line (1 field, no delimiter) before a consistent >= 2-col table.
  if (firstLineEnd !== null && firstLineEnd < cleanText.length) {
    let firstLineSingleField = false;
    try {
      const firstLineRecs = parseTabularRecords(firstLineRaw, delimiter);
      firstLineSingleField = firstLineRecs.length === 1 && firstLineRecs[0]!.length === 1 && !firstLineRaw.includes(delimiter);
    } catch {
      firstLineSingleField = false;
    }
    if (firstLineSingleField) {
      const afterTitleText = cleanText.slice(firstLineEnd);
      const sampleAfterTitle = sliceSampleForSniffing(
        afterTitleText,
        DETECTOR_SAMPLE_MAX_RECORDS,
        sampleMaxCharsForOffset(firstLineEnd),
        wasTruncated,
        delimiter,
      );
      const evalAfterTitle = evaluateDelimiterCandidate(sampleAfterTitle, delimiter);
      if (
        evalAfterTitle.valid &&
        evalAfterTitle.hasMultipleCols &&
        evalAfterTitle.rowCount >= 2 &&
        evalAfterTitle.consistencyRatio >= 0.9
      ) {
        const titleTableHeader = evalAfterTitle.records[0]!;
        const titleTableData = evalAfterTitle.records.slice(1);
        const headerHasNumeric = titleTableHeader.some((cell) => isSimpleNumericLiteral(cell));
        const headerHasMissingSentinel = titleTableHeader.some(
          (cell) => cell.trim().length > 0 && isNumericMissingValueSentinel(cell),
        );
        const dataHasNumeric = titleTableData.some((row) => row.some((cell) => isSimpleNumericLiteral(cell)));
        const validHeader = rowLooksLikeHeaderNames(titleTableHeader, true);
        if (!headerHasNumeric && !headerHasMissingSentinel && validHeader && (dataHasNumeric || titleTableData.length >= 2)) {
          return {
            evalResult: evalAfterTitle,
            bodyStartOffset: firstLineEnd,
            skippedPreambleLines: hashScan.skippedLines + 1,
            skippedTitleLine: true,
          };
        }
      }
    }
  }

  // 4. Direct table starting right after leading `#` comment lines.
  if (directEval.valid) {
    return {
      evalResult: directEval,
      bodyStartOffset: hashScan.bodyStartOffset,
      skippedPreambleLines: hashScan.skippedLines,
      skippedTitleLine: false,
    };
  }
  return null;
}

function looksLikeSingleColumnNumericTable(sampleText: string, delimiter: TabularDelimiter): boolean {
  let records: string[][];
  try {
    records = parseTabularRecords(sampleText, delimiter);
  } catch {
    return false;
  }
  if (records.length < 3) return false;
  if (records.some((r) => r.length !== 1)) return false;
  const header = (records[0]![0] ?? "").trim();
  if (header.length === 0 || header.length > 40) return false;
  if (header.startsWith("#") || /^[-*]\s/.test(header)) return false;
  if (isSimpleNumericLiteral(header)) return false;
  const headerWords = header.split(/\s+/).filter(Boolean);
  if (headerWords.length > 3) return false;
  if (looksLikeProseSentenceCell(header, true)) return false;

  const dataRows = records.slice(1);
  let numericCount = 0;
  for (const row of dataRows) {
    const cell = (row[0] ?? "").trim();
    if (isNumericCell(cell)) {
      numericCount += 1;
    }
  }
  return numericCount >= 2 && numericCount / dataRows.length >= 0.8;
}

/**
 * Inspects tabular text to resolve its delimiter, preamble lines to skip (leading `#` metadata comments
 * up to 200 lines or a single plate-reader title line), and whether it uses R `write.table` row names.
 */
export function detectTabularLayout(
  sampleText: string,
  filePathOrName?: string,
  explicitDelimiter?: TabularDelimiter,
  options?: { wasTruncated?: boolean },
): TabularLayoutInfo {
  const hint = explicitDelimiter ?? delimiterHintFromFileName(filePathOrName);
  const { clean, truncated: hitByteCap } = boundTextToAdaptiveSampleBytes(sampleText);
  const wasTruncated = (options?.wasTruncated ?? false) || hitByteCap;
  const hashScan = scanLeadingHashLines(clean);

  if (clean.trim().length === 0) {
    return {
      delimiter: hint,
      skippedPreambleLines: 0,
      hasRRowNames: false,
      bodyStartOffset: 0,
      headerCols: 0,
      dataCols: 0,
      isSingleColumnNumeric: false,
    };
  }

  const delimitersToTry: readonly TabularDelimiter[] =
    explicitDelimiter !== undefined ? [explicitDelimiter] : SUPPORTED_TABULAR_DELIMITERS;

  const multiColCandidates: LayoutCandidate[] = [];
  for (const delim of delimitersToTry) {
    const cand = evaluateLayoutForDelimiter(clean, delim, wasTruncated);
    if (cand !== null && cand.evalResult.valid && cand.evalResult.hasMultipleCols) {
      multiColCandidates.push(cand);
    }
  }

  if (multiColCandidates.length > 0) {
    multiColCandidates.sort((a, b) => {
      const aFull = a.evalResult.rowCount >= 2 && a.evalResult.consistencyRatio === 1 ? 1 : 0;
      const bFull = b.evalResult.rowCount >= 2 && b.evalResult.consistencyRatio === 1 ? 1 : 0;
      if (bFull !== aFull) return bFull - aFull;
      if (b.evalResult.consistencyRatio !== a.evalResult.consistencyRatio) {
        return b.evalResult.consistencyRatio - a.evalResult.consistencyRatio;
      }
      // Always prefer a consistent layout that keeps row 0 over one that skips row 0 as a title line,
      // and prefer an ordinary non-synthetic layout over one requiring synthetic R row names.
      const aTitleSkip = a.skippedTitleLine ? 1 : 0;
      const bTitleSkip = b.skippedTitleLine ? 1 : 0;
      if (aTitleSkip !== bTitleSkip) return aTitleSkip - bTitleSkip;
      const aRRow = a.evalResult.hasRRowNames ? 1 : 0;
      const bRRow = b.evalResult.hasRRowNames ? 1 : 0;
      if (aRRow !== bRRow) return aRRow - bRRow;
      if (b.evalResult.dataCols !== a.evalResult.dataCols) {
        return b.evalResult.dataCols - a.evalResult.dataCols;
      }
      const aHint = a.evalResult.delimiter === hint ? 1 : 0;
      const bHint = b.evalResult.delimiter === hint ? 1 : 0;
      return bHint - aHint;
    });

    const chosen = multiColCandidates[0]!;
    return {
      delimiter: chosen.evalResult.delimiter,
      skippedPreambleLines: chosen.skippedPreambleLines,
      hasRRowNames: chosen.evalResult.hasRRowNames,
      bodyStartOffset: chosen.bodyStartOffset,
      headerCols: chosen.evalResult.headerCols,
      dataCols: chosen.evalResult.dataCols,
      isSingleColumnNumeric: false,
    };
  }

  const afterHash = clean.slice(hashScan.bodyStartOffset);
  const singleSample = sliceSampleForSniffing(
    afterHash,
    DETECTOR_SAMPLE_MAX_RECORDS,
    Math.max(SNIFF_SAMPLE_MAX_CHARS, afterHash.length),
    wasTruncated,
    hint,
  );
  const isSingleColNum = looksLikeSingleColumnNumericTable(singleSample, hint);

  return {
    delimiter: hint,
    skippedPreambleLines: hashScan.skippedLines,
    hasRRowNames: false,
    bodyStartOffset: hashScan.bodyStartOffset,
    headerCols: singleSample.trim().length > 0 ? 1 : 0,
    dataCols: singleSample.trim().length > 0 ? 1 : 0,
    isSingleColumnNumeric: isSingleColNum,
  };
}

/**
 * Prepares raw tabular text in one canonical step: strips UTF-8 BOM, detects delimiter and
 * preamble lines (`#` metadata comments or single plate-reader title line), handles R `write.table`
 * row names (prepending `__row_name`), parses RFC-4180 records, and normalizes headers.
 */
export function prepareTabularText(
  rawText: string,
  fileName?: string,
  delimiter?: TabularDelimiter,
): PreparedTabularData {
  const clean = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
  const layout = detectTabularLayout(clean, fileName, delimiter);
  const bodyText = clean.slice(layout.bodyStartOffset);
  const parsedRecords = parseTabularRecords(bodyText, layout.delimiter);
  if (parsedRecords.length === 0) {
    return {
      delimiter: layout.delimiter,
      records: [],
      headers: [],
      skippedPreambleLines: layout.skippedPreambleLines,
      hasRRowNames: false,
    };
  }
  const rawHeader = layout.hasRRowNames ? [R_ROW_NAME_HEADER, ...parsedRecords[0]!] : parsedRecords[0]!;
  const headers = normalizeTabularHeaders(rawHeader);
  const records: string[][] = [headers, ...parsedRecords.slice(1)];
  return {
    delimiter: layout.delimiter,
    records,
    headers,
    skippedPreambleLines: layout.skippedPreambleLines,
    hasRRowNames: layout.hasRRowNames,
  };
}

/**
 * Sniffs the tabular delimiter (`,`, `\t`, `;`) from sample text using RFC-4180 quote-aware parsing
 * after stripping leading `#` comment preambles or a single plate-reader title line.
 * Falls back to filename hint (`.tsv` -> `\t`, else `,`) when content is single-column or ambiguous.
 */
export function sniffTabularDelimiter(sampleText: string, filePathOrName?: string): TabularDelimiter {
  return detectTabularLayout(sampleText, filePathOrName).delimiter;
}

/**
 * Resolves tabular delimiter from content when provided, or filename extension otherwise.
 */
export function detectTabularDelimiter(filePathOrName: string): "," | "\t";
export function detectTabularDelimiter(filePathOrName: string, sampleText: string): TabularDelimiter;
export function detectTabularDelimiter(filePathOrName: string, sampleText?: string): TabularDelimiter;
export function detectTabularDelimiter(filePathOrName: string, sampleText?: string): TabularDelimiter {
  if (sampleText !== undefined) {
    return sniffTabularDelimiter(sampleText, filePathOrName);
  }
  return delimiterHintFromFileName(filePathOrName);
}

/**
 * Conservative extension-only fallback used ONLY for legacy check records that lack recorded
 * content-based `inputFileKinds`.
 */
export function classifyInputFileKindByExtension(fileName: string): InputFileKind {
  const base = getLowerBasename(fileName);
  const ext = getLowerExtension(fileName);
  if (ext === ".pdf") return "pdf";
  if (TABULAR_EXTENSIONS.has(ext)) return "tabular";
  if (COMPRESSED_DATA_SUFFIXES.some((suffix) => base.endsWith(suffix)) || BINARY_DATA_EXTENSIONS.has(ext)) {
    return "binary-data";
  }
  if (NOTES_EXTENSIONS.has(ext)) return "notes";
  return "other";
}

function bytesStartWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

function bytesStartWithAscii(bytes: Uint8Array, ascii: string): boolean {
  if (bytes.length < ascii.length) return false;
  for (let i = 0; i < ascii.length; i += 1) {
    if (bytes[i] !== ascii.charCodeAt(i)) return false;
  }
  return true;
}

const UNDEFINED_WIN1252_BYTES: ReadonlySet<number> = new Set([0x81, 0x8d, 0x8f, 0x90, 0x9d]);

function hasBinaryBytes(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, 8192);
  let controlCount = 0;
  for (let i = 0; i < limit; i += 1) {
    const b = bytes[i]!;
    if (b === 0x00) return true;
    if ((b >= 0x01 && b <= 0x08) || (b >= 0x0e && b <= 0x1f)) {
      controlCount += 1;
      if (controlCount >= 2) return true;
    }
  }
  return false;
}

function trimTrailingIncompleteUtf8(bytes: Uint8Array): Uint8Array {
  let end = bytes.length;
  const minEnd = Math.max(0, bytes.length - 4);
  while (end > minEnd && (bytes[end - 1]! & 0xc0) === 0x80) {
    end -= 1;
  }
  if (end > minEnd && (bytes[end - 1]! & 0x80) !== 0) {
    end -= 1;
  }
  return bytes.subarray(0, end);
}

/**
 * Decodes raw bytes as strict UTF-8 first, falling back to Windows-1252 for valid non-binary
 * single-byte text (e.g. Excel CSV exports containing `µ` or `°`). Returns `null` for binary data.
 */
export function decodeTextBufferWithFallback(
  buf: Uint8Array,
  options?: { wasTruncated?: boolean; forceEncoding?: TabularTextEncoding },
): DecodedTextBuffer | null {
  if (buf.length === 0) {
    return { text: "", encoding: options?.forceEncoding ?? "utf-8" };
  }
  if (hasBinaryBytes(buf)) {
    return null;
  }

  if (options?.forceEncoding !== "windows-1252") {
    const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
    try {
      return { text: utf8Decoder.decode(buf), encoding: "utf-8" };
    } catch {
      if (options?.wasTruncated) {
        const trimmed = trimTrailingIncompleteUtf8(buf);
        if (trimmed.length > 0 && trimmed.length < buf.length) {
          try {
            return { text: utf8Decoder.decode(trimmed), encoding: "utf-8" };
          } catch {
            // Fall through to Windows-1252 check.
          }
        }
      }
    }
    if (options?.forceEncoding === "utf-8") {
      return null;
    }
  }

  // Reject bytes that are undefined in Windows-1252 (common in arbitrary binary blobs lacking NUL).
  const checkLimit = Math.min(buf.length, 8192);
  for (let i = 0; i < checkLimit; i += 1) {
    if (UNDEFINED_WIN1252_BYTES.has(buf[i]!)) {
      return null;
    }
  }
  try {
    const text = new TextDecoder("windows-1252", { fatal: false }).decode(buf);
    return { text, encoding: "windows-1252" };
  } catch {
    return null;
  }
}

function looksLikeTabularText(rawText: string, fileName: string, wasTruncated = false): boolean {
  const { clean, truncated: hitByteCap } = boundTextToAdaptiveSampleBytes(rawText);
  const effectiveTruncated = wasTruncated || hitByteCap;
  if (clean.trim().length === 0) return false;

  const layout = detectTabularLayout(clean, fileName, undefined, { wasTruncated: effectiveTruncated });
  if (layout.isSingleColumnNumeric) {
    return true;
  }
  if (layout.dataCols < 2) {
    return false;
  }

  const bodySlice = sliceSampleForSniffing(
    clean.slice(layout.bodyStartOffset),
    30,
    Math.max(SNIFF_SAMPLE_MAX_CHARS, clean.length - layout.bodyStartOffset),
    effectiveTruncated,
    layout.delimiter,
  );
  const ev = evaluateDelimiterCandidate(bodySlice, layout.delimiter);
  if (!ev.valid || !ev.hasMultipleCols || ev.rowCount < 2) {
    return false;
  }
  if (ev.consistencyRatio < 0.9) return false;

  const records = ev.records;
  const headerCells = records[0]!;
  const dataRows = records.slice(1);
  const hasAnyNumericDataCell = dataRows.some((row) => row.some((cell) => isSimpleNumericLiteral(cell)));

  const ext = getLowerExtension(stripGzipSuffix(fileName));
  const isExplicitTabularExt = TABULAR_EXTENSIONS.has(ext);
  // Match evaluateLayoutForDelimiter: allow short abbreviated or question headers ("Sample No.", "Passed QC?"),
  // and do not reject explicit .csv/.tsv/.tab files with consistent multi-column numeric data solely for header punctuation.
  if (!headerRowLooksValid(headerCells, true)) {
    const nonEmptyHeaders = headerCells.map((c) => c.trim()).filter((c) => c.length > 0);
    const allNumericHeader = nonEmptyHeaders.length === 0 || nonEmptyHeaders.every((c) => isSimpleNumericLiteral(c));
    if (!(isExplicitTabularExt && hasAnyNumericDataCell && !allNumericHeader)) {
      return false;
    }
  }

  const headerWordCounts = headerCells.map((cell) => cell.trim().split(/\s+/).filter(Boolean).length);
  const avgHeaderWords = headerWordCounts.reduce((sum, n) => sum + n, 0) / headerCells.length;

  // SF Tabular: Reject both comma- and semicolon-containing prose sentences / short prose notes
  // when there are no numeric data values.
  if ((layout.delimiter === "," || layout.delimiter === ";") && !hasAnyNumericDataCell) {
    const sentenceEndingRows = records.filter((row) => {
      const lastCell = row[row.length - 1] ?? "";
      return looksLikeProseSentenceCell(lastCell, false);
    }).length;
    if (sentenceEndingRows * 2 >= records.length) return false;

    if (!isExplicitTabularExt && ev.dataCols <= 3 && avgHeaderWords >= 2.5) {
      return false;
    }
    if (layout.delimiter === ";" && ev.dataCols <= 3 && avgHeaderWords >= 2.5) {
      return false;
    }
  }

  return true;
}

function hasStructuredJsonData(value: unknown, depth = 0): boolean {
  if (depth > 8) return true;
  if (Array.isArray(value)) {
    if (value.length === 0) return false;
    return value.some((item) => {
      if (typeof item === "number") return Number.isFinite(item);
      if (typeof item === "boolean") return true;
      if (item !== null && typeof item === "object") return hasStructuredJsonData(item, depth + 1);
      return false;
    });
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.values(value as Record<string, unknown>);
    if (entries.length === 0) return false;
    return entries.some((val) => {
      if (typeof val === "number") return Number.isFinite(val);
      if (typeof val === "boolean") return true;
      if (val !== null && typeof val === "object") return hasStructuredJsonData(val, depth + 1);
      return false;
    });
  }
  return false;
}

function looksLikeValidStructuredJson(rawText: string): boolean {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return hasStructuredJsonData(parsed);
  } catch {
    // Allow large JSON files truncated at the head-sample boundary if the prefix has valid structured JSON syntax.
    if (trimmed.length < 4096) return false;
    if (trimmed.startsWith("[")) {
      return (
        /^\[\s*(?:\{\s*"[^"]+"\s*:|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\s*,|\[\s*(?:-?\d|\{|"))/.test(trimmed) &&
        (/(?:"[^"]+"\s*:\s*(?:-?\d|true|false|\[|\{))/.test(trimmed) ||
          /^\[\s*-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?:\s*,\s*-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)+/.test(trimmed))
      );
    }
    return (
      /^\{\s*"[^"]+"\s*:/.test(trimmed) &&
      /"[^"]+"\s*:\s*(?:-?\d|true|false|\[|\{)/.test(trimmed)
    );
  }
}

function looksLikeValidJsonLines(rawText: string): boolean {
  const lines = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return false;
  const checkLimit = lines.length > 1 && rawText.length >= 4096 ? lines.length - 1 : lines.length;
  let validCount = 0;
  for (let i = 0; i < Math.min(checkLimit, 50); i += 1) {
    try {
      const parsed: unknown = JSON.parse(lines[i]!);
      if (!hasStructuredJsonData(parsed)) {
        return false;
      }
      validCount += 1;
    } catch {
      return false;
    }
  }
  return validCount > 0;
}

function looksLikeValidVcf(rawText: string): boolean {
  const lines = rawText
    .split(/\r?\n/)
    .map((line) => line.replace(/\r$/, ""))
    .filter((line) => line.trim().length > 0);
  if (lines.length === 0) return false;
  if (/^##fileformat=VCF/i.test(lines[0]!.trim())) {
    return true;
  }
  for (const line of lines.slice(0, 200)) {
    if (line.startsWith("#CHROM\tPOS\t")) {
      const cols = line.split("\t");
      if (cols.length >= 8 && cols[0] === "#CHROM" && cols[1] === "POS") {
        return true;
      }
    }
  }
  return false;
}

function looksLikeValidBed(rawText: string, wasTruncated = false): boolean {
  const rawLines = rawText.split(/\r?\n/);
  const effectiveLines =
    wasTruncated && rawLines.length > 1 && !rawText.endsWith("\n") && !rawText.endsWith("\r")
      ? rawLines.slice(0, -1)
      : rawLines;
  const lines = effectiveLines
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  let dataLines = 0;
  for (const line of lines) {
    if (
      line.startsWith("#") ||
      /^track(?:\s|$)/i.test(line) ||
      /^browser(?:\s|$)/i.test(line)
    ) {
      continue;
    }
    const cols = line.includes("\t") ? line.split("\t") : line.split(/\s+/);
    if (cols.length < 3) return false;
    const chrom = cols[0]!;
    const startStr = cols[1]!;
    const endStr = cols[2]!;
    if (!/^[A-Za-z0-9_.:-]+$/.test(chrom)) return false;
    if (!/^\d+$/.test(startStr) || !/^\d+$/.test(endStr)) return false;
    if (BigInt(startStr) > BigInt(endStr)) return false;
    dataLines += 1;
    if (dataLines >= 50) break;
  }
  return dataLines >= 1;
}

function looksLikeValidFasta(rawText: string, wasTruncated = false): boolean {
  const lines = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length < 2) return false;
  if (!/^>\S/.test(lines[0]!)) return false;
  let seqLines = 0;
  let completedRecords = 0;
  let currentHasSeq = false;
  const limit = Math.min(lines.length, 200);
  const hitSampleCap = lines.length >= 200 || wasTruncated || rawText.length >= SNIFF_SAMPLE_MAX_CHARS;
  for (let i = 1; i < limit; i += 1) {
    const line = lines[i]!;
    if (line.startsWith(">")) {
      if (!currentHasSeq) return false;
      if (i === limit - 1 && hitSampleCap && line === ">") {
        completedRecords += 1;
        currentHasSeq = false;
        continue;
      }
      if (!/^>\S/.test(line)) return false;
      completedRecords += 1;
      currentHasSeq = false;
      continue;
    }
    if (!/^[A-Za-z*-]+$/.test(line)) {
      return false;
    }
    seqLines += 1;
    currentHasSeq = true;
  }
  if (currentHasSeq) {
    completedRecords += 1;
  }
  return seqLines >= 1 && (currentHasSeq || (completedRecords >= 1 && hitSampleCap));
}

function looksLikeValidFastq(rawText: string, wasTruncated = false): boolean {
  const rawLines = rawText.split(/\r?\n/);
  const trimmedTail =
    wasTruncated && rawLines.length > 4 && !rawText.endsWith("\n") && !rawText.endsWith("\r")
      ? rawLines.slice(0, -1)
      : rawLines;
  const lines = trimmedTail
    .map((line) => line.replace(/\r$/, ""))
    .filter((line) => line.length > 0);
  if (lines.length < 4) return false;
  const completeRecords = Math.floor(Math.min(lines.length, 200) / 4);
  if (completeRecords < 1) return false;
  for (let r = 0; r < completeRecords; r += 1) {
    const header = lines[r * 4]!.trim();
    const seq = lines[r * 4 + 1]!.trim();
    const plus = lines[r * 4 + 2]!.trim();
    const qual = lines[r * 4 + 3]!.trim();
    if (!/^@\S/.test(header)) return false;
    if (seq.length === 0 || !/^[A-Za-z.-]+$/.test(seq)) return false;
    if (!plus.startsWith("+")) return false;
    if (qual.length !== seq.length || !/^[\x21-\x7e]+$/.test(qual)) return false;
  }
  return true;
}

function looksLikeValidGff(rawText: string): boolean {
  const lines = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return false;
  if (/^##gff-version\b/i.test(lines[0]!)) return true;
  let dataLines = 0;
  for (const line of lines.slice(0, 100)) {
    if (line.startsWith("#")) continue;
    const cols = line.split("\t");
    if (cols.length !== 9) return false;
    if (!/^\d+$/.test(cols[3]!) || !/^\d+$/.test(cols[4]!)) return false;
    if (BigInt(cols[3]!) > BigInt(cols[4]!)) return false;
    if (!/^[+-.?]$/.test(cols[6]!)) return false;
    dataLines += 1;
    if (dataLines >= 20) break;
  }
  return dataLines >= 1;
}

function looksLikeValidSam(rawText: string): boolean {
  const lines = rawText
    .split(/\r?\n/)
    .map((line) => line.replace(/\r$/, ""))
    .filter((line) => line.trim().length > 0);
  if (lines.length === 0) return false;
  if (/^@(?:HD|SQ|RG|PG|CO)\t/.test(lines[0]!)) return true;
  let dataLines = 0;
  for (const line of lines.slice(0, 100)) {
    if (line.startsWith("@")) {
      if (!/^@[A-Za-z]{2}\t/.test(line)) return false;
      continue;
    }
    const cols = line.split("\t");
    if (cols.length < 11) return false;
    if (!/^\d+$/.test(cols[1]!) || !/^\d+$/.test(cols[3]!)) return false;
    dataLines += 1;
    if (dataLines >= 20) break;
  }
  return dataLines >= 1;
}

function looksLikeValidMatrixMarket(rawText: string): boolean {
  const firstNonEmpty = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return firstNonEmpty !== undefined && /^%%MatrixMarket\s+/i.test(firstNonEmpty);
}

function matchesBinaryFormatMagic(bytes: Uint8Array, base: string, ext: string): boolean {
  const isZip = bytesStartWith(bytes, [0x50, 0x4b, 0x03, 0x04]);
  const isOle2 = bytesStartWith(bytes, [0xd0, 0xcf, 0x11, 0xe0]);
  const isParquet = bytesStartWithAscii(bytes, "PAR1");
  const isHdf5 = bytesStartWith(bytes, [0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a]);
  const isGzip = bytesStartWith(bytes, [0x1f, 0x8b]);
  const isBzip2 = bytesStartWithAscii(bytes, "BZh");
  const isXz = bytesStartWith(bytes, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]);
  const isCram = bytesStartWithAscii(bytes, "CRAM");
  const isNpy = bytesStartWith(bytes, [0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59]);
  const isArrow = bytesStartWithAscii(bytes, "ARROW1") || bytesStartWithAscii(bytes, "FEA1");
  const isRData =
    bytesStartWithAscii(bytes, "RDX2") ||
    bytesStartWithAscii(bytes, "RDX3") ||
    bytesStartWithAscii(bytes, "RDA2") ||
    bytesStartWithAscii(bytes, "RDA3") ||
    bytesStartWithAscii(bytes, "RDB2") ||
    bytesStartWithAscii(bytes, "X\n") ||
    bytesStartWithAscii(bytes, "A\n") ||
    bytesStartWithAscii(bytes, "B\n");

  if (base.endsWith(".nii.gz")) {
    return isGzip;
  }
  switch (ext) {
    case ".xlsx":
    case ".ods":
    case ".npz":
      return isZip;
    case ".xls":
      return isOle2;
    case ".parquet":
      return isParquet;
    case ".h5":
    case ".hdf5":
    case ".h5ad":
    case ".loom":
    case ".biom":
      return isHdf5;
    case ".nc":
    case ".cdf":
      return isHdf5 || bytesStartWith(bytes, [0x43, 0x44, 0x46, 0x01]) || bytesStartWith(bytes, [0x43, 0x44, 0x46, 0x02]);
    case ".bam":
    case ".bcf":
      return isGzip;
    case ".cram":
      return isCram;
    case ".npy":
      return isNpy;
    case ".feather":
      return isArrow;
    case ".arrow":
    case ".ipc":
      return isArrow || bytesStartWith(bytes, [0xff, 0xff, 0xff, 0xff]);
    case ".rds":
    case ".rda":
    case ".rdata":
      return isGzip || isBzip2 || isXz || isRData;
    case ".mat":
      return bytesStartWithAscii(bytes, "MATLAB ") || isHdf5;
    case ".sav":
      return bytesStartWithAscii(bytes, "$FL2") || bytesStartWithAscii(bytes, "$FL3");
    case ".dta": {
      const isLegacyStataDta =
        bytes.length >= 4 &&
        bytes[0]! >= 113 &&
        bytes[0]! <= 115 &&
        (bytes[1] === 1 || bytes[1] === 2) &&
        bytes[2] === 1 &&
        bytes[3] === 0;
      return bytesStartWithAscii(bytes, "<stata_dta>") || isLegacyStataDta;
    }
    case ".sas7bdat":
      return bytesStartWith(bytes, [
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xc2, 0xea, 0x81, 0x60,
      ]);
    case ".fcs":
      return bytesStartWithAscii(bytes, "FCS");
    case ".nii":
      return (
        bytesStartWith(bytes, [0x5c, 0x01, 0x00, 0x00]) ||
        bytesStartWith(bytes, [0x00, 0x00, 0x01, 0x5c]) ||
        bytesStartWith(bytes, [0x1c, 0x02, 0x00, 0x00]) ||
        bytesStartWith(bytes, [0x00, 0x00, 0x02, 0x1c])
      );
    default:
      if (BINARY_DATA_EXTENSIONS.has(ext)) {
        return false;
      }
      // Self-identifying scientific binary magic headers for unrecognized extensions.
      return isParquet || isHdf5 || isNpy || isArrow || isCram;
  }
}

function getNodeBuiltinModule<T>(name: string): T | undefined {
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  if (typeof proc?.getBuiltinModule === "function") {
    return proc.getBuiltinModule(`node:${name}`) as T | undefined;
  }
  return undefined;
}

function decompressGzipPrefixSync(
  bytes: Uint8Array,
  maxOutputBytes = GZIP_INSPECT_MAX_BYTES,
): { bytes: Uint8Array; truncated: boolean } | null {
  if (!isGzipBytes(bytes)) return null;
  const zlib = getNodeBuiltinModule<typeof import("node:zlib")>("zlib");
  if (!zlib) return null;
  let sliceLen = bytes.length;
  while (sliceLen >= 10) {
    try {
      const out = zlib.gunzipSync(bytes.subarray(0, sliceLen), {
        finishFlush: zlib.constants.Z_SYNC_FLUSH,
        maxOutputLength: maxOutputBytes,
      });
      return { bytes: out, truncated: sliceLen < bytes.length };
    } catch (err) {
      const code = typeof err === "object" && err !== null && "code" in err ? (err as { code?: string }).code : undefined;
      if (code === "ERR_BUFFER_TOO_LARGE" || code === "Z_BUF_ERROR") {
        const nextLen = Math.floor(sliceLen / 2);
        if (nextLen === sliceLen) return null;
        sliceLen = nextLen;
        continue;
      }
      return null;
    }
  }
  return null;
}

export interface ClassifyInputFileKindOptions {
  /** Set true when `contentSample` is a truncated prefix of a larger file. */
  wasTruncated?: boolean;
}

/**
 * Classifies a source file by inspecting actual content bytes/text + sniffing, never filename alone.
 * Falls back to `classifyInputFileKindByExtension` only when `contentSample` is omitted.
 */
export function classifyInputFileKind(
  fileName: string,
  contentSample?: Uint8Array | string | null,
  options?: ClassifyInputFileKindOptions,
): InputFileKind {
  if (contentSample === undefined || contentSample === null) {
    return classifyInputFileKindByExtension(fileName);
  }

  const base = getLowerBasename(fileName);
  const ext = getLowerExtension(fileName);

  if (contentSample instanceof Uint8Array) {
    if (contentSample.length === 0) return "other";
    if (bytesStartWithAscii(contentSample, "%PDF-")) return "pdf";

    // MF #1f: Inspect compressed `.gz` text/tabular/bio files by safely gunzipping a bounded prefix.
    if (isInspectableGzipFileName(fileName)) {
      if (!isGzipBytes(contentSample)) {
        return "other";
      }
      const inflated = decompressGzipPrefixSync(contentSample, GZIP_INSPECT_MAX_BYTES);
      if (inflated === null || inflated.bytes.length === 0) {
        return "other";
      }
      const innerWasTruncated = (options?.wasTruncated ?? false) || inflated.truncated;
      return classifyInputFileKind(stripGzipSuffix(fileName), inflated.bytes, {
        wasTruncated: innerWasTruncated,
      });
    }

    if (matchesBinaryFormatMagic(contentSample, base, ext)) {
      return "binary-data";
    }

    const wasTruncated = options?.wasTruncated ?? false;
    const decoded = decodeTextBufferWithFallback(contentSample, { wasTruncated });
    if (decoded === null) {
      return "other";
    }
    return classifyInputFileKind(fileName, decoded.text, { wasTruncated });
  }

  // String content path
  const text = contentSample.startsWith("\uFEFF") ? contentSample.slice(1) : contentSample;
  const wasTruncated = options?.wasTruncated ?? false;
  if (text.trim().length === 0) return "other";
  if (text.startsWith("%PDF-")) return "pdf";

  if (ext === ".json") {
    if (looksLikeValidStructuredJson(text)) {
      return "binary-data";
    }
    return "other";
  }
  if (ext === ".jsonl" || ext === ".ndjson") {
    if (looksLikeValidJsonLines(text)) {
      return "binary-data";
    }
    return "other";
  }
  if (ext === ".biom" && looksLikeValidStructuredJson(text)) {
    return "binary-data";
  }
  if (ext === ".mzml") {
    return /<(?:[A-Za-z_][\w.-]*:)?(?:indexed)?mzML(?:\s|>)/i.test(text) ? "binary-data" : "other";
  }
  if (ext === ".mzxml") {
    return /<(?:[A-Za-z_][\w.-]*:)?(?:indexed)?mzXML(?:\s|>)/i.test(text) ? "binary-data" : "other";
  }

  // Recognized non-tabular scientific text formats — require real structural validation, never extension alone.
  if (ext === ".vcf") {
    return looksLikeValidVcf(text) ? "binary-data" : "other";
  }
  if (ext === ".bed") {
    return looksLikeValidBed(text, wasTruncated) ? "binary-data" : "other";
  }
  if (ext === ".fasta" || ext === ".fa" || ext === ".fna" || ext === ".faa") {
    return looksLikeValidFasta(text, wasTruncated) ? "binary-data" : "other";
  }
  if (ext === ".fastq" || ext === ".fq") {
    return looksLikeValidFastq(text, wasTruncated) ? "binary-data" : "other";
  }
  if (ext === ".gff" || ext === ".gff3" || ext === ".gtf") {
    return looksLikeValidGff(text) ? "binary-data" : "other";
  }
  if (ext === ".sam") {
    return looksLikeValidSam(text) ? "binary-data" : "other";
  }
  if (ext === ".mtx") {
    return looksLikeValidMatrixMarket(text) ? "binary-data" : "other";
  }

  if (looksLikeTabularText(text, fileName, wasTruncated)) {
    return "tabular";
  }

  if (NOTES_EXTENSIONS.has(ext) || TABULAR_EXTENSIONS.has(ext)) {
    // A .md/.txt file (or a .csv/.tsv containing markdown/prose) that failed tabular sniffing is prose notes.
    return "notes";
  }
  return "other";
}

function countCompleteLines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "\n") {
      count += 1;
    } else if (ch === "\r") {
      count += 1;
      if (text[i + 1] === "\n") i += 1;
    }
  }
  return count;
}

function countDelimiterOutsideQuotesOnLine(line: string, delimiter: TabularDelimiter): number {
  let inQuotes = false;
  let fieldClosedQuote = false;
  let atFieldStart = true;
  let count = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          i += 1;
          continue;
        }
        inQuotes = false;
        fieldClosedQuote = true;
      }
      continue;
    }
    if (fieldClosedQuote) {
      if (ch === delimiter) {
        count += 1;
        fieldClosedQuote = false;
        atFieldStart = true;
        continue;
      }
      if (ch === " " || (delimiter !== "\t" && ch === "\t")) {
        continue;
      }
      return -1;
    }
    if (ch === '"') {
      if (atFieldStart) {
        atFieldStart = false;
        if (delimiter === "\t") {
          const decision = checkQuotedTsvFieldStart(line, i, false);
          if (decision === "yes" || decision === "need-more") {
            inQuotes = true;
          }
        } else {
          inQuotes = true;
        }
        continue;
      }
      if (delimiter !== "\t") {
        return -1;
      }
      continue;
    }
    if (ch === delimiter) {
      count += 1;
      atFieldStart = true;
      continue;
    }
    atFieldStart = false;
  }
  return count;
}

function inferDelimiterForRecordCount(body: string): TabularDelimiter | null {
  const sampleLines: string[] = [];
  let pos = 0;
  while (pos < body.length && sampleLines.length < 2) {
    let end = pos;
    while (end < body.length && body[end] !== "\n" && body[end] !== "\r") {
      end += 1;
    }
    const line = body.slice(pos, end);
    if (line.trim().length > 0) {
      sampleLines.push(line);
    }
    pos = end < body.length && body[end] === "\r" && body[end + 1] === "\n" ? end + 2 : end + 1;
  }
  if (sampleLines.length === 0) return null;

  const priority: readonly TabularDelimiter[] = ["\t", ",", ";"];
  const line1 = sampleLines[0]!;
  const line2 = sampleLines[1] ?? "";
  let bestBoth: { delim: TabularDelimiter; score: number } | null = null;
  let bestSingle: { delim: TabularDelimiter; score: number } | null = null;

  for (const delim of priority) {
    const c1 = countDelimiterOutsideQuotesOnLine(line1, delim);
    const c2 = sampleLines.length > 1 ? countDelimiterOutsideQuotesOnLine(line2, delim) : 0;
    if (c1 > 0 && c2 > 0) {
      const score = Math.min(c1, c2);
      if (bestBoth === null || score > bestBoth.score) {
        bestBoth = { delim, score };
      }
    }
    const maxSingle = Math.max(c1, c2);
    if (maxSingle > 0 && (bestSingle === null || maxSingle > bestSingle.score)) {
      bestSingle = { delim, score: maxSingle };
    }
  }
  return bestBoth?.delim ?? bestSingle?.delim ?? null;
}

/**
 * Counts complete logical CSV/TSV records after skipping leading `#` comment lines, respecting
 * RFC-4180 quoted fields with embedded newlines and checking for a single-field plate-reader title line.
 */
function hasEnoughCompleteLogicalTabularRecords(rawText: string, minLogicalRecords = 2): boolean {
  const clean = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
  const hashScan = scanLeadingHashLines(clean);
  const hasLeadingHash = hashScan.lastHashLineStart !== undefined;
  const body = clean.slice(hashScan.bodyStartOffset);
  const activeDelimiter = inferDelimiterForRecordCount(body);
  let inQuotes = false;
  let atFieldStart = true;
  let recordHasContent = false;
  let recordFieldCount = 1;
  let firstRecordFieldCount = 0;
  let firstRecordHasNumeric = false;
  let completeRecords = 0;
  let fieldPrefix = "";
  let fieldTooLong = false;
  let currentFieldNonBlank = false;
  let recordHasNumeric = false;
  let hasDataNumeric = false;
  let rRowNameMatches = 0;
  let hasNonBlankRRowExtraField = false;

  const flushFieldNumeric = (): void => {
    if (!recordHasNumeric && !fieldTooLong && fieldPrefix.length > 0 && isSimpleNumericLiteral(fieldPrefix)) {
      recordHasNumeric = true;
    }
    fieldPrefix = "";
    fieldTooLong = false;
  };

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (body[i + 1] === '"') {
          currentFieldNonBlank = true;
          if (!fieldTooLong) {
            if (fieldPrefix.length < 40) fieldPrefix += '"';
            else fieldTooLong = true;
          }
          i += 1;
          continue;
        }
        inQuotes = false;
      } else {
        if (!currentFieldNonBlank && ch !== " " && ch !== "\t" && ch !== "\r" && ch !== "\n" && ch.trim().length > 0) {
          currentFieldNonBlank = true;
        }
        if (!fieldTooLong) {
          if (fieldPrefix.length < 40) fieldPrefix += ch;
          else fieldTooLong = true;
        }
      }
      continue;
    }
    if (ch === '"' && atFieldStart) {
      atFieldStart = false;
      recordHasContent = true;
      if (activeDelimiter === "\t") {
        const decision = checkQuotedTsvFieldStart(body, i, false);
        if (decision === "yes" || decision === "need-more") {
          inQuotes = true;
        } else {
          currentFieldNonBlank = true;
          if (!fieldTooLong) {
            if (fieldPrefix.length < 40) fieldPrefix += ch;
            else fieldTooLong = true;
          }
        }
      } else {
        inQuotes = true;
      }
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && body[i + 1] === "\n") {
        i += 1;
      }
      flushFieldNumeric();
      if (recordHasContent) {
        completeRecords += 1;
        if (completeRecords === 1) {
          firstRecordFieldCount = recordFieldCount;
          firstRecordHasNumeric = recordHasNumeric;
        } else {
          if (recordHasNumeric) {
            hasDataNumeric = true;
          }
          if (recordFieldCount === firstRecordFieldCount + 1) {
            rRowNameMatches += 1;
            if (currentFieldNonBlank) {
              hasNonBlankRRowExtraField = true;
            }
          }
        }
        const potentialTitle = firstRecordFieldCount === 1;
        const hashAmbiguous = hasLeadingHash && !firstRecordHasNumeric && !hasDataNumeric;
        const titleAmbiguous = potentialTitle && !hasDataNumeric;
        const rRowNamesAmbiguous = rRowNameMatches > 0 && !hasNonBlankRRowExtraField;
        let needed = potentialTitle ? minLogicalRecords + 1 : minLogicalRecords;
        if (hasLeadingHash) {
          needed = Math.max(needed, 3);
        }
        if (!hasDataNumeric) {
          needed = Math.max(needed, 3);
        }
        if (hashAmbiguous || rRowNamesAmbiguous) {
          needed = Math.max(needed, DETECTOR_SAMPLE_MAX_RECORDS);
        }
        if (titleAmbiguous) {
          needed = Math.max(needed, DETECTOR_SAMPLE_MAX_RECORDS + 1);
        }
        if (completeRecords >= needed) {
          return true;
        }
      }
      atFieldStart = true;
      recordHasContent = false;
      recordFieldCount = 1;
      recordHasNumeric = false;
      currentFieldNonBlank = false;
      continue;
    }
    if (activeDelimiter !== null && ch === activeDelimiter) {
      flushFieldNumeric();
      atFieldStart = true;
      recordHasContent = true;
      recordFieldCount += 1;
      currentFieldNonBlank = false;
      continue;
    }
    if (ch !== " " && ch !== "\t" && ch.trim().length > 0) {
      recordHasContent = true;
      currentFieldNonBlank = true;
    }
    if (!fieldTooLong) {
      if (fieldPrefix.length < 40) fieldPrefix += ch;
      else fieldTooLong = true;
    }
    atFieldStart = false;
  }

  return false;
}

function buildAdaptiveByteWindows(currentBytes: number, maxBytes: number): number[] {
  const windows: number[] = [];
  for (const step of ADAPTIVE_SAMPLE_STEPS) {
    if (step > currentBytes && step <= maxBytes) {
      windows.push(step);
    }
  }
  if (maxBytes > currentBytes && (windows.length === 0 || windows[windows.length - 1]! < maxBytes)) {
    windows.push(maxBytes);
  }
  return windows;
}

async function readGzipPrefixFromFile(
  filePath: string,
  maxOutputBytes = GZIP_INSPECT_MAX_BYTES,
): Promise<{ bytes: Uint8Array; truncated: boolean } | null> {
  const fs = getNodeBuiltinModule<typeof import("node:fs")>("fs");
  const zlib = getNodeBuiltinModule<typeof import("node:zlib")>("zlib");
  if (!fs || !zlib) return null;

  return await new Promise<{ bytes: Uint8Array; truncated: boolean }>((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    let settled = false;
    const finish = (result: { bytes: Uint8Array; truncated: boolean }) => {
      if (settled) return;
      settled = true;
      src.destroy();
      gunzip.destroy();
      resolve(result);
    };
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      src.destroy();
      gunzip.destroy();
      reject(err);
    };

    const src = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 });
    const gunzip = zlib.createGunzip();

    src.on("error", (err: Error) => fail(err));
    gunzip.on("data", (chunk: Uint8Array) => {
      if (settled) return;
      const remaining = maxOutputBytes - total;
      if (chunk.length > remaining) {
        if (remaining > 0) {
          chunks.push(chunk.subarray(0, remaining));
          total += remaining;
        }
        finish({ bytes: Buffer.concat(chunks, total), truncated: true });
        return;
      }
      chunks.push(chunk);
      total += chunk.length;
    });
    gunzip.on("end", () => {
      finish({ bytes: total > 0 ? Buffer.concat(chunks, total) : new Uint8Array(0), truncated: false });
    });
    gunzip.on("error", (err: Error) => {
      // Truncated gzip streams may still have yielded valid decompressed prefix bytes before Z_BUF_ERROR.
      if (total > 0) {
        finish({ bytes: Buffer.concat(chunks, total), truncated: true });
        return;
      }
      fail(err);
    });

    src.pipe(gunzip);
  });
}

async function readHeadBytesFromFile(filePath: string, maxBytes: number): Promise<{ bytes: Buffer; fileSize: number }> {
  const fsPromises = getNodeBuiltinModule<typeof import("node:fs/promises")>("fs/promises");
  if (!fsPromises) {
    throw new Error("Node fs/promises module is unavailable in this environment");
  }
  const handle = await fsPromises.open(filePath, "r");
  try {
    const info = await handle.stat();
    const toRead = Math.min(info.size, maxBytes);
    const buffer = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const { bytesRead } = await handle.read(buffer, offset, toRead - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return { bytes: buffer.subarray(0, offset), fileSize: info.size };
  } finally {
    await handle.close();
  }
}

/**
 * Classifies a file on disk using adaptive bounded reads:
 * - Reads 64 KiB initially (or safely stream-decompresses up to 256 KiB for `.gz` text/tabular/bio files).
 * - Adaptively expands up to 2 MiB when a wide tabular matrix has < 2 complete lines in 64 KiB
 *   or a long-read FASTQ has < 4 complete lines in 64 KiB.
 */
export async function classifyInputFileFromPath(filePath: string, fileName?: string): Promise<InputFileKind> {
  const effectiveName = fileName ?? filePath;
  const { bytes: initialBytes, fileSize } = await readHeadBytesFromFile(filePath, SNIFF_SAMPLE_MAX_CHARS);
  if (initialBytes.length === 0) return "other";
  if (bytesStartWithAscii(initialBytes, "%PDF-")) return "pdf";

  const inspectableGz = isInspectableGzipFileName(effectiveName);
  if (inspectableGz) {
    if (!isGzipBytes(initialBytes)) return "other";
    const innerName = stripGzipSuffix(effectiveName);
    const innerExt = getLowerExtension(innerName);
    const isFastq = innerExt === ".fastq" || innerExt === ".fq";
    let inflated: { bytes: Uint8Array; truncated: boolean } | null;
    try {
      inflated = await readGzipPrefixFromFile(filePath, GZIP_INSPECT_MAX_BYTES);
    } catch {
      return "other";
    }
    if (inflated === null || inflated.bytes.length === 0) return "other";
    const needsMoreGz = (bytes: Uint8Array): boolean => {
      const decoded = decodeTextBufferWithFallback(bytes, { wasTruncated: true });
      if (decoded === null) return false;
      return isFastq
        ? countCompleteLines(decoded.text.replace(/^\uFEFF/, "")) < 4
        : !hasEnoughCompleteLogicalTabularRecords(decoded.text, 2);
    };
    if (inflated.truncated && needsMoreGz(inflated.bytes)) {
      for (const nextWindow of buildAdaptiveByteWindows(inflated.bytes.length, ADAPTIVE_SAMPLE_MAX_BYTES)) {
        let larger: { bytes: Uint8Array; truncated: boolean } | null;
        try {
          larger = await readGzipPrefixFromFile(filePath, nextWindow);
        } catch {
          break;
        }
        if (larger === null || larger.bytes.length <= inflated.bytes.length) break;
        inflated = larger;
        if (!inflated.truncated || !needsMoreGz(inflated.bytes)) break;
      }
    }
    return classifyInputFileKind(innerName, inflated.bytes, { wasTruncated: inflated.truncated });
  }

  const base = getLowerBasename(effectiveName);
  const ext = getLowerExtension(effectiveName);
  if (matchesBinaryFormatMagic(initialBytes, base, ext)) {
    return "binary-data";
  }

  let sampleBytes = initialBytes;
  let wasTruncated = fileSize > sampleBytes.length;

  if (wasTruncated && !hasBinaryBytes(sampleBytes)) {
    const isFastq = ext === ".fastq" || ext === ".fq";
    const needsMorePlain = (bytes: Uint8Array): boolean => {
      const decoded = decodeTextBufferWithFallback(bytes, { wasTruncated: true });
      if (decoded === null) return false;
      return isFastq
        ? countCompleteLines(decoded.text.replace(/^\uFEFF/, "")) < 4
        : !hasEnoughCompleteLogicalTabularRecords(decoded.text, 2);
    };
    if (needsMorePlain(sampleBytes)) {
      for (const nextWindow of buildAdaptiveByteWindows(sampleBytes.length, ADAPTIVE_SAMPLE_MAX_BYTES)) {
        const expanded = await readHeadBytesFromFile(filePath, nextWindow);
        sampleBytes = expanded.bytes;
        wasTruncated = expanded.fileSize > sampleBytes.length;
        if (!wasTruncated || !needsMorePlain(sampleBytes)) break;
      }
    }
  }

  return classifyInputFileKind(effectiveName, sampleBytes, { wasTruncated });
}

/**
 * Reads an entire tabular file (handling transparent `.gz` decompression and UTF-8 / Windows-1252 fallback).
 */
export async function readTabularTextDecoded(
  filePath: string,
  options?: { maxDecompressedBytes?: number },
): Promise<{ text: string; encoding: TabularTextEncoding; isGzip: boolean }> {
  const fsPromises = getNodeBuiltinModule<typeof import("node:fs/promises")>("fs/promises");
  const zlib = getNodeBuiltinModule<typeof import("node:zlib")>("zlib");
  if (!fsPromises) {
    throw new Error("Node fs/promises module is unavailable in this environment");
  }
  const rawBytes = await fsPromises.readFile(filePath);
  const isGzip = isGzipBytes(rawBytes);
  let bytes: Uint8Array = rawBytes;
  if (isGzip) {
    if (!zlib) {
      throw new Error(`Cannot decompress gzipped tabular file "${filePath}": node:zlib unavailable`);
    }
    const maxBytes = options?.maxDecompressedBytes ?? MAX_DECOMPRESSED_GZIP_BYTES;
    try {
      bytes = zlib.gunzipSync(rawBytes, { maxOutputLength: maxBytes });
    } catch (err) {
      const code = typeof err === "object" && err !== null && "code" in err ? (err as { code?: string }).code : undefined;
      if (code === "ERR_BUFFER_TOO_LARGE") {
        throw new GzipDecompressionLimitError(
          `Gzipped tabular file "${filePath}" exceeds maximum decompressed size of ${maxBytes} bytes; supply the uncompressed table instead`,
        );
      }
      throw err;
    }
  }
  const decoded = decodeTextBufferWithFallback(bytes);
  if (decoded === null) {
    throw new Error(`Tabular file "${filePath}" contains binary bytes and cannot be decoded as text`);
  }
  return { text: decoded.text, encoding: decoded.encoding, isGzip };
}

/**
 * Reads an adaptive decoded prefix of a tabular file (starting at 256 KiB for both plain and `.gz`
 * files and expanding up to 16 MiB if wide headers, preamble, or large/multiline fields require more
 * complete records), transparently handling `.gz` compression and UTF-8 / Windows-1252 decoding.
 */
export async function readTabularPrefixDecoded(
  filePath: string,
  initialBytes = TABULAR_PREFIX_INITIAL_BYTES,
  maxAdaptiveBytes = ADAPTIVE_SAMPLE_MAX_BYTES,
  options?: { forceEncoding?: TabularTextEncoding },
): Promise<{ text: string; encoding: TabularTextEncoding; isGzip: boolean; wasTruncated: boolean } | null> {
  const forceEncoding = options?.forceEncoding;
  const { bytes: head, fileSize } = await readHeadBytesFromFile(filePath, initialBytes);
  if (head.length === 0) {
    return { text: "", encoding: forceEncoding ?? "utf-8", isGzip: false, wasTruncated: false };
  }
  if (isGzipBytes(head)) {
    let inflated = await readGzipPrefixFromFile(filePath, Math.max(GZIP_INSPECT_MAX_BYTES, initialBytes));
    if (inflated === null) return null;
    let decoded = decodeTextBufferWithFallback(inflated.bytes, {
      wasTruncated: inflated.truncated,
      ...(forceEncoding !== undefined ? { forceEncoding } : {}),
    });
    if (decoded === null) return null;
    if (inflated.truncated && !hasEnoughCompleteLogicalTabularRecords(decoded.text, 2)) {
      for (const nextWindow of buildAdaptiveByteWindows(inflated.bytes.length, maxAdaptiveBytes)) {
        const expanded = await readGzipPrefixFromFile(filePath, nextWindow);
        if (expanded === null || expanded.bytes.length <= inflated.bytes.length) break;
        const expandedDecoded = decodeTextBufferWithFallback(expanded.bytes, {
          wasTruncated: expanded.truncated,
          ...(forceEncoding !== undefined ? { forceEncoding } : {}),
        });
        if (expandedDecoded === null) break;
        inflated = expanded;
        decoded = expandedDecoded;
        if (!inflated.truncated || hasEnoughCompleteLogicalTabularRecords(decoded.text, 2)) break;
      }
    }
    return { text: decoded.text, encoding: decoded.encoding, isGzip: true, wasTruncated: inflated.truncated };
  }

  let sample = head;
  let wasTruncated = fileSize > sample.length;
  let decoded = decodeTextBufferWithFallback(sample, {
    wasTruncated,
    ...(forceEncoding !== undefined ? { forceEncoding } : {}),
  });
  if (decoded === null) return null;
  if (wasTruncated && !hasEnoughCompleteLogicalTabularRecords(decoded.text, 2)) {
    for (const nextWindow of buildAdaptiveByteWindows(sample.length, maxAdaptiveBytes)) {
      const expanded = await readHeadBytesFromFile(filePath, nextWindow);
      const nextTruncated = expanded.fileSize > expanded.bytes.length;
      const expandedDecoded = decodeTextBufferWithFallback(expanded.bytes, {
        wasTruncated: nextTruncated,
        ...(forceEncoding !== undefined ? { forceEncoding } : {}),
      });
      if (expandedDecoded === null) break;
      sample = expanded.bytes;
      wasTruncated = nextTruncated;
      decoded = expandedDecoded;
      if (!wasTruncated || hasEnoughCompleteLogicalTabularRecords(decoded.text, 2)) break;
    }
  }
  return { text: decoded.text, encoding: decoded.encoding, isGzip: false, wasTruncated };
}

/**
 * Streams decoded text chunks from a plain or `.gz` file using the resolved UTF-8 or Windows-1252 encoding,
 * stripping a leading UTF-8 BOM if present and optionally skipping `skipLeadingChars` characters of preamble.
 * Uses fatal UTF-8 decoding when `encoding === "utf-8"` and throws `Utf8StreamDecodeError` on any invalid
 * UTF-8 byte sequence so callers can retry cleanly from byte 0 with `"windows-1252"`.
 * Enforces decompression-ratio zip-bomb protection and a bounded streaming ceiling on `.gz` inputs.
 */
export async function* streamDecodedTextChunks(
  filePath: string,
  encoding: TabularTextEncoding,
  isGzip: boolean,
  skipLeadingChars = 0,
  options?: { maxDecompressedBytes?: number; maxExpansionRatio?: number },
): AsyncGenerator<string> {
  const fs = getNodeBuiltinModule<typeof import("node:fs")>("fs");
  const zlib = getNodeBuiltinModule<typeof import("node:zlib")>("zlib");
  if (!fs) {
    throw new Error("Node fs module is unavailable in this environment");
  }
  const maxDecompressedBytes = options?.maxDecompressedBytes ?? MAX_STREAM_DECOMPRESSED_GZIP_BYTES;
  const maxExpansionRatio = options?.maxExpansionRatio ?? MAX_GZIP_EXPANSION_RATIO;
  const compressedFileSize = isGzip ? fs.statSync(filePath).size : 0;
  const fileStream = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
  const byteStream: AsyncIterable<Uint8Array> = isGzip
    ? (() => {
        if (!zlib) {
          fileStream.destroy();
          throw new Error(`Cannot stream gzipped file "${filePath}": node:zlib unavailable`);
        }
        const gunzip = zlib.createGunzip();
        fileStream.on("error", (err) => gunzip.destroy(err));
        fileStream.pipe(gunzip);
        return gunzip;
      })()
    : fileStream;

  const decoder = new TextDecoder(encoding, { fatal: encoding === "utf-8" });
  let seenFirst = false;
  let remainingSkip = Math.max(0, skipLeadingChars);
  let totalDecompressedBytes = 0;

  const emitText = (raw: string): string | undefined => {
    let text = raw;
    if (!seenFirst && text.length > 0) {
      seenFirst = true;
      if (text.startsWith("\uFEFF")) {
        text = text.slice(1);
      }
    }
    if (remainingSkip > 0) {
      if (text.length <= remainingSkip) {
        remainingSkip -= text.length;
        return undefined;
      }
      text = text.slice(remainingSkip);
      remainingSkip = 0;
    }
    return text.length > 0 ? text : undefined;
  };

  const decodeChunk = (chunk?: Uint8Array): string => {
    try {
      return chunk !== undefined ? decoder.decode(chunk, { stream: true }) : decoder.decode();
    } catch (err) {
      if (encoding === "utf-8" && err instanceof TypeError) {
        throw new Utf8StreamDecodeError(`Invalid UTF-8 byte sequence in "${filePath}"`);
      }
      throw err;
    }
  };

  try {
    for await (const chunk of byteStream) {
      if (isGzip) {
        totalDecompressedBytes += chunk.byteLength;
        if (totalDecompressedBytes > maxDecompressedBytes) {
          const limitLabel =
            maxDecompressedBytes >= 1024 * 1024 * 1024
              ? `${(maxDecompressedBytes / (1024 * 1024 * 1024)).toFixed(2).replace(/\.00$/, "")} GiB`
              : maxDecompressedBytes >= 1024 * 1024
                ? `${(maxDecompressedBytes / (1024 * 1024)).toFixed(2).replace(/\.00$/, "")} MiB`
                : `${maxDecompressedBytes} bytes`;
          throw new GzipDecompressionLimitError(
            `Gzipped tabular file "${filePath}" exceeds maximum decompressed size of ${maxDecompressedBytes} bytes (${limitLabel} streaming ceiling); supply the uncompressed table instead`,
          );
        }
        if (
          compressedFileSize > 0 &&
          totalDecompressedBytes > GZIP_BOMB_CHECK_MIN_BYTES &&
          totalDecompressedBytes / compressedFileSize > maxExpansionRatio
        ) {
          const minMiB = Math.round(GZIP_BOMB_CHECK_MIN_BYTES / (1024 * 1024));
          throw new GzipDecompressionLimitError(
            `Gzipped tabular file "${filePath}" rejected as suspected decompression bomb (${totalDecompressedBytes} decompressed bytes from ${compressedFileSize} compressed bytes, ratio > ${maxExpansionRatio}x limit above ${minMiB} MiB). If this is a legitimate sparse table, supply the uncompressed table instead`,
          );
        }
      }
      const piece = emitText(decodeChunk(chunk));
      if (piece !== undefined) {
        yield piece;
      }
    }
    const tail = emitText(decodeChunk());
    if (tail !== undefined) {
      yield tail;
    }
  } finally {
    fileStream.destroy();
    const destroyable = byteStream as unknown as { destroy?: () => void };
    if (byteStream !== fileStream && typeof destroyable.destroy === "function") {
      destroyable.destroy();
    }
  }
}
