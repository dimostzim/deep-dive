// What the preload script gives the window.
interface Window {
  deepDive: { pathForFile(file: File): string };
}

declare module "*.css";
