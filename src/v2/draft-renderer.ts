// Living Results Draft renderer (Markdown + self-contained XSS-safe HTML)
// and shared plain-language translation helpers for Deep Dive v2.

import {
  classifyLiveClaimBucket,
  getEffectiveNeedsDataForClaim,
  isEligibleMeasuredDataCheck,
  WORDING_EDIT_STALE_REASON,
} from "./claim-buckets.ts";
import { classifyInputFileKindByExtension } from "./tabular-format.ts";
import type {
  AuthorStamp,
  Check,
  CheckFreshness,
  CheckRole,
  CheckVerdict,
  Claim,
  ClaimEvidenceLink,
  ClaimPredicates,
  ClaimPrimaryStatus,
  ClaimRetiredKind,
  DraftProject,
  EvaluatedClaim,
  EvaluatedProject,
  InputFileKind,
  MetricInterval,
  MetricPrediction,
  ProjectQuestion,
  TrackedChange,
} from "./types.ts";

export { WORDING_EDIT_STALE_REASON };

export function normalizeMeasuredInputPath(raw: string): string {
  let norm = raw.trim().replaceAll("\\", "/");
  while (norm.startsWith("./")) {
    norm = norm.slice(2);
  }
  return norm.replace(/\/{2,}/g, "/");
}

/**
 * Extracts verified measured data files (normalized path -> lowercase SHA-256 hash) from an eligible
 * measured data check. Excludes PDFs, notes, literature, other non-measured files, and unverified files.
 */
export function extractVerifiedMeasuredFileHashes(check: Check): Map<string, string> {
  const out = new Map<string, string>();
  if (!isEligibleMeasuredDataCheck(check)) return out;
  const inputHashes = check.lastRun?.inputHashes;
  if (!inputHashes) return out;
  const recordedKinds = check.lastRun?.inputFileKinds;
  for (const input of check.declaredInputs) {
    const rawHash = Object.hasOwn(inputHashes, input) ? inputHashes[input] : undefined;
    const hash = typeof rawHash === "string" ? rawHash.trim().toLowerCase() : "";
    if (hash.length === 0) continue;
    const kind: InputFileKind =
      recordedKinds !== undefined && Object.hasOwn(recordedKinds, input)
        ? recordedKinds[input]!
        : classifyInputFileKindByExtension(input);
    if (kind !== "tabular" && kind !== "binary-data") continue;
    const normPath = normalizeMeasuredInputPath(input);
    if (normPath.length > 0) {
      out.set(normPath, hash);
    }
  }
  return out;
}

export function collectSupportingMeasuredFileHashMap(
  supportingChecks: readonly Check[],
): Map<string, Set<string>> {
  const byPath = new Map<string, Set<string>>();
  for (const check of supportingChecks) {
    for (const [normPath, hash] of extractVerifiedMeasuredFileHashes(check)) {
      let hashes = byPath.get(normPath);
      if (!hashes) {
        hashes = new Set<string>();
        byPath.set(normPath, hashes);
      }
      hashes.add(hash);
    }
  }
  return byPath;
}

export function untargetedBreakItSharesVerifiedMeasuredFile(
  breakItCheck: Check,
  supportingMeasuredByPath: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  for (const [normPath, hash] of extractVerifiedMeasuredFileHashes(breakItCheck)) {
    if (supportingMeasuredByPath.get(normPath)?.has(hash)) {
      return true;
    }
  }
  return false;
}

export function checksShareVerifiedMeasuredFile(a: Check, b: Check): boolean {
  const bFiles = extractVerifiedMeasuredFileHashes(b);
  if (bFiles.size === 0) return false;
  for (const [normPath, hash] of extractVerifiedMeasuredFileHashes(a)) {
    if (bFiles.get(normPath) === hash) {
      return true;
    }
  }
  return false;
}

const BROWSER_SAFE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const TABLE_EXPR_PATTERN = /^table\[([^\]]+)\]\.([A-Za-z0-9_.-]+)(?::(.*))?$/;
const METRIC_EXPR_PATTERN = /^([A-Za-z0-9_.-]+)(?::(.*))?$/;
const FIXED_OR_PERCENT_PATTERN = /^(\+)?(,)?(?:\.(\d+))?(f|%)$/;
const INT_FORMAT_PATTERN = /^(\+)?(,)?d$/;
const GENERAL_FORMAT_PATTERN = /^(\+)?(,)?(?:\.(\d+))?g$/;

interface BrowserValueFormatSpec {
  type: "f" | "%" | "d" | "g" | "s";
  precision?: number;
  explicitSign?: boolean;
  thousandsSep?: boolean;
}

function parseFormatSpecBrowser(spec: string): BrowserValueFormatSpec | undefined {
  if (spec === "s") {
    return { type: "s" };
  }

  const fixedMatch = FIXED_OR_PERCENT_PATTERN.exec(spec);
  if (fixedMatch !== null) {
    const explicitSign = fixedMatch[1] === "+";
    const thousandsSep = fixedMatch[2] === ",";
    const precisionDigits = fixedMatch[3];
    const type = fixedMatch[4] as "f" | "%";
    let precision: number | undefined;
    if (precisionDigits !== undefined) {
      precision = Number(precisionDigits);
      if (!Number.isInteger(precision) || precision < 0 || precision > 6) {
        return undefined;
      }
    }
    return {
      type,
      ...(precision !== undefined ? { precision } : {}),
      ...(explicitSign ? { explicitSign: true } : {}),
      ...(thousandsSep ? { thousandsSep: true } : {}),
    };
  }

  const intMatch = INT_FORMAT_PATTERN.exec(spec);
  if (intMatch !== null) {
    const explicitSign = intMatch[1] === "+";
    const thousandsSep = intMatch[2] === ",";
    return {
      type: "d",
      ...(explicitSign ? { explicitSign: true } : {}),
      ...(thousandsSep ? { thousandsSep: true } : {}),
    };
  }

  const generalMatch = GENERAL_FORMAT_PATTERN.exec(spec);
  if (generalMatch !== null) {
    const explicitSign = generalMatch[1] === "+";
    const thousandsSep = generalMatch[2] === ",";
    const precisionDigits = generalMatch[3];
    let precision: number | undefined;
    if (precisionDigits !== undefined) {
      precision = Number(precisionDigits);
      if (!Number.isInteger(precision) || precision < 1 || precision > 6) {
        return undefined;
      }
    }
    return {
      type: "g",
      ...(precision !== undefined ? { precision } : {}),
      ...(explicitSign ? { explicitSign: true } : {}),
      ...(thousandsSep ? { thousandsSep: true } : {}),
    };
  }

  return undefined;
}

