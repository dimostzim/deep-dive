import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
// @ts-expect-error ESM packaging config without a .d.ts declaration.
import { createElectronBuilderConfig } from "../electron-builder.config.mjs";
import { verifyMainBundle, verifyPreloadBundle } from "../scripts/verify-bundle.ts";

describe("verify-bundle", () => {
  it("accepts a valid sandbox-safe preload bundle exposing deepDive", () => {
    const validPreload = `
      "use strict";
      var electron = require("electron");
      electron.contextBridge.exposeInMainWorld("deepDive", {
        platform: process.platform,
        apiToken: "mock-token",
        pathForFile: function () { return ""; },
        chooseFiles: function () { return electron.ipcRenderer.invoke("choose-files"); },
        chooseExportFolder: function () { return electron.ipcRenderer.invoke("choose-export-folder"); },
        openExportFolder: function (folderPath) { return electron.ipcRenderer.invoke("open-export-folder", folderPath); },
        openExternalUrl: function (url) { return electron.ipcRenderer.invoke("open-external-url", url); }
      });
    `;
    assert.doesNotThrow(() => verifyPreloadBundle(validPreload));
  });

  it("rejects unintended bare imports and dynamic requires in preload", () => {
    const badBareImport = `
      var fs = require("node:fs");
      require("electron").contextBridge.exposeInMainWorld("deepDive", {
        platform: "darwin",
        pathForFile: () => "",
        chooseFiles: () => Promise.resolve([]),
        chooseExportFolder: () => Promise.resolve(null),
        openExportFolder: () => Promise.resolve()
      });
    `;
    assert.throws(() => verifyPreloadBundle(badBareImport), /unsupported sandbox imports: node:fs/);

    const badDynamicRequire = `
      var name = "electron";
      require(name);
    `;
    assert.throws(() => verifyPreloadBundle(badDynamicRequire), /dynamic require/);

    const badDynamicImport = `
      import("electron");
    `;
    assert.throws(() => verifyPreloadBundle(badDynamicImport), /dynamic import/);
  });

  it("rejects a preload bundle missing required window.deepDive bridge methods", () => {
    const missingChooseFiles = `
      require("electron").contextBridge.exposeInMainWorld("deepDive", {
        platform: process.platform,
        apiToken: "mock-token",
        pathForFile: () => ""
      });
    `;
    assert.throws(() => verifyPreloadBundle(missingChooseFiles), /missing function window\.deepDive\.chooseFiles/);
  });

  it("accepts main bundles requiring only electron and Node built-ins, and rejects external packages or removed legacy v1 symbols", () => {
    assert.doesNotThrow(() => verifyMainBundle(`require("electron"); require("node:fs/promises"); require("path");`));
    assert.throws(() => verifyMainBundle(`require("electron"); require("parse5");`), /unbundled external imports: parse5/);
    assert.throws(() => verifyMainBundle(`class BoardStore {}`), /removed legacy v1 symbol\/route: BoardStore/);
    assert.throws(() => verifyMainBundle(`const p = "/api/boards";`), /removed legacy v1 symbol\/route: \/api\/boards/);
  });

  it("packages LICENSE, v2 Linux metadata, and required Linux runtime dependencies", () => {
    const config = createElectronBuilderConfig({});
    assert.ok(config.deb.depends.includes("python3"));
    assert.ok(config.deb.depends.includes("poppler-utils"));
    assert.ok(config.deb.depends.includes("bubblewrap"));
    assert.ok(config.deb.depends.includes("socat"));
    assert.ok(
      Array.isArray(config.extraResources) &&
        config.extraResources.some(
          (entry: { from?: string; to?: string }) => entry.from === "LICENSE" && entry.to === "LICENSE",
        ),
      "expected top-level LICENSE in extraResources",
    );
    assert.doesNotMatch(config.linux.synopsis, /visual research boards/i);
    assert.doesNotMatch(config.linux.desktop.entry.Comment, /visual research boards/i);
  });

  it("selects ad-hoc mac signing only when no release signing or notarization credentials are set", () => {
    const localConfig = createElectronBuilderConfig({});
    assert.equal(localConfig.mac.identity, "-");
    assert.equal(localConfig.mac.hardenedRuntime, false);
    assert.equal(localConfig.mac.notarize, false);

    for (const envVar of ["CSC_LINK", "CSC_NAME", "APPLE_ID", "APPLE_API_KEY", "APPLE_KEYCHAIN", "APPLE_KEYCHAIN_PROFILE"]) {
      const releaseConfig = createElectronBuilderConfig({ [envVar]: "configured-value" });
      assert.equal(releaseConfig.mac.hardenedRuntime, true, `expected hardenedRuntime=true for ${envVar}`);
      assert.equal(releaseConfig.mac.identity, undefined, `expected Developer ID auto-discovery for ${envVar}`);
      assert.equal(releaseConfig.mac.notarize, undefined, `expected notarization not disabled for ${envVar}`);
    }
  });

  it("keeps README installer download links aligned with package.json version", () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")) as { version: string };
    const readme = readFileSync(path.join(repoRoot, "README.md"), "utf8");
    const version = pkg.version;
    assert.ok(
      readme.includes(
        `[Deep-Dive-${version}-arm64.dmg](https://github.com/dimostzim/deep-dive/releases/download/v${version}/Deep-Dive-${version}-arm64.dmg)`,
      ),
      `README.md macOS installer link and label must match package.json version ${version}`,
    );
    assert.ok(
      readme.includes(
        `[deep-dive_${version}_amd64.deb](https://github.com/dimostzim/deep-dive/releases/download/v${version}/deep-dive_${version}_amd64.deb)`,
      ),
      `README.md Linux installer link and label must match package.json version ${version}`,
    );
    assert.ok(
      readme.includes(`sudo apt install ./deep-dive_${version}_amd64.deb`),
      `README.md Linux install command must match package.json version ${version}`,
    );
  });
});
