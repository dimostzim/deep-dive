// Live value placeholder parser, deterministic half-away-from-zero formatter, and strict claim text resolver.

import { ID_PATTERN } from "./store.ts";
import type { Check, Claim, ResolvedValueBinding } from "./types.ts";

export interface ValueFormatSpec {
  type: "f" | "%" | "d" | "g" | "s";
  precision?: number;
  explicitSign?: boolean;
  thousandsSep?: boolean;
}

export interface ParsedMetricRef {
  kind: "metric";
  raw: string;
  start: number;
  end: number;
  checkId: string;
  metricKey: string;
  key: string;
  precision?: number;
  formatSpec?: ValueFormatSpec;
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
  formatSpec?: ValueFormatSpec;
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

export interface FormatTextWithLiveValuesOptions {
  unresolvedPlaceholder?: string;
  staleCheckIds?: ReadonlySet<string>;
}

export interface FormatTextWithLiveValuesResult {
  renderedText: string;
  hasBrokenRefs: boolean;
  brokenRefs: string[];
  bindings: ResolvedValueBinding[];
}

const TABLE_EXPR_PATTERN = /^table\[([^\]]+)\]\.([A-Za-z0-9_.-]+)(?::(.*))?$/;
const METRIC_EXPR_PATTERN = /^([A-Za-z0-9_.-]+)(?::(.*))?$/;
const FIXED_OR_PERCENT_PATTERN = /^(\+)?(,)?(?:\.(\d+))?(f|%)$/;
const INT_FORMAT_PATTERN = /^(\+)?(,)?d$/;
const GENERAL_FORMAT_PATTERN = /^(\+)?(,)?(?:\.(\d+))?g$/;

function parseFormatSpec(spec: string): { ok: true; formatSpec: ValueFormatSpec } | { ok: false; reason: string } {
  if (spec === "s") {
    return { ok: true, formatSpec: { type: "s" } };
  }

  const fixedMatch = FIXED_OR_PERCENT_PATTERN.exec(spec);
  if (fixedMatch) {
    const explicitSign = fixedMatch[1] === "+";
    const thousandsSep = fixedMatch[2] === ",";
    const precisionDigits = fixedMatch[3];
    const type = fixedMatch[4] as "f" | "%";
    let precision: number | undefined;
    if (precisionDigits !== undefined) {
      precision = Number(precisionDigits);
      if (!Number.isInteger(precision) || precision < 0 || precision > 6) {
        return {
          ok: false,
          reason: `Precision specifier "${spec}" is outside allowed range (.0${type} to .6${type})`,
        };
      }
    }
    return {
      ok: true,
      formatSpec: {
        type,
        ...(precision !== undefined ? { precision } : {}),
        ...(explicitSign ? { explicitSign: true } : {}),
        ...(thousandsSep ? { thousandsSep: true } : {}),
      },
    };
  }

  const intMatch = INT_FORMAT_PATTERN.exec(spec);
  if (intMatch) {
    const explicitSign = intMatch[1] === "+";
    const thousandsSep = intMatch[2] === ",";
    return {
      ok: true,
      formatSpec: {
        type: "d",
        ...(explicitSign ? { explicitSign: true } : {}),
        ...(thousandsSep ? { thousandsSep: true } : {}),
      },
    };
  }

  const generalMatch = GENERAL_FORMAT_PATTERN.exec(spec);
  if (generalMatch) {
    const explicitSign = generalMatch[1] === "+";
    const thousandsSep = generalMatch[2] === ",";
    const precisionDigits = generalMatch[3];
    let precision: number | undefined;
    if (precisionDigits !== undefined) {
      precision = Number(precisionDigits);
      if (!Number.isInteger(precision) || precision < 1 || precision > 6) {
        return {
          ok: false,
          reason: `Precision specifier "${spec}" is outside allowed range (.1g to .6g)`,
        };
      }
    }
    return {
      ok: true,
      formatSpec: {
        type: "g",
        ...(precision !== undefined ? { precision } : {}),
        ...(explicitSign ? { explicitSign: true } : {}),
        ...(thousandsSep ? { thousandsSep: true } : {}),
      },
    };
  }

  return {
    ok: false,
    reason: `Invalid format specifier "${spec}" (expected Python-style format such as .2f, +.2f, ,.0f, .1%, d, g, or s)`,
  };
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
      let parsedFormatSpec: ValueFormatSpec | undefined;
      if (formatSpec !== undefined) {
        const parsedSpec = parseFormatSpec(formatSpec);
        if (!parsedSpec.ok) {
          malformedRefs.push({ raw, start: openIdx, end, reason: parsedSpec.reason });
          continue;
        }
        parsedFormatSpec = parsedSpec.formatSpec;
        precision = parsedFormatSpec.precision;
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
        ...(parsedFormatSpec !== undefined ? { formatSpec: parsedFormatSpec } : {}),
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
    let parsedFormatSpec: ValueFormatSpec | undefined;
    if (formatSpec !== undefined) {
      const parsedSpec = parseFormatSpec(formatSpec);
      if (!parsedSpec.ok) {
        malformedRefs.push({ raw, start: openIdx, end, reason: parsedSpec.reason });
        continue;
      }
      parsedFormatSpec = parsedSpec.formatSpec;
      precision = parsedFormatSpec.precision;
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
      ...(parsedFormatSpec !== undefined ? { formatSpec: parsedFormatSpec } : {}),
    });
  }

  return { refs, malformedRefs };
}

