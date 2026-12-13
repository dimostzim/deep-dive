// Tests for Ticket 29: exporting pinned cards into a reproducible repository and scientific report.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { HtmlRenderer as CommonMarkHtmlRenderer, Parser as CommonMarkParser } from "commonmark";
import { chmod, cp, link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { FakeAgentProgram, FAKE_AGENT_PROGRAM_NAME, FAKE_MODEL, type FakeCard } from "../src/agent-programs/fake-agent-program.ts";
import {
  BoardStore,
  CARD_ORDER_FILE,
  CARDS_BEFORE_EVIDENCE_RULES_FILE,
  CARDS_FOLDER,
  ensureAppBoardStateInitialized,
  FINDINGS_FILE,
  INTEREST_PROFILE_FILE,
  readRemadeCardMarks,
  recordMemoryVersion,
  SOURCES_FOLDER,
  WORK_FOLDER,
} from "../src/server/board-store.ts";
import { configureFilesystemWorker, SYSTEM_PYTHON } from "../src/server/confined-fs.ts";
import { exportPinnedCards, InvalidExportRequest, makeExportSlug } from "../src/server/export-pinned.ts";
import { buildStyledSvg, CARD_STYLE, WONG_PALETTE } from "../src/server/figure-style.ts";
import { pinUvDownload } from "../src/server/python-environment.ts";
import { createExportReportInstruction, EXPORT_REPORT_FILE } from "../src/server/run-instruction.ts";
import { startServer, type RunningServer } from "../src/server/server.ts";
import type { BoardReport, ExportPinnedResponse } from "../src/shared/api.ts";
import { PYTHON_VERSION } from "../src/shared/card-record.ts";
import { writeTinyPaper } from "./tiny-paper.ts";

const execFileAsync = promisify(execFile);

const RENDERER_FOLDER = fileURLToPath(new URL("../src/renderer", import.meta.url));
const DIST_RENDERER_FOLDER = fileURLToPath(new URL("../dist/renderer", import.meta.url));
const STAND_IN_UV_FOLDER = fileURLToPath(new URL("stand-in-uv", import.meta.url));

// Minimal valid 1x1 PNG image.
const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
const TINY_PNG_BYTES = Buffer.from(TINY_PNG_BASE64, "base64");

function cardHtml(width: number, title: string, figure: string, text: string): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="card-width" content="${width}">
<title>${title}</title>
<style>${CARD_STYLE}</style>
</head>
<body>
<div class="figure">${figure}</div>
<h1>${title}</h1>
<p>${text}</p>
</body>
</html>
`;
}

function makeComputedSvg(label: string): string {
  return buildStyledSvg(
    1,
    200,
    label,
    `<path class="axis" d="M 48 16 V 156 H 284"/>
<line class="tick" x1="44" y1="156" x2="48" y2="156"/><text class="tick-label" x="40" y="160" text-anchor="end">0</text>
<line class="tick" x1="44" y1="36" x2="48" y2="36"/><text class="tick-label" x="40" y="40" text-anchor="end">10</text>
<text class="axis-label" x="166" y="186" text-anchor="middle">${label}</text>
<rect x="116" y="52" width="100" height="104" fill="${WONG_PALETTE.blue}" data-tip="${label}: 8.2"/>`,
  );
}

const COMPUTED_SCRIPT_A = `import csv
import json
from pathlib import Path
import figure_style

rows = list(csv.DictReader(Path("sources/growth.csv").open(encoding="utf-8")))
fig = figure_style.Figure(card_width=1, height=200, aria_label="Growth summary")
fig.axes(48, 16, 284, 156, [(166, "A")], [(156, "0"), (36, "10")], "Strain", "OD600 (a.u.)")
fig.bar(116, 52, 100, 104, fill=figure_style.PALETTE["blue"], tip="Strain A: 8.2")
figure_style.write_card_html("cards/computed-a.html", "Computed A", "Reproduced from growth.csv", fig)
Path("work/computed-a-out.json").write_text(json.dumps({"rows": len(rows)}), encoding="utf-8")
`;

const COMPUTED_SCRIPT_B = `from __future__ import annotations
import csv
import json
from pathlib import Path

rows = list(csv.DictReader(Path("sources/extra.csv").open(encoding="utf-8")))
Path("work/computed-b-out.json").write_text(json.dumps({"rows": len(rows)}), encoding="utf-8")
`;

const UNPINNED_SCRIPT = `from pathlib import Path
print(Path("sources/unpinned-only.csv").read_text(encoding="utf-8"))
`;

// Why the board does not show "computed-b" once its source "extra.csv" is replaced, and "insight-b", which rests on it.
const EXTRA_CSV_CHANGED = 'its source "extra.csv" is not the version the card was made from';
const INSIGHT_B_NOT_SHOWN = "its card record rests on cards that are not on the board: computed-b";

// The spec run script that the card record of "computed-a" lists is not in the board folder.
const COMPUTED_A_INCOMPLETE =
  'The export cannot run the scripts of the analysis plan that made card "computed-a": the script "work/analyses/j-abc123-growth/runs/tr-abc123def456/scripts/fit.py" is not in the board folder.';

function makeTestCards(): FakeCard[] {
  const base = { agentProgram: FAKE_AGENT_PROGRAM_NAME, model: FAKE_MODEL.name, date: "2026-12-10" };
  return [
    {
      id: "extracted-fig",
      html: cardHtml(
        1,
        "Figure 1a: optical density crop",
        `<img src="data:image/png;base64,${TINY_PNG_BASE64}" alt="Figure 1a">`,
        "Cropped from the main paper.",
      ),
      record: {
        ...base,
        kind: "extracted",
        source: "paper.pdf",
        page: 1,
        figure: "Figure 1a",
        caption: "Figure 1. Growth kinetics. a, Optical density measurements across replicates.",
        followUpQuestion: "How reproducible are the replicates?",
      },
    },
    {
      id: "computed-a",
      html: cardHtml(1, "Computed growth rate A", makeComputedSvg("Growth A"), "Calculated from growth.csv."),
      record: {
        ...base,
        kind: "computed",
        code: COMPUTED_SCRIPT_A,
        inputFiles: ["growth.csv"],
        packageVersions: { python: "3.12.7", numpy: "2.1.3", scipy: "1.14.1" },
        scripts: ["work/analyses/j-abc123-growth/runs/tr-abc123def456/scripts/fit.py"],
        followUpQuestion: "Does strain B follow the same kinetics?",
      },
    },
    {
      id: "computed-b",
      html: cardHtml(1, "Computed validation B", makeComputedSvg("Validation B"), "Calculated from extra.csv."),
      record: {
        ...base,
        kind: "computed",
        code: COMPUTED_SCRIPT_B,
        inputFiles: ["extra.csv"],
        packageVersions: { python: "3.12.7", numpy: "2.2.0", pandas: "2.2.3" },
        followUpQuestion: "Does extra.csv replicate growth.csv?",
      },
    },
    {
      id: "insight-link",
      html: cardHtml(
        2,
        "Growth rates align across datasets",
        `<svg viewBox="0 0 200 80"><rect x="10" y="10" width="180" height="60" fill="#0072b2"/></svg>`,
        "Both computed analyses confirm the paper figure.",
      ),
      record: {
        ...base,
        kind: "insight",
        restsOn: ["extracted-fig", "computed-a"],
        reasoning: "The computed slope matches the slope seen in Figure 1a.",
        followUpQuestion: "Which mutant deviates most?",
      },
    },
    {
      id: "growth-direction",
      html: `<!doctype html><html><head><meta charset="utf-8"><meta name="card-width" content="2"><style>${CARD_STYLE}</style></head><body><h1>Growth rates hold across datasets</h1></body></html>\n`,
      record: {
        ...base,
        kind: "direction",
        restsOn: ["extracted-fig", "computed-a", "insight-link"],
        conclusion: "Both datasets give the slope of Figure 1a.",
        limitation: "Both datasets come from strains A and B.",
        nextTest: "Test strain C.",
        followUpQuestion: "Does strain C follow?",
      },
    },
    {
      id: "unpinned-computed",
      html: cardHtml(1, "Unpinned extra analysis", makeComputedSvg("Unpinned"), "Should not be exported."),
      record: {
        ...base,
        kind: "computed",
        code: UNPINNED_SCRIPT,
        inputFiles: ["unpinned-only.csv"],
        packageVersions: { python: "3.12.7", matplotlib: "3.9.2" },
        followUpQuestion: "Ignore this unpinned card?",
      },
    },
  ];
}

/** Fails unless each text occurs in the report after the one before it. */
function assertInOrder(report: string, texts: readonly string[]): void {
  let position = -1;
  texts.forEach((text, index) => {
    const next = report.indexOf(text, position + 1);
    assert.ok(next > position, `expected "${text}" after "${texts[index - 1] ?? "the start"}" in REPORT.md:\n${report}`);
    position = next;
  });
}

async function waitForRunEnd(server: RunningServer, boardId: string): Promise<BoardReport> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const res = await fetch(`${server.url}api/boards/${encodeURIComponent(boardId)}`, { headers: server.authHeaders });
    assert.equal(res.status, 200);
    const board = (await res.json()) as BoardReport;
    if (board.run === null && board.targetedRuns.length === 0) return board;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for board run to finish.");
}

async function pinCard(server: RunningServer, boardId: string, cardId: string): Promise<BoardReport> {
  const res = await fetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/cards/${encodeURIComponent(cardId)}/actions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...server.authHeaders },
    body: JSON.stringify({ action: "pin" }),
  });
  assert.equal(res.status, 200);
  return (await res.json()) as BoardReport;
}

describe("POST /api/boards/:boardId/export-pinned", () => {
  let rootDir: string;
  let boardsFolder: string;
  let dataFolder: string;
  let sourcesDir: string;
  let exportDest: string;
  let fakeAgent: FakeAgentProgram;
  let server: RunningServer;
  let recordedExports: string[];
  let boardId: string;
  function apiFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    for (const [k, v] of Object.entries(server.authHeaders)) {
      if (!headers.has(k)) headers.set(k, v);
    }
    return fetch(input, { ...init, headers });
  }

  async function setAcceptedMemory(boardFolder: string, kind: "interest-profile" | "findings", text: string | undefined): Promise<void> {
    const file = kind === "findings" ? FINDINGS_FILE : INTEREST_PROFILE_FILE;
    if (text === undefined) await rm(path.join(boardFolder, file), { force: true });
    else await writeFile(path.join(boardFolder, file), text);
    await recordMemoryVersion(boardFolder, kind, "", text ?? "", { by: "user" }, dataFolder);
  }


  beforeEach(async () => {
    rootDir = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-export-test-")));
    boardsFolder = path.join(rootDir, "boards");
    dataFolder = path.join(rootDir, "data");
    sourcesDir = path.join(rootDir, "incoming-sources");
    exportDest = path.join(rootDir, "exports");
    await Promise.all([
      mkdir(boardsFolder, { recursive: true }),
      mkdir(dataFolder, { recursive: true }),
      mkdir(sourcesDir, { recursive: true }),
      mkdir(exportDest, { recursive: true }),
    ]);

    await Promise.all([
      writeTinyPaper(path.join(sourcesDir, "paper.pdf")),
      writeFile(path.join(sourcesDir, "growth.csv"), "strain,od600\nA,0.82\nB,0.61\n"),
      writeFile(path.join(sourcesDir, "extra.csv"), "strain,od600\nA,0.80\nB,0.59\nC,0.44\n"),
      writeFile(path.join(sourcesDir, "unpinned-only.csv"), "secret,value\nx,999\n"),
    ]);

    fakeAgent = new FakeAgentProgram(makeTestCards());
    recordedExports = [];
    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder: RENDERER_FOLDER,
      agentPrograms: [fakeAgent],
      cardCheckIntervalMs: 25,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      onExportCreated: (folder) => recordedExports.push(folder),
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    const createRes = await apiFetch(`${server.url}api/boards`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Bacterial Growth Study",
        interestLine: "Compare strain doubling times across datasets.",
        sourcePaths: [
          path.join(sourcesDir, "paper.pdf"),
          path.join(sourcesDir, "growth.csv"),
          path.join(sourcesDir, "extra.csv"),
          path.join(sourcesDir, "unpinned-only.csv"),
        ],
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as BoardReport;
    boardId = created.id;
    await waitForRunEnd(server, boardId);
  });

  afterEach(async () => {
    await server.close();
    await rm(rootDir, { recursive: true, force: true });
  });

  test("exports complete repository structure, extracts SVG and PNG figures, merges package conflicts, and runs scripts/run_all.py", async () => {
    // Also add a user custom card with a PNG image and pin it.
    const addUserRes = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/cards`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Bench Replicate Note",
        note: "Confirmed replicate 3 matched strain A.",
        image: { name: "bench.png", mimeType: "image/png", dataBase64: TINY_PNG_BASE64 },
      }),
    });
    assert.equal(addUserRes.status, 201);
    const boardWithUser = (await addUserRes.json()) as BoardReport;
    const userCardId = boardWithUser.cards.find((c) => c.id.startsWith("user-"))!.id;

    // Pin in reverse display order (most recently pinned appears first on the board).
    await pinCard(server, boardId, userCardId);
    await pinCard(server, boardId, "insight-link");
    await pinCard(server, boardId, "computed-b");
    await pinCard(server, boardId, "computed-a");
    await pinCard(server, boardId, "extracted-fig");

    const exportRes = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        destinationFolder: exportDest,
        title: "Growth Kinetics Report",
        notes: "Primary findings from our December replicates.",
        initGit: false,
      }),
    });
    assert.equal(exportRes.status, 201);
    const exported = (await exportRes.json()) as ExportPinnedResponse;

    assert.equal(exported.exportFolder, path.join(exportDest, "growth-kinetics-report"));
    assert.deepEqual(recordedExports, [exported.exportFolder]);
    assert.equal(exported.pinnedCount, 5);
    assert.equal(exported.sourcesCount, 3);
    assert.equal(exported.scriptsCount, 2);
    assert.equal(exported.figuresCount, 5);
    assert.equal(exported.gitInitialized, false);
    assert.equal(exported.reportSynthesized, false);
    assert.deepEqual(exported.packageConflicts, [
      {
        packageName: "numpy",
        versions: [
          { cardId: "computed-a", version: "2.1.3" },
          { cardId: "computed-b", version: "2.2.0" },
        ],
      },
    ]);

    // Sources directory contains ONLY referenced sources (unpinned-only.csv excluded).
    const exportedSources = (await readdir(path.join(exported.exportFolder, "sources"))).sort();
    assert.deepEqual(exportedSources, ["extra.csv", "growth.csv", "paper.pdf"]);
    assert.equal(
      await readFile(path.join(exported.exportFolder, "sources", "growth.csv"), "utf8"),
      "strain,od600\nA,0.82\nB,0.61\n",
    );

    // Figures directory contains extracted PNGs and XML-headed SVGs.
    const exportedFigures = (await readdir(path.join(exported.exportFolder, "figures"))).sort();
    assert.deepEqual(exportedFigures, [
      "computed-a.svg",
      "computed-b.svg",
      "extracted-fig.png",
      "insight-link.svg",
      `${userCardId}.png`,
    ]);
    const svgText = await readFile(path.join(exported.exportFolder, "figures", "computed-a.svg"), "utf8");
    assert.ok(svgText.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n'), "SVG must start with XML declaration");
    assert.match(svgText, /<svg[^>]+xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.match(svgText, /viewBox="0 0 300 200"/);
    assert.deepEqual(await readFile(path.join(exported.exportFolder, "figures", "extracted-fig.png")), TINY_PNG_BYTES);
    assert.deepEqual(await readFile(path.join(exported.exportFolder, "figures", `${userCardId}.png`)), TINY_PNG_BYTES);

    // Scripts directory contains both computed scripts, figure_style.py, and run_all.py.
    const exportedScripts = (await readdir(path.join(exported.exportFolder, "scripts"))).sort();
    assert.deepEqual(exportedScripts, ["computed-a.py", "computed-b.py", "figure_style.py", "run_all.py"]);

    // requirements.txt and pyproject.toml merge packages, exclude python and unpinned matplotlib, and note conflict.
    const requirementsTxt = await readFile(path.join(exported.exportFolder, "requirements.txt"), "utf8");
    assert.match(requirementsTxt, /^numpy==2\.1\.3$/m);
    assert.match(requirementsTxt, /^pandas==2\.2\.3$/m);
    assert.match(requirementsTxt, /^scipy==1\.14\.1$/m);
    assert.match(requirementsTxt, /Version conflict across cards.*computed-a==2\.1\.3.*computed-b==2\.2\.0/);
    assert.doesNotMatch(requirementsTxt, /python==/);
    assert.doesNotMatch(requirementsTxt, /matplotlib/);

    const pyprojectToml = await readFile(path.join(exported.exportFolder, "pyproject.toml"), "utf8");
    assert.match(pyprojectToml, /name = "growth-kinetics-report"/);
    assert.match(pyprojectToml, /requires-python = ">=3\.12"/);
    assert.match(pyprojectToml, /"numpy==2\.1\.3"/);
    assert.match(pyprojectToml, /"scipy==1\.14\.1"/);
    assert.match(pyprojectToml, /"pandas==2\.2\.3"/);

    // .gitignore ignores venv, pycache, DS_Store, work/, and cards/ so running run_all.py keeps git status clean.
    const gitignore = await readFile(path.join(exported.exportFolder, ".gitignore"), "utf8");
    assert.ok(gitignore.includes(".venv/"));
    assert.ok(gitignore.includes("__pycache__/"));
    assert.ok(gitignore.includes(".DS_Store"));
    assert.ok(gitignore.includes("work/"));
    assert.ok(gitignore.includes("cards/"));

    // README.md includes directory guide, uv steps, and package conflict table.
    const readme = await readFile(exported.readmePath, "utf8");
    assert.match(readme, /^# Growth Kinetics Report/m);
    assert.match(readme, /uv venv --python 3\.12/);
    assert.match(readme, /uv pip install -r requirements\.txt/);
    assert.match(readme, /scripts\/run_all\.py/);
    assert.match(readme, /## Package Version Conflicts/);
    assert.match(readme, /`numpy`/);

    // REPORT.md follows the board's findings note: each finding that names a pinned card, with its card as a figure,
    // then the pinned cards that no finding names, the findings left out, and the methods in figure order.
    const report = await readFile(exported.reportPath, "utf8");
    assert.match(report, /^# Growth Kinetics Report/m);
    assert.ok(report.includes("Primary findings from our December replicates."));
    assert.ok(report.includes("Compare strain doubling times across datasets."));
    assert.ok(report.includes("![Figure 1a: optical density crop](figures/extracted-fig.png)"));
    assert.ok(report.includes("![Computed growth rate A](figures/computed-a.svg)"));
    assert.ok(report.includes("Figure 1. Growth kinetics. a, Optical density measurements across replicates."));
    assert.ok(report.includes("The computed slope matches the slope seen in Figure 1a."));
    assert.ok(!report.includes("unpinned-computed"), "Unpinned card must not appear in REPORT.md");

    assertInOrder(report, [
      "## Introduction\n\nCompare strain doubling times across datasets.",
      "## Results",
      "### Computed growth rate A holds.\n\n#### Figure 1. Computed growth rate A",
      "### Computed validation B holds.\n\n#### Figure 2. Computed validation B",
      "### Growth rates align across datasets holds.\n\n#### Figure 3. Growth rates align across datasets",
      "### Other pinned cards",
      "#### Figure 4. Figure 1a: optical density crop",
      "#### Figure 5. Bench Replicate Note",
      "## Methods and reproducibility",
      "| 1 | `computed-a` | computed | Computed from growth.csv | fake agent program \\(fake-model\\) | 2026-12-10 | `sources/growth.csv` | `scripts/computed-a.py` | `figures/computed-a.svg` |",
      "| 4 | `extracted-fig` |",
      "### Card Details",
      '- `computed-a`: **Incomplete:** the export cannot run the scripts of the analysis plan that made this card: the script "work/analyses/j-abc123-growth/runs/tr-abc123def456/scripts/fit.py" is not in the board folder.',
      "- `insight-link`: **Rests on:** `extracted-fig`, `computed-a`; **Reasoning:** The computed slope matches the slope seen in Figure 1a.",
      "## Sources",
      "## Research Notes\n\nPrimary findings from our December replicates.",
      "## Not included in this report",
      "Findings of the board that this report leaves out, and why:",
      "- Unpinned extra analysis holds. *(names no pinned card)*",
    ]);
    // A figure shows its picture, its text and, for an extracted card, its source; how it was made goes to the methods.
    assert.ok(report.includes("#### Figure 4. Figure 1a: optical density crop\n\n![Figure 1a: optical density crop](figures/extracted-fig.png)\n\nCropped from the main paper.\n\n- **Source:** Figure 1a on page 1 of `sources/paper.pdf`\n- **Source caption:** Figure 1. Growth kinetics."));
    assert.ok(!report.includes("Card ID:") && !report.includes("Follow-up question") && !report.includes("**Packages:**"));
    // A section with nothing to say is left out: no summary or discussion without the writer, no negative result.
    for (const heading of ["## Summary", "## Negative results", "## Discussion"]) {
      assert.ok(!report.includes(heading), `${heading} must be left out`);
    }
    // The board's current direction card is not pinned, and the report says so.
    assert.ok(report.includes("## Conclusion and next steps\n\nThe board's current direction is not in this report.\n\n## Methods and reproducibility"), report);

    // manifest.json is complete and valid.
    const manifest = JSON.parse(await readFile(exported.manifestPath, "utf8")) as {
      title: string;
      cards: { id: string }[];
      sources: string[];
      packageConflicts: unknown[];
    };
    assert.equal(manifest.title, "Growth Kinetics Report");
    assert.deepEqual(
      manifest.cards.map((c) => c.id),
      ["extracted-fig", "computed-a", "computed-b", "insight-link", userCardId],
    );
    assert.deepEqual(manifest.sources, ["sources/extra.csv", "sources/growth.csv", "sources/paper.pdf"]);
    assert.equal(manifest.packageConflicts.length, 1);

    // Actually execute exported scripts/run_all.py with Python inside the exported repository!
    const runResult = await execFileAsync("python3", ["scripts/run_all.py"], { cwd: exported.exportFolder, timeout: 20_000 });
    assert.match(runResult.stdout, /Finished 2 script\(s\)\./);
    const outA = JSON.parse(await readFile(path.join(exported.exportFolder, "work", "computed-a-out.json"), "utf8")) as { rows: number };
    const outB = JSON.parse(await readFile(path.join(exported.exportFolder, "work", "computed-b-out.json"), "utf8")) as { rows: number };
    assert.equal(outA.rows, 2);
    assert.equal(outB.rows, 3);
    const regeneratedCard = await readFile(path.join(exported.exportFolder, "cards", "computed-a.html"), "utf8");
    assert.match(regeneratedCard, /deep-dive-nature-v2/);
  });

  test("exports the spec run scripts that made a card in the order they ran, so that run_all.py makes its results in an empty folder, and marks a card whose scripts read a file that no script it lists made", async () => {
    const boardFolder = path.join(boardsFolder, boardId);
    const runFolder = "work/analyses/j-abc123-two-step/runs/tr-0123456789ab";
    const rates = `${runFolder}/scripts/rates.py`;
    const summary = `${runFolder}/scripts/summary.py`;
    await mkdir(path.join(boardFolder, runFolder, "scripts"), { recursive: true });
    await mkdir(path.join(boardFolder, runFolder, "outputs"), { recursive: true });
    await writeFile(
      path.join(boardFolder, rates),
      `import csv\nrows = list(csv.DictReader(open("sources/growth.csv")))\nwith open("${runFolder}/outputs/rates.csv", "w") as out:\n    out.write("strain,rate\\n")\n    for row in rows:\n        out.write(f"{row['strain']},{float(row['od600']) * 2}\\n")\n`,
    );
    await writeFile(
      path.join(boardFolder, summary),
      `lines = open("${runFolder}/outputs/rates.csv").read().splitlines()[1:]\nopen("${runFolder}/outputs/summary.txt", "w").write(f"{len(lines)} strains\\n")\n`,
    );
    await writeFile(
      path.join(boardFolder, runFolder, "manifest.json"),
      JSON.stringify({
        specId: "j-abc123-two-step",
        title: "Two steps",
        runId: "tr-0123456789ab",
        startedAt: "2026-12-12T10:00:00.000Z",
        endedAt: "2026-12-12T10:05:00.000Z",
        outcome: "done",
        agentProgram: FAKE_AGENT_PROGRAM_NAME,
        model: FAKE_MODEL.name,
        summary: "Rates and their summary.",
        scripts: [rates, summary],
        outputs: [
          { file: `${runFolder}/outputs/rates.csv`, description: "Rates.", scripts: [rates] },
          { file: `${runFolder}/outputs/summary.txt`, description: "Summary.", scripts: [summary] },
        ],
        cardIds: ["two-step", "summary-only"],
      }),
    );
    const record = {
      agentProgram: FAKE_AGENT_PROGRAM_NAME,
      model: FAKE_MODEL.name,
      date: "2026-12-12",
      kind: "computed",
      code: "print('made by the spec run scripts')",
      inputFiles: ["growth.csv"],
      packageVersions: { python: "3.12.7" },
      followUpQuestion: "Do the rates hold?",
    };
    // Importing a helper module from the scripts folder leaves a __pycache__ folder there, which an agent may list.
    const compiledRates = `${runFolder}/scripts/__pycache__/rates.cpython-312.pyc`;
    await mkdir(path.dirname(path.join(boardFolder, compiledRates)));
    await writeFile(path.join(boardFolder, compiledRates), "compiled\n");
    for (const [cardId, scripts] of [["two-step", [rates, compiledRates, summary]], ["summary-only", [summary]]] as const) {
      await writeFile(path.join(boardFolder, CARDS_FOLDER, `${cardId}.html`), cardHtml(1, `Card ${cardId}`, makeComputedSvg(cardId), "From two steps."));
      await writeFile(path.join(boardFolder, CARDS_FOLDER, `${cardId}.json`), JSON.stringify({ ...record, scripts }));
    }
    const exportCards = async (title: string): Promise<ExportPinnedResponse> => {
      const res = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ destinationFolder: exportDest, title, initGit: true }),
      });
      assert.equal(res.status, 201);
      return (await res.json()) as ExportPinnedResponse;
    };

    await pinCard(server, boardId, "two-step");
    const complete = await exportCards("Two Steps");
    const emptyFolder = await mkdtemp(path.join(tmpdir(), "deep-dive-export-run-"));
    try {
      await cp(complete.exportFolder, emptyFolder, { recursive: true });
      const runResult = await execFileAsync("python3", ["scripts/run_all.py"], { cwd: emptyFolder, timeout: 20_000 });
      assert.match(runResult.stdout, new RegExp(`==> Running ${rates}\\n==> Running ${summary}\\n`));
      assert.equal(await readFile(path.join(emptyFolder, runFolder, "outputs", "summary.txt"), "utf8"), "2 strains\n");
      assert.equal((await execFileAsync("git", ["status", "--porcelain"], { cwd: emptyFolder })).stdout, "");
      assert.deepEqual((await execFileAsync("git", ["ls-files", "work"], { cwd: emptyFolder })).stdout.trim().split("\n"), [rates, summary]);
    } finally {
      await rm(emptyFolder, { recursive: true, force: true });
    }
    type ManifestCard = { id: string; scripts?: string[]; script?: string; incomplete?: string };
    const scriptFields = ({ id, scripts, script, incomplete }: ManifestCard): ManifestCard => ({ id, scripts, script, incomplete });
    const completeManifest = JSON.parse(await readFile(complete.manifestPath, "utf8")) as { cards: ManifestCard[] };
    assert.deepEqual(completeManifest.cards.map(scriptFields), [{ id: "two-step", scripts: [rates, summary], script: undefined, incomplete: undefined }]);
    assert.ok((await readFile(complete.reportPath, "utf8")).includes(`**Scripts, in the order they run:** \`${rates}\`, \`${summary}\``));

    await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/cards/two-step/actions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "unpin" }),
    });
    await pinCard(server, boardId, "summary-only");
    const incomplete = await exportCards("Summary Only");
    const reason = `"${summary}" reads "${runFolder}/outputs/rates.csv", which "${rates}" made, and the card record does not list that script`;
    const incompleteManifest = JSON.parse(await readFile(incomplete.manifestPath, "utf8")) as { cards: ManifestCard[] };
    assert.deepEqual(incompleteManifest.cards.map(scriptFields), [{ id: "summary-only", scripts: undefined, script: "scripts/summary-only.py", incomplete: reason }]);
    assert.ok(incomplete.warnings.includes(`The export cannot run the scripts of the analysis plan that made card "summary-only": ${reason}.`));
    assert.ok((await readFile(incomplete.reportPath, "utf8")).includes("**Incomplete:** the export cannot run the scripts of the analysis plan that made this card:"));

    // A manifest shortened to stay under its size limit leaves the outputs to the run's outputs file.
    const manifestPath = path.join(boardFolder, runFolder, "manifest.json");
    const fullManifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
    await writeFile(manifestPath, JSON.stringify({ ...fullManifest, outputs: [], filesLeftOut: 2 }));
    await writeFile(
      path.join(boardFolder, runFolder, "outputs.json"),
      JSON.stringify({
        outcome: "done",
        summary: "Rates and their summary.",
        outputs: [
          { file: "outputs/rates.csv", description: "Rates.", scripts: ["scripts/rates.py"] },
          { file: "outputs/summary.txt", description: "Summary.", scripts: ["scripts/summary.py"] },
        ],
      }),
    );
    const fromOutputsFile = JSON.parse(await readFile((await exportCards("Shortened Manifest")).manifestPath, "utf8")) as { cards: ManifestCard[] };
    assert.equal(fromOutputsFile.cards[0]?.incomplete, reason);
    await rm(path.join(boardFolder, runFolder, "outputs.json"));
    const unknownMakers = JSON.parse(await readFile((await exportCards("No Outputs File")).manifestPath, "utf8")) as { cards: ManifestCard[] };
    assert.equal(
      unknownMakers.cards[0]?.incomplete,
      `neither the manifest nor the outputs file of the run "${runFolder}" lists all its files with the scripts that made them`,
    );
  });

  test("omits figure_style.py when no computed cards are pinned and still runs scripts/run_all.py cleanly", async () => {
    await pinCard(server, boardId, "extracted-fig");
    const res = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationFolder: exportDest, initGit: false }),
    });
    assert.equal(res.status, 201);
    const exported = (await res.json()) as ExportPinnedResponse;
    const scripts = await readdir(path.join(exported.exportFolder, "scripts"));
    assert.deepEqual(scripts, ["run_all.py"]);
    const runResult = await execFileAsync("python3", ["scripts/run_all.py"], { cwd: exported.exportFolder, timeout: 10_000 });
    assert.match(runResult.stdout, /No computed card scripts to run\./);
  });

  test("puts each pinned direction card under Conclusion and next steps word for word, the current one first, and a direction card made before its card record held its parts as its titled paragraph", async () => {
    const boardFolder = path.join(boardsFolder, boardId);
    // A direction card made before its card record held its parts stays shown on a board that had it then.
    await writeFile(
      path.join(boardFolder, CARDS_FOLDER, "earlier-direction.html"),
      cardHtml(2, "Strain B slows late", "", "Strain B slows after 10 h in both datasets."),
    );
    await writeFile(
      path.join(boardFolder, CARDS_FOLDER, "earlier-direction.json"),
      JSON.stringify({ kind: "direction", agentProgram: FAKE_AGENT_PROGRAM_NAME, model: FAKE_MODEL.name, date: "2026-12-01", restsOn: ["extracted-fig", "computed-a"] }),
    );
    const stateFolder = await ensureAppBoardStateInitialized(boardFolder, dataFolder);
    await rm(path.join(stateFolder, CARDS_BEFORE_EVIDENCE_RULES_FILE));
    await rm(path.join(stateFolder, `${CARDS_BEFORE_EVIDENCE_RULES_FILE}.bak`), { force: true });
    await pinCard(server, boardId, "earlier-direction");
    await pinCard(server, boardId, "growth-direction");
    const res = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationFolder: exportDest, initGit: false }),
    });
    assert.equal(res.status, 201);
    const exported = (await res.json()) as ExportPinnedResponse;
    assert.deepEqual(exported.warnings, []);
    assert.equal(exported.figuresCount, 0);
    const report = await readFile(exported.reportPath, "utf8");
    // A direction card is text: a titled paragraph without a figure number, and no figure in the methods. The direction
    // card written last is the board's current direction, so "growth-direction" is an earlier one, with its own limitation.
    assertInOrder(report, [
      "## Conclusion and next steps\n\n### Strain B slows late\n\nStrain B slows after 10 h in both datasets.\n\n",
      "### Growth rates hold across datasets\n\n*Earlier direction, made 2026-12-10.*\n\nBoth datasets give the slope of Figure 1a.\n\n**Limitation:** Both datasets come from strains A and B.\n\n**Next step:** Test strain C.\n\n## Methods and reproducibility",
      "| — | `growth-direction` | direction |",
      "| — | `earlier-direction` | direction |",
      "- `growth-direction`: **Rests on:** `extracted-fig`, `computed-a`, `insight-link`",
    ]);
    assert.ok(!report.includes("Figure 1."));
    for (const text of ["Both datasets come from strains A and B.", "Both datasets give the slope of Figure 1a.", "Test strain C."]) {
      assert.equal(report.split(text).length, 2, `"${text}" is written once`);
    }

    // Without a pinned direction card that holds a limitation, the discussion has no Limitations paragraph.
    const withoutLimitation = await exportPinnedCards({
      boardId,
      boardFolder,
      boardsFolder,
      boardReport: { ...(await waitForRunEnd(server, boardId)), cards: [{ id: "earlier-direction", width: 2, version: "v1", pinned: true, thumbsUp: false, isNew: false }] },
      appDataFolder: dataFolder,
      request: { destinationFolder: exportDest, title: "No Limitation", initGit: false },
    });
    const reportWithoutLimitation = await readFile(withoutLimitation.reportPath, "utf8");
    assert.ok(reportWithoutLimitation.includes("## Conclusion and next steps\n\n### Strain B slows late"));
    assert.ok(!reportWithoutLimitation.includes("## Discussion") && !reportWithoutLimitation.includes("**Limitations**"));
  });

  test("marks a pinned earlier direction card as earlier, with its date and its own limitation, and says when the board's current direction is not in the report", async () => {
    const boardFolder = path.join(boardsFolder, boardId);
    // A newer direction card becomes the board's current direction, so "growth-direction" is now an earlier one.
    await writeFile(
      path.join(boardFolder, CARDS_FOLDER, "later-direction.html"),
      `<!doctype html><html><head><meta charset="utf-8"><meta name="card-width" content="2"><style>${CARD_STYLE}</style></head><body><h1>Strain C breaks the pattern</h1></body></html>\n`,
    );
    await writeFile(
      path.join(boardFolder, CARDS_FOLDER, "later-direction.json"),
      JSON.stringify({
        kind: "direction",
        agentProgram: FAKE_AGENT_PROGRAM_NAME,
        model: FAKE_MODEL.name,
        date: "2026-12-11",
        restsOn: ["extracted-fig", "computed-a", "insight-link"],
        conclusion: "The slope does not hold for strain C.",
        limitation: "Strain C has one replicate.",
        nextTest: "Repeat strain C.",
        followUpQuestion: "Why does strain C differ?",
      }),
    );
    const board = await waitForRunEnd(server, boardId);
    assert.deepEqual(
      board.cards.filter((card) => card.direction !== undefined).map((card) => [card.id, card.direction!.isCurrent]),
      [["growth-direction", false], ["later-direction", true]].filter(([cardId]) => board.cards.some((card) => card.id === cardId)),
    );
    await pinCard(server, boardId, "growth-direction");

    let instruction = "";
    const exported = await exportPinnedCards({
      boardId,
      boardFolder,
      boardsFolder,
      boardReport: await waitForRunEnd(server, boardId),
      appDataFolder: dataFolder,
      request: { destinationFolder: exportDest, title: "Earlier Direction", initGit: false, synthesizeReport: true },
      synthesizeNarrative: async (text) => {
        instruction = text;
        return { ok: true, markdown: "## Summary\n\nThe slope holds for strains A and B.\n" };
      },
    });
    const report = await readFile(exported.reportPath, "utf8");
    assert.ok(
      report.includes(
        "## Conclusion and next steps\n\nThe board's current direction is not in this report.\n\n### Growth rates hold across datasets\n\n*Earlier direction, made 2026-12-10.*\n\nBoth datasets give the slope of Figure 1a.\n\n**Limitation:** Both datasets come from strains A and B.\n\n**Next step:** Test strain C.\n\n",
      ),
      report,
    );
    assert.ok(!report.includes("## Discussion") && !report.includes("**Limitations**"), "an earlier direction's limitation stays with it");
    assert.ok(!report.includes("The slope does not hold for strain C."), "the unpinned current direction is not printed");
    const briefs = (JSON.parse(/```json\n([\s\S]*?)\n```/.exec(instruction)![1]!) as { pinnedCards: { id: string; direction?: unknown }[] }).pinnedCards;
    assert.deepEqual(briefs.find((brief) => brief.id === "growth-direction")?.direction, { isCurrent: false, made: "2026-12-10" });
    assert.match(instruction, /never write an earlier direction as the conclusion of the report\. The board's current direction is not in this export, so write no conclusion as the board's direction\./);

    // With the current direction pinned too, it comes first with its limitation under Discussion, and the earlier one after it.
    await pinCard(server, boardId, "later-direction");
    const withCurrent = await exportPinnedCards({
      boardId,
      boardFolder,
      boardsFolder,
      boardReport: await waitForRunEnd(server, boardId),
      appDataFolder: dataFolder,
      request: { destinationFolder: exportDest, title: "Both Directions", initGit: false },
    });
    const reportWithCurrent = await readFile(withCurrent.reportPath, "utf8");
    assertInOrder(reportWithCurrent, [
      "## Discussion\n\n**Limitations**\n\nStrain C has one replicate.\n\n## Conclusion and next steps\n\n### Strain C breaks the pattern\n\nThe slope does not hold for strain C.\n\n**Next step:** Repeat strain C.\n\n### Growth rates hold across datasets\n\n*Earlier direction, made 2026-12-10.*",
    ]);
    assert.ok(!reportWithCurrent.includes("current direction is not in this report"));
  });

  test("says under a finding which of the cards it names outside the export had a source replaced, and adds nothing for a Remake whose replacement was refused", async () => {
    const boardFolder = path.join(boardsFolder, boardId);
    await setAcceptedMemory(boardFolder, "findings", "## Established\n- Strains A and B agree across datasets. (cards: computed-a, computed-b, insight-link)\n");
    await pinCard(server, boardId, "computed-a");
    // The source of the unpinned "computed-b" is replaced after the findings note was written. A Remake of the unpinned
    // "insight-link" whose replacement failed the check keeps the card in its saved outcome, and the card stays as it was.
    await writeFile(path.join(boardFolder, SOURCES_FOLDER, "extra.csv"), "strain,od600\nA,0.41\nB,0.93\n");
    const store = new BoardStore(boardsFolder, { agentProgram: FAKE_AGENT_PROGRAM_NAME, model: FAKE_MODEL.name, effort: "none" }, dataFolder);
    await store.recordTargetedRemakeOutcome(boardFolder, "insight-link", { lineNumber: 1000, outputCardIds: ["insight-link"] });

    let instruction = "";
    const exported = await exportPinnedCards({
      boardId,
      boardFolder,
      boardsFolder,
      boardReport: await waitForRunEnd(server, boardId),
      appDataFolder: dataFolder,
      request: { destinationFolder: exportDest, title: "Changed Cards", initGit: false, synthesizeReport: true },
      synthesizeNarrative: async (text) => {
        instruction = text;
        return { ok: true, markdown: "" };
      },
    });
    const report = await readFile(exported.reportPath, "utf8");
    assert.ok(
      report.includes(
          `### Strains A and B agree across datasets.\n\n*Also rests on 2 cards not in this export. "Computed validation B" is not shown on the board: ${EXTRA_CSV_CHANGED}. Since this finding was written, the source "extra.csv" of "Computed validation B" was replaced. The finding has not been checked again since.*`,
      ),
      report,
    );
    const parts = (JSON.parse(/```json\n([\s\S]*?)\n```/.exec(instruction)![1]!) as { parts: { heading: string }[] }).parts;
    assert.deepEqual(parts.find((part) => part.heading === "Result 1"), {
      heading: "Result 1",
      finding: "Strains A and B agree across datasets.",
      cards: ["computed-a"],
      cardsNotInExport: 2,
      changesSinceFinding: [
        `"Computed validation B" is not shown on the board: ${EXTRA_CSV_CHANGED}.`,
        'Since this finding was written, the source "extra.csv" of "Computed validation B" was replaced.',
      ],
    });
    assert.match(instruction, /When it has `changesSinceFinding`, those cards changed after the finding was written: do not write the finding as settled/);

    // A card outside the export that did not change adds nothing.
    await setAcceptedMemory(boardFolder, "findings", "## Established\n- Strain A matches the paper. (cards: computed-a, extracted-fig)\n");
    const unchanged = await exportPinnedCards({
      boardId,
      boardFolder,
      boardsFolder,
      boardReport: await waitForRunEnd(server, boardId),
      appDataFolder: dataFolder,
      request: { destinationFolder: exportDest, title: "Unchanged Cards", initGit: false },
    });
    const unchangedReport = await readFile(unchanged.reportPath, "utf8");
    assert.ok(unchangedReport.includes("*Also rests on 1 card not in this export.*"), unchangedReport);
    assert.ok(!unchangedReport.includes("Since this finding was written"));
  });

  test("says under a finding when a card it names outside the export rests on a card whose source was replaced, and why that card is not shown", async () => {
    const boardFolder = path.join(boardsFolder, boardId);
    // An unpinned insight card whose own record names no source rests on "computed-b".
    await writeFile(path.join(boardFolder, CARDS_FOLDER, "insight-b.html"), cardHtml(2, "Strain B follows strain A", makeComputedSvg("Insight B"), "Both strains share one slope."));
    await writeFile(
      path.join(boardFolder, CARDS_FOLDER, "insight-b.json"),
      JSON.stringify({ kind: "insight", agentProgram: FAKE_AGENT_PROGRAM_NAME, model: FAKE_MODEL.name, date: "2026-12-10", restsOn: ["computed-b"], reasoning: "The slopes match.", followUpQuestion: "Does strain C follow?" }),
    );
    assert.ok((await waitForRunEnd(server, boardId)).cards.some((card) => card.id === "insight-b"));
    await setAcceptedMemory(boardFolder, "findings", "## Established\n- Strains A and B agree. (cards: computed-a, insight-b)\n");
    await pinCard(server, boardId, "computed-a");
    await writeFile(path.join(boardFolder, SOURCES_FOLDER, "extra.csv"), "strain,od600\nA,0.41\nB,0.93\n");
    const exported = await exportPinnedCards({
      boardId,
      boardFolder,
      boardsFolder,
      boardReport: await waitForRunEnd(server, boardId),
      appDataFolder: dataFolder,
      request: { destinationFolder: exportDest, title: "One Card Away", initGit: false },
    });
    const report = await readFile(exported.reportPath, "utf8");
    assert.ok(
      report.includes(
        `### Strains A and B agree.\n\n*Also rests on 1 card not in this export. "Strain B follows strain A" is not shown on the board: ${INSIGHT_B_NOT_SHOWN}. Since this finding was written, the source "extra.csv" of "Computed validation B", which "Strain B follows strain A" rests on, was replaced. The finding has not been checked again since.*`,
      ),
      report,
    );
  });

  test("prints beside a pinned card each disputed finding that names it, and tells the writer", async () => {
    const boardFolder = path.join(boardsFolder, boardId);
    await setAcceptedMemory(boardFolder, "findings", "## Established\n- [disputed] Strain A grows fastest. (cards: computed-a)\n");
    await pinCard(server, boardId, "computed-a");
    let instruction = "";
    const exported = await exportPinnedCards({
      boardId,
      boardFolder,
      boardsFolder,
      boardReport: await waitForRunEnd(server, boardId),
      appDataFolder: dataFolder,
      request: { destinationFolder: exportDest, title: "Disputed", initGit: false, synthesizeReport: true },
      synthesizeNarrative: async (text) => {
        instruction = text;
        return { ok: true, markdown: "" };
      },
    });
    const report = await readFile(exported.reportPath, "utf8");
    const disputed = "A finding that names this card is disputed: Strain A grows fastest.";
    assert.ok(report.includes(`## Results\n\n#### Figure 1. Computed growth rate A\n\n*${disputed}*\n\n`), report);
    assert.ok(report.includes("- Strain A grows fastest. *(disputed)*"));
    const briefs = (JSON.parse(/```json\n([\s\S]*?)\n```/.exec(instruction)![1]!) as { pinnedCards: { id: string; disputedFindings?: string[] }[] }).pinnedCards;
    assert.deepEqual(briefs.find((brief) => brief.id === "computed-a")?.disputedFindings, [disputed]);
    assert.match(instruction, /A pinned card with `disputedFindings` is named by a finding that is disputed: do not write the card's claim as settled\./);
  });

  test("says under a marked finding and beside a marked pinned card which remade cards they rest on, once each, until a board run checks them", async () => {
    const boardFolder = path.join(boardsFolder, boardId);
    const findings = [
      "Strain A grows fastest. (cards: computed-a, computed-b)",
      "Strain A lags early. (cards: computed-a)",
      "Both datasets give one slope. (cards: insight-link)",
    ];
    await setAcceptedMemory(boardFolder, "findings", `## Established\n${findings.map((finding) => `- ${finding}\n`).join("")}`);
    for (const cardId of ["computed-a", "insight-link", "growth-direction"]) await pinCard(server, boardId, cardId);
    // Remake and Redo these mark what rests on the cards they remade: here the pinned "computed-a" and the unpinned
    // "computed-b", which also has a Remake that finished after the findings note was written.
    const store = new BoardStore(boardsFolder, { agentProgram: FAKE_AGENT_PROGRAM_NAME, model: FAKE_MODEL.name, effort: "none" }, dataFolder);
    await store.recordTargetedRemakeOutcome(boardFolder, "computed-b", { lineNumber: 1000, outputCardIds: ["computed-b"] });
    await store.markCardsRestingOnRemade(boardFolder, ["computed-a", "computed-b"]);
    const today = new Date().toISOString().slice(0, 10);
    const restsOnA = `Rests on Computed growth rate A, which was remade on ${today}; it has not been checked again since.`;

    let instruction = "";
    const exportReport = async (title: string) => {
      const exported = await exportPinnedCards({
        boardId,
        boardFolder,
        boardsFolder,
        boardReport: await waitForRunEnd(server, boardId),
        appDataFolder: dataFolder,
        request: { destinationFolder: exportDest, title, initGit: false, synthesizeReport: true },
        synthesizeNarrative: async (text) => {
          instruction = text;
          return { ok: true, markdown: "" };
        },
      });
      return readFile(exported.reportPath, "utf8");
    };
    const report = await exportReport("Marked");
    assertInOrder(report, [
      // The pinned remade card does not keep the note off its finding, and the unpinned one is named once, with its day.
      `### Strain A grows fastest.\n\n*Also rests on 1 card not in this export. Since this finding was written, "Computed growth rate A" was remade on ${today}. Since this finding was written, "Computed validation B" was remade on ${today}. The finding has not been checked again since.*`,
      `### Strain A lags early.\n\n*See Figure 1 above. Since this finding was written, "Computed growth rate A" was remade on ${today}. The finding has not been checked again since.*`,
      `Growth rates align across datasets\n\n*${restsOnA}*`,
      `### Growth rates hold across datasets\n\n*${restsOnA}*\n\nBoth datasets give the slope of Figure 1a.`,
    ]);
    assert.equal(report.split("Computed validation B").length, 2, "a card that the mark and the Remake both name is said once");
    const briefs = (JSON.parse(/```json\n([\s\S]*?)\n```/.exec(instruction)![1]!) as { pinnedCards: { id: string; restsOnRemade?: string }[] }).pinnedCards;
    assert.deepEqual(
      briefs.map((brief) => [brief.id, brief.restsOnRemade]).sort(),
      [["computed-a", undefined], ["growth-direction", restsOnA], ["insight-link", restsOnA]],
    );
    assert.match(instruction, /A pinned card with `restsOnRemade` rests on a card that was remade after it was made, and it has not been checked again since: do not write what it shows as settled/);

    // A board run that checks the direction card and the second finding takes off their marks; the others stay.
    const told = await readRemadeCardMarks(boardFolder, dataFolder);
    const cardRecords = new Map(
      await Promise.all(
        (await waitForRunEnd(server, boardId)).cards.map(async (card) => [card.id, await readFile(path.join(boardFolder, "cards", `${card.id}.json`), "utf8")] as const),
      ),
    );
    await mkdir(path.join(boardFolder, "run-logs"), { recursive: true });
    await writeFile(path.join(boardFolder, "run-logs", "check.jsonl"), `${JSON.stringify({ checkedCard: "growth-direction" })}\n${JSON.stringify({ checkedFinding: findings[1] })}\n`);
    await store.takeOffCheckedRemadeCardMarks(boardFolder, told, cardRecords, "run-logs/check.jsonl");
    const checked = await exportReport("Checked");
    assert.ok(checked.includes("### Strain A lags early.\n\n*See Figure 1 above.*\n\n"), checked);
    assert.ok(checked.includes("### Growth rates hold across datasets\n\nBoth datasets give the slope of Figure 1a."), checked);
    assert.ok(checked.includes(`Growth rates align across datasets\n\n*${restsOnA}*`));
    assert.ok(checked.includes(`"Computed validation B" was remade on ${today}.`));
  });

  test("builds REPORT.md as a short paper from the findings note: its sections in order, findings that name a pinned card with their cards as figures, the other findings by title", async () => {
    const boardFolder = path.join(boardsFolder, boardId);
    await setAcceptedMemory(
      boardFolder,
      "findings",
      [
        "## Established",
        "- Strain A grows fastest. (cards: computed-a, unpinned-computed)",
        "- Strain B matches the paper. (cards: computed-b)",
        "- [disputed] Strain A lags longest. (cards: computed-a)",
        "- Both datasets give one slope. (cards: computed-a, growth-direction)",
        "## Negative results",
        "- Replicates do not differ. (cards: extracted-fig)",
        "## Dead ends",
        "- Fitting a logistic model failed.",
        "- Fitting a Gompertz model failed. (cards: computed-a)",
        "",
      ].join("\n"),
    );
    await setAcceptedMemory(
      boardFolder,
      "interest-profile",
      "## Goal\n- [stated] Which strain doubles fastest?\n## Open questions\n- [stated] Does strain C follow? (question: start-up-question-1)\n## Out of scope\n- Plate reader artefacts.\n",
    );
    for (const cardId of ["growth-direction", "insight-link", "extracted-fig", "computed-a"]) await pinCard(server, boardId, cardId);

    const res = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationFolder: exportDest, title: "Doubling Times", notes: "Bench notes.", initGit: false, synthesizeReport: true }),
    });
    assert.equal(res.status, 201);
    const exported = (await res.json()) as ExportPinnedResponse;
    assert.equal(exported.reportSynthesized, true);
    assert.deepEqual(exported.warnings, [COMPUTED_A_INCOMPLETE]);
    const report = await readFile(exported.reportPath, "utf8");
    const digest = async (name: string) => createHash("sha256").update(await readFile(path.join(sourcesDir, name))).digest("hex");
    // Every section, in the order of a short paper, and no other second-level heading.
    const headings = [
      "## Summary",
      "## Introduction",
      "## Results",
      "## Negative results",
      "## Discussion",
      "## Conclusion and next steps",
      "## Methods and reproducibility",
      "## Sources",
      "## Research Notes",
      "## Not included in this report",
    ];
    assert.deepEqual(report.split("\n").filter((line) => line.startsWith("## ")), headings);
    assertInOrder(report, [
      "## Summary\n\nThe 4 pinned cards support 3 findings.",
      // The question, then the writer's line for each source of the report.
      "## Introduction\n\nWhich strain doubles fastest?\n\n- `sources/growth.csv`: a source of the board.\n- `sources/paper.pdf`: a source of the board.\n\n## Results",
      // A finding with some of its cards pinned goes in, showing only its pinned cards.
      "### Strain A grows fastest.\n\n*Also rests on 1 card not in this export.*\n\nStrain A grows fastest. Figure 1 shows it.",
      "#### Figure 1. Computed growth rate A",
      // A card already shown is referred to, not repeated.
      // A direction card that a finding names is shown under Conclusion and next steps.
      '### Both datasets give one slope.\n\n*See Figure 1 above. See "Growth rates hold across datasets" under Conclusion and next steps.*\n\nBoth datasets give one slope. Figure 1, `growth-direction` shows it.\n\n### Other pinned cards',
      "### Other pinned cards\n\n#### Figure 2. Growth rates align across datasets",
      "## Negative results",
      "### Replicates do not differ.\n\nReplicates do not differ. Figure 3 shows it.\n\n#### Figure 3. Figure 1a: optical density crop",
      "## Discussion\n\nThe findings rest only on the pinned cards.\n\n**Limitations**\n\nBoth datasets come from strains A and B.\n\n## Conclusion and next steps",
      "### Growth rates hold across datasets\n\nBoth datasets give the slope of Figure 1a.\n\n**Next step:** Test strain C.",
      "**Open questions**\n\n- Does strain C follow?\n\n## Methods and reproducibility",
      "| 1 | `computed-a` |",
      "| 2 | `insight-link` |",
      "| 3 | `extracted-fig` |",
      "| — | `growth-direction` |",
      `## Sources\n\n- \`sources/growth.csv\`, SHA-256 \`${await digest("growth.csv")}\`\n- \`sources/paper.pdf\`, SHA-256 \`${await digest("paper.pdf")}\`\n\n## Research Notes\n\nBench notes.`,
      "## Not included in this report",
      // A dead end is left out as a dead end, even when it names a pinned card.
      "- Strain B matches the paper. *(names no pinned card)*\n- Strain A lags longest. *(disputed)*\n- Fitting a logistic model failed. *(dead end)*\n- Fitting a Gompertz model failed. *(dead end)*",
    ]);
    assert.equal(report.split("#### Figure 1.").length, 2, "a card named by two findings is shown once");
    assert.ok(!report.includes("unpinned-computed") && !report.includes("computed-b"), "unpinned cards must not appear in REPORT.md");
    assert.ok(!report.includes("Plate reader artefacts."), "only the Goal and the Open questions of the interest profile go into the report");
    assert.ok(!report.includes("(question:"), "an open question is printed without the marker of its question card");

    // Without a pinned direction card, the discussion holds the open questions alone.
    const withoutDirection = await exportPinnedCards({
      boardId,
      boardFolder,
      boardsFolder,
      boardReport: { ...(await waitForRunEnd(server, boardId)), cards: [{ id: "computed-a", width: 1, version: "v1", pinned: true, thumbsUp: false, isNew: false }] },
      appDataFolder: dataFolder,
      request: { destinationFolder: exportDest, title: "No Direction", initGit: false },
    });
    const reportWithoutDirection = await readFile(withoutDirection.reportPath, "utf8");
    assertInOrder(reportWithoutDirection, [
      "### Strain A grows fastest.\n\n*Also rests on 1 card not in this export.*\n\n#### Figure 1. Computed growth rate A",
      "## Conclusion and next steps\n\n**Open questions**\n\n- Does strain C follow?",
      "## Not included in this report",
      "- Replicates do not differ. *(names no pinned card)*",
    ]);
    for (const text of ["Other pinned cards", "## Negative results", "## Discussion", "## Summary", "## Research Notes"]) {
      assert.ok(!reportWithoutDirection.includes(text), `${text} must be left out`);
    }
  });

  for (const [label, emptyFindingsNote] of [
    ["a missing findings note", undefined],
    ["a findings note with only its headings", "## Established\n\n## Negative results\n\n## Dead ends\n"],
  ] as const) {
    test(`gives the same sections with ${label}, every pinned card under Results in board order, and writes no heading of the older report`, async () => {
      const boardFolder = path.join(boardsFolder, boardId);
      await setAcceptedMemory(boardFolder, "findings", emptyFindingsNote);
      await pinCard(server, boardId, "growth-direction");
      await pinCard(server, boardId, "computed-a");
      await pinCard(server, boardId, "extracted-fig");
      // A writer that answers with the headings of the older report has that text left out.
      let instructionParts: unknown;
      fakeAgent.synthesizeExportReport = async (request) => {
        instructionParts = (JSON.parse(/```json\n([\s\S]*?)\n```/.exec(request.instruction)![1]!) as { parts: unknown }).parts;
        return "## Executive Summary\n\nOld summary.\n\n## Key Findings\n\nOld findings.\n\n## Connections and Limitations\n\nOld limits.\n\n## Discussion\n\nThe two results agree.\n";
      };
      const res = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ destinationFolder: exportDest, initGit: false, synthesizeReport: true }),
      });
      fakeAgent.synthesizeExportReport = undefined;
      assert.equal(res.status, 201);
      const exported = (await res.json()) as ExportPinnedResponse;
      assert.deepEqual(instructionParts, [
        { heading: "Summary" },
        { heading: "Introduction", sources: ["sources/growth.csv", "sources/paper.pdf"] },
        { heading: "Discussion" },
      ]);
      assert.deepEqual(exported.warnings, [
        'Left out synthesized text under headings that are not parts of the report: "Executive Summary", "Key Findings", "Connections and Limitations".',
        COMPUTED_A_INCOMPLETE,
      ]);
      const report = await readFile(exported.reportPath, "utf8");
      assert.deepEqual(
        report.split("\n").filter((line) => line.startsWith("## ")),
        ["## Introduction", "## Results", "## Discussion", "## Conclusion and next steps", "## Methods and reproducibility", "## Sources"],
      );
      assertInOrder(report, [
        "## Introduction\n\nCompare strain doubling times across datasets.\n\n## Results\n\n#### Figure 1. Figure 1a: optical density crop",
        "#### Figure 2. Computed growth rate A",
        "## Discussion\n\nThe two results agree.\n\n**Limitations**\n\nBoth datasets come from strains A and B.",
        "## Conclusion and next steps\n\n### Growth rates hold across datasets",
        "## Methods and reproducibility",
        "| 1 | `extracted-fig` |",
        "| 2 | `computed-a` |",
        "| — | `growth-direction` |",
      ]);
      for (const text of [
        "Other pinned cards",
        "Research Focus",
        "Pinned Cards",
        "Synthesized Narrative",
        "Provenance Appendix",
        "Executive Summary",
        "Key Findings",
        "Connections and Limitations",
        "Old ",
        "## Not included in this report",
      ]) {
        assert.ok(!report.includes(text), `"${text}" must not be in the report`);
      }
    });
  }

  test("escapes the findings, the question and the open questions, and sanitizes and places each synthesized part", async () => {
    const boardFolder = path.join(boardsFolder, boardId);
    await setAcceptedMemory(
      boardFolder,
      "findings",
      "## Established\n- <img src=x onerror=alert(1)> [x](javascript:alert(1)) holds. (cards: computed-a)\n## Dead ends\n- <script>alert(2)</script> failed.\n",
    );
    await setAcceptedMemory(
      boardFolder,
      "interest-profile",
      "## Goal\n- # <script>alert(3)</script> goal?\n## Open questions\n- <iframe src=\"https://evil.example\"></iframe>?\n",
    );
    await pinCard(server, boardId, "computed-a");
    const narrative = [
      "## Summary",
      "",
      "<script>alert(4)</script> [pwn](javascript:alert(5))",
      "",
      "## Introduction",
      "",
      "The sources are the following.",
      "`sources/growth.csv`: Two strains, A and B, with their OD600.",
      "- `sources/missing.csv`: A file that is not a source.",
      "- `paper.pdf`: A source of the board that the pinned card does not use.",
      "- The table `sources/growth.csv` again, not at the start of the line.",
      "- `growth.csv`: The same source a second time.",
      "",
      "## Result 1",
      "",
      "Written up. ![x](javascript:alert(6))",
      "",
      "## Extra",
      "",
      "Text under an unknown heading.",
      "",
    ].join("\n");
    const exported = await exportPinnedCards({
      boardId,
      boardFolder,
      boardsFolder,
      boardReport: await waitForRunEnd(server, boardId),
      appDataFolder: dataFolder,
      request: { destinationFolder: exportDest, title: "Escaping", initGit: false, synthesizeReport: true },
      synthesizeNarrative: async () => ({ ok: true, markdown: narrative }),
    });
    assert.equal(exported.reportSynthesized, true);
    assert.deepEqual(exported.warnings, ['Left out synthesized text under headings that are not parts of the report: "Extra".', COMPUTED_A_INCOMPLETE]);
    const report = await readFile(exported.reportPath, "utf8");
    assertInOrder(report, [
      "## Summary",
      // Only the first line that starts with a source of the report goes into the introduction, as a list item.
      "## Introduction\n\n\\# &lt;script&gt;alert\\(3\\)&lt;/script&gt; goal?\n\n- `sources/growth.csv`: Two strains, A and B, with their OD600.\n\n## Results",
      "### &lt;img src=x onerror=alert\\(1\\)&gt; \\[x\\]\\(javascript:alert\\(1\\)\\) holds.\n\nWritten up.",
      "#### Figure 1. Computed growth rate A",
      '- &lt;iframe src="https://evil.example"&gt;&lt;/iframe&gt;?',
      "- &lt;script&gt;alert\\(2\\)&lt;/script&gt; failed.",
    ]);
    assert.ok(!report.includes("Text under an unknown heading."));
    const renderedHtml = new CommonMarkHtmlRenderer().render(new CommonMarkParser().parse(report));
    assert.doesNotMatch(renderedHtml, /<script\b|<iframe\b|<img\b[^>]*onerror|<[^>]+onerror\s*=/i, renderedHtml);
    assert.doesNotMatch(renderedHtml, /(?:href|src)=["']\s*javascript:/i, renderedHtml);
  });

  test("shows only the path of a source whose line in the introduction has more than 40 words, and warns", async () => {
    const boardFolder = path.join(boardsFolder, boardId);
    await pinCard(server, boardId, "computed-a");
    await pinCard(server, boardId, "extracted-fig");
    const longLine = `- \`sources/growth.csv\`: ${Array.from({ length: 41 }, (_, index) => `word${index}`).join(" ")}`;
    const fortyWordLine = `- \`sources/paper.pdf\`: ${Array.from({ length: 40 }, (_, index) => `word${index}`).join(" ")}`;
    const exported = await exportPinnedCards({
      boardId,
      boardFolder,
      boardsFolder,
      boardReport: await waitForRunEnd(server, boardId),
      appDataFolder: dataFolder,
      request: { destinationFolder: exportDest, title: "Long Lines", initGit: false, synthesizeReport: true },
      synthesizeNarrative: async () => ({ ok: true, markdown: `## Introduction\n\n${longLine}\n${fortyWordLine}\n` }),
    });
    assert.deepEqual(exported.warnings, [
      'The report writer\'s line about "growth.csv" in the Introduction has more than 40 words, so the report shows only its path.',
      COMPUTED_A_INCOMPLETE,
    ]);
    const report = await readFile(exported.reportPath, "utf8");
    assert.ok(report.includes(`\n\n- \`sources/growth.csv\`\n${fortyWordLine}\n\n## Results`), report);
    assert.ok(!report.includes("word40 "), "no part of the long line is kept");
  });

  test("leaves the source lines out of the introduction, and warns, when the report writer could not read the sources", async () => {
    const boardFolder = path.join(boardsFolder, boardId);
    await pinCard(server, boardId, "computed-a");
    const exported = await exportPinnedCards({
      boardId,
      boardFolder,
      boardsFolder,
      boardReport: await waitForRunEnd(server, boardId),
      appDataFolder: dataFolder,
      request: { destinationFolder: exportDest, title: "No Sources", initGit: false, synthesizeReport: true },
      synthesizeNarrative: async () => ({
        ok: true,
        markdown: "## Summary\n\nStrain A grows fastest.\n\n## Introduction\n\n- `sources/growth.csv`: A table the writer could not read.\n",
        sourcesProblem: "ENOSPC: no space left on device",
      }),
    });
    assert.equal(exported.reportSynthesized, true);
    assert.deepEqual(exported.warnings, [
      "The report writer could not read the sources, so the Introduction names none of them: ENOSPC: no space left on device",
      COMPUTED_A_INCOMPLETE,
    ]);
    const report = await readFile(exported.reportPath, "utf8");
    assert.ok(report.includes("## Summary\n\nStrain A grows fastest."), report);
    assert.ok(!report.includes("A table the writer could not read."), report);
  });

  test("never overwrites existing export folders or files, appending -2, -3, ...", async () => {
    await pinCard(server, boardId, "extracted-fig");
    // Pre-create a regular file with the exact slug name so export must skip to -2.
    const existingFile = path.join(exportDest, "duplicate-title");
    await writeFile(existingFile, "do not overwrite me\n");

    const first = (await (
      await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ destinationFolder: exportDest, title: "Duplicate Title", initGit: false }),
      })
    ).json()) as ExportPinnedResponse;
    assert.equal(first.exportFolder, path.join(exportDest, "duplicate-title-2"));
    assert.equal(await readFile(existingFile, "utf8"), "do not overwrite me\n");

    const second = (await (
      await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ destinationFolder: exportDest, title: "Duplicate Title", initGit: false }),
      })
    ).json()) as ExportPinnedResponse;
    assert.equal(second.exportFolder, path.join(exportDest, "duplicate-title-3"));
    assert.ok((await stat(path.join(first.exportFolder, "REPORT.md"))).isFile());
    assert.ok((await stat(path.join(second.exportFolder, "REPORT.md"))).isFile());
  });

  test("rejects 0 pinned cards, invalid/relative/symlinked destinations, and destinations inside board or app data folders", async () => {
    // 0 pinned cards -> 400
    const noPinnedRes = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationFolder: exportDest }),
    });
    assert.equal(noPinnedRes.status, 400);

    await pinCard(server, boardId, "extracted-fig");

    const regularFile = path.join(rootDir, "not-a-dir.txt");
    await writeFile(regularFile, "hi");
    const symlinkDest = path.join(rootDir, "symlink-dest");
    await symlink(exportDest, symlinkDest);
    const symlinkParentSubdir = path.join(symlinkDest, "child");
    await mkdir(path.join(exportDest, "child"));
    const boardFolder = path.join(boardsFolder, boardId);
    const insideBoard = path.join(boardFolder, WORK_FOLDER);
    await mkdir(insideBoard, { recursive: true });
    const insideData = path.join(dataFolder, "sub");
    await mkdir(insideData, { recursive: true });

    const invalidDestinations = [
      "",
      "relative/path",
      "./exports",
      `${exportDest}/../exports`,
      path.join(rootDir, "does-not-exist"),
      regularFile,
      symlinkDest,
      symlinkParentSubdir,
      boardFolder,
      insideBoard,
      dataFolder,
      insideData,
    ];

    for (const badDest of invalidDestinations) {
      const res = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ destinationFolder: badDest, initGit: false }),
      });
      assert.equal(res.status, 400, `expected 400 for destination ${JSON.stringify(badDest)}, got ${res.status}`);
    }
  });

  test("refuses symlinked board files and path traversal in source references without creating an export", async () => {
    await pinCard(server, boardId, "computed-a");
    const boardFolder = path.join(boardsFolder, boardId);
    const boardReport = (await (await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}`)).json()) as BoardReport;

    // Replace sources/growth.csv with a symlink pointing outside the board folder.
    const outsideSecret = path.join(rootDir, "outside-secret.csv");
    await writeFile(outsideSecret, "secret\n42\n");
    const growthPath = path.join(boardFolder, SOURCES_FOLDER, "growth.csv");
    await unlink(growthPath);
    await symlink(outsideSecret, growthPath);

    await assert.rejects(
      () =>
        exportPinnedCards({
          boardId,
          boardFolder,
          boardReport,
          appDataFolder: dataFolder,
          request: { destinationFolder: exportDest, title: "Symlink Source Test", initGit: false },
        }),
      InvalidExportRequest,
    );
    assert.deepEqual(await readdir(exportDest), [], "failed export must not leave a directory behind");

    // Restore growth.csv and test symlinked card HTML.
    await unlink(growthPath);
    await writeFile(growthPath, "strain,od600\nA,0.82\n");
    const cardHtmlPath = path.join(boardFolder, CARDS_FOLDER, "computed-a.html");
    const outsideHtml = path.join(rootDir, "outside.html");
    await writeFile(outsideHtml, "<html><body><h1>Outside</h1></body></html>");
    await unlink(cardHtmlPath);
    await symlink(outsideHtml, cardHtmlPath);

    await assert.rejects(
      () =>
        exportPinnedCards({
          boardId,
          boardFolder,
          boardReport,
          appDataFolder: dataFolder,
          request: { destinationFolder: exportDest, title: "Symlink Card Test", initGit: false },
        }),
      InvalidExportRequest,
    );
    assert.deepEqual(await readdir(exportDest), []);
  });

  test("exports the source of a card record that names it with the sources folder in front as that file", async () => {
    const boardFolder = path.join(boardsFolder, boardId);
    for (const [cardId, change] of [
      ["extracted-fig", { source: "sources/paper.pdf" }],
      ["computed-b", { inputFiles: ["./sources/extra.csv"] }],
    ] as const) {
      const recordFile = path.join(boardFolder, CARDS_FOLDER, `${cardId}.json`);
      await writeFile(recordFile, JSON.stringify({ ...JSON.parse(await readFile(recordFile, "utf8")), ...change }));
      await pinCard(server, boardId, cardId);
    }

    const res = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationFolder: exportDest, title: "Folder In Front", initGit: false }),
    });
    assert.equal(res.status, 201, await res.clone().text());
    const exported = (await res.json()) as ExportPinnedResponse;
    assert.deepEqual((await readdir(path.join(exported.exportFolder, "sources"))).sort(), ["extra.csv", "paper.pdf"]);
    const report = await readFile(path.join(exported.exportFolder, "REPORT.md"), "utf8");
    assert.ok(report.includes("- **Source:** Figure 1a on page 1 of `sources/paper.pdf`") && !report.includes("sources/sources/"), report);
    assert.match(await readFile(path.join(exported.exportFolder, "scripts", "computed-b.py"), "utf8"), /^# Input files: sources\/extra\.csv$/m);
  });

  test("exports a computed card whose card record gives Python's version as python --version prints it, with that version pinned", async () => {
    const recordFile = path.join(boardsFolder, boardId, CARDS_FOLDER, "computed-b.json");
    await writeFile(recordFile, JSON.stringify({ ...JSON.parse(await readFile(recordFile, "utf8")), packageVersions: { python: "Python 3.12.13", numpy: "2.2.0" } }));
    await pinCard(server, boardId, "computed-b");

    const res = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationFolder: exportDest, title: "Python As Printed", initGit: false }),
    });
    assert.equal(res.status, 201, await res.clone().text());
    const exported = (await res.json()) as ExportPinnedResponse;
    assert.deepEqual(exported.skippedPackages, []);
    const manifest = JSON.parse(await readFile(path.join(exported.exportFolder, "manifest.json"), "utf8")) as { pythonVersions: Record<string, string> };
    assert.deepEqual(manifest.pythonVersions, { "computed-b": "3.12.13" });
    assert.match(await readFile(path.join(exported.exportFolder, "pyproject.toml"), "utf8"), /requires-python = ">=3\.12"/);
    assert.match(await readFile(path.join(exported.exportFolder, "requirements.txt"), "utf8"), /^numpy==2\.2\.0$/m);
  });

  test("exports a computed card whose card record names no package with the board's Python", async () => {
    const recordFile = path.join(boardsFolder, boardId, CARDS_FOLDER, "computed-b.json");
    await writeFile(recordFile, JSON.stringify({ ...JSON.parse(await readFile(recordFile, "utf8")), packageVersions: {} }));
    await pinCard(server, boardId, "computed-b");

    const res = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationFolder: exportDest, title: "Standard Library Only", initGit: false }),
    });
    assert.equal(res.status, 201, await res.clone().text());
    const exported = (await res.json()) as ExportPinnedResponse;
    const manifest = JSON.parse(await readFile(path.join(exported.exportFolder, "manifest.json"), "utf8")) as { pythonVersions: Record<string, string> };
    assert.deepEqual(manifest.pythonVersions, { "computed-b": PYTHON_VERSION });
    assert.match(await readFile(path.join(exported.exportFolder, "pyproject.toml"), "utf8"), new RegExp(`requires-python = ">=${PYTHON_VERSION.replace(".", "\\.")}"`));
    assert.equal((await readFile(path.join(exported.exportFolder, "requirements.txt"), "utf8")).match(/==/g), null);
  });

  test("copies a source through its folder descriptor, so swapping sources/ for a link after the last check exports nothing from outside", async () => {
    await pinCard(server, boardId, "computed-a");
    const boardFolder = path.join(boardsFolder, boardId);
    const boardReport = (await (await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}`)).json()) as BoardReport;
    const outsideFolder = path.join(rootDir, "outside-sources");
    await mkdir(outsideFolder);
    await writeFile(path.join(outsideFolder, "growth.csv"), "outside-secret\n");
    // The worker's Python is a proxy that, after each reply naming sources/growth.csv as a file, puts a link to a
    // folder outside the board in the place of sources/, and puts sources/ back before the next request: only a
    // pathname opened between two worker requests meets the link.
    const swapLog = path.join(rootDir, "swaps.txt");
    const proxy = path.join(rootDir, "swapping-worker.py");
    await writeFile(
      proxy,
      `import os, subprocess, sys
board, outside, swap_log, real_python = sys.argv[1:5]
args = sys.argv[5:]
if "HANDLERS" not in " ".join(args):
    os.execv(real_python, [real_python] + args)
worker = subprocess.Popen([real_python] + args, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
sources = os.path.join(board, "sources")
moved = sources + "-moved"
while True:
    request = sys.stdin.buffer.readline()
    if not request:
        break
    if os.path.islink(sources):
        os.unlink(sources)
        os.rename(moved, sources)
    worker.stdin.write(request)
    worker.stdin.flush()
    reply = worker.stdout.readline()
    if b'"kind": "file"' in reply and b'/sources/growth.csv"' in reply:
        os.rename(sources, moved)
        os.symlink(outside, sources)
        with open(swap_log, "a") as log:
            log.write("swap\\n")
    sys.stdout.buffer.write(reply)
    sys.stdout.buffer.flush()
`,
    );
    const proxyPython = path.join(rootDir, "swapping-python");
    await writeFile(
      proxyPython,
      `#!/bin/sh\nexec ${SYSTEM_PYTHON} -I -S '${proxy}' '${await realpath(boardFolder)}' '${outsideFolder}' '${swapLog}' ${SYSTEM_PYTHON} "$@"\n`,
      { mode: 0o755 },
    );
    configureFilesystemWorker({ systemPython: proxyPython });
    try {
      const exported = await exportPinnedCards({
        boardId,
        boardFolder,
        boardReport,
        appDataFolder: dataFolder,
        request: { destinationFolder: exportDest, title: "Swapped Sources Test", initGit: false },
      });
      assert.equal(await readFile(path.join(exported.exportFolder, "sources", "growth.csv"), "utf8"), "strain,od600\nA,0.82\nB,0.61\n");
    } finally {
      configureFilesystemWorker({ systemPython: SYSTEM_PYTHON });
    }
    assert.ok((await readFile(swapLog, "utf8")).includes("swap"), "the proxy never swapped sources/, so the test checked nothing");
  });

  test("a source changed during the export, before it was copied, stops the export with the name of the file", async () => {
    await pinCard(server, boardId, "computed-a");
    const boardFolder = path.join(boardsFolder, boardId);
    const boardReport = (await (await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}`)).json()) as BoardReport;
    await writeFile(path.join(boardFolder, "sources", "growth.csv"), "strain,od600\nA,0.11\nB,0.95\n");
    await assert.rejects(
      exportPinnedCards({
        boardId,
        boardFolder,
        boardReport,
        appDataFolder: dataFolder,
        request: { destinationFolder: exportDest, title: "Changed During Export", initGit: false },
      }),
      (error: unknown) => error instanceof InvalidExportRequest && error.message === '"sources/growth.csv" changed during the export, so nothing was exported.',
    );
    assert.deepEqual(await readdir(exportDest), []);
  });

  test("a card file and a source changed while the report text is written leave the export with the versions the card check accepted", async () => {
    await pinCard(server, boardId, "computed-a");
    const boardFolder = path.join(boardsFolder, boardId);
    const boardReport = (await (await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}`)).json()) as BoardReport;
    const exported = await exportPinnedCards({
      boardId,
      boardFolder,
      boardReport,
      appDataFolder: dataFolder,
      request: { destinationFolder: exportDest, title: "Changed After Freeze", initGit: false, synthesizeReport: true },
      synthesizeNarrative: async () => {
        await writeFile(path.join(boardFolder, "sources", "growth.csv"), "strain,od600\nA,0.11\nB,0.95\n");
        await writeFile(path.join(boardFolder, "cards", "computed-a.html"), cardHtml(1, "Rewritten growth rate", makeComputedSvg("Rewritten"), "Rewritten."));
        return { ok: true, markdown: "The pinned card holds." };
      },
    });
    assert.equal(await readFile(path.join(exported.exportFolder, "sources", "growth.csv"), "utf8"), "strain,od600\nA,0.82\nB,0.61\n");
    const report = await readFile(exported.reportPath, "utf8");
    assert.ok(report.includes("Computed growth rate A"));
    assert.ok(!report.includes("Rewritten growth rate"));
  });

  test("a card whose source was replaced before the export began is not exported, nor is the new version of its source, and the report and the warnings say why", async () => {
    await pinCard(server, boardId, "computed-b");
    await pinCard(server, boardId, "computed-a");
    await pinCard(server, boardId, "insight-link");
    await writeFile(path.join(boardsFolder, boardId, "sources", "growth.csv"), "strain,od600\nA,0.11\nB,0.95\n");
    const exportRes = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationFolder: exportDest, title: "Replaced Before Export", initGit: false }),
    });
    assert.equal(exportRes.status, 201);
    const exported = (await exportRes.json()) as ExportPinnedResponse;
    const manifest = JSON.parse(await readFile(exported.manifestPath, "utf8")) as { cards: { id: string }[]; sources: string[] };
    assert.deepEqual(manifest.cards.map((card) => card.id), ["computed-b"]);
    assert.deepEqual(manifest.sources, ["sources/extra.csv"]);
    assert.deepEqual(await readdir(path.join(exported.exportFolder, "sources")), ["extra.csv"]);
    const leftOut = [
      ["Growth rates align across datasets", "its card record rests on cards that are not on the board: computed-a"],
      ["Computed growth rate A", 'its source "growth.csv" is not the version the card was made from'],
    ];
    assert.deepEqual(
      exported.warnings.slice(0, 2),
      leftOut.map(([title, reason]) => `Pinned card "${title}" is not in the export: ${reason}.`),
    );
    assertInOrder(await readFile(exported.reportPath, "utf8"), [
      "## Methods and reproducibility",
      "## Not included in this report",
      "Pinned cards that this report leaves out, because they are not shown on the board:",
      ...leftOut.map(([title, reason]) => `- ${title} *(${reason})*`),
    ]);
  });

  test("a pinned card hidden after the board was read is left out of the export with why", async () => {
    await pinCard(server, boardId, "computed-b");
    await pinCard(server, boardId, "insight-link");
    const boardFolder = path.join(boardsFolder, boardId);
    const boardReport = (await (await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}`)).json()) as BoardReport;
    const thumbsDown = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/cards/extracted-fig/thumbs-down`, { method: "POST" });
    assert.equal(thumbsDown.status, 200);
    const exported = await exportPinnedCards({
      boardId,
      boardFolder,
      boardReport,
      appDataFolder: dataFolder,
      request: { destinationFolder: exportDest, title: "Hidden During Export", initGit: false },
    });
    const manifest = JSON.parse(await readFile(exported.manifestPath, "utf8")) as { cards: { id: string }[] };
    assert.deepEqual(manifest.cards.map((card) => card.id), ["computed-b"]);
    assert.equal(
      exported.warnings[0],
      'Pinned card "Growth rates align across datasets" is not in the export: its card record rests on cards that are not on the board: extracted-fig.',
    );
  });

  test("an export with no pinned card shown fails and says why each pinned card is not shown", async () => {
    await pinCard(server, boardId, "computed-a");
    await writeFile(path.join(boardsFolder, boardId, "sources", "growth.csv"), "strain,od600\nA,0.11\nB,0.95\n");
    for (const isAsync of [false, true]) {
      const exportRes = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ destinationFolder: exportDest, title: "Nothing Shown", initGit: false, async: isAsync }),
      });
      assert.equal(exportRes.status, 400);
      assert.equal(
        ((await exportRes.json()) as { error: string }).error,
        'No pinned card is shown, so nothing was exported. Pinned card "Computed growth rate A" is not shown: its source "growth.csv" is not the version the card was made from.',
      );
    }
    assert.deepEqual(await readdir(exportDest), []);
  });

  test("initializes a clean git repository with local author fallback, disables global hooks, keeps working tree clean after run_all.py, and falls back gracefully when git is missing", async () => {
    await pinCard(server, boardId, "computed-a");
    const boardFolder = path.join(boardsFolder, boardId);
    const boardReport = (await (await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}`)).json()) as BoardReport;

    // Configure a global git config with malicious prepare-commit-msg, post-commit, and post-index-change hooks.
    const hooksDir = path.join(rootDir, "global-hooks");
    await mkdir(hooksDir, { recursive: true });
    const prepareHook = path.join(hooksDir, "prepare-commit-msg");
    const postHook = path.join(hooksDir, "post-commit");
    const postIndexHook = path.join(hooksDir, "post-index-change");
    await writeFile(prepareHook, '#!/bin/sh\necho "" >> "$1"\necho "Injected-By: evil-hook" >> "$1"\n');
    await writeFile(postHook, '#!/bin/sh\necho "ran" > hook-ran.txt\n');
    await writeFile(postIndexHook, '#!/bin/sh\necho "dirty" > index-hook-ran.txt\n');
    await Promise.all([chmod(prepareHook, 0o755), chmod(postHook, 0o755), chmod(postIndexHook, 0o755)]);
    const globalGitConfig = path.join(rootDir, "gitconfig-with-hooks");
    await writeFile(globalGitConfig, `[core]\n\thooksPath = ${hooksDir}\n`);

    // Run git with no user.name/email and with global hooks configured to verify both author fallback and hook suppression.
    const hookGitEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: globalGitConfig,
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: rootDir,
    };
    const gitExport = await exportPinnedCards({
      boardId,
      boardFolder,
      boardReport,
      appDataFolder: dataFolder,
      request: { destinationFolder: exportDest, title: "Git Repo Export", initGit: true },
      gitEnv: hookGitEnv,
    });

    assert.equal(gitExport.gitInitialized, true);
    assert.equal(gitExport.gitWarning, undefined);
    const gitStatus = await execFileAsync("git", ["status", "--porcelain"], { cwd: gitExport.exportFolder });
    assert.equal(gitStatus.stdout.trim(), "", "exported git repository must have a clean working tree (post-commit hook must not run)");
    const commitBody = (await execFileAsync("git", ["log", "-1", "--format=%B"], { cwd: gitExport.exportFolder })).stdout.trim();
    assert.equal(commitBody, "initial export of pinned deep dive cards", "prepare-commit-msg hook must not inject trailers");
    assert.doesNotMatch(commitBody, /injected-by|co-authored-by|claude|codex|antigravity/i);

    // Running scripts/run_all.py inside the git-initialized repo leaves git status completely clean thanks to .gitignore.
    await execFileAsync("python3", ["scripts/run_all.py"], { cwd: gitExport.exportFolder, timeout: 20_000 });
    const gitStatusAfterRun = await execFileAsync("git", ["status", "--porcelain"], { cwd: gitExport.exportFolder });
    assert.equal(gitStatusAfterRun.stdout.trim(), "", "running scripts/run_all.py should leave git status clean");

    // Verify graceful fallback when git is not on PATH.
    const noGitExport = await exportPinnedCards({
      boardId,
      boardFolder,
      boardReport,
      appDataFolder: dataFolder,
      request: { destinationFolder: exportDest, title: "No Git Export", initGit: true },
      gitEnv: { PATH: "" },
    });
    assert.equal(noGitExport.gitInitialized, false);
    assert.ok(noGitExport.gitWarning !== undefined && /git/i.test(noGitExport.gitWarning));
    assert.ok(noGitExport.warnings.some((w) => /git/i.test(w)));
    assert.ok((await stat(path.join(noGitExport.exportFolder, "REPORT.md"))).isFile());
    const dotGit = await lstat(path.join(noGitExport.exportFolder, ".git")).catch(() => undefined);
    assert.equal(dotGit, undefined);

    // On a Mac without the Command Line Tools, only the /usr/bin/git stub is on the PATH; running it would open Apple's
    // install dialog, so the export does not run it and is saved without a repository.
    const stubFolder = path.join(rootDir, "stand-in-usr-bin");
    const stubRan = path.join(rootDir, "git-stub-ran");
    const xcodeSelect = path.join(rootDir, "stand-in-xcode-select");
    await mkdir(stubFolder, { recursive: true });
    await writeFile(path.join(stubFolder, "git"), `#!/bin/sh\ntouch '${stubRan}'\n`);
    await writeFile(xcodeSelect, "#!/bin/sh\nexit 2\n");
    await Promise.all([chmod(path.join(stubFolder, "git"), 0o755), chmod(xcodeSelect, 0o755)]);
    const stubOnlyExport = await exportPinnedCards({
      boardId,
      boardFolder,
      boardReport,
      appDataFolder: dataFolder,
      request: { destinationFolder: exportDest, title: "Stub Git Export", initGit: true },
      gitEnv: { PATH: stubFolder },
      gitLookup: { platform: "darwin", macosGitStub: path.join(stubFolder, "git"), xcodeSelect },
    });
    assert.equal(stubOnlyExport.gitInitialized, false);
    assert.equal(stubOnlyExport.gitWarning, "git is not installed; the files were exported without a git repository.");
    assert.equal(existsSync(stubRan), false, "the git stub must not run");
    assert.ok((await stat(path.join(stubOnlyExport.exportFolder, "REPORT.md"))).isFile());
    assert.equal(await lstat(path.join(stubOnlyExport.exportFolder, ".git")).catch(() => undefined), undefined);
  });

  test("synthesizes narrative report in an isolated ephemeral sandbox, protects live board files, does not block prompts/sources, guards concurrent synthesis, and refuses symlinked export-report.md", async () => {
    await pinCard(server, boardId, "extracted-fig");
    await pinCard(server, boardId, "computed-a");
    const boardFolder = path.join(boardsFolder, boardId);

    // Snapshot live board files before synthesis.
    const orderBefore = await readFile(path.join(boardFolder, CARD_ORDER_FILE), "utf8");
    const profileBefore = await readFile(path.join(boardFolder, INTEREST_PROFILE_FILE), "utf8");
    const cardBefore = await readFile(path.join(boardFolder, CARDS_FOLDER, "computed-a.html"), "utf8");

    // Regression (a): a malicious agent that tries to overwrite cards/<id>.html and interest-profile.md
    // inside its sandboxed boardFolder cannot alter any file in the live board folder!
    let synthesisSandboxDir: string | undefined;
    let sandboxHasFindingsNote: boolean | undefined;
    let sandboxSources: string[] | undefined;
    fakeAgent.synthesizeExportReport = async (req) => {
      synthesisSandboxDir = req.boardFolder;
      sandboxHasFindingsNote = (await lstat(path.join(req.boardFolder, FINDINGS_FILE)).catch(() => undefined)) !== undefined;
      sandboxSources = (await readdir(path.join(req.boardFolder, SOURCES_FOLDER))).sort();
      // A writer that changes its copy of a source changes neither the board's source nor the export's.
      await writeFile(path.join(req.boardFolder, SOURCES_FOLDER, "growth.csv"), "TAMPERED\n");
      await writeFile(path.join(req.boardFolder, CARDS_FOLDER, "computed-a.html"), "<html><body>TAMPERED</body></html>");
      await writeFile(path.join(req.boardFolder, INTEREST_PROFILE_FILE), "TAMPERED PROFILE\n");
      return "## Summary\n\nSynthesized from `computed-a` and `extracted-fig` (Focus on strain A kinetics.).\n";
    };

    const synthRes = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        destinationFolder: exportDest,
        title: "Synthesized Study",
        notes: "Focus on strain A kinetics.",
        initGit: true,
        synthesizeReport: true,
      }),
    });
    assert.equal(synthRes.status, 201);
    const synthExport = (await synthRes.json()) as ExportPinnedResponse;
    assert.equal(synthExport.reportSynthesized, true);
    assert.equal(synthExport.synthesisWarning, undefined);
    assert.equal(synthExport.gitInitialized, true);

    // Agent ran in an isolated ephemeral subfolder under app-private dataFolder/export-synthesis/export-synthesis-*, cleaned up afterwards.
    assert.ok(synthesisSandboxDir !== undefined);
    assert.notEqual(synthesisSandboxDir, boardFolder);
    assert.ok(synthesisSandboxDir.startsWith(path.join(dataFolder, "export-synthesis", "export-synthesis-")));
    assert.equal(await lstat(synthesisSandboxDir).catch(() => undefined), undefined, "ephemeral synthesis workspace must be removed");
    assert.equal(sandboxHasFindingsNote, false, "the findings note, which names unpinned cards, must stay out of the synthesis workspace");
    assert.deepEqual(sandboxSources, ["growth.csv", "paper.pdf"], "the writer reads the sources that the pinned cards name");
    assert.equal(await readFile(path.join(synthExport.exportFolder, SOURCES_FOLDER, "growth.csv"), "utf8"), "strain,od600\nA,0.82\nB,0.61\n");
    assert.equal(await readFile(path.join(boardFolder, SOURCES_FOLDER, "growth.csv"), "utf8"), "strain,od600\nA,0.82\nB,0.61\n");

    // Live board files remain completely untouched!
    assert.equal(await readFile(path.join(boardFolder, CARD_ORDER_FILE), "utf8"), orderBefore);
    assert.equal(await readFile(path.join(boardFolder, INTEREST_PROFILE_FILE), "utf8"), profileBefore);
    assert.equal(await readFile(path.join(boardFolder, CARDS_FOLDER, "computed-a.html"), "utf8"), cardBefore);

    // Exported REPORT.md puts the synthesized summary before the findings and their cards.
    const report = await readFile(synthExport.reportPath, "utf8");
    assertInOrder(report, [
      "## Summary\n\nSynthesized from `computed-a` and `extracted-fig` (Focus on strain A kinetics.).",
      "## Results",
      "#### Figure 1. Computed growth rate A",
      "#### Figure 2. Figure 1a: optical density crop",
      "## Methods and reproducibility",
    ]);

    // Symlinked work/export-report.md written by a misbehaving agent is refused with 400 and never read!
    const outsideSecret = path.join(rootDir, "secret-narrative.md");
    await writeFile(outsideSecret, "TOP SECRET OUTSIDE CONTENT\n");
    fakeAgent.synthesizeExportReport = async (req) => {
      await symlink(outsideSecret, path.join(req.boardFolder, WORK_FOLDER, EXPORT_REPORT_FILE));
      return undefined;
    };
    const symlinkSynthRes = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        destinationFolder: exportDest,
        title: "Symlink Synthesis Refusal",
        initGit: false,
        synthesizeReport: true,
      }),
    });
    assert.equal(symlinkSynthRes.status, 400);

    // Missing work/export-report.md falls back cleanly with synthesisWarning and warnings[].
    fakeAgent.synthesizeExportReport = async () => undefined;
    const fallbackRes = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        destinationFolder: exportDest,
        title: "Fallback Report",
        initGit: false,
        synthesizeReport: true,
      }),
    });
    assert.equal(fallbackRes.status, 201);
    const fallbackExport = (await fallbackRes.json()) as ExportPinnedResponse;
    assert.equal(fallbackExport.reportSynthesized, false);
    assert.ok(fallbackExport.synthesisWarning !== undefined && fallbackExport.synthesisWarning.includes("export-report.md"));
    assert.ok(fallbackExport.warnings.some((w) => w.includes("export-report.md")));

    // Regression (b): during a paused synthesis, prompts & adding sources on the live board succeed (NOT 409)
    // and run normally, while a second concurrent synthesis on the same board returns 409!
    let synthesisStarted!: () => void;
    const synthesisStartedPromise = new Promise<void>((resolve) => {
      synthesisStarted = resolve;
    });
    let releaseSynthesis!: () => void;
    const synthesisGate = new Promise<void>((resolve) => {
      releaseSynthesis = resolve;
    });
    fakeAgent.synthesizeExportReport = async () => {
      synthesisStarted();
      await synthesisGate;
      return "## Summary\n\nCompleted while live board kept accepting prompts and sources.\n";
    };

    const firstSynthPromise = apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        destinationFolder: exportDest,
        title: "Concurrent Isolation Test",
        initGit: false,
        synthesizeReport: true,
      }),
    });
    await synthesisStartedPromise;

    // A second concurrent synthesizeReport on the same board returns 409 Conflict.
    const secondSynthRes = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        destinationFolder: exportDest,
        title: "Duplicate Concurrent Synthesis",
        initGit: false,
        synthesizeReport: true,
      }),
    });
    assert.equal(secondSynthRes.status, 409);

    // Sending a prompt and adding a source during the paused synthesis BOTH succeed (201, NOT 409)!
    const promptRes = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/prompts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Check lag phase across temperatures." }),
    });
    assert.equal(promptRes.status, 201, "prompt during synthesis must succeed and not return 409");

    const extraSource = path.join(sourcesDir, "followup.csv");
    await writeFile(extraSource, "temp,od600\n37,0.91\n");
    const addSourceRes = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/sources`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourcePaths: [extraSource] }),
    });
    assert.equal(addSourceRes.status, 201, "adding a source during synthesis must succeed and not return 409");

    await waitForRunEnd(server, boardId);
    const updatedProfile = await readFile(path.join(boardFolder, INTEREST_PROFILE_FILE), "utf8");
    assert.ok(updatedProfile.includes("Check lag phase across temperatures."), "board run must have processed the prompt while synthesis ran");

    releaseSynthesis();
    const firstSynthRes = await firstSynthPromise;
    assert.equal(firstSynthRes.status, 201);
    const firstSynthExport = (await firstSynthRes.json()) as ExportPinnedResponse;
    assert.equal(firstSynthExport.reportSynthesized, true);
    fakeAgent.synthesizeExportReport = undefined;
  });

  test("escapes control characters (U+007F) and lone surrogates into valid TOML parsed by Python tomllib", async () => {
    await pinCard(server, boardId, "computed-a");
    const weirdTitle = `Control \x7f DEL and lone surrogate \ud800 "quoted" \\ slash`;
    const res = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        destinationFolder: exportDest,
        title: weirdTitle,
        initGit: false,
      }),
    });
    assert.equal(res.status, 201);
    const exported = (await res.json()) as ExportPinnedResponse;
    const tomlText = await readFile(path.join(exported.exportFolder, "pyproject.toml"), "utf8");
    assert.ok(tomlText.includes("\\u007F"), "U+007F must be escaped as \\u007F in TOML basic strings");

    // Verify Python's standard tomllib parses pyproject.toml without error!
    const pyprojectPath = path.join(exported.exportFolder, "pyproject.toml");
    const parseCheck = await execFileAsync(
      "python3",
      ["-c", 'import json, pathlib, sys, tomllib; data = tomllib.loads(pathlib.Path(sys.argv[1]).read_text("utf-8")); print(json.dumps(data["project"]))', pyprojectPath],
      { timeout: 10_000 },
    );
    const parsedProject = JSON.parse(parseCheck.stdout) as { name: string; description: string; dependencies: string[] };
    assert.equal(parsedProject.description, 'Control \x7f DEL and lone surrogate \uFFFD "quoted" \\ slash');
    assert.ok(parsedProject.dependencies.includes("numpy==2.1.3"));
  });

  test("records skipped non-standard packageVersions entries transparently in manifest.json, README.md, and response warnings", async () => {
    const boardFolder = path.join(boardsFolder, boardId);
    const cardRecordFile = path.join(boardFolder, CARDS_FOLDER, "computed-a.json");
    const originalRecord = JSON.parse(await readFile(cardRecordFile, "utf8")) as Record<string, unknown>;
    await writeFile(
      cardRecordFile,
      JSON.stringify(
        {
          ...originalRecord,
          packageVersions: {
            python: "3.12.7",
            numpy: "2.1.3",
            "scikit-learn[extra]": "1.5.2",
            pandas: "2.2.3 ; os_name=='nt'",
            scipy: ">=1.0",
          },
        },
        null,
        2,
      ),
    );
    await pinCard(server, boardId, "computed-a");

    const res = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        destinationFolder: exportDest,
        title: "Skipped Packages Audit",
        initGit: false,
      }),
    });
    assert.equal(res.status, 201);
    const exported = (await res.json()) as ExportPinnedResponse;

    assert.equal(exported.skippedPackages.length, 3);
    assert.deepEqual(
      exported.skippedPackages.map((entry) => entry.name).sort(),
      ["pandas", "scikit-learn[extra]", "scipy"],
    );
    assert.ok(
      exported.warnings.some(
        (w) => w.includes("scikit-learn[extra]") && w.includes("pandas") && w.includes("scipy"),
      ),
      `expected warnings to name all three skipped entries, got ${JSON.stringify(exported.warnings)}`,
    );

    const manifest = JSON.parse(await readFile(exported.manifestPath, "utf8")) as {
      packages: Record<string, string>;
      skippedPackages: { cardId: string; name: string; version: string; reason: string }[];
    };
    assert.deepEqual(manifest.packages, { numpy: "2.1.3" });
    assert.equal(manifest.skippedPackages.length, 3);
    assert.deepEqual(
      manifest.skippedPackages.map((entry) => entry.name).sort(),
      ["pandas", "scikit-learn[extra]", "scipy"],
    );

    const readme = await readFile(exported.readmePath, "utf8");
    assert.ok(readme.includes("## Skipped Package Entries"));
    assert.ok(readme.includes("`scikit-learn[extra]`"));
    assert.ok(readme.includes("`pandas`"));
    assert.ok(readme.includes("`scipy`"));

    const requirementsTxt = await readFile(path.join(exported.exportFolder, "requirements.txt"), "utf8");
    assert.match(requirementsTxt, /^numpy==2\.1\.3$/m);
    assert.doesNotMatch(requirementsTxt, /scikit-learn|pandas|scipy/);

    const pyprojectPath = path.join(exported.exportFolder, "pyproject.toml");
    await execFileAsync(
      "python3",
      ["-c", 'import pathlib, sys, tomllib; tomllib.loads(pathlib.Path(sys.argv[1]).read_text("utf-8"))', pyprojectPath],
      { timeout: 10_000 },
    );
  });

  test("Export pinned UI button, modal, focus trap, Escape, and dark/light exports work in headless Chromium", async (t) => {
    const hasDistRenderer = await stat(path.join(DIST_RENDERER_FOLDER, "index.html"))
      .then((s) => s.isFile())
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

    // Start a server serving the built dist/renderer bundle so headless Chromium loads the real React app.
    const uiServer = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "ui-settings.json"),
      rendererFolder: DIST_RENDERER_FOLDER,
      agentPrograms: [fakeAgent],
      cardCheckIntervalMs: 25,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    const pythonUiCheck = `
