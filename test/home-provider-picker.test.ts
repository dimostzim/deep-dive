// End-to-end headless Chromium tests of the home page's model picker: the same button and popover as the board's
// prompt box, its states (checking, set up a model, chosen model, problem), install and sign-in inside the popover,
// no default to Claude Code, and the choice used for the created board.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test, type TestContext } from "node:test";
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
import { INSTALLING_PYTHON_MESSAGE, PYTHON_INSTALL_FAILED_MESSAGE, SYSTEM_PYTHON } from "../src/server/confined-fs.ts";
import { pinUvDownload } from "../src/server/python-environment.ts";
import { startServer, type RunningServer } from "../src/server/server.ts";
import type { BoardReport, Settings } from "../src/shared/api.ts";

const execFileAsync = promisify(execFile);
const DIST_RENDERER_FOLDER = fileURLToPath(new URL("../dist/renderer", import.meta.url));
const STAND_IN_UV_FOLDER = fileURLToPath(new URL("stand-in-uv", import.meta.url));

class ScriptedProvider implements AgentProgram {
  readonly name: string;
  /** A stand-in executable, so that the status cache keeps the report and pushes its changes to the page. */
  readonly command: string;
  readonly defaultChoice: ModelChoice;
  readonly models: AgentModel[];
  unavailableReason: string | null;
  unavailableKind: "not-installed" | "not-signed-in" | undefined;
  readonly requests: RunRequest[] = [];
  setup?: AgentProgram["setup"];
  /** While set, listing the models waits for it, so that the page shows the providers being checked. */
  listingGate?: Promise<void>;
  private readonly runner: FakeAgentProgram;

  constructor(options: {
    name: string;
    command: string;
    models: AgentModel[];
    defaultChoice: ModelChoice;
    unavailableReason?: string | null;
    unavailableKind?: "not-installed" | "not-signed-in";
  }) {
    this.name = options.name;
    this.command = options.command;
    this.models = options.models;
    this.defaultChoice = options.defaultChoice;
    this.unavailableReason = options.unavailableReason ?? null;
    this.unavailableKind = options.unavailableKind;
    this.runner = new FakeAgentProgram([], undefined, options.name);
  }

  async listModels(): Promise<AgentModel[]> {
    await this.listingGate;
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

/** True when the renderer is built and Python Playwright is installed; otherwise skips the test. */
async function canRunChromium(t: TestContext): Promise<boolean> {
  const hasDistRenderer = await stat(path.join(DIST_RENDERER_FOLDER, "index.html"))
    .then((info) => info.isFile())
    .catch(() => false);
  if (!hasDistRenderer) {
    t.skip("dist/renderer is not built yet; run npm run build first");
    return false;
  }
  const hasPlaywright = await execFileAsync("python3", ["-c", "import playwright.sync_api"], { timeout: 10_000 })
    .then(() => true)
    .catch(() => false);
  if (!hasPlaywright) {
    t.skip("Python Playwright is not installed on this host");
    return false;
  }
  return true;
}

/** A sign-in that waits for a pasted code and accepts "ok-code", after which the provider is ready. */
function addCodeSignIn(provider: ScriptedProvider): { isSignedIn: () => boolean } {
  let isSignedIn = false;
  provider.setup = {
    manualSignInCommand: `${provider.name.toLowerCase()} login`,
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
          provider.unavailableReason = null;
          provider.unavailableKind = undefined;
          isSignedIn = true;
          callbacks.onUpdate({ phase: "verifying", message: `Verifying ${provider.name} sign-in…` });
          resolveDone();
        },
        async cancel() {
          resolveDone();
        },
      };
    },
  };
  return { isSignedIn: () => isSignedIn };
}

