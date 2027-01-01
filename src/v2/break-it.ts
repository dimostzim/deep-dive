// Deterministic pure-Python-stdlib Break-It check templates and parameter builders.

import { SUPPORTED_TABULAR_DELIMITERS, type TabularDelimiter } from "./tabular-format.ts";
import type { CheckDesignClaimAssertion, CheckDesignEstimand } from "./types.ts";

export type BreakItCheckType =
  | "leave-one-group-out"
  | "cutoff-sweep"
  | "duplicate-rows"
  | "label-permutation"
  | "negative-control"
  | "subgroup-reversal";

export interface TabularLayoutParams {
  table_delimiter?: TabularDelimiter;
  table_skip_lines?: number;
  table_has_r_row_names?: boolean;
  table_headers?: string[];
}

export interface LeaveOneGroupOutParams extends TabularLayoutParams {
  input_csv: string;
  delimiter?: TabularDelimiter;
  group_column: string;
  condition_column: string;
  value_column: string;
  group_a: string;
  group_b: string;
  pair_column?: string;
  expected_sign?: "positive" | "negative" | "auto";
  min_survival_fraction?: number;
  ci_method?: "normal" | "bootstrap";
  n_bootstrap?: number;
  seed?: number;
}

export interface CutoffSweepParams extends TabularLayoutParams {
  input_csv: string;
  delimiter?: TabularDelimiter;
  threshold_column: string;
  value_column: string;
  cutoffs: number[];
  baseline_cutoff?: number;
  low_operator?: "lt" | "le";
  expected_sign?: "positive" | "negative" | "any";
  subgroup_column?: string;
  omit_group_column?: string;
  alpha?: number;
  min_survival_fraction?: number;
}

export interface DuplicateRowsParams extends TabularLayoutParams {
  input_csv: string;
  delimiter?: TabularDelimiter;
  id_column: string;
  value_columns: string[];
  factor_columns?: string[];
  visit_column?: string;
  condition_column?: string;
  max_duplicate_fraction?: number;
}

export interface LabelPermutationParams extends TabularLayoutParams {
  input_csv: string;
  delimiter?: TabularDelimiter;
  condition_column: string;
  value_column: string;
  group_a: string;
  group_b: string;
  block_column?: string;
  unit_column?: string;
  claim_assertion?: CheckDesignClaimAssertion;
  estimand?: CheckDesignEstimand;
  n_permutations?: number;
  alpha?: number;
  seed?: number;
}

export interface NegativeControlParams extends TabularLayoutParams {
  input_csv: string;
  delimiter?: TabularDelimiter;
  condition_column: string;
  value_column: string;
  baseline_label: string;
  active_label: string;
  control_label: string;
  control_csv?: string;
  control_delimiter?: TabularDelimiter;
  control_baseline_label?: string;
  unit_column?: string;
  max_control_abs_effect?: number;
  /** Alias for max_control_abs_effect accepted by buildNegativeControlParams and negative-control script. */
  max_control_abs?: number;
  max_control_ratio?: number;
  min_practical_floor?: number;
  min_active_abs_effect?: number;
  refutes_claim_on_failure?: boolean;
  alpha?: number;
}

export interface SubgroupReversalParams extends TabularLayoutParams {
  input_csv: string;
  delimiter?: TabularDelimiter;
  condition_column: string;
  value_column: string;
  stratum_column: string;
  group_a: string;
  group_b: string;
  reversal_verdict?: "contradicts" | "fragile";
  min_opposing_fraction?: number;
}

const VALID_CLAIM_ASSERTIONS: ReadonlySet<string> = new Set<CheckDesignClaimAssertion>([
  "effect",
  "no-difference",
  "equivalence",
]);

const VALID_ESTIMANDS: ReadonlySet<string> = new Set<CheckDesignEstimand>([
  "mean-difference",
  "adjusted",
  "equivalence",
  "non-parametric",
]);

function assertDelimiter(value: TabularDelimiter, fieldName: string): TabularDelimiter {
  if (!SUPPORTED_TABULAR_DELIMITERS.includes(value)) {
    throw new Error(`Break-It parameter "${fieldName}" must be one of ",", "\\t", or ";".`);
  }
  return value;
}

function assertNonEmptyString(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`Break-It parameter "${fieldName}" must be a non-empty string.`);
  }
  return trimmed;
}

function assertFiniteNumber(value: number, fieldName: string): number {
  if (!Number.isFinite(value)) {
    throw new Error(`Break-It parameter "${fieldName}" must be a finite number.`);
  }
  return value;
}

function assertFraction(value: number, fieldName: string): number {
  assertFiniteNumber(value, fieldName);
  if (value < 0 || value > 1) {
    throw new Error(`Break-It parameter "${fieldName}" must be between 0 and 1.`);
  }
  return value;
}

function extractValidatedTabularLayoutParams(params: TabularLayoutParams): TabularLayoutParams {
  const out: TabularLayoutParams = {};
  if (params.table_delimiter !== undefined) {
    out.table_delimiter = assertDelimiter(params.table_delimiter, "table_delimiter");
  }
  if (params.table_skip_lines !== undefined) {
    if (!Number.isInteger(params.table_skip_lines) || params.table_skip_lines < 0) {
      throw new Error('Break-It parameter "table_skip_lines" must be a non-negative integer.');
    }
    out.table_skip_lines = params.table_skip_lines;
  }
  if (params.table_has_r_row_names !== undefined) {
    if (typeof params.table_has_r_row_names !== "boolean") {
      throw new Error('Break-It parameter "table_has_r_row_names" must be a boolean.');
    }
    out.table_has_r_row_names = params.table_has_r_row_names;
  }
  if (params.table_headers !== undefined) {
    if (
      !Array.isArray(params.table_headers) ||
      params.table_headers.length === 0 ||
      params.table_headers.some((h) => typeof h !== "string" || h.length === 0)
    ) {
      throw new Error('Break-It parameter "table_headers" must be a non-empty array of non-empty strings.');
    }
    out.table_headers = [...params.table_headers];
  }
  return out;
}

export function buildLeaveOneGroupOutParams(params: LeaveOneGroupOutParams): LeaveOneGroupOutParams {
  const minSurvival = params.min_survival_fraction ?? 1.0;
  assertFraction(minSurvival, "min_survival_fraction");
  const nBootstrap = params.n_bootstrap ?? 1000;
  if (!Number.isInteger(nBootstrap) || nBootstrap < 10) {
    throw new Error('Break-It parameter "n_bootstrap" must be an integer >= 10.');
  }
  const seed = params.seed ?? 42;
  if (!Number.isInteger(seed)) {
    throw new Error('Break-It parameter "seed" must be an integer.');
  }
  const built: LeaveOneGroupOutParams = {
    input_csv: assertNonEmptyString(params.input_csv, "input_csv"),
    ...(params.delimiter !== undefined ? { delimiter: assertDelimiter(params.delimiter, "delimiter") } : {}),
    ...extractValidatedTabularLayoutParams(params),
    group_column: assertNonEmptyString(params.group_column, "group_column"),
    condition_column: assertNonEmptyString(params.condition_column, "condition_column"),
    value_column: assertNonEmptyString(params.value_column, "value_column"),
    group_a: assertNonEmptyString(params.group_a, "group_a"),
    group_b: assertNonEmptyString(params.group_b, "group_b"),
    expected_sign: params.expected_sign ?? "auto",
    min_survival_fraction: minSurvival,
    ci_method: params.ci_method ?? "normal",
    n_bootstrap: nBootstrap,
    seed,
  };
  if (params.pair_column !== undefined) {
    built.pair_column = assertNonEmptyString(params.pair_column, "pair_column");
  }
  return built;
}

export function buildCutoffSweepParams(params: CutoffSweepParams): CutoffSweepParams {
  if (!Array.isArray(params.cutoffs) || params.cutoffs.length === 0) {
    throw new Error('Break-It parameter "cutoffs" must be a non-empty array of finite numbers.');
  }
  const cutoffs = params.cutoffs.map((c, idx) => assertFiniteNumber(c, `cutoffs[${idx}]`));
  const firstCutoff = cutoffs[0];
  if (firstCutoff === undefined) {
    throw new Error('Break-It parameter "cutoffs" must be non-empty.');
  }
  const baselineCutoff = params.baseline_cutoff ?? firstCutoff;
  assertFiniteNumber(baselineCutoff, "baseline_cutoff");
  const alpha = params.alpha ?? 0.05;
  assertFiniteNumber(alpha, "alpha");
  if (alpha <= 0 || alpha >= 1) {
    throw new Error('Break-It parameter "alpha" must be strictly between 0 and 1.');
  }
  const minSurvival = params.min_survival_fraction ?? 1.0;
  assertFraction(minSurvival, "min_survival_fraction");
  const built: CutoffSweepParams = {
    input_csv: assertNonEmptyString(params.input_csv, "input_csv"),
    ...(params.delimiter !== undefined ? { delimiter: assertDelimiter(params.delimiter, "delimiter") } : {}),
    ...extractValidatedTabularLayoutParams(params),
    threshold_column: assertNonEmptyString(params.threshold_column, "threshold_column"),
    value_column: assertNonEmptyString(params.value_column, "value_column"),
    cutoffs,
    baseline_cutoff: baselineCutoff,
    low_operator: params.low_operator ?? "lt",
    expected_sign: params.expected_sign ?? "any",
    alpha,
    min_survival_fraction: minSurvival,
  };
  if (params.subgroup_column !== undefined) {
    built.subgroup_column = assertNonEmptyString(params.subgroup_column, "subgroup_column");
  }
  if (params.omit_group_column !== undefined) {
    built.omit_group_column = assertNonEmptyString(params.omit_group_column, "omit_group_column");
  }
  return built;
}

export function buildDuplicateRowsParams(params: DuplicateRowsParams): DuplicateRowsParams {
  if (!Array.isArray(params.value_columns) || params.value_columns.length === 0) {
    throw new Error('Break-It parameter "value_columns" must be a non-empty array of column names.');
  }
  const maxDup = params.max_duplicate_fraction ?? 0.0;
  assertFraction(maxDup, "max_duplicate_fraction");
  const built: DuplicateRowsParams = {
    input_csv: assertNonEmptyString(params.input_csv, "input_csv"),
    ...(params.delimiter !== undefined ? { delimiter: assertDelimiter(params.delimiter, "delimiter") } : {}),
    ...extractValidatedTabularLayoutParams(params),
    id_column: assertNonEmptyString(params.id_column, "id_column"),
    value_columns: params.value_columns.map((c, idx) => assertNonEmptyString(c, `value_columns[${idx}]`)),
    max_duplicate_fraction: maxDup,
  };
  if (params.factor_columns !== undefined) {
    if (!Array.isArray(params.factor_columns)) {
      throw new Error('Break-It parameter "factor_columns" must be an array of column names.');
    }
    const seenFactors = new Set<string>();
    const cleanedFactors: string[] = [];
    for (let idx = 0; idx < params.factor_columns.length; idx += 1) {
      const col = assertNonEmptyString(params.factor_columns[idx]!, `factor_columns[${idx}]`);
      if (!seenFactors.has(col)) {
        seenFactors.add(col);
        cleanedFactors.push(col);
      }
    }
    if (cleanedFactors.length > 0) {
      built.factor_columns = cleanedFactors;
    }
  }
  if (params.visit_column !== undefined) {
    built.visit_column = assertNonEmptyString(params.visit_column, "visit_column");
  }
  if (params.condition_column !== undefined) {
    built.condition_column = assertNonEmptyString(params.condition_column, "condition_column");
  }
  return built;
}

export function buildLabelPermutationParams(params: LabelPermutationParams): LabelPermutationParams {
  const nPerm = params.n_permutations ?? 1000;
  if (!Number.isInteger(nPerm) || nPerm < 10) {
    throw new Error('Break-It parameter "n_permutations" must be an integer >= 10.');
  }
  const alpha = params.alpha ?? 0.05;
  assertFiniteNumber(alpha, "alpha");
  if (alpha <= 0 || alpha >= 1) {
    throw new Error('Break-It parameter "alpha" must be strictly between 0 and 1.');
  }
  const seed = params.seed ?? 42;
  if (!Number.isInteger(seed)) {
    throw new Error('Break-It parameter "seed" must be an integer.');
  }
  const built: LabelPermutationParams = {
    input_csv: assertNonEmptyString(params.input_csv, "input_csv"),
    ...(params.delimiter !== undefined ? { delimiter: assertDelimiter(params.delimiter, "delimiter") } : {}),
    ...extractValidatedTabularLayoutParams(params),
    condition_column: assertNonEmptyString(params.condition_column, "condition_column"),
    value_column: assertNonEmptyString(params.value_column, "value_column"),
    group_a: assertNonEmptyString(params.group_a, "group_a"),
    group_b: assertNonEmptyString(params.group_b, "group_b"),
    n_permutations: nPerm,
    alpha,
    seed,
  };
  if (params.block_column !== undefined) {
    built.block_column = assertNonEmptyString(params.block_column, "block_column");
  }
  if (params.unit_column !== undefined) {
    built.unit_column = assertNonEmptyString(params.unit_column, "unit_column");
  }
  if (params.claim_assertion !== undefined) {
    if (!VALID_CLAIM_ASSERTIONS.has(params.claim_assertion)) {
      throw new Error('Break-It parameter "claim_assertion" must be "effect", "no-difference", or "equivalence".');
    }
    built.claim_assertion = params.claim_assertion;
  }
  if (params.estimand !== undefined) {
    if (!VALID_ESTIMANDS.has(params.estimand)) {
      throw new Error(
        'Break-It parameter "estimand" must be "mean-difference", "adjusted", "equivalence", or "non-parametric".',
      );
    }
    built.estimand = params.estimand;
  }
  return built;
}

export function buildNegativeControlParams(params: NegativeControlParams): NegativeControlParams {
  const minActive = params.min_active_abs_effect ?? 0.0;
  assertFiniteNumber(minActive, "min_active_abs_effect");
  if (minActive < 0) {
    throw new Error('Break-It parameter "min_active_abs_effect" must be >= 0.');
  }
  const built: NegativeControlParams = {
    input_csv: assertNonEmptyString(params.input_csv, "input_csv"),
    ...(params.delimiter !== undefined ? { delimiter: assertDelimiter(params.delimiter, "delimiter") } : {}),
    ...extractValidatedTabularLayoutParams(params),
    condition_column: assertNonEmptyString(params.condition_column, "condition_column"),
    value_column: assertNonEmptyString(params.value_column, "value_column"),
    baseline_label: assertNonEmptyString(params.baseline_label, "baseline_label"),
    active_label: assertNonEmptyString(params.active_label, "active_label"),
    control_label: assertNonEmptyString(params.control_label, "control_label"),
    min_active_abs_effect: minActive,
  };
  if (params.control_csv !== undefined) {
    built.control_csv = assertNonEmptyString(params.control_csv, "control_csv");
  }
  if (params.control_delimiter !== undefined) {
    built.control_delimiter = assertDelimiter(params.control_delimiter, "control_delimiter");
  }
  if (params.control_baseline_label !== undefined) {
    built.control_baseline_label = assertNonEmptyString(params.control_baseline_label, "control_baseline_label");
  }
  const effectiveControlBaseline = built.control_baseline_label ?? built.baseline_label;
  if (built.control_label === effectiveControlBaseline) {
    throw new Error(
      `Break-It parameter "control_label" ("${built.control_label}") must differ from baseline label ("${effectiveControlBaseline}"); cannot compare baseline against itself.`,
    );
  }
  const sameSource = built.control_csv === undefined || built.control_csv === built.input_csv;
  if (sameSource && built.control_label === built.active_label) {
    throw new Error(
      `Break-It parameter "control_label" ("${built.control_label}") must differ from active_label ("${built.active_label}") on the same source file; cannot reuse the active arm as a negative control.`,
    );
  }
  if (params.unit_column !== undefined) {
    built.unit_column = assertNonEmptyString(params.unit_column, "unit_column");
  }
  if (
    params.max_control_abs_effect !== undefined &&
    params.max_control_abs !== undefined &&
    params.max_control_abs_effect !== params.max_control_abs
  ) {
    throw new Error(
      'Break-It parameters "max_control_abs_effect" and "max_control_abs" cannot specify conflicting values.',
    );
  }
  const rawMaxControlAbs = params.max_control_abs_effect ?? params.max_control_abs;
  if (rawMaxControlAbs !== undefined) {
    const absLabel = params.max_control_abs_effect !== undefined ? "max_control_abs_effect" : "max_control_abs";
    assertFiniteNumber(rawMaxControlAbs, absLabel);
    if (rawMaxControlAbs < 0) {
      throw new Error(`Break-It parameter "${absLabel}" must be >= 0.`);
    }
    built.max_control_abs_effect = rawMaxControlAbs;
  }
  if (params.max_control_ratio !== undefined) {
    assertFiniteNumber(params.max_control_ratio, "max_control_ratio");
    if (params.max_control_ratio < 0) {
      throw new Error('Break-It parameter "max_control_ratio" must be >= 0.');
    }
    built.max_control_ratio = params.max_control_ratio;
  }
  if (params.min_practical_floor !== undefined) {
    assertFiniteNumber(params.min_practical_floor, "min_practical_floor");
    if (params.min_practical_floor < 0) {
      throw new Error('Break-It parameter "min_practical_floor" must be >= 0.');
    }
    built.min_practical_floor = params.min_practical_floor;
  }
  if (params.refutes_claim_on_failure !== undefined) {
    if (typeof params.refutes_claim_on_failure !== "boolean") {
      throw new Error('Break-It parameter "refutes_claim_on_failure" must be a boolean.');
    }
    built.refutes_claim_on_failure = params.refutes_claim_on_failure;
  }
  if (params.alpha !== undefined) {
    assertFiniteNumber(params.alpha, "alpha");
    if (params.alpha <= 0 || params.alpha >= 1) {
      throw new Error('Break-It parameter "alpha" must be strictly between 0 and 1.');
    }
    built.alpha = params.alpha;
  }
  if (built.max_control_abs_effect === undefined && built.max_control_ratio === undefined) {
    built.max_control_ratio = 0.25;
  }
  return built;
}

export function buildSubgroupReversalParams(params: SubgroupReversalParams): SubgroupReversalParams {
  const reversalVerdict = params.reversal_verdict ?? "contradicts";
  if (reversalVerdict !== "contradicts" && reversalVerdict !== "fragile") {
    throw new Error('Break-It parameter "reversal_verdict" must be "contradicts" or "fragile".');
  }
  const built: SubgroupReversalParams = {
    input_csv: assertNonEmptyString(params.input_csv, "input_csv"),
    ...(params.delimiter !== undefined ? { delimiter: assertDelimiter(params.delimiter, "delimiter") } : {}),
    ...extractValidatedTabularLayoutParams(params),
    condition_column: assertNonEmptyString(params.condition_column, "condition_column"),
    value_column: assertNonEmptyString(params.value_column, "value_column"),
    stratum_column: assertNonEmptyString(params.stratum_column, "stratum_column"),
    group_a: assertNonEmptyString(params.group_a, "group_a"),
    group_b: assertNonEmptyString(params.group_b, "group_b"),
    reversal_verdict: reversalVerdict,
  };
  if (params.min_opposing_fraction !== undefined) {
    assertFiniteNumber(params.min_opposing_fraction, "min_opposing_fraction");
    if (params.min_opposing_fraction <= 0 || params.min_opposing_fraction > 1) {
      throw new Error('Break-It parameter "min_opposing_fraction" must be strictly greater than 0 and <= 1.');
    }
    built.min_opposing_fraction = params.min_opposing_fraction;
  }
  return built;
}

