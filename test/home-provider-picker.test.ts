// End-to-end headless Chromium test for Ticket 33: Home page provider detection, inline install/sign-in,
// and explicit provider/model picker without defaulting to Claude Code.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  AgentProgramUnavailable,
  type AgentModel,
  type AgentProgram,
  type AgentRun,
  type ModelChoice,
  type RunRequest,
} from "../src/agent-programs/agent-program.ts";
import { FakeAgentProgram } from "../src/agent-programs/fake-agent-program.ts";
import { pinUvDownload } from "../src/server/python-environment.ts";
import { startServer, type RunningServer } from "../src/server/server.ts";
import type { BoardReport, Settings } from "../src/shared/api.ts";

const execFileAsync = promisify(execFile);
const DIST_RENDERER_FOLDER = fileURLToPath(new URL("../dist/renderer", import.meta.url));
const STAND_IN_UV_FOLDER = fileURLToPath(new URL("stand-in-uv", import.meta.url));

class ScriptedProvider implements AgentProgram {
  readonly name: string;
  readonly defaultChoice: ModelChoice;
  readonly models: AgentModel[];
  unavailableReason: string | null;
  unavailableKind: "not-installed" | "not-signed-in" | undefined;
  readonly requests: RunRequest[] = [];
  setup?: AgentProgram["setup"];
  private readonly runner: FakeAgentProgram;

  constructor(options: {
    name: string;
    models: AgentModel[];
    defaultChoice: ModelChoice;
    unavailableReason?: string | null;
    unavailableKind?: "not-installed" | "not-signed-in";
  }) {
    this.name = options.name;
    this.models = options.models;
    this.defaultChoice = options.defaultChoice;
    this.unavailableReason = options.unavailableReason ?? null;
    this.unavailableKind = options.unavailableKind;
    this.runner = new FakeAgentProgram([], undefined, options.name);
  }

  async listModels(): Promise<AgentModel[]> {
    if (this.unavailableReason !== null) {
      throw new AgentProgramUnavailable(this.name, this.unavailableReason, this.unavailableKind);
    }
    return this.models;
  }

  startRun(request: RunRequest, reportProgress: (message: string) => void): AgentRun {
    this.requests.push(request);
    return this.runner.startRun(request, reportProgress);
  }
}

