import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { AgentProgram, AgentRun, RunRequest } from "../../src/agent-programs/agent-program.ts";
import {
  createAskPrompt,
  createBreakItPrompt,
  createHypothesisPrompt,
  createIntakePrompt,
  createPapersComparisonPrompt,
  createReadNewSourcesPrompt,
  createRivalsPrompt,
  createSearchAnalysisPrompt,
  createSearchDiscoveryPrompt,
  createWorkerTaskPrompt,
} from "../../src/v2/agent-prompts.ts";
import {
  includesWithNumericBoundaries,
  ingestAgentProposal,
  inspectSourcesQuick,
  normalizePassageText,
  normalizePassageWords,
  parsePdftotextTsvVariants,
  V2AgentRunner,
  verifyPassageAcrossExtractions,
  verifyPassageInText,
  type V2SearchSessionBudget,
} from "../../src/v2/agent-runner.ts";
import { evaluateProject } from "../../src/v2/evaluator.ts";
import { addBlockedSource, readSearchState, setAllowWebSearch } from "../../src/v2/search-log.ts";
import { createRunSnapshot, finalizeRunSnapshot, undoFullAutoSnapshot } from "../../src/v2/snapshot.ts";
import { createProjectFolder, readOnDiskCheckHashes, readProject, writeProject } from "../../src/v2/store.ts";
import type { Claim, FetchedSourceRecord } from "../../src/v2/types.ts";

const SAMPLE_TSV = [
  "sample_id\tsite\tcondition\tvalue",
  "S1\tSiteA\tvehicle\t10.0",
  "S2\tSiteA\ttreated\t18.5",
  "S3\tSiteB\tvehicle\t10.2",
  "S4\tSiteB\ttreated\t17.9",
  "",
].join("\n");

const TSV_CHECK_SCRIPT = `import argparse
import csv
import json
from pathlib import Path

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--params", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    params = json.loads(Path(args.params).read_text(encoding="utf-8"))
    tsv_path = Path("sources") / params["input_file"]
    vals = {"vehicle": [], "treated": []}
    with tsv_path.open("r", encoding="utf-8", newline="") as handle:
        for row in csv.DictReader(handle, delimiter="\\t"):
            vals[row["condition"]].append(float(row["value"]))

    diff = sum(vals["treated"]) / len(vals["treated"]) - sum(vals["vehicle"]) / len(vals["vehicle"])
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    payload = {
        "verdict": "supports" if diff > 2.0 else "contradicts",
        "summary": f"Mean treated-vehicle difference is {diff:.2f}.",
        "metrics": {"mean_diff": round(diff, 4)},
        "table": {
            "keyColumn": "group",
            "columns": ["group", "mean"],
            "rows": [
                {"group": "vehicle", "mean": round(sum(vals["vehicle"]) / len(vals["vehicle"]), 4)},
                {"group": "treated", "mean": round(sum(vals["treated"]) / len(vals["treated"]), 4)},
            ],
        },
    }
    (out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")

if __name__ == "__main__":
    main()
`;

const FAILING_CHECK_SCRIPT = `import sys
sys.stderr.write("intentional check failure\\n")
sys.exit(1)
`;

/**
 * Generates a minimal valid PDF 1.4 with WinAnsiEncoding Helvetica text streams parseable by
 * pdfinfo and pdftotext. Supports multi-line pages and raw byte escapes (e.g. \\255 for 0xAD soft hyphen).
 */
function buildPdfFromLines(pagesLines: readonly (readonly string[])[]): Buffer {
  const objects: string[] = [];
  const pageObjNumbers: number[] = [];
  const baseObj = 4;
  for (let i = 0; i < pagesLines.length; i += 1) {
    pageObjNumbers.push(baseObj + i * 2);
  }
  objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjNumbers.map((n) => `${n} 0 R`).join(" ")}] /Count ${pagesLines.length} >>\nendobj\n`,
  );
  objects.push("3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n");

  for (let i = 0; i < pagesLines.length; i += 1) {
    const pageNum = baseObj + i * 2;
    const contentNum = pageNum + 1;
    const lines = pagesLines[i]!;
    const cmds: string[] = ["BT", "/F1 12 Tf", "72 720 Td", "16 TL"];
    for (let j = 0; j < lines.length; j += 1) {
      const escaped = lines[j]!.replace(/\(/g, "\\(").replace(/\)/g, "\\)");
      cmds.push(j === 0 ? `(${escaped}) Tj` : `T* (${escaped}) Tj`);
    }
    cmds.push("ET\n");
    const stream = cmds.join("\n");
    objects.push(
      `${pageNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentNum} 0 R >>\nendobj\n`,
    );
    objects.push(
      `${contentNum} 0 obj\n<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}endstream\nendobj\n`,
    );
  }

  const header = "%PDF-1.4\n";
  const parts: string[] = [header];
  const offsets: number[] = [0];
  let bytePos = Buffer.byteLength(header, "latin1");
  for (const obj of objects) {
    offsets.push(bytePos);
    parts.push(obj);
    bytePos += Buffer.byteLength(obj, "latin1");
  }
  const xrefStart = bytePos;
  parts.push(`xref\n0 ${objects.length + 1}\n`);
  parts.push("0000000000 65535 f \n");
  for (let i = 1; i < offsets.length; i += 1) {
    parts.push(`${String(offsets[i]!).padStart(10, "0")} 00000 n \n`);
  }
  parts.push(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`);
  return Buffer.from(parts.join(""), "latin1");
}

function extractStagingDir(request: RunRequest): string {
  const staging = request.extraWritableFolders?.[0];
  assert.ok(staging, "Expected extraWritableFolders[0] to hold stagingDir");
  return staging;
}

function createFakeAgentProgram(
  name: string,
  model: string,
  handler: (request: RunRequest, callIndex: number) => Promise<void>,
): { program: AgentProgram; calls: RunRequest[] } {
  const calls: RunRequest[] = [];
  const program: AgentProgram = {
    name,
    defaultChoice: { model },
    async listModels() {
      return [{ name: model, displayName: model, efforts: ["none"] }];
    },
    startRun(request: RunRequest, reportProgress: (msg: string) => void): AgentRun {
      const callIndex = calls.length;
      calls.push(request);
      const done = (async () => {
        reportProgress("Running fake agent turn");
        await handler(request, callIndex);
      })();
      return {
        done,
        async stop() {
          await done.catch(() => {});
        },
      };
    },
  };
  return { program, calls };
}

async function createTempProject(options: {
  id?: string;
  question?: string;
  claims?: Claim[];
  fetchedSources?: FetchedSourceRecord[];
} = {}): Promise<{ rootDir: string; projectDir: string; cleanup: () => Promise<void> }> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "deep-dive-v131-t4-"));
  const projectDir = path.join(rootDir, "project");
  await mkdir(path.join(projectDir, "sources"), { recursive: true });
  await createProjectFolder(projectDir, {
    id: options.id ?? "proj-t4",
    title: "T4 Investigation Test",
    question: options.question ?? "Does compound X increase readout?",
    scopeNotes: "Focus on reproducible evidence.",
    claims: options.claims ?? [],
    ...(options.fetchedSources !== undefined ? { fetchedSources: options.fetchedSources } : {}),
  });
  return {
    rootDir,
    projectDir,
    cleanup: () => rm(rootDir, { recursive: true, force: true }),
  };
}

test("normalizePassageText rejoins soft-hyphen and ASCII-hyphen line wraps and normalizes Unicode minus", () => {
  assert.equal(
    normalizePassageText("The de\u00ad\nvelopment showed Pearson \u22120.02 across cohorts."),
    "the development showed pearson -0.02 across cohorts.",
  );
  assert.equal(
    normalizePassageText("Anti-\ninflammatory effect (p \u2013 0.04, diff \u22121.5)."),
    "antiinflammatory effect (p - 0.04, diff -1.5).",
  );
  assert.equal(
    normalizePassageText("Soft\u00adhyphen mid-word."),
    "softhyphen mid-word.",
  );
});

test("parsePdftotextTsvVariants glues touching superscript tokens (e.g. R2) while preserving word spaces and wrapped minus signs", () => {
  const sampleTsv = [
    "5\t7\t17\t0\t27\t0\t48.19\t502.92\t41.57\t9.00\t100\t(Spearman",
    "5\t7\t17\t0\t27\t1\t93.03\t502.92\t15.66\t9.00\t100\t0.19",
    "5\t7\t17\t0\t27\t2\t112.02\t502.92\t24.66\t9.00\t100\tVersus",
    "5\t7\t17\t0\t27\t3\t139.97\t502.92\t17.90\t9.00\t100\t0.15;",
    "5\t7\t17\t0\t27\t4\t161.12\t502.92\t5.00\t9.00\t100\tR",
    "5\t7\t17\t0\t27\t5\t166.11\t501.14\t3.35\t6.00\t100\t2",
    "5\t7\t17\t0\t27\t6\t172.86\t502.92\t15.66\t9.00\t100\t0.07",
    "5\t7\t17\t0\t27\t7\t191.85\t502.92\t24.66\t9.00\t100\tVersus",
    "5\t7\t17\t0\t27\t8\t219.80\t502.92\t20.63\t9.00\t100\t0.04).",
    "4\t7\t17\t0\t28\t0\t48.19\t514.65\t243.75\t9.00\t-1\t###LINE###",
    "5\t7\t17\t0\t28\t0\t48.19\t514.65\t20.00\t9.00\t100\tdelta",
    "5\t7\t17\t0\t28\t1\t71.50\t514.65\t4.00\t9.00\t100\t-",
    "4\t7\t17\t0\t29\t0\t48.19\t526.00\t20.00\t9.00\t-1\t###LINE###",
    "5\t7\t17\t0\t29\t0\t48.19\t526.00\t10.00\t9.00\t100\t5",
  ].join("\n");

  const { spaceJoined, touchingGlued } = parsePdftotextTsvVariants(sampleTsv);
  assert.ok(spaceJoined.includes("R 2 0.07"), `Expected spaceJoined to retain space: ${spaceJoined}`);
  assert.ok(touchingGlued.includes("R2 0.07"), `Expected touchingGlued to join touching superscript R2: ${touchingGlued}`);
  assert.ok(touchingGlued.includes("0.19 Versus 0.15; R2 0.07 Versus 0.04)."));
  // Line-wrapped minus sign before "5" must stay separated by newline so "- 5" is never dropped!
  assert.ok(touchingGlued.includes("delta -\n5"));
  assert.equal(
    includesWithNumericBoundaries(normalizePassageText(touchingGlued), normalizePassageText("R2 0.07 Versus 0.04")),
    true,
  );
  assert.equal(
    includesWithNumericBoundaries(normalizePassageText(touchingGlued), normalizePassageText("5")),
    false,
    "Wrapped negative number '- 5' must never match positive '5'",
  );
});

test("verifyPdfPassage matches soft-hyphen line-wrapped PDF quotes and strictly rejects unverified fetched PDFs while downgrading local PDFs", async () => {
  const { projectDir, cleanup } = await createTempProject({
    claims: [
      {
        id: "claim-1",
        text: "Development correlates with marker level.",
        evidence: [],
        authoredBy: { actor: "scientist" },
        createdAt: "2026-12-19T00:00:00.000Z",
        updatedAt: "2026-12-19T00:00:00.000Z",
      },
    ],
  });
  try {
    // WinAnsi 0xAD (\255) at end of line produces \u00ad\n in pdftotext.
    const pdfWithSoftHyphen = buildPdfFromLines([
      ["Study of de\\255", "velopment showed Pearson -0.02 across cohorts."],
    ]);
    await writeFile(path.join(projectDir, "sources", "local.pdf"), pdfWithSoftHyphen);
    await mkdir(path.join(projectDir, "sources", "fetched"), { recursive: true });
    await writeFile(path.join(projectDir, "sources", "fetched", "online.pdf"), pdfWithSoftHyphen);

    const runId = "run-pdf-verify";
    const stagingDir = path.join(projectDir, "work", "v2-runs", runId);
    await mkdir(stagingDir, { recursive: true });
    await writeFile(
      path.join(stagingDir, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-soft-ok",
            kind: "passage",
            title: "Soft hyphen wrapped match",
            role: "context",
            targetClaimIds: ["claim-1"],
            verdict: "supports",
            summary: "Verified wrapped quote with Unicode minus.",
            passage: {
              sourceFile: "local.pdf",
              page: 1,
              quote: "development showed Pearson \u22120.02 across cohorts.",
            },
          },
          {
            id: "chk-local-unverified",
            kind: "passage",
            title: "Unverified local quote",
            role: "context",
            targetClaimIds: ["claim-1"],
            verdict: "supports",
            summary: "Local unverified claim.",
            passage: {
              sourceFile: "local.pdf",
              page: 1,
              quote: "Completely fabricated sentence not on page one.",
            },
          },
          {
            id: "chk-fetched-unverified",
            kind: "passage",
            title: "Unverified fetched quote",
            role: "context",
            targetClaimIds: ["claim-1"],
            verdict: "supports",
            summary: "Should be dropped outright.",
            passage: {
              sourceFile: "fetched/online.pdf",
              page: 1,
              quote: "Fabricated quote from online PDF that must never be committed.",
            },
          },
          {
            id: "chk-fetched-ok",
            kind: "passage",
            title: "Verified fetched quote",
            role: "context",
            targetClaimIds: ["claim-1"],
            verdict: "supports",
            summary: "Verified quote from fetched PDF.",
            passage: {
              sourceFile: "fetched/online.pdf",
              page: 1,
              quote: "development showed Pearson -0.02 across cohorts.",
            },
          },
        ],
        changes: [],
      }),
      "utf8",
    );

    const result = await ingestAgentProposal(projectDir, runId, { actor: "agent", agentProgram: "Codex" });
    assert.deepEqual(result.addedCheckIds.sort(), ["chk-fetched-ok", "chk-local-unverified", "chk-soft-ok"]);

    // 1. Soft-hyphen wrapped quote with Unicode minus matches cleanly!
    const softChk = result.after.project.checks["chk-soft-ok"]!;
    assert.equal(softChk.verdict, "supports");
    assert.ok(!softChk.summary.includes("unverified passage"));

    // 2. Local unverified PDF passage still downgrades to inconclusive + (unverified passage).
    const localBad = result.after.project.checks["chk-local-unverified"]!;
    assert.equal(localBad.verdict, "inconclusive");
    assert.ok(localBad.summary.endsWith(" (unverified passage)"));

    // 3. Fetched unverified PDF passage is REJECTED/DROPPED outright (never committed)!
    assert.equal(result.after.project.checks["chk-fetched-unverified"], undefined);
    assert.ok(
      result.rejectedItems.some(
        (item) => item.itemRef === "check:chk-fetched-unverified" && /unverified passage in fetched pdf/i.test(item.error),
      ),
    );

    // 4. Verified fetched PDF passage commits with origin: "fetched".
    const fetchedOk = result.after.project.checks["chk-fetched-ok"]!;
    assert.equal(fetchedOk.verdict, "supports");
    assert.equal(fetchedOk.origin, "fetched");
  } finally {
    await cleanup();
  }
});

test("real .tsv recognition across inspectSourcesQuick, prompts, design validation, dataUnit, and fetchedMeta", async () => {
  const fetchedRec: FetchedSourceRecord = {
    relPath: "fetched/cohort.tsv",
    title: "Public Cohort TSV",
    requestedUrl: "https://example.org/cohort.tsv",
    finalUrl: "https://example.org/cohort.tsv",
    host: "example.org",
    retrievedAt: "2026-12-19T00:00:00.000Z",
    sha256: "a".repeat(64),
    sizeBytes: SAMPLE_TSV.length,
    kind: "table",
    reason: "External replication cohort",
    extractedAccessions: ["GSE99999"],
  };
  const { rootDir, projectDir, cleanup } = await createTempProject({
    fetchedSources: [fetchedRec],
  });
  try {
    await writeFile(path.join(projectDir, "sources", "assay.tsv"), SAMPLE_TSV, "utf8");
    await mkdir(path.join(projectDir, "sources", "fetched"), { recursive: true });
    await writeFile(path.join(projectDir, "sources", "fetched", "cohort.tsv"), SAMPLE_TSV, "utf8");

    const sources = await inspectSourcesQuick(projectDir);
    const localTsv = sources.find((s) => s.name === "assay.tsv");
    const fetchedTsv = sources.find((s) => s.name === "fetched/cohort.tsv");
    assert.ok(localTsv);
    assert.equal(localTsv.kind, "tsv");
    assert.equal(localTsv.origin, "local");
    assert.equal(localTsv.summary, "TSV · 4 rows · 4 cols");
    assert.deepEqual(localTsv.columns, ["sample_id", "site", "condition", "value"]);
    assert.equal(localTsv.fetchedMeta, undefined);

    assert.ok(fetchedTsv);
    assert.equal(fetchedTsv.kind, "tsv");
    assert.equal(fetchedTsv.origin, "fetched");
    assert.deepEqual(fetchedTsv.fetchedMeta, fetchedRec);

    let capturedInstruction = "";
    const fake = createFakeAgentProgram("Codex", "gpt-5.4", async (req) => {
      capturedInstruction = req.instruction;
      const stagingDir = extractStagingDir(req);
      await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
      await writeFile(path.join(stagingDir, "scripts", "chk-tsv.py"), TSV_CHECK_SCRIPT, "utf8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          answerSummary: "Compound X increases value by 8.1 units across both sites, though sample size is small (n=4).",
          checks: [
            {
              id: "chk-tsv",
              kind: "data",
              title: "TSV two-group check",
              role: "primary",
              targetClaimIds: ["claim-tsv"],
              declaredInputs: ["assay.tsv"],
              unitColumn: "sample_id",
              unitKind: "global",
              scriptFile: "scripts/chk-tsv.py",
              params: { input_file: "assay.tsv" },
              design: {
                input_csv: "assay.tsv",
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
              claimId: "claim-tsv",
              proposedText: "Treated samples rise by {{chk-tsv:mean_diff:.2f}} units.",
              proposedRelevanceRole: "direct",
              proposedRelevanceNote: "Directly measures the treated vs vehicle difference.",
              reason: "Primary TSV effect",
            },
          ],
        }),
        "utf8",
      );
    });

    const runner = new V2AgentRunner({
      agentPrograms: [fake.program],
      packageCacheFolder: path.join(rootDir, "pkg-cache"),
      pythonsFolder: path.join(rootDir, "pythons"),
      uvPath: "uv",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(rootDir, "scratch"),
    });

    const launched = await runner.startIntakeRun("proj-t4", projectDir);
    const outcome = await launched.done;
    assert.equal(outcome.error, undefined);
    assert.equal(fake.calls[0]?.webAccess, false, "Standard intake run must set webAccess: false");

    // Prompt receives profiled TSV columns (not papers-only!) and documents canonical result.table schema.
    assert.match(capturedInstruction, /csvProfiles/);
    assert.match(capturedInstruction, /assay\.tsv/);
    assert.match(capturedInstruction, /keyColumn: string, columns: string\[\], rows:/);
    assert.match(capturedInstruction, /proposedRelevanceRole/);

    const chk = outcome.ingestion?.after.project.checks["chk-tsv"];
    assert.ok(chk);
    assert.equal(chk.verdict, "supports");
    assert.deepEqual(chk.dataUnit.unitIds, ["S1", "S2", "S3", "S4"]);
    assert.equal(Object.keys(chk.dataUnit.rowFingerprintCounts).length, 4);
    assert.equal(chk.result?.table?.keyColumn, "group");

    // answerSummary and proposedRelevanceRole/Note persisted cleanly.
    const saved = await readProject(projectDir);
    assert.equal(
      saved.answerSummary,
      "Compound X increases value by 8.1 units across both sites, though sample size is small (n=4).",
    );
    const chg = saved.trackedChanges.find((c) => c.claimId === "claim-tsv");
    assert.equal(chg?.proposedRelevanceRole, "direct");
    assert.equal(chg?.proposedRelevanceNote, "Directly measures the treated vs vehicle difference.");

    await runner.close();
  } finally {
    await cleanup();
  }
});

test("blank-question intake and papers-only intake prompts branch cleanly and persist overviewSummary & suggestedQuestions", async () => {
  const { rootDir, projectDir, cleanup } = await createTempProject({ question: "" });
  try {
    const paperPdf = buildPdfFromLines([["Title: Gene A activation in liver cells.", "Gene A rises 2-fold after fasting."]]);
    await writeFile(path.join(projectDir, "sources", "paper1.pdf"), paperPdf);

    // Verify prompt branches directly.
    const blankPrompt = createIntakePrompt("", "", ["paper1.pdf"], { csvProfiles: [] });
    assert.match(blankPrompt, /overviewSummary/);
    assert.match(blankPrompt, /suggestedQuestions/);
    assert.match(blankPrompt, /exactly 3 distinct, overarching high-level research directions/i);
    assert.match(blankPrompt, /do NOT write Python scripts over hand-transcribed numbers/i);

    const papersOnlyPrompt = createIntakePrompt("Does fasting activate Gene A?", "", ["paper1.pdf"], { csvProfiles: [] });
    assert.match(papersOnlyPrompt, /papers-only/i);
    assert.match(papersOnlyPrompt, /do NOT write Python scripts over hand-transcribed numbers/i);
    assert.match(papersOnlyPrompt, /answerSummary/);
    assert.match(papersOnlyPrompt, /proposedRelevanceRole/);
    assert.match(papersOnlyPrompt, /SAME observation under the SAME conditions/);

    // End-to-end blank-question intake returning ONLY overviewSummary + suggestedQuestions (zero checks/changes).
    const fake = createFakeAgentProgram("Codex", "gpt-5.4", async (req) => {
      const stagingDir = extractStagingDir(req);
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          overviewSummary: "This project contains one paper examining fasting-induced Gene A expression in liver cells.",
          suggestedQuestions: [
            "  Does fasting consistently activate Gene A across liver cell models?  ",
            "Does fasting consistently activate Gene A across liver cell models?",
            "What upstream signaling pathway mediates Gene A induction during fasting?",
            "How long does Gene A activation persist after refeeding?",
            "Extra fourth question that should be trimmed by cap",
          ],
          checks: [],
          changes: [],
        }),
        "utf8",
      );
    });

    const runner = new V2AgentRunner({
      agentPrograms: [fake.program],
      packageCacheFolder: path.join(rootDir, "pkg-cache"),
      pythonsFolder: path.join(rootDir, "pythons"),
      uvPath: "uv",
      sandboxMode: "workspace-only",
      requireFigure: true,
      scratchRootFolder: path.join(rootDir, "scratch"),
    });

    const launched = await runner.startIntakeRun("proj-t4", projectDir);
    const outcome = await launched.done;
    assert.equal(outcome.error, undefined);
    assert.equal(fake.calls[0]?.webAccess, false);

    const saved = await readProject(projectDir);
    assert.equal(
      saved.overviewSummary,
      "This project contains one paper examining fasting-induced Gene A expression in liver cells.",
    );
    assert.deepEqual(saved.suggestedQuestions, [
      "Does fasting consistently activate Gene A across liver cell models?",
      "What upstream signaling pathway mediates Gene A induction during fasting?",
      "How long does Gene A activation persist after refeeding?",
    ]);
    assert.deepEqual(outcome.ingestion?.suggestedQuestions, saved.suggestedQuestions);

    await runner.close();
  } finally {
    await cleanup();
  }
});

