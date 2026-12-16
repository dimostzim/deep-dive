// Live value placeholder parser, deterministic half-away-from-zero formatter, and strict claim text resolver.

import { ID_PATTERN } from "./store.ts";
import type { Check, Claim, ResolvedValueBinding } from "./types.ts";

export interface ParsedMetricRef {
  kind: "metric";
  raw: string;
  start: number;
  end: number;
  checkId: string;
  metricKey: string;
  key: string;
  precision?: number;
}

export interface ParsedTableRef {
  kind: "table";
  raw: string;
  start: number;
  end: number;
  checkId: string;
  rowKey: string;
  column: string;
  key: string;
  precision?: number;
}

export type ParsedValueRef = ParsedMetricRef | ParsedTableRef;

export interface MalformedValueRef {
  raw: string;
  start: number;
  end: number;
  reason: string;
}

export interface ParseValueRefsResult {
  refs: ParsedValueRef[];
  malformedRefs: MalformedValueRef[];
}

export interface ResolveClaimTextResult {
  renderedText: string;
  bindings: ResolvedValueBinding[];
  brokenRefs: string[];
}

const TABLE_EXPR_PATTERN = /^table\[([^\]]+)\]\.([A-Za-z0-9_.-]+)(?::(.*))?$/;
const METRIC_EXPR_PATTERN = /^([A-Za-z0-9_.-]+)(?::(.*))?$/;
const PRECISION_PATTERN = /^\.([0-6])f$/;
const OUT_OF_RANGE_PRECISION_PATTERN = /^\.(\d+)f$/;

function parsePrecisionSpec(spec: string): { ok: true; precision: number } | { ok: false; reason: string } {
  const valid = PRECISION_PATTERN.exec(spec);
  if (valid) {
    return { ok: true, precision: Number(valid[1]) };
  }
  if (OUT_OF_RANGE_PRECISION_PATTERN.test(spec)) {
    return { ok: false, reason: `Precision specifier "${spec}" is outside allowed range (.0f to .6f)` };
  }
  return { ok: false, reason: `Invalid format specifier "${spec}" (expected .0f through .6f)` };
}

export function parseValueRefs(text: string): ParseValueRefsResult {
  const refs: ParsedValueRef[] = [];
  const malformedRefs: MalformedValueRef[] = [];

  let pos = 0;
  while (pos < text.length) {
    const openIdx = text.indexOf("{{", pos);
    if (openIdx === -1) break;

    const closeIdx = text.indexOf("}}", openIdx + 2);
    const nextOpenIdx = text.indexOf("{{", openIdx + 2);

    if (closeIdx === -1) {
      malformedRefs.push({
        raw: text.slice(openIdx),
        start: openIdx,
        end: text.length,
        reason: "Unclosed placeholder '{{'",
      });
      break;
    }

    if (nextOpenIdx !== -1 && nextOpenIdx < closeIdx) {
      malformedRefs.push({
        raw: text.slice(openIdx, nextOpenIdx),
        start: openIdx,
        end: nextOpenIdx,
        reason: "Unclosed placeholder '{{' before nested '{{'",
      });
      pos = nextOpenIdx;
      continue;
    }

    const end = closeIdx + 2;
    const raw = text.slice(openIdx, end);
    const body = text.slice(openIdx + 2, closeIdx);
    pos = end;

    if (body.length === 0 || /[\r\n]/.test(body) || body !== body.trim()) {
      malformedRefs.push({ raw, start: openIdx, end, reason: "Malformed placeholder body" });
      continue;
    }

    const colonIdx = body.indexOf(":");
    if (colonIdx === -1) {
      malformedRefs.push({ raw, start: openIdx, end, reason: "Missing ':' separator between checkId and key" });
      continue;
    }

    const checkId = body.slice(0, colonIdx);
    const expr = body.slice(colonIdx + 1);

    if (!ID_PATTERN.test(checkId)) {
      malformedRefs.push({ raw, start: openIdx, end, reason: `Invalid checkId "${checkId}"` });
      continue;
    }

    if (expr.length === 0) {
      malformedRefs.push({ raw, start: openIdx, end, reason: "Missing metric or table expression" });
      continue;
    }

    if (expr.startsWith("table[")) {
      const match = TABLE_EXPR_PATTERN.exec(expr);
      if (!match) {
        malformedRefs.push({ raw, start: openIdx, end, reason: `Invalid table reference "${expr}"` });
        continue;
      }
      const rowKey = match[1]!;
      const column = match[2]!;
      const formatSpec = match[3];
      if (rowKey.trim().length === 0) {
        malformedRefs.push({ raw, start: openIdx, end, reason: "Empty table row key" });
        continue;
      }
      let precision: number | undefined;
      if (formatSpec !== undefined) {
        const parsedPrecision = parsePrecisionSpec(formatSpec);
        if (!parsedPrecision.ok) {
          malformedRefs.push({ raw, start: openIdx, end, reason: parsedPrecision.reason });
          continue;
        }
        precision = parsedPrecision.precision;
      }
      refs.push({
        kind: "table",
        raw,
        start: openIdx,
        end,
        checkId,
        rowKey,
        column,
        key: `table[${rowKey}].${column}`,
        ...(precision !== undefined ? { precision } : {}),
      });
      continue;
    }

    const metricMatch = METRIC_EXPR_PATTERN.exec(expr);
    if (!metricMatch) {
      malformedRefs.push({ raw, start: openIdx, end, reason: `Invalid metric reference "${expr}"` });
      continue;
    }
    const metricKey = metricMatch[1]!;
    const formatSpec = metricMatch[2];
    let precision: number | undefined;
    if (formatSpec !== undefined) {
      const parsedPrecision = parsePrecisionSpec(formatSpec);
      if (!parsedPrecision.ok) {
        malformedRefs.push({ raw, start: openIdx, end, reason: parsedPrecision.reason });
        continue;
      }
      precision = parsedPrecision.precision;
    }
    refs.push({
      kind: "metric",
      raw,
      start: openIdx,
      end,
      checkId,
      metricKey,
      key: metricKey,
      ...(precision !== undefined ? { precision } : {}),
    });
  }

  return { refs, malformedRefs };
}

