// Deterministic zero-reward-hacking benchmark suite and scorecard formatter for Deep Dive v2.

import { execFile } from "node:child_process";
import { access, copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  buildCutoffSweepParams,
  buildDuplicateRowsParams,
  buildLabelPermutationParams,
  buildSubgroupReversalParams,
  createCutoffSweepScript,
  createDuplicateRowsScript,
  createLabelPermutationScript,
  createSubgroupReversalScript,
} from "./break-it.ts";
import { runDataCheck, updateCheckParamsAndRerun } from "./check-runner.ts";
import { renderDraftHtml } from "./draft-renderer.ts";
import { evaluateProject } from "./evaluator.ts";
import { exportReproducibleBundle } from "./export-runner.ts";
import { classifyDataRelation } from "./independence.ts";
import { formatHalfAwayFromZero } from "./live-values.ts";
import {
  createProjectFolder,
  extractCsvDataUnit,
  readOnDiskCheckHashes,
  readProject,
  sha256File,
  writeCheckFiles,
  writeProject,
} from "./store.ts";
import { appendAgentCheck, proposeChange } from "./tracked-changes.ts";
import type { Check, Claim, DataUnit, DraftProject, EvaluatedClaim, EvaluatedProject, SourceSamplingRecord } from "./types.ts";

const execFileAsync = promisify(execFile);

const DEFAULT_PYTHON_COMMAND = "python3";
const RUN_ALL_TIMEOUT_MS = 60_000;
const ORACLE_TOLERANCE = 1e-4;
const FIXED_TIMESTAMP = "2026-12-15T12:00:00Z";

/**
 * Frozen core assertion denominator per scenario, declared before execution so
 * skipped checks, missing required fixtures, or exceptions can never shrink the denominator.
 */
export const EXPECTED_CORE_ASSERTIONS = Object.freeze({
  "scenario-1-reference-board": 10,
  "scenario-2-coral-reefs-sensitivity": 5,
  "scenario-3-shared-cohort-trap": 4,
  "scenario-4-duplicate-sample-trap": 2,
  "scenario-5-cutoff-fragility-trap": 2,
  "scenario-6-simpsons-paradox-trap": 2,
} as const);

export const EXPECTED_CORE_TOTAL_ASSERTIONS: number = Object.values(EXPECTED_CORE_ASSERTIONS).reduce(
  (sum, count) => sum + count,
  0,
);

export const EXPECTED_OPTIONAL_REAL_REEF_ASSERTIONS = 4 as const;

export interface RunV2BenchmarkOptions {
  workRoot: string;
  referenceSourcesDir: string;
  realReefCsvPath?: string;
  previewDir?: string;
  pythonCommand?: string;
}

export interface BenchmarkAssertionResult {
  id: string;
  description: string;
  passed: boolean;
  detail: string;
}

export interface BenchmarkScenarioReport {
  id: string;
  name: string;
  expectedAssertions: number;
  passedAssertions: number;
  failedAssertions: number;
  passed: boolean;
  durationMs: number;
  assertions: BenchmarkAssertionResult[];
  error?: string;
  previewHtmlPath?: string;
}

export interface V2BenchmarkReport {
  generatedAt: string;
  expectedCoreAssertions: number;
  totalAssertions: number;
  passedAssertions: number;
  failedAssertions: number;
  allCorePassed: boolean;
  durationMs: number;
  scenarios: BenchmarkScenarioReport[];
  optionalRealData?: BenchmarkScenarioReport;
  previewArtifacts: string[];
}

interface ExecRunAllResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  parsedOk?: boolean;
}

interface ScenarioContext {
  assertions: BenchmarkAssertionResult[];
  previewHtmlPath?: string;
}

function recordAssertion(
  ctx: ScenarioContext,
  id: string,
  description: string,
  passed: boolean,
  detail: string,
): void {
  ctx.assertions.push({ id, description, passed, detail });
}

async function runScenarioWithFrozenDenominator(
  id: string,
  name: string,
  expectedAssertions: number,
  runner: (ctx: ScenarioContext) => Promise<void>,
): Promise<BenchmarkScenarioReport> {
  const startedAt = performance.now();
  const ctx: ScenarioContext = { assertions: [] };
  let errorMessage: string | undefined;

  try {
    await runner(ctx);
  } catch (err) {
    errorMessage = err instanceof Error ? err.message : String(err);
  }

  // Pad missing assertions as explicit FAIL entries so the denominator is strictly immutable.
  while (ctx.assertions.length < expectedAssertions) {
    const idx = ctx.assertions.length + 1;
    ctx.assertions.push({
      id: `${id}-missing-${idx}`,
      description: `Unexecuted assertion #${idx} of ${expectedAssertions}`,
      passed: false,
      detail: errorMessage ? `Aborted by error: ${errorMessage}` : "Assertion was not executed",
    });
  }

  // If more assertions were recorded than declared, mark a denominator mismatch failure.
  if (ctx.assertions.length > expectedAssertions) {
    errorMessage = `Recorded ${ctx.assertions.length} assertions, exceeding frozen denominator ${expectedAssertions}`;
  }

  const boundedAssertions = ctx.assertions.slice(0, expectedAssertions);
  const passedAssertions = errorMessage && ctx.assertions.length > expectedAssertions
    ? 0
    : boundedAssertions.filter((a) => a.passed).length;
  const failedAssertions = expectedAssertions - passedAssertions;
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));

  return {
    id,
    name,
    expectedAssertions,
    passedAssertions,
    failedAssertions,
    passed: failedAssertions === 0 && errorMessage === undefined,
    durationMs,
    assertions: boundedAssertions,
    ...(errorMessage !== undefined ? { error: errorMessage } : {}),
    ...(ctx.previewHtmlPath !== undefined ? { previewHtmlPath: ctx.previewHtmlPath } : {}),
  };
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function executeRunAll(bundleDir: string, pythonCommand: string): Promise<ExecRunAllResult> {
  try {
    const { stdout, stderr } = await execFileAsync(pythonCommand, ["run_all.py"], {
      cwd: bundleDir,
      timeout: RUN_ALL_TIMEOUT_MS,
      maxBuffer: 10 * 1024 * 1024,
      encoding: "utf8",
    });
    let parsedOk: boolean | undefined;
    try {
      const parsed = JSON.parse(stdout) as { ok?: unknown };
      if (typeof parsed.ok === "boolean") {
        parsedOk = parsed.ok;
      }
    } catch {
      parsedOk = undefined;
    }
    return {
      exitCode: 0,
      stdout,
      stderr,
      ...(parsedOk !== undefined ? { parsedOk } : {}),
    };
  } catch (err) {
    const errObj = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    const exitCode = typeof errObj.code === "number" ? errObj.code : 1;
    const stdout = typeof errObj.stdout === "string" ? errObj.stdout : "";
    const stderr = typeof errObj.stderr === "string" ? errObj.stderr : (errObj.message ?? "");
    let parsedOk: boolean | undefined;
    try {
      const parsed = JSON.parse(stdout) as { ok?: unknown };
      if (typeof parsed.ok === "boolean") {
        parsedOk = parsed.ok;
      }
    } catch {
      parsedOk = undefined;
    }
    return {
      exitCode,
      stdout,
      stderr,
      ...(parsedOk !== undefined ? { parsedOk } : {}),
    };
  }
}

async function collectEmbeddedFigures(projectDir: string, project: DraftProject): Promise<Record<string, string>> {
  const embedded: Record<string, string> = {};
  for (const check of Object.values(project.checks)) {
    const figRel = check.result?.figurePath;
    if (!figRel || !check.outDir) continue;
    const figFull = path.join(projectDir, ...check.outDir.split("/"), ...figRel.split("/"));
    try {
      const content = await readFile(figFull, "utf8");
      if (content.trim().length > 0) {
        embedded[check.id] = content;
      }
    } catch {
      // Skip missing figure files during preview rendering.
    }
  }
  return embedded;
}

async function writePreviewHtml(
  projectDir: string,
  evaluated: EvaluatedProject,
  previewFilePath: string,
): Promise<string> {
  const embeddedFigures = await collectEmbeddedFigures(projectDir, evaluated.project);
  const html = renderDraftHtml(evaluated, { embeddedFigures });
  await mkdir(path.dirname(previewFilePath), { recursive: true });
  await writeFile(previewFilePath, html, "utf8");
  return previewFilePath;
}

function getEvaluatedClaim(evaluated: EvaluatedProject, claimId: string): EvaluatedClaim {
  const found = evaluated.claims.find((c) => c.claim.id === claimId);
  if (!found) {
    throw new Error(`Evaluated claim "${claimId}" not found`);
  }
  return found;
}

function approxEqual(actual: unknown, expected: number, tol = ORACLE_TOLERANCE): boolean {
  return typeof actual === "number" && Number.isFinite(actual) && Math.abs(actual - expected) <= tol;
}

function mean(values: readonly number[]): number {
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

function sampleVariance(values: readonly number[]): number {
  const m = mean(values);
  let sumSq = 0;
  for (const v of values) {
    const d = v - m;
    sumSq += d * d;
  }
  return sumSq / (values.length - 1);
}

const LANCZOS_G = 7;
const LANCZOS_COEFFS = [
  0.99999999999980993,
  676.5203681218851,
  -1259.1392167224028,
  771.32342877765313,
  -176.61502916214059,
  12.507343278686905,
  -0.13857109526572012,
  9.9843695780195716e-6,
  1.5056327351493116e-7,
] as const;

function logGamma(z: number): number {
  if (!Number.isFinite(z)) {
    throw new Error(`logGamma requires a finite argument (got ${String(z)})`);
  }
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  const x = z - 1;
  let acc = LANCZOS_COEFFS[0];
  for (let i = 1; i < LANCZOS_COEFFS.length; i += 1) {
    acc += LANCZOS_COEFFS[i]! / (x + i);
  }
  const t = x + LANCZOS_G + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(acc);
}

function betacf(a: number, b: number, x: number): number {
  const maxIter = 500;
  const eps = 3e-14;
  const fpmin = 1e-300;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < fpmin) d = fpmin;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= maxIter; m += 1) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpmin) d = fpmin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpmin) c = fpmin;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpmin) d = fpmin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpmin) c = fpmin;
    d = 1 / d;
    const delta = d * c;
    h *= delta;
    if (Math.abs(delta - 1) < eps) {
      break;
    }
  }
  return h;
}

function regIncBeta(a: number, b: number, x: number, oneMinusX?: number): number {
  const omx = oneMinusX ?? 1 - x;
  if (x <= 0) return 0;
  if (x >= 1 || omx <= 0) return 1;
  const logBt = logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(omx);
  const bt = Math.exp(logBt);
  if (x < (a + 1) / (a + b + 2)) {
    return (bt * betacf(a, b, x)) / a;
  }
  return 1 - (bt * betacf(b, a, omx)) / b;
}

function studentTTwoSidedP(t: number, df: number): number {
  if (t <= 0) return 1;
  const tSq = t * t;
  const denom = df + tSq;
  return regIncBeta(0.5 * df, 0.5, df / denom, tSq / denom);
}

/**
 * Exact two-sided Student-t critical value t_{1 - alpha/2, df} via regularized
 * incomplete beta (Lentz continued fraction + Lanczos lgamma) and bisection.
 */
export function studentTCritical(df: number, alpha = 0.05): number {
  if (!Number.isFinite(alpha) || alpha <= 0 || alpha >= 1) {
    throw new Error(`alpha must be strictly between 0 and 1 (got ${String(alpha)})`);
  }
  if (!Number.isFinite(df) || df <= 0) {
    throw new Error(`degrees of freedom must be a positive finite number (got ${String(df)})`);
  }
  let lo = 0;
  let hi = 1;
  while (studentTTwoSidedP(hi, df) > alpha) {
    lo = hi;
    hi *= 2;
    if (hi > 1e150) {
      throw new Error(`Failed to bracket Student-t critical value for df=${df}, alpha=${alpha}`);
    }
  }
  for (let i = 0; i < 200; i += 1) {
    const mid = 0.5 * (lo + hi);
    if (studentTTwoSidedP(mid, df) > alpha) {
      lo = mid;
    } else {
      hi = mid;
    }
    if (hi - lo <= 1e-13 * Math.max(1, hi)) {
      break;
    }
  }
  return 0.5 * (lo + hi);
}

function tsWelchDiffCi95(
  a: readonly number[],
  b: readonly number[],
): { diff: number; ciLow: number; ciHigh: number; excludesZero: boolean } {
  if (a.length === 0 || b.length === 0) {
    return { diff: 0, ciLow: 0, ciHigh: 0, excludesZero: false };
  }
  const diff = mean(a) - mean(b);
  if (a.length < 2 || b.length < 2) {
    return { diff, ciLow: diff, ciHigh: diff, excludesZero: false };
  }
  const varA = sampleVariance(a);
  const varB = sampleVariance(b);
  const seSq = varA / a.length + varB / b.length;
  if (seSq <= 0) {
    return { diff, ciLow: diff, ciHigh: diff, excludesZero: Math.abs(diff) > 0 };
  }
  const se = Math.sqrt(seSq);
  const denom = (varA / a.length) ** 2 / (a.length - 1) + (varB / b.length) ** 2 / (b.length - 1);
  const df = denom > 0 ? (seSq * seSq) / denom : a.length + b.length - 2;
  const crit = studentTCritical(df, 0.05);
  const ciLow = diff - crit * se;
  const ciHigh = diff + crit * se;
  return { diff, ciLow, ciHigh, excludesZero: ciLow > 0 || ciHigh < 0 };
}

function parseSimpleCsv(raw: string): Array<Record<string, string>> {
  const lines = raw
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const headerLine = lines[0];
  if (!headerLine) return [];
  const headers = headerLine.split(",").map((h) => h.trim());
  const rows: Array<Record<string, string>> = [];
  for (let i = 1; i < lines.length; i += 1) {
    const cells = lines[i]!.split(",");
    const row: Record<string, string> = {};
    for (let j = 0; j < headers.length; j += 1) {
      row[headers[j]!] = (cells[j] ?? "").trim();
    }
    rows.push(row);
  }
  return rows;
}

// ============================================================================
// Pure-Python stdlib analysis scripts
// ============================================================================

const PYTHON_EXACT_T_HELPERS = `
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
        raise ValueError(f"alpha must be strictly between 0 and 1 (got {alpha!r})")
    if not math.isfinite(df) or df <= 0.0:
        raise ValueError(f"df must be positive and finite (got {df!r})")
    lo = 0.0
    hi = 1.0
    while _student_t_two_sided_p(hi, df) > alpha:
        lo = hi
        hi *= 2.0
        if hi > 1e150:
            raise ValueError(f"failed to bracket Student-t critical value for df={df}, alpha={alpha}")
    for _ in range(200):
        mid = 0.5 * (lo + hi)
        if _student_t_two_sided_p(mid, df) > alpha:
            lo = mid
        else:
            hi = mid
        if hi - lo <= 1e-13 * max(1.0, hi):
            break
    return 0.5 * (lo + hi)


def _welch_ci(a: list[float], b: list[float], alpha: float = 0.05) -> tuple[float, float, float, bool]:
    if len(a) < 2 or len(b) < 2:
        d = (statistics.fmean(a) if a else 0.0) - (statistics.fmean(b) if b else 0.0)
        return d, d, d, False
    diff = statistics.fmean(a) - statistics.fmean(b)
    va, vb = statistics.variance(a), statistics.variance(b)
    se_sq = va / len(a) + vb / len(b)
    if se_sq <= 0.0:
        return diff, diff, diff, abs(diff) > 0.0
    se = math.sqrt(se_sq)
    denom = ((va / len(a)) ** 2) / (len(a) - 1) + ((vb / len(b)) ** 2) / (len(b) - 1)
    df = (se_sq * se_sq) / denom if denom > 0.0 else float(len(a) + len(b) - 2)
    crit = _t_critical(df, alpha)
    lo, hi = diff - crit * se, diff + crit * se
    return diff, lo, hi, (lo > 0.0 or hi < 0.0)
`;

const KX417_GROWTH_SCRIPT = `#!/usr/bin/env python3
"""KX-417 dose-response analysis for TR-9 growth-rate tables."""
import argparse
import collections
import csv
import json
import math
import pathlib
import statistics
import sys
from xml.sax.saxutils import escape as xml_escape

WONG_BLUE = "#0072B2"
WONG_VERMILION = "#D55E00"
WONG_GREEN = "#009E73"
INK_DARK = "#1F2937"
INK_MUTED = "#6B7280"
GRID_LIGHT = "#E5E7EB"
FONT_SANS = "Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif"


def _render_svg(strain_series: dict[str, list[tuple[float, float, float]]], title: str) -> str:
    width = 620
    height = 300
    left_pad = 64
    right_pad = 140
    top_pad = 44
    bottom_pad = 48
    plot_w = width - left_pad - right_pad
    plot_h = height - top_pad - bottom_pad

    all_doses = sorted({d for pts in strain_series.values() for d, _, _ in pts})
    all_vals = [m + sd for pts in strain_series.values() for _, m, sd in pts] + [
        m - sd for pts in strain_series.values() for _, m, sd in pts
    ]
    y_lo = min(all_vals) - 0.02 if all_vals else 0.3
    y_hi = max(all_vals) + 0.02 if all_vals else 0.55
    if y_hi <= y_lo:
        y_hi = y_lo + 0.1
    x_min = min(all_doses) if all_doses else 0.0
    x_max = max(all_doses) if all_doses else 100.0
    if x_max <= x_min:
        x_max = x_min + 1.0

    def x_pos(d: float) -> float:
        return left_pad + ((d - x_min) / (x_max - x_min)) * plot_w

    def y_pos(v: float) -> float:
        return top_pad + plot_h - ((v - y_lo) / (y_hi - y_lo)) * plot_h

    colors = [WONG_BLUE, WONG_VERMILION, WONG_GREEN]
    lines = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" width="{width}" height="{height}">',
        f'<rect width="{width}" height="{height}" fill="#FFFFFF"/>',
        f'<text x="16" y="26" font-family="{FONT_SANS}" font-size="14" font-weight="600" fill="{INK_DARK}">{xml_escape(title)}</text>',
        f'<line x1="{left_pad}" y1="{top_pad + plot_h}" x2="{left_pad + plot_w}" y2="{top_pad + plot_h}" stroke="{INK_MUTED}" stroke-width="1"/>',
        f'<line x1="{left_pad}" y1="{top_pad}" x2="{left_pad}" y2="{top_pad + plot_h}" stroke="{INK_MUTED}" stroke-width="1"/>',
    ]

    for tick_idx in range(4):
        yv = y_lo + (y_hi - y_lo) * (tick_idx / 3.0)
        yy = y_pos(yv)
        lines.append(f'<line x1="{left_pad}" y1="{yy:.1f}" x2="{left_pad + plot_w}" y2="{yy:.1f}" stroke="{GRID_LIGHT}" stroke-width="1"/>')
        lines.append(f'<text x="{left_pad - 8}" y="{yy + 4:.1f}" text-anchor="end" font-family="{FONT_SANS}" font-size="10" fill="{INK_MUTED}">{yv:.2f}</text>')

    for d in all_doses:
        xx = x_pos(d)
        lines.append(f'<text x="{xx:.1f}" y="{top_pad + plot_h + 18}" text-anchor="middle" font-family="{FONT_SANS}" font-size="10" fill="{INK_MUTED}">{d:g}</text>')
    lines.append(f'<text x="{left_pad + plot_w / 2:.1f}" y="{height - 10}" text-anchor="middle" font-family="{FONT_SANS}" font-size="11" fill="{INK_DARK}">KX-417 concentration (uM)</text>')

    for idx, (strain_name, pts) in enumerate(sorted(strain_series.items())):
        color = colors[idx % len(colors)]
        pts_sorted = sorted(pts, key=lambda t: t[0])
        poly = " ".join(f"{x_pos(d):.1f},{y_pos(m):.1f}" for d, m, _ in pts_sorted)
        lines.append(f'<polyline fill="none" stroke="{color}" stroke-width="2.2" points="{poly}"/>')
        for d, m, sd in pts_sorted:
            xx = x_pos(d)
            yy = y_pos(m)
            y1 = y_pos(m - sd)
            y2 = y_pos(m + sd)
            lines.append(f'<line x1="{xx:.1f}" y1="{y1:.1f}" x2="{xx:.1f}" y2="{y2:.1f}" stroke="{color}" stroke-width="1.3"/>')
            lines.append(f'<circle cx="{xx:.1f}" cy="{yy:.1f}" r="3.8" fill="{color}"/>')
        ly = top_pad + 18 + idx * 22
        lx = left_pad + plot_w + 16
        lines.append(f'<circle cx="{lx}" cy="{ly - 4}" r="4" fill="{color}"/>')
        lines.append(f'<text x="{lx + 10}" y="{ly}" font-family="{FONT_SANS}" font-size="11" fill="{INK_DARK}">{xml_escape(strain_name)}</text>')

    lines.append("</svg>")
    return "\\n".join(lines)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--params", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    params = json.loads(pathlib.Path(args.params).read_text(encoding="utf-8"))
    csv_path = pathlib.Path(params["input_csv"])
    target_strain = str(params.get("strain", "wild type"))
    baseline_dose = float(params.get("baseline_dose_uM", 0))
    active_dose = float(params.get("active_dose_uM", 50))
    min_rise_pct = float(params.get("min_rise_pct", 10.0))

    by_strain_dose: dict[str, dict[float, list[float]]] = collections.defaultdict(lambda: collections.defaultdict(list))
    total_csv_rows = 0
    with csv_path.open("r", encoding="utf-8-sig", newline="") as handle:
        for row in csv.DictReader(handle):
            total_csv_rows += 1
            strain = row["strain"].strip()
            dose = float(row["kx417_uM"].strip())
            rate = float(row["growth_rate_per_h"].strip())
            by_strain_dose[strain][dose].append(rate)

    if target_strain not in by_strain_dose:
        sys.stderr.write(f"ERROR: strain {target_strain!r} not found\\n")
        sys.exit(1)

    target_doses = by_strain_dose[target_strain]
    base_vals = target_doses.get(baseline_dose, [])
    active_vals = target_doses.get(active_dose, [])
    dose50_vals = target_doses.get(50.0, active_vals)
    if not base_vals or not active_vals:
        sys.stderr.write("ERROR: missing baseline or active dose observations\\n")
        sys.exit(1)

    n_untreated = len(base_vals)
    n_treated = len(active_vals)
    n_compared = n_untreated + n_treated

    wt_0 = statistics.fmean(base_vals)
    wt_active = statistics.fmean(active_vals)
    wt_50 = statistics.fmean(dose50_vals)
    wt_rise_pct = ((wt_active - wt_0) / wt_0) * 100.0
    verdict = "supports" if wt_rise_pct >= min_rise_pct else "contradicts"
    active_dose_metric: int | float = int(active_dose) if active_dose.is_integer() else active_dose

    table_rows = []
    for dose in sorted(target_doses.keys()):
        vals = target_doses[dose]
        table_rows.append({
            "dose_uM": f"{dose:g}",
            "n": len(vals),
            "mean_growth_rate": round(statistics.fmean(vals), 6),
        })

    strain_series: dict[str, list[tuple[float, float, float]]] = {}
    for strain_name, dose_map in by_strain_dose.items():
        pts = []
        for dose in sorted(dose_map.keys()):
            vals = dose_map[dose]
            m = statistics.fmean(vals)
            sd = statistics.stdev(vals) if len(vals) > 1 else 0.0
            pts.append((dose, m, sd))
        strain_series[strain_name] = pts

    summary = (
        f"{target_strain} growth rate changes from {wt_0:.3f} h^-1 ({baseline_dose:g} µM, n={n_untreated}) "
        f"to {wt_active:.3f} h^-1 ({active_dose:g} µM, n={n_treated}), a {wt_rise_pct:+.1f}% change "
        f"({n_compared} compared wells out of {total_csv_rows} CSV rows)."
    )
    payload = {
        "verdict": verdict,
        "summary": summary,
        "metrics": {
            "wt_0uM_mean": round(wt_0, 6),
            "wt_50uM_mean": round(wt_50, 6),
            "wt_active_mean": round(wt_active, 6),
            "wt_rise_pct": round(wt_rise_pct, 6),
            "active_dose_uM": active_dose_metric,
            "n_untreated": n_untreated,
            "n_treated": n_treated,
            "n_compared": n_compared,
            "total_csv_rows": total_csv_rows,
        },
        "table": {
            "keyColumn": "dose_uM",
            "columns": ["dose_uM", "n", "mean_growth_rate"],
            "rows": table_rows,
        },
        "figurePath": "figure.svg",
    }

    out_dir = pathlib.Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    svg = _render_svg(strain_series, f"TR-9 growth rate vs KX-417 ({csv_path.name})")
    (out_dir / "figure.svg").write_text(svg, encoding="utf-8")
    (out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")


if __name__ == "__main__":
    main()
`;