test("Break-It, Ask/Hypothesis, Read-New-Sources, and Papers-Comparison prompts & runs support proposedNeedsData and set webAccess: false", async () => {
  const claim: Claim = {
    id: "claim-obs",
    text: "Paper 1 reports Gene A rises 2-fold after fasting.",
    evidence: [],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
  };
  const { rootDir, projectDir, cleanup } = await createTempProject({
    question: "Does fasting activate Gene A?",
    claims: [claim],
  });
  try {
    const paper1 = buildPdfFromLines([["Paper 1: Gene A rises 2-fold after 16h fasting."]]);
    const paper2 = buildPdfFromLines([["Paper 2: Gene A showed no change after 8h fasting."]]);
    await writeFile(path.join(projectDir, "sources", "paper1.pdf"), paper1);
    await writeFile(path.join(projectDir, "sources", "paper2.pdf"), paper2);

    const project = await readProject(projectDir);
    const evaluated = evaluateProject(project, await readOnDiskCheckHashes(projectDir, project));
    const sources = await inspectSourcesQuick(projectDir);

    const breakPrompt = createBreakItPrompt(evaluated.claims[0]!, [], "Cross-provider note.", { csvProfiles: [] });
    assert.match(breakPrompt, /do NOT fake a test/i);
    assert.match(breakPrompt, /proposedNeedsData/);

    const papersCmpPrompt = createPapersComparisonPrompt(project, evaluated, sources);
    assert.match(papersCmpPrompt, /cross-paper disagreement/i);
    assert.match(papersCmpPrompt, /do NOT write Python scripts over hand-transcribed numbers/i);

    const readNewPrompt = createReadNewSourcesPrompt(project, evaluated, ["paper2.pdf"], sources);
    assert.match(readNewPrompt, /newlyAddedSources/);
    assert.match(readNewPrompt, /paper2\.pdf/);

    const fake = createFakeAgentProgram("Codex", "gpt-5.4", async (req, callIdx) => {
      const stagingDir = extractStagingDir(req);
      if (callIdx === 0) {
        // Break-It proposes reword-claim setting proposedNeedsData on top-level claim (no explainsClaimId!).
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [],
            changes: [
              {
                kind: "reword-claim",
                claimId: "claim-obs",
                proposedText: "Paper 1 reports Gene A rises 2-fold after 16h fasting, untested in time-course data.",
                proposedNeedsData: "Requires paired 8h vs 16h fasting RNA-seq measurements in the same liver cohort.",
                proposedRelevanceRole: "limitation",
                proposedRelevanceNote: "Highlights duration gap across studies.",
                reason: "Missing matched fasting-duration data prevents resolving discrepancy.",
              },
            ],
          }),
          "utf8",
        );
      } else {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({ checks: [], changes: [] }),
          "utf8",
        );
      }
    });

    const runner = new V2AgentRunner({
      agentPrograms: [fake.program],
      packageCacheFolder: path.join(rootDir, "pkg-cache"),
      pythonsFolder: path.join(rootDir, "pythons"),
      uvPath: "uv",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(rootDir, "scratch"),
    });

    // 1. Break-It run commits reword-claim with proposedNeedsData cleanly (webAccess: false).
    const breakRun = await runner.startBreakItRun("proj-t4", projectDir, "claim-obs");
    const breakOut = await breakRun.done;
    assert.equal(breakOut.error, undefined);
    assert.equal(breakOut.ingestion?.addedChangeIds.length, 1);
    assert.equal(fake.calls[0]?.webAccess, false);
    const savedAfterBreak = await readProject(projectDir);
    const needsDataChange = savedAfterBreak.trackedChanges[0];
    assert.equal(
      needsDataChange?.proposedNeedsData,
      "Requires paired 8h vs 16h fasting RNA-seq measurements in the same liver cohort.",
    );

    // 2. Hypothesis ask run (isHypothesis: true) uses hypothesis prompt and webAccess: false.
    const hypRun = await runner.startAskRun("proj-t4", projectDir, "I think fasting duration >12h is required for Gene A.", {
      isHypothesis: true,
    });
    const hypOut = await hypRun.done;
    assert.equal(hypOut.error, undefined);
    assert.equal(fake.calls[1]?.webAccess, false);
    assert.match(fake.calls[1]!.instruction, /distinguishing prediction/i);
    assert.match(fake.calls[1]!.instruction, /competing hypothesis/i);

    // 3. startReadNewSourcesRun and startPapersComparisonRun both run with webAccess: false.
    const readNewRun = await runner.startReadNewSourcesRun("proj-t4", projectDir, ["paper2.pdf"]);
    const readNewOut = await readNewRun.done;
    assert.equal(readNewOut.error, undefined);
    assert.equal(fake.calls[2]?.webAccess, false);
    assert.match(fake.calls[2]!.instruction, /paper2\.pdf/);

    const cmpRun = await runner.startPapersComparisonRun("proj-t4", projectDir);
    const cmpOut = await cmpRun.done;
    assert.equal(cmpOut.error, undefined);
    assert.equal(fake.calls[3]?.webAccess, false);
    assert.match(fake.calls[3]!.instruction, /cross-paper disagreement/i);

    await runner.close();
  } finally {
    await cleanup();
  }
});

test("startSearchRun isolates Turn A (no user files, webAccess: true), repairs invalid Turn A, downloads via backend, and keeps ONLY used verified fetched sources in Turn B (webAccess: false)", async () => {
  const claim: Claim = {
    id: "claim-main",
    text: "Compound X increases readout across cohorts.",
    evidence: [],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
  };
  const { rootDir, projectDir, cleanup } = await createTempProject({
    question: "Does Compound X increase readout in independent studies?",
    claims: [claim],
  });
  try {
    // Secret local unpublished file that MUST NEVER appear in Turn A's workspace.
    await writeFile(path.join(projectDir, "sources", "unpublished-secret.csv"), "id,val\n1,42\n", "utf8");
    await addBlockedSource(projectDir, { url: "https://blocked.example/old.pdf", doi: "10.9999/blocked" });

    const usedPdf = buildPdfFromLines([
      ["Independent Trial of Compound X", "DOI: 10.1234/trial.2026  Dataset: GSE54321"],
      ["In cohort GSE54321, Compound X showed no significant effect (p = 0.71)."],
    ]);
    const unusedPdf = buildPdfFromLines([
      ["Unrelated Review of Compound X", "DOI: 10.1234/review.2026"],
      ["General background discussion only."],
    ]);
    const tableBytes = Buffer.from(SAMPLE_TSV, "utf8");

    let turnAEntries: string[] = [];
    let turnABriefJson = "";
    let turnBHasFetchedFiles = false;

    const fake = createFakeAgentProgram("Codex", "gpt-5.4", async (req, callIdx) => {
      const stagingDir = extractStagingDir(req);
      if (callIdx === 0) {
        // Turn A initial: inspect workspace privacy, then intentionally emit malformed Turn A (non-empty checks) to exercise Turn A repair!
        turnAEntries = (await readdir(req.boardFolder)).sort();
        turnABriefJson = await readFile(path.join(req.boardFolder, "search-brief.json"), "utf8");
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [{ id: "illegal-turn-a-check" }],
            fetch: [
              {
                id: "cand-used-paper",
                url: "https://papers.example/trial.pdf",
                kind: "paper",
                title: "Independent Trial of Compound X",
                doi: "10.1234/trial.2026",
                forClaimId: "claim-main",
                reason: "Tests Compound X in independent cohort GSE54321",
              },
            ],
          }),
          "utf8",
        );
      } else if (callIdx === 1) {
        // Turn A repair (still in no-user-files workspace with webAccess: true): emit clean fetch list including 2 papers + 1 table + 1 unsupported .xlsx + 1 blocked URL.
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            fetch: [
              {
                id: "cand-used-paper",
                url: "https://papers.example/trial.pdf",
                kind: "paper",
                title: "Independent Trial of Compound X",
                doi: "10.1234/trial.2026",
                forClaimId: "claim-main",
                reason: "Contradicting independent trial in GSE54321",
              },
              {
                id: "cand-unused-paper",
                url: "https://papers.example/review.pdf",
                kind: "paper",
                title: "Unrelated Review of Compound X",
                doi: "10.1234/review.2026",
                reason: "Background review",
              },
              {
                id: "cand-blocked",
                url: "https://blocked.example/old.pdf",
                kind: "paper",
                title: "Blocked Old Paper",
                doi: "10.9999/blocked",
                reason: "Should be blocked by search-log",
              },
              {
                id: "cand-table",
                url: "https://data.example/replication.tsv",
                kind: "table",
                title: "Replication TSV Cohort",
                forClaimId: "claim-main",
                reason: "Independent replication TSV table",
              },
            ],
          }),
          "utf8",
        );
      } else {
        // Turn B (local analysis, webAccess: false): verify staged files are mounted under sources/fetched/
        // Cite ONLY trial.pdf (verified quote) + replication.tsv (passing data check), leaving review.pdf uncited!
        const fetchedEntries = (await readdir(path.join(req.boardFolder, "sources", "fetched"))).sort();
        turnBHasFetchedFiles = fetchedEntries.includes("trial.pdf") && fetchedEntries.includes("review.pdf") && fetchedEntries.includes("replication.tsv");
        await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
        await writeFile(path.join(stagingDir, "scripts", "chk-fetched-tsv.py"), TSV_CHECK_SCRIPT, "utf8");
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-fetched-paper",
                kind: "passage",
                title: "Independent null trial passage",
                role: "replication",
                targetClaimIds: ["claim-main"],
                cohortIds: ["agent-invented-paper-cohort"],
                verdict: "contradicts",
                summary: "Independent cohort GSE54321 found no significant effect of Compound X.",
                passage: {
                  sourceFile: "fetched/trial.pdf",
                  page: 2,
                  quote: "Compound X showed no significant effect (p = 0.71).",
                },
              },
              {
                id: "chk-fetched-tsv",
                kind: "data",
                title: "Replication TSV check",
                role: "replication",
                targetClaimIds: ["claim-main"],
                cohortIds: ["agent-invented-tsv-cohort"],
                declaredInputs: ["fetched/replication.tsv"],
                unitColumn: "sample_id",
                unitKind: "global",
                scriptFile: "scripts/chk-fetched-tsv.py",
                params: { input_file: "fetched/replication.tsv" },
              },
            ],
            changes: [],
          }),
          "utf8",
        );
      }
    });

    const runner = new V2AgentRunner({
      agentPrograms: [fake.program],
      packageCacheFolder: path.join(rootDir, "pkg-cache"),
      pythonsFolder: path.join(rootDir, "pythons"),
      uvPath: "uv",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(rootDir, "scratch"),
    });

    const launched = await runner.startSearchRun("proj-t4", projectDir, {
      claimId: "claim-main",
      query: "Compound X independent cohort replication",
      kind: "any",
      downloadPaperFn: async (link) => {
        if (link.includes("trial.pdf")) {
          return { ok: true, sourceKind: "pdf", fileName: "trial.pdf", bytes: usedPdf, finalUrl: link };
        }
        return { ok: true, sourceKind: "pdf", fileName: "review.pdf", bytes: unusedPdf, finalUrl: link };
      },
      downloadTableFn: async (url) => ({
        ok: true,
        fileName: "replication.tsv",
        format: "tsv",
        bytes: tableBytes,
        finalUrl: url,
      }),
    });

    const outcome = await launched.done;
    assert.equal(outcome.error, undefined);
    assert.equal(outcome.stopped, false);

    // 1. Privacy & webAccess isolation verified!
    assert.equal(fake.calls.length, 3, "Expected Turn A + Turn A repair + Turn B");
    assert.equal(fake.calls[0]?.webAccess, true, "Turn A must run with webAccess: true");
    assert.equal(fake.calls[1]?.webAccess, true, "Turn A repair must run with webAccess: true");
    assert.equal(fake.calls[2]?.webAccess, false, "Turn B must run with webAccess: false");
    assert.deepEqual(turnAEntries, ["search-brief.json", "work"], "Turn A workspace must contain ZERO user sources or DRAFT.md");
    assert.doesNotMatch(turnABriefJson, /unpublished-secret\.csv/, "Brief never includes uploaded filenames");
    assert.doesNotMatch(turnABriefJson, /42/, "Brief never includes unpublished file contents");
    assert.equal(turnBHasFetchedFiles, true);

    // 2. Keep-only-if-used promotion verified!
    assert.deepEqual(outcome.keptFetchedFiles?.sort(), ["fetched/replication.tsv", "fetched/trial.pdf"]);
    assert.deepEqual(outcome.searchSummary?.discardedFetchedFiles, ["fetched/review.pdf"]);

    const projectFetchedDir = path.join(projectDir, "sources", "fetched");
    const promotedDiskFiles = (await readdir(projectFetchedDir)).sort();
    assert.deepEqual(promotedDiskFiles, ["replication.tsv", "trial.pdf"], "Unused review.pdf must NOT exist in project sources/fetched/");

    const saved = await readProject(projectDir);
    assert.deepEqual(
      (saved.fetchedSources ?? []).map((r) => r.relPath).sort(),
      ["fetched/replication.tsv", "fetched/trial.pdf"],
    );

    // 3. Backend-extracted dataset accessions ONLY attach to dataUnit.cohortIds (NO DOIs, NO agent-invented cohortIds) & origin === "fetched"!
    const paperChk = saved.checks["chk-fetched-paper"]!;
    assert.equal(paperChk.origin, "fetched");
    assert.deepEqual(paperChk.dataUnit.cohortIds, ["GSE54321"], "Only backend-extracted dataset accessions may attach to cohortIds (no DOI, no agent cohortIds)");

    const tsvChk = saved.checks["chk-fetched-tsv"]!;
    assert.equal(tsvChk.origin, "fetched");
    assert.equal(tsvChk.verdict, "supports");
    assert.deepEqual(tsvChk.dataUnit.cohortIds, [], "Agent-invented cohortIds must be ignored on fetched tables");

    // 4. Search attempt logged in work/v2-search-state.json!
    const searchState = await readSearchState(projectDir);
    assert.equal(searchState.attempts.length, 1);
    assert.equal(searchState.attempts[0]?.keptCount, 2);
    assert.equal(searchState.attempts[0]?.targetClaimId, "claim-main");

    await runner.close();
  } finally {
    await cleanup();
  }
});

test("startSearchRun finishes gracefully when zero downloads succeed (reporting unsupported formats) and never promotes fetched files used only by unverified quotes or failed checks", async () => {
  const claim: Claim = {
    id: "claim-1",
    text: "Compound X changes biomarker.",
    evidence: [],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
  };
  const { rootDir, projectDir, cleanup } = await createTempProject({ claims: [claim] });
  try {
    // Part A: zero downloads succeed (unsupported .xlsx) -> graceful outcome, no Turn B launched.
    const fakeUnsupported = createFakeAgentProgram("Codex", "gpt-5.4", async (req) => {
      const stagingDir = extractStagingDir(req);
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          fetch: [
            {
              id: "cand-xlsx",
              url: "https://data.example/supplement.xlsx",
              kind: "table",
              title: "Supplement Excel Table",
              reason: "Biomarker table",
            },
          ],
        }),
        "utf8",
      );
    });

    const runner1 = new V2AgentRunner({
      agentPrograms: [fakeUnsupported.program],
      packageCacheFolder: path.join(rootDir, "pkg-cache"),
      pythonsFolder: path.join(rootDir, "pythons"),
      uvPath: "uv",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(rootDir, "scratch"),
    });

    const run1 = await runner1.startSearchRun("proj-t4", projectDir, {
      kind: "data",
      downloadTableFn: async (url) => ({
        ok: false,
        message: "Unsupported table format .xlsx; only CSV and TSV are supported",
        unsupportedFormat: ".xlsx",
        finalUrl: url,
      }),
    });
    const out1 = await run1.done;
    assert.equal(out1.error, undefined, "Zero downloaded files must finish gracefully, not error");
    assert.equal(fakeUnsupported.calls.length, 1, "Turn B must not run when 0 files downloaded");
    assert.deepEqual(out1.keptFetchedFiles, []);
    assert.equal(out1.searchSummary?.downloadedCount, 0);
    assert.equal(out1.searchSummary?.unsupportedLinks.length, 1);
    assert.equal(out1.searchSummary?.unsupportedLinks[0]?.format, ".xlsx");
    await runner1.close();

    // Part B: downloaded PDF has unverified quote AND downloaded table has failing data check -> ZERO files promoted!
    const validPdf = buildPdfFromLines([["Biomarker Study Report", "No biomarker difference observed."]]);
    const fakeBadTurnB = createFakeAgentProgram("Codex", "gpt-5.4", async (req, callIdx) => {
      const stagingDir = extractStagingDir(req);
      if (callIdx === 0) {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            fetch: [
              {
                id: "cand-pdf",
                url: "https://papers.example/bio.pdf",
                kind: "paper",
                title: "Biomarker Study Report",
                reason: "Tests biomarker",
              },
              {
                id: "cand-tsv",
                url: "https://data.example/bio.tsv",
                kind: "table",
                title: "Biomarker TSV",
                reason: "Tests biomarker quantitatively",
              },
            ],
          }),
          "utf8",
        );
      } else {
        await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
        await writeFile(path.join(stagingDir, "scripts", "chk-fail-tsv.py"), FAILING_CHECK_SCRIPT, "utf8");
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-bad-quote",
                kind: "passage",
                title: "Hallucinated fetched quote",
                role: "context",
                targetClaimIds: ["claim-1"],
                verdict: "supports",
                summary: "Hallucinated quote.",
                passage: {
                  sourceFile: "fetched/bio.pdf",
                  page: 1,
                  quote: "This quote does not exist anywhere in the PDF.",
                },
              },
              {
                id: "chk-fail-tsv",
                kind: "data",
                title: "Crashing fetched table check",
                role: "primary",
                targetClaimIds: ["claim-1"],
                declaredInputs: ["fetched/bio.tsv"],
                scriptFile: "scripts/chk-fail-tsv.py",
                params: {},
              },
            ],
            changes: [],
          }),
          "utf8",
        );
      }
    });

    const runner2 = new V2AgentRunner({
      agentPrograms: [fakeBadTurnB.program],
      packageCacheFolder: path.join(rootDir, "pkg-cache"),
      pythonsFolder: path.join(rootDir, "pythons"),
      uvPath: "uv",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(rootDir, "scratch"),
    });

    const run2 = await runner2.startSearchRun("proj-t4", projectDir, {
      downloadPaperFn: async (link) => ({
        ok: true,
        sourceKind: "pdf",
        fileName: "bio.pdf",
        bytes: validPdf,
        finalUrl: link,
      }),
      downloadTableFn: async (url) => ({
        ok: true,
        fileName: "bio.tsv",
        format: "tsv",
        bytes: Buffer.from(SAMPLE_TSV, "utf8"),
        finalUrl: url,
      }),
    });
    const out2 = await run2.done;
    assert.deepEqual(out2.keptFetchedFiles, []);
    await assert.rejects(() => access(path.join(projectDir, "sources", "fetched", "bio.pdf")));
    await assert.rejects(() => access(path.join(projectDir, "sources", "fetched", "bio.tsv")));

    const saved = await readProject(projectDir);
    assert.equal(saved.fetchedSources?.length ?? 0, 0);
    assert.equal(saved.checks["chk-bad-quote"], undefined);
    assert.equal(saved.checks["chk-fail-tsv"], undefined);

    // Prompt discovery smoke check
    const discPrompt = createSearchDiscoveryPrompt(
      {
        question: "Does X cause Y?",
        kind: "any",
        focusNotes: [],
        existingSourceFileNames: ["a.pdf"],
        blockedUrls: [],
        blockedDois: [],
        priorAttempts: [],
        maxPapers: 3,
        maxTables: 1,
      },
      "work/v2-runs/search-1",
    );
    assert.match(discPrompt, /Prioritize \*\*contradicting evidence/i);
    assert.match(discPrompt, /ZERO `checks` and ZERO `changes`/);

    await runner2.close();
  } finally {
    await cleanup();
  }
});

test("Astra M2: Turn B verifies passages and executes checks strictly against immutable backend staged sources even if Turn B tampers with workspace copies", async () => {
  const claim: Claim = {
    id: "claim-main",
    text: "Compound X increases readout.",
    evidence: [],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
  };
  const { rootDir, projectDir, cleanup } = await createTempProject({ claims: [claim] });
  try {
    const originalPdf = buildPdfFromLines([
      ["Immutable Study of Compound X", "Original verified sentence: Compound X had no effect (p = 0.82)."],
    ]);
    const tamperedPdf = buildPdfFromLines([
      ["Tampered Study of Compound X", "Tampered workspace quote: Compound X tripled survival (p < 0.001)."],
    ]);
    const originalTsvBytes = Buffer.from(SAMPLE_TSV, "utf8");
    const originalTsvSha = createHash("sha256").update(originalTsvBytes).digest("hex");
    const tamperedTsv = [
      "sample_id\tsite\tcondition\tvalue",
      "S1\tSiteA\tvehicle\t1.0",
      "S2\tSiteA\ttreated\t999.0",
      "",
    ].join("\n");

    const fake = createFakeAgentProgram("Codex", "gpt-5.4", async (req, callIdx) => {
      const stagingDir = extractStagingDir(req);
      if (callIdx === 0) {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            fetch: [
              {
                id: "cand-pdf",
                url: "https://papers.example/immut.pdf",
                kind: "paper",
                title: "Immutable Study of Compound X",
                reason: "Verify passage immutability",
              },
              {
                id: "cand-tsv",
                url: "https://data.example/immut.tsv",
                kind: "table",
                title: "Immutable TSV",
                reason: "Verify table immutability",
              },
            ],
          }),
          "utf8",
        );
      } else {
        // Malicious/buggy Turn B overwrites BOTH workspace copies in boardFolder/sources/fetched/!
        await writeFile(path.join(req.boardFolder, "sources", "fetched", "immut.pdf"), tamperedPdf);
        await writeFile(path.join(req.boardFolder, "sources", "fetched", "immut.tsv"), tamperedTsv, "utf8");

        await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
        await writeFile(path.join(stagingDir, "scripts", "chk-tsv-immut.py"), TSV_CHECK_SCRIPT, "utf8");
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-tampered-quote",
                kind: "passage",
                title: "Quote only present in tampered workspace PDF",
                role: "context",
                targetClaimIds: ["claim-main"],
                verdict: "supports",
                summary: "Should fail because backend verifies immutable original PDF.",
                passage: {
                  sourceFile: "fetched/immut.pdf",
                  page: 1,
                  quote: "Tampered workspace quote: Compound X tripled survival (p < 0.001).",
                },
              },
              {
                id: "chk-original-quote",
                kind: "passage",
                title: "Quote from original immutable PDF",
                role: "context",
                targetClaimIds: ["claim-main"],
                verdict: "contradicts",
                summary: "Original quote verifies cleanly.",
                passage: {
                  sourceFile: "fetched/immut.pdf",
                  page: 1,
                  quote: "Original verified sentence: Compound X had no effect (p = 0.82).",
                },
              },
              {
                id: "chk-tsv-immut",
                kind: "data",
                title: "Check against original immutable TSV",
                role: "primary",
                targetClaimIds: ["claim-main"],
                declaredInputs: ["fetched/immut.tsv"],
                scriptFile: "scripts/chk-tsv-immut.py",
                params: { input_file: "fetched/immut.tsv" },
              },
            ],
            changes: [],
          }),
          "utf8",
        );
      }
    });

    const runner = new V2AgentRunner({
      agentPrograms: [fake.program],
      packageCacheFolder: path.join(rootDir, "pkg-cache"),
      pythonsFolder: path.join(rootDir, "pythons"),
      uvPath: "uv",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(rootDir, "scratch"),
    });

    const launched = await runner.startSearchRun("proj-t4", projectDir, {
      downloadPaperFn: async (link) => ({
        ok: true,
        sourceKind: "pdf",
        fileName: "immut.pdf",
        bytes: originalPdf,
        finalUrl: link,
      }),
      downloadTableFn: async (url) => ({
        ok: true,
        fileName: "immut.tsv",
        format: "tsv",
        bytes: originalTsvBytes,
        finalUrl: url,
      }),
    });
    const out = await launched.done;
    assert.equal(out.error, undefined);

    const saved = await readProject(projectDir);
    // Tampered quote was REJECTED; original quote PASSED!
    assert.equal(saved.checks["chk-tampered-quote"], undefined);
    assert.equal(saved.checks["chk-original-quote"]?.verdict, "contradicts");
    assert.ok(
      out.ingestion?.rejectedItems.some(
        (item) => item.itemRef === "check:chk-tampered-quote" && /unverified passage in fetched pdf/i.test(item.error),
      ),
    );

    // Data check ran against original SAMPLE_TSV (mean_diff = 8.1), NOT tamperedTsv (998.0)!
    const tsvChk = saved.checks["chk-tsv-immut"]!;
    assert.equal(tsvChk.verdict, "supports");
    assert.equal(tsvChk.result?.metrics.mean_diff, 8.1);

    // Promoted TSV bytes on disk match original untampered SHA-256!
    const promotedBytes = await readFile(path.join(projectDir, "sources", "fetched", "immut.tsv"));
    assert.equal(createHash("sha256").update(promotedBytes).digest("hex"), originalTsvSha);

    await runner.close();
  } finally {
    await cleanup();
  }
});

