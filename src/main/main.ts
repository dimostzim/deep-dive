// Electron entry point: starts the built-in server and opens the window on it.

import { app, BrowserWindow, dialog, screen, session, shell } from "electron";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createAppAgentPrograms } from "../agent-programs/app-agent-program.ts";
import { installCarriedPdfTools, prependPdfToolsToPath } from "../server/pdf-tools.ts";
import { initializeDesktopPath, useProxyFromEnvironment } from "../server/platform.ts";
import { listUvFolders, pinUvDownload } from "../server/python-environment.ts";
import { ReleaseChecker } from "../server/release-checker.ts";
import { SESSION_COOKIE_NAME, startServer } from "../server/server.ts";
import { readSettings } from "../server/settings-store.ts";
import { parseHttpUrl } from "../shared/url.ts";
import {
  CHOOSE_EXPORT_FOLDER_CHANNEL,
  CHOOSE_FILES_CHANNEL,
  GET_API_TOKEN_CHANNEL,
  OPEN_EXPORT_FOLDER_CHANNEL,
  OPEN_EXTERNAL_URL_CHANNEL,
} from "./ipc-channels.ts";
import { InvalidStartupOptionError, parseStartupOptions, type StartupOptions } from "./startup-options.ts";
import {
  clampWindowState,
  DEFAULT_WINDOW_LIMITS,
  readWindowState,
  WINDOW_STATE_FILE,
  WindowStatePersister,
  type WindowBounds,
  type WindowState,
} from "./window-state.ts";

// The window paints this colour before its page loads; it matches the page background.
const WINDOW_BACKGROUNDS = { dark: "#0e1014", light: "#fcfbf8" };
const WINDOW_ICON = path.join(app.getAppPath(), "dist", "icon.png");
const SERVER_CLOSE_TIMEOUT_MS = 5_000;
/** Extension ID of Chromium's built-in PDF viewer frame inside Electron BrowserWindows with plugins enabled. */
const CHROMIUM_PDF_VIEWER_EXTENSION_ID = "mhjfbmdgcfjbbpaeojofohoefgiehjai";

let startupOptions: StartupOptions;
try {
  startupOptions = parseStartupOptions(process.argv.slice(app.isPackaged ? 1 : 2), {
    homeDir: homedir(),
    appDataDir: app.getPath("appData"),
  });
} catch (error) {
  if (error instanceof InvalidStartupOptionError) {
    console.error(error.message);
    app.exit(2);
  }
  throw error;
}

// Always set userData (default "deep-dive" or explicit --user-data-dir) before acquiring the single-instance lock.
app.setPath("userData", startupOptions.userDataDir);
app.commandLine.appendSwitch("force-webrtc-ip-handling-policy", "disable_non_proxied_udp");
if (process.platform === "linux" && typeof app.setDesktopName === "function") {
  app.setDesktopName("deep-dive.desktop");
}

let mainWindow: BrowserWindow | undefined;
let focusRequestedBeforeWindowReady = false;

