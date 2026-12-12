// Unit, stand-in CLI, server cache, and headless Chromium UI tests for Ticket 41 (live provider limits popover).

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { AntigravityConnection, parseAntigravityUsageOutput } from "../src/agent-programs/antigravity.ts";
import type { AgentProgram } from "../src/agent-programs/agent-program.ts";
import { ClaudeCodeConnection, parseClaudeUsagePayload } from "../src/agent-programs/claude-code.ts";
import { CodexConnection, parseCodexRateLimitsPayload } from "../src/agent-programs/codex.ts";
import { FakeAgentProgram, type FakeCard } from "../src/agent-programs/fake-agent-program.ts";
import { CARD_STYLE } from "../src/server/figure-style.ts";
import { ProviderLimitsCache } from "../src/server/limits-cache.ts";
import { pinUvDownload } from "../src/server/python-environment.ts";
import { startServer, type RunningServer } from "../src/server/server.ts";
import type { BoardReport, LimitsSnapshotReport, ProviderLimitsReport } from "../src/shared/api.ts";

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

describe("provider usage limits parsers", () => {
  test("parseClaudeUsagePayload parses 5h, 7d, scoped weekly limits and omits PII/logs", () => {
    const parsed = parseClaudeUsagePayload(
      {
        subscription_type: "max",
        rate_limits_available: true,
        account: { email: "secret@example.com", orgId: "org-123" },
        rate_limits: {
          five_hour: { utilization: 29, resets_at: "2026-12-10T21:59:59+00:00" },
          seven_day: { utilization: 89, resets_at: "2026-12-11T04:59:59+00:00" },
          limits: [
            { kind: "session", percent: 29, resets_at: "2026-12-10T21:59:59+00:00", scope: null },
            {
              kind: "weekly_scoped",
              percent: 98,
              resets_at: "2026-12-11T04:59:59+00:00",
              scope: { model: { id: null, display_name: "Fable" } },
            },
          ],
        },
      },
      "2026-12-10T20:00:00.000Z",
    );
    assert.equal(parsed.status, "ok");
    assert.equal(parsed.plan, "Max");
    assert.equal(parsed.buckets.length, 3);
    assert.deepEqual(
      parsed.buckets.map((b) => [b.label, b.remainingPercent]),
      [
        ["5h", 71],
        ["7d", 11],
        ["Fable (7d)", 2],
      ],
    );
    const serialized = JSON.stringify(parsed);
    assert.ok(!serialized.includes("secret@example.com"));
    assert.ok(!serialized.includes("org-123"));
  });

  test("parseCodexRateLimitsPayload parses 5h/7d windows, depleted workspace status, and omits accountId", () => {
    const parsed = parseCodexRateLimitsPayload(
      {
        ordinaryUsageAllowed: false,
        accountId: "acct-secret-uuid",
        rateLimits: {
          primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1796946358 },
          secondary: { usedPercent: 64, windowDurationMins: 10080, resetsAt: 1797415200 },
          planType: "team",
          rateLimitReachedType: "workspace_member_credits_depleted",
        },
        rateLimitUpsell: { request_url: "https://private.example/upsell?token=abc" },
      },
      "2026-12-10T20:00:00.000Z",
    );
    assert.equal(parsed.status, "ok");
    assert.equal(parsed.plan, "Team");
    assert.equal(parsed.statusNote, "Workspace credits depleted");
    assert.deepEqual(
      parsed.buckets.map((b) => [b.label, b.remainingPercent]),
      [
        ["5h", 0],
        ["7d", 36],
      ],
    );
    const serialized = JSON.stringify(parsed);
    assert.ok(!serialized.includes("acct-secret-uuid"));
    assert.ok(!serialized.includes("token=abc"));
  });

  test("parseAntigravityUsageOutput strips ANSI spinners, groups buckets with 5h before 7d, and supports TSV fallback", () => {
    const jsonWithSpinner =
      "\u001b[2K\r⠋ Fetching usage...\r" +
      JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.3437, reset_time: "2026-12-16T13:09:34Z" },
                  { id: "gemini-5h", window: "5h", remaining_fraction: 0.2622, reset_time: "2026-12-10T21:20:11Z" },
                ],
              },
              {
                name: "Claude and GPT models",
                buckets: [
                  { id: "3p-weekly", window: "weekly", remaining_fraction: 0, reset_time: "2026-12-16T13:27:16Z" },
                  { id: "3p-5h", window: "5h", disabled: true, remaining_fraction: 1 },
                ],
              },
            ],
          },
        },
      });
    const parsed = parseAntigravityUsageOutput(jsonWithSpinner, "2026-12-10T20:00:00.000Z");
    assert.equal(parsed.status, "ok");
    assert.deepEqual(
      parsed.buckets.map((b) => [b.group, b.label, b.remainingPercent, b.disabled ?? false]),
      [
        ["Gemini Models", "5h", 26, false],
        ["Gemini Models", "7d", 34, false],
        ["Claude and GPT models", "5h", null, true],
        ["Claude and GPT models", "7d", 0, false],
      ],
    );

    const tsvFallback = parseAntigravityUsageOutput(
      JSON.stringify({
        status: "SUCCESS",
        response: "Gemini Models\tFive Hour Limit Remaining\t42%\t2026-12-10T21:20:11Z\n",
      }),
      "2026-12-10T20:00:00.000Z",
    );
    assert.equal(tsvFallback.status, "ok");
    assert.equal(tsvFallback.buckets[0]!.remainingPercent, 42);
    assert.equal(tsvFallback.buckets[0]!.label, "5h");
  });
});