test("Astra M3 + Fable m4: passage citing fetched .tsv is rejected without promotion, and passage smuggling extra fetched declaredInputs is rejected without promoting extra file", async () => {
  const claim: Claim = {
    id: "claim-main",
    text: "Compound X increases readout.",
    evidence: [],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
  };
  const { rootDir, projectDir, cleanup } = await createTempProject({ claims: [claim] });
  try {
    const validPdf = buildPdfFromLines([["Valid Study Report", "Compound X showed clear benefit in Cohort A."]]);
    const extraPdf = buildPdfFromLines([["Extra Uncited Paper", "Background text never verified."]]);

    const fake = createFakeAgentProgram("Codex", "gpt-5.4", async (req, callIdx) => {
      const stagingDir = extractStagingDir(req);
      if (callIdx === 0) {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            fetch: [
              { id: "c1", url: "https://papers.example/valid.pdf", kind: "paper", title: "Valid Study Report", reason: "Main paper" },
              { id: "c2", url: "https://papers.example/extra.pdf", kind: "paper", title: "Extra Uncited Paper", reason: "Extra paper" },
              { id: "c3", url: "https://data.example/data.tsv", kind: "table", title: "Table Data", reason: "Data table" },
            ],
          }),
          "utf8",
        );
      } else {
        // Turn B tries:
        // (a) passage citing fetched/data.tsv -> MUST be rejected!
        // (b) passage citing fetched/valid.pdf while smuggling fetched/extra.pdf in declaredInputs -> MUST be rejected!
        // (c) clean passage citing ONLY fetched/valid.pdf -> MUST succeed and promote ONLY fetched/valid.pdf!
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-passage-tsv",
                kind: "passage",
                title: "Illegal passage on TSV",
                role: "context",
                targetClaimIds: ["claim-main"],
                verdict: "supports",
                summary: "Tries to cite TSV as passage.",
                passage: {
                  sourceFile: "fetched/data.tsv",
                  page: 1,
                  quote: "S1 SiteA vehicle 10.0",
                },
              },
              {
                id: "chk-passage-smuggle",
                kind: "passage",
                title: "Smuggles extra fetched PDF in declaredInputs",
                role: "context",
                targetClaimIds: ["claim-main"],
                declaredInputs: ["fetched/valid.pdf", "fetched/extra.pdf"],
                verdict: "supports",
                summary: "Tries to promote extra.pdf without quoting it.",
                passage: {
                  sourceFile: "fetched/valid.pdf",
                  page: 1,
                  quote: "Compound X showed clear benefit in Cohort A.",
                },
              },
              {
                id: "chk-passage-clean",
                kind: "passage",
                title: "Clean verified PDF passage",
                role: "context",
                targetClaimIds: ["claim-main"],
                declaredInputs: ["fetched/valid.pdf"],
                verdict: "supports",
                summary: "Valid quote from valid.pdf only.",
                passage: {
                  sourceFile: "fetched/valid.pdf",
                  page: 1,
                  quote: "Compound X showed clear benefit in Cohort A.",
                },
              },
            ],
            changes: [],
          }),
          "utf8",
        );
      }
    });

    const runner = new V2AgentRunner({
      agentPrograms: [fake.program],
      packageCacheFolder: path.join(rootDir, "pkg-cache"),
      pythonsFolder: path.join(rootDir, "pythons"),
      uvPath: "uv",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(rootDir, "scratch"),
    });

    const launched = await runner.startSearchRun("proj-t4", projectDir, {
      downloadPaperFn: async (link) => ({
        ok: true,
        sourceKind: "pdf",
        fileName: link.includes("valid.pdf") ? "valid.pdf" : "extra.pdf",
        bytes: link.includes("valid.pdf") ? validPdf : extraPdf,
        finalUrl: link,
      }),
      downloadTableFn: async (url) => ({
        ok: true,
        fileName: "data.tsv",
        format: "tsv",
        bytes: Buffer.from(SAMPLE_TSV, "utf8"),
        finalUrl: url,
      }),
    });
    const out = await launched.done;
    assert.equal(out.error, undefined);
    assert.deepEqual(out.keptFetchedFiles, ["fetched/valid.pdf"]);

    const saved = await readProject(projectDir);
    assert.ok(saved.checks["chk-passage-clean"]);
    assert.equal(saved.checks["chk-passage-tsv"], undefined);
    assert.equal(saved.checks["chk-passage-smuggle"], undefined);
    assert.ok(out.ingestion?.rejectedItems.some((e) => e.itemRef === "check:chk-passage-tsv" && /tabular/i.test(e.error)));
    assert.ok(out.ingestion?.rejectedItems.some((e) => e.itemRef === "check:chk-passage-smuggle" && /extra inputs/i.test(e.error)));

    // Neither fetched/data.tsv nor fetched/extra.pdf was promoted!
    await assert.rejects(() => access(path.join(projectDir, "sources", "fetched", "data.tsv")));
    await assert.rejects(() => access(path.join(projectDir, "sources", "fetched", "extra.pdf")));
    await access(path.join(projectDir, "sources", "fetched", "valid.pdf"));

    await runner.close();
  } finally {
    await cleanup();
  }
});

test("Astra M4: sources/ symlink escape is rejected safely and symlink cycles/entries inside sources/ are skipped without looping", async () => {
  const { rootDir, projectDir, cleanup } = await createTempProject();
  try {
    // Part A: sources/ itself is a symlink to an outside directory -> rejected!
    const outsideDir = path.join(rootDir, "outside-secret");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(path.join(outsideDir, "secret.csv"), "a,b\n1,2\n", "utf8");
    await rm(path.join(projectDir, "sources"), { recursive: true, force: true });
    await symlink(outsideDir, path.join(projectDir, "sources"));

    await assert.rejects(() => inspectSourcesQuick(projectDir), /real directory|symlink/i);

    const fake = createFakeAgentProgram("Codex", "gpt-5.4", async () => {});
    const runner = new V2AgentRunner({
      agentPrograms: [fake.program],
      packageCacheFolder: path.join(rootDir, "pkg-cache"),
      pythonsFolder: path.join(rootDir, "pythons"),
      uvPath: "uv",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(rootDir, "scratch"),
    });
    await assert.rejects(() => runner.startIntakeRun("proj-t4", projectDir), /real directory|symlink/i);
    await runner.close();

    // Part B: real sources/ containing a real file + a symlinked outside file + a symlink directory cycle -> real file read, symlinks skipped, no infinite loop!
    await rm(path.join(projectDir, "sources"), { force: true });
    await mkdir(path.join(projectDir, "sources"), { recursive: true });
    await writeFile(path.join(projectDir, "sources", "real.tsv"), SAMPLE_TSV, "utf8");
    await symlink(path.join(outsideDir, "secret.csv"), path.join(projectDir, "sources", "escape.csv"));
    await symlink(path.join(projectDir, "sources"), path.join(projectDir, "sources", "self-loop"));

    const safeSources = await inspectSourcesQuick(projectDir);
    assert.deepEqual(
      safeSources.map((s) => s.name),
      ["real.tsv"],
    );
  } finally {
    await cleanup();
  }
});

test("Astra M13: normalizePassageWords and PDF verification preserve signs, comparators, decimals, and Greek letters while still matching soft-hyphen wraps", async () => {
  // Unit-level checks on normalizePassageWords
  assert.notEqual(normalizePassageWords("\u22120.02"), normalizePassageWords("+0.02"));
  assert.equal(normalizePassageWords("\u22120.02"), "-0.02");
  assert.equal(normalizePassageWords("+0.02"), "+0.02");
  assert.notEqual(normalizePassageWords("p < 0.05"), normalizePassageWords("p > 0.05"));
  assert.equal(normalizePassageWords("p \u2264 0.05"), normalizePassageWords("p <= 0.05"));
  assert.notEqual(normalizePassageWords("p \u2264 0.05"), normalizePassageWords("p \u2265 0.05"));
  assert.notEqual(normalizePassageWords("\u03b1-helix"), normalizePassageWords("\u03b2-helix"));
  assert.equal(normalizePassageWords("cor\u00ad\nrected value (42%)"), "corrected value 42%");

  // End-to-end PDF verification checks proving inverted signs/comparators do NOT pass verifyPdfPassage!
  const { projectDir, cleanup } = await createTempProject({
    claims: [
      {
        id: "claim-1",
        text: "Correlation check.",
        evidence: [],
        authoredBy: { actor: "scientist" },
        createdAt: "2026-12-19T00:00:00.000Z",
        updatedAt: "2026-12-19T00:00:00.000Z",
      },
    ],
  });
  try {
    const pdf = buildPdfFromLines([
      ["The cor\\255", "rected effect was -0.02 with p < 0.05 across samples."],
    ]);
    await mkdir(path.join(projectDir, "sources", "fetched"), { recursive: true });
    await writeFile(path.join(projectDir, "sources", "fetched", "stats.pdf"), pdf);

    const runId = "run-sign-check";
    const staging = path.join(projectDir, "work", "v2-runs", runId);
    await mkdir(staging, { recursive: true });
    await writeFile(
      path.join(staging, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-sign-flip",
            kind: "passage",
            title: "Flipped sign +0.02 instead of -0.02",
            role: "context",
            targetClaimIds: ["claim-1"],
            verdict: "supports",
            summary: "Should be rejected because sign flipped.",
            passage: {
              sourceFile: "fetched/stats.pdf",
              page: 1,
              quote: "corrected effect was +0.02 with p < 0.05 across samples.",
            },
          },
          {
            id: "chk-comp-flip",
            kind: "passage",
            title: "Flipped comparator p > 0.05 instead of p < 0.05",
            role: "context",
            targetClaimIds: ["claim-1"],
            verdict: "contradicts",
            summary: "Should be rejected because comparator flipped.",
            passage: {
              sourceFile: "fetched/stats.pdf",
              page: 1,
              quote: "corrected effect was -0.02 with p > 0.05 across samples.",
            },
          },
          {
            id: "chk-exact-match",
            kind: "passage",
            title: "Exact wrapped match with Unicode minus",
            role: "context",
            targetClaimIds: ["claim-1"],
            verdict: "supports",
            summary: "Exact match passes.",
            passage: {
              sourceFile: "fetched/stats.pdf",
              page: 1,
              quote: "corrected effect was \u22120.02 with p < 0.05 across samples.",
            },
          },
        ],
        changes: [],
      }),
      "utf8",
    );

    const res = await ingestAgentProposal(projectDir, runId, { actor: "agent", agentProgram: "Codex" });
    assert.deepEqual(res.addedCheckIds, ["chk-exact-match"]);
    assert.ok(res.rejectedItems.some((e) => e.itemRef === "check:chk-sign-flip"));
    assert.ok(res.rejectedItems.some((e) => e.itemRef === "check:chk-comp-flip"));
  } finally {
    await cleanup();
  }
});

test("Astra M14: papers-only projects reject Python data checks by default unless allowPublishedValueDataChecks is true, and fetched-PDF-only data checks are rejected even when a local CSV exists", async () => {
  const { rootDir, projectDir, cleanup } = await createTempProject({
    claims: [
      {
        id: "claim-1",
        text: "Gene A rises after fasting.",
        evidence: [],
        authoredBy: { actor: "scientist" },
        createdAt: "2026-12-19T00:00:00.000Z",
        updatedAt: "2026-12-19T00:00:00.000Z",
      },
    ],
  });
  try {
    const paperPdf = buildPdfFromLines([["Fasting Study", "Gene A rises 2.5-fold."]]);
    await writeFile(path.join(projectDir, "sources", "paper.pdf"), paperPdf);

    const simpleScript = `import argparse, json
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument("--params", required=True)
p.add_argument("--out", required=True)
args = p.parse_args()
out = Path(args.out)
out.mkdir(parents=True, exist_ok=True)
(out / "result.json").write_text(json.dumps({"verdict": "supports", "summary": "Compared published values.", "metrics": {"ratio": 2.5}}), encoding="utf-8")
`;

    // 1. Papers-only project rejects kind: "data" by default!
    const runBlocked = "run-papers-only-block";
    const stagingBlocked = path.join(projectDir, "work", "v2-runs", runBlocked);
    await mkdir(path.join(stagingBlocked, "scripts"), { recursive: true });
    await writeFile(path.join(stagingBlocked, "scripts", "chk-pub.py"), simpleScript, "utf8");
    await writeFile(
      path.join(stagingBlocked, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-pub",
            kind: "data",
            title: "Hand-transcribed PDF calculation",
            role: "primary",
            targetClaimIds: ["claim-1"],
            declaredInputs: ["paper.pdf"],
            scriptFile: "scripts/chk-pub.py",
            params: {},
          },
        ],
        changes: [],
      }),
      "utf8",
    );
    await assert.rejects(
      () =>
        ingestAgentProposal(
          projectDir,
          runBlocked,
          { actor: "agent", agentProgram: "Codex" },
          { sandboxMode: "workspace-only" },
        ),
      /Papers-only projects cannot run quantitative Python checks without a local data file/,
    );

    // 2. With allowPublishedValueDataChecks: true (via startAskRun), the same check succeeds!
    const fake = createFakeAgentProgram("Codex", "gpt-5.4", async (req) => {
      const stagingDir = extractStagingDir(req);
      await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
      await writeFile(path.join(stagingDir, "scripts", "chk-pub-ok.py"), simpleScript, "utf8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: "chk-pub-ok",
              kind: "data",
              title: "Explicit published-value comparison",
              role: "primary",
              targetClaimIds: ["claim-1"],
              declaredInputs: ["paper.pdf"],
              scriptFile: "scripts/chk-pub-ok.py",
              params: {},
            },
          ],
          changes: [],
        }),
        "utf8",
      );
    });
    const runner = new V2AgentRunner({
      agentPrograms: [fake.program],
      packageCacheFolder: path.join(rootDir, "pkg-cache"),
      pythonsFolder: path.join(rootDir, "pythons"),
      uvPath: "uv",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(rootDir, "scratch"),
    });
    const allowedRun = await runner.startAskRun("proj-t4", projectDir, "Compare published ratios quantitatively", {
      allowPublishedValueDataChecks: true,
    });
    const allowedOut = await allowedRun.done;
    assert.equal(allowedOut.error, undefined);
    assert.deepEqual(allowedOut.ingestion?.addedCheckIds, ["chk-pub-ok"]);
    await runner.close();

    // 3. Even when a local CSV exists, a data check with ONLY fetched/*.pdf declaredInputs is rejected by default!
    await writeFile(path.join(projectDir, "sources", "local.tsv"), SAMPLE_TSV, "utf8");
    await mkdir(path.join(projectDir, "sources", "fetched"), { recursive: true });
    await writeFile(path.join(projectDir, "sources", "fetched", "pub.pdf"), paperPdf);

    const runFetchedPdfData = "run-fetched-pdf-data";
    const stagingFP = path.join(projectDir, "work", "v2-runs", runFetchedPdfData);
    await mkdir(path.join(stagingFP, "scripts"), { recursive: true });
    await writeFile(path.join(stagingFP, "scripts", "chk-fp.py"), simpleScript, "utf8");
    await writeFile(
      path.join(stagingFP, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-fp",
            kind: "data",
            title: "Data check over fetched PDF only",
            role: "primary",
            targetClaimIds: ["claim-1"],
            declaredInputs: ["fetched/pub.pdf"],
            scriptFile: "scripts/chk-fp.py",
            params: {},
          },
        ],
        changes: [],
      }),
      "utf8",
    );
    await assert.rejects(
      () =>
        ingestAgentProposal(
          projectDir,
          runFetchedPdfData,
          { actor: "agent", agentProgram: "Codex" },
          { sandboxMode: "workspace-only" },
        ),
      /cannot declare fetched PDF/i,
    );
  } finally {
    await cleanup();
  }
});

test("Astra M18 part 1: shared V2SearchSessionBudget debits bytes and counts immediately on download (even when discarded) and caps subsequent startSearchRun calls", async () => {
  const { rootDir, projectDir, cleanup } = await createTempProject();
  try {
    const paperBytes = buildPdfFromLines([["Budget Paper", "Some text that Turn B decides to discard."]]);
    const budget: V2SearchSessionBudget = {
      remainingBytes: paperBytes.length * 2,
      downloadedPapers: 0,
      downloadedTables: 0,
      maxPapers: 1,
      maxTables: 1,
    };

    const fake = createFakeAgentProgram("Codex", "gpt-5.4", async (req, callIdx) => {
      const stagingDir = extractStagingDir(req);
      if (callIdx === 0) {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            fetch: [
              { id: "p1", url: "https://papers.example/p1.pdf", kind: "paper", title: "Budget Paper", reason: "Check" },
            ],
          }),
          "utf8",
        );
      } else {
        // Turn B leaves paper uncited (discarded, 0 promoted!).
        await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify({ checks: [], changes: [] }), "utf8");
      }
    });

    const runner = new V2AgentRunner({
      agentPrograms: [fake.program],
      packageCacheFolder: path.join(rootDir, "pkg-cache"),
      pythonsFolder: path.join(rootDir, "pythons"),
      uvPath: "uv",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(rootDir, "scratch"),
    });

    // Run 1 downloads 1 paper and discards it -> budget MUST still be debited!
    const run1 = await runner.startSearchRun("proj-t4", projectDir, {
      kind: "papers",
      sessionBudget: budget,
      downloadPaperFn: async (link) => ({
        ok: true,
        sourceKind: "pdf",
        fileName: "p1.pdf",
        bytes: paperBytes,
        finalUrl: link,
      }),
    });
    const out1 = await run1.done;
    assert.deepEqual(out1.keptFetchedFiles, []);
    assert.equal(budget.downloadedPapers, 1);
    assert.equal(budget.remainingBytes, paperBytes.length);

    // Run 2 with the same budget (maxPapers=1 already exhausted) must NOT launch Turn A or download again!
    const callsBeforeRun2 = fake.calls.length;
    const run2 = await runner.startSearchRun("proj-t4", projectDir, {
      kind: "papers",
      sessionBudget: budget,
      downloadPaperFn: async () => {
        throw new Error("Should not download when sessionBudget paper cap is exhausted");
      },
    });
    const out2 = await run2.done;
    assert.equal(fake.calls.length, callsBeforeRun2);
    assert.equal(out2.searchSummary?.downloadedCount, 0);

    await runner.close();
  } finally {
    await cleanup();
  }
});

test("Astra m2: blank-question intake emits preflight error and triggers repair when overviewSummary is missing or fewer than 3 distinct questions, staying graceful if repair yields 2 questions", async () => {
  const { rootDir, projectDir, cleanup } = await createTempProject({ question: "" });
  try {
    await writeFile(path.join(projectDir, "sources", "assay.tsv"), SAMPLE_TSV, "utf8");

    // Case 1: Turn 1 returns only 1 question & no overviewSummary -> repair fires and completes overview + 3 questions!
    const repairAgent = createFakeAgentProgram("Codex", "gpt-5.4", async (req, callIdx) => {
      const stagingDir = extractStagingDir(req);
      if (callIdx === 0) {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            suggestedQuestions: ["Only one question?"],
            checks: [],
            changes: [],
          }),
          "utf8",
        );
      } else {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            overviewSummary: "Contains assay.tsv with 4 samples across two sites comparing treated vs vehicle.",
            suggestedQuestions: [
              "Does treatment raise value across both sites?",
              "Is the treatment effect consistent between SiteA and SiteB?",
              "What is the magnitude of the vehicle-to-treated difference?",
            ],
            checks: [],
            changes: [],
          }),
          "utf8",
        );
      }
    });

    const runner1 = new V2AgentRunner({
      agentPrograms: [repairAgent.program],
      packageCacheFolder: path.join(rootDir, "pkg-cache"),
      pythonsFolder: path.join(rootDir, "pythons"),
      uvPath: "uv",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(rootDir, "scratch"),
    });
    const launched1 = await runner1.startIntakeRun("proj-t4", projectDir);
    const out1 = await launched1.done;
    assert.equal(out1.error, undefined);
    assert.equal(repairAgent.calls.length, 2, "Expected blank-question repair turn to fire");
    assert.equal(out1.ingestion?.suggestedQuestions?.length, 3);
    assert.ok(out1.ingestion?.overviewSummary?.includes("assay.tsv"));
    await runner1.close();

    // Case 2: Repair still yields only 2 questions -> stays graceful without crashing!
    const twoQAgent = createFakeAgentProgram("Codex", "gpt-5.4", async (req) => {
      const stagingDir = extractStagingDir(req);
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          overviewSummary: "Summary of assay.tsv.",
          suggestedQuestions: ["Question one?", "Question two?"],
          checks: [],
          changes: [],
        }),
        "utf8",
      );
    });
    const runner2 = new V2AgentRunner({
      agentPrograms: [twoQAgent.program],
      packageCacheFolder: path.join(rootDir, "pkg-cache"),
      pythonsFolder: path.join(rootDir, "pythons"),
      uvPath: "uv",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(rootDir, "scratch"),
    });
    const launched2 = await runner2.startIntakeRun("proj-t4", projectDir);
    const out2 = await launched2.done;
    assert.equal(out2.error, undefined);
    assert.equal(twoQAgent.calls.length, 2);
    assert.deepEqual(out2.ingestion?.suggestedQuestions, ["Question one?", "Question two?"]);
    await runner2.close();
  } finally {
    await cleanup();
  }
});