function focusMainWindow(): void {
  if (mainWindow === undefined || mainWindow.isDestroyed()) {
    focusRequestedBeforeWindowReady = true;
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function listDisplayWorkAreas(saved: WindowState): WindowBounds[] {
  const primary = screen.getPrimaryDisplay();
  const displays = screen.getAllDisplays();
  const ordered = [primary, ...displays.filter((display) => display.id !== primary.id)];
  if (saved.x !== undefined && saved.y !== undefined) {
    const matching = screen.getDisplayMatching({
      x: saved.x,
      y: saved.y,
      width: saved.width,
      height: saved.height,
    });
    if (ordered.every((display) => display.id !== matching.id)) {
      ordered.push(matching);
    }
  }
  return ordered.map((display) => display.workArea);
}

async function openWindow(): Promise<void> {
  if (process.platform === "darwin" && !app.isPackaged) app.dock?.setIcon(WINDOW_ICON);
  // Deny all browser permission requests and checks (camera, mic, geolocation, USB/HID, notifications, etc.).
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  session.defaultSession.setDevicePermissionHandler(() => false);
  useProxyFromEnvironment();
  const dataFolder = app.getPath("userData");
  const settingsFile = path.join(dataFolder, "settings.json");
  const windowStateFile = path.join(dataFolder, WINDOW_STATE_FILE);
  // The packaged app for Apple Silicon carries the PDF tools and runs them from its data folder; the Intel build, which
  // is not released, finds them on the PATH.
  const shouldInstallCarriedPdfTools = app.isPackaged && process.platform === "darwin" && process.arch === "arm64";
  // An app started from Finder or a Linux desktop launcher gets a minimal PATH; overlap login-shell PATH discovery
  // with local startup I/O, then prepend carried PDF tools first on PATH once desktop PATH initialization settles.
  const [, pdfToolsFolder, , settings, savedWindowState] = await Promise.all([
    initializeDesktopPath(),
    shouldInstallCarriedPdfTools
      ? installCarriedPdfTools(process.resourcesPath, dataFolder, { prependToPath: false })
      : Promise.resolve(undefined),
    mkdir(startupOptions.boardsFolder, { recursive: true }),
    readSettings(settingsFile),
    readWindowState(windowStateFile, DEFAULT_WINDOW_LIMITS),
  ]);
  if (pdfToolsFolder !== undefined) {
    prependPdfToolsToPath(pdfToolsFolder);
  }
  const restoredWindowState = clampWindowState(savedWindowState, listDisplayWorkAreas(savedWindowState), DEFAULT_WINDOW_LIMITS);
  const allowedExportFolders = new Set<string>();
  const server = await startServer({
    boardsFolder: startupOptions.boardsFolder,
    settingsFile,
    rendererFolder: path.join(app.getAppPath(), "dist", "renderer"),
    agentPrograms: createAppAgentPrograms(startupOptions.fakeAgentProgram, settings.agentProgramCommands ?? {}, dataFolder),
    openSourcePage,
    openExternalLink,
    openSignInLink: openExternalLink,
    onExportCreated: (exportFolder) => {
      allowedExportFolders.add(exportFolder);
    },
    embedTokenInHtml: false,
    releaseChecker: new ReleaseChecker({ currentVersion: app.getVersion() }),
    uvSetup: { uvFolders: listUvFolders(), dataFolder, uvDownload: pinUvDownload() },
  });
  const window = new BrowserWindow({
    width: restoredWindowState.width,
    height: restoredWindowState.height,
    ...(restoredWindowState.x !== undefined && restoredWindowState.y !== undefined
      ? { x: restoredWindowState.x, y: restoredWindowState.y }
      : {}),
    minWidth: DEFAULT_WINDOW_LIMITS.minWidth,
    minHeight: DEFAULT_WINDOW_LIMITS.minHeight,
    title: "Deep Dive",
    // macOS uses an inset titlebar with traffic lights inside the top bar; Linux uses the native window frame with the menu bar hidden.
    ...(process.platform === "darwin"
      ? { titleBarStyle: "hiddenInset" as const }
      : { autoHideMenuBar: true, icon: WINDOW_ICON }),
    backgroundColor: WINDOW_BACKGROUNDS[settings.theme],
    webPreferences: { preload: path.join(app.getAppPath(), "dist", "preload.cjs"), contextIsolation: true, sandbox: true },
  });
  mainWindow = window;
  if (restoredWindowState.isMaximized) {
    window.maximize();
  }

  const initialBounds = window.getNormalBounds();
  const windowStatePersister = new WindowStatePersister(windowStateFile, {
    x: restoredWindowState.x ?? initialBounds.x,
    y: restoredWindowState.y ?? initialBounds.y,
    width: restoredWindowState.width,
    height: restoredWindowState.height,
  });
  const scheduleSaveWindowState = (): void => windowStatePersister.scheduleSave(window);
  window.on("resize", scheduleSaveWindowState);
  window.on("move", scheduleSaveWindowState);
  window.on("maximize", scheduleSaveWindowState);
  window.on("unmaximize", scheduleSaveWindowState);
  window.on("close", () => windowStatePersister.flushOnClose(window));

  // The window shows only the app: the page never navigates away, a frame loads only addresses on
  // the server, and no new windows open. Electron does not report a navigation that a sandboxed
  // card starts itself; the card's own script stops its links, and the app's policy blocks other pages.
  const serverOrigin = new URL(server.url).origin;
  window.webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  window.webContents.on("will-frame-navigate", (event) => {
    let targetOrigin: string | undefined;
    try {
      targetOrigin = new URL(event.url).origin;
    } catch {
      targetOrigin = undefined;
    }
    if (event.isMainFrame || targetOrigin !== serverOrigin) event.preventDefault();
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  // Deliver the per-launch API token exclusively to the main app frame via synchronous preload IPC, never to card iframes.
  window.webContents.ipc.on(GET_API_TOKEN_CHANNEL, (event) => {
    event.returnValue = event.senderFrame === window.webContents.mainFrame ? server.token : "";
  });
  // Set the HttpOnly SameSite=Strict session cookie in Electron's session so EventSource streams and card iframes authenticate cleanly.
  await window.webContents.session.cookies.set({
    url: server.url,
    name: SESSION_COOKIE_NAME,
    value: server.token,
    httpOnly: true,
    sameSite: "strict",
    path: "/",
  });
  // The windows that show sources close with the app's window.
  window.on("closed", () => {
    windowStatePersister.dispose();
    if (mainWindow === window) mainWindow = undefined;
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
  let isChoosingExportFolder = false;
  window.webContents.ipc.handle(CHOOSE_EXPORT_FOLDER_CHANNEL, async (event) => {
    if (event.senderFrame !== window.webContents.mainFrame) throw new Error("Only the app's page may open the export folder chooser.");
    if (isChoosingExportFolder) return null;
    isChoosingExportFolder = true;
    try {
      const chosen = await dialog.showOpenDialog(window, {
        title: "Choose export destination folder",
        properties: ["openDirectory", "createDirectory"],
      });
      return chosen.canceled ? null : (chosen.filePaths[0] ?? null);
    } finally {
      isChoosingExportFolder = false;
    }
  });
  window.webContents.ipc.handle(OPEN_EXPORT_FOLDER_CHANNEL, async (event, folderPath: unknown) => {
    if (event.senderFrame !== window.webContents.mainFrame) throw new Error("Only the app's page may open an exported folder.");
    if (typeof folderPath !== "string" || !path.isAbsolute(folderPath) || !allowedExportFolders.has(folderPath)) {
      throw new Error("Refused to open a folder that was not created by an export in this session.");
    }
    const stats = await lstat(folderPath).catch(() => undefined);
    if (stats === undefined || stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error("The exported folder no longer exists as a directory.");
    }
    const resolved = await realpath(folderPath).catch(() => undefined);
    if (resolved !== folderPath) {
      throw new Error("Refused to open a symlinked export folder.");
    }
    const errorMessage = await shell.openPath(folderPath);
    if (errorMessage !== "") throw new Error(errorMessage);
  });
  window.webContents.ipc.handle(OPEN_EXTERNAL_URL_CHANNEL, async (event, rawUrl: unknown) => {
    if (event.senderFrame !== window.webContents.mainFrame) {
      throw new Error("Only the app's page may open an external link.");
    }
    const parsed = parseHttpUrl(rawUrl);
    if (parsed === undefined) {
      throw new Error("Refused to open a link that is not http or https.");
    }
    await openExternalLink(parsed.toString());
  });
  // Quitting waits until the runs are stopped and the server is closed, bounded by a timeout so wedged I/O never hangs shutdown.
  // The app then exits: once will-quit was prevented, Electron ignores a second app.quit() and the app would keep running.
  let closing: Promise<void> | undefined;
  app.on("will-quit", (event) => {
    event.preventDefault();
    closing ??= Promise.race([
      server.close().catch((error: unknown) => console.error("Closing the server failed:", error)),
      new Promise<void>((resolve) =>
        setTimeout(() => {
          console.error(`Closing the server timed out after ${SERVER_CLOSE_TIMEOUT_MS} ms; forcing quit.`);
          resolve();
        }, SERVER_CLOSE_TIMEOUT_MS).unref(),
      ),
    ]).finally(() => app.exit(0));
  });
  await window.loadURL(server.url);
  if (focusRequestedBeforeWindowReady) {
    focusRequestedBeforeWindowReady = false;
    focusMainWindow();
  }
}

/**
 * Opens the source in a window of its own, in the PDF viewer built into Electron, which goes to the page
 * named in the address; the Mac's own PDF viewer cannot be told a page. Links in the source lead nowhere.
 */
async function openSourcePage(filePath: string, page: number): Promise<void> {
  const resolvedPath = await realpath(filePath).catch(() => path.resolve(filePath));
  const allowedFilePathnames = new Set([
    pathToFileURL(path.resolve(filePath)).pathname,
    pathToFileURL(resolvedPath).pathname,
  ]);
  const viewer = new BrowserWindow({
    width: 900,
    height: 1000,
    title: path.basename(filePath),
    ...(process.platform === "darwin" ? {} : { autoHideMenuBar: true, icon: WINDOW_ICON }),
    webPreferences: { plugins: true, contextIsolation: true, sandbox: true },
  });
  viewer.webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  viewer.webContents.on("will-navigate", (event) => event.preventDefault());
  viewer.webContents.on("will-frame-navigate", (event) => {
    let allowed = false;
    try {
      const target = new URL(event.url);
      if (target.protocol === "chrome-extension:" && target.host === CHROMIUM_PDF_VIEWER_EXTENSION_ID) {
        allowed = true;
      } else if (target.protocol === "file:" && target.host === "" && allowedFilePathnames.has(target.pathname)) {
        allowed = true;
      }
    } catch {
      allowed = false;
    }
    if (!allowed) event.preventDefault();
  });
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

const hasSingleInstanceLock = startupOptions.allowMultipleInstances || app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  if (!startupOptions.allowMultipleInstances) {
    app.on("second-instance", () => {
      focusMainWindow();
    });
  }
  app.on("activate", () => {
    focusMainWindow();
  });
  app.on("window-all-closed", () => app.quit());
  // A signal quits the app the same way as the menu does, through will-quit, which stops the runs first;
  // this does not rely on what Electron does with a signal by default.
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => app.quit());
  app.whenReady().then(openWindow).catch((error: unknown) => {
    console.error("Deep Dive could not start:", error);
    app.exit(1);
  });
}
