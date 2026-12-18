// Real headless Chromium end-to-end UI verification of the built Deep Dive v2
// Living Results Draft across 1280x800 and 800x700 in both light and dark themes.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { AgentProgram, AgentRun } from "../../src/agent-programs/agent-program.ts";
import { findSystemCommand } from "../../src/server/platform.ts";
import { pinUvDownload } from "../../src/server/python-environment.ts";
import { startServer, type RunningServer } from "../../src/server/server.ts";
import { runDeterministicBreakIt } from "../../src/v2/agent-runner.ts";
import { resolveRequirementsLockPath } from "../../src/v2/python-env.ts";
import { runSandboxedDataCheck } from "../../src/v2/sandbox-runner.ts";
import {
  createProjectFolder,
  extractCsvDataUnit,
  readProject,
  writeCheckFiles,
  writeProject,
} from "../../src/v2/store.ts";
import { proposeChange } from "../../src/v2/tracked-changes.ts";
import type { Check, Claim, PersistedBriefing } from "../../src/v2/types.ts";

const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const DIST_RENDERER_FOLDER = path.join(REPO_ROOT, "dist", "renderer");
const STAND_IN_UV_FOLDER = fileURLToPath(new URL("../stand-in-uv", import.meta.url));
const SCREENSHOTS_DIR = path.join(REPO_ROOT, ".scratch", "deep-dive-v2", "ui-screenshots");

const LAB1_ASSAY_CSV = [
  "sample_id,condition,fluorescence",
  "L1-01,vehicle,100.0",
  "L1-02,vehicle,101.0",
  "L1-03,vehicle,99.0",
  "L1-04,treated,142.0",
  "L1-05,treated,143.5",
  "L1-06,treated,142.0",
  "",
].join("\n");

const LAB2_SITES_CSV = [
  "sample_id,site,condition,value",
  "A1,SiteA,vehicle,10.0",
  "A2,SiteA,treated,10.2",
  "A3,SiteA,vehicle,9.9",
  "A4,SiteA,treated,10.1",
  "B1,SiteB,vehicle,10.0",
  "B2,SiteB,treated,10.1",
  "B3,SiteB,vehicle,10.1",
  "B4,SiteB,treated,10.0",
  "C1,SiteC,vehicle,10.0",
  "C2,SiteC,treated,31.0",
  "C3,SiteC,vehicle,10.0",
  "C4,SiteC,treated,33.0",
  "",
].join("\n");

const WT_RISE_SCRIPT = `import argparse
import csv
import json
from pathlib import Path

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--params", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    params = json.loads(Path(args.params).read_text(encoding="utf-8"))
    csv_path = Path("sources") / params["input_file"]
    scale = float(params.get("scale", 1.0))
    min_rise_pct = float(params.get("min_rise_pct", 10.0))

    groups = {"vehicle": [], "treated": []}
    with csv_path.open("r", encoding="utf-8", newline="") as handle:
        for row in csv.DictReader(handle):
            groups[row["condition"]].append(float(row["fluorescence"]))

    veh_mean = sum(groups["vehicle"]) / len(groups["vehicle"])
    trt_mean = sum(groups["treated"]) / len(groups["treated"])
    wt_rise_pct = round(((trt_mean - veh_mean) / veh_mean) * 100.0 * scale, 2)
    verdict = "supports" if wt_rise_pct >= min_rise_pct else "contradicts"

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)

    veh_h = 84
    trt_h = max(24, min(140, int(84 + wt_rise_pct * 0.65)))
    svg = f"""<svg xmlns="http://www.w3.org/2000/svg" width="520" height="220" viewBox="0 0 520 220">
  <rect width="520" height="220" fill="#ffffff"/>
  <line x1="64" y1="184" x2="488" y2="184" stroke="#cbd5e1" stroke-width="1.5"/>
  <line x1="64" y1="24" x2="64" y2="184" stroke="#cbd5e1" stroke-width="1.5"/>
  <rect x="136" y="{184 - veh_h}" width="84" height="{veh_h}" rx="4" fill="#94a3b8"/>
  <rect x="292" y="{184 - trt_h}" width="84" height="{trt_h}" rx="4" fill="#2563eb"/>
  <text x="178" y="204" text-anchor="middle" font-family="sans-serif" font-size="12" fill="#334155">Vehicle ({veh_mean:.1f})</text>
  <text x="334" y="204" text-anchor="middle" font-family="sans-serif" font-size="12" fill="#0f172a">TR9 Treated ({trt_mean:.1f})</text>
  <text x="334" y="{176 - trt_h}" text-anchor="middle" font-family="sans-serif" font-size="13" font-weight="600" fill="#1d4ed8">+{wt_rise_pct:.1f}%</text>
  <text x="76" y="38" font-family="sans-serif" font-size="11" fill="#64748b">scale={scale:.1f}x · n={len(groups['vehicle']) + len(groups['treated'])}</text>
</svg>
"""
    (out_dir / "wt_rise.svg").write_text(svg, encoding="utf-8")

    payload = {
        "verdict": verdict,
        "summary": f"WT fluorescence rose +{wt_rise_pct:.1f}% over vehicle (scale={scale:.1f}x).",
        "metrics": {
            "wt_rise_pct": wt_rise_pct,
            "scale": scale,
            "n_samples": len(groups["vehicle"]) + len(groups["treated"]),
        },
        "table": {
            "keyColumn": "condition",
            "columns": ["condition", "mean_fluorescence", "n"],
            "rows": [
                {"condition": "vehicle", "mean_fluorescence": round(veh_mean, 2), "n": len(groups["vehicle"])},
                {"condition": "treated", "mean_fluorescence": round(trt_mean, 2), "n": len(groups["treated"])},
            ],
        },
        "figurePath": "wt_rise.svg",
    }
    (out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")

if __name__ == "__main__":
    main()
`;

