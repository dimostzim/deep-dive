// Gives the window what it needs from Electron: the path of a dropped file, and the file chooser.

import { contextBridge, ipcRenderer, webUtils } from "electron";
import { CHOOSE_FILES_CHANNEL } from "./ipc-channels.ts";

contextBridge.exposeInMainWorld("deepDive", {
  platform: process.platform,
  pathForFile: (file: File): string => webUtils.getPathForFile(file),
  chooseFiles: (): Promise<string[]> => ipcRenderer.invoke(CHOOSE_FILES_CHANNEL),
});