// Shared pure-Python stdlib helpers embedded in every standalone Break-It script.
const PYTHON_COMMON_HELPERS = `import argparse
import collections
import decimal
import gzip
import io
import itertools
import json
import math
import pathlib
import random
import re
import statistics
import sys
from xml.sax.saxutils import escape as xml_escape

WONG_BLUE = "#0072B2"
WONG_VERMILION = "#D55E00"
WONG_GREEN = "#009E73"
WONG_ORANGE = "#E69F00"
WONG_SKY = "#56B4E9"
INK_DARK = "#1F2937"
INK_MUTED = "#6B7280"
GRID_LIGHT = "#E5E7EB"
FONT_SANS = "Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif"
_SUPPORTED_DELIMITERS = (",", "\\t", ";")
_MISSING_SENTINELS = {"", "na", "n/a", "nan", "null", "none", "."}
_MAX_TABULAR_FIELD_CHARS = 16 * 1024 * 1024


def _fail(message: str) -> None:
    sys.stderr.write(f"ERROR: {message}\\n")
    sys.exit(1)


def _is_missing(raw: str | None) -> bool:
    return (raw or "").strip().lower() in _MISSING_SENTINELS


def _parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--params", required=True, help="Path to params.json")
    parser.add_argument("--out", required=True, help="Output directory for result.json and figure.svg")
    return parser.parse_args()


def _load_params(params_path: pathlib.Path) -> dict:
    if not params_path.is_file():
        _fail(f"params file not found: {params_path}")
    try:
        data = json.loads(params_path.read_text(encoding="utf-8"))
    except Exception as exc:
        _fail(f"failed to parse params JSON: {exc}")
    if not isinstance(data, dict):
        _fail("params.json must contain a JSON object")
    return data


def _require_param(params: dict, key: str):
    if key not in params or params[key] is None:
        _fail(f"missing required parameter: {key}")
    return params[key]


def _resolve_csv(raw_path: str, params_path: pathlib.Path) -> pathlib.Path:
    candidate = pathlib.Path(raw_path)
    if candidate.is_file():
        return candidate
    if not candidate.is_absolute():
        rel = params_path.resolve().parent / candidate
        if rel.is_file():
            return rel
    _fail(f"input CSV not found: {raw_path}")
    return candidate


def _normalize_headers(raw_headers: list[str]) -> list[str]:
    trimmed = []
    for idx, raw in enumerate(raw_headers):
        clean = (raw or "").strip()
        trimmed.append(clean if clean else f"__unnamed_{idx}")
    used: set[str] = set()
    occurrences: dict[str, int] = {}
    out: list[str] = []
    for base in trimmed:
        prev_count = occurrences.get(base, 0)
        if prev_count == 0 and base not in used:
            occurrences[base] = 1
            used.add(base)
            out.append(base)
            continue
        suffix = max(2, prev_count + 1)
        candidate = f"{base}__{suffix}"
        while candidate in used:
            suffix += 1
            candidate = f"{base}__{suffix}"
        occurrences[base] = suffix
        used.add(candidate)
        out.append(candidate)
    return out


def _slice_sample_for_sniffing(
    raw_text: str,
    max_lines: int = 25,
    max_chars: int = 256 * 1024,
    was_truncated: bool = False,
    delim: str = ",",
) -> str:
    clean = raw_text[1:] if raw_text.startswith("\\ufeff") else raw_text
    effective_max = max(max_chars, 256 * 1024)
    sliced_by_max = len(clean) > effective_max
    capped = clean[:effective_max] if sliced_by_max else clean
    is_eof = not was_truncated and not sliced_by_max
    in_quotes = False
    at_field_start = True
    line_breaks = 0
    last_safe_end = 0
    i = 0
    while i < len(capped):
        ch = capped[i]
        if in_quotes:
            if ch == '"':
                if i + 1 < len(capped) and capped[i + 1] == '"':
                    i += 2
                    continue
                in_quotes = False
            i += 1
            continue
        if ch == '"' and at_field_start:
            at_field_start = False
            if delim == "\\t":
                verdict = _check_quoted_tsv_field_start_stream(capped, i, is_eof)
                if verdict in ("yes", "need-more"):
                    in_quotes = True
            else:
                in_quotes = True
            i += 1
            continue
        if ch in ("\\n", "\\r"):
            if ch == "\\r" and i + 1 < len(capped) and capped[i + 1] == "\\n":
                i += 1
            line_breaks += 1
            last_safe_end = i + 1
            at_field_start = True
            if line_breaks >= max_lines:
                return capped[:last_safe_end]
            i += 1
            continue
        if ch == delim:
            at_field_start = True
            i += 1
            continue
        at_field_start = False
        i += 1
    if (was_truncated or sliced_by_max) and last_safe_end > 0:
        return capped[:last_safe_end]
    return capped


def _check_quoted_tsv_field_start_stream(text: str, start_quote_idx: int, is_eof: bool) -> str:
    j = start_quote_idx + 1
    n = len(text)
    field_len = 0
    while j < n:
        q = text.find('"', j)
        if q == -1:
            field_len += n - j
            if field_len > _MAX_TABULAR_FIELD_CHARS:
                return "too-large"
            return "unclosed" if is_eof else "need-more"
        field_len += q - j
        if field_len > _MAX_TABULAR_FIELD_CHARS:
            return "too-large"
        if q + 1 >= n:
            return "yes" if is_eof else "need-more"
        if text[q + 1] == '"':
            field_len += 1
            if field_len > _MAX_TABULAR_FIELD_CHARS:
                return "too-large"
            j = q + 2
            continue
        k = q + 1
        while k < n and text[k] == " ":
            k += 1
        if k >= n:
            return "yes" if is_eof else "need-more"
        return "yes" if text[k] in ("\\t", "\\r", "\\n") else "no"
    return "unclosed" if is_eof else "need-more"


def _parse_delimited_records(raw_text: str, delim: str) -> list[list[str]]:
    text = raw_text[1:] if raw_text.startswith("\\ufeff") else raw_text
    records: list[tuple[list[str], bool]] = []
    row: list[str] = []
    field_chars: list[str] = []
    field_len = 0
    in_quotes = False
    field_started_quoted = False
    field_closed_quote = False
    row_had_quoted_field = False
    i = 0
    n = len(text)
    def _current_row_num() -> int:
        return (
            sum(
                1
                for fields, had_quoted in records
                if had_quoted or not (len(fields) == 1 and fields[0].strip() == "")
            )
            + 1
        )

    while i < n:
        if in_quotes:
            q = text.find('"', i)
            if q == -1:
                raise ValueError(f"unclosed quoted field (row {_current_row_num()})")
            if q > i:
                seg = text[i:q]
                field_len += len(seg)
                if field_len > _MAX_TABULAR_FIELD_CHARS:
                    raise ValueError(f"quoted field exceeds maximum size of {_MAX_TABULAR_FIELD_CHARS} characters")
                field_chars.append(seg)
                i = q
            if i + 1 < n and text[i + 1] == '"':
                field_len += 1
                if field_len > _MAX_TABULAR_FIELD_CHARS:
                    raise ValueError(f"quoted field exceeds maximum size of {_MAX_TABULAR_FIELD_CHARS} characters")
                field_chars.append('"')
                i += 2
                continue
            in_quotes = False
            field_closed_quote = True
            i += 1
            continue
        ch = text[i]
        if field_closed_quote:
            if ch == delim:
                row.append("".join(field_chars))
                field_chars = []
                field_len = 0
                field_started_quoted = False
                field_closed_quote = False
                i += 1
                continue
            if ch in ("\\r", "\\n"):
                row.append("".join(field_chars))
                field_chars = []
                field_len = 0
                field_started_quoted = False
                field_closed_quote = False
                records.append((row, row_had_quoted_field))
                row = []
                row_had_quoted_field = False
                if ch == "\\r" and i + 1 < n and text[i + 1] == "\\n":
                    i += 2
                else:
                    i += 1
                continue
            if ch == " " or (delim != "\\t" and ch == "\\t"):
                i += 1
                continue
            raise ValueError(f"unexpected character {ch!r} after closing quote")
        if ch == '"':
            if not field_chars and not field_started_quoted:
                if delim != "\\t":
                    in_quotes = True
                    field_started_quoted = True
                    row_had_quoted_field = True
                    i += 1
                    continue
                verdict = _check_quoted_tsv_field_start_stream(text, i, True)
                if verdict == "too-large":
                    raise ValueError(f"quoted field exceeds maximum size of {_MAX_TABULAR_FIELD_CHARS} characters")
                if verdict == "unclosed":
                    raise ValueError(f"unclosed quoted field (row {_current_row_num()})")
                if verdict == "yes":
                    in_quotes = True
                    field_started_quoted = True
                    row_had_quoted_field = True
                    i += 1
                    continue
                field_len += 1
                field_chars.append(ch)
                i += 1
                continue
            if delim != "\\t":
                raise ValueError("unexpected quote inside unquoted field")
            field_len += 1
            if field_len > _MAX_TABULAR_FIELD_CHARS:
                raise ValueError(f"field exceeds maximum size of {_MAX_TABULAR_FIELD_CHARS} characters")
            field_chars.append(ch)
            i += 1
            continue
        if ch == delim:
            row.append("".join(field_chars))
            field_chars = []
            field_len = 0
            field_started_quoted = False
            i += 1
            continue
        if ch in ("\\r", "\\n"):
            row.append("".join(field_chars))
            field_chars = []
            field_len = 0
            field_started_quoted = False
            records.append((row, row_had_quoted_field))
            row = []
            row_had_quoted_field = False
            if ch == "\\r" and i + 1 < n and text[i + 1] == "\\n":
                i += 2
            else:
                i += 1
            continue
        field_len += 1
        if field_len > _MAX_TABULAR_FIELD_CHARS:
            raise ValueError(f"field exceeds maximum size of {_MAX_TABULAR_FIELD_CHARS} characters")
        field_chars.append(ch)
        i += 1
    if in_quotes:
        raise ValueError(f"unclosed quoted field (row {_current_row_num()})")
    if field_chars or row or field_started_quoted:
        row.append("".join(field_chars))
        records.append((row, row_had_quoted_field))
    return [
        fields
        for fields, had_quoted in records
        if had_quoted or not (len(fields) == 1 and fields[0].strip() == "")
    ]


_PURE_INTEGER_ID_RE = re.compile(r"^[+-]?[0-9]+$", re.ASCII)
_SIMPLE_NUMERIC_RE = re.compile(r"^[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?$")
_PROSE_CLAUSE_WORD_RE = re.compile(
    r"\\b(?:was|were|are|have|has|had|this|that|there|here|they|their|however|therefore|because|although|while|when|where|which|evidence|improvement|concluded|observed|tested|showed|found|seen)\\b",
    re.IGNORECASE,
)
_ABBREV_END_RE = re.compile(r"^(?:[A-Za-z]{1,5}\\.|[A-Za-z](?:\\.[A-Za-z])+\\.)$")
_ENTITY_ROW_ID_RE = re.compile(r"^[A-Za-z]{1,10}[-_]?\\d+$")
_TITLE_METADATA_TOKEN_RE = re.compile(r"(?:^|\\s)\\d+(?:\\.\\d+)*(?:\\s|$)|[:;!?]")
_MAX_LEADING_HASH_LINES = 200
_R_ROW_NAME_HEADER = "__row_name"


def _normalize_sample_id_for_overlap(raw: str) -> str:
    trimmed = (raw or "").strip()
    if not trimmed:
        return ""
    if _PURE_INTEGER_ID_RE.match(trimmed):
        sign = "-" if trimmed.startswith("-") else ""
        unsigned = trimmed[1:] if trimmed[0] in "+-" else trimmed
        digits = unsigned.lstrip("0")
        return "0" if not digits else f"{sign}{digits}"
    return trimmed.lower()


def _detect_id_normalization_warnings(raw_ids: list[str], col_name: str) -> list[str]:
    by_norm: dict[str, set[str]] = collections.defaultdict(set)
    for raw in raw_ids:
        trimmed = (raw or "").strip()
        if not trimmed:
            continue
        norm = _normalize_sample_id_for_overlap(trimmed)
        if norm:
            by_norm[norm].add(trimmed)
    warnings: list[str] = []
    for norm in sorted(by_norm.keys()):
        variants = sorted(by_norm[norm])
        if len(variants) > 1:
            joined = ", ".join(repr(v) for v in variants[:5])
            warnings.append(
                f"Column {col_name!r} has distinct raw IDs {joined} that collapse under normalization to {norm!r}."
            )
    return warnings


_MAX_STREAM_DECOMPRESSED_GZIP_BYTES = 2 * 1024 * 1024 * 1024
_GZIP_BOMB_CHECK_MIN_BYTES = 16 * 1024 * 1024
_MAX_GZIP_EXPANSION_RATIO = 100
_ADAPTIVE_SAMPLE_MAX_BYTES = 16 * 1024 * 1024
_ADAPTIVE_SAMPLE_STEPS = (256 * 1024, 1024 * 1024, 4 * 1024 * 1024, _ADAPTIVE_SAMPLE_MAX_BYTES)
_DETECTOR_SAMPLE_MAX_RECORDS = 30


class _GzipBombGuardedReader(io.RawIOBase):
    def __init__(self, gz_fh, csv_path: pathlib.Path, compressed_size: int):
        self._gz = gz_fh
        self._csv_path = csv_path
        self._compressed_size = compressed_size
        self.total_bytes = 0

    def readable(self) -> bool:
        return True

    def readinto(self, b) -> int:
        try:
            data = self._gz.read(len(b))
        except Exception as exc:
            _fail(f"failed to decompress gzip tabular file {self._csv_path}: {exc}")
            return 0
        if not data:
            return 0
        n = len(data)
        self.total_bytes += n
        if self.total_bytes > _MAX_STREAM_DECOMPRESSED_GZIP_BYTES:
            _fail(
                f"gzipped tabular file {self._csv_path} exceeds maximum decompressed size "
                f"of {_MAX_STREAM_DECOMPRESSED_GZIP_BYTES} bytes (2 GiB streaming ceiling); "
                f"supply the uncompressed table instead"
            )
        if (
            self._compressed_size > 0
            and self.total_bytes > _GZIP_BOMB_CHECK_MIN_BYTES
            and (self.total_bytes / self._compressed_size) > _MAX_GZIP_EXPANSION_RATIO
        ):
            _fail(
                f"gzipped tabular file {self._csv_path} rejected as suspected decompression bomb "
                f"({self.total_bytes} decompressed bytes from {self._compressed_size} compressed bytes, "
                f"ratio > {_MAX_GZIP_EXPANSION_RATIO}x limit above {_GZIP_BOMB_CHECK_MIN_BYTES // (1024 * 1024)} MiB). "
                f"If this is a legitimate sparse table, supply the uncompressed table instead"
            )
        b[:n] = data
        return n

    def close(self) -> None:
        try:
            self._gz.close()
        finally:
            super().close()


def _is_gzip_file(csv_path: pathlib.Path) -> bool:
    with csv_path.open("rb") as fh:
        magic = fh.read(2)
    return len(magic) >= 2 and magic[0] == 0x1F and magic[1] == 0x8B


def _trim_truncated_utf8_tail(raw: bytes) -> bytes:
    if not raw:
        return raw
    end = len(raw)
    cont = 0
    while end > 0 and cont < 3 and (raw[end - 1] & 0xC0) == 0x80:
        end -= 1
        cont += 1
    if end > 0:
        lead = raw[end - 1]
        expected = 1
        if (lead & 0xE0) == 0xC0:
            expected = 2
        elif (lead & 0xF0) == 0xE0:
            expected = 3
        elif (lead & 0xF8) == 0xF0:
            expected = 4
        if expected > 1 and (len(raw) - (end - 1)) < expected:
            return raw[: end - 1]
    return raw


def _decode_prefix_bytes(raw: bytes, was_truncated: bool, force_encoding: str | None = None) -> tuple[str, str]:
    if force_encoding is None or force_encoding == "utf-8":
        candidate = _trim_truncated_utf8_tail(raw) if was_truncated else raw
        try:
            text = candidate.decode("utf-8")
            if text.startswith("\\ufeff"):
                text = text[1:]
            return text, "utf-8"
        except UnicodeDecodeError:
            if force_encoding == "utf-8":
                raise
    for enc in ("cp1252", "latin-1"):
        try:
            text = raw.decode(enc)
            if text.startswith("\\ufeff"):
                text = text[1:]
            return text, enc
        except UnicodeDecodeError:
            continue
    _fail("unable to decode tabular file as UTF-8 or Windows-1252")
    return "", "utf-8"


def _count_delim_outside_quotes_on_line(line: str, delim: str) -> int:
    in_quotes = False
    field_closed_quote = False
    at_field_start = True
    count = 0
    i = 0
    n = len(line)
    while i < n:
        ch = line[i]
        if in_quotes:
            if ch == '"':
                if i + 1 < n and line[i + 1] == '"':
                    i += 2
                    continue
                in_quotes = False
                field_closed_quote = True
            i += 1
            continue
        if field_closed_quote:
            if ch == delim:
                count += 1
                field_closed_quote = False
                at_field_start = True
                i += 1
                continue
            if ch == " " or (delim != "\\t" and ch == "\\t"):
                i += 1
                continue
            return -1
        if ch == '"':
            if at_field_start:
                at_field_start = False
                if delim == "\\t":
                    verdict = _check_quoted_tsv_field_start_stream(line, i, False)
                    if verdict in ("yes", "need-more"):
                        in_quotes = True
                else:
                    in_quotes = True
                i += 1
                continue
            if delim != "\\t":
                return -1
            i += 1
            continue
        if ch == delim:
            count += 1
            at_field_start = True
            i += 1
            continue
        at_field_start = False
        i += 1
    return count


def _infer_delimiter_for_record_count(body: str) -> str | None:
    sample_lines: list[str] = []
    pos = 0
    n = len(body)
    while pos < n and len(sample_lines) < 2:
        end = pos
        while end < n and body[end] not in ("\\n", "\\r"):
            end += 1
        line = body[pos:end]
        if line.strip():
            sample_lines.append(line)
        pos = end + 2 if (end < n and body[end] == "\\r" and end + 1 < n and body[end + 1] == "\\n") else end + 1
    if not sample_lines:
        return None
    line1 = sample_lines[0]
    line2 = sample_lines[1] if len(sample_lines) > 1 else ""
    best_both: tuple[int, str] | None = None
    best_single: tuple[int, str] | None = None
    for delim in ("\\t", ",", ";"):
        c1 = _count_delim_outside_quotes_on_line(line1, delim)
        c2 = _count_delim_outside_quotes_on_line(line2, delim) if len(sample_lines) > 1 else 0
        if c1 > 0 and c2 > 0:
            score = min(c1, c2)
            if best_both is None or score > best_both[0]:
                best_both = (score, delim)
        max_single = max(c1, c2)
        if max_single > 0 and (best_single is None or max_single > best_single[0]):
            best_single = (max_single, delim)
    if best_both is not None:
        return best_both[1]
    if best_single is not None:
        return best_single[1]
    return None


def _has_enough_logical_tabular_records(clean_text: str, min_records: int = 2) -> bool:
    body_start, last_hash_start = _scan_leading_hash_lines(clean_text)
    has_leading_hash = last_hash_start is not None
    body = clean_text[body_start:]
    active_delim = _infer_delimiter_for_record_count(body)
    in_quotes = False
    at_field_start = True
    record_has_content = False
    record_field_count = 1
    first_record_field_count = 0
    first_record_has_numeric = False
    complete_records = 0
    field_chars: list[str] = []
    field_too_long = False
    current_field_non_blank = False
    record_has_numeric = False
    has_data_numeric = False
    r_row_name_matches = 0
    has_non_blank_r_row_extra_field = False
    i = 0
    n = len(body)

    def _flush_field_numeric() -> None:
        nonlocal field_chars, field_too_long, record_has_numeric
        if (not record_has_numeric) and (not field_too_long) and field_chars and _is_simple_numeric("".join(field_chars)):
            record_has_numeric = True
        field_chars = []
        field_too_long = False

    while i < n:
        ch = body[i]
        if in_quotes:
            if ch == '"':
                if i + 1 < n and body[i + 1] == '"':
                    current_field_non_blank = True
                    if not field_too_long:
                        if len(field_chars) < 40:
                            field_chars.append('"')
                        else:
                            field_too_long = True
                    i += 2
                    continue
                in_quotes = False
            else:
                if not current_field_non_blank and not ch.isspace():
                    current_field_non_blank = True
                if not field_too_long:
                    if len(field_chars) < 40:
                        field_chars.append(ch)
                    else:
                        field_too_long = True
            i += 1
            continue
        if ch == '"' and at_field_start:
            at_field_start = False
            record_has_content = True
            if active_delim == "\\t":
                verdict = _check_quoted_tsv_field_start_stream(body, i, False)
                if verdict in ("yes", "need-more"):
                    in_quotes = True
                else:
                    current_field_non_blank = True
                    if not field_too_long:
                        if len(field_chars) < 40:
                            field_chars.append(ch)
                        else:
                            field_too_long = True
            else:
                in_quotes = True
            i += 1
            continue
        if ch in ("\\n", "\\r"):
            if ch == "\\r" and i + 1 < n and body[i + 1] == "\\n":
                i += 1
            _flush_field_numeric()
            if record_has_content:
                complete_records += 1
                if complete_records == 1:
                    first_record_field_count = record_field_count
                    first_record_has_numeric = record_has_numeric
                else:
                    if record_has_numeric:
                        has_data_numeric = True
                    if record_field_count == first_record_field_count + 1:
                        r_row_name_matches += 1
                        if current_field_non_blank:
                            has_non_blank_r_row_extra_field = True
                potential_title = first_record_field_count == 1
                hash_ambiguous = has_leading_hash and (not first_record_has_numeric) and (not has_data_numeric)
                title_ambiguous = potential_title and (not has_data_numeric)
                r_row_names_ambiguous = r_row_name_matches > 0 and (not has_non_blank_r_row_extra_field)
                needed = min_records + 1 if potential_title else min_records
                if has_leading_hash:
                    needed = max(needed, 3)
                if not has_data_numeric:
                    needed = max(needed, 3)
                if hash_ambiguous or r_row_names_ambiguous:
                    needed = max(needed, _DETECTOR_SAMPLE_MAX_RECORDS)
                if title_ambiguous:
                    needed = max(needed, _DETECTOR_SAMPLE_MAX_RECORDS + 1)
                if complete_records >= needed:
                    return True
            at_field_start = True
            record_has_content = False
            record_field_count = 1
            record_has_numeric = False
            current_field_non_blank = False
            i += 1
            continue
        if active_delim is not None and ch == active_delim:
            _flush_field_numeric()
            at_field_start = True
            record_has_content = True
            record_field_count += 1
            current_field_non_blank = False
            i += 1
            continue
        if not ch.isspace():
            record_has_content = True
            current_field_non_blank = True
        if not field_too_long:
            if len(field_chars) < 40:
                field_chars.append(ch)
            else:
                field_too_long = True
        at_field_start = False
        i += 1
    return False


def _read_bounded_prefix_bytes(csv_path: pathlib.Path, is_gzip: bool, max_bytes: int) -> tuple[bytes, bool]:
    if not is_gzip:
        file_size = csv_path.stat().st_size
        with csv_path.open("rb") as fh:
            data = fh.read(max_bytes)
        return data, file_size > len(data)
    try:
        chunks: list[bytes] = []
        total = 0
        truncated = False
        with gzip.open(csv_path, "rb") as gz:
            while total <= max_bytes:
                to_read = min(256 * 1024, (max_bytes + 1) - total)
                chunk = gz.read(to_read)
                if not chunk:
                    break
                if total + len(chunk) > max_bytes:
                    keep = max_bytes - total
                    if keep > 0:
                        chunks.append(chunk[:keep])
                        total += keep
                    truncated = True
                    break
                chunks.append(chunk)
                total += len(chunk)
        return b"".join(chunks), truncated
    except SystemExit:
        raise
    except Exception as exc:
        _fail(f"failed to decompress gzip tabular file {csv_path}: {exc}")
        return b"", False


def _read_tabular_prefix_decoded(
    csv_path: pathlib.Path,
    force_encoding: str | None = None,
) -> tuple[str, str, bool, bool]:
    is_gzip = _is_gzip_file(csv_path)
    last_text = ""
    last_enc = force_encoding or "utf-8"
    last_trunc = False
    for limit in _ADAPTIVE_SAMPLE_STEPS:
        raw, was_truncated = _read_bounded_prefix_bytes(csv_path, is_gzip, limit)
        text, enc = _decode_prefix_bytes(raw, was_truncated, force_encoding)
        last_text, last_enc, last_trunc = text, enc, was_truncated
        if not was_truncated or _has_enough_logical_tabular_records(text, 2):
            break
    return last_text, last_enc, is_gzip, last_trunc


def _iter_delimited_records_streaming(text_stream, delim: str):
    row: list[str] = []
    field_chars: list[str] = []
    field_len = 0
    in_quotes = False
    field_started_quoted = False
    field_closed_quote = False
    row_had_quoted_field = False
    emitted_rows = 0
    carry = ""

    def _emit_if_non_blank(r: list[str], had_q: bool) -> bool:
        return had_q or not (len(r) == 1 and r[0].strip() == "")

    while True:
        chunk = text_stream.read(256 * 1024)
        is_eof = not chunk
        buf = carry + chunk if carry else chunk
        carry = ""

        # Fast path when no quotes are active or present in buf
        if not in_quotes and not field_started_quoted and not field_closed_quote and not row and not field_chars and '"' not in buf:
            if not buf:
                if is_eof:
                    break
                continue
            if not is_eof:
                last_nl = buf.rfind("\\n")
                last_cr = buf.rfind("\\r")
                cut = max(last_nl, last_cr)
                if cut == -1:
                    if len(buf) > _MAX_TABULAR_FIELD_CHARS and delim not in buf:
                        raise ValueError(f"field exceeds maximum size of {_MAX_TABULAR_FIELD_CHARS} characters")
                    carry = buf
                    continue
                if cut == last_cr and cut == len(buf) - 1:
                    carry = buf[cut:]
                    buf = buf[:cut]
                else:
                    carry = buf[cut + 1 :]
                    buf = buf[: cut + 1]
            norm = buf.replace("\\r\\n", "\\n").replace("\\r", "\\n")
            if norm.endswith("\\n"):
                norm = norm[:-1]
            for line in norm.split("\\n"):
                if delim not in line and line.strip() == "":
                    continue
                fields = line.split(delim)
                for cell in fields:
                    if len(cell) > _MAX_TABULAR_FIELD_CHARS:
                        raise ValueError(f"field exceeds maximum size of {_MAX_TABULAR_FIELD_CHARS} characters")
                emitted_rows += 1
                yield fields
            if is_eof:
                break
            continue

        i = 0
        n = len(buf)
        while i < n:
            if in_quotes:
                q = buf.find('"', i)
                if q == -1:
                    seg = buf[i:]
                    field_len += len(seg)
                    if field_len > _MAX_TABULAR_FIELD_CHARS:
                        raise ValueError(f"quoted field exceeds maximum size of {_MAX_TABULAR_FIELD_CHARS} characters")
                    field_chars.append(seg)
                    i = n
                    break
                if q > i:
                    seg = buf[i:q]
                    field_len += len(seg)
                    if field_len > _MAX_TABULAR_FIELD_CHARS:
                        raise ValueError(f"quoted field exceeds maximum size of {_MAX_TABULAR_FIELD_CHARS} characters")
                    field_chars.append(seg)
                    i = q
                if i + 1 >= n and not is_eof:
                    carry = buf[i:]
                    break
                if i + 1 < n and buf[i + 1] == '"':
                    field_len += 1
                    if field_len > _MAX_TABULAR_FIELD_CHARS:
                        raise ValueError(f"quoted field exceeds maximum size of {_MAX_TABULAR_FIELD_CHARS} characters")
                    field_chars.append('"')
                    i += 2
                    continue
                in_quotes = False
                field_closed_quote = True
                i += 1
                continue
            ch = buf[i]
            if field_closed_quote:
                if ch == delim:
                    row.append("".join(field_chars))
                    field_chars = []
                    field_len = 0
                    field_started_quoted = False
                    field_closed_quote = False
                    i += 1
                    continue
                if ch in ("\\r", "\\n"):
                    if ch == "\\r" and i + 1 >= n and not is_eof:
                        carry = buf[i:]
                        break
                    row.append("".join(field_chars))
                    field_chars = []
                    field_len = 0
                    field_started_quoted = False
                    field_closed_quote = False
                    if _emit_if_non_blank(row, row_had_quoted_field):
                        emitted_rows += 1
                        yield row
                    row = []
                    row_had_quoted_field = False
                    if ch == "\\r" and i + 1 < n and buf[i + 1] == "\\n":
                        i += 2
                    else:
                        i += 1
                    continue
                if ch == " " or (delim != "\\t" and ch == "\\t"):
                    i += 1
                    continue
                raise ValueError(f"unexpected character {ch!r} after closing quote")
            if ch == '"':
                if not field_chars and not field_started_quoted:
                    if delim != "\\t":
                        in_quotes = True
                        field_started_quoted = True
                        row_had_quoted_field = True
                        i += 1
                        continue
                    verdict = _check_quoted_tsv_field_start_stream(buf, i, is_eof)
                    if verdict == "need-more":
                        carry = buf[i:]
                        break
                    if verdict == "too-large":
                        raise ValueError(f"quoted field exceeds maximum size of {_MAX_TABULAR_FIELD_CHARS} characters")
                    if verdict == "unclosed":
                        raise ValueError(f"unclosed quoted field (row {emitted_rows + 1})")
                    if verdict == "yes":
                        in_quotes = True
                        field_started_quoted = True
                        row_had_quoted_field = True
                        i += 1
                        continue
                elif delim != "\\t":
                    raise ValueError("unexpected quote inside unquoted field")
                field_len += 1
                if field_len > _MAX_TABULAR_FIELD_CHARS:
                    raise ValueError(f"field exceeds maximum size of {_MAX_TABULAR_FIELD_CHARS} characters")
                field_chars.append(ch)
                i += 1
                continue
            if ch == delim:
                row.append("".join(field_chars))
                field_chars = []
                field_len = 0
                field_started_quoted = False
                i += 1
                continue
            if ch in ("\\r", "\\n"):
                if ch == "\\r" and i + 1 >= n and not is_eof:
                    carry = buf[i:]
                    break
                row.append("".join(field_chars))
                field_chars = []
                field_len = 0
                field_started_quoted = False
                if _emit_if_non_blank(row, row_had_quoted_field):
                    emitted_rows += 1
                    yield row
                row = []
                row_had_quoted_field = False
                if ch == "\\r" and i + 1 < n and buf[i + 1] == "\\n":
                    i += 2
                else:
                    i += 1
                continue
            field_len += 1
            if field_len > _MAX_TABULAR_FIELD_CHARS:
                raise ValueError(f"field exceeds maximum size of {_MAX_TABULAR_FIELD_CHARS} characters")
            field_chars.append(ch)
            i += 1

        if is_eof:
            break

    if in_quotes:
        raise ValueError(f"unclosed quoted field (row {emitted_rows + 1})")
    if field_chars or row or field_started_quoted:
        row.append("".join(field_chars))
        if _emit_if_non_blank(row, row_had_quoted_field):
            yield row


def _is_simple_numeric(cell: str) -> bool:
    trimmed = (cell or "").strip()
    return bool(trimmed) and bool(_SIMPLE_NUMERIC_RE.match(trimmed))


def _looks_like_question_header_cell(cell: str) -> bool:
    trimmed = (cell or "").strip()
    if not trimmed or len(trimmed) > 48 or not trimmed.endswith("?"):
        return False
    if "." in trimmed or "!" in trimmed:
        return False
    words = trimmed.split()
    return 1 <= len(words) <= 5


def _looks_like_prose_header_cell(cell: str, allow_abbreviated: bool = True) -> bool:
    trimmed = (cell or "").strip()
    if not trimmed:
        return False
    words = trimmed.split()
    if len(words) < 2:
        return False
    if trimmed.endswith("?"):
        if allow_abbreviated and _looks_like_question_header_cell(trimmed):
            return False
        return True
    if trimmed.endswith("!"):
        return True
    if trimmed.endswith("."):
        if allow_abbreviated and len(trimmed) <= 36 and len(words) <= 4 and not _PROSE_CLAUSE_WORD_RE.search(trimmed) and _ABBREV_END_RE.match(words[-1]):
            return False
        return True
    return False


def _row_looks_like_header(cells: list[str]) -> bool:
    if not cells:
        return False
    non_empty = [c.strip() for c in cells if c.strip()]
    if not non_empty or all(_is_simple_numeric(c) for c in non_empty):
        return False
    avg_words = sum(len(c.strip().split()) for c in cells) / len(cells)
    if avg_words > 5:
        return False
    for c in cells:
        t = c.strip()
        if _looks_like_prose_header_cell(t):
            return False
        if len(t) > 60 and len(t.split()) >= 6:
            return False
    return True


def _parse_records_for_delim(text: str, delim: str) -> list[list[str]]:
    return _parse_delimited_records(text, delim)


def _scan_leading_hash_lines(clean_text: str) -> tuple[int, int | None]:
    pos = 0
    hash_lines = 0
    last_hash_start: int | None = None
    n = len(clean_text)
    while pos < n and hash_lines < _MAX_LEADING_HASH_LINES:
        end = pos
        while end < n and clean_text[end] not in ("\\n", "\\r"):
            end += 1
        trimmed = clean_text[pos:end].strip()
        next_pos = end
        if next_pos < n:
            if clean_text[next_pos] == "\\r" and next_pos + 1 < n and clean_text[next_pos + 1] == "\\n":
                next_pos += 2
            else:
                next_pos += 1
        if not trimmed:
            pos = next_pos
            continue
        if trimmed.startswith("#"):
            last_hash_start = pos
            pos = next_pos
            hash_lines += 1
            continue
        break
    return pos, last_hash_start


def _find_next_line_start(text: str, start: int) -> int | None:
    i = start
    n = len(text)
    while i < n and text[i] not in ("\\n", "\\r"):
        i += 1
    if i >= n:
        return None
    if text[i] == "\\r" and i + 1 < n and text[i + 1] == "\\n":
        return i + 2
    return i + 1


def _eval_delim_sample(sample: str, delim: str):
    try:
        records = _parse_records_for_delim(sample, delim)
    except Exception:
        return None
    if not records:
        return None
    header_row = records[0]
    header_cols = len(header_row)
    data_rows = records[1:]
    exact_consistent = sum(1 for r in records if len(r) == header_cols)
    exact_ratio = exact_consistent / len(records)
    if data_rows and header_cols >= 1:
        r_rows = [r for r in data_rows if len(r) == header_cols + 1]
        r_matches = len(r_rows)
        r_ratio = r_matches / len(data_rows)
        is_trailing_empty = r_matches > 0 and all((r[-1] or "").strip() == "" for r in r_rows)
        is_decimal_comma_single_col = (
            delim == ","
            and header_cols == 1
            and r_matches > 0
            and all(
                len(r) != 2
                or (
                    bool(re.match(r"^-?\\d+$", (r[0] or "").strip()))
                    and bool(re.match(r"^\\d+$", (r[1] or "").strip()))
                )
                for r in data_rows
            )
            and not any(line.lstrip().startswith('"') for line in sample.splitlines()[1:])
        )
        if r_ratio >= 0.9 and not is_trailing_empty and not is_decimal_comma_single_col and _row_looks_like_header(header_row) and (header_cols < 2 or exact_ratio < 0.9):
            return {
                "delim": delim,
                "header_cols": header_cols,
                "data_cols": header_cols + 1,
                "row_count": len(records),
                "ratio": r_ratio,
                "has_multi": (header_cols + 1) >= 2,
                "has_r_row_names": True,
                "records": records,
            }
    return {
        "delim": delim,
        "header_cols": header_cols,
        "data_cols": header_cols,
        "row_count": len(records),
        "ratio": exact_ratio,
        "has_multi": header_cols >= 2,
        "has_r_row_names": False,
        "records": records,
    }


def _slice_str_to_max_utf8_bytes(text: str, max_bytes: int) -> tuple[str, bool]:
    if len(text) * 4 <= max_bytes:
        return text, False
    encoded = text.encode("utf-8")
    if len(encoded) <= max_bytes:
        return text, False
    cut = max_bytes
    while cut > 0 and (encoded[cut] & 0xC0) == 0x80:
        cut -= 1
    return encoded[:cut].decode("utf-8"), True


def _detect_tabular_layout(
    clean_text: str,
    csv_path: pathlib.Path,
    explicit_delim: str | None = None,
    was_truncated: bool = False,
) -> tuple[str, int, bool]:
    clean_text, hit_byte_cap = _slice_str_to_max_utf8_bytes(clean_text, _ADAPTIVE_SAMPLE_MAX_BYTES)
    was_truncated = was_truncated or hit_byte_cap
    lower_name = str(csv_path).lower()
    if lower_name.endswith(".gz"):
        lower_name = lower_name[:-3]
    hint = explicit_delim if explicit_delim is not None else ("\\t" if (lower_name.endswith(".tsv") or lower_name.endswith(".tab")) else ",")
    body_start, last_hash_start = _scan_leading_hash_lines(clean_text)
    delims_to_try = (explicit_delim,) if explicit_delim is not None else _SUPPORTED_DELIMITERS
    candidates = []

    def _sample_max_chars(offset: int) -> int:
        return max(64 * 1024, len(clean_text) - offset)

    for delim in delims_to_try:
        chosen = None
        if last_hash_start is not None:
            sample_h = _slice_sample_for_sniffing(
                clean_text[last_hash_start:],
                _DETECTOR_SAMPLE_MAX_RECORDS,
                _sample_max_chars(last_hash_start),
                was_truncated,
                delim,
            )
            ev_h = _eval_delim_sample(sample_h, delim)
            if ev_h and not ev_h["has_r_row_names"] and ev_h["has_multi"] and ev_h["row_count"] >= 2 and ev_h["ratio"] >= 0.9:
                h_row = ev_h["records"][0]
                d_rows = ev_h["records"][1:]
                d_row = d_rows[0]
                first_hash_cell = (h_row[0] or "").strip() if h_row else ""
                hash_first_looks_like_comment = (
                    first_hash_cell == "#"
                    or first_hash_cell.startswith("##")
                    or bool(re.match(r"^#\\s", first_hash_cell))
                    or (":" in first_hash_cell)
                    or ("=" in first_hash_cell)
                )
                first_has_num = any(_is_simple_numeric(c) for c in d_row)
                later_has_num = any(_is_simple_numeric(c) for row in d_rows[1:] for c in row)
                first_has_missing = any(_is_missing(c) for c in d_row)
                first_looks_like_hdr = (
                    hash_first_looks_like_comment
                    and (not first_has_num)
                    and later_has_num
                    and (not first_has_missing)
                    and _row_looks_like_header(d_row)
                )
                if not any(_is_simple_numeric(c) for c in h_row) and not first_looks_like_hdr and _row_looks_like_header(h_row):
                    chosen = (ev_h, last_hash_start, False)

        sample_d = _slice_sample_for_sniffing(
            clean_text[body_start:],
            _DETECTOR_SAMPLE_MAX_RECORDS,
            _sample_max_chars(body_start),
            was_truncated,
            delim,
        )
        ev_d = _eval_delim_sample(sample_d, delim)
        first_end = _find_next_line_start(clean_text, body_start)
        first_line = (
            clean_text[body_start:first_end].rstrip("\\r\\n")
            if (first_end is not None and first_end < len(clean_text))
            else ""
        )

        if chosen is None and ev_d and ev_d["has_r_row_names"] and ev_d["has_multi"] and ev_d["row_count"] >= 2 and ev_d["ratio"] >= 0.9:
            prefer_r_row_names = ev_d["header_cols"] >= 2
            if not prefer_r_row_names:
                row0_cell = (ev_d["records"][0][0] or "").strip() if ev_d["records"] and ev_d["records"][0] else ""
                row1 = ev_d["records"][1] if len(ev_d["records"]) > 1 else []
                later_rows = ev_d["records"][2:]
                row1_has_num = any(_is_simple_numeric(c) for c in row1)
                row1_has_missing = any(_is_missing(c) for c in row1)
                row1_looks_like_hdr = (not row1_has_num) and (not row1_has_missing) and _row_looks_like_header(row1)
                later_has_num = any(_is_simple_numeric(c) for row in later_rows for c in row)
                row0_words = row0_cell.split()
                row0_looks_like_title = (
                    len(row0_words) >= 3
                    or _looks_like_prose_header_cell(row0_cell, allow_abbreviated=False)
                    or (len(row0_words) >= 2 and bool(_TITLE_METADATA_TOKEN_RE.search(row0_cell)))
                )
                row1_first_cell = (row1[0] or "").strip() if row1 else ""
                row2_first_cell = (later_rows[0][0] or "").strip() if later_rows and later_rows[0] else ""
                row3_first_cell = (later_rows[1][0] or "").strip() if len(later_rows) > 1 and later_rows[1] else ""
                row1_first_looks_like_entity_id = bool(_ENTITY_ROW_ID_RE.match(row1_first_cell)) and (
                    (not later_rows)
                    or (not later_has_num)
                    or bool(_ENTITY_ROW_ID_RE.match(row2_first_cell))
                )
                later_rows_start_with_entity_ids = (
                    bool(later_rows)
                    and bool(_ENTITY_ROW_ID_RE.match(row2_first_cell))
                    and (len(later_rows) < 2 or bool(_ENTITY_ROW_ID_RE.match(row3_first_cell)))
                )
                prefer_r_row_names = (
                    (not row1_looks_like_hdr)
                    or row1_first_looks_like_entity_id
                    or ((not later_has_num) and (not row0_looks_like_title) and (not later_rows_start_with_entity_ids))
                )
            if prefer_r_row_names:
                chosen = (ev_d, body_start, False)

        if chosen is None and first_end is not None and first_end < len(clean_text):
            try:
                fl_recs = _parse_records_for_delim(first_line, delim)
                is_single_title = len(fl_recs) == 1 and len(fl_recs[0]) == 1 and (delim not in first_line)
            except Exception:
                is_single_title = False
            if is_single_title:
                sample_t = _slice_sample_for_sniffing(
                    clean_text[first_end:],
                    _DETECTOR_SAMPLE_MAX_RECORDS,
                    _sample_max_chars(first_end),
                    was_truncated,
                    delim,
                )
                ev_t = _eval_delim_sample(sample_t, delim)
                if ev_t and ev_t["has_multi"] and ev_t["row_count"] >= 2 and ev_t["ratio"] >= 0.9:
                    t_hdr = ev_t["records"][0]
                    t_data = ev_t["records"][1:]
                    t_hdr_has_missing = any((c or "").strip() and _is_missing(c) for c in t_hdr)
                    if (
                        not any(_is_simple_numeric(c) for c in t_hdr)
                        and not t_hdr_has_missing
                        and _row_looks_like_header(t_hdr)
                        and (any(_is_simple_numeric(c) for row in t_data for c in row) or len(t_data) >= 2)
                    ):
                        chosen = (ev_t, first_end, True)

        if chosen is None and ev_d:
            chosen = (ev_d, body_start, False)

        if chosen is not None and chosen[0]["has_multi"]:
            ev_c, off_c, skipped_title = chosen
            full = 1 if (ev_c["row_count"] >= 2 and ev_c["ratio"] == 1.0) else 0
            keep_row0 = 0 if skipped_title else 1
            no_r_row = 0 if ev_c["has_r_row_names"] else 1
            candidates.append((full, ev_c["ratio"], keep_row0, no_r_row, ev_c["data_cols"], 1 if delim == hint else 0, delim, off_c, ev_c["has_r_row_names"]))

    if not candidates:
        return hint, body_start, False
    candidates.sort(key=lambda item: (item[0], item[1], item[2], item[3], item[4], item[5]), reverse=True)
    best = candidates[0]
    return best[6], best[7], best[8]


def _sniff_delimiter(sample_text: str, csv_path: pathlib.Path) -> str:
    clean = sample_text[1:] if sample_text.startswith("\\ufeff") else sample_text
    delim, _offset, _has_r = _detect_tabular_layout(clean, csv_path, None)
    return delim


class _LeadingBomStripStream:
    def __init__(self, inner, skip_chars: int, skip_lines: int = 0):
        self._inner = inner
        self._skip = max(0, skip_chars)
        self._skip_lines = max(0, skip_lines)
        self._pending_cr = False
        self._seen_first = False

    def _consume_prefix(self, chunk: str) -> str:
        if not self._seen_first:
            self._seen_first = True
            if chunk.startswith("\\ufeff"):
                chunk = chunk[1:]
        if self._skip_lines > 0:
            i = 0
            n = len(chunk)
            if self._pending_cr:
                self._pending_cr = False
                if i < n and chunk[i] == "\\n":
                    i += 1
            while self._skip_lines > 0 and i < n:
                ch = chunk[i]
                if ch == "\\n":
                    self._skip_lines -= 1
                    i += 1
                elif ch == "\\r":
                    self._skip_lines -= 1
                    if i + 1 < n:
                        i += 2 if chunk[i + 1] == "\\n" else 1
                    else:
                        self._pending_cr = True
                        i += 1
                else:
                    i += 1
            chunk = chunk[i:]
        elif self._pending_cr:
            self._pending_cr = False
            if chunk.startswith("\\n"):
                chunk = chunk[1:]
        if self._skip > 0:
            if len(chunk) <= self._skip:
                self._skip -= len(chunk)
                return ""
            chunk = chunk[self._skip :]
            self._skip = 0
        return chunk

    def read(self, size: int = -1) -> str:
        while True:
            chunk = self._inner.read(size)
            if not chunk:
                return ""
            chunk = self._consume_prefix(chunk)
            if chunk:
                return chunk

    def __iter__(self):
        return self

    def __next__(self) -> str:
        while True:
            line = self._inner.readline()
            if not line:
                raise StopIteration
            line = self._consume_prefix(line)
            if line:
                return line


def _extract_table_layout_params(params: dict) -> dict:
    out: dict = {}
    if "table_delimiter" in params and params["table_delimiter"] is not None:
        delim = params["table_delimiter"]
        if not isinstance(delim, str) or delim not in _SUPPORTED_DELIMITERS:
            _fail(f"unsupported table_delimiter {delim!r}; expected one of {', '.join(_SUPPORTED_DELIMITERS)}")
        out["table_delimiter"] = delim
    if "table_skip_lines" in params and params["table_skip_lines"] is not None:
        skip = params["table_skip_lines"]
        if isinstance(skip, bool) or not isinstance(skip, int) or skip < 0:
            _fail(f"table_skip_lines must be a non-negative integer (got {skip!r})")
        out["table_skip_lines"] = skip
    if "table_has_r_row_names" in params and params["table_has_r_row_names"] is not None:
        has_r = params["table_has_r_row_names"]
        if not isinstance(has_r, bool):
            _fail(f"table_has_r_row_names must be a boolean (got {has_r!r})")
        out["table_has_r_row_names"] = has_r
    if "table_headers" in params and params["table_headers"] is not None:
        hdrs = params["table_headers"]
        if not isinstance(hdrs, list) or not hdrs or not all(isinstance(h, str) and h for h in hdrs):
            _fail("table_headers must be a non-empty list of non-empty strings")
        out["table_headers"] = hdrs
    return out


def _read_delimited_rows(
    csv_path: pathlib.Path,
    required_columns: list[str],
    delimiter: str | None = None,
    keep_all_columns: bool = False,
    table_layout: dict | None = None,
) -> list[dict[str, str]]:
    layout = table_layout or {}
    explicit_delim = layout.get("table_delimiter") if layout.get("table_delimiter") is not None else delimiter
    explicit_skip_lines = layout.get("table_skip_lines")
    explicit_has_r = layout.get("table_has_r_row_names")
    explicit_headers = layout.get("table_headers")
    if explicit_delim is not None and explicit_delim not in _SUPPORTED_DELIMITERS:
        _fail(f"unsupported delimiter {explicit_delim!r}; expected one of {', '.join(_SUPPORTED_DELIMITERS)}")

    def _run_stream_pass(force_encoding: str | None = None) -> list[dict[str, str]]:
        prefix_text, encoding, is_gzip, was_truncated = _read_tabular_prefix_decoded(csv_path, force_encoding)
        if explicit_delim is not None and explicit_skip_lines is not None:
            resolved_delim = explicit_delim
            body_offset = 0
            skip_lines = explicit_skip_lines
            has_r_row_names = bool(explicit_has_r) if explicit_has_r is not None else False
        else:
            det_delim, det_offset, det_has_r = _detect_tabular_layout(
                prefix_text,
                csv_path,
                explicit_delim,
                was_truncated,
            )
            resolved_delim = explicit_delim if explicit_delim is not None else det_delim
            if explicit_skip_lines is not None:
                body_offset = 0
                skip_lines = explicit_skip_lines
            else:
                body_offset = det_offset
                skip_lines = 0
            has_r_row_names = explicit_has_r if explicit_has_r is not None else det_has_r
        table_fmt = "TSV" if resolved_delim == "\\t" else "CSV"
        rows: list[dict[str, str]] = []
        headers: list[str] | None = None
        selected_indices: list[tuple[int, str]] = []
        expected_col_count = 0
        row_num = 1
        compressed_size = csv_path.stat().st_size if is_gzip else 0

        raw_handle = None
        try:
            if is_gzip:
                gz_fh = gzip.open(csv_path, "rb")
                guarded = _GzipBombGuardedReader(gz_fh, csv_path, compressed_size)
                bin_stream = io.BufferedReader(guarded, buffer_size=256 * 1024)
            else:
                bin_stream = csv_path.open("rb", buffering=256 * 1024)
            raw_handle = bin_stream
            text_wrapper = io.TextIOWrapper(bin_stream, encoding=encoding, errors="strict", newline="")
            text_stream = _LeadingBomStripStream(text_wrapper, body_offset, skip_lines=skip_lines)
            records_iter = _iter_delimited_records_streaming(text_stream, resolved_delim)
            for rec in records_iter:
                if headers is None:
                    raw_hdr = [_R_ROW_NAME_HEADER, *rec] if has_r_row_names else rec
                    headers = _normalize_headers(raw_hdr)
                    if explicit_headers is not None and headers != explicit_headers:
                        _fail(
                            f"{table_fmt} file {csv_path} resolved headers {headers!r} do not match expected table_headers {explicit_headers!r}"
                        )
                    expected_col_count = len(headers)
                    missing = [col for col in required_columns if col not in headers]
                    if missing:
                        _fail(f"missing required {table_fmt} column(s): {', '.join(missing)}")
                    if keep_all_columns:
                        selected_indices = list(enumerate(headers))
                    else:
                        req_set = set(required_columns)
                        selected_indices = [(idx, col) for idx, col in enumerate(headers) if col in req_set]
                    continue
                row_num += 1
                if len(rec) != expected_col_count:
                    _fail(
                        f"{table_fmt} file {csv_path} row {row_num} has {len(rec)} columns; expected {expected_col_count}"
                    )
                rows.append({col: rec[idx] for idx, col in selected_indices})
        except UnicodeDecodeError:
            if encoding == "utf-8" and force_encoding is None:
                raise
            _fail(f"unable to decode {table_fmt} file {csv_path} as {encoding}")
        except ValueError as exc:
            _fail(f"malformed {table_fmt} file {csv_path}: {exc}")
        finally:
            if raw_handle is not None:
                try:
                    raw_handle.close()
                except Exception:
                    pass

        if headers is None:
            _fail(f"{table_fmt} file has no header row: {csv_path}")
        if not rows:
            _fail(f"{table_fmt} file has no data rows: {csv_path}")
        return rows

    try:
        return _run_stream_pass()
    except UnicodeDecodeError:
        return _run_stream_pass("cp1252")


def _read_csv_rows(
    csv_path: pathlib.Path,
    required_columns: list[str],
    delimiter: str | None = None,
    keep_all_columns: bool = False,
    table_layout: dict | None = None,
) -> list[dict[str, str]]:
    return _read_delimited_rows(
        csv_path,
        required_columns,
        delimiter,
        keep_all_columns=keep_all_columns,
        table_layout=table_layout,
    )


def _to_float(raw: str, col_name: str, row_idx: int) -> float:
    text = (raw or "").strip()
    if "_" in text:
        _fail(f"non-numeric value {raw!r} in column {col_name!r} at row {row_idx}")
    try:
        val = float(text)
    except ValueError:
        _fail(f"non-numeric value {raw!r} in column {col_name!r} at row {row_idx}")
    if not math.isfinite(val):
        _fail(f"non-finite value {raw!r} in column {col_name!r} at row {row_idx}")
    return val


def _to_float_or_none(raw: str | None, col_name: str, row_idx: int) -> float | None:
    if _is_missing(raw):
        return None
    return _to_float(raw or "", col_name, row_idx)


def _to_decimal_or_none(raw: str | None, col_name: str, row_idx: int) -> decimal.Decimal | None:
    if _is_missing(raw):
        return None
    text = (raw or "").strip()
    if "_" in text:
        _fail(f"non-numeric value {raw!r} in column {col_name!r} at row {row_idx}")
    try:
        val = decimal.Decimal(text)
    except decimal.InvalidOperation:
        _fail(f"non-numeric value {raw!r} in column {col_name!r} at row {row_idx}")
    if not val.is_finite():
        _fail(f"non-finite value {raw!r} in column {col_name!r} at row {row_idx}")
    return val


def _betacf(a: float, b: float, x: float) -> float:
    max_iter = 500
    eps = 3e-14
    fpmin = 1e-300
    qab = a + b
    qap = a + 1.0
    qam = a - 1.0
    c = 1.0
    d = 1.0 - qab * x / qap
    if abs(d) < fpmin:
        d = fpmin
    d = 1.0 / d
    h = d
    for m in range(1, max_iter + 1):
        m2 = 2 * m
        aa = m * (b - m) * x / ((qam + m2) * (a + m2))
        d = 1.0 + aa * d
        if abs(d) < fpmin:
            d = fpmin
        c = 1.0 + aa / c
        if abs(c) < fpmin:
            c = fpmin
        d = 1.0 / d
        h *= d * c
        aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2))
        d = 1.0 + aa * d
        if abs(d) < fpmin:
            d = fpmin
        c = 1.0 + aa / c
        if abs(c) < fpmin:
            c = fpmin
        d = 1.0 / d
        delta = d * c
        h *= delta
        if abs(delta - 1.0) < eps:
            break
    return h


def _reg_inc_beta(a: float, b: float, x: float, one_minus_x: float | None = None) -> float:
    omx = (1.0 - x) if one_minus_x is None else one_minus_x
    if x <= 0.0:
        return 0.0
    if x >= 1.0 or omx <= 0.0:
        return 1.0
    log_bt = (
        math.lgamma(a + b)
        - math.lgamma(a)
        - math.lgamma(b)
        + a * math.log(x)
        + b * math.log(omx)
    )
    bt = math.exp(log_bt)
    if x < (a + 1.0) / (a + b + 2.0):
        return bt * _betacf(a, b, x) / a
    return 1.0 - bt * _betacf(b, a, omx) / b


def _student_t_two_sided_p(t: float, df: float) -> float:
    if t <= 0.0:
        return 1.0
    t_sq = t * t
    denom = df + t_sq
    return _reg_inc_beta(0.5 * df, 0.5, df / denom, t_sq / denom)


def _t_critical(df: float, alpha: float = 0.05) -> float:
    if not math.isfinite(alpha) or alpha <= 0.0 or alpha >= 1.0:
        _fail(f"alpha must be strictly between 0 and 1 (got {alpha!r})")
    if not math.isfinite(df) or df <= 0.0:
        _fail(f"degrees of freedom must be a positive finite number (got {df!r})")
    lo = 0.0
    hi = 1.0
    while _student_t_two_sided_p(hi, df) > alpha:
        lo = hi
        hi *= 2.0
        if hi > 1e150:
            _fail(f"failed to bracket Student-t critical value for df={df}, alpha={alpha}")
    for _ in range(200):
        mid = 0.5 * (lo + hi)
        if _student_t_two_sided_p(mid, df) > alpha:
            lo = mid
        else:
            hi = mid
        if hi - lo <= 1e-13 * max(1.0, hi):
            break
    return 0.5 * (lo + hi)


def _welch_diff_ci(vals_a: list[float], vals_b: list[float], alpha: float = 0.05) -> tuple[float, float, float, bool]:
    n_a, n_b = len(vals_a), len(vals_b)
    if n_a == 0 or n_b == 0:
        return 0.0, 0.0, 0.0, False
    mean_a = statistics.fmean(vals_a)
    mean_b = statistics.fmean(vals_b)
    diff = mean_a - mean_b
    if n_a < 2 or n_b < 2:
        return diff, diff, diff, False
    var_a = statistics.variance(vals_a)
    var_b = statistics.variance(vals_b)
    se_sq = var_a / n_a + var_b / n_b
    if se_sq <= 0.0:
        return diff, diff, diff, abs(diff) > 0.0
    se = math.sqrt(se_sq)
    denom = ((var_a / n_a) ** 2) / (n_a - 1) + ((var_b / n_b) ** 2) / (n_b - 1)
    df = (se_sq * se_sq) / denom if denom > 0.0 else float(n_a + n_b - 2)
    crit = _t_critical(df, alpha)
    ci_low = diff - crit * se
    ci_high = diff + crit * se
    excludes_zero = (ci_low > 0.0) or (ci_high < 0.0)
    return diff, ci_low, ci_high, excludes_zero


def _paired_diff_ci(diffs: list[float], alpha: float = 0.05) -> tuple[float, float, float, bool]:
    n = len(diffs)
    if n == 0:
        return 0.0, 0.0, 0.0, False
    mean_d = statistics.fmean(diffs)
    if n < 2:
        return mean_d, mean_d, mean_d, False
    sd = statistics.stdev(diffs)
    if sd <= 0.0:
        return mean_d, mean_d, mean_d, abs(mean_d) > 0.0
    se = sd / math.sqrt(n)
    crit = _t_critical(float(n - 1), alpha)
    ci_low = mean_d - crit * se
    ci_high = mean_d + crit * se
    excludes_zero = (ci_low > 0.0) or (ci_high < 0.0)
    return mean_d, ci_low, ci_high, excludes_zero


def _write_outputs(out_dir: pathlib.Path, payload: dict, svg_markup: str) -> None:
    metrics = payload.get("metrics", {})
    for k, v in metrics.items():
        if isinstance(v, float) and not math.isfinite(v):
            _fail(f"non-finite metric value for {k!r}")
    table = payload.get("table")
    if table is not None:
        key_col = table["keyColumn"]
        seen = set()
        for row in table["rows"]:
            key_val = str(row[key_col])
            if key_val in seen:
                _fail(f"duplicate table key {key_val!r} in keyColumn {key_col!r}")
            seen.add(key_val)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "figure.svg").write_text(svg_markup, encoding="utf-8")
    (out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")
`;

