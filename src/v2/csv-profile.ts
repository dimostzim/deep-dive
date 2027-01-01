// Pure RFC-4180 CSV/TSV column profiler and CheckDesign validator for Deep Dive v2 (zero external dependencies).

import { open, stat } from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { parseCsvRecords } from "./store.ts";
import {
  checkQuotedTsvFieldStart,
  decodeTextBufferWithFallback,
  detectTabularLayout,
  isGzipBytes,
  isMissingValueSentinel,
  isNumericMissingValueSentinel,
  MAX_DECOMPRESSED_GZIP_BYTES,
  MAX_TABULAR_FIELD_CHARS,
  normalizeTabularHeaders,
  parseNumericCell,
  prepareTabularText,
  readTabularPrefixDecoded,
  readTabularTextDecoded,
  streamDecodedTextChunks,
  Utf8StreamDecodeError,
  type TabularDelimiter,
  type TabularLayoutInfo,
  type TabularTextEncoding,
} from "./tabular-format.ts";
import type { CheckDesign } from "./types.ts";

export { parseCsvRecords };

export function isTabularSourceFile(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return (
    lower.endsWith(".csv") ||
    lower.endsWith(".tsv") ||
    lower.endsWith(".tab") ||
    lower.endsWith(".csv.gz") ||
    lower.endsWith(".tsv.gz") ||
    lower.endsWith(".tab.gz")
  );
}

export interface CsvColumnQuantiles {
  q20: number;
  q35: number;
  q50: number;
  q65: number;
  q80: number;
}

export interface CsvColumnProfile {
  name: string;
  numericFraction: number;
  nonEmptyCount: number;
  distinctCount: number;
  /** True when distinct value tracking hit the cardinality cap (e.g. while streaming a large table). */
  distinctCapped?: boolean;
  /** Uncapped indicator of whether any non-missing value appears more than once in this column. */
  hasRepeatedValues?: boolean;
  sampleValues: string[];
  /** Complete set of distinct non-empty values when cardinality is moderate (<= 2000), used for exact membership checks. */
  distinctValues?: string[];
  min?: number;
  max?: number;
  quantiles?: CsvColumnQuantiles;
}

export interface CsvProfile {
  fileName: string;
  rowCount: number;
  delimiter?: TabularDelimiter;
  skippedPreambleLines?: number;
  hasRRowNames?: boolean;
  columns: CsvColumnProfile[];
}

const SAMPLE_VALUE_LIMIT = 5;
const DISTINCT_VALUE_STORE_LIMIT = 2000;
const STREAMING_DISTINCT_VALUE_CAP = 256;
const STREAMING_QUANTILE_SAMPLE_LIMIT_NARROW = 4096;
const STREAMING_QUANTILE_SAMPLE_LIMIT_WIDE = 256;
const STREAMING_WIDE_COLUMN_THRESHOLD = 64;
export const MAX_CSV_PROFILE_FULL_BYTES = 64 * 1024 * 1024;
const MIN_VALUE_NUMERIC_FRACTION = 0.9;
const MIN_GROUP_DISTINCT_COUNT = 2;
const MAX_GROUP_DISTINCT_COUNT = 200;
const MAX_GROUP_COLUMNS = 3;

function computeQuantile(sorted: readonly number[], p: number): number {
  if (sorted.length === 1) return sorted[0]!;
  const idx = p * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo]!;
  const frac = idx - lo;
  return sorted[lo]! + frac * (sorted[hi]! - sorted[lo]!);
}