function scaleHalfAwayFromZero(
  value: number,
  precision: number,
  extraPowerOf10 = 0,
): { isNegative: boolean; unsigned: string } {
  if (!Number.isFinite(value)) {
    throw new Error(`Cannot format non-finite number: ${String(value)}`);
  }
  if (!Number.isInteger(precision) || precision < 0 || precision > 6) {
    throw new Error(`Precision must be an integer between 0 and 6 (got ${String(precision)})`);
  }
  if (value === 0) {
    return { isNegative: false, unsigned: precision === 0 ? "0" : `0.${"0".repeat(precision)}` };
  }

  const isNegative = value < 0;
  const expForm = Math.abs(value).toExponential();
  const [mantissaPart, expPart] = expForm.split("e");
  const digits = mantissaPart!.replace(".", "");
  const exponent = Number(expPart) + extraPowerOf10;

  // value * 10^extraPowerOf10 = BigInt(digits) * 10^(exponent - (digits.length - 1))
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
    return { isNegative: false, unsigned: precision === 0 ? "0" : `0.${"0".repeat(precision)}` };
  }

  const rawScaled = scaled.toString();
  if (precision === 0) {
    return { isNegative, unsigned: rawScaled };
  }
  const padded = rawScaled.padStart(precision + 1, "0");
  const splitIdx = padded.length - precision;
  return { isNegative, unsigned: `${padded.slice(0, splitIdx)}.${padded.slice(splitIdx)}` };
}

