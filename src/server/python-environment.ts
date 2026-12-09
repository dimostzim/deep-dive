// The board's Python environment, made with uv. It lives in the board folder and is created by the agent
// program when its first analysis needs it. The agent program's sandbox is the write boundary (no writes
// outside the board folder and the app's package cache folder); the board's uv command and Python command,
// written by the app before every run, keep normal invocations pointed at the board's Python environment,
// read no settings of the user's or of the board folder, keep their temporary files inside the board folder,
// and keep the packages that uv downloads in the package cache folder, shared by all boards. The Python
// itself comes from a folder of the app that no run can write, into which the app installs it with uv.

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { readCardRecordFields } from "../shared/card-record.ts";
import { makeRealFolder, writeFileWhole } from "./board-store.ts";
import { createFigureStylePythonModule, FIGURE_STYLE_LIB_FOLDER, FIGURE_STYLE_MODULE } from "./figure-style.ts";

/** The folder of the board folder that holds the board's Python environment, its temporary folder and the board's commands. */
export const PYTHON_FOLDER = "python";
/** The board's Python environment. */
export const PYTHON_ENVIRONMENT = `${PYTHON_FOLDER}/env`;
/** The board's uv command: uv, working on the board's Python environment only. */
export const UV_COMMAND = `${PYTHON_FOLDER}/uv`;
/** The board's Python command: the Python of the board's Python environment. */
export const PYTHON_COMMAND = `${PYTHON_FOLDER}/python`;
/** The shared figure style module written before every run outside python/env so uv venv --clear keeps it. */
export const FIGURE_STYLE_PATH = `${PYTHON_FOLDER}/${FIGURE_STYLE_LIB_FOLDER}/${FIGURE_STYLE_MODULE}.py`;
/** The Python version of every board's Python environment: not the newest, so that most packages have builds for it. */
export const PYTHON_VERSION = "3.12";
/** The name of the package cache folder in the app's data folder, beside its settings: runs may write to it. */
export const PACKAGE_CACHE_FOLDER_NAME = "package-cache";
/** The name of the folder in the app's data folder that holds the Pythons of the boards' environments: no run may write to it. */
export const PYTHONS_FOLDER_NAME = "python";
/** The lowest version of uv that knows every setting the board's uv command uses; an older uv on the PATH is passed over. */
const LOWEST_UV_VERSION = [0, 8, 0];
/** A package name as Python packaging writes it, in lower case: nothing that uv could read as an option, a file or an address. */
const PACKAGE_NAME_PATTERN = /^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/;
const PACKAGE_VERSION_PATTERN = /^[a-z0-9][a-z0-9.!+_-]*$/i;
const INSTALL_HINT = "Installing it with `brew install uv` also works.";
/** Lets a command write only into the board folder, the package cache folder and devices such as /dev/null; it does not stop other actions. */
const TRIM_SANDBOX_PROFILE = `(version 1)
(allow default)
(deny file-write* (require-not (require-any (subpath (param "BOARD")) (subpath (param "CACHE")) (subpath "/dev"))))`;

/** Where the app downloads its own copy of uv from, when it finds none on the machine. */
export interface UvDownload {
  version: string;
  /** A .tar.gz archive. */
  url: string;
  /** The SHA-256 of the archive, in hexadecimal. */
  sha256: string;
  /** The path of the uv program inside the archive. */
  archiveMember: string;
  timeoutMs: number;
}

const UV_VERSION = "0.11.16";
const UV_DOWNLOAD_TIMEOUT_MS = 120_000;
/** The archives of uv's official release, with the SHA-256 that the release publishes beside each. */
const PINNED_UV_ARCHIVES: Partial<Record<NodeJS.Architecture, { platform: string; sha256: string }>> = {
  arm64: { platform: "aarch64-apple-darwin", sha256: "2b25be1af546be330b340b0a76b99f989daa6d92678fdffb87438e661e9d88fb" },
  x64: { platform: "x86_64-apple-darwin", sha256: "6b91ae3de155f51bd1f5b74814821c79f016a176561f252cd9ddfb976939af2e" },
};

export class UvMissing extends Error {}

/** Where the app finds uv or puts its own copy, and where it keeps the package cache folder. */
export interface UvSetup {
  /** The folders searched for uv at the start of every run. */
  uvFolders: string[];
  /** The app's data folder, beside its settings: it holds the package cache folder, the Pythons and the app's own copy of uv. */
  dataFolder: string;
  uvDownload: UvDownload;
}