export function createLeaveOneGroupOutScript(): string {
  return `#!/usr/bin/env python3
"""Break-It check: leave-one-group-out stability analysis."""
${PYTHON_COMMON_HELPERS}

def _bootstrap_ci(vals_a: list[float], vals_b: list[float], paired_diffs: list[float] | None, n_boot: int, seed: int) -> tuple[float, float, float, bool]:
    rng = random.Random(seed)
    if paired_diffs is not None:
        n = len(paired_diffs)
        if n < 2:
            d = paired_diffs[0] if n == 1 else 0.0
            return d, d, d, False
        obs = statistics.fmean(paired_diffs)
        boots = sorted(statistics.fmean(rng.choices(paired_diffs, k=n)) for _ in range(n_boot))
    else:
        n_a, n_b = len(vals_a), len(vals_b)
        if n_a < 2 or n_b < 2:
            d = (statistics.fmean(vals_a) if n_a else 0.0) - (statistics.fmean(vals_b) if n_b else 0.0)
            return d, d, d, False
        obs = statistics.fmean(vals_a) - statistics.fmean(vals_b)
        boots = sorted(
            statistics.fmean(rng.choices(vals_a, k=n_a)) - statistics.fmean(rng.choices(vals_b, k=n_b))
            for _ in range(n_boot)
        )
    lo_idx = max(0, int(0.025 * (n_boot - 1)))
    hi_idx = min(n_boot - 1, int(0.975 * (n_boot - 1)))
    ci_low, ci_high = boots[lo_idx], boots[hi_idx]
    return obs, ci_low, ci_high, (ci_low > 0.0) or (ci_high < 0.0)


def _evaluate_subset(rows: list[dict], cond_col: str, val_col: str, group_a: str, group_b: str, pair_col: str | None, ci_method: str, n_boot: int, seed: int):
    vals_a: list[float] = []
    vals_b: list[float] = []
    paired_map: dict[str, dict[str, list[float]]] = collections.defaultdict(lambda: {"a": [], "b": []})
    for row in rows:
        cond = row[cond_col].strip()
        val = row["_val"]
        if cond == group_a:
            vals_a.append(val)
            if pair_col:
                paired_map[row[pair_col].strip()]["a"].append(val)
        elif cond == group_b:
            vals_b.append(val)
            if pair_col:
                paired_map[row[pair_col].strip()]["b"].append(val)
    paired_diffs: list[float] | None = None
    if pair_col:
        paired_diffs = [
            statistics.fmean(bucket["a"]) - statistics.fmean(bucket["b"])
            for bucket in paired_map.values()
            if bucket["a"] and bucket["b"]
        ]
    if ci_method == "bootstrap":
        diff, ci_low, ci_high, excl = _bootstrap_ci(vals_a, vals_b, paired_diffs, n_boot, seed)
    elif paired_diffs is not None:
        diff, ci_low, ci_high, excl = _paired_diff_ci(paired_diffs)
    else:
        diff, ci_low, ci_high, excl = _welch_diff_ci(vals_a, vals_b)
    evaluable = (len(paired_diffs) >= 2) if paired_diffs is not None else (len(vals_a) >= 2 and len(vals_b) >= 2)
    return len(vals_a), len(vals_b), diff, ci_low, ci_high, excl, evaluable


def _sign_ok(diff: float, ci_low: float, ci_high: float, expected_sign: str) -> bool:
    if expected_sign == "positive":
        return diff > 0.0 and ci_low > 0.0
    return diff < 0.0 and ci_high < 0.0


def _render_forest_svg(entries: list[dict], expected_sign: str) -> str:
    width = 640
    row_h = 30
    top_pad = 44
    bottom_pad = 42
    left_pad = 175
    right_pad = 36
    height = top_pad + len(entries) * row_h + bottom_pad
    vals = [0.0]
    for e in entries:
        vals.extend([e["diff"], e["ci_low"], e["ci_high"]])
    lo = min(vals)
    hi = max(vals)
    span = hi - lo if hi > lo else 1.0
    lo -= span * 0.1
    hi += span * 0.1
    plot_w = width - left_pad - right_pad

    def x_pos(v: float) -> float:
        return left_pad + ((v - lo) / (hi - lo)) * plot_w

    zero_x = x_pos(0.0)
    lines = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" width="{width}" height="{height}">',
        f'<rect width="{width}" height="{height}" fill="#FFFFFF"/>',
        f'<text x="16" y="26" font-family="{FONT_SANS}" font-size="14" font-weight="600" fill="{INK_DARK}">Leave-one-group-out 95% CI (expected: {xml_escape(expected_sign)})</text>',
        f'<line x1="{zero_x:.1f}" y1="{top_pad - 6}" x2="{zero_x:.1f}" y2="{height - bottom_pad}" stroke="{INK_MUTED}" stroke-dasharray="4 3" stroke-width="1.2"/>',
    ]
    for idx, entry in enumerate(entries):
        y = top_pad + idx * row_h + row_h * 0.5
        color = WONG_BLUE if entry["is_baseline"] else (WONG_GREEN if entry["survives"] else WONG_VERMILION)
        x1 = x_pos(entry["ci_low"])
        x2 = x_pos(entry["ci_high"])
        xm = x_pos(entry["diff"])
        label = xml_escape(str(entry["label"]))
        weight = "600" if entry["is_baseline"] else "400"
        lines.append(f'<text x="{left_pad - 10}" y="{y + 4:.1f}" text-anchor="end" font-family="{FONT_SANS}" font-size="11" font-weight="{weight}" fill="{INK_DARK}">{label}</text>')
        lines.append(f'<line x1="{x1:.1f}" y1="{y:.1f}" x2="{x2:.1f}" y2="{y:.1f}" stroke="{color}" stroke-width="2.2"/>')
        lines.append(f'<circle cx="{xm:.1f}" cy="{y:.1f}" r="4.2" fill="{color}"/>')
    axis_y = height - bottom_pad + 8
    lines.append(f'<line x1="{left_pad}" y1="{axis_y - 8}" x2="{width - right_pad}" y2="{axis_y - 8}" stroke="{GRID_LIGHT}" stroke-width="1"/>')
    for tick in [lo, 0.0, hi]:
        tx = x_pos(tick)
        lines.append(f'<text x="{tx:.1f}" y="{axis_y + 10}" text-anchor="middle" font-family="{FONT_SANS}" font-size="10" fill="{INK_MUTED}">{tick:.2f}</text>')
    lines.append("</svg>")
    return "\\n".join(lines)


def main() -> None:
    args = _parse_args()
    params_path = pathlib.Path(args.params)
    params = _load_params(params_path)
    csv_path = _resolve_csv(str(_require_param(params, "input_csv")), params_path)
    group_col = str(_require_param(params, "group_column"))
    cond_col = str(_require_param(params, "condition_column"))
    val_col = str(_require_param(params, "value_column"))
    group_a = str(_require_param(params, "group_a"))
    group_b = str(_require_param(params, "group_b"))
    pair_col = params.get("pair_column")
    expected_sign = str(params.get("expected_sign", "auto"))
    if expected_sign not in ("positive", "negative", "auto"):
        _fail(f"expected_sign must be 'positive', 'negative', or 'auto' (got {expected_sign!r})")
    min_survival = float(params.get("min_survival_fraction", 1.0))
    if not math.isfinite(min_survival) or min_survival < 0.0 or min_survival > 1.0:
        _fail(f"min_survival_fraction must be between 0 and 1 (got {min_survival!r})")
    ci_method = str(params.get("ci_method", "normal"))
    if ci_method not in ("normal", "bootstrap"):
        _fail(f"ci_method must be 'normal' or 'bootstrap' (got {ci_method!r})")
    n_boot = int(params.get("n_bootstrap", 1000))
    if n_boot < 10:
        _fail(f"n_bootstrap must be >= 10 (got {n_boot!r})")
    seed = int(params.get("seed", 42))

    req_cols = [group_col, cond_col, val_col]
    if pair_col:
        req_cols.append(str(pair_col))
    raw_rows = _read_csv_rows(csv_path, req_cols, params.get("delimiter"), table_layout=_extract_table_layout_params(params))

    parsed_rows = []
    for idx, row in enumerate(raw_rows, start=2):
        cond = row[cond_col].strip()
        if cond not in (group_a, group_b):
            continue
        parsed_val = _to_float_or_none(row[val_col], val_col, idx)
        if parsed_val is None:
            continue
        item = dict(row)
        item["_val"] = parsed_val
        parsed_rows.append(item)

    if not parsed_rows:
        _fail(f"no rows matched conditions {group_a!r} or {group_b!r} in column {cond_col!r}")

    groups = sorted({row[group_col].strip() for row in parsed_rows if row[group_col].strip()})
    if len(groups) < 2:
        _fail(f"leave-one-group-out requires at least 2 distinct groups in {group_col!r}; found {len(groups)}")

    b_na, b_nb, b_diff, b_low, b_high, b_excl, b_evaluable = _evaluate_subset(
        parsed_rows, cond_col, val_col, group_a, group_b, str(pair_col) if pair_col else None, ci_method, n_boot, seed
    )
    if b_na == 0 or b_nb == 0:
        _fail(f"both conditions {group_a!r} and {group_b!r} must have observations")

    resolved_sign = expected_sign if expected_sign in ("positive", "negative") else ("positive" if b_diff >= 0.0 else "negative")
    baseline_sig = b_evaluable and b_excl and _sign_ok(b_diff, b_low, b_high, resolved_sign)

    table_rows = []
    plot_entries = [
        {"label": "Baseline (all)", "diff": b_diff, "ci_low": b_low, "ci_high": b_high, "survives": baseline_sig, "is_baseline": True}
    ]
    surviving = 0
    failing_groups = []
    unevaluable_groups = []
    for i, grp in enumerate(groups):
        subset = [r for r in parsed_rows if r[group_col].strip() != grp]
        n_a, n_b, diff, ci_low, ci_high, excl, evaluable = _evaluate_subset(
            subset, cond_col, val_col, group_a, group_b, str(pair_col) if pair_col else None, ci_method, n_boot, seed + i + 1
        )
        ok = evaluable and excl and _sign_ok(diff, ci_low, ci_high, resolved_sign)
        if not evaluable:
            unevaluable_groups.append(grp)
        if ok:
            surviving += 1
        else:
            failing_groups.append(grp)
        table_rows.append({
            "omitted_group": grp,
            "n_a": n_a,
            "n_b": n_b,
            "diff": round(diff, 6),
            "ci_low": round(ci_low, 6),
            "ci_high": round(ci_high, 6),
            "survives": ok,
        })
        plot_entries.append({
            "label": f"Drop {grp}",
            "diff": diff,
            "ci_low": ci_low,
            "ci_high": ci_high,
            "survives": ok,
            "is_baseline": False,
        })

    survival_fraction = surviving / len(groups)
    if not b_evaluable:
        verdict = "inconclusive"
        summary = f"Inconclusive leave-one-group-out check: baseline sample size is insufficient for a 95% CI (n_a={b_na}, n_b={b_nb})."
    elif baseline_sig and (survival_fraction >= min_survival):
        verdict = "supports"
        summary = f"Effect survives leaving out every group ({surviving}/{len(groups)} variants keep {resolved_sign} sign with 95% CI excluding 0)."
    else:
        verdict = "fragile"
        dropped_note = ", ".join(failing_groups[:3]) if failing_groups else "baseline"
        summary = f"Fragile under leave-one-group-out: {surviving}/{len(groups)} variants survive (fails when dropping: {dropped_note})."

    payload = {
        "verdict": verdict,
        "summary": summary,
        "metrics": {
            "baseline_diff": round(b_diff, 6),
            "baseline_ci_low": round(b_low, 6),
            "baseline_ci_high": round(b_high, 6),
            "baseline_significant": baseline_sig,
            "total_groups": len(groups),
            "surviving_groups": surviving,
            "dropped_failing_groups": len(failing_groups),
            "survival_fraction": round(survival_fraction, 6),
            "min_survival_fraction": round(min_survival, 6),
        },
        "table": {
            "keyColumn": "omitted_group",
            "columns": ["omitted_group", "n_a", "n_b", "diff", "ci_low", "ci_high", "survives"],
            "rows": table_rows,
        },
        "figurePath": "figure.svg",
        "details": {
            "break_it_kind": "leave-one-group-out",
            "expected_sign": resolved_sign,
            "ci_method": ci_method,
            "baseline_evaluable": b_evaluable,
            "failing_groups": failing_groups,
            "unevaluable_groups": unevaluable_groups,
        },
    }
    svg = _render_forest_svg(plot_entries, resolved_sign)
    _write_outputs(pathlib.Path(args.out), payload, svg)


if __name__ == "__main__":
    main()
`;
}

