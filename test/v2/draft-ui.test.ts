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
import { AgentProgramUnavailable, type AgentProgram, type AgentRun } from "../../src/agent-programs/agent-program.ts";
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
import {
  addV2Sources,
  confirmV2ClaimWording,
  refreshV2QuestionAnswer,
  restoreV2Claim,
  saveV2SourceSamplingRecord,
  subscribeV2ProjectEvents,
  V2ApiError,
} from "../../src/renderer/v2/v2-api.ts";
import { computeTargetCheckRunHash } from "../../src/v2/evaluator.ts";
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
      primaryStatus: "observed",
      supportMode: "reported",
      measuredDataK: 0,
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
      primaryStatus: "observed",
      supportMode: "reported",
      measuredDataK: 0,
      supportingPassageCheckIds: ["chk-p1"],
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

    // 4. Conflicting papers (no overriding primary/replication data check) display "Papers disagree", NOT "Rejected".
    const conflictingPapers = makeUnitEvaluatedClaim({
      primaryStatus: "untested",
      predicates: { S: true, K: 1, D: false, F: false, T: false, R: false },
      hasPassageDisagreement: true,
      hasPapersDisagree: true,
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

    // 5. Conflicting papers WITH an overriding primary data contradiction display "Rejected".
    const papersPlusDataCon = makeUnitEvaluatedClaim({
      ...conflictingPapers,
      primaryStatus: "contradicted",
      predicates: { S: true, K: 1, D: true, F: false, T: false, R: false },
      hasPapersDisagree: false,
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
      if (process.env.REQUIRE_UI_TESTS === "1") {
        throw new Error("REQUIRE_UI_TESTS=1: dist/renderer/index.html is missing; run npm run build first.");
      }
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
      if (process.env.REQUIRE_UI_TESTS === "1") {
        throw new Error("REQUIRE_UI_TESTS=1: Python Playwright is not installed on this host.");
      }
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
      if (process.env.REQUIRE_UI_TESTS === "1") {
        throw new Error("REQUIRE_UI_TESTS=1: dist/renderer/index.html is missing; run npm run build first.");
      }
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
      if (process.env.REQUIRE_UI_TESTS === "1") {
        throw new Error("REQUIRE_UI_TESTS=1: Python Playwright is not installed on this host.");
      }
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
      if (process.env.REQUIRE_UI_TESTS === "1") {
        throw new Error("REQUIRE_UI_TESTS=1: dist/renderer/index.html is missing; run npm run build first.");
      }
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
      if (process.env.REQUIRE_UI_TESTS === "1") {
        throw new Error("REQUIRE_UI_TESTS=1: Python Playwright is not installed on this host.");
      }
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
      if (process.env.REQUIRE_UI_TESTS === "1") {
        throw new Error("REQUIRE_UI_TESTS=1: dist/renderer/index.html is missing; run npm run build first.");
      }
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
      if (process.env.REQUIRE_UI_TESTS === "1") {
        throw new Error("REQUIRE_UI_TESTS=1: Python Playwright is not installed on this host.");
      }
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

    # 4. Verify Needs rerun card shows direct Rerun button plus disabled Stress-test hint while its only primary check is stale,
    #    and clicking Rerun reruns live to Supported (42.5%) with Stress-test enabled!
    doc_tabs.get_by_role("tab", name="Findings (1)").click()
    stale_card.wait_for()
    assert "Needs rerun" in stale_card.inner_text()
    rerun_btn = stale_card.get_by_role("button", name="Rerun", exact=True)
    assert rerun_btn.is_visible()
    stale_stress_btn = stale_card.get_by_role("button", name="Stress-test", exact=True)
    assert stale_stress_btn.is_visible(), "Needs rerun finding with stale primary must show disabled Stress-test hint instead of hiding it"
    assert stale_stress_btn.is_disabled(), "Stress-test must be disabled while all primary checks are stale"
    assert "Rerun or replace the primary check first" in (stale_stress_btn.get_attribute("title") or "")
    rerun_btn.click()
    page.wait_for_function(
        "() => { const t = document.querySelector('#v2-claim-claim-stale')?.textContent || ''; return t.includes('Supported') && t.includes('42.5'); }",
        timeout=15000,
    )
    assert stale_card.get_by_role("button", name="Rerun", exact=True).count() == 0
    assert stale_stress_btn.is_enabled(), "Stress-test must become enabled once primary check is fresh"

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
      if (process.env.REQUIRE_UI_TESTS === "1") {
        throw new Error("REQUIRE_UI_TESTS=1: dist/renderer/index.html is missing; run npm run build first.");
      }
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
      if (process.env.REQUIRE_UI_TESTS === "1") {
        throw new Error("REQUIRE_UI_TESTS=1: Python Playwright is not installed on this host.");
      }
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
    const baseQ1Failed = makeStaleCheck("chk-q1-failed", "Broken Q1 check", FAILING_SCRIPT);
    const chkQ1Failed: Check = {
      ...baseQ1Failed,
      verdict: "failed",
      summary: "Script crashed during prior run.",
      result: undefined,
      lastRun: { ...baseQ1Failed.lastRun!, exitCode: 1 },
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
    err_text_1 = err_banner.inner_text().lower()
    assert "failed to run" in err_text_1 or "still failed" in err_text_1, f"Expected failure message, got {err_banner.inner_text()!r}"
    assert "intentional failure" in err_text_1, f"Expected stderr diagnostic, got {err_banner.inner_text()!r}"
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
    err_text_2 = err_banner.inner_text().lower()
    assert "parameter rerun failed" in err_text_2 or "still failed" in err_text_2, f"Expected rerun failure banner, got {err_banner.inner_text()!r}"
    assert "previous state and parameters were preserved" in err_text_2, f"Expected preserved-state guarantee, got {err_banner.inner_text()!r}"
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
unexpected_console_errors = [e for e in console_errors if "status of 422" not in e]
assert len(unexpected_console_errors) == 0, f"Console errors: {unexpected_console_errors}"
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
      if (process.env.REQUIRE_UI_TESTS === "1") {
        throw new Error("REQUIRE_UI_TESTS=1: dist/renderer/index.html is missing; run npm run build first.");
      }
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
      if (process.env.REQUIRE_UI_TESTS === "1") {
        throw new Error("REQUIRE_UI_TESTS=1: Python Playwright is not installed on this host.");
      }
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

  test("T6 v1.4 v2-api wrappers hit exact endpoints and surface V2ApiError diagnostics", async () => {
    const origFetch = globalThis.fetch;
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const mockState = {
      revision: 3,
      evaluated: {
        project: {
          schemaVersion: 1,
          id: "proj-1",
          title: "Test",
          question: "Q?",
          scopeNotes: "",
          requireBreakItForReplication: true,
          claims: [],
          checks: {},
          trackedChanges: [],
          createdAt: "2026-12-28T00:00:00.000Z",
          updatedAt: "2026-12-28T00:00:00.000Z",
        },
        claims: [],
        checkFreshness: {},
        pendingChanges: [],
        evaluatedAt: "2026-12-28T00:00:00.000Z",
      },
      draftMarkdown: "",
      sources: [],
      figures: [],
      activeRuns: [],
      autopilot: { isRunning: false, runsCompleted: 0, maxRuns: 10 },
    };

    try {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? init.body : undefined;
        calls.push({ url, method, ...(body !== undefined ? { body } : {}) });

        if (url.includes("/sampling-record")) {
          return new Response(
            JSON.stringify({
              record: {
                sourceFile: "lab1.csv",
                sourceHash: "abc123",
                sampledPopulation: "Lab 1",
                sampleIdSystem: "sample_id",
                cohortId: "lab-1",
                confirmedBy: "scientist",
                confirmedAt: "2026-12-28T00:00:00.000Z",
              },
              state: mockState,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/refresh-answer")) {
          return new Response(
            JSON.stringify({ state: mockState, clearedStaleReason: true }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/restore") || url.includes("/confirm-wording")) {
          return new Response(JSON.stringify(mockState), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({ error: "Script exited with code 1", stderrTail: "ZeroDivisionError: division by zero" }),
          { status: 422, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      const samplingRes = await saveV2SourceSamplingRecord("proj-1", "lab1.csv", {
        sourceHash: "abc123",
        sampledPopulation: "Lab 1",
        sampleIdSystem: "sample_id",
        sampleIdColumn: "sample_id",
        cohortId: "lab-1",
      });
      assert.equal(samplingRes.record.cohortId, "lab-1");

      const restoreRes = await restoreV2Claim("proj-1", "clm-1");
      assert.equal(restoreRes.revision, 3);

      const confirmRes = await confirmV2ClaimWording("proj-1", "clm-1", { expectedBasis: "w1:abc" });
      assert.equal(confirmRes.revision, 3);

      await assert.rejects(
        () => confirmV2ClaimWording("proj-1", "clm-1", { expectedBasis: "   " }),
        /expectedBasis is required/i,
      );

      const refreshRes = await refreshV2QuestionAnswer("proj-1", "q-1");
      assert.equal(refreshRes.clearedStaleReason, true);

      assert.deepEqual(
        calls.map((c) => `${c.method} ${c.url}`),
        [
          "PUT /api/v2/projects/proj-1/sources/lab1.csv/sampling-record",
          "POST /api/v2/projects/proj-1/claims/clm-1/restore",
          "POST /api/v2/projects/proj-1/claims/clm-1/confirm-wording",
          "POST /api/v2/projects/proj-1/questions/q-1/refresh-answer",
        ],
      );
      const sentSamplingBody = JSON.parse(calls[0]!.body!) as Record<string, unknown>;
      assert.equal(sentSamplingBody.sourceHash, "abc123");
      assert.equal(sentSamplingBody.sampleIdColumn, "sample_id");
      assert.equal(JSON.parse(calls[2]!.body!).expectedBasis, "w1:abc");

      // Verify V2ApiError preserves stderrTail diagnostic on non-OK response.
      await assert.rejects(
        () => addV2Sources("proj-1", ["/tmp/a.csv"]),
        (err: unknown) => {
          assert.ok(err instanceof V2ApiError);
          assert.equal(err.status, 422);
          assert.match(err.message, /Script exited with code 1/);
          assert.match(err.stderrTail ?? "", /ZeroDivisionError/);
          return true;
        },
      );
    } finally {
      globalThis.fetch = origFetch;
    }

    assert.equal(typeof subscribeV2ProjectEvents, "function");
  });

  test("T6 v1.4 UI hardening: copied-folder guard, sampling UI, dismiss/restore, wording confirm, out-of-date answer, web-off, rerun error, picker safety & clean prose", async (t: TestContext) => {
    const hasDistRenderer = await stat(path.join(DIST_RENDERER_FOLDER, "index.html")).then(
      (info) => info.isFile(),
      () => false,
    );
    if (!hasDistRenderer) {
      if (process.env.REQUIRE_UI_TESTS === "1") {
        throw new Error("REQUIRE_UI_TESTS=1: dist/renderer/index.html is missing; run npm run build first.");
      }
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
      if (process.env.REQUIRE_UI_TESTS === "1") {
        throw new Error("REQUIRE_UI_TESTS=1: Python Playwright is not installed on this host.");
      }
      t.skip("Python Playwright is not installed on this host");
      return;
    }

    const boardsFolder = path.join(root, "boards");
    const dataFolder = path.join(root, "data");
    await Promise.all([mkdir(boardsFolder), mkdir(dataFolder)]);
    await writeFile(path.join(dataFolder, "settings.json"), JSON.stringify({ theme: "light" }, null, 2), "utf8");

    const now = "2026-12-28T20:00:00.000Z";

    // 1. Seed a copied project folder (folder slug !== project.json.id) to verify idMismatch safety on Home + Workspace.
    const copiedFolderId = "copied-tr9-folder";
    const copiedDir = path.join(boardsFolder, copiedFolderId);
    await createProjectFolder(copiedDir, {
      id: "original-tr9-id",
      title: "Copied TR9 Study",
      question: "Does copied TR9 hold?",
      scopeNotes: "",
      createdAt: now,
      updatedAt: now,
    });
    await writeFile(path.join(copiedDir, "sources", "lab1_assay.csv"), LAB1_ASSAY_CSV, "utf8");

    // 2. Seed main v1.4 hardening project.
    const projId = "v14-hardening-study";
    const projTitle = "v1.4 Hardening Study";
    const projDir = path.join(boardsFolder, projId);
    await createProjectFolder(projDir, {
      id: projId,
      title: projTitle,
      question: "Does TR9 raise fluorescence without [MISSING: {{chk-missing:x}}] leaks?",
      scopeNotes: "",
      createdAt: now,
      updatedAt: now,
    });
    await writeFile(path.join(projDir, "sources", "lab1_assay.csv"), LAB1_ASSAY_CSV, "utf8");
    const lab1Hash = await sha256File(path.join(projDir, "sources", "lab1_assay.csv"));
    const priorPdfPath = path.join(projDir, "sources", "prior_tr9.pdf");
    await writeFile(priorPdfPath, "%PDF-1.4\n%%EOF\n", "utf8");
    const priorPdfHash = await sha256File(priorPdfPath);
    const lab1Unit = await extractCsvDataUnit(path.join(projDir, "sources", "lab1_assay.csv"), {
      unitColumn: "sample_id",
      unitKind: "global",
      cohortIds: ["lab1"],
    });

    const chk1: Check = {
      id: "chk-wt",
      kind: "data",
      title: "WT fluorescence check",
      role: "primary",
      verdict: "supports",
      summary: "WT fluorescence rose +42.5%.",
      dataUnit: lab1Unit,
      declaredInputs: ["lab1_assay.csv"],
      evidenceSourceKind: "measured",
      scriptPath: "checks/chk-wt/script.py",
      paramsPath: "checks/chk-wt/params.json",
      outDir: "checks/chk-wt/out",
      authoredBy: { actor: "agent", agentProgram: "Claude" },
      createdAt: now,
    };
    const chkRej: Check = {
      id: "chk-rej",
      kind: "data",
      title: "Contradicting check",
      role: "primary",
      verdict: "contradicts",
      summary: "Vehicle exceeded treated by 15%.",
      dataUnit: lab1Unit,
      declaredInputs: ["lab1_assay.csv"],
      evidenceSourceKind: "measured",
      result: { verdict: "contradicts", summary: "Vehicle exceeded treated by 15%.", metrics: { delta: -15 } },
      lastRun: {
        command: "python3",
        args: ["script.py"],
        pythonVersion: "3.12",
        scriptHash: "s-rej",
        paramsHash: "p-rej",
        inputHashes: { "lab1_assay.csv": lab1Hash },
        inputFileKinds: { "lab1_assay.csv": "tabular" },
        resultHash: "r-rej",
        exitCode: 0,
        durationMs: 12,
        ranAt: now,
      },
      authoredBy: { actor: "agent", agentProgram: "Claude" },
      createdAt: now,
    };
    const chkStaleBreakIt: Check = {
      id: "breakit-cutoff-sweep-stale1",
      kind: "data",
      title: "Cutoff sweep (fluorescence)",
      role: "break-it",
      verdict: "stale",
      summary: "Old cutoff sweep before target check changed.",
      targetCheckId: "chk-wt",
      targetCheckRunHash: "stale-target-run-hash",
      dataUnit: lab1Unit,
      declaredInputs: ["lab1_assay.csv"],
      evidenceSourceKind: "measured",
      result: {
        verdict: "supports",
        summary: "Old cutoff sweep before target check changed.",
        metrics: { pass_rate: 1 },
        details: { break_it_kind: "cutoff-sweep" },
      },
      lastRun: {
        command: "python3",
        args: ["script.py"],
        pythonVersion: "3.12",
        scriptHash: "s-sweep",
        paramsHash: "p-sweep",
        inputHashes: { "lab1_assay.csv": lab1Hash },
        inputFileKinds: { "lab1_assay.csv": "tabular" },
        resultHash: "r-sweep",
        exitCode: 0,
        durationMs: 12,
        ranAt: now,
      },
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };
    const chkStaleNegControl: Check = {
      id: "breakit-negative-control-stale1",
      kind: "data",
      title: "Negative control (fluorescence)",
      role: "break-it",
      verdict: "stale",
      summary: "Old negative control before target check changed.",
      targetCheckId: "chk-wt",
      targetCheckRunHash: "stale-target-run-hash",
      refutesClaimOnFailure: true,
      dataUnit: lab1Unit,
      declaredInputs: ["lab1_assay.csv"],
      evidenceSourceKind: "measured",
      result: {
        verdict: "supports",
        summary: "Old negative control before target check changed.",
        metrics: { control_ratio: 0.05 },
        details: { break_it_kind: "negative-control" },
      },
      lastRun: {
        command: "python3",
        args: ["script.py"],
        pythonVersion: "3.12",
        scriptHash: "s-negctl",
        paramsHash: "p-negctl",
        inputHashes: { "lab1_assay.csv": lab1Hash },
        inputFileKinds: { "lab1_assay.csv": "tabular" },
        resultHash: "r-negctl",
        exitCode: 0,
        durationMs: 12,
        ranAt: now,
      },
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };
    const chkPairedBreakIt: Check = {
      id: "breakit-label-perm-paired1",
      kind: "data",
      title: "Paired label permutation (fluorescence)",
      role: "break-it",
      verdict: "inconclusive",
      summary: "Pending execution",
      targetCheckId: "chk-wt",
      builtInBreakItKind: "label-permutation",
      dataUnit: lab1Unit,
      declaredInputs: ["lab1_assay.csv"],
      evidenceSourceKind: "measured",
      scriptPath: "checks/breakit-label-perm-paired1/script.py",
      paramsPath: "checks/breakit-label-perm-paired1/params.json",
      outDir: "checks/breakit-label-perm-paired1/out",
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };
    const chkPassageInconclusive: Check = {
      id: "chk-passage-inconclusive",
      kind: "passage",
      title: "Pilot TR9 excerpt (qualified)",
      role: "context",
      verdict: "inconclusive",
      summary: "Passage verdict downgraded to inconclusive.",
      dataUnit: {
        unitIds: [],
        inputHashes: [priorPdfHash],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: {},
      },
      declaredInputs: ["prior_tr9.pdf"],
      passage: {
        sourceFile: "prior_tr9.pdf",
        sourceHash: priorPdfHash,
        page: 4,
        quote: "TR9 fluorescence showed a modest rise.",
        surroundingContext:
          "Across three pilot plates, TR9 fluorescence showed a modest rise, though baseline drift was not controlled.",
        inconclusiveReason:
          "The cited excerpt omits the author's qualification that baseline drift was uncontrolled.",
      },
      authoredBy: { actor: "agent", agentProgram: "Claude" },
      createdAt: now,
    };

    const pairedPermStubScript = `import argparse, json
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--params", required=True)
parser.add_argument("--out", required=True)
args = parser.parse_args()
params = json.loads(Path(args.params).read_text(encoding="utf-8"))
out_dir = Path(args.out)
out_dir.mkdir(parents=True, exist_ok=True)
payload = {
    "verdict": "supports",
    "summary": f"Paired permutation held using unit_column={params.get('unit_column')}.",
    "metrics": {"perm_p": 0.01},
    "details": {"break_it_kind": "label-permutation"},
}
(out_dir / "result.json").write_text(json.dumps(payload), encoding="utf-8")
`;

    await writeCheckFiles(projDir, chk1, {
      script: WT_RISE_SCRIPT,
      params: { input_file: "lab1_assay.csv", scale: 1.0, min_rise_pct: 10.0 },
    });
    await writeCheckFiles(projDir, chkPairedBreakIt, {
      script: pairedPermStubScript,
      params: {
        input_csv: "lab1_assay.csv",
        condition_column: "condition",
        value_column: "fluorescence",
        unit_column: "sample_id",
        factor_columns: ["pH", "salinity"],
        n_permutations: 1000,
      },
    });

    let proj = await readProject(projDir);
    proj = {
      ...proj,
      answerSummary: "Prior TR9 summary (+42.5%) before dismissal.",
      questions: [
        {
          id: "q-1",
          text: "Does TR9 raise fluorescence without [MISSING: {{chk-missing:x}}] leaks?",
          answerSummary: "Prior TR9 summary (+42.5%) before dismissal.",
          answerStaleReason: "dismissed",
          createdAt: now,
          updatedAt: now,
        },
      ],
      checks: {
        "chk-wt": chk1,
        "chk-rej": chkRej,
        "breakit-cutoff-sweep-stale1": chkStaleBreakIt,
        "breakit-negative-control-stale1": chkStaleNegControl,
        "breakit-label-perm-paired1": chkPairedBreakIt,
        "chk-passage-inconclusive": chkPassageInconclusive,
      },
      claims: [
        {
          id: "claim-wording",
          text: "Edited wording: TR9 increases WT fluorescence by {{chk-wt:wt_rise_pct:.1f}}%.",
          questionIds: ["q-1"],
          evidence: [{ checkId: "chk-wt", role: "primary" }],
          textEditedAfterEvidenceAt: now,
          relevanceRole: "direct",
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-stale-breakit",
          text: "TR9 fluorescence increase is robust to cutoff choices.",
          questionIds: ["q-1"],
          evidence: [
            { checkId: "chk-wt", role: "primary" },
            { checkId: "breakit-cutoff-sweep-stale1", role: "break-it" },
            { checkId: "breakit-negative-control-stale1", role: "break-it" },
            { checkId: "breakit-label-perm-paired1", role: "break-it" },
          ],
          relevanceRole: "direct",
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-rejected-edited",
          text: "Edited rejected claim wording after checks ran.",
          questionIds: ["q-1"],
          evidence: [{ checkId: "chk-wt", role: "primary", direction: "opposite" }],
          textEditedAfterEvidenceAt: now,
          relevanceRole: "direct",
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-leak-hyp",
          text: "Untested hypothesis awaiting confirmatory assay.",
          questionIds: ["q-1"],
          evidence: [],
          needsData: "Needs [STALE: {{chk-wt:wt_rise_pct}}] and [MISSING: {{chk-missing:val}}] measurements.",
          relevanceRole: "direct",
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-passage-inconclusive",
          text: "Pilot TR9 report suggests a modest fluorescence rise.",
          questionIds: ["q-1"],
          evidence: [{ checkId: "chk-passage-inconclusive", role: "primary" }],
          relevanceRole: "background",
          authoredBy: { actor: "agent", agentProgram: "Claude" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-dismissed",
          text: "Dismissed finding that can be restored.",
          questionIds: ["q-1"],
          evidence: [{ checkId: "chk-wt", role: "primary" }],
          retiredAt: now,
          retiredKind: "dismissed",
          retiredReason: "Dismissed by scientist",
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-rejected-retired",
          text: "Retired rejected finding that cannot be restored.",
          questionIds: ["q-1"],
          evidence: [{ checkId: "chk-rej", role: "primary" }],
          retiredAt: now,
          retiredKind: "contradicted",
          retiredReason: "Contradicted by assay.",
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    };
    await writeProject(projDir, proj);
    const wtRun = await runSandboxedDataCheck(projDir, "chk-wt", { sandboxMode: "os" });
    assert.equal(wtRun.check.verdict, "supports");
    const projAfterWt = await readProject(projDir);
    projAfterWt.checks["breakit-label-perm-paired1"] = {
      ...projAfterWt.checks["breakit-label-perm-paired1"]!,
      targetCheckRunHash: computeTargetCheckRunHash(wtRun.check),
    };
    await writeProject(projDir, projAfterWt);
    const pairedPermRun = await runSandboxedDataCheck(projDir, "breakit-label-perm-paired1", { sandboxMode: "os" });
    assert.equal(pairedPermRun.check.verdict, "supports");

    await upsertRecommendedSources(projDir, [
      {
        id: "rec-direct-1",
        url: "https://example.org/tr9-followup.pdf",
        kind: "paper",
        title: "TR9 Direct Follow-Up Paper",
        reason: "Tests TR9 across a second lab.",
        host: "example.org",
        directFetchable: true,
        discoveredAt: now,
      },
    ]);

    let codexInstallCancelCount = 0;
    const codexInstallStub: AgentProgram = {
      name: "Codex",
      defaultChoice: { model: "gpt-5.4" },
      setup: {
        manualInstallCommand: "npm install -g @openai/codex",
        manualSignInCommand: "codex login",
        startInstall(callbacks) {
          callbacks.onUpdate({ phase: "running", message: "Installing Codex…" });
          let finish!: () => void;
          const done = new Promise<void>((resolve) => {
            finish = resolve;
          });
          return {
            done,
            async cancel() {
              codexInstallCancelCount += 1;
              finish();
            },
          };
        },
        startSignIn() {
          return { done: Promise.resolve(), async cancel() {} };
        },
      },
      async listModels() {
        throw new AgentProgramUnavailable("Codex", "not installed: codex was not found", "not-installed");
      },
      startRun() {
        return { done: Promise.resolve(), async stop() {} };
      },
    };

    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder: DIST_RENDERER_FOLDER,
      agentPrograms: [createIdleAgent("Claude", "claude-sonnet-4-6"), codexInstallStub],
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    const playwrightScript = `
import json, sys
from playwright.sync_api import sync_playwright

launch_url, copied_title, main_id, main_title, lab1_hash = sys.argv[1:6]
console_errors = []
page_errors = []
allow_boundary_errors = [False]
search_bodies = []
confirm_bodies = []
refresh_calls = []
restore_calls = []
sampling_bodies = []
setup_delete_calls = []
breakit_rerun_bodies = []
stale_breakit_param_calls = []
param_patch_bodies = []
main_root_get_count = [0]
captured_main_state = [None]
corrupt_for_boundary = [True]
inject_stale_sse_progress = [False]
simulate_sampling_409 = [False]
serve_refreshed_sampling_hash = [False]
simulate_breakit_409_mode = [None]
simulate_still_stale_param_rerun = [False]
fail_next_param_rerun = [True]
refresh_intercept_mode = ["real"]

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1280, "height": 800})
    page.on("pageerror", lambda err: None if allow_boundary_errors[0] else page_errors.append(str(err)))
    page.on(
        "console",
        lambda msg: None
        if (msg.type != "error" or allow_boundary_errors[0])
        else console_errors.append(msg.text),
    )

    # 1. Track DELETE calls on real Codex setup endpoint to verify outside click & Escape
    #    do NOT cancel active setup, while explicit Cancel DOES send DELETE.
    def track_setup_delete(route):
        if route.request.method == "DELETE":
            setup_delete_calls.append(route.request.url)
        route.continue_()

    page.route("**/api/agent-programs/Codex/setup/*", track_setup_delete)

    # Enrich GET /api/v2/projects with one synthetic summary to verify all live displayStatusCounts buckets
    # render non-overlapping counts without merging Replicated into Supported.
    def enrich_projects_list(route):
        if route.request.method == "GET":
            resp = route.fetch()
            try:
                rows = resp.json()
                if isinstance(rows, list):
                    rows.append({
                        "id": "home-bucket-counts-study",
                        "title": "Home Bucket Counts Study",
                        "question": "Do all live claim buckets render without double-counting?",
                        "claimCount": 8,
                        "findingCount": 5,
                        "statusCounts": {
                            "replicated": 2,
                            "observed": 1,
                            "fragile": 0,
                            "contradicted": 0,
                            "stale": 1,
                            "untested": 4,
                        },
                        "displayStatusCounts": {
                            "replicated": 2,
                            "supported": 1,
                            "reported": 0,
                            "fragile": 0,
                            "rejected": 0,
                            "needsRerun": 0,
                            "needsConfirmation": 1,
                            "papersDisagree": 0,
                            "needsData": 1,
                            "inconclusive": 0,
                            "untested": 3,
                        },
                        "pendingChangeCount": 0,
                        "sourceCount": 2,
                        "hasActiveRun": False,
                        "updatedAt": "2026-12-28T19:00:00.000Z",
                    })
                    route.fulfill(
                        status=resp.status,
                        content_type="application/json",
                        body=json.dumps(rows),
                    )
                    return
            except Exception:
                pass
            route.fulfill(response=resp)
            return
        route.continue_()

    page.route("**/api/v2/projects", enrich_projects_list)

    page.goto(launch_url, wait_until="networkidle")
    page.get_by_role("heading", name="New project", exact=True).wait_for()

    # 1b. Home displays non-overlapping counts from displayStatusCounts (including Needs data, Untested,
    #     Needs confirmation) and never adds Replicated into Supported.
    main_home_row = page.locator(".v2-project-row", has_text=main_title)
    main_home_row.wait_for()
    main_home_labels = main_home_row.locator(".v2-status-dot-label").all_inner_texts()
    assert "1 Supported" in main_home_labels, main_home_labels
    assert "1 Rejected" in main_home_labels, main_home_labels
    assert "1 Needs confirmation" in main_home_labels, main_home_labels
    assert "1 Needs data" in main_home_labels, main_home_labels

    buckets_home_row = page.locator(".v2-project-row", has_text="Home Bucket Counts Study")
    buckets_home_row.wait_for()
    buckets_home_labels = buckets_home_row.locator(".v2-status-dot-label").all_inner_texts()
    assert buckets_home_labels == [
        "2 Replicated",
        "1 Supported",
        "1 Needs confirmation",
        "1 Needs data",
        "3 Untested",
    ], f"Unexpected Home displayStatusCounts labels (must not merge Replicated into Supported): {buckets_home_labels!r}"

    # Picker close safety test on Home: start Codex install -> click outside -> reopen -> Escape -> reopen -> Cancel.
    page.locator(".v2-create-picker .picker-button").click()
    picker_dialog = page.get_by_role("dialog", name="Agent program, model and effort")
    picker_dialog.wait_for()
    picker_dialog.get_by_role("tab", name="Codex").click()
    picker_dialog.get_by_role("button", name="Install").click()
    picker_dialog.get_by_text("Installing Codex…").wait_for()
    # Click outside the picker popover: closes popover WITHOUT sending DELETE.
    page.get_by_role("heading", name="New project", exact=True).click()
    picker_dialog.wait_for(state="detached")
    assert len(setup_delete_calls) == 0, f"Outside click must not cancel active setup: {setup_delete_calls!r}"
    # Reopen picker -> still focused on Codex with active install!
    page.locator(".v2-create-picker .picker-button").click()
    picker_dialog.wait_for()
    picker_dialog.get_by_text("Installing Codex…").wait_for()
    # Press Escape -> closes popover WITHOUT sending DELETE.
    page.keyboard.press("Escape")
    picker_dialog.wait_for(state="detached")
    assert len(setup_delete_calls) == 0, f"Escape must not cancel active setup: {setup_delete_calls!r}"
    # Reopen picker -> click explicit Cancel -> sends DELETE.
    page.locator(".v2-create-picker .picker-button").click()
    picker_dialog.wait_for()
    picker_dialog.get_by_role("button", name="Cancel", exact=True).click()
    page.wait_for_timeout(150)
    assert len(setup_delete_calls) == 1, f"Explicit Cancel must send DELETE once: {setup_delete_calls!r}"
    page.keyboard.press("Escape")
    picker_dialog.wait_for(state="detached")

    # 2. Copied-folder idMismatch safety on Home + Workspace.
    copied_row = page.locator(".v2-project-row", has_text=copied_title)
    copied_row.wait_for()
    copied_row_text = copied_row.inner_text()
    assert "Folder ID mismatch" in copied_row_text
    assert "project.json" in copied_row_text
    assert "another unique ID" not in copied_row_text, f"Stale misleading copy guidance on Home: {copied_row_text!r}"
    assert "rename the folder" in copied_row_text
    copied_delete_btn = copied_row.get_by_role("button", name=f"Delete {copied_title}")
    assert copied_delete_btn.is_disabled(), "Delete button must be disabled for copied folders with idMismatch"

    # Open copied folder -> workspace loads cleanly (adoptState matches folderId) and shows read-only mismatch banner.
    copied_row.locator(".v2-project-row-main").click()
    mismatch_banner = page.locator(".v2-mismatch-banner")
    mismatch_banner.wait_for(timeout=10000)
    mismatch_banner_text = mismatch_banner.inner_text()
    assert "Copied project folder — read-only mode" in mismatch_banner_text
    assert "copied-tr9-folder" in mismatch_banner_text
    assert "original-tr9-id" in mismatch_banner_text
    assert "another unique ID" not in mismatch_banner_text, f"Stale misleading copy guidance in Workspace: {mismatch_banner_text!r}"
    assert "rename the folder" in mismatch_banner_text
    assert page.locator(".v2-topbar-btn", has_text="Full Auto").is_disabled()
    page.get_by_role("button", name="Back to projects").click()
    page.get_by_role("heading", name="New project", exact=True).wait_for()

    # 3. Instrument requests on main hardening project (including ErrorBoundary trigger,
    #    Refresh Answer, Sampling 409, and SSE out-of-order progress filtering).
    def track_main_root(route):
        req = route.request
        if req.method == "GET" and corrupt_for_boundary[0]:
            corrupt_for_boundary[0] = False
            route.fulfill(
                status=200,
                content_type="application/json",
                body=json.dumps({
                    "revision": 1,
                    "evaluated": {
                        "project": {"id": main_id, "title": main_title, "checks": {}, "claims": []},
                        "claims": None,
                        "checkFreshness": {},
                        "pendingChanges": [],
                        "evaluatedAt": "2026-12-28T20:00:00.000Z",
                    },
                    "draftMarkdown": "",
                    "sources": [],
                    "figures": [],
                    "activeRuns": [],
                    "autopilot": {"isRunning": False, "runsCompleted": 0, "maxRuns": 5},
                }),
            )
            return
        if req.method == "GET":
            main_root_get_count[0] += 1
            resp = route.fetch()
            try:
                payload = resp.json()
                if serve_refreshed_sampling_hash[0] and isinstance(payload, dict):
                    for src in payload.get("sources") or []:
                        if isinstance(src, dict) and src.get("name") == "lab1_assay.csv":
                            src["sha256"] = "refreshed-hash-after-409"
                            cols = list(src.get("columns") or [])
                            if "new_sample_id" not in cols:
                                cols.append("new_sample_id")
                            src["columns"] = cols
                captured_main_state[0] = payload
                if serve_refreshed_sampling_hash[0]:
                    route.fulfill(
                        status=resp.status,
                        content_type="application/json",
                        body=json.dumps(payload),
                    )
                    return
            except Exception:
                pass
            route.fulfill(response=resp)
            return
        route.continue_()

    def track_main_requests(route):
        req = route.request
        url = req.url
        if req.method == "GET" and url.endswith("/events"):
            if allow_boundary_errors[0]:
                route.fulfill(status=200, content_type="text/event-stream", body=": keepalive\\n\\n")
                return
            if inject_stale_sse_progress[0] and captured_main_state[0] is not None:
                inject_stale_sse_progress[0] = False
                base_state = json.loads(json.dumps(captured_main_state[0]))
                high_rev = int(base_state.get("revision", 1)) + 20
                base_state["revision"] = high_rev
                base_state["activeRuns"] = [{
                    "id": "run-fresh-sse",
                    "kind": "ask",
                    "label": "Checking fresh state",
                    "agentProgram": "Claude",
                    "model": "claude-sonnet-4-6",
                    "startedAt": "2026-12-28T20:00:00.000Z",
                    "progress": "Comparing replication cohorts",
                }]
                stale_progress = {
                    "runId": "run-stale-sse",
                    "revision": high_rev - 5,
                    "activeRuns": [{
                        "id": "run-stale-sse",
                        "kind": "ask",
                        "label": "Stale older run",
                        "agentProgram": "Claude",
                        "model": "claude-sonnet-4-6",
                        "startedAt": "2026-12-28T20:00:00.000Z",
                        "progress": "Stale older progress should be dropped",
                    }],
                }
                sse_body = (
                    f"event: state\\ndata: {json.dumps(base_state)}\\n\\n"
                    f"event: progress\\ndata: {json.dumps(stale_progress)}\\n\\n"
                )
                route.fulfill(status=200, content_type="text/event-stream", body=sse_body)
                return
            route.continue_()
            return
        if req.method == "POST" and url.endswith("/search"):
            search_bodies.append(json.loads(req.post_data or "{}"))
            route.continue_()
            return
        if req.method == "POST" and url.endswith("/confirm-wording"):
            confirm_bodies.append(json.loads(req.post_data or "{}"))
            resp = route.fetch()
            try:
                body_json = resp.json()
                captured_main_state[0] = body_json.get("state", body_json) if isinstance(body_json, dict) else body_json
            except Exception:
                pass
            route.fulfill(response=resp)
            return
        if req.method == "PATCH" and "/checks/breakit-" in url and "/params" in url:
            if simulate_still_stale_param_rerun[0] == "stale" and captured_main_state[0] is not None:
                stale_state = json.loads(json.dumps(captured_main_state[0]))
                wt_chk = stale_state["evaluated"]["project"]["checks"].get("chk-wt")
                if isinstance(wt_chk, dict):
                    wt_chk.pop("design", None)
                paired_chk = stale_state["evaluated"]["project"]["checks"]["breakit-label-perm-paired1"]
                paired_chk["verdict"] = "stale"
                stale_state["evaluated"]["checkFreshness"]["breakit-label-perm-paired1"] = {
                    "checkId": "breakit-label-perm-paired1",
                    "isStale": True,
                    "reasons": ['Target check "chk-wt" changed since this dependent check ran'],
                }
                route.fulfill(
                    status=200,
                    content_type="application/json",
                    body=json.dumps({
                        "state": stale_state,
                        "diff": {
                            "statusTransitions": [],
                            "addedCheckIds": [],
                            "newBreakItSummaries": [],
                            "newPendingChangeIds": [],
                        },
                        "check": paired_chk,
                    }),
                )
                return
            if simulate_still_stale_param_rerun[0] == "restore-fresh" and captured_main_state[0] is not None:
                fresh_state = json.loads(json.dumps(captured_main_state[0]))
                paired_chk = fresh_state["evaluated"]["project"]["checks"]["breakit-label-perm-paired1"]
                route.fulfill(
                    status=200,
                    content_type="application/json",
                    body=json.dumps({
                        "state": fresh_state,
                        "diff": {
                            "statusTransitions": [],
                            "addedCheckIds": [],
                            "newBreakItSummaries": [],
                            "newPendingChangeIds": [],
                        },
                        "check": paired_chk,
                    }),
                )
                return
            stale_breakit_param_calls.append(url)
            route.continue_()
            return
        if req.method == "POST" and "/claims/claim-stale-breakit/break-it" in url:
            req_body = json.loads(req.post_data or "{}")
            if simulate_breakit_409_mode[0] == "inactive-target-400":
                route.fulfill(
                    status=400,
                    content_type="application/json",
                    body=json.dumps({
                        "error": 'Target check "chk-wt" is not an active primary/replication check on finding "claim-stale-breakit".',
                    }),
                )
                return
            if simulate_breakit_409_mode[0] == "missing-target":
                route.fulfill(
                    status=409,
                    content_type="application/json",
                    body=json.dumps({
                        "error": 'Break-It parameters do not match current target check "chk-wt" (target check is missing or has not run). Replan against the updated target design.',
                    }),
                )
                return
            if simulate_breakit_409_mode[0] == "no-structured-design":
                route.fulfill(
                    status=409,
                    content_type="application/json",
                    body=json.dumps({
                        "error": 'Break-It parameters do not match current target check "chk-wt" (Target check has no structured design). Replan against the updated target design.',
                    }),
                )
                return
            breakit_rerun_bodies.append(req_body)
            if captured_main_state[0] is not None:
                repl_state = json.loads(json.dumps(captured_main_state[0]))
                old_id = req_body.get("supersedesCheckId") or "breakit-cutoff-sweep-stale1"
                new_id = f"{old_id}-repl1"
                old_chk = repl_state["evaluated"]["project"]["checks"][old_id]
                new_chk = json.loads(json.dumps(old_chk))
                new_chk["id"] = new_id
                new_chk["verdict"] = "supports"
                new_chk["supersedesCheckId"] = old_id
                repl_state["evaluated"]["project"]["checks"][new_id] = new_chk
                repl_state["evaluated"]["checkFreshness"][new_id] = {"checkId": new_id, "isStale": False, "reasons": []}
                for ec in repl_state["evaluated"]["claims"]:
                    if ec["claim"]["id"] == "claim-stale-breakit":
                        ec["claim"]["evidence"].append({"checkId": new_id, "role": "break-it"})
                        superseded = list(ec.get("supersededCheckIds") or [])
                        if old_id not in superseded:
                            superseded.append(old_id)
                        ec["supersededCheckIds"] = superseded
                        if (
                            "breakit-cutoff-sweep-stale1" in superseded
                            and "breakit-negative-control-stale1" in superseded
                        ):
                            ec["primaryStatus"] = "observed"
                            ec["predicates"]["T"] = False
                            ec["predicates"]["R"] = True
                            ec["staleReasons"] = []
                captured_main_state[0] = repl_state
                route.fulfill(status=200, content_type="application/json", body=json.dumps(repl_state))
                return
            route.continue_()
            return
        if req.method == "POST" and url.endswith("/restore"):
            restore_calls.append(url)
            route.continue_()
            return
        if req.method == "PUT" and "/sampling-record" in url:
            if simulate_sampling_409[0]:
                simulate_sampling_409[0] = False
                serve_refreshed_sampling_hash[0] = True
                route.fulfill(
                    status=409,
                    content_type="application/json",
                    body=json.dumps({
                        "error": 'Source "lab1_assay.csv" on disk has changed (expected SHA-256 old, found new).',
                    }),
                )
                return
            req_body = json.loads(req.post_data or "{}")
            sampling_bodies.append(req_body)
            if req_body.get("sourceHash") == "refreshed-hash-after-409" and captured_main_state[0] is not None:
                serve_refreshed_sampling_hash[0] = False
                refreshed_record = {
                    "sourceHash": "refreshed-hash-after-409",
                    "cohortId": req_body.get("cohortId"),
                    "sampledPopulation": req_body.get("sampledPopulation"),
                    "sampleIdSystem": req_body.get("sampleIdSystem"),
                    "sampleIdColumn": req_body.get("sampleIdColumn"),
                    "confirmedAt": "2026-12-28T20:05:00.000Z",
                }
                next_state = json.loads(json.dumps(captured_main_state[0]))
                next_state.setdefault("sourceSamplingRecords", {})["lab1_assay.csv"] = refreshed_record
                for src in next_state.get("sources") or []:
                    if isinstance(src, dict) and src.get("name") == "lab1_assay.csv":
                        src["samplingRecord"] = refreshed_record
                captured_main_state[0] = next_state
                route.fulfill(
                    status=200,
                    content_type="application/json",
                    body=json.dumps({"record": refreshed_record, "state": next_state}),
                )
                return
            route.continue_()
            return
        if req.method == "POST" and url.endswith("/refresh-answer"):
            refresh_calls.append(url)
            mode = refresh_intercept_mode[0]
            if mode == "real":
                resp = route.fetch()
                try:
                    payload = resp.json()
                    if isinstance(payload, dict) and isinstance(payload.get("state"), dict):
                        captured_main_state[0] = payload["state"]
                except Exception:
                    pass
                route.fulfill(response=resp)
                return
            if mode == "stale-changed" and captured_main_state[0] is not None:
                stale_state = json.loads(json.dumps(captured_main_state[0]))
                stale_state["staleQuestionAnswerIds"] = ["q-1"]
                for q in stale_state.get("questions", []) or []:
                    if q.get("id") == "q-1":
                        q["answerStaleReason"] = "edited"
                for q in stale_state.get("evaluated", {}).get("project", {}).get("questions", []) or []:
                    if q.get("id") == "q-1":
                        q["answerStaleReason"] = "edited"
                route.fulfill(
                    status=200,
                    content_type="application/json",
                    body=json.dumps({"state": stale_state, "clearedStaleReason": False}),
                )
                return
            if mode == "success" and captured_main_state[0] is not None:
                fresh_state = json.loads(json.dumps(captured_main_state[0]))
                fresh_summary = "Refreshed TR9 summary (+42.5%) after review."
                fresh_state["answerSummary"] = fresh_summary
                fresh_state["staleQuestionAnswerIds"] = []
                fresh_state["evaluated"]["project"]["answerSummary"] = fresh_summary
                for q in fresh_state.get("questions", []) or []:
                    if q.get("id") == "q-1":
                        q["answerSummary"] = fresh_summary
                        q.pop("answerStaleReason", None)
                for q in fresh_state.get("evaluated", {}).get("project", {}).get("questions", []) or []:
                    if q.get("id") == "q-1":
                        q["answerSummary"] = fresh_summary
                        q.pop("answerStaleReason", None)
                route.fulfill(
                    status=200,
                    content_type="application/json",
                    body=json.dumps({"state": fresh_state, "clearedStaleReason": True}),
                )
                return
            route.continue_()
            return
        route.continue_()

    page.route(f"**/api/v2/projects/{main_id}", track_main_root)
    page.route(f"**/api/v2/projects/{main_id}/**", track_main_requests)

    # 3-pre. ErrorBoundary catches a render crash on first open and recovers cleanly on Reload view click.
    allow_boundary_errors[0] = True
    page.locator(".v2-project-row-main", has_text=main_title).click()
    error_boundary = page.locator(".v2-error-boundary")
    error_boundary.wait_for(timeout=10000)
    assert "Something went wrong in this view" in error_boundary.inner_text()
    allow_boundary_errors[0] = False
    error_boundary.get_by_role("button", name="Reload view", exact=True).click()
    error_boundary.wait_for(state="detached", timeout=10000)
    page.locator("#v2-claim-claim-wording").wait_for(timeout=10000)

    # 3a. Clean prose: no raw [STALE: or [MISSING: or {{ leaks in Question, Answer, Findings, Hypotheses.
    workspace_text = page.locator(".v2-workspace").inner_text()
    for leaked in ["[STALE:", "[MISSING:", "{{"]:
        assert leaked not in workspace_text, f"Leaked raw marker {leaked!r} in workspace: {workspace_text!r}"
    assert "[value unavailable]" in page.locator(".v2-doc-question").inner_text()

    # 3b. Out-of-date Answer stays visible with Out of date badge + Refresh Answer button actually sends refresh,
    #     surfaces errors & findings-changed warning notices, and updates cleanly on success.
    answer_card = page.locator(".v2-answer-card")
    answer_card.wait_for()
    assert "Prior TR9 summary (+42.5%) before dismissal." in answer_card.inner_text()
    assert answer_card.locator(".v2-answer-stale-badge", has_text="Out of date").is_visible()
    refresh_btn = answer_card.get_by_role("button", name="Refresh Answer")
    assert refresh_btn.is_visible() and refresh_btn.is_enabled()

    # First click hits the real server (idle agent fails synthesis -> visible error banner while preserving prior answer).
    refresh_intercept_mode[0] = "real"
    refresh_btn.click()
    error_banner = page.locator(".v2-error-banner")
    error_banner.wait_for(timeout=10000)
    assert len(refresh_calls) == 1
    assert "Prior TR9 summary (+42.5%) before dismissal." in answer_card.inner_text()
    error_banner.get_by_role("button", name="Dismiss", exact=True).click()

    # Second click verifies warning toast when findings changed during refresh (answer remains stale).
    refresh_intercept_mode[0] = "stale-changed"
    refresh_btn.click()
    warn_toast = page.locator(".v2-status-toast--warning")
    warn_toast.wait_for(timeout=10000)
    assert "still out of date" in warn_toast.inner_text().lower()
    assert len(refresh_calls) == 2

    # Third click verifies clean refresh updates Answer text, clears Out of date badge, and shows success toast.
    refresh_intercept_mode[0] = "success"
    refresh_btn.click()
    page.wait_for_function(
        "() => document.querySelector('.v2-answer-card')?.innerText?.includes('Refreshed TR9 summary (+42.5%) after review.') === true",
        timeout=10000,
    )
    assert answer_card.locator(".v2-answer-stale-badge").count() == 0
    assert "Refreshed answer." in page.locator(".v2-status-toast").inner_text()
    assert len(refresh_calls) == 3

    # 3c. Needs confirmation shows linked checks summary, disables Confirm matches checks during unsaved inline edit,
    #     then re-enables and passes expectedBasis after save; Rejected-on-earlier-wording note stays visible.
    wording_card = page.locator("#v2-claim-claim-wording")
    assert "Needs confirmation" in wording_card.inner_text()
    assert wording_card.get_by_role("button", name="Rerun", exact=True).count() == 0
    confirm_banner = wording_card.locator(".v2-wording-confirm-banner")
    confirm_banner.wait_for()
    assert "WT fluorescence check" in confirm_banner.inner_text()
    assert "supports" in confirm_banner.inner_text().lower()

    # Open EvidenceDrawer on claim-wording BEFORE confirming it -> verify linked checks summary,
    # and clicking Edit disables Confirm matches checks with save-first hint, then Cancel re-enables it.
    wording_card.locator(".v2-claim-prose").click()
    drawer_page = page.locator("section.v2-detail-page")
    drawer_page.wait_for()
    drawer_confirm_banner = drawer_page.locator(".v2-wording-confirm-banner")
    drawer_confirm_banner.wait_for()
    assert "WT fluorescence check" in drawer_confirm_banner.inner_text()
    assert "supports" in drawer_confirm_banner.inner_text().lower()
    drawer_confirm_btn = drawer_confirm_banner.get_by_role("button", name="Confirm matches checks", exact=True)
    assert drawer_confirm_btn.is_enabled(), "Confirm matches checks in EvidenceDrawer must be enabled before editing"
    drawer_page.locator(".v2-detail-header").get_by_role("button", name="Edit", exact=True).click()
    drawer_edit_textarea = drawer_page.get_by_label("Edit finding statement")
    drawer_edit_textarea.wait_for()
    assert drawer_confirm_btn.is_disabled(), "Confirm matches checks in EvidenceDrawer must be disabled while editing"
    assert "Save your wording edit first" in (drawer_confirm_btn.get_attribute("title") or "")
    assert "Save your wording edit first" in drawer_confirm_banner.inner_text()
    drawer_page.locator(".v2-detail-inline-form").get_by_role("button", name="Cancel", exact=True).click()
    drawer_edit_textarea.wait_for(state="detached")
    assert drawer_confirm_btn.is_enabled(), "Confirm matches checks in EvidenceDrawer must re-enable after Cancel"
    drawer_page.get_by_role("button", name="Back", exact=True).click()
    drawer_page.wait_for(state="detached")
    wording_card.wait_for()

    # Open inline edit -> Confirm matches checks must be disabled with save-first hint.
    wording_card.get_by_role("button", name="Edit", exact=True).click()
    edit_textarea = wording_card.get_by_label("Edit finding prose")
    edit_textarea.wait_for()
    edit_textarea.fill("Edited wording v2: TR9 increases WT fluorescence by {{chk-wt:wt_rise_pct:.1f}}%.")
    confirm_btn = wording_card.get_by_role("button", name="Confirm matches checks", exact=True)
    assert confirm_btn.is_disabled(), "Confirm matches checks must be disabled while an unsaved inline edit is open"
    assert "Save your wording edit first" in (confirm_btn.get_attribute("title") or "")
    assert "Save your wording edit first" in confirm_banner.inner_text()

    # Save inline edit -> Confirm matches checks becomes enabled and sends expectedBasis.
    wording_card.get_by_role("button", name="Save", exact=True).click()
    edit_textarea.wait_for(state="detached", timeout=10000)
    assert confirm_btn.is_enabled(), "Confirm matches checks must be enabled after saving inline edit"
    confirm_btn.click()
    page.wait_for_function(
        "() => document.querySelector('#v2-claim-claim-wording')?.innerText?.includes('Supported') === true",
        timeout=10000,
    )
    assert len(confirm_bodies) == 1 and str(confirm_bodies[0].get("expectedBasis", "")).startswith("w1:")

    rej_edited_card = page.locator("#v2-claim-claim-rejected-edited")
    assert "Rejected" in rej_edited_card.inner_text()
    assert "earlier wording" in rej_edited_card.inner_text().lower()

    # 3c-2. Clicking Rerun on stale deterministic break-it checks distinguishes HTTP 400 inactive/replaced target,
    #       HTTP 409 missing/unrun target, and HTTP 409 no structured design recovery guidance, blocks clearing
    #       unit_column or factor_columns on a paired stress test with zero PATCH /params calls, and otherwise routes
    #       through POST /break-it with deterministicKind, targetCheckId, supersedesCheckId, and refutesClaimOnFailure
    #       (without stale params).
    stale_bi_card = page.locator("#v2-claim-claim-stale-breakit")
    stale_bi_card.wait_for()
    stale_rerun_btn = stale_bi_card.get_by_role("button", name="Rerun", exact=True)
    stale_rerun_btn.wait_for(timeout=10000)
    stale_bi_stress_btn = stale_bi_card.get_by_role("button", name="Stress-test", exact=True)
    assert stale_bi_stress_btn.is_visible(), "Needs rerun finding with a fresh measured primary check must still show Stress-test"
    assert stale_bi_stress_btn.is_enabled(), "Stress-test must be enabled when a fresh measured primary check exists"

    expected_replaced_or_missing_guidance = (
        "The primary check this stress test audits was replaced, removed, or has not run yet. "
        "If the finding cites live values from the old check, click Use this on the proposed wording update first, "
        "then click Use this to accept the proposed removal of this obsolete stress test, "
        "and click Stress-test to run fresh stress tests on the current primary check."
    )
    expected_structure_changed_guidance = (
        "The primary check's parameters changed and no longer have a structured design. "
        "Ask for a new analysis on this finding, click Use this on the proposed wording update first "
        "if the finding cites live values from the old check, click Use this to accept the proposed removal "
        "of the obsolete check and stress test, and then click Stress-test to run fresh stress tests."
    )

    simulate_breakit_409_mode[0] = "inactive-target-400"
    stale_rerun_btn.click()
    breakit_err_banner = page.locator(".v2-error-banner")
    breakit_err_banner.wait_for(timeout=10000)
    inactive_400_text = breakit_err_banner.inner_text()
    assert expected_replaced_or_missing_guidance in inactive_400_text, (
        f"Unexpected 400 inactive-target guidance: {inactive_400_text!r}"
    )
    assert "structure" not in inactive_400_text.lower(), (
        f"Inactive-target 400 must not say structure changed: {inactive_400_text!r}"
    )
    breakit_err_banner.get_by_role("button", name="Dismiss", exact=True).click()
    breakit_err_banner.wait_for(state="detached")

    simulate_breakit_409_mode[0] = "missing-target"
    stale_rerun_btn.click()
    breakit_err_banner.wait_for(timeout=10000)
    missing_409_text = breakit_err_banner.inner_text()
    assert expected_replaced_or_missing_guidance in missing_409_text, (
        f"Unexpected 409 missing-target guidance: {missing_409_text!r}"
    )
    assert "structure" not in missing_409_text.lower(), (
        f"Missing-target 409 must not say structure changed: {missing_409_text!r}"
    )
    breakit_err_banner.get_by_role("button", name="Dismiss", exact=True).click()
    breakit_err_banner.wait_for(state="detached")

    simulate_breakit_409_mode[0] = "no-structured-design"
    stale_rerun_btn.click()
    breakit_err_banner.wait_for(timeout=10000)
    design_409_text = breakit_err_banner.inner_text()
    assert expected_structure_changed_guidance in design_409_text, (
        f"Unexpected 409 no-structured-design guidance: {design_409_text!r}"
    )
    breakit_err_banner.get_by_role("button", name="Dismiss", exact=True).click()
    breakit_err_banner.wait_for(state="detached")
    simulate_breakit_409_mode[0] = None

    # Open EvidenceDrawer on claim-stale-breakit -> paired stress test has unit_column="sample_id" and
    # factor_columns=["pH", "salinity"]; clearing unit_column to "" or factor_columns to [] / "" must block
    # submit with an inline validation error and send ZERO PATCH /params calls!
    stale_bi_card.locator(".v2-claim-prose").click()
    bi_drawer = page.locator("section.v2-detail-page")
    bi_drawer.wait_for()
    drawer_bi_stress_btn = bi_drawer.locator(".v2-detail-header .v2-row-actions").get_by_role("button", name="Stress-test", exact=True)
    assert drawer_bi_stress_btn.is_visible() and drawer_bi_stress_btn.is_enabled(), (
        "EvidenceDrawer header must also show enabled Stress-test when Needs rerun finding has a fresh measured primary"
    )
    paired_section = bi_drawer.locator("#v2-check-breakit-label-perm-paired1")
    paired_section.wait_for()
    unit_col_input = paired_section.locator("#v2-param-breakit-label-perm-paired1-unit_column")
    unit_col_input.wait_for(timeout=10000)
    assert unit_col_input.input_value() == "sample_id", f"Expected unit_column='sample_id', got {unit_col_input.input_value()!r}"
    unit_col_input.fill("")
    paired_section.get_by_role("button", name="Rerun", exact=True).click()
    paired_err = paired_section.locator(".v2-rerun-error")
    paired_err.wait_for(timeout=10000)
    assert (
        'Cannot clear required structural parameter "unit_column" on a stress test. '
        "Restore a column name or run a new analysis."
    ) in paired_err.inner_text(), f"Unexpected unit_column clear validation error: {paired_err.inner_text()!r}"
    page.wait_for_timeout(150)
    assert len(stale_breakit_param_calls) == 0, f"Clearing unit_column must send ZERO PATCH /params requests: {stale_breakit_param_calls!r}"

    unit_col_input.fill("sample_id")
    factor_cols_input = paired_section.locator("#v2-param-breakit-label-perm-paired1-factor_columns")
    factor_cols_input.wait_for(timeout=10000)
    assert factor_cols_input.input_value() == '["pH","salinity"]', (
        f'Expected factor_columns=["pH","salinity"], got {factor_cols_input.input_value()!r}'
    )
    expected_factor_clear_err = (
        'Cannot clear required structural parameter "factor_columns" on a stress test. '
        "Restore declared factors or run a new analysis."
    )
    factor_cols_input.fill("[]")
    paired_section.get_by_role("button", name="Rerun", exact=True).click()
    paired_section.locator(".v2-rerun-error", has_text=expected_factor_clear_err).wait_for(timeout=10000)
    page.wait_for_timeout(150)
    assert len(stale_breakit_param_calls) == 0, (
        f"Clearing factor_columns to [] must send ZERO PATCH /params requests: {stale_breakit_param_calls!r}"
    )

    factor_cols_input.fill("[invalid")
    paired_section.get_by_role("button", name="Rerun", exact=True).click()
    paired_section.locator(".v2-rerun-error", has_text="must be valid JSON").wait_for(timeout=10000)
    factor_cols_input.fill("")
    paired_section.get_by_role("button", name="Rerun", exact=True).click()
    paired_section.locator(".v2-rerun-error", has_text=expected_factor_clear_err).wait_for(timeout=10000)
    page.wait_for_timeout(150)
    assert len(stale_breakit_param_calls) == 0, (
        f"Clearing factor_columns to empty string must send ZERO PATCH /params requests: {stale_breakit_param_calls!r}"
    )

    # Restore valid factor_columns and verify EvidenceDrawer does NOT announce "Rerun complete — updated live"
    # when PATCH /params returns a check that is still stale; it must explain what remains to be done,
    # then announce "Rerun complete — updated live" once a fresh response arrives.
    factor_cols_input.fill('["pH","salinity"]')
    simulate_still_stale_param_rerun[0] = "stale"
    paired_section.get_by_role("button", name="Rerun", exact=True).click()
    still_stale_notice = paired_section.locator(".v2-rerun-diff")
    still_stale_notice.wait_for(timeout=10000)
    still_stale_text = still_stale_notice.inner_text()
    assert "Check is still stale — action needed" in still_stale_text, (
        f"Expected still-stale heading in EvidenceDrawer notice, got: {still_stale_text!r}"
    )
    assert "Rerun complete" not in still_stale_text and "updated live" not in still_stale_text, (
        f"EvidenceDrawer must NOT announce completed/fresh update when check is still stale: {still_stale_text!r}"
    )
    assert "Use this" in still_stale_text and "Stress-test" in still_stale_text, (
        f"Expected actionable recovery guidance with Use this & Stress-test, got: {still_stale_text!r}"
    )
    assert "no longer has a structured design" in still_stale_text, (
        f"Expected explanation of missing structured design, got: {still_stale_text!r}"
    )
    simulate_still_stale_param_rerun[0] = "restore-fresh"
    paired_section.get_by_role("button", name="Rerun", exact=True).click()
    paired_section.locator(".v2-rerun-diff", has_text="Rerun complete — updated live").wait_for(timeout=10000)
    simulate_still_stale_param_rerun[0] = False

    bi_drawer.get_by_role("button", name="Back", exact=True).click()
    bi_drawer.wait_for(state="detached")
    stale_bi_card.wait_for()

    stale_rerun_btn.click()
    stale_rerun_btn.wait_for(state="detached", timeout=10000)
    assert "Supported" in stale_bi_card.inner_text()
    assert len(stale_breakit_param_calls) == 0, f"Stale deterministic break-it must not use PATCH /params: {stale_breakit_param_calls!r}"
    assert len(breakit_rerun_bodies) == 2, f"Expected 2 deterministic break-it rerun calls, got {breakit_rerun_bodies!r}"
    by_superseded = {b.get("supersedesCheckId"): b for b in breakit_rerun_bodies}
    sweep_req = by_superseded["breakit-cutoff-sweep-stale1"]
    assert sweep_req.get("mode") == "deterministic"
    assert sweep_req.get("deterministicKind") == "cutoff-sweep"
    assert sweep_req.get("sourceFile") == "lab1_assay.csv"
    assert sweep_req.get("targetCheckId") == "chk-wt"
    assert sweep_req.get("supersedesCheckId") == "breakit-cutoff-sweep-stale1"
    assert "params" not in sweep_req, f"Must omit stale params so server auto-replans: {sweep_req!r}"
    assert "refutesClaimOnFailure" not in sweep_req, f"Must omit refutesClaimOnFailure when absent: {sweep_req!r}"
    negctl_req = by_superseded["breakit-negative-control-stale1"]
    assert negctl_req.get("mode") == "deterministic"
    assert negctl_req.get("deterministicKind") == "negative-control"
    assert negctl_req.get("sourceFile") == "lab1_assay.csv"
    assert negctl_req.get("targetCheckId") == "chk-wt"
    assert negctl_req.get("supersedesCheckId") == "breakit-negative-control-stale1"
    assert negctl_req.get("refutesClaimOnFailure") is True, f"Must forward refutesClaimOnFailure=true: {negctl_req!r}"
    assert "params" not in negctl_req, f"Must omit stale params so server auto-replans: {negctl_req!r}"

    # 3d. Dismissed finding has Restore button; Rejected retired finding does NOT.
    retired_section = page.locator("details[data-section='rejected-dismissed']")
    retired_section.locator("summary").click()
    dismissed_card = retired_section.locator("#v2-claim-claim-dismissed")
    rejected_retired_card = retired_section.locator("#v2-claim-claim-rejected-retired")
    assert dismissed_card.get_by_role("button", name="Restore", exact=True).is_visible()
    assert rejected_retired_card.get_by_role("button", name="Restore", exact=True).count() == 0
    dismissed_card.get_by_role("button", name="Restore", exact=True).click()
    page.locator("#v2-claim-claim-dismissed").wait_for(timeout=10000)
    assert len(restore_calls) == 1

    # 3e. Web off disables recommendation Add & Sources Search online; toggling Web ON enables Search online with recommendOnly=true.
    page.locator(".v2-doc-tabs").get_by_role("tab", name="Papers & data (1)").click()
    rec_row = page.locator(".v2-recommendations-section .v2-rec-row", has_text="TR9 Direct Follow-Up Paper")
    rec_row.wait_for()
    assert rec_row.get_by_role("button", name="Add", exact=True).is_disabled(), "Recommendation Add must be disabled when Web is off"

    page.get_by_role("button", name="Sources").click()
    sources_panel = page.locator(".v2-sources-panel")
    sources_panel.wait_for()
    assert sources_panel.get_by_role("button", name="Search online").is_disabled(), "Sources Search online must be disabled when Web is off"
    assert sources_panel.locator(".v2-rec-row").get_by_role("button", name="Add", exact=True).is_disabled()

    # 3f. Sources sampling confirmation UI requires sampleIdColumn for tabular sources (no "None" option),
    #     sends captured sourceHash + sampleIdColumn, and surfaces a clear inline error on HTTP 409 when file changed on disk.
    sources_panel.get_by_role("button", name="Confirm sampling for lab1_assay.csv").click()
    sampling_form = sources_panel.locator(".v2-sampling-form")
    sampling_form.wait_for()
    sample_col_select = sampling_form.get_by_label("Sample ID column for lab1_assay.csv")
    sample_col_select.wait_for()
    col_options = sample_col_select.locator("option").all_inner_texts()
    assert "sample_id" in col_options and "condition" in col_options and "fluorescence" in col_options, col_options
    assert all("none" not in opt.lower() for opt in col_options), f"Tabular file must not allow None option: {col_options!r}"
    assert sample_col_select.input_value() == "", f"Tabular sampleIdColumn must start unselected: {sample_col_select.input_value()!r}"
    sampling_form.get_by_label("Cohort ID for lab1_assay.csv").fill("lab-1-cohort")
    sampling_form.get_by_label("Sampled population for lab1_assay.csv").fill("Independent Lab 1 WT cells")
    sampling_form.get_by_label("Sample ID system for lab1_assay.csv").fill("sample_id")
    # Trying to save without selecting a sampleIdColumn must be rejected with inline validation error and send no request.
    sampling_form.get_by_role("button", name="Save sampling", exact=True).click()
    missing_col_err = sampling_form.locator(".v2-inline-error")
    missing_col_err.wait_for(timeout=10000)
    assert "Select the sample ID column for this table." in missing_col_err.inner_text()
    assert len(sampling_bodies) == 0, f"Must not submit empty sampleIdColumn for tabular file: {sampling_bodies!r}"
    sample_col_select.select_option("sample_id")
    sampling_form.get_by_role("button", name="Save sampling", exact=True).click()
    sources_panel.locator(".v2-sampling-badge--confirmed", has_text="lab-1-cohort").wait_for(timeout=10000)
    assert len(sampling_bodies) == 1
    assert sampling_bodies[0].get("cohortId") == "lab-1-cohort"
    assert sampling_bodies[0].get("sourceHash") == lab1_hash
    assert sampling_bodies[0].get("sampleIdColumn") == "sample_id"

    # Reopen sampling form and verify HTTP 409 automatically refreshes GET /api/v2/projects/:id to load
    # the updated file hash + columns and allows saving with the refreshed hash.
    sources_panel.get_by_role("button", name="Edit sampling for lab1_assay.csv").click()
    sampling_form.wait_for()
    gets_before_sampling_409 = main_root_get_count[0]
    simulate_sampling_409[0] = True
    sampling_form.get_by_role("button", name="Save sampling", exact=True).click()
    sampling_inline_err = sampling_form.locator(".v2-inline-error")
    sampling_inline_err.wait_for(timeout=10000)
    assert (
        "This file changed on disk since you opened the form. "
        "The latest file version has been loaded — review the columns and save again."
    ) in sampling_inline_err.inner_text(), sampling_inline_err.inner_text()
    assert main_root_get_count[0] >= gets_before_sampling_409 + 1, (
        f"Expected automatic GET /api/v2/projects/:id after 409, got {main_root_get_count[0]} vs {gets_before_sampling_409}"
    )
    refreshed_col_options = sample_col_select.locator("option").all_inner_texts()
    assert "new_sample_id" in refreshed_col_options, f"Expected refreshed columns after 409: {refreshed_col_options!r}"
    sample_col_select.select_option("new_sample_id")
    sampling_form.get_by_role("button", name="Save sampling", exact=True).click()
    sampling_form.wait_for(state="detached", timeout=10000)
    assert len(sampling_bodies) == 2
    assert sampling_bodies[1].get("sourceHash") == "refreshed-hash-after-409"
    assert sampling_bodies[1].get("sampleIdColumn") == "new_sample_id"

    # Toggle Web ON -> Search online enabled & passes recommendOnly: true.
    page.locator(".v2-ask-bar .v2-web-pill").click()
    page.wait_for_function("() => document.querySelector('.v2-ask-bar .v2-web-pill')?.getAttribute('aria-pressed') === 'true'", timeout=10000)
    assert sources_panel.get_by_role("button", name="Search online").is_enabled()
    sources_panel.get_by_role("button", name="Search online").click()
    page.wait_for_timeout(400)
    assert len(search_bodies) >= 1 and search_bodies[0].get("recommendOnly") is True
    page.get_by_role("button", name="Close Sources panel").click()
    sources_panel.wait_for(state="detached")

    # 3g. Hypotheses tab clean prose (no [STALE: or [MISSING: leaks), plus inconclusive passage check
    #     displays BOTH .v2-passage-context (surroundingContext) and .v2-passage-inconclusive-reason (inconclusiveReason).
    page.locator("#v2-doc-tab-hypotheses").click()
    hyp_text = page.locator("#v2-claim-claim-leak-hyp").inner_text()
    assert "[STALE:" not in hyp_text and "[MISSING:" not in hyp_text and "{{" not in hyp_text
    assert "[needs rerun]" in hyp_text and "[value unavailable]" in hyp_text

    page.locator("#v2-claim-claim-passage-inconclusive .v2-claim-prose").click()
    passage_drawer = page.locator("section.v2-detail-page")
    passage_drawer.wait_for()
    passage_card = passage_drawer.locator("#v2-check-chk-passage-inconclusive")
    passage_card.wait_for()
    passage_ctx = passage_card.locator(".v2-passage-context")
    passage_ctx.wait_for()
    assert "Surrounding context on p. 4" in passage_ctx.inner_text(), passage_ctx.inner_text()
    assert (
        "Across three pilot plates, TR9 fluorescence showed a modest rise, though baseline drift was not controlled."
        in passage_ctx.inner_text()
    ), passage_ctx.inner_text()
    passage_inc_note = passage_card.locator(".v2-passage-inconclusive-reason[role='note']")
    passage_inc_note.wait_for()
    assert (
        "The cited excerpt omits the author's qualification that baseline drift was uncontrolled."
        in passage_inc_note.inner_text()
    ), passage_inc_note.inner_text()
    passage_drawer.get_by_role("button", name="Back", exact=True).click()
    passage_drawer.wait_for(state="detached")
    page.locator("#v2-doc-tab-findings").click()

    # 3h. EvidenceDrawer sends ONLY changed parameter keys in PATCH /params, shows inline error on failure
    #     while keeping prior verified result & figure intact, syncs displayed params on success, and sends {}
    #     when clicking plain Rerun without changing parameters.
    def handle_param_rerun(route):
        if route.request.method == "PATCH" and "/checks/chk-wt/params" in route.request.url:
            body = json.loads(route.request.post_data or "{}")
            param_patch_bodies.append(body)
            if fail_next_param_rerun[0]:
                fail_next_param_rerun[0] = False
                route.fulfill(
                    status=422,
                    content_type="application/json",
                    body=json.dumps({
                        "error": "Parameter rerun failed: invalid scale parameter.",
                        "stderrTail": "ValueError: scale must be positive",
                    }),
                )
                return
            if captured_main_state[0] is not None:
                patch = body.get("paramsPatch") if isinstance(body, dict) else {}
                next_state = json.loads(json.dumps(captured_main_state[0]))
                next_state["revision"] = int(next_state.get("revision", 0)) + 1
                chk = next_state["evaluated"]["project"]["checks"]["chk-wt"]
                prev_scale = 1.0 if len(param_patch_bodies) == 2 else 1.5
                new_scale = patch.get("scale", prev_scale) if isinstance(patch, dict) else prev_scale
                next_params = {"input_file": "lab1_assay.csv", "scale": new_scale, "min_rise_pct": 10.0}
                changed_metrics = (
                    [{"key": "wt_rise_pct", "before": 42.5, "after": 63.75}]
                    if new_scale != prev_scale
                    else []
                )
                if new_scale != prev_scale and isinstance(chk.get("result"), dict):
                    chk["result"]["metrics"]["wt_rise_pct"] = 63.75
                captured_main_state[0] = next_state
                route.fulfill(
                    status=200,
                    content_type="application/json",
                    body=json.dumps({
                        "state": next_state,
                        "check": chk,
                        "params": next_params,
                        "diff": {
                            "statusTransitions": [],
                            "addedCheckIds": [],
                            "newBreakItSummaries": [],
                            "newPendingChangeIds": [],
                        },
                    }),
                )
                return
        route.continue_()

    page.route(f"**/api/v2/projects/{main_id}/checks/chk-wt/params", handle_param_rerun)
    page.locator("#v2-claim-claim-wording .v2-claim-prose").click()
    detail_page = page.locator("section.v2-detail-page")
    detail_page.wait_for()
    assert "42.5" in detail_page.locator(".v2-detail-statement").inner_text()
    scale_input = detail_page.locator("input[id$='-scale']").first
    scale_input.wait_for()
    scale_input.fill("-5")
    detail_page.get_by_role("button", name="Rerun", exact=True).first.click()
    rerun_err = detail_page.locator(".v2-rerun-error")
    rerun_err.wait_for(timeout=10000)
    assert "Parameter rerun failed: invalid scale parameter." in rerun_err.inner_text()
    assert "previous verified results, metrics, figure, and saved parameters were kept intact" in rerun_err.inner_text()
    assert len(param_patch_bodies) == 1
    assert param_patch_bodies[0].get("paramsPatch") == {"scale": -5}, (
        f"Expected diff-only paramsPatch with only changed key 'scale', got {param_patch_bodies[0]!r}"
    )
    # Prior verified result 42.5 and figure remain intact!
    assert "42.5" in detail_page.locator(".v2-detail-statement").inner_text()
    assert detail_page.locator(".v2-detail-figure-btn img").is_visible()

    # Edit single param 'scale' to 1.5 -> real server rerun succeeds with diff-only patch and synced input value.
    scale_input.fill("1.5")
    detail_page.get_by_role("button", name="Rerun", exact=True).first.click()
    detail_page.locator(".v2-rerun-diff").wait_for(timeout=15000)
    assert len(param_patch_bodies) == 2
    assert param_patch_bodies[1].get("paramsPatch") == {"scale": 1.5}, (
        f"Expected diff-only paramsPatch {{'scale': 1.5}}, got {param_patch_bodies[1]!r}"
    )
    assert scale_input.input_value() == "1.5"

    # Clicking plain Rerun without changing any parameter sends explicit empty patch {}.
    detail_page.get_by_role("button", name="Rerun", exact=True).first.click()
    detail_page.locator(".v2-rerun-diff", has_text="All scalar metrics remained unchanged.").wait_for(timeout=15000)
    assert len(param_patch_bodies) == 3
    assert param_patch_bodies[2].get("paramsPatch") == {}, (
        f"Expected empty paramsPatch {{}} on unchanged Rerun, got {param_patch_bodies[2]!r}"
    )

    detail_page.get_by_role("button", name="Back", exact=True).click()
    detail_page.wait_for(state="detached")

    # 3i. Check zero horizontal overflow at 800px.
    page.set_viewport_size({"width": 800, "height": 700})
    page.wait_for_timeout(150)
    overflow_800 = page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")
    assert overflow_800 <= 2, f"Horizontal overflow at 800px: {overflow_800}px"

    # 3j. SSE out-of-order event: progress filtering: lower-revision progress must NOT overwrite higher-revision state.
    page.set_viewport_size({"width": 1280, "height": 800})
    page.get_by_role("button", name="Back to projects").click()
    page.get_by_role("heading", name="New project", exact=True).wait_for()
    inject_stale_sse_progress[0] = True
    page.locator(".v2-project-row-main", has_text=main_title).click()
    status_bar = page.locator(".v2-status-bar--running")
    status_bar.wait_for(timeout=10000)
    assert "Comparing replication cohorts" in status_bar.inner_text()
    page.wait_for_timeout(250)
    body_text = page.locator("body").inner_text()
    assert "Comparing replication cohorts" in body_text
    assert "Stale older progress should be dropped" not in body_text
    assert "Stale older run" not in body_text

    browser.close()

assert len(page_errors) == 0, f"Uncaught page errors: {page_errors}"
unexpected_console_errors = [
    e for e in console_errors
    if "status of 422" not in e and "status of 409" not in e and "status of 400" not in e
]
assert len(unexpected_console_errors) == 0, f"Console errors: {unexpected_console_errors}"
print("T6_HARDENING_UI_TEST_OK")
`;

    const result = await execFileAsync(
      "python3",
      ["-c", playwrightScript, server.launchUrl, "Copied TR9 Study", projId, projTitle, lab1Hash],
      { timeout: 60_000 },
    );
    assert.ok(
      result.stdout.includes("T6_HARDENING_UI_TEST_OK"),
      `Unexpected Playwright output:\n${result.stdout}\n${result.stderr}`,
    );
  });

  test("R7 UI: excluded untargeted stress-test explanation in Finding View & EvidenceDrawer and sampling-record ID-refresh warnings", async (t: TestContext) => {
    const hasDistRenderer = await stat(path.join(DIST_RENDERER_FOLDER, "index.html")).then(
      (info) => info.isFile(),
      () => false,
    );
    if (!hasDistRenderer) {
      if (process.env.REQUIRE_UI_TESTS === "1") {
        throw new Error("REQUIRE_UI_TESTS=1: dist/renderer/index.html is missing; run npm run build first.");
      }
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
      if (process.env.REQUIRE_UI_TESTS === "1") {
        throw new Error("REQUIRE_UI_TESTS=1: Python Playwright is not installed on this host.");
      }
      t.skip("Python Playwright is not installed on this host");
      return;
    }

    const boardsFolder = path.join(root, "boards");
    const dataFolder = path.join(root, "data");
    await Promise.all([mkdir(boardsFolder), mkdir(dataFolder)]);
    await writeFile(path.join(dataFolder, "settings.json"), JSON.stringify({ theme: "light" }, null, 2), "utf8");

    const now = "2026-12-29T12:00:00.000Z";
    const projId = "r7-excluded-breakit-ui";
    const projTitle = "R7 Excluded Break-It UI Study";
    const projDir = path.join(boardsFolder, projId);
    await createProjectFolder(projDir, {
      id: projId,
      title: projTitle,
      question: "Does treatment X raise marker Y across independent cohorts?",
      scopeNotes: "",
      createdAt: now,
      updatedAt: now,
    });

    const aCsv = [
      "sample_id,group,value",
      "A-01,ctrl,10.0",
      "A-02,ctrl,10.4",
      "A-03,trt,16.2",
      "A-04,trt,16.8",
      "",
    ].join("\n");
    const bCsv = [
      "sample_id,group,value",
      "B-01,ctrl,20.0",
      "B-02,ctrl,20.5",
      "B-03,trt,31.0",
      "B-04,trt,31.6",
      "",
    ].join("\n");
    const unrelatedCsv = [
      "sample_id,group,value",
      "U-01,ctrl,5.0",
      "U-02,ctrl,5.2",
      "U-03,trt,8.1",
      "U-04,trt,8.4",
      "",
    ].join("\n");

    const aPath = path.join(projDir, "sources", "a.csv");
    const bPath = path.join(projDir, "sources", "b.csv");
    const unrelatedPath = path.join(projDir, "sources", "unrelated.csv");
    const protocolPath = path.join(projDir, "sources", "protocol.pdf");
    await Promise.all([
      writeFile(aPath, aCsv, "utf8"),
      writeFile(bPath, bCsv, "utf8"),
      writeFile(unrelatedPath, unrelatedCsv, "utf8"),
      writeFile(protocolPath, "%PDF-1.4\n%%EOF\n", "utf8"),
    ]);

    const [aHash, bHash, unrelatedHash, protocolHash] = await Promise.all([
      sha256File(aPath),
      sha256File(bPath),
      sha256File(unrelatedPath),
      sha256File(protocolPath),
    ]);
    const [unitA, unitB, unitUnrelated] = await Promise.all([
      extractCsvDataUnit(aPath, { unitColumn: "sample_id", unitKind: "global", cohortIds: ["cohort-a"] }),
      extractCsvDataUnit(bPath, { unitColumn: "sample_id", unitKind: "global", cohortIds: ["cohort-b"] }),
      extractCsvDataUnit(unrelatedPath, { unitColumn: "sample_id", unitKind: "global", cohortIds: ["cohort-u"] }),
    ]);

    const stubCheckScript = `import json
from pathlib import Path
Path("out/result.json").write_text(json.dumps({"verdict": "supports", "summary": "ok", "metrics": {}}))
`;
    const chkA: Check = {
      id: "chk-a",
      kind: "data",
      title: "Cohort A primary assay",
      role: "primary",
      verdict: "supports",
      summary: "Treatment X increased marker Y by +61.8% in Cohort A.",
      dataUnit: {
        ...unitA,
        inputHashes: [aHash, protocolHash],
      },
      declaredInputs: ["a.csv", "protocol.pdf"],
      evidenceSourceKind: "measured",
      scriptPath: "checks/chk-a/script.py",
      paramsPath: "checks/chk-a/params.json",
      outDir: "checks/chk-a/out",
      result: {
        verdict: "supports",
        summary: "Treatment X increased marker Y by +61.8% in Cohort A.",
        metrics: { rise_pct: 61.8 },
      },
      authoredBy: { actor: "agent", agentProgram: "Claude" },
      createdAt: now,
    };
    const chkB: Check = {
      id: "chk-b",
      kind: "data",
      title: "Cohort B replication assay",
      role: "replication",
      verdict: "supports",
      summary: "Treatment X increased marker Y by +54.6% in Cohort B.",
      dataUnit: unitB,
      declaredInputs: ["b.csv"],
      evidenceSourceKind: "measured",
      scriptPath: "checks/chk-b/script.py",
      paramsPath: "checks/chk-b/params.json",
      outDir: "checks/chk-b/out",
      result: {
        verdict: "supports",
        summary: "Treatment X increased marker Y by +54.6% in Cohort B.",
        metrics: { rise_pct: 54.6 },
      },
      authoredBy: { actor: "agent", agentProgram: "Claude" },
      createdAt: now,
    };
    const chkUntargetedBreakIt: Check = {
      id: "chk-breakit-unrelated",
      kind: "data",
      title: "Untargeted sensitivity check on unrelated file",
      role: "break-it",
      verdict: "supports",
      summary: "Sensitivity check passed on unrelated.csv with shared protocol.pdf.",
      dataUnit: {
        ...unitUnrelated,
        inputHashes: [unrelatedHash, protocolHash],
      },
      declaredInputs: ["unrelated.csv", "protocol.pdf"],
      evidenceSourceKind: "measured",
      scriptPath: "checks/chk-breakit-unrelated/script.py",
      paramsPath: "checks/chk-breakit-unrelated/params.json",
      outDir: "checks/chk-breakit-unrelated/out",
      result: {
        verdict: "supports",
        summary: "Sensitivity check passed on unrelated.csv with shared protocol.pdf.",
        metrics: { pass_rate: 1 },
      },
      authoredBy: { actor: "agent", agentProgram: "Claude" },
      createdAt: now,
    };

    await Promise.all([
      writeCheckFiles(projDir, chkA, { script: stubCheckScript, params: { input_file: "a.csv" } }),
      writeCheckFiles(projDir, chkB, { script: stubCheckScript, params: { input_file: "b.csv" } }),
      writeCheckFiles(projDir, chkUntargetedBreakIt, { script: stubCheckScript, params: { input_file: "unrelated.csv" } }),
    ]);

    const aResultPath = path.join(projDir, chkA.outDir!, "result.json");
    const bResultPath = path.join(projDir, chkB.outDir!, "result.json");
    const uResultPath = path.join(projDir, chkUntargetedBreakIt.outDir!, "result.json");
    await Promise.all([
      mkdir(path.dirname(aResultPath), { recursive: true }),
      mkdir(path.dirname(bResultPath), { recursive: true }),
      mkdir(path.dirname(uResultPath), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(aResultPath, JSON.stringify(chkA.result, null, 2) + "\n", "utf8"),
      writeFile(bResultPath, JSON.stringify(chkB.result, null, 2) + "\n", "utf8"),
      writeFile(uResultPath, JSON.stringify(chkUntargetedBreakIt.result, null, 2) + "\n", "utf8"),
    ]);

    const [
      aScriptHash,
      aParamsHash,
      aResultHash,
      bScriptHash,
      bParamsHash,
      bResultHash,
      uScriptHash,
      uParamsHash,
      uResultHash,
    ] = await Promise.all([
      sha256File(path.join(projDir, chkA.scriptPath!)),
      sha256File(path.join(projDir, chkA.paramsPath!)),
      sha256File(aResultPath),
      sha256File(path.join(projDir, chkB.scriptPath!)),
      sha256File(path.join(projDir, chkB.paramsPath!)),
      sha256File(bResultPath),
      sha256File(path.join(projDir, chkUntargetedBreakIt.scriptPath!)),
      sha256File(path.join(projDir, chkUntargetedBreakIt.paramsPath!)),
      sha256File(uResultPath),
    ]);

    chkA.lastRun = {
      command: "python3",
      args: ["script.py"],
      pythonVersion: "3.12",
      scriptHash: aScriptHash,
      paramsHash: aParamsHash,
      inputHashes: { "a.csv": aHash, "protocol.pdf": protocolHash },
      inputFileKinds: { "a.csv": "tabular", "protocol.pdf": "pdf" },
      resultHash: aResultHash,
      exitCode: 0,
      durationMs: 10,
      ranAt: now,
    };
    chkB.lastRun = {
      command: "python3",
      args: ["script.py"],
      pythonVersion: "3.12",
      scriptHash: bScriptHash,
      paramsHash: bParamsHash,
      inputHashes: { "b.csv": bHash },
      inputFileKinds: { "b.csv": "tabular" },
      resultHash: bResultHash,
      exitCode: 0,
      durationMs: 10,
      ranAt: now,
    };
    chkUntargetedBreakIt.lastRun = {
      command: "python3",
      args: ["script.py"],
      pythonVersion: "3.12",
      scriptHash: uScriptHash,
      paramsHash: uParamsHash,
      inputHashes: { "unrelated.csv": unrelatedHash, "protocol.pdf": protocolHash },
      inputFileKinds: { "unrelated.csv": "tabular", "protocol.pdf": "pdf" },
      resultHash: uResultHash,
      exitCode: 0,
      durationMs: 10,
      ranAt: now,
    };

    let proj = await readProject(projDir);
    proj = {
      ...proj,
      sourceSamplingRecords: {
        "a.csv": {
          sourceFile: "a.csv",
          sourceHash: aHash,
          sampledPopulation: "Cohort A lab mice",
          sampleIdSystem: "sample_id",
          sampleIdColumn: "sample_id",
          cohortId: "cohort-a",
          confirmedBy: "scientist",
          confirmedAt: now,
        },
        "b.csv": {
          sourceFile: "b.csv",
          sourceHash: bHash,
          sampledPopulation: "Cohort B independent clinic",
          sampleIdSystem: "sample_id",
          sampleIdColumn: "sample_id",
          cohortId: "cohort-b",
          confirmedBy: "scientist",
          confirmedAt: now,
        },
      },
      checks: {
        "chk-a": chkA,
        "chk-b": chkB,
        "chk-breakit-unrelated": chkUntargetedBreakIt,
      },
      claims: [
        {
          id: "claim-shared-pdf",
          text: "Treatment X raises marker Y across independent cohorts.",
          questionIds: ["q-1"],
          evidence: [
            { checkId: "chk-a", role: "primary" },
            { checkId: "chk-b", role: "replication" },
            { checkId: "chk-breakit-unrelated", role: "break-it" },
          ],
          relevanceRole: "direct",
          authoredBy: { actor: "agent", agentProgram: "Claude" },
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
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    const playwrightScript = `
import json, sys
from playwright.sync_api import sync_playwright

launch_url, proj_id, proj_title = sys.argv[1:4]
page_errors = []
console_errors = []
sampling_warning_mode = ["warnings"]

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1280, "height": 800})
    page.on("pageerror", lambda err: page_errors.append(str(err)))
    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)

    def intercept_sampling_record(route):
        if route.request.method == "PUT" and "/sources/unrelated.csv/sampling-record" in route.request.url:
            resp = route.fetch()
            payload = resp.json()
            mode = sampling_warning_mode[0]
            if mode == "warnings":
                payload["warnings"] = [
                    "Could not refresh sample IDs for existing check chk-breakit-unrelated.",
                    "Could not refresh sample IDs for existing check chk-other.",
                ]
                payload["idRefreshWarning"] = "; ".join(payload["warnings"])
            elif mode == "idRefreshWarning":
                payload.pop("warnings", None)
                payload["idRefreshWarning"] = (
                    "Sample ID refresh skipped for chk-breakit-unrelated because a linked input could not be parsed."
                )
            route.fulfill(
                status=resp.status,
                content_type="application/json",
                body=json.dumps(payload),
            )
            return
        route.continue_()

    page.route(f"**/api/v2/projects/{proj_id}/sources/**", intercept_sampling_record)

    page.goto(launch_url, wait_until="networkidle")
    page.locator(".v2-project-row-main", has_text=proj_title).click()

    # 1. Finding card (DraftDocument) shows Supported (measuredDataK=2) AND displays the excluded
    #    untargeted stress-test explanation naming unrelated.csv and supporting files a.csv, b.csv.
    finding_card = page.locator("#v2-claim-claim-shared-pdf")
    finding_card.wait_for(timeout=10000)
    status_label = finding_card.locator(".v2-status-dot-label").first.inner_text()
    assert status_label == "Supported", f"Expected Supported status label on finding card, got: {status_label!r}"
    card_text = finding_card.inner_text()
    assert "2 independent" in card_text, f"Expected measuredDataK=2 ('2 independent') on finding card, got: {card_text!r}"

    finding_note = finding_card.locator(".v2-wording-note")
    finding_note.wait_for(timeout=10000)
    finding_note_text = finding_note.inner_text()
    assert "unrelated.csv" in finding_note_text, f"Finding card note must name unrelated.csv: {finding_note_text!r}"
    assert "a.csv, b.csv" in finding_note_text, f"Finding card note must name supporting files a.csv, b.csv: {finding_note_text!r}"
    assert "did not count" in finding_note_text, f"Finding card note must explain why stress test did not count: {finding_note_text!r}"
    assert "Run a stress test targeting a supporting check" in finding_note_text, (
        f"Finding card note must explain how to run a qualifying stress test: {finding_note_text!r}"
    )

    # 2. Opening EvidenceDrawer for that finding displays the exact same explanation!
    finding_card.locator(".v2-claim-prose").click()
    drawer = page.locator("section.v2-detail-page")
    drawer.wait_for(timeout=10000)
    drawer_why = drawer.locator(".v2-detail-why")
    drawer_why.wait_for(timeout=10000)
    drawer_why_text = drawer_why.inner_text()
    assert drawer_why_text == finding_note_text, (
        f"EvidenceDrawer explanation ({drawer_why_text!r}) must match Finding View ({finding_note_text!r})"
    )
    drawer.get_by_role("button", name="Back", exact=True).click()
    drawer.wait_for(state="detached")

    # 3. Sampling-record save surfaces warnings array AND idRefreshWarning string in DraftWorkspace.
    page.get_by_role("button", name="Sources").click()
    sources_drawer = page.locator(".v2-sources-panel")
    sources_drawer.wait_for(timeout=10000)

    # 3a. Response with warnings array
    sources_drawer.get_by_role("button", name="Confirm sampling for unrelated.csv").click()
    sources_drawer.get_by_label("Cohort ID for unrelated.csv").fill("cohort-u")
    sources_drawer.get_by_label("Sampled population for unrelated.csv").fill("Cohort U pilot")
    sources_drawer.get_by_label("Sample ID system for unrelated.csv").fill("cohort_u_id")
    sources_drawer.get_by_label("Sample ID column for unrelated.csv").select_option("sample_id")
    sources_drawer.get_by_role("button", name="Save sampling", exact=True).click()

    warn_toast = page.locator(".v2-status-toast--warning")
    warn_toast.wait_for(timeout=10000)
    warn_toast_text = warn_toast.inner_text()
    assert "Could not refresh sample IDs for existing check chk-breakit-unrelated." in warn_toast_text
    assert "Could not refresh sample IDs for existing check chk-other." in warn_toast_text
    assert warn_toast_text.count("chk-breakit-unrelated") == 1, f"Must not duplicate warnings: {warn_toast_text!r}"
    inline_warn = sources_drawer.locator(".v2-sampling-warning")
    inline_warn.wait_for(timeout=10000)
    inline_warn_text = inline_warn.inner_text()
    assert "Could not refresh sample IDs for existing check chk-breakit-unrelated." in inline_warn_text
    assert "Could not refresh sample IDs for existing check chk-other." in inline_warn_text
    assert inline_warn_text.count("chk-breakit-unrelated") == 1, f"Must not duplicate inline warnings: {inline_warn_text!r}"

    # 3b. Response with idRefreshWarning string
    sampling_warning_mode[0] = "idRefreshWarning"
    sources_drawer.get_by_role("button", name="Edit sampling for unrelated.csv").click()
    sources_drawer.get_by_role("button", name="Save sampling", exact=True).click()
    warn_toast.wait_for(timeout=10000)
    assert (
        "Sample ID refresh skipped for chk-breakit-unrelated because a linked input could not be parsed."
        in warn_toast.inner_text()
    )
    assert (
        "Sample ID refresh skipped for chk-breakit-unrelated because a linked input could not be parsed."
        in inline_warn.inner_text()
    )

    # 3c. Clean save without warning clears inline warning and shows standard success toast.
    sampling_warning_mode[0] = "clean"
    sources_drawer.get_by_role("button", name="Edit sampling for unrelated.csv").click()
    sources_drawer.get_by_role("button", name="Save sampling", exact=True).click()
    success_toast = page.locator(".v2-status-toast")
    success_toast.wait_for(timeout=10000)
    assert "Confirmed sampling provenance for unrelated.csv." in success_toast.inner_text()
    assert page.locator(".v2-status-toast--warning").count() == 0
    assert sources_drawer.locator(".v2-sampling-warning").count() == 0

    browser.close()

assert len(page_errors) == 0, f"Uncaught page errors: {page_errors}"
assert len(console_errors) == 0, f"Console errors: {console_errors}"
print("R7_UI_TEST_OK")
`;

    const result = await execFileAsync(
      "python3",
      ["-c", playwrightScript, server.launchUrl, projId, projTitle],
      { timeout: 60_000 },
    );
    assert.ok(
      result.stdout.includes("R7_UI_TEST_OK"),
      `Unexpected Playwright output:\n${result.stdout}\n${result.stderr}`,
    );
  });

  test("Sweep 3 Renderer UI regressions: fragile replicationBlockedReason note, link.predicts wording banner, constructor source name, and EvidenceDrawer stale feedback reconciliation", async (t: TestContext) => {
    try {
      await stat(path.join(DIST_RENDERER_FOLDER, "index.html"));
    } catch {
      if (process.env.REQUIRE_UI_TESTS === "1") {
        throw new Error("REQUIRE_UI_TESTS=1: dist/renderer/index.html is missing; run npm run build first.");
      }
      t.skip("dist/renderer/index.html is missing; run npm run build first");
      return;
    }

    const hasPlaywright = await execFileAsync("python3", ["-c", "import playwright.sync_api"], {
      timeout: 10_000,
    }).then(
      () => true,
      () => false,
    );
    if (!hasPlaywright) {
      if (process.env.REQUIRE_UI_TESTS === "1") {
        throw new Error("REQUIRE_UI_TESTS=1: Python Playwright is not installed on this host.");
      }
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

    const ranAt = "2026-12-29T12:00:00.000Z";
    const editedLaterAt = "2026-12-29T12:05:00.000Z";
    const projId = "sweep3-renderer-ui";
    const projTitle = "Sweep 3 Renderer UI Regressions";
    const projDir = path.join(boardsFolder, projId);
    await createProjectFolder(projDir, {
      id: projId,
      title: projTitle,
      question: "Do renderer UI invariants hold across findings, sources, and EvidenceDrawer reruns?",
      scopeNotes: "",
      createdAt: ranAt,
      updatedAt: ranAt,
    });

    const aCsv = [
      "sample_id,group,value",
      "S-01,ctrl,10.0",
      "S-02,ctrl,10.4",
      "S-03,trt,16.2",
      "S-04,trt,16.8",
      "",
    ].join("\n");
    const bOverlapCsv = [
      "sample_id,group,value",
      "S-01,ctrl,10.1",
      "S-02,ctrl,10.5",
      "S-03,trt,16.0",
      "S-04,trt,16.5",
      "",
    ].join("\n");
    const constructorCsv = [
      "sample_id,group,value",
      "C-01,ctrl,5.0",
      "C-02,trt,9.0",
      "",
    ].join("\n");

    const aPath = path.join(projDir, "sources", "a.csv");
    const bPath = path.join(projDir, "sources", "b_overlap.csv");
    const constructorPath = path.join(projDir, "sources", "constructor");
    await Promise.all([
      writeFile(aPath, aCsv, "utf8"),
      writeFile(bPath, bOverlapCsv, "utf8"),
      writeFile(constructorPath, constructorCsv, "utf8"),
    ]);

    const [aHash, bHash] = await Promise.all([sha256File(aPath), sha256File(bPath)]);
    const [unitA, unitB] = await Promise.all([
      extractCsvDataUnit(aPath, { unitColumn: "sample_id", unitKind: "global", cohortIds: ["cohort-a"] }),
      extractCsvDataUnit(bPath, { unitColumn: "sample_id", unitKind: "global", cohortIds: ["cohort-b"] }),
    ]);

    const primaryScript = `import argparse, json
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--params", required=True)
parser.add_argument("--out", required=True)
args = parser.parse_args()
params = json.loads(Path(args.params).read_text(encoding="utf-8"))
scale = float(params.get("scale", 1.0))
out_dir = Path(args.out)
out_dir.mkdir(parents=True, exist_ok=True)
result = {
    "verdict": "supports",
    "summary": f"Primary effect scaled by {scale:.2f}.",
    "metrics": {"rise_pct": round(60.0 * scale, 2)},
}
(out_dir / "result.json").write_text(json.dumps(result, indent=2) + "\\n", encoding="utf-8")
`;
    const stressScript = `import argparse, json
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--params", required=True)
parser.add_argument("--out", required=True)
args = parser.parse_args()
params = json.loads(Path(args.params).read_text(encoding="utf-8"))
threshold = float(params.get("threshold", 5.0))
out_dir = Path(args.out)
out_dir.mkdir(parents=True, exist_ok=True)
result = {
    "verdict": "supports",
    "summary": f"Stress check passed at threshold {threshold:.1f}.",
    "metrics": {"pass_rate": 1.0, "threshold": threshold},
}
(out_dir / "result.json").write_text(json.dumps(result, indent=2) + "\\n", encoding="utf-8")
`;
    const stubScript = `import json
from pathlib import Path
Path("out/result.json").write_text(json.dumps({"verdict": "supports", "summary": "ok", "metrics": {}}))
`;

    const chkFragileA: Check = {
      id: "chk-fragile-a",
      kind: "data",
      title: "Cohort A assay",
      role: "primary",
      verdict: "supports",
      summary: "Cohort A showed +61.8% increase.",
      dataUnit: unitA,
      declaredInputs: ["a.csv"],
      evidenceSourceKind: "measured",
      scriptPath: "checks/chk-fragile-a/script.py",
      paramsPath: "checks/chk-fragile-a/params.json",
      outDir: "checks/chk-fragile-a/out",
      result: {
        verdict: "supports",
        summary: "Cohort A showed +61.8% increase.",
        metrics: { rise_pct: 61.8 },
      },
      authoredBy: { actor: "agent", agentProgram: "Claude" },
      createdAt: ranAt,
    };
    const chkFragileB: Check = {
      id: "chk-fragile-b",
      kind: "data",
      title: "Overlapping cohort assay",
      role: "replication",
      verdict: "supports",
      summary: "Overlapping cohort showed +58.0% increase.",
      dataUnit: unitB,
      declaredInputs: ["b_overlap.csv"],
      evidenceSourceKind: "measured",
      scriptPath: "checks/chk-fragile-b/script.py",
      paramsPath: "checks/chk-fragile-b/params.json",
      outDir: "checks/chk-fragile-b/out",
      result: {
        verdict: "supports",
        summary: "Overlapping cohort showed +58.0% increase.",
        metrics: { rise_pct: 58.0 },
      },
      authoredBy: { actor: "agent", agentProgram: "Claude" },
      createdAt: ranAt,
    };
    const chkFragileBreakIt: Check = {
      id: "chk-fragile-bi",
      kind: "data",
      title: "Leave-one-out sensitivity",
      role: "break-it",
      targetCheckId: "chk-fragile-a",
      verdict: "fragile",
      summary: "Effect drops below threshold when sample S-04 is removed.",
      dataUnit: unitA,
      declaredInputs: ["a.csv"],
      evidenceSourceKind: "measured",
      scriptPath: "checks/chk-fragile-bi/script.py",
      paramsPath: "checks/chk-fragile-bi/params.json",
      outDir: "checks/chk-fragile-bi/out",
      result: {
        verdict: "fragile",
        summary: "Effect drops below threshold when sample S-04 is removed.",
        metrics: { pass_rate: 0.5 },
      },
      authoredBy: { actor: "agent", agentProgram: "Claude" },
      createdAt: ranAt,
    };
    const chkPredicts: Check = {
      id: "chk-predicts",
      kind: "data",
      title: "Interval delta measurement",
      role: "primary",
      verdict: "supports",
      summary: "Measured delta CI [3.0, 7.0].",
      dataUnit: unitA,
      declaredInputs: ["a.csv"],
      evidenceSourceKind: "measured",
      scriptPath: "checks/chk-predicts/script.py",
      paramsPath: "checks/chk-predicts/params.json",
      outDir: "checks/chk-predicts/out",
      result: {
        verdict: "supports",
        summary: "Measured delta CI [3.0, 7.0].",
        metrics: { delta: 5.0 },
        intervals: { delta: { low: 3.0, high: 7.0 } },
      },
      authoredBy: { actor: "agent", agentProgram: "Claude" },
      createdAt: ranAt,
    };
    const chkPrimaryRec: Check = {
      id: "chk-primary-rec",
      kind: "data",
      title: "Primary assay for rerun reconciliation",
      role: "primary",
      verdict: "supports",
      summary: "Primary effect scaled by 1.00.",
      dataUnit: unitA,
      declaredInputs: ["a.csv"],
      evidenceSourceKind: "measured",
      scriptPath: "checks/chk-primary-rec/script.py",
      paramsPath: "checks/chk-primary-rec/params.json",
      outDir: "checks/chk-primary-rec/out",
      result: {
        verdict: "supports",
        summary: "Primary effect scaled by 1.00.",
        metrics: { rise_pct: 60.0 },
      },
      authoredBy: { actor: "agent", agentProgram: "Claude" },
      createdAt: ranAt,
    };
    const chkDepStress: Check = {
      id: "chk-dep-stress",
      kind: "data",
      title: "Dependent stress check",
      role: "break-it",
      targetCheckId: "chk-primary-rec",
      targetCheckRunHash: "outdated-target-run-hash",
      verdict: "stale",
      summary: "Stress check needs rerun against updated primary.",
      dataUnit: unitA,
      declaredInputs: ["a.csv"],
      evidenceSourceKind: "measured",
      scriptPath: "checks/chk-dep-stress/script.py",
      paramsPath: "checks/chk-dep-stress/params.json",
      outDir: "checks/chk-dep-stress/out",
      result: {
        verdict: "supports",
        summary: "Stress check passed at threshold 5.0.",
        metrics: { pass_rate: 1.0, threshold: 5.0 },
      },
      authoredBy: { actor: "agent", agentProgram: "Claude" },
      createdAt: ranAt,
    };

    await Promise.all([
      writeCheckFiles(projDir, chkFragileA, { script: stubScript, params: { input_file: "a.csv" } }),
      writeCheckFiles(projDir, chkFragileB, { script: stubScript, params: { input_file: "b_overlap.csv" } }),
      writeCheckFiles(projDir, chkFragileBreakIt, { script: stubScript, params: { input_file: "a.csv" } }),
      writeCheckFiles(projDir, chkPredicts, { script: stubScript, params: { input_file: "a.csv" } }),
      writeCheckFiles(projDir, chkPrimaryRec, { script: primaryScript, params: { scale: 1 } }),
      writeCheckFiles(projDir, chkDepStress, { script: stressScript, params: { threshold: 5 } }),
    ]);

    const allChecks = [chkFragileA, chkFragileB, chkFragileBreakIt, chkPredicts, chkPrimaryRec, chkDepStress];
    for (const chk of allChecks) {
      const resultPath = path.join(projDir, chk.outDir!, "result.json");
      await mkdir(path.dirname(resultPath), { recursive: true });
      await writeFile(resultPath, JSON.stringify(chk.result, null, 2) + "\n", "utf8");
      const [scriptHash, paramsHash, resultHash] = await Promise.all([
        sha256File(path.join(projDir, chk.scriptPath!)),
        sha256File(path.join(projDir, chk.paramsPath!)),
        sha256File(resultPath),
      ]);
      const inputFile = chk.declaredInputs[0]!;
      const inputHash = inputFile === "b_overlap.csv" ? bHash : aHash;
      chk.lastRun = {
        command: "python3",
        args: ["script.py"],
        pythonVersion: "3.12",
        scriptHash,
        paramsHash,
        inputHashes: { [inputFile]: inputHash },
        inputFileKinds: { [inputFile]: "tabular" },
        resultHash,
        exitCode: 0,
        durationMs: 10,
        ranAt,
      };
    }
    chkFragileBreakIt.targetCheckRunHash = computeTargetCheckRunHash(chkFragileA);

    let proj = await readProject(projDir);
    proj = {
      ...proj,
      checks: {
        "chk-fragile-a": chkFragileA,
        "chk-fragile-b": chkFragileB,
        "chk-fragile-bi": chkFragileBreakIt,
        "chk-predicts": chkPredicts,
        "chk-primary-rec": chkPrimaryRec,
        "chk-dep-stress": chkDepStress,
      },
      claims: [
        {
          id: "claim-fragile-blocked",
          text: "Treatment increases marker despite overlapping cohorts and fragile leave-one-out.",
          questionIds: ["q-1"],
          evidence: [
            { checkId: "chk-fragile-a", role: "primary" },
            { checkId: "chk-fragile-b", role: "replication" },
            { checkId: "chk-fragile-bi", role: "break-it" },
          ],
          relevanceRole: "direct",
          authoredBy: { actor: "agent", agentProgram: "Claude" },
          createdAt: ranAt,
          updatedAt: ranAt,
        },
        {
          id: "claim-predicts-wording",
          text: "Delta lies inside the predicted [20, 40] range after wording edit.",
          questionIds: ["q-1"],
          evidence: [
            {
              checkId: "chk-predicts",
              role: "primary",
              predicts: { metric: "delta", low: 20, high: 40 },
            },
          ],
          relevanceRole: "direct",
          textEditedAfterEvidenceAt: editedLaterAt,
          authoredBy: { actor: "agent", agentProgram: "Claude" },
          createdAt: ranAt,
          updatedAt: editedLaterAt,
        },
        {
          id: "claim-rerun-reconcile",
          text: "Primary assay response holds under dependent stress testing.",
          questionIds: ["q-1"],
          evidence: [
            { checkId: "chk-primary-rec", role: "primary" },
            { checkId: "chk-dep-stress", role: "break-it" },
          ],
          relevanceRole: "direct",
          authoredBy: { actor: "agent", agentProgram: "Claude" },
          createdAt: ranAt,
          updatedAt: ranAt,
        },
      ],
    };
    await writeProject(projDir, proj);

    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder: DIST_RENDERER_FOLDER,
      agentPrograms: [createIdleAgent("Claude", "claude-sonnet-4-6")],
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    const playwrightScript = `
import json, sys, urllib.request
from pathlib import Path
from urllib.parse import parse_qs, urlparse
from playwright.sync_api import sync_playwright

launch_url, proj_id, proj_title, proj_dir = sys.argv[1:5]
parsed_launch = urlparse(launch_url)
api_token = parse_qs(parsed_launch.query).get("token", [""])[0]
base_url = f"{parsed_launch.scheme}://{parsed_launch.netloc}"
page_errors = []
console_errors = []

def compute_target_check_run_hash(chk):
    lr = chk["lastRun"]
    entries = sorted(
        (k.strip(), v.strip())
        for k, v in lr.get("inputHashes", {}).items()
        if k.strip() and v.strip()
    )
    input_fp = ",".join(f"{k}={v}" for k, v in entries)
    return f"{lr['scriptHash']}:{lr['paramsHash']}:{lr['resultHash']}:{input_fp}"

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1280, "height": 800})
    page.on("pageerror", lambda err: page_errors.append(str(err)))
    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)

    page.goto(launch_url, wait_until="networkidle")
    page.locator(".v2-project-row-main", has_text=proj_title).click()

    # Verify preconditions via API: claim-fragile-blocked really has replicationBlockedReason set.
    get_req = urllib.request.Request(
        f"{base_url}/api/v2/projects/{proj_id}",
        headers={"X-Deep-Dive-Token": api_token},
        method="GET",
    )
    with urllib.request.urlopen(get_req, timeout=10) as resp:
        api_state = json.loads(resp.read().decode("utf-8"))
    fragile_eval = next(c for c in api_state["evaluated"]["claims"] if c["claim"]["id"] == "claim-fragile-blocked")
    assert fragile_eval.get("replicationBlockedReason"), f"Expected replicationBlockedReason on fragile finding: {fragile_eval!r}"

    # 1. Fragile finding with replicationBlockedReason does NOT render duplicate .v2-wording-note in Finding View.
    fragile_card = page.locator("#v2-claim-claim-fragile-blocked")
    fragile_card.wait_for(timeout=10000)
    fragile_status = fragile_card.locator(".v2-status-dot-label").first.inner_text()
    assert fragile_status == "Fragile", f"Expected Fragile status, got: {fragile_status!r}"
    assert fragile_card.locator(".v2-wording-note").count() == 0, (
        f"Fragile finding with replicationBlockedReason must NOT render .v2-wording-note in Finding View: "
        f"{fragile_card.locator('.v2-wording-note').all_inner_texts()!r}"
    )

    # 2. needsWordingConfirmation finding with link.predicts grading 'contradicts' while raw verdict is 'supports'
    #    shows '(contradicts)' in DraftDocument confirmation banner, matching EvidenceDrawer.
    predicts_card = page.locator("#v2-claim-claim-predicts-wording")
    predicts_card.wait_for(timeout=10000)
    doc_confirm_checks = predicts_card.locator(".v2-wording-confirm-checks")
    doc_confirm_checks.wait_for(timeout=10000)
    doc_confirm_text = doc_confirm_checks.inner_text()
    assert "(contradicts)" in doc_confirm_text, (
        f"DraftDocument wording-confirm banner must use interval grading (contradicts), got: {doc_confirm_text!r}"
    )
    assert "(supports)" not in doc_confirm_text, (
        f"DraftDocument wording-confirm banner must NOT show raw (supports), got: {doc_confirm_text!r}"
    )

    predicts_card.locator(".v2-claim-prose").click()
    drawer = page.locator("section.v2-detail-page")
    drawer.wait_for(timeout=10000)
    drawer_confirm_checks = drawer.locator(".v2-wording-confirm-checks")
    drawer_confirm_checks.wait_for(timeout=10000)
    drawer_confirm_text = drawer_confirm_checks.inner_text()
    assert drawer_confirm_text == doc_confirm_text, (
        f"EvidenceDrawer confirmation banner ({drawer_confirm_text!r}) must match DraftDocument ({doc_confirm_text!r})"
    )
    drawer.get_by_role("button", name="Back", exact=True).click()
    drawer.wait_for(state="detached")

    # 3. Tabular source file named 'constructor' renders cleanly in Sources drawer with zero errors.
    page.locator(".v2-topbar-btn", has_text="Sources").click()
    sources_drawer = page.locator(".v2-sources-panel")
    sources_drawer.wait_for(timeout=10000)
    constructor_btn = sources_drawer.get_by_role("button", name="Confirm sampling for constructor", exact=True)
    constructor_btn.wait_for(timeout=10000)
    assert sources_drawer.locator(".v2-sampling-warning").count() == 0, (
        f"Source named 'constructor' must NOT trigger prototype-lookup sampling warning"
    )
    page.locator(".v2-topbar-btn", has_text="Sources").click()
    sources_drawer.wait_for(state="detached")

    # 4. EvidenceDrawer: no redundant 'Verdict: Needs rerun -> Needs rerun', and stale dependent warning clears via SSE while mounted.
    rerun_card = page.locator("#v2-claim-claim-rerun-reconcile")
    rerun_card.wait_for(timeout=10000)
    rerun_card.locator(".v2-claim-prose").click()
    drawer.wait_for(timeout=10000)

    # 4a. Rerun stale dependent check where verdictBefore='stale', response.check.verdict='supports',
    #     and checkFreshness.isStale=True: must NOT render redundant 'Verdict: Needs rerun -> Needs rerun'.
    def intercept_dep_still_stale(route):
        if route.request.method == "PATCH" and "/checks/chk-dep-stress/params" in route.request.url:
            resp = route.fetch()
            payload = resp.json()
            payload["check"]["verdict"] = "supports"
            payload["state"]["evaluated"]["project"]["checks"]["chk-dep-stress"]["verdict"] = "supports"
            payload["state"]["evaluated"]["checkFreshness"]["chk-dep-stress"] = {
                "checkId": "chk-dep-stress",
                "isStale": True,
                "reasons": ['Target check "chk-primary-rec" changed since this dependent check ran'],
            }
            route.fulfill(
                status=resp.status,
                content_type="application/json",
                body=json.dumps(payload),
            )
            return
        route.continue_()

    page.route(f"**/api/v2/projects/{proj_id}/checks/chk-dep-stress/params", intercept_dep_still_stale)
    dep_section = drawer.locator("#v2-check-chk-dep-stress")
    dep_section.wait_for(timeout=10000)
    dep_section.get_by_role("button", name="Rerun", exact=True).click()
    dep_feedback = dep_section.locator(".v2-rerun-diff")
    dep_feedback.wait_for(timeout=15000)
    dep_feedback_text = dep_feedback.inner_text()
    assert "Check is still stale — action needed" in dep_feedback_text, dep_feedback_text
    assert "Verdict:" not in dep_feedback_text, (
        f"Must NOT render redundant 'Verdict: Needs rerun -> Needs rerun': {dep_feedback_text!r}"
    )
    page.unroute(f"**/api/v2/projects/{proj_id}/checks/chk-dep-stress/params", intercept_dep_still_stale)

    # 4b. Edit scale on primary check and click Rerun -> shows stale dependent warning banner.
    primary_section = drawer.locator("#v2-check-chk-primary-rec")
    primary_section.wait_for(timeout=10000)
    scale_input = primary_section.locator("input").first
    scale_input.wait_for(timeout=10000)
    scale_input.fill("1.2")
    primary_section.get_by_role("button", name="Rerun", exact=True).click()
    primary_feedback = primary_section.locator(".v2-rerun-diff")
    primary_feedback.wait_for(timeout=15000)
    primary_feedback_text = primary_feedback.inner_text()
    assert "Parameters updated — dependent stress tests are stale" in primary_feedback_text, primary_feedback_text

    # 4c. Resolve staleness externally and trigger a real SSE state push while EvidenceDrawer remains mounted.
    primary_chk_path = Path(proj_dir) / "checks" / "chk-primary-rec" / "check.json"
    dep_chk_path = Path(proj_dir) / "checks" / "chk-dep-stress" / "check.json"
    primary_chk_data = json.loads(primary_chk_path.read_text(encoding="utf-8"))
    dep_chk_data = json.loads(dep_chk_path.read_text(encoding="utf-8"))
    dep_chk_data["targetCheckRunHash"] = compute_target_check_run_hash(primary_chk_data)
    dep_chk_data["verdict"] = "supports"
    dep_chk_path.write_text(json.dumps(dep_chk_data, indent=2) + "\\n", encoding="utf-8")

    req = urllib.request.Request(
        f"{base_url}/api/v2/projects/{proj_id}/meta",
        data=json.dumps({"scopeNotes": "staleness resolved via SSE"}).encode("utf-8"),
        headers={"Content-Type": "application/json", "X-Deep-Dive-Token": api_token},
        method="PATCH",
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        assert resp.status == 200, f"Expected 200 from PATCH /projects/{proj_id}, got {resp.status}"

    # Both stale warning banners must clear automatically while EvidenceDrawer stays mounted.
    primary_feedback.wait_for(state="detached", timeout=10000)
    dep_feedback.wait_for(state="detached", timeout=10000)
    assert drawer.is_visible(), "EvidenceDrawer must remain mounted during SSE reconciliation"
    assert dep_section.locator(".v2-status-dot-label").count() == 0, (
        f"Resolved supporting check should clear its stale badge: {dep_section.inner_text()!r}"
    )
    assert "Needs rerun" not in dep_section.inner_text(), dep_section.inner_text()
    assert drawer.locator(".v2-status-dot-label").first.inner_text() == "Supported"

    browser.close()

assert len(page_errors) == 0, f"Uncaught page errors: {page_errors}"
assert len(console_errors) == 0, f"Console errors: {console_errors}"
print("SWEEP3_UI_TEST_OK")
`;

    const result = await execFileAsync(
      "python3",
      ["-c", playwrightScript, server.launchUrl, projId, projTitle, projDir],
      { timeout: 60_000 },
    );
    assert.ok(
      result.stdout.includes("SWEEP3_UI_TEST_OK"),
      `Unexpected Playwright output:\n${result.stdout}\n${result.stderr}`,
    );
  });

  test("R9 Astra Solo UI regressions: active graph on superseding, stale feedback cleared on superseding, and explicit runPlannedTests intent", async (t: TestContext) => {
    try {
      await stat(path.join(DIST_RENDERER_FOLDER, "index.html"));
    } catch {
      if (process.env.REQUIRE_UI_TESTS === "1") {
        throw new Error("REQUIRE_UI_TESTS=1: dist/renderer/index.html is missing; run npm run build first.");
      }
      t.skip("dist/renderer/index.html is missing; run npm run build first");
      return;
    }

    const hasPlaywright = await execFileAsync("python3", ["-c", "import playwright.sync_api"], {
      timeout: 10_000,
    }).then(
      () => true,
      () => false,
    );
    if (!hasPlaywright) {
      if (process.env.REQUIRE_UI_TESTS === "1") {
        throw new Error("REQUIRE_UI_TESTS=1: Python Playwright is not installed on this host.");
      }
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

    const ranAt = "2026-12-30T10:00:00.000Z";
    const projId = "r9-astra-solo-ui";
    const projTitle = "R9 Astra Solo UI Regressions";
    const projDir = path.join(boardsFolder, projId);
    await createProjectFolder(projDir, {
      id: projId,
      title: projTitle,
      question: "Does treatment elevate marker levels?",
      scopeNotes: "",
      createdAt: ranAt,
      updatedAt: ranAt,
    });

    const csvText = "sample_id,group,value\nS1,control,10\nS2,control,12\nS3,treated,24\nS4,treated,26\n";
    const aPath = path.join(projDir, "sources", "a.csv");
    await writeFile(aPath, csvText, "utf8");
    const aHash = await sha256File(aPath);
    const unitA = await extractCsvDataUnit(aPath, {
      unitColumn: "sample_id",
      unitKind: "global",
      cohortIds: ["cohort-a"],
    });

    const rerunScript = `import argparse, json
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--params", required=True)
parser.add_argument("--out", required=True)
args = parser.parse_args()
params = json.loads(Path(args.params).read_text(encoding="utf-8"))
scale = float(params.get("scale", 1.0))
out_dir = Path(args.out)
out_dir.mkdir(parents=True, exist_ok=True)
result = {
    "verdict": "supports",
    "summary": f"Primary effect scaled by {scale:.2f}.",
    "metrics": {"rise_pct": round(50.0 * scale, 2)},
}
(out_dir / "result.json").write_text(json.dumps(result, indent=2) + "\\n", encoding="utf-8")
`;
    const stubScript = `import json
from pathlib import Path
Path("out/result.json").write_text(json.dumps({"verdict": "supports", "summary": "ok", "metrics": {}}))
`;
    const makeSvg = (label: string, fill: string) =>
      `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="140"><rect width="320" height="140" fill="${fill}"/><text x="16" y="76" font-size="16" fill="#0f172a">${label}</text></svg>\n`;

    const chkStaleA: Check = {
      id: "chk-stale-a",
      kind: "data",
      title: "Stale primary A with old figure",
      role: "primary",
      verdict: "stale",
      summary: "Old stale primary result.",
      dataUnit: unitA,
      declaredInputs: ["a.csv"],
      evidenceSourceKind: "measured",
      scriptPath: "checks/chk-stale-a/script.py",
      paramsPath: "checks/chk-stale-a/params.json",
      outDir: "checks/chk-stale-a/out",
      result: {
        verdict: "supports",
        summary: "Old stale primary result.",
        metrics: { rise_pct: 40.0 },
        figurePath: "fig-a.svg",
      },
      authoredBy: { actor: "agent", agentProgram: "Claude" },
      createdAt: ranAt,
    };
    const chkActiveB: Check = {
      id: "chk-active-b",
      kind: "data",
      title: "Active retry B with fresh figure",
      role: "primary",
      verdict: "supports",
      supersedesCheckId: "chk-stale-a",
      summary: "Fresh active retry result.",
      dataUnit: unitA,
      declaredInputs: ["a.csv"],
      evidenceSourceKind: "measured",
      scriptPath: "checks/chk-active-b/script.py",
      paramsPath: "checks/chk-active-b/params.json",
      outDir: "checks/chk-active-b/out",
      result: {
        verdict: "supports",
        summary: "Fresh active retry result.",
        metrics: { rise_pct: 55.0 },
        figurePath: "fig-b.svg",
      },
      authoredBy: { actor: "agent", agentProgram: "Claude" },
      createdAt: ranAt,
    };
    const chkStaleA2: Check = {
      id: "chk-stale-a2",
      kind: "data",
      title: "Stale primary A2 with old figure",
      role: "primary",
      verdict: "stale",
      summary: "Old stale primary result 2.",
      dataUnit: unitA,
      declaredInputs: ["a.csv"],
      evidenceSourceKind: "measured",
      scriptPath: "checks/chk-stale-a2/script.py",
      paramsPath: "checks/chk-stale-a2/params.json",
      outDir: "checks/chk-stale-a2/out",
      result: {
        verdict: "supports",
        summary: "Old stale primary result 2.",
        metrics: { rise_pct: 41.0 },
        figurePath: "fig-a2.svg",
      },
      authoredBy: { actor: "agent", agentProgram: "Claude" },
      createdAt: ranAt,
    };
    const chkActiveB2: Check = {
      id: "chk-active-b2",
      kind: "data",
      title: "Active retry B2 without figure",
      role: "primary",
      verdict: "supports",
      supersedesCheckId: "chk-stale-a2",
      summary: "Fresh active retry without graph.",
      dataUnit: unitA,
      declaredInputs: ["a.csv"],
      evidenceSourceKind: "measured",
      scriptPath: "checks/chk-active-b2/script.py",
      paramsPath: "checks/chk-active-b2/params.json",
      outDir: "checks/chk-active-b2/out",
      result: {
        verdict: "supports",
        summary: "Fresh active retry without graph.",
        metrics: { rise_pct: 56.0 },
      },
      authoredBy: { actor: "agent", agentProgram: "Claude" },
      createdAt: ranAt,
    };
    const chkStaleOld: Check = {
      id: "chk-stale-old",
      kind: "data",
      title: "Stale primary before superseding retry",
      role: "primary",
      verdict: "stale",
      summary: "Primary needs rerun before superseding.",
      dataUnit: unitA,
      declaredInputs: ["a.csv"],
      evidenceSourceKind: "measured",
      scriptPath: "checks/chk-stale-old/script.py",
      paramsPath: "checks/chk-stale-old/params.json",
      outDir: "checks/chk-stale-old/out",
      result: {
        verdict: "supports",
        summary: "Primary effect scaled by 1.00.",
        metrics: { rise_pct: 50.0 },
      },
      authoredBy: { actor: "agent", agentProgram: "Claude" },
      createdAt: ranAt,
    };
    const chkIntentPrimary: Check = {
      id: "chk-intent-primary",
      kind: "data",
      title: "Primary analysis with saved planned tests",
      role: "primary",
      verdict: "supports",
      summary: "Initial primary analysis supports treatment effect.",
      dataUnit: unitA,
      declaredInputs: ["a.csv"],
      evidenceSourceKind: "measured",
      scriptPath: "checks/chk-intent-primary/script.py",
      paramsPath: "checks/chk-intent-primary/params.json",
      outDir: "checks/chk-intent-primary/out",
      result: {
        verdict: "supports",
        summary: "Initial primary analysis supports treatment effect.",
        metrics: { rise_pct: 52.0 },
      },
      authoredBy: { actor: "agent", agentProgram: "Claude" },
      createdAt: ranAt,
    };

    await Promise.all([
      writeCheckFiles(projDir, chkStaleA, { script: stubScript, params: { input_file: "a.csv" } }),
      writeCheckFiles(projDir, chkActiveB, { script: stubScript, params: { input_file: "a.csv" } }),
      writeCheckFiles(projDir, chkStaleA2, { script: stubScript, params: { input_file: "a.csv" } }),
      writeCheckFiles(projDir, chkActiveB2, { script: stubScript, params: { input_file: "a.csv" } }),
      writeCheckFiles(projDir, chkStaleOld, { script: rerunScript, params: { scale: 1 } }),
      writeCheckFiles(projDir, chkIntentPrimary, { script: stubScript, params: { input_file: "a.csv" } }),
    ]);

    await writeFile(path.join(projDir, "checks/chk-stale-a/out/fig-a.svg"), makeSvg("FIG-A-STALE", "#fee2e2"), "utf8");
    await writeFile(path.join(projDir, "checks/chk-active-b/out/fig-b.svg"), makeSvg("FIG-B-ACTIVE", "#dcfce7"), "utf8");
    await writeFile(path.join(projDir, "checks/chk-stale-a2/out/fig-a2.svg"), makeSvg("FIG-A2-STALE", "#fee2e2"), "utf8");

    const allChecks = [chkStaleA, chkActiveB, chkStaleA2, chkActiveB2, chkStaleOld, chkIntentPrimary];
    for (const chk of allChecks) {
      const resultPath = path.join(projDir, chk.outDir!, "result.json");
      await mkdir(path.dirname(resultPath), { recursive: true });
      await writeFile(resultPath, JSON.stringify(chk.result, null, 2) + "\n", "utf8");
      const [scriptHash, paramsHash, resultHash] = await Promise.all([
        sha256File(path.join(projDir, chk.scriptPath!)),
        sha256File(path.join(projDir, chk.paramsPath!)),
        sha256File(resultPath),
      ]);
      chk.lastRun = {
        command: "python3",
        args: ["script.py"],
        pythonVersion: "3.12",
        scriptHash,
        paramsHash,
        inputHashes: { "a.csv": aHash },
        inputFileKinds: { "a.csv": "tabular" },
        resultHash,
        exitCode: 0,
        durationMs: 10,
        ranAt,
      };
    }

    let proj = await readProject(projDir);
    proj = {
      ...proj,
      checks: {
        "chk-stale-a": chkStaleA,
        "chk-active-b": chkActiveB,
        "chk-stale-a2": chkStaleA2,
        "chk-active-b2": chkActiveB2,
        "chk-stale-old": chkStaleOld,
        "chk-intent-primary": chkIntentPrimary,
      },
      claims: [
        {
          id: "claim-superseded-with-fig",
          text: "Finding paired with active retry graph after superseding stale primary.",
          questionIds: ["q-1"],
          evidence: [
            { checkId: "chk-stale-a", role: "primary" },
            { checkId: "chk-active-b", role: "primary" },
          ],
          relevanceRole: "direct",
          authoredBy: { actor: "agent", agentProgram: "Claude" },
          createdAt: ranAt,
          updatedAt: ranAt,
        },
        {
          id: "claim-superseded-no-fig",
          text: "Finding with active retry lacking a graph never shows stale superseded figure.",
          questionIds: ["q-1"],
          evidence: [
            { checkId: "chk-stale-a2", role: "primary" },
            { checkId: "chk-active-b2", role: "primary" },
          ],
          relevanceRole: "direct",
          authoredBy: { actor: "agent", agentProgram: "Claude" },
          createdAt: ranAt,
          updatedAt: ranAt,
        },
        {
          id: "claim-drawer-supersede-clear",
          text: "Finding whose stale primary check is later superseded while drawer stays open.",
          questionIds: ["q-1"],
          evidence: [{ checkId: "chk-stale-old", role: "primary" }],
          relevanceRole: "direct",
          authoredBy: { actor: "agent", agentProgram: "Claude" },
          createdAt: ranAt,
          updatedAt: ranAt,
        },
        {
          id: "claim-planned-intent",
          text: "Finding with saved planned tests distinguishes typed follow-up from explicit Run planned tests.",
          questionIds: ["q-1"],
          evidence: [{ checkId: "chk-intent-primary", role: "primary" }],
          plannedTests: [
            { id: "pt-saved-1", text: "Check subgroup stratification by batch", role: "primary" },
          ],
          relevanceRole: "direct",
          authoredBy: { actor: "agent", agentProgram: "Claude" },
          createdAt: ranAt,
          updatedAt: ranAt,
        },
        {
          id: "claim-hyp-intent",
          text: "Untested hypothesis with planned test sends explicit runPlannedTests intent on Run.",
          questionIds: ["q-1"],
          evidence: [],
          plannedTests: [
            { id: "pt-hyp-1", text: "Compare treated vs control medians across cohorts", role: "primary" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: ranAt,
          updatedAt: ranAt,
        },
      ],
    };
    await writeProject(projDir, proj);

    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder: DIST_RENDERER_FOLDER,
      agentPrograms: [createIdleAgent("Claude", "claude-sonnet-4-6")],
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    const playwrightScript = `
import hashlib, json, sys, urllib.request
from pathlib import Path
from urllib.parse import parse_qs, urlparse
from playwright.sync_api import sync_playwright

launch_url, proj_id, proj_title, proj_dir, a_hash, unit_a_json = sys.argv[1:7]
unit_a = json.loads(unit_a_json)
parsed_launch = urlparse(launch_url)
api_token = parse_qs(parsed_launch.query).get("token", [""])[0]
base_url = f"{parsed_launch.scheme}://{parsed_launch.netloc}"
page_errors = []
console_errors = []

def sha256_file(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1280, "height": 800})
    page.on("pageerror", lambda err: page_errors.append(str(err)))
    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)

    page.goto(launch_url, wait_until="networkidle")
    page.locator(".v2-project-row-main", has_text=proj_title).click()

    # 1. Superseded graph (with replacement graph): Finding card displays chk-active-b's figure, NOT chk-stale-a's!
    card_with_fig = page.locator("#v2-claim-claim-superseded-with-fig")
    card_with_fig.wait_for(timeout=10000)
    fig_img = card_with_fig.locator(".v2-claim-figure img.v2-figure-img")
    fig_img.wait_for(timeout=10000)
    fig_src = fig_img.get_attribute("src") or ""
    fig_alt = fig_img.get_attribute("alt") or ""
    assert "/checks/chk-active-b/figure" in fig_src, f"Expected chk-active-b figure URL, got {fig_src!r}"
    assert "chk-stale-a" not in fig_src, f"Must NOT display superseded chk-stale-a figure URL: {fig_src!r}"
    assert "Active retry B with fresh figure" in fig_alt, f"Expected chk-active-b alt text, got {fig_alt!r}"

    # 2. Superseded graph (replacement without graph): Finding card displays NO figure (never chk-stale-a2's)!
    card_no_fig = page.locator("#v2-claim-claim-superseded-no-fig")
    card_no_fig.wait_for(timeout=10000)
    assert card_no_fig.locator(".v2-claim-figure").count() == 0, (
        f"Finding superseded by graphless check must NOT display old figure: {card_no_fig.inner_html()!r}"
    )

    # 3. Drawer stale feedback cleared automatically when a NEW check ID supersedes the old stale check while mounted!
    drawer_card = page.locator("#v2-claim-claim-drawer-supersede-clear")
    drawer_card.wait_for(timeout=10000)
    drawer_card.locator(".v2-claim-prose").click()
    drawer = page.locator("section.v2-detail-page")
    drawer.wait_for(timeout=10000)

    def intercept_old_still_stale(route):
        if route.request.method == "PATCH" and "/checks/chk-stale-old/params" in route.request.url:
            resp = route.fetch()
            payload = resp.json()
            payload["check"]["verdict"] = "stale"
            payload["state"]["evaluated"]["project"]["checks"]["chk-stale-old"]["verdict"] = "stale"
            payload["state"]["evaluated"]["checkFreshness"]["chk-stale-old"] = {
                "checkId": "chk-stale-old",
                "isStale": True,
                "reasons": ["Source file changed after previous run"],
            }
            route.fulfill(
                status=resp.status,
                content_type="application/json",
                body=json.dumps(payload),
            )
            return
        route.continue_()

    page.route(f"**/api/v2/projects/{proj_id}/checks/chk-stale-old/params", intercept_old_still_stale)
    old_section = drawer.locator("#v2-check-chk-stale-old")
    old_section.wait_for(timeout=10000)
    old_section.get_by_role("button", name="Rerun", exact=True).click()
    old_feedback = old_section.locator(".v2-rerun-diff")
    old_feedback.wait_for(timeout=15000)
    assert "Check is still stale — action needed" in old_feedback.inner_text(), old_feedback.inner_text()
    page.unroute(f"**/api/v2/projects/{proj_id}/checks/chk-stale-old/params", intercept_old_still_stale)

    # Write a brand-new active check chk-fresh-new superseding chk-stale-old and push SSE while EvidenceDrawer stays mounted.
    new_chk_dir = Path(proj_dir) / "checks" / "chk-fresh-new"
    (new_chk_dir / "out").mkdir(parents=True, exist_ok=True)
    new_script_path = new_chk_dir / "script.py"
    new_params_path = new_chk_dir / "params.json"
    new_result_path = new_chk_dir / "out" / "result.json"
    new_script_path.write_text('import json\\nprint("ok")\\n', encoding="utf-8")
    new_params_path.write_text(json.dumps({"scale": 1}) + "\\n", encoding="utf-8")
    new_result_obj = {
        "verdict": "supports",
        "summary": "Fresh superseding check succeeded.",
        "metrics": {"rise_pct": 53.0},
    }
    new_result_path.write_text(json.dumps(new_result_obj, indent=2) + "\\n", encoding="utf-8")
    new_check_obj = {
        "id": "chk-fresh-new",
        "kind": "data",
        "title": "Fresh superseding primary check",
        "role": "primary",
        "verdict": "supports",
        "supersedesCheckId": "chk-stale-old",
        "summary": "Fresh superseding check succeeded.",
        "dataUnit": unit_a,
        "declaredInputs": ["a.csv"],
        "evidenceSourceKind": "measured",
        "scriptPath": "checks/chk-fresh-new/script.py",
        "paramsPath": "checks/chk-fresh-new/params.json",
        "outDir": "checks/chk-fresh-new/out",
        "result": new_result_obj,
        "lastRun": {
            "command": "python3",
            "args": ["script.py"],
            "pythonVersion": "3.12",
            "scriptHash": sha256_file(new_script_path),
            "paramsHash": sha256_file(new_params_path),
            "inputHashes": {"a.csv": a_hash},
            "inputFileKinds": {"a.csv": "tabular"},
            "resultHash": sha256_file(new_result_path),
            "exitCode": 0,
            "durationMs": 10,
            "ranAt": "2026-04-06T10:15:00.000Z",
        },
        "authoredBy": {"actor": "agent", "agentProgram": "Claude"},
        "createdAt": "2026-04-06T10:15:00.000Z",
    }
    (new_chk_dir / "check.json").write_text(json.dumps(new_check_obj, indent=2) + "\\n", encoding="utf-8")

    # Keep chk-stale-old genuinely stale on disk so ONLY superseding by chk-fresh-new can clear its rerun warning!
    old_chk_path = Path(proj_dir) / "checks" / "chk-stale-old" / "check.json"
    old_chk_data = json.loads(old_chk_path.read_text(encoding="utf-8"))
    old_chk_data["verdict"] = "stale"
    old_chk_path.write_text(json.dumps(old_chk_data, indent=2) + "\\n", encoding="utf-8")

    claims_json_path = Path(proj_dir) / "claims.json"
    claims_data = json.loads(claims_json_path.read_text(encoding="utf-8"))
    for cl in claims_data["claims"]:
        if cl["id"] == "claim-drawer-supersede-clear":
            cl["evidence"].append({"checkId": "chk-fresh-new", "role": "primary"})
    claims_json_path.write_text(json.dumps(claims_data, indent=2) + "\\n", encoding="utf-8")

    meta_req = urllib.request.Request(
        f"{base_url}/api/v2/projects/{proj_id}/meta",
        data=json.dumps({"scopeNotes": "superseded by chk-fresh-new"}).encode("utf-8"),
        headers={"Content-Type": "application/json", "X-Deep-Dive-Token": api_token},
        method="PATCH",
    )
    with urllib.request.urlopen(meta_req, timeout=10) as resp:
        assert resp.status == 200, f"Expected 200 from PATCH /meta, got {resp.status}"

    old_feedback.wait_for(state="detached", timeout=10000)
    assert drawer.is_visible(), "EvidenceDrawer must stay mounted when superseding clears stale feedback"
    drawer.locator("#v2-check-chk-fresh-new").wait_for(timeout=10000)

    drawer.get_by_role("button", name="Back", exact=True).click()
    drawer.wait_for(state="detached")

    # 4. Typed Finding Detail submit sends runPlannedTests: false (never true), while explicit Run planned tests & Hypothesis Run send runPlannedTests: true!
    get_state_req = urllib.request.Request(
        f"{base_url}/api/v2/projects/{proj_id}",
        headers={"X-Deep-Dive-Token": api_token},
        method="GET",
    )
    with urllib.request.urlopen(get_state_req, timeout=10) as resp:
        latest_state = json.loads(resp.read().decode("utf-8"))

    ask_bodies = []
    def intercept_ask(route):
        if route.request.method == "POST" and route.request.url.endswith(f"/api/v2/projects/{proj_id}/ask"):
            ask_bodies.append(json.loads(route.request.post_data or "{}"))
            route.fulfill(
                status=202,
                content_type="application/json",
                body=json.dumps(latest_state),
            )
            return
        route.continue_()

    page.route(f"**/api/v2/projects/{proj_id}/ask", intercept_ask)

    # 4a. Typed submit in Finding Detail on claim with saved plannedTests -> runPlannedTests is False!
    intent_card = page.locator("#v2-claim-claim-planned-intent")
    intent_card.wait_for(timeout=10000)
    intent_card.locator(".v2-claim-prose").click()
    drawer.wait_for(timeout=10000)

    ask_input = page.get_by_label("Ask or steer project")
    ask_input.fill("Replace the primary analysis with rank-based comparison")
    page.get_by_role("button", name="Send", exact=True).click()
    page.wait_for_function("() => true")
    page.wait_for_timeout(300)
    assert len(ask_bodies) == 1, f"Expected 1 /ask request after typed Finding Detail submit, got {ask_bodies!r}"
    assert ask_bodies[0].get("claimId") == "claim-planned-intent", ask_bodies[0]
    assert ask_bodies[0].get("prompt") == "Replace the primary analysis with rank-based comparison", ask_bodies[0]
    assert ask_bodies[0].get("runPlannedTests") is False, (
        f"Typed Finding Detail submit must send runPlannedTests=false, got {ask_bodies[0]!r}"
    )

    # 4b. Explicit Run test button in Finding Detail Planned Tests section -> runPlannedTests is True!
    drawer.get_by_role("button", name="Run test", exact=True).click()
    page.wait_for_timeout(300)
    assert len(ask_bodies) == 2, f"Expected 2 /ask requests after Run test click, got {ask_bodies!r}"
    assert ask_bodies[1].get("claimId") == "claim-planned-intent", ask_bodies[1]
    assert ask_bodies[1].get("runPlannedTests") is True, (
        f"Explicit Run planned tests must send runPlannedTests=true, got {ask_bodies[1]!r}"
    )

    drawer.get_by_role("button", name="Back", exact=True).click()
    drawer.wait_for(state="detached")

    # 4c. Explicit Run button on Hypothesis row with plannedTests -> runPlannedTests is True!
    page.locator("#v2-doc-tab-hypotheses").click()
    hyp_card = page.locator("#v2-claim-claim-hyp-intent")
    hyp_card.wait_for(timeout=10000)
    hyp_card.get_by_role("button", name="Run", exact=True).click()
    page.wait_for_timeout(300)
    assert len(ask_bodies) == 3, f"Expected 3 /ask requests after Hypothesis Run click, got {ask_bodies!r}"
    assert ask_bodies[2].get("claimId") == "claim-hyp-intent", ask_bodies[2]
    assert ask_bodies[2].get("runPlannedTests") is True, (
        f"Explicit Hypothesis Run must send runPlannedTests=true, got {ask_bodies[2]!r}"
    )

    page.unroute(f"**/api/v2/projects/{proj_id}/ask", intercept_ask)
    browser.close()

assert len(page_errors) == 0, f"Uncaught page errors: {page_errors}"
assert len(console_errors) == 0, f"Console errors: {console_errors}"
print("R9_ASTRA_UI_TEST_OK")
`;

    const result = await execFileAsync(
      "python3",
      ["-c", playwrightScript, server.launchUrl, projId, projTitle, projDir, aHash, JSON.stringify(unitA)],
      { timeout: 60_000 },
    );
    assert.ok(
      result.stdout.includes("R9_ASTRA_UI_TEST_OK"),
      `Unexpected Playwright output:\n${result.stdout}\n${result.stderr}`,
    );
  });

  test("R10 Astra UI regression: finding card never displays stale or orphaned stress-test graph over fresh replication", async (t: TestContext) => {
    try {
      await stat(path.join(DIST_RENDERER_FOLDER, "index.html"));
    } catch {
      if (process.env.REQUIRE_UI_TESTS === "1") {
        throw new Error("REQUIRE_UI_TESTS=1: dist/renderer/index.html is missing; run npm run build first.");
      }
      t.skip("dist/renderer/index.html is missing; run npm run build first");
      return;
    }

    const hasPlaywright = await execFileAsync("python3", ["-c", "import playwright.sync_api"], {
      timeout: 10_000,
    }).then(
      () => true,
      () => false,
    );
    if (!hasPlaywright) {
      if (process.env.REQUIRE_UI_TESTS === "1") {
        throw new Error("REQUIRE_UI_TESTS=1: Python Playwright is not installed on this host.");
      }
      t.skip("Python Playwright is not installed on this host");
      return;
    }

    const boardsFolder = path.join(root, "boards");
    const dataFolder = path.join(root, "data");
    await Promise.all([mkdir(boardsFolder), mkdir(dataFolder)]);
    await writeFile(path.join(dataFolder, "settings.json"), JSON.stringify({ theme: "light" }, null, 2), "utf8");

    const ranAt = "2026-12-30T11:30:00.000Z";
    const projId = "r10-astra-figure-priority";
    const projTitle = "R10 Astra Figure Priority";
    const projDir = path.join(boardsFolder, projId);
    await createProjectFolder(projDir, {
      id: projId,
      title: projTitle,
      question: "Does treatment elevate marker levels across cohorts?",
      scopeNotes: "",
      createdAt: ranAt,
      updatedAt: ranAt,
    });

    const csvText = "sample_id,group,value\nS1,control,10\nS2,control,12\nS3,treated,24\nS4,treated,26\n";
    const aPath = path.join(projDir, "sources", "a.csv");
    await writeFile(aPath, csvText, "utf8");
    const aHash = await sha256File(aPath);
    const unitA = await extractCsvDataUnit(aPath, {
      unitColumn: "sample_id",
      unitKind: "global",
      cohortIds: ["cohort-a"],
    });

    const stubScript = `import json
from pathlib import Path
Path("out/result.json").write_text(json.dumps({"verdict": "supports", "summary": "ok", "metrics": {}}))
`;
    const makeSvg = (label: string, fill: string) =>
      `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="140"><rect width="320" height="140" fill="${fill}"/><text x="16" y="76" font-size="16" fill="#0f172a">${label}</text></svg>\n`;

    const makeCheck = (
      id: string,
      title: string,
      role: Check["role"],
      verdict: Check["verdict"],
      opts?: {
        figurePath?: string;
        targetCheckId?: string;
        supersedesCheckId?: string;
      },
    ): Check => ({
      id,
      kind: "data",
      title,
      role,
      verdict,
      summary: `${title} summary.`,
      dataUnit: unitA,
      declaredInputs: ["a.csv"],
      evidenceSourceKind: "measured",
      ...(opts?.targetCheckId !== undefined ? { targetCheckId: opts.targetCheckId } : {}),
      ...(opts?.supersedesCheckId !== undefined ? { supersedesCheckId: opts.supersedesCheckId } : {}),
      scriptPath: `checks/${id}/script.py`,
      paramsPath: `checks/${id}/params.json`,
      outDir: `checks/${id}/out`,
      result: {
        verdict: "supports",
        summary: `${title} summary.`,
        metrics: { rise_pct: 48.0 },
        ...(opts?.figurePath !== undefined ? { figurePath: opts.figurePath } : {}),
      },
      authoredBy: { actor: "agent", agentProgram: "Claude" },
      createdAt: ranAt,
    });

    // Scenario 1: Stale primary A + stale stress test X auditing A (with graph) + fresh replication B superseding A (with graph, appended after X).
    const chkA1 = makeCheck("chk-r10-a1", "Stale primary A1", "primary", "stale", { figurePath: "fig-a.svg" });
    const chkX1 = makeCheck("chk-r10-x1", "Stale stress test X1", "break-it", "stale", {
      figurePath: "fig-x.svg",
      targetCheckId: "chk-r10-a1",
    });
    const chkB1 = makeCheck("chk-r10-b1", "Fresh replication B1", "replication", "supports", {
      figurePath: "fig-b.svg",
      supersedesCheckId: "chk-r10-a1",
    });

    // Scenario 2: Same setup, except fresh replication B2 has NO graph -> card must display NO figure at all.
    const chkA2 = makeCheck("chk-r10-a2", "Stale primary A2", "primary", "stale", { figurePath: "fig-a2.svg" });
    const chkX2 = makeCheck("chk-r10-x2", "Stale stress test X2", "break-it", "stale", {
      figurePath: "fig-x2.svg",
      targetCheckId: "chk-r10-a2",
    });
    const chkB2 = makeCheck("chk-r10-b2", "Fresh replication B2 without graph", "replication", "supports", {
      supersedesCheckId: "chk-r10-a2",
    });

    // Scenario 3: Orphaned (non-stale) auxiliary X3 auditing superseded primary A3 when fresh replication B3 has NO graph -> card must display NO figure.
    const chkA3 = makeCheck("chk-r10-a3", "Stale primary A3", "primary", "stale", { figurePath: "fig-a3.svg" });
    const chkX3 = makeCheck("chk-r10-x3", "Orphaned stress test X3", "break-it", "supports", {
      figurePath: "fig-x3.svg",
      targetCheckId: "chk-r10-a3",
    });
    const chkB3 = makeCheck("chk-r10-b3", "Fresh replication B3 without graph", "replication", "supports", {
      supersedesCheckId: "chk-r10-a3",
    });

    // Scenario 4 (R11): Graphless finding with a check reclassified to role="context" and a non-stale stress test X targeting that context check with fig-x.svg -> card must display NO figure.
    const chkP4 = makeCheck("chk-r11-p4", "Graphless primary P4", "primary", "supports");
    const chkC4 = makeCheck("chk-r11-c4", "Reclassified context check C4", "primary", "supports");
    const chkX4 = makeCheck("chk-r11-x4", "Stress test X targeting context check", "break-it", "supports", {
      figurePath: "fig-x.svg",
      targetCheckId: "chk-r11-c4",
    });

    const allChecks = [chkA1, chkX1, chkB1, chkA2, chkX2, chkB2, chkA3, chkX3, chkB3, chkP4, chkC4, chkX4];
    await Promise.all(
      allChecks.map((chk) => writeCheckFiles(projDir, chk, { script: stubScript, params: { input_file: "a.csv" } })),
    );

    await Promise.all([
      writeFile(path.join(projDir, "checks/chk-r10-a1/out/fig-a.svg"), makeSvg("FIG-A1-STALE", "#fee2e2"), "utf8"),
      writeFile(path.join(projDir, "checks/chk-r10-x1/out/fig-x.svg"), makeSvg("FIG-X1-STRESS-STALE", "#fef3c7"), "utf8"),
      writeFile(path.join(projDir, "checks/chk-r10-b1/out/fig-b.svg"), makeSvg("FIG-B1-REPLICATION", "#dcfce7"), "utf8"),
      writeFile(path.join(projDir, "checks/chk-r10-a2/out/fig-a2.svg"), makeSvg("FIG-A2-STALE", "#fee2e2"), "utf8"),
      writeFile(path.join(projDir, "checks/chk-r10-x2/out/fig-x2.svg"), makeSvg("FIG-X2-STRESS-STALE", "#fef3c7"), "utf8"),
      writeFile(path.join(projDir, "checks/chk-r10-a3/out/fig-a3.svg"), makeSvg("FIG-A3-STALE", "#fee2e2"), "utf8"),
      writeFile(path.join(projDir, "checks/chk-r10-x3/out/fig-x3.svg"), makeSvg("FIG-X3-ORPHANED", "#fef3c7"), "utf8"),
      writeFile(path.join(projDir, "checks/chk-r11-x4/out/fig-x.svg"), makeSvg("FIG-X4-CONTEXT-TARGET", "#fef3c7"), "utf8"),
    ]);

    for (const chk of allChecks) {
      const resultPath = path.join(projDir, chk.outDir!, "result.json");
      await mkdir(path.dirname(resultPath), { recursive: true });
      await writeFile(resultPath, JSON.stringify(chk.result, null, 2) + "\n", "utf8");
      const [scriptHash, paramsHash, resultHash] = await Promise.all([
        sha256File(path.join(projDir, chk.scriptPath!)),
        sha256File(path.join(projDir, chk.paramsPath!)),
        sha256File(resultPath),
      ]);
      chk.lastRun = {
        command: "python3",
        args: ["script.py"],
        pythonVersion: "3.12",
        scriptHash,
        paramsHash,
        inputHashes: { "a.csv": aHash },
        inputFileKinds: { "a.csv": "tabular" },
        resultHash,
        exitCode: 0,
        durationMs: 10,
        ranAt,
      };
    }

    // Match target run hashes on chkX3 and chkX4 so both stay non-stale and exercise the orphaned-target guard directly.
    chkX3.targetCheckRunHash = computeTargetCheckRunHash(chkA3);
    chkX4.targetCheckRunHash = computeTargetCheckRunHash(chkC4);

    let proj = await readProject(projDir);
    proj = {
      ...proj,
      checks: Object.fromEntries(allChecks.map((chk) => [chk.id, chk])),
      claims: [
        {
          id: "claim-r10-rep-with-fig",
          text: "Finding superseded by fresh replication with graph must show replication graph over stale stress test.",
          questionIds: ["q-1"],
          evidence: [
            { checkId: "chk-r10-a1", role: "primary" },
            { checkId: "chk-r10-x1", role: "break-it" },
            { checkId: "chk-r10-b1", role: "replication" },
          ],
          relevanceRole: "direct",
          authoredBy: { actor: "agent", agentProgram: "Claude" },
          createdAt: ranAt,
          updatedAt: ranAt,
        },
        {
          id: "claim-r10-rep-no-fig",
          text: "Finding superseded by graphless fresh replication must hide stale stress-test graph.",
          questionIds: ["q-1"],
          evidence: [
            { checkId: "chk-r10-a2", role: "primary" },
            { checkId: "chk-r10-x2", role: "break-it" },
            { checkId: "chk-r10-b2", role: "replication" },
          ],
          relevanceRole: "direct",
          authoredBy: { actor: "agent", agentProgram: "Claude" },
          createdAt: ranAt,
          updatedAt: ranAt,
        },
        {
          id: "claim-r10-orphaned-aux",
          text: "Finding with non-stale stress test auditing superseded primary hides orphaned auxiliary graph.",
          questionIds: ["q-1"],
          evidence: [
            { checkId: "chk-r10-a3", role: "primary" },
            { checkId: "chk-r10-x3", role: "break-it" },
            { checkId: "chk-r10-b3", role: "replication" },
          ],
          relevanceRole: "direct",
          authoredBy: { actor: "agent", agentProgram: "Claude" },
          createdAt: ranAt,
          updatedAt: ranAt,
        },
        {
          id: "claim-r11-context-target-aux",
          text: "Graphless finding hides stress-test graph whose target was reclassified to context.",
          questionIds: ["q-1"],
          evidence: [
            { checkId: "chk-r11-p4", role: "primary" },
            { checkId: "chk-r11-c4", role: "context" },
            { checkId: "chk-r11-x4", role: "break-it" },
          ],
          relevanceRole: "direct",
          authoredBy: { actor: "agent", agentProgram: "Claude" },
          createdAt: ranAt,
          updatedAt: ranAt,
        },
      ],
    };
    await writeProject(projDir, proj);

    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder: DIST_RENDERER_FOLDER,
      agentPrograms: [createIdleAgent("Claude", "claude-sonnet-4-6")],
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    const playwrightScript = `
import sys
from playwright.sync_api import sync_playwright

launch_url, proj_title = sys.argv[1:3]
page_errors = []
console_errors = []

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1280, "height": 800})
    page.on("pageerror", lambda err: page_errors.append(str(err)))
    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)

    page.goto(launch_url, wait_until="networkidle")
    page.locator(".v2-project-row-main", has_text=proj_title).click()

    # Scenario 1: Fresh replication B1 graph shown, never stale stress-test X1 or superseded primary A1.
    card_with_fig = page.locator("#v2-claim-claim-r10-rep-with-fig")
    card_with_fig.wait_for(timeout=10000)
    fig_img = card_with_fig.locator(".v2-claim-figure img.v2-figure-img")
    fig_img.wait_for(timeout=10000)
    fig_src = fig_img.get_attribute("src") or ""
    fig_alt = fig_img.get_attribute("alt") or ""
    assert "/checks/chk-r10-b1/figure" in fig_src, f"Expected chk-r10-b1 figure URL, got {fig_src!r}"
    assert "chk-r10-x1" not in fig_src, f"Must NOT display stale stress-test X1 figure: {fig_src!r}"
    assert "chk-r10-a1" not in fig_src, f"Must NOT display superseded primary A1 figure: {fig_src!r}"
    assert "Fresh replication B1" in fig_alt, f"Expected chk-r10-b1 alt text, got {fig_alt!r}"

    # Scenario 2: Graphless fresh replication B2 -> NO .v2-claim-figure (never stale X2 or superseded A2).
    card_no_fig = page.locator("#v2-claim-claim-r10-rep-no-fig")
    card_no_fig.wait_for(timeout=10000)
    assert card_no_fig.locator(".v2-claim-figure").count() == 0, (
        f"Graphless fresh replication must NOT fall back to stale stress-test X2 or primary A2: {card_no_fig.inner_html()!r}"
    )

    # Scenario 3: Orphaned (even non-stale) auxiliary X3 auditing superseded A3 -> NO .v2-claim-figure.
    card_orphaned = page.locator("#v2-claim-claim-r10-orphaned-aux")
    card_orphaned.wait_for(timeout=10000)
    assert card_orphaned.locator(".v2-claim-figure").count() == 0, (
        f"Orphaned auxiliary X3 auditing superseded primary A3 must NOT be displayed: {card_orphaned.inner_html()!r}"
    )

    # Scenario 4: Graphless finding where check C4 is linked as role="context" and stress test X4 targets C4 with fig-x.svg -> NO .v2-claim-figure.
    card_context_target = page.locator("#v2-claim-claim-r11-context-target-aux")
    card_context_target.wait_for(timeout=10000)
    assert card_context_target.locator(".v2-claim-figure").count() == 0, (
        f"Stress test X4 targeting context-role check C4 must NOT be displayed: {card_context_target.inner_html()!r}"
    )

    browser.close()

assert len(page_errors) == 0, f"Uncaught page errors: {page_errors}"
assert len(console_errors) == 0, f"Console errors: {console_errors}"
print("R10_ASTRA_UI_TEST_OK")
`;

    const result = await execFileAsync(
      "python3",
      ["-c", playwrightScript, server.launchUrl, projTitle],
      { timeout: 60_000 },
    );
    assert.ok(
      result.stdout.includes("R10_ASTRA_UI_TEST_OK"),
      `Unexpected Playwright output:\n${result.stdout}\n${result.stderr}`,
    );
  });
});
