// Managed, pinned Python environment builder for Deep Dive v2 data checks.
// Creates a read-only-compatible virtualenv under <pythonsFolder>/v2-env-<envLockHash>
// containing the locked scientific stack (numpy, pandas, scipy, matplotlib, scikit-learn,
// statsmodels, biopython) plus a pre-warmed Matplotlib font cache, and builds immutable
// cached custom environments under <pythonsFolder>/v2-custom-<customHash> on demand via
// host-side `uv` (PyPI) and `micromamba` (conda-forge + bioconda), with zero silent fallback
// to system Python.

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants, existsSync, realpathSync } from "node:fs";
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { findSystemCommand } from "../server/platform.ts";
import { buildSandboxedCommand, supportsFileCloning } from "../server/python-environment.ts";
import { createOsSandboxedCommandWrapper, type V2SandboxMode } from "./sandbox-runner.ts";
import { validateCheckEnvironmentSpec } from "./store.ts";
import type { CheckEnvironmentSpec } from "./types.ts";

export const V2_PYTHON_PACKAGES = [
  "numpy",
  "pandas",
  "scipy",
  "matplotlib",
  "scikit-learn",
  "statsmodels",
  "biopython",
] as const;
export const REQUIREMENTS_LOCK_FILE = "requirements.lock.txt";
export const MICROMAMBA_VERSION = "2.10.0";
export const PINNED_MICROMAMBA_DOWNLOADS = {
  "osx-arm64": {
    url: `https://conda.anaconda.org/conda-forge/osx-arm64/micromamba-${MICROMAMBA_VERSION}-1.tar.bz2`,
    sha256: "9288bb5412a65b1f71ee0651292750fe53c91bd49561707a5d4d164d6afdeb6f",
  },
  "osx-64": {
    url: `https://conda.anaconda.org/conda-forge/osx-64/micromamba-${MICROMAMBA_VERSION}-1.tar.bz2`,
    sha256: "535116f6c9ef426f43ca9500615954951fc6f0664f98d43f0d20bc02d6ee8acf",
  },
  "linux-64": {
    url: `https://conda.anaconda.org/conda-forge/linux-64/micromamba-${MICROMAMBA_VERSION}-1.tar.bz2`,
    sha256: "ac4e93e4e20c41525042e7c789efc6a3a615a954dfed52afebe83ddafe4199ad",
  },
  "linux-aarch64": {
    url: `https://conda.anaconda.org/conda-forge/linux-aarch64/micromamba-${MICROMAMBA_VERSION}-1.tar.bz2`,
    sha256: "e36cb66243374ea21d98a635e5ed697f270e0b0d4007972512bab2a10bad2174",
  },
} as const;
export type MicromambaSubdir = keyof typeof PINNED_MICROMAMBA_DOWNLOADS;

const READY_MARKER_FILE = ".ready";
const ENV_META_DIR_NAME = ".env-meta";
const BUILD_INPUTS_DIR_NAME = ".build-inputs";
const MPL_CACHE_DIR_NAME = "mpl-cache";
const MPL_FONTLIST_FILE_PATTERN = /^fontlist.*\.json$/i;
const INSTALLER_CACHE_DIR_NAME = ".installer-cache";
const TRUSTED_UV_CACHE_DIR_NAME = "trusted-uv";
const CUSTOM_CACHE_DIR_NAME = "custom";
const CUSTOM_TMP_DIR_NAME = "tmp";
const TOOLS_DIR_NAME = ".tools";
export const RESOLVED_REQUIREMENTS_LOCK_FILE = "resolved-requirements.lock.txt";
const PINNED_REQUIREMENTS_TEMP_FILE = "pinned-requirements.lock.txt";
export const CONDA_ENVIRONMENT_FILE = "conda-environment.yml";
export const V2_CHECK_RUNS_TEMP_SUBDIR =
  typeof process.getuid === "function" ? `deep-dive-v2-check-runs-${process.getuid()}` : "deep-dive-v2-check-runs";

/**
 * Creates and validates the per-user temporary root used for ephemeral check workspaces and
 * verified source copies. Denied for macOS custom installers via `CHECK_RUNS_DENY_*`.
 */
export async function ensureV2CheckRunsRoot(): Promise<string> {
  const checkRunsRoot = path.join(tmpdir(), V2_CHECK_RUNS_TEMP_SUBDIR);
  await mkdir(checkRunsRoot, { recursive: true, mode: 0o700 });
  const info = await lstat(checkRunsRoot);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`Security error: check runs root "${checkRunsRoot}" must be a regular directory`);
  }
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
    throw new Error(`Security error: check runs root "${checkRunsRoot}" is not owned by the current user`);
  }
  return checkRunsRoot;
}
const PINNED_REQUIREMENT_LINE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*==[A-Za-z0-9._+!-]+$/;
const HEX_16_PATTERN = /^[0-9a-f]{16}$/;
const MAX_UV_BUFFER_BYTES = 10 * 1024 * 1024;
const UV_VENV_TIMEOUT_MS = 120_000;
const UV_INSTALL_TIMEOUT_MS = 300_000;
const UV_CUSTOM_INSTALL_TIMEOUT_MS = 600_000;
const UV_FREEZE_TIMEOUT_MS = 60_000;
const MICROMAMBA_CREATE_TIMEOUT_MS = 600_000;
const MICROMAMBA_EXPORT_TIMEOUT_MS = 60_000;
const MICROMAMBA_DOWNLOAD_TIMEOUT_MS = 120_000;
const MPL_PREWARM_TIMEOUT_MS = 60_000;

const KEPT_ENV_PATTERN =
  /^(PATH|LANG|LC_.*|TERM|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|http_proxy|https_proxy|all_proxy|no_proxy|SSL_CERT_FILE|SSL_CERT_DIR|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE|NODE_EXTRA_CA_CERTS)$/;

export interface EnsureV2PythonEnvOptions {
  uvPath: string;
  pythonsFolder: string;
  /** Retained for API compatibility; never used as UV_CACHE_DIR or MAMBA_ROOT_PREFIX. */
  packageCacheFolder?: string;
  /** Installer-private cache directory (defaults to `<realPythonsFolder>/.installer-cache`). */
  installerCacheFolder?: string;
  /** Optional boards/projects folder explicitly denied from reads on macOS during custom installs. */
  boardsFolder?: string;
  /** Optional non-symlink pinned requirements file for exact pip-only custom environment reruns. */
  pinnedRequirementsPath?: string;
  /** Optional explicit path to a `micromamba` binary for conda/bioconda custom environments. */
  micromambaPath?: string;
  /** Sandbox mode for Matplotlib font-cache prewarm and custom installers (defaults to `"os"`). */
  sandboxMode?: V2SandboxMode;
  /** Optional extra PyPI / conda package requirements for a custom cached environment. */
  envSpec?: CheckEnvironmentSpec;
  basePythonPath: string;
  lockFilePath?: string;
  signal?: AbortSignal;
}

export interface V2PythonEnvInfo {
  pythonPath: string;
  envDir: string;
  envLockHash: string;
  mplCacheDir: string;
  resolvedPackages?: string[];
  resolvedLockPath?: string;
  condaEnvPath?: string;
}

interface InFlightTask<T> {
  promise: Promise<T>;
  controller: AbortController;
  waiters: number;
}

const inFlightBuilds = new Map<string, InFlightTask<V2PythonEnvInfo>>();
const inFlightMicromambaDownloads = new Map<string, InFlightTask<string>>();

/**
 * Single-source-of-truth description of the Deep Dive v2 Python runtime, default packages,
 * on-demand extra package support, hardware acceleration guidance, and runtime budgets.
 */
export function describeV2PythonRuntime(options?: { pythonPath?: string; platform?: NodeJS.Platform }): string {
  const platform = options?.platform ?? process.platform;
  const pythonNote =
    typeof options?.pythonPath === "string" && options.pythonPath.trim().length > 0
      ? ` (${options.pythonPath.trim()})`
      : "";
  const accelNote =
    platform === "darwin"
      ? "use `mps` on Apple Silicon when available (or `cuda` on CUDA hosts), falling back cleanly to `cpu`"
      : "use `cuda` when available (or `mps` on Apple Silicon), falling back cleanly to `cpu`";
  return [
    `Managed Python 3.12 runtime${pythonNote} with pre-installed packages: ${V2_PYTHON_PACKAGES.join(", ")}.`,
    "On-demand extra packages: declare `environment: { pipPackages?: [...], condaPackages?: [...], verifyTolerance?: ... }` on a check; the host installs and caches them automatically via `uv` (PyPI) and `micromamba` (`conda-forge` + `bioconda`) before offline sandboxed execution.",
    `Hardware acceleration: ${accelNote}.`,
    "Runtime budget: target <= 45 s for a first-pass check (300 s hard limit); keep CPU parallelism bounded (`n_jobs=1`).",
  ].join("\n");
}

export function hasExtraEnvPackages(envSpec?: CheckEnvironmentSpec): boolean {
  if (!envSpec) return false;
  const pipCount = Array.isArray(envSpec.pipPackages)
    ? envSpec.pipPackages.filter((spec) => typeof spec === "string" && spec.trim().length > 0).length
    : 0;
  const condaCount = Array.isArray(envSpec.condaPackages)
    ? envSpec.condaPackages.filter((spec) => typeof spec === "string" && spec.trim().length > 0).length
    : 0;
  return pipCount > 0 || condaCount > 0;
}