export function createCutoffSweepScript(): string {
  return `#!/usr/bin/env python3
"""Break-It check: threshold cutoff sweep with optional nested leave-one-group-out."""
${PYTHON_COMMON_HELPERS}

def _split_and_test(rows: list[dict], cutoff: float, low_op: str, alpha: float) -> tuple[float, float, float, bool, int, int]:
    if low_op == "le":
        low_vals = [r["_val"] for r in rows if r["_thr"] <= cutoff]
        high_vals = [r["_val"] for r in rows if r["_thr"] > cutoff]
    else:
        low_vals = [r["_val"] for r in rows if r["_thr"] < cutoff]
        high_vals = [r["_val"] for r in rows if r["_thr"] >= cutoff]
    diff, ci_low, ci_high, excl = _welch_diff_ci(low_vals, high_vals, alpha)
    return diff, ci_low, ci_high, excl, len(low_vals), len(high_vals)


def _matches_sign(diff: float, ci_low: float, ci_high: float, target_sign: str) -> bool:
    if target_sign == "positive":
        return diff > 0.0 and ci_low > 0.0
    return diff < 0.0 and ci_high < 0.0


def _render_sweep_svg(table_rows: list[dict], cutoffs: list[float]) -> str:
    width = 640
    row_h = 34
    top_pad = 46
    bottom_pad = 36
    left_pad = 190
    right_pad = 84
    height = top_pad + len(table_rows) * row_h + bottom_pad
    bar_max_w = width - left_pad - right_pad
    cutoffs_label = ", ".join(f"{c:g}" for c in cutoffs)
    lines = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" width="{width}" height="{height}">',
        f'<rect width="{width}" height="{height}" fill="#FFFFFF"/>',
        f'<text x="16" y="26" font-family="{FONT_SANS}" font-size="14" font-weight="600" fill="{INK_DARK}">Cutoff sweep survival (cutoffs: {xml_escape(cutoffs_label)})</text>',
    ]
    for idx, row in enumerate(table_rows):
        y = top_pad + idx * row_h
        frac = float(row["variant_survival_fraction"])
        bar_w = max(2.0, frac * bar_max_w)
        color = WONG_GREEN if row["survives_all"] else WONG_VERMILION
        label = xml_escape(str(row["group"]))
        badge = f'{row["variants_surviving"]}/{row["variants_total"]}'
        lines.append(f'<text x="{left_pad - 10}" y="{y + 18}" text-anchor="end" font-family="{FONT_SANS}" font-size="11" fill="{INK_DARK}">{label}</text>')
        lines.append(f'<rect x="{left_pad}" y="{y + 5}" width="{bar_max_w}" height="18" rx="3" fill="{GRID_LIGHT}"/>')
        lines.append(f'<rect x="{left_pad}" y="{y + 5}" width="{bar_w:.1f}" height="18" rx="3" fill="{color}"/>')
        lines.append(f'<text x="{left_pad + bar_max_w + 8}" y="{y + 18}" font-family="{FONT_SANS}" font-size="11" font-weight="600" fill="{color}">{xml_escape(badge)}</text>')
    lines.append("</svg>")
    return "\\n".join(lines)


def main() -> None:
    args = _parse_args()
    params_path = pathlib.Path(args.params)
    params = _load_params(params_path)
    csv_path = _resolve_csv(str(_require_param(params, "input_csv")), params_path)
    thr_col = str(_require_param(params, "threshold_column"))
    val_col = str(_require_param(params, "value_column"))
    raw_cutoffs = _require_param(params, "cutoffs")
    if not isinstance(raw_cutoffs, list) or not raw_cutoffs:
        _fail("cutoffs must be a non-empty list of numbers")
    cutoffs = [float(c) for c in raw_cutoffs]
    if any(not math.isfinite(c) for c in cutoffs):
        _fail("all cutoffs must be finite numbers")
    baseline_cutoff = float(params.get("baseline_cutoff", cutoffs[0]))
    if not math.isfinite(baseline_cutoff):
        _fail("baseline_cutoff must be a finite number")
    low_op = str(params.get("low_operator", "lt"))
    if low_op not in ("lt", "le"):
        _fail(f"low_operator must be 'lt' or 'le' (got {low_op!r})")
    expected_sign = str(params.get("expected_sign", "any"))
    if expected_sign not in ("positive", "negative", "any"):
        _fail(f"expected_sign must be 'positive', 'negative', or 'any' (got {expected_sign!r})")
    subgroup_col = params.get("subgroup_column")
    omit_col = params.get("omit_group_column")
    alpha = float(params.get("alpha", 0.05))
    if not math.isfinite(alpha) or alpha <= 0.0 or alpha >= 1.0:
        _fail(f"alpha must be strictly between 0 and 1 (got {alpha!r})")
    min_survival = float(params.get("min_survival_fraction", 1.0))
    if not math.isfinite(min_survival) or min_survival < 0.0 or min_survival > 1.0:
        _fail(f"min_survival_fraction must be between 0 and 1 (got {min_survival!r})")

    req_cols = [thr_col, val_col]
    if subgroup_col:
        req_cols.append(str(subgroup_col))
    if omit_col:
        req_cols.append(str(omit_col))
    raw_rows = _read_csv_rows(csv_path, req_cols, params.get("delimiter"), table_layout=_extract_table_layout_params(params))

    parsed_rows = []
    for idx, row in enumerate(raw_rows, start=2):
        thr_val = _to_float_or_none(row[thr_col], thr_col, idx)
        val_num = _to_float_or_none(row[val_col], val_col, idx)
        if thr_val is None or val_num is None:
            continue
        item = dict(row)
        item["_thr"] = thr_val
        item["_val"] = val_num
        if omit_col and not row[str(omit_col)].strip():
            _fail(f"empty value in omit_group_column {str(omit_col)!r} at row {idx}")
        parsed_rows.append(item)
    if not parsed_rows:
        _fail(f"no non-missing observations in {thr_col!r} and {val_col!r}")

    grouped: dict[str, list[dict]] = collections.defaultdict(list)
    if subgroup_col:
        sc = str(subgroup_col)
        for row in parsed_rows:
            key = row[sc].strip()
            if not key:
                _fail(f"empty value in subgroup_column {sc!r}")
            grouped[key].append(row)
    else:
        grouped["all"] = parsed_rows

    group_names = sorted(grouped.keys())
    table_rows = []
    baseline_sig_count = 0
    surviving_all_count = 0
    total_variants = 0
    surviving_variants = 0
    surviving_group_names = []
    failed_group_names = []
    unevaluable_group_names = []
    insufficient_alt_group_names = []
    min_informative_alt_splits: int | None = None

    for g_name in group_names:
        g_rows = grouped[g_name]
        b_diff, b_low, b_high, b_excl, b_n_low, b_n_high = _split_and_test(g_rows, baseline_cutoff, low_op, alpha)
        baseline_split = (b_n_low, b_n_high)
        target_sign = expected_sign if expected_sign in ("positive", "negative") else ("positive" if b_diff >= 0.0 else "negative")
        b_sig = b_excl and _matches_sign(b_diff, b_low, b_high, target_sign)
        if b_sig:
            baseline_sig_count += 1

        omit_units = []
        if omit_col:
            oc = str(omit_col)
            omit_units = sorted({r[oc].strip() for r in g_rows if r[oc].strip()})
        omit_evaluable = (not omit_col) or (len(omit_units) >= 2)
        if not omit_evaluable:
            unevaluable_group_names.append(g_name)

        g_variants_total = 0
        g_variants_surviving = 0
        seen_alt_splits: set[tuple[int, int]] = set()
        # Evaluate leave-one-unit-out at baseline cutoff first so site-leverage fragility is always checked.
        if omit_col and omit_evaluable:
            oc = str(omit_col)
            for unit in omit_units:
                sub_rows = [r for r in g_rows if r[oc].strip() != unit]
                sd, slo, shi, sexcl, _, _ = _split_and_test(sub_rows, baseline_cutoff, low_op, alpha)
                g_variants_total += 1
                if sexcl and _matches_sign(sd, slo, shi, target_sign):
                    g_variants_surviving += 1

        for c in cutoffs:
            d, lo, hi, excl, n_low, n_high = _split_and_test(g_rows, c, low_op, alpha)
            # Skip empty or <2-observation extreme splits, exclude original baseline split, and deduplicate identical splits.
            if n_low < 2 or n_high < 2:
                continue
            split_key = (n_low, n_high)
            if split_key == baseline_split or split_key in seen_alt_splits:
                continue
            seen_alt_splits.add(split_key)
            g_variants_total += 1
            if excl and _matches_sign(d, lo, hi, target_sign):
                g_variants_surviving += 1
            if omit_col and omit_evaluable:
                oc = str(omit_col)
                for unit in omit_units:
                    sub_rows = [r for r in g_rows if r[oc].strip() != unit]
                    sd, slo, shi, sexcl, _, _ = _split_and_test(sub_rows, c, low_op, alpha)
                    g_variants_total += 1
                    if sexcl and _matches_sign(sd, slo, shi, target_sign):
                        g_variants_surviving += 1

        alt_split_count = len(seen_alt_splits)
        if min_informative_alt_splits is None or alt_split_count < min_informative_alt_splits:
            min_informative_alt_splits = alt_split_count
        has_enough_alt_splits = alt_split_count >= 2
        if not has_enough_alt_splits:
            insufficient_alt_group_names.append(g_name)

        total_variants += g_variants_total
        surviving_variants += g_variants_surviving
        g_frac = (g_variants_surviving / g_variants_total) if g_variants_total > 0 else 0.0
        g_survives_all = (
            b_sig
            and omit_evaluable
            and has_enough_alt_splits
            and g_variants_total > 0
            and (g_variants_surviving == g_variants_total)
        )
        if g_survives_all:
            surviving_all_count += 1
            surviving_group_names.append(g_name)
        elif b_sig and omit_evaluable and g_variants_total > 0 and (g_frac < min_survival):
            failed_group_names.append(g_name)

        table_rows.append({
            "group": g_name,
            "baseline_diff": round(b_diff, 6),
            "baseline_significant": b_sig,
            "informative_alt_splits": alt_split_count,
            "variants_total": g_variants_total,
            "variants_surviving": g_variants_surviving,
            "variant_survival_fraction": round(g_frac, 6),
            "survives_all": g_survives_all,
        })

    survival_fraction = (surviving_variants / total_variants) if total_variants > 0 else 0.0
    if insufficient_alt_group_names:
        verdict = "inconclusive"
        insuff_note = ", ".join(insufficient_alt_group_names[:3])
        summary = (
            f"Inconclusive cutoff sweep: {len(insufficient_alt_group_names)}/{len(group_names)} group(s) "
            f"have fewer than 2 distinct informative alternative cutoff splits excluding baseline {baseline_cutoff:g} "
            f"({insuff_note}; min informative alternatives = {min_informative_alt_splits or 0})."
        )
    elif unevaluable_group_names:
        verdict = "inconclusive"
        uneval_note = ", ".join(unevaluable_group_names[:3])
        summary = (
            f"Inconclusive leave-one-group-out cutoff sweep: {len(unevaluable_group_names)}/{len(group_names)} group(s) "
            f"have fewer than 2 distinct nonblank values in {str(omit_col)!r} ({uneval_note}); "
            f"{surviving_variants}/{total_variants} variants pass ({survival_fraction:.1%})."
        )
    elif baseline_sig_count == 0:
        verdict = "fragile"
        summary = (
            f"Fragile under cutoff sweep: 0/{len(group_names)} groups are significant at baseline cutoff {baseline_cutoff:g} "
            f"({surviving_variants}/{total_variants} informative variants pass, {survival_fraction:.1%})."
        )
    elif total_variants > 0 and survival_fraction < min_survival:
        verdict = "fragile"
        summary = (
            f"Fragile under cutoff sweep: {surviving_variants}/{total_variants} variants survive "
            f"({survival_fraction:.1%} < {min_survival:.1%} threshold; {surviving_all_count} of {baseline_sig_count} "
            f"baseline-significant groups out of {len(group_names)} survive all variants)."
        )
    else:
        verdict = "supports"
        if surviving_variants == total_variants:
            summary = (
                f"All {surviving_all_count}/{len(group_names)} groups survive all {total_variants} cutoff sensitivity variants "
                f"({surviving_variants}/{total_variants}, {survival_fraction:.1%})."
            )
        else:
            summary = (
                f"Cutoff sweep meets survival threshold: {surviving_variants}/{total_variants} variants survive "
                f"({survival_fraction:.1%} >= {min_survival:.1%}; {surviving_all_count}/{len(group_names)} groups survive all variants)."
            )

    payload = {
        "verdict": verdict,
        "summary": summary,
        "metrics": {
            "baseline_significant_count": baseline_sig_count,
            "surviving_all_count": surviving_all_count,
            "total_groups": len(group_names),
            "unevaluable_group_count": len(unevaluable_group_names),
            "insufficient_alt_split_group_count": len(insufficient_alt_group_names),
            "min_informative_alt_splits": min_informative_alt_splits or 0,
            "total_variants": total_variants,
            "surviving_variants": surviving_variants,
            "survival_fraction": round(survival_fraction, 6),
            "min_survival_fraction": round(min_survival, 6),
            "baseline_cutoff": round(baseline_cutoff, 6),
        },
        "table": {
            "keyColumn": "group",
            "columns": [
                "group",
                "baseline_diff",
                "baseline_significant",
                "informative_alt_splits",
                "variants_total",
                "variants_surviving",
                "variant_survival_fraction",
                "survives_all",
            ],
            "rows": table_rows,
        },
        "figurePath": "figure.svg",
        "details": {
            "break_it_kind": "cutoff-sweep",
            "cutoffs": cutoffs,
            "low_operator": low_op,
            "surviving_groups": surviving_group_names,
            "failed_groups": failed_group_names,
            "unevaluable_groups": unevaluable_group_names,
            "insufficient_alt_split_groups": insufficient_alt_group_names,
            "min_informative_alt_splits": min_informative_alt_splits or 0,
        },
    }
    svg = _render_sweep_svg(table_rows, cutoffs)
    _write_outputs(pathlib.Path(args.out), payload, svg)


if __name__ == "__main__":
    main()
`;
}

