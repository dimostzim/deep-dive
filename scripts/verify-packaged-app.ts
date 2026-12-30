// Verifies a packaged macOS app for Apple Silicon: the app's signature holds, every PDF tool it carries runs from the
// app with a bare PATH and draws text whose font the PDF does not embed, and every carried program and library
// runs on the oldest macOS version that the app supports; and a copy of the app marked as a browser download and
// started from a read-only disk image installs its PDF tools into its data folder without the mark, runs them from
// there, and quits with code 0 on a signal.
// Usage: node scripts/verify-packaged-app.ts "/path/to/Deep Dive.app"

import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { CARRIED_PDF_TOOLS_FOLDER, INSTALLED_PDF_TOOLS_FOLDER, PDF_TOOLS } from "../src/server/pdf-tools.ts";

const CHECK_TEXT = "Deep Dive checks its PDF tools";
const APP_START_TIMEOUT_MS = 30_000;
/** Longer than the app's own bound on closing its server on quit. */
const APP_QUIT_TIMEOUT_MS = 15_000;
/** Cold macOS syspolicyd scanning of ~49 freshly written poppler dylibs can take ~50 s on first run (subsequent runs take <50 ms); a tool held by macOS on a Gatekeeper prompt waits forever. */
const TOOL_TIMEOUT_MS = 90_000;
/** The mark that a browser puts on a downloaded file, as Safari writes it. */
const QUARANTINE = { name: "com.apple.quarantine", value: "0081;6b1d8d14;Safari;" };

/** Throws when a PDF tool that the app carries is missing, does not run, prints an error or needs a newer macOS than the app. */
export async function verifyCarriedPdfTools(appPath: string): Promise<void> {
  const pdfToolsFolder = path.resolve(appPath, "Contents", "Resources", CARRIED_PDF_TOOLS_FOLDER);
  await checkPdfToolsRun(path.join(pdfToolsFolder, "bin"), `carried in ${appPath}`);
  const minimumMacos = execFileSync("/usr/bin/plutil", ["-extract", "LSMinimumSystemVersion", "raw", path.join(appPath, "Contents", "Info.plist")], { encoding: "utf8" }).trim();
  for (const folder of ["libexec", "lib"]) {
    for (const name of await readdir(path.join(pdfToolsFolder, folder))) {
      const file = path.join(pdfToolsFolder, folder, name);
      const fileMinimum = readMinimumMacos(file);
      if (compareVersions(fileMinimum, minimumMacos) > 0) {
        throw new Error(`${path.join(folder, name)} needs macOS ${fileMinimum}, but the app supports macOS ${minimumMacos} and later.`);
      }
    }
  }
}

/**
 * Throws unless a copy of the app, with its files marked as a browser download marks them and started from a
 * read-only disk image, shows its window without exiting first, installs its PDF tools into its data folder with no
 * installed file marked, the installed tools run, and the app quits with code 0 soon after SIGTERM. macOS starts a marked app only after the user allows it
 * (Open Anyway), which a check cannot do; so the programs that start the app, in Contents/MacOS and
 * Contents/Frameworks, are left unmarked, as the user's approval would let them run. Every other file, the carried
 * PDF tools among them, keeps the mark.
 */