const SITE_EFFECT_SCRIPT = `import argparse
import csv
import json
from pathlib import Path

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--params", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    params = json.loads(Path(args.params).read_text(encoding="utf-8"))
    csv_path = Path("sources") / params["input_file"]
    groups = {"vehicle": [], "treated": []}
    with csv_path.open("r", encoding="utf-8", newline="") as handle:
        for row in csv.DictReader(handle):
            groups[row["condition"]].append(float(row["value"]))

    diff = (sum(groups["treated"]) / len(groups["treated"])) - (sum(groups["vehicle"]) / len(groups["vehicle"]))
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    payload = {
        "verdict": "supports" if diff >= 2.0 else "contradicts",
        "summary": f"Pooled 3-site effect is +{diff:.2f} units.",
        "metrics": {"pooled_diff": round(diff, 2)},
    }
    (out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")

if __name__ == "__main__":
    main()
`;

function createIdleAgent(name: string, model: string): AgentProgram {
  return {
    name,
    defaultChoice: { model },
    listModels: async () => [{ name: model, displayName: model, efforts: [] }],
    startRun(): AgentRun {
      return { done: Promise.resolve(), stop: async () => {} };
    },
  };
}

const PLAYWRIGHT_UI_SCRIPT = `
import os, sys
from playwright.sync_api import sync_playwright

launch_url, screenshots_dir, project_title = sys.argv[1:4]
os.makedirs(screenshots_dir, exist_ok=True)

console_errors = []
page_errors = []

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1280, "height": 800})
    page.on("pageerror", lambda err: page_errors.append(str(err)))
    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)

    # 1. Open app Home (light theme) and open the Living Results Draft project.
    page.goto(launch_url, wait_until="networkidle")
    assert page.evaluate("document.documentElement.dataset.theme") == "light", "Expected initial light theme"
    page.get_by_role("heading", name="Living Results Drafts").wait_for()
    page.locator(".v2-project-row-main", has_text=project_title).click()

    # Wait for Living Results Draft to render claims, live values, Break-It note, ruled-out section, and pending decisions.
    page.locator("#v2-claim-claim-1").wait_for()
    page.locator("#v2-claim-claim-2").wait_for()
    page.locator("#v2-claim-claim-needs").wait_for()
    page.locator("#v2-claim-claim-retired").wait_for()
    page.locator("#v2-pending-decisions").wait_for()

    # 1b. Plain-language & zero-jargon assertions across default draft reading view & briefing banner.
    draft_text = page.locator(".v2-workspace-main").inner_text()
    for forbidden in [
        "K = 1",
        "K = 0",
        "K = 2",
        "K=1",
        "K=0",
        "K=2",
        "claim-1",
        "claim-2",
        "claim-needs",
        "claim-retired",
        "tr9-mechanism",
        "not-separable",
        "awaiting-user-review",
        "Candidate hypothesis.",
    ]:
        assert forbidden not in draft_text, f"Unexpected internal jargon {forbidden!r} in default view"

    # Plain-language status labels and "why" lines present.
    claim1_text = page.locator("#v2-claim-claim-1").inner_text()
    claim2_text = page.locator("#v2-claim-claim-2").inner_text()
    claim_needs_text = page.locator("#v2-claim-claim-needs").inner_text()
    assert "42.5" in claim1_text, "Expected initial live value 42.5"
    assert "OBSERVED" in claim1_text.upper(), f"Expected Observed badge on claim-1: {claim1_text!r}"
    assert "Unreviewed" in claim1_text, f"Expected Unreviewed badge on claim-1: {claim1_text!r}"
    assert "Seen in one dataset" in claim1_text, f"Expected plain why sentence on claim-1: {claim1_text!r}"
    assert "FRAGILE" in claim2_text.upper(), f"Expected Fragile badge on claim-2: {claim2_text!r}"
    assert page.locator("#v2-claim-claim-2 .v2-margin-notes").is_visible(), "Expected stress-test note on claim-2"
    assert "Needs data" in claim_needs_text, f"Expected Needs data badge on claim-needs: {claim_needs_text!r}"
    assert "24h and 48h time-course" in claim_needs_text, "Expected needsData callout on claim-needs"
    assert "Delayed toxicity drives late-stage drop." in claim_needs_text, "Expected stripped prose on claim-needs"

    # Background paper passage is collapsed by default under "Background from papers (1)".
    bg_papers = page.locator("#v2-claim-claim-2 details.v2-background-papers")
    assert bg_papers.is_visible(), "Expected Background from papers disclosure on claim-2"
    assert "Background from papers (1)" in bg_papers.inner_text()
    assert bg_papers.get_attribute("open") is None, "Expected Background from papers to be collapsed by default"

    # Ruled out section is visible below active findings with retired reason.
    ruled_out = page.locator("details.v2-ruled-out-section")
    assert ruled_out.is_visible(), "Expected Ruled out section"
    assert "Ruled out (1)" in ruled_out.inner_text()
    assert "Heat-inactivated control showed no baseline fluorescence shift." in ruled_out.inner_text()

    # Active findings MUST appear above pending decisions!
    claim1_box = page.locator("#v2-claim-claim-1").bounding_box()
    pending_box = page.locator("#v2-pending-decisions").bounding_box()
    assert claim1_box is not None and pending_box is not None
    assert claim1_box["y"] < pending_box["y"], (
        f"Expected active findings (y={claim1_box['y']}) above pending decisions (y={pending_box['y']})"
    )

    # Pending decisions capped at 3 by default with Show 1 more expand toggle.
    assert page.locator("#v2-pending-decisions .v2-change-card").count() == 3, "Expected 3 visible pending changes by default"
    page.get_by_role("button", name="Show 1 more").click()
    assert page.locator("#v2-pending-decisions .v2-change-card").count() == 4, "Expected 4 visible pending changes after expand"

    # Persisted briefing banner renders plain-language answer & stop reason (if loaded from briefing.json).
    briefing_el = page.locator(".v2-briefing")
    if briefing_el.count() > 0:
        briefing_text = briefing_el.inner_text()
        assert "TR9 raised fluorescence in Assay 1" in briefing_text
        assert "Remaining explanations cannot be separated" in briefing_text

    # Wait for inline SVG figure inside draft to finish loading, scroll to top, and capture 1280px light screenshot.
    page.wait_for_function(
        "() => Array.from(document.querySelectorAll('.v2-claim-figure img')).every((img) => img.complete && img.naturalWidth > 0)"
    )
    page.locator(".v2-workspace-main").evaluate("el => { el.scrollTop = 0; }")
    page.screenshot(path=os.path.join(screenshots_dir, "draft-light-1280.png"), full_page=False)

    # 2. Confirm unreviewed claim-1 via 1-click Confirm button.
    page.locator("#v2-claim-claim-1").get_by_role("button", name="Confirm").click()
    page.wait_for_function(
        "() => !document.querySelector('#v2-claim-claim-1')?.textContent?.includes('Unreviewed')",
        timeout=10000,
    )

    # 3. Guidance list: add a steering note and delete it.
    guidance_input = page.get_by_label("Add guidance note")
    guidance_input.fill("Ignore mouse replicates")
    page.get_by_role("button", name="Add note").click()
    page.locator(".v2-guidance-chip", has_text="Ignore mouse replicates").wait_for(timeout=10000)
    page.get_by_role("button", name="Remove guidance: Ignore mouse replicates").click()
    page.locator(".v2-guidance-chip", has_text="Ignore mouse replicates").wait_for(state="detached", timeout=10000)

    # 4. Reject-with-reason quick chips on a pending change.
    last_change_card = page.locator("#v2-pending-decisions .v2-change-card").last
    last_change_card.get_by_role("button", name="Reject").click()
    reject_tray = last_change_card.locator(".v2-reject-tray")
    reject_tray.wait_for()
    for chip_label in ["Wrong", "Already known", "Confounded", "Not interesting"]:
        assert reject_tray.get_by_role("button", name=chip_label).is_visible()
    reject_tray.get_by_role("button", name="Confounded").click()
    page.wait_for_function(
        "() => document.querySelectorAll('#v2-pending-decisions .v2-change-card').length === 3",
        timeout=10000,
    )

    # 5. Per-claim "Confounded by..." CSV column chip picker on claim-2.
    claim2_card = page.locator("#v2-claim-claim-2")
    claim2_card.get_by_role("button", name="Confounded by…").click()
    confound_picker = claim2_card.locator(".v2-confound-picker")
    confound_picker.wait_for()
    assert confound_picker.get_by_role("button", name="site").is_visible()
    confound_picker.get_by_role("button", name="site").click()
    toast = page.locator(".v2-status-toast", has_text='Checked confounding by "site"')
    toast.wait_for(timeout=15000)
    # Visual layout check: toast must NOT overlap the bottom Ask bar!
    toast_box = toast.bounding_box()
    ask_bar_box = page.locator(".v2-ask-bar-wrap").bounding_box()
    assert toast_box is not None and ask_bar_box is not None
    assert toast_box["y"] + toast_box["height"] <= ask_bar_box["y"] + 2, (
        f"Status toast overlaps Ask bar: toast bottom={toast_box['y'] + toast_box['height']}, ask top={ask_bar_box['y']}"
    )

    # 6. Per-claim "Ask about this" focuses bottom Ask bar without opening EvidenceDrawer,
    #    and inspecting a Ruled-out (retired) claim must NOT set Ask target to the retired claim.
    page.locator("#v2-claim-claim-retired").get_by_role("button", name="Inspect").click()
    page.get_by_role("complementary", name="Evidence and parameters inspector").wait_for()
    assert page.locator(".v2-ask-context-chip").count() == 0, "Retired claim must not become active Ask target"
    page.get_by_role("button", name="Close inspector").click()

    page.locator("#v2-claim-claim-1").get_by_role("button", name="Ask about this").click()
    ask_chip = page.locator(".v2-ask-context-chip")
    ask_chip.wait_for()
    assert "Asking about:" in ask_chip.inner_text()
    assert "claim-1" not in ask_chip.inner_text()
    assert page.locator(".v2-drawer").count() == 0, "Ask about this must not force EvidenceDrawer open"
    page.get_by_role("button", name="Clear focused finding").click()
    ask_chip.wait_for(state="detached")

    # 7. Simplified Autopilot popover: Guided vs Full Auto toggle + time budget + collapsed Advanced.
    page.get_by_role("button", name="Autopilot").click()
    autopilot_dialog = page.get_by_role("dialog", name="Autopilot")
    autopilot_dialog.wait_for()
    assert autopilot_dialog.get_by_role("button", name="Guided", exact=True).is_visible()
    assert autopilot_dialog.get_by_role("button", name="Full Auto", exact=True).is_visible()
    for budget in ["5 min", "15 min", "30 min", "1 hr"]:
        assert autopilot_dialog.get_by_role("button", name=budget, exact=True).is_visible()
    advanced_details = autopilot_dialog.locator("details.v2-autopilot-advanced")
    assert advanced_details.is_visible()
    assert advanced_details.get_attribute("open") is None, "Advanced Autopilot options must be collapsed by default"
    page.get_by_role("button", name="Close Autopilot menu").click()
    autopilot_dialog.wait_for(state="detached")

    # 8. Click a live-bound value in claim-1 -> opens Evidence Drawer on Data & Params tab.
    page.locator("#v2-claim-claim-1 button", has_text="42.5").first.click()
    drawer = page.get_by_role("complementary", name="Evidence and parameters inspector")
    drawer.wait_for()
    page.locator("#v2-param-scale").wait_for()
    # Technical claim ID remains accessible inside the Evidence Drawer behind a click.
    assert "claim-1" in drawer.inner_text()
    page.screenshot(path=os.path.join(screenshots_dir, "draft-drawer-1280.png"), full_page=False)

    # 8b. Unsubmitted parameter edit must survive an incoming SSE update.
    page.locator("#v2-param-scale").fill("3.75")
    assert page.locator("#v2-param-scale").input_value() == "3.75"
    # Accept the first pending tracked change while the drawer is open to trigger a real SSE revision broadcast.
    page.locator("#v2-pending-decisions .v2-change-card").first.get_by_role("button", name="Accept").click()
    page.locator("#v2-claim-claim-3").wait_for(timeout=10000)
    assert "Heat-inactivated TR9 shows no fluorescence rise" in page.locator("#v2-claim-claim-3").inner_text()
    page.wait_for_timeout(200)
    assert page.locator("#v2-param-scale").input_value() == "3.75", (
        f"Expected unsubmitted scale edit '3.75' to survive SSE update, got {page.locator('#v2-param-scale').input_value()!r}"
    )

    # 9. Edit scale parameter to 2 and click Re-run now (no AI); verify live draft updates without reload!
    page.locator("#v2-param-scale").fill("2")
    page.get_by_role("button", name="Re-run now (no AI)").click()
    page.get_by_text("Re-run complete — draft updated live").wait_for(timeout=15000)
    page.wait_for_function(
        "() => document.querySelector('#v2-claim-claim-1')?.textContent?.includes('85.0') === true",
        timeout=15000,
    )
    assert "2.0x" in page.locator("#v2-claim-claim-1").inner_text(), "Expected updated scale 2.0x in claim-1"

    # Close drawer.
    page.get_by_role("button", name="Close inspector").click()
    drawer.wait_for(state="detached")

    # 10. Switch to Figures tab and verify exclusive active styling, no raw claim IDs, + rendered figure images.
    draft_tab = page.get_by_role("tab", name="Draft")
    figures_tab = page.get_by_role("tab", name="Figures")
    figures_tab.click()
    page.locator(".v2-figures-view").wait_for()
    assert "claim-1" not in page.locator(".v2-figures-view").inner_text(), "No raw claim IDs in Figures view"
    assert figures_tab.get_attribute("aria-selected") == "true", "Expected Figures tab aria-selected=true"
    assert draft_tab.get_attribute("aria-selected") == "false", "Expected Draft tab aria-selected=false"
    assert "v2-segmented-btn--active" in (figures_tab.get_attribute("class") or ""), "Expected active class on Figures tab"
    assert "v2-segmented-btn--active" not in (draft_tab.get_attribute("class") or ""), "Expected no active class on Draft tab"
    tab_styles = page.evaluate(
        """() => Array.from(document.querySelectorAll('.v2-segmented--topbar [role="tab"]')).map((el) => ({
            label: (el.textContent || '').trim(),
            selected: el.getAttribute('aria-selected'),
            bg: getComputedStyle(el).backgroundColor,
        }))"""
    )
    assert len(tab_styles) == 2, f"Expected 2 workspace tabs, got {tab_styles}"
    assert tab_styles[0]["bg"] in ("rgba(0, 0, 0, 0)", "transparent"), (
        f"Expected inactive Draft tab to have transparent background, got {tab_styles}"
    )
    assert tab_styles[1]["bg"] not in ("rgba(0, 0, 0, 0)", "transparent"), (
        f"Expected active Figures tab to have highlighted background, got {tab_styles}"
    )
    page.wait_for_function(
        "() => { const imgs = Array.from(document.querySelectorAll('.v2-figures-view img')); return imgs.length > 0 && imgs.every((img) => img.complete && img.naturalWidth > 0); }",
        timeout=10000,
    )
    page.screenshot(path=os.path.join(screenshots_dir, "figures-1280.png"), full_page=False)

    # Switch back to Draft tab and verify active state flips back cleanly.
    draft_tab.click()
    page.locator("#v2-claim-claim-1").wait_for()
    assert draft_tab.get_attribute("aria-selected") == "true", "Expected Draft tab aria-selected=true after switching back"
    assert figures_tab.get_attribute("aria-selected") == "false", "Expected Figures tab aria-selected=false after switching back"

    # 11. Toggle dark theme and capture 1280x800 dark screenshot after theme transitions settle.
    page.get_by_role("button", name="Switch to dark mode").click()
    page.wait_for_function("() => document.documentElement.dataset.theme === 'dark'")
    page.wait_for_timeout(350)
    page.screenshot(path=os.path.join(screenshots_dir, "draft-dark-1280.png"), full_page=False)

    # 12. Resize to narrow 800x700 viewport, verify no horizontal overflow, capture screenshot.
    page.set_viewport_size({"width": 800, "height": 700})
    page.wait_for_timeout(150)
    overflow = page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")
    assert overflow <= 2, f"Unexpected horizontal overflow at 800px width: {overflow}px"
    page.screenshot(path=os.path.join(screenshots_dir, "draft-800.png"), full_page=False)

    browser.close()

assert len(page_errors) == 0, f"Uncaught page errors: {page_errors}"
assert len(console_errors) == 0, f"Console errors: {console_errors}"
print("UI_TEST_OK")
`;

