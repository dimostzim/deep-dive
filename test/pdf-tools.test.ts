// Tests of the check that the PDF tools run, with the tools found on the PATH and with the tools the packaged macOS app carries.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  CARRIED_PDF_TOOLS_FOLDER,
  checkPdfToolsInstalled,
  INSTALLED_PDF_TOOLS_FOLDER,
  installCarriedPdfTools,
  installedPdfToolsFolder,
  PDF_TOOLS,
  PdfToolsUnavailable,
  prependPdfToolsToPath,
} from "../src/server/pdf-tools.ts";
import { popplerInstallHint } from "../src/server/platform.ts";

/** Writes stand-in PDF tools into `folder`: each named tool prints a version, or exits with an error when it is in `failing`. */
async function writeStandInTools(folder: string, tools: readonly string[], failing: string[] = []): Promise<void> {
  await mkdir(folder, { recursive: true });
  for (const tool of tools) {
    const toolPath = path.join(folder, tool);
    await writeFile(toolPath, failing.includes(tool) ? "#!/bin/sh\nexit 1\n" : `#!/bin/sh\necho "${tool} version 1" >&2\n`);
    await chmod(toolPath, 0o755);
  }
}

async function withPath<T>(folders: string[], body: () => Promise<T>, includeSystemDirs = true): Promise<T> {
  const previousPath = process.env.PATH;
  process.env.PATH = (includeSystemDirs ? [...folders, "/usr/bin", "/bin"] : folders).join(path.delimiter);
  try {
    return await body();
  } finally {
    process.env.PATH = previousPath;
  }
}

test("checkPdfToolsInstalled names pdftotext, which the start-up instruction uses, when it is not on the PATH", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-pdf-tools-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeStandInTools(root, ["pdftoppm", "pdfinfo"]);
  await withPath(
    [root],
    () =>
      assert.rejects(checkPdfToolsInstalled(), (error: unknown) => error instanceof PdfToolsUnavailable && error.message === `pdftotext was not found. ${popplerInstallHint()}`),
    false,
  );
});

test("checkPdfToolsInstalled says in plain words that a PDF tool on the PATH does not run", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-pdf-tools-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeStandInTools(root, ["pdftoppm", "pdfinfo", "pdftotext"], ["pdfinfo"]);
  await withPath([root], () =>
    assert.rejects(checkPdfToolsInstalled(), (error: unknown) => error instanceof PdfToolsUnavailable && error.message === `pdfinfo does not run. ${popplerInstallHint()}`),
  );
});

/** Says whether macOS's quarantine mark is on the file. */
function isQuarantined(file: string): boolean {
  return spawnSync("/usr/bin/xattr", ["-p", "com.apple.quarantine", file], { stdio: "ignore" }).status === 0;
}

/** Writes stand-in carried PDF tools into `<resourcesFolder>/pdf-tools`, marked as a browser download on macOS, as a downloaded app's are. */
async function writeCarriedTools(resourcesFolder: string): Promise<string> {
  const carriedFolder = path.join(resourcesFolder, CARRIED_PDF_TOOLS_FOLDER);
  await writeStandInTools(path.join(carriedFolder, "bin"), PDF_TOOLS);
  await mkdir(path.join(carriedFolder, "lib"), { recursive: true });
  await writeFile(path.join(carriedFolder, "lib", "libstandin.dylib"), "library bytes");
  await chmod(path.join(carriedFolder, "lib", "libstandin.dylib"), 0o644);
  if (process.platform === "darwin") execFileSync("/usr/bin/xattr", ["-w", "-r", "com.apple.quarantine", "0081;6b1d8d14;Safari;", carriedFolder]);
  return carriedFolder;
}

