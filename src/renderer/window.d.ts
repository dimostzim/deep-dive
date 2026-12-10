// What the preload script gives the window.
interface Window {
  deepDive: {
    platform?: string;
    pathForFile(file: File): string;
    /** Opens the file chooser; resolves with the chosen file paths, none when the user cancels. */
    chooseFiles(): Promise<string[]>;
  };
}

declare module "*.css";
declare module "*.svg" {
  const assetUrl: string;
  export default assetUrl;
}