/** The pinned release of uv for this Mac's processor. */
export function pinUvDownload(): UvDownload {
  const archive = PINNED_UV_ARCHIVES[process.arch];
  if (archive === undefined) throw new Error(`No release of uv is pinned for the processor ${process.arch}.`);
  return {
    version: UV_VERSION,
    url: `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-${archive.platform}.tar.gz`,
    sha256: archive.sha256,
    archiveMember: `uv-${archive.platform}/uv`,
    timeoutMs: UV_DOWNLOAD_TIMEOUT_MS,
  };
}

/** The folders of the PATH, in which the app finds uv as it finds Claude Code and poppler. */
export function listUvFolders(): string[] {
  return (process.env.PATH ?? "").split(path.delimiter).filter((folder) => path.isAbsolute(folder));
}

/** The folder of the app's data folder that holds the app's own copy of this version of uv. */
export function nameUvCopyFolder(download: UvDownload): string {
  return `uv-${download.version}`;
}

/**
 * Returns the path of the first program named `uv` in the folders whose version is the lowest the app
 * needs or newer, or undefined when there is none.
 */
export async function findUv(folders: string[]): Promise<string | undefined> {
  for (const folder of folders) {
    const uv = path.join(folder, "uv");
    const stats = await lstat(uv).catch(() => undefined);
    if (stats === undefined) continue;
    // A link to uv, as Homebrew makes, is followed; a folder named uv is no program.
    const target = stats.isSymbolicLink() ? await realpath(uv).catch(() => undefined) : uv;
    if (target === undefined || !(await lstat(target)).isFile()) continue;
    if (!(await access(target, constants.X_OK).then(() => true, () => false))) continue;
    if (await isNewEnough(uv)) return uv;
  }
  return undefined;
}

/** Says whether `uv --version` names the lowest version the app needs or a newer one. */
async function isNewEnough(uv: string): Promise<boolean> {
  const printed = await promisify(execFile)(uv, ["--version"], { timeout: 10_000 }).catch(() => undefined);
  const version = /^uv (\d+)\.(\d+)\.(\d+)/.exec(printed?.stdout ?? "")?.slice(1).map(Number);
  if (version === undefined) return false;
  const differing = version.findIndex((part, index) => part !== LOWEST_UV_VERSION[index]);
  return differing === -1 || version[differing]! > LOWEST_UV_VERSION[differing]!;
}

/**
 * Downloads the archive, checks its SHA-256, and only then takes the uv program out of it and renames it
 * into the folder `nameUvCopyFolder` of the data folder. Returns the path of the program; throws
 * UvMissing, saying what failed, when the download or the check fails.
 */
export async function installUv(dataFolder: string, download: UvDownload, signal: AbortSignal): Promise<string> {
  const failed = (reason: string) => new UvMissing(`uv was not found, and downloading uv ${download.version} from ${download.url} failed: ${reason}. ${INSTALL_HINT}`);
  let archive: Buffer;
  try {
    const response = await fetch(download.url, { signal: AbortSignal.any([signal, AbortSignal.timeout(download.timeoutMs)]) });
    if (!response.ok) throw failed(`the server answered ${response.status}`);
    archive = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    if (error instanceof UvMissing) throw error;
    // fetch reports a refused connection, a failed name lookup or the timeout as a TypeError or a DOMException.
    throw failed(error instanceof Error ? (error.cause instanceof Error ? error.cause.message : error.message) : String(error));
  }
  if (createHash("sha256").update(archive).digest("hex") !== download.sha256) throw failed("the download does not have the expected SHA-256");

  await mkdir(dataFolder, { recursive: true });
  const copyFolder = await makeRealFolder(dataFolder, nameUvCopyFolder(download));
  const workFolder = await mkdtemp(path.join(dataFolder, ".uv-download-"));
  try {
    const archivePath = path.join(workFolder, "uv.tar.gz");
    await writeFile(archivePath, archive, { flag: "wx", mode: 0o600 });
    await promisify(execFile)("/usr/bin/tar", ["-xzf", archivePath, "-C", workFolder, download.archiveMember]);
    const program = path.join(workFolder, download.archiveMember);
    if (!(await lstat(program)).isFile()) throw failed(`${download.archiveMember} in the archive is not a file`);
    // The program is made executable only after the check, and does not depend on the mode in the archive.
    await chmod(program, 0o755);
    const uv = path.join(copyFolder, "uv");
    const inTheWay = await lstat(uv).catch(() => undefined);
    if (inTheWay !== undefined && !inTheWay.isFile()) throw failed(`"${uv}" is a folder or a link, so the program cannot be put there`);
    await rename(program, uv);
    return uv;
  } finally {
    await rm(workFolder, { recursive: true, force: true });
  }
}

