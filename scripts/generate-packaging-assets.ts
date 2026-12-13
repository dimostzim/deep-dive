// Generates macOS .icns, multi-size Linux PNG icons, and the 1x (640x432) + @2x (1280x864) DMG background PNGs
// from the Abyss icon and the DMG background.

import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const SOURCE_ICON = path.resolve("assets/branding/abyss.png");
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

// macOS 26 and later shrink an icon onto a grey plate unless it fills the shape of the macOS icon grid:
// a rounded square of 824 px in the middle of a 1024 px canvas.
const MAC_CANVAS = 1024;
const MAC_SHAPE = 824;
const MAC_SHAPE_CORNER_RADIUS = 185.4;
/** The side of the Abyss icon and the box of its art inside the soft edge, in pixels of the picture. */
const ABYSS_SIDE = 1254;
const ABYSS_ART = { left: 25, top: 46, right: 1220, bottom: 1216 };
/** How far the art reaches past the macOS shape, so that its rounder corners fall outside the shape. */
const MAC_ART_OVERSIZE = 1.07;

/** Writes the Abyss icon cut to the macOS shape, as a PNG of MAC_CANVAS pixels. */
async function writeMacIcon(workFolder: string, outPath: string): Promise<void> {
  const scale = (MAC_SHAPE * MAC_ART_OVERSIZE) / Math.min(ABYSS_ART.right - ABYSS_ART.left, ABYSS_ART.bottom - ABYSS_ART.top);
  const x = MAC_CANVAS / 2 - ((ABYSS_ART.left + ABYSS_ART.right) / 2) * scale;
  const y = MAC_CANVAS / 2 - ((ABYSS_ART.top + ABYSS_ART.bottom) / 2) * scale;
  const shapeEdge = (MAC_CANVAS - MAC_SHAPE) / 2;
  // rsvg-convert reads a picture only from the folder of the SVG that names it.
  await copyFile(SOURCE_ICON, path.join(workFolder, "abyss.png"));
  const svgPath = path.join(workFolder, "mac-icon.svg");
  await writeFile(
    svgPath,
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${MAC_CANVAS}" height="${MAC_CANVAS}">
<clipPath id="shape"><rect x="${shapeEdge}" y="${shapeEdge}" width="${MAC_SHAPE}" height="${MAC_SHAPE}" rx="${MAC_SHAPE_CORNER_RADIUS}"/></clipPath>
<image xlink:href="abyss.png" x="${x}" y="${y}" width="${ABYSS_SIDE * scale}" height="${ABYSS_SIDE * scale}" clip-path="url(#shape)"/>
</svg>
`,
  );
  execFileSync("rsvg-convert", ["-w", String(MAC_CANVAS), "-h", String(MAC_CANVAS), "-o", outPath, svgPath], { stdio: "inherit" });
}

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
  const macIcon = path.join(tempRoot, "mac-icon.png");
  await writeMacIcon(tempRoot, macIcon);
  const iconsetDir = path.join(tempRoot, "DeepDive.iconset");
  await mkdir(iconsetDir, { recursive: true });
  for (const entry of MAC_ICONSET_SIZES) {
    const outPath = path.join(iconsetDir, entry.name);
    execFileSync("sips", ["-z", String(entry.pixels), String(entry.pixels), macIcon, "--out", outPath], { stdio: "ignore" });
  }
  execFileSync("iconutil", ["-c", "icns", iconsetDir, "-o", ICNS_OUTPUT], { stdio: "inherit" });
} finally {
  await rm(tempRoot, { recursive: true, force: true });
}

execFileSync("rsvg-convert", ["-w", "640", "-h", "432", "-o", DMG_PNG_1X, DMG_SVG], { stdio: "inherit" });
execFileSync("rsvg-convert", ["-w", "1280", "-h", "864", "-o", DMG_PNG_2X, DMG_SVG], { stdio: "inherit" });
console.log("Generated packaging assets:", { ICNS_OUTPUT, LINUX_ICONS_DIR, DMG_PNG_1X, DMG_PNG_2X });