export async function verifyAppFromDownload(appPath: string): Promise<void> {
  const workFolder = await mkdtemp(path.join(tmpdir(), "deep-dive-verify-download-"));
  const imageFolder = path.join(workFolder, "image");
  const copyPath = path.join(imageFolder, path.basename(appPath));
  const mountFolder = path.join(workFolder, "mount");
  const dataFolder = path.join(workFolder, "app-data");
  const boardsFolder = path.join(workFolder, "boards");
  let app: ChildProcess | undefined;
  let isMounted = false;
  try {
    execFileSync("/usr/bin/ditto", [path.resolve(appPath), copyPath]);
    execFileSync("/usr/bin/xattr", ["-w", "-r", QUARANTINE.name, QUARANTINE.value, copyPath]);
    execFileSync("/usr/bin/xattr", ["-d", "-r", QUARANTINE.name, path.join(copyPath, "Contents", "MacOS"), path.join(copyPath, "Contents", "Frameworks")]);
    execFileSync("/usr/bin/xattr", ["-d", QUARANTINE.name, copyPath, path.join(copyPath, "Contents")]);
    execFileSync("/usr/bin/hdiutil", ["create", "-quiet", "-srcfolder", imageFolder, "-volname", "Deep Dive check", "-format", "UDZO", path.join(workFolder, "app.dmg")]);
    await mkdir(mountFolder);
    execFileSync("/usr/bin/hdiutil", ["attach", "-quiet", "-readonly", "-nobrowse", "-mountpoint", mountFolder, path.join(workFolder, "app.dmg")]);
    isMounted = true;
    const mountedApp = path.join(mountFolder, path.basename(appPath));
    const carriedPdfinfo = path.join(mountedApp, "Contents", "Resources", CARRIED_PDF_TOOLS_FOLDER, "libexec", "pdfinfo");
    if (!isQuarantined(carriedPdfinfo)) throw new Error(`the disk image lost the quarantine mark of ${carriedPdfinfo}, so the check would show nothing.`);

    const executable = execFileSync("/usr/bin/plutil", ["-extract", "CFBundleExecutable", "raw", path.join(mountedApp, "Contents", "Info.plist")], { encoding: "utf8" }).trim();
    // The DevTools list on a port of the system's choosing shows when the window has loaded the app's page.
    const started = spawn(path.join(mountedApp, "Contents", "MacOS", executable), [
      `--user-data-dir=${dataFolder}`,
      `--boards-folder=${boardsFolder}`,
      "--fake-agent-program",
      "--allow-multiple-instances",
      "--remote-debugging-port=0",
    ], { stdio: ["ignore", "ignore", "pipe"] });
    app = started;
    const exited = once(started, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
    let devToolsPort: string | undefined;
    let stderr = "";
    started.stderr.setEncoding("utf8");
    started.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-4096);
      devToolsPort ??= /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderr)?.[1];
    });
    // The app installs its PDF tools, makes the boards folder and starts its server before its window loads the page.
    const startDeadline = Date.now() + APP_START_TIMEOUT_MS;
    while (!(devToolsPort !== undefined && (await showsAppPage(devToolsPort)))) {
      if (hasExited(started)) throw new Error(`${appPath} ${describeExit(started)} before its window was ready.`);
      if (Date.now() > startDeadline) throw new Error(`${appPath} did not show its window within ${APP_START_TIMEOUT_MS / 1000} s.`);
      await sleep(200);
    }

    const installedParent = path.join(dataFolder, INSTALLED_PDF_TOOLS_FOLDER);
    const installed = (await readdir(installedParent).catch(() => [])).filter((name) => !name.startsWith("."));
    if (installed.length !== 1) throw new Error(`${appPath} did not install its PDF tools into one folder of ${installedParent} (found: ${installed.join(", ") || "none"}).`);
    const installedFolder = path.join(installedParent, installed[0]!);
    const files = await listFiles(installedFolder);
    const marked = files.filter(isQuarantined);
    if (marked.length > 0) throw new Error(`${marked.length} of the ${files.length} installed PDF tool files carry the quarantine mark, such as ${marked[0]}.`);
    await checkPdfToolsRun(path.join(installedFolder, "bin"), `installed by ${appPath} in ${installedFolder}`);

    if (hasExited(started)) throw new Error(`${appPath} ${describeExit(started)} while its PDF tools were checked, before it was asked to quit.`);
    started.kill("SIGTERM");
    const quit = await Promise.race([exited.then(() => true), sleep(APP_QUIT_TIMEOUT_MS).then(() => false)]);
    if (!quit) throw new Error(`${appPath} was still running ${APP_QUIT_TIMEOUT_MS / 1000} s after it was asked to quit.`);
    if (started.exitCode !== 0) throw new Error(`${appPath} did not quit cleanly when asked: it ${describeExit(started)}.`);
  } finally {
    if (app !== undefined && app.exitCode === null && app.signalCode === null) {
      const exited = once(app, "exit");
      app.kill("SIGKILL");
      await exited;
    }
    if (isMounted) execFileSync("/usr/bin/hdiutil", ["detach", "-quiet", "-force", mountFolder]);
    await rm(workFolder, { recursive: true, force: true });
  }
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function describeExit(child: ChildProcess): string {
  return child.signalCode !== null ? `was ended by ${child.signalCode}` : `exited with code ${child.exitCode}`;
}

