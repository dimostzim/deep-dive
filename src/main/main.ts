// Electron entry point: starts the built-in server and opens the window on it.

import { app, BrowserWindow } from "electron";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { FakeAgentProgram } from "../agent-programs/fake-agent-program.ts";
import { FIXED_CARDS } from "../agent-programs/fake-cards.ts";
import { startServer } from "../server/server.ts";
import { readSettings } from "../server/settings-store.ts";

// The window paints this colour before its page loads; it matches the page background.
const WINDOW_BACKGROUNDS = { dark: "#0e0f11", light: "#f7f6f2" };

const { values: commandLine } = parseArgs({
  args: process.argv.slice(app.isPackaged ? 1 : 2),
  options: { "boards-folder": { type: "string", default: path.join(homedir(), "Deep Dive") } },
  strict: false,
});
const boardsFolder = path.resolve(String(commandLine["boards-folder"]));

async function openWindow(): Promise<void> {
  await mkdir(boardsFolder, { recursive: true });
  const settingsFile = path.join(app.getPath("userData"), "settings.json");
  const server = await startServer({
    boardsFolder,
    settingsFile,
    rendererFolder: path.join(app.getAppPath(), "dist", "renderer"),
    agentProgram: new FakeAgentProgram(FIXED_CARDS),
  });
  const window = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 480,
    minHeight: 360,
    title: "Deep Dive",
    titleBarStyle: "hiddenInset",
    backgroundColor: WINDOW_BACKGROUNDS[(await readSettings(settingsFile)).theme],
    webPreferences: { preload: path.join(app.getAppPath(), "dist", "preload.cjs"), contextIsolation: true, sandbox: true },
  });
  // The window shows only the app: the page never navigates away, a frame loads only addresses on
  // the server, and no new windows open. Electron does not report a navigation that a sandboxed
  // card starts itself; the card's own script stops its links, and the app's policy blocks other pages.
  const serverOrigin = new URL(server.url).origin;
  window.webContents.on("will-frame-navigate", (event) => {
    if (event.isMainFrame || new URL(event.url).origin !== serverOrigin) event.preventDefault();
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.on("closed", () => void server.close());
  await window.loadURL(server.url);
}

app.on("window-all-closed", () => app.quit());
app.whenReady().then(openWindow).catch((error: unknown) => {
  console.error("Deep Dive could not start:", error);
  app.exit(1);
});
