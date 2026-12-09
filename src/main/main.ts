// Electron entry point: starts the built-in server and opens the window on it.

import { app, BrowserWindow, dialog, shell } from "electron";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { createAppAgentPrograms } from "../agent-programs/app-agent-program.ts";
import { initializeDesktopPath } from "../server/platform.ts";
import { listUvFolders, pinUvDownload } from "../server/python-environment.ts";
import { startServer } from "../server/server.ts";
import { readSettings } from "../server/settings-store.ts";
import { parseHttpUrl } from "../shared/card-record.ts";
import { CHOOSE_FILES_CHANNEL } from "./ipc-channels.ts";

// The window paints this colour before its page loads; it matches the page background.
const WINDOW_BACKGROUNDS = { dark: "#0a0a0a", light: "#fcfcfc" };
const CARD_CHECK_INTERVAL_MS = 500;

const { values: commandLine } = parseArgs({
  args: process.argv.slice(app.isPackaged ? 1 : 2),
  options: {
    "boards-folder": { type: "string", default: path.join(homedir(), "Deep Dive") },
    // Runs the fake agent program instead of Claude Code, Codex and Antigravity, for development.
    "fake-agent-program": { type: "boolean", default: false },
  },
  strict: false,
});
const boardsFolder = path.resolve(String(commandLine["boards-folder"]));

async function openWindow(): Promise<void> {
  // An app started from Finder or a Linux desktop launcher gets a minimal PATH; augment it from the login shell and platform install folders.
  await initializeDesktopPath();
  await mkdir(boardsFolder, { recursive: true });
  const settingsFile = path.join(app.getPath("userData"), "settings.json");
  const server = await startServer({
    boardsFolder,
    settingsFile,
    rendererFolder: path.join(app.getAppPath(), "dist", "renderer"),
    agentPrograms: createAppAgentPrograms(commandLine["fake-agent-program"] === true, (await readSettings(settingsFile)).agentProgramCommands ?? {}),
    cardCheckIntervalMs: CARD_CHECK_INTERVAL_MS,
    openSourcePage,
    openExternalLink,
    openSignInLink: openExternalLink,
    uvSetup: { uvFolders: listUvFolders(), dataFolder: app.getPath("userData"), uvDownload: pinUvDownload() },
  });
  const window = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 480,
    minHeight: 360,
    title: "Deep Dive",
    // macOS uses an inset titlebar with traffic lights inside the top bar; Linux uses the native window frame with the menu bar hidden.
    ...(process.platform === "darwin" ? { titleBarStyle: "hiddenInset" as const } : { autoHideMenuBar: true }),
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
  // The windows that show sources close with the app's window.
  window.on("closed", () => {
    for (const other of BrowserWindow.getAllWindows()) other.close();
  });
  // Only the window's own page opens the file chooser, one at a time: a second ask while it is open gets no files.
  let isChoosingFiles = false;
  window.webContents.ipc.handle(CHOOSE_FILES_CHANNEL, async (event) => {
    if (event.senderFrame !== window.webContents.mainFrame) throw new Error("Only the app's page may open the file chooser.");
    if (isChoosingFiles) return [];
    isChoosingFiles = true;
    try {
      // Files only: a folder cannot be chosen, and on macOS a package such as an .rtfd opens as the folder it is.
      const properties: Electron.OpenDialogOptions["properties"] =
        process.platform === "darwin" ? ["openFile", "multiSelections", "treatPackageAsDirectory"] : ["openFile", "multiSelections"];
      const chosen = await dialog.showOpenDialog(window, { properties });
      return chosen.filePaths;
    } finally {
      isChoosingFiles = false;
    }
  });
  // Quitting waits until the runs are stopped and the server is closed, so that no agent program is left writing in a board folder.
  let closing: Promise<void> | undefined;
  let isServerClosed = false;
  app.on("will-quit", (event) => {
    if (isServerClosed) return;
    event.preventDefault();
    closing ??= server
      .close()
      .catch((error: unknown) => console.error("Closing the server failed:", error))
      .finally(() => {
        isServerClosed = true;
        app.quit();
      });
  });
  await window.loadURL(server.url);
}

/**
 * Opens the source in a window of its own, in the PDF viewer built into Electron, which goes to the page
 * named in the address; the Mac's own PDF viewer cannot be told a page. Links in the source lead nowhere.
 */
async function openSourcePage(filePath: string, page: number): Promise<void> {
  const viewer = new BrowserWindow({
    width: 900,
    height: 1000,
    title: path.basename(filePath),
    ...(process.platform === "darwin" ? {} : { autoHideMenuBar: true }),
    webPreferences: { plugins: true, contextIsolation: true, sandbox: true },
  });
  viewer.webContents.on("will-navigate", (event) => event.preventDefault());
  viewer.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  await viewer.loadFile(filePath, { hash: `page=${page}` }).catch((error: unknown) => {
    viewer.destroy();
    throw error;
  });
}

/** Opens a validated http or https link in the user's default browser. */
async function openExternalLink(url: string): Promise<void> {
  if (parseHttpUrl(url) === undefined) throw new Error("Refused to open a link that is not http or https.");
  await shell.openExternal(url);
}

app.on("window-all-closed", () => app.quit());
// A signal quits the app the same way as the menu does, through will-quit, which stops the runs first;
// this does not rely on what Electron does with a signal by default.
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => app.quit());
app.whenReady().then(openWindow).catch((error: unknown) => {
  console.error("Deep Dive could not start:", error);
  app.exit(1);
});