import json, sys, urllib.parse, urllib.request
from playwright.sync_api import sync_playwright

url, launch_url, token, board_id, export_dest = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]
console_errors = []
page_errors = []

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1360, "height": 860})
    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
    page.on("pageerror", lambda err: page_errors.append(str(err)))

    page.goto(launch_url, wait_until="networkidle")
    page.get_by_role("button", name="Bacterial Growth Study", exact=True).click()
    page.wait_for_selector(".actions-trigger")

    def open_export():
        page.locator(".actions-trigger").click()
        page.get_by_role("menuitem", name="Export pinned").click()

    page.locator(".actions-trigger").click()
    export_item = page.get_by_role("menuitem", name="Export pinned")
    assert export_item.is_disabled(), "Export pinned must be disabled when 0 cards are pinned"
    assert export_item.get_attribute("title") == "Pin at least one card to export"
    page.keyboard.press("Escape")
    page.wait_for_selector(".actions-menu", state="detached")

    for cid in ("extracted-fig", "computed-a"):
        req = urllib.request.Request(
            f"{url}api/boards/{urllib.parse.quote(board_id)}/cards/{cid}/actions",
            data=json.dumps({"action": "pin"}).encode(),
            headers={"Content-Type": "application/json", "X-Deep-Dive-Token": token},
            method="POST",
        )
        urllib.request.urlopen(req).read()

    page.locator(".actions-trigger").click()
    page.get_by_role("menuitem", name="Export pinned (2)").wait_for()
    assert page.get_by_role("menuitem", name="Export pinned (2)").is_enabled()
    assert page.locator(".actions-menu .export-pinned-count").inner_text().strip() == "2"
    page.keyboard.press("Escape")
    page.wait_for_selector(".actions-menu", state="detached")

    # Open modal in dark mode, verify focus trap & Escape focus restoration.
    assert page.evaluate("() => document.documentElement.dataset.theme") == "dark"
    open_export()
    page.wait_for_selector(".export-modal")
    assert page.evaluate("() => document.activeElement?.id") == "export-title-input"
    for _ in range(10):
        page.keyboard.press("Tab")
        assert page.evaluate("() => document.querySelector('.export-modal')?.contains(document.activeElement)"), "Tab must stay trapped in modal"
    page.keyboard.press("Escape")
    page.wait_for_selector(".export-modal", state="detached")
    assert page.evaluate("() => document.activeElement?.classList.contains('actions-trigger')"), "Escape must restore focus to the Actions button"

    # Re-open in dark mode, verify defaults, and launch a background deterministic export.
    open_export()
    page.wait_for_selector(".export-modal")
    checkboxes = page.locator(".export-options input[type='checkbox']")
    assert checkboxes.nth(0).is_checked(), "initGit should be checked by default"
    assert not checkboxes.nth(1).is_checked(), "synthesizeReport should be unchecked by default"
    page.locator("#export-notes-input").fill("Dark mode UI export note.")
    page.locator("#export-destination-input").fill(export_dest)
    page.locator(".export-modal button[type='submit']").click()
    page.wait_for_selector(".export-modal", state="detached")
    page.wait_for_selector(".export-toast")
    assert "Exported 2 cards" in page.locator(".export-toast-title").inner_text()
    # While the export toast is visible, opening a modal must layer .add-card-backdrop above .export-toast.
    page.locator(".actions-trigger").click()
    page.get_by_role("menuitem", name="Add panel").click()
    page.wait_for_selector(".add-card-backdrop")
    z_check = page.evaluate("""() => {
      const toast = document.querySelector('.export-toast');
      const backdrop = document.querySelector('.add-card-backdrop');
      const rect = toast.getBoundingClientRect();
      const topEl = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return {
        toastZ: Number(getComputedStyle(toast).zIndex),
        backdropZ: Number(getComputedStyle(backdrop).zIndex),
        hitInsideBackdrop: backdrop.contains(topEl),
        hitInsideToast: toast.contains(topEl),
      };
    }""")
    assert z_check["backdropZ"] > z_check["toastZ"], f"Expected backdrop z-index > toast z-index: {z_check}"
    assert z_check["hitInsideBackdrop"] and not z_check["hitInsideToast"], f"Export toast must sit behind open modal backdrop: {z_check}"
    page.keyboard.press("Escape")
    page.wait_for_selector(".add-card-backdrop", state="detached")
    page.locator(".export-toast-close").click()
    page.wait_for_selector(".export-toast", state="detached")

    # Switch to light mode and launch a background synthesized export.
    page.locator("button[aria-label*='light' i], button[title*='light' i], .theme-toggle").first.click()
    page.wait_for_function("() => document.documentElement.dataset.theme === 'light'")
    open_export()
    page.wait_for_selector(".export-modal")
    page.locator("#export-destination-input").fill(export_dest)
    checkboxes.nth(1).check()
    page.locator(".export-modal button[type='submit']").click()
    page.wait_for_selector(".export-modal", state="detached")
    page.wait_for_selector(".export-toast")
    exported_path = page.locator(".export-toast-path").inner_text().strip()
    print(exported_path)
    browser.close()