export async function resolveRequirementsLockPath(): Promise<string | undefined> {
  const candidates: string[] = [];
  if (typeof __dirname === "string" && __dirname.length > 0) {
    candidates.push(path.join(__dirname, REQUIREMENTS_LOCK_FILE));
    candidates.push(path.resolve(__dirname, "..", "assets", "v2", REQUIREMENTS_LOCK_FILE));
  }
  candidates.push(path.resolve(process.cwd(), "assets", "v2", REQUIREMENTS_LOCK_FILE));
  candidates.push(path.resolve(process.cwd(), "dist", REQUIREMENTS_LOCK_FILE));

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

function hasSha256Hashes(lockFileContent: string): boolean {
  return lockFileContent.split(/\r?\n/).some((line) => {
    const trimmed = line.trim();
    return trimmed.length > 0 && !trimmed.startsWith("#") && trimmed.includes("--hash=sha256:");
  });
}

function parsePipFreezeOutput(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#") && !/\s@\s+file:\/\//i.test(line));
}

function stripCondaExportPrefix(yamlText: string): string {
  const keptLines = yamlText.split(/\r?\n/).filter((line) => !/^prefix:.*$/.test(line));
  while (keptLines.length > 0 && keptLines[keptLines.length - 1] === "") {
    keptLines.pop();
  }
  return keptLines.length > 0 ? `${keptLines.join("\n")}\n` : "";
}

function computeResolvedCustomEnvLockHash(resolvedLockContent: string, strippedCondaYmlContent: string): string {
  return createHash("sha256")
    .update(`${resolvedLockContent}\0${strippedCondaYmlContent}`, "utf8")
    .digest("hex")
    .slice(0, 16);
}

interface ValidatedPinnedRequirements {
  content: string;
  sha256: string;
}

async function readPinnedRequirementsIfRegularFile(
  pinnedRequirementsPath: string | undefined,
): Promise<ValidatedPinnedRequirements | undefined> {
  if (typeof pinnedRequirementsPath !== "string" || pinnedRequirementsPath.trim().length === 0) {
    return undefined;
  }
  const candidate = pinnedRequirementsPath.trim();
  const info = await lstat(candidate).catch(() => undefined);
  if (!info || info.isSymbolicLink() || !info.isFile()) {
    return undefined;
  }
  const flags = constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
  const handle = await open(candidate, flags).catch(() => undefined);
  if (!handle) {
    return undefined;
  }
  let raw: string;
  try {
    const fhStat = await handle.stat();
    if (!fhStat.isFile()) return undefined;
    raw = await handle.readFile("utf8");
  } finally {
    await handle.close().catch(() => {});
  }
  const normalizedLines: string[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    if (!PINNED_REQUIREMENT_LINE_PATTERN.test(line)) {
      throw new Error(`Invalid pinned requirement line "${line}" in "${candidate}"`);
    }
    normalizedLines.push(line);
  }
  if (normalizedLines.length === 0) {
    return undefined;
  }
  const content = `${normalizedLines.join("\n")}\n`;
  const sha256 = createHash("sha256").update(content, "utf8").digest("hex").slice(0, 16);
  return { content, sha256 };
}

function parseCondaExportDependencies(yamlText: string): string[] {
  const lines = yamlText.split(/\r?\n/);
  const deps: string[] = [];
  let inDependencies = false;
  let depIndent: number | undefined;
  let skipNestedIndent: number | undefined;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;

    const indent = rawLine.length - rawLine.trimStart().length;

    if (!inDependencies) {
      if (indent === 0 && /^dependencies:\s*(?:#.*)?$/.test(trimmed)) {
        inDependencies = true;
      }
      continue;
    }

    if (indent === 0 && !trimmed.startsWith("-")) {
      break;
    }

    if (skipNestedIndent !== undefined) {
      if (indent > skipNestedIndent) {
        continue;
      }
      skipNestedIndent = undefined;
    }

    if (depIndent === undefined) {
      if (!trimmed.startsWith("-")) continue;
      depIndent = indent;
    }

    if (indent > depIndent) {
      continue;
    }
    if (indent < depIndent) {
      break;
    }

    const itemMatch = /^-\s+(.+)$/.exec(trimmed);
    if (!itemMatch) continue;
    let value = itemMatch[1]!.trim();
    if (!value.startsWith('"') && !value.startsWith("'")) {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1).trim();
    }
    if (value.length === 0 || value.endsWith(":")) {
      skipNestedIndent = indent;
      continue;
    }
    deps.push(`conda:${value}`);
  }
  return deps;
}

function combineResolvedPackages(condaPins: readonly string[], pipFreeze: readonly string[]): string[] {
  const seen = new Set<string>();
  const combined: string[] = [];
  for (const entry of [...condaPins, ...pipFreeze]) {
    if (seen.has(entry)) continue;
    seen.add(entry);
    combined.push(entry);
  }
  return combined;
}

function tryRealpathSync(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

function isSameOrInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

function isStrictlyInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

function pathsOverlap(a: string, b: string): boolean {
  return isSameOrInside(a, b) || isSameOrInside(b, a);
}

function insertSeatbeltInstallerReadRules(profile: string, allowRules: readonly string[]): string {
  if (allowRules.length === 0) return profile;
  const block = `\n${allowRules.join("\n")}`;
  const homeDenyMarker = `(deny file-read* (subpath (param "HOME_DIR")))`;
  const homeDenyIdx = profile.indexOf(homeDenyMarker);
  const searchFrom = homeDenyIdx !== -1 ? homeDenyIdx + homeDenyMarker.length : 0;
  const tail = profile.slice(searchFrom);
  // Insert after HOME_DIR deny and before any literal socket/SSH_SOCK denies so socket denies always win.
  const socketDenyMatch = /\n\(deny (?:network-outbound|file-read\*) \(literal /m.exec(tail);
  if (socketDenyMatch !== null) {
    const insertPos = searchFrom + socketDenyMatch.index;
    return `${profile.slice(0, insertPos)}${block}${profile.slice(insertPos)}`;
  }
  return `${profile}${block}`;
}

function hasRoBind(args: readonly string[], target: string): boolean {
  for (let i = 0; i + 2 < args.length; i += 1) {
    if (args[i] === "--ro-bind" && args[i + 1] === target && args[i + 2] === target) {
      return true;
    }
  }
  return false;
}

function collectExtraInstallerReadPrefixes(params: {
  realEnvDir: string;
  realInstallerCacheFolder: string;
  realPythonsFolder: string;
  basePythonPath?: string;
  command: string;
}): string[] {
  const { realEnvDir, realInstallerCacheFolder, realPythonsFolder, basePythonPath, command } = params;
  const prefixes = new Set<string>();
  const addPrefixFromExecutable = (rawPath: string | undefined, requireInsidePythons: boolean) => {
    if (rawPath === undefined || rawPath.trim().length === 0 || !path.isAbsolute(rawPath)) return;
    const candidates = new Set<string>([path.resolve(rawPath)]);
    if (existsSync(rawPath)) {
      candidates.add(tryRealpathSync(rawPath));
    }
    for (const candidate of candidates) {
      if (requireInsidePythons && !isSameOrInside(candidate, realPythonsFolder)) continue;
      const parent = path.dirname(candidate);
      const grandparent = path.dirname(parent);
      const chosen =
        path.basename(parent) === "bin" &&
        grandparent !== "/" &&
        !pathsOverlap(grandparent, realEnvDir) &&
        !pathsOverlap(grandparent, realInstallerCacheFolder)
          ? grandparent
          : parent;
      if (
        chosen !== "/" &&
        !pathsOverlap(chosen, realEnvDir) &&
        !pathsOverlap(chosen, realInstallerCacheFolder)
      ) {
        prefixes.add(chosen);
      }
    }
  };
  addPrefixFromExecutable(basePythonPath, false);
  addPrefixFromExecutable(command, true);
  return [...prefixes];
}

export function buildSandboxedInstallerCommand(params: {
  sandboxMode: V2SandboxMode;
  realEnvDir: string;
  realInstallerCacheFolder: string;
  realPythonsFolder: string;
  uvPath: string;
  basePythonPath?: string;
  boardsFolder?: string;
  extraReadOnlyDirs?: readonly string[];
  platform?: NodeJS.Platform;
  bwrapPath?: string | null;
  command: string;
  args: string[];
}): { command: string; args: string[] } {
  const {
    sandboxMode,
    realEnvDir,
    realInstallerCacheFolder,
    realPythonsFolder,
    uvPath,
    basePythonPath,
    boardsFolder,
    extraReadOnlyDirs,
    platform,
    bwrapPath,
    command,
    args,
  } = params;
  if (sandboxMode === "workspace-only") {
    return { command, args };
  }
  const sandboxed = buildSandboxedCommand(realEnvDir, realInstallerCacheFolder, command, args, {
    pythonsFolder: realPythonsFolder,
    uvPath,
    ...(platform !== undefined ? { platform } : {}),
    ...(bwrapPath !== undefined ? { bwrapPath } : {}),
  });
  const hardenedArgs = [...sandboxed.args];
  const extraReadPrefixes = new Set(
    collectExtraInstallerReadPrefixes({
      realEnvDir,
      realInstallerCacheFolder,
      realPythonsFolder,
      ...(basePythonPath !== undefined ? { basePythonPath } : {}),
      command,
    }),
  );
  for (const rawDir of extraReadOnlyDirs ?? []) {
    if (typeof rawDir !== "string" || rawDir.trim().length === 0 || !path.isAbsolute(rawDir)) continue;
    const resolved = existsSync(rawDir) ? tryRealpathSync(rawDir) : path.resolve(rawDir);
    if (
      resolved !== "/" &&
      !pathsOverlap(resolved, realEnvDir) &&
      !pathsOverlap(resolved, realInstallerCacheFolder)
    ) {
      extraReadPrefixes.add(resolved);
    }
  }

  if (sandboxed.isBubblewrap) {
    const extraRoArgs: string[] = [];
    for (const candidate of extraReadPrefixes) {
      if (
        candidate === "/" ||
        pathsOverlap(candidate, realEnvDir) ||
        pathsOverlap(candidate, realInstallerCacheFolder)
      ) {
        continue;
      }
      if (!hasRoBind(hardenedArgs, candidate) && existsSync(candidate)) {
        extraRoArgs.push("--ro-bind", candidate, candidate);
      }
    }
    if (extraRoArgs.length > 0) {
      const bindIdx = hardenedArgs.indexOf("--bind");
      if (bindIdx !== -1) {
        hardenedArgs.splice(bindIdx, 0, ...extraRoArgs);
      } else {
        hardenedArgs.unshift(...extraRoArgs);
      }
    }
  } else if (
    sandboxed.command === "/usr/bin/sandbox-exec" &&
    hardenedArgs[0] === "-p" &&
    typeof hardenedArgs[1] === "string"
  ) {
    const homeDir = homedir();
    const realHome = existsSync(homeDir) ? tryRealpathSync(homeDir) : path.resolve(homeDir);
    const homeVariants = [path.resolve(homeDir), realHome];
    const isInsideHome = (p: string) => homeVariants.some((h) => isStrictlyInside(p, h));
    const coveredRoots = [realEnvDir, realInstallerCacheFolder, realPythonsFolder];
    let idx = 0;
    const extraParams: string[] = [];
    const extraAllowRules: string[] = [];
    for (const candidate of extraReadPrefixes) {
      if (!isInsideHome(candidate)) continue;
      if (coveredRoots.some((root) => isSameOrInside(candidate, root))) continue;
      const paramName = `V2_INST_READ_${idx++}`;
      extraParams.push("-D", `${paramName}=${candidate}`);
      extraAllowRules.push(`(allow file-read* (subpath (param "${paramName}")))`);
    }
    if (extraAllowRules.length > 0) {
      hardenedArgs[1] = insertSeatbeltInstallerReadRules(hardenedArgs[1], extraAllowRules);
    }
    if (typeof boardsFolder === "string" && boardsFolder.trim().length > 0 && existsSync(boardsFolder)) {
      const realBoardsFolder = tryRealpathSync(boardsFolder);
      if (
        realBoardsFolder !== "/" &&
        !pathsOverlap(realBoardsFolder, realEnvDir) &&
        !pathsOverlap(realBoardsFolder, realInstallerCacheFolder) &&
        !pathsOverlap(realBoardsFolder, realPythonsFolder)
      ) {
        extraParams.push("-D", `BOARDS_DENY=${realBoardsFolder}`);
        hardenedArgs[1] = `${hardenedArgs[1]}\n(deny file-read* (subpath (param "BOARDS_DENY")))`;
      }
    }
    // Always deny reads of staged v2 check workspaces (even before the directory exists) via both raw and real tmpdir paths.
    const rawTmpRoot = path.resolve(tmpdir());
    const realTmpRoot = existsSync(rawTmpRoot) ? tryRealpathSync(rawTmpRoot) : rawTmpRoot;
    const checkRunsDenyVariants = new Set<string>([
      path.join(rawTmpRoot, V2_CHECK_RUNS_TEMP_SUBDIR),
      path.join(realTmpRoot, V2_CHECK_RUNS_TEMP_SUBDIR),
    ]);
    const directCheckRunsDir = path.join(rawTmpRoot, V2_CHECK_RUNS_TEMP_SUBDIR);
    if (existsSync(directCheckRunsDir)) {
      checkRunsDenyVariants.add(tryRealpathSync(directCheckRunsDir));
    }
    let checkRunsDenyIdx = 0;
    for (const denyPath of checkRunsDenyVariants) {
      if (
        denyPath === "/" ||
        pathsOverlap(denyPath, realEnvDir) ||
        pathsOverlap(denyPath, realInstallerCacheFolder) ||
        pathsOverlap(denyPath, realPythonsFolder)
      ) {
        continue;
      }
      const paramName = `CHECK_RUNS_DENY_${checkRunsDenyIdx++}`;
      extraParams.push("-D", `${paramName}=${denyPath}`);
      hardenedArgs[1] = `${hardenedArgs[1]}\n(deny file-read* (subpath (param "${paramName}")))`;
    }
    if (extraParams.length > 0) {
      hardenedArgs.splice(2, 0, ...extraParams);
    }
  }

  return { command: sandboxed.command, args: hardenedArgs };
}

type VenvPythonEntrySnapshot = { kind: "symlink"; target: string } | { kind: "file"; sha256: string };

function isVenvPythonEntryName(name: string): boolean {
  return name === "python" || name.startsWith("python3");
}

async function snapshotVenvPythonExecutables(realEnvDir: string): Promise<Map<string, VenvPythonEntrySnapshot>> {
  const binDir = path.join(realEnvDir, "bin");
  const entries = await readdir(binDir);
  const snapshot = new Map<string, VenvPythonEntrySnapshot>();
  for (const name of entries) {
    if (!isVenvPythonEntryName(name)) continue;
    const entryPath = path.join(binDir, name);
    const info = await lstat(entryPath);
    if (info.isSymbolicLink()) {
      snapshot.set(name, { kind: "symlink", target: await readlink(entryPath) });
    } else if (info.isFile()) {
      const bytes = await readFile(entryPath);
      snapshot.set(name, { kind: "file", sha256: createHash("sha256").update(bytes).digest("hex") });
    } else {
      throw new Error(`Security error: unexpected file type for venv Python executable "${entryPath}"`);
    }
  }
  if (!snapshot.has("python")) {
    throw new Error(`Security error: missing venv Python executable "${path.join(binDir, "python")}"`);
  }
  return snapshot;
}

async function verifyVenvPythonExecutables(
  realEnvDir: string,
  before: ReadonlyMap<string, VenvPythonEntrySnapshot>,
): Promise<void> {
  const after = await snapshotVenvPythonExecutables(realEnvDir);
  for (const [name, prev] of before) {
    const curr = after.get(name);
    if (!curr) {
      throw new Error(
        `Security error: custom PyPI package installation removed venv Python executable "bin/${name}" in "${realEnvDir}"`,
      );
    }
    if (prev.kind !== curr.kind) {
      throw new Error(
        `Security error: custom PyPI package installation replaced venv Python executable "bin/${name}" (${prev.kind} -> ${curr.kind}) in "${realEnvDir}"`,
      );
    }
    if (prev.kind === "symlink" && curr.kind === "symlink" && prev.target !== curr.target) {
      throw new Error(
        `Security error: custom PyPI package installation retargeted venv Python symlink "bin/${name}" in "${realEnvDir}"`,
      );
    }
    if (prev.kind === "file" && curr.kind === "file" && prev.sha256 !== curr.sha256) {
      throw new Error(
        `Security error: custom PyPI package installation modified venv Python executable "bin/${name}" in "${realEnvDir}"`,
      );
    }
  }
  for (const name of after.keys()) {
    if (!before.has(name)) {
      throw new Error(
        `Security error: custom PyPI package installation added unexpected venv Python executable "bin/${name}" in "${realEnvDir}"`,
      );
    }
  }
}

function buildTrustedUvEnv(
  realPythonsFolder: string,
  uvCacheDir: string,
  workTempDir: string,
  linkMode: "clone" | "copy",
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && KEPT_ENV_PATTERN.test(name)) {
      env[name] = value;
    }
  }
  env.HOME = workTempDir;
  env.TMPDIR = workTempDir;
  env.TEMP = workTempDir;
  env.TMP = workTempDir;
  env.UV_NO_CONFIG = "1";
  env.UV_CACHE_DIR = uvCacheDir;
  env.UV_PYTHON_INSTALL_DIR = realPythonsFolder;
  env.UV_PYTHON_DOWNLOADS = "never";
  env.UV_LINK_MODE = linkMode;
  return env;
}

function buildTrustedMicromambaEnv(
  customCacheRoot: string,
  workTempDir: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && KEPT_ENV_PATTERN.test(name)) {
      env[name] = value;
    }
  }
  const mambaRoot = path.join(customCacheRoot, "micromamba");
  env.HOME = workTempDir;
  env.TMPDIR = workTempDir;
  env.TEMP = workTempDir;
  env.TMP = workTempDir;
  env.MAMBA_ROOT_PREFIX = mambaRoot;
  env.CONDA_PKGS_DIRS = path.join(mambaRoot, "pkgs");
  env.MAMBA_NO_BANNER = "1";
  env.MAMBA_ALWAYS_COPY = "true";
  env.CONDA_ALWAYS_COPY = "true";
  return env;
}