/**
 * Deterministic half-away-from-zero decimal rounding using BigInt scaling on the
 * shortest exact decimal representation of a finite IEEE-754 number.
 */
export function formatHalfAwayFromZero(value: number, precision: number): string {
  if (!Number.isFinite(value)) {
    throw new Error(`Cannot format non-finite number: ${String(value)}`);
  }
  if (!Number.isInteger(precision) || precision < 0 || precision > 6) {
    throw new Error(`Precision must be an integer between 0 and 6 (got ${String(precision)})`);
  }
  if (value === 0) {
    return precision === 0 ? "0" : `0.${"0".repeat(precision)}`;
  }

  const isNegative = value < 0;
  const expForm = Math.abs(value).toExponential();
  const [mantissaPart, expPart] = expForm.split("e");
  const digits = mantissaPart!.replace(".", "");
  const exponent = Number(expPart);

  // value = BigInt(digits) * 10^(exponent - (digits.length - 1))
  const shift = exponent - (digits.length - 1) + precision;
  let scaled: bigint;

  if (shift >= 0) {
    scaled = BigInt(digits + "0".repeat(shift));
  } else {
    const drop = -shift;
    if (drop > digits.length) {
      scaled = 0n;
    } else if (drop === digits.length) {
      scaled = digits[0]! >= "5" ? 1n : 0n;
    } else {
      const kept = digits.slice(0, digits.length - drop);
      const nextDigit = digits[digits.length - drop]!;
      scaled = BigInt(kept) + (nextDigit >= "5" ? 1n : 0n);
    }
  }

  if (scaled === 0n) {
    return precision === 0 ? "0" : `0.${"0".repeat(precision)}`;
  }

  const rawScaled = scaled.toString();
  const sign = isNegative ? "-" : "";
  if (precision === 0) {
    return `${sign}${rawScaled}`;
  }
  const padded = rawScaled.padStart(precision + 1, "0");
  const splitIdx = padded.length - precision;
  return `${sign}${padded.slice(0, splitIdx)}.${padded.slice(splitIdx)}`;
}

type TokenEntry =
  | { type: "ref"; start: number; end: number; ref: ParsedValueRef }
  | { type: "malformed"; start: number; end: number; malformed: MalformedValueRef };

export function stringifyTableKey(value: unknown): string | null {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return null;
    }
    if (value === 0) {
      return "0";
    }
    if (Number.isInteger(value)) {
      return String(Math.trunc(value));
    }
    return String(value);
  }
  return null;
}