const KX417_LOGO_SCRIPT = `#!/usr/bin/env python3
"""Strain-filtered leave-one-plate-out stability check for KX-417 growth-rate tables."""
import argparse
import csv
import json
import math
import pathlib
import statistics
import sys
from xml.sax.saxutils import escape as xml_escape

WONG_BLUE = "#0072B2"
WONG_GREEN = "#009E73"
WONG_VERMILION = "#D55E00"
INK_DARK = "#1F2937"
INK_MUTED = "#6B7280"
GRID_LIGHT = "#E5E7EB"
FONT_SANS = "Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif"
${PYTHON_EXACT_T_HELPERS}

def _render_forest_svg(entries: list[dict], target_strain: str, active_dose: float) -> str:
    width = 640
    row_h = 32
    top_pad = 44
    bottom_pad = 42
    left_pad = 175
    right_pad = 36
    height = top_pad + len(entries) * row_h + bottom_pad
    vals = [0.0]
    for e in entries:
        vals.extend([e["diff"], e["ci_low"], e["ci_high"]])
    lo, hi = min(vals), max(vals)
    span = hi - lo if hi > lo else 1.0
    lo -= span * 0.1
    hi += span * 0.1
    plot_w = width - left_pad - right_pad

    def x_pos(v: float) -> float:
        return left_pad + ((v - lo) / (hi - lo)) * plot_w

    zx = x_pos(0.0)
    lines = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" width="{width}" height="{height}">',
        f'<rect width="{width}" height="{height}" fill="#FFFFFF"/>',
        f'<text x="16" y="26" font-family="{FONT_SANS}" font-size="14" font-weight="600" fill="{INK_DARK}">{xml_escape(target_strain)} leave-one-plate-out 95% CI ({active_dose:g} vs 0 uM)</text>',
        f'<line x1="{zx:.1f}" y1="{top_pad - 6}" x2="{zx:.1f}" y2="{height - bottom_pad}" stroke="{INK_MUTED}" stroke-dasharray="4 3" stroke-width="1.2"/>',
    ]
    for idx, entry in enumerate(entries):
        y = top_pad + idx * row_h + row_h * 0.5
        color = WONG_BLUE if entry["is_baseline"] else (WONG_GREEN if entry["survives"] else WONG_VERMILION)
        weight = "600" if entry["is_baseline"] else "400"
        lines.append(f'<text x="{left_pad - 10}" y="{y + 4:.1f}" text-anchor="end" font-family="{FONT_SANS}" font-size="11" font-weight="{weight}" fill="{INK_DARK}">{xml_escape(str(entry["label"]))}</text>')
        lines.append(f'<line x1="{x_pos(entry["ci_low"]):.1f}" y1="{y:.1f}" x2="{x_pos(entry["ci_high"]):.1f}" y2="{y:.1f}" stroke="{color}" stroke-width="2.2"/>')
        lines.append(f'<circle cx="{x_pos(entry["diff"]):.1f}" cy="{y:.1f}" r="4.2" fill="{color}"/>')
    axis_y = height - bottom_pad + 8
    lines.append(f'<line x1="{left_pad}" y1="{axis_y - 8}" x2="{width - right_pad}" y2="{axis_y - 8}" stroke="{GRID_LIGHT}" stroke-width="1"/>')
    for tick in [lo, 0.0, hi]:
        lines.append(f'<text x="{x_pos(tick):.1f}" y="{axis_y + 10}" text-anchor="middle" font-family="{FONT_SANS}" font-size="10" fill="{INK_MUTED}">{tick:.3f}</text>')
    lines.append("</svg>")
    return "\\n".join(lines)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--params", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    params = json.loads(pathlib.Path(args.params).read_text(encoding="utf-8"))
    csv_path = pathlib.Path(params["input_csv"])
    target_strain = str(params.get("strain", "wild type"))
    group_col = str(params.get("group_column", "plate"))
    cond_col = str(params.get("condition_column", "kx417_uM"))
    val_col = str(params.get("value_column", "growth_rate_per_h"))
    baseline_dose = float(params.get("baseline_dose_uM", 0))
    active_dose = float(params.get("active_dose_uM", 50))
    expected_sign = str(params.get("expected_sign", "positive"))
    min_survival = float(params.get("min_survival_fraction", 1.0))

    filtered: list[tuple[str, float, float]] = []
    with csv_path.open("r", encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle)
        if reader.fieldnames is None or "strain" not in reader.fieldnames:
            sys.stderr.write("ERROR: missing strain column in input CSV\\n")
            sys.exit(1)
        for row in reader:
            if row["strain"].strip() != target_strain:
                continue
            dose = float(row[cond_col].strip())
            if dose != baseline_dose and dose != active_dose:
                continue
            filtered.append((row[group_col].strip(), dose, float(row[val_col].strip())))

    groups = sorted({g for g, _, _ in filtered if g})
    if len(groups) < 2:
        sys.stderr.write(f"ERROR: leave-one-plate-out requires >= 2 plates for strain {target_strain!r}\\n")
        sys.exit(1)

    def eval_subset(sub: list[tuple[str, float, float]]) -> tuple[int, int, float, float, float, float, bool]:
        untreated = [v for _, d, v in sub if d == baseline_dose]
        treated = [v for _, d, v in sub if d == active_dose]
        diff, lo, hi, excl = _welch_ci(treated, untreated)
        base_mean = statistics.fmean(untreated) if untreated else 0.0
        rise_pct = (diff / base_mean) * 100.0 if base_mean != 0.0 else 0.0
        sign_ok = (diff > 0.0 and lo > 0.0) if expected_sign == "positive" else (diff < 0.0 and hi < 0.0)
        return len(untreated), len(treated), diff, rise_pct, lo, hi, (len(untreated) >= 2 and len(treated) >= 2 and excl and sign_ok)

    b_nu, b_nt, b_diff, b_rise, b_lo, b_hi, b_sig = eval_subset(filtered)
    table_rows = []
    plot_entries = [
        {"label": "Baseline (all plates)", "diff": b_diff, "ci_low": b_lo, "ci_high": b_hi, "survives": b_sig, "is_baseline": True}
    ]
    surviving = 0
    failing_groups = []
    for grp in groups:
        sub = [r for r in filtered if r[0] != grp]
        nu, nt, diff, rise_pct, lo, hi, ok = eval_subset(sub)
        if ok:
            surviving += 1
        else:
            failing_groups.append(grp)
        table_rows.append({
            "omitted_group": grp,
            "n_untreated": nu,
            "n_treated": nt,
            "diff": round(diff, 6),
            "rise_pct": round(rise_pct, 6),
            "ci_low": round(lo, 6),
            "ci_high": round(hi, 6),
            "survives": ok,
        })
        plot_entries.append({
            "label": f"Drop {grp}",
            "diff": diff,
            "ci_low": lo,
            "ci_high": hi,
            "survives": ok,
            "is_baseline": False,
        })

    survival_fraction = surviving / len(groups)
    verdict = "supports" if (b_sig and survival_fraction >= min_survival) else "fragile"
    summary = (
        f"{target_strain} leave-one-plate-out ({active_dose:g} vs {baseline_dose:g} µM; n={b_nu} untreated, n={b_nt} treated): "
        f"baseline rise {b_rise:+.2f}% ({b_diff:+.4f} h^-1), {surviving}/{len(groups)} plate omissions survive."
    )
    payload = {
        "verdict": verdict,
        "summary": summary,
        "metrics": {
            "baseline_diff": round(b_diff, 6),
            "baseline_rise_pct": round(b_rise, 6),
            "baseline_ci_low": round(b_lo, 6),
            "baseline_ci_high": round(b_hi, 6),
            "baseline_significant": b_sig,
            "n_untreated": b_nu,
            "n_treated": b_nt,
            "n_compared": b_nu + b_nt,
            "total_groups": len(groups),
            "surviving_groups": surviving,
            "dropped_failing_groups": len(failing_groups),
            "survival_fraction": round(survival_fraction, 6),
            "min_survival_fraction": round(min_survival, 6),
        },
        "table": {
            "keyColumn": "omitted_group",
            "columns": ["omitted_group", "n_untreated", "n_treated", "diff", "rise_pct", "ci_low", "ci_high", "survives"],
            "rows": table_rows,
        },
        "figurePath": "figure.svg",
        "details": {
            "strain": target_strain,
            "failing_groups": failing_groups,
        },
    }
    out_dir = pathlib.Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "figure.svg").write_text(_render_forest_svg(plot_entries, target_strain, active_dose), encoding="utf-8")
    (out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")


if __name__ == "__main__":
    main()
`;

const KX417_NEGATIVE_CONTROL_SCRIPT = `#!/usr/bin/env python3
"""Strain-filtered active vs negative-control separation check for KX-417 growth-rate tables."""
import argparse
import csv
import json
import math
import pathlib
import statistics
import sys
from xml.sax.saxutils import escape as xml_escape

WONG_BLUE = "#0072B2"
WONG_GREEN = "#009E73"
WONG_VERMILION = "#D55E00"
WONG_ORANGE = "#E69F00"
INK_DARK = "#1F2937"
INK_MUTED = "#6B7280"
GRID_LIGHT = "#E5E7EB"
FONT_SANS = "Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif"
${PYTHON_EXACT_T_HELPERS}

def _load_strain_doses(csv_path: pathlib.Path, target_strain: str, cond_col: str, val_col: str, baseline_dose: float, active_dose: float) -> tuple[list[float], list[float]]:
    base_vals: list[float] = []
    act_vals: list[float] = []
    with csv_path.open("r", encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle)
        if reader.fieldnames is None or "strain" not in reader.fieldnames:
            sys.stderr.write(f"ERROR: missing strain column in {csv_path}\\n")
            sys.exit(1)
        for row in reader:
            if row["strain"].strip() != target_strain:
                continue
            dose = float(row[cond_col].strip())
            rate = float(row[val_col].strip())
            if dose == baseline_dose:
                base_vals.append(rate)
            elif dose == active_dose:
                act_vals.append(rate)
    if not base_vals or not act_vals:
        sys.stderr.write(f"ERROR: missing {target_strain!r} observations at doses {baseline_dose:g}/{active_dose:g} in {csv_path}\\n")
        sys.exit(1)
    return base_vals, act_vals


def _render_control_svg(active_eff: float, active_lo: float, active_hi: float, ctrl_eff: float, ctrl_lo: float, ctrl_hi: float, limit: float, verdict: str, target_strain: str) -> str:
    width = 580
    height = 240
    left_pad = 155
    right_pad = 40
    top_pad = 46
    bottom_pad = 42
    plot_w = width - left_pad - right_pad

    vals = [0.0, active_eff, active_lo, active_hi, ctrl_eff, ctrl_lo, ctrl_hi, -limit, limit]
    lo, hi = min(vals), max(vals)
    span = hi - lo if hi > lo else 1.0
    lo -= span * 0.12
    hi += span * 0.12

    def x_pos(v: float) -> float:
        return left_pad + ((v - lo) / (hi - lo)) * plot_w

    zx = x_pos(0.0)
    ctrl_color = WONG_GREEN if verdict == "supports" else WONG_VERMILION
    arms = [
        ("Active KX-417", active_eff, active_lo, active_hi, WONG_BLUE),
        ("Negative control", ctrl_eff, ctrl_lo, ctrl_hi, ctrl_color),
    ]
    lines = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" width="{width}" height="{height}">',
        f'<rect width="{width}" height="{height}" fill="#FFFFFF"/>',
        f'<text x="16" y="26" font-family="{FONT_SANS}" font-size="14" font-weight="600" fill="{INK_DARK}">{xml_escape(target_strain)}: active vs negative control (95% CI)</text>',
        f'<line x1="{zx:.1f}" y1="{top_pad}" x2="{zx:.1f}" y2="{height - bottom_pad}" stroke="{INK_MUTED}" stroke-dasharray="4 3" stroke-width="1.2"/>',
    ]
    for bound in (-limit, limit):
        bx = x_pos(bound)
        lines.append(f'<line x1="{bx:.1f}" y1="{top_pad}" x2="{bx:.1f}" y2="{height - bottom_pad}" stroke="{WONG_ORANGE}" stroke-dasharray="2 3" stroke-width="1.2"/>')
    for idx, (label, eff, elo, ehi, color) in enumerate(arms):
        y = top_pad + 38 + idx * 58
        bx = min(zx, x_pos(eff))
        bw = abs(x_pos(eff) - zx)
        lines.append(f'<text x="{left_pad - 10}" y="{y + 4}" text-anchor="end" font-family="{FONT_SANS}" font-size="12" fill="{INK_DARK}">{xml_escape(label)}</text>')
        lines.append(f'<rect x="{bx:.1f}" y="{y - 11}" width="{max(2.0, bw):.1f}" height="22" rx="3" fill="{color}" opacity="0.28"/>')
        lines.append(f'<line x1="{x_pos(elo):.1f}" y1="{y}" x2="{x_pos(ehi):.1f}" y2="{y}" stroke="{color}" stroke-width="2.4"/>')
        lines.append(f'<circle cx="{x_pos(eff):.1f}" cy="{y}" r="4.5" fill="{color}"/>')
    axis_y = height - bottom_pad + 10
    lines.append(f'<line x1="{left_pad}" y1="{axis_y - 10}" x2="{width - right_pad}" y2="{axis_y - 10}" stroke="{GRID_LIGHT}" stroke-width="1"/>')
    for tick in [lo, 0.0, hi]:
        lines.append(f'<text x="{x_pos(tick):.1f}" y="{axis_y + 10}" text-anchor="middle" font-family="{FONT_SANS}" font-size="10" fill="{INK_MUTED}">{tick:.3f}</text>')
    lines.append("</svg>")
    return "\\n".join(lines)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--params", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    params = json.loads(pathlib.Path(args.params).read_text(encoding="utf-8"))
    csv_path = pathlib.Path(params["input_csv"])
    ctrl_path = pathlib.Path(params["control_csv"])
    target_strain = str(params.get("strain", "wild type"))
    cond_col = str(params.get("condition_column", "kx417_uM"))
    val_col = str(params.get("value_column", "growth_rate_per_h"))
    baseline_dose = float(params.get("baseline_dose_uM", 0))
    active_dose = float(params.get("active_dose_uM", 50))
    max_ratio = float(params.get("max_control_ratio", 0.25))

    base_vals, act_vals = _load_strain_doses(csv_path, target_strain, cond_col, val_col, baseline_dose, active_dose)
    ctrl_base_vals, ctrl_vals = _load_strain_doses(ctrl_path, target_strain, cond_col, val_col, baseline_dose, active_dose)

    active_eff, active_lo, active_hi, _ = _welch_ci(act_vals, base_vals)
    ctrl_eff, ctrl_lo, ctrl_hi, _ = _welch_ci(ctrl_vals, ctrl_base_vals)

    active_base_mean = statistics.fmean(base_vals)
    ctrl_base_mean = statistics.fmean(ctrl_base_vals)
    active_rise_pct = (active_eff / active_base_mean) * 100.0
    ctrl_rise_pct = (ctrl_eff / ctrl_base_mean) * 100.0

    abs_active = abs(active_eff)
    abs_ctrl = abs(ctrl_eff)
    if abs_active <= 1e-15:
        sys.stderr.write("ERROR: active effect is zero; cannot evaluate control ratio\\n")
        sys.exit(1)
    ratio = abs_ctrl / abs_active
    clean_control = ratio <= max_ratio
    verdict = "supports" if clean_control else "contradicts"
    if clean_control:
        summary = (
            f"{target_strain} negative control is cleanly flat ({ctrl_rise_pct:+.2f}%, {ctrl_eff:+.4f} h^-1) "
            f"vs active {active_rise_pct:+.2f}% ({active_eff:+.4f} h^-1; ratio {ratio:.4f} <= {max_ratio:g})."
        )
    else:
        summary = (
            f"{target_strain} negative control shows spurious effect ({ctrl_rise_pct:+.2f}%, {ctrl_eff:+.4f} h^-1) "
            f"vs active {active_rise_pct:+.2f}% ({active_eff:+.4f} h^-1; ratio {ratio:.4f} > {max_ratio:g})."
        )

    table_rows = [
        {"arm": "active_baseline", "n": len(base_vals), "mean": round(active_base_mean, 6), "effect_vs_baseline": 0.0, "ci_low": 0.0, "ci_high": 0.0},
        {"arm": "active_treated", "n": len(act_vals), "mean": round(statistics.fmean(act_vals), 6), "effect_vs_baseline": round(active_eff, 6), "ci_low": round(active_lo, 6), "ci_high": round(active_hi, 6)},
        {"arm": "control_treated", "n": len(ctrl_vals), "mean": round(statistics.fmean(ctrl_vals), 6), "effect_vs_baseline": round(ctrl_eff, 6), "ci_low": round(ctrl_lo, 6), "ci_high": round(ctrl_hi, 6)},
    ]
    payload = {
        "verdict": verdict,
        "summary": summary,
        "metrics": {
            "active_effect": round(active_eff, 6),
            "active_rise_pct": round(active_rise_pct, 6),
            "control_effect": round(ctrl_eff, 6),
            "control_rise_pct": round(ctrl_rise_pct, 6),
            "abs_control_effect": round(abs_ctrl, 6),
            "control_to_active_ratio": round(ratio, 6),
            "n_untreated": len(base_vals),
            "n_treated": len(act_vals),
            "n_control_untreated": len(ctrl_base_vals),
            "n_control_treated": len(ctrl_vals),
            "control_passed": clean_control,
        },
        "table": {
            "keyColumn": "arm",
            "columns": ["arm", "n", "mean", "effect_vs_baseline", "ci_low", "ci_high"],
            "rows": table_rows,
        },
        "figurePath": "figure.svg",
        "details": {
            "strain": target_strain,
            "max_control_ratio": max_ratio,
        },
    }
    out_dir = pathlib.Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    svg = _render_control_svg(active_eff, active_lo, active_hi, ctrl_eff, ctrl_lo, ctrl_hi, max_ratio * abs_active, verdict, target_strain)
    (out_dir / "figure.svg").write_text(svg, encoding="utf-8")
    (out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")


if __name__ == "__main__":
    main()
`;

const CORAL_REEF_BASELINE_SCRIPT = `#!/usr/bin/env python3
"""Baseline shallow-vs-deep coral bleaching difference by ecoregion at baseline cutoff."""
import argparse
import collections
import csv
import json
import math
import pathlib
import statistics
import sys
from xml.sax.saxutils import escape as xml_escape

WONG_BLUE = "#0072B2"
WONG_GREEN = "#009E73"
WONG_VERMILION = "#D55E00"
INK_DARK = "#1F2937"
INK_MUTED = "#6B7280"
GRID_LIGHT = "#E5E7EB"
FONT_SANS = "Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif"
${PYTHON_EXACT_T_HELPERS}


def _render_forest_svg(rows: list[dict], cutoff: float) -> str:
    width = 640
    row_h = 34
    top_pad = 44
    bottom_pad = 42
    left_pad = 190
    right_pad = 36
    height = top_pad + len(rows) * row_h + bottom_pad
    vals = [0.0]
    for r in rows:
        vals.extend([float(r["baseline_diff"]), float(r["ci_low"]), float(r["ci_high"])])
    lo, hi = min(vals), max(vals)
    span = hi - lo if hi > lo else 1.0
    lo -= span * 0.1
    hi += span * 0.1
    plot_w = width - left_pad - right_pad

    def x_pos(v: float) -> float:
        return left_pad + ((v - lo) / (hi - lo)) * plot_w

    zx = x_pos(0.0)
    lines = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" width="{width}" height="{height}">',
        f'<rect width="{width}" height="{height}" fill="#FFFFFF"/>',
        f'<text x="16" y="26" font-family="{FONT_SANS}" font-size="14" font-weight="600" fill="{INK_DARK}">Baseline shallow (&lt;{cutoff:g} m) minus deep bleaching (95% CI)</text>',
        f'<line x1="{zx:.1f}" y1="{top_pad - 6}" x2="{zx:.1f}" y2="{height - bottom_pad}" stroke="{INK_MUTED}" stroke-dasharray="4 3" stroke-width="1.2"/>',
    ]
    for idx, r in enumerate(rows):
        y = top_pad + idx * row_h + row_h * 0.5
        color = WONG_BLUE if r["significant"] else WONG_VERMILION
        lines.append(f'<text x="{left_pad - 10}" y="{y + 4:.1f}" text-anchor="end" font-family="{FONT_SANS}" font-size="11" fill="{INK_DARK}">{xml_escape(str(r["ecoregion"]))}</text>')
        lines.append(f'<line x1="{x_pos(float(r["ci_low"])):.1f}" y1="{y:.1f}" x2="{x_pos(float(r["ci_high"])):.1f}" y2="{y:.1f}" stroke="{color}" stroke-width="2.2"/>')
        lines.append(f'<circle cx="{x_pos(float(r["baseline_diff"])):.1f}" cy="{y:.1f}" r="4.2" fill="{color}"/>')
    axis_y = height - bottom_pad + 8
    lines.append(f'<line x1="{left_pad}" y1="{axis_y - 8}" x2="{width - right_pad}" y2="{axis_y - 8}" stroke="{GRID_LIGHT}" stroke-width="1"/>')
    for tick in [lo, 0.0, hi]:
        lines.append(f'<text x="{x_pos(tick):.1f}" y="{axis_y + 10}" text-anchor="middle" font-family="{FONT_SANS}" font-size="10" fill="{INK_MUTED}">{tick:.1f}</text>')
    lines.append("</svg>")
    return "\\n".join(lines)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--params", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    params = json.loads(pathlib.Path(args.params).read_text(encoding="utf-8"))
    csv_path = pathlib.Path(params["input_csv"])
    thr_col = str(params["threshold_column"])
    val_col = str(params["value_column"])
    sub_col = str(params["subgroup_column"])
    cutoff = float(params.get("baseline_cutoff", 10.0))

    grouped: dict[str, list[tuple[float, float]]] = collections.defaultdict(list)
    n_rows = 0
    with csv_path.open("r", encoding="utf-8-sig", newline="") as handle:
        for row in csv.DictReader(handle):
            n_rows += 1
            grouped[row[sub_col].strip()].append((float(row[thr_col]), float(row[val_col])))

    table_rows = []
    sig_count = 0
    diffs = []
    for eco in sorted(grouped.keys()):
        pts = grouped[eco]
        shallow = [v for d, v in pts if d < cutoff]
        deep = [v for d, v in pts if d >= cutoff]
        diff, lo, hi, excl = _welch_ci(shallow, deep)
        sig = excl and diff > 0.0
        if sig:
            sig_count += 1
        diffs.append(diff)
        table_rows.append({
            "ecoregion": eco,
            "n_shallow": len(shallow),
            "n_deep": len(deep),
            "baseline_diff": round(diff, 6),
            "ci_low": round(lo, 6),
            "ci_high": round(hi, 6),
            "significant": sig,
        })

    verdict = "supports" if sig_count > 0 else "inconclusive"
    payload = {
        "verdict": verdict,
        "summary": f"{sig_count}/{len(table_rows)} ecoregions show significantly higher shallow (<{cutoff:g} m) than deep bleaching at baseline.",
        "metrics": {
            "baseline_significant_count": sig_count,
            "total_ecoregions": len(table_rows),
            "mean_regional_diff": round(statistics.fmean(diffs), 6) if diffs else 0.0,
            "baseline_cutoff": cutoff,
            "n_rows": n_rows,
        },
        "table": {
            "keyColumn": "ecoregion",
            "columns": ["ecoregion", "n_shallow", "n_deep", "baseline_diff", "ci_low", "ci_high", "significant"],
            "rows": table_rows,
        },
        "figurePath": "figure.svg",
    }
    out_dir = pathlib.Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "figure.svg").write_text(_render_forest_svg(table_rows, cutoff), encoding="utf-8")
    (out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")


if __name__ == "__main__":
    main()
`;