function scaleHalfAwayFromZeroBrowser(
  value: number,
  precision: number,
  extraPowerOf10 = 0,
): { isNegative: boolean; unsigned: string } {
  if (value === 0) {
    return { isNegative: false, unsigned: precision === 0 ? "0" : `0.${"0".repeat(precision)}` };
  }
  const isNegative = value < 0;
  const [mantissaPart, expPart] = Math.abs(value).toExponential().split("e");
  const digits = mantissaPart!.replace(".", "");
  const exponent = Number(expPart) + extraPowerOf10;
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

function addThousandsGroupingBrowser(unsignedDecimal: string): string {
  const dotIdx = unsignedDecimal.indexOf(".");
  if (dotIdx === -1) {
    return unsignedDecimal.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }
  const intPart = unsignedDecimal.slice(0, dotIdx).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${intPart}${unsignedDecimal.slice(dotIdx)}`;
}

function applyFormattedSignBrowser(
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

function formatGeneralNumericBrowser(
  value: number,
  sigFigs: number,
  explicitSign: boolean,
  thousandsSep: boolean,
): string {
  if (value === 0) {
    return applyFormattedSignBrowser("0", false, value, explicitSign);
  }
  const isNegative = value < 0;
  const [mantissaPart, expPart] = Math.abs(value).toExponential().split("e");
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
    return applyFormattedSignBrowser(unsigned, isNegative, value, explicitSign);
  }

  let unsigned: string;
  if (exp < 0) {
    const frac = `${"0".repeat(-exp - 1)}${roundedDigits}`.replace(/0+$/, "");
    unsigned = frac.length > 0 ? `0.${frac}` : "0";
  } else {
    const padded = roundedDigits.padEnd(exp + 1, "0");
    const rawInt = padded.slice(0, exp + 1);
    const intPart = thousandsSep ? addThousandsGroupingBrowser(rawInt) : rawInt;
    const fracPart = padded.slice(exp + 1).replace(/0+$/, "");
    unsigned = fracPart.length > 0 ? `${intPart}.${fracPart}` : intPart;
  }
  return applyFormattedSignBrowser(unsigned, isNegative, value, explicitSign);
}

function formatNumericValueBrowser(value: number, formatSpec: BrowserValueFormatSpec): string {
  const explicitSign = formatSpec.explicitSign === true;
  const thousandsSep = formatSpec.thousandsSep === true;
  switch (formatSpec.type) {
    case "s":
      return String(value);
    case "f": {
      const precision = formatSpec.precision ?? 6;
      const { isNegative, unsigned } = scaleHalfAwayFromZeroBrowser(value, precision, 0);
      const grouped = thousandsSep ? addThousandsGroupingBrowser(unsigned) : unsigned;
      return applyFormattedSignBrowser(grouped, isNegative, value, explicitSign);
    }
    case "%": {
      const precision = formatSpec.precision ?? 6;
      const { isNegative, unsigned } = scaleHalfAwayFromZeroBrowser(value, precision, 2);
      const grouped = thousandsSep ? addThousandsGroupingBrowser(unsigned) : unsigned;
      return `${applyFormattedSignBrowser(grouped, isNegative, value, explicitSign)}%`;
    }
    case "d": {
      const { isNegative, unsigned } = scaleHalfAwayFromZeroBrowser(value, 0, 0);
      const grouped = thousandsSep ? addThousandsGroupingBrowser(unsigned) : unsigned;
      return applyFormattedSignBrowser(grouped, isNegative, value, explicitSign);
    }
    case "g": {
      const sigFigs = formatSpec.precision ?? 6;
      return formatGeneralNumericBrowser(value, sigFigs, explicitSign, thousandsSep);
    }
  }
}

function stringifyTableKeyBrowser(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    if (value === 0) return "0";
    return Number.isInteger(value) ? String(Math.trunc(value)) : String(value);
  }
  return null;
}

export interface ResolveLiveValuesOptions {
  unresolvedPlaceholder?: string;
  stalePlaceholder?: string;
  staleCheckIds?: ReadonlySet<string>;
  checkFreshness?: Readonly<Record<string, CheckFreshness>>;
  staleRawRefs?: ReadonlySet<string>;
}

function isResolveLiveValuesOptions(
  value: ResolveLiveValuesOptions | Readonly<Record<string, CheckFreshness>>,
): value is ResolveLiveValuesOptions {
  // Valid check IDs are lowercase/hyphenated only, so camelCase option keys never collide.
  return (
    "unresolvedPlaceholder" in value ||
    "stalePlaceholder" in value ||
    "staleCheckIds" in value ||
    "checkFreshness" in value ||
    "staleRawRefs" in value
  );
}

/**
 * Browser-safe live value resolver (mirrors live-values.ts without importing Node-only store.ts).
 * Replaces any {{checkId:key:fmt}} reference with its formatted value or a plain-language placeholder.
 */
export function resolveTextWithLiveValues(
  text: string,
  checks: Readonly<Record<string, Check>>,
  optionsOrPlaceholder?: string | ResolveLiveValuesOptions | Readonly<Record<string, CheckFreshness>>,
): string {
  if (!text.includes("{{")) return text;
  const options: ResolveLiveValuesOptions | undefined =
    typeof optionsOrPlaceholder === "object" && optionsOrPlaceholder !== null
      ? isResolveLiveValuesOptions(optionsOrPlaceholder)
        ? optionsOrPlaceholder
        : { checkFreshness: optionsOrPlaceholder }
      : undefined;
  const unresolvedPlaceholder =
    typeof optionsOrPlaceholder === "string"
      ? optionsOrPlaceholder
      : (options?.unresolvedPlaceholder ?? "[value unavailable]");
  const stalePlaceholder =
    typeof optionsOrPlaceholder === "string"
      ? optionsOrPlaceholder
      : (options?.stalePlaceholder ?? "[needs rerun]");
  const staleCheckIds = options?.staleCheckIds;
  const checkFreshness = options?.checkFreshness;
  const staleRawRefs = options?.staleRawRefs;

  let out = "";
  let pos = 0;

  while (pos < text.length) {
    const openIdx = text.indexOf("{{", pos);
    if (openIdx === -1) {
      out += text.slice(pos);
      break;
    }
    out += text.slice(pos, openIdx);
    const closeIdx = text.indexOf("}}", openIdx + 2);
    const nextOpenIdx = text.indexOf("{{", openIdx + 2);
    if (closeIdx === -1) {
      out += unresolvedPlaceholder;
      break;
    }
    if (nextOpenIdx !== -1 && nextOpenIdx < closeIdx) {
      out += unresolvedPlaceholder;
      pos = nextOpenIdx;
      continue;
    }

    const rawToken = text.slice(openIdx, closeIdx + 2);
    const body = text.slice(openIdx + 2, closeIdx);
    pos = closeIdx + 2;

    if (body.length === 0 || /[\r\n]/.test(body) || body !== body.trim()) {
      out += unresolvedPlaceholder;
      continue;
    }
    const colonIdx = body.indexOf(":");
    if (colonIdx <= 0) {
      out += unresolvedPlaceholder;
      continue;
    }
    const checkId = body.slice(0, colonIdx);
    const expr = body.slice(colonIdx + 1);
    if (!BROWSER_SAFE_ID_PATTERN.test(checkId) || expr.length === 0) {
      out += unresolvedPlaceholder;
      continue;
    }
    const check = Object.hasOwn(checks, checkId) ? checks[checkId] : undefined;
    const isStale =
      staleRawRefs?.has(rawToken) === true ||
      staleCheckIds?.has(checkId) === true ||
      (checkFreshness !== undefined &&
        Object.hasOwn(checkFreshness, checkId) &&
        checkFreshness[checkId]?.isStale === true) ||
      check?.verdict === "stale";
    if (isStale) {
      out += stalePlaceholder;
      continue;
    }
    if (
      check === undefined ||
      check.verdict === "failed" ||
      check.result === undefined ||
      check.result.verdict === "failed"
    ) {
      out += unresolvedPlaceholder;
      continue;
    }

    let rawValue: string | number | boolean | undefined;
    let formatSpec: BrowserValueFormatSpec | undefined;
    let validSpec = true;

    if (expr.startsWith("table[")) {
      const m = TABLE_EXPR_PATTERN.exec(expr);
      if (m === null) {
        validSpec = false;
      } else {
        const rowKey = m[1]!;
        const column = m[2]!;
        const fmt = m[3];
        if (rowKey.trim().length === 0) {
          validSpec = false;
        }
        if (validSpec && fmt !== undefined) {
          formatSpec = parseFormatSpecBrowser(fmt);
          if (formatSpec === undefined) {
            validSpec = false;
          }
        }
        const table = check.result.table;
        if (
          validSpec &&
          table !== undefined &&
          table.columns.includes(table.keyColumn) &&
          table.columns.includes(column)
        ) {
          const seen = new Set<string>();
          let matched: Record<string, string | number | boolean | null> | undefined;
          let dup = false;
          for (const row of table.rows) {
            const ks = stringifyTableKeyBrowser(row[table.keyColumn]);
            if (ks === null || seen.has(ks)) {
              dup = true;
              break;
            }
            seen.add(ks);
            if (ks === rowKey) matched = row;
          }
          if (!dup && matched !== undefined && Object.hasOwn(matched, column)) {
            const cell = matched[column];
            if (typeof cell === "string" || typeof cell === "number" || typeof cell === "boolean") {
              rawValue = cell;
            }
          }
        }
      }
    } else {
      const m = METRIC_EXPR_PATTERN.exec(expr);
      if (m === null) {
        validSpec = false;
      } else {
        const metricKey = m[1]!;
        const fmt = m[2];
        if (fmt !== undefined) {
          formatSpec = parseFormatSpecBrowser(fmt);
          if (formatSpec === undefined) {
            validSpec = false;
          }
        }
        if (validSpec && Object.hasOwn(check.result.metrics, metricKey)) {
          rawValue = check.result.metrics[metricKey];
        }
      }
    }

    if (!validSpec || rawValue === undefined) {
      out += unresolvedPlaceholder;
    } else if (typeof rawValue === "number") {
      out += Number.isFinite(rawValue)
        ? formatSpec !== undefined
          ? formatNumericValueBrowser(rawValue, formatSpec)
          : String(rawValue)
        : unresolvedPlaceholder;
    } else if (formatSpec !== undefined && formatSpec.type !== "s") {
      out += unresolvedPlaceholder;
    } else {
      out += String(rawValue);
    }
  }

  return out;
}

export interface RenderDraftHtmlOptions {
  /** Map of checkId -> raw SVG string or base64 image data URI to embed safely. */
  embeddedFigures?: Record<string, string>;
  /** Optional display path per checkId when a figure cannot be embedded (e.g. `expected/<id>/<fig>` in exported bundles). */
  figureDisplayPaths?: Record<string, string>;
}

const PLAIN_PRIMARY_STATUS_LABELS: Record<ClaimPrimaryStatus, string> = {
  contradicted: "Rejected",
  stale: "Needs rerun",
  fragile: "Fragile",
  replicated: "Replicated",
  observed: "Supported",
  untested: "Untested",
};

const EVIDENCE_ROLE_LABELS: Record<CheckRole, string> = {
  primary: "",
  replication: "Replication",
  control: "Control",
  "break-it": "Stress test",
  context: "Paper excerpt",
};

const STOP_REASON_LABELS: Record<string, string> = {
  completed: "Completed all planned checks.",
  "awaiting-user-review": "Paused for your review of proposed changes.",
  "not-separable": "Remaining explanations cannot be separated with the current files.",
  "one-supported-survivor": "Stopped early because one finding was supported while rivals were rejected.",
  "data-insufficient": "Stopped because deciding further requires additional data.",
  "none-survived": "All tested explanations were rejected by the available evidence.",
  "run-budget-reached": "Reached the maximum number of runs for this session.",
  "time-budget-reached": "Reached the time limit for this session.",
  "provider-quota-exhausted": "Stopped because the model usage limit was reached.",
  "stopped-by-user": "Stopped at your request.",
  "teardown-failed": "Stopped because a previous run could not be closed cleanly.",
  "no-further-actions": "Completed all planned checks.",
  // Legacy / alias stop reason keys kept for backward compatibility
  "max-runs": "Reached the maximum number of runs for this session.",
  deadline: "Reached the time limit for this session.",
  "quota-exhausted": "Stopped because the model usage limit was reached.",
  "manual-stop": "Stopped at your request.",
  "consecutive-errors": "Stopped after repeated run errors.",
  separated: "Stopped because competing explanations separated.",
  stabilized: "Stopped because claim statuses stabilized.",
};

const SAFE_IMAGE_DATA_URI = /^data:image\/(?:png|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/=\s]+$/;

// Isomorphic UTF-8 to base64 encoding (safe in both Node 22+ and Chrome 130+ browser bundles).
function encodeUtf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function ensureSentence(text: string): string {
  const trimmed = text.replace(/\s+/g, " ").trim();
  if (trimmed === "") return "";
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function trimTrailingPeriod(text: string): string {
  return text.replace(/\s+/g, " ").trim().replace(/\.+$/, "");
}

function conciseClause(text: string, maxLen = 140): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return trimTrailingPeriod(clean);
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

export function stripClaimProsePrefix(text: string): string {
  return text.replace(/^\s*candidate\s+hypothesis\s*[.:]\s*/i, "");
}

function formatValueRefPlain(ref: string): string {
  const stripped = ref.replaceAll("{{", "").replaceAll("}}", "").trim();
  return stripped !== "" ? stripped : "[value unavailable]";
}

function extractStaleRawRefs(evaluatedClaim: EvaluatedClaim): Set<string> {
  const staleRefs = new Set<string>();
  const rendered = evaluatedClaim.renderedText;
  if (!rendered.includes("[STALE:")) return staleRefs;
  for (const raw of evaluatedClaim.brokenValueRefs) {
    if (rendered.includes(`[STALE: ${raw}]`)) {
      staleRefs.add(raw);
    }
  }
  return staleRefs;
}

function scrubLiveValueMarkers(text: string): string {
  const withoutStale = text.replace(/\[STALE:\s*\{\{[\s\S]*?\}\}\]/g, "[needs rerun]");
  const withoutMissing = withoutStale.replace(/\[MISSING:\s*\{\{[\s\S]*?\}\}\]/g, "[value unavailable]");
  return resolveTextWithLiveValues(withoutMissing, {});
}

export function formatClaimProsePlain(
  evaluatedClaim: EvaluatedClaim,
  checks?: Readonly<Record<string, Check>>,
  checkFreshness?: Readonly<Record<string, CheckFreshness>>,
): string {
  if (checks === undefined) {
    return stripClaimProsePrefix(scrubLiveValueMarkers(evaluatedClaim.renderedText));
  }
  const staleRawRefs = extractStaleRawRefs(evaluatedClaim);
  const resolved = resolveTextWithLiveValues(evaluatedClaim.claim.text, checks, {
    ...(checkFreshness !== undefined ? { checkFreshness } : {}),
    ...(staleRawRefs.size > 0 ? { staleRawRefs } : {}),
  });
  return stripClaimProsePrefix(resolved);
}

export function formatAnswerProsePlain(
  rawAnswer: string,
  checks: Readonly<Record<string, Check>>,
  checkFreshness?: Readonly<Record<string, CheckFreshness>>,
): string {
  const resolved = resolveTextWithLiveValues(rawAnswer, checks, {
    ...(checkFreshness !== undefined ? { checkFreshness } : {}),
  });
  return resolved
    // Collapse redundant placeholder ranges (e.g. "[needs rerun]–[needs rerun]" -> "[needs rerun]").
    .replace(
      /(\[(?:needs rerun|value unavailable)\])(?:\s*(?:[%×]|x\b))?\s*(?:[-–—]|to)\s*\1(?:\s*(?:[%×]|x\b))?/gi,
      "$1",
    )
    // Strip signs directly attached to placeholders (e.g. "+[needs rerun]" -> "[needs rerun]").
    .replace(/[+\-±~](?=\[(?:needs rerun|value unavailable)\])/g, "")
    // Strip trailing percentage or multiplier units directly attached to placeholders (e.g. "[needs rerun]%" -> "[needs rerun]").
    .replace(/(\[(?:needs rerun|value unavailable)\])(?:\s*%|(?:\s*×|x\b))/gi, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function truncatePlainText(text: string, maxLen = 72): string {
  const clean = stripClaimProsePrefix(text).replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

export function formatPrimaryStatusLabel(status: ClaimPrimaryStatus): string {
  return PLAIN_PRIMARY_STATUS_LABELS[status];
}

export function formatClaimStatusTransitionLabel(status: ClaimPrimaryStatus): string {
  return PLAIN_PRIMARY_STATUS_LABELS[status];
}

export function formatEvidenceRoleLabel(role: CheckRole): string {
  return EVIDENCE_ROLE_LABELS[role];
}

export function formatBreakItLine(summary: string): string {
  const cleaned = summary
    .replace(/\s+/g, " ")
    .replace(/^\s*break-?it\s*[:\-–—]\s*/i, "")
    .trim();
  return ensureSentence(cleaned);
}

export function getEffectiveNeedsData(
  evaluated: EvaluatedClaim,
  checks?: Readonly<Record<string, Check>>,
): string | undefined {
  return getEffectiveNeedsDataForClaim(evaluated, checks);
}

export type PlainOutcomeTone =
  | "held"
  | "fragile"
  | "ruled-out"
  | "retired"
  | "needs-data"
  | "papers-disagree"
  | "reported"
  | "stale"
  | "inconclusive"
  | "not-tested";

export interface RobustnessSummary {
  passed: number;
  total: number;
  failedReason?: string;
  label: string;
  tone: "ok" | "warn" | "danger";
  checkIds: string[];
}

export function collectSharedCompetingBoundaries(
  claim: Claim,
  metric: string,
  allClaims?: readonly Claim[],
): Set<number> {
  const shared = new Set<number>();
  const groupId = claim.competingGroupId;
  if (groupId === undefined || groupId.trim().length === 0 || allClaims === undefined) {
    return shared;
  }
  const ownBounds = new Set<number>();
  for (const link of claim.evidence) {
    if (link.predicts?.metric !== metric) continue;
    if (typeof link.predicts.low === "number" && Number.isFinite(link.predicts.low)) {
      ownBounds.add(link.predicts.low);
    }
    if (typeof link.predicts.high === "number" && Number.isFinite(link.predicts.high)) {
      ownBounds.add(link.predicts.high);
    }
  }
  if (ownBounds.size === 0) {
    return shared;
  }
  for (const other of allClaims) {
    if (other.id === claim.id || other.retiredAt !== undefined || other.competingGroupId !== groupId) {
      continue;
    }
    for (const otherLink of other.evidence) {
      if (otherLink.predicts?.metric !== metric) continue;
      const otherLow = otherLink.predicts.low;
      const otherHigh = otherLink.predicts.high;
      if (typeof otherLow === "number" && Number.isFinite(otherLow) && ownBounds.has(otherLow)) {
        shared.add(otherLow);
      }
      if (typeof otherHigh === "number" && Number.isFinite(otherHigh) && ownBounds.has(otherHigh)) {
        shared.add(otherHigh);
      }
    }
  }
  return shared;
}

export function gradeIntervalPredictionBrowser(
  interval: MetricInterval,
  prediction: MetricPrediction,
  sharedBoundaryValues?: ReadonlySet<number>,
): "supports" | "contradicts" | "inconclusive" {
  const predLow = prediction.low ?? -Infinity;
  const predHigh = prediction.high ?? Infinity;
  if (interval.high < predLow || interval.low > predHigh) {
    return "contradicts";
  }
  if (
    sharedBoundaryValues !== undefined &&
    sharedBoundaryValues.size > 0 &&
    interval.low === interval.high &&
    predLow < predHigh &&
    (interval.low === predLow || interval.high === predHigh) &&
    sharedBoundaryValues.has(interval.low)
  ) {
    return "inconclusive";
  }
  if (interval.low >= predLow && interval.high <= predHigh) {
    return "supports";
  }
  return "inconclusive";
}

export function resolveEffectiveLinkVerdict(
  check: Check,
  link: ClaimEvidenceLink,
  sharedBoundaryValues?: ReadonlySet<number>,
): CheckVerdict {
  if (check.verdict === "failed" || check.verdict === "stale") {
    return check.verdict;
  }
  if (check.kind === "data" && link.predicts !== undefined) {
    const intervals = check.result?.intervals;
    const interval =
      intervals !== undefined && Object.hasOwn(intervals, link.predicts.metric)
        ? intervals[link.predicts.metric]
        : undefined;
    if (!interval) {
      return "inconclusive";
    }
    return gradeIntervalPredictionBrowser(interval, link.predicts, sharedBoundaryValues);
  }
  if (link.direction === "opposite") {
    if (check.verdict === "supports") return "contradicts";
    if (check.verdict === "contradicts") return "supports";
  }
  return check.verdict;
}

export function resolveEffectiveCheckVerdictForClaim(
  claim: Claim,
  check: Check,
  allClaims?: readonly Claim[],
  linkOverride?: ClaimEvidenceLink,
): CheckVerdict {
  const link = linkOverride ?? claim.evidence.find((e) => e.checkId === check.id);
  if (!link) {
    return check.verdict;
  }
  const sharedBoundaries =
    link.predicts !== undefined
      ? collectSharedCompetingBoundaries(claim, link.predicts.metric, allClaims)
      : undefined;
  return resolveEffectiveLinkVerdict(check, link, sharedBoundaries);
}

export function classifyRetiredKind(
  claim: Claim,
  predicates?: ClaimPredicates,
): ClaimRetiredKind {
  if (claim.retiredKind !== undefined) {
    return claim.retiredKind;
  }
  const reason = claim.retiredReason?.trim() ?? "";
  if (predicates?.D !== true && /^source\s+removed\b/i.test(reason)) {
    return "source-removed";
  }
  if (predicates?.D !== true && /^dismissed\b/i.test(reason)) {
    return "dismissed";
  }
  return "contradicted";
}

function formatRetiredKindLabel(kind: ClaimRetiredKind): "Dismissed" | "Source removed" | "Rejected" {
  switch (kind) {
    case "dismissed":
      return "Dismissed";
    case "source-removed":
      return "Source removed";
    case "contradicted":
      return "Rejected";
  }
}

export function hasOverridingPrimaryOrReplicationDataVerdict(
  evaluated: EvaluatedClaim,
  checks?: Readonly<Record<string, Check>>,
  checkFreshness?: Readonly<Record<string, CheckFreshness>>,
  allClaims?: readonly Claim[],
): boolean {
  if (checks !== undefined) {
    const superseded = new Set(evaluated.supersededCheckIds ?? []);
    for (const link of evaluated.claim.evidence) {
      if (superseded.has(link.checkId)) continue;
      if (link.role !== "primary" && link.role !== "replication") continue;
      if (!Object.hasOwn(checks, link.checkId)) continue;
      const check = checks[link.checkId];
      if (check === undefined || !isEligibleMeasuredDataCheck(check)) continue;
      const isStale =
        check.verdict === "stale" ||
        (checkFreshness !== undefined &&
          Object.hasOwn(checkFreshness, check.id) &&
          checkFreshness[check.id]?.isStale === true);
      if (isStale || check.verdict === "failed") continue;
      const sharedBoundaries =
        link.predicts !== undefined
          ? collectSharedCompetingBoundaries(evaluated.claim, link.predicts.metric, allClaims)
          : undefined;
      const effective = resolveEffectiveLinkVerdict(check, link, sharedBoundaries);
      if (effective === "supports" || effective === "contradicts") {
        return true;
      }
    }
    return false;
  }

  const passageIds = new Set<string>([
    ...(evaluated.supportingPassageCheckIds ?? []),
    ...(evaluated.contradictingPassageCheckIds ?? []),
  ]);
  for (const id of evaluated.supportingCheckIds) {
    if (!passageIds.has(id)) return true;
  }
  for (const id of evaluated.contradictingCheckIds) {
    if (!passageIds.has(id)) return true;
  }
  return false;
}

export function hasSupportingPassageEvidence(
  evaluated: EvaluatedClaim,
  checks?: Readonly<Record<string, Check>>,
  checkFreshness?: Readonly<Record<string, CheckFreshness>>,
): boolean {
  if (evaluated.supportingPassageCheckIds !== undefined) {
    return evaluated.supportingPassageCheckIds.some((checkId) => {
      if (checkFreshness !== undefined && Object.hasOwn(checkFreshness, checkId) && checkFreshness[checkId]?.isStale) {
        return false;
      }
      const check = checks !== undefined && Object.hasOwn(checks, checkId) ? checks[checkId] : undefined;
      if (check !== undefined && (check.verdict === "stale" || check.verdict === "failed")) {
        return false;
      }
      return true;
    });
  }
  // When dynamic freshness metadata is present, trust evaluated.supportingPassageCheckIds exclusively
  // and never fall back to raw stale check.verdict on replaced or stale context papers.
  if (checkFreshness !== undefined) {
    return false;
  }
  if (checks === undefined) return false;
  const superseded = new Set(evaluated.supersededCheckIds ?? []);
  for (const link of evaluated.claim.evidence) {
    if (superseded.has(link.checkId)) continue;
    if (link.role !== "primary" && link.role !== "replication") continue;
    if (!Object.hasOwn(checks, link.checkId)) continue;
    const check = checks[link.checkId];
    if (check === undefined || check.kind !== "passage" || check.verdict === "stale" || check.verdict === "failed") {
      continue;
    }
    const effective = resolveEffectiveLinkVerdict(check, link);
    if (effective === "supports") return true;
  }
  return false;
}

export function getLinkedFindingIds(
  claim: Pick<Claim, "explainsClaimId" | "relatedClaimIds">,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const pushId = (raw: string | undefined): void => {
    if (typeof raw !== "string") return;
    const trimmed = raw.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  pushId(claim.explainsClaimId);
  if (claim.relatedClaimIds !== undefined) {
    for (const id of claim.relatedClaimIds) {
      pushId(id);
    }
  }
  return out;
}

function isCheckIdStale(
  checkId: string,
  checks?: Readonly<Record<string, Check>>,
  checkFreshness?: Readonly<Record<string, CheckFreshness>>,
): boolean {
  if (
    checkFreshness !== undefined &&
    Object.hasOwn(checkFreshness, checkId) &&
    checkFreshness[checkId]?.isStale === true
  ) {
    return true;
  }
  const check = checks !== undefined && Object.hasOwn(checks, checkId) ? checks[checkId] : undefined;
  return check?.verdict === "stale";
}

export function isHypothesisClaim(
  evaluated: EvaluatedClaim,
  checks?: Readonly<Record<string, Check>>,
  checkFreshness?: Readonly<Record<string, CheckFreshness>>,
): boolean {
  if (evaluated.claim.retiredAt !== undefined) {
    return false;
  }
  if (evaluated.primaryStatus !== "untested") {
    return false;
  }
  const hasExecutedCheck =
    evaluated.executedCheckIds !== undefined
      ? evaluated.executedCheckIds.some((id) => !isCheckIdStale(id, checks, checkFreshness))
      : evaluated.claim.evidence.some((link) => {
          const c = checks !== undefined && Object.hasOwn(checks, link.checkId) ? checks[link.checkId] : undefined;
          return c !== undefined && c.verdict !== "failed" && !isCheckIdStale(c.id, checks, checkFreshness);
        });
  if (hasExecutedCheck) {
    return false;
  }
  if (hasSupportingPassageEvidence(evaluated, checks, checkFreshness)) {
    return false;
  }
  if (
    (evaluated.contradictingPassageCheckIds ?? []).some((id) => !isCheckIdStale(id, checks, checkFreshness)) ||
    evaluated.hasPassageDisagreement === true
  ) {
    return false;
  }
  return true;
}

export function resolvePlainOutcomeTone(
  evaluated: EvaluatedClaim,
  checks?: Readonly<Record<string, Check>>,
  checkFreshness?: Readonly<Record<string, CheckFreshness>>,
): PlainOutcomeTone {
  if (evaluated.claim.retiredAt !== undefined) {
    return classifyRetiredKind(evaluated.claim, evaluated.predicates) === "contradicted"
      ? "ruled-out"
      : "retired";
  }
  const bucket = classifyLiveClaimBucket(evaluated, checks, checkFreshness);
  switch (bucket) {
    case "rejected":
      return "ruled-out";
    case "papersDisagree":
      return "papers-disagree";
    case "needsRerun":
    case "needsConfirmation":
      return "stale";
    case "fragile":
      return "fragile";
    case "replicated":
    case "supported":
      return "held";
    case "reported":
      return "reported";
    case "needsData":
      return "needs-data";
    case "inconclusive":
      return "inconclusive";
    case "untested":
      return "not-tested";
  }
}

/**
 * Summarizes the evidence backing a claim as a concise plain-English source suffix
 * (e.g. "1 paper", "2 papers", "Data check", "2 checks") so status labels stay unambiguous.
 */
export function formatEvidenceSourceLabel(
  evaluated: EvaluatedClaim,
  checks?: Readonly<Record<string, Check>>,
): string | undefined {
  if (checks === undefined || evaluated.claim.evidence.length === 0) return undefined;
  const seenCheckIds = new Set<string>();
  const paperFiles = new Set<string>();
  let dataCheckCount = 0;
  let contextDataCheckCount = 0;

  for (const link of evaluated.claim.evidence) {
    if (seenCheckIds.has(link.checkId) || !Object.hasOwn(checks, link.checkId)) continue;
    seenCheckIds.add(link.checkId);
    const check = checks[link.checkId];
    if (check === undefined) continue;
    if (check.kind === "passage") {
      paperFiles.add((check.passage?.sourceFile ?? check.declaredInputs[0] ?? check.id).toLowerCase());
    } else if (link.role === "context") {
      contextDataCheckCount += 1;
    } else if (link.role !== "break-it") {
      dataCheckCount += 1;
    }
  }
  if (dataCheckCount === 0 && contextDataCheckCount > 0) {
    dataCheckCount = contextDataCheckCount;
  }

  const paperCount = paperFiles.size;
  if (dataCheckCount > 0 && paperCount > 0) {
    const dataPart = dataCheckCount === 1 ? "Data check" : `${dataCheckCount} checks`;
    const paperPart = paperCount === 1 ? "1 paper" : `${paperCount} papers`;
    return `${dataPart} · ${paperPart}`;
  }
  if (dataCheckCount > 0) {
    return dataCheckCount === 1 ? "Data check" : `${dataCheckCount} checks`;
  }
  if (paperCount > 0) {
    return paperCount === 1 ? "1 paper" : `${paperCount} papers`;
  }
  return undefined;
}

/**
 * Turns raw agent progress strings (shell commands, staging paths, internal filenames)
 * into clean, human-readable status lines safe for scientists to see.
 */
export function sanitizeProgressMessage(raw: string, runKind?: string): string {
  const collapsed = raw.trim().replace(/\s+/g, " ");
  if (collapsed.length === 0) return "";

  const lower = collapsed.toLowerCase();
  const isProposalPath =
    /(?:work\/v2-runs\/[^\s"'`]*\/)?proposal\.json\b/i.test(collapsed);
  if (isProposalPath) {
    if (runKind === "direction" || /direction-/i.test(collapsed)) {
      return "Preparing direction options…";
    }
    if (runKind === "search" || /search-/i.test(collapsed)) {
      return "Preparing source candidates…";
    }
    if (runKind === "orchestrate" && /plan/i.test(collapsed)) {
      return "Planning parallel investigation…";
    }
    return "Preparing findings…";
  }

  if (/work\/v2-runs\/[^\s"'`]*\/scripts\/[^\s"'`]+\.py\b/i.test(collapsed)) {
    if (/^(?:running:|python)/i.test(collapsed)) {
      return "Running Python analysis…";
    }
    return "Writing analysis script…";
  }

  const sourceFileMatch = /(?:^|[\s"'/`])sources\/([^\s"'`]+?)(?=[\s"'`]|$)/i.exec(collapsed);
  const sourceFileName = sourceFileMatch?.[1]?.split("/").pop();

  if (
    lower.startsWith("running:") ||
    /^(?:pdftotext|pdfinfo|pdftoppm|python3?|awk|grep|rg|sed|mkdir|cp|mv|rm|ls|cat|head|tail|wc|find)\b/i.test(
      collapsed,
    )
  ) {
    if (/\b(?:pdftotext|pdfinfo|pdftoppm)\b/i.test(collapsed)) {
      return sourceFileName ? `Reading ${sourceFileName}…` : "Reading PDF source…";
    }
    if (/\bpython3?\b/i.test(collapsed)) {
      return sourceFileName ? `Analyzing ${sourceFileName}…` : "Running Python analysis…";
    }
    if (/\b(?:awk|grep|rg|sed|cat|head|tail|wc)\b/i.test(collapsed)) {
      return sourceFileName ? `Searching ${sourceFileName}…` : "Searching source text…";
    }
    if (/\b(?:mkdir|cp|mv|rm|touch|chmod|ls|find)\b/i.test(collapsed)) {
      return "Preparing workspace…";
    }
    return sourceFileName ? `Inspecting ${sourceFileName}…` : "Running analysis step…";
  }

  if (/^(?:reading|inspecting)\s+sources\//i.test(collapsed) && sourceFileName) {
    return `Reading ${sourceFileName}`;
  }
  if (/\bdraft\.md\b/i.test(collapsed) && /^(?:reading|inspecting)/i.test(collapsed)) {
    return "Reading current findings…";
  }
  if (/\/Library\/Application Support\/deep-dive\b|work\/v2-runs\//i.test(collapsed)) {
    if (lower.startsWith("writing") || lower.startsWith("editing")) {
      return runKind === "direction" ? "Preparing direction options…" : "Preparing findings…";
    }
    return "Working on analysis…";
  }

  if (collapsed.length <= 96) return collapsed;
  return `${collapsed.slice(0, 93).trimEnd()}…`;
}

export function formatPlainOutcomeLabel(
  evaluated: EvaluatedClaim,
  checks?: Readonly<Record<string, Check>>,
  checkFreshness?: Readonly<Record<string, CheckFreshness>>,
): string {
  if (evaluated.claim.retiredAt !== undefined) {
    return formatRetiredKindLabel(classifyRetiredKind(evaluated.claim, evaluated.predicates));
  }
  const bucket = classifyLiveClaimBucket(evaluated, checks, checkFreshness);
  switch (bucket) {
    case "replicated":
      return "Replicated";
    case "supported":
      return "Supported";
    case "reported":
      return "Reported";
    case "fragile":
      return "Fragile";
    case "rejected":
      return "Rejected";
    case "needsRerun":
      return "Needs rerun";
    case "needsConfirmation":
      return "Needs confirmation";
    case "papersDisagree":
      return "Papers disagree";
    case "needsData":
      return "Needs data";
    case "inconclusive":
      return "Inconclusive";
    case "untested":
      return "Untested";
  }
}

export function formatRobustnessSummary(
  evaluated: EvaluatedClaim,
  checks?: Readonly<Record<string, Check>>,
  checkFreshness?: Readonly<Record<string, CheckFreshness>>,
  allClaims?: readonly Claim[],
): RobustnessSummary | undefined {
  if (checks === undefined) return undefined;
  const superseded = new Set(evaluated.supersededCheckIds ?? []);
  const seen = new Set<string>();
  const breakItEntries: Array<{ check: Check; link: ClaimEvidenceLink }> = [];
  for (const link of evaluated.claim.evidence) {
    if (superseded.has(link.checkId)) continue;
    if (!Object.hasOwn(checks, link.checkId)) continue;
    const check = checks[link.checkId];
    if (check === undefined) continue;
    if (link.role !== "break-it" && check.role !== "break-it") continue;
    if (seen.has(check.id)) continue;
    seen.add(check.id);
    breakItEntries.push({ check, link });
  }
  if (breakItEntries.length === 0) return undefined;

  let passed = 0;
  let hasContradicts = false;
  let firstFailed: { check: Check; isStale: boolean } | undefined;
  for (const { check, link } of breakItEntries) {
    const isStale =
      check.verdict === "stale" ||
      (checkFreshness !== undefined &&
        Object.hasOwn(checkFreshness, check.id) &&
        checkFreshness[check.id]?.isStale === true);
    const effective: CheckVerdict = isStale
      ? "stale"
      : evaluated.contradictingCheckIds.includes(check.id)
        ? "contradicts"
        : resolveEffectiveCheckVerdictForClaim(evaluated.claim, check, allClaims, link);

    if (!isStale && effective === "supports") {
      passed += 1;
    } else {
      if (effective === "contradicts" || effective === "failed") {
        hasContradicts = true;
      }
      firstFailed ??= { check, isStale };
    }
  }

  const total = breakItEntries.length;
  // Never display an all-passed green robustness strip on a contradicted finding.
  if (passed === total && (evaluated.primaryStatus === "contradicted" || evaluated.predicates.D)) {
    return undefined;
  }

  const rawReason = firstFailed?.isStale
    ? "Needs rerun"
    : firstFailed !== undefined
      ? resolveTextWithLiveValues(firstFailed.check.summary, checks, {
          ...(checkFreshness !== undefined ? { checkFreshness } : {}),
        }).trim()
      : undefined;
  const failedReason =
    rawReason !== undefined && rawReason !== ""
      ? conciseClause(formatBreakItLine(rawReason), 110)
      : undefined;

  const label =
    passed === total
      ? `Robustness: ${passed}/${total} ${total === 1 ? "check" : "checks"} passed`
      : failedReason !== undefined
        ? `Robustness: ${passed}/${total} passed — ${failedReason}`
        : `Robustness: ${passed}/${total} passed`;

  return {
    passed,
    total,
    ...(failedReason !== undefined ? { failedReason } : {}),
    label,
    tone: passed === total ? "ok" : hasContradicts ? "danger" : "warn",
    checkIds: breakItEntries.map((item) => item.check.id),
  };
}

export function resolveClaimStatusTone(
  evaluated: EvaluatedClaim,
  checks?: Readonly<Record<string, Check>>,
): ClaimPrimaryStatus | "needs-data" {
  if (evaluated.claim.retiredAt !== undefined || evaluated.primaryStatus === "contradicted") {
    return "contradicted";
  }
  if (evaluated.primaryStatus === "untested" && getEffectiveNeedsData(evaluated, checks) !== undefined) {
    return "needs-data";
  }
  return evaluated.primaryStatus;
}

export function formatClaimStatusLabel(
  evaluated: EvaluatedClaim,
  checks?: Readonly<Record<string, Check>>,
): string {
  return formatPlainOutcomeLabel(evaluated, checks);
}

function buildExcludedBreakItWhySentenceInternal(
  evaluated: EvaluatedClaim,
  checks: Readonly<Record<string, Check>> | undefined,
  checkFreshness: Readonly<Record<string, CheckFreshness>> | undefined,
  includeTargeted: boolean,
  allClaims?: readonly Claim[],
): string | undefined {
  if (checks === undefined || evaluated.predicates.R) {
    return undefined;
  }
  const dataK = evaluated.measuredDataK ?? evaluated.predicates.K;
  if (dataK < 2) {
    return undefined;
  }
  const superseded = new Set(evaluated.supersededCheckIds ?? []);
  const supportingMeasuredChecks: Check[] = [];
  const supportingMeasuredById = new Map<string, Check>();
  for (const checkId of evaluated.supportingCheckIds) {
    if (!Object.hasOwn(checks, checkId)) continue;
    const chk = checks[checkId];
    if (chk !== undefined && isEligibleMeasuredDataCheck(chk)) {
      supportingMeasuredChecks.push(chk);
      supportingMeasuredById.set(chk.id, chk);
    }
  }
  const supportingMeasuredByPath = collectSupportingMeasuredFileHashMap(supportingMeasuredChecks);
  if (supportingMeasuredByPath.size === 0) {
    return undefined;
  }

  const formatTargetLabel = (targetId: string): string => {
    const rawTarget = Object.hasOwn(checks, targetId) ? checks[targetId] : undefined;
    const title = rawTarget?.title.trim();
    return title !== undefined && title.length > 0 && title !== targetId ? `${title} (${targetId})` : targetId;
  };

  const excludedTargetedNonSupporting: string[] = [];
  const seenNonSupportingTargets = new Set<string>();
  const excludedTargetedNoOverlap: Array<{
    targetLabel: string;
    biFiles: string[];
    targetFiles: string[];
    hasSamePathDifferentHash: boolean;
  }> = [];
  const excludedUntargetedChecks: Check[] = [];
  const excludedUntargetedFiles: string[] = [];
  const seenExcludedUntargetedFiles = new Set<string>();

  for (const link of evaluated.claim.evidence) {
    if (link.role !== "break-it" || superseded.has(link.checkId)) continue;
    if (!Object.hasOwn(checks, link.checkId)) continue;
    const check = checks[link.checkId];
    if (check === undefined) continue;
    const freshness =
      checkFreshness !== undefined && Object.hasOwn(checkFreshness, check.id)
        ? checkFreshness[check.id]
        : undefined;
    const isStale = freshness ? freshness.isStale : check.verdict === "stale";
    if (isStale || check.verdict === "failed") continue;
    const verdict = resolveEffectiveCheckVerdictForClaim(evaluated.claim, check, allClaims, link);
    if (verdict !== "supports") continue;
    if (!isEligibleMeasuredDataCheck(check)) continue;

    const trimmedTargetId = check.targetCheckId?.trim();
    if (trimmedTargetId !== undefined && trimmedTargetId.length > 0) {
      if (!includeTargeted) continue;
      const targetCheck = supportingMeasuredById.get(trimmedTargetId);
      const targetLabel = formatTargetLabel(trimmedTargetId);
      if (targetCheck === undefined) {
        if (!seenNonSupportingTargets.has(targetLabel)) {
          seenNonSupportingTargets.add(targetLabel);
          excludedTargetedNonSupporting.push(targetLabel);
        }
        continue;
      }
      if (checksShareVerifiedMeasuredFile(check, targetCheck)) continue;
      const biFiles = Array.from(extractVerifiedMeasuredFileHashes(check).keys());
      const targetFileMap = extractVerifiedMeasuredFileHashes(targetCheck);
      const targetFiles = Array.from(targetFileMap.keys());
      const hasSamePathDifferentHash = biFiles.some((f) => targetFileMap.has(f));
      excludedTargetedNoOverlap.push({
        targetLabel,
        biFiles,
        targetFiles,
        hasSamePathDifferentHash,
      });
      continue;
    }

    if (untargetedBreakItSharesVerifiedMeasuredFile(check, supportingMeasuredByPath)) continue;
    excludedUntargetedChecks.push(check);
    for (const normPath of extractVerifiedMeasuredFileHashes(check).keys()) {
      if (!seenExcludedUntargetedFiles.has(normPath)) {
        seenExcludedUntargetedFiles.add(normPath);
        excludedUntargetedFiles.push(normPath);
      }
    }
  }

  const supportingFiles = Array.from(supportingMeasuredByPath.keys());

  if (excludedTargetedNoOverlap.length === 1) {
    const entry = excludedTargetedNoOverlap[0]!;
    const targetFilesNote = entry.targetFiles.length > 0 ? ` (${entry.targetFiles.join(", ")})` : "";
    if (entry.biFiles.length > 0) {
      if (entry.hasSamePathDifferentHash) {
        return `Seen across independent datasets, but the existing stress test targeting ${entry.targetLabel} on ${entry.biFiles.join(", ")} did not count because it did not match the verified file hash of ${entry.targetLabel}'s measurement files${targetFilesNote}. Run a stress test targeting a supporting check using one of its verified measurement files.`;
      }
      return `Seen across independent datasets, but the existing stress test targeting ${entry.targetLabel} on ${entry.biFiles.join(", ")} did not count because it did not share a verified measurement file with ${entry.targetLabel}${targetFilesNote}. Run a stress test targeting a supporting check using one of its verified measurement files.`;
    }
    return `Seen across independent datasets, but the existing stress test targeting ${entry.targetLabel} did not count because it did not share a verified measurement file with ${entry.targetLabel}${targetFilesNote}. Run a stress test targeting a supporting check using one of its verified measurement files.`;
  }

  if (excludedTargetedNoOverlap.length > 1) {
    const targetLabels = Array.from(new Set(excludedTargetedNoOverlap.map((e) => e.targetLabel)));
    const biFiles = Array.from(new Set(excludedTargetedNoOverlap.flatMap((e) => e.biFiles)));
    const targetFiles = Array.from(new Set(excludedTargetedNoOverlap.flatMap((e) => e.targetFiles)));
    const anyHashMismatch = excludedTargetedNoOverlap.some((e) => e.hasSamePathDifferentHash);
    const biFilesClause = biFiles.length > 0 ? ` on ${biFiles.join(", ")}` : "";
    const targetFilesNote = targetFiles.length > 0 ? ` (${targetFiles.join(", ")})` : "";
    const mismatchClause = anyHashMismatch
      ? "did not match the verified file hash of their target checks"
      : "did not share a verified measurement file with their target checks";
    return `Seen across independent datasets, but the existing stress tests targeting ${targetLabels.join(", ")}${biFilesClause} did not count because they ${mismatchClause}${targetFilesNote}. Run a stress test targeting a supporting check using one of its verified measurement files.`;
  }

  if (excludedTargetedNonSupporting.length > 0) {
    if (excludedTargetedNonSupporting.length === 1) {
      return `Seen across independent datasets, but the existing stress test targeting ${excludedTargetedNonSupporting[0]} did not count because that target is not an active supporting measured analysis on this finding. Run a stress test targeting a supporting check using one of its verified measurement files (${supportingFiles.join(", ")}).`;
    }
    return `Seen across independent datasets, but the existing stress tests targeting ${excludedTargetedNonSupporting.join(", ")} did not count because those targets are not active supporting measured analyses on this finding. Run a stress test targeting a supporting check using one of its verified measurement files (${supportingFiles.join(", ")}).`;
  }

  if (excludedUntargetedChecks.length === 0 || excludedUntargetedFiles.length === 0) {
    return undefined;
  }

  const hasSamePathDifferentHash = excludedUntargetedFiles.some((f) => supportingMeasuredByPath.has(f));
  const stressNoun = excludedUntargetedChecks.length === 1 ? "existing stress test" : "existing stress tests";
  const pronoun = excludedUntargetedChecks.length === 1 ? "it" : "they";
  if (hasSamePathDifferentHash) {
    return `Seen across independent datasets, but the ${stressNoun} on ${excludedUntargetedFiles.join(", ")} did not count because ${pronoun} did not match the verified file hash of any supporting measurement file (${supportingFiles.join(", ")}). Run a stress test targeting a supporting check or using one of those verified measurement files.`;
  }
  return `Seen across independent datasets, but the ${stressNoun} on ${excludedUntargetedFiles.join(", ")} did not count because ${pronoun} did not use any supporting measurement file (${supportingFiles.join(", ")}). Run a stress test targeting a supporting check or using one of those measurement files.`;
}

