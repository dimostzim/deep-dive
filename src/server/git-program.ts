// Finds a git that runs without asking the user anything. On macOS, /usr/bin/git is a stub that runs the git of the
// developer tools, and without them opens Apple's dialog to install the Command Line Tools; it is used only when the
// developer tools that `xcode-select -p` names hold a git. Any other git on the PATH, such as Homebrew's, counts.

import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

/** The stub that macOS puts at /usr/bin/git. */
export const MACOS_GIT_STUB = "/usr/bin/git";
const XCODE_SELECT = "/usr/bin/xcode-select";
const XCODE_SELECT_TIMEOUT_MS = 5_000;

export interface GitLookup {
  /** The environment whose PATH is searched; the app's own by default. */
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** For tests: stand-ins for the macOS stub and for xcode-select. */
  macosGitStub?: string;
  xcodeSelect?: string;
}

/** The path of the first git on the PATH that runs without asking anything, or undefined when there is none. */
export async function findWorkingGit(lookup: GitLookup = {}): Promise<string | undefined> {
  const env = lookup.env ?? process.env;
  const platform = lookup.platform ?? process.platform;
  const stub = await realpath(lookup.macosGitStub ?? MACOS_GIT_STUB).catch(() => undefined);
  for (const folder of (env.PATH ?? "").split(path.delimiter)) {
    if (folder === "" || !path.isAbsolute(folder)) continue;
    const candidate = path.join(folder, "git");
    if (!(await isExecutableFile(candidate))) continue;
    if (platform === "darwin" && stub !== undefined && (await realpath(candidate)) === stub) {
      if (await developerToolsHoldGit(lookup.xcodeSelect ?? XCODE_SELECT)) return candidate;
      continue;
    }
    return candidate;
  }
  return undefined;
}

/** Whether the developer tools that xcode-select names are installed and hold a git; xcode-select itself opens no dialog. */
async function developerToolsHoldGit(xcodeSelect: string): Promise<boolean> {
  try {
    const { stdout } = await promisify(execFile)(xcodeSelect, ["-p"], { encoding: "utf8", timeout: XCODE_SELECT_TIMEOUT_MS });
    const developerFolder = stdout.trim();
    return path.isAbsolute(developerFolder) && (await isExecutableFile(path.join(developerFolder, "usr", "bin", "git")));
  } catch {
    return false;
  }
}

async function isExecutableFile(file: string): Promise<boolean> {
  try {
    if (!(await stat(file)).isFile()) return false;
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
