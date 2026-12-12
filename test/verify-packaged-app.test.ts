// Tests of the check of the PDF tools in a packaged macOS app, on stand-in apps whose tools are missing or do not run,
// and of the README's line on the poppler version that the app carries.

import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { POPPLER_PACKAGE } from "../scripts/carry-pdf-tools.ts";
import { verifyCarriedPdfTools } from "../scripts/verify-packaged-app.ts";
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

test("the README names the poppler version that the macOS app carries", async () => {
  const readme = await readFile(path.join(import.meta.dirname, "..", "README.md"), "utf8");
  assert.ok(readme.includes(`poppler ${POPPLER_PACKAGE.version}`), `README.md should name poppler ${POPPLER_PACKAGE.version}`);
  assert.ok(readme.includes(`https://poppler.freedesktop.org/poppler-${POPPLER_PACKAGE.version}.tar.xz`));
});
