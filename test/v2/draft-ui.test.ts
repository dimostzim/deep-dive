// Real headless Chromium end-to-end UI verification of the Deep Dive v1.3.1
// simplified, steerable workspace across 1280x800 and 800x700 in both light and dark themes,
// plus unit tests for plain-outcome, robustness-strip, and browser-safe live-value helpers.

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
import {
  classifyRetiredKind,
  formatClaimProsePlain,
  formatClaimWhySentence,
  formatEvidenceSourceLabel,
  formatPlainOutcomeLabel,
  formatRobustnessSummary,
  getEffectiveNeedsData,
  resolvePlainOutcomeTone,
  resolveTextWithLiveValues,
  sanitizeProgressMessage,
} from "../../src/v2/draft-renderer.ts";
import { addV2Sources } from "../../src/renderer/v2/v2-api.ts";
import { resolveRequirementsLockPath } from "../../src/v2/python-env.ts";
import { runSandboxedDataCheck } from "../../src/v2/sandbox-runner.ts";
import { upsertRecommendedSources } from "../../src/v2/search-log.ts";
import {
  createProjectFolder,
  extractCsvDataUnit,
  readProject,
  sha256File,
  writeCheckFiles,
  writeProject,
} from "../../src/v2/store.ts";
import { proposeChange } from "../../src/v2/tracked-changes.ts";
import type { Check, Claim, EvaluatedClaim, PersistedBriefing, ProjectDirectionBrief } from "../../src/v2/types.ts";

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

function createHoldingAgent(name: string, model: string): AgentProgram {
  return {
    name,
    defaultChoice: { model },
    listModels: async () => [{ name: model, displayName: model, efforts: [] }],
    startRun(): AgentRun {
      let release: (() => void) | undefined;
      const done = new Promise<void>((resolve) => {
        release = resolve;
      });
      return {
        done,
        stop: async () => {
          release?.();
          await done;
        },
      };
    },
  };
}

const PLAYWRIGHT_DIRECTION_GRILL_SCRIPT = `
import os, sys
from playwright.sync_api import sync_playwright

launch_url, screenshots_dir, typed_title, blank_title, reopen_title, skipped_blank_title = sys.argv[1:7]
os.makedirs(screenshots_dir, exist_ok=True)

console_errors = []
page_errors = []

FORBIDDEN_TERMS = [
    "Living Results Draft",
    "Research Drafts",
    "Why?",
    "Test harder",
    "Tracked change",
    "Pending decisions",
    "Break-It",
    "Briefing",
    "Unreviewed",
    "K = 1",
    "K = 0",
    "K=1",
    "K=0",
    "not-separable",
    "Candidate hypothesis.",
    "{{",
]

def assert_clean_ui(page, label):
    combined = page.locator(".v2-workspace").inner_text() + "\\n" + page.locator(".top-bar").inner_text()
    for term in FORBIDDEN_TERMS:
        assert term not in combined, f"Forbidden term {term!r} leaked in {label}: {combined!r}"
    overflow = page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")
    assert overflow <= 2, f"Horizontal overflow in {label}: {overflow}px"

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1280, "height": 800})
    page.on("pageerror", lambda err: page_errors.append(str(err)))
    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)

    page.goto(launch_url, wait_until="networkidle")
    page.get_by_role("heading", name="New project", exact=True).wait_for()

    # 1. Open typed-question project with awaiting direction brief.
    page.locator(".v2-project-row-main", has_text=typed_title).click()
    card = page.locator(".v2-direction-card")
    card.wait_for()
    assert page.locator(".v2-doc-question").inner_text().strip() == "Does TR9 raise fluorescence across sites?"
    assert "Align your direction" in card.inner_text()
    assert page.locator(".v2-direction-subtitle").count() == 0, "Direction card must not show filler subtitle"
    assert page.locator(".v2-hypotheses-top-section").count() == 0, "Hypotheses section must stay hidden while aligning direction"
    assert "12 samples across SiteA, SiteB, and SiteC" in card.inner_text()
    assert "[value unavailable]" in card.inner_text(), "Unresolved placeholder must be scrubbed cleanly"
    assert card.locator(".v2-source-overview .v2-source-overview-list li").count() == 2, "Legacy 3-sentence overview must split into lead + 2 scannable bullets"
    assert page.locator(".v2-direction-grounding-pill").count() == 0, "No raw file/column tags should be shown in UI"
    assert page.locator(".v2-direction-recommended-pill").count() == 2

    # Verify recommended options are pre-selected on mount.
    q_blocks = card.locator(".v2-direction-question")
    assert q_blocks.count() == 2
    q0_radios = q_blocks.nth(0).get_by_role("radio")
    q1_radios = q_blocks.nth(1).get_by_role("radio")
    assert q0_radios.nth(0).get_attribute("aria-checked") == "true"
    assert q0_radios.nth(1).get_attribute("aria-checked") == "false"
    assert q1_radios.nth(0).get_attribute("aria-checked") == "true"
    assert q1_radios.nth(1).get_attribute("aria-checked") == "false"

    # Capture light 1280px screenshot of the Align your direction card.
    assert_clean_ui(page, "typed-direction-light-1280")
    page.screenshot(path=os.path.join(screenshots_dir, "direction-grill-light-1280.png"), full_page=False)

    # Capture dark 1280px screenshot and 800px narrow screenshot (zero overflow).
    page.get_by_role("button", name="Switch to dark mode").click()
    page.wait_for_function("() => document.documentElement.dataset.theme === 'dark'")
    page.wait_for_timeout(200)
    assert_clean_ui(page, "typed-direction-dark-1280")
    page.screenshot(path=os.path.join(screenshots_dir, "direction-grill-dark-1280.png"), full_page=False)

    page.set_viewport_size({"width": 800, "height": 700})
    page.wait_for_timeout(150)
    assert_clean_ui(page, "typed-direction-dark-800")
    page.screenshot(path=os.path.join(screenshots_dir, "direction-grill-800.png"), full_page=False)

    # Return to light 1280px for interactive checks.
    page.set_viewport_size({"width": 1280, "height": 800})
    page.get_by_role("button", name="Switch to light mode").click()
    page.wait_for_function("() => document.documentElement.dataset.theme === 'light'")

    # Switch Q1 radio option via keyboard ArrowDown (verifying focus moves with selection) then select option 1.
    q0_radios.nth(0).focus()
    page.keyboard.press("ArrowDown")
    assert q0_radios.nth(1).get_attribute("aria-checked") == "true"
    assert page.evaluate("() => document.activeElement?.textContent?.includes('Pool all sites')") is True
    page.keyboard.press("ArrowDown")
    assert q0_radios.nth(2).get_attribute("aria-checked") == "true"
    assert page.evaluate("() => document.activeElement?.textContent?.includes('SiteC response')") is True
    page.keyboard.press("ArrowUp")
    assert q0_radios.nth(0).get_attribute("aria-checked") == "false"
    assert q0_radios.nth(1).get_attribute("aria-checked") == "true"

    # Enter custom "Other…" text on Q2: overrides radio, then clearing returns to selected radio, then enter final custom text.
    q1_other = q_blocks.nth(1).locator("input.v2-direction-other-input")
    q1_other.fill("Exclude SiteC outliers")
    assert q1_radios.nth(0).get_attribute("aria-checked") == "false"
    assert q1_radios.nth(1).get_attribute("aria-checked") == "false"
    assert q_blocks.nth(1).locator(".v2-direction-other-badge").is_visible()
    q1_other.fill("")
    assert q1_radios.nth(0).get_attribute("aria-checked") == "true"
    q1_other.fill("Analyze SiteA and SiteB separately from SiteC")
    assert q1_radios.nth(0).get_attribute("aria-checked") == "false"

    # Direction card must NOT show a misleading Allow web search checkbox or Skip & run now button.
    assert card.get_by_label("Allow web search").count() == 0
    assert card.get_by_role("button", name="Skip & run now").count() == 0

    # Submit via Start investigation -> calls POST /direction/resolve, applies Focus chips, transitions cleanly.
    resolve_requests = []
    def on_request(req):
        if "/direction/resolve" in req.url and req.method == "POST":
            resolve_requests.append(req.url)
    page.on("request", on_request)

    card.get_by_role("button", name="Start investigation").click()
    card.wait_for(state="detached", timeout=10000)
    assert len(resolve_requests) == 1, f"Expected 1 /direction/resolve POST, saw {resolve_requests}"
    assert page.locator(".v2-focus-chip").count() == 0, "Focus rules belong in the top-bar Focus popover, not small chips"
    page.locator(".v2-topbar-btn", has_text="Focus").click()
    focus_dialog = page.get_by_role("dialog", name="Focus rules")
    focus_dialog.wait_for(timeout=10000)
    focus_dialog.locator(".v2-focus-rule-text", has_text="Pool all sites with site covariate").wait_for(timeout=10000)
    focus_dialog.locator(".v2-focus-rule-text", has_text="Analyze SiteA and SiteB separately from SiteC").wait_for(timeout=10000)
    focus_dialog.get_by_role("button", name="Close Focus rules").click()
    focus_dialog.wait_for(state="detached")
    assert_clean_ui(page, "typed-direction-post-apply")

    # 2. Open blank-question project with awaiting direction brief (Q1 sets-question only -> 3 clickable overarching cards).
    assert page.locator(".v2-topbar-btn--back").count() == 0, "Redundant Projects back button must be removed"
    page.get_by_role("button", name="Back to projects").click()
    page.get_by_role("heading", name="New project", exact=True).wait_for()
    page.locator(".v2-project-row-main", has_text=blank_title).click()
    blank_card = page.locator(".v2-direction-card--cards")
    blank_card.wait_for()
    assert page.locator(".v2-suggested-questions-block").count() == 0, "Legacy picker must not render when directionBrief exists"
    blank_cards = blank_card.locator(".v2-suggested-card")
    assert blank_cards.count() >= 2
    assert blank_card.get_by_placeholder("Or type your own question…").is_visible()
    assert_clean_ui(page, "blank-direction-light-1280")
    # Click second overarching direction card -> immediately sets question & starts follow-up direction check!
    blank_cards.nth(1).click()
    blank_card.wait_for(state="detached", timeout=10000)
    page.locator(".v2-doc-question", has_text="Does baseline value differ across sites?").wait_for(timeout=10000)
    assert_clean_ui(page, "blank-direction-post-apply")

    # 3. Open empty project with sources (no brief yet) -> verify Continue analysis + NO vague Find papers & datasets online + NO duplicate bottom prompt bar.
    page.get_by_role("button", name="Back to projects").click()
    page.get_by_role("heading", name="New project", exact=True).wait_for()
    page.locator(".v2-project-row-main", has_text=reopen_title).click()
    empty_box = page.locator(".v2-empty-box")
    empty_box.wait_for()
    assert empty_box.get_by_role("button", name="Continue analysis").is_visible()
    assert empty_box.get_by_role("button", name="Find papers & datasets online").count() == 0
    assert empty_box.get_by_role("button", name="Analyze files").count() == 0
    assert empty_box.get_by_role("button", name="Align direction").count() == 0
    assert page.locator(".v2-ask-bar-wrap").count() == 0, "Bottom steering bar must stay hidden on empty project"
    # Click Continue analysis -> starts direction run -> shows ONE borderless progress row (no Skip & run now, no duplicate top bar, no premature Next tests, question locked read-only).
    empty_box.get_by_role("button", name="Continue analysis").click()
    progress_card = page.locator(".v2-direction-progress-card")
    progress_card.wait_for(timeout=10000)
    assert "Scanning your files to align direction…" in progress_card.inner_text()
    assert progress_card.get_by_role("button", name="Skip & run now").count() == 0
    assert progress_card.get_by_role("button", name="Stop").is_visible()
    assert page.locator(".v2-doc-question-btn").count() == 0, "Question must be read-only while a run is active"
    assert page.locator(".v2-doc-question-readonly").is_visible()
    assert page.locator(".v2-status-bar--running").count() == 0, "Top running status bar must be suppressed while inline empty-project progress row is shown"
    assert page.locator(".v2-hypotheses-top-section").count() == 0, "Next tests section must stay hidden while scanning files"
    assert_clean_ui(page, "direction-progress-card")
    page.get_by_role("button", name="Switch to dark mode").click()
    page.wait_for_function("() => document.documentElement.dataset.theme === 'dark'")
    page.wait_for_timeout(150)
    page.screenshot(path=os.path.join(screenshots_dir, "direction-progress-dark-1280.png"), full_page=False)
    page.get_by_role("button", name="Switch to light mode").click()
    page.wait_for_function("() => document.documentElement.dataset.theme === 'light'")

    # 4. Open blank-question project whose directionBrief was auto-skipped -> legacy suggestedQuestions picker MUST render!
    page.get_by_role("button", name="Back to projects").click()
    page.get_by_role("heading", name="New project", exact=True).wait_for()
    page.locator(".v2-project-row-main", has_text=skipped_blank_title).click()
    page.locator(".v2-suggested-questions-block").wait_for(timeout=10000)
    assert page.locator(".v2-direction-card").count() == 0
    assert page.locator(".v2-suggested-card").count() == 3
    assert_clean_ui(page, "blank-skipped-suggested-questions")

    browser.close()

assert len(page_errors) == 0, f"Uncaught page errors: {page_errors}"
assert len(console_errors) == 0, f"Console errors: {console_errors}"
print("DIRECTION_UI_TEST_OK")
`;

