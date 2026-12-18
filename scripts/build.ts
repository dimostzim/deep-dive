// Builds the Electron main process, the preload script and the window into dist/.

import { build, type BuildOptions } from "esbuild";
import { copyFile, rm } from "node:fs/promises";

const node: BuildOptions = { bundle: true, platform: "node", format: "cjs", target: "node22", external: ["electron"] };

await rm("dist", { recursive: true, force: true });
await Promise.all([
  build({ ...node, entryPoints: ["src/main/main.ts"], outfile: "dist/main.cjs" }),
  build({ ...node, entryPoints: ["src/main/preload.ts"], outfile: "dist/preload.cjs" }),
  build({
    entryPoints: { app: "src/renderer/main.tsx" },
    outdir: "dist/renderer",
    bundle: true,
    platform: "browser",
    format: "esm",
    target: "chrome130",
    jsx: "automatic",
    loader: { ".woff2": "file", ".svg": "file", ".png": "file" },
    assetNames: "assets/[name]-[hash]",
    publicPath: "/",
    define: { "process.env.NODE_ENV": '"production"' },
    minify: true,
  }),
]);
await Promise.all([
  copyFile("src/renderer/index.html", "dist/renderer/index.html"),
  copyFile("assets/packaging/icons/256x256.png", "dist/icon.png"),
  copyFile("assets/v2/deep_dive_plot_style.mplstyle", "dist/deep_dive_plot_style.mplstyle"),
  copyFile("assets/v2/requirements.lock.txt", "dist/requirements.lock.txt"),
]);