describe("stand-in CLI readLimits end-to-end across all three connections", () => {
  let root: string | undefined;

  afterEach(async () => {
    if (root !== undefined) await rm(root, { recursive: true, force: true });
    root = undefined;
  });

  test("drives Claude Code get_usage, Codex app-server account/rateLimits/read, and Antigravity usage --json", async () => {
    root = await mkdtemp(path.join(tmpdir(), "deep-dive-limits-cli-"));

    const fakeClaude = path.join(root, "fake-claude");
    await writeFile(
      fakeClaude,
      `#!${process.execPath}
const readline = require("node:readline");
if (process.argv[2] === "auth" && process.argv[3] === "status") {
  console.log(JSON.stringify({ loggedIn: true, email: "leaked@example.com" }));
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.request?.subtype === "initialize") {
    console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {} } }));
  } else if (m.request?.subtype === "get_usage") {
    console.log(JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: m.request_id,
        response: {
          subscription_type: "max",
          rate_limits_available: true,
          rate_limits: {
            five_hour: { utilization: 20, resets_at: "2026-12-10T22:00:00Z" },
            seven_day: { utilization: 55, resets_at: "2026-12-15T10:00:00Z" }
          }
        }
      }
    }));
  }
});
`,
      { mode: 0o755 },
    );
    await chmod(fakeClaude, 0o755);

    const fakeCodex = path.join(root, "fake-codex");
    await writeFile(
      fakeCodex,
      `#!${process.execPath}
const readline = require("node:readline");
if (process.argv[2] === "login" && process.argv[3] === "status") {
  console.log("Logged in");
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    console.log(JSON.stringify({ id: m.id, result: { userAgent: "fake" } }));
  } else if (m.method === "account/rateLimits/read") {
    console.log(JSON.stringify({
      id: m.id,
      result: {
        ordinaryUsageAllowed: false,
        accountId: "secret-codex-id",
        rateLimits: {
          primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1796946358 },
          secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1797415200 },
          planType: "team",
          rateLimitReachedType: "workspace_member_credits_depleted"
        }
      }
    }));
  }
});
`,
      { mode: 0o755 },
    );
    await chmod(fakeCodex, 0o755);

    const fakeAgy = path.join(root, "fake-agy");
    await writeFile(
      fakeAgy,
      `#!${process.execPath}
if (process.env.HOME !== "${root}/antigravity" || process.env.GEMINI_HOME !== "${root}/antigravity/.gemini") process.exit(9);
if (process.argv[2] === "usage" && process.argv[3] === "--json") {
  console.log(JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "g-5h", window: "5h", remaining_fraction: 0.75, reset_time: "2026-12-10T22:00:00Z" },
              { id: "g-wk", window: "weekly", remaining_fraction: 0.5, reset_time: "2026-12-16T10:00:00Z" }
            ]
          }
        ]
      }
    }
  }));
  process.exit(0);
}
process.exit(1);
`,
      { mode: 0o755 },
    );
    await chmod(fakeAgy, 0o755);

    const claude = new ClaudeCodeConnection(fakeClaude);
    const codex = new CodexConnection(fakeCodex);
    const agy = new AntigravityConnection(fakeAgy, { profileHome: path.join(root, "antigravity") });
    const cache = new ProviderLimitsCache([claude, codex, agy]);
    try {
      const snap = await cache.getSnapshot();
      assert.equal(snap.providers.length, 3);
      assert.equal(snap.providers[0]!.status, "ok");
      assert.equal(snap.providers[0]!.buckets[0]!.remainingPercent, 80);
      assert.equal(snap.providers[1]!.status, "ok");
      assert.equal(snap.providers[1]!.statusNote, "Workspace credits depleted");
      assert.equal(snap.providers[1]!.buckets[0]!.remainingPercent, 0);
      assert.equal(snap.providers[2]!.status, "ok");
      assert.equal(snap.providers[2]!.buckets[0]!.remainingPercent, 75);
      const raw = JSON.stringify(snap);
      assert.ok(!raw.includes("leaked@example.com"));
      assert.ok(!raw.includes("secret-codex-id"));
    } finally {
      cache.close();
    }
  });

  test("handles not-installed and signed-out providers cleanly without breaking others", async () => {
    root = await mkdtemp(path.join(tmpdir(), "deep-dive-limits-unavail-"));
    const signedOutAgy = path.join(root, "signed-out-agy");
    await writeFile(
      signedOutAgy,
      `#!${process.execPath}
console.error("Error: Please sign in to view quota usage.");
process.exit(1);
`,
      { mode: 0o755 },
    );
    await chmod(signedOutAgy, 0o755);

    const missingClaude = new ClaudeCodeConnection(path.join(root, "does-not-exist-claude"));
    const signedOut = new AntigravityConnection(signedOutAgy);
    const cache = new ProviderLimitsCache([missingClaude, signedOut]);
    try {
      const snap = await cache.getSnapshot();
      assert.equal(snap.providers[0]!.status, "unavailable");
      assert.equal(snap.providers[0]!.unavailableReason, "Not installed");
      assert.equal(snap.providers[1]!.status, "unavailable");
      assert.equal(snap.providers[1]!.unavailableReason, "Not signed in");
    } finally {
      cache.close();
    }
  });
});