function addThousandsGrouping(unsignedDecimal: string): string {
  const dotIdx = unsignedDecimal.indexOf(".");
  if (dotIdx === -1) {
    return unsignedDecimal.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }
  const intPart = unsignedDecimal.slice(0, dotIdx).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${intPart}${unsignedDecimal.slice(dotIdx)}`;
}

function applyFormattedSign(
  unsignedStr: string,
  isNegativeResult: boolean,
  originalValue: number,
  explicitSign: boolean,
): string {
  if (isNegativeResult) {
    return `-${unsignedStr}`;
  }
  if (explicitSign && originalValue >= 0 && !Object.is(originalValue, -0)) {
    return `+${unsignedStr}`;
  }
  return unsignedStr;
}

function formatGeneralNumeric(
  value: number,
  sigFigs: number,
  explicitSign: boolean,
  thousandsSep: boolean,
): string {
  if (value === 0) {
    return applyFormattedSign("0", false, value, explicitSign);
  }
  const isNegative = value < 0;
  const expForm = Math.abs(value).toExponential();
  const [mantissaPart, expPart] = expForm.split("e");
  const digits = mantissaPart!.replace(".", "");
  let exp = Number(expPart);

  let roundedDigits: string;
  if (digits.length <= sigFigs) {
    roundedDigits = digits;
  } else {
    const kept = digits.slice(0, sigFigs);
    const nextDigit = digits[sigFigs]!;
    const rounded = BigInt(kept) + (nextDigit >= "5" ? 1n : 0n);
    roundedDigits = rounded.toString();
    if (roundedDigits.length > sigFigs) {
      roundedDigits = roundedDigits.slice(0, sigFigs);
      exp += 1;
    }
  }

  if (exp < -4 || exp >= sigFigs) {
    const trimmed = roundedDigits.replace(/0+$/, "") || "0";
    const mantissa = trimmed.length === 1 ? trimmed : `${trimmed[0]}.${trimmed.slice(1)}`;
    const expSign = exp >= 0 ? "+" : "-";
    const unsigned = `${mantissa}e${expSign}${Math.abs(exp)}`;
    return applyFormattedSign(unsigned, isNegative, value, explicitSign);
  }

  let unsigned: string;
  if (exp < 0) {
    const frac = `${"0".repeat(-exp - 1)}${roundedDigits}`.replace(/0+$/, "");
    unsigned = frac.length > 0 ? `0.${frac}` : "0";
  } else {
    const padded = roundedDigits.padEnd(exp + 1, "0");
    const rawInt = padded.slice(0, exp + 1);
    const intPart = thousandsSep ? addThousandsGrouping(rawInt) : rawInt;
    const fracPart = padded.slice(exp + 1).replace(/0+$/, "");
    unsigned = fracPart.length > 0 ? `${intPart}.${fracPart}` : intPart;
  }
  return applyFormattedSign(unsigned, isNegative, value, explicitSign);
}

/**
 * Deterministic half-away-from-zero decimal rounding using BigInt scaling on the
 * shortest exact decimal representation of a finite IEEE-754 number.
 */
export function formatHalfAwayFromZero(value: number, precision: number): string {
  const { isNegative, unsigned } = scaleHalfAwayFromZero(value, precision, 0);
  return isNegative ? `-${unsigned}` : unsigned;
}

/**
 * Formats a finite numeric value according to a parsed Python-style format specifier
 * (`f`, `%`, `d`, `g`, `s` with optional `+` sign and `,` thousands grouping).
 */
export function formatNumericValue(value: number, formatSpec: ValueFormatSpec): string {
  if (!Number.isFinite(value)) {
    throw new Error(`Cannot format non-finite number: ${String(value)}`);
  }
  const explicitSign = formatSpec.explicitSign === true;
  const thousandsSep = formatSpec.thousandsSep === true;

  switch (formatSpec.type) {
    case "s":
      return String(value);
    case "f": {
      const precision = formatSpec.precision ?? 6;
      const { isNegative, unsigned } = scaleHalfAwayFromZero(value, precision, 0);
      const grouped = thousandsSep ? addThousandsGrouping(unsigned) : unsigned;
      return applyFormattedSign(grouped, isNegative, value, explicitSign);
    }
    case "%": {
      const precision = formatSpec.precision ?? 6;
      const { isNegative, unsigned } = scaleHalfAwayFromZero(value, precision, 2);
      const grouped = thousandsSep ? addThousandsGrouping(unsigned) : unsigned;
      return `${applyFormattedSign(grouped, isNegative, value, explicitSign)}%`;
    }
    case "d": {
      const { isNegative, unsigned } = scaleHalfAwayFromZero(value, 0, 0);
      const grouped = thousandsSep ? addThousandsGrouping(unsigned) : unsigned;
      return applyFormattedSign(grouped, isNegative, value, explicitSign);
    }
    case "g": {
      const sigFigs = formatSpec.precision ?? 6;
      return formatGeneralNumeric(value, sigFigs, explicitSign, thousandsSep);
    }
  }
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

function resolveParsedRefValue(
  ref: ParsedValueRef,
  check: Check,
): { ok: true; binding: ResolvedValueBinding } | { ok: false } {
  if (check.verdict === "failed" || !check.result || check.result.verdict === "failed") {
    return { ok: false };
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
    return { ok: false };
  }

  if (typeof rawValue === "number") {
    if (!Number.isFinite(rawValue)) {
      return { ok: false };
    }
    const formatted =
      ref.formatSpec !== undefined
        ? formatNumericValue(rawValue, ref.formatSpec)
        : ref.precision !== undefined
          ? formatHalfAwayFromZero(rawValue, ref.precision)
          : String(rawValue);
    return {
      ok: true,
      binding: {
        raw: ref.raw,
        checkId: ref.checkId,
        key: ref.key,
        formatted,
        numericValue: rawValue,
      },
    };
  }

  if (ref.formatSpec !== undefined) {
    if (ref.formatSpec.type !== "s") {
      return { ok: false };
    }
  } else if (ref.precision !== undefined) {
    return { ok: false };
  }

  return {
    ok: true,
    binding: {
      raw: ref.raw,
      checkId: ref.checkId,
      key: ref.key,
      formatted: String(rawValue),
    },
  };
}

function buildSortedTokens(text: string): TokenEntry[] {
  const { refs, malformedRefs } = parseValueRefs(text);
  return [
    ...refs.map((ref): TokenEntry => ({ type: "ref", start: ref.start, end: ref.end, ref })),
    ...malformedRefs.map((malformed): TokenEntry => ({ type: "malformed", start: malformed.start, end: malformed.end, malformed })),
  ].sort((a, b) => a.start - b.start);
}

/**
 * Resolves all {{checkId:key:fmt}} placeholders in general prose against checks,
 * replacing any unresolved or malformed reference with a plain-language placeholder
 * so raw template syntax never leaks into summaries or UI.
 */
export function formatTextWithLiveValues(
  text: string,
  checks: Readonly<Record<string, Check>>,
  options?: FormatTextWithLiveValuesOptions,
): FormatTextWithLiveValuesResult {
  const placeholder = options?.unresolvedPlaceholder ?? "[value unavailable]";
  const staleCheckIds = options?.staleCheckIds;
  const tokens = buildSortedTokens(text);

  const bindings: ResolvedValueBinding[] = [];
  const brokenRefs: string[] = [];
  let renderedText = "";
  let cursor = 0;

  for (const token of tokens) {
    renderedText += text.slice(cursor, token.start);
    cursor = token.end;

    if (token.type === "malformed") {
      brokenRefs.push(token.malformed.raw);
      renderedText += placeholder;
      continue;
    }

    const { ref } = token;
    const check = Object.hasOwn(checks, ref.checkId) ? checks[ref.checkId] : undefined;
    if (!check || staleCheckIds?.has(ref.checkId) || check.verdict === "stale") {
      brokenRefs.push(ref.raw);
      renderedText += placeholder;
      continue;
    }

    const resolved = resolveParsedRefValue(ref, check);
    if (!resolved.ok) {
      brokenRefs.push(ref.raw);
      renderedText += placeholder;
      continue;
    }

    bindings.push(resolved.binding);
    renderedText += resolved.binding.formatted;
  }

  renderedText += text.slice(cursor);
  return {
    renderedText,
    hasBrokenRefs: brokenRefs.length > 0,
    brokenRefs,
    bindings,
  };
}

export function resolveClaimText(
  claim: Claim,
  checksById: Readonly<Record<string, Check>>,
  staleCheckIds: ReadonlySet<string>,
): ResolveClaimTextResult {
  const linkedCheckIds = new Set(claim.evidence.map((link) => link.checkId));
  const tokens = buildSortedTokens(claim.text);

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

    const resolved = resolveParsedRefValue(ref, check);
    if (!resolved.ok) {
      brokenRefs.push(ref.raw);
      renderedText += `[MISSING: ${ref.raw}]`;
      continue;
    }

    bindings.push(resolved.binding);
    renderedText += resolved.binding.formatted;
  }

  renderedText += claim.text.slice(cursor);
  return { renderedText, bindings, brokenRefs };
}