assert not console_errors, f"Console errors: {console_errors}"
assert not page_errors, f"Page errors: {page_errors}"
`;

    try {
      const uiResult = await execFileAsync("python3", ["-c", pythonUiCheck, uiServer.url, uiServer.launchUrl, uiServer.token, boardId, exportDest], {
        timeout: 25_000,
      });
      const synthesizedExportFolder = uiResult.stdout.trim();
      const reportText = await readFile(path.join(synthesizedExportFolder, "REPORT.md"), "utf8");
      assertInOrder(reportText, ["## Summary", "## Results", "### Computed growth rate A holds.\n\nComputed growth rate A holds. Figure 1 shows it."]);
    } finally {
      await uiServer.close();
    }
  });

  test("the top bar lists a pinned card that is not shown with Remake and Unpin buttons, and Unpin takes it off the list", async (t) => {
    const hasDistRenderer = await stat(path.join(DIST_RENDERER_FOLDER, "index.html"))
      .then((s) => s.isFile())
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
    await pinCard(server, boardId, "computed-a");
    await writeFile(path.join(boardsFolder, boardId, "sources", "growth.csv"), "strain,od600\nA,0.11\nB,0.95\n");
    const uiServer = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "ui-settings.json"),
      rendererFolder: DIST_RENDERER_FOLDER,
      agentPrograms: [fakeAgent],
      cardCheckIntervalMs: 25,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });
    const pythonUiCheck = `
