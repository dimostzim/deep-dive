// Parameterized Python check runner and zero-LLM parameter rerunner for Deep Dive v2.
// Without options.commandWrapper, isolation is workspace-level (a temporary directory containing
// only declared inputs plus a minimal environment), intended for trusted scripts. Callers executing
// untrusted scripts should supply options.commandWrapper (e.g. buildSandboxedCommand) to enforce
// OS-level process sandboxing.

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { isTabularSourceFile } from "./csv-profile.ts";
import { renderDraftMarkdown } from "./draft-renderer.ts";
import { evaluateProject } from "./evaluator.ts";
import { stringifyTableKey } from "./live-values.ts";
import {
  CONDA_ENVIRONMENT_FILE,
  ensureV2CheckRunsRoot,
  hasExtraEnvPackages,
  RESOLVED_REQUIREMENTS_LOCK_FILE,
  V2_CHECK_RUNS_TEMP_SUBDIR,
} from "./python-env.ts";
import {
  assertSafeRelativePath,
  assertValidId,
  extractMultiFileTabularDataUnit,
  isCorruptCheckPlaceholder,
  isCorruptFingerprintSideFile,
  normalizeCheckResultPayload,
  readCheckParams,
  readOnDiskCheckHashes,
  readProject,
  resolveSafeProjectFileNoSymlink,
  resolveSafeProjectPath,
  sha256File,
  sha256Text,
  validateMetricIntervals,
  withCheckLock,
  withProjectLock,
  writeCheckParams,
  writeProject,
  writeProjectFileNoSymlinkAtomic,
} from "./store.ts";
import { computeBriefingDiff } from "./tracked-changes.ts";
import type {
  BriefingDiff,
  Check,
  CheckResultPayload,
  CheckRunRecord,
  CheckVerdict,
  DataUnit,
  DraftProject,
  EvaluatedProject,
  KeyedTable,
  MetricInterval,
} from "./types.ts";

const DEFAULT_PYTHON_COMMAND = "python3";
export const DEFAULT_AGENT_CHECK_TIMEOUT_MS = 300_000;
export const DEFAULT_DETERMINISTIC_CHECK_TIMEOUT_MS = 300_000;
const VERSION_TIMEOUT_MS = 10_000;
const MAX_EXEC_BUFFER_BYTES = 10 * 1024 * 1024;
const MAX_OUTPUT_TAIL_CHARS = 4_000;

const CHECKS_DIR = "checks";
const SOURCES_DIR = "sources";
const DRAFT_MD_FILE = "DRAFT.md";
const DEFAULT_SCRIPT_FILE = "script.py";
const DEFAULT_PARAMS_FILE = "params.json";
const DEFAULT_OUT_DIR = "out";
const RESULT_FILE = "result.json";
export const PLOT_STYLE_FILE = "deep_dive_plot_style.mplstyle";
export { CONDA_ENVIRONMENT_FILE, RESOLVED_REQUIREMENTS_LOCK_FILE, V2_CHECK_RUNS_TEMP_SUBDIR };

export async function resolvePlotStylePath(): Promise<string | undefined> {
  const candidates: string[] = [];
  if (typeof __dirname === "string" && __dirname.length > 0) {
    candidates.push(path.join(__dirname, PLOT_STYLE_FILE));
    candidates.push(path.resolve(__dirname, "..", "assets", "v2", PLOT_STYLE_FILE));
  }
  candidates.push(path.resolve(process.cwd(), "assets", "v2", PLOT_STYLE_FILE));
  candidates.push(path.resolve(process.cwd(), "dist", PLOT_STYLE_FILE));

  for (const candidate of candidates) {
    try {
      const info = await stat(candidate);
      if (info.isFile()) return candidate;
    } catch {
      // Try next candidate.
    }
  }
  return undefined;
}

const VALID_RESULT_VERDICTS: ReadonlySet<string> = new Set<Exclude<CheckVerdict, "stale">>([
  "supports",
  "contradicts",
  "fragile",
  "inconclusive",
  "failed",
]);

export class CheckAbortedError extends Error {
  readonly executedCheckCount?: number;
  readonly addedCheckIds?: string[];

  constructor(message: string, details?: { executedCheckCount?: number; addedCheckIds?: string[] }) {
    super(message);
    this.name = "CheckAbortedError";
    if (details?.executedCheckCount !== undefined) {
      this.executedCheckCount = details.executedCheckCount;
    }
    if (details?.addedCheckIds !== undefined) {
      this.addedCheckIds = details.addedCheckIds;
    }
  }
}

export class CheckTimeoutError extends Error {
  readonly checkId?: string;
  readonly timeoutMs?: number;

  constructor(message: string, details?: { checkId?: string; timeoutMs?: number }) {
    super(message);
    this.name = "CheckTimeoutError";
    if (details?.checkId !== undefined) {
      this.checkId = details.checkId;
    }
    if (details?.timeoutMs !== undefined) {
      this.timeoutMs = details.timeoutMs;
    }
  }
}

export type CheckCommandWrapper = (
  cmd: string,
  args: string[],
  cwd: string,
) => { command: string; args: string[] };

export interface RunDataCheckOptions {
  pythonCommand?: string;
  timeoutMs?: number;
  commandWrapper?: CheckCommandWrapper;
  signal?: AbortSignal;
  deadlineMs?: number;
  envLockHash?: string;
  resolvedPackages?: string[];
  resolvedLockPath?: string;
  condaEnvPath?: string;
  mplCacheDir?: string;
  requireFigure?: boolean;
}

export interface StagedDataCheckExecutionResult {
  updatedCheck: Check;
  scriptText: string;
  paramsText: string;
  outputFiles: Array<{ relPath: string; bytes: Buffer }>;
  envFiles?: Array<{ relPath: string; bytes: Buffer }>;
}

export interface RunDataCheckResult {
  project: DraftProject;
  check: Check;
  evaluated: EvaluatedProject;
}

export interface UpdateCheckParamsAndRerunResult {
  before: EvaluatedProject;
  after: EvaluatedProject;
  diff: BriefingDiff;
  check: Check;
}

interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  signal?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isErrnoWithCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}

function trimTail(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_OUTPUT_TAIL_CHARS) {
    return trimmed;
  }
  return trimmed.slice(trimmed.length - MAX_OUTPUT_TAIL_CHARS);
}

async function writeTextAtomic(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, filePath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function readEnvSnapshotFiles(
  checkId: string,
  environment: Check["environment"] | undefined,
  options?: Pick<RunDataCheckOptions, "resolvedLockPath" | "condaEnvPath">,
): Promise<Array<{ relPath: string; bytes: Buffer }>> {
  const requirePipLock = hasExtraEnvPackages(environment);
  const requireCondaEnv = (environment?.condaPackages?.length ?? 0) > 0;
  const candidates: Array<{ relPath: string; filePath?: string; required: boolean }> = [
    { relPath: RESOLVED_REQUIREMENTS_LOCK_FILE, filePath: options?.resolvedLockPath, required: requirePipLock },
    { relPath: CONDA_ENVIRONMENT_FILE, filePath: options?.condaEnvPath, required: requireCondaEnv },
  ];
  const files: Array<{ relPath: string; bytes: Buffer }> = [];
  const missingRequired: string[] = [];
  for (const candidate of candidates) {
    if (typeof candidate.filePath !== "string" || candidate.filePath.trim().length === 0) {
      if (candidate.required) {
        missingRequired.push(candidate.relPath);
      }
      continue;
    }
    try {
      const info = await lstat(candidate.filePath);
      if (info.isSymbolicLink()) {
        throw new Error(`Environment snapshot file "${candidate.relPath}" must not be a symbolic link`);
      }
      if (!info.isFile()) {
        if (candidate.required) {
          throw new Error(
            `Custom-environment check "${checkId}" requires regular environment snapshot file "${candidate.relPath}"`,
          );
        }
        continue;
      }
      const bytes = await readFile(candidate.filePath);
      if (candidate.required && bytes.toString("utf8").trim().length === 0) {
        throw new Error(
          `Custom-environment check "${checkId}" environment snapshot file "${candidate.relPath}" must not be empty`,
        );
      }
      files.push({ relPath: candidate.relPath, bytes });
    } catch (err) {
      if (isErrnoWithCode(err, "ENOENT")) {
        if (candidate.required) {
          throw new Error(
            `Custom-environment check "${checkId}" is missing required environment snapshot file "${candidate.relPath}"`,
          );
        }
        continue;
      }
      throw err;
    }
  }
  if (missingRequired.length > 0) {
    throw new Error(
      `Custom-environment check "${checkId}" requires environment snapshot file "${missingRequired[0]}"`,
    );
  }
  return files;
}

function computeEnvSnapshotHashes(
  envFiles: ReadonlyArray<{ relPath: string; bytes: Buffer }>,
): { resolvedLockHash?: string; condaEnvHash?: string } {
  let resolvedLockHash: string | undefined;
  let condaEnvHash: string | undefined;
  for (const file of envFiles) {
    const digest = createHash("sha256").update(file.bytes).digest("hex");
    if (file.relPath === RESOLVED_REQUIREMENTS_LOCK_FILE) {
      resolvedLockHash = digest;
    } else if (file.relPath === CONDA_ENVIRONMENT_FILE) {
      condaEnvHash = digest;
    }
  }
  return {
    ...(resolvedLockHash !== undefined ? { resolvedLockHash } : {}),
    ...(condaEnvHash !== undefined ? { condaEnvHash } : {}),
  };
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

async function resolveSafeRegularProjectFile(
  projectDir: string,
  relPath: string,
  label: string,
): Promise<string> {
  const fullPath = await resolveSafeProjectPath(projectDir, relPath, label);
  const info = await stat(fullPath);
  if (!info.isFile()) {
    throw new Error(`Invalid ${label}: "${relPath}" is not a regular file`);
  }
  return fullPath;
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

const MPL_CONFIG_DIR_NAME = ".mplconfig";
const FIGURE_REQUIRED_ROLES: ReadonlySet<Check["role"]> = new Set(["primary", "replication", "break-it"]);

function normalizeResolvedPackages(raw?: readonly string[]): string[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new Error("resolvedPackages must be an array of strings");
  }
  const normalized: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") {
      throw new Error("resolvedPackages entries must be strings");
    }
    const trimmed = entry.trim();
    if (trimmed.length > 0) {
      normalized.push(trimmed);
    }
  }
  return normalized.length > 0 ? normalized : undefined;
}