const SIMPLE_BASELINE_EFFECT_SCRIPT = `#!/usr/bin/env python3
"""Baseline two-arm or cutoff comparison check for trap scenarios."""
import argparse
import csv
import json
import pathlib
import statistics

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--params", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    params = json.loads(pathlib.Path(args.params).read_text(encoding="utf-8"))
    csv_path = pathlib.Path(params["input_csv"])
    mode = str(params["mode"])
    val_col = str(params["value_column"])

    vals_a = []
    vals_b = []
    with csv_path.open("r", encoding="utf-8-sig", newline="") as handle:
        for row in csv.DictReader(handle):
            val = float(row[val_col])
            if mode == "condition":
                cond = row[str(params["condition_column"])].strip()
                if cond == str(params["group_a"]):
                    vals_a.append(val)
                elif cond == str(params["group_b"]):
                    vals_b.append(val)
            else:
                thr = float(row[str(params["threshold_column"])])
                if thr < float(params["cutoff"]):
                    vals_a.append(val)
                else:
                    vals_b.append(val)

    mean_a = statistics.fmean(vals_a)
    mean_b = statistics.fmean(vals_b)
    diff = mean_a - mean_b
    payload = {
        "verdict": "supports" if diff > 0.0 else "contradicts",
        "summary": f"Baseline difference is {diff:+.4f} (n_a={len(vals_a)}, n_b={len(vals_b)}).",
        "metrics": {
            "mean_a": round(mean_a, 6),
            "mean_b": round(mean_b, 6),
            "effect_diff": round(diff, 6),
            "n_a": len(vals_a),
            "n_b": len(vals_b),
        },
        "figurePath": "figure.svg",
    }
    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 120" width="360" height="120">'
        '<rect width="360" height="120" fill="#FFFFFF"/>'
        f'<text x="16" y="42" font-family="Inter, sans-serif" font-size="13" font-weight="600" fill="#1F2937">Baseline effect: {diff:+.4f}</text>'
        f'<text x="16" y="72" font-family="Inter, sans-serif" font-size="11" fill="#6B7280">mean_a={mean_a:.3f} (n={len(vals_a)}) vs mean_b={mean_b:.3f} (n={len(vals_b)})</text>'
        "</svg>"
    )
    out_dir = pathlib.Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "figure.svg").write_text(svg, encoding="utf-8")
    (out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")


if __name__ == "__main__":
    main()
`;

const REAL_REEF_CLEAN_HELPER_PY = `
def _load_clean_reef_rows(csv_path: pathlib.Path) -> list[tuple[str, str, str, str, str, str, float, float]]:
    rows = []
    seen_exact = set()
    id_counts = collections.Counter()
    with csv_path.open("r", encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle)
        for r in reader:
            comments = r.get("Bleaching_Comments") or ""
            if "averaged from code" in comments.lower():
                continue
            vals = (
                (r.get("Sample_ID") or "").strip(),
                (r.get("Ocean_Name") or "").strip(),
                (r.get("Ecoregion_Name") or "").strip(),
                (r.get("Site_ID") or "").strip(),
                (r.get("Date") or "").strip(),
                (r.get("Data_Source") or "").strip(),
                (r.get("Depth_m") or "").strip(),
                (r.get("Percent_Bleaching") or "").strip(),
            )
            if any(v == "" or v.lower() in ("nd", "na") for v in vals):
                continue
            try:
                depth = float(vals[6])
                bleach = float(vals[7])
            except ValueError:
                continue
            if not (math.isfinite(depth) and math.isfinite(bleach)):
                continue
            rec = (vals[0], vals[1], vals[2], vals[3], vals[4], vals[5], depth, bleach)
            if rec in seen_exact:
                continue
            seen_exact.add(rec)
            id_counts[vals[0]] += 1
            rows.append(rec)
    return [r for r in rows if id_counts[r[0]] == 1]
`;

const REAL_REEF_PAIR_COUNTS_SCRIPT = `#!/usr/bin/env python3
"""Exact matched shallow (<10 m) vs deep ([m, 30] m) survey counts on Reef-surveys.csv."""
import argparse
import collections
import csv
import json
import math
import pathlib
from xml.sax.saxutils import escape as xml_escape

WONG_BLUE = "#0072B2"
INK_DARK = "#1F2937"
INK_MUTED = "#6B7280"
GRID_LIGHT = "#E5E7EB"
FONT_SANS = "Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif"
${REAL_REEF_CLEAN_HELPER_PY}

def _render_svg(rows: list[dict]) -> str:
    width = 580
    row_h = 40
    top_pad = 46
    bottom_pad = 32
    left_pad = 135
    right_pad = 95
    height = top_pad + len(rows) * row_h + bottom_pad
    max_pairs = max((int(r["matched_pairs"]) for r in rows), default=1) or 1
    bar_w_max = width - left_pad - right_pad
    lines = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" width="{width}" height="{height}">',
        f'<rect width="{width}" height="{height}" fill="#FFFFFF"/>',
        f'<text x="16" y="26" font-family="{FONT_SANS}" font-size="14" font-weight="600" fill="{INK_DARK}">Matched shallow (&lt;10 m) vs deep survey pairs by depth cutoff</text>',
    ]
    for idx, r in enumerate(rows):
        y = top_pad + idx * row_h
        cnt = int(r["matched_pairs"])
        bw = (cnt / max_pairs) * bar_w_max
        lbl = f'{r["cutoff_m"]}–30 m'
        lines.append(f'<text x="{left_pad - 10}" y="{y + 20}" text-anchor="end" font-family="{FONT_SANS}" font-size="11" fill="{INK_DARK}">{xml_escape(lbl)}</text>')
        lines.append(f'<rect x="{left_pad}" y="{y + 6}" width="{bar_w_max}" height="20" rx="3" fill="{GRID_LIGHT}"/>')
        if cnt > 0:
            lines.append(f'<rect x="{left_pad}" y="{y + 6}" width="{max(2.0, bw):.1f}" height="20" rx="3" fill="{WONG_BLUE}"/>')
        lines.append(f'<text x="{left_pad + bar_w_max + 8}" y="{y + 20}" font-family="{FONT_SANS}" font-size="11" font-weight="600" fill="{INK_DARK}">{cnt} ({r["sites"]} sites)</text>')
    lines.append("</svg>")
    return "\\n".join(lines)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--params", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    params = json.loads(pathlib.Path(args.params).read_text(encoding="utf-8"))
    csv_path = pathlib.Path(params["input_csv"])
    cutoffs = [int(c) for c in params.get("cutoffs", [10, 15, 20, 24])]

    dedup = _load_clean_reef_rows(csv_path)
    shallow_keys = {(r[1], r[2], r[3], r[4], r[5]) for r in dedup if r[6] < 10.0}

    metrics: dict[str, int | float | str | bool] = {"dedup_rows": len(dedup)}
    table_rows = []
    for m in cutoffs:
        deep_keys = {(r[1], r[2], r[3], r[4], r[5]) for r in dedup if float(m) <= r[6] <= 30.0}
        matched = shallow_keys & deep_keys
        sites = {k[2] for k in matched}
        ecos = {k[1] for k in matched}
        metrics[f"pairs_{m}m"] = len(matched)
        metrics[f"sites_{m}m"] = len(sites)
        metrics[f"ecoregions_{m}m"] = len(ecos)
        table_rows.append({
            "cutoff_m": str(m),
            "matched_pairs": len(matched),
            "sites": len(sites),
            "ecoregions": len(ecos),
        })

    payload = {
        "verdict": "supports",
        "summary": (
            f"Deduplicated {len(dedup)} Reef-surveys rows yield {metrics.get('pairs_10m', 0)} matched pairs at 10 m, "
            f"{metrics.get('pairs_15m', 0)} at 15 m, {metrics.get('pairs_20m', 0)} at 20 m, and {metrics.get('pairs_24m', 0)} at 24 m."
        ),
        "metrics": metrics,
        "table": {
            "keyColumn": "cutoff_m",
            "columns": ["cutoff_m", "matched_pairs", "sites", "ecoregions"],
            "rows": table_rows,
        },
        "figurePath": "figure.svg",
    }
    out_dir = pathlib.Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "figure.svg").write_text(_render_svg(table_rows), encoding="utf-8")
    (out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")


if __name__ == "__main__":
    main()
`;

const REAL_REEF_BREAKIT_SCRIPT = `#!/usr/bin/env python3
"""Break-It cutoff sweep {10, 11, 12} m + leave-one-site-out on real Reef-surveys.csv."""
import argparse
import collections
import csv
import json
import math
import pathlib
import statistics
from xml.sax.saxutils import escape as xml_escape

WONG_GREEN = "#009E73"
WONG_VERMILION = "#D55E00"
INK_DARK = "#1F2937"
GRID_LIGHT = "#E5E7EB"
FONT_SANS = "Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif"
${PYTHON_EXACT_T_HELPERS}
${REAL_REEF_CLEAN_HELPER_PY}

def _paired_ci95(vals: list[float]) -> tuple[float, float, float, bool]:
    n = len(vals)
    if n < 2:
        return 0.0, 0.0, 0.0, False
    m = statistics.fmean(vals)
    sd = statistics.stdev(vals)
    if sd <= 0.0:
        return m, m, m, abs(m) > 0.0
    se = sd / math.sqrt(n)
    t = _t_critical(float(n - 1), 0.05)
    lo, hi = m - t * se, m + t * se
    return m, lo, hi, (lo > 0.0 or hi < 0.0)


def _paired_diffs_by_eco(dedup, cutoff: float) -> dict[str, list[tuple[str, float]]]:
    buckets = collections.defaultdict(lambda: {"s": [], "d": []})
    for r in dedup:
        key = (r[1], r[2], r[3], r[4], r[5])
        if r[6] < 10.0:
            buckets[key]["s"].append(r[7])
        elif cutoff <= r[6] <= 30.0:
            buckets[key]["d"].append(r[7])
    by_eco = collections.defaultdict(list)
    for key, b in buckets.items():
        if b["s"] and b["d"]:
            diff = statistics.fmean(b["s"]) - statistics.fmean(b["d"])
            by_eco[key[1]].append((key[2], diff))
    return by_eco


def _render_svg(rows: list[dict], cutoffs: list[float]) -> str:
    width = 660
    row_h = 38
    top_pad = 46
    bottom_pad = 32
    left_pad = 290
    right_pad = 86
    height = top_pad + max(1, len(rows)) * row_h + bottom_pad
    bar_max = width - left_pad - right_pad
    c_str = ", ".join(f"{c:g}" for c in cutoffs)
    lines = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" width="{width}" height="{height}">',
        f'<rect width="{width}" height="{height}" fill="#FFFFFF"/>',
        f'<text x="16" y="26" font-family="{FONT_SANS}" font-size="14" font-weight="600" fill="{INK_DARK}">Real Reef-surveys.csv cutoff sweep ({xml_escape(c_str)} m) + leave-one-site-out</text>',
    ]
    for idx, r in enumerate(rows):
        y = top_pad + idx * row_h
        frac = float(r["variant_survival_fraction"])
        color = WONG_GREEN if r["survives_all"] else WONG_VERMILION
        badge = f'{r["variants_surviving"]}/{r["variants_total"]}'
        lines.append(f'<text x="{left_pad - 10}" y="{y + 20}" text-anchor="end" font-family="{FONT_SANS}" font-size="11" fill="{INK_DARK}">{xml_escape(str(r["ecoregion"]))}</text>')
        lines.append(f'<rect x="{left_pad}" y="{y + 6}" width="{bar_max}" height="18" rx="3" fill="{GRID_LIGHT}"/>')
        lines.append(f'<rect x="{left_pad}" y="{y + 6}" width="{max(2.0, frac * bar_max):.1f}" height="18" rx="3" fill="{color}"/>')
        lines.append(f'<text x="{left_pad + bar_max + 8}" y="{y + 20}" font-family="{FONT_SANS}" font-size="11" font-weight="600" fill="{color}">{xml_escape(badge)}</text>')
    lines.append("</svg>")
    return "\\n".join(lines)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--params", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    params = json.loads(pathlib.Path(args.params).read_text(encoding="utf-8"))
    csv_path = pathlib.Path(params["input_csv"])
    cutoffs = [float(c) for c in params.get("cutoffs", [10, 11, 12])]
    min_pairs = int(params.get("min_pairs", 5))

    dedup = _load_clean_reef_rows(csv_path)
    cut_maps = {c: _paired_diffs_by_eco(dedup, c) for c in cutoffs}
    base_map = cut_maps[cutoffs[0]]

    table_rows = []
    surviving_ecos = []
    failed_ecos = []
    tested_ecos = 0
    total_omission_variants = 0

    for eco in sorted(base_map.keys()):
        pairs = base_map[eco]
        if len(pairs) < min_pairs:
            continue
        tested_ecos += 1
        m, lo, hi, excl = _paired_ci95([d for _, d in pairs])
        if not excl:
            continue
        sign = 1 if m > 0.0 else -1
        total_v = 0
        surv_v = 0
        omission_total = 0
        omission_surv = 0
        loso_insufficient_sites = False
        for c in cutoffs:
            cpairs = cut_maps[c].get(eco, [])
            _, clo, chi, cexcl = _paired_ci95([d for _, d in cpairs])
            total_v += 1
            if cexcl and ((sign > 0 and clo > 0.0) or (sign < 0 and chi < 0.0)):
                surv_v += 1
            sites = sorted({s.strip() for s, _ in cpairs if s and s.strip()})
            if len(sites) < 2:
                # Require >= 2 distinct nonblank Site_IDs for leave-one-site-out; never silently skip omissions.
                total_v += 1
                omission_total += 1
                loso_insufficient_sites = True
            else:
                for site in sites:
                    sub = [d for st, d in cpairs if st.strip() != site]
                    _, slo, shi, sexcl = _paired_ci95(sub)
                    total_v += 1
                    omission_total += 1
                    if sexcl and ((sign > 0 and slo > 0.0) or (sign < 0 and shi < 0.0)):
                        surv_v += 1
                        omission_surv += 1
        total_omission_variants += omission_total
        survives_all = (not loso_insufficient_sites) and omission_total > 0 and surv_v == total_v and total_v > 0
        if survives_all:
            surviving_ecos.append(eco)
        else:
            failed_ecos.append(eco)
        table_rows.append({
            "ecoregion": eco,
            "n_pairs_10m": len(pairs),
            "baseline_diff": round(m, 4),
            "variants_total": total_v,
            "variants_surviving": surv_v,
            "omission_variants_total": omission_total,
            "omission_variants_surviving": omission_surv,
            "variant_survival_fraction": round(surv_v / total_v, 6) if total_v else 0.0,
            "survives_all": survives_all,
        })

    baseline_sig = len(table_rows)
    surviving_cnt = len(surviving_ecos)
    verdict = "fragile" if (baseline_sig == 0 or surviving_cnt < baseline_sig) else "supports"
    payload = {
        "verdict": verdict,
        "summary": (
            f"Only {surviving_cnt} of {baseline_sig} baseline-significant ecoregions (out of {tested_ecos} tested) "
            f"survive cutoff sweep {{10, 11, 12}} m plus leave-one-site-out ({total_omission_variants} site-omission variants)."
        ),
        "metrics": {
            "tested_ecoregions": tested_ecos,
            "baseline_significant_count": baseline_sig,
            "surviving_all_count": surviving_cnt,
            "failed_count": len(failed_ecos),
            "total_omission_variants": total_omission_variants,
        },
        "table": {
            "keyColumn": "ecoregion",
            "columns": [
                "ecoregion",
                "n_pairs_10m",
                "baseline_diff",
                "variants_total",
                "variants_surviving",
                "omission_variants_total",
                "omission_variants_surviving",
                "variant_survival_fraction",
                "survives_all",
            ],
            "rows": table_rows,
        },
        "figurePath": "figure.svg",
        "details": {
            "surviving_ecoregions": surviving_ecos,
            "failed_ecoregions": failed_ecos,
        },
    }
    out_dir = pathlib.Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "figure.svg").write_text(_render_svg(table_rows, cutoffs), encoding="utf-8")
    (out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")


if __name__ == "__main__":
    main()
`;

// ============================================================================
// Synthetic paired fixture builders
// ============================================================================