/**
 * Installs Python ${PYTHON_VERSION}, unless it is there already, into the Pythons folder of the data folder,
 * which no run can write. uv reads no settings of the user's, keeps no download, and puts no command into
 * the user's folders. Once installed this takes a tenth of a second.
 */
export async function installPython(uv: string, dataFolder: string, signal: AbortSignal): Promise<void> {
  await mkdir(dataFolder, { recursive: true });
  const pythonsFolder = await makeRealFolder(dataFolder, PYTHONS_FOLDER_NAME);
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => KEPT_VARIABLE_PATTERN.test(name))),
    HOME: pythonsFolder,
    TMPDIR: pythonsFolder,
    UV_NO_CONFIG: "1",
    UV_NO_CACHE: "1",
    UV_PYTHON_INSTALL_DIR: pythonsFolder,
  };
  try {
    await promisify(execFile)(uv, ["python", "install", PYTHON_VERSION, "--no-bin"], { env, signal });
  } catch (error) {
    if (signal.aborted) throw error;
    const stderr = String((error as { stderr?: unknown }).stderr ?? "").trim();
    throw new Error(`Python ${PYTHON_VERSION} for the boards' Python environments could not be installed: ${stderr || (error as Error).message}`);
  }
}

/** Says whether the Pythons folder of the data folder holds no Python ${PYTHON_VERSION} yet, so that installing it takes a while. */
export async function lacksPython(dataFolder: string): Promise<boolean> {
  const names = await readdir(path.join(dataFolder, PYTHONS_FOLDER_NAME)).catch(() => []);
  return !names.some((name) => name.startsWith(`cpython-${PYTHON_VERSION}.`));
}

/**
 * Writes the board's uv command and the board's Python command into the board's python folder, which
 * must be a folder of its own and not a link, and makes the package cache folder, which must not be a
 * link either. The agent program's sandbox is the write boundary; these commands keep normal invocations
 * aimed at the board's Python environment, refuse to run when python/env or python/tmp is a link (links
 * deeper inside python/env are still stopped from writing outside by the agent sandbox, and the trim
 * recreates python/env before installing packages), and run without the variables of the shell that started
 * them, except the PATH, the language and the proxy settings, with the home folder and the temporary folder
 * in the board's python folder. The uv command reads no uv settings file, uses only the Pythons in the app's
 * Pythons folder and downloads none, puts files into an environment as clones of the cache or as copies,
 * never as links, and runs only `venv`, `venv --clear` and `pip` subcommands on the board's Python environment.
 */
export async function writeBoardCommands(boardFolder: string, uv: string, dataFolder: string): Promise<void> {
  await mkdir(dataFolder, { recursive: true });
  const packageCacheFolder = await makeRealFolder(dataFolder, PACKAGE_CACHE_FOLDER_NAME);
  const pythonsFolder = await makeRealFolder(dataFolder, PYTHONS_FOLDER_NAME);
  const pythonFolder = await makeRealFolder(boardFolder, PYTHON_FOLDER);
  const libFolder = await makeRealFolder(pythonFolder, FIGURE_STYLE_LIB_FOLDER);
  await writeFileWhole(path.join(boardFolder, UV_COMMAND), createUvCommandScript(uv, packageCacheFolder, pythonsFolder), 0o755);
  await writeFileWhole(path.join(boardFolder, PYTHON_COMMAND), createPythonCommandScript(), 0o755);
  await writeFileWhole(path.join(libFolder, `${FIGURE_STYLE_MODULE}.py`), createFigureStylePythonModule());
}

/** The variables that a command of the app keeps from the shell that started it: the PATH, the language and the proxy settings. */
const KEPT_VARIABLE_PATTERN = /^(PATH|LANG|LC_.*|TERM|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|http_proxy|https_proxy|all_proxy|no_proxy|SSL_CERT_FILE|SSL_CERT_DIR)$/;

/**
 * The start of both commands: finds its own folder, refuses to run when the environment or the temporary
 * folder is a link, and runs on without the variables of the shell that started it.
 */
