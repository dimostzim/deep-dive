// Reproducible bundle exporter and standalone zero-dependency run_all.py generator for Deep Dive v2.

import { constants as fsConstants } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { V2ExportReferenceSource } from "./api-types.ts";
import {
  CONDA_ENVIRONMENT_FILE,
  PLOT_STYLE_FILE,
  RESOLVED_REQUIREMENTS_LOCK_FILE,
  resolvePlotStylePath,
} from "./check-runner.ts";
import {
  computeClaimWordingBasis,
  computeQuestionAnswerBasisBrowser,
  isQuestionAnswerBasisStale,
  QUESTION_ANSWER_BASIS_PREFIX,
  renderDraftHtml,
  renderDraftMarkdown,
} from "./draft-renderer.ts";
import { computeSupersededCheckIdsForClaim, evaluateProject } from "./evaluator.ts";
import { hashNormalizedSampleId } from "./independence.ts";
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
  sha256Text,
  syncPrimaryQuestionMirrors,
  validateProject,
  withProjectLock,
} from "./store.ts";
import type {
  Check,
  CheckEnvironmentSpec,
  CheckRunRecord,
  DataUnit,
  DraftProject,
  FetchedSourceRecord,
  OnDiskCheckHashes,
  ProjectQuestion,
  SourceSamplingRecord,
} from "./types.ts";

const DEFAULT_TOLERANCE = 1e-6;
const EXPORT_IO_CONCURRENCY = 8;
const MAX_EMBEDDED_FIGURE_BYTES = 20 * 1024 * 1024;
const PROJECT_FILE = "project.json";
const CLAIMS_FILE = "claims.json";
const DRAFT_MD_FILE = "DRAFT.md";
const DRAFT_HTML_FILE = "DRAFT.html";
const README_FILE = "README.md";
const ANCESTRY_PROVENANCE_NOTE =
  "For unbundled ancestry files, project.json retains minimal provenance only. Derivation-link intermediates (transitive A -> B -> C checks not directly referenced by refinedFrom/refinedFromCheckIds) retain ONLY id, authoredBy.actor, createdAt, placeholder kind/role/verdict (\"data\"/\"context\"/\"inconclusive\"), dataUnit.inputHashes, and dataUnit.derivedFromHashes (declaredInputs, studyId, cohortIds, unitColumn, unitColumnByInput, unitIds, unitIdHashes, rowFingerprintCounts, lastRun, passage metadata, and original verdicts/roles are stripped). Retired or superseded refinedFrom ancestor checks retain only the provenance fields needed to verify disjointness: id, kind, role, verdict, createdAt, authoredBy.actor, origin (when present), evidenceSourceKind (when present), declaredInputs, dataUnit.inputHashes, dataUnit.derivedFromHashes, dataUnit.cohortIds, dataUnit.unitKind, dataUnit.studyId, dataUnit.unitColumn, dataUnit.unitColumnByInput, dataUnit.rowFingerprintCounts, dataUnit.rowFingerprintsTruncated/rowFingerprintsMissing/hasMissingUnitIds (when true), dataUnit.unitIdHashes (with empty unitIds), minimal lastRun.inputHashes/inputFileKinds (for data checks), passage.sourceFile/sourceHash/page with empty quote (for passage checks), and redacted sourceSamplingRecords (sampledPopulation replaced with \"Unbundled ancestry source\") matched on exact sourceFile AND sourceHash. unitIdHashes are SHA-256 pseudonymous hashes of normalized sample IDs (not anonymous if the sample ID space is small or known). No raw sample IDs, population notes, passage quotes/crops, data rows, check results, scripts, parameters, or log tails are retained for unbundled ancestry checks.";
