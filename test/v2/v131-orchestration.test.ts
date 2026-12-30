// Comprehensive tests for Deep Dive v1.3.1 T5:
// - Placeholder-free scientific briefing & compact run summary
// - Blank question -> overview + suggestedQuestions -> question/select
// - Direct results, pinned protection, automatic deterministic robustness & per-run Undo
// - All new v1.3.1 HTTP routes (/pin, /dismiss, /question/select, /search, DELETE /sources,
//   PATCH /search-settings, /sources/read-new, unified /ask routing)
// - Papers-only Full Auto loop, relevance-first ranking, session-scoped policy,
//   optional web search -> Data loop transition, and Undo deleting fetched files.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AgentProgram, AgentRun, RunRequest } from "../../src/agent-programs/agent-program.ts";
import { findSystemCommand } from "../../src/server/platform.ts";
import { pinUvDownload } from "../../src/server/python-environment.ts";
import { startServer, type RunningServer } from "../../src/server/server.ts";
import { V2AgentRunner } from "../../src/v2/agent-runner.ts";
import type {
  V2ProjectStateResponse,
  V2UndoFullAutoResponse,
} from "../../src/v2/api-types.ts";
import { classifyCompetingOutcome, V2AutopilotController } from "../../src/v2/autopilot.ts";
import { buildPersistedBriefing, formatCompactRunSummary } from "../../src/v2/briefing.ts";
import { evaluateProject } from "../../src/v2/evaluator.ts";
import { resolveRequirementsLockPath } from "../../src/v2/python-env.ts";
import { isSourceBlocked, readSearchState, setAllowWebSearch } from "../../src/v2/search-log.ts";
import { detectAskWebSearchIntent } from "../../src/v2/server-routes.ts";
import { getLatestUndoableSnapshot, undoFullAutoSnapshot } from "../../src/v2/snapshot.ts";
import { createProjectFolder, readProject, writeProject } from "../../src/v2/store.ts";
import { computeBriefingDiff, proposeChange } from "../../src/v2/tracked-changes.ts";
import type { Check, Claim, DraftProject, FetchedSourceRecord } from "../../src/v2/types.ts";

const STAND_IN_UV_FOLDER = fileURLToPath(new URL("../stand-in-uv", import.meta.url));

const MULTI_SITE_CSV = [
  "sample_id,site,condition,value",
  "S1,SiteA,vehicle,10.0",
  "S2,SiteA,vehicle,10.2",
  "S3,SiteA,treated,18.0",
  "S4,SiteA,treated,18.4",
  "S5,SiteB,vehicle,9.8",
  "S6,SiteB,vehicle,10.1",
  "S7,SiteB,treated,17.9",
  "S8,SiteB,treated,18.2",
  "S9,SiteC,vehicle,10.3",
  "S10,SiteC,vehicle,9.9",
  "S11,SiteC,treated,18.1",
  "S12,SiteC,treated,18.5",
  "",
].join("\n");

const MULTI_SITE_TSV = MULTI_SITE_CSV.replace(/,/g, "\t");

const PRIMARY_SVG_SCRIPT = `import argparse
import csv
import json
from pathlib import Path

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--params", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    params = json.loads(Path(args.params).read_text(encoding="utf-8"))
    csv_rel = params.get("input_csv", "assay.csv")
    csv_path = Path("sources") / csv_rel
    delimiter = "\\t" if csv_rel.lower().endswith(".tsv") else ","
    vals = {"vehicle": [], "treated": []}
    with csv_path.open("r", encoding="utf-8", newline="") as handle:
        for row in csv.DictReader(handle, delimiter=delimiter):
            vals[row["condition"]].append(float(row["value"]))
    diff = (sum(vals["treated"]) / len(vals["treated"])) - (sum(vals["vehicle"]) / len(vals["vehicle"]))
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "figure.svg").write_text(
        '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="60"><rect width="160" height="60" fill="#fff"/></svg>\\n',
        encoding="utf-8",
    )
    payload = {
        "verdict": "supports" if diff > 3.0 else "contradicts",
        "summary": f"Treated exceeds vehicle by {diff:.2f} units.",
        "metrics": {"mean_diff": round(diff, 4)},
        "intervals": {"mean_diff": {"low": round(diff - 0.4, 4), "high": round(diff + 0.4, 4)}},
        "figurePath": "figure.svg",
    }
    (out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")

if __name__ == "__main__":
    main()
`;

function buildMinimalValidPdf(pagesText: readonly string[]): Buffer {
  const objects: string[] = [];
  const pageObjNumbers: number[] = [];
  const baseObj = 4;
  for (let i = 0; i < pagesText.length; i += 1) {
    pageObjNumbers.push(baseObj + i * 2);
  }
  objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjNumbers.map((n) => `${n} 0 R`).join(" ")}] /Count ${pagesText.length} >>\nendobj\n`,
  );
  objects.push("3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n");

  for (let i = 0; i < pagesText.length; i += 1) {
    const pageNum = baseObj + i * 2;
    const contentNum = pageNum + 1;
    const escaped = pagesText[i]!.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
    const stream = `BT\n/F1 12 Tf\n72 720 Td\n(${escaped}) Tj\nET\n`;
    objects.push(
      `${pageNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentNum} 0 R >>\nendobj\n`,
    );
    objects.push(
      `${contentNum} 0 obj\n<< /Length ${Buffer.byteLength(stream, "utf8")} >>\nstream\n${stream}endstream\nendobj\n`,
    );
  }

  const header = "%PDF-1.4\n";
  const parts: string[] = [header];
  const offsets: number[] = [0];
  let bytePos = Buffer.byteLength(header, "utf8");
  for (const obj of objects) {
    offsets.push(bytePos);
    parts.push(obj);
    bytePos += Buffer.byteLength(obj, "utf8");
  }
  const xrefStart = bytePos;
  parts.push(`xref\n0 ${objects.length + 1}\n`);
  parts.push("0000000000 65535 f \n");
  for (let i = 1; i < offsets.length; i += 1) {
    parts.push(`${String(offsets[i]!).padStart(10, "0")} 00000 n \n`);
  }
  parts.push(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`);
  return Buffer.from(parts.join(""), "utf8");
}

function extractStagingDir(request: RunRequest): string {
  const staging = request.extraWritableFolders?.[0];
  assert.ok(staging, "Expected extraWritableFolders[0] staging dir");
  return staging;
}

function createScriptedAgent(
  name: string,
  model: string,
  handler: (request: RunRequest, onProgress: (msg: string) => void) => Promise<void>,
): AgentProgram {
  return {
    name,
    defaultChoice: { model },
    async listModels() {
      return [{ name: model, displayName: model, efforts: [] }];
    },
    startRun(request: RunRequest, onProgress: (msg: string) => void): AgentRun {
      const done = handler(request, onProgress);
      return {
        done,
        async stop() {
          await done.catch(() => {});
        },
      };
    },
  };
}

async function seedReadyV2PythonEnvForTest(dataFolder: string): Promise<void> {
  const lockPath = await resolveRequirementsLockPath();
  assert.ok(lockPath, "Expected requirements.lock.txt to resolve");
  const lockContent = await readFile(lockPath, "utf8");
  const envLockHash = createHash("sha256").update(lockContent, "utf8").digest("hex").slice(0, 16);
  const realPython = findSystemCommand("python3", []);
  assert.ok(realPython, "Expected python3 on PATH for v2 tests");

  const pythonsDir = path.join(dataFolder, "python");
  const baseBinDir = path.join(pythonsDir, "cpython-3.12.99", "bin");
  const envDir = path.join(pythonsDir, `v2-env-${envLockHash}`);
  const envBinDir = path.join(envDir, "bin");
  const mplCacheDir = path.join(envDir, "mpl-cache");

  await Promise.all([
    mkdir(baseBinDir, { recursive: true }),
    mkdir(envBinDir, { recursive: true }),
    mkdir(mplCacheDir, { recursive: true }),
  ]);

  const basePythonStub = path.join(baseBinDir, "python3.12");
  await writeFile(basePythonStub, `#!/bin/sh\nexec "${realPython}" "$@"\n`, "utf8");
  await chmod(basePythonStub, 0o755);

  const envPythonLink = path.join(envBinDir, "python");
  await rm(envPythonLink, { force: true });
  await symlink(realPython, envPythonLink);
  await writeFile(
    path.join(envDir, ".ready"),
    `${JSON.stringify({ envLockHash, seededForTest: true }, null, 2)}\n`,
    "utf8",
  );
}