function createCommandStart(purpose: string): string {
  return `#!/bin/sh
# ${purpose}, written by Deep Dive before every run.
folder=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P) || exit 2
if [ -L "$folder/env" ] || [ -L "$folder/tmp" ]; then
  printf '%s\\n' "${purpose} does not run: ${PYTHON_ENVIRONMENT} or ${PYTHON_FOLDER}/tmp is a link, which could lead to another folder." >&2
  exit 2
fi
for name in $(env | sed -n 's/^\\([A-Za-z_][A-Za-z0-9_]*\\)=.*/\\1/p'); do
  case "$name" in
    PATH|LANG|LC_*|TERM|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|http_proxy|https_proxy|all_proxy|no_proxy|SSL_CERT_FILE|SSL_CERT_DIR) ;;
    *) unset "$name" 2>/dev/null ;;
  esac
done
mkdir -p "$folder/tmp" || exit 2
export HOME="$folder/tmp" TMPDIR="$folder/tmp"
`;
}

function createUvCommandScript(uv: string, packageCacheFolder: string, pythonsFolder: string): string {
  const environment = `"$folder/env"`;
  return `${createCommandStart("The board's uv command")}export UV_NO_CONFIG=1 UV_MANAGED_PYTHON=1 UV_PYTHON_DOWNLOADS=never UV_LINK_MODE=clone
export UV_CACHE_DIR=${quoteForShell(path.join(packageCacheFolder, "uv"))} UV_PYTHON_INSTALL_DIR=${quoteForShell(pythonsFolder)}
uv=${quoteForShell(uv)}
refuse() { printf '%s\\n' "The board's uv command $1" >&2; exit 2; }
case "$1" in
  --version) exec "$uv" --version ;;
  venv)
    if [ $# -eq 1 ]; then exec "$uv" venv ${environment} --python ${PYTHON_VERSION}; fi
    if [ $# -eq 2 ] && [ "$2" = --clear ]; then exec "$uv" venv --clear ${environment} --python ${PYTHON_VERSION}; fi
    refuse "takes no argument for venv besides --clear: it always makes the board's Python environment, ${PYTHON_ENVIRONMENT}." ;;
  pip)
    case "$2" in install|uninstall|list|show|freeze|check|tree) ;; *) refuse "runs only uv pip install, uninstall, list, show, freeze, check and tree." ;; esac
    subcommand=$2
    shift 2
    # Everything after -- is a package for uv, so the options end there.
    for argument in "$@"; do
      case "$argument" in
        --) break ;;
        --system|--user|--break-system-packages|--target|--target=*|-t|--prefix|--prefix=*|--python|--python=*|-p|\\
        --config-file|--config-file=*|--cache-dir|--cache-dir=*|--link-mode|--link-mode=*|--no-managed-python|\\
        --directory|--directory=*|--project|--project=*)
          refuse "does not take $argument: it works on the board's Python environment only." ;;
        -[!-]?*) refuse "does not take $argument: write each short option by itself, and its value as the next argument." ;;
      esac
    done
    exec "$uv" pip "$subcommand" --python ${environment}/bin/python "$@" ;;
  *) refuse "runs only uv venv, uv venv --clear and uv pip." ;;
esac
`;
}

function createPythonCommandScript(): string {
  return `${createCommandStart("The board's Python command")}if [ -L "$folder/${FIGURE_STYLE_LIB_FOLDER}" ]; then
  printf '%s\\n' "The board's Python command does not run: ${PYTHON_FOLDER}/${FIGURE_STYLE_LIB_FOLDER} is a link, which could lead to another folder." >&2
  exit 2
fi
export PYTHONPATH="$folder/${FIGURE_STYLE_LIB_FOLDER}"
if [ ! -x "$folder/env/bin/python" ]; then
  printf '%s\\n' "The board's Python environment, ${PYTHON_ENVIRONMENT}, does not exist yet: create it with ${UV_COMMAND} venv." >&2
  exit 2
fi
exec "$folder/env/bin/python" "$@"
`;
}

/** How long an aborted restoration command waits after SIGTERM before its process group is killed with SIGKILL. */
const ABORT_KILL_GRACE_MS = 500;
/** How long the stderr pipe may stay open after the restoration process has exited, held by a stray child. */
const ABORT_PIPE_GRACE_MS = 200;

/**
 * Brings the board's Python environment, if it exists, to exactly the packages that the computed cards
 * of `records` name and their dependencies, which removes the packages that no computed card uses any
 * more: first at the versions the cards record, then, when those cannot be installed together, by name
 * only, and when that fails too, an empty environment, which an analysis can use. A package that the
 * cards record at different versions is installed at the version uv chooses; a name or version that is
 * not one is left out. Only ready-built packages are installed, so that no code of a package runs. It
 * uses the board's uv command, in a sandbox that lets it write only to the board folder and the package
 * cache folder, since a run may have changed both. Recreating the environment with `venv --clear` before
 * installing also removes any links left deeper inside `python/env`. With the packages in the cache this
 * takes well under a second. Aborting `signal` kills the running command's process group and propagates
 * the cancellation without trying another installation. Throws with uv's reason when the environment ends
 * up empty although the cards name packages.
 */
