// The board's Python environment, made with uv. It lives in the board folder and is created by the agent
// program when its first analysis needs it. The agent program's sandbox is the write boundary (no writes
// outside the board folder and the app's package cache folder); the board's uv command and Python command,
// written by the app before every run, keep normal invocations pointed at the board's Python environment,
// read no settings of the user's or of the board folder, keep their temporary files inside the board folder,
// and keep the packages that uv downloads in the package cache folder, shared by all boards. The Python
// itself comes from a folder of the app that no run can write, into which the app installs it with uv.

import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants, existsSync, realpathSync, statSync } from "node:fs";
import { access, chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  killGroup,
  killSnapshot,
  snapshotProcessTree,
  sweepAndKillProcessTree,
  terminateProcessTree,
  type ProcessTreeSnapshot,
} from "../agent-programs/agent-process.ts";
import { readCardRecordFields } from "../shared/card-record.ts";
import {
  ensureConfinedFolder,
  listConfinedDirectoryEntries,
  listConfinedFiles,
  makeRealFolder,
  readConfinedFileResult,
  readConfinedTextFile,
  removeConfinedTree,
  verifyConfinedPath,
  writeConfinedFile,
} from "./board-store.ts";
import { createFigureStylePythonModule, FIGURE_STYLE_LIB_FOLDER, FIGURE_STYLE_MODULE } from "./figure-style.ts";
import { bwrapInstallHint, findSystemCommand, mergeProgramPath, uvInstallHint } from "./platform.ts";

/** The folder of the board folder that holds the board's Python environment, its temporary folder and the board's commands. */
export const PYTHON_FOLDER = "python";
/** The board's Python environment. */
export const PYTHON_ENVIRONMENT = `${PYTHON_FOLDER}/env`;
/** The board's uv command: uv, working on the board's Python environment only. */
export const UV_COMMAND = `${PYTHON_FOLDER}/uv`;
/** The board's Python command: the Python of the board's Python environment. */
export const PYTHON_COMMAND = `${PYTHON_FOLDER}/python`;
/**
 * The board's background command, `python/background <log file> <script> [arguments]`: runs the board's Python
 * command on the script in a session of its own, which outlives the shell command that started it, with its output in
 * the log file and, once it ends, its exit code in `<log file>.exit`. What it started is recorded in `<log file>.pid`.
 */
export const BACKGROUND_COMMAND = `${PYTHON_FOLDER}/background`;
/** Added to the log file's name for the informational record of what the background command started: {"pid", "processGroup", "startedAt", "runId?"}. */
export const BACKGROUND_RECORD_EXTENSION = ".pid";
/** Subfolder under `work/targeted-runs/<runId>` through which `python/background` asks the app supervisor to launch scripts owned by that run. */
export const BACKGROUND_SUPERVISOR_DIR = ".background-requests";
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
/** Sensitive credential folders and regular files under the user's home folder hidden from Linux bwrap runs. */
const LINUX_SENSITIVE_HOME_DIRS = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".config/gh",
  ".codex",
  ".claude",
  ".gemini",
  ".cache/huggingface",
  ".docker",
  ".config/rclone",
  ".config/antigravity",
  ".t3",
] as const;
const LINUX_SENSITIVE_HOME_FILES = [
  ".claude.json",
  ".Xauthority",
  ".zsh_history",
  ".bash_history",
  ".netrc",
  ".git-credentials",
  ".npmrc",
  ".pypirc",
] as const;
/** Non-abortable signal used for lease cleanup so releasing an active guard always runs to completion. */
const NEVER_ABORT_SIGNAL = new AbortController().signal;

/** Lets a command write only into the board folder, the package cache folder and devices such as /dev/null; it does not stop other actions. */
export const WRITE_SANDBOX_PROFILE = `(version 1)
(allow default)
(deny file-write* (require-not (require-any (subpath (param "BOARD")) (subpath (param "CACHE")) (subpath "/dev"))))`;

/**
 * Hardened macOS Seatbelt profile applied to EVERY sandboxed command (both "write" and "analysis" kinds):
 * - Confines file writes to the board folder, package cache folder, and /dev.
 * - Denies SYS_setpgid (82) and SYS_setsid (147) so normal child processes stay in the command's process group
 *   while keeping posix_spawn allowed for os.system and runtime C compilation.
 * - Denies lsopen, appleevent-send, user-preference-write (cfprefsd / defaults write), and LaunchServices /
 *   Dock / pasteboard / distributed-notification Mach services so sandboxed code cannot escape via /usr/bin/open
 *   or write preference plists outside the board.
 * - Denies IPv4 loopback ((remote ip4 "localhost:*")) and all IPv6 outbound connections ((remote ip6 "*:*"))
 *   so analyses cannot reach Deep Dive's local API via 127.0.0.1, ::1, or IPv4-mapped ::ffff:127.0.0.1.
 *   (Never combine (remote ip "localhost:*") with (remote ip6 "*:*"), as Seatbelt drops the 127.0.0.1 deny.)
 * - Denies all outbound Unix domain sockets (tmux, ssh-agent, launchd sockets) except /private/var/run/mDNSResponder
 *   so DNS resolution and outbound internet access still work.
 * Per-invocation default-deny reads under $HOME (with explicit allowlist for needed runtime paths) and SSH_AUTH_SOCK
 * read denials are appended dynamically in `buildSandboxedCommand`.
 */
export const ANALYSIS_SANDBOX_PROFILE = `${WRITE_SANDBOX_PROFILE}
(deny syscall-unix (syscall-number 82 147))
(deny lsopen)
(deny appleevent-send)
(deny user-preference-write)
(deny user-preference-read)
(allow user-preference-read (preference-domain "kCFPreferencesAnyApplication"))
(deny mach-lookup
  (global-name "com.apple.coreservices.launchservicesd")
  (global-name-prefix "com.apple.coreservices.launchservices")
  (global-name-prefix "com.apple.lsd.")
  (global-name-prefix "com.apple.dock.")
  (global-name "com.apple.distributed_notifications@Uv3")
  (global-name "com.apple.distributed_notifications@1v3")
  (global-name "com.apple.pasteboard.1"))
(deny network-outbound (remote ip4 "localhost:*"))
(deny network-outbound (remote ip6 "*:*"))
(deny network-outbound (remote unix-socket))
(allow network-outbound (literal "/private/var/run/mDNSResponder"))`;

export type SandboxKind = "write" | "analysis";

export interface SandboxedCommand {
  command: string;
  args: string[];
  isBubblewrap: boolean;
}

export interface BuildSandboxedCommandOptions {
  platform?: NodeJS.Platform;
  bwrapPath?: string | null;
  homeDir?: string;
  pythonsFolder?: string;
  uvPath?: string;
  tmpDir?: string;
  sshAuthSock?: string | null;
}

export class SandboxUnavailableError extends Error {}

function tryRealpathSync(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

function isSameOrInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
}

function pathsOverlap(a: string, b: string): boolean {
  return isSameOrInside(a, b) || isSameOrInside(b, a);
}

function expandPathVariants(rawPaths: readonly (string | undefined)[]): string[] {
  const expanded = new Set<string>();
  for (const raw of rawPaths) {
    if (raw === undefined) continue;
    const trimmed = raw.trim();
    if (trimmed === "" || !path.isAbsolute(trimmed)) continue;
    expanded.add(path.resolve(trimmed));
    if (existsSync(trimmed)) expanded.add(tryRealpathSync(trimmed));
  }
  return [...expanded];
}

function overlapsAny(candidate: string, protectedPaths: readonly string[]): boolean {
  return protectedPaths.some((protectedPath) => pathsOverlap(candidate, protectedPath));
}

function isUnderTmpOrRun(target: string): boolean {
  return isSameOrInside(target, "/tmp") || isSameOrInside(target, "/run");
}

function tryExistingRealDir(target: string): string | undefined {
  try {
    const resolved = realpathSync(target);
    return statSync(resolved).isDirectory() ? resolved : undefined;
  } catch {
    return undefined;
  }
}

