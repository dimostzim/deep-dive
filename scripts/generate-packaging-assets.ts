// Generates macOS .icns, multi-size Linux PNG icons, and the 1x (640x432) + @2x (1280x864) DMG background PNGs
// from assets/icon/deep-dive-icon-1024.png and assets/packaging/dmg/dmg-background.svg.

import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const SOURCE_ICON = path.resolve("assets/icon/deep-dive-icon-1024.png");
const DMG_SVG = path.resolve("assets/packaging/dmg/dmg-background.svg");
const DMG_PNG_1X = path.resolve("assets/packaging/dmg/dmg-background.png");
const DMG_PNG_2X = path.resolve("assets/packaging/dmg/dmg-background@2x.png");
const ICNS_OUTPUT = path.resolve("assets/packaging/icon.icns");
const LINUX_ICONS_DIR = path.resolve("assets/packaging/icons");

const MAC_ICONSET_SIZES: readonly { name: string; pixels: number }[] = [
  { name: "icon_16x16.png", pixels: 16 },
  { name: "icon_16x16@2x.png", pixels: 32 },
  { name: "icon_32x32.png", pixels: 32 },
  { name: "icon_32x32@2x.png", pixels: 64 },
  { name: "icon_128x128.png", pixels: 128 },
  { name: "icon_128x128@2x.png", pixels: 256 },
  { name: "icon_256x256.png", pixels: 256 },
  { name: "icon_256x256@2x.png", pixels: 512 },
  { name: "icon_512x512.png", pixels: 512 },
  { name: "icon_512x512@2x.png", pixels: 1024 },
];

const LINUX_ICON_SIZES = [16, 22, 24, 32, 48, 64, 128, 256, 512] as const;

if (process.platform !== "darwin") {
  console.error("scripts/generate-packaging-assets.ts uses macOS sips and iconutil and must run on macOS.");
  process.exit(1);
}

await mkdir(LINUX_ICONS_DIR, { recursive: true });
for (const size of LINUX_ICON_SIZES) {
  const outPath = path.join(LINUX_ICONS_DIR, `${size}x${size}.png`);
  execFileSync("sips", ["-z", String(size), String(size), SOURCE_ICON, "--out", outPath], { stdio: "ignore" });
}

const tempRoot = await mkdtemp(path.join(tmpdir(), "deep-dive-iconset-"));
try {
  const iconsetDir = path.join(tempRoot, "DeepDive.iconset");
  await mkdir(iconsetDir, { recursive: true });
  for (const entry of MAC_ICONSET_SIZES) {
    const outPath = path.join(iconsetDir, entry.name);
    execFileSync("sips", ["-z", String(entry.pixels), String(entry.pixels), SOURCE_ICON, "--out", outPath], { stdio: "ignore" });
  }
  execFileSync("iconutil", ["-c", "icns", iconsetDir, "-o", ICNS_OUTPUT], { stdio: "inherit" });
} finally {
  await rm(tempRoot, { recursive: true, force: true });
}

execFileSync("rsvg-convert", ["-w", "640", "-h", "432", "-o", DMG_PNG_1X, DMG_SVG], { stdio: "inherit" });
execFileSync("rsvg-convert", ["-w", "1280", "-h", "864", "-o", DMG_PNG_2X, DMG_SVG], { stdio: "inherit" });
console.log("Generated packaging assets:", { ICNS_OUTPUT, LINUX_ICONS_DIR, DMG_PNG_1X, DMG_PNG_2X });
