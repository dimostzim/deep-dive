// OS-backed Python execution sandboxes (macOS Seatbelt and Linux bubblewrap), uv and Python 3.12
// installation, copy-on-write cloning detection, and sanitized Python command environments.

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants, existsSync, realpathSync, statSync } from "node:fs";
import { access, chmod, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { makeRealFolder } from "./fs-utils.ts";
import { bwrapInstallHint, findSystemCommand, mergeProgramPath, uvInstallHint } from "./platform.ts";

/** Python version installed into the app's read-only Pythons folder. */
export const PYTHON_VERSION = "3.12";
/** The name of the package cache folder in the app's data folder, beside its settings: runs may write to it. */
export const PACKAGE_CACHE_FOLDER_NAME = "package-cache";
/** The name of the folder in the app's data folder that holds the Pythons of the project environments: no run may write to it. */
export const PYTHONS_FOLDER_NAME = "python";
/** The lowest version of uv that knows every setting the app uses; an older uv on the PATH is passed over. */
const LOWEST_UV_VERSION = [0, 8, 0];
/** Read-only Linux system runtime paths allowlisted into bubblewrap (never binding `/` or `$HOME`). */
const LINUX_SYSTEM_RO_BIND_PATHS = [
  "/usr",
  "/lib",
  "/lib64",
  "/bin",
  "/sbin",
  "/etc/alternatives",
  "/etc/ld.so.cache",
  "/etc/ld.so.conf",
  "/etc/ld.so.conf.d",
  "/etc/ssl",
  "/etc/ca-certificates",
  "/etc/pki",
  "/etc/resolv.conf",
  "/etc/hosts",
  "/etc/nsswitch.conf",
  "/etc/passwd",
  "/etc/group",
  "/etc/localtime",
] as const;
/** Top-level container directories that must never be broadly ro-bound when inferring a runtime parent directory. */
const LINUX_BROAD_CONTAINER_DIRS = new Set(["/", "/tmp", "/run", "/home", "/Users", "/opt", "/var", "/etc"]);

/** Lets a command write only inside the board folder, the package cache folder and devices such as /dev/null, without unlinking, replacing, or re-moding the board or cache root directories themselves (while keeping access(W_OK) working on them). */
export const WRITE_SANDBOX_PROFILE = `(version 1)
(allow default)
(deny file-write* (require-not (require-any (subpath (param "BOARD")) (subpath (param "CACHE")) (subpath "/dev"))))
(deny file-write-unlink file-write-create file-write-mode file-write-owner file-write-flags (literal (param "BOARD")))
(deny file-write-unlink file-write-create file-write-mode file-write-owner file-write-flags (literal (param "CACHE")))`;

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

/** The system refused bubblewrap a user namespace, which the section "Ubuntu 24.04" of README.md lets it make. */
export class UserNamespaceRefused extends SandboxUnavailableError {}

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

/**
 * Wraps `command` and `args` in an OS-backed sandbox confining writes to `realBoardFolder`,
 * `realCacheFolder` (when given), and `/dev`: macOS `/usr/bin/sandbox-exec` (always applying the full
 * hardened profile plus default-deny `$HOME` reads with explicit runtime-path allowlists), or Linux `bwrap` (bubblewrap) with a minimal allowlisted
 * system root (never mounting `/` or `$HOME`), isolated `/run`, `/tmp`, and IPC (`--tmpfs /run --tmpfs /tmp --unshare-ipc`),
 * explicit read-only binds for the Python runtime/uv, writable bind mounts for the board and cache folders, and a dedicated PID namespace
 * (`--unshare-pid --die-with-parent`) so all descendants are reaped on exit, Stop, or shutdown. Refuses
 * with `SandboxUnavailableError` rather than running unsandboxed.
 */
export function buildSandboxedCommand(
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
    const bwrapArgs: string[] = [];
    const mountedSystemRoPaths: string[] = [];
    for (const sysPath of LINUX_SYSTEM_RO_BIND_PATHS) {
      if (existsSync(sysPath)) {
        bwrapArgs.push("--ro-bind", sysPath, sysPath);
        mountedSystemRoPaths.push(sysPath);
      }
    }
    bwrapArgs.push("--dev", "/dev", "--proc", "/proc", "--tmpfs", "/run", "--tmpfs", "/tmp", "--unshare-ipc");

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

    // Bind required read-only runtime inputs (Python environments, uv, executable prefix) without ever mounting `/` or `$HOME`.
    const homeVariants = new Set<string>([path.resolve(homeDir), realHomeDir]);
    const isInsideHome = (candidate: string): boolean => [...homeVariants].some((home) => isSameOrInside(candidate, home));
    const pythonsVariants = expandPathVariants([options.pythonsFolder]);
    const isInsidePythonsFolder = (candidate: string): boolean =>
      pythonsVariants.some((pyDir) => isSameOrInside(candidate, pyDir));
    const roMounts = new Set<string>();
    const writableTargets = expandPathVariants([realBoardFolder, realCacheFolder, options.tmpDir]);
    const isForbiddenRoTarget = (candidate: string): boolean =>
      LINUX_BROAD_CONTAINER_DIRS.has(candidate) || homeVariants.has(candidate);
    const maybeAddRoMount = (target: string) => {
      const normalized = path.resolve(target);
      if (isForbiddenRoTarget(normalized)) return;
      if (mountedSystemRoPaths.some((sysPath) => isSameOrInside(normalized, sysPath))) return;
      if (overlapsAny(normalized, writableTargets)) return;
      if (platform === process.platform && !existsSync(normalized)) return;
      roMounts.add(normalized);
    };
    const isDedicatedPythonEnvDir = (dir: string): boolean => {
      if (isForbiddenRoTarget(dir)) return false;
      if (isInsidePythonsFolder(dir)) return true;
      const base = path.basename(dir);
      if (base === ".local" || base === ".cargo" || base === ".cache" || base === ".config") return false;
      return existsSync(path.join(dir, "pyvenv.cfg"));
    };
    // uv is a standalone binary often living in ~/.local/bin or ~/.cargo/bin; bind ONLY the executable
    // file (and its symlink target file), never climbing to parent or grandparent directories.
    const addUvFileRoMount = (raw: string | undefined) => {
      if (raw === undefined || raw.trim() === "" || !path.isAbsolute(raw.trim())) return;
      for (const variant of expandPathVariants([raw])) {
        if (existsSync(variant) && statSync(variant).isDirectory()) continue;
        maybeAddRoMount(variant);
      }
    };
    const addCommandRoMount = (raw: string | undefined) => {
      if (raw === undefined || raw.trim() === "" || !path.isAbsolute(raw.trim())) return;
      for (const variant of expandPathVariants([raw])) {
        if (isInsidePythonsFolder(variant)) continue;
        const parent = path.dirname(variant);
        const grandparent = path.dirname(parent);
        const canMountGrandparent =
          path.basename(parent) === "bin" &&
          !isForbiddenRoTarget(grandparent) &&
          !overlapsAny(grandparent, writableTargets) &&
          (!isInsideHome(grandparent) || isDedicatedPythonEnvDir(grandparent));
        if (canMountGrandparent) {
          maybeAddRoMount(grandparent);
        } else if (!isInsideHome(parent) && !isForbiddenRoTarget(parent) && !overlapsAny(parent, writableTargets)) {
          maybeAddRoMount(parent);
        } else {
          if (existsSync(variant) && statSync(variant).isDirectory()) continue;
          maybeAddRoMount(variant);
        }
      }
    };

    const uvPathVariants = new Set<string>(expandPathVariants([options.uvPath]));
    const isUvCommand = (raw: string | undefined): boolean => {
      if (raw === undefined || raw.trim() === "") return false;
      const trimmed = raw.trim();
      if (path.basename(trimmed) === "uv") return true;
      for (const variant of expandPathVariants([trimmed])) {
        if (uvPathVariants.has(variant) || path.basename(variant) === "uv") {
          return true;
        }
      }
      return false;
    };

    for (const variant of pythonsVariants) {
      maybeAddRoMount(variant);
    }
    addUvFileRoMount(options.uvPath);
    if (isUvCommand(command)) {
      addUvFileRoMount(command);
    } else {
      addCommandRoMount(command);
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
        !isForbiddenRoTarget(realTmp) &&
        !isSameOrInside(realTmp, realBoardFolder) &&
        (realCacheFolder === undefined || !isSameOrInside(realTmp, realCacheFolder))
      ) {
        bwrapArgs.push("--bind", realTmp, realTmp);
      }
    }

    // Remount the private root `/`, `/run`, and `/tmp` tmpfs mountpoints read-only after child bind mounts are in place
    // (--remount-ro is non-recursive, so realBoardFolder/realCacheFolder/tmpDir remain writable while
    // `/`, `/tmp`, `/run`, and any intermediate parent directories created inside them stay strictly read-only).
    bwrapArgs.push(
      "--remount-ro",
      "/",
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

/**
 * Returns the program of the newest Python ${PYTHON_VERSION} that uv installed into the Pythons folder: a regular file
 * inside the folder's real path, found without following a link that names a version.
 */
export async function findInstalledPython(pythonsFolder: string): Promise<string> {
  const realFolder = await realpath(pythonsFolder);
  const prefix = `cpython-${PYTHON_VERSION}.`;
  const patchOf = (name: string) => (name.startsWith(prefix) ? Number.parseInt(name.slice(prefix.length), 10) : Number.NaN);
  const installed = (await readdir(realFolder, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && Number.isInteger(patchOf(entry.name)))
    .sort((a, b) => patchOf(b.name) - patchOf(a.name));
  for (const entry of installed) {
    const program = path.join(realFolder, entry.name, "bin", `python${PYTHON_VERSION}`);
    if ((await lstat(program).catch(() => undefined))?.isFile()) return program;
  }
  throw new Error(`no Python ${PYTHON_VERSION} program was found in "${pythonsFolder}"`);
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

/** The variables that a command of the app keeps from the shell that started it: the PATH, the language and the proxy settings. */
const KEPT_VARIABLE_PATTERN = /^(PATH|LANG|LC_.*|TERM|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|http_proxy|https_proxy|all_proxy|no_proxy|SSL_CERT_FILE|SSL_CERT_DIR)$/;

/** Allowlist of safe runtime, locale, Python, uv, and proxy variables forwarded when spawning Python or uv. */
const SANITIZED_PYTHON_ENV_PATTERN =
  /^(PATH|HOME|USER|LOGNAME|TMPDIR|LANG|LC_.*|TERM|TZ|UV_.*|VIRTUAL_ENV|PYTHON.*|MPLCONFIGDIR|XDG_CACHE_HOME|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|http_proxy|https_proxy|all_proxy|no_proxy|SSL_CERT_FILE|SSL_CERT_DIR|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE|NODE_EXTRA_CA_CERTS)$/;

/** Constructs a minimal allowlisted environment for spawning Python and uv, stripping secrets and agent sockets. */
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
 * Coordinates uv discovery/download and shared Python 3.12 installation for Deep Dive v2 Python environments.
 */
export class BoardPythonManager {
  readonly uvSetup: UvSetup;
  readonly packageCacheFolder: string;
  readonly pythonsFolder: string;
  private uvInstall: { installing: Promise<string>; download: AbortController; waitingCount: number } | undefined;
  private pythonInstall: { installing: Promise<void>; abort: AbortController; waitingCount: number } | undefined;

  constructor(uvSetup: UvSetup) {
    this.uvSetup = uvSetup;
    this.packageCacheFolder = path.join(uvSetup.dataFolder, PACKAGE_CACHE_FOLDER_NAME);
    this.pythonsFolder = path.join(uvSetup.dataFolder, PYTHONS_FOLDER_NAME);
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
      return await waitWithAbort(install.installing, signal);
    } catch (error) {
      if (signal.aborted) return undefined;
      throw error;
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
   * callers share one installation so two runs never race on `<dataFolder>/python`.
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

  /** Installs uv and Python ${PYTHON_VERSION} unless they are there, and returns the installed Python path. */
  async installWorkerPython(signal: AbortSignal): Promise<string> {
    const uv = await this.ensureUv(signal);
    if (uv === undefined) throw abortError(signal);
    await this.ensurePython(uv, signal);
    return await findInstalledPython(this.pythonsFolder);
  }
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