function countActiveInconclusiveBreakIts(
  evaluated: EvaluatedClaim,
  checks: Readonly<Record<string, Check>> | undefined,
  checkFreshness: Readonly<Record<string, CheckFreshness>> | undefined,
  allClaims?: readonly Claim[],
): number {
  if (checks === undefined) return 0;
  const superseded = new Set(evaluated.supersededCheckIds ?? []);
  const seen = new Set<string>();
  let count = 0;
  for (const link of evaluated.claim.evidence) {
    if (link.role !== "break-it" || superseded.has(link.checkId)) continue;
    if (seen.has(link.checkId) || !Object.hasOwn(checks, link.checkId)) continue;
    const check = checks[link.checkId];
    if (check === undefined) continue;
    seen.add(check.id);
    const freshness =
      checkFreshness !== undefined && Object.hasOwn(checkFreshness, check.id)
        ? checkFreshness[check.id]
        : undefined;
    const isStale = freshness ? freshness.isStale : check.verdict === "stale";
    if (isStale || check.verdict === "failed") continue;
    const effective = resolveEffectiveCheckVerdictForClaim(evaluated.claim, check, allClaims, link);
    if (effective === "inconclusive") {
      count += 1;
    }
  }
  return count;
}

export function buildExcludedBreakItWhySentence(
  evaluated: EvaluatedClaim,
  checks?: Readonly<Record<string, Check>>,
  checkFreshness?: Readonly<Record<string, CheckFreshness>>,
  allClaims?: readonly Claim[],
): string | undefined {
  return buildExcludedBreakItWhySentenceInternal(evaluated, checks, checkFreshness, true, allClaims);
}

export function buildExcludedUntargetedBreakItWhySentence(
  evaluated: EvaluatedClaim,
  checks?: Readonly<Record<string, Check>>,
  checkFreshness?: Readonly<Record<string, CheckFreshness>>,
  allClaims?: readonly Claim[],
): string | undefined {
  return buildExcludedBreakItWhySentenceInternal(evaluated, checks, checkFreshness, false, allClaims);
}