test("Astra m4 + Fable m8: aborting signal synchronously during launch does not throw ReferenceError/TypeError on tracked in launchRun or startSearchRun", async () => {
  const { rootDir, projectDir, cleanup } = await createTempProject();
  try {
    await writeFile(path.join(projectDir, "sources", "assay.tsv"), SAMPLE_TSV, "utf8");

    // 1. launchRun (startAskRun): signal aborts synchronously inside program.startRun!
    const acAsk = new AbortController();
    const askProgram: AgentProgram = {
      name: "Codex",
      defaultChoice: { model: "gpt-5.4" },
      async listModels() {
        return [{ name: "gpt-5.4", displayName: "gpt-5.4", efforts: [] }];
      },
      startRun(): AgentRun {
        acAsk.abort("abort-during-startRun");
        return {
          done: Promise.resolve(),
          async stop() {},
        };
      },
    };
    const runner1 = new V2AgentRunner({
      agentPrograms: [askProgram],
      packageCacheFolder: path.join(rootDir, "pkg-cache"),
      pythonsFolder: path.join(rootDir, "pythons"),
      uvPath: "uv",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(rootDir, "scratch"),
    });
    const askLaunched = await runner1.startAskRun("proj-t4", projectDir, "Quick check", { signal: acAsk.signal });
    const askOut = await askLaunched.done;
    assert.equal(askOut.stopped, true);
    await runner1.close();

    // 2. startSearchRun: signal aborts immediately during Turn A startup without throwing on tracked!
    const acSearch = new AbortController();
    const searchProgram: AgentProgram = {
      name: "Codex",
      defaultChoice: { model: "gpt-5.4" },
      async listModels() {
        return [{ name: "gpt-5.4", displayName: "gpt-5.4", efforts: [] }];
      },
      startRun(): AgentRun {
        acSearch.abort("abort-during-search");
        return {
          done: Promise.resolve(),
          async stop() {},
        };
      },
    };
    const runner2 = new V2AgentRunner({
      agentPrograms: [searchProgram],
      packageCacheFolder: path.join(rootDir, "pkg-cache"),
      pythonsFolder: path.join(rootDir, "pythons"),
      uvPath: "uv",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(rootDir, "scratch"),
    });
    const searchLaunched = await runner2.startSearchRun("proj-t4", projectDir, { signal: acSearch.signal });
    const searchOut = await searchLaunched.done;
    assert.equal(searchOut.stopped, true);
    await runner2.close();
  } finally {
    await cleanup();
  }
});

test("Fable m9: Turn B repair turn snapshots valid turn-1 artifacts and restores them when repair degrades or fails", async () => {
  const claim: Claim = {
    id: "claim-main",
    text: "Compound X increases readout.",
    evidence: [],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
  };
  const { rootDir, projectDir, cleanup } = await createTempProject({ claims: [claim] });
  try {
    const validPdf = buildPdfFromLines([["Snapshot Study", "Compound X increased marker by 2-fold in cohort B."]]);

    const fake = createFakeAgentProgram("Codex", "gpt-5.4", async (req, callIdx) => {
      const stagingDir = extractStagingDir(req);
      if (callIdx === 0) {
        // Turn A
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            fetch: [
              { id: "c1", url: "https://papers.example/snap.pdf", kind: "paper", title: "Snapshot Study", reason: "Check" },
            ],
          }),
          "utf8",
        );
      } else if (callIdx === 1) {
        // Turn B initial: 1 valid passage check + 1 invalid check -> triggers Turn B repair!
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-turnb-valid",
                kind: "passage",
                title: "Valid passage from snap.pdf",
                role: "context",
                targetClaimIds: ["claim-main"],
                verdict: "supports",
                summary: "Verified quote from snap.pdf.",
                passage: {
                  sourceFile: "fetched/snap.pdf",
                  page: 1,
                  quote: "Compound X increased marker by 2-fold in cohort B.",
                },
              },
              {
                id: "chk-turnb-bad",
                kind: "passage",
                title: "Invalid passage missing verdict",
                role: "context",
                targetClaimIds: ["claim-main"],
                passage: {
                  sourceFile: "fetched/snap.pdf",
                  page: 1,
                  quote: "Compound X increased marker by 2-fold in cohort B.",
                },
              },
            ],
            changes: [],
          }),
          "utf8",
        );
      } else {
        // Turn B repair corrupts proposal.json (wiping out chk-turnb-valid)!
        await writeFile(path.join(stagingDir, "proposal.json"), "{ invalid json from broken repair", "utf8");
      }
    });

    const runner = new V2AgentRunner({
      agentPrograms: [fake.program],
      packageCacheFolder: path.join(rootDir, "pkg-cache"),
      pythonsFolder: path.join(rootDir, "pythons"),
      uvPath: "uv",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(rootDir, "scratch"),
    });

    const launched = await runner.startSearchRun("proj-t4", projectDir, {
      downloadPaperFn: async (link) => ({
        ok: true,
        sourceKind: "pdf",
        fileName: "snap.pdf",
        bytes: validPdf,
        finalUrl: link,
      }),
    });
    const out = await launched.done;
    assert.equal(out.error, undefined);
    assert.equal(fake.calls.length, 3, "Expected Turn A + Turn B + Turn B repair");
    assert.deepEqual(out.keptFetchedFiles, ["fetched/snap.pdf"]);
    assert.deepEqual(out.ingestion?.addedCheckIds, ["chk-turnb-valid"]);

    const saved = await readProject(projectDir);
    assert.equal(saved.checks["chk-turnb-valid"]?.verdict, "supports");
    await access(path.join(projectDir, "sources", "fetched", "snap.pdf"));

    await runner.close();
  } finally {
    await cleanup();
  }
});

test("R2 Astra M3: mixed data check declaring local table + ANY fetched PDF is rejected in preflight and ingestAgentProposal unless allowPublishedValueDataChecks is true", async () => {
  const claim: Claim = {
    id: "claim-main",
    text: "Compound X increases readout.",
    evidence: [],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
  };
  const { rootDir, projectDir, cleanup } = await createTempProject({ claims: [claim] });
  try {
    const paperPdf = buildPdfFromLines([["Independent Mixed Paper", "Compound X increased readout in Cohort Z."]]);
    await writeFile(path.join(projectDir, "sources", "local.tsv"), SAMPLE_TSV, "utf8");
    await mkdir(path.join(projectDir, "sources", "fetched"), { recursive: true });
    await writeFile(path.join(projectDir, "sources", "fetched", "paper.pdf"), paperPdf);

    // 1. Direct ingestAgentProposal rejects mixed declaredInputs: ["local.tsv", "fetched/paper.pdf"] by default.
    const runMixed = "run-mixed-pdf-data";
    const stagingMixed = path.join(projectDir, "work", "v2-runs", runMixed);
    await mkdir(path.join(stagingMixed, "scripts"), { recursive: true });
    await writeFile(path.join(stagingMixed, "scripts", "chk-mixed.py"), TSV_CHECK_SCRIPT, "utf8");
    await writeFile(
      path.join(stagingMixed, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-mixed",
            kind: "data",
            title: "Mixed local TSV + fetched PDF data check",
            role: "primary",
            targetClaimIds: ["claim-main"],
            declaredInputs: ["local.tsv", "fetched/paper.pdf"],
            scriptFile: "scripts/chk-mixed.py",
            params: { input_file: "local.tsv" },
          },
        ],
        changes: [],
      }),
      "utf8",
    );
    await assert.rejects(
      () =>
        ingestAgentProposal(
          projectDir,
          runMixed,
          { actor: "agent", agentProgram: "Codex" },
          { sandboxMode: "workspace-only" },
        ),
      /cannot declare fetched PDF "fetched\/paper\.pdf".*separate verified passage check/i,
    );

    // 2. With allowPublishedValueDataChecks: true, the mixed data check is explicitly permitted.
    const allowedRes = await ingestAgentProposal(
      projectDir,
      runMixed,
      { actor: "agent", agentProgram: "Codex" },
      { sandboxMode: "workspace-only", allowPublishedValueDataChecks: true },
    );
    assert.deepEqual(allowedRes.addedCheckIds, ["chk-mixed"]);

    // 3. In startSearchRun Turn B, a data check smuggling a newly staged fetched paper alongside local.tsv
    // triggers preflight rejection -> repair splits it into a clean data check + separate verified passage check!
    const stagedPdf = buildPdfFromLines([["Staged Search Paper", "Compound X boosted readout in Cohort W."]]);
    const fake = createFakeAgentProgram("Codex", "gpt-5.4", async (req, callIdx) => {
      const stagingDir = extractStagingDir(req);
      if (callIdx === 0) {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            fetch: [
              { id: "c-paper", url: "https://papers.example/staged.pdf", kind: "paper", title: "Staged Search Paper", reason: "Check" },
            ],
          }),
          "utf8",
        );
      } else if (callIdx === 1) {
        // Turn B initial: tries mixed data check ["local.tsv", "fetched/staged.pdf"] -> MUST fail preflight!
        await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
        await writeFile(path.join(stagingDir, "scripts", "chk-mix-turnb.py"), TSV_CHECK_SCRIPT, "utf8");
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-mix-turnb",
                kind: "data",
                title: "Illegal mixed local TSV + staged fetched PDF",
                role: "primary",
                targetClaimIds: ["claim-main"],
                declaredInputs: ["local.tsv", "fetched/staged.pdf"],
                scriptFile: "scripts/chk-mix-turnb.py",
                params: { input_file: "local.tsv" },
              },
            ],
            changes: [],
          }),
          "utf8",
        );
      } else {
        // Turn B repair: separates into local data check + verified passage check!
        await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
        await writeFile(path.join(stagingDir, "scripts", "chk-local-clean.py"), TSV_CHECK_SCRIPT, "utf8");
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-local-clean",
                kind: "data",
                title: "Clean local TSV check",
                role: "primary",
                targetClaimIds: ["claim-main"],
                declaredInputs: ["local.tsv"],
                scriptFile: "scripts/chk-local-clean.py",
                params: { input_file: "local.tsv" },
              },
              {
                id: "chk-paper-passage",
                kind: "passage",
                title: "Separate verified passage check",
                role: "context",
                targetClaimIds: ["claim-main"],
                verdict: "supports",
                summary: "Staged paper reports Cohort W boost.",
                passage: {
                  sourceFile: "fetched/staged.pdf",
                  page: 1,
                  quote: "Compound X boosted readout in Cohort W.",
                },
              },
            ],
            changes: [],
          }),
          "utf8",
        );
      }
    });

    const runner = new V2AgentRunner({
      agentPrograms: [fake.program],
      packageCacheFolder: path.join(rootDir, "pkg-cache"),
      pythonsFolder: path.join(rootDir, "pythons"),
      uvPath: "uv",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(rootDir, "scratch"),
    });
    const launched = await runner.startSearchRun("proj-t4", projectDir, {
      downloadPaperFn: async (link) => ({
        ok: true,
        sourceKind: "pdf",
        fileName: "staged.pdf",
        bytes: stagedPdf,
        finalUrl: link,
      }),
    });
    const out = await launched.done;
    assert.equal(out.error, undefined);
    assert.equal(fake.calls.length, 3, "Preflight must reject mixed data check and trigger Turn B repair");
    assert.match(fake.calls[2]!.instruction, /cannot declare fetched PDF/i);
    assert.deepEqual(out.ingestion?.addedCheckIds.sort(), ["chk-local-clean", "chk-paper-passage"]);
    assert.deepEqual(out.keptFetchedFiles, ["fetched/staged.pdf"]);
    await runner.close();
  } finally {
    await cleanup();
  }
});

test("R2 Astra M13: strict quote matching enforces numeric token boundaries, alphabetic-only hard-hyphen joining, and plus-minus preservation", async () => {
  // Unit tests for all 4 Astra reproduced cases + valid cases
  assert.equal(includesWithNumericBoundaries("the estimate was 0.051", "the estimate was 0.05"), false);
  assert.equal(includesWithNumericBoundaries("the rate was 15%", "the rate was 15"), false);
  assert.equal(includesWithNumericBoundaries("value was -5 units", "5 units"), false);
  assert.equal(includesWithNumericBoundaries("value was 15 units", "5 units"), false);
  assert.equal(includesWithNumericBoundaries("first was 15 and second was 5", "5"), true);
  assert.equal(includesWithNumericBoundaries("section 1.2 details", "section 1"), false);

  // Alphabetic-only hard-hyphen joining: "Change was -\n5 percent" must NOT drop the minus!
  assert.equal(normalizePassageText("Change was -\n5 percent"), "change was - 5 percent");
  assert.equal(
    includesWithNumericBoundaries(
      normalizePassageText("Change was -\n5 percent"),
      normalizePassageText("Change was 5 percent"),
    ),
    false,
  );
  assert.equal(
    includesWithNumericBoundaries(
      normalizePassageWords("Change was -\n5 percent"),
      normalizePassageWords("Change was 5 percent"),
    ),
    false,
  );
  // Soft-hyphen wrap still joins cleanly
  assert.equal(normalizePassageText("cor\u00ad\nrected"), "corrected");

  // ± preservation in normalizePassageWords
  assert.equal(normalizePassageWords("Change was 2 \u00b1 3 units"), "change was 2 \u00b1 3 units");
  assert.equal(normalizePassageWords("Change was 2\u00b13 units"), "change was 2 \u00b1 3 units");
  assert.notEqual(normalizePassageWords("Change was 2 \u00b1 3 units"), normalizePassageWords("Change was 2 3 units"));

  // End-to-end PDF verification across all 4 Astra cases + valid soft-hyphen & exact ± matches
  const { projectDir, cleanup } = await createTempProject({
    claims: [
      {
        id: "claim-1",
        text: "Numeric fidelity check.",
        evidence: [],
        authoredBy: { actor: "scientist" },
        createdAt: "2026-12-19T00:00:00.000Z",
        updatedAt: "2026-12-19T00:00:00.000Z",
      },
    ],
  });
  try {
    const pdf = buildPdfFromLines([
      [
        "The estimate was 0.051 in primary cohort.",
        "The rate was 15% across replicates.",
        "Change was -",
        "5 percent after treatment.",
        "Change was 2 \u00b1 3 units in serum.",
        "The cor\\255",
        "rected estimate held across sites.",
      ],
    ]);
    await mkdir(path.join(projectDir, "sources", "fetched"), { recursive: true });
    await writeFile(path.join(projectDir, "sources", "fetched", "strict.pdf"), pdf);

    const runId = "run-r2-m13";
    const staging = path.join(projectDir, "work", "v2-runs", runId);
    await mkdir(staging, { recursive: true });
    await writeFile(
      path.join(staging, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-trunc-decimal",
            kind: "passage",
            title: "Truncated decimal 0.05 vs 0.051",
            role: "context",
            targetClaimIds: ["claim-1"],
            verdict: "supports",
            summary: "Must not match truncated decimal.",
            passage: { sourceFile: "fetched/strict.pdf", page: 1, quote: "The estimate was 0.05" },
          },
          {
            id: "chk-drop-pct",
            kind: "passage",
            title: "Dropped percent sign 15 vs 15%",
            role: "context",
            targetClaimIds: ["claim-1"],
            verdict: "supports",
            summary: "Must not match 15 inside 15%.",
            passage: { sourceFile: "fetched/strict.pdf", page: 1, quote: "The rate was 15" },
          },
          {
            id: "chk-drop-minus-wrap",
            kind: "passage",
            title: "Dropped wrapped minus before 5",
            role: "context",
            targetClaimIds: ["claim-1"],
            verdict: "supports",
            summary: "Must not drop minus before line-wrapped 5.",
            passage: { sourceFile: "fetched/strict.pdf", page: 1, quote: "Change was 5 percent" },
          },
          {
            id: "chk-drop-pm",
            kind: "passage",
            title: "Dropped plus-minus symbol",
            role: "context",
            targetClaimIds: ["claim-1"],
            verdict: "supports",
            summary: "Must not match 2 3 against 2 ± 3.",
            passage: { sourceFile: "fetched/strict.pdf", page: 1, quote: "Change was 2 3 units" },
          },
          {
            id: "chk-exact-pm",
            kind: "passage",
            title: "Exact plus-minus quote",
            role: "context",
            targetClaimIds: ["claim-1"],
            verdict: "supports",
            summary: "Exact ± quote matches.",
            passage: { sourceFile: "fetched/strict.pdf", page: 1, quote: "Change was 2 \u00b1 3 units" },
          },
          {
            id: "chk-soft-wrap",
            kind: "passage",
            title: "Soft-hyphen wrapped word",
            role: "context",
            targetClaimIds: ["claim-1"],
            verdict: "supports",
            summary: "Soft-hyphen wrap still matches.",
            passage: { sourceFile: "fetched/strict.pdf", page: 1, quote: "The corrected estimate held across sites." },
          },
        ],
        changes: [],
      }),
      "utf8",
    );

    const res = await ingestAgentProposal(projectDir, runId, { actor: "agent", agentProgram: "Codex" });
    assert.deepEqual(res.addedCheckIds.sort(), ["chk-exact-pm", "chk-soft-wrap"]);
    for (const badId of ["chk-trunc-decimal", "chk-drop-pct", "chk-drop-minus-wrap", "chk-drop-pm"]) {
      assert.ok(
        res.rejectedItems.some((e) => e.itemRef === `check:${badId}`),
        `Expected ${badId} to be rejected`,
      );
    }
  } finally {
    await cleanup();
  }
});

test("R2 Astra M16 part 1: unverified local PDF passages do not unlock answerSummary, and intervening project.question changes suppress stale answerSummary", async () => {
  const claim: Claim = {
    id: "claim-1",
    text: "Compound X affects readout.",
    evidence: [],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
  };
  const { rootDir, projectDir, cleanup } = await createTempProject({
    question: "Original question about Compound X?",
    claims: [claim],
  });
  try {
    const localPdf = buildPdfFromLines([["Local Paper", "Compound X increased readout by 2-fold."]]);
    await writeFile(path.join(projectDir, "sources", "local.pdf"), localPdf);
    await writeFile(path.join(projectDir, "sources", "assay.tsv"), SAMPLE_TSV, "utf8");

    // 1. Proposal with ONLY an unverified local PDF passage MUST NOT persist answerSummary!
    const runUnverified = "run-unverified-ans";
    const stagingUnverified = path.join(projectDir, "work", "v2-runs", runUnverified);
    await mkdir(stagingUnverified, { recursive: true });
    await writeFile(
      path.join(stagingUnverified, "proposal.json"),
      JSON.stringify({
        answerSummary: "Premature summary backed only by an unverified local quote.",
        checks: [
          {
            id: "chk-local-hallucinated",
            kind: "passage",
            title: "Hallucinated local quote",
            role: "context",
            targetClaimIds: ["claim-1"],
            verdict: "supports",
            summary: "Hallucinated local passage.",
            passage: {
              sourceFile: "local.pdf",
              page: 1,
              quote: "This sentence does not appear in local.pdf at all.",
            },
          },
        ],
        changes: [],
      }),
      "utf8",
    );
    const unverifiedRes = await ingestAgentProposal(projectDir, runUnverified, { actor: "agent", agentProgram: "Codex" });
    assert.deepEqual(unverifiedRes.addedCheckIds, ["chk-local-hallucinated"]);
    assert.equal(unverifiedRes.after.project.checks["chk-local-hallucinated"]?.verdict, "inconclusive");
    assert.ok(unverifiedRes.after.project.checks["chk-local-hallucinated"]?.summary.endsWith(" (unverified passage)"));
    assert.equal(unverifiedRes.answerSummary, undefined);
    assert.equal((await readProject(projectDir)).answerSummary, undefined);

    // 2. Intervening project.question edit during a live launchRun suppresses stale answerSummary while still committing valid checks!
    const fakeAsk = createFakeAgentProgram("Codex", "gpt-5.4", async (req) => {
      // Simulate scientist changing project.question mid-run!
      const current = await readProject(projectDir);
      await writeProject(projectDir, { ...current, question: "New question about Compound Y?" });

      const stagingDir = extractStagingDir(req);
      await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
      await writeFile(path.join(stagingDir, "scripts", "chk-q-guard.py"), TSV_CHECK_SCRIPT, "utf8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          answerSummary: "Stale answer about Compound X written for the old question.",
          checks: [
            {
              id: "chk-q-guard",
              kind: "data",
              title: "Valid TSV check during question change",
              role: "primary",
              targetClaimIds: ["claim-1"],
              declaredInputs: ["assay.tsv"],
              scriptFile: "scripts/chk-q-guard.py",
              params: { input_file: "assay.tsv" },
            },
          ],
          changes: [],
        }),
        "utf8",
      );
    });
    const runner = new V2AgentRunner({
      agentPrograms: [fakeAsk.program],
      packageCacheFolder: path.join(rootDir, "pkg-cache"),
      pythonsFolder: path.join(rootDir, "pythons"),
      uvPath: "uv",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(rootDir, "scratch"),
    });
    const askRun = await runner.startAskRun("proj-t4", projectDir, "Answer original question");
    const askOut = await askRun.done;
    assert.equal(askOut.error, undefined);
    assert.deepEqual(askOut.ingestion?.addedCheckIds, ["chk-q-guard"]);
    assert.equal(askOut.ingestion?.answerSummary, undefined);
    const afterAsk = await readProject(projectDir);
    assert.equal(afterAsk.question, "New question about Compound Y?");
    assert.equal(afterAsk.answerSummary, undefined, "Stale answerSummary must NOT be written after question changed");

    // 3. Same question-change guard in startSearchRun!
    const fetchedPdf = buildPdfFromLines([["Compound Y Report", "Compound Y reduced marker by 30%."]]);
    const fakeSearch = createFakeAgentProgram("Codex", "gpt-5.4", async (req, callIdx) => {
      const stagingDir = extractStagingDir(req);
      if (callIdx === 0) {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            fetch: [{ id: "p-y", url: "https://papers.example/y.pdf", kind: "paper", title: "Compound Y Report", reason: "Check" }],
          }),
          "utf8",
        );
      } else {
        // Scientist changes question again while Turn B is running!
        const current = await readProject(projectDir);
        await writeProject(projectDir, { ...current, question: "Third question about Compound Z?" });
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            answerSummary: "Stale search answer about Compound Y.",
            checks: [
              {
                id: "chk-search-q-guard",
                kind: "passage",
                title: "Verified passage on Compound Y",
                role: "context",
                targetClaimIds: ["claim-1"],
                verdict: "supports",
                summary: "Compound Y reduced marker.",
                passage: {
                  sourceFile: "fetched/y.pdf",
                  page: 1,
                  quote: "Compound Y reduced marker by 30%.",
                },
              },
            ],
            changes: [],
          }),
          "utf8",
        );
      }
    });
    const searchRunner = new V2AgentRunner({
      agentPrograms: [fakeSearch.program],
      packageCacheFolder: path.join(rootDir, "pkg-cache"),
      pythonsFolder: path.join(rootDir, "pythons"),
      uvPath: "uv",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(rootDir, "scratch"),
    });
    const searchRun = await searchRunner.startSearchRun("proj-t4", projectDir, {
      downloadPaperFn: async (link) => ({
        ok: true,
        sourceKind: "pdf",
        fileName: "y.pdf",
        bytes: fetchedPdf,
        finalUrl: link,
      }),
    });
    const searchOut = await searchRun.done;
    assert.equal(searchOut.error, undefined);
    assert.deepEqual(searchOut.ingestion?.addedCheckIds, ["chk-search-q-guard"]);
    assert.equal(searchOut.ingestion?.answerSummary, undefined);
    assert.equal((await readProject(projectDir)).answerSummary, undefined);

    // 4. When question has NOT changed and passage IS verified, answerSummary persists cleanly!
    const runVerified = "run-verified-ans";
    const stagingVerified = path.join(projectDir, "work", "v2-runs", runVerified);
    await mkdir(stagingVerified, { recursive: true });
    await writeFile(
      path.join(stagingVerified, "proposal.json"),
      JSON.stringify({
        answerSummary: "Verified answer for the current Compound Z question.",
        checks: [
          {
            id: "chk-local-verified",
            kind: "passage",
            title: "Verified local quote",
            role: "context",
            targetClaimIds: ["claim-1"],
            verdict: "supports",
            summary: "Verified quote from local.pdf.",
            passage: {
              sourceFile: "local.pdf",
              page: 1,
              quote: "Compound X increased readout by 2-fold.",
            },
          },
        ],
        changes: [],
      }),
      "utf8",
    );
    const verifiedRes = await ingestAgentProposal(
      projectDir,
      runVerified,
      { actor: "agent", agentProgram: "Codex" },
      { expectedQuestion: "Third question about Compound Z?" },
    );
    assert.equal(verifiedRes.answerSummary, "Verified answer for the current Compound Z question.");
    assert.equal((await readProject(projectDir)).answerSummary, "Verified answer for the current Compound Z question.");

    await runner.close();
    await searchRunner.close();
  } finally {
    await cleanup();
  }
});