interface RunSubprocessOptions {
  command: string;
  args: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxBufferBytes?: number;
  signal?: AbortSignal;
}

interface RunSubprocessResult {
  stdout: string;
  stderr: string;
}

function createAbortError(message = "The operation was aborted"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

async function runDetachedSubprocess(options: RunSubprocessOptions): Promise<RunSubprocessResult> {
  const { command, args, cwd, env, timeoutMs, maxBufferBytes = MAX_UV_BUFFER_BYTES, signal } = options;
  if (signal?.aborted) {
    throw createAbortError();
  }

  const useProcessGroup = process.platform !== "win32";
  return new Promise<RunSubprocessResult>((resolve, reject) => {
    const child = spawn(command, [...args], {
      ...(cwd !== undefined ? { cwd } : {}),
      ...(env !== undefined ? { env } : {}),
      stdio: ["ignore", "pipe", "pipe"],
      detached: useProcessGroup,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let maxBufferExceeded = false;
    let groupKilled = false;

    const killProcessGroup = () => {
      if (groupKilled) return;
      groupKilled = true;
      const pid = child.pid;
      if (pid === undefined) return;
      if (useProcessGroup) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // ESRCH when process group has already exited.
        }
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    };

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      killProcessGroup();
    };

    const finishResolve = (result: RunSubprocessResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      aborted = true;
      killProcessGroup();
      finishReject(createAbortError());
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup();
      const err = new Error(`Command timed out after ${Math.round(timeoutMs / 1000)}s`) as Error & {
        killed?: boolean;
        signal?: NodeJS.Signals;
        stderr?: string;
      };
      err.killed = true;
      err.signal = "SIGKILL";
      err.stderr = Buffer.concat(stderrChunks).toString("utf8");
      finishReject(err);
    }, timeoutMs);
    timer.unref();

    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      stdoutBytes += buf.length;
      if (stdoutBytes > maxBufferBytes) {
        maxBufferExceeded = true;
        killProcessGroup();
        finishReject(new Error(`stdout maxBuffer length (${maxBufferBytes}) exceeded`));
        return;
      }
      stdoutChunks.push(buf);
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      stderrBytes += buf.length;
      if (stderrBytes > maxBufferBytes) {
        maxBufferExceeded = true;
        killProcessGroup();
        finishReject(new Error(`stderr maxBuffer length (${maxBufferBytes}) exceeded`));
        return;
      }
      stderrChunks.push(buf);
    });

    child.on("error", (err: Error) => {
      finishReject(err);
    });

    // Kill any surviving background descendants in the process group as soon as the main process exits.
    child.on("exit", () => {
      killProcessGroup();
    });

    child.on("close", (code: number | null, exitSignal: NodeJS.Signals | null) => {
      if (settled) return;
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (aborted) {
        finishReject(createAbortError());
        return;
      }
      if (timedOut) {
        const err = new Error(`Command timed out after ${Math.round(timeoutMs / 1000)}s`) as Error & {
          killed?: boolean;
          signal?: NodeJS.Signals;
          stderr?: string;
        };
        err.killed = true;
        err.signal = "SIGKILL";
        err.stderr = stderr;
        finishReject(err);
        return;
      }
      if (maxBufferExceeded) {
        finishReject(new Error(`maxBuffer length (${maxBufferBytes}) exceeded`));
        return;
      }
      if (code === 0 && exitSignal === null) {
        finishResolve({ stdout, stderr });
        return;
      }
      const err = new Error(
        exitSignal !== null
          ? `Command terminated with signal ${exitSignal}`
          : `Command failed with exit code ${String(code)}`,
      ) as Error & {
        code?: number | null;
        signal?: NodeJS.Signals | null;
        killed?: boolean;
        stderr?: string;
      };
      err.code = code;
      err.signal = exitSignal;
      err.killed = false;
      err.stderr = stderr;
      finishReject(err);
    });
  });
}