export function formatClaimWhySentence(
  evaluated: EvaluatedClaim,
  checks?: Readonly<Record<string, Check>>,
  checkFreshness?: Readonly<Record<string, CheckFreshness>>,
  allClaims?: readonly Claim[],
): string {
  const resolveInline = (raw: string): string =>
    resolveTextWithLiveValues(raw, checks ?? {}, {
      ...(checkFreshness !== undefined ? { checkFreshness } : {}),
    });

  const firstContradictingSummary = (() => {
    if (checks === undefined) return undefined;
    for (const checkId of evaluated.contradictingCheckIds) {
      if (!Object.hasOwn(checks, checkId)) continue;
      const summary = checks[checkId]?.summary.trim();
      if (summary !== undefined && summary !== "") return resolveInline(summary);
    }
    return undefined;
  })();

  if (evaluated.claim.retiredAt !== undefined) {
    const retiredKind = classifyRetiredKind(evaluated.claim, evaluated.predicates);
    const retiredReason = evaluated.claim.retiredReason?.trim();
    const resolvedReason =
      retiredReason !== undefined && retiredReason !== "" ? resolveInline(retiredReason) : undefined;
    if (retiredKind === "dismissed") {
      if (resolvedReason !== undefined) {
        return /^dismissed\b/i.test(resolvedReason)
          ? ensureSentence(resolvedReason)
          : `Dismissed: ${ensureSentence(resolvedReason)}`;
      }
      return "Dismissed.";
    }
    if (retiredKind === "source-removed") {
      if (resolvedReason !== undefined) {
        return /^source\s+removed\b/i.test(resolvedReason)
          ? ensureSentence(resolvedReason)
          : `Source removed: ${ensureSentence(resolvedReason)}`;
      }
      return "Source removed.";
    }
    if (resolvedReason !== undefined) {
      return `Rejected: ${ensureSentence(resolvedReason)}`;
    }
    if (firstContradictingSummary !== undefined) {
      return `Rejected by evidence: ${conciseClause(firstContradictingSummary)}.`;
    }
    return "Rejected during analysis.";
  }

  const bucket = classifyLiveClaimBucket(evaluated, checks, checkFreshness);
  const effectiveNeedsData = getEffectiveNeedsData(evaluated, checks);

  switch (bucket) {
    case "papersDisagree":
      return "Linked papers report conflicting results.";
    case "rejected": {
      if (evaluated.rejectedOnEarlierWording === true) {
        if (firstContradictingSummary !== undefined) {
          return `Rejected by checks run against earlier wording: ${conciseClause(firstContradictingSummary)}.`;
        }
        return "Rejected by checks run against earlier wording.";
      }
      if (firstContradictingSummary !== undefined) {
        return `Rejected by evidence: ${conciseClause(firstContradictingSummary)}.`;
      }
      return "Rejected by evidence.";
    }
    case "replicated":
      return "Repeated in independent data and survived attempts to break it.";
    case "fragile": {
      const firstBreakIt = evaluated.breakItSummaries[0];
      if (firstBreakIt !== undefined && firstBreakIt.trim() !== "") {
        return `Depends on an analysis choice: ${conciseClause(formatBreakItLine(resolveInline(firstBreakIt)))}.`;
      }
      return "Depends on an analysis choice.";
    }
    case "needsConfirmation":
      return "Claim wording changed after evidence ran; confirm wording matches current evidence.";
    case "needsRerun":
      return "Inputs or code changed since this check last ran; needs rerun.";
    case "reported":
      return "Reported in linked papers; not yet tested against raw data.";
    case "supported": {
      if (evaluated.replicationBlockedReason !== undefined && evaluated.replicationBlockedReason.trim().length > 0) {
        return `Supported in current data; not yet Replicated (${trimTrailingPeriod(evaluated.replicationBlockedReason)}).`;
      }
      const dataK = evaluated.measuredDataK ?? evaluated.predicates.K;
      if (dataK >= 2) {
        const excludedBreakItWhy = buildExcludedBreakItWhySentence(evaluated, checks, checkFreshness, allClaims);
        if (excludedBreakItWhy !== undefined) {
          return excludedBreakItWhy;
        }
        const inconclusiveBreakItCount = countActiveInconclusiveBreakIts(
          evaluated,
          checks,
          checkFreshness,
          allClaims,
        );
        if (inconclusiveBreakItCount > 0) {
          return inconclusiveBreakItCount === 1
            ? "Seen across independent datasets, but the existing stress test ran and was inconclusive."
            : "Seen across independent datasets, but the existing stress tests ran and were inconclusive.";
        }
        return "Seen across independent datasets, but not yet stress-tested.";
      }
      if (hasSupportingPassageEvidence(evaluated, checks, checkFreshness)) {
        return "Seen in one dataset and reported in linked papers; not yet repeated in a second independent dataset.";
      }
      return "Seen in one dataset; not yet repeated in independent data.";
    }
    case "inconclusive":
      if (effectiveNeedsData !== undefined) {
        return `Inconclusive with current files; needs: ${trimTrailingPeriod(resolveInline(effectiveNeedsData))}.`;
      }
      return "Completed checks did not establish a clear direction.";
    case "needsData":
      return `Cannot be decided with these files; needs: ${trimTrailingPeriod(resolveInline(effectiveNeedsData ?? ""))}.`;
    case "untested":
      if (evaluated.predicates.F) {
        return "Not yet tested by a primary data check; auxiliary control or stress-test checks raised warnings.";
      }
      if (evaluated.claim.refinedFrom !== undefined) {
        return "Narrowed follow-up; needs independent data before it counts as supported.";
      }
      return "Proposed test; not yet run against the data.";
  }
}

export function formatStopReasonPlain(stopReason: string | undefined): string | undefined {
  if (stopReason === undefined) return undefined;
  const trimmed = stopReason.trim();
  if (trimmed === "") return undefined;
  const normalized = trimmed.toLowerCase();
  if (Object.hasOwn(STOP_REASON_LABELS, normalized)) {
    return STOP_REASON_LABELS[normalized];
  }
  if (normalized.startsWith("error:")) {
    return "Stopped because an analysis step encountered an error.";
  }
  if (/^[a-z0-9]+(?:-[a-z0-9]+)+$/i.test(trimmed)) {
    const words = trimmed.replaceAll("-", " ").toLowerCase();
    return ensureSentence(words.charAt(0).toUpperCase() + words.slice(1));
  }
  return ensureSentence(trimmed);
}

export function formatStaleReasonsPlain(
  reasons: readonly string[],
  checks?: Readonly<Record<string, Check>>,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  for (const raw of reasons) {
    const trimmed = raw.trim();
    if (trimmed === "") continue;
    let checkTitle: string | undefined;
    const prefixMatch = /^([A-Za-z0-9][A-Za-z0-9._-]{0,63}):\s*(.*)$/.exec(trimmed);
    const body = prefixMatch !== null ? prefixMatch[2]!.trim() : trimmed;
    if (prefixMatch !== null && checks !== undefined && Object.hasOwn(checks, prefixMatch[1]!)) {
      const t = checks[prefixMatch[1]!]?.title.trim();
      if (t !== undefined && t !== "") checkTitle = t;
    }

    const lower = body.toLowerCase();
    let sentence: string;
    if (lower.includes("wording was edited") || lower.includes("confirm wording")) {
      sentence = "Claim wording changed after evidence ran — confirm wording matches current evidence.";
    } else if (lower.includes("broken live value")) {
      sentence = "A number shown in this finding needs a fresh check run.";
    } else if (lower.includes("does not exist")) {
      sentence = "A linked check is missing; inspect evidence to repair it.";
    } else if (lower.includes("scripthash") || lower.includes("script hash") || lower.includes("script file")) {
      sentence = checkTitle
        ? `"${checkTitle}" script changed since its last run — rerun to update.`
        : "An analysis script changed since its last run — rerun to update.";
    } else if (lower.includes("paramshash") || lower.includes("params hash") || lower.includes("params")) {
      sentence = checkTitle
        ? `"${checkTitle}" settings changed since its last run — rerun to update.`
        : "Analysis settings changed since the last run — rerun to update.";
    } else if (lower.includes("source") || lower.includes("input")) {
      sentence = checkTitle
        ? `Input files for "${checkTitle}" changed — rerun to update.`
        : "Input files changed since the last run — rerun to update.";
    } else if (lower.includes("result")) {
      sentence = checkTitle
        ? `Saved output for "${checkTitle}" is out of date — rerun to update.`
        : "Saved check output is out of date — rerun to update.";
    } else {
      sentence = checkTitle
        ? `"${checkTitle}" needs to be rerun.`
        : "Linked evidence needs to be rerun.";
    }

    if (!seen.has(sentence)) {
      seen.add(sentence);
      out.push(sentence);
    }
  }

  return out;
}

export function formatActiveRunLabelPlain(
  run: { kind: string; claimId?: string },
  claims?: readonly EvaluatedClaim[],
  checks?: Readonly<Record<string, Check>>,
  checkFreshness?: Readonly<Record<string, CheckFreshness>>,
): string {
  const target =
    run.claimId !== undefined && claims !== undefined
      ? claims.find((item) => item.claim.id === run.claimId)
      : undefined;
  const snippet =
    target !== undefined
      ? truncatePlainText(formatClaimProsePlain(target, checks, checkFreshness), 44)
      : undefined;

  switch (run.kind) {
    case "direction":
      return "Scanning your files to align direction…";
    case "orchestrate":
      return "Investigating in parallel";
    case "intake":
      return "Reading files";
    case "break-it":
      return snippet !== undefined ? `Challenging: ${snippet}` : "Challenging finding";
    case "rivals":
      return snippet !== undefined ? `Exploring rivals for: ${snippet}` : "Exploring competing hypotheses";
    case "literature":
      return snippet !== undefined ? `Checking literature for: ${snippet}` : "Checking literature";
    case "search":
      return snippet !== undefined ? `Finding data for: ${snippet}` : "Searching for papers and data";
    case "ask":
    default:
      return snippet !== undefined ? `Testing: ${snippet}` : "Running follow-up analysis";
  }
}

export function formatAutopilotStepPlain(
  currentStep: string | undefined,
  claims?: readonly EvaluatedClaim[],
  checks?: Readonly<Record<string, Check>>,
  checkFreshness?: Readonly<Record<string, CheckFreshness>>,
): string | undefined {
  if (currentStep === undefined) return undefined;
  const trimmed = currentStep.trim();
  if (trimmed === "") return undefined;

  const findSnippet = (claimId: string | undefined): string | undefined => {
    if (claimId === undefined || claims === undefined) return undefined;
    const found = claims.find((item) => item.claim.id === claimId);
    return found !== undefined
      ? truncatePlainText(formatClaimProsePlain(found, checks, checkFreshness), 48)
      : undefined;
  };

  const lower = trimmed.toLowerCase();
  if (lower.includes("intake")) {
    return "Reading uploaded files and drafting initial findings…";
  }
  if (lower.includes("deterministic break-it")) {
    const idMatch = /\bon\s+([A-Za-z0-9._-]+)\s*$/i.exec(trimmed);
    const kindMatch = /\(([^)]+)\)/.exec(trimmed);
    const kindNice = kindMatch !== null ? kindMatch[1]!.replaceAll("-", " ") : "stress test";
    const snippet = findSnippet(idMatch?.[1]);
    return snippet !== undefined
      ? `Running ${kindNice} on: ${snippet}`
      : `Running ${kindNice} stress test…`;
  }
  if (lower.startsWith("break-it")) {
    const idMatch = /\bon\s+([A-Za-z0-9._-]+)\s*$/i.exec(trimmed);
    const snippet = findSnippet(idMatch?.[1]);
    return snippet !== undefined ? `Stress-testing: ${snippet}` : "Stress-testing finding…";
  }
  if (lower.includes("rival")) {
    const idMatch = /\b(?:for|on)\s+([A-Za-z0-9._-]+)\s*$/i.exec(trimmed);
    const snippet = findSnippet(idMatch?.[1]);
    return snippet !== undefined
      ? `Generating alternative explanations for: ${snippet}`
      : "Generating alternative explanations…";
  }
  if (lower.includes("discriminating")) {
    return "Running discriminating test between competing explanations…";
  }
  if (lower.includes("search") || lower.includes("find data") || lower.includes("fetch")) {
    const idMatch = /\b(?:for|on)\s+([A-Za-z0-9._-]+)\s*$/i.exec(trimmed);
    const snippet = findSnippet(idMatch?.[1]);
    return snippet !== undefined ? `Finding data for: ${snippet}` : "Searching online for papers or data…";
  }
  if (lower.includes("literature")) {
    const idMatch = /\bon\s+([A-Za-z0-9._-]+)\s*$/i.exec(trimmed);
    const snippet = findSnippet(idMatch?.[1]);
    return snippet !== undefined ? `Checking literature for: ${snippet}` : "Checking literature…";
  }
  return "Running automated analysis step…";
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function getRenderQuestions(project: DraftProject): ProjectQuestion[] {
  if (project.questions !== undefined && project.questions.length > 0) {
    return project.questions.map((q, idx) => {
      if (idx !== 0) return q;
      const text = project.question.trim().length > 0 ? project.question.trim() : q.text.trim();
      return {
        ...q,
        text,
        ...(project.answerSummary !== undefined ? { answerSummary: project.answerSummary } : {}),
      };
    });
  }
  const trimmed = project.question.trim();
  if (trimmed.length === 0) return [];
  return [
    {
      id: "q-1",
      text: trimmed,
      ...(project.answerSummary !== undefined ? { answerSummary: project.answerSummary } : {}),
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
    },
  ];
}

function getRenderClaimQuestionIds(claim: Claim, primaryQuestionId: string): string[] {
  if (claim.questionIds !== undefined && claim.questionIds.length > 0) {
    const out: string[] = [];
    for (const raw of claim.questionIds) {
      const t = raw.trim();
      if (t.length > 0 && !out.includes(t)) out.push(t);
    }
    if (out.length > 0) return out;
  }
  return [primaryQuestionId];
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

// Pure-JS FIPS 180-4 SHA-256 so draft-renderer.ts stays browser-safe while matching Node's sha256Text identically.
function sha256HexBrowser(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, "0")).join("");
}

export const QUESTION_ANSWER_BASIS_PREFIX = "v2:";
export const WORDING_CONFIRMED_BASIS_PREFIX = "w1:";

const RENDER_BREAK_IT_SUBKINDS: ReadonlySet<string> = new Set([
  "leave-one-group-out",
  "cutoff-sweep",
  "duplicate-rows",
  "label-permutation",
  "negative-control",
  "subgroup-reversal",
]);

const RENDER_BREAK_IT_ID_SUBKIND_RE =
  /^breakit-(leave-one-group-out|cutoff-sweep|duplicate-rows|label-permutation|negative-control|subgroup-reversal)-/;

function getRenderCheckBreakItSubkind(check: Check): string | undefined {
  // Always derive the check's own kind from engine-stamped builtInBreakItKind, its executed result,
  // or its deterministic breakit-<kind>-* ID — NEVER from supersedesMeta.kind (which describes the
  // replaced check and must not let a different break-it kind mask a failed check).
  const builtInKind = check.builtInBreakItKind?.trim();
  if (builtInKind !== undefined && builtInKind.length > 0) {
    return builtInKind;
  }
  const breakItKind = check.result?.details?.break_it_kind;
  if (typeof breakItKind === "string" && breakItKind.trim().length > 0) {
    return breakItKind.trim();
  }
  const idMatch = RENDER_BREAK_IT_ID_SUBKIND_RE.exec(check.id);
  if (idMatch?.[1] !== undefined) {
    return idMatch[1];
  }
  return undefined;
}

function createsRenderSupersedeCycle(
  newerId: string,
  olderId: string,
  checks: Readonly<Record<string, Check>>,
): boolean {
  const visited = new Set<string>([newerId]);
  let cursor: string | undefined = olderId;
  while (cursor !== undefined) {
    if (visited.has(cursor)) return true;
    visited.add(cursor);
    const current: Check | undefined = Object.hasOwn(checks, cursor) ? checks[cursor] : undefined;
    cursor = current?.supersedesCheckId;
  }
  return false;
}

/**
 * Canonical transitive superseding derivation for a single claim.
 * Shared by evaluator.ts (with on-disk checkFreshness and corrupt-placeholder guard) and
 * draft-renderer.ts wording-basis helpers so every surface excludes the exact same superseded set.
 * Supports multi-hop retry chains (e.g., stale chk1 <- failed chk2 <- passing chk3 supersedes both
 * chk2 and chk1, while stale chk1 <- failed chk2 alone keeps chk1 active).
 */