const PLAYWRIGHT_UI_SCRIPT = `
import os, sys
from playwright.sync_api import sync_playwright

launch_url, screenshots_dir, project_title, blank_project_title = sys.argv[1:5]
os.makedirs(screenshots_dir, exist_ok=True)

console_errors = []
page_errors = []

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1280, "height": 800})
    page.on("pageerror", lambda err: page_errors.append(str(err)))
    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)

    # 1. Open app Home (light theme) and verify simplified creation form (no Scope field).
    page.goto(launch_url, wait_until="networkidle")
    assert page.evaluate("document.documentElement.dataset.theme") == "light", "Expected initial light theme"
    page.get_by_role("heading", name="New project", exact=True).wait_for()
    home_text = page.locator(".v2-home").inner_text()
    assert "Research question (optional)" in home_text
    assert "leave blank for suggested questions" not in home_text.lower()
    assert "Drop papers and data files" in home_text
    assert "never uploads" not in home_text.lower()
    home_web_pill = page.locator(".v2-create-card .v2-web-pill")
    assert home_web_pill.is_visible()
    assert home_web_pill.inner_text().strip() == "Web: On", f"Expected explicit Web: On pill text on Home: {home_web_pill.inner_text()!r}"
    assert home_web_pill.get_attribute("aria-pressed") == "true"
    assert home_web_pill.get_attribute("title") == "Web search on"
    page.screenshot(path=os.path.join(screenshots_dir, "home-light-1280.png"), full_page=False)
    assert "Scope & preferences" not in home_text, "Redundant Scope field must be removed from home form"
    assert "{{" not in home_text, f"Raw {{ leaked into Home project list: {home_text!r}"
    assert "TR9 Fluorescence Study (n=6)" in home_text, f"Expected resolved project title on Home: {home_text!r}"
    assert "+42.5%" in home_text, f"Expected resolved project question on Home: {home_text!r}"

    # 1b. Open blank-question project and verify structured Source overview + 3 clickable suggested question cards (0 raw {{ and stale -> [needs rerun]).
    page.locator(".v2-project-row-main", has_text=blank_project_title).click()
    page.locator(".v2-suggested-questions-block").wait_for()
    overview_el = page.locator(".v2-source-overview")
    overview_text = overview_el.inner_text()
    assert "Two assay tables measuring TR9 fluorescence" in overview_text
    assert "[needs rerun]" in overview_text, f"Stale ref in overview must render [needs rerun]: {overview_text!r}"
    assert "99.9" not in overview_text, f"Stale value leaked into overview: {overview_text!r}"
    assert overview_el.locator(".v2-source-overview-list li").count() == 2, "Structured overview must render scannable bullet items"
    assert overview_el.locator(".v2-source-overview-label", has_text="Data:").is_visible(), "Expected bold prefix label in structured overview"
    assert "{{" not in page.locator(".v2-suggested-questions-block").inner_text(), "Raw {{ leaked into suggested questions block"
    assert page.locator(".v2-suggested-card").count() == 3, "Expected 3 clickable suggested question cards"
    assert "+42.5" in page.locator(".v2-suggested-card").first.inner_text()
    assert page.get_by_placeholder("Or type your own question…").is_visible()
    page.get_by_role("button", name="Back to projects").click()
    page.get_by_role("heading", name="New project", exact=True).wait_for()

    # 2. Open the main investigation workspace.
    page.locator(".v2-project-row-main", has_text=project_title).click()
    page.locator("#v2-claim-claim-1").wait_for()
    page.locator("#v2-claim-claim-2").wait_for()

    # 2b. Strict vocabulary & zero-jargon assertions across main view, top bar, and bottom bar.
    workspace_text = page.locator(".v2-workspace").inner_text()
    topbar_text = page.locator(".top-bar").inner_text()
    combined_text = workspace_text + "\\n" + topbar_text
    assert "TR9 Fluorescence Study (n=6)" in topbar_text, f"Expected resolved project title in top bar: {topbar_text!r}"
    assert "+42.5%" in page.locator(".v2-doc-question").inner_text(), "Expected resolved live value in Question heading"
    for forbidden in [
        "Living Results Draft",
        "Research Drafts",
        "Why?",
        "Test harder",
        "Tracked change",
        "Pending decisions",
        "Break-It",
        "Briefing",
        "Unreviewed",
        "K = 1",
        "K = 0",
        "K=1",
        "K=0",
        "claim-1",
        "claim-2",
        "claim-needs",
        "claim-retired",
        "claim-dismissed",
        "tr9-mechanism",
        "not-separable",
        "Candidate hypothesis.",
        "Next tests",
        "{{",
    ]:
        assert forbidden not in combined_text, f"Forbidden vocabulary/jargon {forbidden!r} leaked into UI"

    overflow_1280 = page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")
    assert overflow_1280 <= 2, f"Unexpected horizontal overflow at 1280px width: {overflow_1280}px"

    # 2b-ii. Quiet Suggested question refinement line renders directly under Question (tested interactively after Answer & screenshot).
    suggestion_line = page.locator(".v2-question-suggestion-line")
    suggestion_line.wait_for()
    assert "Suggested:" in suggestion_line.inner_text()
    assert "driven by Site C" in suggestion_line.inner_text()
    suggestion_title = suggestion_line.locator(".v2-question-suggestion-text").get_attribute("title") or ""
    assert "Site C" in suggestion_title, f"Expected rationale tooltip on suggestion line: {suggestion_title!r}"
    assert suggestion_line.locator(".v2-question-suggestion-actions button").count() == 2, "Refine suggestion must have exactly 2 buttons"
    assert suggestion_line.get_by_role("button", name="Replace", exact=True).is_visible()
    assert suggestion_line.get_by_role("button", name="Dismiss", exact=True).is_visible()

    # 2c. Answer callout renders resolved live values (no raw {{...}}), suppresses ugly [needs rerun]% token, and offers Rerun stale tests.
    answer_card = page.locator(".v2-answer-card")
    answer_text = answer_card.inner_text()
    assert "42.5%" in answer_text, f"Expected resolved live value in Answer block: {answer_text!r}"
    assert "[needs rerun]" not in answer_text, f"Raw [needs rerun] token leaked into Answer block: {answer_text!r}"
    assert "[needs rerun]%" not in answer_text, f"Raw [needs rerun]% token leaked into Answer block: {answer_text!r}"
    assert "99.9" not in answer_text, f"Stale metric number leaked into Answer block: {answer_text!r}"
    assert "Some values need a rerun to update." in answer_text, f"Expected stale rerun note in Answer block: {answer_text!r}"
    assert answer_card.get_by_role("button", name="Rerun stale tests").is_visible()

    # 2d. Single centered column + sticky 3-tab bar at 1280px (NO right rail!) + always-visible bordered actions.
    assert page.locator(".v2-findings-rail-layout").count() == 0, "Right rail layout must be removed"
    assert page.locator(".v2-workspace-rail").count() == 0, "Right rail must be removed"
    assert page.locator(".v2-two-col-board").count() == 0, "Old 2-column board must not render"
    assert page.locator(".v2-split-layout").count() == 0, "Old 40/60 split layout must not render"
    doc_tabs = page.locator(".v2-doc-tabs")
    assert doc_tabs.is_visible(), "Expected sticky 3-tab bar under Answer at 1280px"
    findings_tab = doc_tabs.get_by_role("tab", name="Findings (2)")
    hypotheses_tab = doc_tabs.get_by_role("tab", name="Hypotheses (3)")
    recs_tab = doc_tabs.get_by_role("tab", name="Papers & data (0)")
    assert findings_tab.is_visible()
    assert hypotheses_tab.is_visible()
    assert recs_tab.is_visible()
    assert findings_tab.get_attribute("aria-controls") == "v2-doc-panel-findings"
    assert hypotheses_tab.get_attribute("aria-controls") == "v2-doc-panel-hypotheses"
    assert recs_tab.get_attribute("aria-controls") == "v2-doc-panel-recommendations"
    # Verify keyboard ArrowRight / End / Home navigation on section tabs.
    findings_tab.focus()
    page.keyboard.press("ArrowRight")
    assert hypotheses_tab.get_attribute("aria-selected") == "true"
    assert page.evaluate("() => document.activeElement?.id === 'v2-doc-tab-hypotheses'") is True
    page.keyboard.press("End")
    assert recs_tab.get_attribute("aria-selected") == "true"
    assert page.evaluate("() => document.activeElement?.id === 'v2-doc-tab-recommendations'") is True
    page.keyboard.press("Home")
    assert findings_tab.get_attribute("aria-selected") == "true"
    assert page.evaluate("() => document.activeElement?.id === 'v2-doc-tab-findings'") is True

    claim1 = page.locator("#v2-claim-claim-1")
    claim1_text = claim1.inner_text()
    assert "Supported" in claim1_text
    assert claim1.locator(".v2-status-dot-row--good").is_visible(), "Supported status must always render green (--good)"
    assert claim1.locator(".v2-status-dot-row--accent").count() == 0, "Supported status must never render blue (--accent)"
    assert "Data check" not in claim1_text, f"Redundant '· Data check' suffix must be dropped: {claim1_text!r}"
    assert "Pinned" in claim1_text
    assert "42.5" in claim1_text
    assert claim1.locator("button.v2-live-val", has_text="42.5").is_visible(), "Inline blue number pills must be preserved"
    assert "Suggested update to your pinned finding:" in claim1_text
    assert claim1.locator(".v2-finding-hyp-link").count() == 0, "Hypothesis count footer under Finding cards must be removed"
    assert claim1.get_by_role("button", name="More actions").count() == 0, "Overflow '...' menu must be removed in favor of visible actions"
    assert claim1.get_by_role("button", name="Stress-test").is_visible()
    assert claim1.get_by_role("button", name="Unpin").is_visible()
    assert claim1.get_by_role("button", name="Edit").is_visible()
    assert claim1.get_by_role("button", name="Dismiss").is_visible()
    assert claim1.get_by_role("button", name="Keep mine").is_visible()
    assert claim1.get_by_role("button", name="Use this").is_visible()
    assert claim1.locator(".v2-relevance-note").count() == 0, "Meta relevanceNote subtext must be removed from main findings"

    # Stress-test hover tooltip has clean single sentence (no repeated title, no em-dash).
    claim1.get_by_role("button", name="Stress-test").hover()
    stress_tip = claim1.locator(".v2-hover-explain").first
    stress_tip.wait_for(state="visible", timeout=5000)
    stress_tip_text = stress_tip.inner_text().strip()
    assert stress_tip_text == "Checks whether this finding holds under subgroups, confounders, or controls.", f"Unexpected Stress-test tooltip: {stress_tip_text!r}"
    assert "—" not in stress_tip_text

    # Click Keep mine to reject the suggested edit to the pinned finding.
    claim1.get_by_role("button", name="Keep mine").click()
    claim1.locator(".v2-inline-update-banner").wait_for(state="detached", timeout=10000)

    claim2 = page.locator("#v2-claim-claim-2")
    claim2_text = claim2.inner_text()
    assert "Fragile" in claim2_text
    assert "2 tests · 1 independent" in claim2_text, f"Expected multi-test independence count on Finding card: {claim2_text!r}"
    assert "Unreviewed" not in claim2_text
    assert "Pinned" not in claim2_text
    assert "Robustness: 0/1 passed" in claim2_text
    assert "SiteC" in claim2_text

    # 2e. Hypotheses tab & Papers & data tab (full-width, centralized Add & plan tests, editable Related findings, hidden role tags).
    doc_tabs.get_by_role("tab", name="Hypotheses (3)").click()
    hyp_section = page.locator(".v2-hypotheses-section")
    hyp_section.wait_for()
    assert hyp_section.get_by_role("heading", name="Hypotheses").is_visible()
    assert hyp_section.get_by_role("button", name="Run all (2)").is_visible()
    assert hyp_section.get_by_role("button", name="+ Add hypothesis").is_visible()
    assert "Explains:" not in hyp_section.inner_text(), "Truncated Explains: overtext headers must be removed"
    needs_row = hyp_section.locator("#v2-claim-claim-needs")
    assert needs_row.locator(".v2-status-dot-label", has_text="Needs data").count() == 1, "needsData row must show exactly ONE Needs data badge"
    assert "24h and 48h time-course" in needs_row.inner_text()
    # Seeded project starts with allowWebSearch=False -> shows Add file.
    assert needs_row.get_by_role("button", name="Add file").is_visible()
    needs_row.get_by_role("button", name="Add file").click()
    sources_from_needs = page.locator(".v2-sources-panel")
    sources_from_needs.wait_for()
    assert sources_from_needs.get_by_role("button", name="Add from my files").is_visible()
    assert sources_from_needs.get_by_role("button", name="Search online").is_visible()
    page.get_by_role("button", name="Close Sources panel").click()
    sources_from_needs.wait_for(state="detached")

    untested_row = hyp_section.locator("#v2-claim-claim-untested")
    assert "Untested" not in untested_row.inner_text(), "Hypothesis rows must not print redundant Untested status dot"
    assert "2 tests planned" in untested_row.inner_text(), f"Expected planned-test count on Hypothesis card: {untested_row.inner_text()!r}"
    assert untested_row.get_by_role("button", name="Run", exact=True).is_visible()
    assert untested_row.get_by_role("button", name="Test", exact=True).count() == 0
    assert untested_row.get_by_role("button", name="Pin").is_visible()
    assert untested_row.get_by_role("button", name="Edit").is_visible()
    assert untested_row.get_by_role("button", name="Dismiss").is_visible()
    assert untested_row.get_by_role("button", name="More actions").count() == 0

    untested_row_2 = hyp_section.locator("#v2-claim-claim-untested-2")
    assert untested_row_2.get_by_role("button", name="Plan tests", exact=True).is_visible(), "Hypothesis with 0 planned tests must show Plan tests"

    # Clicking a Hypothesis opens full-page detail with hidden role tags/dropdowns, editable Related findings, and editable Planned tests.
    patch_claim_urls = []
    def on_patch_claim(req):
        if "/claims/claim-untested" in req.url and req.method == "PATCH":
            patch_claim_urls.append(req.url)
    page.on("request", on_patch_claim)

    untested_row.locator(".v2-claim-prose").click()
    hyp_detail = page.locator("section.v2-detail-page[aria-label='Evidence inspector']")
    hyp_detail.wait_for()
    assert hyp_detail.locator(".v2-detail-nav-counter").inner_text().strip() == "2 of 3"
    assert hyp_detail.get_by_role("button", name="Back", exact=True).is_visible()

    # Editable Related findings on Hypothesis detail: link claim-1 -> chip appears -> unlink claim-1 -> chip detaches.
    rel_bar = hyp_detail.locator(".v2-related-findings-bar")
    rel_bar.wait_for()
    rel_bar.get_by_label("Link finding").select_option("claim-1")
    rel_chip = rel_bar.locator(".v2-related-finding-chip")
    rel_chip.wait_for(timeout=10000)
    assert "TR9 increases WT fluorescence" in rel_chip.inner_text()
    rel_chip.locator(".v2-related-finding-unlink").click()
    rel_chip.wait_for(state="detached", timeout=10000)

    planned_block = hyp_detail.locator(".v2-planned-tests-block")
    planned_block.wait_for()
    assert "Planned tests (2)" in planned_block.inner_text()
    assert planned_block.locator("select").count() == 0, "Internal role dropdowns must be hidden from planned tests"
    assert "Control" not in planned_block.inner_text(), "Internal Control role tag must be hidden"
    assert "Primary" not in planned_block.inner_text(), "Internal Primary role tag must be hidden"
    assert "Stress check" not in planned_block.inner_text(), "Internal Stress check role tag must be hidden"
    assert planned_block.get_by_role("button", name="Run 2 tests").is_visible()
    planned_block.get_by_label("Add planned test").fill("Check fluorescence drift across plate columns")
    planned_block.get_by_role("button", name="Add test").click()
    planned_block.get_by_text("Check fluorescence drift across plate columns").wait_for(timeout=10000)
    assert planned_block.get_by_role("button", name="Run 3 tests").is_visible()
    planned_block.get_by_role("button", name="Remove planned test: Check fluorescence drift across plate columns").click()
    planned_block.get_by_text("Check fluorescence drift across plate columns").wait_for(state="detached", timeout=10000)
    assert planned_block.get_by_role("button", name="Run 2 tests").is_visible()
    assert len(patch_claim_urls) >= 4, f"Expected PATCH /claims/claim-untested for related findings and planned tests, saw {patch_claim_urls}"

    # Clicking <- Back from Hypothesis detail restores the originating Hypotheses tab!
    hyp_detail.get_by_role("button", name="Back", exact=True).click()
    hyp_detail.wait_for(state="detached")
    assert doc_tabs.get_by_role("tab", name="Hypotheses (3)").get_attribute("aria-selected") == "true", "Back must restore originating Hypotheses tab"
    page.locator("#v2-claim-claim-untested").wait_for()

    # Switch to Papers & data tab -> verify Web search off state, toggle Web ON, verify Refresh recommendations & Find data on Hypotheses.
    doc_tabs.get_by_role("tab", name="Papers & data (0)").click()
    rec_section = page.locator(".v2-recommendations-section")
    rec_section.wait_for()
    assert "Papers & data" in rec_section.inner_text()
    assert "Web search is off." in rec_section.inner_text()
    assert rec_section.get_by_role("button", name="Turn on").is_visible()
    assert page.get_by_role("button", name="Find papers & datasets online").count() == 0, "Vague standalone Find papers & datasets online button must be removed"

    composer_web_pill = page.locator(".v2-ask-bar .v2-web-pill")
    assert composer_web_pill.is_visible()
    assert composer_web_pill.inner_text().strip() == "Web: Off", f"Expected explicit Web: Off pill text: {composer_web_pill.inner_text()!r}"
    assert composer_web_pill.get_attribute("aria-pressed") == "false"
    composer_web_pill.click()
    page.wait_for_function("() => document.querySelector('.v2-ask-bar .v2-web-pill')?.getAttribute('aria-pressed') === 'true'", timeout=10000)
    assert composer_web_pill.inner_text().strip() == "Web: On", f"Expected explicit Web: On pill text after toggle: {composer_web_pill.inner_text()!r}"
    assert rec_section.get_by_role("button", name="Refresh recommendations").is_visible()

    doc_tabs.get_by_role("tab", name="Hypotheses (3)").click()
    assert page.locator("#v2-claim-claim-needs").get_by_role("button", name="Find data", exact=True).is_visible()

    # Return to Findings tab.
    doc_tabs.get_by_role("tab", name="Findings (2)").click()
    page.locator("#v2-claim-claim-1").wait_for()

    # 2f. Background & context (1) and Rejected & dismissed (2) are collapsed by default.
    bg_section = page.locator("details.v2-background-section")
    assert bg_section.is_visible()
    assert "Background & context (1)" in bg_section.inner_text()
    assert bg_section.get_attribute("open") is None, "Background & context must be collapsed by default"

    retired_section = page.locator("details[data-section='rejected-dismissed']")
    assert retired_section.is_visible()
    assert "Rejected & dismissed (2)" in retired_section.inner_text()
    assert retired_section.get_attribute("open") is None, "Rejected & dismissed must be collapsed by default"
    retired_section.locator("summary").click()
    dismissed_card = retired_section.locator("#v2-claim-claim-dismissed")
    dismissed_text = dismissed_card.inner_text()
    assert "Dismissed: Outside the scope." in dismissed_text, f"Expected custom dismissed reason: {dismissed_text!r}"
    assert "Rejected" not in dismissed_text, f"Dismissed claim must never be labeled Rejected: {dismissed_text!r}"
    retired_section.locator("summary").click()

    # 2g. Legacy add-claim compatibility renders with resolved live value (42.5) and Accept button.
    legacy_section = page.locator(".v2-legacy-proposals")
    assert legacy_section.is_visible()
    assert "42.5%" in legacy_section.inner_text(), "Legacy add-claim must resolve {{...}} live values"

    # Wait for inline SVG figure inside draft to finish loading, test full-screen Figure Lightbox, and capture 1280px light screenshot.
    page.wait_for_function(
        "() => Array.from(document.querySelectorAll('.v2-claim-figure img')).every((img) => img.complete && img.naturalWidth > 0)"
    )
    page.locator(".v2-workspace-main").evaluate("el => { el.scrollTop = 0; }")
    page.screenshot(path=os.path.join(screenshots_dir, "draft-light-1280.png"), full_page=False)

    # 2g-ii. Replace Suggested question refinement -> Revert question cleanly restores original question.
    suggestion_line.get_by_role("button", name="Replace", exact=True).click()
    suggestion_line.wait_for(state="detached", timeout=10000)
    page.locator(".v2-doc-question", has_text="driven by Site C").wait_for(timeout=10000)
    revert_btn = page.get_by_role("button", name="Revert question", exact=True)
    revert_btn.wait_for(timeout=10000)
    revert_btn.click()
    revert_btn.wait_for(state="detached", timeout=10000)
    page.locator(".v2-doc-question", has_text="+42.5%").wait_for(timeout=10000)

    # 2h. Clicking Finding 1's inline figure opens Lightbox at 1 / N with clean header, traps Tab focus, and restores focus on close.
    fig_trigger_btn = claim1.locator(".v2-claim-figure button").first
    fig_trigger_btn.focus()
    fig_trigger_btn.click()
    lightbox = page.get_by_role("dialog", name="Figure viewer")
    lightbox.wait_for()
    assert lightbox.get_by_role("button", name="100%").is_visible()
    assert lightbox.locator(".v2-lightbox-caption").count() == 0, "Long summary paragraph must not clutter lightbox header"
    counter_el = lightbox.locator(".v2-lightbox-counter")
    if counter_el.count() > 0:
        assert counter_el.inner_text().strip().startswith("1 / "), f"Expected first finding's figure to open at 1 / N, got {counter_el.inner_text()!r}"
    # Verify Tab / Shift+Tab stay trapped inside the lightbox dialog.
    for _ in range(6):
        page.keyboard.press("Tab")
        assert page.evaluate("() => document.querySelector('.v2-lightbox-backdrop')?.contains(document.activeElement) === true"), "Tab focus escaped Figure Lightbox"
    page.keyboard.press("Shift+Tab")
    assert page.evaluate("() => document.querySelector('.v2-lightbox-backdrop')?.contains(document.activeElement) === true"), "Shift+Tab focus escaped Figure Lightbox"
    page.wait_for_timeout(250)
    page.screenshot(path=os.path.join(screenshots_dir, "figure-lightbox-1280.png"), full_page=False)
    page.keyboard.press("Escape")
    lightbox.wait_for(state="detached")
    page.wait_for_function(
        "() => document.activeElement?.closest('#v2-claim-claim-1 .v2-claim-figure') !== null",
        timeout=5000,
    )

    # 3. Collapsible Sources drawer (Your files + Found online + Find papers + Add files + two-click Remove).
    page.get_by_role("button", name="Sources").click()
    sources_panel = page.locator(".v2-sources-panel")
    sources_panel.wait_for()
    sources_text = sources_panel.inner_text()
    assert "Your files" in sources_text
    assert "lab1_assay.csv" in sources_text
    assert "Found online" in sources_text
    assert "doi.org" in sources_text
    assert "42.5%" in sources_text, f"Expected resolved live value in fetched source reason: {sources_text!r}"
    assert "{{" not in sources_text, f"Raw {{ leaked into Sources panel: {sources_text!r}"
    assert sources_panel.get_by_role("button", name="Add from my files").is_visible()
    assert sources_panel.get_by_role("button", name="Search online").is_visible()
    # Two-click source removal guard: first click shows Confirm remove + Cancel without deleting.
    sources_panel.get_by_role("button", name="Remove lab1_assay.csv").click()
    assert sources_panel.get_by_role("button", name="Confirm remove lab1_assay.csv").is_visible()
    assert sources_panel.get_by_role("button", name="Cancel").is_visible()
    sources_panel.get_by_role("button", name="Cancel").click()
    assert sources_panel.get_by_role("button", name="Remove lab1_assay.csv").is_visible()
    assert "lab1_assay.csv" in sources_panel.inner_text()
    page.get_by_role("button", name="Close Sources panel").click()
    sources_panel.wait_for(state="detached")

    # 4. One-line status bar with What changed expandable summary (no giant BriefingBanner!).
    assert page.locator(".v2-briefing").count() == 0, "BriefingBanner must not exist"
    status_bar = page.locator(".v2-status-bar")
    assert status_bar.is_visible()
    status_text = status_bar.inner_text()
    assert "supported" in status_text.lower() or "TR9 raised fluorescence in Assay 1" in status_text, f"Unexpected status bar text: {status_text!r}"
    status_bar.get_by_role("button", name="What changed").click()
    page.locator(".v2-what-changed-groups").wait_for()
    assert "New → Observed" not in page.locator(".v2-what-changed-groups").inner_text()
    status_bar.get_by_role("button", name="What changed").click()

    # 5. Clean bottom steering bar (short placeholder, no Always toggle) + Top-bar Focus popover adds & deletes a rule.
    ask_bar = page.locator(".v2-ask-bar")
    assert ask_bar.get_by_placeholder("Ask a follow-up…").is_visible()
    assert ask_bar.get_by_role("button", name="Find literature").count() == 0, "No Ask/Literature tabs in bottom bar"
    assert ask_bar.get_by_role("button", name="Add manual finding").count() == 0, "No Add manual finding button"
    assert ask_bar.get_by_role("button", name="Always").count() == 0, "Always toggle must be removed from bottom bar"
    page.locator(".v2-topbar-btn", has_text="Focus").click()
    focus_dialog = page.get_by_role("dialog", name="Focus rules")
    focus_dialog.wait_for()
    focus_dialog.get_by_label("Add focus rule").fill("Ignore mouse replicates")
    focus_dialog.get_by_role("button", name="Add", exact=True).click()
    focus_dialog.locator(".v2-focus-rule-text", has_text="Ignore mouse replicates").wait_for(timeout=10000)
    focus_dialog.get_by_role("button", name="Remove focus: Ignore mouse replicates").click()
    focus_dialog.locator(".v2-focus-rule-text", has_text="Ignore mouse replicates").wait_for(state="detached", timeout=10000)
    focus_dialog.get_by_role("button", name="Close Focus rules").click()
    focus_dialog.wait_for(state="detached")

    # 6. Hover explainability window on Full Auto + Simplified Full Auto popover.
    full_auto_btn = page.get_by_role("button", name="Full Auto")
    full_auto_btn.hover()
    full_auto_tip = page.locator(".v2-autopilot-anchor .v2-hover-explain")
    full_auto_tip.wait_for(state="visible", timeout=5000)
    assert "Runs autonomously up to your time limit" in full_auto_tip.inner_text()
    full_auto_btn.click()
    full_auto_dialog = page.get_by_role("dialog", name="Full Auto")
    full_auto_dialog.wait_for()
    assert full_auto_dialog.get_by_role("button", name="Guided").count() == 0, "Guided toggle must be removed"
    assert full_auto_dialog.locator("details.v2-autopilot-advanced").count() == 0, "Advanced section must be removed"
    for preset in ["5 min", "15 min", "30 min", "60 min"]:
        assert full_auto_dialog.get_by_role("button", name=preset, exact=True).is_visible()
    assert full_auto_dialog.get_by_label("Allow web search").is_visible()
    assert full_auto_dialog.get_by_label("Allow web search").is_checked(), "Full Auto web search checkbox must stay synced with composer Web toggle"
    cross_provider_checkbox = full_auto_dialog.get_by_label("Cross-provider stress-test")
    assert cross_provider_checkbox.is_visible(), "Expected explicit Cross-provider stress-test opt-in checkbox"
    assert not cross_provider_checkbox.is_checked(), "Cross-provider stress-test must be unchecked by default"
    assert full_auto_dialog.get_by_role("button", name="Start Full Auto").is_visible()
    page.get_by_role("button", name="Close Full Auto menu").click()
    full_auto_dialog.wait_for(state="detached")

    # 7. Open claim-1 via keyboard (Enter) -> opens Full-Page Detail View with <- Back, 1 of 2 counter, and big flanking side arrows!
    claim1.focus()
    page.keyboard.press("Enter")
    detail_page = page.locator("section.v2-detail-page[aria-label='Evidence inspector']")
    detail_page.wait_for()
    assert page.locator(".v2-split-layout").count() == 0, "40/60 split layout must be deleted"
    assert page.locator("#v2-claim-claim-1").count() == 0, "Full-page detail view must not duplicate finding card"
    assert detail_page.get_by_role("button", name="Back", exact=True).is_visible()
    assert detail_page.get_by_role("button", name="Expand to full page").count() == 0
    assert detail_page.get_by_role("button", name="Return to split view").count() == 0
    assert detail_page.locator(".v2-detail-nav-counter").inner_text().strip() == "1 of 2"
    side_arrows = detail_page.locator(".v2-detail-side-arrow")
    assert side_arrows.count() == 2, "Expected left and right flanking side arrows at 1280px"
    assert side_arrows.nth(0).is_visible() and side_arrows.nth(0).is_disabled()
    assert side_arrows.nth(1).is_visible() and side_arrows.nth(1).is_enabled()
    assert "Your file" not in detail_page.inner_text(), "Redundant 'Your file' badge must be removed"
    assert "Key numbers" not in detail_page.inner_text(), "Raw snake_case Key numbers table must be tucked inside Code & provenance"
    assert detail_page.locator(".v2-detail-header .v2-row-actions").get_by_role("button", name="More actions").count() == 0
    assert detail_page.locator(".v2-detail-header .v2-row-actions").get_by_role("button", name="Stress-test").is_visible()
    assert detail_page.locator(".v2-detail-header .v2-row-actions").get_by_role("button", name="Edit").is_visible()
    assert detail_page.locator(".v2-detail-header .v2-row-actions").get_by_role("button", name="Dismiss").is_visible()
    assert detail_page.get_by_role("button", name="Add hypothesis").count() == 0, "Inline Add hypothesis must be removed from Finding detail"
    assert "No hypotheses linked to this finding yet." not in detail_page.inner_text(), "Empty hypotheses section must not render on Finding detail"
    assert detail_page.locator(".v2-detail-section--hypotheses").count() == 0, "Related hypotheses section renders only when active hypotheses link to this finding"
    first_check_header = detail_page.locator(".v2-detail-check-header").first.inner_text()
    assert "Supports" not in first_check_header, f"Redundant Supports dot must be hidden on supporting evidence card header: {first_check_header!r}"
    assert "Data check" not in first_check_header, f"Redundant Data check label must be hidden on primary data check header: {first_check_header!r}"
    repro = detail_page.locator("details.v2-repro-details").first
    assert repro.is_visible()
    assert repro.get_attribute("open") is None, "Code & provenance must be collapsed by default"
    assert "Focused on:" in page.locator(".v2-ask-context-chip").inner_text()
    # Navigate Next via big side arrow -> 2 of 2 (promoted Finding claim-2), then ArrowLeft -> 1 of 2, then close with <- Back.
    side_arrows.nth(1).click()
    assert detail_page.locator(".v2-detail-nav-counter").inner_text().strip() == "2 of 2"
    assert detail_page.locator(".v2-detail-header .v2-row-actions").get_by_role("button", name="Stress-test").is_visible(), "Promoted Finding with explainsClaimId must still show Stress-test"
    assert "2 tests · 1 independent" in detail_page.locator(".v2-detail-header").inner_text()
    assert "Tests (2)" in detail_page.locator(".v2-detail-section--evidence").inner_text()
    page.keyboard.press("ArrowLeft")
    assert detail_page.locator(".v2-detail-nav-counter").inner_text().strip() == "1 of 2"
    detail_page.get_by_role("button", name="Back", exact=True).click()
    detail_page.wait_for(state="detached")
    page.locator("#v2-claim-claim-1").wait_for()
    assert page.locator(".v2-ask-context-chip").count() == 0, "Closing detail view must clear the Focused on: chip"

    # 8. Click live-bound value 42.5 in claim-1 -> opens Full-Page Detail View with param editor live!
    claim1.locator("button.v2-live-val", has_text="42.5").first.click()
    detail_page.wait_for()
    scale_input = detail_page.locator("input[id$='-scale']").first
    scale_input.wait_for()
    page.screenshot(path=os.path.join(screenshots_dir, "draft-drawer-1280.png"), full_page=False)

    # 8b. Edit scale to 2 and Rerun; verify live value updates to 85.0 without reload.
    scale_input.fill("2")
    detail_page.get_by_role("button", name="Rerun", exact=True).first.click()
    detail_page.get_by_text("Rerun complete — updated live").wait_for(timeout=15000)
    page.wait_for_function(
        "() => document.querySelector('.v2-detail-statement')?.textContent?.includes('85.0') === true",
        timeout=15000,
    )
    detail_page.get_by_role("button", name="Back", exact=True).click()
    detail_page.wait_for(state="detached")
    page.wait_for_function(
        "() => document.querySelector('#v2-claim-claim-1')?.textContent?.includes('85.0') === true",
        timeout=15000,
    )
    # Accept legacy add-claim back on main page.
    page.locator(".v2-legacy-proposals").get_by_role("button", name="Accept").click()
    page.locator("#v2-claim-claim-3").wait_for(timeout=10000)

    # 9. Figures tab toggle (shown because figures.length > 0).
    page.get_by_role("button", name="Figures").click()
    page.locator(".v2-figures-view").wait_for()
    assert "claim-1" not in page.locator(".v2-figures-view").inner_text()
    page.wait_for_function(
        "() => { const imgs = Array.from(document.querySelectorAll('.v2-figures-view img')); return imgs.length > 0 && imgs.every((img) => img.complete && img.naturalWidth > 0); }",
        timeout=10000,
    )
    page.screenshot(path=os.path.join(screenshots_dir, "figures-1280.png"), full_page=False)
    page.get_by_role("button", name="Back", exact=True).click()
    page.locator("#v2-claim-claim-1").wait_for()

    # 10. Toggle dark theme and capture 1280x800 dark screenshots (both Findings and full-page detail view!).
    page.get_by_role("button", name="Switch to dark mode").click()
    page.wait_for_function("() => document.documentElement.dataset.theme === 'dark'")
    page.wait_for_timeout(350)
    page.screenshot(path=os.path.join(screenshots_dir, "draft-dark-1280.png"), full_page=False)
    page.locator("#v2-claim-claim-1 .v2-claim-prose").click()
    page.locator("section.v2-detail-page").wait_for()
    page.wait_for_timeout(250)
    page.screenshot(path=os.path.join(screenshots_dir, "draft-detail-dark-1280.png"), full_page=False)
    page.locator("section.v2-detail-page").get_by_role("button", name="Back", exact=True).click()
    page.locator("section.v2-detail-page").wait_for(state="detached")

    # 11. Resize to narrow 800x700 viewport (< 1060px), verify 3-tab bar, narrow detail arrows & zero horizontal overflow.
    page.set_viewport_size({"width": 800, "height": 700})
    page.wait_for_timeout(150)
    doc_tabs_narrow = page.locator(".v2-doc-tabs")
    assert doc_tabs_narrow.is_visible(), "Expected 3-tab bar below Answer at 800px"
    assert doc_tabs_narrow.get_by_role("tab", name="Findings (3)").is_visible()
    assert doc_tabs_narrow.get_by_role("tab", name="Hypotheses (3)").is_visible()
    assert doc_tabs_narrow.get_by_role("tab", name="Papers & data (0)").is_visible()
    doc_tabs_narrow.get_by_role("tab", name="Hypotheses (3)").click()
    assert page.locator("#v2-claim-claim-needs").is_visible()
    doc_tabs_narrow.get_by_role("tab", name="Papers & data (0)").click()
    assert page.locator(".v2-recommendations-section").is_visible()
    doc_tabs_narrow.get_by_role("tab", name="Findings (3)").click()
    assert page.locator("#v2-claim-claim-1").is_visible()
    overflow = page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")
    assert overflow <= 2, f"Unexpected horizontal overflow at 800px width: {overflow}px"
    page.screenshot(path=os.path.join(screenshots_dir, "draft-800.png"), full_page=False)

    # Verify narrow detail hides flanking side arrows and shows compact topbar arrows.
    page.locator("#v2-claim-claim-1 .v2-claim-prose").click()
    narrow_detail = page.locator("section.v2-detail-page")
    narrow_detail.wait_for()
    assert not narrow_detail.locator(".v2-detail-side-arrow").first.is_visible(), "Flanking side arrows must hide below 1060px"
    assert narrow_detail.locator(".v2-detail-nav-arrows").is_visible(), "Compact topbar arrows must appear below 1060px"
    narrow_detail.get_by_role("button", name="Back", exact=True).click()
    narrow_detail.wait_for(state="detached")

    browser.close()

assert len(page_errors) == 0, f"Uncaught page errors: {page_errors}"
assert len(console_errors) == 0, f"Console errors: {console_errors}"
print("UI_TEST_OK")
`;

