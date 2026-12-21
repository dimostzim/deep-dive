// Tests for shell network lockdown when `webAccess: false` vs `webAccess: true`
// across Claude Code and Codex adapters (plus hot-spare sessionKey isolation).

import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ClaudeCodeConnection } from "../../src/agent-programs/claude-code.ts";
import { CodexConnection } from "../../src/agent-programs/codex.ts";

const STAND_IN_CLAUDE = fileURLToPath(new URL("../stand-in-claude.ts", import.meta.url));
const STAND_IN_CODEX = fileURLToPath(new URL("../stand-in-codex.ts", import.meta.url));

async function waitForSpares(folder: string, expectedCount: number): Promise<{ pid: number; args: string[] }[]> {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    try {
      const raw = await readFile(path.join(folder, "stand-in-spares.jsonl"), "utf8");
      const rows = raw
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { pid: number; args: string[] });
      if (rows.length >= expectedCount) return rows;
    } catch {
      // Not written yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${expectedCount} hot-spare entries in ${folder}`);
}

describe("AgentProgram shell network lockdown for webAccess: false vs true", () => {
  test("ClaudeCodeConnection locks sandbox.network.allowedDomains to [] when webAccess: false and enables ['*'] when webAccess: true", async () => {
    const boardFolder = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v131-web-claude-")));
    const packageCacheFolder = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v131-web-claude-cache-")));
    const connection = new ClaudeCodeConnection(STAND_IN_CLAUDE, { stopGraceMs: 200 });
    try {
      const baseReq = {
        boardFolder,
        instruction: "finish",
        model: "sonnet",
        effort: "medium",
        runLogFile: path.join(boardFolder, "run.jsonl"),
        packageCacheFolder,
        pythonsFolder: path.join(boardFolder, "pythons"),
        uvPath: path.join(boardFolder, "uv"),
      };
      const valueOf = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

      // webAccess: true -> shell network allowedDomains is ["*"] and WebFetch/WebSearch are allowed.
      await connection.startRun({ ...baseReq, runLogFile: path.join(boardFolder, "run-on.jsonl"), webAccess: true }, () => {}).done;
      const callOn = JSON.parse(await readFile(path.join(boardFolder, "stand-in-call.json"), "utf8")) as {
        args: string[];
        pid: number;
      };
      const settingsOn = JSON.parse(valueOf(callOn.args, "--settings")!) as {
        sandbox: { network: { allowedDomains: string[] } };
      };
      assert.deepEqual(settingsOn.sandbox.network.allowedDomains, ["*"]);
      assert.equal(valueOf(callOn.args, "--allowedTools"), "Bash,WebFetch,WebSearch");
      assert.ok(!callOn.args.includes("--disallowedTools"));

      const sparesAfterOn = await waitForSpares(boardFolder, 1);
      const webOnSparePid = sparesAfterOn[0]!.pid;

      // webAccess: false -> shell network allowedDomains MUST be [] (NEVER ["*"]), WebFetch/WebSearch disabled, hot spare isolated.
      await connection.startRun({ ...baseReq, runLogFile: path.join(boardFolder, "run-off.jsonl"), webAccess: false }, () => {}).done;
      const callOff = JSON.parse(await readFile(path.join(boardFolder, "stand-in-call.json"), "utf8")) as {
        args: string[];
        pid: number;
      };
      assert.notEqual(callOff.pid, webOnSparePid, "webAccess: false must not reuse a webAccess: true hot spare");
      const settingsOff = JSON.parse(valueOf(callOff.args, "--settings")!) as {
        sandbox: { network: { allowedDomains: string[] } };
      };
      assert.deepEqual(settingsOff.sandbox.network.allowedDomains, []);
      assert.equal(valueOf(callOff.args, "--allowedTools"), "Bash");
      assert.equal(valueOf(callOff.args, "--disallowedTools"), "WebFetch,WebSearch");
      assert.ok(!valueOf(callOff.args, "--tools")?.includes("WebSearch"));
      assert.ok(!valueOf(callOff.args, "--tools")?.includes("WebFetch"));
    } finally {
      await connection.close();
      await rm(boardFolder, { recursive: true, force: true });
      await rm(packageCacheFolder, { recursive: true, force: true });
    }
  });

  test("CodexConnection sets sandbox_workspace_write.network_access=false when webAccess: false and true when webAccess: true", async () => {
    const boardFolder = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v131-web-codex-")));
    const packageCacheFolder = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v131-web-codex-cache-")));
    const connection = new CodexConnection(STAND_IN_CODEX, { stopGraceMs: 200 });
    try {
      const baseReq = {
        boardFolder,
        instruction: "finish",
        model: "gpt-stand-in",
        effort: "medium",
        runLogFile: path.join(boardFolder, "run.jsonl"),
        packageCacheFolder,
        pythonsFolder: path.join(boardFolder, "pythons"),
        uvPath: path.join(boardFolder, "uv"),
      };
      const configsOf = (args: string[]) => args.flatMap((arg, idx) => (arg === "--config" ? [args[idx + 1]] : []));

      // webAccess: true -> network_access=true and web_search="live"
      await connection.startRun({ ...baseReq, runLogFile: path.join(boardFolder, "run-on.jsonl"), webAccess: true }, () => {}).done;
      const callOn = JSON.parse(await readFile(path.join(boardFolder, "stand-in-call.json"), "utf8")) as {
        args: string[];
        pid: number;
      };
      const onConfigs = configsOf(callOn.args);
      assert.ok(onConfigs.includes('web_search="live"'));
      assert.ok(onConfigs.includes("sandbox_workspace_write.network_access=true"));
      assert.ok(!onConfigs.includes("sandbox_workspace_write.network_access=false"));

      const sparesAfterOn = await waitForSpares(boardFolder, 1);
      const webOnSparePid = sparesAfterOn[0]!.pid;

      // webAccess: false -> network_access=false (NEVER true) and web_search="disabled"
      await connection.startRun({ ...baseReq, runLogFile: path.join(boardFolder, "run-off.jsonl"), webAccess: false }, () => {}).done;
      const callOff = JSON.parse(await readFile(path.join(boardFolder, "stand-in-call.json"), "utf8")) as {
        args: string[];
        pid: number;
      };
      assert.notEqual(callOff.pid, webOnSparePid, "webAccess: false must not reuse a webAccess: true Codex hot spare");
      const offConfigs = configsOf(callOff.args);
      assert.ok(offConfigs.includes('web_search="disabled"'));
      assert.ok(!offConfigs.includes('web_search="live"'));
      assert.ok(offConfigs.includes("sandbox_workspace_write.network_access=false"));
      assert.ok(!offConfigs.includes("sandbox_workspace_write.network_access=true"));
    } finally {
      await connection.close();
      await rm(boardFolder, { recursive: true, force: true });
      await rm(packageCacheFolder, { recursive: true, force: true });
    }
  });
});