export function createDuplicateRowsScript(): string {
  return `#!/usr/bin/env python3
"""Break-It check: duplicate ID and identical measurement row detector."""
${PYTHON_COMMON_HELPERS}

def _canonical_cell(raw: str) -> str:
    text = (raw or "").strip()
    if not text or "_" in text:
        return text
    try:
        with decimal.localcontext() as ctx:
            ctx.prec = max(64, len(text) + 8)
            val = decimal.Decimal(text)
            if val.is_finite():
                if val == 0:
                    return "0"
                return str(val.normalize())
    except decimal.InvalidOperation:
        pass
    return text


def _render_dup_svg(rows: list[dict], raw_count: int) -> str:
    width = 600
    row_h = 38
    top_pad = 44
    bottom_pad = 30
    left_pad = 195
    right_pad = 75
    height = top_pad + len(rows) * row_h + bottom_pad
    bar_max_w = width - left_pad - right_pad
    denom = max(1, raw_count)
    lines = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" width="{width}" height="{height}">',
        f'<rect width="{width}" height="{height}" fill="#FFFFFF"/>',
        f'<text x="16" y="26" font-family="{FONT_SANS}" font-size="14" font-weight="600" fill="{INK_DARK}">Row uniqueness and duplication audit</text>',
    ]
    for idx, row in enumerate(rows):
        y = top_pad + idx * row_h
        count = int(row["count"])
        cat = str(row["category"])
        bar_w = (count / denom) * bar_max_w
        is_dup = cat in ("duplicate_id_rows", "exact_duplicate_rows")
        color = (WONG_VERMILION if count > 0 else WONG_GREEN) if is_dup else WONG_BLUE
        lines.append(f'<text x="{left_pad - 10}" y="{y + 19}" text-anchor="end" font-family="{FONT_SANS}" font-size="11" fill="{INK_DARK}">{xml_escape(cat)}</text>')
        lines.append(f'<rect x="{left_pad}" y="{y + 6}" width="{bar_max_w}" height="18" rx="3" fill="{GRID_LIGHT}"/>')
        if bar_w > 0:
            lines.append(f'<rect x="{left_pad}" y="{y + 6}" width="{max(2.0, bar_w):.1f}" height="18" rx="3" fill="{color}"/>')
        lines.append(f'<text x="{left_pad + bar_max_w + 8}" y="{y + 19}" font-family="{FONT_SANS}" font-size="11" font-weight="600" fill="{color}">{count}</text>')
    lines.append("</svg>")
    return "\\n".join(lines)


def main() -> None:
    args = _parse_args()
    params_path = pathlib.Path(args.params)
    params = _load_params(params_path)
    csv_path = _resolve_csv(str(_require_param(params, "input_csv")), params_path)
    id_col = str(_require_param(params, "id_column"))
    value_cols = _require_param(params, "value_columns")
    if not isinstance(value_cols, list) or not value_cols:
        _fail("value_columns must be a non-empty list of column names")
    value_cols = [str(c) for c in value_cols]
    visit_col = params.get("visit_column")
    cond_col = params.get("condition_column")
    factor_cols_raw = params.get("factor_columns")
    declared_factor_cols: set[str] | None = None
    if factor_cols_raw is not None:
        if not isinstance(factor_cols_raw, list):
            _fail("factor_columns must be a list of column names when provided")
        declared_factor_cols = {str(c).strip() for c in factor_cols_raw if str(c).strip()}
    max_dup_fraction = float(params.get("max_duplicate_fraction", 0.0))
    if not math.isfinite(max_dup_fraction) or max_dup_fraction < 0.0 or max_dup_fraction > 1.0:
        _fail(f"max_duplicate_fraction must be between 0 and 1 (got {max_dup_fraction!r})")

    req_cols = [id_col, *value_cols]
    if visit_col:
        req_cols.append(str(visit_col))
    if cond_col:
        req_cols.append(str(cond_col))
    raw_rows = _read_csv_rows(
        csv_path,
        req_cols,
        params.get("delimiter"),
        keep_all_columns=True,
        table_layout=_extract_table_layout_params(params),
    )
    raw_row_count = len(raw_rows)
    all_cols = [c for c in raw_rows[0].keys() if c is not None]
    non_id_cols = [c for c in all_cols if c != id_col]

    id_counts: collections.Counter[str] = collections.Counter()
    raw_id_values: list[str] = []
    id_visit_counts: collections.Counter[tuple[str, str]] = collections.Counter()
    id_cond_counts: collections.Counter[tuple[str, str]] = collections.Counter()
    conds_per_id: dict[str, set[str]] = collections.defaultdict(set)
    measurement_counts: collections.Counter[tuple[str, ...]] = collections.Counter()
    measurement_ids: dict[tuple[str, ...], list[str]] = collections.defaultdict(list)
    full_row_counts: collections.Counter[tuple[str, ...]] = collections.Counter()
    full_non_id_counts: collections.Counter[tuple[str, ...]] = collections.Counter()
    full_non_id_rows_by_key: dict[tuple[str, ...], list[dict[str, str]]] = collections.defaultdict(list)
    for row in raw_rows:
        id_val = row[id_col].strip()
        if not id_val:
            _fail(f"empty identifier in id_column {id_col!r}")
        raw_id_values.append(id_val)
        id_counts[id_val] += 1
        if visit_col:
            v_val = row[str(visit_col)].strip()
            if not v_val:
                _fail(f"empty identifier in visit_column {str(visit_col)!r}")
            id_visit_counts[(id_val, v_val)] += 1
        if cond_col:
            c_val = row[str(cond_col)].strip()
            id_cond_counts[(id_val, c_val)] += 1
            conds_per_id[id_val].add(c_val)
        m_key = tuple(_canonical_cell(row[c]) for c in value_cols)
        measurement_counts[m_key] += 1
        measurement_ids[m_key].append(id_val)
        full_row_key = tuple(_canonical_cell(row.get(c, "")) for c in all_cols)
        full_row_counts[full_row_key] += 1
        full_key = tuple(_canonical_cell(row.get(c, "")) for c in non_id_cols)
        full_non_id_counts[full_key] += 1
        full_non_id_rows_by_key[full_key].append(row)

    unique_id_count = len(id_counts)
    duplicate_id_rows = raw_row_count - unique_id_count
    distinct_measurement_count = len(measurement_counts)
    exact_duplicate_rows = raw_row_count - distinct_measurement_count
    full_exact_row_duplicates = raw_row_count - len(full_row_counts)
    full_row_duplicate_rows = raw_row_count - len(full_non_id_counts)

    # Determine record-key mode: explicit visit_column, repeated-measures across distinct conditions, or single record per ID.
    if visit_col:
        record_key_mode = "id+visit"
        duplicate_key_rows = raw_row_count - len(id_visit_counts)
    elif cond_col and duplicate_id_rows > 0 and any(
        id_counts[u] > 1 and len(conds_per_id[u]) >= 2 for u in id_counts
    ):
        record_key_mode = "id+condition"
        duplicate_key_rows = raw_row_count - len(id_cond_counts)
    else:
        record_key_mode = "id"
        duplicate_key_rows = duplicate_id_rows

    inflation_ratio = raw_row_count / max(1, raw_row_count - duplicate_key_rows)
    dup_id_frac = duplicate_id_rows / raw_row_count
    dup_key_frac = duplicate_key_rows / raw_row_count
    exact_dup_frac = exact_duplicate_rows / raw_row_count
    full_exact_row_dup_frac = full_exact_row_duplicates / raw_row_count
    full_row_dup_frac = full_row_duplicate_rows / raw_row_count

    bool_tokens = {"true", "false", "yes", "no", "t", "f"}

    def _is_numeric_cell(raw_val: str) -> bool:
        if _is_missing(raw_val):
            return False
        text = (raw_val or "").strip()
        if not text or "_" in text:
            return False
        try:
            return decimal.Decimal(text).is_finite()
        except decimal.InvalidOperation:
            return False

    def _decimal_places(raw_val: str) -> int:
        if not _is_numeric_cell(raw_val):
            return 0
        try:
            d = decimal.Decimal(raw_val.strip()).normalize()
            exp = d.as_tuple().exponent
            return -exp if isinstance(exp, int) and exp < 0 else 0
        except decimal.InvalidOperation:
            return 0

    def _is_binary_col(col_name: str) -> bool:
        non_empty = [
            (row.get(col_name, "") or "").strip()
            for row in raw_rows
            if not _is_missing(row.get(col_name, ""))
        ]
        if not non_empty:
            return False
        if all(v.lower() in bool_tokens for v in non_empty):
            return len({v.lower() for v in non_empty}) <= 2
        if all(_is_numeric_cell(v) for v in non_empty):
            canon_vals = {_canonical_cell(v) for v in non_empty}
            # Require n >= 5 so a 2x-duplicated 1- or 2-row numeric table (n <= 4) still flags as fragile.
            return len(non_empty) >= 5 and len(canon_vals) <= 2
        return False

    def _is_low_cardinality_col(col_name: str) -> bool:
        if _is_binary_col(col_name):
            return True
        canon_vals = {
            _canonical_cell(row.get(col_name, ""))
            for row in raw_rows
            if not _is_missing(row.get(col_name, ""))
        }
        return raw_row_count >= 10 and len(canon_vals) <= 5

    def _is_continuous_numeric_col(col_name: str) -> bool:
        non_empty = [
            (row.get(col_name, "") or "").strip()
            for row in raw_rows
            if not _is_missing(row.get(col_name, ""))
        ]
        if not non_empty or not all(_is_numeric_cell(v) for v in non_empty):
            return False
        canon_vals = {_canonical_cell(v) for v in non_empty}
        if len(canon_vals) <= 2:
            return False
        if raw_row_count >= 10 and len(canon_vals) <= 5:
            return False
        return True

    primary_col_distinct_count = len(
        {_canonical_cell(row[value_cols[0]]) for row in raw_rows if not _is_missing(row[value_cols[0]])}
    )
    primary_outcome_low_cardinality = _is_low_cardinality_col(value_cols[0])
    is_low_cardinality = (
        primary_outcome_low_cardinality
        or (raw_row_count >= 10 and distinct_measurement_count <= 5)
    )
    excluded_key_cols = {c for c in (visit_col, cond_col) if c}
    continuous_non_id_cols = [
        c for c in non_id_cols if c not in excluded_key_cols and _is_continuous_numeric_col(c)
    ]
    continuous_value_cols = [c for c in value_cols if _is_continuous_numeric_col(c)]
    has_continuous_value_col = len(continuous_value_cols) > 0

    # MF #9: Exclude explicitly declared factor_columns (plus categorical/string columns, which are already
    # excluded by _is_continuous_numeric_col). Only fall back to exact-name trivial grouping columns when
    # factor_columns is absent — NEVER substring-match tokens like "level", "time", or "dose".
    _EXACT_TRIVIAL_FACTOR_NAMES = {
        "condition", "treatment", "arm", "group", "site", "batch", "block",
        "visit", "stratum", "strata", "compound", "dose", "time", "timepoint",
        "time_point", "replicate", "rep", "cohort", "center", "centre",
        "plate", "well", "lane", "day", "hour", "week", "month", "year",
    }

    def _is_design_or_factor_col(col_name: str) -> bool:
        if col_name in excluded_key_cols:
            return True
        if declared_factor_cols is not None:
            return col_name in declared_factor_cols
        return col_name.strip().lower() in _EXACT_TRIVIAL_FACTOR_NAMES

    def _col_distinct_numeric_count(col_name: str) -> int:
        non_empty = [
            (row.get(col_name, "") or "").strip()
            for row in raw_rows
            if not _is_missing(row.get(col_name, ""))
        ]
        if not non_empty or not all(_is_numeric_cell(v) for v in non_empty):
            return 0
        return len({_canonical_cell(v) for v in non_empty})

    measurement_non_id_cols = [
        c
        for c in continuous_non_id_cols
        if not _is_design_or_factor_col(c)
    ]
    high_cardinality_measurement_cols = [
        c for c in measurement_non_id_cols if _col_distinct_numeric_count(c) > 5
    ]

    # With distinct participant/unit IDs, judge high-precision (>= 2 non-zero fractional decimal digits)
    # on each tied group's OWN values across non-design measurement columns, never from unrelated rows.
    # Require >= 3 high-precision measurement columns on the tied rows (or >= 2 high-cardinality >5-distinct
    # measurement columns when the full record spans >= 4 non-ID columns).
    def _is_genuine_non_id_copy_group(group_rows: list[dict[str, str]]) -> bool:
        if len(group_rows) <= 1 or len(full_non_id_counts) <= 2:
            return False
        rep_row = group_rows[0]
        tied_hp_meas = [
            c for c in measurement_non_id_cols if _decimal_places(rep_row.get(c, "")) >= 2
        ]
        if len(tied_hp_meas) >= 3:
            return True
        if len(non_id_cols) >= 4:
            tied_hp_high_card = [
                c for c in high_cardinality_measurement_cols if _decimal_places(rep_row.get(c, "")) >= 2
            ]
            if len(tied_hp_high_card) >= 2:
                return True
        return False

    genuine_full_row_duplicate_rows = sum(
        len(group_rows) - 1
        for group_rows in full_non_id_rows_by_key.values()
        if _is_genuine_non_id_copy_group(group_rows)
    )
    genuine_full_row_dup_frac = genuine_full_row_duplicate_rows / raw_row_count
    genuine_non_id_copy_possible = genuine_full_row_duplicate_rows > 0
    tied_id_pairs = [
        sorted(set(ids))
        for ids in measurement_ids.values()
        if len(set(ids)) > 1
    ][:50]
    ambiguous_rounded_ties = False

    if dup_key_frac > max_dup_fraction:
        observed_dup_fraction = dup_key_frac
        verdict = "fragile"
        if record_key_mode == "id+visit":
            summary = (
                f"Duplicate-row inflation detected: {duplicate_key_rows} duplicate ({id_col}, {visit_col}) "
                f"visit records out of {raw_row_count} (inflation {inflation_ratio:.2f}x)."
            )
        elif record_key_mode == "id+condition":
            summary = (
                f"Duplicate-row inflation detected: {duplicate_key_rows} duplicate ({id_col}, {cond_col}) "
                f"records out of {raw_row_count} (inflation {inflation_ratio:.2f}x)."
            )
        else:
            summary = (
                f"Duplicate-row inflation detected: {duplicate_id_rows} duplicate ID rows out of "
                f"{raw_row_count} (inflation {inflation_ratio:.2f}x)."
            )
    elif record_key_mode in ("id+visit", "id+condition"):
        if full_exact_row_dup_frac > max_dup_fraction:
            observed_dup_fraction = full_exact_row_dup_frac
            verdict = "fragile"
            summary = (
                f"Duplicate-row inflation detected: {full_exact_row_duplicates} exact full-row duplicates "
                f"out of {raw_row_count} in repeated-measures table."
            )
        elif genuine_non_id_copy_possible and genuine_full_row_dup_frac > max_dup_fraction:
            observed_dup_fraction = genuine_full_row_dup_frac
            verdict = "fragile"
            summary = (
                f"Duplicate-row inflation detected: {genuine_full_row_duplicate_rows} copied multi-column measurement rows "
                f"out of {raw_row_count}."
            )
        else:
            observed_dup_fraction = max(dup_key_frac, full_exact_row_dup_frac)
            verdict = "supports"
            key_label = f"({id_col}, {visit_col})" if record_key_mode == "id+visit" else f"({id_col}, {cond_col})"
            summary = (
                f"No excess duplication detected in repeated-measures data: all {raw_row_count} {key_label} "
                f"records across {unique_id_count} units are unique with {full_exact_row_duplicates} exact full-row duplicates."
            )
    elif is_low_cardinality:
        effective_measurement_dup_frac = genuine_full_row_dup_frac if genuine_non_id_copy_possible else 0.0
        observed_dup_fraction = max(dup_key_frac, effective_measurement_dup_frac)
        if genuine_non_id_copy_possible and genuine_full_row_dup_frac > max_dup_fraction:
            verdict = "fragile"
            summary = (
                f"Duplicate-row inflation detected: {genuine_full_row_duplicate_rows} exact full-row duplicate "
                f"measurements across continuous feature columns out of {raw_row_count}."
            )
        elif has_continuous_value_col and exact_dup_frac <= max_dup_fraction:
            verdict = "supports"
            summary = (
                f"No excess duplication detected: {unique_id_count}/{raw_row_count} unique IDs and "
                f"{exact_duplicate_rows} exact duplicate measurement rows across checked outcome and feature columns."
            )
        else:
            ambiguous_rounded_ties = exact_duplicate_rows > 0
            verdict = "inconclusive"
            reported_distinct = primary_col_distinct_count if primary_outcome_low_cardinality else distinct_measurement_count
            summary = (
                f"Inconclusive measurement-duplication audit: {unique_id_count}/{raw_row_count} unique IDs "
                f"with no unit-ID or full-row duplicates, but checked outcome column(s) have low cardinality "
                f"({reported_distinct} distinct values across {raw_row_count} rows)."
            )
    else:
        if full_exact_row_dup_frac > max_dup_fraction:
            observed_dup_fraction = max(dup_key_frac, full_exact_row_dup_frac)
            verdict = "fragile"
            summary = (
                f"Duplicate-row inflation detected: {full_exact_row_duplicates} exact full-row duplicate "
                f"records out of {raw_row_count}."
            )
        elif genuine_non_id_copy_possible and genuine_full_row_dup_frac > max_dup_fraction:
            observed_dup_fraction = max(dup_key_frac, genuine_full_row_dup_frac)
            verdict = "fragile"
            summary = (
                f"Duplicate-row inflation detected: {genuine_full_row_duplicate_rows} exact full-row duplicate "
                f"measurements across all non-ID columns out of {raw_row_count}."
            )
        elif exact_dup_frac <= max_dup_fraction:
            observed_dup_fraction = max(dup_key_frac, exact_dup_frac)
            verdict = "supports"
            summary = (
                f"No excess duplication detected: {unique_id_count}/{raw_row_count} unique IDs and "
                f"{exact_duplicate_rows} exact duplicate measurement rows."
            )
        else:
            ambiguous_rounded_ties = True
            observed_dup_fraction = dup_key_frac
            verdict = "inconclusive"
            summary = (
                f"Inconclusive measurement-duplication audit: all {unique_id_count}/{raw_row_count} IDs are unique, "
                f"but {exact_duplicate_rows} row(s) share tied values in {', '.join(value_cols)} "
                f"without duplicate IDs or full-row record copies (cannot distinguish technical repeats from natural ties)."
            )

    id_norm_warnings = _detect_id_normalization_warnings(raw_id_values, id_col)
    if id_norm_warnings:
        summary = f"{summary} Warning: {' '.join(id_norm_warnings[:3])}"

    table_rows = [
        {"category": "raw_rows", "count": raw_row_count, "fraction_of_raw": 1.0},
        {"category": "unique_ids", "count": unique_id_count, "fraction_of_raw": round(unique_id_count / raw_row_count, 6)},
        {"category": "duplicate_id_rows", "count": duplicate_id_rows, "fraction_of_raw": round(dup_id_frac, 6)},
        {"category": "exact_duplicate_rows", "count": exact_duplicate_rows, "fraction_of_raw": round(exact_dup_frac, 6)},
    ]

    details_obj: dict = {
        "break_it_kind": "duplicate-rows",
        "duplicate_ids": sorted(k for k, v in id_counts.items() if v > 1),
        "value_columns": value_cols,
        "record_key_mode": record_key_mode,
        "visit_column": visit_col,
        "condition_column": cond_col,
        "is_low_cardinality_outcome": is_low_cardinality,
        "distinct_measurement_count": distinct_measurement_count,
        "full_exact_row_duplicates": full_exact_row_duplicates,
        "full_row_duplicate_rows": full_row_duplicate_rows,
        "ambiguous_rounded_ties": ambiguous_rounded_ties,
        "tied_id_pairs": tied_id_pairs,
    }
    if declared_factor_cols is not None:
        details_obj["factor_columns"] = sorted(declared_factor_cols)
    if id_norm_warnings:
        details_obj["id_normalization_warnings"] = id_norm_warnings

    payload = {
        "verdict": verdict,
        "summary": summary,
        "metrics": {
            "raw_row_count": raw_row_count,
            "unique_id_count": unique_id_count,
            "duplicate_id_rows": duplicate_id_rows,
            "duplicate_key_rows": duplicate_key_rows,
            "exact_duplicate_rows": exact_duplicate_rows,
            "inflation_ratio": round(inflation_ratio, 6),
            "observed_duplicate_fraction": round(observed_dup_fraction, 6),
            "max_duplicate_fraction": round(max_dup_fraction, 6),
        },
        "table": {
            "keyColumn": "category",
            "columns": ["category", "count", "fraction_of_raw"],
            "rows": table_rows,
        },
        "figurePath": "figure.svg",
        "details": details_obj,
    }
    svg = _render_dup_svg(table_rows, raw_row_count)
    _write_outputs(pathlib.Path(args.out), payload, svg)


if __name__ == "__main__":
    main()
`;
}

