// Verifies that the built dist/ bundle is complete and that the Electron preload script
// only uses sandbox-safe modules and exposes the expected window.deepDive bridge API.

import { parse } from "acorn";
import * as NodeEvents from "node:events";
import { readdir, readFile, stat } from "node:fs/promises";
import { isBuiltin } from "node:module";
import path from "node:path";
import * as NodeTimers from "node:timers";
import * as NodeURL from "node:url";
import * as NodeVM from "node:vm";

const REQUIRED_DIST_FILES = [
  "main.cjs",
  "preload.cjs",
  "icon.png",
  "deep_dive_plot_style.mplstyle",
  "requirements.lock.txt",
  "renderer/index.html",
  "renderer/app.js",
  "renderer/app.css",
] as const;

const EXPECTED_PRELOAD_FUNCTIONS = [
  "pathForFile",
  "chooseFiles",
  "chooseExportFolder",
  "openExportFolder",
  "openExternalUrl",
] as const;
const FORBIDDEN_LEGACY_V1_SYMBOLS = ["BoardStore", "/api/boards"] as const;
const PRELOAD_EXECUTION_TIMEOUT_MS = 1_000;

interface AstNode {
  type: string;
  [key: string]: unknown;
}

function isAstNode(value: unknown): value is AstNode {
  return typeof value === "object" && value !== null && "type" in value && typeof (value as { type?: unknown }).type === "string";
}

/** Walks a compiled CommonJS bundle AST and returns every static require() module specifier. */
export function collectStaticRequires(source: string, fileName: string): string[] {
  const program = parse(source, { ecmaVersion: "latest", sourceType: "script" }) as unknown as AstNode;
  const runtimeImports: string[] = [];

  const visit = (node: AstNode): void => {
    if (node.type === "ImportExpression") {
      throw new Error(`${fileName} contains a dynamic import() call.`);
    }
    if (node.type === "CallExpression") {
      const callee = node.callee;
      if (isAstNode(callee) && callee.type === "Identifier" && callee.name === "require") {
        const args = Array.isArray(node.arguments) ? node.arguments : [];
        const first = args[0];
        if (args.length !== 1 || !isAstNode(first) || first.type !== "Literal" || typeof first.value !== "string") {
          throw new Error(`${fileName} contains a dynamic require() call.`);
        }
        runtimeImports.push(first.value);
      }
    }
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) {
        for (const item of child) {
          if (isAstNode(item)) visit(item);
        }
      } else if (isAstNode(child)) {
        visit(child);
      }
    }
  };

  visit(program);
  return runtimeImports;
}

/** Verifies the compiled preload bundle's imports and executes it inside a mocked Electron preload sandbox. */
export function verifyPreloadBundle(source: string): void {
  const runtimeImports = collectStaticRequires(source, "dist/preload.cjs");
  const exposedGlobals = new Map<string, unknown>();
  const electron = {
    contextBridge: {
      exposeInMainWorld: (name: string, api: unknown) => {
        exposedGlobals.set(name, api);
      },
    },
    ipcRenderer: {
      invoke: () => Promise.resolve([]),
      sendSync: () => "mock-api-token",
    },
    webUtils: {
      getPathForFile: () => "",
    },
  };

  const sandboxModules = new Map<string, unknown>([
    ["electron", electron],
    ["electron/common", electron],
    ["electron/renderer", electron],
    ["events", NodeEvents],
    ["node:events", NodeEvents],
    ["timers", NodeTimers],
    ["node:timers", NodeTimers],
    ["url", NodeURL],
    ["node:url", NodeURL],
  ]);

  const unsupportedImports = [...new Set(runtimeImports)]
    .filter((moduleName) => !sandboxModules.has(moduleName))
    .sort();
  if (unsupportedImports.length > 0) {
    throw new Error(`Preload bundle contains unsupported sandbox imports: ${unsupportedImports.join(", ")}`);
  }

  const sandboxRequire = (moduleName: string): unknown => {
    if (!sandboxModules.has(moduleName)) {
      throw new Error(`Unsupported sandbox module requested during preload execution: ${moduleName}`);
    }
    return sandboxModules.get(moduleName);
  };

  NodeVM.runInNewContext(
    source,
    {
      process: { contextIsolated: true, platform: process.platform },
      require: sandboxRequire,
    },
    { filename: "preload.cjs", timeout: PRELOAD_EXECUTION_TIMEOUT_MS },
  );

  const deepDive = exposedGlobals.get("deepDive") as Record<string, unknown> | undefined;
  if (typeof deepDive !== "object" || deepDive === null) {
    throw new Error("Preload bundle did not expose window.deepDive via contextBridge.");
  }
  if (typeof deepDive.platform !== "string") {
    throw new Error("Preload bundle window.deepDive.platform is not a string.");
  }
  if (typeof deepDive.apiToken !== "string" || deepDive.apiToken === "") {
    throw new Error("Preload bundle window.deepDive.apiToken is missing.");
  }
  for (const apiName of EXPECTED_PRELOAD_FUNCTIONS) {
    if (typeof deepDive[apiName] !== "function") {
      throw new Error(`Preload bundle is missing function window.deepDive.${apiName}.`);
    }
  }
}