function extractResultDevice(payload: CheckResultPayload | undefined): string | undefined {
  const raw = payload?.details?.device;
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function buildMinimalEnv(tempWorkspace: string, pythonCommand?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: tempWorkspace,
    TMPDIR: tempWorkspace,
    TEMP: tempWorkspace,
    TMP: tempWorkspace,
    MPLBACKEND: "Agg",
    MPLCONFIGDIR: path.join(tempWorkspace, MPL_CONFIG_DIR_NAME),
    PYTHONNOUSERSITE: "1",
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONUNBUFFERED: "1",
    PYTHONHASHSEED: "0",
    OMP_NUM_THREADS: "2",
    OPENBLAS_NUM_THREADS: "2",
    MKL_NUM_THREADS: "2",
    VECLIB_MAXIMUM_THREADS: "2",
    NUMEXPR_NUM_THREADS: "2",
    LC_ALL: "C.UTF-8",
    LANG: "C.UTF-8",
  };
  const existingPath = process.env.PATH;
  if (pythonCommand !== undefined && path.isAbsolute(pythonCommand)) {
    const binDir = path.dirname(pythonCommand);
    env.PATH =
      existingPath !== undefined && existingPath.length > 0
        ? `${binDir}${path.delimiter}${existingPath}`
        : binDir;
  } else if (existingPath !== undefined) {
    env.PATH = existingPath;
  }
  if (process.env.SYSTEMROOT !== undefined) {
    env.SYSTEMROOT = process.env.SYSTEMROOT;
  }
  return env;
}

async function prepareMplConfigDir(tempWorkspace: string, mplCacheDir?: string): Promise<void> {
  const mplConfigDir = path.join(tempWorkspace, MPL_CONFIG_DIR_NAME);
  await mkdir(mplConfigDir, { recursive: true });
  if (mplCacheDir === undefined || mplCacheDir.trim().length === 0) {
    return;
  }
  const entries = await readdir(mplCacheDir, { withFileTypes: true }).catch(() => undefined);
  if (!entries) {
    return;
  }
  await Promise.all(
    entries
      .filter((entry) => entry.isFile() && /^fontlist.*\.json$/i.test(entry.name))
      .map((entry) =>
        copyFile(path.join(mplCacheDir, entry.name), path.join(mplConfigDir, entry.name)).catch(() => {}),
      ),
  );
}

function killChildProcessTree(pid: number | undefined, fallbackKill: () => void): void {
  if (pid !== undefined && process.platform !== "win32") {
    try {
      process.kill(-pid, "SIGKILL");
      return;
    } catch {
      // Process group may already have exited or not be a group leader; fall back to direct kill.
    }
  }
  try {
    fallbackKill();
  } catch {
    // Already exited.
  }
}

function execProcess(
  command: string,
  args: readonly string[],
  options: { cwd?: string; timeoutMs: number; env: NodeJS.ProcessEnv; signal?: AbortSignal },
): Promise<ExecResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({
      exitCode: 130,
      stdout: "",
      stderr: "Aborted before execution",
      timedOut: false,
      aborted: true,
    });
  }

  return new Promise((resolve, reject) => {
    const detached = process.platform !== "win32";
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      detached,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let aborted = false;
    let bufferExceeded = false;
    let settled = false;

    const killTree = () => killChildProcessTree(child.pid, () => child.kill("SIGKILL"));

    const cleanup = () => {
      clearTimeout(timer);
      if (options.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
    };

    const onAbort = () => {
      if (settled) return;
      aborted = true;
      killTree();
    };

    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killTree();
    }, Math.max(1, Math.ceil(options.timeoutMs)));
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_EXEC_BUFFER_BYTES) {
        bufferExceeded = true;
        killTree();
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes > MAX_EXEC_BUFFER_BYTES) {
        bufferExceeded = true;
        killTree();
        return;
      }
      stderrChunks.push(chunk);
    });

    child.on("error", (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err.code === "ENOENT" || err.code === "EACCES") {
        reject(new Error(`Failed to execute "${command}": ${err.message}`));
        return;
      }
      resolve({
        exitCode: 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: err.message,
        timedOut,
        aborted,
      });
    });

    child.on("close", (code, sig) => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      let stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (bufferExceeded) {
        stderr = `${stderr}\nProcess output exceeded maximum buffer size (${MAX_EXEC_BUFFER_BYTES} bytes)`.trim();
      }
      const exitCode =
        typeof code === "number" && Number.isInteger(code)
          ? code
          : aborted
            ? 130
            : timedOut
              ? 124
              : 1;
      resolve({
        exitCode,
        stdout,
        stderr,
        timedOut,
        aborted,
        ...(typeof sig === "string" ? { signal: sig } : {}),
      });
    });
  });
}

async function detectPythonVersion(
  pythonCommand: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  cwd: string,
  commandWrapper?: CheckCommandWrapper,
  signal?: AbortSignal,
): Promise<string> {
  const versionArgs = ["--version"];
  const wrapped = commandWrapper
    ? commandWrapper(pythonCommand, [...versionArgs], cwd)
    : { command: pythonCommand, args: versionArgs };
  if (typeof wrapped.command !== "string" || wrapped.command.trim().length === 0 || !Array.isArray(wrapped.args)) {
    throw new Error("commandWrapper must return { command: non-empty string, args: string[] }");
  }
  const result = await execProcess(wrapped.command, wrapped.args, {
    cwd,
    timeoutMs: Math.min(timeoutMs, VERSION_TIMEOUT_MS),
    env,
    ...(signal !== undefined ? { signal } : {}),
  });
  if (result.aborted || signal?.aborted) {
    throw new CheckAbortedError("Check aborted during Python version detection");
  }
  if (result.exitCode !== 0) {
    throw new Error(`Failed to detect Python version using "${pythonCommand} --version": ${trimTail(result.stderr)}`);
  }
  const combined = (result.stdout || result.stderr).trim();
  if (combined.length === 0) {
    throw new Error(`"${pythonCommand} --version" produced empty output`);
  }
  return combined;
}

async function ensureCheckRunsRoot(): Promise<string> {
  return ensureV2CheckRunsRoot();
}

/**
 * Probes `pythonCommand --version` inside its own disposable workspace so a buggy or
 * malicious interpreter can never plant files (e.g. out/result.json) into the check workspace.
 */
