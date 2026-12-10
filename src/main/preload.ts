// Gives the window what it needs from Electron: dropped file paths, file/folder choosers, and opening exported folders.

import { contextBridge, ipcRenderer, webUtils } from "electron";
import { CHOOSE_EXPORT_FOLDER_CHANNEL, CHOOSE_FILES_CHANNEL, OPEN_EXPORT_FOLDER_CHANNEL } from "./ipc-channels.ts";

contextBridge.exposeInMainWorld("deepDive", {
  platform: process.platform,
  pathForFile: (file: File): string => webUtils.getPathForFile(file),
  chooseFiles: (): Promise<string[]> => ipcRenderer.invoke(CHOOSE_FILES_CHANNEL),
  chooseExportFolder: (): Promise<string | null> => ipcRenderer.invoke(CHOOSE_EXPORT_FOLDER_CHANNEL),
  openExportFolder: (folderPath: string): Promise<void> => ipcRenderer.invoke(OPEN_EXPORT_FOLDER_CHANNEL, folderPath),
});
