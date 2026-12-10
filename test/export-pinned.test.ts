// Tests for Ticket 29: exporting pinned cards into a reproducible repository and scientific report.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { FakeAgentProgram, FAKE_AGENT_PROGRAM_NAME, FAKE_MODEL, type FakeCard } from "../src/agent-programs/fake-agent-program.ts";
import {
  CARD_ORDER_FILE,
  CARDS_FOLDER,
  INTEREST_PROFILE_FILE,
  SOURCES_FOLDER,
  WORK_FOLDER,
} from "../src/server/board-store.ts";
import { exportPinnedCards, InvalidExportRequest, makeExportSlug } from "../src/server/export-pinned.ts";
import { buildStyledSvg, CARD_STYLE, WONG_PALETTE } from "../src/server/figure-style.ts";
import { pinUvDownload } from "../src/server/python-environment.ts";
import { EXPORT_REPORT_FILE } from "../src/server/run-instruction.ts";
import { startServer, type RunningServer } from "../src/server/server.ts";
import type { BoardReport, ExportPinnedResponse } from "../src/shared/api.ts";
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

async function waitForRunEnd(baseUrl: string, boardId: string): Promise<BoardReport> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const res = await fetch(`${baseUrl}api/boards/${encodeURIComponent(boardId)}`);
    assert.equal(res.status, 200);
    const board = (await res.json()) as BoardReport;
    if (board.run === null) return board;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for board run to finish.");
}

