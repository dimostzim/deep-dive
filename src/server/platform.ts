// Platform-aware program lookup, desktop PATH discovery, user-data paths and install hints for macOS and Linux.

import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, readdirSync, statSync } from "node:fs";
import { setGlobalProxyFromEnv } from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { killGroup, signalProcess } from "../agent-programs/agent-process.ts";

const LOGIN_SHELL_PATH_START = "__DEEP_DIVE_PATH_START__";
const LOGIN_SHELL_PATH_END = "__DEEP_DIVE_PATH_END__";
const LOGIN_SHELL_TIMEOUT_MS = 2000;
const LOGIN_SHELL_MAX_OUTPUT_BYTES = 64 * 1024;

/**
 * Standard folders where agent programs (`claude`, `codex`, `agy`), poppler (`pdftoppm`, `pdfinfo`, `pdftotext`),
 * `uv`, and Node.js tools are installed on macOS and Linux. Used when an app started from Finder or a
 * Linux desktop launcher inherits a minimal PATH.
 */
export function listProgramInstallFolders(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string[] {
  const candidates: string[] = [path.join(home, ".local", "bin")];
  if (platform === "darwin") {
    candidates.push(
      path.join(home, ".volta", "bin"),
      path.join(home, ".npm-global", "bin"),
      path.join(home, ".local", "share", "fnm", "aliases", "default", "bin"),
      path.join(home, "Library", "Application Support", "fnm", "aliases", "default", "bin"),
      path.join(home, ".fnm", "current", "bin"),
      ...discoverNvmNodeBinFolders(env, home),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
    );
  } else {
    candidates.push(
      path.join(home, ".npm-global", "bin"),
      path.join(home, ".volta", "bin"),
      path.join(home, ".fnm", "current", "bin"),
      path.join(home, ".local", "share", "fnm", "aliases", "default", "bin"),
      path.join(home, ".asdf", "shims"),
      path.join(home, ".mise", "shims"),
      ...discoverNvmNodeBinFolders(env, home),
    );
    if (path.basename(process.execPath) === "node" && path.isAbsolute(process.execPath)) {
      candidates.push(path.dirname(process.execPath));
    }
    candidates.push("/usr/local/bin", "/usr/bin", "/bin", "/snap/bin");
  }
  return deduplicateAbsolutePaths(candidates);
}

/**
 * Reads the user's login-shell PATH so desktop launches on macOS (Finder) and Linux (`.desktop` launchers)
 * inherit PATH entries configured in `~/.profile`, `~/.bash_profile` or `~/.zprofile` (such as nvm or conda).
 * If `$SHELL` rejects `-lc` (for example `tcsh` or `nu`), falls back to `/bin/zsh` (macOS) or `/bin/bash`
 * (Linux). Each probe runs in its own process group so a timed-out shell and its children are killed cleanly.
 * Returns an empty list if no shell answers within `timeoutMs`.
 */
export async function readLoginShellPath(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs: number = LOGIN_SHELL_TIMEOUT_MS,
): Promise<string[]> {
  for (const shell of resolveLoginShellCandidates(platform, env)) {
    const folders = await queryShellLoginPath(shell, env, timeoutMs);
    if (folders !== undefined) return folders;
  }
  return [];
}

/**
 * Returns `baseEnv` with PATH augmented by `extraFolders` and platform install folders, preserving the
 * precedence of existing PATH entries and omitting empty entries (which would mean the current folder).
 */
export function mergeProgramPath(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraFolders: readonly string[] = [],
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): NodeJS.ProcessEnv {
  const existing = (baseEnv.PATH ?? "").split(path.delimiter).filter((folder) => folder !== "");
  const appended = [...extraFolders, ...listProgramInstallFolders(platform, baseEnv, home)].filter(
    (folder) => folder !== "" && !existing.includes(folder),
  );
  const merged = [...existing, ...new Set(appended)].join(path.delimiter);
  return { ...baseEnv, PATH: merged };
}

/** Augments `process.env.PATH` once at desktop app startup using the login shell and platform install folders. */
export async function initializeDesktopPath(): Promise<void> {
  const loginFolders = await readLoginShellPath();
  process.env.PATH = mergeProgramPath(process.env, loginFolders).PATH;
}

/** Addresses of this machine, which a request of the app reaches directly whatever NO_PROXY holds. */
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "::1", "[::1]"];

/**
 * Makes the app's own downloads (uv, the check for a newer release) go through the proxy that HTTPS_PROXY,
 * HTTP_PROXY and NO_PROXY name, as the agent programs and uv already do; Node's fetch ignores them otherwise.
 * Requests to this machine never go through the proxy. Returns a function that undoes this.
 */
export function useProxyFromEnvironment(env: NodeJS.ProcessEnv = process.env): () => void {
  const noProxy = [env.NO_PROXY ?? env.no_proxy ?? "", ...LOOPBACK_HOSTS].filter((entry) => entry !== "").join(",");
  return setGlobalProxyFromEnv({ ...env, NO_PROXY: noProxy, no_proxy: noProxy });
}

/**
 * Returns the parent folder for app-owned data outside `/tmp` and caches: `~/Library/Application Support`
 * on macOS, or `$XDG_DATA_HOME` / `~/.local/share` on Linux.
 */