/** Whether the DevTools list on `port` holds a page of the app's server, which the window loads once the app is ready. */
async function showsAppPage(port: string): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`);
    const targets = (await response.json()) as { type?: string; url?: string }[];
    return targets.some((target) => target.type === "page" && target.url?.startsWith("http://127.0.0.1:") === true);
  } catch {
    return false;
  }
}

async function listFiles(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
}

function isQuarantined(file: string): boolean {
  return spawnSync("/usr/bin/xattr", ["-p", QUARANTINE.name, file], { stdio: "ignore" }).status === 0;
}

/**
 * Throws when a PDF tool in `binFolder` does not start, does not run, prints an error, is held longer than
 * TOOL_TIMEOUT_MS (as macOS holds a marked tool on its prompt), or does not read and draw the check PDF.
 */
async function checkPdfToolsRun(binFolder: string, where: string): Promise<void> {
  const workFolder = await mkdtemp(path.join(tmpdir(), "deep-dive-verify-pdf-tools-"));
  try {
    const pdfPath = path.join(workFolder, "check.pdf");
    await writeFile(pdfPath, await writeCheckPdf());
    // A bare PATH and an empty home folder, as on a Mac without Homebrew and with no fontconfig cache yet.
    const env = { PATH: "/usr/bin:/bin", HOME: workFolder };
    const runTool = (tool: string, args: string[]): string => {
      const result = spawnSync(path.join(binFolder, tool), args, { cwd: workFolder, env, encoding: "utf8", timeout: TOOL_TIMEOUT_MS, killSignal: "SIGKILL" });
      if (result.error !== undefined && (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
        throw new Error(`${tool} ${where} did not finish within ${TOOL_TIMEOUT_MS / 1000} s; macOS may hold it on a prompt.`);
      }
      if (result.error !== undefined) throw new Error(`${tool} ${where} did not start: ${result.error.message}`);
      if (result.status !== 0) throw new Error(`${tool} ${where} does not run (exit ${result.status ?? result.signal}): ${result.stderr.trim()}`);
      if (result.stderr.trim() !== "") throw new Error(`${tool} ${where} printed an error: ${result.stderr.trim()}`);
      return result.stdout;
    };
    if (!/^Pages:\s+1$/m.test(runTool("pdfinfo", [pdfPath]))) throw new Error(`pdfinfo ${where} did not count the one page of the check PDF.`);
    if (!runTool("pdftotext", [pdfPath, "-"]).includes(CHECK_TEXT)) throw new Error(`pdftotext ${where} did not read the text of the check PDF.`);
    runTool("pdftoppm", ["-gray", "-r", "72", "-singlefile", pdfPath, path.join(workFolder, "page")]);
    if (!hasDarkPixels(await readFile(path.join(workFolder, "page.pgm")))) {
      throw new Error(`pdftoppm ${where} drew no text on the check page, whose font is not embedded.`);
    }
  } finally {
    await rm(workFolder, { recursive: true, force: true });
  }
}

/** A one-page PDF whose text is set in Helvetica, one of the standard fonts that a PDF names without embedding. */
async function writeCheckPdf(): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage([300, 100]).drawText(CHECK_TEXT, { x: 10, y: 40, size: 14, font });
  return pdf.save();
}

/** Whether a binary PGM image (P5, 8 bits) has a pixel darker than mid grey. */
function hasDarkPixels(pgm: Buffer): boolean {
  const header = /^P5\s+\d+\s+\d+\s+255\s/.exec(pgm.subarray(0, 64).toString("latin1"));
  if (header === null) throw new Error("pdftoppm did not write an 8-bit grey PGM image.");
  return pgm.subarray(header[0].length).some((value) => value < 128);
}

/** The oldest macOS version that a Mach-O file states it runs on. */
function readMinimumMacos(file: string): string {
  const loadCommands = execFileSync("/usr/bin/otool", ["-l", file], { encoding: "utf8" });
  const minimum = /cmd LC_BUILD_VERSION[\s\S]*?\n\s*minos (\S+)/.exec(loadCommands) ?? /cmd LC_VERSION_MIN_MACOSX[\s\S]*?\n\s*version (\S+)/.exec(loadCommands);
  if (minimum === null) throw new Error(`${file} states no minimum macOS version.`);
  return minimum[1]!;
}

function compareVersions(a: string, b: string): number {
  const partsA = a.split(".").map(Number);
  const partsB = b.split(".").map(Number);
  for (let index = 0; index < Math.max(partsA.length, partsB.length); index++) {
    const difference = (partsA[index] ?? 0) - (partsB[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

if (process.argv[1] !== undefined && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const appPath = process.argv[2];
  if (appPath === undefined) {
    console.error('usage: node scripts/verify-packaged-app.ts "/path/to/Deep Dive.app"');
    process.exit(2);
  }
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", appPath], { stdio: "inherit" });
  await verifyCarriedPdfTools(appPath);
  await verifyAppFromDownload(appPath);
  console.log(`Packaged app verified: ${appPath} is signed, its ${PDF_TOOLS.join(", ")} run and draw text, a copy marked as a download and opened from a read-only disk image installs them into its data folder without the mark and runs them from there, and it quits when asked.`);
}
