// Deterministic pure-Python-stdlib Break-It check templates and parameter builders.

export type BreakItCheckType =
  | "leave-one-group-out"
  | "cutoff-sweep"
  | "duplicate-rows"
  | "label-permutation"
  | "negative-control"
  | "subgroup-reversal";

export interface LeaveOneGroupOutParams {
  input_csv: string;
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

export interface CutoffSweepParams {
  input_csv: string;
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

export interface DuplicateRowsParams {
  input_csv: string;
  id_column: string;
  value_columns: string[];
  max_duplicate_fraction?: number;
}

export interface LabelPermutationParams {
  input_csv: string;
  condition_column: string;
  value_column: string;
  group_a: string;
  group_b: string;
  block_column?: string;
  unit_column?: string;
  n_permutations?: number;
  alpha?: number;
  seed?: number;
}

export interface NegativeControlParams {
  input_csv: string;
  condition_column: string;
  value_column: string;
  baseline_label: string;
  active_label: string;
  control_label: string;
  control_csv?: string;
  control_baseline_label?: string;
  max_control_abs_effect?: number;
  max_control_ratio?: number;
  min_active_abs_effect?: number;
}

export interface SubgroupReversalParams {
  input_csv: string;
  condition_column: string;
  value_column: string;
  stratum_column: string;
  group_a: string;
  group_b: string;
  reversal_verdict?: "contradicts" | "fragile";
  min_opposing_fraction?: number;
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
  return {
    input_csv: assertNonEmptyString(params.input_csv, "input_csv"),
    id_column: assertNonEmptyString(params.id_column, "id_column"),
    value_columns: params.value_columns.map((c, idx) => assertNonEmptyString(c, `value_columns[${idx}]`)),
    max_duplicate_fraction: maxDup,
  };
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
  if (params.control_baseline_label !== undefined) {
    built.control_baseline_label = assertNonEmptyString(params.control_baseline_label, "control_baseline_label");
  }
  if (params.max_control_abs_effect !== undefined) {
    assertFiniteNumber(params.max_control_abs_effect, "max_control_abs_effect");
    if (params.max_control_abs_effect < 0) {
      throw new Error('Break-It parameter "max_control_abs_effect" must be >= 0.');
    }
    built.max_control_abs_effect = params.max_control_abs_effect;
  }
  if (params.max_control_ratio !== undefined) {
    assertFiniteNumber(params.max_control_ratio, "max_control_ratio");
    if (params.max_control_ratio < 0) {
      throw new Error('Break-It parameter "max_control_ratio" must be >= 0.');
    }
    built.max_control_ratio = params.max_control_ratio;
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
import csv
import decimal
import json
import math
import pathlib
import random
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


def _fail(message: str) -> None:
    sys.stderr.write(f"ERROR: {message}\\n")
    sys.exit(1)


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


def _read_csv_rows(csv_path: pathlib.Path, required_columns: list[str]) -> list[dict[str, str]]:
    delimiter = "\\t" if str(csv_path).lower().endswith(".tsv") else ","
    table_fmt = "TSV" if delimiter == "\\t" else "CSV"
    with csv_path.open("r", encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle, delimiter=delimiter)
        if reader.fieldnames is None:
            _fail(f"{table_fmt} file has no header row: {csv_path}")
        missing = [col for col in required_columns if col not in reader.fieldnames]
        if missing:
            _fail(f"missing required {table_fmt} column(s): {', '.join(missing)}")
        rows = list(reader)
    if not rows:
        _fail(f"{table_fmt} file has no data rows: {csv_path}")
    return rows


def _to_float(raw: str, col_name: str, row_idx: int) -> float:
    text = (raw or "").strip()
    try:
        val = float(text)
    except ValueError:
        _fail(f"non-numeric value {raw!r} in column {col_name!r} at row {row_idx}")
    if not math.isfinite(val):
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
    raw_rows = _read_csv_rows(csv_path, req_cols)

    parsed_rows = []
    for idx, row in enumerate(raw_rows, start=2):
        cond = row[cond_col].strip()
        if cond not in (group_a, group_b):
            continue
        item = dict(row)
        item["_val"] = _to_float(row[val_col], val_col, idx)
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
    raw_rows = _read_csv_rows(csv_path, req_cols)

    parsed_rows = []
    for idx, row in enumerate(raw_rows, start=2):
        item = dict(row)
        item["_thr"] = _to_float(row[thr_col], thr_col, idx)
        item["_val"] = _to_float(row[val_col], val_col, idx)
        if omit_col and not row[str(omit_col)].strip():
            _fail(f"empty value in omit_group_column {str(omit_col)!r} at row {idx}")
        parsed_rows.append(item)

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

    for g_name in group_names:
        g_rows = grouped[g_name]
        b_diff, b_low, b_high, b_excl, _, _ = _split_and_test(g_rows, baseline_cutoff, low_op, alpha)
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
        for c in cutoffs:
            d, lo, hi, excl, _, _ = _split_and_test(g_rows, c, low_op, alpha)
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

        total_variants += g_variants_total
        surviving_variants += g_variants_surviving
        g_frac = (g_variants_surviving / g_variants_total) if g_variants_total > 0 else 0.0
        g_survives_all = b_sig and omit_evaluable and (g_variants_surviving == g_variants_total)
        if g_survives_all:
            surviving_all_count += 1
            surviving_group_names.append(g_name)
        elif b_sig and omit_evaluable and (g_frac < min_survival):
            failed_group_names.append(g_name)

        table_rows.append({
            "group": g_name,
            "baseline_diff": round(b_diff, 6),
            "baseline_significant": b_sig,
            "variants_total": g_variants_total,
            "variants_surviving": g_variants_surviving,
            "variant_survival_fraction": round(g_frac, 6),
            "survives_all": g_survives_all,
        })

    survival_fraction = (surviving_variants / total_variants) if total_variants > 0 else 0.0
    if baseline_sig_count == 0:
        verdict = "fragile"
        summary = (
            f"Fragile under cutoff sweep: 0/{len(group_names)} groups are significant at baseline cutoff {baseline_cutoff:g} "
            f"({surviving_variants}/{total_variants} variants pass, {survival_fraction:.1%})."
        )
    elif survival_fraction < min_survival:
        verdict = "fragile"
        summary = (
            f"Fragile under cutoff sweep: {surviving_variants}/{total_variants} variants survive "
            f"({survival_fraction:.1%} < {min_survival:.1%} threshold; {surviving_all_count} of {baseline_sig_count} "
            f"baseline-significant groups out of {len(group_names)} survive all variants)."
        )
    elif unevaluable_group_names:
        verdict = "inconclusive"
        uneval_note = ", ".join(unevaluable_group_names[:3])
        summary = (
            f"Inconclusive leave-one-group-out cutoff sweep: {len(unevaluable_group_names)}/{len(group_names)} group(s) "
            f"have fewer than 2 distinct nonblank values in {str(omit_col)!r} ({uneval_note}); "
            f"{surviving_variants}/{total_variants} cutoff variants pass ({survival_fraction:.1%})."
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
                "variants_total",
                "variants_surviving",
                "variant_survival_fraction",
                "survives_all",
            ],
            "rows": table_rows,
        },
        "figurePath": "figure.svg",
        "details": {
            "cutoffs": cutoffs,
            "low_operator": low_op,
            "surviving_groups": surviving_group_names,
            "failed_groups": failed_group_names,
            "unevaluable_groups": unevaluable_group_names,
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
    max_dup_fraction = float(params.get("max_duplicate_fraction", 0.0))
    if not math.isfinite(max_dup_fraction) or max_dup_fraction < 0.0 or max_dup_fraction > 1.0:
        _fail(f"max_duplicate_fraction must be between 0 and 1 (got {max_dup_fraction!r})")

    raw_rows = _read_csv_rows(csv_path, [id_col, *value_cols])
    raw_row_count = len(raw_rows)
    non_id_cols = [c for c in raw_rows[0].keys() if c is not None and c != id_col]

    id_counts: collections.Counter[str] = collections.Counter()
    measurement_counts: collections.Counter[tuple[str, ...]] = collections.Counter()
    full_non_id_counts: collections.Counter[tuple[str, ...]] = collections.Counter()
    for row in raw_rows:
        id_val = row[id_col].strip()
        if not id_val:
            _fail(f"empty identifier in id_column {id_col!r}")
        id_counts[id_val] += 1
        m_key = tuple(_canonical_cell(row[c]) for c in value_cols)
        measurement_counts[m_key] += 1
        full_key = tuple(_canonical_cell(row.get(c, "")) for c in non_id_cols)
        full_non_id_counts[full_key] += 1

    unique_id_count = len(id_counts)
    duplicate_id_rows = raw_row_count - unique_id_count
    distinct_measurement_count = len(measurement_counts)
    exact_duplicate_rows = raw_row_count - distinct_measurement_count
    full_row_duplicate_rows = raw_row_count - len(full_non_id_counts)
    inflation_ratio = raw_row_count / unique_id_count
    dup_id_frac = duplicate_id_rows / raw_row_count
    exact_dup_frac = exact_duplicate_rows / raw_row_count
    full_row_dup_frac = full_row_duplicate_rows / raw_row_count

    bool_tokens = {"true", "false", "yes", "no", "t", "f"}

    def _is_numeric_cell(raw_val: str) -> bool:
        text = (raw_val or "").strip()
        if not text or "_" in text:
            return False
        try:
            return decimal.Decimal(text).is_finite()
        except decimal.InvalidOperation:
            return False

    def _is_binary_col(col_name: str) -> bool:
        raw_vals = [(row.get(col_name, "") or "").strip() for row in raw_rows]
        non_empty = [v for v in raw_vals if v != ""]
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
        canon_vals = {_canonical_cell(row.get(col_name, "")) for row in raw_rows}
        return raw_row_count >= 10 and len(canon_vals) <= 5

    def _is_continuous_numeric_col(col_name: str) -> bool:
        raw_vals = [(row.get(col_name, "") or "").strip() for row in raw_rows]
        non_empty = [v for v in raw_vals if v != ""]
        if not non_empty or not all(_is_numeric_cell(v) for v in non_empty):
            return False
        canon_vals = {_canonical_cell(v) for v in non_empty}
        if len(canon_vals) <= 2:
            return False
        if raw_row_count >= 10 and len(canon_vals) <= 5:
            return False
        return True

    primary_col_distinct_count = len({_canonical_cell(row[value_cols[0]]) for row in raw_rows})
    primary_outcome_low_cardinality = _is_low_cardinality_col(value_cols[0])
    is_low_cardinality = (
        primary_outcome_low_cardinality
        or (raw_row_count >= 10 and distinct_measurement_count <= 5)
    )
    has_continuous_non_id = any(_is_continuous_numeric_col(c) for c in non_id_cols)
    has_continuous_value_col = any(_is_continuous_numeric_col(c) for c in value_cols)
    full_row_check_informative = (
        (has_continuous_non_id and len(full_non_id_counts) > 2)
        or (len(non_id_cols) > len(value_cols) and len(full_non_id_counts) > 5)
    )

    if is_low_cardinality:
        effective_measurement_dup_frac = full_row_dup_frac if full_row_check_informative else 0.0
        observed_dup_fraction = max(dup_id_frac, effective_measurement_dup_frac)
        if dup_id_frac > max_dup_fraction:
            verdict = "fragile"
            summary = (
                f"Duplicate-row inflation detected: {duplicate_id_rows} duplicate ID rows out of "
                f"{raw_row_count} (inflation {inflation_ratio:.2f}x)."
            )
        elif full_row_check_informative and full_row_dup_frac > max_dup_fraction:
            verdict = "fragile"
            summary = (
                f"Duplicate-row inflation detected: {full_row_duplicate_rows} exact full-row duplicate "
                f"measurements across all non-ID columns out of {raw_row_count}."
            )
        elif has_continuous_value_col and exact_dup_frac <= max_dup_fraction:
            verdict = "supports"
            summary = (
                f"No excess duplication detected: {unique_id_count}/{raw_row_count} unique IDs and "
                f"{exact_duplicate_rows} exact duplicate measurement rows across checked outcome and feature columns."
            )
        else:
            verdict = "inconclusive"
            reported_distinct = primary_col_distinct_count if primary_outcome_low_cardinality else distinct_measurement_count
            summary = (
                f"Inconclusive measurement-duplication audit: {unique_id_count}/{raw_row_count} unique IDs "
                f"with no unit-ID or full-row duplicates, but checked outcome column(s) have low cardinality "
                f"({reported_distinct} distinct values across {raw_row_count} rows)."
            )
    else:
        observed_dup_fraction = max(dup_id_frac, exact_dup_frac)
        verdict = "fragile" if observed_dup_fraction > max_dup_fraction else "supports"
        if verdict == "supports":
            summary = f"No excess duplication detected: {unique_id_count}/{raw_row_count} unique IDs and {exact_duplicate_rows} exact duplicate measurement rows."
        else:
            summary = (
                f"Duplicate-row inflation detected: {duplicate_id_rows} duplicate ID rows and "
                f"{exact_duplicate_rows} exact duplicate measurement rows out of {raw_row_count} (inflation {inflation_ratio:.2f}x)."
            )

    table_rows = [
        {"category": "raw_rows", "count": raw_row_count, "fraction_of_raw": 1.0},
        {"category": "unique_ids", "count": unique_id_count, "fraction_of_raw": round(unique_id_count / raw_row_count, 6)},
        {"category": "duplicate_id_rows", "count": duplicate_id_rows, "fraction_of_raw": round(dup_id_frac, 6)},
        {"category": "exact_duplicate_rows", "count": exact_duplicate_rows, "fraction_of_raw": round(exact_dup_frac, 6)},
    ]

    payload = {
        "verdict": verdict,
        "summary": summary,
        "metrics": {
            "raw_row_count": raw_row_count,
            "unique_id_count": unique_id_count,
            "duplicate_id_rows": duplicate_id_rows,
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
        "details": {
            "duplicate_ids": sorted(k for k, v in id_counts.items() if v > 1),
            "value_columns": value_cols,
            "is_low_cardinality_outcome": is_low_cardinality,
            "distinct_measurement_count": distinct_measurement_count,
            "full_row_duplicate_rows": full_row_duplicate_rows,
        },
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
    raw_rows = _read_csv_rows(csv_path, req_cols)

    labels: list[str] = []
    values: list[float] = []
    blocks: list[str] = []
    units: list[str] = []
    for idx, row in enumerate(raw_rows, start=2):
        cond = row[cond_col].strip()
        if cond not in (group_a, group_b):
            continue
        labels.append(cond)
        values.append(_to_float(row[val_col], val_col, idx))
        if block_col:
            blocks.append(row[str(block_col)].strip())
        if unit_col:
            u_val = row[str(unit_col)].strip()
            if not u_val:
                _fail(f"empty value in unit_column {str(unit_col)!r} at row {idx}")
            units.append(u_val)

    n_a = sum(1 for lbl in labels if lbl == group_a)
    n_b = sum(1 for lbl in labels if lbl == group_b)
    if n_a == 0 or n_b == 0:
        _fail(f"both {group_a!r} and {group_b!r} must have at least one observation")

    obs_diff = _mean_diff(labels, values, group_a)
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
    if unit_col:
        by_unit: dict[str, list[int]] = collections.defaultdict(list)
        for idx, u in enumerate(units):
            by_unit[u].append(idx)
        n_units = len(by_unit)
        if n_units < len(labels):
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
                    table_rows = [
                        {"statistic": "observed_diff", "value": obs_diff},
                        {"statistic": "spanning_unit_count", "value": len(spanning_units)},
                    ]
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
                        "details": {
                            "stratified_by_block": False,
                            "block_column": block_col,
                            "permuted_by_unit": False,
                            "unit_column": unit_col,
                            "n_units": n_units,
                            "unit_permutation_mode": None,
                            "incompatible_unit_block": True,
                            "spanning_units": spanning_units[:20],
                        },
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
        p_diff = _mean_diff(work_labels, values, group_a)
        perm_diffs.append(p_diff)
        tol = max(abs(obs_diff), abs(p_diff)) * 1e-12
        if abs(p_diff) >= abs(obs_diff) - tol:
            extreme_count += 1

    p_value = (1 + extreme_count) / (1 + n_perm)
    perm_mean = statistics.fmean(perm_diffs)
    perm_std = statistics.stdev(perm_diffs) if len(perm_diffs) > 1 else 0.0
    verdict = "supports" if p_value <= alpha else "fragile"
    if verdict == "supports":
        summary = f"Observed difference ({obs_diff:.6g}) exceeds permutation null (p = {p_value:.4f} <= {alpha}, {n_perm} permutations)."
    else:
        summary = f"Observed difference ({obs_diff:.6g}) does not separate from permutation null (p = {p_value:.4f} > {alpha})."

    table_rows = [
        {"statistic": "observed_diff", "value": obs_diff},
        {"statistic": "perm_mean", "value": perm_mean},
        {"statistic": "perm_std", "value": perm_std},
        {"statistic": "p_value", "value": p_value},
        {"statistic": "extreme_count", "value": extreme_count},
    ]

    payload = {
        "verdict": verdict,
        "summary": summary,
        "metrics": {
            "observed_diff": obs_diff,
            "p_value": p_value,
            "alpha": alpha,
            "n_permutations": n_perm,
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
        "details": {
            "stratified_by_block": stratified_by_block,
            "block_column": block_col,
            "permuted_by_unit": permuted_by_unit,
            "unit_column": unit_col,
            "n_units": n_units,
            "unit_permutation_mode": unit_permutation_mode,
        },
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

def _extract_values(rows: list[dict[str, str]], cond_col: str, val_col: str, target_label: str) -> list[float]:
    out = []
    for idx, row in enumerate(rows, start=2):
        if row[cond_col].strip() == target_label:
            out.append(_to_float(row[val_col], val_col, idx))
    if not out:
        _fail(f"no observations matched condition {target_label!r} in column {cond_col!r}")
    return out


def _render_control_svg(active_eff: float, active_lo: float, active_hi: float, ctrl_eff: float, ctrl_lo: float, ctrl_hi: float, limit: float | None, verdict: str) -> str:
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
    ctrl_color = WONG_GREEN if verdict == "supports" else WONG_VERMILION
    arms = [
        ("Active effect", active_eff, active_lo, active_hi, WONG_BLUE),
        ("Negative control", ctrl_eff, ctrl_lo, ctrl_hi, ctrl_color),
    ]
    lines = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" width="{width}" height="{height}">',
        f'<rect width="{width}" height="{height}" fill="#FFFFFF"/>',
        f'<text x="16" y="26" font-family="{FONT_SANS}" font-size="14" font-weight="600" fill="{INK_DARK}">Active vs negative control effect (95% CI)</text>',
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
    max_abs = params.get("max_control_abs_effect")
    max_ratio = params.get("max_control_ratio")
    if max_abs is None and max_ratio is None:
        max_ratio = 0.25
    max_abs_f = float(max_abs) if max_abs is not None else None
    max_ratio_f = float(max_ratio) if max_ratio is not None else None
    min_active_f = float(params.get("min_active_abs_effect", 0.0))
    if max_abs_f is not None and (not math.isfinite(max_abs_f) or max_abs_f < 0.0):
        _fail(f"max_control_abs_effect must be a finite number >= 0 (got {max_abs_f!r})")
    if max_ratio_f is not None and (not math.isfinite(max_ratio_f) or max_ratio_f < 0.0):
        _fail(f"max_control_ratio must be a finite number >= 0 (got {max_ratio_f!r})")
    if not math.isfinite(min_active_f) or min_active_f < 0.0:
        _fail(f"min_active_abs_effect must be a finite number >= 0 (got {min_active_f!r})")

    active_rows = _read_csv_rows(csv_path, [cond_col, val_col])
    if control_csv_raw:
        control_rows = _read_csv_rows(_resolve_csv(str(control_csv_raw), params_path), [cond_col, val_col])
    else:
        control_rows = active_rows

    base_vals = _extract_values(active_rows, cond_col, val_col, baseline_lbl)
    act_vals = _extract_values(active_rows, cond_col, val_col, active_lbl)
    ctrl_base_vals = _extract_values(control_rows, cond_col, val_col, control_baseline_lbl)
    ctrl_vals = _extract_values(control_rows, cond_col, val_col, control_lbl)

    active_eff, active_lo, active_hi, _ = _welch_diff_ci(act_vals, base_vals)
    ctrl_eff, ctrl_lo, ctrl_hi, _ = _welch_diff_ci(ctrl_vals, ctrl_base_vals)

    abs_active = abs(active_eff)
    abs_ctrl = abs(ctrl_eff)
    data_scale = max((abs(v) for v in base_vals + act_vals), default=0.0)
    zero_tol = data_scale * 1e-15
    active_nonzero = abs_active > zero_tol

    abs_ok = True if max_abs_f is None else (abs_ctrl <= max_abs_f)
    if not active_nonzero:
        ratio = None
        ratio_ok = False if max_ratio_f is not None else True
        active_ok = False
        clean_control = False
        verdict = "inconclusive"
        summary = (
            f"Inconclusive negative control: active effect is zero ({active_eff:+.6g}), "
            f"so control-to-active separation is undefined (control effect {ctrl_eff:+.6g})."
        )
    else:
        ratio = abs_ctrl / abs_active
        ratio_ok = True if max_ratio_f is None else (ratio <= max_ratio_f)
        active_ok = abs_active >= min_active_f
        clean_control = abs_ok and ratio_ok and active_ok
        verdict = "supports" if clean_control else "contradicts"
        if verdict == "supports":
            summary = f"Negative control is cleanly flat ({ctrl_eff:+.6g} vs active {active_eff:+.6g}; ratio {ratio:.4g})."
        else:
            summary = f"Negative control shows spurious effect ({ctrl_eff:+.6g} vs active {active_eff:+.6g}; ratio {ratio:.4g})."

    eff_limit_candidates = []
    if max_abs_f is not None:
        eff_limit_candidates.append(max_abs_f)
    if max_ratio_f is not None and active_nonzero:
        eff_limit_candidates.append(max_ratio_f * abs_active)
    plot_limit = min(eff_limit_candidates) if eff_limit_candidates else None

    table_rows = [
        {"arm": "baseline", "n": len(base_vals), "mean": statistics.fmean(base_vals), "effect_vs_baseline": 0.0, "ci_low": 0.0, "ci_high": 0.0},
        {"arm": "active", "n": len(act_vals), "mean": statistics.fmean(act_vals), "effect_vs_baseline": active_eff, "ci_low": active_lo, "ci_high": active_hi},
        {"arm": "control", "n": len(ctrl_vals), "mean": statistics.fmean(ctrl_vals), "effect_vs_baseline": ctrl_eff, "ci_low": ctrl_lo, "ci_high": ctrl_hi},
    ]

    metrics = {
        "active_effect": active_eff,
        "control_effect": ctrl_eff,
        "abs_control_effect": abs_ctrl,
        "n_baseline": len(base_vals),
        "n_active": len(act_vals),
        "n_control": len(ctrl_vals),
        "active_effect_evaluable": active_nonzero,
        "control_passed": clean_control,
    }
    if ratio is not None:
        metrics["control_to_active_ratio"] = ratio

    payload = {
        "verdict": verdict,
        "summary": summary,
        "metrics": metrics,
        "table": {
            "keyColumn": "arm",
            "columns": ["arm", "n", "mean", "effect_vs_baseline", "ci_low", "ci_high"],
            "rows": table_rows,
        },
        "figurePath": "figure.svg",
        "details": {
            "abs_threshold_passed": abs_ok,
            "ratio_threshold_passed": ratio_ok,
            "active_threshold_passed": active_ok,
            "active_effect_evaluable": active_nonzero,
            "max_control_abs_effect": max_abs_f,
            "max_control_ratio": max_ratio_f,
        },
    }
    svg = _render_control_svg(active_eff, active_lo, active_hi, ctrl_eff, ctrl_lo, ctrl_hi, plot_limit, verdict)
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


def _render_reversal_svg(pooled_diff: float, table_rows: list[dict], reversal_detected: bool) -> str:
    width = 620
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
    title = "Subgroup reversal detected (Simpson's paradox)" if reversal_detected else "Pooled vs within-stratum effects (sign consistent)"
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

    raw_rows = _read_csv_rows(csv_path, [cond_col, val_col, stratum_col])
    pooled_a: list[float] = []
    pooled_b: list[float] = []
    by_stratum: dict[str, dict[str, list[float]]] = collections.defaultdict(lambda: {"a": [], "b": []})

    for idx, row in enumerate(raw_rows, start=2):
        cond = row[cond_col].strip()
        if cond not in (group_a, group_b):
            continue
        val = _to_float(row[val_col], val_col, idx)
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
    if informative == 0:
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
        else:
            summary = (
                f"Effect direction is consistent across strata: pooled {pooled_diff:+.4f}, "
                f"stratified weighted diff {weighted_diff:+.4f} ({agreeing}/{informative} strata agree)."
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
            "stratum_column": stratum_col,
            "reversal_verdict": reversal_verdict,
        },
    }
    svg = _render_reversal_svg(pooled_diff, table_rows, reversal_detected)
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