function tryExistingRealFile(target: string): string | undefined {
  try {
    const resolved = realpathSync(target);
    return statSync(resolved).isFile() ? resolved : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Wraps `command` and `args` in an OS-backed sandbox confining writes to `realBoardFolder`,
 * `realCacheFolder` (when given), and `/dev`: macOS `/usr/bin/sandbox-exec` (always applying the full
 * hardened profile plus default-deny `$HOME` reads with explicit runtime-path allowlists for both
 * `"write"` and `"analysis"` kinds), or Linux `bwrap` (bubblewrap) with read-only root `/`, isolated
 * `/run`, `/tmp`, and IPC (`--tmpfs /run --tmpfs /tmp --unshare-ipc`), hidden credential folders and files
 * under `$HOME`, writable bind mounts for the board and cache folders, and a dedicated PID namespace
 * (`--unshare-pid --die-with-parent`) so all descendants are reaped on exit, Stop, or shutdown. Refuses
 * with `SandboxUnavailableError` rather than running unsandboxed.
 */
export function buildSandboxedCommand(
  _kind: SandboxKind,
  realBoardFolder: string,
  realCacheFolder: string | undefined,
  command: string,
  args: string[],
  options: BuildSandboxedCommandOptions = {},
): SandboxedCommand {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? homedir();
  const realHomeDir = existsSync(homeDir) ? tryRealpathSync(homeDir) : path.resolve(homeDir);
  const protectedPaths = expandPathVariants([
    realBoardFolder,
    realCacheFolder,
    options.pythonsFolder,
    options.uvPath,
    options.tmpDir,
  ]);

  if (platform === "darwin") {
    let profile = ANALYSIS_SANDBOX_PROFILE;
    const params: string[] = [
      "-D",
      `BOARD=${realBoardFolder}`,
      "-D",
      `CACHE=${realCacheFolder ?? realBoardFolder}`,
      "-D",
      `HOME_DIR=${realHomeDir}`,
    ];
    // Default-deny reads under $HOME; keep file-read-metadata allowed so realpath/getcwd/stat work on
    // ancestor directories when the board, cache, pythons, or uv live under $HOME.
    profile += `\n(deny file-read* (subpath (param "HOME_DIR")))`;
    profile += `\n(allow file-read-metadata)`;

    const homeVariants = new Set<string>([path.resolve(homeDir), realHomeDir]);
    const isInsideHome = (candidate: string): boolean => [...homeVariants].some((home) => isSameOrInside(candidate, home));
    const allowedReadSubpaths = new Set<string>();
    const allowedReadLiterals = new Set<string>();

    const addAllowedSubpath = (raw: string | undefined) => {
      if (raw === undefined) return;
      for (const variant of expandPathVariants([raw])) {
        if (variant === "/" || homeVariants.has(variant)) continue;
        if (!isInsideHome(variant)) continue;
        allowedReadSubpaths.add(variant);
      }
    };

    const addAllowedExecutableDir = (raw: string | undefined) => {
      if (raw === undefined) return;
      for (const variant of expandPathVariants([raw])) {
        if (!isInsideHome(variant)) continue;
        const parent = path.dirname(variant);
        if (parent === "/" || homeVariants.has(parent)) {
          if (variant !== "/" && !homeVariants.has(variant)) {
            allowedReadLiterals.add(variant);
          }
        } else {
          allowedReadSubpaths.add(parent);
        }
      }
    };

    addAllowedSubpath(realBoardFolder);
    addAllowedSubpath(realCacheFolder);
    addAllowedSubpath(options.pythonsFolder);
    addAllowedSubpath(options.tmpDir);
    addAllowedExecutableDir(options.uvPath);
    addAllowedExecutableDir(command);

    let allowSubpathIndex = 0;
    for (const allowPath of allowedReadSubpaths) {
      const paramName = `ALLOW_READ_${allowSubpathIndex++}`;
      params.push("-D", `${paramName}=${allowPath}`);
      profile += `\n(allow file-read* (subpath (param "${paramName}")))`;
    }
    let allowLiteralIndex = 0;
    for (const allowPath of allowedReadLiterals) {
      const paramName = `ALLOW_READ_FILE_${allowLiteralIndex++}`;
      params.push("-D", `${paramName}=${allowPath}`);
      profile += `\n(allow file-read* (literal (param "${paramName}")))`;
    }

    const rawSshSock = options.sshAuthSock === undefined ? process.env.SSH_AUTH_SOCK : options.sshAuthSock;
    if (typeof rawSshSock === "string" && path.isAbsolute(rawSshSock.trim())) {
      const sockVariants = expandPathVariants([rawSshSock]).filter((sockPath) => !overlapsAny(sockPath, protectedPaths));
      let sockIndex = 0;
      for (const sockPath of sockVariants) {
        const paramName = `SSH_SOCK_${sockIndex++}`;
        params.push("-D", `${paramName}=${sockPath}`);
        profile += `\n(deny network-outbound (literal (param "${paramName}")))`;
        profile += `\n(deny file-read* (literal (param "${paramName}")))`;
      }
    }
    return {
      command: "/usr/bin/sandbox-exec",
      args: ["-p", profile, ...params, command, ...args],
      isBubblewrap: false,
    };
  }
  if (platform === "linux") {
    const bwrap =
      options.bwrapPath === undefined
        ? findSystemCommand("bwrap", ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"])
        : (options.bwrapPath ?? undefined);
    if (bwrap === undefined) {
      throw new SandboxUnavailableError(
        `The Linux write sandbox requires bubblewrap (bwrap), which was not found. ${bwrapInstallHint()}`,
      );
    }
    const bwrapArgs: string[] = [
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--tmpfs",
      "/run",
      "--tmpfs",
      "/tmp",
      "--unshare-ipc",
    ];

    // Preserve DNS resolution on systemd-resolved Linux hosts where /etc/resolv.conf symlinks into /run/systemd/resolve/,
    // without exposing /run/user/$UID or any systemd/D-Bus sockets.
    if (platform === process.platform) {
      try {
        const resolvedResolv = realpathSync("/etc/resolv.conf");
        if (
          isSameOrInside(resolvedResolv, "/run") &&
          !isSameOrInside(resolvedResolv, "/run/user") &&
          statSync(resolvedResolv).isFile()
        ) {
          bwrapArgs.push("--ro-bind", resolvedResolv, resolvedResolv);
        }
      } catch {
        // /etc/resolv.conf is absent or does not live under /run.
      }
    }

    // Re-expose read-only runtime inputs that live under /tmp or /run (shadowed by --tmpfs /tmp / --tmpfs /run).
    const roMounts = new Set<string>();
    const writableTargets = expandPathVariants([realBoardFolder, realCacheFolder]);
    const maybeAddRoMount = (target: string) => {
      const normalized = path.resolve(target);
      if (normalized === "/tmp" || normalized === "/run" || !isUnderTmpOrRun(normalized)) return;
      if (overlapsAny(normalized, writableTargets)) return;
      roMounts.add(normalized);
    };
    if (options.pythonsFolder !== undefined && options.pythonsFolder.trim() !== "") {
      for (const variant of expandPathVariants([options.pythonsFolder])) {
        maybeAddRoMount(variant);
      }
    }
    if (options.uvPath !== undefined && options.uvPath.trim() !== "") {
      for (const variant of expandPathVariants([options.uvPath])) {
        const parent = path.dirname(variant);
        if (parent !== "/tmp" && parent !== "/run" && isUnderTmpOrRun(parent) && !overlapsAny(parent, writableTargets)) {
          maybeAddRoMount(parent);
        } else {
          maybeAddRoMount(variant);
        }
      }
    }
    for (const roPath of roMounts) {
      bwrapArgs.push("--ro-bind", roPath, roPath);
    }

    bwrapArgs.push("--bind", realBoardFolder, realBoardFolder);
    if (realCacheFolder !== undefined && realCacheFolder !== realBoardFolder) {
      bwrapArgs.push("--bind", realCacheFolder, realCacheFolder);
    }
    if (options.tmpDir !== undefined && options.tmpDir.trim() !== "") {
      const realTmp = existsSync(options.tmpDir) ? tryRealpathSync(options.tmpDir) : path.resolve(options.tmpDir);
      if (
        realTmp !== "/tmp" &&
        realTmp !== "/run" &&
        isUnderTmpOrRun(realTmp) &&
        !isSameOrInside(realTmp, realBoardFolder) &&
        (realCacheFolder === undefined || !isSameOrInside(realTmp, realCacheFolder))
      ) {
        bwrapArgs.push("--bind", realTmp, realTmp);
      }
    }

    // Hide existing sensitive credential folders and regular files under $HOME unless they overlap runtime paths.
    const hiddenCredDirs = new Set<string>();
    for (const rel of LINUX_SENSITIVE_HOME_DIRS) {
      const credPath = path.join(homeDir, rel);
      const realCredDir = tryExistingRealDir(credPath);
      if (realCredDir === undefined) continue;
      if (realCredDir === "/" || realCredDir === path.resolve(homeDir) || realCredDir === realHomeDir) continue;
      if (overlapsAny(path.resolve(credPath), protectedPaths) || overlapsAny(realCredDir, protectedPaths)) continue;
      hiddenCredDirs.add(realCredDir);
    }
    for (const credDir of hiddenCredDirs) {
      bwrapArgs.push("--tmpfs", credDir, "--remount-ro", credDir);
    }

    const hiddenCredFiles = new Set<string>();
    for (const rel of LINUX_SENSITIVE_HOME_FILES) {
      const credPath = path.join(homeDir, rel);
      const realCredFile = tryExistingRealFile(credPath);
      if (realCredFile === undefined) continue;
      if (realCredFile === "/" || realCredFile === path.resolve(homeDir) || realCredFile === realHomeDir) continue;
      if (overlapsAny(path.resolve(credPath), protectedPaths) || overlapsAny(realCredFile, protectedPaths)) continue;
      hiddenCredFiles.add(realCredFile);
    }
    for (const credFile of hiddenCredFiles) {
      bwrapArgs.push("--ro-bind", "/dev/null", credFile);
    }

    // Remount the private /run and /tmp tmpfs mountpoints read-only after child bind mounts are in place
    // (--remount-ro is non-recursive, so realBoardFolder/realCacheFolder/tmpDir remain writable while
    // /tmp, /run, and any intermediate parent directories created inside them stay strictly read-only).
    bwrapArgs.push(
      "--remount-ro",
      "/run",
      "--remount-ro",
      "/tmp",
      "--unshare-pid",
      "--die-with-parent",
      "--chdir",
      realBoardFolder,
      "--",
      command,
      ...args,
    );
    return { command: bwrap, args: bwrapArgs, isBubblewrap: true };
  }
  throw new SandboxUnavailableError(`No OS-backed write sandbox is available on ${platform}.`);
}

/** Subfolder inside the read-only Pythons folder holding per-board active-analysis guard files that neither runs nor analyses can modify. */
const ACTIVE_ANALYSES_GUARD_FOLDER = ".active-analyses";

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
const PINNED_UV_ARCHIVES: Partial<Record<NodeJS.Platform, Partial<Record<NodeJS.Architecture, { platform: string; sha256: string }>>>> = {
  darwin: {
    arm64: { platform: "aarch64-apple-darwin", sha256: "2b25be1af546be330b340b0a76b99f989daa6d92678fdffb87438e661e9d88fb" },
    x64: { platform: "x86_64-apple-darwin", sha256: "6b91ae3de155f51bd1f5b74814821c79f016a176561f252cd9ddfb976939af2e" },
  },
  linux: {
    x64: { platform: "x86_64-unknown-linux-gnu", sha256: "74947fe2c03315cf07e82ab3acc703eddef01aba4d5232a98e4c6825ec116131" },
    arm64: { platform: "aarch64-unknown-linux-gnu", sha256: "8c9d0f0ee98166ae6ab198747519ba6f25db29d185bd2ae5960ecebc91a5c22a" },
  },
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

/** The pinned release of uv for this system and processor. */
export function pinUvDownload(platform: NodeJS.Platform = process.platform, arch: NodeJS.Architecture = process.arch): UvDownload {
  const archive = PINNED_UV_ARCHIVES[platform]?.[arch];
  if (archive === undefined) throw new Error(`No release of uv is pinned for ${platform}/${arch}.`);
  return {
    version: UV_VERSION,
    url: `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-${archive.platform}.tar.gz`,
    sha256: archive.sha256,
    archiveMember: `uv-${archive.platform}/uv`,
    timeoutMs: UV_DOWNLOAD_TIMEOUT_MS,
  };
}

/** The folders of the PATH plus standard platform install folders, in which the app finds uv as it finds Claude Code and poppler. */
export function listUvFolders(): string[] {
  return (mergeProgramPath(process.env).PATH ?? "").split(path.delimiter).filter((folder) => path.isAbsolute(folder));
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
  const printed = await promisify(execFile)(uv, ["--version"], {
    timeout: 10_000,
    env: sanitizePythonCommandEnv(process.env),
  }).catch(() => undefined);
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
  const failed = (reason: string) => new UvMissing(`uv was not found, and downloading uv ${download.version} from ${download.url} failed: ${reason}. ${uvInstallHint()}`);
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
    const tar = findSystemCommand("tar", ["/usr/bin/tar", "/bin/tar"]) ?? "tar";
    await promisify(execFile)(tar, ["-xzf", archivePath, "-C", workFolder, download.archiveMember]);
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
  return !names.some((name) => name.startsWith(`cpython-${PYTHON_VERSION}.`) || name.startsWith(`cpython-${PYTHON_VERSION}-`));
}

const cloneSupportByDevice = new Map<number, boolean>();

/**
 * Checks whether the filesystem supports copy-on-write file cloning between `sourceFolder` and `targetFolder`
 * using `cp -c` (APFS `clonefile` on macOS) or `cp --reflink=always` (`FICLONE` on Linux Btrfs/XFS).
 * When cloning is unsupported (for example on Linux ext4, tmpfs, NFS, or across different filesystems),
 * `uv` must use `copy` rather than `clone`, because `UV_LINK_MODE=clone` falls back to hardlinks on ext4,
 * sharing inodes between a board's environment and the shared package cache.
 */
export async function supportsFileCloning(sourceFolder: string, targetFolder: string): Promise<boolean> {
  const [sourceStat, targetStat] = await Promise.all([stat(sourceFolder), stat(targetFolder)]);
  if (sourceStat.dev !== targetStat.dev) return false;
  const cached = cloneSupportByDevice.get(sourceStat.dev);
  if (cached !== undefined) return cached;
  const token = randomBytes(6).toString("hex");
  const probeSource = path.join(sourceFolder, `.deep-dive-clone-probe-${process.pid}-${token}`);
  const probeTarget = path.join(targetFolder, `.deep-dive-clone-probe-${process.pid}-${token}`);
  let supported = false;
  try {
    await writeFile(probeSource, "x", { flag: "wx" });
    const cp = findSystemCommand("cp", ["/bin/cp", "/usr/bin/cp"]) ?? "cp";
    const cpArgs = process.platform === "darwin" ? ["-c", probeSource, probeTarget] : ["--reflink=always", probeSource, probeTarget];
    await promisify(execFile)(cp, cpArgs, { timeout: 5000 });
    supported = true;
  } catch {
    supported = false;
  } finally {
    await Promise.all([rm(probeSource, { force: true }).catch(() => {}), rm(probeTarget, { force: true }).catch(() => {})]);
  }
  cloneSupportByDevice.set(sourceStat.dev, supported);
  return supported;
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
  const pythonFolder = await ensureConfinedFolder(boardFolder, [PYTHON_FOLDER]);
  await ensureConfinedFolder(boardFolder, [PYTHON_FOLDER, FIGURE_STYLE_LIB_FOLDER]);
  const activeGuardFile = activeAnalysisGuardPath(await realpath(pythonsFolder), await realpath(boardFolder));
  const linkMode = (await supportsFileCloning(packageCacheFolder, pythonFolder)) ? "clone" : "copy";
  await writeConfinedFile(
    boardFolder,
    [PYTHON_FOLDER],
    "uv",
    createUvCommandScript(uv, packageCacheFolder, pythonsFolder, activeGuardFile, linkMode),
    0o755,
  );
  await writeConfinedFile(boardFolder, [PYTHON_FOLDER], "python", createPythonCommandScript(), 0o755);
  await writeConfinedFile(boardFolder, [PYTHON_FOLDER], path.basename(BACKGROUND_COMMAND), createBackgroundCommandScript(), 0o755);
  await writeConfinedFile(
    boardFolder,
    [PYTHON_FOLDER, FIGURE_STYLE_LIB_FOLDER],
    `${FIGURE_STYLE_MODULE}.py`,
    createFigureStylePythonModule(),
    0o644,
  );
}

/** Stable filename for the per-board guard file under `<dataFolder>/python/.active-analyses`. */
function activeAnalysisGuardKey(realBoardFolder: string): string {
  return createHash("sha256").update(realBoardFolder).digest("hex");
}

/** Path of the app-owned, read-only guard file indicating that at least one background analysis is using this board's python/env. */
function activeAnalysisGuardPath(realPythonsFolder: string, realBoardFolder: string): string {
  return path.join(realPythonsFolder, ACTIVE_ANALYSES_GUARD_FOLDER, activeAnalysisGuardKey(realBoardFolder));
}

/** The variables that a command of the app keeps from the shell that started it: the PATH, the language and the proxy settings. */
const KEPT_VARIABLE_PATTERN = /^(PATH|LANG|LC_.*|TERM|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|http_proxy|https_proxy|all_proxy|no_proxy|SSL_CERT_FILE|SSL_CERT_DIR)$/;

/** Allowlist of safe runtime, locale, Python, uv, and proxy variables forwarded when spawning board `python/python` or `python/uv`. */
const SANITIZED_PYTHON_ENV_PATTERN =
  /^(PATH|HOME|USER|LOGNAME|TMPDIR|LANG|LC_.*|TERM|TZ|UV_.*|VIRTUAL_ENV|PYTHON.*|MPLCONFIGDIR|XDG_CACHE_HOME|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|http_proxy|https_proxy|all_proxy|no_proxy|SSL_CERT_FILE|SSL_CERT_DIR|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE|NODE_EXTRA_CA_CERTS)$/;

/** Constructs a minimal allowlisted environment for spawning board `python/python` and `python/uv`, stripping secrets and agent sockets. */
export function sanitizePythonCommandEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(baseEnv)) {
    if (value !== undefined && SANITIZED_PYTHON_ENV_PATTERN.test(name)) {
      sanitized[name] = value;
    }
  }
  return sanitized;
}

/**
 * Builds the locked-down environment for invoking the app's trusted `uv` binary directly (without
 * executing the agent-writable `<board>/python/uv` script), stripping inherited Python/uv steering
 * variables and explicitly pinning uv to the board's temp folder, shared cache, and app Pythons folder.
 */
function createTrustedUvEnv(
  realCacheFolder: string,
  realPythonsFolder: string | undefined,
  tmpDir: string,
  linkMode: "clone" | "copy",
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(sanitizePythonCommandEnv(baseEnv))) {
    if (value === undefined) continue;
    if (name === "VIRTUAL_ENV" || name === "XDG_CACHE_HOME" || name.startsWith("UV_") || name.startsWith("PYTHON")) {
      continue;
    }
    env[name] = value;
  }
  env.HOME = tmpDir;
  env.TMPDIR = tmpDir;
  env.UV_NO_CONFIG = "1";
  env.UV_MANAGED_PYTHON = "1";
  env.UV_PYTHON_DOWNLOADS = "never";
  env.UV_LINK_MODE = linkMode;
  env.UV_CACHE_DIR = path.join(realCacheFolder, "uv");
  if (realPythonsFolder !== undefined) {
    env.UV_PYTHON_INSTALL_DIR = realPythonsFolder;
  }
  return env;
}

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

function createUvCommandScript(uv: string, packageCacheFolder: string, pythonsFolder: string, activeGuardFile: string, linkMode: "clone" | "copy"): string {
  const environment = `"$folder/env"`;
  return `${createCommandStart("The board's uv command")}export UV_NO_CONFIG=1 UV_MANAGED_PYTHON=1 UV_PYTHON_DOWNLOADS=never UV_LINK_MODE=${linkMode}
export UV_CACHE_DIR=${quoteForShell(path.join(packageCacheFolder, "uv"))} UV_PYTHON_INSTALL_DIR=${quoteForShell(pythonsFolder)}
uv=${quoteForShell(uv)}
active_guard=${quoteForShell(activeGuardFile)}
refuse() { printf '%s\\n' "The board's uv command $1" >&2; exit 2; }
case "$1" in
  --version) exec "$uv" --version ;;
  venv)
    if [ $# -eq 1 ]; then
      if [ -f "$active_guard" ] && [ -e ${environment} ]; then refuse "refuses venv while a background analysis is running on this board."; fi
      exec "$uv" venv ${environment} --python ${PYTHON_VERSION}
    fi
    if [ $# -eq 2 ] && [ "$2" = --clear ]; then
      if [ -f "$active_guard" ]; then refuse "refuses venv --clear while a background analysis is running on this board."; fi
      exec "$uv" venv --clear ${environment} --python ${PYTHON_VERSION}
    fi
    refuse "takes no argument for venv besides --clear: it always makes the board's Python environment, ${PYTHON_ENVIRONMENT}." ;;
  pip)
    case "$2" in install|uninstall|list|show|freeze|check|tree) ;; *) refuse "runs only uv pip install, uninstall, list, show, freeze, check and tree." ;; esac
    subcommand=$2
    shift 2
    if [ "$subcommand" = uninstall ] && [ -f "$active_guard" ]; then
      refuse "refuses pip uninstall while a background analysis is running on this board."
    fi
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
      if [ "$subcommand" = install ] && [ -f "$active_guard" ]; then
        case "$argument" in
          --upgrade|-U|--reinstall|--force-reinstall|-P|--upgrade-package|--upgrade-package=*|--reinstall-package|--reinstall-package=*|--exact)
            refuse "refuses $argument while a background analysis is running on this board." ;;
        esac
      fi
    done
    if [ "$subcommand" = install ] && [ -f "$active_guard" ] && [ -x ${environment}/bin/python ]; then
      constraints=$(mktemp "$folder/tmp/active-constraints.XXXXXX") || exit 1
      if ! "$uv" pip freeze --python ${environment}/bin/python > "$constraints"; then
        rm -f "$constraints"
        exit 1
      fi
      "$uv" pip install --python ${environment}/bin/python --constraint "$constraints" "$@"
      status=$?
      rm -f "$constraints"
      exit $status
    fi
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

/**
 * The board's background command. Its launcher, a Python of its own, leaves the session and the output of the shell
 * command that started it, so that the command returns at once and an agent program that kills that command's
 * processes when it returns leaves the launcher alone; the launcher waits for the script and writes its exit code.
 */
function createBackgroundCommandScript(): string {
  const launcher = [
    "import json, os, subprocess, sys, time",
    "python, log_path, *arguments = sys.argv[1:]",
    'exit_path = log_path + ".exit"',
    `record_path = log_path + "${BACKGROUND_RECORD_EXTENSION}"`,
    'log = open(log_path, "w")',
    "if os.path.exists(exit_path): os.remove(exit_path)",
    "ready_r, ready_w = os.pipe()",
    "started_at = time.time()",
    "pid = os.fork()",
    "if pid == 0:",
    "    os.setsid()",
    "    os.close(ready_r)",
    "    os.close(ready_w)",
    // The shell command's output stays open while any process holds it, so the launcher lets go of it.
    '    devnull = os.open(os.devnull, os.O_RDONLY)',
    "    os.dup2(devnull, 0)",
    "    os.dup2(log.fileno(), 1)",
    "    os.dup2(log.fileno(), 2)",
    "    status = subprocess.call([python, *arguments])",
    '    with open(exit_path + ".tmp", "w") as exit_file: exit_file.write(f"{status}\\n")',
    '    os.replace(exit_path + ".tmp", exit_path)',
    "    os._exit(0)",
    "os.close(ready_w)",
    "os.read(ready_r, 1)",
    "os.close(ready_r)",
    // Written after setsid and before the command returns, so the run can stop what it started at once.
    'with open(record_path + ".tmp", "w") as record_file: json.dump({"pid": pid, "processGroup": pid, "startedAt": started_at}, record_file)',
    'os.replace(record_path + ".tmp", record_path)',
    'print(f"Started in the background: its output goes to {log_path}, and its exit code to {exit_path} once it ends.")',
  ].join("\n");
  return `#!/bin/sh
# The board's background command, written by Deep Dive before every run.
if [ "$#" -lt 2 ]; then
  printf '%s\\n' "Usage: ${BACKGROUND_COMMAND} <log file> <script> [arguments]" >&2
  exit 2
fi
folder=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P) || exit 2
board_folder=$(dirname -- "$folder")
log_arg=$1
rel_log=$log_arg
case "$rel_log" in
  /*)
    log_dir=$(dirname -- "$rel_log")
    log_base=$(basename -- "$rel_log")
    if [ -d "$log_dir" ]; then
      real_log_dir=$(CDPATH= cd -- "$log_dir" && pwd -P) && rel_log="$real_log_dir/$log_base"
    fi
    case "$rel_log" in
      "$board_folder"/*) rel_log=\${rel_log#"$board_folder"/} ;;
    esac
    ;;
  ./*) rel_log=\${rel_log#./} ;;
esac
req_dir=""
case "$rel_log" in
  work/analyses/*/runs/*/*)
    rest=\${rel_log#work/analyses/*/runs/}
    run_id=\${rest%%/*}
    if [ -d "$board_folder/work/targeted-runs/$run_id/${BACKGROUND_SUPERVISOR_DIR}" ]; then
      req_dir="$board_folder/work/targeted-runs/$run_id/${BACKGROUND_SUPERVISOR_DIR}"
    fi
    ;;
  work/targeted-runs/*/*)
    rest=\${rel_log#work/targeted-runs/}
    run_id=\${rest%%/*}
    if [ -d "$board_folder/work/targeted-runs/$run_id/${BACKGROUND_SUPERVISOR_DIR}" ]; then
      req_dir="$board_folder/work/targeted-runs/$run_id/${BACKGROUND_SUPERVISOR_DIR}"
    fi
    ;;
esac
active_count=0
only_req_dir=""
for candidate in "$board_folder"/work/targeted-runs/*/${BACKGROUND_SUPERVISOR_DIR}; do
  if [ -d "$candidate" ]; then
    only_req_dir=$candidate
    active_count=$((active_count + 1))
  fi
done
if [ -z "$req_dir" ]; then
  if [ "$active_count" -eq 1 ]; then
    req_dir=$only_req_dir
  elif [ "$active_count" -gt 1 ]; then
    printf '%s\\n' "${BACKGROUND_COMMAND} needs a log path inside your run folder while multiple specs are running." >&2
    exit 2
  fi
fi
if [ -n "$req_dir" ]; then
  tmp_req=$(mktemp "$req_dir/req.XXXXXX") || exit 1
  if ! printf '%s\\0' "$@" > "$tmp_req"; then
    rm -f "$tmp_req"
    exit 1
  fi
  req_file="$tmp_req.req"
  res_file="$tmp_req.res"
  if ! mv "$tmp_req" "$req_file"; then
    rm -f "$tmp_req"
    exit 1
  fi
  i=0
  while [ "$i" -lt 400 ] && [ ! -f "$res_file" ]; do
    sleep 0.05
    i=$((i + 1))
  done
  if [ ! -f "$res_file" ]; then
    rm -f "$req_file"
    printf '%s\\n' "The board's background command timed out waiting for the app supervisor." >&2
    exit 1
  fi
  status=$(sed -n '1p' "$res_file")
  body=$(sed '1d' "$res_file")
  rm -f "$res_file" "$req_file"
  if [ "$status" = "0" ]; then
    printf '%s\\n' "$body"
    exit 0
  fi
  printf '%s\\n' "$body" >&2
  exit "\${status:-1}"
fi
exec "$folder/python" -c '${launcher}' "$folder/python" "$@"
`;
}

/**
 * Kills each process group that the board's background command started with its log in the board-relative `folder`,
 * as recorded next to the log, when the record was made at or after `notBefore` and its process is still that
 * launcher: alive, leading its process group, running the board's own Python command, and started no later than the
 * record says. So a process that the app did not start, such as a viewer the user opened on a saved file, is never killed.
 */
export async function stopBackgroundScripts(boardFolder: string, folder: string, notBefore: Date): Promise<void> {
  if ((await verifyConfinedPath(boardFolder, folder)) === undefined) return;
  const boardPythonCommand = path.join(await realpath(boardFolder), PYTHON_COMMAND);
  const folderSegments = folder.split("/");
  for (const file of await listConfinedFiles(boardFolder, folderSegments)) {
    if (!file.endsWith(BACKGROUND_RECORD_EXTENSION)) continue;
    const record = parseBackgroundRecord(await readConfinedTextFile(boardFolder, file.split("/"), 1024));
    if (record === undefined || record.startedAt * 1000 < notBefore.getTime()) continue;
    const running = readProcess(record.pid);
    if (running === undefined || running.processGroup !== record.processGroup || !running.args.includes(boardPythonCommand)) continue;
    // The process's start is known to the second; reject both a reused pid started later and an older process.
    const startDeltaMs = running.startedAt - record.startedAt * 1000;
    if (startDeltaMs > 2000 || startDeltaMs < -5000) continue;
    const snapshot = snapshotProcessTree([record.pid], [record.pid]);
    killSnapshot(record.pid, snapshot, true);
  }
}

function parseBackgroundRecord(text: string | undefined): { pid: number; processGroup: number; startedAt: number } | undefined {
  if (text === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const { pid, processGroup, startedAt } = (typeof parsed === "object" && parsed !== null ? parsed : {}) as Record<string, unknown>;
  if (!Number.isInteger(pid) || (pid as number) <= 1 || processGroup !== pid || typeof startedAt !== "number") return undefined;
  return { pid: pid as number, processGroup: processGroup as number, startedAt };
}

/** The process group, start time (ms, to the second) and command line of a process of this user; undefined when it does not run. */
function readProcess(pid: number): { processGroup: number; startedAt: number; args: string } | undefined {
  let row: string;
  try {
    row = execFileSync("ps", ["-ww", "-o", "uid=,pgid=,etime=,args=", "-p", String(pid)], { encoding: "utf8" });
  } catch (error) {
    // ps exits with 1 when no process has the id.
    if ((error as { status?: number }).status === 1) return undefined;
    throw error;
  }
  const match = /^\s*(\d+)\s+(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s+(.*)$/s.exec(row.trim());
  if (match === null || Number(match[1]) !== process.getuid?.()) return undefined;
  const [, , processGroup, days, hours, minutes, seconds, args] = match;
  const elapsedSeconds = Number(days ?? 0) * 86400 + Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(seconds);
  return { processGroup: Number(processGroup), startedAt: Date.now() - elapsedSeconds * 1000, args: args! };
}

/** How long an aborted command waits after SIGTERM before its process group is killed with SIGKILL. */
const ABORT_KILL_GRACE_MS = 500;
/** How long output pipes may stay open after the process has exited, held by a stray child. */
const ABORT_PIPE_GRACE_MS = 200;
/** How long we poll for the process group to disappear after SIGKILL so no survivor remains on return. */
const GROUP_REAP_TIMEOUT_MS = 500;
/** Maximum stdout and stderr characters kept from a background analysis run. */
const MAX_ANALYSIS_STDOUT_CHARS = 64 * 1024;
const MAX_ANALYSIS_STDERR_CHARS = 16 * 1024;
const MAX_ERROR_LINE_CHARS = 240;

export interface AnalysisExecutionOutput {
  stdout: string;
  stderr: string;
}

/**
 * Validates and normalizes the optional `packages` list of an analysis suggestion card record: each item
 * is a Python package name or `name==version` (leaving out "python" itself). Throws a plain Error when any
 * entry is not a valid package specification.
 */
export function validateAnalysisPackages(packages: readonly string[]): string[] {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of packages) {
    const trimmed = raw.trim();
    const parts = trimmed.split("==");
    if (parts.length > 2) throw new Error(`"${raw}" is not a valid Python package specification.`);
    const name = parts[0]!.toLowerCase();
    const version = parts[1];
    if (name === "python") continue;
    if (!PACKAGE_NAME_PATTERN.test(name) || (version !== undefined && !PACKAGE_VERSION_PATTERN.test(version))) {
      throw new Error(`"${raw}" is not a valid Python package specification.`);
    }
    const spec = version === undefined ? name : `${name}==${version}`;
    if (!seen.has(spec)) {
      seen.add(spec);
      normalized.push(spec);
    }
  }
  return normalized;
}

/** Extracts a concise single-line error reason from stderr (preferring the last non-empty line, such as a Python exception), falling back to `fallback`. */
export function extractOneLineError(stderr: string, fallback: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line !== "");
  const chosen = lines.at(-1) ?? fallback.replace(/\s+/g, " ").trim();
  return chosen.length > MAX_ERROR_LINE_CHARS ? chosen.slice(0, MAX_ERROR_LINE_CHARS) + "…" : chosen;
}

interface ManagedBackgroundProcess {
  pid: number;
  processGroup: number;
  startedAt: number;
  child: ChildProcess;
  killedBySupervisor: boolean;
}

interface SupervisedBackgroundRun {
  key: string;
  boardFolder: string;
  runId: string;
  requestSegments: string[];
  seenRequests: Set<string>;
  inFlightLaunches: Set<Promise<void>>;
  processes: Set<ManagedBackgroundProcess>;
  closed: boolean;
}

/**
 * Trusted app-owned supervisor for background Python scripts started by spec runs via `python/background`.
 * Every spawned process handle is registered strictly under its owning `runId`; cleanup terminates only
 * processes registered to that run and treats board-folder `.pid` records as purely informational.
 */
export class BackgroundScriptSupervisor {
  private readonly runs = new Map<string, SupervisedBackgroundRun>();
  private readonly getSandboxConfig: () => Promise<{ packageCacheFolder: string; pythonsFolder: string; uvPath?: string }>;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private isPolling = false;

  constructor(getSandboxConfig: () => Promise<{ packageCacheFolder: string; pythonsFolder: string; uvPath?: string }>) {
    this.getSandboxConfig = getSandboxConfig;
  }

  /** Registers an active spec run so `python/background` launches are owned by `runId`. */
  async registerRun(boardFolder: string, runId: string): Promise<void> {
    const realBoardFolder = await realpath(boardFolder);
    const requestSegments = ["work", "targeted-runs", runId, BACKGROUND_SUPERVISOR_DIR];
    await ensureConfinedFolder(realBoardFolder, requestSegments);
    const key = `${realBoardFolder}\0${runId}`;
    if (this.runs.has(key)) return;
    this.runs.set(key, {
      key,
      boardFolder: realBoardFolder,
      runId,
      requestSegments,
      seenRequests: new Set(),
      inFlightLaunches: new Set(),
      processes: new Set(),
      closed: false,
    });
    this.ensurePolling();
  }

  /** Terminates every background process owned by `runId` and removes the run from the supervisor registry. */
  async stopRun(boardFolder: string, runId: string): Promise<void> {
    const resolved = await realpath(boardFolder).catch(() => path.resolve(boardFolder));
    const key = `${resolved}\0${runId}`;
    const run =
      this.runs.get(key) ??
      [...this.runs.values()].find((candidate) => candidate.runId === runId && (candidate.boardFolder === resolved || candidate.boardFolder === boardFolder));
    if (run === undefined) return;
    run.closed = true;
    this.runs.delete(run.key);
    this.maybeStopPolling();
    await Promise.allSettled([...run.inFlightLaunches]);
    const pids: number[] = [];
    for (const proc of run.processes) {
      proc.killedBySupervisor = true;
      pids.push(proc.pid);
      const snapshot = snapshotProcessTree([proc.pid], [proc.pid]);
      killSnapshot(proc.pid, snapshot, true);
    }
    const deadline = Date.now() + GROUP_REAP_TIMEOUT_MS;
    while (pids.length > 0 && Date.now() < deadline) {
      const stillAlive = pids.some((pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      });
      if (!stillAlive) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    run.processes.clear();
  }

  /** Stops all active supervised background runs (used on server shutdown). */
  async stopAll(): Promise<void> {
    const entries = [...this.runs.values()];
    await Promise.allSettled(entries.map((run) => this.stopRun(run.boardFolder, run.runId)));
  }

  private ensurePolling(): void {
    if (this.pollTimer !== undefined) return;
    this.pollTimer = setInterval(() => {
      void this.pollOnce();
    }, 30);
    this.pollTimer.unref();
  }

  private maybeStopPolling(): void {
    if (this.runs.size > 0 || this.pollTimer === undefined) return;
    clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }

  private async pollOnce(): Promise<void> {
    if (this.isPolling || this.runs.size === 0) return;
    this.isPolling = true;
    try {
      for (const run of [...this.runs.values()]) {
        if (run.closed) continue;
        const entries = await listConfinedDirectoryEntries(run.boardFolder, run.requestSegments).catch(() => undefined);
        if (entries === undefined) continue;
        for (const entry of entries) {
          if (run.closed) break;
          if (entry.kind !== "file" || !entry.name.endsWith(".req") || run.seenRequests.has(entry.name)) continue;
          run.seenRequests.add(entry.name);
          const launchPromise = this.handleRequest(run, entry.name).finally(() => {
            run.inFlightLaunches.delete(launchPromise);
          });
          run.inFlightLaunches.add(launchPromise);
        }
      }
    } finally {
      this.isPolling = false;
    }
  }

  private async handleRequest(run: SupervisedBackgroundRun, reqFileName: string): Promise<void> {
    const resFileName = reqFileName.slice(0, -".req".length) + ".res";
    const respond = async (status: number, body: string) => {
      await writeConfinedFile(run.boardFolder, run.requestSegments, resFileName, `${status}\n${body}\n`, 0o600).catch(() => {});
    };
    const raw = await readConfinedFileResult(run.boardFolder, [...run.requestSegments, reqFileName], 64 * 1024).catch(() => undefined);
    if (raw === undefined || raw.status !== "ok") {
      await respond(1, "The background launch request could not be read.");
      return;
    }
    const parts = raw.data.toString("utf8").split("\0");
    if (parts.at(-1) === "") parts.pop();
    if (parts.length < 2) {
      await respond(2, `Usage: ${BACKGROUND_COMMAND} <log file> <script> [arguments]`);
      return;
    }
    const [logArg, ...scriptArgs] = parts as [string, ...string[]];
    const logSegments = await this.resolveConfinedLogSegments(run.boardFolder, logArg);
    if (logSegments === undefined || logSegments.length === 0) {
      await respond(2, `${BACKGROUND_COMMAND} refuses a log path outside the board folder: ${logArg}`);
      return;
    }
    const logParentSegments = logSegments.slice(0, -1);
    const logFileName = logSegments.at(-1)!;
    const exitFileName = `${logFileName}.exit`;
    let logHandle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      await ensureConfinedFolder(run.boardFolder, logParentSegments);
      await removeConfinedTree(run.boardFolder, [...logParentSegments, exitFileName]).catch(() => {});
      const logPath = await writeConfinedFile(run.boardFolder, logParentSegments, logFileName, "", 0o644);
      logHandle = await open(logPath, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const logStat = await logHandle.stat();
      if (!logStat.isFile() || logStat.nlink !== 1) {
        await respond(2, `${BACKGROUND_COMMAND} refuses a non-regular log path: ${logArg}`);
        return;
      }
      const pythonCmdPath = await verifyConfinedPath(run.boardFolder, PYTHON_COMMAND, [PYTHON_FOLDER]);
      if (pythonCmdPath === undefined) {
        await respond(2, `The board's Python command (${PYTHON_COMMAND}) is missing.`);
        return;
      }
      const config = await this.getSandboxConfig();
      const tmpDir = await ensureConfinedFolder(run.boardFolder, [PYTHON_FOLDER, "tmp"]);
      const sandboxOpts: BuildSandboxedCommandOptions = {
        pythonsFolder: config.pythonsFolder,
        ...(config.uvPath === undefined ? {} : { uvPath: config.uvPath }),
        tmpDir,
      };
      const cmd = buildSandboxedCommand("write", run.boardFolder, config.packageCacheFolder, pythonCmdPath, scriptArgs, sandboxOpts);
      if (run.closed) {
        await respond(1, "The run has already ended.");
        return;
      }
      const startedAt = Date.now() / 1000;
      const child = spawn(cmd.command, cmd.args, {
        cwd: run.boardFolder,
        detached: true,
        stdio: ["ignore", logHandle.fd, logHandle.fd],
      });
      await logHandle.close();
      logHandle = undefined;
      if (child.pid === undefined) {
        await respond(1, "Could not start the background script.");
        return;
      }
      const managed: ManagedBackgroundProcess = {
        pid: child.pid,
        processGroup: child.pid,
        startedAt,
        child,
        killedBySupervisor: false,
      };
      if (run.closed) {
        managed.killedBySupervisor = true;
        const snapshot = snapshotProcessTree([managed.pid], [managed.pid]);
        killSnapshot(managed.pid, snapshot, true);
        await respond(1, "The run ended before the background script could be registered.");
        return;
      }
      run.processes.add(managed);
      child.unref();
      child.once("exit", (code, signal) => {
        run.processes.delete(managed);
        if (managed.killedBySupervisor || run.closed) return;
        const status = code ?? (signal !== null ? 128 : 1);
        void writeConfinedFile(run.boardFolder, logParentSegments, exitFileName, `${status}\n`).catch(() => {});
      });
      child.once("error", () => {
        run.processes.delete(managed);
      });
      // Informational record only: cleanup never reads `.pid` files from the board folder.
      const record = { pid: managed.pid, processGroup: managed.processGroup, startedAt: managed.startedAt, runId: run.runId };
      await writeConfinedFile(run.boardFolder, logParentSegments, `${logFileName}${BACKGROUND_RECORD_EXTENSION}`, JSON.stringify(record)).catch(() => {});
      await respond(0, `Started in the background: its output goes to ${logArg}, and its exit code to ${logArg}.exit once it ends.`);
    } catch (error) {
      await respond(1, error instanceof Error ? error.message : String(error));
    } finally {
      await logHandle?.close().catch(() => {});
    }
  }

  private async resolveConfinedLogSegments(realBoardFolder: string, logArg: string): Promise<string[] | undefined> {
    if (logArg === "" || logArg.includes("\0") || logArg.includes("\\")) return undefined;
    let rel = logArg;
    if (path.isAbsolute(logArg)) {
      const parentReal = await realpath(path.dirname(logArg)).catch(() => path.dirname(logArg));
      const candidate = path.join(parentReal, path.basename(logArg));
      if (!candidate.startsWith(realBoardFolder + path.sep)) return undefined;
      rel = candidate.slice(realBoardFolder.length + 1);
    }
    rel = rel.replace(/^\.\//, "");
    const segments = rel.split("/").filter((seg) => seg !== "");
    if (segments.length === 0) return undefined;
    if (segments.some((seg) => seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\") || seg.includes("\0"))) {
      return undefined;
    }
    return segments;
  }
}

/**
 * Coordinates uv discovery/download, shared Python installation, per-board Python environment mutations,
 * and sandboxed background analysis execution so board runs and concurrent background analyses never
 * race on `python/env`.
 */
export class BoardPythonManager {
  readonly uvSetup: UvSetup;
  readonly packageCacheFolder: string;
  readonly pythonsFolder: string;
  readonly backgroundSupervisor: BackgroundScriptSupervisor;
  private uvInstall: { installing: Promise<string>; download: AbortController; waitingCount: number } | undefined;
  private pythonInstall: { installing: Promise<void>; abort: AbortController; waitingCount: number } | undefined;
  /** Short per-board lock strictly for writing `python/uv`, `python/python`, and `figure_style.py` so runs never wait on slow package installs. */
  private readonly boardCommandLocks = new Map<string, Promise<void>>();
  /** Per-board lock strictly for `venv`, `pip install`, and `trim` mutations on `python/env`. */
  private readonly boardEnvLocks = new Map<string, Promise<void>>();
  /** Reference count of active background analysis leases per resolved board folder, backing the read-only guard file. */
  private readonly activeEnvLeases = new Map<string, number>();
  /** Last resolved `uv` path written into board commands, so Linux `bwrap` keeps it mounted read-only if it lives under `/tmp`. */
  private lastUvPath: string | undefined;

  constructor(uvSetup: UvSetup) {
    this.uvSetup = uvSetup;
    this.packageCacheFolder = path.join(uvSetup.dataFolder, PACKAGE_CACHE_FOLDER_NAME);
    this.pythonsFolder = path.join(uvSetup.dataFolder, PYTHONS_FOLDER_NAME);
    this.backgroundSupervisor = new BackgroundScriptSupervisor(async () => ({
      packageCacheFolder: await realpath(this.packageCacheFolder).catch(() => this.packageCacheFolder),
      pythonsFolder: await realpath(this.pythonsFolder).catch(() => this.pythonsFolder),
      ...(this.lastUvPath === undefined ? {} : { uvPath: this.lastUvPath }),
    }));
  }

  /** Registers an active spec run with the app's background script supervisor. */
  async registerBackgroundRun(boardFolder: string, runId: string): Promise<void> {
    await this.backgroundSupervisor.registerRun(boardFolder, runId);
  }

  /** Terminates all background scripts owned by `runId` from the app's private supervisor registry. */
  async stopBackgroundRun(boardFolder: string, runId: string): Promise<void> {
    await this.backgroundSupervisor.stopRun(boardFolder, runId);
  }

  /** Stops all active supervised background scripts across all runs. */
  async stopAllBackgroundRuns(): Promise<void> {
    await this.backgroundSupervisor.stopAll();
  }

  /**
   * Returns the uv found on the PATH or the app's own copy, downloading it first when missing; returns
   * undefined when `signal` aborts while waiting. Concurrent callers share one download, which aborts only
   * when every waiter has aborted.
   */
  async ensureUv(signal: AbortSignal, onDownload?: () => void): Promise<string | undefined> {
    const { uvFolders, dataFolder, uvDownload } = this.uvSetup;
    const uv = await findUv([...uvFolders, path.join(dataFolder, nameUvCopyFolder(uvDownload))]);
    if (uv !== undefined) return uv;
    if (signal.aborted) return undefined;
    onDownload?.();
    if (this.uvInstall === undefined) {
      const download = new AbortController();
      const install = {
        installing: installUv(dataFolder, uvDownload, download.signal).finally(() => {
          if (this.uvInstall === install) this.uvInstall = undefined;
        }),
        download,
        waitingCount: 0,
      };
      // A download that every waiting caller left is not waited for, and its end is reported to no one.
      install.installing.catch(() => {});
      this.uvInstall = install;
    }
    const install = this.uvInstall;
    install.waitingCount++;
    try {
      const stopped = new Promise<undefined>((resolve) => signal.addEventListener("abort", () => resolve(undefined), { once: true }));
      return signal.aborted ? undefined : await Promise.race([install.installing, stopped]);
    } finally {
      install.waitingCount--;
      if (install.waitingCount === 0 && signal.aborted) {
        if (this.uvInstall === install) this.uvInstall = undefined;
        install.download.abort();
      }
    }
  }

  /**
   * Ensures Python ${PYTHON_VERSION} is installed into the app's read-only Pythons folder. Concurrent
   * callers share one installation so two runs or analyses never race on `<dataFolder>/python`.
   */
  async ensurePython(uv: string, signal: AbortSignal, onInstall?: () => void): Promise<void> {
    if (signal.aborted) throw abortError(signal);
    if (await lacksPython(this.uvSetup.dataFolder)) onInstall?.();
    if (this.pythonInstall === undefined) {
      const abort = new AbortController();
      const install = {
        installing: installPython(uv, this.uvSetup.dataFolder, abort.signal).finally(() => {
          if (this.pythonInstall === install) this.pythonInstall = undefined;
        }),
        abort,
        waitingCount: 0,
      };
      install.installing.catch(() => {});
      this.pythonInstall = install;
    }
    const install = this.pythonInstall;
    install.waitingCount++;
    try {
      await waitWithAbort(install.installing, signal);
    } finally {
      install.waitingCount--;
      if (install.waitingCount === 0 && signal.aborted) {
        if (this.pythonInstall === install) this.pythonInstall = undefined;
        install.abort.abort();
      }
    }
  }

  /**
   * Removes stale active-analysis guard files left in `<dataFolder>/python/.active-analyses` by a
   * crashed server whose PID is no longer alive.
   */
  async clearStaleActiveGuards(): Promise<void> {
    const guardDir = path.join(this.pythonsFolder, ACTIVE_ANALYSES_GUARD_FOLDER);
    const names = await readdir(guardDir).catch(() => []);
    for (const name of names) {
      const filePath = path.join(guardDir, name);
      const text = await readFile(filePath, "utf8").catch(() => "");
      const pid = Number(text.trim());
      const alive = Number.isInteger(pid) && pid > 0 && isProcessAlive(pid);
      if (!alive) await rm(filePath, { force: true }).catch(() => {});
    }
  }

  /**
   * Writes the board's `python/uv`, `python/python` and `python/lib/figure_style.py` commands under the
   * short per-board command lock so concurrent runs never wait for an analysis's slow `uv pip install`.
   */
  async writeCommands(boardFolder: string, uv: string, signal: AbortSignal): Promise<void> {
    this.lastUvPath = uv;
    await this.withKeyedLock(this.boardCommandLocks, boardFolder, signal, () => writeBoardCommands(boardFolder, uv, this.uvSetup.dataFolder));
  }

  /**
   * Trims `python/env` to the packages of the board's computed cards when no background analysis is active
   * on the board. Skipping the trim while an analysis is active ensures `uv venv --clear` never destroys
   * `python/env` out from under a working background analysis.
   */
  async trimForRun(
    boardFolder: string,
    records: Record<string, unknown>[],
    signal: AbortSignal,
    hasActiveAnalysis: () => boolean,
    onTrimStart?: () => void,
  ): Promise<void> {
    if (hasActiveAnalysis()) return;
    await this.withKeyedLock(this.boardEnvLocks, boardFolder, signal, async () => {
      if (hasActiveAnalysis()) return;
      await trimPythonEnvironment(boardFolder, this.uvSetup.dataFolder, records, signal, onTrimStart, this.lastUvPath);
    });
  }

  /**
   * Prepares the board's Python environment for a background analysis: ensures uv, Python 3.12, the
   * board's commands, `python/env` (creating it if missing), and any requested packages by invoking the
   * app's trusted `uv` binary directly inside the hardened OS-backed sandbox. Acquires and returns an
   * idempotent lease release function while still holding the per-board environment lock, writing the
   * read-only guard file in `<dataFolder>/python/.active-analyses` so neither agent runs nor other
   * analyses can clear `python/env` or alter versions in use.
   */
  async prepareForAnalysis(boardFolder: string, packages: readonly string[], signal: AbortSignal): Promise<() => Promise<void>> {
    const uv = await this.ensureUv(signal);
    if (uv === undefined) throw abortError(signal);
    await this.ensurePython(uv, signal);
    if (signal.aborted) throw abortError(signal);
    await this.writeCommands(boardFolder, uv, signal);
    return this.withKeyedLock(this.boardEnvLocks, boardFolder, signal, async () => {
      const realBoardFolder = await realpath(boardFolder);
      const realCacheFolder = await realpath(this.packageCacheFolder);
      const realPythonsFolder = await realpath(this.pythonsFolder).catch(() => this.pythonsFolder);
      const envDir = path.join(realBoardFolder, PYTHON_ENVIRONMENT);
      const envStats = await lstat(envDir).catch(() => undefined);
      if (envStats?.isSymbolicLink()) {
        throw new Error(`${PYTHON_ENVIRONMENT} is a link, which could lead to another folder.`);
      }
      const pythonFolder = await ensureConfinedFolder(realBoardFolder, [PYTHON_FOLDER]);
      const tmpDir = await ensureConfinedFolder(realBoardFolder, [PYTHON_FOLDER, "tmp"]);
      const linkMode = (await supportsFileCloning(realCacheFolder, pythonFolder)) ? "clone" : "copy";
      const uvEnv = createTrustedUvEnv(realCacheFolder, realPythonsFolder, tmpDir, linkMode);
      const sandboxOpts: BuildSandboxedCommandOptions = { pythonsFolder: realPythonsFolder, uvPath: uv, tmpDir };
      const envPython = path.join(envDir, "bin", "python");
      const hasEnv = (await lstat(path.join(envDir, "pyvenv.cfg")).catch(() => undefined)) !== undefined;
      if (!hasEnv) {
        const cmd = buildSandboxedCommand("write", realBoardFolder, realCacheFolder, uv, ["venv", envDir, "--python", PYTHON_VERSION], sandboxOpts);
        await runCommandWithAbort(cmd.command, cmd.args, realBoardFolder, signal, { isBubblewrap: cmd.isBubblewrap, env: uvEnv });
      }
      if (packages.length > 0) {
        const hasActiveLease = (this.activeEnvLeases.get(realBoardFolder) ?? 0) > 0;
        let constraintPath: string | undefined;
        try {
          const installArgs = ["pip", "install", "--python", envPython];
          if (hasActiveLease && (await access(envPython, constants.X_OK).then(() => true, () => false))) {
            const freezeCmd = buildSandboxedCommand(
              "write",
              realBoardFolder,
              realCacheFolder,
              uv,
              ["pip", "freeze", "--python", envPython],
              sandboxOpts,
            );
            const frozen = await runCommandWithAbort(freezeCmd.command, freezeCmd.args, realBoardFolder, signal, {
              captureStdoutChars: 512 * 1024,
              captureStderrChars: MAX_ANALYSIS_STDERR_CHARS,
              singleLineError: true,
              isBubblewrap: freezeCmd.isBubblewrap,
              env: uvEnv,
            });
            const constraintName = `active-constraints-${randomBytes(6).toString("hex")}.txt`;
            await writeConfinedFile(realBoardFolder, [PYTHON_FOLDER, "tmp"], constraintName, frozen.stdout, 0o600);
            constraintPath = path.join(tmpDir, constraintName);
            installArgs.push("--constraint", constraintPath);
          }
          installArgs.push("--quiet", "--", ...packages);
          const cmd = buildSandboxedCommand("write", realBoardFolder, realCacheFolder, uv, installArgs, sandboxOpts);
          await runCommandWithAbort(cmd.command, cmd.args, realBoardFolder, signal, { isBubblewrap: cmd.isBubblewrap, env: uvEnv });
        } catch (error) {
          if (!signal.aborted && hasActiveLease) {
            const raw = error instanceof Error ? error.message : String(error);
            if (/unsatisfiable|incompatible|conflict|constraint/i.test(raw)) {
              throw new Error(`Packages conflict with a background analysis currently running on this board (${raw})`);
            }
          }
          throw error;
        } finally {
          if (constraintPath !== undefined) {
            await rm(constraintPath, { force: true }).catch(() => {});
          }
        }
      }
      return this.acquireAnalysisEnvLease(realBoardFolder);
    });
  }

  /**
   * Captures a manifest of Python and all packages installed in `python/env` while the environment is
   * protected by the analysis's active lease, before any later trim can alter it. Invokes the app's
   * trusted `uv` binary directly inside the hardened sandbox rather than executing `<board>/python/uv`.
   */
  async readEnvironmentManifest(boardFolder: string, signal: AbortSignal): Promise<Record<string, string>> {
    if (signal.aborted) throw abortError(signal);
    const uv = this.lastUvPath ?? (await this.ensureUv(signal));
    if (uv === undefined) throw abortError(signal);
    const realBoardFolder = await realpath(boardFolder);
    const realCacheFolder = await realpath(this.packageCacheFolder);
    const realPythonsFolder = await realpath(this.pythonsFolder).catch(() => this.pythonsFolder);
    const tmpDir = await ensureConfinedFolder(realBoardFolder, [PYTHON_FOLDER, "tmp"]);
    const uvEnv = createTrustedUvEnv(realCacheFolder, realPythonsFolder, tmpDir, "copy");
    const sandboxOpts: BuildSandboxedCommandOptions = {
      pythonsFolder: realPythonsFolder,
      uvPath: uv,
      tmpDir,
    };
    let pythonVersion = await readPyvenvPythonVersion(realBoardFolder);
    if (pythonVersion === undefined) {
      const versionCmd = buildSandboxedCommand(
        "analysis",
        realBoardFolder,
        realCacheFolder,
        path.join(realBoardFolder, PYTHON_COMMAND),
        ["-c", "import platform; print(platform.python_version())"],
        sandboxOpts,
      );
      const versionOutput = await runCommandWithAbort(versionCmd.command, versionCmd.args, realBoardFolder, signal, {
        captureStdoutChars: 128,
        captureStderrChars: 1024,
        singleLineError: true,
        isBubblewrap: versionCmd.isBubblewrap,
      }).catch((error: unknown) => {
        if (error instanceof SandboxUnavailableError) throw error;
        return { stdout: "", stderr: "" };
      });
      const line = versionOutput.stdout.trim().split(/\r?\n/)[0]?.trim();
      pythonVersion = line && PACKAGE_VERSION_PATTERN.test(line) ? line : PYTHON_VERSION;
    }
    const envPython = path.join(realBoardFolder, PYTHON_ENVIRONMENT, "bin", "python");
    const listCmd = buildSandboxedCommand(
      "write",
      realBoardFolder,
      realCacheFolder,
      uv,
      ["pip", "list", "--python", envPython, "--format", "json"],
      sandboxOpts,
    );
    const listOutput = await runCommandWithAbort(listCmd.command, listCmd.args, realBoardFolder, signal, {
      captureStdoutChars: MAX_ANALYSIS_STDOUT_CHARS,
      captureStderrChars: MAX_ANALYSIS_STDERR_CHARS,
      singleLineError: true,
      isBubblewrap: listCmd.isBubblewrap,
      env: uvEnv,
    }).catch((error: unknown) => {
      if (error instanceof SandboxUnavailableError) throw error;
      return { stdout: "[]", stderr: "" };
    });

    const packages = new Map<string, string>();
    try {
      const parsed = JSON.parse(listOutput.stdout) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item !== "object" || item === null) continue;
          const { name, version } = item as { name?: unknown; version?: unknown };
          if (typeof name === "string" && typeof version === "string" && name.trim() !== "" && version.trim() !== "") {
            const key = name.trim().toLowerCase();
            if (key !== "python") packages.set(key, version.trim());
          }
        }
      }
    } catch {
      // Ignore malformed JSON from a custom uv; Python version is still recorded.
    }
    return {
      python: pythonVersion,
      ...Object.fromEntries([...packages].sort(([a], [b]) => a.localeCompare(b))),
    };
  }

  /**
   * Executes an analysis Python script in the board's Python environment (`python/python`) inside the
   * OS-backed write + process-lifetime sandbox (writes allowed only inside the board folder, package cache
   * folder, and `/dev`; child processes are reaped on exit, Stop, or shutdown).
   */
  async runAnalysisScript(boardFolder: string, scriptRelativePath: string, signal: AbortSignal): Promise<AnalysisExecutionOutput> {
    if (signal.aborted) throw abortError(signal);
    const realBoardFolder = await realpath(boardFolder);
    const realCacheFolder = await realpath(this.packageCacheFolder);
    const realPythonsFolder = await realpath(this.pythonsFolder).catch(() => this.pythonsFolder);
    const cmd = buildSandboxedCommand(
      "analysis",
      realBoardFolder,
      realCacheFolder,
      path.join(realBoardFolder, PYTHON_COMMAND),
      [scriptRelativePath],
      { pythonsFolder: realPythonsFolder, ...(this.lastUvPath !== undefined ? { uvPath: this.lastUvPath } : {}) },
    );
    return runCommandWithAbort(cmd.command, cmd.args, realBoardFolder, signal, {
      captureStdoutChars: MAX_ANALYSIS_STDOUT_CHARS,
      captureStderrChars: MAX_ANALYSIS_STDERR_CHARS,
      singleLineError: true,
      isBubblewrap: cmd.isBubblewrap,
    });
  }

  private async acquireAnalysisEnvLease(realBoardFolder: string): Promise<() => Promise<void>> {
    const realPythonsFolder = await realpath(await makeRealFolder(this.uvSetup.dataFolder, PYTHONS_FOLDER_NAME));
    await makeRealFolder(realPythonsFolder, ACTIVE_ANALYSES_GUARD_FOLDER);
    const guardKey = activeAnalysisGuardKey(realBoardFolder);
    const guardFile = activeAnalysisGuardPath(realPythonsFolder, realBoardFolder);
    const currentCount = this.activeEnvLeases.get(realBoardFolder) ?? 0;
    if (currentCount === 0) {
      await writeConfinedFile(realPythonsFolder, [ACTIVE_ANALYSES_GUARD_FOLDER], guardKey, `${process.pid}\n`, 0o644);
    }
    // Increment only after writing the guard file succeeds so a write failure never leaks a phantom lease.
    this.activeEnvLeases.set(realBoardFolder, currentCount + 1);
    let releasePromise: Promise<void> | undefined;
    return () => {
      releasePromise ??= this.withKeyedLock(this.boardEnvLocks, realBoardFolder, NEVER_ABORT_SIGNAL, async () => {
        const remaining = (this.activeEnvLeases.get(realBoardFolder) ?? 1) - 1;
        if (remaining <= 0) {
          this.activeEnvLeases.delete(realBoardFolder);
          await rm(guardFile, { force: true }).catch(() => {});
        } else {
          this.activeEnvLeases.set(realBoardFolder, remaining);
        }
      });
      return releasePromise;
    };
  }

  /** Serializes operations on one board key in `lockMap` while allowing waiting callers to abort immediately. */
  private async withKeyedLock<T>(lockMap: Map<string, Promise<void>>, boardFolder: string, signal: AbortSignal, action: () => Promise<T>): Promise<T> {
    if (signal.aborted) throw abortError(signal);
    const key = tryRealpathSync(boardFolder);
    const previous = lockMap.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => (release = resolve));
    const queued = previous.then(() => current);
    lockMap.set(key, queued);
    void queued.finally(() => {
      if (lockMap.get(key) === queued) lockMap.delete(key);
    });
    try {
      await waitWithAbort(previous, signal);
      if (signal.aborted) throw abortError(signal);
      return await action();
    } finally {
      release();
    }
  }
}

