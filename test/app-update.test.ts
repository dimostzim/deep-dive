// Unit, server, and headless Chromium UI tests for Ticket 40 (Home page GitHub Release update button).

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { LocalFakeV2AgentProgram } from "../src/agent-programs/app-agent-program.ts";
import { pinUvDownload } from "../src/server/python-environment.ts";
import {
  compareSemVer,
  isTrustedReleaseUrl,
  parseReleaseUpdate,
  parseSemVer,
  ReleaseChecker,
} from "../src/server/release-checker.ts";
import { startServer, type RunningServer } from "../src/server/server.ts";
import type { AppUpdateReport } from "../src/shared/api.ts";

const execFileAsync = promisify(execFile);
const DIST_RENDERER_FOLDER = fileURLToPath(new URL("../dist/renderer", import.meta.url));
const STAND_IN_UV_FOLDER = fileURLToPath(new URL("stand-in-uv", import.meta.url));

async function findPlaywrightPython(): Promise<string | undefined> {
  for (const candidate of ["python3", "python"]) {
    try {
      await execFileAsync(candidate, ["-c", "import playwright.sync_api"], { timeout: 5000 });
      return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

describe("release-checker SemVer and URL validation", () => {
  test("parses and compares three-part SemVer tags while rejecting prereleases and invalid strings", () => {
    const v012 = parseSemVer("0.1.2")!;
    const v0121 = parseSemVer("v0.1.21")!;
    const v0122 = parseSemVer("0.1.22")!;
    const v020 = parseSemVer("v0.2.0")!;
    assert.ok(compareSemVer(v0121, v012) > 0);
    assert.ok(compareSemVer(v0122, v0121) > 0);
    assert.ok(compareSemVer(v020, v0122) > 0);
    assert.equal(compareSemVer(v0121, parseSemVer("0.1.21")!), 0);
    assert.equal(parseSemVer("v0.1.22-beta.1"), undefined);
    assert.equal(parseSemVer("0.1"), undefined);
    assert.equal(parseSemVer("latest"), undefined);
  });

  test("only accepts HTTPS GitHub release URLs for the configured repository", () => {
    assert.equal(isTrustedReleaseUrl("https://github.com/dimostzim/deep-dive/releases/tag/v0.1.22"), true);
    assert.equal(isTrustedReleaseUrl("http://github.com/dimostzim/deep-dive/releases/tag/v0.1.22"), false);
    assert.equal(isTrustedReleaseUrl("https://evil.example/dimostzim/deep-dive/releases/tag/v0.1.22"), false);
    assert.equal(isTrustedReleaseUrl("https://github.com/other/repo/releases/tag/v0.1.22"), false);
    assert.equal(isTrustedReleaseUrl("https://github.com/dimostzim/deep-dive/releases/../evil"), false);
    assert.equal(isTrustedReleaseUrl("javascript:alert(1)"), false);
  });

  test("ignores drafts, prereleases, and untrusted URLs in release payloads", () => {
    const now = "2026-12-10T20:00:00.000Z";
    assert.equal(
      parseReleaseUpdate("0.1.21", { tag_name: "v0.1.22", html_url: "https://github.com/dimostzim/deep-dive/releases/tag/v0.1.22", draft: true }, now).updateAvailable,
      false,
    );
    assert.equal(
      parseReleaseUpdate("0.1.21", { tag_name: "v0.1.22", html_url: "https://github.com/dimostzim/deep-dive/releases/tag/v0.1.22", prerelease: true }, now).updateAvailable,
      false,
    );
    assert.equal(
      parseReleaseUpdate("0.1.21", { tag_name: "v0.1.22", html_url: "https://evil.example/releases/tag/v0.1.22" }, now).updateAvailable,
      false,
    );
    const valid = parseReleaseUpdate("0.1.21", { tag_name: "v0.1.22", html_url: "https://github.com/dimostzim/deep-dive/releases/tag/v0.1.22" }, now);
    assert.deepEqual(valid, {
      currentVersion: "0.1.21",
      latestVersion: "0.1.22",
      updateAvailable: true,
      releaseUrl: "https://github.com/dimostzim/deep-dive/releases/tag/v0.1.22",
      checkedAt: now,
    });
  });
});

describe("GET /api/app-update and POST /api/app-update/open", () => {
  let root: string | undefined;
  let server: RunningServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
    if (root !== undefined) await rm(root, { recursive: true, force: true });
    root = undefined;
  });

  async function bootServer(checker: ReleaseChecker, openedUrls: string[]): Promise<RunningServer> {
    root = await mkdtemp(path.join(tmpdir(), "deep-dive-update-test-"));
    const boardsFolder = path.join(root, "boards");
    const dataFolder = path.join(root, "data");
    await Promise.all([mkdir(boardsFolder, { recursive: true }), mkdir(dataFolder, { recursive: true })]);
    server = await startServer({
      boardsFolder,
      settingsFile: path.join(root, "settings.json"),
      rendererFolder: DIST_RENDERER_FOLDER,
      agentPrograms: [new LocalFakeV2AgentProgram()],
      openSourcePage: async () => {},
      openExternalLink: async (url) => {
        openedUrls.push(url);
      },
      openSignInLink: async () => {},
      releaseChecker: checker,
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });
    return server;
  }

  test("falls back to gh api on 404, caches with single-flight, and opens only the validated cached release URL", async () => {
    let publicCalls = 0;
    let ghCalls = 0;
    let nowMs = Date.parse("2026-12-10T20:00:00.000Z");
    const checker = new ReleaseChecker({
      currentVersion: "0.1.21",
      cacheTtlMs: 60_000,
      now: () => nowMs,
      fetchPublicRelease: async () => {
        publicCalls++;
        await new Promise((r) => setTimeout(r, 25));
        return { status: 404 };
      },
      fetchGhRelease: async () => {
        ghCalls++;
        return {
          tag_name: "v0.1.22",
          html_url: "https://github.com/dimostzim/deep-dive/releases/tag/v0.1.22",
          draft: false,
          prerelease: false,
        };
      },
    });
    const openedUrls: string[] = [];
    const srv = await bootServer(checker, openedUrls);

    // Concurrent requests coalesce into one underlying check.
    const [r1, r2] = await Promise.all([
      fetch(`${srv.url}api/app-update`, { headers: srv.authHeaders }),
      fetch(`${srv.url}api/app-update`, { headers: srv.authHeaders }),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    const body1 = (await r1.json()) as AppUpdateReport;
    assert.equal(body1.updateAvailable, true);
    assert.equal(body1.latestVersion, "0.1.22");
    assert.equal(publicCalls, 1);
    assert.equal(ghCalls, 1);

    // Cached hit within TTL makes no extra calls.
    const r3 = await fetch(`${srv.url}api/app-update`, { headers: srv.authHeaders });
    assert.equal(r3.status, 200);
    assert.equal(publicCalls, 1);
    assert.equal(ghCalls, 1);

    // POST /api/app-update/open ignores any attacker-supplied body URL and opens only the verified release URL.
    const openResp = await fetch(`${srv.url}api/app-update/open`, {
      method: "POST",
      headers: { ...srv.authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://evil.example/phish" }),
    });
    assert.equal(openResp.status, 204);
    assert.deepEqual(openedUrls, ["https://github.com/dimostzim/deep-dive/releases/tag/v0.1.22"]);

    // After TTL expiry, checks again.
    nowMs += 61_000;
    await fetch(`${srv.url}api/app-update`, { headers: srv.authHeaders });
    assert.equal(publicCalls, 2);
    assert.equal(ghCalls, 2);
  });

  test("fails quietly offline and returns 404 from POST /api/app-update/open when no update exists", async () => {
    const checker = new ReleaseChecker({
      currentVersion: "0.1.21",
      fetchPublicRelease: async () => {
        throw new Error("ENOTFOUND api.github.com");
      },
      fetchGhRelease: async () => undefined,
    });
    const openedUrls: string[] = [];
    const srv = await bootServer(checker, openedUrls);

    const res = await fetch(`${srv.url}api/app-update`, { headers: srv.authHeaders });
    assert.equal(res.status, 200);
    const body = (await res.json()) as AppUpdateReport;
    assert.equal(body.updateAvailable, false);
    assert.equal(body.releaseUrl, null);

    const openResp = await fetch(`${srv.url}api/app-update/open`, { method: "POST", headers: srv.authHeaders });
    assert.equal(openResp.status, 404);
    assert.deepEqual(openedUrls, []);
  });

  test("Home page Update pill renders cleanly in dark and light modes and opens the release page", async (t) => {
    if (!existsSync(path.join(DIST_RENDERER_FOLDER, "index.html"))) {
      if (process.env.REQUIRE_UI_TESTS === "1") {
        throw new Error("REQUIRE_UI_TESTS=1: dist/renderer/index.html is missing; run npm run build first.");
      }
      t.skip("dist/renderer has not been built");
      return;
    }
    const python = await findPlaywrightPython();
    if (python === undefined) {
      if (process.env.REQUIRE_UI_TESTS === "1") {
        throw new Error("REQUIRE_UI_TESTS=1: Python Playwright is not installed on this host.");
      }
      t.skip("Python Playwright is not installed on this host");
      return;
    }

    const checker = new ReleaseChecker({
      currentVersion: "0.1.21",
      fetchPublicRelease: async () => ({
        status: 200,
        payload: {
          tag_name: "v0.1.22",
          html_url: "https://github.com/dimostzim/deep-dive/releases/tag/v0.1.22",
        },
      }),
    });
    const openedUrls: string[] = [];
    const srv = await bootServer(checker, openedUrls);

    const scriptPath = path.join(root!, "check_update_ui.py");
    await writeFile(
      scriptPath,
      [
        "import sys",
        "from playwright.sync_api import sync_playwright",
        "url = sys.argv[1]",
        "with sync_playwright() as p:",
        "    browser = p.chromium.launch()",
        "    page = browser.new_page(viewport={'width': 1440, 'height': 800})",
        "    errors = []",
        "    page.on('console', lambda m: errors.append(m.text) if m.type == 'error' else None)",
        "    page.on('pageerror', lambda e: errors.append(str(e)))",
        "    page.goto(url, wait_until='domcontentloaded')",
        "    for theme in ('dark', 'light'):",
        "        for width in (1440, 800):",
        "            page.set_viewport_size({'width': width, 'height': 800})",
        "            page.evaluate(f\"document.documentElement.dataset.theme = '{theme}'; document.documentElement.dataset.platform = 'darwin';\")",
        "            btn = page.get_by_role('button', name='Update available: Deep Dive v0.1.22')",
        "            btn.wait_for(state='visible', timeout=15000)",
        "            overflow = page.evaluate('document.documentElement.scrollWidth > document.documentElement.clientWidth')",
        "            assert not overflow, f'horizontal overflow at {theme} {width}px'",
        "            topbar_h = page.evaluate('document.querySelector(\".top-bar\").getBoundingClientRect().height')",
        "            assert topbar_h <= 48, f'top-bar wrapped: {topbar_h}'",
        "            if theme == 'dark' and width == 1440:",
        "                btn.click()",
        "                page.wait_for_timeout(150)",
        "            assert not errors, f'console/page errors: {errors}'",
        "    page.close()",
        "    browser.close()",
      ].join("\n") + "\n",
      "utf8",
    );

    await execFileAsync(python, [scriptPath, srv.launchUrl], { timeout: 45_000 });
    assert.deepEqual(openedUrls, ["https://github.com/dimostzim/deep-dive/releases/tag/v0.1.22"]);
  });
});
