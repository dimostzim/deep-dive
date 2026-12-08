// App settings that belong to no board, kept in one JSON file outside the boards folder.

import { readFile, writeFile } from "node:fs/promises";
import type { Settings } from "../shared/api.ts";

const DEFAULT_SETTINGS: Settings = { theme: "dark" };

export class InvalidSettings extends Error {}

/** Reads the settings; a missing settings file, or one edited into something else, gives the default settings. */
export async function readSettings(settingsFile: string): Promise<Settings> {
  let settings: unknown;
  try {
    settings = JSON.parse(await readFile(settingsFile, "utf8"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return DEFAULT_SETTINGS;
    if (!(error instanceof SyntaxError)) throw error;
  }
  if (isSettings(settings)) return settings;
  console.warn(`The settings file "${settingsFile}" is not valid; the default settings are used.`);
  return DEFAULT_SETTINGS;
}

export async function writeSettings(settingsFile: string, settings: unknown): Promise<void> {
  if (!isSettings(settings)) throw new InvalidSettings("Settings need a theme of \"dark\" or \"light\".");
  await writeFile(settingsFile, JSON.stringify({ theme: settings.theme }, null, 2) + "\n");
}

function isSettings(value: unknown): value is Settings {
  return typeof value === "object" && value !== null && "theme" in value && (value.theme === "dark" || value.theme === "light");
}
