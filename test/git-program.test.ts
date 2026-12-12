// Tests of the search for a git that runs without asking anything, with stand-ins for macOS's /usr/bin/git stub,
// which opens Apple's dialog to install the Command Line Tools when they are missing, and for xcode-select.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { findWorkingGit } from "../src/server/git-program.ts";

async function writeProgram(file: string, script: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `#!/bin/sh\n${script}\n`);
  await chmod(file, 0o755);
}

/**
 * A folder like /usr/bin with the stand-in stub as its git, which leaves a mark when it runs; an xcode-select that
 * names a developer folder holding a git when `hasDeveloperTools`, or fails as it does without them.
 */
async function makeMac(t: TestContext, hasDeveloperTools: boolean) {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-git-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stubRan = path.join(root, "stub-ran");
  const systemFolder = path.join(root, "usr-bin");
  const stub = path.join(systemFolder, "git");
  await writeProgram(stub, `touch '${stubRan}'`);
  const developerFolder = path.join(root, "CommandLineTools");
  const xcodeSelect = path.join(root, "xcode-select");
  if (hasDeveloperTools) {
    await writeProgram(path.join(developerFolder, "usr", "bin", "git"), "exit 0");
    await writeProgram(xcodeSelect, `echo '${developerFolder}'`);
  } else {
    await writeProgram(xcodeSelect, "echo 'xcode-select: error: unable to get active developer directory' >&2; exit 2");
  }
  return { root, stub, stubRan, systemFolder, lookup: { platform: "darwin" as const, macosGitStub: stub, xcodeSelect } };
}

test("on a Mac without the Command Line Tools, the git stub does not count and is never run", async (t) => {
  const mac = await makeMac(t, false);
  assert.equal(await findWorkingGit({ ...mac.lookup, env: { PATH: mac.systemFolder } }), undefined);
  assert.equal(existsSync(mac.stubRan), false);
});

test("a link to the git stub, as another folder on the PATH may hold, does not count either", async (t) => {
  const mac = await makeMac(t, false);
  const linkFolder = path.join(mac.root, "links");
  await mkdir(linkFolder);
  await symlink(mac.stub, path.join(linkFolder, "git"));
  assert.equal(await findWorkingGit({ ...mac.lookup, env: { PATH: [linkFolder, mac.systemFolder].join(path.delimiter) } }), undefined);
  assert.equal(existsSync(mac.stubRan), false);
});

test("on a Mac with the Command Line Tools, the git stub counts", async (t) => {
  const mac = await makeMac(t, true);
  assert.equal(await findWorkingGit({ ...mac.lookup, env: { PATH: mac.systemFolder } }), mac.stub);
  assert.equal(existsSync(mac.stubRan), false);
});

test("another git on the PATH counts without the Command Line Tools, also when it comes after the stub", async (t) => {
  const mac = await makeMac(t, false);
  const homebrewGit = path.join(mac.root, "homebrew", "bin", "git");
  await writeProgram(homebrewGit, "exit 0");
  const env = { PATH: [mac.systemFolder, path.dirname(homebrewGit)].join(path.delimiter) };
  assert.equal(await findWorkingGit({ ...mac.lookup, env }), homebrewGit);
  assert.equal(existsSync(mac.stubRan), false);
});

test("on Linux the first git on the PATH counts, and a folder without one, or with a git that is not a program, is passed over", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-git-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const notAProgram = path.join(root, "a", "git");
  await mkdir(path.dirname(notAProgram), { recursive: true });
  await writeFile(notAProgram, "not a program");
  const git = path.join(root, "b", "git");
  await writeProgram(git, "exit 0");
  const env = { PATH: [path.join(root, "empty"), path.dirname(notAProgram), path.dirname(git)].join(path.delimiter) };
  assert.equal(await findWorkingGit({ platform: "linux", env }), git);
  assert.equal(await findWorkingGit({ platform: "linux", env: { PATH: "" } }), undefined);
});
