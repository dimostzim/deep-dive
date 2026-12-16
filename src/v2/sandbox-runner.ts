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

export interface OsSandboxWrapperOptions {
  pythonsFolder?: string;
  uvPath?: string;
  platform?: NodeJS.Platform;
  bwrapPath?: string | null;
  homeDir?: string;
}

export interface RunSandboxedDataCheckOptions extends Omit<RunDataCheckOptions, "commandWrapper"> {
  sandboxMode?: V2SandboxMode;
  pythonsFolder?: string;
  uvPath?: string;
  platform?: NodeJS.Platform;
  bwrapPath?: string | null;
  homeDir?: string;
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
 * When Python is installed inside a user-home environment (e.g. ~/miniconda3/bin/python3 or ~/.pyenv/...),
 * allow read-only access to that Python prefix so stdlib imports succeed while keeping the rest of $HOME denied.
 */
function inferPythonPrefixUnderHome(resolvedCommand: string, homeDir: string): string | undefined {
  if (!path.isAbsolute(resolvedCommand)) return undefined;
  const realHome = existsSync(homeDir) ? tryRealpathSync(homeDir) : path.resolve(homeDir);
  const realCmd = existsSync(resolvedCommand) ? tryRealpathSync(resolvedCommand) : path.resolve(resolvedCommand);
  const binDir = path.dirname(realCmd);
  if (path.basename(binDir) !== "bin") return undefined;
  const prefix = path.dirname(binDir);
  if (prefix === "/" || prefix === realHome || prefix === path.resolve(homeDir)) return undefined;
  return isStrictlyInside(prefix, realHome) ? prefix : undefined;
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
    const inferredPrefix = inferPythonPrefixUnderHome(resolvedCmd, homeDir);
    const explicitPythons = options.pythonsFolder;
    const pythonsFolder =
      explicitPythons !== undefined &&
      path.isAbsolute(resolvedCmd) &&
      isSameOrInside(tryRealpathSync(resolvedCmd), tryRealpathSync(explicitPythons))
        ? explicitPythons
        : (inferredPrefix ?? explicitPythons);

    const sandboxed = buildSandboxedCommand(realCwd, undefined, resolvedCmd, [...args], {
      ...(pythonsFolder !== undefined ? { pythonsFolder } : {}),
      ...(options.uvPath !== undefined ? { uvPath: options.uvPath } : {}),
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      ...(options.bwrapPath !== undefined ? { bwrapPath: options.bwrapPath } : {}),
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      tmpDir: realCwd,
    });

    const hardenedArgs = [...sandboxed.args];
    if (sandboxed.isBubblewrap) {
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
      // Seatbelt applies last-matching rule; appending (deny network*) blocks all outbound/inbound network.
      hardenedArgs[1] = `${hardenedArgs[1]}\n(deny network*)`;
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
        })
      : options.commandWrapper;

  return {
    ...(options.pythonCommand !== undefined ? { pythonCommand: options.pythonCommand } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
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
