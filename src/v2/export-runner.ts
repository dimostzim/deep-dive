// Reproducible bundle exporter and standalone zero-dependency run_all.py generator for Deep Dive v2.

import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { V2ExportReferenceSource } from "./api-types.ts";
import {
  CONDA_ENVIRONMENT_FILE,
  PLOT_STYLE_FILE,
  RESOLVED_REQUIREMENTS_LOCK_FILE,
  resolvePlotStylePath,
} from "./check-runner.ts";
import { renderDraftHtml, renderDraftMarkdown } from "./draft-renderer.ts";
import { evaluateProject } from "./evaluator.ts";
import { parseValueRefs } from "./live-values.ts";
import { hasExtraEnvPackages, REQUIREMENTS_LOCK_FILE, resolveRequirementsLockPath } from "./python-env.ts";
import {
  assertSafeRelativePath,
  DEFAULT_QUESTION_ID,
  getClaimQuestionIds,
  getNormalizedProjectQuestions,
  readOnDiskCheckHashes,
  readProject,
  resolveSafeProjectFileNoSymlink,
  resolveSafeProjectPath,
  sha256File,
  syncPrimaryQuestionMirrors,
  withProjectLock,
} from "./store.ts";
import type { Check, CheckEnvironmentSpec, DraftProject, FetchedSourceRecord, OnDiskCheckHashes } from "./types.ts";

const DEFAULT_TOLERANCE = 1e-6;
const PROJECT_FILE = "project.json";
const CLAIMS_FILE = "claims.json";
const DRAFT_MD_FILE = "DRAFT.md";
const DRAFT_HTML_FILE = "DRAFT.html";
const SOURCES_DIR = "sources";
const CHECKS_DIR = "checks";
const EXPECTED_DIR = "expected";
const MANIFEST_FILE = "manifest.json";
const CHECK_FILE = "check.json";
const DEFAULT_SCRIPT_FILE = "script.py";
const DEFAULT_PARAMS_FILE = "params.json";
const DEFAULT_OUT_DIR = "out";
const RESULT_FILE = "result.json";
const RUN_ALL_FILE = "run_all.py";

export interface ExportBundleOptions {
  tolerance?: number;
  /** Optional hash reader override used by tests to simulate mid-export source drift cleanly. */
  readOnDiskHashesFn?: typeof readOnDiskCheckHashes;
}

export interface SkippedExportCheck {
  checkId: string;
  reason: string;
}

export interface ExportBundleResult {
  destDir: string;
  runAllPath: string;
  exportedSources: string[];
  exportedChecks: string[];
  skippedChecks: SkippedExportCheck[];
  warnings: string[];
  referenceSources: V2ExportReferenceSource[];
}

function isErrnoWithCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}

function resolveCheckScopedRelPath(
  checkId: string,
  provided: string | undefined,
  defaultLeaf: string,
  label: string,
): string {
  const prefix = `${CHECKS_DIR}/${checkId}/`;
  const candidate = provided ?? `${prefix}${defaultLeaf}`;
  const safeRel = assertSafeRelativePath(candidate, label);
  if (!safeRel.startsWith(prefix)) {
    throw new Error(`Invalid ${label}: "${safeRel}" must reside under "${prefix}"`);
  }
  return safeRel;
}

async function resolveSafeSourceFile(
  projectDir: string,
  sourceRel: string,
  label: string,
): Promise<string> {
  const safeRel = assertSafeRelativePath(sourceRel, label);
  const fullPath = await resolveSafeProjectPath(projectDir, `${SOURCES_DIR}/${safeRel}`, label);
  const sourcesRootReal = await realpath(path.join(projectDir, SOURCES_DIR));
  const targetReal = await realpath(fullPath);
  if (targetReal !== sourcesRootReal && !targetReal.startsWith(sourcesRootReal + path.sep)) {
    throw new Error(`Invalid ${label}: "${sourceRel}" escapes ${SOURCES_DIR}/ directory`);
  }
  const info = await stat(targetReal);
  if (!info.isFile()) {
    throw new Error(`Invalid ${label}: "${sourceRel}" is not a regular file`);
  }
  return targetReal;
}