export function computeClaimSupersededCheckIds(
  claim: Pick<Claim, "evidence"> & { id?: string },
  checks: Readonly<Record<string, Check>>,
  checkFreshness?: Readonly<Record<string, CheckFreshness>>,
  isCorruptCheck?: (check: Check | undefined) => boolean,
): Set<string> {
  const superseded = new Set<string>();
  const linkByCheckId = new Map<string, ClaimEvidenceLink>();
  for (const link of claim.evidence) {
    linkByCheckId.set(link.checkId, link);
  }

  const isCoreRole = (role: CheckRole): boolean => role === "primary" || role === "replication";
  const rolesCompatible = (a: CheckRole, b: CheckRole): boolean =>
    a === b || (isCoreRole(a) && isCoreRole(b));

  const isCheckHealthyOrPreviouslySucceeded = (check: Check): boolean => {
    if (isCorruptCheck?.(check) === true) return false;
    if (check.verdict === "failed") return false;
    if (check.sourceRemovedFiles !== undefined && check.sourceRemovedFiles.length > 0) return false;
    const freshness =
      checkFreshness !== undefined && Object.hasOwn(checkFreshness, check.id)
        ? checkFreshness[check.id]
        : undefined;
    const isStale = freshness ? freshness.isStale : check.verdict === "stale";
    if (!isStale) return true;
    // SF Stale replacement: if a replacement check previously succeeded and later became stale
    // (e.g. source edited on disk), keep the older failed/stale attempt superseded so this stale
    // replacement stays the active check needing rerun rather than resurrecting old failed attempts.
    if (check.kind === "data") {
      return (
        check.lastRun !== undefined &&
        check.lastRun.exitCode === 0 &&
        check.result !== undefined &&
        check.result.verdict !== "failed"
      );
    }
    return check.passage !== undefined;
  };

  const isValidSupersedeStep = (
    childLink: ClaimEvidenceLink,
    child: Check,
    parentLink: ClaimEvidenceLink,
    parent: Check,
  ): boolean => {
    if (createsRenderSupersedeCycle(child.id, parent.id, checks)) return false;
    if (!rolesCompatible(childLink.role, parentLink.role)) return false;
    if (child.kind !== parent.kind) return false;
    if ((child.targetCheckId ?? undefined) !== (parent.targetCheckId ?? undefined)) return false;

    const childBreakItSubkind = getRenderCheckBreakItSubkind(child);
    const parentOwnBreakItSubkind = getRenderCheckBreakItSubkind(parent);
    const parentMetaBreakItSubkind =
      parent.supersedesMeta?.kind !== undefined && RENDER_BREAK_IT_SUBKINDS.has(parent.supersedesMeta.kind.trim())
        ? parent.supersedesMeta.kind.trim()
        : undefined;
    const parentBreakItSubkind = parentOwnBreakItSubkind ?? parentMetaBreakItSubkind;

    if (child.supersedesMeta !== undefined) {
      if (claim.id !== undefined) {
        const matchesClaim =
          child.supersedesMeta.claimIds !== undefined
            ? child.supersedesMeta.claimIds.includes(claim.id)
            : child.supersedesMeta.claimId === claim.id ||
              (child.supersedesMeta.claimRoles !== undefined &&
                Object.hasOwn(child.supersedesMeta.claimRoles, claim.id));
        if (!matchesClaim) return false;
      }
      const expectedRole =
        claim.id !== undefined &&
        child.supersedesMeta.claimRoles !== undefined &&
        Object.hasOwn(child.supersedesMeta.claimRoles, claim.id)
          ? child.supersedesMeta.claimRoles[claim.id]!
          : child.supersedesMeta.role;
      if (!rolesCompatible(expectedRole, parentLink.role)) return false;
      if (child.supersedesMeta.kind !== undefined) {
        const claimedKind = child.supersedesMeta.kind.trim();
        if (
          RENDER_BREAK_IT_SUBKINDS.has(claimedKind) &&
          childBreakItSubkind !== undefined &&
          childBreakItSubkind !== claimedKind
        ) {
          return false;
        }
        if (
          parentBreakItSubkind !== undefined &&
          parentBreakItSubkind !== claimedKind &&
          parent.kind !== claimedKind
        ) {
          return false;
        }
      }
    }

    if (childBreakItSubkind !== undefined || parentBreakItSubkind !== undefined) {
      if (childBreakItSubkind !== parentBreakItSubkind) return false;
    }

    const olderFreshness =
      checkFreshness !== undefined && Object.hasOwn(checkFreshness, parent.id)
        ? checkFreshness[parent.id]
        : undefined;
    const olderIsStale = olderFreshness ? olderFreshness.isStale : parent.verdict === "stale";
    const olderIsFailed = parent.verdict === "failed";
    const olderIsSourceRemoved = parent.sourceRemovedFiles !== undefined && parent.sourceRemovedFiles.length > 0;
    if (!olderIsStale && !olderIsFailed && !olderIsSourceRemoved) return false;
    return true;
  };

  for (const newerLink of claim.evidence) {
    const newer = Object.hasOwn(checks, newerLink.checkId) ? checks[newerLink.checkId] : undefined;
    if (!newer || !isCheckHealthyOrPreviouslySucceeded(newer)) continue;
    if (!newer.supersedesCheckId || newer.supersedesCheckId === newer.id) continue;

    // Only a healthy (non-failed, non-stale) check can supersede older failed/stale attempts.
    // Walk the full transitive supersedesCheckId chain backwards from the healthy check.
    const visited = new Set<string>([newer.id]);
    const newlySuperseded = new Set<string>();
    let cursorLink = newerLink;
    let cursorCheck = newer;

    while (cursorCheck.supersedesCheckId !== undefined) {
      const targetOldId = cursorCheck.supersedesCheckId;
      if (visited.has(targetOldId)) break;
      const olderLink = linkByCheckId.get(targetOldId);
      const older = Object.hasOwn(checks, targetOldId) ? checks[targetOldId] : undefined;
      if (!olderLink || !older) break;
      if (!isValidSupersedeStep(cursorLink, cursorCheck, olderLink, older)) {
        break;
      }
      superseded.add(older.id);
      newlySuperseded.add(older.id);
      visited.add(older.id);
      cursorLink = olderLink;
      cursorCheck = older;
    }

    // Also supersede any failed retry descendants that targeted a check superseded by this healthy
    // replacement (e.g. stale A <- failed B <- failed C resolved by healthy D targeting A).
    if (newlySuperseded.size > 0) {
      let expanded = true;
      while (expanded) {
        expanded = false;
        for (const candidateLink of claim.evidence) {
          if (superseded.has(candidateLink.checkId) || candidateLink.checkId === newer.id) continue;
          const candidate = Object.hasOwn(checks, candidateLink.checkId) ? checks[candidateLink.checkId] : undefined;
          if (!candidate || candidate.verdict !== "failed") continue;
          const targetId = candidate.supersedesCheckId;
          if (targetId === undefined || !newlySuperseded.has(targetId)) continue;
          const targetLink = linkByCheckId.get(targetId);
          const targetCheck = Object.hasOwn(checks, targetId) ? checks[targetId] : undefined;
          if (!targetLink || !targetCheck) continue;
          if (!isValidSupersedeStep(candidateLink, candidate, targetLink, targetCheck)) continue;
          superseded.add(candidate.id);
          newlySuperseded.add(candidate.id);
          expanded = true;
        }
      }
    }
  }

  return superseded;
}

/**
 * Builds the canonical serialized basis for confirming edited claim wording against exact current evidence.
 */
export function buildClaimWordingBasisInput(
  claim: Pick<Claim, "text" | "evidence"> & { id?: string },
  checks: Readonly<Record<string, Check>>,
  supersededCheckIds?: ReadonlySet<string> | readonly string[],
  checkFreshness?: Readonly<Record<string, CheckFreshness>>,
): string {
  const superseded: ReadonlySet<string> =
    supersededCheckIds === undefined
      ? computeClaimSupersededCheckIds(claim, checks, checkFreshness)
      : supersededCheckIds instanceof Set
        ? supersededCheckIds
        : new Set(supersededCheckIds);
  const evidenceParts = claim.evidence
    .filter((link) => !superseded.has(link.checkId))
    .map((link) => {
      const check = Object.hasOwn(checks, link.checkId) ? checks[link.checkId] : undefined;
      const sortedInputHashes = check?.lastRun?.inputHashes
        ? Object.entries(check.lastRun.inputHashes).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        : [];
      return JSON.stringify({
        checkId: link.checkId,
        role: link.role,
        direction: link.direction ?? null,
        predicts: link.predicts ?? null,
        verdict: check?.verdict ?? null,
        scriptHash: check?.lastRun?.scriptHash ?? null,
        paramsHash: check?.lastRun?.paramsHash ?? null,
        resultHash: check?.lastRun?.resultHash ?? null,
        inputHashes: sortedInputHashes,
        passageSourceHash: check?.passage?.sourceHash ?? null,
        passagePage: check?.passage?.page ?? null,
      });
    })
    .sort();
  return JSON.stringify({
    text: claim.text,
    evidence: evidenceParts,
  });
}

export function computeClaimWordingBasis(
  claim: Pick<Claim, "text" | "evidence"> & { id?: string },
  checks: Readonly<Record<string, Check>>,
  supersededCheckIds?: ReadonlySet<string> | readonly string[],
  checkFreshness?: Readonly<Record<string, CheckFreshness>>,
): string {
  return `${WORDING_CONFIRMED_BASIS_PREFIX}${sha256HexBrowser(buildClaimWordingBasisInput(claim, checks, supersededCheckIds, checkFreshness)).slice(0, 24)}`;
}

/**
 * Builds the canonical serialized basis string for a Question's answer freshness fingerprint.
 * Shared by store.ts (Node sha256Text) and draft-renderer.ts (browser-safe SHA-256).
 */
export function buildQuestionAnswerBasisInput(evaluated: EvaluatedProject, questionId: string): string {
  const questions = getRenderQuestions(evaluated.project);
  const primaryQuestionId = questions[0]?.id ?? "q-1";
  const entries: string[] = [];
  for (const ev of evaluated.claims) {
    if (ev.claim.retiredAt !== undefined) continue;
    const qIds = getRenderClaimQuestionIds(ev.claim, primaryQuestionId);
    if (!qIds.includes(questionId)) continue;
    const superseded = new Set(ev.supersededCheckIds ?? []);
    const evidenceParts = ev.claim.evidence
      .filter((link) => !superseded.has(link.checkId))
      .map((link) => {
        const check = Object.hasOwn(evaluated.project.checks, link.checkId)
          ? evaluated.project.checks[link.checkId]
          : undefined;
        const sortedInputHashes = check?.lastRun?.inputHashes
          ? Object.entries(check.lastRun.inputHashes).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          : [];
        const isStale =
          Object.hasOwn(evaluated.checkFreshness, link.checkId) &&
          evaluated.checkFreshness[link.checkId]?.isStale === true;
        return JSON.stringify({
          checkId: link.checkId,
          role: link.role,
          direction: link.direction ?? null,
          predicts: link.predicts ?? null,
          verdict: check?.verdict ?? null,
          isStale,
          resultHash: check?.lastRun?.resultHash ?? null,
          paramsHash: check?.lastRun?.paramsHash ?? null,
          inputHashes: sortedInputHashes,
          passageSourceHash: check?.passage?.sourceHash ?? null,
        });
      })
      .sort();
    entries.push(
      JSON.stringify({
        claimId: ev.claim.id,
        text: ev.claim.text,
        primaryStatus: ev.primaryStatus,
        evidence: evidenceParts,
      }),
    );
  }
  entries.sort();
  return entries.join("\n");
}

export function computeQuestionAnswerBasisBrowser(evaluated: EvaluatedProject, questionId: string): string {
  return `${QUESTION_ANSWER_BASIS_PREFIX}${sha256HexBrowser(buildQuestionAnswerBasisInput(evaluated, questionId)).slice(0, 16)}`;
}

export function isQuestionAnswerBasisStale(evaluated: EvaluatedProject, question: ProjectQuestion): boolean {
  if (question.answerSummary === undefined || question.answerSummary.trim().length === 0) {
    return false;
  }
  if (question.answerStaleReason !== undefined) {
    return true;
  }
  const basis = question.answerBasis?.trim();
  if (basis === undefined || basis.length === 0) {
    return false;
  }
  if (basis.startsWith("refined:")) {
    return true;
  }
  if (!basis.startsWith(QUESTION_ANSWER_BASIS_PREFIX)) {
    // Legacy unprefixed answerBasis values predate the v2: schema; do not flash false warnings.
    return false;
  }
  return computeQuestionAnswerBasisBrowser(evaluated, question.id) !== basis;
}

const STALE_ANSWER_MARKDOWN_NOTE = "*(Answer may be out of date — rerun synthesis to refresh)*";
const STALE_ANSWER_HTML_NOTE =
  '<div class="answer-stale-note"><em>(Answer may be out of date — rerun synthesis to refresh)</em></div>';

function renderOverviewMarkdownLines(resolvedOverview: string): string[] {
  const rawLines = resolvedOverview
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (rawLines.length <= 1) {
    return [sanitizeMarkdownInline(resolvedOverview)];
  }
  return rawLines.map((line) => {
    const bulletMatch = /^[-*•]\s+(.+)$/.exec(line);
    if (bulletMatch) {
      return `- ${sanitizeMarkdownInline(bulletMatch[1]!)}`;
    }
    return sanitizeMarkdownInline(line);
  });
}