// The tests below switch the module to the installed copy of the carried tools for the rest of the file, so they come last.
test("the carried PDF tools are installed into the data folder without the quarantine mark, run from there, and an install is reused while complete", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-pdf-tools-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const resourcesFolder = path.join(root, "Resources");
  const dataFolder = path.join(root, "data");
  const carriedFolder = await writeCarriedTools(resourcesFolder);
  const installedParent = path.join(dataFolder, INSTALLED_PDF_TOOLS_FOLDER);
  // An earlier version's copy and an install that a stopped app left are removed; a recent install of another running app is kept.
  await mkdir(path.join(installedParent, "0123456789abcdef", "bin"), { recursive: true });
  await mkdir(path.join(installedParent, ".installing-stopped"), { recursive: true });
  await utimes(path.join(installedParent, ".installing-stopped"), new Date(0), new Date(0));
  await mkdir(path.join(installedParent, ".installing-running"), { recursive: true });

  await withPath([], async () => {
    const folder = await installCarriedPdfTools(resourcesFolder, dataFolder);
    assert.ok(folder !== undefined);
    assert.match(path.basename(folder), /^[0-9a-f]{16}$/);
    assert.equal(path.dirname(folder), installedParent);
    assert.equal(installedPdfToolsFolder(), folder);
    assert.equal(process.env.PATH?.split(path.delimiter)[0], path.join(folder, "bin"));
    assert.deepEqual((await readdir(installedParent)).sort(), [".installing-running", path.basename(folder)].sort());
    for (const file of ["bin/pdftoppm", "bin/pdfinfo", "bin/pdftotext", "lib/libstandin.dylib"]) {
      const carried = path.join(carriedFolder, file);
      const installed = path.join(folder, file);
      assert.deepEqual(await readFile(installed), await readFile(carried), file);
      assert.equal((await stat(installed)).mode & 0o777, (await stat(carried)).mode & 0o777, file);
      if (process.platform === "darwin") {
        assert.ok(isQuarantined(carried), `${file} is marked in the app`);
        assert.ok(!isQuarantined(installed), `${file} is not marked in the data folder`);
      }
    }
    await checkPdfToolsInstalled();

    // A complete copy is used again as it is; a copy with a file missing is made again.
    const installedTime = (await stat(path.join(folder, "bin", "pdfinfo"))).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(await installCarriedPdfTools(resourcesFolder, dataFolder), folder);
    assert.equal((await stat(path.join(folder, "bin", "pdfinfo"))).mtimeMs, installedTime);
    await rm(path.join(folder, "lib", "libstandin.dylib"));
    assert.equal(await installCarriedPdfTools(resourcesFolder, dataFolder), folder);
    assert.equal(await readFile(path.join(folder, "lib", "libstandin.dylib"), "utf8"), "library bytes");

    // Changed carried tools, as in a new version of the app, get a folder of their own, and the older copy is removed.
    await chmod(path.join(carriedFolder, "lib", "libstandin.dylib"), 0o644);
    await writeFile(path.join(carriedFolder, "lib", "libstandin.dylib"), "new library bytes");
    const newFolder = await installCarriedPdfTools(resourcesFolder, dataFolder);
    assert.ok(newFolder !== undefined && newFolder !== folder);
    assert.deepEqual((await readdir(installedParent)).sort(), [".installing-running", path.basename(newFolder)].sort());
  });
});

test("the clean-up removes only the copies and unfinished installs the app made, and keeps anything else in the PDF tools folder", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-pdf-tools-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const resourcesFolder = path.join(root, "Resources");
  const dataFolder = path.join(root, "data");
  await writeCarriedTools(resourcesFolder);
  const installedParent = path.join(dataFolder, INSTALLED_PDF_TOOLS_FOLDER);
  // Made by the app: an earlier version's copy and an install that a stopped app left.
  await mkdir(path.join(installedParent, "0123456789abcdef", "bin"), { recursive: true });
  await mkdir(path.join(installedParent, ".installing-stopped"), { recursive: true });
  await utimes(path.join(installedParent, ".installing-stopped"), new Date(0), new Date(0));
  // Not made by the app: a folder of saved diagnostic files, a file, and a link named like a copy.
  await mkdir(path.join(installedParent, "diagnostics"), { recursive: true });
  await writeFile(path.join(installedParent, "diagnostics", "pdfinfo-output.txt"), "kept");
  await writeFile(path.join(installedParent, "notes.txt"), "kept");
  const linkedFolder = path.join(root, "linked");
  await mkdir(linkedFolder);
  await symlink(linkedFolder, path.join(installedParent, "fedcba9876543210"));

  await withPath([], async () => {
    const folder = await installCarriedPdfTools(resourcesFolder, dataFolder);
    assert.ok(folder !== undefined);
    assert.deepEqual((await readdir(installedParent)).sort(), [path.basename(folder), "diagnostics", "fedcba9876543210", "notes.txt"].sort());
    assert.equal(await readFile(path.join(installedParent, "diagnostics", "pdfinfo-output.txt"), "utf8"), "kept");
  });
});

