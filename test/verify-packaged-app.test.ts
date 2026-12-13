// Tests of the check of the PDF tools in a packaged macOS app, on stand-in apps whose tools are missing or do not run,
// and of the technical notes' line on the poppler version that the app carries.

import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { POPPLER_PACKAGE } from "../scripts/carry-pdf-tools.ts";
import { verifyAppFromDownload, verifyCarriedPdfTools } from "../scripts/verify-packaged-app.ts";
import { CARRIED_PDF_TOOLS_FOLDER } from "../src/server/pdf-tools.ts";

async function writeStandInApp(root: string, tools: Record<string, string>): Promise<string> {
  const appPath = path.join(root, "Deep Dive.app");
  const binFolder = path.join(appPath, "Contents", "Resources", CARRIED_PDF_TOOLS_FOLDER, "bin");
  await mkdir(binFolder, { recursive: true });
  for (const [tool, script] of Object.entries(tools)) {
    await writeFile(path.join(binFolder, tool), script);
    await chmod(path.join(binFolder, tool), 0o755);
  }
  return appPath;
}

test("verifyCarriedPdfTools fails when a carried PDF tool is missing", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-verify-app-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const appPath = await writeStandInApp(root, { pdftoppm: "#!/bin/sh\n", pdftotext: "#!/bin/sh\n" });
  await assert.rejects(verifyCarriedPdfTools(appPath), /pdfinfo carried in .* did not start/);
});

test("verifyCarriedPdfTools fails when a carried PDF tool does not run", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-verify-app-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const appPath = await writeStandInApp(root, {
    pdfinfo: "#!/bin/sh\necho 'dyld: Library not loaded' >&2\nexit 1\n",
    pdftoppm: "#!/bin/sh\n",
    pdftotext: "#!/bin/sh\n",
  });
  await assert.rejects(verifyCarriedPdfTools(appPath), /pdfinfo carried in .* does not run \(exit 1\): dyld: Library not loaded/);
});

test("verifyCarriedPdfTools fails when a carried PDF tool prints an error, such as fontconfig missing its configuration", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-verify-app-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const appPath = await writeStandInApp(root, {
    pdfinfo: "#!/bin/sh\necho 'Fontconfig error: Cannot load default config file' >&2\necho 'Pages: 1'\n",
    pdftoppm: "#!/bin/sh\n",
    pdftotext: "#!/bin/sh\n",
  });
  await assert.rejects(verifyCarriedPdfTools(appPath), /pdfinfo carried in .* printed an error: Fontconfig error/);
});

/**
 * The program of a stand-in app, run by Node. It makes the boards folder and installs stand-in PDF tools that pass
 * the check into the data folder, as the app does at start. Then, by `behaviour`: "fails-at-start" exits with code 1;
 * "works" shows its page in the DevTools list, as the app's window does, and quits with code 0 when asked;
 * "quits-badly" shows its page and exits with code 1 when asked to quit.
 */
const STAND_IN_PROGRAM = String.raw`
import { mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
const behaviour = process.argv[2];
const option = (name) => process.argv.find((arg) => arg.startsWith("--" + name + "="))?.slice(name.length + 3);
const bin = path.join(option("user-data-dir"), "pdf-tools", "0123456789abcdef", "bin");
mkdirSync(bin, { recursive: true });
const tools = {
  pdfinfo: "echo 'Pages: 1'",
  pdftotext: "echo 'Deep Dive checks its PDF tools'",
  pdftoppm: "for last; do :; done; printf 'P5\\n1 1\\n255\\n\\000' > \"$last.pgm\"",
};
for (const [tool, script] of Object.entries(tools)) {
  writeFileSync(path.join(bin, tool), "#!/bin/sh\n" + script + "\n");
  chmodSync(path.join(bin, tool), 0o755);
}
mkdirSync(option("boards-folder"), { recursive: true });
if (behaviour === "fails-at-start") setTimeout(() => process.exit(1), 100);
else {
  const devTools = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify(request.url === "/json/list" ? [{ type: "page", url: "http://127.0.0.1:1/" }] : []));
  });
  devTools.listen(0, "127.0.0.1", () => console.error("DevTools listening on ws://127.0.0.1:" + devTools.address().port + "/devtools/browser/stand-in"));
  process.on("SIGTERM", () => process.exit(behaviour === "quits-badly" ? 1 : 0));
}
`;

/** A stand-in Deep Dive.app whose program behaves as `behaviour` says, with a carried pdfinfo for the mark check. */
async function writeStandInDownloadApp(root: string, behaviour: string): Promise<string> {
  const appPath = path.join(root, "Deep Dive.app");
  const contents = path.join(appPath, "Contents");
  await mkdir(path.join(contents, "MacOS"), { recursive: true });
  await mkdir(path.join(contents, "Frameworks"), { recursive: true });
  await mkdir(path.join(contents, "Resources", CARRIED_PDF_TOOLS_FOLDER, "libexec"), { recursive: true });
  await writeFile(path.join(contents, "Resources", CARRIED_PDF_TOOLS_FOLDER, "libexec", "pdfinfo"), "carried");
  await writeFile(path.join(contents, "Resources", "stand-in.mjs"), STAND_IN_PROGRAM);
  await writeFile(
    path.join(contents, "Info.plist"),
    '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>CFBundleExecutable</key><string>Deep Dive</string></dict></plist>\n',
  );
  const program = path.join(contents, "MacOS", "Deep Dive");
  await writeFile(program, `#!/bin/sh\nexec '${process.execPath}' "$(dirname "$0")/../Resources/stand-in.mjs" ${behaviour} "$@"\n`);
  await chmod(program, 0o755);
  return appPath;
}

test("verifyAppFromDownload fails when the app exits at start after it made the boards folder and installed working tools", { skip: process.platform !== "darwin" }, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-verify-app-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(verifyAppFromDownload(await writeStandInDownloadApp(root, "fails-at-start")), /exited with code 1 before its window was ready/);
});

test("verifyAppFromDownload fails when the app exits with an error when asked to quit", { skip: process.platform !== "darwin" }, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-verify-app-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(verifyAppFromDownload(await writeStandInDownloadApp(root, "quits-badly")), /did not quit cleanly when asked: it exited with code 1/);
});

test("verifyAppFromDownload passes an app whose window is ready and that quits with code 0 when asked", { skip: process.platform !== "darwin" }, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-verify-app-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await verifyAppFromDownload(await writeStandInDownloadApp(root, "works"));
});

test("the technical notes name the poppler version that the macOS app carries", async () => {
  const notes = await readFile(path.join(import.meta.dirname, "..", "docs", "technical-notes.md"), "utf8");
  assert.ok(notes.includes(`poppler ${POPPLER_PACKAGE.version}`), `docs/technical-notes.md should name poppler ${POPPLER_PACKAGE.version}`);
  assert.ok(notes.includes(`https://poppler.freedesktop.org/poppler-${POPPLER_PACKAGE.version}.tar.xz`));
});
