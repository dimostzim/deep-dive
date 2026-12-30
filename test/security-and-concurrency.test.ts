// Regression tests for local API authentication (token header + HttpOnly cookie)
// and streaming JSON body size caps on /api/settings and /api/v2/projects.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AgentProgram } from "../src/agent-programs/agent-program.ts";
import { LocalFakeV2AgentProgram } from "../src/agent-programs/app-agent-program.ts";
import { pinUvDownload } from "../src/server/python-environment.ts";
import { API_TOKEN_HEADER, SESSION_COOKIE_NAME, startServer } from "../src/server/server.ts";

const STAND_IN_UV_FOLDER = fileURLToPath(new URL("stand-in-uv", import.meta.url));

async function createTestServer(agentPrograms: AgentProgram[], options?: { embedTokenInHtml?: boolean }) {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-sec-"));
  const boardsFolder = path.join(root, "boards");
  const dataFolder = path.join(root, "data");
  const rendererFolder = path.join(root, "renderer");
  await Promise.all([mkdir(boardsFolder), mkdir(dataFolder), mkdir(rendererFolder)]);
  await writeFile(path.join(rendererFolder, "index.html"), '<!doctype html><html data-theme="{{theme}}"><head></head><body></body></html>');

  const server = await startServer({
    boardsFolder,
    settingsFile: path.join(dataFolder, "settings.json"),
    rendererFolder,
    agentPrograms,
    openSourcePage: async () => {},
    openExternalLink: async () => {},
    openSignInLink: async () => {},
    ...(options?.embedTokenInHtml === undefined ? {} : { embedTokenInHtml: options.embedTokenInHtml }),
    uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
  });

  return {
    root,
    boardsFolder,
    dataFolder,
    server,
    async cleanup() {
      await server.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

describe("local API authentication and body-cap hardening", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0)) {
      await fn().catch(() => {});
    }
  });

  test("per-launch API token blocks unauthenticated local processes while cookie+header auth works cleanly", async () => {
    const ctx = await createTestServer([new LocalFakeV2AgentProgram()]);
    cleanups.push(() => ctx.cleanup());

    // Unauthenticated GET / and /api/* requests return 403.
    assert.equal((await fetch(ctx.server.url)).status, 403);
    assert.equal((await fetch(new URL("/api/v2/projects", ctx.server.url))).status, 403);
    assert.equal(
      (
        await fetch(new URL("/api/v2/projects", ctx.server.url), {
          method: "POST",
          headers: { [API_TOKEN_HEADER]: "wrong-token", "Content-Type": "application/json" },
          body: JSON.stringify({ title: "Hijack", question: "Test?", sourcePaths: [] }),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(new URL("/api/settings", ctx.server.url), {
          method: "PUT",
          body: JSON.stringify({ theme: "light" }),
        })
      ).status,
      403,
    );

    // Authenticated GET /?token=... sets HttpOnly SameSite=Strict cookie and embeds meta token.
    const pageRes = await fetch(ctx.server.launchUrl);
    assert.equal(pageRes.status, 200);
    const setCookie = pageRes.headers.get("set-cookie") ?? "";
    assert.match(setCookie, new RegExp(`^${SESSION_COOKIE_NAME}=`));
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    const cookiePair = setCookie.split(";")[0]!;
    const pageHtml = await pageRes.text();
    assert.ok(pageHtml.includes(ctx.server.token));

    // Cookie alone cannot call JSON reads or mutations (prevents CSRF / cookie-only abuse).
    assert.equal((await fetch(new URL("/api/v2/projects", ctx.server.url), { headers: { Cookie: cookiePair } })).status, 403);
    assert.equal(
      (
        await fetch(new URL("/api/settings", ctx.server.url), {
          method: "PUT",
          headers: { Cookie: cookiePair },
          body: JSON.stringify({ theme: "light" }),
        })
      ).status,
      403,
    );

    // Header token creates a v2 project and lists it cleanly.
    const createRes = await fetch(new URL("/api/v2/projects", ctx.server.url), {
      method: "POST",
      headers: { ...ctx.server.authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Authed Project", question: "Does treatment work?", sourcePaths: [] }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as { evaluated: { project: { id: string } } };
    const projectId = created.evaluated.project.id;

    // Cookie authenticates browser SSE streams while unauthenticated SSE is rejected.
    const eventsController = new AbortController();
    const sseWithCookie = await fetch(new URL(`/api/v2/projects/${encodeURIComponent(projectId)}/events`, ctx.server.url), {
      headers: { Cookie: cookiePair },
      signal: eventsController.signal,
    });
    assert.equal(sseWithCookie.status, 200);
    eventsController.abort();

    const sseNoAuth = await fetch(new URL(`/api/v2/projects/${encodeURIComponent(projectId)}/events`, ctx.server.url));
    assert.equal(sseNoAuth.status, 403);

    // Electron mode (embedTokenInHtml: false) never leaks the token in GET / HTML.
    const electronCtx = await createTestServer([new LocalFakeV2AgentProgram()], { embedTokenInHtml: false });
    cleanups.push(() => electronCtx.cleanup());
    const electronPage = await fetch(electronCtx.server.url, { headers: electronCtx.server.authHeaders });
    assert.equal(electronPage.status, 200);
    assert.ok(!(await electronPage.text()).includes(electronCtx.server.token));
  });

  test("streaming JSON body cap rejects >1 MiB bodies on /api/settings and /api/v2/projects with 413", async () => {
    const ctx = await createTestServer([new LocalFakeV2AgentProgram()]);
    cleanups.push(() => ctx.cleanup());

    const oversizedSettings = JSON.stringify({ theme: "dark", padding: "x".repeat(1_200_000) });
    const settingsRes = await fetch(new URL("/api/settings", ctx.server.url), {
      method: "PUT",
      headers: ctx.server.authHeaders,
      body: oversizedSettings,
    });
    assert.equal(settingsRes.status, 413);

    const oversizedProject = JSON.stringify({
      title: "Oversized",
      question: "q".repeat(2_200_000),
      sourcePaths: [],
    });
    const projectRes = await fetch(new URL("/api/v2/projects", ctx.server.url), {
      method: "POST",
      headers: { ...ctx.server.authHeaders, "Content-Type": "application/json" },
      body: oversizedProject,
    });
    assert.equal(projectRes.status, 413);
  });
});
