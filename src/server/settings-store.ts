// App settings that belong to no board, kept in one JSON file outside the boards folder.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { copyAgentProgramChoice, isAgentProgramChoice, type AgentProgramChoice, type Settings } from "../shared/api.ts";
import { writeFileWhole } from "./fs-utils.ts";

const DEFAULT_SETTINGS: Settings = { theme: "dark" };

export class InvalidSettings extends Error {}

/**
 * Reads the settings, each by itself: a missing settings file, or one that is not a JSON object, gives the
 * default settings; a theme that is missing or not valid gives the default theme; a last choice of the picker,
 * or a command of an agent program, that is not valid is left out, and the other settings are still read.
 */
export async function readSettings(settingsFile: string): Promise<Settings> {
  let settings: unknown;
  try {
    settings = JSON.parse(await readFile(settingsFile, "utf8"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return DEFAULT_SETTINGS;
    if (error instanceof SyntaxError) {
      console.warn(`The settings file "${settingsFile}" is not valid JSON; the default settings are used.`);
      return DEFAULT_SETTINGS;
    }
    throw error;
  }
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
    console.warn(`The settings file "${settingsFile}" is not a JSON object; the default settings are used.`);
    return DEFAULT_SETTINGS;
  }
  const { lastAgentProgramChoice, agentProgramCommands } = settings as Record<string, unknown>;
  const read: Settings = { theme: DEFAULT_SETTINGS.theme };
  if (hasTheme(settings)) read.theme = settings.theme;
  else if ("theme" in settings && settings.theme !== undefined) {
    console.warn(`The theme in the settings file "${settingsFile}" is not valid; the default theme is used.`);
  }
  if (isAgentProgramChoice(lastAgentProgramChoice)) read.lastAgentProgramChoice = copyAgentProgramChoice(lastAgentProgramChoice);
  else if (lastAgentProgramChoice !== undefined) console.warn(`The last choice of the picker in the settings file "${settingsFile}" is not valid; it is left out.`);
  if (agentProgramCommands !== undefined) {
    const commands = readAgentProgramCommands(settingsFile, agentProgramCommands);
    if (commands !== undefined) read.agentProgramCommands = commands;
  }
  return read;
}

/** Keeps each command of an agent program that is valid; a command that is not is left out with a warning. */
function readAgentProgramCommands(settingsFile: string, commands: unknown): Record<string, string> | undefined {
  if (typeof commands !== "object" || commands === null || Array.isArray(commands)) {
    console.warn(`The commands of the agent programs in the settings file "${settingsFile}" are not a JSON object; they are left out.`);
    return undefined;
  }
  const kept: Record<string, string> = {};
  for (const [agentProgram, command] of Object.entries(commands)) {
    if (typeof command === "string" && path.isAbsolute(command)) kept[agentProgram] = command;
    // A relative path would be found from the folder a command is started in, which for a run is the board folder.
    else console.warn(`The command of ${agentProgram} in the settings file "${settingsFile}" is not an absolute path; it is left out.`);
  }
  return Object.keys(kept).length > 0 ? kept : undefined;
}

/**
 * Writes the settings one change after another, so that two quick changes cannot overwrite each other, and
 * each one whole, so that a read during a write, or an app that ends in it, never meets half a file.
 */
export class SettingsStore {
  readonly settingsFile: string;
  private writing: Promise<void> = Promise.resolve();

  constructor(settingsFile: string) {
    this.settingsFile = settingsFile;
  }

  read(): Promise<Settings> {
    return readSettings(this.settingsFile);
  }

  /** Keeps the theme of a request from the window; the other settings stay. */
  writeTheme(request: unknown): Promise<void> {
    if (!hasTheme(request)) throw new InvalidSettings('Settings need a theme of "dark" or "light".');
    const { theme } = request;
    return this.writeInOrder((settings) => ({ ...settings, theme }));
  }

  /** Keeps the choice made last in the picker, on any board, for the boards created after it. */
  writeLastAgentProgramChoice(choice: AgentProgramChoice): Promise<void> {
    return this.writeInOrder((settings) => ({ ...settings, lastAgentProgramChoice: copyAgentProgramChoice(choice) }));
  }

  private writeInOrder(change: (settings: Settings) => Settings): Promise<void> {
    const written = this.writing.then(async () => {
      const settings = change(await this.read());
      await writeFileWhole(this.settingsFile, JSON.stringify(settings, null, 2) + "\n");
    });
    // A failed write has already been reported to its caller and does not hold up the next one.
    this.writing = written.catch(() => {});
    return written;
  }
}

function hasTheme(value: unknown): value is { theme: Settings["theme"] } {
  return typeof value === "object" && value !== null && "theme" in value && (value.theme === "dark" || value.theme === "light");
}