/**
 * Brings the board's Python environment, if it exists, to exactly the packages that the computed cards
 * of `records` name and their dependencies, which removes the packages that no computed card uses any
 * more: first at the versions the cards record, then, when those cannot be installed together, by name
 * only, and when that fails too, an empty environment, which an analysis can use. A package that the
 * cards record at different versions is installed at the version uv chooses; a name or version that is
 * not one is left out. Only ready-built packages are installed, so that no code of a package runs. It
 * invokes the app's trusted `uv` binary directly inside the hardened OS-backed sandbox (never executing
 * the agent-writable `<board>/python/uv` script), allowing writes only to the board folder, the package
 * cache folder, and `/dev`. Recreating the environment with `venv --clear` before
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
  uvPath?: string,
): Promise<void> {
  if ((await lstat(path.join(boardFolder, PYTHON_ENVIRONMENT, "pyvenv.cfg")).catch(() => undefined)) === undefined) return;
  if (signal.aborted) throw abortError(signal);
  onStart?.();
  const realBoardFolder = await realpath(boardFolder);
  const realCacheFolder = await realpath(path.join(dataFolder, PACKAGE_CACHE_FOLDER_NAME));
  const realPythonsFolder = await realpath(path.join(dataFolder, PYTHONS_FOLDER_NAME)).catch(() => undefined);
  const resolvedUv =
    uvPath !== undefined && uvPath.trim() !== ""
      ? uvPath
      : await findUv([...listUvFolders(), path.join(dataFolder, nameUvCopyFolder(pinUvDownload()))]);
  if (resolvedUv === undefined) {
    throw new UvMissing("uv was not found to trim the board's Python environment.");
  }
  const envDir = path.join(realBoardFolder, PYTHON_ENVIRONMENT);
  const envStats = await lstat(envDir).catch(() => undefined);
  if (envStats?.isSymbolicLink()) {
    throw new Error(`${PYTHON_ENVIRONMENT} is a link, which could lead to another folder.`);
  }
  const pythonFolder = await ensureConfinedFolder(realBoardFolder, [PYTHON_FOLDER]);
  const tmpDir = await ensureConfinedFolder(realBoardFolder, [PYTHON_FOLDER, "tmp"]);
  const linkMode = (await supportsFileCloning(realCacheFolder, pythonFolder)) ? "clone" : "copy";
  const uvEnv = createTrustedUvEnv(realCacheFolder, realPythonsFolder, tmpDir, linkMode);
  const sandboxOpts: BuildSandboxedCommandOptions = {
    ...(realPythonsFolder !== undefined ? { pythonsFolder: realPythonsFolder } : {}),
    uvPath: resolvedUv,
    tmpDir,
  };
  const envPython = path.join(envDir, "bin", "python");
  const runUv = (args: string[]) => {
    const cmd = buildSandboxedCommand("write", realBoardFolder, realCacheFolder, resolvedUv, args, sandboxOpts);
    return runCommandWithAbort(cmd.command, cmd.args, realBoardFolder, signal, { isBubblewrap: cmd.isBubblewrap, env: uvEnv });
  };
  const versions = listRecordedVersions(records);
  const pinned = [...versions].map(([name, recorded]) => (recorded.size === 1 ? `${name}==${[...recorded][0]}` : name));
  const byName = [...versions.keys()];
  let failure: unknown;
  for (const requirements of pinned.join() === byName.join() ? [pinned] : [pinned, byName]) {
    await runUv(["venv", "--clear", envDir, "--python", PYTHON_VERSION]);
    if (requirements.length === 0) return;
    try {
      await runUv(["pip", "install", "--python", envPython, "--quiet", "--only-binary", ":all:", "--", ...requirements]);
      return;
    } catch (error) {
      if (signal.aborted) throw error;
      failure = error;
    }
  }
  await runUv(["venv", "--clear", envDir, "--python", PYTHON_VERSION]);
  throw failure instanceof Error ? failure : new Error(String(failure));
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

async function waitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw abortError(signal);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

interface CommandRunOptions {
  captureStdoutChars?: number;
  captureStderrChars?: number;
  singleLineError?: boolean;
  isBubblewrap?: boolean;
  env?: NodeJS.ProcessEnv;
}

const BWRAP_NAMESPACE_ERROR = /^bwrap:\s+.*(?:namespace|uid map|Can't mount proc)/im;

/**
 * Runs a command in its own process group with a minimal allowlisted environment so that aborting `signal`
 * or normal exit terminates every process in the group, OS session, and descendant tree (including children
 * spawned with `posix_spawn(setsid=True)`) using the shared `agent-process.ts` teardown and post-kill sweep.
 */
