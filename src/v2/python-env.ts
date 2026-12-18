// Managed, pinned Python environment builder for Deep Dive v2 data checks.
// Creates a read-only-compatible virtualenv under <pythonsFolder>/v2-env-<envLockHash>
// containing the locked scientific stack (numpy, pandas, scipy, matplotlib) plus a
// pre-warmed Matplotlib font cache, with zero silent fallback to system Python.

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { supportsFileCloning } from "../server/python-environment.ts";

const execFileAsync = promisify(execFile);

export const V2_PYTHON_PACKAGES = ["numpy", "pandas", "scipy", "matplotlib"] as const;
export const REQUIREMENTS_LOCK_FILE = "requirements.lock.txt";

const READY_MARKER_FILE = ".ready";
const MPL_CACHE_DIR_NAME = "mpl-cache";
const MAX_UV_BUFFER_BYTES = 10 * 1024 * 1024;
const UV_VENV_TIMEOUT_MS = 120_000;
const UV_INSTALL_TIMEOUT_MS = 300_000;
const MPL_PREWARM_TIMEOUT_MS = 60_000;

const KEPT_ENV_PATTERN =
  /^(PATH|LANG|LC_.*|TERM|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|http_proxy|https_proxy|all_proxy|no_proxy|SSL_CERT_FILE|SSL_CERT_DIR|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE|NODE_EXTRA_CA_CERTS)$/;

export interface EnsureV2PythonEnvOptions {
  uvPath: string;
  pythonsFolder: string;
  packageCacheFolder: string;
  basePythonPath: string;
  lockFilePath?: string;
  signal?: AbortSignal;
}

export interface V2PythonEnvInfo {
  pythonPath: string;
  envDir: string;
  envLockHash: string;
  mplCacheDir: string;
}

const inFlightBuilds = new Map<string, Promise<V2PythonEnvInfo>>();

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

function buildTrustedUvEnv(
  realPythonsFolder: string,
  realPackageCacheFolder: string,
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
  env.UV_CACHE_DIR = path.join(realPackageCacheFolder, "uv");
  env.UV_PYTHON_INSTALL_DIR = realPythonsFolder;
  env.UV_PYTHON_DOWNLOADS = "never";
  env.UV_LINK_MODE = linkMode;
  return env;
}