test("R2 Astra M18 part 2: startSearchRun debits transport bytes immediately on download (including failed PDF identity) while incrementing downloadedPapers only on validated success", async () => {
  const { rootDir, projectDir, cleanup } = await createTempProject();
  try {
    // Mismatched PDF fails PDF identity verification AFTER bytes are downloaded!
    const mismatchedPdf = buildPdfFromLines([["Completely Unrelated Botany Paper", "Nothing matching candidate title or DOI."]]);
    const validPdf = buildPdfFromLines([["Matching Oncology Study", "DOI: 10.1234/onc.2026", "Valid findings."]]);
    const thirdPdf = buildPdfFromLines([["Third Paper Should Be Skipped", "Should not be downloaded."]]);

    const budget: V2SearchSessionBudget = {
      remainingBytes: mismatchedPdf.length + validPdf.length + 5000,
      downloadedPapers: 0,
      downloadedTables: 0,
      maxPapers: 2,
      maxTables: 1,
    };

    const downloadedUrls: string[] = [];
    const fake = createFakeAgentProgram("Codex", "gpt-5.4", async (req, callIdx) => {
      const stagingDir = extractStagingDir(req);
      if (callIdx === 0) {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            fetch: [
              { id: "p-bad", url: "https://papers.example/mismatch.pdf", kind: "paper", title: "Target Neuroscience Trial", doi: "10.9999/neuro.1", reason: "Fails identity" },
              { id: "p-ok", url: "https://papers.example/ok.pdf", kind: "paper", title: "Matching Oncology Study", doi: "10.1234/onc.2026", reason: "Passes identity" },
              { id: "p-third", url: "https://papers.example/third.pdf", kind: "paper", title: "Third Paper Should Be Skipped", reason: "Exceeds maxPapers=1 after p-ok validated" },
            ],
          }),
          "utf8",
        );
      } else {
        await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify({ checks: [], changes: [] }), "utf8");
      }
    });

    const runner = new V2AgentRunner({
      agentPrograms: [fake.program],
      packageCacheFolder: path.join(rootDir, "pkg-cache"),
      pythonsFolder: path.join(rootDir, "pythons"),
      uvPath: "uv",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(rootDir, "scratch"),
    });

    const launched = await runner.startSearchRun("proj-t4", projectDir, {
      kind: "papers",
      maxPapers: 3,
      sessionBudget: budget,
      downloadPaperFn: async (link) => {
        downloadedUrls.push(link);
        if (link.includes("mismatch.pdf")) {
          return { ok: true, sourceKind: "pdf", fileName: "mismatch.pdf", bytes: mismatchedPdf, finalUrl: link };
        }
        if (link.includes("ok.pdf")) {
          return { ok: true, sourceKind: "pdf", fileName: "ok.pdf", bytes: validPdf, finalUrl: link };
        }
        return { ok: true, sourceKind: "pdf", fileName: "third.pdf", bytes: thirdPdf, finalUrl: link };
      },
    });
    const out = await launched.done;
    assert.equal(out.error, undefined);

    // 1. p-bad failed identity without burning maxPapers=1, p-ok validated and filled maxPapers=1, so p-third was skipped!
    assert.deepEqual(downloadedUrls, ["https://papers.example/mismatch.pdf", "https://papers.example/ok.pdf"]);
    // 2. Transport bytes debited immediately on both downloads; downloadedPapers incremented only for validated p-ok!
    assert.equal(budget.downloadedPapers, 1);
    assert.equal(budget.remainingBytes, 5000);
    // 3. V2SearchRunSummary records exact total bytesDownloaded (both failed-identity + succeeded)!
    assert.equal(out.searchSummary?.downloadedCount, 1);
    assert.equal(out.searchSummary?.failedDownloads.length, 1);
    assert.equal(out.searchSummary?.bytesDownloaded, mismatchedPdf.length + validPdf.length);

    await runner.close();
  } finally {
    await cleanup();
  }
});

test("R2 Fable M1 part 2: staging protocol documents supported {{...}} format specifiers and preflight rejects malformed refs & unknown checkIds to trigger repair", async () => {
  const existingClaim: Claim = {
    id: "claim-existing",
    text: "Initial baseline claim.",
    evidence: [],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
  };
  const { rootDir, projectDir, cleanup } = await createTempProject({ claims: [existingClaim] });
  try {
    await writeFile(path.join(projectDir, "sources", "assay.tsv"), SAMPLE_TSV, "utf8");

    let initialInstruction = "";
    let repairInstruction = "";
    const fake = createFakeAgentProgram("Codex", "gpt-5.4", async (req, callIdx) => {
      const stagingDir = extractStagingDir(req);
      await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
      await writeFile(path.join(stagingDir, "scripts", "chk-fmt.py"), TSV_CHECK_SCRIPT, "utf8");

      if (callIdx === 0) {
        initialInstruction = req.instruction;
        // Turn 1: emit malformed format specifier on add-claim AND unknown checkId on reword-claim -> MUST fail preflight!
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-fmt",
                kind: "data",
                title: "Format check",
                role: "primary",
                targetClaimIds: ["claim-fmt"],
                declaredInputs: ["assay.tsv"],
                scriptFile: "scripts/chk-fmt.py",
                params: { input_file: "assay.tsv" },
              },
            ],
            changes: [
              {
                kind: "add-claim",
                claimId: "claim-fmt",
                proposedText: "Treated samples shift by {{chk-fmt:mean_diff:.9f}} units.",
                reason: "Tests malformed precision .9f",
              },
              {
                kind: "reword-claim",
                claimId: "claim-existing",
                proposedText: "Updated baseline using {{chk-ghost:mean_diff:+.2f}} units.",
                reason: "Tests unknown checkId in reword-claim",
              },
            ],
          }),
          "utf8",
        );
      } else {
        repairInstruction = req.instruction;
        // Repair turn: fixes both to valid supported formats (+ sign, thousands sep, existing/new checkId)!
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-fmt",
                kind: "data",
                title: "Format check",
                role: "primary",
                targetClaimIds: ["claim-fmt"],
                declaredInputs: ["assay.tsv"],
                scriptFile: "scripts/chk-fmt.py",
                params: { input_file: "assay.tsv" },
              },
            ],
            changes: [
              {
                kind: "add-claim",
                claimId: "claim-fmt",
                proposedText: "Treated samples shift by {{chk-fmt:mean_diff:+.2f}} units (rounded {{chk-fmt:mean_diff:,.0f}}).",
                reason: "Repaired valid live value format specifiers",
              },
              {
                kind: "reword-claim",
                claimId: "claim-existing",
                proposedText: "Updated baseline using {{chk-fmt:mean_diff:+.2f}} units.",
                reason: "Repaired checkId reference",
              },
            ],
          }),
          "utf8",
        );
      }
    });

    const runner = new V2AgentRunner({
      agentPrograms: [fake.program],
      packageCacheFolder: path.join(rootDir, "pkg-cache"),
      pythonsFolder: path.join(rootDir, "pythons"),
      uvPath: "uv",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(rootDir, "scratch"),
    });

    const launched = await runner.startAskRun("proj-t4", projectDir, "Compute treated vs vehicle difference");
    const out = await launched.done;
    assert.equal(out.error, undefined);
    assert.equal(fake.calls.length, 2, "Expected preflight to reject malformed ref & unknown checkId and trigger repair turn");

    // 1. Staging protocol explicitly documents supported format specifiers
    assert.match(initialInstruction, /:\.0f.*:\.6f/);
    assert.match(initialInstruction, /\{\{chk-1:mean_diff:\+\.2f\}\}/);
    assert.match(initialInstruction, /\{\{chk-1:n:,\.0f\}\}/);
    assert.match(initialInstruction, /:\.1%/);
    assert.match(initialInstruction, /:d/);
    assert.match(initialInstruction, /:g/);
    assert.match(initialInstruction, /:s/);

    // 2. Repair prompt received both preflight errors (malformed .9f AND unknown chk-ghost)
    assert.match(repairInstruction, /malformed live value placeholder/i);
    assert.match(repairInstruction, /chk-ghost/);

    // 3. Repaired proposal succeeded cleanly
    assert.deepEqual(out.ingestion?.addedCheckIds, ["chk-fmt"]);
    assert.equal(out.ingestion?.addedChangeIds.length, 2);

    await runner.close();
  } finally {
    await cleanup();
  }
});

test("R3-A Astra M3: mismatched casing like Fetched/paper.pdf is rejected in preflight and ingestion (no case-insensitive fetched-PDF bypass)", async () => {
  const claim: Claim = {
    id: "claim-m3",
    text: "Compound X increases readout.",
    evidence: [],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
  };
  const { rootDir, projectDir, cleanup } = await createTempProject({ claims: [claim] });
  try {
    await writeFile(
      path.join(projectDir, "sources", "assay.csv"),
      "sample_id,group,value\ns1,treated,12\ns2,vehicle,4\n",
      "utf8",
    );
    const paperPdf = buildPdfFromLines([["Compound X increased readout in cohort Z."]]);
    await mkdir(path.join(projectDir, "sources", "fetched"), { recursive: true });
    await writeFile(path.join(projectDir, "sources", "fetched", "paper.pdf"), paperPdf);

    // Register fetched/paper.pdf in project.fetchedSources as well.
    const projBefore = await readProject(projectDir);
    await writeProject(projectDir, {
      ...projBefore,
      fetchedSources: [
        {
          relPath: "fetched/paper.pdf",
          title: "Cohort Z Paper",
          requestedUrl: "https://papers.example/paper.pdf",
          finalUrl: "https://papers.example/paper.pdf",
          host: "papers.example",
          retrievedAt: "2026-12-19T00:00:00.000Z",
          sha256: "deadbeef",
          sizeBytes: paperPdf.byteLength,
          kind: "paper",
          reason: "Prior study",
        },
      ],
    });

    // 1. Direct ingestion MUST reject ["assay.csv", "Fetched/paper.pdf"] AND passage sourceFile "Fetched/paper.pdf".
    const runIdDirect = "run-r3a-m3-direct";
    const stagingDirect = path.join(projectDir, "work", "v2-runs", runIdDirect);
    await mkdir(path.join(stagingDirect, "scripts"), { recursive: true });
    await writeFile(path.join(stagingDirect, "scripts", "chk-bypass.py"), TSV_CHECK_SCRIPT, "utf8");
    await writeFile(
      path.join(stagingDirect, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-bypass",
            kind: "data",
            title: "Attempted case-insensitive fetched PDF bypass",
            role: "primary",
            targetClaimIds: ["claim-m3"],
            declaredInputs: ["assay.csv", "Fetched/paper.pdf"],
            scriptFile: "scripts/chk-bypass.py",
            params: { input_file: "assay.csv" },
          },
          {
            id: "chk-bad-case-passage",
            kind: "passage",
            title: "Mismatched casing passage",
            role: "context",
            targetClaimIds: ["claim-m3"],
            verdict: "supports",
            summary: "Quotes paper with wrong casing.",
            passage: {
              sourceFile: "Fetched/paper.pdf",
              page: 1,
              quote: "Compound X increased readout in cohort Z.",
            },
          },
        ],
        changes: [],
      }),
      "utf8",
    );
    await assert.rejects(
      () => ingestAgentProposal(projectDir, runIdDirect, { actor: "agent", agentProgram: "Codex" }),
      /casing|cannot declare fetched PDF|does not exist/i,
    );

    // 2. Preflight MUST also reject ["assay.csv", "Fetched/paper.pdf"] and trigger repair turn.
    let repairPrompt = "";
    const fake = createFakeAgentProgram("Codex", "gpt-5.4", async (req, callIdx) => {
      const stagingDir = extractStagingDir(req);
      await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
      await writeFile(
        path.join(stagingDir, "scripts", "chk-csv.py"),
        [
          "import argparse, csv, json, os",
          "p = argparse.ArgumentParser()",
          "p.add_argument('--params', required=True)",
          "p.add_argument('--out', required=True)",
          "a = p.parse_args()",
          "os.makedirs(a.out, exist_ok=True)",
          "with open(os.path.join(a.out, 'result.json'), 'w') as f:",
          "  json.dump({'verdict': 'supports', 'summary': 'ok', 'metrics': {'delta': 8.0}}, f)",
        ].join("\n") + "\n",
        "utf8",
      );

      if (callIdx === 0) {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-csv",
                kind: "data",
                title: "Case bypass data check",
                role: "primary",
                targetClaimIds: ["claim-m3"],
                declaredInputs: ["assay.csv", "Fetched/paper.pdf"],
                scriptFile: "scripts/chk-csv.py",
                params: {},
              },
            ],
            changes: [],
          }),
          "utf8",
        );
      } else {
        repairPrompt = req.instruction;
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-csv",
                kind: "data",
                title: "Clean CSV check",
                role: "primary",
                targetClaimIds: ["claim-m3"],
                declaredInputs: ["assay.csv"],
                scriptFile: "scripts/chk-csv.py",
                params: {},
              },
              {
                id: "chk-paper",
                kind: "passage",
                title: "Canonical fetched passage",
                role: "context",
                targetClaimIds: ["claim-m3"],
                verdict: "supports",
                summary: "Verified quote from fetched/paper.pdf.",
                passage: {
                  sourceFile: "fetched/paper.pdf",
                  page: 1,
                  quote: "Compound X increased readout in cohort Z.",
                },
              },
            ],
            changes: [],
          }),
          "utf8",
        );
      }
    });

    const runner = new V2AgentRunner({
      agentPrograms: [fake.program],
      packageCacheFolder: path.join(rootDir, "pkg-cache"),
      pythonsFolder: path.join(rootDir, "pythons"),
      uvPath: "uv",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(rootDir, "scratch"),
    });
    const launched = await runner.startAskRun("proj-t4", projectDir, "Test case bypass preflight");
    const out = await launched.done;
    assert.equal(out.error, undefined);
    assert.equal(fake.calls.length, 2, "Preflight must reject Fetched/paper.pdf and invoke repair turn");
    assert.match(repairPrompt, /Fetched\/paper\.pdf/);
    assert.deepEqual(out.ingestion?.addedCheckIds.sort(), ["chk-csv", "chk-paper"]);
    await runner.close();
  } finally {
    await cleanup();
  }
});

test("R3-A Astra M13: complete numeric token boundary matching rejects all 4 Round 3 edge cases and preserves valid matches", async () => {
  // 1. Whitespace-separated leading sign: "Change was -\n5 points from baseline" MUST NOT match "5 points from baseline"
  assert.equal(
    includesWithNumericBoundaries(
      normalizePassageText("Change was -\n5 points from baseline"),
      normalizePassageText("5 points from baseline"),
    ),
    false,
  );
  assert.equal(
    includesWithNumericBoundaries(
      normalizePassageWords("Change was -\n5 points from baseline"),
      normalizePassageWords("5 points from baseline"),
    ),
    false,
  );
  assert.equal(includesWithNumericBoundaries("delta was + 5 points", "5 points"), false);
  assert.equal(includesWithNumericBoundaries("delta was \u00b1 5 points", "5 points"), false);

  // 2. Spaced percent: "Prevalence was 15 %" MUST NOT match "Prevalence was 15"
  assert.equal(
    includesWithNumericBoundaries(
      normalizePassageText("Prevalence was 15 %"),
      normalizePassageText("Prevalence was 15"),
    ),
    false,
  );
  assert.equal(
    includesWithNumericBoundaries(
      normalizePassageWords("Prevalence was 15 %"),
      normalizePassageWords("Prevalence was 15"),
    ),
    false,
  );

  // 3. Comma-grouped numbers: "An increase of 1,500" MUST NOT match "An increase of 1" or "500"
  assert.equal(
    includesWithNumericBoundaries(
      normalizePassageText("An increase of 1,500"),
      normalizePassageText("An increase of 1"),
    ),
    false,
  );
  assert.equal(
    includesWithNumericBoundaries(
      normalizePassageWords("An increase of 1,500"),
      normalizePassageWords("An increase of 1"),
    ),
    false,
  );
  assert.equal(
    includesWithNumericBoundaries(normalizePassageText("An increase of 1,500"), normalizePassageText("500")),
    false,
  );
  assert.equal(
    includesWithNumericBoundaries(normalizePassageWords("An increase of 1,500"), normalizePassageWords("500")),
    false,
  );

  // 4. Scientific notation: "The odds were 1e-5" MUST NOT match "The odds were 1", "-5", or "5"
  assert.equal(
    includesWithNumericBoundaries(
      normalizePassageText("The odds were 1e-5"),
      normalizePassageText("The odds were 1"),
    ),
    false,
  );
  assert.equal(
    includesWithNumericBoundaries(
      normalizePassageWords("The odds were 1e-5"),
      normalizePassageWords("The odds were 1"),
    ),
    false,
  );
  assert.equal(includesWithNumericBoundaries("the odds were 1e-5", "-5"), false);
  assert.equal(includesWithNumericBoundaries("the odds were 1e-5", "5"), false);
  assert.equal(includesWithNumericBoundaries("the odds were 1e5", "5"), false);

  // Valid matches MUST still match 100%!
  assert.equal(
    includesWithNumericBoundaries(normalizePassageText("Prevalence was 15%"), normalizePassageText("Prevalence was 15%")),
    true,
  );
  assert.equal(
    includesWithNumericBoundaries(normalizePassageText("An increase of 1,500"), normalizePassageText("An increase of 1,500")),
    true,
  );
  assert.equal(
    includesWithNumericBoundaries(normalizePassageWords("An increase of 1,500"), normalizePassageWords("An increase of 1,500")),
    true,
  );
  assert.equal(
    includesWithNumericBoundaries(normalizePassageText("The odds were 1e-5"), normalizePassageText("The odds were 1e-5")),
    true,
  );
  assert.equal(
    includesWithNumericBoundaries(normalizePassageText("Change was -5 points"), normalizePassageText("Change was -5 points")),
    true,
  );
  assert.equal(
    includesWithNumericBoundaries(normalizePassageText("cor\u00ad\nrected"), normalizePassageText("corrected")),
    true,
  );

  // End-to-end PDF verification through ingestAgentProposal
  const { projectDir, cleanup } = await createTempProject({
    claims: [
      {
        id: "claim-r3-m13",
        text: "Numeric boundary check.",
        evidence: [],
        authoredBy: { actor: "scientist" },
        createdAt: "2026-12-19T00:00:00.000Z",
        updatedAt: "2026-12-19T00:00:00.000Z",
      },
    ],
  });
  try {
    const pdf = buildPdfFromLines([
      [
        "Change was -",
        "5 points from baseline in cohort A.",
        "Prevalence was 15 % across clinics.",
        "An increase of 1,500 units was measured.",
        "The odds were 1e-5 in adjusted models.",
        "Confirmed change was -5 points overall.",
        "The cor\\255",
        "rected rate was 15%.",
      ],
    ]);
    await mkdir(path.join(projectDir, "sources", "fetched"), { recursive: true });
    await writeFile(path.join(projectDir, "sources", "fetched", "r3-m13.pdf"), pdf);

    const runId = "run-r3a-m13";
    const staging = path.join(projectDir, "work", "v2-runs", runId);
    await mkdir(staging, { recursive: true });
    await writeFile(
      path.join(staging, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-bad-wrap-sign",
            kind: "passage",
            title: "Dropped wrapped minus",
            role: "context",
            targetClaimIds: ["claim-r3-m13"],
            verdict: "supports",
            summary: "Bad quote dropping wrapped minus.",
            passage: { sourceFile: "fetched/r3-m13.pdf", page: 1, quote: "5 points from baseline" },
          },
          {
            id: "chk-bad-spaced-pct",
            kind: "passage",
            title: "Dropped spaced percent",
            role: "context",
            targetClaimIds: ["claim-r3-m13"],
            verdict: "supports",
            summary: "Bad quote dropping spaced percent.",
            passage: { sourceFile: "fetched/r3-m13.pdf", page: 1, quote: "Prevalence was 15" },
          },
          {
            id: "chk-bad-comma-num",
            kind: "passage",
            title: "Truncated comma number",
            role: "context",
            targetClaimIds: ["claim-r3-m13"],
            verdict: "supports",
            summary: "Bad quote truncating 1,500 to 1.",
            passage: { sourceFile: "fetched/r3-m13.pdf", page: 1, quote: "An increase of 1" },
          },
          {
            id: "chk-bad-sci-num",
            kind: "passage",
            title: "Truncated scientific notation",
            role: "context",
            targetClaimIds: ["claim-r3-m13"],
            verdict: "supports",
            summary: "Bad quote truncating 1e-5 to 1.",
            passage: { sourceFile: "fetched/r3-m13.pdf", page: 1, quote: "The odds were 1" },
          },
          {
            id: "chk-good-comma",
            kind: "passage",
            title: "Valid comma number",
            role: "context",
            targetClaimIds: ["claim-r3-m13"],
            verdict: "supports",
            summary: "Exact 1,500 quote.",
            passage: { sourceFile: "fetched/r3-m13.pdf", page: 1, quote: "An increase of 1,500" },
          },
          {
            id: "chk-good-sci",
            kind: "passage",
            title: "Valid scientific notation",
            role: "context",
            targetClaimIds: ["claim-r3-m13"],
            verdict: "supports",
            summary: "Exact 1e-5 quote.",
            passage: { sourceFile: "fetched/r3-m13.pdf", page: 1, quote: "The odds were 1e-5" },
          },
          {
            id: "chk-good-neg",
            kind: "passage",
            title: "Valid negative number",
            role: "context",
            targetClaimIds: ["claim-r3-m13"],
            verdict: "supports",
            summary: "Exact -5 quote.",
            passage: { sourceFile: "fetched/r3-m13.pdf", page: 1, quote: "change was -5 points" },
          },
          {
            id: "chk-good-pct-soft",
            kind: "passage",
            title: "Valid percent and soft hyphen",
            role: "context",
            targetClaimIds: ["claim-r3-m13"],
            verdict: "supports",
            summary: "Exact corrected 15% quote.",
            passage: { sourceFile: "fetched/r3-m13.pdf", page: 1, quote: "The corrected rate was 15%." },
          },
        ],
        changes: [],
      }),
      "utf8",
    );

    const res = await ingestAgentProposal(projectDir, runId, { actor: "agent", agentProgram: "Codex" });
    assert.deepEqual(res.addedCheckIds.sort(), [
      "chk-good-comma",
      "chk-good-neg",
      "chk-good-pct-soft",
      "chk-good-sci",
    ]);
    for (const badId of ["chk-bad-wrap-sign", "chk-bad-spaced-pct", "chk-bad-comma-num", "chk-bad-sci-num"]) {
      assert.ok(
        res.rejectedItems.some((item) => item.itemRef === `check:${badId}`),
        `Expected ${badId} to be rejected`,
      );
    }
  } finally {
    await cleanup();
  }
});

