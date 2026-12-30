import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { InvalidExportRequest, validateExportDestinationFolder } from "../src/server/export-destination.ts";

describe("validateExportDestinationFolder", () => {
  let rootDir: string;
  let exportDest: string;
  let projectsDir: string;
  let dataDir: string;

  beforeEach(async () => {
    rootDir = await mkdtemp(path.join(tmpdir(), "deep-dive-export-dest-"));
    exportDest = path.join(rootDir, "exports");
    projectsDir = path.join(rootDir, "projects");
    dataDir = path.join(rootDir, "app-data");
    await Promise.all([
      mkdir(exportDest, { recursive: true }),
      mkdir(projectsDir, { recursive: true }),
      mkdir(dataDir, { recursive: true }),
    ]);
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  test("accepts an existing real absolute folder outside forbidden folders", async () => {
    const verified = await validateExportDestinationFolder(exportDest, [projectsDir, dataDir]);
    assert.equal(verified.realDest, await realpath(exportDest));
    assert.ok(Number.isInteger(verified.dev));
    assert.ok(Number.isInteger(verified.ino));
  });

  test("rejects empty, null-byte, relative, traversal, missing, file, symlink, and forbidden destinations", async () => {
    const regularFile = path.join(rootDir, "not-a-dir.txt");
    await writeFile(regularFile, "hi");
    const symlinkDest = path.join(rootDir, "symlink-dest");
    await symlink(exportDest, symlinkDest);
    const childDir = path.join(exportDest, "child");
    await mkdir(childDir);
    const symlinkParentSubdir = path.join(symlinkDest, "child");
    const insideProjects = path.join(projectsDir, "proj-a", "work");
    await mkdir(insideProjects, { recursive: true });
    const insideData = path.join(dataDir, "sub");
    await mkdir(insideData, { recursive: true });

    const invalidDestinations = [
      "",
      "   ",
      `${exportDest}\0bad`,
      "relative/path",
      "./exports",
      `${exportDest}/../exports`,
      path.join(rootDir, "does-not-exist"),
      regularFile,
      symlinkDest,
      symlinkParentSubdir,
      projectsDir,
      insideProjects,
      dataDir,
      insideData,
    ];

    for (const badDest of invalidDestinations) {
      await assert.rejects(
        () => validateExportDestinationFolder(badDest, [projectsDir, dataDir]),
        InvalidExportRequest,
        `expected InvalidExportRequest for destination ${JSON.stringify(badDest)}`,
      );
    }
  });
});