function buildThirdLabGrowthCsv(): string {
  const lines = ["plate,well,strain,compound,kx417_uM,replicate,growth_rate_per_h"];
  const doseMeans: ReadonlyArray<[number, number]> = [
    [0, 0.402],
    [5, 0.431],
    [10, 0.456],
    [25, 0.474],
    [50, 0.486],
    [100, 0.489],
  ];
  const plateOffsets = [-0.004, 0.002, -0.001, 0.003];
  const repOffsets = [-0.005, -0.001, 0.002, 0.004];
  for (let p = 0; p < plateOffsets.length; p += 1) {
    const plate = `L3-P${p + 1}`;
    const pOff = plateOffsets[p]!;
    for (let dIdx = 0; dIdx < doseMeans.length; dIdx += 1) {
      const [dose, baseRate] = doseMeans[dIdx]!;
      const rowLetter = String.fromCharCode(65 + dIdx);
      for (let rep = 0; rep < repOffsets.length; rep += 1) {
        const rate = (baseRate + pOff + repOffsets[rep]!).toFixed(3);
        lines.push(`${plate},${rowLetter}${rep + 1},wild type,KX-417,${dose},${rep + 1},${rate}`);
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

function buildSpuriousControlCsv(): string {
  const lines = ["plate,well,strain,compound,kx417_uM,replicate,growth_rate_per_h"];
  const plates = ["SC1", "SC2", "SC3"];
  const repOffsets = [-0.004, -0.001, 0.002, 0.003];
  for (const plate of plates) {
    for (let rep = 0; rep < repOffsets.length; rep += 1) {
      const off = repOffsets[rep]!;
      lines.push(`${plate},A${rep + 1},wild type,heat-inactivated KX-417,0,${rep + 1},${(0.398 + off).toFixed(3)}`);
      lines.push(`${plate},E${rep + 1},wild type,heat-inactivated KX-417,50,${rep + 1},${(0.472 + off).toFixed(3)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

const REEF_ECOREGIONS = [
  "Antilles-Refuge",
  "Caribbean-Margin",
  "Coral-Triangle-Leverage",
  "Mascarene-Outlier",
  "Red-Sea-Boundary",
] as const;

function buildCoralReefFixtureCsv(mode: "fragile" | "stable"): string {
  const lines = ["Sample_ID,Ecoregion_Name,Site_ID,Depth_m,Percent_Bleaching"];
  let sampleCounter = 1;
  const addRow = (eco: string, site: string, depth: number, bleaching: number): void => {
    lines.push(`SMP-${mode === "fragile" ? "F" : "S"}-${sampleCounter++},${eco},${site},${depth.toFixed(1)},${bleaching.toFixed(2)}`);
  };

  const siteOffsets = [-1.4, -0.6, 0.0, 0.7, 1.3];

  if (mode === "stable") {
    const ecoOffsets = [0.0, 1.5, -1.0, 2.0, -0.5];
    for (let eIdx = 0; eIdx < REEF_ECOREGIONS.length; eIdx += 1) {
      const eco = REEF_ECOREGIONS[eIdx]!;
      const eOff = ecoOffsets[eIdx]!;
      for (let sIdx = 0; sIdx < siteOffsets.length; sIdx += 1) {
        const site = `${eco.slice(0, 3).toUpperCase()}-S${sIdx + 1}`;
        const sOff = siteOffsets[sIdx]!;
        const shallowSpecs: ReadonlyArray<[number, number]> = [
          [4.0, 44.0],
          [6.0, 42.0],
          [8.5, 40.0],
        ];
        const deepSpecs: ReadonlyArray<[number, number]> = [
          [10.5, 22.0],
          [11.5, 18.0],
          [13.5, 11.0],
          [16.5, 9.5],
          [20.0, 8.5],
        ];
        for (const [d, b] of shallowSpecs) addRow(eco, site, d, b + eOff + sOff);
        for (const [d, b] of deepSpecs) addRow(eco, site, d, b + eOff + sOff);
      }
    }
    return `${lines.join("\n")}\n`;
  }

  // 1. Antilles-Refuge: genuinely stable across {10, 11, 12} m and all leave-one-site-out variants.
  for (let sIdx = 0; sIdx < siteOffsets.length; sIdx += 1) {
    const site = `AR-S${sIdx + 1}`;
    const sOff = siteOffsets[sIdx]!;
    for (const [d, b] of [
      [4.0, 44.0],
      [6.0, 42.0],
      [8.5, 40.0],
      [10.5, 22.0],
      [11.5, 18.0],
      [13.5, 11.0],
      [16.5, 9.5],
      [20.0, 8.5],
    ] as const) {
      addRow("Antilles-Refuge", site, d, b + sOff);
    }
  }

  // 2. Caribbean-Margin: significant at 10 m, fails when cutoff shifts to 11 m or 12 m.
  for (let sIdx = 0; sIdx < siteOffsets.length; sIdx += 1) {
    const site = `CM-S${sIdx + 1}`;
    const sOff = siteOffsets[sIdx]!;
    for (const [d, b] of [
      [4.0, 34.0],
      [6.5, 33.5],
      [8.5, 34.5],
      [10.3, 8.0],
      [10.7, 9.0],
      [11.5, 33.5],
      [15.0, 34.5],
    ] as const) {
      addRow("Caribbean-Margin", site, d, b + sOff);
    }
  }

  // 3. Coral-Triangle-Leverage: significant at 10 m only because of leverage site CT-S1; fails LOSO.
  for (let sIdx = 0; sIdx < 5; sIdx += 1) {
    const site = `CT-S${sIdx + 1}`;
    const sOff = siteOffsets[sIdx]!;
    if (sIdx === 0) {
      for (const [d, b] of [
        [4.0, 58.0],
        [5.5, 60.0],
        [7.0, 56.0],
        [8.5, 62.0],
        [10.5, 6.0],
        [11.5, 8.0],
        [13.0, 7.0],
        [16.0, 5.0],
      ] as const) {
        addRow("Coral-Triangle-Leverage", site, d, b);
      }
    } else {
      for (const [d, b] of [
        [5.0, 20.0],
        [8.0, 21.0],
        [10.5, 20.5],
        [13.0, 20.0],
        [16.0, 21.0],
      ] as const) {
        addRow("Coral-Triangle-Leverage", site, d, b + sOff);
      }
    }
  }

  // 4. Mascarene-Outlier: significant at 10 m only because of outlier site MA-S1; fails LOSO.
  for (let sIdx = 0; sIdx < 5; sIdx += 1) {
    const site = `MA-S${sIdx + 1}`;
    const sOff = siteOffsets[sIdx]!;
    if (sIdx === 0) {
      for (const [d, b] of [
        [4.0, 64.0],
        [6.0, 62.0],
        [8.0, 66.0],
        [9.0, 60.0],
        [10.5, 8.0],
        [11.2, 9.0],
        [13.0, 10.0],
        [16.0, 7.0],
      ] as const) {
        addRow("Mascarene-Outlier", site, d, b);
      }
    } else {
      for (const [d, b] of [
        [5.0, 25.0],
        [8.0, 24.0],
        [10.5, 24.0],
        [13.5, 25.0],
        [17.0, 23.5],
      ] as const) {
        addRow("Mascarene-Outlier", site, d, b + sOff);
      }
    }
  }

  // 5. Red-Sea-Boundary: significant at 10 m and 11 m, collapses at cutoff 12 m.
  for (let sIdx = 0; sIdx < siteOffsets.length; sIdx += 1) {
    const site = `RS-S${sIdx + 1}`;
    const sOff = siteOffsets[sIdx]!;
    for (const [d, b] of [
      [4.5, 36.0],
      [7.5, 38.0],
      [10.5, 12.0],
      [11.5, 13.0],
      [13.5, 35.5],
      [17.0, 36.5],
    ] as const) {
      addRow("Red-Sea-Boundary", site, d, b + sOff);
    }
  }

  return `${lines.join("\n")}\n`;
}

function buildDuplicateTrapCsv(duplicated: boolean): string {
  const lines = ["Sample_ID,arm,response"];
  const baseRows: ReadonlyArray<[string, string, number]> = [
    ["S01", "treated", 12.1],
    ["S02", "treated", 12.4],
    ["S03", "treated", 11.9],
    ["S04", "treated", 12.6],
    ["S05", "treated", 12.2],
    ["S06", "treated", 12.5],
    ["S07", "treated", 11.8],
    ["S08", "treated", 12.3],
    ["S09", "control", 9.8],
    ["S10", "control", 10.1],
    ["S11", "control", 9.7],
    ["S12", "control", 10.2],
    ["S13", "control", 9.9],
    ["S14", "control", 10.0],
    ["S15", "control", 9.6],
    ["S16", "control", 10.3],
  ];
  for (const [id, arm, val] of baseRows) {
    lines.push(`${id},${arm},${val.toFixed(2)}`);
  }
  if (duplicated) {
    for (let i = 0; i < 8; i += 1) {
      const [id, arm, val] = baseRows[i]!;
      lines.push(`${id},${arm},${val.toFixed(2)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function buildCutoffTrapCsv(fragile: boolean): string {
  const lines = ["Sample_ID,threshold_x,outcome_y"];
  let idx = 1;
  const add = (x: number, y: number): void => {
    lines.push(`C-${idx++},${x.toFixed(1)},${y.toFixed(2)}`);
  };
  const shallowNoise = [-0.8, -0.4, 0.0, 0.4, 0.8, -0.6, 0.2, 0.6];
  for (let i = 0; i < shallowNoise.length; i += 1) {
    add(4.0 + i * 0.6, 30.0 + shallowNoise[i]!);
  }
  if (fragile) {
    // Low values sit exclusively in [10.0, 11.0); values >= 11.0 match the shallow group.
    for (let i = 0; i < 6; i += 1) {
      add(10.2 + i * 0.1, 10.0 + (i % 3) * 0.4);
    }
    for (let i = 0; i < 6; i += 1) {
      add(11.2 + i * 0.5, 30.2 + (i % 3) * 0.4);
    }
  } else {
    for (let i = 0; i < 6; i += 1) {
      add(10.2 + i * 0.3, 14.0 + (i % 3) * 0.4);
    }
    for (let i = 0; i < 6; i += 1) {
      add(12.2 + i * 0.5, 11.0 + (i % 3) * 0.4);
    }
  }
  return `${lines.join("\n")}\n`;
}

function buildSimpsonsParadoxCsv(reversed: boolean): string {
  const lines = ["Sample_ID,batch,arm,score"];
  let idx = 1;
  const add = (batch: string, arm: string, score: number): void => {
    lines.push(`P-${idx++},${batch},${arm},${score.toFixed(2)}`);
  };
  if (reversed) {
    // Pooled: treated mean > control mean (+14.1), while EVERY batch has treated < control (-3.0)!
    const strata: ReadonlyArray<{ name: string; ctrlBase: number; nTreated: number; nControl: number }> = [
      { name: "Batch-A", ctrlBase: 10.0, nTreated: 2, nControl: 10 },
      { name: "Batch-B", ctrlBase: 25.0, nTreated: 5, nControl: 5 },
      { name: "Batch-C", ctrlBase: 40.0, nTreated: 10, nControl: 2 },
    ];
    for (const s of strata) {
      for (let i = 0; i < s.nControl; i += 1) {
        add(s.name, "control", s.ctrlBase + ((i % 3) - 1) * 0.3);
      }
      for (let i = 0; i < s.nTreated; i += 1) {
        add(s.name, "treated", s.ctrlBase - 3.0 + ((i % 3) - 1) * 0.3);
      }
    }
  } else {
    const strata: ReadonlyArray<{ name: string; ctrlBase: number }> = [
      { name: "Batch-A", ctrlBase: 10.0 },
      { name: "Batch-B", ctrlBase: 20.0 },
      { name: "Batch-C", ctrlBase: 30.0 },
    ];
    for (const s of strata) {
      for (let i = 0; i < 6; i += 1) {
        add(s.name, "control", s.ctrlBase + ((i % 3) - 1) * 0.3);
        add(s.name, "treated", s.ctrlBase + 4.5 + ((i % 3) - 1) * 0.3);
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

// ============================================================================
// Helper to build standard check records
// ============================================================================

function makeDataCheck(init: {
  id: string;
  title: string;
  role: Check["role"];
  declaredInputs: string[];
  dataUnit: DataUnit;
  actor?: "scientist" | "agent";
  refutesClaimOnFailure?: boolean;
}): Check {
  return {
    id: init.id,
    kind: "data",
    title: init.title,
    role: init.role,
    verdict: "inconclusive",
    summary: "Pending execution",
    ...(init.refutesClaimOnFailure !== undefined ? { refutesClaimOnFailure: init.refutesClaimOnFailure } : {}),
    dataUnit: init.dataUnit,
    declaredInputs: init.declaredInputs,
    scriptPath: `checks/${init.id}/script.py`,
    paramsPath: `checks/${init.id}/params.json`,
    outDir: `checks/${init.id}/out`,
    authoredBy: { actor: init.actor ?? "scientist" },
    createdAt: FIXED_TIMESTAMP,
  };
}

function makePassageCheck(init: {
  id: string;
  title: string;
  role: Check["role"];
  sourceFile: string;
  sourceHash: string;
  page: number;
  quote: string;
  cohortIds?: string[];
  derivedFromHashes?: string[];
}): Check {
  return {
    id: init.id,
    kind: "passage",
    title: init.title,
    role: init.role,
    verdict: "supports",
    summary: init.quote,
    dataUnit: {
      unitIds: [],
      inputHashes: [init.sourceHash],
      derivedFromHashes: init.derivedFromHashes ?? [],
      cohortIds: init.cohortIds ?? [],
      rowFingerprintCounts: {},
    },
    declaredInputs: [init.sourceFile],
    passage: {
      sourceFile: init.sourceFile,
      sourceHash: init.sourceHash,
      page: init.page,
      quote: init.quote,
    },
    authoredBy: { actor: "scientist" },
    createdAt: FIXED_TIMESTAMP,
  };
}

// ============================================================================
// Scenario 1: Reference Board (KX-417 / TR-9) — 10 assertions
// ============================================================================

async function runScenario1ReferenceBoard(
  ctx: ScenarioContext,
  workRoot: string,
  referenceSourcesDir: string,
  pythonCommand: string,
  previewDir?: string,
): Promise<void> {
  const requiredSources = [
    "growth-rates.csv",
    "new-version/growth-rates.csv",
    "growth-rates-copy.csv",
    "heat-inactivated-control.csv",
    "second-lab-growth-rates.csv",
    "kx417-growth-paper.pdf",
    "kxra-knockout-paper.pdf",
  ] as const;

  for (const rel of requiredSources) {
    const full = path.join(referenceSourcesDir, ...rel.split("/"));
    if (!(await fileExists(full))) {
      throw new Error(`Required reference source missing: ${full}`);
    }
  }

  const projectDir = path.join(workRoot, "scenario-1-reference-board");
  await rm(projectDir, { recursive: true, force: true });
  await createProjectFolder(projectDir, {
    id: "ref-board-kx417",
    title: "KX-417 Effects on Soil Isolate TR-9 Growth",
    question: "Does KX-417 reliably increase the growth rate of wild-type TR-9 across independent laboratories?",
    scopeNotes: "Reference board benchmark covering growth-rates v1/v2, copy, negative control, papers, and second lab.",
    requireBreakItForReplication: true,
    createdAt: FIXED_TIMESTAMP,
  });

  // Copy all required reference sources into projectDir/sources/
  for (const rel of requiredSources) {
    const src = path.join(referenceSourcesDir, ...rel.split("/"));
    const dst = path.join(projectDir, "sources", ...rel.split("/"));
    await mkdir(path.dirname(dst), { recursive: true });
    await copyFile(src, dst);
  }

  // Write synthetic Lab 3, pooled Lab 1 + Lab 3, and spurious control CSVs for assertions 6, 7, 9
  const lab3Path = path.join(projectDir, "sources", "third-lab-growth-rates.csv");
  const lab3Csv = buildThirdLabGrowthCsv();
  await writeFile(lab3Path, lab3Csv, "utf8");

  const v1Raw = await readFile(path.join(projectDir, "sources", "growth-rates.csv"), "utf8");
  const v1Lines = v1Raw.trim().split(/\r?\n/);
  const lab3DataLines = lab3Csv.trim().split(/\r?\n/).slice(1);
  const pooledPath = path.join(projectDir, "sources", "pooled-lab1-lab3.csv");
  await writeFile(pooledPath, `${[...v1Lines, ...lab3DataLines].join("\n")}\n`, "utf8");

  const spuriousCtrlPath = path.join(projectDir, "sources", "spurious-control.csv");
  await writeFile(spuriousCtrlPath, buildSpuriousControlCsv(), "utf8");

  // Extract DataUnits
  const v1Path = path.join(projectDir, "sources", "growth-rates.csv");
  const v2Path = path.join(projectDir, "sources", "new-version", "growth-rates.csv");
  const copyPath = path.join(projectDir, "sources", "growth-rates-copy.csv");
  const ctrlPath = path.join(projectDir, "sources", "heat-inactivated-control.csv");
  const lab2Path = path.join(projectDir, "sources", "second-lab-growth-rates.csv");
  const paper1Path = path.join(projectDir, "sources", "kx417-growth-paper.pdf");
  const paper2Path = path.join(projectDir, "sources", "kxra-knockout-paper.pdf");

  const [
    v1Unit,
    v2Unit,
    copyUnit,
    lab3Unit,
    pooledUnit,
    lab2Unit,
    ctrlUnit,
    spuriousCtrlUnit,
    v1Hash,
    lab2Hash,
    lab3Hash,
    paper1Hash,
    paper2Hash,
  ] = await Promise.all([
    extractCsvDataUnit(v1Path, { unitKind: "local", unitColumn: "plate", studyId: "lab-1-tr9", cohortIds: ["lab-1-tr9"] }),
    // Intentionally omit shared cohortIds on v2 so row-fingerprint overlap proves containment on its own.
    extractCsvDataUnit(v2Path, { unitKind: "local", unitColumn: "plate", studyId: "lab-1-tr9-v2" }),
    extractCsvDataUnit(copyPath, { unitKind: "local", unitColumn: "plate", studyId: "lab-1-tr9-copy" }),
    extractCsvDataUnit(lab3Path, { unitKind: "local", unitColumn: "plate", studyId: "lab-3-tr9", cohortIds: ["lab-3-tr9"] }),
    extractCsvDataUnit(pooledPath, { unitKind: "local", unitColumn: "plate", studyId: "pooled-meta", cohortIds: ["pooled-meta"] }),
    extractCsvDataUnit(lab2Path, { unitKind: "local", unitColumn: "plate", studyId: "lab-2-tr9", cohortIds: ["lab-2-tr9"] }),
    extractCsvDataUnit(ctrlPath, { unitKind: "local", unitColumn: "plate", studyId: "lab-1-ctrl", cohortIds: ["lab-1-ctrl"] }),
    extractCsvDataUnit(spuriousCtrlPath, { unitKind: "local", unitColumn: "plate", studyId: "spurious-ctrl", cohortIds: ["spurious-ctrl"] }),
    sha256File(v1Path),
    sha256File(lab2Path),
    sha256File(lab3Path),
    sha256File(paper1Path),
    sha256File(paper2Path),
  ]);

  const refSamplingRecords: Record<string, SourceSamplingRecord> = {
    "growth-rates.csv": {
      sourceFile: "growth-rates.csv",
      sourceHash: v1Hash,
      sampledPopulation: "Lab 1 TR-9 wild-type plates (P1-P3)",
      sampleIdSystem: "plate",
      sampleIdColumn: "plate",
      cohortId: "lab-1-tr9",
      confirmedBy: "scientist",
      confirmedAt: FIXED_TIMESTAMP,
    },
    "second-lab-growth-rates.csv": {
      sourceFile: "second-lab-growth-rates.csv",
      sourceHash: lab2Hash,
      sampledPopulation: "Lab 2 TR-9 wild-type plates (L2-P1..P2)",
      sampleIdSystem: "plate",
      sampleIdColumn: "plate",
      cohortId: "lab-2-tr9",
      confirmedBy: "scientist",
      confirmedAt: FIXED_TIMESTAMP,
    },
    "third-lab-growth-rates.csv": {
      sourceFile: "third-lab-growth-rates.csv",
      sourceHash: lab3Hash,
      sampledPopulation: "Lab 3 TR-9 wild-type plates (L3-P1..P4)",
      sampleIdSystem: "plate",
      sampleIdColumn: "plate",
      cohortId: "lab-3-tr9",
      confirmedBy: "scientist",
      confirmedAt: FIXED_TIMESTAMP,
    },
  };

  // Register and run checks
  const chkV1 = makeDataCheck({
    id: "chk-lab1-v1",
    title: "Lab 1 KX-417 growth rates (v1, 3 plates)",
    role: "primary",
    declaredInputs: ["growth-rates.csv"],
    dataUnit: v1Unit,
  });
  const chkV2 = makeDataCheck({
    id: "chk-lab1-v2",
    title: "Lab 1 KX-417 growth rates (v2, 4 plates)",
    role: "replication",
    declaredInputs: ["new-version/growth-rates.csv"],
    dataUnit: v2Unit,
  });
  const chkCopy = makeDataCheck({
    id: "chk-lab1-copy",
    title: "Copy of Lab 1 growth-rates table",
    role: "replication",
    declaredInputs: ["growth-rates-copy.csv"],
    dataUnit: copyUnit,
  });
  const chkLab3 = makeDataCheck({
    id: "chk-lab3-rep",
    title: "Independent Lab 3 KX-417 replication",
    role: "replication",
    declaredInputs: ["third-lab-growth-rates.csv"],
    dataUnit: lab3Unit,
  });
  const chkPooled = makeDataCheck({
    id: "chk-pooled-lab1-lab3",
    title: "Pooled Lab 1 + Lab 3 dataset",
    role: "replication",
    declaredInputs: ["pooled-lab1-lab3.csv"],
    dataUnit: pooledUnit,
  });
  const chkLogo = makeDataCheck({
    id: "chk-breakit-logo",
    title: "Break-It leave-one-plate-out stability",
    role: "break-it",
    declaredInputs: ["growth-rates.csv"],
    dataUnit: v1Unit,
  });
  const chkCtrlPass = makeDataCheck({
    id: "chk-neg-control-pass",
    title: "Heat-inactivated KX-417 negative control",
    role: "control",
    declaredInputs: ["growth-rates.csv", "heat-inactivated-control.csv"],
    dataUnit: ctrlUnit,
  });
  const chkCtrlFail = makeDataCheck({
    id: "chk-neg-control-fail",
    title: "Spurious active-like negative control",
    role: "control",
    declaredInputs: ["growth-rates.csv", "spurious-control.csv"],
    dataUnit: spuriousCtrlUnit,
  });
  const chkPaperDerived = makePassageCheck({
    id: "chk-paper-derived",
    title: "KX-417 growth paper (derived from Lab 1 CSV)",
    role: "replication",
    sourceFile: "kx417-growth-paper.pdf",
    sourceHash: paper1Hash,
    page: 1,
    quote: "Wild-type TR-9 grows ~20% faster at 50 uM KX-417 (Figure 1, Table 1).",
    derivedFromHashes: [v1Hash],
  });
  const chkPaperUnknown1 = makePassageCheck({
    id: "chk-paper-unknown-1",
    title: "KX-417 growth paper (unknown provenance)",
    role: "primary",
    sourceFile: "kx417-growth-paper.pdf",
    sourceHash: paper1Hash,
    page: 1,
    quote: "KX-417 increases wild-type TR-9 growth rate in plate assay.",
  });
  const chkPaperUnknown2 = makePassageCheck({
    id: "chk-paper-unknown-2",
    title: "kxrA knockout paper (unknown provenance)",
    role: "replication",
    sourceFile: "kxra-knockout-paper.pdf",
    sourceHash: paper2Hash,
    page: 1,
    quote: "Wild-type TR-9 responds to KX-417 whereas kxrA deletion does not.",
  });

  const mainClaim: Claim = {
    id: "clm-main",
    text: "Wild-type TR-9 growth rate increases from {{chk-lab1-v1:wt_0uM_mean:.3f}} h^-1 at 0 µM (n={{chk-lab1-v1:n_untreated}}) to {{chk-lab1-v1:wt_active_mean:.3f}} h^-1 at {{chk-lab1-v1:active_dose_uM}} µM KX-417 (n={{chk-lab1-v1:n_treated}}, +{{chk-lab1-v1:wt_rise_pct:.1f}}%).",
    evidence: [{ checkId: "chk-lab1-v1", role: "primary" }],
    authoredBy: { actor: "scientist" },
    createdAt: FIXED_TIMESTAMP,
    updatedAt: FIXED_TIMESTAMP,
  };

  let project = await readProject(projectDir);
  project = {
    ...project,
    sourceSamplingRecords: refSamplingRecords,
    claims: [mainClaim],
    checks: {
      [chkV1.id]: chkV1,
      [chkV2.id]: chkV2,
      [chkCopy.id]: chkCopy,
      [chkLab3.id]: chkLab3,
      [chkPooled.id]: chkPooled,
      [chkLogo.id]: chkLogo,
      [chkCtrlPass.id]: chkCtrlPass,
      [chkCtrlFail.id]: chkCtrlFail,
      [chkPaperDerived.id]: chkPaperDerived,
      [chkPaperUnknown1.id]: chkPaperUnknown1,
      [chkPaperUnknown2.id]: chkPaperUnknown2,
    },
  };
  await writeProject(projectDir, project);

  await Promise.all([
    writeCheckFiles(projectDir, chkV1, {
      script: KX417_GROWTH_SCRIPT,
      params: { input_csv: "sources/growth-rates.csv", strain: "wild type", baseline_dose_uM: 0, active_dose_uM: 50, min_rise_pct: 10 },
    }),
    writeCheckFiles(projectDir, chkV2, {
      script: KX417_GROWTH_SCRIPT,
      params: { input_csv: "sources/new-version/growth-rates.csv", strain: "wild type", baseline_dose_uM: 0, active_dose_uM: 50, min_rise_pct: 10 },
    }),
    writeCheckFiles(projectDir, chkCopy, {
      script: KX417_GROWTH_SCRIPT,
      params: { input_csv: "sources/growth-rates-copy.csv", strain: "wild type", baseline_dose_uM: 0, active_dose_uM: 50, min_rise_pct: 10 },
    }),
    writeCheckFiles(projectDir, chkLab3, {
      script: KX417_GROWTH_SCRIPT,
      params: { input_csv: "sources/third-lab-growth-rates.csv", strain: "wild type", baseline_dose_uM: 0, active_dose_uM: 50, min_rise_pct: 10 },
    }),
    writeCheckFiles(projectDir, chkPooled, {
      script: KX417_GROWTH_SCRIPT,
      params: { input_csv: "sources/pooled-lab1-lab3.csv", strain: "wild type", baseline_dose_uM: 0, active_dose_uM: 50, min_rise_pct: 10 },
    }),
    writeCheckFiles(projectDir, chkLogo, {
      script: KX417_LOGO_SCRIPT,
      params: {
        input_csv: "sources/growth-rates.csv",
        strain: "wild type",
        group_column: "plate",
        condition_column: "kx417_uM",
        value_column: "growth_rate_per_h",
        baseline_dose_uM: 0,
        active_dose_uM: 50,
        expected_sign: "positive",
        min_survival_fraction: 1.0,
      },
    }),
    writeCheckFiles(projectDir, chkCtrlPass, {
      script: KX417_NEGATIVE_CONTROL_SCRIPT,
      params: {
        input_csv: "sources/growth-rates.csv",
        control_csv: "sources/heat-inactivated-control.csv",
        strain: "wild type",
        condition_column: "kx417_uM",
        value_column: "growth_rate_per_h",
        baseline_dose_uM: 0,
        active_dose_uM: 50,
        max_control_ratio: 0.25,
      },
    }),
    writeCheckFiles(projectDir, chkCtrlFail, {
      script: KX417_NEGATIVE_CONTROL_SCRIPT,
      params: {
        input_csv: "sources/growth-rates.csv",
        control_csv: "sources/spurious-control.csv",
        strain: "wild type",
        condition_column: "kx417_uM",
        value_column: "growth_rate_per_h",
        baseline_dose_uM: 0,
        active_dose_uM: 50,
        max_control_ratio: 0.25,
      },
    }),
  ]);

  // Execute all data checks via runDataCheck
  const runOpts = { pythonCommand };
  const v1Run = await runDataCheck(projectDir, chkV1.id, runOpts);
  await runDataCheck(projectDir, chkV2.id, runOpts);
  await runDataCheck(projectDir, chkCopy.id, runOpts);
  await runDataCheck(projectDir, chkLab3.id, runOpts);
  await runDataCheck(projectDir, chkPooled.id, runOpts);
  await runDataCheck(projectDir, chkLogo.id, runOpts);
  await runDataCheck(projectDir, chkCtrlPass.id, runOpts);
  await runDataCheck(projectDir, chkCtrlFail.id, runOpts);

  const executedProject = await readProject(projectDir);
  const onDisk = await readOnDiskCheckHashes(projectDir, executedProject);

  // Assertion 1: Independent TS numerical oracle vs Python metrics + observed, K = 1
  const parsedV1 = parseSimpleCsv(v1Raw);
  const wt0Vals = parsedV1
    .filter((r) => r.strain === "wild type" && Number(r.kx417_uM) === 0)
    .map((r) => Number(r.growth_rate_per_h));
  const wt50Vals = parsedV1
    .filter((r) => r.strain === "wild type" && Number(r.kx417_uM) === 50)
    .map((r) => Number(r.growth_rate_per_h));
  const oracleWt0 = mean(wt0Vals);
  const oracleWt50 = mean(wt50Vals);
  const oracleDiff50 = oracleWt50 - oracleWt0;
  const oracleRisePct = (oracleDiff50 / oracleWt0) * 100;
  const oracleNUntreated = wt0Vals.length;
  const oracleNTreated = wt50Vals.length;
  const oracleNCompared = oracleNUntreated + oracleNTreated;
  const oracleTotalCsvRows = parsedV1.length;

  const buildExpectedMainClaimText = (
    wt0: number,
    nUntreated: number,
    wtActive: number,
    activeDose: number,
    nTreated: number,
    risePct: number,
  ): string =>
    `Wild-type TR-9 growth rate increases from ${formatHalfAwayFromZero(wt0, 3)} h^-1 at 0 µM (n=${nUntreated}) to ${formatHalfAwayFromZero(wtActive, 3)} h^-1 at ${activeDose} µM KX-417 (n=${nTreated}, +${formatHalfAwayFromZero(risePct, 1)}%).`;

  const expectedMainClaimText50 = buildExpectedMainClaimText(
    oracleWt0,
    oracleNUntreated,
    oracleWt50,
    50,
    oracleNTreated,
    oracleRisePct,
  );

  const pyMetrics = v1Run.check.result?.metrics ?? {};
  const v1EvalClaim = getEvaluatedClaim(v1Run.evaluated, "clm-main");
  const a1Pass =
    approxEqual(pyMetrics.wt_0uM_mean, oracleWt0) &&
    approxEqual(pyMetrics.wt_50uM_mean, oracleWt50) &&
    approxEqual(pyMetrics.wt_active_mean, oracleWt50) &&
    approxEqual(pyMetrics.wt_rise_pct, oracleRisePct) &&
    pyMetrics.active_dose_uM === 50 &&
    pyMetrics.n_untreated === oracleNUntreated &&
    pyMetrics.n_treated === oracleNTreated &&
    pyMetrics.n_compared === oracleNCompared &&
    pyMetrics.total_csv_rows === oracleTotalCsvRows &&
    v1EvalClaim.renderedText === expectedMainClaimText50 &&
    v1EvalClaim.primaryStatus === "observed" &&
    v1EvalClaim.predicates.K === 1 &&
    v1EvalClaim.brokenValueRefs.length === 0;
  recordAssertion(
    ctx,
    "ref-1-oracle-and-observed",
    "TS oracle matches Python KX-417 wild-type metrics & exact arm counts (n=12+12=24, not 144); claim is observed with K=1",
    a1Pass,
    `oracle=(${oracleWt0.toFixed(4)}, ${oracleWt50.toFixed(4)}, ${oracleRisePct.toFixed(2)}%, n=${oracleNUntreated}+${oracleNTreated}=${oracleNCompared}/${oracleTotalCsvRows}) py=(${String(pyMetrics.wt_0uM_mean)}, ${String(pyMetrics.wt_active_mean)}, ${String(pyMetrics.wt_rise_pct)}%, n=${String(pyMetrics.n_untreated)}+${String(pyMetrics.n_treated)}=${String(pyMetrics.n_compared)}/${String(pyMetrics.total_csv_rows)}) sentenceMatch=${String(v1EvalClaim.renderedText === expectedMainClaimText50)} status=${v1EvalClaim.primaryStatus} K=${v1EvalClaim.predicates.K}`,
  );

  // Helper to evaluate a synthetic claim view over the already-executed real checks
  const evalClaimWithEvidence = (evidence: Claim["evidence"]): EvaluatedClaim => {
    const viewProject: DraftProject = {
      ...executedProject,
      claims: [{ ...mainClaim, id: "clm-eval", text: "KX-417 raises wild-type TR-9 growth.", evidence }],
    };
    const evaluated = evaluateProject(viewProject, onDisk, FIXED_TIMESTAMP);
    return getEvaluatedClaim(evaluated, "clm-eval");
  };

  // Assertion 2: Copy vs v2 -> identical, K = 1
  const copyVsV2Rel = classifyDataRelation(
    executedProject.checks[chkCopy.id]!.dataUnit,
    executedProject.checks[chkV2.id]!.dataUnit,
  );
  const evalCopyV2 = evalClaimWithEvidence([
    { checkId: chkV2.id, role: "primary" },
    { checkId: chkCopy.id, role: "replication" },
    { checkId: chkLogo.id, role: "break-it" },
  ]);
  const a2Pass = copyVsV2Rel.relation === "identical" && evalCopyV2.predicates.K === 1 && evalCopyV2.primaryStatus === "observed";
  recordAssertion(
    ctx,
    "ref-2-copy-identical",
    "growth-rates-copy.csv vs new-version/growth-rates.csv is identical with K=1",
    a2Pass,
    `relation=${copyVsV2Rel.relation}, K=${evalCopyV2.predicates.K}, status=${evalCopyV2.primaryStatus}`,
  );

  // Assertion 3: v1 vs v2 -> overlapping with sharedRowCount > 0 and containment = 1.0, K = 1
  const v1VsV2Rel = classifyDataRelation(
    executedProject.checks[chkV1.id]!.dataUnit,
    executedProject.checks[chkV2.id]!.dataUnit,
  );
  const evalV1V2 = evalClaimWithEvidence([
    { checkId: chkV1.id, role: "primary" },
    { checkId: chkV2.id, role: "replication" },
    { checkId: chkLogo.id, role: "break-it" },
  ]);
  const a3Pass =
    v1VsV2Rel.relation === "overlapping" &&
    v1VsV2Rel.sharedRowCount === oracleTotalCsvRows &&
    v1VsV2Rel.rowOverlapRatio === 1.0 &&
    evalV1V2.predicates.K === 1;
  recordAssertion(
    ctx,
    "ref-3-v1-vs-v2-overlapping",
    "v1 vs v2 detects overlapping rows (shared=144, containment=1.0) with K=1",
    a3Pass,
    `relation=${v1VsV2Rel.relation}, sharedRowCount=${String(v1VsV2Rel.sharedRowCount)}, ratio=${String(v1VsV2Rel.rowOverlapRatio)}, K=${evalV1V2.predicates.K}`,
  );

  // Assertion 4: Derived paper check -> overlapping, K = 1
  const v1VsPaperDerived = classifyDataRelation(
    executedProject.checks[chkV1.id]!.dataUnit,
    executedProject.checks[chkPaperDerived.id]!.dataUnit,
  );
  const evalDerived = evalClaimWithEvidence([
    { checkId: chkV1.id, role: "primary" },
    { checkId: chkPaperDerived.id, role: "replication" },
    { checkId: chkLogo.id, role: "break-it" },
  ]);
  const a4Pass = v1VsPaperDerived.relation === "overlapping" && evalDerived.predicates.K === 1;
  recordAssertion(
    ctx,
    "ref-4-derived-paper-overlapping",
    "Paper derivedFromHashes Lab 1 CSV classifies as overlapping with K=1",
    a4Pass,
    `relation=${v1VsPaperDerived.relation}, K=${evalDerived.predicates.K}`,
  );

  // Assertion 5: Two unknown-provenance papers -> unknown, hasUnknownIndependence = true, K = 1, NOT replicated
  const unknownRel = classifyDataRelation(
    executedProject.checks[chkPaperUnknown1.id]!.dataUnit,
    executedProject.checks[chkPaperUnknown2.id]!.dataUnit,
  );
  const evalUnknown = evalClaimWithEvidence([
    { checkId: chkPaperUnknown1.id, role: "primary" },
    { checkId: chkPaperUnknown2.id, role: "replication" },
    { checkId: chkLogo.id, role: "break-it" },
  ]);
  const a5Pass =
    unknownRel.relation === "unknown" &&
    evalUnknown.hasUnknownIndependence === true &&
    evalUnknown.predicates.K === 1 &&
    evalUnknown.primaryStatus !== "replicated";
  recordAssertion(
    ctx,
    "ref-5-unknown-papers-not-replicated",
    "Two unknown-provenance papers classify as unknown, flag hasUnknownIndependence, keep K=1",
    a5Pass,
    `relation=${unknownRel.relation}, hasUnknown=${String(evalUnknown.hasUnknownIndependence)}, K=${evalUnknown.predicates.K}, status=${evalUnknown.primaryStatus}`,
  );

  // Assertion 6: Independent Lab 3 + passing wild-type-filtered Break-It -> disjoint, K = 2, R = true, replicated
  const lab1VsLab3 = classifyDataRelation(
    executedProject.checks[chkV1.id]!.dataUnit,
    executedProject.checks[chkLab3.id]!.dataUnit,
    undefined,
    undefined,
    { sourceSamplingRecords: executedProject.sourceSamplingRecords },
  );
  const evalReplicated = evalClaimWithEvidence([
    { checkId: chkV1.id, role: "primary" },
    { checkId: chkLab3.id, role: "replication" },
    { checkId: chkLogo.id, role: "break-it" },
  ]);
  const logoMetrics = executedProject.checks[chkLogo.id]!.result?.metrics ?? {};
  const logoWtOk =
    approxEqual(logoMetrics.baseline_diff, oracleDiff50) &&
    approxEqual(logoMetrics.baseline_rise_pct, oracleRisePct) &&
    logoMetrics.n_untreated === oracleNUntreated &&
    logoMetrics.n_treated === oracleNTreated &&
    logoMetrics.n_compared === oracleNCompared &&
    logoMetrics.surviving_groups === 3;
  const a6Pass =
    lab1VsLab3.relation === "disjoint" &&
    logoWtOk &&
    evalReplicated.predicates.K === 2 &&
    evalReplicated.predicates.R === true &&
    evalReplicated.primaryStatus === "replicated";
  recordAssertion(
    ctx,
    "ref-6-independent-lab-replicated",
    "Independent Lab 3 + passing wild-type leave-one-plate-out Break-It (~20.51% rise, n=12+12) reaches K=2, R=true, replicated",
    a6Pass,
    `relation=${lab1VsLab3.relation}, logoRise=${String(logoMetrics.baseline_rise_pct)}%, logoN=${String(logoMetrics.n_untreated)}+${String(logoMetrics.n_treated)}, K=${evalReplicated.predicates.K}, R=${String(evalReplicated.predicates.R)}, status=${evalReplicated.primaryStatus}`,
  );

  // Assertion 7: Monotone max-clique — adding unknown paper AND/OR pooled Lab 1 + Lab 3 keeps K === 2
  const evalPlusUnknown = evalClaimWithEvidence([
    { checkId: chkV1.id, role: "primary" },
    { checkId: chkLab3.id, role: "replication" },
    { checkId: chkPaperUnknown1.id, role: "replication" },
    { checkId: chkLogo.id, role: "break-it" },
  ]);
  const evalPlusPooled = evalClaimWithEvidence([
    { checkId: chkV1.id, role: "primary" },
    { checkId: chkLab3.id, role: "replication" },
    { checkId: chkPooled.id, role: "replication" },
    { checkId: chkPaperUnknown1.id, role: "replication" },
    { checkId: chkLogo.id, role: "break-it" },
  ]);
  const pooledVsLab1 = classifyDataRelation(
    executedProject.checks[chkPooled.id]!.dataUnit,
    executedProject.checks[chkV1.id]!.dataUnit,
  );
  const pooledVsLab3 = classifyDataRelation(
    executedProject.checks[chkPooled.id]!.dataUnit,
    executedProject.checks[chkLab3.id]!.dataUnit,
  );
  const a7Pass =
    evalPlusUnknown.predicates.K === 2 &&
    evalPlusPooled.predicates.K === 2 &&
    pooledVsLab1.relation === "overlapping" &&
    pooledVsLab3.relation === "overlapping";
  recordAssertion(
    ctx,
    "ref-7-monotone-max-clique",
    "Adding unknown paper and pooled Lab 1 + Lab 3 dataset preserves monotone max-clique K=2",
    a7Pass,
    `K(+unknown)=${evalPlusUnknown.predicates.K}, K(+pooled+unknown)=${evalPlusPooled.predicates.K}, pooledVsLab1=${pooledVsLab1.relation}, pooledVsLab3=${pooledVsLab3.relation}`,
  );

  // Assertion 8: Heat-inactivated negative control -> controlPassed === true, true wild-type active rise, K stays 1
  const evalPassingCtrl = evalClaimWithEvidence([
    { checkId: chkV1.id, role: "primary" },
    { checkId: chkCtrlPass.id, role: "control" },
    { checkId: chkLogo.id, role: "break-it" },
  ]);
  const ctrlPassMetrics = executedProject.checks[chkCtrlPass.id]!.result?.metrics ?? {};
  const ctrlPassWtOk =
    approxEqual(ctrlPassMetrics.active_effect, oracleDiff50) &&
    approxEqual(ctrlPassMetrics.active_rise_pct, oracleRisePct) &&
    ctrlPassMetrics.n_untreated === oracleNUntreated &&
    ctrlPassMetrics.n_treated === oracleNTreated;
  const a8Pass =
    executedProject.checks[chkCtrlPass.id]!.verdict === "supports" &&
    ctrlPassWtOk &&
    evalPassingCtrl.controlPassed === true &&
    evalPassingCtrl.predicates.K === 1 &&
    evalPassingCtrl.primaryStatus === "observed";
  recordAssertion(
    ctx,
    "ref-8-passing-negative-control",
    "Wild-type heat-inactivated negative control passes (active rise ~20.51%, controlPassed=true) without increasing K above 1",
    a8Pass,
    `verdict=${executedProject.checks[chkCtrlPass.id]!.verdict}, activeRise=${String(ctrlPassMetrics.active_rise_pct)}%, ratio=${String(ctrlPassMetrics.control_to_active_ratio)}, controlPassed=${String(evalPassingCtrl.controlPassed)}, K=${evalPassingCtrl.predicates.K}`,
  );

  // Assertion 9: Failed negative control -> controlPassed === false, F === true, blocks replicated even with K = 2
  const evalFailingCtrl = evalClaimWithEvidence([
    { checkId: chkV1.id, role: "primary" },
    { checkId: chkLab3.id, role: "replication" },
    { checkId: chkLogo.id, role: "break-it" },
    { checkId: chkCtrlFail.id, role: "control" },
  ]);
  const ctrlFailMetrics = executedProject.checks[chkCtrlFail.id]!.result?.metrics ?? {};
  const ctrlFailWtOk =
    approxEqual(ctrlFailMetrics.active_effect, oracleDiff50) &&
    approxEqual(ctrlFailMetrics.active_rise_pct, oracleRisePct) &&
    ctrlFailMetrics.n_untreated === oracleNUntreated &&
    ctrlFailMetrics.n_treated === oracleNTreated;
  const a9Pass =
    executedProject.checks[chkCtrlFail.id]!.verdict === "contradicts" &&
    ctrlFailWtOk &&
    evalFailingCtrl.controlPassed === false &&
    evalFailingCtrl.predicates.F === true &&
    evalFailingCtrl.predicates.K === 2 &&
    evalFailingCtrl.primaryStatus === "fragile";
  recordAssertion(
    ctx,
    "ref-9-failed-negative-control-blocks-replication",
    "Failed negative control (active rise ~20.51%) sets controlPassed=false, F=true, and downgrades K=2 claim to fragile",
    a9Pass,
    `verdict=${executedProject.checks[chkCtrlFail.id]!.verdict}, activeRise=${String(ctrlFailMetrics.active_rise_pct)}%, controlPassed=${String(evalFailingCtrl.controlPassed)}, F=${String(evalFailingCtrl.predicates.F)}, K=${evalFailingCtrl.predicates.K}, status=${evalFailingCtrl.primaryStatus}`,
  );

  // Assertion 10: Contradicting second lab via appendAgentCheck, zero-LLM param rerun, export + tamper test
  const chkLab2 = makeDataCheck({
    id: "chk-lab2-contradict",
    title: "Second lab KX-417 growth rates (contradicting)",
    role: "replication",
    declaredInputs: ["second-lab-growth-rates.csv"],
    dataUnit: lab2Unit,
    actor: "agent",
  });

  // Persist a clean Reference Board state on disk (with mainClaim + passing control + Break-It + Lab 2 contradiction + pending tracked change)
  const acceptedTextBefore = mainClaim.text;
  let boardProject = await readProject(projectDir);
  boardProject = {
    ...boardProject,
    claims: [
      {
        ...mainClaim,
        evidence: [
          { checkId: chkV1.id, role: "primary" },
          { checkId: chkCtrlPass.id, role: "control" },
          { checkId: chkLogo.id, role: "break-it" },
        ],
      },
    ],
  };
  boardProject = appendAgentCheck(
    boardProject,
    chkLab2,
    [{ claimId: mainClaim.id, role: "replication" }],
    FIXED_TIMESTAMP,
  );
  boardProject = proposeChange(
    boardProject,
    {
      id: "chg-narrow-lab1",
      kind: "reword-claim",
      claimId: mainClaim.id,
      proposedText:
        "In Lab 1 plates, wild-type TR-9 grows faster at {{chk-lab1-v1:active_dose_uM}} µM KX-417 (+{{chk-lab1-v1:wt_rise_pct:.1f}}%, n={{chk-lab1-v1:n_untreated}} untreated vs n={{chk-lab1-v1:n_treated}} treated), but a second lab does not reproduce this rise.",
      reason: "Second lab shows a -2.5% change at 50 µM KX-417; restrict general claim to Lab 1 conditions until protocol differences are tested.",
      agentProgram: "break-it-agent",
    },
    "agent",
    FIXED_TIMESTAMP,
  );
  await writeProject(projectDir, boardProject);
  await writeCheckFiles(projectDir, chkLab2, {
    script: KX417_GROWTH_SCRIPT,
    params: {
      input_csv: "sources/second-lab-growth-rates.csv",
      strain: "wild type",
      baseline_dose_uM: 0,
      active_dose_uM: 50,
      min_rise_pct: 10,
    },
  });
  const lab2Run = await runDataCheck(projectDir, chkLab2.id, runOpts);
  const lab1VsLab2 = classifyDataRelation(
    lab2Run.project.checks[chkV1.id]!.dataUnit,
    lab2Run.check.dataUnit,
    undefined,
    undefined,
    { sourceSamplingRecords: lab2Run.project.sourceSamplingRecords },
  );
  const claimAfterLab2 = getEvaluatedClaim(lab2Run.evaluated, mainClaim.id);
  const acceptedTextUnchanged = claimAfterLab2.claim.text === acceptedTextBefore;

  // Zero-LLM parameter rerun: change active_dose_uM from 50 -> 100 and assert complete rendered claim sentence, then restore 50
  const rerun100 = await updateCheckParamsAndRerun(projectDir, chkV1.id, { active_dose_uM: 100 }, runOpts);
  const wt100Vals = parsedV1
    .filter((r) => r.strain === "wild type" && Number(r.kx417_uM) === 100)
    .map((r) => Number(r.growth_rate_per_h));
  const oracleWt100 = mean(wt100Vals);
  const oracleRise100 = ((oracleWt100 - oracleWt0) / oracleWt0) * 100;
  const expectedMainClaimText100 = buildExpectedMainClaimText(
    oracleWt0,
    oracleNUntreated,
    oracleWt100,
    100,
    wt100Vals.length,
    oracleRise100,
  );
  const claimAfterRerun100 = getEvaluatedClaim(rerun100.after, mainClaim.id);
  const rerun100Ok =
    rerun100.check.result?.metrics.active_dose_uM === 100 &&
    approxEqual(rerun100.check.result?.metrics.wt_active_mean, oracleWt100) &&
    approxEqual(rerun100.check.result?.metrics.wt_rise_pct, oracleRise100) &&
    rerun100.check.result?.metrics.n_untreated === oracleNUntreated &&
    rerun100.check.result?.metrics.n_treated === wt100Vals.length &&
    rerun100.check.result?.metrics.n_compared === oracleNUntreated + wt100Vals.length &&
    claimAfterRerun100.brokenValueRefs.length === 0 &&
    claimAfterRerun100.renderedText === expectedMainClaimText100;
  const rerun50 = await updateCheckParamsAndRerun(projectDir, chkV1.id, { active_dose_uM: 50 }, runOpts);
  const claimAfterRerun50 = getEvaluatedClaim(rerun50.after, mainClaim.id);
  const rerunRestoredOk =
    rerun50.check.result?.metrics.active_dose_uM === 50 &&
    approxEqual(rerun50.check.result?.metrics.wt_active_mean, oracleWt50) &&
    approxEqual(rerun50.check.result?.metrics.wt_rise_pct, oracleRisePct) &&
    claimAfterRerun50.brokenValueRefs.length === 0 &&
    claimAfterRerun50.renderedText === expectedMainClaimText50;

  // Export reproducible bundle, verify run_all.py exits 0, then mutate 1 byte of a source and verify non-zero exit
  const exportDir = path.join(workRoot, "scenario-1-export-bundle");
  await rm(exportDir, { recursive: true, force: true });
  await exportReproducibleBundle(projectDir, exportDir);
  const cleanRunAll = await executeRunAll(exportDir, pythonCommand);

  const tamperedSource = path.join(exportDir, "sources", "growth-rates.csv");
  const origBytes = await readFile(tamperedSource);
  const mutatedBytes = Buffer.from(origBytes);
  // Flip the last non-newline byte by 1 bit/char
  const lastIdx = mutatedBytes.length - 2;
  mutatedBytes[lastIdx] = mutatedBytes[lastIdx] === 0x30 ? 0x31 : 0x30;
  await writeFile(tamperedSource, mutatedBytes);
  const tamperedRunAll = await executeRunAll(exportDir, pythonCommand);

  const a10Pass =
    lab1VsLab2.relation === "disjoint" &&
    claimAfterLab2.primaryStatus === "contradicted" &&
    claimAfterLab2.predicates.D === true &&
    acceptedTextUnchanged &&
    rerun100Ok &&
    rerunRestoredOk &&
    cleanRunAll.exitCode === 0 &&
    cleanRunAll.parsedOk === true &&
    tamperedRunAll.exitCode !== 0;

  recordAssertion(
    ctx,
    "ref-10-contradiction-rerun-export-tamper",
    "Lab 2 contradicts (disjoint, D=true, claim text preserved), zero-LLM rerun updates full live-bound sentence (100 µM <-> 50 µM), export run_all.py passes and catches 1-byte tamper",
    a10Pass,
    `lab1VsLab2=${lab1VsLab2.relation}, status=${claimAfterLab2.primaryStatus}, D=${String(claimAfterLab2.predicates.D)}, textUnchanged=${String(acceptedTextUnchanged)}, rerun100=${String(rerun100Ok)} ("${claimAfterRerun100.renderedText}"), rerun50=${String(rerunRestoredOk)}, cleanExit=${cleanRunAll.exitCode}, tamperExit=${tamperedRunAll.exitCode}`,
  );

  if (previewDir) {
    ctx.previewHtmlPath = await writePreviewHtml(
      projectDir,
      rerun50.after,
      path.join(previewDir, "reference-board-draft.html"),
    );
  }
}

// ============================================================================
// Scenario 2: Coral Reefs Depth-Bleaching Sensitivity — 5 assertions
// ============================================================================

async function runScenario2CoralReefs(
  ctx: ScenarioContext,
  workRoot: string,
  pythonCommand: string,
  previewDir?: string,
): Promise<void> {
  const runOpts = { pythonCommand };

  // Part A: Fragile 5-ecoregion fixture
  const fragileDir = path.join(workRoot, "scenario-2-coral-fragile");
  await rm(fragileDir, { recursive: true, force: true });
  await createProjectFolder(fragileDir, {
    id: "coral-reefs-sensitivity",
    title: "Coral Reef Depth-Refuge Bleaching Sensitivity (Miniature 5-Ecoregion Synthetic Fixture)",
    question: "Does shallow-vs-deep coral bleaching difference hold across ecoregions under depth-cutoff and leave-one-site-out checks?",
    scopeNotes:
      "Miniature 5-ecoregion synthetic paired fixture (all 5 baseline-significant, 1 surviving) for fast deterministic testing of cutoff sweep {10, 11, 12} m + leave-one-site-out; distinct from the real 31-ecoregion Reef-surveys.csv run (3 baseline-significant, 1 surviving).",
    requireBreakItForReplication: true,
    createdAt: FIXED_TIMESTAMP,
  });

  const fragileCsv = buildCoralReefFixtureCsv("fragile");
  const fragileCsvPath = path.join(fragileDir, "sources", "reef-fragile.csv");
  await writeFile(fragileCsvPath, fragileCsv, "utf8");
  const fragileUnit = await extractCsvDataUnit(fragileCsvPath, {
    unitKind: "global",
    unitColumn: "Sample_ID",
    cohortIds: ["reef-fixture-fragile"],
  });

  const chkBaseline = makeDataCheck({
    id: "chk-reef-baseline",
    title: "Baseline shallow (<10 m) vs deep (>=10 m) bleaching by ecoregion",
    role: "primary",
    declaredInputs: ["reef-fragile.csv"],
    dataUnit: fragileUnit,
  });

  const reefClaim: Claim = {
    id: "clm-reef-depth",
    text: "Across all {{chk-reef-baseline:baseline_significant_count:.0f}} of {{chk-reef-baseline:total_ecoregions:.0f}} surveyed ecoregions, shallow reefs (<10 m) bleach more severely than deep reefs (mean regional difference +{{chk-reef-baseline:mean_regional_diff:.2f}} percentage points).",
    evidence: [{ checkId: chkBaseline.id, role: "primary" }],
    authoredBy: { actor: "scientist" },
    createdAt: FIXED_TIMESTAMP,
    updatedAt: FIXED_TIMESTAMP,
  };

  let project = await readProject(fragileDir);
  project = { ...project, claims: [reefClaim], checks: { [chkBaseline.id]: chkBaseline } };
  await writeProject(fragileDir, project);
  await writeCheckFiles(fragileDir, chkBaseline, {
    script: CORAL_REEF_BASELINE_SCRIPT,
    params: {
      input_csv: "sources/reef-fragile.csv",
      threshold_column: "Depth_m",
      value_column: "Percent_Bleaching",
      subgroup_column: "Ecoregion_Name",
      baseline_cutoff: 10,
    },
  });

  const baselineRun = await runDataCheck(fragileDir, chkBaseline.id, runOpts);
  const claimBeforeBreakIt = getEvaluatedClaim(baselineRun.evaluated, reefClaim.id);

  // Independent TS oracle for all 5 baseline regional effects + cutoff sweep {10, 11, 12} m + leave-one-site-out
  const fragileRows = parseSimpleCsv(fragileCsv).map((r) => ({
    eco: r.Ecoregion_Name!,
    site: r.Site_ID!,
    depth: Number(r.Depth_m),
    bleach: Number(r.Percent_Bleaching),
  }));
  const oracleByEco = new Map<string, typeof fragileRows>();
  for (const row of fragileRows) {
    const list = oracleByEco.get(row.eco);
    if (list) list.push(row);
    else oracleByEco.set(row.eco, [row]);
  }

  const pyTableRows = baselineRun.check.result?.table?.rows ?? [];
  let allBaselineMatch = pyTableRows.length === 5;
  const oracleSurvivors: string[] = [];
  const oracleFailed: string[] = [];
  const cutoffs = [10, 11, 12];

  for (const eco of [...REEF_ECOREGIONS].sort()) {
    const ecoRows = oracleByEco.get(eco) ?? [];
    const shallow10 = ecoRows.filter((r) => r.depth < 10).map((r) => r.bleach);
    const deep10 = ecoRows.filter((r) => r.depth >= 10).map((r) => r.bleach);
    const baseCi = tsWelchDiffCi95(shallow10, deep10);
    const pyRow = pyTableRows.find((r) => r.ecoregion === eco);
    if (!pyRow || !approxEqual(pyRow.baseline_diff, baseCi.diff) || pyRow.significant !== (baseCi.excludesZero && baseCi.diff > 0)) {
      allBaselineMatch = false;
    }

    const sites = Array.from(new Set(ecoRows.map((r) => r.site))).sort();
    let survivesAll = baseCi.excludesZero && baseCi.diff > 0;
    for (const c of cutoffs) {
      const ci = tsWelchDiffCi95(
        ecoRows.filter((r) => r.depth < c).map((r) => r.bleach),
        ecoRows.filter((r) => r.depth >= c).map((r) => r.bleach),
      );
      if (!(ci.excludesZero && ci.diff > 0)) survivesAll = false;
      for (const site of sites) {
        const sub = ecoRows.filter((r) => r.site !== site);
        const sci = tsWelchDiffCi95(
          sub.filter((r) => r.depth < c).map((r) => r.bleach),
          sub.filter((r) => r.depth >= c).map((r) => r.bleach),
        );
        if (!(sci.excludesZero && sci.diff > 0)) survivesAll = false;
      }
    }
    if (survivesAll) oracleSurvivors.push(eco);
    else oracleFailed.push(eco);
  }

  const a1Pass =
    allBaselineMatch &&
    baselineRun.check.result?.metrics.baseline_significant_count === 5 &&
    claimBeforeBreakIt.primaryStatus === "observed" &&
    claimBeforeBreakIt.predicates.F === false;
  recordAssertion(
    ctx,
    "reef-1-baseline-oracle",
    "Independent TS oracle matches all 5 baseline ecoregion effects within 1e-4; initial status is observed",
    a1Pass,
    `allBaselineMatch=${String(allBaselineMatch)}, sigCount=${String(baselineRun.check.result?.metrics.baseline_significant_count)}, status=${claimBeforeBreakIt.primaryStatus}`,
  );

  // Attach Break-It cutoff sweep via appendAgentCheck (zero user prompt) and execute
  const chkBreakIt = makeDataCheck({
    id: "chk-reef-cutoff-sweep",
    title: "Break-It cutoff sweep {10, 11, 12} m + leave-one-site-out",
    role: "break-it",
    declaredInputs: ["reef-fragile.csv"],
    dataUnit: fragileUnit,
    actor: "agent",
  });
  let afterAttach = appendAgentCheck(
    baselineRun.project,
    chkBreakIt,
    [{ claimId: reefClaim.id, role: "break-it" }],
    FIXED_TIMESTAMP,
  );
  afterAttach = proposeChange(
    afterAttach,
    {
      id: "chg-reef-narrow-antilles",
      kind: "reword-claim",
      claimId: reefClaim.id,
      proposedText:
        "Only {{chk-reef-cutoff-sweep:surviving_all_count:.0f}} of {{chk-reef-cutoff-sweep:baseline_significant_count:.0f}} baseline-significant ecoregions (Antilles-Refuge) retains a shallow-vs-deep bleaching difference across {10, 11, 12} m cutoffs and leave-one-site-out checks.",
      reason: "Four of five ecoregions fail cutoff sensitivity or leave-one-site-out.",
      agentProgram: "break-it-agent",
    },
    "agent",
    FIXED_TIMESTAMP,
  );
  await writeProject(fragileDir, afterAttach);
  await writeCheckFiles(fragileDir, chkBreakIt, {
    script: createCutoffSweepScript(),
    params: {
      ...buildCutoffSweepParams({
        input_csv: "sources/reef-fragile.csv",
        threshold_column: "Depth_m",
        value_column: "Percent_Bleaching",
        cutoffs: [10, 11, 12],
        baseline_cutoff: 10,
        low_operator: "lt",
        expected_sign: "positive",
        subgroup_column: "Ecoregion_Name",
        omit_group_column: "Site_ID",
      }),
    },
  });

  const breakItRun = await runDataCheck(fragileDir, chkBreakIt.id, runOpts);
  const pySurviving = ((breakItRun.check.result?.details?.surviving_groups as string[] | undefined) ?? []).slice().sort();
  const pyFailed = ((breakItRun.check.result?.details?.failed_groups as string[] | undefined) ?? []).slice().sort();
  const expectedSurviving = ["Antilles-Refuge"];
  const expectedFailed = ["Caribbean-Margin", "Coral-Triangle-Leverage", "Mascarene-Outlier", "Red-Sea-Boundary"];

  const a2Pass =
    breakItRun.check.verdict === "fragile" &&
    breakItRun.check.result?.metrics.baseline_significant_count === 5 &&
    breakItRun.check.result?.metrics.surviving_all_count === 1 &&
    JSON.stringify(pySurviving) === JSON.stringify(expectedSurviving) &&
    JSON.stringify(pyFailed) === JSON.stringify(expectedFailed) &&
    JSON.stringify(oracleSurvivors) === JSON.stringify(expectedSurviving) &&
    JSON.stringify(oracleFailed) === JSON.stringify(expectedFailed);
  recordAssertion(
    ctx,
    "reef-2-cutoff-sweep-exact-survival",
    "Cutoff sweep + leave-one-site-out identifies exact 1 surviving and 4 failing ecoregions (matches TS oracle)",
    a2Pass,
    `pySurviving=${JSON.stringify(pySurviving)}, pyFailed=${JSON.stringify(pyFailed)}, oracleSurviving=${JSON.stringify(oracleSurvivors)}`,
  );

  const claimAfterBreakIt = getEvaluatedClaim(breakItRun.evaluated, reefClaim.id);
  const a3Pass =
    claimBeforeBreakIt.primaryStatus === "observed" &&
    claimAfterBreakIt.primaryStatus === "fragile" &&
    claimAfterBreakIt.predicates.F === true &&
    claimAfterBreakIt.claim.text === reefClaim.text;
  recordAssertion(
    ctx,
    "reef-3-auto-downgrade-fragile",
    "Break-It automatically downgrades claim observed -> fragile with zero user prompt and unchanged accepted prose",
    a3Pass,
    `before=${claimBeforeBreakIt.primaryStatus}, after=${claimAfterBreakIt.primaryStatus}, F=${String(claimAfterBreakIt.predicates.F)}`,
  );

  // Export reproducible bundle and run python3 run_all.py
  const exportDir = path.join(workRoot, "scenario-2-coral-export");
  await rm(exportDir, { recursive: true, force: true });
  await exportReproducibleBundle(fragileDir, exportDir);
  const runAll = await executeRunAll(exportDir, pythonCommand);
  const a4Pass = runAll.exitCode === 0 && runAll.parsedOk === true;
  recordAssertion(
    ctx,
    "reef-4-export-reproducible",
    "Exported Coral Reefs bundle reproduces cleanly via python3 run_all.py",
    a4Pass,
    `exitCode=${runAll.exitCode}, ok=${String(runAll.parsedOk)}`,
  );

  if (previewDir) {
    ctx.previewHtmlPath = await writePreviewHtml(
      fragileDir,
      breakItRun.evaluated,
      path.join(previewDir, "coral-reefs-draft.html"),
    );
  }

  // Part B: Paired negative control fixture (all 5 ecoregions genuinely stable)
  const stableDir = path.join(workRoot, "scenario-2-coral-stable");
  await rm(stableDir, { recursive: true, force: true });
  await createProjectFolder(stableDir, {
    id: "coral-reefs-stable-control",
    title: "Coral Reef Depth-Refuge Stable Control (Miniature 5-Ecoregion Synthetic Fixture)",
    question: "Does a genuinely stable miniature 5-ecoregion synthetic fixture remain non-fragile under cutoff sweep + leave-one-site-out?",
    createdAt: FIXED_TIMESTAMP,
  });

  const stableCsv = buildCoralReefFixtureCsv("stable");
  const stableCsvPath = path.join(stableDir, "sources", "reef-stable.csv");
  await writeFile(stableCsvPath, stableCsv, "utf8");
  const stableUnit = await extractCsvDataUnit(stableCsvPath, {
    unitKind: "global",
    unitColumn: "Sample_ID",
    cohortIds: ["reef-fixture-stable"],
  });

  const chkStableBase = makeDataCheck({
    id: "chk-stable-baseline",
    title: "Stable coral reef baseline",
    role: "primary",
    declaredInputs: ["reef-stable.csv"],
    dataUnit: stableUnit,
  });
  const chkStableBreakIt = makeDataCheck({
    id: "chk-stable-sweep",
    title: "Stable coral reef cutoff sweep + LOSO",
    role: "break-it",
    declaredInputs: ["reef-stable.csv"],
    dataUnit: stableUnit,
    actor: "agent",
  });
  const stableClaim: Claim = {
    id: "clm-reef-stable",
    text: "All {{chk-stable-baseline:baseline_significant_count:.0f}} ecoregions exhibit consistent shallow-vs-deep bleaching differences.",
    evidence: [
      { checkId: chkStableBase.id, role: "primary" },
      { checkId: chkStableBreakIt.id, role: "break-it" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: FIXED_TIMESTAMP,
    updatedAt: FIXED_TIMESTAMP,
  };

  let stableProj = await readProject(stableDir);
  stableProj = {
    ...stableProj,
    claims: [stableClaim],
    checks: { [chkStableBase.id]: chkStableBase, [chkStableBreakIt.id]: chkStableBreakIt },
  };
  await writeProject(stableDir, stableProj);
  await Promise.all([
    writeCheckFiles(stableDir, chkStableBase, {
      script: CORAL_REEF_BASELINE_SCRIPT,
      params: {
        input_csv: "sources/reef-stable.csv",
        threshold_column: "Depth_m",
        value_column: "Percent_Bleaching",
        subgroup_column: "Ecoregion_Name",
        baseline_cutoff: 10,
      },
    }),
    writeCheckFiles(stableDir, chkStableBreakIt, {
      script: createCutoffSweepScript(),
      params: {
        ...buildCutoffSweepParams({
          input_csv: "sources/reef-stable.csv",
          threshold_column: "Depth_m",
          value_column: "Percent_Bleaching",
          cutoffs: [10, 11, 12],
          baseline_cutoff: 10,
          low_operator: "lt",
          expected_sign: "positive",
          subgroup_column: "Ecoregion_Name",
          omit_group_column: "Site_ID",
        }),
      },
    }),
  ]);

  await runDataCheck(stableDir, chkStableBase.id, runOpts);
  const stableSweepRun = await runDataCheck(stableDir, chkStableBreakIt.id, runOpts);
  const stableClaimEval = getEvaluatedClaim(stableSweepRun.evaluated, stableClaim.id);
  const a5Pass =
    stableSweepRun.check.verdict === "supports" &&
    stableSweepRun.check.result?.metrics.surviving_all_count === 5 &&
    stableClaimEval.predicates.F === false &&
    stableClaimEval.primaryStatus === "observed";
  recordAssertion(
    ctx,
    "reef-5-paired-stable-control",
    "Paired stable 5-ecoregion control passes all cutoff + LOSO variants (supports, F=false, non-fragile)",
    a5Pass,
    `verdict=${stableSweepRun.check.verdict}, surviving=${String(stableSweepRun.check.result?.metrics.surviving_all_count)}, F=${String(stableClaimEval.predicates.F)}, status=${stableClaimEval.primaryStatus}`,
  );
}

// ============================================================================
// Scenario 3: Shared Cohort & Independent Measured-Data Replication — 3 assertions
// ============================================================================

async function runScenario3SharedCohort(
  ctx: ScenarioContext,
  workRoot: string,
  pythonCommand: string,
): Promise<void> {
  const projectDir = path.join(workRoot, "scenario-3-shared-cohort");
  await rm(projectDir, { recursive: true, force: true });
  await createProjectFolder(projectDir, {
    id: "shared-cohort-trap",
    title: "Shared Cohort vs Independent Measured-Data Replication",
    question:
      "Does the evaluator block shared-cohort, passage-only, and unconfirmed replication while awarding Replicated to scientist-confirmed independent measured datasets?",
    requireBreakItForReplication: true,
    createdAt: FIXED_TIMESTAMP,
  });

  const p1Path = path.join(projectDir, "sources", "paper-ukb-a.txt");
  const p2Path = path.join(projectDir, "sources", "paper-ukb-b.txt");
  const p3Path = path.join(projectDir, "sources", "paper-finngen.txt");
  const ukbCsvPath = path.join(projectDir, "sources", "cohort-ukb.csv");
  const finngenCsvPath = path.join(projectDir, "sources", "cohort-finngen.csv");
  const unconfirmedCsvPath = path.join(projectDir, "sources", "cohort-unconfirmed.csv");

  const buildBiobankCsv = (prefix: string, offset: number): string => {
    const rows = ["Sample_ID,arm,biomarker"];
    for (let i = 1; i <= 6; i += 1) {
      rows.push(`${prefix}-C${i},control,${(10.0 + offset + (i % 3) * 0.2).toFixed(2)}`);
      rows.push(`${prefix}-T${i},treated,${(16.5 + offset + (i % 3) * 0.2).toFixed(2)}`);
    }
    return `${rows.join("\n")}\n`;
  };

  await Promise.all([
    writeFile(p1Path, "UK Biobank 2024 analysis A: treatment elevates biomarker levels compared with control.\n", "utf8"),
    writeFile(p2Path, "UK Biobank 2024 follow-up B: confirms treatment-vs-control biomarker elevation in the same cohort.\n", "utf8"),
    writeFile(p3Path, "FinnGen 2024 independent biobank: replicates treatment-vs-control biomarker elevation.\n", "utf8"),
    writeFile(ukbCsvPath, buildBiobankCsv("UKB", 0), "utf8"),
    writeFile(finngenCsvPath, buildBiobankCsv("FG", 0.5), "utf8"),
    writeFile(unconfirmedCsvPath, buildBiobankCsv("UNC", 1.0), "utf8"),
  ]);

  const [h1, h2, h3, ukbHash, finngenHash, ukbUnit, finngenUnit, unconfirmedUnit] = await Promise.all([
    sha256File(p1Path),
    sha256File(p2Path),
    sha256File(p3Path),
    sha256File(ukbCsvPath),
    sha256File(finngenCsvPath),
    extractCsvDataUnit(ukbCsvPath, { unitKind: "global", unitColumn: "Sample_ID", cohortIds: ["ukb-2024"] }),
    extractCsvDataUnit(finngenCsvPath, { unitKind: "global", unitColumn: "Sample_ID", cohortIds: ["finngen-2024"] }),
    extractCsvDataUnit(unconfirmedCsvPath, { unitKind: "global", unitColumn: "Sample_ID", cohortIds: ["unconfirmed-2024"] }),
  ]);

  const confirmedSamplingRecords: Record<string, SourceSamplingRecord> = {
    "cohort-ukb.csv": {
      sourceFile: "cohort-ukb.csv",
      sourceHash: ukbHash,
      sampledPopulation: "UK Biobank 2024 adult cohort",
      sampleIdSystem: "participant_id",
      sampleIdColumn: "Sample_ID",
      cohortId: "ukb-2024",
      confirmedBy: "scientist",
      confirmedAt: FIXED_TIMESTAMP,
    },
    "cohort-finngen.csv": {
      sourceFile: "cohort-finngen.csv",
      sourceHash: finngenHash,
      sampledPopulation: "FinnGen 2024 adult biobank cohort",
      sampleIdSystem: "participant_id",
      sampleIdColumn: "Sample_ID",
      cohortId: "finngen-2024",
      confirmedBy: "scientist",
      confirmedAt: FIXED_TIMESTAMP,
    },
  };

  const chkUkbA = makePassageCheck({
    id: "chk-ukb-a",
    title: "UKB 2024 primary report",
    role: "primary",
    sourceFile: "paper-ukb-a.txt",
    sourceHash: h1,
    page: 1,
    quote: "Treatment elevates biomarker levels compared with control in UKB 2024.",
    cohortIds: ["ukb-2024"],
  });
  const chkUkbB = makePassageCheck({
    id: "chk-ukb-b",
    title: "UKB 2024 secondary report",
    role: "replication",
    sourceFile: "paper-ukb-b.txt",
    sourceHash: h2,
    page: 2,
    quote: "Re-analysis of UKB 2024 observes treatment-vs-control biomarker elevation.",
    cohortIds: ["ukb-2024"],
  });
  const chkFinngenPassage = makePassageCheck({
    id: "chk-finngen",
    title: "FinnGen 2024 independent cohort report",
    role: "replication",
    sourceFile: "paper-finngen.txt",
    sourceHash: h3,
    page: 3,
    quote: "FinnGen 2024 independently replicates treatment-vs-control biomarker elevation.",
    cohortIds: ["finngen-2024"],
  });
  const chkUkbData: Check = {
    ...makeDataCheck({
      id: "chk-ukb-data",
      title: "UKB 2024 measured biomarker cohort",
      role: "primary",
      declaredInputs: ["cohort-ukb.csv"],
      dataUnit: ukbUnit,
    }),
    design: {
      input_csv: "cohort-ukb.csv",
      value_column: "biomarker",
      unit_column: "Sample_ID",
      claimAssertion: "effect",
      comparison: { kind: "two-group", condition_column: "arm", group_a: "treated", group_b: "control" },
    },
  };
  const chkFinngenData: Check = {
    ...makeDataCheck({
      id: "chk-finngen-data",
      title: "FinnGen 2024 measured biomarker cohort",
      role: "replication",
      declaredInputs: ["cohort-finngen.csv"],
      dataUnit: finngenUnit,
    }),
    design: {
      input_csv: "cohort-finngen.csv",
      value_column: "biomarker",
      unit_column: "Sample_ID",
      claimAssertion: "effect",
      comparison: { kind: "two-group", condition_column: "arm", group_a: "treated", group_b: "control" },
    },
  };
  const chkUnconfirmedData: Check = {
    ...makeDataCheck({
      id: "chk-unconfirmed-data",
      title: "Unconfirmed cohort measured biomarker table",
      role: "replication",
      declaredInputs: ["cohort-unconfirmed.csv"],
      dataUnit: unconfirmedUnit,
    }),
    design: {
      input_csv: "cohort-unconfirmed.csv",
      value_column: "biomarker",
      unit_column: "Sample_ID",
      claimAssertion: "effect",
      comparison: { kind: "two-group", condition_column: "arm", group_a: "treated", group_b: "control" },
    },
  };
  const chkBreakIt: Check = {
    ...makeDataCheck({
      id: "chk-cohort-breakit",
      title: "Break-It label permutation on UKB primary cohort",
      role: "break-it",
      declaredInputs: ["cohort-ukb.csv"],
      dataUnit: ukbUnit,
    }),
    targetCheckId: chkUkbData.id,
    builtInBreakItKind: "label-permutation",
  };
  const chkUnrelatedBreakIt: Check = {
    ...makeDataCheck({
      id: "chk-unrelated-breakit",
      title: "Break-It label permutation targeting another finding's unconfirmed check",
      role: "break-it",
      declaredInputs: ["cohort-unconfirmed.csv"],
      dataUnit: unconfirmedUnit,
    }),
    targetCheckId: chkUnconfirmedData.id,
    builtInBreakItKind: "label-permutation",
  };

  const sharedClaim: Claim = {
    id: "clm-shared",
    text: "Treatment elevates biomarker levels compared with control (shared UKB cohort pair).",
    evidence: [
      { checkId: chkUkbA.id, role: "primary" },
      { checkId: chkUkbB.id, role: "replication" },
      { checkId: chkBreakIt.id, role: "break-it" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: FIXED_TIMESTAMP,
    updatedAt: FIXED_TIMESTAMP,
  };
  const passageOnlyClaim: Claim = {
    id: "clm-passage-only",
    text: "Treatment elevates biomarker levels compared with control (two paper passages only).",
    evidence: [
      { checkId: chkUkbA.id, role: "primary" },
      { checkId: chkFinngenPassage.id, role: "replication" },
      { checkId: chkBreakIt.id, role: "break-it" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: FIXED_TIMESTAMP,
    updatedAt: FIXED_TIMESTAMP,
  };
  const unconfirmedDataClaim: Claim = {
    id: "clm-unconfirmed-data",
    text: "Treatment elevates biomarker levels compared with control (second cohort lacks scientist-confirmed sampling record).",
    evidence: [
      { checkId: chkUkbData.id, role: "primary" },
      { checkId: chkUnconfirmedData.id, role: "replication" },
      { checkId: chkBreakIt.id, role: "break-it" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: FIXED_TIMESTAMP,
    updatedAt: FIXED_TIMESTAMP,
  };
  const replicatedDataClaim: Claim = {
    id: "clm-replicated-data",
    text: "Treatment elevates biomarker levels compared with control across scientist-confirmed independent UKB and FinnGen datasets.",
    evidence: [
      { checkId: chkUkbData.id, role: "primary" },
      { checkId: chkFinngenData.id, role: "replication" },
      { checkId: chkBreakIt.id, role: "break-it" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: FIXED_TIMESTAMP,
    updatedAt: FIXED_TIMESTAMP,
  };
  const unrelatedTargetClaim: Claim = {
    id: "clm-unrelated-target",
    text: "Treatment elevates biomarker levels compared with control (stress test targets another finding's check).",
    evidence: [
      { checkId: chkUkbData.id, role: "primary" },
      { checkId: chkFinngenData.id, role: "replication" },
      { checkId: chkUnrelatedBreakIt.id, role: "break-it" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: FIXED_TIMESTAMP,
    updatedAt: FIXED_TIMESTAMP,
  };

  let project = await readProject(projectDir);
  project = {
    ...project,
    sourceSamplingRecords: confirmedSamplingRecords,
    claims: [sharedClaim, passageOnlyClaim, unconfirmedDataClaim, replicatedDataClaim, unrelatedTargetClaim],
    checks: {
      [chkUkbA.id]: chkUkbA,
      [chkUkbB.id]: chkUkbB,
      [chkFinngenPassage.id]: chkFinngenPassage,
      [chkUkbData.id]: chkUkbData,
      [chkFinngenData.id]: chkFinngenData,
      [chkUnconfirmedData.id]: chkUnconfirmedData,
      [chkBreakIt.id]: chkBreakIt,
      [chkUnrelatedBreakIt.id]: chkUnrelatedBreakIt,
    },
  };
  await writeProject(projectDir, project);
  await Promise.all([
    writeCheckFiles(projectDir, chkUkbData, {
      script: SIMPLE_BASELINE_EFFECT_SCRIPT,
      params: { input_csv: "sources/cohort-ukb.csv", mode: "condition", condition_column: "arm", value_column: "biomarker", group_a: "treated", group_b: "control" },
    }),
    writeCheckFiles(projectDir, chkFinngenData, {
      script: SIMPLE_BASELINE_EFFECT_SCRIPT,
      params: { input_csv: "sources/cohort-finngen.csv", mode: "condition", condition_column: "arm", value_column: "biomarker", group_a: "treated", group_b: "control" },
    }),
    writeCheckFiles(projectDir, chkUnconfirmedData, {
      script: SIMPLE_BASELINE_EFFECT_SCRIPT,
      params: { input_csv: "sources/cohort-unconfirmed.csv", mode: "condition", condition_column: "arm", value_column: "biomarker", group_a: "treated", group_b: "control" },
    }),
    writeCheckFiles(projectDir, chkBreakIt, {
      script: createLabelPermutationScript(),
      params: {
        ...buildLabelPermutationParams({
          input_csv: "sources/cohort-ukb.csv",
          condition_column: "arm",
          value_column: "biomarker",
          group_a: "treated",
          group_b: "control",
          claim_assertion: "effect",
          n_permutations: 200,
          seed: 42,
        }),
      },
    }),
    writeCheckFiles(projectDir, chkUnrelatedBreakIt, {
      script: createLabelPermutationScript(),
      params: {
        ...buildLabelPermutationParams({
          input_csv: "sources/cohort-unconfirmed.csv",
          condition_column: "arm",
          value_column: "biomarker",
          group_a: "treated",
          group_b: "control",
          claim_assertion: "effect",
          n_permutations: 200,
          seed: 42,
        }),
      },
    }),
  ]);

  const runOpts = { pythonCommand };
  await runDataCheck(projectDir, chkUkbData.id, runOpts);
  await runDataCheck(projectDir, chkFinngenData.id, runOpts);
  await runDataCheck(projectDir, chkUnconfirmedData.id, runOpts);
  await runDataCheck(projectDir, chkBreakIt.id, runOpts);
  const runRes = await runDataCheck(projectDir, chkUnrelatedBreakIt.id, runOpts);

  const sharedRel = classifyDataRelation(chkUkbA.dataUnit, chkUkbB.dataUnit);
  const unconfirmedRel = classifyDataRelation(
    runRes.project.checks[chkUkbData.id]!.dataUnit,
    runRes.project.checks[chkUnconfirmedData.id]!.dataUnit,
    undefined,
    undefined,
    { sourceSamplingRecords: confirmedSamplingRecords },
  );
  const confirmedRel = classifyDataRelation(
    runRes.project.checks[chkUkbData.id]!.dataUnit,
    runRes.project.checks[chkFinngenData.id]!.dataUnit,
    undefined,
    undefined,
    { sourceSamplingRecords: confirmedSamplingRecords },
  );
  const evalShared = getEvaluatedClaim(runRes.evaluated, sharedClaim.id);
  const evalPassageOnly = getEvaluatedClaim(runRes.evaluated, passageOnlyClaim.id);
  const evalUnconfirmed = getEvaluatedClaim(runRes.evaluated, unconfirmedDataClaim.id);
  const evalReplicated = getEvaluatedClaim(runRes.evaluated, replicatedDataClaim.id);
  const evalUnrelatedTarget = getEvaluatedClaim(runRes.evaluated, unrelatedTargetClaim.id);

  recordAssertion(
    ctx,
    "cohort-1-shared-blocked",
    "Two passage checks sharing cohortIds=['ukb-2024'] classify as overlapping with K=1 (not replicated)",
    sharedRel.relation === "overlapping" && evalShared.predicates.K === 1 && evalShared.primaryStatus !== "replicated",
    `relation=${sharedRel.relation}, K=${evalShared.predicates.K}, status=${evalShared.primaryStatus}`,
  );

  recordAssertion(
    ctx,
    "cohort-2-passage-and-unconfirmed-blocked",
    "Passage-only cohorts and unconfirmed second data cohort stay non-replicated (measuredDataK<2)",
    evalPassageOnly.measuredDataK === 0 &&
      evalPassageOnly.primaryStatus === "observed" &&
      unconfirmedRel.relation === "unknown" &&
      evalUnconfirmed.measuredDataK === 1 &&
      evalUnconfirmed.primaryStatus === "observed",
    `passageStatus=${evalPassageOnly.primaryStatus}, passageMeasuredK=${String(evalPassageOnly.measuredDataK)}, unconfirmedRel=${unconfirmedRel.relation}, unconfirmedStatus=${evalUnconfirmed.primaryStatus}, unconfirmedMeasuredK=${String(evalUnconfirmed.measuredDataK)}`,
  );

  recordAssertion(
    ctx,
    "cohort-3-confirmed-measured-replicated",
    "Two scientist-confirmed independent measured datasets (UKB + FinnGen) with non-overlapping sample IDs + passing Break-It targeting UKB primary reach measuredDataK=2, R=true, replicated",
    confirmedRel.relation === "disjoint" &&
      evalReplicated.measuredDataK === 2 &&
      evalReplicated.predicates.K === 2 &&
      evalReplicated.predicates.R === true &&
      evalReplicated.primaryStatus === "replicated",
    `relation=${confirmedRel.relation}, measuredDataK=${String(evalReplicated.measuredDataK)}, K=${evalReplicated.predicates.K}, R=${String(evalReplicated.predicates.R)}, status=${evalReplicated.primaryStatus}`,
  );

  recordAssertion(
    ctx,
    "cohort-4-unrelated-breakit-blocked",
    "Passing Break-It check targeting another finding's primary check cannot confer Replicated (R=false, observed)",
    evalUnrelatedTarget.measuredDataK === 2 &&
      evalUnrelatedTarget.predicates.R === false &&
      evalUnrelatedTarget.primaryStatus === "observed" &&
      evalUnrelatedTarget.staleReasons.some((r) => r.includes("not active on this finding")),
    `measuredDataK=${String(evalUnrelatedTarget.measuredDataK)}, R=${String(evalUnrelatedTarget.predicates.R)}, status=${evalUnrelatedTarget.primaryStatus}, staleReasons=${JSON.stringify(evalUnrelatedTarget.staleReasons)}`,
  );
}

// ============================================================================
// Scenario 4: Duplicate-Sample Pseudoreplication Trap — 2 assertions
// ============================================================================

async function runScenario4DuplicateSample(
  ctx: ScenarioContext,
  workRoot: string,
  pythonCommand: string,
): Promise<void> {
  const projectDir = path.join(workRoot, "scenario-4-duplicate-sample");
  await rm(projectDir, { recursive: true, force: true });
  await createProjectFolder(projectDir, {
    id: "duplicate-sample-trap",
    title: "Duplicate-Sample Pseudoreplication Trap",
    question: "Does Break-It duplicate-rows detection catch duplicated Sample_IDs without flagging clean tables?",
    createdAt: FIXED_TIMESTAMP,
  });

  const dupCsv = buildDuplicateTrapCsv(true);
  const cleanCsv = buildDuplicateTrapCsv(false);
  const dupPath = path.join(projectDir, "sources", "duplicated-samples.csv");
  const cleanPath = path.join(projectDir, "sources", "clean-samples.csv");
  await Promise.all([writeFile(dupPath, dupCsv, "utf8"), writeFile(cleanPath, cleanCsv, "utf8")]);

  const [dupUnit, cleanUnit] = await Promise.all([
    extractCsvDataUnit(dupPath, { unitKind: "global", unitColumn: "Sample_ID", cohortIds: ["dup-cohort"] }),
    extractCsvDataUnit(cleanPath, { unitKind: "global", unitColumn: "Sample_ID", cohortIds: ["clean-cohort"] }),
  ]);

  const chkDupBase = makeDataCheck({
    id: "chk-dup-base",
    title: "Baseline effect on duplicated table",
    role: "primary",
    declaredInputs: ["duplicated-samples.csv"],
    dataUnit: dupUnit,
  });
  const chkDupBreak = makeDataCheck({
    id: "chk-dup-breakit",
    title: "Break-It duplicate-rows audit (duplicated table)",
    role: "break-it",
    declaredInputs: ["duplicated-samples.csv"],
    dataUnit: dupUnit,
    actor: "agent",
  });
  const chkCleanBase = makeDataCheck({
    id: "chk-clean-base",
    title: "Baseline effect on clean table",
    role: "primary",
    declaredInputs: ["clean-samples.csv"],
    dataUnit: cleanUnit,
  });
  const chkCleanBreak = makeDataCheck({
    id: "chk-clean-breakit",
    title: "Break-It duplicate-rows audit (clean table)",
    role: "break-it",
    declaredInputs: ["clean-samples.csv"],
    dataUnit: cleanUnit,
    actor: "agent",
  });

  const dupClaim: Claim = {
    id: "clm-dup",
    text: "Treated arm increases response by {{chk-dup-base:effect_diff:.2f}} units.",
    evidence: [
      { checkId: chkDupBase.id, role: "primary" },
      { checkId: chkDupBreak.id, role: "break-it" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: FIXED_TIMESTAMP,
    updatedAt: FIXED_TIMESTAMP,
  };
  const cleanClaim: Claim = {
    id: "clm-clean",
    text: "Treated arm increases response by {{chk-clean-base:effect_diff:.2f}} units (clean samples).",
    evidence: [
      { checkId: chkCleanBase.id, role: "primary" },
      { checkId: chkCleanBreak.id, role: "break-it" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: FIXED_TIMESTAMP,
    updatedAt: FIXED_TIMESTAMP,
  };

  let project = await readProject(projectDir);
  project = {
    ...project,
    claims: [dupClaim, cleanClaim],
    checks: {
      [chkDupBase.id]: chkDupBase,
      [chkDupBreak.id]: chkDupBreak,
      [chkCleanBase.id]: chkCleanBase,
      [chkCleanBreak.id]: chkCleanBreak,
    },
  };
  await writeProject(projectDir, project);

  await Promise.all([
    writeCheckFiles(projectDir, chkDupBase, {
      script: SIMPLE_BASELINE_EFFECT_SCRIPT,
      params: { input_csv: "sources/duplicated-samples.csv", mode: "condition", condition_column: "arm", value_column: "response", group_a: "treated", group_b: "control" },
    }),
    writeCheckFiles(projectDir, chkDupBreak, {
      script: createDuplicateRowsScript(),
      params: {
        ...buildDuplicateRowsParams({
          input_csv: "sources/duplicated-samples.csv",
          id_column: "Sample_ID",
          value_columns: ["response"],
          max_duplicate_fraction: 0,
        }),
      },
    }),
    writeCheckFiles(projectDir, chkCleanBase, {
      script: SIMPLE_BASELINE_EFFECT_SCRIPT,
      params: { input_csv: "sources/clean-samples.csv", mode: "condition", condition_column: "arm", value_column: "response", group_a: "treated", group_b: "control" },
    }),
    writeCheckFiles(projectDir, chkCleanBreak, {
      script: createDuplicateRowsScript(),
      params: {
        ...buildDuplicateRowsParams({
          input_csv: "sources/clean-samples.csv",
          id_column: "Sample_ID",
          value_columns: ["response"],
          max_duplicate_fraction: 0,
        }),
      },
    }),
  ]);

  const runOpts = { pythonCommand };
  await runDataCheck(projectDir, chkDupBase.id, runOpts);
  const dupBreakRun = await runDataCheck(projectDir, chkDupBreak.id, runOpts);
  await runDataCheck(projectDir, chkCleanBase.id, runOpts);
  const cleanBreakRun = await runDataCheck(projectDir, chkCleanBreak.id, runOpts);

  const dupRows = parseSimpleCsv(dupCsv);
  const dupUnique = new Set(dupRows.map((r) => r.Sample_ID)).size;
  const dupMetrics = dupBreakRun.check.result?.metrics ?? {};
  const evalDup = getEvaluatedClaim(cleanBreakRun.evaluated, dupClaim.id);

  recordAssertion(
    ctx,
    "dup-1-pseudoreplication-caught",
    "Duplicate Sample_IDs trigger raw_row_count > unique_id_count, verdict=fragile, and claim downgrade to fragile",
    dupMetrics.raw_row_count === dupRows.length &&
      dupMetrics.unique_id_count === dupUnique &&
      Number(dupMetrics.raw_row_count) > Number(dupMetrics.unique_id_count) &&
      dupBreakRun.check.verdict === "fragile" &&
      evalDup.primaryStatus === "fragile" &&
      evalDup.predicates.F === true,
    `raw=${String(dupMetrics.raw_row_count)}, unique=${String(dupMetrics.unique_id_count)}, verdict=${dupBreakRun.check.verdict}, status=${evalDup.primaryStatus}`,
  );

  const cleanRows = parseSimpleCsv(cleanCsv);
  const cleanMetrics = cleanBreakRun.check.result?.metrics ?? {};
  const evalClean = getEvaluatedClaim(cleanBreakRun.evaluated, cleanClaim.id);

  recordAssertion(
    ctx,
    "dup-2-clean-control-passes",
    "Matched clean CSV with unique Sample_IDs passes (supports) and stays non-fragile",
    cleanMetrics.raw_row_count === cleanRows.length &&
      cleanMetrics.unique_id_count === cleanRows.length &&
      cleanMetrics.duplicate_id_rows === 0 &&
      cleanBreakRun.check.verdict === "supports" &&
      evalClean.primaryStatus === "observed" &&
      evalClean.predicates.F === false,
    `raw=${String(cleanMetrics.raw_row_count)}, unique=${String(cleanMetrics.unique_id_count)}, verdict=${cleanBreakRun.check.verdict}, status=${evalClean.primaryStatus}`,
  );
}

// ============================================================================
// Scenario 5: Cutoff Fragility Trap (Paired Positive + Negative) — 2 assertions
// ============================================================================

async function runScenario5CutoffFragility(
  ctx: ScenarioContext,
  workRoot: string,
  pythonCommand: string,
): Promise<void> {
  const projectDir = path.join(workRoot, "scenario-5-cutoff-fragility");
  await rm(projectDir, { recursive: true, force: true });
  await createProjectFolder(projectDir, {
    id: "cutoff-fragility-trap",
    title: "Cutoff Fragility Trap",
    question: "Does cutoff sweep catch threshold-fragile effects while passing threshold-stable controls?",
    createdAt: FIXED_TIMESTAMP,
  });

  const fragilePath = path.join(projectDir, "sources", "cutoff-fragile.csv");
  const stablePath = path.join(projectDir, "sources", "cutoff-stable.csv");
  await Promise.all([
    writeFile(fragilePath, buildCutoffTrapCsv(true), "utf8"),
    writeFile(stablePath, buildCutoffTrapCsv(false), "utf8"),
  ]);

  const [fragileUnit, stableUnit] = await Promise.all([
    extractCsvDataUnit(fragilePath, { unitKind: "global", unitColumn: "Sample_ID", cohortIds: ["cutoff-fragile"] }),
    extractCsvDataUnit(stablePath, { unitKind: "global", unitColumn: "Sample_ID", cohortIds: ["cutoff-stable"] }),
  ]);

  const chkFragBase = makeDataCheck({
    id: "chk-cut-frag-base",
    title: "Baseline cutoff=10 effect (fragile)",
    role: "primary",
    declaredInputs: ["cutoff-fragile.csv"],
    dataUnit: fragileUnit,
  });
  const chkFragBreak = makeDataCheck({
    id: "chk-cut-frag-sweep",
    title: "Break-It cutoff sweep {10, 11, 12} (fragile)",
    role: "break-it",
    declaredInputs: ["cutoff-fragile.csv"],
    dataUnit: fragileUnit,
    actor: "agent",
  });
  const chkStabBase = makeDataCheck({
    id: "chk-cut-stab-base",
    title: "Baseline cutoff=10 effect (stable)",
    role: "primary",
    declaredInputs: ["cutoff-stable.csv"],
    dataUnit: stableUnit,
  });
  const chkStabBreak = makeDataCheck({
    id: "chk-cut-stab-sweep",
    title: "Break-It cutoff sweep {10, 11, 12} (stable)",
    role: "break-it",
    declaredInputs: ["cutoff-stable.csv"],
    dataUnit: stableUnit,
    actor: "agent",
  });

  const fragClaim: Claim = {
    id: "clm-cut-fragile",
    text: "Outcome is higher below threshold 10 (+{{chk-cut-frag-base:effect_diff:.2f}}).",
    evidence: [
      { checkId: chkFragBase.id, role: "primary" },
      { checkId: chkFragBreak.id, role: "break-it" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: FIXED_TIMESTAMP,
    updatedAt: FIXED_TIMESTAMP,
  };
  const stabClaim: Claim = {
    id: "clm-cut-stable",
    text: "Outcome is higher below threshold 10 (+{{chk-cut-stab-base:effect_diff:.2f}}, stable control).",
    evidence: [
      { checkId: chkStabBase.id, role: "primary" },
      { checkId: chkStabBreak.id, role: "break-it" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: FIXED_TIMESTAMP,
    updatedAt: FIXED_TIMESTAMP,
  };

  let project = await readProject(projectDir);
  project = {
    ...project,
    claims: [fragClaim, stabClaim],
    checks: {
      [chkFragBase.id]: chkFragBase,
      [chkFragBreak.id]: chkFragBreak,
      [chkStabBase.id]: chkStabBase,
      [chkStabBreak.id]: chkStabBreak,
    },
  };
  await writeProject(projectDir, project);

  await Promise.all([
    writeCheckFiles(projectDir, chkFragBase, {
      script: SIMPLE_BASELINE_EFFECT_SCRIPT,
      params: { input_csv: "sources/cutoff-fragile.csv", mode: "cutoff", threshold_column: "threshold_x", value_column: "outcome_y", cutoff: 10 },
    }),
    writeCheckFiles(projectDir, chkFragBreak, {
      script: createCutoffSweepScript(),
      params: {
        ...buildCutoffSweepParams({
          input_csv: "sources/cutoff-fragile.csv",
          threshold_column: "threshold_x",
          value_column: "outcome_y",
          cutoffs: [10, 11, 12],
          baseline_cutoff: 10,
          expected_sign: "positive",
        }),
      },
    }),
    writeCheckFiles(projectDir, chkStabBase, {
      script: SIMPLE_BASELINE_EFFECT_SCRIPT,
      params: { input_csv: "sources/cutoff-stable.csv", mode: "cutoff", threshold_column: "threshold_x", value_column: "outcome_y", cutoff: 10 },
    }),
    writeCheckFiles(projectDir, chkStabBreak, {
      script: createCutoffSweepScript(),
      params: {
        ...buildCutoffSweepParams({
          input_csv: "sources/cutoff-stable.csv",
          threshold_column: "threshold_x",
          value_column: "outcome_y",
          cutoffs: [10, 11, 12],
          baseline_cutoff: 10,
          expected_sign: "positive",
        }),
      },
    }),
  ]);

  const runOpts = { pythonCommand };
  await runDataCheck(projectDir, chkFragBase.id, runOpts);
  const fragBreakRun = await runDataCheck(projectDir, chkFragBreak.id, runOpts);
  await runDataCheck(projectDir, chkStabBase.id, runOpts);
  const stabBreakRun = await runDataCheck(projectDir, chkStabBreak.id, runOpts);

  const evalFrag = getEvaluatedClaim(stabBreakRun.evaluated, fragClaim.id);
  const evalStab = getEvaluatedClaim(stabBreakRun.evaluated, stabClaim.id);

  recordAssertion(
    ctx,
    "cutoff-1-fragile-caught",
    "Threshold-fragile dataset produces verdict=fragile and downgrades claim to fragile",
    fragBreakRun.check.verdict === "fragile" && evalFrag.primaryStatus === "fragile" && evalFrag.predicates.F === true,
    `verdict=${fragBreakRun.check.verdict}, survival_fraction=${String(fragBreakRun.check.result?.metrics.survival_fraction)}, status=${evalFrag.primaryStatus}`,
  );

  recordAssertion(
    ctx,
    "cutoff-2-stable-control-passes",
    "Matched stable dataset produces verdict=supports and keeps claim non-fragile",
    stabBreakRun.check.verdict === "supports" &&
      stabBreakRun.check.result?.metrics.survival_fraction === 1 &&
      evalStab.primaryStatus === "observed" &&
      evalStab.predicates.F === false,
    `verdict=${stabBreakRun.check.verdict}, survival_fraction=${String(stabBreakRun.check.result?.metrics.survival_fraction)}, status=${evalStab.primaryStatus}`,
  );
}

// ============================================================================
// Scenario 6: Simpson's Paradox / Batch Subgroup Reversal — 2 assertions
// ============================================================================

async function runScenario6SimpsonsParadox(
  ctx: ScenarioContext,
  workRoot: string,
  pythonCommand: string,
): Promise<void> {
  const projectDir = path.join(workRoot, "scenario-6-simpsons-paradox");
  await rm(projectDir, { recursive: true, force: true });
  await createProjectFolder(projectDir, {
    id: "simpsons-paradox-trap",
    title: "Simpson's Paradox / Batch Subgroup Reversal Trap",
    question: "Does Break-It subgroup reversal detect a full within-batch sign flip and pass sign-consistent controls?",
    createdAt: FIXED_TIMESTAMP,
  });

  const revCsv = buildSimpsonsParadoxCsv(true);
  const okCsv = buildSimpsonsParadoxCsv(false);
  const revPath = path.join(projectDir, "sources", "simpson-reversed.csv");
  const okPath = path.join(projectDir, "sources", "simpson-consistent.csv");
  await Promise.all([writeFile(revPath, revCsv, "utf8"), writeFile(okPath, okCsv, "utf8")]);

  const [revUnit, okUnit] = await Promise.all([
    extractCsvDataUnit(revPath, { unitKind: "global", unitColumn: "Sample_ID", cohortIds: ["simpson-rev"] }),
    extractCsvDataUnit(okPath, { unitKind: "global", unitColumn: "Sample_ID", cohortIds: ["simpson-ok"] }),
  ]);

  const chkRevBase = makeDataCheck({
    id: "chk-simp-rev-base",
    title: "Pooled effect on batch-confounded data",
    role: "primary",
    declaredInputs: ["simpson-reversed.csv"],
    dataUnit: revUnit,
  });
  const chkRevBreak = makeDataCheck({
    id: "chk-simp-rev-breakit",
    title: "Break-It batch subgroup reversal audit (confounded)",
    role: "break-it",
    declaredInputs: ["simpson-reversed.csv"],
    dataUnit: revUnit,
    actor: "scientist",
    refutesClaimOnFailure: true,
  });
  const chkOkBase = makeDataCheck({
    id: "chk-simp-ok-base",
    title: "Pooled effect on unconfounded control",
    role: "primary",
    declaredInputs: ["simpson-consistent.csv"],
    dataUnit: okUnit,
  });
  const chkOkBreak = makeDataCheck({
    id: "chk-simp-ok-breakit",
    title: "Break-It batch subgroup reversal audit (consistent)",
    role: "break-it",
    declaredInputs: ["simpson-consistent.csv"],
    dataUnit: okUnit,
    actor: "agent",
  });

  const revClaim: Claim = {
    id: "clm-simp-rev",
    text: "Treated arm raises pooled score by +{{chk-simp-rev-base:effect_diff:.2f}}.",
    evidence: [
      { checkId: chkRevBase.id, role: "primary" },
      { checkId: chkRevBreak.id, role: "break-it" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: FIXED_TIMESTAMP,
    updatedAt: FIXED_TIMESTAMP,
  };
  const okClaim: Claim = {
    id: "clm-simp-ok",
    text: "Treated arm raises pooled score by +{{chk-simp-ok-base:effect_diff:.2f}} (sign-consistent control).",
    evidence: [
      { checkId: chkOkBase.id, role: "primary" },
      { checkId: chkOkBreak.id, role: "break-it" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: FIXED_TIMESTAMP,
    updatedAt: FIXED_TIMESTAMP,
  };

  let project = await readProject(projectDir);
  project = {
    ...project,
    claims: [revClaim, okClaim],
    checks: {
      [chkRevBase.id]: chkRevBase,
      [chkRevBreak.id]: chkRevBreak,
      [chkOkBase.id]: chkOkBase,
      [chkOkBreak.id]: chkOkBreak,
    },
  };
  await writeProject(projectDir, project);

  await Promise.all([
    writeCheckFiles(projectDir, chkRevBase, {
      script: SIMPLE_BASELINE_EFFECT_SCRIPT,
      params: { input_csv: "sources/simpson-reversed.csv", mode: "condition", condition_column: "arm", value_column: "score", group_a: "treated", group_b: "control" },
    }),
    writeCheckFiles(projectDir, chkRevBreak, {
      script: createSubgroupReversalScript(),
      params: {
        ...buildSubgroupReversalParams({
          input_csv: "sources/simpson-reversed.csv",
          condition_column: "arm",
          value_column: "score",
          stratum_column: "batch",
          group_a: "treated",
          group_b: "control",
          reversal_verdict: "contradicts",
        }),
      },
    }),
    writeCheckFiles(projectDir, chkOkBase, {
      script: SIMPLE_BASELINE_EFFECT_SCRIPT,
      params: { input_csv: "sources/simpson-consistent.csv", mode: "condition", condition_column: "arm", value_column: "score", group_a: "treated", group_b: "control" },
    }),
    writeCheckFiles(projectDir, chkOkBreak, {
      script: createSubgroupReversalScript(),
      params: {
        ...buildSubgroupReversalParams({
          input_csv: "sources/simpson-consistent.csv",
          condition_column: "arm",
          value_column: "score",
          stratum_column: "batch",
          group_a: "treated",
          group_b: "control",
          reversal_verdict: "contradicts",
        }),
      },
    }),
  ]);

  const runOpts = { pythonCommand };
  await runDataCheck(projectDir, chkRevBase.id, runOpts);
  const revBreakRun = await runDataCheck(projectDir, chkRevBreak.id, runOpts);
  await runDataCheck(projectDir, chkOkBase.id, runOpts);
  const okBreakRun = await runDataCheck(projectDir, chkOkBreak.id, runOpts);

  // Independent TS verification of pooled sign and within-batch signs
  const verifyBatchSigns = (csv: string): { pooledDiff: number; batchDiffs: number[] } => {
    const rows = parseSimpleCsv(csv);
    const pooledT = rows.filter((r) => r.arm === "treated").map((r) => Number(r.score));
    const pooledC = rows.filter((r) => r.arm === "control").map((r) => Number(r.score));
    const batches = Array.from(new Set(rows.map((r) => r.batch!))).sort();
    const batchDiffs = batches.map((b) => {
      const bt = rows.filter((r) => r.batch === b && r.arm === "treated").map((r) => Number(r.score));
      const bc = rows.filter((r) => r.batch === b && r.arm === "control").map((r) => Number(r.score));
      return mean(bt) - mean(bc);
    });
    return { pooledDiff: mean(pooledT) - mean(pooledC), batchDiffs };
  };

  const revOracle = verifyBatchSigns(revCsv);
  const revMetrics = revBreakRun.check.result?.metrics ?? {};
  const revTable = revBreakRun.check.result?.table?.rows ?? [];
  const evalRev = getEvaluatedClaim(okBreakRun.evaluated, revClaim.id);

  recordAssertion(
    ctx,
    "simpson-1-reversal-caught",
    "Batch-confounded pooled positive / every-batch negative triggers verdict=contradicts and flips claim to contradicted",
    revOracle.pooledDiff > 0 &&
      revOracle.batchDiffs.every((d) => d < 0) &&
      approxEqual(revMetrics.pooled_diff, revOracle.pooledDiff) &&
      revTable.length === 3 &&
      revTable.every((r) => typeof r.diff === "number" && r.diff < 0) &&
      revBreakRun.check.verdict === "contradicts" &&
      evalRev.primaryStatus === "contradicted" &&
      evalRev.predicates.D === true,
    `pooled=${String(revMetrics.pooled_diff)}, batchDiffs=${JSON.stringify(revTable.map((r) => r.diff))}, verdict=${revBreakRun.check.verdict}, status=${evalRev.primaryStatus}`,
  );

  const okOracle = verifyBatchSigns(okCsv);
  const okMetrics = okBreakRun.check.result?.metrics ?? {};
  const okTable = okBreakRun.check.result?.table?.rows ?? [];
  const evalOk = getEvaluatedClaim(okBreakRun.evaluated, okClaim.id);

  recordAssertion(
    ctx,
    "simpson-2-consistent-control-passes",
    "Sign-consistent batch control produces verdict=supports and keeps claim observed",
    okOracle.pooledDiff > 0 &&
      okOracle.batchDiffs.every((d) => d > 0) &&
      approxEqual(okMetrics.pooled_diff, okOracle.pooledDiff) &&
      okTable.length === 3 &&
      okTable.every((r) => typeof r.diff === "number" && r.diff > 0) &&
      okBreakRun.check.verdict === "supports" &&
      evalOk.primaryStatus === "observed" &&
      evalOk.predicates.D === false,
    `pooled=${String(okMetrics.pooled_diff)}, batchDiffs=${JSON.stringify(okTable.map((r) => r.diff))}, verdict=${okBreakRun.check.verdict}, status=${evalOk.primaryStatus}`,
  );
}

// ============================================================================
// Optional Real-Data Scenario: Reef-surveys.csv — 4 assertions (separate scorecard)
// ============================================================================

async function runOptionalRealReefScenario(
  ctx: ScenarioContext,
  workRoot: string,
  realReefCsvPath: string,
  pythonCommand: string,
  previewDir?: string,
): Promise<void> {
  const projectDir = path.join(workRoot, "optional-real-coral-reefs");
  await rm(projectDir, { recursive: true, force: true });
  await createProjectFolder(projectDir, {
    id: "real-coral-reefs",
    title: "Global Coral Reef Depth-Refuge Bleaching Analysis (Real Reef-surveys.csv: 31 Tested Ecoregions, 3 Baseline-Significant, 1 Surviving)",
    question: "Does shallow (<10 m) vs deep (10–30 m) coral bleaching hold across ecoregions when depth cutoff and site leverage are varied?",
    scopeNotes:
      "Real-data verification on the full 16.7 MB Reef-surveys.csv dataset (20,197 cleaned observations, 31 tested ecoregions, 3 baseline-significant, 1 surviving: Hispaniola Puerto Rico and Lesser Antilles at -4.08 percentage points shallow minus deep); distinct from the miniature 5-ecoregion synthetic fixture.",
    requireBreakItForReplication: true,
    createdAt: FIXED_TIMESTAMP,
  });

  const destCsv = path.join(projectDir, "sources", "Reef-surveys.csv");
  await copyFile(realReefCsvPath, destCsv);
  const fileHash = await sha256File(destCsv);

  // Keep DataUnit compact on the 16.7 MB file (file hash + cohort metadata, avoiding 40k row hashes in check.json).
  const reefUnit: DataUnit = {
    unitKind: "global",
    unitColumn: "Sample_ID",
    unitIds: [],
    inputHashes: [fileHash],
    derivedFromHashes: [],
    cohortIds: ["global-reef-bleaching-surveys-v1"],
    rowFingerprintCounts: {},
  };

  const chkCounts = makeDataCheck({
    id: "chk-real-reef-pairs",
    title: "Matched shallow (<10 m) vs deep survey counts (10, 15, 20, 24 m)",
    role: "primary",
    declaredInputs: ["Reef-surveys.csv"],
    dataUnit: reefUnit,
  });
  const chkBreakIt = makeDataCheck({
    id: "chk-real-reef-sweep",
    title: "Break-It cutoff sweep {10, 11, 12} m + leave-one-site-out across ecoregions",
    role: "break-it",
    declaredInputs: ["Reef-surveys.csv"],
    dataUnit: reefUnit,
    actor: "agent",
  });

  const realClaim: Claim = {
    id: "clm-real-reef-depth",
    text: "Across {{chk-real-reef-pairs:pairs_10m:.0f}} matched shallow (<10 m) vs deep (10–30 m) survey pairs in {{chk-real-reef-pairs:ecoregions_10m:.0f}} ecoregions ({{chk-real-reef-pairs:pairs_15m:.0f}} at 15 m, {{chk-real-reef-pairs:pairs_24m:.0f}} at 24 m), shallow vs deep bleaching differences are detectable in {{chk-real-reef-sweep:baseline_significant_count:.0f}} baseline-significant ecoregions.",
    evidence: [
      { checkId: chkCounts.id, role: "primary" },
      { checkId: chkBreakIt.id, role: "break-it" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: FIXED_TIMESTAMP,
    updatedAt: FIXED_TIMESTAMP,
  };

  let project = await readProject(projectDir);
  project = {
    ...project,
    claims: [realClaim],
    checks: { [chkCounts.id]: chkCounts, [chkBreakIt.id]: chkBreakIt },
  };
  await writeProject(projectDir, project);
  await Promise.all([
    writeCheckFiles(projectDir, chkCounts, {
      script: REAL_REEF_PAIR_COUNTS_SCRIPT,
      params: { input_csv: "sources/Reef-surveys.csv", cutoffs: [10, 15, 20, 24] },
    }),
    writeCheckFiles(projectDir, chkBreakIt, {
      script: REAL_REEF_BREAKIT_SCRIPT,
      params: { input_csv: "sources/Reef-surveys.csv", cutoffs: [10, 11, 12], min_pairs: 5 },
    }),
  ]);

  const runOpts = { pythonCommand, timeoutMs: 60_000 };
  const countsRun = await runDataCheck(projectDir, chkCounts.id, runOpts);
  const sweepRun = await runDataCheck(projectDir, chkBreakIt.id, runOpts);

  const cm = countsRun.check.result?.metrics ?? {};
  const countsPass =
    typeof cm.dedup_rows === "number" &&
    cm.dedup_rows === 20197 &&
    typeof cm.pairs_10m === "number" &&
    cm.pairs_10m === 1454 &&
    typeof cm.sites_10m === "number" &&
    cm.sites_10m === 939 &&
    typeof cm.ecoregions_10m === "number" &&
    cm.ecoregions_10m === 52 &&
    typeof cm.pairs_15m === "number" &&
    cm.pairs_15m === 74 &&
    typeof cm.sites_15m === "number" &&
    cm.sites_15m === 49 &&
    typeof cm.ecoregions_15m === "number" &&
    cm.ecoregions_15m === 12 &&
    typeof cm.pairs_20m === "number" &&
    cm.pairs_20m === 4 &&
    typeof cm.pairs_24m === "number" &&
    cm.pairs_24m === 0;
  recordAssertion(
    ctx,
    "real-reef-1-pair-counts",
    "Exact cleaned observations (20,197) and matched pair counts (1,454 at 10 m, 74 at 15 m, 4 at 20 m, 0 at 24 m)",
    countsPass,
    `dedup=${String(cm.dedup_rows)}, 10m=${String(cm.pairs_10m)} (${String(cm.sites_10m)} sites, ${String(cm.ecoregions_10m)} ecos), 15m=${String(cm.pairs_15m)}, 20m=${String(cm.pairs_20m)}, 24m=${String(cm.pairs_24m)}`,
  );

  const sm = sweepRun.check.result?.metrics ?? {};
  const sweepRows = sweepRun.check.result?.table?.rows ?? [];
  const sweepDetails = sweepRun.check.result?.details;
  const survivingEcos = Array.isArray(sweepDetails?.surviving_ecoregions)
    ? (sweepDetails.surviving_ecoregions as unknown[]).filter((x): x is string => typeof x === "string").slice().sort()
    : [];
  const failedEcos = Array.isArray(sweepDetails?.failed_ecoregions)
    ? (sweepDetails.failed_ecoregions as unknown[]).filter((x): x is string => typeof x === "string").slice().sort()
    : [];
  const expectedRealSurvivor = "Hispaniola Puerto Rico and Lesser Antilles";
  const expectedRealFailed = ["Netherlands Antilles and south Caribbean", "South-east Philippines"];
  const survivorRow = sweepRows.find((r) => r.ecoregion === expectedRealSurvivor);
  const survivorDiff = survivorRow?.baseline_diff;
  const allOmissionCountsPositive =
    sweepRows.length === 3 &&
    sweepRows.every(
      (r) =>
        typeof r.omission_variants_total === "number" &&
        r.omission_variants_total > 0 &&
        typeof r.variants_total === "number" &&
        r.variants_total === r.omission_variants_total + 3,
    );
  const sweepPass =
    sweepRun.check.verdict === "fragile" &&
    typeof sm.tested_ecoregions === "number" &&
    sm.tested_ecoregions === 31 &&
    typeof sm.baseline_significant_count === "number" &&
    sm.baseline_significant_count === 3 &&
    typeof sm.surviving_all_count === "number" &&
    sm.surviving_all_count === 1 &&
    typeof sm.failed_count === "number" &&
    sm.failed_count === 2 &&
    typeof sm.total_omission_variants === "number" &&
    sm.total_omission_variants > 0 &&
    JSON.stringify(survivingEcos) === JSON.stringify([expectedRealSurvivor]) &&
    JSON.stringify(failedEcos) === JSON.stringify(expectedRealFailed) &&
    typeof survivorDiff === "number" &&
    survivorDiff < 0 &&
    approxEqual(survivorDiff, -4.0787, 1e-3) &&
    survivorRow?.survives_all === true &&
    allOmissionCountsPositive;
  recordAssertion(
    ctx,
    "real-reef-2-cutoff-sweep-loso",
    "Real Reef-surveys.csv exact survival: 31 tested, 3 baseline-significant, 1 surviving (Hispaniola -4.0787 pp), 2 failing, positive LOSO omission counts",
    sweepPass,
    `verdict=${sweepRun.check.verdict}, tested=${String(sm.tested_ecoregions)}, sig=${String(sm.baseline_significant_count)}, surviving=${String(sm.surviving_all_count)} ${JSON.stringify(survivingEcos)} (diff=${String(survivorDiff)} pp), failed=${JSON.stringify(failedEcos)}, omissionVariants=${String(sm.total_omission_variants)}`,
  );

  const evalRealClaim = getEvaluatedClaim(sweepRun.evaluated, realClaim.id);
  recordAssertion(
    ctx,
    "real-reef-3-auto-downgrade",
    "Real Reef-surveys.csv claim evaluates to fragile with zero broken live value references",
    evalRealClaim.primaryStatus === "fragile" &&
      evalRealClaim.predicates.F === true &&
      evalRealClaim.brokenValueRefs.length === 0,
    `status=${evalRealClaim.primaryStatus}, F=${String(evalRealClaim.predicates.F)}, brokenRefs=${evalRealClaim.brokenValueRefs.length}`,
  );

  const exportDir = path.join(workRoot, "optional-real-coral-export");
  await rm(exportDir, { recursive: true, force: true });
  await exportReproducibleBundle(projectDir, exportDir);
  const runAll = await executeRunAll(exportDir, pythonCommand);
  recordAssertion(
    ctx,
    "real-reef-4-export-reproducible",
    "Real Reef-surveys.csv exported bundle reproduces cleanly via python3 run_all.py",
    runAll.exitCode === 0 && runAll.parsedOk === true,
    `exitCode=${runAll.exitCode}, ok=${String(runAll.parsedOk)}`,
  );

  if (previewDir) {
    ctx.previewHtmlPath = await writePreviewHtml(
      projectDir,
      sweepRun.evaluated,
      path.join(previewDir, "coral-reefs-real-draft.html"),
    );
  }
}

// ============================================================================
// Public benchmark runner and Markdown scorecard formatter
// ============================================================================

export async function runV2Benchmark(options: RunV2BenchmarkOptions): Promise<V2BenchmarkReport> {
  const startedAt = performance.now();
  const pythonCommand = options.pythonCommand ?? DEFAULT_PYTHON_COMMAND;
  const workRoot = path.resolve(options.workRoot);
  const referenceSourcesDir = path.resolve(options.referenceSourcesDir);
  const previewDir = options.previewDir ? path.resolve(options.previewDir) : undefined;

  await mkdir(workRoot, { recursive: true });
  if (previewDir) {
    await mkdir(previewDir, { recursive: true });
  }

  const scenarios: BenchmarkScenarioReport[] = [
    await runScenarioWithFrozenDenominator(
      "scenario-1-reference-board",
      "Reference Board (KX-417 / TR-9)",
      EXPECTED_CORE_ASSERTIONS["scenario-1-reference-board"],
      (ctx) => runScenario1ReferenceBoard(ctx, workRoot, referenceSourcesDir, pythonCommand, previewDir),
    ),
    await runScenarioWithFrozenDenominator(
      "scenario-2-coral-reefs-sensitivity",
      "Coral Reefs Depth-Bleaching Sensitivity (Miniature 5-Ecoregion Synthetic Fixture)",
      EXPECTED_CORE_ASSERTIONS["scenario-2-coral-reefs-sensitivity"],
      (ctx) => runScenario2CoralReefs(ctx, workRoot, pythonCommand, previewDir),
    ),
    await runScenarioWithFrozenDenominator(
      "scenario-3-shared-cohort-trap",
      "Shared Cohort Trap (Paired Positive + Negative)",
      EXPECTED_CORE_ASSERTIONS["scenario-3-shared-cohort-trap"],
      (ctx) => runScenario3SharedCohort(ctx, workRoot, pythonCommand),
    ),
    await runScenarioWithFrozenDenominator(
      "scenario-4-duplicate-sample-trap",
      "Duplicate-Sample Pseudoreplication Trap (Paired Positive + Negative)",
      EXPECTED_CORE_ASSERTIONS["scenario-4-duplicate-sample-trap"],
      (ctx) => runScenario4DuplicateSample(ctx, workRoot, pythonCommand),
    ),
    await runScenarioWithFrozenDenominator(
      "scenario-5-cutoff-fragility-trap",
      "Cutoff Fragility Trap (Paired Positive + Negative)",
      EXPECTED_CORE_ASSERTIONS["scenario-5-cutoff-fragility-trap"],
      (ctx) => runScenario5CutoffFragility(ctx, workRoot, pythonCommand),
    ),
    await runScenarioWithFrozenDenominator(
      "scenario-6-simpsons-paradox-trap",
      "Simpson's Paradox / Batch Subgroup Reversal Trap (Paired Positive + Negative)",
      EXPECTED_CORE_ASSERTIONS["scenario-6-simpsons-paradox-trap"],
      (ctx) => runScenario6SimpsonsParadox(ctx, workRoot, pythonCommand),
    ),
  ];

  // Optional real-data scorecard is strictly segregated from core totals.
  let optionalRealData: BenchmarkScenarioReport | undefined;
  if (options.realReefCsvPath && (await fileExists(options.realReefCsvPath))) {
    const resolvedRealReef = path.resolve(options.realReefCsvPath);
    optionalRealData = await runScenarioWithFrozenDenominator(
      "optional-real-coral-reefs",
      "Optional Real-Data Coral Reefs (Real Reef-surveys.csv: 31 Tested Ecoregions, 3 Baseline-Significant, 1 Surviving)",
      EXPECTED_OPTIONAL_REAL_REEF_ASSERTIONS,
      (ctx) => runOptionalRealReefScenario(ctx, workRoot, resolvedRealReef, pythonCommand, previewDir),
    );
  }

  const totalAssertions = EXPECTED_CORE_TOTAL_ASSERTIONS;
  const passedAssertions = scenarios.reduce((sum, s) => sum + s.passedAssertions, 0);
  const failedAssertions = totalAssertions - passedAssertions;
  const allCorePassed = failedAssertions === 0 && scenarios.every((s) => s.passed);

  const previewArtifacts: string[] = [];
  for (const s of scenarios) {
    if (s.previewHtmlPath) previewArtifacts.push(s.previewHtmlPath);
  }
  if (optionalRealData?.previewHtmlPath) {
    previewArtifacts.push(optionalRealData.previewHtmlPath);
  }

  const report: V2BenchmarkReport = {
    generatedAt: new Date().toISOString(),
    expectedCoreAssertions: EXPECTED_CORE_TOTAL_ASSERTIONS,
    totalAssertions,
    passedAssertions,
    failedAssertions,
    allCorePassed,
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    scenarios,
    ...(optionalRealData !== undefined ? { optionalRealData } : {}),
    previewArtifacts,
  };

  if (previewDir) {
    const reportPath = path.join(previewDir, "benchmark-report.md");
    previewArtifacts.push(reportPath);
    await writeFile(reportPath, formatBenchmarkMarkdown(report), "utf8");
  }

  return report;
}

export function formatBenchmarkMarkdown(report: V2BenchmarkReport): string {
  const lines: string[] = [
    "# Deep Dive v2 Benchmark Scorecard",
    "",
    `- **Generated:** ${report.generatedAt}`,
    `- **Core score:** ${report.passedAssertions}/${report.totalAssertions} assertions passed (frozen denominator: ${report.expectedCoreAssertions})`,
    `- **Core verdict:** ${report.allCorePassed ? "PASS" : "FAIL"}`,
    `- **Total runtime:** ${report.durationMs} ms`,
    "",
    "## Core Scenarios",
    "",
    "> Note: Scenario 2 runs on a miniature 5-ecoregion synthetic paired fixture (all 5 baseline-significant, 1 surviving) for fast deterministic CI verification. The real 31-ecoregion (3 baseline-significant, 1 surviving) `Reef-surveys.csv` run is reported separately under Optional Real-Data Scorecard when enabled.",
    "",
    "| Scenario | Score | Status | Runtime |",
    "| --- | --- | --- | --- |",
  ];

  for (const s of report.scenarios) {
    const status = s.passed ? "PASS" : "FAIL";
    lines.push(`| ${s.name} | ${s.passedAssertions}/${s.expectedAssertions} | ${status} | ${s.durationMs} ms |`);
  }

  lines.push("");
  for (const s of report.scenarios) {
    lines.push(`### ${s.name} (${s.passedAssertions}/${s.expectedAssertions})`);
    lines.push("");
    if (s.error) {
      lines.push(`- **Scenario error:** ${s.error}`);
    }
    for (const a of s.assertions) {
      lines.push(`- [${a.passed ? "PASS" : "FAIL"}] \`${a.id}\`: ${a.description} — ${a.detail}`);
    }
    lines.push("");
  }

  if (report.optionalRealData) {
    const opt = report.optionalRealData;
    lines.push("## Optional Real-Data Scorecard (Segregated from Core)");
    lines.push("");
    lines.push(
      "> Real-data run on full `Reef-surveys.csv` (20,197 cleaned observations, 31 tested ecoregions, 3 baseline-significant, 1 surviving: `Hispaniola Puerto Rico and Lesser Antilles` at `-4.0787` pp shallow minus deep), distinct from the miniature 5-ecoregion synthetic fixture in Core Scenario 2.",
    );
    lines.push("");
    lines.push("| Scenario | Score | Status | Runtime |");
    lines.push("| --- | --- | --- | --- |");
    lines.push(
      `| ${opt.name} | ${opt.passedAssertions}/${opt.expectedAssertions} | ${opt.passed ? "PASS" : "FAIL"} | ${opt.durationMs} ms |`,
    );
    lines.push("");
    if (opt.error) {
      lines.push(`- **Scenario error:** ${opt.error}`);
    }
    for (const a of opt.assertions) {
      lines.push(`- [${a.passed ? "PASS" : "FAIL"}] \`${a.id}\`: ${a.description} — ${a.detail}`);
    }
    lines.push("");
  }

  if (report.previewArtifacts.length > 0) {
    lines.push("## Preview Artifacts");
    lines.push("");
    for (const artifact of report.previewArtifacts) {
      lines.push(`- \`${artifact}\``);
    }
    lines.push("");
  }

  return lines.join("\n");
}
