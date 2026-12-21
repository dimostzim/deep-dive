// The channels on which the window asks the Electron main process for something.

/** Opens the file chooser and answers with the paths of the chosen files, none when the user cancels. */
export const CHOOSE_FILES_CHANNEL = "choose-files";

/** Opens a directory chooser for exporting pinned cards and answers with the chosen folder path, or null when cancelled. */
export const CHOOSE_EXPORT_FOLDER_CHANNEL = "choose-export-folder";

/** Opens a previously exported folder in the OS file manager; strictly limited to folders created by the server in this session. */
export const OPEN_EXPORT_FOLDER_CHANNEL = "open-export-folder";

/** Opens a validated http(s) URL in the user's default external browser. */
export const OPEN_EXTERNAL_URL_CHANNEL = "open-external-url";

/** Synchronously returns the per-launch local server API token to the main app frame only. */
export const GET_API_TOKEN_CHANNEL = "get-api-token";