/** Verifies the compiled main bundle only imports Electron and Node.js built-ins and contains no removed legacy v1 board symbols/routes. */
export function verifyMainBundle(source: string): void {
  const runtimeImports = collectStaticRequires(source, "dist/main.cjs");
  const unexpectedImports = [...new Set(runtimeImports)]
    .filter((moduleName) => moduleName !== "electron" && !isBuiltin(moduleName))
    .sort();
  if (unexpectedImports.length > 0) {
    throw new Error(`Main bundle contains unbundled external imports: ${unexpectedImports.join(", ")}`);
  }
  for (const forbidden of FORBIDDEN_LEGACY_V1_SYMBOLS) {
    if (source.includes(forbidden)) {
      throw new Error(`Main bundle still contains removed legacy v1 symbol/route: ${forbidden}`);
    }
  }
}

/** Verifies all required compiled files, fonts, and main/preload bundles under `distFolder`. */
export async function verifyDistBundle(distFolder: string = path.resolve("dist")): Promise<{ fontFiles: string[] }> {
  for (const relativeFile of REQUIRED_DIST_FILES) {
    const filePath = path.join(distFolder, relativeFile);
    const info = await stat(filePath).catch(() => undefined);
    if (info === undefined || !info.isFile() || info.size === 0) {
      throw new Error(`Required build artifact is missing or empty: ${relativeFile}`);
    }
  }

  const assetsFolder = path.join(distFolder, "renderer", "assets");
  const assetEntries = await readdir(assetsFolder).catch(() => [] as string[]);
  const fontFiles = assetEntries.filter((entry) => /^inter-.*\.woff2$/i.test(entry)).sort();
  if (fontFiles.length === 0) {
    throw new Error("No bundled Inter font files (dist/renderer/assets/inter-*.woff2) were found.");
  }
  for (const fontFile of fontFiles) {
    const info = await stat(path.join(assetsFolder, fontFile));
    if (!info.isFile() || info.size === 0) {
      throw new Error(`Bundled font file is empty: renderer/assets/${fontFile}`);
    }
  }

  const [appCss, appJs] = await Promise.all([
    readFile(path.join(distFolder, "renderer", "app.css"), "utf8"),
    readFile(path.join(distFolder, "renderer", "app.js"), "utf8"),
  ]);
  for (const banner of ["daylight", "midnight"]) {
    const bannerUrl = new RegExp(String.raw`url\(["']?/assets/${banner}-[\w-]+\.svg["']?\)`);
    if (!bannerUrl.test(appCss)) {
      throw new Error(`The top bar is missing its ${banner} banner in app.css.`);
    }
  }
  for (const match of appCss.matchAll(/url\(["']?\/assets\/([^"')]+)["']?\)/g)) {
    const referenced = match[1];
    if (referenced === undefined) continue;
    const info = await stat(path.join(assetsFolder, referenced)).catch(() => undefined);
    if (info === undefined || !info.isFile() || info.size === 0) {
      throw new Error(`Asset referenced by app.css is missing or empty: renderer/assets/${referenced}`);
    }
  }
  for (const match of appJs.matchAll(/["']\/assets\/([^"']+)["']/g)) {
    const referenced = match[1];
    if (referenced === undefined) continue;
    const info = await stat(path.join(assetsFolder, referenced)).catch(() => undefined);
    if (info === undefined || !info.isFile() || info.size === 0) {
      throw new Error(`Asset referenced by app.js is missing or empty: renderer/assets/${referenced}`);
    }
  }

  const [preloadSource, mainSource] = await Promise.all([
    readFile(path.join(distFolder, "preload.cjs"), "utf8"),
    readFile(path.join(distFolder, "main.cjs"), "utf8"),
  ]);
  verifyPreloadBundle(preloadSource);
  verifyMainBundle(mainSource);
  return { fontFiles };
}

if (process.argv[1] !== undefined && NodeURL.pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const { fontFiles } = await verifyDistBundle();
  console.log(`Bundle verified: dist/main.cjs, dist/preload.cjs, dist/renderer/*, and ${fontFiles.length} Inter font files.`);
}
