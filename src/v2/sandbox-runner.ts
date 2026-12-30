// OS-sandboxed Python check runner wrapping Deep Dive's Seatbelt / bubblewrap sandbox.
// Enforced boundaries when sandboxMode === "os" (default):
// - macOS (`/usr/bin/sandbox-exec`): denies all network access (`(deny network*)`), denies all
//   file writes outside the check's isolated temp workspace and `/dev`, denies `$HOME` reads
//   outside the temp workspace and Python runtime paths, and blocks process-group escape.
// - Linux (`bwrap`): runs with `--unshare-net --unshare-pid --die-with-parent`, read-only root `/`,
//   isolated `/tmp`/`/run`/IPC, hidden `$HOME` credential files/dirs, and writable temp workspace only.
// - Never falls back to unsandboxed execution: throws `SandboxUnavailableError` if OS sandboxing
//   is unavailable on the platform (or `bwrap` is missing on Linux).

import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { findSystemCommand } from "../server/platform.ts";
import { buildSandboxedCommand, SandboxUnavailableError } from "../server/python-environment.ts";
import {
  executeStagedDataCheck,
  runDataCheck,
  updateCheckParamsAndRerun,
  type CheckCommandWrapper,
  type RunDataCheckOptions,
  type RunDataCheckResult,
  type StagedDataCheckExecutionResult,
  type UpdateCheckParamsAndRerunResult,
} from "./check-runner.ts";
import type { Check } from "./types.ts";

export { SandboxUnavailableError };

export type V2SandboxMode = "os" | "workspace-only";

const LINUX_NVIDIA_DEVICE_PATHS = [
  "/dev/nvidiactl",
  "/dev/nvidia-uvm",
  "/dev/nvidia-uvm-tools",
  "/dev/nvidia-modeset",
  "/dev/nvidia0",
  "/dev/nvidia1",
  "/dev/nvidia2",
  "/dev/nvidia3",
  "/dev/nvidia4",
  "/dev/nvidia5",
  "/dev/nvidia6",
  "/dev/nvidia7",
  "/dev/nvidia-caps",
] as const;

export interface OsSandboxWrapperOptions {
  pythonsFolder?: string;
  uvPath?: string;
  platform?: NodeJS.Platform;
  bwrapPath?: string | null;
  homeDir?: string;
  gpuDevicePaths?: readonly string[];
}