function runCommandWithAbort(
  command: string,
  args: string[],
  cwd: string,
  signal: AbortSignal,
  options: CommandRunOptions = {},
): Promise<AnalysisExecutionOutput> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  const captureStdout = options.captureStdoutChars !== undefined && options.captureStdoutChars > 0;
  const maxStdoutChars = options.captureStdoutChars ?? 0;
  const maxStderrChars = options.captureStderrChars ?? MAX_ANALYSIS_STDERR_CHARS;
  const env = options.env ?? sanitizePythonCommandEnv(process.env);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      detached: true,
      env,
      stdio: ["ignore", captureStdout ? "pipe" : "ignore", "pipe"],
    });
    const groupPid = child.pid;
    let stdout = "";
    let stderr = "";
    if (captureStdout && child.stdout !== null) {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (stdout.length < maxStdoutChars) stdout = (stdout + chunk).slice(0, maxStdoutChars);
      });
    }
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => {
      // Keep the tail of stderr so a Python traceback's final exception line is always preserved.
      stderr = (stderr + chunk).slice(-maxStderrChars);
    });
    let hasExited = false;
    let resolveExited!: () => void;
    let resolveClosed!: () => void;
    const exited = new Promise<void>((res) => (resolveExited = res));
    const closed = new Promise<void>((res) => (resolveClosed = res));
    let pipeTimer: NodeJS.Timeout | undefined;
    let teardownPromise: Promise<void> | undefined;
    let preExitSnapshot: ProcessTreeSnapshot = { pids: [], groupLeaders: [] };

    const onAbort = () => {
      teardownPromise ??= terminateProcessTree(
        command,
        child,
        () => hasExited,
        exited,
        closed,
        ABORT_KILL_GRACE_MS,
      ).catch(() => {
        if (groupPid !== undefined) killGroup(groupPid, "SIGKILL");
      });
    };
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
      clearTimeout(pipeTimer);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    child.once("exit", () => {
      hasExited = true;
      resolveExited();
      if (groupPid !== undefined && teardownPromise === undefined) {
        try {
          preExitSnapshot = snapshotProcessTree([groupPid], [groupPid]);
          killSnapshot(groupPid, preExitSnapshot, true);
        } catch {
          killGroup(groupPid, "SIGKILL");
        }
      }
      pipeTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr!.destroy();
      }, ABORT_PIPE_GRACE_MS);
      pipeTimer.unref();
    });
    child.once("error", (error) => {
      hasExited = true;
      resolveExited();
      resolveClosed();
      cleanup();
      reject(signal.aborted ? abortError(signal) : error);
    });
    child.once("close", (code, exitSignal) => {
      hasExited = true;
      resolveExited();
      resolveClosed();
      cleanup();
      const finish = async () => {
        if (teardownPromise !== undefined) {
          await teardownPromise;
        } else if (groupPid !== undefined) {
          await sweepAndKillProcessTree(groupPid, preExitSnapshot, { delayMs: 25 }).catch(() => {
            killGroup(groupPid, "SIGKILL");
          });
        }
        if (groupPid !== undefined) {
          await waitForGroupExit(groupPid, GROUP_REAP_TIMEOUT_MS);
        }
        if (signal.aborted) return reject(abortError(signal));
        if (code === 0) return resolve({ stdout, stderr });
        if (options.isBubblewrap && BWRAP_NAMESPACE_ERROR.test(stderr)) {
          return reject(
            new SandboxUnavailableError(
              `The Linux write sandbox (bubblewrap) could not create a sandbox namespace (${extractOneLineError(stderr, "namespace creation failed")}). On Ubuntu 24.04 with AppArmor user-namespace restrictions, add /etc/apparmor.d/bwrap granting userns to /usr/bin/bwrap and load it with \`sudo apparmor_parser -r /etc/apparmor.d/bwrap\` (see README.md).`,
            ),
          );
        }
        const fallback = `${command} exited with code ${code}${exitSignal ? ` (signal ${exitSignal})` : ""}`;
        const reason = options.singleLineError ? extractOneLineError(stderr, fallback) : stderr.trim() || fallback;
        reject(new Error(reason));
      };
      void finish();
    });
  });
}

async function waitForGroupExit(groupPid: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(-groupPid, 0);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH" || code === "EPERM") return;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function readPyvenvPythonVersion(realBoardFolder: string): Promise<string | undefined> {
  const text = await readConfinedTextFile(realBoardFolder, [PYTHON_FOLDER, "env", "pyvenv.cfg"], 64 * 1024);
  if (text === undefined) return undefined;
  // uv 0.13+ writes major.minor only (`version_info = 3.12`); only trust pyvenv.cfg when it includes a patch version,
  // otherwise let readEnvironmentManifest query `python -c "import platform; print(platform.python_version())"`.
  const match = /^(?:version_info|version)\s*=\s*([0-9]+\.[0-9]+\.[0-9]+)/m.exec(text);
  return match?.[1];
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