describe("Deep Dive v2 Living Results Draft UI (headless Chromium)", () => {
  let root: string;
  let server: RunningServer | undefined;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-ui-"));
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    await rm(root, { recursive: true, force: true });
  });

  test("renders plain-language Living Results Draft, guidance, reject-with-reason, quick-confound, Full Auto popover, and light/dark 1280px & 800px views", async (t: TestContext) => {
    const hasDistRenderer = await stat(path.join(DIST_RENDERER_FOLDER, "index.html")).then(
      (info) => info.isFile(),
      () => false,
    );
    if (!hasDistRenderer) {
      t.skip("dist/renderer is not built yet; run npm run build first");
      return;
    }

    const hasPlaywright = await execFileAsync("python3", ["-c", "import playwright.sync_api"], {
      timeout: 10_000,
    }).then(
      () => true,
      () => false,
    );
    if (!hasPlaywright) {
      t.skip("Python Playwright is not installed on this host");
      return;
    }

    const boardsFolder = path.join(root, "boards");
    const dataFolder = path.join(root, "data");
    await Promise.all([mkdir(boardsFolder), mkdir(dataFolder)]);
    await writeFile(path.join(dataFolder, "settings.json"), JSON.stringify({ theme: "light" }, null, 2), "utf8");
    const lockPath = await resolveRequirementsLockPath();
    assert.ok(lockPath, "Expected requirements.lock.txt to resolve");
    const lockContent = await readFile(lockPath, "utf8");
    const envLockHash = createHash("sha256").update(lockContent, "utf8").digest("hex").slice(0, 16);
    const realPython = findSystemCommand("python3", []);
    assert.ok(realPython, "Expected python3 on PATH");
    const pythonsDir = path.join(dataFolder, "python");
    const baseBinDir = path.join(pythonsDir, "cpython-3.12.99", "bin");
    const envDir = path.join(pythonsDir, `v2-env-${envLockHash}`);
    await Promise.all([
      mkdir(baseBinDir, { recursive: true }),
      mkdir(path.join(envDir, "bin"), { recursive: true }),
      mkdir(path.join(envDir, "mpl-cache"), { recursive: true }),
    ]);
    const basePythonStub = path.join(baseBinDir, "python3.12");
    await writeFile(basePythonStub, `#!/bin/sh\nexec "${realPython}" "$@"\n`, "utf8");
    await chmod(basePythonStub, 0o755);
    await rm(path.join(envDir, "bin", "python"), { force: true });
    await symlink(realPython, path.join(envDir, "bin", "python"));
    await writeFile(path.join(envDir, ".ready"), `${JSON.stringify({ envLockHash, seededForTest: true })}\n`, "utf8");

    const projectId = "tr9-viability";
    const projectTitle = "TR9 Fluorescence & Cell Viability";
    const projectDir = path.join(boardsFolder, projectId);
    const now = new Date().toISOString();

    await createProjectFolder(projectDir, {
      id: projectId,
      title: projectTitle,
      question: "Does TR9 drive a genuine post-stress fluorescence rise across independent assays?",
      scopeNotes: "",
      createdAt: now,
      updatedAt: now,
    });

    await writeFile(path.join(projectDir, "sources", "lab1_assay.csv"), LAB1_ASSAY_CSV, "utf8");
    await writeFile(path.join(projectDir, "sources", "lab2_sites.csv"), LAB2_SITES_CSV, "utf8");

    const [lab1Unit, lab2Unit] = await Promise.all([
      extractCsvDataUnit(path.join(projectDir, "sources", "lab1_assay.csv"), {
        unitColumn: "sample_id",
        unitKind: "global",
        cohortIds: ["lab1-assay"],
      }),
      extractCsvDataUnit(path.join(projectDir, "sources", "lab2_sites.csv"), {
        unitColumn: "sample_id",
        unitKind: "global",
        cohortIds: ["lab2-sites"],
      }),
    ]);

    const chkWtRise: Check = {
      id: "chk-wt-rise",
      kind: "data",
      title: "WT fluorescence percentage rise (Assay 1)",
      role: "primary",
      verdict: "inconclusive",
      summary: "Pending execution",
      dataUnit: lab1Unit,
      declaredInputs: ["lab1_assay.csv"],
      scriptPath: "checks/chk-wt-rise/script.py",
      paramsPath: "checks/chk-wt-rise/params.json",
      outDir: "checks/chk-wt-rise/out",
      design: {
        input_csv: "lab1_assay.csv",
        value_column: "fluorescence",
        comparison: {
          kind: "two-group",
          condition_column: "condition",
          group_a: "treated",
          group_b: "vehicle",
        },
        unit_column: "sample_id",
      },
      authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
      createdAt: now,
    };

    const chkSiteEffect: Check = {
      id: "chk-site-effect",
      kind: "data",
      title: "Pooled 3-site viability effect (Assay 2)",
      role: "primary",
      verdict: "inconclusive",
      summary: "Pending execution",
      dataUnit: lab2Unit,
      declaredInputs: ["lab2_sites.csv"],
      scriptPath: "checks/chk-site-effect/script.py",
      paramsPath: "checks/chk-site-effect/params.json",
      outDir: "checks/chk-site-effect/out",
      design: {
        input_csv: "lab2_sites.csv",
        value_column: "value",
        comparison: {
          kind: "two-group",
          condition_column: "condition",
          group_a: "treated",
          group_b: "vehicle",
        },
        unit_column: "sample_id",
        group_columns: ["site"],
      },
      authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
      createdAt: now,
    };

    const chkPaperBackground: Check = {
      id: "chk-paper-bg",
      kind: "passage",
      title: "Prior study site-variation note",
      role: "context",
      verdict: "inconclusive",
      summary: "Notes that multi-site assays can show site-specific drift.",
      dataUnit: {
        unitIds: [],
        inputHashes: ["hash-paper-1"],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: {},
      },
      declaredInputs: [],
      passage: {
        sourceFile: "tr9_prior_study.pdf",
        sourceHash: "hash-paper-1",
        page: 3,
        quote: "Site-level variance accounted for a large fraction of baseline spread.",
      },
      authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
      createdAt: now,
    };

    await writeCheckFiles(projectDir, chkWtRise, {
      script: WT_RISE_SCRIPT,
      params: { input_file: "lab1_assay.csv", scale: 1.0, min_rise_pct: 10.0 },
    });
    await writeCheckFiles(projectDir, chkSiteEffect, {
      script: SITE_EFFECT_SCRIPT,
      params: { input_file: "lab2_sites.csv" },
    });

    const claims: Claim[] = [
      {
        id: "claim-1",
        text: "TR9 increases WT fluorescence by {{chk-wt-rise:wt_rise_pct:.1f}}% ({{chk-wt-rise:scale:.1f}}x scale, n={{chk-wt-rise:n_samples}}) relative to vehicle in Assay 1.",
        evidence: [{ checkId: "chk-wt-rise", role: "primary" }],
        competingGroupId: "tr9-mechanism",
        reviewState: "unreviewed",
        authoredBy: { actor: "scientist" },
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "claim-2",
        text: "Pooled 3-site viability shift averages +{{chk-site-effect:pooled_diff:.2f}} units across Sites A–C.",
        evidence: [
          { checkId: "chk-site-effect", role: "primary" },
          { checkId: "chk-paper-bg", role: "context" },
        ],
        competingGroupId: "tr9-mechanism",
        authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "claim-needs",
        text: "Candidate hypothesis. Delayed toxicity drives late-stage drop.",
        evidence: [],
        needsData: "24h and 48h time-course viability measurements",
        authoredBy: { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "claim-retired",
        text: "Dye auto-fluorescence accounts for the entire untreated baseline shift.",
        evidence: [],
        retiredAt: now,
        retiredReason: "Heat-inactivated control showed no baseline fluorescence shift.",
        authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
        createdAt: now,
        updatedAt: now,
      },
    ];

    let project = await readProject(projectDir);
    project = {
      ...project,
      claims,
      checks: {
        "chk-wt-rise": chkWtRise,
        "chk-site-effect": chkSiteEffect,
        "chk-paper-bg": chkPaperBackground,
      },
    };
    project = proposeChange(
      project,
      {
        id: "chg-add-control",
        kind: "add-claim",
        claimId: "claim-3",
        proposedText: "Heat-inactivated TR9 shows no fluorescence rise (negative control).",
        reason: "Recommended negative control finding to rule out dye auto-fluorescence.",
        agentProgram: "Codex",
        model: "gpt-5.4",
      },
      "agent",
      now,
    );
    project = proposeChange(
      project,
      {
        id: "chg-add-dose",
        kind: "add-claim",
        claimId: "claim-4",
        proposedText: "TR9 fluorescence response increases monotonically with concentration.",
        reason: "Dose-response hypothesis for follow-up.",
        agentProgram: "Codex",
        model: "gpt-5.4",
      },
      "agent",
      now,
    );
    project = proposeChange(
      project,
      {
        id: "chg-add-temp",
        kind: "add-claim",
        claimId: "claim-5",
        proposedText: "Ambient temperature fluctuations explain site-level differences.",
        reason: "Environmental alternative hypothesis.",
        agentProgram: "Codex",
        model: "gpt-5.4",
      },
      "agent",
      now,
    );
    project = proposeChange(
      project,
      {
        id: "chg-add-batch",
        kind: "add-claim",
        claimId: "claim-6",
        proposedText: "Plate batch order explains Site C elevation.",
        reason: "Potential technical confound to check.",
        agentProgram: "Codex",
        model: "gpt-5.4",
      },
      "agent",
      now,
    );
    await writeProject(projectDir, project);

    const seededBriefing: PersistedBriefing = {
      mode: "full-auto",
      generatedAt: now,
      stopReason: "not-separable",
      oneSentenceAnswer: "TR9 raised fluorescence in Assay 1, while the 3-site viability effect depends on Site C alone.",
      whatHeld: [
        {
          claimId: "claim-1",
          summary: "TR9 raised WT fluorescence in Assay 1.",
          figureCheckId: "chk-wt-rise",
        },
      ],
      whatRuledOut: [
        {
          claimId: "claim-retired",
          summary: "Dye auto-fluorescence accounts for the entire untreated baseline shift.",
          reason: "Heat-inactivated control showed no baseline fluorescence shift.",
        },
      ],
      whatCannotBeDecided: [
        {
          claimId: "claim-needs",
          summary: "Delayed toxicity drives late-stage drop.",
          needsData: "24h and 48h time-course viability measurements",
        },
      ],
      decisionsForUser: [
        {
          changeId: "chg-add-control",
          kind: "add-claim",
          summary: "Heat-inactivated TR9 shows no fluorescence rise (negative control).",
          reason: "Recommended negative control finding.",
        },
      ],
      runLogSummary: "Ran 2 primary checks and 1 leave-one-site-out stress test.",
      diff: {
        statusTransitions: [],
        addedCheckIds: ["chk-wt-rise", "chk-site-effect"],
        newBreakItSummaries: [],
        newPendingChangeIds: ["chg-add-control"],
        elapsedMs: 12_400,
        stopReason: "not-separable",
      },
    };
    await writeFile(path.join(projectDir, "briefing.json"), JSON.stringify(seededBriefing, null, 2), "utf8");

    // Run both data checks + deterministic Break-It inside the real OS sandbox.
    await runSandboxedDataCheck(projectDir, "chk-wt-rise", { sandboxMode: "os" });
    await runSandboxedDataCheck(projectDir, "chk-site-effect", { sandboxMode: "os" });
    await runDeterministicBreakIt(
      projectDir,
      "claim-2",
      {
        mode: "deterministic",
        deterministicKind: "leave-one-group-out",
        sourceFile: "lab2_sites.csv",
        params: {
          group_column: "site",
          condition_column: "condition",
          value_column: "value",
          group_a: "vehicle",
          group_b: "treated",
          expected_sign: "positive",
          min_survival_fraction: 1.0,
        },
      },
      { sandboxMode: "os", actor: "scientist" },
    );

    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder: DIST_RENDERER_FOLDER,
      agentPrograms: [createIdleAgent("Claude", "claude-sonnet-4-6"), createIdleAgent("Codex", "gpt-5.4")],
      cardCheckIntervalMs: 50,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    const result = await execFileAsync(
      "python3",
      ["-c", PLAYWRIGHT_UI_SCRIPT, server.launchUrl, SCREENSHOTS_DIR, projectTitle],
      { timeout: 60_000 },
    );
    assert.ok(result.stdout.includes("UI_TEST_OK"), `Unexpected Playwright output:\n${result.stdout}\n${result.stderr}`);

    for (const fileName of [
      "draft-light-1280.png",
      "draft-dark-1280.png",
      "draft-drawer-1280.png",
      "draft-800.png",
      "figures-1280.png",
    ]) {
      const info = await stat(path.join(SCREENSHOTS_DIR, fileName));
      assert.ok(info.isFile() && info.size > 1_000, `Expected non-empty screenshot ${fileName}`);
    }
  });
});