function buildPrewarmPythonEnv(prewarmDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: prewarmDir,
    TMPDIR: prewarmDir,
    TEMP: prewarmDir,
    TMP: prewarmDir,
    MPLBACKEND: "Agg",
    MPLCONFIGDIR: prewarmDir,
    PYTHONNOUSERSITE: "1",
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONUNBUFFERED: "1",
    LC_ALL: "C.UTF-8",
    LANG: "C.UTF-8",
  };
  if (process.env.PATH !== undefined) {
    env.PATH = process.env.PATH;
  }
  return env;
}

function formatExecError(step: string, err: unknown, timeoutMs?: number): Error {
  const errObj = typeof err === "object" && err !== null ? (err as { stderr?: unknown; killed?: unknown; signal?: unknown }) : undefined;
  const stderr = errObj ? String(errObj.stderr ?? "").trim() : "";
  const message = err instanceof Error ? err.message : String(err);
  if (errObj?.killed === true && (errObj.signal === "SIGTERM" || errObj.signal === "SIGKILL")) {
    const suffix = timeoutMs !== undefined ? ` after ${Math.round(timeoutMs / 1000)}s` : "";
    return new Error(`Timed out trying to ${step}${suffix}${stderr ? `: ${stderr}` : ""}`);
  }
  return new Error(`Failed to ${step}: ${stderr || message}`);
}

function waitWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  abortMessage: string,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new Error(abortMessage));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new Error(abortMessage));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function runSharedAbortableTask<T>(params: {
  map: Map<string, InFlightTask<T>>;
  key: string;
  signal?: AbortSignal;
  abortMessage: string;
  start: (internalSignal: AbortSignal) => Promise<T>;
}): Promise<T> {
  const { map, key, signal, abortMessage, start } = params;
  if (signal?.aborted) {
    throw new Error(abortMessage);
  }

  let entry: InFlightTask<T> | undefined;
  while (true) {
    const existing = map.get(key);
    if (existing && existing.controller.signal.aborted) {
      await waitWithSignal(existing.promise.catch(() => undefined), signal, abortMessage);
      continue;
    }
    entry = existing;
    break;
  }

  if (entry === undefined) {
    const controller = new AbortController();
    const created: InFlightTask<T> = {
      controller,
      waiters: 0,
      promise: undefined as unknown as Promise<T>,
    };
    created.promise = start(controller.signal).finally(() => {
      if (map.get(key) === created) {
        map.delete(key);
      }
    });
    // Prevent unhandledRejection when all waiters have already aborted and detached.
    created.promise.catch(() => {});
    map.set(key, created);
    entry = created;
  }

  const task = entry;
  task.waiters += 1;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const detach = (): boolean => {
      if (settled) return false;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      task.waiters -= 1;
      return true;
    };
    const onAbort = () => {
      if (!detach()) return;
      if (task.waiters === 0) {
        task.controller.abort();
      }
      reject(new Error(abortMessage));
    };

    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    task.promise.then(
      (value) => {
        if (!detach()) return;
        resolve(value);
      },
      (err) => {
        if (!detach()) return;
        reject(err);
      },
    );
  });
}