export function createLabelPermutationScript(): string {
  return `#!/usr/bin/env python3
"""Break-It check: fixed-seed permutation null test (optionally stratified by block)."""
${PYTHON_COMMON_HELPERS}

def _mean_diff(labels: list[str], values: list[float], group_a: str) -> float:
    vals_a = []
    vals_b = []
    for lbl, val in zip(labels, values):
        if lbl == group_a:
            vals_a.append(val)
        else:
            vals_b.append(val)
    return statistics.fmean(vals_a) - statistics.fmean(vals_b)


def _render_perm_svg(perm_diffs: list[float], obs_diff: float, p_value: float | None, verdict: str) -> str:
    width = 600
    height = 280
    left_pad = 48
    right_pad = 24
    top_pad = 44
    bottom_pad = 44
    plot_w = width - left_pad - right_pad
    plot_h = height - top_pad - bottom_pad

    all_vals = perm_diffs + [obs_diff]
    lo = min(all_vals)
    hi = max(all_vals)
    span = hi - lo if hi > lo else 1.0
    lo -= span * 0.08
    hi += span * 0.08

    n_bins = 24
    bins = [0] * n_bins
    for d in perm_diffs:
        idx = int(((d - lo) / (hi - lo)) * n_bins)
        idx = max(0, min(n_bins - 1, idx))
        bins[idx] += 1
    max_bin = max(bins) if bins else 1

    def x_pos(v: float) -> float:
        return left_pad + ((v - lo) / (hi - lo)) * plot_w

    obs_x = x_pos(obs_diff)
    obs_color = WONG_GREEN if verdict == "supports" else (WONG_ORANGE if verdict == "inconclusive" else WONG_VERMILION)
    bin_w = plot_w / n_bins
    title = (
        f"Label permutation null distribution (p = {p_value:.4f})"
        if p_value is not None
        else "Label permutation inconclusive (incompatible unit/block design)"
    )

    lines = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" width="{width}" height="{height}">',
        f'<rect width="{width}" height="{height}" fill="#FFFFFF"/>',
        f'<text x="16" y="26" font-family="{FONT_SANS}" font-size="14" font-weight="600" fill="{INK_DARK}">{xml_escape(title)}</text>',
    ]
    for i, count in enumerate(bins):
        bar_h = (count / max_bin) * plot_h if max_bin > 0 else 0.0
        bx = left_pad + i * bin_w
        by = top_pad + plot_h - bar_h
        lines.append(f'<rect x="{bx:.1f}" y="{by:.1f}" width="{max(1.0, bin_w - 1.5):.1f}" height="{bar_h:.1f}" fill="{WONG_SKY}" opacity="0.85"/>')
    lines.append(f'<line x1="{obs_x:.1f}" y1="{top_pad}" x2="{obs_x:.1f}" y2="{top_pad + plot_h}" stroke="{obs_color}" stroke-width="2.5"/>')
    label_anchor = "end" if obs_x > left_pad + plot_w * 0.72 else "start"
    label_dx = -6 if label_anchor == "end" else 6
    lines.append(f'<text x="{obs_x + label_dx:.1f}" y="{top_pad + 14}" text-anchor="{label_anchor}" font-family="{FONT_SANS}" font-size="11" font-weight="600" fill="{obs_color}">obs = {obs_diff:.4g}</text>')
    axis_y = top_pad + plot_h
    lines.append(f'<line x1="{left_pad}" y1="{axis_y}" x2="{width - right_pad}" y2="{axis_y}" stroke="{GRID_LIGHT}" stroke-width="1.2"/>')
    for tick in [lo, 0.5 * (lo + hi), hi]:
        tx = x_pos(tick)
        lines.append(f'<text x="{tx:.1f}" y="{axis_y + 18}" text-anchor="middle" font-family="{FONT_SANS}" font-size="10" fill="{INK_MUTED}">{tick:.3g}</text>')
    lines.append("</svg>")
    return "\\n".join(lines)


def main() -> None:
    args = _parse_args()
    params_path = pathlib.Path(args.params)
    params = _load_params(params_path)
    csv_path = _resolve_csv(str(_require_param(params, "input_csv")), params_path)
    cond_col = str(_require_param(params, "condition_column"))
    val_col = str(_require_param(params, "value_column"))
    group_a = str(_require_param(params, "group_a"))
    group_b = str(_require_param(params, "group_b"))
    block_col = params.get("block_column")
    unit_col = params.get("unit_column")
    claim_assertion = params.get("claim_assertion")
    if claim_assertion is not None:
        claim_assertion = str(claim_assertion)
        if claim_assertion not in ("effect", "no-difference", "equivalence"):
            _fail(f"claim_assertion must be 'effect', 'no-difference', or 'equivalence' (got {claim_assertion!r})")
    estimand = params.get("estimand")
    if estimand is not None:
        estimand = str(estimand)
        if estimand not in ("mean-difference", "adjusted", "equivalence", "non-parametric"):
            _fail(f"estimand must be 'mean-difference', 'adjusted', 'equivalence', or 'non-parametric' (got {estimand!r})")
    n_perm = int(params.get("n_permutations", 1000))
    alpha = float(params.get("alpha", 0.05))
    seed = int(params.get("seed", 42))

    if n_perm < 1:
        _fail("n_permutations must be >= 1")
    if not math.isfinite(alpha) or alpha <= 0.0 or alpha >= 1.0:
        _fail(f"alpha must be strictly between 0 and 1 (got {alpha!r})")
    req_cols = [cond_col, val_col]
    if block_col:
        req_cols.append(str(block_col))
    if unit_col:
        req_cols.append(str(unit_col))
    raw_rows = _read_csv_rows(csv_path, req_cols, params.get("delimiter"), table_layout=_extract_table_layout_params(params))

    labels: list[str] = []
    dec_values: list[decimal.Decimal] = []
    blocks: list[str] = []
    units: list[str] = []
    for idx, row in enumerate(raw_rows, start=2):
        cond = row[cond_col].strip()
        if cond not in (group_a, group_b):
            continue
        dec_val = _to_decimal_or_none(row[val_col], val_col, idx)
        if dec_val is None:
            continue
        labels.append(cond)
        dec_values.append(dec_val)
        if block_col:
            blocks.append(row[str(block_col)].strip())
        if unit_col:
            u_val = row[str(unit_col)].strip()
            if not u_val:
                _fail(f"empty value in unit_column {str(unit_col)!r} at row {idx}")
            units.append(u_val)

    n_total = len(labels)
    n_a = sum(1 for lbl in labels if lbl == group_a)
    n_b = sum(1 for lbl in labels if lbl == group_b)
    if n_a == 0 or n_b == 0:
        _fail(f"both {group_a!r} and {group_b!r} must have at least one observation")

    # Center in high-precision Decimal so adding any constant C preserves exact centered values & tolerance.
    with decimal.localcontext() as ctx:
        ctx.prec = 50
        dec_mean = sum(dec_values, decimal.Decimal(0)) / decimal.Decimal(n_total)
        centered = [float(v - dec_mean) for v in dec_values]
    data_scale = max((abs(c) for c in centered), default=0.0)
    total_centered = math.fsum(centered)
    obs_diff = _mean_diff(labels, centered, group_a)
    rng = random.Random(seed)
    perm_diffs: list[float] = []
    extreme_count = 0

    block_indices: list[list[int]] = []
    if block_col:
        by_block: dict[str, list[int]] = collections.defaultdict(list)
        for idx, b in enumerate(blocks):
            by_block[b].append(idx)
        block_indices = [by_block[k] for k in sorted(by_block.keys())]

    permuted_by_unit = False
    stratified_by_block = False
    unit_permutation_mode: str | None = None
    n_units: int | None = None
    sorted_unit_groups: list[list[int]] = []
    unit_base_labels: list[str] = []
    unit_block_groups: list[list[int]] = []
    id_norm_warnings: list[str] = _detect_id_normalization_warnings(units, str(unit_col)) if unit_col else []

    if unit_col:
        by_unit: dict[str, list[int]] = collections.defaultdict(list)
        for idx, u in enumerate(units):
            by_unit[u].append(idx)
        n_units = len(by_unit)
        if n_units < n_total:
            sorted_units = sorted(by_unit.keys())
            sorted_unit_groups = [by_unit[u] for u in sorted_units]
            if block_col:
                spanning_units = [
                    u for u, idxs in zip(sorted_units, sorted_unit_groups) if len({blocks[i] for i in idxs}) > 1
                ]
                if spanning_units:
                    sample_units = ", ".join(spanning_units[:3])
                    summary = (
                        f"Inconclusive label permutation: incompatible unit/block design — "
                        f"{len(spanning_units)} unit(s) in {str(unit_col)!r} span multiple blocks in "
                        f"{str(block_col)!r} ({sample_units}), so unit-level permutation cannot preserve block stratification."
                    )
                    if id_norm_warnings:
                        summary = f"{summary} Warning: {' '.join(id_norm_warnings[:3])}"
                    table_rows = [
                        {"statistic": "observed_diff", "value": obs_diff},
                        {"statistic": "spanning_unit_count", "value": len(spanning_units)},
                    ]
                    early_details: dict = {
                        "break_it_kind": "label-permutation",
                        "stratified_by_block": False,
                        "block_column": block_col,
                        "permuted_by_unit": False,
                        "unit_column": unit_col,
                        "n_units": n_units,
                        "unit_permutation_mode": None,
                        "incompatible_unit_block": True,
                        "spanning_units": spanning_units[:20],
                        "p_method": None,
                        "min_achievable_p": None,
                        "claim_assertion": claim_assertion,
                        "estimand": estimand,
                    }
                    if id_norm_warnings:
                        early_details["id_normalization_warnings"] = id_norm_warnings
                    payload = {
                        "verdict": "inconclusive",
                        "summary": summary,
                        "metrics": {
                            "observed_diff": obs_diff,
                            "alpha": alpha,
                            "n_permutations": 0,
                            "n_a": n_a,
                            "n_b": n_b,
                            "seed": seed,
                            "spanning_unit_count": len(spanning_units),
                        },
                        "table": {
                            "keyColumn": "statistic",
                            "columns": ["statistic", "value"],
                            "rows": table_rows,
                        },
                        "figurePath": "figure.svg",
                        "details": early_details,
                    }
                    svg = _render_perm_svg([], obs_diff, None, "inconclusive")
                    _write_outputs(pathlib.Path(args.out), payload, svg)
                    return

            permuted_by_unit = True
            unit_has_single_label = all(len({labels[i] for i in idxs}) == 1 for idxs in sorted_unit_groups)
            if unit_has_single_label:
                unit_permutation_mode = "cluster"
                unit_base_labels = [labels[idxs[0]] for idxs in sorted_unit_groups]
                if block_col:
                    by_ublock: dict[str, list[int]] = collections.defaultdict(list)
                    for u_idx, idxs in enumerate(sorted_unit_groups):
                        by_ublock[blocks[idxs[0]]].append(u_idx)
                    unit_block_groups = [by_ublock[k] for k in sorted(by_ublock.keys())]
                    stratified_by_block = True
            else:
                unit_permutation_mode = "within-unit"
                # Every unit was verified strictly nested inside a single block when block_col is set.
                stratified_by_block = bool(block_col)
    if not permuted_by_unit and block_col:
        stratified_by_block = True

    max_exact_exchanges = 5000

    def _capped_prod_comb(specs: list[tuple[list[int], int]], cap: int) -> int:
        prod = 1
        for group_idxs, k_a in specs:
            prod *= math.comb(len(group_idxs), k_a)
            if prod > cap:
                return cap + 1
        return prod

    total_exchanges = 0
    block_specs: list[tuple[list[int], int]] = []
    unit_specs: list[tuple[list[int], int]] = []
    ublock_specs: list[tuple[list[int], int]] = []
    cluster_sizes: list[int] = []
    cluster_sums: list[float] = []
    n_units_a = 0

    if permuted_by_unit and unit_permutation_mode == "cluster":
        cluster_sizes = [len(idxs) for idxs in sorted_unit_groups]
        cluster_sums = [math.fsum(centered[i] for i in idxs) for idxs in sorted_unit_groups]
        if unit_block_groups:
            ublock_specs = [
                (u_idxs, sum(1 for u_i in u_idxs if unit_base_labels[u_i] == group_a))
                for u_idxs in unit_block_groups
            ]
            total_exchanges = _capped_prod_comb(ublock_specs, max_exact_exchanges)
        else:
            n_units_a = sum(1 for lbl in unit_base_labels if lbl == group_a)
            total_exchanges = math.comb(len(unit_base_labels), n_units_a)
    elif permuted_by_unit and unit_permutation_mode == "within-unit":
        unit_specs = [
            (idxs, sum(1 for i in idxs if labels[i] == group_a))
            for idxs in sorted_unit_groups
        ]
        total_exchanges = _capped_prod_comb(unit_specs, max_exact_exchanges)
    elif block_col:
        block_specs = [
            (idxs, sum(1 for i in idxs if labels[i] == group_a))
            for idxs in block_indices
        ]
        total_exchanges = _capped_prod_comb(block_specs, max_exact_exchanges)
    else:
        total_exchanges = math.comb(n_total, n_a)

    abs_obs = abs(obs_diff)
    base_tol = max(data_scale, abs_obs) * 1e-12

    if total_exchanges <= max_exact_exchanges:
        p_method = "exact"
        if permuted_by_unit and unit_permutation_mode == "cluster":
            if unit_block_groups:
                iter_groups = [itertools.combinations(u_idxs, k_ub) for u_idxs, k_ub in ublock_specs]
                for choice_tuple in itertools.product(*iter_groups):
                    perm_n_a = 0
                    sum_a_vals = []
                    for chosen in choice_tuple:
                        for u_i in chosen:
                            perm_n_a += cluster_sizes[u_i]
                            sum_a_vals.append(cluster_sums[u_i])
                    perm_n_b = n_total - perm_n_a
                    sum_a = math.fsum(sum_a_vals)
                    p_diff = (sum_a / perm_n_a) - ((total_centered - sum_a) / perm_n_b)
                    perm_diffs.append(p_diff)
            else:
                for chosen_u in itertools.combinations(range(len(unit_base_labels)), n_units_a):
                    perm_n_a = sum(cluster_sizes[u_i] for u_i in chosen_u)
                    perm_n_b = n_total - perm_n_a
                    sum_a = math.fsum(cluster_sums[u_i] for u_i in chosen_u)
                    p_diff = (sum_a / perm_n_a) - ((total_centered - sum_a) / perm_n_b)
                    perm_diffs.append(p_diff)
        elif permuted_by_unit and unit_permutation_mode == "within-unit":
            iter_groups = [itertools.combinations(idxs, k_u) for idxs, k_u in unit_specs]
            for choice_tuple in itertools.product(*iter_groups):
                sum_a = math.fsum(centered[i] for chosen in choice_tuple for i in chosen)
                p_diff = (sum_a / n_a) - ((total_centered - sum_a) / n_b)
                perm_diffs.append(p_diff)
        elif block_col:
            iter_groups = [itertools.combinations(idxs, k_b) for idxs, k_b in block_specs]
            for choice_tuple in itertools.product(*iter_groups):
                sum_a = math.fsum(centered[i] for chosen in choice_tuple for i in chosen)
                p_diff = (sum_a / n_a) - ((total_centered - sum_a) / n_b)
                perm_diffs.append(p_diff)
        else:
            for chosen in itertools.combinations(range(n_total), n_a):
                sum_a = math.fsum(centered[i] for i in chosen)
                p_diff = (sum_a / n_a) - ((total_centered - sum_a) / n_b)
                perm_diffs.append(p_diff)

        for p_diff in perm_diffs:
            tol = max(base_tol, abs(p_diff) * 1e-12)
            if abs(p_diff) >= abs_obs - tol:
                extreme_count += 1
        p_value = extreme_count / len(perm_diffs)
        max_abs_diff = max((abs(d) for d in perm_diffs), default=0.0)
        tol_max = max(data_scale, max_abs_diff) * 1e-12
        max_extreme_count = sum(1 for d in perm_diffs if abs(d) >= max_abs_diff - tol_max)
        min_achievable_p = max_extreme_count / len(perm_diffs)
    else:
        p_method = "monte-carlo"
        work_labels = list(labels)
        for _ in range(n_perm):
            if permuted_by_unit and unit_permutation_mode == "cluster":
                perm_unit_labels = list(unit_base_labels)
                if unit_block_groups:
                    for u_idxs in unit_block_groups:
                        sub = [unit_base_labels[u_i] for u_i in u_idxs]
                        rng.shuffle(sub)
                        for u_i, new_lbl in zip(u_idxs, sub):
                            perm_unit_labels[u_i] = new_lbl
                else:
                    rng.shuffle(perm_unit_labels)
                for idxs, new_lbl in zip(sorted_unit_groups, perm_unit_labels):
                    for i in idxs:
                        work_labels[i] = new_lbl
            elif permuted_by_unit and unit_permutation_mode == "within-unit":
                for idxs in sorted_unit_groups:
                    sub = [labels[i] for i in idxs]
                    rng.shuffle(sub)
                    for i, new_lbl in zip(idxs, sub):
                        work_labels[i] = new_lbl
            elif block_col:
                for idxs in block_indices:
                    sub = [labels[i] for i in idxs]
                    rng.shuffle(sub)
                    for i, new_lbl in zip(idxs, sub):
                        work_labels[i] = new_lbl
            else:
                work_labels = list(labels)
                rng.shuffle(work_labels)
            p_diff = _mean_diff(work_labels, centered, group_a)
            perm_diffs.append(p_diff)
            tol = max(base_tol, abs(p_diff) * 1e-12)
            if abs(p_diff) >= abs_obs - tol:
                extreme_count += 1
        p_value = (1 + extreme_count) / (1 + n_perm)

        def _exact_strata_min_achievable_p(strata: list[tuple[list[float], int]]) -> float:
            total_ways = 1
            ways_max = 1
            ways_min = 1
            max_sum = 0.0
            min_sum = 0.0
            for s_vals_raw, k_a in strata:
                m = len(s_vals_raw)
                total_ways *= math.comb(m, k_a)
                if k_a == 0:
                    continue
                if k_a == m:
                    s_total = math.fsum(s_vals_raw)
                    max_sum += s_total
                    min_sum += s_total
                    continue
                s_vals = sorted(s_vals_raw)
                s_scale = max((abs(v) for v in s_vals), default=0.0)
                s_eps = max(data_scale, s_scale) * 1e-12
                thr_hi = s_vals[m - k_a]
                n_above = sum(1 for v in s_vals if v > thr_hi + s_eps)
                n_tied_hi = sum(1 for v in s_vals if abs(v - thr_hi) <= s_eps)
                ways_max *= math.comb(n_tied_hi, k_a - n_above)
                max_sum += math.fsum(s_vals[m - k_a:])

                thr_lo = s_vals[k_a - 1]
                n_below = sum(1 for v in s_vals if v < thr_lo - s_eps)
                n_tied_lo = sum(1 for v in s_vals if abs(v - thr_lo) <= s_eps)
                ways_min *= math.comb(n_tied_lo, k_a - n_below)
                min_sum += math.fsum(s_vals[:k_a])

            diff_max = (max_sum / n_a) - ((total_centered - max_sum) / n_b)
            diff_min = (min_sum / n_a) - ((total_centered - min_sum) / n_b)
            max_abs = max(abs(diff_max), abs(diff_min))
            tol_ext = max(data_scale, max_abs) * 1e-12
            if max_abs <= tol_ext or abs(max_sum - min_sum) <= tol_ext:
                return 1.0
            if abs(abs(diff_max) - abs(diff_min)) <= tol_ext:
                extreme_ways = ways_max + ways_min
            elif abs(diff_max) > abs(diff_min):
                extreme_ways = ways_max
            else:
                extreme_ways = ways_min
            return min(1.0, extreme_ways / total_ways)

        def _wilson_lower_bound(k: int, n: int, z: float = 3.5) -> float:
            if n <= 0 or k <= 0:
                return 0.0
            p_hat = k / n
            z2 = z * z
            denom = 1.0 + z2 / n
            center = p_hat + z2 / (2.0 * n)
            margin = z * math.sqrt((p_hat * (1.0 - p_hat) + z2 / (4.0 * n)) / n)
            return max(0.0, (center - margin) / denom)

        def _exact_unequal_cluster_min_achievable_p(
            strata: list[tuple[list[int], int]],
            max_distinct_types: int = 6,
            max_states: int = 50000,
        ) -> float | None:
            sig_tol = data_scale * 1e-12 if data_scale > 0.0 else 1e-12
            global_dist: dict[tuple[int, int], tuple[int, float]] = {(0, 0): (1, 0.0)}
            total_ways = 1
            for u_idxs, k_a in strata:
                m = len(u_idxs)
                total_ways *= math.comb(m, k_a)
                sig_groups: dict[tuple[int, int], list[float]] = {}
                for u_i in u_idxs:
                    sz = cluster_sizes[u_i]
                    cs = cluster_sums[u_i]
                    q_key = int(round(cs / sig_tol))
                    if (sz, q_key) in sig_groups:
                        sig_groups[(sz, q_key)].append(cs)
                    elif (sz, q_key - 1) in sig_groups and abs(cs - sig_groups[(sz, q_key - 1)][0]) <= sig_tol:
                        sig_groups[(sz, q_key - 1)].append(cs)
                    elif (sz, q_key + 1) in sig_groups and abs(cs - sig_groups[(sz, q_key + 1)][0]) <= sig_tol:
                        sig_groups[(sz, q_key + 1)].append(cs)
                    else:
                        sig_groups[(sz, q_key)] = [cs]
                if len(sig_groups) > max_distinct_types:
                    return None
                types = [
                    (sz, statistics.fmean(sums), len(sums))
                    for (sz, _qk), sums in sig_groups.items()
                ]
                s_dp: dict[tuple[int, int, int], tuple[int, float]] = {(0, 0, 0): (1, 0.0)}
                for sz, rep_sum, count in types:
                    next_dp: dict[tuple[int, int, int], tuple[int, float]] = {}
                    for (ck, crows, _sqk), (ways, cur_sum) in s_dp.items():
                        max_take = min(count, k_a - ck)
                        for take in range(max_take + 1):
                            new_k = ck + take
                            new_rows = crows + take * sz
                            new_sum = cur_sum + take * rep_sum
                            new_qk = int(round(new_sum / sig_tol))
                            w = ways * math.comb(count, take)
                            state_key = (new_k, new_rows, new_qk)
                            prev = next_dp.get(state_key)
                            if prev is None:
                                next_dp[state_key] = (w, new_sum)
                            else:
                                next_dp[state_key] = (prev[0] + w, prev[1])
                        if len(next_dp) > max_states:
                            return None
                    s_dp = next_dp
                stratum_final: dict[tuple[int, int], tuple[int, float]] = {}
                for (ck, crows, sqk), (ways, rep_sum) in s_dp.items():
                    if ck != k_a:
                        continue
                    prev = stratum_final.get((crows, sqk))
                    if prev is None:
                        stratum_final[(crows, sqk)] = (ways, rep_sum)
                    else:
                        stratum_final[(crows, sqk)] = (prev[0] + ways, prev[1])
                if not stratum_final:
                    return None
                next_global: dict[tuple[int, int], tuple[int, float]] = {}
                for (g_rows, _g_qk), (g_ways, g_sum) in global_dist.items():
                    for (s_rows, _s_qk), (s_ways, s_sum) in stratum_final.items():
                        nr = g_rows + s_rows
                        ns = g_sum + s_sum
                        nqk = int(round(ns / sig_tol))
                        prev = next_global.get((nr, nqk))
                        w = g_ways * s_ways
                        if prev is None:
                            next_global[(nr, nqk)] = (w, ns)
                        else:
                            next_global[(nr, nqk)] = (prev[0] + w, prev[1])
                        if len(next_global) > max_states:
                            return None
                global_dist = next_global

            if total_ways <= 0 or not global_dist:
                return None
            abs_diffs_and_ways: list[tuple[float, int]] = []
            max_abs = 0.0
            for (perm_n_a, _qk), (ways, sum_a) in global_dist.items():
                perm_n_b = n_total - perm_n_a
                if perm_n_a <= 0 or perm_n_b <= 0:
                    continue
                diff = (sum_a / perm_n_a) - ((total_centered - sum_a) / perm_n_b)
                ad = abs(diff)
                if ad > max_abs:
                    max_abs = ad
                abs_diffs_and_ways.append((ad, ways))
            tol_ext = max(data_scale, max_abs) * 1e-12
            if max_abs <= tol_ext:
                return 1.0
            extreme_ways = sum(w for ad, w in abs_diffs_and_ways if ad >= max_abs - tol_ext)
            return min(1.0, extreme_ways / total_ways)

        if data_scale == 0.0:
            min_achievable_p = 1.0
        else:
            exact_min_p: float | None = None
            if permuted_by_unit and unit_permutation_mode == "cluster":
                if len(set(cluster_sizes)) == 1:
                    if unit_block_groups:
                        exact_min_p = _exact_strata_min_achievable_p(
                            [([cluster_sums[u_i] for u_i in u_idxs], k_ub) for u_idxs, k_ub in ublock_specs]
                        )
                    else:
                        exact_min_p = _exact_strata_min_achievable_p([(cluster_sums, n_units_a)])
                else:
                    cluster_strata = (
                        ublock_specs
                        if unit_block_groups
                        else [(list(range(len(unit_base_labels))), n_units_a)]
                    )
                    exact_min_p = _exact_unequal_cluster_min_achievable_p(cluster_strata)
                    mc_abs = [abs(d) for d in perm_diffs]
                    mc_all_abs = [abs_obs, *mc_abs]
                    mc_max_abs = max(mc_all_abs, default=0.0)
                    mc_tol = max(data_scale, mc_max_abs) * 1e-12
                    if exact_min_p is None:
                        if all(v >= mc_max_abs - mc_tol for v in mc_all_abs):
                            exact_min_p = 1.0
                        else:
                            mc_perm_max = max(mc_abs, default=0.0)
                            mc_perm_tol = max(data_scale, mc_perm_max) * 1e-12
                            c_max = sum(1 for v in mc_abs if v >= mc_perm_max - mc_perm_tol)
                            wilson_lb = _wilson_lower_bound(c_max, len(mc_abs), 3.5)
                            if wilson_lb > 0.0:
                                exact_min_p = wilson_lb
            elif permuted_by_unit and unit_permutation_mode == "within-unit":
                exact_min_p = _exact_strata_min_achievable_p(
                    [([centered[i] for i in idxs], k_u) for idxs, k_u in unit_specs]
                )
            elif block_col:
                exact_min_p = _exact_strata_min_achievable_p(
                    [([centered[i] for i in idxs], k_b) for idxs, k_b in block_specs]
                )
            else:
                exact_min_p = _exact_strata_min_achievable_p([(centered, n_a)])

            mc_floor = 1.0 / (1 + n_perm)
            min_achievable_p = max(mc_floor, exact_min_p) if exact_min_p is not None else mc_floor

    perm_mean = statistics.fmean(perm_diffs) if perm_diffs else 0.0
    perm_std = statistics.stdev(perm_diffs) if len(perm_diffs) > 1 else 0.0
    evaluated_count = len(perm_diffs)

    incompatible_estimand = estimand in ("adjusted", "equivalence", "non-parametric")
    if incompatible_estimand:
        verdict = "inconclusive"
        summary = (
            f"Inconclusive label permutation: unadjusted mean-difference permutation ({p_method} p = {p_value:.4f}) "
            f"does not directly test estimand {estimand!r}."
        )
    elif claim_assertion in ("no-difference", "equivalence"):
        verdict = "inconclusive"
        summary = (
            f"Inconclusive label permutation for {claim_assertion!r} claim: observed difference ({obs_diff:.6g}) "
            f"has {p_method} p = {p_value:.4f} (not marking fragile)."
        )
    elif claim_assertion != "effect":
        verdict = "inconclusive"
        summary = (
            f"Inconclusive label permutation: explicit claim_assertion='effect' is required "
            f"(observed difference {obs_diff:.6g}, {p_method} p = {p_value:.4f})."
        )
    elif min_achievable_p > alpha + 1e-12:
        verdict = "inconclusive"
        summary = (
            f"Inconclusive label permutation: design cannot achieve p <= {alpha:g} "
            f"(min achievable p = {min_achievable_p:.4f} > {alpha:g}; {p_method} p = {p_value:.4f})."
        )
    elif p_value <= alpha:
        verdict = "supports"
        summary = (
            f"Observed difference ({obs_diff:.6g}) exceeds permutation null "
            f"({p_method} p = {p_value:.4f} <= {alpha}, {evaluated_count} exchanges)."
        )
    else:
        verdict = "fragile"
        summary = (
            f"Observed difference ({obs_diff:.6g}) does not separate from permutation null "
            f"({p_method} p = {p_value:.4f} > {alpha}; min achievable p = {min_achievable_p:.4f})."
        )

    if id_norm_warnings:
        summary = f"{summary} Warning: {' '.join(id_norm_warnings[:3])}"

    table_rows = [
        {"statistic": "observed_diff", "value": obs_diff},
        {"statistic": "perm_mean", "value": perm_mean},
        {"statistic": "perm_std", "value": perm_std},
        {"statistic": "p_value", "value": p_value},
        {"statistic": "min_achievable_p", "value": min_achievable_p},
        {"statistic": "extreme_count", "value": extreme_count},
    ]

    perm_details: dict = {
        "break_it_kind": "label-permutation",
        "stratified_by_block": stratified_by_block,
        "block_column": block_col,
        "permuted_by_unit": permuted_by_unit,
        "unit_column": unit_col,
        "n_units": n_units,
        "unit_permutation_mode": unit_permutation_mode,
        "p_method": p_method,
        "min_achievable_p": min_achievable_p,
        "claim_assertion": claim_assertion,
        "estimand": estimand,
    }
    if id_norm_warnings:
        perm_details["id_normalization_warnings"] = id_norm_warnings

    payload = {
        "verdict": verdict,
        "summary": summary,
        "metrics": {
            "observed_diff": obs_diff,
            "p_value": p_value,
            "min_achievable_p": min_achievable_p,
            "alpha": alpha,
            "n_permutations": evaluated_count,
            "extreme_count": extreme_count,
            "n_a": n_a,
            "n_b": n_b,
            "perm_mean": perm_mean,
            "perm_std": perm_std,
            "seed": seed,
        },
        "table": {
            "keyColumn": "statistic",
            "columns": ["statistic", "value"],
            "rows": table_rows,
        },
        "figurePath": "figure.svg",
        "details": perm_details,
    }
    svg = _render_perm_svg(perm_diffs, obs_diff, p_value, verdict)
    _write_outputs(pathlib.Path(args.out), payload, svg)


if __name__ == "__main__":
    main()
`;
}

