// Gives the window what it needs from Electron: dropped file paths, file/folder choosers, and opening exported folders.

import { contextBridge, ipcRenderer, webUtils } from "electron";
import {
  CHOOSE_EXPORT_FOLDER_CHANNEL,
  CHOOSE_FILES_CHANNEL,
  GET_API_TOKEN_CHANNEL,
  OPEN_EXPORT_FOLDER_CHANNEL,
  OPEN_EXTERNAL_URL_CHANNEL,
} from "./ipc-channels.ts";

const apiToken = ipcRenderer.sendSync(GET_API_TOKEN_CHANNEL) as string;

contextBridge.exposeInMainWorld("deepDive", {
  platform: process.platform,
  apiToken,
  pathForFile: (file: File): string => webUtils.getPathForFile(file),
  chooseFiles: (): Promise<string[]> => ipcRenderer.invoke(CHOOSE_FILES_CHANNEL),
  chooseExportFolder: (): Promise<string | null> => ipcRenderer.invoke(CHOOSE_EXPORT_FOLDER_CHANNEL),
  openExportFolder: (folderPath: string): Promise<void> => ipcRenderer.invoke(OPEN_EXPORT_FOLDER_CHANNEL, folderPath),
  openExternalUrl: (url: string): Promise<void> => ipcRenderer.invoke(OPEN_EXTERNAL_URL_CHANNEL, url),
});
