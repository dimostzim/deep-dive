// Pure RFC-4180 CSV/TSV column profiler and CheckDesign validator for Deep Dive v2 (zero external dependencies).

import { readFile } from "node:fs/promises";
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

    const col: CsvColumnProfile = {
      name,
      numericFraction,
      nonEmptyCount,
      distinctCount,
      sampleValues,
      ...(distinctCount <= DISTINCT_VALUE_STORE_LIMIT ? { distinctValues: Array.from(distinctSet) } : {}),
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

/**
 * Reads and profiles a CSV or TSV file on disk into column statistics and quantiles.
 */
export async function profileCsvFile(
  csvPath: string,
  fileName?: string,
  delimiter?: "," | "\t",
): Promise<CsvProfile> {
  const rawText = await readFile(csvPath, "utf8");
  const resolvedName = fileName ?? path.basename(csvPath);
  const resolvedDelimiter =
    delimiter ??
    (fileName !== undefined && isTabularSourceFile(fileName)
      ? detectTabularDelimiter(fileName)
      : detectTabularDelimiter(csvPath));
  return profileCsvText(resolvedName, rawText, resolvedDelimiter);
}

function columnContainsValue(col: CsvColumnProfile, target: string): boolean {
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