export function createNegativeControlScript(): string {
  return `#!/usr/bin/env python3
"""Break-It check: active condition vs negative control separation test."""
${PYTHON_COMMON_HELPERS}

def _extract_values(
    rows: list[dict[str, str]],
    cond_col: str,
    val_col: str,
    target_label: str,
    unit_col: str | None = None,
) -> tuple[list[float], dict[str, list[float]]]:
    out: list[float] = []
    by_unit: dict[str, list[float]] = collections.defaultdict(list)
    for idx, row in enumerate(rows, start=2):
        if row[cond_col].strip() == target_label:
            val = _to_float_or_none(row[val_col], val_col, idx)
            if val is None:
                continue
            out.append(val)
            if unit_col:
                u_val = row[unit_col].strip()
                if not u_val:
                    _fail(f"empty identifier in unit_column {unit_col!r} at row {idx}")
                by_unit[u_val].append(val)
    if not out:
        _fail(f"no observations matched condition {target_label!r} in column {cond_col!r}")
    return out, by_unit


def _compare_arm(
    arm_vals: list[float],
    base_vals: list[float],
    arm_by_unit: dict[str, list[float]],
    base_by_unit: dict[str, list[float]],
    unit_col: str | None,
    alpha: float,
) -> tuple[float, float, float, bool, bool, bool, int, bool, list[str], int, int, list[float], list[float]]:
    shared_unit_count = 0
    partial_unit_overlap = False
    if unit_col:
        # Always aggregate rows per participant/unit FIRST so repeated readings from one participant
        # can never masquerade as independent replicates or fall back to raw unpaired rows.
        arm_unit_means = {u: statistics.fmean(vals) for u, vals in arm_by_unit.items()}
        base_unit_means = {u: statistics.fmean(vals) for u, vals in base_by_unit.items()}
        arm_units = set(arm_unit_means.keys())
        base_units = set(base_unit_means.keys())
        shared_units = sorted(arm_units & base_units)
        union_units = arm_units | base_units
        shared_unit_count = len(shared_units)
        partial_unit_overlap = shared_unit_count > 0 and shared_unit_count < len(union_units)
        if shared_unit_count >= 2:
            analyzed_arm = [arm_unit_means[u] for u in shared_units]
            analyzed_base = [base_unit_means[u] for u in shared_units]
            diffs = [a - b for a, b in zip(analyzed_arm, analyzed_base)]
            omitted = sorted(union_units - set(shared_units))
            eff, lo, hi, excl = _paired_diff_ci(diffs, alpha)
            return eff, lo, hi, excl, len(diffs) >= 2, True, shared_unit_count, partial_unit_overlap, omitted, len(arm_units), len(base_units), analyzed_arm, analyzed_base
        if shared_unit_count > 0:
            # 1 shared participant: paired CI is impossible (< 2 shared participants) and unpaired
            # Welch is invalid because the arms share a participant. Never fall back to raw rows.
            sole = shared_units[0]
            analyzed_arm = [arm_unit_means[sole]]
            analyzed_base = [base_unit_means[sole]]
            eff = arm_unit_means[sole] - base_unit_means[sole]
            omitted = sorted(union_units - set(shared_units))
            return eff, eff, eff, False, False, True, shared_unit_count, partial_unit_overlap, omitted, len(arm_units), len(base_units), analyzed_arm, analyzed_base
        # Truly unpaired between-subjects design (0 shared participants): run Welch on per-participant means.
        arm_summary = [arm_unit_means[u] for u in sorted(arm_units)]
        base_summary = [base_unit_means[u] for u in sorted(base_units)]
        eff, lo, hi, excl = _welch_diff_ci(arm_summary, base_summary, alpha)
        evaluable = len(arm_summary) >= 2 and len(base_summary) >= 2
        return eff, lo, hi, excl, evaluable, False, 0, False, [], len(arm_units), len(base_units), arm_summary, base_summary
    eff, lo, hi, excl = _welch_diff_ci(arm_vals, base_vals, alpha)
    return eff, lo, hi, excl, (len(arm_vals) >= 2 and len(base_vals) >= 2), False, shared_unit_count, partial_unit_overlap, [], len(arm_vals), len(base_vals), list(arm_vals), list(base_vals)


def _render_control_svg(active_eff: float, active_lo: float, active_hi: float, ctrl_eff: float, ctrl_lo: float, ctrl_hi: float, limit: float | None, verdict: str, ci_label: str = "95%") -> str:
    width = 580
    height = 240
    left_pad = 155
    right_pad = 40
    top_pad = 46
    bottom_pad = 42
    plot_w = width - left_pad - right_pad

    vals = [0.0, active_eff, active_lo, active_hi, ctrl_eff, ctrl_lo, ctrl_hi]
    if limit is not None:
        vals.extend([-limit, limit])
    lo = min(vals)
    hi = max(vals)
    span = hi - lo if hi > lo else 1.0
    lo -= span * 0.12
    hi += span * 0.12

    def x_pos(v: float) -> float:
        return left_pad + ((v - lo) / (hi - lo)) * plot_w

    zero_x = x_pos(0.0)
    ctrl_color = WONG_GREEN if verdict == "supports" else (WONG_ORANGE if verdict == "inconclusive" else WONG_VERMILION)
    arms = [
        ("Active effect", active_eff, active_lo, active_hi, WONG_BLUE),
        ("Negative control", ctrl_eff, ctrl_lo, ctrl_hi, ctrl_color),
    ]
    lines = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" width="{width}" height="{height}">',
        f'<rect width="{width}" height="{height}" fill="#FFFFFF"/>',
        f'<text x="16" y="26" font-family="{FONT_SANS}" font-size="14" font-weight="600" fill="{INK_DARK}">Active vs negative control effect ({xml_escape(ci_label)} CI)</text>',
        f'<line x1="{zero_x:.1f}" y1="{top_pad}" x2="{zero_x:.1f}" y2="{height - bottom_pad}" stroke="{INK_MUTED}" stroke-dasharray="4 3" stroke-width="1.2"/>',
    ]
    if limit is not None:
        for bound in (-limit, limit):
            bx = x_pos(bound)
            lines.append(f'<line x1="{bx:.1f}" y1="{top_pad}" x2="{bx:.1f}" y2="{height - bottom_pad}" stroke="{WONG_ORANGE}" stroke-dasharray="2 3" stroke-width="1.2"/>')
    for idx, (label, eff, elo, ehi, color) in enumerate(arms):
        y = top_pad + 38 + idx * 58
        bx = min(zero_x, x_pos(eff))
        bw = abs(x_pos(eff) - zero_x)
        lines.append(f'<text x="{left_pad - 10}" y="{y + 4}" text-anchor="end" font-family="{FONT_SANS}" font-size="12" fill="{INK_DARK}">{xml_escape(label)}</text>')
        lines.append(f'<rect x="{bx:.1f}" y="{y - 11}" width="{max(2.0, bw):.1f}" height="22" rx="3" fill="{color}" opacity="0.28"/>')
        lines.append(f'<line x1="{x_pos(elo):.1f}" y1="{y}" x2="{x_pos(ehi):.1f}" y2="{y}" stroke="{color}" stroke-width="2.4"/>')
        lines.append(f'<circle cx="{x_pos(eff):.1f}" cy="{y}" r="4.5" fill="{color}"/>')
    axis_y = height - bottom_pad + 10
    lines.append(f'<line x1="{left_pad}" y1="{axis_y - 10}" x2="{width - right_pad}" y2="{axis_y - 10}" stroke="{GRID_LIGHT}" stroke-width="1"/>')
    for tick in [lo, 0.0, hi]:
        lines.append(f'<text x="{x_pos(tick):.1f}" y="{axis_y + 10}" text-anchor="middle" font-family="{FONT_SANS}" font-size="10" fill="{INK_MUTED}">{tick:.2f}</text>')
    lines.append("</svg>")
    return "\\n".join(lines)


def main() -> None:
    args = _parse_args()
    params_path = pathlib.Path(args.params)
    params = _load_params(params_path)
    csv_path = _resolve_csv(str(_require_param(params, "input_csv")), params_path)
    cond_col = str(_require_param(params, "condition_column"))
    val_col = str(_require_param(params, "value_column"))
    baseline_lbl = str(_require_param(params, "baseline_label"))
    active_lbl = str(_require_param(params, "active_label"))
    control_lbl = str(_require_param(params, "control_label"))
    control_csv_raw = params.get("control_csv")
    control_baseline_lbl = str(params.get("control_baseline_label", baseline_lbl))
    if control_lbl == control_baseline_lbl:
        _fail(
            f"control_label ({control_lbl!r}) must differ from baseline label ({control_baseline_lbl!r}); "
            "cannot compare a baseline arm against itself as a negative control"
        )
    same_source = True
    resolved_control_csv_path = csv_path
    if control_csv_raw:
        resolved_control_csv_path = _resolve_csv(str(control_csv_raw), params_path)
        same_source = resolved_control_csv_path.resolve() == csv_path.resolve()
    if same_source and control_lbl == active_lbl:
        _fail(
            f"control_label ({control_lbl!r}) must differ from active_label ({active_lbl!r}) on the same source file; "
            "cannot reuse the active arm as a negative control"
        )
    unit_col = params.get("unit_column")
    max_abs = params.get("max_control_abs_effect")
    if max_abs is None:
        max_abs = params.get("max_control_abs")
    max_ratio = params.get("max_control_ratio")
    min_floor = params.get("min_practical_floor")
    refutes_on_failure = bool(params.get("refutes_claim_on_failure", False))
    alpha = float(params.get("alpha", 0.05))
    if not math.isfinite(alpha) or alpha <= 0.0 or alpha >= 1.0:
        _fail(f"alpha must be strictly between 0 and 1 (got {alpha!r})")
    if max_abs is None and max_ratio is None:
        max_ratio = 0.25
    max_abs_f = float(max_abs) if max_abs is not None else None
    max_ratio_f = float(max_ratio) if max_ratio is not None else None
    min_floor_f = float(min_floor) if min_floor is not None else None
    min_active_f = float(params.get("min_active_abs_effect", 0.0))
    if max_abs_f is not None and (not math.isfinite(max_abs_f) or max_abs_f < 0.0):
        _fail(f"max_control_abs_effect must be a finite number >= 0 (got {max_abs_f!r})")
    if max_ratio_f is not None and (not math.isfinite(max_ratio_f) or max_ratio_f < 0.0):
        _fail(f"max_control_ratio must be a finite number >= 0 (got {max_ratio_f!r})")
    if min_floor_f is not None and (not math.isfinite(min_floor_f) or min_floor_f < 0.0):
        _fail(f"min_practical_floor must be a finite number >= 0 (got {min_floor_f!r})")
    if not math.isfinite(min_active_f) or min_active_f < 0.0:
        _fail(f"min_active_abs_effect must be a finite number >= 0 (got {min_active_f!r})")

    req_cols = [cond_col, val_col]
    if unit_col:
        req_cols.append(str(unit_col))
    active_rows = _read_csv_rows(
        csv_path,
        req_cols,
        params.get("delimiter"),
        table_layout=_extract_table_layout_params(params),
    )
    if control_csv_raw:
        control_delim = params.get("control_delimiter", params.get("delimiter"))
        control_rows = _read_csv_rows(resolved_control_csv_path, req_cols, control_delim)
    else:
        control_rows = active_rows

    unit_col_str = str(unit_col) if unit_col else None
    base_vals, base_by_unit = _extract_values(active_rows, cond_col, val_col, baseline_lbl, unit_col_str)
    act_vals, act_by_unit = _extract_values(active_rows, cond_col, val_col, active_lbl, unit_col_str)
    ctrl_base_vals, ctrl_base_by_unit = _extract_values(control_rows, cond_col, val_col, control_baseline_lbl, unit_col_str)
    ctrl_vals, ctrl_by_unit = _extract_values(control_rows, cond_col, val_col, control_lbl, unit_col_str)
    id_norm_warnings: list[str] = (
        _detect_id_normalization_warnings(
            list(base_by_unit.keys()) + list(act_by_unit.keys()) + list(ctrl_base_by_unit.keys()) + list(ctrl_by_unit.keys()),
            unit_col_str,
        )
        if unit_col_str
        else []
    )

    (
        active_eff,
        active_lo,
        active_hi,
        active_excl,
        active_evaluable,
        active_paired,
        active_shared_units,
        active_partial_overlap,
        active_omitted_participants,
        n_active_units,
        n_baseline_units,
        active_analyzed_arm_vals,
        active_analyzed_base_vals,
    ) = _compare_arm(act_vals, base_vals, act_by_unit, base_by_unit, unit_col_str, alpha)
    (
        ctrl_eff,
        ctrl_lo,
        ctrl_hi,
        ctrl_excl,
        ctrl_evaluable,
        ctrl_paired,
        ctrl_shared_units,
        ctrl_partial_overlap,
        ctrl_omitted_participants,
        n_control_units,
        n_control_baseline_units,
        ctrl_analyzed_arm_vals,
        _ctrl_analyzed_base_vals,
    ) = _compare_arm(ctrl_vals, ctrl_base_vals, ctrl_by_unit, ctrl_base_by_unit, unit_col_str, alpha)
    omitted_participants = sorted(set(active_omitted_participants) | set(ctrl_omitted_participants))

    ci_pct_label = f"{round((1.0 - alpha) * 100.0, 6):g}%"
    abs_active = abs(active_eff)
    abs_ctrl = abs(ctrl_eff)
    data_scale = max((abs(v) for v in active_analyzed_base_vals + active_analyzed_arm_vals), default=0.0)
    zero_tol = data_scale * 1e-15
    active_nonzero = abs_active > zero_tol
    active_ref = min(abs(active_lo), abs(active_hi)) if (active_evaluable and active_excl) else 0.0
    active_ok = active_evaluable and active_nonzero and active_excl and (abs_active >= min_active_f)
    ratio = (abs_ctrl / abs_active) if active_nonzero else None

    # Preserve max_control_ratio AND optional max_control_abs_effect as a strict conjunction.
    ratio_limit = (max_ratio_f * active_ref) if (max_ratio_f is not None and active_ok) else None
    if min_floor_f is not None and ratio_limit is not None:
        ratio_limit = max(ratio_limit, min_floor_f)
    eff_limit_candidates = [x for x in (ratio_limit, max_abs_f) if x is not None]
    effective_max = min(eff_limit_candidates) if eff_limit_candidates else None

    # Never scale the absolute-limit tolerance by abs(active_effect).
    abs_tol = max(abs(max_abs_f), 1e-12) * 1e-12 if max_abs_f is not None else 0.0
    ratio_tol = max(abs(ratio_limit), 1e-12) * 1e-12 if ratio_limit is not None else 0.0
    abs_ok = True if max_abs_f is None else (
        ctrl_evaluable and (ctrl_lo >= -max_abs_f - abs_tol) and (ctrl_hi <= max_abs_f + abs_tol)
    )
    ratio_ok = True if max_ratio_f is None else (
        active_ok
        and ctrl_evaluable
        and ratio_limit is not None
        and (ctrl_lo >= -ratio_limit - ratio_tol)
        and (ctrl_hi <= ratio_limit + ratio_tol)
    )

    failure_verdict = "contradicts" if refutes_on_failure else "fragile"
    ci_within_bounds = False

    if unit_col_str:
        active_part_desc = (
            f"n_paired_participants={active_shared_units}, omitted_participants={len(active_omitted_participants)}"
            if active_paired
            else f"n_participants={n_active_units} vs {n_baseline_units}, omitted_participants={len(active_omitted_participants)}"
        )
        ctrl_part_desc = (
            f"n_paired_participants={ctrl_shared_units}, omitted_participants={len(ctrl_omitted_participants)}"
            if ctrl_paired
            else f"n_participants={n_control_units} vs {n_control_baseline_units}, omitted_participants={len(ctrl_omitted_participants)}"
        )
        participant_summary_suffix = (
            f" [analyzed participants: active ({active_part_desc}); control ({ctrl_part_desc}); "
            f"omitted_participants={len(omitted_participants)}]"
        )
    else:
        participant_summary_suffix = ""

    if not active_evaluable or not ctrl_evaluable:
        clean_control = False
        verdict = "inconclusive"
        if unit_col_str:
            summary = (
                f"Inconclusive negative control: insufficient distinct/shared participants in {unit_col_str!r} for a {ci_pct_label} CI "
                f"(baseline_units={n_baseline_units}, active_units={n_active_units}, active_shared={active_shared_units}, "
                f"control_baseline_units={n_control_baseline_units}, control_units={n_control_units}, control_shared={ctrl_shared_units}, "
                f"omitted_participants={len(omitted_participants)})."
            )
        else:
            summary = (
                f"Inconclusive negative control: insufficient replicates per arm for a {ci_pct_label} CI "
                f"(n_baseline={len(base_vals)}, n_active={len(act_vals)}, n_control_baseline={len(ctrl_base_vals)}, n_control={len(ctrl_vals)})."
            )
    elif not active_ok or effective_max is None:
        clean_control = False
        verdict = "inconclusive"
        summary = (
            f"Inconclusive negative control: active effect ({active_eff:+.6g}, {ci_pct_label} CI [{active_lo:+.6g}, {active_hi:+.6g}]) "
            f"is weak or indistinguishable from baseline (control effect {ctrl_eff:+.6g}).{participant_summary_suffix}"
        )
    else:
        ci_within_bounds = abs_ok and ratio_ok
        exceeds_abs_bound = (max_abs_f is not None) and (abs_ctrl > max_abs_f + abs_tol)
        exceeds_ratio_bound = (ratio_limit is not None) and (abs_ctrl > ratio_limit + ratio_tol)
        if ci_within_bounds:
            clean_control = True
            verdict = "supports"
            summary = (
                f"Negative control is cleanly flat ({ctrl_eff:+.6g}, {ci_pct_label} CI [{ctrl_lo:+.6g}, {ctrl_hi:+.6g}] "
                f"within [-{effective_max:.6g}, +{effective_max:.6g}]; active {active_eff:+.6g}).{participant_summary_suffix}"
            )
        elif ctrl_excl and (exceeds_abs_bound or exceeds_ratio_bound):
            clean_control = False
            verdict = failure_verdict
            summary = (
                f"Negative control shows spurious effect ({ctrl_eff:+.6g}, {ci_pct_label} CI [{ctrl_lo:+.6g}, {ctrl_hi:+.6g}] "
                f"excludes 0 and exceeds effective bound {effective_max:.6g}; active {active_eff:+.6g}).{participant_summary_suffix}"
            )
        else:
            clean_control = False
            verdict = "inconclusive"
            summary = (
                f"Inconclusive negative control: control effect ({ctrl_eff:+.6g}, {ci_pct_label} CI [{ctrl_lo:+.6g}, {ctrl_hi:+.6g}]) "
                f"is neither wholly within [-{effective_max:.6g}, +{effective_max:.6g}] nor decisively nonzero above bound.{participant_summary_suffix}"
            )

    if id_norm_warnings:
        summary = f"{summary} Warning: {' '.join(id_norm_warnings[:3])}"

    plot_limit = effective_max
    base_analyzed_mean = statistics.fmean(active_analyzed_base_vals) if active_analyzed_base_vals else 0.0
    act_analyzed_mean = statistics.fmean(active_analyzed_arm_vals) if active_analyzed_arm_vals else 0.0
    ctrl_analyzed_mean = statistics.fmean(ctrl_analyzed_arm_vals) if ctrl_analyzed_arm_vals else 0.0
    if unit_col_str:
        baseline_analyzed_n = len(active_analyzed_base_vals)
        active_analyzed_n = len(active_analyzed_arm_vals)
        ctrl_analyzed_n = len(ctrl_analyzed_arm_vals)
        table_columns = [
            "arm",
            "n",
            "n_participants",
            "n_paired_participants",
            "omitted_participants",
            "mean",
            "effect_vs_baseline",
            "ci_low",
            "ci_high",
        ]
        table_rows = [
            {
                "arm": "baseline",
                "n": baseline_analyzed_n,
                "n_participants": n_baseline_units,
                "n_paired_participants": active_shared_units if active_paired else 0,
                "omitted_participants": len(active_omitted_participants),
                "mean": base_analyzed_mean,
                "effect_vs_baseline": 0.0,
                "ci_low": 0.0,
                "ci_high": 0.0,
            },
            {
                "arm": "active",
                "n": active_analyzed_n,
                "n_participants": n_active_units,
                "n_paired_participants": active_shared_units if active_paired else 0,
                "omitted_participants": len(active_omitted_participants),
                "mean": act_analyzed_mean,
                "effect_vs_baseline": active_eff,
                "ci_low": active_lo,
                "ci_high": active_hi,
            },
            {
                "arm": "control",
                "n": ctrl_analyzed_n,
                "n_participants": n_control_units,
                "n_paired_participants": ctrl_shared_units if ctrl_paired else 0,
                "omitted_participants": len(ctrl_omitted_participants),
                "mean": ctrl_analyzed_mean,
                "effect_vs_baseline": ctrl_eff,
                "ci_low": ctrl_lo,
                "ci_high": ctrl_hi,
            },
        ]
    else:
        table_columns = ["arm", "n", "mean", "effect_vs_baseline", "ci_low", "ci_high"]
        table_rows = [
            {"arm": "baseline", "n": len(active_analyzed_base_vals), "mean": base_analyzed_mean, "effect_vs_baseline": 0.0, "ci_low": 0.0, "ci_high": 0.0},
            {"arm": "active", "n": len(active_analyzed_arm_vals), "mean": act_analyzed_mean, "effect_vs_baseline": active_eff, "ci_low": active_lo, "ci_high": active_hi},
            {"arm": "control", "n": len(ctrl_analyzed_arm_vals), "mean": ctrl_analyzed_mean, "effect_vs_baseline": ctrl_eff, "ci_low": ctrl_lo, "ci_high": ctrl_hi},
        ]

    metrics = {
        "active_effect": active_eff,
        "control_effect": ctrl_eff,
        "abs_control_effect": abs_ctrl,
        "n_baseline": (active_shared_units if active_paired else n_baseline_units) if unit_col_str else len(base_vals),
        "n_active": (active_shared_units if active_paired else n_active_units) if unit_col_str else len(act_vals),
        "n_control": (ctrl_shared_units if ctrl_paired else n_control_units) if unit_col_str else len(ctrl_vals),
        "active_effect_evaluable": active_nonzero and active_evaluable,
        "control_passed": clean_control,
    }
    if unit_col_str:
        metrics["n_baseline_rows"] = len(base_vals)
        metrics["n_active_rows"] = len(act_vals)
        metrics["n_control_rows"] = len(ctrl_vals)
        metrics["n_active_paired_participants"] = active_shared_units if active_paired else 0
        metrics["n_control_paired_participants"] = ctrl_shared_units if ctrl_paired else 0
        metrics["omitted_participants"] = len(omitted_participants)
    if ratio is not None:
        metrics["control_to_active_ratio"] = ratio
    if effective_max is not None:
        metrics["effective_max"] = effective_max

    neg_details: dict = {
        "break_it_kind": "negative-control",
        "abs_threshold_passed": abs_ok,
        "ratio_threshold_passed": ratio_ok,
        "active_threshold_passed": active_ok,
        "active_effect_evaluable": active_nonzero and active_evaluable,
        "active_evaluable": active_evaluable,
        "control_evaluable": ctrl_evaluable,
        "active_paired": active_paired,
        "control_paired": ctrl_paired,
        "active_shared_unit_count": active_shared_units,
        "control_shared_unit_count": ctrl_shared_units,
        "active_partial_unit_overlap": active_partial_overlap,
        "control_partial_unit_overlap": ctrl_partial_overlap,
        "n_baseline_units": n_baseline_units,
        "n_active_units": n_active_units,
        "n_control_baseline_units": n_control_baseline_units,
        "n_control_units": n_control_units,
        "active_omitted_participants": active_omitted_participants,
        "control_omitted_participants": ctrl_omitted_participants,
        "omitted_participants": omitted_participants,
        "active_ref": active_ref,
        "effective_max": effective_max,
        "ci_within_bounds": ci_within_bounds,
        "control_ci_excludes_zero": ctrl_excl,
        "max_control_abs_effect": max_abs_f,
        "max_control_ratio": max_ratio_f,
        "min_practical_floor": min_floor_f,
        "refutes_claim_on_failure": refutes_on_failure,
    }
    if id_norm_warnings:
        neg_details["id_normalization_warnings"] = id_norm_warnings

    payload = {
        "verdict": verdict,
        "summary": summary,
        "metrics": metrics,
        "table": {
            "keyColumn": "arm",
            "columns": table_columns,
            "rows": table_rows,
        },
        "figurePath": "figure.svg",
        "details": neg_details,
    }
    svg = _render_control_svg(active_eff, active_lo, active_hi, ctrl_eff, ctrl_lo, ctrl_hi, plot_limit, verdict, ci_pct_label)
    _write_outputs(pathlib.Path(args.out), payload, svg)


if __name__ == "__main__":
    main()
`;
}

