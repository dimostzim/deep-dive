import assert from "node:assert/strict";
import { describe, it } from "node:test";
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
        openExportFolder: function (folderPath) { return electron.ipcRenderer.invoke("open-export-folder", folderPath); }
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

  it("accepts main bundles requiring only electron and Node built-ins, and rejects external packages", () => {
    assert.doesNotThrow(() => verifyMainBundle(`require("electron"); require("node:fs/promises"); require("path");`));
    assert.throws(() => verifyMainBundle(`require("electron"); require("parse5");`), /unbundled external imports: parse5/);
  });

  it("makes the Linux package depend on python3, which runs the filesystem worker", () => {
    assert.ok(createElectronBuilderConfig({}).deb.depends.includes("python3"));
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
});