export interface RunSandboxedDataCheckOptions extends Omit<RunDataCheckOptions, "commandWrapper"> {
  sandboxMode?: V2SandboxMode;
  pythonsFolder?: string;
  uvPath?: string;
  platform?: NodeJS.Platform;
  bwrapPath?: string | null;
  homeDir?: string;
  gpuDevicePaths?: readonly string[];
  commandWrapper?: CheckCommandWrapper;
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

/**
 * When Python (or a virtualenv symlink targeting it) lives inside a user-home environment
 * (e.g. ~/miniconda3/bin/python3, ~/.local/share/uv/python/cpython-3.12.../bin/python3.12,
 * or <home>/.../v2-env-<hash>/bin/python), collect the unique Python prefix(es) strictly under
 * $HOME so stdlib and site-packages imports succeed while keeping the rest of $HOME denied.
 */
function inferPythonPrefixesUnderHome(resolvedCommand: string, homeDir: string): string[] {
  if (!path.isAbsolute(resolvedCommand)) return [];
  const realHome = existsSync(homeDir) ? tryRealpathSync(homeDir) : path.resolve(homeDir);
  const resolvedHome = path.resolve(homeDir);
  const candidates = new Set<string>([path.resolve(resolvedCommand)]);
  if (existsSync(resolvedCommand)) {
    candidates.add(tryRealpathSync(resolvedCommand));
  }

  const prefixes = new Set<string>();
  for (const cmdPath of candidates) {
    const binDir = path.dirname(cmdPath);
    if (path.basename(binDir) !== "bin") continue;
    const prefix = path.dirname(binDir);
    if (prefix === "/" || prefix === realHome || prefix === resolvedHome) continue;
    if (isStrictlyInside(prefix, realHome) || isStrictlyInside(prefix, resolvedHome)) {
      prefixes.add(prefix);
    }
  }
  return [...prefixes];
}

function insertSeatbeltPythonReadRules(profile: string, allowRules: readonly string[]): string {
  if (allowRules.length === 0) return profile;
  const block = `\n${allowRules.join("\n")}`;
  const homeDenyMarker = `(deny file-read* (subpath (param "HOME_DIR")))`;
  const homeDenyIdx = profile.indexOf(homeDenyMarker);
  const searchFrom = homeDenyIdx !== -1 ? homeDenyIdx + homeDenyMarker.length : 0;
  const tail = profile.slice(searchFrom);
  // Insert after HOME_DIR deny (so Python runtime reads succeed under last-match-wins)
  // and before any SSH_SOCK_* or literal file-read* socket denies (so socket denies always win).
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

function hasDevBind(args: readonly string[], target: string): boolean {
  for (let i = 0; i + 2 < args.length; i += 1) {
    if (args[i] === "--dev-bind" && args[i + 1] === target && args[i + 2] === target) {
      return true;
    }
  }
  return false;
}

/**
 * Returns a CheckCommandWrapper that confines check execution via macOS Seatbelt (`sandbox-exec`)
 * with network denied, all writes restricted to the workspace, and `$HOME` reads denied outside
 * workspace & Python runtime; or Linux `bwrap` with `--unshare-net --unshare-pid --die-with-parent`,
 * read-only root, and writable workspace. Never silently falls back to unsandboxed execution: if
 * the OS sandbox is unavailable, `SandboxUnavailableError` is thrown loudly.
 */
export function createOsSandboxedCommandWrapper(options: OsSandboxWrapperOptions = {}): CheckCommandWrapper {
  return (cmd: string, args: string[], cwd: string): { command: string; args: string[] } => {
    const realCwd = existsSync(cwd) ? tryRealpathSync(cwd) : path.resolve(cwd);
    const resolvedCmd = path.isAbsolute(cmd) ? cmd : (findSystemCommand(cmd, []) ?? cmd);
    const homeDir = options.homeDir ?? homedir();
    const inferredPrefixes = inferPythonPrefixesUnderHome(resolvedCmd, homeDir);
    const explicitPythons =
      options.pythonsFolder !== undefined && options.pythonsFolder.trim().length > 0
        ? options.pythonsFolder
        : undefined;
    const pythonsFolder = explicitPythons ?? inferredPrefixes[0];

    const sandboxed = buildSandboxedCommand(realCwd, undefined, resolvedCmd, [...args], {
      ...(pythonsFolder !== undefined ? { pythonsFolder } : {}),
      ...(options.uvPath !== undefined ? { uvPath: options.uvPath } : {}),
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      ...(options.bwrapPath !== undefined ? { bwrapPath: options.bwrapPath } : {}),
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      tmpDir: realCwd,
    });

    const hardenedArgs = [...sandboxed.args];
    const targetPlatform = options.platform ?? process.platform;
    if (sandboxed.isBubblewrap) {
      // Ensure pythonsFolder (covering v2-env-<hash> and cpython-3.12*) and any non-overlapping
      // inferred $HOME Python prefixes are explicitly ro-bound in bwrap (skip non-existent paths on
      // live Linux hosts so bwrap does not fail on a missing mount target).
      const roCandidates = new Set<string>();
      const coveredRoots = new Set<string>();
      if (pythonsFolder !== undefined) {
        coveredRoots.add(path.resolve(pythonsFolder));
        if (existsSync(pythonsFolder)) {
          coveredRoots.add(tryRealpathSync(pythonsFolder));
        }
      }
      if (explicitPythons !== undefined && (targetPlatform !== process.platform || existsSync(explicitPythons))) {
        roCandidates.add(path.resolve(explicitPythons));
        if (existsSync(explicitPythons)) {
          roCandidates.add(tryRealpathSync(explicitPythons));
        }
      }
      for (const prefix of [...inferredPrefixes].sort((a, b) => a.length - b.length)) {
        if (targetPlatform === process.platform && !existsSync(prefix)) continue;
        const alreadyCovered = [...coveredRoots].some((root) => isSameOrInside(prefix, root));
        if (alreadyCovered) continue;
        roCandidates.add(prefix);
        coveredRoots.add(prefix);
      }
      const extraRoArgs: string[] = [];
      for (const candidate of roCandidates) {
        if (candidate === "/" || isSameOrInside(candidate, realCwd) || isSameOrInside(realCwd, candidate)) {
          continue;
        }
        if (!hasRoBind(hardenedArgs, candidate)) {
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
      // Expose Linux NVIDIA GPU device nodes inside bwrap when present while keeping --unshare-net intact.
      const gpuDevices: string[] =
        options.gpuDevicePaths !== undefined
          ? [...new Set(options.gpuDevicePaths.map((dev) => dev.trim()).filter((dev) => dev.length > 0))]
          : targetPlatform === process.platform
            ? LINUX_NVIDIA_DEVICE_PATHS.filter((dev) => existsSync(dev))
            : [];
      const extraDevBindArgs: string[] = [];
      for (const devPath of gpuDevices) {
        if (!hasDevBind(hardenedArgs, devPath)) {
          extraDevBindArgs.push("--dev-bind", devPath, devPath);
        }
      }
      if (extraDevBindArgs.length > 0) {
        let devIdx = -1;
        for (let i = 0; i + 1 < hardenedArgs.length; i += 1) {
          if (hardenedArgs[i] === "--dev" && hardenedArgs[i + 1] === "/dev") {
            devIdx = i;
            break;
          }
        }
        if (devIdx !== -1) {
          hardenedArgs.splice(devIdx + 2, 0, ...extraDevBindArgs);
        } else {
          hardenedArgs.unshift(...extraDevBindArgs);
        }
      }
      // Data checks are offline deterministic analyses: isolate network namespace completely on Linux.
      if (!hardenedArgs.includes("--unshare-net")) {
        const pidIdx = hardenedArgs.indexOf("--unshare-pid");
        if (pidIdx !== -1) {
          hardenedArgs.splice(pidIdx, 0, "--unshare-net");
        } else {
          hardenedArgs.unshift("--unshare-net");
        }
      }
    } else if (sandboxed.command === "/usr/bin/sandbox-exec" && hardenedArgs[0] === "-p" && typeof hardenedArgs[1] === "string") {
      // If the venv lives in pythonsFolder while its base Python lives elsewhere under $HOME (or vice versa),
      // grant read-only access to every required Python prefix under $HOME.
      const coveredRoots = new Set<string>();
      if (pythonsFolder !== undefined) {
        coveredRoots.add(path.resolve(pythonsFolder));
        if (existsSync(pythonsFolder)) {
          coveredRoots.add(tryRealpathSync(pythonsFolder));
        }
      }
      let extraIndex = 0;
      const extraParams: string[] = [];
      const extraAllowRules: string[] = [];
      for (const prefix of inferredPrefixes) {
        const alreadyCovered = [...coveredRoots].some((root) => isSameOrInside(prefix, root));
        if (alreadyCovered) continue;
        const paramName = `V2_PYTHON_READ_${extraIndex++}`;
        extraParams.push("-D", `${paramName}=${prefix}`);
        extraAllowRules.push(`(allow file-read* (subpath (param "${paramName}")))`);
      }
      if (extraAllowRules.length > 0) {
        hardenedArgs[1] = insertSeatbeltPythonReadRules(hardenedArgs[1], extraAllowRules);
      }
      if (extraParams.length > 0) {
        hardenedArgs.splice(2, 0, ...extraParams);
      }
      // Seatbelt applies last-matching rule; appending (deny network*) blocks all outbound/inbound network.
      hardenedArgs[1] = `${hardenedArgs[1]}\n(deny network*)`;
    } else {
      throw new SandboxUnavailableError(
        `Unexpected sandbox command shape "${sandboxed.command}"; refusing to run check without network isolation.`,
      );
    }

    return {
      command: sandboxed.command,
      args: hardenedArgs,
    };
  };
}

function resolveSandboxedCheckOptions(options: RunSandboxedDataCheckOptions = {}): RunDataCheckOptions {
  const sandboxMode = options.sandboxMode ?? "os";
  if (sandboxMode !== "os" && sandboxMode !== "workspace-only") {
    throw new Error(`Invalid sandboxMode "${String(sandboxMode)}" (expected "os" or "workspace-only")`);
  }

  const commandWrapper: CheckCommandWrapper | undefined =
    sandboxMode === "os"
      ? createOsSandboxedCommandWrapper({
          ...(options.pythonsFolder !== undefined ? { pythonsFolder: options.pythonsFolder } : {}),
          ...(options.uvPath !== undefined ? { uvPath: options.uvPath } : {}),
          ...(options.platform !== undefined ? { platform: options.platform } : {}),
          ...(options.bwrapPath !== undefined ? { bwrapPath: options.bwrapPath } : {}),
          ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
          ...(options.gpuDevicePaths !== undefined ? { gpuDevicePaths: options.gpuDevicePaths } : {}),
        })
      : options.commandWrapper;

  return {
    ...(options.pythonCommand !== undefined ? { pythonCommand: options.pythonCommand } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
    ...(options.envLockHash !== undefined ? { envLockHash: options.envLockHash } : {}),
    ...(options.mplCacheDir !== undefined ? { mplCacheDir: options.mplCacheDir } : {}),
    ...(options.resolvedPackages !== undefined ? { resolvedPackages: options.resolvedPackages } : {}),
    ...(options.resolvedLockPath !== undefined ? { resolvedLockPath: options.resolvedLockPath } : {}),
    ...(options.condaEnvPath !== undefined ? { condaEnvPath: options.condaEnvPath } : {}),
    ...(options.requireFigure !== undefined ? { requireFigure: options.requireFigure } : {}),
    ...(commandWrapper !== undefined ? { commandWrapper } : {}),
  };
}

export async function executeSandboxedStagedDataCheck(
  projectDir: string,
  check: Check,
  files: { script: string; params: Record<string, unknown> },
  options?: RunSandboxedDataCheckOptions,
): Promise<StagedDataCheckExecutionResult> {
  return executeStagedDataCheck(projectDir, check, files, resolveSandboxedCheckOptions(options));
}

export async function runSandboxedDataCheck(
  projectDir: string,
  checkId: string,
  options?: RunSandboxedDataCheckOptions,
): Promise<RunDataCheckResult> {
  return runDataCheck(projectDir, checkId, resolveSandboxedCheckOptions(options));
}

export async function updateCheckParamsAndRerunSandboxed(
  projectDir: string,
  checkId: string,
  paramsPatch: Record<string, unknown>,
  options?: RunSandboxedDataCheckOptions,
): Promise<UpdateCheckParamsAndRerunResult> {
  return updateCheckParamsAndRerun(projectDir, checkId, paramsPatch, resolveSandboxedCheckOptions(options));
}