async function waitForIdleProject(
  server: RunningServer,
  projectId: string,
  maxPolls = 150,
): Promise<V2ProjectStateResponse> {
  for (let i = 0; i < maxPolls; i += 1) {
    const res = await fetch(`${server.url}api/v2/projects/${encodeURIComponent(projectId)}`, {
      headers: server.authHeaders,
    });
    assert.equal(res.status, 200);
    const state = (await res.json()) as V2ProjectStateResponse;
    if (state.activeRuns.length === 0 && !state.autopilot.isRunning) {
      return state;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for project "${projectId}" to become idle`);
}

test("briefing.ts scrubs all {{...}} placeholders, produces scientific oneSentenceAnswer, and formats compact run summaries", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v131-briefing-"));
  const projectDir = path.join(root, "proj");
  try {
    await createProjectFolder(projectDir, {
      id: "proj-brief-v131",
      title: "Placeholder Scrub Study",
      question: "Does Compound X raise the assay readout?",
      scopeNotes: "",
    });
    const now = "2026-12-19T00:00:00.000Z";
    const emptyUnit = {
      unitKind: "global" as const,
      unitIds: ["S1"],
      inputHashes: ["h-assay"],
      derivedFromHashes: [],
      cohortIds: [],
      rowFingerprintCounts: {},
    };
    const fakeLastRun = {
      command: "python3",
      args: ["script.py"],
      pythonVersion: "Python 3.12.0",
      scriptHash: "s1",
      paramsHash: "p1",
      inputHashes: { "assay.csv": "h-assay" },
      inputFileKinds: { "assay.csv": "tabular" as const },
      resultHash: "r1",
      exitCode: 0,
      durationMs: 10,
      ranAt: now,
    };
    const chkOk: Check = {
      id: "chk-ok",
      kind: "data",
      title: "Primary readout {{chk-ok:mean_diff:.1f}}",
      role: "primary",
      verdict: "supports",
      summary: "Mean diff is {{chk-ok:mean_diff:.1f}} (missing: {{chk-missing:foo}}).",
      dataUnit: emptyUnit,
      declaredInputs: ["assay.csv"],
      result: {
        verdict: "supports",
        summary: "Mean diff is {{chk-ok:mean_diff:.1f}}.",
        metrics: { mean_diff: 8.15 },
      },
      lastRun: fakeLastRun,
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    const chkFail: Check = {
      id: "chk-fail",
      kind: "data",
      title: "Failed script",
      role: "primary",
      verdict: "failed",
      summary: "Script crashed with KeyError.",
      dataUnit: emptyUnit,
      declaredInputs: [],
      authoredBy: { actor: "agent" },
      createdAt: now,
    };

    const base = await readProject(projectDir);
    const beforeEval = evaluateProject(base);

    // 1. answerSummary preferred and scrubbed of both valid and unresolved placeholders.
    let projectWithAnswer: DraftProject = {
      ...base,
      answerSummary: "Compound X increases the readout by {{chk-ok:mean_diff:.1f}} units (unverified: {{chk-missing:x}}).",
      checks: { "chk-ok": chkOk },
      claims: [
        {
          id: "claim-1",
          text: "Readout rose by {{chk-ok:mean_diff:.1f}} units.",
          evidence: [{ checkId: "chk-ok", role: "primary" }],
          authoredBy: { actor: "agent" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    };
    projectWithAnswer = proposeChange(
      projectWithAnswer,
      {
        id: "chg-1",
        kind: "reword-claim",
        claimId: "claim-1",
        proposedText: "Revised readout {{chk-ok:mean_diff:.1f}} and {{chk-none:bar}}.",
        reason: "Updated using {{chk-ok:mean_diff:.1f}} and {{chk-none:bar}}.",
      },
      "agent",
      now,
    );

    const afterEval = evaluateProject(projectWithAnswer);
    const diff = computeBriefingDiff(beforeEval, afterEval, { elapsedMs: 240_000, stopReason: "completed" });
    const briefing = buildPersistedBriefing(beforeEval, afterEval, diff, {
      mode: "full-auto",
      elapsedMs: 240_000,
      stopReason: "completed",
      runLabel: "Run {{chk-missing:y}}",
    });

    assert.ok(briefing.oneSentenceAnswer.includes("8.2"));
    assert.ok(briefing.oneSentenceAnswer.includes("[value unavailable]"));
    const allTexts = [
      briefing.oneSentenceAnswer,
      briefing.runLogSummary,
      ...briefing.whatHeld.map((h) => h.summary),
      ...briefing.whatRuledOut.flatMap((r) => [r.summary, r.reason]),
      ...briefing.whatCannotBeDecided.flatMap((u) => [u.summary, ...(u.needsData ? [u.needsData] : [])]),
      ...briefing.decisionsForUser.flatMap((d) => [d.summary, d.reason]),
    ];
    for (const txt of allTexts) {
      assert.equal(txt.includes("{{"), false, `Found raw placeholder in briefing text: ${txt}`);
      assert.doesNotMatch(txt, /proposals ready for your review/i);
    }

    const compactFullAuto = formatCompactRunSummary(projectWithAnswer, afterEval, diff, {
      mode: "full-auto",
      elapsedMs: 240_000,
    });
    assert.match(compactFullAuto, /Full Auto 4 min: 1 supported/);
    assert.equal(compactFullAuto.includes("{{"), false);

    // 2. Blank question with suggestedQuestions -> scientific prompt summary.
    const blankProject: DraftProject = {
      ...base,
      question: "",
      suggestedQuestions: ["Q1?", "Q2?", "Q3?"],
      claims: [],
      checks: {},
    };
    const blankEval = evaluateProject(blankProject);
    const blankBriefing = buildPersistedBriefing(
      blankEval,
      blankEval,
      computeBriefingDiff(blankEval, blankEval),
      { mode: "single-run" },
    );
    assert.equal(blankBriefing.oneSentenceAnswer, "3 suggested questions ready to explore.");

    // 3. Failed check with 0 claims -> reports failure cleanly (never "proposals ready for review").
    const failedProject: DraftProject = {
      ...base,
      checks: { "chk-fail": chkFail },
      claims: [],
    };
    const failedEval = evaluateProject(failedProject);
    const failedDiff = computeBriefingDiff(beforeEval, failedEval);
    const failedBriefing = buildPersistedBriefing(beforeEval, failedEval, failedDiff, { mode: "single-run" });
    assert.match(failedBriefing.oneSentenceAnswer, /1 analysis failed/i);

    // 4. Pending decisions only (0 claims, 0 failed checks) -> never "proposals ready for your review".
    const pendingOnly = proposeChange(
      base,
      {
        id: "chg-pending-only",
        kind: "add-claim",
        claimId: "claim-new-p",
        proposedText: "Pending finding.",
        reason: "Needs decision.",
      },
      "agent",
      now,
    );
    const pendingEval = evaluateProject(pendingOnly);
    const pendingBriefing = buildPersistedBriefing(
      beforeEval,
      pendingEval,
      computeBriefingDiff(beforeEval, pendingEval),
      { mode: "single-run" },
    );
    assert.doesNotMatch(pendingBriefing.oneSentenceAnswer, /Analysis finished with \d+ proposals? ready for your review/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("HTTP routes: blank question -> overview/suggestions -> question/select -> direct results + auto deterministic robustness -> pin/dismiss/search-settings/read-new/ask/delete-source/undo", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v131-routes-"));
  const boardsFolder = path.join(root, "boards");
  const dataFolder = path.join(root, "data");
  const rendererFolder = path.join(root, "renderer");
  const externalSources = path.join(root, "external");
  let server: RunningServer | undefined;

  try {
    await Promise.all([
      mkdir(boardsFolder),
      mkdir(dataFolder),
      mkdir(rendererFolder),
      mkdir(externalSources),
    ]);
    await seedReadyV2PythonEnvForTest(dataFolder);
    await writeFile(
      path.join(rendererFolder, "index.html"),
      '<!doctype html><html data-theme="{{theme}}"><head></head><body>ok</body></html>\n',
      "utf8",
    );
    const csvPath = path.join(externalSources, "assay.csv");
    const tsvPath = path.join(externalSources, "extra.tsv");
    await writeFile(csvPath, MULTI_SITE_CSV, "utf8");
    await writeFile(tsvPath, MULTI_SITE_TSV, "utf8");

    const seenRuns: Array<{ kind: string; webAccess: boolean | undefined; instruction: string }> = [];

    const mockClaude = createScriptedAgent("Claude", "claude-sonnet-4-6", async (request) => {
      const stagingDir = extractStagingDir(request);
      const scriptsDir = path.join(stagingDir, "scripts");
      await mkdir(scriptsDir, { recursive: true });
      seenRuns.push({
        kind: request.webAccess ? "search-turn-a" : "local",
        webAccess: request.webAccess,
        instruction: request.instruction,
      });

      // Turn A of web search (webAccess: true): return empty fetch list cleanly so search completes offline.
      if (request.webAccess === true) {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({ fetch: [], note: "No external files needed in mock" }),
          "utf8",
        );
        return;
      }

      // Blank-question intake -> returns overviewSummary + 3 suggestedQuestions (0 claims).
      if (request.instruction.includes("whose question has not been chosen yet")) {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            overviewSummary: "Dataset assay.csv compares treated and vehicle samples across 3 sites.",
            suggestedQuestions: [
              "Does treatment raise value across all three sites?",
              "Is the effect consistent across SiteA, SiteB, and SiteC?",
              "Could site composition confound the observed difference?",
            ],
            checks: [],
            changes: [],
          }),
          "utf8",
        );
        return;
      }

      // Focused intake after selecting question -> creates primary check with design + valid claim + broken-ref claim.
      if (request.instruction.includes("initial scientific intake")) {
        await writeFile(path.join(scriptsDir, "chk-main.py"), PRIMARY_SVG_SCRIPT, "utf8");
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            answerSummary: "Treatment increases value by {{chk-main:mean_diff:.1f}} units across all sites.",
            checks: [
              {
                id: "chk-main",
                kind: "data",
                title: "Primary treated vs vehicle assay",
                role: "primary",
                declaredInputs: ["assay.csv"],
                unitColumn: "sample_id",
                unitKind: "global",
                scriptFile: "scripts/chk-main.py",
                params: { input_csv: "assay.csv" },
                design: {
                  input_csv: "assay.csv",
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
              },
            ],
            changes: [
              {
                kind: "add-claim",
                claimId: "claim-main",
                proposedText: "Treatment raises assay value by {{chk-main:mean_diff:.1f}} units.",
                proposedEvidence: [{ checkId: "chk-main", role: "primary" }],
                proposedRelevanceRole: "direct",
                reason: "Direct comparison on assay.csv.",
              },
              {
                kind: "add-claim",
                claimId: "claim-broken",
                proposedText: "Broken metric claim {{chk-main:nonexistent_metric:.1f}}.",
                proposedEvidence: [{ checkId: "chk-main", role: "primary" }],
                reason: "Should be auto-rejected because placeholder is unresolved.",
              },
            ],
          }),
          "utf8",
        );
        return;
      }

      // Read-new-sources run -> rewords pinned claim-main (must stay pending!) and adds a new claim from extra.tsv.
      if (request.instruction.includes("extra.tsv")) {
        await writeFile(path.join(scriptsDir, "chk-tsv.py"), PRIMARY_SVG_SCRIPT, "utf8");
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-tsv",
                kind: "data",
                title: "TSV replication check",
                role: "primary",
                declaredInputs: ["extra.tsv"],
                unitColumn: "sample_id",
                unitKind: "global",
                scriptFile: "scripts/chk-tsv.py",
                params: { input_csv: "extra.tsv" },
              },
            ],
            changes: [
              {
                kind: "reword-claim",
                claimId: "claim-main",
                proposedText: "Agent attempted reword of pinned claim.",
                reason: "Must stay pending because claim-main is pinned.",
              },
              {
                kind: "add-claim",
                claimId: "claim-tsv",
                proposedText: "Extra TSV confirms +{{chk-tsv:mean_diff:.1f}} units.",
                proposedEvidence: [{ checkId: "chk-tsv", role: "primary" }],
                reason: "New TSV finding lands directly.",
              },
            ],
          }),
          "utf8",
        );
        return;
      }

      await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify({ checks: [], changes: [] }), "utf8");
    });

    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder,
      agentPrograms: [mockClaude],
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    const api = async <T>(urlPath: string, method = "GET", body?: unknown): Promise<{ status: number; body: T }> => {
      const res = await fetch(`${server!.url}${urlPath.replace(/^\//, "")}`, {
        method,
        headers: {
          ...server!.authHeaders,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const json = (await res.json()) as T;
      return { status: res.status, body: json };
    };

    // 1. Create project with BLANK question (bypassing direction grill to test direct blank-question intake + /question/select).
    const created = await api<V2ProjectStateResponse>("/api/v2/projects", "POST", {
      title: "Assay Study",
      question: "",
      sourcePaths: [csvPath],
      startIntake: true,
      skipDirectionGrill: true,
    });
    assert.equal(created.status, 201, `Create failed: ${JSON.stringify(created.body)}`);
    const projectId = created.body.evaluated.project.id;
    assert.equal(created.body.evaluated.project.question, "", "Blank question must remain empty string");
    assert.equal(created.body.allowWebSearch, false);

    // Wait for blank-question intake to populate overviewSummary + suggestedQuestions.
    const afterBlankIntake = await waitForIdleProject(server, projectId);
    assert.ok(afterBlankIntake.overviewSummary?.includes("assay.csv"));
    assert.equal(afterBlankIntake.suggestedQuestions?.length, 3);
    assert.equal(afterBlankIntake.evaluated.claims.length, 0);

    // 2. POST /question/select -> updates question, clears suggestedQuestions, runs focused intake.
    const selected = await api<V2ProjectStateResponse>(
      `/api/v2/projects/${projectId}/question/select`,
      "POST",
      {
        question: "Does treatment raise value across all three sites?",
        startRun: true,
      },
    );
    assert.equal(selected.status, 202);
    assert.equal(selected.body.evaluated.project.question, "Does treatment raise value across all three sites?");
    assert.equal(selected.body.suggestedQuestions, undefined);

    const afterFocused = await waitForIdleProject(server, projectId);

    // Direct results: claim-main landed directly as unreviewed; claim-broken auto-rejected!
    const claimMain = afterFocused.evaluated.claims.find((c) => c.claim.id === "claim-main");
    assert.ok(claimMain, "Validated finding must land directly on project.claims");
    assert.equal(claimMain.claim.reviewState, "unreviewed");
    assert.equal(
      afterFocused.evaluated.claims.some((c) => c.claim.id === "claim-broken"),
      false,
      "Claim with broken {{...}} ref must be auto-rejected",
    );
    assert.equal(afterFocused.evaluated.pendingChanges.length, 0);

    // Automatic deterministic robustness: deterministic Break-It checks already attached to claim-main!
    const autoBreakIts = Object.keys(afterFocused.evaluated.project.checks).filter((id) =>
      id.startsWith("breakit-"),
    );
    assert.ok(
      autoBreakIts.length >= 4,
      `Expected automatic deterministic robustness checks on CSV finding, found ${autoBreakIts.length}`,
    );

    // Per-run Undo is available after the focused intake run!
    assert.equal(afterFocused.undoAvailable, true);
    assert.ok(afterFocused.lastRunSummary && afterFocused.lastRunSummary.length > 0);
    assert.ok(afterFocused.answerSummary?.includes("Treatment increases value"));

    // 3. PATCH /search-settings toggles allowWebSearch WITHOUT invalidating Undo!
    const toggledOn = await api<V2ProjectStateResponse>(
      `/api/v2/projects/${projectId}/search-settings`,
      "PATCH",
      { allowWebSearch: true },
    );
    assert.equal(toggledOn.status, 200);
    assert.equal(toggledOn.body.allowWebSearch, true);
    assert.equal(
      toggledOn.body.undoAvailable,
      true,
      "Toggling allowWebSearch must not touch project.json or invalidate Undo",
    );

    // 4. POST /pin pins claim-main so future agent rewords stay pending for inline Keep mine / Use this!
    const pinned = await api<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/pin`, "POST", {
      claimId: "claim-main",
      pinned: true,
    });
    assert.equal(pinned.status, 200);
    assert.equal(
      pinned.body.evaluated.claims.find((c) => c.claim.id === "claim-main")?.claim.reviewState,
      undefined,
      "Pinned claim has reviewState === undefined",
    );

    // 5. POST /sources adds extra.tsv and returns { ...state, addedFiles } with kind === "tsv"!
    const addedTsv = await api<V2ProjectStateResponse & { addedFiles: string[] }>(
      `/api/v2/projects/${projectId}/sources`,
      "POST",
      { sourcePaths: [tsvPath] },
    );
    assert.equal(addedTsv.status, 200);
    assert.deepEqual(addedTsv.body.addedFiles, ["extra.tsv"]);
    assert.equal(addedTsv.body.sources.find((s) => s.name === "extra.tsv")?.kind, "tsv");

    // 6. POST /sources/read-new -> reword on pinned claim-main stays pending; new claim-tsv lands directly!
    const readNew = await api<{ runId: string; state: V2ProjectStateResponse }>(
      `/api/v2/projects/${projectId}/sources/read-new`,
      "POST",
      { sourceNames: ["extra.tsv"] },
    );
    assert.equal(readNew.status, 202);
    assert.ok(readNew.body.runId.length > 0);
    const afterReadNew = await waitForIdleProject(server, projectId);
    assert.ok(
      afterReadNew.evaluated.claims.some((c) => c.claim.id === "claim-tsv"),
      "New finding from read-new-sources must land directly",
    );
    assert.ok(
      afterReadNew.evaluated.pendingChanges.some(
        (chg) => chg.kind === "reword-claim" && chg.claimId === "claim-main",
      ),
      "Reword of pinned claim-main must stay pending for inline Keep mine / Use this",
    );
    assert.equal(afterReadNew.undoAvailable, true);

    // Undo last run (read-new-sources) restores state before read-new-sources!
    const undoneReadNew = await api<V2UndoFullAutoResponse>(
      `/api/v2/projects/${projectId}/undo-full-auto`,
      "POST",
      {},
    );
    assert.equal(undoneReadNew.status, 200);
    assert.equal(undoneReadNew.body.restoredChecksRemoved.includes("chk-tsv"), true);
    assert.equal(
      undoneReadNew.body.state.evaluated.claims.some((c) => c.claim.id === "claim-tsv"),
      false,
    );

    // 7. POST /claims/:claimId/dismiss retires claim and adds Focus chip when reason is provided!
    const unpinned = await api<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/pin`, "POST", {
      claimId: "claim-main",
      pinned: false,
    });
    assert.equal(
      unpinned.body.evaluated.claims.find((c) => c.claim.id === "claim-main")?.claim.reviewState,
      "unreviewed",
    );

    const dismissed = await api<V2ProjectStateResponse>(
      `/api/v2/projects/${projectId}/claims/claim-main/dismiss`,
      "POST",
      { reason: "Ignore batch-A artifact" },
    );
    assert.equal(dismissed.status, 200);
    const retiredMain = dismissed.body.evaluated.claims.find((c) => c.claim.id === "claim-main");
    assert.ok(retiredMain?.claim.retiredAt !== undefined);
    assert.equal(retiredMain?.claim.retiredReason, "Ignore batch-A artifact");
    assert.ok(dismissed.body.guidance?.some((g) => g.text === "Ignore batch-A artifact"));

    // 8. POST /ask with saveAsFocus: true saves Focus chip without launching a run!
    const runsBeforeFocus = seenRuns.length;
    const savedFocus = await api<{ runId: null; state: V2ProjectStateResponse }>(
      `/api/v2/projects/${projectId}/ask`,
      "POST",
      { prompt: "Always stratify by site", saveAsFocus: true },
    );
    assert.equal(savedFocus.status, 201);
    assert.equal(savedFocus.body.runId, null);
    assert.ok(savedFocus.body.state.guidance?.some((g) => g.text === "Always stratify by site"));
    assert.equal(seenRuns.length, runsBeforeFocus, "saveAsFocus must not launch an agent run");

    // 9. POST /ask with hypothesis intent ("I think ...") uses hypothesis prompt!
    const hypAsk = await api<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/ask`, "POST", {
      prompt: "I think SiteC drives the whole signal",
    });
    assert.equal(hypAsk.status, 202);
    await waitForIdleProject(server, projectId);
    assert.ok(
      seenRuns.some((r) => /hypothesis/i.test(r.instruction) && r.instruction.includes("SiteC drives the whole signal")),
      "Expected 'I think ...' prompt to route through hypothesis prompt",
    );

    // 10. POST /ask with explicit web-search intent routes directly to startSearchRun (webAccess: true)!
    const searchAsk = await api<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/ask`, "POST", {
      prompt: "Find public datasets for treated vs vehicle assay",
    });
    assert.equal(searchAsk.status, 202);
    const afterSearchAsk = await waitForIdleProject(server, projectId);
    assert.ok(
      seenRuns.some((r) => r.webAccess === true),
      "Expected 'Find public datasets...' ask prompt to route to startSearchRun (webAccess: true)",
    );
    assert.ok((afterSearchAsk.recentSearchAttempts?.length ?? 0) >= 1);

    // 11. POST /search route launches search run and returns { runId, state }!
    const explicitSearch = await api<{ runId: string; state: V2ProjectStateResponse }>(
      `/api/v2/projects/${projectId}/search`,
      "POST",
      { query: "replicated multi-site assay", kind: "papers" },
    );
    assert.equal(explicitSearch.status, 202);
    assert.ok(explicitSearch.body.runId.startsWith("search-"));
    await waitForIdleProject(server, projectId);

    // 12. DELETE /sources removes fetched file, blocks URL/DOI, marks checks stale, and retires sole-source claims!
    const projectDir = path.join(boardsFolder, projectId);
    await mkdir(path.join(projectDir, "sources", "fetched"), { recursive: true });
    const fetchedRel = "fetched/online-paper.pdf";
    const pdfBytes = buildMinimalValidPdf(["Online paper finding on receptor X."]);
    await writeFile(path.join(projectDir, "sources", fetchedRel), pdfBytes);
    const pdfHash = createHash("sha256").update(pdfBytes).digest("hex");

    const now = new Date().toISOString();
    const fetchedRec: FetchedSourceRecord = {
      relPath: fetchedRel,
      title: "Online Receptor X Paper",
      requestedUrl: "https://example.org/receptor-x.pdf",
      finalUrl: "https://cdn.example.org/receptor-x.pdf",
      host: "cdn.example.org",
      retrievedAt: now,
      sha256: pdfHash,
      sizeBytes: pdfBytes.byteLength,
      kind: "paper",
      doi: "10.1234/receptor.x",
      reason: "Test fetched paper",
    };
    const projNow = await readProject(projectDir);
    const fetchedCheck: Check = {
      id: "chk-fetched-paper",
      kind: "passage",
      title: "Passage from fetched paper",
      role: "primary",
      verdict: "supports",
      summary: "Paper reports receptor X activation.",
      origin: "fetched",
      dataUnit: {
        unitIds: [],
        inputHashes: [pdfHash],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: {},
      },
      declaredInputs: [fetchedRel],
      passage: {
        sourceFile: fetchedRel,
        sourceHash: pdfHash,
        page: 1,
        quote: "Online paper finding on receptor X.",
      },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    const soleSourceClaim: Claim = {
      id: "claim-sole-fetched",
      text: "Receptor X is activated according to online paper.",
      evidence: [{ checkId: "chk-fetched-paper", role: "primary" }],
      reviewState: "unreviewed",
      authoredBy: { actor: "agent" },
      createdAt: now,
      updatedAt: now,
    };
    await writeProject(projectDir, {
      ...projNow,
      fetchedSources: [fetchedRec],
      checks: { ...projNow.checks, [fetchedCheck.id]: fetchedCheck },
      claims: [...projNow.claims, soleSourceClaim],
      updatedAt: now,
    });

    const deletedSource = await api<V2ProjectStateResponse>(
      `/api/v2/projects/${projectId}/sources`,
      "DELETE",
      { sourceName: fetchedRel },
    );
    assert.equal(deletedSource.status, 200);
    assert.equal(
      await stat(path.join(projectDir, "sources", fetchedRel)).then(
        () => true,
        () => false,
      ),
      false,
      "Fetched file must be deleted from disk",
    );
    assert.equal(deletedSource.body.evaluated.project.fetchedSources?.length ?? 0, 0);
    assert.equal(deletedSource.body.evaluated.project.checks["chk-fetched-paper"]?.verdict, "stale");
    const retiredFetchedClaim = deletedSource.body.evaluated.claims.find(
      (c) => c.claim.id === "claim-sole-fetched",
    );
    assert.ok(retiredFetchedClaim?.claim.retiredAt !== undefined);
    assert.equal(retiredFetchedClaim?.claim.retiredReason, `Source removed: ${fetchedRel}`);
    assert.equal(retiredFetchedClaim?.claim.retiredKind, "source-removed");

    const searchStateAfterDelete = await readSearchState(projectDir);
    assert.equal(
      isSourceBlocked(searchStateAfterDelete, { url: "https://example.org/receptor-x.pdf" }),
      true,
      "Removed fetched source requestedUrl must be blocked",
    );
    assert.equal(
      isSourceBlocked(searchStateAfterDelete, { url: "https://cdn.example.org/receptor-x.pdf" }),
      true,
      "Removed fetched source finalUrl must be blocked",
    );
    assert.equal(
      isSourceBlocked(searchStateAfterDelete, { doi: "10.1234/receptor.x" }),
      true,
      "Removed fetched source DOI must be blocked",
    );
  } finally {
    await server?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Full Auto defaults to full-auto, ranks claims by relevanceRole, ignores pre-existing pending changes, runs Papers-Only loop -> web search -> Data loop transition, and Undo removes fetched files", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v131-fullauto-"));
  const projectDir = path.join(root, "proj");
  const cacheDir = path.join(root, "cache");
  try {
    // Part A: Relevance-first ranking & pre-existing pending changes NOT auto-accepted!
    const relProjectDir = path.join(root, "proj-rel");
    await createProjectFolder(relProjectDir, {
      id: "proj-rel",
      title: "Relevance Ranking Test",
      question: "Does treatment raise value?",
      scopeNotes: "",
    });
    await writeFile(path.join(relProjectDir, "sources", "assay.csv"), MULTI_SITE_CSV, "utf8");
    const now = "2026-12-19T00:00:00.000Z";
    const csvHash = createHash("sha256").update(MULTI_SITE_CSV).digest("hex");
    const chkSupport: Check = {
      id: "chk-sup",
      kind: "passage",
      title: "Primary support",
      role: "primary",
      verdict: "supports",
      summary: "Supports effect.",
      dataUnit: {
        unitIds: ["S1"],
        inputHashes: [csvHash],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: {},
      },
      declaredInputs: ["assay.csv"],
      passage: {
        sourceFile: "assay.csv",
        sourceHash: csvHash,
        page: 1,
        quote: "S1,SiteA,vehicle,10.0",
      },
      authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
      createdAt: now,
    };
    const relBase = await readProject(relProjectDir);
    let relProj: DraftProject = {
      ...relBase,
      checks: { "chk-sup": chkSupport },
      claims: [
        // Background claim comes FIRST in array!
        {
          id: "claim-bg",
          text: "Background note.",
          evidence: [{ checkId: "chk-sup", role: "primary" }],
          relevanceRole: "background",
          reviewState: "unreviewed",
          authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
          createdAt: now,
          updatedAt: now,
        },
        // Direct claim comes SECOND in array -> MUST be picked first!
        {
          id: "claim-direct",
          text: "Direct answer to question.",
          evidence: [{ checkId: "chk-sup", role: "primary" }],
          relevanceRole: "direct",
          reviewState: "unreviewed",
          authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    };
    // Add a pre-existing pending change before Full Auto starts.
    relProj = proposeChange(
      relProj,
      {
        id: "chg-preexisting",
        kind: "add-claim",
        claimId: "claim-preexisting",
        proposedText: "Pre-existing pending claim.",
        reason: "Must NOT be auto-accepted by Full Auto session.",
      },
      "agent",
      now,
    );
    await writeProject(relProjectDir, relProj);

    const breakItTargets: string[] = [];
    const relAgent = createScriptedAgent("Claude", "claude-sonnet-4-6", async (req) => {
      const staging = extractStagingDir(req);
      if (req.instruction.includes("claim-direct")) breakItTargets.push("claim-direct");
      if (req.instruction.includes("claim-bg")) breakItTargets.push("claim-bg");
      await writeFile(path.join(staging, "proposal.json"), JSON.stringify({ checks: [], changes: [] }), "utf8");
    });

    const relRunner = new V2AgentRunner({
      agentPrograms: [relAgent],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
    });
    const relAutopilot = new V2AutopilotController({ agentRunner: relRunner });

    // Omit mode -> MUST default to "full-auto"!
    await relAutopilot.start("proj-rel", relProjectDir, {
      scope: "break-it",
      maxDurationMs: 20_000,
      maxRuns: 1,
      stopWhen: "budget",
    });
    const relStatus = await relAutopilot.waitForCompletion("proj-rel");
    assert.equal(relStatus.mode, "full-auto");
    assert.deepEqual(breakItTargets, ["claim-direct"], "Direct claim must be prioritized before background claim");

    const relAfter = await readProject(relProjectDir);
    assert.equal(
      relAfter.trackedChanges.find((c) => c.id === "chg-preexisting")?.status,
      "pending",
      "Pre-existing pending change must NOT be auto-accepted by Full Auto",
    );
    assert.equal(relAfter.claims.some((c) => c.id === "claim-preexisting"), false);

    // Part B: Papers-only Full Auto -> cross-paper comparison -> rivals (needsData) ->
    // web search downloads public CSV table -> transitions into Data loop (runs deterministic Break-It!) ->
    // Undo removes both checks AND fetched CSV file!
    await createProjectFolder(projectDir, {
      id: "proj-papers-fullauto",
      title: "Papers-Only Full Auto Study",
      question: "Does treatment raise assay values across independent cohorts?",
      scopeNotes: "",
    });
    await writeFile(
      path.join(projectDir, "sources", "paper-a.pdf"),
      buildMinimalValidPdf(["Paper A reports that treatment raises assay values by 8 units in cohort A."]),
    );
    await writeFile(
      path.join(projectDir, "sources", "paper-b.pdf"),
      buildMinimalValidPdf(["Paper B notes potential site confounding and calls for raw multi-site data."]),
    );
    await setAllowWebSearch(projectDir, true);

    const claimsBefore = await readFile(path.join(projectDir, "claims.json"), "utf8");
    const stepsExecuted: string[] = [];

    const papersAgent = createScriptedAgent("Claude", "claude-sonnet-4-6", async (req) => {
      const staging = extractStagingDir(req);
      const scriptsDir = path.join(staging, "scripts");
      await mkdir(scriptsDir, { recursive: true });

      // Search Turn A (webAccess: true): propose a public CSV table!
      if (req.webAccess === true) {
        stepsExecuted.push("search-turn-a");
        await writeFile(
          path.join(staging, "proposal.json"),
          JSON.stringify({
            fetch: [
              {
                id: "cand-csv-1",
                url: "https://data.example.org/public-assay.csv",
                kind: "table",
                title: "Public Multi-Site Assay Table",
                forClaimId: "hyp-needs-data",
                reason: "Directly tests treated vs vehicle across multiple sites.",
              },
            ],
          }),
          "utf8",
        );
        return;
      }

      // Search Turn B (local analysis of fetched CSV): runs primary data check with design -> promotes CSV!
      if (req.instruction.includes("public-assay.csv")) {
        stepsExecuted.push("search-turn-b");
        await writeFile(path.join(scriptsDir, "chk-fetched-csv.py"), PRIMARY_SVG_SCRIPT, "utf8");
        await writeFile(
          path.join(staging, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-fetched-csv",
                kind: "data",
                title: "Public multi-site table analysis",
                role: "primary",
                declaredInputs: ["fetched/public-assay.csv"],
                unitColumn: "sample_id",
                unitKind: "global",
                scriptFile: "scripts/chk-fetched-csv.py",
                params: { input_csv: "fetched/public-assay.csv" },
                design: {
                  input_csv: "fetched/public-assay.csv",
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
              },
            ],
            changes: [
              {
                kind: "add-claim",
                claimId: "claim-public-csv",
                proposedText: "Public multi-site data confirms +{{chk-fetched-csv:mean_diff:.1f}} increase.",
                proposedEvidence: [{ checkId: "chk-fetched-csv", role: "primary" }],
                proposedRelevanceRole: "direct",
                reason: "Validated directly on fetched public CSV.",
              },
            ],
          }),
          "utf8",
        );
        return;
      }

      // Papers-only intake
      if (req.instruction.includes("initial scientific intake")) {
        stepsExecuted.push("intake");
        await writeFile(
          path.join(staging, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-paper-a",
                kind: "passage",
                title: "Paper A main result",
                role: "primary",
                verdict: "supports",
                summary: "Paper A reports +8 unit increase.",
                passage: {
                  sourceFile: "paper-a.pdf",
                  page: 1,
                  quote: "Paper A reports that treatment raises assay values by 8 units in cohort A.",
                },
              },
            ],
            changes: [
              {
                kind: "add-claim",
                claimId: "claim-paper-finding",
                proposedText: "Treatment raises assay values in cohort A.",
                proposedEvidence: [{ checkId: "chk-paper-a", role: "primary" }],
                proposedRelevanceRole: "direct",
                reason: "Reported in Paper A.",
              },
            ],
          }),
          "utf8",
        );
        return;
      }

      // Cross-paper comparison
      if (req.instruction.includes("cross-paper") || req.instruction.includes("comparing") || req.instruction.includes("Compare")) {
        stepsExecuted.push("papers-comparison");
        await writeFile(
          path.join(staging, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-paper-b",
                kind: "passage",
                title: "Paper B site confounding caveat",
                role: "context",
                targetClaimIds: ["claim-paper-finding"],
                verdict: "inconclusive",
                summary: "Paper B warns of potential site confounding.",
                passage: {
                  sourceFile: "paper-b.pdf",
                  page: 1,
                  quote: "Paper B notes potential site confounding and calls for raw multi-site data.",
                },
              },
            ],
            changes: [],
          }),
          "utf8",
        );
        return;
      }

      // Rivals on papers-only finding -> emits needsData competing hypotheses
      if (req.instruction.includes("distinct competing causal hypotheses")) {
        stepsExecuted.push("rivals");
        await writeFile(
          path.join(staging, "proposal.json"),
          JSON.stringify({
            checks: [],
            changes: [
              {
                kind: "add-claim",
                claimId: "hyp-needs-data",
                proposedText: "Direct treatment effect holds across sites without confounding.",
                proposedCompetingGroupId: "grp-papers",
                proposedExplainsClaimId: "claim-paper-finding",
                proposedNeedsData: "Needs raw multi-site treated vs vehicle CSV data.",
                proposedRelevanceRole: "direct",
                reason: "Requires raw tabular data.",
              },
              {
                kind: "add-claim",
                claimId: "hyp-site-confound",
                proposedText: "Site confounding explains the reported Paper A difference.",
                proposedCompetingGroupId: "grp-papers",
                proposedExplainsClaimId: "claim-paper-finding",
                proposedNeedsData: "Needs site-stratified raw assay table.",
                proposedRelevanceRole: "alternative",
                reason: "Alternative explanation raised by Paper B.",
              },
            ],
          }),
          "utf8",
        );
        return;
      }

      stepsExecuted.push("other");
      await writeFile(path.join(staging, "proposal.json"), JSON.stringify({ checks: [], changes: [] }), "utf8");
    });

    const papersRunner = new V2AgentRunner({
      agentPrograms: [papersAgent],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
      requireFigure: false,
    });
    const papersAutopilot = new V2AutopilotController({
      agentRunner: papersRunner,
      searchRunDefaults: {
        downloadTableFn: async (url) => ({
          ok: true,
          finalUrl: url,
          fileName: "public-assay.csv",
          format: "csv",
          bytes: Buffer.from(MULTI_SITE_CSV, "utf8"),
        }),
      },
    });

    await papersAutopilot.start("proj-papers-fullauto", projectDir, {
      scope: "all",
      maxDurationMs: 60_000,
      maxRuns: 15,
      stopWhen: "separated",
    });
    const finalStatus = await papersAutopilot.waitForCompletion("proj-papers-fullauto");
    assert.equal(finalStatus.isRunning, false);

    // Verify full papers-only -> web search -> data loop sequence!
    assert.deepEqual(
      stepsExecuted.slice(0, 5),
      ["intake", "papers-comparison", "rivals", "search-turn-a", "search-turn-b"],
      `Unexpected step order: ${JSON.stringify(stepsExecuted)}`,
    );

    const afterProject = await readProject(projectDir);
    // Fetched CSV was promoted AND triggered automatic Data-loop deterministic Break-It checks!
    assert.ok(
      afterProject.fetchedSources?.some((r) => r.relPath === "fetched/public-assay.csv"),
      "Expected fetched/public-assay.csv to be promoted into project.fetchedSources",
    );
    const detChecksOnFetched = Object.keys(afterProject.checks).filter((id) => id.startsWith("breakit-"));
    assert.ok(
      detChecksOnFetched.length >= 4,
      `Expected Data loop to run deterministic Break-It checks on fetched CSV (found ${detChecksOnFetched.length})`,
    );

    // Undo deletes BOTH session-created checks AND session-fetched files under sources/fetched/!
    const snap = await getLatestUndoableSnapshot(projectDir);
    assert.ok(snap !== undefined, "Expected undoable Full Auto snapshot");
    const undone = await undoFullAutoSnapshot(projectDir, snap.snapshotId);
    assert.ok(undone.restoredChecksRemoved.includes("chk-fetched-csv"));
    assert.deepEqual(undone.restoredFetchedFilesRemoved, ["fetched/public-assay.csv"]);
    assert.equal(await readFile(path.join(projectDir, "claims.json"), "utf8"), claimsBefore);
    assert.equal(
      await stat(path.join(projectDir, "sources", "fetched", "public-assay.csv")).then(
        () => true,
        () => false,
      ),
      false,
      "Undo must remove fetched CSV from sources/fetched/",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Papers-only Full Auto with allowWebSearch=false never searches online and stops cleanly with papers-synthesized or data-insufficient", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v131-papers-off-"));
  const projectDir = path.join(root, "proj");
  const cacheDir = path.join(root, "cache");
  try {
    await createProjectFolder(projectDir, {
      id: "proj-papers-off",
      title: "Papers-Only Web Off",
      question: "Do Papers A and B agree?",
      scopeNotes: "",
    });
    await writeFile(
      path.join(projectDir, "sources", "paper-a.pdf"),
      buildMinimalValidPdf(["Paper A finds positive effect in mice."]),
    );
    await writeFile(
      path.join(projectDir, "sources", "paper-b.pdf"),
      buildMinimalValidPdf(["Paper B confirms positive effect in rats."]),
    );

    let sawWebAccess = false;
    let sawComparison = false;
    const agent = createScriptedAgent("Claude", "claude-sonnet-4-6", async (req) => {
      if (req.webAccess === true) sawWebAccess = true;
      const staging = extractStagingDir(req);
      if (req.instruction.includes("initial scientific intake")) {
        await writeFile(
          path.join(staging, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-pa",
                kind: "passage",
                title: "Paper A quote",
                role: "primary",
                verdict: "supports",
                summary: "Paper A shows positive effect.",
                passage: {
                  sourceFile: "paper-a.pdf",
                  page: 1,
                  quote: "Paper A finds positive effect in mice.",
                },
              },
            ],
            changes: [
              {
                kind: "add-claim",
                claimId: "claim-pa",
                proposedText: "Positive effect reported in mice.",
                proposedEvidence: [{ checkId: "chk-pa", role: "primary" }],
                reason: "Paper A primary finding.",
              },
            ],
          }),
          "utf8",
        );
        return;
      }
      if (req.instruction.includes("cross-paper") || req.instruction.includes("Compare") || req.instruction.includes("comparing")) {
        sawComparison = true;
      }
      await writeFile(path.join(staging, "proposal.json"), JSON.stringify({ checks: [], changes: [] }), "utf8");
    });

    const runner = new V2AgentRunner({
      agentPrograms: [agent],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
    });
    const autopilot = new V2AutopilotController({ agentRunner: runner });

    await autopilot.start("proj-papers-off", projectDir, {
      scope: "all",
      maxDurationMs: 30_000,
      maxRuns: 8,
      stopWhen: "separated",
      allowWebSearch: false,
    });
    const status = await autopilot.waitForCompletion("proj-papers-off");
    assert.equal(sawWebAccess, false, "Web search must never launch when allowWebSearch is false");
    assert.equal(sawComparison, true, "Cross-paper comparison must run when >= 2 PDFs exist");
    assert.equal(status.stopReason, "papers-synthesized");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("F3 regressions: strict detectAskWebSearchIntent, briefing grammar & {{ scrubbing, answerSummary invalidation, and rejectedPolicyIds persistence", async () => {
  // 1. Strict affirmative web-search intent detection (Astra M5 + Fable m2 / Minor 5)
  assert.deepEqual(detectAskWebSearchIntent("Do not search the web"), { isSearch: false });
  assert.deepEqual(detectAskWebSearchIntent("Do not search the web; analyze my CSV"), { isSearch: false });
  assert.deepEqual(detectAskWebSearchIntent("Find papers on AGO2. Do not use the web."), { isSearch: false });
  assert.deepEqual(detectAskWebSearchIntent("Find papers on AGO2 without using the internet."), { isSearch: false });
  assert.deepEqual(detectAskWebSearchIntent("Find papers on AGO2; offline only"), { isSearch: false });
  assert.deepEqual(detectAskWebSearchIntent("Find papers on AGO2 (local only)"), { isSearch: false });
  assert.deepEqual(detectAskWebSearchIntent("Don't fetch online papers for this"), { isSearch: false });
  assert.deepEqual(detectAskWebSearchIntent("Please do not find public datasets"), { isSearch: false });
  assert.deepEqual(detectAskWebSearchIntent("Do not look up published papers"), { isSearch: false });
  assert.deepEqual(detectAskWebSearchIntent("Check without searching online"), { isSearch: false });
  assert.deepEqual(detectAskWebSearchIntent("Find data in my attached TSV"), { isSearch: false });
  assert.deepEqual(detectAskWebSearchIntent("Find data points in my CSV"), { isSearch: false });
  assert.deepEqual(detectAskWebSearchIntent("Find tables in the PDF"), { isSearch: false });
  assert.deepEqual(detectAskWebSearchIntent("Find published papers in the PDF"), { isSearch: false });
  assert.deepEqual(detectAskWebSearchIntent("Search these papers for p-values"), { isSearch: false });

  assert.deepEqual(detectAskWebSearchIntent("Find papers on AGO2 CLASH bias"), {
    isSearch: true,
    kind: "papers",
  });
  assert.deepEqual(detectAskWebSearchIntent("Search PubMed for miRNA target prediction"), {
    isSearch: true,
    kind: "papers",
  });
  assert.deepEqual(detectAskWebSearchIntent("Search PubMed for AGO2 CLASH papers"), {
    isSearch: true,
    kind: "papers",
  });
  assert.deepEqual(detectAskWebSearchIntent("Search bioRxiv for AGO2 CLASH"), {
    isSearch: true,
    kind: "papers",
  });
  assert.deepEqual(detectAskWebSearchIntent("Look up published papers on AGO2 CLASH"), {
    isSearch: true,
    kind: "papers",
  });
  assert.deepEqual(detectAskWebSearchIntent("Find papers online on CRISPR off-targets"), {
    isSearch: true,
    kind: "papers",
  });
  assert.deepEqual(detectAskWebSearchIntent("Find public datasets for Hejret2023"), {
    isSearch: true,
    kind: "data",
  });
  assert.deepEqual(detectAskWebSearchIntent("Find public datasets for treated vs vehicle assay"), {
    isSearch: true,
    kind: "data",
  });
  assert.deepEqual(detectAskWebSearchIntent("Fetch dataset from GEO for coral bleaching"), {
    isSearch: true,
    kind: "data",
  });
  assert.deepEqual(detectAskWebSearchIntent("Search online for independent replication studies"), {
    isSearch: true,
    kind: "any",
  });

  // 2. Briefing singular/plural ("1 needs data" vs "2 need data") + check.result.needsData + unclosed {{ scrubbing
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v131-f3-"));
  const boardsFolder = path.join(root, "boards");
  const dataFolder = path.join(root, "data");
  const rendererFolder = path.join(root, "renderer");
  const externalSources = path.join(root, "external");
  let server: RunningServer | undefined;

  try {
    const briefDir = path.join(root, "brief-proj");
    await createProjectFolder(briefDir, {
      id: "proj-f3-brief",
      title: "Grammar & Scrubbing Study",
      question: "Does treatment work?",
      scopeNotes: "",
    });
    const now = "2026-12-19T00:00:00.000Z";
    const baseProj = await readProject(briefDir);
    const baseEval = evaluateProject(baseProj);

    const checkWithNeeds: Check = {
      id: "chk-needs",
      kind: "data",
      title: "Check needing data {{unclosed_ref",
      role: "primary",
      verdict: "inconclusive",
      summary: "Needs additional cohort {{chk-missing:x}}.",
      dataUnit: {
        unitIds: [],
        inputHashes: ["h-needs"],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: {},
      },
      declaredInputs: ["cohort.csv"],
      result: {
        verdict: "inconclusive",
        summary: "Insufficient sample size.",
        metrics: {},
        needsData: "Requires replication table {{chk-missing:n",
      },
      lastRun: {
        command: "python3",
        args: ["script.py"],
        pythonVersion: "Python 3.12.0",
        scriptHash: "s-needs",
        paramsHash: "p-needs",
        inputHashes: { "cohort.csv": "h-needs" },
        inputFileKinds: { "cohort.csv": "tabular" },
        resultHash: "r-needs",
        exitCode: 0,
        durationMs: 10,
        ranAt: now,
      },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };

    const oneNeedsProj: DraftProject = {
      ...baseProj,
      checks: { "chk-needs": checkWithNeeds },
      claims: [
        {
          id: "claim-n1",
          text: "Mechanism A holds once replication cohort is collected.",
          needsData: "Requires replication table {{chk-missing:n",
          evidence: [{ checkId: "chk-needs", role: "context" }],
          authoredBy: { actor: "agent" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    };
    const oneNeedsEval = evaluateProject(oneNeedsProj);
    const oneNeedsDiff = computeBriefingDiff(baseEval, oneNeedsEval, { elapsedMs: 60_000 });
    const oneNeedsSummary = formatCompactRunSummary(oneNeedsProj, oneNeedsEval, oneNeedsDiff, {
      mode: "full-auto",
      elapsedMs: 60_000,
    });
    assert.match(oneNeedsSummary, /1 needs data/, `Expected singular '1 needs data', got: ${oneNeedsSummary}`);
    assert.equal(oneNeedsSummary.includes("{{"), false);

    const oneNeedsBriefing = buildPersistedBriefing(baseEval, oneNeedsEval, oneNeedsDiff, {
      mode: "full-auto",
      elapsedMs: 60_000,
    });
    for (const txt of [
      oneNeedsBriefing.oneSentenceAnswer,
      oneNeedsBriefing.runLogSummary,
      ...oneNeedsBriefing.whatCannotBeDecided.flatMap((u) => [u.summary, ...(u.needsData ? [u.needsData] : [])]),
    ]) {
      assert.equal(txt.includes("{{"), false, `Found raw '{{' in briefing text: ${txt}`);
    }

    const twoNeedsProj: DraftProject = {
      ...oneNeedsProj,
      claims: [
        ...oneNeedsProj.claims,
        {
          id: "claim-n2",
          text: "Mechanism B holds.",
          evidence: [],
          needsData: "Requires metabolomics table.",
          authoredBy: { actor: "agent" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    };
    const twoNeedsEval = evaluateProject(twoNeedsProj);
    const twoNeedsSummary = formatCompactRunSummary(
      twoNeedsProj,
      twoNeedsEval,
      computeBriefingDiff(baseEval, twoNeedsEval, { elapsedMs: 60_000 }),
      { mode: "full-auto", elapsedMs: 60_000 },
    );
    assert.match(twoNeedsSummary, /2 need data/, `Expected plural '2 need data', got: ${twoNeedsSummary}`);

    // 3. HTTP route regressions:
    // - POST /ask keeps local prompts local (webAccess: false) and routes affirmative search to webAccess: true
    // - answerSummary invalidated on question change, dismiss, and DELETE /sources (preserved on title-only PATCH /meta)
    // - rejectedPolicyIds persisted by launchTrackedUserRun even when acceptedChangeIds & rejectedUnresolvedIds are empty
    await Promise.all([
      mkdir(boardsFolder),
      mkdir(dataFolder),
      mkdir(rendererFolder),
      mkdir(externalSources),
    ]);
    await seedReadyV2PythonEnvForTest(dataFolder);
    await writeFile(
      path.join(rendererFolder, "index.html"),
      '<!doctype html><html data-theme="{{theme}}"><head></head><body>ok</body></html>\n',
      "utf8",
    );
    const csvPath = path.join(externalSources, "assay.csv");
    await writeFile(csvPath, MULTI_SITE_CSV, "utf8");

    const observedWebFlags: Array<{ prompt: string; webAccess: boolean | undefined }> = [];
    const mockAgent = createScriptedAgent("Claude", "claude-sonnet-4-6", async (request) => {
      const stagingDir = extractStagingDir(request);
      observedWebFlags.push({ prompt: request.instruction, webAccess: request.webAccess });
      if (request.webAccess === true) {
        await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify({ fetch: [] }), "utf8");
        return;
      }
      if (request.instruction.includes("POLICY_REJECT_ONLY")) {
        // Propose ONLY a remove-evidence change on an unreviewed claim -> rejected into rejectedPolicyIds!
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [],
            changes: [
              {
                kind: "remove-evidence",
                claimId: "claim-unrev",
                targetCheckId: "chk-seed",
                reason: "Agent tries to drop evidence from unreviewed claim.",
              },
            ],
          }),
          "utf8",
        );
        return;
      }
      await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify({ checks: [], changes: [] }), "utf8");
    });

    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder,
      agentPrograms: [mockAgent],
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    const api = async <T>(urlPath: string, method = "GET", body?: unknown): Promise<{ status: number; body: T }> => {
      const res = await fetch(`${server!.url}${urlPath.replace(/^\//, "")}`, {
        method,
        headers: {
          ...server!.authHeaders,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: (await res.json()) as T };
    };

    const created = await api<V2ProjectStateResponse>("/api/v2/projects", "POST", {
      title: "F3 Routes Study",
      question: "Initial question?",
      sourcePaths: [csvPath],
      startIntake: false,
    });
    assert.equal(created.status, 201);
    const projectId = created.body.evaluated.project.id;
    const projectDir = path.join(boardsFolder, projectId);

    // Seed answerSummary, a check, and an unreviewed claim.
    const seededBase = await readProject(projectDir);
    const csvHash = createHash("sha256").update(MULTI_SITE_CSV).digest("hex");
    await writeProject(projectDir, {
      ...seededBase,
      answerSummary: "Initial answer summary.",
      checks: {
        "chk-seed": {
          id: "chk-seed",
          kind: "passage",
          title: "Seeded check",
          role: "primary",
          verdict: "supports",
          summary: "Supports claim.",
          dataUnit: {
            unitIds: ["S1"],
            inputHashes: [csvHash],
            derivedFromHashes: [],
            cohortIds: [],
            rowFingerprintCounts: {},
          },
          declaredInputs: ["assay.csv"],
          passage: {
            sourceFile: "assay.csv",
            sourceHash: csvHash,
            page: 1,
            quote: "S1,SiteA,vehicle,10.0",
          },
          authoredBy: { actor: "agent" },
          createdAt: now,
        },
      },
      claims: [
        {
          id: "claim-unrev",
          text: "Unreviewed seeded claim.",
          evidence: [{ checkId: "chk-seed", role: "primary" }],
          reviewState: "unreviewed",
          authoredBy: { actor: "agent" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    // POST /ask with negated & local prompts must stay local (webAccess: false), NOT search!
    for (const localPrompt of [
      "Do not search the web",
      "Find papers on AGO2. Do not use the web.",
      "Find papers on AGO2 without using the internet.",
      "Find data in my attached TSV",
      "Find tables in the PDF",
    ]) {
      observedWebFlags.length = 0;
      const res = await api<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/ask`, "POST", {
        prompt: localPrompt,
      });
      assert.equal(res.status, 202);
      await waitForIdleProject(server, projectId);
      assert.equal(
        observedWebFlags.some((r) => r.webAccess === true),
        false,
        `Prompt "${localPrompt}" must NOT trigger web search`,
      );
    }

    // POST /ask with affirmative PubMed search routes to webAccess: true when web search is enabled!
    const enableWeb = await api<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/search-settings`, "PATCH", {
      allowWebSearch: true,
    });
    assert.equal(enableWeb.status, 200);
    observedWebFlags.length = 0;
    const pubmedAsk = await api<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/ask`, "POST", {
      prompt: "Search PubMed for AGO2 CLASH papers",
    });
    assert.equal(pubmedAsk.status, 202);
    await waitForIdleProject(server, projectId);
    assert.equal(
      observedWebFlags.some((r) => r.webAccess === true),
      true,
      "Affirmative PubMed prompt must trigger web search",
    );
    const disableWeb = await api<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/search-settings`, "PATCH", {
      allowWebSearch: false,
    });
    assert.equal(disableWeb.status, 200);

    // Policy rejection persistence: remove-evidence on unreviewed claim must be persisted as rejected!
    const policyRun = await api<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/ask`, "POST", {
      prompt: "POLICY_REJECT_ONLY",
    });
    assert.equal(policyRun.status, 202);
    const afterPolicy = await waitForIdleProject(server, projectId);
    const policyChg = afterPolicy.evaluated.project.trackedChanges.find((c) => c.kind === "remove-evidence");
    assert.ok(policyChg, "Expected remove-evidence tracked change to exist");
    assert.equal(
      policyChg.status,
      "rejected",
      "launchTrackedUserRun must persist rejectedPolicyIds even when accepted/unresolved arrays are empty",
    );
    assert.equal(afterPolicy.evaluated.pendingChanges.length, 0);

    // Title-only PATCH /meta preserves answerSummary; question change clears answerSummary!
    const titlePatch = await api<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/meta`, "PATCH", {
      title: "Renamed Title Only",
    });
    assert.equal(titlePatch.status, 200);
    assert.equal(titlePatch.body.answerSummary, "Initial answer summary.");

    const questionPatch = await api<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/meta`, "PATCH", {
      question: "A completely different scientific question?",
    });
    assert.equal(questionPatch.status, 200);
    assert.equal(questionPatch.body.answerSummary, undefined, "Changing question via PATCH /meta must clear answerSummary");

    // Re-seed answerSummary -> POST /question/select (startRun: false) clears answerSummary!
    await writeProject(projectDir, { ...(await readProject(projectDir)), answerSummary: "Stale answer #2" });
    const qSelect = await api<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/question/select`, "POST", {
      question: "Selected question #3?",
      startRun: false,
    });
    assert.equal(qSelect.status, 200);
    assert.equal(qSelect.body.answerSummary, undefined, "POST /question/select must clear answerSummary");

    // Re-seed answerSummary -> POST /claims/:id/dismiss keeps answerSummary visibly marked out of date (answerStaleReason: "dismissed")!
    await writeProject(projectDir, { ...(await readProject(projectDir)), answerSummary: "Stale answer #3" });
    const dismissed = await api<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/claims/claim-unrev/dismiss`, "POST", {
      reason: "Out of scope",
    });
    assert.equal(dismissed.status, 200);
    assert.equal(dismissed.body.answerSummary, "Stale answer #3", "Dismissing a finding must preserve answerSummary");
    assert.equal(dismissed.body.questions?.[0]?.answerStaleReason, "dismissed");
    assert.ok(dismissed.body.staleQuestionAnswerIds?.includes("q-1"));

    // Re-seed answerSummary -> DELETE /sources keeps answerSummary marked stale (answerStaleReason: "source-removed") and removes file cleanly!
    const beforeSourceRemove = await readProject(projectDir);
    await writeProject(projectDir, {
      ...beforeSourceRemove,
      answerSummary: "Stale answer #4",
      questions: (beforeSourceRemove.questions ?? []).map((q, idx) =>
        idx === 0 ? { ...q, answerSummary: "Stale answer #4", answerStaleReason: undefined } : q,
      ),
    });
    const removed = await api<V2ProjectStateResponse>(`/api/v2/projects/${projectId}/sources`, "DELETE", {
      sourceName: "assay.csv",
    });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.answerSummary, "Stale answer #4", "Removing a source must preserve answerSummary while marking it stale");
    assert.equal(removed.body.questions?.[0]?.answerStaleReason, "source-removed");
    assert.ok(removed.body.staleQuestionAnswerIds?.includes("q-1"));
    assert.equal(
      await stat(path.join(projectDir, "sources", "assay.csv")).then(() => true, () => false),
      false,
    );
  } finally {
    await server?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("R3-B Astra M15: legacy Source removed retirements excluded from briefing whatRuledOut and competing none-survived", () => {
  const now = new Date().toISOString();
  const project: DraftProject = {
    schemaVersion: 1,
    id: "m15-orch",
    title: "Legacy Retirement Classification",
    question: "Which mechanism explains the signal?",
    scopeNotes: "",
    requireBreakItForReplication: false,
    checks: {
      "chk-sup": {
        id: "chk-sup",
        kind: "passage",
        title: "Supporting note",
        role: "primary",
        verdict: "supports",
        summary: "Observed in data.csv.",
        dataUnit: {
          unitIds: [],
          inputHashes: ["hash-a"],
          derivedFromHashes: [],
          cohortIds: [],
          rowFingerprintCounts: {},
        },
        declaredInputs: ["data.csv"],
        passage: { sourceFile: "data.csv", sourceHash: "hash-a", page: 1, quote: "Observed." },
        authoredBy: { actor: "agent" },
        createdAt: now,
      },
    },
    claims: [
      {
        id: "claim-r1",
        text: "Mechanism A explains the signal.",
        competingGroupId: "grp-m15",
        evidence: [{ checkId: "chk-sup", role: "primary" }],
        retiredAt: now,
        retiredReason: "Source removed: data.csv",
        authoredBy: { actor: "scientist" },
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "claim-r2",
        text: "Mechanism B explains the signal.",
        competingGroupId: "grp-m15",
        evidence: [{ checkId: "chk-sup", role: "primary" }],
        retiredAt: now,
        retiredReason: "Dismissed: superseded by new protocol",
        authoredBy: { actor: "scientist" },
        createdAt: now,
        updatedAt: now,
      },
    ],
    trackedChanges: [],
    createdAt: now,
    updatedAt: now,
  };

  const evaluated = evaluateProject(project);
  const briefing = buildPersistedBriefing(evaluated, evaluated, computeBriefingDiff(evaluated, evaluated), {
    mode: "single-run",
    stopReason: "completed",
  });
  assert.deepEqual(
    briefing.whatRuledOut,
    [],
    "Legacy 'Source removed: data.csv' and 'Dismissed: ...' retirements must not appear in whatRuledOut",
  );
  assert.equal(
    classifyCompetingOutcome(evaluated),
    "no-competing-groups",
    "Two administratively retired rivals must not trigger scientific 'none-survived'",
  );
});