const SOURCES_DIR = "sources";
const CHECKS_DIR = "checks";
const EXPECTED_DIR = "expected";
const MANIFEST_FILE = "manifest.json";
const CHECK_FILE = "check.json";
const ROW_FINGERPRINTS_FILE = "row-fingerprints.json";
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

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const workerCount = Math.min(Math.max(1, limit), items.length);
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (true) {
      const idx = nextIndex;
      if (idx >= items.length) return;
      nextIndex = idx + 1;
      results[idx] = await worker(items[idx]!, idx);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

async function copyFileCoW(sourcePath: string, targetPath: string): Promise<void> {
  if (typeof fsConstants.COPYFILE_FICLONE === "number" && fsConstants.COPYFILE_FICLONE !== 0) {
    try {
      await copyFile(sourcePath, targetPath, fsConstants.COPYFILE_FICLONE);
      return;
    } catch (err) {
      if (
        isErrnoWithCode(err, "EXDEV") ||
        isErrnoWithCode(err, "ENOTSUP") ||
        isErrnoWithCode(err, "EOPNOTSUPP") ||
        isErrnoWithCode(err, "EINVAL") ||
        isErrnoWithCode(err, "ENOSYS") ||
        isErrnoWithCode(err, "EPERM") ||
        isErrnoWithCode(err, "EACCES")
      ) {
        await copyFile(sourcePath, targetPath);
        return;
      }
      throw err;
    }
  }
  await copyFile(sourcePath, targetPath);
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

async function copyFileIntoDest(sourcePath: string, destRoot: string, relPath: string): Promise<void> {
  const safeRel = assertSafeRelativePath(relPath, "export destination relative path");
  const targetPath = path.join(destRoot, ...safeRel.split("/"));
  await mkdir(path.dirname(targetPath), { recursive: true });
  await copyFileCoW(sourcePath, targetPath);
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

const SHA256_LOWERCASE_HEX_PATTERN = /^[0-9a-f]{64}$/;

/**
 * Minimizes a non-exported ancestry check for storage in exportedProject.ancestryChecks:
 * - "derivation-link": transitive derivation intermediate (e.g. B in A -> B -> C) NOT directly referenced
 *   by refinedFrom/refinedFromCheckIds — retains ONLY dataUnit.inputHashes and dataUnit.derivedFromHashes.
 * - "refined-ancestor": refinedFrom ancestor — retains only the provenance fields required by
 *   isDisjointFromAllAncestors, replacing raw unitIds with SHA-256 unitIdHashes and stripping results/logs/scripts/params.
 */
function minimizeAncestryCheckForExport(
  check: Check,
  mode: "refined-ancestor" | "derivation-link",
): Check {
  if (mode === "derivation-link") {
    const inputHashesSet = new Set<string>();
    for (const h of check.dataUnit.inputHashes) {
      const trimmed = h.trim();
      if (trimmed.length > 0) inputHashesSet.add(trimmed);
    }
    if (check.kind === "passage" && check.passage?.sourceHash) {
      const trimmed = check.passage.sourceHash.trim();
      if (trimmed.length > 0) inputHashesSet.add(trimmed);
    }
    return {
      id: check.id,
      kind: "data",
      title: "Derivation link",
      role: "context",
      verdict: "inconclusive",
      summary: "Derivation hash link",
      dataUnit: {
        unitIds: [],
        inputHashes: Array.from(inputHashesSet),
        derivedFromHashes: check.dataUnit.derivedFromHashes.map((h) => h.trim()).filter(Boolean),
        cohortIds: [],
        rowFingerprintCounts: {},
      },
      declaredInputs: [],
      authoredBy: { actor: check.authoredBy.actor },
      createdAt: check.createdAt,
    };
  }

  const hashedIds = new Set<string>();
  for (const h of check.dataUnit.unitIdHashes ?? []) {
    const trimmed = h.trim().toLowerCase();
    if (SHA256_LOWERCASE_HEX_PATTERN.test(trimmed)) hashedIds.add(trimmed);
  }
  for (const rawId of check.dataUnit.unitIds) {
    const trimmed = rawId.trim();
    if (trimmed.length > 0) {
      hashedIds.add(hashNormalizedSampleId(trimmed));
    }
  }
  const sortedUnitIdHashes = Array.from(hashedIds).sort();

  const minimizedDataUnit: DataUnit = {
    ...(check.dataUnit.unitKind !== undefined ? { unitKind: check.dataUnit.unitKind } : {}),
    ...(check.dataUnit.unitColumn !== undefined ? { unitColumn: check.dataUnit.unitColumn } : {}),
    ...(check.dataUnit.unitColumnByInput !== undefined
      ? { unitColumnByInput: { ...check.dataUnit.unitColumnByInput } }
      : {}),
    ...(check.dataUnit.studyId !== undefined ? { studyId: check.dataUnit.studyId } : {}),
    unitIds: [],
    ...(sortedUnitIdHashes.length > 0 ? { unitIdHashes: sortedUnitIdHashes } : {}),
    inputHashes: [...check.dataUnit.inputHashes],
    derivedFromHashes: [...check.dataUnit.derivedFromHashes],
    cohortIds: [...check.dataUnit.cohortIds],
    rowFingerprintCounts: { ...check.dataUnit.rowFingerprintCounts },
    ...(check.dataUnit.rowFingerprintsTruncated === true ? { rowFingerprintsTruncated: true } : {}),
    ...(check.dataUnit.rowFingerprintsMissing === true ? { rowFingerprintsMissing: true } : {}),
    ...(check.dataUnit.hasMissingUnitIds === true ? { hasMissingUnitIds: true } : {}),
  };

  let minimalLastRun: CheckRunRecord | undefined;
  if (check.kind === "data" && check.lastRun !== undefined) {
    const minimalInputHashes: Record<string, string> = {};
    for (const [k, v] of Object.entries(check.lastRun.inputHashes)) {
      if (typeof v === "string" && v.trim().length > 0) {
        minimalInputHashes[k] = v.trim();
      }
    }
    if (Object.keys(minimalInputHashes).length > 0) {
      minimalLastRun = {
        command: "python3",
        args: [],
        pythonVersion: "0",
        scriptHash: "ancestry",
        paramsHash: "ancestry",
        inputHashes: minimalInputHashes,
        ...(check.lastRun.inputFileKinds !== undefined
          ? { inputFileKinds: { ...check.lastRun.inputFileKinds } }
          : {}),
        resultHash: "",
        exitCode: check.verdict === "failed" ? 1 : 0,
        durationMs: 0,
        ranAt: check.createdAt,
      };
    }
  }

  return {
    id: check.id,
    kind: check.kind,
    title: "Ancestry provenance record",
    role: check.role,
    verdict: check.verdict,
    summary: "Ancestry provenance record",
    dataUnit: minimizedDataUnit,
    declaredInputs: [...check.declaredInputs],
    ...(check.origin !== undefined ? { origin: check.origin } : {}),
    ...(check.evidenceSourceKind !== undefined ? { evidenceSourceKind: check.evidenceSourceKind } : {}),
    ...(check.kind === "passage" && check.passage !== undefined
      ? {
          passage: {
            sourceFile: check.passage.sourceFile,
            sourceHash: check.passage.sourceHash,
            page: check.passage.page,
            quote: "",
          },
        }
      : {}),
    ...(minimalLastRun !== undefined ? { lastRun: minimalLastRun } : {}),
    authoredBy: { actor: check.authoredBy.actor },
    createdAt: check.createdAt,
  };
}

function buildBundleReadme(projectTitle: string, hasAncestryChecks: boolean): string {
  const lines = [
    `# ${projectTitle} — Reproducible Bundle`,
    "",
    "## Reproduce and verify",
    "",
    "```bash",
    "python3 run_all.py",
    "```",
    "",
    "This runs every bundled data check from scratch, verifies SHA-256 input hashes, live claim values, prediction-graded verdicts, and Replicated provenance requirements against `expected/manifest.json`.",
    "",
    "## Provenance & unbundled ancestry metadata",
    "",
    ANCESTRY_PROVENANCE_NOTE,
    ...(hasAncestryChecks
      ? ["", "This bundle includes minimized `ancestryChecks` entries in `project.json` for anti-HARKing and transitive lineage verification."]
      : []),
    "",
  ];
  return lines.join("\n");
}

function sanitizeCheckForExport(check: Check, preserveInlineFingerprints = false): Check {
  const sanitizedDataUnit =
    !preserveInlineFingerprints && Object.keys(check.dataUnit.rowFingerprintCounts).length > 0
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
    ...(exportProject.sourceSamplingRecords !== undefined &&
    Object.keys(exportProject.sourceSamplingRecords).length > 0
      ? { sourceSamplingRecords: exportProject.sourceSamplingRecords }
      : {}),
    ...(exportProject.ancestryChecks !== undefined && Object.keys(exportProject.ancestryChecks).length > 0
      ? { ancestryChecks: exportProject.ancestryChecks }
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
  await copyFileCoW(sourcePath, targetPath);
  const actualHash = await sha256File(targetPath);
  if (actualHash !== expectedHash) {
    throw new Error(`Cannot export bundle: ${label} changed during export`);
  }
}

function encodeFigureDataUri(figureRel: string, bytes: Buffer): string | undefined {
  if (bytes.length === 0 || bytes.length > MAX_EMBEDDED_FIGURE_BYTES) {
    return undefined;
  }
  const lower = figureRel.toLowerCase();
  let mime: string | undefined;
  if (lower.endsWith(".svg")) {
    mime = "image/svg+xml";
  } else if (lower.endsWith(".png")) {
    mime = "image/png";
  } else if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) {
    mime = "image/jpeg";
  } else if (lower.endsWith(".webp")) {
    mime = "image/webp";
  }
  if (mime === undefined) {
    return undefined;
  }
  return `data:${mime};base64,${bytes.toString("base64")}`;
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
DEFAULT_TIMEOUT_SECONDS = 300.0
VALID_RESULT_VERDICTS = frozenset({"supports", "contradicts", "fragile", "inconclusive"})
PRESERVED_ENV_PYTHON_VARS = (
    "VIRTUAL_ENV",
    "CONDA_PREFIX",
    "LD_LIBRARY_PATH",
    "DYLD_LIBRARY_PATH",
    "SSL_CERT_FILE",
    "CUDA_VISIBLE_DEVICES",
)
REPLAY_LIMITATION_NOTICES = (
    "Replay runs Python checks directly on the host outside the Deep Dive desktop sandbox.",
    "Passage checks verify source file hashes (when bundled) and manifest metadata only; run_all.py does not re-verify PDF passage quotes or page text.",
)
ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
PKG_NAME_NORM_RE = re.compile(r"[-_.]+")
LOCK_PIN_RE = re.compile(r"^([A-Za-z0-9][A-Za-z0-9._-]*)==([A-Za-z0-9._+!-]+)(?:\\s*;(.*))?(?:\\s*\\\\)?\\s*$")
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


_MAX_JS_SAFE_INT = 9007199254740991


def _format_js_number(val: int | float) -> str:
    if isinstance(val, bool):
        raise TypeError("bool is not a JSON number")
    val_f = float(val)
    if not math.isfinite(val_f):
        raise ValueError(f"Cannot serialize non-finite number: {val!r}")
    if val_f == 0.0:
        return "0"
    if isinstance(val, int) and abs(val) <= _MAX_JS_SAFE_INT:
        return str(val)
    sign = "-" if val_f < 0.0 else ""
    with localcontext() as ctx:
        ctx.prec = 60
        dec = Decimal(repr(abs(val_f))).normalize()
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


def _serialize_scalar(val: Any) -> str:
    if isinstance(val, bool):
        return "true" if val else "false"
    if isinstance(val, str):
        return val
    if _is_number(val):
        return _format_js_number(val)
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
    if verdict == "failed":
        raise ValueError('Invalid result.verdict: "failed" is not permitted on an exit-0 check run')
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


def _canonicalize_json_numbers(value: Any) -> Any:
    if isinstance(value, bool) or value is None or isinstance(value, str):
        return value
    if isinstance(value, int):
        if abs(value) > _MAX_JS_SAFE_INT:
            return float(value)
        return value
    if isinstance(value, float):
        if math.isfinite(value):
            if value == 0.0:
                return 0
            if value.is_integer() and abs(value) <= _MAX_JS_SAFE_INT:
                return int(value)
        return value
    if isinstance(value, list):
        return [_canonicalize_json_numbers(item) for item in value]
    if isinstance(value, dict):
        return {k: _canonicalize_json_numbers(v) for k, v in value.items()}
    return value


def _normalize_payload_for_disk(payload: dict[str, Any]) -> dict[str, Any]:
    normalized: dict[str, Any] = {
        "verdict": payload["verdict"],
        "summary": payload["summary"],
        "metrics": _canonicalize_json_numbers(payload["metrics"]),
    }
    if payload.get("intervals") is not None and isinstance(payload["intervals"], dict):
        cleaned_intervals: dict[str, Any] = {}
        for k, v in payload["intervals"].items():
            if isinstance(v, dict) and "low" in v and "high" in v:
                cleaned_intervals[k] = {
                    "low": _canonicalize_json_numbers(v["low"]),
                    "high": _canonicalize_json_numbers(v["high"]),
                }
            else:
                cleaned_intervals[k] = _canonicalize_json_numbers(v)
        normalized["intervals"] = cleaned_intervals
    if payload.get("table") is not None and isinstance(payload["table"], dict):
        tbl = payload["table"]
        normalized["table"] = {
            "keyColumn": tbl["keyColumn"],
            "columns": tbl["columns"],
            "rows": _canonicalize_json_numbers(tbl["rows"]),
        }
    if payload.get("figurePath") is not None:
        normalized["figurePath"] = payload["figurePath"]
    if payload.get("needsData") is not None:
        normalized["needsData"] = payload["needsData"]
    if isinstance(payload.get("details"), dict):
        normalized["details"] = _canonicalize_json_numbers(payload["details"])
    return normalized


_MAX_JS_ARRAY_INDEX = 4294967294  # 2**32 - 2


def _js_array_index(key: str) -> int | None:
    if not key or not key.isascii() or not key.isdigit():
        return None
    if len(key) > 1 and key[0] == "0":
        return None
    val = int(key)
    return val if 0 <= val <= _MAX_JS_ARRAY_INDEX else None


def _js_ordered_items(mapping: dict[Any, Any]) -> list[tuple[str, Any]]:
    indexed: list[tuple[int, str, Any]] = []
    others: list[tuple[str, Any]] = []
    for raw_k, v in mapping.items():
        k = str(raw_k)
        idx = _js_array_index(k)
        if idx is not None:
            indexed.append((idx, k, v))
        else:
            others.append((k, v))
    indexed.sort(key=lambda item: item[0])
    return [(k, v) for _, k, v in indexed] + others


def _serialize_js_json(value: Any, indent: int | None, depth: int) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return _format_js_number(value)
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, list):
        if not value:
            return "[]"
        if indent is None:
            return "[" + ",".join(_serialize_js_json(item, None, 0) for item in value) + "]"
        pad = " " * (indent * depth)
        child_pad = " " * (indent * (depth + 1))
        items = ",\\n".join(f"{child_pad}{_serialize_js_json(item, indent, depth + 1)}" for item in value)
        return f"[\\n{items}\\n{pad}]"
    if isinstance(value, dict):
        if not value:
            return "{}"
        ordered = _js_ordered_items(value)
        if indent is None:
            return "{" + ",".join(
                f"{json.dumps(k, ensure_ascii=False)}:{_serialize_js_json(v, None, 0)}"
                for k, v in ordered
            ) + "}"
        pad = " " * (indent * depth)
        child_pad = " " * (indent * (depth + 1))
        entries = ",\\n".join(
            f"{child_pad}{json.dumps(k, ensure_ascii=False)}: {_serialize_js_json(v, indent, depth + 1)}"
            for k, v in ordered
        )
        return f"{{\\n{entries}\\n{pad}}}"
    raise TypeError(f"Object of type {type(value).__name__} is not JSON serializable")


def _canonical_json(value: Any, indent: int | None = 2) -> str:
    canonical = _canonicalize_json_numbers(value)
    rendered = _serialize_js_json(canonical, indent, 0)
    return rendered if indent is None else rendered + "\\n"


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

    actual_figure_path = actual.get("figurePath")
    expected_figure_path = expected.get("figurePath")
    if actual_figure_path != expected_figure_path:
        mismatches.append(
            f"{check_id}: figurePath mismatch (expected {expected_figure_path!r}, got {actual_figure_path!r})"
        )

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


def _effective_verdict(
    check_kind: str,
    payload: dict[str, Any],
    link: dict[str, Any],
    shared_boundaries: set[float] | None = None,
) -> str:
    verdict = payload.get("verdict")
    if verdict in ("failed", "stale"):
        return str(verdict)
    pred = link.get("predicts")
    if check_kind == "data" and isinstance(pred, dict):
        metric = pred.get("metric")
        intervals = payload.get("intervals")
        if (
            not isinstance(metric, str)
            or not isinstance(intervals, dict)
            or metric not in intervals
            or not isinstance(intervals[metric], dict)
        ):
            return "inconclusive"
        return _grade_interval_prediction(intervals[metric], pred, shared_boundaries)
    if link.get("direction") == "opposite":
        if verdict == "supports":
            return "contradicts"
        if verdict == "contradicts":
            return "supports"
    return str(verdict)


def _normalize_pkg_name(name: str) -> str:
    return PKG_NAME_NORM_RE.sub("-", name.strip()).lower()


def _marker_applies_to_platform(marker_expr: str) -> bool:
    marker = marker_expr.strip()
    if not marker:
        return True
    plat_match = re.search(r"sys_platform\\s*==\\s*['\\\"]([^'\\\"]+)['\\\"]", marker)
    if plat_match and sys.platform != plat_match.group(1):
        return False
    not_plat_match = re.search(r"sys_platform\\s*!=\\s*['\\\"]([^'\\\"]+)['\\\"]", marker)
    if not_plat_match and sys.platform == not_plat_match.group(1):
        return False
    os_match = re.search(r"os_name\\s*==\\s*['\\\"]([^'\\\"]+)['\\\"]", marker)
    if os_match and os.name != os_match.group(1):
        return False
    return True


def _parse_lockfile_pins(lock_path: Path) -> dict[str, str]:
    pins: dict[str, str] = {}
    for raw_line in lock_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or line.startswith("-"):
            continue
        match = LOCK_PIN_RE.match(line)
        if not match:
            continue
        marker = match.group(3)
        if marker is not None and not _marker_applies_to_platform(marker):
            continue
        pkg = _normalize_pkg_name(match.group(1))
        ver = match.group(2).strip()
        if pkg and ver:
            pins[pkg] = ver
    return pins


def _query_interpreter_packages(
    python_cmd: str,
    env: dict[str, str],
    timeout_s: float,
) -> tuple[dict[str, str] | None, str | None]:
    probe_code = (
        "import importlib.metadata as m, json, re; "
        "print(json.dumps({re.sub(r'[-_.]+', '-', (d.metadata.get('Name') or '')).lower(): d.version "
        "for d in m.distributions() if d.metadata.get('Name')}))"
    )
    try:
        proc = subprocess.run(
            [python_cmd, "-c", probe_code],
            env=env,
            capture_output=True,
            text=True,
            timeout=max(1.0, min(timeout_s, 30.0)),
            check=False,
        )
    except subprocess.TimeoutExpired:
        return None, f"package inspection timed out for interpreter {python_cmd!r}"
    except OSError as exc:
        return None, f"failed to inspect packages for interpreter {python_cmd!r}: {exc}"
    if proc.returncode != 0:
        return None, f"package inspection exited {proc.returncode} for {python_cmd!r}: {proc.stderr.strip()[:300]}"
    try:
        parsed = json.loads(proc.stdout)
        if not isinstance(parsed, dict):
            return None, f"unexpected package inspection output from {python_cmd!r}"
        return {str(k): str(v) for k, v in parsed.items()}, None
    except Exception as exc:
        return None, f"invalid package inspection JSON from {python_cmd!r}: {exc}"


def _verify_prediction_graded_verdicts(
    claims: list[dict[str, Any]],
    reproduced_results: dict[str, dict[str, Any]],
    expected_results: dict[str, dict[str, Any]],
    skipped_failed_ids: set[str],
) -> tuple[list[dict[str, Any]], list[str]]:
    verdicts_summary: list[dict[str, Any]] = []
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
            expected_graded = _effective_verdict("data", expected_res, link, shared_boundaries)
            actual_graded = _effective_verdict("data", actual_res, link, shared_boundaries)
            verdicts_summary.append(
                {
                    "claimId": claim_id,
                    "checkId": cid,
                    "metric": metric,
                    "rawVerdict": actual_res.get("verdict"),
                    "effectiveVerdict": actual_graded,
                }
            )
            if actual_graded != expected_graded:
                errors.append(
                    f"claim {claim_id}: prediction-graded verdict mismatch for check {cid!r} metric {metric!r} "
                    f"(expected {expected_graded!r}, got {actual_graded!r})"
                )
    return verdicts_summary, errors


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


def _publish_check_output(
    cid: str,
    out_dest: Path,
    tmp_out: Path,
    actual_payload: dict[str, Any],
    expected_result_path: Path,
    recorded_result_hash: str,
    expected_fig_rel: str | None,
    expected_fig_path: Path | None,
    recorded_fig_hash: str,
    replay_result_dest: Path,
    replay_out_dest: Path,
) -> tuple[str, str, bool, bool, bool, str | None, str | None, str | None]:
    actual_result_path = tmp_out / "result.json"
    actual_hash = _sha256_file(actual_result_path)
    expected_hash = _sha256_file(expected_result_path)
    existing_result = out_dest / "result.json"
    preserved_existing_bytes: bytes | None = None
    if (
        recorded_result_hash
        and existing_result.is_file()
        and not existing_result.is_symlink()
        and _sha256_file(existing_result) == recorded_result_hash
    ):
        preserved_existing_bytes = existing_result.read_bytes()

    result_differs = (
        actual_hash != expected_hash
        or (bool(recorded_result_hash) and actual_hash != recorded_result_hash)
    )

    fig_rel = actual_payload.get("figurePath")
    if not isinstance(fig_rel, str) or not fig_rel.strip():
        fig_rel = expected_fig_rel if isinstance(expected_fig_rel, str) and expected_fig_rel.strip() else None

    actual_fig_src: Path | None = None
    actual_fig_hash: str | None = None
    expected_fig_hash: str | None = None
    preserved_existing_fig_bytes: bytes | None = None
    figure_differs = False

    if isinstance(fig_rel, str):
        actual_fig_src = _resolve_inside(tmp_out, fig_rel, "figurePath")
        actual_fig_hash = _sha256_file(actual_fig_src)
        if expected_fig_path is not None and expected_fig_path.is_file() and not expected_fig_path.is_symlink():
            expected_fig_hash = _sha256_file(expected_fig_path)
        existing_fig = out_dest / Path(*fig_rel.split("/"))
        target_fig_hash = recorded_fig_hash or (expected_fig_hash or "")
        if (
            target_fig_hash
            and existing_fig.is_file()
            and not existing_fig.is_symlink()
            and _sha256_file(existing_fig) == target_fig_hash
        ):
            preserved_existing_fig_bytes = existing_fig.read_bytes()
        if expected_fig_hash is not None:
            figure_differs = (
                actual_fig_hash != expected_fig_hash
                or (bool(recorded_fig_hash) and actual_fig_hash != recorded_fig_hash)
            )
        elif recorded_fig_hash:
            figure_differs = actual_fig_hash != recorded_fig_hash

    differs_from_verified = result_differs or figure_differs

    if recorded_result_hash and expected_hash != recorded_result_hash:
        raise ValueError(
            f"{cid}: expected/{cid}/result.json SHA-256 ({expected_hash}) does not match "
            f"lastRun.resultHash ({recorded_result_hash}); refusing to publish mismatched result.json"
        )
    if (
        isinstance(fig_rel, str)
        and recorded_fig_hash
        and (expected_fig_hash is None or expected_fig_hash != recorded_fig_hash)
    ):
        raise ValueError(
            f"{cid}: expected/{cid}/{fig_rel} SHA-256 ({expected_fig_hash!r}) does not match "
            f"manifest expectedFigureHash ({recorded_fig_hash}); refusing to publish mismatched figure"
        )

    out_tmp = out_dest.parent / f".out.tmp.{os.getpid()}"
    if out_tmp.exists():
        shutil.rmtree(out_tmp)
    out_tmp.mkdir(parents=True, exist_ok=True)

    published_fig_hash: str | None = None
    try:
        if differs_from_verified:
            if preserved_existing_bytes is not None:
                (out_tmp / "result.json").write_bytes(preserved_existing_bytes)
                published_hash = recorded_result_hash
            else:
                shutil.copy2(expected_result_path, out_tmp / "result.json")
                published_hash = expected_hash

            if isinstance(fig_rel, str) and actual_fig_src is not None:
                fig_dst = out_tmp / Path(*fig_rel.split("/"))
                fig_dst.parent.mkdir(parents=True, exist_ok=True)
                if preserved_existing_fig_bytes is not None:
                    fig_dst.write_bytes(preserved_existing_fig_bytes)
                    published_fig_hash = recorded_fig_hash or expected_fig_hash
                elif expected_fig_path is not None and expected_fig_path.is_file() and not expected_fig_path.is_symlink():
                    shutil.copy2(expected_fig_path, fig_dst)
                    published_fig_hash = expected_fig_hash
                else:
                    raise ValueError(
                        f"{cid}: missing verified expected/{cid}/{fig_rel}; refusing to publish drifted figure beside original result.json"
                    )

            if replay_out_dest.exists():
                shutil.rmtree(replay_out_dest)
            replay_out_dest.mkdir(parents=True, exist_ok=True)
            shutil.copy2(actual_result_path, replay_out_dest / "result.json")
            replay_result_dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(actual_result_path, replay_result_dest)
            if isinstance(fig_rel, str) and actual_fig_src is not None:
                replay_fig_dst = replay_out_dest / Path(*fig_rel.split("/"))
                replay_fig_dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(actual_fig_src, replay_fig_dst)
        else:
            shutil.copy2(actual_result_path, out_tmp / "result.json")
            published_hash = actual_hash
            if isinstance(fig_rel, str) and actual_fig_src is not None:
                fig_dst = out_tmp / Path(*fig_rel.split("/"))
                fig_dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(actual_fig_src, fig_dst)
                published_fig_hash = actual_fig_hash
            if replay_result_dest.is_file() and not replay_result_dest.is_symlink():
                replay_result_dest.unlink()
            if replay_out_dest.exists():
                shutil.rmtree(replay_out_dest)

        out_bak = out_dest.parent / f".out.bak.{os.getpid()}"
        if out_bak.exists():
            shutil.rmtree(out_bak)
        moved_existing = False
        try:
            if out_dest.exists():
                out_dest.rename(out_bak)
                moved_existing = True
            out_tmp.rename(out_dest)
        except Exception:
            if moved_existing and out_bak.exists() and not out_dest.exists():
                out_bak.rename(out_dest)
            raise
        finally:
            if out_bak.exists():
                shutil.rmtree(out_bak, ignore_errors=True)
    finally:
        if out_tmp.exists():
            shutil.rmtree(out_tmp, ignore_errors=True)

    return (
        published_hash,
        actual_hash,
        differs_from_verified,
        result_differs,
        figure_differs,
        published_fig_hash,
        actual_fig_hash,
        fig_rel,
    )


_GLOBAL_SAMPLE_ID_SYSTEM_ALIASES = {
    "ukb_eid": "ukb_eid",
    "uk_biobank_eid": "ukb_eid",
    "ukbiobank_eid": "ukb_eid",
    "biosample": "biosample",
    "biosample_id": "biosample",
    "ncbi_biosample": "biosample",
    "sra_sample": "sra_sample",
    "sra_sample_id": "sra_sample",
    "geo_sample": "geo_sample",
    "geo_gsm": "geo_sample",
    "dbgap_subject_id": "dbgap_subject_id",
    "dbgap_id": "dbgap_subject_id",
    "orcid": "orcid",
    "orcid_id": "orcid",
}

_TABULAR_EXTENSIONS = (".csv", ".tsv", ".tab")
_BINARY_DATA_EXTENSIONS = (
    ".xlsx", ".xls", ".ods", ".parquet", ".h5ad", ".h5", ".hdf5", ".loom",
    ".rds", ".rda", ".rdata", ".npz", ".npy", ".feather", ".arrow", ".ipc",
    ".bam", ".cram", ".sam", ".bcf", ".vcf", ".fastq", ".fq", ".fasta", ".fa",
    ".fna", ".faa", ".bed", ".gff", ".gff3", ".gtf", ".mtx", ".nc", ".cdf",
    ".mat", ".sav", ".dta", ".sas7bdat", ".biom", ".mzml", ".mzxml", ".fcs",
    ".nii", ".json", ".jsonl", ".ndjson",
)
_COMPRESSED_DATA_SUFFIXES = (
    ".vcf.gz", ".fastq.gz", ".fq.gz", ".fasta.gz", ".fa.gz", ".fna.gz", ".faa.gz",
    ".bed.gz", ".gff.gz", ".gff3.gz", ".gtf.gz", ".mtx.gz", ".nii.gz", ".csv.gz",
    ".tsv.gz", ".tab.gz", ".sam.gz",
)


_PURE_INTEGER_ID_RE = re.compile(r"^[+-]?[0-9]+$", re.ASCII)


def _normalize_sample_id_for_overlap(raw: str) -> str:
    trimmed = raw.strip()
    if not trimmed:
        return ""
    if _PURE_INTEGER_ID_RE.match(trimmed):
        sign = "-" if trimmed.startswith("-") else ""
        unsigned = trimmed[1:] if trimmed[0] in "+-" else trimmed
        digits = unsigned.lstrip("0")
        return "0" if not digits else f"{sign}{digits}"
    return trimmed.lower()


def _hash_normalized_sample_id(raw: str) -> str:
    return hashlib.sha256(_normalize_sample_id_for_overlap(raw).encode("utf-8")).hexdigest()


def _extract_unit_identities(du: dict[str, Any]) -> tuple[set[str], set[str]]:
    raw_norm = {
        norm
        for u in (du.get("unitIds") or [])
        if (norm := _normalize_sample_id_for_overlap(str(u)))
    }
    hashed = {
        str(h).strip().lower()
        for h in (du.get("unitIdHashes") or [])
        if str(h).strip()
    }
    return raw_norm, hashed


def _unit_identities_overlap(
    raw_a: set[str],
    hash_a: set[str],
    raw_b: set[str],
    hash_b: set[str],
) -> bool:
    if (not raw_a and not hash_a) or (not raw_b and not hash_b):
        return False
    if raw_a and raw_b:
        if raw_a & raw_b:
            return True
        if not hash_a and not hash_b:
            return False
    all_h_a = set(hash_a) | {hashlib.sha256(n.encode("utf-8")).hexdigest() for n in raw_a}
    all_h_b = set(hash_b) | {hashlib.sha256(n.encode("utf-8")).hexdigest() for n in raw_b}
    return bool(all_h_a & all_h_b)


def _normalize_sample_id_system(raw: str) -> str:
    canonical = re.sub(r"[\\s-]+", "_", raw.strip().lower())
    return _GLOBAL_SAMPLE_ID_SYSTEM_ALIASES.get(canonical, canonical)


def _classify_input_kind_by_ext(name: str) -> str:
    lower = name.replace("\\\\", "/").strip().lower()
    if any(lower.endswith(sfx) for sfx in _COMPRESSED_DATA_SUFFIXES):
        return "binary-data"
    if any(lower.endswith(ext) for ext in _TABULAR_EXTENSIONS):
        return "tabular"
    if any(lower.endswith(ext) for ext in _BINARY_DATA_EXTENSIONS):
        return "binary-data"
    if lower.endswith(".pdf"):
        return "pdf"
    if lower.endswith((".md", ".markdown", ".txt", ".rst", ".rtf", ".doc", ".docx")):
        return "notes"
    return "other"


def _is_eligible_measured_check(check: dict[str, Any]) -> bool:
    if check.get("kind") != "data":
        return False
    src_kind = check.get("evidenceSourceKind")
    if src_kind is not None and src_kind != "measured":
        return False
    declared = check.get("declaredInputs")
    if not isinstance(declared, list) or len(declared) == 0:
        return False
    last_run = check.get("lastRun")
    if not isinstance(last_run, dict) or not isinstance(last_run.get("inputHashes"), dict):
        return False
    input_hashes = last_run["inputHashes"]
    recorded_kinds = last_run.get("inputFileKinds") if isinstance(last_run.get("inputFileKinds"), dict) else {}
    has_data = False
    for inp in declared:
        h = input_hashes.get(inp)
        if not isinstance(h, str) or not h.strip():
            return False
        k = recorded_kinds.get(inp) or _classify_input_kind_by_ext(inp)
        if k in ("tabular", "binary-data"):
            has_data = True
    return has_data


def _verify_replicated_claims(
    project_meta: dict[str, Any],
    claims: list[dict[str, Any]],
    manifest_claims_by_id: dict[str, dict[str, Any]],
    checks_by_id: dict[str, dict[str, Any]],
    check_row_fps: dict[str, dict[str, int]],
    verified_verdicts_by_id: dict[str, Any],
    verified_sources: dict[str, str],
    reproduced_results: dict[str, dict[str, Any]],
    verified_baseline_result_hashes: dict[str, str] | None = None,
) -> tuple[list[str], list[str]]:
    errors: list[str] = []
    verified_replicated: list[str] = []
    baseline_result_hashes = verified_baseline_result_hashes or {}
    sampling_records = project_meta.get("sourceSamplingRecords")
    if not isinstance(sampling_records, dict):
        sampling_records = {}
    ancestry_checks = project_meta.get("ancestryChecks")
    if not isinstance(ancestry_checks, dict):
        ancestry_checks = {}
    require_break_it = bool(project_meta.get("requireBreakItForReplication", True))
    claims_by_id: dict[str, dict[str, Any]] = {
        str(c["id"]): c for c in claims if isinstance(c, dict) and isinstance(c.get("id"), str)
    }

    # Build transitive derivedFromHashes lineage graph across all exported + ancestry checks.
    parents_by_hash: dict[str, set[str]] = {}
    all_checks_list: list[dict[str, Any]] = list(checks_by_id.values()) + [
        c for c in ancestry_checks.values() if isinstance(c, dict)
    ]
    for chk in all_checks_list:
        du = chk.get("dataUnit") if isinstance(chk.get("dataUnit"), dict) else {}
        derived = {str(h).strip().lower() for h in (du.get("derivedFromHashes") or []) if str(h).strip()}
        if not derived:
            continue
        inputs = {str(h).strip().lower() for h in (du.get("inputHashes") or []) if str(h).strip()}
        passage = chk.get("passage")
        if isinstance(passage, dict) and isinstance(passage.get("sourceHash"), str) and passage["sourceHash"].strip():
            inputs.add(passage["sourceHash"].strip().lower())
        for inp_h in inputs:
            parents_by_hash.setdefault(inp_h, set()).update(d for d in derived if d != inp_h)

    def _expand_lineage(chk: dict[str, Any]) -> set[str]:
        du = chk.get("dataUnit") if isinstance(chk.get("dataUnit"), dict) else {}
        seeds = {
            str(h).strip().lower()
            for h in list(du.get("inputHashes") or []) + list(du.get("derivedFromHashes") or [])
            if str(h).strip()
        }
        passage = chk.get("passage")
        if isinstance(passage, dict) and isinstance(passage.get("sourceHash"), str) and passage["sourceHash"].strip():
            seeds.add(passage["sourceHash"].strip().lower())
        closure = set(seeds)
        stack = list(seeds)
        while stack:
            cur = stack.pop()
            for parent in parents_by_hash.get(cur, ()):
                if parent not in closure:
                    closure.add(parent)
                    stack.append(parent)
        return closure

    def _is_valid_sampling_record(rec: Any) -> bool:
        if not isinstance(rec, dict):
            return False
        if rec.get("confirmedBy") != "scientist":
            return False
        for req_f in ("sourceFile", "sourceHash", "sampledPopulation", "sampleIdSystem", "cohortId", "confirmedAt"):
            if not isinstance(rec.get(req_f), str) or not rec[req_f].strip():
                return False
        return True

    valid_sampling_records: list[dict[str, Any]] = [
        rec
        for key, rec in sampling_records.items()
        if _is_valid_sampling_record(rec) and str(rec.get("sourceFile", "")).strip() == str(key).strip()
    ]

    def _resolve_sampling(chk: dict[str, Any]) -> tuple[list[dict[str, Any]], str | None]:
        declared = chk.get("declaredInputs") or []
        last_run = chk.get("lastRun") if isinstance(chk.get("lastRun"), dict) else {}
        run_hashes = last_run.get("inputHashes") if isinstance(last_run.get("inputHashes"), dict) else {}
        recorded_kinds = last_run.get("inputFileKinds") if isinstance(last_run.get("inputFileKinds"), dict) else {}
        primary_inputs = [
            inp for inp in declared
            if (recorded_kinds.get(inp) or _classify_input_kind_by_ext(inp)) in ("tabular", "binary-data")
        ]
        if not primary_inputs:
            return [], "no measured data inputs"
        matched: list[dict[str, Any]] = []
        matched_hashes: set[str] = set()
        du = chk.get("dataUnit") if isinstance(chk.get("dataUnit"), dict) else {}
        unit_col_by_input = du.get("unitColumnByInput") if isinstance(du.get("unitColumnByInput"), dict) else None
        for inp in primary_inputs:
            expected_h = (verified_sources.get(inp) or run_hashes.get(inp) or "").strip().lower()
            if not expected_h:
                return [], f"missing verified SHA-256 hash for {inp!r}"
            rec = sampling_records.get(inp)
            if not isinstance(rec, dict):
                return [], f"missing scientist-confirmed SourceSamplingRecord for {inp!r}"
            if str(rec.get("sourceFile", "")).strip() != inp:
                return [], f"SourceSamplingRecord for {inp!r} has mismatched sourceFile {rec.get('sourceFile')!r}"
            if rec.get("confirmedBy") != "scientist":
                return [], f"SourceSamplingRecord for {inp!r} is not scientist-confirmed"
            if str(rec.get("sourceHash", "")).strip().lower() != expected_h:
                return [], f"SourceSamplingRecord hash mismatch for {inp!r}"
            for req_f in ("sampledPopulation", "sampleIdSystem", "cohortId", "confirmedAt"):
                if not isinstance(rec.get(req_f), str) or not rec[req_f].strip():
                    return [], f"SourceSamplingRecord for {inp!r} missing {req_f}"
            matched.append(rec)
            matched_hashes.add(expected_h)

        # Ensure no extra unconfirmed measured inputHash exists in dataUnit.inputHashes outside declaredInputs.
        non_data_declared_hashes: set[str] = set()
        for inp in declared:
            if inp in primary_inputs:
                continue
            h_val = (verified_sources.get(inp) or run_hashes.get(inp) or "").strip().lower()
            if h_val:
                non_data_declared_hashes.add(h_val)
        for raw_h in (du.get("inputHashes") or []):
            h_norm = str(raw_h).strip().lower()
            if not h_norm or h_norm in matched_hashes or h_norm in non_data_declared_hashes:
                continue
            extra_rec = next(
                (r for r in valid_sampling_records if str(r.get("sourceHash", "")).strip().lower() == h_norm),
                None,
            )
            if extra_rec is None:
                return [], f"unconfirmed extra inputHash {h_norm!r} in dataUnit.inputHashes"
            matched.append(extra_rec)
            matched_hashes.add(h_norm)

        tabular_recs = [
            rec for rec in matched
            if (recorded_kinds.get(rec["sourceFile"]) or _classify_input_kind_by_ext(rec["sourceFile"])) == "tabular"
        ]
        for rec in matched:
            src_file = rec["sourceFile"]
            is_tabular = (recorded_kinds.get(src_file) or _classify_input_kind_by_ext(src_file)) == "tabular"
            conf_col = rec.get("sampleIdColumn")
            expected_col = conf_col.strip() if isinstance(conf_col, str) else ""
            if is_tabular and not expected_col:
                return [], f"missing scientist-confirmed sampleIdColumn for tabular source {src_file!r}"
            if expected_col:
                if unit_col_by_input is not None:
                    actual_col = str(unit_col_by_input.get(src_file, "")).strip()
                elif len(matched) == 1 or (is_tabular and len(tabular_recs) == 1):
                    actual_col = str(du.get("unitColumn") or "").strip()
                else:
                    actual_col = ""
                if actual_col != expected_col:
                    return [], (
                        f"sampleIdColumn mismatch for {src_file!r} "
                        f"(expected {expected_col!r}, extracted {actual_col or '(none)'!r})"
                    )
        return matched, None

    def _get_row_fps_for_check(cid: str, chk: dict[str, Any]) -> dict[str, int]:
        if cid in check_row_fps:
            return check_row_fps[cid]
        du = chk.get("dataUnit") if isinstance(chk.get("dataUnit"), dict) else {}
        inline = du.get("rowFingerprintCounts")
        if isinstance(inline, dict):
            return {str(k): int(v) for k, v in inline.items() if isinstance(v, int) and v > 0}
        return {}

    def _pair_checks_disjoint(
        cid_a: str,
        chk_a: dict[str, Any],
        cid_b: str,
        chk_b: dict[str, Any],
        allow_passage_ancestor: bool = False,
    ) -> tuple[bool, str]:
        du_a = chk_a.get("dataUnit") if isinstance(chk_a.get("dataUnit"), dict) else {}
        du_b = chk_b.get("dataUnit") if isinstance(chk_b.get("dataUnit"), dict) else {}
        if _expand_lineage(chk_a) & _expand_lineage(chk_b):
            return False, "shared input or transitive derived lineage"

        agent_cohorts_a = {str(c).strip().lower() for c in (du_a.get("cohortIds") or []) if str(c).strip()}
        agent_cohorts_b = {str(c).strip().lower() for c in (du_b.get("cohortIds") or []) if str(c).strip()}
        if agent_cohorts_a & agent_cohorts_b:
            return False, "shared cohortIds"

        if allow_passage_ancestor and chk_b.get("kind") == "passage" and _is_eligible_measured_check(chk_a):
            return True, "disjoint-from-passage-ancestor"

        if du_a.get("rowFingerprintsTruncated") is True or du_b.get("rowFingerprintsTruncated") is True:
            return False, "truncated row fingerprints"
        if du_a.get("rowFingerprintsMissing") is True or du_b.get("rowFingerprintsMissing") is True:
            return False, "missing row fingerprints"

        fps_a = _get_row_fps_for_check(cid_a, chk_a)
        fps_b = _get_row_fps_for_check(cid_b, chk_b)
        for cid, chk, fps in ((cid_a, chk_a, fps_a), (cid_b, chk_b, fps_b)):
            declared = chk.get("declaredInputs") or []
            last_run = chk.get("lastRun") if isinstance(chk.get("lastRun"), dict) else {}
            recorded_kinds = last_run.get("inputFileKinds") if isinstance(last_run.get("inputFileKinds"), dict) else {}
            has_tabular = any((recorded_kinds.get(inp) or _classify_input_kind_by_ext(inp)) == "tabular" for inp in declared)
            if has_tabular and not fps:
                return False, f"{cid} missing row-fingerprints.json"

        shared_rows = sum(min(cnt, fps_b.get(h, 0)) for h, cnt in fps_a.items() if cnt > 0 and fps_b.get(h, 0) > 0)
        if shared_rows > 0:
            return False, f"shared canonical rows ({shared_rows})"

        recs_a, err_a = _resolve_sampling(chk_a)
        if err_a is not None:
            return False, f"{cid_a}: {err_a}"
        recs_b, err_b = _resolve_sampling(chk_b)
        if err_b is not None:
            return False, f"{cid_b}: {err_b}"

        cohorts_a = {r["cohortId"].strip().lower() for r in recs_a}
        cohorts_b = {r["cohortId"].strip().lower() for r in recs_b}
        if cohorts_a & cohorts_b:
            return False, "shared scientist-confirmed cohortId"

        sys_a = {_normalize_sample_id_system(r["sampleIdSystem"]) for r in recs_a}
        sys_b = {_normalize_sample_id_system(r["sampleIdSystem"]) for r in recs_b}
        if len(sys_a) != 1 or len(sys_b) != 1 or sys_a != sys_b:
            return False, "incompatible sampleIdSystem across contributing files"

        raw_a, hash_a = _extract_unit_identities(du_a)
        raw_b, hash_b = _extract_unit_identities(du_b)
        if _unit_identities_overlap(raw_a, hash_a, raw_b, hash_b):
            return False, "overlapping unitIds"
        if (not raw_a and not hash_a) or (not raw_b and not hash_b):
            return False, "missing unitIds"
        if du_a.get("hasMissingUnitIds") is True or du_b.get("hasMissingUnitIds") is True:
            return False, "one or more rows have a blank value in the confirmed sample ID column"
        return True, "disjoint"

    def _pair_is_disjoint(cid_a: str, cid_b: str) -> tuple[bool, str]:
        return _pair_checks_disjoint(cid_a, checks_by_id[cid_a], cid_b, checks_by_id[cid_b])

    def _collect_refined_ancestor_ids(claim: dict[str, Any]) -> list[str]:
        anc_ids: list[str] = []
        seen_anc: set[str] = set()
        for raw_id in (claim.get("refinedFromCheckIds") or []):
            if isinstance(raw_id, str) and raw_id.strip() and raw_id not in seen_anc:
                seen_anc.add(raw_id)
                anc_ids.append(raw_id)
        visited_claims: set[str] = {str(claim.get("id", ""))}
        cursor = claim.get("refinedFrom")
        while isinstance(cursor, str) and cursor and cursor not in visited_claims:
            visited_claims.add(cursor)
            parent = claims_by_id.get(cursor)
            if parent is None:
                break
            for link in (parent.get("evidence") or []):
                if isinstance(link, dict) and link.get("role") != "context":
                    cid = link.get("checkId")
                    if isinstance(cid, str) and cid and cid not in seen_anc:
                        seen_anc.add(cid)
                        anc_ids.append(cid)
            for saved_id in (parent.get("refinedFromCheckIds") or []):
                if isinstance(saved_id, str) and saved_id and saved_id not in seen_anc:
                    seen_anc.add(saved_id)
                    anc_ids.append(saved_id)
            cursor = parent.get("refinedFrom")
        return anc_ids

    def _normalize_measured_input_path(raw: str) -> str:
        norm = raw.strip().replace("\\\\", "/")
        while norm.startswith("./"):
            norm = norm[2:]
        return re.sub(r"/{2,}", "/", norm)

    def _extract_verified_measured_file_hashes(chk: dict[str, Any]) -> dict[str, str]:
        if not _is_eligible_measured_check(chk):
            return {}
        last_run = chk.get("lastRun") if isinstance(chk.get("lastRun"), dict) else {}
        run_hashes = last_run.get("inputHashes") if isinstance(last_run.get("inputHashes"), dict) else {}
        recorded_kinds = last_run.get("inputFileKinds") if isinstance(last_run.get("inputFileKinds"), dict) else {}
        out: dict[str, str] = {}
        for inp in (chk.get("declaredInputs") or []):
            if not isinstance(inp, str) or not inp.strip():
                continue
            kind = recorded_kinds.get(inp) or _classify_input_kind_by_ext(inp)
            if kind not in ("tabular", "binary-data"):
                continue
            raw_h = run_hashes.get(inp)
            h = raw_h.strip().lower() if isinstance(raw_h, str) else ""
            if not h:
                continue
            vs_h = verified_sources.get(inp)
            if not isinstance(vs_h, str) or vs_h.strip().lower() != h:
                continue
            norm_path = _normalize_measured_input_path(inp)
            if norm_path:
                out[norm_path] = h
        return out

    def _compute_target_check_run_hash(
        target_cid: str,
        target_chk: dict[str, Any] | None,
    ) -> str | None:
        if not isinstance(target_chk, dict):
            return None
        last_run = target_chk.get("lastRun")
        if not isinstance(last_run, dict):
            return None
        raw_script_hash = last_run.get("scriptHash")
        raw_params_hash = last_run.get("paramsHash")
        raw_result_hash = last_run.get("resultHash")
        script_hash = raw_script_hash.strip() if isinstance(raw_script_hash, str) else ""
        params_hash = raw_params_hash.strip() if isinstance(raw_params_hash, str) else ""
        fallback_result_hash = baseline_result_hashes.get(target_cid)
        result_hash = (
            raw_result_hash.strip()
            if isinstance(raw_result_hash, str) and raw_result_hash.strip()
            else (fallback_result_hash.strip() if isinstance(fallback_result_hash, str) else "")
        )
        if not (script_hash and params_hash and result_hash):
            return None
        raw_input_hashes = last_run.get("inputHashes")
        run_input_entries: list[tuple[str, str]] = []
        if isinstance(raw_input_hashes, dict):
            for k, v in raw_input_hashes.items():
                ks = k.strip() if isinstance(k, str) else ""
                vs = v.strip() if isinstance(v, str) else ""
                if ks and vs:
                    run_input_entries.append((ks, vs))
        run_input_entries.sort(key=lambda item: item[0].encode("utf-16-be"))
        if run_input_entries:
            input_fp = ",".join(f"{k}={v}" for k, v in run_input_entries)
        else:
            du = target_chk.get("dataUnit")
            du_hashes = du.get("inputHashes") if isinstance(du, dict) else None
            cleaned = sorted(
                (h.strip() for h in (du_hashes if isinstance(du_hashes, list) else []) if isinstance(h, str) and h.strip()),
                key=lambda s: s.encode("utf-16-be"),
            )
            input_fp = ",".join(cleaned)
        return f"{script_hash}:{params_hash}:{result_hash}:{input_fp}"

    def _validate_targeted_check_freshness(
        check_id: str,
        check: dict[str, Any],
        role_label: str,
        checks_map: dict[str, dict[str, Any]],
        out_errors: list[str],
    ) -> bool:
        target_cid_val = check.get("targetCheckId")
        if not isinstance(target_cid_val, str) or not target_cid_val.strip():
            return True
        trimmed_target = target_cid_val.strip()
        target_obj = checks_map.get(trimmed_target)
        current_run_hash = _compute_target_check_run_hash(trimmed_target, target_obj)
        if current_run_hash is None:
            if isinstance(target_obj, dict) and target_obj.get("kind") == "data":
                out_errors.append(
                    f"targeted {role_label} check {check_id!r} (targeting {trimmed_target!r}) has unverifiable target check metadata: "
                    f"target check is missing required lastRun/baseline hashes to verify targetCheckRunHash"
                )
                return False
            return True
        recorded_run_hash = check.get("targetCheckRunHash")
        if (
            not isinstance(recorded_run_hash, str)
            or not recorded_run_hash.strip()
            or recorded_run_hash != current_run_hash
        ):
            out_errors.append(
                f"targeted {role_label} check {check_id!r} (targeting {trimmed_target!r}) has stale target metadata: "
                f"targetCheckRunHash is missing or does not match target check's current run hash"
            )
            return False
        return True

    for claim in claims:
        if not isinstance(claim, dict):
            continue
        claim_id = str(claim.get("id", ""))
        m_claim = manifest_claims_by_id.get(claim_id)
        if not isinstance(m_claim, dict) or m_claim.get("primaryStatus") != "replicated":
            continue

        ancestor_check_ids = _collect_refined_ancestor_ids(claim)
        evidence = claim.get("evidence") or []
        active_core_ids: set[str] = {
            str(l.get("checkId", ""))
            for l in evidence
            if isinstance(l, dict)
            and l.get("role") in ("primary", "replication")
            and str(l.get("checkId", "")) in checks_by_id
        }
        supporting_ids: list[str] = []
        supporting_break_it_checks: list[tuple[dict[str, Any], bool]] = []
        has_valid_measured_break_it = False
        has_unhealthy_break_it = False
        stale_target_errors: list[str] = []
        has_orphaned_control = False
        has_fragility = False
        has_contradiction = False
        missing_linked_error: str | None = None

        for link in evidence:
            if not isinstance(link, dict):
                continue
            cid = str(link.get("checkId", ""))
            role = link.get("role")
            chk = checks_by_id.get(cid)
            if not isinstance(chk, dict):
                missing_linked_error = f"linked {role} check {cid!r} is missing from bundle"
                if role == "break-it":
                    has_unhealthy_break_it = True
                continue
            kind = str(chk.get("kind", ""))
            if kind == "data":
                payload = reproduced_results.get(cid)
                if not isinstance(payload, dict):
                    payload = {"verdict": verified_verdicts_by_id.get(cid)}
            else:
                payload = {"verdict": verified_verdicts_by_id.get(cid)}
            raw_verdict = payload.get("verdict")
            pred = link.get("predicts")
            shared_boundaries = (
                _collect_shared_competing_boundaries(claim, pred["metric"], claims)
                if isinstance(pred, dict) and isinstance(pred.get("metric"), str)
                else None
            )
            eff_verdict = _effective_verdict(kind, payload, link, shared_boundaries)
            target_cid = chk.get("targetCheckId")
            target_not_active = (
                role in ("control", "break-it")
                and isinstance(target_cid, str)
                and bool(target_cid.strip())
                and target_cid.strip() not in active_core_ids
            )
            is_valid_raw = raw_verdict not in ("failed", "stale")
            if is_valid_raw and not target_not_active and raw_verdict == "fragile":
                has_fragility = True

            if role in ("primary", "replication"):
                if kind == "data" and is_valid_raw and _is_eligible_measured_check(chk):
                    if eff_verdict == "contradicts":
                        has_contradiction = True
                    elif eff_verdict == "supports":
                        anc_ok = True
                        for anc_id in ancestor_check_ids:
                            anc_chk = checks_by_id.get(anc_id) or (
                                ancestry_checks.get(anc_id) if isinstance(ancestry_checks.get(anc_id), dict) else None
                            )
                            if anc_chk is None:
                                anc_ok = False
                                break
                            ok_anc, _ = _pair_checks_disjoint(
                                cid, chk, anc_id, anc_chk, allow_passage_ancestor=True
                            )
                            if not ok_anc:
                                anc_ok = False
                                break
                        if anc_ok:
                            supporting_ids.append(cid)
            elif role == "control":
                if target_not_active:
                    has_orphaned_control = True
                elif eff_verdict in ("fragile", "contradicts", "failed", "stale"):
                    has_fragility = True
                else:
                    _validate_targeted_check_freshness(cid, chk, "control", checks_by_id, stale_target_errors)
            elif role == "break-it":
                if target_not_active:
                    has_unhealthy_break_it = True
                    continue
                if raw_verdict in ("failed", "stale") or eff_verdict in ("failed", "stale"):
                    has_unhealthy_break_it = True
                    continue
                # Validate targetCheckRunHash freshness on EVERY active targeted break-it BEFORE
                # filtering to supporting targets, matching evaluator.ts freshness rules.
                target_run_hash_stale = not _validate_targeted_check_freshness(
                    cid, chk, "break-it", checks_by_id, stale_target_errors
                )
                if eff_verdict in ("fragile", "contradicts"):
                    has_fragility = True
                elif eff_verdict == "supports" and _is_eligible_measured_check(chk):
                    supporting_break_it_checks.append((chk, target_run_hash_stale))

        has_excluded_targeted_non_supporting_break_it = False
        has_excluded_targeted_no_overlap_break_it = False
        has_excluded_untargeted_break_it = False
        if supporting_break_it_checks:
            supporting_id_set = set(supporting_ids)
            supporting_measured_by_path: dict[str, set[str]] = {}
            for sup_cid in supporting_ids:
                sup_chk = checks_by_id.get(sup_cid)
                if isinstance(sup_chk, dict):
                    for norm_p, h in _extract_verified_measured_file_hashes(sup_chk).items():
                        supporting_measured_by_path.setdefault(norm_p, set()).add(h)
            for bi_chk, target_run_hash_stale in supporting_break_it_checks:
                bi_target = bi_chk.get("targetCheckId")
                bi_measured = _extract_verified_measured_file_hashes(bi_chk)
                if isinstance(bi_target, str) and bi_target.strip():
                    trimmed_target = bi_target.strip()
                    if trimmed_target in supporting_id_set:
                        if target_run_hash_stale:
                            continue
                        target_chk = checks_by_id.get(trimmed_target)
                        target_measured = (
                            _extract_verified_measured_file_hashes(target_chk)
                            if isinstance(target_chk, dict)
                            else {}
                        )
                        if any(target_measured.get(p) == h for p, h in bi_measured.items()):
                            has_valid_measured_break_it = True
                            continue
                        has_excluded_targeted_no_overlap_break_it = True
                    else:
                        has_excluded_targeted_non_supporting_break_it = True
                    continue
                if any(h in supporting_measured_by_path.get(p, ()) for p, h in bi_measured.items()):
                    has_valid_measured_break_it = True
                    continue
                has_excluded_untargeted_break_it = True

        claim_has_error = False
        if missing_linked_error is not None:
            errors.append(f"claim {claim_id}: manifest primaryStatus='replicated' invalid ({missing_linked_error})")
            continue
        if has_orphaned_control:
            errors.append(
                f"claim {claim_id}: manifest primaryStatus='replicated' has orphaned control check targeting inactive primary"
            )
            continue
        if has_contradiction or has_fragility:
            errors.append(
                f"claim {claim_id}: manifest primaryStatus='replicated' invalid due to contradicting or fragile linked check"
            )
            claim_has_error = True
        if stale_target_errors:
            for stale_msg in stale_target_errors:
                errors.append(
                    f"claim {claim_id}: manifest primaryStatus='replicated' invalid ({stale_msg})"
                )
            claim_has_error = True
        if has_contradiction or has_fragility:
            continue
        if has_unhealthy_break_it:
            errors.append(
                f"claim {claim_id}: manifest primaryStatus='replicated' has unhealthy (failed/stale/fragile/contradicting) break-it check"
            )
            claim_has_error = True
        if require_break_it and not has_valid_measured_break_it:
            if supporting_break_it_checks:
                reason_parts: list[str] = []
                if has_excluded_targeted_non_supporting_break_it:
                    reason_parts.append(
                        "targeted break-it check(s) do not target an active supporting measured primary/replication check"
                    )
                if has_excluded_targeted_no_overlap_break_it:
                    reason_parts.append(
                        "targeted break-it check(s) share no verified measured data file with matching path and SHA-256 hash with their target check"
                    )
                if has_excluded_untargeted_break_it:
                    reason_parts.append(
                        "untargeted break-it check(s) share no verified measured data file with matching path and SHA-256 hash with active supporting measured checks"
                    )
                if reason_parts:
                    errors.append(
                        f"claim {claim_id}: manifest primaryStatus='replicated' lacks a passing eligible measured-data break-it check "
                        f"({'; '.join(reason_parts)})"
                    )
                elif not claim_has_error:
                    errors.append(
                        f"claim {claim_id}: manifest primaryStatus='replicated' lacks a passing eligible measured-data break-it check"
                    )
            else:
                errors.append(
                    f"claim {claim_id}: manifest primaryStatus='replicated' lacks a passing eligible measured-data break-it check"
                )
            claim_has_error = True
        if claim_has_error:
            continue

        found_disjoint_pair = False
        reasons: list[str] = []
        for idx_i in range(len(supporting_ids)):
            for idx_j in range(idx_i + 1, len(supporting_ids)):
                ok_pair, pair_reason = _pair_is_disjoint(supporting_ids[idx_i], supporting_ids[idx_j])
                if ok_pair:
                    found_disjoint_pair = True
                    break
                reasons.append(f"({supporting_ids[idx_i]}, {supporting_ids[idx_j]}): {pair_reason}")
            if found_disjoint_pair:
                break

        if not found_disjoint_pair:
            detail = "; ".join(reasons[:3]) if reasons else "fewer than 2 supporting measured data checks"
            errors.append(
                f"claim {claim_id}: manifest primaryStatus='replicated' cannot be verified from exported provenance/row-fingerprints ({detail})"
            )
        else:
            verified_replicated.append(claim_id)

    return verified_replicated, errors


def main() -> int:
    parser = argparse.ArgumentParser(description="Verify and reproduce all checks in a Deep Dive v2 bundle.")
    parser.add_argument(
        "--tolerance",
        type=float,
        default=DEFAULT_TOLERANCE,
        help="Absolute numeric tolerance for metric and table verification.",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=DEFAULT_TIMEOUT_SECONDS,
        help="Per-check execution timeout in seconds (default: 300).",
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
    if not math.isfinite(args.timeout) or args.timeout <= 0:
        sys.stderr.write(f"ERROR: --timeout must be a positive finite number of seconds (got {args.timeout!r})\\n")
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
    warnings: list[str] = []
    notices: list[str] = list(REPLAY_LIMITATION_NOTICES)
    verified_sources: dict[str, str] = {}
    verified_checks: list[dict[str, Any]] = []
    reproduced_results: dict[str, dict[str, Any]] = {}
    expected_results: dict[str, dict[str, Any]] = {}
    environment_checks: dict[str, dict[str, Any]] = {}
    prediction_graded_verdicts: list[dict[str, Any]] = []

    try:
        project_meta_raw = json.loads((bundle_dir / "project.json").read_text(encoding="utf-8"))
        if not isinstance(project_meta_raw, dict):
            raise ValueError("project.json must be a JSON object")
        project_meta: dict[str, Any] = project_meta_raw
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

    base_lock_path = bundle_dir / "${REQUIREMENTS_LOCK_FILE}"
    base_lock_pins: dict[str, str] | None = None
    expected_lock_hash = manifest.get("requirementsLockHash")
    if expected_lock_hash is not None:
        if not isinstance(expected_lock_hash, str) or not expected_lock_hash.strip():
            errors.append("manifest: invalid requirementsLockHash")
        else:
            if not base_lock_path.is_file() or base_lock_path.is_symlink():
                errors.append("manifest: missing ${REQUIREMENTS_LOCK_FILE}")
            else:
                actual_lock_hash = _sha256_file(base_lock_path)
                if actual_lock_hash != expected_lock_hash:
                    errors.append(
                        f"manifest: SHA-256 mismatch for ${REQUIREMENTS_LOCK_FILE} (expected {expected_lock_hash}, got {actual_lock_hash})"
                    )
                else:
                    base_lock_pins = _parse_lockfile_pins(base_lock_path)
    elif base_lock_path.is_file() and not base_lock_path.is_symlink():
        base_lock_pins = _parse_lockfile_pins(base_lock_path)
    else:
        warnings.append(
            "Missing lockfile ${REQUIREMENTS_LOCK_FILE} in bundle; base Python package versions cannot be verified."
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
    check_row_fps: dict[str, dict[str, int]] = {}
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
            fp_rel = manifest_entry.get("rowFingerprintsFile")
            expected_fp_hash = manifest_entry.get("rowFingerprintsHash")
            if fp_rel is not None:
                try:
                    safe_fp_rel = _assert_safe_rel_path(fp_rel, f"{cid}.rowFingerprintsFile")
                    if not safe_fp_rel.startswith(check_prefix):
                        raise ValueError(f"rowFingerprintsFile must reside under {check_prefix!r}")
                    fp_src = _resolve_inside(bundle_dir, safe_fp_rel, f"{cid}.rowFingerprintsFile")
                except Exception as exc:
                    errors.append(f"{cid}: unsafe rowFingerprintsFile: {exc}")
                    fp_src = None
                if fp_src is not None:
                    if not fp_src.is_file():
                        errors.append(f"{cid}: missing {safe_fp_rel}")
                    else:
                        actual_fp_hash = _sha256_file(fp_src)
                        if isinstance(expected_fp_hash, str) and expected_fp_hash.strip() and actual_fp_hash != expected_fp_hash:
                            errors.append(
                                f"{cid}: SHA-256 mismatch for {safe_fp_rel} (expected {expected_fp_hash}, got {actual_fp_hash})"
                            )
                        else:
                            try:
                                parsed_fp = json.loads(fp_src.read_text(encoding="utf-8"))
                                if not isinstance(parsed_fp, dict) or not all(
                                    isinstance(k, str) and isinstance(v, int) and not isinstance(v, bool) and v > 0
                                    for k, v in parsed_fp.items()
                                ):
                                    errors.append(f"{cid}: {safe_fp_rel} must map row hashes to positive integers")
                                else:
                                    check_row_fps[cid] = parsed_fp
                            except Exception as exc:
                                errors.append(f"{cid}: invalid {safe_fp_rel}: {exc}")
            else:
                default_fp = checks_dir / cid / "${ROW_FINGERPRINTS_FILE}"
                if default_fp.is_file() and not default_fp.is_symlink():
                    try:
                        parsed_fp = json.loads(default_fp.read_text(encoding="utf-8"))
                        if isinstance(parsed_fp, dict):
                            check_row_fps[cid] = {
                                str(k): int(v) for k, v in parsed_fp.items() if isinstance(v, int) and not isinstance(v, bool) and v > 0
                            }
                    except Exception:
                        pass
                else:
                    inline_fp = (check.get("dataUnit") or {}).get("rowFingerprintCounts")
                    if isinstance(inline_fp, dict) and inline_fp:
                        check_row_fps[cid] = {
                            str(k): int(v) for k, v in inline_fp.items() if isinstance(v, int) and not isinstance(v, bool) and v > 0
                        }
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
        not_bundled_checks = [c for c in verified_checks if c.get("status") == "not_bundled"]
        not_bundled_sources = [s for s in reference_source_statuses if s.get("status") == "not_bundled"]
        report = {
            "ok": False,
            "tolerance": args.tolerance,
            "timeoutSeconds": args.timeout,
            "verifiedSources": sorted(verified_sources.keys()),
            "verifiedSourceCount": len(verified_sources),
            "notBundledSourceCount": len(not_bundled_sources),
            "referenceSources": reference_source_statuses,
            "verifiedChecks": verified_checks,
            "verifiedCheckCount": sum(1 for c in verified_checks if c.get("status") != "not_bundled"),
            "notBundledCheckCount": len(not_bundled_checks),
            "notBundledChecks": not_bundled_checks,
            "resolvedLiveValues": [],
            "predictionGradedVerdicts": [],
            "environmentChecks": environment_checks,
            "warnings": warnings,
            "notices": notices,
            "errors": errors,
        }
        print(json.dumps(report, indent=2))
        for notice in notices:
            sys.stderr.write(f"NOTICE: {notice}\\n")
        for warn in warnings:
            sys.stderr.write(f"WARNING: {warn}\\n")
        for err in errors:
            sys.stderr.write(f"ERROR: {err}\\n")
        return 1

    # Step 2, 3, 4 & 5: Execute each data check in a clean temp workspace, verify results AND claim rendering
    # completely BEFORE publishing any outputs into checks/<id>/out/.
    staged_to_publish: list[
        tuple[str, Path, Path, dict[str, Any], Path, str, str, str | None, Path | None, str]
    ] = []
    resolved_live_values: list[dict[str, Any]] = []
    installed_pkgs_cache: dict[tuple[str, tuple[tuple[str, str], ...]], tuple[dict[str, str] | None, str | None]] = {}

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
            if cid in env_python_overrides:
                for env_var in PRESERVED_ENV_PYTHON_VARS:
                    if env_var in os.environ:
                        minimal_env[env_var] = os.environ[env_var]

            # Check the actual interpreter for this check against both requirements.lock.txt
            # and per-check resolved-requirements.lock.txt (when present).
            preserved_key = tuple(
                sorted((k, minimal_env[k]) for k in PRESERVED_ENV_PYTHON_VARS if k in minimal_env)
            )
            cache_key = (check_python, preserved_key)
            if cache_key not in installed_pkgs_cache:
                installed_pkgs_cache[cache_key] = _query_interpreter_packages(
                    check_python,
                    minimal_env,
                    args.timeout,
                )
            installed_pkgs, inspect_err = installed_pkgs_cache[cache_key]
            checked_lock_files: list[str] = []
            missing_lock_files: list[str] = []
            pkg_mismatches: list[dict[str, Any]] = []
            checked_pkg_names: set[str] = set()

            resolved_lock_rel = manifest_entry.get("resolvedLockFile")
            if isinstance(resolved_lock_rel, str) and resolved_lock_rel.strip():
                try:
                    resolved_lock_path = _resolve_inside(bundle_dir, resolved_lock_rel, f"{cid}.resolvedLockFile")
                    if resolved_lock_path.is_file() and not resolved_lock_path.is_symlink():
                        checked_lock_files.append(resolved_lock_rel)
                        resolved_pins = _parse_lockfile_pins(resolved_lock_path)
                        if installed_pkgs is not None:
                            for pkg_name, exp_ver in sorted(resolved_pins.items()):
                                checked_pkg_names.add(pkg_name)
                                inst_ver = installed_pkgs.get(pkg_name)
                                if inst_ver != exp_ver:
                                    pkg_mismatches.append(
                                        {
                                            "package": pkg_name,
                                            "expected": exp_ver,
                                            "installed": inst_ver,
                                            "lockFile": resolved_lock_rel,
                                        }
                                    )
                    else:
                        missing_lock_files.append(resolved_lock_rel)
                except Exception:
                    missing_lock_files.append(str(resolved_lock_rel))

            if base_lock_pins is not None:
                checked_lock_files.append("${REQUIREMENTS_LOCK_FILE}")
                if installed_pkgs is not None:
                    for pkg_name, exp_ver in sorted(base_lock_pins.items()):
                        if pkg_name in checked_pkg_names:
                            continue
                        inst_ver = installed_pkgs.get(pkg_name)
                        if inst_ver != exp_ver:
                            pkg_mismatches.append(
                                {
                                    "package": pkg_name,
                                    "expected": exp_ver,
                                    "installed": inst_ver,
                                    "lockFile": "${REQUIREMENTS_LOCK_FILE}",
                                }
                            )
            else:
                missing_lock_files.append("${REQUIREMENTS_LOCK_FILE}")

            env_check_entry: dict[str, Any] = {
                "python": check_python,
                "checkedLockFiles": checked_lock_files,
                "missingLockFiles": missing_lock_files,
                "mismatches": pkg_mismatches,
                "ok": inspect_err is None and len(missing_lock_files) == 0 and len(pkg_mismatches) == 0,
            }
            if inspect_err is not None:
                env_check_entry["inspectionError"] = inspect_err
                warnings.append(f"{cid}: {inspect_err}")
            elif pkg_mismatches:
                sample = ", ".join(
                    f"{m['package']} (expected {m['expected']}, installed {m['installed'] or 'missing'} [{m['lockFile']}])"
                    for m in pkg_mismatches[:5]
                )
                more = f" (+{len(pkg_mismatches) - 5} more)" if len(pkg_mismatches) > 5 else ""
                warnings.append(
                    f"{cid}: interpreter {check_python!r} has {len(pkg_mismatches)} package mismatch(es) vs lockfile: {sample}{more}"
                )
            environment_checks[cid] = env_check_entry

            try:
                proc = subprocess.run(
                    [check_python, "script.py", "--params", "params.json", "--out", "out"],
                    cwd=str(tmp_dir),
                    env=minimal_env,
                    capture_output=True,
                    text=True,
                    timeout=args.timeout,
                    check=False,
                )
            except subprocess.TimeoutExpired:
                errors.append(f"{cid}: script timed out after {args.timeout:g}s (increase with --timeout)")
                continue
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
                needs_disk_rewrite = isinstance(raw_actual, dict) and (
                    isinstance(raw_actual.get("table"), list)
                    or ("details" in raw_actual and not isinstance(raw_actual.get("details"), dict))
                )
                actual_payload = _validate_result_payload(raw_actual, tmp_out)
                if needs_disk_rewrite:
                    rewritten_text = _canonical_json(_normalize_payload_for_disk(actual_payload), indent=2)
                    result_path.write_text(rewritten_text, encoding="utf-8")
                    actual_payload = json.loads(rewritten_text)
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

            # Require every expected figure declared in expected/manifest.json (or expected result.json)
            # to be freshly produced in tmp_out even if a modified script omitted figurePath from result.json.
            expected_fig_rel = manifest_entry.get("expectedFigurePath")
            if not isinstance(expected_fig_rel, str) or not expected_fig_rel.strip():
                expected_fig_rel = expected_payload.get("figurePath") if isinstance(expected_payload, dict) else None
            if isinstance(expected_fig_rel, str) and expected_fig_rel.strip():
                if actual_payload.get("figurePath") != expected_fig_rel:
                    mismatches.append(
                        f"{cid}: expected figurePath {expected_fig_rel!r} missing or changed in replayed result.json (got {actual_payload.get('figurePath')!r})"
                    )
                try:
                    replayed_fig_path = _resolve_inside(
                        tmp_out,
                        expected_fig_rel,
                        f"{cid}.expectedFigurePath",
                        allow_symlinks=False,
                    )
                    if not replayed_fig_path.is_file() or replayed_fig_path.stat().st_size == 0:
                        mismatches.append(
                            f"{cid}: expected figure file out/{expected_fig_rel} was not produced (or is empty) during replay"
                        )
                except Exception as exc:
                    mismatches.append(
                        f"{cid}: expected figure file out/{expected_fig_rel} invalid or missing: {exc}"
                    )

            if mismatches:
                errors.extend(mismatches)
                continue

            reproduced_results[cid] = actual_payload
            expected_results[cid] = expected_payload
            recorded_result_hash = str((check.get("lastRun") or {}).get("resultHash") or "").strip()
            manifest_result_hash = str(manifest_entry.get("expectedResultHash") or "").strip()
            recorded_fig_hash = str(manifest_entry.get("expectedFigureHash") or "").strip()
            expected_fig_path_obj: Path | None = None
            if isinstance(expected_fig_rel, str) and expected_fig_rel.strip():
                try:
                    expected_fig_path_obj = _resolve_inside(
                        expected_dir,
                        f"{cid}/{expected_fig_rel}",
                        f"{cid}.expectedFigure",
                        allow_symlinks=False,
                    )
                except Exception as exc:
                    errors.append(f"{cid}: unsafe expectedFigurePath {expected_fig_rel!r}: {exc}")
                    continue
            staged_to_publish.append(
                (
                    cid,
                    out_dest,
                    tmp_out,
                    actual_payload,
                    expected_result_path,
                    recorded_result_hash,
                    manifest_result_hash,
                    expected_fig_rel if isinstance(expected_fig_rel, str) and expected_fig_rel.strip() else None,
                    expected_fig_path_obj,
                    recorded_fig_hash,
                )
            )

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
            prediction_graded_verdicts, pred_errors = _verify_prediction_graded_verdicts(
                claims,
                reproduced_results,
                expected_results,
                skipped_failed_ids,
            )
            errors.extend(pred_errors)

        # Step 4b: Confirm every exported check's replayed/verified verdict matches expected/manifest.json.
        replicated_claims_verified: list[str] = []
        verified_verdicts_by_id: dict[str, Any] = {}
        if not errors:
            verified_verdicts_by_id = {
                item["checkId"]: item.get("verdict") for item in verified_checks
            }
            for cid, _out_dest, _tmp_out, actual_payload, _exp_path, _rec_hash, _man_hash, _efr, _efp, _rfh in staged_to_publish:
                verified_verdicts_by_id[cid] = actual_payload.get("verdict")
            for cid, manifest_entry in sorted(manifest_checks_by_id.items()):
                if cid not in verified_verdicts_by_id:
                    errors.append(f"{cid}: missing verified replay verdict for manifest check")
                elif verified_verdicts_by_id[cid] != manifest_entry.get("verdict"):
                    errors.append(
                        f"{cid}: replayed verdict mismatch against manifest (expected {manifest_entry.get('verdict')!r}, got {verified_verdicts_by_id[cid]!r})"
                    )

        # Step 4c: Verify original expected/<id>/result.json and expected/<id>/<figure> hashes BEFORE
        # verifying replicated claims or publishing any outputs on EVERY replay (including repeat replays),
        # so external reformatting or tampering fails loudly with zero partial writes and never lists
        # unverified claims under replicatedClaimsVerified.
        verified_baseline_result_hashes: dict[str, str] = {}
        if not errors:
            for (
                cid,
                _out_dest,
                _tmp_out,
                _actual_payload,
                expected_result_path,
                recorded_result_hash,
                manifest_result_hash,
                expected_fig_rel,
                expected_fig_path_obj,
                recorded_fig_hash,
            ) in staged_to_publish:
                expected_hash = _sha256_file(expected_result_path)
                if not recorded_result_hash and not manifest_result_hash:
                    errors.append(
                        f"{cid}: missing baseline result hash (both check.json lastRun.resultHash and "
                        f"manifest expectedResultHash are missing or blank); refusing to publish unverified result.json"
                    )
                else:
                    baseline_ok = True
                    if recorded_result_hash and expected_hash != recorded_result_hash:
                        errors.append(
                            f"{cid}: expected/{cid}/result.json SHA-256 mismatch against check.json lastRun.resultHash "
                            f"(expected {recorded_result_hash}, got {expected_hash}); refusing to publish mismatched result.json"
                        )
                        baseline_ok = False
                    if manifest_result_hash and expected_hash != manifest_result_hash:
                        errors.append(
                            f"{cid}: expected/{cid}/result.json SHA-256 mismatch against manifest expectedResultHash "
                            f"(expected {manifest_result_hash}, got {expected_hash}); refusing to publish mismatched result.json"
                        )
                        baseline_ok = False
                    if baseline_ok:
                        verified_baseline_result_hashes[cid] = expected_hash
                if isinstance(expected_fig_rel, str):
                    if not recorded_fig_hash:
                        errors.append(
                            f"{cid}: manifest declares figure '{expected_fig_rel}' without expectedFigureHash"
                        )
                    elif expected_fig_path_obj is None or not expected_fig_path_obj.is_file() or expected_fig_path_obj.is_symlink():
                        errors.append(f"{cid}: missing expected/{cid}/{expected_fig_rel} declared in manifest")
                    else:
                        actual_exp_fig_hash = _sha256_file(expected_fig_path_obj)
                        if actual_exp_fig_hash != recorded_fig_hash:
                            errors.append(
                                f"{cid}: expected/{cid}/{expected_fig_rel} SHA-256 mismatch against manifest expectedFigureHash "
                                f"(expected {recorded_fig_hash}, got {actual_exp_fig_hash})"
                            )

        # Step 4d: Verify replicated claims ONLY after verdict replay and Step 4c baseline hash checks pass.
        if not errors:
            replicated_claims_verified, rep_errors = _verify_replicated_claims(
                project_meta,
                claims,
                manifest_claims_by_id,
                checks_by_id,
                check_row_fps,
                verified_verdicts_by_id,
                verified_sources,
                reproduced_results,
                verified_baseline_result_hashes,
            )
            errors.extend(rep_errors)

        # Step 5: Only publish outputs into checks/<id>/out/ AFTER all verification checks succeed.
        if not errors:
            for (
                cid,
                out_dest,
                tmp_out,
                actual_payload,
                expected_result_path,
                recorded_result_hash,
                _manifest_result_hash,
                expected_fig_rel,
                expected_fig_path_obj,
                recorded_fig_hash,
            ) in staged_to_publish:
                replay_result_dest = checks_dir / cid / "replay_result.json"
                replay_out_dest = checks_dir / cid / "replay_out"
                (
                    published_hash,
                    actual_hash,
                    differs_from_verified,
                    result_differs,
                    figure_differs,
                    published_fig_hash,
                    actual_fig_hash,
                    fig_rel,
                ) = _publish_check_output(
                    cid,
                    out_dest,
                    tmp_out,
                    actual_payload,
                    expected_result_path,
                    recorded_result_hash,
                    expected_fig_rel,
                    expected_fig_path_obj,
                    recorded_fig_hash,
                    replay_result_dest,
                    replay_out_dest,
                )
                verified_entry: dict[str, Any] = {
                    "checkId": cid,
                    "kind": "data",
                    "verdict": actual_payload["verdict"],
                    "resultHash": published_hash,
                }
                if published_fig_hash is not None:
                    verified_entry["figureHash"] = published_fig_hash
                if differs_from_verified:
                    replay_rel = f"checks/{cid}/replay_result.json"
                    replay_out_rel = f"checks/{cid}/replay_out"
                    verified_entry["replayResultHash"] = actual_hash
                    verified_entry["replayResultFile"] = replay_rel
                    verified_entry["replayOutputDir"] = replay_out_rel
                    verified_entry["differsWithinTolerance"] = True
                    if isinstance(fig_rel, str) and actual_fig_hash is not None:
                        verified_entry["replayFigures"] = [
                            {
                                "figurePath": fig_rel,
                                "replayFile": f"{replay_out_rel}/{fig_rel}",
                                "expectedHash": published_fig_hash,
                                "replayHash": actual_fig_hash,
                                "differs": figure_differs,
                            }
                        ]
                    if result_differs and figure_differs:
                        notices.append(
                            f"{cid}: replay verified within tolerance (kept originally verified out/result.json and original figure; saved replay outputs to {replay_out_rel})"
                        )
                    elif figure_differs:
                        notices.append(
                            f"{cid}: replayed figure differed from originally exported figure (kept original figure in out/; saved replay outputs to {replay_out_rel})"
                        )
                    else:
                        notices.append(
                            f"{cid}: replay verified within tolerance (kept originally verified out/result.json; saved replay output to {replay_rel} and {replay_out_rel})"
                        )
                verified_checks.append(verified_entry)

    not_bundled_checks = [c for c in verified_checks if c.get("status") == "not_bundled"]
    not_bundled_sources = [s for s in reference_source_statuses if s.get("status") == "not_bundled"]
    if not_bundled_sources:
        missing_refs = ", ".join(s["relPath"] for s in not_bundled_sources)
        warnings.append(
            f"{len(not_bundled_sources)} reference PDF(s) are not_bundled and excluded from verified counts: {missing_refs}"
        )

    report = {
        "ok": len(errors) == 0,
        "tolerance": args.tolerance,
        "timeoutSeconds": args.timeout,
        "verifiedSources": sorted(verified_sources.keys()),
        "verifiedSourceCount": len(verified_sources),
        "notBundledSourceCount": len(not_bundled_sources),
        "referenceSources": reference_source_statuses,
        "verifiedChecks": verified_checks,
        "verifiedCheckCount": sum(1 for c in verified_checks if c.get("status") != "not_bundled"),
        "notBundledCheckCount": len(not_bundled_checks),
        "notBundledChecks": not_bundled_checks,
        "skippedFailedChecks": manifest_skipped_raw,
        "resolvedLiveValues": resolved_live_values,
        "predictionGradedVerdicts": prediction_graded_verdicts,
        "replicatedClaimsVerified": replicated_claims_verified,
        "environmentChecks": environment_checks,
        "warnings": warnings,
        "notices": notices,
        "errors": errors,
    }
    print(json.dumps(report, indent=2))
    for notice in notices:
        sys.stderr.write(f"NOTICE: {notice}\\n")
    for warn in warnings:
        sys.stderr.write(f"WARNING: {warn}\\n")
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
      const retiredClaimIds = new Set(
        project.claims.filter((claim) => claim.retiredAt !== undefined).map((claim) => claim.id),
      );
      const claimsById = new Map(project.claims.map((claim) => [claim.id, claim]));

      exportedChecks = [];
      skippedChecks = [];
      warnings = [];

      // Decide which question Answers are current BEFORE scanning exported live-value refs so
      // refreshed mixed-question Answers are exported while stale Answers about dismissed evidence
      // are omitted and never drag dismissed checks into the export.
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
      const hasMatchingCurrentV2AnswerBasis = (q: ProjectQuestion): boolean => {
        const basis = q.answerBasis?.trim();
        if (!basis || !basis.startsWith(QUESTION_ANSWER_BASIS_PREFIX)) return false;
        return computeQuestionAnswerBasisBrowser(evaluated, q.id) === basis;
      };
      const evaluateExportQuestionAnswer = (q: ProjectQuestion): { drop: boolean; warning?: string } => {
        if (q.answerSummary === undefined || q.answerSummary.trim().length === 0) {
          return { drop: false };
        }
        if ((liveCountByQuestionId.get(q.id) ?? 0) === 0) {
          return { drop: true };
        }
        if (isQuestionAnswerBasisStale(evaluated, q)) {
          return {
            drop: true,
            warning: `Omitted out-of-date Answer for question "${q.id}" from export`,
          };
        }
        if (excludedQuestionIds.has(q.id) && !hasMatchingCurrentV2AnswerBasis(q)) {
          return {
            drop: true,
            warning: `Omitted out-of-date Answer for question "${q.id}" from export because retired claims changed its evidence without a refreshed Answer basis`,
          };
        }
        return { drop: false };
      };

      const freshAnswerQuestionIdsBeforeStrip = new Set<string>();
      const exportedQuestions: ProjectQuestion[] | undefined =
        project.questions !== undefined && project.questions.length > 0
          ? normalizedQuestions.map((q): ProjectQuestion => {
              const decision = evaluateExportQuestionAnswer(q);
              if (decision.warning !== undefined) {
                warnings.push(decision.warning);
              }
              if (!decision.drop) {
                if (
                  q.answerSummary !== undefined &&
                  q.answerSummary.trim().length > 0 &&
                  q.answerStaleReason === undefined &&
                  hasMatchingCurrentV2AnswerBasis(q)
                ) {
                  freshAnswerQuestionIdsBeforeStrip.add(q.id);
                }
                return q;
              }
              const {
                answerSummary: _droppedAns,
                answerBasis: _droppedBasis,
                answerStaleReason: _droppedStaleReason,
                ...restQ
              } = q;
              return restQ;
            })
          : undefined;

      let exportedSingleAnswerSummary: string | undefined;
      if (exportedQuestions === undefined && project.answerSummary !== undefined) {
        const primaryQ = normalizedQuestions[0];
        if (primaryQ !== undefined) {
          const decision = evaluateExportQuestionAnswer(primaryQ);
          if (decision.warning !== undefined) {
            warnings.push(decision.warning);
          }
          if (!decision.drop) {
            exportedSingleAnswerSummary = project.answerSummary;
          }
        } else if ((liveCountByQuestionId.get(primaryQuestionId) ?? 0) > 0 && !excludedQuestionIds.has(primaryQuestionId)) {
          exportedSingleAnswerSummary = project.answerSummary;
        }
      }

      const allCheckIds = Object.keys(project.checks).sort();
      const liveValueReferencedCheckIds = new Set<string>();
      const requiredCheckIds = new Set<string>();
      const activeLinkedCheckIds = new Set<string>();
      const ancestryOnlyCheckIds = new Set<string>();
      const ancestorCheckIdsByClaimId = new Map<string, string[]>();
      const supersededOnActiveClaimCheckIds = new Set<string>();
      const supersededByClaimId = new Map<string, Set<string>>();
      const skippedSupersededCheckIds = new Set<string>();
      const skippedOptionalFailedCheckIds = new Set<string>();
      const retiredLinkedCheckIds = new Set<string>();

      const scanExportedLiveValueRefs = (text: string | undefined): void => {
        if (typeof text !== "string" || text.length === 0) return;
        for (const ref of parseValueRefs(text).refs) {
          liveValueReferencedCheckIds.add(ref.checkId);
          requiredCheckIds.add(ref.checkId);
          activeLinkedCheckIds.add(ref.checkId);
        }
      };

      // Scan project-level exported prose and exported questions/Answers.
      scanExportedLiveValueRefs(project.title);
      scanExportedLiveValueRefs(project.question);
      scanExportedLiveValueRefs(project.scopeNotes);
      scanExportedLiveValueRefs(project.overviewSummary);
      for (const suggested of project.suggestedQuestions ?? []) {
        scanExportedLiveValueRefs(suggested);
      }
      if (exportedQuestions !== undefined) {
        for (const q of exportedQuestions) {
          scanExportedLiveValueRefs(q.text);
          scanExportedLiveValueRefs(q.answerSummary);
        }
      } else {
        scanExportedLiveValueRefs(exportedSingleAnswerSummary);
      }

      for (const claim of project.claims) {
        if (claim.retiredAt !== undefined) {
          for (const ref of parseValueRefs(claim.text).refs) {
            retiredLinkedCheckIds.add(ref.checkId);
          }
          if (claim.needsData !== undefined) {
            for (const ref of parseValueRefs(claim.needsData).refs) {
              retiredLinkedCheckIds.add(ref.checkId);
            }
          }
          for (const link of claim.evidence) {
            retiredLinkedCheckIds.add(link.checkId);
          }
          continue;
        }

        const supersededForClaim = computeSupersededCheckIdsForClaim(
          claim,
          project.checks,
          evaluated.checkFreshness,
        );
        supersededByClaimId.set(claim.id, supersededForClaim);
        scanExportedLiveValueRefs(claim.text);
        scanExportedLiveValueRefs(claim.needsData);
        scanExportedLiveValueRefs(claim.relevanceNote);

        for (const link of claim.evidence) {
          if (supersededForClaim.has(link.checkId)) {
            supersededOnActiveClaimCheckIds.add(link.checkId);
            continue;
          }
          activeLinkedCheckIds.add(link.checkId);
          if (link.role === "primary" || link.role === "replication" || link.role === "control") {
            requiredCheckIds.add(link.checkId);
          }
        }

        // Preserve historical ancestor checks referenced by refinedFromCheckIds (and refinedFrom
        // ancestor chain) in exportedProject.ancestryChecks (NOT activeLinkedCheckIds) so retired
        // parent checks stay provenance-only without blocking export or being re-run in run_all.py.
        const claimAncestors = new Set<string>();
        const hasCheckOrAncestry = (id: string): boolean =>
          Object.hasOwn(project.checks, id) ||
          (project.ancestryChecks !== undefined && Object.hasOwn(project.ancestryChecks, id));
        for (const ancestorCheckId of claim.refinedFromCheckIds ?? []) {
          if (hasCheckOrAncestry(ancestorCheckId)) {
            ancestryOnlyCheckIds.add(ancestorCheckId);
            claimAncestors.add(ancestorCheckId);
          }
        }
        const visitedAncestors = new Set<string>([claim.id]);
        let cursor = claim.refinedFrom;
        while (cursor !== undefined && !visitedAncestors.has(cursor)) {
          visitedAncestors.add(cursor);
          const parent = claimsById.get(cursor);
          if (!parent) break;
          for (const link of parent.evidence) {
            if (link.role !== "context" && hasCheckOrAncestry(link.checkId)) {
              ancestryOnlyCheckIds.add(link.checkId);
              claimAncestors.add(link.checkId);
            }
          }
          for (const savedId of parent.refinedFromCheckIds ?? []) {
            if (hasCheckOrAncestry(savedId)) {
              ancestryOnlyCheckIds.add(savedId);
              claimAncestors.add(savedId);
            }
          }
          cursor = parent.refinedFrom;
        }
        if (claimAncestors.size > 0) {
          ancestorCheckIdsByClaimId.set(claim.id, Array.from(claimAncestors));
        }
      }

      for (const change of project.trackedChanges) {
        const isExportedPendingChange =
          change.status === "pending" &&
          !retiredClaimIds.has(change.claimId) &&
          (liveClaimIds.has(change.claimId) || change.kind === "add-claim");
        if (isExportedPendingChange) {
          // Do not let a pending change resurrect a check already superseded on an active claim.
          const targetsSuperseded =
            (change.targetCheckId !== undefined && supersededOnActiveClaimCheckIds.has(change.targetCheckId)) ||
            (change.proposedEvidence?.some((link) => supersededOnActiveClaimCheckIds.has(link.checkId)) ?? false);
          if (targetsSuperseded) {
            continue;
          }
          scanExportedLiveValueRefs(change.proposedText);
          scanExportedLiveValueRefs(change.reason);
          scanExportedLiveValueRefs(change.proposedNeedsData);
          scanExportedLiveValueRefs(change.proposedRelevanceNote);
          for (const link of change.proposedEvidence ?? []) {
            if (!supersededOnActiveClaimCheckIds.has(link.checkId)) {
              activeLinkedCheckIds.add(link.checkId);
            }
          }
          if (change.targetCheckId !== undefined && !supersededOnActiveClaimCheckIds.has(change.targetCheckId)) {
            activeLinkedCheckIds.add(change.targetCheckId);
          }
          continue;
        }
        if (!liveClaimIds.has(change.claimId) || change.status === "rejected") {
          for (const link of change.proposedEvidence ?? []) {
            retiredLinkedCheckIds.add(link.checkId);
          }
          if (change.targetCheckId !== undefined) {
            retiredLinkedCheckIds.add(change.targetCheckId);
          }
        }
      }

      for (const checkId of liveValueReferencedCheckIds) {
        if (!Object.hasOwn(project.checks, checkId)) {
          throw new Error(`Cannot export bundle: exported live value references missing check "${checkId}"`);
        }
      }
      for (const checkId of activeLinkedCheckIds) {
        if (!Object.hasOwn(project.checks, checkId)) {
          throw new Error(`Cannot export bundle: active claim depends on missing check "${checkId}"`);
        }
      }

      const manifestSkippedFailedChecks: SkippedExportCheck[] = [];
      const exportedChecksMap: Record<string, Check> = {};
      const embeddedFigures: Record<string, string> = {};
      const figureReadTasks: Array<{ checkId: string; safeFigureRel: string; fullPath: string }> = [];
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
        expectedFigurePath?: string;
        expectedFigureFull?: string;
        expectedFigureHash?: string;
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
        const isDataFailed =
          check.kind === "data" && (check.verdict === "failed" || !check.lastRun || check.lastRun.exitCode !== 0);
        const isPassageFailed = check.kind === "passage" && check.verdict === "failed";

        if (
          supersededOnActiveClaimCheckIds.has(checkId) &&
          !activeLinkedCheckIds.has(checkId) &&
          (freshness?.isStale || isDataFailed || isPassageFailed)
        ) {
          const reason = "Superseded by a newer check";
          skippedSupersededCheckIds.add(checkId);
          skippedChecks.push({ checkId, reason });
          warnings.push(`Skipped superseded check "${checkId}": ${reason}`);
          manifestSkippedFailedChecks.push({ checkId, reason });
          continue;
        }
        if (retiredLinkedCheckIds.has(checkId) && !activeLinkedCheckIds.has(checkId)) {
          const reason = freshness?.isStale
            ? `Check is stale (${freshness.reasons.join("; ")})`
            : "Used only by dismissed or retired claim(s)";
          skippedChecks.push({ checkId, reason });
          warnings.push(`Skipped dismissed/retired-only check "${checkId}": ${reason}`);
          continue;
        }
        // MF #11b: A check NOT referenced by any live claim's active evidence/live value/pending change
        // that IS referenced only as refinedFrom ancestry MUST be classified exclusively as an ancestry
        // check so its raw source & full sampling record are never bundled and it always minimizes.
        if (ancestryOnlyCheckIds.has(checkId) && !activeLinkedCheckIds.has(checkId)) {
          const reason = "Referenced only as refinedFrom ancestry provenance (minimized in ancestryChecks)";
          skippedChecks.push({ checkId, reason });
          warnings.push(`Skipped ancestry-only check "${checkId}": ${reason}`);
          continue;
        }
        // MF #1c & MF #6: Never select unlinked checks (not in activeLinkedCheckIds, liveValueReferencedCheckIds,
        // or active non-superseded pendingChangeReferencedCheckIds) as full exported checks. If an unlinked
        // check is needed only for transitive A -> B -> C derivation, the lineage pass below classifies it
        // exclusively into ancestryChecks as a hash-only "derivation-link"; otherwise it is omitted cleanly.
        if (!activeLinkedCheckIds.has(checkId)) {
          const reason = freshness?.isStale
            ? `Check is stale (${freshness.reasons.join("; ")})`
            : "Not linked to any live claim, exported live value, or pending tracked change";
          skippedChecks.push({ checkId, reason });
          warnings.push(`Skipped unlinked check "${checkId}": ${reason}`);
          continue;
        }
        if (freshness?.isStale) {
          if (liveValueReferencedCheckIds.has(checkId)) {
            throw new Error(
              `Cannot export bundle: exported live value references stale check "${checkId}" (${freshness.reasons.join("; ")})`,
            );
          }
          if (activeLinkedCheckIds.has(checkId)) {
            throw new Error(`Cannot export bundle: check "${checkId}" is stale (${freshness.reasons.join("; ")})`);
          }
          const reason = `Check is stale (${freshness.reasons.join("; ")})`;
          skippedChecks.push({ checkId, reason });
          warnings.push(`Skipped stale unreferenced/retired check "${checkId}": ${reason}`);
          continue;
        }

        if (isDataFailed) {
          if (requiredCheckIds.has(checkId)) {
            if (!check.lastRun) {
              throw new Error(`Cannot export bundle: data check "${checkId}" has no lastRun record`);
            }
            throw new Error(`Cannot export bundle: data check "${checkId}" is in failed state`);
          }
          const reason = check.summary.trim().length > 0 ? check.summary.trim() : "Data check is in failed state";
          skippedOptionalFailedCheckIds.add(checkId);
          skippedChecks.push({ checkId, reason });
          warnings.push(`Skipped failed non-supporting check "${checkId}": ${reason}`);
          if (activeLinkedCheckIds.has(checkId)) {
            manifestSkippedFailedChecks.push({ checkId, reason });
          }
          continue;
        }
        if (isPassageFailed) {
          if (requiredCheckIds.has(checkId)) {
            throw new Error(`Cannot export bundle: passage check "${checkId}" is in failed state`);
          }
          const reason = check.summary.trim().length > 0 ? check.summary.trim() : "Passage check is in failed state";
          skippedOptionalFailedCheckIds.add(checkId);
          skippedChecks.push({ checkId, reason });
          warnings.push(`Skipped failed non-supporting check "${checkId}": ${reason}`);
          if (activeLinkedCheckIds.has(checkId)) {
            manifestSkippedFailedChecks.push({ checkId, reason });
          }
          continue;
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
          const scriptHash = evaluatedCheckHashes?.scriptHash?.trim();
          const paramsHash = evaluatedCheckHashes?.paramsHash?.trim();
          const resultHash = evaluatedCheckHashes?.resultHash?.trim();
          if (
            scriptHash === undefined ||
            scriptHash.length === 0 ||
            paramsHash === undefined ||
            paramsHash.length === 0 ||
            resultHash === undefined ||
            resultHash.length === 0
          ) {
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

          let expectedFigurePath: string | undefined;
          let expectedFigureFull: string | undefined;
          let expectedFigureHash: string | undefined;
          if (typeof check.result?.figurePath === "string" && check.result.figurePath.trim().length > 0) {
            const safeFigureRel = assertSafeRelativePath(
              check.result.figurePath,
              `check("${checkId}").result.figurePath`,
            );
            if (safeFigureRel === RESULT_FILE) {
              throw new Error(`Cannot export bundle: check "${checkId}" figurePath must not equal "${RESULT_FILE}"`);
            }
            expectedFigurePath = safeFigureRel;
            const figureProjectRel = `${outRel}/${safeFigureRel}`;
            const resolvedFigure = await resolveSafeProjectFileNoSymlink(
              projectDir,
              figureProjectRel,
              `check("${checkId}").figurePath`,
            );
            if (!resolvedFigure.exists) {
              throw new Error(
                `Cannot export bundle: check "${checkId}" declares figure "${safeFigureRel}" at "${figureProjectRel}", which is missing on disk`,
              );
            }
            const figureInfo = await stat(resolvedFigure.fullPath);
            if (!figureInfo.isFile() || figureInfo.size === 0) {
              throw new Error(
                `Cannot export bundle: check "${checkId}" declares figure "${safeFigureRel}" at "${figureProjectRel}", which is empty (0 bytes) on disk`,
              );
            }
            expectedFigureFull = resolvedFigure.fullPath;
            expectedFigureHash = await sha256File(resolvedFigure.fullPath);
            figureReadTasks.push({ checkId, safeFigureRel, fullPath: resolvedFigure.fullPath });
          }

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
            ...(expectedFigurePath !== undefined ? { expectedFigurePath } : {}),
            ...(expectedFigureFull !== undefined && expectedFigureHash !== undefined
              ? { expectedFigureFull, expectedFigureHash }
              : {}),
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

      const encodedFigures = await mapWithConcurrency(
        figureReadTasks,
        EXPORT_IO_CONCURRENCY,
        async (task): Promise<{ checkId: string; dataUri: string } | undefined> => {
          const figureBytes = await readFile(task.fullPath);
          const dataUri = encodeFigureDataUri(task.safeFigureRel, figureBytes);
          return dataUri !== undefined ? { checkId: task.checkId, dataUri } : undefined;
        },
      );
      for (const encoded of encodedFigures) {
        if (encoded !== undefined) {
          embeddedFigures[encoded.checkId] = encoded.dataUri;
        }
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

      const exportedCheckIdSet = new Set<string>(exportedChecks);
      const exportedTrackedChanges = project.trackedChanges.filter((change) => {
        const isPendingAdd = change.status === "pending" && change.kind === "add-claim" && !retiredClaimIds.has(change.claimId);
        if (!liveClaimIds.has(change.claimId) && !isPendingAdd) return false;
        if (change.targetCheckId !== undefined && !exportedCheckIdSet.has(change.targetCheckId)) {
          return false;
        }
        if (
          change.proposedEvidence !== undefined &&
          change.proposedEvidence.some((link) => !exportedCheckIdSet.has(link.checkId))
        ) {
          return false;
        }
        return true;
      });

      const cleanedExportedChecksMap: Record<string, Check> = {};
      for (const checkId of exportedChecks) {
        const check = exportedChecksMap[checkId]!;
        if (check.targetCheckId !== undefined && !Object.hasOwn(exportedChecksMap, check.targetCheckId)) {
          throw new Error(
            `Cannot export bundle: stress-test check "${checkId}" targets omitted check "${check.targetCheckId}"; rerun, replace, or remove it before exporting.`,
          );
        }
        if (check.supersedesCheckId !== undefined && !Object.hasOwn(exportedChecksMap, check.supersedesCheckId)) {
          const { supersedesCheckId: _droppedSupId, supersedesMeta: _droppedSupMeta, ...cleanedCheck } = check;
          cleanedExportedChecksMap[checkId] = cleanedCheck;
        } else {
          cleanedExportedChecksMap[checkId] = check;
        }
      }

      // Trace the full transitive derivation graph (inputHashes <-> derivedFromHashes) across ALL
      // project.checks + project.ancestryChecks starting from exported checks and refinedFrom ancestors
      // so intermediate dismissed/retired checks (e.g. B in A -> B -> C) stay preserved in ancestryChecks.
      const allKnownChecks: Record<string, Check> = {
        ...(project.ancestryChecks ?? {}),
        ...project.checks,
      };
      const getNormalizedInputHashes = (chk: Check): string[] => {
        const out: string[] = [];
        for (const h of chk.dataUnit.inputHashes) {
          const norm = h.trim().toLowerCase();
          if (norm.length > 0) out.push(norm);
        }
        if (chk.kind === "passage" && chk.passage?.sourceHash) {
          const norm = chk.passage.sourceHash.trim().toLowerCase();
          if (norm.length > 0) out.push(norm);
        }
        return out;
      };
      const getNormalizedDerivedHashes = (chk: Check): string[] => {
        const out: string[] = [];
        for (const h of chk.dataUnit.derivedFromHashes) {
          const norm = h.trim().toLowerCase();
          if (norm.length > 0) out.push(norm);
        }
        return out;
      };

      const reachableLineageHashes = new Set<string>();
      for (const cid of new Set<string>([...exportedChecks, ...ancestryOnlyCheckIds])) {
        const chk = allKnownChecks[cid];
        if (!chk) continue;
        for (const h of getNormalizedInputHashes(chk)) reachableLineageHashes.add(h);
        for (const h of getNormalizedDerivedHashes(chk)) reachableLineageHashes.add(h);
      }

      const transitiveLineageAncestryCheckIds = new Set<string>();
      let addedLineageCheck = true;
      while (addedLineageCheck) {
        addedLineageCheck = false;
        for (const [cid, chk] of Object.entries(allKnownChecks)) {
          if (Object.hasOwn(cleanedExportedChecksMap, cid)) continue;
          if (ancestryOnlyCheckIds.has(cid) || transitiveLineageAncestryCheckIds.has(cid)) continue;
          const derived = getNormalizedDerivedHashes(chk);
          if (derived.length === 0) continue;
          const inputs = getNormalizedInputHashes(chk);
          if (inputs.some((h) => reachableLineageHashes.has(h))) {
            transitiveLineageAncestryCheckIds.add(cid);
            addedLineageCheck = true;
            for (const h of inputs) reachableLineageHashes.add(h);
            for (const h of derived) reachableLineageHashes.add(h);
          }
        }
      }

      // Build minimal ancestryChecks distinguishing refinedFrom ancestors from derivation-chain-only intermediates.
      const exportedAncestryChecks: Record<string, Check> = {};
      for (const ancId of ancestryOnlyCheckIds) {
        if (Object.hasOwn(cleanedExportedChecksMap, ancId)) continue;
        const ancCheck = allKnownChecks[ancId];
        if (ancCheck !== undefined) {
          exportedAncestryChecks[ancId] = minimizeAncestryCheckForExport(ancCheck, "refined-ancestor");
        }
      }
      for (const ancId of transitiveLineageAncestryCheckIds) {
        if (Object.hasOwn(cleanedExportedChecksMap, ancId) || Object.hasOwn(exportedAncestryChecks, ancId)) continue;
        const ancCheck = allKnownChecks[ancId];
        if (ancCheck !== undefined) {
          exportedAncestryChecks[ancId] = minimizeAncestryCheckForExport(ancCheck, "derivation-link");
        }
      }

      // Preserve scientist-confirmed SourceSamplingRecords for bundled sources (matching exact file + hash),
      // plus redacted provenance-only sampling records (without population prose) ONLY for unbundled
      // refinedFrom ancestors matching BOTH exact sourceFile path AND exact sourceHash (never ||).
      // Never export SourceSamplingRecords for dismissed or transitive A -> B -> C intermediate checks.
      const refinedAncestryFileHashPairs = new Set<string>();
      for (const ancId of ancestryOnlyCheckIds) {
        const ancCheck = exportedAncestryChecks[ancId] ?? allKnownChecks[ancId];
        if (!ancCheck) continue;
        const runHashes = ancCheck.lastRun?.inputHashes;
        for (const inp of ancCheck.declaredInputs) {
          let expectedHash: string | undefined;
          if (runHashes !== undefined && Object.hasOwn(runHashes, inp)) {
            expectedHash = runHashes[inp]?.trim().toLowerCase();
          } else if (ancCheck.kind === "passage" && ancCheck.passage?.sourceFile === inp) {
            expectedHash = ancCheck.passage.sourceHash.trim().toLowerCase();
          } else if (ancCheck.declaredInputs.length === 1 && ancCheck.dataUnit.inputHashes.length === 1) {
            expectedHash = ancCheck.dataUnit.inputHashes[0]?.trim().toLowerCase();
          }
          if (expectedHash && expectedHash.length > 0) {
            refinedAncestryFileHashPairs.add(`${inp}\0${expectedHash}`);
          }
        }
      }
      const exportedSourceSamplingRecords: Record<string, SourceSamplingRecord> = {};
      for (const [srcRel, rec] of Object.entries(project.sourceSamplingRecords ?? {})) {
        const recHashLower = rec.sourceHash.trim().toLowerCase();
        if (
          exportedSourceSet.has(srcRel) &&
          rec.sourceFile === srcRel &&
          recHashLower === (exportedSourceHashes[srcRel] ?? "").trim().toLowerCase()
        ) {
          exportedSourceSamplingRecords[srcRel] = rec;
        } else if (
          rec.sourceFile === srcRel &&
          refinedAncestryFileHashPairs.has(`${srcRel}\0${recHashLower}`)
        ) {
          exportedSourceSamplingRecords[srcRel] = {
            sourceFile: rec.sourceFile,
            sourceHash: rec.sourceHash,
            sampledPopulation: "Unbundled ancestry source",
            sampleIdSystem: rec.sampleIdSystem,
            ...(rec.sampleIdColumn !== undefined ? { sampleIdColumn: rec.sampleIdColumn } : {}),
            cohortId: rec.cohortId,
            confirmedBy: rec.confirmedBy,
            confirmedAt: rec.confirmedAt,
          };
        }
      }

      // First pass: strip intentionally omitted superseded AND optional failed check links from exported
      // live claims so reopened bundles contain zero dangling check links and re-export cleanly.
      const strippedLiveClaims = liveClaims.map((claim) => {
        const supersededForClaim = supersededByClaimId.get(claim.id);
        const filteredEvidence = claim.evidence.filter((link) => {
          if (supersededForClaim?.has(link.checkId) && skippedSupersededCheckIds.has(link.checkId)) {
            return false;
          }
          if (skippedOptionalFailedCheckIds.has(link.checkId)) {
            return false;
          }
          return Object.hasOwn(cleanedExportedChecksMap, link.checkId);
        });
        return filteredEvidence.length !== claim.evidence.length ? { ...claim, evidence: filteredEvidence } : claim;
      });
      const strippedLiveClaimsById = new Map(strippedLiveClaims.map((c) => [c.id, c]));

      // Second pass: preserve any refinedFrom ancestor check IDs that are no longer reachable through
      // remaining live exported ancestor evidence (whether because a parent was retired OR because a
      // superseded/skipped check was stripped from a live parent's evidence), and update confirmed wording basis.
      const evalClaimById = new Map(evaluated.claims.map((ev) => [ev.claim.id, ev]));
      const exportedLiveClaims = strippedLiveClaims.map((claim) => {
        let nextClaim = claim;
        const collectedAncestors = ancestorCheckIdsByClaimId.get(claim.id);
        if (collectedAncestors !== undefined && collectedAncestors.length > 0) {
          const reachableFromExportedLiveParents = new Set<string>();
          const visitedParents = new Set<string>([claim.id]);
          let cursor = nextClaim.refinedFrom;
          while (cursor !== undefined && !visitedParents.has(cursor)) {
            visitedParents.add(cursor);
            const liveParent = strippedLiveClaimsById.get(cursor);
            if (!liveParent) break;
            for (const link of liveParent.evidence) {
              if (link.role !== "context") {
                reachableFromExportedLiveParents.add(link.checkId);
              }
            }
            for (const savedId of liveParent.refinedFromCheckIds ?? []) {
              reachableFromExportedLiveParents.add(savedId);
            }
            cursor = liveParent.refinedFrom;
          }
          const missingFromLiveParents = collectedAncestors.filter(
            (ancId) => !reachableFromExportedLiveParents.has(ancId),
          );
          if (missingFromLiveParents.length > 0) {
            const mergedAncestors = Array.from(
              new Set([...(nextClaim.refinedFromCheckIds ?? []), ...missingFromLiveParents]),
            );
            nextClaim = { ...nextClaim, refinedFromCheckIds: mergedAncestors };
          }
        }
        const supersededForClaim = supersededByClaimId.get(claim.id);
        const origEvalClaim = evalClaimById.get(claim.id);
        if (
          nextClaim.textEditedAfterEvidenceAt !== undefined &&
          nextClaim.textEditedAfterEvidenceAt.trim().length > 0 &&
          nextClaim.wordingConfirmedBasis !== undefined &&
          origEvalClaim !== undefined &&
          origEvalClaim.needsWordingConfirmation !== true &&
          nextClaim.wordingConfirmedBasis === origEvalClaim.wordingConfirmBasis
        ) {
          const remainingSuperseded = new Set(
            Array.from(supersededForClaim ?? []).filter((id) => !skippedSupersededCheckIds.has(id)),
          );
          const exportedBasis = computeClaimWordingBasis(nextClaim, cleanedExportedChecksMap, remainingSuperseded);
          if (exportedBasis !== nextClaim.wordingConfirmedBasis) {
            nextClaim = { ...nextClaim, wordingConfirmedBasis: exportedBasis };
          }
        }
        if (nextClaim.explainsClaimId !== undefined && !liveClaimIds.has(nextClaim.explainsClaimId)) {
          const { explainsClaimId: _droppedExplainsClaimId, ...claimWithoutDanglingExplains } = nextClaim;
          nextClaim = claimWithoutDanglingExplains;
        }
        return nextClaim;
      });

      // Build ONE immutable filtered exportProject snapshot: live claims only, exported checks only,
      // referenced fetchedSources only, confirmed sourceSamplingRecords + provenance-only ancestryChecks,
      // no private guidance or directionBrief, and only current (non-stale) Answers on questions with live claims.
      const {
        guidance: _omittedGuidance,
        directionBrief: _omittedDirectionBrief,
        fetchedSources: _rawFetchedSources,
        sourceSamplingRecords: _rawSamplingRecords,
        ancestryChecks: _rawAncestryChecks,
        answerSummary: _rawAnswerSummary,
        questions: _rawQuestions,
        ...exportProjectBase
      } = project;
      const exportProjectRaw: DraftProject = {
        ...exportProjectBase,
        claims: exportedLiveClaims,
        checks: cleanedExportedChecksMap,
        trackedChanges: exportedTrackedChanges,
        ...(exportedQuestions !== undefined ? { questions: exportedQuestions } : {}),
        ...(exportedQuestions === undefined && exportedSingleAnswerSummary !== undefined
          ? { answerSummary: exportedSingleAnswerSummary }
          : {}),
        ...(exportedFetchedSources.length > 0 ? { fetchedSources: exportedFetchedSources } : {}),
        ...(Object.keys(exportedSourceSamplingRecords).length > 0
          ? { sourceSamplingRecords: exportedSourceSamplingRecords }
          : {}),
        ...(Object.keys(exportedAncestryChecks).length > 0 ? { ancestryChecks: exportedAncestryChecks } : {}),
      };
      let exportProject: DraftProject =
        exportedQuestions !== undefined ? syncPrimaryQuestionMirrors(exportProjectRaw) : exportProjectRaw;
      const exportOnDiskHashes: Record<string, OnDiskCheckHashes> = {};
      for (const checkId of exportedChecks) {
        if (Object.hasOwn(onDiskHashes, checkId)) {
          exportOnDiskHashes[checkId] = onDiskHashes[checkId]!;
        }
      }
      let exportEvaluated = evaluateProject(exportProject, exportOnDiskHashes);

      // MF #1 invariant guard: exporting/stripping skipped checks MUST NEVER change any live claim's primaryStatus
      // (in particular, dropping an unreplaced failed break-it check must NEVER upgrade Supported -> Replicated).
      const afterEvalClaimById = new Map(exportEvaluated.claims.map((ev) => [ev.claim.id, ev]));
      for (const origClaim of liveClaims) {
        const beforeEv = evalClaimById.get(origClaim.id);
        const afterEv = afterEvalClaimById.get(origClaim.id);
        if (!beforeEv || !afterEv) continue;
        if (beforeEv.primaryStatus !== afterEv.primaryStatus) {
          const supersededForClaim = supersededByClaimId.get(origClaim.id);
          const strippedFailedBreakIt = origClaim.evidence.find(
            (link) =>
              link.role === "break-it" &&
              !supersededForClaim?.has(link.checkId) &&
              skippedOptionalFailedCheckIds.has(link.checkId),
          );
          if (strippedFailedBreakIt !== undefined) {
            const targetLabel = afterEv.primaryStatus === "replicated" ? "Replicated" : afterEv.primaryStatus;
            throw new Error(
              `Cannot export bundle: failed stress-test "${strippedFailedBreakIt.checkId}" withholds ${targetLabel} on claim "${origClaim.id}". Before exporting, either (1) rerun or replace the failed stress test, (2) accept a proposed removal of the check, or (3) dismiss the finding.`,
            );
          }
          throw new Error(
            `Cannot export bundle: stripping skipped checks would change claim "${origClaim.id}" status from "${beforeEv.primaryStatus}" to "${afterEv.primaryStatus}"; resolve or rerun failing/stale checks before exporting.`,
          );
        }
      }

      // When dropping an optional failed check (such as a failed context check) did not alter any claim status,
      // refresh answerBasis on questions whose Answer was fresh BEFORE stripping so reopened bundles stay current.
      if (exportProject.questions !== undefined && freshAnswerQuestionIdsBeforeStrip.size > 0) {
        let updatedAnyAnswerBasis = false;
        const refreshedQuestions = exportProject.questions.map((q): ProjectQuestion => {
          if (!freshAnswerQuestionIdsBeforeStrip.has(q.id)) return q;
          const nextBasis = computeQuestionAnswerBasisBrowser(exportEvaluated, q.id);
          if (nextBasis === q.answerBasis) return q;
          updatedAnyAnswerBasis = true;
          return { ...q, answerBasis: nextBasis };
        });
        if (updatedAnyAnswerBasis) {
          exportProject = syncPrimaryQuestionMirrors({
            ...exportProject,
            questions: refreshedQuestions,
          });
          exportEvaluated = evaluateProject(exportProject, exportOnDiskHashes);
        }
      }

      // Validate the final exported project snapshot so bundles are guaranteed to reopen cleanly.
      validateProject(exportProject);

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
            expectedResultHash: string;
            expectedFigurePath?: string;
            expectedFigureHash?: string;
            envLockHash?: string;
            environment?: CheckEnvironmentSpec;
            resolvedPackages?: string[];
            device?: string;
            resolvedLockFile?: string;
            resolvedLockHash?: string;
            condaEnvFile?: string;
            condaEnvHash?: string;
            rowFingerprintsFile?: string;
            rowFingerprintsHash?: string;
          }
        | { id: string; kind: "passage"; verdict: string }
      > = [];
      const exportedRowFingerprintJsonById = new Map<string, string>();
      const envLockMismatches: Array<{
        checkId: string;
        recordedEnvLockHash: string;
        bundledEnvLockHash: string;
      }> = [];
      for (const checkId of exportedChecks) {
        const check = exportProject.checks[checkId]!;
        if (check.kind === "data") {
          const spec = dataSpecsById.get(checkId)!;
          let rowFingerprintsFile: string | undefined;
          let rowFingerprintsHash: string | undefined;
          if (Object.keys(check.dataUnit.rowFingerprintCounts).length > 0) {
            const fpJson = `${JSON.stringify(check.dataUnit.rowFingerprintCounts)}\n`;
            exportedRowFingerprintJsonById.set(checkId, fpJson);
            rowFingerprintsFile = `${CHECKS_DIR}/${checkId}/${ROW_FINGERPRINTS_FILE}`;
            rowFingerprintsHash = sha256Text(fpJson);
          }
          manifestChecks.push({
            id: checkId,
            kind: "data",
            verdict: check.verdict,
            scriptHash: spec.scriptHash,
            paramsHash: spec.paramsHash,
            expectedResultHash: spec.resultHash,
            ...(spec.expectedFigurePath !== undefined ? { expectedFigurePath: spec.expectedFigurePath } : {}),
            ...(spec.expectedFigureHash !== undefined ? { expectedFigureHash: spec.expectedFigureHash } : {}),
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
            ...(rowFingerprintsFile !== undefined ? { rowFingerprintsFile, rowFingerprintsHash } : {}),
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
        ancestryProvenanceNote: ANCESTRY_PROVENANCE_NOTE,
        claims: manifestClaims,
      };

      await Promise.all([
        mkdir(path.join(stagingDir, SOURCES_DIR), { recursive: true }),
        mkdir(path.join(stagingDir, CHECKS_DIR), { recursive: true }),
        mkdir(path.join(stagingDir, EXPECTED_DIR), { recursive: true }),
      ]);

      const figureDisplayPaths: Record<string, string> = {};
      for (const spec of dataCheckCopySpecs) {
        if (spec.expectedFigurePath !== undefined) {
          figureDisplayPaths[spec.checkId] = `${EXPECTED_DIR}/${spec.checkId}/${spec.expectedFigurePath}`;
        }
      }

      await Promise.all([
        writeTextIntoDest(serializeExportedProjectMeta(exportProject), stagingDir, PROJECT_FILE),
        writeTextIntoDest(serializeExportedClaimsDoc(exportProject), stagingDir, CLAIMS_FILE),
        writeFile(path.join(stagingDir, DRAFT_MD_FILE), renderDraftMarkdown(exportEvaluated), "utf8"),
        writeFile(
          path.join(stagingDir, DRAFT_HTML_FILE),
          renderDraftHtml(exportEvaluated, {
            ...(Object.keys(embeddedFigures).length > 0 ? { embeddedFigures } : {}),
            ...(Object.keys(figureDisplayPaths).length > 0 ? { figureDisplayPaths } : {}),
          }),
          "utf8",
        ),
        writeFile(
          path.join(stagingDir, README_FILE),
          buildBundleReadme(exportProject.title, Object.keys(exportedAncestryChecks).length > 0),
          "utf8",
        ),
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

      await mapWithConcurrency(exportedSources, EXPORT_IO_CONCURRENCY, async (sourceRel) => {
        const sourceFull = resolvedSourcePaths.get(sourceRel)!;
        await copyFileIntoDestAndVerifyHash(
          sourceFull,
          stagingDir,
          `${SOURCES_DIR}/${sourceRel}`,
          exportedSourceHashes[sourceRel]!,
          `source "${sourceRel}"`,
        );
      });

      await mapWithConcurrency(dataCheckCopySpecs, EXPORT_IO_CONCURRENCY, async (spec) => {
        const sanitizedCheck = sanitizeCheckForExport(exportProject.checks[spec.checkId]!);
        const copyOps: Promise<unknown>[] = [
          writeTextIntoDest(
            `${JSON.stringify(sanitizedCheck, null, 2)}\n`,
            stagingDir,
            `${CHECKS_DIR}/${spec.checkId}/${CHECK_FILE}`,
          ),
          copyFileIntoDestAndVerifyHash(
            spec.scriptFull,
            stagingDir,
            spec.scriptRel,
            spec.scriptHash,
            `check "${spec.checkId}" script`,
          ),
          copyFileIntoDestAndVerifyHash(
            spec.paramsFull,
            stagingDir,
            spec.paramsRel,
            spec.paramsHash,
            `check "${spec.checkId}" params`,
          ),
          // Intentionally leave checks/<id>/out/ empty so run_all.py proves clean regeneration from scratch.
          mkdir(path.join(stagingDir, ...spec.outRel.split("/")), { recursive: true }),
          copyFileIntoDestAndVerifyHash(
            spec.resultFull,
            stagingDir,
            `${EXPECTED_DIR}/${spec.checkId}/${RESULT_FILE}`,
            spec.resultHash,
            `check "${spec.checkId}" result`,
          ),
        ];
        if (
          spec.expectedFigurePath !== undefined &&
          spec.expectedFigureFull !== undefined &&
          spec.expectedFigureHash !== undefined
        ) {
          copyOps.push(
            copyFileIntoDestAndVerifyHash(
              spec.expectedFigureFull,
              stagingDir,
              `${EXPECTED_DIR}/${spec.checkId}/${spec.expectedFigurePath}`,
              spec.expectedFigureHash,
              `check "${spec.checkId}" figure`,
            ),
          );
        }
        const fpJson = exportedRowFingerprintJsonById.get(spec.checkId);
        if (fpJson !== undefined) {
          copyOps.push(
            writeTextIntoDest(
              fpJson,
              stagingDir,
              `${CHECKS_DIR}/${spec.checkId}/${ROW_FINGERPRINTS_FILE}`,
            ),
          );
        }
        if (
          spec.resolvedLockFull !== undefined &&
          spec.resolvedLockRel !== undefined &&
          spec.resolvedLockHash !== undefined
        ) {
          copyOps.push(
            copyFileIntoDestAndVerifyHash(
              spec.resolvedLockFull,
              stagingDir,
              spec.resolvedLockRel,
              spec.resolvedLockHash,
              `check "${spec.checkId}" ${RESOLVED_REQUIREMENTS_LOCK_FILE}`,
            ),
          );
        }
        if (spec.condaEnvFull !== undefined && spec.condaEnvRel !== undefined && spec.condaEnvHash !== undefined) {
          copyOps.push(
            copyFileIntoDestAndVerifyHash(
              spec.condaEnvFull,
              stagingDir,
              spec.condaEnvRel,
              spec.condaEnvHash,
              `check "${spec.checkId}" ${CONDA_ENVIRONMENT_FILE}`,
            ),
          );
        }
        await Promise.all(copyOps);
      });

      await mapWithConcurrency(passageCheckCopySpecs, EXPORT_IO_CONCURRENCY, async (spec) => {
        const sanitizedCheck = sanitizeCheckForExport(exportProject.checks[spec.checkId]!);
        await writeTextIntoDest(
          `${JSON.stringify(sanitizedCheck, null, 2)}\n`,
          stagingDir,
          `${CHECKS_DIR}/${spec.checkId}/${CHECK_FILE}`,
        );
        if (spec.cropRel !== undefined && spec.cropFull !== undefined) {
          await copyFileIntoDest(spec.cropFull, stagingDir, spec.cropRel);
        }
      });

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