async function isExecutableFileAsync(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    await access(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveMicromambaSubdir(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): MicromambaSubdir {
  if (platform === "darwin" && arch === "arm64") return "osx-arm64";
  if (platform === "darwin" && arch === "x64") return "osx-64";
  if (platform === "linux" && arch === "x64") return "linux-64";
  if (platform === "linux" && arch === "arm64") return "linux-aarch64";
  throw new Error(`Unsupported platform/architecture for automatic micromamba download: ${platform}/${arch}`);
}

/**
 * Resolves a usable `micromamba` binary, checking in order:
 * 1. Explicit `explicitPath` (throws loudly if provided but not executable),
 * 2. Cached app-managed copy at `<toolsDir>/micromamba/bin/micromamba`,
 * 3. System `micromamba` on PATH,
 * 4. Automatic atomic download of the pinned SHA-256-verified `micromamba` release into `<toolsDir>/micromamba/bin/micromamba`.
 */
export async function ensureMicromamba(
  toolsDir: string,
  signal?: AbortSignal,
  explicitPath?: string,
): Promise<string> {
  if (signal?.aborted) {
    throw new Error("Aborted before resolving micromamba");
  }
  if (explicitPath !== undefined && explicitPath.trim().length > 0) {
    const candidate = explicitPath.trim();
    if (await isExecutableFileAsync(candidate)) {
      return candidate;
    }
    throw new Error(`Configured micromambaPath is not an executable file: "${candidate}"`);
  }

  const installedPath = path.join(toolsDir, "micromamba", "bin", "micromamba");
  if (await isExecutableFileAsync(installedPath)) {
    return installedPath;
  }

  const systemMicromamba = findSystemCommand("micromamba", []);
  if (systemMicromamba !== undefined) {
    return systemMicromamba;
  }

  const key = path.resolve(installedPath);
  return runSharedAbortableTask({
    map: inFlightMicromambaDownloads,
    key,
    ...(signal !== undefined ? { signal } : {}),
    abortMessage: "Aborted while downloading micromamba",
    start: async (downloadSignal): Promise<string> => {
      if (await isExecutableFileAsync(installedPath)) {
        return installedPath;
      }
      const subdir = resolveMicromambaSubdir();
      const pinned = PINNED_MICROMAMBA_DOWNLOADS[subdir];
      await mkdir(toolsDir, { recursive: true });
      const stageDir = await mkdtemp(path.join(toolsDir, ".micromamba-dl-"));
      try {
        const fetchSignal = AbortSignal.any([
          downloadSignal,
          AbortSignal.timeout(MICROMAMBA_DOWNLOAD_TIMEOUT_MS),
        ]);
        const response = await fetch(pinned.url, {
          redirect: "follow",
          signal: fetchSignal,
        });
        if (!response.ok) {
          throw new Error(
            `Failed to download micromamba ${MICROMAMBA_VERSION} from ${pinned.url}: HTTP ${response.status} ${response.statusText}`,
          );
        }
        const archiveBytes = Buffer.from(await response.arrayBuffer());
        const actualSha256 = createHash("sha256").update(archiveBytes).digest("hex");
        if (actualSha256 !== pinned.sha256) {
          throw new Error(
            `SHA-256 mismatch downloading micromamba ${MICROMAMBA_VERSION} from ${pinned.url}: expected ${pinned.sha256}, got ${actualSha256}`,
          );
        }

        const archivePath = path.join(stageDir, "micromamba.tar.bz2");
        const extractDir = path.join(stageDir, "extract");
        await Promise.all([
          writeFile(archivePath, archiveBytes, { flag: "wx", mode: 0o600 }),
          mkdir(extractDir, { recursive: true }),
        ]);

        try {
          await runDetachedSubprocess({
            command: "tar",
            args: ["-xjf", archivePath, "-C", extractDir, "bin/micromamba"],
            timeoutMs: MICROMAMBA_DOWNLOAD_TIMEOUT_MS,
            signal: downloadSignal,
          });
        } catch (err) {
          if (downloadSignal.aborted) throw err;
          throw formatExecError(`extract micromamba archive from ${pinned.url}`, err, MICROMAMBA_DOWNLOAD_TIMEOUT_MS);
        }

        const extractedBin = path.join(extractDir, "bin", "micromamba");
        const extractedStat = await lstat(extractedBin);
        if (extractedStat.isSymbolicLink() || !extractedStat.isFile()) {
          throw new Error(`Downloaded micromamba archive from ${pinned.url} contained a non-regular bin/micromamba`);
        }
        await chmod(extractedBin, 0o755);
        if (!(await isExecutableFileAsync(extractedBin))) {
          throw new Error(`Downloaded micromamba archive from ${pinned.url} did not contain executable bin/micromamba`);
        }

        await mkdir(path.dirname(installedPath), { recursive: true });
        const existingTarget = await lstat(installedPath).catch(() => undefined);
        if (existingTarget !== undefined && (existingTarget.isSymbolicLink() || !existingTarget.isFile())) {
          throw new Error(`Cannot install micromamba at "${installedPath}": destination is not a regular file`);
        }
        await rename(extractedBin, installedPath);
        return installedPath;
      } finally {
        await rm(stageDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  });
}

async function ensureRealDirectory(dirPath: string): Promise<void> {
  const existing = await lstat(dirPath).catch(() => undefined);
  if (existing !== undefined) {
    if (!existing.isSymbolicLink() && existing.isDirectory()) {
      return;
    }
    // Unlink symlinks or non-directory entries without ever touching a symlink target.
    await unlink(dirPath).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
    });
  }
  try {
    await mkdir(dirPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  const verified = await lstat(dirPath);
  if (verified.isSymbolicLink() || !verified.isDirectory()) {
    throw new Error(`Security error: "${dirPath}" is not a real directory`);
  }
}

async function removeDirOrUnlinkSymlink(targetPath: string): Promise<void> {
  const existing = await lstat(targetPath).catch(() => undefined);
  if (existing === undefined) return;
  if (existing.isSymbolicLink() || !existing.isDirectory()) {
    await unlink(targetPath).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
    });
    return;
  }
  await rm(targetPath, { recursive: true, force: true });
}

async function readRegularNonEmptyFileNoFollow(filePath: string): Promise<string | undefined> {
  const info = await lstat(filePath).catch(() => undefined);
  if (!info || info.isSymbolicLink() || !info.isFile()) {
    return undefined;
  }
  const flags = constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
  const handle = await open(filePath, flags).catch(() => undefined);
  if (!handle) {
    return undefined;
  }
  try {
    const fhStat = await handle.stat();
    if (!fhStat.isFile()) return undefined;
    const text = await handle.readFile("utf8");
    return text.trim().length > 0 ? text : undefined;
  } finally {
    await handle.close().catch(() => {});
  }
}

async function isReadyV2Env(
  envDir: string,
  pythonPath: string,
  readyPath: string,
  mplCacheDir: string,
): Promise<boolean> {
  try {
    const [dirStat, metaStat, readyStat, mplStat] = await Promise.all([
      lstat(envDir),
      lstat(path.dirname(readyPath)),
      lstat(readyPath),
      lstat(mplCacheDir),
    ]);
    if (
      dirStat.isSymbolicLink() ||
      !dirStat.isDirectory() ||
      metaStat.isSymbolicLink() ||
      !metaStat.isDirectory() ||
      readyStat.isSymbolicLink() ||
      !readyStat.isFile() ||
      mplStat.isSymbolicLink() ||
      !mplStat.isDirectory()
    ) {
      return false;
    }
    await access(pythonPath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function isLegacyReadyBaseV2Env(
  envDir: string,
  pythonPath: string,
  expectedBaseHash: string,
): Promise<string | undefined> {
  const legacyReadyPath = path.join(envDir, READY_MARKER_FILE);
  const legacyMplCacheDir = path.join(envDir, MPL_CACHE_DIR_NAME);
  if (!(await isReadyV2Env(envDir, pythonPath, legacyReadyPath, legacyMplCacheDir))) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(await readFile(legacyReadyPath, "utf8"));
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>).envLockHash === expectedBaseHash
    ) {
      return legacyMplCacheDir;
    }
  } catch {
    // Not a valid legacy base .ready marker.
  }
  return undefined;
}

async function readReadyCustomMetadata(
  readyPath: string,
  resolvedLockPath: string,
  condaEnvPath?: string,
): Promise<{ envLockHash: string; resolvedPackages: string[] } | undefined> {
  const readyRaw = await readRegularNonEmptyFileNoFollow(readyPath);
  if (readyRaw === undefined) {
    return undefined;
  }
  let readyEnvLockHash: string | undefined;
  try {
    const parsed: unknown = JSON.parse(readyRaw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      if (typeof record.envLockHash === "string" && HEX_16_PATTERN.test(record.envLockHash)) {
        readyEnvLockHash = record.envLockHash;
      }
    }
  } catch {
    return undefined;
  }
  if (readyEnvLockHash === undefined) {
    return undefined;
  }

  const resolvedLockText = await readRegularNonEmptyFileNoFollow(resolvedLockPath);
  if (resolvedLockText === undefined) {
    return undefined;
  }
  let condaYamlText = "";
  if (condaEnvPath !== undefined) {
    const loadedConda = await readRegularNonEmptyFileNoFollow(condaEnvPath);
    if (loadedConda === undefined) {
      return undefined;
    }
    condaYamlText = loadedConda;
  }

  const recomputedHash = computeResolvedCustomEnvLockHash(resolvedLockText, condaYamlText);
  if (recomputedHash !== readyEnvLockHash) {
    return undefined;
  }

  const pipPins = parsePipFreezeOutput(resolvedLockText);
  const resolvedPackages =
    condaEnvPath !== undefined
      ? combineResolvedPackages(parseCondaExportDependencies(condaYamlText), pipPins)
      : pipPins;

  return {
    envLockHash: readyEnvLockHash,
    resolvedPackages,
  };
}

async function tryReadReadyV2Env(params: {
  envDir: string;
  pythonPath: string;
  readyPath: string;
  mplCacheDir: string;
  isCustom: boolean;
  baseEnvLockHash: string;
  resolvedLockPath?: string;
  condaEnvPath?: string;
}): Promise<V2PythonEnvInfo | undefined> {
  const { envDir, pythonPath, readyPath, mplCacheDir, isCustom, baseEnvLockHash, resolvedLockPath, condaEnvPath } =
    params;
  if (await isReadyV2Env(envDir, pythonPath, readyPath, mplCacheDir)) {
    if (!isCustom) {
      return { pythonPath, envDir, envLockHash: baseEnvLockHash, mplCacheDir };
    }
    if (resolvedLockPath === undefined) {
      return undefined;
    }
    const meta = await readReadyCustomMetadata(readyPath, resolvedLockPath, condaEnvPath);
    if (meta !== undefined) {
      return {
        pythonPath,
        envDir,
        envLockHash: meta.envLockHash,
        mplCacheDir,
        resolvedPackages: meta.resolvedPackages,
        resolvedLockPath,
        ...(condaEnvPath !== undefined ? { condaEnvPath } : {}),
      };
    }
    return undefined;
  }
  if (!isCustom) {
    const legacyMplCacheDir = await isLegacyReadyBaseV2Env(envDir, pythonPath, baseEnvLockHash);
    if (legacyMplCacheDir !== undefined) {
      return { pythonPath, envDir, envLockHash: baseEnvLockHash, mplCacheDir: legacyMplCacheDir };
    }
  }
  return undefined;
}

async function writeMetadataFileAtomically(filePath: string, content: string): Promise<void> {
  const parentDir = path.dirname(filePath);
  await mkdir(parentDir, { recursive: true });
  const parentStat = await lstat(parentDir);
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new Error(`Security error: metadata directory "${parentDir}" is not a regular directory`);
  }
  const existing = await lstat(filePath).catch(() => undefined);
  if (existing !== undefined && existing.isSymbolicLink()) {
    throw new Error(`Security error: metadata file "${filePath}" is a symlink`);
  }
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmpPath, content, { encoding: "utf8", flag: "wx", mode: 0o644 });
    await rename(tmpPath, filePath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function writeReadyMarkerAtomically(readyPath: string, payload: Record<string, unknown>): Promise<void> {
  await writeMetadataFileAtomically(readyPath, `${JSON.stringify(payload, null, 2)}\n`);
}

async function copySafeMatplotlibFontCache(stageMplDir: string, mplCacheDir: string): Promise<void> {
  const existingDst = await lstat(mplCacheDir).catch(() => undefined);
  if (existingDst !== undefined) {
    if (existingDst.isSymbolicLink() || !existingDst.isDirectory()) {
      throw new Error(`Security error: Matplotlib cache directory "${mplCacheDir}" is not a regular directory`);
    }
  } else {
    await mkdir(mplCacheDir, { recursive: true });
    const createdDst = await lstat(mplCacheDir);
    if (createdDst.isSymbolicLink() || !createdDst.isDirectory()) {
      throw new Error(`Security error: Matplotlib cache directory "${mplCacheDir}" is not a regular directory`);
    }
  }

  const entries = await readdir(stageMplDir, { withFileTypes: true });
  const readFlags = constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
  for (const entry of entries) {
    if (!MPL_FONTLIST_FILE_PATTERN.test(entry.name)) continue;
    const srcPath = path.join(stageMplDir, entry.name);
    const srcStat = await lstat(srcPath).catch(() => undefined);
    if (!srcStat || srcStat.isSymbolicLink() || !srcStat.isFile()) continue;

    const handle = await open(srcPath, readFlags).catch(() => undefined);
    if (!handle) continue;
    let bytes: Buffer;
    try {
      const fhStat = await handle.stat();
      if (!fhStat.isFile()) continue;
      bytes = await handle.readFile();
    } finally {
      await handle.close().catch(() => {});
    }

    const dstPath = path.join(mplCacheDir, entry.name);
    const dstExisting = await lstat(dstPath).catch(() => undefined);
    if (dstExisting !== undefined) {
      if (dstExisting.isSymbolicLink() || !dstExisting.isFile()) {
        throw new Error(`Security error: unexpected destination "${dstPath}" in Matplotlib cache directory`);
      }
      await rm(dstPath, { force: true });
    }
    await writeFile(dstPath, bytes, { flag: "wx", mode: 0o644 });
  }
}

async function prewarmMatplotlibFontCache(params: {
  pythonPath: string;
  realPythonsFolder: string;
  uvPath: string;
  workTempDir: string;
  mplCacheDir: string;
  sandboxMode: V2SandboxMode;
  signal?: AbortSignal;
}): Promise<void> {
  const { pythonPath, realPythonsFolder, uvPath, workTempDir, mplCacheDir, sandboxMode, signal } = params;
  // Stage into a temp directory outside realPythonsFolder so realPythonsFolder stays strictly
  // read-only (and avoids Linux bwrap ro-bind overlap with writable cwd) on both macOS and Linux.
  const prewarmDir = path.join(workTempDir, MPL_CACHE_DIR_NAME);
  await mkdir(prewarmDir, { recursive: true });

  const pythonArgs = ["-c", "import matplotlib.font_manager as fm; _ = fm.fontManager"];
  const execTarget =
    sandboxMode === "workspace-only"
      ? { command: pythonPath, args: pythonArgs }
      : createOsSandboxedCommandWrapper({
          pythonsFolder: realPythonsFolder,
          uvPath,
        })(pythonPath, pythonArgs, prewarmDir);

  try {
    await runDetachedSubprocess({
      command: execTarget.command,
      args: execTarget.args,
      cwd: prewarmDir,
      env: buildPrewarmPythonEnv(prewarmDir),
      timeoutMs: MPL_PREWARM_TIMEOUT_MS,
      ...(signal !== undefined ? { signal } : {}),
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw formatExecError(`pre-warm Matplotlib font cache at "${mplCacheDir}"`, err, MPL_PREWARM_TIMEOUT_MS);
  }

  await copySafeMatplotlibFontCache(prewarmDir, mplCacheDir);
}

async function installBaseLockPackages(params: {
  uvPath: string;
  pythonPath: string;
  tempLockPath: string;
  lockFileContent: string;
  envLabel: string;
  uvEnv: NodeJS.ProcessEnv;
  compileBytecode: boolean;
  sandbox?: {
    sandboxMode: V2SandboxMode;
    realEnvDir: string;
    customCacheRoot: string;
    realPythonsFolder: string;
    basePythonPath?: string;
    boardsFolder?: string;
    extraReadOnlyDirs?: readonly string[];
  };
  signal?: AbortSignal;
}): Promise<void> {
  const { uvPath, pythonPath, tempLockPath, lockFileContent, envLabel, uvEnv, compileBytecode, sandbox, signal } =
    params;
  const rawArgs = [
    "pip",
    "install",
    "--python",
    pythonPath,
    "--no-deps",
    "--only-binary",
    ":all:",
    ...(compileBytecode ? ["--compile-bytecode"] : []),
    ...(hasSha256Hashes(lockFileContent) ? ["--require-hashes"] : []),
    "-r",
    tempLockPath,
  ];
  const execTarget =
    sandbox !== undefined
      ? buildSandboxedInstallerCommand({
          sandboxMode: sandbox.sandboxMode,
          realEnvDir: sandbox.realEnvDir,
          realInstallerCacheFolder: sandbox.customCacheRoot,
          realPythonsFolder: sandbox.realPythonsFolder,
          uvPath,
          ...(sandbox.basePythonPath !== undefined ? { basePythonPath: sandbox.basePythonPath } : {}),
          ...(sandbox.boardsFolder !== undefined ? { boardsFolder: sandbox.boardsFolder } : {}),
          ...(sandbox.extraReadOnlyDirs !== undefined ? { extraReadOnlyDirs: sandbox.extraReadOnlyDirs } : {}),
          command: uvPath,
          args: rawArgs,
        })
      : { command: uvPath, args: rawArgs };
  try {
    await runDetachedSubprocess({
      command: execTarget.command,
      args: execTarget.args,
      ...(sandbox !== undefined ? { cwd: sandbox.realEnvDir } : {}),
      env: uvEnv,
      timeoutMs: UV_INSTALL_TIMEOUT_MS,
      ...(signal !== undefined ? { signal } : {}),
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw formatExecError(`install pinned v2 Python packages (${envLabel})`, err, UV_INSTALL_TIMEOUT_MS);
  }
}

async function installPinnedCustomRequirements(params: {
  uvPath: string;
  pythonPath: string;
  tempPinnedLockPath: string;
  envLabel: string;
  uvEnv: NodeJS.ProcessEnv;
  sandboxMode: V2SandboxMode;
  realEnvDir: string;
  customCacheRoot: string;
  realPythonsFolder: string;
  basePythonPath?: string;
  boardsFolder?: string;
  extraReadOnlyDirs?: readonly string[];
  signal?: AbortSignal;
}): Promise<void> {
  const {
    uvPath,
    pythonPath,
    tempPinnedLockPath,
    envLabel,
    uvEnv,
    sandboxMode,
    realEnvDir,
    customCacheRoot,
    realPythonsFolder,
    basePythonPath,
    boardsFolder,
    extraReadOnlyDirs,
    signal,
  } = params;
  const execTarget = buildSandboxedInstallerCommand({
    sandboxMode,
    realEnvDir,
    realInstallerCacheFolder: customCacheRoot,
    realPythonsFolder,
    uvPath,
    ...(basePythonPath !== undefined ? { basePythonPath } : {}),
    ...(boardsFolder !== undefined ? { boardsFolder } : {}),
    ...(extraReadOnlyDirs !== undefined ? { extraReadOnlyDirs } : {}),
    command: uvPath,
    args: [
      "pip",
      "install",
      "--python",
      pythonPath,
      "--no-deps",
      "--only-binary",
      ":all:",
      "-r",
      tempPinnedLockPath,
    ],
  });
  try {
    await runDetachedSubprocess({
      command: execTarget.command,
      args: execTarget.args,
      cwd: realEnvDir,
      env: uvEnv,
      timeoutMs: UV_CUSTOM_INSTALL_TIMEOUT_MS,
      ...(signal !== undefined ? { signal } : {}),
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw formatExecError(
      `install pinned custom PyPI requirements for environment ${envLabel}`,
      err,
      UV_CUSTOM_INSTALL_TIMEOUT_MS,
    );
  }
}

async function installExtraPipPackages(params: {
  uvPath: string;
  pythonPath: string;
  pipPackages: readonly string[];
  envLabel: string;
  uvEnv: NodeJS.ProcessEnv;
  sandboxMode: V2SandboxMode;
  realEnvDir: string;
  customCacheRoot: string;
  realPythonsFolder: string;
  basePythonPath?: string;
  boardsFolder?: string;
  signal?: AbortSignal;
}): Promise<void> {
  const {
    uvPath,
    pythonPath,
    pipPackages,
    envLabel,
    uvEnv,
    sandboxMode,
    realEnvDir,
    customCacheRoot,
    realPythonsFolder,
    basePythonPath,
    boardsFolder,
    signal,
  } = params;
  const execTarget = buildSandboxedInstallerCommand({
    sandboxMode,
    realEnvDir,
    realInstallerCacheFolder: customCacheRoot,
    realPythonsFolder,
    uvPath,
    ...(basePythonPath !== undefined ? { basePythonPath } : {}),
    ...(boardsFolder !== undefined ? { boardsFolder } : {}),
    command: uvPath,
    args: ["pip", "install", "--python", pythonPath, "--only-binary", ":all:", "--", ...pipPackages],
  });
  try {
    await runDetachedSubprocess({
      command: execTarget.command,
      args: execTarget.args,
      cwd: realEnvDir,
      env: uvEnv,
      timeoutMs: UV_CUSTOM_INSTALL_TIMEOUT_MS,
      ...(signal !== undefined ? { signal } : {}),
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw formatExecError(
      `install custom PyPI packages (${pipPackages.join(", ")}) for environment ${envLabel}`,
      err,
      UV_CUSTOM_INSTALL_TIMEOUT_MS,
    );
  }
}

async function capturePipFreeze(params: {
  uvPath: string;
  pythonPath: string;
  resolvedLockPath: string;
  uvEnv: NodeJS.ProcessEnv;
  sandboxMode: V2SandboxMode;
  realEnvDir: string;
  customCacheRoot: string;
  realPythonsFolder: string;
  basePythonPath?: string;
  boardsFolder?: string;
  signal?: AbortSignal;
}): Promise<{ packages: string[]; lockContent: string }> {
  const {
    uvPath,
    pythonPath,
    resolvedLockPath,
    uvEnv,
    sandboxMode,
    realEnvDir,
    customCacheRoot,
    realPythonsFolder,
    basePythonPath,
    boardsFolder,
    signal,
  } = params;
  const execTarget = buildSandboxedInstallerCommand({
    sandboxMode,
    realEnvDir,
    realInstallerCacheFolder: customCacheRoot,
    realPythonsFolder,
    uvPath,
    ...(basePythonPath !== undefined ? { basePythonPath } : {}),
    ...(boardsFolder !== undefined ? { boardsFolder } : {}),
    command: uvPath,
    args: ["pip", "freeze", "--python", pythonPath],
  });
  let stdout: string;
  try {
    const result = await runDetachedSubprocess({
      command: execTarget.command,
      args: execTarget.args,
      cwd: realEnvDir,
      env: uvEnv,
      timeoutMs: UV_FREEZE_TIMEOUT_MS,
      ...(signal !== undefined ? { signal } : {}),
    });
    stdout = result.stdout;
  } catch (err) {
    if (signal?.aborted) throw err;
    throw formatExecError(`freeze installed packages in "${pythonPath}"`, err, UV_FREEZE_TIMEOUT_MS);
  }
  const cleanLines = parsePipFreezeOutput(stdout);
  const lockContent = cleanLines.length > 0 ? `${cleanLines.join("\n")}\n` : "";
  await writeMetadataFileAtomically(resolvedLockPath, lockContent);
  return { packages: cleanLines, lockContent };
}

async function buildV2PythonEnv(params: {
  uvPath: string;
  realPythonsFolder: string;
  realInstallerCacheRoot: string;
  basePythonPath: string;
  lockFileContent: string;
  envDir: string;
  metaDir: string;
  pythonPath: string;
  mplCacheDir: string;
  readyPath: string;
  specHash: string;
  baseEnvLockHash: string;
  sortedPip: readonly string[];
  sortedConda: readonly string[];
  pinnedRequirements?: ValidatedPinnedRequirements;
  boardsFolder?: string;
  micromambaPath?: string;
  sandboxMode: V2SandboxMode;
  signal?: AbortSignal;
}): Promise<V2PythonEnvInfo> {
  const {
    uvPath,
    realPythonsFolder,
    realInstallerCacheRoot,
    basePythonPath,
    lockFileContent,
    envDir,
    metaDir,
    pythonPath,
    mplCacheDir,
    readyPath,
    specHash,
    baseEnvLockHash,
    sortedPip,
    sortedConda,
    pinnedRequirements,
    boardsFolder,
    micromambaPath,
    sandboxMode,
    signal,
  } = params;

  const isCustom = sortedPip.length > 0 || sortedConda.length > 0;
  const hasConda = sortedConda.length > 0;
  const resolvedLockPath = isCustom ? path.join(metaDir, RESOLVED_REQUIREMENTS_LOCK_FILE) : undefined;
  const condaEnvPath = hasConda ? path.join(metaDir, CONDA_ENVIRONMENT_FILE) : undefined;

  const existingReady = await tryReadReadyV2Env({
    envDir,
    pythonPath,
    readyPath,
    mplCacheDir,
    isCustom,
    baseEnvLockHash,
    ...(resolvedLockPath !== undefined ? { resolvedLockPath } : {}),
    ...(condaEnvPath !== undefined ? { condaEnvPath } : {}),
  });
  if (existingReady !== undefined) {
    return existingReady;
  }

  // Validate .env-meta before cleanup and remove any partial/corrupted envDir/metaDir without following symlinks.
  await ensureRealDirectory(path.join(realPythonsFolder, ENV_META_DIR_NAME));
  await Promise.all([
    removeDirOrUnlinkSymlink(envDir),
    removeDirOrUnlinkSymlink(metaDir),
  ]);

  // `workTempDir` sits outside `realPythonsFolder` for the offline Matplotlib prewarm sandbox (and base lock staging).
  // For custom builds, `installerTempDir` sits under `<realInstallerCacheRoot>/custom/tmp/<random>` so sandboxed
  // installers can write HOME/TMPDIR scratch files inside `customCacheRoot` without touching `trusted-uv`, while
  // host-written input lockfiles live in a read-only `hostInputDir` under `<realPythonsFolder>/.env-meta/.build-inputs/`.
  const workTempDir = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v2-env-")));
  let installerTempDir: string | undefined;
  let hostInputDir: string | undefined;
  try {
    const rawTrustedUvCache = path.join(realInstallerCacheRoot, TRUSTED_UV_CACHE_DIR_NAME);
    await ensureRealDirectory(rawTrustedUvCache);
    const trustedUvCache = await realpath(rawTrustedUvCache);

    let customCacheRoot: string | undefined;
    let uvCacheDir: string;
    let uvScratchDir: string;

    if (isCustom) {
      const rawCustomCacheRoot = path.join(realInstallerCacheRoot, CUSTOM_CACHE_DIR_NAME);
      await ensureRealDirectory(rawCustomCacheRoot);
      customCacheRoot = await realpath(rawCustomCacheRoot);
      if (customCacheRoot !== rawCustomCacheRoot) {
        throw new Error(`Security error: custom cache root "${rawCustomCacheRoot}" resolved unexpectedly`);
      }
      const customTmpRoot = path.join(customCacheRoot, CUSTOM_TMP_DIR_NAME);
      await ensureRealDirectory(customTmpRoot);
      const customUvCacheDir = path.join(customCacheRoot, "uv");
      await ensureRealDirectory(customUvCacheDir);
      const customMambaDir = path.join(customCacheRoot, "micromamba");
      await ensureRealDirectory(customMambaDir);
      if (hasConda) {
        await ensureRealDirectory(path.join(customMambaDir, "pkgs"));
      }

      installerTempDir = await realpath(
        await mkdtemp(path.join(customTmpRoot, `${randomBytes(4).toString("hex")}-`)),
      );
      if (!isStrictlyInside(installerTempDir, customTmpRoot)) {
        throw new Error(`Security error: installer scratch directory "${installerTempDir}" escaped "${customTmpRoot}"`);
      }

      const envMetaRoot = path.join(realPythonsFolder, ENV_META_DIR_NAME);
      await ensureRealDirectory(envMetaRoot);
      const buildInputsRoot = path.join(envMetaRoot, BUILD_INPUTS_DIR_NAME);
      await ensureRealDirectory(buildInputsRoot);
      const createdHostInputDir = await mkdtemp(path.join(buildInputsRoot, `${randomBytes(4).toString("hex")}-`));
      const hostInputStat = await lstat(createdHostInputDir);
      if (hostInputStat.isSymbolicLink() || !hostInputStat.isDirectory()) {
        throw new Error(`Security error: host build input directory "${createdHostInputDir}" is not a real directory`);
      }
      hostInputDir = await realpath(createdHostInputDir);
      if (!isStrictlyInside(hostInputDir, buildInputsRoot)) {
        throw new Error(`Security error: host build input directory "${hostInputDir}" escaped "${buildInputsRoot}"`);
      }

      uvCacheDir = customUvCacheDir;
      uvScratchDir = installerTempDir;
    } else {
      uvCacheDir = trustedUvCache;
      uvScratchDir = workTempDir;
    }

    // Write the already-read lock content to a host-only real directory outside installer-writable `custom/`
    // so external `uv` can read it in packaged Electron builds without any symlink-planting race.
    const lockStageDir = hostInputDir ?? workTempDir;
    const lockStageStat = await lstat(lockStageDir);
    if (lockStageStat.isSymbolicLink() || !lockStageStat.isDirectory()) {
      throw new Error(`Security error: lock staging directory "${lockStageDir}" is not a real directory`);
    }
    const tempLockPath = path.join(lockStageDir, REQUIREMENTS_LOCK_FILE);
    await writeFile(tempLockPath, lockFileContent, { encoding: "utf8", flag: "wx", mode: 0o644 });

    const linkMode = (await supportsFileCloning(uvCacheDir, realPythonsFolder)) ? "clone" : "copy";
    const uvEnv = buildTrustedUvEnv(realPythonsFolder, uvCacheDir, uvScratchDir, linkMode);
    const venvLinkMode = isCustom
      ? (await supportsFileCloning(trustedUvCache, realPythonsFolder))
        ? "clone"
        : "copy"
      : linkMode;
    const venvUvEnv = buildTrustedUvEnv(realPythonsFolder, trustedUvCache, workTempDir, venvLinkMode);

    let realEnvDir: string;
    let condaResolvedPins: string[] = [];
    let strippedCondaYmlContent = "";

    if (hasConda) {
      await ensureRealDirectory(envDir);
      realEnvDir = await realpath(envDir);
      const realPythonPath = path.join(realEnvDir, "bin", "python");

      const micromambaBin = await ensureMicromamba(
        path.join(realPythonsFolder, TOOLS_DIR_NAME),
        signal,
        micromambaPath,
      );
      const mambaEnv = buildTrustedMicromambaEnv(customCacheRoot!, installerTempDir!);

      const createTarget = buildSandboxedInstallerCommand({
        sandboxMode,
        realEnvDir,
        realInstallerCacheFolder: customCacheRoot!,
        realPythonsFolder,
        uvPath,
        ...(boardsFolder !== undefined ? { boardsFolder } : {}),
        command: micromambaBin,
        args: [
          "create",
          "-y",
          "--always-copy",
          "-p",
          realEnvDir,
          "--override-channels",
          "-c",
          "conda-forge",
          "-c",
          "bioconda",
          "python=3.12",
          ...sortedConda,
        ],
      });
      try {
        await runDetachedSubprocess({
          command: createTarget.command,
          args: createTarget.args,
          cwd: realEnvDir,
          env: mambaEnv,
          timeoutMs: MICROMAMBA_CREATE_TIMEOUT_MS,
          ...(signal !== undefined ? { signal } : {}),
        });
      } catch (err) {
        if (signal?.aborted) throw err;
        throw formatExecError(
          `create micromamba environment at "${realEnvDir}" for (${sortedConda.join(", ")})`,
          err,
          MICROMAMBA_CREATE_TIMEOUT_MS,
        );
      }

      await installBaseLockPackages({
        uvPath,
        pythonPath: realPythonPath,
        tempLockPath,
        lockFileContent,
        envLabel: specHash,
        uvEnv,
        compileBytecode: false,
        sandbox: {
          sandboxMode,
          realEnvDir,
          customCacheRoot: customCacheRoot!,
          realPythonsFolder,
          ...(boardsFolder !== undefined ? { boardsFolder } : {}),
          extraReadOnlyDirs: [hostInputDir!],
        },
        ...(signal !== undefined ? { signal } : {}),
      });

      if (sortedPip.length > 0) {
        await installExtraPipPackages({
          uvPath,
          pythonPath: realPythonPath,
          pipPackages: sortedPip,
          envLabel: specHash,
          uvEnv,
          sandboxMode,
          realEnvDir,
          customCacheRoot: customCacheRoot!,
          realPythonsFolder,
          ...(boardsFolder !== undefined ? { boardsFolder } : {}),
          ...(signal !== undefined ? { signal } : {}),
        });
      }

      const exportTarget = buildSandboxedInstallerCommand({
        sandboxMode,
        realEnvDir,
        realInstallerCacheFolder: customCacheRoot!,
        realPythonsFolder,
        uvPath,
        ...(boardsFolder !== undefined ? { boardsFolder } : {}),
        command: micromambaBin,
        args: ["env", "export", "-p", realEnvDir],
      });
      let condaExportStdout: string;
      try {
        const exported = await runDetachedSubprocess({
          command: exportTarget.command,
          args: exportTarget.args,
          cwd: realEnvDir,
          env: mambaEnv,
          timeoutMs: MICROMAMBA_EXPORT_TIMEOUT_MS,
          ...(signal !== undefined ? { signal } : {}),
        });
        condaExportStdout = exported.stdout;
      } catch (err) {
        if (signal?.aborted) throw err;
        throw formatExecError(`export micromamba environment at "${realEnvDir}"`, err, MICROMAMBA_EXPORT_TIMEOUT_MS);
      }
      strippedCondaYmlContent = stripCondaExportPrefix(condaExportStdout);
      await writeMetadataFileAtomically(condaEnvPath!, strippedCondaYmlContent);
      condaResolvedPins = parseCondaExportDependencies(strippedCondaYmlContent);
    } else {
      try {
        await runDetachedSubprocess({
          command: uvPath,
          args: ["venv", "--no-cache", "--python", basePythonPath, envDir],
          env: venvUvEnv,
          timeoutMs: UV_VENV_TIMEOUT_MS,
          ...(signal !== undefined ? { signal } : {}),
        });
      } catch (err) {
        if (signal?.aborted) throw err;
        throw formatExecError(`create v2 Python virtualenv at "${envDir}"`, err, UV_VENV_TIMEOUT_MS);
      }
      realEnvDir = await realpath(envDir);
      const realPythonPath = path.join(realEnvDir, "bin", "python");

      if (isCustom && pinnedRequirements !== undefined) {
        const pinnedStageStat = await lstat(hostInputDir!);
        if (pinnedStageStat.isSymbolicLink() || !pinnedStageStat.isDirectory()) {
          throw new Error(`Security error: host build input directory "${hostInputDir!}" is not a real directory`);
        }
        const tempPinnedLockPath = path.join(hostInputDir!, PINNED_REQUIREMENTS_TEMP_FILE);
        await writeFile(tempPinnedLockPath, pinnedRequirements.content, { encoding: "utf8", flag: "wx", mode: 0o644 });
        const pythonSnapshot = await snapshotVenvPythonExecutables(realEnvDir);
        await installPinnedCustomRequirements({
          uvPath,
          pythonPath: realPythonPath,
          tempPinnedLockPath,
          envLabel: specHash,
          uvEnv,
          sandboxMode,
          realEnvDir,
          customCacheRoot: customCacheRoot!,
          realPythonsFolder,
          basePythonPath,
          ...(boardsFolder !== undefined ? { boardsFolder } : {}),
          extraReadOnlyDirs: [hostInputDir!],
          ...(signal !== undefined ? { signal } : {}),
        });
        await verifyVenvPythonExecutables(realEnvDir, pythonSnapshot);
      } else {
        await installBaseLockPackages({
          uvPath,
          pythonPath: realPythonPath,
          tempLockPath,
          lockFileContent,
          envLabel: isCustom ? specHash : baseEnvLockHash,
          uvEnv,
          compileBytecode: !isCustom,
          ...(isCustom
            ? {
                sandbox: {
                  sandboxMode,
                  realEnvDir,
                  customCacheRoot: customCacheRoot!,
                  realPythonsFolder,
                  basePythonPath,
                  ...(boardsFolder !== undefined ? { boardsFolder } : {}),
                  extraReadOnlyDirs: [hostInputDir!],
                },
              }
            : {}),
          ...(signal !== undefined ? { signal } : {}),
        });

        if (sortedPip.length > 0) {
          const pythonSnapshot = await snapshotVenvPythonExecutables(realEnvDir);
          await installExtraPipPackages({
            uvPath,
            pythonPath: realPythonPath,
            pipPackages: sortedPip,
            envLabel: specHash,
            uvEnv,
            sandboxMode,
            realEnvDir,
            customCacheRoot: customCacheRoot!,
            realPythonsFolder,
            basePythonPath,
            ...(boardsFolder !== undefined ? { boardsFolder } : {}),
            ...(signal !== undefined ? { signal } : {}),
          });
          await verifyVenvPythonExecutables(realEnvDir, pythonSnapshot);
        }
      }
    }

    let resolvedPackages: string[] | undefined;
    let finalEnvLockHash = baseEnvLockHash;
    if (isCustom && resolvedLockPath !== undefined) {
      const frozen = await capturePipFreeze({
        uvPath,
        pythonPath: path.join(realEnvDir, "bin", "python"),
        resolvedLockPath,
        uvEnv,
        sandboxMode,
        realEnvDir,
        customCacheRoot: customCacheRoot!,
        realPythonsFolder,
        ...(!hasConda ? { basePythonPath } : {}),
        ...(boardsFolder !== undefined ? { boardsFolder } : {}),
        ...(signal !== undefined ? { signal } : {}),
      });
      resolvedPackages = hasConda
        ? combineResolvedPackages(condaResolvedPins, frozen.packages)
        : frozen.packages;
      finalEnvLockHash = computeResolvedCustomEnvLockHash(frozen.lockContent, strippedCondaYmlContent);
    }

    await prewarmMatplotlibFontCache({
      pythonPath,
      realPythonsFolder,
      uvPath,
      workTempDir,
      mplCacheDir,
      sandboxMode,
      ...(signal !== undefined ? { signal } : {}),
    });

    await writeReadyMarkerAtomically(readyPath, {
      envLockHash: finalEnvLockHash,
      ...(isCustom ? { specHash, baseEnvLockHash } : {}),
      packages: V2_PYTHON_PACKAGES,
      ...(sortedPip.length > 0 ? { pipPackages: sortedPip } : {}),
      ...(sortedConda.length > 0 ? { condaPackages: sortedConda } : {}),
      ...(pinnedRequirements !== undefined ? { pinnedRequirementsHash: pinnedRequirements.sha256 } : {}),
      ...(resolvedPackages !== undefined ? { resolvedPackages } : {}),
      createdAt: new Date().toISOString(),
    });

    return {
      pythonPath,
      envDir,
      envLockHash: finalEnvLockHash,
      mplCacheDir,
      ...(resolvedPackages !== undefined ? { resolvedPackages } : {}),
      ...(resolvedLockPath !== undefined ? { resolvedLockPath } : {}),
      ...(condaEnvPath !== undefined ? { condaEnvPath } : {}),
    };
  } catch (err) {
    await Promise.all([
      rm(envDir, { recursive: true, force: true }).catch(() => {}),
      rm(metaDir, { recursive: true, force: true }).catch(() => {}),
    ]);
    throw err;
  } finally {
    await Promise.all([
      rm(workTempDir, { recursive: true, force: true }).catch(() => {}),
      ...(installerTempDir !== undefined ? [rm(installerTempDir, { recursive: true, force: true }).catch(() => {})] : []),
      ...(hostInputDir !== undefined ? [rm(hostInputDir, { recursive: true, force: true }).catch(() => {})] : []),
    ]);
  }
}

/**
 * Ensures the locked Deep Dive v2 Python environment exists under `<pythonsFolder>/v2-env-<hash>`
 * (or `<pythonsFolder>/v2-custom-<specHash>` when `options.envSpec` requests extra pip/conda packages)
 * with host-owned metadata under `<pythonsFolder>/.env-meta/<envDirName>`. Concurrent calls for the
 * same environment directory share a single build, and ready environments return immediately without
 * invoking `uv` or `micromamba`. Never falls back to system Python on failure.
 */
export async function ensureV2PythonEnv(options: EnsureV2PythonEnvOptions): Promise<V2PythonEnvInfo> {
  if (options.signal?.aborted) {
    throw new Error("Aborted before ensuring v2 Python environment");
  }
  if (typeof options.uvPath !== "string" || options.uvPath.trim().length === 0) {
    throw new Error("uvPath must be a non-empty string");
  }
  if (typeof options.pythonsFolder !== "string" || options.pythonsFolder.trim().length === 0) {
    throw new Error("pythonsFolder must be a non-empty string");
  }
  if (
    typeof options.basePythonPath !== "string" ||
    options.basePythonPath.trim().length === 0 ||
    !path.isAbsolute(options.basePythonPath)
  ) {
    throw new Error("basePythonPath must be a non-empty absolute path");
  }
  const sandboxMode: V2SandboxMode = options.sandboxMode ?? "os";
  if (sandboxMode !== "os" && sandboxMode !== "workspace-only") {
    throw new Error(`Invalid sandboxMode "${String(sandboxMode)}" (expected "os" or "workspace-only")`);
  }

  const validatedEnvSpec =
    options.envSpec !== undefined ? validateCheckEnvironmentSpec(options.envSpec, "envSpec") : undefined;

  const lockPath = options.lockFilePath ?? (await resolveRequirementsLockPath());
  if (!lockPath) {
    throw new Error(`Could not locate ${REQUIREMENTS_LOCK_FILE} for Deep Dive v2 Python environment`);
  }

  const lockFileContent = await readFile(lockPath, "utf8");
  const baseEnvLockHash = createHash("sha256").update(lockFileContent, "utf8").digest("hex").slice(0, 16);

  await mkdir(options.pythonsFolder, { recursive: true });
  const realPythonsFolder = await realpath(options.pythonsFolder);

  const hasExplicitInstallerCache =
    typeof options.installerCacheFolder === "string" && options.installerCacheFolder.trim().length > 0;
  const rawInstallerCacheRoot = hasExplicitInstallerCache
    ? options.installerCacheFolder!
    : path.join(realPythonsFolder, INSTALLER_CACHE_DIR_NAME);
  if (hasExplicitInstallerCache) {
    await mkdir(path.dirname(rawInstallerCacheRoot), { recursive: true });
  }
  await ensureRealDirectory(rawInstallerCacheRoot);
  const realInstallerCacheRoot = await realpath(rawInstallerCacheRoot);

  const isCustom = hasExtraEnvPackages(validatedEnvSpec);
  const sortedPip = isCustom ? [...(validatedEnvSpec?.pipPackages ?? [])].sort() : [];
  const sortedConda = isCustom ? [...(validatedEnvSpec?.condaPackages ?? [])].sort() : [];
  const hasConda = sortedConda.length > 0;
  const pinnedRequirements =
    isCustom && !hasConda ? await readPinnedRequirementsIfRegularFile(options.pinnedRequirementsPath) : undefined;

  const unpinnedSpecHash = isCustom
    ? createHash("sha256")
        .update(
          `${baseEnvLockHash}\0${process.platform}\0${process.arch}\0${JSON.stringify(sortedPip)}\0${JSON.stringify(sortedConda)}`,
          "utf8",
        )
        .digest("hex")
        .slice(0, 16)
    : baseEnvLockHash;
  const specHash =
    isCustom && pinnedRequirements !== undefined
      ? createHash("sha256")
          .update(
            `${baseEnvLockHash}\0${process.platform}\0${process.arch}\0${JSON.stringify(sortedPip)}\0${JSON.stringify(sortedConda)}\0pinned:${pinnedRequirements.sha256}`,
            "utf8",
          )
          .digest("hex")
          .slice(0, 16)
      : unpinnedSpecHash;

  const envDirName = isCustom ? `v2-custom-${specHash}` : `v2-env-${baseEnvLockHash}`;
  const envDir = path.join(realPythonsFolder, envDirName);
  const metaDir = path.join(realPythonsFolder, ENV_META_DIR_NAME, envDirName);
  const pythonPath = path.join(envDir, "bin", "python");
  const mplCacheDir = path.join(metaDir, MPL_CACHE_DIR_NAME);
  const readyPath = path.join(metaDir, READY_MARKER_FILE);
  const resolvedLockPath = isCustom ? path.join(metaDir, RESOLVED_REQUIREMENTS_LOCK_FILE) : undefined;
  const condaEnvPath = hasConda ? path.join(metaDir, CONDA_ENVIRONMENT_FILE) : undefined;

  // Fast path: when rerunning a pip-only custom check with pinned requirements, reuse the already-cached
  // unpinned custom env directly if its verified resolved lockfile matches the requested pins byte-for-byte.
  if (isCustom && !hasConda && pinnedRequirements !== undefined) {
    const unpinnedDirName = `v2-custom-${unpinnedSpecHash}`;
    const unpinnedEnvDir = path.join(realPythonsFolder, unpinnedDirName);
    if (!inFlightBuilds.has(unpinnedEnvDir)) {
      const unpinnedMetaDir = path.join(realPythonsFolder, ENV_META_DIR_NAME, unpinnedDirName);
      const unpinnedResolvedLockPath = path.join(unpinnedMetaDir, RESOLVED_REQUIREMENTS_LOCK_FILE);
      const unpinnedReady = await tryReadReadyV2Env({
        envDir: unpinnedEnvDir,
        pythonPath: path.join(unpinnedEnvDir, "bin", "python"),
        readyPath: path.join(unpinnedMetaDir, READY_MARKER_FILE),
        mplCacheDir: path.join(unpinnedMetaDir, MPL_CACHE_DIR_NAME),
        isCustom: true,
        baseEnvLockHash,
        resolvedLockPath: unpinnedResolvedLockPath,
      });
      if (unpinnedReady !== undefined) {
        const cachedLockContent = await readRegularNonEmptyFileNoFollow(unpinnedResolvedLockPath);
        if (cachedLockContent !== undefined) {
          const normalizedCachedLines = cachedLockContent
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line.length > 0 && !line.startsWith("#"));
          const normalizedCachedContent =
            normalizedCachedLines.length > 0 ? `${normalizedCachedLines.join("\n")}\n` : "";
          if (normalizedCachedContent === pinnedRequirements.content) {
            return unpinnedReady;
          }
        }
      }
    }
  }

  // Fast path: already built and verified ready — return with zero uv/micromamba calls.
  if (!inFlightBuilds.has(envDir)) {
    const existingReady = await tryReadReadyV2Env({
      envDir,
      pythonPath,
      readyPath,
      mplCacheDir,
      isCustom,
      baseEnvLockHash,
      ...(resolvedLockPath !== undefined ? { resolvedLockPath } : {}),
      ...(condaEnvPath !== undefined ? { condaEnvPath } : {}),
    });
    if (existingReady !== undefined) {
      return existingReady;
    }
  }

  return runSharedAbortableTask({
    map: inFlightBuilds,
    key: envDir,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    abortMessage: "Aborted while waiting for v2 Python environment build",
    start: (buildSignal) =>
      buildV2PythonEnv({
        uvPath: options.uvPath,
        realPythonsFolder,
        realInstallerCacheRoot,
        basePythonPath: options.basePythonPath,
        lockFileContent,
        envDir,
        metaDir,
        pythonPath,
        mplCacheDir,
        readyPath,
        specHash,
        baseEnvLockHash,
        sortedPip,
        sortedConda,
        ...(pinnedRequirements !== undefined ? { pinnedRequirements } : {}),
        ...(options.boardsFolder !== undefined ? { boardsFolder: options.boardsFolder } : {}),
        ...(options.micromambaPath !== undefined ? { micromambaPath: options.micromambaPath } : {}),
        sandboxMode,
        signal: buildSignal,
      }),
  });
}

/**
 * Ensures a custom Deep Dive v2 Python environment for `options.envSpec` (delegating to `ensureV2PythonEnv`).
 */
export async function ensureV2CustomPythonEnv(
  options: EnsureV2PythonEnvOptions & { envSpec: CheckEnvironmentSpec },
): Promise<V2PythonEnvInfo> {
  return ensureV2PythonEnv(options);
}