test("when the PDF tools folder is a link, the clean-up removes nothing behind it", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-pdf-tools-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const resourcesFolder = path.join(root, "Resources");
  const dataFolder = path.join(root, "data");
  await writeCarriedTools(resourcesFolder);
  const elsewhere = path.join(root, "elsewhere");
  await mkdir(path.join(elsewhere, "0123456789abcdef"), { recursive: true });
  await mkdir(dataFolder);
  await symlink(elsewhere, path.join(dataFolder, INSTALLED_PDF_TOOLS_FOLDER));
  await withPath([], async () => {
    await installCarriedPdfTools(resourcesFolder, dataFolder);
    assert.ok((await readdir(elsewhere)).includes("0123456789abcdef"));
  });
});

test("a copy whose bytes were damaged, at the same length, is written again from the carried files", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-pdf-tools-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const resourcesFolder = path.join(root, "Resources");
  const dataFolder = path.join(root, "data");
  const carriedFolder = await writeCarriedTools(resourcesFolder);
  await withPath([], async () => {
    const folder = await installCarriedPdfTools(resourcesFolder, dataFolder);
    assert.ok(folder !== undefined);
    const library = path.join(folder, "lib", "libstandin.dylib");
    await chmod(library, 0o644);
    await writeFile(library, "LIBRARY BYTES");
    assert.equal((await readFile(library)).length, (await readFile(path.join(carriedFolder, "lib", "libstandin.dylib"))).length);
    assert.equal(await installCarriedPdfTools(resourcesFolder, dataFolder), folder);
    assert.equal(await readFile(library, "utf8"), "library bytes");
  });
});

test("an installed PDF tool that is missing or does not run points to a new download of the app, not to Homebrew, even with a working poppler on the PATH", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-pdf-tools-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const resourcesFolder = path.join(root, "Resources");
  await writeCarriedTools(resourcesFolder);
  const otherPoppler = path.join(root, "other-poppler");
  await writeStandInTools(otherPoppler, PDF_TOOLS);
  await withPath([otherPoppler], async () => {
    const folder = await installCarriedPdfTools(resourcesFolder, path.join(root, "data"));
    assert.ok(folder !== undefined);
    await writeStandInTools(path.join(folder, "bin"), ["pdftoppm"], ["pdftoppm"]);
    await assert.rejects(checkPdfToolsInstalled(), {
      message: "pdftoppm, one of the PDF tools that come with Deep Dive, does not run. Download Deep Dive again and replace the app with the new copy.",
    });
    await writeStandInTools(path.join(folder, "bin"), ["pdftoppm"]);
    await rm(path.join(folder, "bin", "pdftotext"));
    await assert.rejects(checkPdfToolsInstalled(), {
      message: "pdftotext, one of the PDF tools that come with Deep Dive, is missing. Download Deep Dive again and replace the app with the new copy.",
    });
  });
});

test("when the PDF tools cannot be installed into the data folder, the check says so instead of using another poppler", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-pdf-tools-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const resourcesFolder = path.join(root, "Resources");
  await writeCarriedTools(resourcesFolder);
  const otherPoppler = path.join(root, "other-poppler");
  await writeStandInTools(otherPoppler, PDF_TOOLS);
  // The data folder is a file, so no folder can be made in it.
  const dataFolder = path.join(root, "data");
  await writeFile(dataFolder, "");
  await withPath([otherPoppler], async () => {
    assert.equal(await installCarriedPdfTools(resourcesFolder, dataFolder), undefined);
    assert.equal(installedPdfToolsFolder(), undefined);
    await assert.rejects(checkPdfToolsInstalled(), (error: unknown) =>
      error instanceof PdfToolsUnavailable && error.message.startsWith(`Deep Dive could not set up its PDF tools in ${path.join(dataFolder, INSTALLED_PDF_TOOLS_FOLDER)}: `),
    );
  });
});

test("installCarriedPdfTools({ prependToPath: false }) defers PATH mutation until prependPdfToolsToPath is called", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-pdf-tools-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const resourcesFolder = path.join(root, "Resources");
  const dataFolder = path.join(root, "data");
  await writeCarriedTools(resourcesFolder);
  await withPath(["/custom/first"], async () => {
    const pathBefore = process.env.PATH;
    const folder = await installCarriedPdfTools(resourcesFolder, dataFolder, { prependToPath: false });
    assert.ok(folder !== undefined);
    assert.equal(process.env.PATH, pathBefore, "PATH must not be mutated when prependToPath is false");
    prependPdfToolsToPath(folder);
    const segments = (process.env.PATH ?? "").split(path.delimiter);
    assert.equal(segments[0], path.join(folder, "bin"));
    assert.equal(segments[1], "/custom/first");
  });
});