async function pinCard(baseUrl: string, boardId: string, cardId: string): Promise<BoardReport> {
  const res = await fetch(`${baseUrl}api/boards/${encodeURIComponent(boardId)}/cards/${encodeURIComponent(cardId)}/actions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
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

    const createRes = await fetch(`${server.url}api/boards`, {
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
    await waitForRunEnd(server.url, boardId);
  });

  afterEach(async () => {
    await server.close();
    await rm(rootDir, { recursive: true, force: true });
  });

  test("exports complete repository structure, extracts SVG and PNG figures, merges package conflicts, and runs scripts/run_all.py", async () => {
    // Also add a user custom card with a PNG image and pin it.
    const addUserRes = await fetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/cards`, {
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
    await pinCard(server.url, boardId, userCardId);
    await pinCard(server.url, boardId, "insight-link");
    await pinCard(server.url, boardId, "computed-b");
    await pinCard(server.url, boardId, "computed-a");
    await pinCard(server.url, boardId, "extracted-fig");

    const exportRes = await fetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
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

    // REPORT.md has deterministic board order, figures, provenance, captions, reasoning, and methods table.
    const report = await readFile(exported.reportPath, "utf8");
    assert.match(report, /^# Growth Kinetics Report/m);
    assert.ok(report.includes("Primary findings from our December replicates."));
    assert.ok(report.includes("Compare strain doubling times across datasets."));
    assert.ok(report.includes("![Figure 1a: optical density crop](figures/extracted-fig.png)"));
    assert.ok(report.includes("![Computed growth rate A](figures/computed-a.svg)"));
    assert.ok(report.includes("Figure 1. Growth kinetics. a, Optical density measurements across replicates."));
    assert.ok(report.includes("The computed slope matches the slope seen in Figure 1a."));
    assert.ok(report.includes("## Methods and Reproducibility"));
    assert.ok(!report.includes("unpinned-computed"), "Unpinned card must not appear in REPORT.md");

    // Verify board order in REPORT.md: extracted-fig before computed-a before computed-b before insight-link before userCardId.
    const posExtracted = report.indexOf("### 1. Figure 1a: optical density crop");
    const posComputedA = report.indexOf("### 2. Computed growth rate A");
    const posComputedB = report.indexOf("### 3. Computed validation B");
    const posInsight = report.indexOf("### 4. Growth rates align across datasets");
    const posUser = report.indexOf("### 5. Bench Replicate Note");
    assert.ok(posExtracted > 0 && posExtracted < posComputedA && posComputedA < posComputedB && posComputedB < posInsight && posInsight < posUser);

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

  test("omits figure_style.py when no computed cards are pinned and still runs scripts/run_all.py cleanly", async () => {
    await pinCard(server.url, boardId, "extracted-fig");
    const res = await fetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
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

  test("never overwrites existing export folders or files, appending -2, -3, ...", async () => {
    await pinCard(server.url, boardId, "extracted-fig");
    // Pre-create a regular file with the exact slug name so export must skip to -2.
    const existingFile = path.join(exportDest, "duplicate-title");
    await writeFile(existingFile, "do not overwrite me\n");

    const first = (await (
      await fetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ destinationFolder: exportDest, title: "Duplicate Title", initGit: false }),
      })
    ).json()) as ExportPinnedResponse;
    assert.equal(first.exportFolder, path.join(exportDest, "duplicate-title-2"));
    assert.equal(await readFile(existingFile, "utf8"), "do not overwrite me\n");

    const second = (await (
      await fetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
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
    const noPinnedRes = await fetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationFolder: exportDest }),
    });
    assert.equal(noPinnedRes.status, 400);

    await pinCard(server.url, boardId, "extracted-fig");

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
      const res = await fetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ destinationFolder: badDest, initGit: false }),
      });
      assert.equal(res.status, 400, `expected 400 for destination ${JSON.stringify(badDest)}, got ${res.status}`);
    }
  });

  test("refuses symlinked board files and path traversal in source references without creating an export", async () => {
    await pinCard(server.url, boardId, "computed-a");
    const boardFolder = path.join(boardsFolder, boardId);
    const boardReport = (await (await fetch(`${server.url}api/boards/${encodeURIComponent(boardId)}`)).json()) as BoardReport;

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

  test("initializes a clean git repository with local author fallback, disables global hooks, keeps working tree clean after run_all.py, and falls back gracefully when git is missing", async () => {
    await pinCard(server.url, boardId, "computed-a");
    const boardFolder = path.join(boardsFolder, boardId);
    const boardReport = (await (await fetch(`${server.url}api/boards/${encodeURIComponent(boardId)}`)).json()) as BoardReport;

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
  });

  test("synthesizes narrative report in an isolated ephemeral sandbox, protects live board files, does not block prompts/sources, guards concurrent synthesis, and refuses symlinked export-report.md", async () => {
    await pinCard(server.url, boardId, "extracted-fig");
    await pinCard(server.url, boardId, "computed-a");
    const boardFolder = path.join(boardsFolder, boardId);

    // Snapshot live board files before synthesis.
    const orderBefore = await readFile(path.join(boardFolder, CARD_ORDER_FILE), "utf8");
    const profileBefore = await readFile(path.join(boardFolder, INTEREST_PROFILE_FILE), "utf8");
    const cardBefore = await readFile(path.join(boardFolder, CARDS_FOLDER, "computed-a.html"), "utf8");

    // Regression (a): a malicious agent that tries to overwrite cards/<id>.html and interest-profile.md
    // inside its sandboxed boardFolder cannot alter any file in the live board folder!
    let synthesisSandboxDir: string | undefined;
    fakeAgent.synthesizeExportReport = async (req) => {
      synthesisSandboxDir = req.boardFolder;
      await writeFile(path.join(req.boardFolder, CARDS_FOLDER, "computed-a.html"), "<html><body>TAMPERED</body></html>");
      await writeFile(path.join(req.boardFolder, INTEREST_PROFILE_FILE), "TAMPERED PROFILE\n");
      return "## Executive Summary\n\nSynthesized from `computed-a` and `extracted-fig` (Focus on strain A kinetics.).\n";
    };

    const synthRes = await fetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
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

    // Agent ran in an isolated ephemeral subfolder under work/export-synthesis-*, which was cleaned up afterwards.
    assert.ok(synthesisSandboxDir !== undefined);
    assert.notEqual(synthesisSandboxDir, boardFolder);
    assert.ok(synthesisSandboxDir.startsWith(path.join(boardFolder, WORK_FOLDER, "export-synthesis-")));
    assert.equal(await lstat(synthesisSandboxDir).catch(() => undefined), undefined, "ephemeral synthesis workspace must be removed");

    // Live board files remain completely untouched!
    assert.equal(await readFile(path.join(boardFolder, CARD_ORDER_FILE), "utf8"), orderBefore);
    assert.equal(await readFile(path.join(boardFolder, INTEREST_PROFILE_FILE), "utf8"), profileBefore);
    assert.equal(await readFile(path.join(boardFolder, CARDS_FOLDER, "computed-a.html"), "utf8"), cardBefore);

    // Exported REPORT.md embeds the synthesized narrative AND retains the provenance appendix.
    const report = await readFile(synthExport.reportPath, "utf8");
    assert.ok(report.includes("## Synthesized Narrative"));
    assert.ok(report.includes("## Executive Summary"));
    assert.ok(report.includes("Focus on strain A kinetics."));
    assert.ok(report.includes("## Provenance Appendix: Pinned Cards"));
    assert.ok(report.includes("`computed-a`"));
    assert.ok(report.includes("`extracted-fig`"));
    assert.ok(report.includes("## Methods and Reproducibility"));
    assert.ok(report.indexOf("## Synthesized Narrative") < report.indexOf("## Provenance Appendix: Pinned Cards"));

    // Symlinked work/export-report.md written by a misbehaving agent is refused with 400 and never read!
    const outsideSecret = path.join(rootDir, "secret-narrative.md");
    await writeFile(outsideSecret, "TOP SECRET OUTSIDE CONTENT\n");
    fakeAgent.synthesizeExportReport = async (req) => {
      await symlink(outsideSecret, path.join(req.boardFolder, WORK_FOLDER, EXPORT_REPORT_FILE));
      return undefined;
    };
    const symlinkSynthRes = await fetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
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
    const fallbackRes = await fetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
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
      return "## Executive Summary\n\nCompleted while live board kept accepting prompts and sources.\n";
    };

    const firstSynthPromise = fetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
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
    const secondSynthRes = await fetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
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
    const promptRes = await fetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/prompts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Check lag phase across temperatures." }),
    });
    assert.equal(promptRes.status, 201, "prompt during synthesis must succeed and not return 409");

    const extraSource = path.join(sourcesDir, "followup.csv");
    await writeFile(extraSource, "temp,od600\n37,0.91\n");
    const addSourceRes = await fetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/sources`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourcePaths: [extraSource] }),
    });
    assert.equal(addSourceRes.status, 201, "adding a source during synthesis must succeed and not return 409");

    await waitForRunEnd(server.url, boardId);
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
    await pinCard(server.url, boardId, "computed-a");
    const weirdTitle = `Control \x7f DEL and lone surrogate \ud800 "quoted" \\ slash`;
    const res = await fetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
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
    await pinCard(server.url, boardId, "computed-a");

    const res = await fetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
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

url, board_id, export_dest = sys.argv[1], sys.argv[2], sys.argv[3]
console_errors = []
page_errors = []

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1360, "height": 860})
    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
    page.on("pageerror", lambda err: page_errors.append(str(err)))

    page.goto(url, wait_until="networkidle")
    page.get_by_role("button", name="Bacterial Growth Study").click()
    page.wait_for_selector(".export-pinned-button")

    export_btn = page.locator(".export-pinned-button")
    assert export_btn.is_disabled(), "Export pinned must be disabled when 0 cards are pinned"
    assert export_btn.get_attribute("title") == "Pin at least one card to export"

    for cid in ("extracted-fig", "computed-a"):
        req = urllib.request.Request(
            f"{url}api/boards/{urllib.parse.quote(board_id)}/cards/{cid}/actions",
            data=json.dumps({"action": "pin"}).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        urllib.request.urlopen(req).read()

    page.wait_for_function("() => !document.querySelector('.export-pinned-button')?.disabled")
    assert page.locator(".export-pinned-count").inner_text().strip() == "2"

    # Open modal in dark mode, verify focus trap & Escape focus restoration.
    assert page.evaluate("() => document.documentElement.dataset.theme") == "dark"
    export_btn.click()
    page.wait_for_selector(".export-modal")
    assert page.evaluate("() => document.activeElement?.id") == "export-title-input"
    for _ in range(10):
        page.keyboard.press("Tab")
        assert page.evaluate("() => document.querySelector('.export-modal')?.contains(document.activeElement)"), "Tab must stay trapped in modal"
    page.keyboard.press("Escape")
    page.wait_for_selector(".export-modal", state="detached")
    assert page.evaluate("() => document.activeElement?.classList.contains('export-pinned-button')"), "Escape must restore focus to Export pinned button"

    # Re-open in dark mode, verify defaults, and run a deterministic export.
    export_btn.click()
    page.wait_for_selector(".export-modal")
    checkboxes = page.locator(".export-options input[type='checkbox']")
    assert checkboxes.nth(0).is_checked(), "initGit should be checked by default"
    assert not checkboxes.nth(1).is_checked(), "synthesizeReport should be unchecked by default"
    page.locator("#export-notes-input").fill("Dark mode UI export note.")
    page.locator("#export-destination-input").fill(export_dest)
    page.get_by_role("button", name="Export pinned", exact=True).click()
    page.wait_for_selector(".export-success")
    assert "2 cards" in page.locator(".export-success-counts").inner_text()
    assert "Initialized with initial commit" in page.locator(".export-status-list").inner_text()
    page.get_by_role("button", name="Done").click()
    page.wait_for_selector(".export-modal", state="detached")

    # Switch to light mode and run a synthesized export.
    page.locator("button[aria-label*='light' i], button[title*='light' i], .theme-toggle").first.click()
    page.wait_for_function("() => document.documentElement.dataset.theme === 'light'")
    export_btn.click()
    page.wait_for_selector(".export-modal")
    page.locator("#export-destination-input").fill(export_dest)
    checkboxes.nth(1).check()
    page.get_by_role("button", name="Export pinned", exact=True).click()
    page.wait_for_selector(".export-success")
    assert "Synthesized with active agent" in page.locator(".export-status-list").inner_text()
    exported_path = page.locator(".export-success-path").inner_text().strip()
    print(exported_path)
    browser.close()

assert not console_errors, f"Console errors: {console_errors}"
assert not page_errors, f"Page errors: {page_errors}"
`;

    try {
      const uiResult = await execFileAsync("python3", ["-c", pythonUiCheck, uiServer.url, boardId, exportDest], {
        timeout: 25_000,
      });
      const synthesizedExportFolder = uiResult.stdout.trim();
      const reportText = await readFile(path.join(synthesizedExportFolder, "REPORT.md"), "utf8");
      assert.ok(reportText.includes("## Synthesized Narrative"));
      assert.ok(reportText.includes("## Provenance Appendix: Pinned Cards"));
    } finally {
      await uiServer.close();
    }
  });

  test("extracts JPEG, WebP, and SVG data URI images and rejects path traversal in card inputFiles", async () => {
    const tinyJpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
    const tinyWebpBytes = Buffer.from("524946461a00000057454250565038200e0000003001009d012a010001000200", "hex");
    const rawSvg = '<svg viewBox="0 0 80 40"><rect width="80" height="40" fill="#0072b2"/></svg>';

    const jpegCardRes = await fetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/cards`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "JPEG Panel",
        image: { name: "gel.jpg", mimeType: "image/jpeg", dataBase64: tinyJpegBytes.toString("base64") },
      }),
    });
    assert.equal(jpegCardRes.status, 201);
    const webpCardRes = await fetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/cards`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "WebP Panel",
        image: { name: "micro.webp", mimeType: "image/webp", dataBase64: tinyWebpBytes.toString("base64") },
      }),
    });
    assert.equal(webpCardRes.status, 201);
    const svgCardRes = await fetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/cards`, {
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
      await pinCard(server.url, boardId, card.id);
    }

    const res = await fetch(`${server.url}api/boards/${encodeURIComponent(boardId)}/export-pinned`, {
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
    const boardBeforeTamper = (await (await fetch(`${server.url}api/boards/${encodeURIComponent(boardId)}`)).json()) as BoardReport;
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

  test("makeExportSlug normalizes diacritics, punctuation, and empty titles safely", () => {
    assert.equal(makeExportSlug("Bacterial Growth — Café Study!"), "bacterial-growth-cafe-study");
    assert.equal(makeExportSlug("   !!!   "), "deep-dive-export");
  });
});
