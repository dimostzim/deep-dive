// Parses Electron main-process command-line flags, including both --user-data-dir=/path
// and --user-data-dir /path forms, before the single-instance lock is acquired.

import path from "node:path";

export const DEFAULT_USER_DATA_FOLDER_NAME = "deep-dive";

export class InvalidStartupOptionError extends Error {}

export interface StartupOptions {
  boardsFolder: string;
  userDataDir: string;
  fakeAgentProgram: boolean;
  allowMultipleInstances: boolean;
}

/**
 * Parses Deep Dive's Electron command-line arguments.
 * Unknown flags (such as macOS `-psn_*` or Chromium flags) are ignored so Finder and desktop launchers work.
 * Explicit `--user-data-dir` (either `--user-data-dir=/path` or `--user-data-dir /path`) must provide a non-empty path.
 */
export function parseStartupOptions(
  argv: readonly string[],
  defaults: { homeDir: string; appDataDir: string; cwd?: string },
): StartupOptions {
  const resolveFromCwd = (value: string): string =>
    defaults.cwd !== undefined ? path.resolve(defaults.cwd, value) : path.resolve(value);

  let boardsFolder = path.join(defaults.homeDir, "Deep Dive");
  let userDataDir = path.join(defaults.appDataDir, DEFAULT_USER_DATA_FOLDER_NAME);
  let fakeAgentProgram = false;
  let allowMultipleInstances = false;

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--") break;

    if (arg === "--fake-agent-program") {
      fakeAgentProgram = true;
      continue;
    }
    if (arg === "--allow-multiple-instances") {
      allowMultipleInstances = true;
      continue;
    }

    if (arg === "--user-data-dir" || arg.startsWith("--user-data-dir=")) {
      const value = readOptionValue(argv, index, "--user-data-dir");
      if (arg === "--user-data-dir") index++;
      userDataDir = resolveFromCwd(value);
      continue;
    }

    if (arg === "--boards-folder" || arg.startsWith("--boards-folder=")) {
      const value = readOptionValue(argv, index, "--boards-folder");
      if (arg === "--boards-folder") index++;
      boardsFolder = resolveFromCwd(value);
      continue;
    }
  }

  return {
    boardsFolder: path.resolve(boardsFolder),
    userDataDir: path.resolve(userDataDir),
    fakeAgentProgram,
    allowMultipleInstances,
  };
}

function readOptionValue(argv: readonly string[], index: number, flag: string): string {
  const arg = argv[index]!;
  if (arg.startsWith(`${flag}=`)) {
    const inlineValue = arg.slice(flag.length + 1);
    if (inlineValue.trim() === "") {
      throw new InvalidStartupOptionError(`${flag} requires a non-empty directory path.`);
    }
    return inlineValue;
  }
  const next = argv[index + 1];
  if (next === undefined || next.trim() === "" || next.startsWith("-")) {
    throw new InvalidStartupOptionError(`${flag} requires a non-empty directory path.`);
  }
  return next;
}