export function createSubgroupReversalScript(): string {
  return `#!/usr/bin/env python3
"""Break-It check: Simpson's paradox / batch confounder subgroup reversal detector."""
${PYTHON_COMMON_HELPERS}

def _sign(val: float, eps: float = 1e-12) -> int:
    if val > eps:
        return 1
    if val < -eps:
        return -1
    return 0


def _format_threshold_pct(frac: float) -> str:
    pct = frac * 100.0
    if pct >= 0.0001:
        return f"{pct:.6f}".rstrip("0").rstrip(".")
    return f"{pct:g}"


def _format_subthreshold_clause(
    agreeing: int,
    opposing: int,
    informative: int,
    evaluable: int,
    min_opp: float | None,
) -> str:
    if opposing == 0:
        return f"Sign consistent ({agreeing} of {evaluable} subgroups agree)"
    subgroup_scope = (
        f"{opposing} of {evaluable} subgroups"
        if informative == evaluable
        else f"{opposing} of {informative} informative subgroups ({evaluable} evaluable)"
    )
    if min_opp is None:
        return f"{subgroup_scope} oppose the pooled direction, below the >50% majority threshold"
    pct_str = _format_threshold_pct(min_opp)
    return f"{subgroup_scope} oppose the pooled direction, below the {pct_str}% threshold"


def _render_reversal_svg(
    pooled_diff: float,
    table_rows: list[dict],
    reversal_detected: bool,
    verdict: str = "supports",
    evaluable: int = 0,
    agreeing: int = 0,
    opposing: int = 0,
    informative: int | None = None,
    min_opp: float | None = None,
) -> str:
    eff_informative = evaluable if informative is None else informative
    if reversal_detected:
        title = "Subgroup reversal detected (Simpson's paradox)"
    elif verdict == "inconclusive":
        if evaluable < 2:
            title = "Subgroup reversal — inconclusive (<2 comparable subgroups)"
        else:
            title = "Subgroup reversal — inconclusive (0 informative strata)"
    elif opposing == 0 and agreeing == evaluable:
        title = "Pooled vs within-stratum effects (sign consistent)"
    else:
        title = _format_subthreshold_clause(agreeing, opposing, eff_informative, evaluable, min_opp)
    width = max(620, 32 + int(len(title) * 7.8))
    row_h = 34
    top_pad = 46
    bottom_pad = 40
    left_pad = 170
    right_pad = 40
    entries = [{"label": "Pooled (overall)", "diff": pooled_diff, "is_pooled": True, "opposes": reversal_detected}] + [
        {"label": f"Stratum: {r['stratum']}", "diff": float(r["diff"]), "is_pooled": False, "opposes": bool(r["opposes_pooled"])}
        for r in table_rows
    ]
    height = top_pad + len(entries) * row_h + bottom_pad
    plot_w = width - left_pad - right_pad
    vals = [0.0] + [e["diff"] for e in entries]
    lo = min(vals)
    hi = max(vals)
    span = hi - lo if hi > lo else 1.0
    lo -= span * 0.14
    hi += span * 0.14

    def x_pos(v: float) -> float:
        return left_pad + ((v - lo) / (hi - lo)) * plot_w

    zero_x = x_pos(0.0)
    lines = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" width="{width}" height="{height}">',
        f'<rect width="{width}" height="{height}" fill="#FFFFFF"/>',
        f'<text x="16" y="26" font-family="{FONT_SANS}" font-size="14" font-weight="600" fill="{INK_DARK}">{xml_escape(title)}</text>',
        f'<line x1="{zero_x:.1f}" y1="{top_pad - 4}" x2="{zero_x:.1f}" y2="{height - bottom_pad}" stroke="{INK_MUTED}" stroke-dasharray="4 3" stroke-width="1.2"/>',
    ]
    for idx, entry in enumerate(entries):
        y = top_pad + idx * row_h + row_h * 0.5
        diff = entry["diff"]
        bx = min(zero_x, x_pos(diff))
        bw = abs(x_pos(diff) - zero_x)
        if entry["is_pooled"]:
            color = WONG_BLUE
            weight = "600"
        else:
            color = WONG_VERMILION if entry["opposes"] else WONG_GREEN
            weight = "400"
        lines.append(f'<text x="{left_pad - 10}" y="{y + 4:.1f}" text-anchor="end" font-family="{FONT_SANS}" font-size="11" font-weight="{weight}" fill="{INK_DARK}">{xml_escape(str(entry["label"]))}</text>')
        lines.append(f'<rect x="{bx:.1f}" y="{y - 9:.1f}" width="{max(2.0, bw):.1f}" height="18" rx="3" fill="{color}"/>')
    axis_y = height - bottom_pad + 8
    lines.append(f'<line x1="{left_pad}" y1="{axis_y - 8}" x2="{width - right_pad}" y2="{axis_y - 8}" stroke="{GRID_LIGHT}" stroke-width="1"/>')
    for tick in [lo, 0.0, hi]:
        lines.append(f'<text x="{x_pos(tick):.1f}" y="{axis_y + 10}" text-anchor="middle" font-family="{FONT_SANS}" font-size="10" fill="{INK_MUTED}">{tick:.2f}</text>')
    lines.append("</svg>")
    return "\\n".join(lines)


def main() -> None:
    args = _parse_args()
    params_path = pathlib.Path(args.params)
    params = _load_params(params_path)
    csv_path = _resolve_csv(str(_require_param(params, "input_csv")), params_path)
    cond_col = str(_require_param(params, "condition_column"))
    val_col = str(_require_param(params, "value_column"))
    stratum_col = str(_require_param(params, "stratum_column"))
    group_a = str(_require_param(params, "group_a"))
    group_b = str(_require_param(params, "group_b"))
    reversal_verdict = str(params.get("reversal_verdict", "contradicts"))
    if reversal_verdict not in ("contradicts", "fragile"):
        _fail("reversal_verdict must be 'contradicts' or 'fragile'")
    min_opp_raw = params.get("min_opposing_fraction")
    if min_opp_raw is not None:
        min_opp = float(min_opp_raw)
        if not math.isfinite(min_opp) or min_opp <= 0.0 or min_opp > 1.0:
            _fail(f"min_opposing_fraction must be strictly greater than 0 and <= 1 (got {min_opp!r})")
    else:
        min_opp = None

    raw_rows = _read_csv_rows(
        csv_path,
        [cond_col, val_col, stratum_col],
        params.get("delimiter"),
        table_layout=_extract_table_layout_params(params),
    )
    pooled_a: list[float] = []
    pooled_b: list[float] = []
    by_stratum: dict[str, dict[str, list[float]]] = collections.defaultdict(lambda: {"a": [], "b": []})

    for idx, row in enumerate(raw_rows, start=2):
        cond = row[cond_col].strip()
        if cond not in (group_a, group_b):
            continue
        val = _to_float_or_none(row[val_col], val_col, idx)
        if val is None:
            continue
        stratum = row[stratum_col].strip()
        if not stratum:
            _fail(f"empty value in stratum_column {stratum_col!r} at row {idx}")
        if cond == group_a:
            pooled_a.append(val)
            by_stratum[stratum]["a"].append(val)
        else:
            pooled_b.append(val)
            by_stratum[stratum]["b"].append(val)

    if not pooled_a or not pooled_b:
        _fail(f"both {group_a!r} and {group_b!r} must have observations in {cond_col!r}")

    data_scale = max((abs(v) for v in pooled_a + pooled_b), default=0.0)
    sign_eps = data_scale * 1e-12
    pooled_diff = statistics.fmean(pooled_a) - statistics.fmean(pooled_b)
    pooled_sign = _sign(pooled_diff, sign_eps)

    table_rows = []
    evaluable = 0
    informative = 0
    opposing = 0
    agreeing = 0
    weighted_num = 0.0
    weighted_den = 0.0

    for stratum in sorted(by_stratum.keys()):
        a_vals = by_stratum[stratum]["a"]
        b_vals = by_stratum[stratum]["b"]
        if not a_vals or not b_vals:
            continue
        evaluable += 1
        m_a = statistics.fmean(a_vals)
        m_b = statistics.fmean(b_vals)
        s_diff = m_a - m_b
        s_sign = _sign(s_diff, sign_eps)
        weight = (len(a_vals) * len(b_vals)) / (len(a_vals) + len(b_vals))
        weighted_num += weight * s_diff
        weighted_den += weight
        opp = False
        if pooled_sign != 0 and s_sign != 0:
            informative += 1
            if s_sign == -pooled_sign:
                opposing += 1
                opp = True
            else:
                agreeing += 1
        table_rows.append({
            "stratum": stratum,
            "n_a": len(a_vals),
            "n_b": len(b_vals),
            "mean_a": round(m_a, 6),
            "mean_b": round(m_b, 6),
            "diff": round(s_diff, 6),
            "opposes_pooled": opp,
        })

    if evaluable == 0:
        _fail(f"no stratum in {stratum_col!r} contains both {group_a!r} and {group_b!r}")

    weighted_diff = weighted_num / weighted_den if weighted_den > 0.0 else 0.0
    opp_fraction = (opposing / informative) if informative > 0 else 0.0
    if evaluable < 2:
        reversal_detected = False
        verdict = "inconclusive"
        summary = (
            f"Inconclusive subgroup reversal check: fewer than 2 subgroups ({evaluable}) had comparable "
            f"non-missing numeric outcomes in both {group_a!r} and {group_b!r} "
            f"(pooled effect {pooled_diff:+.4f}, stratified weighted diff {weighted_diff:+.4f})."
        )
    elif informative == 0:
        reversal_detected = False
        verdict = "inconclusive"
        summary = (
            f"Inconclusive subgroup reversal check: 0 informative strata (pooled effect {pooled_diff:+.4f}, "
            f"stratified weighted diff {weighted_diff:+.4f}; {evaluable} evaluable strata)."
        )
    else:
        if min_opp is not None:
            reversal_detected = (opposing >= 1) and (opp_fraction >= min_opp)
        else:
            reversal_detected = (opposing >= 1) and (opposing > agreeing)
        verdict = reversal_verdict if reversal_detected else "supports"
        if reversal_detected:
            summary = (
                f"Subgroup reversal (Simpson's paradox): pooled effect is {pooled_diff:+.4f}, "
                f"but {opposing}/{informative} strata have the opposite sign (stratified weighted diff {weighted_diff:+.4f})."
            )
        elif opposing == 0 and agreeing == evaluable:
            summary = (
                f"Effect direction is consistent across strata: pooled {pooled_diff:+.4f}, "
                f"stratified weighted diff {weighted_diff:+.4f} ({agreeing}/{informative} strata agree)."
            )
        else:
            clause = _format_subthreshold_clause(agreeing, opposing, informative, evaluable, min_opp)
            summary = (
                f"{clause}: pooled {pooled_diff:+.4f}, "
                f"stratified weighted diff {weighted_diff:+.4f} ({agreeing}/{informative} informative strata agree, {opposing} oppose)."
            )

    payload = {
        "verdict": verdict,
        "summary": summary,
        "metrics": {
            "pooled_diff": round(pooled_diff, 6),
            "weighted_stratum_diff": round(weighted_diff, 6),
            "pooled_n_a": len(pooled_a),
            "pooled_n_b": len(pooled_b),
            "total_strata": len(by_stratum),
            "evaluable_strata": evaluable,
            "informative_strata": informative,
            "opposing_strata": opposing,
            "agreeing_strata": agreeing,
            "opposing_fraction": round(opp_fraction, 6),
            "reversal_detected": reversal_detected,
        },
        "table": {
            "keyColumn": "stratum",
            "columns": ["stratum", "n_a", "n_b", "mean_a", "mean_b", "diff", "opposes_pooled"],
            "rows": table_rows,
        },
        "figurePath": "figure.svg",
        "details": {
            "break_it_kind": "subgroup-reversal",
            "stratum_column": stratum_col,
            "reversal_verdict": reversal_verdict,
        },
    }
    svg = _render_reversal_svg(
        pooled_diff,
        table_rows,
        reversal_detected,
        verdict,
        evaluable,
        agreeing,
        opposing,
        informative,
        min_opp,
    )
    _write_outputs(pathlib.Path(args.out), payload, svg)


if __name__ == "__main__":
    main()
`;
}

export function createBreakItScript(kind: BreakItCheckType): string {
  switch (kind) {
    case "leave-one-group-out":
      return createLeaveOneGroupOutScript();
    case "cutoff-sweep":
      return createCutoffSweepScript();
    case "duplicate-rows":
      return createDuplicateRowsScript();
    case "label-permutation":
      return createLabelPermutationScript();
    case "negative-control":
      return createNegativeControlScript();
    case "subgroup-reversal":
      return createSubgroupReversalScript();
  }
}