export function defaultUserDataParent(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  if (platform === "darwin") return path.join(home, "Library", "Application Support");
  const xdgDataHome = env.XDG_DATA_HOME;
  if (xdgDataHome !== undefined && path.isAbsolute(xdgDataHome)) return xdgDataHome;
  return path.join(home, ".local", "share");
}

/** Platform-appropriate hint for installing poppler (`pdftoppm`, `pdfinfo` and `pdftotext`). */
export function popplerInstallHint(platform: NodeJS.Platform = process.platform): string {
  return platform === "darwin"
    ? "Install poppler with: brew install poppler"
    : "Install poppler with your package manager (for example: sudo apt install poppler-utils)";
}

/** Platform-appropriate hint for installing `uv` by hand when the automatic download fails. */
export function uvInstallHint(platform: NodeJS.Platform = process.platform): string {
  return platform === "darwin"
    ? "Installing it with `brew install uv` also works."
    : "Installing it with `curl -LsSf https://astral.sh/uv/install.sh | sh` also works.";
}

/** Actionable install hint for bubblewrap (`bwrap`) on Linux. */
export function bwrapInstallHint(): string {
  return "Install bubblewrap with your package manager (for example: sudo apt install bubblewrap).";
}

/**
 * Finds an executable system command by searching `env.PATH` first and then `fallbackPaths`.
 * Returns its absolute path, or undefined when not found.
 */
export function findSystemCommand(
  name: string,
  fallbackPaths: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const pathFolders = (env.PATH ?? "").split(path.delimiter).filter((folder) => path.isAbsolute(folder));
  const candidates = [...pathFolders.map((folder) => path.join(folder, name)), ...fallbackPaths];
  for (const candidate of new Set(candidates)) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

function resolveLoginShellCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  const candidates = [
    ...(env.SHELL !== undefined && path.isAbsolute(env.SHELL) ? [env.SHELL] : []),
    ...(platform === "darwin" ? ["/bin/zsh", "/bin/bash"] : ["/bin/bash", "/bin/sh"]),
  ];
  return [...new Set(candidates)].filter(isExecutableFile);
}

function queryShellLoginPath(shell: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string[] | undefined> {
  return new Promise((resolve) => {
    const command = `printf '${LOGIN_SHELL_PATH_START}%s${LOGIN_SHELL_PATH_END}' "$PATH"`;
    const child = spawn(shell, ["-lc", command], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...env, DISABLE_AUTO_UPDATE: "true" },
    });
    const groupPid = child.pid;
    let stdout = "";
    let timedOut = false;
    let settled = false;

    const killChildGroup = (signal: NodeJS.Signals) => {
      if (groupPid === undefined) return;
      killGroup(groupPid, signal);
      signalProcess(groupPid, signal);
    };

    const finish = (result: string[] | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.destroy();
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChildGroup("SIGKILL");
      finish(undefined);
    }, timeoutMs);
    timer.unref();

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < LOGIN_SHELL_MAX_OUTPUT_BYTES) {
        stdout = (stdout + chunk).slice(0, LOGIN_SHELL_MAX_OUTPUT_BYTES);
      }
    });
    child.once("error", () => finish(undefined));
    child.once("close", (code) => {
      if (groupPid !== undefined) killChildGroup("SIGKILL");
      if (timedOut || code !== 0) return finish(undefined);
      const start = stdout.lastIndexOf(LOGIN_SHELL_PATH_START);
      if (start === -1) return finish(undefined);
      const end = stdout.indexOf(LOGIN_SHELL_PATH_END, start + LOGIN_SHELL_PATH_START.length);
      if (end === -1) return finish(undefined);
      const rawPath = stdout.slice(start + LOGIN_SHELL_PATH_START.length, end);
      finish(deduplicateAbsolutePaths(rawPath.split(path.delimiter)));
    });
  });
}

function discoverNvmNodeBinFolders(env: NodeJS.ProcessEnv, home: string): string[] {
  const found: string[] = [];
  if (env.NVM_BIN !== undefined && path.isAbsolute(env.NVM_BIN)) found.push(env.NVM_BIN);
  const nvmDir = env.NVM_DIR !== undefined && path.isAbsolute(env.NVM_DIR) ? env.NVM_DIR : path.join(home, ".nvm");
  const versionsDir = path.join(nvmDir, "versions", "node");
  if (!existsSync(versionsDir)) return found;
  try {
    const versions = readdirSync(versionsDir)
      .filter((name) => /^v\d+/.test(name))
      .sort(compareSemverDescending);
    for (const version of versions) {
      const binDir = path.join(versionsDir, version, "bin");
      if (existsSync(binDir)) found.push(binDir);
    }
  } catch {
    // Ignore unreadable nvm directories.
  }
  return found;
}

function compareSemverDescending(a: string, b: string): number {
  const partsA = a.replace(/^v/, "").split(".").map(Number);
  const partsB = b.replace(/^v/, "").split(".").map(Number);
  const length = Math.max(partsA.length, partsB.length);
  for (let index = 0; index < length; index++) {
    const diff = (partsB[index] ?? 0) - (partsA[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function deduplicateAbsolutePaths(folders: readonly string[]): string[] {
  return [...new Set(folders.filter((folder) => folder !== "" && path.isAbsolute(folder)))];
}
