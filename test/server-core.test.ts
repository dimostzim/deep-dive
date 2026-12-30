// Shared server core tests: origin/host/sec-fetch-site guards, theme/settings persistence,
// /api/settings token auth & lastAgentProgramChoice, and bundled asset serving & path traversal rejection.

import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { LocalFakeV2AgentProgram } from "../src/agent-programs/app-agent-program.ts";
import { ClaudeCodeConnection } from "../src/agent-programs/claude-code.ts";
import { pinUvDownload } from "../src/server/python-environment.ts";
import { API_TOKEN_HEADER, startServer, type RunningServer } from "../src/server/server.ts";
import { SettingsStore } from "../src/server/settings-store.ts";
import type { Settings } from "../src/shared/api.ts";
import { countProcessesRunning, waitUntilGone } from "./stand-in-helpers.ts";

const STAND_IN_UV_FOLDER = fileURLToPath(new URL("stand-in-uv", import.meta.url));
const STAND_IN_CLAUDE = fileURLToPath(new URL("stand-in-claude.ts", import.meta.url));

function rawHttpGet(
  serverUrl: string,
  urlPath: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  const parsed = new URL(serverUrl);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: urlPath,
        method: "GET",
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("server core HTTP, auth, settings, and asset serving", () => {
  let root: string;
  let boardsFolder: string;
  let dataFolder: string;
  let rendererFolder: string;
  let settingsFile: string;
  let server: RunningServer | undefined;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "deep-dive-server-core-"));
    boardsFolder = path.join(root, "projects");
    dataFolder = path.join(root, "data");
    rendererFolder = path.join(root, "renderer");
    settingsFile = path.join(dataFolder, "settings.json");
    await Promise.all([
      mkdir(boardsFolder, { recursive: true }),
      mkdir(dataFolder, { recursive: true }),
      mkdir(path.join(rendererFolder, "assets"), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(
        path.join(rendererFolder, "index.html"),
        '<!doctype html><html data-theme="{{theme}}"><head></head><body>ok</body></html>\n',
        "utf8",
      ),
      writeFile(path.join(rendererFolder, "app.js"), "console.log('app');\n", "utf8"),
      writeFile(path.join(rendererFolder, "app.css"), "body { margin: 0; }\n", "utf8"),
      writeFile(path.join(rendererFolder, "assets", "inter-latin.woff2"), Buffer.from("wOF2dummy")),
      writeFile(path.join(rendererFolder, "assets", "daylight-bg.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>"),
    ]);

    server = await startServer({
      boardsFolder,
      settingsFile,
      rendererFolder,
      agentPrograms: [new LocalFakeV2AgentProgram()],
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    await rm(root, { recursive: true, force: true });
  });

  test("enforces Host, Origin, and Sec-Fetch-Site guards against cross-site and DNS-rebinding requests", async () => {
    assert.ok(server);

    // DNS-rebinding / spoofed Host header must be rejected with 403.
    const wrongHost = await rawHttpGet(server.url, "/api/settings", {
      ...server.authHeaders,
      Host: "evil.example",
    });
    assert.equal(wrongHost.status, 403);
    assert.match(wrongHost.body, /Wrong host/i);

    const crossSite = await fetch(new URL("/api/settings", server.url), {
      headers: { ...server.authHeaders, "Sec-Fetch-Site": "cross-site" },
    });
    assert.equal(crossSite.status, 403);

    const badOrigin = await fetch(new URL("/api/settings", server.url), {
      headers: { ...server.authHeaders, Origin: "https://evil.example" },
    });
    assert.equal(badOrigin.status, 403);

    // First-load navigation GET / with Sec-Fetch-Site: none and valid launch token succeeds.
    const firstLoad = await fetch(server.launchUrl, {
      headers: { "Sec-Fetch-Site": "none" },
    });
    assert.equal(firstLoad.status, 200);

    // Same-origin API request with valid token succeeds.
    const sameOrigin = await fetch(new URL("/api/settings", server.url), {
      headers: {
        ...server.authHeaders,
        "Sec-Fetch-Site": "same-origin",
        Origin: new URL(server.url).origin,
      },
    });
    assert.equal(sameOrigin.status, 200);
  });

  test("persists theme settings across requests and renders the saved theme into index.html", async () => {
    assert.ok(server);

    const initialRes = await fetch(new URL("/api/settings", server.url), { headers: server.authHeaders });
    assert.equal(initialRes.status, 200);
    assert.deepEqual((await initialRes.json()) as Settings, { theme: "dark" });

    const putRes = await fetch(new URL("/api/settings", server.url), {
      method: "PUT",
      headers: { ...server.authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ theme: "light" }),
    });
    assert.equal(putRes.status, 200);
    assert.deepEqual((await putRes.json()) as Settings, { theme: "light" });

    const htmlRes = await fetch(server.launchUrl);
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /data-theme="light"/);

    const badThemeRes = await fetch(new URL("/api/settings", server.url), {
      method: "PUT",
      headers: { ...server.authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ theme: "sepia" }),
    });
    assert.equal(badThemeRes.status, 400);
  });

  test("requires per-launch token on /api/settings and preserves lastAgentProgramChoice across theme writes", async () => {
    assert.ok(server);

    assert.equal((await fetch(new URL("/api/settings", server.url))).status, 403);
    assert.equal(
      (
        await fetch(new URL("/api/settings", server.url), {
          headers: { [API_TOKEN_HEADER]: "wrong-token" },
        })
      ).status,
      403,
    );

    const store = new SettingsStore(settingsFile);
    await store.writeLastAgentProgramChoice({
      agentProgram: "Fake agent program",
      model: "fake-v2",
      effort: "medium",
    });

    const putRes = await fetch(new URL("/api/settings", server.url), {
      method: "PUT",
      headers: { ...server.authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ theme: "light" }),
    });
    assert.equal(putRes.status, 200);
    const updated = (await putRes.json()) as Settings;
    assert.equal(updated.theme, "light");
    assert.deepEqual(updated.lastAgentProgramChoice, {
      agentProgram: "Fake agent program",
      model: "fake-v2",
      effort: "medium",
    });
  });

  test("serves bundled renderer assets with safe headers and rejects traversal, symlinks, and unknown extensions", async () => {
    assert.ok(server);

    const jsRes = await fetch(new URL("/app.js", server.url));
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get("content-type") ?? "", /text\/javascript/);

    const fontRes = await fetch(new URL("/assets/inter-latin.woff2", server.url));
    assert.equal(fontRes.status, 200);
    assert.equal(fontRes.headers.get("content-type"), "font/woff2");

    const svgRes = await fetch(new URL("/assets/daylight-bg.svg", server.url));
    assert.equal(svgRes.status, 200);
    assert.equal(svgRes.headers.get("content-type"), "image/svg+xml");
    assert.match(svgRes.headers.get("content-security-policy") ?? "", /sandbox/);

    // Traversal and unsupported extensions are rejected with 404.
    assert.equal((await fetch(new URL("/assets/..%2Findex.html", server.url))).status, 404);
    assert.equal((await fetch(new URL("/assets/secret.txt", server.url))).status, 404);

    // Symlink inside assets/ is rejected with 404.
    const outside = path.join(root, "outside.svg");
    await writeFile(outside, "<svg/>", "utf8");
    await symlink(outside, path.join(rendererFolder, "assets", "escape.svg"));
    assert.equal((await fetch(new URL("/assets/escape.svg", server.url))).status, 404);

    // Removed legacy v1 board routes return 404.
    assert.equal((await fetch(new URL("/api/boards", server.url), { headers: server.authHeaders })).status, 404);
    assert.equal((await fetch(new URL("/api/git", server.url), { headers: server.authHeaders })).status, 404);
  });

  test("server.close() kills reparented child processes left by an active v2 project run", async () => {
    const marker = String(9200 + (process.pid % 500));
    const wrapperPath = path.join(root, "reparented-claude-wrapper.sh");
    await writeFile(
      wrapperPath,
      [
        "#!/bin/sh",
        'if [ "$1" = "--print" ]; then',
        `  printf 'reparented-hang ${marker}\\n' > stand-in-scenario.txt`,
        "fi",
        `exec "${STAND_IN_CLAUDE}" "$@"`,
      ].join("\n") + "\n",
      "utf8",
    );
    await chmod(wrapperPath, 0o755);

    const claudeBoards = path.join(root, "claude-projects");
    const claudeData = path.join(root, "claude-data");
    await Promise.all([
      mkdir(claudeBoards, { recursive: true }),
      mkdir(claudeData, { recursive: true }),
    ]);
    const csvPath = path.join(root, "tiny.csv");
    await writeFile(csvPath, "id,value\n1,10\n2,20\n", "utf8");

    const claude = new ClaudeCodeConnection(wrapperPath, { stopGraceMs: 200 });
    const claudeServer = await startServer({
      boardsFolder: claudeBoards,
      settingsFile: path.join(claudeData, "settings.json"),
      rendererFolder,
      agentPrograms: [claude],
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder: claudeData, uvDownload: pinUvDownload() },
    });

    try {
      const createdRes = await fetch(new URL("/api/v2/projects", claudeServer.url), {
        method: "POST",
        headers: { ...claudeServer.authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Reparented Cleanup",
          question: "Does shutdown reap reparented children?",
          sourcePaths: [csvPath],
          startIntake: false,
        }),
      });
      assert.equal(createdRes.status, 201);
      const created = (await createdRes.json()) as { evaluated: { project: { id: string } } };
      const projectId = created.evaluated.project.id;

      const askRes = await fetch(new URL(`/api/v2/projects/${encodeURIComponent(projectId)}/ask`, claudeServer.url), {
        method: "POST",
        headers: { ...claudeServer.authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Trigger reparented child process." }),
      });
      assert.equal(askRes.status, 202);

      for (let i = 0; i < 150 && countProcessesRunning(`sleep ${marker}`) === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok(
        countProcessesRunning(`sleep ${marker}`) > 0,
        `Expected active v2 run to spawn reparented sleep ${marker}`,
      );

      await claudeServer.close();
      assert.equal(
        await waitUntilGone(`sleep ${marker}`),
        0,
        `server.close() must reap reparented sleep ${marker}`,
      );
    } finally {
      await claudeServer.close();
    }
  });
});