async function resolveNearestExistingRealpath(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  const tail: string[] = [];
  let current = resolved;

  while (true) {
    try {
      const realCurrent = await realpath(current);
      return tail.length > 0 ? path.join(realCurrent, ...tail.reverse()) : realCurrent;
    } catch (err) {
      if (!isErrnoWithCode(err, "ENOENT")) {
        throw err;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

async function validateDestinationDir(projectDir: string, destDir: string): Promise<string> {
  if (typeof destDir !== "string" || destDir.trim().length === 0) {
    throw new Error("destDir must be a non-empty path");
  }
  const projectReal = await realpath(projectDir);
  const destReal = await resolveNearestExistingRealpath(destDir);
  if (destReal === projectReal || destReal.startsWith(projectReal + path.sep)) {
    throw new Error(`Export destination "${destDir}" must not equal or reside inside projectDir "${projectDir}"`);
  }

  try {
    const info = await lstat(destDir);
    if (!info.isDirectory()) {
      throw new Error(`Export destination "${destDir}" already exists and is not a directory`);
    }
    const existingEntries = await readdir(destDir);
    if (existingEntries.length > 0) {
      throw new Error(`Export destination "${destDir}" already exists and is not empty`);
    }
  } catch (err) {
    if (!isErrnoWithCode(err, "ENOENT")) {
      throw err;
    }
  }

  return path.resolve(destDir);
}

/**
 * Walks projectDir/sources/ safely (skipping symlinks escaping sources/) and returns relative paths
 * for regular files whose SHA-256 matches targetHashes.
 */
async function findSourcesMatchingHashes(
  projectDir: string,
  targetHashes: ReadonlySet<string>,
  alreadySelected: ReadonlySet<string>,
): Promise<Array<{ relPath: string; hash: string }>> {
  if (targetHashes.size === 0) {
    return [];
  }

  const sourcesDir = path.join(projectDir, SOURCES_DIR);
  let sourcesRootReal: string;
  try {
    sourcesRootReal = await realpath(sourcesDir);
  } catch (err) {
    if (isErrnoWithCode(err, "ENOENT")) {
      return [];
    }
    throw err;
  }

  const matched: Array<{ relPath: string; hash: string }> = [];

  async function walk(currentDir: string, relPrefix: string): Promise<void> {
    const entries = await readdir(currentDir);
    for (const entry of entries.sort()) {
      const fullPath = path.join(currentDir, entry);
      const relPath = relPrefix.length > 0 ? `${relPrefix}/${entry}` : entry;
      const entryStat = await lstat(fullPath);

      if (entryStat.isSymbolicLink()) {
        let targetReal: string;
        try {
          targetReal = await realpath(fullPath);
        } catch {
          continue;
        }
        if (targetReal !== sourcesRootReal && !targetReal.startsWith(sourcesRootReal + path.sep)) {
          continue;
        }
        const targetInfo = await stat(targetReal);
        if (targetInfo.isFile() && !alreadySelected.has(relPath)) {
          const hash = await sha256File(targetReal);
          if (targetHashes.has(hash)) {
            matched.push({ relPath, hash });
          }
        }
        continue;
      }

      if (entryStat.isDirectory()) {
        await walk(fullPath, relPath);
      } else if (entryStat.isFile() && !alreadySelected.has(relPath)) {
        const hash = await sha256File(fullPath);
        if (targetHashes.has(hash)) {
          matched.push({ relPath, hash });
        }
      }
    }
  }

  await walk(sourcesRootReal, "");
  return matched;
}

async function copyFileIntoDest(sourcePath: string, destRoot: string, relPath: string): Promise<void> {
  const safeRel = assertSafeRelativePath(relPath, "export destination relative path");
  const targetPath = path.join(destRoot, ...safeRel.split("/"));
  await mkdir(path.dirname(targetPath), { recursive: true });
  await copyFile(sourcePath, targetPath);
}

function sanitizeExportLogTail(raw: string): string {
  return raw
    .replace(/\b(?:HOME_DIR|BOARD|CACHE|ALLOW_READ(?:_FILE)?_\d+|SSH_SOCK_\d+)=[^\s"'`]+/g, "[redacted]")
    .replace(/\bHOME_DIR\b/g, "[redacted]")
    .replace(/(?:\/usr\/bin\/)?sandbox-exec(?:\s+-[fp]\s+(?:"[^"]*"|'[^']*'|\S+))?/g, "[sandbox]")
    .replace(/(?:\/private)?\/Users\/[^/\s"'`]+/g, "~")
    .replace(/\/home\/[^/\s"'`]+/g, "~")
    .replace(/[A-Za-z]:\\Users\\[^\\\s"'`]+/g, "~")
    .replace(/(?:\/private)?\/var\/folders\/[^\s"'`]+/g, "[tmp]")
    .replace(/[^\s"'`]*\.sb\b/g, "[sandbox-profile]");
}

function sanitizeCheckForExport(check: Check): Check {
  const sanitizedDataUnit =
    Object.keys(check.dataUnit.rowFingerprintCounts).length > 0
      ? { ...check.dataUnit, rowFingerprintCounts: {} }
      : check.dataUnit;
  if (!check.lastRun) {
    return sanitizedDataUnit === check.dataUnit ? check : { ...check, dataUnit: sanitizedDataUnit };
  }
  const rawArgs = check.lastRun.args.filter((a): a is string => typeof a === "string");
  const scriptIdx = rawArgs.findIndex((arg) => arg === DEFAULT_SCRIPT_FILE || path.basename(arg) === DEFAULT_SCRIPT_FILE);
  const sanitizedArgs =
    scriptIdx !== -1
      ? rawArgs.slice(scriptIdx).map((arg) => (path.isAbsolute(arg) ? path.basename(arg) : arg))
      : [DEFAULT_SCRIPT_FILE, "--params", DEFAULT_PARAMS_FILE, "--out", DEFAULT_OUT_DIR];
  return {
    ...check,
    dataUnit: sanitizedDataUnit,
    lastRun: {
      ...check.lastRun,
      command: "python3",
      args: sanitizedArgs,
      ...(typeof check.lastRun.stdoutTail === "string"
        ? { stdoutTail: sanitizeExportLogTail(check.lastRun.stdoutTail) }
        : {}),
      ...(typeof check.lastRun.stderrTail === "string"
        ? { stderrTail: sanitizeExportLogTail(check.lastRun.stderrTail) }
        : {}),
    },
  };
}

function serializeExportedProjectMeta(exportProject: DraftProject): string {
  const meta = {
    schemaVersion: exportProject.schemaVersion,
    id: exportProject.id,
    title: exportProject.title,
    question: exportProject.question.trim(),
    ...(exportProject.questions !== undefined && exportProject.questions.length > 0
      ? { questions: exportProject.questions }
      : {}),
    ...(exportProject.previousQuestion !== undefined ? { previousQuestion: exportProject.previousQuestion } : {}),
    ...(exportProject.questionSuggestion !== undefined ? { questionSuggestion: exportProject.questionSuggestion } : {}),
    ...(exportProject.dismissedQuestionSuggestions !== undefined &&
    exportProject.dismissedQuestionSuggestions.length > 0
      ? { dismissedQuestionSuggestions: exportProject.dismissedQuestionSuggestions }
      : {}),
    scopeNotes: exportProject.scopeNotes,
    requireBreakItForReplication: exportProject.requireBreakItForReplication,
    ...(exportProject.overviewSummary !== undefined ? { overviewSummary: exportProject.overviewSummary } : {}),
    ...(exportProject.suggestedQuestions !== undefined ? { suggestedQuestions: exportProject.suggestedQuestions } : {}),
    ...(exportProject.answerSummary !== undefined ? { answerSummary: exportProject.answerSummary } : {}),
    ...(exportProject.fetchedSources !== undefined && exportProject.fetchedSources.length > 0
      ? { fetchedSources: exportProject.fetchedSources }
      : {}),
    createdAt: exportProject.createdAt,
    updatedAt: exportProject.updatedAt,
  };
  return `${JSON.stringify(meta, null, 2)}\n`;
}

function serializeExportedClaimsDoc(exportProject: DraftProject): string {
  const claimsDoc = {
    schemaVersion: exportProject.schemaVersion,
    claims: exportProject.claims,
    trackedChanges: exportProject.trackedChanges,
  };
  return `${JSON.stringify(claimsDoc, null, 2)}\n`;
}

async function copyFileIntoDestAndVerifyHash(
  sourcePath: string,
  destRoot: string,
  relPath: string,
  expectedHash: string,
  label: string,
): Promise<void> {
  const safeRel = assertSafeRelativePath(relPath, "export destination relative path");
  const targetPath = path.join(destRoot, ...safeRel.split("/"));
  await mkdir(path.dirname(targetPath), { recursive: true });
  await copyFile(sourcePath, targetPath);
  const actualHash = await sha256File(targetPath);
  if (actualHash !== expectedHash) {
    throw new Error(`Cannot export bundle: ${label} changed during export`);
  }
}

async function writeTextIntoDest(content: string, destRoot: string, relPath: string): Promise<void> {
  const safeRel = assertSafeRelativePath(relPath, "export destination relative path");
  const targetPath = path.join(destRoot, ...safeRel.split("/"));
  await mkdir(path.dirname(targetPath), { recursive: true });
  await writeFile(targetPath, content, "utf8");
}

function buildRunAllPython(defaultTolerance: number): string {
  const toleranceLiteral = JSON.stringify(defaultTolerance);
  return `#!/usr/bin/env python3
"""Standalone reproducible verification runner for a Deep Dive v2 bundle."""

from __future__ import annotations

import argparse
from decimal import Decimal, ROUND_HALF_UP, localcontext
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
from typing import Any

DEFAULT_TOLERANCE = ${toleranceLiteral}
VALID_RESULT_VERDICTS = frozenset({"supports", "contradicts", "fragile", "inconclusive", "failed"})
ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
TABLE_EXPR_RE = re.compile(r"^table\\[([^\\]]+)\\]\\.([A-Za-z0-9_.-]+)(?::(.*))?$")
METRIC_EXPR_RE = re.compile(r"^([A-Za-z0-9_.-]+)(?::(.*))?$")
FIXED_OR_PERCENT_RE = re.compile(r"^(\\+)?(,)?(?:\\.(\\d+))?(f|%)$")
INT_FORMAT_RE = re.compile(r"^(\\+)?(,)?d$")
GENERAL_FORMAT_RE = re.compile(r"^(\\+)?(,)?(?:\\.(\\d+))?g$")
SCIENTIFIC_FORMAT_RE = re.compile(r"^(\\+)?(?:\\.(\\d+))?e$")
DRIVE_PREFIX_RE = re.compile(r"^[A-Za-z]:")


def _assert_safe_rel_path(rel_path: Any, label: str) -> str:
    if not isinstance(rel_path, str) or len(rel_path) == 0:
        raise ValueError(f"{label} must be a non-empty relative path")
    if "\\x00" in rel_path:
        raise ValueError(f"{label} contains NUL byte")
    if "\\\\" in rel_path:
        raise ValueError(f"{label} must not contain backslashes: {rel_path!r}")
    if rel_path.startswith("/") or DRIVE_PREFIX_RE.match(rel_path):
        raise ValueError(f"{label} must be relative: {rel_path!r}")
    for seg in rel_path.split("/"):
        if seg in ("", ".", ".."):
            raise ValueError(f"{label} contains unsafe segment {seg!r}: {rel_path!r}")
    return rel_path


def _resolve_inside(root: Path, rel_path: str, label: str, *, allow_symlinks: bool = False) -> Path:
    safe_rel = _assert_safe_rel_path(rel_path, label)
    root_real = root.resolve()
    current = root_real
    for seg in safe_rel.split("/"):
        candidate = current / seg
        if candidate.is_symlink() and not allow_symlinks:
            raise ValueError(f"{label} must not contain symlinks: {rel_path!r}")
        resolved = candidate.resolve()
        if resolved != root_real and root_real not in resolved.parents:
            raise ValueError(f"{label} escapes root directory: {rel_path!r}")
        current = resolved
    return current


def _sha256_file(file_path: Path) -> str:
    digest = hashlib.sha256()
    with file_path.open("rb") as handle:
        while True:
            chunk = handle.read(65536)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def _is_number(val: Any) -> bool:
    return isinstance(val, (int, float)) and not isinstance(val, bool)


def _is_exact_int(val: Any) -> bool:
    return isinstance(val, int) and not isinstance(val, bool)


def _serialize_scalar(val: Any) -> str:
    if isinstance(val, bool):
        return "true" if val else "false"
    if isinstance(val, str):
        return val
    if _is_number(val):
        val_f = float(val)
        if not math.isfinite(val_f):
            raise ValueError(f"Cannot serialize non-finite number: {val!r}")
        if val_f == 0.0:
            return "0"
        if isinstance(val, int) and abs(val) < 10**21:
            return str(val)
        sign = "-" if val_f < 0.0 else ""
        with localcontext() as ctx:
            ctx.prec = 60
            dec = Decimal(str(abs(val_f))).normalize()
            tup = dec.as_tuple()
            digits = "".join(str(d) for d in tup.digits)
            k = len(digits)
            n = k + int(tup.exponent)
            if k <= n <= 21:
                return sign + digits + ("0" * (n - k))
            if 0 < n <= 21:
                return f"{sign}{digits[:n]}.{digits[n:]}"
            if -6 < n <= 0:
                return f"{sign}0.{'0' * (-n)}{digits}"
            mantissa = digits if k == 1 else f"{digits[0]}.{digits[1:]}"
            exp_val = n - 1
            exp_sign = "+" if exp_val >= 0 else "-"
            return f"{sign}{mantissa}e{exp_sign}{abs(exp_val)}"
    raise ValueError(f"Unsupported scalar value: {val!r}")


def _validate_result_table(table: Any) -> dict[str, Any] | None:
    if isinstance(table, list):
        if len(table) == 0:
            return None
        columns: list[str] = []
        seen_columns: set[str] = set()
        rows: list[dict[str, Any]] = []
        for idx, raw_row in enumerate(table):
            if not isinstance(raw_row, dict):
                raise ValueError(f"result.table[{idx}] must be an object")
            validated_row: dict[str, Any] = {}
            for col, cell in raw_row.items():
                if not isinstance(col, str) or len(col.strip()) == 0:
                    raise ValueError(f"result.table[{idx}] contains an empty column name")
                if col not in seen_columns:
                    seen_columns.add(col)
                    columns.append(col)
                if cell is None or isinstance(cell, (str, bool)):
                    validated_row[col] = cell
                elif _is_number(cell):
                    if not math.isfinite(float(cell)):
                        raise ValueError(f"result.table[{idx}][{col!r}] must be finite")
                    validated_row[col] = cell
                else:
                    raise ValueError(f"result.table[{idx}][{col!r}] has unsupported type {type(cell).__name__}")
            rows.append(validated_row)

        columns.sort()

        key_col: str | None = None
        for col in columns:
            seen_keys: set[str] = set()
            usable = True
            for row in rows:
                if col not in row or row[col] is None:
                    usable = False
                    break
                key_str = _serialize_scalar(row[col])
                if key_str in seen_keys:
                    usable = False
                    break
                seen_keys.add(key_str)
            if usable:
                key_col = col
                break

        if key_col is None:
            synth_key = "row_index"
            if synth_key in seen_columns:
                synth_key = "_row_index"
                suffix = 2
                while synth_key in seen_columns:
                    synth_key = f"_row_index_{suffix}"
                    suffix += 1
            key_col = synth_key
            columns = [synth_key, *columns]
            rows = [{synth_key: idx + 1, **row} for idx, row in enumerate(rows)]

        return {"keyColumn": key_col, "columns": columns, "rows": rows}

    if not isinstance(table, dict):
        raise ValueError("result.table must be an object")
    key_col = table.get("keyColumn")
    columns = table.get("columns")
    rows = table.get("rows")
    if not isinstance(key_col, str) or len(key_col.strip()) == 0:
        raise ValueError("result.table.keyColumn must be a non-empty string")
    if not isinstance(columns, list) or len(columns) == 0 or not all(isinstance(c, str) and c.strip() for c in columns):
        raise ValueError("result.table.columns must be a non-empty list of strings")
    if len(set(columns)) != len(columns):
        raise ValueError("result.table.columns contains duplicate column names")
    if key_col not in columns:
        raise ValueError(f"result.table.keyColumn {key_col!r} not in columns")
    if not isinstance(rows, list):
        raise ValueError("result.table.rows must be a list")
    seen_keys: set[str] = set()
    for idx, row in enumerate(rows):
        if not isinstance(row, dict):
            raise ValueError(f"result.table.rows[{idx}] must be an object")
        if key_col not in row or row[key_col] is None:
            raise ValueError(f"result.table.rows[{idx}] missing keyColumn {key_col!r}")
        raw_key = row[key_col]
        if _is_number(raw_key) and not math.isfinite(float(raw_key)):
            raise ValueError(f"result.table.rows[{idx}][{key_col!r}] must be finite")
        if not isinstance(raw_key, (str, int, float, bool)):
            raise ValueError(f"result.table.rows[{idx}][{key_col!r}] must be scalar")
        key_str = _serialize_scalar(raw_key)
        if key_str in seen_keys:
            raise ValueError(f"Duplicate table row key {key_str!r} in column {key_col!r}")
        seen_keys.add(key_str)
        for col, cell in row.items():
            if cell is None or isinstance(cell, (str, bool)):
                continue
            if _is_number(cell):
                if not math.isfinite(float(cell)):
                    raise ValueError(f"result.table.rows[{idx}][{col!r}] must be finite")
                continue
            raise ValueError(f"result.table.rows[{idx}][{col!r}] has unsupported type {type(cell).__name__}")
    return table


def _validate_result_payload(payload: Any, out_dir: Path) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise ValueError("out/result.json must be a JSON object")
    verdict = payload.get("verdict")
    if not isinstance(verdict, str) or verdict not in VALID_RESULT_VERDICTS:
        raise ValueError(f"Invalid result.verdict: {verdict!r}")
    summary = payload.get("summary")
    if not isinstance(summary, str) or len(summary.strip()) == 0:
        raise ValueError("result.summary must be a non-empty string")
    metrics = payload.get("metrics")
    if not isinstance(metrics, dict):
        raise ValueError("result.metrics must be an object")
    for key, val in metrics.items():
        if isinstance(val, bool) or isinstance(val, str):
            continue
        if _is_number(val):
            if not math.isfinite(float(val)):
                raise ValueError(f"result.metrics[{key!r}] must be finite (got {val!r})")
            continue
        raise ValueError(f"result.metrics[{key!r}] has unsupported type {type(val).__name__}")

    if "intervals" in payload and payload["intervals"] is not None:
        intervals = payload["intervals"]
        if not isinstance(intervals, dict):
            raise ValueError("result.intervals must be an object")
        for key, entry in intervals.items():
            if not isinstance(key, str) or not key.strip():
                raise ValueError("result.intervals contains an empty metric key")
            if not isinstance(entry, dict):
                raise ValueError(f"result.intervals[{key!r}] must be an object")
            lo = entry.get("low")
            hi = entry.get("high")
            if not (_is_number(lo) and math.isfinite(float(lo))):
                raise ValueError(f"result.intervals[{key!r}].low must be a finite number")
            if not (_is_number(hi) and math.isfinite(float(hi))):
                raise ValueError(f"result.intervals[{key!r}].high must be a finite number")
            if float(lo) > float(hi):
                raise ValueError(f"result.intervals[{key!r}].low ({lo}) must be <= high ({hi})")

    if "table" in payload and payload["table"] is not None:
        normalized_table = _validate_result_table(payload["table"])
        if normalized_table is None:
            payload = dict(payload)
            payload.pop("table", None)
        elif normalized_table is not payload["table"]:
            payload = dict(payload)
            payload["table"] = normalized_table

    if "figurePath" in payload and payload["figurePath"] is not None:
        fig_rel = _assert_safe_rel_path(payload["figurePath"], "result.figurePath")
        fig_path = _resolve_inside(out_dir, fig_rel, "result.figurePath", allow_symlinks=False)
        if not fig_path.is_file():
            raise ValueError(f"result.figurePath does not exist: {fig_rel!r}")

    if "needsData" in payload and payload["needsData"] is not None:
        if not isinstance(payload["needsData"], str) or len(payload["needsData"].strip()) == 0:
            raise ValueError("result.needsData must be a non-empty string")

    if "details" in payload and not isinstance(payload["details"], dict):
        actual_type = "null" if payload["details"] is None else ("array" if isinstance(payload["details"], list) else type(payload["details"]).__name__)
        sys.stderr.write(f"WARNING: Dropped non-object result.details ({actual_type})\\n")
        payload = dict(payload)
        payload.pop("details", None)

    return payload


def _compare_scalar(
    actual: Any,
    expected: Any,
    tolerance: float,
    label: str,
    exact_int: bool = True,
    use_relative: bool = False,
) -> str | None:
    if actual is None and expected is None:
        return None
    if isinstance(actual, bool) or isinstance(expected, bool):
        if isinstance(actual, bool) and isinstance(expected, bool) and actual == expected:
            return None
        return f"{label}: expected {expected!r}, got {actual!r}"
    if _is_number(actual) and _is_number(expected):
        if exact_int and _is_exact_int(actual) and _is_exact_int(expected):
            if actual == expected:
                return None
            return f"{label}: expected integer {expected!r}, got {actual!r} (exact integer match required)"
        a_f = float(actual)
        e_f = float(expected)
        if not (math.isfinite(a_f) and math.isfinite(e_f)):
            return f"{label}: non-finite number (expected {expected!r}, got {actual!r})"
        effective_tol = tolerance + (1e-6 * abs(e_f) if use_relative else 0.0)
        if abs(a_f - e_f) <= effective_tol:
            return None
        return f"{label}: expected {e_f!r}, got {a_f!r} (diff {abs(a_f - e_f):.3e} > tol {effective_tol:.3e})"
    if isinstance(actual, str) and isinstance(expected, str):
        if actual == expected:
            return None
        return f"{label}: expected {expected!r}, got {actual!r}"
    return f"{label}: type/value mismatch (expected {expected!r}, got {actual!r})"


def _compare_json_values(
    actual: Any,
    expected: Any,
    tolerance: float,
    label: str,
    exact_int: bool = True,
    use_relative: bool = False,
) -> list[str]:
    if isinstance(actual, dict) and isinstance(expected, dict):
        mismatches: list[str] = []
        a_keys = set(actual.keys())
        e_keys = set(expected.keys())
        if a_keys != e_keys:
            missing = sorted(e_keys - a_keys)
            extra = sorted(a_keys - e_keys)
            mismatches.append(f"{label}: object keys differ (missing={missing}, extra={extra})")
        for key in sorted(a_keys & e_keys):
            mismatches.extend(
                _compare_json_values(
                    actual[key],
                    expected[key],
                    tolerance,
                    f"{label}[{key!r}]",
                    exact_int=exact_int,
                    use_relative=use_relative,
                )
            )
        return mismatches
    if isinstance(actual, list) and isinstance(expected, list):
        mismatches = []
        if len(actual) != len(expected):
            mismatches.append(f"{label}: list length mismatch (expected {len(expected)}, got {len(actual)})")
        for idx in range(min(len(actual), len(expected))):
            mismatches.extend(
                _compare_json_values(
                    actual[idx],
                    expected[idx],
                    tolerance,
                    f"{label}[{idx}]",
                    exact_int=exact_int,
                    use_relative=use_relative,
                )
            )
        return mismatches
    err = _compare_scalar(actual, expected, tolerance, label, exact_int=exact_int, use_relative=use_relative)
    return [err] if err else []


def _compare_results(
    check_id: str,
    actual: dict[str, Any],
    expected: dict[str, Any],
    tolerance: float,
    exact_int: bool = True,
    ignore_device: bool = False,
    use_relative: bool = False,
) -> list[str]:
    mismatches: list[str] = []
    if actual.get("verdict") != expected.get("verdict"):
        mismatches.append(
            f"{check_id}: verdict mismatch (expected {expected.get('verdict')!r}, got {actual.get('verdict')!r})"
        )

    actual_metrics = actual.get("metrics") or {}
    expected_metrics = expected.get("metrics") or {}
    actual_keys = set(actual_metrics.keys())
    expected_keys = set(expected_metrics.keys())
    if actual_keys != expected_keys:
        missing = sorted(expected_keys - actual_keys)
        extra = sorted(actual_keys - expected_keys)
        mismatches.append(f"{check_id}: metric keys differ (missing={missing}, extra={extra})")
    for key in sorted(actual_keys & expected_keys):
        err = _compare_scalar(
            actual_metrics[key],
            expected_metrics[key],
            tolerance,
            f"{check_id}.metrics[{key!r}]",
            exact_int=exact_int,
            use_relative=use_relative,
        )
        if err:
            mismatches.append(err)

    actual_intervals = actual.get("intervals")
    expected_intervals = expected.get("intervals")
    if (actual_intervals is None) != (expected_intervals is None):
        mismatches.append(f"{check_id}: intervals presence mismatch")
    elif actual_intervals is not None and expected_intervals is not None:
        a_iv_keys = set(actual_intervals.keys())
        e_iv_keys = set(expected_intervals.keys())
        if a_iv_keys != e_iv_keys:
            missing = sorted(e_iv_keys - a_iv_keys)
            extra = sorted(a_iv_keys - e_iv_keys)
            mismatches.append(f"{check_id}: interval keys differ (missing={missing}, extra={extra})")
        for key in sorted(a_iv_keys & e_iv_keys):
            for bound in ("low", "high"):
                err = _compare_scalar(
                    actual_intervals[key].get(bound),
                    expected_intervals[key].get(bound),
                    tolerance,
                    f"{check_id}.intervals[{key!r}].{bound}",
                    exact_int=exact_int,
                    use_relative=use_relative,
                )
                if err:
                    mismatches.append(err)

    actual_table = actual.get("table")
    expected_table = expected.get("table")
    if (actual_table is None) != (expected_table is None):
        mismatches.append(f"{check_id}: table presence mismatch")
    elif actual_table is not None and expected_table is not None:
        if actual_table.get("keyColumn") != expected_table.get("keyColumn"):
            mismatches.append(
                f"{check_id}: table keyColumn mismatch (expected {expected_table.get('keyColumn')!r}, got {actual_table.get('keyColumn')!r})"
            )
        if actual_table.get("columns") != expected_table.get("columns"):
            mismatches.append(
                f"{check_id}: table columns mismatch (expected {expected_table.get('columns')!r}, got {actual_table.get('columns')!r})"
            )
        else:
            key_col = expected_table["keyColumn"]
            if len(actual_table["rows"]) != len(expected_table["rows"]):
                mismatches.append(
                    f"{check_id}: table row count mismatch (expected {len(expected_table['rows'])}, got {len(actual_table['rows'])})"
                )
            expected_rows = {_serialize_scalar(r[key_col]): r for r in expected_table["rows"]}
            actual_rows = {_serialize_scalar(r[key_col]): r for r in actual_table["rows"]}
            if set(actual_rows.keys()) != set(expected_rows.keys()):
                missing_rows = sorted(set(expected_rows.keys()) - set(actual_rows.keys()))
                extra_rows = sorted(set(actual_rows.keys()) - set(expected_rows.keys()))
                mismatches.append(f"{check_id}: table row keys differ (missing={missing_rows}, extra={extra_rows})")
            for row_key in sorted(set(actual_rows.keys()) & set(expected_rows.keys())):
                a_row = actual_rows[row_key]
                e_row = expected_rows[row_key]
                a_fields = set(a_row.keys())
                e_fields = set(e_row.keys())
                if a_fields != e_fields:
                    missing_fields = sorted(e_fields - a_fields)
                    extra_fields = sorted(a_fields - e_fields)
                    mismatches.append(
                        f"{check_id}.table[{row_key!r}]: row fields differ (missing={missing_fields}, extra={extra_fields})"
                    )
                for field in sorted(a_fields & e_fields):
                    err = _compare_scalar(
                        a_row[field],
                        e_row[field],
                        tolerance,
                        f"{check_id}.table[{row_key!r}].{field}",
                        exact_int=exact_int,
                        use_relative=use_relative,
                    )
                    if err:
                        mismatches.append(err)

    actual_needs_data = actual.get("needsData")
    expected_needs_data = expected.get("needsData")
    if actual_needs_data != expected_needs_data:
        mismatches.append(
            f"{check_id}: needsData mismatch (expected {expected_needs_data!r}, got {actual_needs_data!r})"
        )

    actual_details = actual.get("details")
    expected_details = expected.get("details")
    if (actual_details is None) != (expected_details is None):
        mismatches.append(f"{check_id}: details presence mismatch")
    elif actual_details is not None and expected_details is not None:
        if ignore_device and isinstance(actual_details, dict) and isinstance(expected_details, dict):
            actual_details_cmp = {
                k: v for k, v in actual_details.items() if not (k == "device" and isinstance(v, str))
            }
            expected_details_cmp = {
                k: v for k, v in expected_details.items() if not (k == "device" and isinstance(v, str))
            }
        else:
            actual_details_cmp = actual_details
            expected_details_cmp = expected_details
        mismatches.extend(
            _compare_json_values(
                actual_details_cmp,
                expected_details_cmp,
                tolerance,
                f"{check_id}.details",
                exact_int=exact_int,
                use_relative=use_relative,
            )
        )

    return mismatches


def _parse_format_spec(spec: str) -> dict[str, Any] | None:
    if spec == "s":
        return {"type": "s"}
    fixed_match = FIXED_OR_PERCENT_RE.match(spec)
    if fixed_match:
        explicit_sign = fixed_match.group(1) == "+"
        thousands_sep = fixed_match.group(2) == ","
        precision_digits = fixed_match.group(3)
        fmt_type = fixed_match.group(4)
        precision: int | None = None
        if precision_digits is not None:
            precision = int(precision_digits)
            if precision < 0 or precision > 6:
                return None
        return {
            "type": fmt_type,
            "precision": precision,
            "explicitSign": explicit_sign,
            "thousandsSep": thousands_sep,
        }
    int_match = INT_FORMAT_RE.match(spec)
    if int_match:
        return {
            "type": "d",
            "precision": 0,
            "explicitSign": int_match.group(1) == "+",
            "thousandsSep": int_match.group(2) == ",",
        }
    general_match = GENERAL_FORMAT_RE.match(spec)
    if general_match:
        precision_digits = general_match.group(3)
        precision = None
        if precision_digits is not None:
            precision = int(precision_digits)
            if precision < 1 or precision > 6:
                return None
        return {
            "type": "g",
            "precision": precision,
            "explicitSign": general_match.group(1) == "+",
            "thousandsSep": general_match.group(2) == ",",
        }
    sci_match = SCIENTIFIC_FORMAT_RE.match(spec)
    if sci_match:
        precision_digits = sci_match.group(2)
        precision = None
        if precision_digits is not None:
            precision = int(precision_digits)
            if precision < 0 or precision > 6:
                return None
        return {
            "type": "e",
            "precision": precision,
            "explicitSign": sci_match.group(1) == "+",
            "thousandsSep": False,
        }
    return None


def _scale_half_away_from_zero(value: int | float, precision: int, extra_power_of_10: int = 0) -> tuple[bool, str]:
    val_f = float(value)
    if not math.isfinite(val_f):
        raise ValueError(f"Cannot format non-finite number: {value!r}")
    if val_f == 0.0:
        return False, ("0" if precision == 0 else "0." + "0" * precision)
    exp_mag = abs(int(math.floor(math.log10(abs(val_f)))))
    with localcontext() as ctx:
        ctx.prec = max(60, exp_mag + abs(extra_power_of_10) + precision + 20)
        dec = Decimal(str(abs(val_f)))
        if extra_power_of_10 != 0:
            dec = dec.scaleb(extra_power_of_10)
        quant = Decimal("1") if precision == 0 else Decimal("1." + "0" * precision)
        rounded = dec.quantize(quant, rounding=ROUND_HALF_UP)
        if rounded == 0:
            return False, ("0" if precision == 0 else "0." + "0" * precision)
        return val_f < 0.0, f"{rounded:.{precision}f}"


def _add_thousands_grouping(unsigned_decimal: str) -> str:
    if "." in unsigned_decimal:
        int_part, frac_part = unsigned_decimal.split(".", 1)
        return f"{int(int_part):,}.{frac_part}"
    return f"{int(unsigned_decimal):,}"


def _apply_formatted_sign(
    unsigned_str: str,
    is_negative_result: bool,
    original_value: float,
    explicit_sign: bool,
) -> str:
    if is_negative_result:
        return f"-{unsigned_str}"
    if explicit_sign and original_value >= 0.0 and not (original_value == 0.0 and math.copysign(1.0, original_value) < 0.0):
        return f"+{unsigned_str}"
    return unsigned_str


def _format_general_numeric(value: int | float, sig_figs: int, explicit_sign: bool, thousands_sep: bool) -> str:
    val_f = float(value)
    if val_f == 0.0:
        return _apply_formatted_sign("0", False, val_f, explicit_sign)
    is_negative = val_f < 0.0
    with localcontext() as ctx:
        ctx.prec = 60
        dec = Decimal(str(abs(val_f))).normalize()
        tup = dec.as_tuple()
        digits = "".join(str(d) for d in tup.digits)
        exp = len(digits) - 1 + int(tup.exponent)
    if len(digits) <= sig_figs:
        rounded_digits = digits
    else:
        kept = digits[:sig_figs]
        next_digit = digits[sig_figs]
        rounded_int = int(kept) + (1 if next_digit >= "5" else 0)
        rounded_digits = str(rounded_int)
        if len(rounded_digits) > sig_figs:
            rounded_digits = rounded_digits[:sig_figs]
            exp += 1
    if exp < -4 or exp >= sig_figs:
        trimmed = rounded_digits.rstrip("0") or "0"
        mantissa = trimmed if len(trimmed) == 1 else f"{trimmed[0]}.{trimmed[1:]}"
        exp_sign = "+" if exp >= 0 else "-"
        unsigned = f"{mantissa}e{exp_sign}{abs(exp)}"
        return _apply_formatted_sign(unsigned, is_negative, val_f, explicit_sign)
    if exp < 0:
        frac = ("0" * (-exp - 1) + rounded_digits).rstrip("0")
        unsigned = f"0.{frac}" if frac else "0"
    else:
        padded = rounded_digits.ljust(exp + 1, "0")
        raw_int = padded[: exp + 1]
        int_part = _add_thousands_grouping(raw_int) if thousands_sep else raw_int
        frac_part = padded[exp + 1 :].rstrip("0")
        unsigned = f"{int_part}.{frac_part}" if frac_part else int_part
    return _apply_formatted_sign(unsigned, is_negative, val_f, explicit_sign)


def _format_scientific_numeric(value: int | float, precision: int, explicit_sign: bool) -> str:
    val_f = float(value)
    if val_f == 0.0:
        mantissa = "0" if precision == 0 else "0." + "0" * precision
        return _apply_formatted_sign(f"{mantissa}e+0", False, val_f, explicit_sign)
    is_negative = val_f < 0.0
    sig_figs = precision + 1
    with localcontext() as ctx:
        ctx.prec = 60
        dec = Decimal(str(abs(val_f))).normalize()
        tup = dec.as_tuple()
        digits = "".join(str(d) for d in tup.digits)
        exp = len(digits) - 1 + int(tup.exponent)
    if len(digits) <= sig_figs:
        rounded_digits = digits.ljust(sig_figs, "0")
    else:
        kept = digits[:sig_figs]
        next_digit = digits[sig_figs]
        rounded_int = int(kept) + (1 if next_digit >= "5" else 0)
        rounded_digits = str(rounded_int)
        if len(rounded_digits) > sig_figs:
            rounded_digits = rounded_digits[:sig_figs]
            exp += 1
    mantissa = rounded_digits if precision == 0 else f"{rounded_digits[0]}.{rounded_digits[1:]}"
    exp_sign = "+" if exp >= 0 else "-"
    return _apply_formatted_sign(f"{mantissa}e{exp_sign}{abs(exp)}", is_negative, val_f, explicit_sign)


def _format_numeric_value(value: int | float, format_spec: dict[str, Any]) -> str:
    val_f = float(value)
    if not math.isfinite(val_f):
        raise ValueError(f"Cannot format non-finite number: {value!r}")
    fmt_type = format_spec["type"]
    explicit_sign = bool(format_spec.get("explicitSign"))
    thousands_sep = bool(format_spec.get("thousandsSep"))
    if fmt_type == "s":
        return _serialize_scalar(value)
    if fmt_type == "f":
        precision = 6 if format_spec.get("precision") is None else int(format_spec["precision"])
        is_neg, unsigned = _scale_half_away_from_zero(value, precision, 0)
        grouped = _add_thousands_grouping(unsigned) if thousands_sep else unsigned
        return _apply_formatted_sign(grouped, is_neg, val_f, explicit_sign)
    if fmt_type == "%":
        precision = 6 if format_spec.get("precision") is None else int(format_spec["precision"])
        is_neg, unsigned = _scale_half_away_from_zero(value, precision, 2)
        grouped = _add_thousands_grouping(unsigned) if thousands_sep else unsigned
        return f"{_apply_formatted_sign(grouped, is_neg, val_f, explicit_sign)}%"
    if fmt_type == "d":
        is_neg, unsigned = _scale_half_away_from_zero(value, 0, 0)
        grouped = _add_thousands_grouping(unsigned) if thousands_sep else unsigned
        return _apply_formatted_sign(grouped, is_neg, val_f, explicit_sign)
    if fmt_type == "g":
        sig_figs = 6 if format_spec.get("precision") is None else int(format_spec["precision"])
        return _format_general_numeric(value, sig_figs, explicit_sign, thousands_sep)
    if fmt_type == "e":
        precision = 6 if format_spec.get("precision") is None else int(format_spec["precision"])
        return _format_scientific_numeric(value, precision, explicit_sign)
    raise ValueError(f"Unsupported format type: {fmt_type!r}")


def _parse_formatted_numeric(
    formatted: Any,
    format_spec: dict[str, Any] | None,
) -> tuple[float, float] | None:
    if not isinstance(formatted, str) or len(formatted) == 0 or formatted != formatted.strip():
        return None
    fmt_type = format_spec["type"] if format_spec is not None else None
    text = formatted.replace(",", "")
    scale = 1.0
    if fmt_type == "%":
        if not text.endswith("%"):
            return None
        text = text[:-1]
        scale = 0.01
    try:
        parsed = float(text) * scale
    except ValueError:
        return None
    if not math.isfinite(parsed):
        return None
    half_ulp = 0.0
    if fmt_type == "f":
        precision = 6 if format_spec is None or format_spec.get("precision") is None else int(format_spec["precision"])
        half_ulp = 0.5 * (10.0 ** (-precision))
    elif fmt_type == "%":
        precision = 6 if format_spec is None or format_spec.get("precision") is None else int(format_spec["precision"])
        half_ulp = 0.5 * (10.0 ** (-(precision + 2)))
    elif fmt_type == "d":
        half_ulp = 0.5
    elif fmt_type == "g":
        sig_figs = 6 if format_spec is None or format_spec.get("precision") is None else int(format_spec["precision"])
        if parsed != 0.0:
            half_ulp = 0.5 * (10.0 ** (math.floor(math.log10(abs(parsed))) - sig_figs + 1))
    elif fmt_type == "e":
        precision = 6 if format_spec is None or format_spec.get("precision") is None else int(format_spec["precision"])
        if parsed != 0.0:
            half_ulp = 0.5 * (10.0 ** (math.floor(math.log10(abs(parsed))) - precision))
    return parsed, half_ulp


def _lookup_binding_raw_value(
    result: dict[str, Any] | None,
    binding_meta: dict[str, Any],
) -> tuple[bool, Any]:
    if not isinstance(result, dict):
        return False, None
    if binding_meta["kind"] == "table":
        table = result.get("table")
        if not isinstance(table, dict):
            return False, None
        key_col = table.get("keyColumn")
        cols = table.get("columns", [])
        col = binding_meta["col"]
        row_key = binding_meta["row_key"]
        if key_col not in cols or col not in cols:
            return False, None
        matched_row = None
        seen_keys: set[str] = set()
        for row in table.get("rows", []):
            k = row.get(key_col)
            if k is None:
                return False, None
            k_str = _serialize_scalar(k)
            if k_str in seen_keys:
                return False, None
            seen_keys.add(k_str)
            if k_str == row_key:
                matched_row = row
        if matched_row is None or matched_row.get(col) is None:
            return False, None
        return True, matched_row[col]
    metrics = result.get("metrics", {})
    metric_key = binding_meta["metric_key"]
    if not isinstance(metrics, dict) or metric_key not in metrics:
        return False, None
    return True, metrics[metric_key]


def _collect_shared_competing_boundaries(
    claim: dict[str, Any],
    metric: str,
    all_claims: list[dict[str, Any]],
) -> set[float]:
    shared: set[float] = set()
    group_id = claim.get("competingGroupId")
    if not isinstance(group_id, str) or not group_id.strip():
        return shared
    own_bounds: set[float] = set()
    for link in claim.get("evidence", []):
        if not isinstance(link, dict):
            continue
        pred = link.get("predicts")
        if not isinstance(pred, dict) or pred.get("metric") != metric:
            continue
        low = pred.get("low")
        high = pred.get("high")
        if _is_number(low) and math.isfinite(float(low)):
            own_bounds.add(float(low))
        if _is_number(high) and math.isfinite(float(high)):
            own_bounds.add(float(high))
    if not own_bounds:
        return shared
    claim_id = claim.get("id")
    for other in all_claims:
        if not isinstance(other, dict):
            continue
        if other.get("id") == claim_id:
            continue
        if isinstance(other.get("retiredAt"), str) and other["retiredAt"].strip():
            continue
        if other.get("competingGroupId") != group_id:
            continue
        for other_link in other.get("evidence", []):
            if not isinstance(other_link, dict):
                continue
            pred = other_link.get("predicts")
            if not isinstance(pred, dict) or pred.get("metric") != metric:
                continue
            other_low = pred.get("low")
            other_high = pred.get("high")
            if _is_number(other_low) and math.isfinite(float(other_low)) and float(other_low) in own_bounds:
                shared.add(float(other_low))
            if _is_number(other_high) and math.isfinite(float(other_high)) and float(other_high) in own_bounds:
                shared.add(float(other_high))
    return shared


def _grade_interval_prediction(
    interval: dict[str, Any],
    prediction: dict[str, Any],
    shared_boundary_values: set[float] | None = None,
) -> str:
    iv_low = float(interval["low"])
    iv_high = float(interval["high"])
    raw_pred_low = prediction.get("low")
    raw_pred_high = prediction.get("high")
    pred_low = float(raw_pred_low) if _is_number(raw_pred_low) else -math.inf
    pred_high = float(raw_pred_high) if _is_number(raw_pred_high) else math.inf
    if iv_high < pred_low or iv_low > pred_high:
        return "contradicts"
    if (
        shared_boundary_values
        and iv_low == iv_high
        and pred_low < pred_high
        and (iv_low == pred_low or iv_high == pred_high)
        and iv_low in shared_boundary_values
    ):
        return "inconclusive"
    if iv_low >= pred_low and iv_high <= pred_high:
        return "supports"
    return "inconclusive"


def _verify_prediction_graded_verdicts(
    claims: list[dict[str, Any]],
    reproduced_results: dict[str, dict[str, Any]],
    expected_results: dict[str, dict[str, Any]],
    skipped_failed_ids: set[str],
) -> list[str]:
    errors: list[str] = []
    for claim in claims:
        if not isinstance(claim, dict):
            continue
        is_retired = isinstance(claim.get("retiredAt"), str) and len(claim["retiredAt"].strip()) > 0
        if is_retired:
            continue
        claim_id = claim.get("id", "<unknown>")
        for link in claim.get("evidence", []):
            if not isinstance(link, dict):
                continue
            pred = link.get("predicts")
            if not isinstance(pred, dict):
                continue
            cid = link.get("checkId")
            if not isinstance(cid, str) or cid in skipped_failed_ids:
                continue
            actual_res = reproduced_results.get(cid)
            expected_res = expected_results.get(cid)
            if actual_res is None or expected_res is None:
                continue
            metric = pred.get("metric")
            if not isinstance(metric, str) or not metric.strip():
                errors.append(f"claim {claim_id}: evidence link for {cid!r} has invalid predicts.metric {metric!r}")
                continue
            shared_boundaries = _collect_shared_competing_boundaries(claim, metric, claims)

            def _grade_payload(payload: dict[str, Any]) -> str:
                verdict = payload.get("verdict")
                if verdict in ("failed", "stale"):
                    return str(verdict)
                intervals = payload.get("intervals")
                if not isinstance(intervals, dict) or metric not in intervals or not isinstance(intervals[metric], dict):
                    return "inconclusive"
                return _grade_interval_prediction(intervals[metric], pred, shared_boundaries)

            expected_graded = _grade_payload(expected_res)
            actual_graded = _grade_payload(actual_res)
            if actual_graded != expected_graded:
                errors.append(
                    f"claim {claim_id}: prediction-graded verdict mismatch for check {cid!r} metric {metric!r} "
                    f"(expected {expected_graded!r}, got {actual_graded!r})"
                )
    return errors


def _verify_claim_live_values(
    claims: list[dict[str, Any]],
    reproduced_results: dict[str, dict[str, Any]],
    expected_results: dict[str, dict[str, Any]],
    manifest_claims_by_id: dict[str, dict[str, Any]],
    skipped_failed_ids: set[str],
    check_tolerances: dict[str, float],
    checks_with_verify_tol: set[str],
    default_tolerance: float,
) -> tuple[list[dict[str, Any]], list[str]]:
    resolved: list[dict[str, Any]] = []
    errors: list[str] = []

    for claim in claims:
        claim_id = claim.get("id", "<unknown>")
        text = claim.get("text", "")
        is_retired = isinstance(claim.get("retiredAt"), str) and len(claim["retiredAt"].strip()) > 0
        linked_ids = {link.get("checkId") for link in claim.get("evidence", []) if isinstance(link, dict)}
        rendered_parts: list[str] = []
        static_segments: list[str] = []
        claim_bindings: list[dict[str, str]] = []
        binding_metas: list[dict[str, Any]] = []
        claim_had_error = False
        retired_skipped_ref = False

        pos = 0
        while pos < len(text):
            open_idx = text.find("{{", pos)
            if open_idx == -1:
                tail = text[pos:]
                rendered_parts.append(tail)
                static_segments.append(tail)
                break
            prefix_seg = text[pos:open_idx]
            rendered_parts.append(prefix_seg)
            static_segments.append(prefix_seg)
            close_idx = text.find("}}", open_idx + 2)
            next_open = text.find("{{", open_idx + 2)
            if close_idx == -1:
                errors.append(f"claim {claim_id}: unclosed live value placeholder {text[open_idx:]!r}")
                claim_had_error = True
                break
            if next_open != -1 and next_open < close_idx:
                errors.append(f"claim {claim_id}: nested/unclosed placeholder {text[open_idx:next_open]!r}")
                claim_had_error = True
                pos = next_open
                continue

            raw = text[open_idx : close_idx + 2]
            body = text[open_idx + 2 : close_idx]
            pos = close_idx + 2

            if len(body) == 0 or "\\n" in body or "\\r" in body or body != body.strip():
                errors.append(f"claim {claim_id}: malformed placeholder {raw!r}")
                claim_had_error = True
                continue
            colon_idx = body.find(":")
            if colon_idx == -1:
                errors.append(f"claim {claim_id}: missing ':' in placeholder {raw!r}")
                claim_had_error = True
                continue

            check_id = body[:colon_idx]
            expr = body[colon_idx + 1 :]
            if not ID_RE.match(check_id):
                errors.append(f"claim {claim_id}: invalid checkId in {raw!r}")
                claim_had_error = True
                continue
            if check_id not in linked_ids:
                errors.append(f"claim {claim_id}: unlinked checkId {check_id!r} in {raw!r}")
                claim_had_error = True
                continue

            result = reproduced_results.get(check_id)
            if result is None or result.get("verdict") == "failed":
                if is_retired and check_id in skipped_failed_ids:
                    retired_skipped_ref = True
                    continue
                errors.append(f"claim {claim_id}: check {check_id!r} has no valid reproduced result for {raw!r}")
                claim_had_error = True
                continue

            parsed_format_spec: dict[str, Any] | None = None
            raw_val: Any = None
            key_label = ""
            lookup_meta: dict[str, Any] = {}

            if expr.startswith("table["):
                match = TABLE_EXPR_RE.match(expr)
                if not match:
                    errors.append(f"claim {claim_id}: invalid table reference {raw!r}")
                    claim_had_error = True
                    continue
                row_key, col, fmt_spec = match.group(1), match.group(2), match.group(3)
                if not row_key.strip():
                    errors.append(f"claim {claim_id}: empty table row key in {raw!r}")
                    claim_had_error = True
                    continue
                if fmt_spec is not None:
                    parsed_format_spec = _parse_format_spec(fmt_spec)
                    if parsed_format_spec is None:
                        errors.append(f"claim {claim_id}: invalid format specifier {fmt_spec!r} in {raw!r}")
                        claim_had_error = True
                        continue
                table = result.get("table")
                if not isinstance(table, dict):
                    errors.append(f"claim {claim_id}: check {check_id!r} has no table for {raw!r}")
                    claim_had_error = True
                    continue
                key_col = table.get("keyColumn")
                cols = table.get("columns", [])
                if key_col not in cols or col not in cols:
                    errors.append(f"claim {claim_id}: column {col!r} not in table for {raw!r}")
                    claim_had_error = True
                    continue
                matched_row = None
                seen_keys: set[str] = set()
                duplicate_key = False
                for row in table.get("rows", []):
                    k = row.get(key_col)
                    if k is None:
                        duplicate_key = True
                        break
                    k_str = _serialize_scalar(k)
                    if k_str in seen_keys:
                        duplicate_key = True
                        break
                    seen_keys.add(k_str)
                    if k_str == row_key:
                        matched_row = row
                if duplicate_key or matched_row is None or matched_row.get(col) is None:
                    errors.append(f"claim {claim_id}: table lookup failed for {raw!r}")
                    claim_had_error = True
                    continue
                raw_val = matched_row[col]
                key_label = f"table[{row_key}].{col}"
                lookup_meta = {"kind": "table", "row_key": row_key, "col": col}
            else:
                match = METRIC_EXPR_RE.match(expr)
                if not match:
                    errors.append(f"claim {claim_id}: invalid metric reference {raw!r}")
                    claim_had_error = True
                    continue
                metric_key, fmt_spec = match.group(1), match.group(2)
                if fmt_spec is not None:
                    parsed_format_spec = _parse_format_spec(fmt_spec)
                    if parsed_format_spec is None:
                        errors.append(f"claim {claim_id}: invalid format specifier {fmt_spec!r} in {raw!r}")
                        claim_had_error = True
                        continue
                metrics = result.get("metrics", {})
                if metric_key not in metrics:
                    errors.append(f"claim {claim_id}: missing metric {metric_key!r} for {raw!r}")
                    claim_had_error = True
                    continue
                raw_val = metrics[metric_key]
                key_label = metric_key
                lookup_meta = {"kind": "metric", "metric_key": metric_key}

            if _is_number(raw_val):
                if not math.isfinite(float(raw_val)):
                    errors.append(f"claim {claim_id}: non-finite value for {raw!r}")
                    claim_had_error = True
                    continue
                formatted = (
                    _format_numeric_value(raw_val, parsed_format_spec)
                    if parsed_format_spec is not None
                    else _serialize_scalar(raw_val)
                )
            else:
                if parsed_format_spec is not None and parsed_format_spec["type"] != "s":
                    errors.append(f"claim {claim_id}: numeric format specifier used on non-numeric value for {raw!r}")
                    claim_had_error = True
                    continue
                formatted = _serialize_scalar(raw_val)

            rendered_parts.append(formatted)
            binding_entry = {
                "raw": raw,
                "checkId": check_id,
                "key": key_label,
                "formatted": formatted,
            }
            claim_bindings.append(binding_entry)
            binding_metas.append(
                {
                    **lookup_meta,
                    "raw_val": raw_val,
                    "is_numeric": _is_number(raw_val),
                    "format_spec": parsed_format_spec,
                }
            )
            resolved.append(
                {
                    "claimId": claim_id,
                    **binding_entry,
                }
            )
        else:
            static_segments.append("")

        expected_claim = manifest_claims_by_id.get(claim_id)
        if expected_claim is None:
            errors.append(f"claim {claim_id}: missing from expected/manifest.json")
        elif not claim_had_error and not retired_skipped_ref:
            expected_rendered = expected_claim.get("renderedText")
            expected_bindings = expected_claim.get("bindings", [])
            claim_has_verify_tol = any(b["checkId"] in checks_with_verify_tol for b in claim_bindings)

            if not claim_has_verify_tol:
                rendered_text = "".join(rendered_parts)
                if rendered_text != expected_rendered:
                    errors.append(
                        f"claim {claim_id}: rendered text mismatch (expected {expected_rendered!r}, got {rendered_text!r})"
                    )
                if claim_bindings != expected_bindings:
                    errors.append(
                        f"claim {claim_id}: resolved bindings mismatch (expected {expected_bindings!r}, got {claim_bindings!r})"
                    )
            else:
                if not isinstance(expected_bindings, list) or len(claim_bindings) != len(expected_bindings):
                    errors.append(
                        f"claim {claim_id}: resolved bindings count mismatch (expected {expected_bindings!r}, got {claim_bindings!r})"
                    )
                    continue
                if len(static_segments) != len(claim_bindings) + 1:
                    errors.append(f"claim {claim_id}: internal static segment alignment error")
                    continue

                bindings_ok = True
                for idx, (actual_b, meta, expected_b) in enumerate(zip(claim_bindings, binding_metas, expected_bindings)):
                    if not isinstance(expected_b, dict):
                        errors.append(f"claim {claim_id}: malformed expected binding at index {idx}: {expected_b!r}")
                        bindings_ok = False
                        continue
                    if (
                        actual_b["raw"] != expected_b.get("raw")
                        or actual_b["checkId"] != expected_b.get("checkId")
                        or actual_b["key"] != expected_b.get("key")
                    ):
                        errors.append(
                            f"claim {claim_id}: binding metadata mismatch at index {idx} "
                            f"(expected {expected_b!r}, got {actual_b!r})"
                        )
                        bindings_ok = False
                        continue
                    cid = actual_b["checkId"]
                    if not meta["is_numeric"] or cid not in checks_with_verify_tol:
                        if actual_b["formatted"] != expected_b.get("formatted"):
                            errors.append(
                                f"claim {claim_id}: binding {actual_b['raw']!r} mismatch "
                                f"(expected {expected_b.get('formatted')!r}, got {actual_b['formatted']!r})"
                            )
                            bindings_ok = False
                        continue

                    actual_num = float(meta["raw_val"])
                    eff_tol = check_tolerances.get(cid, default_tolerance)
                    use_relative = cid in checks_with_verify_tol
                    found_expected, expected_raw_val = _lookup_binding_raw_value(expected_results.get(cid), meta)
                    if not found_expected or not _is_number(expected_raw_val) or not math.isfinite(float(expected_raw_val)):
                        errors.append(
                            f"claim {claim_id}: missing numeric expected result for binding {actual_b['raw']!r}"
                        )
                        bindings_ok = False
                        continue
                    expected_num = float(expected_raw_val)
                    max_delta = eff_tol + (1e-6 * abs(expected_num) if use_relative else 0.0)
                    if abs(actual_num - expected_num) > max_delta:
                        errors.append(
                            f"claim {claim_id}: numeric binding {actual_b['raw']!r} exceeded tolerance "
                            f"(expected {expected_num!r}, got {actual_num!r}, diff {abs(actual_num - expected_num):.3e} > tol {max_delta:.3e})"
                        )
                        bindings_ok = False
                        continue

                    parsed_expected_fmt = _parse_formatted_numeric(expected_b.get("formatted"), meta["format_spec"])
                    if parsed_expected_fmt is None:
                        errors.append(
                            f"claim {claim_id}: non-numeric expected formatted binding for {actual_b['raw']!r}: {expected_b.get('formatted')!r}"
                        )
                        bindings_ok = False
                        continue
                    expected_fmt_num, half_ulp = parsed_expected_fmt
                    fmt_tol = eff_tol + (1e-6 * abs(expected_fmt_num) if use_relative else 0.0) + half_ulp
                    if abs(actual_num - expected_fmt_num) > fmt_tol:
                        errors.append(
                            f"claim {claim_id}: formatted binding {actual_b['raw']!r} exceeded tolerance "
                            f"(expected formatted {expected_b.get('formatted')!r}, got {actual_b['formatted']!r})"
                        )
                        bindings_ok = False

                if bindings_ok:
                    reconstructed_parts: list[str] = [static_segments[0]]
                    for idx, expected_b in enumerate(expected_bindings):
                        reconstructed_parts.append(str(expected_b.get("formatted", "")))
                        reconstructed_parts.append(static_segments[idx + 1])
                    reconstructed_expected = "".join(reconstructed_parts)
                    if reconstructed_expected != expected_rendered:
                        errors.append(
                            f"claim {claim_id}: static claim text mismatch "
                            f"(expected {expected_rendered!r}, reconstructed {reconstructed_expected!r})"
                        )

    return resolved, errors


def _publish_check_output(out_dest: Path, tmp_out: Path, actual_payload: dict[str, Any]) -> None:
    if out_dest.exists():
        shutil.rmtree(out_dest)
    out_dest.mkdir(parents=True, exist_ok=True)
    shutil.copy2(tmp_out / "result.json", out_dest / "result.json")
    fig_rel = actual_payload.get("figurePath")
    if isinstance(fig_rel, str):
        fig_src = _resolve_inside(tmp_out, fig_rel, "figurePath")
        fig_dst = out_dest / Path(*fig_rel.split("/"))
        fig_dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(fig_src, fig_dst)


def main() -> int:
    parser = argparse.ArgumentParser(description="Verify and reproduce all checks in a Deep Dive v2 bundle.")
    parser.add_argument(
        "--tolerance",
        type=float,
        default=DEFAULT_TOLERANCE,
        help="Absolute numeric tolerance for metric and table verification.",
    )
    parser.add_argument(
        "--env-python",
        action="append",
        default=[],
        metavar="CHECK_ID=PATH",
        help="Override the Python interpreter for a specific check (repeatable, e.g. --env-python chk-torch=/path/to/venv/bin/python).",
    )
    args = parser.parse_args()
    if not math.isfinite(args.tolerance) or args.tolerance < 0:
        sys.stderr.write(f"ERROR: --tolerance must be a finite non-negative number (got {args.tolerance!r})\\n")
        return 1

    env_python_overrides: dict[str, str] = {}
    for entry in args.env_python:
        if "=" not in entry:
            sys.stderr.write(f"ERROR: --env-python must use CHECK_ID=PATH format (got {entry!r})\\n")
            return 1
        override_cid, override_py = entry.split("=", 1)
        override_cid = override_cid.strip()
        override_py = override_py.strip()
        if not ID_RE.match(override_cid) or not override_py:
            sys.stderr.write(f"ERROR: --env-python must specify a valid CHECK_ID=PATH (got {entry!r})\\n")
            return 1
        # Resolve relative paths against caller cwd without dereferencing venv bin/python symlinks.
        if os.sep in override_py or (os.altsep is not None and os.altsep in override_py):
            override_py = os.path.abspath(override_py)
        else:
            found_py = shutil.which(override_py)
            if found_py is not None:
                override_py = os.path.abspath(found_py)
        env_python_overrides[override_cid] = override_py

    bundle_dir = Path(__file__).resolve().parent
    sources_dir = bundle_dir / "sources"
    checks_dir = bundle_dir / "checks"
    expected_dir = bundle_dir / "expected"

    errors: list[str] = []
    verified_sources: dict[str, str] = {}
    verified_checks: list[dict[str, Any]] = []
    reproduced_results: dict[str, dict[str, Any]] = {}
    expected_results: dict[str, dict[str, Any]] = {}

    try:
        json.loads((bundle_dir / "project.json").read_text(encoding="utf-8"))
        claims_doc = json.loads((bundle_dir / "claims.json").read_text(encoding="utf-8"))
        claims = claims_doc.get("claims", [])
        if not isinstance(claims, list):
            raise ValueError("claims.json 'claims' must be a list")
        manifest_path = expected_dir / "manifest.json"
        if not manifest_path.is_file() or manifest_path.is_symlink():
            raise ValueError("Missing expected/manifest.json")
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        if not isinstance(manifest, dict):
            raise ValueError("expected/manifest.json must contain a JSON object")
        manifest_sources = manifest.get("exportedSources")
        manifest_reference_raw = manifest.get("referenceSources", [])
        manifest_checks = manifest.get("checks")
        manifest_claims = manifest.get("claims")
        manifest_skipped_raw = manifest.get("skippedFailedChecks", [])
        if not isinstance(manifest_sources, dict) or not isinstance(manifest_checks, list) or not isinstance(manifest_claims, list):
            raise ValueError("expected/manifest.json missing exportedSources, checks, or claims")
        if not isinstance(manifest_reference_raw, list):
            raise ValueError("expected/manifest.json referenceSources must be a list")
        if not isinstance(manifest_skipped_raw, list):
            raise ValueError("expected/manifest.json skippedFailedChecks must be a list")
        reference_sources_by_rel: dict[str, dict[str, Any]] = {}
        for entry in manifest_reference_raw:
            if not isinstance(entry, dict):
                raise ValueError(f"expected/manifest.json contains invalid referenceSources entry: {entry!r}")
            ref_rel = _assert_safe_rel_path(entry.get("relPath"), "manifest.referenceSources.relPath")
            ref_url = entry.get("finalUrl")
            ref_hash = entry.get("sha256")
            if not isinstance(ref_url, str) or not ref_url.strip():
                raise ValueError(f"expected/manifest.json referenceSources[{ref_rel!r}] missing finalUrl")
            if not isinstance(ref_hash, str) or not ref_hash.strip():
                raise ValueError(f"expected/manifest.json referenceSources[{ref_rel!r}] missing sha256")
            if ref_rel in reference_sources_by_rel:
                raise ValueError(f"expected/manifest.json contains duplicate referenceSources entry {ref_rel!r}")
            reference_sources_by_rel[ref_rel] = entry
        skipped_failed_ids: set[str] = set()
        for entry in manifest_skipped_raw:
            if not isinstance(entry, dict) or not isinstance(entry.get("id"), str) or not ID_RE.match(entry["id"]):
                raise ValueError(f"expected/manifest.json contains invalid skippedFailedChecks entry: {entry!r}")
            skipped_failed_ids.add(entry["id"])
    except Exception as exc:
        report = {"ok": False, "tolerance": args.tolerance, "errors": [f"Failed to load bundle metadata: {exc}"]}
        print(json.dumps(report, indent=2))
        sys.stderr.write(f"ERROR: Failed to load bundle metadata: {exc}\\n")
        return 1

    expected_lock_hash = manifest.get("requirementsLockHash")
    if expected_lock_hash is not None:
        if not isinstance(expected_lock_hash, str) or not expected_lock_hash.strip():
            errors.append("manifest: invalid requirementsLockHash")
        else:
            lock_path = bundle_dir / "${REQUIREMENTS_LOCK_FILE}"
            if not lock_path.is_file() or lock_path.is_symlink():
                errors.append("manifest: missing ${REQUIREMENTS_LOCK_FILE}")
            else:
                actual_lock_hash = _sha256_file(lock_path)
                if actual_lock_hash != expected_lock_hash:
                    errors.append(
                        f"manifest: SHA-256 mismatch for ${REQUIREMENTS_LOCK_FILE} (expected {expected_lock_hash}, got {actual_lock_hash})"
                    )

    # Step 1a: Verify EVERY exported source file in expected/manifest.json (including upstream lineage sources).
    for src_rel in sorted(manifest_sources.keys()):
        expected_hash = manifest_sources[src_rel]
        if not isinstance(expected_hash, str) or not expected_hash:
            errors.append(f"manifest.exportedSources[{src_rel!r}]: invalid expected hash")
            continue
        try:
            src_path = _resolve_inside(sources_dir, src_rel, f"manifest.source({src_rel})")
        except Exception as exc:
            errors.append(f"manifest: invalid source path {src_rel!r}: {exc}")
            continue
        if not src_path.is_file():
            errors.append(f"manifest: missing exported source file sources/{src_rel}")
            continue
        actual_hash = _sha256_file(src_path)
        if actual_hash != expected_hash:
            errors.append(
                f"manifest: SHA-256 mismatch for sources/{src_rel} (expected {expected_hash}, got {actual_hash})"
            )
            continue
        verified_sources[src_rel] = actual_hash

    # Step 1a-ref: Verify external referenceSources gracefully (not_bundled when absent; hash-checked when supplied).
    reference_source_statuses: list[dict[str, Any]] = []
    for ref_rel in sorted(reference_sources_by_rel.keys()):
        ref_entry = reference_sources_by_rel[ref_rel]
        expected_hash = ref_entry["sha256"]
        final_url = ref_entry["finalUrl"]
        try:
            src_path = _resolve_inside(sources_dir, ref_rel, f"manifest.referenceSource({ref_rel})")
        except Exception as exc:
            errors.append(f"manifest: invalid reference source path {ref_rel!r}: {exc}")
            continue
        if not src_path.is_file():
            reference_source_statuses.append(
                {
                    "relPath": ref_rel,
                    "status": "not_bundled",
                    "finalUrl": final_url,
                    "sha256": expected_hash,
                }
            )
            continue
        actual_hash = _sha256_file(src_path)
        if actual_hash != expected_hash:
            errors.append(
                f"manifest: SHA-256 mismatch for reference source sources/{ref_rel} (expected {expected_hash}, got {actual_hash})"
            )
            reference_source_statuses.append(
                {
                    "relPath": ref_rel,
                    "status": "hash_mismatch",
                    "finalUrl": final_url,
                    "sha256": expected_hash,
                    "actualSha256": actual_hash,
                }
            )
            continue
        verified_sources[ref_rel] = actual_hash
        reference_source_statuses.append(
            {
                "relPath": ref_rel,
                "status": "verified",
                "finalUrl": final_url,
                "sha256": expected_hash,
            }
        )

    # Step 1b: Validate complete check and claim inventory against expected/manifest.json.
    manifest_checks_by_id: dict[str, dict[str, Any]] = {}
    check_tolerances: dict[str, float] = {}
    checks_with_verify_tol: set[str] = set()
    for entry in manifest_checks:
        if not isinstance(entry, dict) or not isinstance(entry.get("id"), str):
            errors.append(f"manifest: invalid check entry {entry!r}")
            continue
        cid = entry["id"]
        if not ID_RE.match(cid):
            errors.append(f"manifest: invalid check id {cid!r}")
            continue
        if cid in manifest_checks_by_id:
            errors.append(f"manifest: duplicate check id {cid!r}")
            continue
        kind = entry.get("kind")
        if kind not in ("data", "passage"):
            errors.append(f"manifest: unsupported check kind {kind!r} for {cid!r}")
            continue
        manifest_verdict = entry.get("verdict")
        if not isinstance(manifest_verdict, str) or manifest_verdict not in VALID_RESULT_VERDICTS:
            errors.append(f"manifest: invalid verdict {manifest_verdict!r} for {cid!r}")
            continue
        check_tol = args.tolerance
        check_env = entry.get("environment")
        if isinstance(check_env, dict) and check_env.get("verifyTolerance") is not None:
            verify_tol = check_env.get("verifyTolerance")
            if not (_is_number(verify_tol) and math.isfinite(float(verify_tol)) and 0.0 < float(verify_tol) <= 0.1):
                errors.append(
                    f"manifest: {cid} environment.verifyTolerance must be a finite number in (0, 0.1] (got {verify_tol!r})"
                )
                continue
            check_tol = max(args.tolerance, float(verify_tol))
            checks_with_verify_tol.add(cid)
        check_tolerances[cid] = check_tol
        manifest_checks_by_id[cid] = entry

    manifest_claims_by_id: dict[str, dict[str, Any]] = {}
    for entry in manifest_claims:
        if not isinstance(entry, dict) or not isinstance(entry.get("id"), str):
            errors.append(f"manifest: invalid claim entry {entry!r}")
            continue
        manifest_claims_by_id[entry["id"]] = entry

    claim_ids_in_doc = {c.get("id") for c in claims if isinstance(c, dict) and isinstance(c.get("id"), str)}
    if claim_ids_in_doc != set(manifest_claims_by_id.keys()):
        missing_c = sorted(set(manifest_claims_by_id.keys()) - claim_ids_in_doc)
        extra_c = sorted(claim_ids_in_doc - set(manifest_claims_by_id.keys()))
        errors.append(f"claims.json inventory mismatch against manifest (missing={missing_c}, extra={extra_c})")

    for claim in claims:
        claim_id = claim.get("id", "<unknown>")
        for link in claim.get("evidence", []):
            if not isinstance(link, dict) or not isinstance(link.get("checkId"), str):
                errors.append(f"claim {claim_id}: malformed evidence link {link!r}")
                continue
            ref_cid = link["checkId"]
            if ref_cid not in manifest_checks_by_id and ref_cid not in skipped_failed_ids:
                errors.append(f"claim {claim_id}: evidence checkId {ref_cid!r} missing from expected/manifest.json")

    checks_by_id: dict[str, dict[str, Any]] = {}
    if not checks_dir.is_dir():
        errors.append("Missing checks/ directory in bundle")
    else:
        discovered_dirs = sorted((p for p in checks_dir.iterdir() if p.is_dir()), key=lambda p: p.name)
        discovered_names = {p.name for p in discovered_dirs}
        missing_checks = sorted(set(manifest_checks_by_id.keys()) - discovered_names)
        extra_checks = sorted(discovered_names - set(manifest_checks_by_id.keys()))
        if missing_checks:
            errors.append(f"Missing expected check directories in checks/: {missing_checks}")
        if extra_checks:
            errors.append(f"Unexpected check directories not listed in manifest: {extra_checks}")

        for entry in discovered_dirs:
            check_json = entry / "check.json"
            if not check_json.is_file() or check_json.is_symlink():
                errors.append(f"Check directory {entry.name!r} is missing check.json")
                continue
            try:
                check = json.loads(check_json.read_text(encoding="utf-8"))
            except Exception as exc:
                errors.append(f"Check {entry.name!r}: invalid check.json: {exc}")
                continue
            if check.get("id") != entry.name:
                errors.append(f"Check directory {entry.name!r} does not match check.id {check.get('id')!r}")
                continue
            checks_by_id[entry.name] = check

    # Step 1c: Verify every check's declared inputs, script.py, params.json, and passage source hashes.
    ordered_checks: list[tuple[str, dict[str, Any], dict[str, Any]]] = []
    for cid in sorted(manifest_checks_by_id.keys()):
        manifest_entry = manifest_checks_by_id[cid]
        check = checks_by_id.get(cid)
        if check is None:
            continue
        kind = check.get("kind")
        if kind != manifest_entry["kind"]:
            errors.append(f"{cid}: kind mismatch (manifest={manifest_entry['kind']!r}, check.json={kind!r})")
            continue
        if kind == "data":
            last_run = check.get("lastRun")
            if not isinstance(last_run, dict) or not isinstance(last_run.get("inputHashes"), dict):
                errors.append(f"{cid}: missing lastRun.inputHashes")
                continue
            recorded_hashes: dict[str, str] = last_run["inputHashes"]
            required_inputs = set(check.get("declaredInputs", [])) | set(recorded_hashes.keys())
            for src_rel in sorted(required_inputs):
                if src_rel not in recorded_hashes:
                    errors.append(f"{cid}: declared input {src_rel!r} missing from lastRun.inputHashes")
                    continue
                try:
                    src_path = _resolve_inside(sources_dir, src_rel, f"{cid}.source({src_rel})")
                except Exception as exc:
                    errors.append(f"{cid}: invalid source path {src_rel!r}: {exc}")
                    continue
                if not src_path.is_file():
                    errors.append(f"{cid}: missing source file sources/{src_rel}")
                    continue
                actual_hash = _sha256_file(src_path)
                expected_hash = recorded_hashes[src_rel]
                if actual_hash != expected_hash:
                    errors.append(
                        f"{cid}: SHA-256 mismatch for sources/{src_rel} (expected {expected_hash}, got {actual_hash})"
                    )
                    continue
                verified_sources[src_rel] = actual_hash

            check_prefix = f"checks/{cid}/"
            script_rel = check.get("scriptPath") or f"{check_prefix}script.py"
            params_rel = check.get("paramsPath") or f"{check_prefix}params.json"
            out_rel = check.get("outDir") or f"{check_prefix}out"
            try:
                for field_name, rel_val in (
                    ("scriptPath", script_rel),
                    ("paramsPath", params_rel),
                    ("outDir", out_rel),
                ):
                    safe_val = _assert_safe_rel_path(rel_val, f"{cid}.{field_name}")
                    if not safe_val.startswith(check_prefix):
                        raise ValueError(f"{field_name} must reside under {check_prefix!r} (got {safe_val!r})")
                script_src = _resolve_inside(bundle_dir, script_rel, f"{cid}.scriptPath")
                params_src = _resolve_inside(bundle_dir, params_rel, f"{cid}.paramsPath")
            except Exception as exc:
                errors.append(f"{cid}: unsafe check path: {exc}")
                continue
            if not script_src.is_file():
                errors.append(f"{cid}: missing script file {script_rel}")
                continue
            if not params_src.is_file():
                errors.append(f"{cid}: missing params file {params_rel}")
                continue
            actual_script_hash = _sha256_file(script_src)
            expected_script_hash = manifest_entry.get("scriptHash")
            if actual_script_hash != expected_script_hash:
                errors.append(
                    f"{cid}: SHA-256 mismatch for {script_rel} (expected {expected_script_hash}, got {actual_script_hash})"
                )
            elif last_run.get("scriptHash") != actual_script_hash:
                errors.append(
                    f"{cid}: {script_rel} hash does not match check.json lastRun.scriptHash"
                )
            actual_params_hash = _sha256_file(params_src)
            expected_params_hash = manifest_entry.get("paramsHash")
            if actual_params_hash != expected_params_hash:
                errors.append(
                    f"{cid}: SHA-256 mismatch for {params_rel} (expected {expected_params_hash}, got {actual_params_hash})"
                )
            elif last_run.get("paramsHash") != actual_params_hash:
                errors.append(
                    f"{cid}: {params_rel} hash does not match check.json lastRun.paramsHash"
                )
            if check.get("verdict") != manifest_entry.get("verdict"):
                errors.append(
                    f"{cid}: check.json verdict mismatch against manifest (expected {manifest_entry.get('verdict')!r}, got {check.get('verdict')!r})"
                )
            env_spec = check.get("environment") if isinstance(check.get("environment"), dict) else {}
            has_extra_pip = isinstance(env_spec.get("pipPackages"), list) and len(env_spec.get("pipPackages")) > 0
            has_extra_conda = isinstance(env_spec.get("condaPackages"), list) and len(env_spec.get("condaPackages")) > 0
            has_extra_env = has_extra_pip or has_extra_conda
            for env_field, hash_field, required_for_check in (
                ("resolvedLockFile", "resolvedLockHash", has_extra_env),
                ("condaEnvFile", "condaEnvHash", has_extra_conda),
            ):
                env_rel = manifest_entry.get(env_field)
                expected_env_hash = manifest_entry.get(hash_field)
                recorded_run_hash = last_run.get(hash_field)
                if env_rel is None:
                    if required_for_check:
                        errors.append(f"{cid}: custom environment check missing required {env_field} in manifest")
                    elif expected_env_hash is not None:
                        errors.append(f"{cid}: manifest specifies {hash_field} without {env_field}")
                    elif recorded_run_hash is not None:
                        errors.append(f"{cid}: check.json lastRun.{hash_field} recorded without bundled {env_field}")
                    continue
                try:
                    safe_env_rel = _assert_safe_rel_path(env_rel, f"{cid}.{env_field}")
                    if not safe_env_rel.startswith(check_prefix):
                        raise ValueError(f"{env_field} must reside under {check_prefix!r} (got {safe_env_rel!r})")
                    env_src = _resolve_inside(bundle_dir, safe_env_rel, f"{cid}.{env_field}")
                except Exception as exc:
                    errors.append(f"{cid}: unsafe {env_field}: {exc}")
                    continue
                if not env_src.is_file():
                    errors.append(f"{cid}: missing {env_field} {safe_env_rel}")
                    continue
                if not isinstance(expected_env_hash, str) or not expected_env_hash.strip():
                    errors.append(f"{cid}: manifest missing valid {hash_field} for {safe_env_rel}")
                    continue
                if not isinstance(recorded_run_hash, str) or not recorded_run_hash.strip():
                    errors.append(f"{cid}: check.json lastRun missing valid {hash_field} for {safe_env_rel}")
                    continue
                actual_env_hash = _sha256_file(env_src)
                if actual_env_hash != expected_env_hash:
                    errors.append(
                        f"{cid}: SHA-256 mismatch for {safe_env_rel} (expected {expected_env_hash}, got {actual_env_hash})"
                    )
                elif recorded_run_hash != actual_env_hash:
                    errors.append(
                        f"{cid}: {safe_env_rel} hash does not match check.json lastRun.{hash_field}"
                    )
            ordered_checks.append((cid, check, manifest_entry))
        elif kind == "passage":
            passage = check.get("passage")
            if not isinstance(passage, dict):
                errors.append(f"{cid}: passage check missing passage metadata")
                continue
            src_rel = passage.get("sourceFile")
            expected_hash = passage.get("sourceHash")
            try:
                src_path = _resolve_inside(sources_dir, src_rel, f"{cid}.passage.sourceFile")
            except Exception as exc:
                errors.append(f"{cid}: invalid passage sourceFile {src_rel!r}: {exc}")
                continue
            if not src_path.is_file():
                if src_rel in reference_sources_by_rel:
                    if check.get("verdict") != manifest_entry.get("verdict"):
                        errors.append(
                            f"{cid}: passage verdict mismatch (expected {manifest_entry.get('verdict')!r}, got {check.get('verdict')!r})"
                        )
                        continue
                    ref_entry = reference_sources_by_rel[src_rel]
                    if expected_hash != ref_entry["sha256"]:
                        errors.append(
                            f"{cid}: passage sourceHash mismatch against manifest referenceSources[{src_rel!r}] (passage={expected_hash!r}, reference={ref_entry['sha256']!r})"
                        )
                        continue
                    verified_checks.append(
                        {
                            "checkId": cid,
                            "kind": "passage",
                            "verdict": check.get("verdict"),
                            "status": "not_bundled",
                            "sourceFile": src_rel,
                            "finalUrl": ref_entry["finalUrl"],
                            "sha256": expected_hash,
                        }
                    )
                    continue
                errors.append(f"{cid}: missing passage source sources/{src_rel}")
                continue
            actual_hash = _sha256_file(src_path)
            if actual_hash != expected_hash:
                errors.append(
                    f"{cid}: SHA-256 mismatch for passage sources/{src_rel} (expected {expected_hash}, got {actual_hash})"
                )
                continue
            if check.get("verdict") != manifest_entry.get("verdict"):
                errors.append(
                    f"{cid}: passage verdict mismatch (expected {manifest_entry.get('verdict')!r}, got {check.get('verdict')!r})"
                )
                continue
            verified_sources[src_rel] = actual_hash
            verified_checks.append({"checkId": cid, "kind": "passage", "verdict": check.get("verdict")})
        else:
            errors.append(f"{cid}: unsupported check kind {kind!r}")

    if errors:
        report = {
            "ok": False,
            "tolerance": args.tolerance,
            "verifiedSources": sorted(verified_sources.keys()),
            "referenceSources": reference_source_statuses,
            "verifiedChecks": verified_checks,
            "resolvedLiveValues": [],
            "errors": errors,
        }
        print(json.dumps(report, indent=2))
        for err in errors:
            sys.stderr.write(f"ERROR: {err}\\n")
        return 1

    # Step 2, 3, 4 & 5: Execute each data check in a clean temp workspace, verify results AND claim rendering
    # completely BEFORE publishing any outputs into checks/<id>/out/.
    staged_to_publish: list[tuple[str, Path, Path, dict[str, Any], str]] = []
    resolved_live_values: list[dict[str, Any]] = []

    with tempfile.TemporaryDirectory(prefix="deep-dive-replay-") as staging_root_name:
        staging_root = Path(staging_root_name)

        for cid, check, manifest_entry in ordered_checks:
            check_prefix = f"checks/{cid}/"
            script_rel = check.get("scriptPath") or f"{check_prefix}script.py"
            params_rel = check.get("paramsPath") or f"{check_prefix}params.json"
            out_rel = check.get("outDir") or f"{check_prefix}out"

            try:
                script_src = _resolve_inside(bundle_dir, script_rel, f"{cid}.scriptPath")
                params_src = _resolve_inside(bundle_dir, params_rel, f"{cid}.paramsPath")
                out_dest = _resolve_inside(bundle_dir, out_rel, f"{cid}.outDir")
                expected_result_path = _resolve_inside(expected_dir, f"{cid}/result.json", f"{cid}.expected")
            except Exception as exc:
                errors.append(f"{cid}: unsafe check path: {exc}")
                continue

            if not expected_result_path.is_file():
                errors.append(f"{cid}: missing expected/{cid}/result.json")
                continue

            tmp_dir = staging_root / cid
            tmp_sources = tmp_dir / "sources"
            tmp_out = tmp_dir / "out"
            tmp_sources.mkdir(parents=True, exist_ok=True)
            tmp_out.mkdir(parents=True, exist_ok=True)

            for inp in check.get("declaredInputs", []):
                src_path = _resolve_inside(sources_dir, inp, f"{cid}.declaredInput")
                dst_path = tmp_sources / Path(*inp.split("/"))
                dst_path.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src_path, dst_path)

            shutil.copy2(script_src, tmp_dir / "script.py")
            shutil.copy2(params_src, tmp_dir / "params.json")
            plot_style_src = bundle_dir / "${PLOT_STYLE_FILE}"
            if plot_style_src.is_file() and not plot_style_src.is_symlink():
                shutil.copy2(plot_style_src, tmp_dir / "${PLOT_STYLE_FILE}")

            mpl_config_dir = tmp_dir / ".mplconfig"
            mpl_config_dir.mkdir(parents=True, exist_ok=True)
            minimal_env = {
                "HOME": str(tmp_dir),
                "TMPDIR": str(tmp_dir),
                "TEMP": str(tmp_dir),
                "TMP": str(tmp_dir),
                "MPLBACKEND": "Agg",
                "MPLCONFIGDIR": str(mpl_config_dir),
                "PYTHONNOUSERSITE": "1",
                "PYTHONDONTWRITEBYTECODE": "1",
                "PYTHONUNBUFFERED": "1",
                "PYTHONHASHSEED": "0",
                "OMP_NUM_THREADS": "2",
                "OPENBLAS_NUM_THREADS": "2",
                "MKL_NUM_THREADS": "2",
                "VECLIB_MAXIMUM_THREADS": "2",
                "NUMEXPR_NUM_THREADS": "2",
                "LC_ALL": "C.UTF-8",
                "LANG": "C.UTF-8",
            }
            check_python = env_python_overrides.get(cid, sys.executable)
            resolved_check_python = (
                shutil.which(check_python)
                if (os.sep not in check_python and (os.altsep is None or os.altsep not in check_python))
                else check_python
            )
            check_python_bin_dir = os.path.dirname(os.path.abspath(resolved_check_python or check_python))
            existing_path = os.environ.get("PATH", "")
            minimal_env["PATH"] = (
                f"{check_python_bin_dir}{os.pathsep}{existing_path}" if existing_path else check_python_bin_dir
            )
            if "SYSTEMROOT" in os.environ:
                minimal_env["SYSTEMROOT"] = os.environ["SYSTEMROOT"]

            try:
                proc = subprocess.run(
                    [check_python, "script.py", "--params", "params.json", "--out", "out"],
                    cwd=str(tmp_dir),
                    env=minimal_env,
                    capture_output=True,
                    text=True,
                    check=False,
                )
            except OSError as exc:
                errors.append(f"{cid}: failed to execute Python interpreter {check_python!r}: {exc}")
                continue
            if proc.returncode != 0:
                stderr_tail = proc.stderr.strip()[-1000:]
                err_msg = f"{cid}: script exited with code {proc.returncode}: {stderr_tail}"
                check_env_meta = manifest_entry.get("environment")
                has_custom_env = isinstance(check_env_meta, dict) and (
                    bool(check_env_meta.get("pipPackages")) or bool(check_env_meta.get("condaPackages"))
                )
                if has_custom_env and cid not in env_python_overrides:
                    env_file_hints = [
                        rel
                        for rel in (manifest_entry.get("resolvedLockFile"), manifest_entry.get("condaEnvFile"))
                        if isinstance(rel, str) and rel
                    ]
                    if env_file_hints:
                        err_msg += (
                            f" (Hint: {cid} declares custom packages; recreate its environment from "
                            f"{', '.join(env_file_hints)} and re-run with --env-python {cid}=/path/to/env/bin/python)"
                        )
                    else:
                        err_msg += (
                            f" (Hint: {cid} declares custom packages; recreate its environment and re-run with "
                            f"--env-python {cid}=/path/to/env/bin/python)"
                        )
                errors.append(err_msg)
                continue

            result_path = tmp_out / "result.json"
            if not result_path.is_file() or result_path.is_symlink():
                errors.append(f"{cid}: script exited 0 without creating out/result.json")
                continue

            try:
                raw_actual = json.loads(result_path.read_text(encoding="utf-8"))
                actual_payload = _validate_result_payload(raw_actual, tmp_out)
                if actual_payload is not raw_actual:
                    result_path.write_text(json.dumps(actual_payload, indent=2) + "\\n", encoding="utf-8")
            except Exception as exc:
                errors.append(f"{cid}: invalid out/result.json: {exc}")
                continue

            expected_payload = json.loads(expected_result_path.read_text(encoding="utf-8"))
            if isinstance(expected_payload, dict):
                if "table" in expected_payload and isinstance(expected_payload["table"], list):
                    normalized_expected_table = _validate_result_table(expected_payload["table"])
                    expected_payload = dict(expected_payload)
                    if normalized_expected_table is None:
                        expected_payload.pop("table", None)
                    else:
                        expected_payload["table"] = normalized_expected_table
                if "details" in expected_payload and not isinstance(expected_payload["details"], dict):
                    expected_payload = dict(expected_payload)
                    expected_payload.pop("details", None)
            check_tolerance = check_tolerances.get(cid, args.tolerance)
            has_verify_tol = cid in checks_with_verify_tol
            mismatches = _compare_results(
                cid,
                actual_payload,
                expected_payload,
                check_tolerance,
                exact_int=not has_verify_tol,
                ignore_device=has_verify_tol,
                use_relative=has_verify_tol,
            )
            if actual_payload.get("verdict") != manifest_entry.get("verdict"):
                mismatches.append(
                    f"{cid}: manifest verdict mismatch (expected {manifest_entry.get('verdict')!r}, got {actual_payload.get('verdict')!r})"
                )
            if mismatches:
                errors.extend(mismatches)
                continue

            reproduced_results[cid] = actual_payload
            expected_results[cid] = expected_payload
            result_hash = _sha256_file(result_path)
            staged_to_publish.append((cid, out_dest, tmp_out, actual_payload, result_hash))

        # Step 4: Re-resolve every {{checkId:...}} live value reference and verify renderedText & prediction-graded verdicts.
        if not errors:
            resolved_live_values, live_errors = _verify_claim_live_values(
                claims,
                reproduced_results,
                expected_results,
                manifest_claims_by_id,
                skipped_failed_ids,
                check_tolerances,
                checks_with_verify_tol,
                args.tolerance,
            )
            errors.extend(live_errors)
            errors.extend(
                _verify_prediction_graded_verdicts(
                    claims,
                    reproduced_results,
                    expected_results,
                    skipped_failed_ids,
                )
            )

        # Step 4b: Confirm every exported check's replayed/verified verdict matches expected/manifest.json.
        if not errors:
            verified_verdicts_by_id: dict[str, Any] = {
                item["checkId"]: item.get("verdict") for item in verified_checks
            }
            for cid, _out_dest, _tmp_out, actual_payload, _result_hash in staged_to_publish:
                verified_verdicts_by_id[cid] = actual_payload.get("verdict")
            for cid, manifest_entry in sorted(manifest_checks_by_id.items()):
                if cid not in verified_verdicts_by_id:
                    errors.append(f"{cid}: missing verified replay verdict for manifest check")
                elif verified_verdicts_by_id[cid] != manifest_entry.get("verdict"):
                    errors.append(
                        f"{cid}: replayed verdict mismatch against manifest (expected {manifest_entry.get('verdict')!r}, got {verified_verdicts_by_id[cid]!r})"
                    )

        # Step 5: Only publish outputs into checks/<id>/out/ AFTER all verification checks succeed.
        if not errors:
            for cid, out_dest, tmp_out, actual_payload, result_hash in staged_to_publish:
                _publish_check_output(out_dest, tmp_out, actual_payload)
                verified_checks.append(
                    {
                        "checkId": cid,
                        "kind": "data",
                        "verdict": actual_payload["verdict"],
                        "resultHash": result_hash,
                    }
                )

    report = {
        "ok": len(errors) == 0,
        "tolerance": args.tolerance,
        "verifiedSources": sorted(verified_sources.keys()),
        "referenceSources": reference_source_statuses,
        "verifiedChecks": verified_checks,
        "skippedFailedChecks": manifest_skipped_raw,
        "resolvedLiveValues": resolved_live_values,
        "errors": errors,
    }
    print(json.dumps(report, indent=2))
    if errors:
        for err in errors:
            sys.stderr.write(f"ERROR: {err}\\n")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
`;
}

export async function exportReproducibleBundle(
  projectDir: string,
  destDir: string,
  options?: ExportBundleOptions,
): Promise<ExportBundleResult> {
  const tolerance = options?.tolerance ?? DEFAULT_TOLERANCE;
  if (typeof tolerance !== "number" || !Number.isFinite(tolerance) || tolerance < 0) {
    throw new Error(`tolerance must be a finite non-negative number (got ${String(tolerance)})`);
  }

  const resolvedDestDir = await validateDestinationDir(projectDir, destDir);

  // Stage the complete export bundle in a temporary sibling directory and atomically rename into resolvedDestDir
  // only after all files are written and verified so interrupted/failed exports never leave partial bundles behind.
  const destParentDir = path.dirname(resolvedDestDir);
  await mkdir(destParentDir, { recursive: true });
  const stagingDir = await mkdtemp(path.join(destParentDir, `.${path.basename(resolvedDestDir)}.export-staging-`));

  let exportedSources: string[] = [];
  let exportedChecks: string[] = [];
  let skippedChecks: SkippedExportCheck[] = [];
  let warnings: string[] = [];
  let referenceSources: V2ExportReferenceSource[] = [];

  try {
    // Hold the project lock across snapshot capture, hash verification, and file staging so every
    // generated artifact (project.json, claims.json, DRAFT.md, DRAFT.html, manifest, checks, sources)
    // reflects one immutable, filtered snapshot with zero mid-export drift.
    await withProjectLock(projectDir, async () => {
      const project = await readProject(projectDir);
      const readHashes = options?.readOnDiskHashesFn ?? readOnDiskCheckHashes;
      const onDiskHashes = await readHashes(projectDir, project);
      const evaluated = evaluateProject(project, onDiskHashes);

      const liveClaims = project.claims.filter((claim) => claim.retiredAt === undefined);
      const liveClaimIds = new Set(liveClaims.map((claim) => claim.id));

      const allCheckIds = Object.keys(project.checks).sort();
      const requiredCheckIds = new Set<string>();
      const activeLinkedCheckIds = new Set<string>();
      const retiredLinkedCheckIds = new Set<string>();
      for (const claim of project.claims) {
        if (claim.retiredAt !== undefined) {
          for (const ref of parseValueRefs(claim.text).refs) {
            retiredLinkedCheckIds.add(ref.checkId);
          }
          for (const link of claim.evidence) {
            retiredLinkedCheckIds.add(link.checkId);
          }
          continue;
        }
        for (const ref of parseValueRefs(claim.text).refs) {
          requiredCheckIds.add(ref.checkId);
          activeLinkedCheckIds.add(ref.checkId);
        }
        for (const link of claim.evidence) {
          activeLinkedCheckIds.add(link.checkId);
          if (link.role === "primary" || link.role === "replication" || link.role === "control") {
            requiredCheckIds.add(link.checkId);
          }
        }
      }
      for (const change of project.trackedChanges) {
        if (!liveClaimIds.has(change.claimId) || change.status === "rejected") {
          for (const link of change.proposedEvidence ?? []) {
            retiredLinkedCheckIds.add(link.checkId);
          }
          if (change.targetCheckId !== undefined) {
            retiredLinkedCheckIds.add(change.targetCheckId);
          }
        }
      }
      for (const checkId of activeLinkedCheckIds) {
        if (!Object.hasOwn(project.checks, checkId)) {
          throw new Error(`Cannot export bundle: active claim depends on missing check "${checkId}"`);
        }
      }

      exportedChecks = [];
      skippedChecks = [];
      warnings = [];
      const manifestSkippedFailedChecks: SkippedExportCheck[] = [];
      const exportedChecksMap: Record<string, Check> = {};
      const dataCheckCopySpecs: Array<{
        checkId: string;
        scriptRel: string;
        scriptFull: string;
        scriptHash: string;
        paramsRel: string;
        paramsFull: string;
        paramsHash: string;
        outRel: string;
        resultFull: string;
        resultHash: string;
        resolvedLockRel?: string;
        resolvedLockFull?: string;
        resolvedLockHash?: string;
        condaEnvRel?: string;
        condaEnvFull?: string;
        condaEnvHash?: string;
      }> = [];
      const passageCheckCopySpecs: Array<{
        checkId: string;
        cropRel?: string;
        cropFull?: string;
      }> = [];

      const requiredSources = new Set<string>();
      const referencedPaperSources = new Set<string>();
      const lineageHashes = new Set<string>();
      const evaluatedSourceHashes = new Map<string, string>();
      const recordExpectedSourceHash = (sourceRel: string, hash: string, context: string): void => {
        const existing = evaluatedSourceHashes.get(sourceRel);
        if (existing !== undefined && existing !== hash) {
          throw new Error(`Cannot export bundle: ${context} hash mismatch for source "${sourceRel}"`);
        }
        evaluatedSourceHashes.set(sourceRel, hash);
      };

      // Fetched publisher PDFs under sources/fetched/ are listed in manifest.referenceSources
      // instead of bundled into sources/ so publisher PDFs are never redistributed.
      const fetchedPaperByRelPath = new Map<string, FetchedSourceRecord>();
      for (const record of project.fetchedSources ?? []) {
        if (record.kind !== "paper") continue;
        const safeRel = assertSafeRelativePath(record.relPath, "project.fetchedSources.relPath");
        if (safeRel.startsWith("fetched/")) {
          fetchedPaperByRelPath.set(safeRel, record);
        }
      }

      for (const checkId of allCheckIds) {
        const check = project.checks[checkId]!;
        const freshness = evaluated.checkFreshness[checkId];
        if (retiredLinkedCheckIds.has(checkId) && !activeLinkedCheckIds.has(checkId)) {
          const reason = freshness?.isStale
            ? `Check is stale (${freshness.reasons.join("; ")})`
            : "Used only by dismissed or retired claim(s)";
          skippedChecks.push({ checkId, reason });
          warnings.push(`Skipped dismissed/retired-only check "${checkId}": ${reason}`);
          continue;
        }
        if (freshness?.isStale) {
          if (activeLinkedCheckIds.has(checkId)) {
            throw new Error(`Cannot export bundle: check "${checkId}" is stale (${freshness.reasons.join("; ")})`);
          }
          const reason = `Check is stale (${freshness.reasons.join("; ")})`;
          skippedChecks.push({ checkId, reason });
          warnings.push(`Skipped stale unreferenced/retired check "${checkId}": ${reason}`);
          continue;
        }

        if (check.kind === "data") {
          const isFailed = check.verdict === "failed" || !check.lastRun || check.lastRun.exitCode !== 0;
          if (isFailed) {
            if (requiredCheckIds.has(checkId)) {
              if (!check.lastRun) {
                throw new Error(`Cannot export bundle: data check "${checkId}" has no lastRun record`);
              }
              throw new Error(`Cannot export bundle: data check "${checkId}" is in failed state`);
            }
            const reason = check.summary.trim().length > 0 ? check.summary.trim() : "Data check is in failed state";
            skippedChecks.push({ checkId, reason });
            warnings.push(`Skipped failed non-supporting check "${checkId}": ${reason}`);
            if (activeLinkedCheckIds.has(checkId)) {
              manifestSkippedFailedChecks.push({ checkId, reason });
            }
            continue;
          }
        }

        exportedChecks.push(checkId);
        exportedChecksMap[checkId] = check;
        const evaluatedCheckHashes = Object.hasOwn(onDiskHashes, checkId) ? onDiskHashes[checkId] : undefined;
        if (evaluatedCheckHashes !== undefined) {
          for (const [srcRel, srcHash] of Object.entries(evaluatedCheckHashes.sourceHashes)) {
            if (srcHash !== undefined) {
              recordExpectedSourceHash(srcRel, srcHash, `evaluated check "${checkId}"`);
            }
          }
        }
        for (const input of check.declaredInputs) {
          const safeInput = assertSafeRelativePath(input, `check("${checkId}").declaredInputs entry`);
          if (check.kind === "data" && fetchedPaperByRelPath.has(safeInput)) {
            throw new Error(
              `Cannot export bundle: data check "${checkId}" depends on fetched publisher PDF "${safeInput}", which cannot be redistributed in an export bundle`,
            );
          }
          if (fetchedPaperByRelPath.has(safeInput)) {
            referencedPaperSources.add(safeInput);
          } else {
            requiredSources.add(safeInput);
          }
        }
        for (const hash of check.dataUnit.derivedFromHashes) {
          if (hash.trim().length > 0) lineageHashes.add(hash.trim());
        }
        for (const hash of check.dataUnit.inputHashes) {
          if (hash.trim().length > 0) lineageHashes.add(hash.trim());
        }

        if (check.kind === "data") {
          if (!check.lastRun) {
            throw new Error(`Cannot export bundle: data check "${checkId}" has no lastRun record`);
          }
          for (const [recordedSrc, recordedHash] of Object.entries(check.lastRun.inputHashes)) {
            const safeRecorded = assertSafeRelativePath(recordedSrc, `check("${checkId}").lastRun.inputHashes key`);
            if (fetchedPaperByRelPath.has(safeRecorded)) {
              throw new Error(
                `Cannot export bundle: data check "${checkId}" depends on fetched publisher PDF "${safeRecorded}", which cannot be redistributed in an export bundle`,
              );
            }
            requiredSources.add(safeRecorded);
            recordExpectedSourceHash(safeRecorded, recordedHash, `check "${checkId}" lastRun.inputHashes`);
          }

          const scriptRel = resolveCheckScopedRelPath(checkId, check.scriptPath, DEFAULT_SCRIPT_FILE, "scriptPath");
          const paramsRel = resolveCheckScopedRelPath(checkId, check.paramsPath, DEFAULT_PARAMS_FILE, "paramsPath");
          const outRel = resolveCheckScopedRelPath(checkId, check.outDir, DEFAULT_OUT_DIR, "outDir");

          const [scriptFull, paramsFull, resultFull] = await Promise.all([
            resolveSafeProjectPath(projectDir, scriptRel, `check("${checkId}").scriptPath`),
            resolveSafeProjectPath(projectDir, paramsRel, `check("${checkId}").paramsPath`),
            resolveSafeProjectPath(projectDir, `${outRel}/${RESULT_FILE}`, `check("${checkId}").resultPath`),
          ]);
          for (const [label, full] of [
            ["scriptPath", scriptFull],
            ["paramsPath", paramsFull],
            ["out/result.json", resultFull],
          ] as const) {
            const info = await stat(full);
            if (!info.isFile()) {
              throw new Error(`Cannot export bundle: check "${checkId}" ${label} is not a regular file`);
            }
          }
          const scriptHash = evaluatedCheckHashes?.scriptHash;
          const paramsHash = evaluatedCheckHashes?.paramsHash;
          const resultHash = evaluatedCheckHashes?.resultHash;
          if (scriptHash === undefined || paramsHash === undefined || resultHash === undefined) {
            throw new Error(`Cannot export bundle: check "${checkId}" is missing evaluated file hashes`);
          }
          if (scriptHash !== check.lastRun.scriptHash || paramsHash !== check.lastRun.paramsHash) {
            throw new Error(`Cannot export bundle: check "${checkId}" script or params changed since lastRun`);
          }

          const requirePipLock = hasExtraEnvPackages(check.environment);
          const requireCondaEnv = (check.environment?.condaPackages?.length ?? 0) > 0;
          if (
            requirePipLock &&
            (typeof check.lastRun.resolvedLockHash !== "string" || check.lastRun.resolvedLockHash.trim().length === 0)
          ) {
            throw new Error(
              `Cannot export bundle: custom-environment check "${checkId}" is missing required lastRun.resolvedLockHash for ${RESOLVED_REQUIREMENTS_LOCK_FILE}`,
            );
          }
          if (
            requireCondaEnv &&
            (typeof check.lastRun.condaEnvHash !== "string" || check.lastRun.condaEnvHash.trim().length === 0)
          ) {
            throw new Error(
              `Cannot export bundle: conda-environment check "${checkId}" is missing required lastRun.condaEnvHash for ${CONDA_ENVIRONMENT_FILE}`,
            );
          }

          const resolveRecordedCheckEnvFile = async (
            fileName: string,
            expectedRecordedHash?: string,
          ): Promise<{ relPath: string; fullPath: string; hash: string } | undefined> => {
            if (expectedRecordedHash === undefined) {
              return undefined;
            }
            const trimmedExpected = expectedRecordedHash.trim();
            if (trimmedExpected.length === 0) {
              throw new Error(
                `Cannot export bundle: check "${checkId}" has an empty recorded hash for ${fileName}`,
              );
            }
            const relPath = `${CHECKS_DIR}/${checkId}/${fileName}`;
            let resolved: { fullPath: string; exists: boolean };
            try {
              resolved = await resolveSafeProjectFileNoSymlink(
                projectDir,
                relPath,
                `check("${checkId}").${fileName}`,
              );
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              throw new Error(`Cannot export bundle: check "${checkId}" ${fileName}: ${msg}`);
            }
            if (!resolved.exists) {
              throw new Error(
                `Cannot export bundle: check "${checkId}" is missing required ${fileName} recorded in lastRun`,
              );
            }
            const hash = await sha256File(resolved.fullPath);
            if (hash !== trimmedExpected) {
              throw new Error(
                `Cannot export bundle: check "${checkId}" ${fileName} SHA-256 mismatch (expected ${trimmedExpected}, got ${hash})`,
              );
            }
            return { relPath, fullPath: resolved.fullPath, hash };
          };
          const [resolvedLockFile, condaEnvFile] = await Promise.all([
            resolveRecordedCheckEnvFile(RESOLVED_REQUIREMENTS_LOCK_FILE, check.lastRun.resolvedLockHash),
            resolveRecordedCheckEnvFile(CONDA_ENVIRONMENT_FILE, check.lastRun.condaEnvHash),
          ]);

          dataCheckCopySpecs.push({
            checkId,
            scriptRel,
            scriptFull,
            scriptHash,
            paramsRel,
            paramsFull,
            paramsHash,
            outRel,
            resultFull,
            resultHash,
            ...(resolvedLockFile !== undefined
              ? {
                  resolvedLockRel: resolvedLockFile.relPath,
                  resolvedLockFull: resolvedLockFile.fullPath,
                  resolvedLockHash: resolvedLockFile.hash,
                }
              : {}),
            ...(condaEnvFile !== undefined
              ? {
                  condaEnvRel: condaEnvFile.relPath,
                  condaEnvFull: condaEnvFile.fullPath,
                  condaEnvHash: condaEnvFile.hash,
                }
              : {}),
          });
        } else {
          if (!check.passage) {
            throw new Error(`Cannot export bundle: passage check "${checkId}" is missing passage evidence`);
          }
          const passageSourceRel = assertSafeRelativePath(
            check.passage.sourceFile,
            `check("${checkId}").passage.sourceFile`,
          );
          const isReferencePaper = fetchedPaperByRelPath.has(passageSourceRel);
          if (isReferencePaper) {
            referencedPaperSources.add(passageSourceRel);
          } else {
            requiredSources.add(passageSourceRel);
          }
          if (typeof check.passage.sourceHash === "string" && check.passage.sourceHash.trim().length > 0) {
            recordExpectedSourceHash(passageSourceRel, check.passage.sourceHash.trim(), `passage check "${checkId}"`);
          }
          let cropRel: string | undefined;
          let cropFull: string | undefined;
          if (!isReferencePaper && check.passage.cropPath !== undefined) {
            cropRel = assertSafeRelativePath(check.passage.cropPath, `check("${checkId}").passage.cropPath`);
            const candidate = await resolveSafeProjectPath(projectDir, cropRel, `check("${checkId}").passage.cropPath`);
            try {
              const info = await stat(candidate);
              if (info.isFile()) {
                cropFull = candidate;
              }
            } catch (err) {
              if (!isErrnoWithCode(err, "ENOENT")) throw err;
            }
          }
          passageCheckCopySpecs.push({
            checkId,
            ...(cropRel !== undefined && cropFull !== undefined ? { cropRel, cropFull } : {}),
          });
        }
      }

      // Include any parent sources in sources/ whose SHA-256 appears in derivedFromHashes or inputHashes,
      // excluding fetched publisher PDFs that are exported by reference only.
      const excludeFromLineage = new Set<string>([...requiredSources, ...fetchedPaperByRelPath.keys()]);
      const lineageMatchedSources = await findSourcesMatchingHashes(projectDir, lineageHashes, excludeFromLineage);
      for (const matched of lineageMatchedSources) {
        requiredSources.add(matched.relPath);
        recordExpectedSourceHash(matched.relPath, matched.hash, `lineage source "${matched.relPath}"`);
      }
      for (const refRel of fetchedPaperByRelPath.keys()) {
        requiredSources.delete(refRel);
      }

      exportedSources = Array.from(requiredSources).sort();
      const resolvedSourcePaths = new Map<string, string>();
      const exportedSourceHashes: Record<string, string> = {};
      for (const sourceRel of exportedSources) {
        const sourceFull = await resolveSafeSourceFile(projectDir, sourceRel, `source("${sourceRel}")`);
        const expectedHash = evaluatedSourceHashes.get(sourceRel);
        if (expectedHash === undefined) {
          throw new Error(`Cannot export bundle: missing evaluated SHA-256 hash for source "${sourceRel}"`);
        }
        resolvedSourcePaths.set(sourceRel, sourceFull);
        exportedSourceHashes[sourceRel] = expectedHash;
      }

      const exportedSourceSet = new Set<string>(exportedSources);
      referenceSources = [];
      for (const refRel of Array.from(referencedPaperSources).sort()) {
        const record = fetchedPaperByRelPath.get(refRel);
        if (!record) continue;
        const expectedHash = evaluatedSourceHashes.get(refRel) ?? record.sha256;
        try {
          const sourceFull = await resolveSafeSourceFile(projectDir, refRel, `referenceSource("${refRel}")`);
          const liveHash = await sha256File(sourceFull);
          if (liveHash !== expectedHash) {
            throw new Error(
              `Cannot export bundle: reference source "${refRel}" changed during export (expected ${expectedHash}, got ${liveHash})`,
            );
          }
        } catch (err) {
          if (!isErrnoWithCode(err, "ENOENT")) {
            throw err;
          }
        }
        referenceSources.push({
          relPath: refRel,
          title: record.title,
          finalUrl: record.finalUrl,
          sha256: expectedHash,
          ...(record.doi !== undefined ? { doi: record.doi } : {}),
          retrievedAt: record.retrievedAt,
        });
      }

      const exportedFetchedSources = (project.fetchedSources ?? []).filter((record) => {
        const safeRel = assertSafeRelativePath(record.relPath, "project.fetchedSources.relPath");
        return exportedSourceSet.has(safeRel) || referencedPaperSources.has(safeRel);
      });

      const exportedOrActiveSkippedCheckIds = new Set<string>([
        ...exportedChecks,
        ...manifestSkippedFailedChecks.map((s) => s.checkId),
      ]);
      const exportedTrackedChanges = project.trackedChanges.filter((change) => {
        if (!liveClaimIds.has(change.claimId)) return false;
        if (change.targetCheckId !== undefined && !exportedOrActiveSkippedCheckIds.has(change.targetCheckId)) {
          return false;
        }
        if (
          change.proposedEvidence !== undefined &&
          change.proposedEvidence.some((link) => !exportedOrActiveSkippedCheckIds.has(link.checkId))
        ) {
          return false;
        }
        return true;
      });

      // Build ONE immutable filtered exportProject snapshot: live claims only, exported checks only,
      // referenced fetchedSources only, no private guidance or directionBrief, and no answers for
      // questions with 0 exported claims or excluded dismissed/retired claims.
      const normalizedQuestions = getNormalizedProjectQuestions(project);
      const primaryQuestionId = normalizedQuestions[0]?.id ?? DEFAULT_QUESTION_ID;
      const excludedQuestionIds = new Set<string>();
      for (const claim of project.claims) {
        if (claim.retiredAt !== undefined) {
          for (const qId of getClaimQuestionIds(claim, primaryQuestionId)) {
            excludedQuestionIds.add(qId);
          }
        }
      }
      const liveCountByQuestionId = new Map<string, number>();
      for (const claim of liveClaims) {
        for (const qId of getClaimQuestionIds(claim, primaryQuestionId)) {
          liveCountByQuestionId.set(qId, (liveCountByQuestionId.get(qId) ?? 0) + 1);
        }
      }
      const shouldDropAnswerForQuestion = (questionId: string): boolean =>
        (liveCountByQuestionId.get(questionId) ?? 0) === 0 || excludedQuestionIds.has(questionId);
      const exportedQuestions =
        project.questions !== undefined && project.questions.length > 0
          ? normalizedQuestions.map((q) => {
              if (!shouldDropAnswerForQuestion(q.id)) {
                return q;
              }
              const { answerSummary: _droppedAns, answerBasis: _droppedBasis, ...restQ } = q;
              return restQ;
            })
          : undefined;

      const {
        guidance: _omittedGuidance,
        directionBrief: _omittedDirectionBrief,
        fetchedSources: _rawFetchedSources,
        answerSummary: rawAnswerSummary,
        questions: _rawQuestions,
        ...exportProjectBase
      } = project;
      const exportProjectRaw: DraftProject = {
        ...exportProjectBase,
        claims: liveClaims,
        checks: exportedChecksMap,
        trackedChanges: exportedTrackedChanges,
        ...(exportedQuestions !== undefined ? { questions: exportedQuestions } : {}),
        ...(exportedQuestions === undefined &&
        rawAnswerSummary !== undefined &&
        !shouldDropAnswerForQuestion(primaryQuestionId)
          ? { answerSummary: rawAnswerSummary }
          : {}),
        ...(exportedFetchedSources.length > 0 ? { fetchedSources: exportedFetchedSources } : {}),
      };
      const exportProject: DraftProject =
        exportedQuestions !== undefined ? syncPrimaryQuestionMirrors(exportProjectRaw) : exportProjectRaw;
      const exportOnDiskHashes: Record<string, OnDiskCheckHashes> = {};
      for (const checkId of exportedChecks) {
        if (Object.hasOwn(onDiskHashes, checkId)) {
          exportOnDiskHashes[checkId] = onDiskHashes[checkId]!;
        }
      }
      const exportEvaluated = evaluateProject(exportProject, exportOnDiskHashes);

      const [plotStylePath, requirementsLockPath] = await Promise.all([
        resolvePlotStylePath(),
        resolveRequirementsLockPath(),
      ]);
      const requirementsLockHash =
        requirementsLockPath !== undefined ? await sha256File(requirementsLockPath) : undefined;
      const currentLockShortHash =
        requirementsLockHash !== undefined ? requirementsLockHash.slice(0, 16) : undefined;

      const dataSpecsById = new Map(dataCheckCopySpecs.map((spec) => [spec.checkId, spec]));
      const manifestChecks: Array<
        | {
            id: string;
            kind: "data";
            verdict: string;
            scriptHash: string;
            paramsHash: string;
            envLockHash?: string;
            environment?: CheckEnvironmentSpec;
            resolvedPackages?: string[];
            device?: string;
            resolvedLockFile?: string;
            resolvedLockHash?: string;
            condaEnvFile?: string;
            condaEnvHash?: string;
          }
        | { id: string; kind: "passage"; verdict: string }
      > = [];
      const envLockMismatches: Array<{
        checkId: string;
        recordedEnvLockHash: string;
        bundledEnvLockHash: string;
      }> = [];
      for (const checkId of exportedChecks) {
        const check = exportProject.checks[checkId]!;
        if (check.kind === "data") {
          const spec = dataSpecsById.get(checkId)!;
          manifestChecks.push({
            id: checkId,
            kind: "data",
            verdict: check.verdict,
            scriptHash: spec.scriptHash,
            paramsHash: spec.paramsHash,
            ...(check.lastRun?.envLockHash !== undefined ? { envLockHash: check.lastRun.envLockHash } : {}),
            ...(check.environment !== undefined ? { environment: check.environment } : {}),
            ...(check.lastRun?.resolvedPackages !== undefined && check.lastRun.resolvedPackages.length > 0
              ? { resolvedPackages: check.lastRun.resolvedPackages }
              : {}),
            ...(check.lastRun?.device !== undefined ? { device: check.lastRun.device } : {}),
            ...(spec.resolvedLockRel !== undefined ? { resolvedLockFile: spec.resolvedLockRel } : {}),
            ...(spec.resolvedLockHash !== undefined ? { resolvedLockHash: spec.resolvedLockHash } : {}),
            ...(spec.condaEnvRel !== undefined ? { condaEnvFile: spec.condaEnvRel } : {}),
            ...(spec.condaEnvHash !== undefined ? { condaEnvHash: spec.condaEnvHash } : {}),
          });
          const hasCustomEnvPackages =
            (check.environment?.pipPackages?.length ?? 0) > 0 ||
            (check.environment?.condaPackages?.length ?? 0) > 0;
          if (
            currentLockShortHash !== undefined &&
            !hasCustomEnvPackages &&
            check.lastRun?.envLockHash !== undefined &&
            check.lastRun.envLockHash !== currentLockShortHash
          ) {
            envLockMismatches.push({
              checkId,
              recordedEnvLockHash: check.lastRun.envLockHash,
              bundledEnvLockHash: currentLockShortHash,
            });
          }
        } else {
          manifestChecks.push({
            id: checkId,
            kind: "passage",
            verdict: check.verdict,
          });
        }
      }

      const manifestClaims = exportEvaluated.claims.map((evalClaim) => ({
        id: evalClaim.claim.id,
        primaryStatus: evalClaim.primaryStatus,
        predicates: evalClaim.predicates,
        renderedText: evalClaim.renderedText,
        bindings: evalClaim.bindings.map((b) => ({
          raw: b.raw,
          checkId: b.checkId,
          key: b.key,
          formatted: b.formatted,
        })),
      }));

      const manifestPayload = {
        schemaVersion: exportProject.schemaVersion,
        exportedSources: exportedSourceHashes,
        ...(referenceSources.length > 0 ? { referenceSources } : {}),
        checks: manifestChecks,
        ...(manifestSkippedFailedChecks.length > 0
          ? { skippedFailedChecks: manifestSkippedFailedChecks.map((s) => ({ id: s.checkId, reason: s.reason })) }
          : {}),
        ...(requirementsLockHash !== undefined ? { requirementsLockHash } : {}),
        ...(envLockMismatches.length > 0 ? { envLockMismatches } : {}),
        claims: manifestClaims,
      };

      await Promise.all([
        mkdir(path.join(stagingDir, SOURCES_DIR), { recursive: true }),
        mkdir(path.join(stagingDir, CHECKS_DIR), { recursive: true }),
        mkdir(path.join(stagingDir, EXPECTED_DIR), { recursive: true }),
      ]);

      await Promise.all([
        writeTextIntoDest(serializeExportedProjectMeta(exportProject), stagingDir, PROJECT_FILE),
        writeTextIntoDest(serializeExportedClaimsDoc(exportProject), stagingDir, CLAIMS_FILE),
        writeFile(path.join(stagingDir, DRAFT_MD_FILE), renderDraftMarkdown(exportEvaluated), "utf8"),
        writeFile(path.join(stagingDir, DRAFT_HTML_FILE), renderDraftHtml(exportEvaluated), "utf8"),
        writeFile(
          path.join(stagingDir, EXPECTED_DIR, MANIFEST_FILE),
          `${JSON.stringify(manifestPayload, null, 2)}\n`,
          "utf8",
        ),
        ...(plotStylePath !== undefined ? [copyFileIntoDest(plotStylePath, stagingDir, PLOT_STYLE_FILE)] : []),
        ...(requirementsLockPath !== undefined
          ? [copyFileIntoDest(requirementsLockPath, stagingDir, REQUIREMENTS_LOCK_FILE)]
          : []),
      ]);

      for (const sourceRel of exportedSources) {
        const sourceFull = resolvedSourcePaths.get(sourceRel)!;
        await copyFileIntoDestAndVerifyHash(
          sourceFull,
          stagingDir,
          `${SOURCES_DIR}/${sourceRel}`,
          exportedSourceHashes[sourceRel]!,
          `source "${sourceRel}"`,
        );
      }

      for (const spec of dataCheckCopySpecs) {
        const sanitizedCheck = sanitizeCheckForExport(exportProject.checks[spec.checkId]!);
        await writeTextIntoDest(
          `${JSON.stringify(sanitizedCheck, null, 2)}\n`,
          stagingDir,
          `${CHECKS_DIR}/${spec.checkId}/${CHECK_FILE}`,
        );
        await copyFileIntoDestAndVerifyHash(
          spec.scriptFull,
          stagingDir,
          spec.scriptRel,
          spec.scriptHash,
          `check "${spec.checkId}" script`,
        );
        await copyFileIntoDestAndVerifyHash(
          spec.paramsFull,
          stagingDir,
          spec.paramsRel,
          spec.paramsHash,
          `check "${spec.checkId}" params`,
        );
        // Intentionally leave checks/<id>/out/ empty so run_all.py proves clean regeneration from scratch.
        await mkdir(path.join(stagingDir, ...spec.outRel.split("/")), { recursive: true });
        await copyFileIntoDestAndVerifyHash(
          spec.resultFull,
          stagingDir,
          `${EXPECTED_DIR}/${spec.checkId}/${RESULT_FILE}`,
          spec.resultHash,
          `check "${spec.checkId}" result`,
        );
        if (
          spec.resolvedLockFull !== undefined &&
          spec.resolvedLockRel !== undefined &&
          spec.resolvedLockHash !== undefined
        ) {
          await copyFileIntoDestAndVerifyHash(
            spec.resolvedLockFull,
            stagingDir,
            spec.resolvedLockRel,
            spec.resolvedLockHash,
            `check "${spec.checkId}" ${RESOLVED_REQUIREMENTS_LOCK_FILE}`,
          );
        }
        if (spec.condaEnvFull !== undefined && spec.condaEnvRel !== undefined && spec.condaEnvHash !== undefined) {
          await copyFileIntoDestAndVerifyHash(
            spec.condaEnvFull,
            stagingDir,
            spec.condaEnvRel,
            spec.condaEnvHash,
            `check "${spec.checkId}" ${CONDA_ENVIRONMENT_FILE}`,
          );
        }
      }

      for (const spec of passageCheckCopySpecs) {
        const sanitizedCheck = sanitizeCheckForExport(exportProject.checks[spec.checkId]!);
        await writeTextIntoDest(
          `${JSON.stringify(sanitizedCheck, null, 2)}\n`,
          stagingDir,
          `${CHECKS_DIR}/${spec.checkId}/${CHECK_FILE}`,
        );
        if (spec.cropRel !== undefined && spec.cropFull !== undefined) {
          await copyFileIntoDest(spec.cropFull, stagingDir, spec.cropRel);
        }
      }

      const stagedRunAllPath = path.join(stagingDir, RUN_ALL_FILE);
      await writeFile(stagedRunAllPath, buildRunAllPython(tolerance), "utf8");
      await chmod(stagedRunAllPath, 0o755);
    });

    // Verify all staged top-level bundle files before atomically publishing to resolvedDestDir.
    for (const requiredRel of [
      PROJECT_FILE,
      CLAIMS_FILE,
      DRAFT_MD_FILE,
      DRAFT_HTML_FILE,
      `${EXPECTED_DIR}/${MANIFEST_FILE}`,
      RUN_ALL_FILE,
    ]) {
      const info = await stat(path.join(stagingDir, ...requiredRel.split("/")));
      if (!info.isFile()) {
        throw new Error(`Export staging verification failed: missing "${requiredRel}"`);
      }
    }

    await chmod(stagingDir, 0o755);
    await rename(stagingDir, resolvedDestDir);
  } catch (err) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }

  const runAllPath = path.join(resolvedDestDir, RUN_ALL_FILE);
  return {
    destDir: resolvedDestDir,
    runAllPath,
    exportedSources,
    exportedChecks,
    skippedChecks,
    warnings,
    referenceSources,
  };
}
