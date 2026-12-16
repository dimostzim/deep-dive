// Real headless Chromium end-to-end UI verification of the built Deep Dive v2
// Living Results Draft across 1280x800 and 800x700 in both light and dark themes.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { AgentProgram, AgentRun } from "../../src/agent-programs/agent-program.ts";
import { pinUvDownload } from "../../src/server/python-environment.ts";
import { startServer, type RunningServer } from "../../src/server/server.ts";
import { runDeterministicBreakIt } from "../../src/v2/agent-runner.ts";
import { runSandboxedDataCheck } from "../../src/v2/sandbox-runner.ts";
import {
  createProjectFolder,
  extractCsvDataUnit,
  readProject,
  writeCheckFiles,
  writeProject,
} from "../../src/v2/store.ts";
import { proposeChange } from "../../src/v2/tracked-changes.ts";
import type { Check, Claim } from "../../src/v2/types.ts";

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

    # Wait for Living Results Draft to render claims, live values, Break-It margin note, and pending change.
    page.locator("#v2-claim-claim-1").wait_for()
    page.locator("#v2-claim-claim-2").wait_for()
    assert page.locator("#v2-claim-claim-1").inner_text().find("42.5") != -1, "Expected initial live value 42.5"
    assert page.locator("#v2-claim-claim-2 .v2-margin-notes").is_visible(), "Expected Break-It margin note on claim-2"
    assert page.get_by_role("button", name="Accept").is_visible(), "Expected Accept button on pending tracked change"

    # Competing-claim headers must immediately display status and K cluster badges at top-right.
    claim1_header = page.locator("#v2-claim-claim-1 .v2-claim-eyebrow").inner_text()
    claim2_header = page.locator("#v2-claim-claim-2 .v2-claim-eyebrow").inner_text()
    assert "OBSERVED" in claim1_header, f"Expected OBSERVED badge in claim-1 header, got: {claim1_header!r}"
    assert "K = 1" in claim1_header, f"Expected K = 1 badge in claim-1 header, got: {claim1_header!r}"
    assert "FRAGILE" in claim2_header, f"Expected FRAGILE badge in claim-2 header, got: {claim2_header!r}"
    assert "K = 1" in claim2_header, f"Expected K = 1 badge in claim-2 header, got: {claim2_header!r}"

    # Wait for inline SVG figure inside draft to finish loading.
    page.wait_for_function(
        "() => Array.from(document.querySelectorAll('.v2-claim-figure img')).every((img) => img.complete && img.naturalWidth > 0)"
    )
    page.screenshot(path=os.path.join(screenshots_dir, "draft-light-1280.png"), full_page=False)

    # 2. Click a live-bound value in claim-1 -> opens Evidence Drawer on Data & Params tab.
    page.locator("#v2-claim-claim-1 button", has_text="42.5").first.click()
    drawer = page.get_by_role("complementary", name="Evidence and parameters inspector")
    drawer.wait_for()
    page.locator("#v2-param-scale").wait_for()
    page.screenshot(path=os.path.join(screenshots_dir, "draft-drawer-1280.png"), full_page=False)

    # 2b. Must-Fix #15 Repro A: unsubmitted parameter edit must survive an incoming SSE update.
    page.locator("#v2-param-scale").fill("3.75")
    assert page.locator("#v2-param-scale").input_value() == "3.75"
    # Accept the pending tracked change while the drawer is open to trigger a real SSE revision broadcast.
    page.get_by_role("button", name="Accept").click()
    page.locator("#v2-claim-claim-3").wait_for(timeout=10000)
    assert "Heat-inactivated TR9 shows no fluorescence rise" in page.locator("#v2-claim-claim-3").inner_text()
    page.wait_for_timeout(200)
    assert page.locator("#v2-param-scale").input_value() == "3.75", (
        f"Expected unsubmitted scale edit '3.75' to survive SSE update, got {page.locator('#v2-param-scale').input_value()!r}"
    )

    # 3. Edit scale parameter to 2 and click Re-run now (no AI); verify live draft updates without reload!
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

    # 4. Switch to Figures tab and verify exclusive active styling + rendered figure images.
    draft_tab = page.get_by_role("tab", name="Draft")
    figures_tab = page.get_by_role("tab", name="Figures")
    figures_tab.click()
    page.locator(".v2-figures-view").wait_for()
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

    # 5. Toggle dark theme and capture 1280x800 dark screenshot after theme transitions settle.
    page.get_by_role("button", name="Switch to dark mode").click()
    page.wait_for_function("() => document.documentElement.dataset.theme === 'dark'")
    page.wait_for_timeout(350)
    page.screenshot(path=os.path.join(screenshots_dir, "draft-dark-1280.png"), full_page=False)

    # 6. Resize to narrow 800x700 viewport, verify no horizontal overflow, capture screenshot.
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

  test("renders Living Results Draft in light/dark themes at 1280px & 800px, reruns params live, accepts tracked change, and renders figures", async (t: TestContext) => {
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

    // Populate a rich v2 project inside boardsFolder.
    const projectId = "tr9-viability";
    const projectTitle = "TR9 Fluorescence & Cell Viability";
    const projectDir = path.join(boardsFolder, projectId);
    const now = new Date().toISOString();

    await createProjectFolder(projectDir, {
      id: projectId,
      title: projectTitle,
      question: "Does TR9 drive a genuine post-stress fluorescence rise across independent assays?",
      scopeNotes: "Exclude mouse replicates; require leave-one-site-out robustness before replication.",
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
        authoredBy: { actor: "scientist" },
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "claim-2",
        text: "Pooled 3-site viability shift averages +{{chk-site-effect:pooled_diff:.2f}} units across Sites A–C.",
        evidence: [{ checkId: "chk-site-effect", role: "primary" }],
        competingGroupId: "tr9-mechanism",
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
      },
    };
    project = proposeChange(
      project,
      {
        id: "chg-add-control",
        kind: "add-claim",
        claimId: "claim-3",
        proposedText: "Heat-inactivated TR9 shows no fluorescence rise (negative control).",
        reason: "Recommended negative control claim to rule out dye auto-fluorescence.",
        agentProgram: "Codex",
        model: "gpt-5.4",
      },
      "agent",
      now,
    );
    await writeProject(projectDir, project);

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