function hashString64(value: string): bigint {
  // Dual independent 32-bit FNV-1a hashes combined into a 64-bit key for uncapped streaming repeat detection.
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + ((i + 1) & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  h1 ^= h1 >>> 16;
  h2 ^= h2 >>> 13;
  return (BigInt(h1 >>> 0) << 32n) | BigInt(h2 >>> 0);
}

/**
 * Profiles CSV/TSV/semicolon text into per-column types, counts, samples, min/max, and quantiles.
 */
export function profileCsvText(fileName: string, rawText: string, delimiter?: TabularDelimiter): CsvProfile {
  const prepared = prepareTabularText(rawText, fileName, delimiter);
  const resolvedDelimiter = prepared.delimiter;
  const formatLabel = resolvedDelimiter === "\t" ? "TSV" : "CSV";
  const records = prepared.records;
  if (records.length === 0) {
    throw new Error(`${formatLabel} file "${fileName}" is empty`);
  }

  const headers = prepared.headers;
  const colCount = headers.length;
  const rowCount = records.length - 1;
  const nonEmptyCounts = new Array<number>(colCount).fill(0);
  const numericDenominatorCounts = new Array<number>(colCount).fill(0);
  const distinctSets: Array<Set<string>> = Array.from({ length: colCount }, () => new Set<string>());
  const hasRepeatedFlags = new Array<boolean>(colCount).fill(false);
  const hasRepeatedNumericFilteredFlags = new Array<boolean>(colCount).fill(false);
  const sampleLists: string[][] = Array.from({ length: colCount }, () => []);
  const numericLists: number[][] = Array.from({ length: colCount }, () => []);

  for (let rowIdx = 1; rowIdx < records.length; rowIdx += 1) {
    const rec = records[rowIdx]!;
    if (rec.length !== colCount) {
      throw new Error(
        `${formatLabel} file "${fileName}" row ${rowIdx + 1} has ${rec.length} columns; expected ${colCount}`,
      );
    }
    for (let colIdx = 0; colIdx < colCount; colIdx += 1) {
      const rawCell = rec[colIdx]!;
      const trimmed = rawCell.trim();
      if (isMissingValueSentinel(trimmed)) continue;

      nonEmptyCounts[colIdx] = nonEmptyCounts[colIdx]! + 1;
      const isNumSentinel = isNumericMissingValueSentinel(trimmed);
      const set = distinctSets[colIdx]!;
      if (!set.has(trimmed)) {
        set.add(trimmed);
        const samples = sampleLists[colIdx]!;
        if (samples.length < SAMPLE_VALUE_LIMIT) {
          samples.push(trimmed);
        }
      } else {
        hasRepeatedFlags[colIdx] = true;
        if (!isNumSentinel) {
          hasRepeatedNumericFilteredFlags[colIdx] = true;
        }
      }
      if (!isNumSentinel) {
        numericDenominatorCounts[colIdx] = numericDenominatorCounts[colIdx]! + 1;
        const num = parseNumericCell(trimmed);
        if (num !== null) {
          numericLists[colIdx]!.push(num);
        }
      }
    }
  }

  const columns: CsvColumnProfile[] = headers.map((name, idx) => {
    const rawNonEmptyCount = nonEmptyCounts[idx]!;
    const numericDenominator = numericDenominatorCounts[idx]!;
    const distinctSet = distinctSets[idx]!;
    const nums = numericLists[idx]!;
    const numericFraction = numericDenominator === 0 ? 0 : nums.length / numericDenominator;
    // When a column is purely numeric, numeric-only missing sentinels (e.g. "None") are missing
    // values rather than valid categories; for categorical columns, "None" stays a real label.
    const isPureNumeric = nums.length > 0 && numericFraction === 1;
    const nonEmptyCount = isPureNumeric ? numericDenominator : rawNonEmptyCount;
    const filteredDistinctValues = isPureNumeric
      ? Array.from(distinctSet).filter((v) => !isNumericMissingValueSentinel(v))
      : Array.from(distinctSet);
    const distinctCount = filteredDistinctValues.length;
    const sampleValues = isPureNumeric
      ? sampleLists[idx]!.filter((v) => !isNumericMissingValueSentinel(v))
      : sampleLists[idx]!;

    const distinctCapped = distinctCount > DISTINCT_VALUE_STORE_LIMIT;
    const col: CsvColumnProfile = {
      name,
      numericFraction,
      nonEmptyCount,
      distinctCount,
      ...(distinctCapped ? { distinctCapped: true } : {}),
      hasRepeatedValues: isPureNumeric ? hasRepeatedNumericFilteredFlags[idx]! : hasRepeatedFlags[idx]!,
      sampleValues,
      ...(!distinctCapped ? { distinctValues: filteredDistinctValues } : {}),
    };

    if (nums.length > 0) {
      nums.sort((a, b) => a - b);
      col.min = nums[0]!;
      col.max = nums[nums.length - 1]!;
      col.quantiles = {
        q20: computeQuantile(nums, 0.2),
        q35: computeQuantile(nums, 0.35),
        q50: computeQuantile(nums, 0.5),
        q65: computeQuantile(nums, 0.65),
        q80: computeQuantile(nums, 0.8),
      };
    }

    return col;
  });

  return {
    fileName,
    rowCount,
    delimiter: resolvedDelimiter,
    ...(prepared.skippedPreambleLines > 0 ? { skippedPreambleLines: prepared.skippedPreambleLines } : {}),
    ...(prepared.hasRRowNames ? { hasRRowNames: true } : {}),
    columns,
  };
}

/**
 * Profiles a CSV/TSV/semicolon Buffer (UTF-8, Windows-1252, or `.gz`) into a CsvProfile.
 */
export function profileCsvBuffer(fileName: string, buffer: Buffer, delimiter?: TabularDelimiter): CsvProfile {
  let rawBytes: Uint8Array = buffer;
  if (isGzipBytes(buffer)) {
    try {
      rawBytes = gunzipSync(buffer, { maxOutputLength: MAX_DECOMPRESSED_GZIP_BYTES });
    } catch (err) {
      const code = typeof err === "object" && err !== null && "code" in err ? (err as { code?: string }).code : undefined;
      if (code === "ERR_BUFFER_TOO_LARGE") {
        throw new Error(
          `Gzipped tabular file "${fileName}" exceeds maximum decompressed size of ${MAX_DECOMPRESSED_GZIP_BYTES} bytes (${Math.round(MAX_DECOMPRESSED_GZIP_BYTES / (1024 * 1024))} MiB); supply the uncompressed table instead`,
        );
      }
      throw err;
    }
  }
  const decoded = decodeTextBufferWithFallback(rawBytes);
  if (decoded === null) {
    throw new Error(`Tabular file "${fileName}" contains binary bytes and cannot be decoded as text`);
  }
  return profileCsvText(fileName, decoded.text, delimiter);
}

async function fileStartsWithGzipMagic(filePath: string): Promise<boolean> {
  const fh = await open(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(2);
    const { bytesRead } = await fh.read(buf, 0, 2, 0);
    return bytesRead >= 2 && isGzipBytes(buf);
  } finally {
    await fh.close();
  }
}

interface ResolvedTabularStreamSpec {
  layout: TabularLayoutInfo;
  encoding: TabularTextEncoding;
  isGzip: boolean;
}

async function resolveTabularStreamSpec(
  filePath: string,
  fileName?: string,
  delimiter?: TabularDelimiter,
  forceEncoding?: TabularTextEncoding,
): Promise<ResolvedTabularStreamSpec> {
  const prefix = await readTabularPrefixDecoded(
    filePath,
    undefined,
    undefined,
    forceEncoding !== undefined ? { forceEncoding } : undefined,
  );
  if (prefix === null) {
    throw new Error(`Tabular file "${fileName ?? path.basename(filePath)}" contains binary bytes and cannot be decoded as text`);
  }
  const hintName = fileName !== undefined && isTabularSourceFile(fileName) ? fileName : filePath;
  const layout = detectTabularLayout(prefix.text, hintName, delimiter, { wasTruncated: prefix.wasTruncated });
  return {
    layout,
    encoding: prefix.encoding,
    isGzip: prefix.isGzip,
  };
}

/**
 * Streams RFC-4180 CSV/TSV records one row at a time with bounded memory, matching `parseCsvRecords`.
 * Returning `false` from `onRecord` stops reading immediately after that record.
 */
async function streamCsvRecords(
  csvPath: string,
  delimiter: TabularDelimiter,
  onRecord: (fields: string[]) => boolean | void,
  streamSpec?: { encoding: TabularTextEncoding; isGzip: boolean; skipLeadingChars?: number },
): Promise<void> {
  const formatLabel = delimiter === "\t" ? "TSV" : "CSV";
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let pendingQuoteInQuotes = false;
  let fieldStartedQuoted = false;
  let fieldClosedQuote = false;
  let rowHadQuotedField = false;
  let pendingCR = false;
  let stoppedEarly = false;
  let emittedRows = 0;

  const emitRow = () => {
    const isEmptyUnquoted = !rowHadQuotedField && row.length === 1 && row[0]!.trim() === "";
    if (!isEmptyUnquoted) {
      emittedRows += 1;
      if (onRecord(row) === false) {
        stoppedEarly = true;
      }
    }
    row = [];
    rowHadQuotedField = false;
  };

  const handleOutsideChar = (ch: string, buf: string, idx: number, isFinalChunk: boolean): "continue" | "need-more" => {
    if (pendingCR) {
      pendingCR = false;
      if (ch === "\n") return "continue";
    }

    if (fieldClosedQuote) {
      if (ch === delimiter) {
        row.push(field);
        field = "";
        fieldStartedQuoted = false;
        fieldClosedQuote = false;
        return "continue";
      }
      if (ch === "\r" || ch === "\n") {
        row.push(field);
        field = "";
        fieldStartedQuoted = false;
        fieldClosedQuote = false;
        emitRow();
        if (ch === "\r") pendingCR = true;
        return "continue";
      }
      if (ch === " " || (delimiter !== "\t" && ch === "\t")) {
        return "continue";
      }
      throw new Error(`Malformed ${formatLabel}: unexpected character after closing quote`);
    }

    if (ch === '"') {
      if (!fieldStartedQuoted && field.length === 0) {
        if (delimiter === "\t") {
          const decision = checkQuotedTsvFieldStart(buf, idx, isFinalChunk);
          if (decision === "need-more") {
            return "need-more";
          }
          if (decision === "too-large") {
            throw new Error(
              `Malformed TSV: quoted field exceeds maximum size of ${MAX_TABULAR_FIELD_CHARS} characters`,
            );
          }
          if (decision === "unclosed") {
            throw new Error(`Malformed TSV: unclosed quoted field (row ${emittedRows + 1})`);
          }
          if (decision === "no") {
            field += ch;
            return "continue";
          }
        }
        inQuotes = true;
        fieldStartedQuoted = true;
        rowHadQuotedField = true;
        return "continue";
      }
      if (delimiter !== "\t") {
        throw new Error(`Malformed ${formatLabel}: unexpected quote inside unquoted field`);
      }
      field += ch;
      if (field.length > MAX_TABULAR_FIELD_CHARS) {
        throw new Error(`Malformed ${formatLabel}: field exceeds maximum size of ${MAX_TABULAR_FIELD_CHARS} characters`);
      }
      return "continue";
    }
    if (ch === delimiter) {
      row.push(field);
      field = "";
      fieldStartedQuoted = false;
      return "continue";
    }
    if (ch === "\r" || ch === "\n") {
      row.push(field);
      field = "";
      fieldStartedQuoted = false;
      emitRow();
      if (ch === "\r") pendingCR = true;
      return "continue";
    }
    field += ch;
    if (field.length > MAX_TABULAR_FIELD_CHARS) {
      throw new Error(`Malformed ${formatLabel}: field exceeds maximum size of ${MAX_TABULAR_FIELD_CHARS} characters`);
    }
    return "continue";
  };

  let carry = "";
  const processBuffer = (buf: string, isFinalChunk: boolean): void => {
    for (let i = 0; i < buf.length; i += 1) {
      if (stoppedEarly) return;
      const ch = buf[i]!;
      if (pendingQuoteInQuotes) {
        pendingQuoteInQuotes = false;
        if (ch === '"') {
          field += '"';
          if (field.length > MAX_TABULAR_FIELD_CHARS) {
            throw new Error(
              `Malformed ${formatLabel}: quoted field exceeds maximum size of ${MAX_TABULAR_FIELD_CHARS} characters`,
            );
          }
          continue;
        }
        inQuotes = false;
        fieldClosedQuote = true;
        handleOutsideChar(ch, buf, i, isFinalChunk);
        continue;
      }
      if (inQuotes) {
        if (ch === '"') {
          pendingQuoteInQuotes = true;
        } else {
          field += ch;
          if (field.length > MAX_TABULAR_FIELD_CHARS) {
            throw new Error(
              `Malformed ${formatLabel}: quoted field exceeds maximum size of ${MAX_TABULAR_FIELD_CHARS} characters`,
            );
          }
        }
        continue;
      }
      const status = handleOutsideChar(ch, buf, i, isFinalChunk);
      if (status === "need-more") {
        carry = buf.slice(i);
        return;
      }
    }
    carry = "";
  };

  const chunks = streamDecodedTextChunks(
    csvPath,
    streamSpec?.encoding ?? "utf-8",
    streamSpec?.isGzip ?? false,
    streamSpec?.skipLeadingChars ?? 0,
  );
  for await (const chunk of chunks) {
    const buf = carry.length > 0 ? carry + chunk : chunk;
    carry = "";
    processBuffer(buf, false);
    if (stoppedEarly) break;
  }

  if (stoppedEarly) return;
  if (carry.length > 0) {
    const remaining = carry;
    carry = "";
    processBuffer(remaining, true);
    if (stoppedEarly) return;
  }

  if (pendingQuoteInQuotes) {
    pendingQuoteInQuotes = false;
    inQuotes = false;
    fieldClosedQuote = true;
  }
  if (inQuotes) {
    throw new Error(`Malformed ${formatLabel}: unterminated quoted field`);
  }
  if (field.length > 0 || row.length > 0 || fieldStartedQuoted) {
    row.push(field);
    emitRow();
  }
}

/**
 * Reads the canonicalized header row (first non-empty logical record after any `#` / plate-reader preamble,
 * prepending `__row_name` for R `write.table` row names) of a tabular file by streaming until the first
 * record completes, so multiline fields in later rows never break header extraction.
 */
export async function readCsvHeaderStreaming(
  csvPath: string,
  fileName?: string,
  delimiter?: TabularDelimiter,
): Promise<string[]> {
  const resolvedName = fileName ?? path.basename(csvPath);
  const runPass = async (forceEncoding?: TabularTextEncoding): Promise<string[]> => {
    const spec = await resolveTabularStreamSpec(csvPath, fileName, delimiter, forceEncoding);
    const resolvedDelimiter = spec.layout.delimiter;
    const formatLabel = resolvedDelimiter === "\t" ? "TSV" : "CSV";
    let headers: string[] | undefined;

    await streamCsvRecords(
      csvPath,
      resolvedDelimiter,
      (rec) => {
        const cleaned = rec.map((raw, i) => (i === 0 ? raw.replace(/^\uFEFF/, "") : raw));
        headers = normalizeTabularHeaders(spec.layout.hasRRowNames ? ["__row_name", ...cleaned] : cleaned);
        return false;
      },
      { encoding: spec.encoding, isGzip: spec.isGzip, skipLeadingChars: spec.layout.bodyStartOffset },
    );

    if (headers === undefined) {
      throw new Error(`${formatLabel} file "${resolvedName}" is empty`);
    }
    return headers;
  };
  try {
    return await runPass();
  } catch (err) {
    if (err instanceof Utf8StreamDecodeError) {
      return await runPass("windows-1252");
    }
    throw err;
  }
}

/**
 * Counts data rows (excluding preamble, header, and blank lines) in a tabular file by streaming with O(1) memory.
 */
export async function countCsvDataRowsStreaming(csvPath: string, delimiter?: TabularDelimiter): Promise<number> {
  const runPass = async (forceEncoding?: TabularTextEncoding): Promise<number> => {
    const spec = await resolveTabularStreamSpec(csvPath, undefined, delimiter, forceEncoding);
    const resolvedDelimiter = spec.layout.delimiter;
    let totalRecords = 0;
    let inQuotes = false;
    const formatLabel = resolvedDelimiter === "\t" ? "TSV" : "CSV";
    let pendingQuoteInQuotes = false;
    let fieldStartedQuoted = false;
    let fieldClosedQuote = false;
    let rowHadQuotedField = false;
    let rowHasNonSpace = false;
    let rowHasDelimiter = false;
    let fieldHasChars = false;
    let fieldLen = 0;
    let pendingCR = false;

    const finishRow = () => {
      const isEmptyUnquoted = !rowHadQuotedField && !rowHasDelimiter && !rowHasNonSpace;
      if (!isEmptyUnquoted) {
        totalRecords += 1;
      }
      rowHadQuotedField = false;
      rowHasNonSpace = false;
      rowHasDelimiter = false;
      fieldStartedQuoted = false;
      fieldClosedQuote = false;
      fieldHasChars = false;
      fieldLen = 0;
    };

    const handleOutsideChar = (ch: string, buf: string, idx: number, isFinalChunk: boolean): "continue" | "need-more" => {
      if (pendingCR) {
        pendingCR = false;
        if (ch === "\n") return "continue";
      }
      if (fieldClosedQuote) {
        if (ch === resolvedDelimiter) {
          rowHasDelimiter = true;
          fieldStartedQuoted = false;
          fieldClosedQuote = false;
          fieldHasChars = false;
          fieldLen = 0;
          return "continue";
        }
        if (ch === "\r" || ch === "\n") {
          finishRow();
          if (ch === "\r") pendingCR = true;
          return "continue";
        }
        if (ch === " " || (resolvedDelimiter !== "\t" && ch === "\t")) {
          return "continue";
        }
        throw new Error(`Malformed ${formatLabel}: unexpected character after closing quote`);
      }
      if (ch === '"') {
        if (!fieldStartedQuoted && !fieldHasChars) {
          if (resolvedDelimiter === "\t") {
            const decision = checkQuotedTsvFieldStart(buf, idx, isFinalChunk);
            if (decision === "need-more") {
              return "need-more";
            }
            if (decision === "too-large") {
              throw new Error(
                `Malformed TSV: quoted field exceeds maximum size of ${MAX_TABULAR_FIELD_CHARS} characters`,
              );
            }
            if (decision === "unclosed") {
              throw new Error(`Malformed TSV: unclosed quoted field (row ${totalRecords + 1})`);
            }
            if (decision === "no") {
              fieldHasChars = true;
              fieldLen = 1;
              rowHasNonSpace = true;
              return "continue";
            }
          }
          inQuotes = true;
          fieldStartedQuoted = true;
          rowHadQuotedField = true;
          fieldLen = 0;
          return "continue";
        }
        if (resolvedDelimiter !== "\t") {
          throw new Error(`Malformed ${formatLabel}: unexpected quote inside unquoted field`);
        }
        fieldHasChars = true;
        fieldLen += 1;
        if (fieldLen > MAX_TABULAR_FIELD_CHARS) {
          throw new Error(
            `Malformed ${formatLabel}: field exceeds maximum size of ${MAX_TABULAR_FIELD_CHARS} characters`,
          );
        }
        rowHasNonSpace = true;
        return "continue";
      }
      if (ch === resolvedDelimiter) {
        rowHasDelimiter = true;
        fieldStartedQuoted = false;
        fieldHasChars = false;
        fieldLen = 0;
        return "continue";
      }
      if (ch === "\r" || ch === "\n") {
        finishRow();
        if (ch === "\r") pendingCR = true;
        return "continue";
      }
      fieldHasChars = true;
      fieldLen += 1;
      if (fieldLen > MAX_TABULAR_FIELD_CHARS) {
        throw new Error(
          `Malformed ${formatLabel}: field exceeds maximum size of ${MAX_TABULAR_FIELD_CHARS} characters`,
        );
      }
      if (ch !== " " && (resolvedDelimiter === "\t" || ch !== "\t")) {
        rowHasNonSpace = true;
      }
      return "continue";
    };

    let carry = "";
    const processBuffer = (buf: string, isFinalChunk: boolean): void => {
      for (let i = 0; i < buf.length; i += 1) {
        const ch = buf[i]!;
        if (pendingQuoteInQuotes) {
          pendingQuoteInQuotes = false;
          if (ch === '"') {
            fieldLen += 1;
            if (fieldLen > MAX_TABULAR_FIELD_CHARS) {
              throw new Error(
                `Malformed ${formatLabel}: quoted field exceeds maximum size of ${MAX_TABULAR_FIELD_CHARS} characters`,
              );
            }
            continue;
          }
          inQuotes = false;
          fieldClosedQuote = true;
          handleOutsideChar(ch, buf, i, isFinalChunk);
          continue;
        }
        if (inQuotes) {
          if (ch === '"') {
            pendingQuoteInQuotes = true;
          } else {
            fieldLen += 1;
            if (fieldLen > MAX_TABULAR_FIELD_CHARS) {
              throw new Error(
                `Malformed ${formatLabel}: quoted field exceeds maximum size of ${MAX_TABULAR_FIELD_CHARS} characters`,
              );
            }
          }
          continue;
        }
        const status = handleOutsideChar(ch, buf, i, isFinalChunk);
        if (status === "need-more") {
          carry = buf.slice(i);
          return;
        }
      }
      carry = "";
    };

    const chunks = streamDecodedTextChunks(csvPath, spec.encoding, spec.isGzip, spec.layout.bodyStartOffset);
    for await (const chunk of chunks) {
      const buf = carry.length > 0 ? carry + chunk : chunk;
      carry = "";
      processBuffer(buf, false);
    }

    if (carry.length > 0) {
      const remaining = carry;
      carry = "";
      processBuffer(remaining, true);
    }

    if (pendingQuoteInQuotes) {
      pendingQuoteInQuotes = false;
      inQuotes = false;
      fieldClosedQuote = true;
    }
    if (inQuotes) {
      throw new Error(`Malformed ${formatLabel}: unclosed quoted field`);
    }
    if (fieldHasChars || rowHasDelimiter || fieldStartedQuoted) {
      finishRow();
    }
    return Math.max(0, totalRecords - 1);
  };
  try {
    return await runPass();
  } catch (err) {
    if (err instanceof Utf8StreamDecodeError) {
      return await runPass("windows-1252");
    }
    throw err;
  }
}

/**
 * Streams ALL rows of a tabular file with bounded memory, capturing exact row counts, exact numeric
 * min/max, uncapped `hasRepeatedValues`, distinct categorical levels (up to `distinctCap`, marking
 * `distinctCapped: true` when exceeded), and bounded reservoir-sampled quantiles.
 */
export async function profileCsvFileStreaming(
  csvPath: string,
  fileName?: string,
  delimiter?: TabularDelimiter,
  options: { distinctCap?: number; quantileSampleLimit?: number } = {},
): Promise<CsvProfile> {
  const resolvedName = fileName ?? path.basename(csvPath);
  const distinctCap = Math.max(MAX_GROUP_DISTINCT_COUNT + 1, options.distinctCap ?? STREAMING_DISTINCT_VALUE_CAP);

  const runPass = async (forceEncoding?: TabularTextEncoding): Promise<CsvProfile> => {
    const spec = await resolveTabularStreamSpec(csvPath, fileName, delimiter, forceEncoding);
    const resolvedDelimiter = spec.layout.delimiter;
    const formatLabel = resolvedDelimiter === "\t" ? "TSV" : "CSV";

    let headers: string[] | undefined;
    let colCount = 0;
    let rowCount = 0;
    let nonEmptyCounts: number[] = [];
    let numericDenominatorCounts: number[] = [];
    let distinctSets: Array<Set<string> | undefined> = [];
    let distinctCappedFlags: boolean[] = [];
    let hasRepeatedFlags: boolean[] = [];
    let hasRepeatedNumericFilteredFlags: boolean[] = [];
    let repeatHashSets: Array<Set<bigint> | undefined> = [];
    let sampleLists: string[][] = [];
    let numericCounts: number[] = [];
    let numericMins: Array<number | undefined> = [];
    let numericMaxs: Array<number | undefined> = [];
    let numericReservoirs: number[][] = [];
    let quantileSampleLimit = STREAMING_QUANTILE_SAMPLE_LIMIT_NARROW;
    // Deterministic 32-bit LCG for reproducible reservoir sampling across runs.
    let rngState = 0x12345678;
    const nextRandInt = (bound: number): number => {
      rngState = (Math.imul(rngState, 1664525) + 1013904223) >>> 0;
      return rngState % bound;
    };

    await streamCsvRecords(
      csvPath,
      resolvedDelimiter,
      (rec) => {
        if (headers === undefined) {
          headers = normalizeTabularHeaders(spec.layout.hasRRowNames ? ["__row_name", ...rec] : rec);
          colCount = headers.length;
          nonEmptyCounts = new Array<number>(colCount).fill(0);
          numericDenominatorCounts = new Array<number>(colCount).fill(0);
          distinctSets = Array.from({ length: colCount }, () => new Set<string>());
          distinctCappedFlags = new Array<boolean>(colCount).fill(false);
          hasRepeatedFlags = new Array<boolean>(colCount).fill(false);
          hasRepeatedNumericFilteredFlags = new Array<boolean>(colCount).fill(false);
          repeatHashSets = new Array<Set<bigint> | undefined>(colCount).fill(undefined);
          sampleLists = Array.from({ length: colCount }, () => []);
          numericCounts = new Array<number>(colCount).fill(0);
          numericMins = new Array<number | undefined>(colCount).fill(undefined);
          numericMaxs = new Array<number | undefined>(colCount).fill(undefined);
          quantileSampleLimit =
            options.quantileSampleLimit ??
            (colCount > STREAMING_WIDE_COLUMN_THRESHOLD
              ? STREAMING_QUANTILE_SAMPLE_LIMIT_WIDE
              : STREAMING_QUANTILE_SAMPLE_LIMIT_NARROW);
          numericReservoirs = Array.from({ length: colCount }, () => []);
          return;
        }

        rowCount += 1;
        if (rec.length !== colCount) {
          throw new Error(
            `${formatLabel} file "${resolvedName}" row ${rowCount + 1} has ${rec.length} columns; expected ${colCount}`,
          );
        }
        for (let colIdx = 0; colIdx < colCount; colIdx += 1) {
          const rawCell = rec[colIdx]!;
          const trimmed = rawCell.trim();
          if (isMissingValueSentinel(trimmed)) continue;

          nonEmptyCounts[colIdx] = nonEmptyCounts[colIdx]! + 1;
          const isNumSentinel = isNumericMissingValueSentinel(trimmed);
          if (!distinctCappedFlags[colIdx]) {
            const set = distinctSets[colIdx]!;
            if (set.has(trimmed)) {
              hasRepeatedFlags[colIdx] = true;
              if (!isNumSentinel) {
                hasRepeatedNumericFilteredFlags[colIdx] = true;
              }
            } else if (set.size < distinctCap) {
              set.add(trimmed);
              const samples = sampleLists[colIdx]!;
              if (samples.length < SAMPLE_VALUE_LIMIT) {
                samples.push(trimmed);
              }
            } else {
              distinctCappedFlags[colIdx] = true;
              if (!hasRepeatedNumericFilteredFlags[colIdx]) {
                const hashes = new Set<bigint>();
                for (const existing of set) {
                  hashes.add(hashString64(existing));
                }
                const curHash = hashString64(trimmed);
                if (hashes.has(curHash)) {
                  hasRepeatedFlags[colIdx] = true;
                  if (!isNumSentinel) {
                    hasRepeatedNumericFilteredFlags[colIdx] = true;
                  }
                } else {
                  hashes.add(curHash);
                }
                if (!hasRepeatedNumericFilteredFlags[colIdx]) {
                  repeatHashSets[colIdx] = hashes;
                }
              }
              // Release full string set memory once capped; distinctCapped tells validators the set was truncated.
              distinctSets[colIdx] = undefined;
            }
          } else if (!hasRepeatedNumericFilteredFlags[colIdx]) {
            const hashes = repeatHashSets[colIdx];
            if (hashes !== undefined) {
              const curHash = hashString64(trimmed);
              if (hashes.has(curHash)) {
                hasRepeatedFlags[colIdx] = true;
                if (!isNumSentinel) {
                  hasRepeatedNumericFilteredFlags[colIdx] = true;
                  repeatHashSets[colIdx] = undefined;
                }
              } else {
                hashes.add(curHash);
              }
            }
          }

          if (!isNumSentinel) {
            numericDenominatorCounts[colIdx] = numericDenominatorCounts[colIdx]! + 1;
            const num = parseNumericCell(trimmed);
            if (num !== null) {
              const nextNumericCount = numericCounts[colIdx]! + 1;
              numericCounts[colIdx] = nextNumericCount;
              const curMin = numericMins[colIdx];
              if (curMin === undefined || num < curMin) numericMins[colIdx] = num;
              const curMax = numericMaxs[colIdx];
              if (curMax === undefined || num > curMax) numericMaxs[colIdx] = num;

              const reservoir = numericReservoirs[colIdx]!;
              if (reservoir.length < quantileSampleLimit) {
                reservoir.push(num);
              } else {
                const replaceIdx = nextRandInt(nextNumericCount);
                if (replaceIdx < quantileSampleLimit) {
                  reservoir[replaceIdx] = num;
                }
              }
            }
          }
        }
      },
      { encoding: spec.encoding, isGzip: spec.isGzip, skipLeadingChars: spec.layout.bodyStartOffset },
    );

    if (headers === undefined) {
      throw new Error(`${formatLabel} file "${resolvedName}" is empty`);
    }

    const columns: CsvColumnProfile[] = headers.map((name, idx) => {
      const rawNonEmptyCount = nonEmptyCounts[idx]!;
      const numericDenominator = numericDenominatorCounts[idx]!;
      const capped = distinctCappedFlags[idx]!;
      const distinctSet = distinctSets[idx];
      const numCount = numericCounts[idx]!;
      const numericFraction = numericDenominator === 0 ? 0 : numCount / numericDenominator;
      const isPureNumeric = numCount > 0 && numericFraction === 1;
      const nonEmptyCount = isPureNumeric ? numericDenominator : rawNonEmptyCount;
      const filteredDistinctValues =
        !capped && distinctSet !== undefined
          ? isPureNumeric
            ? Array.from(distinctSet).filter((v) => !isNumericMissingValueSentinel(v))
            : Array.from(distinctSet)
          : undefined;
      const distinctCount = capped ? distinctCap + 1 : (filteredDistinctValues?.length ?? 0);
      const sampleValues = isPureNumeric
        ? sampleLists[idx]!.filter((v) => !isNumericMissingValueSentinel(v))
        : sampleLists[idx]!;

      const col: CsvColumnProfile = {
        name,
        numericFraction,
        nonEmptyCount,
        distinctCount,
        ...(capped ? { distinctCapped: true } : {}),
        hasRepeatedValues: isPureNumeric ? hasRepeatedNumericFilteredFlags[idx]! : hasRepeatedFlags[idx]!,
        sampleValues,
        ...(filteredDistinctValues !== undefined ? { distinctValues: filteredDistinctValues } : {}),
      };

      if (numCount > 0) {
        col.min = numericMins[idx]!;
        col.max = numericMaxs[idx]!;
        const reservoir = numericReservoirs[idx]!;
        if (reservoir.length > 0) {
          reservoir.sort((a, b) => a - b);
          col.quantiles = {
            q20: computeQuantile(reservoir, 0.2),
            q35: computeQuantile(reservoir, 0.35),
            q50: computeQuantile(reservoir, 0.5),
            q65: computeQuantile(reservoir, 0.65),
            q80: computeQuantile(reservoir, 0.8),
          };
        }
      }

      return col;
    });

    return {
      fileName: resolvedName,
      rowCount,
      delimiter: resolvedDelimiter,
      ...(spec.layout.skippedPreambleLines > 0 ? { skippedPreambleLines: spec.layout.skippedPreambleLines } : {}),
      ...(spec.layout.hasRRowNames ? { hasRRowNames: true } : {}),
      columns,
    };
  };

  try {
    return await runPass();
  } catch (err) {
    if (err instanceof Utf8StreamDecodeError) {
      return await runPass("windows-1252");
    }
    throw err;
  }
}

/**
 * Reads and profiles a CSV, TSV, or semicolon-delimited file on disk into column statistics and
 * quantiles, automatically streaming `.gz` files and files larger than 64 MiB with bounded memory.
 */
export async function profileCsvFile(
  csvPath: string,
  fileName?: string,
  delimiter?: TabularDelimiter,
): Promise<CsvProfile> {
  const resolvedName = fileName ?? path.basename(csvPath);
  const fileStat = await stat(csvPath);
  if (
    fileStat.size > MAX_CSV_PROFILE_FULL_BYTES ||
    csvPath.toLowerCase().endsWith(".gz") ||
    resolvedName.toLowerCase().endsWith(".gz") ||
    (await fileStartsWithGzipMagic(csvPath))
  ) {
    return profileCsvFileStreaming(csvPath, resolvedName, delimiter);
  }
  const { text: rawText } = await readTabularTextDecoded(csvPath);
  const hintName = fileName !== undefined && isTabularSourceFile(fileName) ? fileName : csvPath;
  const prepared = prepareTabularText(rawText, hintName, delimiter);
  return profileCsvText(resolvedName, rawText, prepared.delimiter);
}

function columnContainsValue(col: CsvColumnProfile, target: string): boolean {
  if (col.distinctCapped) return true;
  const pool = col.distinctValues ?? col.sampleValues;
  return pool.includes(target);
}

/**
 * Validates a check's declared experimental design against the actual profiled CSV headers,
 * column types, distinct levels, and numeric range. Throws on any violation.
 */
export function validateCheckDesignAgainstCsv(design: CheckDesign, profile: CsvProfile): void {
  const colsByName = new Map<string, CsvColumnProfile>(profile.columns.map((c) => [c.name, c]));
  const available = profile.columns.map((c) => c.name).join(", ");

  const requireColumn = (colName: string, fieldLabel: string): CsvColumnProfile => {
    const trimmed = colName.trim();
    if (trimmed.length === 0) {
      throw new Error(`design.${fieldLabel} must be a non-empty column name`);
    }
    const col = colsByName.get(trimmed);
    if (!col) {
      throw new Error(
        `design.${fieldLabel} ("${trimmed}") does not exist in CSV "${profile.fileName}" (available: ${available})`,
      );
    }
    return col;
  };

  const valueCol = requireColumn(design.value_column, "value_column");
  if (valueCol.nonEmptyCount === 0 || valueCol.numericFraction < MIN_VALUE_NUMERIC_FRACTION) {
    const commaFormattedRe = /^-?\d+(?:,\d+)+$/;
    const commaFormattedExample =
      valueCol.sampleValues.find((v) => commaFormattedRe.test(v.trim())) ??
      valueCol.distinctValues?.find((v) => commaFormattedRe.test(v.trim()));
    const commaHint =
      commaFormattedExample !== undefined
        ? `; detected comma-formatted values such as "${commaFormattedExample.trim()}" (decimal comma or thousands separator; verify format before normalizing)`
        : "";
    throw new Error(
      `design.value_column ("${valueCol.name}") must be numeric (>= ${MIN_VALUE_NUMERIC_FRACTION * 100}% numeric, got ${(valueCol.numericFraction * 100).toFixed(1)}%${commaHint})`,
    );
  }

  if (design.unit_column !== undefined) {
    requireColumn(design.unit_column, "unit_column");
  }

  if (design.visit_column !== undefined) {
    requireColumn(design.visit_column, "visit_column");
  }

  if (design.block_column !== undefined) {
    requireColumn(design.block_column, "block_column");
  }

  if (design.group_columns !== undefined) {
    if (design.group_columns.length > MAX_GROUP_COLUMNS) {
      throw new Error(`design.group_columns must contain at most ${MAX_GROUP_COLUMNS} columns (got ${design.group_columns.length})`);
    }
    const seen = new Set<string>();
    for (let i = 0; i < design.group_columns.length; i += 1) {
      const groupColName = design.group_columns[i]!;
      const groupCol = requireColumn(groupColName, `group_columns[${i}]`);
      if (seen.has(groupCol.name)) {
        throw new Error(`design.group_columns contains duplicate column "${groupCol.name}"`);
      }
      seen.add(groupCol.name);
      if (groupCol.distinctCount < MIN_GROUP_DISTINCT_COUNT || groupCol.distinctCount > MAX_GROUP_DISTINCT_COUNT) {
        throw new Error(
          `design.group_columns[${i}] ("${groupCol.name}") must have between ${MIN_GROUP_DISTINCT_COUNT} and ${MAX_GROUP_DISTINCT_COUNT} distinct values (got ${groupCol.distinctCount})`,
        );
      }
    }
  }

  const comparison = design.comparison;
  if (comparison.kind === "two-group") {
    const condCol = requireColumn(comparison.condition_column, "comparison.condition_column");
    const groupA = comparison.group_a.trim();
    const groupB = comparison.group_b.trim();
    if (groupA.length === 0 || groupB.length === 0) {
      throw new Error("design.comparison.group_a and group_b must be non-empty strings");
    }
    if (groupA === groupB) {
      throw new Error(`design.comparison.group_a and group_b must differ (got "${groupA}")`);
    }
    if (!columnContainsValue(condCol, groupA)) {
      throw new Error(
        `design.comparison.group_a ("${groupA}") was not found in condition column "${condCol.name}" of "${profile.fileName}"`,
      );
    }
    if (!columnContainsValue(condCol, groupB)) {
      throw new Error(
        `design.comparison.group_b ("${groupB}") was not found in condition column "${condCol.name}" of "${profile.fileName}"`,
      );
    }
    if (comparison.control_label !== undefined) {
      const controlLabel = comparison.control_label.trim();
      if (controlLabel.length === 0) {
        throw new Error("design.comparison.control_label must be a non-empty string when provided");
      }
      if (!columnContainsValue(condCol, controlLabel)) {
        throw new Error(
          `design.comparison.control_label ("${controlLabel}") was not found in condition column "${condCol.name}" of "${profile.fileName}"`,
        );
      }
    }
  } else if (comparison.kind === "threshold") {
    const thresholdCol = requireColumn(comparison.threshold_column, "comparison.threshold_column");
    if (typeof comparison.cutoff !== "number" || !Number.isFinite(comparison.cutoff)) {
      throw new Error("design.comparison.cutoff must be a finite number");
    }
    if (thresholdCol.min === undefined || thresholdCol.max === undefined) {
      throw new Error(
        `design.comparison.threshold_column ("${thresholdCol.name}") has no numeric values in "${profile.fileName}"`,
      );
    }
    if (!(comparison.cutoff > thresholdCol.min && comparison.cutoff < thresholdCol.max)) {
      throw new Error(
        `design.comparison.cutoff (${comparison.cutoff}) must lie strictly inside (${thresholdCol.min}, ${thresholdCol.max}) of "${thresholdCol.name}"`,
      );
    }
  } else {
    throw new Error(`Unsupported design.comparison.kind: "${String((comparison as { kind?: unknown }).kind)}"`);
  }
}