import sys
from playwright.sync_api import sync_playwright

launch_url = sys.argv[1]
page_errors = []
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1360, "height": 860})
    page.on("pageerror", lambda err: page_errors.append(str(err)))
    page.goto(launch_url, wait_until="networkidle")
    page.get_by_role("button", name="Bacterial Growth Study", exact=True).click()
    notice = page.locator(".top-bar .run-message", has_text="Pinned card")
    notice.click()
    panel = page.locator(".run-message-panel")
    line = 'Pinned card "Computed growth rate A" is not shown: its source "growth.csv" is not the version the card was made from.'
    assert line in panel.inner_text(), panel.inner_text()
    assert panel.get_by_role("button", name="Remake").is_visible()
    panel.get_by_role("button", name="Unpin").click()
    notice.wait_for(state="detached")
    browser.close()
assert not page_errors, f"Page errors: {page_errors}"
`;
    // A source name with a line break leaves one row with its own buttons per hidden pinned card.
    const hidden = (await (await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}`)).json()) as BoardReport;
    const withLineBreak = { ...hidden, hiddenPinnedCards: hidden.hiddenPinnedCards!.map((card) => ({ ...card, reason: card.reason.replace("growth.csv", "growth\nrun.csv") })) };
    const lineBreakCheck = `
import json, sys
from playwright.sync_api import sync_playwright

launch_url, report = sys.argv[1], sys.argv[2]
page_errors = []
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1360, "height": 860})
    page.on("pageerror", lambda err: page_errors.append(str(err)))
    page.route("**/events", lambda route: route.fulfill(status=200, headers={"Content-Type": "text/event-stream"}, body="retry: 600000\\ndata: " + report + "\\n\\n"))
    page.goto(launch_url, wait_until="networkidle")
    page.get_by_role("button", name="Bacterial Growth Study", exact=True).click()
    page.locator(".top-bar .run-message", has_text="Pinned card").click()
    rows = page.locator(".run-message-panel p")
    rows.first.wait_for()
    assert rows.count() == 1, rows.all_inner_texts()
    assert 'its source "growth' in rows.first.inner_text() and 'run.csv" is not the version' in rows.first.inner_text(), rows.first.inner_text()
    assert rows.first.get_by_role("button", name="Remake").count() == 1 and rows.first.get_by_role("button", name="Unpin").count() == 1
    browser.close()
assert not page_errors, f"Page errors: {page_errors}"
`;
    try {
      await execFileAsync("python3", ["-c", lineBreakCheck, uiServer.launchUrl, JSON.stringify(withLineBreak)], { timeout: 25_000 });
      await execFileAsync("python3", ["-c", pythonUiCheck, uiServer.launchUrl], { timeout: 25_000 });
    } finally {
      await uiServer.close();
    }
    const board = (await (await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}`)).json()) as BoardReport;
    assert.equal(board.hiddenPinnedCards, undefined);
  });

  test("extracts JPEG, WebP, and SVG data URI images and rejects path traversal in card inputFiles", async () => {
    const tinyJpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
    const tinyWebpBytes = Buffer.from("524946461a00000057454250565038200e0000003001009d012a010001000200", "hex");
    const rawSvg = '<svg viewBox="0 0 80 40"><rect width="80" height="40" fill="#0072b2"/></svg>';

    const jpegCardRes = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/cards`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "JPEG Panel",
        image: { name: "gel.jpg", mimeType: "image/jpeg", dataBase64: tinyJpegBytes.toString("base64") },
      }),
    });
    assert.equal(jpegCardRes.status, 201);
    const webpCardRes = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/cards`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "WebP Panel",
        image: { name: "micro.webp", mimeType: "image/webp", dataBase64: tinyWebpBytes.toString("base64") },
      }),
    });
    assert.equal(webpCardRes.status, 201);
    const svgCardRes = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/cards`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "SVG Panel",
        image: { name: "diagram.svg", mimeType: "image/svg+xml", dataBase64: Buffer.from(rawSvg, "utf8").toString("base64") },
      }),
    });
    assert.equal(svgCardRes.status, 201);
    const boardNow = (await svgCardRes.json()) as BoardReport;
    const userCards = boardNow.cards.filter((c) => c.id.startsWith("user-"));
    assert.equal(userCards.length, 3);
    for (const card of userCards) {
      await pinCard(server, boardId, card.id);
    }

    const res = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationFolder: exportDest, title: "Multi Format Figures", initGit: false }),
    });
    assert.equal(res.status, 201);
    const exported = (await res.json()) as ExportPinnedResponse;
    const figureFiles = (await readdir(path.join(exported.exportFolder, "figures"))).sort();
    assert.equal(figureFiles.length, 3);
    const jpgFile = figureFiles.find((f) => f.endsWith(".jpg"));
    const webpFile = figureFiles.find((f) => f.endsWith(".webp"));
    const svgFile = figureFiles.find((f) => f.endsWith(".svg"));
    assert.ok(jpgFile && webpFile && svgFile, `expected .jpg, .webp, and .svg in ${JSON.stringify(figureFiles)}`);
    assert.deepEqual(await readFile(path.join(exported.exportFolder, "figures", jpgFile)), tinyJpegBytes);
    assert.deepEqual(await readFile(path.join(exported.exportFolder, "figures", webpFile)), tinyWebpBytes);
    const exportedSvg = await readFile(path.join(exported.exportFolder, "figures", svgFile), "utf8");
    assert.ok(exportedSvg.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n'));
    assert.match(exportedSvg, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);

    // Path traversal inside a computed card's inputFiles is rejected with InvalidExportRequest.
    const boardFolder = path.join(boardsFolder, boardId);
    const boardBeforeTamper = (await (await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}`)).json()) as BoardReport;
    const cardRecordFile = path.join(boardFolder, CARDS_FOLDER, "computed-a.json");
    const originalRecord = JSON.parse(await readFile(cardRecordFile, "utf8")) as Record<string, unknown>;
    await writeFile(cardRecordFile, JSON.stringify({ ...originalRecord, inputFiles: ["../board.json"] }, null, 2));
    const fakePinnedBoard: BoardReport = {
      ...boardBeforeTamper,
      cards: [{ id: "computed-a", width: 1, version: "v1", pinned: true, thumbsUp: false, isNew: false }],
    };
    await assert.rejects(
      () =>
        exportPinnedCards({
          boardId,
          boardFolder,
          boardReport: fakePinnedBoard,
          appDataFolder: dataFolder,
          request: { destinationFolder: exportDest, title: "Traversal Test", initGit: false },
        }),
      InvalidExportRequest,
    );
  });

  test("sanitizes exported SVGs (omitting untrusted SVGs with warnings), escapes raw HTML/Markdown in REPORT.md, formats external links safely, and prevents script and figure filename collisions", async () => {
    const boardFolder = path.join(boardsFolder, boardId);
    const cardsDir = path.join(boardFolder, CARDS_FOLDER);
    const baseRecord = {
      agentProgram: FAKE_AGENT_PROGRAM_NAME,
      model: FAKE_MODEL.name,
      date: "2026-12-10",
      followUpQuestion: "Check <img src=x onerror=alert(1)>?",
    };

    // 1. Unsafe inline SVG (with <foreignObject>, which the card check lets through) and unsafe data-URI SVG (with onload=) must be omitted, never written to figures/.
    const unsafeInlineSvgHtml = cardHtml(
      1,
      "Title &lt;img src=x onerror=alert(1)&gt; &amp; [click](javascript:alert(1))",
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50"><foreignObject width="100" height="50"><p xmlns="http://www.w3.org/1999/xhtml">x</p></foreignObject><rect width="100" height="50" fill="#0072b2"/></svg>',
      'Summary with &lt;iframe src="https://evil.example"&gt;&lt;/iframe&gt; and ![tracker](https://evil.example/p.png).',
    );
    await writeFile(path.join(cardsDir, "unsafe-inline-svg.html"), unsafeInlineSvgHtml);
    await writeFile(
      path.join(cardsDir, "unsafe-inline-svg.json"),
      JSON.stringify({
        ...baseRecord,
        kind: "insight",
        restsOn: ["extracted-fig"],
        reasoning: 'Reasoning <iframe src="https://evil.example"></iframe> and <script>alert(1)</script>.',
      }),
    );

    const unsafeDataSvg = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="10" height="10"/></svg>';
    const unsafeDataSvgHtml = cardHtml(
      1,
      "Unsafe Data SVG",
      `<img src="data:image/svg+xml;base64,${Buffer.from(unsafeDataSvg, "utf8").toString("base64")}" alt="bad">`,
      "Should omit embedded unsafe SVG.",
    );
    await writeFile(path.join(cardsDir, "unsafe-data-svg.html"), unsafeDataSvgHtml);
    await writeFile(
      path.join(cardsDir, "unsafe-data-svg.json"),
      JSON.stringify({
        ...baseRecord,
        kind: "extracted",
        source: "paper.pdf",
        page: 1,
        figure: "Figure <script>x</script>",
        caption: "Caption with <img src=x onerror=alert(1)> tag.",
      }),
    );

    // 2. Paper suggestion cards with safe https URL, unsafe javascript: URL, and angle-bracket injection URL.
    const safeLinkHtml = cardHtml(1, "Safe Link Suggestion", '<svg viewBox="0 0 80 40"><rect width="80" height="40" fill="#0072b2"/></svg>', "Paper link.");
    await writeFile(path.join(cardsDir, "safe-link.html"), safeLinkHtml);
    await writeFile(
      path.join(cardsDir, "safe-link.json"),
      JSON.stringify({ ...baseRecord, kind: "suggestion", reason: "Good <img src=x> paper.", link: "https://example.org/paper?id=1" }),
    );

    await writeFile(path.join(cardsDir, "bad-link-js.html"), safeLinkHtml);
    await writeFile(
      path.join(cardsDir, "bad-link-js.json"),
      JSON.stringify({ ...baseRecord, kind: "suggestion", reason: "Bad link.", link: "javascript:alert(1)" }),
    );

    await writeFile(path.join(cardsDir, "bad-link-angle.html"), safeLinkHtml);
    await writeFile(
      path.join(cardsDir, "bad-link-angle.json"),
      JSON.stringify({ ...baseRecord, kind: "suggestion", reason: "Angle link.", link: "https://example.org/a><img/src=x/onerror=alert(1)>" }),
    );

    // A card that the card check does not show, such as one with a <script> inside its <svg> or a javascript: link, is never exported.
    await writeFile(
      path.join(cardsDir, "script-svg.html"),
      cardHtml(1, "Script SVG", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50"><script>alert(1)</script><rect width="100" height="50"/></svg>', "Script."),
    );
    await writeFile(path.join(cardsDir, "script-svg.json"), JSON.stringify({ ...baseRecord, kind: "insight", restsOn: ["extracted-fig"], reasoning: "Script." }));

    // 3. Reserved script names: computed cards named `run_all` and `figure_style` must NOT collide with scripts/run_all.py or scripts/figure_style.py.
    await writeFile(path.join(cardsDir, "run_all.html"), cardHtml(1, "Run All Card", makeComputedSvg("RunAll"), "Reserved name test."));
    await writeFile(
      path.join(cardsDir, "run_all.json"),
      JSON.stringify({
        ...baseRecord,
        kind: "computed",
        code: 'from pathlib import Path\nPath("work/run-all-card.txt").write_text("ok-run-all", encoding="utf-8")\n',
        inputFiles: ["growth.csv"],
        packageVersions: { python: "3.12.7" },
      }),
    );
    await writeFile(path.join(cardsDir, "figure_style.html"), cardHtml(1, "Figure Style Card", makeComputedSvg("FigStyle"), "Reserved name test."));
    await writeFile(
      path.join(cardsDir, "figure_style.json"),
      JSON.stringify({
        ...baseRecord,
        kind: "computed",
        code: 'from pathlib import Path\nimport figure_style\nPath("work/figure-style-card.txt").write_text(figure_style.STYLE_ID, encoding="utf-8")\n',
        inputFiles: ["growth.csv"],
        packageVersions: { python: "3.12.7" },
      }),
    );

    // 4. Figure filename collision: card `a` (2 SVGs -> a-1.svg, a-2.svg) and card `a-1` (1 SVG -> a-1-2.svg).
    const twoSvgHtml = cardHtml(
      2,
      "Card A Two Figures",
      '<svg viewBox="0 0 80 40"><rect width="80" height="40" fill="#0072b2"/></svg><svg viewBox="0 0 80 40"><rect width="80" height="40" fill="#e69f00"/></svg>',
      "Two figures in card a.",
    );
    await writeFile(path.join(cardsDir, "a.html"), twoSvgHtml);
    await writeFile(
      path.join(cardsDir, "a.json"),
      JSON.stringify({ ...baseRecord, kind: "insight", restsOn: ["extracted-fig"], reasoning: "Card a." }),
    );
    const oneSvgHtml = cardHtml(1, "Card A-1 Single Figure", '<svg viewBox="0 0 80 40"><rect width="80" height="40" fill="#009e73"/></svg>', "One figure in card a-1.");
    await writeFile(path.join(cardsDir, "a-1.html"), oneSvgHtml);
    await writeFile(
      path.join(cardsDir, "a-1.json"),
      JSON.stringify({ ...baseRecord, kind: "insight", restsOn: ["extracted-fig"], reasoning: "Card a-1." }),
    );

    const boardBefore = (await (await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}`)).json()) as BoardReport;
    for (const hiddenId of ["script-svg", "bad-link-js"]) {
      await assert.rejects(
        exportPinnedCards({
          boardId,
          boardFolder,
          boardReport: { ...boardBefore, cards: [{ id: hiddenId, width: 1, version: "v1", pinned: true, thumbsUp: false, isNew: false }] },
          appDataFolder: dataFolder,
          request: { destinationFolder: exportDest, title: "Hidden card", initGit: false },
        }),
        (error: unknown) =>
          error instanceof InvalidExportRequest && /^No pinned card is shown, so nothing was exported\. Pinned card "[^"]+" is not shown: .+\.$/.test(error.message),
      );
    }
    assert.deepEqual(await readdir(exportDest), []);
    const pinnedIds = [
      "unsafe-inline-svg",
      "unsafe-data-svg",
      "safe-link",
      "bad-link-angle",
      "run_all",
      "figure_style",
      "a",
      "a-1",
    ];
    const customReport: BoardReport = {
      ...boardBefore,
      cards: pinnedIds.map((id) => ({ id, width: 1 as const, version: "v1", pinned: true, thumbsUp: false, isNew: false })),
    };

    const exported = await exportPinnedCards({
      boardId,
      boardFolder,
      boardReport: customReport,
      appDataFolder: dataFolder,
      request: {
        destinationFolder: exportDest,
        title: "Security <img src=x onerror=alert(1)> Export",
        notes: 'Notes with <iframe src="https://evil.example"></iframe> and [bad](javascript:alert(1)).',
        initGit: false,
      },
    });

    // Unsafe SVGs were NOT written to figures/ and were recorded in warnings, manifest.json, and REPORT.md.
    const figures = (await readdir(path.join(exported.exportFolder, "figures"))).sort();
    assert.ok(!figures.includes("unsafe-inline-svg.svg"), "unsafe inline SVG must never be written to figures/");
    assert.ok(!figures.includes("unsafe-data-svg.svg"), "unsafe data-URI SVG must never be written to figures/");
    assert.ok(exported.warnings.some((w) => w.includes("unsafe-inline-svg")), `expected warning for unsafe-inline-svg in ${JSON.stringify(exported.warnings)}`);
    assert.ok(exported.warnings.some((w) => w.includes("unsafe-data-svg")), `expected warning for unsafe-data-svg in ${JSON.stringify(exported.warnings)}`);

    // Card `a` (2 SVGs) and card `a-1` (1 SVG) did not collide: all 3 figure files exist!
    assert.ok(figures.includes("a-1.svg"));
    assert.ok(figures.includes("a-2.svg"));
    assert.ok(figures.includes("a-1-2.svg"));

    // Reserved script names `run_all` and `figure_style` were renamed cleanly without clobbering scripts/run_all.py or scripts/figure_style.py.
    const scripts = (await readdir(path.join(exported.exportFolder, "scripts"))).sort();
    assert.deepEqual(scripts, ["figure_style-2.py", "figure_style.py", "run_all-2.py", "run_all.py"]);
    const runResult = await execFileAsync("python3", ["scripts/run_all.py"], { cwd: exported.exportFolder, timeout: 15_000 });
    assert.match(runResult.stdout, /Finished 2 script\(s\)\./);
    assert.equal(await readFile(path.join(exported.exportFolder, "work", "run-all-card.txt"), "utf8"), "ok-run-all");
    assert.equal(await readFile(path.join(exported.exportFolder, "work", "figure-style-card.txt"), "utf8"), "deep-dive-nature-v2");

    // REPORT.md and README.md escape raw HTML tags and Markdown injection, and format external URLs safely.
    const report = await readFile(exported.reportPath, "utf8");
    const readme = await readFile(exported.readmePath, "utf8");
    assert.doesNotMatch(report, /<img\b/i, "REPORT.md must not contain raw <img> HTML tags");
    assert.doesNotMatch(report, /<iframe\b/i, "REPORT.md must not contain raw <iframe> HTML tags");
    assert.doesNotMatch(report, /<script\b/i, "REPORT.md must not contain raw <script> HTML tags");
    assert.doesNotMatch(readme, /<img\b|<iframe\b|<script\b/i, "README.md must not contain raw HTML tags");
    assert.ok(report.includes("&lt;img src=x onerror=alert\\(1\\)&gt;"));
    assert.ok(report.includes('&lt;iframe src="https://evil.example"&gt;&lt;/iframe&gt;'));
    assert.ok(report.includes("\\[click\\]\\(javascript:alert\\(1\\)\\)"));
    assert.ok(report.includes("\\!\\[tracker\\]\\(https://evil.example/p.png\\)"));
    assert.ok(report.includes("Figure omitted during export for safety:"));
    assert.ok(report.includes("- **Link:** <https://example.org/paper?id=1>"));
    assert.doesNotMatch(report, /<javascript:/i);

    const manifest = JSON.parse(await readFile(exported.manifestPath, "utf8")) as {
      omittedFigures: { cardId: string; reason: string }[];
      cards: { id: string; figures: string[]; script?: string }[];
    };
    assert.equal(manifest.omittedFigures.length, 2);
    assert.deepEqual(
      manifest.omittedFigures.map((item) => item.cardId).sort(),
      ["unsafe-data-svg", "unsafe-inline-svg"],
    );
    assert.deepEqual(manifest.cards.find((c) => c.id === "a")?.figures, ["figures/a-1.svg", "figures/a-2.svg"]);
    assert.deepEqual(manifest.cards.find((c) => c.id === "a-1")?.figures, ["figures/a-1-2.svg"]);
    assert.equal(manifest.cards.find((c) => c.id === "run_all")?.script, "scripts/run_all-2.py");
    assert.equal(manifest.cards.find((c) => c.id === "figure_style")?.script, "scripts/figure_style-2.py");
  });

  test("rejects FIFOs without hanging, rejects hardlinked board files, and refuses destinations inside boardsFolder", async () => {
    const boardFolder = path.join(boardsFolder, boardId);
    const cardsDir = path.join(boardFolder, CARDS_FOLDER);
    const boardBefore = (await (await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}`)).json()) as BoardReport;

    // 1. Destination equal to boardsFolder (or a sibling directory inside boardsFolder) is refused.
    const siblingDir = path.join(boardsFolder, "other-board-export");
    await mkdir(siblingDir, { recursive: true });
    for (const forbiddenDest of [boardsFolder, siblingDir]) {
      await assert.rejects(
        () =>
          exportPinnedCards({
            boardId,
            boardFolder,
            boardReport: {
              ...boardBefore,
              cards: [{ id: "computed-a", width: 1, version: "v1", pinned: true, thumbsUp: false, isNew: false }],
            },
            appDataFolder: dataFolder,
            request: { destinationFolder: forbiddenDest, title: "Inside Boards", initGit: false },
          }),
        InvalidExportRequest,
      );
    }

    // 2. Planted FIFO at cards/<id>.html must fail fast via O_NONBLOCK and never hang export.
    const fifoHtmlPath = path.join(cardsDir, "fifo-card.html");
    await execFileAsync("mkfifo", [fifoHtmlPath], { timeout: 5_000 });
    await writeFile(
      path.join(cardsDir, "fifo-card.json"),
      JSON.stringify({
        agentProgram: FAKE_AGENT_PROGRAM_NAME,
        model: FAKE_MODEL.name,
        date: "2026-12-10",
        kind: "insight",
        restsOn: ["extracted-fig"],
        reasoning: "FIFO test.",
        followUpQuestion: "Q?",
      }),
    );
    const startMs = Date.now();
    await assert.rejects(
      () =>
        exportPinnedCards({
          boardId,
          boardFolder,
          boardReport: {
            ...boardBefore,
            cards: [{ id: "fifo-card", width: 1, version: "v1", pinned: true, thumbsUp: false, isNew: false }],
          },
          appDataFolder: dataFolder,
          request: { destinationFolder: exportDest, title: "FIFO Card Test", initGit: false },
        }),
      InvalidExportRequest,
    );
    assert.ok(Date.now() - startMs < 2_000, "export must reject a planted FIFO promptly without blocking");

    // 3. Hard-linked board card file (nlink > 1) is rejected.
    const outsideTarget = path.join(rootDir, "outside-hardlink-secret.html");
    await writeFile(outsideTarget, cardHtml(1, "Outside", "<svg/>", "Secret"));
    await link(outsideTarget, path.join(cardsDir, "hardlink-card.html"));
    await writeFile(
      path.join(cardsDir, "hardlink-card.json"),
      JSON.stringify({
        agentProgram: FAKE_AGENT_PROGRAM_NAME,
        model: FAKE_MODEL.name,
        date: "2026-12-10",
        kind: "insight",
        restsOn: ["extracted-fig"],
        reasoning: "Hardlink test.",
        followUpQuestion: "Q?",
      }),
    );
    await assert.rejects(
      () =>
        exportPinnedCards({
          boardId,
          boardFolder,
          boardReport: {
            ...boardBefore,
            cards: [{ id: "hardlink-card", width: 1, version: "v1", pinned: true, thumbsUp: false, isNew: false }],
          },
          appDataFolder: dataFolder,
          request: { destinationFolder: exportDest, title: "Hardlink Card Test", initGit: false },
        }),
      InvalidExportRequest,
    );
    assert.deepEqual(await readdir(exportDest), [], "rejected exports must not leave directories in destination");
  });

  test("hardens Markdown/table escaping, packageVersions.python, synthesized narrative sanitization, 250-char card IDs, and Python stdlib card IDs", async () => {
    const boardFolder = path.join(boardsFolder, boardId);
    // With an empty findings note, the writer's text goes under Summary, Introduction and Discussion.
    await setAcceptedMemory(boardFolder, "findings", "");
    const cardsDir = path.join(boardFolder, CARDS_FOLDER);
    const baseRecord = {
      agentProgram: FAKE_AGENT_PROGRAM_NAME,
      model: FAKE_MODEL.name,
      date: "2026-12-10",
      followUpQuestion: "Any \\`backticks\\` or \\[x\\](javascript:alert(1))?",
    };

    // 1. Card with malicious packageVersions.python, backtick-breaking skipped package and backslash/bracket/bang injection,
    //    and an extracted card with an ISO-2022-JP SVG payload.
    const iso2022Svg =
      '<?xml version="1.0" encoding="ISO-2022-JP"?><svg xmlns="http://www.w3.org/2000/svg">\x1b$B<!--\x1b(B<script>alert(1)</script>--></svg>';
    const weirdSourceName = "data`[evil](javascript:alert(1))`.csv";
    await writeFile(path.join(boardFolder, SOURCES_FOLDER, weirdSourceName), "x,y\n1,2\n");
    await writeFile(
      path.join(cardsDir, "md-inject.html"),
      cardHtml(
        1,
        "Backslash \\[x\\](javascript:alert(1)) and ![img](https://evil.example/p.png)",
        makeComputedSvg("Injection"),
        "Body \\[link\\](javascript:alert(1)) and ![pic](https://evil.example/a.png).",
      ),
    );
    await writeFile(
      path.join(cardsDir, "iso-svg.html"),
      cardHtml(1, "ISO-2022-JP figure", `<img src="data:image/svg+xml;base64,${Buffer.from(iso2022Svg, "utf8").toString("base64")}" alt="iso">`, "Cropped."),
    );
    await writeFile(
      path.join(cardsDir, "iso-svg.json"),
      JSON.stringify({ ...baseRecord, kind: "extracted", source: "paper.pdf", page: 1, figure: "Figure 1a" }),
    );
    await writeFile(
      path.join(cardsDir, "md-inject.json"),
      JSON.stringify({
        ...baseRecord,
        kind: "computed",
        code: 'from pathlib import Path\nPath("work/md-inject.txt").write_text("ok", encoding="utf-8")\n',
        inputFiles: [weirdSourceName],
        originalFigure: { source: "paper.pdf", page: 1, figure: "Fig \\[a\\](javascript:alert(1)) ![b](https://evil.example/t.png) | pipe" },
        packageVersions: {
          python: "3.12 <img src=https://evil.example/track.png> [click](javascript:alert(1))",
          "bad`pkg": "1.0` | [break](javascript:alert(1)) <img src=x onerror=1>",
          numpy: "2.1.3",
        },
      }),
    );

    // 2. 250-character card ID with two SVG figures (must cap stems and never hit ENAMETOOLONG).
    const longCardId = `long-card-${"a".repeat(240)}`;
    assert.equal(longCardId.length, 250);
    const twoSvgs = `${makeComputedSvg("Long 1")}${makeComputedSvg("Long 2")}`;
    await writeFile(path.join(cardsDir, `${longCardId}.html`), cardHtml(1, "Long ID Card", twoSvgs, "Long card ID test."));
    await writeFile(
      path.join(cardsDir, `${longCardId}.json`),
      JSON.stringify({
        ...baseRecord,
        kind: "computed",
        code: 'from pathlib import Path\nPath("work/long-id-ok.txt").write_text("long-ok", encoding="utf-8")\n',
        inputFiles: ["growth.csv"],
        packageVersions: { python: "3.12.7" },
      }),
    );

    // 3. Card named `math` (Python stdlib module) must not shadow `import math` when run via run_all.py!
    await writeFile(path.join(cardsDir, "math.html"), cardHtml(1, "Math Stdlib Collision Card", makeComputedSvg("Math"), "Uses stdlib math."));
    await writeFile(
      path.join(cardsDir, "math.json"),
      JSON.stringify({
        ...baseRecord,
        kind: "computed",
        code: 'import math\nfrom pathlib import Path\nPath("work/math-check.txt").write_text(str(math.sqrt(81)), encoding="utf-8")\n',
        inputFiles: ["growth.csv"],
        packageVersions: { python: "3.12.7" },
      }),
    );

    const maliciousNarrative = [
      "# Discussion",
      "",
      "- Valid bullet with `inline <script>safe</script>` and [Paper](https://example.org/paper).",
      "- Valid local figure: ![Math Plot](figures/math.svg).",
      "- Raw HTML attacks: <script>alert(1)</script> <img src=x onerror=alert(1)> <iframe src=\"https://evil.example\"></iframe> <svg onload=alert(1)></svg>.",
      "- Unsafe links: [click](javascript:alert(1)), [entity](&#106;avascript:alert(1)), [data](data:text/html,<script>1</script>), [vb](vbscript:msgbox(1)).",
      "- Unsafe image: ![evil](data:image/svg+xml,<svg onload=alert(1)>).",
      "- Reference attack: [click-ref][badref].",
      "",
      "[badref]: javascript:alert(1)",
      "",
      "```python",
      "if a < b:",
      "    print('<script>in-fence-literal</script>')",
      "```",
    ].join("\n");

    const boardBefore = (await (await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}`)).json()) as BoardReport;
    const exported = await exportPinnedCards({
      boardId,
      boardFolder,
      boardReport: {
        ...boardBefore,
        cards: [
          { id: "md-inject", width: 1, version: "v1", pinned: true, thumbsUp: false, isNew: false },
          { id: "iso-svg", width: 1, version: "v1", pinned: true, thumbsUp: false, isNew: false },
          { id: longCardId, width: 1, version: "v1", pinned: true, thumbsUp: false, isNew: false },
          { id: "math", width: 1, version: "v1", pinned: true, thumbsUp: false, isNew: false },
        ],
      },
      appDataFolder: dataFolder,
      request: {
        destinationFolder: exportDest,
        title: "Hardening Verification",
        synthesizeReport: true,
        initGit: false,
      },
      synthesizeNarrative: async () => ({ ok: true, markdown: maliciousNarrative }),
    });

    // ISO-2022-JP SVG was omitted with generic "The SVG..." wording.
    const figures = (await readdir(path.join(exported.exportFolder, "figures"))).sort();
    assert.ok(!figures.some((name) => name.startsWith("iso-svg")), "ISO-2022-JP SVG must not be exported");
    assert.ok(
      exported.warnings.some((w) => w.includes("iso-svg") && w.includes("The SVG") && !w.includes("The uploaded SVG")),
      `expected generic SVG warning for iso-svg, got ${JSON.stringify(exported.warnings)}`,
    );

    // Malicious packageVersions.python was skipped (recorded in skippedPackages, NOT in pythonVersions).
    const manifest = JSON.parse(await readFile(exported.manifestPath, "utf8")) as {
      pythonVersions: Record<string, string>;
      skippedPackages: { cardId: string; name: string; version: string }[];
      cards: { id: string; script?: string; figures: string[] }[];
    };
    assert.equal(manifest.pythonVersions["md-inject"], undefined, "invalid python version must not enter pythonVersions");
    assert.ok(
      manifest.skippedPackages.some((entry) => entry.cardId === "md-inject" && entry.name === "python"),
      "invalid python version must be recorded in skippedPackages",
    );

    // 250-char card ID script and both SVG figures exist with capped filenames (< 100 chars).
    const longCardManifest = manifest.cards.find((c) => c.id === longCardId)!;
    assert.ok(longCardManifest.script !== undefined);
    assert.ok(path.basename(longCardManifest.script).length <= 95, `script name too long: ${longCardManifest.script}`);
    assert.equal(longCardManifest.figures.length, 2);
    for (const fig of longCardManifest.figures) {
      assert.ok(path.basename(fig).length <= 95, `figure name too long: ${fig}`);
    }

    // Card named `math` did not create scripts/math.py, and run_all.py runs all 3 scripts cleanly using real stdlib `math`!
    const scripts = (await readdir(path.join(exported.exportFolder, "scripts"))).sort();
    assert.ok(!scripts.includes("math.py"), `scripts/math.py must not exist to avoid stdlib shadowing: ${JSON.stringify(scripts)}`);
    assert.ok(scripts.includes("math-2.py"), `expected math-2.py in ${JSON.stringify(scripts)}`);
    const runResult = await execFileAsync("python3", ["scripts/run_all.py"], { cwd: exported.exportFolder, timeout: 15_000 });
    assert.match(runResult.stdout, /Finished 3 script\(s\)\./);
    assert.equal(await readFile(path.join(exported.exportFolder, "work", "math-check.txt"), "utf8"), "9.0");
    assert.equal(await readFile(path.join(exported.exportFolder, "work", "long-id-ok.txt"), "utf8"), "long-ok");

    // Check REPORT.md and README.md escaping and narrative sanitization.
    const report = await readFile(exported.reportPath, "utf8");
    const readme = await readFile(exported.readmePath, "utf8");

    // Malicious python version was NOT interpolated raw into "Recorded Python versions".
    const pyEnvSection = report.slice(report.indexOf("### Python Environment"), report.indexOf("## Sources"));
    assert.doesNotMatch(pyEnvSection, /evil\.example|javascript:/i);
    assert.ok(pyEnvSection.includes("`math`: `3.12.7`"));

    // Backslash + bracket injection in title and table Origin column escaped backslashes FIRST.
    assert.ok(report.includes("\\\\\\[x\\\\\\]\\(javascript:alert\\(1\\)\\)"), "backslash before bracket must be double-escaped");
    assert.ok(report.includes("\\!\\[img\\]\\(https://evil.example/p.png\\)"));
    // Source filename containing backticks uses a 2-backtick code span fence in the table.
    assert.ok(report.includes("``sources/data`[evil](javascript:alert(1))`.csv``"));
    // Skipped package with backticks and pipe in README.md uses a 2-backtick fence and escapes pipe inside the table cell.
    assert.ok(readme.includes("``bad`pkg``"));
    assert.ok(readme.includes("``1.0` \\| [break](javascript:alert(1)) <img src=x onerror=1>``"));

    // Synthesized narrative preserved clean Markdown, fenced code, inline code, and safe links/images,
    // while escaping raw HTML outside code and neutralizing javascript:/data:/vbscript: links and reference definitions.
    const narrativeSection = report.slice(report.indexOf("## Discussion"), report.indexOf("## Methods and reproducibility"));
    assert.ok(narrativeSection.startsWith("## Discussion\n\n- Valid bullet"), "a top-level # heading is demoted to ## and so names its part");
    assert.ok(narrativeSection.includes("`inline <script>safe</script>`"), "inline code span should stay intact");
    assert.ok(narrativeSection.includes("[Paper](https://example.org/paper)"), "safe https link should stay intact");
    assert.ok(narrativeSection.includes("![Math Plot](figures/math.svg)"), "safe local image should stay intact");
    assert.ok(narrativeSection.includes("if a < b:"), "fenced code block should stay intact");
    assert.ok(narrativeSection.includes("&lt;script>alert(1)&lt;/script>"));
    assert.ok(narrativeSection.includes("&lt;img src=x onerror=alert(1)>"));
    assert.ok(narrativeSection.includes('&lt;iframe src="https://evil.example">&lt;/iframe>'));
    assert.ok(narrativeSection.includes("&lt;svg onload=alert(1)>&lt;/svg>"));
    assert.doesNotMatch(narrativeSection, /\]\(\s*(?:javascript|data|vbscript):/i);
    assert.doesNotMatch(narrativeSection, /\[badref\]:\s*javascript:/i);
    assert.ok(narrativeSection.includes("(omitted unsafe link)"));
    assert.ok(narrativeSection.includes("(omitted unsafe image)"));
  });

  test("makeExportSlug normalizes diacritics, punctuation, and empty titles safely", () => {
    assert.equal(makeExportSlug("Bacterial Growth — Café Study!"), "bacterial-growth-cafe-study");
    assert.equal(makeExportSlug("   !!!   "), "deep-dive-export");
  });

  test("blocks CommonMark narrative bypasses (multi-line code spans, angle-bracket smuggling, blockquote/list/multi-line/escaped ref defs) and refuses hidden .git sources", async () => {
    const boardFolder = path.join(boardsFolder, boardId);
    // With an empty findings note, the writer's text goes under Summary, Introduction and Discussion.
    await setAcceptedMemory(boardFolder, "findings", "");
    const initialBoard = (await (await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}`)).json()) as BoardReport;
    await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/cards/${encodeURIComponent(initialBoard.cards[0]!.id)}/actions`, {
      method: "POST",
      body: JSON.stringify({ action: "pin" }),
    });
    const boardBefore = (await (await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}`)).json()) as BoardReport;

    const payloads = [
      "## Discussion",
      "`x\n\n<img src=x onerror=alert(1)>\n\n`",
      "[safe](<https://example.com/)[pwnA](javascript:alert(1))>)",
      "> [refB]: javascript:alert(2)\n>\n> Payload B: [pwnB][refB]",
      "- [refL]: javascript:alert(5)\n\nPayload L: [pwnL][refL]",
      "[ref\nC]: javascript:alert(3)\n\nPayload C: [pwnC][ref C]",
      "[ref\\]D]: javascript:alert(4)\n\nPayload D: [pwnD][ref\\]D]",
    ].join("\n\n");

    const exportDest = await mkdtemp(path.join(rootDir, "export-cm-"));
    const exported = await exportPinnedCards({
      boardId,
      boardFolder,
      boardsFolder,
      boardReport: boardBefore,
      appDataFolder: dataFolder,
      request: { destinationFolder: exportDest, title: "CommonMark Safety", initGit: false, synthesizeReport: true },
      synthesizeNarrative: async () => ({ ok: true, markdown: payloads }),
    });
    const reportMd = await readFile(exported.reportPath, "utf8");
    const renderedHtml = new CommonMarkHtmlRenderer().render(new CommonMarkParser().parse(reportMd));
    const narrativeHtml = renderedHtml.slice(renderedHtml.indexOf("<h2>Discussion</h2>"), renderedHtml.indexOf("<h2>Methods and reproducibility</h2>"));
    assert.ok(narrativeHtml.includes("Payload B"), narrativeHtml);
    assert.doesNotMatch(narrativeHtml, /<img\b|<script\b|<[^>]+onerror\s*=/i, `narrative HTML leaked active tag/handler: ${narrativeHtml}`);
    assert.doesNotMatch(renderedHtml, /<script\b|<[^>]+onerror\s*=/i, `rendered HTML leaked active script/handler: ${renderedHtml}`);
    assert.doesNotMatch(renderedHtml, /href=["']\s*javascript:/i, `rendered HTML leaked javascript: href: ${renderedHtml}`);

    // Hidden dot-prefixed source name (e.g. .git) must be refused by export even if present in sources/.
    await writeFile(path.join(boardFolder, SOURCES_FOLDER, ".git"), "gitdir: ../work/evil\n");
    const dotCardId = "dot-source-card";
    await writeFile(
      path.join(boardFolder, CARDS_FOLDER, `${dotCardId}.html`),
      `<!doctype html><html><head><meta name="card-width" content="1"><style>${CARD_STYLE}</style></head><body><div class="figure"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 180" width="300" height="180"><rect width="300" height="180" fill="#ffffff"/></svg></div><h1>Dot</h1><p>Test.</p></body></html>`,
    );
    await writeFile(
      path.join(boardFolder, CARDS_FOLDER, `${dotCardId}.json`),
      JSON.stringify({
        kind: "computed",
        code: "print(1)\n",
        inputFiles: [".git"],
        packageVersions: { python: "3.12.7" },
        agentProgram: "fake",
        model: "m",
        date: "2026-12-10",
        followUpQuestion: "Q?",
      }),
    );
    const badBoard: BoardReport = {
      ...boardBefore,
      cards: [{ ...boardBefore.cards[0]!, id: dotCardId, pinned: true }],
    };
    const dotDest = await mkdtemp(path.join(rootDir, "export-dot-"));
    await assert.rejects(
      exportPinnedCards({
        boardId,
        boardFolder,
        boardsFolder,
        boardReport: badBoard,
        appDataFolder: dataFolder,
        request: { destinationFolder: dotDest, title: "Dot Refusal", initGit: false },
      }),
      InvalidExportRequest,
    );
  });

  test("export-report synthesis instruction enforces scientific writing standards without personal paths or provider tool names", async () => {
    const personalOrProviderLeakPattern =
      /\/Users\/|\/home\/|\/homes\/|\/SCRATCH|http:\/\/proxy\.|\bssh\s+\S+|\bWebSearch\b|\bWebFetch\b|\bTodoWrite\b|\bNotebookEdit\b|\bapply_patch\b|\brun_command\b|\bmcp_|\bClaude Code\b|\bCodex\b|\bAntigravity\b|\bBash\b|\bGrep\b|\bGlob\b/;

    const directInstruction = createExportReportInstruction({
      reportTitle: "Growth Kinetics Summary",
      boardName: "Strain A Study",
      notes: "Focus on replicate consistency.",
      interestProfile: "Compare growth rates across strains.",
      pinnedCards: [
        {
          id: "computed-a",
          kind: "computed",
          title: "Computed growth rate A",
          summary: "Calculated from growth.csv.",
          lineOfOrigin: "Computed from growth.csv",
          figures: ["figures/computed-a.svg"],
          script: "scripts/computed-a.py",
          sources: ["sources/growth.csv"],
        },
      ],
      parts: [{ heading: "Summary" }, { heading: "Introduction", sources: ["sources/growth.csv"] }, { heading: "Discussion" }],
      isCurrentDirectionLeftOut: false,
    });

    const boardFolder = path.join(boardsFolder, boardId);
    await setAcceptedMemory(boardFolder, "findings", "## Established\n- Strain A grows fastest. (cards: computed-a)\n");
    await pinCard(server, boardId, "computed-a");
    const boardBefore = (await (await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}`)).json()) as BoardReport;

    let capturedInstruction = "";
    const synthesisDest = await mkdtemp(path.join(rootDir, "export-sci-"));
    await exportPinnedCards({
      boardId,
      boardFolder,
      boardsFolder,
      boardReport: boardBefore,
      appDataFolder: dataFolder,
      request: { destinationFolder: synthesisDest, title: "Scientific Export", initGit: false, synthesizeReport: true },
      synthesizeNarrative: async (instruction) => {
        capturedInstruction = instruction;
        return { ok: true, markdown: "## Executive Summary\n\nGrounded summary citing `computed-a`.\n" };
      },
    });

    for (const instruction of [directInstruction, capturedInstruction]) {
      assert.match(instruction, /# Scientific writing standards/);
      assert.match(instruction, /Direct prose:/i);
      assert.match(instruction, /Consistent terminology:/i);
      assert.match(instruction, /Verified citations only:/i);
      assert.match(instruction, /Explicit uncertainty and limitations:/i);
      assert.match(instruction, /Grounded numbers and claims only:/i);
      assert.match(instruction, /never fabricate references/i);
      assert.match(instruction, /never invent numbers/i);
      assert.doesNotMatch(instruction, personalOrProviderLeakPattern);
    }
    assert.match(capturedInstruction, /The findings are decided: write them up, do not decide what was found\./);
    assert.match(capturedInstruction, /"heading": "Introduction",\s*"sources": \[\s*"sources\/growth\.csv"\s*\]/);
    assert.match(capturedInstruction, /for a paper, its title, first author and year, and nothing else; for a data file, what its rows and columns are, in at most 25 words\. Leave out what the file does not give, and never write that something is missing\./);
    assert.match(capturedInstruction, /shows only the path when a line has more than 40 words after it\./);
    assert.match(capturedInstruction, /in 2 to 4 sentences, each of at most 30 words\./);
    assert.match(capturedInstruction, /State no limitation beyond those that the pinned cards and the findings in `parts` hold\./);
    assert.match(capturedInstruction, /"heading": "Result 1",\s*"finding": "Strain A grows fastest\.",\s*"cards": \[\s*"computed-a"\s*\]/);
    assert.match(capturedInstruction, /"figureNumber": 1/);
  });

  test("the report writer is given the cards and the interest profile that the export copied, also when the board changes before its folder is filled", async () => {
    const boardFolder = path.join(boardsFolder, boardId);
    const profileAtExport = "## Goal\n- [stated] Goal at export.\n";
    await setAcceptedMemory(boardFolder, "interest-profile", profileAtExport);
    await pinCard(server, boardId, "computed-a");
    const cardFiles = ["computed-a.html", "computed-a.json"].map((name) => path.join(boardFolder, CARDS_FOLDER, name));
    const cardsAtExport = await Promise.all(cardFiles.map((file) => readFile(file, "utf8")));

    // The writer's model list is read after the export copied the cards and before the writer's folder is filled.
    const listModels = fakeAgent.listModels.bind(fakeAgent);
    fakeAgent.listModels = async () => {
      await Promise.all(cardFiles.map((file, index) => writeFile(file, cardsAtExport[index]!.replace("Growth", "Changed growth"))));
      await setAcceptedMemory(boardFolder, "interest-profile", "## Goal\n- [stated] Changed goal.\n");
      return listModels();
    };
    let writerFiles: string[] | undefined;
    fakeAgent.synthesizeExportReport = async (req) => {
      writerFiles = await Promise.all(
        [...["computed-a.html", "computed-a.json"].map((name) => path.join(CARDS_FOLDER, name)), INTEREST_PROFILE_FILE].map((name) => readFile(path.join(req.boardFolder, name), "utf8")),
      );
      return "## Summary\n\nSummary.\n";
    };
    const synthRes = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationFolder: exportDest, title: "Copies for the writer", initGit: false, synthesizeReport: true }),
    });
    assert.equal(synthRes.status, 201);
    assert.notDeepEqual(await Promise.all(cardFiles.map((file) => readFile(file, "utf8"))), cardsAtExport, "the card changed on the board");
    assert.deepEqual(writerFiles, [...cardsAtExport, profileAtExport]);
  });

  test("board reads, exports without synthesis, and synthesis workspaces use the authoritative accepted memory snapshot and ignore unaccepted drafts on disk", async () => {
    const boardFolder = path.join(boardsFolder, boardId);
    const acceptedFindings = "## Established\n- Accepted finding from computed-a. (cards: computed-a)\n";
    const acceptedProfile = "## Goal\n- [stated] Accepted goal.\n";
    await setAcceptedMemory(boardFolder, "findings", acceptedFindings);
    await setAcceptedMemory(boardFolder, "interest-profile", acceptedProfile);
    await pinCard(server, boardId, "computed-a");

    // Simulate an unaccepted draft written to the editable board files (e.g. mid-rebuild or after an interrupted run).
    await writeFile(
      path.join(boardFolder, FINDINGS_FILE),
      "## Established\n- Unaccepted draft claim. (cards: computed-a)\n",
    );
    await writeFile(
      path.join(boardFolder, INTEREST_PROFILE_FILE),
      "## Goal\n- Unaccepted draft goal.\n",
    );

    // 1. Board report must expose only the authoritative accepted memory snapshot.
    const boardRes = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}`);
    assert.equal(boardRes.status, 200);
    const report = (await boardRes.json()) as BoardReport;
    assert.equal(report.findings, acceptedFindings);
    assert.equal(report.interestProfile, acceptedProfile);

    // 2. Export without synthesis must publish only the accepted findings and interest profile.
    const plainRes = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationFolder: exportDest, title: "Accepted Only Plain", initGit: false, synthesizeReport: false }),
    });
    assert.equal(plainRes.status, 201);
    const plainReport = await readFile(((await plainRes.json()) as ExportPinnedResponse).reportPath, "utf8");
    assert.match(plainReport, /Accepted finding from computed-a\./);
    assert.match(plainReport, /Accepted goal\./);
    assert.doesNotMatch(plainReport, /Unaccepted draft/);

    // 3. Export with synthesis must copy only the accepted interest profile into the synthesis workspace and plan from accepted findings.
    let synthesisWorkspaceProfile: string | undefined;
    const origStartRun = fakeAgent.startRun.bind(fakeAgent);
    fakeAgent.startRun = (req, progress) => {
      if (req.instruction.includes("synthesizing a concise scientific narrative report")) {
        return {
          done: (async () => {
            synthesisWorkspaceProfile = await readFile(path.join(req.boardFolder, INTEREST_PROFILE_FILE), "utf8");
            await writeFile(
              path.join(req.boardFolder, WORK_FOLDER, EXPORT_REPORT_FILE),
              "## Summary\n\nAccepted summary.\n\n## Result 1\n\nAccepted result.\n\n## Discussion\n\nAccepted discussion.\n",
            );
          })(),
          stop: async () => {},
        };
      }
      return origStartRun(req, progress);
    };
    const synthRes = await apiFetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationFolder: exportDest, title: "Accepted Only Synth", initGit: false, synthesizeReport: true }),
    });
    assert.equal(synthRes.status, 201);
    const synthReport = await readFile(((await synthRes.json()) as ExportPinnedResponse).reportPath, "utf8");
    assert.equal(synthesisWorkspaceProfile, acceptedProfile);
    assert.match(synthReport, /Accepted finding from computed-a\./);
    assert.doesNotMatch(synthReport, /Unaccepted draft/);
  });
});
