import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import {
  DEFAULT_USER_DATA_FOLDER_NAME,
  InvalidStartupOptionError,
  parseStartupOptions,
} from "../src/main/startup-options.ts";

describe("startup-options", () => {
  const defaults = {
    homeDir: "/Users/scientist",
    appDataDir: "/Users/scientist/Library/Application Support",
    cwd: "/Users/scientist/workspace",
  };

  it("returns default boardsFolder and deep-dive userDataDir when no flags are passed", () => {
    const parsed = parseStartupOptions(["-psn_0_123456"], defaults);
    assert.deepEqual(parsed, {
      boardsFolder: path.resolve("/Users/scientist/Deep Dive"),
      userDataDir: path.resolve("/Users/scientist/Library/Application Support", DEFAULT_USER_DATA_FOLDER_NAME),
      fakeAgentProgram: false,
      allowMultipleInstances: false,
    });
  });

  it("parses --user-data-dir=/path and --user-data-dir /path forms", () => {
    const inline = parseStartupOptions(["--user-data-dir=/tmp/dd-inline"], defaults);
    assert.equal(inline.userDataDir, path.resolve("/tmp/dd-inline"));

    const split = parseStartupOptions(["--user-data-dir", "/tmp/dd-split"], defaults);
    assert.equal(split.userDataDir, path.resolve("/tmp/dd-split"));

    const relative = parseStartupOptions(["--user-data-dir", "local-data"], defaults);
    assert.equal(relative.userDataDir, path.resolve("/Users/scientist/workspace", "local-data"));
  });

  it("parses --boards-folder, --fake-agent-program, and --allow-multiple-instances", () => {
    const parsed = parseStartupOptions(
      ["--boards-folder", "/tmp/my-boards", "--fake-agent-program", "--allow-multiple-instances"],
      defaults,
    );
    assert.deepEqual(parsed, {
      boardsFolder: path.resolve("/tmp/my-boards"),
      userDataDir: path.resolve("/Users/scientist/Library/Application Support", DEFAULT_USER_DATA_FOLDER_NAME),
      fakeAgentProgram: true,
      allowMultipleInstances: true,
    });
  });

  it("rejects empty or missing --user-data-dir and --boards-folder values", () => {
    assert.throws(() => parseStartupOptions(["--user-data-dir="], defaults), InvalidStartupOptionError);
    assert.throws(() => parseStartupOptions(["--user-data-dir=   "], defaults), InvalidStartupOptionError);
    assert.throws(() => parseStartupOptions(["--user-data-dir"], defaults), InvalidStartupOptionError);
    assert.throws(() => parseStartupOptions(["--user-data-dir", "--fake-agent-program"], defaults), InvalidStartupOptionError);
    assert.throws(() => parseStartupOptions(["--boards-folder="], defaults), InvalidStartupOptionError);
    assert.throws(() => parseStartupOptions(["--boards-folder"], defaults), InvalidStartupOptionError);
  });
});
