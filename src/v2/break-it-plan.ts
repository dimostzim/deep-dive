// Pure deterministic Break-It planner turning a validated CheckDesign + CsvProfile into runnable Break-It specs.

import type { BreakItCheckType } from "./break-it.ts";
import type { CsvColumnProfile, CsvProfile } from "./csv-profile.ts";
import { detectTabularDelimiter } from "./tabular-format.ts";
import type { CheckDesign } from "./types.ts";

const BINARY_TEXT_TOKENS = new Set(["true", "false", "yes", "no", "t", "f"]);
const MAX_LOW_CARD_FEATURE_COLUMNS = 5;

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
  // Always pass resolved tabular layout + headers from `profile` so Python never re-guesses.
  const profileWithLayout = profile as CsvProfile & {
    skippedPreambleLines?: number;
    skipLeadingLines?: number;
    hasRRowNames?: boolean;
  };
  const rawSkipLines = profileWithLayout.skippedPreambleLines ?? profileWithLayout.skipLeadingLines;
  const skipLines =
    typeof rawSkipLines === "number" && Number.isInteger(rawSkipLines) && rawSkipLines >= 0 ? rawSkipLines : 0;
  const hasRRowNames = profileWithLayout.hasRRowNames === true;
  const resolvedDelimiter = profile.delimiter ?? detectTabularDelimiter(sourceFile);
  const hasNonDefaultDelimiter =
    profile.delimiter !== undefined &&
    (profile.delimiter !== "," || detectTabularDelimiter(sourceFile) !== ",");
  const tableHeaders = profile.columns.map((c) => c.name).filter((name) => name.length > 0);
  const delimiterParam: Record<string, unknown> = {
    ...(hasNonDefaultDelimiter && profile.delimiter !== undefined ? { delimiter: profile.delimiter } : {}),
    table_delimiter: resolvedDelimiter,
    table_skip_lines: skipLines,
    table_has_r_row_names: hasRRowNames,
    ...(tableHeaders.length > 0 ? { table_headers: tableHeaders } : {}),
  };

  // 1. Duplicate rows check whenever an observational unit column is declared.
  const unitColumn =
    design.unit_column !== undefined && design.unit_column.trim().length > 0
      ? design.unit_column.trim()
      : undefined;
  const visitColumn =
    design.visit_column !== undefined && design.visit_column.trim().length > 0
      ? design.visit_column.trim()
      : undefined;
  const blockColumn =
    design.block_column !== undefined && design.block_column.trim().length > 0
      ? design.block_column.trim()
      : undefined;
  const unitColProfile =
    unitColumn !== undefined ? profile.columns.find((c) => c.name === unitColumn) : undefined;
  // Use uncapped `hasRepeatedValues` so streamed tables exceeding distinctCap are never misclassified.
  const hasRepeatedUnits =
    unitColProfile !== undefined &&
    (unitColProfile.hasRepeatedValues !== undefined
      ? unitColProfile.hasRepeatedValues
      : unitColProfile.distinctCapped !== true &&
        unitColProfile.distinctCount > 0 &&
        unitColProfile.distinctCount < profile.rowCount);

  const comparison = design.comparison;

  if (unitColumn !== undefined) {
    const valueColProfile = profile.columns.find((c) => c.name === design.value_column);
    const isBinaryOutcome = valueColProfile !== undefined && isBinaryColumnProfile(valueColProfile);
    const isLowCardinalityOutcome =
      valueColProfile !== undefined &&
      (isBinaryOutcome || (getCanonicalDistinctCount(valueColProfile) <= 5 && profile.rowCount >= 10));
    let dupValueColumns: string[] = [design.value_column];
    const declaredFactorCols: string[] = [];
    const seenFactorCols = new Set<string>([unitColumn, design.value_column]);
    const addFactorCol = (col: string | undefined): void => {
      const trimmed = col?.trim();
      if (trimmed && !seenFactorCols.has(trimmed)) {
        seenFactorCols.add(trimmed);
        declaredFactorCols.push(trimmed);
      }
    };
    for (const groupCol of design.group_columns ?? []) {
      addFactorCol(groupCol);
    }
    if (comparison.kind === "two-group") {
      addFactorCol(comparison.condition_column);
    }
    addFactorCol(visitColumn);
    addFactorCol(blockColumn);

    if (isLowCardinalityOutcome) {
      const excluded = new Set<string>([unitColumn, design.value_column, ...declaredFactorCols]);
      // Select only bounded informative continuous numeric feature columns (never swallow all non-ID columns).
      const continuousFeatureCols = profile.columns
        .filter(
          (c) =>
            !excluded.has(c.name) &&
            c.numericFraction >= 0.9 &&
            !isBinaryColumnProfile(c) &&
            getCanonicalDistinctCount(c) > 5,
        )
        .sort((a, b) => b.distinctCount - a.distinctCount)
        .slice(0, MAX_LOW_CARD_FEATURE_COLUMNS)
        .map((c) => c.name);
      if (continuousFeatureCols.length > 0) {
        dupValueColumns = [design.value_column, ...continuousFeatureCols];
      }
    }
    planned.push({
      kind: "duplicate-rows",
      sourceFile,
      label: `Duplicate rows (${unitColumn})`,
      params: {
        input_csv: sourceFile,
        ...delimiterParam,
        id_column: unitColumn,
        value_columns: dupValueColumns,
        ...(declaredFactorCols.length > 0 ? { factor_columns: declaredFactorCols } : {}),
        ...(visitColumn !== undefined ? { visit_column: visitColumn } : {}),
        ...(visitColumn === undefined && hasRepeatedUnits && comparison.kind === "two-group"
          ? { condition_column: comparison.condition_column }
          : {}),
      },
    });
  }

  if (comparison.kind === "two-group") {
    // 2. Label permutation null test for two-group comparisons.
    // Wire explicit `design.block_column` only — never treat `design.group_columns` as randomization blocks.
    planned.push({
      kind: "label-permutation",
      sourceFile,
      label: `Label permutation (${comparison.condition_column}: ${comparison.group_a} vs ${comparison.group_b})`,
      params: {
        input_csv: sourceFile,
        ...delimiterParam,
        condition_column: comparison.condition_column,
        value_column: design.value_column,
        group_a: comparison.group_a,
        group_b: comparison.group_b,
        ...(blockColumn !== undefined ? { block_column: blockColumn } : {}),
        ...(hasRepeatedUnits && unitColumn !== undefined ? { unit_column: unitColumn } : {}),
        ...(design.claimAssertion !== undefined ? { claim_assertion: design.claimAssertion } : {}),
        ...(design.estimand !== undefined ? { estimand: design.estimand } : {}),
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
          ...delimiterParam,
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
          ...delimiterParam,
          condition_column: comparison.condition_column,
          value_column: design.value_column,
          stratum_column: trimmedGroup,
          group_a: comparison.group_a,
          group_b: comparison.group_b,
          reversal_verdict: "fragile",
        },
      });
    }

    // 6. Negative control check when a control condition label is declared and distinct from BOTH baseline and active arms.
    if (comparison.control_label !== undefined && comparison.control_label.trim().length > 0) {
      const controlLabel = comparison.control_label.trim();
      const baselineLabel = comparison.group_b.trim();
      const activeLabel = comparison.group_a.trim();
      if (controlLabel !== baselineLabel && controlLabel !== activeLabel) {
        planned.push({
          kind: "negative-control",
          sourceFile,
          label: `Negative control (${controlLabel})`,
          params: {
            input_csv: sourceFile,
            ...delimiterParam,
            condition_column: comparison.condition_column,
            value_column: design.value_column,
            baseline_label: comparison.group_b,
            active_label: comparison.group_a,
            control_label: controlLabel,
            ...(hasRepeatedUnits && unitColumn !== undefined ? { unit_column: unitColumn } : {}),
          },
        });
      }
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
        ...delimiterParam,
        threshold_column: comparison.threshold_column,
        value_column: design.value_column,
        cutoffs,
        baseline_cutoff: comparison.cutoff,
        ...(design.low_operator !== undefined ? { low_operator: design.low_operator } : {}),
      },
    });
  }

  return planned;
}
