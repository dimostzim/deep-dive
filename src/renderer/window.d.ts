// What the preload script gives the window.
interface Window {
  deepDive: {
    platform?: string;
    /** Per-launch API token provided exclusively to the main app frame by preload. */
    apiToken?: string;
    pathForFile(file: File): string;
    /** Opens the file chooser; resolves with the chosen file paths, none when the user cancels. */
    chooseFiles(): Promise<string[]>;
    /** Opens a native directory chooser for exporting pinned cards; resolves with the chosen path or null. */
    chooseExportFolder?(): Promise<string | null>;
    /** Opens an exported repository directory in the OS file manager. */
    openExportFolder?(folderPath: string): Promise<void>;
    /** Opens a validated http(s) URL in the user's default external browser. */
    openExternalUrl?(url: string): Promise<void>;
  };
}

declare module "*.css";
declare module "*.svg" {
  const assetUrl: string;
  export default assetUrl;
}
