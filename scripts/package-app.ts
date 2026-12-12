// Builds and verifies dist/, then runs electron-builder for macOS (.dmg) and/or Linux (.deb).
// Local macOS builds without Apple signing environment variables are ad-hoc signed via electron-builder.config.mjs;
// supplying standard signing/notarization environment variables enables Developer ID signing and notarization.
// The macOS app for Apple Silicon is then checked with scripts/verify-packaged-app.ts.

import { execFileSync } from "node:child_process";
import path from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    platform: { type: "string" },
    arch: { type: "string" },
  },
});

const targetPlatform = values.platform ?? (process.platform === "darwin" ? "mac" : process.platform === "linux" ? "linux" : undefined);
if (targetPlatform !== "mac" && targetPlatform !== "linux" && targetPlatform !== "all") {
  console.error("usage: node scripts/package-app.ts --platform <mac|linux|all> [--arch <arm64|x64>]");
  process.exit(2);
}

const arch = values.arch;
if (arch !== undefined && arch !== "arm64" && arch !== "x64") {
  console.error(`Unsupported --arch "${arch}". Expected "arm64" or "x64".`);
  process.exit(2);
}

execFileSync(process.execPath, [path.resolve("scripts/build.ts")], { stdio: "inherit" });
execFileSync(process.execPath, [path.resolve("scripts/verify-bundle.ts")], { stdio: "inherit" });

const builderBin = path.resolve("node_modules/.bin/electron-builder");
const configPath = path.resolve("electron-builder.config.mjs");

function runBuilder(args: string[]): void {
  execFileSync(builderBin, ["--config", configPath, "--publish", "never", ...args], {
    stdio: "inherit",
    env: { ...process.env },
  });
}

function buildMac(macArch: "arm64" | "x64"): void {
  if (process.platform !== "darwin") {
    console.error("Building a macOS .dmg requires macOS.");
    process.exit(1);
  }
  runBuilder(["--mac", "dmg", `--${macArch}`]);
  if (macArch === "arm64") {
    execFileSync(process.execPath, [path.resolve("scripts/verify-packaged-app.ts"), path.resolve("release/mac-arm64/Deep Dive.app")], { stdio: "inherit" });
  }
}

function buildLinux(linuxArch: "arm64" | "x64"): void {
  runBuilder(["--linux", "deb", `--${linuxArch}`]);
}

if (targetPlatform === "mac") {
  buildMac(arch ?? "arm64");
} else if (targetPlatform === "linux") {
  buildLinux(arch ?? "x64");
} else {
  if (process.platform === "darwin") {
    buildMac(arch ?? "arm64");
  }
  buildLinux("x64");
}