describe("Home page model picker (Chromium)", () => {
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

  test("shows the providers being checked, never defaults to Claude Code, installs and signs in inside the popover, shows a problem with the chosen model, and creates the board with the chosen model", async (t) => {
    if (!(await canRunChromium(t))) return;

    const sourceCsv = path.join(root, "growth.csv");
    await writeFile(sourceCsv, "strain,od\nA,0.5\nB,0.9\n");

    const commandPath = path.join(root, "stand-in-cli");
    await writeFile(commandPath, "#!/bin/sh\n", { mode: 0o755 });

    const claude = new ScriptedProvider({
      name: "Claude Code",
      command: commandPath,
      models: [
        { name: "sonnet", displayName: "Sonnet 5.5", efforts: ["low", "medium", "high"] },
        { name: "opus", displayName: "Opus 5", efforts: ["medium", "high"] },
      ],
      defaultChoice: { model: "sonnet", effort: "medium" },
    });

    const codex = new ScriptedProvider({
      name: "Codex",
      command: commandPath,
      models: [
        { name: "gpt-5.4", displayName: "GPT-5.4", efforts: ["low", "medium", "high"] },
        { name: "gpt-5.4-mini", displayName: "GPT-5.4 Mini", efforts: [] },
      ],
      defaultChoice: { model: "gpt-5.4", effort: "medium" },
      unavailableReason: 'not signed in: run "codex login"',
      unavailableKind: "not-signed-in",
    });

    const codexSignIn = addCodeSignIn(codex);

    const antigravity = new ScriptedProvider({
      name: "Antigravity",
      command: commandPath,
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

    // The page writes these files to ask the test for a change on the server side; a listing of the warm cache then
    // refreshes it in the background and pushes the change to the page.
    const releaseListingFile = path.join(root, "release-listing");
    const signOutCodexFile = path.join(root, "sign-out-codex");
    const signInCodexFile = path.join(root, "sign-in-codex");
    let releaseListing!: () => void;
    claude.listingGate = new Promise<void>((resolve) => {
      releaseListing = resolve;
    });
    let isCodexSignedOut = false;
    const signalWatch = setInterval(() => {
      if (existsSync(releaseListingFile)) releaseListing();
      if (!isCodexSignedOut && existsSync(signOutCodexFile)) {
        isCodexSignedOut = true;
        codex.unavailableReason = 'not signed in: run "codex login"';
        codex.unavailableKind = "not-signed-in";
        void fetch(`${server!.url}api/agent-programs`, { headers: server!.authHeaders });
      }
      if (isCodexSignedOut && existsSync(signInCodexFile)) {
        isCodexSignedOut = false;
        codex.unavailableReason = null;
        codex.unavailableKind = undefined;
        void rm(signOutCodexFile).then(() => rm(signInCodexFile));
        void fetch(`${server!.url}api/agent-programs`, { headers: server!.authHeaders });
      }
    }, 25);
    t.after(() => clearInterval(signalWatch));

    const pythonUiCheck = `
import json, sys
from playwright.sync_api import sync_playwright

launch_url, source_csv, release_listing_file, sign_out_codex_file, sign_in_codex_file = sys.argv[1:6]
console_errors = []
page_errors = []

def button_text_includes(text):
    page.wait_for_function("(text) => document.querySelector('.new-board-footer .picker-button')?.textContent?.includes(text)", arg=text)

def assert_popover_inside_window(label):
    box = page.locator(".new-board-footer .picker-list").bounding_box()
    viewport = page.viewport_size
    assert box["x"] >= 0 and box["x"] + box["width"] <= viewport["width"], (label, box)
    assert box["y"] >= 0 and box["y"] + box["height"] <= viewport["height"], (label, box)
    assert page.evaluate("() => document.documentElement.scrollWidth <= window.innerWidth"), label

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

    # 1. While the providers are being checked, the button says so; no picker is open inside the form.
    page.goto(launch_url, wait_until="domcontentloaded")
    button = page.locator(".new-board-footer .picker-button")
    button.wait_for()
    assert button.inner_text().strip() == "Checking providers…", button.inner_text()
    assert button.locator(".picker-spinner").count() == 1
    assert button.get_attribute("aria-expanded") == "false"
    assert page.locator(".picker-split").count() == 0, "The picker must not be open inside the form"
    open(release_listing_file, "w").close()

    # With several providers and one ready, nothing is chosen for the user, never Claude Code by default.
    button_text_includes("Choose a model")
    page.locator('input[aria-label="Name"]').fill("Yeast Growth")
    page.get_by_role("button", name="Add files").click()
    page.wait_for_selector(".file-chip")
    create_btn = page.get_by_role("button", name="Create board")
    assert create_btn.is_disabled(), "Create board must stay disabled when no model is chosen"

    # 2. A click opens the same popover as the board's, with the live statuses of all three providers. On the home page
    # it opens below the button, like a dropdown, when it fits there; the chevron points down, and turns while open.
    assert "lucide-chevron-down" in button.locator(".picker-chevron").get_attribute("class")
    button.click()
    popover = page.locator(".new-board-footer .picker-list")
    popover.wait_for()
    assert button.get_attribute("aria-expanded") == "true"
    assert "below" in popover.get_attribute("class").split()
    assert popover.bounding_box()["y"] >= button.bounding_box()["y"] + button.bounding_box()["height"]
    assert "open" in button.locator(".picker-chevron").get_attribute("class").split()
    claude_tab = popover.locator('.picker-provider[data-provider="Claude Code"]')
    codex_tab = popover.locator('.picker-provider[data-provider="Codex"]')
    agy_tab = popover.locator('.picker-provider[data-provider="Antigravity"]')
    assert "Ready" in claude_tab.inner_text(), claude_tab.inner_text()
    assert "Not signed in" in codex_tab.inner_text(), codex_tab.inner_text()
    assert "Not installed" in agy_tab.inner_text(), agy_tab.inner_text()
    assert popover.locator(".picker-option[aria-pressed='true']").count() == 0
    # No mark on the logos: a program that cannot be used is told apart by its text and its muted logo.
    assert "focused" in claude_tab.get_attribute("class").split()
    for tab in [claude_tab, codex_tab, agy_tab]:
        assert tab.locator(".picker-provider-icon > *").count() == 1, tab.get_attribute("data-provider")
    def logo_opacity(tab):
        return float(tab.locator(".provider-logo").evaluate("(logo) => getComputedStyle(logo).opacity"))
    assert logo_opacity(claude_tab) == 1
    assert logo_opacity(codex_tab) < 1 and logo_opacity(agy_tab) < 1, (logo_opacity(codex_tab), logo_opacity(agy_tab))

    # Install and Cancel on Antigravity inside the popover.
    agy_tab.click()
    pane = popover.locator(".picker-pane:not([hidden])")
    pane.get_by_role("button", name="Install").click()
    pane.get_by_role("button", name="Cancel").wait_for()
    assert create_btn.is_disabled()
    pane.get_by_role("button", name="Cancel").click()
    pane.get_by_role("button", name="Install").wait_for()

    # 3. Sign in to Codex with a code inside the popover; the picker in the new-board form holds no form of its own,
    # and Enter submits the code, not the new board. The list updates live while the popover is open.
    codex_tab.click()
    pane.get_by_role("button", name="Sign in").click()
    code_input = page.locator('input[aria-label="Sign-in code for Codex"]')
    code_input.wait_for()
    assert page.evaluate("() => document.querySelectorAll('form.new-board form').length") == 0, "No nested <form> in the new-board form"
    code_input.fill("ok-code")
    code_input.press("Enter")
    gpt54_btn = pane.get_by_role("button", name="GPT-5.4", exact=True)
    gpt54_btn.wait_for()
    assert "Ready" in codex_tab.inner_text()
    assert popover.is_visible(), "The popover stays open through the sign-in"
    assert create_btn.is_disabled(), "Create board must stay disabled until a model is chosen"

    # 4. Choosing Codex GPT-5.4 and the high effort level shows on the button and enables Create board.
    gpt54_btn.click()
    button_text_includes("Codex · GPT-5.4 · medium")
    assert not create_btn.is_disabled(), "Create board enables once a usable model is chosen"
    pane.locator(".picker-efforts button", has_text="high").click()
    button_text_includes("Codex · GPT-5.4 · high")

    # Escape closes the popover and returns the focus to the button.
    page.keyboard.press("Escape")
    popover.wait_for(state="detached")
    assert page.evaluate("() => document.activeElement === document.querySelector('.new-board-footer .picker-button')")

    # 5. At 800px width the popover stays inside the window, in dark and light mode.
    page.set_viewport_size({"width": 800, "height": 800})
    for theme in ["dark", "light"]:
        if page.evaluate("() => document.documentElement.dataset.theme") != theme:
            page.locator(".theme-toggle").click()
            page.wait_for_function(f"() => document.documentElement.dataset.theme === '{theme}'")
        button.click()
        popover.wait_for()
        assert_popover_inside_window(f"800px {theme}")
        page.keyboard.press("Escape")
        popover.wait_for(state="detached")
    page.locator(".theme-toggle").click()
    page.set_viewport_size({"width": 1440, "height": 900})

    # 6. A problem with the chosen model shows on the button (warning icon and the reason) and in the popover,
    # and Create board is disabled until it is gone.
    open(sign_out_codex_file, "w").close()
    page.wait_for_selector(".new-board-footer .picker-button .picker-warning-icon")
    assert "Codex is unavailable: not signed in" in button.get_attribute("title"), button.get_attribute("title")
    assert create_btn.is_disabled(), "Create board must be disabled while the chosen model has a problem"
    button.click()
    popover.wait_for()
    banner = popover.locator(".picker-banner.error").first.inner_text()
    assert banner.startswith("The board cannot be created: Codex is unavailable"), banner
    page.keyboard.press("Escape")
    popover.wait_for(state="detached")
    open(sign_in_codex_file, "w").close()
    page.wait_for_selector(".new-board-footer .picker-button .picker-warning-icon", state="detached")
    button_text_includes("Codex · GPT-5.4 · high")
    assert not create_btn.is_disabled()

    # 7. The created board uses the chosen model; its prompt box shows the same button.
    create_btn.click()
    page.wait_for_selector(".board-name")
    assert "Yeast Growth" in page.locator(".board-name").inner_text()
    board_button = page.locator(".prompt-row .picker-button")
    board_button.wait_for()
    assert "Codex · GPT-5.4 · high" in board_button.inner_text()
    # On the board the popover opens above the prompt box, and the chevron points up.
    assert "lucide-chevron-up" in board_button.locator(".picker-chevron").get_attribute("class")
    board_button.click()
    page.wait_for_selector(".prompt-row .picker-list .picker-split")
    assert "below" not in page.locator(".prompt-row .picker-list").get_attribute("class").split()
    assert page.locator(".prompt-row .picker-list").bounding_box()["y"] < board_button.bounding_box()["y"]
    page.keyboard.press("Escape")
    page.wait_for_selector(".picker-list", state="detached")

    # 8. Returning to the home page starts from the saved choice.
    page.locator('button[aria-label="Back to the boards"]').click()
    page.locator(".new-board-footer .picker-button").wait_for()
    button_text_includes("Codex · GPT-5.4 · high")

    browser.close()

assert console_errors == [], f"Console errors: {console_errors}"
assert page_errors == [], f"Page errors: {page_errors}"
print("HOME_PICKER_OK")
`;

    const { stdout } = await execFileAsync(
      "python3",
      ["-c", pythonUiCheck, server.launchUrl, sourceCsv, releaseListingFile, signOutCodexFile, signInCodexFile],
      { timeout: 90_000 },
    );
    assert.match(stdout, /HOME_PICKER_OK/);
    assert.equal(antigravityInstallCancelled, true);
    assert.equal(codexSignIn.isSignedIn(), true);

    const boardsResp = await fetch(`${server.url}api/boards`, { headers: server.authHeaders });
    const boards = (await boardsResp.json()) as { id: string; name: string }[];
    assert.equal(boards.length, 1);

    // Wait for the board's initial runs (source ingest, start-up questions and first analysis run) to settle before checking run requests.
    let boardReport!: BoardReport;
    for (let attempt = 0; attempt < 100; attempt++) {
      const boardResp = await fetch(`${server.url}api/boards/${encodeURIComponent(boards[0]!.id)}`, { headers: server.authHeaders });
      boardReport = (await boardResp.json()) as BoardReport;
      if (boardReport.run === null && boardReport.targetedRuns.length === 0 && codex.requests.length === 3) break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    assert.equal(boardReport.run, null);
    assert.equal(claude.requests.length, 0, "Claude Code must not have run when Codex was chosen");
    assert.equal(codex.requests.length, 3, "Codex must have run for the source ingest, the start-up questions and the first analysis run");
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

  test("with no provider ready, says Set up a model and opens on the provider that can be set up; after its sign-in the choice is shown", async (t) => {
    if (!(await canRunChromium(t))) return;
    const sourceCsv = path.join(root, "growth.csv");
    await writeFile(sourceCsv, "strain,od\nA,0.5\nB,0.9\n");
    const commandPath = path.join(root, "stand-in-cli");
    await writeFile(commandPath, "#!/bin/sh\n", { mode: 0o755 });
    // Claude Code cannot be set up from the app; Codex can be signed in to.
    const claude = new ScriptedProvider({
      name: "Claude Code",
      command: commandPath,
      models: [{ name: "sonnet", displayName: "Sonnet 5.5", efforts: ["medium"] }],
      defaultChoice: { model: "sonnet", effort: "medium" },
      unavailableReason: "this version of Claude Code is not supported",
    });
    const codex = new ScriptedProvider({
      name: "Codex",
      command: commandPath,
      models: [{ name: "gpt-5.4", displayName: "GPT-5.4", efforts: ["low", "medium", "high"] }],
      defaultChoice: { model: "gpt-5.4", effort: "medium" },
      unavailableReason: 'not signed in: run "codex login"',
      unavailableKind: "not-signed-in",
    });
    const codexSignIn = addCodeSignIn(codex);
    server = await startServer({
      boardsFolder,
      settingsFile,
      rendererFolder: DIST_RENDERER_FOLDER,
      agentPrograms: [claude, codex],
      cardCheckIntervalMs: 25,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    const pythonUiCheck = `
import json, sys
from playwright.sync_api import sync_playwright

launch_url, source_csv = sys.argv[1:3]
errors = []

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    context = browser.new_context(viewport={"width": 800, "height": 800})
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
    page.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" else None)
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.goto(launch_url, wait_until="networkidle")

    button = page.locator(".new-board-footer .picker-button")
    page.wait_for_function("() => document.querySelector('.new-board-footer .picker-button')?.textContent?.trim() === 'Set up a model'")
    page.locator('input[aria-label="Name"]').fill("Yeast Growth")
    page.get_by_role("button", name="Add files").click()
    page.wait_for_selector(".file-chip")
    create_btn = page.get_by_role("button", name="Create board")
    assert create_btn.is_disabled()

    button.click()
    popover = page.locator(".new-board-footer .picker-list")
    popover.wait_for()
    assert popover.locator('.picker-provider[aria-selected="true"]').get_attribute("data-provider") == "Codex"
    pane = popover.locator(".picker-pane:not([hidden])")
    pane.get_by_role("button", name="Sign in").click()
    code_input = page.locator('input[aria-label="Sign-in code for Codex"]')
    code_input.fill("ok-code")
    code_input.press("Enter")
    pane.get_by_role("button", name="GPT-5.4", exact=True).wait_for()
    # The button follows the live list while the popover is open.
    page.wait_for_function("() => document.querySelector('.new-board-footer .picker-button')?.textContent?.trim() === 'Choose a model'")
    pane.get_by_role("button", name="GPT-5.4", exact=True).click()
    page.wait_for_function("() => document.querySelector('.new-board-footer .picker-button')?.textContent?.includes('Codex · GPT-5.4 · medium')")
    assert button.locator(".provider-logo").count() == 1
    assert not create_btn.is_disabled()
    browser.close()

assert errors == [], errors
print("SET_UP_A_MODEL_OK")
`;
    const { stdout } = await execFileAsync("python3", ["-c", pythonUiCheck, server.launchUrl, sourceCsv], { timeout: 60_000 });
    assert.match(stdout, /SET_UP_A_MODEL_OK/);
    assert.equal(codexSignIn.isSignedIn(), true);
  });

  /** Starts a server with no system Python, whose own Python install finishes or fails when the gate file is written. */
  async function startServerInstallingPython(): Promise<{ launchUrl: string; sourceCsv: string; gate: string }> {
    const sourceCsv = path.join(root, "growth.csv");
    await writeFile(sourceCsv, "strain,od\nA,0.5\nB,0.9\n");
    const commandPath = path.join(root, "stand-in-cli");
    await writeFile(commandPath, "#!/bin/sh\n", { mode: 0o755 });
    const claude = new ScriptedProvider({
      name: "Claude Code",
      command: commandPath,
      models: [{ name: "sonnet", displayName: "Sonnet 5.5", efforts: ["medium"] }],
      defaultChoice: { model: "sonnet", effort: "medium" },
    });
    // No system Python: the app installs its own with a uv that finishes, or fails, once the page writes the gate file.
    const gate = path.join(root, "install-may-finish");
    const uvFolder = path.join(root, "uv-bin");
    await mkdir(uvFolder);
    await writeFile(
      path.join(uvFolder, "uv"),
      [
        "#!/bin/sh",
        'if [ "$1" = --version ]; then echo "uv 0.11.16"; exit 0; fi',
        'if [ "$1" != python ] || [ "$2" != install ]; then exit 3; fi',
        `while [ ! -e '${gate}' ]; do sleep 0.05; done`,
        // A gate file that says "fail" makes the install fail, as a download that breaks off does.
        `if grep -q fail '${gate}'; then exit 1; fi`,
        'mkdir -p "$UV_PYTHON_INSTALL_DIR/cpython-3.12.99-test-none/bin"',
        `printf '#!/bin/sh\\nexec ${SYSTEM_PYTHON} "$@"\\n' > "$UV_PYTHON_INSTALL_DIR/cpython-3.12.99-test-none/bin/python3.12"`,
        'chmod 755 "$UV_PYTHON_INSTALL_DIR/cpython-3.12.99-test-none/bin/python3.12"',
      ].join("\n"),
      { mode: 0o755 },
    );
    server = await startServer({
      boardsFolder,
      settingsFile,
      rendererFolder: DIST_RENDERER_FOLDER,
      agentPrograms: [claude],
      cardCheckIntervalMs: 25,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [uvFolder], dataFolder, uvDownload: pinUvDownload() },
      systemPython: path.join(root, "no-such-folder", "python3"),
    });

    return { launchUrl: server.launchUrl, sourceCsv, gate };
  }

  test("while Python is being installed the board list says so in a notice, the picker can be used, and a board that cannot be created yet says why", async (t) => {
    if (!(await canRunChromium(t))) return;
    const { launchUrl, sourceCsv, gate } = await startServerInstallingPython();

    const pythonUiCheck = `
import json, sys
from playwright.sync_api import sync_playwright

launch_url, source_csv, gate, installing_message = sys.argv[1:5]
errors = []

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
    # The answers of 503 while Python is installed are expected; any other error is not.
    page.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" and "503" not in msg.text else None)
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.goto(launch_url, wait_until="domcontentloaded")

    # The board list says that Python is being installed, as a muted notice with a spinner, not as an error.
    board_notice = page.locator(".board-list-notice")
    board_notice.wait_for()
    assert board_notice.inner_text() == installing_message, board_notice.inner_text()
    assert board_notice.get_attribute("role") == "status"
    assert board_notice.locator("svg.spin").count() == 1
    assert page.locator(".board-list-error, [role=alert]").count() == 0
    assert page.evaluate("() => getComputedStyle(document.querySelector('.board-list-notice')).fontSize") == "13px"
    assert page.evaluate("() => getComputedStyle(document.querySelector('.board-list-notice')).color") == page.evaluate("() => { const probe = document.createElement('span'); probe.style.color = 'var(--muted)'; document.body.append(probe); const color = getComputedStyle(probe).color; probe.remove(); return color; }")

    # The picker can be used meanwhile.
    button = page.locator(".new-board-footer .picker-button")
    page.wait_for_function("() => document.querySelector('.new-board-footer .picker-button')?.textContent?.includes('Claude Code · Sonnet 5.5 · medium')")
    button.click()
    page.locator(".new-board-footer .picker-list .picker-split").wait_for()
    page.keyboard.press("Escape")
    page.locator(".new-board-footer .picker-list").wait_for(state="detached")

    # Create board answers with the same message, shown in the form as the same notice.
    page.locator('input[aria-label="Name"]').fill("Yeast Growth")
    page.get_by_role("button", name="Add files").click()
    page.wait_for_selector(".file-chip")
    page.get_by_role("button", name="Create board").click()
    form_notice = page.locator(".new-board > .new-board-notice")
    form_notice.wait_for()
    assert form_notice.inner_text() == installing_message, form_notice.inner_text()
    assert form_notice.locator("svg.spin").count() == 1
    assert page.locator(".new-board > .error").count() == 0
    assert not page.get_by_role("button", name="Create board").is_disabled(), "Create board can be tried again"

    # Once Python is installed the list is asked again and shows; the board is then created.
    open(gate, "w").close()
    page.locator(".empty-boards").wait_for(timeout=15_000)
    assert board_notice.count() == 0
    page.get_by_role("button", name="Create board").click()
    page.wait_for_selector(".board-name")
    browser.close()

assert errors == [], errors
print("INSTALLING_PYTHON_OK")
`;
    const { stdout } = await execFileAsync(
      "python3",
      ["-c", pythonUiCheck, launchUrl, sourceCsv, gate, INSTALLING_PYTHON_MESSAGE],
      { timeout: 90_000 },
    );
    assert.match(stdout, /INSTALLING_PYTHON_OK/);
  });

  test("when the app cannot install Python, the board list shows the failure as an error, not as a wait", async (t) => {
    if (!(await canRunChromium(t))) return;
    const { launchUrl, gate } = await startServerInstallingPython();
    const pythonUiCheck = `
import sys
from playwright.sync_api import sync_playwright

launch_url, gate, installing_message, failed_message = sys.argv[1:5]

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page()
    page.add_init_script("window.deepDive = { platform: 'darwin', apiToken: '', pathForFile: () => '', chooseFiles: async () => [], chooseExportFolder: async () => undefined, openExportFolder: async () => undefined };")
    page.goto(launch_url, wait_until="domcontentloaded")
    page.locator(".board-list-notice").wait_for()
    with open(gate, "w") as handle:
        handle.write("fail")
    board_error = page.locator(".board-list-error")
    board_error.wait_for(timeout=15_000)
    assert board_error.inner_text() == failed_message, board_error.inner_text()
    assert board_error.get_attribute("role") == "alert"
    assert page.locator(".board-list-notice").count() == 0
    browser.close()

print("PYTHON_INSTALL_FAILED_OK")
`;
    const { stdout } = await execFileAsync("python3", ["-c", pythonUiCheck, launchUrl, gate, INSTALLING_PYTHON_MESSAGE, PYTHON_INSTALL_FAILED_MESSAGE], {
      timeout: 90_000,
    });
    assert.match(stdout, /PYTHON_INSTALL_FAILED_OK/);
  });

  test("after an install succeeds, the pane keeps saying it checks the provider, and its badge that it installs it, until its new status is read, never offering to install it again in between", async (t) => {
    if (!(await canRunChromium(t))) return;
    const commandPath = path.join(root, "stand-in-cli");
    await writeFile(commandPath, "#!/bin/sh\n", { mode: 0o755 });
    const antigravity = new ScriptedProvider({
      name: "Antigravity",
      command: commandPath,
      models: [{ name: "gemini-4-neon", displayName: "Gemini 4 Neon", efforts: ["low", "medium", "high"] }],
      defaultChoice: { model: "gemini-4-neon", effort: "medium" },
      unavailableReason: "not installed: agy was not found",
      unavailableKind: "not-installed",
    });
    // Once installed, the check that ends the install answers at once, and every later status check waits for the page,
    // as Antigravity's own check takes seconds.
    const releaseStatusFile = path.join(root, "release-status");
    let isInstalled = false;
    let checksSinceInstall = 0;
    let hasTestEnded = false;
    t.after(() => {
      hasTestEnded = true;
    });
    const listModels = antigravity.listModels.bind(antigravity);
    antigravity.listModels = async () => {
      if (isInstalled && ++checksSinceInstall > 1) {
        while (!hasTestEnded && !existsSync(releaseStatusFile)) await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return listModels();
    };
    antigravity.setup = {
      manualInstallCommand: "npm install -g agy",
      manualSignInCommand: "agy login",
      startInstall(callbacks) {
        queueMicrotask(() => callbacks.onUpdate({ phase: "running", message: "Installing Antigravity CLI…" }));
        const done = new Promise<void>((resolve) =>
          setTimeout(() => {
            isInstalled = true;
            antigravity.unavailableReason = "not signed in: run agy login";
            antigravity.unavailableKind = "not-signed-in";
            resolve();
          }, 300),
        );
        return { done, async cancel() {} };
      },
      startSignIn() {
        return { done: Promise.resolve(), async cancel() {} };
      },
    };
    server = await startServer({
      boardsFolder,
      settingsFile,
      rendererFolder: DIST_RENDERER_FOLDER,
      agentPrograms: [antigravity],
      cardCheckIntervalMs: 25,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    const pythonUiCheck = `
import sys, time
from playwright.sync_api import sync_playwright

launch_url, release_status_file = sys.argv[1:3]
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    page.goto(launch_url, wait_until="domcontentloaded")
    button = page.locator(".new-board-footer .picker-button")
    button.wait_for()
    button.click()
    pane = page.locator(".new-board-footer .picker-pane:not([hidden])")
    pane.get_by_role("button", name="Install").click()
    pane.get_by_text("Checking Antigravity…").wait_for()
    # While the new status is read, the pane goes on saying that it checks Antigravity.
    deadline = time.time() + 2
    while time.time() < deadline:
        text = pane.inner_text()
        assert "Checking Antigravity…" in text, text
        assert pane.get_by_role("button", name="Install").count() == 0, text
        # The pane's badge says what the rail says: the install is still going on.
        badge = pane.locator(".picker-pane-header .picker-badge").inner_text()
        assert badge == "Installing…", badge
        time.sleep(0.05)
    open(release_status_file, "w").close()
    pane.get_by_role("button", name="Sign in").wait_for()
    assert "Not signed in" in pane.inner_text(), pane.inner_text()
    browser.close()
`;
    await execFileAsync("python3", ["-c", pythonUiCheck, server.launchUrl, releaseStatusFile], { timeout: 60_000 });
  });
});