async function detectPythonVersionInIsolatedWorkspace(
  checkRunsRoot: string,
  pythonCommand: string,
  timeoutMs: number,
  commandWrapper?: CheckCommandWrapper,
  signal?: AbortSignal,
): Promise<string> {
  const probeWorkspace = await mkdtemp(path.join(checkRunsRoot, "pyver-"));
  try {
    const probeEnv = buildMinimalEnv(probeWorkspace, pythonCommand);
    return await detectPythonVersion(
      pythonCommand,
      probeEnv,
      timeoutMs,
      probeWorkspace,
      commandWrapper,
      signal,
    );
  } finally {
    await rm(probeWorkspace, { recursive: true, force: true });
  }
}

/**
 * Verifies every segment under baseDir is a real file/directory (no symlinks) and returns the final file path.
 */
async function resolveNonSymlinkFileInside(baseDir: string, relPath: string, label: string): Promise<string> {
  const safeRel = assertSafeRelativePath(relPath, label);
  const baseReal = await realpath(baseDir);
  const segments = safeRel.split("/");
  let current = baseReal;

  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    const next = path.resolve(current, segment);
    if (next !== baseReal && !next.startsWith(baseReal + path.sep)) {
      throw new Error(`${label} "${relPath}" escapes output directory`);
    }
    const info = await lstat(next);
    if (info.isSymbolicLink()) {
      throw new Error(`${label} "${relPath}" must not contain symlinks`);
    }
    if (i < segments.length - 1) {
      if (!info.isDirectory()) {
        throw new Error(`${label} "${relPath}" parent is not a directory`);
      }
    } else if (!info.isFile()) {
      throw new Error(`${label} "${relPath}" is not a regular file`);
    }
    current = next;
  }

  return current;
}

function normalizeRowArrayTable(rawRows: unknown[]): KeyedTable | undefined {
  if (rawRows.length === 0) {
    return undefined;
  }

  const columns: string[] = [];
  const seenColumns = new Set<string>();
  const rows: Record<string, string | number | boolean | null>[] = [];

  for (let i = 0; i < rawRows.length; i += 1) {
    const rawRow = rawRows[i];
    if (!isPlainObject(rawRow)) {
      throw new Error(`result.table[${i}] must be an object`);
    }
    const validatedRow: Record<string, string | number | boolean | null> = {};
    for (const [col, cell] of Object.entries(rawRow)) {
      if (col.trim().length === 0) {
        throw new Error(`result.table[${i}] contains an empty column name`);
      }
      if (!seenColumns.has(col)) {
        seenColumns.add(col);
        columns.push(col);
      }
      if (cell === null) {
        validatedRow[col] = null;
      } else if (typeof cell === "number") {
        if (!Number.isFinite(cell)) {
          throw new Error(`result.table[${i}].${col} must be a finite number`);
        }
        validatedRow[col] = cell;
      } else if (typeof cell === "string" || typeof cell === "boolean") {
        validatedRow[col] = cell;
      } else {
        throw new Error(`result.table[${i}].${col} must be a string, finite number, boolean, or null`);
      }
    }
    rows.push(validatedRow);
  }

  columns.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  let keyColumn: string | undefined;
  for (const col of columns) {
    const seenKeys = new Set<string>();
    let usable = true;
    for (const row of rows) {
      if (!Object.hasOwn(row, col)) {
        usable = false;
        break;
      }
      const val = row[col];
      if (val === null || val === undefined) {
        usable = false;
        break;
      }
      const keyStr = stringifyTableKey(val);
      if (keyStr === null || seenKeys.has(keyStr)) {
        usable = false;
        break;
      }
      seenKeys.add(keyStr);
    }
    if (usable) {
      keyColumn = col;
      break;
    }
  }

  if (keyColumn === undefined) {
    let synthKey = "row_index";
    if (seenColumns.has(synthKey)) {
      synthKey = "_row_index";
      let suffix = 2;
      while (seenColumns.has(synthKey)) {
        synthKey = `_row_index_${suffix}`;
        suffix += 1;
      }
    }
    keyColumn = synthKey;
    return {
      keyColumn,
      columns: [synthKey, ...columns],
      rows: rows.map((row, idx) => ({ [synthKey]: idx + 1, ...row })),
    };
  }

  return { keyColumn, columns, rows };
}

function validateResultTable(raw: unknown): KeyedTable | undefined {
  if (Array.isArray(raw)) {
    return normalizeRowArrayTable(raw);
  }
  if (!isPlainObject(raw)) {
    throw new Error("result.table must be an object");
  }
  if (typeof raw.keyColumn !== "string" || raw.keyColumn.trim().length === 0) {
    throw new Error("result.table.keyColumn must be a non-empty string");
  }
  const keyColumn = raw.keyColumn;
  if (!Array.isArray(raw.columns) || raw.columns.length === 0) {
    throw new Error("result.table.columns must be a non-empty array of strings");
  }
  const columns: string[] = [];
  const seenColumns = new Set<string>();
  for (const col of raw.columns) {
    if (typeof col !== "string" || col.trim().length === 0) {
      throw new Error("result.table.columns entries must be non-empty strings");
    }
    if (seenColumns.has(col)) {
      throw new Error(`result.table.columns contains duplicate column "${col}"`);
    }
    seenColumns.add(col);
    columns.push(col);
  }
  if (!seenColumns.has(keyColumn)) {
    throw new Error(`result.table.keyColumn "${keyColumn}" must appear in result.table.columns`);
  }
  if (!Array.isArray(raw.rows)) {
    throw new Error("result.table.rows must be an array");
  }

  const seenRowKeys = new Set<string>();
  const rows: Record<string, string | number | boolean | null>[] = [];
  for (let i = 0; i < raw.rows.length; i += 1) {
    const rawRow = raw.rows[i];
    if (!isPlainObject(rawRow)) {
      throw new Error(`result.table.rows[${i}] must be an object`);
    }
    if (!Object.hasOwn(rawRow, keyColumn)) {
      throw new Error(`result.table.rows[${i}] is missing keyColumn "${keyColumn}"`);
    }
    const rawKey = rawRow[keyColumn];
    if (rawKey === null || rawKey === undefined) {
      throw new Error(`result.table.rows[${i}].${keyColumn} must not be null or undefined`);
    }
    if (typeof rawKey === "number" && !Number.isFinite(rawKey)) {
      throw new Error(`result.table.rows[${i}].${keyColumn} must be a finite number`);
    }
    if (typeof rawKey !== "string" && typeof rawKey !== "number" && typeof rawKey !== "boolean") {
      throw new Error(`result.table.rows[${i}].${keyColumn} must be a scalar key`);
    }
    const keyStr = stringifyTableKey(rawKey);
    if (keyStr === null) {
      throw new Error(`result.table.rows[${i}].${keyColumn} must be a scalar key`);
    }
    if (seenRowKeys.has(keyStr)) {
      throw new Error(`result.table contains duplicate key "${keyStr}" in keyColumn "${keyColumn}"`);
    }
    seenRowKeys.add(keyStr);

    const validatedRow: Record<string, string | number | boolean | null> = {};
    for (const [col, cell] of Object.entries(rawRow)) {
      if (cell === null) {
        validatedRow[col] = null;
      } else if (typeof cell === "number") {
        if (!Number.isFinite(cell)) {
          throw new Error(`result.table.rows[${i}].${col} must be a finite number`);
        }
        validatedRow[col] = cell;
      } else if (typeof cell === "string" || typeof cell === "boolean") {
        validatedRow[col] = cell;
      } else {
        throw new Error(`result.table.rows[${i}].${col} must be a string, finite number, boolean, or null`);
      }
    }
    rows.push(validatedRow);
  }

  return { keyColumn, columns, rows };
}

async function validateFreshResultFile(
  tempOutDir: string,
): Promise<
  | {
      ok: true;
      payload: CheckResultPayload;
      resultFullPath: string;
      figureFullPath?: string;
      droppedDetailsWarning?: string;
    }
  | { ok: false; reason: string }