describe("Home page provider detection and inline model picker (Chromium)", () => {
  let root: string;
  let boardsFolder: string;
  let dataFolder: string;
  let settingsFile: string;
  let server: RunningServer | undefined;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "deep-dive-home-picker-"));
    boardsFolder = path.join(root, "boards");
    dataFolder = path.join(root, "data");
    settingsFile = path.join(dataFolder, "settings.json");
    await mkdir(boardsFolder, { recursive: true });
    await mkdir(dataFolder, { recursive: true });
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    await rm(root, { recursive: true, force: true });
  });

  test("never defaults to Claude Code with multiple providers, supports inline Install/Sign-in, and persists chosen non-Claude model", async (t) => {
    const hasDistRenderer = await stat(path.join(DIST_RENDERER_FOLDER, "index.html"))
      .then((info) => info.isFile())
      .catch(() => false);
    if (!hasDistRenderer) {
      t.skip("dist/renderer is not built yet; run npm run build first");
      return;
    }
    const hasPlaywright = await execFileAsync("python3", ["-c", "import playwright.sync_api"], { timeout: 10_000 })
      .then(() => true)
      .catch(() => false);
    if (!hasPlaywright) {
      t.skip("Python Playwright is not installed on this host");
      return;
    }

    const sourceCsv = path.join(root, "growth.csv");
    await writeFile(sourceCsv, "strain,od\nA,0.5\nB,0.9\n");

    const claude = new ScriptedProvider({
      name: "Claude Code",
      models: [
        { name: "sonnet", displayName: "Sonnet 5.5", efforts: ["low", "medium", "high"] },
        { name: "opus", displayName: "Opus 5", efforts: ["medium", "high"] },
      ],
      defaultChoice: { model: "sonnet", effort: "medium" },
    });

    const codex = new ScriptedProvider({
      name: "Codex",
      models: [
        { name: "gpt-5.4", displayName: "GPT-5.4", efforts: ["low", "medium", "high"] },
        { name: "gpt-5.4-mini", displayName: "GPT-5.4 Mini", efforts: [] },
      ],
      defaultChoice: { model: "gpt-5.4", effort: "medium" },
      unavailableReason: 'not signed in: run "codex login"',
      unavailableKind: "not-signed-in",
    });

    let codexSignInResolved = false;
    codex.setup = {
      manualSignInCommand: "codex login",
      startSignIn(callbacks) {
        let resolveDone!: () => void;
        const done = new Promise<void>((resolve) => {
          resolveDone = resolve;
        });
        queueMicrotask(() => {
          callbacks.onUpdate({ phase: "waiting-for-code", message: "Paste the sign-in code from your browser." });
        });
        return {
          done,
          async submitCode(code: string) {
            if (code.trim() !== "ok-code") throw new Error("Invalid sign-in code.");
            codex.unavailableReason = null;
            codex.unavailableKind = undefined;
            codexSignInResolved = true;
            callbacks.onUpdate({ phase: "verifying", message: "Verifying Codex sign-in…" });
            resolveDone();
          },
          async cancel() {
            resolveDone();
          },
        };
      },
    };

    const antigravity = new ScriptedProvider({
      name: "Antigravity",
      models: [{ name: "gemini-4-neon", displayName: "Gemini 4 Neon", efforts: ["low", "medium", "high"] }],
      defaultChoice: { model: "gemini-4-neon", effort: "medium" },
      unavailableReason: "not installed: agy was not found",
      unavailableKind: "not-installed",
    });

    let antigravityInstallCancelled = false;
    antigravity.setup = {
      manualInstallCommand: "npm install -g agy",
      manualSignInCommand: "agy login",
      startInstall(callbacks) {
        let resolveDone!: () => void;
        const done = new Promise<void>((resolve) => {
          resolveDone = resolve;
        });
        queueMicrotask(() => {
          callbacks.onUpdate({ phase: "running", message: "Installing Antigravity CLI…" });
        });
        return {
          done,
          async cancel() {
            antigravityInstallCancelled = true;
            resolveDone();
          },
        };
      },
      startSignIn() {
        return { done: Promise.resolve(), async cancel() {} };
      },
    };

    server = await startServer({
      boardsFolder,
      settingsFile,
      rendererFolder: DIST_RENDERER_FOLDER,
      agentPrograms: [claude, codex, antigravity],
      cardCheckIntervalMs: 25,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    const pythonUiCheck = `
import json, sys
from playwright.sync_api import sync_playwright

launch_url, source_csv = sys.argv[1], sys.argv[2]
console_errors = []
page_errors = []

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    context = browser.new_context(viewport={"width": 1440, "height": 900})
    context.add_init_script(f"""
      window.deepDive = {{
        platform: "darwin",
        apiToken: "",
        pathForFile: () => "",
        chooseFiles: async () => [{json.dumps(source_csv)}],
        chooseExportFolder: async () => undefined,
        openExportFolder: async () => undefined,
      }};
    """)
    page = context.new_page()
    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
    page.on("pageerror", lambda err: page_errors.append(str(err)))

    page.goto(launch_url, wait_until="networkidle")
    page.wait_for_selector(".home-provider-section .picker-split--inline")

    # 1. All 3 providers appear with their live detected statuses, and Claude Code is NOT auto-selected.
    claude_tab = page.locator('.picker-provider[data-provider="Claude Code"]')
    codex_tab = page.locator('.picker-provider[data-provider="Codex"]')
    agy_tab = page.locator('.picker-provider[data-provider="Antigravity"]')
    assert "Ready" in claude_tab.inner_text(), claude_tab.inner_text()
    assert "Not signed in" in codex_tab.inner_text(), codex_tab.inner_text()
    assert "Not installed" in agy_tab.inner_text(), agy_tab.inner_text()
    assert page.locator(".home-provider-section .picker-option[aria-pressed='true']").count() == 0
    assert "Choose a model" in page.locator(".home-provider-header").inner_text()

    # Fill board name and add source file -> Create board MUST remain disabled until a model is chosen.
    page.locator('input[aria-label="Name"]').fill("Yeast Growth")
    page.get_by_role("button", name="Add files").click()
    page.wait_for_selector(".file-chip")
    create_btn = page.get_by_role("button", name="Create board")
    assert create_btn.is_disabled(), "Create board must stay disabled when no provider/model is chosen"

    # 2. Inline Install + Cancel on Antigravity right on the Home page.
    agy_tab.click()
    install_btn = page.locator(".picker-pane:not([hidden])").get_by_role("button", name="Install")
    install_btn.wait_for()
    install_btn.click()
    cancel_btn = page.locator(".picker-pane:not([hidden])").get_by_role("button", name="Cancel")
    cancel_btn.wait_for()
    assert create_btn.is_disabled()
    cancel_btn.click()
    page.locator(".picker-pane:not([hidden])").get_by_role("button", name="Install").wait_for()

    # 3. Inline Sign in + code submission on Codex without any nested <form> inside form.new-board.
    codex_tab.click()
    sign_in_btn = page.locator(".picker-pane:not([hidden])").get_by_role("button", name="Sign in")
    sign_in_btn.wait_for()
    sign_in_btn.click()
    code_input = page.locator('input[aria-label="Sign-in code for Codex"]')
    code_input.wait_for()
    assert page.evaluate("() => document.querySelectorAll('form.new-board form').length") == 0, "Inline code entry must not render a nested <form>"

    # Pressing Enter submits the sign-in code without submitting the outer New board form.
    code_input.fill("ok-code")
    code_input.press("Enter")
    gpt54_btn = page.locator(".picker-pane:not([hidden])").get_by_role("button", name="GPT-5.4", exact=True)
    gpt54_btn.wait_for()
    assert "Ready" in codex_tab.inner_text()
    # Still no auto-selection of Claude or Codex until user explicitly picks a model.
    assert create_btn.is_disabled(), "Create board must remain disabled until user picks a model"

    # Check responsive layout at 800px width in dark and light modes before submitting.
    page.set_viewport_size({"width": 800, "height": 800})
    assert page.evaluate("() => document.documentElement.scrollWidth <= window.innerWidth"), "No horizontal overflow at 800px dark"
    page.locator(".theme-toggle").click()
    assert page.evaluate("() => document.documentElement.dataset.theme") == "light"
    assert page.evaluate("() => document.documentElement.scrollWidth <= window.innerWidth"), "No horizontal overflow at 800px light"
    page.locator(".theme-toggle").click()
    page.set_viewport_size({"width": 1440, "height": 900})

    # 4. Select Codex + GPT-5.4 + high effort -> Create board enables and creates the board with that exact choice.
    gpt54_btn.click()
    assert "Codex · GPT-5.4 · medium" in page.locator(".home-provider-header").inner_text()
    assert not create_btn.is_disabled(), "Create board should enable after choosing Codex GPT-5.4"
    page.locator(".picker-efforts button", has_text="high").click()
    assert "Codex · GPT-5.4 · high" in page.locator(".home-provider-header").inner_text()

    create_btn.click()
    page.wait_for_selector(".board-name")
    assert "Yeast Growth" in page.locator(".board-name").inner_text()

    # 5. Board view's refactored AgentProgramPicker popover shows the chosen Codex model and opens/closes cleanly.
    picker_btn = page.locator(".picker-button")
    picker_btn.wait_for()
    assert "Codex · GPT-5.4 · high" in picker_btn.inner_text()
    picker_btn.click()
    page.wait_for_selector(".picker-list .picker-split")
    page.keyboard.press("Escape")
    page.wait_for_selector(".picker-list", state="detached")

    # 6. Returning to Home remembers the saved choice from GET /api/settings.
    page.locator('button[aria-label="Back to the boards"]').click()
    page.wait_for_selector(".home-provider-section .picker-split--inline")
    page.wait_for_function("() => document.querySelector('.home-provider-header')?.textContent?.includes('Codex · GPT-5.4 · high')")

    browser.close()

assert console_errors == [], f"Console errors: {console_errors}"
assert page_errors == [], f"Page errors: {page_errors}"
print("HOME_PICKER_OK")
`;

    const { stdout } = await execFileAsync("python3", ["-c", pythonUiCheck, server.launchUrl, sourceCsv], { timeout: 60_000 });
    assert.match(stdout, /HOME_PICKER_OK/);
    assert.equal(antigravityInstallCancelled, true);
    assert.equal(codexSignInResolved, true);

    const boardsResp = await fetch(`${server.url}api/boards`, { headers: server.authHeaders });
    const boards = (await boardsResp.json()) as { id: string; name: string }[];
    assert.equal(boards.length, 1);

    // Wait for the board's initial runs (board run and start-up questions) to settle before checking run requests.
    let boardReport!: BoardReport;
    for (let attempt = 0; attempt < 100; attempt++) {
      const boardResp = await fetch(`${server.url}api/boards/${encodeURIComponent(boards[0]!.id)}`, { headers: server.authHeaders });
      boardReport = (await boardResp.json()) as BoardReport;
      if (boardReport.run === null && boardReport.targetedRuns.length === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    assert.equal(boardReport.run, null);
    assert.equal(claude.requests.length, 0, "Claude Code must not have run when Codex was chosen");
    assert.equal(codex.requests.length, 2, "Codex must have run for the board run and start-up questions");
    assert.ok(codex.requests.every((req) => req.model === "gpt-5.4" && req.effort === "high"));

    // Verify persisted settings and board choice file.
    const savedSettings = JSON.parse(await readFile(settingsFile, "utf8")) as Settings;
    assert.deepEqual(savedSettings.lastAgentProgramChoice, {
      agentProgram: "Codex",
      model: "gpt-5.4",
      effort: "high",
    });
    assert.deepEqual(boardReport.agentProgramChoice, {
      agentProgram: "Codex",
      model: "gpt-5.4",
      effort: "high",
    });
  });
});