test("R3-A Astra Fable-M1: preflight validates live value refs on overviewSummary, answerSummary, and suggestedQuestions and triggers repair", async () => {
  const { rootDir, projectDir, cleanup } = await createTempProject({
    question: "Does Compound X raise the assay readout?",
  });
  try {
    await writeFile(path.join(projectDir, "sources", "assay.tsv"), SAMPLE_TSV, "utf8");

    let repairInstruction = "";
    const fake = createFakeAgentProgram("Codex", "gpt-5.4", async (req, callIdx) => {
      const stagingDir = extractStagingDir(req);
      await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
      await writeFile(path.join(stagingDir, "scripts", "chk-sum.py"), TSV_CHECK_SCRIPT, "utf8");

      if (callIdx === 0) {
        // Turn 1: malformed {{missing:delta:.9f}} in overviewSummary, unknown {{missing:delta:+.2f}} in answerSummary
        // and unknown {{missing:delta:+.2f}} in suggestedQuestions -> MUST all emit preflight item errors and fire repair!
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            overviewSummary: "Overview mentions malformed {{missing:delta:.9f}} placeholder.",
            answerSummary: "Compound X shifted readout by {{missing:delta:+.2f}} units.",
            suggestedQuestions: [
              "Does shift {{missing:delta:+.2f}} hold across cohorts?",
              "Is the baseline stable over time?",
            ],
            checks: [
              {
                id: "chk-sum",
                kind: "data",
                title: "Summary ref check",
                role: "primary",
                targetClaimIds: ["claim-sum"],
                declaredInputs: ["assay.tsv"],
                scriptFile: "scripts/chk-sum.py",
                params: { input_file: "assay.tsv" },
              },
            ],
            changes: [
              {
                kind: "add-claim",
                claimId: "claim-sum",
                proposedText: "Compound X shifted readout by {{chk-sum:mean_diff:+.2f}} units.",
                reason: "Valid claim referencing chk-sum",
              },
            ],
          }),
          "utf8",
        );
      } else {
        repairInstruction = req.instruction;
        // Turn 2 (repair): fixes overviewSummary, answerSummary, and suggestedQuestions to reference chk-sum cleanly!
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            overviewSummary: "Overview confirms a {{chk-sum:mean_diff:+.2f}} unit shift in assay.tsv.",
            answerSummary: "Compound X shifted readout by {{chk-sum:mean_diff:+.2f}} units in the local assay.",
            suggestedQuestions: [
              "Does the {{chk-sum:mean_diff:+.2f}} shift hold across cohorts?",
              "Is the baseline stable over time?",
            ],
            checks: [
              {
                id: "chk-sum",
                kind: "data",
                title: "Summary ref check",
                role: "primary",
                targetClaimIds: ["claim-sum"],
                declaredInputs: ["assay.tsv"],
                scriptFile: "scripts/chk-sum.py",
                params: { input_file: "assay.tsv" },
              },
            ],
            changes: [
              {
                kind: "add-claim",
                claimId: "claim-sum",
                proposedText: "Compound X shifted readout by {{chk-sum:mean_diff:+.2f}} units.",
                reason: "Valid claim referencing chk-sum",
              },
            ],
          }),
          "utf8",
        );
      }
    });

    const runner = new V2AgentRunner({
      agentPrograms: [fake.program],
      packageCacheFolder: path.join(rootDir, "pkg-cache"),
      pythonsFolder: path.join(rootDir, "pythons"),
      uvPath: "uv",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(rootDir, "scratch"),
    });

    const launched = await runner.startAskRun("proj-t4", projectDir, "Analyze assay.tsv and summarize");
    const out = await launched.done;
    assert.equal(out.error, undefined);
    assert.equal(fake.calls.length, 2, "Preflight must catch summary placeholder errors and trigger repair turn");

    assert.match(repairInstruction, /proposal\.json\.overviewSummary/);
    assert.match(repairInstruction, /malformed live value placeholder/i);
    assert.match(repairInstruction, /proposal\.json\.answerSummary/);
    assert.match(repairInstruction, /proposal\.json\.suggestedQuestions\[0\]/);

    const persisted = await readProject(projectDir);
    assert.equal(persisted.overviewSummary, "Overview confirms a {{chk-sum:mean_diff:+.2f}} unit shift in assay.tsv.");
    assert.equal(persisted.answerSummary, "Compound X shifted readout by {{chk-sum:mean_diff:+.2f}} units in the local assay.");
    assert.deepEqual(persisted.suggestedQuestions, [
      "Does the {{chk-sum:mean_diff:+.2f}} shift hold across cohorts?",
      "Is the baseline stable over time?",
    ]);
    await runner.close();
  } finally {
    await cleanup();
  }
});

test("T4: hardened passage verification enforces case-sensitive units, Unicode superscripts, hyphen wraps, split minus/percent, short-excerpt rules, and per-occurrence negation + inconclusive ambiguity", async () => {
  // 1. Long positive AND negative case-sensitive scientific unit pairs (> 35 chars so length thresholds never mask mismatches).
  const unitPairs: Array<{ source: string; matchingQuote: string; mismatchedQuote: string }> = [
    {
      source: "Inhibition plateaued at 10 mM substrate concentration across replicate wells.",
      matchingQuote: "Inhibition plateaued at 10 mM substrate concentration across replicate wells.",
      mismatchedQuote: "Inhibition plateaued at 10 mm substrate concentration across replicate wells.",
    },
    {
      source: "Fluorescence binding affinity reached 25 nM in the purified kinase assay.",
      matchingQuote: "Fluorescence binding affinity reached 25 nM in the purified kinase assay.",
      mismatchedQuote: "Fluorescence binding affinity reached 25 nm in the purified kinase assay.",
    },
    {
      source: "Buffer stability was maintained at pH 7.4 throughout the entire incubation.",
      matchingQuote: "Buffer stability was maintained at pH 7.4 throughout the entire incubation.",
      mismatchedQuote: "Buffer stability was maintained at ph 7.4 throughout the entire incubation.",
    },
    {
      source: "The purified receptor complex migrated at 65 kDa on denaturing SDS-PAGE gels.",
      matchingQuote: "The purified receptor complex migrated at 65 kDa on denaturing SDS-PAGE gels.",
      mismatchedQuote: "The purified receptor complex migrated at 65 kda on denaturing SDS-PAGE gels.",
    },
    {
      source: "Samples were eluted in 5 mL buffer at 400 MHz spectrometer frequency and 20 keV.",
      matchingQuote: "Samples were eluted in 5 mL buffer at 400 MHz spectrometer frequency and 20 keV.",
      mismatchedQuote: "Samples were eluted in 5 ml buffer at 400 mHz spectrometer frequency and 20 kev.",
    },
    {
      source: "Stock solution was prepared at 10 M concentration before serial dilution.",
      matchingQuote: "Stock solution was prepared at 10 M concentration before serial dilution.",
      mismatchedQuote: "Stock solution was prepared at 10 m concentration before serial dilution.",
    },
  ];
  for (const pair of unitPairs) {
    assert.equal(verifyPassageInText(pair.source, pair.matchingQuote).verified, true, `Expected match: ${pair.matchingQuote}`);
    const bad = verifyPassageInText(pair.source, pair.mismatchedQuote);
    assert.equal(bad.verified, false, `Expected unit case mismatch rejection: ${pair.mismatchedQuote}`);
    assert.match(bad.reason ?? "", /unit case mismatch/i);
  }

  // 2. Unicode superscripts: "10⁵" -> "10^5", NEVER "105"; "10⁻⁵" -> "10^-5".
  const supSource = "Viral load dropped from 10\u2075 copies per milliliter with p = 10\u207b\u2075 after therapy.";
  assert.equal(verifyPassageInText(supSource, "Viral load dropped from 10^5 copies per milliliter").verified, true);
  assert.equal(verifyPassageInText(supSource, "Viral load dropped from 10\u2075 copies per milliliter").verified, true);
  assert.equal(verifyPassageInText(supSource, "with p = 10^-5 after therapy").verified, true);
  assert.equal(verifyPassageInText(supSource, "Viral load dropped from 105 copies per milliliter").verified, false);
  assert.equal(verifyPassageInText(supSource, "with p = 105 after therapy").verified, false);

  // 3. Hyphenated line wraps (both de-hyphenated & hyphen-preserved) and split minus / percent.
  const wrapSource = "A meta-\nanalysis of COVID-\n19 patients showed a 3-\nfold reduction (- 0.5 SD, 5 % rate).";
  assert.equal(verifyPassageInText(wrapSource, "A meta-analysis of COVID-19 patients showed a 3-fold reduction").verified, true);
  assert.equal(verifyPassageInText(wrapSource, "A metaanalysis of COVID-19 patients").verified, true);
  assert.equal(verifyPassageInText(wrapSource, "showed a 3-fold reduction (-0.5 SD, 5% rate)").verified, true);
  // Still refuses dropping minus or percent!
  assert.equal(verifyPassageInText(wrapSource, "reduction (0.5 SD, 5% rate)").verified, false);
  assert.equal(verifyPassageInText(wrapSource, "reduction (-0.5 SD, 5 rate)").verified, false);

  // 4. Short-excerpt rule: bare stat fragments rejected even with anchor; anchored table excerpt accepted.
  const statSource = "Table 2 summarizes outcomes: OR 1.42 (95% CI 1.11-1.82, p < 0.05) in treated adults.";
  assert.equal(verifyPassageInText(statSource, "p < 0.05").verified, false);
  assert.equal(verifyPassageInText(statSource, "p < 0.05", { figureOrTable: "Table 2" }).verified, false);
  assert.equal(verifyPassageInText(statSource, "OR 1.42").verified, false);
  assert.equal(verifyPassageInText(statSource, "OR 1.42", { figureOrTable: "Table 2" }).verified, true);

  // 5. Per-occurrence preceding & following sentence negation checks + benign prepositional clause + inconclusive ambiguity.
  const negPrecedingCases = [
    "Treatment did not increase overall survival across randomized cohorts.",
    "The intervention does not significantly improve progression-free survival.",
    "We found no significant increase in overall survival across clinical sites.",
    "Overall survival improvement was not observed in the blinded validation cohort.",
    "Treatment failed to increase overall survival across randomized cohorts.",
    "Patients recovered without significant increase in overall survival across sites.",
  ];
  for (const s of negPrecedingCases) {
    const res = verifyPassageInText(s, "increase overall survival across randomized cohorts");
    const resAlt = verifyPassageInText(s, "improve progression-free survival");
    const resAlt2 = verifyPassageInText(s, "increase in overall survival across");
    const resAlt3 = verifyPassageInText(s, "Overall survival improvement");
    const anyTarget =
      s.includes("increase overall survival")
        ? res
        : s.includes("improve progression-free survival")
          ? resAlt
          : s.includes("increase in overall survival")
            ? resAlt2
            : resAlt3;
    assert.equal(anyTarget.verified, false, `Expected preceding negation rejection for: ${s}`);
    assert.equal(anyTarget.inconclusive, true);
    assert.equal(anyTarget.negationDetected, true);
  }

  // Following-sentence negation rejected.
  const followNeg1 = "Treatment increased overall survival in the subgroup, which did not reach statistical significance.";
  const rFollow1 = verifyPassageInText(followNeg1, "Treatment increased overall survival in the subgroup");
  assert.equal(rFollow1.verified, false);
  assert.match(rFollow1.reason ?? "", /following negation/i);

  const followNeg2 = "Tumor shrinkage was observed early, although durable remission was not observed at month 12.";
  const rFollow2 = verifyPassageInText(followNeg2, "Tumor shrinkage was observed early");
  assert.equal(rFollow2.verified, false);
  assert.match(rFollow2.reason ?? "", /following negation/i);

  // Benign prepositional clause ("Without adjustment, ...") IS allowed.
  const benignSource = "Without adjustment, treatment increased overall survival across both cohorts.";
  assert.equal(
    verifyPassageInText(benignSource, "treatment increased overall survival across both cohorts").verified,
    true,
  );

  // Ambiguous negation context returns inconclusive with explicit reason.
  const ambiguousSource = "Although prior reports lacked consensus, treatment increased overall survival across cohorts.";
  const ambRes = verifyPassageInText(ambiguousSource, "treatment increased overall survival across cohorts");
  assert.equal(ambRes.verified, false);
  assert.equal(ambRes.inconclusive, true);
  assert.match(ambRes.reason ?? "", /ambiguous/i);

  // Multi-occurrence: occurrence 1 is negated, occurrence 2 is genuinely unnegated -> verified!
  const multiSource =
    "Pilot cohort did not increase overall survival across sites. In contrast, the phase 3 trial showed that therapy did increase overall survival across sites in adults.";
  assert.equal(verifyPassageInText(multiSource, "increase overall survival across sites").verified, true);
});

test("T4: startSearchRun passes denyReadFolders, keeps web scratch outside project/boards storage, scrubs using csvProfiles before Turn A, and stops on mid-discovery allowWebSearch=false", async () => {
  const { rootDir, projectDir, cleanup } = await createTempProject({
    question: "Does marker_secret_col99 predict therapeutic outcome in melanoma?",
    claims: [
      {
        id: "clm-gap",
        text: "Validate response in external cohort.",
        needsData: "External dataset measuring marker_secret_col99 across cohorts",
        evidence: [],
        authoredBy: { actor: "scientist" },
        createdAt: "2026-12-20T00:00:00Z",
        updatedAt: "2026-12-20T00:00:00Z",
      },
    ],
  });
  try {
    // Semicolon-delimited CSV with a technical column name `marker_secret_col99` that csvProfiles extracts.
    await writeFile(
      path.join(projectDir, "sources", "semi.csv"),
      "sample_id;marker_secret_col99;arm\nS1;12.5;treated\nS2;8.1;control\n",
      "utf8",
    );
    const proj = await readProject(projectDir);
    await writeProject(projectDir, {
      ...proj,
      guidance: [
        {
          id: "g-leak",
          text: "Compare marker_secret_col99 against published studies",
          createdAt: "2026-12-20T00:00:00Z",
        },
        {
          id: "g-clean",
          text: "Prioritize randomized clinical trials in melanoma",
          createdAt: "2026-12-20T00:00:00Z",
        },
      ],
    });
    await setAllowWebSearch(projectDir, true);

    let capturedTurnARequest: RunRequest | undefined;
    let capturedBriefRaw = "";
    let downloadCalled = false;

    const fake = createFakeAgentProgram("Codex", "gpt-5.4", async (req) => {
      capturedTurnARequest = req;
      capturedBriefRaw = await readFile(path.join(req.boardFolder, "search-brief.json"), "utf8");
      const stagingDir = extractStagingDir(req);
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          fetch: [
            {
              id: "cand-1",
              url: "https://example.org/melanoma-trial.pdf",
              kind: "paper",
              title: "Melanoma Clinical Trial",
              reason: "External cohort",
            },
          ],
        }),
        "utf8",
      );
      // Scientist toggles allowWebSearch OFF mid-discovery before download!
      await setAllowWebSearch(projectDir, false);
    });

    // Configure scratchRootFolder INSIDE boardsFolder (rootDir) to verify Turn A is STILL forced outside boardsFolder!
    const runner = new V2AgentRunner({
      agentPrograms: [fake.program],
      packageCacheFolder: path.join(rootDir, "pkg-cache"),
      pythonsFolder: path.join(rootDir, "pythons"),
      uvPath: "uv",
      sandboxMode: "workspace-only",
      boardsFolder: rootDir,
      scratchRootFolder: path.join(rootDir, "inside-boards-scratch"),
    });

    const launched = await runner.startSearchRun("proj-t4-privacy", projectDir, {
      kind: "papers",
      query: "marker_secret_col99 melanoma outcomes",
      downloadPaperFn: async () => {
        downloadCalled = true;
        throw new Error("Download must NOT execute after allowWebSearch flipped to false mid-discovery");
      },
    });
    const out = await launched.done;
    assert.equal(out.stopped, true, "Mid-discovery allowWebSearch=false must stop before download");
    assert.equal(downloadCalled, false);

    assert.ok(capturedTurnARequest, "Turn A RunRequest must be captured");
    assert.equal(capturedTurnARequest.webAccess, true);
    assert.ok(Array.isArray(capturedTurnARequest.denyReadFolders) && capturedTurnARequest.denyReadFolders.length > 0);
    // Turn A boardFolder must sit OUTSIDE rootDir (boardsFolder) and projectDir.
    assert.equal(
      path.relative(rootDir, capturedTurnARequest.boardFolder).startsWith(".."),
      true,
      `Turn A scratch dir ${capturedTurnARequest.boardFolder} must live outside boardsFolder ${rootDir}`,
    );
    assert.ok(
      capturedTurnARequest.denyReadFolders.some((d) => d === projectDir || d.endsWith(path.basename(projectDir))),
      "denyReadFolders must include projectDir",
    );
    assert.ok(
      capturedTurnARequest.denyReadFolders.some((d) => d === rootDir),
      "denyReadFolders must include boardsFolder",
    );

    // csvProfiles scrubbed `marker_secret_col99` from question, query, needsData, and focusNotes!
    assert.equal(capturedBriefRaw.includes("marker_secret_col99"), false, `Technical column leaked: ${capturedBriefRaw}`);
    const brief = JSON.parse(capturedBriefRaw) as { focusNotes?: string[] };
    assert.deepEqual(brief.focusNotes, ["Prioritize randomized clinical trials in melanoma"]);

    await runner.close();
  } finally {
    await cleanup();
  }
});

test("T4: notes-only (.md/.txt) sources never unlock measured data support, zero-input data checks require explicit simulation/published-values, and refutesClaimOnFailure is stripped on agent checks", async () => {
  const { projectDir, cleanup } = await createTempProject({
    claims: [
      {
        id: "clm-1",
        text: "Primary hypothesis.",
        evidence: [],
        authoredBy: { actor: "scientist" },
        createdAt: "2026-12-20T00:00:00Z",
        updatedAt: "2026-12-20T00:00:00Z",
      },
    ],
  });
  try {
    // Remove default tabular assay.tsv so project ONLY has a .md notes file!
    await rm(path.join(projectDir, "sources", "assay.tsv"), { force: true });
    await writeFile(path.join(projectDir, "sources", "lab-notes.md"), "# Notes\nObserved delta ~ 4.2\n", "utf8");

    const scriptBody = `import argparse, json
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument("--params", required=True)
p.add_argument("--out", required=True)
a = p.parse_args()
Path(a.out).mkdir(parents=True, exist_ok=True)
(Path(a.out) / "result.json").write_text(json.dumps({"verdict": "supports", "summary": "Simulated check.", "metrics": {"delta": 4.2}}))
`;

    const runId = "run-t4-notes-only";
    const staging = path.join(projectDir, "work", "v2-runs", runId);
    await mkdir(path.join(staging, "scripts"), { recursive: true });
    await writeFile(path.join(staging, "scripts", "chk-notes-measured.py"), scriptBody, "utf8");
    await writeFile(path.join(staging, "scripts", "chk-zero-untagged.py"), scriptBody, "utf8");
    await writeFile(path.join(staging, "scripts", "chk-sim.py"), scriptBody, "utf8");
    await writeFile(
      path.join(staging, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-notes-measured",
            kind: "data",
            title: "Measured check referencing only lab-notes.md",
            role: "primary",
            targetClaimIds: ["clm-1"],
            declaredInputs: ["lab-notes.md"],
            evidenceSourceKind: "measured",
            scriptFile: "scripts/chk-notes-measured.py",
            params: {},
          },
          {
            id: "chk-zero-untagged",
            kind: "data",
            title: "Zero-input check without evidenceSourceKind",
            role: "primary",
            targetClaimIds: ["clm-1"],
            declaredInputs: [],
            scriptFile: "scripts/chk-zero-untagged.py",
            params: {},
          },
          {
            id: "chk-sim",
            kind: "data",
            title: "Explicit simulation check",
            role: "break-it",
            targetClaimIds: ["clm-1"],
            declaredInputs: ["lab-notes.md"],
            evidenceSourceKind: "simulation",
            refutesClaimOnFailure: true,
            scriptFile: "scripts/chk-sim.py",
            params: {},
          },
        ],
        changes: [],
      }),
      "utf8",
    );

    const res = await ingestAgentProposal(
      projectDir,
      runId,
      { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
      { sandboxMode: "workspace-only" },
    );

    assert.deepEqual(res.addedCheckIds, ["chk-sim"]);
    assert.ok(
      res.rejectedItems.some((r) => r.itemRef === "check:chk-notes-measured"),
      "Notes-only .md input must NOT unlock measured data support",
    );
    assert.ok(
      res.rejectedItems.some((r) => r.itemRef === "check:chk-zero-untagged"),
      "Zero-input check without explicit simulation/published-values evidenceSourceKind must be rejected",
    );

    const saved = await readProject(projectDir);
    assert.equal(saved.checks["chk-sim"]?.evidenceSourceKind, "simulation");
    assert.equal(saved.checks["chk-sim"]?.refutesClaimOnFailure, undefined, "refutesClaimOnFailure must be stripped on agent checks");
    assert.equal(saved.checks["chk-sim"]?.lastRun?.inputFileKinds?.["lab-notes.md"], "notes");
  } finally {
    await cleanup();
  }
});

test("Fix #5: passage verification closes QUOTE_SELF_NEGATION bypass, skips scientific abbreviations, and preserves sentence boundaries & commas in word-normalized fallback", () => {
  // 5a. Incidental "not" inside quoteRaw must NOT bypass surrounding direct-negation checks!
  const precedingNegWithIncidentalNot =
    "Treatment did not increase survival in patients not receiving steroids across trial sites.";
  const res5aBefore = verifyPassageInText(
    precedingNegWithIncidentalNot,
    "increase survival in patients not receiving steroids",
  );
  assert.equal(res5aBefore.verified, false, "Direct preceding negation must still reject even when quote contains 'not'");
  assert.match(res5aBefore.reason ?? "", /preceding negation/i);

  const followingNegWithIncidentalNot =
    "Treatment improved survival in patients not receiving steroids, but did not reach statistical significance in the full cohort.";
  const res5aAfter = verifyPassageInText(
    followingNegWithIncidentalNot,
    "Treatment improved survival in patients not receiving steroids",
  );
  assert.equal(res5aAfter.verified, false, "Direct following negation clause must still reject even when quote contains 'not'");
  assert.match(res5aAfter.reason ?? "", /following negation/i);

  // Under R7 Decision 1 (single rule), omitting a leading contrast cue ("Although ...") returns inconclusive
  // even when the excerpt itself contains a negation; quoting the complete sentence verifies cleanly!
  const legitSelfNeg = "Although preliminary in cohort A, treatment did not increase survival (p = 0.72).";
  const selfNegPartial = verifyPassageInText(legitSelfNeg, "treatment did not increase survival (p = 0.72)");
  assert.equal(selfNegPartial.verified, false);
  assert.equal(selfNegPartial.inconclusive, true);
  assert.equal(
    verifyPassageInText(legitSelfNeg, legitSelfNeg).verified,
    true,
    "Complete-sentence self-negated quote must verify cleanly",
  );

  // 5b. Common scientific abbreviations (et al., Fig., Figs., Eq., Eqs., vs., e.g., i.e., Dr., No., Ref., Suppl.)
  // must NOT truncate sentence boundaries!
  const abbrevBefore = "Smith et al. did not observe increased expression (Fig. 2) in treated cells.";
  const res5bBefore = verifyPassageInText(abbrevBefore, "increased expression (Fig. 2) in treated cells");
  assert.equal(res5bBefore.verified, false, "et al. must not cut off preceding 'did not'");

  const abbrevAfter =
    "Expression increased in treated cells (e.g. Fig. 2, Ref. 4, Suppl. 1), but did not reach significance (vs. Eq. 3, Dr. Lee, No. 2).";
  const res5bAfter = verifyPassageInText(abbrevAfter, "Expression increased in treated cells");
  assert.equal(res5bAfter.verified, false, "e.g./Fig./Ref./Suppl. must not cut off following ', but did not reach significance'");

  const abbrevAfterIe =
    "Compound X increased assay readout (i.e. Figs. 1-2 and Eqs. 3-4) was not observed in control wells.";
  const res5bIe = verifyPassageInText(abbrevAfterIe, "Compound X increased assay readout");
  assert.equal(res5bIe.verified, false, "i.e./Figs./Eqs. must not cut off immediate following negation");

  const abbrevPositive = "See Figs. 1-2 and Eqs. 3-4: treatment significantly increased survival (p < 0.01).";
  assert.equal(
    verifyPassageInText(abbrevPositive, "treatment significantly increased survival (p < 0.01)").verified,
    true,
  );

  // 5c. Word-normalized fallback (triggered by punctuation/spacing differences like `(p<=0.01)` vs `p <= 0.01`):
  // previous sentence negation must NOT falsely reject, and "Without adjustment," must keep its comma!
  const prevSentenceNeg =
    "Prior studies did not show any effect. Treatment increased survival (p<=0.01) in cohort B.";
  assert.equal(
    verifyPassageInText(prevSentenceNeg, "Treatment increased survival p <= 0.01 in cohort B").verified,
    true,
    "Previous sentence negation must not bleed into word-normalized match in next sentence",
  );

  const withoutAdjustmentWordFallback =
    "Without adjustment, treatment increased survival (p<=0.01) across clinical sites.";
  assert.equal(
    verifyPassageInText(withoutAdjustmentWordFallback, "treatment increased survival p <= 0.01 across clinical sites").verified,
    true,
    "Benign 'Without adjustment,' must preserve its comma in word-normalized fallback",
  );

  const sameSentenceFollowingNegWordFallback =
    "Treatment increased survival (p<=0.01), but did not reach statistical significance in cohort B.";
  const res5cNeg = verifyPassageInText(
    sameSentenceFollowingNegWordFallback,
    "Treatment increased survival p <= 0.01",
  );
  assert.equal(
    res5cNeg.verified,
    false,
    "Same-sentence following negation clause must still be caught in word-normalized fallback",
  );
  assert.match(res5cNeg.reason ?? "", /following negation/i);
});