function lookupKeyedTableCell(
  check: Check,
  rowKey: string,
  column: string,
): { ok: true; value: string | number | boolean } | { ok: false } {
  const table = check.result?.table;
  if (!table || typeof table.keyColumn !== "string" || table.keyColumn.trim().length === 0) {
    return { ok: false };
  }
  if (!table.columns.includes(table.keyColumn) || !table.columns.includes(column)) {
    return { ok: false };
  }

  const seenKeys = new Set<string>();
  let matchedRow: Record<string, string | number | boolean | null> | undefined;

  for (const row of table.rows) {
    if (!Object.hasOwn(row, table.keyColumn)) {
      return { ok: false };
    }
    const keyStr = stringifyTableKey(row[table.keyColumn]);
    if (keyStr === null) {
      return { ok: false };
    }
    if (seenKeys.has(keyStr)) {
      // Duplicate row keys invalidate keyed lookups on this table.
      return { ok: false };
    }
    seenKeys.add(keyStr);
    if (keyStr === rowKey) {
      matchedRow = row;
    }
  }

  if (!matchedRow || !Object.hasOwn(matchedRow, column)) {
    return { ok: false };
  }
  const cell = matchedRow[column];
  if (cell === null || cell === undefined) {
    return { ok: false };
  }
  if (typeof cell !== "string" && typeof cell !== "number" && typeof cell !== "boolean") {
    return { ok: false };
  }
  return { ok: true, value: cell };
}

export function resolveClaimText(
  claim: Claim,
  checksById: Readonly<Record<string, Check>>,
  staleCheckIds: ReadonlySet<string>,
): ResolveClaimTextResult {
  const { refs, malformedRefs } = parseValueRefs(claim.text);
  const linkedCheckIds = new Set(claim.evidence.map((link) => link.checkId));

  const tokens: TokenEntry[] = [
    ...refs.map((ref): TokenEntry => ({ type: "ref", start: ref.start, end: ref.end, ref })),
    ...malformedRefs.map((malformed): TokenEntry => ({ type: "malformed", start: malformed.start, end: malformed.end, malformed })),
  ].sort((a, b) => a.start - b.start);

  const bindings: ResolvedValueBinding[] = [];
  const brokenRefs: string[] = [];
  let renderedText = "";
  let cursor = 0;

  for (const token of tokens) {
    renderedText += claim.text.slice(cursor, token.start);
    cursor = token.end;

    if (token.type === "malformed") {
      brokenRefs.push(token.malformed.raw);
      renderedText += `[MISSING: ${token.malformed.raw}]`;
      continue;
    }

    const { ref } = token;

    if (!linkedCheckIds.has(ref.checkId)) {
      brokenRefs.push(ref.raw);
      renderedText += `[MISSING: ${ref.raw}]`;
      continue;
    }

    const check = Object.hasOwn(checksById, ref.checkId) ? checksById[ref.checkId] : undefined;
    if (!check) {
      brokenRefs.push(ref.raw);
      renderedText += `[MISSING: ${ref.raw}]`;
      continue;
    }

    if (staleCheckIds.has(ref.checkId) || check.verdict === "stale") {
      brokenRefs.push(ref.raw);
      renderedText += `[STALE: ${ref.raw}]`;
      continue;
    }

    if (check.verdict === "failed" || !check.result || check.result.verdict === "failed") {
      brokenRefs.push(ref.raw);
      renderedText += `[MISSING: ${ref.raw}]`;
      continue;
    }

    let rawValue: string | number | boolean | undefined;
    if (ref.kind === "metric") {
      if (Object.hasOwn(check.result.metrics, ref.metricKey)) {
        rawValue = check.result.metrics[ref.metricKey];
      }
    } else {
      const lookup = lookupKeyedTableCell(check, ref.rowKey, ref.column);
      if (lookup.ok) {
        rawValue = lookup.value;
      }
    }

    if (rawValue === undefined) {
      brokenRefs.push(ref.raw);
      renderedText += `[MISSING: ${ref.raw}]`;
      continue;
    }

    if (typeof rawValue === "number") {
      if (!Number.isFinite(rawValue)) {
        brokenRefs.push(ref.raw);
        renderedText += `[MISSING: ${ref.raw}]`;
        continue;
      }
      const formatted = ref.precision !== undefined ? formatHalfAwayFromZero(rawValue, ref.precision) : String(rawValue);
      bindings.push({
        raw: ref.raw,
        checkId: ref.checkId,
        key: ref.key,
        formatted,
        numericValue: rawValue,
      });
      renderedText += formatted;
      continue;
    }

    if (ref.precision !== undefined) {
      brokenRefs.push(ref.raw);
      renderedText += `[MISSING: ${ref.raw}]`;
      continue;
    }

    const formatted = String(rawValue);
    bindings.push({
      raw: ref.raw,
      checkId: ref.checkId,
      key: ref.key,
      formatted,
    });
    renderedText += formatted;
  }

  renderedText += claim.text.slice(cursor);
  return { renderedText, bindings, brokenRefs };
}
