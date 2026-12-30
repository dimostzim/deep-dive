// Parameterized Python check runner and zero-LLM parameter rerunner for Deep Dive v2.
// Without options.commandWrapper, isolation is workspace-level (a temporary directory containing
// only declared inputs plus a minimal environment), intended for trusted scripts. Callers executing
// untrusted scripts should supply options.commandWrapper (e.g. buildSandboxedCommand) to enforce
// OS-level process sandboxing.

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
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
import { extractVerifiedMeasuredFileHashes, renderDraftMarkdown } from "./draft-renderer.ts";
import { computeTargetCheckRunHash, evaluateProject } from "./evaluator.ts";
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
  writeProject,
  writeProjectFileNoSymlinkAtomic,
} from "./store.ts";
import { classifyInputFileFromPath } from "./tabular-format.ts";
import { computeBriefingDiff } from "./tracked-changes.ts";
import type {
  BriefingDiff,
  Check,
  CheckDesign,
  CheckResultPayload,
  CheckRunRecord,
  CheckVerdict,
  DataUnit,
  DraftProject,
  EvaluatedProject,
  InputFileKind,
  KeyedTable,
  MetricInterval,
  SourceSamplingRecord,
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

const VALID_RESULT_VERDICTS: ReadonlySet<string> = new Set<Exclude<CheckVerdict, "stale" | "failed">>([
  "supports",
  "contradicts",
  "fragile",
  "inconclusive",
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

export class CheckRerunFailedError extends Error {
  readonly checkId: string;
  readonly reason: string;
  readonly exitCode?: number;
  readonly stderrTail?: string;
  readonly stdoutTail?: string;

  constructor(
    message: string,
    details: { checkId: string; reason: string; exitCode?: number; stderrTail?: string; stdoutTail?: string },
  ) {
    super(message);
    this.name = "CheckRerunFailedError";
    this.checkId = details.checkId;
    this.reason = details.reason;
    if (details.exitCode !== undefined) {
      this.exitCode = details.exitCode;
    }
    if (details.stderrTail !== undefined && details.stderrTail.length > 0) {
      this.stderrTail = details.stderrTail;
    }
    if (details.stdoutTail !== undefined && details.stdoutTail.length > 0) {
      this.stdoutTail = details.stdoutTail;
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
  /** Scientist-confirmed source sampling records used to refresh tabular sampleIdColumn on check execution/rerun. */
  sourceSamplingRecords?: Readonly<Record<string, SourceSamplingRecord>>;
  /** Optional persistence override used by tests to simulate metadata-write failures cleanly. */
  writeProjectFn?: typeof writeProject;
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

async function copyFileCow(src: string, dest: string): Promise<void> {
  try {
    await copyFile(src, dest, fsConstants.COPYFILE_FICLONE);
  } catch {
    await copyFile(src, dest);
  }
}

async function resolveDeclaredInputs(
  projectDir: string,
  safeCheckId: string,
  declaredInputs: readonly string[],
): Promise<Map<string, string>> {
  const uniqueSafeInputs: string[] = [];
  const seen = new Set<string>();
  for (const inputRel of declaredInputs) {
    const safeInput = assertSafeRelativePath(inputRel, `check("${safeCheckId}").declaredInputs entry`);
    if (seen.has(safeInput)) continue;
    seen.add(safeInput);
    uniqueSafeInputs.push(safeInput);
  }
  const resolved = await Promise.all(
    uniqueSafeInputs.map(async (safeInput): Promise<[string, string]> => [
      safeInput,
      await resolveSafeSourceFile(
        projectDir,
        safeInput,
        `check("${safeCheckId}").declaredInput("${safeInput}")`,
      ),
    ]),
  );
  return new Map<string, string>(resolved);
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
        copyFileCow(path.join(mplCacheDir, entry.name), path.join(mplConfigDir, entry.name)).catch(() => {}),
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
      killTree();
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

    child.on("exit", () => {
      killTree();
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
  if (normalizedRaw.verdict === "failed") {
    return {
      ok: false,
      reason:
        'Invalid result.verdict "failed": exit-0 scripts cannot report verdict "failed" (exit non-zero for execution failures or report "inconclusive"/"contradicts")',
    };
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
      const figureInfo = await lstat(figureFullPath);
      if (figureInfo.size === 0) {
        return { ok: false, reason: `result.figurePath "${figurePath}" must not be empty (0 bytes)` };
      }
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

interface StagedOutDirSwap {
  commit: () => Promise<void>;
  rollback: () => Promise<void>;
}

/**
 * Replaces outFull with a freshly populated staging directory via sibling rename swap,
 * retaining the previous out/ backup until commit() or rollback() is called so a metadata
 * commit failure after out/ staging restores the prior out/ cleanly.
 */
async function replaceOutDirWithRollback(
  outFull: string,
  filesToCopy: ReadonlyArray<{ relPath: string; sourcePath: string }>,
  onPublished?: () => void,
): Promise<StagedOutDirSwap> {
  const parentDir = path.dirname(outFull);
  await mkdir(parentDir, { recursive: true });

  const suffix = `${process.pid}.${randomBytes(6).toString("hex")}`;
  const stagingDir = path.join(parentDir, `.out.staging.${suffix}`);
  const backupDir = path.join(parentDir, `.out.prev.${suffix}`);

  await mkdir(stagingDir, { recursive: true });
  let movedExisting = false;
  let published = false;
  try {
    await Promise.all(
      filesToCopy.map(async (file) => {
        const destPath = path.join(stagingDir, ...file.relPath.split("/"));
        await mkdir(path.dirname(destPath), { recursive: true });
        await copyFileCow(file.sourcePath, destPath);
      }),
    );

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
    const restoreErrors: string[] = [];
    if (movedExisting && !published) {
      try {
        await rename(backupDir, outFull);
      } catch (restoreErr) {
        restoreErrors.push(
          `restore previous out/ from "${backupDir}": ${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`,
        );
      }
    }
    if (!published) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
    if (restoreErrors.length > 0) {
      const origMsg = err instanceof Error ? err.message : String(err);
      throw new Error(`${origMsg}; additionally, rollback failed: ${restoreErrors.join("; ")}`, {
        cause: err,
      });
    }
    throw err;
  }

  let finalized = false;
  return {
    async commit(): Promise<void> {
      if (finalized) return;
      finalized = true;
      if (movedExisting) {
        await rm(backupDir, { recursive: true, force: true }).catch(() => {});
      }
    },
    async rollback(): Promise<void> {
      if (finalized) return;
      finalized = true;
      const discardDir = path.join(parentDir, `.out.discard.${suffix}`);
      let movedNewOut = false;
      try {
        await rename(outFull, discardDir);
        movedNewOut = true;
      } catch (err) {
        if (!isErrnoWithCode(err, "ENOENT")) {
          await rm(outFull, { recursive: true, force: true });
        }
      }
      if (movedExisting) {
        await rename(backupDir, outFull);
      }
      if (movedNewOut) {
        await rm(discardDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}

async function classifyStagedInputFiles(
  verifiedInputs: ReadonlyMap<string, string>,
): Promise<Record<string, InputFileKind>> {
  const entries = Array.from(verifiedInputs.entries());
  const classified = await Promise.all(
    entries.map(async ([safeInput, sourceFull]): Promise<[string, InputFileKind]> => {
      return [safeInput, await classifyInputFileFromPath(sourceFull, safeInput)];
    }),
  );
  return Object.fromEntries(classified);
}

function isCutoffSweepCheck(check: Check): boolean {
  if (check.result?.details?.break_it_kind === "cutoff-sweep") return true;
  if (check.supersedesMeta?.kind === "cutoff-sweep") return true;
  return check.id.includes("cutoff-sweep");
}

function isBuiltInNegativeControlCheck(check: Check): boolean {
  if (check.builtInBreakItKind === "negative-control") {
    return true;
  }
  return (
    check.builtInBreakItKind === undefined &&
    (check.role === "control" || check.role === "break-it") &&
    check.id.startsWith("breakit-negative-control-") &&
    check.authoredBy.actor === "scientist"
  );
}

function readTrimmedStringParam(params: Readonly<Record<string, unknown>> | undefined, key: string): string | undefined {
  if (params === undefined || !Object.hasOwn(params, key)) return undefined;
  const val = params[key];
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readFiniteNumberParam(params: Readonly<Record<string, unknown>> | undefined, key: string): number | undefined {
  if (params === undefined || !Object.hasOwn(params, key)) return undefined;
  const val = params[key];
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function numbersNearlyEqual(a: number, b: number): boolean {
  return Math.abs(a - b) <= 1e-12;
}

function normalizeSourceRelPath(raw: string): string {
  const normalized = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  return normalized.startsWith(`${SOURCES_DIR}/`) ? normalized.slice(SOURCES_DIR.length + 1) : normalized;
}

function findCoLinkedThresholdTarget(project: DraftProject, checkId: string): Check | undefined {
  for (const claim of project.claims) {
    if (!claim.evidence.some((link) => link.checkId === checkId)) continue;
    for (const link of claim.evidence) {
      if (link.checkId === checkId) continue;
      if (link.role !== "primary" && link.role !== "replication") continue;
      const candidate = Object.hasOwn(project.checks, link.checkId) ? project.checks[link.checkId] : undefined;
      if (candidate?.design?.comparison.kind === "threshold") {
        return candidate;
      }
    }
  }
  return undefined;
}

function readFirstTrimmedStringParam(
  params: Readonly<Record<string, unknown>> | undefined,
  keys: readonly string[],
): { key: string; value: string } | undefined {
  for (const key of keys) {
    const value = readTrimmedStringParam(params, key);
    if (value !== undefined) {
      return { key, value };
    }
  }
  return undefined;
}

const NON_CUTOFF_MIN_MAX_KEYS: ReadonlySet<string> = new Set([
  "min_survival_fraction",
  "min_opposing_fraction",
  "min_practical_floor",
  "min_active_abs_effect",
  "max_control_ratio",
  "max_control_abs",
  "max_control_abs_effect",
  "max_duplicate_fraction",
  "max_iter",
  "max_iters",
  "max_steps",
  "min_n",
  "min_samples",
  "min_count",
  "min_rows",
  "min_group_size",
]);

function isStrictCutoffParamKey(key: string): boolean {
  const lower = key.toLowerCase();
  return (
    lower === "cutoff" ||
    lower === "baseline_cutoff" ||
    lower === "threshold" ||
    lower.endsWith("_cutoff") ||
    lower.endsWith("_threshold")
  );
}

function isBroadCutoffParamKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (NON_CUTOFF_MIN_MAX_KEYS.has(lower)) return false;
  return lower.startsWith("min_") || lower.startsWith("max_");
}

// Strict allowlist of non-structural parameters whose modification preserves a cached CheckDesign.
const NON_STRUCTURAL_DESIGN_PRESERVING_KEYS: ReadonlySet<string> = new Set([
  "alpha",
  "seed",
  "n_permutations",
  "bootstrap_iters",
  "n_bootstrap",
  "max_control_ratio",
  "max_control_abs_effect",
  "min_survival_fraction",
  "min_opposing_fraction",
  "max_duplicate_fraction",
  "ci_method",
  "expected_sign",
  "reversal_verdict",
  "scale",
  "min_rise_pct",
  "delimiter",
]);

const CHECK_ACTIVE_LABEL_KEYS = ["active_label", "group_a", "treated_label", "treated", "treatment"] as const;
const TARGET_ACTIVE_LABEL_KEYS = ["group_a", "active_label", "treatment", "treated", "treated_label"] as const;
const CHECK_BASELINE_LABEL_KEYS = ["baseline_label", "group_b", "baseline", "placebo"] as const;
const TARGET_EXPLICIT_BASELINE_KEYS = ["group_b", "baseline_label", "placebo", "baseline"] as const;
const TARGET_BASELINE_LABEL_KEYS = ["group_b", "baseline_label", "placebo", "baseline", "control"] as const;
const TARGET_EXPLICIT_CONTROL_LABEL_KEYS = ["control_label", "sham_label"] as const;
const TARGET_CONTROL_LABEL_KEYS_WITH_CONTROL = ["control_label", "sham_label", "control"] as const;

const KNOWN_TARGET_PARAM_KEYS: ReadonlySet<string> = new Set([
  ...NON_STRUCTURAL_DESIGN_PRESERVING_KEYS,
  "input_csv",
  "input_file",
  "value_column",
  "outcome_column",
  "unit_column",
  "id_column",
  "condition_column",
  "threshold_column",
  "low_operator",
  "group_column",
  "stratum_column",
  "subgroup_column",
  "omit_group_column",
  "visit_column",
  "block_column",
  "pair_column",
  "estimand",
  "claim_assertion",
  "claimAssertion",
  "group_a",
  "active_label",
  "treatment",
  "treated",
  "treated_label",
  "group_b",
  "baseline_label",
  "control",
  "placebo",
  "baseline",
  "control_label",
  "sham_label",
  "cutoff",
  "baseline_cutoff",
  "threshold",
]);

function readAllTrimmedStringParams(
  params: Readonly<Record<string, unknown>> | undefined,
  keys: readonly string[],
): Array<{ key: string; value: string }> {
  const entries: Array<{ key: string; value: string }> = [];
  for (const key of keys) {
    const value = readTrimmedStringParam(params, key);
    if (value !== undefined) {
      entries.push({ key, value });
    }
  }
  return entries;
}

export function deriveRequiredFactorColumnsFromDesign(design: CheckDesign): string[] {
  const excluded = new Set<string>([design.value_column]);
  if (design.unit_column !== undefined && design.unit_column.trim().length > 0) {
    excluded.add(design.unit_column.trim());
  }
  const required: string[] = [];
  const addCol = (col: string | undefined): void => {
    const trimmed = col?.trim();
    if (trimmed && !excluded.has(trimmed)) {
      excluded.add(trimmed);
      required.push(trimmed);
    }
  };
  for (const groupCol of design.group_columns ?? []) {
    addCol(groupCol);
  }
  if (design.comparison.kind === "two-group") {
    addCol(design.comparison.condition_column);
  }
  addCol(design.visit_column);
  addCol(design.block_column);
  return required;
}

export interface FindTargetDesignMismatchesOptions {
  isCutoffSweep?: boolean;
  targetHasRepeatedUnits?: boolean;
  previousCheckParams?: Readonly<Record<string, unknown>>;
  builtInBreakItKind?: string;
  /** Verified measured input files (normalized path -> lowercase sha256) of the stress-test check. */
  checkMeasuredFileHashes?: ReadonlyMap<string, string>;
}

/**
 * Returns true when `checkMeasuredFileHashes` shares at least one verified measured data file
 * (same normalized path AND matching lowercase SHA-256 fingerprint) with `targetCheck`.
 */
export function sharesVerifiedMeasuredFileWithTarget(
  checkMeasuredFileHashes: ReadonlyMap<string, string>,
  targetCheck: Check,
): boolean {
  const targetMeasuredHashes = extractVerifiedMeasuredFileHashes(targetCheck);
  for (const [normPath, hash] of checkMeasuredFileHashes) {
    if (targetMeasuredHashes.get(normPath) === hash) {
      return true;
    }
  }
  return false;
}

function targetHasRepeatedDesignUnits(targetCheck: Check): boolean {
  const designUnitCol = targetCheck.design?.unit_column;
  if (designUnitCol === undefined) {
    return false;
  }
  if (targetCheck.design?.visit_column !== undefined) {
    return true;
  }
  const unitColMatches =
    targetCheck.dataUnit.unitColumn === undefined || targetCheck.dataUnit.unitColumn === designUnitCol;
  if (!unitColMatches) {
    return false;
  }
  const unitCount = targetCheck.dataUnit.unitIds.length;
  const rowCount = Object.values(targetCheck.dataUnit.rowFingerprintCounts).reduce(
    (sum, count) => sum + (Number.isFinite(count) && count > 0 ? count : 0),
    0,
  );
  return unitCount > 0 && rowCount > unitCount;
}

export function findTargetDesignMismatches(
  checkParams: Readonly<Record<string, unknown>> | undefined,
  targetCheck: Check | undefined,
  targetParamsOnDisk?: Readonly<Record<string, unknown>>,
  options?: FindTargetDesignMismatchesOptions,
): string[] {
  if (targetCheck === undefined || targetCheck.lastRun === undefined) {
    return ["target check is missing or has not run"];
  }

  const mismatches: string[] = [];
  const seenMismatches = new Set<string>();
  const addMismatch = (message: string): void => {
    if (!seenMismatches.has(message)) {
      seenMismatches.add(message);
      mismatches.push(message);
    }
  };

  if (options?.checkMeasuredFileHashes !== undefined) {
    if (!sharesVerifiedMeasuredFileWithTarget(options.checkMeasuredFileHashes, targetCheck)) {
      addMismatch(
        `stress test did not run on any verified measured input file of target check "${targetCheck.id}"`,
      );
    }
  }

  if (checkParams === undefined) {
    return mismatches;
  }

  const design = targetCheck.design;
  const checkInput = readFirstTrimmedStringParam(checkParams, ["input_csv", "input_file"]);
  const checkValueCol = readTrimmedStringParam(checkParams, "value_column");
  const checkOutcomeCol = readTrimmedStringParam(checkParams, "outcome_column");
  const checkUnitCol = readTrimmedStringParam(checkParams, "unit_column");
  const checkIdCol = readTrimmedStringParam(checkParams, "id_column");
  const checkConditionCol = readTrimmedStringParam(checkParams, "condition_column");
  const checkThresholdCol = readTrimmedStringParam(checkParams, "threshold_column");
  const checkLowOp = readTrimmedStringParam(checkParams, "low_operator");
  const checkVisitCol = readTrimmedStringParam(checkParams, "visit_column");
  const checkBlockCol = readTrimmedStringParam(checkParams, "block_column");
  const checkPairCol = readTrimmedStringParam(checkParams, "pair_column");
  const checkGroupCol = readTrimmedStringParam(checkParams, "group_column");
  const checkStratumCol = readTrimmedStringParam(checkParams, "stratum_column");
  const checkSubgroupCol = readTrimmedStringParam(checkParams, "subgroup_column");
  const checkOmitGroupCol = readTrimmedStringParam(checkParams, "omit_group_column");
  const checkEstimand = readTrimmedStringParam(checkParams, "estimand");
  const checkClaimAssertion = readFirstTrimmedStringParam(checkParams, ["claim_assertion", "claimAssertion"]);
  const checkControlLabel = readTrimmedStringParam(checkParams, "control_label");
  const checkActiveEntries = readAllTrimmedStringParams(checkParams, CHECK_ACTIVE_LABEL_KEYS);
  const checkBaselineEntries = readAllTrimmedStringParams(checkParams, CHECK_BASELINE_LABEL_KEYS);
  const checkBaselineCutoff = readFiniteNumberParam(checkParams, "baseline_cutoff");
  const checkCutoff = readFiniteNumberParam(checkParams, "cutoff");
  const checkCutoffs = Array.isArray(checkParams.cutoffs)
    ? checkParams.cutoffs.filter((v): v is number => typeof v === "number" && Number.isFinite(v))
    : undefined;
  const isCutoffSweep =
    options?.isCutoffSweep === true ||
    options?.builtInBreakItKind === "cutoff-sweep" ||
    checkBaselineCutoff !== undefined ||
    (checkCutoffs !== undefined && checkCutoffs.length > 0);
  const isDuplicateRows =
    options?.builtInBreakItKind === "duplicate-rows" ||
    ((checkIdCol !== undefined || Object.hasOwn(checkParams, "id_column")) &&
      Array.isArray(checkParams.value_columns));
  const isNegativeControl =
    options?.builtInBreakItKind === "negative-control" ||
    checkControlLabel !== undefined ||
    Object.hasOwn(checkParams, "control_label") ||
    Object.hasOwn(checkParams, "active_label") ||
    Object.hasOwn(checkParams, "baseline_label");
  const isLeaveOneGroupOut =
    options?.builtInBreakItKind === "leave-one-group-out" || Object.hasOwn(checkParams, "group_column");
  const isSubgroupReversal =
    options?.builtInBreakItKind === "subgroup-reversal" ||
    Object.hasOwn(checkParams, "stratum_column") ||
    Object.hasOwn(checkParams, "reversal_verdict");
  const isLabelPermutation =
    options?.builtInBreakItKind === "label-permutation" ||
    Object.hasOwn(checkParams, "n_permutations") ||
    (!isCutoffSweep &&
      !isDuplicateRows &&
      !isNegativeControl &&
      !isLeaveOneGroupOut &&
      !isSubgroupReversal &&
      checkConditionCol !== undefined &&
      (checkActiveEntries.length > 0 || checkBaselineEntries.length > 0));
  const previousUnitCol = readTrimmedStringParam(options?.previousCheckParams, "unit_column");

  if (design !== undefined) {
    const effectiveTargetHasRepeatedUnits =
      options?.targetHasRepeatedUnits ?? targetHasRepeatedDesignUnits(targetCheck);

    if (checkInput !== undefined && normalizeSourceRelPath(checkInput.value) !== normalizeSourceRelPath(design.input_csv)) {
      addMismatch(`${checkInput.key} "${checkInput.value}" != target "${design.input_csv}"`);
    }
    if (checkValueCol !== undefined && checkValueCol !== design.value_column) {
      addMismatch(`value_column "${checkValueCol}" != target "${design.value_column}"`);
    }
    if (checkOutcomeCol !== undefined && checkOutcomeCol !== design.value_column) {
      addMismatch(`outcome_column "${checkOutcomeCol}" != target "${design.value_column}"`);
    }
    if (design.unit_column !== undefined) {
      if (checkUnitCol !== undefined && checkUnitCol !== design.unit_column) {
        addMismatch(`unit_column "${checkUnitCol}" != target "${design.unit_column}"`);
      } else if (
        checkUnitCol === undefined &&
        (Object.hasOwn(checkParams, "unit_column") ||
          previousUnitCol !== undefined ||
          ((isLabelPermutation || isNegativeControl) && effectiveTargetHasRepeatedUnits))
      ) {
        addMismatch(`Stress test cleared or omitted required unit_column "${design.unit_column}"`);
      }
      if (checkIdCol !== undefined && checkIdCol !== design.unit_column) {
        addMismatch(`id_column "${checkIdCol}" != target "${design.unit_column}"`);
      } else if (checkIdCol === undefined && (isDuplicateRows || Object.hasOwn(checkParams, "id_column"))) {
        addMismatch(`Stress test cleared or omitted required unit_column "${design.unit_column}" (id_column)`);
      }
      if (checkPairCol !== undefined && checkPairCol !== design.unit_column) {
        addMismatch(`pair_column "${checkPairCol}" != target "${design.unit_column}"`);
      } else if (checkPairCol === undefined && Object.hasOwn(checkParams, "pair_column")) {
        addMismatch(`Stress test cleared or omitted required unit_column "${design.unit_column}" (pair_column)`);
      }
    }
    if (design.visit_column !== undefined) {
      if (checkVisitCol !== undefined && checkVisitCol !== design.visit_column) {
        addMismatch(`visit_column "${checkVisitCol}" != target "${design.visit_column}"`);
      } else if (checkVisitCol === undefined && (isDuplicateRows || Object.hasOwn(checkParams, "visit_column"))) {
        addMismatch(`Stress test cleared or omitted required visit_column "${design.visit_column}"`);
      }
    }
    if (design.block_column !== undefined) {
      if (checkBlockCol !== undefined && checkBlockCol !== design.block_column) {
        addMismatch(`block_column "${checkBlockCol}" != target "${design.block_column}"`);
      } else if (checkBlockCol === undefined && (isLabelPermutation || Object.hasOwn(checkParams, "block_column"))) {
        addMismatch(`Stress test cleared or omitted required block_column "${design.block_column}"`);
      }
    }
    if (design.estimand !== undefined) {
      const requiresExplicitEstimand =
        design.estimand === "adjusted" ||
        design.estimand === "equivalence" ||
        design.estimand === "non-parametric";
      if (checkEstimand !== undefined && checkEstimand !== design.estimand) {
        addMismatch(`Stress test omitted or changed required estimand "${design.estimand}" (got "${checkEstimand}")`);
      } else if (
        checkEstimand === undefined &&
        (Object.hasOwn(checkParams, "estimand") || (requiresExplicitEstimand && isLabelPermutation))
      ) {
        addMismatch(`Stress test omitted or changed required estimand "${design.estimand}"`);
      }
    }
    if (design.claimAssertion !== undefined) {
      if (checkClaimAssertion !== undefined && checkClaimAssertion.value !== design.claimAssertion) {
        addMismatch(`${checkClaimAssertion.key} "${checkClaimAssertion.value}" != target "${design.claimAssertion}"`);
      } else if (
        checkClaimAssertion === undefined &&
        (isLabelPermutation ||
          Object.hasOwn(checkParams, "claim_assertion") ||
          Object.hasOwn(checkParams, "claimAssertion"))
      ) {
        addMismatch(`missing claim_assertion matching target "${design.claimAssertion}"`);
      }
    }
    if (Object.hasOwn(checkParams, "group_column") && checkGroupCol === undefined) {
      addMismatch("group_column must be a non-empty string");
    }
    if (Object.hasOwn(checkParams, "stratum_column") && checkStratumCol === undefined) {
      addMismatch("stratum_column must be a non-empty string");
    }
    if (isDuplicateRows) {
      const requiredFactorCols = deriveRequiredFactorColumnsFromDesign(design);
      if (requiredFactorCols.length > 0) {
        const prevHadFactors =
          Array.isArray(options?.previousCheckParams?.factor_columns) &&
          options.previousCheckParams.factor_columns.length > 0;
        if (Object.hasOwn(checkParams, "factor_columns")) {
          if (!Array.isArray(checkParams.factor_columns)) {
            addMismatch(
              `factor_columns must be an array including target design factor columns (${requiredFactorCols.join(", ")})`,
            );
          } else {
            const presentFactors = new Set(
              checkParams.factor_columns
                .filter((col): col is string => typeof col === "string")
                .map((col) => col.trim())
                .filter((col) => col.length > 0),
            );
            const missingFactors = requiredFactorCols.filter((col) => !presentFactors.has(col));
            if (missingFactors.length > 0) {
              addMismatch(
                `Stress test cleared or omitted required factor_columns (${missingFactors.join(", ")}) from target design`,
              );
            }
          }
        } else if (prevHadFactors) {
          addMismatch(
            `Stress test cleared or omitted required factor_columns (${requiredFactorCols.join(", ")}) from target design`,
          );
        }
      }
    }

    if (design.comparison.kind === "threshold") {
      if (
        isLabelPermutation ||
        isLeaveOneGroupOut ||
        isSubgroupReversal ||
        isNegativeControl ||
        checkConditionCol !== undefined ||
        checkActiveEntries.length > 0 ||
        checkBaselineEntries.length > 0
      ) {
        const desc =
          checkConditionCol !== undefined
            ? `two-group condition_column "${checkConditionCol}"`
            : "two-group arm comparison";
        addMismatch(
          `Stress test uses ${desc}, which does not match threshold target design (threshold_column "${design.comparison.threshold_column}")`,
        );
      }
      if (checkThresholdCol !== undefined && checkThresholdCol !== design.comparison.threshold_column) {
        addMismatch(`threshold_column "${checkThresholdCol}" != target "${design.comparison.threshold_column}"`);
      }
      if (design.low_operator !== undefined && checkLowOp !== undefined && checkLowOp !== design.low_operator) {
        addMismatch(`low_operator "${checkLowOp}" != target "${design.low_operator}"`);
      }
      const cutoffParamKey = design.comparison.cutoff_param ?? "cutoff";
      const targetCutoff = readFiniteNumberParam(targetParamsOnDisk, cutoffParamKey) ?? design.comparison.cutoff;
      const customCheckCutoff =
        cutoffParamKey !== "cutoff" ? readFiniteNumberParam(checkParams, cutoffParamKey) : undefined;
      if (checkBaselineCutoff !== undefined) {
        if (!numbersNearlyEqual(checkBaselineCutoff, targetCutoff)) {
          addMismatch(`baseline_cutoff ${checkBaselineCutoff} != target cutoff ${targetCutoff}`);
        }
      } else if (customCheckCutoff !== undefined) {
        if (!numbersNearlyEqual(customCheckCutoff, targetCutoff)) {
          addMismatch(`${cutoffParamKey} ${customCheckCutoff} != target cutoff ${targetCutoff}`);
        }
      } else if (checkCutoff !== undefined && cutoffParamKey === "cutoff") {
        if (!numbersNearlyEqual(checkCutoff, targetCutoff)) {
          addMismatch(`cutoff ${checkCutoff} != target cutoff ${targetCutoff}`);
        }
      } else if (isCutoffSweep) {
        addMismatch(`missing baseline_cutoff matching target cutoff ${targetCutoff}`);
      }
      if (
        checkBaselineCutoff === undefined &&
        checkCutoffs !== undefined &&
        !checkCutoffs.some((v) => numbersNearlyEqual(v, targetCutoff))
      ) {
        addMismatch(`cutoffs do not include target cutoff ${targetCutoff}`);
      }
    } else if (design.comparison.kind === "two-group") {
      if (isCutoffSweep || checkThresholdCol !== undefined) {
        const desc =
          checkThresholdCol !== undefined
            ? `cutoff-sweep on threshold_column "${checkThresholdCol}"`
            : "cutoff-sweep";
        addMismatch(
          `Stress test uses ${desc}, which does not match two-group target design (condition_column "${design.comparison.condition_column}")`,
        );
      }
      if (checkConditionCol !== undefined && checkConditionCol !== design.comparison.condition_column) {
        addMismatch(`condition_column "${checkConditionCol}" != target "${design.comparison.condition_column}"`);
      }
      for (const active of checkActiveEntries) {
        if (active.value !== design.comparison.group_a) {
          addMismatch(`${active.key} "${active.value}" != target "${design.comparison.group_a}"`);
        }
      }
      for (const baseline of checkBaselineEntries) {
        if (baseline.value !== design.comparison.group_b) {
          addMismatch(`${baseline.key} "${baseline.value}" != target "${design.comparison.group_b}"`);
        }
      }
      if (
        design.comparison.control_label !== undefined &&
        checkControlLabel !== undefined &&
        checkControlLabel !== design.comparison.control_label
      ) {
        addMismatch(`control_label "${checkControlLabel}" != target "${design.comparison.control_label}"`);
      }
    }

    return mismatches;
  }

  // Fallback when targetCheck.design is absent: verify against free-form targetParamsOnDisk.
  const targetActiveMatch = readFirstTrimmedStringParam(targetParamsOnDisk, TARGET_ACTIVE_LABEL_KEYS);
  const targetBaselineMatch = readFirstTrimmedStringParam(targetParamsOnDisk, TARGET_BASELINE_LABEL_KEYS);
  const hasExplicitTargetBaseline =
    readFirstTrimmedStringParam(targetParamsOnDisk, TARGET_EXPLICIT_BASELINE_KEYS) !== undefined;
  const targetControlKeys =
    hasExplicitTargetBaseline || checkBaselineEntries.length === 0
      ? TARGET_CONTROL_LABEL_KEYS_WITH_CONTROL
      : TARGET_EXPLICIT_CONTROL_LABEL_KEYS;
  const targetControlMatch = readFirstTrimmedStringParam(targetParamsOnDisk, targetControlKeys);
  const targetClaimAssertion = readFirstTrimmedStringParam(targetParamsOnDisk, ["claim_assertion", "claimAssertion"]);
  const targetEstimand = readTrimmedStringParam(targetParamsOnDisk, "estimand");
  const targetUnitCol = readFirstTrimmedStringParam(targetParamsOnDisk, ["unit_column", "id_column"]);
  const targetBlockCol = readTrimmedStringParam(targetParamsOnDisk, "block_column");
  const targetVisitCol = readTrimmedStringParam(targetParamsOnDisk, "visit_column");
  const targetPairCol = readTrimmedStringParam(targetParamsOnDisk, "pair_column");
  const targetSubgroupCol = readTrimmedStringParam(targetParamsOnDisk, "subgroup_column");
  const targetOmitGroupCol = readTrimmedStringParam(targetParamsOnDisk, "omit_group_column");

  let matchedTargetCutoffKey: string | undefined;

  const expectedCutoff = checkBaselineCutoff ?? checkCutoff;
  const cutoffLabel = checkBaselineCutoff !== undefined ? "baseline_cutoff" : "cutoff";
  if (isCutoffSweep || expectedCutoff !== undefined) {
    const strictCutoffCandidates: Array<[string, number]> = [];
    const broadCutoffCandidates: Array<[string, number]> = [];
    if (targetParamsOnDisk !== undefined) {
      for (const [key, val] of Object.entries(targetParamsOnDisk)) {
        if (typeof val !== "number" || !Number.isFinite(val)) continue;
        if (isStrictCutoffParamKey(key)) {
          strictCutoffCandidates.push([key, val]);
        } else if (isBroadCutoffParamKey(key)) {
          broadCutoffCandidates.push([key, val]);
        }
      }
    }
    const candidates = strictCutoffCandidates.length > 0 ? strictCutoffCandidates : broadCutoffCandidates;
    const unverifiableLabel = isCutoffSweep || checkBaselineCutoff !== undefined ? "baseline_cutoff" : "cutoff";
    if (targetParamsOnDisk === undefined || expectedCutoff === undefined || candidates.length === 0) {
      addMismatch(`Target check has no structured design to verify ${unverifiableLabel}`);
    } else if (candidates.length === 1) {
      const [targetCutoffKey, targetCutoffVal] = candidates[0]!;
      matchedTargetCutoffKey = targetCutoffKey;
      if (!numbersNearlyEqual(expectedCutoff, targetCutoffVal)) {
        addMismatch(`${cutoffLabel} ${expectedCutoff} != target ${targetCutoffKey} ${targetCutoffVal}`);
      }
      if (
        isCutoffSweep &&
        checkBaselineCutoff === undefined &&
        checkCutoffs !== undefined &&
        !checkCutoffs.some((v) => numbersNearlyEqual(v, targetCutoffVal))
      ) {
        addMismatch(`cutoffs do not include target ${targetCutoffKey} ${targetCutoffVal}`);
      }
    } else {
      const exactCutoff = candidates.find(([k]) => k === "cutoff" || k === "threshold" || k === "baseline_cutoff");
      if (exactCutoff !== undefined) {
        const [targetCutoffKey, targetCutoffVal] = exactCutoff;
        matchedTargetCutoffKey = targetCutoffKey;
        if (!numbersNearlyEqual(expectedCutoff, targetCutoffVal)) {
          addMismatch(`${cutoffLabel} ${expectedCutoff} != target ${targetCutoffKey} ${targetCutoffVal}`);
        }
        if (
          isCutoffSweep &&
          checkBaselineCutoff === undefined &&
          checkCutoffs !== undefined &&
          !checkCutoffs.some((v) => numbersNearlyEqual(v, targetCutoffVal))
        ) {
          addMismatch(`cutoffs do not include target ${targetCutoffKey} ${targetCutoffVal}`);
        }
      } else if (!candidates.some(([, v]) => numbersNearlyEqual(expectedCutoff, v))) {
        addMismatch(
          `${cutoffLabel} ${expectedCutoff} != target (${candidates.map(([k, v]) => `${k}=${v}`).join(", ")})`,
        );
      } else {
        addMismatch(`Target check has no structured design to verify ${unverifiableLabel}`);
      }
    }
  }

  if (targetParamsOnDisk !== undefined) {
    const targetInput = readFirstTrimmedStringParam(targetParamsOnDisk, ["input_csv", "input_file"]);
    if (
      checkInput !== undefined &&
      targetInput !== undefined &&
      normalizeSourceRelPath(checkInput.value) !== normalizeSourceRelPath(targetInput.value)
    ) {
      addMismatch(`${checkInput.key} "${checkInput.value}" != target "${targetInput.value}"`);
    }

    const semanticComparisons: ReadonlyArray<readonly [readonly string[], readonly string[]]> = [
      [["value_column", "outcome_column"], ["value_column", "outcome_column"]],
      [["condition_column"], ["condition_column"]],
      [["threshold_column"], ["threshold_column"]],
      [["unit_column", "id_column"], ["unit_column", "id_column"]],
      [["group_column", "stratum_column"], ["group_column", "stratum_column"]],
      [["subgroup_column"], ["subgroup_column"]],
      [["omit_group_column"], ["omit_group_column"]],
      [["visit_column"], ["visit_column"]],
      [["block_column"], ["block_column"]],
      [["pair_column"], ["pair_column"]],
      [["estimand"], ["estimand"]],
      [["claim_assertion", "claimAssertion"], ["claim_assertion", "claimAssertion"]],
      [["low_operator"], ["low_operator"]],
    ];

    for (const [checkKeys, targetKeys] of semanticComparisons) {
      const checkMatch = readFirstTrimmedStringParam(checkParams, checkKeys);
      const targetMatch = readFirstTrimmedStringParam(targetParamsOnDisk, targetKeys);
      if (checkMatch !== undefined && targetMatch !== undefined && checkMatch.value !== targetMatch.value) {
        addMismatch(`${checkMatch.key} "${checkMatch.value}" != target ${targetMatch.key} "${targetMatch.value}"`);
      }
    }

    if (targetActiveMatch !== undefined) {
      for (const active of checkActiveEntries) {
        if (active.value !== targetActiveMatch.value) {
          addMismatch(`${active.key} "${active.value}" != target ${targetActiveMatch.key} "${targetActiveMatch.value}"`);
        }
      }
    }
    if (targetBaselineMatch !== undefined) {
      for (const baseline of checkBaselineEntries) {
        if (baseline.value !== targetBaselineMatch.value) {
          addMismatch(
            `${baseline.key} "${baseline.value}" != target ${targetBaselineMatch.key} "${targetBaselineMatch.value}"`,
          );
        }
      }
    }
    if (checkControlLabel !== undefined && targetControlMatch !== undefined && checkControlLabel !== targetControlMatch.value) {
      addMismatch(`control_label "${checkControlLabel}" != target ${targetControlMatch.key} "${targetControlMatch.value}"`);
    }
  }

  if (
    targetUnitCol !== undefined &&
    checkUnitCol === undefined &&
    (Object.hasOwn(checkParams, "unit_column") || previousUnitCol !== undefined)
  ) {
    addMismatch(`Stress test cleared or omitted required unit_column "${targetUnitCol.value}"`);
  }
  if (isLabelPermutation && targetBlockCol !== undefined && checkBlockCol === undefined) {
    addMismatch(`missing block_column matching target "${targetBlockCol}"`);
  }
  if (isLabelPermutation && targetClaimAssertion !== undefined && checkClaimAssertion === undefined) {
    addMismatch(`missing claim_assertion matching target "${targetClaimAssertion.value}"`);
  }
  if (
    targetEstimand !== undefined &&
    (targetEstimand === "adjusted" || targetEstimand === "equivalence" || targetEstimand === "non-parametric") &&
    checkEstimand === undefined &&
    (isLabelPermutation || Object.hasOwn(checkParams, "estimand"))
  ) {
    addMismatch(`Stress test omitted or changed required estimand "${targetEstimand}"`);
  }
  if (isDuplicateRows && targetVisitCol !== undefined && checkVisitCol === undefined) {
    addMismatch(`missing visit_column matching target "${targetVisitCol}"`);
  }

  if (checkControlLabel !== undefined && targetControlMatch === undefined) {
    addMismatch("Target check has no structured design to verify control_label");
  }
  if (checkClaimAssertion !== undefined && targetClaimAssertion === undefined) {
    addMismatch(`Target check has no structured design to verify ${checkClaimAssertion.key}`);
  }
  if (checkEstimand !== undefined && targetEstimand === undefined) {
    addMismatch("Target check has no structured design to verify estimand");
  }
  if (checkBlockCol !== undefined && targetBlockCol === undefined) {
    addMismatch("Target check has no structured design to verify block_column");
  }
  if (checkVisitCol !== undefined && targetVisitCol === undefined) {
    addMismatch("Target check has no structured design to verify visit_column");
  }
  if (checkPairCol !== undefined && targetPairCol === undefined) {
    addMismatch("Target check has no structured design to verify pair_column");
  }
  if (checkSubgroupCol !== undefined && targetSubgroupCol === undefined) {
    addMismatch("Target check has no structured design to verify subgroup_column");
  }
  if (checkOmitGroupCol !== undefined && targetOmitGroupCol === undefined) {
    addMismatch("Target check has no structured design to verify omit_group_column");
  }
  if (checkActiveEntries.length > 0 && targetActiveMatch === undefined) {
    addMismatch(`Target check has no structured design to verify ${checkActiveEntries[0]!.key}`);
  }
  if (checkBaselineEntries.length > 0 && targetBaselineMatch === undefined) {
    addMismatch(`Target check has no structured design to verify ${checkBaselineEntries[0]!.key}`);
  }

  const hasStructuralCheckParams =
    checkInput !== undefined ||
    checkValueCol !== undefined ||
    checkOutcomeCol !== undefined ||
    checkUnitCol !== undefined ||
    checkIdCol !== undefined ||
    checkConditionCol !== undefined ||
    checkThresholdCol !== undefined ||
    checkLowOp !== undefined ||
    checkVisitCol !== undefined ||
    checkBlockCol !== undefined ||
    checkPairCol !== undefined ||
    checkGroupCol !== undefined ||
    checkStratumCol !== undefined ||
    checkSubgroupCol !== undefined ||
    checkOmitGroupCol !== undefined ||
    checkEstimand !== undefined ||
    checkClaimAssertion !== undefined ||
    checkControlLabel !== undefined ||
    checkActiveEntries.length > 0 ||
    checkBaselineEntries.length > 0 ||
    isCutoffSweep ||
    checkCutoff !== undefined;
  if (hasStructuralCheckParams && targetParamsOnDisk !== undefined) {
    const unknownTargetKeys = Object.keys(targetParamsOnDisk).filter(
      (key) => !KNOWN_TARGET_PARAM_KEYS.has(key) && key !== matchedTargetCutoffKey,
    );
    if (unknownTargetKeys.length > 0) {
      addMismatch(
        `Target check has no structured design and has unverifiable target parameter(s): ${unknownTargetKeys.join(", ")}`,
      );
    }
  }

  return mismatches;
}

function resolveUpdatedDesignAfterParamChange(
  design: Check["design"],
  mergedParams: Readonly<Record<string, unknown>>,
  changedKeys: readonly string[],
): Check["design"] {
  if (design === undefined || changedKeys.length === 0) {
    return design;
  }

  let nextDesign: CheckDesign = {
    ...design,
    comparison: { ...design.comparison },
  };

  for (const key of changedKeys) {
    if (nextDesign.comparison.kind === "threshold") {
      const cutoffParamKey = nextDesign.comparison.cutoff_param ?? "cutoff";
      if (key === cutoffParamKey) {
        const nextCutoff = readFiniteNumberParam(mergedParams, cutoffParamKey);
        if (nextCutoff === undefined) {
          return undefined;
        }
        nextDesign = {
          ...nextDesign,
          comparison: {
            ...nextDesign.comparison,
            cutoff: nextCutoff,
          },
        };
        continue;
      }
      if (key === "low_operator") {
        const nextLowOp = readTrimmedStringParam(mergedParams, "low_operator");
        if (nextLowOp !== "lt" && nextLowOp !== "le") {
          return undefined;
        }
        nextDesign = {
          ...nextDesign,
          low_operator: nextLowOp,
        };
        continue;
      }
    }

    if (NON_STRUCTURAL_DESIGN_PRESERVING_KEYS.has(key)) {
      continue;
    }

    return undefined;
  }

  return nextDesign;
}

function markDependentStressTestsStale(
  project: DraftProject,
  targetCheckId: string,
  updatedTargetCheck: Check,
): Record<string, Check> {
  const newTargetRunHash = computeTargetCheckRunHash(updatedTargetCheck);
  const coLinkedCheckIds = new Set<string>();
  for (const claim of project.claims) {
    if (!claim.evidence.some((link) => link.checkId === targetCheckId)) continue;
    for (const link of claim.evidence) {
      if (link.checkId !== targetCheckId) {
        coLinkedCheckIds.add(link.checkId);
      }
    }
  }

  const nextChecks: Record<string, Check> = {
    ...project.checks,
    [targetCheckId]: updatedTargetCheck,
  };
  for (const [otherId, otherCheck] of Object.entries(project.checks)) {
    if (otherId === targetCheckId || isCorruptCheckPlaceholder(otherCheck) || otherCheck.verdict === "stale") {
      continue;
    }
    const targetsModifiedCheck =
      otherCheck.targetCheckId === targetCheckId && otherCheck.targetCheckRunHash !== newTargetRunHash;
    const linkedCutoffSweep = coLinkedCheckIds.has(otherId) && isCutoffSweepCheck(otherCheck);
    if (targetsModifiedCheck || linkedCutoffSweep) {
      nextChecks[otherId] = {
        ...otherCheck,
        verdict: "stale",
      };
    }
  }
  return nextChecks;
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
    const restoreErrors: string[] = [];
    if (movedExisting && !published) {
      try {
        await rename(backupDir, outFull);
      } catch (restoreErr) {
        restoreErrors.push(
          `restore previous out/ from "${backupDir}": ${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`,
        );
      }
    }
    if (!published) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
    if (restoreErrors.length > 0) {
      const origMsg = err instanceof Error ? err.message : String(err);
      throw new Error(`${origMsg}; additionally, rollback failed: ${restoreErrors.join("; ")}`, {
        cause: err,
      });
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

function resolveConfirmedSampleIdColumns(
  verifiedEntries: ReadonlyArray<{ relPath: string; absPath: string; isTabular: boolean }>,
  inputHashes: Readonly<Record<string, string>>,
  sourceSamplingRecords?: Readonly<Record<string, SourceSamplingRecord>>,
): Record<string, string> {
  if (sourceSamplingRecords === undefined) return {};
  const allRecords = Object.values(sourceSamplingRecords);
  const result: Record<string, string> = {};
  for (const entry of verifiedEntries) {
    if (!entry.isTabular) continue;
    const expectedHash = inputHashes[entry.relPath]?.trim().toLowerCase();
    if (!expectedHash) continue;
    const direct = Object.hasOwn(sourceSamplingRecords, entry.relPath)
      ? sourceSamplingRecords[entry.relPath]
      : undefined;
    const rec =
      direct !== undefined &&
      direct.confirmedBy === "scientist" &&
      direct.sourceHash.trim().toLowerCase() === expectedHash
        ? direct
        : allRecords.find(
            (candidate) =>
              candidate.confirmedBy === "scientist" &&
              candidate.sourceFile === entry.relPath &&
              candidate.sourceHash.trim().toLowerCase() === expectedHash,
          );
    const confirmedCol = typeof rec?.sampleIdColumn === "string" ? rec.sampleIdColumn.trim() : "";
    if (confirmedCol.length > 0) {
      result[entry.relPath] = confirmedCol;
    }
  }
  return result;
}

async function refreshDataUnitOnInputChange(
  check: Check,
  verifiedInputs: ReadonlyMap<string, string>,
  inputHashes: Readonly<Record<string, string>>,
  inputFileKinds: Readonly<Record<string, InputFileKind>>,
  sortedUniqueInputHashes: string[],
  sourceSamplingRecords?: Readonly<Record<string, SourceSamplingRecord>>,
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
    isTabular: inputFileKinds[relPath] === "tabular",
  }));
  const tabularEntries = verifiedEntries.filter((entry) => entry.isTabular);
  const hasTabularInputs = tabularEntries.length > 0;
  const missingTabularFingerprints =
    hasTabularInputs &&
    Object.keys(check.dataUnit.rowFingerprintCounts).length === 0 &&
    check.dataUnit.rowFingerprintsTruncated !== true;

  const sampleIdColumnByInput = resolveConfirmedSampleIdColumns(
    verifiedEntries,
    inputHashes,
    sourceSamplingRecords,
  );
  const confirmedEntries = Object.entries(sampleIdColumnByInput);
  const sampleIdColumnNeedsRefresh = confirmedEntries.some(([relPath, confirmedCol]) => {
    const recordedByInput =
      check.dataUnit.unitColumnByInput !== undefined && Object.hasOwn(check.dataUnit.unitColumnByInput, relPath)
        ? check.dataUnit.unitColumnByInput[relPath]?.trim()
        : undefined;
    if (recordedByInput !== confirmedCol) {
      return true;
    }
    return check.dataUnit.unitIds.length === 0;
  });

  if (
    !dataUnitHashesChanged &&
    !lastRunHashesChanged &&
    !isCorruptFingerprintSideFile(check) &&
    !missingTabularFingerprints &&
    !sampleIdColumnNeedsRefresh
  ) {
    return {
      ...check.dataUnit,
      inputHashes: sortedUniqueInputHashes,
    };
  }

  if (verifiedEntries.length > 0 && hasTabularInputs) {
    const hasSampleIdColumnByInput = confirmedEntries.length > 0;
    const allTabularConfirmed = tabularEntries.every((entry) =>
      Object.hasOwn(sampleIdColumnByInput, entry.relPath),
    );
    try {
      return await extractMultiFileTabularDataUnit(verifiedEntries, {
        ...(!allTabularConfirmed && check.dataUnit.unitColumn !== undefined
          ? { unitColumn: check.dataUnit.unitColumn }
          : {}),
        ...(hasSampleIdColumnByInput ? { sampleIdColumnByInput } : {}),
        ...(check.dataUnit.unitKind !== undefined ? { unitKind: check.dataUnit.unitKind } : {}),
        ...(check.dataUnit.studyId !== undefined ? { studyId: check.dataUnit.studyId } : {}),
        cohortIds: check.dataUnit.cohortIds,
        derivedFromHashes: check.dataUnit.derivedFromHashes,
      });
    } catch {
      // Fall through to clearing stale provenance with rowFingerprintsTruncated: true below.
    }
  }

  const {
    unitKind: _dropKind,
    unitColumn: _dropCol,
    unitColumnByInput: _dropColByInput,
    ...restDataUnit
  } = check.dataUnit;
  return {
    ...restDataUnit,
    unitIds: [],
    inputHashes: sortedUniqueInputHashes,
    rowFingerprintCounts: {},
    ...(hasTabularInputs ? { rowFingerprintsTruncated: true } : {}),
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

  const verifiedInputs = await resolveDeclaredInputs(projectDir, safeCheckId, check.declaredInputs);

  const paramsText = `${JSON.stringify(files.params, null, 2)}\n`;
  const scriptHash = sha256Text(files.script);
  const paramsHash = sha256Text(paramsText);
  const [inputHashEntries, inputFileKinds] = await Promise.all([
    Promise.all(
      Array.from(verifiedInputs.entries()).map(
        async ([safeInput, sourceFull]): Promise<[string, string]> => [safeInput, await sha256File(sourceFull)],
      ),
    ),
    classifyStagedInputFiles(verifiedInputs),
  ]);
  const inputHashes: Record<string, string> = Object.fromEntries(inputHashEntries);
  const hasInputFileKinds = Object.keys(inputFileKinds).length > 0;
  const sortedUniqueInputHashes = Array.from(new Set(Object.values(inputHashes))).sort();
  const stagedSourceSamplingRecords =
    options?.sourceSamplingRecords ?? (await readProject(projectDir).catch(() => undefined))?.sourceSamplingRecords;
  const refreshedDataUnit = await refreshDataUnitOnInputChange(
    check,
    verifiedInputs,
    inputHashes,
    inputFileKinds,
    sortedUniqueInputHashes,
    stagedSourceSamplingRecords,
  );

  const checkRunsRoot = await ensureCheckRunsRoot();
  const tempWorkspace = await mkdtemp(path.join(checkRunsRoot, `deep-dive-check-${safeCheckId}-`));
  try {
    const { effectiveTimeoutMs: runTimeoutBeforeDetect } = resolveEffectiveTimeout(timeoutMs, options);
    const minimalEnv = buildMinimalEnv(tempWorkspace, pythonCommand);
    const tempSourcesDir = path.join(tempWorkspace, SOURCES_DIR);
    const tempOutDir = path.join(tempWorkspace, DEFAULT_OUT_DIR);

    const stageTempWorkspace = async (): Promise<void> => {
      const [, , , plotStylePath] = await Promise.all([
        mkdir(tempSourcesDir, { recursive: true }),
        mkdir(tempOutDir, { recursive: true }),
        prepareMplConfigDir(tempWorkspace, options?.mplCacheDir),
        resolvePlotStylePath(),
      ]);
      await Promise.all([
        ...Array.from(verifiedInputs.entries()).map(async ([safeInput, sourceFull]) => {
          const destInput = path.join(tempSourcesDir, ...safeInput.split("/"));
          await mkdir(path.dirname(destInput), { recursive: true });
          await copyFileCow(sourceFull, destInput);
        }),
        writeFile(path.join(tempWorkspace, DEFAULT_SCRIPT_FILE), files.script, "utf8"),
        writeFile(path.join(tempWorkspace, DEFAULT_PARAMS_FILE), paramsText, "utf8"),
        ...(plotStylePath !== undefined
          ? [copyFileCow(plotStylePath, path.join(tempWorkspace, PLOT_STYLE_FILE))]
          : []),
      ]);
    };

    const [detectResult, stageResult] = await Promise.allSettled([
      detectPythonVersionInIsolatedWorkspace(
        checkRunsRoot,
        pythonCommand,
        runTimeoutBeforeDetect,
        options?.commandWrapper,
        options?.signal,
      ),
      stageTempWorkspace(),
    ]);
    if (detectResult.status === "rejected") {
      throw detectResult.reason;
    }
    if (stageResult.status === "rejected") {
      throw stageResult.reason;
    }
    const pythonVersion = detectResult.value;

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
        ...(hasInputFileKinds ? { inputFileKinds } : {}),
        resultHash: "",
        ...(envLockHash !== undefined ? { envLockHash } : {}),
        ...(resolvedPackages !== undefined ? { resolvedPackages } : {}),
        exitCode: execResult.exitCode !== 0 ? execResult.exitCode : 1,
        durationMs,
        ranAt,
        ...(stdoutTail.length > 0 ? { stdoutTail } : {}),
        ...(stderrTail.length > 0 ? { stderrTail } : {}),
      };

      const { result: _clearedResult, sourceRemovedFiles: _clearedSourceRemovedFiles, ...checkWithoutResult } = check;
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
      ...(hasInputFileKinds ? { inputFileKinds } : {}),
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

    const { sourceRemovedFiles: _clearedSourceRemovedFiles, ...checkWithoutRemovedSources } = check;
    const updatedCheck: Check = {
      ...checkWithoutRemovedSources,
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

interface StagedParamsRerun {
  paramsObject: Record<string, unknown>;
  paramsText: string;
  previousParamsObject: Record<string, unknown>;
  previousParamsText: string;
  previousParamsHash: string;
  changedKeys: string[];
}

interface RunDataCheckInternalHooks {
  onOutPublished?: () => void;
  onCommitted?: () => void;
  skipDraftRegeneration?: boolean;
  preservePreviousOnFailure?: boolean;
  stagedParams?: StagedParamsRerun;
}

async function runDataCheckInternal(
  projectDir: string,
  checkId: string,
  options?: RunDataCheckOptions,
  hooks?: RunDataCheckInternalHooks,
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
  const verifiedInputs = await resolveDeclaredInputs(projectDir, safeCheckId, check.declaredInputs);

  const stagedParams = hooks?.stagedParams;
  const [scriptHash, paramsHash, inputHashEntries, inputFileKinds] = await Promise.all([
    sha256File(scriptFull),
    stagedParams !== undefined ? Promise.resolve(sha256Text(stagedParams.paramsText)) : sha256File(paramsFull),
    Promise.all(
      Array.from(verifiedInputs.entries()).map(
        async ([safeInput, sourceFull]): Promise<[string, string]> => [safeInput, await sha256File(sourceFull)],
      ),
    ),
    classifyStagedInputFiles(verifiedInputs),
  ]);
  const expectedOnDiskParamsHash = stagedParams !== undefined ? stagedParams.previousParamsHash : paramsHash;
  const inputHashes: Record<string, string> = Object.fromEntries(inputHashEntries);
  const hasInputFileKinds = Object.keys(inputFileKinds).length > 0;
  const sortedUniqueInputHashes = Array.from(new Set(Object.values(inputHashes))).sort();
  const refreshedDataUnit = await refreshDataUnitOnInputChange(
    check,
    verifiedInputs,
    inputHashes,
    inputFileKinds,
    sortedUniqueInputHashes,
    options?.sourceSamplingRecords ?? project.sourceSamplingRecords,
  );

  const checkRunsRoot = await ensureCheckRunsRoot();
  const tempWorkspace = await mkdtemp(path.join(checkRunsRoot, `deep-dive-check-${safeCheckId}-`));
  try {
    const { effectiveTimeoutMs: detectTimeout } = resolveEffectiveTimeout(timeoutMs, options);
    const minimalEnv = buildMinimalEnv(tempWorkspace, pythonCommand);
    const tempSourcesDir = path.join(tempWorkspace, SOURCES_DIR);
    const tempOutDir = path.join(tempWorkspace, DEFAULT_OUT_DIR);

    const stageTempWorkspace = async (): Promise<void> => {
      const [, , , plotStylePath] = await Promise.all([
        mkdir(tempSourcesDir, { recursive: true }),
        mkdir(tempOutDir, { recursive: true }),
        prepareMplConfigDir(tempWorkspace, options?.mplCacheDir),
        resolvePlotStylePath(),
      ]);
      // Copy ONLY declared inputs, script.py, and params.json; undeclared project files are absent.
      await Promise.all([
        ...Array.from(verifiedInputs.entries()).map(async ([safeInput, sourceFull]) => {
          const destInput = path.join(tempSourcesDir, ...safeInput.split("/"));
          await mkdir(path.dirname(destInput), { recursive: true });
          await copyFileCow(sourceFull, destInput);
        }),
        copyFileCow(scriptFull, path.join(tempWorkspace, DEFAULT_SCRIPT_FILE)),
        stagedParams !== undefined
          ? writeFile(path.join(tempWorkspace, DEFAULT_PARAMS_FILE), stagedParams.paramsText, "utf8")
          : copyFileCow(paramsFull, path.join(tempWorkspace, DEFAULT_PARAMS_FILE)),
        ...(plotStylePath !== undefined
          ? [copyFileCow(plotStylePath, path.join(tempWorkspace, PLOT_STYLE_FILE))]
          : []),
      ]);
    };

    const [detectResult, stageResult] = await Promise.allSettled([
      detectPythonVersionInIsolatedWorkspace(
        checkRunsRoot,
        pythonCommand,
        detectTimeout,
        options?.commandWrapper,
        options?.signal,
      ),
      stageTempWorkspace(),
    ]);
    if (detectResult.status === "rejected") {
      throw detectResult.reason;
    }
    if (stageResult.status === "rejected") {
      throw stageResult.reason;
    }
    const pythonVersion = detectResult.value;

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

    const persistProject = options?.writeProjectFn ?? writeProject;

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

      // Lock-time verification: script.py, params.json, and all declared inputs must match execution-time hashes.
      const [currentScriptHash, currentParamsHash] = await Promise.all([
        sha256File(scriptFull).catch(() => undefined),
        sha256File(paramsFull).catch(() => undefined),
      ]);
      if (currentScriptHash !== scriptHash) {
        throw new Error(`Check "${safeCheckId}" script.py changed during execution; aborting stale publication`);
      }
      if (currentParamsHash !== expectedOnDiskParamsHash) {
        throw new Error(`Check "${safeCheckId}" params.json changed during execution; aborting stale publication`);
      }
      const latestDeclaredSet = new Set(
        latestCheck.declaredInputs.map((inp) =>
          assertSafeRelativePath(inp, `check("${safeCheckId}").declaredInputs entry`),
        ),
      );
      if (
        latestDeclaredSet.size !== verifiedInputs.size ||
        Array.from(verifiedInputs.keys()).some((k) => !latestDeclaredSet.has(k))
      ) {
        throw new Error(`Check "${safeCheckId}" declaredInputs changed during execution; aborting stale publication`);
      }
      const lockInputResults = await Promise.all(
        Object.entries(inputHashes).map(async ([safeInput, expectedHash]) => {
          const currentInputHash = await resolveSafeSourceFile(
            projectDir,
            safeInput,
            `check("${safeCheckId}").declaredInput("${safeInput}")`,
          )
            .then((resolvedPath) => sha256File(resolvedPath))
            .catch(() => undefined);
          return { safeInput, matches: currentInputHash === expectedHash };
        }),
      );
      const changedInput = lockInputResults.find((item) => !item.matches);
      if (changedInput !== undefined) {
        throw new Error(
          `Check "${safeCheckId}" input "${changedInput.safeInput}" changed during execution; aborting stale publication`,
        );
      }

      if (
        execResult.timedOut &&
        (hooks?.preservePreviousOnFailure === true ||
          (latestCheck.verdict !== "failed" && latestCheck.result !== undefined))
      ) {
        throw new CheckTimeoutError(
          `Check "${safeCheckId}" timed out after ${Math.round(execTimeoutMs)} ms; previous verified results were preserved`,
          { checkId: safeCheckId, timeoutMs: Math.round(execTimeoutMs) },
        );
      }

      const hasPreviousVerifiedResult = latestCheck.verdict !== "failed" && latestCheck.result !== undefined;
      if (hooks?.preservePreviousOnFailure === true && (failureReason !== undefined || !validatedResult)) {
        const reason = failureReason ?? "Execution failed";
        const stderrTail = trimTail(execResult.stderr);
        const stdoutTail = trimTail(execResult.stdout);
        const detail = stderrTail.length > 0 ? `: ${stderrTail}` : "";
        throw new CheckRerunFailedError(
          hasPreviousVerifiedResult
            ? `Parameter rerun failed for check "${safeCheckId}" (${reason}); previous verified results and parameters were preserved${detail}`
            : `Parameter rerun failed for check "${safeCheckId}" (${reason}); previous state and parameters were preserved${detail}`,
          {
            checkId: safeCheckId,
            reason,
            exitCode: execResult.exitCode ?? 1,
            stderrTail,
            stdoutTail,
          },
        );
      }

      let updatedCheck!: Check;
      let updatedProject!: DraftProject;
      let outSwap: StagedOutDirSwap | undefined;
      let wroteNewParams = false;
      const writtenEnvDests: Array<{
        relPath: string;
        projectRelPath: string;
        fullPath: string;
        previousBytes?: Buffer;
        bytes: Buffer;
      }> = [];

      const rollbackStagedDiskState = async (): Promise<string[]> => {
        const rollbackErrors: string[] = [];
        if (outSwap !== undefined) {
          try {
            await outSwap.rollback();
          } catch (err) {
            rollbackErrors.push(`restore out/: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        if (wroteNewParams && stagedParams !== undefined) {
          try {
            await writeTextAtomic(paramsFull, stagedParams.previousParamsText);
          } catch (err) {
            rollbackErrors.push(`restore params.json: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        for (const entry of [...writtenEnvDests].reverse()) {
          try {
            if (entry.previousBytes !== undefined) {
              await writeProjectFileNoSymlinkAtomic(
                projectDir,
                entry.projectRelPath,
                entry.previousBytes,
                `check("${safeCheckId}").${entry.relPath}`,
              );
            } else {
              await rm(entry.fullPath, { force: true });
            }
          } catch (err) {
            rollbackErrors.push(`restore ${entry.relPath}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        return rollbackErrors;
      };

      const filesToPublish: Array<{ relPath: string; sourcePath: string }> = [];
      const validatedEnvDests: typeof writtenEnvDests = [];
      if (failureReason === undefined && validatedResult !== undefined) {
        filesToPublish.push({ relPath: RESULT_FILE, sourcePath: validatedResult.resultFullPath });
        if (validatedResult.payload.figurePath !== undefined && validatedResult.figureFullPath !== undefined) {
          filesToPublish.push({
            relPath: validatedResult.payload.figurePath,
            sourcePath: validatedResult.figureFullPath,
          });
        }
        // Validate every snapshot destination (no symlinks, no directories) and back up any prior
        // contents BEFORE modifying out/, params.json, or any snapshot file so failure leaves disk untouched.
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
      }

      try {
        if (failureReason !== undefined || !validatedResult) {
          // Clear out/ so stale result.json from a previous run can never be mistaken for fresh output.
          outSwap = await replaceOutDirWithRollback(outFull, [], () => {
            hooks?.onOutPublished?.();
          });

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
            ...(hasInputFileKinds ? { inputFileKinds } : {}),
            resultHash: "",
            ...(envLockHash !== undefined ? { envLockHash } : {}),
            ...(resolvedPackages !== undefined ? { resolvedPackages } : {}),
            ...(preservedResolvedLockHash !== undefined ? { resolvedLockHash: preservedResolvedLockHash } : {}),
            ...(preservedCondaEnvHash !== undefined ? { condaEnvHash: preservedCondaEnvHash } : {}),
            exitCode: execResult.exitCode !== 0 ? execResult.exitCode : 1,
            durationMs,
            ranAt,
            ...(stdoutTail.length > 0 ? { stdoutTail } : {}),
            ...(stderrTail.length > 0 ? { stderrTail } : {}),
          };

          const {
            result: _clearedResult,
            sourceRemovedFiles: _clearedSourceRemovedFiles,
            ...checkWithoutResult
          } = latestCheck;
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
          for (const entry of validatedEnvDests) {
            await writeProjectFileNoSymlinkAtomic(
              projectDir,
              entry.projectRelPath,
              entry.bytes,
              `check("${safeCheckId}").${entry.relPath}`,
            );
            writtenEnvDests.push(entry);
          }
          outSwap = await replaceOutDirWithRollback(outFull, filesToPublish, () => {
            hooks?.onOutPublished?.();
          });
          if (stagedParams !== undefined && stagedParams.paramsText !== stagedParams.previousParamsText) {
            await writeTextAtomic(paramsFull, stagedParams.paramsText);
            wroteNewParams = true;
          }

          const publishedResultPath = path.join(outFull, RESULT_FILE);
          const resultHash = await sha256File(publishedResultPath);
          const effectiveParams =
            stagedParams !== undefined
              ? stagedParams.paramsObject
              : await readCheckParams(projectDir, safeCheckId).catch(() => undefined);
          const explicitTargetCheck =
            latestCheck.targetCheckId !== undefined
              ? Object.hasOwn(latestProject.checks, latestCheck.targetCheckId)
                ? latestProject.checks[latestCheck.targetCheckId]
                : undefined
              : undefined;
          const auditTargetCheck =
            latestCheck.targetCheckId !== undefined
              ? explicitTargetCheck
              : isCutoffSweepCheck(latestCheck)
                ? findCoLinkedThresholdTarget(latestProject, safeCheckId)
                : undefined;
          const auditTargetParams =
            auditTargetCheck !== undefined && auditTargetCheck.kind === "data"
              ? await readCheckParams(projectDir, auditTargetCheck.id).catch(() => undefined)
              : undefined;
          const candidateMeasuredFileHashes =
            latestCheck.targetCheckId !== undefined || auditTargetCheck !== undefined
              ? extractVerifiedMeasuredFileHashes({
                  ...latestCheck,
                  lastRun: {
                    command: wrapped.command,
                    args: wrapped.args,
                    pythonVersion,
                    scriptHash,
                    paramsHash,
                    inputHashes,
                    ...(hasInputFileKinds ? { inputFileKinds } : {}),
                    resultHash,
                    exitCode: 0,
                    durationMs,
                    ranAt,
                  },
                })
              : undefined;
          const targetDesignMismatches =
            latestCheck.targetCheckId !== undefined || auditTargetCheck !== undefined
              ? findTargetDesignMismatches(effectiveParams, auditTargetCheck, auditTargetParams, {
                  isCutoffSweep: isCutoffSweepCheck(latestCheck),
                  ...(stagedParams !== undefined ? { previousCheckParams: stagedParams.previousParamsObject } : {}),
                  ...(latestCheck.builtInBreakItKind !== undefined
                    ? { builtInBreakItKind: latestCheck.builtInBreakItKind }
                    : {}),
                  ...(candidateMeasuredFileHashes !== undefined
                    ? { checkMeasuredFileHashes: candidateMeasuredFileHashes }
                    : {}),
                })
              : [];
          const targetDesignMismatchWarning =
            targetDesignMismatches.length > 0
              ? `Target check "${latestCheck.targetCheckId ?? auditTargetCheck?.id ?? "unknown"}" design/parameters changed (${targetDesignMismatches.join("; ")}); check remains stale until updated or replanned against the current design.`
              : undefined;

          const finalStdoutTail = trimTail(
            [
              stdoutTail,
              validatedResult.droppedDetailsWarning !== undefined
                ? `Warning: ${validatedResult.droppedDetailsWarning}`
                : "",
              targetDesignMismatchWarning !== undefined ? `Warning: ${targetDesignMismatchWarning}` : "",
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
            ...(hasInputFileKinds ? { inputFileKinds } : {}),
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

          // If params.json was edited directly on disk since lastRun, conservatively invalidate
          // cached design because unknown structural keys may have changed outside paramsPatch.
          const externalOnDiskParamsEdited =
            latestCheck.lastRun !== undefined &&
            (stagedParams !== undefined
              ? stagedParams.previousParamsHash !== latestCheck.lastRun.paramsHash
              : paramsHash !== latestCheck.lastRun.paramsHash);
          const paramsChangedForDesign =
            stagedParams !== undefined &&
            (paramsHash !== stagedParams.previousParamsHash || stagedParams.changedKeys.length > 0);
          const nextDesign = externalOnDiskParamsEdited
            ? undefined
            : paramsChangedForDesign
              ? resolveUpdatedDesignAfterParamChange(latestCheck.design, stagedParams.paramsObject, stagedParams.changedKeys)
              : latestCheck.design;
          const {
            design: _prevDesign,
            sourceRemovedFiles: _clearedSourceRemovedFiles,
            ...latestCheckWithoutDesign
          } = latestCheck;
          const refreshedTargetCheckRunHash =
            latestCheck.targetCheckId !== undefined && targetDesignMismatches.length === 0
              ? computeTargetCheckRunHash(explicitTargetCheck)
              : undefined;
          const nextTargetCheckRunHash =
            targetDesignMismatches.length > 0
              ? latestCheck.targetCheckRunHash
              : refreshedTargetCheckRunHash ?? latestCheck.targetCheckRunHash;

          updatedCheck = {
            ...latestCheckWithoutDesign,
            ...(nextDesign !== undefined ? { design: nextDesign } : {}),
            ...(nextTargetCheckRunHash !== undefined ? { targetCheckRunHash: nextTargetCheckRunHash } : {}),
            verdict: targetDesignMismatches.length > 0 ? "stale" : validatedResult.payload.verdict,
            summary:
              targetDesignMismatchWarning !== undefined
                ? `${validatedResult.payload.summary} (Stale: ${targetDesignMismatchWarning})`
                : validatedResult.payload.summary,
            scriptPath: scriptRel,
            paramsPath: paramsRel,
            outDir: outRel,
            result: validatedResult.payload,
            dataUnit: refreshedDataUnit,
            lastRun,
          };
        }

        const paramsHashChanged =
          (stagedParams !== undefined && paramsHash !== stagedParams.previousParamsHash) ||
          (latestCheck.lastRun !== undefined && paramsHash !== latestCheck.lastRun.paramsHash);

        const updatedChecks =
          paramsHashChanged && updatedCheck.verdict !== "failed"
            ? markDependentStressTestsStale(latestProject, safeCheckId, updatedCheck)
            : {
                ...latestProject.checks,
                [safeCheckId]: updatedCheck,
              };

        updatedProject = {
          ...latestProject,
          checks: updatedChecks,
          updatedAt: ranAt,
        };

        await persistProject(projectDir, updatedProject);
      } catch (commitErr) {
        // Always roll back staged out/, params.json, and env snapshots whenever commit/persist fails
        // so no mixed disk state (new params/output with old project metadata) can survive.
        const rollbackErrors = await rollbackStagedDiskState();
        if (rollbackErrors.length > 0) {
          const origMsg = commitErr instanceof Error ? commitErr.message : String(commitErr);
          throw new Error(`${origMsg}; additionally, rollback failed: ${rollbackErrors.join("; ")}`, {
            cause: commitErr,
          });
        }
        throw commitErr;
      }

      if (outSwap !== undefined) {
        await outSwap.commit();
      }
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
    const [previousParamsText, previousParamsHash] = await Promise.all([
      readFile(paramsFull, "utf8"),
      sha256File(paramsFull),
    ]);
    const currentParams = await readCheckParams(projectDir, safeCheckId);
    const isBuiltInNegCtrl = isBuiltInNegativeControlCheck(targetCheck);
    const hasPatchMaxControlAbs =
      isBuiltInNegCtrl && Object.hasOwn(paramsPatch, "max_control_abs") && paramsPatch.max_control_abs !== undefined;
    const hasPatchMaxControlAbsEffect =
      isBuiltInNegCtrl &&
      Object.hasOwn(paramsPatch, "max_control_abs_effect") &&
      paramsPatch.max_control_abs_effect !== undefined;
    if (
      hasPatchMaxControlAbs &&
      hasPatchMaxControlAbsEffect &&
      JSON.stringify(paramsPatch.max_control_abs) !== JSON.stringify(paramsPatch.max_control_abs_effect)
    ) {
      throw new Error(
        'Parameters "max_control_abs_effect" and "max_control_abs" cannot specify conflicting values.',
      );
    }
    const mergedParams: Record<string, unknown> = {
      ...currentParams,
      ...paramsPatch,
    };
    if (hasPatchMaxControlAbs || hasPatchMaxControlAbsEffect) {
      const canonicalMaxControlAbs = hasPatchMaxControlAbsEffect
        ? paramsPatch.max_control_abs_effect
        : paramsPatch.max_control_abs;
      mergedParams.max_control_abs_effect = canonicalMaxControlAbs;
      delete mergedParams.max_control_abs;
    }
    const allParamKeys = Array.from(new Set([...Object.keys(currentParams), ...Object.keys(mergedParams)]));
    const changedKeys = allParamKeys.filter(
      (key) => JSON.stringify(currentParams[key]) !== JSON.stringify(mergedParams[key]),
    );
    const newParamsText =
      Object.keys(paramsPatch).length === 0 ? previousParamsText : `${JSON.stringify(mergedParams, null, 2)}\n`;

    const runResult = await runDataCheckInternal(projectDir, safeCheckId, options, {
      skipDraftRegeneration: true,
      preservePreviousOnFailure: true,
      stagedParams: {
        paramsObject: mergedParams,
        paramsText: newParamsText,
        previousParamsObject: currentParams,
        previousParamsText,
        previousParamsHash,
        changedKeys,
      },
    });

    // Regenerate derived DRAFT.md OUTSIDE the commit/rollback path as best-effort so a failed
    // DRAFT.md write can never roll back committed parameters or results.
    await withProjectLock(projectDir, () => regenerateDraftMarkdownBestEffort(projectDir, runResult.evaluated));

    const { check, evaluated: after } = runResult;
    const diff = computeBriefingDiff(before, after);

    return { before, after, diff, check };
  });
}
