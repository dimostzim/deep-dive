// Pure deterministic Break-It planner turning a validated CheckDesign + CsvProfile into runnable Break-It specs.

import type { BreakItCheckType } from "./break-it.ts";
import type { CsvColumnProfile, CsvProfile } from "./csv-profile.ts";
import type { CheckDesign } from "./types.ts";

const BINARY_TEXT_TOKENS = new Set(["true", "false", "yes", "no", "t", "f"]);

function canonicalizeProfileValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";
  const num = Number(trimmed);
  if (Number.isFinite(num)) {
    return num === 0 ? "0" : String(num);
  }
  return trimmed.toLowerCase();
}

function getCanonicalDistinctCount(col: CsvColumnProfile): number {
  if (col.distinctCapped === true || col.distinctValues === undefined || col.distinctValues.length === 0) {
    return col.distinctCount;
  }
  const canonical = new Set<string>();
  for (const v of col.distinctValues) {
    const norm = canonicalizeProfileValue(v);
    if (norm.length > 0) canonical.add(norm);
  }
  return canonical.size;
}

function isBinaryColumnProfile(col: CsvColumnProfile): boolean {
  if (col.nonEmptyCount === 0 || col.distinctCount === 0 || col.distinctCapped === true) {
    return false;
  }
  if (col.distinctValues !== undefined && col.distinctValues.length > 0) {
    const canonical = new Set<string>();
    for (const v of col.distinctValues) {
      const norm = canonicalizeProfileValue(v);
      if (norm.length > 0) canonical.add(norm);
    }
    if (canonical.size === 0 || canonical.size > 2) {
      return false;
    }
    if (col.numericFraction === 1) {
      return col.nonEmptyCount >= 5;
    }
    return Array.from(canonical).every((v) => BINARY_TEXT_TOKENS.has(v));
  }
  if (col.distinctCount > 2) {
    return false;
  }
  return col.numericFraction === 1 && col.nonEmptyCount >= 5;
}

export interface PlannedBreakIt {
  kind: BreakItCheckType;
  sourceFile: string;
  params: Record<string, unknown>;
  label: string;
}

/**
 * Maps a primary check's structured experimental design and CSV column profile to the exact
 * deterministic Break-It checks that apply without requiring any LLM involvement.
 * Returns an empty array when `design` is undefined.
 */
export function planDeterministicBreakIts(
  design: CheckDesign | undefined,
  profile: CsvProfile,
): PlannedBreakIt[] {
  if (design === undefined) {
    return [];
  }

  const planned: PlannedBreakIt[] = [];
  const sourceFile = design.input_csv;

  // 1. Duplicate rows check whenever an observational unit column is declared.
  const unitColumn =
    design.unit_column !== undefined && design.unit_column.trim().length > 0
      ? design.unit_column.trim()
      : undefined;
  const unitColProfile =
    unitColumn !== undefined ? profile.columns.find((c) => c.name === unitColumn) : undefined;
  const hasRepeatedUnits =
    unitColProfile !== undefined &&
    unitColProfile.distinctCount > 0 &&
    unitColProfile.distinctCount < profile.rowCount;

  if (unitColumn !== undefined) {
    const valueColProfile = profile.columns.find((c) => c.name === design.value_column);
    const isBinaryOutcome = valueColProfile !== undefined && isBinaryColumnProfile(valueColProfile);
    const isLowCardinalityOutcome =
      valueColProfile !== undefined &&
      (isBinaryOutcome || (getCanonicalDistinctCount(valueColProfile) <= 5 && profile.rowCount >= 10));
    let dupValueColumns: string[] = [design.value_column];
    if (isLowCardinalityOutcome) {
      const extraCols = profile.columns
        .map((c) => c.name)
        .filter((name) => name !== unitColumn && name !== design.value_column);
      if (extraCols.length > 0) {
        dupValueColumns = [design.value_column, ...extraCols];
      }
    }
    planned.push({
      kind: "duplicate-rows",
      sourceFile,
      label: `Duplicate rows (${unitColumn})`,
      params: {
        input_csv: sourceFile,
        id_column: unitColumn,
        value_columns: dupValueColumns,
      },
    });
  }

  const comparison = design.comparison;
  if (comparison.kind === "two-group") {
    // 2. Label permutation null test for two-group comparisons.
    planned.push({
      kind: "label-permutation",
      sourceFile,
      label: `Label permutation (${comparison.condition_column}: ${comparison.group_a} vs ${comparison.group_b})`,
      params: {
        input_csv: sourceFile,
        condition_column: comparison.condition_column,
        value_column: design.value_column,
        group_a: comparison.group_a,
        group_b: comparison.group_b,
        ...(hasRepeatedUnits && unitColumn !== undefined ? { unit_column: unitColumn } : {}),
      },
    });

    // 3 & 4. Leave-one-group-out and subgroup-reversal (fragile verdict) for each grouping column.
    const groupColumns = design.group_columns ?? [];
    for (const groupCol of groupColumns) {
      const trimmedGroup = groupCol.trim();
      if (trimmedGroup.length === 0) continue;

      planned.push({
        kind: "leave-one-group-out",
        sourceFile,
        label: `Leave-one-group-out (${trimmedGroup})`,
        params: {
          input_csv: sourceFile,
          group_column: trimmedGroup,
          condition_column: comparison.condition_column,
          value_column: design.value_column,
          group_a: comparison.group_a,
          group_b: comparison.group_b,
        },
      });

      planned.push({
        kind: "subgroup-reversal",
        sourceFile,
        label: `Subgroup reversal (${trimmedGroup})`,
        params: {
          input_csv: sourceFile,
          condition_column: comparison.condition_column,
          value_column: design.value_column,
          stratum_column: trimmedGroup,
          group_a: comparison.group_a,
          group_b: comparison.group_b,
          reversal_verdict: "fragile",
        },
      });
    }

    // 6. Negative control check when a control condition label is declared.
    if (comparison.control_label !== undefined && comparison.control_label.trim().length > 0) {
      const controlLabel = comparison.control_label.trim();
      planned.push({
        kind: "negative-control",
        sourceFile,
        label: `Negative control (${controlLabel})`,
        params: {
          input_csv: sourceFile,
          condition_column: comparison.condition_column,
          value_column: design.value_column,
          baseline_label: comparison.group_b,
          active_label: comparison.group_a,
          control_label: controlLabel,
        },
      });
    }
  } else if (comparison.kind === "threshold") {
    // 5. Cutoff sweep across quantiles q20/q35/q50/q65/q80 plus the declared cutoff (deduplicated & sorted).
    const thresholdCol = profile.columns.find((c) => c.name === comparison.threshold_column);
    const rawCutoffs: number[] = [];
    if (thresholdCol?.quantiles !== undefined) {
      rawCutoffs.push(
        thresholdCol.quantiles.q20,
        thresholdCol.quantiles.q35,
        thresholdCol.quantiles.q50,
        thresholdCol.quantiles.q65,
        thresholdCol.quantiles.q80,
      );
    }
    rawCutoffs.push(comparison.cutoff);
    const cutoffs = Array.from(new Set(rawCutoffs.filter((v) => Number.isFinite(v)))).sort((a, b) => a - b);

    planned.push({
      kind: "cutoff-sweep",
      sourceFile,
      label: `Cutoff sweep (${comparison.threshold_column})`,
      params: {
        input_csv: sourceFile,
        threshold_column: comparison.threshold_column,
        value_column: design.value_column,
        cutoffs,
        baseline_cutoff: comparison.cutoff,
      },
    });
  }

  return planned;
}