const PLAYWRIGHT_MULTI_QUESTION_SCRIPT = `
import os, sys
from playwright.sync_api import sync_playwright

launch_url, screenshots_dir, project_title = sys.argv[1:4]
os.makedirs(screenshots_dir, exist_ok=True)

console_errors = []
page_errors = []

def assert_no_overflow(page, label):
    overflow = page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")
    assert overflow <= 2, f"Horizontal overflow in {label}: {overflow}px"

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1280, "height": 800})
    page.on("pageerror", lambda err: page_errors.append(str(err)))
    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)

    page.goto(launch_url, wait_until="networkidle")
    page.locator(".v2-project-row-main", has_text=project_title).click()
    page.locator("#v2-claim-claim-q1").wait_for()
    page.locator("#v2-claim-claim-shared").wait_for()

    # 1. With 1 Question: standard QUESTION kicker + quiet "+ Add question" button, NO Q1/Q2 tabs, NO "Also answers" clutter.
    assert page.locator(".v2-question-tabs").count() == 0, "Tabs must not appear when only 1 Question exists"
    assert page.locator(".v2-doc-question-kicker-row .v2-doc-kicker", has_text="Question").is_visible()
    assert page.get_by_role("button", name="+ Add question", exact=True).is_visible()
    assert page.locator(".v2-also-answers-link").count() == 0, "Zero cross-link clutter with 1 Question"

    # 2. new-question suggestion renders "Suggested next question:" with ONLY 2 buttons: Add & run and Dismiss.
    suggestion_line = page.locator(".v2-question-suggestion-line")
    suggestion_line.wait_for()
    assert "Suggested next question:" in suggestion_line.inner_text()
    assert "Does baseline fluorescence vary across sites?" in suggestion_line.inner_text()
    assert suggestion_line.locator(".v2-question-suggestion-actions button").count() == 2
    assert suggestion_line.get_by_role("button", name="Add & run", exact=True).is_visible()
    assert suggestion_line.get_by_role("button", name="Dismiss", exact=True).is_visible()
    assert suggestion_line.get_by_role("button", name="Replace").count() == 0
    assert suggestion_line.get_by_role("button", name="Apply").count() == 0

    # 3. Papers & data tab: directFetchable=false shows ONLY Open + Dismiss + manual hint; directFetchable=true shows single Add + Open + Dismiss (NO Add & analyze!).
    doc_tabs = page.locator(".v2-doc-tabs")
    doc_tabs.get_by_role("tab", name="Papers & data (2)").click()
    rec_rows = page.locator(".v2-recommendations-section .v2-rec-row")
    assert rec_rows.count() == 2
    repo_row = page.locator(".v2-recommendations-section .v2-rec-row", has_text="GEO Multi-Site Repository")
    assert repo_row.is_visible()
    assert repo_row.get_by_role("link", name="Open", exact=True).is_visible()
    assert repo_row.get_by_role("button", name="Dismiss", exact=True).is_visible()
    assert "Download and add via Sources above" in repo_row.inner_text()
    assert repo_row.get_by_role("button", name="Add", exact=True).count() == 0, "directFetchable=false must never show Add"
    assert repo_row.get_by_role("button", name="Add & analyze", exact=True).count() == 0, "Add & analyze must be removed everywhere"

    pdf_row = page.locator(".v2-recommendations-section .v2-rec-row", has_text="Direct TR9 Follow-Up PDF")
    assert pdf_row.is_visible()
    assert pdf_row.get_by_role("button", name="Add", exact=True).is_visible()
    assert pdf_row.get_by_role("button", name="Add & analyze", exact=True).count() == 0, "Add & analyze must be removed everywhere"
    assert pdf_row.get_by_role("link", name="Open", exact=True).is_visible()
    assert pdf_row.get_by_role("button", name="Dismiss", exact=True).is_visible()

    # Verify the same rules in Sources drawer!
    page.get_by_role("button", name="Sources").click()
    sources_panel = page.locator(".v2-sources-panel")
    sources_panel.wait_for()
    drawer_repo_row = sources_panel.locator(".v2-rec-row", has_text="GEO Multi-Site Repository")
    assert drawer_repo_row.is_visible()
    assert drawer_repo_row.get_by_role("link", name="Open", exact=True).is_visible()
    assert drawer_repo_row.get_by_role("button", name="Dismiss", exact=True).is_visible()
    assert drawer_repo_row.get_by_role("button", name="Add").count() == 0, "Sources drawer must hide Add for directFetchable=false"
    drawer_pdf_row = sources_panel.locator(".v2-rec-row", has_text="Direct TR9 Follow-Up PDF")
    assert drawer_pdf_row.get_by_role("button", name="Add", exact=True).is_visible()
    assert drawer_pdf_row.get_by_role("button", name="Add & analyze").count() == 0, "Sources drawer must remove Add & analyze"
    page.get_by_role("button", name="Close Sources panel").click()
    sources_panel.wait_for(state="detached")
    doc_tabs.get_by_role("tab", name="Findings (2)").click()

    # 4. Click "+ Add question" -> add Q2 -> kicker becomes compact Q1 · Q2 · All tabs, auto-selects Q2, filters Findings/Hypotheses, and shows clickable "Also answers Q1"!
    page.get_by_role("button", name="+ Add question", exact=True).click()
    add_q_form = page.locator(".v2-add-question-form")
    add_q_form.wait_for()
    add_q_form.get_by_placeholder("Enter a new research question…").fill("Does TR9 depend on Site C alone?")
    add_q_form.get_by_role("button", name="Add", exact=True).click()
    add_q_form.wait_for(state="detached", timeout=10000)

    q_tabs = page.locator(".v2-question-tabs")
    q_tabs.wait_for(timeout=10000)
    q1_tab = q_tabs.get_by_role("tab", name="Q1", exact=True)
    q2_tab = q_tabs.get_by_role("tab", name="Q2", exact=True)
    all_tab = q_tabs.get_by_role("tab", name="All", exact=True)
    assert q1_tab.is_visible()
    assert q2_tab.is_visible()
    assert all_tab.is_visible()
    assert q2_tab.get_attribute("aria-selected") == "true"
    assert q1_tab.get_attribute("aria-controls") == "v2-question-panel-q-1"
    assert all_tab.get_attribute("aria-controls") == "v2-question-panel-all"
    # Verify keyboard ArrowRight / Home / ArrowLeft navigation on question tabs.
    q2_tab.focus()
    page.keyboard.press("ArrowRight")
    assert all_tab.get_attribute("aria-selected") == "true"
    assert page.evaluate("() => document.activeElement?.id === 'v2-question-tab-all'") is True
    page.keyboard.press("Home")
    assert q1_tab.get_attribute("aria-selected") == "true"
    page.keyboard.press("ArrowRight")
    assert q2_tab.get_attribute("aria-selected") == "true"
    assert "Does TR9 depend on Site C alone?" in page.locator(".v2-doc-question").inner_text()

    # On Q2: claim-shared is visible, claim-q1 and claim-hyp-q1 are filtered out!
    assert page.locator("#v2-claim-claim-shared").is_visible()
    assert page.locator("#v2-claim-claim-q1").count() == 0, "Q1-only finding must be filtered out on Q2"
    assert doc_tabs.get_by_role("tab", name="Hypotheses (0)").is_visible(), "Q1-only hypothesis must be filtered out on Q2"

    # Cross-linked Finding on Q2 renders clickable "Also answers Q1"!
    also_q1_btn = page.locator("#v2-claim-claim-shared").get_by_role("button", name="Also answers Q1", exact=True)
    assert also_q1_btn.is_visible()
    assert_no_overflow(page, "multi-q-q2-1280")
    page.screenshot(path=os.path.join(screenshots_dir, "multi-question-1280.png"), full_page=False)

    # Clicking "Also answers Q1" switches straight to Q1!
    also_q1_btn.click()
    assert q_tabs.get_by_role("tab", name="Q1", exact=True).get_attribute("aria-selected") == "true"
    page.locator("#v2-claim-claim-q1").wait_for()
    assert page.locator("#v2-claim-claim-q1 .v2-also-answers-link").count() == 0, "Single-question Finding must show zero Also answers clutter"
    assert page.locator("#v2-claim-claim-shared").get_by_role("button", name="Also answers Q2", exact=True).is_visible()
    doc_tabs.get_by_role("tab", name="Hypotheses (1)").click()
    assert page.locator("#v2-claim-claim-hyp-q1").is_visible()
    doc_tabs.get_by_role("tab", name="Findings (2)").click()

    # Clicking "All" shows all Questions stacked and all Findings + Hypotheses.
    q_tabs.get_by_role("tab", name="All", exact=True).click()
    assert q_tabs.get_by_role("tab", name="All", exact=True).get_attribute("aria-selected") == "true"
    assert page.locator(".v2-all-questions-list .v2-all-question-item").count() == 2
    assert page.locator("#v2-claim-claim-q1").is_visible()
    assert page.locator("#v2-claim-claim-shared").is_visible()
    doc_tabs.get_by_role("tab", name="Hypotheses (1)").click()
    assert page.locator("#v2-claim-claim-hyp-q1").is_visible()
    doc_tabs.get_by_role("tab", name="Findings (2)").click()
    assert_no_overflow(page, "multi-q-all-1280")

    # Click "Add & run" on the new-question suggestion -> adds Q3 and switches to Q3!
    suggestion_line.get_by_role("button", name="Add & run", exact=True).click()
    suggestion_line.wait_for(state="detached", timeout=10000)
    q_tabs.get_by_role("tab", name="Q3", exact=True).wait_for(timeout=10000)
    assert q_tabs.get_by_role("tab", name="Q3", exact=True).get_attribute("aria-selected") == "true"
    assert "Does baseline fluorescence vary across sites?" in page.locator(".v2-doc-question").inner_text()

    # Check 800px narrow viewport -> zero horizontal overflow!
    page.set_viewport_size({"width": 800, "height": 700})
    page.wait_for_timeout(150)
    assert_no_overflow(page, "multi-q-800")
    page.screenshot(path=os.path.join(screenshots_dir, "multi-question-800.png"), full_page=False)

    browser.close()

assert len(page_errors) == 0, f"Uncaught page errors: {page_errors}"
assert len(console_errors) == 0, f"Console errors: {console_errors}"
print("MULTI_Q_UI_TEST_OK")
`;

