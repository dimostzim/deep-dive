// Pure RFC-4180 CSV/TSV column profiler and CheckDesign validator for Deep Dive v2 (zero external dependencies).

import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { detectTabularDelimiter, parseCsvRecords } from "./store.ts";
import type { CheckDesign } from "./types.ts";

export { parseCsvRecords };

export function isTabularSourceFile(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.endsWith(".csv") || lower.endsWith(".tsv");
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

/**
 * Profiles CSV/TSV text into per-column types, counts, samples, min/max, and quantiles.
 */
export function profileCsvText(fileName: string, rawText: string, delimiter?: "," | "\t"): CsvProfile {
  const resolvedDelimiter = delimiter ?? detectTabularDelimiter(fileName);
  const formatLabel = resolvedDelimiter === "\t" ? "TSV" : "CSV";
  const records = parseCsvRecords(rawText, resolvedDelimiter);
  if (records.length === 0) {
    throw new Error(`${formatLabel} file "${fileName}" is empty`);
  }

  const headers = records[0]!.map((h) => h.trim());
  const seenHeaders = new Set<string>();
  for (const h of headers) {
    if (h.length === 0) {
      throw new Error(`${formatLabel} file "${fileName}" contains an empty header column`);
    }
    if (seenHeaders.has(h)) {
      throw new Error(`${formatLabel} file "${fileName}" contains duplicate header column "${h}"`);
    }
    seenHeaders.add(h);
  }

  const colCount = headers.length;
  const rowCount = records.length - 1;
  const nonEmptyCounts = new Array<number>(colCount).fill(0);
  const distinctSets: Array<Set<string>> = Array.from({ length: colCount }, () => new Set<string>());
  const sampleLists: string[][] = Array.from({ length: colCount }, () => []);
  const numericLists: number[][] = Array.from({ length: colCount }, () => []);

  for (let rowIdx = 1; rowIdx < records.length; rowIdx += 1) {
    const rec = records[rowIdx]!;
    for (let colIdx = 0; colIdx < colCount; colIdx += 1) {
      const rawCell = rec[colIdx] ?? "";
      const trimmed = rawCell.trim();
      if (trimmed.length === 0) continue;

      nonEmptyCounts[colIdx] = nonEmptyCounts[colIdx]! + 1;
      const set = distinctSets[colIdx]!;
      if (!set.has(trimmed)) {
        set.add(trimmed);
        const samples = sampleLists[colIdx]!;
        if (samples.length < SAMPLE_VALUE_LIMIT) {
          samples.push(trimmed);
        }
      }
      const num = Number(trimmed);
      if (Number.isFinite(num)) {
        numericLists[colIdx]!.push(num);
      }
    }
  }

  const columns: CsvColumnProfile[] = headers.map((name, idx) => {
    const nonEmptyCount = nonEmptyCounts[idx]!;
    const distinctSet = distinctSets[idx]!;
    const distinctCount = distinctSet.size;
    const nums = numericLists[idx]!;
    const numericFraction = nonEmptyCount === 0 ? 0 : nums.length / nonEmptyCount;
    const sampleValues = sampleLists[idx]!;

    const distinctCapped = distinctCount > DISTINCT_VALUE_STORE_LIMIT;
    const col: CsvColumnProfile = {
      name,
      numericFraction,
      nonEmptyCount,
      distinctCount,
      ...(distinctCapped ? { distinctCapped: true } : {}),
      sampleValues,
      ...(!distinctCapped ? { distinctValues: Array.from(distinctSet) } : {}),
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
    columns,
  };
}

/**
 * Profiles a UTF-8 CSV/TSV Buffer into a CsvProfile.
 */
export function profileCsvBuffer(fileName: string, buffer: Buffer, delimiter?: "," | "\t"): CsvProfile {
  return profileCsvText(fileName, buffer.toString("utf8"), delimiter);
}

function resolveTabularDelimiter(filePath: string, fileName?: string, delimiter?: "," | "\t"): "," | "\t" {
  return (
    delimiter ??
    (fileName !== undefined && isTabularSourceFile(fileName)
      ? detectTabularDelimiter(fileName)
      : detectTabularDelimiter(filePath))
  );
}

const MAX_TSV_QUOTE_LOOKAHEAD_CHARS = 1024 * 1024;

/**
 * Streaming look-ahead matching `isValidQuotedTsvFieldStart` in `store.ts`: determines whether an
 * opening `"` at the start of a TSV field closes before `\t`, `\r`, `\n`, or EOF (treating bare
 * quotes like `"5 inch` or `"A" allele` as literal unquoted text).
 */
function checkQuotedTsvFieldStart(
  text: string,
  startQuoteIdx: number,
  isFinalChunk: boolean,
): "yes" | "no" | "need-more" {
  let j = startQuoteIdx + 1;
  while (j < text.length) {
    if (text[j] === '"') {
      if (j + 1 >= text.length) {
        return isFinalChunk ? "yes" : "need-more";
      }
      if (text[j + 1] === '"') {
        j += 2;
        continue;
      }
      let k = j + 1;
      while (k < text.length && text[k] === " ") {
        k += 1;
      }
      if (k >= text.length) {
        return isFinalChunk ? "yes" : "need-more";
      }
      return text[k] === "\t" || text[k] === "\r" || text[k] === "\n" ? "yes" : "no";
    }
    j += 1;
  }
  if (isFinalChunk || text.length - startQuoteIdx >= MAX_TSV_QUOTE_LOOKAHEAD_CHARS) {
    return "no";
  }
  return "need-more";
}

/**
 * Streams RFC-4180 CSV/TSV records one row at a time with bounded memory, matching `parseCsvRecords`.
 * Returning `false` from `onRecord` stops reading immediately after that record.
 */
async function streamCsvRecords(
  csvPath: string,
  delimiter: "," | "\t",
  onRecord: (fields: string[]) => boolean | void,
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
  let sawAnyChunk = false;
  let stoppedEarly = false;

  const emitRow = () => {
    const isEmptyUnquoted = !rowHadQuotedField && row.length === 1 && row[0]!.trim() === "";
    if (!isEmptyUnquoted) {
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

    if (ch === '"' && !fieldStartedQuoted && field.length === 0) {
      if (delimiter === "\t") {
        const decision = checkQuotedTsvFieldStart(buf, idx, isFinalChunk);
        if (decision === "need-more") {
          return "need-more";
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

  const stream = createReadStream(csvPath, { encoding: "utf8", highWaterMark: 256 * 1024 });
  try {
    for await (const rawChunk of stream) {
      let chunk = rawChunk as string;
      if (!sawAnyChunk) {
        sawAnyChunk = true;
        if (chunk.startsWith("\uFEFF")) {
          chunk = chunk.slice(1);
        }
      }
      const buf = carry.length > 0 ? carry + chunk : chunk;
      carry = "";
      processBuffer(buf, false);
      if (stoppedEarly) break;
    }
  } finally {
    stream.destroy();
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
 * Reads the header row (first non-empty logical record) of a CSV/TSV file by streaming until the
 * first record completes, so multiline fields in later rows never break header extraction.
 * Blank unnamed index columns (e.g. pandas `to_csv()` leading `,col1,col2`) and duplicate header
 * labels are skipped/deduplicated so all named columns are still returned for display and privacy
 * scrubbing.
 */
export async function readCsvHeaderStreaming(
  csvPath: string,
  fileName?: string,
  delimiter?: "," | "\t",
): Promise<string[]> {
  const resolvedName = fileName ?? path.basename(csvPath);
  const resolvedDelimiter = resolveTabularDelimiter(csvPath, fileName, delimiter);
  const formatLabel = resolvedDelimiter === "\t" ? "TSV" : "CSV";
  let headers: string[] | undefined;

  await streamCsvRecords(csvPath, resolvedDelimiter, (rec) => {
    const parsedHeaders: string[] = [];
    const seenHeaders = new Set<string>();
    for (let i = 0; i < rec.length; i += 1) {
      const raw = i === 0 ? rec[i]!.replace(/^\uFEFF/, "") : rec[i]!;
      const h = raw.trim();
      if (h.length === 0 || seenHeaders.has(h)) continue;
      seenHeaders.add(h);
      parsedHeaders.push(h);
    }
    headers = parsedHeaders;
    return false;
  });

  if (headers === undefined) {
    throw new Error(`${formatLabel} file "${resolvedName}" is empty`);
  }
  return headers;
}

/**
 * Counts data rows (excluding the header and blank lines) in a CSV/TSV file by streaming with O(1) memory.
 */
export async function countCsvDataRowsStreaming(csvPath: string, delimiter?: "," | "\t"): Promise<number> {
  const resolvedDelimiter = delimiter ?? detectTabularDelimiter(csvPath);
  let totalRecords = 0;
  let inQuotes = false;
  let pendingQuoteInQuotes = false;
  let fieldStartedQuoted = false;
  let fieldClosedQuote = false;
  let rowHadQuotedField = false;
  let rowHasNonSpace = false;
  let rowHasDelimiter = false;
  let fieldHasChars = false;
  let pendingCR = false;
  let sawAnyChunk = false;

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
        return "continue";
      }
      if (ch === "\r" || ch === "\n") {
        finishRow();
        if (ch === "\r") pendingCR = true;
        return "continue";
      }
      return "continue";
    }
    if (ch === '"' && !fieldStartedQuoted && !fieldHasChars) {
      if (resolvedDelimiter === "\t") {
        const decision = checkQuotedTsvFieldStart(buf, idx, isFinalChunk);
        if (decision === "need-more") {
          return "need-more";
        }
        if (decision === "no") {
          fieldHasChars = true;
          rowHasNonSpace = true;
          return "continue";
        }
      }
      inQuotes = true;
      fieldStartedQuoted = true;
      rowHadQuotedField = true;
      return "continue";
    }
    if (ch === resolvedDelimiter) {
      rowHasDelimiter = true;
      fieldStartedQuoted = false;
      fieldHasChars = false;
      return "continue";
    }
    if (ch === "\r" || ch === "\n") {
      finishRow();
      if (ch === "\r") pendingCR = true;
      return "continue";
    }
    fieldHasChars = true;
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
        if (ch === '"') continue;
        inQuotes = false;
        fieldClosedQuote = true;
        handleOutsideChar(ch, buf, i, isFinalChunk);
        continue;
      }
      if (inQuotes) {
        if (ch === '"') pendingQuoteInQuotes = true;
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

  const stream = createReadStream(csvPath, { encoding: "utf8", highWaterMark: 256 * 1024 });
  try {
    for await (const rawChunk of stream) {
      let chunk = rawChunk as string;
      if (!sawAnyChunk) {
        sawAnyChunk = true;
        if (chunk.startsWith("\uFEFF")) {
          chunk = chunk.slice(1);
        }
      }
      const buf = carry.length > 0 ? carry + chunk : chunk;
      carry = "";
      processBuffer(buf, false);
    }
  } finally {
    stream.destroy();
  }

  if (carry.length > 0) {
    const remaining = carry;
    carry = "";
    processBuffer(remaining, true);
  }

  if (fieldHasChars || rowHasDelimiter || fieldStartedQuoted) {
    finishRow();
  }
  return Math.max(0, totalRecords - 1);
}

/**
 * Streams ALL rows of a CSV/TSV file with bounded memory, capturing exact row counts, exact numeric
 * min/max, distinct categorical levels (up to `distinctCap`, marking `distinctCapped: true` when
 * exceeded), and bounded reservoir-sampled quantiles.
 */
export async function profileCsvFileStreaming(
  csvPath: string,
  fileName?: string,
  delimiter?: "," | "\t",
  options: { distinctCap?: number; quantileSampleLimit?: number } = {},
): Promise<CsvProfile> {
  const resolvedName = fileName ?? path.basename(csvPath);
  const resolvedDelimiter = resolveTabularDelimiter(csvPath, fileName, delimiter);
  const formatLabel = resolvedDelimiter === "\t" ? "TSV" : "CSV";
  const distinctCap = Math.max(MAX_GROUP_DISTINCT_COUNT + 1, options.distinctCap ?? STREAMING_DISTINCT_VALUE_CAP);

  let headers: string[] | undefined;
  let colCount = 0;
  let rowCount = 0;
  let nonEmptyCounts: number[] = [];
  let distinctSets: Array<Set<string> | undefined> = [];
  let distinctCappedFlags: boolean[] = [];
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

  await streamCsvRecords(csvPath, resolvedDelimiter, (rec) => {
    if (headers === undefined) {
      const parsedHeaders = rec.map((h) => h.trim());
      const seenHeaders = new Set<string>();
      for (const h of parsedHeaders) {
        if (h.length === 0) {
          throw new Error(`${formatLabel} file "${resolvedName}" contains an empty header column`);
        }
        if (seenHeaders.has(h)) {
          throw new Error(`${formatLabel} file "${resolvedName}" contains duplicate header column "${h}"`);
        }
        seenHeaders.add(h);
      }
      headers = parsedHeaders;
      colCount = headers.length;
      nonEmptyCounts = new Array<number>(colCount).fill(0);
      distinctSets = Array.from({ length: colCount }, () => new Set<string>());
      distinctCappedFlags = new Array<boolean>(colCount).fill(false);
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
    for (let colIdx = 0; colIdx < colCount; colIdx += 1) {
      const rawCell = rec[colIdx] ?? "";
      const trimmed = rawCell.trim();
      if (trimmed.length === 0) continue;

      nonEmptyCounts[colIdx] = nonEmptyCounts[colIdx]! + 1;
      if (!distinctCappedFlags[colIdx]) {
        const set = distinctSets[colIdx]!;
        if (!set.has(trimmed)) {
          if (set.size < distinctCap) {
            set.add(trimmed);
            const samples = sampleLists[colIdx]!;
            if (samples.length < SAMPLE_VALUE_LIMIT) {
              samples.push(trimmed);
            }
          } else {
            distinctCappedFlags[colIdx] = true;
            // Release set memory once capped; distinctCapped tells validators the set was truncated.
            distinctSets[colIdx] = undefined;
          }
        }
      }

      const num = Number(trimmed);
      if (Number.isFinite(num)) {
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
  });

  if (headers === undefined) {
    throw new Error(`${formatLabel} file "${resolvedName}" is empty`);
  }

  const columns: CsvColumnProfile[] = headers.map((name, idx) => {
    const nonEmptyCount = nonEmptyCounts[idx]!;
    const capped = distinctCappedFlags[idx]!;
    const distinctSet = distinctSets[idx];
    const distinctCount = capped ? distinctCap + 1 : (distinctSet?.size ?? 0);
    const numCount = numericCounts[idx]!;
    const numericFraction = nonEmptyCount === 0 ? 0 : numCount / nonEmptyCount;
    const sampleValues = sampleLists[idx]!;

    const col: CsvColumnProfile = {
      name,
      numericFraction,
      nonEmptyCount,
      distinctCount,
      ...(capped ? { distinctCapped: true } : {}),
      sampleValues,
      ...(!capped && distinctSet !== undefined ? { distinctValues: Array.from(distinctSet) } : {}),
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
    columns,
  };
}

/**
 * Reads and profiles a CSV or TSV file on disk into column statistics and quantiles,
 * automatically streaming files larger than 64 MiB with bounded memory.
 */
export async function profileCsvFile(
  csvPath: string,
  fileName?: string,
  delimiter?: "," | "\t",
): Promise<CsvProfile> {
  const resolvedName = fileName ?? path.basename(csvPath);
  const resolvedDelimiter = resolveTabularDelimiter(csvPath, fileName, delimiter);
  const fileStat = await stat(csvPath);
  if (fileStat.size > MAX_CSV_PROFILE_FULL_BYTES) {
    return profileCsvFileStreaming(csvPath, resolvedName, resolvedDelimiter);
  }
  const rawText = await readFile(csvPath, "utf8");
  return profileCsvText(resolvedName, rawText, resolvedDelimiter);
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
    throw new Error(
      `design.value_column ("${valueCol.name}") must be numeric (>= ${MIN_VALUE_NUMERIC_FRACTION * 100}% numeric, got ${(valueCol.numericFraction * 100).toFixed(1)}%)`,
    );
  }

  if (design.unit_column !== undefined) {
    requireColumn(design.unit_column, "unit_column");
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