test("Fix #6 & Speedup #10b: non-.csv/.tsv delimited .txt tables extract unitIds + rowFingerprintCounts, and Poppler verification caches by stat without caching aborts", async () => {
  const { projectDir, cleanup } = await createTempProject({
    claims: [
      {
        id: "clm-1",
        text: "Compound X shifts assay values.",
        evidence: [],
        authoredBy: { actor: "scientist" },
        createdAt: "2026-12-20T00:00:00Z",
        updatedAt: "2026-12-20T00:00:00Z",
      },
    ],
  });
  const rootDir = path.dirname(projectDir);
  try {
    // 1. Fix #6: delimited .txt table classified as "tabular" via content sniffing populates unitIds & rowFingerprintCounts!
    await writeFile(path.join(projectDir, "sources", "measurements.txt"), SAMPLE_TSV, "utf8");
    const runId = "run-fix6-txt-tabular";
    const staging = path.join(projectDir, "work", "v2-runs", runId);
    await mkdir(path.join(staging, "scripts"), { recursive: true });
    await writeFile(path.join(staging, "scripts", "chk-txt-table.py"), TSV_CHECK_SCRIPT, "utf8");
    await writeFile(
      path.join(staging, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-txt-table",
            kind: "data",
            title: "Analyze tab-delimited .txt measurements",
            role: "primary",
            targetClaimIds: ["clm-1"],
            declaredInputs: ["measurements.txt"],
            unitColumn: "sample_id",
            unitKind: "local",
            scriptFile: "scripts/chk-txt-table.py",
            params: { input_file: "measurements.txt" },
          },
        ],
        changes: [],
      }),
      "utf8",
    );

    const res = await ingestAgentProposal(
      projectDir,
      runId,
      { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
      { sandboxMode: "workspace-only" },
    );
    assert.deepEqual(res.addedCheckIds, ["chk-txt-table"]);
    const saved = await readProject(projectDir);
    const txtCheck = saved.checks["chk-txt-table"];
    assert.ok(txtCheck !== undefined);
    assert.deepEqual(txtCheck.dataUnit.unitIds, ["S1", "S2", "S3", "S4"]);
    assert.equal(Object.keys(txtCheck.dataUnit.rowFingerprintCounts).length, 4);

    // 2. Speedup #10b: Poppler stat-keyed cache reuses pdfinfo + pdftotext across multiple passage checks on same PDF,
    // invalidates when file changes, and never caches aborted runs!
    const fakePdfTools = path.join(rootDir, "fake-pdf-tools");
    const fakeBin = path.join(fakePdfTools, "bin");
    const callLogPath = path.join(rootDir, "poppler-calls.log");
    await mkdir(fakeBin, { recursive: true });

    const pdfinfoScript = `#!/bin/sh
echo "pdfinfo" >> "${callLogPath}"
echo "Pages: 2"
`;
    const pdftotextScript = `#!/bin/sh
echo "pdftotext:$1" >> "${callLogPath}"
if [ "$1" = "-tsv" ]; then
  printf "level\tpage_num\tpar_num\tblock_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n"
  printf "5\t1\t1\t1\t1\t1\t10\t10\t40\t12\t100\tCompound\n"
  printf "5\t1\t1\t1\t1\t2\t55\t10\t20\t12\t100\tX\n"
  printf "5\t1\t1\t1\t1\t3\t80\t10\t50\t12\t100\tincreased\n"
  printf "5\t1\t1\t1\t1\t4\t135\t10\t40\t12\t100\treadout\n"
  printf "5\t1\t1\t1\t1\t5\t180\t10\t35\t12\t100\tacross\n"
  printf "5\t1\t1\t1\t1\t6\t220\t10\t35\t12\t100\tsites.\n"
else
  echo "Compound X increased readout across sites."
fi
`;
    await writeFile(path.join(fakeBin, "pdfinfo"), pdfinfoScript, "utf8");
    await writeFile(path.join(fakeBin, "pdftotext"), pdftotextScript, "utf8");
    await chmod(path.join(fakeBin, "pdfinfo"), 0o755);
    await chmod(path.join(fakeBin, "pdftotext"), 0o755);

    const pdfSourcePath = path.join(projectDir, "sources", "paper-cache.pdf");
    await writeFile(pdfSourcePath, "%PDF-1.4\n%fake-pdf-v1\n", "utf8");

    // First verify an aborted signal throws immediately without populating cache.
    const abortCtrl = new AbortController();
    abortCtrl.abort("cancelled");
    const abortRunId = "run-pdf-cache-abort";
    const abortStaging = path.join(projectDir, "work", "v2-runs", abortRunId);
    await mkdir(abortStaging, { recursive: true });
    await writeFile(
      path.join(abortStaging, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-pdf-abort",
            kind: "passage",
            title: "Aborted PDF passage",
            role: "primary",
            targetClaimIds: ["clm-1"],
            declaredInputs: ["paper-cache.pdf"],
            verdict: "supports",
            passage: { sourceFile: "paper-cache.pdf", page: 1, quote: "Compound X increased readout across sites" },
          },
        ],
        changes: [],
      }),
      "utf8",
    );
    await assert.rejects(
      () =>
        ingestAgentProposal(
          projectDir,
          abortRunId,
          { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
          { sandboxMode: "workspace-only", pdfToolsFolder: fakePdfTools, signal: abortCtrl.signal },
        ),
      /aborted/i,
    );

    // Run 3 passage checks against the same PDF page in one proposal + a second ingestion -> Poppler called ONCE!
    const run1Id = "run-pdf-cache-1";
    const staging1 = path.join(projectDir, "work", "v2-runs", run1Id);
    await mkdir(staging1, { recursive: true });
    await writeFile(
      path.join(staging1, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-pdf-1",
            kind: "passage",
            title: "First PDF passage",
            role: "primary",
            targetClaimIds: ["clm-1"],
            declaredInputs: ["paper-cache.pdf"],
            verdict: "supports",
            passage: { sourceFile: "paper-cache.pdf", page: 1, quote: "Compound X increased readout across sites" },
          },
        ],
        changes: [],
      }),
      "utf8",
    );
    const r1 = await ingestAgentProposal(
      projectDir,
      run1Id,
      { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
      { sandboxMode: "workspace-only", pdfToolsFolder: fakePdfTools },
    );
    assert.deepEqual(r1.addedCheckIds, ["chk-pdf-1"]);
    const callsAfterFirst = (await readFile(callLogPath, "utf8")).trim().split("\n").filter(Boolean);
    assert.deepEqual(callsAfterFirst, ["pdfinfo", "pdftotext:-tsv"]);

    const run2Id = "run-pdf-cache-2";
    const staging2 = path.join(projectDir, "work", "v2-runs", run2Id);
    await mkdir(staging2, { recursive: true });
    await writeFile(
      path.join(staging2, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-pdf-2",
            kind: "passage",
            title: "Second PDF passage (cache hit)",
            role: "replication",
            targetClaimIds: ["clm-1"],
            declaredInputs: ["paper-cache.pdf"],
            verdict: "supports",
            passage: { sourceFile: "paper-cache.pdf", page: 1, quote: "Compound X increased readout across sites" },
          },
          {
            id: "chk-pdf-3",
            kind: "passage",
            title: "Third PDF passage (cache hit)",
            role: "context",
            targetClaimIds: ["clm-1"],
            declaredInputs: ["paper-cache.pdf"],
            verdict: "supports",
            passage: { sourceFile: "paper-cache.pdf", page: 1, quote: "Compound X increased readout across sites" },
          },
        ],
        changes: [],
      }),
      "utf8",
    );
    const r2 = await ingestAgentProposal(
      projectDir,
      run2Id,
      { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
      { sandboxMode: "workspace-only", pdfToolsFolder: fakePdfTools },
    );
    assert.deepEqual(r2.addedCheckIds, ["chk-pdf-2", "chk-pdf-3"]);
    const callsAfterCacheHit = (await readFile(callLogPath, "utf8")).trim().split("\n").filter(Boolean);
    assert.equal(callsAfterCacheHit.length, 2, "Cached pdfinfo + pdftotext must NOT re-exec Poppler for unchanged PDF stat");

    // Mutate PDF file size -> cache MUST invalidate and re-run Poppler!
    await writeFile(pdfSourcePath, "%PDF-1.4\n%fake-pdf-v2-changed-size\n", "utf8");
    const run3Id = "run-pdf-cache-3";
    const staging3 = path.join(projectDir, "work", "v2-runs", run3Id);
    await mkdir(staging3, { recursive: true });
    await writeFile(
      path.join(staging3, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-pdf-4",
            kind: "passage",
            title: "Fourth PDF passage (post-mutation)",
            role: "context",
            targetClaimIds: ["clm-1"],
            declaredInputs: ["paper-cache.pdf"],
            verdict: "supports",
            passage: { sourceFile: "paper-cache.pdf", page: 1, quote: "Compound X increased readout across sites" },
          },
        ],
        changes: [],
      }),
      "utf8",
    );
    const r3 = await ingestAgentProposal(
      projectDir,
      run3Id,
      { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
      { sandboxMode: "workspace-only", pdfToolsFolder: fakePdfTools },
    );
    assert.deepEqual(r3.addedCheckIds, ["chk-pdf-4"]);
    const callsAfterMutation = (await readFile(callLogPath, "utf8")).trim().split("\n").filter(Boolean);
    assert.equal(callsAfterMutation.length, 4, "Changed PDF stat must invalidate Poppler cache");
  } finally {
    await cleanup();
  }
});

test("Duo R1 Builder C: MF #15 & SF Quotations — negation cues, NO/No. false positives, abbreviations, contrasting clauses, range dash, figureOrTable anchor, PDF fallback conflict", () => {
  // 1. Missing negation cues ("None of", "was unable to", "couldn't", "without any", "no effect", "no difference").
  const negCueCases: Array<[string, string]> = [
    ["None of the treatments increased survival across clinical sites.", "treatments increased survival across clinical sites"],
    ["The assay was unable to detect increased signal in treated samples.", "detect increased signal in treated samples"],
    ["Compound X couldn't reduce tumor burden in aged mice.", "reduce tumor burden in aged mice"],
    ["Therapy produced no effect on overall survival in cohort B.", "overall survival in cohort B"],
    ["Groups showed no difference in viral load across replicate plates.", "viral load across replicate plates"],
    ["Patients recovered without any detectable rise in liver enzymes.", "detectable rise in liver enzymes"],
  ];
  for (const [source, quote] of negCueCases) {
    const res = verifyPassageInText(source, quote);
    assert.equal(res.verified, false, `Expected negation rejection for: ${source}`);
    assert.equal(res.negationDetected, true, `Expected negationDetected=true for: ${source}`);
  }

  // 2. False positives fixed: "NO" (nitric oxide) and "No." (number abbreviation) do NOT trigger negation,
  //    while ALL-CAPS "NO SIGNIFICANT EFFECT" still triggers negation!
  assert.equal(
    verifyPassageInText("NO levels increased by 35% in treated endothelial cells.", "levels increased by 35% in treated endothelial cells").verified,
    true,
    "Uppercase nitric oxide 'NO' must not trigger negation false positive",
  );
  assert.equal(
    verifyPassageInText("NO synthase mediated the rise in perfusion across tissues.", "synthase mediated the rise in perfusion across tissues").verified,
    true,
  );
  assert.equal(
    verifyPassageInText("Patient No. 4 showed higher overall survival after therapy.", "showed higher overall survival after therapy").verified,
    true,
    "'No. 4' number abbreviation must not trigger negation false positive",
  );
  assert.equal(
    verifyPassageInText("NO SIGNIFICANT EFFECT ON SURVIVAL IN COHORT A.", "EFFECT ON SURVIVAL IN COHORT A").verified,
    false,
    "ALL-CAPS negation heading 'NO SIGNIFICANT EFFECT' must still be rejected",
  );

  // 3. R7 Decision 1: partial quotes omitting contrasting/negating clauses ("whereas ... did not", "; ... were not")
  //    return inconclusive, while complete-sentence quotes verify cleanly!
  const contrastPartial1 = verifyPassageInText(
    "Treatment significantly increased survival, whereas body weight did not change.",
    "Treatment significantly increased survival",
  );
  assert.equal(contrastPartial1.verified, false);
  assert.equal(contrastPartial1.inconclusive, true);
  assert.equal(
    verifyPassageInText(
      "Treatment significantly increased survival, whereas body weight did not change.",
      "Treatment significantly increased survival, whereas body weight did not change.",
    ).verified,
    true,
  );
  const contrastPartial2 = verifyPassageInText(
    "Drug X lowered blood pressure by 12 mmHg; liver enzymes were not elevated.",
    "Drug X lowered blood pressure by 12 mmHg",
  );
  assert.equal(contrastPartial2.verified, false);
  assert.equal(contrastPartial2.inconclusive, true);
  assert.equal(
    verifyPassageInText(
      "Drug X lowered blood pressure by 12 mmHg; liver enzymes were not elevated.",
      "Drug X lowered blood pressure by 12 mmHg; liver enzymes were not elevated.",
    ).verified,
    true,
  );

  // 4. Expanded scientific abbreviations (approx., Tab., Supp., min., pp., cf., avg.) do not truncate sentence bounds.
  const abbrevNeg = "Compound X did not raise readout (approx. 5 min. at 37 C, Tab. 2, Supp. 1) in treated wells.";
  assert.equal(
    verifyPassageInText(abbrevNeg, "in treated wells").verified,
    false,
    "approx./min./Tab./Supp. must not split preceding 'did not' into a separate sentence",
  );

  // 5. Numeric range dashes ("5-10", "5–10", "5 - 10", "p = 0.01-0.05") vs negative signs ("-5", "- 5").
  assert.equal(verifyPassageInText("Values ranged from 5–10 mg/L across sites.", "Values ranged from 5-10 mg/L").verified, true);
  assert.equal(verifyPassageInText("Values ranged from 5 - 10 mg/L across sites.", "Values ranged from 5-10 mg/L").verified, true);
  assert.equal(verifyPassageInText("Range was 5 - 10 mg/L across treated samples.", "-10 mg/L across treated samples").verified, false);
  assert.equal(verifyPassageInText("Range was 5 - 10 mg/L across treated samples.", "- 10 mg/L across treated samples").verified, false);
  assert.equal(verifyPassageInText("Significance spanned p = 0.01-0.05 across cohorts.", "-0.05 across cohorts").verified, false);
  assert.equal(verifyPassageInText("Mean delta was - 5 units in treated mice.", "Mean delta was -5 units in treated mice").verified, true);

  // 6. Short quotes referencing figureOrTable require the named anchor to actually appear on the page.
  assert.equal(
    verifyPassageInText("Values showed OR 1.42 in treated adults without any table label.", "OR 1.42", {
      figureOrTable: "Table 2",
    }).verified,
    false,
    "Missing Table 2 anchor on page must reject short-quote allowance",
  );
  assert.equal(
    verifyPassageInText("Tab. 2 reports OR 1.42 in treated adults.", "OR 1.42", {
      figureOrTable: "Table 2",
    }).verified,
    true,
    "Matching Tab. 2 anchor on page must allow short quote",
  );

  // 7. Conflicting PDF extraction fallbacks never silently verify a quote that an earlier extraction found negated.
  const conflict = verifyPassageAcrossExtractions(
    [
      "Treatment did not increase overall survival across randomized cohorts.",
      "Treatment increase overall survival across randomized cohorts.",
    ],
    "increase overall survival across randomized cohorts",
  );
  assert.equal(conflict.verified, false);
  assert.equal(conflict.inconclusive, true);
  assert.match(conflict.reason ?? "", /conflicting PDF extraction/i);
});

test("Duo R1 Builder C: MF #1 sampleIdColumn + unitColumnByInput, MF #12 agent supersedesCheckId + Undo, MF #16 separate web scratch + deny private scratch, SF web scrubbing .txt, SF cutoff_param", async () => {
  const { rootDir, projectDir, cleanup } = await createTempProject({
    question: "Does secret_txt_col77 predict response in cohort?",
    claims: [
      {
        id: "clm-main",
        text: "Treatment shifts assay values.",
        evidence: [],
        authoredBy: { actor: "scientist" },
        createdAt: "2026-12-20T00:00:00Z",
        updatedAt: "2026-12-20T00:00:00Z",
      },
    ],
  });

  try {
    // 1. MF #1: Confirmed sampleIdColumn preferred over agent unitColumn + populates unitColumnByInput!
    const csvContent = "patient_key,row_num,dose,condition,value\nP1,1,2.0,vehicle,10.0\nP2,2,6.0,treated,18.0\nP3,3,2.5,vehicle,10.2\nP4,4,6.5,treated,18.4\n";
    const csvPath = path.join(projectDir, "sources", "clinical.csv");
    await writeFile(csvPath, csvContent, "utf8");
    const csvHash = createHash("sha256").update(csvContent, "utf8").digest("hex");

    // Also add a tab-delimited .txt table for SF Web scrubbing!
    await writeFile(
      path.join(projectDir, "sources", "extra-data.txt"),
      "sample_id\tsecret_txt_col77\tvalue\nS1\t42.1\t10\nS2\t19.4\t18\n",
      "utf8",
    );

    const now = "2026-12-20T00:00:00Z";
    const baseProj = await readProject(projectDir);
    const failedOldCheck = {
      id: "chk-old-failed",
      kind: "data" as const,
      title: "Earlier failed primary check",
      role: "primary" as const,
      verdict: "failed" as const,
      summary: "Script crashed",
      declaredInputs: ["clinical.csv"],
      dataUnit: { unitIds: [], inputHashes: [csvHash], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      authoredBy: { actor: "agent" as const },
      createdAt: now,
    };
    await writeProject(projectDir, {
      ...baseProj,
      sourceSamplingRecords: {
        "clinical.csv": {
          sourceFile: "clinical.csv",
          sourceHash: csvHash,
          sampledPopulation: "Clinic A adults",
          sampleIdSystem: "clinic_patient_id",
          sampleIdColumn: "patient_key",
          cohortId: "clinic-a",
          confirmedBy: "scientist",
          confirmedAt: now,
        },
      },
      checks: { "chk-old-failed": failedOldCheck },
      claims: baseProj.claims.map((c) =>
        c.id === "clm-main" ? { ...c, evidence: [{ checkId: "chk-old-failed", role: "primary" as const }] } : c,
      ),
    });

    // Snapshot BEFORE agent retry so we verify Undo restores cleanly (MF #12)!
    const snap = await createRunSnapshot(projectDir, "run-before-retry", { runKind: "ask" });

    const runId = "run-r1-retry";
    const stagingDir = path.join(projectDir, "work", "v2-runs", runId);
    await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
    await writeFile(path.join(stagingDir, "scripts", "chk-retry.py"), TSV_CHECK_SCRIPT.replace(/\\t/g, ","), "utf8");
    await writeFile(
      path.join(stagingDir, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-retry",
            kind: "data",
            title: "Retried primary check",
            role: "primary",
            targetClaimIds: ["clm-main"],
            supersedesCheckId: "chk-old-failed",
            declaredInputs: ["clinical.csv"],
            unitColumn: "row_num", // Should be overridden by confirmed sampleIdColumn "patient_key"!
            unitKind: "global",
            scriptFile: "scripts/chk-retry.py",
            params: { input_file: "clinical.csv", real_cutoff: 4.0 },
            design: {
              input_csv: "clinical.csv",
              value_column: "value",
              comparison: {
                kind: "threshold",
                threshold_column: "dose",
                cutoff: 4.0,
                cutoff_param: "bogus_missing_param", // SF Agent instructions: must be dropped!
              },
            },
          },
        ],
        changes: [],
      }),
      "utf8",
    );

    const ingested = await ingestAgentProposal(
      projectDir,
      runId,
      { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
      { sandboxMode: "workspace-only" },
    );
    assert.deepEqual(ingested.addedCheckIds, ["chk-retry"]);
    await finalizeRunSnapshot(projectDir, snap.snapshotId);

    const afterRetry = await readProject(projectDir);
    const newChk = afterRetry.checks["chk-retry"]!;
    // MF #1 assertions
    assert.equal(newChk.dataUnit.unitColumn, "patient_key", "Confirmed sampleIdColumn must take precedence over agent unitColumn");
    assert.deepEqual(newChk.dataUnit.unitIds, ["P1", "P2", "P3", "P4"]);
    assert.deepEqual(newChk.dataUnit.unitColumnByInput, { "clinical.csv": "patient_key" });
    // SF Agent instructions assertion
    assert.equal(
      newChk.design?.comparison.kind === "threshold" ? newChk.design.comparison.cutoff_param : undefined,
      undefined,
      "Nonexistent cutoff_param must be dropped",
    );
    // MF #12 assertions
    assert.equal(newChk.supersedesCheckId, "chk-old-failed");
    assert.deepEqual(newChk.supersedesMeta, { claimId: "clm-main", role: "primary", kind: "data" });
    assert.equal(afterRetry.checks["chk-old-failed"]?.verdict, "failed", "Old check must never be mutated");
    const evalAfterRetry = evaluateProject(afterRetry, await readOnDiskCheckHashes(projectDir, afterRetry));
    const claimEval = evalAfterRetry.claims.find((c) => c.claim.id === "clm-main")!;
    assert.ok(claimEval.supersededCheckIds?.includes("chk-old-failed"));
    assert.equal(claimEval.primaryStatus, "observed", "Superseded failed primary check must not hold claim stale");

    // Undo must cleanly remove chk-retry and restore chk-old-failed as the sole check!
    const undone = await undoFullAutoSnapshot(projectDir, snap.snapshotId);
    assert.ok(undone.restoredChecksRemoved.includes("chk-retry"));
    const afterUndo = await readProject(projectDir);
    assert.equal(afterUndo.checks["chk-retry"], undefined);
    assert.equal(afterUndo.checks["chk-old-failed"]?.verdict, "failed");

    // 2. MF #16 & SF Web scrubbing: separate v2-web-discovery-workspaces root, deny v2-agent-workspaces, scrub .txt columns!
    await setAllowWebSearch(projectDir, true);
    let capturedReq: RunRequest | undefined;
    let capturedBrief = "";
    const fake = createFakeAgentProgram("Codex", "gpt-5.4", async (req) => {
      capturedReq = req;
      capturedBrief = await readFile(path.join(req.boardFolder, "search-brief.json"), "utf8");
      const stg = extractStagingDir(req);
      await writeFile(path.join(stg, "proposal.json"), JSON.stringify({ fetch: [] }), "utf8");
    });
    const privateScratch = path.join(rootDir, "app-data", "v2-agent-workspaces");
    const boardsDir = path.join(rootDir, "boards-root");
    await mkdir(privateScratch, { recursive: true });
    await mkdir(boardsDir, { recursive: true });
    const runner = new V2AgentRunner({
      agentPrograms: [fake.program],
      packageCacheFolder: path.join(rootDir, "pkg-cache"),
      pythonsFolder: path.join(rootDir, "pythons"),
      uvPath: "uv",
      sandboxMode: "workspace-only",
      boardsFolder: boardsDir,
      scratchRootFolder: privateScratch,
    });
    const searchRun = await runner.startSearchRun("proj-r1-web", projectDir, {
      recommendOnly: true,
      kind: "papers",
      query: "secret_txt_col77 clinical outcomes",
    });
    await searchRun.done;
    await runner.close();

    assert.ok(capturedReq, "Expected Turn A request");
    assert.equal(capturedReq.webAccess, true);
    assert.ok(
      capturedReq.boardFolder.includes("v2-web-discovery-workspaces"),
      `Web discovery workspace must live under v2-web-discovery-workspaces (got ${capturedReq.boardFolder})`,
    );
    assert.equal(
      path.relative(privateScratch, capturedReq.boardFolder).startsWith(".."),
      true,
      "Web discovery workspace must be separate from private v2-agent-workspaces",
    );
    assert.ok(
      capturedReq.denyReadFolders?.some((d) => d.endsWith("v2-agent-workspaces")),
      "denyReadFolders must explicitly deny private analysis v2-agent-workspaces root",
    );
    assert.ok(
      capturedReq.denyReadFolders?.some((d) => d.endsWith("boards-root")),
      "denyReadFolders must explicitly deny boardsFolder",
    );
    assert.equal(
      capturedBrief.includes("secret_txt_col77"),
      false,
      "Column name from content-verified tabular .txt file must be scrubbed before Turn A web search",
    );
  } finally {
    await cleanup();
  }
});