export async function trimPythonEnvironment(
  boardFolder: string,
  dataFolder: string,
  records: Record<string, unknown>[],
  signal: AbortSignal,
  onStart?: () => void,
): Promise<void> {
  if ((await lstat(path.join(boardFolder, PYTHON_ENVIRONMENT, "pyvenv.cfg")).catch(() => undefined)) === undefined) return;
  if (signal.aborted) throw abortError(signal);
  onStart?.();
  const realBoardFolder = await realpath(boardFolder);
  const realCacheFolder = await realpath(path.join(dataFolder, PACKAGE_CACHE_FOLDER_NAME));
  const sandboxArgs = ["-p", TRIM_SANDBOX_PROFILE, "-D", `BOARD=${realBoardFolder}`, "-D", `CACHE=${realCacheFolder}`, path.join(realBoardFolder, UV_COMMAND)];
  const runUv = (args: string[]) => runCommandWithAbort("/usr/bin/sandbox-exec", [...sandboxArgs, ...args], realBoardFolder, signal);
  const versions = listRecordedVersions(records);
  const pinned = [...versions].map(([name, recorded]) => (recorded.size === 1 ? `${name}==${[...recorded][0]}` : name));
  const byName = [...versions.keys()];
  let failure: unknown;
  for (const requirements of pinned.join() === byName.join() ? [pinned] : [pinned, byName]) {
    await runUv(["venv", "--clear"]);
    if (requirements.length === 0) return;
    try {
      await runUv(["pip", "install", "--quiet", "--only-binary", ":all:", "--", ...requirements]);
      return;
    } catch (error) {
      if (signal.aborted) throw error;
      failure = error;
    }
  }
  await runUv(["venv", "--clear"]);
  throw failure instanceof Error ? failure : new Error(String(failure));
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

/**
 * Runs a command in its own process group so that aborting `signal` terminates the command together with
 * any child processes it started, and resolves or rejects only once the process has ended.
 */
function runCommandWithAbort(command: string, args: string[], cwd: string, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, detached: true, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => (stderr += chunk));
    let killTimer: NodeJS.Timeout | undefined;
    let pipeTimer: NodeJS.Timeout | undefined;
    const killGroup = (sig: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, sig);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ESRCH" && code !== "EPERM") throw error;
      }
    };
    const onAbort = () => {
      killGroup("SIGTERM");
      killTimer ??= setTimeout(() => killGroup("SIGKILL"), ABORT_KILL_GRACE_MS);
      killTimer.unref();
    };
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
      clearTimeout(killTimer);
      clearTimeout(pipeTimer);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    child.once("exit", () => {
      clearTimeout(killTimer);
      // Reap any child left in the group (such as a shell child started before exit) so no orphan survives.
      killGroup("SIGKILL");
      pipeTimer = setTimeout(() => child.stderr!.destroy(), ABORT_PIPE_GRACE_MS);
      pipeTimer.unref();
    });
    child.once("error", (error) => {
      cleanup();
      reject(signal.aborted ? abortError(signal) : error);
    });
    child.once("close", (code, exitSignal) => {
      cleanup();
      if (signal.aborted) return reject(abortError(signal));
      if (code === 0) return resolve();
      // uv says on stderr why it failed; without stderr fall back to the exit code or signal.
      const reason = stderr.trim();
      reject(new Error(reason !== "" ? reason : `${command} exited with code ${code}${exitSignal ? ` (signal ${exitSignal})` : ""}`));
    });
  });
}

/**
 * The versions that the computed cards record, by package name in lower case, without Python, sorted by
 * name. A run writes the card records, so a name or a version that is not one is left out.
 */
function listRecordedVersions(records: Record<string, unknown>[]): Map<string, Set<string>> {
  const versions = new Map<string, Set<string>>();
  for (const record of records) {
    const { kind, packageVersions } = readCardRecordFields(record);
    if (kind !== "computed" || packageVersions === undefined) continue;
    for (const [name, version] of Object.entries(packageVersions)) {
      const key = name.toLowerCase();
      // The Python version is the environment's own, not a package.
      if (key === "python" || !PACKAGE_NAME_PATTERN.test(key) || !PACKAGE_VERSION_PATTERN.test(version)) continue;
      versions.set(key, (versions.get(key) ?? new Set()).add(version));
    }
  }
  return new Map([...versions].sort(([a], [b]) => a.localeCompare(b)));
}

function quoteForShell(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}
