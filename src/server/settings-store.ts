// App settings that belong to no board, kept in one JSON file outside the boards folder.

import { readFile } from "node:fs/promises";
import type { AgentProgramChoice, Settings } from "../shared/api.ts";
import { copyAgentProgramChoice, isAgentProgramChoice, writeFileWhole } from "./board-store.ts";

const DEFAULT_SETTINGS: Settings = { theme: "dark" };

export class InvalidSettings extends Error {}

/**
 * Reads the settings; a missing settings file, or one edited into something else, gives the default settings,
 * and a last choice of the picker that is not valid is left out.
 */
export async function readSettings(settingsFile: string): Promise<Settings> {
  let settings: unknown;
  try {
    settings = JSON.parse(await readFile(settingsFile, "utf8"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return DEFAULT_SETTINGS;
    if (!(error instanceof SyntaxError)) throw error;
  }
  if (!hasTheme(settings)) {
    console.warn(`The settings file "${settingsFile}" is not valid; the default settings are used.`);
    return DEFAULT_SETTINGS;
  }
  const { theme, lastAgentProgramChoice } = settings as Settings;
  if (lastAgentProgramChoice === undefined) return { theme };
  if (isAgentProgramChoice(lastAgentProgramChoice)) return { theme, lastAgentProgramChoice: copyAgentProgramChoice(lastAgentProgramChoice) };
  console.warn(`The last choice of the picker in the settings file "${settingsFile}" is not valid; it is left out.`);
  return { theme };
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