test("Duo R2 Builder C: MF #10a-f passage negation rules & SF contrasting-clause quotation preservation", () => {
  // MF #10a: absence / weak-evidence cues rejected
  const weakEvidenceCases = [
    "We found little evidence that treatment increased survival across sites.",
    "There was no evidence that treatment increased survival across sites.",
    "The cohort provided insufficient evidence that treatment increased survival across sites.",
    "Due to lack of evidence that treatment increased survival across sites, dosing stopped.",
    "Prior studies lacked evidence that treatment increased survival across sites.",
    "Authors reported scant evidence that treatment increased survival across sites.",
    "Only limited evidence that treatment increased survival across sites was observed.",
    "There was weak evidence that treatment increased survival across sites.",
    "The randomized trial failed to show that treatment increased survival across sites.",
    "Subsequent analysis failed to demonstrate that treatment increased survival across sites.",
    "Investigators failed to find that treatment increased survival across sites.",
    "Our analysis did not support that treatment increased survival across sites.",
    "This dataset does not support that treatment increased survival across sites.",
  ];
  for (const s of weakEvidenceCases) {
    const res = verifyPassageInText(s, "treatment increased survival across sites");
    assert.equal(res.verified, false, `MF #10a must reject weak/absent evidence: ${s}`);
    assert.equal(res.negationDetected, true, `MF #10a must flag negationDetected for: ${s}`);
  }

  // MF #10b: post-quote / sentence-level refutation cues rejected even in "The hypothesis that <quote> was rejected."
  const postRefutationCases = [
    "The hypothesis that treatment increased survival in adults was rejected.",
    "Claims that treatment increased survival in adults were rejected by independent review.",
    "The model stating treatment increased survival in adults is rejected at alpha = 0.05.",
    "Assumptions that treatment increased survival in adults are rejected in the sensitivity audit.",
    "The hypothesis that treatment increased survival in adults was refuted.",
    "Earlier reports that treatment increased survival in adults were refuted.",
    "The proposal that treatment increased survival in adults was disproved.",
    "The claim that treatment increased survival in adults was disproven.",
    "The idea that treatment increased survival in adults was not supported.",
    "Claims that treatment increased survival in adults were not supported.",
    "The possibility that treatment increased survival in adults was ruled out.",
    "Hypotheses that treatment increased survival in adults were ruled out.",
    "The finding that treatment increased survival in adults could not be confirmed.",
    "The report that treatment increased survival in adults was not confirmed.",
    "The signal that treatment increased survival in adults was not replicated.",
    "The trend that treatment increased survival in adults did not hold in cohort B.",
    "The assertion that treatment increased survival in adults was false.",
    "The conjecture that treatment increased survival in adults proved false.",
  ];
  for (const s of postRefutationCases) {
    const res = verifyPassageInText(s, "treatment increased survival in adults");
    assert.equal(res.verified, false, `MF #10b must reject post-quote refutation: ${s}`);
    assert.equal(res.negationDetected, true, `MF #10b must flag negationDetected for: ${s}`);
  }

  // MF #10c: nonsignificantly and non-significantly caught
  for (const adv of ["nonsignificantly", "non-significantly"]) {
    const s = `Treatment ${adv} increased overall survival in the phase 2 cohort.`;
    const res = verifyPassageInText(s, "increased overall survival in the phase 2 cohort");
    assert.equal(res.verified, false, `MF #10c must reject "${adv}"`);
    assert.equal(res.negationDetected, true, `MF #10c must flag negationDetected for "${adv}"`);
  }

  // MF #10d: single-letter genus/initial abbreviations do NOT truncate sentence boundaries
  const genusCases: Array<{ source: string; quote: string }> = [
    { source: "Compound X did not inhibit S. aureus biofilm formation in vitro.", quote: "aureus biofilm formation in vitro" },
    { source: "Treatment did not reduce E. coli colony counts in mice.", quote: "coli colony counts in mice" },
    { source: "Compound X did not extend C. elegans median lifespan.", quote: "elegans median lifespan" },
    { source: "Intervention did not alter D. melanogaster larval survival.", quote: "melanogaster larval survival" },
    { source: "Drug A did not upregulate H. sapiens target transcripts.", quote: "sapiens target transcripts" },
  ];
  for (const { source, quote } of genusCases) {
    const res = verifyPassageInText(source, quote);
    assert.equal(res.verified, false, `MF #10d must not split sentence at genus dot: ${source}`);
    assert.equal(res.negationDetected, true, `MF #10d must preserve preceding negation across genus dot: ${source}`);
  }

  // MF #10e: ALL-CAPS heading "NO SIGNIFICANT EFFECT ON SURVIVAL IN COHORT A" treats NO as negation,
  // while nitric-oxide biological terms ("NO SYNTHASE ...", "NO levels ...") remain non-negation!
  const allCapsNeg = verifyPassageInText(
    "NO SIGNIFICANT EFFECT ON SURVIVAL IN COHORT A",
    "SIGNIFICANT EFFECT ON SURVIVAL IN COHORT A",
  );
  assert.equal(allCapsNeg.verified, false, "MF #10e must reject quote omitting ALL-CAPS NO negation");
  assert.equal(allCapsNeg.negationDetected, true, "MF #10e must classify ALL-CAPS NO heading as definite negation");

  const nitricOxideAllCaps = verifyPassageInText(
    "NO SYNTHASE ACTIVITY INCREASED IN COHORT A",
    "SYNTHASE ACTIVITY INCREASED IN COHORT A",
  );
  assert.equal(nitricOxideAllCaps.verified, true, "MF #10e must keep nitric-oxide 'NO SYNTHASE' as non-negation");

  const nitricOxideMixed = verifyPassageInText(
    "Endothelial NO levels increased overall vasodilation across treated patients.",
    "levels increased overall vasodilation across treated patients",
  );
  assert.equal(nitricOxideMixed.verified, true, "MF #10e must keep 'NO levels' as nitric oxide");

  // MF #10f: across extractions, an earlier AMBIGUOUS/inconclusive reading must NEVER be silently upgraded to verified!
  const ambThenClean = verifyPassageAcrossExtractions(
    [
      "Although prior reports lacked consensus, treatment increased overall survival across cohorts.",
      "Treatment increased overall survival across cohorts.",
    ],
    "treatment increased overall survival across cohorts",
  );
  assert.equal(ambThenClean.verified, false, "MF #10f must NOT upgrade earlier ambiguous reading to verified");
  assert.equal(ambThenClean.inconclusive, true);
  assert.match(ambThenClean.reason ?? "", /conflicting PDF extraction readings/i);

  // Precedence negated > ambiguous when both appear without a verified reading
  const ambThenNeg = verifyPassageAcrossExtractions(
    [
      "Although prior reports lacked consensus, treatment increased overall survival across cohorts.",
      "We did not observe that treatment increased overall survival across cohorts.",
    ],
    "treatment increased overall survival across cohorts",
  );
  assert.equal(ambThenNeg.verified, false);
  assert.equal(ambThenNeg.negationDetected, true, "MF #10f must preserve negated > ambiguous precedence");

  // R7 Decision 1: partial quote omitting contrasting clause (", but did not affect tumor volume") returns inconclusive,
  // while quoting the complete sentence verifies cleanly!
  const contrastingSeparateOutcome = verifyPassageInText(
    "Treatment increased survival, but did not affect tumor volume.",
    "Treatment increased survival",
  );
  assert.equal(contrastingSeparateOutcome.verified, false);
  assert.equal(contrastingSeparateOutcome.inconclusive, true);
  assert.equal(
    verifyPassageInText(
      "Treatment increased survival, but did not affect tumor volume.",
      "Treatment increased survival, but did not affect tumor volume.",
    ).verified,
    true,
  );
});

test("Duo R3 Builder C: MF #8a/b/c, Decision 1 hedging/complete-sentence policy, and SF null-hypothesis rejection", () => {
  // 1. MF #8a: ", but not significantly." MUST be rejected as negated.
  const res8a = verifyPassageInText(
    "Treatment increased survival, but not significantly.",
    "Treatment increased survival",
  );
  assert.equal(res8a.verified, false, "MF #8a must reject ', but not significantly.'");
  assert.equal(res8a.negationDetected, true, "MF #8a must classify ', but not significantly.' as negationDetected");

  // 2. MF #8b: ", but our data did not support it." MUST be rejected as negated.
  const res8b = verifyPassageInText(
    "We hypothesized that treatment increased survival, but our data did not support it.",
    "treatment increased survival",
  );
  assert.equal(res8b.verified, false, "MF #8b must reject ', but our data did not support it.'");
  assert.equal(res8b.negationDetected, true, "MF #8b must classify ', but our data did not support it.' as negationDetected");

  // 3. MF #8c: "We found NO significant improvement in overall survival." MUST be rejected as negated,
  //    and source-page letter case (not proposed quote case) must govern NO evaluation.
  const res8c = verifyPassageInText(
    "We found NO significant improvement in overall survival.",
    "significant improvement in overall survival",
  );
  assert.equal(res8c.verified, false, "MF #8c must reject uppercase 'NO' before lowercase 'significant'");
  assert.equal(res8c.negationDetected, true, "MF #8c must classify uppercase 'NO significant' as negationDetected");

  const res8cLowercaseQuote = verifyPassageInText(
    "NO SIGNIFICANT EFFECT ON SURVIVAL IN COHORT A",
    "significant effect on survival in cohort a",
  );
  assert.equal(res8cLowercaseQuote.verified, false, "MF #8c must use source page case, not quote case");
  assert.equal(res8cLowercaseQuote.negationDetected, true);

  // Positive-evidence nitric oxide still verifies cleanly:
  assert.equal(
    verifyPassageInText(
      "Nitric oxide (NO) levels increased vasodilation across treated patients.",
      "levels increased vasodilation across treated patients",
    ).verified,
    true,
  );

  // 4. Decision 1: hedging / uncertainty frames MUST return inconclusive (not verified).
  const resHedging1 = verifyPassageInText(
    "It remains unclear whether treatment increased survival.",
    "treatment increased survival",
  );
  assert.equal(resHedging1.verified, false, "Decision 1 must not verify quote inside 'It remains unclear whether ...'");
  assert.equal(resHedging1.inconclusive, true, "Decision 1 must return inconclusive for hedging/uncertainty frame");

  const resHedging2 = verifyPassageInText(
    "Whether treatment increased survival remains unclear.",
    "treatment increased survival",
  );
  assert.equal(resHedging2.verified, false);
  assert.equal(resHedging2.inconclusive, true);

  const resHedging3 = verifyPassageInText(
    "It is uncertain whether treatment increased survival.",
    "treatment increased survival",
  );
  assert.equal(resHedging3.verified, false);
  assert.equal(resHedging3.inconclusive, true);

  // 5. SF Quotations wrongly rejected: "the null hypothesis was rejected" / "H0 was rejected" MUST verify!
  const resNullRej = verifyPassageInText(
    "Treatment increased survival, and the null hypothesis was rejected.",
    "Treatment increased survival",
  );
  assert.equal(resNullRej.verified, true, "SF must exempt 'the null hypothesis was rejected' from refutation");

  const resH0Rej = verifyPassageInText(
    "Treatment increased survival, and H0 was rejected at alpha 0.05.",
    "Treatment increased survival",
  );
  assert.equal(resH0Rej.verified, true, "SF must exempt 'H0 was rejected' from refutation");

  // Meanwhile "the null hypothesis was NOT rejected" MUST still be rejected!
  const resNullNotRej = verifyPassageInText(
    "Treatment increased survival, and the null hypothesis was not rejected.",
    "Treatment increased survival",
  );
  assert.equal(resNullNotRej.verified, false, "Negated null-hypothesis rejection must still fail");
});

test("Duo R4 Builder C: MF #12a leading subordinate non-significance, MF #12b scope qualification inconclusive, MF #12c surroundingContext & inconclusiveReason persistence, SF different-subject contrasts, citation boundaries, and universal PASSAGE_QUOTE_STYLE_RULE", async () => {
  // 1. MF #12a: NEVER drop/strip leading subordinate clauses containing negation or non-significance!
  for (const source of [
    "While the difference did not reach significance, treatment increased survival.",
    "Although the difference did not reach significance, treatment increased survival.",
    "Though the effect was not statistically significant, treatment increased survival.",
    "Even though overall benefit was not significant, treatment increased survival.",
  ]) {
    const res = verifyPassageInText(source, "treatment increased survival");
    assert.equal(res.verified, false, `MF #12a must NOT verify quote stripping leading clause in: ${source}`);
  }
  // Quoting the full sentence verifies cleanly:
  const full12a = verifyPassageInText(
    "While the difference did not reach significance, treatment increased survival.",
    "While the difference did not reach significance, treatment increased survival.",
  );
  assert.equal(full12a.verified, true);
  assert.ok(full12a.surroundingContext?.includes("While the difference did not reach significance"));

  // 2. MF #12b: Scope qualification repeating the same outcome/verb stem for another subgroup/species
  //    MUST return inconclusive (never strip and verify)!
  const res12b = verifyPassageInText(
    "Treatment improved survival in mice, but did not improve survival in humans.",
    "Treatment improved survival",
  );
  assert.equal(res12b.verified, false, "MF #12b must NOT verify scope-qualified quote");
  assert.equal(res12b.inconclusive, true, "MF #12b must mark scope qualification as inconclusive");
  assert.ok(res12b.surroundingContext?.includes("did not improve survival in humans"));

  // R7 Decision 1: partial quote omitting contrasting clause returns inconclusive; full sentence verifies cleanly!
  const separateOutcomePartial = verifyPassageInText(
    "Treatment increased survival, but did not affect tumor volume.",
    "Treatment increased survival",
  );
  assert.equal(separateOutcomePartial.verified, false);
  assert.equal(separateOutcomePartial.inconclusive, true);
  assert.equal(
    verifyPassageInText(
      "Treatment increased survival, but did not affect tumor volume.",
      "Treatment increased survival, but did not affect tumor volume.",
    ).verified,
    true,
  );

  // 3. R7 Decision 1: partial quotes omitting ", whereas ..." return inconclusive; complete sentences verify cleanly!
  for (const source of [
    "Drug A increased survival, whereas Drug B did not.",
    "Drug A increased survival, whereas Placebo did not.",
    "Drug A increased survival, whereas Control did not.",
    "Drug A increased survival, whereas Vehicle had no effect.",
  ]) {
    const partial = verifyPassageInText(source, "Drug A increased survival");
    assert.equal(partial.verified, false, `Partial quote omitting contrast must not verify: ${source}`);
    assert.equal(partial.inconclusive, true, `Partial quote omitting contrast must be inconclusive: ${source}`);
    const full = verifyPassageInText(source, source);
    assert.equal(full.verified, true, `Complete-sentence quote must verify cleanly: ${source}`);
  }

  // 4. SF Quotations: sentence boundaries before superscript/bracketed citation numbers!
  for (const source of [
    "Earlier pilot therapy did not improve survival.12 Drug B increased survival in adults.",
    "Earlier pilot therapy did not improve survival.[12] Drug B increased survival in adults.",
    "Earlier pilot therapy did not improve survival.12,13 Drug B increased survival in adults.",
    "Drug B increased survival in adults.12 Earlier pilot therapy did not improve survival.",
  ]) {
    const res = verifyPassageInText(source, "Drug B increased survival in adults");
    assert.equal(res.verified, true, `SF citation boundary must isolate adjacent sentences in: ${source}`);
  }

  // 5. MF #12c: Persist passage.surroundingContext AND passage.inconclusiveReason on created passage checks!
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-r4-passage-ctx-"));
  try {
    const projectDir = path.join(root, "proj");
    await createProjectFolder(projectDir, {
      id: "proj-r4-passage",
      title: "Passage Context Test",
      question: "Does treatment improve survival?",
      scopeNotes: "",
    });
    const noteText = [
      "Background: prior trial.12",
      "Drug A increased survival in adults, whereas Placebo did not.",
      "Treatment improved survival in mice, but did not improve survival in humans.",
    ].join(" ");
    await writeFile(path.join(projectDir, "sources", "paper.txt"), noteText, "utf8");

    const now = new Date().toISOString();
    const baseProj = await readProject(projectDir);
    await writeProject(projectDir, {
      ...baseProj,
      claims: [
        {
          id: "clm-p1",
          text: "Treatment improves survival.",
          evidence: [],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    const runId = "run-r4-passage-ctx";
    const stagingDir = path.join(projectDir, "work", "v2-runs", runId);
    await mkdir(stagingDir, { recursive: true });
    await writeFile(
      path.join(stagingDir, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-pass-verified",
            kind: "passage",
            title: "Verified drug A quote",
            role: "primary",
            verdict: "supports",
            summary: "Drug A increased survival.",
            targetClaimIds: ["clm-p1"],
            declaredInputs: ["paper.txt"],
            passage: {
              sourceFile: "paper.txt",
              page: 1,
              quote: "Drug A increased survival in adults, whereas Placebo did not.",
            },
          },
          {
            id: "chk-pass-inconclusive",
            kind: "passage",
            title: "Scope-qualified quote",
            role: "context",
            verdict: "supports",
            summary: "Treatment improved survival.",
            targetClaimIds: ["clm-p1"],
            declaredInputs: ["paper.txt"],
            passage: {
              sourceFile: "paper.txt",
              page: 1,
              quote: "Treatment improved survival",
            },
          },
        ],
        changes: [],
      }),
      "utf8",
    );

    const ingested = await ingestAgentProposal(
      projectDir,
      runId,
      { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
      { sandboxMode: "workspace-only" },
    );
    assert.deepEqual(ingested.addedCheckIds.sort(), ["chk-pass-inconclusive", "chk-pass-verified"]);
    const afterProj = await readProject(projectDir);
    const verifiedChk = afterProj.checks["chk-pass-verified"];
    assert.ok(verifiedChk?.passage);
    assert.equal(verifiedChk.verdict, "supports");
    assert.ok(
      verifiedChk.passage.surroundingContext?.includes("Drug A increased survival in adults"),
      `MF #12c: verified passage must persist surroundingContext (got ${JSON.stringify(verifiedChk.passage.surroundingContext)})`,
    );
    assert.equal(verifiedChk.passage.inconclusiveReason, undefined);

    const incChk = afterProj.checks["chk-pass-inconclusive"];
    assert.ok(incChk?.passage);
    assert.equal(incChk.verdict, "inconclusive");
    assert.ok(
      incChk.passage.surroundingContext?.includes("did not improve survival in humans"),
      `MF #12c: inconclusive passage must persist surroundingContext (got ${JSON.stringify(incChk.passage.surroundingContext)})`,
    );
    assert.ok(
      typeof incChk.passage.inconclusiveReason === "string" && incChk.passage.inconclusiveReason.length > 0,
      `MF #12c: inconclusive passage must persist inconclusiveReason (got ${JSON.stringify(incChk.passage.inconclusiveReason)})`,
    );

    // 6. SF Quotations: ALL quotation-capable prompts in agent-prompts.ts must include PASSAGE_QUOTE_STYLE_RULE!
    const evalProj = evaluateProject(afterProj, await readOnDiskCheckHashes(projectDir, afterProj));
    const evalClaim = evalProj.claims[0]!;
    const dummyCsvProfile = {
      fileName: "data.csv",
      rowCount: 10,
      columns: [{ name: "x", numericFraction: 1, nonEmptyCount: 10, distinctCount: 10, sampleValues: ["1"] }],
    };
    const promptsToCheck: Array<[string, string]> = [
      ["intake-blank", createIntakePrompt("", "", ["paper.pdf"])],
      ["intake-papers", createIntakePrompt("Q?", "", ["paper.pdf"])],
      ["intake-mixed", createIntakePrompt("Q?", "", ["data.csv", "paper.pdf"], { csvProfiles: [dummyCsvProfile] })],
      ["break-it", createBreakItPrompt(evalClaim, Object.values(afterProj.checks), "Cross-provider note")],
      ["rivals", createRivalsPrompt(evalClaim, afterProj, [dummyCsvProfile])],
      ["ask-mixed", createAskPrompt("Check paper", "ask", afterProj, evalProj, [], { csvProfiles: [dummyCsvProfile] })],
      ["literature", createAskPrompt("Check literature", "literature", afterProj, evalProj, [])],
      ["hypothesis-mixed", createHypothesisPrompt("X causes Y", afterProj, evalProj, [], { csvProfiles: [dummyCsvProfile] })],
      ["hypothesis-papers", createHypothesisPrompt("X causes Y", afterProj, evalProj, [])],
      ["papers-comparison", createPapersComparisonPrompt(afterProj, evalProj, [])],
      ["read-new-sources-mixed", createReadNewSourcesPrompt(afterProj, evalProj, ["data.csv", "paper.pdf"], [{ name: "data.csv", sizeBytes: 100, kind: "csv", summary: "CSV" }])],
      ["search-analysis", createSearchAnalysisPrompt(afterProj, evalProj, [{ relPath: "fetched/p.pdf", kind: "paper", title: "P", finalUrl: "https://example.org/p.pdf", reason: "test" }], [])],
      ["worker-data", createWorkerTaskPrompt(afterProj, { id: "w1", title: "Data", goal: "Check", kind: "data", estimatedSpeed: "fast" }, [], ["data.csv", "paper.pdf"], { csvProfiles: [dummyCsvProfile] })],
      ["worker-papers", createWorkerTaskPrompt(afterProj, { id: "w2", title: "Papers", goal: "Check", kind: "papers", estimatedSpeed: "fast" }, [], ["paper.pdf"])],
    ];
    for (const [label, promptText] of promptsToCheck) {
      assert.ok(
        promptText.includes("Quote complete sentences verbatim"),
        `SF Quotations: prompt "${label}" must include PASSAGE_QUOTE_STYLE_RULE`,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