> {
  let resultFullPath: string;
  try {
    resultFullPath = await resolveNonSymlinkFileInside(tempOutDir, RESULT_FILE, "out/result.json");
  } catch (err) {
    if (isErrnoWithCode(err, "ENOENT")) {
      return { ok: false, reason: "Script exited without creating out/result.json" };
    }
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }

  let parsed: unknown;
  try {
    const rawText = await readFile(resultFullPath, "utf8");
    parsed = JSON.parse(rawText);
  } catch (err) {
    return {
      ok: false,
      reason: `out/result.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const { payload: normalizedRaw, droppedDetailsWarning } = normalizeCheckResultPayload(parsed);
  if (!isPlainObject(normalizedRaw)) {
    return { ok: false, reason: "out/result.json must contain a JSON object" };
  }
  if (typeof normalizedRaw.verdict !== "string" || !VALID_RESULT_VERDICTS.has(normalizedRaw.verdict)) {
    return { ok: false, reason: `Invalid result.verdict "${String(normalizedRaw.verdict)}"` };
  }
  if (typeof normalizedRaw.summary !== "string" || normalizedRaw.summary.trim().length === 0) {
    return { ok: false, reason: "result.summary must be a non-empty string" };
  }
  if (!isPlainObject(normalizedRaw.metrics)) {
    return { ok: false, reason: "result.metrics must be an object" };
  }

  const metrics: Record<string, number | string | boolean> = {};
  for (const [key, val] of Object.entries(normalizedRaw.metrics)) {
    if (typeof val === "number") {
      if (!Number.isFinite(val)) {
        return { ok: false, reason: `result.metrics["${key}"] must be a finite number (got ${String(val)})` };
      }
      metrics[key] = val;
    } else if (typeof val === "string" || typeof val === "boolean") {
      metrics[key] = val;
    } else {
      return { ok: false, reason: `result.metrics["${key}"] must be a finite number, string, or boolean` };
    }
  }

  let intervals: Record<string, MetricInterval> | undefined;
  if (normalizedRaw.intervals !== undefined) {
    try {
      intervals = validateMetricIntervals(normalizedRaw.intervals, "result.intervals");
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  let table: KeyedTable | undefined;
  if (normalizedRaw.table !== undefined) {
    try {
      table = validateResultTable(normalizedRaw.table);
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  let figurePath: string | undefined;
  let figureFullPath: string | undefined;
  if (normalizedRaw.figurePath !== undefined) {
    try {
      figurePath = assertSafeRelativePath(normalizedRaw.figurePath, "result.figurePath");
      figureFullPath = await resolveNonSymlinkFileInside(tempOutDir, figurePath, "result.figurePath");
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  let needsData: string | undefined;
  if (normalizedRaw.needsData !== undefined) {
    if (typeof normalizedRaw.needsData !== "string" || normalizedRaw.needsData.trim().length === 0) {
      return { ok: false, reason: "result.needsData must be a non-empty string" };
    }
    needsData = normalizedRaw.needsData;
  }

  const details = isPlainObject(normalizedRaw.details) ? normalizedRaw.details : undefined;

  const payload: CheckResultPayload = {
    verdict: normalizedRaw.verdict as Exclude<CheckVerdict, "stale">,
    summary: normalizedRaw.summary,
    metrics,
    ...(intervals !== undefined ? { intervals } : {}),
    ...(table !== undefined ? { table } : {}),
    ...(figurePath !== undefined ? { figurePath } : {}),
    ...(needsData !== undefined ? { needsData } : {}),
    ...(details !== undefined ? { details } : {}),
  };

  if (Array.isArray(normalizedRaw.table) || droppedDetailsWarning !== undefined) {
    await writeTextAtomic(resultFullPath, `${JSON.stringify(payload, null, 2)}\n`);
  }

  return {
    ok: true,
    payload,
    resultFullPath,
    ...(figureFullPath !== undefined ? { figureFullPath } : {}),
    ...(droppedDetailsWarning !== undefined ? { droppedDetailsWarning } : {}),
  };
}

/**
 * Replaces outFull with a freshly populated staging directory via sibling rename swap so
 * partial writes or stale files from prior runs can never remain visible.
 */
async function replaceOutDirAtomically(
  outFull: string,
  filesToCopy: ReadonlyArray<{ relPath: string; sourcePath: string }>,
  onPublished?: () => void,
): Promise<void> {
  const parentDir = path.dirname(outFull);
  await mkdir(parentDir, { recursive: true });

  const suffix = `${process.pid}.${randomBytes(6).toString("hex")}`;
  const stagingDir = path.join(parentDir, `.out.staging.${suffix}`);
  const backupDir = path.join(parentDir, `.out.prev.${suffix}`);

  await mkdir(stagingDir, { recursive: true });
  let movedExisting = false;
  let published = false;
  try {
    for (const file of filesToCopy) {
      const destPath = path.join(stagingDir, ...file.relPath.split("/"));
      await mkdir(path.dirname(destPath), { recursive: true });
      await copyFile(file.sourcePath, destPath);
    }

    try {
      await rename(outFull, backupDir);
      movedExisting = true;
    } catch (err) {
      if (!isErrnoWithCode(err, "ENOENT")) {
        throw err;
      }
    }

    await rename(stagingDir, outFull);
    published = true;
    onPublished?.();
  } catch (err) {
    if (movedExisting && !published) {
      await rename(backupDir, outFull).catch(() => {});
    }
    if (!published) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
    throw err;
  }

  if (movedExisting) {
    await rm(backupDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function publishStagedOutputDir(
  outFull: string,
  filesToWrite: ReadonlyArray<{ relPath: string; bytes: Buffer }>,
  onPublished?: () => void,
): Promise<void> {
  const parentDir = path.dirname(outFull);
  await mkdir(parentDir, { recursive: true });

  const suffix = `${process.pid}.${randomBytes(6).toString("hex")}`;
  const stagingDir = path.join(parentDir, `.out.staging.${suffix}`);
  const backupDir = path.join(parentDir, `.out.prev.${suffix}`);

  await mkdir(stagingDir, { recursive: true });
  let movedExisting = false;
  let published = false;
  try {
    for (const file of filesToWrite) {
      const destPath = path.join(stagingDir, ...file.relPath.split("/"));
      await mkdir(path.dirname(destPath), { recursive: true });
      await writeFile(destPath, file.bytes);
    }

    try {
      await rename(outFull, backupDir);
      movedExisting = true;
    } catch (err) {
      if (!isErrnoWithCode(err, "ENOENT")) {
        throw err;
      }
    }

    await rename(stagingDir, outFull);
    published = true;
    onPublished?.();
  } catch (err) {
    if (movedExisting && !published) {
      await rename(backupDir, outFull).catch(() => {});
    }
    if (!published) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
    throw err;
  }

  if (movedExisting) {
    await rm(backupDir, { recursive: true, force: true }).catch(() => {});
  }
}

function resolveEffectiveTimeout(
  timeoutMs: number,
  options?: Pick<RunDataCheckOptions, "signal" | "deadlineMs">,
): { effectiveTimeoutMs: number; boundedByDeadline: boolean } {
  if (options?.signal?.aborted) {
    throw new CheckAbortedError("Check execution aborted before start");
  }
  if (options?.deadlineMs !== undefined) {
    const remainingMs = options.deadlineMs - Date.now();
    if (remainingMs <= 0) {
      throw new CheckAbortedError("Check execution deadline reached before start");
    }
    if (remainingMs < timeoutMs) {
      return { effectiveTimeoutMs: remainingMs, boundedByDeadline: true };
    }
  }
  return { effectiveTimeoutMs: timeoutMs, boundedByDeadline: false };
}

async function refreshDataUnitOnInputChange(
  check: Check,
  verifiedInputs: ReadonlyMap<string, string>,
  inputHashes: Readonly<Record<string, string>>,
  sortedUniqueInputHashes: string[],
): Promise<DataUnit> {
  const prevDataUnitHashes = Array.from(new Set(check.dataUnit.inputHashes)).sort();
  const dataUnitHashesChanged =
    prevDataUnitHashes.length !== sortedUniqueInputHashes.length ||
    prevDataUnitHashes.some((h, i) => h !== sortedUniqueInputHashes[i]);

  let lastRunHashesChanged = false;
  if (check.lastRun) {
    const prevMap = check.lastRun.inputHashes;
    const prevKeys = Object.keys(prevMap).sort();
    const curKeys = Object.keys(inputHashes).sort();
    lastRunHashesChanged =
      prevKeys.length !== curKeys.length ||
      curKeys.some((k, i) => k !== prevKeys[i] || prevMap[k] !== inputHashes[k]);
  }

  const verifiedEntries = Array.from(verifiedInputs.entries()).map(([relPath, absPath]) => ({
    relPath,
    absPath,
    isTabular: isTabularSourceFile(relPath),
  }));
  const hasTabularInputs = verifiedEntries.some((entry) => entry.isTabular);
  const missingTabularFingerprints =
    hasTabularInputs &&
    Object.keys(check.dataUnit.rowFingerprintCounts).length === 0 &&
    check.dataUnit.rowFingerprintsTruncated !== true;

  if (
    !dataUnitHashesChanged &&
    !lastRunHashesChanged &&
    !isCorruptFingerprintSideFile(check) &&
    !missingTabularFingerprints
  ) {
    return {
      ...check.dataUnit,
      inputHashes: sortedUniqueInputHashes,
    };
  }

  if (verifiedEntries.length > 0 && hasTabularInputs) {
    try {
      return await extractMultiFileTabularDataUnit(verifiedEntries, {
        ...(check.dataUnit.unitColumn !== undefined ? { unitColumn: check.dataUnit.unitColumn } : {}),
        ...(check.dataUnit.unitKind !== undefined ? { unitKind: check.dataUnit.unitKind } : {}),
        ...(check.dataUnit.studyId !== undefined ? { studyId: check.dataUnit.studyId } : {}),
        cohortIds: check.dataUnit.cohortIds,
        derivedFromHashes: check.dataUnit.derivedFromHashes,
      });
    } catch {
      // Fall through to clearing stale provenance with rowFingerprintsTruncated: true below.
    }
  }

  const { unitKind: _dropKind, unitColumn: _dropCol, ...restDataUnit } = check.dataUnit;
  return {
    ...restDataUnit,
    unitIds: [],
    inputHashes: sortedUniqueInputHashes,
    rowFingerprintCounts: {},
    ...(verifiedEntries.some((entry) => entry.isTabular) ? { rowFingerprintsTruncated: true } : {}),
  };
}

/**
 * Executes a proposed data check inside an isolated temporary workspace WITHOUT mutating
 * projectDir (no checks/<id>/ directory or project.json changes are written until the caller
 * explicitly commits the completed execution result). Throws SandboxUnavailableError or
 * CheckAbortedError cleanly if setup/sandbox fails or cancellation/deadline occurs.
 */
export async function executeStagedDataCheck(
  projectDir: string,
  check: Check,
  files: { script: string; params: Record<string, unknown> },
  options?: RunDataCheckOptions,
): Promise<StagedDataCheckExecutionResult> {
  const safeCheckId = assertValidId(check.id, "check.id");
  if (check.kind !== "data") {
    throw new Error(`Check "${safeCheckId}" has kind "${check.kind}"; only "data" checks can be executed`);
  }
  const pythonCommand = options?.pythonCommand ?? DEFAULT_PYTHON_COMMAND;
  if (typeof pythonCommand !== "string" || pythonCommand.trim().length === 0) {
    throw new Error("pythonCommand must be a non-empty string");
  }
  const timeoutMs = options?.timeoutMs ?? DEFAULT_DETERMINISTIC_CHECK_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`timeoutMs must be a positive finite number (got ${String(timeoutMs)})`);
  }
  const envLockHash = options?.envLockHash;
  if (envLockHash !== undefined && (typeof envLockHash !== "string" || envLockHash.trim().length === 0)) {
    throw new Error("envLockHash must be a non-empty string");
  }
  const resolvedPackages = normalizeResolvedPackages(options?.resolvedPackages);
  if (!isPlainObject(files.params)) {
    throw new Error(`Check "${safeCheckId}" params must be a plain object`);
  }

  const { effectiveTimeoutMs, boundedByDeadline } = resolveEffectiveTimeout(timeoutMs, options);

  const scriptRel = resolveCheckScopedRelPath(safeCheckId, check.scriptPath, DEFAULT_SCRIPT_FILE, "scriptPath");
  const paramsRel = resolveCheckScopedRelPath(safeCheckId, check.paramsPath, DEFAULT_PARAMS_FILE, "paramsPath");
  const outRel = resolveCheckScopedRelPath(safeCheckId, check.outDir, DEFAULT_OUT_DIR, "outDir");

  const verifiedInputs = new Map<string, string>();
  for (const inputRel of check.declaredInputs) {
    const safeInput = assertSafeRelativePath(inputRel, `check("${safeCheckId}").declaredInputs entry`);
    if (verifiedInputs.has(safeInput)) continue;
    const sourceFull = await resolveSafeSourceFile(
      projectDir,
      safeInput,
      `check("${safeCheckId}").declaredInput("${safeInput}")`,
    );
    verifiedInputs.set(safeInput, sourceFull);
  }

  const paramsText = `${JSON.stringify(files.params, null, 2)}\n`;
  const scriptHash = sha256Text(files.script);
  const paramsHash = sha256Text(paramsText);
  const inputHashes: Record<string, string> = {};
  for (const [safeInput, sourceFull] of verifiedInputs) {
    inputHashes[safeInput] = await sha256File(sourceFull);
  }
  const sortedUniqueInputHashes = Array.from(new Set(Object.values(inputHashes))).sort();
  const refreshedDataUnit = await refreshDataUnitOnInputChange(
    check,
    verifiedInputs,
    inputHashes,
    sortedUniqueInputHashes,
  );

  const checkRunsRoot = await ensureCheckRunsRoot();
  const tempWorkspace = await mkdtemp(path.join(checkRunsRoot, `deep-dive-check-${safeCheckId}-`));
  try {
    const { effectiveTimeoutMs: runTimeoutBeforeDetect } = resolveEffectiveTimeout(timeoutMs, options);
    const minimalEnv = buildMinimalEnv(tempWorkspace, pythonCommand);
    const pythonVersion = await detectPythonVersionInIsolatedWorkspace(
      checkRunsRoot,
      pythonCommand,
      runTimeoutBeforeDetect,
      options?.commandWrapper,
      options?.signal,
    );

    const tempSourcesDir = path.join(tempWorkspace, SOURCES_DIR);
    const tempOutDir = path.join(tempWorkspace, DEFAULT_OUT_DIR);
    await Promise.all([
      mkdir(tempSourcesDir, { recursive: true }),
      mkdir(tempOutDir, { recursive: true }),
      prepareMplConfigDir(tempWorkspace, options?.mplCacheDir),
    ]);

    for (const [safeInput, sourceFull] of verifiedInputs) {
      const destInput = path.join(tempSourcesDir, ...safeInput.split("/"));
      await mkdir(path.dirname(destInput), { recursive: true });
      await copyFile(sourceFull, destInput);
    }
    const plotStylePath = await resolvePlotStylePath();
    await Promise.all([
      writeFile(path.join(tempWorkspace, DEFAULT_SCRIPT_FILE), files.script, "utf8"),
      writeFile(path.join(tempWorkspace, DEFAULT_PARAMS_FILE), paramsText, "utf8"),
      ...(plotStylePath !== undefined
        ? [copyFile(plotStylePath, path.join(tempWorkspace, PLOT_STYLE_FILE))]
        : []),
    ]);

    const { effectiveTimeoutMs: execTimeoutMs, boundedByDeadline: execBoundedByDeadline } = resolveEffectiveTimeout(
      timeoutMs,
      options,
    );
    const scriptArgs = [DEFAULT_SCRIPT_FILE, "--params", DEFAULT_PARAMS_FILE, "--out", DEFAULT_OUT_DIR];
    const wrapped = options?.commandWrapper
      ? options.commandWrapper(pythonCommand, [...scriptArgs], tempWorkspace)
      : { command: pythonCommand, args: scriptArgs };
    if (typeof wrapped.command !== "string" || wrapped.command.trim().length === 0 || !Array.isArray(wrapped.args)) {
      throw new Error("commandWrapper must return { command: non-empty string, args: string[] }");
    }

    const startedAt = performance.now();
    const execResult = await execProcess(wrapped.command, wrapped.args, {
      cwd: tempWorkspace,
      timeoutMs: execTimeoutMs,
      env: minimalEnv,
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    });
    const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
    const ranAt = new Date().toISOString();

    if (execResult.aborted || options?.signal?.aborted || ((boundedByDeadline || execBoundedByDeadline) && execResult.timedOut)) {
      throw new CheckAbortedError(`Check "${safeCheckId}" execution aborted`);
    }

    const stdoutTail = trimTail(execResult.stdout);
    let failureReason: string | undefined;
    let validatedResult:
      | {
          payload: CheckResultPayload;
          resultFullPath: string;
          figureFullPath?: string;
          droppedDetailsWarning?: string;
        }
      | undefined;

    if (execResult.timedOut) {
      failureReason = `Execution timed out after ${Math.round(effectiveTimeoutMs)} ms`;
    } else if (execResult.exitCode !== 0) {
      failureReason = `Process exited with code ${execResult.exitCode}`;
    } else {
      const validation = await validateFreshResultFile(tempOutDir);
      if (!validation.ok) {
        failureReason = validation.reason;
      } else if (
        options?.requireFigure === true &&
        FIGURE_REQUIRED_ROLES.has(check.role) &&
        (validation.payload.figurePath === undefined || !/\.(?:svg|png)$/i.test(validation.payload.figurePath))
      ) {
        failureReason = `Data check (${check.role}) must produce a figure (out/figure.svg or out/figure.png) and set figurePath in out/result.json`;
      } else {
        validatedResult = validation;
      }
    }

    if (failureReason !== undefined || !validatedResult) {
      const stderrParts = [trimTail(execResult.stderr), failureReason ?? "Check execution failed"].filter(
        (part) => part.length > 0,
      );
      const stderrTail = trimTail(stderrParts.join("\n"));

      const lastRun: CheckRunRecord = {
        command: wrapped.command,
        args: wrapped.args,
        pythonVersion,
        scriptHash,
        paramsHash,
        inputHashes,
        resultHash: "",
        ...(envLockHash !== undefined ? { envLockHash } : {}),
        ...(resolvedPackages !== undefined ? { resolvedPackages } : {}),
        exitCode: execResult.exitCode,
        durationMs,
        ranAt,
        ...(stdoutTail.length > 0 ? { stdoutTail } : {}),
        ...(stderrTail.length > 0 ? { stderrTail } : {}),
      };

      const { result: _clearedResult, ...checkWithoutResult } = check;
      const updatedCheck: Check = {
        ...checkWithoutResult,
        verdict: "failed",
        summary: `Check failed: ${failureReason ?? "Execution failed"}`,
        scriptPath: scriptRel,
        paramsPath: paramsRel,
        outDir: outRel,
        dataUnit: refreshedDataUnit,
        lastRun,
      };
      return {
        updatedCheck,
        scriptText: files.script,
        paramsText,
        outputFiles: [],
      };
    }

    const resultBytes = await readFile(validatedResult.resultFullPath);
    const resultHash = createHash("sha256").update(resultBytes).digest("hex");
    const outputFiles: Array<{ relPath: string; bytes: Buffer }> = [{ relPath: RESULT_FILE, bytes: resultBytes }];
    if (validatedResult.payload.figurePath !== undefined && validatedResult.figureFullPath !== undefined) {
      const figureBytes = await readFile(validatedResult.figureFullPath);
      outputFiles.push({ relPath: validatedResult.payload.figurePath, bytes: figureBytes });
    }

    const finalStdoutTail = trimTail(
      [
        stdoutTail,
        validatedResult.droppedDetailsWarning !== undefined ? `Warning: ${validatedResult.droppedDetailsWarning}` : "",
      ]
        .filter((part) => part.length > 0)
        .join("\n"),
    );
    const stderrTail = trimTail(execResult.stderr);
    const device = extractResultDevice(validatedResult.payload);
    const envFiles = await readEnvSnapshotFiles(safeCheckId, check.environment, options);
    const { resolvedLockHash, condaEnvHash } = computeEnvSnapshotHashes(envFiles);
    const lastRun: CheckRunRecord = {
      command: wrapped.command,
      args: wrapped.args,
      pythonVersion,
      scriptHash,
      paramsHash,
      inputHashes,
      resultHash,
      ...(envLockHash !== undefined ? { envLockHash } : {}),
      ...(resolvedPackages !== undefined ? { resolvedPackages } : {}),
      ...(resolvedLockHash !== undefined ? { resolvedLockHash } : {}),
      ...(condaEnvHash !== undefined ? { condaEnvHash } : {}),
      ...(device !== undefined ? { device } : {}),
      exitCode: 0,
      durationMs,
      ranAt,
      ...(finalStdoutTail.length > 0 ? { stdoutTail: finalStdoutTail } : {}),
      ...(stderrTail.length > 0 ? { stderrTail } : {}),
    };

    const updatedCheck: Check = {
      ...check,
      verdict: validatedResult.payload.verdict,
      summary: validatedResult.payload.summary,
      scriptPath: scriptRel,
      paramsPath: paramsRel,
      outDir: outRel,
      result: validatedResult.payload,
      dataUnit: refreshedDataUnit,
      lastRun,
    };

    return {
      updatedCheck,
      scriptText: files.script,
      paramsText,
      outputFiles,
      ...(envFiles.length > 0 ? { envFiles } : {}),
    };
  } finally {
    await rm(tempWorkspace, { recursive: true, force: true });
  }
}

async function regenerateDraftMarkdownBestEffort(
  projectDir: string,
  evaluated: EvaluatedProject,
): Promise<void> {
  try {
    const draftPath = await resolveSafeProjectPath(projectDir, DRAFT_MD_FILE, DRAFT_MD_FILE);
    await writeTextAtomic(draftPath, renderDraftMarkdown(evaluated));
  } catch (err) {
    console.warn("[v2/check-runner] Failed to regenerate derived DRAFT.md after commit:", err);
  }
}

export async function runDataCheck(
  projectDir: string,
  checkId: string,
  options?: RunDataCheckOptions,
): Promise<RunDataCheckResult> {
  return runDataCheckInternal(projectDir, checkId, options);
}

async function runDataCheckInternal(
  projectDir: string,
  checkId: string,
  options?: RunDataCheckOptions,
  hooks?: { onOutPublished?: () => void; onCommitted?: () => void; skipDraftRegeneration?: boolean },
): Promise<RunDataCheckResult> {
  const safeCheckId = assertValidId(checkId, "checkId");
  const pythonCommand = options?.pythonCommand ?? DEFAULT_PYTHON_COMMAND;
  if (typeof pythonCommand !== "string" || pythonCommand.trim().length === 0) {
    throw new Error("pythonCommand must be a non-empty string");
  }
  const timeoutMs = options?.timeoutMs ?? DEFAULT_DETERMINISTIC_CHECK_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`timeoutMs must be a positive finite number (got ${String(timeoutMs)})`);
  }
  const envLockHash = options?.envLockHash;
  if (envLockHash !== undefined && (typeof envLockHash !== "string" || envLockHash.trim().length === 0)) {
    throw new Error("envLockHash must be a non-empty string");
  }
  const resolvedPackages = normalizeResolvedPackages(options?.resolvedPackages);

  resolveEffectiveTimeout(timeoutMs, options);

  const project = await readProject(projectDir);
  const check = project.checks[safeCheckId];
  if (!check) {
    throw new Error(`Check "${safeCheckId}" not found in project "${project.id}"`);
  }
  if (isCorruptCheckPlaceholder(check)) {
    throw new Error(`Check "${safeCheckId}" has an unreadable check.json file and cannot be rerun until recovered`);
  }
  if (check.kind !== "data") {
    throw new Error(`Check "${safeCheckId}" has kind "${check.kind}"; only "data" checks can be executed`);
  }

  const scriptRel = resolveCheckScopedRelPath(safeCheckId, check.scriptPath, DEFAULT_SCRIPT_FILE, "scriptPath");
  const paramsRel = resolveCheckScopedRelPath(safeCheckId, check.paramsPath, DEFAULT_PARAMS_FILE, "paramsPath");
  const outRel = resolveCheckScopedRelPath(safeCheckId, check.outDir, DEFAULT_OUT_DIR, "outDir");

  const [scriptFull, paramsFull, outFull] = await Promise.all([
    resolveSafeRegularProjectFile(projectDir, scriptRel, `check("${safeCheckId}").scriptPath`),
    resolveSafeRegularProjectFile(projectDir, paramsRel, `check("${safeCheckId}").paramsPath`),
    resolveSafeProjectPath(projectDir, outRel, `check("${safeCheckId}").outDir`),
  ]);

  // Verify every declared input exists safely under sources/ before hashing or copying.
  const verifiedInputs = new Map<string, string>();
  for (const inputRel of check.declaredInputs) {
    const safeInput = assertSafeRelativePath(inputRel, `check("${safeCheckId}").declaredInputs entry`);
    if (verifiedInputs.has(safeInput)) continue;
    const sourceFull = await resolveSafeSourceFile(
      projectDir,
      safeInput,
      `check("${safeCheckId}").declaredInput("${safeInput}")`,
    );
    verifiedInputs.set(safeInput, sourceFull);
  }

  const [scriptHash, paramsHash] = await Promise.all([sha256File(scriptFull), sha256File(paramsFull)]);
  const inputHashes: Record<string, string> = {};
  for (const [safeInput, sourceFull] of verifiedInputs) {
    inputHashes[safeInput] = await sha256File(sourceFull);
  }
  const sortedUniqueInputHashes = Array.from(new Set(Object.values(inputHashes))).sort();
  const refreshedDataUnit = await refreshDataUnitOnInputChange(
    check,
    verifiedInputs,
    inputHashes,
    sortedUniqueInputHashes,
  );

  const checkRunsRoot = await ensureCheckRunsRoot();
  const tempWorkspace = await mkdtemp(path.join(checkRunsRoot, `deep-dive-check-${safeCheckId}-`));
  try {
    const { effectiveTimeoutMs: detectTimeout } = resolveEffectiveTimeout(timeoutMs, options);
    const minimalEnv = buildMinimalEnv(tempWorkspace, pythonCommand);
    const pythonVersion = await detectPythonVersionInIsolatedWorkspace(
      checkRunsRoot,
      pythonCommand,
      detectTimeout,
      options?.commandWrapper,
      options?.signal,
    );

    const tempSourcesDir = path.join(tempWorkspace, SOURCES_DIR);
    const tempOutDir = path.join(tempWorkspace, DEFAULT_OUT_DIR);
    await Promise.all([
      mkdir(tempSourcesDir, { recursive: true }),
      mkdir(tempOutDir, { recursive: true }),
      prepareMplConfigDir(tempWorkspace, options?.mplCacheDir),
    ]);

    // Copy ONLY declared inputs, script.py, and params.json; undeclared project files are absent.
    for (const [safeInput, sourceFull] of verifiedInputs) {
      const destInput = path.join(tempSourcesDir, ...safeInput.split("/"));
      await mkdir(path.dirname(destInput), { recursive: true });
      await copyFile(sourceFull, destInput);
    }
    const plotStylePath = await resolvePlotStylePath();
    await Promise.all([
      copyFile(scriptFull, path.join(tempWorkspace, DEFAULT_SCRIPT_FILE)),
      copyFile(paramsFull, path.join(tempWorkspace, DEFAULT_PARAMS_FILE)),
      ...(plotStylePath !== undefined
        ? [copyFile(plotStylePath, path.join(tempWorkspace, PLOT_STYLE_FILE))]
        : []),
    ]);

    const { effectiveTimeoutMs: execTimeoutMs, boundedByDeadline } = resolveEffectiveTimeout(timeoutMs, options);
    const scriptArgs = [DEFAULT_SCRIPT_FILE, "--params", DEFAULT_PARAMS_FILE, "--out", DEFAULT_OUT_DIR];
    const wrapped = options?.commandWrapper
      ? options.commandWrapper(pythonCommand, [...scriptArgs], tempWorkspace)
      : { command: pythonCommand, args: scriptArgs };
    if (typeof wrapped.command !== "string" || wrapped.command.trim().length === 0 || !Array.isArray(wrapped.args)) {
      throw new Error("commandWrapper must return { command: non-empty string, args: string[] }");
    }

    const startedAt = performance.now();
    const execResult = await execProcess(wrapped.command, wrapped.args, {
      cwd: tempWorkspace,
      timeoutMs: execTimeoutMs,
      env: minimalEnv,
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    });
    const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
    const ranAt = new Date().toISOString();

    if (execResult.aborted || options?.signal?.aborted || (boundedByDeadline && execResult.timedOut)) {
      throw new CheckAbortedError(`Check "${safeCheckId}" execution aborted`);
    }

    const stdoutTail = trimTail(execResult.stdout);
    let failureReason: string | undefined;
    let validatedResult:
      | {
          payload: CheckResultPayload;
          resultFullPath: string;
          figureFullPath?: string;
          droppedDetailsWarning?: string;
        }
      | undefined;

    if (execResult.timedOut) {
      failureReason = `Execution timed out after ${Math.round(execTimeoutMs)} ms`;
    } else if (execResult.exitCode !== 0) {
      failureReason = `Process exited with code ${execResult.exitCode}`;
    } else {
      const validation = await validateFreshResultFile(tempOutDir);
      if (validation.ok) {
        validatedResult = validation;
      } else {
        failureReason = validation.reason;
      }
    }

    const envFiles =
      failureReason === undefined && validatedResult !== undefined
        ? await readEnvSnapshotFiles(safeCheckId, check.environment, options)
        : [];

    return await withProjectLock(projectDir, async () => {
      if (options?.signal?.aborted) {
        throw new CheckAbortedError(`Check "${safeCheckId}" execution aborted before publication`);
      }

      const latestProject = await readProject(projectDir);
      const latestCheck = latestProject.checks[safeCheckId];
      if (!latestCheck) {
        throw new Error(`Check "${safeCheckId}" was removed from project "${latestProject.id}" during execution`);
      }
      if (isCorruptCheckPlaceholder(latestCheck)) {
        throw new Error(
          `Check "${safeCheckId}" has an unreadable check.json file; aborting publication to protect on-disk files`,
        );
      }

      // Verify on-disk params.json still matches the exact paramsHash that was executed.
      const currentParamsHash = await sha256File(paramsFull).catch(() => undefined);
      if (currentParamsHash !== paramsHash) {
        throw new Error(`Check "${safeCheckId}" params.json changed during execution; aborting stale publication`);
      }

      if (execResult.timedOut && latestCheck.verdict !== "failed" && latestCheck.result !== undefined) {
        throw new CheckTimeoutError(
          `Check "${safeCheckId}" timed out after ${Math.round(execTimeoutMs)} ms; previous verified results were preserved`,
          { checkId: safeCheckId, timeoutMs: Math.round(execTimeoutMs) },
        );
      }

      let updatedCheck: Check;
      if (failureReason !== undefined || !validatedResult) {
        // Clear out/ so stale result.json from a previous run can never be mistaken for fresh output.
        await replaceOutDirAtomically(outFull, []);
        hooks?.onOutPublished?.();

        const stderrParts = [trimTail(execResult.stderr), failureReason ?? "Check execution failed"].filter(
          (part) => part.length > 0,
        );
        const stderrTail = trimTail(stderrParts.join("\n"));

        const { resolvedLockHash, condaEnvHash } = computeEnvSnapshotHashes(envFiles);
        const preservedResolvedLockHash = resolvedLockHash ?? latestCheck.lastRun?.resolvedLockHash;
        const preservedCondaEnvHash = condaEnvHash ?? latestCheck.lastRun?.condaEnvHash;

        const lastRun: CheckRunRecord = {
          command: wrapped.command,
          args: wrapped.args,
          pythonVersion,
          scriptHash,
          paramsHash,
          inputHashes,
          resultHash: "",
          ...(envLockHash !== undefined ? { envLockHash } : {}),
          ...(resolvedPackages !== undefined ? { resolvedPackages } : {}),
          ...(preservedResolvedLockHash !== undefined ? { resolvedLockHash: preservedResolvedLockHash } : {}),
          ...(preservedCondaEnvHash !== undefined ? { condaEnvHash: preservedCondaEnvHash } : {}),
          exitCode: execResult.exitCode,
          durationMs,
          ranAt,
          ...(stdoutTail.length > 0 ? { stdoutTail } : {}),
          ...(stderrTail.length > 0 ? { stderrTail } : {}),
        };

        const { result: _clearedResult, ...checkWithoutResult } = latestCheck;
        updatedCheck = {
          ...checkWithoutResult,
          verdict: "failed",
          summary: `Check failed: ${failureReason ?? "Execution failed"}`,
          scriptPath: scriptRel,
          paramsPath: paramsRel,
          outDir: outRel,
          dataUnit: refreshedDataUnit,
          lastRun,
        };
      } else {
        const filesToPublish: Array<{ relPath: string; sourcePath: string }> = [
          { relPath: RESULT_FILE, sourcePath: validatedResult.resultFullPath },
        ];
        if (validatedResult.payload.figurePath !== undefined && validatedResult.figureFullPath !== undefined) {
          filesToPublish.push({
            relPath: validatedResult.payload.figurePath,
            sourcePath: validatedResult.figureFullPath,
          });
        }

        // Validate every snapshot destination (no symlinks, no directories) and back up any prior
        // contents BEFORE modifying out/ or any snapshot file so failure leaves out/ untouched
        // and lets updateCheckParamsAndRerun cleanly roll back params.json.
        const validatedEnvDests: Array<{
          relPath: string;
          projectRelPath: string;
          fullPath: string;
          previousBytes?: Buffer;
          bytes: Buffer;
        }> = [];
        for (const envFile of envFiles) {
          const projectRelPath = `${CHECKS_DIR}/${safeCheckId}/${envFile.relPath}`;
          const resolved = await resolveSafeProjectFileNoSymlink(
            projectDir,
            projectRelPath,
            `check("${safeCheckId}").${envFile.relPath}`,
          );
          const previousBytes = resolved.exists ? await readFile(resolved.fullPath) : undefined;
          validatedEnvDests.push({
            relPath: envFile.relPath,
            projectRelPath,
            fullPath: resolved.fullPath,
            previousBytes,
            bytes: envFile.bytes,
          });
        }

        const writtenEnvDests: typeof validatedEnvDests = [];
        let outPublishedLocal = false;
        try {
          for (const entry of validatedEnvDests) {
            await writeProjectFileNoSymlinkAtomic(
              projectDir,
              entry.projectRelPath,
              entry.bytes,
              `check("${safeCheckId}").${entry.relPath}`,
            );
            writtenEnvDests.push(entry);
          }
          await replaceOutDirAtomically(outFull, filesToPublish, () => {
            outPublishedLocal = true;
            hooks?.onOutPublished?.();
          });
        } catch (publishErr) {
          if (!outPublishedLocal) {
            for (const entry of writtenEnvDests) {
              if (entry.previousBytes !== undefined) {
                await writeProjectFileNoSymlinkAtomic(
                  projectDir,
                  entry.projectRelPath,
                  entry.previousBytes,
                  `check("${safeCheckId}").${entry.relPath}`,
                ).catch(() => {});
              } else {
                await rm(entry.fullPath, { force: true }).catch(() => {});
              }
            }
          }
          throw publishErr;
        }
        const publishedResultPath = path.join(outFull, RESULT_FILE);
        const resultHash = await sha256File(publishedResultPath);
        const finalStdoutTail = trimTail(
          [
            stdoutTail,
            validatedResult.droppedDetailsWarning !== undefined ? `Warning: ${validatedResult.droppedDetailsWarning}` : "",
          ]
            .filter((part) => part.length > 0)
            .join("\n"),
        );
        const stderrTail = trimTail(execResult.stderr);
        const device = extractResultDevice(validatedResult.payload);
        const { resolvedLockHash, condaEnvHash } = computeEnvSnapshotHashes(envFiles);

        const lastRun: CheckRunRecord = {
          command: wrapped.command,
          args: wrapped.args,
          pythonVersion,
          scriptHash,
          paramsHash,
          inputHashes,
          resultHash,
          ...(envLockHash !== undefined ? { envLockHash } : {}),
          ...(resolvedPackages !== undefined ? { resolvedPackages } : {}),
          ...(resolvedLockHash !== undefined ? { resolvedLockHash } : {}),
          ...(condaEnvHash !== undefined ? { condaEnvHash } : {}),
          ...(device !== undefined ? { device } : {}),
          exitCode: 0,
          durationMs,
          ranAt,
          ...(finalStdoutTail.length > 0 ? { stdoutTail: finalStdoutTail } : {}),
          ...(stderrTail.length > 0 ? { stderrTail } : {}),
        };

        updatedCheck = {
          ...latestCheck,
          verdict: validatedResult.payload.verdict,
          summary: validatedResult.payload.summary,
          scriptPath: scriptRel,
          paramsPath: paramsRel,
          outDir: outRel,
          result: validatedResult.payload,
          dataUnit: refreshedDataUnit,
          lastRun,
        };
      }

      const updatedProject: DraftProject = {
        ...latestProject,
        checks: {
          ...latestProject.checks,
          [safeCheckId]: updatedCheck,
        },
        updatedAt: ranAt,
      };

      await writeProject(projectDir, updatedProject);
      hooks?.onCommitted?.();
      const onDiskHashes = await readOnDiskCheckHashes(projectDir, updatedProject);
      const evaluated = evaluateProject(updatedProject, onDiskHashes, ranAt);
      if (hooks?.skipDraftRegeneration !== true) {
        await regenerateDraftMarkdownBestEffort(projectDir, evaluated);
      }

      return { project: updatedProject, check: updatedCheck, evaluated };
    });
  } finally {
    await rm(tempWorkspace, { recursive: true, force: true });
  }
}

export async function updateCheckParamsAndRerun(
  projectDir: string,
  checkId: string,
  paramsPatch: Record<string, unknown>,
  options?: RunDataCheckOptions,
): Promise<UpdateCheckParamsAndRerunResult> {
  const safeCheckId = assertValidId(checkId, "checkId");
  if (!isPlainObject(paramsPatch)) {
    throw new Error("paramsPatch must be a plain object");
  }

  return withCheckLock(projectDir, safeCheckId, async () => {
    const projectBefore = await readProject(projectDir);
    const targetCheck = projectBefore.checks[safeCheckId];
    if (!targetCheck) {
      throw new Error(`Check "${safeCheckId}" not found in project "${projectBefore.id}"`);
    }
    if (isCorruptCheckPlaceholder(targetCheck)) {
      throw new Error(`Check "${safeCheckId}" has an unreadable check.json file and cannot be rerun until recovered`);
    }
    if (targetCheck.kind !== "data") {
      throw new Error(`Check "${safeCheckId}" has kind "${targetCheck.kind}"; only "data" checks have params.json`);
    }

    const defaultParamsRel = `${CHECKS_DIR}/${safeCheckId}/${DEFAULT_PARAMS_FILE}`;
    if (targetCheck.paramsPath !== undefined && targetCheck.paramsPath !== defaultParamsRel) {
      throw new Error(
        `Check "${safeCheckId}" uses non-standard paramsPath "${targetCheck.paramsPath}" (expected "${defaultParamsRel}")`,
      );
    }

    const beforeHashes = await readOnDiskCheckHashes(projectDir, projectBefore);
    const before = evaluateProject(projectBefore, beforeHashes);

    const paramsFull = await resolveSafeRegularProjectFile(
      projectDir,
      defaultParamsRel,
      `check("${safeCheckId}").paramsPath`,
    );
    const previousParamsText = await readFile(paramsFull, "utf8");
    const checkJsonPath = await resolveSafeProjectPath(
      projectDir,
      `${CHECKS_DIR}/${safeCheckId}/check.json`,
      `check("${safeCheckId}").checkJson`,
    );
    const currentParams = await readCheckParams(projectDir, safeCheckId);
    const mergedParams: Record<string, unknown> = {
      ...currentParams,
      ...paramsPatch,
    };
    await writeCheckParams(projectDir, safeCheckId, mergedParams);
    const newParamsHash = await sha256File(paramsFull);

    let outPublished = false;
    let committed = false;
    let runResult: RunDataCheckResult;
    try {
      runResult = await runDataCheckInternal(projectDir, safeCheckId, options, {
        onOutPublished: () => {
          outPublished = true;
        },
        onCommitted: () => {
          committed = true;
        },
        skipDraftRegeneration: true,
      });
    } catch (err) {
      // Restore original params.json atomically ONLY if neither out/ nor checks/<id>/check.json
      // already durably reflects the new run on disk (without resurrecting a deleted folder).
      let newCheckDurableOnDisk = committed || outPublished;
      if (!newCheckDurableOnDisk) {
        try {
          const diskCheckRaw = await readFile(checkJsonPath, "utf8");
          const diskCheck = JSON.parse(diskCheckRaw) as { lastRun?: { paramsHash?: unknown } };
          if (diskCheck.lastRun?.paramsHash === newParamsHash) {
            newCheckDurableOnDisk = true;
          }
        } catch {
          // check.json missing or unreadable; proceed with safe rollback check.
        }
      }
      if (!newCheckDurableOnDisk) {
        const paramsParentExists = await stat(path.dirname(paramsFull)).then(
          (s) => s.isDirectory(),
          () => false,
        );
        if (paramsParentExists) {
          await writeTextAtomic(paramsFull, previousParamsText).catch(() => {});
        }
      }
      throw err;
    }

    // Regenerate derived DRAFT.md OUTSIDE the rollback try/catch as best-effort so a failed
    // DRAFT.md write can never restore old parameters after check.json/project.json committed.
    await withProjectLock(projectDir, () => regenerateDraftMarkdownBestEffort(projectDir, runResult.evaluated));

    const { check, evaluated: after } = runResult;
    const diff = computeBriefingDiff(before, after);

    return { before, after, diff, check };
  });
}