function makeUnitEvaluatedClaim(
  overrides: Omit<Partial<EvaluatedClaim>, "claim"> & { claim?: Partial<Claim> },
): EvaluatedClaim {
  const { claim: claimOverrides, ...rest } = overrides;
  const now = "2026-12-19T00:00:00Z";
  const claim: Claim = {
    id: "clm-test",
    text: "Test finding.",
    evidence: [],
    authoredBy: { actor: "agent", agentProgram: "Claude" },
    createdAt: now,
    updatedAt: now,
    ...(claimOverrides ?? {}),
  };
  return {
    claim,
    renderedText: claim.text,
    bindings: [],
    brokenValueRefs: [],
    primaryStatus: "untested",
    predicates: { S: false, K: 0, D: false, F: false, T: false, R: false },
    controlPassed: null,
    hasUnknownIndependence: false,
    isCompeting: false,
    supportingCheckIds: [],
    contradictingCheckIds: [],
    breakItSummaries: [],
    staleReasons: [],
    pairwiseRelations: [],
    ...rest,
  };
}

describe("Deep Dive v1.3.1 plain-outcome, robustness-strip & live-value helpers", () => {
  test("formatPlainOutcomeLabel maps all v1.3.1 outcomes cleanly", () => {
    const heldObserved = makeUnitEvaluatedClaim({ primaryStatus: "observed" });
    assert.equal(formatPlainOutcomeLabel(heldObserved), "Supported");
    assert.equal(resolvePlainOutcomeTone(heldObserved), "held");

    const heldReplicated = makeUnitEvaluatedClaim({ primaryStatus: "replicated" });
    assert.equal(formatPlainOutcomeLabel(heldReplicated), "Replicated");

    const fragile = makeUnitEvaluatedClaim({ primaryStatus: "fragile" });
    assert.equal(formatPlainOutcomeLabel(fragile), "Fragile");
    assert.equal(resolvePlainOutcomeTone(fragile), "fragile");

    const ruledOut = makeUnitEvaluatedClaim({ primaryStatus: "contradicted" });
    assert.equal(formatPlainOutcomeLabel(ruledOut), "Rejected");
    assert.equal(resolvePlainOutcomeTone(ruledOut), "ruled-out");

    const retired = makeUnitEvaluatedClaim({
      primaryStatus: "observed",
      claim: { retiredAt: "2026-12-19T00:00:00Z" },
    });
    assert.equal(formatPlainOutcomeLabel(retired), "Rejected");

    const needsData = makeUnitEvaluatedClaim({
      primaryStatus: "untested",
      claim: { needsData: "24h time-course assay" },
    });
    assert.equal(formatPlainOutcomeLabel(needsData), "Needs data");
    assert.equal(resolvePlainOutcomeTone(needsData), "needs-data");

    const disagree = makeUnitEvaluatedClaim({
      primaryStatus: "untested",
      hasPassageDisagreement: true,
    });
    assert.equal(formatPlainOutcomeLabel(disagree), "Papers disagree");
    assert.equal(resolvePlainOutcomeTone(disagree), "papers-disagree");

    const reported = makeUnitEvaluatedClaim({
      primaryStatus: "untested",
      supportingPassageCheckIds: ["chk-p1"],
    });
    assert.equal(formatPlainOutcomeLabel(reported), "Reported");
    assert.equal(resolvePlainOutcomeTone(reported), "reported");

    const passageCheck: Check = {
      id: "chk-p1",
      kind: "passage",
      title: "miRBind2 parameter count",
      role: "primary",
      verdict: "supports",
      summary: "Paper reports 147,241 trainable parameters.",
      declaredInputs: ["mirbind2.pdf"],
      dataUnit: { unitIds: [], inputHashes: [], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      passage: {
        sourceFile: "mirbind2.pdf",
        sourceHash: "sha256:test-mirbind2",
        page: 6,
        quote: "miRBind2 uses 147,241 trainable parameters.",
      },
      authoredBy: { actor: "agent", agentProgram: "Claude" },
      createdAt: "2026-12-20T00:00:00Z",
    };
    const reportedWithNeedsData = makeUnitEvaluatedClaim({
      primaryStatus: "untested",
      claim: {
        needsData: "Wall-clock training time and FLOPs",
        evidence: [{ checkId: "chk-p1", role: "primary" }],
      },
    });
    assert.equal(resolvePlainOutcomeTone(reportedWithNeedsData, { "chk-p1": passageCheck }), "reported");
    assert.equal(formatPlainOutcomeLabel(reportedWithNeedsData, { "chk-p1": passageCheck }), "Reported");
    assert.equal(formatEvidenceSourceLabel(reportedWithNeedsData, { "chk-p1": passageCheck }), "1 paper");
    assert.ok(
      !formatClaimWhySentence(reportedWithNeedsData, { "chk-p1": passageCheck }).includes("Cannot be decided"),
    );

    assert.equal(
      sanitizeProgressMessage("Writing work/v2-runs/direction-ffacd0ed/proposal.json", "direction"),
      "Preparing direction options…",
    );
    assert.equal(
      sanitizeProgressMessage("Running: pdftotext -f 3 -l 3 sources/mirbind2.pdf - | sed -n '1,35p'", "orchestrate"),
      "Reading mirbind2.pdf…",
    );
    assert.equal(
      sanitizeProgressMessage(
        'Running: mkdir -p "/Users/nucleotaid/Library/Application Support/deep-dive/antigravity"',
        "orchestrate",
      ),
      "Preparing workspace…",
    );
    assert.equal(
      sanitizeProgressMessage("Running: python3 -c 'import pathlib, re'", "orchestrate"),
      "Running Python analysis…",
    );

    const notTested = makeUnitEvaluatedClaim({ primaryStatus: "untested" });
    assert.equal(formatPlainOutcomeLabel(notTested), "Untested");
    assert.equal(resolvePlainOutcomeTone(notTested), "not-tested");
  });

  test("formatRobustnessSummary summarizes pass/fail break-it counts cleanly", () => {
    const emptyUnit = {
      unitIds: [],
      inputHashes: [],
      derivedFromHashes: [],
      cohortIds: [],
      rowFingerprintCounts: {},
    };
    const checks: Record<string, Check> = {
      "chk-b1": {
        id: "chk-b1",
        kind: "data",
        title: "Permutation test",
        role: "break-it",
        verdict: "supports",
        summary: "Permutation p=0.002",
        dataUnit: emptyUnit,
        declaredInputs: [],
        authoredBy: { actor: "agent" },
        createdAt: "2026-12-19T00:00:00Z",
      },
      "chk-b2": {
        id: "chk-b2",
        kind: "data",
        title: "Leave-one-site-out",
        role: "break-it",
        verdict: "fragile",
        summary: "Flips when site 2615 is left out.",
        dataUnit: emptyUnit,
        declaredInputs: [],
        authoredBy: { actor: "agent" },
        createdAt: "2026-12-19T00:00:00Z",
      },
    };

    const passingClaim = makeUnitEvaluatedClaim({
      claim: { evidence: [{ checkId: "chk-b1", role: "break-it" }] },
    });
    const okSummary = formatRobustnessSummary(passingClaim, checks);
    assert.ok(okSummary !== undefined);
    assert.equal(okSummary.passed, 1);
    assert.equal(okSummary.total, 1);
    assert.equal(okSummary.tone, "ok");
    assert.equal(okSummary.label, "Robustness: 1/1 check passed");

    const mixedClaim = makeUnitEvaluatedClaim({
      claim: {
        evidence: [
          { checkId: "chk-b1", role: "break-it" },
          { checkId: "chk-b2", role: "break-it" },
        ],
      },
    });
    const warnSummary = formatRobustnessSummary(mixedClaim, checks);
    assert.ok(warnSummary !== undefined);
    assert.equal(warnSummary.passed, 1);
    assert.equal(warnSummary.total, 2);
    assert.equal(warnSummary.tone, "warn");
    assert.match(warnSummary.label, /^Robustness: 1\/2 passed — Flips when site 2615 is left out$/);
  });

  test("resolveTextWithLiveValues resolves valid placeholders and never leaks raw {{...}}", () => {
    const checks: Record<string, Check> = {
      "chk-1": {
        id: "chk-1",
        kind: "data",
        title: "Assay",
        role: "primary",
        verdict: "supports",
        summary: "ok",
        dataUnit: {
          unitIds: [],
          inputHashes: [],
          derivedFromHashes: [],
          cohortIds: [],
          rowFingerprintCounts: {},
        },
        declaredInputs: [],
        result: {
          verdict: "supports",
          summary: "ok",
          metrics: { rise_pct: 42.55 },
          table: {
            keyColumn: "arm",
            columns: ["arm", "mean"],
            rows: [{ arm: "treated", mean: 142.5 }],
          },
        },
        authoredBy: { actor: "agent" },
        createdAt: "2026-12-19T00:00:00Z",
      },
    };

    const resolved = resolveTextWithLiveValues(
      "Rise was {{chk-1:rise_pct:.1f}}% (signed {{chk-1:rise_pct:+.2f}}, count {{chk-1:table[treated].mean:,.0f}}, mean {{chk-1:table[treated].mean:.1f}}, missing {{chk-missing:x}}).",
      checks,
    );
    assert.equal(resolved, "Rise was 42.6% (signed +42.55, count 143, mean 142.5, missing [value unavailable]).");
    assert.equal(resolved.includes("{{"), false);

    // Stale check via checkFreshness renders [needs rerun] rather than stale metric.
    const staleResolved = resolveTextWithLiveValues(
      "Rise was {{chk-1:rise_pct:.1f}}%.",
      checks,
      { "chk-1": { checkId: "chk-1", isStale: true, reasons: ["input modified"] } },
    );
    assert.equal(staleResolved, "Rise was [needs rerun]%.");
  });

  test("R2-B3 unit regressions: getEffectiveNeedsData respects needsDataClearedCheckIds and classifyRetiredKind separates dismissed custom reasons", () => {
    const emptyUnit = {
      unitIds: [],
      inputHashes: [],
      derivedFromHashes: [],
      cohortIds: [],
      rowFingerprintCounts: {},
    };
    const checks: Record<string, Check> = {
      "chk-old": {
        id: "chk-old",
        kind: "data",
        title: "Old check",
        role: "primary",
        verdict: "inconclusive",
        summary: "Old gap",
        dataUnit: emptyUnit,
        declaredInputs: [],
        result: { verdict: "inconclusive", summary: "Old gap", metrics: {}, needsData: "Historical gap" },
        authoredBy: { actor: "agent" },
        createdAt: "2026-12-19T00:00:00Z",
      },
      "chk-new": {
        id: "chk-new",
        kind: "data",
        title: "New check",
        role: "replication",
        verdict: "inconclusive",
        summary: "New gap",
        dataUnit: emptyUnit,
        declaredInputs: [],
        result: { verdict: "inconclusive", summary: "New gap", metrics: {}, needsData: "Fresh replicate needed" },
        authoredBy: { actor: "agent" },
        createdAt: "2026-12-19T00:00:00Z",
      },
    };

    const clearedOnly = makeUnitEvaluatedClaim({
      claim: {
        evidence: [{ checkId: "chk-old", role: "primary" }],
        needsDataClearedCheckIds: ["chk-old"],
      },
    });
    assert.equal(getEffectiveNeedsData(clearedOnly, checks), undefined);

    const clearedPlusNew = makeUnitEvaluatedClaim({
      claim: {
        evidence: [
          { checkId: "chk-old", role: "primary" },
          { checkId: "chk-new", role: "replication" },
        ],
        needsDataClearedCheckIds: ["chk-old"],
      },
    });
    assert.equal(getEffectiveNeedsData(clearedPlusNew, checks), "Fresh replicate needed");

    const customDismissed = makeUnitEvaluatedClaim({
      primaryStatus: "observed",
      claim: {
        retiredAt: "2026-12-19T00:00:00Z",
        retiredKind: "dismissed",
        retiredReason: "Outside the scope",
      },
    });
    assert.equal(classifyRetiredKind(customDismissed.claim, customDismissed.predicates), "dismissed");
    assert.equal(formatPlainOutcomeLabel(customDismissed, checks), "Dismissed");
    assert.equal(resolvePlainOutcomeTone(customDismissed, checks), "retired");
    assert.equal(formatClaimWhySentence(customDismissed, checks), "Dismissed: Outside the scope.");
  });

  test("F4 Astra M15 part 2: opposite-direction & stale break-it checks, cross-paper disagreement, and administrative retirement", () => {
    const emptyUnit = {
      unitIds: [],
      inputHashes: [],
      derivedFromHashes: [],
      cohortIds: [],
      rowFingerprintCounts: {},
    };
    const checks: Record<string, Check> = {
      "chk-break-opp": {
        id: "chk-break-opp",
        kind: "data",
        title: "Opposite break-it",
        role: "break-it",
        verdict: "supports",
        summary: "Supports alternative mechanism.",
        dataUnit: emptyUnit,
        declaredInputs: [],
        authoredBy: { actor: "agent" },
        createdAt: "2026-12-19T00:00:00Z",
      },
      "chk-break-stale": {
        id: "chk-break-stale",
        kind: "data",
        title: "Stale break-it",
        role: "break-it",
        verdict: "supports",
        summary: "Older run passed.",
        dataUnit: emptyUnit,
        declaredInputs: [],
        authoredBy: { actor: "agent" },
        createdAt: "2026-12-19T00:00:00Z",
      },
      "chk-paper-sup": {
        id: "chk-paper-sup",
        kind: "passage",
        title: "Paper A",
        role: "primary",
        verdict: "supports",
        summary: "Paper A reports effect.",
        dataUnit: emptyUnit,
        declaredInputs: ["paperA.pdf"],
        authoredBy: { actor: "agent" },
        createdAt: "2026-12-19T00:00:00Z",
      },
      "chk-paper-con": {
        id: "chk-paper-con",
        kind: "passage",
        title: "Paper B",
        role: "primary",
        verdict: "contradicts",
        summary: "Paper B reports null effect.",
        dataUnit: emptyUnit,
        declaredInputs: ["paperB.pdf"],
        authoredBy: { actor: "agent" },
        createdAt: "2026-12-19T00:00:00Z",
      },
      "chk-data-con": {
        id: "chk-data-con",
        kind: "data",
        title: "Primary assay",
        role: "primary",
        verdict: "contradicts",
        summary: "Raw data shows no effect.",
        dataUnit: emptyUnit,
        declaredInputs: ["assay.csv"],
        authoredBy: { actor: "agent" },
        createdAt: "2026-12-19T00:00:00Z",
      },
    };

    // 1. Opposite-direction break-it check with verdict="supports" is an effective CONTRADICTION (0/1 passed, danger).
    const oppBreakClaim = makeUnitEvaluatedClaim({
      primaryStatus: "contradicted",
      predicates: { S: false, K: 0, D: true, F: false, T: false, R: false },
      contradictingCheckIds: ["chk-break-opp"],
      claim: {
        evidence: [{ checkId: "chk-break-opp", role: "break-it", direction: "opposite" }],
      },
    });
    const oppSummary = formatRobustnessSummary(oppBreakClaim, checks);
    assert.ok(oppSummary !== undefined);
    assert.equal(oppSummary.passed, 0);
    assert.equal(oppSummary.total, 1);
    assert.equal(oppSummary.tone, "danger");
    assert.equal(oppSummary.label.includes("1/1 check passed"), false);

    // 2. Stale break-it check (via checkFreshness) does NOT count as passed.
    const staleBreakClaim = makeUnitEvaluatedClaim({
      primaryStatus: "observed",
      claim: {
        evidence: [{ checkId: "chk-break-stale", role: "break-it" }],
      },
    });
    const staleSummary = formatRobustnessSummary(staleBreakClaim, checks, {
      "chk-break-stale": { checkId: "chk-break-stale", isStale: true, reasons: ["script changed"] },
    });
    assert.ok(staleSummary !== undefined);
    assert.equal(staleSummary.passed, 0);
    assert.equal(staleSummary.total, 1);
    assert.equal(staleSummary.tone, "warn");
    assert.match(staleSummary.label, /Needs rerun/);

    // 3. Contradicted finding NEVER displays "Robustness: 1/1 check passed" even if a separate break-it passed.
    const contradictedWithPassingBreak = makeUnitEvaluatedClaim({
      primaryStatus: "contradicted",
      predicates: { S: false, K: 0, D: true, F: false, T: false, R: true },
      contradictingCheckIds: ["chk-data-con"],
      claim: {
        evidence: [
          { checkId: "chk-data-con", role: "primary" },
          { checkId: "chk-break-stale", role: "break-it" },
        ],
      },
    });
    assert.equal(formatRobustnessSummary(contradictedWithPassingBreak, checks), undefined);

    // 4. Conflicting papers (no overriding primary/replication data check) display "Papers disagree", NOT "Ruled out".
    const conflictingPapers = makeUnitEvaluatedClaim({
      primaryStatus: "contradicted",
      predicates: { S: true, K: 1, D: true, F: false, T: false, R: false },
      hasPassageDisagreement: true,
      supportingCheckIds: ["chk-paper-sup"],
      contradictingCheckIds: ["chk-paper-con"],
      supportingPassageCheckIds: ["chk-paper-sup"],
      contradictingPassageCheckIds: ["chk-paper-con"],
      claim: {
        evidence: [
          { checkId: "chk-paper-sup", role: "primary" },
          { checkId: "chk-paper-con", role: "primary" },
        ],
      },
    });
    assert.equal(formatPlainOutcomeLabel(conflictingPapers, checks), "Papers disagree");
    assert.equal(resolvePlainOutcomeTone(conflictingPapers, checks), "papers-disagree");

    // 5. Conflicting papers WITH an overriding primary data contradiction display "Ruled out".
    const papersPlusDataCon = makeUnitEvaluatedClaim({
      ...conflictingPapers,
      contradictingCheckIds: ["chk-paper-con", "chk-data-con"],
      claim: {
        ...conflictingPapers.claim,
        evidence: [
          ...conflictingPapers.claim.evidence,
          { checkId: "chk-data-con", role: "primary" },
        ],
      },
    });
    assert.equal(formatPlainOutcomeLabel(papersPlusDataCon, checks), "Rejected");
    assert.equal(resolvePlainOutcomeTone(papersPlusDataCon, checks), "ruled-out");

    // 6. Administrative retirement vs scientific refutation.
    const sourceRemovedClaim = makeUnitEvaluatedClaim({
      primaryStatus: "observed",
      predicates: { S: true, K: 1, D: false, F: false, T: false, R: false },
      claim: {
        retiredAt: "2026-12-19T00:00:00Z",
        retiredReason: "Source removed: assay.csv",
      },
    });
    assert.equal(formatPlainOutcomeLabel(sourceRemovedClaim, checks), "Source removed");
    assert.equal(resolvePlainOutcomeTone(sourceRemovedClaim, checks), "retired");

    const dismissedClaim = makeUnitEvaluatedClaim({
      primaryStatus: "untested",
      claim: {
        retiredAt: "2026-12-19T00:00:00Z",
        retiredReason: "Dismissed by scientist",
      },
    });
    assert.equal(formatPlainOutcomeLabel(dismissedClaim, checks), "Dismissed");
    assert.equal(resolvePlainOutcomeTone(dismissedClaim, checks), "retired");

    // Scientific contradiction (D=true) still reports "Ruled out" even if retiredReason starts with "Dismissed".
    const refutedClaim = makeUnitEvaluatedClaim({
      primaryStatus: "contradicted",
      predicates: { S: false, K: 0, D: true, F: false, T: false, R: false },
      claim: {
        retiredAt: "2026-12-19T00:00:00Z",
        retiredReason: "Dismissed after negative control failed",
      },
    });
    assert.equal(formatPlainOutcomeLabel(refutedClaim, checks), "Rejected");
    assert.equal(resolvePlainOutcomeTone(refutedClaim, checks), "ruled-out");
  });

  test("F4 Astra M20 & M19: formatClaimProsePlain handles stale/missing cleanly and addV2Sources preserves deduplicated server filenames", async () => {
    const emptyUnit = {
      unitIds: [],
      inputHashes: [],
      derivedFromHashes: [],
      cohortIds: [],
      rowFingerprintCounts: {},
    };
    const checks: Record<string, Check> = {
      "chk-ok": {
        id: "chk-ok",
        kind: "data",
        title: "OK",
        role: "primary",
        verdict: "supports",
        summary: "ok",
        dataUnit: emptyUnit,
        declaredInputs: [],
        result: { verdict: "supports", summary: "ok", metrics: { pct: 12.34 } },
        authoredBy: { actor: "agent" },
        createdAt: "2026-12-19T00:00:00Z",
      },
      "chk-stale": {
        id: "chk-stale",
        kind: "data",
        title: "Stale",
        role: "primary",
        verdict: "stale",
        summary: "stale",
        dataUnit: emptyUnit,
        declaredInputs: [],
        result: { verdict: "supports", summary: "old", metrics: { pct: 9.9 } },
        authoredBy: { actor: "agent" },
        createdAt: "2026-12-19T00:00:00Z",
      },
    };
    const claim = makeUnitEvaluatedClaim({
      claim: {
        text: "Candidate hypothesis: OK={{chk-ok:pct:.1f}}%, stale={{chk-stale:pct:.1f}}%, miss={{chk-none:x}}.",
      },
      renderedText:
        "Candidate hypothesis: OK=12.3%, stale=[STALE: {{chk-stale:pct:.1f}}]%, miss=[MISSING: {{chk-none:x}}].",
      brokenValueRefs: ["{{chk-stale:pct:.1f}}", "{{chk-none:x}}"],
    });
    const plain = formatClaimProsePlain(claim, checks);
    assert.equal(plain, "OK=12.3%, stale=[needs rerun]%, miss=[value unavailable].");
    assert.equal(plain.includes("{{"), false);
    assert.equal(plain.includes("[MISSING:"), false);

    // Astra M19: addV2Sources reads addedFiles from flat { ...state, addedFiles } response and strips addedFiles from state.
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            revision: 7,
            sources: [],
            figures: [],
            activeRuns: [],
            autopilot: { isRunning: false, mode: "full-auto" },
            evaluated: { project: { id: "p1" }, claims: [], checkFreshness: {}, pendingChanges: [], evaluatedAt: "" },
            addedFiles: ["assay-2.tsv"],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )) as typeof fetch;

      const flatRes = await addV2Sources("p1", ["/tmp/assay.tsv"]);
      assert.deepEqual(flatRes.addedFiles, ["assay-2.tsv"]);
      assert.equal("addedFiles" in flatRes.state, false);
      assert.equal(flatRes.state.revision, 7);

      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            state: {
              revision: 8,
              sources: [],
              figures: [],
              activeRuns: [],
              autopilot: { isRunning: false, mode: "full-auto" },
              evaluated: { project: { id: "p1" }, claims: [], checkFreshness: {}, pendingChanges: [], evaluatedAt: "" },
            },
            addedFiles: ["assay-3.tsv"],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )) as typeof fetch;

      const wrappedRes = await addV2Sources("p1", ["/tmp/assay.tsv"]);
      assert.deepEqual(wrappedRes.addedFiles, ["assay-3.tsv"]);
      assert.equal(wrappedRes.state.revision, 8);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("Deep Dive v1.3.1 Workspace UI (headless Chromium)", () => {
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

  test("renders simplified v1.3.1 workspace, blank-question picker, Answer, Findings, Robustness, Competing hypotheses, Sources drawer, Full Auto, and EvidenceDrawer across 1280px & 800px light/dark views", async (t: TestContext) => {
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

    const now = new Date().toISOString();

    // Seed a blank-question project with source overview + 3 clickable suggested questions.
    const blankProjectId = "blank-question-study";
    const blankProjectTitle = "TR9 Exploratory Files";
    const blankProjectDir = path.join(boardsFolder, blankProjectId);
    await createProjectFolder(blankProjectDir, {
      id: blankProjectId,
      title: blankProjectTitle,
      question: "",
      scopeNotes: "",
      createdAt: now,
      updatedAt: now,
    });
    await writeFile(path.join(blankProjectDir, "sources", "lab1_assay.csv"), LAB1_ASSAY_CSV, "utf8");
    const blankLab1Unit = await extractCsvDataUnit(path.join(blankProjectDir, "sources", "lab1_assay.csv"), {
      unitColumn: "sample_id",
      unitKind: "global",
      cohortIds: ["blank-lab1"],
    });
    const blankFreshCheck: Check = {
      id: "chk-blank-ok",
      kind: "data",
      title: "Blank preview",
      role: "primary",
      verdict: "inconclusive",
      summary: "Pending execution",
      dataUnit: blankLab1Unit,
      declaredInputs: ["lab1_assay.csv"],
      scriptPath: "checks/chk-blank-ok/script.py",
      paramsPath: "checks/chk-blank-ok/params.json",
      outDir: "checks/chk-blank-ok/out",
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    await writeCheckFiles(blankProjectDir, blankFreshCheck, {
      script: WT_RISE_SCRIPT,
      params: { input_file: "lab1_assay.csv", scale: 1.0, min_rise_pct: 10.0 },
    });
    const blankStaleCheck: Check = {
      id: "chk-blank-stale",
      kind: "data",
      title: "Stale preview",
      role: "primary",
      verdict: "supports",
      summary: "Outdated preview",
      dataUnit: blankLab1Unit,
      declaredInputs: ["lab1_assay.csv"],
      scriptPath: "checks/chk-blank-stale/script.py",
      paramsPath: "checks/chk-blank-stale/params.json",
      outDir: "checks/chk-blank-stale/out",
      result: { verdict: "supports", summary: "Outdated preview", metrics: { stale_val: 99.9 } },
      lastRun: {
        command: "python3",
        args: ["script.py"],
        pythonVersion: "3.12",
        scriptHash: "stale-hash-mismatch",
        paramsHash: "stale-params-mismatch",
        inputHashes: { "lab1_assay.csv": "stale-input-hash" },
        resultHash: "stale-result-mismatch",
        exitCode: 0,
        durationMs: 5,
        ranAt: now,
      },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    let blankProject = await readProject(blankProjectDir);
    blankProject = {
      ...blankProject,
      checks: {
        "chk-blank-ok": blankFreshCheck,
        "chk-blank-stale": blankStaleCheck,
      },
      overviewSummary:
        "Two assay tables measuring TR9 fluorescence and multi-site viability (prior check: {{chk-blank-stale:stale_val:.1f}}%).\n- Data: lab1_assay.csv compares vehicle vs treated fluorescence across 6 samples.\n- Angles: Multi-site replication tests whether effects hold across sites.",
      suggestedQuestions: [
        "Does TR9 consistently elevate fluorescence by {{chk-blank-ok:wt_rise_pct:+.1f}}% across sites?",
        "Is the pooled viability effect driven by a single outlier site?",
        "Which covariates explain site-level baseline differences?",
      ],
    };
    await writeProject(blankProjectDir, blankProject);
    await runSandboxedDataCheck(blankProjectDir, "chk-blank-ok", { sandboxMode: "os" });

    // Seed the main investigation project.
    const projectId = "tr9-viability";
    const projectTitleSearch = "TR9 Fluorescence Study";
    const projectTitle = "TR9 Fluorescence Study (n={{chk-wt-rise:n_samples:,.0f}})";
    const projectDir = path.join(boardsFolder, projectId);

    await createProjectFolder(projectDir, {
      id: projectId,
      title: projectTitle,
      question:
        "Does TR9 drive a genuine {{chk-wt-rise:wt_rise_pct:+.1f}}% post-stress fluorescence rise across independent assays?",
      scopeNotes: "",
      createdAt: now,
      updatedAt: now,
    });

    await writeFile(path.join(projectDir, "sources", "lab1_assay.csv"), LAB1_ASSAY_CSV, "utf8");
    await writeFile(path.join(projectDir, "sources", "lab2_sites.csv"), LAB2_SITES_CSV, "utf8");
    await mkdir(path.join(projectDir, "sources", "fetched"), { recursive: true });
    const priorPdfPath = path.join(projectDir, "sources", "fetched", "prior_tr9.pdf");
    await writeFile(priorPdfPath, "%PDF-1.4\n%%EOF\n", "utf8");
    const priorPdfHash = await sha256File(priorPdfPath);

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
      verdict: "supports",
      summary: "Notes that multi-site assays can show site-specific drift.",
      origin: "fetched",
      dataUnit: {
        unitIds: [],
        inputHashes: [priorPdfHash],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: {},
      },
      declaredInputs: ["fetched/prior_tr9.pdf"],
      passage: {
        sourceFile: "fetched/prior_tr9.pdf",
        sourceHash: priorPdfHash,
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
        relevanceRole: "direct",
        relevanceNote: "Directly tests the post-stress fluorescence rise in Assay 1.",
        authoredBy: { actor: "scientist" },
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "claim-2",
        text: "Pooled 3-site viability shift averages +{{chk-site-effect:pooled_diff:.2f}} units across Sites A–C.",
        evidence: [{ checkId: "chk-site-effect", role: "primary" }],
        explainsClaimId: "claim-1",
        relevanceRole: "limitation",
        reviewState: "unreviewed",
        authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "claim-needs",
        text: "Candidate hypothesis. Delayed toxicity drives late-stage drop.",
        evidence: [],
        competingGroupId: "tr9-mechanism",
        needsData: "24h and 48h time-course viability measurements",
        relevanceRole: "alternative",
        reviewState: "unreviewed",
        authoredBy: { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "claim-untested",
        text: "Plate batch order explains Site C elevation.",
        evidence: [],
        plannedTests: [
          {
            id: "pt-batch-anova",
            text: "Test plate batch order against Site C residuals",
            role: "primary",
          },
          {
            id: "pt-batch-ctrl",
            text: "Verify vehicle-only baseline shows no plate order trend",
            role: "control",
          },
        ],
        competingGroupId: "tr9-mechanism",
        mechanismColumn: "site",
        relevanceRole: "alternative",
        reviewState: "unreviewed",
        authoredBy: { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "claim-untested-2",
        text: "Media evaporation at edge wells amplifies treated fluorescence.",
        evidence: [],
        relevanceRole: "alternative",
        reviewState: "unreviewed",
        authoredBy: { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "claim-bg",
        text: "Prior multi-site TR9 studies reported elevated baseline site spread.",
        evidence: [{ checkId: "chk-paper-bg", role: "context" }],
        relevanceRole: "background",
        reviewState: "unreviewed",
        authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "claim-retired",
        text: "Dye auto-fluorescence accounts for the entire untreated baseline shift.",
        evidence: [],
        retiredAt: now,
        retiredKind: "contradicted",
        retiredReason: "Heat-inactivated control showed no baseline fluorescence shift.",
        authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "claim-dismissed",
        text: "Mouse liver replicates show baseline drift.",
        evidence: [],
        retiredAt: now,
        retiredKind: "dismissed",
        retiredReason: "Outside the scope",
        authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
        createdAt: now,
        updatedAt: now,
      },
    ];

    const chkStaleAnswer: Check = {
      id: "chk-stale-answer",
      kind: "data",
      title: "Outdated follow-up check",
      role: "replication",
      verdict: "supports",
      summary: "Earlier run before input change.",
      dataUnit: lab1Unit,
      declaredInputs: ["lab1_assay.csv"],
      scriptPath: "checks/chk-stale-answer/script.py",
      paramsPath: "checks/chk-stale-answer/params.json",
      outDir: "checks/chk-stale-answer/out",
      result: { verdict: "supports", summary: "Earlier run", metrics: { stale_val: 99.9 } },
      lastRun: {
        command: "python3",
        args: ["script.py"],
        pythonVersion: "3.12",
        scriptHash: "old-hash-does-not-match",
        paramsHash: "old-params-does-not-match",
        inputHashes: { "lab1_assay.csv": "old-input-hash" },
        resultHash: "old-result-hash",
        exitCode: 0,
        durationMs: 10,
        ranAt: now,
      },
      authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
      createdAt: now,
    };

    let project = await readProject(projectDir);
    project = {
      ...project,
      questionSuggestion: {
        text: "Does TR9 raise fluorescence across independent sites, or is the pooled effect driven by Site C?",
        rationale: "Assay 1 shows +42.5% rise while multi-site Assay 2 depends on Site C alone.",
        createdAt: now,
      },
      answerSummary:
        "TR9 increased WT fluorescence by {{chk-wt-rise:wt_rise_pct:.1f}}% in Assay 1 (follow-up check: {{chk-stale-answer:stale_val:.1f}}%), while the pooled 3-site effect depends on Site C alone.",
      fetchedSources: [
        {
          relPath: "fetched/prior_tr9.pdf",
          title: "Multi-site TR9 Baseline Variance (Smith et al.)",
          requestedUrl: "https://doi.org/10.1000/tr9-demo",
          finalUrl: "https://doi.org/10.1000/tr9-demo",
          host: "doi.org",
          retrievedAt: now,
          sha256: "hash-paper-1",
          sizeBytes: 18,
          kind: "paper",
          reason: "Background comparison on site-to-site variance vs {{chk-wt-rise:wt_rise_pct:.1f}}% Assay 1 rise",
        },
      ],
      claims,
      checks: {
        "chk-wt-rise": chkWtRise,
        "chk-site-effect": chkSiteEffect,
        "chk-paper-bg": chkPaperBackground,
        "chk-stale-answer": chkStaleAnswer,
      },
    };
    // Inline update proposal on pinned claim-1 -> rendered inline with Keep mine / Use this.
    project = proposeChange(
      project,
      {
        id: "chg-reword-pinned",
        kind: "reword-claim",
        claimId: "claim-1",
        proposedText:
          "TR9 increases WT fluorescence by {{chk-wt-rise:wt_rise_pct:.1f}}% in Assay 1 (single-site assay).",
        reason: "Clarifies single-site scope.",
        agentProgram: "Codex",
        model: "gpt-5.4",
      },
      "agent",
      now,
    );
    // Legacy add-claim with live value placeholder -> must resolve cleanly to 42.5% (zero raw {{...}}).
    project = proposeChange(
      project,
      {
        id: "chg-add-control",
        kind: "add-claim",
        claimId: "claim-3",
        proposedText:
          "Heat-inactivated TR9 control should stay well below the {{chk-wt-rise:wt_rise_pct:.1f}}% active rise.",
        proposedEvidence: [{ checkId: "chk-wt-rise", role: "context" }],
        reason: "Recommended negative control check.",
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
      oneSentenceAnswer:
        "TR9 raised fluorescence in Assay 1, while the 3-site viability effect depends on Site C alone.",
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
      decisionsForUser: [],
      runLogSummary: "Ran 2 primary checks and 1 leave-one-site-out check.",
      diff: {
        statusTransitions: [],
        addedCheckIds: ["chk-wt-rise", "chk-site-effect"],
        newBreakItSummaries: [],
        newPendingChangeIds: [],
        elapsedMs: 12_400,
        stopReason: "not-separable",
      },
    };
    await writeFile(path.join(projectDir, "briefing.json"), JSON.stringify(seededBriefing, null, 2), "utf8");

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
      ["-c", PLAYWRIGHT_UI_SCRIPT, server.launchUrl, SCREENSHOTS_DIR, projectTitleSearch, blankProjectTitle],
      { timeout: 60_000 },
    );
    assert.ok(
      result.stdout.includes("UI_TEST_OK"),
      `Unexpected Playwright output:\n${result.stdout}\n${result.stderr}`,
    );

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

  test("renders Align your direction card for typed & blank questions, custom Other override, web search toggle, apply transition, and reopen progress card", async (t: TestContext) => {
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

    const now = "2026-12-19T17:10:00.000Z";

    // 1. Typed-question project with awaiting direction brief.
    const typedId = "dir-typed-study";
    const typedTitle = "TR9 Site Stratification";
    const typedDir = path.join(boardsFolder, typedId);
    const typedBrief: ProjectDirectionBrief = {
      status: "awaiting-user",
      createdAt: now,
      questions: [
        {
          id: "q-model",
          prompt: "How should we handle site variation in lab2_sites.csv?",
          effect: "focus",
          groundedIn: ["lab2_sites.csv", "site", "value"],
          options: [
            { id: "opt-strat", label: "Stratify treated vs vehicle within each site", recommended: true },
            { id: "opt-pool", label: "Pool all sites with site covariate" },
            { id: "opt-sitec", label: "Focus primarily on SiteC response" },
          ],
        },
        {
          id: "q-outliers",
          prompt: "How should extreme values in SiteC be treated?",
          effect: "focus",
          groundedIn: ["lab2_sites.csv", "condition", "value"],
          options: [
            { id: "opt-robust", label: "Run robustness check leaving out SiteC", recommended: true },
            { id: "opt-keep", label: "Keep all samples unweighted" },
          ],
        },
      ],
    };
    await createProjectFolder(typedDir, {
      id: typedId,
      title: typedTitle,
      question: "Does TR9 raise fluorescence across sites?",
      overviewSummary:
        "lab2_sites.csv contains 12 samples across SiteA, SiteB, and SiteC comparing vehicle and treated values (prior check: {{chk-missing:x}}). SiteC shows a large treated jump while SiteA and SiteB remain near baseline. Stratifying by site separates consistent effects from single-site spikes.",
      directionBrief: typedBrief,
      createdAt: now,
      updatedAt: now,
    });
    await writeFile(path.join(typedDir, "sources", "lab2_sites.csv"), LAB2_SITES_CSV, "utf8");

    // 2. Blank-question project with awaiting direction brief (Q1 sets-question only).
    const blankId = "dir-blank-study";
    const blankTitle = "TR9 Multi-Site Upload";
    const blankDir = path.join(boardsFolder, blankId);
    const blankBrief: ProjectDirectionBrief = {
      status: "awaiting-user",
      createdAt: now,
      questions: [
        {
          id: "q-main",
          prompt: "Which question should we investigate in lab2_sites.csv?",
          effect: "sets-question",
          groundedIn: ["lab2_sites.csv", "condition", "value"],
          options: [
            { id: "opt-q1", label: "Does TR9 treatment raise value compared to vehicle?", recommended: true },
            { id: "opt-q2", label: "Does baseline value differ across sites?" },
          ],
        },
      ],
    };
    await createProjectFolder(blankDir, {
      id: blankId,
      title: blankTitle,
      question: "",
      overviewSummary: "lab2_sites.csv contains 12 multi-site vehicle and treated readings.",
      directionBrief: blankBrief,
      createdAt: now,
      updatedAt: now,
    });
    await writeFile(path.join(blankDir, "sources", "lab2_sites.csv"), LAB2_SITES_CSV, "utf8");

    // 3. Empty ready project with sources (no brief yet) for re-open & progress card verification.
    const reopenId = "dir-reopen-study";
    const reopenTitle = "TR9 Ready Files";
    const reopenDir = path.join(boardsFolder, reopenId);
    await createProjectFolder(reopenDir, {
      id: reopenId,
      title: reopenTitle,
      question: "Does TR9 raise WT fluorescence?",
      createdAt: now,
      updatedAt: now,
    });
    await writeFile(path.join(reopenDir, "sources", "lab1_assay.csv"), LAB1_ASSAY_CSV, "utf8");

    // 4. Blank-question project with skipped directionBrief + fallback suggestedQuestions (Must-Fix 2 UI regression).
    const skippedBlankId = "dir-skipped-blank";
    const skippedBlankTitle = "TR9 Fallback Suggestions";
    const skippedBlankDir = path.join(boardsFolder, skippedBlankId);
    await createProjectFolder(skippedBlankDir, {
      id: skippedBlankId,
      title: skippedBlankTitle,
      question: "",
      overviewSummary: "lab2_sites.csv compares treated and vehicle fluorescence across three sites.",
      suggestedQuestions: [
        "Does TR9 treatment raise fluorescence compared to vehicle?",
        "Does baseline fluorescence vary across SiteA, SiteB, and SiteC?",
        "Is the TR9 effect consistent when leaving each site out?",
      ],
      directionBrief: {
        status: "skipped",
        questions: [],
        resolvedBy: "full-auto",
        createdAt: now,
        resolvedAt: now,
      },
      createdAt: now,
      updatedAt: now,
    });
    await writeFile(path.join(skippedBlankDir, "sources", "lab2_sites.csv"), LAB2_SITES_CSV, "utf8");

    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder: DIST_RENDERER_FOLDER,
      agentPrograms: [createHoldingAgent("Claude", "claude-sonnet-4-6")],
      cardCheckIntervalMs: 50,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    const result = await execFileAsync(
      "python3",
      [
        "-c",
        PLAYWRIGHT_DIRECTION_GRILL_SCRIPT,
        server.launchUrl,
        SCREENSHOTS_DIR,
        typedTitle,
        blankTitle,
        reopenTitle,
        skippedBlankTitle,
      ],
      { timeout: 60_000 },
    );
    assert.ok(
      result.stdout.includes("DIRECTION_UI_TEST_OK"),
      `Unexpected Playwright output:\n${result.stdout}\n${result.stderr}`,
    );

    for (const fileName of [
      "direction-grill-light-1280.png",
      "direction-grill-dark-1280.png",
      "direction-grill-800.png",
    ]) {
      const info = await stat(path.join(SCREENSHOTS_DIR, fileName));
      assert.ok(info.isFile() && info.size > 1_000, `Expected non-empty screenshot ${fileName}`);
    }
  });

  test("supports interconnected multiple questions, cross-linked Findings, new-question suggestion, and non-direct-fetchable recommendations across 1280px & 800px", async (t: TestContext) => {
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

    const now = "2026-12-20T12:00:00.000Z";
    const multiId = "multi-q-study";
    const multiTitle = "TR9 Multi-Question Study";
    const multiDir = path.join(boardsFolder, multiId);

    await createProjectFolder(multiDir, {
      id: multiId,
      title: multiTitle,
      question: "Does TR9 raise WT fluorescence in Assay 1?",
      scopeNotes: "",
      createdAt: now,
      updatedAt: now,
    });
    await writeFile(path.join(multiDir, "sources", "lab1_assay.csv"), LAB1_ASSAY_CSV, "utf8");
    const lab1Unit = await extractCsvDataUnit(path.join(multiDir, "sources", "lab1_assay.csv"), {
      unitColumn: "sample_id",
      unitKind: "global",
      cohortIds: ["multi-lab1"],
    });

    const chk1: Check = {
      id: "chk-mq-1",
      kind: "data",
      title: "Assay 1 WT fluorescence",
      role: "primary",
      verdict: "supports",
      summary: "Fluorescence rose +42.5% in Assay 1.",
      dataUnit: lab1Unit,
      declaredInputs: ["lab1_assay.csv"],
      result: { verdict: "supports", summary: "Fluorescence rose +42.5%.", metrics: { rise_pct: 42.5 } },
      authoredBy: { actor: "agent", agentProgram: "Claude" },
      createdAt: now,
    };

    const chk2: Check = {
      id: "chk-mq-2",
      kind: "data",
      title: "Cross-site stratification check",
      role: "primary",
      verdict: "supports",
      summary: "Site C drives most of the pooled viability jump.",
      dataUnit: lab1Unit,
      declaredInputs: ["lab1_assay.csv"],
      result: { verdict: "supports", summary: "Site C drives pooled shift.", metrics: { sitec_share: 0.88 } },
      authoredBy: { actor: "agent", agentProgram: "Claude" },
      createdAt: now,
    };

    let multiProject = await readProject(multiDir);
    multiProject = {
      ...multiProject,
      questions: [
        {
          id: "q-1",
          text: "Does TR9 raise WT fluorescence in Assay 1?",
          answerSummary: "TR9 raised WT fluorescence by +42.5% in Assay 1.",
          createdAt: now,
          updatedAt: now,
        },
      ],
      answerSummary: "TR9 raised WT fluorescence by +42.5% in Assay 1.",
      questionSuggestion: {
        id: "sug-next-q",
        kind: "new-question",
        text: "Does baseline fluorescence vary across sites?",
        rationale: "Site-level baseline differences warrant a separate question.",
        createdAt: now,
      },
      checks: {
        "chk-mq-1": chk1,
        "chk-mq-2": chk2,
      },
      claims: [
        {
          id: "claim-q1",
          text: "TR9 raises WT fluorescence by +42.5% in Assay 1.",
          evidence: [{ checkId: "chk-mq-1", role: "primary" }],
          questionIds: ["q-1"],
          relevanceRole: "direct",
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-shared",
          text: "Site C accounts for most of the multi-site TR9 viability shift.",
          evidence: [{ checkId: "chk-mq-2", role: "primary" }],
          questionIds: ["q-1", "q-2"],
          relevanceRole: "direct",
          authoredBy: { actor: "agent", agentProgram: "Claude" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-hyp-q1",
          text: "Plate order explains Assay 1 fluorescence spread.",
          evidence: [],
          questionIds: ["q-1"],
          relevanceRole: "alternative",
          authoredBy: { actor: "agent", agentProgram: "Codex" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    };
    await writeProject(multiDir, multiProject);

    await upsertRecommendedSources(multiDir, [
      {
        id: "rec-repo",
        url: "https://www.ncbi.nlm.nih.gov/geo/query/acc.cgi?acc=GSE99999",
        kind: "table",
        title: "GEO Multi-Site Repository",
        reason: "External repository landing page for replication cohorts.",
        host: "ncbi.nlm.nih.gov",
        accession: "GSE99999",
        directFetchable: false,
      },
      {
        id: "rec-pdf",
        url: "https://example.org/tr9_followup.pdf",
        kind: "paper",
        title: "Direct TR9 Follow-Up PDF",
        reason: "Open-access PDF measuring multi-site TR9 fluorescence.",
        host: "example.org",
        directFetchable: true,
      },
    ]);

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
      ["-c", PLAYWRIGHT_MULTI_QUESTION_SCRIPT, server.launchUrl, SCREENSHOTS_DIR, multiTitle],
      { timeout: 60_000 },
    );
    assert.ok(
      result.stdout.includes("MULTI_Q_UI_TEST_OK"),
      `Unexpected Playwright output:\n${result.stdout}\n${result.stderr}`,
    );

    for (const fileName of ["multi-question-1280.png", "multi-question-800.png"]) {
      const info = await stat(path.join(SCREENSHOTS_DIR, fileName));
      assert.ok(info.isFile() && info.size > 1_000, `Expected non-empty screenshot ${fileName}`);
    }
  });

  test("Pass 1 Track D regressions: Needs rerun direct Rerun button, Electron openExternalUrl, Home findingCount & loadError row, and humanized proposal.json error banner", async (t: TestContext) => {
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

    const now = "2026-12-20T18:00:00.000Z";
    const staleId = "stale-recovery-study";
    const staleTitle = "TR9 Stale Recovery Study";
    const staleDir = path.join(boardsFolder, staleId);

    await createProjectFolder(staleDir, {
      id: staleId,
      title: staleTitle,
      question: "Does TR9 raise WT fluorescence after rerun?",
      scopeNotes: "",
      createdAt: now,
      updatedAt: now,
    });
    await writeFile(path.join(staleDir, "sources", "lab1_assay.csv"), LAB1_ASSAY_CSV, "utf8");
    const lab1Unit = await extractCsvDataUnit(path.join(staleDir, "sources", "lab1_assay.csv"), {
      unitColumn: "sample_id",
      unitKind: "global",
      cohortIds: ["stale-lab1"],
    });

    const chkStaleReal: Check = {
      id: "chk-stale-real",
      kind: "data",
      title: "WT fluorescence percentage rise (stale)",
      role: "primary",
      verdict: "supports",
      summary: "Outdated run prior to input refresh.",
      dataUnit: lab1Unit,
      declaredInputs: ["lab1_assay.csv"],
      scriptPath: "checks/chk-stale-real/script.py",
      paramsPath: "checks/chk-stale-real/params.json",
      outDir: "checks/chk-stale-real/out",
      result: { verdict: "supports", summary: "Outdated run", metrics: { wt_rise_pct: 12.0 } },
      lastRun: {
        command: "python3",
        args: ["script.py"],
        pythonVersion: "3.12",
        scriptHash: "stale-script-hash-mismatch",
        paramsHash: "stale-params-hash-mismatch",
        inputHashes: { "lab1_assay.csv": "stale-input-hash-mismatch" },
        resultHash: "stale-result-hash-mismatch",
        exitCode: 0,
        durationMs: 12,
        ranAt: now,
      },
      authoredBy: { actor: "agent", agentProgram: "Claude" },
      createdAt: now,
    };
    await writeCheckFiles(staleDir, chkStaleReal, {
      script: WT_RISE_SCRIPT,
      params: { input_file: "lab1_assay.csv", scale: 1.0, min_rise_pct: 10.0 },
    });

    let staleProject = await readProject(staleDir);
    staleProject = {
      ...staleProject,
      answerSummary:
        "TR9 raised WT fluorescence (prior estimate: {{chk-stale-real:wt_rise_pct:.1f}}%) across replicates.",
      checks: { "chk-stale-real": chkStaleReal },
      claims: [
        {
          id: "claim-stale",
          text: "TR9 raises WT fluorescence by {{chk-stale-real:wt_rise_pct:.1f}}% over vehicle.",
          evidence: [{ checkId: "chk-stale-real", role: "primary" }],
          relevanceRole: "direct",
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-hyp-only",
          text: "Buffer pH explains baseline spread.",
          evidence: [],
          plannedTests: [
            {
              id: "pt-buffer-ph",
              text: "Correlate buffer pH against baseline fluorescence",
            },
          ],
          relevanceRole: "alternative",
          authoredBy: { actor: "agent", agentProgram: "Codex" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    };
    await writeProject(staleDir, staleProject);

    await upsertRecommendedSources(staleDir, [
      {
        id: "rec-ext-open",
        url: "https://example.org/tr9-external-paper",
        kind: "paper",
        title: "External TR9 Validation Paper",
        reason: "Independent cohort reference.",
        host: "example.org",
        directFetchable: false,
      },
    ]);

    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder: DIST_RENDERER_FOLDER,
      agentPrograms: [createIdleAgent("Claude", "claude-sonnet-4-6")],
      cardCheckIntervalMs: 50,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    const playwrightScript = `
import json, sys
from playwright.sync_api import sync_playwright

launch_url, stale_title = sys.argv[1:3]
console_errors = []
page_errors = []

def assert_no_overflow(page, label):
    overflow = page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")
    assert overflow <= 2, f"Horizontal overflow in {label}: {overflow}px"

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1280, "height": 800})
    page.on("pageerror", lambda err: page_errors.append(str(err)))
    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" and "status of 500" not in msg.text else None)

    # Intercept Home projects list to verify findingCount + unreadable loadError row rendering.
    def handle_projects_list(route):
        if route.request.method == "GET" and route.request.url.endswith("/api/v2/projects"):
            resp = route.fetch()
            items = json.loads(resp.text())
            for item in items:
                if item.get("id") == "stale-recovery-study":
                    item["findingCount"] = 1
                    item["claimCount"] = 4
            items.append({
                "id": "corrupt-project",
                "title": "Broken Study Folder",
                "question": "",
                "claimCount": 0,
                "findingCount": 0,
                "statusCounts": {"replicated": 0, "observed": 0, "fragile": 0, "contradicted": 0, "stale": 0, "untested": 0},
                "pendingChangeCount": 0,
                "sourceCount": 0,
                "hasActiveRun": False,
                "updatedAt": "2026-12-20T18:00:00.000Z",
                "loadError": "project.json is corrupted",
            })
            route.fulfill(status=200, content_type="application/json", body=json.dumps(items))
            return
        route.continue_()

    page.route("**/api/v2/projects", handle_projects_list)

    page.goto(launch_url, wait_until="networkidle")
    page.get_by_role("heading", name="New project", exact=True).wait_for()

    # Verify Home uses findingCount (1 finding, not claimCount 4) and renders unreadable row cleanly.
    stale_row = page.locator(".v2-project-row", has_text=stale_title)
    assert "1 finding" in stale_row.inner_text()
    assert "4 findings" not in stale_row.inner_text()

    corrupt_row = page.locator(".v2-project-row--error", has_text="Broken Study Folder")
    assert corrupt_row.is_visible()
    assert "Could not open: project.json is corrupted" in corrupt_row.inner_text()
    assert corrupt_row.locator(".v2-project-row-main").is_disabled()
    assert corrupt_row.get_by_role("button", name="Delete Broken Study Folder").is_enabled()

    # Open the stale project.
    stale_row.locator(".v2-project-row-main").click()
    stale_card = page.locator("#v2-claim-claim-stale")
    stale_card.wait_for()

    # 1. Trigger a real idle-agent run that exits without producing proposal.json -> verify humanized error banner & Dismiss!
    doc_tabs = page.locator(".v2-doc-tabs")
    doc_tabs.get_by_role("tab", name="Hypotheses (1)").click()
    hyp_card = page.locator("#v2-claim-claim-hyp-only")
    hyp_card.wait_for()
    hyp_card.get_by_role("button", name="Run", exact=True).click()
    err_banner = page.locator(".v2-error-banner")
    err_banner.wait_for(timeout=10000)
    err_text = err_banner.inner_text()
    assert "The run finished without producing usable results. Your previous findings are intact." in err_text, f"Unexpected error banner: {err_text!r}"
    assert "proposal.json" not in err_text, f"Raw proposal.json leaked: {err_text!r}"
    err_banner.get_by_role("button", name="Dismiss", exact=True).click()
    err_banner.wait_for(state="detached")

    # 1b. Astra #25: Triggering a new run with the exact same error must NOT stay hidden by dismissedErrorKey.
    hyp_card.get_by_role("button", name="Run", exact=True).click()
    err_banner.wait_for(timeout=10000)
    assert "The run finished without producing usable results. Your previous findings are intact." in err_banner.inner_text()
    err_banner.get_by_role("button", name="Dismiss", exact=True).click()
    err_banner.wait_for(state="detached")

    # 2. Verify Answer card suppresses ugly [needs rerun]% token and shows quiet rerun note + button.
    answer_card = page.locator(".v2-answer-card")
    answer_text = answer_card.inner_text()
    assert "[needs rerun]" not in answer_text
    assert "Some values need a rerun to update." in answer_text
    assert answer_card.get_by_role("button", name="Rerun stale tests").is_visible()

    # 3. Verify Electron openExternalUrl helper is invoked when clicking Papers & data Open link!
    page.evaluate("""() => {
      window.__openedExternalUrls = [];
      window.deepDive = Object.assign({}, window.deepDive || {}, {
        openExternalUrl: async (url) => { window.__openedExternalUrls.push(url); },
      });
    }""")
    doc_tabs.get_by_role("tab", name="Papers & data (1)").click()
    rec_row = page.locator(".v2-recommendations-section .v2-rec-row", has_text="External TR9 Validation Paper")
    rec_row.get_by_role("link", name="Open", exact=True).click()
    opened_urls = page.evaluate("() => window.__openedExternalUrls")
    assert opened_urls == ["https://example.org/tr9-external-paper"], f"Expected openExternalUrl call, got {opened_urls!r}"

    # 4. Verify Needs rerun card shows direct Rerun button, and clicking it reruns live to Supported (42.5%)!
    doc_tabs.get_by_role("tab", name="Findings (1)").click()
    stale_card.wait_for()
    assert "Needs rerun" in stale_card.inner_text()
    rerun_btn = stale_card.get_by_role("button", name="Rerun", exact=True)
    assert rerun_btn.is_visible()
    rerun_btn.click()
    page.wait_for_function(
        "() => { const t = document.querySelector('#v2-claim-claim-stale')?.textContent || ''; return t.includes('Supported') && t.includes('42.5'); }",
        timeout=15000,
    )
    assert stale_card.get_by_role("button", name="Rerun", exact=True).count() == 0

    # 5. Astra #1 + Astra #25: Manual Stress-test passes effectiveChoice, and a later failing Ask binds Retry strictly to Ask (never stale Stress-test).
    break_it_payloads = []
    ask_payloads = []

    def handle_break_it(route):
        break_it_payloads.append(json.loads(route.request.post_data or "{}"))
        route.fulfill(
            status=500,
            content_type="application/json",
            body=json.dumps({"error": "Stress-test simulated failure"}),
        )

    def handle_ask(route):
        ask_payloads.append(json.loads(route.request.post_data or "{}"))
        route.fulfill(
            status=500,
            content_type="application/json",
            body=json.dumps({"error": "Ask simulated failure"}),
        )

    page.route("**/claims/claim-stale/break-it", handle_break_it)
    page.route("**/ask", handle_ask)

    stale_card.get_by_role("button", name="Stress-test", exact=True).click()
    err_banner.wait_for(timeout=10000)
    assert "Stress-test simulated failure" in err_banner.inner_text()
    assert len(break_it_payloads) == 1, f"Expected 1 break-it call, got {break_it_payloads!r}"
    assert break_it_payloads[0].get("mode") == "agent"
    assert isinstance(break_it_payloads[0].get("choice"), dict), f"Expected choice in Stress-test body, got {break_it_payloads[0]!r}"
    assert break_it_payloads[0]["choice"].get("agentProgram") == "Claude", f"Expected agentProgram=Claude, got {break_it_payloads[0]['choice']!r}"

    ask_input = page.get_by_label("Ask or steer project")
    ask_input.fill("Check buffer pH confounding")
    page.get_by_role("button", name="Send", exact=True).click()
    page.wait_for_function(
        "() => (document.querySelector('.v2-error-banner')?.textContent || '').includes('Ask simulated failure')",
        timeout=10000,
    )
    assert len(ask_payloads) == 1
    assert ask_payloads[0].get("prompt") == "Check buffer pH confounding"
    err_banner.get_by_role("button", name="Retry", exact=True).click()
    page.wait_for_function(
        "() => (document.querySelector('.v2-error-banner')?.textContent || '').includes('Ask simulated failure')",
        timeout=10000,
    )
    page.wait_for_timeout(150)
    assert len(ask_payloads) == 2, f"Retry should have retried Ask, got ask_payloads={ask_payloads!r}"
    assert ask_payloads[1].get("prompt") == "Check buffer pH confounding"
    assert len(break_it_payloads) == 1, f"Retry must NOT re-invoke earlier Stress-test, got break_it_payloads={break_it_payloads!r}"
    err_banner.get_by_role("button", name="Dismiss", exact=True).click()
    err_banner.wait_for(state="detached")
    page.unroute("**/claims/claim-stale/break-it", handle_break_it)
    page.unroute("**/ask", handle_ask)

    assert_no_overflow(page, "track-d-1280")
    page.set_viewport_size({"width": 800, "height": 700})
    page.wait_for_timeout(150)
    assert_no_overflow(page, "track-d-800")

    browser.close()

assert len(page_errors) == 0, f"Uncaught page errors: {page_errors}"
assert len(console_errors) == 0, f"Console errors: {console_errors}"
print("TRACK_D_UI_TEST_OK")
`;

    const result = await execFileAsync("python3", ["-c", playwrightScript, server.launchUrl, staleTitle], {
      timeout: 60_000,
    });
    assert.ok(
      result.stdout.includes("TRACK_D_UI_TEST_OK"),
      `Unexpected Playwright output:\n${result.stdout}\n${result.stderr}`,
    );
  });

  test("Round 2 Track D regressions: Rerun active-question scope, failed check verdicts & EvidenceDrawer competing shared boundary", async (t: TestContext) => {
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

    const now = "2026-12-20T19:00:00.000Z";
    const projId = "r2-track-d-study";
    const projTitle = "R2 Track D Scoping & Boundary Study";
    const projDir = path.join(boardsFolder, projId);

    await createProjectFolder(projDir, {
      id: projId,
      title: projTitle,
      question: "Does Q1 TR9 raise fluorescence?",
      scopeNotes: "",
      createdAt: now,
      updatedAt: now,
    });
    await writeFile(path.join(projDir, "sources", "lab1_assay.csv"), LAB1_ASSAY_CSV, "utf8");
    const lab1Unit = await extractCsvDataUnit(path.join(projDir, "sources", "lab1_assay.csv"), {
      unitColumn: "sample_id",
      unitKind: "global",
      cohortIds: ["r2-lab1"],
    });

    const FAILING_SCRIPT = [
      "import sys",
      'sys.stderr.write("intentional failure\\n")',
      "sys.exit(1)",
      "",
    ].join("\n");

    const makeStaleCheck = (id: string, title: string, script: string): Check => ({
      id,
      kind: "data",
      title,
      role: "primary",
      verdict: "supports",
      summary: "Outdated run",
      dataUnit: lab1Unit,
      declaredInputs: ["lab1_assay.csv"],
      scriptPath: `checks/${id}/script.py`,
      paramsPath: `checks/${id}/params.json`,
      outDir: `checks/${id}/out`,
      result: { verdict: "supports", summary: "Outdated", metrics: { wt_rise_pct: 10.0 } },
      lastRun: {
        command: "python3",
        args: ["script.py"],
        pythonVersion: "3.12",
        scriptHash: "stale-script-hash",
        paramsHash: "stale-params-hash",
        inputHashes: { "lab1_assay.csv": "stale-input-hash" },
        resultHash: "stale-result-hash",
        exitCode: 0,
        durationMs: 10,
        ranAt: now,
      },
      authoredBy: { actor: "agent", agentProgram: "Claude" },
      createdAt: now,
    });

    const chkQ1Stale = makeStaleCheck("chk-q1-stale", "Q1 stale check", WT_RISE_SCRIPT);
    const chkQ2Stale = makeStaleCheck("chk-q2-stale", "Q2 unrelated stale check", WT_RISE_SCRIPT);
    const chkRetiredStale = makeStaleCheck("chk-retired-stale", "Retired claim stale check", WT_RISE_SCRIPT);
    const chkQ1Failed: Check = {
      ...makeStaleCheck("chk-q1-failed", "Broken Q1 check", FAILING_SCRIPT),
      verdict: "failed",
      summary: "Script crashed during prior run.",
      result: undefined,
    };

    const BOUNDARY_SCRIPT = [
      "import argparse, json",
      "from pathlib import Path",
      "p = argparse.ArgumentParser()",
      'p.add_argument("--params", required=True)',
      'p.add_argument("--out", required=True)',
      "args = p.parse_args()",
      "out_dir = Path(args.out)",
      "out_dir.mkdir(parents=True, exist_ok=True)",
      '(out_dir / "result.json").write_text(json.dumps({"verdict": "supports", "summary": "Boundary point interval", "metrics": {"delta": 0.0}, "intervals": {"delta": {"low": 0.0, "high": 0.0}}}), encoding="utf-8")',
      "",
    ].join("\n");

    const chkBoundary: Check = {
      id: "chk-boundary",
      kind: "data",
      title: "Zero-boundary delta check",
      role: "primary",
      verdict: "supports",
      summary: "Point interval sits exactly on zero.",
      dataUnit: lab1Unit,
      declaredInputs: ["lab1_assay.csv"],
      scriptPath: "checks/chk-boundary/script.py",
      paramsPath: "checks/chk-boundary/params.json",
      outDir: "checks/chk-boundary/out",
      authoredBy: { actor: "agent", agentProgram: "Claude" },
      createdAt: now,
    };

    await writeCheckFiles(projDir, chkQ1Stale, {
      script: WT_RISE_SCRIPT,
      params: { input_file: "lab1_assay.csv", scale: 1.0, min_rise_pct: 10.0 },
    });
    await writeCheckFiles(projDir, chkQ2Stale, {
      script: WT_RISE_SCRIPT,
      params: { input_file: "lab1_assay.csv", scale: 1.0, min_rise_pct: 10.0 },
    });
    await writeCheckFiles(projDir, chkRetiredStale, {
      script: WT_RISE_SCRIPT,
      params: { input_file: "lab1_assay.csv", scale: 1.0, min_rise_pct: 10.0 },
    });
    await writeCheckFiles(projDir, chkQ1Failed, {
      script: FAILING_SCRIPT,
      params: { input_file: "lab1_assay.csv" },
    });
    await writeCheckFiles(projDir, chkBoundary, {
      script: BOUNDARY_SCRIPT,
      params: { input_file: "lab1_assay.csv" },
    });

    let proj = await readProject(projDir);
    proj = {
      ...proj,
      answerSummary: "Q1 prior estimate: {{chk-q1-stale:wt_rise_pct:.1f}}%.",
      questions: [
        {
          id: "q-1",
          text: "Does Q1 TR9 raise fluorescence?",
          answerSummary: "Q1 prior estimate: {{chk-q1-stale:wt_rise_pct:.1f}}%.",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "q-2",
          text: "Does Q2 buffer pH alter fluorescence?",
          answerSummary: "Q2 prior estimate: {{chk-q2-stale:wt_rise_pct:.1f}}%.",
          createdAt: now,
          updatedAt: now,
        },
      ],
      checks: {
        "chk-q1-stale": chkQ1Stale,
        "chk-q2-stale": chkQ2Stale,
        "chk-retired-stale": chkRetiredStale,
        "chk-q1-failed": chkQ1Failed,
        "chk-boundary": chkBoundary,
      },
      claims: [
        {
          id: "claim-q1-stale",
          text: "Q1 TR9 raises WT fluorescence by {{chk-q1-stale:wt_rise_pct:.1f}}%.",
          questionIds: ["q-1"],
          evidence: [{ checkId: "chk-q1-stale", role: "primary" }],
          relevanceRole: "direct",
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-q1-failed",
          text: "Q1 secondary metric {{chk-q1-failed:wt_rise_pct:.1f}}% holds.",
          questionIds: ["q-1"],
          evidence: [{ checkId: "chk-q1-failed", role: "primary" }],
          relevanceRole: "direct",
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-q2-stale",
          text: "Q2 buffer shifts baseline by {{chk-q2-stale:wt_rise_pct:.1f}}%.",
          questionIds: ["q-2"],
          evidence: [{ checkId: "chk-q2-stale", role: "primary" }],
          relevanceRole: "direct",
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-retired-stale",
          text: "Dismissed finding referencing {{chk-retired-stale:wt_rise_pct:.1f}}%.",
          questionIds: ["q-1"],
          evidence: [{ checkId: "chk-retired-stale", role: "primary" }],
          retiredAt: now,
          retiredKind: "dismissed",
          retiredReason: "Dismissed by scientist",
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-comp-a",
          text: "Competing hypothesis A predicts non-positive delta.",
          questionIds: ["q-1"],
          competingGroupId: "grp-1",
          evidence: [
            { checkId: "chk-boundary", role: "primary", predicts: { metric: "delta", low: null, high: 0 } },
          ],
          relevanceRole: "direct",
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-comp-b",
          text: "Competing hypothesis B predicts non-negative delta.",
          questionIds: ["q-1"],
          competingGroupId: "grp-1",
          evidence: [
            { checkId: "chk-boundary", role: "primary", predicts: { metric: "delta", low: 0, high: null } },
          ],
          relevanceRole: "alternative",
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-solo",
          text: "Standalone finding predicts non-negative delta.",
          questionIds: ["q-1"],
          evidence: [
            { checkId: "chk-boundary", role: "primary", predicts: { metric: "delta", low: 0, high: null } },
          ],
          relevanceRole: "direct",
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    };
    await writeProject(projDir, proj);
    const boundaryRun = await runSandboxedDataCheck(projDir, "chk-boundary", {
      sandboxMode: "os",
    });
    assert.equal(boundaryRun.check.verdict, "supports");

    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder: DIST_RENDERER_FOLDER,
      agentPrograms: [createIdleAgent("Claude", "claude-sonnet-4-6")],
      cardCheckIntervalMs: 50,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    const playwrightScript = `
import json, re, sys
from playwright.sync_api import sync_playwright

launch_url, proj_title = sys.argv[1:3]
console_errors = []
page_errors = []
rerun_check_ids = []
q2_add_run_ask_requests = []

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1280, "height": 800})
    page.on("pageerror", lambda err: page_errors.append(str(err)))
    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)

    def track_params(route):
        m = re.search(r"/checks/([^/]+)/params$", route.request.url)
        if m:
            rerun_check_ids.append(m.group(1))
        route.continue_()

    def track_ask(route):
        if route.request.method == "POST" and route.request.url.endswith("/ask"):
            body = json.loads(route.request.post_data or "{}")
            resp = route.fetch()
            q2_add_run_ask_requests.append((resp.status, body))
            route.fulfill(response=resp)
            return
        route.continue_()

    page.route("**/checks/*/params", track_params)
    page.route("**/ask", track_ask)

    page.goto(launch_url, wait_until="networkidle")
    page.locator(".v2-project-row", has_text=proj_title).locator(".v2-project-row-main").click()
    page.locator("#v2-claim-claim-q1-stale").wait_for()

    # 1. Astra #24: Rerun stale tests in Q1 Answer scopes strictly to live Q1 claims (never Q2 or dismissed claims),
    #    and reports failure honestly when chk-q1-failed still returns verdict === "failed".
    answer_card = page.locator(".v2-answer-card")
    answer_card.wait_for(timeout=10000)
    answer_card.get_by_role("button", name="Rerun stale tests", exact=True).click(timeout=5000)
    err_banner = page.locator(".v2-error-banner")
    err_banner.wait_for(timeout=15000)
    assert "still failed" in err_banner.inner_text().lower(), f"Expected failure message, got {err_banner.inner_text()!r}"
    assert page.locator(".v2-status-toast").count() == 0, "Must not show a false success toast when a rerun failed"
    assert "chk-q1-stale" in rerun_check_ids, f"Expected Q1 stale check rerun, got {rerun_check_ids!r}"
    assert "chk-q1-failed" in rerun_check_ids, f"Expected Q1 failed check rerun, got {rerun_check_ids!r}"
    assert "chk-q2-stale" not in rerun_check_ids, f"Must NOT rerun Q2 check from Q1: {rerun_check_ids!r}"
    assert "chk-retired-stale" not in rerun_check_ids, f"Must NOT rerun retired claim check: {rerun_check_ids!r}"
    err_banner.get_by_role("button", name="Dismiss", exact=True).click()
    err_banner.wait_for(state="detached")

    # 2. Astra #24: Clicking direct Rerun on a Finding with a failed data check reruns it and surfaces real failure.
    rerun_check_ids.clear()
    failed_card = page.locator("#v2-claim-claim-q1-failed")
    failed_card.get_by_role("button", name="Rerun", exact=True).click()
    err_banner.wait_for(timeout=15000)
    assert rerun_check_ids == ["chk-q1-failed"], f"Expected chk-q1-failed rerun, got {rerun_check_ids!r}"
    assert "still failed" in err_banner.inner_text().lower(), f"Expected still failed banner, got {err_banner.inner_text()!r}"
    assert page.locator(".v2-status-toast").count() == 0
    err_banner.get_by_role("button", name="Dismiss", exact=True).click()
    err_banner.wait_for(state="detached")

    # 3. Fable #3 + Astra #14: EvidenceDrawer downgrades point interval [0,0] on closed bound ONLY for competing shared boundary.
    page.locator("#v2-claim-claim-comp-a").click()
    comp_check = page.locator("#v2-check-chk-boundary")
    comp_check.wait_for()
    assert "Inconclusive" in comp_check.inner_text(), f"Competing shared boundary must show Inconclusive: {comp_check.inner_text()!r}"
    page.get_by_role("button", name="Back", exact=True).click()

    page.locator("#v2-claim-claim-solo").click()
    solo_check = page.locator("#v2-check-chk-boundary")
    solo_check.wait_for()
    assert "Inconclusive" not in solo_check.inner_text(), f"Standalone claim must NOT be downgraded to Inconclusive: {solo_check.inner_text()!r}"
    page.get_by_role("button", name="Back", exact=True).click()

    # 4. Astra Round 5 #8 + Plan-before-Run: Switching to Q2 -> Hypotheses tab -> "+ Add hypothesis" -> "Add & plan tests"
    #    must send questionId: "q-2" AND planOnly: true and succeed with HTTP 202!
    page.locator(".v2-question-tab", has_text="Q2").click()
    page.locator(".v2-doc-tabs").get_by_role("tab", name="Hypotheses (0)").click()
    page.get_by_role("button", name="+ Add hypothesis", exact=True).click()
    hyp_input = page.locator(".v2-add-hypothesis-input").first
    hyp_input.wait_for()
    hyp_input.fill("Batch order drives a secondary baseline shift.")
    page.get_by_role("button", name="Add & plan tests", exact=True).click()
    page.wait_for_timeout(800)
    assert len(q2_add_run_ask_requests) == 1, f"Expected 1 /ask call for Add & plan tests, got {q2_add_run_ask_requests!r}"
    ask_status, ask_body = q2_add_run_ask_requests[0]
    assert ask_status == 202, f"Q2 Add & plan tests /ask must return 202 (never 409), got {ask_status}: {ask_body!r}"
    assert ask_body.get("questionId") == "q-2", f"Q2 Add & plan tests must send questionId='q-2', got {ask_body!r}"
    assert ask_body.get("planOnly") is True, f"Q2 Add & plan tests must send planOnly=true, got {ask_body!r}"

    browser.close()

assert len(page_errors) == 0, f"Uncaught page errors: {page_errors}"
assert len(console_errors) == 0, f"Console errors: {console_errors}"
print("R2_TRACK_D_UI_TEST_OK")
`;

    const result = await execFileAsync("python3", ["-c", playwrightScript, server.launchUrl, projTitle], {
      timeout: 60_000,
    });
    assert.ok(
      result.stdout.includes("R2_TRACK_D_UI_TEST_OK"),
      `Unexpected Playwright output:\n${result.stdout}\n${result.stderr}`,
    );
  });

  test("Opus 5.6 Track C regressions: non-blocking background search, auto-growing textarea composer, focus chip clearing, and lastRunNotice", async (t: TestContext) => {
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

    const now = "2026-12-21T20:00:00.000Z";
    const projId = "track-c-polish-study";
    const projTitle = "Track C Polish Study";
    const projDir = path.join(boardsFolder, projId);

    await createProjectFolder(projDir, {
      id: projId,
      title: projTitle,
      question: "Does TR9 increase fluorescence in Assay 1?",
      scopeNotes: "",
      createdAt: now,
      updatedAt: now,
    });
    await writeFile(path.join(projDir, "sources", "lab1_assay.csv"), LAB1_ASSAY_CSV, "utf8");
    const lab1Unit = await extractCsvDataUnit(path.join(projDir, "sources", "lab1_assay.csv"), {
      unitColumn: "sample_id",
      unitKind: "global",
      cohortIds: ["track-c-lab1"],
    });
    const chk1: Check = {
      id: "chk-tc-1",
      kind: "data",
      title: "WT rise check",
      role: "primary",
      verdict: "supports",
      summary: "WT fluorescence rose +42.5%.",
      dataUnit: lab1Unit,
      declaredInputs: ["lab1_assay.csv"],
      result: { verdict: "supports", summary: "WT fluorescence rose +42.5%.", metrics: { wt_rise_pct: 42.5 } },
      authoredBy: { actor: "agent", agentProgram: "Claude" },
      createdAt: now,
    };

    let proj = await readProject(projDir);
    proj = {
      ...proj,
      answerSummary: "TR9 raised WT fluorescence by +42.5% in Assay 1.",
      checks: { "chk-tc-1": chk1 },
      claims: [
        {
          id: "claim-tc-1",
          text: "TR9 increases WT fluorescence by +42.5% relative to vehicle.",
          evidence: [{ checkId: "chk-tc-1", role: "primary" }],
          relevanceRole: "direct",
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    };
    await writeProject(projDir, proj);

    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder: DIST_RENDERER_FOLDER,
      agentPrograms: [createIdleAgent("Claude", "claude-sonnet-4-6")],
      cardCheckIntervalMs: 50,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    const playwrightScript = `
import json, sys
from playwright.sync_api import sync_playwright

launch_url, proj_id, proj_title = sys.argv[1:4]
console_errors = []
page_errors = []
ask_requests = []

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1280, "height": 800})
    page.on("pageerror", lambda err: page_errors.append(str(err)))
    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)

    last_payload = {}

    def handle_project_get(route):
        if route.request.method == "GET" and route.request.url.endswith(f"/api/v2/projects/{proj_id}"):
            resp = route.fetch()
            payload = json.loads(resp.text())
            payload["revision"] = payload.get("revision", 0) + 100
            payload["allowWebSearch"] = True
            payload["undoAvailable"] = True
            payload["lastRunSummary"] = "Assay 1 analysis completed."
            payload["lastRunNotice"] = {
                "tone": "warning",
                "text": "1 of 3 parallel workers timed out.",
                "detail": "Worker 2 hit the 5-minute timeout while checking covariates.",
            }
            payload["activeRuns"] = [
                {
                    "id": "run-bg-search-1",
                    "kind": "search",
                    "label": "Finding related papers & data",
                    "agentProgram": "Claude",
                    "model": "claude-sonnet-4-6",
                    "background": True,
                    "startedAt": "2026-12-21T20:00:00.000Z",
                    "progress": "Searching PubMed…",
                }
            ]
            last_payload["state"] = payload
            route.fulfill(status=200, content_type="application/json", body=json.dumps(payload))
            return
        route.continue_()

    def handle_ask_post(route):
        if route.request.method == "POST" and route.request.url.endswith(f"/api/v2/projects/{proj_id}/ask"):
            body = json.loads(route.request.post_data or "{}")
            ask_requests.append(body)
            reply = dict(last_payload.get("state") or {})
            reply["revision"] = reply.get("revision", 100) + 1
            route.fulfill(status=202, content_type="application/json", body=json.dumps(reply))
            return
        route.continue_()

    page.route(f"**/api/v2/projects/{proj_id}", handle_project_get)
    page.route(f"**/api/v2/projects/{proj_id}/ask", handle_ask_post)

    page.goto(launch_url, wait_until="networkidle")
    page.locator(".v2-project-row", has_text=proj_title).locator(".v2-project-row-main").click()
    page.locator("#v2-claim-claim-tc-1").wait_for()

    # (a) Background search (background: true) leaves Undo, question editing, and composer Send enabled,
    #     does NOT show top active-run progress bar, and STILL shows searching indicator on Papers & data tab!
    assert page.locator(".v2-status-bar--running").count() == 0, "Background search must not trigger top running status bar"
    undo_btn = page.get_by_role("button", name="Undo", exact=True)
    assert undo_btn.is_visible() and undo_btn.is_enabled(), "Undo must remain enabled during background search"
    assert page.locator(".v2-doc-question-btn").is_visible(), "Question must remain editable during background search"
    recs_tab = page.locator(".v2-doc-tabs").get_by_role("tab", name="Papers & data (0)")
    assert recs_tab.locator(".v2-spin").count() == 1, "Papers & data tab must show subtle searching spinner during background search"
    recs_tab.click()
    assert page.locator(".v2-rail-progress-note", has_text="Searching for related papers & data…").is_visible()
    page.locator(".v2-doc-tabs").get_by_role("tab", name="Findings (1)").click()

    # Verify lastRunNotice warning banner with expandable Details + Dismiss.
    notice = page.locator(".v2-run-notice--warning")
    assert notice.is_visible()
    assert "1 of 3 parallel workers timed out." in notice.inner_text()
    notice.get_by_role("button", name="Details", exact=True).click()
    assert "Worker 2 hit the 5-minute timeout" in notice.locator(".v2-run-notice-detail").inner_text()
    notice.get_by_role("button", name="Dismiss run notice").click()
    notice.wait_for(state="detached")

    # (c) Opening detail view shows Focused on: chip, and closing detail view clears it!
    page.locator("#v2-claim-claim-tc-1 .v2-claim-prose").click()
    detail_page = page.locator("section.v2-detail-page")
    detail_page.wait_for()
    assert "Focused on:" in page.locator(".v2-ask-context-chip").inner_text()
    detail_page.get_by_role("button", name="Back", exact=True).click()
    detail_page.wait_for(state="detached")
    assert page.locator(".v2-ask-context-chip").count() == 0, "Closing detail view must clear Focused on: chip"

    # (b) Auto-growing <textarea> composer supports Shift+Enter multi-line input and Enter submit while background search runs!
    composer = page.locator("textarea.v2-ask-input")
    assert composer.is_visible()
    assert composer.get_attribute("placeholder") == "Ask a follow-up…"
    initial_height = composer.evaluate("el => el.getBoundingClientRect().height")
    composer.click()
    page.keyboard.type("First line of follow-up")
    page.keyboard.press("Shift+Enter")
    page.keyboard.type("Second line of follow-up")
    assert composer.input_value() == "First line of follow-up\\nSecond line of follow-up"
    assert len(ask_requests) == 0, "Shift+Enter must not submit the composer"
    grown_height = composer.evaluate("el => el.getBoundingClientRect().height")
    assert grown_height > initial_height, f"Expected textarea to auto-grow ({grown_height} <= {initial_height})"

    send_btn = page.get_by_role("button", name="Send", exact=True)
    assert send_btn.is_enabled(), "Composer Send must remain enabled during background search"
    page.keyboard.press("Enter")
    page.wait_for_function("() => document.querySelector('textarea.v2-ask-input')?.value === ''", timeout=10000)
    reset_height = composer.evaluate("el => el.getBoundingClientRect().height")
    assert reset_height <= initial_height + 2, f"Expected textarea to reset to 1 row ({reset_height} vs {initial_height})"
    assert len(ask_requests) == 1, f"Enter must submit composer once, got {ask_requests!r}"
    assert ask_requests[0].get("prompt") == "First line of follow-up\\nSecond line of follow-up"
    assert "claimId" not in ask_requests[0], f"General follow-up after closing detail must not scope to old claimId: {ask_requests[0]!r}"

    browser.close()

assert len(page_errors) == 0, f"Uncaught page errors: {page_errors}"
assert len(console_errors) == 0, f"Console errors: {console_errors}"
print("TRACK_C_UI_TEST_OK")
`;

    const result = await execFileAsync(
      "python3",
      ["-c", playwrightScript, server.launchUrl, projId, projTitle],
      { timeout: 60_000 },
    );
    assert.ok(
      result.stdout.includes("TRACK_C_UI_TEST_OK"),
      `Unexpected Playwright output:\n${result.stdout}\n${result.stderr}`,
    );
  });
});
