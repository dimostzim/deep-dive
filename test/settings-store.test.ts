// Tests of the app's settings file as the user may edit it by hand: each setting is read by itself, and a
// write by the app keeps what was read.

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readSettings, SettingsStore } from "../src/server/settings-store.ts";
import type { Settings } from "../src/shared/api.ts";

const CHOICE = { agentProgram: "Codex", model: "gpt-6.2-sol", effort: "medium" };

const cases: [string, unknown, Settings][] = [
  [
    "a file that holds only the commands of agent programs, as the user writes it before the app has written one",
    { agentProgramCommands: { Antigravity: "/Users/me/bin/agy" } },
    { theme: "dark", agentProgramCommands: { Antigravity: "/Users/me/bin/agy" } },
  ],
  [
    "commands of which some are not absolute paths: a relative path, a bare name, a number and an empty text are left out, the others kept",
    { theme: "light", agentProgramCommands: { Antigravity: "/Users/me/bin/agy", "Claude Code": "tools/claude", Codex: 5, Other: "agy", Empty: "" } },
    { theme: "light", agentProgramCommands: { Antigravity: "/Users/me/bin/agy" } },
  ],
  [
    "commands that are not an object, next to a theme that is not valid and a valid last choice of the picker",
    { theme: "blue", lastAgentProgramChoice: CHOICE, agentProgramCommands: ["/Users/me/bin/agy"] },
    { theme: "dark", lastAgentProgramChoice: CHOICE },
  ],
  ["a file that is a JSON list", [], { theme: "dark" }],
];
for (const [name, content, expected] of cases) {
  test(`the settings are read from ${name}`, async (t) => {
    const folder = await mkdtemp(path.join(tmpdir(), "deep-dive-settings-"));
    t.after(() => rm(folder, { recursive: true, force: true }));
    const settingsFile = path.join(folder, "settings.json");
    await writeFile(settingsFile, JSON.stringify(content));
    assert.deepEqual(await readSettings(settingsFile), expected);
  });
}

test("a settings file that is not JSON gives the default settings", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "deep-dive-settings-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const settingsFile = path.join(folder, "settings.json");
  await writeFile(settingsFile, "{ not json");
  assert.deepEqual(await readSettings(settingsFile), { theme: "dark" });
});

test("writes by the app keep the commands of agent programs that the user wrote into the settings file", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "deep-dive-settings-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const settingsFile = path.join(folder, "settings.json");
  await writeFile(settingsFile, JSON.stringify({ agentProgramCommands: { Antigravity: "/Users/me/bin/agy" } }));
  const store = new SettingsStore(settingsFile);
  await store.writeTheme({ theme: "light" });
  assert.deepEqual(JSON.parse(await readFile(settingsFile, "utf8")), { theme: "light", agentProgramCommands: { Antigravity: "/Users/me/bin/agy" } });
  await store.writeLastAgentProgramChoice(CHOICE);
  assert.deepEqual(JSON.parse(await readFile(settingsFile, "utf8")), {
    theme: "light",
    lastAgentProgramChoice: CHOICE,
    agentProgramCommands: { Antigravity: "/Users/me/bin/agy" },
  });
});
