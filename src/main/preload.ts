// Gives the window the one thing it needs from Electron: the path of a dropped file.

import { contextBridge, webUtils } from "electron";

contextBridge.exposeInMainWorld("deepDive", {
  pathForFile: (file: File): string => webUtils.getPathForFile(file),
});