describe("Limits API routes and headless Chromium dark/light popover UI", () => {
  let root: string | undefined;
  let server: RunningServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
    if (root !== undefined) await rm(root, { recursive: true, force: true });
    root = undefined;
  });

  test("caches GET /api/agent-programs/limits, coalesces concurrent calls, refreshes on POST, and works cleanly in Chromium with 0 iframe reloads", async (t) => {
    root = await mkdtemp(path.join(tmpdir(), "deep-dive-limits-ui-"));
    const boardsFolder = path.join(root, "boards");
    const dataFolder = path.join(root, "data");
    const sourceFile = path.join(root, "notes.txt");
    await Promise.all([
      mkdir(boardsFolder, { recursive: true }),
      mkdir(dataFolder, { recursive: true }),
      writeFile(sourceFile, "Bacterial growth rate observations.\n", "utf8"),
    ]);

    let calls = 0;
    const futureSoon = new Date(Date.now() + 45 * 60 * 1000).toISOString();
    const futureWeek = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString();
    const card: FakeCard = {
      id: "growth-summary",
      html: `<!doctype html><html><head><meta name="card-width" content="2"><style>${CARD_STYLE}</style></head><body><div class="figure"><svg width="650" height="240" viewBox="0 0 650 240"><rect x="20" y="30" width="180" height="160" fill="#4678f5" rx="6"/></svg></div><h1>Growth Summary</h1><p>Observed exponential phase.</p></body></html>`,
      record: {
        kind: "suggestion",
        agentProgram: "Claude Code",
        model: "claude-opus-5-5",
        date: "2026-12-10",
        reason: "Direct observation.",
        link: "https://example.org/growth-summary.pdf",
        followUpQuestion: "What changes at saturation?",
      },
    };
    const wrapWithLimits = (
      base: FakeAgentProgram,
      name: string,
      readLimits: () => Promise<ProviderLimitsReport>,
    ): AgentProgram => ({
      name,
      defaultChoice: base.defaultChoice,
      listModels: () => base.listModels(),
      startRun: (request, reportProgress) => base.startRun(request, reportProgress),
      readLimits,
    });

    const fakeClaude = wrapWithLimits(new FakeAgentProgram([card]), "Claude Code", async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 20));
      return {
        name: "Claude Code",
        status: "ok",
        plan: "Max",
        buckets: [
          { id: "c-5h", label: "5h", remainingPercent: calls === 1 ? 70 : 65, resetsAt: futureSoon },
          { id: "c-7d", label: "7d", remainingPercent: 11, resetsAt: futureWeek },
        ],
        updatedAt: new Date().toISOString(),
      };
    });

    const fakeCodex = wrapWithLimits(new FakeAgentProgram([]), "Codex", async () => ({
      name: "Codex",
      status: "ok",
      plan: "Team",
      statusNote: "Workspace credits depleted",
      buckets: [
        { id: "x-5h", label: "5h", remainingPercent: 0, resetsAt: futureSoon },
        { id: "x-7d", label: "7d", remainingPercent: 36, resetsAt: futureWeek },
      ],
      updatedAt: new Date().toISOString(),
    }));

    const fakeAgy = wrapWithLimits(new FakeAgentProgram([]), "Antigravity", async () => ({
      name: "Antigravity",
      status: "ok",
      buckets: [
        { id: "a-g5", label: "5h", group: "Gemini Models", remainingPercent: 26, resetsAt: futureSoon },
        { id: "a-gw", label: "7d", group: "Gemini Models", remainingPercent: 34, resetsAt: futureWeek },
        { id: "a-35", label: "5h", group: "Claude and GPT models", remainingPercent: null, resetsAt: null, disabled: true, detail: "Disabled while weekly limit is reached" },
        { id: "a-3w", label: "7d", group: "Claude and GPT models", remainingPercent: 0, resetsAt: futureWeek },
      ],
      updatedAt: new Date().toISOString(),
    }));

    server = await startServer({
      boardsFolder,
      settingsFile: path.join(root, "settings.json"),
      rendererFolder: DIST_RENDERER_FOLDER,
      agentPrograms: [fakeClaude, fakeCodex, fakeAgy],
      cardCheckIntervalMs: 50,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    // Lazy: startup does NOT call readLimits().
    assert.equal(calls, 0);

    // Concurrent GETs coalesce into a single provider call.
    const [r1, r2] = await Promise.all([
      fetch(`${server.url}api/agent-programs/limits`, { headers: server.authHeaders }),
      fetch(`${server.url}api/agent-programs/limits`, { headers: server.authHeaders }),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    const snap1 = (await r1.json()) as LimitsSnapshotReport;
    assert.equal(snap1.providers.length, 3);
    assert.equal(snap1.providers[0]!.buckets[0]!.remainingPercent, 70);
    assert.equal(calls, 1);

    // POST /refresh forces a fresh read.
    const r3 = await fetch(`${server.url}api/agent-programs/limits/refresh`, { method: "POST", headers: server.authHeaders });
    assert.equal(r3.status, 200);
    const snap2 = (await r3.json()) as LimitsSnapshotReport;
    assert.equal(snap2.providers[0]!.buckets[0]!.remainingPercent, 65);
    assert.equal(calls, 2);

    // Create a board so we can test the popover on BOTH Home page and open Board in Chromium.
    const createResp = await fetch(`${server.url}api/boards`, {
      method: "POST",
      headers: { ...server.authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Limits Test Board", sourcePaths: [sourceFile], interestLine: "growth" }),
    });
    assert.equal(createResp.status, 201);
    const created = (await createResp.json()) as BoardReport;
    for (let i = 0; i < 60; i++) {
      const b = (await (await fetch(`${server.url}api/boards/${encodeURIComponent(created.id)}`, { headers: server.authHeaders })).json()) as BoardReport;
      if (b.run === null && b.cards.length > 0) break;
      await new Promise((r) => setTimeout(r, 30));
    }

    if (!existsSync(path.join(DIST_RENDERER_FOLDER, "index.html"))) {
      t.skip("dist/renderer has not been built");
      return;
    }
    const python = await findPlaywrightPython();
    if (python === undefined) {
      t.skip("Python Playwright is not installed on this host");
      return;
    }

    const scriptPath = path.join(root, "check_limits_ui.py");
    await writeFile(
      scriptPath,
      [
        "import sys",
        "from playwright.sync_api import sync_playwright",
        "url = sys.argv[1]",
        "with sync_playwright() as p:",
        "    browser = p.chromium.launch()",
        "    for theme in ('dark', 'light'):",
        "        for width in (1440, 800):",
        "            page = browser.new_page(viewport={'width': width, 'height': 840})",
        "            errors = []",
        "            page.on('console', lambda m: errors.append(m.text) if m.type == 'error' else None)",
        "            page.on('pageerror', lambda e: errors.append(str(e)))",
        "            page.goto(url, wait_until='networkidle')",
        "            page.evaluate(f\"document.documentElement.dataset.theme = '{theme}'; document.documentElement.dataset.platform = 'darwin';\")",
        "            # Open Limits popover on Home page",
        "            trigger = page.get_by_role('button', name='Usage limits')",
        "            trigger.wait_for(state='visible', timeout=5000)",
        "            trigger.click()",
        "            dialog = page.get_by_role('dialog', name='Usage limits')",
        "            dialog.wait_for(state='visible', timeout=5000)",
        "            dialog.get_by_text('Claude Code').wait_for(state='visible', timeout=5000)",
        "            assert '65% left' in dialog.inner_text()",
        "            assert 'Workspace credits depleted' in dialog.inner_text()",
        "            assert 'Gemini Models' in dialog.inner_text()",
        "            assert 'Disabled' in dialog.inner_text()",
        "            # Escape closes popover and restores focus to trigger",
        "            page.keyboard.press('Escape')",
        "            dialog.wait_for(state='hidden', timeout=3000)",
        "            focused_label = page.evaluate('document.activeElement?.getAttribute(\"aria-label\")')",
        "            assert focused_label == 'Usage limits', f'expected focus restored to trigger, got {focused_label}'",
        "            # The limits are loaded: the dot is red because a limit reports a problem (Workspace credits depleted), and the tooltip says what it means.",
        "            page.locator('.limits-dot--critical').wait_for(state='attached', timeout=5000)",
        "            assert trigger.get_attribute('title') == 'Usage limits: an agent program has used up one of its limits or reports a problem with them', trigger.get_attribute('title')",
        "            # Open board and verify top-bar single row, 0 overflow, and 0 iframe reloads on open/refresh/close",
        "            page.get_by_role('button', name='Limits Test Board', exact=True).click()",
        "            page.locator('.board iframe').first.wait_for(state='visible', timeout=5000)",
        "            page.wait_for_timeout(250)",
        "            page.evaluate('window.__iframeLoads = 0; for (const f of document.querySelectorAll(\".board iframe\")) f.addEventListener(\"load\", () => window.__iframeLoads++);')",
        "            overflow = page.evaluate('document.documentElement.scrollWidth > document.documentElement.clientWidth')",
        "            assert not overflow, f'horizontal overflow on board at {theme} {width}px'",
        "            topbar_h = page.evaluate('document.querySelector(\".top-bar\").getBoundingClientRect().height')",
        "            assert topbar_h <= 48, f'top-bar wrapped at {theme} {width}px: {topbar_h}'",
        "            trigger.click()",
        "            dialog.wait_for(state='visible', timeout=5000)",
        "            page.get_by_role('button', name='Refresh usage limits').click()",
        "            page.wait_for_timeout(150)",
        "            page.keyboard.press('Escape')",
        "            dialog.wait_for(state='hidden', timeout=3000)",
        "            assert page.evaluate('window.__iframeLoads') == 0, 'card iframe reloaded!'",
        "            assert not errors, f'console/page errors: {errors}'",
        "            page.close()",
        "    browser.close()",
      ].join("\n") + "\n",
      "utf8",
    );

    await execFileAsync(python, [scriptPath, server.launchUrl], { timeout: 30_000 });
  });
});