function buildPrewarmPythonEnv(workTempDir: string, mplCacheDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: workTempDir,
    TMPDIR: workTempDir,
    TEMP: workTempDir,
    TMP: workTempDir,
    MPLBACKEND: "Agg",
    MPLCONFIGDIR: mplCacheDir,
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

function waitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new Error("Aborted while waiting for v2 Python environment build"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new Error("Aborted while waiting for v2 Python environment build"));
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

async function isReadyV2Env(envDir: string, pythonPath: string, readyPath: string): Promise<boolean> {
  try {
    const [dirStat, readyStat] = await Promise.all([lstat(envDir), lstat(readyPath)]);
    if (!dirStat.isDirectory() || !readyStat.isFile()) {
      return false;
    }
    await access(pythonPath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function writeReadyMarkerAtomically(readyPath: string, payload: Record<string, unknown>): Promise<void> {
  const tmpPath = `${readyPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await rename(tmpPath, readyPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function buildV2PythonEnv(params: {
  uvPath: string;
  realPythonsFolder: string;
  realPackageCacheFolder: string;
  basePythonPath: string;
  lockFileContent: string;
  envDir: string;
  pythonPath: string;
  mplCacheDir: string;
  readyPath: string;
  envLockHash: string;
  signal?: AbortSignal;
}): Promise<V2PythonEnvInfo> {
  const {
    uvPath,
    realPythonsFolder,
    realPackageCacheFolder,
    basePythonPath,
    lockFileContent,
    envDir,
    pythonPath,
    mplCacheDir,
    readyPath,
    envLockHash,
    signal,
  } = params;

  if (await isReadyV2Env(envDir, pythonPath, readyPath)) {
    return { pythonPath, envDir, envLockHash, mplCacheDir };
  }

  // Delete any partial or corrupted environment directory that lacks a valid .ready marker.
  const existing = await lstat(envDir).catch(() => undefined);
  if (existing !== undefined) {
    await rm(envDir, { recursive: true, force: true });
  }

  const workTempDir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-env-"));
  try {
    // Write the already-read lock content to a real file outside app.asar so external `uv` can read it
    // in packaged Electron builds and installs the exact bytes that were hashed.
    const tempLockPath = path.join(workTempDir, REQUIREMENTS_LOCK_FILE);
    await writeFile(tempLockPath, lockFileContent, "utf8");

    const linkMode = (await supportsFileCloning(realPackageCacheFolder, realPythonsFolder)) ? "clone" : "copy";
    const uvEnv = buildTrustedUvEnv(realPythonsFolder, realPackageCacheFolder, workTempDir, linkMode);

    try {
      await execFileAsync(uvPath, ["venv", "--python", basePythonPath, envDir], {
        env: uvEnv,
        timeout: UV_VENV_TIMEOUT_MS,
        maxBuffer: MAX_UV_BUFFER_BYTES,
        ...(signal !== undefined ? { signal } : {}),
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      throw formatExecError(`create v2 Python virtualenv at "${envDir}"`, err, UV_VENV_TIMEOUT_MS);
    }

    try {
      await execFileAsync(
        uvPath,
        [
          "pip",
          "install",
          "--python",
          pythonPath,
          "--no-deps",
          "--only-binary",
          ":all:",
          "--compile-bytecode",
          "-r",
          tempLockPath,
        ],
        {
          env: uvEnv,
          timeout: UV_INSTALL_TIMEOUT_MS,
          maxBuffer: MAX_UV_BUFFER_BYTES,
          ...(signal !== undefined ? { signal } : {}),
        },
      );
    } catch (err) {
      if (signal?.aborted) throw err;
      throw formatExecError(`install pinned v2 Python packages (${envLockHash})`, err, UV_INSTALL_TIMEOUT_MS);
    }

    await mkdir(mplCacheDir, { recursive: true });
    try {
      await execFileAsync(
        pythonPath,
        ["-c", "import matplotlib.font_manager as fm; _ = fm.fontManager"],
        {
          env: buildPrewarmPythonEnv(workTempDir, mplCacheDir),
          timeout: MPL_PREWARM_TIMEOUT_MS,
          maxBuffer: MAX_UV_BUFFER_BYTES,
          ...(signal !== undefined ? { signal } : {}),
        },
      );
    } catch (err) {
      if (signal?.aborted) throw err;
      throw formatExecError(`pre-warm Matplotlib font cache at "${mplCacheDir}"`, err, MPL_PREWARM_TIMEOUT_MS);
    }

    await writeReadyMarkerAtomically(readyPath, {
      envLockHash,
      packages: V2_PYTHON_PACKAGES,
      createdAt: new Date().toISOString(),
    });

    return { pythonPath, envDir, envLockHash, mplCacheDir };
  } catch (err) {
    await rm(envDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  } finally {
    await rm(workTempDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Ensures the locked Deep Dive v2 Python environment exists under `<pythonsFolder>/v2-env-<hash>`
 * with a pre-warmed Matplotlib font cache. Concurrent calls for the same environment directory
 * share a single build, and ready environments return immediately without invoking `uv`.
 * Never falls back to system Python on failure.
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
  if (typeof options.packageCacheFolder !== "string" || options.packageCacheFolder.trim().length === 0) {
    throw new Error("packageCacheFolder must be a non-empty string");
  }
  if (typeof options.basePythonPath !== "string" || options.basePythonPath.trim().length === 0 || !path.isAbsolute(options.basePythonPath)) {
    throw new Error("basePythonPath must be a non-empty absolute path");
  }

  const lockPath = options.lockFilePath ?? (await resolveRequirementsLockPath());
  if (!lockPath) {
    throw new Error(`Could not locate ${REQUIREMENTS_LOCK_FILE} for Deep Dive v2 Python environment`);
  }

  const lockFileContent = await readFile(lockPath, "utf8");
  const envLockHash = createHash("sha256").update(lockFileContent, "utf8").digest("hex").slice(0, 16);

  await Promise.all([
    mkdir(options.pythonsFolder, { recursive: true }),
    mkdir(options.packageCacheFolder, { recursive: true }),
  ]);
  const [realPythonsFolder, realPackageCacheFolder] = await Promise.all([
    realpath(options.pythonsFolder),
    realpath(options.packageCacheFolder),
  ]);

  const envDir = path.join(realPythonsFolder, `v2-env-${envLockHash}`);
  const pythonPath = path.join(envDir, "bin", "python");
  const mplCacheDir = path.join(envDir, MPL_CACHE_DIR_NAME);
  const readyPath = path.join(envDir, READY_MARKER_FILE);

  // Fast path: already built and verified ready — return with zero uv calls.
  if (!inFlightBuilds.has(envDir) && (await isReadyV2Env(envDir, pythonPath, readyPath))) {
    return { pythonPath, envDir, envLockHash, mplCacheDir };
  }

  const existingBuild = inFlightBuilds.get(envDir);
  if (existingBuild) {
    return waitWithSignal(existingBuild, options.signal);
  }

  const buildPromise = buildV2PythonEnv({
    uvPath: options.uvPath,
    realPythonsFolder,
    realPackageCacheFolder,
    basePythonPath: options.basePythonPath,
    lockFileContent,
    envDir,
    pythonPath,
    mplCacheDir,
    readyPath,
    envLockHash,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  }).finally(() => {
    if (inFlightBuilds.get(envDir) === buildPromise) {
      inFlightBuilds.delete(envDir);
    }
  });

  inFlightBuilds.set(envDir, buildPromise);
  return buildPromise;
}