function renderOverviewHtmlBody(resolvedOverview: string): string {
  const rawLines = resolvedOverview
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const bullets: string[] = [];
  const leads: string[] = [];
  for (const line of rawLines) {
    const bulletMatch = /^[-*•]\s+(.+)$/.exec(line);
    if (bulletMatch) {
      bullets.push(bulletMatch[1]!);
    } else {
      leads.push(line);
    }
  }
  if (bullets.length === 0) {
    return ` ${escapeHtml(resolvedOverview)}`;
  }
  const leadHtml = leads.length > 0 ? ` ${escapeHtml(leads.join(" "))}` : "";
  const listHtml = `<ul class="guidance-list">${bullets.map((b) => `<li>${escapeHtml(b)}</li>`).join("")}</ul>`;
  return `${leadHtml}${listHtml}`;
}
function escapeMarkdownHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function sanitizeMarkdownInline(value: string): string {
  const singleLine = value.replace(/\r\n|\r|\n/g, " ").trim();
  const htmlSafe = escapeMarkdownHtml(singleLine)
    .replaceAll("```", "\\`\\`\\`")
    .replaceAll("~~~", "\\~\\~\\~");
  return htmlSafe
    .replace(/^([#*+\-`~])/, "\\$1")
    .replace(/^(\d+)([.)])(?=\s|$)/, "$1\\$2");
}

function formatMarkdownCodeSpan(value: string): string {
  const singleLine = value.replace(/\r\n|\r|\n/g, " ");
  let maxRun = 0;
  for (const match of singleLine.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  const fence = "`".repeat(maxRun + 1);
  const needsPad = singleLine.startsWith("`") || singleLine.endsWith("`");
  return needsPad ? `${fence} ${singleLine} ${fence}` : `${fence}${singleLine}${fence}`;
}

function escapeMarkdownCell(value: string): string {
  return escapeMarkdownHtml(value.replace(/\r\n|\r|\n/g, " ").trim()).replaceAll("|", "\\|");
}

function formatAuthor(author: AuthorStamp): string {
  if (author.actor === "scientist") return "scientist";
  const parts: string[] = [author.agentProgram ?? "agent"];
  if (author.model) parts.push(author.model);
  return parts.join(" / ");
}

interface OrthogonalWarning {
  label: string;
  tone: "warn" | "danger" | "ok" | "neutral";
}

function collectOrthogonalWarnings(claim: EvaluatedClaim): OrthogonalWarning[] {
  const warnings: OrthogonalWarning[] = [];
  if (claim.predicates.T && claim.primaryStatus !== "stale") {
    warnings.push({ label: "needs rerun", tone: "warn" });
  }
  if (claim.predicates.F && claim.primaryStatus !== "fragile") {
    warnings.push({ label: "fragile", tone: "warn" });
  }
  if (claim.hasUnknownIndependence) {
    warnings.push({ label: "independence unknown", tone: "warn" });
  }
  if ((claim.refinedSupportBlockedCheckIds?.length ?? 0) > 0) {
    warnings.push({ label: "needs disjoint data", tone: "warn" });
  }
  if (claim.controlPassed === true) {
    warnings.push({ label: "control passed", tone: "ok" });
  } else if (claim.controlPassed === false) {
    warnings.push({ label: "control failed", tone: "danger" });
  }
  if (claim.isCompeting) {
    warnings.push({ label: "competing", tone: "neutral" });
  }
  if (claim.claim.needsData !== undefined && claim.claim.needsData.trim() !== "") {
    warnings.push({ label: "needs data", tone: "warn" });
  }
  return warnings;
}

type ClaimSection =
  | { kind: "single"; claim: EvaluatedClaim }
  | { kind: "competing-group"; groupId: string; claims: EvaluatedClaim[] };

function groupClaimsForDisplay(claims: readonly EvaluatedClaim[]): ClaimSection[] {
  const byGroup = new Map<string, EvaluatedClaim[]>();
  for (const evaluated of claims) {
    const groupId = evaluated.claim.competingGroupId?.trim();
    if (!groupId) continue;
    const list = byGroup.get(groupId);
    if (list) {
      list.push(evaluated);
    } else {
      byGroup.set(groupId, [evaluated]);
    }
  }

  const sections: ClaimSection[] = [];
  const emittedGroups = new Set<string>();
  for (const evaluated of claims) {
    const groupId = evaluated.claim.competingGroupId?.trim();
    if (groupId) {
      const members = byGroup.get(groupId);
      if (members && members.length >= 2) {
        if (!emittedGroups.has(groupId)) {
          emittedGroups.add(groupId);
          sections.push({ kind: "competing-group", groupId, claims: members });
        }
        continue;
      }
    }
    sections.push({ kind: "single", claim: evaluated });
  }
  return sections;
}

/**
 * Converts a supplied figure (raw SVG or safe base64 image data URI) into a safe
 * data URI suitable for `<img src="...">` so embedded SVGs can never execute scripts.
 */
function toSafeImageDataUri(rawFigure: string | undefined): string | null {
  if (!rawFigure) return null;
  const trimmed = rawFigure.trim();
  if (trimmed.length === 0) return null;
  if (SAFE_IMAGE_DATA_URI.test(trimmed)) {
    return trimmed.replace(/\s+/g, "");
  }
  if (/^(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(trimmed)) {
    const encoded = encodeUtf8Base64(trimmed);
    return `data:image/svg+xml;base64,${encoded}`;
  }
  return null;
}

function renderClaimMarkdownBlock(
  evaluated: EvaluatedClaim,
  checks: Readonly<Record<string, Check>>,
  checkFreshness: Readonly<Record<string, CheckFreshness>>,
  headingPrefix: string,
  allClaims?: readonly Claim[],
): string[] {
  const lines: string[] = [];
  const plainStatus = formatPlainOutcomeLabel(evaluated, checks, checkFreshness);
  const warnings = collectOrthogonalWarnings(evaluated).map((w) => w.label);
  const badgeParts = [`[${plainStatus}]`, `K=${evaluated.predicates.K}`, ...warnings.map((w) => `[${w}]`)];
  lines.push(`${headingPrefix} ${sanitizeMarkdownInline(evaluated.claim.id)} — ${badgeParts.join(" ")}`);
  lines.push("");
  lines.push(sanitizeMarkdownInline(formatClaimProsePlain(evaluated, checks, checkFreshness)));
  lines.push("");

  const whySentence = formatClaimWhySentence(evaluated, checks, checkFreshness, allClaims);
  lines.push(`- **Summary status:** ${sanitizeMarkdownInline(plainStatus)} — ${sanitizeMarkdownInline(whySentence)}`);

  const effectiveNeedsData = getEffectiveNeedsData(evaluated, checks);
  if (effectiveNeedsData !== undefined) {
    lines.push(
      `- **Needs data:** ${sanitizeMarkdownInline(resolveTextWithLiveValues(effectiveNeedsData, checks, { checkFreshness }))}`,
    );
  }
  if (evaluated.claim.retiredAt !== undefined) {
    const retiredKind = classifyRetiredKind(evaluated.claim, evaluated.predicates);
    const retiredLabel = formatRetiredKindLabel(retiredKind);
    const retiredReason = evaluated.claim.retiredReason?.trim();
    const resolvedReason =
      retiredReason && retiredReason !== ""
        ? resolveTextWithLiveValues(retiredReason, checks, { checkFreshness })
        : retiredKind === "contradicted"
          ? "Rejected during analysis."
          : `${retiredLabel}.`;
    lines.push(`- **${retiredLabel}:** ${sanitizeMarkdownInline(resolvedReason)}`);
  }
  if (evaluated.claim.explainsClaimId !== undefined) {
    lines.push(`- **Explains:** ${formatMarkdownCodeSpan(evaluated.claim.explainsClaimId)}`);
  }
  if (evaluated.claim.mechanismColumn !== undefined) {
    lines.push(`- **Mechanism column:** ${formatMarkdownCodeSpan(evaluated.claim.mechanismColumn)}`);
  }
  if (evaluated.brokenValueRefs.length > 0) {
    lines.push(
      `- **Broken live values:** ${evaluated.brokenValueRefs.map((ref) => formatMarkdownCodeSpan(formatValueRefPlain(ref))).join(", ")}`,
    );
  }
  if (evaluated.staleReasons.length > 0) {
    lines.push(
      `- **Stale warnings:** ${evaluated.staleReasons
        .map((reason) => sanitizeMarkdownInline(resolveTextWithLiveValues(reason, checks, { checkFreshness })))
        .join("; ")}`,
    );
  }
  if (evaluated.breakItSummaries.length > 0) {
    for (const summary of evaluated.breakItSummaries) {
      lines.push(
        `- **Break-It:** ${sanitizeMarkdownInline(resolveTextWithLiveValues(summary, checks, { checkFreshness }))}`,
      );
    }
  }
  if (evaluated.claim.refinedFrom !== undefined) {
    lines.push(`- **Refined from:** ${formatMarkdownCodeSpan(evaluated.claim.refinedFrom)}`);
  }
  if ((evaluated.refinedSupportBlockedCheckIds?.length ?? 0) > 0) {
    lines.push(
      `- **Refined support requires disjoint data:** ${evaluated.refinedSupportBlockedCheckIds!.map(formatMarkdownCodeSpan).join(", ")} overlap parent claim evidence`,
    );
  }
  if (evaluated.rejectedOnEarlierWording === true) {
    lines.push("- **Wording note:** Rejected verdict came from checks run against earlier claim wording.");
  }
  if (evaluated.claim.evidence.length > 0) {
    const links = evaluated.claim.evidence.map((link) => {
      const dir = link.direction === "opposite" ? ", opposite" : "";
      const pred =
        link.predicts !== undefined
          ? `, exploratory prediction: predicts ${sanitizeMarkdownInline(link.predicts.metric)} in [${link.predicts.low ?? "-Inf"}, ${link.predicts.high ?? "+Inf"}]`
          : "";
      return `${formatMarkdownCodeSpan(link.checkId)} (${sanitizeMarkdownInline(link.role)}${dir}${pred})`;
    });
    lines.push(`- **Linked checks:** ${links.join(", ")}`);
  }
  lines.push("");
  return lines;
}

function renderTrackedChangeMarkdown(
  change: TrackedChange,
  claimsById: ReadonlyMap<string, EvaluatedClaim>,
  checks: Readonly<Record<string, Check>>,
  checkFreshness: Readonly<Record<string, CheckFreshness>>,
): string {
  const existing = claimsById.get(change.claimId);
  const resolvedProposedText =
    change.proposedText !== undefined
      ? stripClaimProsePrefix(resolveTextWithLiveValues(change.proposedText, checks, { checkFreshness }))
      : undefined;
  const resolvedReason = resolveTextWithLiveValues(change.reason, checks, { checkFreshness });
  const parts: string[] = [
    `- **${formatMarkdownCodeSpan(change.id)} (${sanitizeMarkdownInline(change.kind)})** on ${formatMarkdownCodeSpan(change.claimId)} by ${sanitizeMarkdownInline(formatAuthor(change.authoredBy))} — ${sanitizeMarkdownInline(resolvedReason)}`,
  ];
  switch (change.kind) {
    case "add-claim":
      if (resolvedProposedText !== undefined) {
        parts.push(`  - Proposed: ${sanitizeMarkdownInline(resolvedProposedText)}`);
      }
      break;
    case "reword-claim":
      if (existing) {
        parts.push(`  - Current: ${sanitizeMarkdownInline(formatClaimProsePlain(existing, checks, checkFreshness))}`);
      }
      if (resolvedProposedText !== undefined) {
        parts.push(`  - Proposed: ${sanitizeMarkdownInline(resolvedProposedText)}`);
      }
      break;
    case "retire-claim":
      if (existing) {
        parts.push(`  - Current: ${sanitizeMarkdownInline(formatClaimProsePlain(existing, checks, checkFreshness))}`);
      }
      parts.push(`  - Action: Retire claim ${formatMarkdownCodeSpan(change.claimId)}`);
      break;
    case "remove-evidence":
      parts.push(
        `  - Action: Remove evidence check ${formatMarkdownCodeSpan(change.targetCheckId ?? "")} from claim ${formatMarkdownCodeSpan(change.claimId)}`,
      );
      break;
    case "reclassify-evidence":
      parts.push(
        `  - Action: Reclassify check ${formatMarkdownCodeSpan(change.targetCheckId ?? "")} on claim ${formatMarkdownCodeSpan(change.claimId)} to role ${formatMarkdownCodeSpan(change.proposedRole ?? "")}`,
      );
      break;
  }
  if (change.status === "rejected") {
    const isFullAuto = change.resolvedBy === "full-auto";
    const note = change.resolutionNote?.trim();
    if (note !== undefined && note !== "") {
      const noteLabel = isFullAuto ? "Automatic policy note" : "Scientist rejection note";
      parts.push(
        `  - ${noteLabel}: ${sanitizeMarkdownInline(resolveTextWithLiveValues(note, checks, { checkFreshness }))}`,
      );
    } else {
      parts.push(
        isFullAuto
          ? "  - Rejected automatically (do not re-propose without new evidence)."
          : "  - Rejected by scientist (do not re-propose without new evidence).",
      );
    }
  }
  return parts.join("\n");
}

export function hasOpenDirectionBrief(project: DraftProject): boolean {
  const brief = project.directionBrief;
  if (!brief || brief.status !== "awaiting-user" || brief.questions.length === 0) return false;
  return !project.claims.some((c) => c.retiredAt === undefined);
}

export function renderDraftMarkdown(evaluated: EvaluatedProject): string {
  const { project, claims, checkFreshness, pendingChanges, evaluatedAt } = evaluated;
  const activeClaims = claims.filter((item) => item.claim.retiredAt === undefined);
  const retiredClaims = claims.filter((item) => item.claim.retiredAt !== undefined);
  const ruledOutClaims = retiredClaims.filter(
    (item) => classifyRetiredKind(item.claim, item.predicates) === "contradicted",
  );
  const dismissedClaims = retiredClaims.filter(
    (item) => classifyRetiredKind(item.claim, item.predicates) !== "contradicted",
  );
  const rejectedChanges = project.trackedChanges.filter((change) => change.status === "rejected");
  const guidanceItems = project.guidance ?? [];
  const resolveInline = (raw: string): string =>
    resolveTextWithLiveValues(raw, project.checks, { checkFreshness });
  const resolvedTitle = resolveInline(project.title);
  const resolvedQuestion = resolveInline(project.question);
  const resolvedOverview =
    project.overviewSummary !== undefined && project.overviewSummary.trim().length > 0
      ? resolveInline(project.overviewSummary.trim())
      : undefined;
  const resolvedSuggestedQuestions = (project.suggestedQuestions ?? [])
    .map((q) => resolveInline(q.trim()).trim())
    .filter((q) => q.length > 0);
  const lines: string[] = [];

  const retiredSummaryParts: string[] = [];
  if (ruledOutClaims.length > 0) retiredSummaryParts.push(`${ruledOutClaims.length} rejected`);
  if (dismissedClaims.length > 0) retiredSummaryParts.push(`${dismissedClaims.length} dismissed/removed`);
  const retiredSummarySuffix = retiredSummaryParts.length > 0 ? ` (${retiredSummaryParts.join(", ")})` : "";

  lines.push(`# ${sanitizeMarkdownInline(resolvedTitle)}`);
  lines.push("");
  lines.push(
    `_Evaluated: ${sanitizeMarkdownInline(evaluatedAt)} | Claims: ${activeClaims.length}${retiredSummarySuffix} | Checks: ${Object.keys(project.checks).length} | Pending changes: ${pendingChanges.length}_`,
  );
  lines.push("");

  const renderQuestions = getRenderQuestions(project);
  const isMultiQuestion = renderQuestions.length >= 2;
  const primaryQuestionId = renderQuestions[0]?.id ?? "q-1";

  if (isMultiQuestion) {
    lines.push("## Questions");
    lines.push("");
    for (let qi = 0; qi < renderQuestions.length; qi += 1) {
      const q = renderQuestions[qi]!;
      const label = `Q${qi + 1}`;
      lines.push(`### ${label}: ${sanitizeMarkdownInline(resolveInline(q.text))}`);
      lines.push("");
      if (q.answerSummary !== undefined && q.answerSummary.trim().length > 0) {
        const resolvedQAnswer = formatAnswerProsePlain(q.answerSummary.trim(), project.checks, checkFreshness);
        lines.push(`**Answer:** ${sanitizeMarkdownInline(resolvedQAnswer)}`);
        if (isQuestionAnswerBasisStale(evaluated, q)) {
          lines.push("");
          lines.push(STALE_ANSWER_MARKDOWN_NOTE);
        }
        lines.push("");
      }
    }
  } else {
    lines.push("## Question");
    lines.push("");
    lines.push(sanitizeMarkdownInline(resolvedQuestion));
    lines.push("");

    if (project.answerSummary !== undefined && project.answerSummary.trim().length > 0) {
      const resolvedAnswer = formatAnswerProsePlain(project.answerSummary, project.checks, checkFreshness);
      const q0 = renderQuestions[0];
      lines.push("## Answer");
      lines.push("");
      lines.push(sanitizeMarkdownInline(resolvedAnswer));
      if (q0 !== undefined && isQuestionAnswerBasisStale(evaluated, q0)) {
        lines.push("");
        lines.push(STALE_ANSWER_MARKDOWN_NOTE);
      }
      lines.push("");
    }
  }

  if (resolvedOverview !== undefined) {
    lines.push("## Source Overview");
    lines.push("");
    lines.push(...renderOverviewMarkdownLines(resolvedOverview));
    lines.push("");
  }

  if (resolvedSuggestedQuestions.length > 0) {
    lines.push("## Suggested Questions");
    lines.push("");
    for (const question of resolvedSuggestedQuestions) {
      lines.push(`- ${sanitizeMarkdownInline(question)}`);
    }
    lines.push("");
  }

  const openDirectionBrief = hasOpenDirectionBrief(project) ? project.directionBrief : undefined;
  if (openDirectionBrief !== undefined) {
    lines.push("## Research Direction");
    lines.push("");
    for (const q of openDirectionBrief.questions) {
      const promptText = sanitizeMarkdownInline(resolveInline(q.prompt.trim()));
      const optionLabels = q.options
        .map((opt) => {
          const label = sanitizeMarkdownInline(resolveInline(opt.label.trim()));
          return opt.recommended === true ? `${label} (Recommended)` : label;
        })
        .join("; ");
      lines.push(`- ${promptText}${optionLabels.length > 0 ? ` — ${optionLabels}` : ""}`);
    }
    lines.push("");
  }

  if (guidanceItems.length > 0) {
    lines.push("## Scientist Guidance");
    lines.push("");
    for (const item of guidanceItems) {
      const claimTag = item.claimId !== undefined ? ` (claim ${formatMarkdownCodeSpan(item.claimId)})` : "";
      lines.push(
        `- ${sanitizeMarkdownInline(resolveTextWithLiveValues(item.text, project.checks, { checkFreshness }))}${claimTag}`,
      );
    }
    lines.push("");
  }

  if (project.scopeNotes.trim().length > 0) {
    lines.push("## Scope Notes");
    lines.push("");
    lines.push(
      sanitizeMarkdownInline(resolveTextWithLiveValues(project.scopeNotes, project.checks, { checkFreshness })),
    );
    lines.push("");
  }

  lines.push("## Claims");
  lines.push("");
  if (activeClaims.length === 0) {
    lines.push("_No claims recorded yet._");
    lines.push("");
  } else if (isMultiQuestion) {
    const questionIndexById = new Map(renderQuestions.map((q, idx) => [q.id, idx]));
    const primaryByQ = new Map<string, EvaluatedClaim[]>();
    const crossRefsByQ = new Map<string, Array<{ claim: EvaluatedClaim; fromLabel: string }>>();
    for (const q of renderQuestions) {
      primaryByQ.set(q.id, []);
      crossRefsByQ.set(q.id, []);
    }
    for (const item of activeClaims) {
      const qIds = getRenderClaimQuestionIds(item.claim, primaryQuestionId).filter((id) =>
        questionIndexById.has(id),
      );
      const effectiveIds = qIds.length > 0 ? qIds : [primaryQuestionId];
      const primaryId = effectiveIds[0]!;
      const primaryIdx = questionIndexById.get(primaryId) ?? 0;
      primaryByQ.get(primaryId)!.push(item);
      for (const secondaryId of effectiveIds.slice(1)) {
        crossRefsByQ.get(secondaryId)!.push({ claim: item, fromLabel: `Q${primaryIdx + 1}` });
      }
    }
    for (let qi = 0; qi < renderQuestions.length; qi += 1) {
      const q = renderQuestions[qi]!;
      const qPrimary = primaryByQ.get(q.id) ?? [];
      const qCross = crossRefsByQ.get(q.id) ?? [];
      lines.push(`### Q${qi + 1}: ${sanitizeMarkdownInline(resolveInline(q.text))}`);
      lines.push("");
      if (qPrimary.length === 0 && qCross.length === 0) {
        lines.push("_No claims linked to this question yet._");
        lines.push("");
        continue;
      }
      const sections = groupClaimsForDisplay(qPrimary);
      for (const section of sections) {
        if (section.kind === "competing-group") {
          lines.push(`#### Competing Claims (${formatMarkdownCodeSpan(section.groupId)})`);
          lines.push("");
          for (const member of section.claims) {
            lines.push(...renderClaimMarkdownBlock(member, project.checks, checkFreshness, "#####", project.claims));
          }
        } else {
          lines.push(...renderClaimMarkdownBlock(section.claim, project.checks, checkFreshness, "####", project.claims));
        }
      }
      if (qCross.length > 0) {
        lines.push("#### Cross-linked findings");
        lines.push("");
        for (const ref of qCross) {
          const prose = truncatePlainText(formatClaimProsePlain(ref.claim, project.checks, checkFreshness), 120);
          lines.push(
            `- ${formatMarkdownCodeSpan(ref.claim.claim.id)} (primary in ${ref.fromLabel}): ${sanitizeMarkdownInline(prose)}`,
          );
        }
        lines.push("");
      }
    }
  } else {
    const sections = groupClaimsForDisplay(activeClaims);
    for (const section of sections) {
      if (section.kind === "competing-group") {
        lines.push(`### Competing Claims (${formatMarkdownCodeSpan(section.groupId)})`);
        lines.push("");
        for (const member of section.claims) {
          lines.push(...renderClaimMarkdownBlock(member, project.checks, checkFreshness, "####", project.claims));
        }
      } else {
        lines.push(...renderClaimMarkdownBlock(section.claim, project.checks, checkFreshness, "###", project.claims));
      }
    }
  }

  if (ruledOutClaims.length > 0) {
    lines.push("## Rejected");
    lines.push("");
    for (const retired of ruledOutClaims) {
      lines.push(...renderClaimMarkdownBlock(retired, project.checks, checkFreshness, "###", project.claims));
    }
  }

  if (dismissedClaims.length > 0) {
    lines.push("## Dismissed & Removed");
    lines.push("");
    for (const dismissed of dismissedClaims) {
      lines.push(...renderClaimMarkdownBlock(dismissed, project.checks, checkFreshness, "###", project.claims));
    }
  }

  const claimsById = new Map(claims.map((c) => [c.claim.id, c]));

  if (pendingChanges.length > 0) {
    lines.push("## Pending Tracked Changes");
    lines.push("");
    for (const change of pendingChanges) {
      lines.push(renderTrackedChangeMarkdown(change, claimsById, project.checks, checkFreshness));
    }
    lines.push("");
  }

  if (rejectedChanges.length > 0) {
    lines.push("## Rejected Tracked Changes");
    lines.push("");
    for (const change of rejectedChanges) {
      lines.push(renderTrackedChangeMarkdown(change, claimsById, project.checks, checkFreshness));
    }
    lines.push("");
  }

  lines.push("## Evidence Checks");
  lines.push("");
  const allChecks = Object.values(project.checks).sort((a, b) => a.id.localeCompare(b.id));
  if (allChecks.length === 0) {
    lines.push("_No evidence checks attached._");
    lines.push("");
  } else {
    lines.push("| Check ID | Kind | Role | Verdict | Freshness | Summary |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const check of allChecks) {
      const freshness: CheckFreshness | undefined = Object.hasOwn(checkFreshness, check.id)
        ? checkFreshness[check.id]
        : undefined;
      const freshLabel = freshness?.isStale
        ? `STALE (${freshness.reasons.map((r) => resolveTextWithLiveValues(r, project.checks, { checkFreshness })).join("; ")})`
        : "fresh";
      const resolvedSummary = resolveTextWithLiveValues(check.summary, project.checks, { checkFreshness });
      lines.push(
        `| ${formatMarkdownCodeSpan(escapeMarkdownCell(check.id))} | ${escapeMarkdownCell(check.kind)} | ${escapeMarkdownCell(check.role)} | ${escapeMarkdownCell(check.verdict)} | ${escapeMarkdownCell(freshLabel)} | ${escapeMarkdownCell(resolvedSummary)} |`,
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}

function renderCheckDrawerItemHtml(
  check: Check | undefined,
  checkId: string,
  linkRole: string,
  direction: string | undefined,
  freshness: CheckFreshness | undefined,
  embeddedFigureUri: string | null,
  checks: Readonly<Record<string, Check>>,
  checkFreshness: Readonly<Record<string, CheckFreshness>>,
  predicts?: MetricPrediction,
): string {
  if (!check) {
    return `<div class="check-item check-missing"><strong>${escapeHtml(checkId)}</strong> — missing check record</div>`;
  }
  const resolveInline = (raw: string): string =>
    resolveTextWithLiveValues(raw, checks, { checkFreshness });
  const dirLabel = direction === "opposite" ? " · direction: opposite" : "";
  const predictsHtml =
    predicts !== undefined
      ? `<div class="check-meta">Exploratory prediction: <code>${escapeHtml(predicts.metric)}</code> in [${predicts.low ?? "-Inf"}, ${predicts.high ?? "+Inf"}] (exploratory)</div>`
      : "";
  const staleHtml = freshness?.isStale
    ? `<div class="inline-alert alert-warn">Stale: ${escapeHtml(freshness.reasons.map(resolveInline).join("; "))}</div>`
    : "";

  const metricsEntries = check.result ? Object.entries(check.result.metrics) : [];
  const metricsHtml =
    metricsEntries.length > 0
      ? `<div class="metric-chips">${metricsEntries
          .map(
            ([k, v]) =>
              `<span class="metric-chip"><span class="metric-key">${escapeHtml(k)}</span>=${escapeHtml(String(v))}</span>`,
          )
          .join("")}</div>`
      : "";

  const needsDataHtml =
    check.result?.needsData !== undefined && check.result.needsData.trim() !== ""
      ? `<div class="inline-alert alert-warn">Needs data: ${escapeHtml(resolveInline(check.result.needsData.trim()))}</div>`
      : "";

  const provenanceParts: string[] = [];
  if (check.dataUnit.cohortIds.length > 0) {
    provenanceParts.push(`cohorts: ${check.dataUnit.cohortIds.join(", ")}`);
  }
  if (check.dataUnit.unitKind) {
    const scope = check.dataUnit.studyId ? ` (${check.dataUnit.studyId})` : "";
    provenanceParts.push(`units: ${check.dataUnit.unitKind}${scope}, n=${check.dataUnit.unitIds.length}`);
  }
  if (check.declaredInputs.length > 0) {
    provenanceParts.push(`inputs: ${check.declaredInputs.join(", ")}`);
  }
  const provenanceHtml =
    provenanceParts.length > 0
      ? `<div class="check-meta">${escapeHtml(provenanceParts.join(" · "))}</div>`
      : "";

  const runHtml = check.lastRun
    ? `<div class="check-meta">Run: <code>${escapeHtml(check.lastRun.command)} ${escapeHtml(check.lastRun.args.join(" "))}</code> (${check.lastRun.durationMs} ms)</div>`
    : check.paramsPath
      ? `<div class="check-meta">Params: <code>${escapeHtml(check.paramsPath)}</code></div>`
      : "";

  const resolvedTitle = resolveInline(check.title);
  const resolvedSummary = resolveInline(check.summary);

  const passageContextHtml =
    check.passage?.surroundingContext !== undefined && check.passage.surroundingContext.trim().length > 0
      ? `<div class="passage-context"><strong>Surrounding context:</strong> ${escapeHtml(resolveInline(check.passage.surroundingContext.trim()))}</div>`
      : "";
  const passageInconclusiveHtml =
    check.passage?.inconclusiveReason !== undefined && check.passage.inconclusiveReason.trim().length > 0
      ? `<div class="inline-alert alert-warn"><strong>Inconclusive passage:</strong> ${escapeHtml(resolveInline(check.passage.inconclusiveReason.trim()))}</div>`
      : "";
  const passageHtml = check.passage
    ? `<blockquote class="passage-quote">${escapeHtml(resolveInline(check.passage.quote))}<footer>— ${escapeHtml(check.passage.sourceFile)}, p. ${check.passage.page}${check.passage.figureOrTable ? ` (${escapeHtml(check.passage.figureOrTable)})` : ""}</footer></blockquote>${passageContextHtml}${passageInconclusiveHtml}`
    : "";

  const figureHtml = embeddedFigureUri
    ? `<figure class="inline-figure"><img src="${escapeHtml(embeddedFigureUri)}" alt="${escapeHtml(resolvedTitle)}" class="figure-img"/><figcaption class="check-meta">Original exported figure</figcaption></figure>`
    : "";

  return `<div class="check-item">
    <div class="check-head">
      <span class="check-id">${escapeHtml(check.id)}</span>
      <span class="check-title">${escapeHtml(resolvedTitle)}</span>
      <span class="pill pill-neutral">${escapeHtml(linkRole)}${escapeHtml(dirLabel)}</span>
      <span class="pill pill-verdict-${escapeHtml(check.verdict)}">${escapeHtml(check.verdict)}</span>
    </div>
    <p class="check-summary">${escapeHtml(resolvedSummary)}</p>
    ${predictsHtml}
    ${staleHtml}
    ${needsDataHtml}
    ${passageHtml}
    ${metricsHtml}
    ${provenanceHtml}
    ${runHtml}
    ${figureHtml}
  </div>`;
}

function renderClaimCardHtml(
  evaluated: EvaluatedClaim,
  checks: Readonly<Record<string, Check>>,
  checkFreshness: Readonly<Record<string, CheckFreshness>>,
  figureUris: ReadonlyMap<string, string>,
  allClaims?: readonly Claim[],
): string {
  const outcomeTone = resolvePlainOutcomeTone(evaluated, checks, checkFreshness);
  const statusLabel = formatPlainOutcomeLabel(evaluated, checks, checkFreshness);
  const warnings = collectOrthogonalWarnings(evaluated);
  const whySentence = formatClaimWhySentence(evaluated, checks, checkFreshness, allClaims);
  const effectiveNeedsData = getEffectiveNeedsData(evaluated, checks);
  const resolveInline = (raw: string): string =>
    resolveTextWithLiveValues(raw, checks, { checkFreshness });

  const warningPillsHtml = warnings
    .map((w) => `<span class="pill pill-tone-${w.tone}">${escapeHtml(w.label)}</span>`)
    .join("");

  const breakItHtml =
    evaluated.breakItSummaries.length > 0
      ? `<ul class="margin-notes">${evaluated.breakItSummaries
          .map((line) => `<li><strong>Stress test:</strong> ${escapeHtml(formatBreakItLine(resolveInline(line)))}</li>`)
          .join("")}</ul>`
      : "";

  const needsDataHtml =
    effectiveNeedsData !== undefined
      ? `<div class="inline-alert alert-warn"><strong>Needs data:</strong> ${escapeHtml(resolveInline(effectiveNeedsData))}</div>`
      : "";

  const brokenHtml =
    evaluated.brokenValueRefs.length > 0
      ? `<div class="inline-alert alert-danger">Broken live values: ${evaluated.brokenValueRefs
          .map((ref) => `<code>${escapeHtml(formatValueRefPlain(ref))}</code>`)
          .join(", ")}</div>`
      : "";

  const staleHtml =
    evaluated.staleReasons.length > 0
      ? `<div class="inline-alert alert-warn">Stale evidence: ${escapeHtml(evaluated.staleReasons.map(resolveInline).join("; "))}</div>`
      : "";

  const bindingsHtml =
    evaluated.bindings.length > 0
      ? `<div class="bindings-block"><div class="drawer-label">Live value bindings</div><ul class="bindings-list">${evaluated.bindings
          .map(
            (b) =>
              `<li><code>${escapeHtml(`${b.checkId}:${b.key}`)}</code> &rarr; <strong>${escapeHtml(b.formatted)}</strong></li>`,
          )
          .join("")}</ul></div>`
      : "";

  const checksHtml =
    evaluated.claim.evidence.length > 0
      ? evaluated.claim.evidence
          .map((link) =>
            renderCheckDrawerItemHtml(
              Object.hasOwn(checks, link.checkId) ? checks[link.checkId] : undefined,
              link.checkId,
              link.role,
              link.direction,
              Object.hasOwn(checkFreshness, link.checkId) ? checkFreshness[link.checkId] : undefined,
              figureUris.get(link.checkId) ?? null,
              checks,
              checkFreshness,
              link.predicts,
            ),
          )
          .join("")
      : `<div class="check-meta">No linked evidence checks.</div>`;

  return `<article class="claim-row" data-claim-id="${escapeHtml(evaluated.claim.id)}" data-status="${escapeHtml(outcomeTone)}">
    <div class="claim-main">
      <div class="claim-id-line">
        <span class="claim-id">${escapeHtml(evaluated.claim.id)}</span>
        <span class="claim-author">authored by ${escapeHtml(formatAuthor(evaluated.claim.authoredBy))}</span>
      </div>
      <p class="claim-prose">${escapeHtml(formatClaimProsePlain(evaluated, checks, checkFreshness))}</p>
      <p class="claim-why">${escapeHtml(whySentence)}</p>
      ${needsDataHtml}
      ${brokenHtml}
      ${staleHtml}
      <details class="evidence-drawer">
        <summary>Evidence &amp; parameters (${evaluated.claim.evidence.length} check${evaluated.claim.evidence.length === 1 ? "" : "s"}, ${evaluated.bindings.length} live value${evaluated.bindings.length === 1 ? "" : "s"})</summary>
        <div class="drawer-body">
          ${bindingsHtml}
          <div class="drawer-label">Linked checks</div>
          ${checksHtml}
        </div>
      </details>
    </div>
    <aside class="claim-margin">
      <div class="status-cluster">
        <span class="pill pill-status-${escapeHtml(outcomeTone)}">${escapeHtml(statusLabel)}</span>
        <span class="pill pill-k" title="Independent disjoint supporting checks">K=${evaluated.predicates.K}</span>
        ${warningPillsHtml}
      </div>
      ${breakItHtml}
    </aside>
  </article>`;
}

function renderChangeDiffLinesHtml(
  change: TrackedChange,
  existing: EvaluatedClaim | undefined,
  checks: Readonly<Record<string, Check>>,
  checkFreshness: Readonly<Record<string, CheckFreshness>>,
): string {
  const diffLines: string[] = [];
  const resolvedProposed =
    change.proposedText !== undefined
      ? stripClaimProsePrefix(resolveTextWithLiveValues(change.proposedText, checks, { checkFreshness }))
      : undefined;
  const existingPlain =
    existing !== undefined ? formatClaimProsePlain(existing, checks, checkFreshness) : undefined;
  switch (change.kind) {
    case "add-claim":
      if (resolvedProposed !== undefined) {
        diffLines.push(
          `<div class="diff-line diff-add"><span class="diff-sign">+</span>${escapeHtml(resolvedProposed)}</div>`,
        );
      }
      break;
    case "reword-claim":
      if (existingPlain !== undefined) {
        diffLines.push(
          `<div class="diff-line diff-del"><span class="diff-sign">-</span>${escapeHtml(existingPlain)}</div>`,
        );
      }
      if (resolvedProposed !== undefined) {
        diffLines.push(
          `<div class="diff-line diff-add"><span class="diff-sign">+</span>${escapeHtml(resolvedProposed)}</div>`,
        );
      }
      break;
    case "retire-claim":
      if (existingPlain !== undefined) {
        diffLines.push(
          `<div class="diff-line diff-del"><span class="diff-sign">-</span>${escapeHtml(existingPlain)}</div>`,
        );
      }
      diffLines.push(
        `<div class="diff-line diff-del"><span class="diff-sign">-</span>Retire claim <code>${escapeHtml(change.claimId)}</code></div>`,
      );
      break;
    case "remove-evidence":
      diffLines.push(
        `<div class="diff-line diff-del"><span class="diff-sign">-</span>Remove evidence check <code>${escapeHtml(change.targetCheckId ?? "")}</code> from claim <code>${escapeHtml(change.claimId)}</code></div>`,
      );
      break;
    case "reclassify-evidence":
      diffLines.push(
        `<div class="diff-line diff-add"><span class="diff-sign">+</span>Reclassify check <code>${escapeHtml(change.targetCheckId ?? "")}</code> on claim <code>${escapeHtml(change.claimId)}</code> to role <code>${escapeHtml(change.proposedRole ?? "")}</code></div>`,
      );
      break;
  }
  return diffLines.join("\n");
}

function renderPendingChangesHtml(
  pendingChanges: readonly TrackedChange[],
  claimsById: ReadonlyMap<string, EvaluatedClaim>,
  checks: Readonly<Record<string, Check>>,
  checkFreshness: Readonly<Record<string, CheckFreshness>>,
): string {
  if (pendingChanges.length === 0) return "";
  const items = pendingChanges
    .map((change) => {
      const existing = claimsById.get(change.claimId);
      const resolvedReason = resolveTextWithLiveValues(change.reason, checks, { checkFreshness });
      return `<div class="change-card">
        <div class="change-head">
          <span class="pill pill-warn">${escapeHtml(change.kind)}</span>
          <strong>${escapeHtml(change.claimId)}</strong>
          <span class="change-meta">proposed by ${escapeHtml(formatAuthor(change.authoredBy))}</span>
        </div>
        <div class="change-reason">${escapeHtml(resolvedReason)}</div>
        ${renderChangeDiffLinesHtml(change, existing, checks, checkFreshness)}
      </div>`;
    })
    .join("");

  return `<section class="pending-banner" aria-label="Pending tracked changes">
    <div class="pending-banner-title">Pending Tracked Changes (${pendingChanges.length})</div>
    ${items}
  </section>`;
}

function renderRejectedChangesHtml(
  rejectedChanges: readonly TrackedChange[],
  claimsById: ReadonlyMap<string, EvaluatedClaim>,
  checks: Readonly<Record<string, Check>>,
  checkFreshness: Readonly<Record<string, CheckFreshness>>,
): string {
  if (rejectedChanges.length === 0) return "";
  const items = rejectedChanges
    .map((change) => {
      const existing = claimsById.get(change.claimId);
      const isFullAuto = change.resolvedBy === "full-auto";
      const note = change.resolutionNote?.trim();
      const resolvedReason = resolveTextWithLiveValues(change.reason, checks, { checkFreshness });
      const statusLabel = isFullAuto ? "Rejected automatically" : "Rejected by scientist";
      const noteLabel = isFullAuto ? "Automatic policy note" : "Scientist rejection note";
      const noteHtml =
        note !== undefined && note !== ""
          ? `<div class="change-reason"><strong>${noteLabel}:</strong> ${escapeHtml(resolveTextWithLiveValues(note, checks, { checkFreshness }))}</div>`
          : "";
      return `<div class="change-card">
        <div class="change-head">
          <span class="pill pill-tone-danger">${statusLabel}</span>
          <span class="pill pill-neutral">${escapeHtml(change.kind)}</span>
          <strong>${escapeHtml(change.claimId)}</strong>
        </div>
        <div class="change-reason">${escapeHtml(resolvedReason)}</div>
        ${noteHtml}
        ${renderChangeDiffLinesHtml(change, existing, checks, checkFreshness)}
      </div>`;
    })
    .join("");

  return `<details class="rejected-section">
    <summary>Rejected Tracked Changes (${rejectedChanges.length})</summary>
    <div class="rejected-list">${items}</div>
  </details>`;
}

function renderFiguresGalleryHtml(
  checks: readonly Check[],
  checksById: Readonly<Record<string, Check>>,
  checkFreshness: Readonly<Record<string, CheckFreshness>>,
  figureUris: ReadonlyMap<string, string>,
  figureDisplayPaths?: ReadonlyMap<string, string>,
): string {
  const figureChecks = checks.filter((c) => figureUris.has(c.id) || Boolean(c.result?.figurePath));
  if (figureChecks.length === 0) {
    return `<div class="empty-gallery">No figures have been generated or embedded for this draft yet.</div>`;
  }
  const cards = figureChecks
    .map((check) => {
      const uri = figureUris.get(check.id);
      const resolvedTitle = resolveTextWithLiveValues(check.title, checksById, { checkFreshness });
      const resolvedSummary = resolveTextWithLiveValues(check.summary, checksById, { checkFreshness });
      const displayPath = figureDisplayPaths?.get(check.id) ?? check.result?.figurePath ?? "";
      const visualHtml = uri
        ? `<img src="${escapeHtml(uri)}" alt="${escapeHtml(resolvedTitle)}" class="figure-img"/>`
        : `<div class="figure-placeholder">Figure file: <code>${escapeHtml(displayPath)}</code> (not embedded)</div>`;
      const originBadgeHtml = uri ? `<span class="pill pill-neutral">Original exported figure</span>` : "";
      const roleLabel = formatEvidenceRoleLabel(check.role);
      const rolePillHtml = roleLabel !== "" ? `<span class="pill pill-neutral">${escapeHtml(roleLabel)}</span>` : "";
      return `<figure class="gallery-card">
        <div class="gallery-visual">${visualHtml}</div>
        <figcaption class="gallery-caption">
          <div class="gallery-head">
            <span class="check-id">${escapeHtml(check.id)}</span>
            ${rolePillHtml}
            ${originBadgeHtml}
            <span class="pill pill-verdict-${escapeHtml(check.verdict)}">${escapeHtml(check.verdict)}</span>
          </div>
          <div class="gallery-title">${escapeHtml(resolvedTitle)}</div>
          <p class="gallery-summary">${escapeHtml(resolvedSummary)}</p>
        </figcaption>
      </figure>`;
    })
    .join("");
  return `<div class="gallery-grid">${cards}</div>`;
}

export function renderDraftHtml(
  evaluated: EvaluatedProject,
  options?: RenderDraftHtmlOptions,
): string {
  const { project, claims, checkFreshness, pendingChanges, evaluatedAt } = evaluated;
  const activeClaims = claims.filter((item) => item.claim.retiredAt === undefined);
  const retiredClaims = claims.filter((item) => item.claim.retiredAt !== undefined);
  const ruledOutClaims = retiredClaims.filter(
    (item) => classifyRetiredKind(item.claim, item.predicates) === "contradicted",
  );
  const dismissedClaims = retiredClaims.filter(
    (item) => classifyRetiredKind(item.claim, item.predicates) !== "contradicted",
  );
  const rejectedChanges = project.trackedChanges.filter((change) => change.status === "rejected");
  const guidanceItems = project.guidance ?? [];
  const resolveInline = (raw: string): string =>
    resolveTextWithLiveValues(raw, project.checks, { checkFreshness });

  const figureUris = new Map<string, string>();
  if (options?.embeddedFigures) {
    for (const [checkId, raw] of Object.entries(options.embeddedFigures)) {
      const safeUri = toSafeImageDataUri(raw);
      if (safeUri) {
        figureUris.set(checkId, safeUri);
      }
    }
  }

  const figureDisplayPaths = new Map<string, string>();
  if (options?.figureDisplayPaths) {
    for (const [checkId, rawPath] of Object.entries(options.figureDisplayPaths)) {
      if (typeof rawPath === "string" && rawPath.trim().length > 0) {
        figureDisplayPaths.set(checkId, rawPath);
      }
    }
  }
  const allChecks = Object.values(project.checks).sort((a, b) => a.id.localeCompare(b.id));
  const claimsById = new Map(claims.map((c) => [c.claim.id, c]));
  const renderQuestions = getRenderQuestions(project);
  const isMultiQuestion = renderQuestions.length >= 2;
  const primaryQuestionId = renderQuestions[0]?.id ?? "q-1";

  const renderSectionsHtml = (list: readonly EvaluatedClaim[]): string => {
    const listSections = groupClaimsForDisplay(list);
    return listSections
      .map((section) => {
        if (section.kind === "competing-group") {
          const membersHtml = section.claims
            .map((member) => renderClaimCardHtml(member, project.checks, checkFreshness, figureUris, project.claims))
            .join("");
          return `<section class="competing-group" data-competing-group="${escapeHtml(section.groupId)}">
            <div class="competing-header">Competing Explanations</div>
            <div class="competing-grid">${membersHtml}</div>
          </section>`;
        }
        return renderClaimCardHtml(section.claim, project.checks, checkFreshness, figureUris, project.claims);
      })
      .join("");
  };

  let claimsHtml: string;
  if (activeClaims.length === 0) {
    claimsHtml = `<p class="empty-state">No active claims recorded yet.</p>`;
  } else if (isMultiQuestion) {
    const questionIndexById = new Map(renderQuestions.map((q, idx) => [q.id, idx]));
    const primaryByQ = new Map<string, EvaluatedClaim[]>();
    const crossRefsByQ = new Map<string, Array<{ claim: EvaluatedClaim; fromLabel: string }>>();
    for (const q of renderQuestions) {
      primaryByQ.set(q.id, []);
      crossRefsByQ.set(q.id, []);
    }
    for (const item of activeClaims) {
      const qIds = getRenderClaimQuestionIds(item.claim, primaryQuestionId).filter((id) =>
        questionIndexById.has(id),
      );
      const effectiveIds = qIds.length > 0 ? qIds : [primaryQuestionId];
      const primaryId = effectiveIds[0]!;
      const primaryIdx = questionIndexById.get(primaryId) ?? 0;
      primaryByQ.get(primaryId)!.push(item);
      for (const secondaryId of effectiveIds.slice(1)) {
        crossRefsByQ.get(secondaryId)!.push({ claim: item, fromLabel: `Q${primaryIdx + 1}` });
      }
    }
    claimsHtml = renderQuestions
      .map((q, qi) => {
        const qPrimary = primaryByQ.get(q.id) ?? [];
        const qCross = crossRefsByQ.get(q.id) ?? [];
        const qAnswer =
          q.answerSummary !== undefined && q.answerSummary.trim().length > 0
            ? `<div class="answer-box"><strong>Answer:</strong> ${escapeHtml(formatAnswerProsePlain(q.answerSummary.trim(), project.checks, checkFreshness))}${isQuestionAnswerBasisStale(evaluated, q) ? STALE_ANSWER_HTML_NOTE : ""}</div>`
            : "";
        const bodyHtml =
          qPrimary.length > 0
            ? renderSectionsHtml(qPrimary)
            : qCross.length === 0
              ? `<p class="empty-state">No active claims linked to this question yet.</p>`
              : "";
        const crossHtml =
          qCross.length > 0
            ? `<div class="guidance-box"><strong>Cross-linked findings:</strong><ul class="guidance-list">${qCross
                .map((ref) => {
                  const prose = truncatePlainText(formatClaimProsePlain(ref.claim, project.checks, checkFreshness), 120);
                  return `<li><code>${escapeHtml(ref.claim.claim.id)}</code> (from ${escapeHtml(ref.fromLabel)}): ${escapeHtml(prose)}</li>`;
                })
                .join("")}</ul></div>`
            : "";
        return `<section class="question-section" data-question-id="${escapeHtml(q.id)}">
          <div class="question-box"><strong>Q${qi + 1}:</strong> ${escapeHtml(resolveInline(q.text))}</div>
          ${qAnswer}
          ${bodyHtml}
          ${crossHtml}
        </section>`;
      })
      .join("");
  } else {
    claimsHtml = renderSectionsHtml(activeClaims);
  }

  const ruledOutHtml =
    ruledOutClaims.length > 0
      ? `<details class="ruled-out-section" open>
          <summary>Rejected (${ruledOutClaims.length})</summary>
          <div class="ruled-out-list">${ruledOutClaims
            .map((member) => renderClaimCardHtml(member, project.checks, checkFreshness, figureUris, project.claims))
            .join("")}</div>
        </details>`
      : "";

  const dismissedHtml =
    dismissedClaims.length > 0
      ? `<details class="ruled-out-section dismissed-section">
          <summary>Dismissed &amp; removed (${dismissedClaims.length})</summary>
          <div class="ruled-out-list">${dismissedClaims
            .map((member) => renderClaimCardHtml(member, project.checks, checkFreshness, figureUris, project.claims))
            .join("")}</div>
        </details>`
      : "";

  const guidanceHtml =
    guidanceItems.length > 0
      ? `<div class="guidance-box"><strong>Guidance:</strong><ul class="guidance-list">${guidanceItems
          .map((item) => `<li>${escapeHtml(resolveInline(item.text))}</li>`)
          .join("")}</ul></div>`
      : "";

  const scopeHtml =
    project.scopeNotes.trim().length > 0
      ? `<div class="scope-box"><strong>Scope:</strong> ${escapeHtml(resolveInline(project.scopeNotes.trim()))}</div>`
      : "";

  const resolvedTitle = resolveInline(project.title);
  const resolvedQuestion = resolveInline(project.question);
  const resolvedAnswer =
    project.answerSummary !== undefined && project.answerSummary.trim().length > 0
      ? formatAnswerProsePlain(project.answerSummary.trim(), project.checks, checkFreshness)
      : undefined;
  const resolvedOverview =
    project.overviewSummary !== undefined && project.overviewSummary.trim().length > 0
      ? resolveInline(project.overviewSummary.trim())
      : undefined;
  const resolvedSuggestedQuestions = (project.suggestedQuestions ?? [])
    .map((q) => resolveInline(q.trim()).trim())
    .filter((q) => q.length > 0);

  const singleQ0 = renderQuestions[0];
  const headerQuestionsHtml = isMultiQuestion
    ? renderQuestions
        .map((q, qi) => {
          const qAns =
            q.answerSummary !== undefined && q.answerSummary.trim().length > 0
              ? `<div class="answer-box"><strong>A${qi + 1}:</strong> ${escapeHtml(formatAnswerProsePlain(q.answerSummary.trim(), project.checks, checkFreshness))}${isQuestionAnswerBasisStale(evaluated, q) ? STALE_ANSWER_HTML_NOTE : ""}</div>`
              : "";
          return `<div class="question-box"><strong>Q${qi + 1}:</strong> ${escapeHtml(resolveInline(q.text))}</div>${qAns}`;
        })
        .join("\n      ")
    : `<div class="question-box"><strong>Question:</strong> ${escapeHtml(resolvedQuestion)}</div>${
        resolvedAnswer !== undefined
          ? `\n      <div class="answer-box"><strong>Answer:</strong> ${escapeHtml(resolvedAnswer)}${singleQ0 !== undefined && isQuestionAnswerBasisStale(evaluated, singleQ0) ? STALE_ANSWER_HTML_NOTE : ""}</div>`
          : ""
      }`;
  const overviewHtml =
    resolvedOverview !== undefined
      ? `<div class="scope-box"><strong>Source overview:</strong>${renderOverviewHtmlBody(resolvedOverview)}</div>`
      : "";
  const openDirectionBrief = hasOpenDirectionBrief(project) ? project.directionBrief : undefined;
  const suggestedHtml =
    resolvedSuggestedQuestions.length > 0
      ? `<div class="guidance-box"><strong>Suggested questions:</strong><ul class="guidance-list">${resolvedSuggestedQuestions
          .map((q) => `<li>${escapeHtml(q)}</li>`)
          .join("")}</ul></div>`
      : openDirectionBrief !== undefined
        ? `<div class="guidance-box"><strong>Research direction:</strong><ul class="guidance-list">${openDirectionBrief.questions
            .map((q) => {
              const promptText = resolveInline(q.prompt.trim());
              const optionLabels = q.options
                .map((opt) => {
                  const label = resolveInline(opt.label.trim());
                  return opt.recommended === true ? `${label} (Recommended)` : label;
                })
                .join("; ");
              return `<li>${escapeHtml(promptText)}${optionLabels.length > 0 ? ` — ${escapeHtml(optionLabels)}` : ""}</li>`;
            })
            .join("")}</ul></div>`
        : "";

  const pendingHtml = renderPendingChangesHtml(pendingChanges, claimsById, project.checks, checkFreshness);
  const rejectedHtml = renderRejectedChangesHtml(rejectedChanges, claimsById, project.checks, checkFreshness);
  const galleryHtml = renderFiguresGalleryHtml(
    allChecks,
    project.checks,
    checkFreshness,
    figureUris,
    figureDisplayPaths.size > 0 ? figureDisplayPaths : undefined,
  );
  const figureCount = allChecks.filter((c) => figureUris.has(c.id) || Boolean(c.result?.figurePath)).length;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>Deep Dive — ${escapeHtml(resolvedTitle)}</title>
<style>
  :root {
    --bg: #FAF9F6;
    --paper: #FFFFFF;
    --ink: #1F2937;
    --muted: #6B7280;
    --border: #E5E7EB;
    --blue: #0072B2;
    --green: #009E73;
    --vermilion: #D55E00;
    --orange: #E69F00;
    --sky: #56B4E9;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 32px 20px 64px;
    background: var(--bg);
    color: var(--ink);
    font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
    line-height: 1.55;
  }
  .sheet {
    max-width: 1080px;
    margin: 0 auto;
    background: var(--paper);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 36px 40px 44px;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
  }
  header.doc-head {
    border-bottom: 1px solid var(--border);
    padding-bottom: 18px;
    margin-bottom: 22px;
  }
  h1 {
    margin: 0 0 8px;
    font-family: Georgia, "Times New Roman", serif;
    font-size: 28px;
    font-weight: 700;
    letter-spacing: -0.01em;
    color: var(--ink);
  }
  .doc-meta {
    font-size: 13px;
    color: var(--muted);
  }
  .question-box {
    margin: 16px 0 10px;
    padding: 12px 16px;
    background: #F8FAFC;
    border-left: 3px solid var(--blue);
    border-radius: 4px;
    font-size: 15px;
  }
  .answer-box {
    margin: 10px 0 10px;
    padding: 12px 16px;
    background: #F0FDF9;
    border-left: 3px solid var(--green);
    border-radius: 4px;
    font-size: 14.5px;
  }
  .answer-stale-note {
    margin-top: 4px;
    font-size: 12.5px;
    color: var(--muted);
  }
  .scope-box, .guidance-box {
    margin: 8px 0 0;
    font-size: 13.5px;
    color: var(--muted);
  }
  .guidance-list {
    margin: 4px 0 0;
    padding-left: 18px;
  }
  /* JS-free accessible tab toggle */
  .tab-radio {
    position: absolute;
    opacity: 0;
    pointer-events: none;
  }
  .tab-bar {
    display: flex;
    gap: 8px;
    border-bottom: 1px solid var(--border);
    margin: 20px 0 24px;
  }
  .tab-label {
    padding: 8px 16px;
    font-size: 14px;
    font-weight: 600;
    color: var(--muted);
    cursor: pointer;
    border-bottom: 2px solid transparent;
    margin-bottom: -1px;
  }
  #tab-draft:checked ~ .tab-bar label[for="tab-draft"],
  #tab-figures:checked ~ .tab-bar label[for="tab-figures"] {
    color: var(--blue);
    border-bottom-color: var(--blue);
  }
  .tab-panel { display: none; }
  #tab-draft:checked ~ #panel-draft { display: block; }
  #tab-figures:checked ~ #panel-figures { display: block; }

  .pending-banner {
    background: #FFFDF5;
    border: 1px solid #F3D9A4;
    border-radius: 8px;
    padding: 14px 18px;
    margin-top: 24px;
  }
  .pending-banner-title {
    font-size: 13px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: #9A5B00;
    margin-bottom: 10px;
  }
  .ruled-out-section, .rejected-section {
    margin-top: 22px;
    padding: 12px 16px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: #F9FAFB;
  }
  .ruled-out-section summary, .rejected-section summary {
    cursor: pointer;
    font-weight: 600;
    font-size: 13.5px;
    color: var(--muted);
  }
  .change-card {
    background: #FFFFFF;
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 10px 12px;
    margin-top: 8px;
  }
  .change-head {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    font-size: 13px;
  }
  .change-meta { color: var(--muted); font-size: 12px; }
  .change-reason { font-size: 13px; color: var(--ink); margin: 6px 0; }
  .diff-line {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12.5px;
    padding: 5px 8px;
    border-radius: 4px;
    margin-top: 4px;
  }
  .diff-del { background: #FEF2F2; color: #991B1B; }
  .diff-add { background: #ECFDF5; color: #065F46; }
  .diff-sign { font-weight: 700; margin-right: 6px; }

  .competing-group {
    border: 1px dashed #CBD5E1;
    border-radius: 8px;
    padding: 16px;
    margin-bottom: 20px;
    background: #FCFCFD;
  }
  .competing-header {
    font-size: 12.5px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--muted);
    margin-bottom: 12px;
  }
  .competing-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(360px, 1fr));
    gap: 16px;
  }
  .competing-grid .claim-row {
    grid-template-columns: 1fr;
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 14px 16px;
    background: var(--paper);
    margin-bottom: 0;
  }

  .claim-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 270px;
    gap: 24px;
    padding: 18px 0;
    border-bottom: 1px solid var(--border);
  }
  .claim-id-line {
    display: flex;
    gap: 10px;
    align-items: baseline;
    margin-bottom: 6px;
  }
  .claim-id {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    font-weight: 600;
    color: var(--muted);
  }
  .claim-author { font-size: 12px; color: var(--muted); }
  .claim-prose {
    margin: 0 0 6px;
    font-family: Georgia, "Times New Roman", serif;
    font-size: 17px;
    line-height: 1.6;
  }
  .claim-why {
    margin: 0 0 10px;
    font-size: 13px;
    color: var(--muted);
  }
  .claim-margin {
    border-left: 2px solid var(--border);
    padding-left: 14px;
    font-size: 12.5px;
  }
  .status-cluster {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-bottom: 8px;
  }
  .margin-notes {
    margin: 6px 0 0;
    padding-left: 16px;
    color: #374151;
  }
  .margin-notes li { margin-bottom: 4px; }

  .pill {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.03em;
    line-height: 1.5;
  }
  .pill-status-ruled-out, .pill-status-contradicted { background: #FDECEC; color: #B42318; border: 1px solid #F5C2C0; }
  .pill-status-stale { background: #FEF3C7; color: #92400E; border: 1px solid #FCD34D; }
  .pill-status-fragile, .pill-status-papers-disagree { background: #FFF1E6; color: #B54708; border: 1px solid #FDBA74; }
  .pill-status-held, .pill-status-replicated { background: #E6F7F1; color: #007253; border: 1px solid #8CD9C0; }
  .pill-status-reported, .pill-status-observed { background: #E8F4FA; color: #005C8F; border: 1px solid #9BD1EC; }
  .pill-status-needs-data { background: #FEF3C7; color: #92400E; border: 1px solid #FDE68A; }
  .pill-status-retired, .pill-status-not-tested, .pill-status-untested, .pill-status-inconclusive { background: #F3F4F6; color: #4B5563; border: 1px solid #D1D5DB; }
  .pill-k { background: #F1F5F9; color: #0F172A; border: 1px solid #CBD5E1; }
  .pill-tone-warn, .pill-warn { background: #FEF3C7; color: #92400E; }
  .pill-tone-danger { background: #FDECEC; color: #B42318; }
  .pill-tone-ok { background: #E6F7F1; color: #007253; }
  .pill-tone-neutral, .pill-neutral { background: #F3F4F6; color: #374151; }
  .pill-verdict-supports { background: #E6F7F1; color: #007253; }
  .pill-verdict-contradicts { background: #FDECEC; color: #B42318; }
  .pill-verdict-fragile { background: #FFF1E6; color: #B54708; }
  .pill-verdict-inconclusive { background: #F3F4F6; color: #4B5563; }
  .pill-verdict-failed { background: #FDECEC; color: #B42318; }
  .pill-verdict-stale { background: #FEF3C7; color: #92400E; }

  .inline-alert {
    font-size: 12.5px;
    padding: 6px 10px;
    border-radius: 5px;
    margin: 6px 0;
  }
  .alert-danger { background: #FEF2F2; color: #991B1B; border: 1px solid #FECACA; }
  .alert-warn { background: #FFFBEB; color: #92400E; border: 1px solid #FDE68A; }

  details.evidence-drawer {
    margin-top: 8px;
    font-size: 13px;
  }
  details.evidence-drawer summary {
    cursor: pointer;
    color: var(--blue);
    font-weight: 600;
    user-select: none;
  }
  .drawer-body {
    margin-top: 10px;
    padding: 12px 14px;
    background: #F9FAFB;
    border: 1px solid var(--border);
    border-radius: 6px;
  }
  .drawer-label {
    font-size: 11.5px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--muted);
    margin: 8px 0 6px;
  }
  .bindings-list {
    margin: 0 0 8px;
    padding-left: 18px;
    font-size: 12.5px;
  }
  .check-item {
    background: #FFFFFF;
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 10px 12px;
    margin-top: 8px;
  }
  .check-head {
    display: flex;
    gap: 8px;
    align-items: center;
    flex-wrap: wrap;
    margin-bottom: 4px;
  }
  .check-id {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    font-weight: 700;
    color: var(--blue);
  }
  .check-title { font-weight: 600; }
  .check-summary { margin: 4px 0 6px; font-size: 13px; }
  .check-meta { font-size: 12px; color: var(--muted); margin-top: 4px; }
  .metric-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 6px;
  }
  .metric-chip {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11.5px;
    background: #F3F4F6;
    padding: 2px 6px;
    border-radius: 4px;
  }
  .metric-key { color: var(--muted); }
  .passage-quote {
    margin: 6px 0;
    padding: 6px 10px;
    border-left: 2px solid #CBD5E1;
    background: #F8FAFC;
    font-style: italic;
    font-size: 12.5px;
  }
  .passage-quote footer { font-style: normal; color: var(--muted); margin-top: 4px; }
  .passage-context {
    margin: 4px 0 6px;
    padding: 5px 10px;
    border-left: 2px solid #E2E8F0;
    background: #F8FAFC;
    color: var(--muted);
    font-size: 12px;
  }
  .inline-figure { margin-top: 8px; }
  .figure-img {
    display: block;
    max-width: 100%;
    height: auto;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: #FFFFFF;
  }

  .gallery-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(420px, 1fr));
    gap: 20px;
  }
  .gallery-card {
    margin: 0;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: #FFFFFF;
    overflow: hidden;
  }
  .gallery-visual {
    padding: 12px;
    background: #FAFAFA;
    border-bottom: 1px solid var(--border);
  }
  .gallery-caption { padding: 12px 14px; }
  .gallery-head {
    display: flex;
    gap: 6px;
    align-items: center;
    flex-wrap: wrap;
    margin-bottom: 6px;
  }
  .gallery-title { font-weight: 600; font-size: 14px; margin-bottom: 4px; }
  .gallery-summary { margin: 0; font-size: 12.5px; color: var(--muted); }
  .figure-placeholder, .empty-gallery, .empty-state {
    padding: 20px;
    text-align: center;
    color: var(--muted);
    font-size: 13.5px;
  }

  @media (max-width: 860px) {
    .sheet { padding: 20px; }
    .claim-row { grid-template-columns: 1fr; }
    .claim-margin { border-left: none; border-top: 1px solid var(--border); padding-left: 0; padding-top: 10px; }
    .gallery-grid { grid-template-columns: 1fr; }
  }
</style>
</head>
<body>
  <main class="sheet">
    <header class="doc-head">
      <h1>${escapeHtml(resolvedTitle)}</h1>
      <div class="doc-meta">Evaluated ${escapeHtml(evaluatedAt)} &middot; ${activeClaims.length} claim${activeClaims.length === 1 ? "" : "s"}${ruledOutClaims.length > 0 ? ` &middot; ${ruledOutClaims.length} rejected` : ""}${dismissedClaims.length > 0 ? ` &middot; ${dismissedClaims.length} dismissed` : ""} &middot; ${allChecks.length} check${allChecks.length === 1 ? "" : "s"} &middot; ${pendingChanges.length} pending change${pendingChanges.length === 1 ? "" : "s"}</div>
      ${headerQuestionsHtml}
      ${overviewHtml}
      ${suggestedHtml}
      ${guidanceHtml}
      ${scopeHtml}
    </header>

    <input class="tab-radio" type="radio" name="dd-view-tab" id="tab-draft" checked/>
    <input class="tab-radio" type="radio" name="dd-view-tab" id="tab-figures"/>
    <nav class="tab-bar" aria-label="View switch">
      <label class="tab-label" for="tab-draft">Draft</label>
      <label class="tab-label" for="tab-figures">Figures Gallery (${figureCount})</label>
    </nav>

    <section class="tab-panel" id="panel-draft">
      ${claimsHtml}
      ${ruledOutHtml}
      ${dismissedHtml}
      ${pendingHtml}
      ${rejectedHtml}
    </section>

    <section class="tab-panel" id="panel-figures">
      ${galleryHtml}
    </section>
  </main>
</body>
</html>
`;
}
